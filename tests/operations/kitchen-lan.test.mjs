import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createServer as createHttpsServer, request } from 'node:https';
import { networkInterfaces, tmpdir } from 'node:os';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { connect as connectTcp } from 'node:net';
import { connect as connectTls } from 'node:tls';
import {
  allowedKitchenRoute,
  privateIPv4,
  createKitchenLanGateway,
  clientProfiles,
  lanKeySha256,
  LAN_KEY_HEADER,
  MAX_CLIENTS,
  MAX_CONNECTIONS_PER_ADDRESS,
  POS_KEYS_REFRESH_MS,
  POS_KEYS_TTL_MS,
  posKeyDirectory,
} from '../../infra/windows/kitchen-lan-gateway.mjs';
import {
  PROFILES,
  PROFILE_NAMES,
  POS_READ_PATH,
  POS_WRITE_PATH,
  POS_SHIFT_FILTERED,
  POS_BODYLESS,
  POS_CLIENT_VERSION,
  allowedDisplayRoute,
  allowedPosRoute,
  LAN_CERTIFICATE_HEADER,
  POS_LAN_KEYS_PATH,
  POS_PAIR_PATH,
  POS_PAIR_PROOF_PATH,
} from '../../infra/windows/lan-route-profiles.mjs';
import {
  APP_URL,
  BODYLESS_WRITES,
  CLIENT_VERSION,
  EDGE_READ_PATH,
  EDGE_WRITE_PATH,
  SALE_ROUTES,
  SHIFT_FILTERED,
  createProtocolHandler,
  desktopClientVersion,
} from '../../apps/pos-desktop/protocol.mjs';
import {
  allowed as kitchenAppAllowed,
  createKitchenServer,
  lanCandidates,
  LAN_KEY_HEADER as KITCHEN_LAN_KEY_HEADER,
  validateUpstream,
} from '../../apps/kitchen/server.mjs';

const id = '10000000-0000-4000-8000-000000000001';
test('LAN gateway exposes only staff login and kitchen operations, never payment, owner, SQL or arbitrary proxy paths', () => {
  for (const address of ['10.0.1.2', '172.16.0.1', '192.168.2.184'])
    assert.equal(privateIPv4(address), true);
  for (const address of [
    '127.0.0.1',
    '0.0.0.0',
    '8.8.8.8',
    '172.32.0.1',
    '10.01.1.2',
    '::1',
    'localhost',
  ])
    assert.equal(privateIPv4(address), false);
  for (const [method, path] of [
    ['POST', '/edge/v1/staff/login'],
    ['POST', '/edge/v1/staff/logout'],
    ['GET', '/edge/v1/session'],
    ['GET', '/edge/v1/fulfillment/stations'],
    ['GET', `/edge/v1/fulfillment/kitchen?stationId=${id}&limit=50`],
    ['POST', `/edge/v1/fulfillment/orders/${id}/actions`],
  ])
    assert.equal(allowedKitchenRoute(method, path), true);
  for (const [method, path] of [
    ['POST', '/edge/v1/orders'],
    ['POST', '/edge/v1/staff/login?token=fixture'],
    ['GET', '/edge/v1/staff/login'],
    ['POST', '/internal/v1/edge/pos-orders/events'],
    ['GET', '/edge/v1/fulfillment/../session'],
    ['GET', '/edge/v1/fulfillment/kitchen?limit=101'],
    ['GET', '/edge/v1/fulfillment/kitchen?limit=1&limit=2'],
    ['GET', '/edge/v1/fulfillment/kitchen?host=evil.invalid'],
    ['GET', '/edge/v1/fulfillment/%2e%2e/session'],
  ])
    assert.equal(allowedKitchenRoute(method, path), false, `${method} ${path}`);
});

test('real pinned TLS preserves authorized command and enforces origin, response, body and timeout boundaries', async () => {
  const address = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && !i.internal && privateIPv4(i.address))?.address;
  assert.ok(address, 'A private local interface is required for this integration test');
  const directory = await mkdtemp(join(tmpdir(), 'pickchick-kds-tls-'));
  const passphrase = 'synthetic-fixture-password-only-123456789';
  const received = [];
  let readinessProbe = null;
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({
      path: req.url,
      body: Buffer.concat(chunks).toString('utf8'),
      headers: req.headers,
    });
    if (req.url === '/edge/v1/session' && readinessProbe !== null) {
      readinessProbe++;
      res.writeHead(readinessProbe < 3 ? 503 : 401, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ code: readinessProbe < 3 ? 'SERVICE_UNAVAILABLE' : 'UNAUTHORIZED' }),
      );
      return;
    }
    if (req.url === '/edge/v1/staff/logout') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === '/edge/v1/fulfillment/config') return;
    if (req.url === '/edge/v1/fulfillment/stations') {
      res.writeHead(302, { Location: 'https://outside.invalid/' });
      res.end();
      return;
    }
    res.writeHead(429, {
      'Content-Type': 'application/json',
      'Retry-After': '60',
      'Set-Cookie': 'fixture=value',
    });
    res.end(JSON.stringify({ code: 'AUTH_RATE_LIMITED' }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  let gateway;
  try {
    await writeFile(
      join(directory, 'openssl.cnf'),
      `[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=Kitchen TLS fixture\n[ext]\nsubjectAltName=IP:${address}\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n`,
    );
    await writeFile(join(directory, 'pass.txt'), passphrase, { mode: 0o600 });
    for (const args of [
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-config',
        join(directory, 'openssl.cnf'),
        '-keyout',
        join(directory, 'key.pem'),
        '-out',
        join(directory, 'cert.pem'),
      ],
      [
        'pkcs12',
        '-export',
        '-keypbe',
        'AES-256-CBC',
        '-certpbe',
        'AES-256-CBC',
        '-macalg',
        'sha256',
        '-inkey',
        join(directory, 'key.pem'),
        '-in',
        join(directory, 'cert.pem'),
        '-out',
        join(directory, 'server.pfx'),
        '-passout',
        `file:${join(directory, 'pass.txt')}`,
      ],
    ])
      assert.equal(
        spawnSync('openssl', args, { stdio: 'pipe' }).status,
        0,
        'Synthetic TLS material generation failed',
      );
    const reserve = createServer();
    await new Promise((resolve) => reserve.listen(0, address, resolve));
    const port = reserve.address().port;
    await new Promise((resolve) => reserve.close(resolve));
    const ca = await readFile(join(directory, 'cert.pem'));
    gateway = createKitchenLanGateway({
      bindAddress: address,
      port,
      clientAddresses: [address],
      edgePort: upstream.address().port,
      pfx: await readFile(join(directory, 'server.pfx')),
      passphrase,
      timeoutMs: 50,
    });
    await new Promise((resolve) => gateway.listen(port, address, resolve));
    const call = (path, { method = 'GET', body, headers = {}, trust = true } = {}) =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            hostname: address,
            port,
            path,
            method,
            ...(trust ? { ca } : {}),
            rejectUnauthorized: true,
            agent: false,
            headers,
          },
          (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('error', reject);
            res.on('end', () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            );
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    assert.equal((await call('/healthz')).status, 200);
    await assert.rejects(call('/healthz', { trust: false }));
    for (const headers of [
      { Origin: `https://${address}:${port}` },
      { 'Sec-Fetch-Site': 'same-origin' },
    ])
      assert.equal((await call('/edge/v1/session', { headers })).status, 403);
    await assert.rejects(call('/edge/v1/session', { headers: { Host: 'outside.invalid' } }));
    assert.equal(received.length, 0);
    const body = JSON.stringify({
      login: 'fixture',
      password: 'synthetic-password-only',
      terminal_id: id,
    });
    const login = await call('/edge/v1/staff/login', {
      method: 'POST',
      body,
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'do-not-forward',
        'X-Forwarded-Host': 'outside.invalid',
      },
    });
    assert.equal(login.status, 429);
    assert.equal(login.headers['retry-after'], '60');
    assert.equal(login.headers['set-cookie'], undefined);
    assert.equal(received.at(-1).body, body);
    assert.equal(received.at(-1).headers.cookie, undefined);
    assert.equal(received.at(-1).headers['x-forwarded-host'], undefined);
    const logout = await call('/edge/v1/staff/logout', {
      method: 'POST',
      headers: { Authorization: 'Bearer synthetic-fixture' },
    });
    assert.equal(logout.status, 204);
    assert.equal(logout.body, '');
    assert.equal(received.at(-1).headers.authorization, 'Bearer synthetic-fixture');
    assert.equal(received.at(-1).body, '');
    assert.equal(received.at(-1).headers['content-type'], undefined);
    const count = received.length;
    assert.equal((await call('/edge/v1/staff/logout', { method: 'POST', body: '{}' })).status, 400);
    assert.equal(received.length, count);
    assert.equal(
      (
        await call('/edge/v1/staff/login', {
          method: 'POST',
          body: JSON.stringify({ password: 'я'.repeat(1024) }),
          headers: { 'Content-Type': 'application/json' },
        })
      ).status,
      413,
    );
    assert.equal(
      (await call('/internal/v1/edge/pos-orders/events', { method: 'POST' })).status,
      404,
    );
    assert.equal(received.length, count);
    assert.equal((await call('/edge/v1/fulfillment/stations')).status, 504);
    assert.equal((await call('/edge/v1/fulfillment/config')).status, 504);
    readinessProbe = 0;
    const publicConfig = join(directory, 'public-config.json');
    await writeFile(
      publicConfig,
      JSON.stringify({
        edgeHost: address,
        edgePort: port,
        edgeCertificatePem: ca.toString('utf8'),
      }),
    );
    const check = await promisify(execFile)(
      process.execPath,
      [
        fileURLToPath(new URL('../../infra/windows/kitchen-lan-check.mjs', import.meta.url)),
        publicConfig,
      ],
      { timeout: 15000, maxBuffer: 4096 },
    );
    assert.equal(JSON.parse(check.stdout).passwordRequired, true);
    assert.equal(readinessProbe, 3, 'Installer waits through temporary Edge warmup only');
  } finally {
    gateway?.closeAllConnections();
    if (gateway) await new Promise((resolve) => gateway.close(resolve));
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

// ---- Cutover 19.11 (CL-4): route profiles per client IPv4 ----------------------------------

const ID = '10000000-0000-4000-8000-000000000002';
const SHA = 'a'.repeat(64);
const desktopRoutes = () => {
  const read = [
    'session',
    'menu',
    'menu/version',
    'ordering',
    'cloud-link',
    'orders',
    `orders/${ID}`,
    'cash-shifts',
    'cash-shifts/current',
    `cash-shifts/${ID}`,
    'availability/stops',
    `availability/stops/${ID}`,
    'pos/config',
    `pos/sales/${ID}`,
    'pos/fiscal-receipts/pending',
    `cash-shifts/${ID}/x-report`,
    `cash-shifts/${ID}/z-report`,
    'pos/branch-orders',
  ];
  const write = [
    'staff/login',
    'staff/pin',
    'staff/logout',
    'checkout/quotes',
    'orders',
    `orders/${ID}/cancel`,
    'cash-shifts',
    `cash-shifts/${ID}/close`,
    `cash-shifts/${ID}/movements`,
    'ordering/open',
    'ordering/close',
    'availability/stops',
    'staff/approvals',
    'pos/sales',
    `pos/sales/${ID}/void`,
    `pos/sales/${ID}/refunds`,
    `pos/fiscal-receipts/${ID}/record`,
  ];
  const other = [
    'staff/password-reset',
    'terminals/pair',
    'terminals/session',
    'fulfillment/config',
    'fulfillment/stations',
    `fulfillment/kitchen?stationId=${ID}`,
    'fulfillment/display?limit=10',
    'fulfillment/layout',
    'fulfillment/incidents?scope=open',
    `fulfillment/orders/${ID}/actions`,
    `media/${SHA}.webp`,
    'pos/sales/not-a-uuid',
    `orders?shift_id=${ID}`,
    `pos/fiscal-receipts/pending?shift_id=${ID}`,
    `cash-shifts?shift_id=${ID}`,
    `orders?shift_id=${ID}&shift_id=${ID}`,
    'orders?shift_id=1',
    'menu?release=1',
    `staff/approvals?shift_id=${ID}`,
    'pos/branch-orders?from=2026-11-01&to=2026-11-23',
    'pos/branch-orders?from=2026-11-01',
    'pos/branch-orders?to=2026-11-23&from=2026-11-01',
  ];
  return [
    ...[...read, ...write, ...other].map((path) => `/edge/v1/${path}`),
    '/health/ready',
    '/health/live',
    '/health/metrics',
    '/internal/v1/edge/pos-orders/events',
  ];
};

test('pos profile is the pos-desktop allowlist exactly: same regular expressions, same forwarded requests', async () => {
  assert.equal(POS_READ_PATH.source, EDGE_READ_PATH.source);
  assert.equal(POS_READ_PATH.flags, EDGE_READ_PATH.flags);
  assert.equal(POS_WRITE_PATH.source, EDGE_WRITE_PATH.source);
  assert.equal(POS_WRITE_PATH.flags, EDGE_WRITE_PATH.flags);
  assert.deepEqual([...POS_SHIFT_FILTERED], [...SHIFT_FILTERED]);
  // RegExp#source escapes every slash.
  const escaped = (route) => route.replaceAll('/', '\\/');
  for (const route of SALE_ROUTES.read) assert.ok(POS_READ_PATH.source.includes(escaped(route)));
  for (const route of SALE_ROUTES.write) assert.ok(POS_WRITE_PATH.source.includes(escaped(route)));
  // Behaviour, not only source text: what the desk forwards is what the profile lets through.
  const forwarded = [];
  const handler = createProtocolHandler({
    assetDir: pathToFileURL(tmpdir() + '/'),
    config: { edgePort: 3101 },
    fetchImpl: async (url, init) => {
      forwarded.push(`${init.method} ${new URL(url).pathname}${new URL(url).search}`);
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    },
  });
  let checked = 0;
  for (const path of desktopRoutes())
    for (const method of ['GET', 'POST']) {
      const before = forwarded.length;
      await handler(
        new globalThis.Request(new URL(path, APP_URL), {
          method,
          ...(method === 'POST'
            ? { body: '{}', headers: { 'Content-Type': 'application/json' } }
            : {}),
        }),
      );
      const sent = forwarded.length > before;
      if (sent) assert.equal(forwarded.at(-1), `${method} ${path}`);
      // Menu photos reach the edge through /assets/menu on the desk (checked below).
      const expected = sent || (method === 'GET' && path === `/edge/v1/media/${SHA}.webp`);
      assert.equal(allowedPosRoute(method, path), expected, `${method} ${path}`);
      checked++;
    }
  assert.ok(checked > 100);
  // The desk's photo read is exactly the profile's media route.
  const photos = [];
  await createProtocolHandler({
    assetDir: pathToFileURL(tmpdir() + '/'),
    config: { edgePort: 3101 },
    fetchImpl: async (url) => {
      photos.push(new URL(url).pathname);
      return new Response(null, { status: 404 });
    },
  })(new globalThis.Request(new URL(`/assets/menu/${SHA}.webp`, APP_URL)));
  assert.deepEqual(photos, [`/edge/v1/media/${SHA}.webp`]);
  assert.equal(allowedPosRoute('GET', photos[0]), true);
  for (const [method, path] of [
    ['GET', `/edge/v1/media/${'A'.repeat(64)}.webp`],
    ['GET', `/edge/v1/media/${SHA}.png`],
    ['POST', `/edge/v1/media/${SHA}.webp`],
    ['GET', '/health/ready?x=1'],
    ['GET', '/edge/v1/orders/./'],
    ['GET', '/edge/v1/%73ession'],
    ['PUT', '/edge/v1/orders'],
  ])
    assert.equal(allowedPosRoute(method, path), false, `${method} ${path}`);
});

test('pos profile mirrors the desk bodyless logout and the build it adds to GET pos/config', async () => {
  assert.equal(PROFILES.pos.bodyless, POS_BODYLESS);
  assert.deepEqual([...POS_BODYLESS], [...BODYLESS_WRITES]);
  assert.ok(Object.isFrozen(POS_BODYLESS));
  assert.equal(POS_CLIENT_VERSION.source, CLIENT_VERSION.source);
  assert.equal(POS_CLIENT_VERSION.flags, CLIENT_VERSION.flags);
  const forwarded = [];
  const desk = (clientVersion) =>
    createProtocolHandler({
      assetDir: pathToFileURL(tmpdir() + '/'),
      config: { edgePort: 3101 },
      ...(clientVersion === undefined ? {} : { clientVersion }),
      fetchImpl: async (url, init) => {
        const target = new URL(url);
        forwarded.push({ line: `${init.method} ${target.pathname}${target.search}`, init });
        return new Response(null, { status: 204 });
      },
    });
  const call = (handler, path, init) =>
    handler(new globalThis.Request(new URL(path, APP_URL), init));
  // The renderer's bare logout: forwarded without body or Content-Type, and the profile takes it.
  for (const init of [
    { method: 'POST' },
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
  ]) {
    assert.equal((await call(desk(), '/edge/v1/staff/logout', init)).status, 204);
    const sent = forwarded.at(-1);
    assert.equal(sent.line, 'POST /edge/v1/staff/logout');
    assert.equal(sent.init.body, undefined);
    assert.equal(sent.init.headers['Content-Type'], undefined);
    assert.equal(allowedPosRoute('POST', '/edge/v1/staff/logout'), true);
    assert.ok(PROFILES.pos.bodyless.includes('/edge/v1/staff/logout'));
  }
  // Other commands still need their JSON body.
  assert.equal((await call(desk(), '/edge/v1/pos/sales', { method: 'POST' })).status, 415);
  // The installed build, never the renderer's choice.
  assert.equal(desktopClientVersion('0.5.0'), 'pos-desktop-0.5.0');
  for (const bad of [undefined, '', '0.5.0+build', '0.5.0 beta', 'x'.repeat(60), 5])
    assert.equal(desktopClientVersion(bad), undefined, String(bad));
  assert.throws(() => desk('pos+desktop'), /INVALID_CLIENT_VERSION/);
  assert.throws(() => desk(''), /INVALID_CLIENT_VERSION/);
  await call(desk('pos-desktop-0.5.0'), '/edge/v1/pos/config');
  assert.equal(forwarded.at(-1).line, 'GET /edge/v1/pos/config?client_version=pos-desktop-0.5.0');
  assert.equal(
    allowedPosRoute('GET', '/edge/v1/pos/config?client_version=pos-desktop-0.5.0'),
    true,
  );
  // Without it (tests, the browser cashier) the request is exactly the plain route.
  await call(desk(), '/edge/v1/pos/config');
  assert.equal(forwarded.at(-1).line, 'GET /edge/v1/pos/config');
  // Only that path, only that key, once, in the desk's own format.
  await call(desk('pos-desktop-0.5.0'), `/edge/v1/orders?shift_id=${ID}`);
  assert.equal(forwarded.at(-1).line, `GET /edge/v1/orders?shift_id=${ID}`);
  const before = forwarded.length;
  assert.equal(
    (await call(desk('pos-desktop-0.5.0'), '/edge/v1/pos/config?client_version=forged')).status,
    403,
    'the renderer cannot choose the version',
  );
  assert.equal(forwarded.length, before);
  for (const [method, path] of [
    ['GET', '/edge/v1/pos/config?client_version='],
    ['GET', '/edge/v1/pos/config?client_version=pos+desktop'],
    ['GET', '/edge/v1/pos/config?client_version=pos%2Bdesktop'],
    ['GET', `/edge/v1/pos/config?client_version=${'x'.repeat(65)}`],
    ['GET', '/edge/v1/pos/config?client_version=a&client_version=b'],
    ['GET', '/edge/v1/pos/config?client_version=a&shift_id=' + ID],
    ['GET', '/edge/v1/pos/config?shift_id=' + ID],
    ['GET', '/edge/v1/pos/config?version=a'],
    ['POST', '/edge/v1/pos/config?client_version=a'],
    ['GET', '/edge/v1/orders?client_version=a'],
    ['GET', '/edge/v1/session?client_version=a'],
  ])
    assert.equal(allowedPosRoute(method, path), false, `${method} ${path}`);
  assert.equal(
    allowedPosRoute('GET', `/edge/v1/pos/config?client_version=${'x'.repeat(64)}`),
    true,
  );
});

const KDS_ROUTES = new Set([
  'GET /edge/v1/fulfillment/layout',
  'GET /edge/v1/fulfillment/kds/breading',
  'GET /edge/v1/fulfillment/kds/breading?limit=50',
  'GET /edge/v1/fulfillment/incidents?scope=open',
  'GET /edge/v1/fulfillment/incidents?scope=today',
  'POST /edge/v1/fulfillment/incidents',
  `POST /edge/v1/fulfillment/orders/${ID}/restore-review`,
]);
const kitchenCorpus = [
  ...KDS_ROUTES,
  ...['POST', 'GET'].flatMap((method) =>
    [
      '/edge/v1/staff/login',
      '/edge/v1/staff/logout',
      '/edge/v1/staff/password-reset',
      '/edge/v1/terminals/pair',
      '/edge/v1/session',
      '/edge/v1/terminals/session',
      '/edge/v1/fulfillment/config',
      '/edge/v1/fulfillment/stations',
      `/edge/v1/fulfillment/kitchen?stationId=${ID}&afterOrderId=${ID}&limit=100`,
      '/edge/v1/fulfillment/kitchen?limit=101',
      '/edge/v1/fulfillment/display?afterNumber=12&limit=10',
      `/edge/v1/fulfillment/orders/${ID}?stationId=${ID}`,
      `/edge/v1/fulfillment/orders/${ID}/actions`,
      `/edge/v1/fulfillment/orders/${ID}/restore-review`,
      '/edge/v1/fulfillment/layout',
      '/edge/v1/fulfillment/layout?x=1',
      '/edge/v1/fulfillment/kds/breading?limit=101',
      '/edge/v1/fulfillment/kds/breading?limit=1&limit=2',
      '/edge/v1/fulfillment/incidents',
      '/edge/v1/fulfillment/incidents?scope=all',
      '/edge/v1/fulfillment/incidents?scope=open&scope=today',
      '/edge/v1/fulfillment/incidents?scope=open&limit=5',
      '/edge/v1/pos/config',
      '/edge/v1/pos/sales',
      '/edge/v1/staff/approvals',
      '/edge/v1/orders',
      `/edge/v1/media/${SHA}.webp`,
      '/health/ready',
    ].map((path) => `${method} ${path}`),
  ),
];

test('kitchen profile is the kitchen app allowlist plus exactly the KDS routes of CR kds-5', () => {
  for (const route of KDS_ROUTES) {
    const [method, path] = route.split(' ');
    assert.equal(allowedKitchenRoute(method, path), true, route);
    assert.equal(allowedDisplayRoute(method, path), false, route);
    assert.equal(allowedPosRoute(method, path), false, route);
  }
  // Before the KDS lane merges, the kitchen app lacks the CR routes; after it, it has them.
  for (const route of new Set(kitchenCorpus)) {
    const [method, path] = route.split(' ');
    assert.equal(
      allowedKitchenRoute(method, path),
      kitchenAppAllowed(method, path) || KDS_ROUTES.has(route),
      route,
    );
  }
  assert.equal(allowedKitchenRoute('POST', '/edge/v1/fulfillment/incidents?x=1'), false);
  assert.equal(allowedKitchenRoute('GET', '/edge/v1/fulfillment/incidents?scope=open'), true);
});

test('display profile: the board reaches pairing, its session and the board only, never /kitchen', () => {
  const allowed = [
    ['POST', '/edge/v1/terminals/pair'],
    ['GET', '/edge/v1/terminals/session'],
    ['GET', '/edge/v1/fulfillment/config'],
    ['GET', '/edge/v1/fulfillment/display'],
    ['GET', '/edge/v1/fulfillment/display?afterNumber=12&limit=10'],
  ];
  for (const [method, path] of allowed) {
    assert.equal(allowedDisplayRoute(method, path), true, path);
    assert.equal(kitchenAppAllowed(method, path), true, 'the board uses kitchen app routes only');
  }
  for (const route of kitchenCorpus) {
    const [method, path] = route.split(' ');
    if (!allowed.some(([m, p]) => m === method && p === path))
      assert.equal(allowedDisplayRoute(method, path), false, route);
  }
  for (const path of [
    `/edge/v1/fulfillment/kitchen?stationId=${ID}`,
    '/edge/v1/fulfillment/kitchen',
    '/edge/v1/fulfillment/display?limit=101',
    '/edge/v1/fulfillment/display?stationId=' + ID,
    '/edge/v1/session',
  ])
    assert.equal(allowedDisplayRoute('GET', path), false, path);
  for (const path of ['/edge/v1/staff/login', '/edge/v1/staff/logout', '/edge/v1/staff/pin'])
    assert.equal(allowedDisplayRoute('POST', path), false, path);
  assert.deepEqual(PROFILES.display.headers, ['x-terminal-id', 'x-terminal-key']);
  assert.deepEqual(PROFILES.pos.headers, [
    'authorization',
    'x-staff-session-id',
    'idempotency-key',
  ]);
});

test('gateway config: old clientAddresses stay the kitchen profile; clients[] up to 32 with one profile each', () => {
  const bindAddress = '10.20.0.1';
  const legacy = clientProfiles({ bindAddress, clientAddresses: ['10.20.0.11', '10.20.0.12'] });
  assert.equal(legacy.format, 'clientAddresses');
  assert.equal(legacy.maxConnections, 40, 'the old format keeps the old connection limit');
  assert.deepEqual(
    [...legacy.profiles],
    [
      [bindAddress, 'kitchen'],
      ['10.20.0.11', 'kitchen'],
      ['10.20.0.12', 'kitchen'],
    ],
  );
  const clients = Array.from({ length: MAX_CLIENTS }, (_, i) => ({
    address: `10.20.1.${i + 1}`,
    profile: PROFILE_NAMES[i % 3],
    ...(i === 0 ? { label: 'Касса 1' } : {}),
  }));
  const current = clientProfiles({ bindAddress, clients });
  assert.equal(current.format, 'clients');
  assert.equal(current.maxConnections, 64);
  assert.equal(current.profiles.get(bindAddress), 'kitchen', 'the server keeps its own check');
  assert.equal(current.profiles.get('10.20.1.3'), 'pos');
  assert.equal(clientProfiles({ bindAddress, clients, maxConnections: 128 }).maxConnections, 128);
  for (const bad of [
    {},
    { clientAddresses: [] },
    { clientAddresses: Array.from({ length: 21 }, (_, i) => `10.20.2.${i + 1}`) },
    { clientAddresses: ['10.20.0.11', '10.20.0.11'] },
    { clientAddresses: ['8.8.8.8'] },
    { clientAddresses: ['10.20.0.11'], maxConnections: 64 },
    { clientAddresses: ['10.20.0.11'], clients },
    { clients: [] },
    { clients: [...clients, { address: '10.20.3.1', profile: 'pos' }] },
    { clients: [{ address: '10.20.0.11', profile: 'owner' }] },
    { clients: [{ address: '10.20.0.11', profile: 'Kitchen' }] },
    { clients: [{ address: '127.0.0.1', profile: 'kitchen' }] },
    { clients: [{ address: '10.020.0.11', profile: 'kitchen' }] },
    { clients: [{ address: bindAddress, profile: 'pos' }] },
    {
      clients: [
        { address: '10.20.0.11', profile: 'kitchen' },
        { address: '10.20.0.11', profile: 'display' },
      ],
    },
    { clients: [{ address: '10.20.0.11', profile: 'kitchen', extra: true }] },
    { clients: [{ address: '10.20.0.11', profile: 'kitchen', label: '' }] },
    { clients: [{ address: '10.20.0.11', profile: 'kitchen', label: 'a\nb' }] },
    { clients: [{ address: '10.20.0.11', profile: 'kitchen', label: 'x'.repeat(61) }] },
    { clients: [{ address: '10.20.0.11', profile: 'kitchen' }], maxConnections: 8 },
    { clients: [{ address: '10.20.0.11', profile: 'kitchen' }], maxConnections: 64.5 },
  ])
    assert.throws(() => clientProfiles({ bindAddress, ...bad }), /INVALID_LAN_GATEWAY_CONFIG/);
  assert.throws(
    () => clientProfiles({ bindAddress: '127.0.0.1', clientAddresses: ['10.20.0.11'] }),
    /INVALID_LAN_GATEWAY_CONFIG/,
  );
});

/** Synthetic TLS material for a gateway at `ip`; the listener itself is on loopback. */
async function gatewayPki(directory, ip) {
  const passphrase = 'synthetic-profile-pfx-password-only-1234';
  await writeFile(
    join(directory, 'openssl.cnf'),
    `[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=Synthetic LAN profiles\n[ext]\nsubjectAltName=IP:${ip}\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n`,
  );
  await writeFile(join(directory, 'pass.txt'), passphrase, { mode: 0o600 });
  for (const args of [
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config']
      .concat([join(directory, 'openssl.cnf'), '-keyout', join(directory, 'key.pem')])
      .concat(['-out', join(directory, 'cert.pem')]),
    ['pkcs12', '-export', '-keypbe', 'AES-256-CBC', '-certpbe', 'AES-256-CBC', '-macalg']
      .concat(['sha256', '-inkey', join(directory, 'key.pem'), '-in'])
      .concat([join(directory, 'cert.pem'), '-out', join(directory, 'server.pfx'), '-passout'])
      .concat([`file:${join(directory, 'pass.txt')}`]),
  ])
    assert.equal(spawnSync('openssl', args, { stdio: 'pipe' }).status, 0, 'openssl fixture');
  return {
    passphrase,
    cert: await readFile(join(directory, 'cert.pem'), 'utf8'),
    pfx: await readFile(join(directory, 'server.pfx')),
  };
}
async function freePort() {
  const reserve = createServer();
  await new Promise((resolve) => reserve.listen(0, '127.0.0.1', resolve));
  const { port } = reserve.address();
  await new Promise((resolve) => reserve.close(resolve));
  return port;
}
/**
 * The gateway on loopback, with the client IPv4 of each TLS connection set by the test: this
 * container has no private interface, and the profile depends on that address only.
 */
async function profiledGateway(settings) {
  const port = await freePort();
  const gateway = createKitchenLanGateway({ ...settings, port });
  const state = { from: null };
  gateway.on('secureConnection', (socket) =>
    Object.defineProperty(socket, 'remoteAddress', { value: state.from, configurable: true }),
  );
  await new Promise((resolve) => gateway.listen(port, '127.0.0.1', resolve));
  return { gateway, port, state };
}
function lanCall({ port, host, cert }, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host,
        port,
        path,
        method,
        headers: { Host: `${host}:${port}`, ...headers },
        createConnection: () =>
          connectTls({
            host,
            ca: cert,
            rejectUnauthorized: true,
            minVersion: 'TLSv1.2',
            socket: connectTcp(port, '127.0.0.1'),
          }),
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('one gateway port, three profiles by client IPv4 over real pinned TLS: the board cannot reach /kitchen, the cash desk gets its routes and photos', async () => {
  const BIND = '10.20.0.1',
    KITCHEN = '10.20.0.11',
    BOARD = '10.20.0.12',
    DESK = '10.20.0.21';
  const directory = await mkdtemp(join(tmpdir(), 'pickchick-lan-profiles-'));
  const webp = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.from([20, 0, 0, 0]),
    Buffer.from('WEBPVP8 synthetic-photo-only'),
  ]);
  const photo = createHash('sha256').update(webp).digest('hex');
  const big = JSON.stringify({ items: 'x'.repeat(3500000) });
  const received = [];
  const edge = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({
      method: req.method,
      path: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    const json = (status, text, extra = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extra });
      res.end(text);
    };
    if (req.url === `/edge/v1/media/${photo}.webp`) {
      res.writeHead(200, { 'Content-Type': 'image/webp', 'Content-Length': webp.length });
      res.end(webp);
    } else if (req.url === `/edge/v1/media/${SHA}.webp`) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>');
    } else if (req.url.split('?')[0] === '/edge/v1/pos/config')
      json(200, '{"mode":"pos_sale",  "server_time":"2026-11-19T03:00:00Z"}');
    else if (req.url === '/edge/v1/menu' || req.url === '/edge/v1/fulfillment/stations')
      json(200, big);
    else if (req.url === '/health/ready') json(200, '{"ready":true}');
    else if (req.url === '/edge/v1/staff/logout') {
      res.writeHead(204);
      res.end();
    } else if (req.method === 'POST') json(201, JSON.stringify({ path: req.url }));
    else json(200, JSON.stringify({ path: req.url }));
  });
  await new Promise((resolve) => edge.listen(0, '127.0.0.1', resolve));
  const servers = [];
  try {
    const pki = await gatewayPki(directory, BIND);
    const settings = {
      bindAddress: BIND,
      edgePort: edge.address().port,
      pfx: pki.pfx,
      passphrase: pki.passphrase,
      timeoutMs: 2000,
    };
    const lan = await profiledGateway({
      ...settings,
      clients: [
        { address: KITCHEN, profile: 'kitchen', label: 'Сборка зал' },
        { address: BOARD, profile: 'display', label: 'Табло' },
        { address: DESK, profile: 'pos', label: 'Касса 1' },
      ],
    });
    servers.push(lan.gateway);
    assert.equal(lan.gateway.maxConnections, 64);
    const target = { port: lan.port, host: BIND, cert: pki.cert };
    const call = async (from, path, options) => {
      lan.state.from = from;
      return lanCall(target, path, options);
    };
    const json = { 'Content-Type': 'application/json' };

    // Unknown address: refused before any route, even the health probe.
    assert.equal((await call('10.20.0.99', '/healthz')).status, 403);
    for (const from of [BIND, KITCHEN, BOARD, DESK])
      assert.equal((await call(from, '/healthz')).status, 200, from);
    assert.equal(received.length, 0);

    // The board: its own routes, terminal headers only; never kitchen queues, staff or POS.
    let count = received.length;
    for (const path of [
      `/edge/v1/fulfillment/kitchen?stationId=${ID}`,
      '/edge/v1/fulfillment/stations',
      `/edge/v1/fulfillment/orders/${ID}`,
      '/edge/v1/session',
      '/edge/v1/pos/config',
    ])
      assert.equal((await call(BOARD, path)).status, 404, path);
    assert.equal(
      (await call(BOARD, '/edge/v1/staff/login', { method: 'POST', headers: json, body: '{}' }))
        .status,
      404,
    );
    assert.equal(received.length, count, 'nothing of another profile reaches the edge');
    const board = await call(BOARD, '/edge/v1/fulfillment/display?limit=10', {
      headers: {
        'X-Terminal-Id': ID,
        'X-Terminal-Key': 'synthetic-terminal-key',
        Authorization: 'Bearer synthetic-fixture',
      },
    });
    assert.equal(board.status, 200);
    assert.equal(received.at(-1).headers['x-terminal-key'], 'synthetic-terminal-key');
    assert.equal(received.at(-1).headers.authorization, undefined);

    // Kitchen: today's routes plus KDS; a bodyless logout as before; no POS route.
    assert.equal((await call(KITCHEN, '/edge/v1/fulfillment/layout')).status, 200);
    assert.equal(
      (
        await call(KITCHEN, '/edge/v1/fulfillment/incidents', {
          method: 'POST',
          headers: { ...json, 'Idempotency-Key': ID },
          body: '{"provider":"glovo"}',
        })
      ).status,
      201,
    );
    assert.equal(received.at(-1).headers['idempotency-key'], ID);
    assert.equal(
      (await call(KITCHEN, '/edge/v1/staff/logout', { method: 'POST' })).status,
      204,
      'bodyless kitchen logout',
    );
    count = received.length;
    assert.equal((await call(KITCHEN, '/edge/v1/pos/config')).status, 404);
    assert.equal((await call(KITCHEN, `/edge/v1/media/${photo}.webp`)).status, 404);
    assert.equal(
      (
        await call(KITCHEN, '/edge/v1/fulfillment/incidents', {
          method: 'POST',
          headers: json,
          body: JSON.stringify({ description: 'x'.repeat(20000) }),
        })
      ).status,
      413,
      'kitchen bodies stay within 16 KiB',
    );
    assert.equal(received.length, count);
    assert.equal(
      (await call(KITCHEN, '/edge/v1/fulfillment/stations')).status,
      502,
      'kitchen answers stay within 3 MiB',
    );
    // The server's own address keeps the kitchen profile (the installer's check).
    assert.equal((await call(BIND, '/edge/v1/session')).status, 200);

    // The cash desk: raw HTTPS first - no kitchen route, no terminal headers.
    count = received.length;
    for (const path of ['/edge/v1/fulfillment/stations', '/edge/v1/fulfillment/display'])
      assert.equal((await call(DESK, path)).status, 404, path);
    assert.equal(received.length, count);
    await call(DESK, '/edge/v1/session', {
      headers: { 'X-Terminal-Key': 'not-for-the-desk', 'X-Staff-Session-Id': ID },
    });
    assert.equal(received.at(-1).headers['x-terminal-key'], undefined);
    assert.equal(received.at(-1).headers['x-staff-session-id'], ID);

    // ... then the real pos-desktop transport over the same pinned TLS (contract CL-2).
    const assetDir = join(directory, 'renderer');
    await mkdir(join(assetDir, 'v2/assets'), { recursive: true });
    await writeFile(join(assetDir, 'v2/assets/logo.png'), Buffer.from('synthetic-logo'));
    const desk = createProtocolHandler({
      assetDir: pathToFileURL(assetDir + '/'),
      config: {
        edgeHost: BIND,
        edgePort: lan.port,
        edgeCertificatePem: pki.cert,
        terminalId: ID,
      },
      fetchImpl: async () => {
        throw new Error('a remote desk never uses plain HTTP');
      },
      dial: () => {
        lan.state.from = DESK;
        return connectTcp(lan.port, '127.0.0.1');
      },
      clientVersion: desktopClientVersion('0.5.0'),
      timeoutMs: 5000,
    });
    const deskCall = (path, init) => desk(new globalThis.Request(new URL(path, APP_URL), init));
    let response = await deskCall('/edge/v1/pos/config');
    assert.equal(response.status, 200);
    assert.equal(
      await response.text(),
      '{"mode":"pos_sale",  "server_time":"2026-11-19T03:00:00Z"}',
      'the desk gets the edge bytes unchanged',
    );
    assert.equal(
      received.at(-1).path,
      '/edge/v1/pos/config?client_version=pos-desktop-0.5.0',
      'the desk reports its build through the gateway (CR pos-2 section 1.1)',
    );
    const sale = JSON.stringify({ quote_id: ID, lines: 'x'.repeat(20000) });
    response = await deskCall('/edge/v1/pos/sales', {
      method: 'POST',
      body: sale,
      headers: {
        ...json,
        Authorization: 'Bearer synthetic-fixture',
        'X-Staff-Session-Id': ID,
        'Idempotency-Key': ID,
      },
    });
    assert.equal(response.status, 201, 'a 20 KB sale body fits the 64 000 byte desk limit');
    assert.equal(received.at(-1).body, sale);
    assert.equal(received.at(-1).headers['idempotency-key'], ID);
    assert.equal(received.at(-1).headers.authorization, 'Bearer synthetic-fixture');
    response = await deskCall(`/edge/v1/orders?shift_id=${ID}`);
    assert.deepEqual(await response.json(), { path: `/edge/v1/orders?shift_id=${ID}` });
    response = await deskCall('/health/ready');
    assert.deepEqual(await response.json(), { ready: true });
    response = await deskCall('/edge/v1/menu');
    assert.equal(response.status, 200, 'a 3.5 MB menu fits the 4 MB desk limit');
    assert.equal((await response.text()).length, big.length);
    // The renderer's logout is a bare POST; the desk and the profile pass it bodyless, so the
    // edge session really ends (before, the desk refused it with 415).
    response = await deskCall('/edge/v1/staff/logout', {
      method: 'POST',
      headers: { Authorization: 'Bearer synthetic-fixture', 'X-Staff-Session-Id': ID },
    });
    assert.equal(response.status, 204);
    assert.equal(await response.text(), '');
    assert.equal(received.at(-1).method, 'POST');
    assert.equal(received.at(-1).path, '/edge/v1/staff/logout');
    assert.equal(received.at(-1).body, '');
    assert.equal(received.at(-1).headers['content-type'], undefined);
    assert.equal(received.at(-1).headers['x-staff-session-id'], ID);
    assert.equal(received.at(-1).headers.authorization, 'Bearer synthetic-fixture');
    count = received.length;
    assert.equal(
      (await call(DESK, '/edge/v1/staff/logout', { method: 'POST', headers: json, body: '{}' }))
        .status,
      400,
      'a body on the bodyless logout is refused by the pos profile',
    );
    assert.equal(received.length, count);
    response = await deskCall(`/assets/menu/${photo}.webp`);
    assert.equal(response.headers.get('content-type'), 'image/webp');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), webp);
    response = await deskCall(`/assets/menu/${SHA}.webp`);
    assert.equal(response.headers.get('content-type'), 'image/png', 'not a WebP: the logo');

    // The old config on the new code: every address is a kitchen client, nothing else.
    const legacy = await profiledGateway({ ...settings, clientAddresses: [KITCHEN] });
    servers.push(legacy.gateway);
    assert.equal(legacy.gateway.maxConnections, 40);
    const old = { port: legacy.port, host: BIND, cert: pki.cert };
    legacy.state.from = DESK;
    assert.equal((await lanCall(old, '/edge/v1/pos/config')).status, 403);
    legacy.state.from = KITCHEN;
    assert.equal((await lanCall(old, '/edge/v1/fulfillment/layout')).status, 200);
    assert.equal((await lanCall(old, '/edge/v1/pos/config')).status, 404);
  } finally {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    edge.closeAllConnections();
    await new Promise((resolve) => edge.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

// ---- 17.11.2026: the router gives the kitchen (and the server) new addresses -----------------
// The kitchen monoblock got another DHCP address and the server, which knew it by IP, refused it.
// A monoblock with a key is known by the key; with anyAddress the gateway follows the server's
// own address; the kitchen finds a server that moved by its pinned certificate.

const keySha = (n) => createHash('sha256').update(`synthetic-lan-key-${n}`).digest('hex');

test('gateway config: clients by key SHA-256, anyAddress only with clients[], never the old server address', () => {
  const bindAddress = '10.20.0.1';
  const access = clientProfiles({
    bindAddress,
    anyAddress: true,
    clients: [
      { keySha256: keySha(1), profile: 'kitchen', label: 'Кухня' },
      { keySha256: keySha(2), profile: 'display' },
      { address: '10.20.0.21', profile: 'pos' },
    ],
  });
  assert.equal(access.anyAddress, true);
  assert.deepEqual(
    [...access.keys],
    [
      [keySha(1), 'kitchen'],
      [keySha(2), 'display'],
    ],
  );
  assert.deepEqual(
    [...access.profiles],
    [['10.20.0.21', 'pos']],
    'with anyAddress the old server address is nobody: after a DHCP change it may be a phone',
  );
  const keyed = clientProfiles({
    bindAddress,
    clients: [{ keySha256: keySha(1), profile: 'pos' }],
  });
  assert.equal(keyed.anyAddress, false);
  assert.equal(keyed.profiles.get(bindAddress), 'kitchen', 'bound to one address as before');
  assert.equal(keyed.keys.get(keySha(1)), 'pos');
  assert.equal(clientProfiles({ bindAddress, clientAddresses: ['10.20.0.11'] }).keys.size, 0);
  const one = [{ keySha256: keySha(1), profile: 'kitchen' }];
  for (const bad of [
    { anyAddress: false, clients: one },
    { anyAddress: 'true', clients: one },
    { anyAddress: true, clientAddresses: ['10.20.0.11'] },
    { clients: [{ keySha256: keySha(1).toUpperCase(), profile: 'kitchen' }] },
    { clients: [{ keySha256: keySha(1).slice(1), profile: 'kitchen' }] },
    { clients: [{ keySha256: 1, profile: 'kitchen' }] },
    { clients: [{ keySha256: keySha(1), address: '10.20.0.11', profile: 'kitchen' }] },
    { clients: [{ profile: 'kitchen' }] },
    { clients: [...one, { keySha256: keySha(1), profile: 'display' }] },
    { clients: [{ keySha256: keySha(1), profile: 'owner' }] },
    { clients: [{ keySha256: keySha(1), profile: 'kitchen', label: '' }] },
    { anyAddress: true, clients: [{ address: bindAddress, profile: 'pos' }] },
  ])
    assert.throws(() => clientProfiles({ bindAddress, ...bad }), /INVALID_LAN_GATEWAY_CONFIG/);
});

test('the kitchen looks for a moved server in its own subnets only, nearest to the last address first', () => {
  const wlan = (address, cidr) => ({ address, cidr, family: 'IPv4', internal: false });
  const subnet23 = lanCandidates('10.30.0.66', { wlan: [wlan('10.30.1.67', '10.30.1.67/23')] });
  assert.equal(subnet23.length, 510 - 2, 'every host of the /23 but this monoblock and the last');
  assert.deepEqual(subnet23.slice(0, 4), ['10.30.0.65', '10.30.0.67', '10.30.0.64', '10.30.0.68']);
  assert.ok(!subnet23.includes('10.30.1.67') && !subnet23.includes('10.30.0.66'));
  assert.ok(!subnet23.includes('10.30.0.0') && !subnet23.includes('10.30.1.255'));
  const wide = lanCandidates('10.40.9.9', {
    eth: [wlan('10.40.200.7', '10.40.200.7/16')],
    lo: [{ address: '127.0.0.1', cidr: '127.0.0.1/8', family: 'IPv4', internal: true }],
    pub: [wlan('192.0.2.2', '192.0.2.2/24')],
    v6: [{ address: 'fe80::1', cidr: 'fe80::1/64', family: 'IPv6', internal: false }],
  });
  assert.equal(wide.length, 1022 - 1, 'a large subnet: only the /22 around this monoblock');
  assert.ok(wide.every((address) => /^10\.40\.(200|201|202|203)\./.test(address)));
  assert.equal(
    lanCandidates('10.30.0.66', { wlan: [wlan('10.30.1.67', '10.30.1.67/23')] }, 3).length,
    3,
  );
  assert.deepEqual(lanCandidates('10.30.0.66', {}), []);
});

test('kitchen key over pinned TLS: any address of the subnet, the moved server found again, an impostor never sees a request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pickchick-lan-moving-'));
  const received = [];
  const edge = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    received.push({ path: req.url, headers: req.headers });
    const unauthorized = req.url === '/edge/v1/session';
    res.writeHead(unauthorized ? 401 : 200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(unauthorized ? { code: 'UNAUTHORIZED' } : { path: req.url }));
  });
  await new Promise((resolve) => edge.listen(0, '127.0.0.1', resolve));
  const servers = [edge];
  const sockets = [];
  try {
    const pki = await gatewayPki(directory, '10.30.0.66');
    await mkdir(join(directory, 'impostor'));
    const other = await gatewayPki(join(directory, 'impostor'), '10.30.0.66');
    const kitchenKey = randomBytes(32).toString('base64url');
    const boardKey = randomBytes(32).toString('base64url');
    assert.equal(
      KITCHEN_LAN_KEY_HEADER,
      LAN_KEY_HEADER,
      'the app sends the header the server reads',
    );
    const port = await freePort();
    const settings = {
      bindAddress: '10.30.0.66',
      anyAddress: true,
      port,
      edgePort: edge.address().port,
      pfx: pki.pfx,
      passphrase: pki.passphrase,
      timeoutMs: 2000,
      clients: [
        { keySha256: lanKeySha256(kitchenKey), profile: 'kitchen', label: 'Кухня' },
        { keySha256: lanKeySha256(boardKey), profile: 'display' },
        { address: '10.30.0.21', profile: 'pos' },
      ],
    };
    // The addresses the router hands out: the server's own LAN address and the caller's.
    const net = { server: '10.30.0.66', client: '10.30.1.67' };
    const gateway = createKitchenLanGateway(settings);
    gateway.on('secureConnection', (socket) => {
      Object.defineProperty(socket, 'localAddress', { value: net.server, configurable: true });
      Object.defineProperty(socket, 'remoteAddress', { value: net.client, configurable: true });
    });
    await new Promise((resolve) => gateway.listen(port, '127.0.0.1', resolve));
    servers.push(gateway);
    const lan = { port, host: '10.30.0.66', cert: pki.cert };
    const key = (value) => ({ headers: { [LAN_KEY_HEADER]: value } });

    // ---- The gateway: the key decides the profile, wherever the client is. ----
    let answer = await lanCall(lan, '/edge/v1/fulfillment/config', key(kitchenKey));
    assert.equal(answer.status, 200);
    assert.equal(
      received.at(-1).headers[LAN_KEY_HEADER],
      undefined,
      'the key never reaches the edge',
    );
    net.client = '10.30.0.234';
    assert.equal((await lanCall(lan, '/edge/v1/session', key(kitchenKey))).status, 401);
    assert.equal(
      (await lanCall(lan, '/edge/v1/session', key(boardKey))).status,
      404,
      'the board key',
    );
    assert.equal((await lanCall(lan, '/edge/v1/fulfillment/display', key(boardKey))).status, 200);
    const before = received.length;
    for (const [extra, why] of [
      [{}, 'no key from an unlisted address'],
      [key(randomBytes(32).toString('base64url')), 'an unknown key'],
      [key(kitchenKey.slice(1)), 'a malformed key'],
      [{ headers: { [LAN_KEY_HEADER]: kitchenKey, Host: '10.30.0.99:' + port } }, 'another Host'],
      [{ headers: { [LAN_KEY_HEADER]: kitchenKey, Origin: 'https://evil.invalid' } }, 'a browser'],
    ])
      assert.equal((await lanCall(lan, '/edge/v1/fulfillment/config', extra)).status, 403, why);
    net.client = '10.30.0.21';
    assert.equal(
      (
        await lanCall(
          lan,
          '/edge/v1/fulfillment/config',
          key(randomBytes(32).toString('base64url')),
        )
      ).status,
      403,
      'an unknown key is refused even from a listed address',
    );
    assert.equal((await lanCall(lan, '/edge/v1/fulfillment/stations')).status, 404, 'pos by IP');
    net.client = net.server;
    assert.equal((await lanCall(lan, '/healthz')).status, 200, 'the server itself, no key');
    // An unknown key only makes the gateway read the list of desks paired by code (02.12.2026).
    assert.deepEqual(
      received.slice(before).map((r) => r.path),
      ['/edge/v1/terminals/pos/lan-keys'],
      'nothing refused reached the edge; one read of the paired desks for the unknown keys',
    );
    net.client = '10.30.1.67';

    // ---- The kitchen app: pinned by SHA-256, finds the server after it moves. ----
    const closed = await freePort();
    const impostorSeen = [];
    const impostor = createHttpsServer(
      { pfx: other.pfx, passphrase: other.passphrase },
      (req, res) => {
        impostorSeen.push(req.headers);
        res.end('{}');
      },
    );
    await new Promise((resolve) => impostor.listen(0, '127.0.0.1', resolve));
    servers.push(impostor);
    const routes = new Map([['10.30.0.66', port]]);
    const dialed = [];
    const lanSearch = {
      interfaces: () => ({
        wlan: [{ address: '10.30.1.67', cidr: '10.30.1.67/23', family: 'IPv4', internal: false }],
      }),
      route: (host) => {
        dialed.push(host);
        return { host: '127.0.0.1', port: routes.get(host) ?? closed };
      },
      connectTimeoutMs: 1500,
      probeTimeoutMs: 1000,
      concurrency: 16,
      retryAfterMs: 60000,
    };
    const kitchenWith = async (lanKey) => {
      const kitchen = createKitchenServer({
        edgeHost: '10.30.0.66',
        edgePort: port,
        edgeCertificatePem: pki.cert,
        lanKey,
        lanSearch,
        timeoutMs: 8000,
      });
      await new Promise((resolve) => kitchen.listen(0, '127.0.0.1', resolve));
      servers.push(kitchen);
      return (path) => fetch(`http://127.0.0.1:${kitchen.address().port}${path}`);
    };
    const call = await kitchenWith(kitchenKey);
    answer = await call('/edge/v1/fulfillment/config');
    assert.equal(answer.status, 200);
    assert.deepEqual(await answer.json(), { path: '/edge/v1/fulfillment/config' });
    assert.deepEqual(dialed, ['10.30.0.66']);
    assert.equal(received.at(-1).headers[LAN_KEY_HEADER], undefined);
    assert.equal(
      (
        await (
          await kitchenWith(randomBytes(32).toString('base64url'))
        )('/edge/v1/fulfillment/config')
      ).status,
      403,
      'a kitchen whose key the server does not know',
    );

    // The router gives the server another address; a stranger now has its old one, and another
    // TLS server answers nearer the old address than the server does.
    net.server = '10.30.0.70';
    routes.clear();
    routes.set('10.30.0.67', impostor.address().port);
    routes.set('10.30.0.70', port);
    dialed.length = 0;
    answer = await call('/edge/v1/fulfillment/config');
    assert.equal(answer.status, 200, 'found at its new address');
    assert.equal(dialed[0], '10.30.0.66');
    assert.ok(dialed.includes('10.30.0.67') && dialed.at(-1) === '10.30.0.70');
    assert.deepEqual(impostorSeen, [], 'the impostor got no request and no key');
    dialed.length = 0;
    assert.equal((await call('/edge/v1/fulfillment/config')).status, 200);
    assert.deepEqual(dialed, ['10.30.0.70'], 'the found address is used from then on');

    // The server is off: one search, then no second search until retryAfterMs.
    routes.clear();
    dialed.length = 0;
    assert.equal((await call('/edge/v1/fulfillment/config')).status, 504);
    assert.ok(dialed.length > 500, 'the whole subnet was searched once');
    dialed.length = 0;
    assert.equal((await call('/edge/v1/fulfillment/config')).status, 504);
    assert.deepEqual(dialed, ['10.30.0.70'], 'no new search right after a failed one');

    // One address cannot take every connection of a gateway open to the whole subnet.
    for (let i = 0; i < MAX_CONNECTIONS_PER_ADDRESS + 1; i++) {
      const socket = connectTcp(port, '127.0.0.1');
      sockets.push(socket);
      await once(socket, 'connect');
    }
    const last = sockets.at(-1);
    if (!last.destroyed) await once(last, 'close');
    assert.ok(
      sockets.slice(0, -1).every((socket) => !socket.destroyed),
      'the first 24 stay open',
    );
  } finally {
    for (const socket of sockets) socket.destroy();
    for (const server of servers) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test('kitchen config: lanKey makes the certificate pinned by SHA-256 instead of by the IP it names', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pickchick-lan-upstream-'));
  try {
    const pki = await gatewayPki(directory, '10.30.0.66');
    const lanKey = randomBytes(32).toString('base64url');
    const moved = { edgeHost: '10.30.0.70', edgeCertificatePem: pki.cert };
    assert.throws(() => validateUpstream(moved), /INVALID_KITCHEN_CONFIG/, 'IP SAN without a key');
    assert.deepEqual(validateUpstream({ ...moved, lanKey }), {
      edgeHost: '10.30.0.70',
      edgeCertificatePem: pki.cert.trim() + '\n',
      lanKey,
    });
    assert.equal(validateUpstream({ ...moved, edgeHost: '10.30.0.66' }).lanKey, undefined);
    for (const bad of [
      lanKey.slice(1),
      lanKey + 'A',
      lanKey.slice(1) + '=',
      lanKey.slice(1) + '+',
      1,
      null,
    ])
      assert.throws(() => validateUpstream({ ...moved, lanKey: bad }), /INVALID_KITCHEN_CONFIG/);
    assert.throws(() => validateUpstream({ lanKey }), /INVALID_KITCHEN_CONFIG/);
    assert.throws(
      () => validateUpstream({ ...moved, edgeHost: '8.8.8.8', lanKey }),
      /INVALID_KITCHEN_CONFIG/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('kitchen-lan-check --loopback: a gateway on every address passes the pinned check over 127.0.0.1', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pickchick-lan-loopback-'));
  const edge = createServer((req, res) => {
    const status = req.url === '/edge/v1/session' ? 401 : 404;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: status === 401 ? 'UNAUTHORIZED' : 'NOT_FOUND' }));
  });
  await new Promise((resolve) => edge.listen(0, '127.0.0.1', resolve));
  const port = await freePort();
  let gateway;
  try {
    // The certificate names an address this machine does not have, as after a DHCP change.
    const pki = await gatewayPki(directory, '10.30.0.66');
    gateway = createKitchenLanGateway({
      bindAddress: '10.30.0.66',
      anyAddress: true,
      port,
      edgePort: edge.address().port,
      pfx: pki.pfx,
      passphrase: pki.passphrase,
      clients: [{ keySha256: keySha(1), profile: 'kitchen' }],
    });
    await new Promise((resolve) => gateway.listen(port, '127.0.0.1', resolve));
    const config = join(directory, 'public.json');
    await writeFile(
      config,
      JSON.stringify({ edgeHost: '10.30.0.66', edgePort: port, edgeCertificatePem: pki.cert }),
    );
    const check = fileURLToPath(windowsFile('kitchen-lan-check.mjs'));
    // Asynchronous: the gateway and the edge answer from this process while the check runs.
    const run = (...extra) =>
      promisify(execFile)(process.execPath, [check, config, ...extra], { timeout: 20000 }).then(
        ({ stdout }) => ({ status: 0, stdout }),
        (error) => ({ status: error.code, stdout: error.stdout, stderr: error.stderr }),
      );
    let result = await run('--loopback');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      health: true,
      passwordRequired: true,
      ownerRouteBlocked: true,
      certificatePinRequired: true,
    });
    await mkdir(join(directory, 'other'));
    const other = await gatewayPki(join(directory, 'other'), '10.30.0.66');
    await writeFile(
      config,
      JSON.stringify({ edgeHost: '10.30.0.66', edgePort: port, edgeCertificatePem: other.cert }),
    );
    result = await run('--loopback');
    assert.equal(result.status, 1, 'another certificate fails the pin');
    assert.equal((await run('--loopback', 'extra')).status, 1);
    assert.equal((await run('--other')).status, 1);
  } finally {
    if (gateway) {
      gateway.closeAllConnections();
      await new Promise((resolve) => gateway.close(resolve));
    }
    edge.closeAllConnections();
    await new Promise((resolve) => edge.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('the service validates a config and its PFX without listening (--check), and rejects unknown keys', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pickchick-lan-check-'));
  const gateway = fileURLToPath(
    new URL('../../infra/windows/kitchen-lan-gateway.mjs', import.meta.url),
  );
  try {
    const pki = await gatewayPki(directory, '10.20.0.1');
    await writeFile(join(directory, 'gateway.pfx'), pki.pfx);
    const base = {
      bindAddress: '10.20.0.1',
      port: 3443,
      edgePort: 3101,
      pfxPath: join(directory, 'gateway.pfx'),
      passphrase: pki.passphrase,
    };
    const run = async (config) => {
      await writeFile(join(directory, 'gateway.json'), JSON.stringify(config));
      return spawnSync(process.execPath, [gateway, '--check', join(directory, 'gateway.json')], {
        encoding: 'utf8',
        timeout: 15000,
      });
    };
    let result = await run({
      ...base,
      clients: [
        { address: '10.20.0.11', profile: 'kitchen' },
        { address: '10.20.0.12', profile: 'display' },
        { address: '10.20.0.21', profile: 'pos', label: 'Касса 1' },
        { address: '10.20.0.22', profile: 'pos', label: 'Касса 2' },
      ],
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      check: 'LAN_GATEWAY_CONFIG_OK',
      format: 'clients',
      clients: { kitchen: 1, display: 1, pos: 2 },
      anyAddress: false,
      maxConnections: 64,
    });
    assert.ok(!result.stdout.includes('10.20.0'), 'the summary names no address');
    result = await run({
      ...base,
      anyAddress: true,
      clients: [
        { keySha256: keySha(1), profile: 'kitchen', label: 'Кухня' },
        { address: '10.20.0.21', profile: 'pos' },
      ],
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      check: 'LAN_GATEWAY_CONFIG_OK',
      format: 'clients',
      clients: { kitchen: 1, display: 0, pos: 1 },
      anyAddress: true,
      maxConnections: 64,
    });
    assert.ok(!result.stdout.includes(keySha(1)), 'the summary names no key');
    result = await run({ ...base, clientAddresses: ['10.20.0.11'] });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).format, 'clientAddresses');
    for (const bad of [
      { ...base, clientAddresses: ['10.20.0.11'], extra: 1 },
      { ...base, passphrase: 'wrong-synthetic-passphrase-0000000000' },
      { ...base, clients: [{ address: '10.20.0.11', profile: 'owner' }] },
    ]) {
      result = await run(bad);
      assert.equal(result.status, 1);
      assert.equal(result.stderr.trim(), 'LAN_GATEWAY_START_FAILED');
      assert.ok(!result.stderr.includes(pki.passphrase));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// ---- Cutover 19.11 (CL-4, CL-5): Windows scripts for the gateway clients and the desks ------

const windowsFile = (name) => new URL(`../../infra/windows/${name}`, import.meta.url);
const LAN_SCRIPTS = [
  'install-kitchen-lan.ps1',
  'update-kitchen-lan-clients.ps1',
  'install-kitchen-client.ps1',
  'install-pos-client.ps1',
];
/** A top-level PowerShell function of these scripts: `function Name...` up to its `}` line. */
const psFunction = (source, name) =>
  new RegExp(`^function ${name}\\b[\\s\\S]*?^\\}`, 'm').exec(source)?.[0];

// Windows PowerShell 5.1 hands $null to a .NET string parameter as an empty string, and
// File.Replace refuses an empty backup path ("The path is not of a legal form"). PowerShell 7,
// which runs the script checks here, accepts it, so only the text can be checked on Linux; the
// real call runs in tests/operations/kitchen-lan-files.test.ps1 on Windows PowerShell 5.1.
test('no Windows script passes $null as the backup path of File.Replace', async () => {
  const names = (await readdir(windowsFile(''))).filter((name) => name.endsWith('.ps1')).sort();
  let calls = 0;
  for (const name of names) {
    const text = await readFile(windowsFile(name), 'utf8');
    for (const line of text.split('\n')) {
      const found = line.match(/\[(?:System\.)?IO\.File\]::Replace\(/g);
      if (!found) continue;
      calls += found.length;
      assert.doesNotMatch(
        line,
        /\[(?:System\.)?IO\.File\]::Replace\([^\n]*?,\s*\$null\s*\)/,
        `${name}: ${line.trim()}`,
      );
    }
  }
  assert.ok(calls >= 15, `File.Replace calls found in the Windows scripts: ${calls}`);
});

// The kitchen and cash desk apps run in Electron, whose Node is built on BoringSSL. BoringSSL (like
// OpenSSL 1.1) treats a pinned self-signed certificate as its own issuer only when keyUsage allows
// keyCertSign; without it every pinned request fails. New-SelfSignedCertificate -Type
// SSLServerAuthentication alone gives only digitalSignature and keyEncipherment. On the test point
// server (14.11.2026) the kitchen answered 504 EDGE_TIMEOUT to every edge call and pairing failed,
// while kitchen-lan-check.mjs on plain Node with OpenSSL 3 accepted the same certificate, so only
// the script text can guard it here.
test('every self-signed certificate of the Windows scripts allows keyCertSign (Electron/BoringSSL)', async () => {
  const names = (await readdir(windowsFile(''))).filter((name) => name.endsWith('.ps1')).sort();
  const calls = [];
  for (const name of names)
    for (const line of (await readFile(windowsFile(name), 'utf8')).split('\n'))
      if (/New-SelfSignedCertificate\b/.test(line) && !/^\s*#/.test(line)) calls.push([name, line]);
  assert.deepEqual(
    calls.map(([name]) => name),
    ['install-kitchen-lan.ps1', 'install-point-services.ps1'],
    'the kitchen gateway installer and the point server installer make the only self-signed certificates',
  );
  for (const [name, line] of calls)
    assert.match(
      line,
      / -KeyUsage DigitalSignature,KeyEncipherment,CertSign /,
      `${name}: the pinned gateway certificate must allow keyCertSign`,
    );
});

// Windows PowerShell 5.1 with -File bound the parameter defaults with an empty $PSScriptRoot on the
// point server (14.11.2026): Join-Path stopped the installer before any check. The delivered files
// are found in the script body instead, before their first use.
test('LAN server scripts resolve the delivered files in the body, not in parameter defaults', async () => {
  for (const name of ['install-kitchen-lan.ps1', 'update-kitchen-lan-clients.ps1']) {
    const text = await readFile(windowsFile(name), 'utf8');
    const params = text.slice(text.indexOf('param('), text.indexOf('\n)\n'));
    assert.doesNotMatch(params, /PSScriptRoot|Join-Path/, `${name}: no script-relative default`);
    assert.ok(
      text.includes(
        '\n$scriptRoot=$PSScriptRoot\nif(-not $scriptRoot -and $MyInvocation.MyCommand.Path) {$scriptRoot=Split-Path -Parent $MyInvocation.MyCommand.Path}\n',
      ),
      `${name}: falls back to the invocation path`,
    );
    for (const [parameter, file] of [
      ['FoundationScript', 'install-native-foundation.ps1'],
      ['GatewayScript', 'kitchen-lan-gateway.mjs'],
      ['ProfilesScript', 'lan-route-profiles.mjs'],
      ['CheckScript', 'kitchen-lan-check.mjs'],
    ]) {
      assert.ok(params.includes(`[string]$${parameter}=''`), `${name}: -${parameter} stays`);
      const resolve = `\nif(-not $${parameter}) {$${parameter}=Join-Path $scriptRoot '${file}'}\n`;
      assert.ok(text.includes(resolve), `${name}: -${parameter} defaults to ${file} beside it`);
      const firstFunction = text.indexOf('\nfunction ');
      assert.ok(text.indexOf(resolve) < firstFunction, `${name}: -${parameter} resolved first`);
    }
  }
});

test('Windows LAN scripts: ASCII, pinned helpers, shared helpers equal, autostart only from the installer or on request, iiko only read', async () => {
  const source = Object.fromEntries(
    await Promise.all(
      LAN_SCRIPTS.map(async (name) => [name, await readFile(windowsFile(name), 'utf8')]),
    ),
  );
  for (const [name, text] of Object.entries(source)) {
    // Windows PowerShell 5.1 reads a script without BOM in the ANSI code page.
    assert.doesNotMatch(text, /[^\t\n\r -~]/, `${name} is ASCII`);
    assert.match(text, /^#Requires -Version 5\.1/, name);
    assert.match(text, /Set-StrictMode -Version Latest/, name);
    assert.match(text, /\$ErrorActionPreference='Stop'/, name);
    assert.doesNotMatch(
      text,
      /Invoke-Expression|\biex\b|Invoke-WebRequest|Invoke-RestMethod|DownloadString|Start-BitsTransfer|https?:\/\//i,
      name,
    );
    for (const line of text.split('\n').filter((l) => /iiko/i.test(l)))
      assert.doesNotMatch(
        line,
        /Stop-|Remove-|Set-|New-|Disable-|Kill|taskkill|sc\.exe|reg\.exe|Rename-|Move-/i,
        `${name} never changes iiko: ${line.trim()}`,
      );
  }
  const foundation = createHash('sha256')
    .update(await readFile(windowsFile('install-native-foundation.ps1')))
    .digest('hex');
  for (const name of ['install-kitchen-lan.ps1', 'update-kitchen-lan-clients.ps1'])
    assert.ok(source[name].includes(foundation), `${name} pins the reviewed NTFS helpers`);
  for (const name of ['Test-LanIPv4', 'Assert-LanAcl'])
    assert.equal(
      psFunction(source['update-kitchen-lan-clients.ps1'], name),
      psFunction(source['install-kitchen-lan.ps1'], name),
      name,
    );
  const kitchen = source['install-kitchen-client.ps1'];
  const pos = source['install-pos-client.ps1'];
  const shared = (text) =>
    text.slice(
      text.indexOf('\nfunction Test-LanIPv4'),
      text.indexOf('# ---- End of shared LAN client helpers ----'),
    );
  assert.ok(shared(kitchen).length > 5000);
  assert.equal(shared(kitchen), shared(pos), 'the client installers share one helper block');
  for (const [text, app, minimum] of [
    [kitchen, 'kitchen-desktop', '0.4.0'],
    [pos, 'pos-desktop', '0.5.0'],
  ]) {
    // Registry writes only inside Set-LanAutostart, called only for -Autostart. The app
    // installer itself turns autostart on (owner, 12.11.2026); the script no longer waits for 19.11.
    const autostart = psFunction(text, 'Set-LanAutostart');
    assert.ok(!text.includes('CutoverDate'));
    for (const write of ['New-ItemProperty', 'Remove-ItemProperty', 'Set-ItemProperty'])
      assert.equal(
        text.split(write).length - 1,
        autostart.split(write).length - 1,
        `${write} only in Set-LanAutostart`,
      );
    assert.equal(text.split("Set-LanAutostart '").length - 1, 1);
    assert.match(text, /ParameterSetName -ceq 'Autostart'\) \{\n\s+Set-LanAutostart '/);
    assert.ok(text.includes(`[version]'${minimum}'`));
    // The default app path is where the per-user NSIS installer of that app puts it: a silent
    // install on a Windows runner (windows-kitchen.yml) put both apps in Programs\<executableName>,
    // not Programs\<productName> (10.11.2026).
    const builder = await readFile(
      new URL(`../../apps/${app}/electron-builder.yml`, import.meta.url),
      'utf8',
    );
    const product = /^productName: (.+)$/m.exec(builder)[1];
    const exe = /^\s+executableName: (.+)$/m.exec(builder)[1];
    assert.match(builder, /perMachine: false/);
    // The installer writes the same Run value the script reads and changes, and makes the
    // desktop shortcut even on a reinstall.
    const runName = /Set-LanAutostart '([A-Za-z]+)'/.exec(text)[1];
    assert.equal(runName, exe);
    assert.match(builder, /^ {2}createDesktopShortcut: always$/m);
    assert.match(builder, /^ {2}include: build\/installer\.nsh$/m);
    const nsh = await readFile(
      new URL(`../../apps/${app}/resources/installer.nsh`, import.meta.url),
      'utf8',
    );
    const run = 'HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run"';
    assert.ok(
      nsh.includes(`WriteRegStr ${run} "${runName}" '"$INSTDIR\\\${APP_EXECUTABLE_FILENAME}"'`),
      `${app} installer turns autostart on`,
    );
    const uninstall = nsh.slice(nsh.indexOf('!macro customUnInstall'));
    assert.match(uninstall, /\$\{ifNot\} \$\{isUpdated\}\n\s+DeleteRegValue /);
    assert.ok(uninstall.includes(`DeleteRegValue ${run} "${runName}"`));
    assert.equal(nsh.split('WriteRegStr').length - 1, 1, 'one registry write');
    // The silent self-update does not make a deleted desktop shortcut again; the include does.
    const install = nsh.slice(nsh.indexOf('!macro customInstall'), nsh.indexOf('!macroend'));
    assert.ok(
      install.includes(
        'CreateShortCut "$DESKTOP\\${SHORTCUT_NAME}.lnk" "$INSTDIR\\${APP_EXECUTABLE_FILENAME}"',
      ),
    );
    assert.equal(nsh.split('DeleteRegValue').length - 1, 1, 'one registry delete');
    assert.ok(text.includes(`'Programs\\${exe}\\${exe}.exe'`), `${app} path`);
    assert.ok(!text.includes(`'Programs\\${product}\\`), `${app} old path`);
  }
  const desk = JSON.parse(
    await readFile(new URL('../../apps/pos-desktop/package.json', import.meta.url), 'utf8'),
  );
  const [major, minor] = desk.version.split('.').map(Number);
  assert.ok(
    major > 0 || minor >= 5,
    'the POS installer requires a pos-desktop that knows edgeHost',
  );
});

function findPowerShell() {
  if (process.env.PICKCHICK_TEST_PWSH) return process.env.PICKCHICK_TEST_PWSH;
  for (const directory of (process.env.PATH ?? '').split(':'))
    for (const name of ['pwsh', 'powershell'])
      if (spawnSync('test', ['-x', join(directory, name)]).status === 0)
        return join(directory, name);
  return null;
}

test('PowerShell: the LAN script functions against synthetic gateways; their files pass the gateway and both app validators', async (t) => {
  const pwsh = findPowerShell();
  if (!pwsh) {
    if (process.env.CI) assert.fail('PowerShell is required for the LAN script checks in CI');
    t.skip('PowerShell unavailable; set PICKCHICK_TEST_PWSH to run the LAN script checks');
    return;
  }
  const BIND = '10.20.0.1';
  const directory = await mkdtemp(join(tmpdir(), 'pickchick-lan-scripts-'));
  const out = join(directory, 'out');
  await mkdir(out);
  await mkdir(join(directory, 'other'));
  const edge = createServer((req, res) => {
    const status =
      { '/edge/v1/fulfillment/config': 200 }[req.url] ??
      ([
        '/edge/v1/session',
        '/edge/v1/cash-shifts/current',
        '/edge/v1/fulfillment/stations',
      ].includes(req.url)
        ? 401
        : 404);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify(
        status === 200
          ? { enabled: true }
          : { code: status === 401 ? 'UNAUTHORIZED' : 'NOT_FOUND' },
      ),
    );
  });
  await new Promise((resolve) => edge.listen(0, '127.0.0.1', resolve));
  const servers = [];
  try {
    const pki = await gatewayPki(directory, BIND);
    const other = await gatewayPki(join(directory, 'other'), '10.20.9.9');
    const settings = {
      bindAddress: BIND,
      edgePort: edge.address().port,
      pfx: pki.pfx,
      passphrase: pki.passphrase,
      timeoutMs: 2000,
      clients: [
        { address: '10.20.0.11', profile: 'kitchen' },
        { address: '10.20.0.12', profile: 'display' },
        { address: '10.20.0.21', profile: 'pos' },
      ],
    };
    const ports = { closed: await freePort() };
    const lanKey = randomBytes(32).toString('base64url');
    const keyed = {
      ...settings,
      clients: [...settings.clients, { keySha256: lanKeySha256(lanKey), profile: 'kitchen' }],
    };
    for (const [name, from, config] of [
      ['kitchen', '10.20.0.11', settings],
      ['display', '10.20.0.12', settings],
      ['pos', '10.20.0.21', settings],
      ['unlisted', '10.20.0.99', settings],
      ['keyed', '10.20.0.98', keyed],
    ]) {
      const lan = await profiledGateway(config);
      lan.state.from = from;
      servers.push(lan.gateway);
      ports[name] = lan.port;
    }
    await writeFile(join(directory, 'cert.pem'), pki.cert);
    await writeFile(join(directory, 'other.pem'), other.cert);
    await writeFile(join(directory, 'server.pfx'), pki.pfx);
    const { X509Certificate } = await import('node:crypto');
    const sha = createHash('sha256').update(new X509Certificate(pki.cert).raw).digest('hex');
    const run = await promisify(execFile)(
      pwsh,
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        fileURLToPath(new URL('kitchen-lan-clients.test.ps1', import.meta.url)),
      ],
      {
        timeout: 180000,
        maxBuffer: 1024 * 1024,
        env: {
          ...process.env,
          LAN_TEST_OUT: out,
          LAN_TEST_HOST: BIND,
          LAN_TEST_CERT: join(directory, 'cert.pem'),
          LAN_TEST_OTHER_CERT: join(directory, 'other.pem'),
          LAN_TEST_CERT_SHA: sha,
          LAN_TEST_PORTS: JSON.stringify(ports),
          LAN_TEST_PFX: join(directory, 'server.pfx'),
          LAN_TEST_PASSPHRASE: pki.passphrase,
          LAN_TEST_KEY: lanKey,
        },
      },
    );
    const passed = /LAN client script checks passed: (\d+)/.exec(run.stdout);
    assert.ok(passed && Number(passed[1]) >= 120, run.stdout + run.stderr);

    // The gateway accepts exactly the configs the update script writes.
    const gateway = fileURLToPath(windowsFile('kitchen-lan-gateway.mjs'));
    for (const [file, expected] of [
      [
        'gateway-clients.json',
        { format: 'clients', clients: { kitchen: 1, display: 1, pos: 2 }, anyAddress: false },
      ],
      [
        'gateway-legacy.json',
        {
          format: 'clientAddresses',
          clients: { kitchen: 1, display: 0, pos: 0 },
          anyAddress: false,
        },
      ],
      [
        'gateway-keys.json',
        { format: 'clients', clients: { kitchen: 1, display: 0, pos: 1 }, anyAddress: true },
      ],
      // -PosPairing On, then Off (02.12.2026): pairing only with every address; Off keeps it.
      [
        'gateway-pairing.json',
        {
          format: 'clients',
          clients: { kitchen: 1, display: 1, pos: 2 },
          anyAddress: true,
          posPairing: true,
        },
      ],
      [
        'gateway-paired-off.json',
        { format: 'clients', clients: { kitchen: 1, display: 1, pos: 2 }, anyAddress: true },
      ],
      // A new point server (main-desk installer): no clients yet, then its first kitchen.
      [
        'gateway-server-only.json',
        {
          format: 'clients',
          clients: { kitchen: 0, display: 0, pos: 0 },
          anyAddress: true,
          posPairing: true,
        },
      ],
      [
        'gateway-server-first-kitchen.json',
        {
          format: 'clients',
          clients: { kitchen: 1, display: 0, pos: 0 },
          anyAddress: true,
          posPairing: true,
        },
      ],
    ]) {
      const check = spawnSync(process.execPath, [gateway, '--check', join(out, file)], {
        encoding: 'utf8',
        timeout: 15000,
      });
      assert.equal(check.status, 0, `${file}: ${check.stderr}`);
      const summary = JSON.parse(check.stdout);
      assert.equal(summary.format, expected.format);
      assert.deepEqual(summary.clients, expected.clients);
      assert.equal(summary.anyAddress, expected.anyAddress, file);
      assert.equal(summary.posPairing, expected.posPairing, file);
    }
    // The key the script makes is hashed the same way by the script and by the gateway.
    const made = JSON.parse(await readFile(join(out, 'lan-key.json'), 'utf8'));
    assert.deepEqual(Object.keys(made), ['lanKey']);
    assert.equal(
      lanKeySha256(made.lanKey),
      (await readFile(join(out, 'lan-key-sha.txt'), 'utf8')).trim(),
    );
    // pos-desktop starts with every config the POS installer writes.
    const { validateConfig: validatePos } = await import('../../apps/pos-desktop/protocol.mjs');
    const posConfigs = {};
    for (const file of ['pos-escpos.json', 'pos-kept.json', 'pos-fresh.json']) {
      posConfigs[file] = validatePos(JSON.parse(await readFile(join(out, file), 'utf8')));
      assert.equal(posConfigs[file].edgeHost, BIND, file);
      assert.equal(posConfigs[file].edgePort, 3443, file);
      assert.equal(posConfigs[file].terminalId, '10000000-0000-4000-8000-000000000011', file);
    }
    assert.deepEqual(posConfigs['pos-escpos.json'].printer, {
      mode: 'escpos-tcp',
      host: '10.20.0.50',
      port: 9100,
      drawerKick: true,
    });
    assert.equal(posConfigs['pos-escpos.json'].pinLength, 4);
    assert.deepEqual(posConfigs['pos-escpos.json'].categories, {
      '10000000-0000-4000-8000-000000000012': 'Combo',
    });
    assert.equal(posConfigs['pos-kept.json'].printer.deviceName, 'Old queue');
    assert.equal(posConfigs['pos-fresh.json'].printer.deviceName, 'Receipt 80');
    // A desk linked by a back-office code (POS 0.6.6, ADR-0020): the script keeps `lanKey: true`
    // and the desk still starts. pos-desktop learns the key in 0.6.6; before that merge its
    // validateConfig refuses the key, so the start check waits for it.
    const linked = JSON.parse(await readFile(join(out, 'pos-lankey.json'), 'utf8'));
    assert.equal(linked.lanKey, true);
    assert.equal(linked.terminalId, '10000000-0000-4000-8000-000000000011');
    if (
      (
        await readFile(new URL('../../apps/pos-desktop/protocol.mjs', import.meta.url), 'utf8')
      ).includes("'lanKey'")
    )
      assert.equal(validatePos(linked).lanKey, true);
    // kitchen-desktop as packaged: security.mjs next to the kitchen gateway it copies at build.
    const desktop = join(directory, 'kitchen-desktop');
    await mkdir(desktop);
    for (const [from, to] of [
      ['../../apps/kitchen-desktop/security.mjs', 'security.mjs'],
      ['../../apps/kitchen/server.mjs', 'gateway.mjs'],
      ['../../apps/kitchen/terminal-cookie.mjs', 'terminal-cookie.mjs'],
    ])
      await writeFile(join(desktop, to), await readFile(new URL(from, import.meta.url)));
    const { validateConfig: validateKitchen } = await import(
      pathToFileURL(join(desktop, 'security.mjs')).href
    );
    for (const [file, mode, key] of [
      ['kitchen-prep.json', 'prep'],
      ['kitchen-display.json', 'display'],
      ['kitchen-staff.json', undefined],
      ['kitchen-key.json', undefined, lanKey],
    ]) {
      const config = validateKitchen(JSON.parse(await readFile(join(out, file), 'utf8')));
      assert.equal(config.edgeHost, BIND, file);
      assert.equal(config.edgePort, 3443, file);
      assert.equal(config.terminalMode, mode, file);
      assert.equal(config.lanKey, key, file);
    }
  } finally {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    edge.closeAllConnections();
    await new Promise((resolve) => edge.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('«Подключение кассы»: an unknown monoblock reaches only the pairing routes, the proof names the real certificate, a paired desk key opens the pos profile', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pickchick-lan-pos-pairing-'));
  const received = [];
  const paired = new Set();
  const edge = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    if (req.url === POS_LAN_KEYS_PATH) res.end(JSON.stringify({ keys: [...paired] }));
    else res.end(JSON.stringify({ path: req.url }));
  });
  await new Promise((resolve) => edge.listen(0, '127.0.0.1', resolve));
  const servers = [edge];
  try {
    const pki = await gatewayPki(directory, '10.40.0.5');
    const port = await freePort();
    const base = {
      bindAddress: '10.40.0.5',
      anyAddress: true,
      port,
      edgePort: edge.address().port,
      pfx: pki.pfx,
      passphrase: pki.passphrase,
      timeoutMs: 2000,
      clients: [{ address: '10.40.0.21', profile: 'pos' }],
    };
    assert.throws(
      () => clientProfiles({ ...base, anyAddress: undefined, posPairing: true }),
      /INVALID_LAN_GATEWAY_CONFIG/,
      'pairing only with anyAddress',
    );
    assert.throws(() => clientProfiles({ ...base, posPairing: 'yes' }), /INVALID/);
    assert.equal(clientProfiles({ ...base, posPairing: true }).posPairing, true);
    // A new point server without a kitchen yet: no clients, only with posPairing.
    assert.throws(() => clientProfiles({ ...base, clients: [] }), /INVALID_LAN_GATEWAY_CONFIG/);
    const serverOnly = clientProfiles({ ...base, clients: [], posPairing: true });
    assert.equal(serverOnly.profiles.size, 0);
    assert.equal(serverOnly.posPairing, true);
    let clock = 0;
    const net = { server: '10.40.0.5', client: '10.40.3.99' };
    const gateway = createKitchenLanGateway({
      ...base,
      posPairing: true,
      posKeys: posKeyDirectory({
        edgePort: base.edgePort,
        timeoutMs: 2000,
        now: () => clock,
      }),
    });
    gateway.on('secureConnection', (socket) => {
      Object.defineProperty(socket, 'localAddress', { value: net.server, configurable: true });
      Object.defineProperty(socket, 'remoteAddress', { value: net.client, configurable: true });
    });
    await new Promise((resolve) => gateway.listen(port, '127.0.0.1', resolve));
    servers.push(gateway);
    const lan = { port, host: '10.40.0.5', cert: pki.cert };
    const json = (body, headers = {}) => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const certificateSha256 = createHash('sha256')
      .update(new X509Certificate(pki.cert).raw)
      .digest('hex');

    // An unknown monoblock: the two pairing routes, nothing else.
    let answer = await lanCall(
      lan,
      POS_PAIR_PROOF_PATH,
      json({ nonce: 'a'.repeat(64) }, { [LAN_CERTIFICATE_HEADER]: '0'.repeat(64) }),
    );
    assert.equal(answer.status, 200);
    assert.equal(
      received.at(-1).headers[LAN_CERTIFICATE_HEADER],
      certificateSha256,
      'the gateway names its own certificate, whatever the client claims',
    );
    answer = await lanCall(lan, POS_PAIR_PATH, json({ code: 'x', lanKeySha256: 'y' }));
    assert.equal(answer.status, 200);
    assert.equal(received.at(-1).headers[LAN_CERTIFICATE_HEADER], undefined);
    const before = received.length;
    for (const [path, options] of [
      ['/edge/v1/pos/config?client_version=pos-desktop-0.6.6', {}],
      ['/edge/v1/staff/pin', json({ pin: '1234' })],
      ['/edge/v1/terminals/pair', json({ code: 'x' })],
      [POS_LAN_KEYS_PATH, {}],
      ['/edge/v1/fulfillment/stations', {}],
      [POS_PAIR_PROOF_PATH, {}],
    ])
      assert.equal((await lanCall(lan, path, options)).status, 404, path);
    assert.equal(received.length, before, 'nothing else reached the edge');

    // The server's own monoblock (both ends one address): the two pairing routes, and every other
    // keyless request stays the kitchen's, as before.
    net.client = net.server;
    answer = await lanCall(lan, POS_PAIR_PATH, json({ code: 'x', lanKeySha256: 'y' }));
    assert.equal(answer.status, 200);
    assert.equal(received.at(-1).path, POS_PAIR_PATH);
    assert.equal(
      (await lanCall(lan, '/edge/v1/pos/config?client_version=pos-desktop-0.6.6', {})).status,
      404,
    );
    assert.equal((await lanCall(lan, POS_PAIR_PROOF_PATH, {})).status, 404, 'GET is not a route');
    net.client = '10.40.3.99';

    // A key the edge does not list: refused; once paired (the list read again): the pos profile.
    const desk = randomBytes(32).toString('base64url');
    const withKey = { headers: { [LAN_KEY_HEADER]: desk } };
    assert.equal((await lanCall(lan, '/edge/v1/session', withKey)).status, 403);
    paired.add(lanKeySha256(desk));
    assert.equal(
      (await lanCall(lan, '/edge/v1/session', withKey)).status,
      403,
      'the list is not read again within POS_KEYS_REFRESH_MS',
    );
    clock += POS_KEYS_REFRESH_MS;
    answer = await lanCall(lan, '/edge/v1/pos/config?client_version=pos-desktop-0.6.6', withKey);
    assert.equal(answer.status, 200);
    assert.equal(
      received.at(-1).headers[LAN_KEY_HEADER],
      undefined,
      'the key stays at the gateway',
    );
    assert.equal((await lanCall(lan, '/edge/v1/fulfillment/stations', withKey)).status, 404);
    assert.equal(
      (await lanCall(lan, POS_PAIR_PROOF_PATH, { ...json({}), ...withKey })).status,
      404,
    );
    // Revoked on the edge: refused after the trusted period.
    paired.clear();
    clock += POS_KEYS_TTL_MS;
    assert.equal((await lanCall(lan, '/edge/v1/session', withKey)).status, 403);
  } finally {
    for (const server of servers) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    await rm(directory, { recursive: true, force: true });
  }
});
