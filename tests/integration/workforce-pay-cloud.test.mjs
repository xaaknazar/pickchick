// «Персонал», slice 3 in the cloud (cloud 099; docs/operations/backoffice-staff.md «Срез 3»): pay
// schemes of positions, staff meals from the real cloud_pos_sales rows (received through posSales
// and written as the projection stores them), payments and the statement of the month over
// PostgreSQL; a closed month refuses every new kind until reopened; a cloud before 099 shows none
// of it and refuses the new kinds until workforce-pay-owner.mjs deploy-099. Synthetic names only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { Backoffice, grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import { Workforce } from '../../packages/backoffice-core/dist/workforce-store.js';
import { posSaleReceiptFor, receivePosSales } from '../../packages/pos-order-sync/dist/index.js';
import {
  migrationsUpTo,
  vectorEvent,
  withPosSalesDatabases,
} from '../../packages/pos-order-sync/tests/sales-cloud-fixture.mjs';
import { authFor } from '../helpers/sync.mjs';
import { MIGRATION_099, deployWorkforcePay } from '../../infra/staging/workforce-pay-owner.mjs';

const MONTH = '2026-11-01';
const MIGRATIONS = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
const request = (command, reason = 'Синтетическая проверка начислений') => ({
  request_id: randomUUID(),
  reason,
  command,
});
const at = (day, time) => `2026-11-${day}T${time}:00+05:00`;

/** posSales databases, a manager, three cards with positions and the time sheet. */
const setup = (run, options) =>
  withPosSalesDatabases(async (c) => {
    const manager = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Синтетический управляющий',
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, manager.actor_id, c.branch, 'manager');
    const bo = new Backoffice(c.cloud.pool, true, { staffPositionsEnabled: true });
    const card = async (name, position_code, role = 'cook') => {
      const employee = randomUUID();
      await bo.command(
        manager.token,
        c.branch,
        request({
          type: 'save',
          kind: 'employee',
          id: employee,
          expected_revision: 0,
          payload: { name, role, active: true, note: '', position_code },
        }),
      );
      return employee;
    };
    const alia = await card('Синтетическая Алия', 'cashier', 'cashier');
    const erlan = await card('Синтетический Ерлан', 'fryer');
    const daniyar = await card('Синтетический Данияр', 'manager', 'manager');
    const workforce = new Workforce(c.cloud.pool, true);
    const send = (command, reason) =>
      workforce.command(manager.token, c.branch, request(command, reason));
    const read = (month = MONTH) => workforce.read(manager.token, c.branch, month);
    const save = (kind, payload, id = randomUUID(), expected_revision = 0) =>
      send({ type: 'save', kind, id, expected_revision, payload }).then((r) => ({ ...r, id }));
    const q = async (sql, params) => (await c.cloud.pool.query(sql, params)).rows;
    await run({ ...c, manager, bo, alia, erlan, daniyar, workforce, send, read, save, q });
  }, options);

const day = (employee, d, from = '09:00', to = '17:00') => ({
  employee_id: employee,
  date: `2026-11-${d}`,
  status: 'approved',
  attendance: 'worked',
  intervals: [{ start: at(d, from), end: at(d, to) }],
  source_event_ids: [],
  note: 'Проверено по журналу',
});

/** A staff meal row as the posSales projection stores it (073), straight into the table. */
async function meal(c, { beneficiary, date, total, state = 'paid', number = 50 }) {
  const order = randomUUID();
  await c.q(
    `INSERT INTO cloud_pos_sales(order_id,branch_id,device_id,shift_id,terminal_id,cashier_staff_id,
     display_number,sold_at,business_date,sales_channel,service_mode,revenue_kind,subtotal_minor,
     discount_minor,total_minor,beneficiary,release_id,menu_version,lines,state,voided_at,last_sequence)
     VALUES($1,$2,$3,$4,$4,$4,$5,$6::timestamptz,$6::date,'hall','takeaway','staff_meal',$7,0,$7,$8,
       $4,1,'[]',$9,CASE WHEN $9='voided' THEN $6::timestamptz END,1)`,
    [
      order,
      c.branch,
      c.device,
      randomUUID(),
      number,
      date + 'T12:00:00+05:00',
      total,
      beneficiary,
      state,
    ],
  );
  return order;
}
async function refund(c, order, amount) {
  await c.q(
    `INSERT INTO cloud_pos_refunds(refund_id,order_id,branch_id,kind,amount_minor,reason_code,reason,
     staff_id,approved_by_staff_id,shift_id,created_at)
     VALUES($1,$2,$3,'refund',$4,'other','Синтетический возврат',$1,$1,$1,clock_timestamp())`,
    [randomUUID(), order, c.branch, amount],
  );
}

test('099: schemes, staff meals from cloud_pos_sales, payments and the statement of the month', () =>
  setup(async (c) => {
    const sheet0 = await c.read();
    assert.equal(sheet0.pay_ready, true);
    assert.equal(sheet0.meals_ready, true);
    assert.deepEqual(sheet0.calculation.meals, { groups: [], employees: [], unresolved: 0 });

    // Pay schemes of the three positions.
    const fryer = await c.save('pay_scheme', {
      position_code: 'fryer',
      type: 'shift',
      amount_minor: '800000',
      meal_policy: 'over_limit',
      meal_limit_minor: '100000',
      effective_from: '2026-11-01',
    });
    await c.save('pay_scheme', {
      position_code: 'cashier',
      type: 'hourly',
      amount_minor: '150000',
      meal_policy: 'full',
      effective_from: '2026-11-01',
    });
    await c.save('pay_scheme', {
      position_code: 'manager',
      type: 'salary',
      amount_minor: '32000000',
      norm_hours: 160,
      meal_policy: 'free',
      effective_from: '2026-11-01',
    });
    // One scheme per position and date; position and date of a scheme never change.
    await assert.rejects(
      c.save('pay_scheme', {
        position_code: 'fryer',
        type: 'hourly',
        amount_minor: '1',
        meal_policy: 'free',
        effective_from: '2026-11-01',
      }),
      { code: 'CONFLICT' },
    );
    await assert.rejects(
      c.save(
        'pay_scheme',
        {
          position_code: 'fryer',
          type: 'shift',
          amount_minor: '800000',
          meal_policy: 'free',
          effective_from: '2026-11-02',
        },
        fryer.id,
        1,
      ),
      { code: 'CONFLICT' },
    );
    const [row] = await c.q('SELECT employee_id FROM bo_workforce_records WHERE id=$1', [fryer.id]);
    assert.equal(row.employee_id, null);

    // Approved work: Алия 8 h on the 2nd, Ерлан the 3rd, Данияр 10 days of 8 h.
    await c.save('time', day(c.alia, '02'));
    await c.save('time', day(c.erlan, '03'));
    for (let d = 9; d <= 18; d++) await c.save('time', day(c.daniyar, String(d).padStart(2, '0')));

    // Staff meals: one through the posSales receiver, the others as the projection stores them.
    const received = vectorEvent('sale_staff_meal', c.branch, (p, event) => {
      event.event_id = randomUUID();
      event.sequence = '1';
      event.occurred_at = '2026-11-02T06:08:00.000Z';
      p.order_id = randomUUID();
      p.quote.quote_id = randomUUID();
      p.quote.created_at = '2026-11-02T06:07:00.000Z';
      p.quote.expires_at = '2026-11-02T06:12:00.000Z';
      p.created_at = '2026-11-02T06:07:00.000Z';
      p.approval.approval_id = randomUUID();
      p.tenders[0].tender_id = randomUUID();
      p.beneficiary = 'синтетическая  АЛИЯ';
    });
    assert.deepEqual(
      await receivePosSales(c.cloud.pool, authFor(c.identity), { events: [received] }),
      {
        receipts: [posSaleReceiptFor(received)],
      },
    );
    await refund(c, received.payload.order_id, '30000');
    await meal(c, { beneficiary: ' Синтетический   Ерлан ', date: '2026-11-03', total: '120000' });
    await meal(c, { beneficiary: 'Синтетический Ерлан', date: '2026-11-07', total: '40000' });
    await meal(c, {
      beneficiary: 'Синтетическая Алия',
      date: '2026-11-04',
      total: '99000',
      state: 'voided',
    });
    await meal(c, { beneficiary: 'Синтетическая Алия', date: '2026-12-01', total: '77000' });
    await meal(c, { beneficiary: 'Гость Синтетический', date: '2026-11-05', total: '25000' });
    await meal(c, { beneficiary: null, date: '2026-11-06', total: '15000' });

    let sheet = await c.read();
    const groups = Object.fromEntries(
      sheet.calculation.meals.groups.map((g) => [g.beneficiary, g]),
    );
    assert.deepEqual(Object.keys(groups).sort(), [
      '',
      'гость синтетический',
      'синтетическая алия',
      'синтетический ерлан',
    ]);
    assert.equal(groups['синтетическая алия'].match, 'auto');
    assert.equal(groups['синтетическая алия'].employee_id, c.alia);
    assert.equal(groups['синтетическая алия'].total_minor, '150000');
    assert.equal(groups['синтетический ерлан'].total_minor, '160000');
    assert.equal(groups['гость синтетический'].match, 'none');
    assert.equal(sheet.calculation.meals.unresolved, 2);
    const statement = () =>
      Object.fromEntries(sheet.calculation.statement.map((l) => [l.employee_id, l]));
    let s = statement();
    // Алия: 8 h x 1 500 ₸; meals `full` 180 000 - 30 000 refunded.
    assert.equal(s[c.alia].accrued_minor, '1200000');
    assert.equal(s[c.alia].meals_minor, '150000');
    assert.equal(s[c.alia].to_pay_minor, '1050000');
    // Ерлан: one shift; meals over 1 000 ₸ on the worked 3rd, all of the 7th (no work).
    assert.equal(s[c.erlan].accrued_minor, '800000');
    assert.equal(s[c.erlan].meals_minor, String(20000 + 40000));
    // Данияр: 80 of 160 h of the salary.
    assert.equal(s[c.daniyar].accrued_minor, '16000000');
    assert.deepEqual(sheet.calculation.issues, []);

    // Manual matches: the guest is not withheld, the empty «Кому» goes to Ерлан.
    const skip = await c.save('meal_match', {
      month: MONTH,
      beneficiary: 'гость синтетический',
      employee_id: null,
    });
    await c.save('meal_match', { month: MONTH, beneficiary: '', employee_id: c.erlan });
    await assert.rejects(
      c.save('meal_match', {
        month: MONTH,
        beneficiary: 'гость синтетический',
        employee_id: c.alia,
      }),
      { code: 'CONFLICT' },
    );
    await assert.rejects(
      c.save('meal_match', { month: MONTH, beneficiary: 'Гость', employee_id: null }),
      { code: 'INVALID_REQUEST' },
    );
    sheet = await c.read();
    assert.equal(sheet.calculation.meals.unresolved, 0);
    assert.equal(
      sheet.calculation.meals.groups.find((g) => g.beneficiary === 'гость синтетический').match,
      'skip',
    );
    // The 6th was no worked day of Ерлан: 15 000 withheld in full.
    assert.equal(statement()[c.erlan].meals_minor, String(20000 + 40000 + 15000));

    // Payments: an advance, voided with a reason; then only voiding, never a change or delete.
    const advance = {
      employee_id: c.alia,
      date: '2026-11-15',
      kind: 'advance',
      amount_minor: '500000',
      method: 'cash',
      note: 'Аванс наличными',
      status: 'active',
    };
    const paid = await c.save('payment', advance);
    sheet = await c.read();
    assert.equal(statement()[c.alia].paid_minor, '500000');
    assert.equal(statement()[c.alia].to_pay_minor, '550000');
    await assert.rejects(c.save('payment', { ...advance, amount_minor: '400000' }, paid.id, 1), {
      code: 'CONFLICT',
    });
    await assert.rejects(
      c.save('payment', { ...advance, status: 'voided', void_reason: 'Сразу аннулирована' }),
      { code: 'INVALID_REQUEST' },
    );
    await assert.rejects(
      c.send({ type: 'delete', kind: 'payment', id: paid.id, expected_revision: 1 }),
      { code: 'INVALID_REQUEST' },
    );
    await c.save(
      'payment',
      { ...advance, status: 'voided', void_reason: 'Ошибочная сумма' },
      paid.id,
      1,
    );
    await assert.rejects(
      c.save('payment', { ...advance, status: 'voided', void_reason: 'Ещё раз' }, paid.id, 2),
      { code: 'CONFLICT' },
    );
    await c.save('payment', { ...advance, amount_minor: '300000' });
    // Данияр was paid more than accrued: to pay is negative.
    await c.save('payment', {
      ...advance,
      employee_id: c.daniyar,
      kind: 'salary',
      method: 'bank',
      amount_minor: '20000000',
    });
    sheet = await c.read();
    s = statement();
    assert.equal(s[c.alia].paid_minor, '300000');
    assert.equal(s[c.alia].payments, 1);
    assert.equal(s[c.daniyar].to_pay_minor, '-4000000');
    // A card with payments or meal matches is never removed.
    const card = sheet.employees.find((e) => e.id === c.erlan);
    await assert.rejects(
      c.send({ type: 'delete', kind: 'employee', id: c.erlan, expected_revision: card.revision }),
      { code: 'NOT_READY' },
    );

    // generate_payroll: drafts for the people with work, and the statement as it stood.
    const generated = await c.send(
      { type: 'generate_payroll', month: MONTH },
      'Формирование ведомости по табелю',
    );
    assert.equal(generated.created.length, 3);
    assert.deepEqual(Object.keys(generated.statement[0]).sort(), [
      'accrued_minor',
      'employee_id',
      'paid_minor',
      'to_pay_minor',
      'withheld_minor',
    ]);
    sheet = await c.read();
    for (const p of sheet.records.filter((r) => r.kind === 'payroll'))
      await c.save('payroll', { ...p.payload, status: 'approved' }, p.id, p.revision);

    // Close the month: the snapshot keeps the four columns; every new kind is refused until reopen.
    sheet = await c.read();
    await c.send(
      { type: 'period', month: MONTH, closed: true, expected_revision: 0 },
      'Закрытие месяца',
    );
    const [period] = await c.q(
      'SELECT snapshot FROM bo_workforce_periods WHERE branch_id=$1 AND month=$2',
      [c.branch, MONTH],
    );
    const frozen = period.snapshot.calculation.statement.find((l) => l.employee_id === c.daniyar);
    assert.deepEqual(
      [frozen.accrued_minor, frozen.withheld_minor, frozen.paid_minor, frozen.to_pay_minor],
      ['16000000', '0', '20000000', '-4000000'],
    );
    assert.equal(period.snapshot.calculation.meals.unresolved, 0);
    for (const attempt of [
      () => c.save('payment', { ...advance, date: '2026-11-20' }),
      () => c.save('meal_match', { month: MONTH, beneficiary: 'кто-то', employee_id: null }),
      () =>
        c.save('pay_scheme', {
          position_code: 'runner',
          type: 'shift',
          amount_minor: '500000',
          meal_policy: 'free',
          effective_from: '2026-11-20',
        }),
      () => c.send({ type: 'delete', kind: 'meal_match', id: skip.id, expected_revision: 1 }),
      () => c.send({ type: 'delete', kind: 'pay_scheme', id: fryer.id, expected_revision: 1 }),
    ])
      await assert.rejects(attempt(), { code: 'CONFLICT' });
    // A scheme from after the closed month is fine; a December payment too.
    await c.save('pay_scheme', {
      position_code: 'runner',
      type: 'shift',
      amount_minor: '500000',
      meal_policy: 'free',
      effective_from: '2026-12-01',
    });
    await c.save('payment', { ...advance, date: '2026-12-01' });
    await c.send(
      { type: 'period', month: MONTH, closed: false, expected_revision: 1 },
      'Исправление',
    );
    await c.send({ type: 'delete', kind: 'meal_match', id: skip.id, expected_revision: 1 });
    assert.equal((await c.read()).calculation.meals.unresolved, 1);
  }));

test('a cloud before 099 shows none of it, refuses the new kinds; deploy-099 turns them on', async () => {
  const older = await migrationsUpTo('cloud', 98);
  try {
    await setup(
      async (c) => {
        await c.save('rate', {
          employee_id: c.alia,
          hourly_minor: '100000',
          effective_date: '2026-11-01',
        });
        await c.save('time', day(c.alia, '02'));
        await meal(c, { beneficiary: 'Синтетическая Алия', date: '2026-11-02', total: '50000' });
        const sheet = await c.read();
        assert.equal(sheet.pay_ready, false);
        assert.equal(sheet.meals_ready, false);
        assert.equal(sheet.calculation.meals, null);
        // Hourly pay exactly as before.
        assert.equal(sheet.calculation.total_minor, '800000');
        assert.equal(sheet.calculation.statement[0].to_pay_minor, '800000');
        for (const [kind, payload] of [
          [
            'pay_scheme',
            {
              position_code: 'fryer',
              type: 'shift',
              amount_minor: '1',
              meal_policy: 'free',
              effective_from: '2026-11-01',
            },
          ],
          [
            'payment',
            {
              employee_id: c.alia,
              date: '2026-11-15',
              kind: 'advance',
              amount_minor: '1',
              method: 'cash',
              note: '',
              status: 'active',
            },
          ],
          ['meal_match', { month: MONTH, beneficiary: 'x', employee_id: null }],
        ])
          await assert.rejects(c.save(kind, payload), { code: 'NOT_READY' });
        await assert.rejects(
          c.send({ type: 'delete', kind: 'meal_match', id: randomUUID(), expected_revision: 1 }),
          { code: 'NOT_READY' },
        );

        const connection = await c.cloud.pool.connect();
        try {
          const role = (await connection.query('SELECT current_user AS name')).rows[0].name;
          await connection.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
          const inspected = await deployWorkforcePay(connection, MIGRATIONS, {
            inspect: true,
            role,
          });
          assert.deepEqual(inspected.applied, [MIGRATION_099]);
          await connection.query('ROLLBACK');
          assert.equal((await c.read()).pay_ready, false);
          await connection.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
          const deployed = await deployWorkforcePay(connection, MIGRATIONS, { role });
          await connection.query('COMMIT');
          assert.deepEqual(deployed, {
            inspect: false,
            applied: [MIGRATION_099],
            rows: { bo_workforce_records: 2 },
            workforce_rights: true,
            meal_rights: true,
          });
          await connection.query('BEGIN');
          await assert.rejects(
            deployWorkforcePay(connection, MIGRATIONS, { role }),
            /Already deployed/,
          );
          await connection.query('ROLLBACK');
        } finally {
          connection.release();
        }
        const after = await c.read();
        assert.equal(after.pay_ready, true);
        assert.equal(after.meals_ready, true);
        assert.equal(after.calculation.total_minor, '800000');
        assert.equal(after.calculation.meals.groups[0].employee_id, c.alia);
        await c.save('meal_match', {
          month: MONTH,
          beneficiary: 'синтетическая алия',
          employee_id: null,
        });
      },
      { cloudMigrationDirectory: older.directory },
    );
  } finally {
    await older.remove();
  }
});
