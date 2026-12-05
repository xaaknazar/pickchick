import { z } from 'zod';
import { BackofficeError, parse } from './model.js';

// Attendance contains timestamps and opaque employee/event IDs, never fingerprints.
// This module starts after Kazakhstan's UTC+5 transition. Earlier imports need a
// historical timezone adapter, rather than silently using today's offset.
export const WorkDate = z.iso.date().refine((v) => v >= '2024-03-01' && v <= '2099-12-31');
export const WorkMonth = WorkDate.refine((v) => v.endsWith('-01'));
const id = z.uuid();
/**
 * Source of the workforce events made from cash desk attendance marks (cloud 098, «Явки с
 * кассы»): written by the posSales receiver without an actor, never by the import command.
 */
export const POS_ATTENDANCE_SOURCE = 'pos';
const money = z.string().regex(/^(0|[1-9][0-9]{0,11})$/);
const instant = z.iso
  .datetime({ offset: true })
  .refine((v) => !v.includes('.') && WorkDate.safeParse(localWorkDate(v)).success);
const note = z.string().trim().min(3).max(500);
const interval = z
  .strictObject({ start: instant, end: instant })
  .refine(
    (v) =>
      Date.parse(v.end) > Date.parse(v.start) &&
      Date.parse(v.end) - Date.parse(v.start) <= 86400000,
  );
export const WorkPlan = z
  .strictObject({
    deleted: z.literal(true).optional(),
    employee_id: id,
    start: instant,
    end: instant,
    unpaid_break_minutes: z.number().int().min(0).max(240),
    status: z.enum(['draft', 'published', 'cancelled']),
    position: z.string().trim().min(1).max(100),
  })
  .refine(
    (v) =>
      Date.parse(v.end) > Date.parse(v.start) + v.unpaid_break_minutes * 60000 &&
      Date.parse(v.end) - Date.parse(v.start) <= 86400000,
  );
export const HourlyRate = z
  .strictObject({
    valid_until: WorkDate.optional(),
    deleted: z.literal(true).optional(),
    employee_id: id,
    effective_date: WorkDate,
    hourly_minor: money.refine((v) => BigInt(v) > 0n),
  })
  .refine((v) => !v.valid_until || v.valid_until >= v.effective_date);
export const WorkPunch = z.strictObject({
  external_id: z.string().trim().min(1).max(160),
  employee_id: id,
  occurred_at: instant,
  direction: z.enum(['in', 'out', 'break_start', 'break_end', 'unknown']),
});
export const WorkTime = z
  .strictObject({
    deleted: z.literal(true).optional(),
    employee_id: id,
    date: WorkDate,
    status: z.enum(['draft', 'approved', 'voided']),
    attendance: z.enum(['worked', 'day_off', 'absence', 'leave', 'sick']),
    intervals: z.array(interval).max(20),
    paid_duration_ms: z.number().int().min(1).max(86400000).optional(),
    source: z
      .strictObject({
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        cell: z.string().max(100),
        hours: z.string().regex(/^\d+(\.\d{1,6})?$/),
      })
      .optional(),
    source_event_ids: z.array(id).max(100),
    note,
  })
  .superRefine((v, ctx) => {
    const bad = () => ctx.addIssue({ code: 'custom', message: 'Invalid timesheet' });
    if (
      (v.attendance === 'worked') !==
      (v.intervals.length > 0 || v.paid_duration_ms !== undefined)
    )
      bad();
    if (v.paid_duration_ms !== undefined && (v.intervals.length || v.source_event_ids.length))
      bad();
    if (new Set(v.source_event_ids).size !== v.source_event_ids.length) bad();
    const sorted = [...v.intervals].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    if (
      sorted.some(
        (p, i) =>
          localWorkDate(p.start) !== v.date ||
          (i > 0 && Date.parse(p.start) < Date.parse(sorted[i - 1]!.end)),
      )
    )
      bad();
    if (sorted.reduce((sum, p) => sum + Date.parse(p.end) - Date.parse(p.start), 0) > 86400000)
      bad();
  });
export const WorkBonus = z.strictObject({
  deleted: z.literal(true).optional(),
  employee_id: id,
  month: WorkMonth,
  name: z.string().trim().min(1).max(120),
  target: z.string().trim().min(1).max(200),
  actual: z.string().trim().min(1).max(200),
  evidence: note,
  amount_minor: money,
  status: z.enum(['draft', 'approved', 'voided']),
});
export const WorkPayroll = z.strictObject({
  deleted: z.literal(true).optional(),
  employee_id: id,
  month: WorkMonth,
  status: z.enum(['draft', 'approved', 'voided']),
  base_override_minor: money.nullable(),
  note,
  items: z
    .array(
      z.strictObject({
        name: z.string().trim().min(1).max(120),
        effect: z.enum(['addition', 'deduction']),
        amount_minor: money,
      }),
    )
    .max(30),
  source: z
    .strictObject({
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      sheet: z.string().max(100),
      row: z.number().int().min(1).max(100000),
      gross_minor: money.nullable(),
      net_minor: z
        .string()
        .regex(/^-?(0|[1-9][0-9]{0,13})$/)
        .nullable(),
      cells: z
        .array(
          z.strictObject({
            cell: z.string().max(12),
            label: z.string().max(120),
            value: z.string().max(500),
            formula: z.string().max(500),
          }),
        )
        .max(30),
      issues: z.array(z.string().max(250)).max(20),
    })
    .optional(),
});
/**
 * «Персонал», slice 3 (cloud 099; docs/operations/backoffice-staff.md «Срез 3»): the pay of a
 * position from a date. `hourly` pays the amount per approved hour, `shift` per approved worked day
 * of the time sheet, `salary` the monthly amount in proportion to approved hours against
 * `norm_hours`, never above it. A person's own hourly rate (`rate`) on a date wins over the scheme
 * of their position. The meal rule of the position: `free` (nothing withheld), `full` (the whole
 * staff meal), `over_limit` (what is above `meal_limit_minor` on an approved worked day; all of
 * it on another day).
 */
export const PAY_TYPES = ['hourly', 'shift', 'salary'] as const;
export const MEAL_POLICIES = ['free', 'full', 'over_limit'] as const;
const positionCode = z.string().regex(/^[a-z][a-z0-9_]{1,39}$/);
export const PayScheme = z
  .strictObject({
    deleted: z.literal(true).optional(),
    position_code: positionCode,
    type: z.enum(PAY_TYPES),
    amount_minor: money.refine((v) => BigInt(v) > 0n),
    norm_hours: z.number().int().min(1).max(744).optional(),
    meal_policy: z.enum(MEAL_POLICIES),
    meal_limit_minor: money.optional(),
    effective_from: WorkDate,
  })
  .refine((v) => (v.type === 'salary') === (v.norm_hours !== undefined))
  .refine((v) => (v.meal_policy === 'over_limit') === (v.meal_limit_minor !== undefined));
/**
 * A payment to a person (cloud 099): an advance or a salary payment, cash or bank. It is never
 * deleted: an erroneous one is voided with `void_reason`. No cash flow or expense is made here.
 */
export const WorkPayment = z
  .strictObject({
    employee_id: id,
    date: WorkDate,
    kind: z.enum(['advance', 'salary']),
    amount_minor: money.refine((v) => BigInt(v) > 0n),
    method: z.enum(['cash', 'bank']),
    note: z.string().trim().max(500),
    status: z.enum(['active', 'voided']),
    void_reason: note.optional(),
  })
  .refine((v) => (v.status === 'voided') === (v.void_reason !== undefined));
/**
 * The «Кому» text of the staff meals of the cash desk the way it is matched: without case and
 * without extra spaces. An empty or missing text is ''.
 */
export function normalizeBeneficiary(text: string | null | undefined) {
  return (text ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('ru-RU');
}
/**
 * The manual match of a month (cloud 099): the normalized «Кому» text to a person, or with
 * `employee_id` null «не удерживать».
 */
export const MealMatch = z.strictObject({
  deleted: z.literal(true).optional(),
  month: WorkMonth,
  beneficiary: z
    .string()
    .max(100)
    .refine((v) => v === normalizeBeneficiary(v)),
  employee_id: id.nullable(),
});
/** The kinds of cloud 099; a cloud without 099 refuses them (Workforce.payReady). */
export const PAY_KINDS = ['pay_scheme', 'payment', 'meal_match'] as const;
export const WorkforceSchemas = {
  plan: WorkPlan,
  rate: HourlyRate,
  time: WorkTime,
  bonus: WorkBonus,
  payroll: WorkPayroll,
  pay_scheme: PayScheme,
  payment: WorkPayment,
  meal_match: MealMatch,
};
export type WorkforceKind = keyof typeof WorkforceSchemas;
export type WorkRecord = { id: string; kind: WorkforceKind; revision: number; payload: unknown };
export type Punch = z.infer<typeof WorkPunch> & { id: string };
export const WorkforceRequest = z.strictObject({
  request_id: id,
  reason: note,
  command: z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('delete'),
      // A payment is never deleted, only voided with a reason (a save).
      kind: z.enum([
        'plan',
        'rate',
        'time',
        'bonus',
        'payroll',
        'employee',
        'pay_scheme',
        'meal_match',
      ]),
      id,
      expected_revision: z.number().int().min(1).max(2147483646),
    }),
    z.strictObject({
      type: z.literal('save'),
      kind: z.enum([
        'plan',
        'rate',
        'time',
        'bonus',
        'payroll',
        'pay_scheme',
        'payment',
        'meal_match',
      ]),
      id,
      expected_revision: z.number().int().min(0).max(2147483646),
      payload: z.unknown(),
    }),
    z.strictObject({
      type: z.literal('import'),
      // «Явки с кассы» (cloud 098): the source `pos` belongs to the posSales receiver only.
      source: z
        .string()
        .regex(/^[a-z0-9_-]{1,50}$/)
        .refine((v) => v !== POS_ATTENDANCE_SOURCE),
      events: z.array(WorkPunch).min(1).max(500),
    }),
    z.strictObject({ type: z.literal('generate_payroll'), month: WorkMonth }),
    z.strictObject({
      type: z.literal('period'),
      month: WorkMonth,
      closed: z.boolean(),
      expected_revision: z.number().int().min(0).max(2147483646),
    }),
  ]),
});

/** Asia/Almaty is UTC+5 for the supported periods. Preserve seconds; never round punches. */
export function localWorkDate(value: string): string {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds)
    ? new Date(milliseconds + 5 * 3600000).toISOString().slice(0, 10)
    : '';
}
export function monthWindow(month: string) {
  parse(WorkMonth, month);
  const start = Date.parse(month + 'T00:00:00+05:00');
  const next = new Date(month + 'T00:00:00Z');
  next.setUTCMonth(next.getUTCMonth() + 1);
  return { start, end: next.getTime() - 5 * 3600000 };
}

/** Unambiguous in/out pairs only. Unknown/repeated marks require human review. */
export function proposeAttendance(events: Punch[]) {
  const sorted = [...events].sort(
    (a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at) || a.id.localeCompare(b.id),
  );
  const intervals: { start: string; end: string }[] = [];
  const issues: string[] = [];
  let start: string | null = null;
  let onBreak = false;
  const employees = new Set(events.map((e) => e.employee_id));
  if (employees.size > 1) throw new BackofficeError('INVALID_REQUEST');
  for (const e of sorted) {
    parse(WorkPunch, {
      external_id: e.external_id,
      employee_id: e.employee_id,
      occurred_at: e.occurred_at,
      direction: e.direction,
    });
    if (e.direction === 'unknown') {
      issues.push('UNKNOWN_DIRECTION');
      continue;
    }
    if (e.direction === 'in' || e.direction === 'break_end') {
      if (start || (e.direction === 'in' && onBreak) || (e.direction === 'break_end' && !onBreak)) {
        issues.push('UNEXPECTED_IN');
        continue;
      }
      start = e.occurred_at;
      onBreak = false;
    } else {
      if (!start) {
        issues.push('MISSING_IN');
        continue;
      }
      const span = Date.parse(e.occurred_at) - Date.parse(start);
      if (span <= 0 || span > 86400000) issues.push('INVALID_DURATION');
      else intervals.push({ start, end: e.occurred_at });
      start = null;
      onBreak = e.direction === 'break_start';
    }
  }
  if (start || onBreak) issues.push('MISSING_OUT');
  return {
    intervals,
    issues: [...new Set(issues)],
    approvable: issues.length === 0 && intervals.length > 0,
  };
}

export type PayrollLine = {
  employee_id: string;
  seconds: number;
  night_seconds: number;
  /** Hourly pay (own rate or an hourly scheme), shift pay and salary, in whole tiyn. */
  base_minor: string;
  bonus_minor: string;
  total_minor: string;
  unknown_clock_seconds: number;
  /** Approved worked days paid by a `shift` scheme and that pay (cloud 099). */
  shift_days: number;
  shift_minor: string;
  /** Salary of `salary` schemes, at most the full amount (cloud 099). */
  salary_minor: string;
};
/** A staff meal sale of the month (cloud_pos_sales revenue_kind 'staff_meal', paid). */
export type MealSale = {
  order_id: string;
  display_number: number;
  sold_at: string;
  business_date: string;
  beneficiary: string | null;
  total_minor: string;
  /** Refunds of that sale (cloud_pos_refunds). */
  refunded_minor: string;
};
/** What the calculation knows besides the workforce records (Workforce.snapshot). */
export type WorkforceContext = {
  /** Employee cards (bo_records kind 'employee'): position_code for schemes, name for meals. */
  employees?: readonly { id: string; payload: unknown }[];
  /** Staff meal sales of the month; null or absent when this cloud cannot read them. */
  meals?: readonly MealSale[] | null;
};
export type MealCheck = {
  order_id: string;
  display_number: number;
  business_date: string;
  net_minor: string;
};
/**
 * How the «Кому» text of a group found its person: by hand (`manual`), by hand «не удерживать»
 * (`skip`), by the name of exactly one active card (`auto`), by several (`ambiguous`) or by none.
 */
export type MealMatchState = 'manual' | 'skip' | 'auto' | 'ambiguous' | 'none';
export type MealGroup = {
  beneficiary: string;
  /** The texts as typed at the cash desk. */
  texts: string[];
  total_minor: string;
  checks: MealCheck[];
  match: MealMatchState;
  employee_id: string | null;
  /** The meal_match record of the month, if any. */
  match_id: string | null;
  candidates: string[];
};
export type StatementLine = {
  employee_id: string;
  payroll_id: string | null;
  status: 'draft' | 'approved' | null;
  base_minor: string;
  bonus_minor: string;
  additions_minor: string;
  /** Начислено: base (by scheme or override) + approved bonuses + manual additions. */
  accrued_minor: string;
  meals_minor: string;
  deductions_minor: string;
  /** Удержано: staff meals + manual deductions. */
  withheld_minor: string;
  /** Выплачено: active payments dated in the month. */
  paid_minor: string;
  payments: number;
  /** К выплате = начислено - удержано - выплачено; negative is an overpayment. */
  to_pay_minor: string;
  meal_checks: MealCheck[];
};

const isDeleted = (r: WorkRecord) => Boolean((r.payload as Record<string, unknown>).deleted);
const sumMinor = (values: Iterable<bigint>) => [...values].reduce((a, b) => a + b, 0n);

/**
 * Base gross pay, staff meals and the statement of the month. Statutory premiums and taxes are not
 * calculated (the statement is «до проверки бухгалтером»). A branch with only hourly rates
 * calculates exactly as before cloud 099: hourly money is summed in tiyn x milliseconds and
 * rounded once per employee and month.
 */
export function calculateWorkforce(
  month: string,
  records: WorkRecord[],
  context: WorkforceContext = {},
) {
  records = records.filter((r) => !isDeleted(r));
  const window = monthWindow(month),
    rows = new Map<string, PayrollLine>();
  const amounts = new Map<string, bigint>();
  const shifts = new Map<string, { days: number; minor: bigint }>();
  /** employee -> salary scheme id -> approved milliseconds under it. */
  const salaries = new Map<string, Map<string, number>>();
  /** employee -> approved worked dates (over_limit meals). */
  const workedDays = new Map<string, Set<string>>();
  const issues: { employee_id: string; code: string; record_id: string }[] = [];
  const rates = records
    .filter((r) => r.kind === 'rate')
    .map((r) => ({ ...parse(HourlyRate, r.payload), id: r.id }));
  const schemes = records
    .filter((r) => r.kind === 'pay_scheme')
    .map((r) => ({ ...parse(PayScheme, r.payload), id: r.id }));
  const activeIntervals = new Map<string, { start: number; end: number }[]>();
  const cards = new Map(
    (context.employees ?? []).map((e) => [e.id, (e.payload ?? {}) as Record<string, unknown>]),
  );
  const positionOf = (employee: string) => {
    const code = cards.get(employee)?.['position_code'];
    return typeof code === 'string' ? code : null;
  };
  const ownRate = (employee: string, date: string) => {
    const applicable = rates
      .filter(
        (r) =>
          r.employee_id === employee &&
          r.effective_date <= date &&
          (!r.valid_until || r.valid_until >= date),
      )
      .sort((a, b) => b.effective_date.localeCompare(a.effective_date));
    if (applicable[0] && applicable[1]?.effective_date === applicable[0].effective_date)
      throw new BackofficeError('CONFLICT');
    return applicable[0] ?? null;
  };
  /** The scheme of the position of the card on `date` (the card's current position). */
  const schemeAt = (employee: string, date: string) => {
    const code = positionOf(employee);
    if (!code) return null;
    const applicable = schemes
      .filter((s) => s.position_code === code && s.effective_from <= date)
      .sort((a, b) => b.effective_from.localeCompare(a.effective_from));
    if (applicable[0] && applicable[1]?.effective_from === applicable[0].effective_from)
      throw new BackofficeError('CONFLICT');
    return applicable[0] ?? null;
  };
  /** Pays `milliseconds` worked on `date`: own rate, else hourly or salary scheme. */
  const pay = (employee: string, date: string, milliseconds: number, record: string) => {
    const rate = ownRate(employee, date);
    if (rate) {
      amounts.set(
        employee,
        (amounts.get(employee) ?? 0n) + BigInt(rate.hourly_minor) * BigInt(milliseconds),
      );
      return;
    }
    const scheme = schemeAt(employee, date);
    if (!scheme) issues.push({ employee_id: employee, code: 'MISSING_RATE', record_id: record });
    else if (scheme.type === 'hourly')
      amounts.set(
        employee,
        (amounts.get(employee) ?? 0n) + BigInt(scheme.amount_minor) * BigInt(milliseconds),
      );
    else if (scheme.type === 'salary') {
      const of = salaries.get(employee) ?? new Map<string, number>();
      of.set(scheme.id, (of.get(scheme.id) ?? 0) + milliseconds);
      salaries.set(employee, of);
    }
    // A `shift` scheme pays the worked day as a whole (below), not its hours.
  };
  const row = (employee: string) => {
    if (!rows.has(employee))
      rows.set(employee, {
        employee_id: employee,
        seconds: 0,
        night_seconds: 0,
        unknown_clock_seconds: 0,
        base_minor: '0',
        bonus_minor: '0',
        total_minor: '0',
        shift_days: 0,
        shift_minor: '0',
        salary_minor: '0',
      });
    return rows.get(employee)!;
  };
  for (const record of records) {
    if (record.kind !== 'time') continue;
    const time = parse(WorkTime, record.payload);
    if (time.status === 'voided') continue;
    if (time.status !== 'approved') {
      if (
        time.date.slice(0, 7) === month.slice(0, 7) ||
        time.intervals.some(
          (s) => Date.parse(s.start) < window.end && Date.parse(s.end) > window.start,
        )
      )
        issues.push({
          employee_id: time.employee_id,
          code: 'UNAPPROVED_TIME',
          record_id: record.id,
        });
      continue;
    }
    if (time.attendance === 'worked') {
      const days = workedDays.get(time.employee_id) ?? new Set<string>();
      days.add(time.date);
      workedDays.set(time.employee_id, days);
    }
    if (time.paid_duration_ms !== undefined && time.date.slice(0, 7) === month.slice(0, 7)) {
      const line = row(time.employee_id);
      line.seconds += time.paid_duration_ms / 1000;
      line.unknown_clock_seconds += time.paid_duration_ms / 1000;
      pay(time.employee_id, time.date, time.paid_duration_ms, record.id);
    }
    for (const span of time.intervals) {
      let cursor = Math.max(window.start, Date.parse(span.start));
      const end = Math.min(window.end, Date.parse(span.end));
      if (cursor >= end) continue;
      const spans = activeIntervals.get(time.employee_id) ?? [];
      if (spans.some((p) => cursor < p.end && end > p.start)) throw new BackofficeError('CONFLICT');
      spans.push({ start: cursor, end });
      activeIntervals.set(time.employee_id, spans);
      const line = row(time.employee_id);
      while (cursor < end) {
        const date = localWorkDate(new Date(cursor).toISOString());
        const midnight = Date.parse(date + 'T00:00:00+05:00');
        const stop = Math.min(end, midnight + 86400000);
        const seconds = (stop - cursor) / 1000;
        line.seconds += seconds;
        const overlap = (a: number, b: number) =>
          Math.max(0, Math.min(stop, b) - Math.max(cursor, a)) / 1000;
        line.night_seconds +=
          overlap(midnight, midnight + 6 * 3600000) +
          overlap(midnight + 22 * 3600000, midnight + 86400000);
        pay(time.employee_id, date, stop - cursor, record.id);
        cursor = stop;
      }
    }
    // A worked day of the month paid by a `shift` scheme (no own rate on that date).
    if (
      schemes.length > 0 &&
      time.attendance === 'worked' &&
      time.date.slice(0, 7) === month.slice(0, 7) &&
      !ownRate(time.employee_id, time.date)
    ) {
      const scheme = schemeAt(time.employee_id, time.date);
      if (scheme?.type === 'shift') {
        const shift = shifts.get(time.employee_id) ?? { days: 0, minor: 0n };
        shift.days++;
        shift.minor += BigInt(scheme.amount_minor);
        shifts.set(time.employee_id, shift);
        row(time.employee_id);
      }
    }
  }
  for (const record of records) {
    if (record.kind === 'plan') {
      const plan = parse(WorkPlan, record.payload);
      if (
        plan.status === 'published' &&
        Date.parse(plan.start) < window.end &&
        Date.parse(plan.end) > window.start
      ) {
        const date = localWorkDate(plan.start);
        const confirmed = records.some(
          (r) =>
            r.kind === 'time' &&
            (() => {
              const t = parse(WorkTime, r.payload);
              return (
                t.employee_id === plan.employee_id && t.date === date && t.status === 'approved'
              );
            })(),
        );
        if (!confirmed)
          issues.push({
            employee_id: plan.employee_id,
            code: 'MISSING_TIME',
            record_id: record.id,
          });
      }
    }
    if (record.kind !== 'bonus') continue;
    const bonus = parse(WorkBonus, record.payload);
    if (bonus.month !== month || bonus.status === 'voided') continue;
    if (bonus.status !== 'approved')
      issues.push({
        employee_id: bonus.employee_id,
        code: 'UNAPPROVED_BONUS',
        record_id: record.id,
      });
    else {
      const line = row(bonus.employee_id);
      line.bonus_minor = String(BigInt(line.bonus_minor) + BigInt(bonus.amount_minor));
    }
  }
  for (const line of rows.values()) {
    const hourly = ((amounts.get(line.employee_id) ?? 0n) + 1800000n) / 3600000n;
    const shift = shifts.get(line.employee_id);
    line.shift_days = shift?.days ?? 0;
    line.shift_minor = String(shift?.minor ?? 0n);
    line.salary_minor = String(salaryOf(salaries.get(line.employee_id), schemes));
    line.base_minor = String(hourly + BigInt(line.shift_minor) + BigInt(line.salary_minor));
    line.total_minor = String(BigInt(line.base_minor) + BigInt(line.bonus_minor));
  }
  const payroll = records
    .filter((r) => r.kind === 'payroll')
    .map((r) => {
      const p = parse(WorkPayroll, r.payload);
      if (p.month !== month || p.status === 'voided') return null;
      const calculated = rows.get(p.employee_id);
      const base = BigInt(p.base_override_minor ?? calculated?.base_minor ?? '0');
      const bonus = BigInt(calculated?.bonus_minor ?? '0');
      const additions = p.items
        .filter((i) => i.effect === 'addition')
        .reduce((n, i) => n + BigInt(i.amount_minor), 0n);
      const deductions = p.items
        .filter((i) => i.effect === 'deduction')
        .reduce((n, i) => n + BigInt(i.amount_minor), 0n);
      if (p.status !== 'approved')
        issues.push({ employee_id: p.employee_id, code: 'UNAPPROVED_PAYROLL', record_id: r.id });
      if (p.base_override_minor === null && !calculated)
        issues.push({ employee_id: p.employee_id, code: 'MISSING_PAYROLL_BASE', record_id: r.id });
      return {
        id: r.id,
        employee_id: p.employee_id,
        status: p.status,
        base_minor: String(base),
        bonus_minor: String(bonus),
        additions_minor: String(additions),
        deductions_minor: String(deductions),
        total_minor: String(base + bonus + additions - deductions),
        source_net_minor: p.source?.net_minor ?? null,
      };
    })
    .filter((p) => p !== null);
  const meals =
    context.meals === undefined || context.meals === null
      ? null
      : staffMeals(month, context.meals, records, cards, schemeAt, workedDays);
  const payments = records
    .filter((r) => r.kind === 'payment')
    .map((r) => parse(WorkPayment, r.payload))
    .filter((p) => p.status === 'active' && p.date.slice(0, 7) === month.slice(0, 7));
  const people = new Set([
    ...rows.keys(),
    ...payroll.map((p) => p.employee_id),
    ...payments.map((p) => p.employee_id),
    ...(meals?.employees.filter((m) => m.withheld_minor !== '0').map((m) => m.employee_id) ?? []),
  ]);
  const statement: StatementLine[] = [...people].sort().map((employee) => {
    const line = rows.get(employee);
    const sheet = payroll.find((p) => p.employee_id === employee);
    const meal = meals?.employees.find((m) => m.employee_id === employee);
    const base = BigInt(sheet?.base_minor ?? line?.base_minor ?? '0');
    const bonus = BigInt(line?.bonus_minor ?? '0');
    const additions = BigInt(sheet?.additions_minor ?? '0');
    const deductions = BigInt(sheet?.deductions_minor ?? '0');
    const mealsMinor = BigInt(meal?.withheld_minor ?? '0');
    const own = payments.filter((p) => p.employee_id === employee);
    const paid = sumMinor(own.map((p) => BigInt(p.amount_minor)));
    const accrued = base + bonus + additions,
      withheld = mealsMinor + deductions;
    return {
      employee_id: employee,
      payroll_id: sheet?.id ?? null,
      status: sheet ? (sheet.status as 'draft' | 'approved') : null,
      base_minor: String(base),
      bonus_minor: String(bonus),
      additions_minor: String(additions),
      accrued_minor: String(accrued),
      meals_minor: String(mealsMinor),
      deductions_minor: String(deductions),
      withheld_minor: String(withheld),
      paid_minor: String(paid),
      payments: own.length,
      to_pay_minor: String(accrued - withheld - paid),
      meal_checks: meal?.checks ?? [],
    };
  });
  return {
    month,
    payroll,
    calculation: 'base_gross_preview' as const,
    lines: [...rows.values()].sort((a, b) => a.employee_id.localeCompare(b.employee_id)),
    issues,
    total_minor: String([...rows.values()].reduce((sum, r) => sum + BigInt(r.total_minor), 0n)),
    statement,
    meals,
  };
}

/**
 * Salary of the month: amount x min(1, approved hours / norm). Under several salary schemes in
 * one month (a change of position or of the scheme) the shares add up; above one full share the
 * pay is the share-weighted average of the amounts. Rounded half up once.
 */
function salaryOf(
  worked: Map<string, number> | undefined,
  schemes: readonly (z.infer<typeof PayScheme> & { id: string })[],
) {
  if (!worked?.size) return 0n;
  const parts = [...worked].map(([id, milliseconds]) => {
    const s = schemes.find((x) => x.id === id)!;
    return {
      amount: BigInt(s.amount_minor),
      worked: BigInt(milliseconds),
      norm: BigInt(s.norm_hours!) * 3600000n,
    };
  });
  const denominator = parts.reduce((n, p) => n * p.norm, 1n);
  const share = parts.reduce((n, p) => n + p.worked * (denominator / p.norm), 0n);
  const money = parts.reduce((n, p) => n + p.amount * p.worked * (denominator / p.norm), 0n);
  const divisor = share > denominator ? share : denominator;
  return (2n * money + divisor) / (2n * divisor);
}

/**
 * Staff meals of the month by the «Кому» text (normalized): matched by hand (meal_match of the
 * month), else to exactly one active card with that name. What a matched person has withheld
 * follows the meal rule of their position's scheme on the day of the sale (none: `free`).
 */
function staffMeals(
  month: string,
  sales: readonly MealSale[],
  records: readonly WorkRecord[],
  cards: Map<string, Record<string, unknown>>,
  schemeAt: (employee: string, date: string) => z.infer<typeof PayScheme> | null,
  workedDays: Map<string, Set<string>>,
) {
  const matches = records
    .filter((r) => r.kind === 'meal_match')
    .map((r) => ({ ...parse(MealMatch, r.payload), id: r.id }))
    .filter((m) => m.month === month);
  const groups = new Map<string, MealGroup>();
  for (const sale of sales) {
    const net = BigInt(sale.total_minor) - BigInt(sale.refunded_minor);
    if (net <= 0n) continue;
    const key = normalizeBeneficiary(sale.beneficiary);
    let group = groups.get(key);
    if (!group) {
      const manual = matches.find((m) => m.beneficiary === key);
      const candidates = [...cards]
        .filter(
          ([, p]) =>
            !p['deleted'] &&
            p['active'] !== false &&
            key !== '' &&
            normalizeBeneficiary(typeof p['name'] === 'string' ? p['name'] : '') === key,
        )
        .map(([employee]) => employee)
        .sort();
      const match: MealMatchState = manual
        ? manual.employee_id
          ? 'manual'
          : 'skip'
        : candidates.length === 1
          ? 'auto'
          : candidates.length > 1
            ? 'ambiguous'
            : 'none';
      group = {
        beneficiary: key,
        texts: [],
        total_minor: '0',
        checks: [],
        match,
        employee_id: manual ? manual.employee_id : match === 'auto' ? candidates[0]! : null,
        match_id: manual?.id ?? null,
        candidates,
      };
      groups.set(key, group);
    }
    const text = (sale.beneficiary ?? '').trim();
    if (text && !group.texts.includes(text)) group.texts.push(text);
    group.total_minor = String(BigInt(group.total_minor) + net);
    group.checks.push({
      order_id: sale.order_id,
      display_number: sale.display_number,
      business_date: sale.business_date,
      net_minor: String(net),
    });
  }
  const byEmployee = new Map<string, MealCheck[]>();
  for (const g of groups.values())
    if (g.employee_id)
      byEmployee.set(g.employee_id, [...(byEmployee.get(g.employee_id) ?? []), ...g.checks]);
  const employees = [...byEmployee].map(([employee, checks]) => {
    const days = new Map<string, bigint>();
    for (const c of checks)
      days.set(c.business_date, (days.get(c.business_date) ?? 0n) + BigInt(c.net_minor));
    let withheld = 0n;
    for (const [date, sum] of days) {
      const scheme = schemeAt(employee, date);
      if (!scheme || scheme.meal_policy === 'free') continue;
      if (scheme.meal_policy === 'full') withheld += sum;
      else {
        const limit = workedDays.get(employee)?.has(date) ? BigInt(scheme.meal_limit_minor!) : 0n;
        withheld += sum > limit ? sum - limit : 0n;
      }
    }
    return {
      employee_id: employee,
      total_minor: String(sumMinor(checks.map((c) => BigInt(c.net_minor)))),
      withheld_minor: String(withheld),
      checks: [...checks].sort(
        (a, b) =>
          a.business_date.localeCompare(b.business_date) || a.display_number - b.display_number,
      ),
    };
  });
  const list = [...groups.values()].sort((a, b) =>
    a.beneficiary.localeCompare(b.beneficiary, 'ru'),
  );
  return {
    groups: list,
    employees: employees.sort((a, b) => a.employee_id.localeCompare(b.employee_id)),
    /** Groups the manager still has to match or mark «не удерживать». */
    unresolved: list.filter((g) => g.match === 'none' || g.match === 'ambiguous').length,
  };
}
