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
    containers: {
      id: string;
      name: string;
      count: string;
      full_weight: string;
      deleted: boolean;
    }[];
    modifiers: ModifierRule[];
    modifier_names: Record<string, string | null>;
  };
  versions: ChartVersion[];
  used_in: { id: string; name: string; type: ItemType; deleted: boolean }[];
};

/** The nomenclature answers on this server (BACKOFFICE_CALCULATOR_ENABLED with cloud 084). */
export const nomenclatureAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Data)['nomenclature'] === true,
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
  if (!spec || spec.departments.length === 0)
    return spec?.inverse ? 'Списывать ингредиенты на всех точках' : 'Списывать готовое изделие';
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
