// «Установить основную кассу» (owner 02.12.2026), the claim step of the point server installer
// (docs/operations/point-server-install.md). The elevated installer runs it with the installed
// Node after the core: it hands the back-office code to the cloud once, together with the public
// half of the tunnel key made on this computer, and writes what the cloud returns into a directory
// only the installer can read:
//   device-identity.json  the edge identity (DeviceIdentitySchema, as the workers read it)
//   tunnel.json           {host, port, user} of the cloud tunnel
//   known_hosts           the pinned host key of that tunnel
//   fulfillment.json      {organization_id, producer_id} of the point's order transport, for the
//                         edge fulfillment_config
//   pos-sync.json         {organization_id, producer_id} of the register sales stream, for the
//                         edge local_order_streams (provisionEdgePosSync keeps it)
//   menu.json             {producer_id} of the point's menu stream when it already published
//                         menus (a replacement server): the edge cursor is fenced on it
//   desk.json             {terminal_id, code, expires_at}: the «Добавить кассу» code of «Касса 1»
//                         for the register on this computer, 10 minutes (absent when the cloud
//                         has device access off)
// Usage: node point-install-claim.mjs <https origin> <output directory> <tunnel key .pub>
// The code comes on stdin. Standard output is one JSON line without secrets (branch, device);
// a failure is one code word on standard error and exit code 2. The code and the token are never
// printed. A response lost after the cloud accepted the code cannot be repeated: the point then
// has a server, and the manager deactivates it in the back office before issuing a new code.
import { hostname } from 'node:os';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = /^ssh-ed25519 [A-Za-z0-9+/]{68}$/;

export class ClaimError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const fail = (code) => {
  throw new ClaimError(code);
};

/** The 4 digits as the back office shows them (03.12.2026), or null. */
export function claimCode(text) {
  const digits = String(text ?? '').replace(/[\s-]/g, '');
  return /^[0-9]{4}$/.test(digits) ? digits : null;
}

/** https only; plain http only to this computer (tests and a local stand). */
export function claimOrigin(text) {
  let url;
  try {
    url = new URL(String(text));
  } catch {
    return null;
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null;
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return null;
  return url.origin;
}

/** Windows computer names are at most 15 letters, digits and dashes. */
export function computerName(name = hostname()) {
  const clean = String(name)
    .replace(/[^A-Za-z0-9-]/g, '')
    .slice(0, 15);
  return clean || 'POINT-SERVER';
}

/** Exactly what the workers and the tunnel need, or UNAVAILABLE. */
export function parseClaim(raw) {
  const bad = () => fail('UNAVAILABLE');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad();
  const identity = raw.device_identity;
  const tunnel = raw.tunnel;
  const fulfillment = raw.fulfillment;
  const posSync = raw.pos_sync;
  const desk = raw.desk;
  if (
    !identity ||
    !UUID.test(identity.device_id ?? '') ||
    !UUID.test(identity.branch_id ?? '') ||
    !/^[a-f0-9]{64}$/.test(identity.token ?? '') ||
    typeof identity.expires_at !== 'string' ||
    !(Date.parse(identity.expires_at) > Date.now()) ||
    raw.branch?.id !== identity.branch_id ||
    raw.server?.id !== identity.device_id
  )
    bad();
  if (
    !tunnel ||
    !/^[a-z0-9.-]{1,253}$/.test(tunnel.host ?? '') ||
    !Number.isInteger(tunnel.port) ||
    tunnel.port < 1 ||
    tunnel.port > 65535 ||
    !/^[a-z_][a-z0-9_-]{0,31}$/.test(tunnel.user ?? '') ||
    !KEY.test(tunnel.host_key ?? '')
  )
    bad();
  for (const stream of [fulfillment, posSync])
    if (
      !stream ||
      stream.organization_id !== fulfillment?.organization_id ||
      !UUID.test(stream.organization_id ?? '') ||
      !UUID.test(stream.producer_id ?? '')
    )
      bad();
  if (fulfillment.producer_id === posSync.producer_id) bad();
  // A cloud before 03.12.2026 sends no menu; null when the point never published a menu.
  const menu = raw.menu ?? null;
  if (menu !== null && (typeof menu !== 'object' || !UUID.test(menu.producer_id ?? ''))) bad();
  if (
    desk !== null &&
    (!desk ||
      !UUID.test(desk.terminal_id ?? '') ||
      !/^([0-9a-f]{4}-){7}[0-9a-f]{4}$/.test(desk.code ?? '') ||
      typeof desk.expires_at !== 'string' ||
      !Number.isFinite(Date.parse(desk.expires_at)))
  )
    bad();
  return {
    identity: {
      device_id: identity.device_id,
      branch_id: identity.branch_id,
      token: identity.token,
      expires_at: new Date(identity.expires_at).toISOString(),
    },
    tunnel: { host: tunnel.host, port: tunnel.port, user: tunnel.user, hostKey: tunnel.host_key },
    fulfillment: {
      organization_id: fulfillment.organization_id,
      producer_id: fulfillment.producer_id,
    },
    posSync: { organization_id: posSync.organization_id, producer_id: posSync.producer_id },
    menu: menu ? { producer_id: menu.producer_id } : null,
    desk: desk
      ? {
          terminal_id: desk.terminal_id,
          code: desk.code,
          expires_at: new Date(desk.expires_at).toISOString(),
        }
      : null,
    branch: {
      id: identity.branch_id,
      // The point's own row in the edge database (branch_config) is made from these.
      code:
        typeof raw.branch.code === 'string' && /^[\w.-]{1,40}$/.test(raw.branch.code)
          ? raw.branch.code
          : 'point',
      name: typeof raw.branch.name === 'string' ? raw.branch.name.slice(0, 120) : '',
    },
  };
}

const ANSWERS = {
  400: 'INVALID_REQUEST',
  404: 'INVALID_CODE',
  409: 'POINT_HAS_SERVER',
  429: 'RATE_LIMITED',
};

/** One POST; the code is in the body only, never in the URL or an error. */
export async function claimPoint({
  fetch: fetchImpl = globalThis.fetch,
  origin,
  code,
  publicKey,
  name = computerName(),
}) {
  const base = claimOrigin(origin);
  const formatted = claimCode(code);
  if (!base || !formatted || !KEY.test(publicKey ?? '')) fail('INVALID_REQUEST');
  let response;
  try {
    response = await fetchImpl(base + '/v1/point-install/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        code: formatted,
        computer_name: computerName(name),
        tunnel_public_key: publicKey,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    fail('OFFLINE');
  }
  if (response.status !== 200) fail(ANSWERS[response.status] ?? 'UNAVAILABLE');
  const text = await response.text();
  if (text.length > 16_384) fail('UNAVAILABLE');
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    fail('UNAVAILABLE');
  }
  return parseClaim(raw);
}

/** The ssh known_hosts line for the pinned key. */
export const knownHosts = ({ host, port, hostKey }) =>
  (port === 22 ? host : `[${host}]:${port}`) + ' ' + hostKey + '\n';

/** Writes the claim files (module comment); never over an existing one. */
export async function writeClaim(directory, claim) {
  const files = [
    ['device-identity.json', JSON.stringify(claim.identity) + '\n'],
    [
      'tunnel.json',
      JSON.stringify({
        host: claim.tunnel.host,
        port: claim.tunnel.port,
        user: claim.tunnel.user,
      }) + '\n',
    ],
    ['known_hosts', knownHosts(claim.tunnel)],
    ['fulfillment.json', JSON.stringify(claim.fulfillment) + '\n'],
    ['pos-sync.json', JSON.stringify(claim.posSync) + '\n'],
    ...(claim.desk ? [['desk.json', JSON.stringify(claim.desk) + '\n']] : []),
    ...(claim.menu ? [['menu.json', JSON.stringify(claim.menu) + '\n']] : []),
    [
      'branch.json',
      JSON.stringify({
        id: claim.branch.id,
        code: claim.branch.code,
        name: claim.branch.name || 'PickChick',
      }) + '\n',
    ],
  ];
  for (const [name, text] of files) {
    const handle = await open(join(directory, name), 'wx', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}

async function readStdin(limit = 200) {
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > limit) fail('INVALID_REQUEST');
  }
  return text.trim();
}

async function main(argv) {
  const [origin, directory, publicKeyPath, ...extra] = argv;
  if (extra.length || !origin || !directory || !publicKeyPath) fail('INVALID_REQUEST');
  const publicKey = (await readFile(publicKeyPath, 'utf8')).trim().split(' ').slice(0, 2).join(' ');
  const claim = await claimPoint({ origin, code: await readStdin(), publicKey });
  await writeClaim(directory, claim);
  process.stdout.write(
    JSON.stringify({
      branch_id: claim.branch.id,
      branch_name: claim.branch.name,
      device_id: claim.identity.device_id,
      expires_at: claim.identity.expires_at,
      desk: claim.desk ? { terminal_id: claim.desk.terminal_id } : null,
    }) + '\n',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write((error instanceof ClaimError ? error.code : 'FAILED') + '\n');
    process.exitCode = 2;
  });
}
