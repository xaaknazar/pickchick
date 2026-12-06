/**
 * «Номенклатура и техкарты» of the cabinet (owner 30.11/01.12.2026: accounting exactly as iiko
 * keeps it): pure helpers over GET .../ops/nomenclature (packages/backoffice-core/src/
 * nomenclature.ts). Used only while GET branches/:id reports capabilities.nomenclature and the
 * role reads the money. Money is whole tiyn as strings; quantities are exact decimal strings.
 */
type Data = Record<string, unknown>;
const isObject = (v: unknown): v is Data =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const whole = (v: unknown): v is string => typeof v === 'string' && /^-?(0|[1-9][0-9]*)$/.test(v);
const minorOrNull = (v: unknown) => v === null || whole(v);
const decimal = (v: unknown): v is string => typeof v === 'string' && /^\d+(\.\d+)?$/.test(v);
const day = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
function invalid(): never {
  throw new Error('INVALID_RESPONSE');
}

export const NOMENCLATURE_SECTION = [
  'nomenclature',
  'Номенклатура',
  'Товары, заготовки, блюда и модификаторы с техкартами по датам, как в iiko',
] as const;
export type ItemType = 'GOODS' | 'DISH' | 'PREPARED' | 'MODIFIER' | 'SERVICE';
export const TYPE_LABELS: Record<ItemType, string> = {
  DISH: 'Блюдо',
  GOODS: 'Товар',
  MODIFIER: 'Модификатор',
  PREPARED: 'Заготовка',
  SERVICE: 'Услуга',
};
/** The tabs of iiko's nomenclature, in its order. */
export const TYPE_TABS: readonly (readonly [ItemType | 'ALL', string])[] = [
  ['ALL', 'Все'],
  ['DISH', 'Блюда'],
  ['GOODS', 'Товары'],
  ['MODIFIER', 'Модификаторы'],
  ['PREPARED', 'Заготовки'],
  ['SERVICE', 'Услуги'],
];
const TYPES = Object.keys(TYPE_LABELS);

export type NomenclatureListItem = {
  id: string;
  type: ItemType;
  name: string;
  num: string;
  code: string;
  group_id: string | null;
  unit: string | null;
  category_id: string | null;
  accounting_category_id: string | null;
  cooking_place_id: string | null;
  sale_price_minor: string;
  deleted: boolean;
  versions: number;
  chart: string | null;
  cost_minor: string | null;
  cost_source: 'chart' | 'price' | null;
  complete: boolean;
  missing: string[];
  iiko_cost_minor: string | null;
  /** Changed in the back office: a re-import from iiko keeps it (owner 02.12.2026). */
  local?: boolean;
};
export type NomenclatureGroup = {
  id: string;
  parent_id: string | null;
  name: string;
  num: string;
  deleted: boolean;
};
export type NomenclatureRef = { kind: string; id: string; name: string; deleted: boolean };
export type Imported = { source: string; exported_at: string; imported_at: string } | null;
export type NomenclatureList = {
  as_of: string;
  date: string;
  imported: Imported;
  groups: NomenclatureGroup[];
  refs: NomenclatureRef[];
  items: NomenclatureListItem[];
};
export type ChartLineView = {
  item_id: string;
  name: string | null;
  type: ItemType | null;
  unit: string | null;
  deleted: boolean;
  amount_in: string;
  amount_middle: string;
  amount_out: string;
  package_count: string;
  unit_cost_minor: string | null;
  cost_minor: string | null;
};
export type ChartVersion = {
  id: string;
  date_from: string;
  date_to: string | null;
  in_force: boolean;
  assembled_amount: string;
  writeoff_strategy: 'ASSEMBLE' | 'DIRECT';
  writeoff_departments: { departments: string[]; inverse: boolean } | null;
  technology: string;
  description: string;
  appearance: string;
  organoleptic: string;
  output_comment: string;
  lines: ChartLineView[];
};
export type ModifierRule = {
  modifier: string;
  min: number;
  max: number;
  default: number;
  free: number;
  required: boolean;
  children: ModifierRule[];
};
export type NomenclatureCard = {
  as_of: string;
  date: string;
  imported: Imported;
  item: NomenclatureListItem & {
    description: string;
    unit_weight: string;
    unit_id: string | null;
    tax_category_id: string | null;
    /** The edit token of the card (packages/backoffice-core/src/nomenclature-edit.ts). */
    updated_at: string;
    containers: {
      id: string;
      name: string;
      num?: string;
      count: string;
      full_weight: string;
      deleted: boolean;
    }[];
    modifiers: ModifierRule[];
    modifier_names: Record<string, string | null>;
  };
  versions: ChartVersion[];
  used_in: { id: string; name: string; type: ItemType; deleted: boolean }[];
  /**
   * «Единое меню» (cloud 086): the hall products of the branch a dish is linked to; null for
   * another type or before 086, absent on older servers.
   */
  menu?: ItemMenu | null;
};
/** One hall product of a dish: published, still only in the draft, or neither (left the menu). */
export type ItemMenu = {
  hall: { catalog_key: string; name_ru: string | null; published: boolean; in_draft: boolean }[];
};
function checkItemMenu(v: unknown) {
  if (v === undefined || v === null) return;
  if (!isObject(v) || !Array.isArray(v['hall'])) invalid();
  for (const h of v['hall'] as unknown[])
    if (
      !isObject(h) ||
      typeof h['catalog_key'] !== 'string' ||
      !(h['name_ru'] === null || typeof h['name_ru'] === 'string') ||
      typeof h['published'] !== 'boolean' ||
      typeof h['in_draft'] !== 'boolean'
    )
      invalid();
}

/** The nomenclature answers on this server (BACKOFFICE_CALCULATOR_ENABLED with cloud 084). */
export const nomenclatureAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Data)['nomenclature'] === true,
  );
/** Editing answers on this server (capabilities.nomenclature_edit, owner 02.12.2026). */
export const nomenclatureEditable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Data)['nomenclature_edit'] === true,
  );

function checkItem(i: unknown): asserts i is NomenclatureListItem {
  if (
    !isObject(i) ||
    typeof i['id'] !== 'string' ||
    !TYPES.includes(String(i['type'])) ||
    typeof i['name'] !== 'string' ||
    typeof i['num'] !== 'string' ||
    !whole(i['sale_price_minor']) ||
    typeof i['deleted'] !== 'boolean' ||
    !minorOrNull(i['cost_minor']) ||
    !minorOrNull(i['iiko_cost_minor']) ||
    typeof i['complete'] !== 'boolean' ||
    !Array.isArray(i['missing'])
  )
    invalid();
}
function checkBase(value: unknown, branch: string): asserts value is Data {
  if (
    !isObject(value) ||
    value['view'] !== 'nomenclature' ||
    value['branch_id'] !== branch ||
    typeof value['as_of'] !== 'string' ||
    !day(value['date'])
  )
    invalid();
}

/** GET .../ops/nomenclature of this branch (the list), checked before the page trusts it. */
export function nomenclatureList(value: unknown, branch: string): NomenclatureList {
  checkBase(value, branch);
  if (
    !Array.isArray(value['items']) ||
    !Array.isArray(value['groups']) ||
    !Array.isArray(value['refs'])
  )
    invalid();
  for (const i of value['items'] as unknown[]) checkItem(i);
  for (const g of value['groups'] as unknown[])
    if (!isObject(g) || typeof g['id'] !== 'string' || typeof g['name'] !== 'string') invalid();
  return value as unknown as NomenclatureList;
}

/** GET .../ops/nomenclature?id= of this branch (one item), checked before the page trusts it. */
export function nomenclatureCard(value: unknown, branch: string, id: string): NomenclatureCard {
  checkBase(value, branch);
  const item = value['item'];
  checkItem(item);
  if (
    (item as Data)['id'] !== id ||
    !Array.isArray(value['versions']) ||
    !Array.isArray(value['used_in'])
  )
    invalid();
  for (const v of value['versions'] as unknown[]) {
    if (
      !isObject(v) ||
      !day(v['date_from']) ||
      !(v['date_to'] === null || day(v['date_to'])) ||
      !decimal(v['assembled_amount']) ||
      !['ASSEMBLE', 'DIRECT'].includes(String(v['writeoff_strategy'])) ||
      !Array.isArray(v['lines'])
    )
      invalid();
    for (const l of v['lines'] as unknown[])
      if (
        !isObject(l) ||
        typeof l['item_id'] !== 'string' ||
        !decimal(l['amount_in']) ||
        !decimal(l['amount_middle']) ||
        !decimal(l['amount_out']) ||
        !minorOrNull(l['cost_minor'])
      )
        invalid();
  }
  checkItemMenu(value['menu']);
  return value as unknown as NomenclatureCard;
}

/** «0.0416» -> «0,0416»; the unit after it when given. */
export function quantityText(value: string, unit?: string | null): string {
  const s = value.replace('.', ',');
  return unit ? `${s} ${unit}` : s;
}
/** «2026-11-01» -> «01.11.2026». */
export const dmy = (date: string) => `${date.slice(8, 10)}.${date.slice(5, 7)}.${date.slice(0, 4)}`;
/** The period of a card version in words, as iiko shows it. */
export function periodText(v: { date_from: string; date_to: string | null }): string {
  return v.date_to === null
    ? `с ${dmy(v.date_from)}`
    : `с ${dmy(v.date_from)} по ${dmy(prevDay(v.date_to))}`;
}
function prevDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
/** How the card is written off, in iiko's words. */
export function writeoffText(v: ChartVersion, departments: Map<string, string>): string {
  if (v.writeoff_strategy === 'ASSEMBLE') return 'Списывать ингредиенты (по техкарте)';
  const spec = v.writeoff_departments;
  // iiko's departments filter: an empty list with inverse is every department, without it none.
  if (!spec) return 'Списывать готовое изделие';
  if (spec.departments.length === 0)
    return spec.inverse
      ? 'Списывать готовое изделие на всех точках'
      : 'Списывать ингредиенты на всех точках';
  const names = spec.departments.map((d) => departments.get(d) ?? 'другая точка').join(', ');
  return spec.inverse
    ? `Списывать готовое изделие, кроме: ${names}`
    : `Списывать готовое изделие на: ${names}`;
}

/** Food cost % of a portion (cost to the sale price), one decimal half up; null without both. */
export function foodCost(cost: string | null, price: string): string | null {
  if (cost === null || BigInt(price) <= 0n) return null;
  const tenths = (BigInt(cost) * 2000n + BigInt(price)) / (2n * BigInt(price));
  return `${tenths / 10n},${tenths % 10n} %`;
}

export type GroupOption = { id: string; label: string; depth: number };
/** The group tree, depth first by name, for the group filter (deleted groups only on request). */
export function groupOptions(groups: NomenclatureGroup[], deleted = false): GroupOption[] {
  const shown = groups.filter((g) => deleted || !g.deleted);
  const ids = new Set(shown.map((g) => g.id));
  const children = new Map<string | null, NomenclatureGroup[]>();
  for (const g of shown) {
    const parent = g.parent_id && ids.has(g.parent_id) ? g.parent_id : null;
    children.set(parent, [...(children.get(parent) ?? []), g]);
  }
  const out: GroupOption[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const g of [...(children.get(parent) ?? [])].sort((a, b) =>
      a.name.localeCompare(b.name, 'ru'),
    )) {
      out.push({ id: g.id, label: g.name, depth });
      if (depth < 20) walk(g.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}
/** The group and every group below it. */
export function groupScope(groups: NomenclatureGroup[], id: string): Set<string> {
  const scope = new Set([id]);
  for (let changed = true; changed;) {
    changed = false;
    for (const g of groups)
      if (g.parent_id && scope.has(g.parent_id) && !scope.has(g.id)) {
        scope.add(g.id);
        changed = true;
      }
  }
  return scope;
}
/** «Кухня / Соусы»: the path of a group. */
export function groupPath(groups: NomenclatureGroup[], id: string | null): string {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const names: string[] = [];
  for (
    let g = id ? byId.get(id) : undefined;
    g && names.length < 20;
    g = g.parent_id ? byId.get(g.parent_id) : undefined
  )
    names.unshift(g.name);
  return names.join(' / ');
}

export type ListFilter = {
  type: ItemType | 'ALL';
  query: string;
  group: string;
  deleted: boolean;
};
/** The rows of the list for a tab, a search (name, артикул or code), a group and deleted ones. */
export function filterItems(v: NomenclatureList, f: ListFilter): NomenclatureListItem[] {
  const q = f.query.trim().toLocaleLowerCase('ru-RU');
  const scope = f.group ? groupScope(v.groups, f.group) : null;
  return v.items
    .filter((i) => f.deleted || !i.deleted)
    .filter((i) => f.type === 'ALL' || i.type === f.type)
    .filter((i) => !scope || (i.group_id !== null && scope.has(i.group_id)))
    .filter(
      (i) =>
        !q ||
        i.name.toLocaleLowerCase('ru-RU').includes(q) ||
        i.num.toLocaleLowerCase('ru-RU').includes(q) ||
        i.code.toLocaleLowerCase('ru-RU').includes(q),
    )
    .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
}
/** Count of the items of each tab (deleted ones only on request). */
export function tabCounts(v: NomenclatureList, deleted: boolean): Record<string, number> {
  const out: Record<string, number> = { ALL: 0 };
  for (const t of TYPES) out[t] = 0;
  for (const i of v.items)
    if (deleted || !i.deleted) {
      out['ALL']!++;
      out[i.type] = (out[i.type] ?? 0) + 1;
    }
  return out;
}
/** Our cost and iiko's agree to the tiyn (a rounding of one tiyn is agreement). */
export function agreesWithIiko(i: { cost_minor: string | null; iiko_cost_minor: string | null }) {
  if (i.cost_minor === null || i.iiko_cost_minor === null) return null;
  const d = BigInt(i.cost_minor) - BigInt(i.iiko_cost_minor);
  return d >= -1n && d <= 1n;
}
const money = (minor: string | null) => {
  if (minor === null) return '';
  const n = BigInt(minor);
  const a = n < 0n ? -n : n;
  return `${n < 0n ? '-' : ''}${a / 100n},${(a % 100n).toString().padStart(2, '0')}`;
};
/** CSV rows of the list as shown (the sales report format: «;», quoted, UTF-8 BOM). */
export function nomenclatureCsv(v: NomenclatureList, rows: NomenclatureListItem[]): string[][] {
  return [
    [
      'Название',
      'Артикул',
      'Тип',
      'Ед. изм.',
      'Группа',
      'Цена продажи, ₸',
      'Себестоимость, ₸',
      'Себестоимость iiko, ₸',
      'Версий техкарты',
      'Удалён',
    ],
    ...rows.map((i) => [
      i.name,
      i.num,
      TYPE_LABELS[i.type],
      i.unit ?? '',
      groupPath(v.groups, i.group_id),
      money(i.sale_price_minor),
      money(i.cost_minor),
      money(i.iiko_cost_minor),
      String(i.versions),
      i.deleted ? 'да' : '',
    ]),
  ];
}
/** The cost of the lines of a version (whole tiyn) and whether every line has a price. */
export function versionCost(v: ChartVersion): { total_minor: string; complete: boolean } {
  let total = 0n,
    complete = true;
  for (const l of v.lines)
    if (l.cost_minor === null) complete = false;
    else total += BigInt(l.cost_minor);
  return { total_minor: total.toString(), complete };
}

// ------------------------------------------------------------- editing (owner 02.12.2026) ----
/**
 * Editing «Номенклатура и техкарты» as iiko edits it (packages/backoffice-core/src/
 * nomenclature-edit.ts): the card of an item and the versions of its tech card by date. Pure
 * helpers: drafts, the commands the server parses, the losses and the cost of a draft.
 */
export const CHART_TYPES: readonly ItemType[] = ['DISH', 'PREPARED', 'MODIFIER'];
const Q = 1_000_000_000n;
/** «1,25» or «1.25» as an exact decimal string (at most 9 places), or null. */
export function decimalInput(value: string): string | null {
  const v = value.trim().replace(',', '.');
  if (!/^(0|[1-9][0-9]{0,8})(\.[0-9]{1,9})?$/.test(v)) return null;
  const [w, f = ''] = v.split('.');
  const frac = f.replace(/0+$/, '');
  return frac ? `${w}.${frac}` : w!;
}
const toQ = (v: string) => {
  const [w, f = ''] = v.split('.');
  return BigInt(w!) * Q + BigInt(f.padEnd(9, '0'));
};
const fromQ = (n: bigint) => {
  const f = (n % Q).toString().padStart(9, '0').replace(/0+$/, '');
  return `${n / Q}${f ? '.' + f : ''}`;
};
const halfDiv = (a: bigint, b: bigint) => (2n * a + b) / (2n * b);
/** Loss in percent from `from` to `to` («Потери при холодной обработке»), two places, or ''. */
export function lossPercent(from: string, to: string): string {
  const a = toQ(from),
    b = toQ(to);
  if (a <= 0n || b > a) return '';
  const hundredths = halfDiv((a - b) * 10000n, a);
  return `${hundredths / 100n},${(hundredths % 100n).toString().padStart(2, '0')}`;
}
/** The amount after a loss of `percent` (as iiko fills нетто from брутто and the loss). */
export function afterLoss(from: string, percent: string): string | null {
  const p = decimalInput(percent);
  if (p === null || toQ(p) > 100n * Q) return null;
  return fromQ((toQ(from) * (100n * Q - toQ(p))) / (100n * Q));
}
/** Tenge as typed («2 500,50») in whole tiyn, or null. */
export function tengeInput(value: string): string | null {
  const v = value.replace(/\s/g, '').replace(',', '.');
  if (!/^(0|[1-9][0-9]{0,11})(\.[0-9]{1,2})?$/.test(v)) return null;
  const [w, f = ''] = v.split('.');
  return (BigInt(w!) * 100n + BigInt(f.padEnd(2, '0'))).toString();
}
export const tengeText = (minor: string) => {
  const n = BigInt(minor);
  return n % 100n === 0n
    ? String(n / 100n)
    : `${n / 100n},${(n % 100n).toString().padStart(2, '0')}`;
};

export type ContainerDraft = {
  id: string;
  name: string;
  num: string;
  count: string;
  full_weight: string;
  deleted: boolean;
};
export type ItemDraft = {
  type: ItemType;
  name: string;
  num: string;
  code: string;
  group_id: string;
  unit_id: string;
  category_id: string;
  accounting_category_id: string;
  tax_category_id: string;
  cooking_place_id: string;
  price: string;
  unit_weight: string;
  description: string;
  containers: ContainerDraft[];
};
/** The draft of a card (an item of the card view) or of a new item of `type`. */
export function itemDraft(card: NomenclatureCard | null, type: ItemType = 'GOODS'): ItemDraft {
  if (!card)
    return {
      type,
      name: '',
      num: '',
      code: '',
      group_id: '',
      unit_id: '',
      category_id: '',
      accounting_category_id: '',
      tax_category_id: '',
      cooking_place_id: '',
      price: '0',
      unit_weight: '0',
      description: '',
      containers: [],
    };
  const i = card.item;
  return {
    type: i.type,
    name: i.name,
    num: i.num,
    code: i.code,
    group_id: i.group_id ?? '',
    unit_id: i.unit_id ?? '',
    category_id: i.category_id ?? '',
    accounting_category_id: i.accounting_category_id ?? '',
    tax_category_id: i.tax_category_id ?? '',
    cooking_place_id: i.cooking_place_id ?? '',
    price: tengeText(i.sale_price_minor),
    unit_weight: i.unit_weight,
    description: i.description,
    containers: i.containers.map((x) => ({
      id: x.id,
      name: x.name,
      num: x.num ?? '',
      count: x.count,
      full_weight: x.full_weight,
      deleted: x.deleted,
    })),
  };
}
/** What is wrong with an item draft, in words, or null. */
export function itemDraftProblem(d: ItemDraft, creating: boolean): string | null {
  if (!d.name.trim()) return 'Укажите название.';
  if (!d.unit_id) return 'Выберите единицу измерения.';
  if (creating && !d.accounting_category_id) return 'Выберите бухгалтерскую категорию.';
  if (tengeInput(d.price) === null)
    return 'Цена продажи: число в тенге, например 2500 или 2500,50.';
  if (decimalInput(d.unit_weight) === null) return 'Вес единицы: число в кг, например 0,25.';
  for (const x of d.containers) {
    if (!x.name.trim()) return 'У фасовки нужно название.';
    const n = decimalInput(x.count);
    if (n === null || toQ(n) <= 0n) return `Фасовка «${x.name}»: количество больше нуля.`;
    if (decimalInput(x.full_weight) === null) return `Фасовка «${x.name}»: вес с тарой - число.`;
  }
  return null;
}
const orNull = (v: string) => v || null;
/** POST .../commands body of nomenclature_item_save (create with `expected` null). */
export function itemCommand(id: string, expected: string | null, d: ItemDraft) {
  return {
    type: 'nomenclature_item_save',
    id,
    expected_updated_at: expected,
    item: {
      type: d.type,
      name: d.name.trim(),
      num: d.num.trim(),
      code: d.code.trim(),
      group_id: orNull(d.group_id),
      unit_id: d.unit_id,
      category_id: orNull(d.category_id),
      accounting_category_id: orNull(d.accounting_category_id),
      tax_category_id: orNull(d.tax_category_id),
      cooking_place_id: orNull(d.cooking_place_id),
      sale_price_minor: tengeInput(d.price) ?? '0',
      unit_weight: decimalInput(d.unit_weight) ?? '0',
      description: d.description,
      containers: d.containers.map((x) => ({
        id: x.id,
        name: x.name.trim(),
        num: x.num.trim(),
        count: decimalInput(x.count) ?? '0',
        full_weight: decimalInput(x.full_weight) ?? '0',
        deleted: x.deleted,
      })),
    },
  };
}
export function itemStateCommand(id: string, expected: string, deleted: boolean, renumber = false) {
  return {
    type: 'nomenclature_item_state',
    id,
    expected_updated_at: expected,
    deleted,
    ...(renumber ? { renumber: true } : {}),
  };
}

export type LineDraft = {
  item_id: string;
  amount_in: string;
  amount_middle: string;
  amount_out: string;
};
export type ChartDraft = {
  mode: 'create' | 'edit';
  chart_id: string;
  date_from: string;
  assembled_amount: string;
  writeoff_strategy: 'ASSEMBLE' | 'DIRECT';
  output_comment: string;
  technology: string;
  description: string;
  appearance: string;
  organoleptic: string;
  lines: LineDraft[];
};
/**
 * A new version from `date` filled from `base` (iiko «+ Создать новую» starts from the card in
 * force), or the edit of `base` itself.
 */
export function chartDraft(
  base: ChartVersion | undefined,
  mode: 'create' | 'edit',
  chartId: string,
  date: string,
): ChartDraft {
  return {
    mode,
    chart_id: mode === 'edit' && base ? base.id : chartId,
    date_from: mode === 'edit' && base ? base.date_from : date,
    assembled_amount: base?.assembled_amount ?? '1',
    writeoff_strategy: base?.writeoff_strategy ?? 'ASSEMBLE',
    output_comment: base?.output_comment ?? '',
    technology: base?.technology ?? '',
    description: base?.description ?? '',
    appearance: base?.appearance ?? '',
    organoleptic: base?.organoleptic ?? '',
    lines: (base?.lines ?? []).map((l) => ({
      item_id: l.item_id,
      amount_in: l.amount_in,
      amount_middle: l.amount_middle,
      amount_out: l.amount_out,
    })),
  };
}
/** What is wrong with a chart draft, in words, or null. */
export function chartDraftProblem(d: ChartDraft): string | null {
  if (!day(d.date_from)) return 'Укажите дату начала действия.';
  const y = decimalInput(d.assembled_amount);
  if (y === null || toQ(y) <= 0n) return 'Норма закладки должна быть больше нуля.';
  if (!d.lines.length) return 'Технологическая карта не заполнена: добавьте ингредиент.';
  for (const [n, l] of d.lines.entries()) {
    if (!l.item_id) return `Строка ${n + 1}: выберите ингредиент.`;
    for (const v of [l.amount_in, l.amount_middle, l.amount_out])
      if (decimalInput(v) === null) return `Строка ${n + 1}: брутто, нетто и выход - числа.`;
  }
  if (!d.lines.some((l) => toQ(decimalInput(l.amount_in) ?? '0') > 0n))
    return 'Нужен хотя бы один ингредиент с брутто больше нуля.';
  return null;
}
export function chartCommand(itemId: string, expected: string, d: ChartDraft, overwrite = false) {
  return {
    type: 'assembly_chart_save',
    item_id: itemId,
    expected_updated_at: expected,
    mode: d.mode,
    chart_id: d.chart_id,
    date_from: d.date_from,
    ...(overwrite ? { overwrite: true } : {}),
    chart: {
      assembled_amount: decimalInput(d.assembled_amount) ?? '0',
      writeoff_strategy: d.writeoff_strategy,
      output_comment: d.output_comment,
      technology: d.technology,
      description: d.description,
      appearance: d.appearance,
      organoleptic: d.organoleptic,
      lines: d.lines.map((l) => ({
        item_id: l.item_id,
        amount_in: decimalInput(l.amount_in) ?? '0',
        amount_middle: decimalInput(l.amount_middle) ?? '0',
        amount_out: decimalInput(l.amount_out) ?? '0',
      })),
    },
  };
}
export const chartDeleteCommand = (itemId: string, expected: string, chartId: string) => ({
  type: 'assembly_chart_delete',
  item_id: itemId,
  expected_updated_at: expected,
  chart_id: chartId,
});
/**
 * The cost of a draft as iiko previews it while the card is edited: Σ брутто × the cost of each
 * line item on the day (whole tiyn, half up per line as the card shows it), the cost of one unit
 * of the yield, and whether every line has a price.
 */
export function draftCost(
  d: ChartDraft,
  unitCost: (id: string) => string | null,
): { total_minor: string; unit_minor: string | null; complete: boolean } {
  let total = 0n,
    complete = true;
  for (const l of d.lines) {
    const amount = decimalInput(l.amount_in);
    const cost = l.item_id ? unitCost(l.item_id) : null;
    if (amount === null || cost === null) {
      complete = false;
      continue;
    }
    total += halfDiv(BigInt(cost) * toQ(amount), Q);
  }
  const y = decimalInput(d.assembled_amount);
  const unit = y && toQ(y) > 0n ? halfDiv(total * Q, toQ(y)).toString() : null;
  return { total_minor: total.toString(), unit_minor: unit, complete };
}
/** iiko's rights: today and later with charts.write, the past or a version in force with charts.write_past. */
export function versionEditable(
  v: { date_from: string },
  today: string,
  canWrite: boolean,
  canPast: boolean,
): boolean {
  return canPast || (canWrite && v.date_from >= today);
}

export type PrintSheetModel = {
  title: string;
  facts: [string, string][];
  head: string[];
  rows: string[][];
  footer: string[];
  sections: [string, string][];
  signatures: string;
};

/** Printable technological card (TTK) for kitchen and accounting, matching iiko's card facts. */
export function chartPrintModel(
  card: NomenclatureCard,
  version: ChartVersion,
  context: {
    group?: string;
    cookingPlace?: string;
    departments?: Map<string, string>;
  } = {},
): PrintSheetModel {
  const total = versionCost(version);
  const unit = card.item.unit;
  const facts: [string, string][] = [
    ['Артикул', card.item.num || '-'],
    ['Тип', TYPE_LABELS[card.item.type]],
    ...(context.group ? ([['Группа', context.group]] as [string, string][]) : []),
    ...(context.cookingPlace
      ? ([['Место приготовления', context.cookingPlace]] as [string, string][])
      : []),
    ['Действует', periodText(version)],
    ['Выход', quantityText(version.assembled_amount, unit)],
    ['Списание', writeoffText(version, context.departments ?? new Map())],
    [
      'Себестоимость выхода',
      `${money(total.total_minor)} ₸${total.complete ? '' : ' (не все цены)'}`,
    ],
    [
      `Себестоимость на ${dmy(card.date)}`,
      card.item.cost_minor === null
        ? '-'
        : `${money(card.item.cost_minor)} ₸${unit ? ` за 1 ${unit}` : ''}`,
    ],
  ];
  if (card.item.type === 'DISH' && BigInt(card.item.sale_price_minor) > 0n) {
    facts.push(['Цена продажи', `${money(card.item.sale_price_minor)} ₸`]);
    facts.push(['Фудкост', foodCost(card.item.cost_minor, card.item.sale_price_minor) ?? '-']);
  }
  const rows = version.lines.map((l, idx) => [
    String(idx + 1),
    l.name ?? 'удалённая позиция',
    l.unit ?? '-',
    quantityText(l.amount_in),
    quantityText(l.amount_middle),
    quantityText(l.amount_out),
    l.unit_cost_minor === null ? '-' : money(l.unit_cost_minor),
    l.cost_minor === null ? '-' : money(l.cost_minor),
  ]);
  const sections = (
    [
      ['Технология приготовления', version.technology],
      ['Описание', version.description],
      ['Внешний вид', version.appearance],
      ['Органолептика', version.organoleptic],
      ['Комментарий к выходу', version.output_comment],
    ] as [string, string][]
  ).filter(([, text]) => text.trim().length > 0);
  return {
    title: `Технологическая карта - ${card.item.name}`,
    facts,
    head: ['№', 'Ингредиент', 'Ед.', 'Брутто', 'Нетто', 'Выход', 'Цена за ед., ₸', 'Сумма, ₸'],
    rows,
    footer: ['', 'Итого', '', '', '', '', '', `${money(total.total_minor)} ₸`],
    sections,
    signatures: 'Составил: ____________________   Утвердил: ____________________',
  };
}

/** A4 print sheet for the filtered «Номенклатура и техкарты» list on a chosen date. */
export function nomenclatureListPrintModel(
  list: NomenclatureList,
  items: readonly NomenclatureListItem[],
  filter: ListFilter,
): PrintSheetModel {
  const typeLabel = TYPE_TABS.find(([k]) => k === filter.type)?.[1] ?? 'Все';
  const groupLabel = filter.group ? groupPath(list.groups, filter.group) : 'Все группы';
  const facts: [string, string][] = [
    ['Себестоимость на дату', dmy(list.date)],
    ['Тип', typeLabel],
    ['Группа', groupLabel],
    ['Позиций в ведомости', String(items.length)],
  ];
  if (filter.query.trim()) facts.push(['Поиск', filter.query.trim()]);
  const rows = items.map((i, idx) => [
    String(idx + 1),
    i.num || '-',
    i.name,
    TYPE_LABELS[i.type],
    i.unit || '-',
    groupPath(list.groups, i.group_id),
    i.type === 'DISH' || BigInt(i.sale_price_minor) > 0n ? `${money(i.sale_price_minor)} ₸` : '-',
    i.cost_minor === null ? '-' : `${money(i.cost_minor)} ₸`,
    i.type === 'DISH' ? (foodCost(i.cost_minor, i.sale_price_minor) ?? '-') : '-',
  ]);
  return {
    title: `Номенклатура и себестоимость на ${dmy(list.date)}`,
    facts,
    head: [
      '№',
      'Артикул',
      'Название',
      'Тип',
      'Ед.',
      'Группа',
      'Цена продажи',
      'Себестоимость',
      'Фудкост',
    ],
    rows,
    footer: [],
    sections: [],
    signatures: 'Управляющий: ____________________   Бухгалтер: ____________________',
  };
}
