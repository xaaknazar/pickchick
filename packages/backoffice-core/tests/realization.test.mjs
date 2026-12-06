// «Акт реализации» (owner 02.12.2026, stage 3 «Склад как в iiko»): the sales of a day written
// off by the tech cards of the dishes of «Единое меню», as iiko's nightly act does. On PostgreSQL
// with the synthetic iiko export, a synthetic catalog and synthetic sales. Read only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { withSyncDatabases } from '../../../tests/helpers/sync.mjs';
import { Backoffice, BackofficeError, departmentsMatch, realize } from '../dist/index.js';
import { applyIikoExport, prepareIikoExport } from '../../../infra/staging/nomenclature-owner.mjs';
import { DEPARTMENT, I, syntheticIikoExport } from './nomenclature-fixture.mjs';
import {
  cloudOrder,
  kitchen,
  people,
  posSale,
  publishMenuFixture,
} from './consumption-fixture.mjs';

const CALC = { stockV2Enabled: true, rolesEnabled: true, calculatorEnabled: true };
const refused = (code) => (e) => e instanceof BackofficeError && e.code === code;

async function load(c) {
  const input = syntheticIikoExport();
  const client = await c.cloud.pool.connect();
  try {
    await client.query('BEGIN');
    await applyIikoExport(client, c.org, prepareIikoExport(input), {
      sha256: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    });
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
const link = (c, key, channel, item) =>
  c.cloud.pool.query(
    `INSERT INTO bo_menu_dish_links(branch_id,organization_id,catalog_key,channel,item_id,source)
     VALUES($1,$2,$3,$4,$5,'import')`,
    [c.branch, c.org, key, channel, item],
  );

test('departments filter as iiko keeps it', () => {
  assert.equal(departmentsMatch(null, null), true);
  assert.equal(departmentsMatch({ departments: [], inverse: true }, null), true);
  assert.equal(departmentsMatch({ departments: [], inverse: false }, 'd'), false);
  assert.equal(departmentsMatch({ departments: ['d'], inverse: false }, 'd'), true);
  assert.equal(departmentsMatch({ departments: ['d'], inverse: true }, 'd'), false);
  assert.equal(departmentsMatch({ departments: ['d'], inverse: false }, 'e'), false);
  assert.equal(departmentsMatch({ departments: ['d'], inverse: false }, null), null);
});

test('realize: exact quantities through nested cards, one rounding per товар', () => {
  const item = (id, type, name) => ({ id, type, name, num: id, unit: 'кг', deleted: false });
  const act = realize({
    date: '2026-12-01',
    department: null,
    items: [item('g', 'GOODS', 'Соль'), item('p', 'PREPARED', 'Смесь'), item('d', 'DISH', 'Блюдо')],
    charts: [
      {
        id: 'cp',
        item_id: 'p',
        date_from: '2026-01-01',
        date_to: null,
        assembled_amount: '3',
        writeoff_strategy: 'ASSEMBLE',
        writeoff_departments: null,
        lines: [{ item_id: 'g', amount_in: '1', store_spec: null }],
      },
      {
        id: 'cd',
        item_id: 'd',
        date_from: '2026-01-01',
        date_to: null,
        assembled_amount: '1',
        writeoff_strategy: 'ASSEMBLE',
        writeoff_departments: null,
        lines: [
          { item_id: 'p', amount_in: '0.1', store_spec: null },
          // Another department only: the department of the branch is unknown -> kept, reported.
          { item_id: 'g', amount_in: '0.001', store_spec: { departments: ['x'], inverse: false } },
        ],
      },
    ],
    prices: new Map([['g', 10_000n * 1_000_000n]]),
    sold: [
      {
        channel: 'hall',
        catalog_key: 'dish',
        kind: 'product',
        name_ru: 'Блюдо',
        product_name_ru: 'Блюдо',
        quantity: 3,
        item_id: 'd',
      },
    ],
  });
  // 3 × (0.1 / 3 + 0.001) = 0.103 exactly, never 0.0999999… + 0.003.
  assert.deepEqual(
    act.goods.map((g) => [g.item_id, g.quantity, g.cost_minor]),
    [['g', '0.103', '1030']],
  );
  assert.equal(act.positions[0].cost_minor, '1030');
  assert.deepEqual(
    act.warnings.map((w) => w.code),
    ['DEPARTMENT_UNKNOWN'],
  );
  assert.equal(act.totals.complete, false);
});

test('акт реализации: the day of sales by the cards of the dishes, per channel', () =>
  withSyncDatabases(async (c) => {
    await load(c);
    const { manager, shift } = await people(c);
    const { release } = await publishMenuFixture(c);
    // «Единое меню»: the hall burger, its Glovo wrapper, the sauce option, the fries as the
    // vacuum-packed fillet (a DIRECT card on the synthetic department); cheese and nuggets none.
    await link(c, 'burger', 'hall', I.burger);
    await link(c, 'burger', 'glovo', I.glovo);
    await link(c, 'burger:extra:sauce', 'hall', I.sauce);
    await link(c, 'fries', 'hall', I.vacuum);

    const at = (day, time) => `${day}T${time}:00+05:00`;
    await posSale(c, release, {
      at: at('2026-12-01', '12:00'),
      number: 1,
      lines: [
        [
          'burger',
          2,
          [
            ['extra', 'sauce'],
            ['extra', 'cheese'],
          ],
        ],
        ['nuggets', 1],
      ],
    });
    await posSale(c, release, {
      at: at('2026-12-01', '13:00'),
      number: 2,
      channel: 'glovo',
      lines: [['burger', 1]],
      // «Скидки на кассе» (cloud 094): 200 ₸ off the Glovo burger.
      discount: { line: 0, amount_minor: '20000' },
    });
    // Voided before the kitchen started: nothing; voided after: the fries were made.
    await posSale(c, release, {
      at: at('2026-12-01', '14:00'),
      number: 3,
      lines: [['burger', 5]],
      voided: at('2026-12-01', '14:01'),
    });
    const late = await posSale(c, release, {
      at: at('2026-12-01', '15:00'),
      number: 4,
      lines: [['fries', 1]],
      voided: at('2026-12-01', '15:10'),
      revenue: 'revenue',
    });
    await kitchen(c, late, 'in_production');
    await cloudOrder(c, { at: at('2026-12-01', '23:30'), lines: [['burger', 1]] });
    // Another Almaty day (00:30 of 02.12 is 19:30 UTC of 01.12): not in this act.
    await posSale(c, release, { at: at('2026-12-02', '00:30'), number: 5, lines: [['burger', 9]] });

    const bo = new Backoffice(c.cloud.pool, true, CALC);
    const off = new Backoffice(c.cloud.pool, true, { stockV2Enabled: true, rolesEnabled: true });
    const view = (date) => bo.ops(manager.token, c.branch, 'nomenclature', { realization: date });
    await assert.rejects(
      off.ops(manager.token, c.branch, 'nomenclature', { realization: '2026-12-01' }),
      refused('NOT_FOUND'),
    );
    await assert.rejects(
      bo.ops(shift.token, c.branch, 'nomenclature', { realization: '2026-12-01' }),
      refused('FORBIDDEN'),
    );
    for (const bad of [
      { realization: '01.12.2026' },
      { realization: '2026-12-01', date: '2026-12-01' },
    ])
      await assert.rejects(
        bo.ops(manager.token, c.branch, 'nomenclature', bad),
        refused('INVALID_REQUEST'),
      );

    const act = await view('2026-12-01');
    assert.equal(act.mode, 'realization');
    assert.equal(act.date, '2026-12-01');
    assert.equal(act.department.id, DEPARTMENT);
    assert.equal(act.sources.pos, true);
    assert.deepEqual(act.orders, { orders: 4, excluded: 1, without_revenue: 0, unknown_lines: 0 });
    assert.deepEqual(
      act.positions.map((p) => [p.channel, p.catalog_key, p.quantity, p.status, p.cost_minor]),
      [
        // Channel, then product by name, its options after it.
        ['hall', 'nuggets', 1, 'no_link', null],
        // 2 at the cashier + 1 in the app; 303.62 ₸ each.
        ['hall', 'burger', 3, 'ok', '91086'],
        ['hall', 'burger:extra:sauce', 2, 'ok', '5400'],
        ['hall', 'burger:extra:cheese', 2, 'no_link', null],
        ['hall', 'fries', 1, 'ok', '200000'],
        // The Glovo wrapper: the hall burger and one more box.
        ['glovo', 'burger', 1, 'ok', '35362'],
      ],
    );
    // 4 burgers × (0.12 kg marinated: 1 kg fillet + 0.01 kg salt on 01.12) + 0.03 l oil per sauce.
    assert.deepEqual(
      act.goods.map((g) => [g.item_id, g.kind, g.quantity, g.unit, g.cost_minor]),
      [
        [I.salt, 'goods', '0.0048', 'кг', '48'],
        [I.oil, 'goods', '0.12', 'л', '10800'],
        [I.fillet, 'goods', '0.48', 'кг', '96000'],
        [I.box, 'goods', '5', 'шт', '25000'],
        [I.vacuum, 'direct', '1', 'кг', '200000'],
      ],
    );
    assert.equal(act.totals.cost_minor, '331848');
    assert.equal(
      act.positions.reduce((n, p) => n + BigInt(p.cost_minor ?? 0), 0n),
      331848n,
    );
    assert.deepEqual(
      act.unlinked.map((p) => [p.catalog_key, p.quantity, p.status]),
      [
        ['nuggets', 1, 'no_link'],
        ['burger:extra:cheese', 2, 'no_link'],
      ],
    );
    assert.equal(act.totals.complete, false);
    assert.equal(act.warnings.length, 0);
    // The sum of a dish as iiko's act shows it: its lines minus their discounts; options are in
    // their product's line, a dish removal (the fries) and the app order without money add none.
    assert.deepEqual(
      act.positions.map((p) => [p.channel, p.catalog_key, p.sales_minor, p.discount_minor]),
      [
        ['hall', 'nuggets', '100000', '0'],
        ['hall', 'burger', '200000', '0'],
        ['hall', 'burger:extra:sauce', '0', '0'],
        ['hall', 'burger:extra:cheese', '0', '0'],
        ['hall', 'fries', '0', '0'],
        ['glovo', 'burger', '80000', '20000'],
      ],
    );
    assert.deepEqual([act.totals.sales_minor, act.totals.discount_minor], ['380000', '20000']);

    // 10.11: the older card of the marinated fillet; the Glovo wrapper has no card yet.
    await posSale(c, release, {
      at: at('2026-11-10', '12:00'),
      number: 6,
      channel: 'glovo',
      lines: [['burger', 1]],
    });
    await posSale(c, release, {
      at: at('2026-11-10', '12:10'),
      number: 7,
      revenue: 'staff_meal',
      lines: [['burger', 1]],
    });
    const old = await view('2026-11-10');
    assert.deepEqual(old.orders, { orders: 2, excluded: 0, without_revenue: 1, unknown_lines: 0 });
    assert.deepEqual(
      old.unlinked.map((p) => [p.channel, p.catalog_key, p.status, p.item.item_id]),
      [['glovo', 'burger', 'no_chart', I.glovo]],
    );
    // 0.12 × 1.1 kg fillet and 0.12 × 0.0005 kg salt (exact: 0.00006).
    const q = Object.fromEntries(old.goods.map((g) => [g.item_id, g.quantity]));
    assert.equal(q[I.fillet], '0.132');
    assert.equal(q[I.salt], '0.00006');
    assert.equal(old.positions.find((p) => p.channel === 'hall').cost_minor, '32751'); // 277.51 fried + 50 box

    // A day without sales is an empty act, not an error.
    const empty = await view('2026-10-01');
    assert.equal(empty.positions.length, 0);
    assert.equal(empty.totals.cost_minor, '0');
  }));
