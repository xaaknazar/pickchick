// Offline stand finding (stage 2, 24.10): the cashier header tells "no internet" apart from
// "no connection to the cashier server". An edge without the route keeps the old header.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { PosController, connectionLabel, CLOUD_LINK_POLL_MS } from '../../apps/pos/dist/model.js';
import { ApiError } from '../../apps/pos/dist/api.js';
import { createPosServer } from '../../apps/pos/server.mjs';

const memory = () => {
  const data = new Map();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, v),
    removeItem: (k) => data.delete(k),
  };
};
const actor = {
  staff_id: randomUUID(),
  terminal_id: randomUUID(),
  branch_id: randomUUID(),
  role: 'cashier',
  expires_at: new Date(Date.now() + 3600000).toISOString(),
};
const link = (state) => ({
  state,
  last_contact_at: state === 'unknown' ? null : new Date().toISOString(),
  checked_at: new Date().toISOString(),
});

test('header line: no actor, LAN down, internet down, all fine', () => {
  const base = { actor, operationsAvailable: true, operationsError: null, cloudLink: null };
  assert.deepEqual(connectionLabel({ ...base, actor: null, operationsAvailable: false }), {
    label: 'Вход по личному PIN',
    tone: 'down',
  });
  assert.deepEqual(connectionLabel(base), { label: 'Локальная сеть', tone: 'ok' });
  assert.deepEqual(connectionLabel({ ...base, cloudLink: link('online') }), {
    label: 'Локальная сеть',
    tone: 'ok',
  });
  assert.deepEqual(connectionLabel({ ...base, cloudLink: link('unknown') }), {
    label: 'Локальная сеть',
    tone: 'ok',
  });
  assert.deepEqual(connectionLabel({ ...base, cloudLink: link('offline') }), {
    label: 'Нет интернета · касса работает',
    tone: 'warn',
  });
  // No local connection wins: the cloud state the edge reported earlier is stale then.
  assert.deepEqual(
    connectionLabel({
      ...base,
      operationsError: new ApiError('EDGE_UNREACHABLE'),
      cloudLink: link('offline'),
    }),
    { label: 'Нет связи с кассой', tone: 'down' },
  );
});

test('the model reads the cloud link with the operations refresh, throttled; an old edge (404) is not asked again', async () => {
  let state = 'offline',
    calls = 0,
    missing = false;
  const api = async (path) => {
    if (path === 'cloud-link') {
      calls++;
      if (missing) throw new ApiError('NOT_FOUND', 404);
      return link(state);
    }
    if (path === 'session') return actor;
    if (path === 'cash-shifts/current')
      return { shift: null, server_time: new Date().toISOString() };
    if (path === 'cash-shifts') return { shifts: [], server_time: new Date().toISOString() };
    if (path === 'orders') return { orders: [], server_time: new Date().toISOString() };
    throw new ApiError('NOT_FOUND', 404);
  };
  let now = 1_000_000;
  const controller = new PosController(
    api,
    memory(),
    memory(),
    randomUUID,
    undefined,
    undefined,
    () => now,
  );
  controller.state.actor = actor;
  controller['credential'] = { ...actor, session_id: randomUUID(), token: 'a'.repeat(64) };
  await controller.refreshOperations();
  assert.equal(controller.state.operationsAvailable, true);
  assert.equal(controller.state.cloudLink.state, 'offline');
  assert.equal(calls, 1);
  state = 'online';
  await controller.refreshOperations();
  assert.equal(calls, 1, 'throttled');
  now += CLOUD_LINK_POLL_MS;
  await controller.refreshOperations();
  assert.equal(controller.state.cloudLink.state, 'online');
  missing = true;
  now += CLOUD_LINK_POLL_MS;
  await controller.refreshOperations();
  assert.equal(controller.state.cloudLink, null);
  assert.equal(controller.state.operationsAvailable, true, 'an old edge keeps working');
  now += CLOUD_LINK_POLL_MS;
  await controller.refreshOperations();
  assert.equal(calls, 3, 'an edge without the route is not asked every poll');
});

test('the loopback POS server forwards GET cloud-link and nothing else on that path', async () => {
  const seen = [];
  const edge = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(link('online')));
  });
  await new Promise((resolve) => edge.listen(0, '127.0.0.1', resolve));
  const proxy = createPosServer({ edgePort: edge.address().port });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${proxy.address().port}`;
  try {
    const headers = {
      Authorization: 'Bearer ' + 'a'.repeat(64),
      'X-Staff-Session-Id': randomUUID(),
    };
    const response = await fetch(`${url}/edge/v1/cloud-link`, { headers });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).state, 'online');
    const post = await fetch(`${url}/edge/v1/cloud-link`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(post.status, 404);
    assert.deepEqual(seen, ['GET /edge/v1/cloud-link']);
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => edge.close(resolve));
  }
});

// iiko item 4 (owner 03.12.2026): the cashier is warned about the point server's disk, its
// database and its clock against the cloud's.
test('header line warns about the server: disk, clock, database; red when the disk is nearly full', () => {
  const MB = 1024 ** 2,
    GB = 1024 ** 3;
  const base = { actor, operationsAvailable: true, operationsError: null };
  const health = (disk, database, state = 'online') => ({
    cloudLink: { ...link(state), server: { disk_free_bytes: disk, database_bytes: database } },
  });
  assert.deepEqual(connectionLabel({ ...base, ...health(50 * GB, 14 * MB) }), {
    label: 'Локальная сеть',
    tone: 'ok',
  });
  assert.deepEqual(connectionLabel({ ...base, ...health(150 * MB, 14 * MB) }), {
    label: 'На сервере кончается место: 150 МБ',
    tone: 'down',
  });
  // Nearly full beats every yellow line, no internet included.
  assert.equal(connectionLabel({ ...base, ...health(150 * MB, null, 'offline') }).tone, 'down');
  assert.deepEqual(connectionLabel({ ...base, ...health(800 * MB, 14 * MB) }), {
    label: 'На сервере мало места: 800 МБ',
    tone: 'warn',
  });
  assert.deepEqual(connectionLabel({ ...base, ...health(50 * GB, 2.46 * GB) }), {
    label: 'База сервера 2,4 ГБ · сообщите администратору',
    tone: 'warn',
  });
  // Unknown parts say nothing.
  assert.equal(connectionLabel({ ...base, ...health(null, null) }).tone, 'ok');
  // The clock: server ahead of the desk by 20 s, the desk ahead of the cloud by 3 min.
  const clock = { ...base, ...health(50 * GB, 14 * MB) };
  assert.deepEqual(
    connectionLabel({ ...clock, serverClockAheadMs: 20000, deskClockAheadOfCloudMs: 180000 }),
    { label: 'Часы сервера расходятся с облаком на 3 мин', tone: 'warn' },
  );
  // The desk is off but the server is right: the server's clock is what counts.
  assert.equal(
    connectionLabel({ ...clock, serverClockAheadMs: -180000, deskClockAheadOfCloudMs: 180000 })
      .tone,
    'ok',
  );
  assert.equal(
    connectionLabel({ ...clock, serverClockAheadMs: 0, deskClockAheadOfCloudMs: 50000 }).tone,
    'ok',
    'under a minute is fine',
  );
  assert.equal(
    connectionLabel({ ...clock, serverClockAheadMs: 600000, deskClockAheadOfCloudMs: null }).tone,
    'ok',
    'without the desk against the cloud nothing is said',
  );
  // No internet is said before the clock (the clock cannot be checked then).
  assert.equal(
    connectionLabel({
      ...base,
      ...health(50 * GB, 14 * MB, 'offline'),
      serverClockAheadMs: 600000,
      deskClockAheadOfCloudMs: 0,
    }).label,
    'Нет интернета · касса работает',
  );
});

test('the model keeps the server clock against the desk from the cloud-link answer, and the server health', async () => {
  let serverAhead = 0;
  const api = async (path) => {
    if (path === 'cloud-link')
      return {
        ...link('online'),
        checked_at: new Date(Date.now() + serverAhead).toISOString(),
        server: { disk_free_bytes: 5 * 1024 ** 3, database_bytes: 14 * 1024 ** 2 },
      };
    if (path === 'session') return actor;
    if (path === 'cash-shifts/current')
      return { shift: null, server_time: new Date().toISOString() };
    if (path === 'cash-shifts') return { shifts: [], server_time: new Date().toISOString() };
    if (path === 'orders') return { orders: [], server_time: new Date().toISOString() };
    throw new ApiError('NOT_FOUND', 404);
  };
  let now = 1_000_000;
  const controller = new PosController(
    api,
    memory(),
    memory(),
    randomUUID,
    undefined,
    undefined,
    () => now,
  );
  controller.state.actor = actor;
  controller['credential'] = { ...actor, session_id: randomUUID(), token: 'a'.repeat(64) };
  await controller.refreshOperations();
  assert.equal(controller.state.serverClockAheadMs, 0);
  assert.deepEqual(controller.state.cloudLink.server, {
    disk_free_bytes: 5 * 1024 ** 3,
    database_bytes: 14 * 1024 ** 2,
  });
  serverAhead = -5 * 60000;
  now += CLOUD_LINK_POLL_MS;
  await controller.refreshOperations();
  assert.equal(controller.state.serverClockAheadMs, -300000);
});
