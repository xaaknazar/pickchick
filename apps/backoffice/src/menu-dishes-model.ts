/**
 * «Единое меню» of the cabinet (owner 02.12.2026: the menu as in iiko): pure helpers over
 * GET .../ops/nomenclature?menu=dishes (packages/backoffice-core/src/menu-dishes.ts). Shown inside
 * «Номенклатура» while GET branches/:id reports capabilities.menu_dishes; edited with
 * capabilities.menu_dishes_edit and nomenclature.write. Money is whole tiyn (numbers).
 */
type Data = Record<string, unknown>;
const isObject = (v: unknown): v is Data =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const money = (v: unknown) => v === null || (typeof v === 'number' && Number.isSafeInteger(v));
function invalid(): never {
  throw new Error('INVALID_RESPONSE');
}

export const MENU_CHANNELS = ['hall', 'glovo', 'yandex_eda', 'wolt'] as const;
export type MenuChannel = (typeof MENU_CHANNELS)[number];
export const CHANNEL_LABELS: Record<MenuChannel, string> = {
  hall: 'Зал, приложение, киоск',
  glovo: 'Glovo',
  yandex_eda: 'Яндекс Еда',
  wolt: 'Wolt',
};
/** Short column titles of the table. */
export const CHANNEL_SHORT: Record<MenuChannel, string> = {
  hall: 'Зал',
  glovo: 'Glovo',
  yandex_eda: 'Яндекс',
  wolt: 'Wolt',
};

export type MenuDish = {
  item_id: string;
  name: string | null;
  num: string | null;
  type: string | null;
  price_minor: number | null;
};
export type MenuLink = MenuDish & {
  source: 'import' | 'manager';
  updated_at: string;
  price_same: boolean | null;
};
export type MenuCell = {
  sold: boolean;
  menu_price_minor: number | null;
  link: MenuLink | null;
  suggestion: MenuDish | null;
};
export type MenuDishRow = {
  catalog_key: string;
  kind: 'product' | 'combo' | 'set' | 'option';
  product_id: string;
  name_ru: string;
  product_name_ru: string;
  group_name_ru: string | null;
  listed: boolean;
  cells: Record<MenuChannel, MenuCell>;
};
export type Coverage = { sold: number; linked: number; to_check: number; suggested: number };
export type MenuDishes = {
  branch: string;
  catalog: { version: number; published_at: string } | null;
  rows: MenuDishRow[];
  coverage: Record<MenuChannel, Coverage>;
  price_differences: number;
  orphans: { catalog_key: string; channel: MenuChannel; link: MenuDish }[];
  dishes: MenuDish[];
};

const isChannel = (v: unknown): v is MenuChannel => MENU_CHANNELS.some((c) => c === v);
function checkDish(v: unknown): asserts v is MenuDish {
  if (
    !isObject(v) ||
    typeof v.item_id !== 'string' ||
    !(v.name === null || typeof v.name === 'string') ||
    !(v.num === null || typeof v.num === 'string') ||
    !(v.type === null || typeof v.type === 'string') ||
    !money(v.price_minor)
  )
    invalid();
}
function checkCell(v: unknown): asserts v is MenuCell {
  if (!isObject(v) || typeof v.sold !== 'boolean' || !money(v.menu_price_minor)) invalid();
  if (v.link !== null) {
    checkDish(v.link);
    const l = v.link as Data;
    if (
      (l.source !== 'import' && l.source !== 'manager') ||
      typeof l.updated_at !== 'string' ||
      !(l.price_same === null || typeof l.price_same === 'boolean')
    )
      invalid();
  }
  if (v.suggestion !== null) checkDish(v.suggestion);
}

/** GET .../ops/nomenclature?menu=dishes, checked. */
export function menuDishes(value: unknown, branch: string): MenuDishes {
  if (!isObject(value) || value.schema_version !== 1 || value.branch_id !== branch) invalid();
  if (!Array.isArray(value.rows) || !Array.isArray(value.dishes) || !Array.isArray(value.orphans))
    invalid();
  for (const r of value.rows) {
    if (
      !isObject(r) ||
      typeof r.catalog_key !== 'string' ||
      !['product', 'combo', 'set', 'option'].includes(r.kind as string) ||
      typeof r.name_ru !== 'string' ||
      typeof r.product_name_ru !== 'string' ||
      typeof r.product_id !== 'string' ||
      !(r.group_name_ru === null || typeof r.group_name_ru === 'string') ||
      typeof r.listed !== 'boolean' ||
      !isObject(r.cells)
    )
      invalid();
    for (const c of MENU_CHANNELS) checkCell((r.cells as Data)[c]);
  }
  for (const d of value.dishes) checkDish(d);
  for (const o of value.orphans) {
    if (!isObject(o) || typeof o.catalog_key !== 'string' || !isChannel(o.channel)) invalid();
    checkDish(o.link);
  }
  if (!isObject(value.coverage) || typeof value.price_differences !== 'number') invalid();
  const catalog = value.catalog;
  if (!(
    catalog === null ||
    (isObject(catalog) &&
      typeof catalog.version === 'number' &&
      typeof catalog.published_at === 'string')
  ))
    invalid();
  return {
    branch,
    catalog: catalog as MenuDishes['catalog'],
    rows: value.rows as MenuDishRow[],
    coverage: value.coverage as MenuDishes['coverage'],
    price_differences: value.price_differences,
    orphans: value.orphans as MenuDishes['orphans'],
    dishes: value.dishes as MenuDish[],
  };
}

export const menuDishesAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(isObject(data?.capabilities) && (data.capabilities as Data)['menu_dishes'] === true);
export const menuDishesEditable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(isObject(data?.capabilities) && (data.capabilities as Data)['menu_dishes_edit'] === true);

export type MenuFilter = 'all' | 'unlinked' | 'check' | 'prices';
export const MENU_FILTERS: readonly (readonly [MenuFilter, string])[] = [
  ['all', 'Все'],
  ['unlinked', 'Без привязки'],
  ['check', 'Проверить'],
  ['prices', 'Цены расходятся'],
];
const sold = (c: MenuCell) => c.sold || c.link !== null;
/** Whether a row answers the filter and the search (name, group, артикул of a linked dish). */
export function rowShown(r: MenuDishRow, filter: MenuFilter, query: string) {
  const cells = MENU_CHANNELS.map((c) => r.cells[c]);
  const q = query.trim().toLowerCase();
  if (
    q &&
    ![r.name_ru, r.product_name_ru, r.group_name_ru ?? '']
      .concat(cells.flatMap((c) => [c.link?.name ?? '', c.link?.num ?? '']))
      .some((t) => t.toLowerCase().includes(q))
  )
    return false;
  if (filter === 'unlinked') return cells.some((c) => c.sold && !c.link);
  if (filter === 'check') return cells.some((c) => c.link?.source === 'import' || c.suggestion);
  if (filter === 'prices') return cells.some((c) => c.link?.price_same === false);
  return sold(r.cells.hall) || cells.some(sold);
}
/** Every imported link and suggestion of the shown rows, for one confirmation. */
export function confirmable(rows: readonly MenuDishRow[]) {
  const out: { catalog_key: string; channel: MenuChannel; item_id: string }[] = [];
  for (const r of rows)
    for (const channel of MENU_CHANNELS) {
      const c = r.cells[channel];
      if (c.link?.source === 'import')
        out.push({ catalog_key: r.catalog_key, channel, item_id: c.link.item_id });
      else if (!c.link && c.suggestion)
        out.push({ catalog_key: r.catalog_key, channel, item_id: c.suggestion.item_id });
    }
  return out.slice(0, 400);
}
export const confirmCommand = (links: ReturnType<typeof confirmable>) => ({
  type: 'menu_dish_links_confirm',
  links,
});
export const linkCommand = (
  key: string,
  channel: MenuChannel,
  item: string | null,
  expected: string | null,
) => ({
  type: 'menu_dish_link_save',
  catalog_key: key,
  channel,
  item_id: item,
  expected_item_id: expected,
});
/** «Название · артикул» as the picker lists a dish. */
export const dishLabel = (d: MenuDish) =>
  `${d.name ?? 'Удалённая позиция'}${d.num ? ' · ' + d.num : ''}`;
/** The dishes the picker offers: a product takes a dish; an option a modifier or a dish. */
export const pickable = (dishes: readonly MenuDish[], option: boolean) =>
  dishes.filter((d) => (option ? d.type === 'MODIFIER' || d.type === 'DISH' : d.type === 'DISH'));
/** The dish a picker text names (the exact label), or null. */
export const dishByLabel = (dishes: readonly MenuDish[], text: string) =>
  dishes.find((d) => dishLabel(d) === text.trim()) ?? null;
