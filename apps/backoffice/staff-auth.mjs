import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
const derive = promisify(scrypt);
const params = { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
/**
 * The password verifier of this file: scrypt of the password with the hex salt as a string, 32
 * bytes. `accounts.mjs to-db` moves a verifier into the cloud database only while the API checks
 * exactly the same (backoffice-core CABINET_SCRYPT).
 */
export const STAFF_SCRYPT = Object.freeze({ N: params.N, r: params.r, p: params.p, keylen: 32 });
const cookieName = '__Host-pickchick_staff';
// Marks a browser that signed in before; see knownDevice() in createStaffAccess.
const deviceCookieName = '__Host-pickchick_staff_device';
const DEVICE_MS = 90 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/**
 * Session lifetimes (owner 03.12.2026: the cabinet must stay signed in). «Не выходить на этом
 * устройстве» keeps a personal browser signed in while it is used at least once a week, for at
 * most 30 days; without it the cookie dies with the browser and after 2 idle hours (shared
 * devices). Every authenticated request slides the idle window.
 */
export const STAFF_SESSION = {
  remembered: { idleMs: 7 * DAY_MS, absoluteMs: 30 * DAY_MS },
  browser: { idleMs: 2 * HOUR_MS, absoluteMs: 12 * HOUR_MS },
  // The cookie is re-signed at most this often, so each response does not set a cookie.
  slideMs: 5 * 60 * 1000,
};
const SESSION_COOKIE =
  /^v2\.([a-f0-9]{32})\.([0-9]{1,15})\.([0-9]{1,15})\.([01])\.([a-f0-9]{64})\.([a-z][a-z0-9._-]{1,31})$/;
/** A session of a cabinet account (cloud 100): AES-256-GCM of {u,t,s,i,e,r}, see sessionDirectory. */
const DIRECTORY_COOKIE = /^v3\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{40,600})\.([A-Za-z0-9_-]{22})$/;
// Clock skew tolerated between issuing and checking a cookie (same process clock in practice).
const SKEW_MS = 60 * 1000;
/** Lower-case login names; 'ceo' stays valid so the original account migrates unchanged. */
export const STAFF_USERNAME = /^[a-z][a-z0-9._-]{1,31}$/;
export const STAFF_MAX_ACCOUNTS = 32;
const ORIGIN = /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const invalid = () => new Error('Invalid private staff configuration');
export async function passwordHash(password, salt = randomBytes(16).toString('hex')) {
  if (typeof password !== 'string' || password.length < 16 || password.length > 256)
    throw new Error('Password must contain 16-256 characters');
  return {
    salt,
    hash: (await derive(password, salt, STAFF_SCRYPT.keylen, params)).toString('hex'),
  };
}
function account(entry) {
  if (
    !entry ||
    typeof entry !== 'object' ||
    Object.keys(entry).some(
      (key) => !['username', 'salt', 'hash', 'token', 'actor_id'].includes(key),
    ) ||
    !STAFF_USERNAME.test(entry.username ?? '') ||
    !/^[a-f0-9]{32}$/.test(entry.salt ?? '') ||
    !/^[a-f0-9]{64}$/.test(entry.hash ?? '') ||
    !/^[a-f0-9]{64}$/.test(entry.token ?? '') ||
    (entry.actor_id !== undefined && !UUID.test(entry.actor_id))
  )
    throw invalid();
  return {
    username: entry.username,
    salt: entry.salt,
    hash: entry.hash,
    token: entry.token,
    ...(entry.actor_id === undefined ? {} : { actor_id: entry.actor_id }),
  };
}
/**
 * Version 1 is the original single 'ceo' file. Version 2 lists one entry per person, each with
 * its own scrypt hash and its own catalog_manager bearer token (and optional actor_id), so
 * catalog_audit and bo_audit attribute every change to that person. Version 1 reads as a
 * one-account version 2 with 'ceo' as the first entry.
 */
export function parseStaffConfig(config) {
  if (!config || typeof config !== 'object' || !ORIGIN.test(config.origin ?? '')) throw invalid();
  let entries;
  if (config.version === 1) {
    if (config.username !== 'ceo') throw invalid();
    entries = [
      {
        username: 'ceo',
        salt: config.salt,
        hash: config.hash,
        token: config.token,
        ...(config.actor_id === undefined ? {} : { actor_id: config.actor_id }),
      },
    ];
  } else if (config.version === 2) {
    if (
      !Array.isArray(config.accounts) ||
      config.accounts.length < 1 ||
      config.accounts.length > STAFF_MAX_ACCOUNTS ||
      Object.keys(config).some((key) => !['version', 'origin', 'accounts'].includes(key))
    )
      throw invalid();
    entries = config.accounts;
  } else throw invalid();
  const accounts = entries.map(account);
  // Two people must never share a login or a credential: that would merge their audit trails.
  for (const key of ['username', 'token', 'actor_id', 'salt']) {
    const values = accounts.map((a) => a[key]).filter((v) => v !== undefined);
    if (new Set(values).size !== values.length) throw invalid();
  }
  return { version: 2, origin: config.origin, accounts };
}
const permissionError = () => new Error('Private staff accounts file required');
/**
 * The accounts file holds bearer tokens, so it must be a private regular file. Unix: no
 * group/other bits and owned by this process user (the container runs as the file owner).
 * Windows: the same NTFS ACL rules as the other staff secrets (scripts/staff-file-permissions).
 */
export async function assertPrivateStaffFile(
  path,
  { platform = process.platform, inspectAcl, uid = process.getuid?.() } = {},
) {
  const nativePath = resolve(path);
  const info = await lstat(nativePath);
  if (info.isSymbolicLink() || !info.isFile() || info.size > 256 * 1024) throw permissionError();
  if (platform === 'win32') {
    const permissions = await import('../../scripts/staff-file-permissions.mjs');
    if (inspectAcl) permissions.validateStaffWindowsAcl(await inspectAcl(nativePath), 'file');
    else await permissions.assertPrivateStaffPath(nativePath, 'file');
    return;
  }
  if ((info.mode & 0o077) !== 0 || (uid !== undefined && uid !== 0 && info.uid !== uid))
    throw permissionError();
}
/** Reads the accounts file (BACKOFFICE_STAFF_FILE) after the permission check; never echoes it. */
export async function readStaffConfig(path, options) {
  await assertPrivateStaffFile(path, options);
  let config;
  try {
    config = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw invalid();
  }
  return parseStaffConfig(config);
}
export async function loadStaffAccess(path, options = {}) {
  return createStaffAccess(await readStaffConfig(path, options), options);
}
const PRIVATE_PEER = [
  /^10\./,
  /^172\.(1[6-9]|2[0-9]|3[01])\./,
  /^192\.168\./,
  /^127\./,
  /^::1$/,
  /^f[cd][0-9a-f]{2}:/,
];
const unmapped = (value) =>
  value.startsWith('::ffff:') && isIP(value.slice(7)) === 4 ? value.slice(7) : value.toLowerCase();
/** IPv6 clients are limited per /64: one subscriber usually owns the whole block. */
function addressKey(value) {
  const ip = unmapped(value);
  if (isIP(ip) !== 6) return ip;
  const groups = (part) =>
    part ? part.split(':').flatMap((g) => (g.includes('.') ? ['0', '0'] : [g])) : [];
  const [head, tail] = ip.split('%')[0].split('::');
  const left = groups(head),
    right = groups(tail);
  const full =
    tail === undefined
      ? left
      : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return (
    full
      .slice(0, 4)
      .map((g) => parseInt(g, 16).toString(16))
      .join(':') + '::/64'
  );
}
/**
 * The deployed container has no published port: only the outer Caddy (a private Docker peer)
 * reaches it, and Caddy replaces X-Forwarded-For with the client it saw. The rightmost value is
 * that observation; anything left of it was supplied by the client. A public peer is the client.
 */
export function staffClientAddress(req) {
  const peer = unmapped(String(req.socket?.remoteAddress ?? ''));
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && PRIVATE_PEER.some((re) => re.test(peer))) {
    const last = forwarded.split(',').at(-1)?.trim() ?? '';
    if (isIP(last)) return addressKey(last);
  }
  return addressKey(peer);
}
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
/**
 * Failed password checks only. The first `free` failures within the window cost nothing; each
 * further failure locks the key for base * 2^n, capped. Locked keys are refused before scrypt,
 * so they cannot extend their own lock. Bounded: the oldest entries are evicted first.
 */
function backoff({ free, baseMs, maxMs, size }, now) {
  const entries = new Map();
  const current = (key) => {
    const entry = entries.get(key);
    if (entry && entry.last + FAILURE_WINDOW_MS <= now() && entry.until <= now()) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  };
  return {
    retryAfter(key) {
      const entry = current(key);
      return entry && entry.until > now() ? Math.ceil((entry.until - now()) / 1000) : 0;
    },
    fail(key) {
      const entry = current(key) ?? { count: 0, until: 0, last: 0 };
      entry.count++;
      entry.last = now();
      if (entry.count >= free)
        entry.until = now() + Math.min(baseMs * 2 ** (entry.count - free), maxMs);
      entries.delete(key);
      entries.set(key, entry);
      while (entries.size > size) entries.delete(entries.keys().next().value);
    },
    clear: (key) => entries.delete(key),
    prune() {
      for (const key of [...entries.keys()]) current(key);
    },
  };
}
/** scrypt (N=2^17) holds 128 MiB per call: two at once, a short queue, then 429. */
function verificationSlots(active = 2, waiting = 8) {
  let running = 0;
  const queue = [];
  return {
    async run(task) {
      if (running >= active) {
        if (queue.length >= waiting) return { busy: true };
        await new Promise((resolve) => queue.push(resolve));
      } else running++;
      try {
        return { value: await task() };
      } finally {
        const next = queue.shift();
        if (next) next();
        else running--;
      }
    },
  };
}
/**
 * «Администрирование», «Пользователи и роли» (cloud 100; docs/operations/backoffice-admin.md):
 * logins kept in the cloud database next to the private file. With BACKOFFICE_USERS_ENABLED and
 * BACKOFFICE_USERS_SERVICE_KEY (64 hex, the same secret as in the API) the cabinet server signs a
 * login that is not in the file in through the internal API route POST
 * /internal/v1/backoffice/sessions; the API answers with a session bearer (12 hours, or 30 days
 * with «Не выходить») that this server keeps only inside an AES-256-GCM session cookie, under a key
 * derived from the service key. The browser never sees the bearer. Null without the flag or key.
 */
export function sessionDirectory(
  env = process.env,
  { apiHost = '127.0.0.1', apiPort = 3100, timeoutMs = 15000 } = {},
) {
  const flag = env.BACKOFFICE_USERS_ENABLED ?? 'false';
  if (!['true', 'false'].includes(flag)) throw new Error('Invalid BACKOFFICE_USERS_ENABLED');
  if (flag !== 'true') return null;
  const key = env.BACKOFFICE_USERS_SERVICE_KEY ?? '';
  if (!/^[a-f0-9]{64}$/.test(key))
    throw new Error('BACKOFFICE_USERS_ENABLED requires BACKOFFICE_USERS_SERVICE_KEY');
  return {
    cookieKey: createHmac('sha256', Buffer.from(key, 'hex'))
      .update('pickchick-cabinet-cookie-v1')
      .digest(),
    /** One call of the internal route: {status, body} or a thrown network error. */
    async call(body) {
      const response = await fetch(`http://${apiHost}:${apiPort}/internal/v1/backoffice/sessions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      let parsed;
      try {
        parsed = text.length <= 4096 ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      return { status: response.status, body: parsed };
    },
  };
}
/**
 * One deployed instance; no financial state lives here. Sessions are signed cookies, so a
 * restart or release keeps people signed in. Each cookie is signed with a key derived from that
 * person's own API token and password hash: rotating either (rotate.py, a new password, a
 * removed account) ends all of that person's sessions at once. «Выйти» ends one session.
 */
export function createStaffAccess(raw, { now = Date.now, directory = null } = {}) {
  const config = parseStaffConfig(raw);
  const accounts = new Map(config.accounts.map((a) => [a.username, a]));
  // An unknown login still runs one scrypt, so timing does not reveal which usernames exist.
  const decoy = { salt: randomBytes(16).toString('hex'), hash: randomBytes(32).toString('hex') };
  const sessionKeys = new Map(
    config.accounts.map((a) => [
      a.username,
      createHmac('sha256', Buffer.from(a.token, 'hex'))
        .update(`staff-session-key-v2:${a.username}:${a.salt}:${a.hash}`)
        .digest(),
    ]),
  );
  // Sessions ended by «Выйти» or by signing in again, until they would have expired anyway.
  const revoked = new Map();
  const REVOKED_MAX = 8192;
  const revoke = (s) => {
    revoked.delete(s.sid);
    revoked.set(s.sid, s.issued + s.limits.absoluteMs + SKEW_MS);
    while (revoked.size > REVOKED_MAX) revoked.delete(revoked.keys().next().value);
  };
  const sessionMac = (username, sid, issued, seen, remember) =>
    createHmac('sha256', sessionKeys.get(username))
      .update(`staff-session-v2:${username}:${sid}:${issued}:${seen}:${remember ? 1 : 0}`)
      .digest();
  const sessionCookie = (username, sid, issued, remember) => {
    const seen = now();
    const limits = remember ? STAFF_SESSION.remembered : STAFF_SESSION.browser;
    const value = `v2.${sid}.${issued}.${seen}.${remember ? 1 : 0}.${sessionMac(username, sid, issued, seen, remember).toString('hex')}.${username}`;
    // A remembered session outlives the browser until its absolute limit; the other one does not.
    const maxAge = remember
      ? `; Max-Age=${Math.max(1, Math.floor((issued + limits.absoluteMs - seen) / 1000))}`
      : '';
    return `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict${maxAge}`;
  };
  // Cloud 100: a session of a cabinet account carries its bearer, encrypted (sessionDirectory).
  const b64 = (buffer) => buffer.toString('base64url');
  const directoryCookie = (username, token, sid, issued, remember) => {
    const seen = now();
    const limits = remember ? STAFF_SESSION.remembered : STAFF_SESSION.browser;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', directory.cookieKey, iv);
    const data = Buffer.concat([
      cipher.update(
        JSON.stringify({ u: username, t: token, s: sid, i: issued, e: seen, r: remember ? 1 : 0 }),
        'utf8',
      ),
      cipher.final(),
    ]);
    const value = `v3.${b64(iv)}.${b64(data)}.${b64(cipher.getAuthTag())}`;
    const maxAge = remember
      ? `; Max-Age=${Math.max(1, Math.floor((issued + limits.absoluteMs - seen) / 1000))}`
      : '';
    return `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict${maxAge}`;
  };
  const readDirectorySession = (raw) => {
    const match = DIRECTORY_COOKIE.exec(raw);
    if (!match || !directory) return null;
    let payload;
    try {
      const decipher = createDecipheriv(
        'aes-256-gcm',
        directory.cookieKey,
        Buffer.from(match[1], 'base64url'),
      );
      decipher.setAuthTag(Buffer.from(match[3], 'base64url'));
      payload = JSON.parse(
        Buffer.concat([
          decipher.update(Buffer.from(match[2], 'base64url')),
          decipher.final(),
        ]).toString('utf8'),
      );
    } catch {
      return null;
    }
    const { u: username, t: token, s: sid, i: issued, e: seen, r } = payload ?? {};
    if (
      !STAFF_USERNAME.test(username ?? '') ||
      accounts.has(username) ||
      !/^[a-f0-9]{64}$/.test(token ?? '') ||
      !/^[a-f0-9]{32}$/.test(sid ?? '') ||
      !Number.isSafeInteger(issued) ||
      !Number.isSafeInteger(seen) ||
      ![0, 1].includes(r)
    )
      return null;
    const remember = r === 1;
    const limits = remember ? STAFF_SESSION.remembered : STAFF_SESSION.browser;
    const t = now();
    if (
      seen < issued ||
      seen > t + SKEW_MS ||
      issued + limits.absoluteMs <= t ||
      seen + limits.idleMs <= t ||
      revoked.has(sid)
    )
      return null;
    return { sid, issued, seen, remember, limits, username, token, directory: true };
  };
  /** The verified session of this request's single session cookie, or null. */
  const readSession = (raw) => {
    if (raw.startsWith('v3.')) return readDirectorySession(raw);
    const match = SESSION_COOKIE.exec(raw);
    if (!match) return null;
    const [, sid, issuedText, seenText, rememberText, mac, username] = match;
    const user = accounts.get(username);
    if (!user) return null;
    const issued = Number(issuedText),
      seen = Number(seenText),
      remember = rememberText === '1';
    const expected = sessionMac(username, sid, issued, seen, remember);
    if (!timingSafeEqual(Buffer.from(mac, 'hex'), expected)) return null;
    const limits = remember ? STAFF_SESSION.remembered : STAFF_SESSION.browser;
    const t = now();
    if (
      seen < issued ||
      seen > t + SKEW_MS ||
      issued + limits.absoluteMs <= t ||
      seen + limits.idleMs <= t ||
      revoked.has(sid)
    )
      return null;
    return { sid, issued, seen, remember, limits, username, token: user.token };
  };
  /** Slides the idle window: re-signs the cookie when the last signature is a few minutes old. */
  const touch = (res, s) => {
    if (now() - s.seen >= STAFF_SESSION.slideMs)
      res.setHeader(
        'Set-Cookie',
        s.directory
          ? directoryCookie(s.username, s.token, s.sid, s.issued, s.remember)
          : sessionCookie(s.username, s.sid, s.issued, s.remember),
      );
  };
  // Per client address and per login name; no global window that anonymous traffic can fill.
  const byAddress = backoff({ free: 5, baseMs: 30_000, maxMs: 15 * 60_000, size: 4096 }, now);
  const byLogin = backoff({ free: 10, baseMs: 30_000, maxMs: 5 * 60_000, size: 1024 }, now);
  // A device cookie replaces the login key with its own, equally strict one (OWASP): a stolen
  // cookie used from many addresses still gets no more guesses than the login name would.
  const byDevice = backoff({ free: 10, baseMs: 30_000, maxMs: 5 * 60_000, size: 1024 }, now);
  const slots = verificationSlots();
  const clearCookie = `${cookieName}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
  /**
   * Device cookie (OWASP): a browser that signed in as this login within 90 days is not stopped
   * by the per-login backoff, so guessing a known login name from many addresses cannot lock its
   * owner out. The proof is keyed by that account's own password hash: a password change voids
   * it, and it never reveals or grants anything else. Its failures count per address and per
   * device cookie (the same limits as a login name), never against the login name.
   */
  const deviceProof = (user, issued) =>
    createHmac('sha256', Buffer.from(user.hash, 'hex'))
      .update(`staff-device-v1:${user.username}:${issued}`)
      .digest();
  const deviceCookie = (user) => {
    const issued = now();
    return `${deviceCookieName}=${issued}.${deviceProof(user, issued).toString('hex')}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${DEVICE_MS / 1000}`;
  };
  /** The limiter key of a valid device cookie of this login, or null. */
  const knownDevice = (req, login) => {
    const user = accounts.get(login);
    if (!user) return null;
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const match = /^([0-9]{1,15})\.([a-f0-9]{64})$/.exec(
        part.trim().startsWith(deviceCookieName + '=')
          ? part.trim().slice(deviceCookieName.length + 1)
          : '',
      );
      const issued = Number(match?.[1]);
      if (
        match &&
        issued <= now() &&
        issued + DEVICE_MS > now() &&
        timingSafeEqual(Buffer.from(match[2], 'hex'), deviceProof(user, issued))
      )
        return `${login}:${match[2]}`;
    }
    return null;
  };
  const cleanup = () => {
    for (const [sid, until] of revoked) if (until <= now()) revoked.delete(sid);
    byAddress.prune();
    byLogin.prune();
    byDevice.prune();
  };
  return async (req, res, send) => {
    cleanup();
    const path = req.url ?? '';
    if (
      req.headers.host !== new URL(config.origin).host ||
      (req.headers.origin && req.headers.origin !== config.origin) ||
      req.headers['sec-fetch-site'] === 'cross-site' ||
      (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== config.origin)
    ) {
      send(403, { code: 'FORBIDDEN' });
      return false;
    }
    const cookies = (req.headers.cookie ?? '')
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s.startsWith(cookieName + '='));
    const raw = cookies.length === 1 ? cookies[0].slice(cookieName.length + 1) : '';
    const session = readSession(raw);
    if (path === '/backoffice/auth/session' && req.method === 'GET') {
      if (session) touch(res, session);
      send(200, {
        enabled: true,
        authenticated: !!session,
        // Cloud 100: the page may open an invite link (#invite=…).
        ...(directory ? { invites: true } : {}),
      });
      return false;
    }
    if (path === '/backoffice/auth/logout' && req.method === 'POST') {
      if (session) revoke(session);
      // A cabinet account: the API revokes the bearer too (best effort; it expires anyway).
      if (session?.directory)
        await directory.call({ action: 'logout', token: session.token }).catch(() => undefined);
      res.setHeader('Set-Cookie', clearCookie);
      send(200, { ok: true });
      return false;
    }
    if (path === '/backoffice/auth/login' && req.method === 'POST') {
      const limited = (seconds) => {
        res.setHeader('Retry-After', String(seconds));
        send(429, { code: 'RATE_LIMITED' });
        return false;
      };
      const address = staffClientAddress(req);
      const addressWait = byAddress.retryAfter(address);
      if (addressWait) return limited(addressWait);
      if (req.headers['content-type'] !== 'application/json') {
        send(400, { code: 'INVALID_REQUEST' });
        return false;
      }
      let data;
      try {
        let size = 0;
        const chunks = [];
        for await (const c of req) {
          size += c.length;
          if (size > 2048) {
            send(413, { code: 'INVALID_REQUEST' });
            return false;
          }
          chunks.push(c);
        }
        data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (
          typeof data?.username !== 'string' ||
          data.username.length > 80 ||
          typeof data.password !== 'string' ||
          data.password.length > 256 ||
          (data.remember !== undefined && typeof data.remember !== 'boolean')
        )
          throw new Error();
      } catch {
        send(400, { code: 'INVALID_REQUEST' });
        return false;
      }
      // Unknown names are limited exactly like real ones, so a 429 does not reveal accounts.
      const login = data.username.toLowerCase().trim();
      const trusted = knownDevice(req, login);
      const loginWait = trusted ? byDevice.retryAfter(trusted) : byLogin.retryAfter(login);
      if (loginWait) return limited(loginWait);
      let checked;
      try {
        checked = await slots.run(async () => {
          const candidate = accounts.get(login);
          // Cloud 100: a login that is not in the file is checked by the API (its own decoy).
          if (!candidate && directory) {
            const answer = await directory.call({
              action: 'login',
              username: login,
              password: data.password,
              remember: data.remember !== false,
            });
            if (answer.status === 401) return undefined;
            if (
              answer.status !== 200 ||
              answer.body?.ok !== true ||
              answer.body.username !== login ||
              !/^[a-f0-9]{64}$/.test(answer.body.token ?? '')
            )
              throw new Error('Directory unavailable');
            return { username: login, token: answer.body.token, directory: true };
          }
          const target = candidate ?? decoy;
          const derived = await derive(data.password, target.salt, STAFF_SCRYPT.keylen, params);
          return timingSafeEqual(derived, Buffer.from(target.hash, 'hex')) ? candidate : undefined;
        });
      } finally {
        data.password = '';
      }
      if (checked.busy) return limited(5);
      const user = checked.value;
      if (user?.directory) {
        byAddress.clear(address);
        if (trusted) byDevice.clear(trusted);
        else byLogin.clear(login);
        if (session) revoke(session);
        res.setHeader(
          'Set-Cookie',
          directoryCookie(
            user.username,
            user.token,
            randomBytes(16).toString('hex'),
            now(),
            data.remember !== false,
          ),
        );
        send(200, { ok: true });
        return false;
      }
      if (!user) {
        byAddress.fail(address);
        if (trusted) byDevice.fail(trusted);
        else byLogin.fail(login);
        send(401, { code: 'UNAUTHORIZED' });
        return false;
      }
      byAddress.clear(address);
      // A known browser passing does not lift the lock that guessing put on everyone else.
      if (trusted) byDevice.clear(trusted);
      else byLogin.clear(login);
      // Signing in again ends the session this browser held before (no session fixation).
      if (session) revoke(session);
      // The session names only this person; the server looks up their own token per request.
      // Older pages send no «remember» field and keep the remembered behaviour.
      res.setHeader('Set-Cookie', [
        sessionCookie(
          user.username,
          randomBytes(16).toString('hex'),
          now(),
          data.remember !== false,
        ),
        deviceCookie(user),
      ]);
      send(200, { ok: true });
      return false;
    }
    // Cloud 100: the one-time invite link (#invite=… of the page): who it is for, then the person
    // sets the password and is signed in. Only with the directory; failures count per address.
    if (
      directory &&
      req.method === 'POST' &&
      (path === '/backoffice/auth/invite' || path === '/backoffice/auth/accept')
    ) {
      const address = staffClientAddress(req);
      const wait = byAddress.retryAfter(address);
      if (wait) {
        res.setHeader('Retry-After', String(wait));
        send(429, { code: 'RATE_LIMITED' });
        return false;
      }
      if (req.headers['content-type'] !== 'application/json') {
        send(400, { code: 'INVALID_REQUEST' });
        return false;
      }
      let data;
      try {
        let size = 0;
        const chunks = [];
        for await (const c of req) {
          size += c.length;
          if (size > 2048) {
            send(413, { code: 'INVALID_REQUEST' });
            return false;
          }
          chunks.push(c);
        }
        data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const accept = path === '/backoffice/auth/accept';
        if (
          !/^[a-f0-9]{64}$/.test(data?.invite ?? '') ||
          (accept &&
            (typeof data.password !== 'string' ||
              data.password.length > 256 ||
              typeof data.remember !== 'boolean'))
        )
          throw new Error();
      } catch {
        send(400, { code: 'INVALID_REQUEST' });
        return false;
      }
      if (path === '/backoffice/auth/invite') {
        const answer = await directory.call({ action: 'invite', invite: data.invite });
        if (answer.status === 404) {
          byAddress.fail(address);
          send(404, { code: 'NOT_FOUND' });
          return false;
        }
        if (answer.status !== 200 || !STAFF_USERNAME.test(answer.body?.username ?? ''))
          throw new Error('Directory unavailable');
        send(200, { username: answer.body.username, name: String(answer.body.name ?? '') });
        return false;
      }
      if (data.password.length < 16) {
        send(400, { code: 'INVALID_REQUEST' });
        return false;
      }
      const checked = await slots.run(() =>
        directory.call({
          action: 'accept',
          invite: data.invite,
          password: data.password,
          remember: data.remember,
        }),
      );
      data.password = '';
      if (checked.busy) {
        res.setHeader('Retry-After', '5');
        send(429, { code: 'RATE_LIMITED' });
        return false;
      }
      const answer = checked.value;
      if (answer.status === 404 || answer.status === 400) {
        byAddress.fail(address);
        send(answer.status, { code: answer.status === 404 ? 'NOT_FOUND' : 'INVALID_REQUEST' });
        return false;
      }
      if (
        answer.status !== 200 ||
        !STAFF_USERNAME.test(answer.body?.username ?? '') ||
        !/^[a-f0-9]{64}$/.test(answer.body?.token ?? '')
      )
        throw new Error('Directory unavailable');
      if (session) revoke(session);
      res.setHeader(
        'Set-Cookie',
        directoryCookie(
          answer.body.username,
          answer.body.token,
          randomBytes(16).toString('hex'),
          now(),
          data.remember,
        ),
      );
      send(200, { ok: true });
      return false;
    }
    if (path.startsWith('/backoffice/api/')) {
      if (!session) {
        send(401, { code: 'UNAUTHORIZED' });
        return false;
      }
      touch(res, session);
      return {
        path: path.slice('/backoffice/api'.length),
        authorization: `Bearer ${session.token}`,
      };
    }
    if (path.startsWith('/v1/') || path.startsWith('/backoffice/auth/')) {
      send(404, { code: 'NOT_FOUND' });
      return false;
    }
    return { path };
  };
}
export const staffError = (payload, status) => ({
  ...payload,
  ...(status < 400
    ? {}
    : {
        message_key: `errors.${payload.code.toLowerCase()}`,
        trace_id: randomUUID(),
        retryable: [429, 503, 504].includes(status),
      }),
});
