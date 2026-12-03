/**
 * «Склад» of the cabinet (owner 02-03.12.2026, stage 3 «Склад как в iiko»): pure helpers over
 * GET .../ops/nomenclature?store=stores|balances|documents|document and the commands
 * store_document_save / store_document_state (docs/operations/backoffice-store-documents.md,
 * packages/backoffice-core/src/store-documents.ts). Shown inside «Номенклатура» while GET
 * branches/:id reports store_documents; edited with store_documents_edit and store_docs.write,
 * a date before today also with store_docs.write_past. Quantities are exact decimal strings in
 * the main unit (9 places, a balance may be negative), money whole tiyn in strings.
 */
import { decimalInput, dmy, quantityText, tengeInput, tengeText } from './nomenclature-model.js';
import { tenge } from './ui-fixes.js';

type Data = Record<string, unknown>;
const isObject = (v: unknown): v is Data =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const minor = (v: unknown): v is string => typeof v === 'string' && /^-?\d{1,18}$/.test(v);
const minorOrNull = (v: unknown) => v === null || minor(v);
/** A quantity of the server: «1.5», «-0.25» (a balance below zero is allowed, as in iiko). */
const signed = (v: unknown): v is string =>
  typeof v === 'string' && /^-?\d{1,12}(\.\d{1,9})?$/.test(v);
const signedOrNull = (v: unknown) => v === null || signed(v);
const text = (v: unknown) => typeof v === 'string';
const textOrNull = (v: unknown) => v === null || typeof v === 'string';
const uuid = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const day = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
/** 'YYYY-MM-DDTHH:mm', Almaty local time (the server's date_at and `at`). */
const moment = (v: unknown): v is string =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v);
function invalid(): never {
  throw new Error('INVALID_RESPONSE');
}

// ----------------------------------------------------------------------- words of iiko ----

export const STORE_DOCUMENT_TYPES = [
  'incoming_invoice',
  'outgoing_invoice',
  'writeoff',
  'internal_transfer',
  'processing',
  'inventory',
  'sales',
] as const;
export type StoreDocumentType = (typeof STORE_DOCUMENT_TYPES)[number];
export const DOCUMENT_TYPE_LABELS: Record<StoreDocumentType, string> = {
  incoming_invoice: 'Приходная накладная',
  outgoing_invoice: 'Расходная накладная',
  writeoff: 'Акт списания',
  internal_transfer: 'Внутреннее перемещение',
  processing: 'Акт переработки',
  inventory: 'Инвентаризация',
  sales: 'Акт реализации',
};
/** Typed in the back office; the act of realization is written only by the nightly run. */
export const MANUAL_TYPES: readonly StoreDocumentType[] = STORE_DOCUMENT_TYPES.filter(
  (t) => t !== 'sales',
);
export const WRITEOFF_ACCOUNTS = [
  'staff_meal',
  'representation',
  'dish_removal',
  'spoilage',
  'defect',
  'dish_development',
  'marketing',
  'other',
] as const;
export type WriteoffAccount = (typeof WRITEOFF_ACCOUNTS)[number];
export const ACCOUNT_LABELS: Record<WriteoffAccount, string> = {
  staff_meal: '6.06 Питание персонала',
  representation: '6.03 Представительские расходы',
  dish_removal: '5.07 Удаление блюд со списанием',
  spoilage: 'Истек срок хранения (порча)',
  defect: 'Брак',
  dish_development: 'Проработка блюд',
  marketing: 'Маркетинг',
  other: 'Прочее',
};
export const DOCUMENT_STATES = ['new', 'processed', 'deleted'] as const;
export type DocumentState = (typeof DOCUMENT_STATES)[number];
export const STATE_LABELS: Record<DocumentState, string> = {
  new: 'Не проведён',
  processed: 'Проведён',
  deleted: 'Удалён',
};
export type Direction = 'in' | 'out';
export const DIRECTION_LABELS: Record<Direction, string> = {
  out: 'Расход (исходный товар)',
  in: 'Приход (получено)',
};
/** Who stands on the other side of an invoice. */
export const COUNTERAGENT_LABELS: Partial<Record<StoreDocumentType, string>> = {
  incoming_invoice: 'Поставщик',
  outgoing_invoice: 'Покупатель',
};
/** Item types a stock document takes (iiko: no services). */
export const STOCK_ITEM_TYPES: readonly string[] = ['GOODS', 'PREPARED', 'DISH', 'MODIFIER'];
export const DOCUMENTS_MAX_DAYS = 92;
export const DOCUMENT_LINES_MAX = 500;

const isType = (v: unknown): v is StoreDocumentType => STORE_DOCUMENT_TYPES.some((t) => t === v);
const isState = (v: unknown): v is DocumentState => DOCUMENT_STATES.some((s) => s === v);
const isAccount = (v: unknown): v is WriteoffAccount => WRITEOFF_ACCOUNTS.some((a) => a === v);

// ------------------------------------------------------------------------- capabilities ----

/**
 * The flags of GET branches/:id: `capabilities` as every other section of the cabinet reads them
 * (the contract calls them «features»; both places are read).
 */
function flag(
  data: { capabilities?: unknown; features?: unknown } | null | undefined,
  key: string,
) {
  return Boolean(
    (isObject(data?.capabilities) && data.capabilities[key] === true) ||
    (isObject(data?.features) && data.features[key] === true),
  );
}
export const storeDocumentsAvailable = (
  data: { capabilities?: unknown; features?: unknown } | null | undefined,
) => flag(data, 'store_documents');
export const storeDocumentsEditable = (
  data: { capabilities?: unknown; features?: unknown } | null | undefined,
) => flag(data, 'store_documents_edit');

// ------------------------------------------------------------------------------- views ----

export type Store = { id: string; name: string; is_default: boolean; deleted: boolean };
export type BalanceRow = {
  store_id: string;
  item_id: string;
  num: string;
  name: string;
  type: string;
  unit: string;
  amount: string;
  sum_minor: string;
  avg_cost_minor: string | null;
};
export type Balances = { at: string; stores: Store[]; rows: BalanceRow[] };
export type DocumentHeader = {
  id: string;
  document_type: StoreDocumentType;
  number: string;
  date_at: string;
  status: DocumentState;
  store_id: string;
  store_to_id: string | null;
  counteragent: string;
  account: WriteoffAccount | '';
  comment: string;
  revision: number;
  source: string;
  source_day: string | null;
  updated_at: string;
};
export type DocumentSummary = DocumentHeader & { sum_minor: string | null; lines: number };
export type DocumentList = { stores: Store[]; documents: DocumentSummary[]; truncated: boolean };
export type DocumentLine = {
  line_no: number;
  item_id: string;
  num: string;
  name: string;
  type: string;
  unit: string;
  amount: string;
  sum_minor: string | null;
  actual_amount: string | null;
  book_amount: string | null;
  direction: Direction | null;
  cost_minor: string | null;
};
export type StoreDocument = DocumentHeader & { lines: DocumentLine[] };

/** The envelope fields other views carry: checked when the server sends them. */
function checkEnvelope(value: unknown, branch: string): asserts value is Data {
  if (!isObject(value)) invalid();
  if ('schema_version' in value && value.schema_version !== 1) invalid();
  if ('branch_id' in value && value.branch_id !== branch) invalid();
}
const orEmpty = (v: unknown) => (v === null || v === undefined ? '' : String(v));
function stores(v: unknown): Store[] {
  if (!Array.isArray(v)) invalid();
  for (const s of v)
    if (
      !isObject(s) ||
      !uuid(s.id) ||
      !text(s.name) ||
      typeof s.is_default !== 'boolean' ||
      typeof s.deleted !== 'boolean'
    )
      invalid();
  return (v as Store[]).map((s) => ({
    id: s.id,
    name: s.name,
    is_default: s.is_default,
    deleted: s.deleted,
  }));
}
function header(d: unknown): DocumentHeader {
  if (
    !isObject(d) ||
    !uuid(d.id) ||
    !isType(d.document_type) ||
    !(text(d.number) || (typeof d.number === 'number' && Number.isSafeInteger(d.number))) ||
    !moment(d.date_at) ||
    !isState(d.status) ||
    !uuid(d.store_id) ||
    !(d.store_to_id === null || uuid(d.store_to_id)) ||
    !textOrNull(d.counteragent) ||
    !(d.account === null || d.account === '' || isAccount(d.account)) ||
    !textOrNull(d.comment) ||
    typeof d.revision !== 'number' ||
    !Number.isSafeInteger(d.revision) ||
    d.revision < 1 ||
    !textOrNull(d.source) ||
    !(d.source_day === null || d.source_day === undefined || day(d.source_day)) ||
    !textOrNull(d.updated_at)
  )
    invalid();
  return {
    id: d.id,
    document_type: d.document_type,
    number: String(d.number),
    date_at: d.date_at,
    status: d.status,
    store_id: d.store_id,
    store_to_id: d.store_to_id as string | null,
    counteragent: orEmpty(d.counteragent),
    account: (d.account ?? '') as WriteoffAccount | '',
    comment: orEmpty(d.comment),
    revision: d.revision,
    source: orEmpty(d.source),
    source_day: (d.source_day ?? null) as string | null,
    updated_at: orEmpty(d.updated_at),
  };
}

/** ?store=stores, checked. */
export function storesView(value: unknown, branch: string): Store[] {
  checkEnvelope(value, branch);
  return stores(value.stores);
}

/** ?store=balances&at=…, checked: `at` must be the moment asked (when one was asked). */
export function balancesView(value: unknown, branch: string, at?: string): Balances {
  checkEnvelope(value, branch);
  if (!moment(value.at) || (at !== undefined && value.at !== at) || !Array.isArray(value.rows))
    invalid();
  const list = stores(value.stores);
  const rows = (value.rows as unknown[]).map((r): BalanceRow => {
    if (
      !isObject(r) ||
      !uuid(r.store_id) ||
      !uuid(r.item_id) ||
      !textOrNull(r.num) ||
      !textOrNull(r.name) ||
      !textOrNull(r.type) ||
      !textOrNull(r.unit) ||
      !signed(r.amount) ||
      !minor(r.sum_minor) ||
      !minorOrNull(r.avg_cost_minor)
    )
      invalid();
    return {
      store_id: r.store_id,
      item_id: r.item_id,
      num: orEmpty(r.num),
      name: orEmpty(r.name),
      type: orEmpty(r.type),
      unit: orEmpty(r.unit),
      amount: r.amount,
      sum_minor: r.sum_minor,
      avg_cost_minor: r.avg_cost_minor as string | null,
    };
  });
  return { at: value.at, stores: list, rows };
}

/** ?store=documents&from=…&to=…, checked. */
export function documentsView(value: unknown, branch: string): DocumentList {
  checkEnvelope(value, branch);
  if (!Array.isArray(value.documents) || typeof value.truncated !== 'boolean') invalid();
  const documents = (value.documents as unknown[]).map((d): DocumentSummary => {
    const h = header(d);
    const o = d as Data;
    const lines = Array.isArray(o.lines) ? o.lines.length : o.lines;
    if (!minorOrNull(o.sum_minor) || typeof lines !== 'number' || !Number.isSafeInteger(lines))
      invalid();
    return { ...h, sum_minor: o.sum_minor as string | null, lines };
  });
  return {
    stores: value.stores === undefined ? [] : stores(value.stores),
    documents,
    truncated: value.truncated,
  };
}

/** ?store=document&id=…, checked: the document asked, its lines in order. */
export function documentView(
  value: unknown,
  branch: string,
  id: string,
): { stores: Store[]; document: StoreDocument } {
  checkEnvelope(value, branch);
  const h = header(value.document);
  if (h.id !== id) invalid();
  const raw = (value.document as Data).lines;
  if (!Array.isArray(raw)) invalid();
  const lines = raw.map((l): DocumentLine => {
    if (
      !isObject(l) ||
      typeof l.line_no !== 'number' ||
      !Number.isSafeInteger(l.line_no) ||
      !uuid(l.item_id) ||
      !textOrNull(l.num) ||
      !textOrNull(l.name) ||
      !textOrNull(l.type) ||
      !textOrNull(l.unit) ||
      !signed(l.amount) ||
      !minorOrNull(l.sum_minor) ||
      !signedOrNull(l.actual_amount) ||
      !signedOrNull(l.book_amount ?? null) ||
      !(l.direction === null || l.direction === 'in' || l.direction === 'out') ||
      !minorOrNull(l.cost_minor ?? null)
    )
      invalid();
    return {
      line_no: l.line_no,
      item_id: l.item_id,
      num: orEmpty(l.num),
      name: orEmpty(l.name),
      type: orEmpty(l.type),
      unit: orEmpty(l.unit),
      amount: l.amount,
      sum_minor: l.sum_minor as string | null,
      actual_amount: l.actual_amount as string | null,
      book_amount: (l.book_amount ?? null) as string | null,
      direction: l.direction as Direction | null,
      cost_minor: (l.cost_minor ?? null) as string | null,
    };
  });
  return {
    stores: value.stores === undefined ? [] : stores(value.stores),
    document: { ...h, lines },
  };
}

// --------------------------------------------------------------------------- formatting ----

/** «-0.250000000» -> «-0,25»; the unit after it when given. */
export function amountText(value: string, unit?: string | null): string {
  const negative = value.startsWith('-');
  const [w, f = ''] = (negative ? value.slice(1) : value).split('.');
  const frac = f.replace(/0+$/, '');
  const plain = `${negative && (w !== '0' || frac) ? '-' : ''}${w}${frac ? '.' + frac : ''}`;
  return quantityText(plain, unit);
}
/** Whole tiyn as the cabinet shows money («11 670,50 ₸»), «-» when there is none. */
export const moneyText = (value: string | null | undefined) =>
  value === null || value === undefined ? '-' : tenge(value);
/** «2026-12-03T09:05» -> «03.12.2026 09:05». */
export const momentText = (value: string) => `${dmy(value.slice(0, 10))} ${value.slice(11, 16)}`;
/** Now in Almaty as 'YYYY-MM-DDTHH:mm'. */
export function almatyMoment(now = new Date()): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Almaty',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
/** The day `days` before (or after, when negative) `date`. */
export function shiftDay(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}
/** Days of a [from, to] window, both included; NaN for a malformed one. */
export const windowDays = (from: string, to: string) =>
  day(from) && day(to) ? (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 : NaN;
/** A period of the journal the server takes, or the reason in words why not. */
export function periodProblem(from: string, to: string): string | null {
  const days = windowDays(from, to);
  if (!Number.isFinite(days)) return 'Укажите обе даты периода.';
  if (days < 1) return 'Дата «по» раньше даты «с».';
  if (days > DOCUMENTS_MAX_DAYS) return `Период не больше ${DOCUMENTS_MAX_DAYS} дней.`;
  return null;
}
/** The query of the journal (type and store only when chosen). */
export function documentsQuery(f: { from: string; to: string; type: string; store_id: string }) {
  return {
    store: 'documents',
    from: f.from,
    to: f.to,
    ...(f.type ? { type: f.type } : {}),
    ...(f.store_id ? { store_id: f.store_id } : {}),
  };
}
/** «Приходная накладная № 12». */
export const documentTitle = (d: { document_type: StoreDocumentType; number: string }) =>
  `${DOCUMENT_TYPE_LABELS[d.document_type]} № ${d.number}`;
/** The store or the transfer «Кухня → Бар», by name. */
export function storeText(
  stores: readonly Store[],
  d: { store_id: string; store_to_id: string | null },
): string {
  const name = (id: string) => stores.find((s) => s.id === id)?.name ?? 'склад удалён';
  return d.store_to_id ? `${name(d.store_id)} → ${name(d.store_to_id)}` : name(d.store_id);
}
/** Stores to choose from: live ones, plus a deleted one the document already uses. */
export const storeChoices = (list: readonly Store[], keep: readonly string[] = []) =>
  list.filter((s) => !s.deleted || keep.includes(s.id));
/** The main store of the branch (iiko: «Склад Кухня»), or the first live one. */
export const defaultStore = (list: readonly Store[]) =>
  (list.find((s) => s.is_default && !s.deleted) ?? list.find((s) => !s.deleted))?.id ?? '';

/** Balances of one store matching the search (name or артикул), with the totals. */
export function balanceRows(b: Balances, store: string, query: string) {
  const q = query.trim().toLowerCase();
  const rows = b.rows.filter(
    (r) =>
      r.store_id === store &&
      (!q || r.name.toLowerCase().includes(q) || r.num.toLowerCase().includes(q)),
  );
  return {
    rows,
    sum_minor: rows.reduce((s, r) => s + BigInt(r.sum_minor), 0n).toString(),
    negative: rows.filter((r) => r.amount.startsWith('-')).length,
  };
}

// ------------------------------------------------------------------------------ drafts ----

export type LineDraft = {
  item_id: string;
  /** As typed («1,5»); for inventory the counted amount (actual_amount). */
  amount: string;
  /** Tenge as typed, invoices only. */
  sum: string;
  direction: Direction | '';
  /** From the server, shown only. */
  name: string;
  num: string;
  unit: string;
  book_amount: string | null;
  cost_minor: string | null;
};
export type DocumentDraft = {
  id: string;
  /** 0 for a document not saved yet. */
  revision: number;
  document_type: StoreDocumentType;
  date_at: string;
  store_id: string;
  store_to_id: string;
  counteragent: string;
  account: WriteoffAccount | '';
  comment: string;
  lines: LineDraft[];
};
export const blankLine = (direction: Direction | '' = ''): LineDraft => ({
  item_id: '',
  amount: '',
  sum: '',
  direction,
  name: '',
  num: '',
  unit: '',
  book_amount: null,
  cost_minor: null,
});
/** A new document of `type` on the main store at `now` (client-generated id). */
export function newDraft(
  type: StoreDocumentType,
  list: readonly Store[],
  now: string,
  id: string,
): DocumentDraft {
  const store = defaultStore(list);
  return {
    id,
    revision: 0,
    document_type: type,
    date_at: now,
    store_id: store,
    store_to_id: '',
    counteragent: '',
    account: '',
    comment: '',
    lines: [blankLine(type === 'processing' ? 'out' : '')],
  };
}
const typed = (v: string) => v.replace('.', ',');
/** The editor's copy of a saved document. */
export function draftOf(d: StoreDocument): DocumentDraft {
  return {
    id: d.id,
    revision: d.revision,
    document_type: d.document_type,
    date_at: d.date_at,
    store_id: d.store_id,
    store_to_id: d.store_to_id ?? '',
    counteragent: d.counteragent,
    account: d.account,
    comment: d.comment,
    lines: d.lines.map((l) => ({
      item_id: l.item_id,
      amount: typed(
        amountText(d.document_type === 'inventory' ? (l.actual_amount ?? '0') : l.amount),
      ),
      sum: l.sum_minor === null ? '' : tengeText(l.sum_minor),
      direction: l.direction ?? '',
      name: l.name,
      num: l.num,
      unit: l.unit,
      book_amount: l.book_amount,
      cost_minor: l.cost_minor,
    })),
  };
}

/** Whether a document date counts as the past (before the start of today in Almaty). */
export const isPast = (dateAt: string, today: string) => dateAt.slice(0, 10) < today;
/**
 * Whether this person may change a document: the right to write, and for a date before today
 * (the new date or the saved one) the right to the past.
 */
export function pastBlocked(
  original: string | null,
  dateAt: string,
  today: string,
  canPast: boolean,
) {
  return !canPast && ((original !== null && isPast(original, today)) || isPast(dateAt, today));
}

/** The first problem of a draft in words, or null (the same checks the server makes). */
export function draftProblem(d: DocumentDraft): string | null {
  const t = d.document_type;
  if (t === 'sales') return 'Акт реализации формируется автоматически и не правится вручную.';
  if (!moment(d.date_at) || Number.isNaN(Date.parse(`${d.date_at}:00Z`)))
    return 'Укажите дату и время документа.';
  if (!d.store_id)
    return t === 'internal_transfer' ? 'Выберите склад-отправитель.' : 'Выберите склад.';
  if (t === 'internal_transfer') {
    if (!d.store_to_id) return 'Выберите склад-получатель.';
    if (d.store_to_id === d.store_id) return 'Склад-получатель должен отличаться от отправителя.';
  }
  if (t === 'writeoff' && !isAccount(d.account)) return 'Выберите счёт списания.';
  if (d.counteragent.trim().length > 200) return 'Контрагент: не больше 200 символов.';
  if (d.comment.trim().length > 1000) return 'Комментарий: не больше 1000 символов.';
  if (!d.lines.length) return 'Добавьте хотя бы одну строку.';
  if (d.lines.length > DOCUMENT_LINES_MAX) return `Не больше ${DOCUMENT_LINES_MAX} строк.`;
  const seen = new Set<string>();
  for (const [n, l] of d.lines.entries()) {
    const at = `Строка ${n + 1}: `;
    if (!l.item_id) return at + 'выберите позицию из списка.';
    const amount = decimalInput(l.amount);
    if (t === 'inventory') {
      if (amount === null) return at + 'укажите фактический остаток (0 или больше).';
      if (seen.has(l.item_id)) return at + 'позиция уже есть в инвентаризации.';
      seen.add(l.item_id);
    } else if (amount === null || /^0(\.0+)?$/.test(amount))
      return at + 'количество должно быть больше нуля.';
    if (t === 'incoming_invoice' && tengeInput(l.sum) === null)
      return at + 'укажите сумму, ₸ (0 или больше).';
    if (t === 'outgoing_invoice' && l.sum.trim() && tengeInput(l.sum) === null)
      return at + 'сумма, ₸, должна быть числом.';
    if (t === 'processing' && l.direction !== 'in' && l.direction !== 'out')
      return at + 'укажите, расход это или приход.';
  }
  if (
    t === 'processing' &&
    (!d.lines.some((l) => l.direction === 'out') || !d.lines.some((l) => l.direction === 'in'))
  )
    return 'В акте переработки нужен хотя бы один исходный товар (расход) и один полученный (приход).';
  return null;
}

/** store_document_save of a checked draft; `post: true` saves and posts. */
export function saveCommand(d: DocumentDraft, post: boolean) {
  const t = d.document_type;
  return {
    type: 'store_document_save',
    id: d.id,
    expected_revision: d.revision,
    document_type: t,
    date_at: d.date_at,
    store_id: d.store_id,
    store_to_id: t === 'internal_transfer' ? d.store_to_id : null,
    counteragent: t === 'incoming_invoice' || t === 'outgoing_invoice' ? d.counteragent.trim() : '',
    account: t === 'writeoff' ? d.account : '',
    comment: d.comment.trim(),
    lines: d.lines.map((l) => {
      const amount = decimalInput(l.amount) ?? '0';
      const sum = tengeInput(l.sum);
      return {
        item_id: l.item_id,
        amount: t === 'inventory' ? '0' : amount,
        sum_minor:
          t === 'incoming_invoice' || (t === 'outgoing_invoice' && sum !== null)
            ? Number(sum ?? '0')
            : null,
        actual_amount: t === 'inventory' ? amount : null,
        direction: t === 'processing' ? (l.direction as Direction) : null,
      };
    }),
    post,
  };
}
/** store_document_state: провести (processed), распровести or вернуть в черновик (new), удалить. */
export const stateCommand = (id: string, revision: number, state: DocumentState) => ({
  type: 'store_document_state',
  id,
  expected_revision: revision,
  state,
});

export type DocumentAction = 'save' | 'post' | 'unpost' | 'delete' | 'restore';
export const ACTION_LABELS: Record<DocumentAction, string> = {
  save: 'Сохранить',
  post: 'Провести',
  unpost: 'Распровести',
  delete: 'Удалить',
  restore: 'Вернуть в черновик',
};
/**
 * The buttons of a document by its status (iiko): a new or saved draft is saved and posted, a
 * posted one is saved (it stays posted), unposted or deleted, a deleted one comes back as a
 * draft. The act of realization is read only.
 */
export function documentActions(d: {
  document_type: StoreDocumentType;
  status: DocumentState | null;
  source?: string | undefined;
}): DocumentAction[] {
  if (d.document_type === 'sales' || d.source === 'auto') return [];
  if (d.status === null) return ['save', 'post'];
  if (d.status === 'new') return ['save', 'post', 'delete'];
  if (d.status === 'processed') return ['save', 'unpost', 'delete'];
  return ['restore'];
}
/** Line totals of a draft: the sum of the invoice (tiyn), when every line has one. */
export function draftSum(d: DocumentDraft): string | null {
  if (d.document_type !== 'incoming_invoice' && d.document_type !== 'outgoing_invoice') return null;
  let total = 0n;
  for (const l of d.lines) {
    const s = tengeInput(l.sum);
    if (s === null) return null;
    total += BigInt(s);
  }
  return total.toString();
}
/** The price of one unit («сумма / количество»), tiyn half up, or null for no amount. */
export function priceMinor(amount: string, sumMinor: string): string | null {
  if (!/^\d{1,12}(\.\d{1,9})?$/.test(amount) || !/^\d{1,18}$/.test(sumMinor)) return null;
  const [w, f = ''] = amount.split('.');
  const q = BigInt(w!) * 1_000_000_000n + BigInt(f.padEnd(9, '0'));
  if (q === 0n) return null;
  return ((2n * BigInt(sumMinor) * 1_000_000_000n + q) / (2n * q)).toString();
}
/** The price of one unit of an invoice line as typed, or null. */
export function unitPrice(amount: string, sum: string): string | null {
  const a = decimalInput(amount),
    s = tengeInput(sum);
  return a === null || s === null ? null : priceMinor(a, s);
}
/** Difference of an inventory line: counted minus book, or null while either is unknown. */
export function inventoryDifference(actual: string, book: string | null): string | null {
  const a = decimalInput(actual);
  if (a === null || book === null || !signed(book)) return null;
  const q = (v: string) => {
    const neg = v.startsWith('-');
    const [w, f = ''] = (neg ? v.slice(1) : v).split('.');
    const n = BigInt(w!) * 1_000_000_000n + BigInt(f.padEnd(9, '0').slice(0, 9));
    return neg ? -n : n;
  };
  const diff = q(a) - q(book);
  const abs = diff < 0n ? -diff : diff;
  const frac = (abs % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '');
  return `${diff < 0n ? '-' : ''}${abs / 1_000_000_000n}${frac ? '.' + frac : ''}`;
}
/** The journal reason of a command (bo_audit), in words. */
export function commandReason(
  d: { document_type: StoreDocumentType; date_at: string },
  number: string | null,
  action: DocumentAction,
): string {
  const what = `${DOCUMENT_TYPE_LABELS[d.document_type]}${number ? ` № ${number}` : ''} от ${momentText(d.date_at)}`;
  const verb: Record<DocumentAction, string> = {
    save: 'сохранение',
    post: 'проведение',
    unpost: 'распроведение',
    delete: 'удаление',
    restore: 'возврат в черновик',
  };
  return `Склад: ${verb[action]}, ${what}`;
}

// ------------------------------------------------------------------ act of realization ----

/**
 * «Сформировать акт реализации» (owner 03.12.2026): store_sales_act_post writes off the sales of
 * one Almaty day by the tech cards now, as the nightly run does (iiko). Today is allowed (the act
 * so far; the night run posts it again), a future day is not, a day before today needs
 * store_docs.write_past.
 */
export const salesActCommand = (value: string) => ({ type: 'store_sales_act_post', day: value });
/** The problem of a chosen day in words, 'past' for a day closed to this person, or null. */
export function salesDayProblem(value: string, today: string, canPast: boolean): string | null {
  if (!day(value) || Number.isNaN(Date.parse(value))) return 'Выберите день.';
  if (value > today) return 'Будущий день выбрать нельзя: продаж ещё нет.';
  if (value < today && !canPast) return 'past';
  return null;
}
export const salesActReason = (value: string) => `Склад: акт реализации за ${dmy(value)}`;
/** «1 позиция», «3 позиции», «12 позиций». */
export function positionsText(n: number): string {
  const d = n % 10,
    h = n % 100;
  const word =
    d === 1 && h !== 11
      ? 'позиция'
      : d >= 2 && d <= 4 && (h < 12 || h > 14)
        ? 'позиции'
        : 'позиций';
  return `${n} ${word}`;
}
export const SALES_WARNING_LABELS: Record<string, string> = {
  no_link: 'нет связи с меню',
  no_chart: 'нет техкарты',
  item_missing: 'позиция удалена',
};
export const SALES_ITEM_WARNING_LABELS: Record<string, string> = {
  NESTED_NO_CHART: 'у заготовки нет техкарты',
  CYCLE: 'техкарта входит сама в себя',
  DEPARTMENT_UNKNOWN: 'не найден склад цеха',
  ITEM_MISSING: 'позиция удалена',
  NOT_STOCK_ITEM: 'не складская позиция',
};
export type SalesActDocument = {
  id: string;
  number: string;
  store_id: string;
  status: DocumentState;
  lines: number;
  action: string;
};
export type SalesActResult = {
  day: string;
  documents: SalesActDocument[];
  warnings: { code: string; name: string; quantity: string }[];
  item_warnings: { code: string; name: string }[];
  /** Lines of the posted acts. */
  positions: number;
};
/** A quantity of the result («1.5» or 1.5) as the cabinet writes it («1,5»), «?» otherwise. */
const quantityOf = (v: unknown) => {
  const s = typeof v === 'number' && Number.isFinite(v) ? String(v) : v;
  return signed(s) ? amountText(s) : '?';
};
/**
 * The result of store_sales_act_post, checked: the command answer may carry it as `result`
 * (the envelope of the gateway) or be it. Null when it is not the day asked or not an act.
 */
export function salesActResult(value: unknown, asked: string): SalesActResult | null {
  const v = isObject(value) && isObject(value.result) ? value.result : value;
  if (!isObject(v) || v.day !== asked || !Array.isArray(v.documents)) return null;
  const documents: SalesActDocument[] = [];
  for (const d of v.documents as unknown[]) {
    if (!isObject(d) || !uuid(d.id) || !uuid(d.store_id) || !isState(d.status)) return null;
    const lines = Array.isArray(d.lines) ? d.lines.length : d.lines;
    if (typeof lines !== 'number' || !Number.isSafeInteger(lines) || lines < 0) return null;
    documents.push({
      id: d.id,
      number: d.number === undefined || d.number === null ? '' : String(d.number),
      store_id: d.store_id,
      status: d.status,
      lines,
      action: typeof d.action === 'string' ? d.action : '',
    });
  }
  const list = (x: unknown) => (Array.isArray(x) ? (x as unknown[]).filter(isObject) : []);
  const warnings = list(v.warnings).map((w) => {
    const name = typeof w.name === 'string' && w.name ? w.name : 'позиция без названия';
    const product =
      typeof w.product_name === 'string' && w.product_name && w.product_name !== name
        ? ` (${w.product_name})`
        : '';
    return { code: String(w.code ?? ''), name: name + product, quantity: quantityOf(w.quantity) };
  });
  const item_warnings = list(v.item_warnings).map((w) => ({
    code: String(w.code ?? ''),
    name: typeof w.name === 'string' && w.name ? w.name : 'позиция удалена',
  }));
  return {
    day: asked,
    documents,
    warnings,
    item_warnings,
    positions: documents.filter((d) => d.status === 'processed').reduce((s, d) => s + d.lines, 0),
  };
}
/** «Не списано: Бургер × 2 (нет техкарты)». */
export const salesWarningText = (w: { code: string; name: string; quantity: string }) =>
  `Не списано: ${w.name} × ${w.quantity} (${SALES_WARNING_LABELS[w.code] ?? 'причина не указана'})`;
/** The headline of a done act. */
export function salesActHeadline(r: SalesActResult): string {
  if (!r.documents.some((d) => d.status === 'processed'))
    return r.documents.length
      ? `Акт за ${dmy(r.day)}: продаж для списания нет, прежний акт удалён.`
      : `Акт за ${dmy(r.day)}: продаж для списания нет.`;
  return `Акт за ${dmy(r.day)} проведён: ${positionsText(r.positions)}`;
}
