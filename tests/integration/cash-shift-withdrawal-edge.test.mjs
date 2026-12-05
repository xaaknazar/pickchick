// «Итоговое изъятие» on the point (edge 033; docs/operations/backoffice-cash-shifts.md, step 3):
// a sales shift may close with final_withdrawal_minor (0..counted), stored on the shift and
// carried by its Z (X of the closed shift too) with the closing balance; any other shift refuses
// it; a close without it and its Z are exactly as before; GET pos/config offers the desk's last
// closing balance as the next opening cash. Synthetic data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { transaction } from '@pickchick/database';
import { createEdge } from '@pickchick/edge';
import {
  closeCashShift,
  moveCash,
  openCashShift,
  provisionStaff,
  readCashShift,
  readPosConfig,
  readShiftReport,
} from '@pickchick/local-orders';
import {
  CashShiftSchema,
  ErrorSchema,
  PosConfigSchema,
  PosShiftReportSchema,
} from '@pickchick/contracts';
import { parsePosSaleEvent } from '@pickchick/pos-order-sync';
import { request, running, withSyncDatabases } from '../helpers/sync.mjs';
import { staffAuth, staffHeaders } from '../helpers/orders.mjs';

const code = (expected) => (error) => error.code === expected;
/** Keys of a Z report before 033, in their order. */
const Z_KEYS = [
  'kind',
  'shift_id',
  'terminal_id',
  'state',
  'opened_at',
  'closed_at',
  'opening_cash_minor',
  'cash_in_minor',
  'cash_out_minor',
  'cash_sales_minor',
  'cash_refunds_minor',
  'expected_cash_minor',
  'counted_cash_minor',
  'discrepancy_minor',
  'methods',
  'channels',
  'terminal_reported_minor',
  'terminal_discrepancy_minor',
  'fiscal',
  'orders',
  'report_at',
];

async function switchMode(pool, branch, from, to) {
  await transaction(pool, async (client) => {
    await client.query(
      `INSERT INTO pos_sales_setting_changes(change_id,branch_id,subject,before,after,actor,reason)
       VALUES($1,$2,'pos_service_mode',$3,$4,'operator','Синтетическое переключение')`,
      [randomUUID(), branch, { pos_service_mode: from }, { pos_service_mode: to }],
    );
    await client.query('UPDATE branch_config SET pos_service_mode=$2 WHERE id=$1', [branch, to]);
  });
}

/** One cash desk: a cashier and a shift manager on the same terminal, no shift yet. */
async function desk(run) {
  await withSyncDatabases(async (ctx) => {
    const terminal = randomUUID();
    const staff = (role, name) =>
      provisionStaff(ctx.edge.pool, ctx.branch, {
        staff_id: randomUUID(),
        terminal_id: terminal,
        name,
        role,
      });
    const cashier = await staff('cashier', 'Синтетический кассир');
    const manager = await staff('shift_manager', 'Синтетический менеджер');
    const pool = ctx.edge.pool;
    const auth = staffAuth(manager);
    const open = (opening) =>
      openCashShift(pool, ctx.branch, auth, randomUUID(), { opening_cash_minor: opening });
    // Async: a malformed body is refused synchronously by closeCashShift, as every parse failure.
    const close = async (shift, body, key = randomUUID()) =>
      closeCashShift(pool, ctx.branch, auth, key, shift.shift_id, {
        expected_version: 1,
        reason: 'Синтетическое закрытие',
        ...body,
      });
    const config = async (actor = cashier) =>
      PosConfigSchema.parse(await readPosConfig(pool, ctx.branch, staffAuth(actor)));
    const report = (shift, kind) => readShiftReport(pool, ctx.branch, auth, shift.shift_id, kind);
    const event = async (shiftId) => {
      const row = (
        await pool.query(
          "SELECT * FROM pos_sale_outbox WHERE kind='shift_report' AND entity_id=$1",
          [shiftId],
        )
      ).rows[0];
      return parsePosSaleEvent({
        event_id: row.event_id,
        branch_id: row.branch_id,
        sequence: row.sequence,
        kind: row.kind,
        occurred_at: row.occurred_at.toISOString(),
        payload: row.payload,
      });
    };
    const column = async (shiftId) =>
      (
        await pool.query(
          'SELECT final_withdrawal_minor::text AS v FROM local_cash_shifts WHERE id=$1',
          [shiftId],
        )
      ).rows[0].v;
    await run({ ...ctx, pool, cashier, manager, auth, open, close, config, report, event, column });
  });
}

test('an ordinary shift refuses a withdrawal and closes as before; pos/config offers its counted cash', () =>
  desk(async (ctx) => {
    // No closed shift yet: the key is there (033) and null.
    const first = await ctx.config();
    assert.equal(first.last_closing_balance_minor, null);
    assert.equal(Object.keys(first).at(-1), 'last_closing_balance_minor');
    const shift = await ctx.open('0');
    for (const withdrawal of ['0', '50000'])
      await assert.rejects(
        ctx.close(shift, { counted_cash_minor: '70000', final_withdrawal_minor: withdrawal }),
        code('INVALID_REQUEST'),
      );
    assert.equal(
      (await readCashShift(ctx.pool, ctx.branch, ctx.auth, shift.shift_id)).state,
      'open',
    );
    const closed = await ctx.close(shift, { counted_cash_minor: '70000' });
    assert.deepEqual(CashShiftSchema.parse(closed), closed);
    assert.equal(closed.state, 'closed');
    assert.equal(await ctx.column(shift.shift_id), null);
    // No Z for an ordinary shift, and no shift report event.
    await assert.rejects(ctx.report(shift, 'z'), code('NOT_FOUND'));
    assert.equal(
      Number(
        (await ctx.pool.query("SELECT count(*) FROM pos_sale_outbox WHERE kind='shift_report'"))
          .rows[0].count,
      ),
      0,
    );
    // The last closing balance of this desk is its counted cash (no withdrawal).
    assert.equal((await ctx.config()).last_closing_balance_minor, '70000');
    assert.equal((await ctx.config(ctx.manager)).last_closing_balance_minor, '70000');
  }));

test('a sales shift: bounds, the withdrawal in the shift, its Z, X and event; the next opening is offered the rest', () =>
  desk(async (ctx) => {
    await switchMode(ctx.pool, ctx.branch, 'payment_required', 'pos_sale');
    const shift = await ctx.open('70000');
    await moveCash(ctx.pool, ctx.branch, ctx.auth, randomUUID(), shift.shift_id, {
      direction: 'in',
      amount_minor: '50000',
      reason: 'Синтетическое внесение',
    });
    // expected = 70000 + 50000. A withdrawal above the counted cash, a malformed one and a
    // negative one change nothing.
    for (const withdrawal of ['120001', '-1', '1.5', '01', 1000])
      await assert.rejects(
        ctx.close(shift, { counted_cash_minor: '120000', final_withdrawal_minor: withdrawal }),
        code('INVALID_REQUEST'),
        String(withdrawal),
      );
    const open = await readCashShift(ctx.pool, ctx.branch, ctx.auth, shift.shift_id);
    assert.equal(open.state, 'open');
    assert.equal(
      Number((await ctx.pool.query('SELECT count(*) FROM pos_shift_reports')).rows[0].count),
      0,
    );
    // Any tiyn amount up to the counted cash; the close answers the same CashShift as before.
    const key = randomUUID();
    const body = { counted_cash_minor: '120000', final_withdrawal_minor: '100050' };
    const closed = await ctx.close(shift, body, key);
    assert.deepEqual(CashShiftSchema.parse(closed), closed);
    assert.deepEqual(Object.keys(closed), Object.keys(open));
    assert.equal(closed.counted_cash_minor, '120000');
    assert.equal(closed.discrepancy_minor, '0');
    assert.deepEqual(await ctx.close(shift, body, key), closed, 'idempotent replay');
    assert.equal(await ctx.column(shift.shift_id), '100050');
    const z = await ctx.report(shift, 'z');
    assert.deepEqual(PosShiftReportSchema.parse(z), z);
    assert.deepEqual(Object.keys(z), [
      ...Z_KEYS,
      'final_withdrawal_minor',
      'closing_balance_minor',
    ]);
    assert.equal(z.final_withdrawal_minor, '100050');
    assert.equal(z.closing_balance_minor, '19950');
    assert.equal(z.counted_cash_minor, '120000');
    const x = await ctx.report(shift, 'x');
    assert.equal(x.final_withdrawal_minor, '100050');
    assert.equal(x.closing_balance_minor, '19950');
    const sent = await ctx.event(shift.shift_id);
    assert.deepEqual(sent.payload.report, z);
    // The next shift of this desk is offered what stayed in the drawer.
    assert.equal((await ctx.config()).last_closing_balance_minor, '19950');
  }));

test('a sales shift closed without a withdrawal: Z bytes and the stored report exactly as before', () =>
  desk(async (ctx) => {
    await switchMode(ctx.pool, ctx.branch, 'payment_required', 'pos_sale');
    const shift = await ctx.open('19950');
    await ctx.close(shift, { counted_cash_minor: '19900' });
    assert.equal(await ctx.column(shift.shift_id), null);
    const z = await ctx.report(shift, 'z');
    assert.deepEqual(Object.keys(z), Z_KEYS);
    const stored = (
      await ctx.pool.query('SELECT report FROM pos_shift_reports WHERE shift_id=$1', [
        shift.shift_id,
      ])
    ).rows[0].report;
    assert.deepEqual(Object.keys(stored).sort(), [...Z_KEYS].sort());
    assert.equal(JSON.stringify(PosShiftReportSchema.parse(stored)), JSON.stringify(z));
    const sent = await ctx.event(shift.shift_id);
    assert.deepEqual(Object.keys(sent.payload.report), Z_KEYS);
    assert.ok(!('final_withdrawal_minor' in (await ctx.report(shift, 'x'))));
    // Without a withdrawal the counted cash stays in the drawer.
    assert.equal((await ctx.config()).last_closing_balance_minor, '19900');
    // All cash taken (as iiko by default) leaves 0; a zero withdrawal leaves all of it.
    const all = await ctx.open('19900');
    await ctx.close(all, { counted_cash_minor: '19900', final_withdrawal_minor: '19900' });
    assert.equal((await ctx.report(all, 'z')).closing_balance_minor, '0');
    assert.equal((await ctx.config()).last_closing_balance_minor, '0');
    const none = await ctx.open('0');
    await ctx.close(none, { counted_cash_minor: '5000', final_withdrawal_minor: '0' });
    const kept = await ctx.report(none, 'z');
    assert.deepEqual([kept.final_withdrawal_minor, kept.closing_balance_minor], ['0', '5000']);
    assert.equal((await ctx.config()).last_closing_balance_minor, '5000');
  }));

test('033 CHECK: an open shift or a withdrawal above the counted cash cannot be stored', () =>
  desk(async (ctx) => {
    await switchMode(ctx.pool, ctx.branch, 'payment_required', 'pos_sale');
    await assert.rejects(
      ctx.pool.query(
        `INSERT INTO local_cash_shifts(id,branch_id,staff_id,terminal_id,opening_cash_minor,sales_mode,final_withdrawal_minor)
         VALUES($1,$2,$3,$4,0,true,0)`,
        [randomUUID(), ctx.branch, ctx.manager.staff_id, ctx.manager.terminal_id],
      ),
      (error) => error.code === '23514',
    );
    const definition = (
      await ctx.pool.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
         WHERE conname='local_cash_shift_final_withdrawal'`,
      )
    ).rows[0].def;
    assert.match(definition, /final_withdrawal_minor <= counted_cash_minor/);
    assert.match(definition, /state = 'closed'/);
  }));

test('HTTP: a withdrawal above the counted cash is 400 INVALID_REQUEST; pos/config carries the balance', () =>
  desk(async (ctx) => {
    await switchMode(ctx.pool, ctx.branch, 'payment_required', 'pos_sale');
    const shift = await ctx.open('1000');
    const server = await running(createEdge, ctx.edge.config);
    try {
      const close = (body) =>
        request(server.url + `/edge/v1/cash-shifts/${shift.shift_id}/close`, {
          method: 'POST',
          headers: staffHeaders(ctx.manager),
          body: JSON.stringify({ expected_version: 1, reason: 'Синтетика', ...body }),
        });
      const refused = await close({ counted_cash_minor: '1000', final_withdrawal_minor: '1001' });
      assert.equal(refused.status, 400);
      assert.equal(ErrorSchema.parse(await refused.json()).code, 'INVALID_REQUEST');
      const ok = await close({ counted_cash_minor: '1000', final_withdrawal_minor: '600' });
      assert.equal(ok.status, 200);
      const config = await request(server.url + '/edge/v1/pos/config', {
        headers: staffHeaders(ctx.cashier),
      });
      assert.equal(PosConfigSchema.parse(await config.json()).last_closing_balance_minor, '400');
    } finally {
      await server.app.close();
    }
  }));
