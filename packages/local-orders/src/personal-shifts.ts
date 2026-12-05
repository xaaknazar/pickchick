import { randomUUID } from 'node:crypto';
import {
  POS_ATTENDANCE_EVENT_KIND,
  PosAttendanceEventSchema,
  PosPersonalShiftCloseResultSchema,
  PosPersonalShiftCloseSchema,
  PosPersonalShiftListSchema,
  PosPersonalShiftStateSchema,
} from '@pickchick/contracts';
import type { PosAttendanceEvent, StaffSession } from '@pickchick/contracts';
import { transaction } from '@pickchick/database';
import type { DatabaseClient, DatabasePool } from '@pickchick/database';
import { audit, authenticateStaff, requirePermission } from './staff.js';
import type { StaffAuth } from './staff.js';
import { command, lockBranch } from './commands.js';
import { OrderError } from './errors.js';
import { appendPosSaleEvent } from './pos-outbox.js';

/**
 * «Явки с кассы» (edge schema036, docs/operations/backoffice-staff.md «Срез 2»; contract
 * packages/contracts/src/pos-attendance.ts). The personal shift of a person, as in iikoFront: opened
 * with «Начать смену» after a PIN sign-in and closed with «Закончить смену». It is not the cash
 * shift: nothing here touches local_cash_shifts, and selling never needs a personal shift.
 *
 * Every open and close is one transaction: the shift row, its attendance mark, one posSales event
 * of kind 'attendance' (payload = PosAttendanceEventSchema, payload_hash = hashJson) and an audit
 * row. Commands are idempotent per Idempotency-Key like every other POS command (command()).
 * Opening while open returns the open shift (no second mark); closing a shift that is not open is
 * PERSONAL_SHIFT_NOT_OPEN. A shift manager may close another person's open shift: the out mark
 * then names closed_by_staff_id. On an edge without 036 (or without the runtime's rights) every
 * route answers NOT_FOUND, so the cash desk keeps its screens as before.
 */

/** @internal Edge schema036 is present and this role may open and close personal shifts. */
export async function personalShiftsReady(client: DatabaseClient) {
  return (
    await client.query<{ ready: boolean }>(
      `SELECT CASE WHEN to_regclass('local_personal_shifts') IS NULL
          OR to_regclass('local_attendance_marks') IS NULL THEN false ELSE (
        has_table_privilege('local_personal_shifts','SELECT') AND
        has_table_privilege('local_personal_shifts','INSERT') AND
        has_column_privilege('local_personal_shifts','state','UPDATE') AND
        has_column_privilege('local_personal_shifts','closed_at','UPDATE') AND
        has_column_privilege('local_personal_shifts','closed_terminal_id','UPDATE') AND
        has_column_privilege('local_personal_shifts','closed_by_staff_id','UPDATE') AND
        has_table_privilege('local_attendance_marks','INSERT')) END AS ready`,
    )
  ).rows[0]!.ready;
}
async function requireReady(client: DatabaseClient) {
  if (!(await personalShiftsReady(client))) throw new OrderError('NOT_FOUND');
}

type ShiftRow = {
  id: string;
  staff_id: string;
  terminal_id: string;
  state: 'open' | 'closed';
  opened_at: Date;
  closed_at: Date | null;
  closed_terminal_id: string | null;
  closed_by_staff_id: string | null;
};
const SHIFT_COLUMNS =
  'id,staff_id,terminal_id,state,opened_at,closed_at,closed_terminal_id,closed_by_staff_id';
const view = (row: ShiftRow) => ({
  personal_shift_id: row.id,
  staff_id: row.staff_id,
  opened_at: row.opened_at.toISOString(),
  terminal_id: row.terminal_id,
});

async function openShiftOf(client: DatabaseClient, branchId: string, staffId: string) {
  return (
    await client.query<ShiftRow>(
      `SELECT ${SHIFT_COLUMNS} FROM local_personal_shifts
       WHERE branch_id=$1 AND staff_id=$2 AND state='open' FOR UPDATE`,
      [branchId, staffId],
    )
  ).rows[0];
}

/** The mark row and its posSales event, in the caller's transaction. */
async function mark(client: DatabaseClient, event: PosAttendanceEvent) {
  const payload = PosAttendanceEventSchema.parse(event);
  await client.query(
    `INSERT INTO local_attendance_marks(id,personal_shift_id,branch_id,staff_id,terminal_id,direction,
       occurred_at,closed_by_staff_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      payload.attendance_id,
      payload.personal_shift_id,
      payload.branch_id,
      payload.staff_id,
      payload.terminal_id,
      payload.direction,
      payload.occurred_at,
      payload.closed_by_staff_id ?? null,
    ],
  );
  await appendPosSaleEvent(
    client,
    payload.branch_id,
    POS_ATTENDANCE_EVENT_KIND,
    payload.attendance_id,
    payload,
  );
}

async function close(
  client: DatabaseClient,
  branchId: string,
  actor: StaffSession,
  shiftId: string,
  other: boolean,
) {
  const row = (
    await client.query<ShiftRow>(
      `SELECT ${SHIFT_COLUMNS} FROM local_personal_shifts WHERE id=$1 AND branch_id=$2 FOR UPDATE`,
      [shiftId, branchId],
    )
  ).rows[0];
  // Someone else's shift is found only by a shift manager through close-other.
  if (!row || row.state !== 'open' || (!other && row.staff_id !== actor.staff_id))
    throw new OrderError('PERSONAL_SHIFT_NOT_OPEN');
  const closed = (
    await client.query<ShiftRow>(
      `UPDATE local_personal_shifts SET state='closed',closed_at=clock_timestamp(),
         closed_terminal_id=$3,closed_by_staff_id=$4 WHERE id=$1 AND branch_id=$2
       RETURNING ${SHIFT_COLUMNS}`,
      [row.id, branchId, actor.terminal_id, actor.staff_id],
    )
  ).rows[0]!;
  const byOther = row.staff_id !== actor.staff_id;
  await mark(client, {
    attendance_id: randomUUID(),
    personal_shift_id: row.id,
    branch_id: branchId,
    staff_id: row.staff_id,
    terminal_id: actor.terminal_id,
    direction: 'out',
    occurred_at: closed.closed_at!.toISOString(),
    ...(byOther ? { closed_by_staff_id: actor.staff_id } : {}),
  });
  await audit(
    client,
    branchId,
    actor.staff_id,
    byOther ? 'personal_shift.closed_other' : 'personal_shift.closed',
    row.id,
  );
  return PosPersonalShiftCloseResultSchema.parse({
    closed: {
      ...view(closed),
      closed_at: closed.closed_at!.toISOString(),
      closed_terminal_id: closed.closed_terminal_id,
      closed_by_staff_id: closed.closed_by_staff_id,
    },
  });
}

/** GET pos/personal-shift: the open personal shift of the signed-in person, or null. */
export function currentPersonalShift(pool: DatabasePool, branchId: string, auth: StaffAuth) {
  return transaction(pool, async (client) => {
    const actor = await authenticateStaff(client, branchId, auth);
    requirePermission(actor, 'read');
    await requireReady(client);
    const row = (
      await client.query<ShiftRow>(
        `SELECT ${SHIFT_COLUMNS} FROM local_personal_shifts
         WHERE branch_id=$1 AND staff_id=$2 AND state='open'`,
        [branchId, actor.staff_id],
      )
    ).rows[0];
    return PosPersonalShiftStateSchema.parse({ shift: row ? view(row) : null });
  });
}

/** POST pos/personal-shift/open («Начать смену»): idempotent; an open shift is returned as is. */
export function openPersonalShift(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  key: string,
  input: unknown = {},
) {
  // No body, or an empty object.
  if (
    input !== undefined &&
    (input === null ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).length)
  )
    throw new OrderError('INVALID_REQUEST');
  return command(
    pool,
    branchId,
    auth,
    'checkout',
    'personal_shift.open',
    key,
    {},
    async (client, actor) => {
      await requireReady(client);
      const open = await openShiftOf(client, branchId, actor.staff_id);
      if (open) return PosPersonalShiftStateSchema.parse({ shift: view(open) });
      const row = (
        await client.query<ShiftRow>(
          `INSERT INTO local_personal_shifts(id,branch_id,staff_id,terminal_id) VALUES($1,$2,$3,$4)
           RETURNING ${SHIFT_COLUMNS}`,
          [randomUUID(), branchId, actor.staff_id, actor.terminal_id],
        )
      ).rows[0]!;
      await mark(client, {
        attendance_id: randomUUID(),
        personal_shift_id: row.id,
        branch_id: branchId,
        staff_id: row.staff_id,
        terminal_id: row.terminal_id,
        direction: 'in',
        occurred_at: row.opened_at.toISOString(),
      });
      await audit(client, branchId, actor.staff_id, 'personal_shift.opened', row.id);
      return PosPersonalShiftStateSchema.parse({ shift: view(row) });
    },
  );
}

/** POST pos/personal-shift/close («Закончить смену»): the person's own open shift, by its id. */
export function closePersonalShift(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  key: string,
  input: unknown,
) {
  const parsed = PosPersonalShiftCloseSchema.safeParse(input);
  if (!parsed.success) throw new OrderError('INVALID_REQUEST');
  return command(
    pool,
    branchId,
    auth,
    'checkout',
    'personal_shift.close',
    key,
    parsed.data,
    async (client, actor) => {
      await requireReady(client);
      return close(client, branchId, actor, parsed.data.personal_shift_id.toLowerCase(), false);
    },
  );
}

/** POST pos/personal-shift/close-other: a shift manager closes someone's forgotten shift. */
export function closeOtherPersonalShift(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  key: string,
  input: unknown,
) {
  const parsed = PosPersonalShiftCloseSchema.safeParse(input);
  if (!parsed.success) throw new OrderError('INVALID_REQUEST');
  return command(
    pool,
    branchId,
    auth,
    'manage',
    'personal_shift.close_other',
    key,
    parsed.data,
    async (client, actor) => {
      await requireReady(client);
      return close(client, branchId, actor, parsed.data.personal_shift_id.toLowerCase(), true);
    },
  );
}

/** GET pos/personal-shifts: the open personal shifts of the branch (shift manager only). */
export function listOpenPersonalShifts(pool: DatabasePool, branchId: string, auth: StaffAuth) {
  return transaction(pool, async (client) => {
    const actor = await authenticateStaff(client, branchId, auth);
    requirePermission(actor, 'manage');
    await lockBranch(client, branchId);
    await requireReady(client);
    const rows = (
      await client.query<ShiftRow & { name: string; role: string }>(
        `SELECT p.id,p.staff_id,p.terminal_id,p.state,p.opened_at,p.closed_at,p.closed_terminal_id,
           p.closed_by_staff_id,s.name,s.role
         FROM local_personal_shifts p JOIN local_staff s ON s.id=p.staff_id AND s.branch_id=p.branch_id
         WHERE p.branch_id=$1 AND p.state='open' ORDER BY p.opened_at,p.id LIMIT 500`,
        [branchId],
      )
    ).rows;
    const time = (await client.query('SELECT clock_timestamp() AS time')).rows[0].time as Date;
    return PosPersonalShiftListSchema.parse({
      shifts: rows.map((row) => ({ ...view(row), name: row.name, role: row.role })),
      server_time: time.toISOString(),
    });
  });
}
