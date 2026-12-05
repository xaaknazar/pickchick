// «Персонал», slice 3 in the cabinet (cloud 099; docs/operations/backoffice-staff.md «Срез 3»): the
// payloads of pay schemes, payments and meal matches the «Смены» tab sends, and the statement with
// its four columns. Pure functions of workforce-pay-model.ts; synthetic names and ids only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MEAL_MATCH_LABELS,
  MEAL_POLICY_LABELS,
  MEAL_SKIP,
  PAY_TYPE_LABELS,
  STATEMENT_NOTE,
  mealChecksText,
  mealMatchPayload,
  mealPolicyText,
  normalizeBeneficiary,
  overpaid,
  paymentPayload,
  schemePayload,
  schemeText,
  statementCsv,
  statementTotals,
  voidedPayment,
} from '../../apps/backoffice/dist/workforce-pay-model.js';
import { normalizeBeneficiary as serverNormalize } from '../../packages/backoffice-core/dist/workforce.js';

const A = '00000000-0000-4000-8000-00000000000a',
  B = '00000000-0000-4000-8000-00000000000b';

test('a pay scheme payload: each type, the norm only for a salary, the limit only over it', () => {
  assert.deepEqual(
    schemePayload({
      position_code: 'cashier',
      type: 'hourly',
      amount_minor: '1 500',
      meal_policy: 'free',
      effective_from: '2026-11-01',
      norm_hours: '160',
    }),
    {
      position_code: 'cashier',
      type: 'hourly',
      amount_minor: '150000',
      meal_policy: 'free',
      effective_from: '2026-11-01',
    },
  );
  assert.deepEqual(
    schemePayload({
      position_code: 'manager',
      type: 'salary',
      amount_minor: '320000',
      norm_hours: '160',
      meal_policy: 'over_limit',
      meal_limit_minor: '0',
      effective_from: '2026-11-01',
    }),
    {
      position_code: 'manager',
      type: 'salary',
      amount_minor: '32000000',
      norm_hours: 160,
      meal_policy: 'over_limit',
      meal_limit_minor: '0',
      effective_from: '2026-11-01',
    },
  );
  const base = {
    position_code: 'fryer',
    type: 'shift',
    amount_minor: '8000',
    meal_policy: 'free',
    effective_from: '2026-11-01',
  };
  for (const [change, message] of [
    [{ position_code: '' }, /должность/],
    [{ type: 'piece' }, /тип оплаты/],
    [{ amount_minor: '0' }, /больше нуля/],
    [{ type: 'salary', norm_hours: '0' }, /норму часов/],
    [{ type: 'salary', norm_hours: '160.5' }, /норму часов/],
    [{ meal_policy: 'over_limit', meal_limit_minor: 'abc' }, /сумму/],
    [{ effective_from: '' }, /дату начала/],
  ])
    assert.throws(() => schemePayload({ ...base, ...change }), message);
  assert.equal(
    schemeText({ type: 'salary', amount_minor: '32000000', norm_hours: 160 }).startsWith('Оклад '),
    true,
  );
  assert.match(
    schemeText({ type: 'salary', amount_minor: '32000000', norm_hours: 160 }),
    /за 160 ч$/,
  );
  assert.match(schemeText({ type: 'shift', amount_minor: '800000' }), /^За смену /);
  assert.equal(mealPolicyText({ meal_policy: 'full' }), 'Удерживать полностью');
  assert.match(
    mealPolicyText({ meal_policy: 'over_limit', meal_limit_minor: '100000' }),
    /^Удерживать сверх .* за смену$/,
  );
  assert.deepEqual(Object.keys(PAY_TYPE_LABELS), ['hourly', 'shift', 'salary']);
  assert.deepEqual(Object.keys(MEAL_POLICY_LABELS), ['free', 'full', 'over_limit']);
});

test('a payment: new ones are active and never in the future; voiding keeps everything else', () => {
  const values = {
    employee_id: A,
    date: '2026-11-15',
    kind: 'advance',
    amount_minor: '5000',
    method: 'cash',
    note: '  Аванс ',
  };
  const payment = paymentPayload(values, '2026-12-05');
  assert.deepEqual(payment, {
    employee_id: A,
    date: '2026-11-15',
    kind: 'advance',
    amount_minor: '500000',
    method: 'cash',
    note: 'Аванс',
    status: 'active',
  });
  assert.throws(() => paymentPayload({ ...values, date: '2026-12-06' }, '2026-12-05'), /будущей/);
  assert.throws(() => paymentPayload({ ...values, employee_id: '' }, '2026-12-05'), /сотрудника/);
  assert.throws(() => paymentPayload({ ...values, method: 'card' }, '2026-12-05'), /способ/);
  assert.deepEqual(voidedPayment(payment, ' Ошибочная сумма '), {
    ...payment,
    status: 'voided',
    void_reason: 'Ошибочная сумма',
  });
  assert.throws(() => voidedPayment(payment, 'ой'), /причину/);
  assert.throws(() => voidedPayment({ ...payment, status: 'voided' }, 'Ещё раз'), /уже/);
});

test('a meal match: the text as the server normalizes it; «не удерживать» has no person', () => {
  for (const text of ['  Синтетическая   АЛИЯ ', 'Ёлка\tСинтетическая', '', null])
    assert.equal(normalizeBeneficiary(text), serverNormalize(text));
  assert.deepEqual(mealMatchPayload('2026-11-01', ' Гость  Синтетический', MEAL_SKIP), {
    month: '2026-11-01',
    beneficiary: 'гость синтетический',
    employee_id: null,
  });
  assert.deepEqual(mealMatchPayload('2026-11-01', 'Гость', B).employee_id, B);
  assert.throws(() => mealMatchPayload('2026-11-01', 'Гость', ''), /Не удерживать/);
  assert.deepEqual(Object.keys(MEAL_MATCH_LABELS).sort(), [
    'ambiguous',
    'auto',
    'manual',
    'none',
    'skip',
  ]);
  assert.match(
    mealChecksText([
      { order_id: A, display_number: 12, business_date: '2026-11-03', net_minor: '180000' },
    ]),
    /^№ 12 от 03\.11\.2026: /,
  );
});

test('the statement: four columns, totals, overpayment and the CSV marked for the accountant', () => {
  const line = (employee, accrued, withheld, meals, paid) => ({
    employee_id: employee,
    payroll_id: null,
    status: null,
    base_minor: accrued,
    bonus_minor: '0',
    additions_minor: '0',
    accrued_minor: accrued,
    meals_minor: meals,
    deductions_minor: String(BigInt(withheld) - BigInt(meals)),
    withheld_minor: withheld,
    paid_minor: paid,
    payments: paid === '0' ? 0 : 1,
    to_pay_minor: String(BigInt(accrued) - BigInt(withheld) - BigInt(paid)),
    meal_checks: [],
  });
  const lines = [
    line(A, '1200000', '150000', '150000', '500000'),
    line(B, '0', '0', '0', '300000'),
  ];
  assert.deepEqual(statementTotals(lines), {
    accrued_minor: '1200000',
    withheld_minor: '150000',
    paid_minor: '800000',
    to_pay_minor: '250000',
  });
  assert.equal(overpaid(lines[0]), false);
  assert.equal(overpaid(lines[1]), true);
  const rows = statementCsv('2026-11-01', lines, (id) =>
    id === A ? 'Синтетическая Алия' : 'Синтетический Ерлан',
  );
  assert.equal(STATEMENT_NOTE, 'до проверки бухгалтером');
  assert.deepEqual(rows[0], ['Расчётная ведомость за 11.2026, до проверки бухгалтером']);
  assert.deepEqual(rows[1], [
    'Сотрудник',
    'Начислено',
    'Удержано',
    'Из них питание',
    'Выплачено',
    'К выплате',
  ]);
  assert.equal(rows.length, 5);
  assert.equal(rows[3][0], 'Синтетический Ерлан');
  assert.match(rows[3][5], /^-3/);
  assert.equal(rows[4][0], 'Итого');
  // No long dashes in what the person reads.
  assert.doesNotMatch(JSON.stringify(rows), /[–—]/);
});
