// «Персонал», slice 3 (cloud 099; docs/operations/backoffice-staff.md «Срез 3»): pay by position,
// staff meals, payments and the statement, without a database. The store over PostgreSQL is
// tests/integration/workforce-pay-cloud.test.mjs. Synthetic names and ids only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  MealMatch,
  PayScheme,
  WorkPayment,
  WorkforceRequest,
  calculateWorkforce,
  normalizeBeneficiary,
} from '../dist/workforce.js';
import {
  MIGRATION_099,
  migrateWorkforcePay,
  parseArguments,
} from '../../../infra/staging/workforce-pay-owner.mjs';

const MONTH = '2026-11-01';
const MIGRATIONS = fileURLToPath(new URL('../../../db/cloud/migrations/', import.meta.url));
let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const A = uuid(),
  B = uuid(),
  C = uuid();
const record = (kind, payload) => ({ id: uuid(), kind, revision: 1, payload });
const at = (day, time) => `2026-11-${day}T${time}:00+05:00`;
const time = (employee, day, from = '09:00', to = '17:00', status = 'approved') =>
  record('time', {
    employee_id: employee,
    date: `2026-11-${day}`,
    status,
    attendance: 'worked',
    intervals: [{ start: at(day, from), end: at(day, to) }],
    source_event_ids: [],
    note: 'Проверено по журналу',
  });
const hours = (employee, day, h, status = 'approved') =>
  record('time', {
    employee_id: employee,
    date: `2026-11-${day}`,
    status,
    attendance: 'worked',
    intervals: [],
    paid_duration_ms: h * 3600000,
    source_event_ids: [],
    note: 'Часы из табеля',
  });
/** `count` approved days of `h` hours from day `first` (a day takes at most 24 h). */
const days = (employee, first, count, h) =>
  Array.from({ length: count }, (_, i) => hours(employee, String(first + i).padStart(2, '0'), h));
const rate = (employee, hourly_minor, effective_date = '2026-11-01') =>
  record('rate', { employee_id: employee, hourly_minor, effective_date });
const scheme = (position_code, type, amount_minor, extra = {}) =>
  record('pay_scheme', {
    position_code,
    type,
    amount_minor,
    meal_policy: 'free',
    effective_from: '2026-11-01',
    ...(type === 'salary' ? { norm_hours: 160 } : {}),
    ...extra,
  });
const card = (id, name, position_code, extra = {}) => ({
  id,
  payload: { name, role: 'cook', active: true, note: '', position_code, ...extra },
});
const employees = [
  card(A, 'Синтетическая Алия', 'cashier'),
  card(B, 'Синтетический Ерлан', 'fryer'),
  card(C, 'Синтетический Данияр', 'manager'),
];
const sale = (beneficiary, business_date, total_minor, refunded_minor = '0', display = 1) => ({
  order_id: uuid(),
  display_number: display,
  sold_at: `${business_date}T06:00:00.000Z`,
  business_date,
  beneficiary,
  total_minor,
  refunded_minor,
});
const lineOf = (result, employee) => result.lines.find((l) => l.employee_id === employee);
const rowOf = (result, employee) => result.statement.find((l) => l.employee_id === employee);

test('hourly rates only: exactly as before 099, with or without cards and meals', () => {
  const records = [rate(A, '100000'), time(A, '02'), time(A, '03', '22:00', '23:30')];
  const before = calculateWorkforce(MONTH, records);
  const after = calculateWorkforce(MONTH, records, { employees, meals: [] });
  for (const key of ['total_minor', 'issues', 'payroll'])
    assert.deepEqual(after[key], before[key], key);
  assert.equal(before.total_minor, '950000');
  assert.equal(lineOf(after, A).base_minor, '950000');
  assert.equal(lineOf(after, A).shift_minor, '0');
  assert.equal(lineOf(after, A).salary_minor, '0');
  // One rounding per employee and month: 3 x 20 min at 1,00 ₸/h is 1 ₸, not 3 x 0,33.
  const odd = calculateWorkforce(MONTH, [
    rate(A, '100'),
    time(A, '04', '09:00', '09:20'),
    time(A, '05', '09:00', '09:20'),
    time(A, '06', '09:00', '09:20'),
  ]);
  assert.equal(lineOf(odd, A).base_minor, '100');
  // Without a rate and without a scheme: the same warning as before.
  assert.deepEqual(
    calculateWorkforce(MONTH, [time(A, '02')], { employees }).issues.map((i) => i.code),
    ['MISSING_RATE'],
  );
});

test('the own hourly rate wins over the scheme of the position; hourly scheme otherwise', () => {
  const records = [
    scheme('cashier', 'hourly', '150000'),
    rate(A, '100000', '2026-11-10'),
    time(A, '02'),
    time(A, '12'),
  ];
  const result = calculateWorkforce(MONTH, records, { employees });
  // 8 h at the scheme (before the own rate starts) + 8 h at the own rate.
  assert.equal(lineOf(result, A).base_minor, String(8 * 150000 + 8 * 100000));
  assert.deepEqual(result.issues, []);
  // Without cards the position is unknown: the scheme cannot apply.
  assert.equal(
    calculateWorkforce(MONTH, records).issues.filter((i) => i.code === 'MISSING_RATE').length,
    1,
  );
});

test('shift: the amount per approved worked day; drafts and voided days are not paid', () => {
  const records = [
    scheme('fryer', 'shift', '800000'),
    time(B, '02'),
    hours(B, '03', 11),
    time(B, '04', '09:00', '17:00', 'draft'),
    time(B, '05', '09:00', '17:00', 'voided'),
  ];
  const result = calculateWorkforce(MONTH, records, { employees });
  const line = lineOf(result, B);
  assert.equal(line.shift_days, 2);
  assert.equal(line.shift_minor, '1600000');
  assert.equal(line.base_minor, '1600000');
  assert.deepEqual(
    result.issues.map((i) => i.code),
    ['UNAPPROVED_TIME'],
  );
  // A later scheme of the position applies from its date; the own rate wins on its days.
  const later = calculateWorkforce(
    MONTH,
    [
      ...records,
      scheme('fryer', 'shift', '900000', { effective_from: '2026-11-10' }),
      time(B, '11'),
      rate(B, '50000', '2026-11-20'),
      time(B, '21', '10:00', '12:00'),
    ],
    { employees },
  );
  assert.equal(lineOf(later, B).shift_minor, '2500000');
  assert.equal(lineOf(later, B).base_minor, String(2500000 + 2 * 50000));
  // Two schemes of one position on one date are refused.
  assert.throws(
    () => calculateWorkforce(MONTH, [...records, scheme('fryer', 'shift', '1')], { employees }),
    { code: 'CONFLICT' },
  );
});

test('salary: in proportion to approved hours against the norm, never above the salary', () => {
  const salary = scheme('manager', 'salary', '32000000');
  const under = calculateWorkforce(MONTH, [salary, ...days(C, 2, 10, 8)], { employees });
  assert.equal(lineOf(under, C).salary_minor, '16000000');
  const capped = calculateWorkforce(
    MONTH,
    [salary, ...Array.from({ length: 20 }, (_, i) => hours(C, String(i + 2).padStart(2, '0'), 9))],
    { employees },
  );
  assert.equal(lineOf(capped, C).seconds, 180 * 3600);
  assert.equal(lineOf(capped, C).salary_minor, '32000000');
  // Rounded half up once: 1 h of 160 of 1,00 ₸ is 0,625 tiyn -> 1 tiyn.
  const tiny = calculateWorkforce(MONTH, [scheme('manager', 'salary', '100'), hours(C, '02', 1)], {
    employees,
  });
  assert.equal(lineOf(tiny, C).salary_minor, '1');
  // Two salary schemes in one month: the shares add up, capped at one salary.
  const changed = calculateWorkforce(
    MONTH,
    [
      salary,
      scheme('manager', 'salary', '48000000', { effective_from: '2026-11-16', norm_hours: 80 }),
      ...days(C, 2, 10, 8),
      ...days(C, 17, 5, 8),
    ],
    { employees },
  );
  // 80/160 of 320 000 + 40/80 of 480 000 = 160 000 + 240 000; total share 1.0.
  assert.equal(lineOf(changed, C).salary_minor, '40000000');
  assert.throws(() => PayScheme.parse({ ...salary.payload, norm_hours: undefined }));
  assert.throws(() => PayScheme.parse({ ...salary.payload, type: 'hourly' }));
});

test('meals: grouped by normalized «Кому», auto match to one active card, policies, refunds', () => {
  const meals = [
    sale('  синтетическая   АЛИЯ ', '2026-11-02', '200000', '0', 1),
    sale('Синтетическая Алия', '2026-11-02', '150000', '50000', 2),
    sale('Синтетическая Алия', '2026-11-07', '100000', '0', 3),
    sale('Синтетический Ерлан', '2026-11-02', '90000', '90000', 4),
    sale('Синтетический Ерлан', '2026-11-03', '120000', '0', 5),
    sale('Гость без карточки', '2026-11-03', '50000', '0', 6),
    sale(null, '2026-11-04', '30000', '0', 7),
  ];
  const base = [rate(A, '100000'), rate(B, '100000'), time(A, '02'), time(B, '03')];
  const free = calculateWorkforce(MONTH, base, { employees, meals });
  const alia = free.meals.groups.find((g) => g.beneficiary === 'синтетическая алия');
  assert.equal(alia.match, 'auto');
  assert.equal(alia.employee_id, A);
  assert.equal(alia.total_minor, '400000');
  assert.deepEqual(alia.texts, ['синтетическая   АЛИЯ', 'Синтетическая Алия']);
  // A fully refunded sale is no meal.
  const erlan = free.meals.groups.find((g) => g.beneficiary === 'синтетический ерлан');
  assert.deepEqual(
    erlan.checks.map((c) => c.display_number),
    [5],
  );
  assert.deepEqual(
    free.meals.groups.filter((g) => g.match === 'none').map((g) => g.beneficiary),
    ['', 'гость без карточки'],
  );
  assert.equal(free.meals.unresolved, 2);
  // `free` (no scheme or the default) withholds nothing and adds no statement row.
  assert.equal(rowOf(free, A).meals_minor, '0');
  // `full` withholds every check; `over_limit` what is above the limit on a worked day.
  const policies = [
    ...base,
    scheme('cashier', 'hourly', '1', { meal_policy: 'full' }),
    scheme('fryer', 'hourly', '1', { meal_policy: 'over_limit', meal_limit_minor: '100000' }),
  ];
  const result = calculateWorkforce(MONTH, policies, { employees, meals });
  assert.equal(rowOf(result, A).meals_minor, '400000');
  assert.deepEqual(
    rowOf(result, A).meal_checks.map((c) => c.display_number),
    [1, 2, 3],
  );
  // Ерлан worked the 3rd: 120 000 - limit 100 000.
  assert.equal(rowOf(result, B).meals_minor, '20000');
  const offDay = calculateWorkforce(MONTH, policies, {
    employees,
    meals: [...meals, sale('Синтетический Ерлан', '2026-11-09', '70000', '0', 8)],
  });
  // On a day without approved work the whole meal is above the limit.
  assert.equal(rowOf(offDay, B).meals_minor, '90000');
  // Without the read of the sales there is no meal block at all.
  assert.equal(calculateWorkforce(MONTH, policies, { employees }).meals, null);
});

test('meals: two active cards of one name are ambiguous; inactive cards never match; manual wins', () => {
  const twins = [
    ...employees,
    card(uuid(), 'Синтетический Ерлан', 'fryer'),
    card(uuid(), 'Синтетическая Алия', 'cashier', { active: false }),
  ];
  const meals = [sale('Синтетический Ерлан', '2026-11-03', '120000')];
  const result = calculateWorkforce(MONTH, [], { employees: twins, meals });
  assert.equal(result.meals.groups[0].match, 'ambiguous');
  assert.equal(result.meals.groups[0].candidates.length, 2);
  assert.equal(result.meals.groups[0].employee_id, null);
  const alia = calculateWorkforce(MONTH, [], {
    employees: twins,
    meals: [sale('Синтетическая Алия', '2026-11-03', '1000')],
  });
  assert.equal(alia.meals.groups[0].match, 'auto');
  const policies = [scheme('fryer', 'hourly', '1', { meal_policy: 'full' })];
  const manual = record('meal_match', {
    month: MONTH,
    beneficiary: 'синтетический ерлан',
    employee_id: B,
  });
  const matched = calculateWorkforce(MONTH, [...policies, manual], { employees: twins, meals });
  assert.equal(matched.meals.groups[0].match, 'manual');
  assert.equal(matched.meals.groups[0].match_id, manual.id);
  assert.equal(rowOf(matched, B).meals_minor, '120000');
  assert.equal(matched.meals.unresolved, 0);
  // «Не удерживать»: matched to nobody, nothing withheld, resolved.
  const skip = record('meal_match', { ...manual.payload, employee_id: null });
  const skipped = calculateWorkforce(MONTH, [...policies, skip], { employees: twins, meals });
  assert.equal(skipped.meals.groups[0].match, 'skip');
  assert.equal(skipped.meals.unresolved, 0);
  assert.equal(skipped.statement.length, 0);
  // A match of another month does not apply.
  const other = record('meal_match', { ...manual.payload, month: '2026-10-01' });
  assert.equal(
    calculateWorkforce(MONTH, [...policies, other], { employees: twins, meals }).meals.groups[0]
      .match,
    'ambiguous',
  );
  assert.equal(normalizeBeneficiary('  Ерлан \t Синтетический '), 'ерлан синтетический');
  assert.throws(() => MealMatch.parse({ ...manual.payload, beneficiary: 'Ерлан' }));
});

test('statement: accrued - withheld - paid; payments of the month only; overpayment negative', () => {
  const payroll = record('payroll', {
    employee_id: A,
    month: MONTH,
    status: 'approved',
    base_override_minor: null,
    note: 'Проверено управляющим',
    items: [
      { name: 'Доплата', effect: 'addition', amount_minor: '50000' },
      { name: 'Удержание', effect: 'deduction', amount_minor: '30000' },
    ],
  });
  const bonus = record('bonus', {
    employee_id: A,
    month: MONTH,
    name: 'KPI',
    target: 'План',
    actual: 'Факт',
    evidence: 'Отчёт продаж',
    amount_minor: '100000',
    status: 'approved',
  });
  const payment = (employee, date, amount_minor, extra = {}) =>
    record('payment', {
      employee_id: employee,
      date,
      kind: 'advance',
      amount_minor,
      method: 'cash',
      note: '',
      status: 'active',
      ...extra,
    });
  const records = [
    rate(A, '100000'),
    time(A, '02'),
    payroll,
    bonus,
    scheme('cashier', 'hourly', '1', { meal_policy: 'full' }),
    payment(A, '2026-11-15', '300000'),
    payment(A, '2026-11-16', '999999', { status: 'voided', void_reason: 'Ошибочная сумма' }),
    payment(A, '2026-12-01', '777777'),
    // Paid more than accrued: an overpayment.
    payment(B, '2026-11-20', '500000', { kind: 'salary', method: 'bank' }),
  ];
  const result = calculateWorkforce(MONTH, records, {
    employees,
    meals: [sale('Синтетическая Алия', '2026-11-02', '20000')],
  });
  const a = rowOf(result, A);
  assert.deepEqual(
    {
      accrued: a.accrued_minor,
      withheld: a.withheld_minor,
      meals: a.meals_minor,
      paid: a.paid_minor,
      payments: a.payments,
      to_pay: a.to_pay_minor,
      payroll: a.payroll_id,
      status: a.status,
    },
    {
      accrued: String(800000 + 100000 + 50000),
      withheld: String(20000 + 30000),
      meals: '20000',
      paid: '300000',
      payments: 1,
      to_pay: String(950000 - 50000 - 300000),
      payroll: payroll.id,
      status: 'approved',
    },
  );
  const b = rowOf(result, B);
  assert.equal(b.accrued_minor, '0');
  assert.equal(b.to_pay_minor, '-500000');
  assert.equal(b.status, null);
  // The old payroll line keeps its own total (no meals, no payments).
  assert.equal(result.payroll[0].total_minor, String(800000 + 100000 + 50000 - 30000));
  assert.throws(() => WorkPayment.parse({ ...records[5].payload, status: 'voided' }));
  assert.throws(() => WorkPayment.parse({ ...records[5].payload, void_reason: 'Без статуса' }));
});

test('commands: a payment is never deleted; the new kinds are saved like the others', () => {
  const request = (command) => ({
    request_id: uuid(),
    reason: 'Синтетическая проверка',
    command,
  });
  const del = (kind) =>
    WorkforceRequest.safeParse(request({ type: 'delete', kind, id: uuid(), expected_revision: 1 }))
      .success;
  assert.equal(del('payment'), false);
  assert.equal(del('pay_scheme'), true);
  assert.equal(del('meal_match'), true);
  for (const kind of ['pay_scheme', 'payment', 'meal_match'])
    assert.equal(
      WorkforceRequest.safeParse(
        request({ type: 'save', kind, id: uuid(), expected_revision: 0, payload: {} }),
      ).success,
      true,
    );
});

function ledger(upTo, missing = []) {
  const rows = readdirSync(MIGRATIONS)
    .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f) && f < upTo && !missing.includes(f))
    .sort()
    .map((version) => ({
      version,
      scope: 'cloud',
      checksum: createHash('sha256')
        .update(readFileSync(MIGRATIONS + version, 'utf8'))
        .digest('hex'),
    }));
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      if (/^SELECT version,checksum,scope FROM schema_migrations/.test(sql)) return { rows };
      queries.push(params ? params[0] : sql.slice(0, 40));
      return { rows: [] };
    },
  };
}

test('deploy-099: only 099 pending (078/083 tolerated), 098 applied, never twice', async () => {
  const ok = ledger(MIGRATION_099);
  assert.deepEqual(await migrateWorkforcePay(ok, MIGRATIONS), [MIGRATION_099]);
  assert.deepEqual(
    ok.queries.filter((q) => /^\d{3}_/.test(q)),
    [MIGRATION_099],
  );
  const tolerated = ledger(MIGRATION_099, [
    '078_cloud_app_splash.sql',
    '083_cloud_webkassa_receipts.sql',
  ]);
  assert.deepEqual(await migrateWorkforcePay(tolerated, MIGRATIONS), [MIGRATION_099]);
  for (const [client, error] of [
    [ledger(MIGRATION_099, ['098_cloud_pos_attendance.sql']), /098 is not applied/],
    [ledger(MIGRATION_099, ['097_cloud_pos_staff_roster.sql']), /Unexpected pending/],
    [ledger('100'), /Already deployed/],
  ]) {
    await assert.rejects(migrateWorkforcePay(client, MIGRATIONS), error);
    assert.deepEqual(client.queries, []);
  }
  const changed = ledger(MIGRATION_099);
  const rows = (await changed.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  rows[rows.length - 1].checksum = '0'.repeat(64);
  await assert.rejects(migrateWorkforcePay(changed, MIGRATIONS), /Changed migration/);
  assert.deepEqual(parseArguments(['inspect-099']), { command: 'inspect-099' });
  assert.deepEqual(parseArguments(['deploy-099']), { command: 'deploy-099' });
  assert.throws(() => parseArguments(['deploy-099', '--force']));
  assert.throws(() => parseArguments(['grants', 'on']));
});
