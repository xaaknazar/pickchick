import { z } from 'zod';
import type { DatabaseClient } from '@pickchick/database';
import { BackofficeError as ErrorCode, parse } from './model.js';
import { CatalogKeySchema } from './consumption.js';

/**
 * «Единое меню» (owner 02.12.2026: the logic of the menu as in iiko; cloud 086,
 * docs/operations/backoffice-menu-dishes.md). In iiko a position of the menu IS a dish of the
 * nomenclature with its price and tech card; every aggregator has its own wrapper dish («Д …»
 * Glovo, «Я …» Яндекс, «В …» Wolt) whose card holds the hall dish and the packaging, and the
 * options of a combo are the items of the dish's modifier scheme, again per channel: modifiers,
 * dishes or goods (iiko lets a scheme hold goods; the owner's ketchup and BBQ dips are goods).
 *
 * GET .../ops/nomenclature?menu=dishes (the public gateway lists the views, so the menu rides the
 * view of the nomenclature): every product and option of the head publication of the branch in each
 * channel (hall = cashier, app and kiosk; glovo; yandex_eda; wolt) with its link to the
 * nomenclature (bo_menu_dish_links), a suggestion where there is none, and the menu price against
 * the price of the dish. Commands: menu_dish_link_save (one cell) and menu_dish_links_confirm (the
 * links the owner tool imported, or the suggestions, as the table showed them), right
 * nomenclature.write.
 *
 * «Добавить в меню» (as in iiko, where a dish is the menu position): the nomenclature card of a
 * live dish without a product in the hall offers it. The cabinet adds the product to the head
 * draft of the catalog through the editor's own draft save (catalog-admin, PUT
 * .../catalog/branches/:id/draft with its revision check and its catalog right), then
 * menu_dish_draft_link links that draft product in the hall. The product goes live only when the
 * manager publishes the menu; until then the table lists its link apart (`orphans[].in_draft`).
 *
 * Suggestions are conservative: only a single candidate is offered, never a guess.
 * - hall product: the one dish (not a wrapper) whose name is the name of the product;
 * - aggregator product: the one wrapper of the channel whose card in force holds the hall dish,
 *   or, without one, whose name without the prefix is the hall dish's name;
 * - aggregator option: in the modifier scheme of the product's wrapper, the one item (modifier,
 *   dish or goods) whose name is the hall item's name without dashes and surcharge
 *   («-кола жб +100 т» ↔ «-кола жб +150 т»).
 * Names compare in lower case, ё as е, without brackets, surcharges and units after a number.
 */
type Db = Pick<DatabaseClient, 'query'>;

export const MENU_DISH_CHANNELS = ['hall', 'glovo', 'yandex_eda', 'wolt'] as const;
export type MenuDishChannel = (typeof MENU_DISH_CHANNELS)[number];
/** The name prefix of iiko's wrapper dishes of each aggregator (owner's iiko, 01.12.2026). */
export const WRAPPER_PREFIX: Readonly<Record<Exclude<MenuDishChannel, 'hall'>, string>> =
  Object.freeze({ glovo: 'Д', yandex_eda: 'Я', wolt: 'В' });
export const MENU_DISH_RELATIONS = ['bo_menu_dish_links'];
export const MENU_DISH_LINKS_MAX = 400;

/** 086 is installed and readable by this role. */
export async function menuDishesReady(db: Db) {
  const r = await db.query<{ ok: boolean }>(
    `SELECT CASE WHEN to_regclass('bo_menu_dish_links') IS NULL THEN false
       ELSE has_table_privilege('bo_menu_dish_links','SELECT') END ok`,
  );
  return r.rows[0]?.ok === true;
}
/** The API role may write the links (grants `write` of the owner tool). */
export async function menuDishesWritable(db: Db) {
  const r = await db.query<{ ok: boolean }>(
    `SELECT CASE WHEN to_regclass('bo_menu_dish_links') IS NULL THEN false
       ELSE has_table_privilege('bo_menu_dish_links','INSERT')
        AND has_table_privilege('bo_menu_dish_links','UPDATE')
        AND has_table_privilege('bo_menu_dish_links','DELETE') END ok`,
  );
  return r.rows[0]?.ok === true;
}

/** A name as the suggestions compare it (module comment). */
export function dishName(value: string): string {
  return value
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/ж\/б/g, 'жб')
    .replace(/\+\s*\d+\s*(?:т|тг|₸)?(?=\s|$)/g, ' ')
    .replace(/(\d)[.,](\d)/g, '$1.$2')
    .replace(/(\d)\s*(?:мл|гр|г|л|шт)(?=[^a-zа-я]|$)/g, '$1')
    .replace(/[^a-zа-я0-9.]+/g, ' ')
    .replace(/(^|\s)\.|\.(\s|$)/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}
const wrapperOf = (name: string): Exclude<MenuDishChannel, 'hall'> | null => {
  const m = /^(Д|Я|В)\s/.exec(name.trim());
  if (!m) return null;
  return (Object.entries(WRAPPER_PREFIX).find(([, p]) => p === m[1])?.[0] ?? null) as Exclude<
    MenuDishChannel,
    'hall'
  > | null;
};
const withoutPrefix = (name: string) => name.trim().replace(/^(Д|Я|В)\s+/, '');

// --------------------------------------------------------------------------- catalog ----

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
/** Catalog money: tiyn as a decimal string (catalog-admin Minor), read as a safe number. */
const minor = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,14})$/)
  .transform(Number);
const PricedCatalog = z.object({
  products: z.array(
    z.object({
      id: slug,
      name: z.object({ ru: z.string() }),
      available: z.boolean(),
      kind: z.enum(['item', 'combo', 'set']).default('item'),
      price_minor: minor,
      channel_prices_minor: z
        .object({ yandex_eda: minor.optional(), glovo: minor.optional(), wolt: minor.optional() })
        .partial()
        .optional(),
      modifier_groups: z
        .array(
          z.object({
            id: slug,
            title: z.object({ ru: z.string() }),
            options: z.array(
              z.object({
                id: slug,
                label: z.object({ ru: z.string() }),
                price_delta_minor: minor.default(0),
                linked_product_id: slug.nullable().default(null),
              }),
            ),
          }),
        )
        .default([]),
    }),
  ),
});
type PricedCatalog = z.infer<typeof PricedCatalog>;

/** One product or option of the catalog with its menu price in each channel (null = not sold). */
export type MenuRow = {
  catalog_key: string;
  kind: 'product' | 'combo' | 'set' | 'option';
  product_id: string;
  name_ru: string;
  product_name_ru: string;
  group_name_ru: string | null;
  listed: boolean;
  prices: Record<MenuDishChannel, number | null>;
};
export function menuRows(payload: unknown): MenuRow[] {
  const catalog: PricedCatalog = PricedCatalog.parse(payload);
  const rows: MenuRow[] = [];
  for (const p of catalog.products) {
    const ch = p.channel_prices_minor ?? {};
    const sold: Record<MenuDishChannel, boolean> = {
      hall: true,
      glovo: ch.glovo !== undefined,
      yandex_eda: ch.yandex_eda !== undefined,
      // Wolt (cloud 096): the catalog has the channel price, like Glovo.
      wolt: ch.wolt !== undefined,
    };
    rows.push({
      catalog_key: p.id,
      kind: p.kind === 'item' ? 'product' : p.kind,
      product_id: p.id,
      name_ru: p.name.ru,
      product_name_ru: p.name.ru,
      group_name_ru: null,
      listed: p.available,
      prices: {
        hall: p.price_minor,
        glovo: ch.glovo ?? null,
        yandex_eda: ch.yandex_eda ?? null,
        wolt: ch.wolt ?? null,
      },
    });
    for (const g of p.modifier_groups)
      for (const o of g.options)
        rows.push({
          catalog_key: `${p.id}:${g.id}:${o.id}`,
          kind: 'option',
          product_id: p.id,
          name_ru: o.label.ru,
          product_name_ru: p.name.ru,
          group_name_ru: g.title.ru,
          listed: p.available,
          // Option surcharges are the hall ones in every channel (catalog P0 rule).
          prices: {
            hall: o.price_delta_minor,
            glovo: sold.glovo ? o.price_delta_minor : null,
            yandex_eda: sold.yandex_eda ? o.price_delta_minor : null,
            wolt: sold.wolt ? o.price_delta_minor : null,
          },
        });
  }
  return rows;
}

// ------------------------------------------------------------------------ suggestions ----

export type Dish = {
  id: string;
  type: string;
  name: string;
  num: string;
  sale_price_minor: string;
  /** Item ids of the card version in force today. */
  card: string[];
  /** Every modifier item id of the modifier scheme (nested groups flattened). */
  scheme: string[];
};
export type LinkRow = {
  catalog_key: string;
  channel: MenuDishChannel;
  item_id: string;
  source: 'import' | 'manager';
  updated_at: string;
};
const cellKey = (key: string, channel: MenuDishChannel) => `${key}|${channel}`;
const only = <T>(list: T[]) => (list.length === 1 ? list[0]! : null);

/** The suggestion of every cell without a link (module comment); key `catalog_key|channel`. */
export function suggestLinks(
  rows: readonly MenuRow[],
  dishes: ReadonlyMap<string, Dish>,
  links: ReadonlyMap<string, LinkRow>,
): Map<string, string> {
  const out = new Map<string, string>();
  const live = [...dishes.values()];
  const plain = live.filter((d) => d.type === 'DISH' && wrapperOf(d.name) === null);
  const target = (key: string, channel: MenuDishChannel) =>
    links.get(cellKey(key, channel))?.item_id ?? out.get(cellKey(key, channel)) ?? null;
  // Hall products first: everything else starts from them.
  for (const r of rows) {
    if (r.kind === 'option' || links.has(cellKey(r.catalog_key, 'hall'))) continue;
    const hit = only(plain.filter((d) => dishName(d.name) === dishName(r.name_ru)));
    if (hit) out.set(cellKey(r.catalog_key, 'hall'), hit.id);
  }
  for (const r of rows) {
    for (const channel of MENU_DISH_CHANNELS) {
      if (channel === 'hall' || links.has(cellKey(r.catalog_key, channel))) continue;
      const prefix = WRAPPER_PREFIX[channel];
      if (r.kind !== 'option') {
        const base = dishes.get(target(r.catalog_key, 'hall') ?? '');
        if (!base) continue;
        const wrappers = live.filter((d) => d.type === 'DISH' && wrapperOf(d.name) === channel);
        const hit =
          only(wrappers.filter((d) => d.card.includes(base.id))) ??
          only(wrappers.filter((d) => dishName(withoutPrefix(d.name)) === dishName(base.name)));
        if (hit && hit.name.trim().startsWith(prefix))
          out.set(cellKey(r.catalog_key, channel), hit.id);
      } else {
        const base = dishes.get(target(r.catalog_key, 'hall') ?? '');
        const wrapper = dishes.get(target(r.product_id, channel) ?? '');
        if (!base || !wrapper) continue;
        const core = dishName(base.name.replace(/^-+/, ''));
        const hit = only(
          wrapper.scheme
            .map((id) => dishes.get(id))
            .filter((d): d is Dish => d !== undefined)
            .filter((d) => dishName(d.name.replace(/^-+/, '')) === core),
        );
        if (hit) out.set(cellKey(r.catalog_key, channel), hit.id);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------- read ----

async function organizationOf(db: Db, branch: string) {
  const org = (
    await db.query<{ organization_id: string }>(
      'SELECT organization_id FROM branches WHERE id=$1',
      [branch],
    )
  ).rows[0]?.organization_id;
  if (!org) throw new ErrorCode('NOT_FOUND');
  return org;
}
async function headCatalog(db: Db, branch: string) {
  const ok = (
    await db.query<{ ok: boolean }>(
      `SELECT bool_and(CASE WHEN to_regclass(t) IS NULL THEN false
         ELSE has_table_privilege(t,'SELECT') END) ok
       FROM unnest(ARRAY['catalog_branch_heads','catalog_publications']) t`,
    )
  ).rows[0]?.ok;
  if (!ok) return null;
  return (
    (
      await db.query<{ version: number; published_at: Date; payload: unknown }>(
        `SELECT p.version,p.published_at,p.payload FROM catalog_branch_heads h
         JOIN catalog_publications p ON p.branch_id=h.branch_id AND p.version=h.published_version
         WHERE h.branch_id=$1`,
        [branch],
      )
    ).rows[0] ?? null
  );
}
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
  const products = DraftProducts.parse(row.payload).products;
  return { revision: row.revision, products: new Map(products.map((p) => [p.id, p.name.ru])) };
}
const DraftProducts = z.object({
  products: z.array(z.object({ id: slug, name: z.object({ ru: z.string() }) })),
});
/** The product ids (not options) of the head publication. */
const publishedProducts = (catalog: { payload: unknown } | null) =>
  new Map(
    (catalog ? menuRows(catalog.payload) : [])
      .filter((r) => r.kind !== 'option')
      .map((r) => [r.catalog_key, r.name_ru]),
  );
const almatyDay = (now: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(now);
function schemeIds(list: unknown, depth = 0): string[] {
  if (!Array.isArray(list) || depth > 4) return [];
  const out: string[] = [];
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const v = m as { modifier?: unknown; childModifiers?: unknown };
    if (typeof v.modifier === 'string') out.push(v.modifier);
    out.push(...schemeIds(v.childModifiers, depth + 1));
  }
  return out;
}
/**
 * Live dishes, modifiers and goods of the organization with their card in force and scheme (an
 * option may be any of them; a product only a dish).
 */
async function dishesOf(db: Db, org: string, now: Date) {
  const items = (
    await db.query<{
      id: string;
      type: string;
      name: string;
      num: string;
      sale_price_minor: string;
      modifiers: unknown;
    }>(
      `SELECT id,type,name,num,sale_price_minor::text,modifiers FROM bo_nomenclature_items
       WHERE organization_id=$1 AND NOT deleted AND type IN ('DISH','MODIFIER','GOODS')
       ORDER BY name,id`,
      [org],
    )
  ).rows;
  const cards = (
    await db.query<{ item_id: string; line_item: string }>(
      `SELECT c.item_id,l.item_id line_item FROM bo_assembly_charts c
       JOIN bo_assembly_chart_lines l ON l.organization_id=c.organization_id AND l.chart_id=c.id
       WHERE c.organization_id=$1 AND c.date_from<=$2::date AND (c.date_to IS NULL OR c.date_to>$2::date)`,
      [org, almatyDay(now)],
    )
  ).rows;
  const card = new Map<string, string[]>();
  for (const r of cards) card.set(r.item_id, [...(card.get(r.item_id) ?? []), r.line_item]);
  return new Map<string, Dish>(
    items.map((i) => [
      i.id,
      {
        id: i.id,
        type: i.type,
        name: i.name,
        num: i.num,
        sale_price_minor: i.sale_price_minor,
        card: card.get(i.id) ?? [],
        scheme: schemeIds(i.modifiers),
      },
    ]),
  );
}
async function linksOf(db: Db, branch: string) {
  const rows = (
    await db.query<LinkRow>(
      `SELECT catalog_key,channel,item_id,source,
         to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') updated_at
       FROM bo_menu_dish_links WHERE branch_id=$1 ORDER BY catalog_key,channel`,
      [branch],
    )
  ).rows;
  return new Map(rows.map((r) => [cellKey(r.catalog_key, r.channel), r]));
}
const dishView = (d: Dish | undefined, id: string) =>
  d
    ? {
        item_id: d.id,
        name: d.name,
        num: d.num,
        type: d.type,
        price_minor: Number(d.sale_price_minor),
      }
    : // A link to an item deleted in the nomenclature since: shown, never suggested.
      { item_id: id, name: null, num: null, type: null, price_minor: null };

const MenuQuery = z.strictObject({ menu: z.literal('dishes') });
/** The query of the nomenclature view asks for the menu (`menu=dishes`). */
export const isMenuQuery = (input: unknown) =>
  Boolean(input) && typeof input === 'object' && (input as { menu?: unknown }).menu !== undefined;

/** GET .../ops/nomenclature?menu=dishes (module comment). */
export async function readMenuDishes(db: Db, branch: string, input: unknown, now: Date) {
  parse(MenuQuery, input);
  if (!(await menuDishesReady(db))) throw new ErrorCode('NOT_READY');
  const org = await organizationOf(db, branch);
  const catalog = await headCatalog(db, branch);
  const dishes = await dishesOf(db, org, now);
  const links = await linksOf(db, branch);
  const draft = await headDraft(db, branch);
  const rows = catalog ? menuRows(catalog.payload) : [];
  const suggestions = suggestLinks(rows, dishes, links);
  const known = new Set<string>();
  let differences = 0;
  const coverage = Object.fromEntries(
    MENU_DISH_CHANNELS.map((c) => [c, { sold: 0, linked: 0, to_check: 0, suggested: 0 }]),
  ) as Record<
    MenuDishChannel,
    { sold: number; linked: number; to_check: number; suggested: number }
  >;
  const out = rows.map((r) => {
    const cells = Object.fromEntries(
      MENU_DISH_CHANNELS.map((channel) => {
        const key = cellKey(r.catalog_key, channel);
        known.add(key);
        const link = links.get(key);
        const suggestion = suggestions.get(key);
        const dish = link ? dishes.get(link.item_id) : undefined;
        const menu = r.prices[channel];
        // A modifier's own price is its surcharge in iiko; a free one costs 0.
        const same = link && dish && menu !== null ? Number(dish.sale_price_minor) === menu : null;
        if (same === false && r.listed) differences += 1;
        const cov = coverage[channel];
        if (menu !== null && r.listed) {
          cov.sold += 1;
          if (link) cov.linked += 1;
          if (link?.source === 'import') cov.to_check += 1;
          if (!link && suggestion) cov.suggested += 1;
        }
        return [
          channel,
          {
            sold: menu !== null,
            menu_price_minor: menu,
            link: link
              ? {
                  ...dishView(dish, link.item_id),
                  source: link.source,
                  updated_at: link.updated_at,
                  price_same: same,
                }
              : null,
            suggestion: !link && suggestion ? dishView(dishes.get(suggestion), suggestion) : null,
          },
        ];
      }),
    );
    return {
      catalog_key: r.catalog_key,
      kind: r.kind,
      product_id: r.product_id,
      name_ru: r.name_ru,
      product_name_ru: r.product_name_ru,
      group_name_ru: r.group_name_ru,
      listed: r.listed,
      cells,
    };
  });
  return {
    schema_version: 1 as const,
    branch_id: branch,
    catalog: catalog
      ? { version: catalog.version, published_at: catalog.published_at.toISOString() }
      : null,
    channels: MENU_DISH_CHANNELS,
    rows: out,
    coverage,
    price_differences: differences,
    // Links of products and options the head catalog no longer has (a changed slug), or does not
    // have yet: a product «Добавить в меню» put in the draft (in_draft) goes live on publication.
    orphans: [...links.values()]
      .filter((l) => !known.has(cellKey(l.catalog_key, l.channel)))
      .map((l) => ({
        catalog_key: l.catalog_key,
        channel: l.channel,
        link: dishView(dishes.get(l.item_id), l.item_id),
        in_draft: draft?.products.has(l.catalog_key) ?? false,
      })),
    // What the picker offers: every live dish, modifier and goods (the cabinet filters by kind).
    dishes: [...dishes.values()].map((d) => ({
      item_id: d.id,
      name: d.name,
      num: d.num,
      type: d.type,
      price_minor: Number(d.sale_price_minor),
    })),
  };
}

/**
 * The hall products of the branch a nomenclature item is linked to, for its card: published,
 * still only in the draft, or neither (the product left the menu). Null before 086.
 */
export async function readItemMenu(db: Db, branch: string, item: string) {
  if (!(await menuDishesReady(db))) return null;
  const keys = (
    await db.query<{ catalog_key: string }>(
      `SELECT catalog_key FROM bo_menu_dish_links
       WHERE branch_id=$1 AND channel='hall' AND item_id=$2 AND strpos(catalog_key,':')=0
       ORDER BY catalog_key`,
      [branch, item],
    )
  ).rows.map((r) => r.catalog_key);
  const published = publishedProducts(await headCatalog(db, branch));
  const draft = (await headDraft(db, branch))?.products ?? new Map<string, string>();
  return {
    hall: keys.map((key) => ({
      catalog_key: key,
      name_ru: published.get(key) ?? draft.get(key) ?? null,
      published: published.has(key),
      in_draft: draft.has(key),
    })),
  };
}

// ------------------------------------------------------------------------- commands ----

const channel = z.enum(MENU_DISH_CHANNELS);
/** One cell: link, change or (item_id null) remove; expected = the link the table showed. */
export const MenuDishLinkSaveCommand = z.strictObject({
  type: z.literal('menu_dish_link_save'),
  catalog_key: CatalogKeySchema,
  channel,
  item_id: z.uuid().nullable(),
  expected_item_id: z.uuid().nullable(),
});
/** Confirm imported links and accept suggestions exactly as the table showed them. */
export const MenuDishLinksConfirmCommand = z
  .strictObject({
    type: z.literal('menu_dish_links_confirm'),
    links: z
      .array(z.strictObject({ catalog_key: CatalogKeySchema, channel, item_id: z.uuid() }))
      .min(1)
      .max(MENU_DISH_LINKS_MAX),
  })
  .refine(
    (c) => new Set(c.links.map((l) => cellKey(l.catalog_key, l.channel))).size === c.links.length,
  );
/**
 * «Добавить в меню»: link in the hall the product the cabinet has just put in the head draft of
 * the catalog through the editor's draft save; expected_draft_revision = the draft it answered.
 */
export const MenuDishDraftLinkCommand = z.strictObject({
  type: z.literal('menu_dish_draft_link'),
  catalog_key: slug,
  item_id: z.uuid(),
  expected_draft_revision: z.int().min(1),
});
export type MenuDishCommand =
  | z.infer<typeof MenuDishLinkSaveCommand>
  | z.infer<typeof MenuDishLinksConfirmCommand>
  | z.infer<typeof MenuDishDraftLinkCommand>;
export const MENU_DISH_COMMANDS = [
  'menu_dish_link_save',
  'menu_dish_links_confirm',
  'menu_dish_draft_link',
] as const;

/**
 * A product links to a dish; an option to a modifier, a dish or goods (what iiko's modifier
 * scheme may hold).
 */
export const MENU_OPTION_TYPES: readonly string[] = Object.freeze(['MODIFIER', 'DISH', 'GOODS']);
const fits = (key: string, dish: Dish) =>
  key.includes(':') ? MENU_OPTION_TYPES.includes(dish.type) : dish.type === 'DISH';

/**
 * One menu-dish command in the caller's transaction (the shared envelope holds the branch lock,
 * the request id and bo_audit).
 */
export async function menuDishCommand(
  db: Db,
  branch: string,
  actor: string,
  c: MenuDishCommand,
  now: Date,
) {
  const org = await organizationOf(db, branch);
  const write = (key: string, ch: MenuDishChannel, item: string) =>
    db.query(
      `INSERT INTO bo_menu_dish_links(branch_id,organization_id,catalog_key,channel,item_id,source,updated_by)
       VALUES($1,$2,$3,$4,$5,'manager',$6)
       ON CONFLICT(branch_id,catalog_key,channel) DO UPDATE
       SET item_id=EXCLUDED.item_id,source='manager',updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()`,
      [branch, org, key, ch, item, actor],
    );
  if (c.type === 'menu_dish_draft_link') {
    // A live dish of the hall: never an aggregator's wrapper, a modifier or goods.
    const dish = (await dishesOf(db, org, now)).get(c.item_id);
    if (!dish || dish.type !== 'DISH' || wrapperOf(dish.name) !== null)
      throw new ErrorCode('INVALID_REQUEST');
    // Exactly the draft the editor's save answered, and a product only that draft has.
    const draft = await headDraft(db, branch);
    if (!draft || draft.revision !== c.expected_draft_revision) throw new ErrorCode('CONFLICT');
    if (!draft.products.has(c.catalog_key))
      throw new ErrorCode('NOT_FOUND', 'CATALOG_ITEM_NOT_FOUND');
    const published = publishedProducts(await headCatalog(db, branch));
    // A published product is linked in the table of the menu, not here.
    if (published.has(c.catalog_key)) throw new ErrorCode('INVALID_REQUEST');
    const links = await linksOf(db, branch);
    if (links.has(cellKey(c.catalog_key, 'hall'))) throw new ErrorCode('CONFLICT');
    // The dish is a product of the menu (or of its draft) already.
    for (const l of links.values())
      if (
        l.channel === 'hall' &&
        l.item_id === c.item_id &&
        !l.catalog_key.includes(':') &&
        (published.has(l.catalog_key) || draft.products.has(l.catalog_key))
      )
        throw new ErrorCode('CONFLICT');
    await write(c.catalog_key, 'hall', c.item_id);
    return {
      result: { catalog_key: c.catalog_key, channel: 'hall' as const, item_id: c.item_id },
      before: null,
      entity: null,
    };
  }
  const catalog = await headCatalog(db, branch);
  if (!catalog) throw new ErrorCode('NOT_READY', 'CATALOG_NOT_PUBLISHED');
  const rows = menuRows(catalog.payload);
  const byKey = new Map(rows.map((r) => [r.catalog_key, r]));
  const dishes = await dishesOf(db, org, now);
  const links = await linksOf(db, branch);
  if (c.type === 'menu_dish_link_save') {
    const old = links.get(cellKey(c.catalog_key, c.channel));
    if ((old?.item_id ?? null) !== c.expected_item_id) throw new ErrorCode('CONFLICT');
    if (c.item_id !== null) {
      // A removed product may keep its link; a new one needs the product in the head catalog.
      if (!byKey.has(c.catalog_key)) throw new ErrorCode('NOT_FOUND', 'CATALOG_ITEM_NOT_FOUND');
      const dish = dishes.get(c.item_id);
      if (!dish || !fits(c.catalog_key, dish)) throw new ErrorCode('INVALID_REQUEST');
      await write(c.catalog_key, c.channel, c.item_id);
    } else if (old)
      await db.query(
        'DELETE FROM bo_menu_dish_links WHERE branch_id=$1 AND catalog_key=$2 AND channel=$3',
        [branch, c.catalog_key, c.channel],
      );
    return {
      result: { catalog_key: c.catalog_key, channel: c.channel, item_id: c.item_id },
      before: old ? { item_id: old.item_id, source: old.source } : null,
      entity: null,
    };
  }
  const suggestions = suggestLinks(rows, dishes, links);
  const before: Record<string, unknown> = {};
  for (const l of c.links) {
    const key = cellKey(l.catalog_key, l.channel);
    const old = links.get(key);
    // Exactly what the table showed: the imported link, or the suggestion of an empty cell.
    const shown = old ? (old.source === 'import' ? old.item_id : null) : suggestions.get(key);
    if (shown !== l.item_id || !byKey.has(l.catalog_key)) throw new ErrorCode('CONFLICT');
    before[key] = old ? { item_id: old.item_id, source: old.source } : null;
  }
  for (const l of c.links) await write(l.catalog_key, l.channel, l.item_id);
  return { result: { confirmed: c.links.length }, before, entity: null };
}
