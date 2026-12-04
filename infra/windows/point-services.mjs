// «Установить основную кассу» (owner 02.12.2026), phase «services» of the point server installer
// (docs/operations/point-server-install.md). After the core (install-point-server.ps1) and the
// claim (point-install-claim.mjs) the elevated installer runs this helper with the installed Node:
//
//   layout <sourceCommit>                       directories and their access, no secrets (JSON)
//   write <toolsRoot> <claimDir> <sourceCommit> writes every service file once, prints the list
//                                               of files with their access, never their content
//
// The helper writes into directories the installer has already created with protected ACLs;
// the installer then sets the exact ACL of each listed file, copies the WinSW wrapper next to
// each XML, registers and starts the services in START_ORDER. The services and file formats are
// the ones the ladder installers leave (install-fulfillment-tunnel.ps1, install-native-menu-sync,
// -device-access, -pos-sync), so later update tools see the same server:
//   PickChickFulfillmentTunnel  ssh, 127.0.0.1:43100 -> cloud API (menu, orders, device mailbox)
//   PickChickSyncTunnel         ssh, 127.0.0.1:43110 -> cloud API (register sales), same key
//   PickChickFulfillmentWorker  orders and stop list, protocol 4
//   PickChickMenuSyncWorker     back-office menu, mode apply (a new point has no menu to keep)
//   PickChickDeviceAccessWorker device mailbox (register and kitchen pairing), on
//   PickChickPosSync            register sales and kitchen progress
// One tunnel key per server (the cloud knows only the claimed one); both tunnels use it.
import { lstat, open, readFile } from 'node:fs/promises';
import { join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { menuSyncEnvText } from './menu-sync-upgrade-db.mjs';
import { deviceAccessEnvText } from './terminal-access-upgrade-db.mjs';

export const FOUNDATION = 'edge-0186902';
export const PROGRAM = 'C:\\Program Files\\PickChick';
export const DATA = 'C:\\ProgramData\\PickChick';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const SSH = 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';

export const START_ORDER = Object.freeze([
  'PickChickFulfillmentTunnel',
  'PickChickSyncTunnel',
  'PickChickDeviceAccessWorker',
  'PickChickMenuSyncWorker',
  'PickChickFulfillmentWorker',
  'PickChickPosSync',
]);

/**
 * Access of a directory or file, applied by the installer:
 *   private   SYSTEM and Administrators only
 *   read      + LocalService read (service configuration)
 *   modify    + LocalService modify (logs)
 *   identity  the protected device identity ACL (native-identity-acl.ps1)
 *   key       the tunnel private key: owner LocalService, read only for it
 */
export function pointLayout(sourceCommit) {
  if (!COMMIT.test(sourceCommit ?? '')) throw new Error('Invalid source commit');
  const app = win32.join(PROGRAM, 'Edge', 'edge-' + sourceCommit.slice(0, 7), 'app');
  const node = win32.join(PROGRAM, 'Edge', FOUNDATION, 'node', 'node.exe');
  const wrapper = win32.join(PROGRAM, 'Edge', FOUNDATION, 'PickChickEdge.exe');
  const tunnel = win32.join(DATA, 'FulfillmentSync');
  const worker = win32.join(DATA, 'FulfillmentWorker');
  const menu = win32.join(DATA, 'MenuSync');
  const device = win32.join(DATA, 'DeviceAccess');
  const pos = win32.join(DATA, 'PosSync');
  return {
    app,
    node,
    wrapper,
    ssh: SSH,
    edgeEnv: win32.join(DATA, 'Edge', 'config', 'edge.env'),
    tunnelKey: win32.join(tunnel, 'cloud-tunnel_ed25519'),
    knownHosts: win32.join(tunnel, 'known_hosts'),
    identity: win32.join(worker, 'device-identity.json'),
    posIdentity: win32.join(pos, 'service', 'device-identity.json'),
    directories: [
      { path: tunnel, access: 'read' },
      { path: win32.join(tunnel, 'logs'), access: 'modify' },
      { path: win32.join(PROGRAM, 'FulfillmentTunnel'), access: 'read' },
      { path: worker, access: 'read' },
      { path: win32.join(worker, 'logs'), access: 'modify' },
      { path: win32.join(PROGRAM, 'FulfillmentWorker'), access: 'read' },
      { path: menu, access: 'read' },
      { path: win32.join(menu, 'service'), access: 'read' },
      { path: win32.join(menu, 'logs'), access: 'modify' },
      { path: win32.join(PROGRAM, 'MenuSyncWorker'), access: 'read' },
      { path: device, access: 'read' },
      { path: win32.join(device, 'service'), access: 'read' },
      { path: win32.join(device, 'logs'), access: 'modify' },
      { path: win32.join(PROGRAM, 'DeviceAccess'), access: 'read' },
      // LocalService walks the parents of its identity (native-pos-sync-permissions.ps1), as the
      // ladder's install-native-pos-sync.ps1 left it: the root readable, operator private.
      { path: pos, access: 'read' },
      { path: win32.join(pos, 'operator'), access: 'private' },
      { path: win32.join(pos, 'service'), access: 'read' },
      { path: win32.join(pos, 'logs'), access: 'modify' },
      { path: win32.join(PROGRAM, 'PosSync'), access: 'read' },
    ],
  };
}

/** The same quoting as Quote-WindowsArgument of the ladder installers. */
export function quoteWindowsArgument(value) {
  const text = String(value);
  if (/[\0\r\n]/.test(text)) throw new Error('Invalid process argument');
  return '"' + text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}
const xmlEscape = (value) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/** WinSW XML of a Node worker, as Build-ServiceXml of the ladder installers writes it. */
export function workerXml({ id, description, node, args, app, depends, logs, bareTail = 0 }) {
  // The fulfillment worker of the ladder ends with unquoted branch and device: the menu sync,
  // device access and identity rotation installers look for exactly that tail.
  const argsText = args
    .map((a, i) => (i >= args.length - bareTail ? a : quoteWindowsArgument(a)))
    .join(' ');
  const dependencies = depends.map((d) => '<depend>' + xmlEscape(d) + '</depend>').join('');
  return `<service><id>${id}</id><name>${id}</name><description>${xmlEscape(description)}</description>
<executable>${xmlEscape(node)}</executable><arguments>${xmlEscape(argsText)}</arguments>
<workingdirectory>${xmlEscape(app)}</workingdirectory>
<serviceaccount><domain>NT AUTHORITY</domain><user>LocalService</user></serviceaccount>
<startmode>Automatic</startmode><delayedAutoStart>true</delayedAutoStart>${dependencies}
<env name="NODE_OPTIONS" value=""/><env name="NODE_PATH" value=""/>
<stoptimeout>30 sec</stoptimeout><onfailure action="restart" delay="5 sec"/><onfailure action="restart" delay="15 sec"/><onfailure action="restart" delay="60 sec"/>
<resetfailure>1 hour</resetfailure><logpath>${xmlEscape(logs)}</logpath>
<log mode="roll-by-size"><sizeThreshold>10240</sizeThreshold><keepFiles>5</keepFiles></log></service>
`;
}

/** WinSW XML of an ssh tunnel, as install-fulfillment-tunnel.ps1 writes it. */
export function tunnelXml({ id, name, description, config, alias, logs }) {
  return `<service>
  <id>${id}</id><name>${xmlEscape(name)}</name>
  <description>${xmlEscape(description)}</description>
  <executable>${SSH}</executable>
  <arguments>-F &quot;${xmlEscape(config)}&quot; -N -T ${alias}</arguments>
  <serviceaccount><domain>NT AUTHORITY</domain><user>LocalService</user></serviceaccount>
  <startmode>Automatic</startmode><delayedAutoStart/>
  <stoptimeout>15 sec</stoptimeout>
  <onfailure action="restart" delay="5 sec"/><onfailure action="restart" delay="15 sec"/><onfailure action="restart" delay="60 sec"/>
  <resetfailure>1 hour</resetfailure>
  <logpath>${xmlEscape(logs)}</logpath><log mode="roll-by-size"><sizeThreshold>1024</sizeThreshold><keepFiles>3</keepFiles></log>
</service>
`;
}

const sshPath = (path) => path.replace(/\\/g, '/');
/** ssh_config of one private forward; the pinned host key only, no agent, no command. */
export function sshConfig({ alias, tunnel, key, knownHosts, localPort }) {
  if (
    !/^[a-z0-9.-]{1,253}$/.test(tunnel?.host ?? '') ||
    !Number.isInteger(tunnel.port) ||
    tunnel.port < 1 ||
    tunnel.port > 65535 ||
    !/^[a-z_][a-z0-9_-]{0,31}$/.test(tunnel.user ?? '') ||
    ![43100, 43110].includes(localPort)
  )
    throw new Error('Invalid tunnel');
  return `Host ${alias}
  HostName ${tunnel.host}
  User ${tunnel.user}
  Port ${tunnel.port}
  IdentityFile ${sshPath(key)}
  UserKnownHostsFile ${sshPath(knownHosts)}
  GlobalKnownHostsFile NUL
  IdentitiesOnly yes
  IdentityAgent none
  BatchMode yes
  StrictHostKeyChecking yes
  UpdateHostKeys no
  HostKeyAlgorithms ssh-ed25519
  PasswordAuthentication no
  KbdInteractiveAuthentication no
  ForwardAgent no
  ForwardX11 no
  RequestTTY no
  PermitLocalCommand no
  ExitOnForwardFailure yes
  ConnectTimeout 10
  ServerAliveInterval 15
  ServerAliveCountMax 3
  LocalForward 127.0.0.1:${localPort} 127.0.0.1:13100
`;
}

const databaseUrl = (role, password) =>
  `postgresql://${role}:${password}@127.0.0.1:55433/pickchick_edge`;

/** worker.env of the fulfillment worker (validateWorkerConfig, protocol 4 with remote stops). */
export function fulfillmentEnvText({ password, branchId, deviceId }) {
  if (!HEX.test(password ?? '') || !UUID.test(branchId ?? '') || !UUID.test(deviceId ?? ''))
    throw new Error('Invalid fulfillment worker scope');
  return [
    'APP_ENV=local',
    `EDGE_BRANCH_ID=${branchId}`,
    `EDGE_DEVICE_ID=${deviceId}`,
    'EDGE_FULFILLMENT_ENABLED=true',
    'EDGE_FULFILLMENT_TRANSPORT_ENABLED=true',
    'EDGE_FULFILLMENT_CLOUD_ORIGIN=http://127.0.0.1:43100',
    'FULFILLMENT_TRANSPORT_PROTOCOL=4',
    `EDGE_DATABASE_URL=${databaseUrl('pickchick_fulfillment_sync', password)}`,
    '',
  ].join('\n');
}

/** The POS sync worker environment exactly as install-native-pos-sync.ps1 writes it. */
export function posSyncEnvText({ password, branchId, deviceId }) {
  if (!HEX.test(password ?? '') || !UUID.test(branchId ?? '') || !UUID.test(deviceId ?? ''))
    throw new Error('Invalid POS sync scope');
  return [
    'APP_ENV=local',
    `EDGE_BRANCH_ID=${branchId}`,
    `EDGE_DEVICE_ID=${deviceId}`,
    'EDGE_POS_ORDER_SYNC_ENABLED=true',
    'EDGE_POS_ORDER_SYNC_CLOUD_ORIGIN=http://127.0.0.1:43110',
    `EDGE_DATABASE_URL=${databaseUrl('pickchick_pos_sync', password)}`,
    '',
  ].join('\n');
}

/**
 * The edge (and owner) environment of the core with the server identity switched on:
 * local fulfillment with the device, device access for register pairing and remote stops.
 * Accepts only the text install-point-server.ps1 writes; returns the new text.
 */
export function serverEnvText(text, { branchId, deviceId }) {
  if (!UUID.test(deviceId ?? '') || !UUID.test(branchId ?? '')) throw new Error('Invalid scope');
  // A continued run (install-point-services.ps1 resume): already switched to this very server.
  const switched = new RegExp(
    `^APP_ENV=local\nEDGE_BRANCH_ID=${branchId}\nEDGE_PORT=3101\nEDGE_FULFILLMENT_ENABLED=true\n` +
      `EDGE_DEVICE_ID=${deviceId}\nEDGE_DEVICE_ACCESS_ENABLED=true\nEDGE_REMOTE_STOPS_ENABLED=true\n` +
      'EDGE_DATABASE_URL=postgresql://pickchick_edge_(?:owner|runtime):[a-f0-9]{64}@127\\.0\\.0\\.1:55433/pickchick_edge\n$',
  );
  if (switched.test(text)) return text;
  const core = new RegExp(
    `^APP_ENV=local\nEDGE_BRANCH_ID=${branchId}\nEDGE_PORT=3101\nEDGE_FULFILLMENT_ENABLED=false\n` +
      '(EDGE_DATABASE_URL=postgresql://pickchick_edge_(?:owner|runtime):[a-f0-9]{64}@127\\.0\\.0\\.1:55433/pickchick_edge)\n$',
  ).exec(text);
  if (!core) throw new Error('Core environment differs; it was not changed');
  return [
    'APP_ENV=local',
    `EDGE_BRANCH_ID=${branchId}`,
    'EDGE_PORT=3101',
    'EDGE_FULFILLMENT_ENABLED=true',
    `EDGE_DEVICE_ID=${deviceId}`,
    'EDGE_DEVICE_ACCESS_ENABLED=true',
    'EDGE_REMOTE_STOPS_ENABLED=true',
    core[1],
    '',
  ].join('\n');
}

/** Every file of the phase: [path, text, access]. Pure; validated inputs only. */
export function servicePlan({ sourceCommit, branchId, deviceId, passwords, tunnel, identity }) {
  const l = pointLayout(sourceCommit);
  if (!UUID.test(branchId ?? '') || !UUID.test(deviceId ?? '')) throw new Error('Invalid scope');
  if (identity?.branch_id !== branchId || identity?.device_id !== deviceId)
    throw new Error('Identity differs from the scope');
  for (const role of [
    'pickchick_fulfillment_sync',
    'pickchick_menu_sync',
    'pickchick_device_access_sync',
    'pickchick_pos_sync',
  ])
    if (!HEX.test(passwords?.[role] ?? '')) throw new Error('Service password missing');
  const scope = { branchId, deviceId };
  const identityText = JSON.stringify({
    device_id: identity.device_id,
    branch_id: identity.branch_id,
    token: identity.token,
    expires_at: identity.expires_at,
  });
  const files = [];
  const add = (path, text, access = 'read') => files.push({ path, text, access });
  const services = [];
  // Tunnels.
  const fulfillmentConfig = win32.join(DATA, 'FulfillmentSync', 'ssh_config');
  add(
    fulfillmentConfig,
    sshConfig({
      alias: 'pickchick-fulfillment-private',
      tunnel,
      key: l.tunnelKey,
      knownHosts: l.knownHosts,
      localPort: 43100,
    }),
  );
  services.push({
    id: 'PickChickFulfillmentTunnel',
    folder: win32.join(PROGRAM, 'FulfillmentTunnel'),
    listen: 43100,
    xml: tunnelXml({
      id: 'PickChickFulfillmentTunnel',
      name: 'PickChick Fulfillment Tunnel',
      description: 'Private mobile order transport to the cloud API.',
      config: fulfillmentConfig,
      alias: 'pickchick-fulfillment-private',
      logs: win32.join(DATA, 'FulfillmentSync', 'logs'),
    }),
  });
  const syncConfig = win32.join(DATA, 'PosSync', 'service', 'ssh_config');
  add(
    syncConfig,
    sshConfig({
      alias: 'pickchick-pos-private',
      tunnel,
      key: l.tunnelKey,
      knownHosts: l.knownHosts,
      localPort: 43110,
    }),
  );
  services.push({
    id: 'PickChickSyncTunnel',
    folder: win32.join(PROGRAM, 'PosSync'),
    listen: 43110,
    xml: tunnelXml({
      id: 'PickChickSyncTunnel',
      name: 'PickChickSyncTunnel',
      description: 'PickChick private POS synchronization',
      config: syncConfig,
      alias: 'pickchick-pos-private',
      logs: win32.join(DATA, 'PosSync', 'logs'),
    }),
  });
  // Workers.
  add(l.identity, identityText, 'identity');
  add(l.posIdentity, identityText, 'identity');
  const worker = (id, description, folder, env, script, identityPath, depends, logs, bare = 0) => {
    services.push({
      id,
      folder,
      xml: workerXml({
        id,
        description,
        node: l.node,
        app: l.app,
        args: [
          '--env-file=' + env,
          win32.join(l.app, 'infra', 'windows', script),
          identityPath,
          branchId,
          deviceId,
        ],
        depends,
        logs,
        bareTail: bare,
      }),
    });
  };
  const deviceEnv = win32.join(DATA, 'DeviceAccess', 'service', 'device-access.env');
  add(
    deviceEnv,
    deviceAccessEnvText({
      password: passwords.pickchick_device_access_sync,
      ...scope,
      enabled: true,
    }),
  );
  worker(
    'PickChickDeviceAccessWorker',
    'PickChick device access mailbox',
    win32.join(PROGRAM, 'DeviceAccess'),
    deviceEnv,
    'native-device-access-worker.mjs',
    l.identity,
    ['PickChickPostgres', 'PickChickFulfillmentTunnel'],
    win32.join(DATA, 'DeviceAccess', 'logs'),
  );
  const menuEnv = win32.join(DATA, 'MenuSync', 'service', 'menu-sync.env');
  add(
    menuEnv,
    menuSyncEnvText({ password: passwords.pickchick_menu_sync, ...scope, mode: 'apply' }),
  );
  worker(
    'PickChickMenuSyncWorker',
    'PickChick menu publication worker (back-office menu to cashier)',
    win32.join(PROGRAM, 'MenuSyncWorker'),
    menuEnv,
    'native-menu-sync-worker.mjs',
    l.identity,
    ['PickChickPostgres', 'PickChickFulfillmentTunnel'],
    win32.join(DATA, 'MenuSync', 'logs'),
  );
  const fulfillmentEnv = win32.join(DATA, 'FulfillmentWorker', 'worker.env');
  add(
    fulfillmentEnv,
    fulfillmentEnvText({ password: passwords.pickchick_fulfillment_sync, ...scope }),
  );
  worker(
    'PickChickFulfillmentWorker',
    'PickChick order transport worker (cloud orders and stop list to cashier)',
    win32.join(PROGRAM, 'FulfillmentWorker'),
    fulfillmentEnv,
    'native-fulfillment-worker.mjs',
    l.identity,
    ['PickChickEdge', 'PickChickFulfillmentTunnel'],
    win32.join(DATA, 'FulfillmentWorker', 'logs'),
    2,
  );
  const posEnv = win32.join(DATA, 'PosSync', 'service', 'worker.env');
  add(posEnv, posSyncEnvText({ password: passwords.pickchick_pos_sync, ...scope }));
  worker(
    'PickChickPosSync',
    'PickChick private POS synchronization',
    win32.join(PROGRAM, 'PosSync'),
    posEnv,
    'native-pos-sync-worker.mjs',
    l.posIdentity,
    ['PickChickEdge', 'PickChickSyncTunnel'],
    win32.join(DATA, 'PosSync', 'logs'),
  );
  for (const service of services)
    add(win32.join(service.folder, service.id + '.xml'), service.xml, 'read');
  return {
    files,
    services: services.map(({ id, folder, listen }) => ({
      id,
      image: win32.join(folder, id + '.exe'),
      xml: win32.join(folder, id + '.xml'),
      ...(listen ? { listen } : {}),
    })),
  };
}

async function readSmallJson(path, limit = 16_384) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > limit)
    throw new Error('Invalid private file');
  return JSON.parse(await readFile(path, 'utf8'));
}
async function writeNew(path, text) {
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * A continued run keeps every file an earlier run of this phase wrote: they come from the same
 * claim and passwords, and the identity files may be renewed since (install-identity-rotation).
 * Only an empty file (stopped while writing) is written again.
 */
export async function writeOrKeep(path, text) {
  try {
    await writeNew(path, text);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink())
      throw new Error('Unexpected service file', { cause: error });
    if (info.size === 0) await replaceText(path, text);
  }
}

/** `write`: the claim and the service passwords to the service files (module comment). */
export async function writeServices({
  toolsRoot,
  claimDir,
  sourceCommit,
  resume = false,
  fs = {},
}) {
  const read = fs.readJson ?? readSmallJson;
  const write = fs.writeNew ?? (resume ? writeOrKeep : writeNew);
  const readText = fs.readText ?? ((p) => readFile(p, 'utf8'));
  const replace = fs.replaceText;
  const credentials = await read(join(toolsRoot, 'private', 'service-credentials.json'));
  if (credentials.format !== 'pickchick-point-services-v1')
    throw new Error('Service credentials differ');
  const identity = await read(join(claimDir, 'device-identity.json'));
  const tunnel = await read(join(claimDir, 'tunnel.json'));
  const plan = servicePlan({
    sourceCommit,
    branchId: identity.branch_id,
    deviceId: identity.device_id,
    passwords: credentials.passwords,
    tunnel,
    identity,
  });
  const layout = pointLayout(sourceCommit);
  // The pinned host key of the claim, read by both tunnels.
  plan.files.unshift({
    path: layout.knownHosts,
    text: await readText(join(claimDir, 'known_hosts')),
    access: 'read',
  });
  for (const file of plan.files) await write(file.path, file.text);
  // The core environment switches on the server identity (Edge restarts after this phase).
  const envs = [
    [layout.edgeEnv, 'read'],
    [join(toolsRoot, 'private', 'edge-owner.env'), 'private'],
  ];
  for (const [path] of envs) {
    const next = serverEnvText(await readText(path), {
      branchId: identity.branch_id,
      deviceId: identity.device_id,
    });
    if (!replace) throw new Error('No replace');
    await replace(path, next);
  }
  return {
    branch_id: identity.branch_id,
    device_id: identity.device_id,
    files: [
      ...plan.files.map(({ path, access }) => ({ path, access })),
      ...envs.map(([path, access]) => ({ path, access })),
    ],
    services: plan.services,
    start_order: START_ORDER,
  };
}

async function replaceText(path, text) {
  const temp = path + '.point-install.tmp';
  const { rename, rm } = await import('node:fs/promises');
  // Left by a run stopped between writing and renaming it.
  await rm(temp, { force: true });
  await writeNew(temp, text);
  await rename(temp, path);
}

async function main(argv) {
  const [mode, ...rest] = argv;
  if (mode === 'layout' && rest.length === 1) {
    const l = pointLayout(rest[0]);
    process.stdout.write(
      JSON.stringify({ directories: l.directories, tunnel_key: l.tunnelKey }) + '\n',
    );
    return;
  }
  if (mode === 'write' && (rest.length === 3 || (rest.length === 4 && rest[3] === '--resume'))) {
    const [toolsRoot, claimDir, sourceCommit] = rest;
    const result = await writeServices({
      toolsRoot: resolve(toolsRoot),
      claimDir: resolve(claimDir),
      sourceCommit,
      resume: rest.length === 4,
      fs: { replaceText },
    });
    process.stdout.write(JSON.stringify(result) + '\n');
    return;
  }
  throw new Error('Invalid invocation');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(() => {
    console.error(JSON.stringify({ event: 'point_services_failed' }));
    process.exitCode = 1;
  });
}
