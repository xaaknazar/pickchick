import { z } from 'zod';
import type { DatabaseClient } from '@pickchick/database';
import { BackofficeError as ErrorCode, parse } from './model.js';
import {
  catalogIndex,
  cloudOrderLines,
  posOrderLines,
  type CatalogIndex,
  type Fraction,
  type OrderLine,
} from './consumption.js';
import { MENU_DISH_CHANNELS, menuDishesReady, type MenuDishChannel } from './menu-dishes.js';
import {
  NOMENCLATURE_MAX_DEPTH,
  costNomenclature,
  decimalText,
  nomenclatureReady,
  scaled,
  versionOn,
  type Chart,
} from './nomenclature.js';
import { readable } from './stops.js';
import { appliedRemovalWriteoff, removalWritesOff } from './register-settings.js';

/**
 * «Акт реализации» (owner 02.12.2026: the stock of the back office repeats iiko; stage 3 «Склад
 * как в iiko», docs/operations/backoffice-realization.md). Read only: no stock document is written.
 *
 * GET .../ops/nomenclature?realization=<YYYY-MM-DD> (the public gateway lists the views, so the
 * act rides the view of the nomenclature like `menu=dishes`): what iiko's nightly act of
 * realization of that Asia/Almaty day would write off at this branch.
 *
 * 1. Sales of the day: the cashier sales (cloud073 cloud_pos_sales, business_date; channel hall,
 *    glovo, yandex_eda or wolt as the cashier recorded it) and the paid cloud orders of the app and the
 *    kiosk (commerce captures, the Almaty date of the first capture; channel hall). Staff meals and
 *    marketing are written off too (the food left the kitchen). A void or a full refund is not
 *    written off unless the kitchen had started the order (the rule of consumption-store.ts: the
 *    food was made). «Справочники кассы» (cloud 092, register-settings.ts): once the edge applied
 *    a version, such an order is written off only when one of its void/refund reasons is «со
 *    списанием» in the newest applied version (removalWritesOff); without an applied version, or
 *    for an order without a recorded reason, it is written off as before. Lines are read in the
 *    catalog version the order was sold from.
 * 2. Every sold product and option of a channel takes its dish of «Единое меню» (cloud 086
 *    bo_menu_dish_links, the same channel: an aggregator sells its own wrapper dish, as in iiko).
 *    An option counts line quantity × option quantity.
 * 3. The dish is expanded by the tech card version in force on the day (cloud 084), as iiko
 *    does: брутто of each line × sold / выход of the card; ASSEMBLE goes into the lines (заготовки
 *    nested), DIRECT stops and writes off the item itself where the card's department filter
 *    holds the branch's department; a line whose department filter excludes it is skipped; a
 *    товар is written off as is. A nested item without a card in force is written off as is and
 *    reported. The sold position itself without a link, with a deleted dish or without a card is
 *    listed as not written off.
 * 3a. «Скидки на кассе» (cloud 094), as iiko's act shows the sum of a dish: a product position of an
 *    order of the act of realization (class `sales`) adds its line's money: sales_minor = the
 *    line's gross minus its part of the discounts, discount_minor = that part (options are in
 *    their product's line). Staff meals, marketing and dish removals have no sum. A line without
 *    money (an unreadable order) adds nothing.
 * 4. Quantities are exact fractions until the end: one half-up rounding per товар to 9 places of
 *    its main unit (numeric(20,9), as the cards keep them). Cost is the cost of nomenclature.ts on
 *    that day (iiko's cost price of a товар), one half-up rounding to a tiyn per row.
 *
 * The department of the branch is iiko's торговое предприятие: the only live department of the
 * organization, or the one named like the branch; otherwise unknown, and a filter naming
 * departments is reported (DIRECT then is not applied, a line is kept).
 */
type Db = Pick<DatabaseClient, 'query'>;
const Q = 1_000_000_000n;
const M = 1_000_000n;
/** Orders read per source and day; more is reported as truncated (a day has far fewer). */
export const REALIZATION_ORDERS_MAX = 5000;

const gcd = (a: bigint, b: bigint): bigint => {
  let x = a < 0n ? -a : a;
  let y = b;
  while (y) [x, y] = [y, x % y];
  return x || 1n;
};
const reduce = (f: Fraction): Fraction => {
  const g = gcd(f.n, f.d);
  return { n: f.n / g, d: f.d / g };
};
/** a + b, reduced. */
export const addFraction = (a: Fraction, b: Fraction) =>
  reduce({ n: a.n * b.d + b.n * a.d, d: a.d * b.d });
const add = addFraction;
/** n / d rounded half up (n ≥ 0, d > 0). */
export const halfUp = (n: bigint, d: bigint) => (2n * n + d) / (2n * d);

export type DepartmentSpec = { departments: string[]; inverse: boolean } | null;
/**
 * Does iiko's departments filter hold `department`? null spec = every department; inverse = every
 * department except the listed ones (an empty inverse list = all). null = cannot tell (the
 * department of the branch is unknown and the filter names departments).
 */
export function departmentsMatch(spec: unknown, department: string | null): boolean | null {
  if (!spec || typeof spec !== 'object') return true;
  const s = spec as { departments?: unknown; inverse?: unknown };
  const list = Array.isArray(s.departments)
    ? s.departments.filter((d): d is string => typeof d === 'string')
    : [];
  const inverse = s.inverse === true;
  if (list.length === 0) return inverse;
  if (department === null) return null;
  return list.includes(department) !== inverse;
}

export type RealizationItem = {
  id: string;
  type: string;
  name: string;
  num: string;
  unit: string | null;
  deleted: boolean;
  /** iiko's cooking place type of a dish (084 refs kind cooking_place); routing of the act. */
  cooking_place_id?: string | null;
};
export type RealizationChart = Chart & {
  writeoff_strategy: string;
  writeoff_departments: unknown;
  lines: (Chart['lines'][number] & { store_spec: unknown })[];
};
export type SoldPosition = {
  channel: MenuDishChannel;
  catalog_key: string;
  kind: 'product' | 'combo' | 'set' | 'option';
  name_ru: string;
  product_name_ru: string;
  quantity: number;
  /** The dish of «Единое меню» for this channel, or null. */
  item_id: string | null;
  /** Step 3a: what the guests paid for the position (after discounts) and the discounts. */
  sales_minor?: string;
  discount_minor?: string;
};
export type GoodsKind = 'goods' | 'direct' | 'no_chart';
/**
 * How the day's close of iiko posts a sold position: `sales` = the act of realization (revenue);
 * the others are the automatic acts of write-off by account (6.06 staff meal, marketing, 5.07 a
 * dish removed after the kitchen started). store-sales-acts.ts.
 */
export const SALES_CLASSES = ['sales', 'staff_meal', 'marketing', 'dish_removal'] as const;
export type SalesClass = (typeof SALES_CLASSES)[number];
/**
 * One sold position of one class with the goods it writes off, exact (readRealization with
 * `split`): the source of the auto documents of the day.
 */
export type RealizationSplit = {
  class: SalesClass;
  channel: MenuDishChannel;
  catalog_key: string;
  /** The dish of «Единое меню» that was sold (an option: the modifier's item). */
  item_id: string;
  name: string | null;
  /**
   * The cooking place type of the sold dish; for an option without its own, the place of the
   * dish it was sold with. null = none (the main store).
   */
  place_id: string | null;
  goods: { item_id: string; type: string; kind: GoodsKind; quantity: Fraction }[];
};
export type WarningCode = 'NESTED_NO_CHART' | 'CYCLE' | 'DEPARTMENT_UNKNOWN' | 'ITEM_MISSING';
export type PositionStatus = 'ok' | 'no_link' | 'item_missing' | 'no_chart';

/**
 * The act of one day (module comment, steps 2 to 4). Pure: every input is read beforehand.
 * `prices` are micro-tiyn per main unit of the товары.
 */
export function realize(input: {
  date: string;
  department: string | null;
  items: RealizationItem[];
  charts: RealizationChart[];
  prices: Map<string, bigint>;
  sold: SoldPosition[];
  /** Also return what each position writes off, exact (`own`, parallel to positions). */
  detail?: boolean;
}) {
  const items = new Map(input.items.map((i) => [i.id, i]));
  const costing = costNomenclature(input.items, input.charts, input.prices, input.date);
  const byItem = costing.byItem as Map<string, RealizationChart[]>;
  const unitCost = (id: string): bigint | null => costing.cost(id).unit;
  const goods = new Map<string, { kind: GoodsKind; quantity: Fraction }>();
  const warnings = new Map<string, { code: WarningCode; item_id: string }>();
  const warn = (code: WarningCode, item: string) =>
    warnings.set(`${code}|${item}`, { code, item_id: item });
  const owns: { id: string; kind: GoodsKind; quantity: Fraction }[][] = [];

  const positions = input.sold.map((p) => {
    // What this position writes off: item -> exact quantity (for its own cost).
    const own = new Map<string, Fraction>();
    const ownKind = new Map<string, GoodsKind>();
    const writeOff = (id: string, kind: GoodsKind, q: Fraction) => {
      const g = goods.get(id) ?? { kind, quantity: { n: 0n, d: 1n } };
      g.quantity = add(g.quantity, q);
      goods.set(id, g);
      own.set(id, add(own.get(id) ?? { n: 0n, d: 1n }, q));
      if (!ownKind.has(id)) ownKind.set(id, kind);
    };
    const expand = (id: string, q: Fraction, path: string[]): void => {
      const item = items.get(id);
      if (!item) return void warn('ITEM_MISSING', id);
      if (item.type === 'GOODS') return writeOff(id, 'goods', q);
      const chart = versionOn(byItem.get(id) ?? [], input.date) as RealizationChart | null;
      if (!chart) {
        warn('NESTED_NO_CHART', id);
        return writeOff(id, 'no_chart', q);
      }
      if (chart.writeoff_strategy === 'DIRECT') {
        const direct = departmentsMatch(chart.writeoff_departments, input.department);
        if (direct === null) warn('DEPARTMENT_UNKNOWN', id);
        if (direct === true) return writeOff(id, 'direct', q);
      }
      if (path.includes(id) || path.length >= NOMENCLATURE_MAX_DEPTH) return void warn('CYCLE', id);
      const assembled = scaled(chart.assembled_amount, 9);
      for (const line of chart.lines) {
        const holds = departmentsMatch(line.store_spec, input.department);
        if (holds === null) warn('DEPARTMENT_UNKNOWN', id);
        if (holds === false) continue;
        const amount = scaled(line.amount_in, 9);
        if (amount === 0n) continue;
        expand(line.item_id, reduce({ n: q.n * amount, d: q.d * assembled }), [...path, id]);
      }
    };
    let status: PositionStatus = 'ok';
    const item = p.item_id === null ? undefined : items.get(p.item_id);
    if (p.item_id === null) status = 'no_link';
    else if (!item || item.deleted) status = 'item_missing';
    else if (item.type !== 'GOODS' && !versionOn(byItem.get(item.id) ?? [], input.date))
      status = 'no_chart';
    else expand(item.id, { n: BigInt(p.quantity), d: 1n }, []);
    if (input.detail)
      owns.push([...own].map(([id, quantity]) => ({ id, kind: ownKind.get(id)!, quantity })));
    let cost: Fraction = { n: 0n, d: 1n };
    let complete = status === 'ok';
    for (const [id, q] of own) {
      const unit = unitCost(id);
      if (unit === null) complete = false;
      else cost = add(cost, { n: q.n * unit, d: q.d });
    }
    return {
      ...p,
      item: p.item_id === null ? null : itemView(items.get(p.item_id), p.item_id),
      status,
      cost_minor: status === 'ok' ? halfUp(cost.n, cost.d * M).toString() : null,
      complete,
    };
  });

  let total = 0n;
  let priced = true;
  const goodsRows = [...goods].map(([id, g]) => {
    const item = items.get(id)!;
    const unit = unitCost(id);
    const cost = unit === null ? null : halfUp(g.quantity.n * unit, g.quantity.d * M);
    if (cost === null) priced = false;
    else total += cost;
    return {
      ...itemView(item, id),
      unit: item.unit,
      kind: g.kind,
      quantity: decimalText(halfUp(g.quantity.n * Q, g.quantity.d), 9),
      unit_cost_minor: unit === null ? null : halfUp(unit, M).toString(),
      cost_minor: cost === null ? null : cost.toString(),
    };
  });
  goodsRows.sort(
    (a, b) =>
      (a.name ?? '').localeCompare(b.name ?? '', 'ru') || a.item_id.localeCompare(b.item_id),
  );
  const unlinked = positions.filter((p) => p.status !== 'ok');
  return {
    positions,
    goods: goodsRows,
    unlinked,
    warnings: [...warnings.values()].map((w) => ({
      ...w,
      name: items.get(w.item_id)?.name ?? null,
    })),
    totals: {
      positions: positions.length,
      sold_quantity: positions.reduce((n, p) => n + p.quantity, 0),
      unlinked: unlinked.length,
      unlinked_quantity: unlinked.reduce((n, p) => n + p.quantity, 0),
      goods: goodsRows.length,
      cost_minor: total.toString(),
      sales_minor: positions.reduce((n, p) => n + BigInt(p.sales_minor ?? '0'), 0n).toString(),
      discount_minor: positions
        .reduce((n, p) => n + BigInt(p.discount_minor ?? '0'), 0n)
        .toString(),
      // Every sold position written off and every row priced.
      complete: priced && unlinked.length === 0 && warnings.size === 0,
    },
    ...(input.detail ? { own: owns } : {}),
  };
}
const itemView = (i: RealizationItem | undefined, id: string) => ({
  item_id: id,
  name: i?.name ?? null,
  num: i?.num ?? null,
  type: i?.type ?? null,
  deleted: i?.deleted ?? true,
});

// ------------------------------------------------------------------------------- read ----

const RealizationQuery = z.strictObject({
  realization: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine(
      (v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && v >= '2020-01-01' && v < '2100-01-01',
    ),
});
/** The query of the nomenclature view asks for the act (`realization=<date>`). */
export const isRealizationQuery = (input: unknown) =>
  Boolean(input) &&
  typeof input === 'object' &&
  (input as { realization?: unknown }).realization !== undefined;

const STARTED = ['in_production', 'ready', 'handed_over'];
type Order = {
  channel: MenuDishChannel;
  lines: OrderLine[];
  unknown: number;
  catalog: CatalogIndex | null;
  cancelled: boolean;
  started: boolean;
  revenue: boolean;
  /** cloud_pos_sales.revenue_kind: revenue, staff_meal or marketing (an app order: revenue). */
  revenueKind: string;
  /** Reason codes of the cashier's voids and refunds of the order (cloud_pos_refunds). */
  reasons: string[];
};
/**
 * The class of an order at the close of the day (iiko): a cancelled order the kitchen had started
 * is 5.07 «Удаление блюд со списанием» whatever it was sold as; otherwise staff meals and
 * marketing are their own accounts, the rest is the act of realization.
 */
const classOf = (o: Order): SalesClass =>
  o.cancelled
    ? 'dish_removal'
    : o.revenueKind === 'staff_meal' || o.revenueKind === 'marketing'
      ? o.revenueKind
      : 'sales';

/**
 * GET .../ops/nomenclature?realization=<date> (module comment). With `split` (the post of the
 * day's auto documents, store-sales-acts.ts) the answer also carries `split`: every sold position
 * per class with its dish, the dish's cooking place and the goods it writes off, exact; the report
 * itself is the same.
 */
export async function readRealization(
  db: Db,
  branch: string,
  input: unknown,
  now: Date,
  options: { split?: boolean } = {},
): Promise<Realization & { split?: RealizationSplit[] }> {
  const { realization: date } = parse(RealizationQuery, input);
  if (!(await nomenclatureReady(db)) || !(await menuDishesReady(db)))
    throw new ErrorCode('NOT_READY');
  const b = (
    await db.query<{ organization_id: string; name: string }>(
      'SELECT organization_id,name FROM branches WHERE id=$1',
      [branch],
    )
  ).rows[0];
  if (!b) throw new ErrorCode('NOT_FOUND');
  const org = b.organization_id;

  // Catalog versions are immutable publications; one read each.
  const catalogs = new Map<number, CatalogIndex | null>();
  const catalogOf = async (version: number) => {
    if (!catalogs.has(version)) {
      const row = (
        await db.query<{ payload: unknown }>(
          'SELECT payload FROM catalog_publications WHERE branch_id=$1 AND version=$2',
          [branch, version],
        )
      ).rows[0];
      let index: CatalogIndex | null;
      try {
        index = row ? catalogIndex(branch, version, row.payload) : null;
      } catch {
        // An unreadable publication: its lines are counted as outside the menu.
        index = null;
      }
      catalogs.set(version, index);
    }
    return catalogs.get(version) ?? null;
  };

  const orders: Order[] = [];
  let truncated = false;
  const pos = await readable(db, 'cloud_pos_sales');
  if (pos) {
    const refunds = await readable(db, 'cloud_pos_refunds');
    const sales = (
      await db.query<{
        sales_channel: MenuDishChannel;
        revenue_kind: string;
        state: string;
        total_minor: string;
        release_id: string;
        lines: unknown;
        kitchen_state: string | null;
        refunded: string;
        reasons: string[] | null;
      }>(
        `SELECT s.sales_channel,s.revenue_kind,s.state,s.total_minor::text,s.release_id,s.lines,
           k.state kitchen_state,
           ${
             refunds
               ? `(SELECT coalesce(sum(r.amount_minor),0) FROM cloud_pos_refunds r
                   WHERE r.order_id=s.order_id AND r.branch_id=s.branch_id AND r.kind='refund')::text`
               : `'0'`
           } refunded,
           ${
             refunds
               ? `(SELECT array_agg(DISTINCT r.reason_code ORDER BY r.reason_code) FROM cloud_pos_refunds r
                   WHERE r.order_id=s.order_id AND r.branch_id=s.branch_id)`
               : 'NULL::text[]'
           } reasons
         FROM cloud_pos_sales s
         LEFT JOIN pos_kitchen_sync_projection k ON k.order_id=s.order_id AND k.branch_id=s.branch_id
         WHERE s.branch_id=$1 AND s.business_date=$2::date
         ORDER BY s.sold_at,s.order_id LIMIT ${REALIZATION_ORDERS_MAX + 1}`,
        [branch, date],
      )
    ).rows;
    truncated ||= sales.length > REALIZATION_ORDERS_MAX;
    const versions = new Map<string, number | null>();
    for (const s of sales.slice(0, REALIZATION_ORDERS_MAX)) {
      if (!versions.has(s.release_id))
        versions.set(
          s.release_id,
          (
            await db.query<{ catalog_version: number }>(
              'SELECT catalog_version FROM catalog_menu_deliveries WHERE release_id=$1 AND branch_id=$2',
              [s.release_id, branch],
            )
          ).rows[0]?.catalog_version ?? null,
        );
      const version = versions.get(s.release_id) ?? null;
      const catalog = version === null ? null : await catalogOf(version);
      const parsed = catalog ? posOrderLines(catalog, s.lines) : { lines: [], unknown: 0 };
      orders.push({
        channel: s.sales_channel,
        lines: parsed.lines,
        unknown: catalog ? parsed.unknown : Array.isArray(s.lines) ? s.lines.length : 1,
        catalog,
        cancelled: s.state === 'voided' || BigInt(s.refunded) >= BigInt(s.total_minor),
        started: STARTED.includes(s.kitchen_state ?? ''),
        revenue: s.revenue_kind === 'revenue',
        revenueKind: s.revenue_kind,
        reasons: s.reasons ?? [],
      });
    }
  }
  const cloud = (
    await db.query<{ snapshot: unknown; kitchen_state: string | null; cancelled: boolean }>(
      `SELECT o.snapshot,f.state kitchen_state,
         (SELECT coalesce(sum(e.amount_minor),0) FROM commerce_refund_effects e WHERE e.order_id=o.id) >= c.captured cancelled
       FROM commerce_orders o
       JOIN LATERAL (SELECT min(x.occurred_at) sold_at,sum(x.amount_minor) captured
         FROM commerce_captures x WHERE x.order_id=o.id) c ON c.sold_at IS NOT NULL
       LEFT JOIN cloud_fulfillment_projection f ON f.order_id=o.id
       WHERE o.branch_id=$1 AND o.snapshot->>'channel' IN ('mobile','kiosk')
         AND o.created_at >= (($2::date - 2)::timestamp AT TIME ZONE 'Asia/Almaty')
         AND o.created_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Almaty')
         AND (c.sold_at AT TIME ZONE 'Asia/Almaty')::date = $2::date
       ORDER BY c.sold_at,o.id LIMIT ${REALIZATION_ORDERS_MAX + 1}`,
      [branch, date],
    )
  ).rows;
  truncated ||= cloud.length > REALIZATION_ORDERS_MAX;
  for (const o of cloud.slice(0, REALIZATION_ORDERS_MAX)) {
    const parsed = cloudOrderLines(o.snapshot);
    const catalog = parsed.version === null ? null : await catalogOf(parsed.version);
    orders.push({
      channel: 'hall',
      lines: catalog ? parsed.lines : [],
      unknown: catalog ? 0 : Math.max(parsed.lines.length, 1),
      catalog,
      cancelled: o.cancelled,
      started: STARTED.includes(o.kitchen_state ?? ''),
      revenue: true,
      revenueKind: 'revenue',
      reasons: [],
    });
  }

  // Step 1 and 2: sold positions per channel with their dishes.
  const links = new Map(
    (
      await db.query<{ catalog_key: string; channel: MenuDishChannel; item_id: string }>(
        'SELECT catalog_key,channel,item_id FROM bo_menu_dish_links WHERE branch_id=$1',
        [branch],
      )
    ).rows.map((l) => [`${l.catalog_key}|${l.channel}`, l.item_id]),
  );
  const sold = new Map<string, SoldPosition>();
  // The same positions per class of the order (split): an option keeps the key of its product.
  type SplitSold = SoldPosition & { class: SalesClass; parent_key: string | null };
  const soldSplit = new Map<string, SplitSold>();
  const count = (
    cls: SalesClass,
    channel: MenuDishChannel,
    key: string,
    kind: SoldPosition['kind'],
    name: string,
    product: string,
    quantity: number,
    parent: string | null,
    money?: OrderLine['money'],
  ) => {
    const id = `${key}|${channel}`;
    const p = sold.get(id) ?? {
      channel,
      catalog_key: key,
      kind,
      name_ru: name,
      product_name_ru: product,
      quantity: 0,
      item_id: links.get(id) ?? null,
      sales_minor: '0',
      discount_minor: '0',
    };
    p.quantity += quantity;
    if (money && cls === 'sales') {
      p.sales_minor = (
        BigInt(p.sales_minor ?? '0') +
        BigInt(money.gross_minor) -
        BigInt(money.discount_minor)
      ).toString();
      p.discount_minor = (
        BigInt(p.discount_minor ?? '0') + BigInt(money.discount_minor)
      ).toString();
    }
    sold.set(id, p);
    if (!options.split) return;
    const q = soldSplit.get(`${cls}|${id}`) ?? {
      channel,
      catalog_key: key,
      kind,
      name_ru: name,
      product_name_ru: product,
      quantity: 0,
      item_id: links.get(id) ?? null,
      sales_minor: '0',
      discount_minor: '0',
      class: cls,
      parent_key: parent,
    };
    q.quantity += quantity;
    soldSplit.set(`${cls}|${id}`, q);
  };
  const tally = { orders: 0, excluded: 0, without_revenue: 0, unknown_lines: 0 };
  // «Справочники кассы»: the «со списанием» flags of the newest version the edge applied.
  const writeoff = await appliedRemovalWriteoff(db, branch);
  for (const o of orders) {
    if (o.cancelled && (!o.started || !removalWritesOff(writeoff, o.reasons))) {
      tally.excluded += 1;
      continue;
    }
    tally.orders += 1;
    if (!o.revenue) tally.without_revenue += 1;
    tally.unknown_lines += o.unknown;
    if (!o.catalog) continue;
    const cls = classOf(o);
    for (const line of o.lines) {
      const product = o.catalog.products.get(line.product_id);
      if (!product) {
        tally.unknown_lines += 1;
        continue;
      }
      const kind = product.kind === 'item' ? 'product' : product.kind;
      count(
        cls,
        o.channel,
        product.id,
        kind,
        product.name.ru,
        product.name.ru,
        line.quantity,
        null,
        line.money,
      );
      for (const s of line.selections) {
        const group = product.modifier_groups.find((g) => g.id === s.group_id);
        const option = group?.options.find((v) => v.id === s.option_id);
        if (!group || !option) {
          tally.unknown_lines += 1;
          continue;
        }
        count(
          cls,
          o.channel,
          `${product.id}:${group.id}:${option.id}`,
          'option',
          option.label.ru,
          product.name.ru,
          line.quantity * s.quantity,
          product.id,
        );
      }
    }
  }

  // Step 3 and 4: the nomenclature of the organization on the day.
  const items = (
    await db.query<RealizationItem>(
      `SELECT i.id,i.type,i.name,i.num,u.name unit,i.deleted,i.cooking_place_id FROM bo_nomenclature_items i
       LEFT JOIN bo_nomenclature_refs u ON u.organization_id=i.organization_id AND u.kind='unit' AND u.id=i.unit_id
       WHERE i.organization_id=$1`,
      [org],
    )
  ).rows;
  const chartRows = (
    await db.query<{
      id: string;
      item_id: string;
      date_from: string;
      date_to: string | null;
      assembled_amount: string;
      writeoff_strategy: string;
      writeoff_departments: unknown;
    }>(
      `SELECT id,item_id,to_char(date_from,'YYYY-MM-DD') date_from,to_char(date_to,'YYYY-MM-DD') date_to,
         assembled_amount::text,writeoff_strategy,writeoff_departments
       FROM bo_assembly_charts WHERE organization_id=$1 AND date_from<=$2::date
         AND (date_to IS NULL OR date_to>$2::date)`,
      [org, date],
    )
  ).rows;
  const lines = new Map<string, RealizationChart['lines']>();
  for (const l of (
    await db.query<{ chart_id: string; item_id: string; amount_in: string; store_spec: unknown }>(
      `SELECT l.chart_id,l.item_id,l.amount_in::text,l.store_spec FROM bo_assembly_chart_lines l
       JOIN bo_assembly_charts c ON c.organization_id=l.organization_id AND c.id=l.chart_id
       WHERE l.organization_id=$1 AND c.date_from<=$2::date AND (c.date_to IS NULL OR c.date_to>$2::date)
       ORDER BY l.chart_id,l.position`,
      [org, date],
    )
  ).rows)
    lines.set(l.chart_id, [
      ...(lines.get(l.chart_id) ?? []),
      { item_id: l.item_id, amount_in: l.amount_in, store_spec: l.store_spec },
    ]);
  const charts: RealizationChart[] = chartRows.map((c) => ({ ...c, lines: lines.get(c.id) ?? [] }));
  const typeOf = new Map(items.map((i) => [i.id, i.type]));
  const prices = new Map<string, bigint>();
  for (const p of (
    await db.query<{ item_id: string; operating_cost_minor: string }>(
      `SELECT item_id,operating_cost_minor::text FROM bo_nomenclature_cost_prices
       WHERE organization_id=$1 AND source='iiko'`,
      [org],
    )
  ).rows)
    if (typeOf.get(p.item_id) === 'GOODS')
      prices.set(p.item_id, BigInt(p.operating_cost_minor) * M);
  const departments = (
    await db.query<{ id: string; name: string }>(
      `SELECT id,name FROM bo_nomenclature_refs WHERE organization_id=$1 AND kind='department'
       AND NOT deleted ORDER BY name,id`,
      [org],
    )
  ).rows;
  const department =
    departments.length === 1
      ? departments[0]!
      : (departments.find((d) => d.name.trim().toLowerCase() === b.name.trim().toLowerCase()) ??
        null);

  const order = new Map(MENU_DISH_CHANNELS.map((c, i) => [c, i]));
  const positions = [...sold.values()].sort(
    (x, y) =>
      order.get(x.channel)! - order.get(y.channel)! ||
      x.product_name_ru.localeCompare(y.product_name_ru, 'ru') ||
      Number(x.kind === 'option') - Number(y.kind === 'option') ||
      x.name_ru.localeCompare(y.name_ru, 'ru') ||
      x.catalog_key.localeCompare(y.catalog_key),
  );
  const act = realize({
    date,
    department: department?.id ?? null,
    items,
    charts,
    prices,
    sold: positions,
  });
  let split: RealizationSplit[] | undefined;
  if (options.split) {
    const byId = new Map(items.map((i) => [i.id, i]));
    const list = [...soldSplit.values()].sort(
      (x, y) =>
        SALES_CLASSES.indexOf(x.class) - SALES_CLASSES.indexOf(y.class) ||
        x.channel.localeCompare(y.channel) ||
        x.catalog_key.localeCompare(y.catalog_key),
    );
    const detail = realize({
      date,
      department: department?.id ?? null,
      items,
      charts,
      prices,
      sold: list,
      detail: true,
    });
    split = [];
    list.forEach((p, i) => {
      if (detail.positions[i]!.status !== 'ok' || p.item_id === null) return;
      const parent =
        p.parent_key === null ? null : (links.get(`${p.parent_key}|${p.channel}`) ?? null);
      split!.push({
        class: p.class,
        channel: p.channel,
        catalog_key: p.catalog_key,
        item_id: p.item_id,
        name: byId.get(p.item_id)?.name ?? null,
        place_id:
          byId.get(p.item_id)?.cooking_place_id ??
          (parent === null ? null : (byId.get(parent)?.cooking_place_id ?? null)),
        goods: detail.own![i]!.map((g) => ({
          item_id: g.id,
          type: byId.get(g.id)?.type ?? '',
          kind: g.kind,
          quantity: g.quantity,
        })),
      });
    });
  }
  return {
    schema_version: 1 as const,
    branch_id: branch,
    view: 'nomenclature' as const,
    mode: 'realization' as const,
    as_of: now.toISOString(),
    date,
    department,
    sources: { pos, truncated },
    orders: tally,
    channels: MENU_DISH_CHANNELS,
    ...act,
    ...(split ? { split } : {}),
  };
}
type Realization = {
  schema_version: 1;
  branch_id: string;
  view: 'nomenclature';
  mode: 'realization';
  as_of: string;
  date: string;
  department: { id: string; name: string } | null;
  sources: { pos: boolean; truncated: boolean };
  orders: { orders: number; excluded: number; without_revenue: number; unknown_lines: number };
  channels: typeof MENU_DISH_CHANNELS;
} & Omit<ReturnType<typeof realize>, 'own'>;
