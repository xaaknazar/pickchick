import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { desktopFile } from './support.mjs';

const {
  POINT_INSTALL_MESSAGES,
  SHORT_CODE_MESSAGES,
  checkInternet,
  claimPairingCode,
  cloudClockOffset,
  cloudOrigin,
  codeKind,
  inspectPoint,
  normalizeInstallCode,
  parsePoint,
} = await import(pathToFileURL(desktopFile('point-install.mjs')).href);

const origin = 'https://api.pickchick.kz';
const CODE_LONG = 'abcd'.repeat(8);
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
  assert.equal(codeKind('4827'), 'short');
  assert.equal(codeKind(' 48 27 '), 'short');
  assert.equal(codeKind('482'), null);
  assert.equal(codeKind('48271'), null);
  assert.equal(codeKind('abcd'), null);
  assert.equal(codeKind('g'.repeat(32)), null);
  assert.equal(codeKind('x'.repeat(65)), null);
  assert.equal(normalizeInstallCode('48-27'), '4827');
  assert.equal(normalizeInstallCode('K7M2Q-9XRTP'), null, 'the old 10-symbol code is gone');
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
  assert.deepEqual(await inspectPoint({ fetch, origin, code: ' 48 27 ' }), point);
  assert.equal(sent.url, origin + '/v1/point-install/inspect');
  assert.equal(sent.init.body, JSON.stringify({ code: '4827' }));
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
    await assert.rejects(inspectPoint({ fetch: reply(status, body), origin, code: '4827' }), {
      code,
    });
  await assert.rejects(
    inspectPoint({
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
      origin,
      code: '4827',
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

test('4 digits on «Подключение кассы»: the cloud names a desk code or a main register code', async () => {
  let sent;
  const desk = { kind: 'desk', code: 'abcd-'.repeat(7) + 'abcd', name: 'Касса 2', expires_at: 'x' };
  const fetch = async (url, init) => {
    sent = { url, init };
    return reply(200, desk)();
  };
  assert.deepEqual(await claimPairingCode({ fetch, origin, code: ' 48-27 ' }), {
    kind: 'desk',
    code: desk.code,
    name: 'Касса 2',
  });
  assert.equal(sent.url, origin + '/v1/pairing/claim');
  assert.equal(sent.init.body, JSON.stringify({ code: '4827' }));
  assert.equal(sent.init.redirect, 'error');
  assert.deepEqual(
    await claimPairingCode({
      fetch: reply(200, { kind: 'point_install', expires_at: 'x' }),
      origin,
      code: '4827',
    }),
    { kind: 'point_install' },
  );
  for (const [status, code, body = {}] of [
    [404, 'INVALID_CODE'],
    [429, 'RATE_LIMITED'],
    [400, 'INVALID_REQUEST'],
    [503, 'UNAVAILABLE'],
    [200, 'UNAVAILABLE', { kind: 'desk', code: 'zz' }],
    [200, 'UNAVAILABLE', { kind: 'other' }],
  ])
    await assert.rejects(claimPairingCode({ fetch: reply(status, body), origin, code: '4827' }), {
      code,
    });
  await assert.rejects(claimPairingCode({ fetch, origin, code: CODE_LONG }), {
    code: 'INVALID_REQUEST',
  });
  for (const key of ['OFFLINE', 'INVALID_CODE', 'RATE_LIMITED', 'UNAVAILABLE', 'INVALID_REQUEST'])
    assert.ok(SHORT_CODE_MESSAGES[key] && !/тест/i.test(SHORT_CODE_MESSAGES[key]), key);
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

test('the desk clock against the cloud: the Date header against the middle of the request', async () => {
  const at = (date) => async () =>
    new Response('{}', { status: 200, headers: date ? { date } : {} });
  const clock =
    (...times) =>
    () =>
      times.shift();
  const cloud = Date.parse('2026-12-03T20:00:00Z');
  // Sent at cloud+180.0 s, back at cloud+180.4 s: the desk runs 3 minutes ahead.
  assert.equal(
    await cloudClockOffset({
      fetch: at(new Date(cloud).toUTCString()),
      origin,
      now: clock(cloud + 180000, cloud + 180400),
    }),
    180000,
  );
  assert.equal(
    await cloudClockOffset({
      fetch: at(new Date(cloud).toUTCString()),
      origin,
      now: clock(cloud - 1000, cloud - 600),
    }),
    -1000,
  );
  // No Date header, a slow answer or no internet: unknown.
  assert.equal(await cloudClockOffset({ fetch: at(null), origin, now: clock(0, 10) }), null);
  assert.equal(
    await cloudClockOffset({
      fetch: at(new Date(cloud).toUTCString()),
      origin,
      now: clock(cloud, cloud + 6000),
    }),
    null,
  );
  assert.equal(
    await cloudClockOffset({
      fetch: async () => {
        throw new TypeError('offline');
      },
      origin,
    }),
    null,
  );
  const { readFile } = await import('node:fs/promises');
  const preload = await readFile(desktopFile('preload.cjs'), 'utf8');
  assert.match(preload, /pickchickPosClock/);
  assert.match(preload, /pickchick-pos:clock-v1/);
  const main = await readFile(desktopFile('main.mjs'), 'utf8');
  assert.match(main, /ipcMain\.handle\('pickchick-pos:clock-v1'/);
});

test('the main-register screen keeps only 4 digits', async () => {
  const { INSTALL_ALPHABET, formatInstallCode, installCodeSymbols } = await import(
    pathToFileURL(desktopFile('../pos/src/v2/install-view.js')).href
  );
  assert.equal(INSTALL_ALPHABET.length, 10);
  assert.equal(installCodeSymbols(' 48-27 '), '4827');
  assert.equal(installCodeSymbols('a4b8c2d7e9'), '4827');
  assert.equal(formatInstallCode('4827'), '4827');
  assert.equal(normalizeInstallCode(formatInstallCode('4827')), '4827');
  assert.equal(codeKind(formatInstallCode('4827')), 'short');
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(desktopFile('../pos/src/v2/install-view.js'), 'utf8');
  assert.doesNotMatch(source, /тест|TEST/i);
  assert.doesNotMatch(
    source,
    /fetch\(|XMLHttpRequest|innerHTML/,
    'the page only hands the code to main',
  );
});

test('the install screen ships with the POS and main answers it on its own channel', async () => {
  const { readFile } = await import('node:fs/promises');
  const { V2_ASSETS } = await import(pathToFileURL(desktopFile('v2-assets.mjs')).href);
  assert.ok(V2_ASSETS.some(([name]) => name === 'v2/install-view.js'));
  const builder = await readFile(desktopFile('electron-builder.yml'), 'utf8');
  assert.match(builder, /^\s*- point-install\.mjs$/m);
  const preload = await readFile(desktopFile('preload.cjs'), 'utf8');
  assert.match(preload, /pickchickPosInstall/);
  assert.match(preload, /pickchick-pos:point-install-v1/);
  // «Продолжить установку» after a stop past the claim: no code crosses.
  assert.match(preload, /operation: 'resume', code: ''/);
  const view = await readFile(desktopFile('../pos/src/v2/install-view.js'), 'utf8');
  assert.match(view, /Продолжить установку/);
  assert.match(preload, /pickchickPosPairing/, 'the desk pairing bridge stays');
});
