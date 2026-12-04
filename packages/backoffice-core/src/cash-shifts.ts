import { z } from 'zod';
import type { DatabaseClient } from '@pickchick/database';
import { BackofficeError as ErrorCode, parse } from './model.js';
import { NO_REVENUE_METHODS, SALES_REPORT_METHODS } from './sales-report.js';
import { cashierReportsReadable, posDayReadable, posStaffNames, posTerminals } from './pos-day.js';

/**
 * «Кассовые смены и их приём» (stage 4 «Касса и зал», owner 04.12.2026; cloud 095,
 * docs/operations/backoffice-cash-shifts.md): the iiko «Кассовые смены» of the back office.
 *
 * - Read: GET .../ops/cash-shifts?from=YYYY-MM-DD&to=YYYY-MM-DD[&terminal_id=uuid][&accepted=only]
 *   while BACKOFFICE_POS_DAY_ENABLED is on (exactly when ops/pos-day is), every role. Without
 *   from/to the last 7 Almaty days up to today; at most 31 days. The shifts of each cash desk
 *   opened in the window: the frozen Z reports (cloud_pos_shift_reports, cloud 073) and the shifts
 *   of the cashier reports that have no Z yet (cloud_cashier_shifts, cloud 033), as ops/pos-day
 *   takes them. A shift belongs to the Almaty day it was opened (its business_date).
 * - Command: cash_shift_accept {shift_id, comment?} (envelope of POST .../commands, right
 *   cash_shifts.accept: the manager and the shift manager). Only a shift of this branch with its Z,
 *   once. The comment (3-300 characters) is required when the shift has a cash discrepancy, a Kaspi
 *   terminal discrepancy or Webkassa receipts still pending; it explains them.
 *
 * Numbers: a shift's `number` is its place among every shift of its cash desk the cloud knows
 * (Z reports and cashier reports, all time), in the order of opening, from 1. The cash desks are
 * «Касса 1», «Касса 2», ... as everywhere in «Касса» (pos-day.ts posTerminals).
 *
 * Money (whole tiyn in strings, BigInt sums): the revenue of a shift is sales minus refunds (voids
 * included) of the revenue methods; staff meals and marketing are never revenue
 * (NO_REVENUE_METHODS). cash_minor is the cash method, cashless_minor every other revenue method.
 * A closed shift is read from its Z (the methods as the cashier closed them); an open one from the
 * cloud 073 projections of its sales and refunds so far (zero without them). The card is the Z:
 * «Наличные в кассе» and the methods and channels; final_withdrawal_minor and the closing balance
 * come from a Z that carries them (edge 033, step 3 of the doc); without them the withdrawal is
 * null and the closing balance is the counted cash.
 *
 * Without cloud 095 or SELECT on it the list answers coverage.acceptances=false and no shift is
 * accepted; without INSERT (grants `write`) accept_available is false and the command NOT_READY.
 */

type Db = Pick<DatabaseClient, 'query'>;
type Row = Record<string, unknown>;

/** The relation of cloud 095 (cash-shifts-grants.mjs). */
export const CASH_SHIFTS_RELATIONS = Object.freeze(['bo_cash_shift_acceptances']);
/** The right of cash_shift_accept (roles.ts BACKOFFICE_P1_PERMISSIONS). */
export const CASH_SHIFTS_ACCEPT_PERMISSION = 'cash_shifts.accept' as const;
/** Days of the window: the default (today and the 6 before) and the most one read may take. */
export const CASH_SHIFTS_LIMITS = Object.freeze({ default_days: 7, max_days: 31 });
/** The comment of an acceptance, trimmed. */
export const CASH_SHIFT_COMMENT = Object.freeze({ min: 3, max: 300 });

const calendarDay = z.iso.date().refine((value) => {
  const date = new Date(`${value}T00:00:00Z`);
  return (
    value >= '2000-01-01' &&
    value <= '2099-12-31' &&
    Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
});
/** An Almaty window (both ends or neither), optionally one cash desk and only accepted shifts. */
export const CashShiftsQuery = z
  .strictObject({
    from: calendarDay.optional(),
    to: calendarDay.optional(),
    terminal_id: z.uuid().optional(),
    accepted: z.literal('only').optional(),
  })
  .refine((q) => (q.from === undefined) === (q.to === undefined));
export type CashShiftsQueryInput = z.infer<typeof CashShiftsQuery>;

const DAY_MS = 86400000;
const almatyDate = (v: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(v);
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
const big = (v: unknown) => BigInt(String(v ?? '0'));
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));
const text = (v: unknown) => (typeof v === 'string' ? v : null);

/** The window of a query: the default last 7 Almaty days, from <= to, at most 31 days. */
export function cashShiftsWindow(q: CashShiftsQueryInput, now: Date) {
  const to = q.to ?? almatyDate(now);
  const from = q.from ?? addDays(to, 1 - CASH_SHIFTS_LIMITS.default_days);
  if (from > to || daysBetween(from, to) > CASH_SHIFTS_LIMITS.max_days)
    throw new ErrorCode('INVALID_REQUEST');
  return { from, to };
}

const privileges = async (db: Db, right: 'SELECT' | 'INSERT') =>
  (
    await db.query<{ ok: boolean | null }>(
      `SELECT bool_and(to_regclass(t) IS NOT NULL
         AND coalesce(has_table_privilege(current_user, to_regclass(t), $2), false)) AS ok
       FROM unnest($1::text[]) t`,
      [CASH_SHIFTS_RELATIONS, right],
    )
  ).rows[0]?.ok === true;
/** cloud 095 is installed and the role may read the acceptances (grants `on`). */
export const cashShiftsReadable = (db: Db) => privileges(db, 'SELECT');
/** The role may also accept (grants `write`: SELECT and INSERT). */
export async function cashShiftsWritable(db: Db) {
  return (await privileges(db, 'SELECT')) && (await privileges(db, 'INSERT'));
}

type MethodSum = { sales: bigint; refunds: bigint; count: number };
/** Cash and cashless revenue of the per-method sums (module comment). */
export function shiftRevenue(methods: ReadonlyMap<string, MethodSum>) {
  let cash = 0n,
    cashless = 0n;
  for (const [method, v] of methods) {
    if ((NO_REVENUE_METHODS as readonly string[]).includes(method)) continue;
    if (method === 'cash') cash += v.sales - v.refunds;
    else cashless += v.sales - v.refunds;
  }
  return { cash_minor: cash, cashless_minor: cashless, total_minor: cash + cashless };
}
/** The methods of a Z report as sums (unknown or malformed entries are left out). */
function zMethods(report: Row): Map<string, MethodSum> {
  const out = new Map<string, MethodSum>();
  for (const m of Array.isArray(report['methods']) ? (report['methods'] as Row[]) : []) {
    if (typeof m['method'] !== 'string') continue;
    out.set(m['method'], {
      sales: big(m['sales_minor']),
      refunds: big(m['refunds_minor']),
      count: Number(m['count'] ?? 0),
    });
  }
  return out;
}

/**
 * Webkassa receipts still pending of each shift (cloud 073): of its sales and of the refunds made
 * in it, as the day of the cash desk attributes them. Empty without the 073 rights.
 */
export async function pendingFiscalByShift(
  db: Db,
  branch: string,
  shiftIds: readonly string[],
): Promise<Map<string, number>> {
  if (!shiftIds.length) return new Map();
  const rows = (
    await db.query<{ shift_id: string; n: number }>(
      `SELECT shift_id::text AS shift_id,count(*)::int AS n FROM (
         SELECT s.shift_id FROM cloud_pos_fiscal_receipts f JOIN cloud_pos_sales s
           ON s.order_id=f.order_id AND s.branch_id=f.branch_id
         WHERE f.branch_id=$1 AND f.kind='sale' AND f.state='pending' AND s.shift_id=ANY($2::uuid[])
         UNION ALL
         SELECT r.shift_id FROM cloud_pos_fiscal_receipts f JOIN cloud_pos_refunds r
           ON r.refund_id=f.refund_id AND r.order_id=f.order_id AND r.branch_id=f.branch_id
         WHERE f.branch_id=$1 AND f.kind='refund' AND f.state='pending' AND r.shift_id=ANY($2::uuid[])
       ) p GROUP BY shift_id`,
      [branch, shiftIds],
    )
  ).rows;
  return new Map(rows.map((r) => [r.shift_id, r.n]));
}

/** Per-method sums of the sales and refunds of shifts so far (cloud 073), for shifts without Z. */
async function projectedMethods(db: Db, branch: string, shiftIds: readonly string[]) {
  const out = new Map<string, Map<string, MethodSum>>();
  if (!shiftIds.length) return out;
  const of = (shift: string, method: string) => {
    let m = out.get(shift);
    if (!m) out.set(shift, (m = new Map()));
    let v = m.get(method);
    if (!v) m.set(method, (v = { sales: 0n, refunds: 0n, count: 0 }));
    return v;
  };
  for (const r of (
    await db.query<{ shift_id: string; method: string; n: number; amount: string }>(
      `SELECT s.shift_id::text AS shift_id,t.method,count(*)::int AS n,sum(t.amount_minor)::text AS amount
       FROM cloud_pos_tenders t JOIN cloud_pos_sales s ON s.order_id=t.order_id AND s.branch_id=t.branch_id
       WHERE s.branch_id=$1 AND s.shift_id=ANY($2::uuid[]) GROUP BY 1,2`,
      [branch, shiftIds],
    )
  ).rows) {
    const v = of(r.shift_id, r.method);
    v.sales += big(r.amount);
    v.count += r.n;
  }
  for (const r of (
    await db.query<{ shift_id: string; method: string; amount: string }>(
      `SELECT r.shift_id::text AS shift_id,p.method,sum(p.amount_minor)::text AS amount
       FROM cloud_pos_refund_tenders p JOIN cloud_pos_refunds r ON r.refund_id=p.refund_id AND r.branch_id=p.branch_id
       WHERE r.branch_id=$1 AND r.shift_id=ANY($2::uuid[]) GROUP BY 1,2`,
      [branch, shiftIds],
    )
  ).rows)
    of(r.shift_id, r.method).refunds += big(r.amount);
  return out;
}

type Known = {
  shift_id: string;
  terminal_id: string;
  opened_at: Date;
  z: { closed_at: Date; report: Row; discrepancy_minor: string } | null;
  cashier: Row | null;
};
/**
 * Every shift of the branch the cloud knows, with its number on its cash desk (module comment):
 * the Z reports (with `pos`) and the cashier reports (with `cashier`); a Z decides the desk and
 * the opening of its shift.
 */
async function knownShifts(db: Db, branch: string, sources: { pos: boolean; cashier: boolean }) {
  const ids = new Map<string, { terminal_id: string; opened_at: Date }>();
  if (sources.cashier)
    for (const r of (
      await db.query<{ shift_id: string; terminal_id: string | null; opened_at: Date | null }>(
        `SELECT id::text AS shift_id,payload->>'terminal_id' AS terminal_id,
           (payload->>'opened_at')::timestamptz AS opened_at
         FROM cloud_cashier_shifts WHERE branch_id=$1`,
        [branch],
      )
    ).rows)
      if (r.terminal_id && r.opened_at)
        ids.set(r.shift_id, { terminal_id: r.terminal_id.toLowerCase(), opened_at: r.opened_at });
  if (sources.pos)
    for (const r of (
      await db.query<{ shift_id: string; terminal_id: string; opened_at: Date }>(
        `SELECT shift_id::text AS shift_id,terminal_id::text AS terminal_id,opened_at
         FROM cloud_pos_shift_reports WHERE branch_id=$1`,
        [branch],
      )
    ).rows)
      ids.set(r.shift_id, { terminal_id: r.terminal_id, opened_at: r.opened_at });
  const byDesk = new Map<string, string[]>();
  for (const [id, v] of ids) byDesk.set(v.terminal_id, [...(byDesk.get(v.terminal_id) ?? []), id]);
  const number = new Map<string, number>();
  for (const list of byDesk.values())
    list
      .sort(
        (a, b) =>
          ids.get(a)!.opened_at.getTime() - ids.get(b)!.opened_at.getTime() || a.localeCompare(b),
      )
      .forEach((id, i) => number.set(id, i + 1));
  return { ids, number };
}

/** The acceptances of `shiftIds` with the name of who accepted (cloud 095). */
async function acceptancesOf(db: Db, branch: string, shiftIds: readonly string[]) {
  if (!shiftIds.length) return new Map<string, Row>();
  const rows = (
    await db.query<Row>(
      `SELECT a.shift_id::text AS shift_id,a.actor_id::text AS actor_id,m.name AS actor_name,a.accepted_at,
         a.comment FROM bo_cash_shift_acceptances a LEFT JOIN catalog_managers m ON m.id=a.actor_id
       WHERE a.branch_id=$1 AND a.shift_id=ANY($2::uuid[])`,
      [branch, shiftIds],
    )
  ).rows;
  return new Map(rows.map((r) => [String(r['shift_id']), r]));
}
const acceptanceView = (a: Row) => ({
  actor: { id: String(a['actor_id']), name: text(a['actor_name']) },
  accepted_at: iso(a['accepted_at'])!,
  comment: text(a['comment']),
});

export type CashShiftStaff = { staff_id: string; name: string | null } | null;
export type CashShiftMethodRow = {
  method: string;
  sales_minor: string;
  refunds_minor: string;
  count: number;
};
export type CashShiftCard = {
  opening_cash_minor: string;
  cash_sales_minor: string;
  cash_refunds_minor: string;
  cash_in_minor: string;
  cash_out_minor: string;
  expected_cash_minor: string;
  counted_cash_minor: string | null;
  final_withdrawal_minor: string | null;
  closing_balance_minor: string | null;
  methods: CashShiftMethodRow[];
  channels: { sales_channel: string; total_minor: string; count: number }[];
};
export type CashShiftAcceptance = {
  actor: { id: string; name: string | null };
  accepted_at: string;
  comment: string | null;
};
export type CashShiftView = {
  shift_id: string;
  number: number;
  business_date: string;
  opened_at: string;
  closed_at: string | null;
  status: 'open' | 'closed' | 'accepted';
  cash_minor: string;
  cashless_minor: string;
  total_minor: string;
  opened_by: CashShiftStaff;
  closed_by: CashShiftStaff;
  discrepancy_minor: string | null;
  terminal_discrepancy_minor: string | null;
  pending_fiscal: number;
  card: CashShiftCard | null;
  acceptance: CashShiftAcceptance | null;
};
export type CashShiftsView = {
  schema_version: 1;
  branch_id: string;
  timezone: 'Asia/Almaty';
  from: string;
  to: string;
  accept_available: boolean;
  coverage: { pos_tables: boolean; acceptances: boolean };
  desks: {
    terminal_id: string;
    desk_number: number | null;
    label: string;
    shifts: CashShiftView[];
    totals: { cash_minor: string; cashless_minor: string; total_minor: string };
  }[];
};

/** The card of a closed shift from its Z (module comment). */
function cardOf(report: Row): CashShiftCard {
  const methods = zMethods(report);
  const counted = text(report['counted_cash_minor']);
  const withdrawal = text(report['final_withdrawal_minor']);
  const channels = Array.isArray(report['channels']) ? (report['channels'] as Row[]) : [];
  return {
    opening_cash_minor: String(report['opening_cash_minor'] ?? '0'),
    cash_sales_minor: String(report['cash_sales_minor'] ?? '0'),
    cash_refunds_minor: String(report['cash_refunds_minor'] ?? '0'),
    cash_in_minor: String(report['cash_in_minor'] ?? '0'),
    cash_out_minor: String(report['cash_out_minor'] ?? '0'),
    expected_cash_minor: String(report['expected_cash_minor'] ?? '0'),
    counted_cash_minor: counted,
    // Step 3 of the doc (edge 033): the Z of a point that took a final withdrawal carries it and
    // the closing balance (the wire model checked both); any other Z: null and the counted cash.
    final_withdrawal_minor: withdrawal,
    closing_balance_minor: withdrawal === null ? counted : text(report['closing_balance_minor']),
    methods: SALES_REPORT_METHODS.map((method) => {
      const v = methods.get(method);
      return {
        method,
        sales_minor: (v?.sales ?? 0n).toString(),
        refunds_minor: (v?.refunds ?? 0n).toString(),
        count: v?.count ?? 0,
      };
    }),
    channels: channels.map((c) => ({
      sales_channel: String(c['sales_channel']),
      total_minor: String(c['total_minor'] ?? '0'),
      count: Number(c['count'] ?? 0),
    })),
  };
}

/**
 * GET .../ops/cash-shifts (module comment). `access.canAccept`: the actor has cash_shifts.accept;
 * accept_available also needs the 095 write rights.
 */
export async function readCashShifts(
  db: Db,
  branch: string,
  input: unknown,
  now: Date,
  access: { canAccept: boolean },
): Promise<CashShiftsView> {
  const q = parse(CashShiftsQuery, input);
  const { from, to } = cashShiftsWindow(q, now);
  const terminal = q.terminal_id?.toLowerCase() ?? null;
  const pos = await posDayReadable(db);
  const cashier = await cashierReportsReadable(db);
  const acceptances = await cashShiftsReadable(db);
  const writable = acceptances && (await cashShiftsWritable(db));
  const { ids, number } = await knownShifts(db, branch, { pos, cashier });

  // The shifts opened in the window (Almaty day of opening), optionally of one cash desk.
  const listed = [...ids.entries()]
    .filter(([, v]) => {
      const day = almatyDate(v.opened_at);
      return day >= from && day <= to && (!terminal || v.terminal_id === terminal);
    })
    .map(([id]) => id);
  const known = new Map<string, Known>();
  for (const id of listed) known.set(id, { shift_id: id, ...ids.get(id)!, z: null, cashier: null });
  if (pos && listed.length)
    for (const r of (
      await db.query<Row>(
        `SELECT shift_id::text AS shift_id,closed_at,report,discrepancy_minor::text AS discrepancy_minor
         FROM cloud_pos_shift_reports WHERE branch_id=$1 AND shift_id=ANY($2::uuid[])`,
        [branch, listed],
      )
    ).rows)
      known.get(String(r['shift_id']))!.z = {
        closed_at: r['closed_at'] as Date,
        report: r['report'] as Row,
        discrepancy_minor: String(r['discrepancy_minor']),
      };
  if (cashier && listed.length)
    for (const r of (
      await db.query<Row>(
        `SELECT id::text AS shift_id,payload FROM cloud_cashier_shifts WHERE branch_id=$1 AND id=ANY($2::uuid[])`,
        [branch, listed],
      )
    ).rows)
      known.get(String(r['shift_id']))!.cashier = r['payload'] as Row;
  const accepted = acceptances ? await acceptancesOf(db, branch, listed) : new Map<string, Row>();
  const shown = [...known.values()].filter(
    (k) => q.accepted !== 'only' || accepted.has(k.shift_id),
  );
  const shownIds = shown.map((k) => k.shift_id);
  const pending = pos ? await pendingFiscalByShift(db, branch, shownIds) : new Map();
  const projected = pos
    ? await projectedMethods(
        db,
        branch,
        shown.filter((k) => !k.z).map((k) => k.shift_id),
      )
    : new Map<string, Map<string, MethodSum>>();
  const staffIds = shown.flatMap((k) =>
    [k.cashier?.['staff_id'], k.cashier?.['closed_by_staff_id']].filter(
      (v): v is string => typeof v === 'string',
    ),
  );
  const names = await posStaffNames(db, branch, staffIds);
  const staff = (id: unknown): CashShiftStaff =>
    typeof id === 'string'
      ? { staff_id: id, name: names[id.toLowerCase()]?.name ?? names[id]?.name ?? null }
      : null;

  const view = (k: Known): CashShiftView => {
    const c = k.cashier;
    const a = accepted.get(k.shift_id);
    const money = shiftRevenue(
      k.z ? zMethods(k.z.report) : (projected.get(k.shift_id) ?? new Map()),
    );
    const closedAt =
      k.z?.closed_at ?? (typeof c?.['closed_at'] === 'string' ? c['closed_at'] : null);
    return {
      shift_id: k.shift_id,
      number: number.get(k.shift_id)!,
      business_date: almatyDate(k.opened_at),
      opened_at: k.opened_at.toISOString(),
      closed_at: iso(closedAt),
      status: a ? 'accepted' : k.z || c?.['state'] === 'closed' ? 'closed' : 'open',
      cash_minor: money.cash_minor.toString(),
      cashless_minor: money.cashless_minor.toString(),
      total_minor: money.total_minor.toString(),
      opened_by: staff(c?.['staff_id']),
      closed_by: staff(c?.['closed_by_staff_id']),
      discrepancy_minor: k.z ? k.z.discrepancy_minor : text(c?.['discrepancy_minor']),
      terminal_discrepancy_minor: k.z ? text(k.z.report['terminal_discrepancy_minor']) : null,
      pending_fiscal: pending.get(k.shift_id) ?? 0,
      card: k.z ? cardOf(k.z.report) : null,
      acceptance: a ? acceptanceView(a) : null,
    };
  };

  const terminals = await posTerminals(db, branch, { pos, cashier });
  const desks = new Map<string, CashShiftView[]>();
  for (const k of shown) desks.set(k.terminal_id, [...(desks.get(k.terminal_id) ?? []), view(k)]);
  const rank = (id: string) => {
    const i = terminals.findIndex((t) => t.terminal_id === id);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  return {
    schema_version: 1,
    branch_id: branch,
    timezone: 'Asia/Almaty',
    from,
    to,
    accept_available: access.canAccept && writable && pos,
    coverage: { pos_tables: pos, acceptances },
    desks: [...desks.entries()]
      .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
      .map(([terminalId, list]) => {
        const i = terminals.findIndex((t) => t.terminal_id === terminalId);
        const shifts = list.sort((a, b) => a.number - b.number);
        const sum = (key: 'cash_minor' | 'cashless_minor' | 'total_minor') =>
          shifts.reduce((acc, s) => acc + big(s[key]), 0n).toString();
        return {
          terminal_id: terminalId,
          desk_number: i < 0 ? null : i + 1,
          label: i < 0 ? 'Касса' : terminals[i]!.label,
          shifts,
          totals: {
            cash_minor: sum('cash_minor'),
            cashless_minor: sum('cashless_minor'),
            total_minor: sum('total_minor'),
          },
        };
      }),
  };
}

/** The comment of an acceptance: trimmed, 3-300 characters, no control characters. */
const Comment = z
  .string()
  .trim()
  .min(CASH_SHIFT_COMMENT.min)
  .max(CASH_SHIFT_COMMENT.max)
  .refine((v) => !/\p{Cc}/u.test(v));
export const CashShiftAcceptCommand = z.strictObject({
  type: z.literal('cash_shift_accept'),
  shift_id: z.uuid(),
  comment: Comment.nullish(),
});
export type CashShiftAcceptInput = z.infer<typeof CashShiftAcceptCommand>;
/** POST .../commands body of cash_shift_accept (the envelope of model.ts Request). */
export const CashShiftRequest = z.strictObject({
  request_id: z.uuid(),
  reason: z.string().trim().min(3).max(500),
  command: CashShiftAcceptCommand,
});
export type CashShiftRequestInput = z.infer<typeof CashShiftRequest>;

export interface CashShiftAccepted {
  shift_id: string;
  status: 'accepted';
  discrepancy_minor: string;
  terminal_discrepancy_minor: string | null;
  pending_fiscal: number;
  acceptance: CashShiftAcceptance;
}

/**
 * cash_shift_accept in the caller's back-office command transaction (the envelope holds the branch
 * lock, the request id and bo_audit). The caller checked the right and that 095 is writable.
 * NOT_FOUND: no shift of this branch with this id; CONFLICT CASH_SHIFT_NOT_CLOSED: a known shift
 * without its Z; CONFLICT CASH_SHIFT_ACCEPTED: accepted already; INVALID_REQUEST
 * CASH_SHIFT_COMMENT_REQUIRED: a discrepancy or a pending receipt without a comment.
 */
export async function acceptCashShift(
  db: Db,
  branch: string,
  actor: string,
  c: CashShiftAcceptInput,
  cashier: boolean,
): Promise<{ result: CashShiftAccepted; entity: string }> {
  const shift = c.shift_id.toLowerCase();
  const z = (
    await db.query<{ discrepancy_minor: string; terminal: string | null }>(
      `SELECT discrepancy_minor::text AS discrepancy_minor,report->>'terminal_discrepancy_minor' AS terminal
       FROM cloud_pos_shift_reports WHERE branch_id=$1 AND shift_id=$2`,
      [branch, shift],
    )
  ).rows[0];
  if (!z) {
    const open =
      cashier &&
      (
        await db.query('SELECT 1 FROM cloud_cashier_shifts WHERE branch_id=$1 AND id=$2', [
          branch,
          shift,
        ])
      ).rows.length > 0;
    throw open ? new ErrorCode('CONFLICT', 'CASH_SHIFT_NOT_CLOSED') : new ErrorCode('NOT_FOUND');
  }
  if (
    (await db.query('SELECT 1 FROM bo_cash_shift_acceptances WHERE shift_id=$1', [shift])).rows
      .length
  )
    throw new ErrorCode('CONFLICT', 'CASH_SHIFT_ACCEPTED');
  const pending = (await pendingFiscalByShift(db, branch, [shift])).get(shift) ?? 0;
  const comment = c.comment ?? null;
  if (
    comment === null &&
    (big(z.discrepancy_minor) !== 0n ||
      (z.terminal !== null && big(z.terminal) !== 0n) ||
      pending > 0)
  )
    throw new ErrorCode('INVALID_REQUEST', 'CASH_SHIFT_COMMENT_REQUIRED');
  const row = (
    await db.query<{ accepted_at: Date; actor_name: string | null }>(
      `INSERT INTO bo_cash_shift_acceptances(shift_id,branch_id,actor_id,comment,discrepancy_minor,
         terminal_discrepancy_minor,pending_fiscal_count) VALUES($1,$2,$3,$4,$5,$6,$7)
       RETURNING accepted_at,(SELECT name FROM catalog_managers WHERE id=$3) AS actor_name`,
      [shift, branch, actor, comment, z.discrepancy_minor, z.terminal, pending],
    )
  ).rows[0]!;
  return {
    result: {
      shift_id: shift,
      status: 'accepted',
      discrepancy_minor: z.discrepancy_minor,
      terminal_discrepancy_minor: z.terminal,
      pending_fiscal: pending,
      acceptance: {
        actor: { id: actor, name: row.actor_name },
        accepted_at: row.accepted_at.toISOString(),
        comment,
      },
    },
    entity: shift,
  };
}
