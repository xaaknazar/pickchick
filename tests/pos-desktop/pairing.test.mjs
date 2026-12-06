import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as connectTcp, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { desktopFile, sourceRoot } from './support.mjs';

const { Request } = globalThis;
const pairing = await import(pathToFileURL(desktopFile('lan-pairing.mjs')).href);
const { createProtocolHandler, validateConfig, APP_URL } = await import(
  pathToFileURL(desktopFile('protocol.mjs')).href
);
// The real LAN gateway of the point server (node built-ins only, as the Windows service runs it).
const gatewayModule = await import(
  pathToFileURL(resolve(sourceRoot, 'infra/windows/kitchen-lan-gateway.mjs')).href
);
const profiles = await import(
  pathToFileURL(resolve(sourceRoot, 'infra/windows/lan-route-profiles.mjs')).href
);
const {
  LAN_KEY_HEADER,
  PairingError,
  PAIRING_MESSAGES,
  certificatePem,
  ensureLanKey,
  lanCandidates,
  lanKeySha256,
  linkDesk,
  normalizePairCode,
  pairDesk,
  proofMatches,
  readLanKey,
} = pairing;

const CODE = '0123456789abcdef0123456789abcdef';
const GROUPED = 'ABCD-0123-4567-89ab-cdef-0123-4567-89ab';
const DESK = '10.40.0.21';
const SERVER = '10.40.0.5';
const desk = (address = DESK, cidr = `${address}/22`) => ({
  eth: [{ address, cidr, family: 'IPv4', internal: false }],
});
/** The spec, written out independently of lan-pairing.mjs (contracts device-access.ts). */
const edgeProof = (code, certificateSha256, nonce) =>
  createHmac('sha256', createHash('sha256').update(code).digest())
    .update(`pickchick-pos-pair-v1|${certificateSha256}|${nonce}`)
    .digest('hex');
const derSha256 = (pem) => createHash('sha256').update(new X509Certificate(pem).raw).digest('hex');

/** Synthetic TLS material; `ip` goes into subjectAltName (a paired desk does not need it). */
async function pki(directory, name, ip) {
  await mkdir(directory, { recursive: true });
  const passphrase = 'synthetic-pairing-pfx-password-only';
  const file = (ext) => join(directory, `${name}.${ext}`);
  await writeFile(
    file('cnf'),
    `[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=Synthetic point gateway\n[ext]\nsubjectAltName=IP:${ip}\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n`,
  );
  await writeFile(file('pass'), passphrase, { mode: 0o600 });
  for (const args of [
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', file('cnf')].concat([
      '-keyout',
      file('key'),
      '-out',
      file('pem'),
    ]),
    ['pkcs12', '-export', '-keypbe', 'AES-256-CBC', '-certpbe', 'AES-256-CBC', '-macalg']
      .concat(['sha256', '-inkey', file('key'), '-in', file('pem'), '-out', file('pfx')])
      .concat(['-passout', `file:${file('pass')}`]),
  ])
    assert.equal(spawnSync('openssl', args, { stdio: 'pipe' }).status, 0, 'openssl fixture');
  return {
    passphrase,
    cert: await readFile(file('pem'), 'utf8'),
    key: await readFile(file('key'), 'utf8'),
    pfx: await readFile(file('pfx')),
  };
}
const material = await mkdtemp(join(tmpdir(), 'pickchick-pos-pairing-pki-'));
const gatewayPki = await pki(material, 'gateway', SERVER);
const impostorPki = await pki(material, 'impostor', SERVER);
await rm(material, { recursive: true, force: true });

async function listen(server) {
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return server.address().port;
}
async function stop(server) {
  server.closeAllConnections?.();
  await new Promise((done) => server.close(done));
}
async function closedPort() {
  const reserve = createTcpServer();
  const port = await listen(reserve);
  await new Promise((done) => reserve.close(done));
  return port;
}
/** LAN addresses -> loopback listeners; every other address refuses at once. */
function lanDial(routes, closed, dialed = []) {
  return (host) => {
    dialed.push(host);
    return connectTcp(routes.get(host) ?? closed, '127.0.0.1');
  };
}

/**
 * A synthetic edge with the desk routes of terminal-access-controller.ts: desk codes waiting,
 * proofs for them, pairing by code and the list of paired key hashes. Every request is kept.
 */
function fakeEdge() {
  const state = {
    pending: new Map([[CODE, { terminalId: randomUUID(), name: 'Касса 2' }]]),
    keys: new Set(),
    received: [],
    rateLimited: false,
    branchId: randomUUID(),
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    state.received.push({ method: req.method, path: req.url, headers: req.headers, body });
    const reply = (status, value, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
      res.end(JSON.stringify(value));
    };
    if (state.rateLimited)
      return reply(429, { code: 'AUTH_RATE_LIMITED' }, { 'Retry-After': '17' });
    if (req.url === '/edge/v1/terminals/pos/proof') {
      const certificate = req.headers['x-pickchick-lan-certificate-sha256'];
      const { nonce } = JSON.parse(body);
      return reply(200, {
        proofs: [...state.pending.keys()].map((code) => edgeProof(code, certificate, nonce)),
      });
    }
    if (req.url === '/edge/v1/terminals/pos/pair') {
      const { code, lanKeySha256: key } = JSON.parse(body);
      const waiting = state.pending.get(code);
      if (!waiting || state.keys.has(key)) return reply(401, { code: 'UNAUTHORIZED' });
      state.pending.delete(code);
      state.keys.add(key);
      return reply(200, {
        terminalId: waiting.terminalId,
        branchId: state.branchId,
        name: waiting.name,
      });
    }
    if (req.url === '/edge/v1/terminals/pos/lan-keys') return reply(200, { keys: [...state.keys] });
    return reply(200, { path: req.url });
  });
  return { server, state };
}
/**
 * The real gateway (posPairing on) in front of the fake edge. It believes it is `net.server` and
 * that every connection comes from `net.client`; its Host check is `<server>:3443`.
 */
async function pointServer({ posPairing = true } = {}) {
  const edge = fakeEdge();
  const edgePort = await listen(edge.server);
  const net = { server: SERVER, client: DESK };
  const gateway = gatewayModule.createKitchenLanGateway({
    bindAddress: SERVER,
    anyAddress: true,
    ...(posPairing ? { posPairing: true } : {}),
    port: 3443,
    edgePort,
    pfx: gatewayPki.pfx,
    passphrase: gatewayPki.passphrase,
    timeoutMs: 2000,
    clients: [{ address: '10.40.0.30', profile: 'pos' }],
  });
  gateway.on('secureConnection', (socket) => {
    Object.defineProperty(socket, 'localAddress', { value: net.server, configurable: true });
    Object.defineProperty(socket, 'remoteAddress', { value: net.client, configurable: true });
  });
  const port = await listen(gateway);
  return {
    edge: edge.state,
    net,
    port,
    close: async () => {
      await stop(gateway);
      await stop(edge.server);
    },
  };
}
/** A TLS server that does not know any code: it answers every proof with made-up hashes. */
async function impostor() {
  const seen = [];
  const server = createHttpsServer(
    { key: impostorPki.key, cert: impostorPki.cert },
    async (req, res) => {
      for await (const chunk of req) void chunk;
      seen.push({ path: req.url, headers: req.headers });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ proofs: [randomBytes(32).toString('hex')] }));
    },
  );
  return { seen, port: await listen(server), close: () => stop(server) };
}
async function profileDir() {
  return mkdtemp(join(tmpdir(), 'pickchick-pos-pairing-profile-'));
}

test('the code is 32 hex characters; grouping, spaces and case are ignored', () => {
  assert.equal(normalizePairCode(GROUPED), 'abcd0123456789abcdef0123456789ab');
  assert.equal(normalizePairCode(' 0123 4567-89AB-cdef 0123456789abcdef '), CODE);
  for (const bad of [
    '',
    CODE.slice(1),
    CODE + '0',
    CODE.replace('a', 'g'),
    CODE.replace('0', '+'),
    'x'.repeat(65),
    null,
    32,
    { code: CODE },
  ])
    assert.equal(normalizePairCode(bad), null, String(bad));
});

test('the proof is the edge HMAC of contracts device-access.ts, accepted only for the certificate the desk saw', async () => {
  const contract = await readFile(
    resolve(sourceRoot, 'packages/contracts/src/device-access.ts'),
    'utf8',
  );
  assert.match(contract, /POS_PAIR_PROOF_LABEL = 'pickchick-pos-pair-v1'/);
  assert.equal(pairing.POS_PAIR_PROOF_LABEL, 'pickchick-pos-pair-v1');
  assert.equal(pairing.POS_PAIR_PROOF_PATH, profiles.POS_PAIR_PROOF_PATH);
  assert.equal(pairing.POS_PAIR_PATH, profiles.POS_PAIR_PATH);
  assert.equal(LAN_KEY_HEADER, gatewayModule.LAN_KEY_HEADER);
  const key = randomBytes(32).toString('base64url');
  assert.equal(lanKeySha256(key), gatewayModule.lanKeySha256(key), 'the hash the gateway compares');

  const certificate = derSha256(gatewayPki.cert);
  const other = derSha256(impostorPki.cert);
  const nonce = randomBytes(32).toString('hex');
  const right = edgeProof(CODE, certificate, nonce);
  const ok = (proofs, extra = {}) =>
    proofMatches({ code: CODE, certificateSha256: certificate, nonce, proofs, ...extra });
  assert.equal(ok([right]), true);
  assert.equal(ok([randomBytes(32).toString('hex'), right]), true, 'one of several waiting codes');
  assert.equal(
    ok([right], {
      code: CODE.toUpperCase()
        .replace(/(.{4})/g, '$1-')
        .slice(0, -1),
    }),
    true,
  );
  assert.equal(ok([edgeProof(CODE, other, nonce)]), false, 'a proof for another certificate');
  assert.equal(
    ok([right], { certificateSha256: other }),
    false,
    'the desk saw another certificate',
  );
  assert.equal(ok([edgeProof(CODE, certificate, '0'.repeat(64))]), false, 'a replayed nonce');
  assert.equal(ok([edgeProof('f'.repeat(32), certificate, nonce)]), false, 'another code');
  assert.equal(ok([]), false);
  assert.equal(ok([right.toUpperCase(), right.slice(1), 7, null]), false, 'malformed proofs');
  assert.equal(ok([...Array(10).fill('0'.repeat(64)), right]), false, 'at most 10 proofs');
  assert.equal(ok('not a list'), false);
});

test('discovery: own private subnets only, at most the /22 around each address, nearest first, bounded', () => {
  const list = lanCandidates(undefined, desk('10.40.1.67', '10.40.1.67/23'));
  assert.equal(list.length, 510 - 1, 'every host of the /23 but this monoblock');
  assert.deepEqual(list.slice(0, 4), ['10.40.1.66', '10.40.1.68', '10.40.1.65', '10.40.1.69']);
  assert.ok(
    !list.includes('10.40.1.67') && !list.includes('10.40.0.0') && !list.includes('10.40.1.255'),
  );
  const wide = lanCandidates(undefined, {
    eth: [{ address: '10.50.200.7', cidr: '10.50.200.7/16', family: 'IPv4', internal: false }],
    lo: [{ address: '127.0.0.1', cidr: '127.0.0.1/8', family: 'IPv4', internal: true }],
    pub: [{ address: '192.0.2.2', cidr: '192.0.2.2/24', family: 'IPv4', internal: false }],
    v6: [{ address: 'fe80::1', cidr: 'fe80::1/64', family: 'IPv6', internal: false }],
  });
  assert.equal(wide.length, 1022 - 1, 'a large subnet: only the /22 around this monoblock');
  assert.ok(wide.every((address) => /^10\.50\.(200|201|202|203)\./.test(address)));
  // Two networks (cable and Wi-Fi): both searched, each from its own address outwards.
  const two = lanCandidates(undefined, {
    eth: [{ address: '192.168.1.10', cidr: '192.168.1.10/24', family: 'IPv4', internal: false }],
    wifi: [{ address: '172.16.5.200', cidr: '172.16.5.200/24', family: 'IPv4', internal: false }],
  });
  assert.equal(two.length, 2 * 253);
  assert.deepEqual(two.slice(0, 4), [
    '172.16.5.199',
    '172.16.5.201',
    '192.168.1.9',
    '192.168.1.11',
  ]);
  assert.equal(lanCandidates(undefined, desk(), 5).length, 5);
  assert.deepEqual(lanCandidates(undefined, {}), []);
  // A moved server: around its last address, which is not asked again.
  const moved = lanCandidates(SERVER, desk());
  assert.deepEqual(moved.slice(0, 3), ['10.40.0.4', '10.40.0.6', '10.40.0.3']);
  assert.ok(!moved.includes(SERVER) && !moved.includes(DESK));
});

test('discovery runs a bounded number of probes at once, about a second each, nearest first', async () => {
  // Accepts TCP and never answers TLS: every probe runs into its timeout.
  const held = new Set();
  const silent = createTcpServer((socket) => {
    held.add(socket);
    socket.on('error', () => {});
  });
  const port = await listen(silent);
  const dialed = [];
  const at = [];
  try {
    const started = Date.now();
    await assert.rejects(
      pairDesk({
        code: CODE,
        lanKeySha256: 'a'.repeat(64),
        interfaces: desk(),
        concurrency: 8,
        probeTimeoutMs: 150,
        limit: 40,
        dial: (host) => {
          dialed.push(host);
          at.push(performance.now());
          return connectTcp(port, '127.0.0.1');
        },
      }),
      (error) => error instanceof PairingError && error.code === 'NOT_FOUND',
    );
    const took = Date.now() - started;
    assert.equal(dialed.length, 40, 'exactly the bounded list');
    // Each of the 8 workers waits out its 150 ms probe before the next: never more than 8 new
    // probes within 100 ms.
    const most = Math.max(...at.map((t) => at.filter((u) => u >= t && u < t + 100).length));
    assert.ok(most <= 8, `at most 8 probes at once, saw ${most}`);
    assert.ok(took >= 5 * 150 - 50 && took < 5000, `five rounds of 150 ms, took ${took}`);
    // This computer's own gateway first (a desk on the point server), then the subnet.
    assert.deepEqual(dialed.slice(0, 4), ['127.0.0.1', '10.40.0.20', '10.40.0.22', '10.40.0.19']);
  } finally {
    for (const socket of held) socket.destroy();
    await stop(silent);
  }
});

test('config: a desk linked by code pins its certificate by SHA-256 and sends its key; old configs as before', () => {
  const linked = {
    edgeHost: '10.40.0.9',
    edgePort: 3443,
    edgeCertificatePem: gatewayPki.cert, // names 10.40.0.5, not 10.40.0.9
    terminalId: '10000000-0000-4000-8000-000000000021',
    lanKey: true,
  };
  assert.deepEqual(validateConfig(linked), {
    edgePort: 3443,
    branchLabel: 'Локальная точка',
    categories: {},
    terminalId: linked.terminalId,
    edgeHost: '10.40.0.9',
    edgeCertificatePem: gatewayPki.cert.trim() + '\n',
    lanKey: true,
  });
  for (const bad of [
    { ...linked, lanKey: false },
    { ...linked, lanKey: 'key' },
    { ...linked, lanKey: 1 },
    { ...linked, terminalId: undefined },
    { ...linked, edgeHost: undefined, edgeCertificatePem: undefined },
    { ...linked, edgeHost: '8.8.8.8' },
    { ...linked, edgeCertificatePem: 'not a certificate' },
    { lanKey: true, terminalId: linked.terminalId },
  ])
    assert.throws(() => validateConfig(bad), /INVALID_POS_CONFIG/, JSON.stringify(bad.lanKey));
  // Without lanKey nothing changed: the certificate must still name edgeHost.
  const { lanKey: _drop, ...old } = linked;
  void _drop;
  assert.throws(() => validateConfig(old), /INVALID_POS_CONFIG/);
  const named = validateConfig({ ...old, edgeHost: SERVER });
  assert.equal('lanKey' in named, false);
  assert.deepEqual(Object.keys(validateConfig({})), ['edgePort', 'branchLabel', 'categories']);

  const assetDir = pathToFileURL(sourceRoot + '/apps/pos/src/');
  const key = randomBytes(32).toString('base64url');
  assert.doesNotThrow(() => createProtocolHandler({ assetDir, config: linked, lanKey: key }));
  for (const lanKey of [undefined, '', key.slice(1), key + '=', 42])
    assert.throws(
      () => createProtocolHandler({ assetDir, config: linked, lanKey }),
      /INVALID_POS_CONFIG/,
    );
  assert.throws(
    () => createProtocolHandler({ assetDir, config: { ...old, edgeHost: SERVER }, lanKey: key }),
    /INVALID_POS_CONFIG/,
    'a key only for a desk linked by code',
  );
});

test('an unlinked desk tells the renderer to show «Подключение кассы»; a linked one does not', async () => {
  const assetDir = pathToFileURL(sourceRoot + '/apps/pos/src/');
  const ask = async (options) =>
    (
      await (
        await createProtocolHandler({ assetDir, ...options })
      )(new Request(new URL('/config.json', APP_URL)))
    ).json();
  assert.equal((await ask({ config: {}, pairing: true })).pairing, true);
  assert.equal('pairing' in (await ask({ config: {} })), false);
  assert.throws(() => createProtocolHandler({ assetDir, config: {}, pairing: 'yes' }), /INVALID/);
  const page = await (
    await createProtocolHandler({ assetDir, config: {} })
  )(new Request(new URL('/v2/pairing-view.js', APP_URL)));
  assert.equal(page.status, 200, 'the pairing screen is a packaged asset');
});

test('«Подключить»: the real gateway is found, an impostor nearby is not trusted, the desk gets its terminal and works by key', async () => {
  const point = await pointServer();
  const fake = await impostor();
  const profile = await profileDir();
  const configPath = join(profile, 'config.json');
  try {
    const closed = await closedPort();
    // The impostor answers next door to the desk, so it is probed before the real server.
    const routes = new Map([
      [SERVER, point.port],
      ['10.40.0.20', fake.port],
    ]);
    const dialed = [];
    await writeFile(
      configPath,
      JSON.stringify({ branchLabel: 'ТРЦ Синтетический', pinLength: 6, customerDisplay: false }),
    );
    const linked = await linkDesk({
      profile,
      configPath,
      // Typed as the back office shows it, in capitals.
      code: CODE.toUpperCase().replace(/(.{4})(?!$)/g, '$1-'),
      validate: validateConfig,
      interfaces: desk(),
      dial: lanDial(routes, closed, dialed),
      // The nearest 40 addresses hold both servers; a refused port is slow on Windows.
      limit: 40,
    });
    const terminalId = linked.config.terminalId;
    assert.equal(linked.name, 'Касса 2');
    assert.equal(point.edge.pending.size, 0, 'the code is spent');
    assert.deepEqual(dialed.slice(0, 2), ['127.0.0.1', '10.40.0.20'], 'own computer, then nearest');

    // The impostor saw a proof request and nothing else; never the code, never the key hash.
    assert.deepEqual(
      fake.seen.map((r) => r.path),
      ['/edge/v1/terminals/pos/proof'],
    );
    // The edge got the gateway's own certificate hash, the normalized code and the key hash only.
    const [proof, pair] = point.edge.received;
    assert.equal(proof.path, '/edge/v1/terminals/pos/proof');
    assert.equal(proof.headers['x-pickchick-lan-certificate-sha256'], derSha256(gatewayPki.cert));
    assert.match(JSON.parse(proof.body).nonce, /^[0-9a-f]{64}$/);
    assert.equal(pair.path, '/edge/v1/terminals/pos/pair');
    const key = await readLanKey(profile);
    assert.deepEqual(JSON.parse(pair.body), { code: CODE, lanKeySha256: lanKeySha256(key) });
    assert.ok(!pair.body.includes(key), 'the key itself never leaves the desk');
    assert.equal(linked.lanKey, key);

    // config.json: the link plus the operator's own keys; the previous file kept as a backup.
    const written = JSON.parse(await readFile(configPath, 'utf8'));
    assert.deepEqual(written, {
      branchLabel: 'ТРЦ Синтетический',
      pinLength: 6,
      customerDisplay: false,
      edgeHost: SERVER,
      edgePort: 3443,
      edgeCertificatePem: certificatePem(new X509Certificate(gatewayPki.cert).raw),
      terminalId,
      lanKey: true,
    });
    assert.equal(derSha256(written.edgeCertificatePem), derSha256(gatewayPki.cert));
    assert.deepEqual(validateConfig(written), linked.config);
    const files = await readdir(profile);
    assert.equal(files.filter((name) => /^config\.json\.bak-\d{8}T\d{6}Z$/.test(name)).length, 1);
    assert.ok(!files.some((name) => name.includes('.tmp-')), 'no temporary file left');
    assert.ok(!(await readFile(configPath, 'utf8')).includes(key), 'the key is not in config.json');
    assert.equal(await ensureLanKey(profile), key, 'the same key from now on');

    // The linked desk: every request through the gateway with its key, the pos profile.
    const handler = createProtocolHandler({
      assetDir: pathToFileURL(sourceRoot + '/apps/pos/src/'),
      config: written,
      lanKey: key,
      dial: lanDial(routes, closed),
      lanSearch: { interfaces: () => desk() },
      fetchImpl: async () => {
        throw new Error('never plain HTTP');
      },
    });
    const before = point.edge.received.length;
    let answer = await handler(new Request(new URL('/edge/v1/session', APP_URL)));
    assert.equal(answer.status, 200);
    assert.deepEqual(
      point.edge.received.slice(before).map((r) => r.path),
      ['/edge/v1/terminals/pos/lan-keys', '/edge/v1/session'],
      'the gateway learned the key from the edge',
    );
    assert.equal(
      point.edge.received.at(-1).headers[LAN_KEY_HEADER],
      undefined,
      'key stays at the gateway',
    );

    // The router gave the server another address: the desk finds it by its certificate.
    point.net.server = '10.40.0.9';
    routes.delete(SERVER);
    routes.set('10.40.0.9', point.port);
    answer = await handler(new Request(new URL('/edge/v1/cash-shifts/current', APP_URL)));
    assert.equal(answer.status, 200);
    assert.equal(point.edge.received.at(-1).path, '/edge/v1/cash-shifts/current');
    assert.equal(fake.seen.length, 1, 'the impostor never got a request with the key');
  } finally {
    await fake.close();
    await point.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('every edge request of a desk with a key carries it, over the pinned certificate only', async () => {
  const seen = [];
  const server = createHttpsServer({ key: gatewayPki.key, cert: gatewayPki.cert }, (req, res) => {
    seen.push({ path: req.url, headers: req.headers });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ready":true}');
  });
  const other = await impostor();
  const port = await listen(server);
  try {
    const key = randomBytes(32).toString('base64url');
    const config = {
      edgeHost: '10.40.0.9',
      edgePort: 3443,
      edgeCertificatePem: gatewayPki.cert,
      terminalId: '10000000-0000-4000-8000-000000000021',
      lanKey: true,
    };
    const handler = createProtocolHandler({
      assetDir: pathToFileURL(sourceRoot + '/apps/pos/src/'),
      config,
      lanKey: key,
      dial: lanDial(new Map([['10.40.0.9', port]]), await closedPort()),
    });
    for (const path of ['/health/ready', '/edge/v1/session', '/edge/v1/pos/config'])
      assert.equal((await handler(new Request(new URL(path, APP_URL)))).status, 200, path);
    const posted = await handler(
      new Request(new URL('/edge/v1/staff/pin', APP_URL), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '1357' }),
      }),
    );
    assert.equal(posted.status, 200);
    assert.equal(seen.length, 4);
    for (const request of seen) {
      assert.equal(request.headers[LAN_KEY_HEADER], key, request.path);
      assert.equal(request.headers.host, '10.40.0.9:3443');
    }
    // Another certificate at that address: no request, no key, no fallback.
    const impostorHandler = createProtocolHandler({
      assetDir: pathToFileURL(sourceRoot + '/apps/pos/src/'),
      config,
      lanKey: key,
      dial: lanDial(new Map([['10.40.0.9', other.port]]), await closedPort()),
      lanSearch: { interfaces: () => ({}) },
      timeoutMs: 2000,
    });
    const refused = await impostorHandler(new Request(new URL('/edge/v1/session', APP_URL)));
    assert.equal(refused.status, 504);
    assert.equal(other.seen.length, 0);
    // A desk configured by install-pos-client.ps1 (no lanKey) sends no key, exactly as before.
    const namedDirectory = await mkdtemp(join(tmpdir(), 'pickchick-pos-pairing-named-'));
    const named = await pki(namedDirectory, 'named', '10.40.0.9');
    await rm(namedDirectory, { recursive: true, force: true });
    const plain = createHttpsServer({ key: named.key, cert: named.cert }, (req, res) => {
      seen.push({ path: req.url, headers: req.headers });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    const plainPort = await listen(plain);
    try {
      const old = createProtocolHandler({
        assetDir: pathToFileURL(sourceRoot + '/apps/pos/src/'),
        config: { ...config, lanKey: undefined, edgeCertificatePem: named.cert },
        dial: () => connectTcp(plainPort, '127.0.0.1'),
      });
      assert.equal((await old(new Request(new URL('/edge/v1/session', APP_URL)))).status, 200);
      assert.equal(seen.at(-1).headers[LAN_KEY_HEADER], undefined);
    } finally {
      await stop(plain);
    }
  } finally {
    await other.close();
    await stop(server);
  }
});

test('the desk on the point server itself pairs over 127.0.0.1 and keeps that address', async () => {
  const point = await pointServer();
  // A connection to the server from the server: both ends are 127.0.0.1.
  point.net.server = '127.0.0.1';
  point.net.client = '127.0.0.1';
  const profile = await profileDir();
  const configPath = join(profile, 'config.json');
  try {
    const closed = await closedPort();
    const routes = new Map([['127.0.0.1', point.port]]);
    const dialed = [];
    await assert.rejects(
      pairDesk({ code: CODE, lanKeySha256: 'a'.repeat(64), hosts: ['8.8.8.8'] }),
      /INVALID_PAIRING_HOSTS/,
    );
    const linked = await linkDesk({
      profile,
      configPath,
      code: CODE,
      validate: validateConfig,
      hosts: ['127.0.0.1'],
      interfaces: desk(SERVER),
      dial: lanDial(routes, closed, dialed),
    });
    assert.deepEqual(
      dialed.every((host) => host === '127.0.0.1'),
      true,
      'no subnet scan',
    );
    assert.equal(point.edge.pending.size, 0, 'the code is spent');
    const written = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(written.edgeHost, '127.0.0.1');
    assert.equal(written.lanKey, true);
    assert.deepEqual(validateConfig(written), linked.config);
    // Without lanKey a loopback edgeHost is not a remote server config.
    assert.throws(() => validateConfig({ ...written, lanKey: undefined }), /INVALID_POS_CONFIG/);
    // Linked: by key over loopback, the pos profile; keyless loopback stays the kitchen's.
    const handler = createProtocolHandler({
      assetDir: pathToFileURL(sourceRoot + '/apps/pos/src/'),
      config: written,
      lanKey: linked.lanKey,
      dial: lanDial(routes, closed),
      lanSearch: { interfaces: () => desk(SERVER) },
      fetchImpl: async () => {
        throw new Error('never plain HTTP');
      },
    });
    const answer = await handler(new Request(new URL('/edge/v1/session', APP_URL)));
    assert.equal(answer.status, 200);
    assert.equal(point.edge.received.at(-1).path, '/edge/v1/session');
  } finally {
    await point.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('«Добавить кассу» on the point server itself finds its own gateway over 127.0.0.1', async () => {
  // 03.12.2026 monoblock: the installer's desk code ran out; a back-office code typed on the
  // server found nothing, because the subnet scan skips this computer's own addresses.
  const point = await pointServer();
  point.net.server = '127.0.0.1';
  point.net.client = '127.0.0.1';
  const profile = await profileDir();
  const configPath = join(profile, 'config.json');
  try {
    const closed = await closedPort();
    const dialed = [];
    const linked = await linkDesk({
      profile,
      configPath,
      code: CODE,
      validate: validateConfig,
      interfaces: desk(SERVER),
      dial: lanDial(new Map([['127.0.0.1', point.port]]), closed, dialed),
      limit: 40,
    });
    assert.equal(dialed[0], '127.0.0.1');
    assert.ok(!dialed.includes(SERVER), 'never its own LAN address');
    assert.equal(point.edge.pending.size, 0, 'the code is spent');
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).edgeHost, '127.0.0.1');
    assert.equal(linked.config.edgeHost, '127.0.0.1');
  } finally {
    await point.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('failures: wrong code, no server, no network, pairing off, rate limit, an expired code; nothing is written', async () => {
  const profile = await profileDir();
  const configPath = join(profile, 'config.json');
  const closed = await closedPort();
  const attempt = (code, routes, options = {}) =>
    linkDesk({
      profile,
      configPath,
      code,
      validate: validateConfig,
      interfaces: desk(),
      dial: lanDial(routes, closed),
      limit: 40,
      ...options,
    });
  const fails = async (promise, code) => {
    let error;
    await promise.then(
      () => assert.fail('expected ' + code),
      (caught) => (error = caught),
    );
    assert.ok(error instanceof PairingError, String(error));
    assert.equal(error.code, code);
    assert.ok(PAIRING_MESSAGES[code], code);
    return error;
  };
  assert.equal(
    PAIRING_MESSAGES.CODE_REJECTED,
    'Код не подошёл или устарел. Попросите новый код в бэк-офисе',
  );
  assert.equal(
    PAIRING_MESSAGES.NOT_FOUND,
    'Сервер точки не найден в сети. Проверьте, что моноблок в той же сети, что и сервер',
  );
  for (const text of Object.values(PAIRING_MESSAGES)) assert.doesNotMatch(text, /тест|test/i);
  const point = await pointServer();
  const routes = new Map([[SERVER, point.port]]);
  try {
    let dials = 0;
    await fails(
      attempt('1234', routes, {
        dial: () => {
          dials++;
          return connectTcp(closed, '127.0.0.1');
        },
      }),
      'INVALID_CODE',
    );
    assert.equal(dials, 0, 'a mistyped code searches nothing');

    await fails(attempt('f'.repeat(32), routes), 'CODE_REJECTED');
    assert.deepEqual(
      point.edge.received.map((r) => r.path),
      ['/edge/v1/terminals/pos/proof'],
      'a server without a matching proof never gets the code',
    );
    await fails(attempt(CODE, new Map()), 'NOT_FOUND');
    await fails(attempt(CODE, routes, { interfaces: {} }), 'NO_NETWORK');

    point.edge.rateLimited = true;
    const limited = await fails(attempt(CODE, routes), 'RATE_LIMITED');
    assert.equal(limited.retryAfter, 17, 'the server’s Retry-After');
    point.edge.rateLimited = false;

    // The code expired between the proof and the pair (another desk took it): a new key next time.
    const key = await readLanKey(profile);
    const realPair = point.edge.pending.get(CODE);
    point.edge.keys.add(lanKeySha256(key)); // the edge already knows this key
    await fails(attempt(CODE, routes), 'CODE_REJECTED');
    assert.notEqual(await readLanKey(profile), key, 'the refused key was replaced');
    assert.equal(point.edge.pending.get(CODE), realPair, 'the code is still waiting');
    await assert.rejects(readFile(configPath), { code: 'ENOENT' }, 'nothing written');
  } finally {
    await point.close();
  }
  const off = await pointServer({ posPairing: false });
  try {
    await fails(attempt(CODE, new Map([[SERVER, off.port]])), 'PAIRING_OFF');
    assert.equal(off.edge.received.length, 0, 'a gateway without posPairing forwards nothing');
  } finally {
    await off.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('the renderer pairing screen keeps only hex digits, grouped as the back office shows them', async () => {
  const { formatPairCode, pairCodeDigits, pairCodeKind } = await import(
    pathToFileURL(resolve(sourceRoot, 'apps/pos/src/v2/pairing-view.js')).href
  );
  assert.equal(pairCodeDigits(' AB-cd 12xz34 '), 'abcd1234');
  assert.equal(pairCodeDigits(CODE + 'ffff'), CODE);
  assert.equal(formatPairCode(CODE), '0123-4567-89ab-cdef-0123-4567-89ab-cdef');
  assert.equal(formatPairCode('abcde'), 'abcd-e');
  assert.equal(formatPairCode(''), '');
  assert.equal(normalizePairCode(formatPairCode(CODE)), CODE);
  // «Код из 4 цифр» (owner 03.12.2026): 4 digits stay as typed; main asks the cloud about them.
  assert.equal(formatPairCode('4827'), '4827');
  assert.equal(pairCodeKind('4827'), 'short');
  assert.equal(pairCodeKind(CODE), 'long');
  assert.equal(pairCodeKind('482'), null);
  assert.equal(pairCodeKind('48a7'), null);
  assert.equal(pairCodeKind('48271'), null);
  const source = await readFile(resolve(sourceRoot, 'apps/pos/src/v2/pairing-view.js'), 'utf8');
  assert.doesNotMatch(source, /тест|TEST/i);
  assert.doesNotMatch(
    source,
    /fetch\(|XMLHttpRequest|innerHTML/,
    'the page only hands the code to main',
  );
});
