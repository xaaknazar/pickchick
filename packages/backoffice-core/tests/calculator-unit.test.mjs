// Бухгалтер-калькулятор (owner 28.11.2026, BACKOFFICE_CALCULATOR_ENABLED): pure checks, no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  BACKOFFICE_PERMISSIONS,
  CALCULATOR_ACCOUNTANT_PERMISSIONS,
  Command,
  backofficeOptions,
  can,
  commandPermission,
  permissionsOf,
  requirePermission,
} from '../dist/index.js';

const ROLES = ['manager', 'shift_manager', 'accountant', 'analyst'];

test('the flag defaults off and accepts only true or false', () => {
  assert.equal(backofficeOptions({}).calculatorEnabled, false);
  assert.equal(
    backofficeOptions({ BACKOFFICE_CALCULATOR_ENABLED: 'true' }).calculatorEnabled,
    true,
  );
  for (const value of ['1', 'TRUE', 'yes', ''])
    assert.throws(() => backofficeOptions({ BACKOFFICE_CALCULATOR_ENABLED: value }));
});

test('flag off: every role keeps exactly the rights of today', () => {
  for (const role of ROLES)
    for (const permission of CALCULATOR_ACCOUNTANT_PERMISSIONS)
      assert.equal(can(role, permission, false), can(role, permission), `${role} ${permission}`);
  assert.equal(can('accountant', 'stock.count'), false);
  assert.equal(can('accountant', 'stock.waste'), false);
  assert.equal(can('accountant', 'stock_records.write'), false);
  assert.deepEqual(permissionsOf('accountant', [], [], false), permissionsOf('accountant'));
});

test('flag on: the accountant counts, writes off, produces and keeps recipes; nothing else moves', () => {
  for (const permission of CALCULATOR_ACCOUNTANT_PERMISSIONS)
    assert.equal(can('accountant', permission, true), true, permission);
  // The manager keeps everything, the shift manager and the analyst gain nothing.
  for (const role of ['manager', 'shift_manager', 'analyst'])
    for (const permission of CALCULATOR_ACCOUNTANT_PERMISSIONS)
      assert.equal(can(role, permission, true), can(role, permission), `${role} ${permission}`);
  // Still never: menu content, approval of links, cancellations, refunds, devices, payroll.
  for (const permission of [
    'records.write',
    'menu_links.approve',
    'orders.cancel',
    'orders.refund',
    'devices.write',
    'workforce.write',
    'stock.settings',
  ])
    assert.equal(can('accountant', permission, true), false, permission);
  assert.doesNotThrow(() => requirePermission('accountant', 'stock.count', true));
  assert.throws(() => requirePermission('accountant', 'stock.count', false), /FORBIDDEN/);
  // permissions[]: P0 order first, then the P1 permissions asked for.
  const listed = permissionsOf(
    'accountant',
    ['stock.reverse', 'menu_links.write', 'menu_links.approve', 'stock_records.write'],
    [],
    true,
  );
  assert.deepEqual(
    listed.filter((p) => BACKOFFICE_PERMISSIONS.includes(p)),
    BACKOFFICE_PERMISSIONS.filter((p) => can('accountant', p, true)),
  );
  assert.deepEqual(listed.slice(-3), ['stock.reverse', 'menu_links.write', 'stock_records.write']);
});

test('a save of an ingredient or a recipe needs stock_records.write only with the flag', () => {
  const id = randomUUID();
  for (const kind of ['ingredient', 'recipe']) {
    const save = Command.parse({ type: 'save', kind, id, expected_revision: 0, payload: {} });
    assert.equal(commandPermission(save), 'records.write', kind);
    assert.equal(commandPermission(save, true), 'stock_records.write', kind);
  }
  for (const kind of ['promo', 'game', 'station', 'employee']) {
    const save = Command.parse({ type: 'save', kind, id, expected_revision: 0, payload: {} });
    assert.equal(commandPermission(save, true), 'records.write', kind);
  }
  const publish = Command.parse({ type: 'publish', kind: 'promo', id, expected_revision: 1 });
  assert.equal(commandPermission(publish, true), 'records.write');
});

test('costing card: average, purchase and supplier costs, nested recipes, missing lines', async () => {
  const { costRecipes } = await import('../dist/index.js');
  const ing = (id, unit, quantity, value, extra = {}) => ({
    id,
    name: id,
    unit,
    quantity: BigInt(quantity),
    value_minor: BigInt(value),
    ...extra,
  });
  const ingredients = [
    // 10 kg of chicken worth 25 000 ₸: 250 tiyn per g.
    ing('chicken', 'g', 10000, 2500000),
    // No stock, last purchase 12 buns for 1 200 ₸: 10 000 tiyn each.
    ing('bun', 'pcs', 0, 0, { purchase: { quantity: 12n, value_minor: 120000n } }),
    // Only a supplier price: 900 ₸ per litre.
    ing('sauce', 'ml', 0, 0, { supplier: { price_minor: 90000n, unit: 'l' } }),
    ing('marinade', 'g', 0, 0),
    ing('salt', 'g', 0, 0),
  ];
  const recipes = [
    {
      id: 'r-marinade',
      name: 'Маринад',
      product_id: '',
      output_ingredient_id: 'marinade',
      yield_quantity: 1000n,
      // 1 kg of marinade: 800 g chicken + 200 ml sauce = 200 000 + 18 000 tiyn.
      lines: [
        { ingredient_id: 'chicken', quantity: 800n },
        { ingredient_id: 'sauce', quantity: 200n },
      ],
    },
    {
      id: 'r-burger',
      name: 'Бургер',
      product_id: 'burger',
      output_ingredient_id: null,
      yield_quantity: 1n,
      // 1 bun + 150 g marinade (218 tiyn per g) + salt without a price.
      lines: [
        { ingredient_id: 'bun', quantity: 1n },
        { ingredient_id: 'marinade', quantity: 150n },
        { ingredient_id: 'salt', quantity: 2n },
      ],
    },
  ];
  const card = costRecipes(ingredients, recipes);
  const marinade = card.recipes.find((r) => r.recipe_id === 'r-marinade');
  assert.equal(marinade.cost_minor, '218000');
  assert.equal(marinade.complete, true);
  const burger = card.recipes.find((r) => r.recipe_id === 'r-burger');
  assert.equal(burger.cost_minor, String(10000 + 150 * 218));
  assert.equal(burger.complete, false);
  assert.deepEqual(burger.missing, ['salt']);
  assert.deepEqual(
    burger.lines.map((l) => [l.ingredient_id, l.source, l.cost_minor]),
    [
      ['bun', 'purchase', '10000'],
      ['marinade', 'recipe', '32700'],
      ['salt', null, null],
    ],
  );
  const unit = Object.fromEntries(card.ingredients.map((i) => [i.ingredient_id, i]));
  assert.deepEqual([unit.chicken.source, unit.chicken.cost_per_1000_minor], ['average', '250000']);
  assert.deepEqual([unit.sauce.source, unit.sauce.cost_per_1000_minor], ['supplier', '90000']);
  assert.equal(unit.marinade.source, 'recipe');
  assert.equal(unit.salt.source, null);
});

test('costing card: a cycle of recipes never loops and is reported as missing', async () => {
  const { costRecipes } = await import('../dist/index.js');
  const ing = (id) => ({ id, name: id, unit: 'g', quantity: 0n, value_minor: 0n });
  const r = (id, out, line) => ({
    id,
    name: id,
    product_id: '',
    output_ingredient_id: out,
    yield_quantity: 1n,
    lines: [{ ingredient_id: line, quantity: 1n }],
  });
  const card = costRecipes([ing('a'), ing('b')], [r('ra', 'a', 'b'), r('rb', 'b', 'a')]);
  for (const c of card.recipes) assert.equal(c.complete, false, c.recipe_id);
});
