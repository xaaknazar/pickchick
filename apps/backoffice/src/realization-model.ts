/**
 * «Акт реализации» of the cabinet (owner 02.12.2026, stage 3 «Склад как в iiko»): pure helpers
 * over GET .../ops/nomenclature?realization=<date> (packages/backoffice-core/src/realization.ts).
 * Shown inside «Номенклатура» next to «Меню и блюда» (capabilities.menu_dishes). Read only: the
 * act shows what the nightly write-off of iiko would take for the day; no document is written.
 * Money is whole tiyn in strings, quantities exact decimals in the main unit.
 */
type Data = Record<string, unknown>;
const isObject = (v: unknown): v is Data =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const minor = (v: unknown) => typeof v === 'string' && /^-?\d{1,18}$/.test(v);
const minorOrNull = (v: unknown) => v === null || minor(v);
const text = (v: unknown) => typeof v === 'string';
const textOrNull = (v: unknown) => v === null || typeof v === 'string';
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
function invalid(): never {
  throw new Error('INVALID_RESPONSE');
}

export const ACT_CHANNELS = ['hall', 'glovo', 'yandex_eda', 'wolt'] as const;
export type ActChannel = (typeof ACT_CHANNELS)[number];
export const ACT_CHANNEL_LABELS: Record<ActChannel, string> = {
  hall: 'Зал, приложение, киоск',
  glovo: 'Glovo',
  yandex_eda: 'Яндекс Еда',
  wolt: 'Wolt',
};
export type PositionStatus = 'ok' | 'no_link' | 'item_missing' | 'no_chart';
export const STATUS_LABELS: Record<PositionStatus, string> = {
  ok: 'списывается',
  no_link: 'нет блюда в «Меню и блюда»',
  item_missing: 'блюдо удалено из номенклатуры',
  no_chart: 'нет техкарты на эту дату',
};
export type GoodsKind = 'goods' | 'direct' | 'no_chart';
export const GOODS_KIND_LABELS: Record<GoodsKind, string> = {
  goods: 'товар',
  direct: 'готовое изделие',
  no_chart: 'без техкарты',
};
export type WarningCode = 'NESTED_NO_CHART' | 'CYCLE' | 'DEPARTMENT_UNKNOWN' | 'ITEM_MISSING';
export const WARNING_LABELS: Record<WarningCode, string> = {
  NESTED_NO_CHART: 'Заготовка без техкарты на эту дату, списывается сама',
  CYCLE: 'Техкарта ссылается сама на себя, дальше не раскрыта',
  DEPARTMENT_UNKNOWN: 'Отбор по точкам в техкарте, точка не определена',
  ITEM_MISSING: 'Строка техкарты ссылается на неизвестную позицию',
};

export type ActItem = {
  item_id: string;
  name: string | null;
  num: string | null;
  type: string | null;
  deleted: boolean;
};
export type ActPosition = {
  channel: ActChannel;
  catalog_key: string;
  kind: 'product' | 'combo' | 'set' | 'option';
  name_ru: string;
  product_name_ru: string;
  quantity: number;
  item: ActItem | null;
  status: PositionStatus;
  cost_minor: string | null;
  complete: boolean;
};
export type ActGoods = ActItem & {
  unit: string | null;
  kind: GoodsKind;
  quantity: string;
  unit_cost_minor: string | null;
  cost_minor: string | null;
};
export type RealizationAct = {
  branch: string;
  date: string;
  department: { id: string; name: string } | null;
  sources: { pos: boolean; truncated: boolean };
  orders: { orders: number; excluded: number; without_revenue: number; unknown_lines: number };
  positions: ActPosition[];
  goods: ActGoods[];
  unlinked: ActPosition[];
  warnings: { code: WarningCode; item_id: string; name: string | null }[];
  totals: {
    positions: number;
    sold_quantity: number;
    unlinked: number;
    unlinked_quantity: number;
    goods: number;
    cost_minor: string;
    complete: boolean;
  };
};

const isChannel = (v: unknown): v is ActChannel => ACT_CHANNELS.some((c) => c === v);
const checkItem = (v: unknown) =>
  isObject(v) &&
  text(v.item_id) &&
  textOrNull(v.name) &&
  textOrNull(v.num) &&
  textOrNull(v.type) &&
  typeof v.deleted === 'boolean';
const checkPosition = (v: unknown) =>
  isObject(v) &&
  isChannel(v.channel) &&
  text(v.catalog_key) &&
  ['product', 'combo', 'set', 'option'].includes(v.kind as string) &&
  text(v.name_ru) &&
  text(v.product_name_ru) &&
  count(v.quantity) &&
  (v.item === null || checkItem(v.item)) &&
  Object.hasOwn(STATUS_LABELS, v.status as string) &&
  minorOrNull(v.cost_minor) &&
  typeof v.complete === 'boolean';

/** The act of `date` for `branch`, checked; INVALID_RESPONSE otherwise. */
export function realizationAct(value: unknown, branch: string, date: string): RealizationAct {
  if (
    !isObject(value) ||
    value.schema_version !== 1 ||
    value.branch_id !== branch ||
    value.mode !== 'realization' ||
    value.date !== date ||
    !(
      value.department === null ||
      (isObject(value.department) && text(value.department.id) && text(value.department.name))
    ) ||
    !isObject(value.sources) ||
    typeof value.sources.pos !== 'boolean' ||
    typeof value.sources.truncated !== 'boolean' ||
    !isObject(value.orders) ||
    !['orders', 'excluded', 'without_revenue', 'unknown_lines'].every((k) =>
      count((value.orders as Data)[k]),
    ) ||
    !Array.isArray(value.positions) ||
    !value.positions.every(checkPosition) ||
    !Array.isArray(value.unlinked) ||
    !value.unlinked.every(checkPosition) ||
    !Array.isArray(value.goods) ||
    !value.goods.every(
      (g) =>
        checkItem(g) &&
        textOrNull(g.unit) &&
        Object.hasOwn(GOODS_KIND_LABELS, g.kind) &&
        typeof g.quantity === 'string' &&
        /^\d+(\.\d+)?$/.test(g.quantity) &&
        minorOrNull(g.unit_cost_minor) &&
        minorOrNull(g.cost_minor),
    ) ||
    !Array.isArray(value.warnings) ||
    !value.warnings.every(
      (w) =>
        isObject(w) &&
        Object.hasOwn(WARNING_LABELS, w.code as string) &&
        text(w.item_id) &&
        textOrNull(w.name),
    ) ||
    !isObject(value.totals) ||
    !['positions', 'sold_quantity', 'unlinked', 'unlinked_quantity', 'goods'].every((k) =>
      count((value.totals as Data)[k]),
    ) ||
    !minor(value.totals.cost_minor) ||
    typeof value.totals.complete !== 'boolean'
  )
    invalid();
  return {
    branch,
    date,
    department: value.department as RealizationAct['department'],
    sources: value.sources as RealizationAct['sources'],
    orders: value.orders as RealizationAct['orders'],
    positions: value.positions as ActPosition[],
    goods: value.goods as ActGoods[],
    unlinked: value.unlinked as ActPosition[],
    warnings: value.warnings as RealizationAct['warnings'],
    totals: value.totals as RealizationAct['totals'],
  };
}

/** «0.0048» -> «0,0048»; the unit after it when given. */
export const actQuantity = (value: string, unit?: string | null) =>
  `${value.replace('.', ',')}${unit ? ` ${unit}` : ''}`;
const money = (value: string | null) => {
  if (value === null) return '';
  const n = BigInt(value);
  const a = n < 0n ? -n : n;
  return `${n < 0n ? '-' : ''}${a / 100n},${(a % 100n).toString().padStart(2, '0')}`;
};
/** The position as the manager names it: an option with its product. */
export const positionName = (p: ActPosition) =>
  p.kind === 'option' ? `${p.name_ru} (${p.product_name_ru})` : p.name_ru;
/** Sold quantity per channel, for the summary (channels without sales left out). */
export function channelTotals(act: RealizationAct) {
  return ACT_CHANNELS.map((channel) => {
    const list = act.positions.filter((p) => p.channel === channel);
    return {
      channel,
      sold: list.reduce((n, p) => n + p.quantity, 0),
      unlinked: list.filter((p) => p.status !== 'ok').reduce((n, p) => n + p.quantity, 0),
    };
  }).filter((c) => c.sold > 0);
}

/** CSV of the act (the sales report format: «;», quoted, UTF-8 BOM): goods, then positions. */
export function realizationCsv(act: RealizationAct): string[][] {
  return [
    ['Акт реализации', act.date, act.department?.name ?? ''],
    [],
    [
      'Списание',
      'Артикул',
      'Название',
      'Ед. изм.',
      'Количество',
      'Себестоимость ед., ₸',
      'Сумма, ₸',
    ],
    ...act.goods.map((g) => [
      GOODS_KIND_LABELS[g.kind],
      g.num ?? '',
      g.name ?? '',
      g.unit ?? '',
      g.quantity.replace('.', ','),
      money(g.unit_cost_minor),
      money(g.cost_minor),
    ]),
    ['Итого', '', '', '', '', '', money(act.totals.cost_minor)],
    [],
    ['Канал', 'Позиция меню', 'Продано', 'Блюдо', 'Артикул', 'Себестоимость, ₸', 'Состояние'],
    ...act.positions.map((p) => [
      ACT_CHANNEL_LABELS[p.channel],
      positionName(p),
      String(p.quantity),
      p.item?.name ?? '',
      p.item?.num ?? '',
      money(p.cost_minor),
      STATUS_LABELS[p.status],
    ]),
  ];
}

export type RealizationPrintSheet = {
  title: string;
  meta: string[];
  unlinked: string[][];
  goods: string[][];
  goodsTotal: string;
  positions: string[][];
  warnings: string[];
  signatures: string[];
};

const printDate = (iso: string) => {
  const [y, m, d] = iso.split('-');
  return d && m && y ? `${d}.${m}.${y}` : iso;
};
const printMoney = (value: string | null) => {
  if (value === null) return '-';
  const n = BigInt(value);
  const neg = n < 0n;
  const a = neg ? -n : n;
  const whole = (a / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const part = a % 100n;
  return `${neg ? '-' : ''}${whole}${part ? ',' + part.toString().padStart(2, '0') : ''} ₸`;
};

/** Printable A4 sheet data for «Акт реализации» (pure, no DOM). */
export function realizationPrintModel(act: RealizationAct): RealizationPrintSheet {
  const channels = channelTotals(act).map(
    (c) =>
      `${ACT_CHANNEL_LABELS[c.channel]}: ${c.sold}` +
      (c.unlinked ? ` (не списывается ${c.unlinked})` : ''),
  );
  const meta = [
    `Точка iiko: ${act.department?.name ?? 'не определена'}`,
    `Заказов: ${act.orders.orders}` +
      (act.orders.excluded ? `, отменено до кухни: ${act.orders.excluded}` : '') +
      (act.orders.without_revenue ? `, без выручки: ${act.orders.without_revenue}` : ''),
    ...(channels.length ? [`Каналы: ${channels.join('; ')}`] : []),
    `Себестоимость: ${printMoney(act.totals.cost_minor)}` +
      (act.totals.complete ? '' : ' (неполная)'),
    ...(!act.sources.pos ? ['Продажи кассы недоступны: только приложение и киоск.'] : []),
    ...(act.sources.truncated ? ['Показана часть продаж дня (достигнут предел строк).'] : []),
  ];
  return {
    title: `Акт реализации за ${printDate(act.date)}`,
    meta,
    unlinked: act.unlinked.map((p) => [
      positionName(p),
      ACT_CHANNEL_LABELS[p.channel],
      String(p.quantity),
      STATUS_LABELS[p.status] + (p.item?.name ? ` (${p.item.name})` : ''),
    ]),
    goods: act.goods.map((g, i) => [
      String(i + 1),
      g.num ?? '-',
      g.name ?? g.item_id,
      GOODS_KIND_LABELS[g.kind],
      actQuantity(g.quantity, g.unit),
      printMoney(g.unit_cost_minor),
      printMoney(g.cost_minor),
    ]),
    goodsTotal: printMoney(act.totals.cost_minor),
    positions: act.positions.map((p) => [
      ACT_CHANNEL_LABELS[p.channel],
      positionName(p),
      String(p.quantity),
      p.item ? `${p.item.name ?? 'удалено'}${p.item.num ? ` (${p.item.num})` : ''}` : '-',
      p.status === 'ok' ? printMoney(p.cost_minor) : STATUS_LABELS[p.status],
    ]),
    warnings: act.warnings.map((w) => `${WARNING_LABELS[w.code]}: ${w.name ?? w.item_id}`),
    signatures: ['Управляющий', 'Бухгалтер-калькулятор'],
  };
}
