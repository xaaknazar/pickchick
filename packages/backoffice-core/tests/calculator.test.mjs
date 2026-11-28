// Бухгалтер-калькулятор (owner 28.11.2026, BACKOFFICE_CALCULATOR_ENABLED) on PostgreSQL:
// the accountant's stock rights and the costing card. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withSyncDatabases } from '../../../tests/helpers/sync.mjs';
import { provisionCatalogManager } from '../../catalog-admin/dist/index.js';
import {
  Backoffice,
  BackofficeError,
  designateBackoffice,
  grantBackoffice,
} from '../dist/index.js';

const V2 = { stockV2Enabled: true, rolesEnabled: true };
const CALC = { ...V2, calculatorEnabled: true };
const request = (command) => ({
  request_id: randomUUID(),
  reason: 'Синтетическая проверка калькулятора',
  command,
});
const forbidden = (error) => error instanceof BackofficeError && error.code === 'FORBIDDEN';

async function person(c, name, grant, designation) {
  const p = await provisionCatalogManager(c.cloud.pool, {
    organization_id: c.org,
    name,
    branch_ids: [c.branch],
  });
  await grantBackoffice(c.cloud.pool, p.actor_id, c.branch, grant);
  if (designation)
    await designateBackoffice(c.cloud.pool, p.actor_id, c.branch, designation, 'Т7: назначение');
  return p;
}
const save = (kind, id, payload, expected_revision = 0) =>
  request({ type: 'save', kind, id, expected_revision, payload });
async function revision(c, id) {
  return (
    (
      await c.cloud.pool.query(
        'SELECT revision FROM bo_stock_balances WHERE branch_id=$1 AND ingredient_id=$2',
        [c.branch, id],
      )
    ).rows[0]?.revision ?? 0
  );
}
async function stock(bo, token, c, kind, id, quantity, value, extra = {}) {
  return bo.command(
    token,
    c.branch,
    request({
      type: 'stock',
      kind,
      reference: 'SYN-' + kind,
      lines: [
        {
          ingredient_id: id,
          quantity,
          value_minor: value,
          expected_revision: await revision(c, id),
        },
      ],
      ...extra,
    }),
  );
}

test('flag off: the accountant keeps today rights and the costing view is unknown', () =>
  withSyncDatabases(async (c) => {
    const manager = await person(c, 'Синтетический управляющий', 'manager');
    const accountant = await person(c, 'Синтетический бухгалтер', 'analyst', 'accountant');
    const bo = new Backoffice(c.cloud.pool, true, V2);
    const id = randomUUID();
    await bo.command(
      manager.token,
      c.branch,
      save('ingredient', id, { name: 'Синтетическое филе', unit: 'g', minimum: '0', active: true }),
    );
    await assert.rejects(
      bo.command(
        accountant.token,
        c.branch,
        save('ingredient', randomUUID(), { name: 'Соль', unit: 'g', minimum: '0', active: true }),
      ),
      forbidden,
    );
    await assert.rejects(stock(bo, accountant.token, c, 'count', id, '10', '0'), forbidden);
    const read = await bo.read(accountant.token, c.branch);
    assert.equal(read.permissions.includes('stock.count'), false);
    assert.equal(read.permissions.includes('stock_records.write'), false);
    assert.equal('costing' in read.capabilities, false);
    await assert.rejects(bo.ops(manager.token, c.branch, 'costing'), BackofficeError);
  }));

test('flag on: the accountant keeps recipes, counts and writes off; costing for money readers only', () =>
  withSyncDatabases(async (c) => {
    const manager = await person(c, 'Синтетический управляющий', 'manager');
    const accountant = await person(c, 'Синтетический бухгалтер', 'analyst', 'accountant');
    const shift = await person(c, 'Синтетический начальник смены', 'analyst', 'shift_manager');
    const bo = new Backoffice(c.cloud.pool, true, CALC);
    const t = accountant.token;
    const fillet = randomUUID(),
      bun = randomUUID(),
      salt = randomUUID();
    for (const [id, name, unit] of [
      [fillet, 'Синтетическое филе', 'g'],
      [bun, 'Синтетическая булка', 'pcs'],
      [salt, 'Синтетическая соль', 'g'],
    ])
      await bo.command(
        t,
        c.branch,
        save('ingredient', id, { name, unit, minimum: '0', active: true }),
      );
    // A semi-finished recipe (its own output), as the chef keeps them; no menu product needed.
    const product = 'ttk:syn-1';
    const patty = randomUUID();
    await bo.command(
      t,
      c.branch,
      save('ingredient', patty, {
        name: 'Синтетическая заготовка',
        unit: 'pcs',
        minimum: '0',
        active: true,
      }),
    );
    const recipe = randomUUID();
    await bo.command(
      t,
      c.branch,
      save('recipe', recipe, {
        name: 'Синтетический бургер',
        product_id: product,
        output_ingredient_id: patty,
        yield_quantity: '1',
        lines: [
          { ingredient_id: fillet, quantity: '150' },
          { ingredient_id: bun, quantity: '1' },
          { ingredient_id: salt, quantity: '2' },
        ],
      }),
    );
    // The accountant receives (as before), counts and writes off with a reason.
    await stock(bo, t, c, 'receipt', fillet, '10000', '2500000', {
      meta: {
        supplier_kind: 'supplier',
        supplier_name: 'Синтетический поставщик',
        document_date: '2026-11-28',
      },
    });
    await stock(bo, t, c, 'receipt', bun, '12', '120000', {
      meta: { supplier_kind: 'supplier', document_date: '2026-11-28' },
    });
    await stock(bo, t, c, 'count', bun, '10', '0');
    await stock(bo, t, c, 'waste', fillet, '500', '0', { reason_code: 'defect' });
    // Menu content stays with the manager.
    await assert.rejects(
      bo.command(
        t,
        c.branch,
        save('promo', randomUUID(), { name: 'Промо', title: { ru: 'П', kk: '' } }),
      ),
      forbidden,
    );
    const read = await bo.read(t, c.branch);
    for (const p of ['stock.count', 'stock.waste', 'stock.production', 'stock_records.write'])
      assert.equal(read.permissions.includes(p), true, p);
    assert.equal(read.permissions.includes('records.write'), false);
    assert.equal(read.capabilities.costing, true);
    assert.equal(
      (await bo.read(manager.token, c.branch)).permissions.includes('stock_records.write'),
      true,
    );

    const card = await bo.ops(t, c.branch, 'costing');
    assert.equal(card.view, 'costing');
    const burger = card.recipes.find((r) => r.recipe_id === recipe);
    // 150 g at 250 tiyn per g (average of the receipt) + 1 bun at 10 000 tiyn (average after the
    // count keeps the unit value); salt has no price and is listed as missing.
    assert.equal(burger.complete, false);
    assert.deepEqual(burger.missing, ['Синтетическая соль']);
    assert.equal(burger.lines.find((l) => l.ingredient_id === fillet).cost_minor, '37500');
    assert.equal(burger.lines.find((l) => l.ingredient_id === fillet).source, 'average');
    assert.equal(burger.product_id, product);
    // A semi-finished recipe has no menu price; a dish would carry its published price.
    assert.equal(burger.menu, null);
    assert.deepEqual(
      Object.keys(await bo.ops(manager.token, c.branch, 'costing')),
      Object.keys(card),
    );
    await assert.rejects(bo.ops(shift.token, c.branch, 'costing'), forbidden);
  }));

test('flag on: a dish recipe carries the published menu price for the food cost', () =>
  withSyncDatabases(async (c) => {
    const { publishDiscountCatalog } = await import('./discounts-fixture.mjs');
    const manager = await person(c, 'Синтетический управляющий', 'manager');
    await publishDiscountCatalog(c);
    const bo = new Backoffice(c.cloud.pool, true, CALC);
    const wing = randomUUID();
    await bo.command(
      manager.token,
      c.branch,
      save('ingredient', wing, {
        name: 'Синтетическое крыло',
        unit: 'pcs',
        minimum: '0',
        active: true,
      }),
    );
    await stock(bo, manager.token, c, 'receipt', wing, '100', '1500000', {
      meta: { supplier_kind: 'supplier', document_date: '2026-11-28' },
    });
    const recipe = randomUUID();
    await bo.command(
      manager.token,
      c.branch,
      save('recipe', recipe, {
        name: 'Синтетические крылья 4 шт',
        product_id: 'wings',
        output_ingredient_id: null,
        yield_quantity: '1',
        lines: [{ ingredient_id: wing, quantity: '4' }],
      }),
    );
    const card = await bo.ops(manager.token, c.branch, 'costing');
    const r = card.recipes.find((x) => x.recipe_id === recipe);
    assert.equal(r.cost_minor, '60000');
    assert.equal(r.complete, true);
    assert.deepEqual(r.menu, { name: 'Синтетические крылья', price_minor: '116700' });
  }));
