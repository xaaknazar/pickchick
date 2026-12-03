import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { createBackofficeServer } from '../../apps/backoffice/server.mjs';
import { createStaffAccess, passwordHash } from '../../apps/backoffice/staff-auth.mjs';
import { checkStaffHealth } from '../../apps/backoffice/staff-health.mjs';
const password = 'Synthetic-fixture-password-2026';
const hashed = await passwordHash(password);
const origin = 'https://pickchick.example';
const config = { version: 1, username: 'ceo', origin, token: 'a'.repeat(64), ...hashed };
test('container health reaches the protected canonical host with Node HTTP', async (t) => {
  const server = createBackofficeServer({
    staffAccess: createStaffAccess({ ...config, origin: 'https://pickchick.kz' }),
    staticPrefix: '/backoffice',
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  assert.equal(await checkStaffHealth(server.address().port), true);
});
test('container health rejects a successful response from an unrelated service', async (t) => {
  const server = createServer((_req, res) => res.end('{}'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  assert.equal(await checkStaffHealth(server.address().port), false);
});
function call(port, path, { method = 'GET', body, cookie, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const r = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          host: 'pickchick.example',
          origin,
          ...(cookie ? { cookie } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json: () => JSON.parse(text),
          }),
        );
      },
    );
    r.on('error', reject);
    r.end(body && JSON.stringify(body));
  });
}
async function fixture(t, overrides = {}) {
  let now = 1000000;
  const seen = [];
  const api = createServer((req, res) => {
    seen.push({ path: req.url, auth: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ actor: { id: 'synthetic-actor' }, branches: [] }));
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const server = createBackofficeServer({
    apiPort: api.address().port,
    staffAccess: createStaffAccess({ ...config, ...overrides }, { now: () => now }),
    staticPrefix: '/backoffice',
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    api.closeAllConnections();
    api.close();
  });
  const get = (p, o) => call(server.address().port, p, o);
  const login = (body = { username: 'ceo', password }, cookie) =>
    get('/backoffice/auth/login', { method: 'POST', body, cookie });
  return { get, login, seen, advance: (ms) => (now += ms) };
}
const cookie = (r) => r.headers['set-cookie'][0].split(';')[0];
test('staff login preserves actor token only on server; cookie flags, no browser bearer', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.get('/backoffice/auth/session')).json().authenticated, false);
  assert.equal((await f.get('/backoffice/api/v1/admin/catalog/branches')).status, 401);
  const r = await f.login();
  assert.equal(r.status, 200);
  // Remembered by default: 30 days at most (owner 03.12.2026).
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', 'Max-Age=2592000'])
    assert.ok(r.headers['set-cookie'][0].includes(flag));
  assert.ok(!r.text.includes(config.token));
  assert.ok(!r.text.includes(password));
  const c = cookie(r);
  assert.equal((await f.get('/backoffice/auth/session', { cookie: c })).json().authenticated, true);
  assert.equal(
    (
      await f.get('/backoffice/api/v1/admin/catalog/branches', {
        cookie: c,
        headers: { authorization: 'Bearer ' + 'b'.repeat(64) },
      })
    ).status,
    200,
  );
  assert.deepEqual(f.seen, [
    { path: '/v1/admin/catalog/branches', auth: 'Bearer ' + config.token },
  ]);
  assert.equal((await f.get('/backoffice/api/v1/customer-orders', { cookie: c })).status, 404);
  assert.equal(
    (
      await f.get('/v1/admin/catalog/branches', {
        headers: { authorization: 'Bearer ' + config.token },
      })
    ).status,
    404,
  );
});
test('unknown login and incorrect password give same generic error', async (t) => {
  const f = await fixture(t);
  const a = await f.login({ username: 'unknown', password }),
    b = await f.login({ username: 'ceo', password: 'wrong' });
  assert.equal(a.status, 401);
  assert.equal(b.status, 401);
  assert.equal(a.json().code, b.json().code);
  assert.equal(a.headers['set-cookie'], undefined);
});
test('logout invalidates replay and re-login rotates session', async (t) => {
  const f = await fixture(t);
  const a = cookie(await f.login()),
    b = cookie(await f.login(undefined, a));
  assert.notEqual(a, b);
  assert.equal(
    (await f.get('/backoffice/auth/session', { cookie: a })).json().authenticated,
    false,
  );
  const r = await f.get('/backoffice/auth/logout', { method: 'POST', cookie: b });
  assert.equal(r.status, 200);
  assert.ok(r.headers['set-cookie'][0].includes('Max-Age=0'));
  assert.equal(
    (await f.get('/backoffice/api/v1/admin/catalog/branches', { cookie: b })).status,
    401,
  );
});
const HOUR = 60 * 60 * 1000,
  DAY = 24 * HOUR;
const branches = '/backoffice/api/v1/admin/catalog/branches';
/** Follows the cookie a browser would keep: a refreshed one replaces the old one. */
async function browse(f, c, path = branches) {
  const r = await f.get(path, { cookie: c });
  const next = r.headers['set-cookie']?.[0];
  return { status: r.status, cookie: next ? next.split(';')[0] : c, setCookie: next };
}
test('a remembered session stays signed in across days of use and ends after 7 idle days', async (t) => {
  const f = await fixture(t);
  let c = cookie(await f.login());
  // Used once a day: the idle window slides, the cookie is re-signed.
  for (let i = 0; i < 6; i++) {
    f.advance(DAY);
    const r = await browse(f, c);
    assert.equal(r.status, 200);
    assert.ok(r.setCookie.includes('HttpOnly') && r.setCookie.includes('SameSite=Strict'));
    c = r.cookie;
  }
  // The session check that the page makes on opening also slides it.
  f.advance(6 * DAY);
  const opened = await f.get('/backoffice/auth/session', { cookie: c });
  assert.equal(opened.json().authenticated, true);
  c = opened.headers['set-cookie'][0].split(';')[0];
  // A request within the slide interval does not set a new cookie.
  assert.equal((await browse(f, c)).setCookie, undefined);
  f.advance(7 * DAY + 1);
  assert.equal((await browse(f, c)).status, 401);
});
test('a remembered session ends after 30 days even when used every day', async (t) => {
  const f = await fixture(t);
  let c = cookie(await f.login());
  for (let i = 1; i <= 30; i++) {
    f.advance(DAY);
    const r = await browse(f, c);
    assert.equal(r.status, i === 30 ? 401 : 200, `day ${i}`);
    c = r.cookie;
  }
});
test('without «remember» the cookie dies with the browser, after 2 idle hours or 12 hours', async (t) => {
  const f = await fixture(t);
  const r = await f.login({ username: 'ceo', password, remember: false });
  assert.equal(r.status, 200);
  assert.ok(!r.headers['set-cookie'][0].includes('Max-Age'));
  let c = cookie(r);
  f.advance(2 * HOUR + 1);
  assert.equal((await browse(f, c)).status, 401);
  c = cookie(await f.login({ username: 'ceo', password, remember: false }));
  for (let i = 1; i <= 12; i++) {
    f.advance(HOUR);
    const step = await browse(f, c);
    assert.equal(step.status, i === 12 ? 401 : 200, `hour ${i}`);
    c = step.cookie;
  }
  assert.equal((await f.login({ username: 'ceo', password, remember: 'yes' })).status, 400);
});
test('a forged, altered or foreign session cookie is refused', async (t) => {
  const f = await fixture(t);
  const c = cookie(await f.login());
  const [name, value] = c.split('=');
  const parts = value.split('.');
  const altered = (i, v) => `${name}=${parts.map((p, j) => (j === i ? v : p)).join('.')}`;
  // Extending the start or last-use time, switching «remember» or the person breaks the signature.
  for (const forged of [
    altered(2, String(Number(parts[2]) + DAY)),
    altered(3, String(Number(parts[3]) + DAY)),
    altered(4, '0'),
    altered(5, 'a'.repeat(64)),
    altered(6, 'manager'),
    `${name}=${'a'.repeat(64)}`,
  ])
    assert.equal((await browse(f, forged)).status, 401, forged);
  // The same cookie from a deployment with other credentials (rotated token) is refused.
  const other = await fixture(t, { token: 'e'.repeat(64) });
  assert.equal((await other.get(branches, { cookie: c })).status, 401);
});
test('CSRF, hostile hosts, duplicate cookies and bypass paths are rejected', async (t) => {
  const f = await fixture(t);
  const c = cookie(await f.login());
  for (const headers of [
    { origin: 'https://evil.example' },
    { origin: '' },
    { host: 'evil.example' },
    { 'sec-fetch-site': 'cross-site' },
  ]) {
    assert.equal(
      (await f.get('/backoffice/auth/logout', { method: 'POST', cookie: c, headers })).status,
      403,
    );
  }
  assert.equal(
    (await f.get('/backoffice/api/v1/admin/catalog/branches', { cookie: c + '; ' + c })).status,
    401,
  );
  assert.equal(
    (await f.get('/backoffice/api/v1/admin/catalog/branches?bypass=1', { cookie: c })).status,
    404,
  );
  assert.equal(
    (await f.get('/backoffice/auth/login?next=https://evil.example', { method: 'POST' })).status,
    404,
  );
});
test('bounded rate limit and body size; a restart keeps sessions, new credentials end them', async (t) => {
  const f = await fixture(t);
  const c = cookie(await f.login());
  assert.equal((await f.login({ username: 'ceo', password: 'a'.repeat(3000) })).status, 413);
  // Rejected bodies never reach a password check, so they cannot lock anyone out.
  for (let i = 0; i < 40; i++)
    assert.equal((await f.login({ username: [], password })).status, 400);
  assert.equal((await f.login()).status, 200);
  for (let i = 0; i < 5; i++)
    assert.equal((await f.login({ username: 'ceo', password: 'wrong-' + i })).status, 401);
  const limited = await f.login();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['retry-after'], '30');
  f.advance(30 * 1000 + 1);
  assert.equal((await f.login()).status, 200);
  // A release or restart of the same deployment keeps people signed in.
  const restarted = await fixture(t);
  assert.equal(
    (await restarted.get('/backoffice/auth/session', { cookie: c })).json().authenticated,
    true,
  );
  // A new password (rotate.py) ends every session of that person.
  const rotated = await fixture(t, await passwordHash('Another-synthetic-password-2026'));
  assert.equal(
    (await rotated.get('/backoffice/auth/session', { cookie: c })).json().authenticated,
    false,
  );
});
test('configuration rejects missing or insecure account data', () => {
  assert.throws(() => createStaffAccess({ ...config, origin: 'http://pickchick.example' }));
  assert.throws(() => createStaffAccess({ ...config, username: 'accountant' }));
  assert.throws(() => createStaffAccess({ ...config, token: '' }));
});
