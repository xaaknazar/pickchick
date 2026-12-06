/**
 * «Цены Wolt из iiko» of «Меню и цены» → «Внешнее меню» (owner 06.12.2026): pure helpers over
 * GET .../ops/nomenclature?menu=wolt_prices (packages/backoffice-core/src/wolt-prices.ts). The
 * server proposes, for every product of the head draft, the Wolt wrapper «В …» of iiko and its
 * price; the owner confirms or picks in the dialog; the cabinet puts only the chosen Wolt prices
 * into the draft and saves it by the editor's own draft save (records.write, revision check).
 * Publishing stays the owner's «Опубликовать…». Money is whole tiyn (numbers).
 */
import { copy, type Product } from './domain.js';

type Data = Record<string, unknown>;
const isObject = (v: unknown): v is Data =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isMoney = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
function invalid(): never {
  throw new Error('INVALID_RESPONSE');
}

export type WoltMethod = 'link' | 'chart' | 'contents' | 'contents_name' | 'name';
export type WoltDish = { item_id: string; name: string; num: string; price_minor: number };
export type WoltPriceRow = {
  product_id: string;
  name_ru: string;
  listed: boolean;
  current_minor: number | null;
  status: 'ready' | 'ambiguous' | 'unmatched';
  reason: string | null;
  method: WoltMethod | null;
  hall: { item_id: string; name: string; num: string; source: 'link' | 'name' } | null;
  wrapper: WoltDish | null;
  candidates: WoltDish[];
  proposed_minor: number | null;
  change: 'new' | 'same' | 'change' | null;
};
export type WoltWrapper = WoltDish & { product_ids: string[] };
export type WoltPrices = {
  branch: string;
  draft_revision: number | null;
  rows: WoltPriceRow[];
  wrappers: WoltWrapper[];
  summary: {
    products: number;
    ready: number;
    to_write: number;
    same: number;
    ambiguous: number;
    unmatched: number;
    wrappers: number;
    wrappers_unused: number;
  };
};

/** How the wrapper was found, as the owner reads it. */
export const WOLT_METHOD_LABELS: Record<WoltMethod, string> = {
  link: 'привязка в «Меню и блюда»',
  chart: 'по техкарте: в ней блюдо зала',
  contents: 'по составу техкарты',
  contents_name: 'по составу и названию',
  name: 'по названию',
};
/** Why there is no proposal. */
export const WOLT_REASON_LABELS: Record<string, string> = {
  NO_HALL_DISH: 'Позиция не привязана к блюду зала, и по названию блюдо не найдено',
  NO_WRAPPER: 'Блюдо Wolt «В …» для этой позиции не найдено',
  SEVERAL_WRAPPERS: 'Подходят несколько блюд Wolt: выберите одно',
  SHARED_WRAPPER: 'Это же блюдо Wolt подходит другой позиции: проверьте',
  NO_PRICE: 'У блюда Wolt в номенклатуре нет цены продажи',
  LINKED_DISH_MISSING: 'Привязанное блюдо Wolt удалено из номенклатуры',
};

function checkDish(v: unknown): asserts v is WoltDish {
  if (
    !isObject(v) ||
    typeof v.item_id !== 'string' ||
    typeof v.name !== 'string' ||
    typeof v.num !== 'string' ||
    !isMoney(v.price_minor)
  )
    invalid();
}

/** GET .../ops/nomenclature?menu=wolt_prices, checked. */
export function woltPrices(value: unknown, branch: string): WoltPrices {
  if (!isObject(value) || value.schema_version !== 1 || value.branch_id !== branch) invalid();
  if (!Array.isArray(value.rows) || !Array.isArray(value.wrappers) || !isObject(value.summary))
    invalid();
  const draft = value.draft;
  if (!(draft === null || (isObject(draft) && Number.isSafeInteger(draft.revision)))) invalid();
  for (const r of value.rows) {
    if (
      !isObject(r) ||
      typeof r.product_id !== 'string' ||
      typeof r.name_ru !== 'string' ||
      typeof r.listed !== 'boolean' ||
      !(r.current_minor === null || isMoney(r.current_minor)) ||
      !['ready', 'ambiguous', 'unmatched'].includes(r.status as string) ||
      !(r.reason === null || typeof r.reason === 'string') ||
      !(r.method === null || Object.hasOwn(WOLT_METHOD_LABELS, r.method as string)) ||
      !(r.proposed_minor === null || isMoney(r.proposed_minor)) ||
      !(r.change === null || ['new', 'same', 'change'].includes(r.change as string)) ||
      !Array.isArray(r.candidates)
    )
      invalid();
    if (r.wrapper !== null) checkDish(r.wrapper);
    for (const c of r.candidates) checkDish(c);
    if (r.status === 'ready' && (r.wrapper === null || r.proposed_minor === null)) invalid();
    if (r.hall !== null) {
      const h = r.hall;
      if (
        !isObject(h) ||
        typeof h.item_id !== 'string' ||
        typeof h.name !== 'string' ||
        typeof h.num !== 'string' ||
        (h.source !== 'link' && h.source !== 'name')
      )
        invalid();
    }
  }
  for (const w of value.wrappers) {
    checkDish(w);
    if (!Array.isArray((w as Data).product_ids)) invalid();
  }
  return {
    branch,
    draft_revision: draft === null ? null : (draft as { revision: number }).revision,
    rows: value.rows as WoltPriceRow[],
    wrappers: value.wrappers as WoltWrapper[],
    summary: value.summary as WoltPrices['summary'],
  };
}

export const woltPricesAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(isObject(data?.capabilities) && (data.capabilities as Data)['menu_wolt_prices'] === true);

/** The wrapper each product takes by default: the proposal, when it changes the price. */
export function woltDefaultChoices(view: WoltPrices): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of view.rows)
    if (r.status === 'ready' && r.change !== 'same' && r.wrapper)
      out.set(r.product_id, r.wrapper.item_id);
  return out;
}

/** The wrappers a row offers: its proposal or candidates first, then every other Wolt dish. */
export function woltOptions(view: WoltPrices, row: WoltPriceRow): WoltDish[] {
  const first = row.wrapper ? [row.wrapper, ...row.candidates] : row.candidates;
  const seen = new Set<string>();
  const out: WoltDish[] = [];
  for (const d of [...first, ...view.wrappers])
    if (!seen.has(d.item_id) && d.price_minor > 0) {
      seen.add(d.item_id);
      out.push({ item_id: d.item_id, name: d.name, num: d.num, price_minor: d.price_minor });
    }
  return out;
}

/**
 * The products of the draft with the Wolt price of their chosen wrapper. Only the Wolt price
 * changes; a product whose price is already that one is left out. Unknown products or wrappers,
 * and wrappers without a price, refuse the whole set.
 */
export function woltPriceProducts(
  products: readonly Product[],
  view: WoltPrices,
  choices: ReadonlyMap<string, string>,
): Product[] {
  const dishes = new Map<string, WoltDish>();
  for (const r of view.rows)
    for (const d of [r.wrapper, ...r.candidates]) if (d) dishes.set(d.item_id, d);
  for (const w of view.wrappers) dishes.set(w.item_id, w);
  const changed: Product[] = [];
  for (const [id, item] of choices) {
    if (!item) continue;
    const product = products.find((p) => p.id === id);
    const dish = dishes.get(item);
    if (!product)
      throw new Error(`Позиции ${id} уже нет в черновике меню. Обновите сопоставление.`);
    if (!dish || dish.price_minor <= 0)
      throw new Error(`У блюда Wolt для позиции «${product.name.ru}» нет цены продажи.`);
    const price = String(dish.price_minor);
    if (product.channel_prices_minor?.wolt === price) continue;
    const next = copy(product);
    next.channel_prices_minor = { ...next.channel_prices_minor, wolt: price };
    changed.push(next);
  }
  return changed;
}

/**
 * Why the prices cannot go into the draft now, or null: unsaved or unconfirmed changes of the
 * draft, or a draft that changed since the comparison (its revision).
 */
export function woltApplyBlocker(
  model: { busy: boolean; dirty: boolean; pending: unknown; revision: number | null },
  view: WoltPrices,
): string | null {
  if (model.busy || model.pending)
    return 'Черновик меню сейчас сохраняется. Дождитесь окончания и повторите.';
  if (model.dirty)
    return 'В черновике меню есть несохранённые изменения. Сохраните или отмените их, потом переносите цены Wolt.';
  if (view.draft_revision === null || model.revision !== view.draft_revision)
    return 'Черновик меню изменился после сопоставления. Обновите сопоставление и проверьте цены ещё раз.';
  return null;
}
