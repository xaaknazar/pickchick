/**
 * «Кассовые смены» of «Касса» (stage 4 «Касса и зал», owner 04.12.2026, as iiko «Активные
 * смены»; docs/operations/backoffice-cash-shifts.md, cloud 095): pure helpers over GET
 * .../ops/cash-shifts?from&to[&terminal_id][&accepted=only] and the command cash_shift_accept
 * {shift_id, comment?}. One table per cash desk, the shift card with the iiko blocks «Наличные в
 * кассе» and «Выручка», the Kaspi terminal and Webkassa lines and «Приём». Shown exactly when
 * «Касса» is (capabilities.pos_day); a shift is accepted with the right cash_shifts.accept while
 * the server answers accept_available. Money is whole tiyn in strings, as everywhere in «Касса».
 * No DOM.
 */
import { almatyClock, methodLabel } from './pos-day-model.js';
import { almatyTime, dayLabel, money } from './sales-report-model.js';

type Data = Record<string, unknown>;
const isObject = (v: unknown): v is Data =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
function invalid(): never {
  throw new Error('INVALID_RESPONSE');
}
const MINOR = /^-?(0|[1-9][0-9]{0,17})$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const minor = (v: unknown): v is string => typeof v === 'string' && MINOR.test(v);
const minorOrNull = (v: unknown): v is string | null => v === null || minor(v);
const stamp = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));
const count = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const text = (v: unknown): v is string => typeof v === 'string';

// ---------------------------------------------------------------------------- answer ----

export type CashShiftStatus = 'open' | 'closed' | 'accepted';
export type CashShiftPerson = { staff_id: string; name: string };
export type CashShiftMethod = {
  method: string;
  sales_minor: string;
  refunds_minor: string;
  count: number;
};
export type CashShiftChannel = { channel: string; total_minor: string; count: number };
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
  methods: CashShiftMethod[];
  channels: CashShiftChannel[];
};
export type CashShiftAcceptance = {
  actor: { id: string; name: string };
  accepted_at: string;
  comment: string | null;
};
export type CashShift = {
  shift_id: string;
  number: string;
  business_date: string;
  opened_at: string;
  closed_at: string | null;
  status: CashShiftStatus;
  cash_minor: string;
  cashless_minor: string;
  total_minor: string;
  opened_by: CashShiftPerson | null;
  closed_by: CashShiftPerson | null;
  discrepancy_minor: string | null;
  terminal_discrepancy_minor: string | null;
  pending_fiscal: number;
  card: CashShiftCard | null;
  acceptance: CashShiftAcceptance | null;
};
export type CashDesk = {
  terminal_id: string;
  desk_number: number | null;
  label: string;
  shifts: CashShift[];
  totals: { cash_minor: string; cashless_minor: string; total_minor: string };
};
export type CashShiftsView = {
  schema_version: 1;
  branch_id: string;
  timezone: string;
  from: string;
  to: string;
  accept_available: boolean;
  coverage: { pos_tables: boolean; acceptances: boolean };
  desks: CashDesk[];
};

function person(v: unknown): CashShiftPerson | null {
  if (v === null || v === undefined) return null;
  if (!isObject(v) || !text(v.staff_id) || !text(v.name)) invalid();
  return { staff_id: v.staff_id, name: v.name };
}
function card(v: unknown): CashShiftCard | null {
  if (v === null || v === undefined) return null;
  if (!isObject(v)) invalid();
  for (const k of [
    'opening_cash_minor',
    'cash_sales_minor',
    'cash_refunds_minor',
    'cash_in_minor',
    'cash_out_minor',
    'expected_cash_minor',
  ])
    if (!minor(v[k])) invalid();
  for (const k of ['counted_cash_minor', 'final_withdrawal_minor', 'closing_balance_minor'])
    if (!minorOrNull(v[k] ?? null)) invalid();
  if (!Array.isArray(v.methods) || !Array.isArray(v.channels)) invalid();
  const methods = v.methods.map((m: unknown) => {
    if (
      !isObject(m) ||
      !text(m.method) ||
      !minor(m.sales_minor) ||
      !minor(m.refunds_minor) ||
      !count(m.count)
    )
      invalid();
    return {
      method: m.method,
      sales_minor: m.sales_minor,
      refunds_minor: m.refunds_minor,
      count: m.count,
    };
  });
  const channels = v.channels.map((c: unknown) => {
    if (!isObject(c) || !text(c.channel) || !minor(c.total_minor) || !count(c.count)) invalid();
    return { channel: c.channel, total_minor: c.total_minor, count: c.count };
  });
  return {
    opening_cash_minor: v.opening_cash_minor as string,
    cash_sales_minor: v.cash_sales_minor as string,
    cash_refunds_minor: v.cash_refunds_minor as string,
    cash_in_minor: v.cash_in_minor as string,
    cash_out_minor: v.cash_out_minor as string,
    expected_cash_minor: v.expected_cash_minor as string,
    counted_cash_minor: (v.counted_cash_minor ?? null) as string | null,
    final_withdrawal_minor: (v.final_withdrawal_minor ?? null) as string | null,
    closing_balance_minor: (v.closing_balance_minor ?? null) as string | null,
    methods,
    channels,
  };
}
function acceptance(v: unknown): CashShiftAcceptance | null {
  if (v === null || v === undefined) return null;
  if (
    !isObject(v) ||
    !isObject(v.actor) ||
    !text(v.actor.id) ||
    !text(v.actor.name) ||
    !stamp(v.accepted_at) ||
    !(v.comment === null || v.comment === undefined || text(v.comment))
  )
    invalid();
  return {
    actor: { id: v.actor.id, name: v.actor.name },
    accepted_at: v.accepted_at,
    comment: (v.comment ?? null) as string | null,
  };
}
function shift(v: unknown): CashShift {
  if (!isObject(v)) invalid();
  const number =
    typeof v.number === 'number' && Number.isInteger(v.number) && v.number >= 0
      ? String(v.number)
      : typeof v.number === 'string' && /^\d{1,12}$/.test(v.number)
        ? v.number
        : invalid();
  if (
    !text(v.shift_id) ||
    !v.shift_id ||
    !(typeof v.business_date === 'string' && DAY.test(v.business_date)) ||
    !stamp(v.opened_at) ||
    !(v.closed_at === null || stamp(v.closed_at)) ||
    !['open', 'closed', 'accepted'].includes(String(v.status)) ||
    !minor(v.cash_minor) ||
    !minor(v.cashless_minor) ||
    !minor(v.total_minor) ||
    !minorOrNull(v.discrepancy_minor ?? null) ||
    !minorOrNull(v.terminal_discrepancy_minor ?? null) ||
    !count(v.pending_fiscal)
  )
    invalid();
  return {
    shift_id: v.shift_id,
    number,
    business_date: v.business_date,
    opened_at: v.opened_at,
    closed_at: v.closed_at,
    status: v.status as CashShiftStatus,
    cash_minor: v.cash_minor,
    cashless_minor: v.cashless_minor,
    total_minor: v.total_minor,
    opened_by: person(v.opened_by),
    closed_by: person(v.closed_by),
    discrepancy_minor: (v.discrepancy_minor ?? null) as string | null,
    terminal_discrepancy_minor: (v.terminal_discrepancy_minor ?? null) as string | null,
    pending_fiscal: v.pending_fiscal,
    card: card(v.card),
    acceptance: acceptance(v.acceptance),
  };
}
/** Strict enough to never render a foreign or half answer. */
export function cashShiftsView(value: unknown, branch: string): CashShiftsView {
  if (
    !isObject(value) ||
    value.schema_version !== 1 ||
    value.branch_id !== branch ||
    !(typeof value.from === 'string' && DAY.test(value.from)) ||
    !(typeof value.to === 'string' && DAY.test(value.to)) ||
    typeof value.accept_available !== 'boolean' ||
    !isObject(value.coverage) ||
    typeof value.coverage.pos_tables !== 'boolean' ||
    typeof value.coverage.acceptances !== 'boolean' ||
    !Array.isArray(value.desks)
  )
    invalid();
  const desks = value.desks.map((d: unknown): CashDesk => {
    if (
      !isObject(d) ||
      !text(d.terminal_id) ||
      !text(d.label) ||
      !(d.desk_number === null || d.desk_number === undefined || count(d.desk_number)) ||
      !Array.isArray(d.shifts) ||
      !isObject(d.totals) ||
      !minor(d.totals.cash_minor) ||
      !minor(d.totals.cashless_minor) ||
      !minor(d.totals.total_minor)
    )
      invalid();
    return {
      terminal_id: d.terminal_id,
      desk_number: (d.desk_number ?? null) as number | null,
      label: d.label,
      shifts: d.shifts.map(shift),
      totals: {
        cash_minor: d.totals.cash_minor,
        cashless_minor: d.totals.cashless_minor,
        total_minor: d.totals.total_minor,
      },
    };
  });
  return {
    schema_version: 1,
    branch_id: branch,
    timezone: typeof value.timezone === 'string' ? value.timezone : 'Asia/Almaty',
    from: value.from as string,
    to: value.to as string,
    accept_available: value.accept_available,
    coverage: { pos_tables: value.coverage.pos_tables, acceptances: value.coverage.acceptances },
    desks,
  };
}

// ---------------------------------------------------------------------------- period ----

/** The longest period the server takes (docs: not more than 31 days). */
export const PERIOD_MAX_DAYS = 31;
/** Calendar day in Asia/Almaty, `days` before `now`. */
export const almatyDate = (days = 0, now = Date.now()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(
    new Date(now - days * 86400000),
  );
/** As in iiko and the server: the last 7 days of Almaty, today included. */
export const defaultPeriod = (now = Date.now()) => ({
  from: almatyDate(6, now),
  to: almatyDate(0, now),
});
const dayNumber = (d: string) => Date.parse(d + 'T00:00:00Z') / 86400000;
/** Why the period cannot be asked, in words, or null. */
export function periodProblem(from: string, to: string): string | null {
  if (
    !DAY.test(from) ||
    !DAY.test(to) ||
    !Number.isFinite(dayNumber(from)) ||
    !Number.isFinite(dayNumber(to))
  )
    return 'Укажите обе даты периода.';
  if (dayNumber(to) < dayNumber(from)) return 'Дата «по» раньше даты «с». Исправьте период.';
  if (dayNumber(to) - dayNumber(from) + 1 > PERIOD_MAX_DAYS)
    return `Период - не больше ${PERIOD_MAX_DAYS} дня. Сократите его.`;
  return null;
}
export type CashShiftsQuery = {
  from: string;
  to: string;
  terminal: string;
  acceptedOnly: boolean;
};
/** The query of GET .../ops/cash-shifts (no other key). */
export function cashShiftsQuery(q: CashShiftsQuery): Record<string, string> {
  return {
    from: q.from,
    to: q.to,
    ...(q.terminal ? { terminal_id: q.terminal } : {}),
    ...(q.acceptedOnly ? { accepted: 'only' } : {}),
  };
}

// ----------------------------------------------------------------------------- words ----

export const CASH_SHIFTS_TAB = 'Кассовые смены';
export const CASH_SHIFT_STATUS_LABELS: Readonly<Record<CashShiftStatus, string>> = Object.freeze({
  open: 'Открыта',
  closed: 'Закрыта',
  accepted: 'Принята',
});
export const DESK_TABLE_HEAD = [
  'Смена №',
  'Учётный день',
  'Время',
  'Наличные',
  'Карты',
  'Итого',
  'Кассир',
  'Статус',
] as const;
/** Payments that are not revenue (as «Без выручки» everywhere in «Касса»). */
export const NO_REVENUE_METHODS: readonly string[] = ['staff_meal', 'marketing'];
const big = (v: unknown) => BigInt(String(v ?? '0'));
const nonZero = (v: string | null) => v !== null && big(v) !== 0n;
const sameDay = (a: string, b: string) => almatyTime(a).slice(0, 10) === almatyTime(b).slice(0, 10);

/** «09:00 - 23:10», «22:00 - 05.12 01:10» past midnight, «с 09:00» while open. */
export function shiftTimeText(s: Pick<CashShift, 'opened_at' | 'closed_at'>): string {
  const from = almatyClock(s.opened_at);
  if (!s.closed_at) return `с ${from}`;
  const to = sameDay(s.opened_at, s.closed_at)
    ? almatyClock(s.closed_at)
    : almatyTime(s.closed_at).slice(0, 5) + ' ' + almatyClock(s.closed_at);
  return `${from} - ${to}`;
}
/** The cashier who opened the shift, and who closed it when that is someone else. */
export function cashierText(s: Pick<CashShift, 'opened_by' | 'closed_by'>): string {
  const open = s.opened_by?.name ?? '';
  const close = s.closed_by?.name ?? '';
  if (open && close && s.closed_by?.staff_id !== s.opened_by?.staff_id)
    return `${open}, закрыл ${close}`;
  return open || close || '-';
}
/** What needs an explanation on this shift (the same three things the server checks). */
export function shiftIssues(
  s: Pick<CashShift, 'discrepancy_minor' | 'terminal_discrepancy_minor' | 'pending_fiscal'>,
): string[] {
  const out: string[] = [];
  if (nonZero(s.discrepancy_minor)) out.push(`расхождение наличных ${money(s.discrepancy_minor)}`);
  if (nonZero(s.terminal_discrepancy_minor))
    out.push(`разница Kaspi терминала ${money(s.terminal_discrepancy_minor)}`);
  if (s.pending_fiscal > 0) out.push(`не оформлено чеков Webkassa: ${s.pending_fiscal}`);
  return out;
}
export const commentRequired = (
  s: Pick<CashShift, 'discrepancy_minor' | 'terminal_discrepancy_minor' | 'pending_fiscal'>,
) => shiftIssues(s).length > 0;
export const DESK_TOTALS_TITLE = 'Итого по кассе';
/** «Итого по кассе: наличные 1 000 ₸, карты 2 000 ₸, всего 3 000 ₸». */
export function deskTotalsText(d: Pick<CashDesk, 'totals'>): string {
  return `${DESK_TOTALS_TITLE}: наличные ${money(d.totals.cash_minor)}, карты ${money(d.totals.cashless_minor)}, всего ${money(d.totals.total_minor)}`;
}
/** The shift row of the desk table, as text (the button and the badge are added by the page). */
export function shiftRow(s: CashShift): string[] {
  return [
    `№${s.number}`,
    dayLabel(s.business_date),
    shiftTimeText(s),
    money(s.cash_minor),
    money(s.cashless_minor),
    money(s.total_minor),
    cashierText(s),
    CASH_SHIFT_STATUS_LABELS[s.status],
  ];
}
export function emptyText(acceptedOnly: boolean, posTables: boolean): string {
  if (!posTables) return 'Отчёты кассовых смен в облако пока не поступают.';
  return acceptedOnly ? 'Принятых смен за этот период нет.' : 'Кассовых смен за этот период нет.';
}
/** The notes above the tables: what the server cannot show yet. */
export function coverageNotes(v: CashShiftsView, acceptedOnly: boolean): string[] {
  const out: string[] = [];
  if (!v.coverage.pos_tables)
    out.push('Продажи кассы сюда пока не приходят: смены видны по отчётам кассы, без сумм чеков.');
  if (!v.coverage.acceptances)
    out.push(
      acceptedOnly
        ? 'Приём смен на сервере ещё не ведётся, поэтому принятых смен нет.'
        : 'Приём смен на сервере ещё не ведётся: статус «Принята» появится позже.',
    );
  return out;
}
/** Instead of the button when the server takes no cash_shift_accept yet (no 095). */
export const ACCEPT_UNAVAILABLE =
  'Принять смену пока нельзя: приём смен ещё не включён на сервере. Смены и суммы видны.';

// ------------------------------------------------------------------------------ card ----

export type CardRow = { key: string; label: string; value: string; strong?: boolean };
const opt = (v: string | null) => (v === null ? 'нет данных' : money(v));
/**
 * «Наличные в кассе» as in iiko: incoming, cash revenue, cash refunds, put in, taken out,
 * expected, counted, discrepancy, the final withdrawal (only when the cash desk sends it) and the
 * balance at the end of the day (until the cash desk sends it: the counted cash).
 */
export function cashRows(s: Pick<CashShift, 'discrepancy_minor' | 'card'>): CardRow[] {
  const c = s.card;
  if (!c) return [];
  const rows: CardRow[] = [
    { key: 'opening', label: 'Входящий остаток', value: money(c.opening_cash_minor) },
    { key: 'sales', label: 'Наличная выручка', value: money(c.cash_sales_minor) },
    { key: 'refunds', label: 'Возвраты наличными', value: money(c.cash_refunds_minor) },
    { key: 'in', label: 'Всего внесено', value: money(c.cash_in_minor) },
    { key: 'out', label: 'Всего изъято', value: money(c.cash_out_minor) },
    { key: 'expected', label: 'Ожидалось', value: money(c.expected_cash_minor) },
    { key: 'counted', label: 'Пересчитано', value: opt(c.counted_cash_minor) },
    {
      key: 'discrepancy',
      label: 'Расхождение',
      value: opt(s.discrepancy_minor),
      strong: nonZero(s.discrepancy_minor),
    },
  ];
  if (c.final_withdrawal_minor !== null)
    rows.push({
      key: 'final',
      label: 'Итоговое изъятие',
      value: money(c.final_withdrawal_minor),
    });
  rows.push({
    key: 'closing',
    label: 'Остаток на конец дня',
    value: opt(c.closing_balance_minor ?? c.counted_cash_minor),
    strong: true,
  });
  return rows;
}
export type MethodRow = {
  method: string;
  label: string;
  count: number;
  sales: string;
  refunds: string;
  net: string;
};
/**
 * «Выручка» by payment method with the names used across the cabinet; staff meal and marketing
 * apart as «Без выручки». Methods without a payment are left out.
 */
export function revenueRows(c: Pick<CashShiftCard, 'methods'> | null): {
  revenue: MethodRow[];
  noRevenue: MethodRow[];
} {
  const rows = (c?.methods ?? [])
    .filter((m) => m.count > 0 || big(m.sales_minor) !== 0n || big(m.refunds_minor) !== 0n)
    .map((m) => ({
      method: m.method,
      label: methodLabel(m.method),
      count: m.count,
      sales: money(m.sales_minor),
      refunds: money(m.refunds_minor),
      net: money((big(m.sales_minor) - big(m.refunds_minor)).toString()),
    }));
  return {
    revenue: rows.filter((r) => !NO_REVENUE_METHODS.includes(r.method)),
    noRevenue: rows.filter((r) => NO_REVENUE_METHODS.includes(r.method)),
  };
}
/** The Kaspi terminal line of the card. */
export function terminalText(s: Pick<CashShift, 'terminal_discrepancy_minor' | 'status'>): string {
  const v = s.terminal_discrepancy_minor;
  if (v === null)
    return s.status === 'open'
      ? 'Сумму терминала кассир вводит при закрытии смены.'
      : 'Сумма терминала при закрытии не введена.';
  return big(v) === 0n
    ? 'Сумма терминала совпала с итогом кассы.'
    : `Разница терминала с итогом кассы: ${money(v)}.`;
}
/** The Webkassa line of the card. */
export function fiscalText(s: Pick<CashShift, 'pending_fiscal'>): string {
  return s.pending_fiscal > 0
    ? `Не оформлено чеков Webkassa: ${s.pending_fiscal}. Номер чека вносится на кассе по PIN начальника смены.`
    : 'Все чеки смены оформлены в Webkassa или не требуют чека.';
}
/** «Открыта 04.12.2026 09:00, закрыта 04.12.2026 23:10». */
export function openedClosedText(s: Pick<CashShift, 'opened_at' | 'closed_at'>): string {
  return [
    `Открыта ${almatyTime(s.opened_at)}`,
    s.closed_at ? `закрыта ${almatyTime(s.closed_at)}` : 'ещё не закрыта',
  ].join(', ');
}
/** The «Приём» lines of an accepted shift. */
export function acceptanceLines(a: CashShiftAcceptance): [string, string][] {
  return [
    ['Принял', a.actor.name || '-'],
    ['Когда', almatyTime(a.accepted_at)],
    ['Комментарий', a.comment?.trim() ? a.comment : 'без комментария'],
  ];
}

// ----------------------------------------------------------------------------- accept ----

/** The right of cash_shift_accept (the manager; the shift manager by role assignment). */
export const CASH_SHIFTS_ACCEPT_PERMISSION = 'cash_shifts.accept';
export const COMMENT_MIN = 3;
export const COMMENT_MAX = 300;
/** What the comment field says under it. */
export function commentHint(s: CashShift): string {
  const issues = shiftIssues(s);
  return issues.length
    ? `Комментарий обязателен: ${issues.join(', ')}. Объясните, почему так вышло (от ${COMMENT_MIN} до ${COMMENT_MAX} символов).`
    : `Комментарий по желанию, до ${COMMENT_MAX} символов.`;
}
/** Why the shift cannot be accepted with this comment, in words, or null. */
export function commentProblem(s: CashShift, comment: string): string | null {
  const c = comment.trim();
  if (!c && commentRequired(s)) return `Напишите комментарий: ${shiftIssues(s).join(', ')}.`;
  if (c && c.length < COMMENT_MIN) return `Комментарий - не короче ${COMMENT_MIN} символов.`;
  if (c.length > COMMENT_MAX) return `Комментарий - не длиннее ${COMMENT_MAX} символов.`;
  return null;
}
/** cash_shift_accept; the comment only when it is written. */
export function acceptCommand(s: Pick<CashShift, 'shift_id'>, comment: string) {
  const c = comment.trim();
  return { type: 'cash_shift_accept', shift_id: s.shift_id, ...(c ? { comment: c } : {}) };
}
/** The reason of the command envelope (the audit line). */
export function acceptReason(desk: Pick<CashDesk, 'label'>, s: Pick<CashShift, 'number'>) {
  return `Касса: приём кассовой смены №${s.number}, ${desk.label}`.slice(0, 300);
}
/** Whether this shift shows «Принять смену» for this person. */
export function acceptState(
  v: Pick<CashShiftsView, 'accept_available'>,
  s: Pick<CashShift, 'status'>,
  can: boolean,
): 'button' | 'unavailable' | 'no-right' | 'open' | 'accepted' {
  if (s.status === 'accepted') return 'accepted';
  if (s.status === 'open') return 'open';
  if (!v.accept_available) return 'unavailable';
  return can ? 'button' : 'no-right';
}
/** The refusal of cash_shift_accept in words, or null for the common text of the cabinet. */
export function acceptErrorText(e: { code: string; reason?: string | undefined }): string | null {
  switch (e.code) {
    case 'FORBIDDEN':
      return 'Принять смену может управляющий точки или старший смены с этим правом.';
    case 'NOT_FOUND':
      return 'Смена не найдена. Обновите список смен.';
    case 'CONFLICT':
      return 'Смену уже приняли или она ещё не закрыта. Список смен обновлён.';
    case 'INVALID_REQUEST':
      return `Нужен комментарий от ${COMMENT_MIN} до ${COMMENT_MAX} символов: у смены есть расхождение наличных или терминала или неоформленные чеки Webkassa.`;
    case 'NOT_READY':
      return 'Приём смен пока не включён на сервере. Смены видны, принять их можно будет позже.';
  }
  return null;
}
export const acceptedText = (s: Pick<CashShift, 'number'>) => `Смена №${s.number} принята.`;
