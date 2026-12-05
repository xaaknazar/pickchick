import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AppliedDiscountSchema,
  PosQuoteRequestSchema,
  QuoteSchema,
  RegisterDiscountSchema,
  RegisterSettingsPullRequestSchema,
  RegisterSettingsV2Schema,
  discountActiveAt,
} from '@pickchick/contracts';

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const schedule = { start_at: null, end_at: null, weekdays: [1, 2, 3, 4, 5, 6, 7], hours: [] };
const discount = {
  id: id(1),
  revision: 2,
  name: 'Студенческий месяц',
  receipt_name: null,
  kind: 'percent',
  percent_bp: 1500,
  value_minor: null,
  min_order_minor: null,
  scope: { categories: [], products: ['chicken-fingers-25'] },
  channels: ['hall'],
  schedule,
  requires_manager_pin: false,
  combinable: true,
};

test('a register discount is a percent, an amount or an open amount, never a mix', () => {
  assert.ok(RegisterDiscountSchema.safeParse(discount).success);
  const open = { ...discount, kind: 'open_amount', percent_bp: null };
  assert.ok(RegisterDiscountSchema.safeParse(open).success, 'FreedomSR: the cashier types it');
  for (const bad of [
    { ...discount, value_minor: '50000' },
    { ...discount, kind: 'amount' },
    { ...discount, kind: 'amount', percent_bp: null, value_minor: '50050' },
    { ...discount, channels: [] },
    { ...discount, channels: ['mobile'] },
  ])
    assert.equal(RegisterDiscountSchema.safeParse(bad).success, false, JSON.stringify(bad));
});

test('discountActiveAt reads the schedule in Almaty time', () => {
  const lunch = {
    ...schedule,
    weekdays: [5],
    hours: [{ from: '12:00', to: '16:00' }],
  };
  // Friday 04.12.2026 13:30 Almaty = 08:30Z.
  assert.equal(discountActiveAt(lunch, new Date('2026-12-04T08:30:00Z')), true);
  assert.equal(discountActiveAt(lunch, new Date('2026-12-04T11:00:00Z')), false, '16:00 ends');
  assert.equal(discountActiveAt(lunch, new Date('2026-12-03T08:30:00Z')), false, 'Thursday');
  const period = { ...schedule, start_at: '2026-12-05T00:00:00Z', end_at: null };
  assert.equal(discountActiveAt(period, new Date('2026-12-04T08:30:00Z')), false);
});

test('a quote with discounts adds up; without them it stays as before', () => {
  const line = (n, total, extra = {}) => ({
    product_id: id(10 + n),
    variant_id: id(20 + n),
    name: { ru: 'Позиция', kk: 'Позиция' },
    quantity: 1,
    unit_price_minor: total,
    total_minor: total,
    ...extra,
  });
  const base = {
    quote_id: id(3),
    branch_id: id(4),
    release_id: id(5),
    menu_version: 1,
    service_mode: 'takeaway',
    channel: 'pos',
    currency: 'KZT',
    created_at: '2026-12-04T08:30:00.000Z',
    expires_at: '2026-12-04T08:35:00.000Z',
  };
  const plain = {
    ...base,
    lines: [line(1, '300000')],
    subtotal_minor: '300000',
    discount_minor: '0',
    total_minor: '300000',
  };
  assert.ok(QuoteSchema.safeParse(plain).success);
  const applied = AppliedDiscountSchema.parse({
    discount_id: id(1),
    revision: 2,
    name: 'Студенческий месяц',
    receipt_name: null,
    kind: 'percent',
    amount_minor: '45000',
  });
  const discounted = {
    ...base,
    lines: [line(1, '300000', { discount_minor: '45000' }), line(2, '100000')],
    subtotal_minor: '400000',
    discount_minor: '45000',
    total_minor: '355000',
    discounts: [applied],
  };
  assert.ok(QuoteSchema.safeParse(discounted).success);
  for (const bad of [
    { ...discounted, total_minor: '400000' },
    { ...discounted, discounts: undefined },
    { ...plain, discounts: [applied] },
    { ...discounted, lines: [line(1, '300000', { discount_minor: '0' }), line(2, '100000')] },
  ])
    assert.equal(QuoteSchema.safeParse(bad).success, false);
});

test('register settings v2 carries discounts; a 031 pull without accepts stays valid', () => {
  assert.ok(RegisterSettingsPullRequestSchema.safeParse({ active: null }).success);
  assert.ok(RegisterSettingsPullRequestSchema.safeParse({ active: null, accepts: [1, 2] }).success);
  assert.equal(
    RegisterSettingsPullRequestSchema.safeParse({ active: null, accepts: [2] }).success,
    false,
  );
  assert.equal(RegisterSettingsV2Schema.safeParse({ schema_version: 1 }).success, false);
  assert.ok(
    PosQuoteRequestSchema.shape.discounts.safeParse([{ discount_id: id(1) }]).success &&
      !PosQuoteRequestSchema.shape.discounts.safeParse([
        { discount_id: id(1) },
        { discount_id: id(1) },
      ]).success,
  );
});
