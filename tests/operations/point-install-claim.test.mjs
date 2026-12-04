// The claim step of the point server installer (infra/windows/point-install-claim.mjs): the code
// goes to the cloud once, the answer is checked field by field and lands in new files; the
// code and the token never reach the output. The end-to-end run against the real API is in
// tests/integration/point-install.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ClaimError,
  claimCode,
  claimOrigin,
  claimPoint,
  computerName,
  knownHosts,
  parseClaim,
  writeClaim,
} from '../../infra/windows/point-install-claim.mjs';

const script = fileURLToPath(
  new URL('../../infra/windows/point-install-claim.mjs', import.meta.url),
);
const key = () => {
  const blob = (b) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  return (
    'ssh-ed25519 ' +
    Buffer.concat([blob(Buffer.from('ssh-ed25519')), blob(randomBytes(32))]).toString('base64')
  );
};
const branch = randomUUID();
const device = randomUUID();
const organization = randomUUID();
const token = 'ab'.repeat(32);
const menuProducer = randomUUID();
const answer = (extra = {}) => ({
  branch: { id: branch, code: 'ABAY', name: 'Abay Plaza' },
  server: { id: device, name: 'Сервер точки' },
  registers: [],
  expires_at: new Date(Date.now() + 600_000).toISOString(),
  device_identity: {
    device_id: device,
    branch_id: branch,
    token,
    expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  },
  tunnel: { host: 'link.pickchick.kz', port: 22, user: 'pickchick-edge-link', host_key: key() },
  fulfillment: { organization_id: organization, producer_id: randomUUID() },
  pos_sync: { organization_id: organization, producer_id: randomUUID() },
  menu: { producer_id: menuProducer },
  desk: {
    terminal_id: randomUUID(),
    code: '0123-4567-89ab-cdef-0123-4567-89ab-cdef',
    expires_at: new Date(Date.now() + 600_000).toISOString(),
  },
  ...extra,
});
const reply =
  (status, body, seen = []) =>
  async (url, init) => {
    seen.push({ url, init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };

test('code, origin and computer name are strict', () => {
  assert.equal(claimCode(' 48 27 '), '4827');
  assert.equal(claimCode('K7M2Q-9XRTP'), null, 'the old 10-symbol code is gone');
  assert.equal(claimCode('482'), null);
  assert.equal(claimCode('0123456789abcdef0123456789abcdef'), null, 'a desk code is not a claim');
  assert.equal(claimOrigin('https://api.pickchick.kz'), 'https://api.pickchick.kz');
  assert.equal(claimOrigin('http://127.0.0.1:4000/'), 'http://127.0.0.1:4000');
  for (const bad of [
    'http://api.pickchick.kz',
    'https://a@b.kz',
    'https://b.kz/x',
    'ftp://b.kz',
    'x',
  ])
    assert.equal(claimOrigin(bad), null, bad);
  assert.equal(computerName('PICKCHICK_SERVER.local-01'), 'PICKCHICKSERVER');
  assert.equal(computerName('Касса'), 'POINT-SERVER');
});

test('one POST with the code in the body; every refusal is a code word', async () => {
  const seen = [];
  const publicKey = key();
  const claim = await claimPoint({
    fetch: reply(200, answer(), seen),
    origin: 'https://api.pickchick.kz',
    code: '4827',
    publicKey,
    name: 'MONOBLOCK-2',
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://api.pickchick.kz/v1/point-install/claim');
  assert.equal(seen[0].init.redirect, 'error');
  assert.deepEqual(JSON.parse(seen[0].init.body), {
    code: '4827',
    computer_name: 'MONOBLOCK-2',
    tunnel_public_key: publicKey,
  });
  assert.deepEqual(
    { ...claim.identity, expires_at: undefined },
    { device_id: device, branch_id: branch, token, expires_at: undefined },
  );
  assert.ok(Date.parse(claim.identity.expires_at) > Date.now());
  const refused = async (fetchImpl, code = '4827', publicKey2 = publicKey) => {
    try {
      await claimPoint({
        fetch: fetchImpl,
        origin: 'https://api.pickchick.kz',
        code,
        publicKey: publicKey2,
      });
    } catch (error) {
      assert.ok(error instanceof ClaimError);
      assert.ok(!String(error.message).includes('4827'));
      return error.code;
    }
    assert.fail('accepted');
  };
  assert.equal(await refused(reply(404, { code: 'INVALID_CODE' })), 'INVALID_CODE');
  assert.equal(await refused(reply(409, { code: 'POINT_HAS_SERVER' })), 'POINT_HAS_SERVER');
  assert.equal(await refused(reply(429, {})), 'RATE_LIMITED');
  assert.equal(await refused(reply(503, {})), 'UNAVAILABLE');
  assert.equal(await refused(reply(200, 'not json')), 'UNAVAILABLE');
  assert.equal(
    await refused(async () => {
      throw new TypeError('fetch failed');
    }),
    'OFFLINE',
  );
  assert.equal(await refused(reply(200, answer()), '482'), 'INVALID_REQUEST');
  assert.equal(await refused(reply(200, answer()), '4827', 'ssh-rsa AAAA'), 'INVALID_REQUEST');
});

test('the answer is checked field by field', () => {
  assert.equal(parseClaim(answer()).tunnel.hostKey.startsWith('ssh-ed25519 '), true);
  const broken = [
    answer({ server: { id: randomUUID() } }),
    answer({ branch: { id: randomUUID(), name: 'x' } }),
    answer({ tunnel: { ...answer().tunnel, host_key: 'ssh-rsa AAAA' } }),
    answer({ tunnel: { ...answer().tunnel, host: 'bad host' } }),
    answer({ tunnel: { ...answer().tunnel, port: 0 } }),
    answer({ device_identity: { ...answer().device_identity, token: 'short' } }),
    answer({ fulfillment: null }),
    answer({ fulfillment: { organization_id: randomUUID() } }),
    answer({ pos_sync: undefined }),
    answer({ pos_sync: { organization_id: randomUUID(), producer_id: randomUUID() } }),
    ((a) => ({ ...a, pos_sync: { ...a.fulfillment } }))(answer()),
    answer({ desk: { ...answer().desk, code: '4827' } }),
    answer({ desk: undefined }),
    answer({ menu: { producer_id: 'x' } }),
    answer({ menu: 'x' }),
    answer({
      device_identity: { ...answer().device_identity, expires_at: '2000-01-01T00:00:00Z' },
    }),
    [],
    null,
  ];
  for (const raw of broken) assert.throws(() => parseClaim(raw), { code: 'UNAVAILABLE' });
  // A cloud before 03.12.2026 sends no menu; the point never published one: null.
  assert.equal(parseClaim(answer({ menu: undefined })).menu, null);
  assert.deepEqual(parseClaim(answer()).menu, { producer_id: menuProducer });
  const { tunnel } = parseClaim(answer());
  assert.equal(knownHosts(tunnel), `link.pickchick.kz ${tunnel.hostKey}\n`);
  assert.equal(
    knownHosts({ ...tunnel, port: 2222 }),
    `[link.pickchick.kz]:2222 ${tunnel.hostKey}\n`,
  );
});

test('the files are new, private and in the formats the workers and ssh read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'point-claim-'));
  try {
    const claim = parseClaim(answer());
    await writeClaim(dir, claim);
    const identity = JSON.parse(await readFile(join(dir, 'device-identity.json'), 'utf8'));
    assert.deepEqual(Object.keys(identity), ['device_id', 'branch_id', 'token', 'expires_at']);
    assert.equal(identity.token, token);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'tunnel.json'), 'utf8')), {
      host: 'link.pickchick.kz',
      port: 22,
      user: 'pickchick-edge-link',
    });
    assert.equal(await readFile(join(dir, 'known_hosts'), 'utf8'), knownHosts(claim.tunnel));
    assert.deepEqual(
      Object.keys(JSON.parse(await readFile(join(dir, 'fulfillment.json'), 'utf8'))),
      ['organization_id', 'producer_id'],
    );
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'pos-sync.json'), 'utf8')), claim.posSync);
    assert.notEqual(claim.posSync.producer_id, claim.fulfillment.producer_id);
    // The edge database gets the point's own row from this file (point-streams-db.mjs pos).
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'branch.json'), 'utf8')), {
      id: branch,
      code: 'ABAY',
      name: 'Abay Plaza',
    });
    assert.equal(
      JSON.parse(await readFile(join(dir, 'desk.json'), 'utf8')).code,
      '0123-4567-89ab-cdef-0123-4567-89ab-cdef',
    );
    // A replacement server fences its menu cursor on the point's stream (point-streams-db.mjs).
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'menu.json'), 'utf8')), {
      producer_id: menuProducer,
    });
    const without = await mkdtemp(join(tmpdir(), 'point-claim-nodesk-'));
    try {
      await writeClaim(without, parseClaim(answer({ desk: null, menu: null })));
      await assert.rejects(readFile(join(without, 'desk.json')), { code: 'ENOENT' });
      await assert.rejects(readFile(join(without, 'menu.json')), { code: 'ENOENT' });
    } finally {
      await rm(without, { recursive: true, force: true });
    }
    if (process.platform !== 'win32')
      assert.equal((await stat(join(dir, 'device-identity.json'))).mode & 0o777, 0o600);
    await assert.rejects(writeClaim(dir, claim), { code: 'EEXIST' }, 'never overwrites');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('command line: code on stdin, only branch and device on stdout, a code word on failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'point-claim-cli-'));
  const bodies = [];
  let status = 200;
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', (c) => (text += c));
    req.on('end', () => {
      bodies.push({ path: req.url, body: JSON.parse(text) });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(status === 200 ? answer() : { code: 'INVALID_CODE' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const run = (args, input) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [script, ...args]);
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (c) => (stdout += c));
      child.stderr.on('data', (c) => (stderr += c));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(input);
    });
  try {
    const pub = join(dir, 'tunnel_ed25519.pub');
    const publicKey = key();
    await writeFile(pub, publicKey + ' pickchick-point\r\n');
    const out = join(dir, 'out');
    await mkdir(out);
    const ok = await run([origin, out, pub], '48 27\r\n');
    assert.equal(ok.code, 0, ok.stderr);
    assert.deepEqual(Object.keys(JSON.parse(ok.stdout)), [
      'branch_id',
      'branch_name',
      'device_id',
      'expires_at',
      'desk',
    ]);
    assert.ok(
      !ok.stdout.includes(token) && !ok.stdout.includes('4827') && !ok.stdout.includes('0123-'),
    );
    assert.equal(bodies[0].path, '/v1/point-install/claim');
    assert.equal(bodies[0].body.tunnel_public_key, publicKey);
    assert.equal(bodies[0].body.code, '4827');
    status = 404;
    const out2 = join(dir, 'out2');
    await mkdir(out2);
    const wrong = await run([origin, out2, pub], '4827');
    assert.equal(wrong.code, 2);
    assert.equal(wrong.stderr, 'INVALID_CODE\n');
    assert.equal(wrong.stdout, '');
    const insecure = await run(['http://api.pickchick.kz', out2, pub], '4827');
    assert.equal(insecure.stderr, 'INVALID_REQUEST\n');
    assert.equal(bodies.length, 2, 'nothing sent to a plain-http cloud');
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
