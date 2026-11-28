/**
 * «Калькуляция» of the cabinet (owner 28.11.2026, бухгалтер-калькулятор): pure helpers over GET
 * .../ops/costing (packages/backoffice-core/src/costing.ts). Used only while GET branches/:id
 * reports capabilities.costing (BACKOFFICE_CALCULATOR_ENABLED) and the role reads the money.
 * Money is whole tiyn as strings; every percentage is one decimal, half up.
 */
type Data = Record<string, unknown>;
const isObject = (v: unknown): v is Data =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const whole = (v: unknown): v is string => typeof v === 'string' && /^-?(0|[1-9][0-9]*)$/.test(v);
function invalid(): never {
  throw new Error('INVALID_RESPONSE');
}

export type CostSource = 'recipe' | 'average' | 'purchase' | 'supplier';
export type CostingLine = {
  ingredient_id: string;
  name: string | null;
  unit: string | null;
  quantity: string;
  source: CostSource | null;
  cost_minor: string | null;
};
export type CostingRecipe = {
  recipe_id: string;
  name: string;
  product_id: string;
  output_ingredient_id: string | null;
  yield_quantity: string;
  cost_minor: string;
  complete: boolean;
  missing: string[];
  lines: CostingLine[];
  menu: { name: string; price_minor: string } | null;
};
export type CostingIngredient = {
  ingredient_id: string;
  name: string;
  unit: string;
  source: CostSource | null;
  cost_per_1000_minor: string | null;
};
export type CostingView = {
  as_of: string;
  ingredients: CostingIngredient[];
  recipes: CostingRecipe[];
};

/** The costing card answers on this server (BACKOFFICE_CALCULATOR_ENABLED). */
export const costingAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Data)['costing'] === true,
  );

const SOURCES = ['recipe', 'average', 'purchase', 'supplier'];
const source = (v: unknown) => v === null || SOURCES.includes(String(v));

/** GET .../ops/costing of this branch, checked before the page trusts it. */
export function costingView(value: unknown, branch: string): CostingView {
  if (
    !isObject(value) ||
    value['view'] !== 'costing' ||
    value['branch_id'] !== branch ||
    typeof value['as_of'] !== 'string' ||
    !Array.isArray(value['recipes']) ||
    !Array.isArray(value['ingredients'])
  )
    invalid();
  for (const r of value['recipes'] as unknown[]) {
    if (
      !isObject(r) ||
      typeof r['recipe_id'] !== 'string' ||
      typeof r['name'] !== 'string' ||
      !whole(r['yield_quantity']) ||
      !whole(r['cost_minor']) ||
      typeof r['complete'] !== 'boolean' ||
      !Array.isArray(r['missing']) ||
      !Array.isArray(r['lines']) ||
      !(r['menu'] === null || (isObject(r['menu']) && whole(r['menu']['price_minor'])))
    )
      invalid();
    for (const l of r['lines'] as unknown[])
      if (
        !isObject(l) ||
        !whole(l['quantity']) ||
        !source(l['source']) ||
        !(l['cost_minor'] === null || whole(l['cost_minor']))
      )
        invalid();
  }
  for (const i of value['ingredients'] as unknown[])
    if (
      !isObject(i) ||
      typeof i['ingredient_id'] !== 'string' ||
      !source(i['source']) ||
      !(i['cost_per_1000_minor'] === null || whole(i['cost_per_1000_minor']))
    )
      invalid();
  return value as unknown as CostingView;
}

export const SOURCE_LABELS: Record<CostSource, string> = {
  recipe: 'по техкарте заготовки',
  average: 'средняя себестоимость',
  purchase: 'последняя закупка',
  supplier: 'прайс поставщика',
};
export const sourceLabel = (s: CostSource | null) => (s ? SOURCE_LABELS[s] : 'нет цены');

const half = (a: bigint, b: bigint) =>
  a >= 0n ? (2n * a + b) / (2n * b) : -((2n * -a + b) / (2n * b));
/** a / b as a percentage with one decimal, «31,5 %». */
function percent(a: bigint, b: bigint) {
  const tenths = half(a * 1000n, b);
  const sign = tenths < 0n ? '-' : '';
  const t = tenths < 0n ? -tenths : tenths;
  return `${sign}${t / 10n},${t % 10n} %`;
}
const unitWords: Record<string, string> = { g: 'кг', ml: 'л', pcs: 'шт' };

export type CostingRow = {
  recipe_id: string;
  name: string;
  /** «Блюдо» (on the menu or meant for it) or «Заготовка» (its own output ingredient). */
  kind: 'Блюдо' | 'Заготовка';
  /** «1 порц.», «2 кг», «20 шт». */
  yield_text: string;
  /** Cost of the whole yield, tiyn. */
  cost_minor: string;
  /** Cost of one portion (dish) or of 1 kg / 1 l / 1 pcs (semi-finished), tiyn. */
  unit_cost_minor: string;
  /** «за порцию», «за 1 кг». */
  unit_text: string;
  price_minor: string | null;
  food_cost: string | null;
  markup: string | null;
  complete: boolean;
  missing: string[];
};

/**
 * One row per recipe: dishes first, then semi-finished goods, by name. A dish without a published
 * price keeps its cost and shows no food cost; an incomplete recipe still shows the lines it knows.
 */
export function costingRows(view: CostingView, outputUnit: (id: string) => string | null) {
  const rows: CostingRow[] = view.recipes.map((r) => {
    const yieldQ = BigInt(r.yield_quantity) > 0n ? BigInt(r.yield_quantity) : 1n;
    const cost = BigInt(r.cost_minor);
    const dish = r.output_ingredient_id === null;
    const unit = dish ? null : outputUnit(r.output_ingredient_id!);
    const perThousand = unit === 'g' || unit === 'ml';
    const unitCost = perThousand ? half(cost * 1000n, yieldQ) : half(cost, yieldQ);
    const price = dish && r.menu ? BigInt(r.menu.price_minor) : null;
    const yieldText = dish
      ? `${yieldQ} порц.`
      : perThousand
        ? `${(Number(yieldQ) / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 3 })} ${unitWords[unit!]}`
        : `${yieldQ} ${unitWords[unit ?? 'pcs'] ?? 'шт'}`;
    return {
      recipe_id: r.recipe_id,
      name: r.menu && r.menu.name !== r.name ? `${r.name} (${r.menu.name})` : r.name,
      kind: dish ? 'Блюдо' : 'Заготовка',
      yield_text: yieldText,
      cost_minor: cost.toString(),
      unit_cost_minor: unitCost.toString(),
      unit_text: dish ? 'за порцию' : perThousand ? `за 1 ${unitWords[unit!]}` : 'за 1 шт',
      price_minor: price === null ? null : price.toString(),
      food_cost: price !== null && price > 0n ? percent(unitCost, price) : null,
      markup: price !== null && unitCost > 0n ? percent(price - unitCost, unitCost) : null,
      complete: r.complete,
      missing: r.missing,
    };
  });
  return rows.sort(
    (a, b) =>
      (a.kind === b.kind ? 0 : a.kind === 'Блюдо' ? -1 : 1) || a.name.localeCompare(b.name, 'ru'),
  );
}

/** Totals for the note above the table. */
export function costingSummary(rows: CostingRow[]) {
  const dishes = rows.filter((r) => r.kind === 'Блюдо');
  return {
    dishes: dishes.length,
    semis: rows.length - dishes.length,
    incomplete: rows.filter((r) => !r.complete).length,
    unpriced: dishes.filter((r) => r.price_minor === null).length,
  };
}

const csvMoney = (minor: string | null) => {
  if (minor === null) return '';
  const n = BigInt(minor),
    a = n < 0n ? -n : n;
  return `${n < 0n ? '-' : ''}${a / 100n},${(a % 100n).toString().padStart(2, '0')}`;
};
/** CSV rows (the cabinet format: «;», amounts in tenge with a comma). */
export function costingCsv(rows: CostingRow[]): string[][] {
  return [
    [
      'Техкарта',
      'Тип',
      'Выход',
      'Себестоимость выхода, ₸',
      'Себестоимость единицы, ₸',
      'Единица',
      'Цена в меню, ₸',
      'Фудкост',
      'Наценка',
      'Нет цены у',
    ],
    ...rows.map((r) => [
      r.name,
      r.kind,
      r.yield_text,
      csvMoney(r.cost_minor),
      csvMoney(r.unit_cost_minor),
      r.unit_text,
      csvMoney(r.price_minor),
      r.food_cost ?? '',
      r.markup ?? '',
      r.missing.join(', '),
    ]),
  ];
}
