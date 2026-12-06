// «ПИН для кассы» and «Состав кассы» (stage 5 «Персонал», owner 05.12.2026, cloud 097): the
// cabinet side, pure, no browser. The status read GET .../ops/staff-roster?delivery=status, the
// commands staff_pin_set / staff_pin_clear, the PIN checks, the roster line, the proxy allowlists,
// and that a PIN command never reaches the session storage. Synthetic values only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { allowedPath, reasonMessage } from '../../apps/backoffice/dist/api.js';
import { allowed } from '../../apps/backoffice/server.mjs';
import {
  OperationsModel,
  RIGHTS_TEXT,
  commandPermission,
} from '../../apps/backoffice/dist/operations-model.js';
import { auditAction } from '../../apps/backoffice/dist/audit-model.js';
import {
  ROSTER_REJECTIONS,
  STAFF_PIN_PERMISSION,
  STAFF_PIN_REASONS,
  hasPin,
  pinAllowed,
  pinClearCommand,
  pinDigits,
  pinDone,
  pinProblem,
  pinSetCommand,
  pinState,
  rosterLine,
  staffRosterStatus,
} from '../../apps/backoffice/dist/staff-pins-model.js';

const BRANCH = randomUUID();
const A = randomUUID();
const B = randomUUID();
const LONG_DASH = /[–—]/;
const answer = (delivery, extra = {}) => ({
  schema_version: 1,
  branch_id: BRANCH,
  version: 3,
  roster_id: randomUUID(),
  created_at: '2026-12-05T08:00:00.000Z',
  staff_count: 2,
  pins_in_roster: 1,
  delivery: {
    state: 'published',
    reason: null,
    delivered_at: null,
    recorded_at: null,
    applied_version: null,
    applied_at: null,
    ...delivery,
  },
  pins: [
    { employee_id: A, pin_set: true, changed_at: '2026-12-05T08:00:00.000Z' },
    { employee_id: B, pin_set: false, changed_at: '2026-12-05T08:01:00.000Z' },
  ],
  delivery_enabled: true,
  can_edit: true,
  ...extra,
});

test('status: the answer of this branch only, PIN set or not per card', () => {
  const s = staffRosterStatus(answer({}), BRANCH);
  assert.equal(s.version, 3);
  assert.equal(pinState(s, A), 'задан');
  assert.equal(pinState(s, B), 'не задан');
  assert.equal(pinState(s, randomUUID()), 'не задан');
  assert.equal(hasPin(s, A.toUpperCase()), true);
  assert.equal(hasPin(s, B), false);
  assert.throws(() => staffRosterStatus(answer({}), randomUUID()), /INVALID_RESPONSE/);
  assert.throws(() => staffRosterStatus(answer({ state: 'other' }), BRANCH), /INVALID_RESPONSE/);
  assert.throws(() => staffRosterStatus({ ...answer({}), pins: null }, BRANCH), /INVALID_RESPONSE/);
});

test('«Состав кассы»: ждёт кассу, на кассе с ..., the rejection in words, no long dashes', () => {
  const none = rosterLine(
    staffRosterStatus(answer({ state: 'none' }, { version: null, staff_count: 0 }), BRANCH),
  );
  assert.match(none, /ещё не отправлялся/);
  const waiting = rosterLine(staffRosterStatus(answer({}), BRANCH));
  assert.match(waiting, /^Версия 3: 2 чел\. с доступом к кассе, ПИН задан у 1\. Ждёт кассу\.$/);
  const delivered = rosterLine(
    staffRosterStatus(
      answer({
        state: 'delivered',
        delivered_at: '2026-12-05T08:02:00.000Z',
        applied_version: 2,
        applied_at: '2026-12-05T07:00:00.000Z',
      }),
      BRANCH,
    ),
  );
  assert.match(
    delivered,
    /Ждёт кассу: сервер точки уже забрал состав\. Сейчас на кассе версия 2 с 05\.12 12:00\./,
  );
  const applied = rosterLine(
    staffRosterStatus(
      answer({ state: 'applied', applied_version: 3, applied_at: '2026-12-05T09:30:00.000Z' }),
      BRANCH,
    ),
  );
  assert.match(applied, /На кассе с 05\.12 14:30\.$/);
  const rejected = rosterLine(
    staffRosterStatus(
      answer({ state: 'rejected', reason: 'PIN_CONFLICT', applied_version: 2 }),
      BRANCH,
    ),
  );
  assert.match(rejected, /Касса не приняла состав: один из ПИН уже занят/);
  assert.match(rejected, /На кассе остаётся версия 2\.$/);
  const unknown = rosterLine(
    staffRosterStatus(answer({ state: 'rejected', reason: 'NEW_EDGE_CODE' }), BRANCH),
  );
  assert.match(unknown, /Касса не приняла состав: NEW_EDGE_CODE\./);
  for (const line of [none, waiting, delivered, applied, rejected])
    assert.equal(LONG_DASH.test(line), false, line);
});

test('PIN form: 4 digits typed twice, digits only, messages never repeat the PIN', () => {
  assert.equal(pinProblem('4821', '4821'), null);
  for (const [pin, again] of [
    ['482', '482'],
    ['48211', '48211'],
    ['48a1', '48a1'],
    ['', ''],
  ])
    assert.equal(pinProblem(pin, again), 'ПИН - ровно 4 цифры.');
  assert.equal(pinProblem('4821', '4812'), 'ПИН и подтверждение не совпадают.');
  assert.equal(pinDigits('48 2-1 9'), '4821');
  assert.equal(pinDigits('abc'), '');
  assert.deepEqual(pinSetCommand(A, '4821'), {
    type: 'staff_pin_set',
    employee_id: A,
    pin: '4821',
  });
  assert.deepEqual(pinClearCommand(A), { type: 'staff_pin_clear', employee_id: A });
  for (const kind of ['set', 'change', 'clear']) assert.doesNotMatch(pinDone(kind), /\d{4}/);
  assert.equal(pinAllowed({ active: true, pos_access: 'cashier' }), true);
  assert.equal(pinAllowed({ active: true, pos_access: 'shift_manager' }), true);
  assert.equal(pinAllowed({ active: true, pos_access: 'none' }), false);
  assert.equal(pinAllowed({ active: false, pos_access: 'cashier' }), false);
  assert.equal(pinAllowed({ active: true, deleted: true, pos_access: 'cashier' }), false);
  for (const reason of Object.values(STAFF_PIN_REASONS)) assert.ok(reason.trim().length >= 3);
});

test('rights, audit and refusals in Russian, without «тест» and long dashes', () => {
  assert.equal(STAFF_PIN_PERMISSION, 'staff.pin');
  assert.equal(commandPermission(pinSetCommand(A, '4821')), 'staff.pin');
  assert.equal(commandPermission(pinClearCommand(A)), 'staff.pin');
  assert.ok(RIGHTS_TEXT['staff.pin']);
  assert.deepEqual(auditAction('staff_pin_set'), {
    section: 'Сотрудники',
    text: 'ПИН для кассы задан или сменён',
  });
  assert.deepEqual(auditAction('staff_pin_clear'), {
    section: 'Сотрудники',
    text: 'ПИН для кассы сброшен',
  });
  const texts = [
    RIGHTS_TEXT['staff.pin'],
    ...Object.values(ROSTER_REJECTIONS),
    ...Object.values(STAFF_PIN_REASONS),
  ];
  for (const reason of [
    'STAFF_PIN_TAKEN',
    'STAFF_PIN_NO_ACCESS',
    'STAFF_ROSTER_LIMIT',
    'STAFF_ROSTER_READ_ONLY',
  ]) {
    assert.ok(reasonMessage(reason), reason);
    texts.push(reasonMessage(reason));
  }
  for (const t of texts) {
    assert.equal(LONG_DASH.test(t), false, t);
    assert.doesNotMatch(t, /тест/i);
  }
});

test('UI sources: no long dashes, no «тест» in the PIN strings', async () => {
  for (const file of ['staff-pins-model.ts', 'workforce.ts']) {
    const source = await readFile(
      new URL(`../../apps/backoffice/src/${file}`, import.meta.url),
      'utf8',
    );
    const pins = source
      .split('\n')
      .filter((l) => /ПИН|Состав кассы|касс/.test(l))
      .join('\n');
    assert.equal(LONG_DASH.test(pins), false, file);
    assert.doesNotMatch(pins, /тест/i, file);
  }
});

test('proxy allowlists: ops/staff-roster with delivery=status only', () => {
  const ops = `operations/branches/${BRANCH}/ops/staff-roster`;
  assert.equal(allowedPath(ops), true);
  assert.equal(allowedPath(`${ops}?delivery=status`), true);
  assert.equal(allowedPath(`${ops}?delivery=other`), false);
  assert.equal(allowedPath(`${ops}?delivery=status&x=1`), false);
  const server = `/v1/admin/backoffice/branches/${BRANCH}/ops/staff-roster`;
  assert.equal(allowed('GET', server), true);
  assert.equal(allowed('GET', `${server}?delivery=status`), true);
  assert.equal(allowed('GET', `${server}?delivery=status&delivery=status`), false);
  assert.equal(allowed('POST', `${server}?delivery=status`), false);
});

test('a PIN command is sent once and never written to the session storage', async () => {
  const writes = [];
  const store = {
    getItem: () => null,
    setItem: (k, v) => writes.push([k, v]),
    removeItem: () => {},
  };
  const bodies = [];
  const api = async (path, request) => {
    if (request?.method === 'POST') {
      bodies.push(request.body);
      return { employee_id: A, pin_set: true, changed: true, revision: 1, roster: null };
    }
    return {
      schema_version: 1,
      branch_id: BRANCH,
      role: 'manager',
      permissions: ['reports.read', 'staff.pin'],
      records: [],
      audit: [],
      catalog_audit: [],
      documents: [],
      publications: [],
      metrics: {},
      capabilities: { staff_roster: true },
      cashier_shifts: [],
      cashier_orders: [],
      kitchen: [],
      guests: [],
      stop_list: [],
      cashier_metrics: {},
    };
  };
  const model = new OperationsModel(api, store, () => {});
  model.actor = 'actor';
  model.branch = BRANCH;
  model.data = { role: 'manager', permissions: ['reports.read', 'staff.pin'] };
  const ok = await model.executeSecret(pinSetCommand(A, '4821'), STAFF_PIN_REASONS.set);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].command.pin, '4821');
  assert.match(bodies[0].request_id, /^[0-9a-f-]{36}$/);
  for (const [, value] of writes) assert.doesNotMatch(String(value), /4821/);
  assert.equal(model.pending, null);
  assert.equal(typeof ok, 'boolean');
  // Without the right the command is not sent at all.
  model.data = { role: 'manager', permissions: ['reports.read'] };
  await assert.rejects(model.executeSecret(pinSetCommand(A, '4821'), STAFF_PIN_REASONS.set), {
    code: 'FORBIDDEN',
  });
  assert.equal(bodies.length, 1);
});
