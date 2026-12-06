import { z } from 'zod';
import { CATALOG_ASSET_KEYS } from '@pickchick/catalog-admin/contracts';
/** Machine-readable detail for stop commands; the top-level code keeps the existing contract. */
export const BackofficeErrorReasonSchema = z.enum([
  'REMOTE_STOPS_DISABLED',
  'CATALOG_NOT_PUBLISHED',
  'CATALOG_ITEM_NOT_FOUND',
  'EDGE_STOPS_NOT_READY',
  'STOP_COMMAND_IN_PROGRESS',
  'EDGE_REVOKE_REQUIRES_REPLACEMENT_PROTOCOL',
  'DEVICE_NAME_CONFIRMATION_REQUIRED',
  'DEVICE_REVOKE_REQUIRES_EDGE_ACK',
  'KIOSK_REVOKE_REQUIRES_SESSION_PROTOCOL',
  'REFUND_ADAPTER_NOT_CONFIGURED',
  'MANUAL_REFUNDS_DISABLED',
  'REFUND_REFERENCE_ALREADY_USED',
  'REFUND_EXCEEDS_PAYMENT',
  'STATION_PLAN_DELIVERY_DISABLED',
  'STATION_PLAN_EMPTY',
  // Cutover CC-5/CC-6 (contracts 5.10): only with BACKOFFICE_ROLES_ENABLED/_STOCK_V2_ENABLED.
  'ROLE_FORBIDDEN',
  'STOCK_V2_DISABLED',
  'REASON_REQUIRED',
  // Lane bo-ui stock P1 (design-bo-ui 5): only with BACKOFFICE_STOCK_V2_ENABLED and cloud075.
  'REVERSAL_NOT_ALLOWED',
  'ALREADY_REVERSED',
  'COUNTED_AFTER_DOCUMENT',
  'RECIPE_POLICY_EXPLODE',
  'RECIPE_POLICY_UNSET',
  // Lane bo-ui automatic consumption (design-bo-ui 5.5): only with BACKOFFICE_STOCK_AUTOCONSUME_ENABLED.
  'AUTOCONSUME_ACTIVE',
  // Lane bo-ui manager shift (design-bo-ui 5.6): only with BACKOFFICE_MANAGER_SHIFTS_ENABLED.
  'MANAGER_SHIFT_OPEN',
  'CHECKLIST_INCOMPLETE',
  'HANDOVER_REQUIRED',
  'LEGACY_JOURNAL_READ_ONLY',
  // Lane bo-ui staff positions (design-bo-ui 5.7): only with BACKOFFICE_STAFF_POSITIONS_ENABLED.
  'POSITION_UNKNOWN',
  'POSITION_IN_USE',
  // Lane bo-ui discounts (design-bo-ui 5.8): only with BACKOFFICE_DISCOUNTS_ENABLED.
  'DISCOUNT_NAME_TAKEN',
  'DISCOUNT_ARCHIVED',
  'DISCOUNT_PERIOD_ENDED',
  // Lane bo-ui2 suppliers and supply requests (design-bo-ui 9.4): only with BACKOFFICE_SUPPLY_ENABLED.
  'SUPPLIER_NAME_TAKEN',
  'SUPPLIER_INACTIVE',
  'PRICE_UNIT_MISMATCH',
  'REQUEST_LOCKED',
  'REQUEST_INCOMPLETE',
  // Lane bo-ui2 price import (design-bo-ui 9.4, step 3): only with BACKOFFICE_SUPPLY_ENABLED.
  'IMPORT_ALREADY_APPLIED',
  'IMPORT_STALE',
  // Lane bo-ui2 staff assignment (design-bo-ui 9.4, step 5): only with
  // BACKOFFICE_STAFF_ASSIGNMENT_ENABLED.
  'STATION_UNKNOWN',
  'STATION_NOT_ALLOWED',
  'EMPLOYEE_NOT_WORKING',
  'ASSIGNMENT_TIME',
  'ASSIGNMENT_OVERLAP',
  'ASSIGNMENT_PREVIOUS_DAY',
  // Video of the app storefront (splash.ts, owner request 15.11.2026).
  'SPLASH_PART_SIZE',
  'SPLASH_UPLOAD_INCOMPLETE',
  'SPLASH_HASH_MISMATCH',
  'SPLASH_NOT_MP4',
  'RANGE',
  // «Подключить киоск» (kiosk-pairing in device-registry.ts, owner request 16.11.2026).
  'KIOSK_PAIRING_DISABLED',
  'KIOSK_BRANCH_NOT_SERVED',
  'KIOSK_PAIRING_LIMIT',
  'KIOSK_PAIRING_ALREADY_ISSUED',
  // «Киоски на этой точке» (kiosk-branch-settings.ts, ADR-0019).
  'KIOSK_MULTI_BRANCH_DISABLED',
  'KIOSK_BRANCH_PRIMARY',
  'KIOSK_BRANCH_VERSION',
  // «Номенклатура и техкарты» (nomenclature-edit.ts, owner 02.12.2026): only with
  // BACKOFFICE_CALCULATOR_ENABLED and the write rights of the 084 relations.
  'NOMENCLATURE_NUM_TAKEN',
  'NOMENCLATURE_GROUP_DELETED',
  'NOMENCLATURE_HAS_CHART',
  'NOMENCLATURE_IN_CHARTS',
  'CHART_EXISTS',
  'CHART_CYCLE',
  'CHART_EMPTY',
  'CHART_PAST_DATE',
  // «Склад как в iiko» (store-documents.ts, 03.12.2026).
  'STORE_PAST_DATE',
  'STORE_UNKNOWN',
  'ITEM_UNKNOWN',
  'AUTO_DOCUMENT',
  'DOCUMENT_DELETED',
  // «Акт реализации» posted to the stock (store-sales-acts.ts, 03.12.2026).
  'SALES_DAY_FUTURE',
  'STORE_NO_DEFAULT',
  'SALES_ACT_TOO_LARGE',
  // «Склады списания по типам мест приготовления» (store-place-rules.ts, 04.12.2026).
  'PLACE_UNKNOWN',
  // «Добавить кассу» (DeviceAccessError in device-registry.ts, owner 02.12.2026).
  'EDGE_UPDATE_REQUIRED',
  // No active point server for a desk code or a kitchen password reset.
  'EDGE_UNAVAILABLE',
  // «Установить кассу» (point-install.ts, owner 02.12.2026).
  'POINT_INSTALL_DISABLED',
  'POINT_INSTALL_LIMIT',
  'POINT_INSTALL_ALREADY_ISSUED',
  // «Заменить сервер точки» (owner 03.12.2026, cloud089).
  'POINT_SERVER_NONE',
  'POINT_SERVER_CHANGED',
  'TERMINAL_ON_OLD_SERVER',
  // «Справочники кассы» (register-settings.ts, cloud 092, owner 04.12.2026): with `path`.
  'REGISTER_SETTINGS_INVALID',
  'REGISTER_REASON_BUILTIN_MISSING',
  'REGISTER_NO_ACTIVE_REASON',
  // «Скидки на кассе» (cloud 094, owner 04.12.2026): more live discounts at the cash desk than a
  // register settings version holds (50), and a discount change while the API role may read the
  // published register settings but not publish a new version (grants `on`, not `write`).
  'REGISTER_DISCOUNTS_LIMIT',
  'REGISTER_SETTINGS_READ_ONLY',
  // «Кассовые смены и их приём» (cash-shifts.ts, cloud 095, owner 04.12.2026): cash_shift_accept
  // of a shift the cloud knows without its Z, of a shift accepted already, and without the comment
  // a discrepancy or a pending Webkassa receipt needs.
  'CASH_SHIFT_NOT_CLOSED',
  'CASH_SHIFT_ACCEPTED',
  'CASH_SHIFT_COMMENT_REQUIRED',
  // «Сотрудники и ПИН из кабинета» (pos-staff-roster.ts, cloud 097, owner 05.12.2026): the PIN is
  // already the PIN of another employee of the branch; the card has no access to the cash desk
  // (no cashier or shift manager access, not working or removed); more people with access to the
  // cash desk than a roster version holds (200); a roster change while the API role may read the
  // rosters but not write a new version (grants `on`, not `write`).
  'STAFF_PIN_TAKEN',
  'STAFF_PIN_NO_ACCESS',
  'STAFF_ROSTER_LIMIT',
  'STAFF_ROSTER_READ_ONLY',
  // «Администрирование», slice 1 (admin-users.ts, cloud 100, owner 05.12.2026): the login is taken;
  // the change would leave the organization without an active owner; a person may not disable or
  // reset himself; a right the issuer lacks; a login of the private staff file (not a cabinet
  // account); a role name taken; a role changed meanwhile; a ready role is read only.
  'USERNAME_TAKEN',
  'LAST_OWNER',
  'SELF',
  'RIGHT_NOT_HELD',
  'NOT_CABINET_ACCOUNT',
  'ROLE_NAME_TAKEN',
  'ROLE_STALE',
  'SYSTEM_ROLE',
  // «Настройки точки» (branch-settings.ts, cloud 102, owner 05.12.2026): a field is wrong (with
  // `path`); the settings were saved by someone else meanwhile (expected_version is stale).
  'BRANCH_SETTINGS_INVALID',
  'BRANCH_SETTINGS_STALE',
]);
export type BackofficeErrorReason = z.infer<typeof BackofficeErrorReasonSchema>;
export class BackofficeError extends Error {
  constructor(
    public readonly code:
      | 'INVALID_REQUEST'
      | 'UNAUTHORIZED'
      | 'FORBIDDEN'
      | 'NOT_FOUND'
      | 'CONFLICT'
      | 'SERVICE_UNAVAILABLE'
      | 'INSUFFICIENT_STOCK'
      | 'NOT_READY',
    public readonly reason?: BackofficeErrorReason,
    /**
     * Where in the request the refusal points (a dotted path such as `payment_types.2.name`);
     * only with a reason. The API adds it to `error` next to the reason code.
     */
    public readonly path?: string,
  ) {
    super(code);
  }
}
export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) throw new BackofficeError('INVALID_REQUEST');
  return r.data;
}
const id = z.uuid(),
  text = z.string().trim().min(1).max(200),
  note = z.string().trim().max(2000);
export const Amount = z.string().regex(/^(0|[1-9][0-9]{0,14})$/);
const positive = Amount.refine((v) => BigInt(v) > 0n);
const revision = z.number().int().min(0).max(2147483646);
const localized = z.strictObject({ ru: text, kk: z.string().trim().max(200) });
const state = z.enum(['draft', 'active', 'archived']);
const window = z
  .strictObject({ starts_at: z.iso.datetime(), ends_at: z.iso.datetime() })
  .refine((v) => Date.parse(v.ends_at) > Date.parse(v.starts_at));
const channels = z
  .array(z.enum(['mobile', 'kiosk', 'display']))
  .min(1)
  .max(3)
  .refine((v) => new Set(v).size === v.length);
export const Ingredient = z.strictObject({
  name: text,
  unit: z.enum(['g', 'ml', 'pcs']),
  minimum: Amount,
  active: z.boolean(),
});
export const Recipe = z
  .strictObject({
    name: text,
    product_id: text,
    output_ingredient_id: id.nullable(),
    yield_quantity: positive,
    lines: z
      .array(z.strictObject({ ingredient_id: id, quantity: positive }))
      .min(1)
      .max(100),
  })
  .refine((v) => new Set(v.lines.map((l) => l.ingredient_id)).size === v.lines.length)
  .refine(
    (v) => v.output_ingredient_id !== null || v.yield_quantity === '1',
    'Menu recipes describe exactly one portion',
  );
export const Promo = z.strictObject({
  name: text,
  title: localized,
  body: z.strictObject({ ru: note, kk: note }),
  image_asset_key: z
    .string()
    .refine((v) => v === 'logo' || CATALOG_ASSET_KEYS.some((k) => k.replace(/\.jpg$/, '') === v)),
  channels,
  schedule: window,
  status: state,
});
/**
 * Games of the mobile app (owner 15.11.2026: «полный контроль» над играми из бэк-офиса). The
 * first three are what App Store build 37 reads in `games`; magic-sort and pick-farm, the
 * title and the cover reach the app only through `game_cards` (next app build).
 */
export const GAME_TEMPLATES = [
  'pick-run',
  'pick-man',
  'pick-blocks',
  'magic-sort',
  'pick-farm',
] as const;
/** Templates build 37 accepts in `games` (apps/mobile content-model.ts, at most three). */
export const LEGACY_GAME_TEMPLATES = ['pick-run', 'pick-man', 'pick-blocks'] as const;
export const Game = z
  .strictObject({
    name: text,
    template: z.enum(GAME_TEMPLATES),
    /** Name shown in the app; absent: the app keeps its own name. */
    title: localized.optional(),
    /** Cover from the catalog asset store (same upload as menu photos); absent: built-in cover. */
    cover: z.strictObject({ asset_id: id, sha256: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
    enabled: z.boolean(),
    daily_attempts: z.number().int().min(1).max(100),
    reward_chiki: Amount,
    schedule: window,
  })
  .refine((v) => v.reward_chiki === '0', 'Rewards require the server reward validator');
export const Campaign = z.strictObject({
  name: text,
  title: localized,
  body: z.strictObject({ ru: note, kk: note }),
  segment: z.enum(['all_consented', 'repeat', 'inactive_30d']),
  status: z.enum(['draft', 'ready', 'archived']),
  daily_limit: z.number().int().min(1).max(100000),
  schedule: window,
});
export const Ticket = z.strictObject({
  source: z.enum(['operator_recorded', 'mobile_test']).optional(),
  name: text,
  order_id: id.nullable(),
  category: z.enum(['question', 'complaint']),
  priority: z.enum(['normal', 'urgent']),
  assignee_id: id.nullable(),
  due_at: z.iso.datetime().nullable(),
  status: z.enum(['new', 'in_progress', 'resolved', 'closed']),
  description: note,
  resolution: note,
});
export const Review = z.strictObject({
  name: text,
  order_id: id,
  stars: z.number().int().min(1).max(5),
  text: note,
  source: z.enum(['operator_recorded', 'mobile_test']),
  status: z.enum(['new', 'reviewed']),
  internal_note: note,
});
export const Station = z.strictObject({
  name: text,
  role: z.enum(['prep', 'assembly', 'drinks', 'handoff']),
  device_id: id.nullable(),
  /**
   * Local kitchen station of the cashier edge (fulfillment_stations.id), reported by the edge.
   * Optional: records saved before station plan delivery keep their exact payload.
   */
  edge_station_id: id.nullable().optional(),
  active: z.boolean(),
  product_ids: z.array(text).max(100),
  target_seconds: z.number().int().min(1).max(3600),
});
export const Employee = z.strictObject({
  position: z.string().trim().min(1).max(100).optional(),
  employment_status: z.enum(['working', 'inactive', 'unknown']).optional(),
  deleted: z.literal(true).optional(),
  name: text,
  role: z.enum(['manager', 'cashier', 'cook', 'assembler', 'staff']),
  active: z.boolean(),
  note,
});
export const Shift = z.strictObject({
  name: text,
  employee_id: id,
  opened_at: z.iso.datetime(),
  closed_at: z.iso.datetime().nullable(),
  opening_cash_minor: Amount,
  closing_cash_minor: Amount.nullable(),
  note,
});
export const Schemas = {
  ingredient: Ingredient,
  recipe: Recipe,
  promo: Promo,
  game: Game,
  campaign: Campaign,
  ticket: Ticket,
  review: Review,
  station: Station,
  employee: Employee,
  shift: Shift,
};
export type Kind = keyof typeof Schemas;
export const KindSchema = z.enum([
  'ingredient',
  'recipe',
  'promo',
  'game',
  'campaign',
  'ticket',
  'review',
  'station',
  'employee',
  'shift',
]);
const line = z.strictObject({
  ingredient_id: id,
  quantity: Amount,
  value_minor: Amount,
  expected_revision: revision,
});
const lines = z
  .array(line)
  .min(1)
  .max(100)
  .refine((v) => new Set(v.map((l) => l.ingredient_id)).size === v.length);
const calendarDay = z.iso.date().refine((value) => {
  const date = new Date(`${value}T00:00:00Z`);
  return (
    value >= '2000-01-01' &&
    value <= '2099-12-31' &&
    Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
});
/** Verbatim copy of StockWasteReasonSchema (packages/contracts/src/cutover-enums.ts, cloud074). */
export const STOCK_WASTE_REASONS = [
  'hot_cabinet_expired',
  'meat_expired',
  'defect',
  'prep_expired',
  'damaged',
  'returned_after_cooking',
  'rework',
  'other',
] as const;
/** Verbatim copy of StockSupplierKindSchema (packages/contracts/src/cutover-enums.ts). */
export const STOCK_SUPPLIER_KINDS = ['central_kitchen', 'bakery', 'household', 'supplier'] as const;
export const StockWasteReasonSchema = z.enum(STOCK_WASTE_REASONS);
/**
 * Stock v2 receipt metadata (Ск1): where the goods came from and the date of the supplier's
 * document. The document number stays in the command's `reference`.
 */
export const StockReceiptMetaSchema = z.strictObject({
  supplier_kind: z.enum(STOCK_SUPPLIER_KINDS),
  supplier_name: z.string().trim().min(1).max(120).optional(),
  document_date: calendarDay,
});
export type StockReceiptMeta = z.infer<typeof StockReceiptMetaSchema>;
export const Command = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('save'),
    kind: KindSchema,
    id,
    expected_revision: revision,
    payload: z.unknown(),
  }),
  z.strictObject({
    type: z.literal('publish'),
    kind: z.enum(['promo', 'game', 'station']),
    id,
    expected_revision: revision,
  }),
  z.strictObject({
    type: z.literal('stock'),
    kind: z.enum(['receipt', 'waste', 'count']),
    reference: text,
    lines,
    /**
     * Stock v2 (BACKOFFICE_STOCK_V2_ENABLED, cloud074): the waste reason, required for every
     * waste while the flag is on. Only for waste. Refused with STOCK_V2_DISABLED while off.
     */
    reason_code: StockWasteReasonSchema.optional(),
    /** Stock v2: receipt supplier and document date. Only for receipts; same flag rule. */
    meta: StockReceiptMetaSchema.optional(),
  }),
  z.strictObject({
    type: z.literal('produce'),
    recipe_id: id,
    recipe_revision: revision,
    batches: z.number().int().min(1).max(10000),
    expected_balances: z.record(id, revision),
    reference: text,
  }),
  z.strictObject({
    type: z.literal('consume'),
    order_id: id,
    expected_balances: z.record(id, revision),
  }),
  z.strictObject({ type: z.literal('revoke_device'), id, confirm_name: text }),
  z.strictObject({
    type: z.literal('cancel_order'),
    id,
    expected_version: z.number().int().positive(),
  }),
  z.strictObject({
    type: z.literal('refund'),
    id,
    capture_id: id,
    amount_minor: positive,
    items: z
      .array(z.strictObject({ line_id: id, quantity: z.int().min(1).max(1000) }))
      .min(1)
      .max(200)
      .optional(),
  }),
  /** Record a refund staff already made by hand in Kaspi Pay (BACKOFFICE_MANUAL_REFUNDS_ENABLED). */
  z.strictObject({
    type: z.literal('manual_refund'),
    id,
    capture_id: id,
    amount_minor: positive,
    bank_reference: z
      .string()
      .trim()
      .min(3)
      .max(120)
      .regex(/^[\p{L}\p{N}][\p{L}\p{N} ._:/#№-]*$/u),
    refund_id: id.optional(),
    items: z
      .array(z.strictObject({ line_id: id, quantity: z.int().min(1).max(1000) }))
      .min(1)
      .max(200)
      .optional(),
  }),
  /** Withdraw a refund request created by the old adapter button that nothing ever sent. */
  z.strictObject({ type: z.literal('withdraw_refund'), id, refund_id: id }),
  /**
   * Send the current published station plan to the cashier edge again
   * (BACKOFFICE_STATION_PLAN_DELIVERY_ENABLED): first delivery after the flag is switched on,
   * or a retry after the edge rejected the previous version.
   */
  z.strictObject({ type: z.literal('deliver_station_plan') }),
]);
export const Request = z.strictObject({
  request_id: id,
  reason: z.string().trim().min(3).max(500),
  command: Command,
});
/** Slug identity in the published catalog; an option needs both its group and option slug. */
const catalogSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
export const StopCatalogRef = z
  .strictObject({
    product_id: catalogSlug,
    group_id: catalogSlug.optional(),
    option_id: catalogSlug.optional(),
  })
  .refine((v) => (v.group_id === undefined) === (v.option_id === undefined));
/**
 * Back-office stop/unstop intent for the cashier edge (POST .../stops). The edge applies it only
 * when expected_version still matches its own stop row; an unstop has no duration.
 */
export const StopRequest = z
  .strictObject({
    request_id: id,
    catalog_ref: StopCatalogRef,
    stopped: z.boolean(),
    duration: z.enum(['manual', 'hour', 'shift']).default('manual'),
    reason: z.string().trim().min(3).max(300),
    expected_version: z.number().int().min(0).max(2147483646),
  })
  .refine((v) => v.stopped || v.duration === 'manual');
export type StopRequestInput = z.infer<typeof StopRequest>;
const calendarDate = calendarDay;
export const Query = z
  .strictObject({
    period: z
      .enum(['day', 'today', 'yesterday', 'week', 'month', 'quarter', 'year', 'custom'])
      .default('day'),
    start_date: calendarDate.optional(),
    end_date: calendarDate.optional(),
    shift_id: id.optional(),
  })
  .refine((q) =>
    q.period === 'custom'
      ? q.start_date !== undefined &&
        q.end_date !== undefined &&
        q.start_date <= q.end_date &&
        Date.parse(q.end_date) - Date.parse(q.start_date) <= 365 * 86400000
      : q.start_date === undefined && q.end_date === undefined,
  );
// Use the IANA zone, including Kazakhstan's March 2024 offset transition.
function calendarInstant(local: Date): Date {
  const sample = new Date(local.getTime() + 12 * 3600000);
  const offset = new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Almaty',
    timeZoneName: 'longOffset',
  })
    .formatToParts(sample)
    .find((part) => part.type === 'timeZoneName')!.value;
  const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(offset)!;
  const minutes = (Number(match[2]) * 60 + Number(match[3])) * (match[1] === '+' ? 1 : -1);
  return new Date(local.getTime() - minutes * 60000);
}
function localCalendar(now: Date): Date {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Almaty',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return new Date(Date.UTC(part('year'), part('month') - 1, part('day')));
}
export function periodWindow(query: z.infer<typeof Query>, now: Date) {
  if (query.period === 'custom') {
    return {
      start: calendarInstant(new Date(`${query.start_date}T00:00:00Z`)),
      end: calendarInstant(new Date(Date.parse(`${query.end_date}T00:00:00Z`) + 86400000)),
    };
  }
  const start = periodStart(query.period, now);
  const end = localCalendar(start);
  if (query.period === 'week') end.setUTCDate(end.getUTCDate() + 7);
  else if (query.period === 'month') end.setUTCMonth(end.getUTCMonth() + 1);
  else if (query.period === 'quarter') end.setUTCMonth(end.getUTCMonth() + 3);
  else if (query.period === 'year') end.setUTCFullYear(end.getUTCFullYear() + 1);
  else end.setUTCDate(end.getUTCDate() + 1);
  return { start, end: calendarInstant(end) };
}
export type RecordView = {
  id: string;
  kind: Kind;
  revision: number;
  payload: Record<string, unknown>;
  updated_at: string;
};
export function periodStart(period: string, now: Date): Date {
  const local = localCalendar(now);
  local.setUTCHours(0, 0, 0, 0);
  if (period === 'yesterday') local.setUTCDate(local.getUTCDate() - 1);
  if (period === 'year') {
    local.setUTCMonth(0, 1);
  }
  if (period === 'week') local.setUTCDate(local.getUTCDate() - ((local.getUTCDay() + 6) % 7));
  if (period === 'month') local.setUTCDate(1);
  if (period === 'quarter') {
    local.setUTCDate(1);
    local.setUTCMonth(Math.floor(local.getUTCMonth() / 3) * 3);
  }
  return calendarInstant(local);
}
export function stockEffect(
  kind: 'receipt' | 'waste' | 'count',
  balance: { quantity: string; value_minor: string },
  line: { quantity: string; value_minor: string },
) {
  const q = BigInt(balance.quantity),
    v = BigInt(balance.value_minor),
    amount = BigInt(line.quantity),
    value = BigInt(line.value_minor);
  const delta = kind === 'receipt' ? amount : kind === 'waste' ? -amount : amount - q;
  if (q + delta < 0n) throw new BackofficeError('INSUFFICIENT_STOCK');
  if (kind !== 'count' && amount === 0n) throw new BackofficeError('INVALID_REQUEST');
  let dv: bigint;
  if (delta > 0n) {
    if (kind === 'count' && q > 0n) dv = (v * delta) / q;
    else dv = value;
  } else if (delta < 0n) dv = delta === -q ? -v : (v * delta) / q;
  else dv = 0n;
  if (q + delta > 999999999999999n || v + dv > 999999999999999n)
    throw new BackofficeError('INVALID_REQUEST');
  return {
    quantity_delta: delta.toString(),
    value_delta_minor: dv.toString(),
    quantity: (q + delta).toString(),
    value_minor: (v + dv).toString(),
  };
}
