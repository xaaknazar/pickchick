// «Номенклатура и техкарты» (owner 01.12.2026): a synthetic export in the shape the nomenclature
// page of iikoWeb answers (docs/operations/backoffice-nomenclature.md). Synthetic data only: the
// real export of the owner stays private and is never committed.
export const UNIT = {
  kg: '00000000-0000-4000-8000-000000000001',
  l: '00000000-0000-4000-8000-000000000002',
  pcs: '00000000-0000-4000-8000-000000000003',
  portion: '00000000-0000-4000-8000-000000000004',
};
export const DEPARTMENT = '00000000-0000-4000-8000-0000000000d1';
export const ACCOUNTING = '00000000-0000-4000-8000-0000000000a1';
const KITCHEN = '00000000-0000-4000-8000-0000000000c1';
const id = (n) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
export const G = { kitchen: id(901), semis: id(902), packaging: id(903) };
export const I = {
  fillet: id(1),
  oil: id(2),
  salt: id(3),
  box: id(4),
  old: id(5),
  marinated: id(11),
  fried: id(12),
  vacuum: id(13),
  burger: id(21),
  glovo: id(22),
  sauce: id(31),
  delivery: id(41),
};
const name = (v) => ({ currentResourceId: null, customValue: v, defaultResourceId: null });
const at = (day) => `${day}T00:00:00.000+05:00`;
const OPEN = at('2500-01-01');

const product = (key, type, title, unit, num, extra = {}) => ({
  list: {
    id: I[key],
    num,
    name: name(title),
    type,
    mainUnit: unit,
    parent: extra.parent ?? null,
    deleted: extra.deleted ?? false,
  },
  detail: {
    id: I[key],
    num,
    code: String(Number(num)),
    name: name(title),
    type,
    mainUnit: unit,
    parent: extra.parent ?? null,
    deleted: extra.deleted ?? false,
    accountingCategory: ACCOUNTING,
    category: null,
    taxCategory: null,
    placeType: type === 'DISH' ? KITCHEN : null,
    defaultSalePrice: extra.price ?? 0,
    unitWeight: extra.weight ?? 0,
    description: extra.description ?? null,
    containers: extra.containers ?? [],
    modifiers: extra.modifiers ?? [],
    revision: 100,
    modified: '2026-11-30T12:00:00.000+05:00',
  },
});
const line = (
  n,
  item,
  amountIn,
  amountMiddle = amountIn,
  amountOut = amountMiddle,
  storeSpecification = null,
) => ({
  id: id(5000 + n),
  sortWeight: n,
  product: I[item],
  amountIn,
  amountMiddle,
  amountOut,
  packageCount: 0,
  storeSpecification,
});
const chart = (n, item, from, to, assembledAmount, items, extra = {}) => ({
  id: id(3000 + n),
  revision: 10 + n,
  product: I[item],
  dateFrom: at(from),
  dateTo: to ? at(to) : OPEN,
  assembledAmount,
  writeoffStrategy: extra.strategy ?? 'ASSEMBLE',
  directWriteoffStoreSpecification: extra.departments ?? null,
  productSizeAssemblyStrategy: 'COMMON',
  items,
  technologyDescription: extra.technology ?? '',
  description: '',
  appearance: '',
  organoleptic: '',
  outputComment: '',
});

/** Prices in tenge per main unit (iiko cost prices); cost of the cards on 2026-12-01 below. */
export const EXPECTED_ON_1201 = {
  marinated: '200100', // 1 kg fillet 2000 + 0.01 kg salt 100 = 2001.00 ₸
  fried: '25362', // 0.12 kg marinated 240.12 + 0.015 l oil 13.50 = 253.62 ₸
  burger: '30362', // fried 253.62 + box 50 = 303.62 ₸
  glovo: '35362', // burger 303.62 + box 50 = 353.62 ₸
  sauce: '2700', // 0.03 l oil = 27.00 ₸
  vacuum: '200000', // 1 kg fillet = 2000.00 ₸
};
/** On 2026-11-15 the older card of the marinated fillet is in force. */
export const EXPECTED_ON_1115 = {
  marinated: '220005', // 1.1 kg fillet 2200 + 0.0005 kg salt 0.05 = 2200.05 ₸
  fried: '27751', // 0.12 × 2200.05 = 264.006 + 13.50 = 277.506 -> 277.51 ₸
};

export function syntheticIikoExport() {
  const products = [
    product('fillet', 'GOODS', 'С* Синтетическое филе', UNIT.kg, '00001', { parent: G.kitchen }),
    product('oil', 'GOODS', 'С* Синтетическое масло', UNIT.l, '00002', {
      parent: G.kitchen,
      containers: [
        {
          id: id(7001),
          name: 'Канистра 5 л',
          num: '1',
          count: 5,
          fullContainerWeight: 4.7,
          deleted: false,
        },
      ],
    }),
    product('salt', 'GOODS', 'С* Синтетическая соль', UNIT.kg, '00003', { parent: G.kitchen }),
    product('box', 'GOODS', 'У* Синтетическая коробка', UNIT.pcs, '00004', { parent: G.packaging }),
    product('old', 'GOODS', 'С* Синтетическое старое', UNIT.kg, '00005', { deleted: true }),
    product('marinated', 'PREPARED', 'П* Синтетическое филе маринованное', UNIT.kg, '00011', {
      parent: G.semis,
    }),
    product('fried', 'PREPARED', 'Б* Синтетическое филе жареное', UNIT.pcs, '00012', {
      parent: G.semis,
    }),
    product('vacuum', 'PREPARED', 'Упак Синтетическое филе ВУ', UNIT.kg, '00013', {
      parent: G.semis,
    }),
    product('burger', 'DISH', 'Синтетический бургер', UNIT.portion, '00021', {
      parent: G.kitchen,
      price: 2500,
      weight: 0.25,
      description: 'Синтетическое описание',
      modifiers: [
        {
          modifier: G.kitchen,
          minimumAmount: 0,
          maximumAmount: 1,
          defaultAmount: 0,
          freeOfChargeAmount: 0,
          required: false,
          childModifiers: [
            {
              modifier: I.sauce,
              minimumAmount: 0,
              maximumAmount: 1,
              defaultAmount: 0,
              freeOfChargeAmount: 1,
              required: false,
              childModifiers: null,
            },
          ],
        },
      ],
    }),
    product('glovo', 'DISH', 'Д Синтетический бургер', UNIT.portion, '00022', {
      parent: G.kitchen,
      price: 2900,
    }),
    product('sauce', 'MODIFIER', 'Синтетический соус', UNIT.portion, '00031', {
      parent: G.kitchen,
      price: 200,
    }),
    product('delivery', 'SERVICE', 'Синтетическая доставка', UNIT.portion, '00041'),
  ];
  const charts = {
    [I.marinated]: [
      chart(
        2,
        'marinated',
        '2026-12-01',
        null,
        1,
        [line(1, 'fillet', 1, 0.95, 0.95), line(2, 'salt', 0.01)],
        {
          technology: 'Синтетическая технология',
        },
      ),
      chart(1, 'marinated', '2026-11-01', '2026-12-01', 1, [
        line(3, 'fillet', 1.1),
        line(4, 'salt', 0.0005),
      ]),
    ],
    [I.fried]: [
      chart(3, 'fried', '2026-11-01', null, 1, [
        line(5, 'marinated', 0.12, 0.11, 0.1),
        line(6, 'oil', 0.015),
      ]),
    ],
    [I.vacuum]: [
      chart(
        4,
        'vacuum',
        '2026-11-01',
        null,
        1,
        [line(7, 'fillet', 1, 1, 1, { departments: [], inverse: true })],
        {
          strategy: 'DIRECT',
          departments: { departments: [DEPARTMENT], inverse: false },
        },
      ),
    ],
    [I.burger]: [
      chart(5, 'burger', '2026-11-01', null, 1, [line(8, 'fried', 1), line(9, 'box', 1, 0, 0)]),
    ],
    [I.glovo]: [
      chart(6, 'glovo', '2026-11-14', null, 1, [line(10, 'burger', 1), line(11, 'box', 1, 0, 0)]),
    ],
    [I.sauce]: [chart(7, 'sauce', '2026-11-01', null, 2, [line(12, 'oil', 0.06)])],
  };
  const cost = (key, value) => ({
    product: I[key],
    operatingCost: value,
    ingredientWiseLastCost: 0,
    ingredientWiseSlidingCost: 0,
    slidingAverageCost: value,
  });
  return {
    exported_at: '2026-12-01T09:08:08.623Z',
    source: 'synthetic.iikoweb.ru',
    products: products.map((p) => p.list),
    groups: [
      { id: G.kitchen, name: name('Синтетическая кухня'), num: '01', parent: null, deleted: false },
      {
        id: G.semis,
        name: name('Синтетические заготовки'),
        num: '02',
        parent: G.kitchen,
        deleted: false,
      },
      {
        id: G.packaging,
        name: name('Синтетическая упаковка'),
        num: '03',
        parent: null,
        deleted: false,
      },
    ],
    entities: {
      MeasureUnit: [
        { id: UNIT.kg, name: 'кг', fullName: 'килограмм', code: '166', isDeleted: false },
        { id: UNIT.l, name: 'л', fullName: 'литр', code: '112', isDeleted: false },
        { id: UNIT.pcs, name: 'шт', fullName: 'штука', code: '796', isDeleted: false },
        { id: UNIT.portion, name: 'порц', fullName: 'порция', code: null, isDeleted: false },
      ],
      ProductCategory: [],
      AccountingCategory: [{ id: ACCOUNTING, name: 'Товар', code: '1', isDeleted: false }],
      TaxCategory: [],
      CookingPlaceType: [{ id: KITCHEN, name: 'Кухня', isDeleted: false }],
    },
    stores: [
      {
        iikoUuid: '00000000-0000-4000-8000-0000000000e0',
        parentId: null,
        type: 'CORPORATION',
        name: 'Синтетическая корпорация',
        code: null,
        deleted: false,
      },
      {
        iikoUuid: DEPARTMENT,
        parentId: null,
        type: 'DEPARTMENT',
        name: 'Синтетическая точка',
        code: '01',
        deleted: false,
      },
      {
        iikoUuid: '00000000-0000-4000-8000-0000000000f1',
        parentId: DEPARTMENT,
        type: 'STORAGE',
        name: 'Синтетический склад',
        code: null,
        deleted: false,
      },
    ],
    details: Object.fromEntries(products.map((p) => [p.detail.id, p.detail])),
    charts,
    cost_prices: {
      error: false,
      data: [
        cost('fillet', 2000),
        cost('oil', 900),
        cost('salt', 100),
        cost('box', 50),
        cost('marinated', 2001),
        cost('fried', 253.62),
        cost('burger', 303.62),
        cost('glovo', 353.62),
        cost('sauce', 27),
        cost('vacuum', 2000),
      ],
    },
  };
}
