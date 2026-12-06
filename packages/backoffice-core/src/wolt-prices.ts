import { z } from 'zod';
import type { DatabaseClient } from '@pickchick/database';
import { BackofficeError as ErrorCode, parse } from './model.js';
import { WRAPPER_PREFIX, dishName, menuDishesReady } from './menu-dishes.js';
import { almatyDay } from './nomenclature-edit.js';

/**
 * «Цены Wolt из iiko» (owner 06.12.2026, docs/operations/backoffice-wolt.md). In the owner's iiko
 * every Wolt order is typed with a wrapper dish «В …» (57 of them): its card holds the hall dish
 * (or, for drinks, sauces and extras, the same goods and semi-finished items as the hall dish) and
 * the packaging, and its price of sale is the Wolt price. The nomenclature import (cloud 084) keeps
 * every wrapper with that price (`sale_price_minor` = defaultSalePrice) and its card versions.
 *
 * GET .../ops/nomenclature?menu=wolt_prices (read only, the right of the nomenclature view,
 * finance.read): for every product of the head draft of the catalog, the Wolt wrapper it matches,
 * the price it proposes and the Wolt price the draft has now. Nothing is written here: the cabinet
 * puts the prices the owner confirmed into the draft of «Меню и цены» → «Внешнее меню» and saves it
 * through the editor's own draft save (catalog-admin, records.write, revision check). The menu is
 * published only by the owner, as before.
 *
 * Matching, conservative (one candidate or nothing; several go to the owner):
 * 1. the Wolt link of the product (bo_menu_dish_links, channel wolt, cloud 086), the owner's word;
 * 2. the hall dish: the hall link of the product, or the one plain dish with the product's name;
 * 3. «по техкарте»: the one wrapper whose card in force holds the hall dish;
 * 4. «по составу»: the wrappers whose card in force holds every item of the hall dish's card (a
 *    semi-finished item of that card may stand for its own card, one level); several are narrowed
 *    by the name (Fuse Tea flavours share one goods);
 * 5. «по названию»: the one wrapper whose name without «В» is the hall dish's or the product's.
 * A wrapper without a price, or proposed for two products, is left to the owner.
 */
type Db = Pick<DatabaseClient, 'query'>;

export const WOLT_PRICES_SCHEMA = 1;
export type WoltItem = {
  id: string;
  type: string;
  name: string;
  num: string;
  sale_price_minor: string;
  /** Item ids of the card version in force (empty: no card). */
  card: string[];
};
export type WoltProduct = {
  id: string;
  name_ru: string;
  available: boolean;
  /** The Wolt price of the draft now (tiyn), null: not sold on Wolt. */
  wolt_minor: number | null;
};
export type WoltMethod = 'link' | 'chart' | 'contents' | 'contents_name' | 'name';
export type WoltReason =
  | 'NO_HALL_DISH'
  | 'NO_WRAPPER'
  | 'SEVERAL_WRAPPERS'
  | 'SHARED_WRAPPER'
  | 'NO_PRICE'
  | 'LINKED_DISH_MISSING';
export type WoltDish = { item_id: string; name: string; num: string; price_minor: number };
export type WoltRow = {
  product_id: string;
  name_ru: string;
  listed: boolean;
  current_minor: number | null;
  status: 'ready' | 'ambiguous' | 'unmatched';
  reason: WoltReason | null;
  method: WoltMethod | null;
  hall: (Omit<WoltDish, 'price_minor'> & { source: 'link' | 'name' }) | null;
  wrapper: WoltDish | null;
  /** Several wrappers fit (status ambiguous): the owner picks one of them. */
  candidates: WoltDish[];
  proposed_minor: number | null;
  change: 'new' | 'same' | 'change' | null;
};

const isWolt = (item: WoltItem) =>
  item.type === 'DISH' && new RegExp(`^${WRAPPER_PREFIX.wolt}\\s`).test(item.name.trim());
const isWrapper = (item: WoltItem) => /^(Д|Я|В)\s/.test(item.name.trim());
const withoutPrefix = (name: string) => name.trim().replace(/^(Д|Я|В)\s+/, '');
const view = (d: WoltItem): WoltDish => ({
  item_id: d.id,
  name: d.name.trim(),
  num: d.num,
  price_minor: Number(d.sale_price_minor),
});
const holdsAll = (card: readonly string[], need: ReadonlySet<string>) =>
  need.size > 0 && [...need].every((id) => card.includes(id));

/** Every product of the draft with the Wolt wrapper it matches (module comment). Pure. */
export function planWoltPrices(
  products: readonly WoltProduct[],
  items: ReadonlyMap<string, WoltItem>,
  links: { hall: ReadonlyMap<string, string>; wolt: ReadonlyMap<string, string> },
) {
  const live = [...items.values()];
  const wrappers = live.filter(isWolt);
  const plain = live.filter((d) => d.type === 'DISH' && !isWrapper(d));
  const byName = (list: WoltItem[], names: string[]) => {
    const want = new Set(names.map(dishName).filter(Boolean));
    return list.filter((w) => want.has(dishName(withoutPrefix(w.name))));
  };
  const rows: WoltRow[] = products.map((p) => {
    const row: WoltRow = {
      product_id: p.id,
      name_ru: p.name_ru,
      listed: p.available,
      current_minor: p.wolt_minor,
      status: 'unmatched',
      reason: null,
      method: null,
      hall: null,
      wrapper: null,
      candidates: [],
      proposed_minor: null,
      change: null,
    };
    const pick = (w: WoltItem, method: WoltMethod) => {
      row.wrapper = view(w);
      row.method = method;
      row.status = 'ready';
      return row;
    };
    const several = (list: WoltItem[]) => {
      row.status = 'ambiguous';
      row.reason = 'SEVERAL_WRAPPERS';
      row.candidates = list.map(view);
      return row;
    };
    // 2. The hall dish (only a live plain dish counts).
    const hallLink = links.hall.get(p.id);
    const linked = hallLink ? items.get(hallLink) : undefined;
    let hall: WoltItem | null = null;
    if (linked && linked.type === 'DISH' && !isWrapper(linked)) {
      hall = linked;
      row.hall = { item_id: hall.id, name: hall.name.trim(), num: hall.num, source: 'link' };
    } else if (!hallLink) {
      const same = plain.filter((d) => dishName(d.name) === dishName(p.name_ru));
      if (same.length === 1) {
        hall = same[0]!;
        row.hall = { item_id: hall.id, name: hall.name.trim(), num: hall.num, source: 'name' };
      }
    }
    // 1. The owner's Wolt link.
    const woltLink = links.wolt.get(p.id);
    if (woltLink) {
      const dish = items.get(woltLink);
      if (dish && dish.type === 'DISH') return pick(dish, 'link');
      row.reason = 'LINKED_DISH_MISSING';
      return row;
    }
    const names = [p.name_ru, ...(hall ? [hall.name] : [])];
    if (hall) {
      // 3. «по техкарте».
      const holding = wrappers.filter((w) => w.card.includes(hall.id));
      if (holding.length === 1) return pick(holding[0]!, 'chart');
      if (holding.length > 1) {
        const named = byName(holding, names);
        return named.length === 1 ? pick(named[0]!, 'chart') : several(holding);
      }
      // 4. «по составу»: the hall card, then its semi-finished items opened one level.
      const own = new Set(hall.card);
      const opened = new Set(
        hall.card.flatMap((id) => {
          const item = items.get(id);
          return item && item.type === 'PREPARED' && item.card.length ? item.card : [id];
        }),
      );
      for (const need of [own, opened]) {
        const fit = wrappers.filter((w) => holdsAll(w.card, need));
        if (fit.length === 1) return pick(fit[0]!, 'contents');
        if (fit.length > 1) {
          const named = byName(fit, names);
          return named.length === 1 ? pick(named[0]!, 'contents_name') : several(fit);
        }
      }
    }
    // 5. «по названию».
    const named = byName(wrappers, names);
    if (named.length === 1) return pick(named[0]!, 'name');
    if (named.length > 1) return several(named);
    row.reason = hall ? 'NO_WRAPPER' : 'NO_HALL_DISH';
    return row;
  });
  // One wrapper for two products is a mistake somewhere: the owner decides.
  const uses = new Map<string, number>();
  for (const r of rows)
    if (r.wrapper) uses.set(r.wrapper.item_id, (uses.get(r.wrapper.item_id) ?? 0) + 1);
  for (const r of rows) {
    if (r.wrapper && (uses.get(r.wrapper.item_id) ?? 0) > 1) {
      r.status = 'ambiguous';
      r.reason = 'SHARED_WRAPPER';
      r.candidates = [r.wrapper];
    } else if (r.wrapper && r.wrapper.price_minor <= 0) {
      r.status = 'unmatched';
      r.reason = 'NO_PRICE';
    }
    if (r.status === 'ready' && r.wrapper) {
      r.proposed_minor = r.wrapper.price_minor;
      r.change =
        r.current_minor === null ? 'new' : r.current_minor === r.proposed_minor ? 'same' : 'change';
    }
  }
  const proposed = new Map<string, string[]>();
  for (const r of rows)
    if (r.wrapper)
      proposed.set(r.wrapper.item_id, [...(proposed.get(r.wrapper.item_id) ?? []), r.product_id]);
  const count = (f: (r: WoltRow) => boolean) => rows.filter(f).length;
  return {
    rows,
    // Every live Wolt wrapper, for the owner's own pick, with the products it was proposed for.
    wrappers: wrappers
      .map((w) => ({ ...view(w), product_ids: proposed.get(w.id) ?? [] }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ru') || a.num.localeCompare(b.num)),
    summary: {
      products: rows.length,
      ready: count((r) => r.status === 'ready'),
      to_write: count((r) => r.status === 'ready' && r.change !== 'same'),
      same: count((r) => r.change === 'same'),
      ambiguous: count((r) => r.status === 'ambiguous'),
      unmatched: count((r) => r.status === 'unmatched'),
      wrappers: wrappers.length,
      wrappers_unused: wrappers.filter((w) => !proposed.has(w.id)).length,
    },
  };
}

// ---------------------------------------------------------------------------- read ----

const WoltPricesQuery = z.strictObject({ menu: z.literal('wolt_prices') });
/** The query of the nomenclature view asks for the Wolt prices (`menu=wolt_prices`). */
export const isWoltPricesQuery = (input: unknown) =>
  Boolean(input) &&
  typeof input === 'object' &&
  (input as { menu?: unknown }).menu === 'wolt_prices';

const minor = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,14})$/)
  .transform(Number);
const DraftProducts = z.object({
  products: z.array(
    z.object({
      id: z.string().min(1).max(80),
      name: z.object({ ru: z.string() }),
      available: z.boolean(),
      channel_prices_minor: z.object({ wolt: minor.optional() }).partial().optional(),
    }),
  ),
});

/** The head draft of the catalog of the branch (catalog-admin writes it), or null. */
async function headDraft(db: Db, branch: string) {
  const ok = (
    await db.query<{ ok: boolean }>(
      `SELECT bool_and(CASE WHEN to_regclass(t) IS NULL THEN false
         ELSE has_table_privilege(t,'SELECT') END) ok
       FROM unnest(ARRAY['catalog_branch_heads','catalog_draft_versions']) t`,
    )
  ).rows[0]?.ok;
  if (!ok) return null;
  const row = (
    await db.query<{ revision: number; payload: unknown }>(
      `SELECT v.revision,v.payload FROM catalog_branch_heads h
       JOIN catalog_draft_versions v ON v.branch_id=h.branch_id AND v.revision=h.draft_revision
       WHERE h.branch_id=$1`,
      [branch],
    )
  ).rows[0];
  if (!row) return null;
  const products: WoltProduct[] = DraftProducts.parse(row.payload).products.map((p) => ({
    id: p.id,
    name_ru: p.name.ru,
    available: p.available,
    wolt_minor: p.channel_prices_minor?.wolt ?? null,
  }));
  return { revision: row.revision, products };
}

/** Live dishes, goods, modifiers and semi-finished items with the card in force today. */
async function itemsOf(db: Db, org: string, now: Date) {
  const items = (
    await db.query<Omit<WoltItem, 'card'>>(
      `SELECT id,type,name,num,sale_price_minor::text FROM bo_nomenclature_items
       WHERE organization_id=$1 AND NOT deleted AND type IN ('DISH','GOODS','MODIFIER','PREPARED')
       ORDER BY name,id`,
      [org],
    )
  ).rows;
  const lines = (
    await db.query<{ item_id: string; line_item: string }>(
      `SELECT c.item_id,l.item_id line_item FROM bo_assembly_charts c
       JOIN bo_assembly_chart_lines l ON l.organization_id=c.organization_id AND l.chart_id=c.id
       WHERE c.organization_id=$1 AND c.date_from<=$2::date AND (c.date_to IS NULL OR c.date_to>$2::date)`,
      [org, almatyDay(now)],
    )
  ).rows;
  const card = new Map<string, string[]>();
  for (const r of lines) card.set(r.item_id, [...(card.get(r.item_id) ?? []), r.line_item]);
  return new Map<string, WoltItem>(items.map((i) => [i.id, { ...i, card: card.get(i.id) ?? [] }]));
}

/** GET .../ops/nomenclature?menu=wolt_prices (module comment). */
export async function readWoltPrices(db: Db, branch: string, input: unknown, now: Date) {
  parse(WoltPricesQuery, input);
  if (!(await menuDishesReady(db))) throw new ErrorCode('NOT_READY');
  const org = (
    await db.query<{ organization_id: string }>(
      'SELECT organization_id FROM branches WHERE id=$1',
      [branch],
    )
  ).rows[0]?.organization_id;
  if (!org) throw new ErrorCode('NOT_FOUND');
  const draft = await headDraft(db, branch);
  const items = await itemsOf(db, org, now);
  const links = (
    await db.query<{ catalog_key: string; channel: string; item_id: string }>(
      `SELECT catalog_key,channel,item_id FROM bo_menu_dish_links
       WHERE branch_id=$1 AND channel IN ('hall','wolt') AND strpos(catalog_key,':')=0`,
      [branch],
    )
  ).rows;
  const of = (channel: string) =>
    new Map(links.filter((l) => l.channel === channel).map((l) => [l.catalog_key, l.item_id]));
  const plan = planWoltPrices(draft?.products ?? [], items, { hall: of('hall'), wolt: of('wolt') });
  return {
    schema_version: WOLT_PRICES_SCHEMA,
    branch_id: branch,
    // The cabinet writes only into exactly this draft (its save checks the revision).
    draft: draft ? { revision: draft.revision } : null,
    ...plan,
  };
}
