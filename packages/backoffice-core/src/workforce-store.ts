import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { transaction, type DatabasePool, type DatabaseClient } from '@pickchick/database';
import { bearerManager, branchAccess } from '@pickchick/catalog-admin';
import { digest } from '@pickchick/commerce-core';
import { BackofficeError, parse } from './model.js';
import { requirePermission, resolveBackofficeRole } from './roles.js';
import { syncStaffRoster } from './pos-staff-roster.js';
import {
  WorkforceRequest,
  WorkforceSchemas,
  WorkMonth,
  WorkTime,
  WorkPlan,
  WorkPayroll,
  HourlyRate,
  PayScheme,
  WorkPayment,
  MealMatch,
  PAY_KINDS,
  calculateWorkforce,
  type MealSale,
  localWorkDate,
  monthWindow,
  type WorkRecord,
} from './workforce.js';

const fail = (code: ConstructorParameters<typeof BackofficeError>[0]): never => {
  throw new BackofficeError(code);
};
type Actor = { id: string; organization_id: string; role: 'manager' | 'analyst' };

/** Marks of unknown cash desk accounts listed at most (newest dropped first). */
export const POS_UNKNOWN_MARKS_LIMIT = 500;
export type PosUnknownMark = {
  attendance_id: string;
  staff_id: string;
  direction: 'in' | 'out';
  occurred_at: string;
  personal_shift_id: string;
  terminal_id: string;
  closed_by_staff_id: string | null;
};
/**
 * «Явки с кассы» (cloud 098): whether this cloud stores cash desk marks, and the marks of the
 * month whose edge account is no employee card of the branch («неизвестный сотрудник кассы»).
 * Those have no workforce event: the manager enters the hours of the right person by hand.
 * Before 098, or without SELECT on its ledger, both are empty.
 */
async function posAttendance(
  db: DatabaseClient,
  branch: string,
  window: { start: number; end: number },
) {
  const ready =
    (
      await db.query<{ ready: boolean }>(
        `SELECT CASE WHEN to_regclass('cloud_pos_attendance') IS NULL THEN false
           ELSE has_table_privilege('cloud_pos_attendance','SELECT') END AS ready`,
      )
    ).rows[0]?.ready === true;
  if (!ready)
    return {
      pos_attendance: false,
      pos_unknown_marks: [] as PosUnknownMark[],
      pos_unknown_truncated: false,
    };
  const rows = (
    await db.query<PosUnknownMark>(
      `SELECT attendance_id,staff_id,direction,occurred_at,personal_shift_id,terminal_id,
         closed_by_staff_id FROM cloud_pos_attendance
       WHERE branch_id=$1 AND employee_id IS NULL AND occurred_at >= $2 AND occurred_at < $3
       ORDER BY occurred_at,attendance_id LIMIT $4`,
      [branch, new Date(window.start), new Date(window.end), POS_UNKNOWN_MARKS_LIMIT + 1],
    )
  ).rows;
  return {
    pos_attendance: true,
    pos_unknown_marks: rows.slice(0, POS_UNKNOWN_MARKS_LIMIT),
    pos_unknown_truncated: rows.length > POS_UNKNOWN_MARKS_LIMIT,
  };
}

/**
 * «Персонал», slice 3 (cloud 099): whether this cloud stores pay schemes, payments and meal
 * matches (the kind CHECK of 099, found by its name). Before 099 the time sheet is exactly as
 * before and a command on these kinds answers NOT_READY.
 */
async function payReady(db: DatabaseClient) {
  return (
    (
      await db.query<{ ready: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='bo_workforce_records'::regclass
           AND conname='bo_workforce_records_kind_099_check') AS ready`,
      )
    ).rows[0]?.ready === true
  );
}
/** Staff meal sales of a month read at most; more is NOT_READY (never a truncated withholding). */
export const STAFF_MEALS_LIMIT = 5000;
/**
 * The paid staff meal sales of the month of the branch (cloud 073, «Питание персонала» with its
 * «Кому» text), each with its refunds; null when this cloud has no 099 or the API role cannot read
 * cloud_pos_sales and cloud_pos_refunds (the posSales receiver or the sales report gives it).
 */
async function staffMealSales(
  db: DatabaseClient,
  branch: string,
  month: string,
  ready: boolean,
): Promise<MealSale[] | null> {
  if (!ready) return null;
  const readable =
    (
      await db.query<{ ok: boolean }>(
        `SELECT CASE WHEN to_regclass('cloud_pos_sales') IS NULL OR to_regclass('cloud_pos_refunds') IS NULL
           THEN false ELSE has_table_privilege('cloud_pos_sales','SELECT')
             AND has_table_privilege('cloud_pos_refunds','SELECT') END AS ok`,
      )
    ).rows[0]?.ok === true;
  if (!readable) return null;
  const next = new Date(month + 'T00:00:00Z');
  next.setUTCMonth(next.getUTCMonth() + 1);
  const rows = (
    await db.query<MealSale>(
      `SELECT s.order_id,s.display_number,s.sold_at,s.business_date::text AS business_date,
         s.beneficiary,s.total_minor::text AS total_minor,
         coalesce((SELECT sum(r.amount_minor) FROM cloud_pos_refunds r
           WHERE r.branch_id=s.branch_id AND r.order_id=s.order_id),0)::text AS refunded_minor
       FROM cloud_pos_sales s
       WHERE s.branch_id=$1 AND s.revenue_kind='staff_meal' AND s.state='paid'
         AND s.business_date >= $2::date AND s.business_date < $3::date
       ORDER BY s.sold_at,s.order_id LIMIT $4`,
      [branch, month, next.toISOString().slice(0, 10), STAFF_MEALS_LIMIT + 1],
    )
  ).rows;
  if (rows.length > STAFF_MEALS_LIMIT) return fail('NOT_READY');
  return rows.map((r) => ({ ...r, sold_at: new Date(r.sold_at).toISOString() }));
}

/** Disabled until explicitly wired, migrated, provisioned and accepted. */
export class Workforce {
  constructor(
    private pool: DatabasePool,
    private enabled = false,
    /**
     * BACKOFFICE_ROLES_ENABLED (cutover CC-5): a shift manager sees no rates and payroll, so the
     * whole time sheet answers ROLE_FORBIDDEN; an accountant reads it like an analyst.
     */
    private options: {
      rolesEnabled?: boolean;
      /**
       * «Сотрудники и ПИН из кабинета» (cloud 097): BACKOFFICE_STAFF_ROSTER_ENABLED together with
       * BACKOFFICE_STAFF_POSITIONS_ENABLED. A removed card leaves the roster of the cash desk in a
       * new roster version (pos-staff-roster.ts syncStaffRoster), in the same transaction.
       */
      staffRosterEnabled?: boolean;
    } = {},
  ) {}
  private async scope(db: DatabaseClient, token: string, branch: string, write = false) {
    if (!this.enabled) return fail('SERVICE_UNAVAILABLE');
    parse(z.uuid(), branch);
    if (!/^[a-f0-9]{64}$/.test(token)) return fail('UNAUTHORIZED');
    // A cabinet session and role (cloud 100) only while BACKOFFICE_USERS_ENABLED is on; an
    // unknown bearer stays FORBIDDEN here as before.
    const person = await bearerManager(db, token);
    const access = person && (await branchAccess(db, person.id, person.organization_id, branch));
    if (!person || !access) return fail('FORBIDDEN');
    const actor: Actor = {
      id: person.id,
      organization_id: person.organization_id,
      role: access.role,
    };
    const { role } = await resolveBackofficeRole(
      db,
      actor.id,
      branch,
      actor.role,
      this.options.rolesEnabled === true,
      access.user,
    );
    requirePermission(role, write ? 'workforce.write' : 'workforce.read');
    return actor;
  }
  private async records(db: DatabaseClient, branch: string): Promise<WorkRecord[]> {
    const rows = (
      await db.query<WorkRecord>(
        'SELECT id,kind,revision,payload FROM bo_workforce_records WHERE branch_id=$1 ORDER BY id LIMIT 10001',
        [branch],
      )
    ).rows;
    if (rows.length > 10000) return fail('NOT_READY'); // Never calculate truncated pay.
    return rows;
  }
  /** Employee cards of the branch (payload: name, position_code, active, deleted). */
  private async employees(db: DatabaseClient, branch: string) {
    const employees = (
      await db.query<{ id: string; revision: number; payload: Record<string, unknown> }>(
        "SELECT id,revision,payload FROM bo_records WHERE branch_id=$1 AND kind='employee' ORDER BY payload->>'name',id LIMIT 1001",
        [branch],
      )
    ).rows;
    if (employees.length > 1000) return fail('NOT_READY');
    return employees;
  }
  private async snapshot(db: DatabaseClient, branch: string, month: string) {
    const records = await this.records(db, branch);
    const window = monthWindow(month);
    const events = (
      await db.query(
        'SELECT id,employee_id,source,external_id,occurred_at,direction,received_at,payload FROM bo_workforce_events WHERE branch_id=$1 AND occurred_at >= $2 AND occurred_at < $3 ORDER BY occurred_at,direction,id LIMIT 5001',
        [branch, new Date(window.start - 86400000), new Date(window.end + 86400000)],
      )
    ).rows;
    if (events.length > 5000) return fail('NOT_READY');
    const employees = await this.employees(db, branch);
    const linked = new Set(
      records
        .filter((r) => r.kind === 'time' && !(r.payload as Record<string, unknown>).deleted)
        .flatMap((r) => {
          const p = parse(WorkTime, r.payload);
          return p.status === 'approved' ? p.source_event_ids : [];
        }),
    );
    const unresolved = events.filter((e) => {
      const t = new Date(e.occurred_at).getTime();
      return t >= window.start && t < window.end && !linked.has(e.id);
    });
    const pos = await posAttendance(db, branch, window);
    const pay_ready = await payReady(db);
    const meals = await staffMealSales(db, branch, month, pay_ready);
    const period = (
      await db.query(
        'SELECT closed,revision,snapshot FROM bo_workforce_periods WHERE branch_id=$1 AND month=$2',
        [branch, month],
      )
    ).rows[0] ?? { closed: false, revision: 0, snapshot: null };
    const audit = (
      await db.query(
        "SELECT a.id,a.actor_id,m.name author,a.action,a.reason,a.created_at,a.before_value,a.after_value FROM bo_audit a JOIN catalog_managers m ON m.id=a.actor_id WHERE a.branch_id=$1 AND (a.action LIKE 'workforce.%' OR a.action='save:employee') ORDER BY a.created_at DESC,a.id DESC LIMIT 100",
        [branch],
      )
    ).rows;
    return {
      month,
      timezone: 'Asia/Almaty',
      employees,
      records,
      events,
      unresolved_events: unresolved.length,
      ...pos,
      /** Cloud 099: pay schemes, payments and meal matches (staff meals only with `meals_ready`). */
      pay_ready,
      meals_ready: meals !== null,
      period,
      calculation: calculateWorkforce(month, records, { employees, meals }),
      audit,
      audit_limit: 100,
      source_status: 'manual_import_only' as const,
    };
  }
  async read(token: string, branch: string, month: string) {
    parse(WorkMonth, month);
    return transaction(this.pool, async (db) => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const actor = await this.scope(db, token, branch);
      return { ...(await this.snapshot(db, branch, month)), role: actor.role, branch_id: branch };
    });
  }
  private async employee(db: DatabaseClient, branch: string, employee: string) {
    const found = (
      await db.query(
        "SELECT payload FROM bo_records WHERE branch_id=$1 AND kind='employee' AND id=$2 FOR SHARE",
        [branch, employee],
      )
    ).rows[0];
    if (!found) fail('NOT_FOUND');
    if (found.payload.deleted) fail('CONFLICT');
  }
  private async unlocked(
    db: DatabaseClient,
    branch: string,
    payload: Record<string, unknown>,
    kind: string,
  ) {
    const closed = (
      await db.query<{ month: string }>(
        'SELECT month::text FROM bo_workforce_periods WHERE branch_id=$1 AND closed',
        [branch],
      )
    ).rows;
    for (const { month } of closed) {
      if (
        kind === 'rate' &&
        String(payload.effective_date) <
          new Date(monthWindow(month).end + 5 * 3600000).toISOString().slice(0, 10) &&
        (!payload.valid_until || String(payload.valid_until) >= month)
      )
        fail('CONFLICT');
      if (
        kind === 'pay_scheme' &&
        String(payload.effective_from) <
          new Date(monthWindow(month).end + 5 * 3600000).toISOString().slice(0, 10)
      )
        fail('CONFLICT');
      if (
        (kind === 'bonus' || kind === 'payroll' || kind === 'meal_match') &&
        payload.month === month
      )
        fail('CONFLICT');
      if (kind === 'payment' && String(payload.date).slice(0, 7) === month.slice(0, 7))
        fail('CONFLICT');
      if (
        kind === 'plan' &&
        (localWorkDate(String(payload.start)).slice(0, 7) === month.slice(0, 7) ||
          localWorkDate(String(payload.end)).slice(0, 7) === month.slice(0, 7))
      )
        fail('CONFLICT');
      if (kind === 'time') {
        const time = parse(WorkTime, payload),
          w = monthWindow(month);
        if (
          time.date.slice(0, 7) === month.slice(0, 7) ||
          time.intervals.some((s) => Date.parse(s.start) < w.end && Date.parse(s.end) > w.start)
        )
          fail('CONFLICT');
      }
    }
  }
  async command(token: string, branch: string, input: unknown) {
    const request = parse(WorkforceRequest, input),
      hash = digest({ branch, request });
    return transaction(this.pool, async (db) => {
      const actor = await this.scope(db, token, branch, true);
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'workforce-request:' + actor.id + ':' + request.request_id,
      ]);
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'workforce:' + branch,
      ]);
      const prior = (
        await db.query(
          'SELECT digest,result FROM bo_workforce_commands WHERE actor_id=$1 AND request_id=$2',
          [actor.id, request.request_id],
        )
      ).rows[0];
      if (prior) {
        if (prior.digest !== hash) return fail('CONFLICT');
        return prior.result;
      }
      const c = request.command;
      let before: unknown = null;
      let result: Record<string, unknown>;
      if (c.type === 'delete') {
        // Serialize shared employee edits with the legacy BO route as well.
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          'bo:branch:' + branch,
        ]);
        const employee = c.kind === 'employee';
        if ((PAY_KINDS as readonly string[]).includes(c.kind) && !(await payReady(db)))
          return fail('NOT_READY');
        const old = (
          await db.query<WorkRecord>(
            employee
              ? "SELECT id,kind,revision,payload FROM bo_records WHERE branch_id=$1 AND kind='employee' AND id=$2 FOR UPDATE"
              : 'SELECT id,kind,revision,payload FROM bo_workforce_records WHERE branch_id=$1 AND id=$2 FOR UPDATE',
            [branch, c.id],
          )
        ).rows[0];
        if (!old) return fail('NOT_FOUND');
        const payload = old.payload as Record<string, unknown>;
        if (old.kind !== c.kind || old.revision !== c.expected_revision || payload.deleted)
          return fail('CONFLICT');
        if (employee) {
          // Remove erroneous cards only after their working entries are corrected.
          // Cash shifts and immutable device events retain their employee identity.
          const dependencies = await db.query(
            `SELECT 1 FROM bo_workforce_records WHERE branch_id=$1 AND employee_id=$2 AND payload->>'deleted' IS DISTINCT FROM 'true'
            UNION ALL SELECT 1 FROM bo_workforce_events WHERE branch_id=$1 AND employee_id=$2
            UNION ALL SELECT 1 FROM bo_records WHERE branch_id=$1 AND kind='shift' AND payload->>'employee_id'=$2::text LIMIT 1`,
            [branch, c.id],
          );
          if (dependencies.rowCount) return fail('NOT_READY');
        } else await this.unlocked(db, branch, payload, c.kind);
        before = old;
        const removed = { ...payload, deleted: true, ...(employee ? { active: false } : {}) };
        await db.query(
          employee
            ? "UPDATE bo_records SET revision=revision+1,payload=$3,updated_at=clock_timestamp() WHERE branch_id=$1 AND kind='employee' AND id=$2"
            : 'UPDATE bo_workforce_records SET revision=revision+1,payload=$3,updated_at=clock_timestamp() WHERE branch_id=$1 AND id=$2',
          [branch, c.id, JSON.stringify(removed)],
        );
        result = { id: c.id, revision: c.expected_revision + 1, deleted: true };
        if (employee && this.options.staffRosterEnabled === true)
          await syncStaffRoster(db, branch, actor.id);
      } else if (c.type === 'save') {
        const payload = parse(
          WorkforceSchemas[c.kind] as z.ZodType<Record<string, unknown>>,
          c.payload,
        );
        if (payload.deleted) return fail('INVALID_REQUEST');
        if ((PAY_KINDS as readonly string[]).includes(c.kind) && !(await payReady(db)))
          return fail('NOT_READY');
        // A pay scheme belongs to a position, a meal match may be «не удерживать» (no person).
        if (typeof payload.employee_id === 'string')
          await this.employee(db, branch, payload.employee_id);
        const old = (
          await db.query<WorkRecord>(
            'SELECT id,kind,revision,payload FROM bo_workforce_records WHERE branch_id=$1 AND id=$2',
            [branch, c.id],
          )
        ).rows[0];
        if ((old?.revision ?? 0) !== c.expected_revision || (old && old.kind !== c.kind))
          return fail('CONFLICT');
        if (old) {
          const previous = old.payload as Record<string, unknown>;
          if (previous.deleted) return fail('CONFLICT');
          if (c.kind !== 'meal_match' && previous.employee_id !== payload.employee_id)
            fail('CONFLICT');
          // A pay scheme keeps its position and date; a meal match its month and text.
          if (
            c.kind === 'pay_scheme' &&
            (previous.position_code !== payload.position_code ||
              previous.effective_from !== payload.effective_from)
          )
            fail('CONFLICT');
          if (
            c.kind === 'meal_match' &&
            (previous.month !== payload.month || previous.beneficiary !== payload.beneficiary)
          )
            fail('CONFLICT');
          // A payment is only voided, with a reason, and stays voided.
          if (
            c.kind === 'payment' &&
            (previous.status !== 'active' ||
              payload.status !== 'voided' ||
              digest({ ...previous, status: 'voided', void_reason: payload.void_reason }) !==
                digest(payload))
          )
            fail('CONFLICT');
          // Correction is allowed only in open periods, with revision and audit.
          // Preserve the effective date; a future change is a separate rate.
          if (c.kind === 'rate' && previous.effective_date !== payload.effective_date)
            fail('CONFLICT');
          await this.unlocked(db, branch, previous, c.kind);
        }
        if (c.kind === 'payment' && !old && payload.status !== 'active') fail('INVALID_REQUEST');
        await this.unlocked(db, branch, payload, c.kind);
        const records = await this.records(db, branch);
        const others = records.filter(
          (r) => r.id !== c.id && !(r.payload as Record<string, unknown>).deleted,
        );
        if (c.kind === 'rate') {
          const rate = parse(HourlyRate, payload);
          if (
            others.some(
              (r) =>
                r.kind === 'rate' &&
                (r.payload as Record<string, unknown>).employee_id === rate.employee_id &&
                (r.payload as Record<string, unknown>).effective_date === rate.effective_date,
            )
          )
            fail('CONFLICT');
        }
        if (c.kind === 'pay_scheme') {
          const scheme = parse(PayScheme, payload);
          if (
            others.some(
              (r) =>
                r.kind === 'pay_scheme' &&
                (r.payload as Record<string, unknown>).position_code === scheme.position_code &&
                (r.payload as Record<string, unknown>).effective_from === scheme.effective_from,
            )
          )
            fail('CONFLICT');
        }
        if (c.kind === 'meal_match') {
          const match = parse(MealMatch, payload);
          if (
            others.some(
              (r) =>
                r.kind === 'meal_match' &&
                (r.payload as Record<string, unknown>).month === match.month &&
                (r.payload as Record<string, unknown>).beneficiary === match.beneficiary,
            )
          )
            fail('CONFLICT');
        }
        if (c.kind === 'payment') {
          const payment = parse(WorkPayment, payload);
          if (!old && Date.parse(payment.date + 'T00:00:00+05:00') > Date.now())
            fail('INVALID_REQUEST');
        }
        if (
          c.kind === 'payroll' &&
          others.some(
            (r) =>
              r.kind === 'payroll' &&
              (r.payload as Record<string, unknown>).employee_id === payload.employee_id &&
              (r.payload as Record<string, unknown>).month === payload.month &&
              (r.payload as Record<string, unknown>).status !== 'voided',
          ) &&
          payload.status !== 'voided'
        )
          fail('CONFLICT');
        if (
          old &&
          ['time', 'payroll'].includes(c.kind) &&
          digest((old.payload as Record<string, unknown>).source ?? null) !==
            digest(payload.source ?? null)
        )
          fail('CONFLICT');
        if (c.kind === 'payroll') {
          const payroll = parse(WorkPayroll, payload);
          if (payroll.status === 'approved' && payroll.base_override_minor === null) {
            const calculation = calculateWorkforce(
              payroll.month,
              [
                ...others,
                { id: c.id, kind: 'payroll', revision: c.expected_revision + 1, payload },
              ],
              { employees: await this.employees(db, branch) },
            );
            if (calculation.issues.some((issue) => issue.employee_id === payroll.employee_id))
              fail('NOT_READY');
          }
        }
        if (c.kind === 'plan') {
          const p = parse(WorkPlan, payload);
          if (
            p.status !== 'cancelled' &&
            others.some((r) => {
              if (r.kind !== 'plan') return false;
              const q = parse(WorkPlan, r.payload);
              return (
                q.employee_id === p.employee_id &&
                q.status !== 'cancelled' &&
                Date.parse(p.start) < Date.parse(q.end) &&
                Date.parse(p.end) > Date.parse(q.start)
              );
            })
          )
            fail('CONFLICT');
        }
        if (c.kind === 'time') {
          const time = parse(WorkTime, payload);
          if (
            time.status !== 'voided' &&
            others.some(
              (r) =>
                r.kind === 'time' &&
                (r.payload as Record<string, unknown>).employee_id === time.employee_id &&
                (r.payload as Record<string, unknown>).date === time.date &&
                (r.payload as Record<string, unknown>).status !== 'voided',
            )
          )
            fail('CONFLICT');
          if (
            (time.paid_duration_ms !== undefined &&
              Date.parse(time.date + 'T00:00:00+05:00') + time.paid_duration_ms > Date.now()) ||
            time.intervals.some((s) => Date.parse(s.end) > Date.now())
          )
            fail('INVALID_REQUEST');
          const linked = (
            await db.query(
              'SELECT id,employee_id,occurred_at FROM bo_workforce_events WHERE branch_id=$1 AND id=ANY($2::uuid[])',
              [branch, time.source_event_ids],
            )
          ).rows;
          if (
            linked.length !== time.source_event_ids.length ||
            linked.some(
              (e) =>
                e.employee_id !== time.employee_id ||
                Math.abs(
                  Date.parse(time.date + 'T00:00:00+05:00') - new Date(e.occurred_at).getTime(),
                ) >
                  2 * 86400000,
            )
          )
            fail('INVALID_REQUEST');
          if (
            time.status === 'approved' &&
            others.some(
              (r) =>
                r.kind === 'time' &&
                parse(WorkTime, r.payload).status === 'approved' &&
                parse(WorkTime, r.payload).source_event_ids.some((v) =>
                  time.source_event_ids.includes(v),
                ),
            )
          )
            fail('CONFLICT');
          // Also check overnight overlaps across dates and month boundaries.
          for (const r of others.filter((r) => r.kind === 'time')) {
            const q = parse(WorkTime, r.payload);
            if (
              q.employee_id === time.employee_id &&
              q.status !== 'voided' &&
              time.status !== 'voided' &&
              ((time.paid_duration_ms !== undefined &&
                q.intervals.some(
                  (s) =>
                    localWorkDate(s.start) <= time.date &&
                    localWorkDate(new Date(Date.parse(s.end) - 1).toISOString()) >= time.date,
                )) ||
                (q.paid_duration_ms !== undefined &&
                  time.intervals.some(
                    (s) =>
                      localWorkDate(s.start) <= q.date &&
                      localWorkDate(new Date(Date.parse(s.end) - 1).toISOString()) >= q.date,
                  )) ||
                time.intervals.some((s) =>
                  q.intervals.some(
                    (t) =>
                      Date.parse(s.start) < Date.parse(t.end) &&
                      Date.parse(s.end) > Date.parse(t.start),
                  ),
                ))
            )
              fail('CONFLICT');
          }
        }
        before = old ?? null;
        await db.query(
          'INSERT INTO bo_workforce_records(id,branch_id,kind,employee_id,revision,payload) VALUES($1,$2,$3,$4,1,$5) ON CONFLICT(branch_id,id) DO UPDATE SET revision=bo_workforce_records.revision+1,payload=excluded.payload,updated_at=clock_timestamp()',
          [c.id, branch, c.kind, payload.employee_id ?? null, JSON.stringify(payload)],
        );
        result = { id: c.id, revision: c.expected_revision + 1 };
      } else if (c.type === 'import') {
        let inserted = 0;
        for (const event of c.events) {
          await this.employee(db, branch, event.employee_id);
          if (Date.parse(event.occurred_at) > Date.now() + 60000) fail('INVALID_REQUEST');
          const old = (
            await db.query(
              'SELECT payload FROM bo_workforce_events WHERE branch_id=$1 AND source=$2 AND external_id=$3',
              [branch, c.source, event.external_id],
            )
          ).rows[0];
          if (old) {
            if (digest(old.payload) !== digest(event)) fail('CONFLICT');
            continue;
          }
          await db.query(
            'INSERT INTO bo_workforce_events(id,branch_id,employee_id,source,external_id,occurred_at,direction,payload,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
            [
              randomUUID(),
              branch,
              event.employee_id,
              c.source,
              event.external_id,
              event.occurred_at,
              event.direction,
              JSON.stringify(event),
              actor.id,
            ],
          );
          inserted++;
        }
        result = { inserted, duplicates: c.events.length - inserted };
      } else if (c.type === 'generate_payroll') {
        const snap = await this.snapshot(db, branch, c.month);
        if (snap.period.closed) fail('CONFLICT');
        const created: string[] = [];
        for (const line of snap.calculation.lines) {
          if (
            snap.records.some(
              (r) =>
                r.kind === 'payroll' &&
                !(r.payload as Record<string, unknown>).deleted &&
                (r.payload as Record<string, unknown>).status !== 'voided' &&
                (r.payload as Record<string, unknown>).employee_id === line.employee_id &&
                (r.payload as Record<string, unknown>).month === c.month,
            )
          )
            continue;
          const id = randomUUID();
          const payload = {
            employee_id: line.employee_id,
            month: c.month,
            status: 'draft',
            base_override_minor: null,
            items: [],
            note: 'Автоматическая база по подтверждённому табелю, ставкам и схемам должностей. Требуется проверка.',
          };
          await db.query(
            'INSERT INTO bo_workforce_records(id,branch_id,kind,employee_id,revision,payload) VALUES($1,$2,$3,$4,1,$5)',
            [id, branch, 'payroll', line.employee_id, JSON.stringify(payload)],
          );
          created.push(id);
        }
        // The statement (cloud 099) as it stood: accrued, withheld, paid and to pay per person.
        result = {
          month: c.month,
          created,
          statement: snap.calculation.statement.map((l) => ({
            employee_id: l.employee_id,
            accrued_minor: l.accrued_minor,
            withheld_minor: l.withheld_minor,
            paid_minor: l.paid_minor,
            to_pay_minor: l.to_pay_minor,
          })),
        };
      } else {
        const snap = await this.snapshot(db, branch, c.month);
        if (snap.period.revision !== c.expected_revision || snap.period.closed === c.closed)
          fail('CONFLICT');
        if (c.closed && monthWindow(c.month).end > Date.now()) fail('NOT_READY');
        if (c.closed && (snap.unresolved_events || snap.calculation.issues.length))
          fail('NOT_READY');
        before = snap.period;
        await db.query(
          'INSERT INTO bo_workforce_periods(branch_id,month,closed,revision,snapshot) VALUES($1,$2,$3,1,$4) ON CONFLICT(branch_id,month) DO UPDATE SET closed=excluded.closed,revision=bo_workforce_periods.revision+1,snapshot=excluded.snapshot',
          [
            branch,
            c.month,
            c.closed,
            JSON.stringify({
              calculation: snap.calculation,
              records: snap.records,
              closed_by: actor.id,
            }),
          ],
        );
        result = { month: c.month, closed: c.closed, revision: c.expected_revision + 1 };
      }
      await db.query(
        'INSERT INTO bo_audit(id,branch_id,organization_id,actor_id,request_id,action,entity_id,reason,before_value,after_value) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [
          randomUUID(),
          branch,
          actor.organization_id,
          actor.id,
          request.request_id,
          'workforce.' + c.type,
          result.id ?? null,
          request.reason,
          JSON.stringify(before),
          JSON.stringify(
            c.type === 'delete'
              ? { ...c, deleted: true }
              : c.type === 'generate_payroll'
                ? { ...c, ...result }
                : c,
          ),
        ],
      );
      await db.query(
        'INSERT INTO bo_workforce_commands(actor_id,request_id,branch_id,digest,result) VALUES($1,$2,$3,$4,$5)',
        [actor.id, request.request_id, branch, hash, JSON.stringify(result)],
      );
      return result;
    });
  }
}
