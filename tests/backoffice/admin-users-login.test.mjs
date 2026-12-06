// «Администрирование» (cloud 100): the cabinet server signs people in from the file first, then
// through the internal route of the API (a fake directory here), keeps the API session in an
// encrypted cookie and serves the invite link. Synthetic logins and passwords only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { randomBytes } from 'node:crypto';
import { allowed, createBackofficeServer } from '../../apps/backoffice/server.mjs';
import {
  createStaffAccess,
  passwordHash,
  sessionDirectory,
} from '../../apps/backoffice/staff-auth.mjs';

const password = 'Synthetic-fixture-password-2026';
const hashed = await passwordHash(password);
const origin = 'https://pickchick.example';
const config = { version: 1, username: 'ceo', origin, token: 'a'.repeat(64), ...hashed };
const DIRECTORY_TOKEN = 'd'.repeat(64);
const INVITE = 'e'.repeat(64);
const UUID = '10000000-0000-4000-8000-000000000003';

function call(port, path, { method = 'GET', body, cookie } = {}) {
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
const cookie = (r) => r.headers['set-cookie'][0].split(';')[0];

async function fixture(t, { directory = true, answer } = {}) {
  const calls = [];
  const seen = [];
  const fake = {
    cookieKey: randomBytes(32),
    async call(body) {
      calls.push({ ...body });
      if (answer) return answer(body);
      if (body.action === 'login')
        return body.username === 'aigul.s' && body.password === password
          ? {
              status: 200,
              body: { ok: true, actor_id: UUID, username: 'aigul.s', token: DIRECTORY_TOKEN },
            }
          : { status: 401, body: { code: 'UNAUTHORIZED' } };
      if (body.action === 'invite')
        return body.invite === INVITE
          ? { status: 200, body: { username: 'aigul.s', name: 'Айгуль С.' } }
          : { status: 404, body: { code: 'NOT_FOUND' } };
      if (body.action === 'accept')
        return body.invite === INVITE
          ? {
              status: 200,
              body: { ok: true, actor_id: UUID, username: 'aigul.s', token: DIRECTORY_TOKEN },
            }
          : { status: 404, body: { code: 'NOT_FOUND' } };
      return { status: 200, body: { ok: true } };
    },
  };
  const api = createServer((req, res) => {
    seen.push({ path: req.url, auth: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ actor: { id: 'synthetic-actor' }, branches: [] }));
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const server = createBackofficeServer({
    apiPort: api.address().port,
    staffAccess: createStaffAccess(config, directory ? { directory: fake } : {}),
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
  return { get, calls, seen };
}

test('sessionDirectory: off by default, on needs the 64 hex service key', () => {
  assert.equal(sessionDirectory({}), null);
  assert.equal(sessionDirectory({ BACKOFFICE_USERS_ENABLED: 'false' }), null);
  assert.throws(() => sessionDirectory({ BACKOFFICE_USERS_ENABLED: 'true' }));
  assert.throws(() =>
    sessionDirectory({ BACKOFFICE_USERS_ENABLED: 'true', BACKOFFICE_USERS_SERVICE_KEY: 'short' }),
  );
  const on = sessionDirectory({
    BACKOFFICE_USERS_ENABLED: 'true',
    BACKOFFICE_USERS_SERVICE_KEY: 'c'.repeat(64),
  });
  assert.equal(on.cookieKey.length, 32);
  assert.equal(typeof on.call, 'function');
});

test('the file login first, then the API; the API token stays in an encrypted cookie', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.get('/backoffice/auth/session')).json().invites, true);
  // A file login never asks the API.
  const file = await f.get('/backoffice/auth/login', {
    method: 'POST',
    body: { username: 'ceo', password },
  });
  assert.equal(file.status, 200);
  assert.deepEqual(f.calls, []);
  // A cabinet login: the API checks it, the cookie is v3 and hides the token.
  const r = await f.get('/backoffice/auth/login', {
    method: 'POST',
    body: { username: 'aigul.s', password, remember: false },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(f.calls, [{ action: 'login', username: 'aigul.s', password, remember: false }]);
  const c = cookie(r);
  assert.match(c, /=v3\./);
  assert.ok(!c.includes(DIRECTORY_TOKEN));
  assert.ok(!r.text.includes(DIRECTORY_TOKEN));
  assert.ok(!r.headers['set-cookie'][0].includes('Max-Age'), 'a browser session without remember');
  assert.equal((await f.get('/backoffice/auth/session', { cookie: c })).json().authenticated, true);
  assert.equal(
    (await f.get('/backoffice/api/v1/admin/catalog/branches', { cookie: c })).status,
    200,
  );
  assert.deepEqual(f.seen.at(-1), {
    path: '/v1/admin/catalog/branches',
    auth: 'Bearer ' + DIRECTORY_TOKEN,
  });
  // The admin screens pass the cabinet proxy (no query), nothing else under /admin does.
  for (const [method, path, ok] of [
    ['GET', `/v1/admin/backoffice/branches/${UUID}/admin/users`, true],
    ['POST', `/v1/admin/backoffice/branches/${UUID}/admin/commands`, true],
    ['POST', `/v1/admin/backoffice/branches/${UUID}/admin/users`, false],
    ['GET', `/v1/admin/backoffice/branches/${UUID}/admin/commands`, false],
    ['GET', `/v1/admin/backoffice/branches/${UUID}/admin/sessions`, false],
    ['POST', '/internal/v1/backoffice/sessions', false],
  ])
    assert.equal(allowed(method, path), ok, `${method} ${path}`);
  // A changed byte of the cookie is no session.
  const tampered = c.slice(0, -3) + (c.at(-3) === 'A' ? 'B' : 'A') + c.slice(-2);
  assert.equal(
    (await f.get('/backoffice/auth/session', { cookie: tampered })).json().authenticated,
    false,
  );
  // «Выйти» ends the API session too.
  const out = await f.get('/backoffice/auth/logout', { method: 'POST', cookie: c });
  assert.equal(out.status, 200);
  assert.deepEqual(f.calls.at(-1), { action: 'logout', token: DIRECTORY_TOKEN });
  assert.equal(
    (await f.get('/backoffice/auth/session', { cookie: c })).json().authenticated,
    false,
  );
});

test('a wrong password is the same 401; an API failure is 503, never a session', async (t) => {
  const f = await fixture(t);
  const wrong = await f.get('/backoffice/auth/login', {
    method: 'POST',
    body: { username: 'aigul.s', password: 'Synthetic-wrong-password' },
  });
  const unknown = await f.get('/backoffice/auth/login', {
    method: 'POST',
    body: { username: 'ceo', password: 'Synthetic-wrong-password' },
  });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.json().code, unknown.json().code);
  assert.equal(wrong.headers['set-cookie'], undefined);
  const down = await fixture(t, { answer: async () => ({ status: 500, body: null }) });
  const r = await down.get('/backoffice/auth/login', {
    method: 'POST',
    body: { username: 'aigul.s', password },
  });
  assert.equal(r.status, 503);
  assert.equal(r.headers['set-cookie'], undefined);
});

test('the invite link: who it is for, a password of 16 signs at least, then signed in', async (t) => {
  const f = await fixture(t);
  const info = await f.get('/backoffice/auth/invite', { method: 'POST', body: { invite: INVITE } });
  assert.equal(info.status, 200);
  assert.deepEqual(info.json(), { username: 'aigul.s', name: 'Айгуль С.' });
  const gone = await f.get('/backoffice/auth/invite', {
    method: 'POST',
    body: { invite: 'f'.repeat(64) },
  });
  assert.equal(gone.status, 404);
  assert.equal(
    (await f.get('/backoffice/auth/invite', { method: 'POST', body: { invite: 'nope' } })).status,
    400,
  );
  const before = f.calls.length;
  const short = await f.get('/backoffice/auth/accept', {
    method: 'POST',
    body: { invite: INVITE, password: 'Short-pass-15ch', remember: true },
  });
  assert.equal(short.status, 400);
  assert.equal(f.calls.length, before, 'a short password never reaches the API');
  const ok = await f.get('/backoffice/auth/accept', {
    method: 'POST',
    body: { invite: INVITE, password, remember: true },
  });
  assert.equal(ok.status, 200);
  assert.ok(ok.headers['set-cookie'][0].includes('Max-Age='));
  assert.ok(!ok.text.includes(DIRECTORY_TOKEN));
  assert.deepEqual(f.calls.at(-1), { action: 'accept', invite: INVITE, password, remember: true });
  assert.equal(
    (await f.get('/backoffice/auth/session', { cookie: cookie(ok) })).json().authenticated,
    true,
  );
});

test('without the flag: no invite routes, no directory cookie, no API call', async (t) => {
  const f = await fixture(t, { directory: false });
  assert.equal((await f.get('/backoffice/auth/session')).json().invites, undefined);
  assert.equal(
    (await f.get('/backoffice/auth/invite', { method: 'POST', body: { invite: INVITE } })).status,
    404,
  );
  const r = await f.get('/backoffice/auth/login', {
    method: 'POST',
    body: { username: 'aigul.s', password },
  });
  assert.equal(r.status, 401);
  assert.deepEqual(f.calls, []);
});
