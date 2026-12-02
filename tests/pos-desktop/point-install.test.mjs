import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { desktopFile } from './support.mjs';

const {
  POINT_INSTALL_MESSAGES,
  checkInternet,
  cloudOrigin,
  codeKind,
  inspectPoint,
  normalizeInstallCode,
  parsePoint,
} = await import(pathToFileURL(desktopFile('point-install.mjs')).href);

const origin = 'https://api.pickchick.kz';
const branch = '11111111-1111-4111-8111-111111111111';
const point = {
  branch: { id: branch, code: 'ABAY', name: 'Abay Plaza' },
  server: null,
  registers: [{ id: '22222222-2222-4222-8222-222222222222', name: 'Касса 2', status: 'active' }],
  expires_at: '2099-01-01T00:00:00.000Z',
};
const reply = (status, body) => async () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('one field, two codes: the format decides, never only the length', () => {
  assert.equal(codeKind('abcd-abcd-abcd-abcd-abcd-abcd-abcd-abcd'), 'desk');
  assert.equal(codeKind('ABCD ABCD ABCD ABCD ABCD ABCD ABCD ABCD'), 'desk');
  assert.equal(codeKind('k7m2q-9xrtp'), 'main');
  assert.equal(codeKind(' K7M2Q 9XRTP '), 'main');
  assert.equal(codeKind('K7M2Q-9XRT0'), null, 'no 0, 1, I, L, O');
  assert.equal(codeKind('abcd'), null);
  assert.equal(codeKind('g'.repeat(32)), null);
  assert.equal(codeKind('x'.repeat(65)), null);
  assert.equal(normalizeInstallCode('k7m2q-9xrtp'), 'K7M2Q9XRTP');
  assert.equal(cloudOrigin('https://api.pickchick.kz/desktop-updates/'), origin);
  assert.equal(cloudOrigin('http://api.pickchick.kz/'), null);
  assert.equal(cloudOrigin('https://u:p@api.pickchick.kz/'), null);
});

test('inspect sends only the normalized code and returns the checked point', async () => {
  let sent;
  const fetch = async (url, init) => {
    sent = { url, init };
    return reply(200, point)();
  };
  assert.deepEqual(await inspectPoint({ fetch, origin, code: 'k7m2q 9xrtp' }), point);
  assert.equal(sent.url, origin + '/v1/point-install/inspect');
  assert.equal(sent.init.body, JSON.stringify({ code: 'K7M2Q9XRTP' }));
  assert.equal(sent.init.redirect, 'error');
});

test('refusals become the register messages; a strange answer is not shown', async () => {
  const cases = [
    [404, 'INVALID_CODE'],
    [429, 'RATE_LIMITED'],
    [400, 'INVALID_REQUEST'],
    [503, 'UNAVAILABLE'],
    [200, 'UNAVAILABLE', { branch: { id: 'x' } }],
  ];
  for (const [status, code, body = {}] of cases)
    await assert.rejects(inspectPoint({ fetch: reply(status, body), origin, code: 'K7M2Q9XRTP' }), {
      code,
    });
  await assert.rejects(
    inspectPoint({
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
      origin,
      code: 'K7M2Q9XRTP',
    }),
    { code: 'OFFLINE' },
  );
  await assert.rejects(inspectPoint({ fetch: reply(200, point), origin, code: 'short' }), {
    code: 'INVALID_REQUEST',
  });
  for (const key of ['OFFLINE', 'INVALID_CODE', 'RATE_LIMITED', 'UNAVAILABLE', 'INVALID_REQUEST'])
    assert.ok(POINT_INSTALL_MESSAGES[key] && !/тест/i.test(POINT_INSTALL_MESSAGES[key]), key);
  // Names are cut, a nameless register still reads as a register.
  const long = parsePoint({
    ...point,
    branch: { ...point.branch, name: 'Я'.repeat(500) },
    registers: [{ ...point.registers[0], name: '' }],
  });
  assert.equal(long.branch.name.length, 120);
  assert.equal(long.registers[0].name, 'Касса');
});

test('internet check: any answer below 500 from the cloud', async () => {
  assert.equal(await checkInternet({ fetch: reply(200, {}), origin }), true);
  assert.equal(await checkInternet({ fetch: reply(404, {}), origin }), true);
  assert.equal(await checkInternet({ fetch: reply(502, {}), origin }), false);
  assert.equal(
    await checkInternet({
      fetch: async () => {
        throw new TypeError('offline');
      },
      origin,
    }),
    false,
  );
});
