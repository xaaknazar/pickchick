import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DevicesModel, deviceStatus } from '../../apps/backoffice/dist/devices-model.js';
import { ApiError, allowedPath } from '../../apps/backoffice/dist/api.js';
const snapshot = (branch) => ({
  branch_id: branch,
  role: 'manager',
  devices: [],
  as_of: new Date().toISOString(),
});
test('late scope response cannot show another branch code or mutate fresh state', async () => {
  const branch = randomUUID(),
    other = randomUUID(),
    actor = randomUUID();
  let complete;
  const model = new DevicesModel(
    async (path, req) =>
      req
        ? new Promise((r) => {
            complete = r;
          })
        : snapshot(path.split('/')[1]),
    () => {},
  );
  await model.load(actor, branch);
  const pending = model.issue({ name: 'Board', mode: 'display', reason: 'Synthetic' });
  await model.load(actor, other);
  complete({
    code: 'a'.repeat(32).match(/.{4}/g).join('-'),
    device_id: randomUUID(),
    command_id: randomUUID(),
    expires_at: new Date(Date.now() + 600000).toISOString(),
  });
  assert.equal(await pending, false);
  assert.equal(model.code, null);
  assert.equal(model.branch, other);
  assert.equal(model.busy, false);
});
test('an unknown issue outcome sends exactly once and keeps no plaintext in persisted state', async () => {
  const branch = randomUUID();
  let sends = 0;
  const model = new DevicesModel(
    async (path, req) => {
      if (!req) return snapshot(branch);
      sends++;
      throw new ApiError('NETWORK');
    },
    () => {},
  );
  await model.load(randomUUID(), branch);
  assert.equal(await model.issue({ name: 'Board', mode: 'display', reason: 'Synthetic' }), false);
  assert.equal(sends, 1);
  assert.equal(model.uncertain, true);
  assert.equal(model.code, null);
  await model.load(model.actor, branch);
  assert.equal(sends, 1);
});
test('read-only actor cannot send; branch route allowlist stays exact', async () => {
  let sends = 0;
  const branch = randomUUID(),
    m = new DevicesModel(
      async () => {
        sends++;
        return { ...snapshot(branch), role: 'analyst' };
      },
      () => {},
    );
  await m.load(randomUUID(), branch);
  await assert.rejects(m.issue({}), { code: 'FORBIDDEN' });
  assert.equal(sends, 1);
  for (const path of [
    'devices',
    'devices/pairing-codes',
    'devices/revoke',
    'devices/' + randomUUID() + '/events',
  ])
    assert.equal(allowedPath(`operations/branches/${branch}/${path}`), true);
  for (const path of [
    'devices/credentials',
    'devices/../commands',
    'devices/pairing-codes?code=secret',
  ])
    assert.equal(allowedPath(`operations/branches/${branch}/${path}`), false);
});
test('edge availability is not misrepresented as browser online status', () => {
  const d = {
    kind: 'display',
    mode: 'display',
    status: 'active',
    paired_at: new Date().toISOString(),
    last_seen_at: new Date().toISOString(),
    command_state: 'paired',
  };
  assert.equal(deviceStatus(d), 'Подключено');
  assert.equal(
    deviceStatus({ ...d, command_action: 'revoke', command_state: 'delivered' }),
    'Отключение ждёт кассу',
  );
});

test('inventory unknown result retries the same request and branch switch clears it', async () => {
  const branch = randomUUID(),
    actor = randomUUID(),
    ids = [];
  let fail = true;
  const m = new DevicesModel(
    async (path, req) => {
      if (!req) return snapshot(path.split('/')[1]);
      ids.push(req.body.request_id);
      if (fail) throw new ApiError('NETWORK');
      return {};
    },
    () => {},
  );
  await m.load(actor, branch);
  const body = { id: randomUUID(), name: 'USB' };
  assert.equal(await m.saveInventory(body), false);
  fail = false;
  assert.equal(await m.saveInventory(body), true);
  assert.equal(ids[0], ids[1]);
  await m.load(actor, randomUUID());
  await m.saveInventory(body);
  assert.notEqual(ids[1], ids[2]);
});

test('online requires fresh application observation and reachable parent; USB is never online', async () => {
  const { deviceConnection } = await import('../../apps/backoffice/dist/devices-model.js');
  const now = Date.now(),
    recent = new Date(now).toISOString();
  const d = {
    kind: 'kitchen',
    mode: 'prep',
    status: 'active',
    paired_at: recent,
    edge_last_seen_at: recent,
    presence: { observed_at: recent, state: 'active', issue: 'none' },
  };
  assert.equal(deviceConnection(d, now).tone, 'good');
  assert.equal(
    deviceConnection({ ...d, edge_last_seen_at: null }, now).label,
    'Состояние неизвестно',
  );
  assert.equal(deviceConnection({ ...d, presence: null }, now).label, 'Связь не проверена');
  assert.equal(deviceConnection(d, now + 100000).tone, 'warning');
  assert.equal(deviceConnection({ ...d, kind: 'usb_tv' }, now).label, 'Без мониторинга');
  assert.equal(deviceConnection({ ...d, status: 'revoked' }, now).label, 'Доступ отключён');
  for (const path of ['devices/inventory', 'devices/' + randomUUID() + '/inventory-events'])
    assert.equal(allowedPath(`operations/branches/${randomUUID()}/${path}`), true);
});

test('failed and expired pairing appear among attention states', async () => {
  const { deviceConnection } = await import('../../apps/backoffice/dist/devices-model.js');
  const now = Date.now(),
    row = {
      kind: 'kitchen',
      mode: 'prep',
      status: 'pending',
      paired_at: null,
      command_action: 'pair',
      command_state: 'rejected',
      code_expires_at: new Date(now + 10000).toISOString(),
    };
  assert.equal(deviceStatus(row, now), 'Касса отклонила команду');
  assert.equal(deviceConnection(row, now).tone, 'warning');
  assert.equal(
    deviceConnection(
      { ...row, command_state: 'applied', code_expires_at: new Date(now - 1).toISOString() },
      now,
    ).tone,
    'warning',
  );
});

test('edge key expiry warns 7 days ahead without any rotation flag', async () => {
  const { deviceConnection } = await import('../../apps/backoffice/dist/devices-model.js');
  const now = Date.parse('2026-10-20T09:00:00Z'),
    day = 86_400_000,
    edge = {
      kind: 'edge',
      status: 'active',
      mode: null,
      last_seen_at: new Date(now).toISOString(),
      key_expires_at: new Date(now + 20 * day).toISOString(),
    };
  assert.equal(deviceConnection(edge, now).label, 'Касса на связи');
  const soon = deviceConnection(
    { ...edge, key_expires_at: new Date(now + 6.5 * day).toISOString() },
    now,
  );
  assert.equal(soon.tone, 'warning');
  assert.equal(soon.label, 'Ключ истекает через 6 дн.');
  assert.match(soon.detail, /приложени/);
  assert.equal(
    deviceConnection({ ...edge, key_expires_at: new Date(now + 7 * day).toISOString() }, now).tone,
    'warning',
  );
  assert.equal(
    deviceConnection({ ...edge, key_expires_at: new Date(now + 3 * 3600_000).toISOString() }, now)
      .label,
    'Ключ истекает сегодня',
  );
  assert.equal(
    deviceConnection({ ...edge, key_expires_at: new Date(now - 1).toISOString() }, now).label,
    'Истёк ключ',
  );
  assert.equal(
    deviceConnection(
      { ...edge, status: 'revoked', key_expires_at: new Date(now + day).toISOString() },
      now,
    ).label,
    'Доступ отключён',
  );
  for (const text of [soon.label, soon.detail]) assert.doesNotMatch(text, /[–—]/);
});
test('«Подключить киоск»: ID and key stay in memory, are checked, and leave once the iPad used them', async () => {
  const branch = randomUUID(),
    device = randomUUID(),
    login = 'ipad-k7m2q9',
    expires_at = new Date(Date.now() + 1_800_000).toISOString();
  let waiting = true,
    answer = { device_id: device, login, password: 'abcd2345efgh6789', expires_at };
  const model = new DevicesModel(
    async (path, req) =>
      req
        ? answer
        : {
            ...snapshot(branch),
            kiosk_pairing_enabled: true,
            devices: [
              {
                id: device,
                name: 'Киоск у входа',
                kind: 'kiosk',
                status: 'active',
                kiosk_pairing: waiting ? { login, expires_at } : null,
              },
            ],
          },
    () => {},
  );
  await model.load(randomUUID(), branch);
  assert.equal(await model.issueKiosk({ name: 'Киоск у входа', reason: 'Новый iPad' }), true);
  assert.deepEqual(model.kiosk, answer);
  waiting = false;
  await model.load(model.actor, branch);
  assert.equal(model.kiosk, null, 'the iPad entered the key: the panel closes');
  answer = { ...answer, password: 'short' };
  assert.equal(await model.issueKiosk({ name: 'Киоск', reason: 'Новый iPad' }), false);
  assert.equal(model.kiosk, null);
  assert.equal(allowedPath(`operations/branches/${branch}/devices/kiosk-pairing`), true);
  assert.equal(allowedPath(`operations/branches/${branch}/devices/kiosk-pairing/x`), false);
});
test('«Киоски на этой точке» (ADR-0019): sends the version on screen; the main point is not switched', async () => {
  const branch = randomUUID();
  const sent = [];
  let kiosk_branch = { primary: false, enabled: false, version: 0, payment_account: null };
  const model = new DevicesModel(
    async (path, req) => {
      if (!req) return { ...snapshot(branch), kiosk_branch };
      sent.push({ path, body: req.body });
      if (req.body.expected_version !== kiosk_branch.version)
        throw new ApiError('CONFLICT', 409, 'KIOSK_BRANCH_VERSION');
      kiosk_branch = {
        ...kiosk_branch,
        enabled: req.body.enabled,
        version: kiosk_branch.version + 1,
        payment_account: { id: randomUUID(), reference: 'kiosk-terminal:' + branch, enabled: true },
      };
      return kiosk_branch;
    },
    () => {},
  );
  await model.load(randomUUID(), branch);
  assert.equal(await model.setKioskBranch(true, 'Новая точка'), true);
  assert.equal(sent[0].path, `branches/${branch}/devices/kiosk-branch`);
  assert.equal(sent[0].body.enabled, true);
  assert.equal(sent[0].body.expected_version, 0);
  assert.match(sent[0].body.request_id, /^[0-9a-f-]{36}$/);
  assert.equal(model.data.kiosk_branch.enabled, true);
  // Changed elsewhere meanwhile: refused, the list is reloaded and the notice stays.
  kiosk_branch = { ...kiosk_branch, version: 5 };
  model.data.kiosk_branch.version = 1;
  assert.equal(await model.setKioskBranch(false, 'Закрываем'), false);
  assert.equal(model.error.reason, 'KIOSK_BRANCH_VERSION');
  assert.equal(model.data.kiosk_branch.version, 5);
  kiosk_branch = { ...kiosk_branch, primary: true };
  await model.load(model.actor, branch);
  await assert.rejects(model.setKioskBranch(false, 'Нельзя'), { message: 'FORBIDDEN' });
  assert.equal(allowedPath(`operations/branches/${branch}/devices/kiosk-branch`), true);
  assert.equal(allowedPath(`operations/branches/${branch}/devices/kiosk-branch/x`), false);
});
test('a waiting kiosk says what to do on the iPad; an expired one asks for new data', async () => {
  const { deviceConnection } = await import('../../apps/backoffice/dist/devices-model.js');
  const d = {
    id: randomUUID(),
    name: 'Киоск',
    kind: 'kiosk',
    status: 'active',
    kiosk_pairing: {
      login: 'ipad-k7m2q9',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    },
  };
  assert.equal(deviceConnection(d).label, 'Ждём ввода на iPad');
  assert.match(deviceConnection(d).detail, /ipad-k7m2q9/);
  assert.equal(deviceConnection(d, Date.now() + 120_000).label, 'Данные для iPad истекли');
});
test('«Добавить кассу»: a desk code is sent as mode pos, kept in memory and leaves once the desk paired', async () => {
  const branch = randomUUID(),
    device = randomUUID(),
    command = randomUUID(),
    expires_at = new Date(Date.now() + 600_000).toISOString(),
    sent = [];
  let state = 'applied';
  const model = new DevicesModel(
    async (path, req) => {
      if (req) {
        sent.push({ path, body: req.body });
        return {
          device_id: device,
          command_id: command,
          code: 'abcd-'.repeat(7) + 'abcd',
          short_code: '4827',
          expires_at,
        };
      }
      return {
        ...snapshot(branch),
        pairing_enabled: true,
        devices: [
          {
            id: device,
            name: 'Касса 2',
            kind: 'pos',
            status: state === 'paired' ? 'active' : 'pending',
            mode: 'pos',
            command_id: command,
            command_action: 'pair',
            command_state: state,
            code_expires_at: expires_at,
          },
        ],
      };
    },
    () => {},
  );
  await model.load(randomUUID(), branch);
  assert.equal(await model.issueDesk('Касса 2'), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, `branches/${branch}/devices/pairing-codes`);
  assert.equal(sent[0].body.mode, 'pos');
  assert.equal(sent[0].body.name, 'Касса 2');
  assert.ok(sent[0].body.reason.length >= 3);
  assert.equal(model.code.purpose, 'pos');
  assert.equal(model.code.code, 'abcd-'.repeat(7) + 'abcd');
  assert.equal(model.code.short_code, '4827', '«Код из 4 цифр»: the digits are shown large');
  state = 'paired';
  await model.load(model.actor, branch);
  assert.equal(model.code, null, 'the desk entered the code: it is no longer shown');
});
test('a desk reads as «Касса» with the point server named plainly; an old server asks for an update', async () => {
  const { deviceConnection } = await import('../../apps/backoffice/dist/devices-model.js');
  const { message } = await import('../../apps/backoffice/dist/api.js');
  const now = Date.now(),
    recent = new Date(now).toISOString(),
    desk = {
      kind: 'pos',
      mode: 'pos',
      status: 'pending',
      paired_at: null,
      edge_last_seen_at: recent,
      command_action: 'pair',
      command_state: 'delivered',
      code_expires_at: new Date(now + 60_000).toISOString(),
    };
  assert.equal(deviceStatus(desk, now), 'Ждём сервер точки');
  assert.equal(deviceStatus({ ...desk, command_state: 'applied' }, now), 'Введите код на кассе');
  assert.equal(
    deviceStatus({ ...desk, command_state: 'applied', code_expires_at: recent }, now + 1),
    'Код истёк',
  );
  assert.equal(deviceConnection({ ...desk, command_state: 'rejected' }, now).tone, 'warning');
  const paired = { ...desk, status: 'active', paired_at: recent, command_state: 'paired' };
  assert.equal(deviceStatus(paired, now), 'Подключена');
  assert.deepEqual(
    [deviceConnection(paired, now).label, deviceConnection(paired, now).tone],
    ['Подключена', 'good'],
  );
  assert.equal(
    deviceConnection({ ...paired, edge_last_seen_at: null }, now).label,
    'Состояние неизвестно',
  );
  const revoking = { ...paired, command_action: 'revoke', command_state: 'delivered' };
  assert.equal(deviceStatus(revoking, now), 'Отключение ждёт сервер точки');
  assert.match(deviceConnection(revoking, now).detail, /Сервер точки/);
  assert.equal(deviceStatus({ ...paired, status: 'revoked' }, now), 'Отключена');
  assert.equal(deviceConnection({ ...paired, status: 'revoked' }, now).label, 'Доступ отключён');
  assert.match(
    message(new ApiError('CONFLICT', 409, 'EDGE_UPDATE_REQUIRED')),
    /^Сервер точки нужно обновить/,
  );
  assert.match(
    message(new ApiError('SERVICE_UNAVAILABLE', 503, 'EDGE_UNAVAILABLE')),
    /^На точке нет подключённого сервера\. Сначала должна работать основная касса/,
  );
});
test('background refresh redraws only when what the page shows changed (owner 03.12.2026)', async () => {
  const branch = randomUUID();
  let draws = 0,
    fail = false;
  const model = new DevicesModel(
    async () => {
      if (fail) throw new ApiError('NETWORK');
      return snapshot(branch);
    },
    () => draws++,
  );
  await model.load(randomUUID(), branch);
  assert.equal(draws, 1);
  // Every 3 s the same list comes back with a new as_of: the page is not rebuilt.
  await model.load(model.actor, branch);
  await model.load(model.actor, branch);
  assert.equal(draws, 1);
  fail = true;
  await model.load(model.actor, branch);
  assert.equal(draws, 2);
  fail = false;
  await model.load(model.actor, branch);
  assert.equal(draws, 3);
});
