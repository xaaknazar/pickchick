import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { WorkforceModel, payrollPrintModel } from '../../apps/backoffice/dist/workforce-model.js';
import { ApiError } from '../../apps/backoffice/dist/api.js';
const storage = () => {
  const values = new Map();
  return {
    getItem: (k) => values.get(k) ?? null,
    setItem: (k, v) => values.set(k, v),
    removeItem: (k) => values.delete(k),
  };
};
const snapshot = (branch, month, role = 'manager') => ({
  branch_id: branch,
  month,
  role,
  records: [],
  employees: [],
  audit: [],
  calculation: { lines: [], issues: [], total_minor: '0' },
  period: { closed: false, revision: 0, snapshot: null },
});

test('unknown command result survives reload and replays the same ID; no second command', async () => {
  const branch = randomUUID(),
    actor = randomUUID(),
    store = storage(),
    calls = [];
  let lost = true;
  const api = async (path, request) => {
    if (!request) return snapshot(branch, '2026-09-01');
    calls.push(request.body);
    if (lost) throw new ApiError('NETWORK_ERROR');
    return { id: request.body.command.id, revision: 1 };
  };
  const model = new WorkforceModel(api, store, () => {});
  model.month = '2026-09-01';
  await model.scope(actor, branch);
  const command = {
    type: 'save',
    kind: 'time',
    id: randomUUID(),
    expected_revision: 0,
    payload: {},
  };
  assert.equal(await model.send(command, 'Проверка потерянного ответа'), false);
  assert.ok(model.pending);
  assert.equal(model.writable, false);
  await model.send(command, 'Нельзя отправить второй запрос');
  assert.equal(calls.length, 1);
  const restored = new WorkforceModel(api, store, () => {});
  restored.month = '2026-09-01';
  await restored.scope(actor, branch);
  lost = false;
  assert.equal(await restored.recover(), true);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(restored.pending, null);
  assert.equal(restored.writable, true);
});

test('stale revision errors permit correction; permission/network errors retain uncertain result', async () => {
  const branch = randomUUID(),
    actor = randomUUID();
  let error = new ApiError('CONFLICT', 409);
  const model = new WorkforceModel(
    async (_p, r) => {
      if (r) throw error;
      return snapshot(branch, '2026-09-01');
    },
    storage(),
    () => {},
  );
  model.month = '2026-09-01';
  await model.scope(actor, branch);
  await model.send({ type: 'save' }, 'Исправление записи');
  assert.equal(model.pending, null);
  error = new ApiError('FORBIDDEN', 403);
  await model.send({ type: 'save' }, 'Повторная проверка');
  assert.ok(model.pending);
  await model.scope(actor, randomUUID());
  assert.equal(model.branch, branch);
});

test('read-only actor and broken storage cannot write; wrong month is not accepted', async () => {
  const branch = randomUUID();
  let posts = 0;
  const api = async (_p, r) => {
    if (r) posts++;
    return snapshot(branch, '2026-09-01', 'analyst');
  };
  const model = new WorkforceModel(api, storage(), () => {});
  model.month = '2026-09-01';
  await model.scope(randomUUID(), branch);
  await model.send({}, 'Запрещённая запись');
  assert.equal(posts, 0);
  assert.equal(model.writable, false);
  model.month = '2026-10-01';
  await model.load();
  assert.equal(model.data, null);
  const broken = new WorkforceModel(
    async () => snapshot(branch, '2026-09-01'),
    {
      getItem: () => null,
      setItem: () => {
        throw Error('storage blocked');
      },
      removeItem: () => {},
    },
    () => {},
  );
  broken.month = '2026-09-01';
  await broken.scope(randomUUID(), branch);
  assert.equal(await broken.send({}, 'Не отправлять без журнала'), false);
  assert.equal(broken.writable, false);
});

test('employee edit uses existing employee command with stable receipt', async () => {
  const branch = randomUUID(),
    calls = [];
  const model = new WorkforceModel(
    async (path, r) => {
      if (!r) return snapshot(branch, '2026-09-01');
      calls.push({ path, body: r.body });
      return { id: r.body.command.id };
    },
    storage(),
    () => {},
  );
  model.month = '2026-09-01';
  await model.scope(randomUUID(), branch);
  await model.send(
    { type: 'employee', id: randomUUID(), expected_revision: 0, payload: { name: 'Synthetic' } },
    'Новый сотрудник',
  );
  assert.equal(calls[0].path, `branches/${branch}/commands`);
  assert.equal(calls[0].body.command.type, 'save');
  assert.equal(calls[0].body.command.kind, 'employee');
});

test('payrollPrintModel: A4 payout sheet computes exact BigInt totals and keeps signature column', () => {
  const sheet = payrollPrintModel({
    month: '2026-11-01',
    closed: true,
    rows: [
      {
        employee: 'Алибек',
        base_minor: '15000000',
        bonus_minor: '1500000',
        additions_minor: '500000',
        deductions_minor: '2000000',
        total_minor: '15000000',
        status: 'confirmed',
      },
      {
        employee: 'Дана',
        base_minor: '12000050',
        bonus_minor: '0',
        additions_minor: '0',
        deductions_minor: '500000',
        total_minor: '11500050',
        status: 'paid',
      },
    ],
  });
  assert.equal(sheet.title, 'Платёжная ведомость за 2026-11');
  assert.ok(sheet.meta[0].includes('период закрыт'));
  assert.ok(sheet.meta[1].includes('265 000,50 ₸'));
  assert.equal(sheet.headers.at(-1), 'Подпись');
  assert.deepEqual(sheet.rows[0], [
    '1',
    'Алибек',
    '150 000 ₸',
    '20 000 ₸',
    '20 000 ₸',
    '150 000 ₸',
    'Подтверждено',
    '',
  ]);
  assert.deepEqual(sheet.totals, [
    '',
    'Итого',
    '270 000,50 ₸',
    '20 000 ₸',
    '25 000 ₸',
    '265 000,50 ₸',
    '',
    '',
  ]);
  assert.deepEqual(sheet.signatures, ['Управляющий', 'Бухгалтер']);
  for (const s of [sheet.title, ...sheet.meta, ...sheet.signatures]) assert.doesNotMatch(s, /[—–]/);
});
