import { randomUUID } from 'node:crypto';
import {
  CashShiftOpenSchema,
  CashMovementInputSchema,
  CashShiftSchema,
  CashShiftCurrentSchema,
  CashShiftListSchema,
  PosCashShiftCloseSchema,
  UuidSchema,
} from '@pickchick/contracts';
import type { StaffSession } from '@pickchick/contracts';
import { transaction } from '@pickchick/database';
import type { DatabaseClient, DatabasePool } from '@pickchick/database';
import { authenticateStaff, requirePermission, audit } from './staff.js';
import type { StaffAuth } from './staff.js';
import { command, lockBranch } from './commands.js';
import { OrderError } from './errors.js';
import { consumeApproval } from './approvals.js';
import type { ConsumedApproval } from './approvals.js';
import { buildShiftReport, pendingShiftReceipts, shiftCash } from './shift-reports.js';
import { appendPosSaleEvent } from './pos-outbox.js';
import { requireCashType, runtimeRegisterSettings } from './register-settings.js';

/**
 * @internal Edge schema033 («Итоговое изъятие»): local_cash_shifts.final_withdrawal_minor exists and
 * this role may set it at closing. Read through pg_attribute, so the same statement answers false
 * on an edge without 033 (or without the runtime's UPDATE right on the column).
 */
export async function finalWithdrawalReady(client: DatabaseClient) {
  return (
    await client.query<{ ready: boolean }>(
      `SELECT coalesce((SELECT has_column_privilege(a.attrelid,a.attnum,'UPDATE') FROM pg_attribute a
         WHERE a.attrelid='local_cash_shifts'::regclass AND a.attname='final_withdrawal_minor'
           AND NOT a.attisdropped),false) AS ready`,
    )
  ).rows[0]!.ready;
}

/**
 * @internal The cash the last closed shift of this desk left in the drawer (schema033): its
 * counted cash minus its final withdrawal, or its counted cash without one; null before the first
 * closed shift. The column is read through to_jsonb, so this also works before 033.
 */
export async function lastClosingBalance(
  client: DatabaseClient,
  branchId: string,
  terminalId: string,
): Promise<string | null> {
  const row = (
    await client.query<{ counted: string; withdrawal: string | null }>(
      `SELECT s.counted_cash_minor::text AS counted,to_jsonb(s)->>'final_withdrawal_minor' AS withdrawal
       FROM local_cash_shifts s WHERE s.branch_id=$1 AND s.terminal_id=$2 AND s.state='closed'
       ORDER BY s.closed_at DESC,s.id DESC LIMIT 1`,
      [branchId, terminalId],
    )
  ).rows[0];
  if (!row) return null;
  return (BigInt(row.counted) - BigInt(row.withdrawal ?? '0')).toString();
}

/** Cash of a sales_mode shift (cutover 5.1); null for every other shift (no sales, as before). */
type SalesCash = { cash_sales_minor: string; cash_refunds_minor: string } | null;

async function report(
  client: DatabaseClient,
  branchId: string,
  shiftId: string,
  cash: SalesCash = null,
) {
  const result = (
    await client.query(
      `SELECT count(*)::text AS order_count,
    count(*) FILTER(WHERE state='awaiting_payment')::text AS awaiting_payment_count,
    count(*) FILTER(WHERE state='cancelled')::text AS cancelled_count,
    coalesce(sum(total_minor),0)::text AS order_total_minor,
    coalesce(sum(total_minor) FILTER(WHERE state='awaiting_payment'),0)::text AS unpaid_total_minor,
    clock_timestamp() AS report_at FROM local_orders WHERE branch_id=$1 AND cash_shift_id=$2`,
      [branchId, shiftId],
    )
  ).rows[0];
  return {
    ...result,
    order_count: Number(result.order_count),
    awaiting_payment_count: Number(result.awaiting_payment_count),
    cancelled_count: Number(result.cancelled_count),
    // Cutover (contracts 5.1): a sales shift reports its cash sales and refunds; every other
    // shift keeps '0', '0', false.
    cash_received_minor: cash ? cash.cash_sales_minor : '0',
    cash_refunded_minor: cash ? cash.cash_refunds_minor : '0',
    payment_processing_available: cash !== null,
    report_at: result.report_at.toISOString(),
  };
}

export async function loadCashShift(
  client: DatabaseClient,
  branchId: string,
  actor: StaffSession,
  shiftId: string,
) {
  const row = (
    await client.query(
      `SELECT * FROM local_cash_shifts WHERE id=$1 AND branch_id=$2
    AND ($3::boolean OR (terminal_id=$5 AND $4::uuid IS NOT NULL))`,
      [shiftId, branchId, actor.role === 'shift_manager', actor.staff_id, actor.terminal_id],
    )
  ).rows[0];
  if (!row) throw new OrderError('NOT_FOUND');
  // sales_mode exists from edge schema026 on; an older edge has only ordinary shifts.
  const cash: SalesCash = row.sales_mode === true ? await shiftCash(client, shiftId) : null;
  return CashShiftSchema.parse({
    shift_id: row.id,
    branch_id: row.branch_id,
    terminal_id: row.terminal_id,
    staff_id: row.staff_id,
    version: row.version,
    state: row.state,
    opened_at: row.opened_at.toISOString(),
    closed_at: row.closed_at?.toISOString() ?? null,
    closed_by_staff_id: row.closed_by_staff_id,
    opening_cash_minor: row.opening_cash_minor,
    ...(await drawer(client, branchId, shiftId, row.opening_cash_minor, cash)),
    counted_cash_minor: row.counted_cash_minor,
    discrepancy_minor: row.discrepancy_minor,
    closing_reason: row.closing_reason,
    currency: 'KZT',
    ...(row.closed_report ?? (await report(client, branchId, shiftId, cash))),
  });
}

export async function requireOpenCashShift(
  client: DatabaseClient,
  branchId: string,
  actor: StaffSession,
) {
  const row = (
    await client.query(
      `SELECT id FROM local_cash_shifts
    WHERE branch_id=$1 AND terminal_id=$2 AND state='open' AND $3::uuid IS NOT NULL FOR UPDATE`,
      [branchId, actor.terminal_id, actor.staff_id],
    )
  ).rows[0];
  if (!row) throw new OrderError('CASH_SHIFT_REQUIRED');
  return row as { id: string };
}

export function openCashShift(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  key: string,
  input: unknown,
) {
  const parsed = CashShiftOpenSchema.safeParse(input);
  if (!parsed.success) throw new OrderError('INVALID_REQUEST');
  return command(
    pool,
    branchId,
    auth,
    'manage',
    'cash_shift.open',
    key,
    parsed.data,
    async (client, actor, branch) => {
      const old = await client.query(
        "SELECT id FROM local_cash_shifts WHERE branch_id=$1 AND terminal_id=$2 AND state='open'",
        [branchId, actor.terminal_id],
      );
      if (old.rowCount) throw new OrderError('CONFLICT');
      const id = randomUUID();
      // Cutover (schema026): a shift opened in pos_sale mode counts sales (sales_mode, fixed for
      // its life). Every other mode keeps the old INSERT, which also runs on an edge before 026.
      await client.query(
        branch.pos_service_mode === 'pos_sale'
          ? `INSERT INTO local_cash_shifts(id,branch_id,staff_id,terminal_id,opening_cash_minor,sales_mode)
      VALUES($1,$2,$3,$4,$5,true)`
          : `INSERT INTO local_cash_shifts(id,branch_id,staff_id,terminal_id,opening_cash_minor)
      VALUES($1,$2,$3,$4,$5)`,
        [id, branchId, actor.staff_id, actor.terminal_id, parsed.data.opening_cash_minor],
      );
      await audit(client, branchId, actor.staff_id, 'cash_shift.opened', id);
      return loadCashShift(client, branchId, actor, id);
    },
  );
}

/**
 * POST cash-shifts/{id}/close. An ordinary shift closes exactly as before (the cutover keys are
 * refused for it). A sales shift (cutover 5.1, KS2) also takes the Kaspi terminal total typed at
 * closing and, while receipts of its sales and refunds are pending in Webkassa, needs the shift
 * manager's approval 'shift_close_pending_fiscal' for {shift_id, amount_minor: their sum}
 * (FISCAL_PENDING without it), typed on the shift's own cash desk. It closes first, then freezes
 * the PickChick Z report (pos_shift_reports, not fiscal) and appends its shift_report event; the
 * CashShift closed_report keeps the CashShift keys only. With schema033 a sales shift may also
 * take final_withdrawal_minor («Итоговое изъятие», 0..counted): stored on the shift and carried by
 * its Z report with the closing balance; refused for any other shift and on an edge without 033.
 * Without it the close and its Z are exactly as before.
 */
export function closeCashShift(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  key: string,
  shiftId: string,
  input: unknown,
) {
  const parsed = PosCashShiftCloseSchema.safeParse(input);
  if (!parsed.success || !UuidSchema.safeParse(shiftId).success)
    throw new OrderError('INVALID_REQUEST');
  const {
    terminal_reported_minor: terminalReported,
    approval,
    final_withdrawal_minor: withdrawal,
    ...closing
  } = parsed.data;
  if (withdrawal !== undefined && BigInt(withdrawal) > BigInt(closing.counted_cash_minor))
    throw new OrderError('INVALID_REQUEST');
  return command(
    pool,
    branchId,
    auth,
    'manage',
    'cash_shift.close',
    key,
    { shift_id: shiftId, ...parsed.data },
    async (client, actor) => {
      const old = await loadCashShift(client, branchId, actor, shiftId);
      if (old.state !== 'open' || old.version !== closing.expected_version)
        throw new OrderError('CONFLICT');
      // sales_mode exists from edge schema026 on (SELECT * keeps this working on an older edge).
      const sales =
        (
          await client.query('SELECT * FROM local_cash_shifts WHERE id=$1 AND branch_id=$2', [
            old.shift_id,
            branchId,
          ])
        ).rows[0]?.sales_mode === true;
      if (
        !sales &&
        (terminalReported !== undefined || approval !== undefined || withdrawal !== undefined)
      )
        throw new OrderError('INVALID_REQUEST');
      if (withdrawal !== undefined && !(await finalWithdrawalReady(client)))
        throw new OrderError('INVALID_REQUEST');
      let spent: ConsumedApproval | null = null;
      if (sales) {
        const pending = await pendingShiftReceipts(client, branchId, old.shift_id);
        // An approval sent while nothing is pending is not spent (it expires in 120 s).
        if (pending.count > 0) {
          if (!approval) throw new OrderError('FISCAL_PENDING');
          // schema026: the approval belongs to the cash desk of the shift.
          if (old.terminal_id !== actor.terminal_id) throw new OrderError('FORBIDDEN');
          spent = await consumeApproval(
            client,
            branchId,
            actor,
            key,
            approval,
            'shift_close_pending_fiscal',
            { shift_id: old.shift_id, amount_minor: pending.amount_minor },
          );
        }
      }
      const cash: SalesCash = sales ? await shiftCash(client, old.shift_id) : null;
      const snapshot = {
        ...(await report(client, branchId, shiftId, cash)),
        ...(await drawer(client, branchId, shiftId, old.opening_cash_minor, cash)),
      };
      // Schema033: a given withdrawal is set in the same closing UPDATE (the guard allows one
      // open -> closed change); without it the statement is exactly the one before 033.
      await client.query(
        `UPDATE local_cash_shifts SET state='closed',version=version+1,closed_at=clock_timestamp(),
      closed_by_staff_id=$3,counted_cash_minor=$4,discrepancy_minor=$4::bigint-($6::jsonb->>'expected_cash_minor')::bigint,
      closing_reason=$5,closed_report=$6${withdrawal === undefined ? '' : ',final_withdrawal_minor=$7'} WHERE id=$1 AND branch_id=$2`,
        [
          shiftId,
          branchId,
          actor.staff_id,
          closing.counted_cash_minor,
          closing.reason,
          snapshot,
          ...(withdrawal === undefined ? [] : [withdrawal]),
        ],
      );
      if (sales) {
        const z = await buildShiftReport(
          client,
          branchId,
          old.shift_id,
          'z',
          terminalReported ?? null,
        );
        await client.query(
          `INSERT INTO pos_shift_reports(shift_id,branch_id,terminal_id,report,terminal_reported_minor,
           pending_fiscal_count,approval_id) VALUES($1,$2,$3,$4,$5,pos_shift_pending_fiscal($1),$6)`,
          [
            old.shift_id,
            branchId,
            old.terminal_id,
            z,
            terminalReported ?? null,
            spent?.approval_id ?? null,
          ],
        );
        await appendPosSaleEvent(client, branchId, 'shift_report', old.shift_id, {
          shift_id: old.shift_id,
          terminal_id: old.terminal_id,
          report: z,
        });
      }
      await audit(client, branchId, actor.staff_id, 'cash_shift.closed', shiftId);
      return loadCashShift(client, branchId, actor, shiftId);
    },
  );
}

export function readCashShift(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  shiftId: string,
) {
  if (!UuidSchema.safeParse(shiftId).success) throw new OrderError('INVALID_REQUEST');
  return transaction(pool, async (client) => {
    const actor = await authenticateStaff(client, branchId, auth);
    requirePermission(actor, 'read');
    await lockBranch(client, branchId);
    return loadCashShift(client, branchId, actor, shiftId);
  });
}

export function currentCashShift(pool: DatabasePool, branchId: string, auth: StaffAuth) {
  return transaction(pool, async (client) => {
    const actor = await authenticateStaff(client, branchId, auth);
    requirePermission(actor, 'read');
    await lockBranch(client, branchId);
    const row = (
      await client.query(
        `SELECT id FROM local_cash_shifts WHERE branch_id=$1
      AND $2::uuid IS NOT NULL AND terminal_id=$3 AND state='open'`,
        [branchId, actor.staff_id, actor.terminal_id],
      )
    ).rows[0];
    const shift = row ? await loadCashShift(client, branchId, actor, row.id) : null;
    const time = (await client.query('SELECT clock_timestamp() AS time')).rows[0].time;
    return CashShiftCurrentSchema.parse({ shift, server_time: time.toISOString() });
  });
}

export function listCashShifts(pool: DatabasePool, branchId: string, auth: StaffAuth) {
  return transaction(pool, async (client) => {
    const actor = await authenticateStaff(client, branchId, auth);
    requirePermission(actor, 'read');
    await lockBranch(client, branchId);
    const rows = await client.query(
      `SELECT id FROM local_cash_shifts WHERE branch_id=$1
      AND ($2::boolean OR (terminal_id=$4 AND $3::uuid IS NOT NULL)) ORDER BY opened_at DESC,id DESC LIMIT 50`,
      [branchId, actor.role === 'shift_manager', actor.staff_id, actor.terminal_id],
    );
    const shifts = [];
    for (const row of rows.rows) shifts.push(await loadCashShift(client, branchId, actor, row.id));
    const time = (await client.query('SELECT clock_timestamp() AS time')).rows[0].time;
    return CashShiftListSchema.parse({ shifts, server_time: time.toISOString() });
  });
}

/** Expected drawer cash: opening + in - out, plus cash sales - cash refunds of a sales shift. */
async function drawer(
  client: DatabaseClient,
  branchId: string,
  shiftId: string,
  opening: string,
  cash: SalesCash = null,
) {
  // Schema031 type_code read through to_jsonb names no column: the same statement before 031.
  const rows = (
    await client.query(
      `SELECT id,staff_id,direction,amount_minor,reason,created_at,to_jsonb(m)->>'type_code' AS type_code
       FROM local_cash_movements m WHERE branch_id=$1 AND shift_id=$2 ORDER BY created_at,id`,
      [branchId, shiftId],
    )
  ).rows;
  // Names of typed movements come from the applied version (hidden types keep their name).
  const types = rows.some((row) => row.type_code)
    ? new Map(
        ((await runtimeRegisterSettings(client, branchId))?.cash_types ?? []).map((type) => [
          type.code,
          type.name,
        ]),
      )
    : new Map<string, string>();
  const sales = cash ? BigInt(cash.cash_sales_minor) - BigInt(cash.cash_refunds_minor) : 0n;
  return {
    expected_cash_minor: rows
      .reduce(
        (sum, row) => sum + (row.direction === 'in' ? 1n : -1n) * BigInt(row.amount_minor),
        BigInt(opening) + sales,
      )
      .toString(),
    cash_movements: rows.map(({ type_code, ...row }) => ({
      ...row,
      created_at: row.created_at.toISOString(),
      // Untyped movements keep their pre-031 shape (no type keys).
      ...(type_code ? { type_code } : {}),
      ...(type_code && types.has(type_code) ? { type_name: types.get(type_code) } : {}),
    })),
  };
}
export function moveCash(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  key: string,
  shiftId: string,
  input: unknown,
) {
  const parsed = CashMovementInputSchema.safeParse(input);
  if (!parsed.success || !UuidSchema.safeParse(shiftId).success)
    throw new OrderError('INVALID_REQUEST');
  return command(
    pool,
    branchId,
    auth,
    'manage',
    'cash_shift.move',
    key,
    { shift_id: shiftId, ...parsed.data },
    async (client, actor) => {
      const shift = await loadCashShift(client, branchId, actor, shiftId);
      if (shift.state !== 'open') throw new OrderError('CASH_SHIFT_REQUIRED');
      if ((shift.cash_movements?.length ?? 0) >= 1000) throw new OrderError('INVALID_REQUEST');
      const amount = BigInt(parsed.data.amount_minor),
        next =
          BigInt(shift.expected_cash_minor) + (parsed.data.direction === 'in' ? amount : -amount);
      if (next < 0n || next > 9223372036854775807n) throw new OrderError('INVALID_REQUEST');
      const values = [
        key,
        branchId,
        shiftId,
        actor.staff_id,
        parsed.data.direction,
        parsed.data.amount_minor,
        parsed.data.reason,
      ];
      // Schema031: a typed movement (register settings); untyped ones keep the pre-031 statement.
      if (parsed.data.type_code !== undefined) {
        await requireCashType(client, branchId, parsed.data.type_code, parsed.data.direction);
        await client.query(
          'INSERT INTO local_cash_movements(id,branch_id,shift_id,staff_id,direction,amount_minor,reason,type_code) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
          [...values, parsed.data.type_code],
        );
      } else
        await client.query(
          'INSERT INTO local_cash_movements(id,branch_id,shift_id,staff_id,direction,amount_minor,reason) VALUES($1,$2,$3,$4,$5,$6,$7)',
          values,
        );
      await audit(client, branchId, actor.staff_id, 'cash_shift.movement', key);
      return loadCashShift(client, branchId, actor, shiftId);
    },
  );
}
