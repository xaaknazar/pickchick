// Phase «services» of the point server installer (infra/windows/point-services.mjs): every file
// it writes is the one the workers and the ladder tools accept, nothing secret leaves the helper.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../../packages/platform/dist/index.js';
import {
  START_ORDER,
  fulfillmentEnvText,
  pointLayout,
  posSyncEnvText,
  quoteWindowsArgument,
  serverEnvText,
  servicePlan,
  sshConfig,
  writeServices,
  writeOrKeep,
} from '../../infra/windows/point-services.mjs';
import { parseMenuSyncEnv } from '../../infra/windows/menu-sync-upgrade-db.mjs';
import { parseDeviceAccessEnv } from '../../infra/windows/terminal-access-upgrade-db.mjs';
import { validateWorkerConfig as validateFulfillment } from '../../infra/windows/native-fulfillment-worker.mjs';
import { validateDeviceAccessWorker } from '../../infra/windows/native-device-access-worker.mjs';
import {
  validateWorkerConfig as validateMenu,
  menuSyncMode,
} from '../../infra/windows/native-menu-sync-worker.mjs';
import { validateWorkerConfig as validatePos } from '../../infra/windows/native-pos-sync-worker.mjs';

const commit = 'a'.repeat(40);
const branchId = randomUUID();
const deviceId = randomUUID();
const hex = (c) => c.repeat(64);
const passwords = {
  pickchick_fulfillment_sync: hex('1'),
  pickchick_menu_sync: hex('2'),
  pickchick_device_access_sync: hex('3'),
  pickchick_pos_sync: hex('4'),
  pickchick_edge_backup: hex('5'),
};
const tunnel = { host: '185.129.51.103', port: 22, user: 'pickchick-edge-link' };
const identity = {
  device_id: deviceId,
  branch_id: branchId,
  token: hex('f'),
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
};
const plan = () =>
  servicePlan({ sourceCommit: commit, branchId, deviceId, passwords, tunnel, identity });
const envOf = (text) =>
  Object.fromEntries(
    text
      .trim()
      .split('\n')
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
const file = (p, suffix) => p.files.find((f) => f.path.endsWith(suffix));

test('each worker environment passes the check of its own worker', () => {
  const p = plan();
  const fulfillment = envOf(file(p, 'FulfillmentWorker\\worker.env').text);
  validateFulfillment(
    loadConfig('edge', fulfillment),
    fulfillment.EDGE_FULFILLMENT_CLOUD_ORIGIN,
    branchId,
    deviceId,
  );
  assert.equal(fulfillment.FULFILLMENT_TRANSPORT_PROTOCOL, '4');
  const device = envOf(file(p, 'device-access.env').text);
  validateDeviceAccessWorker(
    loadConfig('edge', device),
    device.EDGE_FULFILLMENT_CLOUD_ORIGIN,
    branchId,
    deviceId,
    device,
  );
  const menu = envOf(file(p, 'menu-sync.env').text);
  validateMenu(
    loadConfig('edge', menu),
    menu,
    menu.EDGE_MENU_SYNC_CLOUD_ORIGIN,
    branchId,
    deviceId,
  );
  assert.equal(menuSyncMode(menu), 'apply');
  const pos = envOf(file(p, 'PosSync\\service\\worker.env').text);
  validatePos(loadConfig('edge', pos), pos.EDGE_POS_ORDER_SYNC_CLOUD_ORIGIN, branchId, deviceId);
  // The ladder parsers accept the files as their own.
  assert.equal(
    parseMenuSyncEnv(file(p, 'menu-sync.env').text, { branchId, deviceId }).mode,
    'apply',
  );
  assert.doesNotThrow(() =>
    parseDeviceAccessEnv(file(p, 'device-access.env').text, { branchId, deviceId }),
  );
  assert.equal(
    file(p, 'PosSync\\service\\worker.env').text,
    posSyncEnvText({ password: passwords.pickchick_pos_sync, branchId, deviceId }),
  );
});

test('services: six, in start order, with the bindings later tools look for', () => {
  const p = plan();
  assert.deepEqual(p.services.map((s) => s.id).sort(), [...START_ORDER].sort());
  const l = pointLayout(commit);
  const xml = (id) => file(p, id + '.xml').text;
  // install-native-menu-sync / -device-access / install-identity-rotation read this tail.
  assert.ok(
    /<arguments>(.*)<\/arguments>/
      .exec(xml('PickChickFulfillmentWorker'))[1]
      .replace(/&quot;/g, '"')
      .endsWith(`"${l.identity}" ${branchId} ${deviceId}`),
  );
  for (const id of ['PickChickMenuSyncWorker', 'PickChickDeviceAccessWorker', 'PickChickPosSync']) {
    assert.match(xml(id), /<user>LocalService<\/user>/);
    assert.ok(xml(id).includes('<workingdirectory>' + l.app + '</workingdirectory>'));
    assert.ok(xml(id).includes('<executable>' + l.node + '</executable>'));
  }
  assert.ok(xml('PickChickPosSync').includes('<depend>PickChickSyncTunnel</depend>'));
  assert.ok(xml('PickChickPosSync').includes(l.posIdentity.replace(/\\/g, '\\')));
  // Every parent of a LocalService identity is readable to it; only the operator folders are not
  // (03.12.2026 monoblock: PickChickPosSync stopped on a private PosSync root).
  const access = new Map(l.directories.map((d) => [d.path, d.access]));
  for (const identity of [l.identity, l.posIdentity]) {
    for (let dir = win32.dirname(identity); access.has(dir); dir = win32.dirname(dir))
      assert.notEqual(access.get(dir), 'private', dir);
  }
  assert.deepEqual(
    p.services.filter((s) => s.listen).map((s) => [s.id, s.listen]),
    [
      ['PickChickFulfillmentTunnel', 43100],
      ['PickChickSyncTunnel', 43110],
    ],
  );
  // Both identity copies are protected like the ladder's.
  assert.deepEqual(
    p.files.filter((f) => f.access === 'identity').map((f) => f.path),
    [l.identity, l.posIdentity],
  );
  assert.deepEqual(JSON.parse(file(p, 'FulfillmentWorker\\device-identity.json').text), identity);
});

test('both tunnels use the claimed key, the pinned host and only the private API port', () => {
  const p = plan();
  for (const [suffix, port, alias] of [
    ['FulfillmentSync\\ssh_config', 43100, 'pickchick-fulfillment-private'],
    ['PosSync\\service\\ssh_config', 43110, 'pickchick-pos-private'],
  ]) {
    const text = file(p, suffix).text;
    assert.ok(text.startsWith('Host ' + alias + '\n'));
    assert.match(
      text,
      /IdentityFile C:\/ProgramData\/PickChick\/FulfillmentSync\/cloud-tunnel_ed25519\n/,
    );
    assert.match(
      text,
      /UserKnownHostsFile C:\/ProgramData\/PickChick\/FulfillmentSync\/known_hosts\n/,
    );
    assert.match(text, /StrictHostKeyChecking yes\n/);
    assert.ok(text.endsWith(`LocalForward 127.0.0.1:${port} 127.0.0.1:13100\n`));
  }
  assert.throws(() =>
    sshConfig({
      alias: 'x',
      tunnel: { ...tunnel, host: 'a b' },
      key: 'k',
      knownHosts: 'h',
      localPort: 43100,
    }),
  );
  assert.throws(() => sshConfig({ alias: 'x', tunnel, key: 'k', knownHosts: 'h', localPort: 22 }));
});

test('the core environment gains the server identity; anything else is left alone', () => {
  const url = `postgresql://pickchick_edge_runtime:${hex('9')}@127.0.0.1:55433/pickchick_edge`;
  const core = `APP_ENV=local\nEDGE_BRANCH_ID=${branchId}\nEDGE_PORT=3101\nEDGE_FULFILLMENT_ENABLED=false\nEDGE_DATABASE_URL=${url}\n`;
  const next = serverEnvText(core, { branchId, deviceId });
  const env = envOf(next);
  const config = loadConfig('edge', env);
  assert.equal(config.edgeFulfillmentEnabled, true);
  assert.equal(config.edgeDeviceId, deviceId);
  assert.equal(env.EDGE_DEVICE_ACCESS_ENABLED, 'true');
  assert.equal(env.EDGE_REMOTE_STOPS_ENABLED, 'true');
  assert.equal(env.EDGE_DATABASE_URL, url);
  // A continued run finds it switched already: the same text, never another server's.
  assert.equal(serverEnvText(next, { branchId, deviceId }), next);
  assert.throws(() => serverEnvText(next, { branchId, deviceId: randomUUID() }), /not changed/);
  assert.throws(() => serverEnvText(core + 'X=1\n', { branchId, deviceId }));
  assert.throws(() => serverEnvText(core, { branchId: randomUUID(), deviceId }));
});

test('inputs are checked; a foreign identity or a missing password writes nothing', () => {
  assert.throws(() =>
    servicePlan({ sourceCommit: 'abc', branchId, deviceId, passwords, tunnel, identity }),
  );
  assert.throws(() =>
    servicePlan({
      sourceCommit: commit,
      branchId,
      deviceId,
      passwords,
      tunnel,
      identity: { ...identity, device_id: randomUUID() },
    }),
  );
  assert.throws(() =>
    servicePlan({
      sourceCommit: commit,
      branchId,
      deviceId,
      passwords: { ...passwords, pickchick_pos_sync: 'short' },
      tunnel,
      identity,
    }),
  );
  assert.throws(() => fulfillmentEnvText({ password: hex('1'), branchId: 'x', deviceId }));
  assert.equal(quoteWindowsArgument('C:\\a b\\'), '"C:\\a b\\\\"');
  assert.equal(quoteWindowsArgument('say "hi"'), '"say \\"hi\\""');
  assert.throws(() => quoteWindowsArgument('a\nb'));
});

test('write: every file once, both environments switched, no secret in the answer', async () => {
  const written = new Map();
  const toolsRoot = '/tools';
  const claimDir = '/claim';
  const runtimeUrl = `postgresql://pickchick_edge_runtime:${hex('9')}@127.0.0.1:55433/pickchick_edge`;
  const ownerUrl = `postgresql://pickchick_edge_owner:${hex('8')}@127.0.0.1:55433/pickchick_edge`;
  const core = (url) =>
    `APP_ENV=local\nEDGE_BRANCH_ID=${branchId}\nEDGE_PORT=3101\nEDGE_FULFILLMENT_ENABLED=false\nEDGE_DATABASE_URL=${url}\n`;
  const texts = {
    '/claim/known_hosts': '185.129.51.103 ssh-ed25519 AAAA\n',
    [pointLayout(commit).edgeEnv]: core(runtimeUrl),
    '/tools/private/edge-owner.env': core(ownerUrl),
  };
  const replaced = new Map();
  const result = await writeServices({
    toolsRoot,
    claimDir,
    sourceCommit: commit,
    fs: {
      readJson: async (path) =>
        ({
          '/tools/private/service-credentials.json': {
            format: 'pickchick-point-services-v1',
            passwords,
          },
          '/claim/device-identity.json': identity,
          '/claim/tunnel.json': tunnel,
        })[path],
      readText: async (path) => texts[path],
      writeNew: async (path, text) => {
        assert.ok(!written.has(path), 'written once: ' + path);
        written.set(path, text);
      },
      replaceText: async (path, text) => replaced.set(path, text),
    },
  });
  assert.equal(written.size, plan().files.length + 1);
  assert.equal(written.get(pointLayout(commit).knownHosts), texts['/claim/known_hosts']);
  assert.equal(replaced.size, 2);
  assert.match(replaced.get('/tools/private/edge-owner.env'), /EDGE_DEVICE_ID=/);
  const answer = JSON.stringify(result);
  for (const secret of [...Object.values(passwords), identity.token, hex('9'), hex('8')])
    assert.ok(!answer.includes(secret));
  assert.deepEqual(result.start_order, START_ORDER);
  assert.equal(result.files.length, written.size + 2);
});

test('a continued run keeps the files an earlier run wrote and writes the missing ones', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'point-services-'));
  try {
    const kept = join(dir, 'identity.json');
    await writeFile(kept, 'renewed\n');
    await writeOrKeep(kept, 'from the claim\n');
    assert.equal(await readFile(kept, 'utf8'), 'renewed\n', 'a renewed identity stays');
    const missing = join(dir, 'worker.env');
    await writeOrKeep(missing, 'A=1\n');
    assert.equal(await readFile(missing, 'utf8'), 'A=1\n');
    const empty = join(dir, 'tunnel.xml');
    await writeFile(empty, '');
    await writeOrKeep(empty, '<service/>\n');
    assert.equal(await readFile(empty, 'utf8'), '<service/>\n', 'stopped while writing');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
