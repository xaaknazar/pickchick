/**
 * «Администрирование» -> «Журнал событий» (cloud 101, docs/operations/backoffice-admin.md «Срез 2»):
 * one list of what happened at the cash desk and in the cabinet over a period, newest first, read
 * only. Shown only when the server reports capabilities.event_journal (BACKOFFICE_EVENT_JOURNAL_
 * ENABLED and the right audit.read of «Владелец», «Управляющий» or «Бухгалтер»). Every value of
 * the read is checked here before the page draws it; times are shown in Almaty. Pure, no DOM.
 */
import { ApiError } from './api.js';

export const JOURNAL_PERMISSION = 'audit.read';
export const JOURNAL_MAX_DAYS = 31;
/** The search by the reason: at most this many signs (backoffice-core EVENT_JOURNAL_LIMITS). */
export const JOURNAL_TEXT_MAX = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const PERSON_KEY =
  /^(employee|staff|manager):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TYPE = /^[a-z_]{1,24}$/;
const RECEIPT = /^[1-9]\d{0,8}$/;
const CONTROL = /\p{Cc}/u;

export const eventJournalAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Record<string, unknown>)['event_journal'] === true,
  );

/** The filters of the screen; empty strings are «все». */
export type JournalFilters = {
  from: string;
  to: string;
  all: boolean;
  type: string;
  source: '' | 'pos' | 'office';
  person: string;
  receipt: string;
  /** A part of the reason or comment, any case (ё is е); empty: no search. */
  text: string;
};

/** Calendar day in Asia/Almaty of an instant. */
export const almatyDay = (at = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(at);

/** Today in Almaty, every source, every type. */
export const defaultFilters = (now = new Date()): JournalFilters => ({
  from: almatyDay(now),
  to: almatyDay(now),
  all: false,
  type: '',
  source: '',
  person: '',
  receipt: '',
  text: '',
});

const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);
/** The problem of the filters in Russian, or null. The server checks the same again. */
export function filtersProblem(f: JournalFilters): string | null {
  if (
    !DAY.test(f.from) ||
    !DAY.test(f.to) ||
    Number.isNaN(dayMs(f.from)) ||
    Number.isNaN(dayMs(f.to))
  )
    return 'Укажите даты начала и конца периода.';
  if (f.from > f.to) return 'Начало периода позже конца.';
  if ((dayMs(f.to) - dayMs(f.from)) / 86400000 + 1 > JOURNAL_MAX_DAYS)
    return `Период - не больше ${JOURNAL_MAX_DAYS} дня.`;
  const receipt = f.receipt.trim();
  if (receipt && !RECEIPT.test(receipt)) return 'Номер чека - целое число без знаков.';
  const text = f.text.trim();
  if (text.length > JOURNAL_TEXT_MAX) return `Текст поиска - не больше ${JOURNAL_TEXT_MAX} знаков.`;
  if (CONTROL.test(text)) return 'Текст поиска - одной строкой, без служебных символов.';
  return null;
}

/** The query of GET .../admin/journal for these filters (only what is set). */
export function journalQuery(f: JournalFilters): string {
  const q = new URLSearchParams({ from: f.from, to: f.to });
  if (f.all) q.set('scope', 'all');
  if (f.type && TYPE.test(f.type)) q.set('type', f.type);
  if (f.source) q.set('source', f.source);
  if (PERSON_KEY.test(f.person)) q.set('person', f.person);
  if (RECEIPT.test(f.receipt.trim())) q.set('receipt', f.receipt.trim());
  const text = f.text.trim();
  if (text && text.length <= JOURNAL_TEXT_MAX && !CONTROL.test(text)) q.set('text', text);
  return q.toString();
}

// ------------------------------------------------------------------------- parsing ----
export type JournalPerson = { key: string; name: string };
export type JournalEvent = {
  id: string;
  at: string;
  source: 'pos' | 'office';
  type: string;
  action: string;
  text: string;
  branch_id: string;
  person: JournalPerson | null;
  terminal_id: string | null;
  object: string | null;
  order_id: string | null;
  receipt: number | null;
  amount_minor: string | null;
  reason: string | null;
};
export type JournalView = {
  branch_id: string;
  from: string;
  to: string;
  scope: 'branch' | 'all';
  /** The search of the answer (null: none; an older server never sends it). */
  text: string | null;
  branches: { id: string; name: string }[];
  types: { code: string; title: string }[];
  sources: Record<string, string>;
  coverage: Record<string, boolean>;
  people: JournalPerson[];
  terminals: { branch_id: string; terminal_id: string; label: string }[];
  truncated: boolean;
  events: JournalEvent[];
};
type Raw = Record<string, unknown>;
const bad = () => new ApiError('INVALID_RESPONSE');
const obj = (v: unknown): Raw => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad();
  return v as Raw;
};
const arr = (v: unknown): unknown[] => {
  if (!Array.isArray(v)) throw bad();
  return v;
};
const str = (v: unknown, max = 2000): string => {
  if (typeof v !== 'string' || v.length > max) throw bad();
  return v;
};
const optStr = (v: unknown, max = 2000): string | null =>
  v === null || v === undefined ? null : str(v, max);
const id = (v: unknown): string => {
  const s = str(v, 36);
  if (!UUID.test(s)) throw bad();
  return s;
};
const optId = (v: unknown) => (v === null || v === undefined ? null : id(v));
const person = (v: unknown): JournalPerson => {
  const p = obj(v);
  const key = str(p['key'], 80);
  if (!PERSON_KEY.test(key)) throw bad();
  return { key, name: str(p['name'], 300) };
};
const minor = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const s = str(v, 24);
  if (!/^-?\d{1,18}$/.test(s)) throw bad();
  return s;
};

function event(v: unknown): JournalEvent {
  const e = obj(v);
  const at = str(e['at'], 40);
  if (Number.isNaN(Date.parse(at))) throw bad();
  const source = e['source'];
  if (source !== 'pos' && source !== 'office') throw bad();
  const receipt = e['receipt'];
  if (receipt !== null && receipt !== undefined && !Number.isSafeInteger(receipt)) throw bad();
  return {
    id: str(e['id'], 200),
    at,
    source,
    type: str(e['type'], 40),
    action: str(e['action'], 200),
    text: str(e['text'], 300),
    branch_id: id(e['branch_id']),
    person: e['person'] === null || e['person'] === undefined ? null : person(e['person']),
    terminal_id: optId(e['terminal_id']),
    object: optStr(e['object'], 500),
    order_id: optId(e['order_id']),
    receipt: typeof receipt === 'number' ? receipt : null,
    amount_minor: minor(e['amount_minor']),
    reason: optStr(e['reason']),
  };
}

/** Parse the answer of GET .../admin/journal (backoffice-core event-journal.ts, schema 1). */
export function parseJournal(raw: unknown): JournalView {
  const r = obj(raw);
  if (r['schema_version'] !== 1) throw bad();
  const scope = r['scope'];
  if (scope !== 'branch' && scope !== 'all') throw bad();
  const from = str(r['from'], 10),
    to = str(r['to'], 10);
  if (!DAY.test(from) || !DAY.test(to)) throw bad();
  const coverage: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(obj(r['coverage']))) {
    if (typeof v !== 'boolean') throw bad();
    coverage[k] = v;
  }
  const sources: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj(r['sources']))) sources[k] = str(v, 100);
  if (typeof r['truncated'] !== 'boolean') throw bad();
  const text = optStr(r['text'], JOURNAL_TEXT_MAX);
  return {
    branch_id: id(r['branch_id']),
    from,
    to,
    scope,
    text,
    branches: arr(r['branches']).map((b) => {
      const o = obj(b);
      return { id: id(o['id']), name: str(o['name'], 300) };
    }),
    types: arr(r['types']).map((t) => {
      const o = obj(t);
      return { code: str(o['code'], 40), title: str(o['title'], 100) };
    }),
    sources,
    coverage,
    people: arr(r['people']).map(person),
    terminals: arr(r['terminals']).map((t) => {
      const o = obj(t);
      return {
        branch_id: id(o['branch_id']),
        terminal_id: id(o['terminal_id']),
        label: str(o['label'], 200),
      };
    }),
    truncated: r['truncated'],
    events: arr(r['events']).map(event),
  };
}

// ------------------------------------------------------------------------- texts ----
/** «19.11.2026 13:05:07» in Almaty. */
export function journalTime(at: string) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '-';
  const parts = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Asia/Almaty',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const p = (type: string) => parts.find((x) => x.type === type)?.value ?? '';
  return `${p('day')}.${p('month')}.${p('year')} ${p('hour')}:${p('minute')}:${p('second')}`;
}
/** «19.11.2026» of «2026-11-19». */
export const dayText = (day: string) => {
  const [y, m, d] = day.split('-');
  return `${d}.${m}.${y}`;
};
const minorParts = (v: string) => {
  const negative = v.startsWith('-');
  const digits = (negative ? v.slice(1) : v).padStart(3, '0');
  return {
    sign: negative ? '-' : '',
    whole: digits.slice(0, -2).replace(/^0+(?=\d)/, ''),
    part: digits.slice(-2),
  };
};
/** «1 234,50 ₸» (whole tenge without «,00»), or empty. */
export function moneyText(v: string | null) {
  if (v === null) return '';
  const { sign, whole, part } = minorParts(v);
  return `${sign}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}${part === '00' ? '' : ',' + part} ₸`;
}
/** «1234,50» for spreadsheets. */
export function csvMoney(v: string | null) {
  if (v === null) return '';
  const { sign, whole, part } = minorParts(v);
  return `${sign}${whole},${part}`;
}
export const sourceText = (v: JournalView, e: JournalEvent) =>
  v.sources[e.source] ?? (e.source === 'pos' ? 'Касса' : 'Кабинет');
export const typeText = (v: JournalView, code: string) =>
  v.types.find((t) => t.code === code)?.title ?? code;
export const branchText = (v: JournalView, branch: string) =>
  v.branches.find((b) => b.id === branch)?.name ?? branch.slice(0, 8);
/** The cash desk of a row by its label in «Касса», else its short id. */
export function terminalText(v: JournalView, e: JournalEvent) {
  if (!e.terminal_id) return '';
  return (
    v.terminals.find((t) => t.terminal_id === e.terminal_id && t.branch_id === e.branch_id)
      ?.label ?? `Касса ${e.terminal_id.slice(0, 8)}`
  );
}
export const personText = (e: JournalEvent) => e.person?.name ?? 'Система';
/** What the event is about and the receipt, in one cell. */
export function detailText(e: JournalEvent) {
  const parts: string[] = [];
  if (e.object) parts.push(e.object);
  if (e.receipt !== null && !(e.object ?? '').includes(`Чек ${e.receipt}`))
    parts.push(`Чек ${e.receipt}`);
  return parts.join(', ');
}

/** The sources the server could not read, in Russian: the journal is not complete without them. */
const COVERAGE_TEXTS: Readonly<Record<string, string>> = Object.freeze({
  pos_audit: 'действия на кассе (вход, смены, внесения и изъятия, стоп-лист)',
  pos_refunds: 'отмены и возвраты чеков',
  pos_discounts: 'скидки в чеках',
  workforce: 'явки',
  bo_audit: 'изменения в кабинете',
  access_audit: 'доступы и роли',
  catalog_audit: 'изменения меню',
  channel_stops: 'стопы приложения и киоска',
  device_audit: 'устройства',
});
export function missingSources(v: JournalView): string[] {
  return Object.entries(v.coverage)
    .filter(([, on]) => !on)
    .map(([k]) => COVERAGE_TEXTS[k] ?? k);
}

/** Russian text of a refusal of the journal read. */
export const JOURNAL_REASONS: Readonly<Record<string, string>> = Object.freeze({
  INVALID_REQUEST: `Проверьте фильтры: период - не больше ${JOURNAL_MAX_DAYS} дня, начало не позже конца.`,
  FORBIDDEN: 'Журнал событий доступен владельцу, управляющему и бухгалтеру.',
  NOT_FOUND: 'Журнал событий на этом сервере выключен.',
  UNAUTHORIZED: 'Сессия закончилась. Войдите снова.',
});
export const journalError = (e: unknown) =>
  (e instanceof ApiError ? JOURNAL_REASONS[e.code] : undefined) ??
  'Журнал не загрузился. Проверьте связь и повторите.';

// ------------------------------------------------------------------------- CSV ----
/** Free text from people (names, reasons) is never read by a spreadsheet as a formula. */
export const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
};
export const JOURNAL_CSV_HEAD = [
  'Время (Алматы)',
  'Точка',
  'Где',
  'Тип',
  'Событие',
  'Сотрудник',
  'Касса',
  'Подробности',
  'Чек',
  'Сумма, ₸',
  'Причина',
] as const;
export function journalCsv(v: JournalView): string[][] {
  return [
    [...JOURNAL_CSV_HEAD],
    ...v.events.map((e) => [
      journalTime(e.at),
      csvCell(branchText(v, e.branch_id)),
      sourceText(v, e),
      typeText(v, e.type),
      csvCell(e.text),
      csvCell(personText(e)),
      csvCell(terminalText(v, e)),
      csvCell(e.object ?? ''),
      e.receipt === null ? '' : String(e.receipt),
      csvMoney(e.amount_minor),
      csvCell(e.reason ?? ''),
    ]),
  ];
}
/** UTF-8 with BOM, «;» between cells, every cell quoted: Excel opens it in Russian as is. */
export function csvText(rows: string[][]) {
  return (
    '﻿' + rows.map((r) => r.map((s) => '"' + s.replaceAll('"', '""') + '"').join(';')).join('\r\n')
  );
}
export const csvName = (v: JournalView) =>
  `pickchick-journal-${v.from}-${v.to}${v.scope === 'all' ? '-all' : ''}${v.text ? '-search' : ''}.csv`;
