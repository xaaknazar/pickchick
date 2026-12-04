/**
 * «Установить основную кассу» (owner 02.12.2026, decision «Сначала код»): the first register of a
 * point becomes its server. The owner types the 4-digit code from the back office (03.12.2026,
 * «4 цифры»); this module, in main only, checks the internet, asks the cloud which point
 * the code opens (POST /v1/point-install/inspect, the code stays open) and later hands the code to
 * the elevated server installer (point-kit.mjs), which claims it. A 32-hex desk code never comes
 * here: it goes to lan-pairing.mjs unchanged.
 *
 * Nothing here trusts the network answer beyond its shape: names are cut to display length and
 * every id must be a UUID. The code is never logged.
 */
const CODE = /^[0-9]{4}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TIMEOUT_MS = 8000;

/** The cloud the desk updates from (update-feed.json): https://api.pickchick.kz. */
export function cloudOrigin(feed) {
  let url;
  try {
    url = new URL(feed);
  } catch {
    return null;
  }
  return url.protocol === 'https:' && !url.username && !url.password && !url.port
    ? url.origin
    : null;
}

/** 4 digits after removing spaces and dashes; else null. */
export function normalizeInstallCode(value) {
  if (typeof value !== 'string' || value.length > 40) return null;
  const code = value.replace(/[\s-]/g, '');
  return CODE.test(code) ? code : null;
}
/**
 * What the typed code is: 'desk' for the 32 hex characters of the long «Добавить кассу» code (works
 * without internet), 'short' for 4 digits (the cloud says whether it installs the main register or
 * adds a desk), null otherwise. Checked after removing spaces and dashes; no text is both.
 */
export function codeKind(value) {
  if (typeof value !== 'string' || value.length > 64) return null;
  const plain = value.replace(/[\s-]/g, '');
  if (/^[0-9a-f]{32}$/i.test(plain)) return 'desk';
  return normalizeInstallCode(value) ? 'short' : null;
}

export class PointInstallError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
/** What the register says; never a server detail. */
export const POINT_INSTALL_MESSAGES = Object.freeze({
  OFFLINE: 'Нет интернета. Подключите компьютер к интернету и повторите.',
  INVALID_CODE:
    'Код не подходит или истёк. Получите новый код в бэк-офисе: «Устройства», «Установить основную кассу».',
  RATE_LIMITED: 'Слишком много попыток. Подождите 10 минут и повторите.',
  UNAVAILABLE: 'Облако PickChick сейчас не отвечает. Повторите через несколько минут.',
  INVALID_REQUEST: 'Код введён не полностью. Проверьте 4 цифры из бэк-офиса.',
  NOT_READY:
    'Установка сервера работает только в установленной программе PickChick POS на Windows; код не расходуется.',
  HAS_SERVER:
    'У этой точки уже есть основная касса. Для этого компьютера получите в бэк-офисе код «Добавить кассу».',
});

async function call(fetchImpl, origin, path, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetchImpl(origin + path, {
      ...init,
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch {
    throw new PointInstallError('OFFLINE');
  } finally {
    clearTimeout(timer);
  }
}

/** The cloud answers at all (the public capabilities route). */
export async function checkInternet({ fetch: fetchImpl = globalThis.fetch, origin }) {
  try {
    const response = await call(fetchImpl, origin, '/v1/capabilities', { method: 'GET' });
    return response.status < 500;
  } catch {
    return false;
  }
}

/**
 * This computer's clock minus the cloud's, in ms (iiko item 4, 03.12.2026): the cloud's Date
 * header against the half-way point of the request. null without an answer, a Date header or
 * when the answer took longer than 5 s (too slow to measure a minute's difference fairly).
 */
export async function cloudClockOffset({
  fetch: fetchImpl = globalThis.fetch,
  origin,
  now = () => Date.now(),
}) {
  const sent = now();
  let response;
  try {
    response = await call(fetchImpl, origin, '/v1/capabilities', { method: 'GET' });
  } catch {
    return null;
  }
  const received = now();
  const cloud = Date.parse(response.headers?.get?.('date') ?? '');
  if (!Number.isFinite(cloud) || received - sent > 5000) return null;
  // The Date header is in whole seconds: round the result to the second as well.
  return Math.round(((sent + received) / 2 - cloud) / 1000) * 1000;
}

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
/** The point as the register shows it; throws on any other shape. */
export function parsePoint(raw) {
  const fail = () => {
    throw new PointInstallError('UNAVAILABLE');
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail();
  const branch = raw.branch;
  if (!branch || !UUID.test(branch.id ?? '') || !text(branch.name, 120)) fail();
  if (!(raw.server === null || (raw.server && UUID.test(raw.server.id ?? '')))) fail();
  if (!Array.isArray(raw.registers) || raw.registers.length > 50) fail();
  const registers = raw.registers.map((r) => {
    if (!r || !UUID.test(r.id ?? '') || !['pending', 'active'].includes(r.status)) fail();
    return { id: r.id, name: text(r.name, 120) || 'Касса', status: r.status };
  });
  if (typeof raw.expires_at !== 'string' || !Number.isFinite(Date.parse(raw.expires_at))) fail();
  return {
    branch: { id: branch.id, code: text(branch.code, 40), name: text(branch.name, 120) },
    server: raw.server
      ? { id: raw.server.id, name: text(raw.server.name, 120) || 'Сервер точки' }
      : null,
    registers,
    expires_at: raw.expires_at,
  };
}

/** Which point the code opens; the code stays usable. */
export async function inspectPoint({ fetch: fetchImpl = globalThis.fetch, origin, code }) {
  const normalized = normalizeInstallCode(code);
  if (!normalized) throw new PointInstallError('INVALID_REQUEST');
  const response = await call(fetchImpl, origin, '/v1/point-install/inspect', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: normalized }),
  });
  if (response.status === 404) throw new PointInstallError('INVALID_CODE');
  if (response.status === 429) throw new PointInstallError('RATE_LIMITED');
  if (response.status === 400) throw new PointInstallError('INVALID_REQUEST');
  if (response.status !== 200) throw new PointInstallError('UNAVAILABLE');
  let raw;
  try {
    raw = await response.json();
  } catch {
    throw new PointInstallError('UNAVAILABLE');
  }
  return parsePoint(raw);
}

/**
 * «Код из 4 цифр» (owner 03.12.2026): what the 4 digits on «Подключение кассы» stand for
 * (POST /v1/pairing/claim, packages/backoffice-core/src/short-codes.ts). The cloud answers
 * {kind:'desk', code, name}: the long one-time code of the same «Добавить кассу» command, which
 * lan-pairing.mjs then uses on the point's network as before; or {kind:'point_install'}: the
 * digits install the main register, and the code stays open for install-view.js. Throws
 * PointInstallError OFFLINE, INVALID_CODE, RATE_LIMITED, INVALID_REQUEST or UNAVAILABLE.
 */
export async function claimPairingCode({ fetch: fetchImpl = globalThis.fetch, origin, code }) {
  const normalized = normalizeInstallCode(code);
  if (!normalized) throw new PointInstallError('INVALID_REQUEST');
  const response = await call(fetchImpl, origin, '/v1/pairing/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: normalized }),
  });
  if (response.status === 404) throw new PointInstallError('INVALID_CODE');
  if (response.status === 429) throw new PointInstallError('RATE_LIMITED');
  if (response.status === 400) throw new PointInstallError('INVALID_REQUEST');
  if (response.status !== 200) throw new PointInstallError('UNAVAILABLE');
  let raw;
  try {
    raw = await response.json();
  } catch {
    throw new PointInstallError('UNAVAILABLE');
  }
  if (raw?.kind === 'point_install') return { kind: 'point_install' };
  if (
    raw?.kind === 'desk' &&
    typeof raw.code === 'string' &&
    /^[0-9a-f]{32}$/.test(raw.code.replace(/-/g, '')) &&
    raw.code.length <= 39
  )
    return { kind: 'desk', code: raw.code, name: text(raw.name, 120) };
  throw new PointInstallError('UNAVAILABLE');
}
/** What «Подключение кассы» says when the cloud refuses 4 digits. */
export const SHORT_CODE_MESSAGES = Object.freeze({
  OFFLINE:
    'Нет интернета. Для кода из 4 цифр моноблоку нужен интернет. Подключите его и повторите.',
  INVALID_CODE:
    'Код не подходит или истёк. Получите новый код в бэк-офисе: «Устройства», «Добавить кассу».',
  RATE_LIMITED: 'Слишком много неверных кодов. Подождите 10 минут и повторите.',
  INVALID_REQUEST: 'Введите 4 цифры из бэк-офиса.',
  UNAVAILABLE: 'Облако PickChick сейчас не отвечает. Повторите через несколько минут.',
});
