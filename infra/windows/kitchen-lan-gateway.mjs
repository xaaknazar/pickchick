import { createServer } from 'node:https';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { TextDecoder } from 'node:util';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  PROFILES,
  PROFILE_NAMES,
  POS_MEDIA_PATH,
  POS_PAIR_PROOF_PATH,
  POS_LAN_KEYS_PATH,
  LAN_CERTIFICATE_HEADER,
  allowedKitchenRoute,
  allowedPairingRoute,
} from './lan-route-profiles.mjs';

export { allowedKitchenRoute };
export function privateIPv4(value) {
  if (typeof value !== 'string' || isIP(value) !== 4) return false;
  const [a, b] = value.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** New format (cutover CL-4): up to 32 clients, each with one profile. */
export const MAX_CLIENTS = 32;
/** Old format `clientAddresses`: every address is a kitchen client, limits as before. */
export const MAX_LEGACY_CLIENTS = 20;
const LEGACY_MAX_CONNECTIONS = 40;
const DEFAULT_MAX_CONNECTIONS = 64;
/**
 * A monoblock that the router may give another IPv4 at any time (17.11.2026: the kitchen got a
 * new DHCP address and lost the server) proves itself with its own key instead: 32 random bytes,
 * base64url, sent in this header over the pinned TLS. The server keeps only the SHA-256 of each
 * key (`keySha256` in clients[]); the header is never forwarded to the edge.
 */
export const LAN_KEY_HEADER = 'x-pickchick-lan-key';
const LAN_KEY = /^[A-Za-z0-9_-]{43}$/;
const KEY_SHA256 = /^[0-9a-f]{64}$/;
/** With anyAddress the whole local subnet reaches the port: one address cannot take all slots. */
export const MAX_CONNECTIONS_PER_ADDRESS = 24;
export const lanKeySha256 = (key) => createHash('sha256').update(key, 'utf8').digest('hex');
const label = (value) =>
  typeof value === 'string' &&
  value.length >= 1 &&
  value.length <= 60 &&
  [...value].every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127);

/**
 * Client address -> profile name. `clientAddresses` (the format installed before the cutover)
 * makes every address a `kitchen` client and keeps 40 connections; `clients[]` names a profile
 * per address or per key (`keySha256`). The server's own address is always a kitchen client, as
 * before, so the installer's check keeps working from the server.
 *
 * `anyAddress: true` (set by update-kitchen-lan-clients.ps1 when a client has a key): the
 * gateway listens on every IPv4 of the server, so it keeps working when the router gives the
 * server another address; the Host header must then name the address the connection came in
 * on, and "the server itself" is a connection from that same address, not bindAddress.
 */
export function clientProfiles({
  bindAddress,
  anyAddress,
  posPairing,
  clientAddresses,
  clients,
  maxConnections,
}) {
  // «Подключение кассы» needs a monoblock the gateway does not know yet to reach it, so it comes
  // only with anyAddress (the whole local subnet, at most 24 connections per address).
  if (
    !privateIPv4(bindAddress) ||
    (anyAddress !== undefined && anyAddress !== true) ||
    (posPairing !== undefined && (posPairing !== true || anyAddress !== true))
  )
    throw new Error('INVALID_LAN_GATEWAY_CONFIG');
  if (clientAddresses !== undefined) {
    if (
      anyAddress !== undefined ||
      posPairing !== undefined ||
      clients !== undefined ||
      maxConnections !== undefined ||
      !Array.isArray(clientAddresses) ||
      !clientAddresses.length ||
      clientAddresses.length > MAX_LEGACY_CLIENTS ||
      clientAddresses.some((address) => !privateIPv4(address)) ||
      new Set(clientAddresses).size !== clientAddresses.length
    )
      throw new Error('INVALID_LAN_GATEWAY_CONFIG');
    return {
      format: 'clientAddresses',
      profiles: new Map([bindAddress, ...clientAddresses].map((address) => [address, 'kitchen'])),
      keys: new Map(),
      anyAddress: false,
      maxConnections: LEGACY_MAX_CONNECTIONS,
    };
  }
  // No clients at all only for a point server that so far has just its own desks paired by code
  // («Установить основную кассу»): posPairing on, which itself needs anyAddress.
  if (
    !Array.isArray(clients) ||
    (!clients.length && posPairing !== true) ||
    clients.length > MAX_CLIENTS ||
    (maxConnections !== undefined &&
      (!Number.isInteger(maxConnections) || maxConnections < 16 || maxConnections > 256))
  )
    throw new Error('INVALID_LAN_GATEWAY_CONFIG');
  // With anyAddress the old bindAddress may belong to another device after a DHCP change.
  const profiles = new Map(anyAddress ? [] : [[bindAddress, 'kitchen']]);
  const keys = new Map();
  for (const client of clients) {
    if (
      !client ||
      typeof client !== 'object' ||
      Array.isArray(client) ||
      Object.keys(client).some(
        (key) => !['address', 'keySha256', 'profile', 'label'].includes(key),
      ) ||
      (client.address === undefined) === (client.keySha256 === undefined) ||
      (client.address !== undefined &&
        (!privateIPv4(client.address) ||
          client.address === bindAddress ||
          profiles.has(client.address))) ||
      (client.keySha256 !== undefined &&
        (typeof client.keySha256 !== 'string' ||
          !KEY_SHA256.test(client.keySha256) ||
          keys.has(client.keySha256))) ||
      !PROFILE_NAMES.includes(client.profile) ||
      (client.label !== undefined && !label(client.label))
    )
      throw new Error('INVALID_LAN_GATEWAY_CONFIG');
    if (client.address !== undefined) profiles.set(client.address, client.profile);
    else keys.set(client.keySha256, client.profile);
  }
  return {
    format: 'clients',
    profiles,
    keys,
    anyAddress: anyAddress === true,
    posPairing: posPairing === true,
    maxConnections: maxConnections ?? DEFAULT_MAX_CONNECTIONS,
  };
}

/** How long a list of paired desks read from the edge is trusted, and how often an unknown key
 *  may make the gateway read it again. */
export const POS_KEYS_TTL_MS = 15000;
export const POS_KEYS_REFRESH_MS = 2000;
/**
 * LAN keys of desks paired by code live on the edge (02.12.2026), not in clients.json: the gateway
 * reads their SHA-256 over loopback. An unknown key makes it read the list again at most once per
 * POS_KEYS_REFRESH_MS; an unreadable list admits no desk by key.
 */
export function posKeyDirectory({ edgePort, timeoutMs, now = Date.now, fetcher = fetch }) {
  let at = -Infinity;
  let keys = new Set();
  let loading;
  const load = async () => {
    const response = await fetcher(`http://127.0.0.1:${edgePort}${POS_LAN_KEYS_PATH}`, {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return new Set();
    }
    if (
      !response.ok ||
      !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')
    )
      throw new Error('POS_KEYS_UNAVAILABLE');
    const reader = response.body?.getReader();
    const bytes = reader && (await readLimited(reader, 16384));
    if (!bytes) throw new Error('POS_KEYS_UNAVAILABLE');
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (
      !value ||
      typeof value !== 'object' ||
      !Array.isArray(value.keys) ||
      value.keys.length > 64 ||
      value.keys.some((key) => typeof key !== 'string' || !KEY_SHA256.test(key))
    )
      throw new Error('POS_KEYS_UNAVAILABLE');
    return new Set(value.keys);
  };
  return async (sha256) => {
    const age = now() - at;
    if (age < POS_KEYS_TTL_MS && keys.has(sha256)) return true;
    if (age < POS_KEYS_REFRESH_MS) return false;
    loading ??= load().finally(() => {
      loading = undefined;
    });
    try {
      keys = await loading;
      at = now();
    } catch {
      keys = new Set();
      at = now();
    }
    return keys.has(sha256);
  };
}

async function readLimited(reader, limit) {
  const parts = [];
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return Buffer.concat(parts);
    size += chunk.value.length;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    parts.push(chunk.value);
  }
}

/** Dedicated LAN boundary. PostgreSQL, owner commands and cloud transport remain loopback-only.
 *  The profile of each request comes from the client's key when it sends one, else from the
 *  client IPv4 (lan-route-profiles.mjs). */
export function createKitchenLanGateway({
  bindAddress,
  anyAddress,
  posPairing,
  posKeys,
  port = 3443,
  clientAddresses,
  clients,
  maxConnections,
  edgePort = 3101,
  pfx,
  passphrase,
  timeoutMs = 10000,
}) {
  const access = clientProfiles({
    bindAddress,
    anyAddress,
    posPairing,
    clientAddresses,
    clients,
    maxConnections,
  });
  if (
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    port === edgePort ||
    !Number.isInteger(edgePort) ||
    edgePort < 1 ||
    edgePort > 65535 ||
    !Buffer.isBuffer(pfx) ||
    !pfx.length ||
    pfx.length > 65536 ||
    typeof passphrase !== 'string' ||
    passphrase.length < 32 ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 15000
  )
    throw new Error('INVALID_LAN_GATEWAY_CONFIG');
  const knownPosKey =
    access.format === 'clients' ? (posKeys ?? posKeyDirectory({ edgePort, timeoutMs })) : null;
  let certificateSha256;
  const server = createServer(
    {
      pfx,
      passphrase,
      minVersion: 'TLSv1.2',
      maxHeaderSize: 8192,
      requestTimeout: 20000,
      headersTimeout: 10000,
      keepAliveTimeout: 5000,
    },
    async (req, res) => {
      const respond = (status, body, retry) => {
        if (res.destroyed) return;
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          ...(retry ? { 'Retry-After': retry } : {}),
        });
        res.end(status === 204 ? undefined : JSON.stringify(body));
      };
      const respondBytes = (status, type, bytes, retry) => {
        if (res.destroyed) return;
        res.writeHead(status, {
          'Content-Type': type,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': String(bytes.length),
          ...(retry ? { 'Retry-After': retry } : {}),
        });
        res.end(bytes);
      };
      const { localAddress, remoteAddress } = req.socket;
      const key = req.headers[LAN_KEY_HEADER];
      // A key decides alone: an unknown key is refused even from a listed address. A key that is
      // not in clients.json may belong to a desk paired by code (the edge's list, profile pos).
      let name;
      if (key !== undefined) {
        if (typeof key === 'string' && LAN_KEY.test(key)) {
          const sha256 = lanKeySha256(key);
          name =
            access.keys.get(sha256) ??
            (knownPosKey && (await knownPosKey(sha256)) ? 'pos' : undefined);
        }
      } else if (access.anyAddress && remoteAddress === localAddress)
        // The server's own monoblock. Its desk («Установить основную кассу») pairs by code over
        // 127.0.0.1 like any other desk: with posPairing, exactly the two pairing routes; every
        // other keyless request from here stays the kitchen's.
        name =
          access.posPairing && allowedPairingRoute(req.method, req.url ?? '')
            ? 'pairing'
            : 'kitchen';
      else name = access.profiles.get(remoteAddress) ?? (access.posPairing ? 'pairing' : undefined);
      const profile = name === undefined ? undefined : PROFILES[name];
      const host = `${access.anyAddress ? localAddress : bindAddress}:${port}`;
      if (
        !profile ||
        req.headers.host !== host ||
        req.headers.origin ||
        req.headers['sec-fetch-site']
      ) {
        req.resume();
        respond(403, { code: 'FORBIDDEN' });
        return;
      }
      const path = req.url ?? '';
      if (req.method === 'GET' && path === '/healthz') {
        respond(200, { status: 'ok', service: 'pickchick-kitchen-lan' });
        return;
      }
      if (!profile.allows(req.method, path)) {
        req.resume();
        respond(404, { code: 'NOT_FOUND' });
        return;
      }
      const headers = { Accept: 'application/json' };
      if (name === 'pairing' && path === POS_PAIR_PROOF_PATH) {
        // The desk checks the edge's proof against the certificate it saw: name this one.
        const raw = req.socket.getCertificate?.()?.raw;
        if (!raw) {
          req.resume();
          respond(503, { code: 'SERVICE_UNAVAILABLE' });
          return;
        }
        certificateSha256 ??= createHash('sha256').update(raw).digest('hex');
        headers[LAN_CERTIFICATE_HEADER] = certificateSha256;
      }
      for (const name of profile.headers) {
        const value = req.headers[name];
        if (value !== undefined && (typeof value !== 'string' || value.length > 200)) {
          req.resume();
          respond(400, { code: 'INVALID_REQUEST' });
          return;
        }
        if (value) headers[name] = value;
      }
      let body;
      const limit = profile.bodyLimit(path);
      if (req.method === 'POST' && !profile.bodyless.includes(path)) {
        if (req.headers['content-type'] !== 'application/json') {
          req.resume();
          respond(415, { code: 'INVALID_REQUEST' });
          return;
        }
        if (Number(req.headers['content-length'] ?? 0) > limit) {
          req.resume();
          respond(413, { code: 'INVALID_REQUEST' });
          return;
        }
        try {
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > limit) {
              respond(413, { code: 'INVALID_REQUEST' });
              return;
            }
            chunks.push(chunk);
          }
          body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
          JSON.parse(body);
        } catch {
          respond(400, { code: 'INVALID_REQUEST' });
          return;
        }
        headers['Content-Type'] = 'application/json';
      } else if (
        req.headers['transfer-encoding'] ||
        Number(req.headers['content-length'] ?? 0) > 0
      ) {
        req.resume();
        respond(400, { code: 'INVALID_REQUEST' });
        return;
      }
      try {
        const upstream = await fetch(`http://127.0.0.1:${edgePort}${path}`, {
          method: req.method,
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
          ...(body === undefined ? {} : { body }),
        });
        if (upstream.status === 204) {
          await upstream.body?.cancel();
          respond(204);
          return;
        }
        const type = upstream.headers.get('content-type') ?? '';
        // A menu photo of a cash desk: WebP bytes only; the desk checks their SHA-256 itself.
        if (profile.mediaLimit && upstream.status === 200 && POS_MEDIA_PATH.test(path)) {
          const reader = upstream.body?.getReader();
          const bytes =
            reader &&
            /^image\/webp$/i.test(type) &&
            Number(upstream.headers.get('content-length') ?? 0) <= profile.mediaLimit
              ? await readLimited(reader, profile.mediaLimit)
              : null;
          if (!bytes) {
            await reader?.cancel().catch(() => {});
            respond(502, { code: 'INVALID_RESPONSE' });
            return;
          }
          respondBytes(200, 'image/webp', bytes);
          return;
        }
        if (
          !/^application\/json(?:;|$)/i.test(type) ||
          Number(upstream.headers.get('content-length') ?? 0) > profile.responseLimit
        ) {
          await upstream.body?.cancel();
          respond(502, { code: 'INVALID_RESPONSE' });
          return;
        }
        const reader = upstream.body?.getReader();
        if (!reader) throw new Error();
        const bytes = await readLimited(reader, profile.responseLimit);
        if (!bytes) {
          respond(502, { code: 'INVALID_RESPONSE' });
          return;
        }
        let value;
        try {
          value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        } catch {
          respond(502, { code: 'INVALID_RESPONSE' });
          return;
        }
        const retry =
          upstream.status === 429 &&
          /^[1-9][0-9]{0,3}$/.test(upstream.headers.get('retry-after') ?? '')
            ? upstream.headers.get('retry-after')
            : undefined;
        // A cash desk gets the edge's bytes as they are (validated JSON), like over loopback.
        if (profile.rawJson)
          respondBytes(upstream.status, 'application/json; charset=utf-8', bytes, retry);
        else respond(upstream.status, value, retry);
      } catch {
        respond(504, { code: 'EDGE_TIMEOUT' });
      }
    },
  );
  server.maxConnections = access.maxConnections;
  if (access.anyAddress) {
    const open = new Map();
    server.on('connection', (socket) => {
      const address = socket.remoteAddress;
      const count = (open.get(address) ?? 0) + 1;
      if (
        !address ||
        !(privateIPv4(address) || address === '127.0.0.1') ||
        count > MAX_CONNECTIONS_PER_ADDRESS
      ) {
        socket.destroy();
        return;
      }
      open.set(address, count);
      socket.once('close', () => {
        const left = open.get(address) - 1;
        if (left > 0) open.set(address, left);
        else open.delete(address);
      });
    });
  }
  server.on('tlsClientError', () => {});
  return server;
}

const CONFIG_KEYS = [
  'bindAddress',
  'anyAddress',
  'posPairing',
  'port',
  'clientAddresses',
  'clients',
  'maxConnections',
  'edgePort',
  'pfxPath',
  'passphrase',
];
/**
 * Reads the private service config (written by install-kitchen-lan.ps1 in the old format or by
 * update-kitchen-lan-clients.ps1) and builds the gateway without listening. The summary holds
 * no address, key or secret: format, client count per profile (address and key clients),
 * whether it listens on every address, and the connection limit.
 */
export async function loadKitchenLanGateway(configPath) {
  const raw = await readFile(configPath);
  if (raw.length > 16384) throw new Error('INVALID_LAN_GATEWAY_CONFIG');
  const config = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  if (
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    Object.keys(config).some((key) => !CONFIG_KEYS.includes(key)) ||
    typeof config.pfxPath !== 'string'
  )
    throw new Error('INVALID_LAN_GATEWAY_CONFIG');
  const { pfxPath, ...settings } = config;
  const server = createKitchenLanGateway({ ...settings, pfx: await readFile(pfxPath) });
  const { format, profiles, keys, anyAddress, posPairing, maxConnections } =
    clientProfiles(settings);
  const clients = Object.fromEntries(PROFILE_NAMES.map((name) => [name, 0]));
  for (const [address, name] of profiles) if (address !== settings.bindAddress) clients[name]++;
  for (const name of keys.values()) clients[name]++;
  return {
    server,
    settings,
    summary: { format, clients, anyAddress, ...(posPairing ? { posPairing } : {}), maxConnections },
  };
}

async function main() {
  // `--check <config>`: the config and the PFX passphrase are valid; nothing listens. Used by
  // update-kitchen-lan-clients.ps1 before it stops the running service.
  const check = process.argv.length === 4 && process.argv[2] === '--check';
  if (process.argv.length !== 3 && !check) throw new Error('INVALID_LAN_GATEWAY_CONFIG');
  const { server, settings, summary } = await loadKitchenLanGateway(process.argv.at(-1));
  if (check) {
    console.log(JSON.stringify({ check: 'LAN_GATEWAY_CONFIG_OK', ...summary }));
    return;
  }
  server.on('error', () => {
    console.error('LAN_GATEWAY_UNAVAILABLE');
    process.exitCode = 1;
    server.close();
  });
  server.listen(settings.port ?? 3443, settings.anyAddress ? '0.0.0.0' : settings.bindAddress, () =>
    console.log('KITCHEN_LAN_READY'),
  );
  for (const signal of ['SIGTERM', 'SIGINT'])
    process.on(signal, () => {
      server.close();
      server.closeAllConnections();
    });
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch(() => {
    console.error('LAN_GATEWAY_START_FAILED');
    process.exitCode = 1;
  });
