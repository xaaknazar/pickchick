import { z } from 'zod';
import type { DatabaseClient } from '@pickchick/database';
import { BackofficeError as ErrorCode, parse } from './model.js';
import { readItemMenu } from './menu-dishes.js';
import { readStoreGoodsCostPrices } from './store-costing.js';

/**
 * «Номенклатура и техкарты» (owner 30.11.2026 and 01.12.2026: accounting exactly as iiko keeps
 * it; cloud 084, docs/operations/backoffice-nomenclature.md): GET .../ops/nomenclature. Read
 * only; the changes are the commands of nomenclature-edit.ts (owner 02.12.2026).
 *
 * - `{}` or `{date}`: the whole nomenclature of the organization of the branch: the groups, the
 *   reference lists and every item with the card version in force on `date` (Almaty, default
 *   today) and its cost.
 * - `{id, date?}`: one item with every version of its card, the lines with брутто, нетто and
 *   выход and the cost of each line.
 *
 * Cost, as iiko calculates it (checked against iiko's own cost prices of 01.12.2026, all 356
 * cards): a товар costs its price (iiko's cost price of the export while the stock of the back
 * office does not keep it); an item with a card version in force costs the sum of брутто × the
 * cost of each line item, divided by the yield of the card («выход на»); nested заготовки
 * recursively. An item without a version in force and without a price is missing; a card with a
 * missing line is incomplete and shows the cost of the lines it knows, never a guess.
 * Money: whole tiyn per main unit (кг, л, шт, порц), half up; inside the sum costs are kept in
 * millionths of a tiyn and quantities in billionths of the unit.
 */
type Db = Pick<DatabaseClient, 'query'>;
export const NOMENCLATURE_MAX_DEPTH = 12;
const Q = 1_000_000_000n; // quantity scale (numeric(20,9))
const M = 1_000_000n; // micro-tiyn per tiyn
const half = (a: bigint, b: bigint) =>
  a >= 0n ? (2n * a + b) / (2n * b) : -((2n * -a + b) / (2n * b));

/** An exact decimal string as a bigint at `scale` places (extra places are refused). */
export function scaled(value: string, scale: number): bigint {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!m) throw new Error('Invalid decimal');
  const fraction = (m[3] ?? '').replace(/0+$/, '');
  if (fraction.length > scale) throw new Error('Decimal exceeds its scale');
  const n = BigInt(m[2]!) * 10n ** BigInt(scale) + BigInt(fraction.padEnd(scale, '0') || '0');
  return m[1] === '-' ? -n : n;
}
/** A bigint at `scale` places as a decimal string without trailing zeros. */
export function decimalText(value: bigint, scale: number): string {
  const sign = value < 0n ? '-' : '';
  const v = value < 0n ? -value : value;
  const unit = 10n ** BigInt(scale);
  const fraction = (v % unit).toString().padStart(scale, '0').replace(/0+$/, '');
  return `${sign}${v / unit}${fraction ? '.' + fraction : ''}`;
}

export type NomenclatureItem = { id: string; type: string };
export type ChartLine = { item_id: string; amount_in: string };
export type Chart = {
  id: string;
  item_id: string;
  date_from: string;
  date_to: string | null;
  assembled_amount: string;
  lines: ChartLine[];
};
export type CostResult = {
  /** micro-tiyn per main unit; null = missing. */
  unit: bigint | null;
  source: 'chart' | 'price' | null;
  chart_id: string | null;
  missing: Set<string>;
};

/** The card version of `item` in force on `date` (YYYY-MM-DD), or null. */
export function versionOn(charts: Chart[], date: string): Chart | null {
  return (
    charts.find((c) => c.date_from <= date && (c.date_to === null || date < c.date_to)) ?? null
  );
}

/**
 * Cost of every item on `date` (module comment). `prices` are micro-tiyn per main unit (the
 * товар price). Pure.
 */
export function costNomenclature(
  items: NomenclatureItem[],
  charts: Chart[],
  prices: Map<string, bigint>,
  date: string,
) {
  const byItem = new Map<string, Chart[]>();
  for (const c of charts) {
    const list = byItem.get(c.item_id) ?? [];
    list.push(c);
    byItem.set(c.item_id, list);
  }
  for (const list of byItem.values()) list.sort((a, b) => a.date_from.localeCompare(b.date_from));
  const type = new Map(items.map((i) => [i.id, i.type]));
  const memo = new Map<string, CostResult>();
  const cost = (id: string, path: string[]): CostResult => {
    const known = memo.get(id);
    if (known) return known;
    const chart = type.get(id) === 'GOODS' ? null : versionOn(byItem.get(id) ?? [], date);
    let result: CostResult;
    if (chart && !path.includes(id) && path.length < NOMENCLATURE_MAX_DEPTH) {
      const missing = new Set<string>();
      let total = 0n;
      for (const line of chart.lines) {
        const c = cost(line.item_id, [...path, id]);
        if (c.unit === null) missing.add(line.item_id);
        else total += c.unit * scaled(line.amount_in, 9);
        for (const m of c.missing) missing.add(m);
      }
      // total is micro-tiyn × Q; per unit of yield: / (assembled × Q) × Q.
      const assembled = scaled(chart.assembled_amount, 9);
      result = {
        unit: assembled > 0n ? half(total, assembled) : null,
        source: 'chart',
        chart_id: chart.id,
        missing,
      };
    } else {
      const price = prices.get(id);
      result =
        price === undefined
          ? { unit: null, source: null, chart_id: null, missing: new Set() }
          : { unit: price, source: 'price', chart_id: null, missing: new Set() };
    }
    if (path.length === 0 || result.source !== 'chart') memo.set(id, result);
    return result;
  };
  const out = new Map<string, CostResult>();
  for (const i of items) out.set(i.id, cost(i.id, []));
  return { cost: (id: string) => out.get(id) ?? cost(id, []), byItem };
}

const minor = (unit: bigint | null) => (unit === null ? null : half(unit, M).toString());
const Query = z.strictObject({
  id: z.uuid().optional(),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});

/** The 084 relations are installed and readable by this role (one query). */
export async function nomenclatureReady(db: Db) {
  const r = await db.query<{ ok: boolean }>(
    `SELECT bool_and(CASE WHEN to_regclass(t) IS NULL THEN false
       ELSE has_table_privilege(t,'SELECT') END) ok
     FROM unnest($1::text[]) t`,
    [NOMENCLATURE_RELATIONS],
  );
  return r.rows[0]?.ok === true;
}
export const NOMENCLATURE_RELATIONS = [
  'bo_nomenclature_refs',
  'bo_nomenclature_groups',
  'bo_nomenclature_items',
  'bo_assembly_charts',
  'bo_assembly_chart_lines',
  'bo_nomenclature_cost_prices',
  'bo_nomenclature_imports',
];

type ItemRow = {
  id: string;
  type: string;
  name: string;
  num: string;
  code: string;
  group_id: string | null;
  unit_id: string;
  category_id: string | null;
  accounting_category_id: string | null;
  cooking_place_id: string | null;
  sale_price_minor: string;
  unit_weight: string;
  description: string;
  containers: unknown[];
  modifiers: unknown[];
  deleted: boolean;
  tax_category_id: string | null;
  /** updated_at to the microsecond: the edit token of nomenclature-edit.ts. */
  updated_at: string;
  /** Kept by the back office: created or changed here, a later iiko import leaves it. */
  local: boolean;
};

export async function readNomenclature(db: Db, branch: string, input: unknown, now: Date) {
  const q = parse(Query, input ?? {});
  if (!(await nomenclatureReady(db))) throw new ErrorCode('NOT_READY');
  const org = (
    await db.query<{ organization_id: string }>(
      'SELECT organization_id FROM branches WHERE id=$1',
      [branch],
    )
  ).rows[0]?.organization_id;
  if (!org) throw new ErrorCode('NOT_FOUND');
  const date = q.date ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(now);
  const items = (
    await db.query<ItemRow>(
      `SELECT id,type,name,num,code,group_id,unit_id,category_id,accounting_category_id,cooking_place_id,
         sale_price_minor::text,unit_weight::text,description,containers,modifiers,deleted,tax_category_id,
         to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') updated_at,
         source_revision IS NULL local
       FROM bo_nomenclature_items WHERE organization_id=$1 ORDER BY name,id`,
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
      technology: string;
      description: string;
      appearance: string;
      organoleptic: string;
      output_comment: string;
    }>(
      `SELECT id,item_id,to_char(date_from,'YYYY-MM-DD') date_from,to_char(date_to,'YYYY-MM-DD') date_to,
         assembled_amount::text,writeoff_strategy,writeoff_departments,technology,description,appearance,
         organoleptic,output_comment
       FROM bo_assembly_charts WHERE organization_id=$1 ORDER BY item_id,date_from`,
      [org],
    )
  ).rows;
  const lineRows = (
    await db.query<{
      chart_id: string;
      position: number;
      item_id: string;
      amount_in: string;
      amount_middle: string;
      amount_out: string;
      package_count: string;
      store_spec: unknown;
    }>(
      `SELECT chart_id,position,item_id,amount_in::text,amount_middle::text,amount_out::text,
         package_count::text,store_spec
       FROM bo_assembly_chart_lines WHERE organization_id=$1 ORDER BY chart_id,position`,
      [org],
    )
  ).rows;
  const prices = new Map<string, bigint>();
  const iiko = new Map<string, string>();
  for (const p of (
    await db.query<{ item_id: string; operating_cost_minor: string }>(
      `SELECT item_id,operating_cost_minor::text FROM bo_nomenclature_cost_prices
       WHERE organization_id=$1 AND source='iiko'`,
      [org],
    )
  ).rows) {
    iiko.set(p.item_id, p.operating_cost_minor);
    prices.set(p.item_id, BigInt(p.operating_cost_minor) * M);
  }
  const linesOf = new Map<string, typeof lineRows>();
  for (const l of lineRows) {
    const list = linesOf.get(l.chart_id) ?? [];
    list.push(l);
    linesOf.set(l.chart_id, list);
  }
  const charts: Chart[] = chartRows.map((c) => ({
    id: c.id,
    item_id: c.item_id,
    date_from: c.date_from,
    date_to: c.date_to,
    assembled_amount: c.assembled_amount,
    lines: (linesOf.get(c.id) ?? []).map((l) => ({ item_id: l.item_id, amount_in: l.amount_in })),
  }));
  // A товар is priced by the branch's live 090 warehouse average cost when posted documents exist
  // up to `date`, falling back to iiko's exported cost price; a dish without a card has none of
  // its own (iiko's figure is shown aside).
  const storePrices = await readStoreGoodsCostPrices(db, branch, date);
  const goodsPrices = new Map<string, bigint>();
  for (const i of items) {
    if (i.type !== 'GOODS') continue;
    const live = storePrices.get(i.id);
    if (live !== undefined) goodsPrices.set(i.id, live);
    else {
      const fallback = prices.get(i.id);
      if (fallback !== undefined) goodsPrices.set(i.id, fallback);
    }
  }
  const costing = costNomenclature(items, charts, goodsPrices, date);
  const refs = (
    await db.query<{ kind: string; id: string; name: string; full_name: string; deleted: boolean }>(
      `SELECT kind,id,name,full_name,deleted FROM bo_nomenclature_refs WHERE organization_id=$1
       ORDER BY kind,name`,
      [org],
    )
  ).rows;
  const unitName = new Map(refs.filter((r) => r.kind === 'unit').map((r) => [r.id, r.name]));
  const byId = new Map(items.map((i) => [i.id, i]));
  const last = (
    await db.query<{ exported_at: Date; imported_at: Date; source: string }>(
      `SELECT exported_at,imported_at,source FROM bo_nomenclature_imports WHERE organization_id=$1
       ORDER BY imported_at DESC LIMIT 1`,
      [org],
    )
  ).rows[0];
  const base = {
    schema_version: 1 as const,
    branch_id: branch,
    view: 'nomenclature' as const,
    as_of: now.toISOString(),
    date,
    imported: last
      ? {
          source: last.source,
          exported_at: new Date(last.exported_at).toISOString(),
          imported_at: new Date(last.imported_at).toISOString(),
        }
      : null,
  };
  const costOf = (id: string) => {
    const c = costing.cost(id);
    return {
      cost_minor: minor(c.unit),
      cost_source: c.source,
      complete: c.unit !== null && c.missing.size === 0,
      missing: [...c.missing].map((m) => byId.get(m)?.name ?? m).sort(),
    };
  };
  const groups = (
    await db.query<{
      id: string;
      parent_id: string | null;
      name: string;
      num: string;
      deleted: boolean;
    }>(
      `SELECT id,parent_id,name,num,deleted FROM bo_nomenclature_groups WHERE organization_id=$1
       ORDER BY name,id`,
      [org],
    )
  ).rows;
  const groupName = new Map(groups.map((g) => [g.id, g.name]));
  if (q.id) {
    const item = byId.get(q.id);
    if (!item) throw new ErrorCode('NOT_FOUND');
    const versions = chartRows
      .filter((c) => c.item_id === item.id)
      .map((c) => {
        const lines = (linesOf.get(c.id) ?? []).map((l) => {
          const li = byId.get(l.item_id);
          const u = costing.cost(l.item_id);
          return {
            item_id: l.item_id,
            name: li?.name ?? null,
            type: li?.type ?? null,
            unit: li ? (unitName.get(li.unit_id) ?? null) : null,
            deleted: li?.deleted ?? false,
            amount_in: decimalText(scaled(l.amount_in, 9), 9),
            amount_middle: decimalText(scaled(l.amount_middle, 9), 9),
            amount_out: decimalText(scaled(l.amount_out, 9), 9),
            package_count: decimalText(scaled(l.package_count, 9), 9),
            store_spec: l.store_spec ?? null,
            unit_cost_minor: minor(u.unit),
            cost_minor:
              u.unit === null ? null : half(u.unit * scaled(l.amount_in, 9), M * Q).toString(),
          };
        });
        return {
          id: c.id,
          date_from: c.date_from,
          date_to: c.date_to,
          in_force: c.date_from <= date && (c.date_to === null || date < c.date_to),
          assembled_amount: decimalText(scaled(c.assembled_amount, 9), 9),
          writeoff_strategy: c.writeoff_strategy,
          writeoff_departments: c.writeoff_departments ?? null,
          technology: c.technology,
          description: c.description,
          appearance: c.appearance,
          organoleptic: c.organoleptic,
          output_comment: c.output_comment,
          lines,
        };
      });
    const usedIn = new Set(
      charts
        .filter((c) => c.lines.some((l) => l.item_id === item.id))
        .filter((c) => c.date_from <= date && (c.date_to === null || date < c.date_to))
        .map((c) => c.item_id),
    );
    return {
      ...base,
      item: {
        ...itemView(item, unitName),
        unit_id: item.unit_id,
        tax_category_id: item.tax_category_id,
        updated_at: item.updated_at,
        description: item.description,
        unit_weight: decimalText(scaled(item.unit_weight, 9), 9),
        containers: item.containers,
        modifiers: item.modifiers,
        // Names of the modifier groups and modifiers of the scheme (a group or an item of 084).
        modifier_names: Object.fromEntries(
          modifierIds(item.modifiers).map((id) => [
            id,
            byId.get(id)?.name ?? groupName.get(id) ?? null,
          ]),
        ),
        ...costOf(item.id),
        iiko_cost_minor: iiko.get(item.id) ?? null,
      },
      versions,
      used_in: [...usedIn]
        .map((id) => byId.get(id))
        .filter((i): i is ItemRow => Boolean(i))
        .map((i) => ({ id: i.id, name: i.name, type: i.type, deleted: i.deleted }))
        .sort((a, b) => a.name.localeCompare(b.name, 'ru')),
      // «Единое меню» (cloud 086): the products of the branch this dish is in the hall.
      menu: item.type === 'DISH' ? await readItemMenu(db, branch, item.id) : null,
    };
  }
  return {
    ...base,
    groups,
    refs: refs.map((r) => ({ kind: r.kind, id: r.id, name: r.name, deleted: r.deleted })),
    items: items.map((i) => {
      const versions = costing.byItem.get(i.id) ?? [];
      return {
        ...itemView(i, unitName),
        versions: versions.length,
        chart: versionOn(versions, date)?.id ?? null,
        ...costOf(i.id),
        iiko_cost_minor: iiko.get(i.id) ?? null,
      };
    }),
  };
}

function modifierIds(list: unknown[]): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (!v || typeof v !== 'object') return;
    const m = v as Record<string, unknown>;
    if (typeof m['modifier'] === 'string') out.push(m['modifier']);
    if (Array.isArray(m['children'])) m['children'].forEach(walk);
  };
  list.forEach(walk);
  return [...new Set(out)];
}

function itemView(i: ItemRow, unitName: Map<string, string>) {
  return {
    id: i.id,
    type: i.type,
    name: i.name,
    num: i.num,
    code: i.code,
    group_id: i.group_id,
    unit: unitName.get(i.unit_id) ?? null,
    category_id: i.category_id,
    accounting_category_id: i.accounting_category_id,
    cooking_place_id: i.cooking_place_id,
    sale_price_minor: i.sale_price_minor,
    deleted: i.deleted,
    local: i.local,
  };
}
