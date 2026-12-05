import { InventoryView, inventoryEditor } from './inventory.js';
import { KitchenSpeedView, SalesReportView } from './sales-report.js';
import { PosDayView, PosHomeView, receiptDetails } from './pos-day.js';
import { CashShiftsView } from './cash-shifts.js';
import { almatyTime, csvTenge } from './sales-report-model.js';
import {
  deskLabel,
  ordersTotalsText,
  pagerText,
  periodDays,
  searchAllowed,
  type OrdersParams,
  type OrdersView,
} from './orders-model.js';
import { ReconciliationView } from './components/ReconciliationView.js';
import { ReconciliationModel } from './reconciliation-model.js';
import { element as el, button, field, select, check } from './dom.js';
import { preparePhoto } from './editor.js';
import { ApiError, message } from './api.js';
import {
  dropDraft,
  guard,
  isGuarded,
  mayClose,
  readDraft,
  sessionStore,
  settle,
  writeDraft,
} from './dialog-guard.js';
import { almatyDateTime, cards, dash, isoDay, labelledCards, ui } from './ui-fixes.js';
import { NO_FILTER, auditRows, auditView, type AuditFilter } from './audit-model.js';
import {
  almatyInput,
  approveCommand,
  backlogOf,
  coverageWarning,
  itemReason,
  itemTitle,
  lineKey,
  linkCommand,
  linkTargets,
  outputPolicyText,
  unsetPolicyWarnings,
  modeConsequence,
  saleLabel,
  settingsCommand,
  stallText,
  type AutoconsumeMode,
  type ConsumptionView,
  type LinkDraftLine,
} from './autoconsume-model.js';
import {
  almatyStamp,
  displayQuantity,
  documentDetail,
  quickWasteField,
  quickWasteTiles,
  reversalPreview,
  stockKindLabel,
  stockSalesNotice,
  INGREDIENT_GROUP_OPTIONS,
  RECIPE_POLICY_OPTIONS,
  almatyDay,
  keyCountLines,
  type StockKind,
  type StockReportView,
} from './inventory-model.js';
import {
  OperationsModel,
  StopsModel,
  STOP_AGGREGATORS,
  aggregatorStopReminders,
  STATION_PLAN_STATE_LABELS,
  auditFixes,
  autoconsumeAvailable,
  managerShiftsAvailable,
  object,
  permitted,
  posDayAvailable,
  refundActions,
  rightsText,
  salesReportAvailable,
  stockFixes,
  stockP1,
  stockV2,
  supplyAvailable,
  stationPlanReason,
  stationPlanStatus,
  stationPlanSummary,
  type Data,
  type Entry,
  type Snapshot,
  type StopDuration,
  type StopItem,
  type StopList,
  type StationPlanStatus,
} from './operations-model.js';
import {
  SUPPLY_KIND_LABELS,
  stockBalancesView,
  stockReorderView,
  stockReportsAvailable,
} from './stock-reports-model.js';
import { costingAvailable, costingView } from './costing-model.js';
import type { RequestForm } from './supply-model.js';

export const sections = [
  ['dash', 'Главная', 'Продажи, заказы и состояние точки'],
  ['orders', 'Заказы', 'Все каналы, оплата, кухня и история'],
  ['items', 'Номенклатура', 'Блюда, цены, модификаторы и КБЖУ'],
  ['stoplist', 'Стоп-лист', 'Временный стоп блюд на кассе, в приложении и киоске'],
  ['stock', 'Остатки', 'Ингредиенты, техкарты и складские документы'],
  ['reports', 'Отчёты', 'Показатели за выбранный период'],
  ['finance', 'Финансы', 'Ежедневные операции, движение денег и прибыль'],
  ['settlements', 'Оплаты и чеки', 'Подтверждённые оплаты, возвраты, чеки и сверка'],
  ['promo', 'Промо и баннеры', 'Баннеры в приложении, на киоске и экране: что и когда показывать'],
  ['games', 'Игры и челленджи', 'Шаблоны, доступность и расписание'],
  ['guests', 'Гости и рассылки', 'Заказы гостей, согласия на рассылки и кампании'],
  ['tickets', 'Обращения', 'Вопросы, жалобы и сроки ответа'],
  ['reviews', 'Отзывы', 'Оценки и обратная связь по заказам'],
  ['stations', 'Станции и маршруты', 'Какие блюда готовит каждая станция и заказы на кухне'],
  ['devices', 'Устройства', 'Доступ устройств и когда они были на связи'],
  ['shifts', 'Смены', 'Сотрудники и управленческий журнал смен'],
  ['audit', 'Журнал аудита', 'Кто, когда и что изменил'],
] as const;
/**
 * «Касса» (lane bo-ui, BACKOFFICE_POS_DAY_ENABLED): shown after «Заказы» only while GET
 * branches/:id reports capabilities.pos_day; without it the cabinet has exactly `sections`.
 */
export const POS_SECTION = ['pos', 'Касса', 'Смены, чеки и Webkassa'] as const;
const labels: Record<string, string> = {
  open: 'Открыта',
  'order.created': 'Заказ создан',
  'order.cancelled': 'Заказ отменён',
  'edge.fulfillment_accepted': 'Принят кухней',
  'edge.task_changed': 'Этап приготовления',
  'edge.fulfillment_ready': 'Готов к выдаче',
  'edge.fulfillment_handed_over': 'Выдан гостю',
  'edge.fulfillment_cancelled': 'Отменён на кухне',
  done: 'Готово',
  stopped: 'На стопе',
  product: 'Блюдо',
  variant: 'Вариант',
  position: 'Позиция',
  edge_pos: 'Касса',
  active: 'Активно',
  archived: 'В архиве',
  draft: 'Черновик',
  new: 'Новое',
  in_progress: 'В работе',
  resolved: 'Решено',
  closed: 'Закрыто',
  ready: 'Готово',
  reviewed: 'Просмотрено',
  pending: 'Ожидает',
  unknown: 'Неизвестно',
  failed: 'Ошибка',
  succeeded: 'Подтверждено',
  issued: 'Выдан',
  queued: 'В очереди',
  awaiting_payment: 'Ждёт оплаты',
  awaiting_admission: 'Проверка точки',
  paid_pending_acceptance: 'Оплачен, ждёт принятия',
  attention_required: 'Требует внимания',
  not_started: 'Не начата',
  held: 'Зарезервирован',
  accepted: 'Принят',
  in_production: 'Готовится',
  handed_over: 'Выдан',
  cancelled: 'Отменён',
  released: 'Резерв снят',
  blocked: 'Не допущен',
  receipt: 'Поступление',
  waste: 'Списание',
  count: 'Инвентаризация',
  production: 'Производство',
  consumption: 'По техкарте',
  pos: 'Касса',
  mobile: 'Приложение',
  kiosk: 'Киоск',
  display: 'Табло',
  edge: 'Точка',
  cloud: 'Облако',
  prep: 'Приготовление',
  assembly: 'Сборка',
  drinks: 'Напитки',
  handoff: 'Выдача',
  manager: 'Управляющий',
  cashier: 'Кассир',
  cook: 'Повар',
  assembler: 'Сборщик',
  normal: 'Обычный',
  urgent: 'Срочный',
  question: 'Вопрос',
  complaint: 'Жалоба',
  all_consented: 'С согласием на рассылку',
  repeat: 'Повторные гости',
  inactive_30d: 'Без заказов 30 дней',
  operator_recorded: 'Записано оператором',
  PAID_AFTER_RESTAURANT_CANCEL: 'Оплачен после отмены рестораном, нужен возврат',
  CAPTURE_EXCEEDS_INTENT: 'Оплачено больше суммы заказа',
  REFUND_EXPOSURE_EXCEEDS_CAPTURE: 'Возвраты больше оплаты',
  CAPTURE_WITH_ANOTHER_PENDING_ATTEMPT: 'Оплата при другой незавершённой попытке',
  COMBO_REWARD_RECONCILIATION_REQUIRED: 'Нужна сверка подарка 6 + 1',
  g: 'г',
  ml: 'мл',
  pcs: 'шт',
};
const val = (v: unknown) => (v === null || v === undefined || v === '' ? '-' : String(v));
/**
 * Lane bo-ui (CR pos-4 section 2): names of the codes of paid POS sales, used only while
 * capabilities.pos_day is on (`posLabels`, set by every render); without it a code shows as before.
 */
const POS_LABELS: Record<string, string> = {
  paid: 'Оплачен',
  captured: 'Оплачено',
  pos_sale: 'Продажа кассы',
  voided: 'Отменён',
  recorded: 'Чек оформлен',
  not_required: 'Чек не нужен',
  unpaid_service: 'Без оплаты в PickChick',
  payment_required: 'Оплата при заказе',
};
let posLabels = false;
/** Lane bo-ui audit fixes (F16, F19): codes that showed as is (`ui.fixes` only). */
const FIX_LABELS: Record<string, string> = {
  staff: 'Персонал',
  kitchen: 'Экран кухни',
  revoked: 'Отключено',
  sale: 'Продажа',
  refund: 'Возврат',
  not_requested: 'Не запрошен',
};
const status = (v: unknown) =>
  labels[String(v)] ??
  (posLabels ? POS_LABELS[String(v)] : undefined) ??
  (ui.fixes ? FIX_LABELS[String(v)] : undefined) ??
  val(v);
const date = (v: unknown) =>
  v
    ? ui.fixes
      ? almatyDateTime(v)
      : new Date(String(v)).toLocaleString('ru-RU', {
          timeZone: 'Asia/Almaty',
          day: '2-digit',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
    : '-';
/** Columns of the storno preview (lane bo-ui stock P1). */
const STORNO_HEADERS = ['Ингредиент', 'Сейчас', 'Изменение', 'После сторно', 'Стоимость'];
const amount = (v: unknown) => {
  const n = BigInt(String(v ?? '0')),
    a = n < 0n ? -n : n;
  return `${n < 0n ? '-' : ''}${(a / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}${a % 100n ? ',' + (a % 100n).toString().padStart(2, '0') : ''} ₸`;
};
/** Kaspi operation of a recorded refund; manual registrations are stored as manual:<ref>. */
const bankReference = (v: unknown) =>
  typeof v === 'string' && v ? v.replace(/(^|, )manual:/g, '$1') : '-';
function badge(value: unknown) {
  const n = el('span', 'op-badge', status(value));
  if (['unknown', 'failed', 'attention_required', 'revoked'].includes(String(value)))
    n.classList.add('bad');
  if (
    ['active', 'succeeded', 'issued', 'handed_over', 'resolved'].includes(String(value)) ||
    (posLabels && ['captured', 'paid', 'recorded'].includes(String(value)))
  )
    n.classList.add('good');
  return n;
}
function note(text: string) {
  return el('p', 'op-note', text);
}
/** Lane bo-ui audit F01: sessionStorage drafts of the record editor and the stock documents. */
const RECORD_DRAFT = 'pickchick.backoffice.record-draft.v1';
const STOCK_DRAFT = 'pickchick.backoffice.stock-draft.v1';
type RecordDraft = { revision: number; payload: Data; reason: string; saved_at: string };
/** Audit F17: the window is called what its button is called. */
const STOCK_TITLES: Record<StockKind, string> = {
  receipt: 'Поставка',
  waste: 'Списание',
  count: 'Инвентаризация',
};
const commandPermissionOf = (kind: StockKind) =>
  kind === 'receipt' ? 'stock.receipt' : kind === 'waste' ? 'stock.waste' : 'stock.count';
type StockDraft = {
  reference: string;
  lines: { ingredient_id: string; quantity: string; unit: string; cost: string }[];
  v2: { reason_code: string; supplier_kind: string; supplier_name: string; document_date: string };
  reason: string;
  saved_at: string;
};
function restoredNote(savedAt: unknown) {
  const at =
    typeof savedAt === 'string' && Number.isFinite(Date.parse(savedAt))
      ? ' от ' + almatyDateTime(savedAt)
      : '';
  const n = el(
    'p',
    'notice op-draft-restored',
    `Восстановлен несохранённый ввод${at}. Проверьте поля перед сохранением.`,
  );
  n.setAttribute('role', 'status');
  n.dataset.testid = 'op-draft-restored';
  return n;
}
function notice(text: string, cls: string, testId?: string) {
  const n = el('div', 'notice ' + cls, text);
  n.setAttribute('role', cls.includes('bad') ? 'alert' : 'status');
  if (testId) n.dataset.testid = testId;
  return n;
}
function panel(title: string, sub = '', actions: HTMLElement[] = []) {
  const p = el('section', 'panel op-panel'),
    h = el('div', 'panel-head'),
    t = el('div');
  t.append(el('h2', '', title));
  if (sub) t.append(el('p', 'muted', sub));
  h.append(t, ...actions);
  p.append(h);
  return p;
}
/** Review 15.11: every button and window names what it adds or changes. */
const RECORD_WORDS: Record<
  string,
  { add: string; create: string; edit: string; publish?: string; empty: string }
> = {
  promo: {
    add: 'Новое промо',
    create: 'Новое промо',
    edit: 'Изменить промо',
    publish: 'Опубликовать промо?',
    empty: 'Промо и баннеров пока нет.',
  },
  game: {
    add: 'Добавить игру',
    create: 'Новая игра',
    edit: 'Изменить игру',
    publish: 'Опубликовать игру?',
    empty: 'Игр пока нет.',
  },
  campaign: {
    add: 'Добавить кампанию',
    create: 'Новая кампания',
    edit: 'Изменить кампанию',
    empty: 'Кампаний пока нет.',
  },
  ticket: {
    add: 'Добавить обращение',
    create: 'Новое обращение',
    edit: 'Изменить обращение',
    empty: 'Обращений пока нет.',
  },
  review: {
    add: 'Добавить отзыв',
    create: 'Новый отзыв',
    edit: 'Изменить отзыв',
    empty: 'Отзывов пока нет.',
  },
  station: {
    add: 'Добавить станцию',
    create: 'Новая станция',
    edit: 'Изменить станцию',
    publish: 'Опубликовать станцию?',
    empty: 'Станций пока нет.',
  },
  ingredient: {
    add: 'Добавить ингредиент',
    create: 'Новый ингредиент',
    edit: 'Изменить ингредиент',
    empty: 'Ингредиентов пока нет.',
  },
  recipe: {
    add: 'Добавить техкарту',
    create: 'Новая техкарта',
    edit: 'Изменить техкарту',
    empty: 'Техкарт пока нет.',
  },
  employee: {
    add: 'Добавить сотрудника',
    create: 'Новый сотрудник',
    edit: 'Изменить сотрудника',
    empty: 'Сотрудников пока нет.',
  },
  shift: {
    add: 'Добавить смену',
    create: 'Новая смена',
    edit: 'Изменить смену',
    empty: 'Смен пока нет.',
  },
  category: {
    add: 'Добавить категорию',
    create: 'Новая категория',
    edit: 'Изменить категорию',
    empty: 'Категорий пока нет.',
  },
  unit: {
    add: 'Добавить единицу',
    create: 'Новая единица',
    edit: 'Изменить единицу',
    empty: 'Единиц пока нет.',
  },
};
const recordWords = (kind: string) =>
  RECORD_WORDS[kind] ?? {
    add: 'Добавить',
    create: 'Новая запись',
    edit: 'Изменить запись',
    empty: 'Данных пока нет',
  };
function table(headers: string[], rows: (string | Node)[][], empty = 'Данных пока нет') {
  const wrap = el('div', 'table-wrap'),
    t = el('table', 'op-table'),
    head = el('thead'),
    tr = el('tr');
  for (const s of headers) tr.append(el('th', '', s));
  head.append(tr);
  t.append(head);
  const body = el('tbody');
  for (const row of rows) {
    const r = el('tr');
    for (const c of row) {
      const td = el('td');
      td.append(typeof c === 'string' ? document.createTextNode(c) : c);
      r.append(td);
    }
    body.append(r);
  }
  if (!rows.length) {
    const r = el('tr'),
      td = el('td', 'op-empty', empty);
    td.colSpan = headers.length;
    r.append(td);
    body.append(r);
  }
  t.append(body);
  wrap.append(t);
  // A two-column table (name and value) already fits a phone; cards would repeat both labels.
  return headers.length <= 2 ? wrap : cards(wrap, headers);
}
function stats(items: [string, string, string?][]) {
  const n = el('div', 'stats');
  for (const [label, value, detail] of items) {
    const c = el('div', 'stat');
    c.append(el('span', 'muted', label), el('strong', '', value));
    if (detail) c.append(el('small', 'muted', detail));
    n.append(c);
  }
  return n;
}
function exportCsv(name: string, headers: string[], rows: string[][]) {
  const safe = (s: string) =>
    '"' + (/^[=+\-@\t\r]/.test(s) ? "'" + s : s).replaceAll('"', '""') + '"';
  const csv = '\uFEFF' + [headers, ...rows].map((r) => r.map(safe).join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = el('a');
  link.href = url;
  link.download = `pickchick-${name}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function dialog(title: string, sub: string) {
  const d = el('dialog', 'op-dialog'),
    head = el('div', 'panel-head'),
    close = button(
      'Закрыть',
      () => {
        // Audit F01: a guarded dialog with changes asks first (dialog-guard.ts); others close.
        if (!mayClose(d)) return;
        d.close();
        d.remove();
      },
      'button subtle',
    );
  head.append(el('h2', '', title), close);
  d.append(head, note(sub));
  document.body.append(d);
  d.showModal();
  d.addEventListener('close', () => d.remove(), { once: true });
  return d;
}
type F = {
  key: string;
  label: string;
  type?: 'text' | 'textarea' | 'date' | 'number' | 'money' | 'boolean' | 'select';
  options?: { value: string; label: string }[];
  nullable?: boolean;
};
const opts = (values: string[]) => values.map((v) => ({ value: v, label: status(v) }));
const get = (p: Data, path: string): unknown =>
  path
    .split('.')
    .reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Data)[k] : undefined), p);
function put(p: Data, path: string, v: unknown) {
  const parts = path.split('.');
  let r = p;
  for (const k of parts.slice(0, -1)) {
    if (!r[k]) r[k] = {};
    r = r[k] as Data;
  }
  r[parts.at(-1)!] = v;
}
const now = () => new Date().toISOString();
const schedule = () => ({
  starts_at: now(),
  ends_at: new Date(Date.now() + 30 * 86400000).toISOString(),
});
const defaultPayload = (kind: string): Data =>
  (
    ({
      ingredient: { name: '', unit: 'g', minimum: '0', active: true },
      recipe: {
        name: '',
        product_id: '',
        output_ingredient_id: null,
        yield_quantity: '1',
        lines: [],
      },
      promo: {
        name: '',
        title: { ru: '', kk: '' },
        body: { ru: '', kk: '' },
        image_asset_key: 'logo',
        channels: ['mobile'],
        schedule: schedule(),
        status: 'draft',
      },
      game: {
        name: '',
        template: 'pick-blocks',
        enabled: false,
        daily_attempts: 5,
        reward_chiki: '0',
        schedule: schedule(),
      },
      campaign: {
        name: '',
        title: { ru: '', kk: '' },
        body: { ru: '', kk: '' },
        segment: 'all_consented',
        status: 'draft',
        daily_limit: 100,
        schedule: schedule(),
      },
      ticket: {
        name: '',
        order_id: null,
        category: 'question',
        priority: 'normal',
        assignee_id: null,
        due_at: null,
        status: 'new',
        description: '',
        resolution: '',
      },
      review: {
        name: '',
        order_id: '',
        stars: 5,
        text: '',
        source: 'operator_recorded',
        status: 'new',
        internal_note: '',
      },
      station: {
        name: '',
        role: 'prep',
        device_id: null,
        active: true,
        product_ids: [],
        target_seconds: 300,
      },
      employee: { name: '', role: 'cook', active: true, note: '' },
      shift: {
        name: '',
        employee_id: '',
        opened_at: now(),
        closed_at: null,
        opening_cash_minor: '0',
        closing_cash_minor: null,
        note: '',
      },
    }) as Record<string, Data>
  )[kind]!;

const clock = (v: string | null | undefined) => {
  if (!v) return '-';
  const at = new Date(v);
  const sameDay =
    at.toLocaleDateString('ru-RU', { timeZone: 'Asia/Almaty' }) ===
    new Date().toLocaleDateString('ru-RU', { timeZone: 'Asia/Almaty' });
  return at.toLocaleString(
    'ru-RU',
    sameDay
      ? { timeZone: 'Asia/Almaty', hour: '2-digit', minute: '2-digit' }
      : {
          timeZone: 'Asia/Almaty',
          day: '2-digit',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit',
        },
  );
};
const durations: [StopDuration, string][] = [
  ['manual', 'Без срока'],
  ['hour', '1 час'],
  ['shift', 'До конца смены'],
];
const stopSource = (v: string | null) =>
  v === 'pos' ? 'Касса' : v === 'backoffice' ? 'Бэк-офис' : '';
/** Per-row cashier verdict or wait, in the words the design specifies. */
export function stopRowState(
  item: StopItem,
): { text: string; tone: string; detail?: string } | null {
  if (item.pending)
    return {
      text: 'Ждём подтверждения кассы…',
      tone: 'wait',
      detail: `${item.pending.stopped ? 'Стоп' : 'Возврат в продажу'} · ${item.pending.actor_label}${
        item.pending.expires_at ? ' · отмена без ответа в ' + clock(item.pending.expires_at) : ''
      }`,
    };
  const last = item.last_result;
  if (!last) return null;
  switch (last.state) {
    case 'applied':
      return {
        text: `Применено кассой ${clock(last.resolved_at ?? last.created_at)}`,
        tone: 'good',
      };
    case 'conflict':
      return { text: dash('Касса изменила позицию — обновите'), tone: 'bad' };
    case 'no_open_shift':
      return { text: 'Нет открытой смены', tone: 'bad' };
    case 'expired':
      return { text: 'Касса не ответила за 2 минуты', tone: 'bad' };
    case 'not_found':
      return { text: dash('Позиции нет в меню кассы — опубликуйте меню'), tone: 'bad' };
    default:
      return { text: 'Касса вернула неизвестный ответ', tone: 'bad' };
  }
}
export function stopName(item: StopItem) {
  return item.kind === 'option'
    ? `${item.product_name_ru} · ${item.group_name_ru ?? 'Вариант'}: ${item.name_ru}`
    : item.name_ru;
}

/** Games of the App Store build (Pick Farm is off there), owner 15.11.2026. */
const APP_GAMES = [
  { template: 'magic-sort', name: 'Magic Sort' },
  { template: 'pick-blocks', name: 'Pick Blocks' },
  { template: 'pick-man', name: 'Pick Man' },
] as const;
const GAME_OPEN_END = '2100-01-01T00:00:00.000Z';
const mb = (v: unknown) => `${(Number(v) / 1048576).toFixed(1).replace('.', ',')} МБ`;
export class OperationsView {
  /** Photo upload of the menu editor, reused for game covers; null where uploads are off. */
  media: {
    url: (sha256: string) => string;
    upload: (
      file: Blob,
      onProgress: (fraction: number) => void,
    ) => Promise<{ image: { asset_id: string; sha256: string } }>;
  } | null = null;
  /** Raw part of a storefront video (owner request 15.11.2026), set by app.ts. */
  splashPart:
    | ((upload: string, part: number, total: number, sha256: string, bytes: Blob) => Promise<void>)
    | null = null;
  private splashData: { branch: string; value: Data } | null = null;
  private splashBusy = '';
  /** Progress line of the storefront video upload; survives the background re-renders. */
  private splashStatus = '';
  private inventory = new InventoryView();
  private sales = new SalesReportView();
  private kitchenSpeed = new KitchenSpeedView();
  private posDay = new PosDayView();
  private home = new PosHomeView();
  private orderSort: 'new' | 'old' | 'number' | 'amount' = 'new';
  private orderDesk = '';
  /** null: not chosen yet - «Все позиции», or «Только на стопе» with the audit fixes (F20). */
  private stopFilter: 'all' | 'stopped' | 'waiting' | null = null;
  private get stopMode(): 'all' | 'stopped' | 'waiting' {
    return this.stopFilter ?? (ui.fixes ? 'stopped' : 'all');
  }
  private stopQuery = '';
  constructor(
    readonly model: OperationsModel,
    private catalog: () => { products: { id: string; name: { ru: string } }[] } | null,
    private navigate: (section: string) => void,
    readonly stops: StopsModel | null = null,
    /** Published catalog (aggregator prices): which stopped dishes are also sold on Yandex/Glovo. */
    private published: () => {
      products: {
        id: string;
        channel_prices_minor?: Partial<Record<string, string | undefined>> | undefined;
      }[];
    } | null = () => null,
  ) {
    // «Кассовые смены» of «Касса» (stage 4, owner 04.12.2026, cloud 095): the same command
    // envelope, request id and recovery as every other cabinet command.
    this.posDay.cashShifts = new CashShiftsView({
      load: (q) => this.model.cashShifts(q),
      execute: async (command, reason) => {
        try {
          if (await this.model.execute(command, reason)) return null;
          return this.model.error ?? new ApiError('PENDING');
        } catch (e) {
          return e;
        }
      },
      can: (permission) => permitted(this.model.data, permission),
      rights: (permission) => rightsText(this.model.data, permission),
      pending: () => this.model.pending !== null,
      recover: () => this.model.recover(),
      scope: () => `${this.model.actor}:${this.model.branch}`,
    });
  }
  /**
   * Lane bo-ui2 step 4: «Создать заявку» of «К заказу» opens the request editor of «Закупки»
   * (app.ts sets it while the supply page exists); null keeps the button away.
   */
  requestFromHint: ((form: RequestForm, mixed: boolean) => void) | null = null;
  /**
   * Whether this person may send stop commands. Servers with BACKOFFICE_ROLES_ENABLED send
   * permissions[] (a designated shift manager has an analyst grant); otherwise the stop list's
   * own role decides, exactly as before.
   */
  private canStop(d: StopList) {
    return Array.isArray(this.model.data?.permissions)
      ? permitted(this.model.data, 'stops.write')
      : d.role === 'manager';
  }
  /** Why stop controls are absent or disabled; null when the manager can send commands. */
  private stopBlocker(d: StopList): { text: string; hide: boolean } | null {
    if (!d.remote_stops.enabled)
      return {
        text: 'Удалённый стоп из кабинета выключен на сервере. Ставьте позиции на стоп на кассе: изменения с кассы появятся здесь, в приложении и киоске.',
        hide: true,
      };
    if (!this.canStop(d))
      return {
        text: 'У вас доступ только для просмотра. Ставить позиции на стоп может управляющий точки.',
        hide: false,
      };
    if (!d.catalog)
      return {
        text: 'Сначала опубликуйте меню: стоп-лист строится по опубликованной версии.',
        hide: false,
      };
    if (!d.remote_stops.edge_ready)
      return {
        text: 'Касса пока не принимает команды стопа из кабинета: кассовый узел не на связи или ещё не обновлён. Поставьте позицию на стоп на кассе.',
        hide: false,
      };
    if (!d.remote_stops.writable) return { text: 'Команды стопа сейчас недоступны.', hide: false };
    return null;
  }
  private stopDialog(item: StopItem, stopped: boolean) {
    const stops = this.stops!;
    const d = dialog(
      stopped ? 'Поставить на стоп' : 'Вернуть в продажу',
      stopped
        ? 'Позиция сразу перестанет продаваться в приложении и киоске. Касса применит стоп в течение нескольких секунд; если касса не ответит за 2 минуты, команда отменится.'
        : 'Позиция вернётся в продажу везде после подтверждения кассы. Если касса не ответит за 2 минуты, команда отменится.',
    );
    d.dataset.testid = 'stop-dialog';
    d.append(el('p', 'stop-dialog-name', stopName(item)));
    let duration: StopDuration = 'manual',
      reason = '';
    if (stopped) {
      const group = el('fieldset', 'stop-durations');
      group.append(el('legend', 'field-label', 'Срок стопа'));
      for (const [value, label] of durations) {
        const option = el('label', 'check'),
          input = el('input');
        input.type = 'radio';
        input.name = 'stop-duration';
        input.value = value;
        input.checked = value === duration;
        input.dataset.testid = 'stop-duration-' + value;
        input.addEventListener('change', () => {
          if (input.checked) duration = value;
        });
        option.append(input, el('span', '', label));
        group.append(option);
      }
      d.append(group);
    }
    d.append(
      field(
        'Причина (необязательно)',
        reason,
        (v) => {
          reason = v;
        },
        {
          id: 'stop-reason',
          max: 300,
          hint: stopped ? 'Например: закончилась курица' : 'Например: поставка пришла',
        },
      ),
    );
    const error = el('p', 'notice error op-form-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const submit = button(
      stopped ? 'Поставить на стоп' : 'Вернуть в продажу',
      async () => {
        submit.disabled = true;
        error.hidden = true;
        try {
          await stops.request(item, { stopped, duration, reason });
          d.close();
          d.remove();
        } catch (e) {
          error.textContent = message(e);
          error.hidden = false;
          submit.disabled = false;
        }
      },
      stopped ? 'button danger' : 'button primary',
      'stop-submit',
    );
    d.append(error, submit);
  }
  private renderStops(content: HTMLElement, d: StopList) {
    const stops = this.stops!;
    if (stops.error) content.append(note(message(stops.error)));
    const a = d.availability;
    // Without a published menu the blue «publish first» notice explains everything; no red alarm.
    if (!a.observed_at && d.catalog)
      content.append(
        notice(
          'Касса ещё не присылала стоп-лист. Пустой список не значит, что всё в продаже.',
          'stop-freshness bad',
          'stop-freshness',
        ),
      );
    else if (!a.fresh)
      content.append(
        notice(
          `Касса не на связи с ${clock(a.observed_at)}. Показан последний полученный стоп-лист; новые команды будут ждать кассу и отменятся через 2 минуты.`,
          'stop-freshness bad',
          'stop-freshness',
        ),
      );
    const blocker = this.stopBlocker(d);
    const p = panel(
      'Стоп-лист точки',
      'Стоп временно убирает позицию из продажи на кассе, в приложении и киоске. Чтобы убрать блюдо из меню насовсем, снимите «Показывать в меню» в разделе «Меню и цены» и опубликуйте меню.',
    );
    p.dataset.testid = 'stoplist-v2';
    p.append(
      stats([
        [
          'На стопе',
          String(d.items.filter((i) => i.sales_blocked).length + d.unknown_stops.length),
        ],
        ['Ждут кассу', String(d.items.filter((i) => i.pending).length)],
        ['Последний обмен с кассой', a.observed_at ? clock(a.observed_at) : '-'],
        ['Меню', d.catalog ? `Версия ${d.catalog.version}` : 'Не опубликовано'],
      ]),
    );
    if (blocker) {
      const n = notice(blocker.text, 'stop-blocker', 'stop-blocker');
      p.append(n);
    }
    const filters = el('div', 'filters stop-filters');
    const search = field(
      'Поиск',
      this.stopQuery,
      (v) => {
        this.stopQuery = v;
        rows();
      },
      { id: 'stop-search', max: 150 },
    );
    search.querySelector('input')!.placeholder = 'Блюдо или вариант';
    filters.append(
      search,
      select(
        'Показать',
        this.stopMode,
        [
          { value: 'all', label: 'Все позиции' },
          { value: 'stopped', label: 'Только на стопе' },
          { value: 'waiting', label: 'Ждут кассу' },
        ],
        (v) => {
          this.stopFilter = v as typeof this.stopFilter;
          rows();
        },
        'stop-filter',
      ),
    );
    p.append(filters);
    if (ui.fixes)
      p.append(
        note(
          'В списке «Все позиции» варианты блюд скрыты, пока они не на стопе. Чтобы найти вариант, введите его название в поиск.',
        ),
      );
    const wrap = el('div', 'table-wrap'),
      t = el('table', 'op-table stop-table'),
      head = el('thead'),
      hr = el('tr'),
      body = el('tbody');
    for (const h of ['Позиция', 'Статус', 'Касса', 'Действие']) hr.append(el('th', '', h));
    head.append(hr);
    body.dataset.testid = 'stop-rows';
    t.append(head, body);
    wrap.append(t);
    p.append(wrap);
    const rows = () => {
      body.replaceChildren();
      const q = this.stopQuery.trim().toLocaleLowerCase();
      const mode = this.stopMode;
      const visible = d.items.filter(
        (i) =>
          (mode === 'all' ||
            (mode === 'stopped' && i.sales_blocked) ||
            (mode === 'waiting' && i.pending)) &&
          (!q || stopName(i).toLocaleLowerCase().includes(q)) &&
          // Audit F20 (with the fixes): options of «Все позиции» show on a search, or when stopped.
          (!ui.fixes ||
            mode !== 'all' ||
            q ||
            i.kind !== 'option' ||
            i.sales_blocked ||
            Boolean(i.pending)),
      );
      for (const item of visible) body.append(this.stopRow(item, d, blocker));
      if (!visible.length) {
        const r = el('tr'),
          td = el(
            'td',
            'op-empty',
            !d.catalog
              ? 'Меню ещё не опубликовано.'
              : ui.fixes && mode === 'stopped' && !q
                ? 'Сейчас на стопе ничего нет. Чтобы поставить позицию на стоп, выберите «Все позиции».'
                : 'По запросу ничего не найдено.',
          );
        td.colSpan = 4;
        r.append(td);
        body.append(r);
      }
    };
    rows();
    content.append(p);
    this.renderAggregatorStops(content, d);
    if (d.unknown_stops.length) {
      const u = panel(
        'На стопе вне опубликованного меню',
        'Позиции, остановленные на кассе, которых нет в текущей публикации. Снять стоп можно на кассе.',
      );
      u.append(
        table(
          ['Позиция', 'Источник', 'До'],
          d.unknown_stops.map((s) => [
            s.name_ru ?? 'Позиция ' + s.variant_id.slice(0, 8),
            stopSource(s.source) || '-',
            s.shift_scoped ? 'Конца смены' : s.expires_at ? clock(s.expires_at) : 'Без срока',
          ]),
        ),
      );
      content.append(u);
    }
  }
  /**
   * Tracker Аг5: Yandex Eda, Glovo and Wolt take no stops from PickChick yet, so the manager repeats
   * each stop of a dish sold there in the aggregator's cabinet. Shown only when such a dish is
   * stopped; the cashier already refuses these dishes for aggregator orders.
   */
  private renderAggregatorStops(content: HTMLElement, d: StopList) {
    const reminders = aggregatorStopReminders(d.items, this.published()?.products ?? []);
    if (!reminders.length) return;
    const p = panel(
      'Поставьте стоп и у агрегаторов',
      'Эти позиции на стопе в PickChick и продаются в Яндекс Еде, Glovo или Wolt. Касса не примет их в заказ агрегатора, но в приложениях агрегаторов они остаются в продаже, пока вы не поставите стоп в их кабинете. Когда снимете стоп здесь, снимите его и там.',
    );
    p.dataset.testid = 'aggregator-stops';
    const label = new Map<string, string>(STOP_AGGREGATORS);
    p.append(
      table(
        ['Позиция', 'Где поставить стоп вручную'],
        reminders.map((r) => [r.name, r.aggregators.map((a) => label.get(a) ?? a).join(', ')]),
      ),
    );
    content.append(p);
  }
  private stopRow(item: StopItem, d: StopList, blocker: { text: string; hide: boolean } | null) {
    const r = el('tr', item.kind === 'option' ? 'stop-option' : 'stop-product');
    r.dataset.testid = 'stop-row-' + item.variant_id;
    const name = el('td');
    name.append(el('strong', '', item.name_ru));
    if (item.kind === 'option')
      name.append(
        el('small', 'muted', `${item.product_name_ru} · ${item.group_name_ru ?? 'Вариант'}`),
      );
    const statusCell = el('td');
    if (!item.listed) statusCell.append(el('span', 'op-badge', 'Скрыта из меню'));
    else if (item.sales_blocked) {
      statusCell.append(el('span', 'op-badge bad', 'На стопе'));
      const until = item.shift_scoped
        ? 'до конца смены'
        : item.expires_at
          ? 'до ' + clock(item.expires_at)
          : item.stopped
            ? 'без срока'
            : '';
      const source = stopSource(item.source);
      const detail = [source && item.stopped ? source : '', until].filter(Boolean).join(' · ');
      if (detail) statusCell.append(el('small', 'muted', detail));
    } else statusCell.append(el('span', 'op-badge good', 'В продаже'));
    const stateCell = el('td');
    const state = stopRowState(item);
    if (state) {
      const s = el('span', 'stop-state ' + state.tone, state.text);
      s.dataset.testid = 'stop-state-' + item.variant_id;
      stateCell.append(s);
      if (state.detail) stateCell.append(el('small', 'muted', state.detail));
    } else stateCell.append(el('span', 'muted stop-none', '-'));
    const actionCell = el('td');
    if (item.listed && !blocker?.hide) {
      const stopped = item.stopped;
      const control = button(
        stopped ? 'Вернуть в продажу' : 'Стоп',
        () => this.stopDialog(item, !stopped),
        stopped ? 'button small' : 'button small danger',
        'stop-toggle-' + item.variant_id,
      );
      control.disabled =
        Boolean(blocker) || Boolean(item.pending) || item.version === null || !this.canStop(d);
      if (item.pending) control.title = 'Команда ждёт подтверждения кассы';
      actionCell.append(control);
    }
    r.append(name, statusCell, stateCell, actionCell);
    return r;
  }
  private options(kind: string) {
    return this.model.entries(kind).map((r) => ({ value: r.id, label: val(r.payload['name']) }));
  }
  private async submit(
    d: HTMLDialogElement,
    command: () => Data,
    reason: string,
    conflict?: () => Promise<string>,
  ) {
    const error = d.querySelector('.op-form-error')!;
    error.textContent = '';
    try {
      const ok = await this.model.execute(command(), reason);
      if (ok) {
        settle(d);
        d.close();
        d.remove();
      } else if (
        conflict &&
        this.model.error instanceof ApiError &&
        this.model.error.code === 'CONFLICT'
      )
        error.textContent = await conflict();
      else error.textContent = message(this.model.error);
    } catch (e) {
      error.textContent = e instanceof Error && !('code' in e) ? e.message : message(e);
    }
    // Review BOUI-R5 (with the fixes): the message is scrolled into the dialog, above the sticky
    // submit button (scroll-margin in audit-fixes.css), so a phone never shows half a sentence.
    if (ui.fixes && error.textContent) error.scrollIntoView?.({ block: 'nearest' });
  }
  /**
   * The reason field, the error line and the submit button of a command dialog. Lane bo-ui:
   * `options` restore and track the reason of a draft and handle a CONFLICT in place (stock).
   */
  private footer(
    d: HTMLDialogElement,
    command: () => Data,
    label = 'Сохранить',
    options: {
      reason?: string;
      onReason?: (value: string) => void;
      conflict?: () => Promise<string>;
    } = {},
  ) {
    let reason = options.reason ?? '';
    // Audit F01 (with the fixes): every command dialog asks before its input is thrown away.
    if (auditFixes(this.model.data) && !isGuarded(d))
      guard(d, { question: 'Закрыть окно? Введённые данные не сохранятся.' });
    d.append(
      field(
        'Причина изменения',
        reason,
        (v) => {
          reason = v;
          options.onReason?.(v);
        },
        { required: true, id: 'op-reason', max: 500 },
      ),
    );
    const error = el('p', 'notice error op-form-error');
    error.setAttribute('role', 'alert');
    d.append(error);
    const save = button(
      label,
      () => void this.submit(d, command, reason, options.conflict),
      'button primary',
      'op-save',
    );
    d.append(save);
  }
  edit(kind: string, record?: Entry) {
    // Audit F01 (with the fixes): the input of a record survives a reload and a forced close.
    const store = auditFixes(this.model.data) ? sessionStore() : null;
    const key = auditFixes(this.model.data)
      ? `${RECORD_DRAFT}:${this.model.actor}:${this.model.branch}:${kind}:${record?.id ?? 'new'}`
      : null;
    const saved = key ? readDraft<RecordDraft>(store, key) : null;
    const restored =
      saved &&
      saved.revision === (record?.revision ?? 0) &&
      saved.payload &&
      typeof saved.payload === 'object'
        ? saved
        : null;
    if (key && saved && !restored) dropDraft(store, key);
    const p = structuredClone(restored?.payload ?? record?.payload ?? defaultPayload(kind)),
      d = dialog(
        record ? recordWords(kind).edit : recordWords(kind).create,
        'Изменения сохраняются для выбранной точки и попадают в журнал аудита.',
      );
    d.dataset.testid = 'op-editor';
    let reason = restored?.reason ?? '';
    const persist = () => {
      if (key)
        writeDraft(store, key, {
          revision: record?.revision ?? 0,
          payload: p,
          reason,
          saved_at: new Date().toISOString(),
        } satisfies RecordDraft);
    };
    if (key) {
      guard(d, {
        question: 'Закрыть окно? Изменения записи не сохранятся.',
        store,
        key,
        dirty: restored !== null,
      });
      if (restored) d.append(restoredNote(restored.saved_at));
      d.addEventListener('input', persist);
      d.addEventListener('change', persist);
    }
    const fields: F[] = [{ key: 'name', label: 'Название' }];
    const stateField: F = {
      key: 'status',
      label: 'Статус',
      type: 'select',
      options: opts(['draft', 'active', 'archived']),
    };
    const dates: F[] = [
      { key: 'schedule.starts_at', label: 'Начало, по Алматы', type: 'date' },
      { key: 'schedule.ends_at', label: 'Окончание, по Алматы', type: 'date' },
    ];
    if (kind === 'ingredient')
      fields.push(
        {
          key: 'unit',
          label: 'Учётная единица',
          type: 'select',
          options: opts(['g', 'ml', 'pcs']),
        },
        { key: 'minimum', label: 'Минимальный запас в учётных единицах' },
        { key: 'active', label: 'Используется', type: 'boolean' },
      );
    if (kind === 'promo' || kind === 'campaign')
      fields.push(
        { key: 'title.ru', label: 'Заголовок на русском' },
        { key: 'title.kk', label: 'Заголовок на казахском' },
        { key: 'body.ru', label: 'Текст на русском', type: 'textarea' },
        { key: 'body.kk', label: 'Текст на казахском', type: 'textarea' },
        ...dates,
      );
    if (kind === 'promo')
      fields.push(stateField, {
        key: 'image_asset_key',
        label: 'Изображение',
        type: 'select',
        options: [
          { value: 'logo', label: 'Логотип' },
          ...Array.from({ length: 24 }, (_, i) => i)
            .filter((i) => i !== 3 && i !== 21)
            .map((i) => ({
              value: 'i' + i,
              label: 'Фото меню ' + (i + 1),
            })),
        ],
      });
    if (kind === 'game')
      fields.push(
        {
          key: 'template',
          label: 'Игра',
          type: 'select',
          options: [
            { value: 'pick-run', label: 'PICK RUN' },
            { value: 'pick-man', label: 'PICK MAN' },
            { value: 'pick-blocks', label: 'PICK BLOCKS' },
          ],
        },
        { key: 'enabled', label: 'Доступна', type: 'boolean' },
        { key: 'daily_attempts', label: 'Попыток в день', type: 'number' },
        ...dates,
      );
    if (kind === 'campaign')
      fields.push(
        {
          key: 'segment',
          label: 'Сегмент',
          type: 'select',
          options: opts(['all_consented', 'repeat', 'inactive_30d']),
        },
        { key: 'daily_limit', label: 'Дневной лимит', type: 'number' },
        { ...stateField, options: opts(['draft', 'ready', 'archived']) },
      );
    const orders = [...(this.model.data?.orders ?? []), ...(this.model.data?.pos ?? [])].map(
      (o) => ({
        value: String(o['id']),
        label:
          (o['display_number'] ? '№' + String(o['display_number']) : 'Без номера') +
          ' · ' +
          date(o['created_at']) +
          ' · ' +
          amount(o['total_minor']),
      }),
    );
    if (kind === 'ticket')
      fields.push(
        { key: 'order_id', label: 'Заказ', type: 'select', options: orders, nullable: true },
        { key: 'category', label: 'Тип', type: 'select', options: opts(['question', 'complaint']) },
        {
          key: 'priority',
          label: 'Приоритет',
          type: 'select',
          options: opts(['normal', 'urgent']),
        },
        {
          key: 'assignee_id',
          label: 'Ответственный',
          type: 'select',
          options: this.options('employee'),
          nullable: true,
        },
        { key: 'due_at', label: 'Ответить до, по Алматы', type: 'date', nullable: true },
        {
          key: 'status',
          label: 'Статус',
          type: 'select',
          options: opts(['new', 'in_progress', 'resolved', 'closed']),
        },
        { key: 'description', label: 'Описание', type: 'textarea' },
        { key: 'resolution', label: 'Результат работы', type: 'textarea' },
      );
    if (kind === 'review')
      fields.push(
        { key: 'order_id', label: 'Заказ', type: 'select', options: orders },
        { key: 'stars', label: 'Оценка от 1 до 5', type: 'number' },
        { key: 'text', label: 'Текст отзыва', type: 'textarea' },
        { key: 'status', label: 'Статус', type: 'select', options: opts(['new', 'reviewed']) },
        { key: 'internal_note', label: 'Внутренняя заметка', type: 'textarea' },
      );
    if (kind === 'station')
      fields.push(
        {
          key: 'role',
          label: 'Роль станции',
          type: 'select',
          options: opts(['prep', 'assembly', 'drinks', 'handoff']),
        },
        {
          key: 'device_id',
          label: 'Экран',
          type: 'select',
          options: (this.model.data?.devices ?? [])
            .filter((v) => ['kitchen', 'display'].includes(String(v['kind'])))
            .map((v) => ({ value: String(v['id']), label: String(v['name']) })),
          nullable: true,
        },
        { key: 'target_seconds', label: 'Норма, секунд', type: 'number' },
        { key: 'active', label: 'Активна', type: 'boolean' },
        ...this.edgeStationField(p),
      );
    if (kind === 'employee')
      fields.push(
        {
          key: 'role',
          label: 'Роль в журнале смен',
          type: 'select',
          options: opts(['manager', 'cashier', 'cook', 'assembler']),
        },
        { key: 'active', label: 'Работает', type: 'boolean' },
        { key: 'note', label: 'Примечание', type: 'textarea' },
      );
    if (kind === 'shift')
      fields.push(
        {
          key: 'employee_id',
          label: 'Ответственный',
          type: 'select',
          options: this.options('employee'),
        },
        { key: 'opened_at', label: 'Открыта, по Алматы', type: 'date' },
        { key: 'closed_at', label: 'Закрыта, по Алматы', type: 'date', nullable: true },
        { key: 'opening_cash_minor', label: 'Наличность на начало, ₸', type: 'money' },
        {
          key: 'closing_cash_minor',
          label: 'Наличность при закрытии, ₸',
          type: 'money',
          nullable: true,
        },
        { key: 'note', label: 'Примечание', type: 'textarea' },
      );
    if (kind === 'recipe')
      fields.push(
        {
          key: 'product_id',
          label: 'Блюдо меню',
          type: 'select',
          options: (this.catalog()?.products ?? []).map((v) => ({ value: v.id, label: v.name.ru })),
        },
        {
          key: 'output_ingredient_id',
          label: 'Выход полуфабриката (если нужен)',
          type: 'select',
          options: this.options('ingredient'),
          nullable: true,
        },
        { key: 'yield_quantity', label: 'Выход полуфабриката в учётных единицах' },
      );
    const form = el('div', 'form-grid');
    for (const f of fields) {
      const v = get(p, f.key);
      const testId = 'op-' + f.key.replaceAll('.', '-');
      if (
        p['source'] === 'mobile_test' &&
        ['order_id', 'stars', 'text', 'description'].includes(f.key)
      ) {
        const readOnly = el('div', 'field');
        readOnly.append(el('label', '', f.label), el('p', '', String(v ?? '-')));
        form.append(readOnly);
        continue;
      }

      if (f.type === 'boolean') {
        form.append(check(f.label, Boolean(v), (n) => put(p, f.key, n), testId));
        continue;
      }
      if (f.type === 'select') {
        const options = f.nullable
          ? [{ value: '', label: 'Не задано' }, ...f.options!]
          : f.options!;
        if (!v && !f.nullable && options[0]) put(p, f.key, options[0].value);
        form.append(
          select(
            f.label,
            String(get(p, f.key) ?? ''),
            options,
            (n) => put(p, f.key, f.nullable && !n ? null : n),
            testId,
          ),
        );
        continue;
      }
      let value = String(v ?? '');
      if (f.type === 'date' && v)
        value = new Date(new Date(String(v)).getTime() + 5 * 3600000).toISOString().slice(0, 16);
      if (f.type === 'money' && v !== null)
        value =
          (BigInt(String(v ?? 0)) / 100n).toString() +
          '.' +
          (BigInt(String(v ?? 0)) % 100n).toString().padStart(2, '0');
      form.append(
        field(
          f.label,
          value,
          (n) => {
            let value: unknown = n;
            if (f.nullable && !n) value = null;
            else if (f.type === 'number') value = Number(n);
            else if (f.type === 'date')
              value = n
                ? Number.isFinite(Date.parse(n + ':00+05:00'))
                  ? new Date(n + ':00+05:00').toISOString()
                  : n
                : null;
            else if (f.type === 'money') {
              const m = n.replace(',', '.').match(/^(\d+)(?:\.(\d{1,2}))?$/);
              value = m
                ? (BigInt(m[1]!) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'))).toString()
                : n;
            }
            put(p, f.key, value);
          },
          {
            id: testId,
            multiline: f.type === 'textarea',
            type: f.type === 'date' ? 'datetime-local' : f.type === 'number' ? 'number' : 'text',
          },
        ),
      );
    }
    d.append(form);
    if (kind === 'promo') {
      const box = el('div', 'op-checks');
      for (const channel of ['mobile', 'kiosk', 'display'])
        box.append(
          check(status(channel), (p['channels'] as string[]).includes(channel), (on) => {
            p['channels'] = on
              ? [...(p['channels'] as string[]), channel]
              : (p['channels'] as string[]).filter((v) => v !== channel);
          }),
        );
      d.append(box);
    }
    if (kind === 'station') {
      const box = el('div', 'op-checks');
      for (const product of this.catalog()?.products ?? [])
        box.append(
          check(product.name.ru, (p['product_ids'] as string[]).includes(product.id), (on) => {
            p['product_ids'] = on
              ? [...(p['product_ids'] as string[]), product.id]
              : (p['product_ids'] as string[]).filter((v) => v !== product.id);
          }),
        );
      d.append(el('h3', '', 'Позиции станции'), box);
    }
    if (kind === 'recipe') {
      const lines = p['lines'] as Data[],
        wrap = el('div');
      const draw = () => {
        wrap.replaceChildren();
        for (const [i, line] of lines.entries()) {
          const row = el('div', 'op-line');
          row.append(
            select('Ингредиент', String(line['ingredient_id']), this.options('ingredient'), (v) => {
              line['ingredient_id'] = v;
            }),
            field('Количество в учётных единицах', String(line['quantity']), (v) => {
              line['quantity'] = v;
            }),
            button(
              'Убрать',
              () => {
                lines.splice(i, 1);
                draw();
              },
              'button subtle',
            ),
          );
          wrap.append(row);
        }
      };
      draw();
      d.append(
        el('h3', '', 'Состав на одну порцию / выпуск'),
        wrap,
        button('Добавить ингредиент', () => {
          lines.push({ ingredient_id: this.options('ingredient')[0]?.value ?? '', quantity: '1' });
          draw();
        }),
      );
    }
    // Stock P1: the quick waste tile of an ingredient (design-backoffice 5 «Остатки»). Without
    // the capability the field is not shown and the payload is left as it is.
    let tile: { label: string; quantity: string } | null = null;
    if (kind === 'ingredient' && stockP1(this.model.data)) {
      const q =
        p['quick_waste'] && typeof p['quick_waste'] === 'object' ? object(p['quick_waste']) : {};
      const typed = {
        label: typeof q['label'] === 'string' ? q['label'] : '',
        quantity: typeof q['quantity'] === 'string' ? q['quantity'] : '',
      };
      tile = typed;
      // The draft keeps the fields as typed; the save checks them (quickWasteField).
      const keep = () => {
        if (typed.label || typed.quantity) p['quick_waste'] = { ...typed };
        else delete p['quick_waste'];
      };
      const unit = status(p['unit']);
      const box = el('div', 'form-grid');
      box.append(
        field(
          'Название плитки',
          typed.label,
          (v) => {
            typed.label = v;
            keep();
          },
          { id: 'op-quick-waste-label', max: 40, hint: 'Например, «Фингерсы из шкафа».' },
        ),
        field(
          'Количество за одно нажатие',
          typed.quantity,
          (v) => {
            typed.quantity = v;
            keep();
          },
          {
            id: 'op-quick-waste-quantity',
            hint: `Целое число в учётной единице ингредиента (${unit}).`,
          },
        ),
      );
      d.append(
        el('h3', '', 'Плитка быстрого списания'),
        note(
          'Необязательно. Плитка появится в окне «Списание»: одно нажатие добавит это количество. Оставьте оба поля пустыми, чтобы убрать плитку.',
        ),
        box,
      );
      // Step 8: the closing count of the key positions (Ск7) and the group of the position.
      const count = el('div', 'form-grid');
      count.append(
        check(
          'Считать каждый день (подсчёт на закрытии)',
          p['count_daily'] === true,
          (on) => {
            if (on) p['count_daily'] = true;
            else delete p['count_daily'];
          },
          'op-count-daily',
        ),
        select(
          'Группа',
          typeof p['group'] === 'string' ? p['group'] : '',
          [{ value: '', label: 'Не задана' }, ...INGREDIENT_GROUP_OPTIONS],
          (value) => {
            if (value) p['group'] = value;
            else delete p['group'];
          },
          'op-ingredient-group',
        ),
      );
      d.append(
        el('h3', '', 'Подсчёт на закрытии'),
        note(
          'Отмеченные позиции попадают в «Подсчёт на закрытии» в «Остатках», а смена менеджера при закрытии проверяет, что их посчитали.',
        ),
        count,
      );
    }
    // Lane bo-ui2 step 4: where the position comes from (with «Закупки») and «Мясо» (with the
    // stock reports). Without the capability the fields are not shown and stay as stored.
    const reorderFields =
      kind === 'ingredient' &&
      (stockReportsAvailable(this.model.data) || supplyAvailable(this.model.data));
    if (reorderFields) {
      const box = el('div', 'form-grid');
      if (supplyAvailable(this.model.data))
        box.append(
          select(
            'Откуда обычно приходит',
            typeof p['supply_kind'] === 'string' ? p['supply_kind'] : '',
            [
              { value: '', label: 'Не задано' },
              ...Object.entries(SUPPLY_KIND_LABELS).map(([value, label]) => ({ value, label })),
            ],
            (value) => {
              if (value) p['supply_kind'] = value;
              else delete p['supply_kind'];
            },
            'op-supply-kind',
          ),
        );
      if (stockReportsAvailable(this.model.data))
        box.append(
          check(
            'Мясо: заказывать на 3 дня среднего расхода',
            p['meat'] === true,
            (on) => {
              if (on) p['meat'] = true;
              else delete p['meat'];
            },
            'op-meat',
          ),
        );
      d.append(
        el('h3', '', 'Заказ'),
        note(
          'Во вкладке «К заказу» цель позиции - её минимальный запас. Для мяса цель - 3 дня среднего расхода, но не меньше минимума. «Откуда обычно приходит» подставляется в заявку.',
        ),
        box,
      );
    }
    // Stock P1 (step 8): how the automatic consumption treats the output of this recipe.
    if (kind === 'recipe' && stockP1(this.model.data)) {
      const policy = el('div', 'form-grid');
      policy.append(
        select(
          'Выход техкарты при продаже',
          typeof p['stock_policy'] === 'string' ? p['stock_policy'] : '',
          [...RECIPE_POLICY_OPTIONS],
          (value) => {
            if (value) p['stock_policy'] = value;
            else delete p['stock_policy'];
          },
          'op-stock-policy',
        ),
      );
      d.append(
        el('h3', '', 'Списание по продажам'),
        note(
          'Только для техкарт с выходом полуфабриката. «Раскладывать на сырьё» - при продаже списывается сырьё из состава, «Производство» по такой техкарте недоступно. «Списывать сам выход» - заготовку делают партиями через «Производство», а продажа списывает готовый выход со склада.',
        ),
        policy,
      );
    }
    if (kind === 'campaign')
      d.append(note('Кампания сохранится как черновик. Отправка уведомлений появится позже.'));
    if (kind === 'game') d.append(note('Награды за игру пока не начисляются.'));
    if (kind === 'station')
      d.append(
        note(
          this.stationPlan()?.enabled
            ? 'Публикация создаёт новую версию плана для кассы. Применённой она считается только после подтверждения кассы, статус - на странице станций.'
            : 'Публикация сохраняет план. Применение на локальной кухне требует подтверждения устройства.',
        ),
      );
    this.footer(
      d,
      () => {
        if (tile) {
          const value = quickWasteField(tile.label, tile.quantity);
          if (value) p['quick_waste'] = value;
          else delete p['quick_waste'];
        }
        // stock_policy belongs to a recipe with an output (the server refuses it on a menu one).
        if (kind === 'recipe' && !p['output_ingredient_id']) delete p['stock_policy'];
        return {
          type: 'save',
          kind,
          id: record?.id ?? crypto.randomUUID(),
          expected_revision: record?.revision ?? 0,
          payload: p,
        };
      },
      'Сохранить',
      key
        ? {
            reason,
            onReason: (value) => {
              reason = value;
              persist();
            },
          }
        : {},
    );
  }
  /**
   * Binding of a back-office station to a kitchen station the cashier reported. Shown only when
   * the server delivers plans and the cashier reported its stations, so older servers never
   * receive the new field. Only prep and assembly stations exist in the cashier kitchen.
   */
  private edgeStationField(p: Data): F[] {
    const plan = this.stationPlan();
    const stations = plan?.available ? (plan.edge?.stations ?? []) : [];
    if (!stations.length) return [];
    const options = stations.map((s) => ({
      value: s.id,
      label: `${s.name} (${status(s.kind)})`,
    }));
    const current = p['edge_station_id'];
    if (typeof current === 'string' && !options.some((o) => o.value === current))
      options.push({ value: current, label: 'Станция, которой больше нет на кассе' });
    return [
      {
        key: 'edge_station_id',
        label: 'Станция кухни на кассе (только приготовление и сборка)',
        type: 'select',
        options,
        nullable: true,
      },
    ];
  }
  /** Station plan delivery state; null for a server that does not report it (old API). */
  private stationPlan(): StationPlanStatus | null {
    try {
      return stationPlanStatus(this.model.data?.station_plan);
    } catch {
      return null;
    }
  }
  private stationPlanPanel(plan: StationPlanStatus) {
    const summary = stationPlanSummary(plan);
    const writable = permitted(this.model.data, 'records.write') && summary.canDeliver;
    const p = panel(
      'Доставка плана на кассу',
      'Какую версию плана касса получила и подтвердила.',
      writable
        ? [
            button(
              'Отправить план на кассу',
              () =>
                this.confirm(
                  'Отправить план на кассу',
                  'Касса получит текущий опубликованный состав станций. Если план не менялся с прошлой отправки, новая версия не создаётся.',
                  { type: 'deliver_station_plan' },
                  'Отправить план',
                ),
              'button subtle',
              'station-plan-deliver',
            ),
          ]
        : [],
    );
    p.dataset.testid = 'station-plan-panel';
    const latest = plan.latest;
    p.append(
      stats([
        latest
          ? ['Последняя опубликованная версия', String(latest.version), date(latest.published_at)]
          : ['Последняя опубликованная версия', 'Ещё не было'],
        [
          'Подтверждено кассой',
          summary.edgeVersion === null ? '-' : String(summary.edgeVersion),
          plan.edge
            ? 'Касса на связи: ' + date(plan.edge.observed_at)
            : 'Касса ещё не выходила на связь',
        ],
      ]),
      notice(
        `${summary.title}. ${summary.detail}`,
        summary.tone === 'bad' ? 'station-plan error bad' : 'station-plan',
        'station-plan-state',
      ),
    );
    if (plan.plans.length)
      p.append(
        table(
          ['Версия', 'Опубликована', 'Станций', 'Состояние', 'Причина', 'Ответ кассы'],
          plan.plans.map((v) => [
            String(v.version),
            date(v.published_at),
            String(v.stations),
            STATION_PLAN_STATE_LABELS[v.state],
            stationPlanReason(v) || '-',
            date(v.answered_at),
          ]),
        ),
      );
    return p;
  }
  private confirm(title: string, detail: string, command: Data, action = 'Подтвердить') {
    const d = dialog(title, detail);
    this.footer(d, () => command, action);
  }
  private revokeDevice(device: Data) {
    if (['edge', 'kiosk'].includes(String(device['kind']))) return;
    const name = String(device['name']);
    const d = dialog(
      'Отключить устройство',
      `${name}. Новые запросы этого устройства будут запрещены.`,
    );
    let confirmation = '';
    d.append(
      field(
        'Введите название устройства',
        '',
        (value) => {
          confirmation = value;
        },
        {
          id: 'device-confirm-name',
          required: true,
          max: 200,
          hint: name,
        },
      ),
    );
    this.footer(
      d,
      () => {
        if (confirmation.trim() !== name)
          throw new Error('Введите название устройства точно как указано.');
        return { type: 'revoke_device', id: device['id'], confirm_name: confirmation.trim() };
      },
      'Отключить устройство',
    );
  }
  private restoreReviews() {
    const branch = this.model.branch;
    if (!branch) return;
    const writable = permitted(this.model.data, 'restore_reviews.write');
    const path = `branches/${branch}/restore-reviews`;
    const d = dialog(
      'Проверка после восстановления кассы',
      'Здесь сохранены расхождения с историей сервера. Проверка не меняет оплату, выдачу или статус заказа. Продолжение приготовления подтверждается отдельно на кухне.',
    );
    const body = el('div');
    d.append(body);
    const load = async (after?: string) => {
      body.replaceChildren(note('Загружаем расхождения...'));
      try {
        const data = object(await this.model.api(path + (after ? '?after=' + after : '')));
        if (!d.isConnected) return;
        if (data['installed'] !== true) {
          body.replaceChildren(note('Проверка восстановления ещё не включена на сервере.'));
          return;
        }
        if (!Array.isArray(data['items'])) throw new Error('INVALID_RESPONSE');
        const rows = data['items'].map(object);
        body.replaceChildren(
          table(
            ['Заказ', 'История сервера', 'После восстановления', 'Проверка'],
            rows.map((row) => {
              const action = el('div');
              if (row['reviewed_at'])
                action.append(
                  note(
                    'Проверено ' +
                      date(row['reviewed_at']) +
                      (row['reviewer_name'] ? ', ' + val(row['reviewer_name']) : '') +
                      ': ' +
                      val(row['review_reason']),
                  ),
                );
              else if (writable)
                action.append(
                  button('Проверить', () => {
                    const form = dialog(
                      'Проверить заказ №' + val(row['display_number']),
                      'Сверьте заказ с кухней и кассой. Запишите результат и дальнейшие действия. История сервера сохранится.',
                    );
                    let reason = '',
                      sent: Data | null = null;
                    const input = field(
                      'Результат проверки',
                      reason,
                      (v) => {
                        reason = v;
                      },
                      { required: true, max: 500 },
                    );
                    const feedback = note('');
                    const save = button(
                      'Сохранить проверку',
                      async () => {
                        if (!sent && reason.trim().length < 3) {
                          feedback.textContent = 'Опишите результат проверки, минимум 3 символа.';
                          return;
                        }
                        sent ??= {
                          commandId: crypto.randomUUID(),
                          eventId: row['event_id'],
                          expectedVersion: 1,
                          reason: reason.trim(),
                        };
                        save.disabled = true;
                        input.querySelectorAll('input,textarea').forEach((el) => {
                          (el as HTMLInputElement).disabled = true;
                        });
                        try {
                          await this.model.api(path, { method: 'POST', body: sent });
                          form.close();
                          await load(after);
                        } catch {
                          feedback.textContent =
                            'Сохранение не подтверждено. Повторите запрос или закройте окно и обновите список, чтобы проверить результат.';
                          save.textContent = 'Повторить тот же запрос';
                        } finally {
                          save.disabled = false;
                        }
                      },
                      'button primary',
                    );
                    form.append(input, feedback, save);
                  }),
                );
              else action.append(note('Ожидает управляющего'));
              return [
                '№' + val(row['display_number']),
                status(row['canonical_state']),
                status(row['observed_state']),
                action,
              ];
            }),
          ),
        );
        if (!rows.length) body.append(note('Расхождений на этой странице нет.'));
        body.append(button('Обновить', () => void load(after)));
        if (after) body.append(button('В начало', () => void load()));
        if (typeof data['next'] === 'string')
          body.append(button('Следующие', () => void load(String(data['next']))));
      } catch {
        body.replaceChildren(
          notice('Не удалось загрузить расхождения. Проверьте соединение и повторите.', 'bad'),
          button('Повторить', () => void load(after)),
        );
      }
    };
    void load();
  }
  /**
   * Video of the app storefront (owner request 15.11.2026): the current video, upload of a new
   * MP4 in parts (the portal takes at most 300 KB per request), choose one or return the
   * built-in video. The app checks the content every minute and when it opens.
   */
  private splashPanel() {
    const branch = this.model.branch ?? '';
    const writable = permitted(this.model.data, 'records.write');
    const p = panel(
      'Видео на главном экране приложения',
      'Видео над меню в приложении. Выбранное видео гости увидят в течение минуты, в версиях приложения новее сборки 37.',
    );
    p.dataset.testid = 'splash-panel';
    const data = this.splashData?.branch === branch ? this.splashData.value : null;
    if (!data) {
      if (this.splashBusy !== 'load') {
        this.splashBusy = 'load';
        void this.model
          .api(`branches/${branch}/splash`)
          .then((value) => {
            this.splashData = { branch, value: object(value) };
          })
          .catch(() => {
            this.splashData = { branch, value: { error: true } };
          })
          .finally(() => {
            this.splashBusy = '';
            this.model.changed();
          });
      }
      p.append(note('Загружается...'));
      return p;
    }
    if (data['error']) {
      p.append(notice('Не удалось загрузить настройки видео. Нажмите «Обновить».', 'bad'));
      this.splashData = null;
      return p;
    }
    const videos = (data['videos'] as Data[] | undefined) ?? [];
    const current = videos.find((v) => v['id'] === data['current']);
    const status = el('p', 'muted', this.splashStatus);
    status.setAttribute('aria-live', 'polite');
    status.dataset.testid = 'splash-status';
    p.append(
      el(
        'p',
        '',
        current
          ? `Сейчас: своё видео от ${date(current['created_at'])}, ${mb(current['size'])}.`
          : 'Сейчас: видео, встроенное в приложение.',
      ),
    );
    const choose = (video: string | null, label: string) => {
      const d = dialog(
        label,
        video
          ? 'Это видео увидят все гости приложения.'
          : 'Приложение покажет своё встроенное видео.',
      );
      let reason = '';
      d.append(
        field('Причина изменения', reason, (v) => (reason = v), {
          required: true,
          id: 'op-reason',
          max: 500,
        }),
      );
      const error = el('p', 'notice error op-form-error');
      error.setAttribute('role', 'alert');
      d.append(
        error,
        button(
          'Подтвердить',
          () =>
            void this.model
              .api(`branches/${branch}/splash`, {
                method: 'POST',
                body: { video_id: video, reason: reason.trim() },
              })
              .then((value) => {
                this.splashData = { branch, value: object(value) };
                this.splashStatus = '';
                d.close();
                d.remove();
                this.model.changed();
              })
              .catch(
                (e) =>
                  (error.textContent = reason.trim() ? message(e) : 'Укажите причину изменения.'),
              ),
          'button primary',
          'op-save',
        ),
      );
    };
    if (writable) {
      const input = Object.assign(el('input'), { type: 'file', accept: 'video/mp4,.mp4' });
      input.dataset.testid = 'splash-file';
      input.addEventListener('change', () => {
        const file = input.files?.[0];
        if (file) void this.uploadSplash(branch, file, status);
      });
      const pick = el('label', 'field');
      pick.append(
        el('span', '', 'Новое видео: MP4 до 25 МБ, лучше вертикальное, без звука'),
        input,
      );
      p.append(pick, status);
      if (current)
        p.append(
          button(
            'Вернуть встроенное видео',
            () => choose(null, 'Вернуть встроенное видео'),
            'button subtle',
            'splash-reset',
          ),
        );
    }
    const rows = videos.map((v) => {
      const actions = el('div', 'op-actions');
      if (writable && v['id'] !== data['current'])
        actions.append(
          button(
            'Показывать',
            () => choose(String(v['id']), 'Показывать это видео'),
            'button subtle',
            `splash-use-${String(v['id'])}`,
          ),
        );
      return [
        date(v['created_at']),
        mb(v['size']),
        v['id'] === data['current'] ? badge('active') : 'Не показывается',
        actions,
      ];
    });
    if (rows.length) p.append(table(['Загружено', 'Размер', 'В приложении', 'Действия'], rows));
    return p;
  }
  private async uploadSplash(branch: string, file: File, status: HTMLElement) {
    const say = (text: string) => {
      this.splashStatus = text;
      const live = document.querySelector('[data-testid=splash-status]');
      if (live) live.textContent = text;
      else status.textContent = text;
    };
    const limits = object(this.splashData?.value['limits'] ?? {});
    const max = Number(limits['max_bytes'] ?? 25 * 1024 * 1024);
    const part = Number(limits['part_bytes'] ?? 256 * 1024);
    if (!/\.mp4$/i.test(file.name) && file.type !== 'video/mp4') return void say('Нужен файл MP4.');
    if (file.size < 1024 || file.size > max) return void say('Файл должен быть не больше 25 МБ.');
    if (!this.splashPart) return void say('Загрузка недоступна.');
    try {
      say('Подготовка...');
      const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      const sha = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
      const upload = crypto.randomUUID();
      const parts = Math.ceil(file.size / part);
      for (let i = 0; i < parts; i++) {
        say(`Загружается ${Math.round((i / parts) * 100)}%`);
        const bytes = file.slice(i * part, Math.min(file.size, (i + 1) * part));
        // One retry per part: a short Wi-Fi drop should not cost the whole upload.
        await this.splashPart(upload, i, file.size, sha, bytes).catch(() =>
          this.splashPart!(upload, i, file.size, sha, bytes),
        );
      }
      say('Проверка видео...');
      await this.model.api(`branches/${branch}/splash/uploads/${upload}/finish`, {
        method: 'POST',
        body: {},
      });
      this.splashData = null;
      say('Видео загружено. Нажмите «Показывать», чтобы гости его увидели.');
      this.model.changed();
    } catch (e) {
      say(message(e));
    }
  }
  /**
   * Owner 15.11.2026: every game of the app is listed even before anything is saved for it; its
   * name and cover can be changed and the game hidden. One save publishes at once: the app reads
   * published content every minute and when it opens. App Store build 37 only honours «Скрыть»
   * for Pick Blocks and Pick Man; names, covers and Magic Sort reach the app with the next build.
   */
  private gamesPanel() {
    const writable = permitted(this.model.data, 'records.write');
    const p = panel(
      'Игры в приложении',
      'Название, обложка и показ каждой игры. Изменение попадает в приложение в течение минуты.',
    );
    const rows = APP_GAMES.map((game) => {
      const record = this.model
        .entries('game')
        .find((r) => r.payload['template'] === game.template);
      const pub = this.model.data?.publications.find((v) => v['record_id'] === record?.id);
      const payload = record?.payload;
      const title = (payload?.['title'] as { ru?: string } | undefined)?.ru || game.name;
      const cover = payload?.['cover'] as { sha256: string } | undefined;
      const shown = payload ? payload['enabled'] === true : true;
      const published = !record || pub?.['revision'] === record.revision;
      const picture = cover
        ? Object.assign(el('img', 'game-cover'), {
            src: this.media?.url(cover.sha256) ?? '',
            alt: `${title}: обложка`,
          })
        : el('span', 'muted', 'Обложка из приложения');
      const actions = el('div', 'op-actions');
      if (writable)
        actions.append(
          button(
            'Изменить',
            () => this.editGame(game, record),
            'button subtle',
            `game-edit-${game.template}`,
          ),
          button(
            shown ? 'Скрыть' : 'Показать',
            () => this.editGame(game, record, { enabled: !shown }),
            'button subtle',
            `game-toggle-${game.template}`,
          ),
        );
      return [
        picture,
        title,
        !published ? badge('Не опубликовано') : shown ? 'Показывается' : 'Скрыта',
        actions,
      ];
    });
    p.append(
      table(['Обложка', 'Название', 'В приложении', 'Действия'], rows),
      note(
        'Скрыть Pick Blocks и Pick Man можно уже сейчас. Новые названия, обложки и управление Magic Sort заработают после следующего обновления приложения в App Store и Google Play. Награды за игры пока не начисляются.',
      ),
    );
    return p;
  }
  /** Save and publish one game (owner 15.11.2026); `quick` only flips «Показывать» after a reason. */
  private editGame(game: (typeof APP_GAMES)[number], record?: Entry, quick?: { enabled: boolean }) {
    const base: Data = structuredClone(
      record?.payload ?? {
        name: game.name,
        template: game.template,
        enabled: true,
        daily_attempts: 5,
        reward_chiki: '0',
        // A game stays until it is hidden: the window is open-ended, not the 30 days of a promo.
        schedule: { starts_at: new Date(Date.now() - 60000).toISOString(), ends_at: GAME_OPEN_END },
      },
    );
    const next = base as Data & {
      title?: { ru: string; kk: string };
      cover?: { asset_id: string; sha256: string };
    };
    if (quick) next['enabled'] = quick.enabled;
    const d = dialog(
      quick ? (quick.enabled ? `Показать ${game.name}` : `Скрыть ${game.name}`) : game.name,
      quick
        ? quick.enabled
          ? 'Игра снова появится в приложении.'
          : 'Игра пропадёт из приложения, рекорды игроков сохранятся.'
        : 'Пустое название - приложение покажет своё. Без обложки приложение покажет встроенную.',
    );
    d.dataset.testid = 'game-editor';
    const title = { ru: next.title?.ru ?? '', kk: next.title?.kk ?? '' };
    if (!quick) {
      d.append(
        field('Название RU', title.ru, (v) => (title.ru = v), { id: 'game-title-ru', max: 200 }),
        field('Название KZ', title.kk, (v) => (title.kk = v), { id: 'game-title-kk', max: 200 }),
        check(
          'Показывать в приложении',
          next['enabled'] === true,
          (v) => (next['enabled'] = v),
          'game-enabled',
        ),
      );
      const preview = el('div', 'game-cover-preview');
      const status = el('p', 'muted');
      status.setAttribute('aria-live', 'polite');
      const show = () => {
        preview.replaceChildren(
          next.cover
            ? Object.assign(el('img', 'game-cover'), {
                src: this.media?.url(next.cover.sha256) ?? '',
                alt: 'Обложка',
              })
            : el('span', 'muted', 'Обложка из приложения'),
        );
      };
      show();
      const input = Object.assign(el('input'), {
        type: 'file',
        accept: 'image/jpeg,image/png,image/webp,image/heic,.heic,.heif',
      });
      input.dataset.testid = 'game-cover-file';
      input.addEventListener('change', () => {
        const file = input.files?.[0];
        if (!file || !this.media) return;
        status.textContent = 'Загружается...';
        void preparePhoto(file)
          .then((blob) =>
            this.media!.upload(
              blob,
              (f) => (status.textContent = `Загружается ${Math.round(f * 100)}%`),
            ),
          )
          .then((asset) => {
            next.cover = asset.image;
            status.textContent = 'Обложка загружена. Сохраните, чтобы она попала в приложение.';
            show();
          })
          .catch((e) => (status.textContent = message(e)));
      });
      const cover = el('div', 'field');
      cover.append(el('span', '', 'Обложка, лучше горизонтальная 16:9'), preview);
      if (this.media) cover.append(input);
      else cover.append(note('Загрузка фото на этой точке выключена.'));
      cover.append(
        button(
          'Вернуть обложку из приложения',
          () => {
            delete next.cover;
            show();
          },
          'button subtle',
          'game-cover-reset',
        ),
        status,
      );
      d.append(cover);
    }
    let reason = '';
    d.append(
      field('Причина изменения', reason, (v) => (reason = v), {
        required: true,
        id: 'op-reason',
        max: 500,
      }),
    );
    const error = el('p', 'notice error op-form-error');
    error.setAttribute('role', 'alert');
    const id = record?.id ?? crypto.randomUUID();
    const save = button(
      quick ? 'Подтвердить' : 'Сохранить и опубликовать',
      () =>
        void (async () => {
          error.textContent = '';
          if (!quick) {
            if (title.ru.trim() || title.kk.trim())
              next.title = { ru: title.ru.trim() || game.name, kk: title.kk.trim() };
            else delete next.title;
          }
          try {
            if (!reason.trim()) throw new Error('Укажите причину изменения.');
            const saved = await this.model.execute(
              {
                type: 'save',
                kind: 'game',
                id,
                payload: next,
                expected_revision: record?.revision ?? 0,
              },
              reason.trim(),
            );
            if (!saved) return void (error.textContent = message(this.model.error));
            const fresh = this.model.entries('game').find((r) => r.id === id);
            if (!fresh) return void (error.textContent = message(this.model.error));
            const ok = await this.model.execute(
              { type: 'publish', kind: 'game', id, expected_revision: fresh.revision },
              reason.trim(),
            );
            if (!ok)
              return void (error.textContent =
                'Сохранено, но не опубликовано: ' + message(this.model.error));
            d.close();
            d.remove();
          } catch (e) {
            error.textContent = e instanceof Error && !('code' in e) ? e.message : message(e);
          }
        })(),
      'button primary',
      'op-save',
    );
    d.append(error, save);
  }
  private records(
    kind: string,
    title: string,
    fields: [string, (p: Data) => string | Node][],
    sub = '',
    order?: (a: Entry, b: Entry) => number,
    readOnly = false,
  ) {
    // Бухгалтер-калькулятор (28.11): ingredients and recipes have their own right when listed.
    const writable =
        !readOnly &&
        (permitted(this.model.data, 'records.write') ||
          ((kind === 'ingredient' || kind === 'recipe') &&
            permitted(this.model.data, 'stock_records.write'))),
      p = panel(
        title,
        sub,
        writable
          ? [
              button(
                recordWords(kind).add,
                () => this.edit(kind),
                'button primary',
                'op-add-' + kind,
              ),
            ]
          : [],
      );
    const entries = this.model.entries(kind);
    const rows = (order ? [...entries].sort(order) : entries).map((r) => {
      const actions = el('div', 'op-actions');
      if (writable)
        actions.append(
          button('Изменить', () => this.edit(kind, r), 'button subtle', 'op-edit-' + r.id),
        );
      if (writable && kind === 'recipe' && r.payload['output_ingredient_id'])
        actions.append(button('Произвести', () => this.produce(r), 'button subtle'));
      if (writable && ['promo', 'game', 'station'].includes(kind)) {
        const pub = this.model.data?.publications.find((v) => v['record_id'] === r.id);
        if (pub?.['revision'] === r.revision) actions.append(badge('Опубликовано'));
        else
          actions.append(
            button(
              'Опубликовать',
              () =>
                this.confirm(
                  recordWords(kind).publish ?? 'Опубликовать?',
                  String(r.payload['name']),
                  {
                    type: 'publish',
                    kind,
                    id: r.id,
                    expected_revision: r.revision,
                  },
                  'Опубликовать',
                ),
              'button subtle',
            ),
          );
      }
      return [
        String(r.payload['name']),
        ...fields.map(([, f]) => f(r.payload)),
        date(r.updated_at),
        actions,
      ];
    });
    p.append(
      table(
        ['Название', ...fields.map(([t]) => t), 'Изменено', 'Действия'],
        rows,
        recordWords(kind).empty,
      ),
    );
    return p;
  }
  private balances() {
    return Object.fromEntries(
      (this.model.data?.stock ?? []).map((r) => [String(r['id']), r['revision']]),
    );
  }
  private produce(recipe: Entry) {
    const d = dialog(
      'Производство полуфабриката',
      'Ингредиенты будут списаны, а стоимость перенесена на изготовленный полуфабрикат одним документом.',
    );
    const expected = this.balances();
    let batches = '1',
      reference = '';
    d.append(
      el('h3', '', String(recipe.payload['name'])),
      field('Количество партий', batches, (v) => {
        batches = v;
      }),
      field('Номер документа', reference, (v) => {
        reference = v;
      }),
    );
    this.footer(
      d,
      () => ({
        type: 'produce',
        recipe_id: recipe.id,
        recipe_revision: recipe.revision,
        batches: Number(batches),
        reference,
        expected_balances: expected,
      }),
      'Провести производство',
    );
  }
  private stockDraftKey(kind: StockKind) {
    return `${STOCK_DRAFT}:${this.model.actor}:${this.model.branch}:${kind}`;
  }
  /**
   * A stock document dialog. `key` (stock P1, step 8): «Подсчёт на закрытии» - a count that starts
   * with the positions marked «Считать каждый день» (an unfinished count draft wins).
   */
  private stock(kind: StockKind, closing = false) {
    const v2 = stockV2(this.model.data);
    // Lane bo-ui (audit F01, F02, F17) with stock v2 or the audit fixes; otherwise as before.
    const fixes = stockFixes(this.model.data);
    const d = dialog(
      closing ? 'Подсчёт на закрытии' : fixes ? STOCK_TITLES[kind] : status(kind),
      closing
        ? 'Посчитайте ключевые позиции и введите фактическое количество. Ноль - запаса нет; пустую строку уберите, если позицию не считали. Документ проводится как инвентаризация этих позиций.'
        : kind === 'count'
          ? 'Введите фактически посчитанное количество. Ноль означает отсутствие запаса; пустая строка не считается нулём. Перед проведением проверьте расхождения.'
          : v2 && kind === 'waste'
            ? 'Выберите причину, ингредиенты и количество. Все строки проводятся одним документом с одной причиной.'
            : v2 && kind === 'receipt'
              ? 'Укажите, откуда поставка, номер и дату накладной, ингредиенты и стоимость. Все строки проводятся одним документом.'
              : 'Укажите ингредиенты, количество и основание. Все строки проводятся одним документом.',
    );
    if (!fixes) {
      const command = inventoryEditor(d, kind, this.model.data!.stock, { stockV2: v2 });
      this.footer(d, command, 'Провести документ');
      return;
    }
    const store = sessionStore(),
      key = this.stockDraftKey(kind),
      saved = readDraft<StockDraft>(store, key);
    guard(d, {
      question: 'Отменить ввод документа? Набранные строки не будут проведены.',
      store,
      key,
      dirty: saved !== null,
    });
    if (saved) d.append(restoredNote(saved.saved_at));
    const editor = inventoryEditor(d, kind, this.model.data!.stock, {
      stockV2: v2,
      draft: saved,
      ...(closing
        ? {
            prefill: keyCountLines(this.model.data!.stock),
            reference: `Подсчёт на закрытии ${almatyDay(new Date()).split('-').reverse().join('.')}`,
          }
        : {}),
      // Stock P1: the quick waste tiles of the ingredient cards (waste only).
      ...(stockP1(this.model.data) && kind === 'waste'
        ? { quickWaste: quickWasteTiles(this.model.data!.stock) }
        : {}),
    });
    let reason = typeof saved?.reason === 'string' ? saved.reason : '';
    // Every change goes to the tab's draft; a closed (sent or discarded) dialog writes nothing.
    const persist = () => {
      if (d.isConnected && d.open)
        writeDraft(store, key, {
          ...editor.state(),
          reason,
          saved_at: new Date().toISOString(),
        } satisfies StockDraft);
    };
    for (const type of ['input', 'change', 'click']) d.addEventListener(type, persist);
    // The stock page lists unfinished documents; redraw it once this one is closed.
    d.addEventListener('close', () => this.model.changed(), { once: true });
    this.footer(d, editor, 'Провести документ', {
      reason,
      onReason: (value) => {
        reason = value;
        persist();
      },
      // Audit F02: another document moved these balances. Read them again in place, keep the
      // lines and the reason, and let the same dialog send again with the new revisions.
      conflict: async () => {
        await this.model.load(this.model.actor, this.model.branch);
        if (this.model.data) editor.setStock(this.model.data.stock);
        persist();
        return 'Остаток изменился, пока вы вводили документ: по этим позициям уже провели другой документ. Колонка «По учёту» обновлена, ваши строки сохранены. Проверьте их, отметьте проверку и проведите документ ещё раз.';
      },
    });
  }

  /**
   * Stock P1 storno of a whole document (design-bo-ui 5.4): the exact opposite of its movements as
   * one new document; the original stays in history. The preview is against today's balances; a
   * CONFLICT (another document moved them) reloads them in place.
   */
  private reverse(document: Data) {
    const d = dialog(
      'Сторно документа',
      'Сторно создаст обратный документ. Исходный останется в истории.',
    );
    d.dataset.testid = 'stock-reverse-dialog';
    const body = el('div');
    let current = document;
    let preview = reversalPreview(current, this.model.data?.stock ?? []);
    const draw = () => {
      body.replaceChildren(
        el(
          'p',
          'op-note',
          `${stockKindLabel(current['kind'])} «${String(current['reference'])}» от ${almatyStamp(current['created_at'])}. ${documentDetail(current)}`,
        ),
        labelledCards(
          table(
            STORNO_HEADERS,
            preview.lines.map((l) => [
              l.name,
              displayQuantity(l.before, l.unit),
              (BigInt(l.delta) > 0n ? '+' : '') + displayQuantity(l.delta, l.unit),
              l.ok ? displayQuantity(l.after, l.unit) : 'Не хватает',
              (BigInt(l.value_delta) > 0n ? '+' : '') + amount(l.value_delta),
            ]),
          ),
          STORNO_HEADERS,
        ),
      );
      if (preview.error) {
        const n = el('p', 'notice error', preview.error);
        n.dataset.testid = 'stock-reverse-blocked';
        body.append(n);
      }
    };
    draw();
    d.append(body);
    this.footer(
      d,
      () => {
        if (preview.error) throw new Error(preview.error);
        return preview.command;
      },
      'Провести сторно',
      {
        conflict: async () => {
          // ALREADY_REVERSED and COUNTED_AFTER_DOCUMENT are conflicts with a reason: say it.
          const failure = this.model.error;
          if (failure instanceof ApiError && failure.reason) return message(failure);
          await this.model.load(this.model.actor, this.model.branch);
          current = this.model.data?.documents.find((v) => v['id'] === current['id']) ?? current;
          preview = reversalPreview(current, this.model.data?.stock ?? []);
          draw();
          return 'Остатки этих позиций изменились, пока окно было открыто. Таблица обновлена: проверьте её и проведите сторно ещё раз.';
        },
      },
    );
  }

  /** The branch mode of the automatic consumption from GET branches/:id (step 5), or off. */
  private consumptionMode(d: Snapshot): AutoconsumeMode {
    const mode = object((d as unknown as Data)['stock_settings'])['autoconsume_mode'];
    return mode === 'dry_run' || mode === 'on' ? mode : 'off';
  }
  private consumptionStart(d: Snapshot): string | null {
    const start = object((d as unknown as Data)['stock_settings'])['start_at'];
    return typeof start === 'string' ? start : null;
  }
  /** «Связь со складом» of one product or option (menu_link_save, step 5). */
  private linkDialog(item: Data) {
    const link = item['link'] && typeof item['link'] === 'object' ? (item['link'] as Data) : null;
    const d = dialog(
      link ? 'Связь со складом' : 'Новая связь со складом',
      `${itemTitle(item)}. Количество - на одну проданную позицию, в единице позиции склада (г, мл или шт).`,
    );
    d.dataset.testid = 'autoconsume-link-dialog';
    let effect: 'consume' | 'none' = link?.['effect'] === 'none' ? 'none' : 'consume';
    const lines: LinkDraftLine[] = link
      ? (Array.isArray(link['lines']) ? (link['lines'] as Data[]) : []).map((l) => ({
          target: lineKey(l),
          quantity: String(l['quantity'] ?? ''),
        }))
      : [{ target: '', quantity: '' }];
    const targets = linkTargets(this.model.data?.records ?? []);
    const options = [
      { value: '', label: 'Выберите позицию склада' },
      ...targets.ingredients.map((i) => ({
        value: 'i:' + i.id,
        label: `Склад: ${i.name} (${i.unit === 'g' ? 'г' : i.unit === 'ml' ? 'мл' : 'шт'})`,
      })),
      ...targets.outputs.map((i) => ({
        value: 'r:' + i.id,
        label: `По ТТК: ${i.name} (${i.unit === 'g' ? 'г' : i.unit === 'ml' ? 'мл' : 'шт'}, ${outputPolicyText(i.policy)})`,
      })),
    ];
    const body = el('div', 'autoconsume-link-form');
    // Review BOUI-R1: a TTK output without a chosen policy is not written off at the sale.
    const warnings = el('div', 'autoconsume-link-warnings');
    warnings.dataset.testid = 'autoconsume-link-policy-warning';
    const warn = () =>
      warnings.replaceChildren(
        ...unsetPolicyWarnings(targets.outputs, effect === 'consume' ? lines : []).map((text) =>
          el('p', 'op-form-error', text),
        ),
      );
    const draw = () => {
      body.replaceChildren(
        select(
          'Списание',
          effect,
          [
            { value: 'consume', label: 'Списывать со склада' },
            { value: 'none', label: 'Без списания (например, «без лука»)' },
          ],
          (value) => {
            effect = value === 'none' ? 'none' : 'consume';
            if (effect === 'none') lines.splice(0);
            else if (!lines.length) lines.push({ target: '', quantity: '' });
            draw();
          },
          'autoconsume-link-effect',
        ),
      );
      if (effect === 'consume') {
        lines.forEach((line, index) => {
          const row = el('div', 'inventory-filters autoconsume-link-line');
          row.append(
            select(
              'Позиция',
              line.target,
              options,
              (value) => {
                line.target = value;
                warn();
              },
              'autoconsume-link-target-' + index,
            ),
            field(
              'Количество',
              line.quantity,
              (value) => {
                line.quantity = value;
              },
              { id: 'autoconsume-link-quantity-' + index, max: 9 },
            ),
            button(
              'Убрать',
              () => {
                lines.splice(index, 1);
                draw();
              },
              'button subtle',
            ),
          );
          body.append(row);
        });
        body.append(
          button(
            'Добавить строку',
            () => {
              lines.push({ target: '', quantity: '' });
              draw();
            },
            'button',
            'autoconsume-link-add',
          ),
          note(
            '«Склад» списывает позицию как есть. «По ТТК» списывает выход техкарты так, как выбрано в техкарте: на сырьё из состава или сам выход со склада.',
          ),
          warnings,
        );
        warn();
      }
      if (link?.['status'] === 'approved')
        body.append(
          note('После изменения связь станет черновиком: её снова утверждает управляющий.'),
        );
    };
    draw();
    d.append(body);
    this.footer(d, () => linkCommand(item, effect, lines), 'Сохранить связь');
  }
  /** Approval of draft links for the chef (menu_links_approve, step 5). */
  private approveLinks(items: Data[]) {
    const d = dialog(
      'Утвердить связи',
      'Утверждённые связи списывают продажи. Утвердите только то, что проверил шеф.',
    );
    d.dataset.testid = 'autoconsume-approve-dialog';
    const names = items.slice(0, 200).map((i) => itemTitle(i));
    d.append(
      note(
        `Связей: ${names.length}. ${names.slice(0, 10).join(', ')}${names.length > 10 ? ' и другие' : ''}.`,
      ),
    );
    this.footer(d, () => approveCommand(items), 'Утвердить');
  }
  /** «Списание по продажам: Выключено | Проверка без списания | Включено с ...» (step 5). */
  private modeDialog(view: ConsumptionView) {
    const d = dialog(
      'Списание по продажам',
      'Режим точки. Включать «Включено» - когда в проверке без списания покрытие не ниже 95 % и остатки введены.',
    );
    d.dataset.testid = 'autoconsume-mode-dialog';
    let mode = view.settings.autoconsume_mode;
    let start = almatyInput(view.settings.start_at);
    const consequence = el('p', 'notice', modeConsequence(mode, start));
    consequence.dataset.testid = 'autoconsume-mode-consequence';
    const warning = coverageWarning(view.coverage);
    const low = el('p', 'notice error', warning ?? '');
    low.dataset.testid = 'autoconsume-mode-warning';
    const update = () => {
      consequence.textContent = modeConsequence(mode, start);
      low.hidden = !(warning && mode === 'on');
    };
    d.append(
      select(
        'Списание по продажам',
        mode,
        [
          { value: 'off', label: 'Выключено' },
          { value: 'dry_run', label: 'Проверка без списания' },
          { value: 'on', label: 'Включено' },
        ],
        (value) => {
          mode = value === 'dry_run' || value === 'on' ? value : 'off';
          update();
        },
        'autoconsume-mode-select',
      ),
      field(
        'С какого момента (время Алматы)',
        start,
        (value) => {
          start = value;
          update();
        },
        { id: 'autoconsume-mode-start', type: 'datetime-local' },
      ),
      consequence,
      low,
    );
    update();
    this.footer(d, () => settingsCommand(view.settings, mode, start), 'Сохранить режим');
  }
  /** «Повторить» or «Пропустить с причиной» of one queued sale (step 5). */
  private consumptionDialog(item: Data, kind: 'retry' | 'skip') {
    const d = dialog(
      kind === 'retry' ? 'Повторить списание' : 'Пропустить списание',
      kind === 'retry'
        ? `${saleLabel(item)}: попытка списания сейчас. ${itemReason(item)}`
        : `${saleLabel(item)} не будет списана автоматически. Фактический расход внесите списанием или инвентаризацией.`,
    );
    d.dataset.testid = 'autoconsume-' + kind + '-dialog';
    this.footer(
      d,
      () => ({
        type: kind === 'retry' ? 'consumption_retry' : 'consumption_skip',
        source: item['source'],
        order_id: item['order_id'],
        expected_revision: Number(item['revision']),
      }),
      kind === 'retry' ? 'Повторить' : 'Пропустить',
      kind === 'retry' ? { reason: 'Повтор списания после исправления' } : {},
    );
  }

  private cashierShift(shift: Data) {
    const p = panel(
      'Смена от ' + date(shift['opened_at']),
      'Данные кассового узла. Это кассовая, а не фискальная смена.',
      [
        button(
          'Заказы смены',
          () => {
            history.replaceState(null, '', '#orders');
            this.navigate('orders');
            void this.model.load(this.model.actor, this.model.branch, this.model.period, {
              ...this.model.filters,
              shiftId: String(shift['id']),
            });
          },
          'button',
          'cashier-shift-orders',
        ),
      ],
    );
    const rows: (string | Node)[][] = [
      ['Состояние', shift['state'] === 'open' ? 'Открыта' : 'Закрыта'],
      ['Открыта', date(shift['opened_at'])],
      ['Закрыта', date(shift['closed_at'])],
      ['Кассир', posLabels ? this.staffName(shift['staff_id']) : val(shift['staff_id'])],
      ['Наличные на открытии', amount(shift['opening_cash_minor'])],
      ['Внесения', amount(shift['cash_in_minor'])],
      ['Изъятия', amount(shift['cash_out_minor'])],
    ];
    // Lane bo-ui (CR pos-4 section 2): a sales shift takes cash; opening + in - out + sales -
    // refunds = expected. The cash desk by its name.
    if (posLabels) {
      rows.splice(1, 0, ['Касса', this.deskName(shift['terminal_id'])]);
      if (shift['cash_sales_minor'] !== undefined)
        rows.push(
          ['Наличные продажи', amount(shift['cash_sales_minor'])],
          ['Наличные возвраты', amount(shift['cash_refunds_minor'])],
        );
    }
    p.append(
      table(
        ['Показатель', 'Значение'],
        [
          ...rows,
          ['Ожидаемый остаток', amount(shift['expected_cash_minor'])],
          [
            'Пересчитано при закрытии',
            shift['counted_cash_minor'] == null ? '-' : amount(shift['counted_cash_minor']),
          ],
          [
            'Расхождение',
            shift['discrepancy_minor'] == null ? '-' : amount(shift['discrepancy_minor']),
          ],
          ['Получено сервером', date(shift['observed_at'])],
        ],
      ),
    );
    return p;
  }
  /** The back-office name of an edge staff id (edgeStaffId), or its short code (audit F12). */
  private staffName(id: unknown) {
    if (typeof id !== 'string' || !id) return 'Кассир не определён';
    return this.model.data?.pos_staff?.[id]?.name ?? 'Сотрудник без карточки';
  }
  /** «Касса 1», «Касса 2» by the server's order of first shifts (audit F10). */
  private deskName(id: unknown) {
    if (typeof id !== 'string' || !id) return 'Касса неизвестна';
    return (
      this.model.data?.pos_terminals?.find((t) => t.terminal_id === id)?.label ??
      `Касса ${id.slice(0, 4)}`
    );
  }
  /**
   * The order registry while «Касса» is on (audit F04, F10, F11): the cash desk of every POS
   * order, numbers that repeat across desks told apart, the date in one line, sorting, totals of
   * the list and a CSV in tenge with date, number and cash desk. Without the flag the registry
   * below in render() is unchanged.
   */
  private posOrders(content: HTMLElement, d: Snapshot) {
    // Audit F10: the server searches, sorts, pages and totals every order of the period
    // (GET .../ops/orders). If it cannot answer, the newest orders of GET branches/:id are
    // filtered here, as in step 2, and the screen says that the list is partial.
    const all = [
      ...new Map(
        [...d.orders, ...d.pos, ...(d.cashier_orders ?? [])].map((row) => [String(row['id']), row]),
      ).values(),
    ];
    const desks = d.pos_terminals ?? [];
    const window = periodDays(d.period_start, d.period_end ?? d.as_of);
    let server: OrdersView | null = null;
    let serverFailed = false;
    let loading = true;
    let page = 1;
    let ticket = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const desk = (o: Data) =>
      o['channel'] !== 'pos'
        ? '-'
        : server
          ? deskLabel(server, typeof o['terminal_id'] === 'string' ? o['terminal_id'] : null)
          : this.deskName(o['terminal_id']);
    const number = (o: Data) =>
      o['display_number'] ? '№' + String(o['display_number']) : String(o['id']).slice(0, 8);
    const payment = (o: Data) =>
      o['channel'] === 'pos' && o['payment_state'] === 'not_started'
        ? 'Касса: нет данных об оплате'
        : status(o['payment_state']);
    const live = (o: Data) => !['cancelled', 'voided'].includes(String(o['state']));
    let query = '',
      channel = '';
    const params = (p = page): OrdersParams => ({
      ...window,
      q: searchAllowed(query) ? query : '',
      channel,
      terminal_id: this.orderDesk,
      sort: this.orderSort,
      page: p,
    });
    const visible = () =>
      all
        .filter(
          (o) =>
            (!channel || o['channel'] === channel) &&
            (!this.orderDesk || (o['channel'] === 'pos' && o['terminal_id'] === this.orderDesk)) &&
            (String(o['id']).includes(query.trim()) ||
              String(o['display_number'] ?? '').includes(query.trim().replace(/^№\s*/, ''))),
        )
        .sort((a, b) => {
          const time = String(a['created_at']).localeCompare(String(b['created_at']));
          if (this.orderSort === 'old') return time;
          if (this.orderSort === 'number')
            return (
              Number(a['display_number'] ?? 0) - Number(b['display_number'] ?? 0) ||
              desk(a).localeCompare(desk(b)) ||
              -time
            );
          if (this.orderSort === 'amount') {
            const x =
              BigInt(String(b['total_minor'] ?? '0')) - BigInt(String(a['total_minor'] ?? '0'));
            return x > 0n ? 1 : x < 0n ? -1 : -time;
          }
          return -time;
        });
    const clipped = d.truncated;
    const csvRow = (o: Data) => {
      const at = almatyTime(String(o['created_at']));
      return [
        at.slice(0, 10),
        at.slice(11),
        number(o),
        desk(o),
        status(o['channel']),
        csvTenge(o['total_minor'] ?? '0'),
        payment(o),
        status(o['kitchen_state'] ?? o['state']),
        String(o['id']),
      ];
    };
    const CSV_HEAD = [
      'Дата',
      'Время',
      'Номер',
      'Касса',
      'Канал',
      'Сумма, ₸',
      'Оплата',
      'Кухня',
      'ID заказа',
    ];
    const exportAll = async () => {
      if (!server) return exportCsv('orders', CSV_HEAD, visible().map(csvRow));
      // Every page of the selection, at most 50 pages (5 000 orders) in one file.
      const rows: Data[] = [];
      for (let p = 1; p <= Math.min(server.pages, 50); p++)
        rows.push(...(p === server.page ? server.rows : (await this.model.orders(params(p))).rows));
      exportCsv('orders', CSV_HEAD, rows.map(csvRow));
    };
    const p = panel(
      'Реестр заказов',
      'Приложение, киоск и касса. У каждой кассы свои номера заказов, поэтому рядом с номером указана касса. Деньги и чеки кассы по дням - в разделе «Касса».',
      [
        button('Проверка восстановления', () => this.restoreReviews()),
        button(
          'Скачать CSV',
          () =>
            void exportAll().catch(() => {
              hint.textContent = 'Файл не собран: нет связи с сервером. Повторите позже.';
            }),
          'button',
          'op-orders-csv',
        ),
      ],
    );
    const list = el('div');
    const totals = el('p', 'op-note pos-order-totals');
    totals.dataset.testid = 'op-orders-totals';
    const pager = el('div', 'toolbar op-orders-pager');
    pager.dataset.testid = 'op-orders-pager';
    const hint = el('p', 'op-note');
    hint.dataset.testid = 'op-orders-hint';
    const draw = () => {
      const rows = server ? server.rows : visible();
      if (server) totals.textContent = ordersTotalsText(server);
      else {
        const kept = rows.filter(live);
        const sum = kept.reduce((a, o) => a + BigInt(String(o['total_minor'] ?? '0')), 0n);
        const byDesk = desks
          .map((t) => {
            const mine = kept.filter(
              (o) => o['channel'] === 'pos' && o['terminal_id'] === t.terminal_id,
            );
            return mine.length
              ? `${t.label}: ${mine.length}, ${amount(mine.reduce((a, o) => a + BigInt(String(o['total_minor'] ?? '0')), 0n))}`
              : '';
          })
          .filter(Boolean);
        totals.textContent = loading
          ? 'Загружаем заказы за период...'
          : `Итого по списку: заказов ${rows.length}, без отменённых ${kept.length} на ${amount(sum)}` +
            (byDesk.length ? `. ${byDesk.join(' · ')}` : '') +
            (clipped?.['orders'] || clipped?.['pos'] || clipped?.['cashier_orders']
              ? '. Список неполный: итог только по показанным заказам.'
              : '.') +
            (serverFailed
              ? ' Поиск по всему периоду сейчас недоступен: показаны последние заказы, не больше 200 из каждого источника.'
              : '');
      }
      hint.textContent = searchAllowed(query)
        ? ''
        : 'Ищите по номеру заказа («117» или «№117») или по началу ID заказа.';
      pager.replaceChildren();
      if (server && server.pages > 1) {
        const back = button(
          'Назад',
          () => {
            page = Math.max(1, page - 1);
            void load();
          },
          'button subtle',
          'op-orders-prev',
        );
        back.disabled = server.page <= 1;
        const next = button(
          'Дальше',
          () => {
            page = Math.min(server!.pages, page + 1);
            void load();
          },
          'button subtle',
          'op-orders-next',
        );
        next.disabled = server.page >= server.pages;
        pager.append(back, el('span', 'op-note', pagerText(server)), next);
      }
      if (loading && !server && !serverFailed) {
        list.replaceChildren(el('p', 'op-note', 'Загружаем заказы...'));
        return;
      }
      list.replaceChildren(
        table(
          ['Заказ', 'Касса', 'Дата', 'Канал', 'Сумма', 'Оплата', 'Кухня', ''],
          rows.map((o) => {
            const when = el('span', 'op-nowrap', almatyTime(String(o['created_at'])));
            if (o['channel'] === 'pos' && o['source'] !== 'cashier_report')
              when.title = 'Время получения сервером';
            const pay = el('span', 'op-badge', payment(o));
            if (['captured', 'paid'].includes(String(o['payment_state'])))
              pay.classList.add('good');
            return [
              number(o),
              desk(o),
              when,
              status(o['channel']),
              amount(o['total_minor']),
              pay,
              o['kitchen_state'] ? badge(o['kitchen_state']) : '-',
              button('Открыть', () => void this.order(String(o['id'])), 'button subtle'),
            ];
          }),
        ),
      );
    };
    const load = async () => {
      const mine = ++ticket;
      loading = true;
      draw();
      try {
        const view = await this.model.orders(params());
        if (mine !== ticket) return;
        server = view;
        page = view.page;
        serverFailed = false;
      } catch {
        if (mine !== ticket) return;
        server = null;
        serverFailed = true;
      }
      loading = false;
      draw();
    };
    // A filter starts again from page 1; without the server the list is filtered here.
    const refresh = () => {
      page = 1;
      if (serverFailed) draw();
      else void load();
    };
    const toolbar = el('div', 'toolbar');
    toolbar.append(
      field(
        'Найти заказ',
        query,
        (v) => {
          query = v;
          clearTimeout(timer);
          if (serverFailed) draw();
          else timer = setTimeout(refresh, 300);
        },
        { id: 'op-order-search' },
      ),
      select(
        'Канал',
        channel,
        [{ value: '', label: 'Все' }, ...opts(['mobile', 'pos', 'kiosk'])],
        (v) => {
          channel = v;
          refresh();
        },
        'op-order-channel',
      ),
      select(
        'Касса',
        this.orderDesk,
        [
          { value: '', label: 'Все кассы' },
          ...desks.map((t) => ({ value: t.terminal_id, label: t.label })),
        ],
        (v) => {
          this.orderDesk = v;
          refresh();
        },
        'op-order-desk',
      ),
      select(
        'Порядок',
        this.orderSort,
        [
          { value: 'new', label: 'Сначала новые' },
          { value: 'old', label: 'Сначала старые' },
          { value: 'number', label: 'По номеру' },
          { value: 'amount', label: 'По сумме' },
        ],
        (v) => {
          this.orderSort = v as typeof this.orderSort;
          refresh();
        },
        'op-order-sort',
      ),
    );
    p.append(toolbar, hint, totals, list, pager);
    draw();
    void load();
    content.append(p);
  }
  async order(id: string) {
    posLabels = posDayAvailable(this.model.data);
    try {
      const data = await this.model.order(id),
        o = object(data['order']),
        s = object(o['snapshot']),
        d = dialog(
          o['display_number'] ? 'Заказ №' + String(o['display_number']) : 'Заказ',
          'Источник: ' + status(data['owner']) + ' · ' + date(o['created_at']),
        );
      d.append(
        stats([
          ['Сумма заказа', amount(o['total_minor'])],
          ['Статус', status(o['state'])],
          ...(o['kitchen_state']
            ? [['Кухня', status(o['kitchen_state'])] as [string, string]]
            : []),
        ]),
      );
      const lines = (
        Array.isArray(s['lines']) ? s['lines'] : Array.isArray(s['items']) ? s['items'] : []
      ) as Data[];
      d.append(
        table(
          ['Позиция', 'Количество', 'Цена'],
          lines.map((l) => [
            val(
              l['title'] ??
                (l['name'] && typeof l['name'] === 'object'
                  ? object(l['name'])['ru']
                  : l['name']) ??
                l['variant_id'],
            ),
            val(l['quantity']),
            amount(l['unitPriceMinor'] ?? l['unit_price_minor']),
          ]),
        ),
      );
      // Lane bo-ui (audit F04): a POS order shows the cashier receipt from cloud073, or says that
      // the payment of the cash desk does not reach the cloud; never «Не начата».
      const posOrder = posLabels && data['owner'] !== 'cloud';
      if (posOrder) {
        const sale = data['pos_sale'];
        if (sale && typeof sale === 'object') {
          const terminal = data['pos_terminal'] as
            { terminal_id: string; label: string; first_seen_at: string | null } | null | undefined;
          d.append(
            el('h3', '', 'Чек кассы'),
            ...receiptDetails(
              {
                terminals: terminal ? [terminal] : (this.model.data?.pos_terminals ?? []),
                staff: (data['pos_staff'] as Snapshot['pos_staff']) ?? {},
              },
              sale as Data,
            ),
          );
        } else
          d.append(
            note(
              'Оплата на кассе: данные о ней в облако не поступают. Сумма и позиции - по данным кассы.',
            ),
          );
      }
      for (const [key, title] of posOrder
        ? []
        : ([
            ['captures', 'Подтверждённые оплаты'],
            ['refunds', 'Возвраты'],
            ['fiscal', 'Фискальные документы'],
          ] as const))
        d.append(
          el('h3', '', title),
          key === 'refunds'
            ? table(
                ['Операция', 'Сумма', 'Статус', 'Операция Kaspi'],
                (data[key] as Data[]).map((r) => [
                  String(r['id']).slice(0, 8),
                  amount(r['amount_minor']),
                  badge(r['state'] ?? 'succeeded'),
                  bankReference(r['bank_reference']),
                ]),
              )
            : table(
                ['Операция', 'Сумма', 'Статус'],
                (data[key] as Data[]).map((r) => [
                  String(r['id']).slice(0, 8),
                  amount(r['amount_minor']),
                  badge(r['state'] ?? 'succeeded'),
                ]),
              ),
        );
      const issues = Array.isArray(data['issues']) ? (data['issues'] as Data[]) : [];
      if (issues.length)
        d.append(
          el('h3', '', 'Сигналы сверки'),
          table(
            ['Сигнал', 'Получен'],
            issues.map((r) => [status(r['code']), date(r['created_at'])]),
          ),
        );
      d.append(
        el('h3', '', 'История заказа и кухни'),
        table(
          ['Событие', 'Состояние', 'Версия', 'Получено'],
          (data['events'] as Data[]).map((r) => [
            status(r['event_type']),
            status(r['task_state'] ?? r['state']),
            val(r['aggregate_version']),
            date(r['received_at']),
          ]),
        ),
      );
      // Each action has its own permission: a shift manager cancels and refunds, the technical
      // write-off by recipe stays with the manager (servers without roles: manager only).
      const can = (permission: string) => permitted(this.model.data, permission);
      if (data['owner'] === 'cloud' && can('orders.cancel'))
        d.append(
          button('Отменить неоплаченный заказ', () =>
            this.confirm(
              'Запросить отмену',
              'Отмена завершится после подтверждения локальной точки.',
              { type: 'cancel_order', id, expected_version: Number(o['version']) },
              'Запросить отмену',
            ),
          ),
        );
      if (data['owner'] === 'cloud' && can('stock.production'))
        d.append(
          button('Списать ингредиенты по заказу', () =>
            this.confirm(
              'Списание по техкартам',
              'Сервер проверит подтверждение кухни и техкарты на момент заказа. Комбо и модификаторы требуют отдельных норм. Повторное списание запрещено.',
              { type: 'consume', order_id: id, expected_balances: this.balances() },
              'Списать',
            ),
          ),
        );
      if (data['owner'] === 'cloud' && can('orders.refund')) {
        const captures = data['captures'] as Data[];
        const refunds = data['refunds'] as Data[];
        const { adapter, manual } = refundActions(data);
        // TipTopPay payments (card, Apple Pay, Google Pay) are refunded by the bank adapter.
        const bankRefund = (capture: Data) => adapter || capture['refund_adapter'] === true;
        const tipTopPayCaptures = new Set(
          captures.filter((c) => c['refund_adapter'] === true).map((c) => String(c['id'])),
        );
        for (const capture of captures) {
          const short = String(capture['id']).slice(0, 8);
          if (bankRefund(capture))
            d.append(
              button('Запросить возврат по оплате ' + short, () =>
                this.refundDialog(id, o, capture, 'adapter'),
              ),
            );
          else if (manual)
            d.append(
              button('Зарегистрировать ручной возврат по оплате ' + short, () =>
                this.refundDialog(id, o, capture, 'manual'),
              ),
            );
        }
        if (captures.some((c) => !bankRefund(c)))
          d.append(
            note(
              manual
                ? 'Возврат Kaspi делается вручную в Kaspi Pay. Сначала верните деньги гостю там, затем зарегистрируйте возврат здесь с номером операции Kaspi.'
                : 'Возврат Kaspi делается вручную в Kaspi Pay. Регистрация ручного возврата в кабинете пока не включена: сообщите владельцу.',
            ),
          );
        for (const r of refunds.filter((v) =>
          ['pending', 'unknown'].includes(String(v['state'])),
        )) {
          if (adapter || !manual) continue;
          const short = String(r['id']).slice(0, 8);
          // A TipTopPay refund may already be at the bank: only an unclear one is confirmed by
          // hand (after checking the TipTopPay cabinet), never withdrawn.
          if (tipTopPayCaptures.has(String(r['capture_id']))) {
            if (r['state'] === 'unknown')
              d.append(
                button('Подтвердить возврат TipTopPay по запросу ' + short, () =>
                  this.refundDialog(id, o, { id: r['capture_id'] }, 'manual', r),
                ),
              );
            continue;
          }
          d.append(
            button('Подтвердить ручной возврат по запросу ' + short, () =>
              this.refundDialog(id, o, { id: r['capture_id'] }, 'manual', r),
            ),
          );
          if (r['state'] === 'pending')
            d.append(
              button('Отозвать запрос возврата ' + short, () =>
                this.confirm(
                  'Отозвать запрос возврата',
                  'Подтвердите, что деньги гостю не возвращались. Запрос закроется без возврата, резерв суммы и отметок снимется.',
                  { type: 'withdraw_refund', id, refund_id: r['id'] },
                  'Отозвать запрос',
                ),
              ),
            );
        }
      }
    } catch (e) {
      const d = dialog('Не удалось открыть заказ', '');
      d.append(note(message(e)));
    }
  }
  /**
   * Refund of one confirmed payment. 'adapter' sends a request to a bank refund adapter (only when
   * the server reports one); 'manual' records a refund staff already made in Kaspi Pay, optionally
   * settling an old pending request with its exact amount.
   */
  private refundDialog(
    id: string,
    o: Data,
    capture: Data,
    mode: 'adapter' | 'manual',
    request?: Data,
  ) {
    const refund = dialog(
      mode === 'manual' ? 'Ручной возврат Kaspi' : 'Возврат денег',
      mode === 'manual'
        ? 'Фиксирует возврат, уже сделанный в Kaspi Pay: сумма, номер операции Kaspi и причина. Деньги отсюда не отправляются. Склад автоматически не восстанавливается.'
        : 'Запрос уйдёт платёжному адаптеру. Результат будет показан после подтверждения; склад автоматически не восстанавливается.',
    );
    let value = '';
    let reference = '';
    const returned = new Map<string, number>();
    const snapshot = o['snapshot'] as Data | undefined;
    const lines = Array.isArray(snapshot?.['lines']) ? (snapshot['lines'] as Data[]) : [];
    const gift = snapshot?.['comboGift'] as Data | undefined;
    if (request)
      refund.append(
        note(
          'Подтверждение запроса ' +
            String(request['id']).slice(0, 8) +
            ' на ' +
            amount(request['amount_minor']) +
            '. Сумма и позиции берутся из запроса.',
        ),
      );
    else {
      refund.append(
        note(
          mode === 'manual'
            ? 'При возврате конкретных позиций укажите количество ниже. Отметки за комбо снимутся сразу после регистрации. Сумма рассчитывается по выбранным позициям.'
            : 'При возврате конкретных позиций укажите количество ниже. Отметки за комбо снимутся после подтверждения банка. Сумма рассчитывается по выбранным позициям.',
        ),
      );
      const itemTotal = note('Позиции для возврата не выбраны.');
      const updateTotal = () => {
        const total = lines.reduce(
          (sum, line) =>
            sum +
            BigInt(String(line['unitPriceMinor'])) *
              BigInt(Math.max(0, returned.get(String(line['lineId'])) ?? 0)),
          0n,
        );
        itemTotal.textContent =
          total > 0n
            ? 'Возврат выбранных позиций: ' +
              (Number(total) / 100).toLocaleString('ru-RU') +
              ' ₸. Ручная сумма ниже не применяется.'
            : 'Позиции для возврата не выбраны.';
      };
      for (const line of lines) {
        const lineId = String(line['lineId']);
        const max = Number(line['quantity']) - (gift?.['lineId'] === lineId ? 1 : 0);
        if (max > 0)
          refund.append(
            field(String(line['title']) + ' - вернуть, шт. (0-' + max + ')', '0', (v) => {
              const n = Number(v);
              returned.set(lineId, Number.isInteger(n) && n >= 0 ? n : -1);
              updateTotal();
            }),
          );
      }
      refund.append(itemTotal);
      refund.append(
        field('Сумма, ₸ (если позиции не выбраны)', value, (v) => {
          value = v;
        }),
      );
    }
    if (mode === 'manual')
      refund.append(
        field(
          'Номер операции возврата в Kaspi Pay',
          reference,
          (v) => {
            reference = v;
          },
          { required: true, max: 120 },
        ),
      );
    this.footer(
      refund,
      () => {
        const selected = [...returned]
          .filter(([, quantity]) => quantity !== 0)
          .map(([line_id, quantity]) => ({ line_id, quantity }));
        const itemAmount = selected.reduce(
          (sum, item) =>
            sum +
            BigInt(
              String(
                lines.find((line) => line['lineId'] === item.line_id)?.['unitPriceMinor'] ?? '0',
              ),
            ) *
              BigInt(item.quantity),
          0n,
        );
        const parts = value.replace(',', '.').match(/^(\d+)(?:\.(\d{1,2}))?$/);
        const amountMinor = request
          ? String(request['amount_minor'])
          : selected.length
            ? itemAmount.toString()
            : parts
              ? (BigInt(parts[1]!) * 100n + BigInt((parts[2] ?? '').padEnd(2, '0'))).toString()
              : value;
        return {
          type: mode === 'manual' ? 'manual_refund' : 'refund',
          id,
          capture_id: capture['id'],
          ...(selected.length && !request ? { items: selected } : {}),
          amount_minor: amountMinor,
          ...(mode === 'manual' ? { bank_reference: reference.trim() } : {}),
          ...(request ? { refund_id: request['id'] } : {}),
        };
      },
      mode === 'manual' ? 'Зарегистрировать возврат' : 'Запросить возврат',
    );
  }
  /**
   * Audit F05: what went wrong with the last request, in words that fit it. Access is mentioned
   * only for 403; the request id only for a command whose result is unconfirmed; a lost
   * connection keeps the shown data and says from when it is.
   */
  private problem(hasData: boolean) {
    const m = this.model,
      e = m.error;
    const code = e instanceof ApiError ? e.code : '';
    const status = e instanceof ApiError ? e.status : 0;
    const asOf = m.data
      ? new Date(m.data.as_of).toLocaleTimeString('ru-RU', {
          timeZone: 'Asia/Almaty',
          hour: '2-digit',
          minute: '2-digit',
        })
      : '';
    let text: string;
    if (code === 'NETWORK' && m.pending)
      text =
        'Ответ на команду не получен. Нажмите «Проверить»: повтор того же запроса не создаст вторую запись.';
    else if (code === 'NETWORK' || code === 'SERVICE_UNAVAILABLE')
      text = hasData
        ? `Нет связи с сервером. Показаны данные на ${asOf}. Проверьте интернет и нажмите «Повторить».`
        : 'Нет связи с сервером. Проверьте интернет и нажмите «Повторить».';
    else if (status === 403 || code === 'FORBIDDEN')
      text = 'Для операционных разделов нужен отдельный доступ управляющего к выбранной точке.';
    else text = message(e);
    const n = notice(text, 'error bad', 'op-problem');
    if (
      hasData &&
      !m.pending &&
      ['NETWORK', 'SERVICE_UNAVAILABLE', 'INVALID_RESPONSE'].includes(code)
    )
      n.append(
        button('Повторить', () => void m.load(m.actor, m.branch), 'button subtle', 'op-retry'),
      );
    return n;
  }
  private auditFilter: AuditFilter = { ...NO_FILTER };
  /** Audit F08: names, Russian operation names, and filters by author, section and days. */
  private auditPage(content: HTMLElement, d: Snapshot) {
    const rows = auditRows(d.audit, d.catalog_audit);
    const p = panel(
      'История изменений',
      'Последние 200 операций бэк-офиса и 100 операций меню, новые сверху. Фильтры работают по этому списку.',
    );
    p.dataset.testid = 'audit-log';
    const list = el('div'),
      count = el('p', 'op-note');
    count.dataset.testid = 'audit-count';
    const draw = () => {
      const shown = auditView(rows, this.auditFilter);
      count.textContent = `Показано ${shown.length} из ${rows.length}.`;
      list.replaceChildren(
        table(
          ['Время', 'Автор', 'Раздел', 'Операция', 'Причина'],
          shown.map((r) => [date(r.at), r.author, r.section, r.action, r.reason]),
          'Нет операций по выбранным условиям.',
        ),
      );
    };
    const pick = (values: string[]) =>
      [...new Set(values)]
        .sort((a, b) => a.localeCompare(b, 'ru'))
        .map((v) => ({ value: v, label: v }));
    const filters = el('div', 'filters audit-filters');
    filters.append(
      select(
        'Автор',
        this.auditFilter.author,
        [{ value: '', label: 'Все авторы' }, ...pick(rows.map((r) => r.author))],
        (v) => {
          this.auditFilter.author = v;
          draw();
        },
        'audit-author',
      ),
      select(
        'Раздел',
        this.auditFilter.section,
        [{ value: '', label: 'Все разделы' }, ...pick(rows.map((r) => r.section))],
        (v) => {
          this.auditFilter.section = v;
          draw();
        },
        'audit-section',
      ),
      field(
        'С даты',
        this.auditFilter.from,
        (v) => {
          this.auditFilter.from = v;
          draw();
        },
        { id: 'audit-from', type: 'date' },
      ),
      field(
        'По дату',
        this.auditFilter.to,
        (v) => {
          this.auditFilter.to = v;
          draw();
        },
        { id: 'audit-to', type: 'date' },
      ),
    );
    p.append(filters, count, list);
    draw();
    content.append(p);
  }
  /** The blocks of «Оплаты и чеки» below the reconciliation, from one snapshot. */
  private settlementBlocks(content: HTMLElement, src: Snapshot) {
    const metrics = src.metrics;
    const clipped = src.truncated;
    content.append(
      stats([
        ['Оплаты', amount(metrics['captured_minor']), 'Приложение и киоск'],
        ['Возвраты', amount(metrics['refunded_minor']), 'Приложение и киоск'],
        ['Неизвестные платежи', val(metrics['unknown_payments'])],
        ['Проблемы сверки', String(src.issues.length) + (clipped?.['issues'] ? '+' : '')],
      ]),
    );
    const p = panel('Фискальные документы', 'Статус чека из кассового аппарата (ОФД).');
    p.append(
      table(
        ['Документ', 'Заказ', 'Тип', 'Сумма', 'Статус'],
        src.finance.map((v) => [
          String(v['id']).slice(0, 8),
          String(v['order_id']).slice(0, 8),
          v['kind'] === 'sale' ? 'Продажа' : 'Возврат',
          amount(v['amount_minor']),
          badge(v['state']),
        ]),
      ),
    );
    const r = panel('Возвраты');
    r.append(
      table(
        ['Заказ', 'Сумма', 'Причина', 'Статус'],
        src.refunds.map((v) => [
          String(v['order_id']).slice(0, 8),
          amount(v['amount_minor']),
          val(v['reason']),
          badge(v['state']),
        ]),
      ),
    );
    content.append(p, r, note('Закрытие смены в ОФД и выгрузка в 1С пока не подключены.'));
  }
  /** Audit F13: the day of «Оплаты и чеки» and its snapshot (GET branches/:id of that day). */
  private settle: { day: string; stamp: string; data: Snapshot | null; failed: boolean } | null =
    null;
  private settleOwnDay = '';
  /** The reconciliation day while the reconciliation is shown, else the page's own day. */
  dayOfSettlements(): { day: string; reconciliation: boolean } {
    const rec = this.reconciliation?.model;
    if (rec && !rec.unavailable && /^\d{4}-\d{2}-\d{2}$/.test(rec.day))
      return { day: rec.day, reconciliation: true };
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(new Date());
    return { day: this.settleOwnDay || today, reconciliation: false };
  }
  private settlementsDay(content: HTMLElement, stamp: string) {
    const { day, reconciliation } = this.dayOfSettlements();
    // Another day, or «Обновить» (a new main snapshot): the day is read again.
    if (this.settle?.day !== day || this.settle.stamp !== stamp) {
      const mine = { day, stamp, data: null as Snapshot | null, failed: false };
      this.settle = mine;
      void this.model
        .daySnapshot(day)
        .then((v) => {
          mine.data = v;
        })
        .catch(() => {
          mine.failed = true;
        })
        .finally(() => {
          if (this.settle === mine) this.model.changed();
        });
    }
    const head = el('div', 'toolbar settle-head');
    const title = el(
      'h2',
      'op-section-title',
      `Приложение и киоск за ${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}` +
        (reconciliation ? ' (день сверки выше)' : ''),
    );
    title.dataset.testid = 'settle-title';
    head.append(title);
    if (!reconciliation) {
      const picker = field(
        'День',
        day,
        (v) => {
          if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
            this.settleOwnDay = v;
            this.model.changed();
          }
        },
        { id: 'settle-day', type: 'date' },
      );
      head.append(picker);
    }
    content.append(head);
    const s = this.settle;
    if (!s?.data) {
      content.append(
        note(
          s?.failed
            ? 'Данные дня не загрузились: нет связи с сервером. Нажмите «Обновить».'
            : 'Загружаем данные дня...',
        ),
      );
      return;
    }
    this.settlementBlocks(content, s.data);
  }
  /** Stage 2, lane rec: daily reconciliation on top of «Оплаты и чеки»; hidden while off. */
  private reconciliation: ReconciliationView | null = null;
  private renderReconciliation(content: HTMLElement) {
    if (!this.model.actor || !this.model.branch) return;
    if (!this.reconciliation) {
      let store: Storage;
      try {
        store = window.sessionStorage;
      } catch {
        return;
      }
      this.reconciliation = new ReconciliationView(
        new ReconciliationModel(this.model.api, store, this.model.changed),
      );
    }
    this.reconciliation.sync(this.model.actor, this.model.branch);
    this.reconciliation.render(content);
  }
  render(page: string, content: HTMLElement) {
    const m = this.model,
      d = m.data;
    posLabels = posDayAvailable(d);
    // Cutover CC-5: a shift manager does not see reconciliation (servers with roles only).
    if (page === 'finance' && (!d || permitted(d, 'reconciliation.read')))
      this.renderReconciliation(content);
    if (page === 'stoplist' && this.stops?.data) {
      this.renderStops(content, this.stops.data);
      return;
    }
    if (page === 'stoplist' && this.stops && !this.stops.unsupported && !this.stops.error) {
      content.append(panel('Загружаем стоп-лист…', 'Получаем состояние кассы.'));
      return;
    }
    // Audit F05 (with the fixes): loading and a lost connection never read as missing access.
    const fixes = m.fixes;
    if (m.error) content.append(fixes ? this.problem(Boolean(d)) : note(message(m.error)));
    if (m.pending)
      content.append(
        panel(
          'Проверить результат',
          'Предыдущая команда ещё не подтверждена. Новые изменения заблокированы.',
          [button('Проверить', () => void m.recover(), 'button primary', 'op-recover')],
        ),
      );
    if (!d && fixes) {
      const p = panel(
        m.busy ? 'Загружаем данные…' : 'Данные не загрузились',
        m.busy ? 'Получаем данные точки, это займёт несколько секунд.' : '',
        m.busy ? [] : [button('Повторить', () => void m.load(m.actor, m.branch), 'button primary')],
      );
      p.dataset.testid = m.busy ? 'op-loading' : 'op-load-failed';
      content.append(p);
      return;
    }
    if (d && fixes && m.busy) {
      const n = notice('Обновляем данные…', 'op-refreshing', 'op-refreshing');
      content.append(n);
    }
    if (!d) {
      content.append(
        panel(
          m.busy ? 'Загружаем данные…' : 'Данные недоступны',
          'Для операционных разделов нужен отдельный доступ управляющего к выбранной точке.',
          [button('Повторить', () => void m.load(m.actor, m.branch))],
        ),
      );
      return;
    }
    // Lane bo-ui «Касса»: one cashier day, read only (pos-day.ts).
    if (page === 'pos') {
      if (!posLabels)
        content.append(panel('Раздел «Касса» недоступен', 'На сервере этот раздел выключен.'));
      else content.append(this.posDay.render((date, desk) => m.posDay(date, desk), m.branch));
      return;
    }
    const metrics = d.metrics;
    const clipped = d.truncated;
    if (
      d.operational_shift_filter?.['mode'] === 'cashier_shift' &&
      ['dash', 'reports', 'finance'].includes(page)
    ) {
      const summary = d.cashier_metrics ?? {};
      // CR pos-4 section 2: a sales shift (cash_sales_minor) takes payment at the cash desk.
      const salesShift =
        posLabels && d.selected_shift != null && d.selected_shift['cash_sales_minor'] !== undefined;
      content.append(
        panel(
          'Отчёт по кассовой смене',
          'Полученные с кассы заказы за всю смену, включая переход через полночь.',
        ),
        stats([
          ['Заказы кассы', val(summary['orders'])],
          ['Отменены', val(summary['cancelled_orders'])],
          salesShift
            ? ['Оплачено на кассе', amount(summary['paid_total_minor'])]
            : ['Сумма неоплаченных заказов', amount(summary['unpaid_total_minor'])],
        ]),
        note(
          salesShift
            ? 'Смена продаж: оплаты и возвраты приняты кассой. Способы оплаты, чеки Webkassa и Z-отчёт - в разделе «Касса».'
            : 'Это полученные операционные данные кассы; полнота истории ещё не подтверждена. Подтверждённые оплаты, возвраты и фискальные итоги этой смены пока не передаются. Наличие заказа не означает оплату.',
        ),
      );
      if (d.selected_shift) content.append(this.cashierShift(d.selected_shift));
      return;
    }
    if (
      (page === 'orders' &&
        (clipped?.['orders'] || clipped?.['pos'] || clipped?.['cashier_orders'])) ||
      (page === 'finance' && (clipped?.['finance'] || clipped?.['refunds'] || clipped?.['issues']))
    )
      content.append(
        note(
          'Показаны последние записи периода. Выгрузка содержит только показанный список; для остальных записей сузьте период. Итоги рассчитаны по всему периоду.',
        ),
      );
    if (page === 'stoplist') {
      const availability = d.availability;
      if (!availability || !availability['observed_at']) {
        content.append(
          panel(
            'Ожидаем данные кассы',
            'Стоп-лист появится после первого подтверждённого обмена с точкой. Отсутствие данных не означает, что все блюда доступны.',
          ),
        );
        return;
      }
      const items = Array.isArray(availability['stopped_items'])
        ? (availability['stopped_items'] as Data[])
        : [];
      const ids = Array.isArray(availability['stopped_ids'])
        ? (availability['stopped_ids'] as string[])
        : [];
      const p = panel(
        'Стоп-лист точки',
        'Источник - касса. Изменения на кассе поступают в приложение через сервер.',
      );
      p.append(
        stats([
          ['На стопе', String(ids.length)],
          ['Последний обмен', date(availability['observed_at'])],
          ['Данные', availability['fresh'] === true ? 'Актуальны' : 'Ожидают обновления'],
        ]),
      );
      if (availability['fresh'] !== true)
        p.append(
          note(
            'Показан последний полученный стоп-лист. Текущую доступность подтвердит следующий обмен с кассой.',
          ),
        );
      p.append(
        table(
          ['Позиция', 'Тип', 'Статус'],
          ids.map((id) => {
            const item = items.find((item) => item['id'] === id);
            return [
              String(item?.['name'] ?? id),
              status(item?.['kind'] ?? 'position'),
              badge('stopped'),
            ];
          }),
          'В последнем полученном стоп-листе нет позиций.',
        ),
      );
      if (this.stops?.error) p.append(note(message(this.stops.error)));
      p.append(
        note(
          'Управление стоп-листом сейчас выполняется на кассе. Стоп из кабинета появится после обновления сервера и кассового узла.',
        ),
      );
      content.append(p);
      return;
    }
    if (page === 'dash' || page === 'reports') {
      // Cutover CC-7: the sales report of every channel, only from servers that have it.
      if (page === 'reports' && salesReportAvailable(d))
        content.append(this.sales.render((start, end) => this.model.salesReport(start, end)));
      // «Скорость кухни» (owner 27.11): stations and late orders of one day.
      if (page === 'reports')
        content.append(this.kitchenSpeed.render((date) => this.model.kitchenSpeed(date)));
      // Lane bo-ui (iiko-gap P0-6): today of every channel and the cash desks on «Главная».
      if (page === 'dash' && posLabels)
        content.append(
          this.home.render({
            branch: m.branch,
            posDay: (date, desk) => m.posDay(date, desk),
            salesReport: salesReportAvailable(d) ? (start, end) => m.salesReport(start, end) : null,
            open: () => {
              history.replaceState(null, '', '#pos');
              this.navigate('pos');
            },
          }),
          el('h2', 'pos-home-period', 'Приложение и киоск за выбранный период'),
        );
      content.append(
        stats([
          [
            'Подтверждённые оплаты',
            amount(metrics['captured_minor']),
            'Приложение и киоск, по времени оплаты',
          ],
          ['Возвраты', amount(metrics['refunded_minor']), 'Приложение и киоск'],
          ['Заказы приложения и киоска', val(metrics['orders'])],
          ['Выдано', val(metrics['handed_over']), 'Из заказов выбранного периода'],
        ]),
      );
      const grid = el('div', 'op-grid'),
        chart = panel('Оплаты по дням', 'Приложение и киоск, подтверждённые суммы, ₸'),
        bars = el('div', 'op-bars');
      const max = d.chart.reduce(
        (a, r) => (BigInt(String(r['amount_minor'])) > a ? BigInt(String(r['amount_minor'])) : a),
        1n,
      );
      for (const r of d.chart) {
        const b = el('div', 'op-bar');
        const bar = el('progress');
        bar.max = 1000;
        bar.value = Number((BigInt(String(r['amount_minor'])) * 1000n) / max);
        // Audit F19 (with the fixes): «05.11.2026», not «2026-11-05».
        const day = ui.fixes ? isoDay(r['day']) : val(r['day']);
        bar.setAttribute('aria-label', day);
        b.append(el('span', '', day), bar, el('strong', '', amount(r['amount_minor'])));
        bars.append(b);
      }
      if (!d.chart.length) bars.append(note('Подтверждённых оплат за этот период нет.'));
      chart.append(bars);
      const signals = panel('Требует внимания');
      signals.append(
        table(
          ['Показатель', 'Количество'],
          [
            ['Неизвестные платежи', val(metrics['unknown_payments'])],
            ['Заказы на кухне', val(metrics['kitchen_active'])],
            ['Сигналы сверки', String(d.issues.length) + (clipped?.['issues'] ? '+' : '')],
            ['Заказы кассы', val(d.cashier_metrics?.['orders'] ?? metrics['pos_orders'])],
          ],
        ),
      );
      grid.append(chart, signals);
      content.append(grid);
      const received = BigInt(String(metrics['captured_minor'])),
        refunded = BigInt(String(metrics['refunded_minor'])),
        completed = BigInt(String(metrics['completed_total_minor'])),
        count = BigInt(String(metrics['handed_over']));
      const report = [
        ['Оплаты', received.toString()],
        ['Возвраты', refunded.toString()],
        ['Оплаты за вычетом возвратов', (received - refunded).toString()],
        ['Средняя сумма выданного заказа', count ? (completed / count).toString() : '0'],
      ];
      if (page === 'reports') {
        const p = panel(
          'Финансовые показатели',
          'Средняя сумма: исходная сумма выданных заказов, до вычета возвратов.',
          [
            button('Скачать CSV', () =>
              // Audit F11 (with the fixes): tenge with a decimal comma, «Сумма, ₸».
              ui.fixes
                ? exportCsv(
                    'report',
                    ['Показатель', 'Сумма, ₸'],
                    report.map(([a, b]) => [a!, csvTenge(b)]),
                  )
                : exportCsv('report', ['Показатель', 'Сумма, минимальные единицы KZT'], report),
            ),
          ],
        );
        p.append(
          table(
            ['Показатель', 'Значение'],
            report.map(([a, b]) => [a!, amount(b)]),
          ),
        );
        content.append(
          p,
          note(
            'Суммы в этом блоке - только приложение и киоск. Продажи кассы и всех каналов - в блоке «Продажи» выше.',
          ),
        );
      }
      return;
    }
    if (page === 'orders' && posLabels) {
      this.posOrders(content, d);
      return;
    }
    if (page === 'orders') {
      const rows = [
          ...new Map(
            [...d.orders, ...d.pos, ...(d.cashier_orders ?? [])].map((row) => [
              String(row['id']),
              row,
            ]),
          ).values(),
        ].sort((a, b) => String(b['created_at']).localeCompare(String(a['created_at']))),
        p = panel(
          'Реестр заказов',
          'Последние 200 записей каждого источника. Новые отчёты кассы используют исходную дату заказа; для старого обмена отдельно указано время получения сервером.',
          [
            button('Проверка восстановления', () => this.restoreReviews()),
            button('Скачать CSV', () =>
              exportCsv(
                'orders',
                ['Заказ', 'Канал', 'Сумма в минимальных единицах KZT', 'Статус'],
                rows.map((o) => [
                  val(o['id']),
                  status(o['channel']),
                  val(o['total_minor']),
                  status(o['state']),
                ]),
              ),
            ),
          ],
        );
      let query = '',
        channel = '';
      const list = el('div');
      const draw = () => {
        list.replaceChildren(
          table(
            ['Заказ', 'Дата', 'Канал', 'Сумма', 'Оплата', 'Кухня', ''],
            rows
              .filter(
                (o) =>
                  (!channel || o['channel'] === channel) &&
                  (String(o['id']).includes(query.trim()) ||
                    String(o['display_number'] ?? '').includes(query.trim().replace(/^№\s*/, ''))),
              )
              .map((o) => [
                o['display_number']
                  ? '№' + String(o['display_number'])
                  : String(o['id']).slice(0, 8),
                (o['channel'] === 'pos' && o['source'] !== 'cashier_report'
                  ? 'Получен '
                  : 'Создан ') + date(o['created_at']),
                status(o['channel']),
                amount(o['total_minor']),
                badge(o['payment_state']),
                badge(o['kitchen_state'] ?? o['state']),
                button('Открыть', () => void this.order(String(o['id'])), 'button subtle'),
              ]),
          ),
        );
      };
      const toolbar = el('div', 'toolbar');
      toolbar.append(
        field(
          'Найти заказ',
          query,
          (v) => {
            query = v;
            draw();
          },
          { id: 'op-order-search' },
        ),
        select(
          'Канал',
          channel,
          [{ value: '', label: 'Все' }, ...opts(['mobile', 'pos', 'kiosk'])],
          (v) => {
            channel = v;
            draw();
          },
        ),
      );
      p.append(toolbar, list);
      draw();
      content.append(p);
      return;
    }
    if (page === 'stock') {
      content.append(
        stats([
          ['Ингредиентов', String(d.stock.length)],
          [
            'Оценка запасов',
            amount(d.stock.reduce((v, r) => v + BigInt(String(r['value_minor'] ?? 0)), 0n)),
          ],
          [
            'Ниже минимума',
            String(
              d.stock.filter(
                (r) =>
                  BigInt(String(r['quantity'] ?? 0)) <
                  BigInt(String(object(r['payload'])['minimum'])),
              ).length,
            ),
          ],
          ['Документы', String(d.documents.length), 'Последние 200'],
        ]),
      );
      const store = stockFixes(d) ? sessionStore() : null;
      content.append(
        this.inventory.render(d, {
          stock: (kind) => this.stock(kind),
          can: (permission) => permitted(d, permission),
          ...(stockFixes(d)
            ? {
                fixes: true,
                rights: (permission: string) => rightsText(d, permission),
                drafts: (['receipt', 'waste', 'count'] as const)
                  .filter(
                    (kind) =>
                      permitted(d, commandPermissionOf(kind)) &&
                      readDraft(store, this.stockDraftKey(kind)) !== null,
                  )
                  .map((kind) => ({
                    kind,
                    label: STOCK_TITLES[kind],
                    open: () => this.stock(kind),
                  })),
              }
            : {}),
          ...(stockV2(d)
            ? {
                report: (view: StockReportView, start: string, end: string) =>
                  this.model.stockReport(view, start, end),
              }
            : {}),
          // Step 8 «Подсчёт на закрытии»: the positions marked «Считать каждый день».
          ...(stockP1(d) && permitted(d, 'stock.count') && keyCountLines(d.stock).length
            ? {
                keyCount: {
                  open: () => this.stock('count', true),
                  items: keyCountLines(d.stock).length,
                },
              }
            : {}),
          // Stock fixes (iiko-gap P0-13): whether sales are written off (the branch mode of the
          // automatic consumption, step 5, while the server runs it; otherwise off).
          ...(stockFixes(d)
            ? {
                salesNotice: stockSalesNotice(
                  autoconsumeAvailable(d) ? this.consumptionMode(d) : 'off',
                  stockP1(d),
                  autoconsumeAvailable(d) ? this.consumptionStart(d) : null,
                  autoconsumeAvailable(d)
                    ? stallText(
                        backlogOf(object((d as unknown as Data)['stock_settings'])['backlog']),
                        this.consumptionMode(d),
                        d.as_of,
                      )
                    : null,
                ),
              }
            : {}),
          // Step 5 «Списание по продажам»: links with stock P1, mode and queue with autoconsume.
          ...(stockP1(d)
            ? {
                autoconsume: {
                  stamp: d.as_of,
                  callbacks: {
                    links: () => this.model.menuLinks(),
                    ...(autoconsumeAvailable(d)
                      ? {
                          consumption: (state: string, date: string) =>
                            this.model.consumption(state, date),
                        }
                      : {}),
                    editLink: permitted(d, 'menu_links.write')
                      ? (item: Data) => this.linkDialog(item)
                      : null,
                    approve: permitted(d, 'menu_links.approve')
                      ? (items: Data[]) => this.approveLinks(items)
                      : null,
                    mode:
                      autoconsumeAvailable(d) && permitted(d, 'stock.settings')
                        ? (view: ConsumptionView) => this.modeDialog(view)
                        : null,
                    retry:
                      autoconsumeAvailable(d) && permitted(d, 'consumption.write')
                        ? (item: Data) => this.consumptionDialog(item, 'retry')
                        : null,
                    skip:
                      autoconsumeAvailable(d) && permitted(d, 'consumption.write')
                        ? (item: Data) => this.consumptionDialog(item, 'skip')
                        : null,
                    rights: (permission: string) =>
                      rightsText(d, permission) ??
                      'У вас доступ только для просмотра. Это действие выполняет управляющий точки.',
                  },
                },
              }
            : {}),
          // Бухгалтер-калькулятор (28.11): «Калькуляция» for the roles that read the money.
          ...(costingAvailable(d) && permitted(d, 'finance.read')
            ? {
                costing: async () => {
                  const out = await this.model.opsView('costing');
                  return costingView(out.value, out.branch);
                },
              }
            : {}),
          // Lane bo-ui2 step 4: «Остатки» from the server, «Движение» by position, «К заказу».
          ...(stockReportsAvailable(d)
            ? {
                reports: {
                  balances: async () => {
                    const out = await this.model.opsView('stock', { view: 'balances' });
                    return stockBalancesView(out.value, out.branch);
                  },
                  reorder: async () => {
                    const out = await this.model.opsView('stock', { view: 'reorder' });
                    return stockReorderView(out.value, out.branch);
                  },
                  today: () => almatyDay(new Date()),
                  // A request from «К заказу» only where «Закупки» runs; disabled with the reason
                  // for a role that may not create one.
                  ...(supplyAvailable(d) && this.requestFromHint
                    ? {
                        createRequest: permitted(d, 'supply.write') ? this.requestFromHint : null,
                        requestRights: permitted(d, 'supply.write')
                          ? null
                          : rightsText(d, 'supply.write'),
                      }
                    : {}),
                },
              }
            : {}),
          // Stock P1: «Списания», «Движение», «Последний подсчёт» and storno.
          ...(stockP1(d)
            ? {
                stockP1: {
                  reverse: permitted(d, 'stock.reverse')
                    ? (document: Data) => this.reverse(document)
                    : null,
                  reverseRights: permitted(d, 'stock.reverse')
                    ? null
                    : rightsText(d, 'stock.reverse'),
                },
              }
            : {}),
          records: (kind) =>
            kind === 'ingredient'
              ? this.records('ingredient', 'Ингредиенты', [
                  ['Единица', (p) => status(p['unit'])],
                  ['Используется', (p) => (p['active'] ? 'Да' : 'Нет')],
                ])
              : this.records('recipe', 'Техкарты', [
                  [
                    'Блюдо',
                    (p) =>
                      this.catalog()?.products.find((v) => v.id === p['product_id'])?.name.ru ??
                      val(p['product_id']),
                  ],
                  ['Компоненты', (p) => String((p['lines'] as Data[]).length)],
                ]),
        }),
      );
      return;
    }
    if (page === 'finance') {
      // Audit F13 (with the fixes): one date on the page. The header period is gone here; the
      // blocks below show the reconciliation day (or their own day without reconciliation).
      if (ui.fixes) {
        this.settlementsDay(content, d.as_of);
        return;
      }
      this.settlementBlocks(content, d);
      return;
    }
    // Owner 15.11.2026: the storefront video, only on servers with capabilities.app_splash.
    if (page === 'promo' && d.capabilities?.['app_splash'] === true)
      content.append(this.splashPanel());
    if (page === 'promo')
      content.append(
        this.records('promo', 'Промо и баннеры', [
          ['Каналы', (p) => (p['channels'] as string[]).map(status).join(' · ')],
          ['Статус', (p) => badge(p['status'])],
          ['Начало', (p) => date(object(p['schedule'])['starts_at'])],
        ]),
      );
    if (page === 'games') content.append(this.gamesPanel());
    if (page === 'guests') {
      // Owner 15.11.2026: name and phone from the app profile instead of an id. The server sends
      // the full number only to a manager grant, a masked one to the other roles.
      const contacts = d.guests.some((v) => 'phone' in v);
      const masked = d.guests.some((v) => v['phone_masked'] === true);
      const p = panel(
        'Гости точки',
        !contacts
          ? 'Только гости с заказами в этой точке. Контактные данные скрыты.'
          : masked
            ? 'Гости с заказами в этой точке. Полный номер телефона видит только управляющий.'
            : 'Гости с заказами в этой точке: имя и телефон, которые гость указал в приложении.',
      );
      p.append(
        contacts
          ? table(
              ['Гость', 'Телефон', 'Дата рождения', 'Заказов', 'Последний заказ', 'Рассылки'],
              d.guests.map((v) => [
                v['name'] ? String(v['name']) : 'Без имени',
                v['phone'] ? String(v['phone']) : '-',
                /^\d{4}-\d{2}-\d{2}$/.test(String(v['birth_date'] ?? ''))
                  ? String(v['birth_date']).split('-').reverse().join('.')
                  : '-',
                val(v['orders']),
                date(v['last_order_at']),
                v['marketing_consent'] ? 'Согласен' : 'Не согласен',
              ]),
            )
          : table(
              ['Гость', 'Заказов', 'Последний заказ', 'Рассылки'],
              d.guests.map((v) => [
                'Гость …' + String(v['id']).slice(-4).toUpperCase(),
                val(v['orders']),
                date(v['last_order_at']),
                v['marketing_consent'] ? 'Согласен' : 'Не согласен',
              ]),
            ),
      );
      content.append(
        p,
        this.records(
          'campaign',
          'Кампании',
          [
            ['Сегмент', (p) => status(p['segment'])],
            ['Статус', (p) => badge(p['status'])],
            ['Лимит', (p) => val(p['daily_limit'])],
          ],
          'Кампании пока только сохраняются, отправлять уведомления гостям нельзя.',
        ),
      );
    }
    if (page === 'tickets' && ui.fixes) {
      // Audit F15: priority, «Просрочено» in words, overdue first, then urgent, then by due time.
      const now = Date.now();
      const overdue = (p: Data) =>
        ['new', 'in_progress'].includes(String(p['status'])) &&
        typeof p['due_at'] === 'string' &&
        Date.parse(p['due_at']) < now;
      const rank = (r: Entry) =>
        (overdue(r.payload) ? 0 : 2) + (r.payload['priority'] === 'urgent' ? 0 : 1);
      content.append(
        this.records(
          'ticket',
          'Обращения',
          [
            ['Тип', (p) => status(p['category'])],
            [
              'Приоритет',
              (p) => {
                const b = el('span', 'op-badge', status(p['priority']));
                if (p['priority'] === 'urgent') b.classList.add('bad');
                return b;
              },
            ],
            [
              'Статус',
              (p) => {
                const box = el('div', 'op-ticket-state');
                box.append(badge(p['status']));
                if (overdue(p)) box.append(el('span', 'op-badge bad op-overdue', 'Просрочено'));
                return box;
              },
            ],
            ['Срок', (p) => date(p['due_at'])],
            [
              'Ответственный',
              (p) =>
                this.options('employee').find((v) => v.value === p['assignee_id'])?.label ?? '-',
            ],
          ],
          'Просроченные обращения - сверху, затем срочные.',
          (a, b) =>
            rank(a) - rank(b) ||
            String(a.payload['due_at'] ?? '9999').localeCompare(
              String(b.payload['due_at'] ?? '9999'),
            ),
        ),
      );
    } else if (page === 'tickets')
      content.append(
        this.records('ticket', 'Обращения', [
          ['Тип', (p) => status(p['category'])],
          ['Статус', (p) => badge(p['status'])],
          ['Срок', (p) => date(p['due_at'])],
          [
            'Ответственный',
            (p) => this.options('employee').find((v) => v.value === p['assignee_id'])?.label ?? '-',
          ],
        ]),
      );
    if (page === 'reviews')
      content.append(
        this.records(
          'review',
          'Отзывы',
          [
            ['Оценка', (p) => `${Number(p['stars'])} из 5 ` + '★'.repeat(Number(p['stars']))],
            ['Отзыв', (p) => val(p['text'])],
            ['Статус', (p) => badge(p['status'])],
          ],
          'Отзывы гостей, которые внёс сотрудник. Отзывы с сайтов и карт сюда автоматически не попадают.',
        ),
      );
    if (page === 'stations') {
      content.append(
        this.records(
          'station',
          'План станций',
          [
            ['Роль', (p) => status(p['role'])],
            ['Позиций', (p) => String((p['product_ids'] as string[]).length)],
            ['Норма', (p) => val(p['target_seconds']) + ' с'],
          ],
          'Изменение плана не меняет маршруты уже принятых заказов.',
        ),
      );
      const plan = this.stationPlan();
      if (plan) content.append(this.stationPlanPanel(plan));
      const p = panel(
        'Заказы на кухне',
        ui.fixes
          ? 'Последние 50 заказов из обмена с локальной точкой. Все заказы с оплатой и кухней - в разделе «Заказы».'
          : 'Последнее подтверждённое состояние из обмена с локальной точкой.',
        ui.fixes
          ? [
              button(
                'Открыть «Заказы»',
                () => {
                  history.replaceState(null, '', '#orders');
                  this.navigate('orders');
                },
                'button subtle',
              ),
            ]
          : [],
      );
      p.append(
        table(
          ['Заказ', 'Статус', 'Версия плана станций', 'Получено'],
          (ui.fixes ? d.kitchen.slice(0, 50) : d.kitchen).map((v) => [
            v['display_number'] ? val(v['display_number']) : 'Без номера',
            badge(v['state']),
            val(v['routing_version']),
            date(v['observed_at']),
          ]),
        ),
      );
      content.append(p);
    }
    if (page === 'devices') {
      const p = panel(
        'Устройства точки',
        'Когда устройство последний раз передавало данные. Это не значит, что оно на связи сейчас.',
      );
      p.append(
        table(
          ['Устройство', 'Тип', 'Доступ', 'Связь с кухней', 'Связь с кассой', 'Действия'],
          d.devices.map((v) => [
            val(v['name']),
            status(v['kind']),
            badge(v['status']),
            date(v['last_fulfillment_at']),
            date(v['last_pos_at']),
            v['kind'] === 'edge'
              ? el('span', 'muted', 'Замена кассы - только по процедуре переноса точки.')
              : v['kind'] === 'kiosk'
                ? el(
                    'span',
                    'muted',
                    'Доступ iPad сохраняется. Используйте штатную процедуру настройки киоска.',
                  )
                : permitted(d, 'devices.write') && v['status'] !== 'revoked'
                  ? button('Отключить устройство', () => this.revokeDevice(v), 'button subtle')
                  : el('span'),
          ]),
        ),
      );
      content.append(p);
    }
    if (page === 'shifts') {
      const shifts = d.cashier_shifts ?? [];
      const p = panel(
        'Кассовые смены',
        shifts.length
          ? 'Открытия и закрытия передаются с кассы. Выберите смену, чтобы увидеть полученные заказы. Полнота истории ещё не подтверждена.'
          : 'Ожидаем первый подтверждённый отчёт кассы.',
      );
      p.append(
        table(
          ['Открыта', 'Закрыта', 'Состояние', 'Ожидаемый остаток', 'Расхождение', ''],
          shifts.map((shift) => [
            date(shift['opened_at']),
            date(shift['closed_at']),
            badge(shift['state']),
            amount(shift['expected_cash_minor']),
            shift['discrepancy_minor'] == null ? '-' : amount(shift['discrepancy_minor']),
            button(
              'Отчёт по смене',
              () =>
                void m.load(m.actor, m.branch, m.period, {
                  ...m.filters,
                  shiftId: String(shift['id']),
                }),
              'button subtle',
              'cashier-shift-' + String(shift['id']),
            ),
          ]),
        ),
      );
      content.append(p);
      if (clipped?.['cashier_shifts'])
        content.append(
          note('Показаны последние 200 смен периода. Для остальных смен сузьте период.'),
        );
      if (d.selected_shift) content.append(this.cashierShift(d.selected_shift));
      // Lane bo-ui step 6: with the manager shift the old journal is read only (the server
      // refuses new entries) and shows its newest 200 entries.
      const journalReadOnly = managerShiftsAvailable(d);
      content.append(
        this.records(
          'shift',
          'Управленческий журнал',
          [
            [
              'Ответственный',
              (p) =>
                this.options('employee').find((v) => v.value === p['employee_id'])?.label ?? '-',
            ],
            ['Открыта', (p) => date(p['opened_at'])],
            ['Закрыта', (p) => date(p['closed_at'])],
          ],
          journalReadOnly
            ? 'Прежний журнал, только для чтения. Смены менеджера ведутся в блоке «Смена менеджера» выше.' +
                (clipped?.['shift_records'] ? ' Показаны последние 200 записей.' : '')
            : 'Управленческая смена. Не заменяет фискальную смену кассы.',
          undefined,
          journalReadOnly,
        ),
      );
      // Audit F16 (with the fixes): the employees are kept on the «Сотрудники» tab above only.
      if (!ui.fixes)
        content.append(
          this.records(
            'employee',
            'Сотрудники',
            [
              ['Роль', (p) => status(p['role'])],
              ['Работает', (p) => (p['active'] ? 'Да' : 'Нет')],
            ],
            'Карточки для учёта. Доступ к кассе и кухне выдаётся отдельно.',
          ),
        );
      else
        content.append(
          note('Карточки сотрудников, ставки и роли - на вкладке «Сотрудники» раздела «Смены».'),
        );
    }
    if (page === 'audit' && ui.fixes) {
      this.auditPage(content, d);
      return;
    }
    if (page === 'audit') {
      const rows = [...d.audit, ...d.catalog_audit].sort((a, b) =>
          String(b['created_at']).localeCompare(String(a['created_at'])),
        ),
        p = panel('История изменений', 'Последние 200 операций бэк-офиса и 100 операций каталога.');
      p.append(
        table(
          ['Время', 'Автор', 'Операция', 'Причина'],
          rows.map((v) => [
            date(v['created_at']),
            String(v['actor_id']).slice(0, 8),
            val(v['action']),
            val(v['reason']),
          ]),
        ),
      );
      content.append(p);
    }
  }
}
