/**
 * «Подключение кассы» (owner decision 02.12.2026): a cash desk on its own monoblock links to its
 * point by a one-time back-office code, without scripts. Main process only; nothing here is
 * reachable from the renderer except through the narrow pairing IPC in main.mjs.
 *
 * 1. The desk makes its own LAN key once (32 random bytes, base64url) and keeps it in its profile
 *    (lan-key.json). Only its SHA-256 leaves the desk, in the pair request.
 * 2. It looks for the point's LAN gateway (port 3443) in its own private subnets and records the
 *    certificate each answering server shows. That certificate is not trusted yet.
 * 3. POST terminals/pos/proof with a fresh nonce: the edge answers, for every desk code waiting
 *    there, HMAC(SHA-256(code), label | certificate SHA-256 | nonce), the certificate named by the
 *    gateway itself. A server that does not know this code cannot produce a matching proof, so the
 *    desk keeps the certificate only on a match.
 * 4. Over a connection pinned to exactly that certificate: POST terminals/pos/pair with the code
 *    and the SHA-256 of the desk key. The answer names the desk terminal.
 * 5. config.json gets edgeHost, edgePort 3443, the certificate, terminalId and `lanKey: true`.
 *
 * Afterwards every edge request carries the key (x-pickchick-lan-key) over a connection pinned to
 * that certificate by SHA-256, and a server that moved to another address is found again in the
 * subnet by the same certificate (createLanLink, as the kitchen does since 0.4.6).
 * Server side: packages/local-orders/src/terminal-access.ts (posProof, posPair) and
 * infra/windows/kitchen-lan-gateway.mjs (posPairing).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import { copyFile, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { request as requestHttp } from 'node:http';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { connect as connectTls } from 'node:tls';
import { TextDecoder } from 'node:util';

/** Header and format of the monoblock's own LAN key (infra/windows/kitchen-lan-gateway.mjs). */
export const LAN_KEY_HEADER = 'x-pickchick-lan-key';
export const LAN_KEY = /^[A-Za-z0-9_-]{43}$/;
/** The LAN gateway of the point server (cutover CL-4). */
export const PAIRING_PORT = 3443;
export const POS_PAIR_PROOF_PATH = '/edge/v1/terminals/pos/proof';
export const POS_PAIR_PATH = '/edge/v1/terminals/pos/pair';
/** packages/contracts/src/device-access.ts POS_PAIR_PROOF_LABEL. */
export const POS_PAIR_PROOF_LABEL = 'pickchick-pos-pair-v1';
export const LAN_KEY_FILE = 'lan-key.json';
const LAN_KEY_FORMAT = 'pickchick-pos-lan-key-v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX64 = /^[0-9a-f]{64}$/;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export function privateIPv4(value) {
  if (typeof value !== 'string' || isIP(value) !== 4) return false;
  const [a, b] = value.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
/**
 * The code as the edge stores it: 32 hex characters. The back office shows it grouped
 * (`xxxx-xxxx-...`); dashes, spaces and letter case are ignored. Anything else: null.
 */
export function normalizePairCode(value) {
  if (typeof value !== 'string' || value.length > 64) return null;
  const code = value.replace(/[\s-]/g, '').toLowerCase();
  return /^[0-9a-f]{32}$/.test(code) ? code : null;
}
/** What the gateway and the edge keep of a LAN key (kitchen-lan-gateway.mjs lanKeySha256). */
export const lanKeySha256 = (key) => createHash('sha256').update(key, 'utf8').digest('hex');
/** terminal-access.ts posPairProof: the key is the code's SHA-256 as raw bytes. */
export function posPairProof(codeHash, certificateSha256, nonce) {
  return createHmac('sha256', Buffer.from(codeHash, 'hex'))
    .update(`${POS_PAIR_PROOF_LABEL}|${certificateSha256}|${nonce}`)
    .digest('hex');
}
/** True only when one returned proof is ours for exactly this certificate and nonce. */
export function proofMatches({ code, certificateSha256, nonce, proofs }) {
  const normalized = normalizePairCode(code);
  if (
    !normalized ||
    !HEX64.test(certificateSha256 ?? '') ||
    !HEX64.test(nonce ?? '') ||
    !Array.isArray(proofs)
  )
    return false;
  const expected = Buffer.from(posPairProof(sha256(normalized), certificateSha256, nonce), 'hex');
  let match = false;
  for (const proof of proofs.slice(0, 10))
    if (typeof proof === 'string' && HEX64.test(proof))
      match = timingSafeEqual(expected, Buffer.from(proof, 'hex')) || match;
  return match;
}
export const certificatePem = (der) =>
  `-----BEGIN CERTIFICATE-----\n${Buffer.from(der)
    .toString('base64')
    .match(/.{1,64}/g)
    .join('\n')}\n-----END CERTIFICATE-----\n`;

const ipv4Number = (address) =>
  address.split('.').reduce((value, part) => value * 256 + Number(part), 0);
const ipv4Text = (value) =>
  [Math.floor(value / 16777216), Math.floor(value / 65536) % 256, Math.floor(value / 256) % 256]
    .concat(value % 256)
    .join('.');
/**
 * Where to look for the point server: every address of this monoblock's private IPv4 subnets
 * (at most the /22 around each own address), without its own addresses and without `preferred`.
 * Nearest to `preferred` first (a router hands out neighbouring addresses); without `preferred`
 * (the first pairing) nearest to this monoblock's own address. Same rules as the kitchen
 * (apps/kitchen/server.mjs lanCandidates).
 */
export function lanCandidates(preferred, interfaces, limit = 1024) {
  const origin = preferred === undefined || preferred === null ? null : ipv4Number(preferred);
  const own = new Set();
  const found = new Set();
  for (const entries of Object.values(interfaces ?? {}))
    for (const entry of entries ?? []) {
      if (!entry || entry.internal || !['IPv4', 4].includes(entry.family)) continue;
      if (!privateIPv4(entry.address)) continue;
      const prefix = Number(String(entry.cidr ?? '').split('/')[1]);
      if (!Number.isInteger(prefix) || prefix < 8 || prefix > 30) continue;
      const address = ipv4Number(entry.address);
      own.add(address);
      const size = 2 ** (32 - Math.max(prefix, 22));
      const network = address - (address % size);
      for (let value = network + 1; value < network + size - 1; value++) found.add(value);
    }
  const ownList = [...own];
  const distance =
    origin === null
      ? (value) => Math.min(...ownList.map((address) => Math.abs(value - address)))
      : (value) => Math.abs(value - origin);
  return [...found]
    .filter((value) => value !== origin && !own.has(value))
    .map((value) => [distance(value), value])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    .slice(0, limit)
    .map(([, value]) => ipv4Text(value));
}

/**
 * One TLS connection to host:port. With `pem` it is pinned: the server must show exactly that
 * certificate (by SHA-256), checked by TLS before any request byte, the key included, is sent;
 * the IP need not be in its subjectAltName. Without `pem` (the pairing probe only) any
 * certificate is accepted and the caller trusts nothing it says yet. `dial` (tests only) gives
 * the TCP socket for host:port.
 */
function dialTls({ host, port, pem, timeoutMs, signal, dial }) {
  return new Promise((resolve, reject) => {
    const pin = pem ? new X509Certificate(pem).fingerprint256 : null;
    let settled = false;
    const socket = connectTls({
      host,
      port,
      minVersion: 'TLSv1.2',
      ALPNProtocols: ['http/1.1'],
      ...(pin
        ? {
            ca: pem,
            rejectUnauthorized: true,
            checkServerIdentity: (_name, certificate) =>
              certificate?.fingerprint256 === pin
                ? undefined
                : new Error('LAN_CERTIFICATE_MISMATCH'),
          }
        : { rejectUnauthorized: false }),
      ...(dial ? { socket: dial(host, port) } : {}),
    });
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      if (!error) {
        resolve(socket);
        return;
      }
      socket.destroy();
      reject(error);
    };
    const aborted = () => finish(signal.reason ?? new Error('LAN_ABORTED'));
    const timer = setTimeout(() => finish(new Error('LAN_CONNECT_TIMEOUT')), timeoutMs);
    // Stays attached: a later socket error also reaches the HTTP request, never the process.
    socket.on('error', finish);
    socket.once('secureConnect', () => finish());
    if (signal?.aborted) aborted();
    else signal?.addEventListener('abort', aborted, { once: true });
  });
}
/** The certificate (DER) a server on host:port shows, or a rejection. Sends no request. */
export async function probeCertificate(host, port, { timeoutMs = 1000, signal, dial } = {}) {
  const socket = await dialTls({ host, port, timeoutMs, signal, dial });
  try {
    const raw = socket.getPeerCertificate()?.raw;
    if (!Buffer.isBuffer(raw) || !raw.length) throw new Error('LAN_NO_CERTIFICATE');
    return Buffer.from(raw);
  } finally {
    socket.destroy();
  }
}
/** An HTTP answer as a Response, like protocol.mjs pinnedRequest (redirects stay unfollowed). */
const receive = (resolve, reject) => (response) => {
  const status = response.statusCode ?? 502;
  try {
    const headers = new globalThis.Headers();
    for (const key of ['content-type', 'content-length', 'retry-after']) {
      const value = response.headers[key];
      if (typeof value === 'string') headers.set(key, value);
    }
    const empty = [204, 205, 304].includes(status) || (status >= 300 && status < 400);
    if (empty) response.resume();
    resolve(new Response(empty ? null : Readable.toWeb(response), { status, headers }));
  } catch (error) {
    response.destroy();
    reject(error);
  }
};
function send(socket, { host, port, path, method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const upstream = requestHttp(
      {
        host,
        port,
        path,
        method,
        // The gateway accepts exactly the address the connection came in on as Host.
        headers: { ...headers, Host: `${host}:${port}` },
        createConnection: () => socket,
        signal,
      },
      receive(resolve, reject),
    );
    upstream.once('error', (error) => {
      socket.destroy();
      reject(error);
    });
    upstream.end(body);
  });
}
async function readJson(response, limit = 16384) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return null;
  }
}

/**
 * The edge of a desk linked by code (config `lanKey: true`). Every connection must show the
 * pinned certificate (SHA-256 of the configured PEM) before any request byte is sent; every
 * request carries the desk's key. When the current address does not answer so, one search of
 * the local subnet runs at a time (waiting requests share it, a failed search is not repeated for
 * `retryAfterMs`) and a found address becomes the current one. Nothing is written to disk: a
 * restart tries edgeHost first. One TLS connection per request, as for every remote edge.
 */
export function createLanLink(
  { edgeHost, edgePort, edgeCertificatePem },
  {
    lanKey,
    dial,
    interfaces = networkInterfaces,
    connectTimeoutMs = 3000,
    probeTimeoutMs = 1000,
    concurrency = 64,
    retryAfterMs = 30000,
  } = {},
) {
  if (typeof lanKey !== 'string' || !LAN_KEY.test(lanKey)) throw new Error('INVALID_POS_CONFIG');
  let current = edgeHost;
  let search = null;
  let failedAt = -Infinity;
  const pinned = (host, timeoutMs, signal) =>
    dialTls({ host, port: edgePort, pem: edgeCertificatePem, timeoutMs, signal, dial });
  const scan = async () => {
    const list = lanCandidates(current, interfaces());
    const stop = new AbortController();
    let next = 0;
    let found = null;
    const worker = async () => {
      while (!found && next < list.length) {
        const host = list[next++];
        try {
          (await pinned(host, probeTimeoutMs, stop.signal)).destroy();
          if (!found) {
            found = host;
            stop.abort();
          }
        } catch {
          // Nothing listens there, or another certificate: not this server.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
    return found;
  };
  const find = (signal) => {
    if (!search) {
      if (Date.now() - failedAt < retryAfterMs) return Promise.resolve(null);
      search = scan()
        .catch(() => null)
        .then((found) => {
          if (found) current = found;
          else failedAt = Date.now();
          return found;
        })
        .finally(() => {
          search = null;
        });
    }
    // A request that gives up does not stop the search; the next request uses its result.
    const shared = search;
    return new Promise((resolve, reject) => {
      const aborted = () => reject(signal.reason ?? new Error('LAN_ABORTED'));
      if (signal?.aborted) {
        aborted();
        return;
      }
      signal?.addEventListener('abort', aborted, { once: true });
      shared.then(resolve, reject).finally(() => signal?.removeEventListener('abort', aborted));
    });
  };
  return {
    get host() {
      return current;
    },
    async request(path, init) {
      let host = current;
      let socket;
      try {
        socket = await pinned(host, connectTimeoutMs, init.signal);
      } catch (error) {
        if (init.signal?.aborted) throw error;
        const found = await find(init.signal);
        if (!found) throw error;
        host = found;
        socket = await pinned(host, connectTimeoutMs, init.signal);
      }
      return send(socket, {
        host,
        port: edgePort,
        path,
        method: init.method,
        headers: { ...init.headers, [LAN_KEY_HEADER]: lanKey },
        body: init.body,
        signal: init.signal,
      });
    },
  };
}

/** A pairing failure the cash desk can act on; `code` selects the message (PAIRING_MESSAGES). */
export class PairingError extends Error {
  constructor(code, { retryAfter, rotateKey = false } = {}) {
    super(code);
    this.code = code;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
    this.rotateKey = rotateKey;
  }
}
/** Plain Russian for the cashier, one per PairingError code. */
export const PAIRING_MESSAGES = Object.freeze({
  INVALID_CODE: 'Проверьте код: 4 цифры из бэк-офиса или длинный код из 32 знаков',
  CODE_REJECTED: 'Код не подошёл или устарел. Попросите новый код в бэк-офисе',
  NOT_FOUND: 'Сервер точки не найден в сети. Проверьте, что моноблок в той же сети, что и сервер',
  NO_NETWORK: 'Моноблок не подключён к сети точки. Проверьте кабель или Wi-Fi',
  PAIRING_OFF: 'Сервер точки пока не подключает кассы по коду. Обратитесь к администратору',
  CERTIFICATE: 'Сертификат сервера точки недействителен. Обратитесь к администратору',
  RATE_LIMITED: 'Слишком много попыток. Подождите минуту и попробуйте снова',
  SERVER_ERROR: 'Сервер точки не ответил. Попробуйте ещё раз',
  SAVE_FAILED:
    'Не удалось сохранить подключение. Попросите новый код в бэк-офисе и попробуйте снова',
  BUSY: 'Подключение уже идёт. Подождите',
  LINKED: 'Касса уже подключена. Перезапустите программу',
});
/** Retry-After of a 429 in seconds (1..3600), else a minute: the edge counts attempts per minute. */
const retryAfter = (response) => {
  const value = Number(response.headers.get('retry-after'));
  return Number.isInteger(value) && value >= 1 && value <= 3600 ? value : 60;
};
// Stronger reasons win when no server took the code.
const RANK = ['NOT_FOUND', 'SERVER_ERROR', 'CERTIFICATE', 'PAIRING_OFF', 'CODE_REJECTED'];
/** A certificate usable as the pin: parseable and valid now. */
function usableCertificate(der, now) {
  try {
    const certificate = new X509Certificate(der);
    return Date.parse(certificate.validFrom) <= now && Date.parse(certificate.validTo) > now;
  } catch {
    return false;
  }
}

/**
 * Finds the point's gateway that knows `code` and pairs this desk with it. Resolves with the
 * trusted server and the desk terminal; rejects with a PairingError. The key itself is not an
 * argument: only its SHA-256 is sent.
 *
 * `hosts`: where to look instead of the subnet scan. ['127.0.0.1'] is the desk on the point
 * server itself («Установить основную кассу»): the scan never tries the monoblock's own
 * addresses, and 127.0.0.1 keeps working when the router hands the server another address.
 * Without `hosts`, 127.0.0.1 is tried first and then the subnet, nearest first.
 */
export async function pairDesk({
  code,
  lanKeySha256: keyHash,
  hosts,
  interfaces = networkInterfaces(),
  port = PAIRING_PORT,
  dial,
  probeTimeoutMs = 1000,
  requestTimeoutMs = 8000,
  concurrency = 64,
  limit = 2048,
  now = Date.now,
}) {
  const normalized = normalizePairCode(code);
  if (!normalized) throw new PairingError('INVALID_CODE');
  if (!HEX64.test(keyHash ?? '')) throw new Error('INVALID_LAN_KEY');
  if (
    hosts !== undefined &&
    (!Array.isArray(hosts) ||
      !hosts.length ||
      hosts.length > limit ||
      hosts.some((host) => host !== '127.0.0.1' && !privateIPv4(host)))
  )
    throw new Error('INVALID_PAIRING_HOSTS');
  // The scan never tries this monoblock's own addresses, so a desk on the point server itself
  // («Добавить кассу» after the installer's 10-minute code ran out, 03.12.2026 monoblock) found
  // nothing: this computer's own gateway is tried first, over 127.0.0.1. The proof below still
  // decides whether it is the server that holds the code.
  const scanned = hosts === undefined ? lanCandidates(undefined, interfaces, limit - 1) : null;
  if (scanned && !scanned.length) throw new PairingError('NO_NETWORK');
  const list = scanned ? ['127.0.0.1', ...scanned] : [...hosts];
  if (!list.length) throw new PairingError('NO_NETWORK');
  const nonce = randomBytes(32).toString('hex');
  const stop = new AbortController();
  let next = 0;
  let found = null;
  let fatal = null;
  let worst = 'NOT_FOUND';
  const note = (reason) => {
    if (RANK.indexOf(reason) > RANK.indexOf(worst)) worst = reason;
  };
  const post = async (host, pem, path, value) => {
    const socket = await dialTls({ host, port, pem, timeoutMs: requestTimeoutMs, dial });
    return send(socket, {
      host,
      port,
      path,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(value),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  };
  // Asks one answering server for its proofs, over a connection pinned to the certificate it
  // showed, so the proof is about the server that will get the code.
  const verify = async (host, der) => {
    if (!usableCertificate(der, now())) {
      note('CERTIFICATE');
      return;
    }
    const pem = certificatePem(der);
    let response;
    try {
      response = await post(host, pem, POS_PAIR_PROOF_PATH, { nonce });
    } catch {
      note('SERVER_ERROR');
      return;
    }
    if (response.status === 429) {
      await response.body?.cancel().catch(() => {});
      fatal ??= new PairingError('RATE_LIMITED', { retryAfter: retryAfter(response) });
      return;
    }
    if ([403, 404].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      note('PAIRING_OFF');
      return;
    }
    const value = response.status === 200 ? await readJson(response).catch(() => null) : null;
    if (response.status !== 200) await response.body?.cancel().catch(() => {});
    if (!value || typeof value !== 'object' || !Array.isArray(value.proofs)) {
      note('SERVER_ERROR');
      return;
    }
    const certificateSha256 = sha256(der);
    if (proofMatches({ code: normalized, certificateSha256, nonce, proofs: value.proofs }))
      found ??= { host, pem };
    else note('CODE_REJECTED');
  };
  const worker = async () => {
    while (!found && !fatal && next < list.length) {
      const host = list[next++];
      let der;
      try {
        der = await probeCertificate(host, port, {
          timeoutMs: probeTimeoutMs,
          signal: stop.signal,
          dial,
        });
      } catch {
        continue; // Nothing listens there.
      }
      if (found || fatal) return;
      await verify(host, der);
      if (found || fatal) stop.abort();
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
  if (fatal) throw fatal;
  if (!found) throw new PairingError(worst);

  let response;
  try {
    response = await post(found.host, found.pem, POS_PAIR_PATH, {
      code: normalized,
      lanKeySha256: keyHash,
    });
  } catch {
    throw new PairingError('SERVER_ERROR');
  }
  if (response.status === 429) {
    await response.body?.cancel().catch(() => {});
    throw new PairingError('RATE_LIMITED', { retryAfter: retryAfter(response) });
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    // The code expired since the proof, or the edge already knows this key: a fresh key and a
    // fresh code always work.
    if ([401, 403].includes(response.status))
      throw new PairingError('CODE_REJECTED', { rotateKey: true });
    throw new PairingError(response.status === 404 ? 'PAIRING_OFF' : 'SERVER_ERROR');
  }
  const credential = await readJson(response).catch(() => null);
  if (
    !credential ||
    typeof credential !== 'object' ||
    Object.keys(credential).some((key) => !['terminalId', 'branchId', 'name'].includes(key)) ||
    typeof credential.terminalId !== 'string' ||
    !UUID.test(credential.terminalId) ||
    typeof credential.branchId !== 'string' ||
    !UUID.test(credential.branchId) ||
    typeof credential.name !== 'string' ||
    !credential.name.trim() ||
    credential.name.length > 120
  )
    throw new PairingError('SERVER_ERROR', { rotateKey: true });
  return {
    edgeHost: found.host,
    edgePort: port,
    edgeCertificatePem: found.pem,
    terminalId: credential.terminalId.toLowerCase(),
    branchId: credential.branchId.toLowerCase(),
    name: credential.name,
  };
}

/** Writes `text` to `path` through a temporary file in the same folder, fsync and rename. */
async function writeFileAtomic(path, text) {
  const temporary = `${path}.tmp-${randomBytes(6).toString('hex')}`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}
/** The desk's LAN key, or null when it has none yet. A damaged file is an error, never replaced. */
export async function readLanKey(profile) {
  const path = join(profile, LAN_KEY_FILE);
  let text;
  try {
    if ((await stat(path)).size > 1024) throw new Error('INVALID_LAN_KEY');
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('INVALID_LAN_KEY');
  }
  if (
    !value ||
    typeof value !== 'object' ||
    value.format !== LAN_KEY_FORMAT ||
    typeof value.key !== 'string' ||
    !LAN_KEY.test(value.key)
  )
    throw new Error('INVALID_LAN_KEY');
  return value.key;
}
/** Makes a new key and stores it, replacing any previous one. Never logged. */
export async function rotateLanKey(profile, random = randomBytes) {
  const key = random(32).toString('base64url');
  if (!LAN_KEY.test(key)) throw new Error('INVALID_LAN_KEY');
  await writeFileAtomic(
    join(profile, LAN_KEY_FILE),
    JSON.stringify({ format: LAN_KEY_FORMAT, key }) + '\n',
  );
  return key;
}
/** The desk's key: made once, then the same on every pairing attempt and every request. */
export async function ensureLanKey(profile, random = randomBytes) {
  return (await readLanKey(profile)) ?? rotateLanKey(profile, random);
}
/**
 * The operator's config with this link: the other keys (printer, pinLength, branchLabel...) stay.
 * Old `edgeHost`/`edgeCertificatePem`/`terminalId` are replaced, as the pairing changes them.
 */
export function linkedConfig(existing, link) {
  const config = { ...(existing ?? {}) };
  for (const key of ['edgeHost', 'edgePort', 'edgeCertificatePem', 'terminalId', 'lanKey'])
    delete config[key];
  return {
    ...config,
    edgeHost: link.edgeHost,
    edgePort: link.edgePort,
    edgeCertificatePem: link.edgeCertificatePem,
    terminalId: link.terminalId,
    lanKey: true,
  };
}
/** config.json as written by hand, by install-pos-client.ps1 or by a pairing: {} when absent. */
export async function readConfigFile(configPath) {
  try {
    if ((await stat(configPath)).size > 64000) throw new Error('INVALID_POS_CONFIG');
    return JSON.parse(await readFile(configPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}
/** UTC stamp of a backup, as install-pos-client.ps1 names it: config.json.bak-<yyyyMMddTHHmmssZ>. */
const backupStamp = (time) =>
  new Date(time)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
/** Replaces config.json atomically; the previous file stays as config.json.bak-<UTC>. */
export async function writeConfigFile(configPath, value, { now = Date.now } = {}) {
  try {
    await copyFile(configPath, `${configPath}.bak-${backupStamp(now())}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await writeFileAtomic(configPath, JSON.stringify(value, null, 2) + '\n');
}
/**
 * The whole «Подключить» of main: key, pairing, config. `validate` is protocol.mjs
 * validateConfig. Resolves with the validated config, the key and the desk name; rejects with a
 * PairingError. A failure after the edge took the key makes a new key, so the next code works.
 */
export async function linkDesk({ profile, configPath, code, validate, ...options }) {
  if (!normalizePairCode(code)) throw new PairingError('INVALID_CODE');
  const key = await ensureLanKey(profile);
  let link;
  try {
    link = await pairDesk({ ...options, code, lanKeySha256: lanKeySha256(key) });
  } catch (error) {
    if (error instanceof PairingError && error.rotateKey)
      await rotateLanKey(profile).catch(() => {});
    throw error;
  }
  let config;
  try {
    const next = linkedConfig(await readConfigFile(configPath), link);
    config = validate(next);
    await writeConfigFile(configPath, next);
  } catch {
    await rotateLanKey(profile).catch(() => {});
    throw new PairingError('SAVE_FAILED');
  }
  return { config, lanKey: key, name: link.name };
}
