import { z } from 'zod';
import { transaction, type DatabaseClient, type DatabasePool } from '@pickchick/database';
import { bearerManager, branchAccess } from '@pickchick/catalog-admin';
import { BackofficeError, parse } from './model.js';
import { can, requirePermission, resolveBackofficeRole, type BackofficeRole } from './roles.js';
import { edgeStaffNames } from './edge-staff.js';
import { cashierReportsReadable, posDayReadable, posTerminals } from './pos-day.js';
import { catalogStopNames } from './stops.js';

/**
 * «Администрирование» -> «Журнал событий» (slice 2, cloud 101, owner 05.12.2026;
 * docs/operations/backoffice-admin.md «Срез 2»), behind BACKOFFICE_EVENT_JOURNAL_ENABLED (default
 * off). As the iiko «Журнал событий»: one list of what happened at the cash desk and in the office
 * over a period, newest first, read only.
 *
 * GET .../branches/:id/admin/journal?from=YYYY-MM-DD&to=YYYY-MM-DD[&scope=all][&type=..]
 * [&source=pos|office][&person=..][&receipt=N][&text=..]: the right audit.read on the point of the
 * request
 * (the ready roles «Владелец», «Управляющий», «Бухгалтер»; the code roles manager and accountant).
 * scope=all takes every point of the organization where the person holds audit.read. Without
 * from/to: today in Almaty; at most 31 days. Times are instants; the screen shows them in Almaty.
 *
 * Sources (each one only when its table exists and the API role reads it, else it is left out and
 * `coverage` says so; nothing here writes):
 * - cash desk: cloud_pos_audit (101: sign-in and out, cash shift, cash in and out, void, refund,
 *   order cancelled, stop, order intake), cloud_pos_refunds (073: every void and refund; a 101 row
 *   of the same refund is not shown twice), cloud_pos_sale_discounts (075/094: the discounts of the
 *   sales, at the time of the sale), bo_workforce_events of source `pos` (098: attendance);
 * - office: bo_audit (017: every cabinet command with its reason), bo_access_audit (017/100:
 *   access and roles), catalog_audit (009: the menu), cloud_channel_stop_events (055: stops of the
 *   app and kiosk; the bo_audit rows of the same stops are not shown twice), device_audit (003:
 *   devices), bo_workforce_events of other sources (052: imported marks).
 * The person of a cash desk row is the employee card of the edge account (edgeStaffNames, every
 * card of the point, also deleted ones), else the account name the edge sent; an office row names
 * the cabinet person. The receipt number is the display number of the sale (cloud_pos_sales).
 * At most 5000 rows of each source are read (newest first); `truncated` says when a source had
 * more, then the period should be shortened.
 *
 * `text` (1..100 signs): only the rows whose reason or comment, as people typed it, contains the
 * text, whatever the case of Latin, Cyrillic and Kazakh letters (ё is е). The match is made in
 * SQL inside the same window, so the 5000 rows of a source are matching rows; the text is a
 * parameter, its \, % and _ are escaped and mean themselves. Folding uses translate() of the
 * letters, not the collation, so it is the same on a database of any locale. The sources without
 * a text of people (discounts, attendance, menu, devices) have no such rows and are not read.
 */
export const AUDIT_READ_PERMISSION = 'audit.read' as const;
export const EVENT_JOURNAL_LIMITS = Object.freeze({ max_days: 31, per_source: 5000, text: 100 });

/** Upper-case Cyrillic and Kazakh letters (and ё) and what they fold to: ё and Ё are е. */
const FOLD_FROM = 'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯӘҒҚҢӨҰҮҺІё';
const FOLD_TO = FOLD_FROM.toLowerCase().replaceAll('ё', 'е');
/** The search form of a text in JavaScript: lower case, ё as е (the same as foldSql). */
export const foldText = (value: string) => value.toLowerCase().replaceAll('ё', 'е');
/** The same folding in SQL, independent of the database locale (lower() folds A-Z everywhere). */
export const foldSql = (expression: string) =>
  `translate(lower(${expression}),'${FOLD_FROM}','${FOLD_TO}')`;
/** A LIKE pattern that finds `text` anywhere: \, % and _ of the text are escaped (ESCAPE '\'). */
export const likeContains = (text: string) => `%${text.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
/** `expression` contains the text of parameter `$n` (a likeContains pattern), folded on both sides. */
const containsSql = (expression: string, n: number) =>
  ` AND ${foldSql(expression)} LIKE ${foldSql(`$${n}::text`)} ESCAPE '\\'`;

/** The kinds of events, in the order of the type filter. */
export const EVENT_JOURNAL_TYPES = Object.freeze([
  { code: 'login', title: 'Вход и выход' },
  { code: 'cash_shift', title: 'Кассовая смена' },
  { code: 'cash_movement', title: 'Внесение и изъятие' },
  { code: 'void', title: 'Отмена чека' },
  { code: 'refund', title: 'Возврат' },
  { code: 'order_cancel', title: 'Отмена заказа' },
  { code: 'discount', title: 'Скидка' },
  { code: 'stop', title: 'Стоп-лист' },
  { code: 'ordering', title: 'Приём заказов' },
  { code: 'attendance', title: 'Явки' },
  { code: 'access', title: 'Доступы и роли' },
  { code: 'menu', title: 'Меню' },
  { code: 'device', title: 'Устройства' },
  { code: 'office', title: 'Изменения в кабинете' },
] as const);
export type EventJournalType = (typeof EVENT_JOURNAL_TYPES)[number]['code'];
const TYPE_CODES = EVENT_JOURNAL_TYPES.map((t) => t.code) as [
  EventJournalType,
  ...EventJournalType[],
];
/** Where the event happened: the cash desk or the office (cabinet). */
export const EVENT_JOURNAL_SOURCES = Object.freeze({ pos: 'Касса', office: 'Кабинет' } as const);
export type EventJournalSource = keyof typeof EVENT_JOURNAL_SOURCES;

/** The tables read, by the name `coverage` reports. */
export const EVENT_JOURNAL_TABLES = Object.freeze({
  pos_audit: 'cloud_pos_audit',
  pos_refunds: 'cloud_pos_refunds',
  pos_discounts: 'cloud_pos_sale_discounts',
  pos_sales: 'cloud_pos_sales',
  bo_audit: 'bo_audit',
  access_audit: 'bo_access_audit',
  catalog_audit: 'catalog_audit',
  channel_stops: 'cloud_channel_stop_events',
  device_audit: 'device_audit',
  devices: 'devices',
  workforce: 'bo_workforce_events',
  employees: 'bo_records',
  managers: 'catalog_managers',
  branches: 'branches',
} as const);
type TableKey = keyof typeof EVENT_JOURNAL_TABLES;

const calendarDay = z.iso.date().refine((value) => {
  const date = new Date(`${value}T00:00:00Z`);
  return (
    value >= '2000-01-01' &&
    value <= '2099-12-31' &&
    Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
});
/** A person of the filter: an employee card, an unknown cash desk account or a cabinet person. */
export const PERSON_KEY =
  /^(employee|staff|manager):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const EventJournalQuery = z
  .strictObject({
    from: calendarDay.optional(),
    to: calendarDay.optional(),
    scope: z.enum(['branch', 'all']).optional(),
    type: z.enum(TYPE_CODES).optional(),
    source: z.enum(['pos', 'office']).optional(),
    person: z.string().toLowerCase().regex(PERSON_KEY).optional(),
    receipt: z
      .string()
      .regex(/^[1-9]\d{0,8}$/)
      .optional(),
    text: z
      .string()
      .trim()
      .min(1)
      .max(EVENT_JOURNAL_LIMITS.text)
      .refine((v) => !/\p{Cc}/u.test(v))
      .optional(),
  })
  .refine((q) => (q.from === undefined) === (q.to === undefined));
export type EventJournalQueryInput = z.infer<typeof EventJournalQuery>;

const DAY_MS = 86400000;
const almatyDate = (v: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(v);
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
/** The Almaty days of a query: today by default, from <= to, at most 31 days. */
export function eventJournalWindow(q: EventJournalQueryInput, now: Date) {
  const to = q.to ?? almatyDate(now);
  const from = q.from ?? to;
  if (from > to || daysBetween(from, to) > EVENT_JOURNAL_LIMITS.max_days)
    throw new BackofficeError('INVALID_REQUEST');
  return { from, to };
}

export type JournalPerson = { key: string; name: string };
export type JournalEvent = {
  id: string;
  at: string;
  source: EventJournalSource;
  /** The table the row comes from (for support; the screen does not show it). */
  origin: TableKey;
  type: EventJournalType;
  /** The code of the action in its table (local_audit, bo_audit, ...). */
  action: string;
  /** The event in Russian. */
  text: string;
  branch_id: string;
  person: JournalPerson | null;
  terminal_id: string | null;
  /** What the event is about: a dish, a device, a person, a menu version. */
  object: string | null;
  order_id: string | null;
  receipt: number | null;
  amount_minor: string | null;
  reason: string | null;
};

type Details = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' && v.length ? v : null);

/** Type and Russian text of a cash desk audit row (cloud 101, contracts POS_AUDIT_ACTIONS). */
export function posAuditText(
  action: string,
  details: Details = {},
): { type: EventJournalType; text: string } {
  switch (action) {
    case 'staff.pin_login':
      return { type: 'login', text: 'Вход по ПИН' };
    case 'staff.password_login':
      return { type: 'login', text: 'Вход по паролю' };
    case 'staff.session_logout':
      return { type: 'login', text: 'Выход с кассы' };
    case 'cash_shift.opened':
      return { type: 'cash_shift', text: 'Открытие кассовой смены' };
    case 'cash_shift.closed':
      return { type: 'cash_shift', text: 'Закрытие кассовой смены' };
    case 'cash_shift.movement':
      return {
        type: 'cash_movement',
        text:
          details['direction'] === 'in'
            ? 'Внесение'
            : details['direction'] === 'out'
              ? 'Изъятие'
              : 'Внесение или изъятие',
      };
    case 'pos_sale.voided':
      return { type: 'void', text: 'Отмена чека' };
    case 'pos_sale.refunded':
      return { type: 'refund', text: 'Возврат' };
    case 'order.cancelled':
      return { type: 'order_cancel', text: 'Отмена заказа' };
    case 'availability.changed':
      return {
        type: 'stop',
        text:
          details['state'] === 'stopped'
            ? 'Стоп на кассе'
            : details['state'] === 'available'
              ? 'Возврат в продажу на кассе'
              : 'Стоп-лист на кассе',
      };
    case 'ordering.opened':
      return { type: 'ordering', text: 'Приём заказов открыт' };
    case 'ordering.closed':
      return { type: 'ordering', text: 'Приём заказов закрыт' };
    default:
      return { type: 'office', text: 'Событие кассы' };
  }
}

const OFFICE_TEXTS: Readonly<Record<string, [EventJournalType, string]>> = Object.freeze({
  cancel_order: ['order_cancel', 'Отмена заказа из кабинета'],
  refund: ['refund', 'Запрос возврата'],
  manual_refund: ['refund', 'Ручной возврат Kaspi'],
  withdraw_refund: ['refund', 'Отзыв запроса возврата'],
  'remote_stop:stop': ['stop', 'Стоп на кассе из кабинета'],
  'remote_stop:unstop': ['stop', 'Возврат в продажу на кассе из кабинета'],
  'cloud_stop:stop': ['stop', 'Стоп в приложении и киоске'],
  'cloud_stop:unstop': ['stop', 'Возврат в продажу в приложении и киоске'],
  'cloud_stop:override_cashier': ['stop', 'Снятие стопа кассы в приложении и киоске'],
  staff_pin_set: ['access', 'ПИН для кассы задан или сменён'],
  staff_pin_clear: ['access', 'ПИН для кассы сброшен'],
  discount_save: ['discount', 'Скидка: создание или изменение'],
  discount_state: ['discount', 'Скидка: включение, выключение или архив'],
  cash_shift_accept: ['cash_shift', 'Приём кассовой смены'],
  revoke_device: ['device', 'Отключение устройства'],
  register_settings_publish: ['office', 'Справочники кассы: новая версия'],
  'save:employee': ['access', 'Карточка сотрудника сохранена'],
  'save:shift': ['office', 'Смена в графике сохранена'],
  'save:ingredient': ['menu', 'Ингредиент сохранён'],
  'save:recipe': ['menu', 'Техкарта сохранена'],
  'save:station': ['device', 'Станция кухни сохранена'],
  'publish:station': ['device', 'Станции кухни опубликованы'],
  'save:promo': ['office', 'Акция сохранена'],
  'publish:promo': ['office', 'Акция опубликована'],
  'stock:receipt': ['office', 'Приход на склад'],
  'stock:waste': ['office', 'Списание со склада'],
  'stock:count': ['office', 'Инвентаризация'],
});
/** Type and Russian text of a cabinet command (bo_audit.action); the cabinet may name it better. */
export function officeAuditText(action: string): { type: EventJournalType; text: string } {
  const known = OFFICE_TEXTS[action];
  if (known) return { type: known[0], text: known[1] };
  if (action.startsWith('remote_stop:') || action.startsWith('cloud_stop:'))
    return { type: 'stop', text: 'Стоп-лист' };
  if (action.startsWith('cloud_kitchen:')) return { type: 'device', text: 'Экран кухни' };
  return { type: 'office', text: 'Изменение в кабинете' };
}
const ACCESS_TEXTS: Readonly<Record<string, string>> = Object.freeze({
  invite: 'Приглашение в кабинет',
  set_role: 'Роль на точке изменена',
  disable: 'Доступ отключён',
  enable: 'Доступ включён',
  reset_password: 'Пароль сброшен',
  save_role: 'Роль сохранена',
  owner: 'Назначен владелец',
});
/** Russian text of an access row (bo_access_audit): a cabinet action or the operator's grant. */
export const accessAuditText = (action: string | null) =>
  (action && ACCESS_TEXTS[action]) || 'Доступ изменён оператором';
const MENU_TEXTS: Readonly<Record<string, string>> = Object.freeze({
  seeded: 'Черновик меню создан',
  saved: 'Черновик меню сохранён',
  published: 'Меню опубликовано',
});
const DEVICE_TEXTS: Readonly<Record<string, string>> = Object.freeze({
  provisioned: 'Устройство подключено',
  rotated: 'Ключ устройства обновлён',
  revoked: 'Устройство отключено',
});
const DEVICE_ACTORS: Readonly<Record<string, string>> = Object.freeze({
  local_setup: 'Оператор',
  point_install: 'Установка точки',
  point_replace: 'Замена сервера точки',
});
const ATTENDANCE_TEXTS: Readonly<Record<string, string>> = Object.freeze({
  in: 'Приход на смену',
  out: 'Уход со смены',
  break_start: 'Начало перерыва',
  break_end: 'Конец перерыва',
  unknown: 'Отметка явки',
});

/** The rows that pass the filters of the query (type, source, person, receipt, text). */
export function filterJournal(events: readonly JournalEvent[], q: EventJournalQueryInput) {
  const receipt = q.receipt === undefined ? null : Number(q.receipt);
  const text = q.text === undefined ? null : foldText(q.text);
  return events.filter(
    (e) =>
      (!q.type || e.type === q.type) &&
      (!q.source || e.source === q.source) &&
      (!q.person || e.person?.key === q.person) &&
      (receipt === null || e.receipt === receipt) &&
      (text === null || (e.origin !== 'device_audit' && foldText(e.reason ?? '').includes(text))),
  );
}
/** Newest first; the same instant in a stable order. */
export const sortJournal = (events: JournalEvent[]) =>
  events.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));

type Db = Pick<DatabaseClient, 'query'>;
type Row = Record<string, unknown>;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));

/** Which tables of the journal exist and the API role reads. */
export async function journalReadable(db: Db): Promise<Record<TableKey, boolean>> {
  const keys = Object.keys(EVENT_JOURNAL_TABLES) as TableKey[];
  const rows = (
    await db.query<{ t: string; ok: boolean }>(
      `SELECT t,CASE WHEN to_regclass(t) IS NULL THEN false
         ELSE has_table_privilege(current_user,to_regclass(t),'SELECT') END AS ok
       FROM unnest($1::text[]) t`,
      [keys.map((k) => EVENT_JOURNAL_TABLES[k])],
    )
  ).rows;
  const ok = new Map(rows.map((r) => [r.t, r.ok === true]));
  return Object.fromEntries(
    keys.map((k) => [k, ok.get(EVENT_JOURNAL_TABLES[k]) === true]),
  ) as Record<TableKey, boolean>;
}

export interface EventJournalOptions {
  /** BACKOFFICE_ENABLED and BACKOFFICE_EVENT_JOURNAL_ENABLED. */
  enabled: boolean;
  /** BACKOFFICE_ROLES_ENABLED: the designations count in the role (as everywhere). */
  rolesEnabled?: boolean;
  now?: () => Date;
}
type Scope = { id: string; organization_id: string; branches: { id: string; name: string }[] };

export class EventJournal {
  private readonly now: () => Date;
  constructor(
    private readonly pool: DatabasePool,
    private readonly options: EventJournalOptions,
  ) {
    this.now = options.now ?? (() => new Date());
  }
  private async roleOn(db: Db, actor: string, organization: string, branch: string) {
    const access = await branchAccess(db, actor, organization, branch, { lock: false });
    if (!access) return null;
    return (
      await resolveBackofficeRole(
        db,
        actor,
        branch,
        access.role,
        this.options.rolesEnabled === true,
        access.user,
      )
    ).role;
  }
  /** Bearer, audit.read on the point, and the points of the read (scope=all: every one). */
  private async scope(db: Db, token: string, branch: string, all: boolean): Promise<Scope> {
    if (!this.options.enabled) throw new BackofficeError('NOT_FOUND');
    parse(z.uuid(), branch);
    if (!/^[a-f0-9]{64}$/.test(token)) throw new BackofficeError('UNAUTHORIZED');
    const person = await bearerManager(db, token, { lock: false });
    if (!person) throw new BackofficeError('UNAUTHORIZED');
    const role: BackofficeRole | null = await this.roleOn(
      db,
      person.id,
      person.organization_id,
      branch,
    );
    if (!role) throw new BackofficeError('FORBIDDEN');
    requirePermission(role, AUDIT_READ_PERMISSION);
    const points = (
      await db.query<{ id: string; name: string }>(
        'SELECT id::text AS id,name FROM branches WHERE organization_id=$1 ORDER BY code,id',
        [person.organization_id],
      )
    ).rows;
    const branches = [];
    for (const p of points) {
      if (p.id === branch.toLowerCase()) branches.push(p);
      else if (all) {
        const r = await this.roleOn(db, person.id, person.organization_id, p.id);
        if (r && can(r, AUDIT_READ_PERMISSION)) branches.push(p);
      }
    }
    return { id: person.id, organization_id: person.organization_id, branches };
  }

  /** GET .../admin/journal (module comment). */
  async read(token: string, branch: string, input: unknown = {}) {
    if (!this.options.enabled) throw new BackofficeError('NOT_FOUND');
    const q = parse(EventJournalQuery, input);
    const window = eventJournalWindow(q, this.now());
    return transaction(this.pool, async (db) => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const scope = await this.scope(db, token, branch, q.scope === 'all');
      const ids = scope.branches.map((b) => b.id);
      const has = await journalReadable(db);
      const range = (
        await db.query<{ start: Date; end: Date }>(
          `SELECT ($1::date::timestamp AT TIME ZONE 'Asia/Almaty') AS start,
             (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Almaty') AS end`,
          [window.from, window.to],
        )
      ).rows[0]!;
      const limit = EVENT_JOURNAL_LIMITS.per_source;
      // Search by the reason (module comment): a source without a text of people is not read.
      const search = q.text === undefined ? null : likeContains(q.text);
      const words = (expression: string, n = 5) => (search ? containsSql(expression, n) : '');
      const pattern = search ? [search] : [];
      let truncated = false;
      const read = async (sql: string, extra: unknown[] = []) => {
        const rows = (await db.query<Row>(sql, [ids, range.start, range.end, limit + 1, ...extra]))
          .rows;
        if (rows.length > limit) truncated = true;
        return rows.slice(0, limit);
      };
      const events: JournalEvent[] = [];
      const cash: { event: JournalEvent; staff: string; name: string | null }[] = [];
      const managers = new Set<string>();
      const employees = new Set<string>();
      const variants = new Map<string, Set<string>>();
      const wantVariant = (b: string, v: string) => {
        if (!variants.has(b)) variants.set(b, new Set());
        variants.get(b)!.add(v);
      };
      const base = (
        row: Row,
        over: Partial<JournalEvent> &
          Pick<JournalEvent, 'id' | 'at' | 'source' | 'origin' | 'type' | 'action' | 'text'>,
      ): JournalEvent => ({
        branch_id: String(row['branch_id']),
        person: null,
        terminal_id: null,
        object: null,
        order_id: null,
        receipt: null,
        amount_minor: null,
        reason: null,
        ...over,
      });

      // ---------------------------------------------------------------- cash desk ----
      const refundIds = new Set<string>();
      if (has.pos_refunds && has.pos_sales) {
        for (const r of await read(
          `SELECT f.refund_id::text AS id,f.order_id::text AS order_id,f.branch_id::text AS branch_id,
             f.kind,f.amount_minor::text AS amount,f.reason,f.staff_id::text AS staff,
             f.terminal_id::text AS terminal,f.created_at AS at
           FROM cloud_pos_refunds f WHERE f.branch_id=ANY($1::uuid[]) AND f.created_at>=$2
             AND f.created_at<$3${words('f.reason')} ORDER BY f.created_at DESC,f.refund_id LIMIT $4`,
          pattern,
        )) {
          refundIds.add(String(r['id']));
          const voided = r['kind'] === 'void';
          cash.push({
            staff: String(r['staff']),
            name: null,
            event: base(r, {
              id: `refund:${String(r['id'])}`,
              at: iso(r['at']),
              source: 'pos',
              origin: 'pos_refunds',
              type: voided ? 'void' : 'refund',
              action: voided ? 'void' : 'refund',
              text: voided ? 'Отмена чека' : 'Возврат',
              terminal_id: str(r['terminal']),
              order_id: String(r['order_id']),
              amount_minor: String(r['amount']),
              reason: str(r['reason']),
            }),
          });
        }
      }
      if (has.pos_audit) {
        for (const r of await read(
          `SELECT a.audit_id::text AS id,a.branch_id::text AS branch_id,a.staff_id::text AS staff,
             a.staff_name,a.action,a.resource_id::text AS resource,a.terminal_id::text AS terminal,
             a.details,a.occurred_at AS at
           FROM cloud_pos_audit a WHERE a.branch_id=ANY($1::uuid[]) AND a.occurred_at>=$2
             AND a.occurred_at<$3${words("a.details->>'reason'")}
           ORDER BY a.occurred_at DESC,a.audit_id LIMIT $4`,
          pattern,
        )) {
          const d = (r['details'] ?? {}) as Details;
          const action = String(r['action']);
          // The same void or refund as its cloud_pos_refunds row: shown once.
          if (
            (action === 'pos_sale.voided' || action === 'pos_sale.refunded') &&
            typeof d['refund_id'] === 'string' &&
            refundIds.has(d['refund_id'])
          )
            continue;
          const { type, text } = posAuditText(action, d);
          if (action === 'availability.changed')
            wantVariant(String(r['branch_id']), String(r['resource']));
          const amount =
            action === 'cash_shift.opened'
              ? str(d['opening_cash_minor'])
              : action === 'cash_shift.closed'
                ? str(d['counted_cash_minor'])
                : str(d['amount_minor']);
          cash.push({
            staff: String(r['staff']),
            name: str(r['staff_name']),
            event: base(r, {
              id: `audit:${String(r['id'])}`,
              at: iso(r['at']),
              source: 'pos',
              origin: 'pos_audit',
              type,
              action,
              text,
              terminal_id: str(r['terminal']),
              object: action === 'availability.changed' ? String(r['resource']) : null,
              order_id: str(d['order_id']),
              amount_minor: amount,
              reason: str(d['reason']),
            }),
          });
        }
      }
      if (has.pos_discounts && has.pos_sales && !search) {
        for (const r of await read(
          `SELECT d.sale_id::text AS order_id,d.discount_id::text AS discount,d.branch_id::text AS branch_id,
             d.name,d.amount_minor::text AS amount,s.cashier_staff_id::text AS staff,
             s.terminal_id::text AS terminal,s.sold_at AS at
           FROM cloud_pos_sale_discounts d JOIN cloud_pos_sales s ON s.order_id=d.sale_id
             AND s.branch_id=d.branch_id
           WHERE d.branch_id=ANY($1::uuid[]) AND s.sold_at>=$2 AND s.sold_at<$3
           ORDER BY s.sold_at DESC,d.sale_id,d.position LIMIT $4`,
        ))
          cash.push({
            staff: String(r['staff']),
            name: null,
            event: base(r, {
              id: `discount:${String(r['order_id'])}:${String(r['discount'])}`,
              at: iso(r['at']),
              source: 'pos',
              origin: 'pos_discounts',
              type: 'discount',
              action: 'discount',
              text: `Скидка «${String(r['name'])}»`,
              terminal_id: str(r['terminal']),
              order_id: String(r['order_id']),
              amount_minor: String(r['amount']),
            }),
          });
      }
      // Attendance: a cash desk mark (source pos) or a mark the manager imported.
      if (has.workforce && !search) {
        for (const r of await read(
          `SELECT w.id::text AS id,w.branch_id::text AS branch_id,w.employee_id::text AS employee,
             w.source,w.direction,w.occurred_at AS at,w.actor_id::text AS actor
           FROM bo_workforce_events w WHERE w.branch_id=ANY($1::uuid[]) AND w.occurred_at>=$2
             AND w.occurred_at<$3 ORDER BY w.occurred_at DESC,w.id LIMIT $4`,
        )) {
          employees.add(String(r['employee']));
          const pos = r['source'] === 'pos';
          if (r['actor']) managers.add(String(r['actor']));
          events.push(
            base(r, {
              id: `workforce:${String(r['id'])}`,
              at: iso(r['at']),
              source: pos ? 'pos' : 'office',
              origin: 'workforce',
              type: 'attendance',
              action: `attendance.${String(r['direction'])}`,
              text:
                (ATTENDANCE_TEXTS[String(r['direction'])] ?? 'Отметка явки') +
                (pos ? '' : ' (импорт)'),
              person: { key: `employee:${String(r['employee'])}`, name: '' },
            }),
          );
        }
      }

      // ------------------------------------------------------------------- office ----
      const channelStops = has.channel_stops;
      if (has.bo_audit) {
        for (const r of await read(
          `SELECT a.id::text AS id,a.branch_id::text AS branch_id,a.actor_id::text AS actor,a.action,
             a.reason,a.created_at AS at
           FROM bo_audit a WHERE a.branch_id=ANY($1::uuid[]) AND a.created_at>=$2
             AND a.created_at<$3${words('a.reason')} ORDER BY a.created_at DESC,a.id LIMIT $4`,
          pattern,
        )) {
          const action = String(r['action']);
          // The same stop as its cloud_channel_stop_events row: shown once.
          if (channelStops && (action === 'cloud_stop:stop' || action === 'cloud_stop:unstop'))
            continue;
          managers.add(String(r['actor']));
          const { type, text } = officeAuditText(action);
          events.push(
            base(r, {
              id: `bo:${String(r['id'])}`,
              at: iso(r['at']),
              source: 'office',
              origin: 'bo_audit',
              type,
              action,
              text,
              person: { key: `manager:${String(r['actor'])}`, name: '' },
              reason: str(r['reason']),
            }),
          );
        }
      }
      if (has.access_audit) {
        const cabinet = (
          await db.query<{ ok: boolean }>(
            `SELECT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='bo_access_audit'::regclass
               AND attname='issued_by' AND NOT attisdropped) AS ok`,
          )
        ).rows[0]?.ok;
        const access = cabinet
          ? await read(
              `SELECT a.id::text AS id,coalesce(a.branch_id,($1::uuid[])[1])::text AS branch_id,
                 a.branch_id IS NULL AS org,a.actor_id::text AS subject,a.issued_by::text AS issuer,
                 a.action,a.role,a.reason,a.created_at AS at
               FROM bo_access_audit a WHERE (a.branch_id=ANY($1::uuid[])
                 OR (a.branch_id IS NULL AND a.organization_id=$5)) AND a.created_at>=$2
                 AND a.created_at<$3${words('a.reason', 6)} ORDER BY a.created_at DESC,a.id LIMIT $4`,
              [scope.organization_id, ...pattern],
            )
          : // Before 100 an access row has no reason: nothing to find in it.
            search
            ? []
            : await read(
                `SELECT a.id::text AS id,a.branch_id::text AS branch_id,false AS org,
                 a.actor_id::text AS subject,NULL AS issuer,NULL AS action,a.role,NULL AS reason,
                 a.created_at AS at
               FROM bo_access_audit a WHERE a.branch_id=ANY($1::uuid[]) AND a.created_at>=$2
                 AND a.created_at<$3 ORDER BY a.created_at DESC,a.id LIMIT $4`,
              );
        for (const r of access) {
          managers.add(String(r['subject']));
          if (r['issuer']) managers.add(String(r['issuer']));
          events.push(
            base(r, {
              id: `access:${String(r['id'])}`,
              at: iso(r['at']),
              source: 'office',
              origin: 'access_audit',
              type: 'access',
              action: str(r['action']) ?? 'operator_grant',
              text: accessAuditText(str(r['action'])),
              person: r['issuer'] ? { key: `manager:${String(r['issuer'])}`, name: '' } : null,
              // The person whose access changed, named below.
              object: `manager:${String(r['subject'])}`,
              reason: str(r['reason']),
            }),
          );
        }
      }
      if (has.catalog_audit && !search) {
        for (const r of await read(
          `SELECT a.id::text AS id,a.branch_id::text AS branch_id,a.actor_id::text AS actor,a.action,
             a.published_version,a.occurred_at AS at
           FROM catalog_audit a WHERE a.branch_id=ANY($1::uuid[]) AND a.occurred_at>=$2
             AND a.occurred_at<$3 ORDER BY a.occurred_at DESC,a.id LIMIT $4`,
        )) {
          managers.add(String(r['actor']));
          events.push(
            base(r, {
              id: `menu:${String(r['id'])}`,
              at: iso(r['at']),
              source: 'office',
              origin: 'catalog_audit',
              type: 'menu',
              action: String(r['action']),
              text: MENU_TEXTS[String(r['action'])] ?? 'Меню изменено',
              person: { key: `manager:${String(r['actor'])}`, name: '' },
              object: r['published_version'] ? `Версия ${String(r['published_version'])}` : null,
            }),
          );
        }
      }
      if (channelStops) {
        for (const r of await read(
          `SELECT e.branch_id::text AS branch_id,e.variant_id::text AS variant,e.version,e.stopped,
             e.reason,e.actor_id::text AS actor,e.actor_label,e.occurred_at AS at
           FROM cloud_channel_stop_events e WHERE e.branch_id=ANY($1::uuid[]) AND e.occurred_at>=$2
             AND e.occurred_at<$3${words('e.reason')}
           ORDER BY e.occurred_at DESC,e.variant_id,e.version LIMIT $4`,
          pattern,
        )) {
          managers.add(String(r['actor']));
          wantVariant(String(r['branch_id']), String(r['variant']));
          events.push(
            base(r, {
              id: `stop:${String(r['branch_id'])}:${String(r['variant'])}:${String(r['version'])}`,
              at: iso(r['at']),
              source: 'office',
              origin: 'channel_stops',
              type: 'stop',
              action: r['stopped'] ? 'cloud_stop:stop' : 'cloud_stop:unstop',
              text: r['stopped']
                ? 'Стоп в приложении и киоске'
                : 'Возврат в продажу в приложении и киоске',
              person: {
                key: `manager:${String(r['actor'])}`,
                name: str(r['actor_label']) ?? '',
              },
              object: String(r['variant']),
              reason: str(r['reason']),
            }),
          );
        }
      }
      // The reason of a device row is who did it (operator, installer), not a text of people.
      if (has.device_audit && has.devices && !search) {
        for (const r of await read(
          `SELECT a.id::text AS id,d.branch_id::text AS branch_id,d.name,a.action,a.actor,
             a.occurred_at AS at
           FROM device_audit a JOIN devices d ON d.id=a.device_id
           WHERE d.branch_id=ANY($1::uuid[]) AND a.occurred_at>=$2 AND a.occurred_at<$3
           ORDER BY a.occurred_at DESC,a.id LIMIT $4`,
        ))
          events.push(
            base(r, {
              id: `device:${String(r['id'])}`,
              at: iso(r['at']),
              source: 'office',
              origin: 'device_audit',
              type: 'device',
              action: String(r['action']),
              text: DEVICE_TEXTS[String(r['action'])] ?? 'Устройство изменено',
              object: str(r['name']),
              reason: DEVICE_ACTORS[String(r['actor'])] ?? null,
            }),
          );
      }

      // ------------------------------------------------------------------- names ----
      const cards = new Map<string, { id: string; name: string }[]>();
      if (has.employees) {
        for (const r of (
          await db.query<{ branch_id: string; id: string; name: string | null }>(
            `SELECT branch_id::text AS branch_id,id::text AS id,payload->>'name' AS name
             FROM bo_records WHERE branch_id=ANY($1::uuid[]) AND kind='employee'
             ORDER BY updated_at,id`,
            [ids],
          )
        ).rows) {
          if (!cards.has(r.branch_id)) cards.set(r.branch_id, []);
          cards.get(r.branch_id)!.push({ id: r.id, name: r.name ?? '' });
        }
      }
      const cardName = new Map<string, string>();
      for (const list of cards.values()) for (const c of list) cardName.set(c.id, c.name);
      // One pass of the cards per point (three hashes per card), not per row.
      const known = new Map<string, ReturnType<typeof edgeStaffNames>>();
      for (const b of ids)
        known.set(
          b,
          edgeStaffNames(
            cards.get(b) ?? [],
            cash.filter((c) => c.event.branch_id === b).map((c) => c.staff),
          ),
        );
      for (const { event, staff, name } of cash) {
        const found = known.get(event.branch_id)?.[staff.toLowerCase()];
        event.person = found
          ? { key: `employee:${found.employee_id}`, name: found.name || 'Сотрудник без имени' }
          : {
              key: `staff:${staff.toLowerCase()}`,
              name: name ?? `Сотрудник кассы ${staff.slice(0, 8)}`,
            };
        events.push(event);
      }
      const managerName = new Map<string, string>();
      if (has.managers && managers.size) {
        for (const r of (
          await db.query<{ id: string; name: string }>(
            'SELECT id::text AS id,name FROM catalog_managers WHERE id=ANY($1::uuid[])',
            [[...managers]],
          )
        ).rows)
          managerName.set(r.id, r.name);
      }
      const named = (key: string) => {
        const [kind, id = ''] = key.split(':');
        if (kind === 'manager') return managerName.get(id) ?? 'Пользователь кабинета';
        return cardName.get(id) || 'Сотрудник без имени';
      };
      const stopNames = new Map<string, string>();
      for (const [b, set] of variants)
        for (const n of await catalogStopNames(db, b, [...set]))
          stopNames.set(`${b}:${n.id}`, n.name);
      const orders = new Set(events.map((e) => e.order_id).filter((v): v is string => Boolean(v)));
      const receipts = new Map<string, number>();
      if (has.pos_sales && orders.size)
        for (const r of (
          await db.query<{ id: string; n: number }>(
            'SELECT order_id::text AS id,display_number AS n FROM cloud_pos_sales WHERE order_id=ANY($1::uuid[])',
            [[...orders]],
          )
        ).rows)
          receipts.set(r.id, r.n);
      for (const e of events) {
        if (e.person && !e.person.name) e.person = { key: e.person.key, name: named(e.person.key) };
        if (e.origin === 'access_audit' && e.object) e.object = named(e.object);
        if (
          (e.origin === 'pos_audit' || e.origin === 'channel_stops') &&
          e.object &&
          e.type === 'stop'
        )
          e.object = stopNames.get(`${e.branch_id}:${e.object}`) ?? 'Позиция меню';
        if (e.order_id) {
          e.receipt = receipts.get(e.order_id) ?? null;
          if (e.receipt !== null && !e.object) e.object = `Чек ${e.receipt}`;
        }
      }

      // ---------------------------------------------------------------- terminals ----
      const terminals: { branch_id: string; terminal_id: string; label: string }[] = [];
      const posRead = await posDayReadable(db);
      const cashierRead = await cashierReportsReadable(db);
      if (posRead || cashierRead)
        for (const b of ids)
          for (const t of await posTerminals(db, b, { pos: posRead, cashier: cashierRead }))
            terminals.push({ branch_id: b, terminal_id: t.terminal_id, label: t.label });

      sortJournal(events);
      const people = new Map<string, JournalPerson>();
      for (const e of events) if (e.person) people.set(e.person.key, e.person);
      return {
        schema_version: 1,
        branch_id: branch.toLowerCase(),
        from: window.from,
        to: window.to,
        time_zone: 'Asia/Almaty',
        scope: q.scope ?? 'branch',
        text: q.text ?? null,
        branches: scope.branches,
        types: EVENT_JOURNAL_TYPES,
        sources: EVENT_JOURNAL_SOURCES,
        coverage: {
          pos_audit: has.pos_audit,
          pos_refunds: has.pos_refunds && has.pos_sales,
          pos_discounts: has.pos_discounts && has.pos_sales,
          workforce: has.workforce,
          bo_audit: has.bo_audit,
          access_audit: has.access_audit,
          catalog_audit: has.catalog_audit,
          channel_stops: has.channel_stops,
          device_audit: has.device_audit && has.devices,
        },
        people: [...people.values()].sort(
          (a, b) => a.name.localeCompare(b.name, 'ru') || a.key.localeCompare(b.key),
        ),
        terminals,
        truncated,
        limit,
        events: filterJournal(events, q),
      };
    });
  }
}
