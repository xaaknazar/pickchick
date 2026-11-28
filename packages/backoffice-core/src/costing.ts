import type { DatabaseClient } from '@pickchick/database';
import { PRICE_UNIT_FACTOR, type SupplierPriceUnit } from './supply.js';
import { columnReadable, lastPurchases, type LastPurchase } from './stock-reports.js';
import { readable } from './stops.js';

/**
 * Калькуляционная карта (owner 28.11.2026, бухгалтер-калькулятор; BACKOFFICE_CALCULATOR_ENABLED):
 * GET .../ops/costing. Every recipe (техкарта) with the cost of its yield and every ingredient with
 * the unit cost the card used, from tables the API role already reads. Read only.
 *
 * Unit cost of an ingredient (tiyn per accounting unit: g, ml, pcs), the first that exists:
 * 1. `recipe`  - the ingredient is the output of a recipe: that recipe's cost / its yield (nested
 *                recipes up to MAX_DEPTH levels; a cycle or a deeper chain is `missing`);
 * 2. `average` - the stock balance: value / quantity at average cost, as the stock holds it;
 * 3. `purchase` - the last receipt line with a value that was not reversed;
 * 4. `supplier` - the newest supplier price valid today (the cheapest of that day), with supply.
 * Without any the line is `missing`: the recipe shows the cost of the lines it knows and lists the
 * missing ones, never a guess. Money is whole tiyn, half up, once per recipe.
 *
 * A menu recipe (no output ingredient) carries `menu`: the dish name and its own-channel price
 * from the branch's published menu, or null when the dish is not on it (or the menu is not
 * readable). Food cost % and markup are the page's arithmetic over these two numbers.
 */
export const COSTING_MAX_DEPTH = 6;
/** Unit costs are kept in millionths of a tiyn so that grams of an expensive item do not vanish. */
const SCALE = 1_000_000n;
type Db = Pick<DatabaseClient, 'query'>;
export type CostSource = 'recipe' | 'average' | 'purchase' | 'supplier';
export type CostingIngredient = {
  id: string;
  name: string;
  unit: string;
  quantity: bigint;
  value_minor: bigint;
  purchase?: { quantity: bigint; value_minor: bigint } | null;
  supplier?: { price_minor: bigint; unit: SupplierPriceUnit } | null;
};
export type CostingRecipe = {
  id: string;
  name: string;
  product_id: string;
  output_ingredient_id: string | null;
  yield_quantity: bigint;
  lines: { ingredient_id: string; quantity: bigint }[];
};
const half = (a: bigint, b: bigint) =>
  a >= 0n ? (2n * a + b) / (2n * b) : -((2n * -a + b) / (2n * b));

/** Scaled unit cost of the stock sources of one ingredient (no recipe), or null. */
function stockUnit(i: CostingIngredient): { unit: bigint; source: CostSource } | null {
  if (i.quantity > 0n && i.value_minor > 0n)
    return { unit: half(i.value_minor * SCALE, i.quantity), source: 'average' };
  if (i.purchase && i.purchase.quantity > 0n && i.purchase.value_minor > 0n)
    return { unit: half(i.purchase.value_minor * SCALE, i.purchase.quantity), source: 'purchase' };
  if (i.supplier)
    return {
      unit: half(i.supplier.price_minor * SCALE, PRICE_UNIT_FACTOR[i.supplier.unit]),
      source: 'supplier',
    };
  return null;
}

export function costRecipes(ingredients: CostingIngredient[], recipes: CostingRecipe[]) {
  const byIngredient = new Map(ingredients.map((i) => [i.id, i]));
  const producer = new Map<string, CostingRecipe>();
  for (const r of recipes)
    if (r.output_ingredient_id && !producer.has(r.output_ingredient_id))
      producer.set(r.output_ingredient_id, r);
  type Total = { scaled: bigint; missing: Set<string> };
  const totals = new Map<string, Total>();
  const total = (r: CostingRecipe, path: string[]): Total => {
    const known = totals.get(r.id);
    if (known) return known;
    const missing = new Set<string>();
    let scaled = 0n;
    for (const line of r.lines) {
      const unit = unitCost(line.ingredient_id, [...path, r.id]);
      if (!unit) missing.add(line.ingredient_id);
      else {
        scaled += unit.unit * line.quantity;
        for (const m of unit.missing) missing.add(m);
      }
    }
    const result = { scaled, missing };
    totals.set(r.id, result);
    return result;
  };
  const unitCost = (
    id: string,
    path: string[],
  ): { unit: bigint; source: CostSource; missing: Set<string> } | null => {
    const made = producer.get(id);
    if (made && !path.includes(made.id) && path.length < COSTING_MAX_DEPTH) {
      const t = total(made, path);
      if (t.missing.size === 0 || t.scaled > 0n)
        return { unit: t.scaled / made.yield_quantity, source: 'recipe', missing: t.missing };
    }
    const i = byIngredient.get(id);
    const own = i ? stockUnit(i) : null;
    return own ? { ...own, missing: new Set() } : null;
  };
  const unitCosts = ingredients.map((i) => {
    const u = unitCost(i.id, []);
    return {
      ingredient_id: i.id,
      name: i.name,
      unit: i.unit,
      source: u?.source ?? null,
      // Tiyn per 1000 accounting units (1 kg, 1 l or 1000 pcs) keeps two decimals readable.
      cost_per_1000_minor: u ? half(u.unit * 1000n, SCALE).toString() : null,
    };
  });
  const cards = recipes.map((r) => {
    const t = total(r, []);
    const lines = r.lines.map((line) => {
      const u = unitCost(line.ingredient_id, [r.id]);
      return {
        ingredient_id: line.ingredient_id,
        name: byIngredient.get(line.ingredient_id)?.name ?? null,
        unit: byIngredient.get(line.ingredient_id)?.unit ?? null,
        quantity: line.quantity.toString(),
        source: u?.source ?? null,
        cost_minor: u ? half(u.unit * line.quantity, SCALE).toString() : null,
      };
    });
    return {
      recipe_id: r.id,
      name: r.name,
      product_id: r.product_id,
      output_ingredient_id: r.output_ingredient_id,
      yield_quantity: r.yield_quantity.toString(),
      cost_minor: half(t.scaled, SCALE).toString(),
      complete: t.missing.size === 0,
      missing: [...t.missing].map((id) => byIngredient.get(id)?.name ?? id).sort(),
      lines,
    };
  });
  return { ingredients: unitCosts, recipes: cards };
}

const big = (v: unknown) => (/^-?\d+$/.test(String(v ?? '')) ? BigInt(String(v)) : 0n);

export async function readCosting(db: Db, branch: string, now: Date) {
  const rows = (
    await db.query<{
      id: string;
      kind: 'ingredient' | 'recipe';
      payload: Record<string, unknown>;
      quantity: string | null;
      value_minor: string | null;
    }>(
      `SELECT r.id,r.kind,r.payload,b.quantity::text,b.value_minor::text FROM bo_records r
       LEFT JOIN bo_stock_balances b ON r.kind='ingredient' AND b.branch_id=r.branch_id AND b.ingredient_id=r.id
       WHERE r.branch_id=$1 AND r.kind IN ('ingredient','recipe') ORDER BY r.payload->>'name',r.id`,
      [branch],
    )
  ).rows;
  const reversals = await columnReadable(db, 'bo_stock_documents', 'reverses_document_id');
  const purchases: Map<string, LastPurchase> = await lastPurchases(db, branch, reversals);
  const supplier = new Map<string, { price_minor: bigint; unit: SupplierPriceUnit }>();
  if (
    (await columnReadable(db, 'bo_supplier_prices', 'price_minor')) &&
    (await columnReadable(db, 'bo_suppliers', 'active'))
  ) {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(now);
    for (const p of (
      await db.query<{ ingredient_id: string; unit: SupplierPriceUnit; price_minor: string }>(
        `SELECT DISTINCT ON (p.ingredient_id) p.ingredient_id,p.unit,p.price_minor::text
         FROM bo_supplier_prices p JOIN bo_suppliers s ON s.id=p.supplier_id AND s.branch_id=p.branch_id
         WHERE p.branch_id=$1 AND p.valid_from<=$2::date AND s.active
         ORDER BY p.ingredient_id,p.valid_from DESC,
           p.price_minor::numeric / CASE p.unit WHEN 'kg' THEN 1000 WHEN 'l' THEN 1000 ELSE 1 END`,
        [branch, day],
      )
    ).rows)
      supplier.set(p.ingredient_id, { price_minor: BigInt(p.price_minor), unit: p.unit });
  }
  const ingredients: CostingIngredient[] = rows
    .filter((r) => r.kind === 'ingredient')
    .map((r) => {
      const p = purchases.get(r.id);
      return {
        id: r.id,
        name: String(r.payload['name'] ?? ''),
        unit: String(r.payload['unit'] ?? ''),
        quantity: big(r.quantity),
        value_minor: big(r.value_minor),
        purchase: p ? { quantity: big(p.quantity), value_minor: big(p.value_minor) } : null,
        supplier: supplier.get(r.id) ?? null,
      };
    });
  const recipes: CostingRecipe[] = rows
    .filter((r) => r.kind === 'recipe')
    .map((r) => ({
      id: r.id,
      name: String(r.payload['name'] ?? ''),
      product_id: String(r.payload['product_id'] ?? ''),
      output_ingredient_id:
        typeof r.payload['output_ingredient_id'] === 'string'
          ? (r.payload['output_ingredient_id'] as string)
          : null,
      yield_quantity: big(r.payload['yield_quantity']) > 0n ? big(r.payload['yield_quantity']) : 1n,
      lines: Array.isArray(r.payload['lines'])
        ? (r.payload['lines'] as Record<string, unknown>[]).map((l) => ({
            ingredient_id: String(l['ingredient_id'] ?? ''),
            quantity: big(l['quantity']),
          }))
        : [],
    }));
  const menu = new Map<string, { name: string; price_minor: string }>();
  if ((await readable(db, 'catalog_branch_heads')) && (await readable(db, 'catalog_publications')))
    for (const p of (
      await db.query<{ id: string | null; name: string | null; price_minor: string | null }>(
        `SELECT x->>'id' id,COALESCE(x->'name'->>'ru',x->>'id') name,x->>'price_minor' price_minor
         FROM catalog_branch_heads h
         JOIN catalog_publications p ON p.branch_id=h.branch_id AND p.version=h.published_version
         CROSS JOIN LATERAL jsonb_array_elements(CASE jsonb_typeof(p.payload->'products')
           WHEN 'array' THEN p.payload->'products' ELSE '[]'::jsonb END) x
         WHERE h.branch_id=$1`,
        [branch],
      )
    ).rows)
      if (p.id && p.price_minor !== null && /^\d+$/.test(p.price_minor) && !menu.has(p.id))
        menu.set(p.id, { name: p.name ?? p.id, price_minor: p.price_minor });
  const costed = costRecipes(ingredients, recipes);
  return {
    schema_version: 1 as const,
    branch_id: branch,
    view: 'costing' as const,
    as_of: now.toISOString(),
    ingredients: costed.ingredients,
    recipes: costed.recipes.map((r) => ({
      ...r,
      menu: r.output_ingredient_id === null ? (menu.get(r.product_id) ?? null) : null,
    })),
  };
}
