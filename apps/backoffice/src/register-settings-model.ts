/**
 * «Справочники кассы» (stage 4 «Касса и зал», owner 04.12.2026, as in iiko): pure helpers over
 * GET .../ops/nomenclature?register=settings and the command register_settings_publish
 * (docs/operations/backoffice-register-settings.md, packages/contracts/src/register-settings.ts).
 * The administrator edits the payment types, the removal reasons and the cash in/out types and
 * sends the whole set to the cash desk as one new version; the point server applies or rejects
 * it and the cabinet shows that receipt, never only the cloud version. Shown while GET
 * branches/:id reports capabilities.register_settings; written with register.settings (the
 * manager) while the server answers can_edit.
 *
 * The backoffice bundle has no zod: the rules of the contract are repeated here (names 1-60
 * signs, codes ^[a-z][a-z0-9_]{1,47}$, the six built-in reasons always present, at least one
 * active reason, unique codes, at most 50 reasons and 50 cash types).
 *
 * «Скидки на кассе» (04.12, cloud 094, schema 2): the newest version may carry `payload.discounts`
 * (RegisterDiscountSchema of contracts pos-discounts.ts), the active discounts of the point when
 * the version was made. The cabinet shows them read only (tab «Скидки») and never sends them: the
 * cloud puts them into each new version itself. A server before 094 has no key: no discounts.
 */
import { channelsText, valueText } from './discounts-model.js';
import { tenge } from './ui-fixes.js';

type Data = Record<string, unknown>;
const isObject = (v: unknown): v is Data =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const uuid = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const sortValue = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 999;
const versionValue = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 2147483647;
const isoOrNull = (v: unknown) =>
  v === null || (typeof v === 'string' && Number.isFinite(Date.parse(v)));
function invalid(): never {
  throw new Error('INVALID_RESPONSE');
}

// ---------------------------------------------------------------------------- section ----

export const REGISTER_SECTION = [
  'register',
  'Справочники кассы',
  'Типы оплат, причины удаления, внесения и изъятия для кассы, как в iiko',
] as const;
/** The server answers ?register=settings and takes register_settings_publish. */
export const registerSettingsAvailable = (
  data: { capabilities?: unknown; features?: unknown } | null | undefined,
) =>
  Boolean(
    (isObject(data?.capabilities) && data.capabilities['register_settings'] === true) ||
    (isObject(data?.features) && data.features['register_settings'] === true),
  );
/** The query of GET .../ops/nomenclature (no other key). */
export const registerSettingsQuery = () => ({ register: 'settings' });
/** The right of register_settings_publish (packages/backoffice-core roles, the manager). */
export const REGISTER_SETTINGS_PERMISSION = 'register.settings';
export const REGISTER_SETTINGS_REASON = 'Касса: справочники кассы, новая версия для кассы';

// ------------------------------------------------------------------------------ words ----

/**
 * The payment methods of contracts section 00, in the cashier's usual order: the eight of 092 and
 * Wolt (cloud 096; a server before 096 lists the eight without it).
 */
export const PAYMENT_CODES = [
  'cash',
  'kaspi_terminal',
  'kaspi_manual',
  'chocofood',
  'aggregator_yandex_eda',
  'aggregator_glovo',
  'aggregator_wolt',
  'staff_meal',
  'marketing',
] as const;
/** The method a server before cloud 096 does not list. */
export const WOLT_PAYMENT_CODE = 'aggregator_wolt';
export type PaymentCode = (typeof PAYMENT_CODES)[number];
export const PAYMENT_LABELS: Record<PaymentCode, string> = {
  cash: 'Наличные',
  kaspi_terminal: 'Kaspi терминал',
  kaspi_manual: 'Kaspi вручную',
  chocofood: 'ChocoFood',
  aggregator_yandex_eda: 'Яндекс Еда',
  aggregator_glovo: 'Glovo',
  aggregator_wolt: 'Wolt',
  staff_meal: 'Питание персонала',
  marketing: 'Маркетинг',
};
export const FISCAL_POLICIES = ['manual_webkassa', 'not_required'] as const;
export type FiscalPolicy = (typeof FISCAL_POLICIES)[number];
export const FISCAL_LABELS: Record<FiscalPolicy, string> = {
  manual_webkassa: 'Нужен',
  not_required: 'Не нужен',
};
/** The six built-in reasons (PosRefundReasonSchema): renamed or hidden, never removed. */
export const BUILTIN_REASONS = [
  'guest_changed_mind',
  'wrong_order',
  'quality',
  'aggregator_cancelled',
  'cashier_error',
  'other',
] as const;
export const BUILTIN_REASON_LABELS: Record<(typeof BUILTIN_REASONS)[number], string> = {
  guest_changed_mind: 'Гость передумал',
  wrong_order: 'Неверный заказ',
  quality: 'Качество блюда',
  aggregator_cancelled: 'Агрегатор отменил',
  cashier_error: 'Ошибка кассира',
  other: 'Другое',
};
export const isBuiltinReason = (code: string) => BUILTIN_REASONS.some((c) => c === code);
export const DIRECTION_LABELS: Record<'in' | 'out', string> = {
  in: 'Внесение',
  out: 'Изъятие',
};
export const NAME_MAX = 60;
export const ACCOUNT_MAX = 100;
export const LIST_MAX = 50;
export const CODE_RE = /^[a-z][a-z0-9_]{1,47}$/;
/** «Со списанием» in the words of iiko (store act account 5.07). */
export const WRITEOFF_HINT =
  'Со списанием - как в iiko: если гость отказался от блюда, которое кухня уже начала готовить, продукты списываются со склада на счёт «Удаление блюд со списанием» (ночной акт списания). Без списания - продукты со склада не списываются. Отмена заказа до начала готовки не списывается никогда.';
export const PAYMENTS_HINT =
  'Выключенный тип оплаты кассир не увидит. «Название на кассе» - надпись на кнопке оплаты. Фискальный чек: «Нужен» - кассир оформляет чек в Webkassa, «Не нужен» - оплата проходит без чека.';
export const CASH_HINT =
  'Тип кассир выбирает, когда вносит деньги в кассу или забирает их. Статья ДДС нужна для отчёта о движении денег, её можно не заполнять. Скрытый тип на кассе не показывается.';

// ------------------------------------------------------------------------------- view ----

export type PaymentType = {
  code: PaymentCode;
  name: string;
  enabled: boolean;
  fiscal_policy: FiscalPolicy;
  sort: number;
};
export type RemovalReason = {
  code: string;
  name: string;
  writeoff: boolean;
  active: boolean;
  sort: number;
};
export type CashType = {
  code: string;
  name: string;
  direction: 'in' | 'out';
  account: string | null;
  active: boolean;
  sort: number;
};
export type RegisterPayload = {
  payment_types: PaymentType[];
  removal_reasons: RemovalReason[];
  cash_types: CashType[];
};
export const DELIVERY_STATES = ['none', 'published', 'delivered', 'applied', 'rejected'] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];
export type Delivery = {
  state: DeliveryState;
  reason: string | null;
  delivered_at: string | null;
  recorded_at: string | null;
  applied_version: number | null;
};
/** One discount of a version (RegisterDiscountSchema); only what the cabinet shows. */
export type RegisterDiscount = {
  id: string;
  revision: number;
  name: string;
  receipt_name: string | null;
  kind: 'percent' | 'amount' | 'open_amount';
  percent_bp: number | null;
  value_minor: string | null;
  min_order_minor: string | null;
  scope: { categories: string[]; products: string[] };
  channels: string[];
  requires_manager_pin: boolean;
  combinable: boolean;
};
export type RegisterSettingsView = {
  /** The last published version, null while only the starter set exists. */
  version: number | null;
  settings_id: string | null;
  published_at: string | null;
  /** No version yet: the payload is the starter set (as in iiko). */
  starter: boolean;
  payload: RegisterPayload;
  /** payload.discounts of the newest version; [] for the starter set or a server before 094. */
  discounts: RegisterDiscount[];
  delivery: Delivery;
  /** BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED on the server; absent from older servers. */
  delivery_enabled?: boolean;
  can_edit: boolean;
};

const text = (v: unknown): v is string => typeof v === 'string' && v.length <= 200;
function payment(v: unknown): PaymentType {
  if (
    !isObject(v) ||
    !PAYMENT_CODES.some((c) => c === v.code) ||
    !text(v.name) ||
    typeof v.enabled !== 'boolean' ||
    !FISCAL_POLICIES.some((f) => f === v.fiscal_policy) ||
    !sortValue(v.sort)
  )
    invalid();
  return {
    code: v.code as PaymentCode,
    name: v.name,
    enabled: v.enabled,
    fiscal_policy: v.fiscal_policy as FiscalPolicy,
    sort: v.sort,
  };
}
function reason(v: unknown): RemovalReason {
  if (
    !isObject(v) ||
    typeof v.code !== 'string' ||
    !CODE_RE.test(v.code) ||
    !text(v.name) ||
    typeof v.writeoff !== 'boolean' ||
    typeof v.active !== 'boolean' ||
    !sortValue(v.sort)
  )
    invalid();
  return { code: v.code, name: v.name, writeoff: v.writeoff, active: v.active, sort: v.sort };
}
function cashType(v: unknown): CashType {
  if (
    !isObject(v) ||
    typeof v.code !== 'string' ||
    !CODE_RE.test(v.code) ||
    !text(v.name) ||
    (v.direction !== 'in' && v.direction !== 'out') ||
    !(v.account === null || text(v.account)) ||
    typeof v.active !== 'boolean' ||
    !sortValue(v.sort)
  )
    invalid();
  return {
    code: v.code,
    name: v.name,
    direction: v.direction,
    account: v.account as string | null,
    active: v.active,
    sort: v.sort,
  };
}
const unique = (codes: string[]) => new Set(codes).size === codes.length;
const DISCOUNT_KINDS = ['percent', 'amount', 'open_amount'] as const;
const tiyn = (v: unknown) => typeof v === 'string' && /^[1-9][0-9]{0,14}00$/.test(v);
const strings = (v: unknown, max: number): v is string[] =>
  Array.isArray(v) && v.length <= max && v.every((x) => typeof x === 'string' && x.length <= 80);
function registerDiscount(v: unknown): RegisterDiscount {
  if (
    !isObject(v) ||
    !uuid(v.id) ||
    !versionValue(v.revision) ||
    typeof v.name !== 'string' ||
    !v.name.trim() ||
    v.name.length > 80 ||
    !(
      v.receipt_name === null ||
      (typeof v.receipt_name === 'string' && v.receipt_name.length <= 40)
    ) ||
    !DISCOUNT_KINDS.some((k) => k === v.kind) ||
    !(
      v.percent_bp === null ||
      (typeof v.percent_bp === 'number' &&
        Number.isInteger(v.percent_bp) &&
        v.percent_bp >= 1 &&
        v.percent_bp <= 10000)
    ) ||
    !(v.value_minor === null || tiyn(v.value_minor)) ||
    !(v.min_order_minor === null || tiyn(v.min_order_minor)) ||
    (v.kind === 'percent') !== (v.percent_bp !== null) ||
    (v.kind === 'amount') !== (v.value_minor !== null) ||
    !isObject(v.scope) ||
    !strings(v.scope.categories, 30) ||
    !strings(v.scope.products, 100) ||
    !strings(v.channels, 3) ||
    !v.channels.length ||
    typeof v.requires_manager_pin !== 'boolean' ||
    typeof v.combinable !== 'boolean'
  )
    invalid();
  return {
    id: v.id,
    revision: v.revision,
    name: v.name,
    receipt_name: v.receipt_name as string | null,
    kind: v.kind as RegisterDiscount['kind'],
    percent_bp: v.percent_bp as number | null,
    value_minor: v.value_minor as string | null,
    min_order_minor: v.min_order_minor as string | null,
    scope: { categories: [...v.scope.categories], products: [...v.scope.products] },
    channels: [...v.channels],
    requires_manager_pin: v.requires_manager_pin,
    combinable: v.combinable,
  };
}
/**
 * ?register=settings, checked (every payment method once each, unique codes; a server before cloud
 * 096 lists the eight without Wolt).
 */
export function registerSettingsView(value: unknown, branch: string): RegisterSettingsView {
  if (!isObject(value)) invalid();
  // Schema 2 (cloud 094) adds the discounts of the version, schema 3 (cloud 096) Wolt, schema 4
  // (cloud 102) the receipt texts of «Настройки точки» (not edited here).
  if ('schema_version' in value && ![null, 1, 2, 3, 4].includes(value.schema_version as number))
    invalid();
  if ('branch_id' in value && value.branch_id !== branch) invalid();
  const p = value.payload,
    d = value.delivery;
  if (
    !(value.version === null || versionValue(value.version)) ||
    !(value.settings_id === null || uuid(value.settings_id)) ||
    !isoOrNull(value.published_at) ||
    typeof value.starter !== 'boolean' ||
    typeof value.can_edit !== 'boolean' ||
    !isObject(p) ||
    !Array.isArray(p.payment_types) ||
    !Array.isArray(p.removal_reasons) ||
    !Array.isArray(p.cash_types) ||
    !(p.discounts === undefined || (Array.isArray(p.discounts) && p.discounts.length <= 50)) ||
    !isObject(d) ||
    !DELIVERY_STATES.some((s) => s === d.state) ||
    !(d.reason === null || d.reason === undefined || typeof d.reason === 'string') ||
    !isoOrNull(d.delivered_at ?? null) ||
    !isoOrNull(d.recorded_at ?? null) ||
    !(
      d.applied_version === null ||
      d.applied_version === undefined ||
      versionValue(d.applied_version)
    )
  )
    invalid();
  // A version is either published (number and id) or the starter set (neither).
  if ((value.version === null) !== (value.settings_id === null)) invalid();
  const payload: RegisterPayload = {
    payment_types: (p.payment_types as unknown[]).map(payment),
    removal_reasons: (p.removal_reasons as unknown[]).map(reason),
    cash_types: (p.cash_types as unknown[]).map(cashType),
  };
  if (
    payload.payment_types.length !==
      PAYMENT_CODES.length -
        (payload.payment_types.some((x) => x.code === WOLT_PAYMENT_CODE) ? 0 : 1) ||
    !unique(payload.payment_types.map((x) => x.code)) ||
    !unique(payload.removal_reasons.map((x) => x.code)) ||
    !unique(payload.cash_types.map((x) => x.code))
  )
    invalid();
  const discounts = ((p.discounts as unknown[] | undefined) ?? []).map(registerDiscount);
  if (!unique(discounts.map((x) => x.id))) invalid();
  return {
    version: value.version as number | null,
    settings_id: value.settings_id as string | null,
    published_at: value.published_at as string | null,
    starter: value.starter,
    payload,
    // The starter set never reached a cash desk: no discounts there.
    discounts: value.version === null ? [] : discounts,
    delivery: {
      state: d.state as DeliveryState,
      reason: (d.reason as string | null | undefined) ?? null,
      delivered_at: (d.delivered_at as string | null | undefined) ?? null,
      recorded_at: (d.recorded_at as string | null | undefined) ?? null,
      applied_version: (d.applied_version as number | null | undefined) ?? null,
    },
    can_edit: value.can_edit,
    ...(typeof value.delivery_enabled === 'boolean'
      ? { delivery_enabled: value.delivery_enabled }
      : {}),
  };
}

// ------------------------------------------------------------------------------ draft ----

export type DraftReason = RemovalReason & {
  /** Stable key of the row in the editor (the code, or a local key for a new row). */
  key: string;
  /** Added in this editor: the code comes from the name when the set is sent. */
  generated: boolean;
};
export type DraftCash = Omit<CashType, 'account'> & {
  key: string;
  generated: boolean;
  /** '' is «no article» (null in the version). */
  account: string;
};
export type RegisterDraft = {
  payment_types: PaymentType[];
  removal_reasons: DraftReason[];
  cash_types: DraftCash[];
};
const bySort = <T extends { sort: number }>(list: readonly T[]) =>
  list
    .map((x, i) => [x, i] as const)
    .sort((a, b) => a[0].sort - b[0].sort || a[1] - b[1])
    .map(([x]) => x);
/** The editor's copy of the version (or of the starter set), each list in its order. */
export function registerDraft(v: RegisterSettingsView): RegisterDraft {
  return {
    payment_types: bySort(v.payload.payment_types).map((x) => ({ ...x })),
    removal_reasons: bySort(v.payload.removal_reasons).map((x) => ({
      ...x,
      key: x.code,
      generated: false,
    })),
    cash_types: bySort(v.payload.cash_types).map((x) => ({
      ...x,
      account: x.account ?? '',
      key: x.code,
      generated: false,
    })),
  };
}
let localKey = 0;
const newKey = () => `new-${Date.now().toString(36)}-${++localKey}`;
/** A new own reason at the end: shown on the cash desk, without writeoff. */
export function addReason(draft: RegisterDraft): DraftReason | null {
  if (draft.removal_reasons.length >= LIST_MAX) return null;
  const row: DraftReason = {
    key: newKey(),
    code: '',
    generated: true,
    name: '',
    writeoff: false,
    active: true,
    sort: 0,
  };
  draft.removal_reasons.push(row);
  return row;
}
/** A new cash type at the end (изъятие by default: most of them are). */
export function addCashType(
  draft: RegisterDraft,
  direction: 'in' | 'out' = 'out',
): DraftCash | null {
  if (draft.cash_types.length >= LIST_MAX) return null;
  const row: DraftCash = {
    key: newKey(),
    code: '',
    generated: true,
    name: '',
    direction,
    account: '',
    active: true,
    sort: 0,
  };
  draft.cash_types.push(row);
  return row;
}
/** Moves row `index` of a list one place up (-1) or down (+1); false at the edge. */
export function moveRow<T>(list: T[], index: number, step: -1 | 1): boolean {
  const to = index + step;
  if (index < 0 || index >= list.length || to < 0 || to >= list.length) return false;
  const [row] = list.splice(index, 1);
  list.splice(to, 0, row as T);
  return true;
}
/** Codes that reached a cash desk: those of the published version (none for the starter set). */
export function publishedCodes(v: RegisterSettingsView) {
  if (v.starter || v.version === null)
    return { reasons: new Set<string>(), cash: new Set<string>() };
  return {
    reasons: new Set(v.payload.removal_reasons.map((r) => r.code)),
    cash: new Set(v.payload.cash_types.map((c) => c.code)),
  };
}
/**
 * A row may be removed only while no cash desk has it: a built-in reason never (it is hidden
 * instead), an own reason or cash type until a version with it was sent (then it is hidden: the
 * history of the cash desk keeps its code).
 */
export function canRemoveReason(v: RegisterSettingsView, row: DraftReason) {
  return !isBuiltinReason(row.code) && (row.generated || !publishedCodes(v).reasons.has(row.code));
}
export function canRemoveCash(v: RegisterSettingsView, row: DraftCash) {
  return row.generated || !publishedCodes(v).cash.has(row.code);
}

// ------------------------------------------------------------------------------ codes ----

const TRANSLIT: Record<string, string> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'kh',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'shch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
  // Kazakh letters.
  ә: 'a',
  ғ: 'g',
  қ: 'q',
  ң: 'n',
  ө: 'o',
  ұ: 'u',
  ү: 'u',
  һ: 'h',
  і: 'i',
};
/** «Пролил гость» -> «prolil_gost»: Latin letters, digits and «_». */
export function transliterate(name: string): string {
  return [...name.trim().toLowerCase()]
    .map((ch) => TRANSLIT[ch] ?? ch)
    .join('')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}
/**
 * The code of a new row: the name in Latin letters (^[a-z][a-z0-9_]{1,47}$), `prefix` in front
 * when it would not start with a letter or is too short, «_2», «_3»… while it is taken.
 */
export function codeFromName(name: string, taken: ReadonlySet<string>, prefix: string): string {
  let base = transliterate(name);
  if (!/^[a-z]/.test(base) || base.length < 2) base = base ? `${prefix}_${base}` : prefix;
  const cut = (s: string, n: number) => s.slice(0, n).replace(/_+$/, '');
  base = cut(base, 48);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    const code = cut(base, 48 - suffix.length) + suffix;
    if (!taken.has(code)) return code;
  }
}
/** The draft with the codes of new rows made from their names, in list order. */
export function withCodes(draft: RegisterDraft): RegisterDraft {
  const reasons = new Set(draft.removal_reasons.filter((r) => !r.generated).map((r) => r.code));
  const cash = new Set(draft.cash_types.filter((c) => !c.generated).map((c) => c.code));
  return {
    payment_types: draft.payment_types,
    removal_reasons: draft.removal_reasons.map((r) => {
      if (!r.generated) return r;
      const code = codeFromName(r.name, reasons, 'reason');
      reasons.add(code);
      return { ...r, code };
    }),
    cash_types: draft.cash_types.map((c) => {
      if (!c.generated) return c;
      const code = codeFromName(c.name, cash, 'cash');
      cash.add(code);
      return { ...c, code };
    }),
  };
}

// --------------------------------------------------------------------- payload and diff ----

/** The set as register_settings_publish takes it: names trimmed, order as sort 0, 1, 2… */
export function draftPayload(draft: RegisterDraft): RegisterPayload {
  const d = withCodes(draft);
  return {
    payment_types: d.payment_types.map((p, sort) => ({
      code: p.code,
      name: p.name.trim(),
      enabled: p.enabled,
      fiscal_policy: p.fiscal_policy,
      sort,
    })),
    removal_reasons: d.removal_reasons.map((r, sort) => ({
      code: r.code,
      name: r.name.trim(),
      writeoff: r.writeoff,
      active: r.active,
      sort,
    })),
    cash_types: d.cash_types.map((c, sort) => ({
      code: c.code,
      name: c.name.trim(),
      direction: c.direction,
      account: c.account.trim() || null,
      active: c.active,
      sort,
    })),
  };
}
/** register_settings_publish with the whole set. */
export function publishCommand(draft: RegisterDraft) {
  return { type: 'register_settings_publish', ...draftPayload(draft) };
}
/** One list compared by its order and fields, the sort numbers themselves aside. */
function same<T extends { sort: number }>(a: readonly T[], b: readonly T[]) {
  const plain = (list: readonly T[]) =>
    JSON.stringify(
      bySort(list).map((x) =>
        Object.entries(x)
          .filter(([k]) => k !== 'sort')
          .sort(([k1], [k2]) => k1.localeCompare(k2)),
      ),
    );
  return plain(a) === plain(b);
}
export type Block = 'payments' | 'reasons' | 'cash';
export const BLOCK_LABELS: Record<Block, string> = {
  payments: 'Типы оплат',
  reasons: 'Причины удаления',
  cash: 'Внесения и изъятия',
};
/** The blocks whose draft differs from the version (or the starter set) of the server. */
export function changedBlocks(v: RegisterSettingsView, draft: RegisterDraft): Block[] {
  const next = draftPayload(draft);
  const old: RegisterPayload = {
    ...v.payload,
    cash_types: v.payload.cash_types.map((c) => ({ ...c, account: c.account?.trim() || null })),
  };
  const out: Block[] = [];
  if (!same(old.payment_types, next.payment_types)) out.push('payments');
  if (!same(old.removal_reasons, next.removal_reasons)) out.push('reasons');
  if (!same(old.cash_types, next.cash_types)) out.push('cash');
  return out;
}
export const registerDirty = (v: RegisterSettingsView, draft: RegisterDraft) =>
  changedBlocks(v, draft).length > 0;
/**
 * Whether «Сохранить и отправить на кассу» does something: a change, or the starter set that no
 * cash desk has yet (sent as it is).
 */
export const canPublish = (v: RegisterSettingsView, draft: RegisterDraft) =>
  v.can_edit && (v.starter || registerDirty(v, draft)) && registerProblems(draft).length === 0;

// ------------------------------------------------------------------------- validation ----

export type Problem = { block: Block; text: string };
const nameProblem = (name: string, what: string) => {
  const t = name.trim();
  if (!t) return `${what}: впишите название.`;
  if (t.length > NAME_MAX) return `${what}: название длиннее ${NAME_MAX} знаков, сократите его.`;
  return null;
};
/** What stops the set from going to the cash desk, in words (empty: nothing). */
export function registerProblems(draft: RegisterDraft): Problem[] {
  const out: Problem[] = [];
  const d = withCodes(draft);
  for (const p of d.payment_types) {
    const t = nameProblem(p.name, `Тип оплаты «${PAYMENT_LABELS[p.code]}»`);
    if (t) out.push({ block: 'payments', text: t });
  }
  d.removal_reasons.forEach((r, i) => {
    const t = nameProblem(r.name, `Причина удаления № ${i + 1}`);
    if (t) out.push({ block: 'reasons', text: t });
  });
  for (const code of BUILTIN_REASONS)
    if (!d.removal_reasons.some((r) => r.code === code))
      out.push({
        block: 'reasons',
        text: `Причина «${BUILTIN_REASON_LABELS[code]}» встроенная: её можно скрыть, но не удалить. Обновите страницу.`,
      });
  if (!d.removal_reasons.some((r) => r.active))
    out.push({
      block: 'reasons',
      text: 'Оставьте на кассе хотя бы одну причину удаления: иначе кассир не сможет оформить возврат.',
    });
  if (d.removal_reasons.length > LIST_MAX)
    out.push({ block: 'reasons', text: `Причин удаления не может быть больше ${LIST_MAX}.` });
  d.cash_types.forEach((c, i) => {
    const t = nameProblem(c.name, `Тип внесения или изъятия № ${i + 1}`);
    if (t) out.push({ block: 'cash', text: t });
    if (c.account.trim().length > ACCOUNT_MAX)
      out.push({
        block: 'cash',
        text: `Тип внесения или изъятия № ${i + 1}: статья ДДС длиннее ${ACCOUNT_MAX} знаков.`,
      });
  });
  if (d.cash_types.length > LIST_MAX)
    out.push({ block: 'cash', text: `Типов внесений и изъятий не может быть больше ${LIST_MAX}.` });
  // Codes: unique in each list and as the contract has them (a damaged answer of the server).
  const codes = (list: { code: string }[], block: Block, what: string) => {
    const seen = new Set<string>();
    for (const x of list) {
      if (!CODE_RE.test(x.code) || seen.has(x.code)) {
        out.push({ block, text: `${what}: два элемента совпадают. Обновите страницу.` });
        return;
      }
      seen.add(x.code);
    }
  };
  codes(d.removal_reasons, 'reasons', 'Причины удаления');
  codes(d.cash_types, 'cash', 'Внесения и изъятия');
  // The cashier tells rows by their names: two with the same name are a mistake.
  const names = (list: { name: string }[], block: Block, what: string) => {
    const seen = new Set<string>();
    for (const x of list) {
      const n = x.name.trim().toLocaleLowerCase('ru');
      if (!n) continue;
      if (seen.has(n)) {
        out.push({
          block,
          text: `${what}: два раза «${x.name.trim()}». Переименуйте одну из строк.`,
        });
        return;
      }
      seen.add(n);
    }
  };
  names(d.payment_types, 'payments', 'Типы оплат');
  names(d.removal_reasons, 'reasons', 'Причины удаления');
  names(d.cash_types, 'cash', 'Внесения и изъятия');
  return out;
}
/** A warning that does not stop the send: no payment left on (the point rejects it in sale mode). */
export function registerWarnings(draft: RegisterDraft): string[] {
  return draft.payment_types.some((p) => p.enabled)
    ? []
    : [
        'Не включён ни один тип оплаты. Если на кассе включены продажи, точка не примет такую версию и оставит прежние настройки.',
      ];
}

// --------------------------------------------------------------------- delivery status ----

const REJECT_REASONS: Record<string, string> = {
  NO_ENABLED_PAYMENT:
    'на кассе включены продажи, а в версии не осталось ни одной включённой оплаты',
  VERSION_NOT_NEWER: 'на кассе уже действует такая же или более новая версия',
  SCHEMA_UNSUPPORTED: 'сервер точки нужно обновить',
  INVALID_SETTINGS: 'сервер точки не принял набор: проверьте названия и отправьте ещё раз',
};
/** The reason of a rejected version in plain words; an unknown one from a newer point as is. */
export function rejectReasonText(reason: string | null): string {
  if (!reason) return 'причина не указана';
  return REJECT_REASONS[reason] ?? `причина ${reason}, сообщите владельцу`;
}
/** «14:05», or «03.12 14:05» on another Almaty day than `now`. */
export function almatyClock(value: string, now = new Date()): string {
  const parts = (d: Date) =>
    Object.fromEntries(
      new Intl.DateTimeFormat('ru-RU', {
        timeZone: 'Asia/Almaty',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(d)
        .map((p) => [p.type, p.value]),
    );
  const at = parts(new Date(value)),
    today = parts(now);
  const clock = `${at['hour']}:${at['minute']}`;
  return at['day'] === today['day'] &&
    at['month'] === today['month'] &&
    at['year'] === today['year']
    ? clock
    : `${at['day']}.${at['month']} ${clock}`;
}
export type RegisterStatus = {
  tone: 'off' | 'wait' | 'good' | 'bad';
  title: string;
  detail: string;
};
/**
 * The line over the editor: what the cash desk has, from the receipt of the point server, never
 * only the cloud version.
 */
export function registerStatus(v: RegisterSettingsView, now = new Date()): RegisterStatus {
  if (v.starter || v.version === null)
    return {
      tone: 'off',
      title: 'Ещё не отправлялось на кассу: ниже стартовый набор, как в iiko.',
      detail:
        'Касса пока работает со своими встроенными оплатами и причинами. Проверьте набор и нажмите «Сохранить и отправить на кассу».',
    };
  const n = v.version,
    d = v.delivery;
  const onDesk =
    d.applied_version !== null && d.applied_version !== n
      ? ` На кассе сейчас действует версия ${d.applied_version}.`
      : '';
  // The server answers 'published' for a version the point has not pulled yet, also while the
  // delivery flag is off: then nothing will pull it until the flag is on.
  const state = d.state === 'published' && v.delivery_enabled === false ? 'none' : d.state;
  switch (state) {
    case 'published':
      return {
        tone: 'wait',
        title: `Версия ${n}: отправлена - ждём сервер точки`,
        detail: `Сервер точки заберёт версию, когда будет на связи с облаком.${onDesk}`,
      };
    case 'delivered':
      return {
        tone: 'wait',
        title: `Версия ${n}: получена точкой${d.delivered_at ? ` в ${almatyClock(d.delivered_at, now)}` : ''}`,
        detail: `Ждём, когда касса применит её.${onDesk}`,
      };
    case 'applied':
      return {
        tone: 'good',
        title: `Версия ${n}: применена на кассе${d.recorded_at ? ` в ${almatyClock(d.recorded_at, now)}` : ''}`,
        detail: 'Кассир видит эти оплаты, причины удаления, внесения и изъятия.',
      };
    case 'rejected':
      return {
        tone: 'bad',
        title: `Версия ${n}: точка отклонила: ${rejectReasonText(d.reason)}`,
        detail:
          d.applied_version !== null
            ? `На кассе осталась версия ${d.applied_version}. Исправьте набор и отправьте снова.`
            : 'На кассе остались прежние настройки. Исправьте набор и отправьте снова.',
      };
    default:
      return {
        tone: 'wait',
        title: `Версия ${n}: сохранена, на кассу ещё не отправлялась`,
        detail: `Доставка на кассу пока не включена на сервере: касса работает на прежних настройках.${onDesk}`,
      };
  }
}

// ---------------------------------------------------------------------------- discounts ----

/** The read-only tab «Скидки» (not a block of the editor: the cabinet never sends discounts). */
export const DISCOUNTS_TAB = 'Скидки';
export const DISCOUNTS_TAB_HINT =
  'Скидки этой версии справочников. Их меняют в разделе «Скидки»: включённая скидка сама попадает в новую версию.';
export const DISCOUNTS_TAB_HEAD = [
  'Скидка',
  'Название в чеке',
  'Размер',
  'На что',
  'Каналы',
  'PIN',
  'С другими скидками',
] as const;
/** «Категорий: 2, позиций: 1» or «Всё меню». */
export function discountScopeText(scope: RegisterDiscount['scope']): string {
  const parts = [];
  if (scope.categories.length) parts.push(`категорий: ${scope.categories.length}`);
  if (scope.products.length) parts.push(`позиций: ${scope.products.length}`);
  if (!parts.length) return 'Всё меню';
  const text = parts.join(', ');
  return text[0]!.toUpperCase() + text.slice(1);
}
/** One line of the tab per discount of the version, by name; cells in DISCOUNTS_TAB_HEAD order. */
export function registerDiscountRows(v: RegisterSettingsView): { id: string; cells: string[] }[] {
  return [...v.discounts]
    .sort((a, b) => a.name.localeCompare(b.name, 'ru') || a.id.localeCompare(b.id))
    .map((d) => ({
      id: d.id,
      cells: [
        d.name,
        d.receipt_name ?? 'Как название',
        valueText(d) + (d.min_order_minor ? `, заказ от ${tenge(d.min_order_minor)}` : ''),
        discountScopeText(d.scope),
        channelsText(d.channels),
        d.requires_manager_pin ? 'Нужен' : 'Не нужен',
        d.combinable ? 'Можно' : 'Нельзя',
      ],
    }));
}
/** The empty tab: the starter set, or a version without discounts. */
export function discountsTabEmpty(v: RegisterSettingsView): string {
  return v.version === null
    ? 'Справочники ещё не отправлялись на кассу: включённые скидки попадут в первую версию.'
    : `В версии ${v.version} скидок нет.`;
}

// ---------------------------------------------------------------------- command answer ----

export type PublishResult = { version: number; settings_id: string; changed: boolean };
/** The answer of register_settings_publish (inside `result` of the command envelope). */
export function publishResult(value: unknown): PublishResult | null {
  const v = isObject(value) && isObject(value.result) ? value.result : value;
  if (
    !isObject(v) ||
    !versionValue(v.version) ||
    !uuid(v.settings_id) ||
    typeof v.changed !== 'boolean'
  )
    return null;
  return { version: v.version, settings_id: v.settings_id, changed: v.changed };
}
export function publishResultText(r: PublishResult | null): string {
  if (!r) return 'Справочники сохранены и отправлены на кассу.';
  return r.changed
    ? `Версия ${r.version} сохранена и отправлена на кассу. Сервер точки заберёт её, когда будет на связи.`
    : `Такой набор уже отправлен на кассу (версия ${r.version}): новая версия не нужна.`;
}
/**
 * The refusal of register_settings_publish in words, or null for the common text of the cabinet.
 */
export function registerErrorText(e: { code: string; reason?: string | undefined }): string | null {
  switch (e.reason) {
    case 'REGISTER_SETTINGS_INVALID':
      return 'Справочники не прошли проверку на сервере: проверьте названия и повторите.';
    case 'REGISTER_REASON_BUILTIN_MISSING':
      return 'Встроенные причины удаления можно скрыть, но не удалить. Обновите страницу и повторите.';
    case 'REGISTER_NO_ACTIVE_REASON':
      return 'Оставьте на кассе хотя бы одну причину удаления: иначе кассир не сможет оформить возврат.';
  }
  if (e.code === 'FORBIDDEN') return 'Справочники кассы меняет управляющий точки.';
  if (e.code === 'NOT_READY')
    return 'Справочники кассы пока не включены на сервере. Обновите страницу позже.';
  if (e.code === 'CONFLICT' && !e.reason)
    return 'Справочники кассы только что изменили в другом окне. Загрузите их заново и повторите.';
  return null;
}
