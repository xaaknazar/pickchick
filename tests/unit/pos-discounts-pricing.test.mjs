// «Скидки на кассе» (edge 032, docs/operations/backoffice-pos-discounts.md steps 1-8): validation,
// percent rounding up to whole tenge, caps, scope by menu source ids and the largest-remainder
// distribution of the discounts the edge prices in checkout/quotes. Pure functions, no database.
import assert from 'node:assert/strict';
import test from 'node:test';
import { QuoteSchema } from '@pickchick/contracts';
import {
  OrderError,
  chosenDiscounts,
  discountApprovalSubject,
  distributeTenge,
  lineInScope,
  priceCart,
  priceDiscounts,
} from '@pickchick/local-orders';

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const name = (ru) => ({ ru, kk: ru });
const CATEGORY_MEALS = id(901),
  CATEGORY_DRINKS = id(902);
const item = (n, price, category, source_id) => ({
  product_id: id(100 + n),
  variant_id: id(200 + n),
  category_id: category,
  name: name(`Блюдо ${n}`),
  price_minor: price,
  currency: 'KZT',
  ...(source_id ? { source_id } : {}),
});
const menu = {
  schema_version: 1,
  release_id: id(1),
  branch_id: id(2),
  version: 3,
  published_at: '2026-12-04T00:00:00.000Z',
  items: [
    {
      ...item(1, '250000', CATEGORY_MEALS, 'pick-meal'),
      aggregator_prices_minor: { glovo: '290000' },
    },
    item(2, '100000', CATEGORY_MEALS, 'fingers'),
    item(3, '50000', CATEGORY_DRINKS, 'cola'),
    item(4, '33300', CATEGORY_DRINKS),
  ],
  categories: [
    { id: CATEGORY_MEALS, source_id: 'meals', name: name('Блюда'), sort_order: 0 },
    { id: CATEGORY_DRINKS, source_id: 'drinks', name: name('Напитки'), sort_order: 1 },
  ],
};
const cart = (lines) => ({
  release_id: menu.release_id,
  service_mode: 'takeaway',
  items: lines.map(([n, quantity]) => ({ variant_id: id(200 + n), quantity })),
});
const always = { start_at: null, end_at: null, weekdays: [1, 2, 3, 4, 5, 6, 7], hours: [] };
const discount = (n, patch = {}) => ({
  id: id(500 + n),
  revision: 1,
  name: `Скидка ${n}`,
  receipt_name: null,
  kind: 'percent',
  percent_bp: 1000,
  value_minor: null,
  min_order_minor: null,
  scope: { categories: [], products: [] },
  channels: ['hall', 'yandex_eda', 'glovo'],
  schedule: always,
  requires_manager_pin: false,
  combinable: true,
  ...patch,
});
// Friday 04.12.2026 13:30 Almaty.
const at = new Date('2026-12-04T08:30:00Z');
const code = (expected) => (error) => error instanceof OrderError && error.code === expected;
/** The whole pricing of the edge (without the approval): returns the quote money. */
const price = (lines, available, choices, channel = 'hall') => {
  const priced = priceCart(menu, cart(lines), channel);
  const chosen = chosenDiscounts(menu, priced, { choices, available, channel, at });
  return { ...priced, ...priceDiscounts(menu, priced, chosen, choices) };
};
const quote = (priced) =>
  QuoteSchema.parse({
    quote_id: id(3),
    branch_id: menu.branch_id,
    release_id: menu.release_id,
    menu_version: menu.version,
    service_mode: 'takeaway',
    channel: 'pos',
    ...priced,
    created_at: at.toISOString(),
    expires_at: new Date(at.getTime() + 300000).toISOString(),
  });

test('a percent of the whole order is rounded up to whole tenge and spread by largest remainder', () => {
  // 2 × 2 500 + 1 000 + 333 = 6 333 ₸; 10 % = 633,3 ₸ -> 634 ₸ in favour of the guest.
  const result = price(
    [
      [1, 2],
      [2, 1],
      [4, 1],
    ],
    [discount(1)],
    [{ discount_id: id(501) }],
  );
  assert.equal(result.subtotal_minor, '633300');
  assert.equal(result.discount_minor, '63400');
  assert.equal(result.total_minor, '569900');
  // 634 ₸ over 5 000 / 1 000 / 333: 500.55 / 100.11 / 33.33 -> 500 / 100 / 33, the rest (1) to the
  // largest remainder (the first line, 0.55).
  assert.deepEqual(
    result.lines.map((line) => line.discount_minor),
    ['50100', '10000', '3300'],
  );
  assert.deepEqual(result.discounts, [
    {
      discount_id: id(501),
      revision: 1,
      name: 'Скидка 1',
      receipt_name: null,
      kind: 'percent',
      amount_minor: '63400',
    },
  ]);
  assert.ok(quote(result));
});

test('scope: products by menu source id, categories by category source id; other lines keep no key', () => {
  const fingers = discount(1, {
    percent_bp: 1500,
    scope: { categories: [], products: ['fingers'] },
  });
  const result = price(
    [
      [1, 1],
      [2, 2],
      [3, 1],
    ],
    [fingers],
    [{ discount_id: fingers.id }],
  );
  // 15 % of 2 000 ₸ = 300 ₸, all on the fingers line.
  assert.equal(result.discount_minor, '30000');
  assert.deepEqual(
    result.lines.map((line) => line.discount_minor),
    [undefined, '30000', undefined],
  );
  assert.ok(!('discount_minor' in result.lines[0]));
  const drinks = discount(2, { scope: { categories: ['drinks'], products: [] } });
  assert.equal(lineInScope(drinks, menu, { variant_id: id(203) }), true);
  assert.equal(lineInScope(drinks, menu, { variant_id: id(204) }), true, 'no source_id of its own');
  assert.equal(lineInScope(drinks, menu, { variant_id: id(201) }), false);
  // No line of the order in scope: not applicable.
  assert.throws(
    () => price([[1, 1]], [drinks], [{ discount_id: drinks.id }]),
    code('DISCOUNT_NOT_APPLICABLE'),
  );
});

test('two discounts in the cashier order: each from the gross base, distributed on what is left', () => {
  const meals = discount(1, {
    percent_bp: 5000,
    scope: { categories: ['meals'], products: [] },
  });
  const fixed = discount(2, { kind: 'amount', percent_bp: null, value_minor: '200000' });
  const result = price(
    [
      [1, 1],
      [3, 1],
    ],
    [meals, fixed],
    [{ discount_id: meals.id }, { discount_id: fixed.id }],
  );
  // 50 % of 2 500 = 1 250 on the meal; 2 000 ₸ is capped to what is left: 1 250 + 500 = 1 750.
  assert.deepEqual(
    result.discounts.map((d) => d.amount_minor),
    ['125000', '175000'],
    'the fixed amount is capped by the 1 750 ₸ the lines still hold',
  );
  assert.deepEqual(
    result.lines.map((line) => line.discount_minor),
    ['250000', '50000'],
  );
  assert.equal(result.total_minor, '0');
  // In the other order the fixed amount takes its share first, the percent still from 2 500.
  const reversed = price(
    [
      [1, 1],
      [3, 1],
    ],
    [meals, fixed],
    [{ discount_id: fixed.id }, { discount_id: meals.id }],
  );
  // 2 000 over 2 500 / 500: 1 666.67 / 333.33 -> 1 667 / 333; the meal keeps 833 ₸, the 50 %
  // (1 250 ₸ of the gross 2 500) is capped to it.
  assert.deepEqual(
    reversed.discounts.map((d) => d.amount_minor),
    ['200000', '83300'],
  );
  assert.deepEqual(
    reversed.lines.map((line) => line.discount_minor),
    ['250000', '33300'],
  );
  assert.equal(reversed.total_minor, '16700');
});

test('open amount: typed by the cashier, never above its lines; other kinds take no amount', () => {
  const open = discount(1, { kind: 'open_amount', percent_bp: null, name: 'FreedomSR' });
  const result = price([[2, 3]], [open], [{ discount_id: open.id, amount_minor: '50000' }]);
  assert.equal(result.discount_minor, '50000');
  assert.deepEqual(
    result.lines.map((line) => line.discount_minor),
    ['50000'],
  );
  assert.throws(
    () => price([[2, 3]], [open], [{ discount_id: open.id, amount_minor: '300100' }]),
    code('DISCOUNT_AMOUNT_INVALID'),
  );
  assert.throws(
    () => price([[2, 3]], [open], [{ discount_id: open.id }]),
    code('DISCOUNT_AMOUNT_INVALID'),
  );
  const percent = discount(2);
  assert.throws(
    () => price([[2, 3]], [percent], [{ discount_id: percent.id, amount_minor: '10000' }]),
    code('DISCOUNT_AMOUNT_INVALID'),
  );
  // A fixed amount above the order is simply capped.
  const big = discount(3, { kind: 'amount', percent_bp: null, value_minor: '9900000' });
  assert.equal(price([[2, 1]], [big], [{ discount_id: big.id }]).total_minor, '0');
});

test('validation order: unknown, schedule and channel, combinable, minimum order', () => {
  const lunch = discount(1, {
    schedule: { ...always, weekdays: [5], hours: [{ from: '12:00', to: '13:00' }] },
  });
  const glovoOnly = discount(2, { channels: ['glovo'] });
  const alone = discount(3, { combinable: false });
  const minimum = discount(4, { min_order_minor: '500000' });
  const all = [lunch, glovoOnly, alone, minimum, discount(5)];
  assert.throws(() => price([[1, 1]], null, [{ discount_id: id(501) }]), code('DISCOUNT_UNKNOWN'));
  assert.throws(() => price([[1, 1]], all, [{ discount_id: id(599) }]), code('DISCOUNT_UNKNOWN'));
  assert.throws(
    () => price([[1, 1]], all, [{ discount_id: lunch.id }]),
    code('DISCOUNT_NOT_APPLICABLE'),
    '13:30 is outside 12:00-13:00',
  );
  assert.throws(
    () => price([[1, 1]], all, [{ discount_id: glovoOnly.id }]),
    code('DISCOUNT_NOT_APPLICABLE'),
  );
  assert.equal(
    price([[1, 1]], all, [{ discount_id: glovoOnly.id }], 'glovo').discount_minor,
    '29000',
    'the base is the Glovo price of the line',
  );
  assert.throws(
    () => price([[1, 1]], all, [{ discount_id: alone.id }, { discount_id: id(505) }]),
    code('DISCOUNT_NOT_COMBINABLE'),
  );
  assert.equal(price([[1, 1]], all, [{ discount_id: alone.id }]).discount_minor, '25000');
  assert.throws(
    () => price([[1, 1]], all, [{ discount_id: minimum.id }]),
    code('DISCOUNT_MIN_ORDER'),
  );
  assert.equal(price([[1, 2]], all, [{ discount_id: minimum.id }]).discount_minor, '50000');
  // Ids compare without case.
  assert.equal(
    price([[1, 1]], all, [{ discount_id: id(505).toUpperCase() }]).discount_minor,
    '25000',
  );
});

test('a discount that finds nothing left in its lines is not applicable', () => {
  const full = discount(1, { percent_bp: 10000 });
  const second = discount(2);
  assert.equal(price([[1, 1]], [full], [{ discount_id: full.id }]).total_minor, '0');
  assert.throws(
    () => price([[1, 1]], [full, second], [{ discount_id: full.id }, { discount_id: second.id }]),
    code('DISCOUNT_NOT_APPLICABLE'),
  );
});

test('distributeTenge: largest remainder, ties by line number, never above a line', () => {
  assert.deepEqual(distributeTenge(2n, [1n, 1n, 1n]), [1n, 1n, 0n]);
  assert.deepEqual(distributeTenge(3n, [3n, 3n, 3n]), [1n, 1n, 1n]);
  assert.deepEqual(distributeTenge(9n, [3n, 3n, 3n]), [3n, 3n, 3n]);
  assert.deepEqual(distributeTenge(0n, [3n, 4n]), [0n, 0n]);
  // 5 over 1 / 10: 0.45 / 4.55 -> 0 / 4, the rest to the larger remainder.
  assert.deepEqual(distributeTenge(5n, [1n, 10n]), [0n, 5n]);
  assert.throws(() => distributeTenge(4n, [1n, 1n, 1n]), /exceeds/);
});

test('the approval subject lists the chosen ids ascending with the subtotal', () => {
  assert.deepEqual(
    discountApprovalSubject([{ id: id(9).toUpperCase() }, { id: id(2) }], '633300'),
    { discount_ids: [id(2), id(9)], amount_minor: '633300' },
  );
});
