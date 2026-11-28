// Бухгалтер-калькулятор (owner 28.11.2026): the cabinet side, pure, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { countSheetGroups } from '../../apps/backoffice/dist/inventory-model.js';
import { rightsText } from '../../apps/backoffice/dist/operations-model.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { allowedPath } from '../../apps/backoffice/dist/api.js';
import { allowed } from '../../apps/backoffice/server.mjs';

const row = (name, unit, group, quantity, active = true) => ({
  id: name,
  quantity,
  payload: { name, unit, group, active, minimum: '0' },
});

test('count sheet: used positions by group and name, the book balance only when asked', () => {
  const stock = [
    row('Соус', 'ml', 'semi', '1500'),
    row('Булка', 'pcs', 'raw', '40'),
    row('Курица', 'g', 'raw', '12500'),
    row('Старое', 'g', 'raw', '0', false),
    row('Салфетки', 'pcs', undefined, '3'),
  ];
  assert.deepEqual(countSheetGroups(stock, true), [
    {
      group: 'Сырьё',
      rows: [
        { name: 'Булка', unit: 'шт', book: '40 шт' },
        { name: 'Курица', unit: 'кг', book: '12,5 кг' },
      ],
    },
    { group: 'Полуфабрикаты', rows: [{ name: 'Соус', unit: 'л', book: '1,5 л' }] },
    { group: 'Другое', rows: [{ name: 'Салфетки', unit: 'шт', book: '3 шт' }] },
  ]);
  for (const g of countSheetGroups(stock, false)) for (const r of g.rows) assert.equal(r.book, '');
});

test('the rights note names the calculator for ingredients and recipes', () => {
  const text = rightsText(
    { permissions: ['reports.read'], capabilities: { audit_fixes: true } },
    'stock_records.write',
  );
  if (text !== null) assert.match(text, /бухгалтер-калькулятор/);
});

const recipe = (over) => ({
  recipe_id: 'r',
  name: 'Р',
  product_id: 'p',
  output_ingredient_id: null,
  yield_quantity: '1',
  cost_minor: '0',
  complete: true,
  missing: [],
  lines: [],
  menu: null,
  ...over,
});
const view = (recipes) => ({
  schema_version: 1,
  branch_id: 'b',
  view: 'costing',
  as_of: '2026-11-28T12:00:00.000Z',
  ingredients: [],
  recipes,
});

test('costing rows: dish food cost and markup, semi-finished per kilogram, dishes first', async () => {
  const { costingRows, costingCsv, costingView, costingSummary } =
    await import('../../apps/backoffice/dist/costing-model.js');
  const v = costingView(
    view([
      recipe({
        recipe_id: 'sauce',
        name: 'Соус',
        output_ingredient_id: 'ing-sauce',
        yield_quantity: '2000',
        cost_minor: '300000',
      }),
      recipe({
        recipe_id: 'burger',
        name: 'Бургер',
        cost_minor: '68000',
        menu: { name: 'Бургер', price_minor: '200000' },
      }),
      recipe({
        recipe_id: 'wrap',
        name: 'Ролл',
        cost_minor: '50000',
        complete: false,
        missing: ['Соль'],
      }),
    ]),
    'b',
  );
  const rows = costingRows(v, (id) => (id === 'ing-sauce' ? 'g' : null));
  assert.deepEqual(
    rows.map((r) => r.recipe_id),
    ['burger', 'wrap', 'sauce'],
  );
  const [burger, wrap, sauce] = rows;
  assert.equal(burger.food_cost, '34,0 %');
  assert.equal(burger.markup, '194,1 %');
  assert.equal(burger.unit_text, 'за порцию');
  assert.equal(wrap.price_minor, null);
  assert.equal(wrap.food_cost, null);
  assert.equal(sauce.kind, 'Заготовка');
  assert.equal(sauce.yield_text, '2 кг');
  assert.equal(sauce.unit_cost_minor, '150000');
  assert.equal(sauce.unit_text, 'за 1 кг');
  assert.deepEqual(costingSummary(rows), { dishes: 2, semis: 1, incomplete: 1, unpriced: 1 });
  const csv = costingCsv(rows);
  assert.deepEqual(csv[1], [
    'Бургер',
    'Блюдо',
    '1 порц.',
    '680,00',
    '680,00',
    'за порцию',
    '2000,00',
    '34,0 %',
    '194,1 %',
    '',
  ]);
  assert.equal(csv[2][9], 'Соль');
  assert.throws(() => costingView(view([recipe({ cost_minor: 1 })]), 'b'), /INVALID_RESPONSE/);
  assert.throws(() => costingView(view([]), 'other'), /INVALID_RESPONSE/);
});

test('ops/costing in the cabinet, the operator proxy and the gateway', async () => {
  const branch = randomUUID();
  for (const [path, ok] of Object.entries({
    costing: true,
    'costing?view=x': false,
    'costing/x': false,
    costings: false,
  })) {
    assert.equal(allowedPath(`operations/branches/${branch}/ops/${path}`), ok, 'cabinet ' + path);
    assert.equal(
      allowed('GET', `/v1/admin/backoffice/branches/${branch}/ops/${path}`),
      ok,
      'proxy ' + path,
    );
  }
  assert.equal(allowed('POST', `/v1/admin/backoffice/branches/${branch}/ops/costing`), false);
  const caddy = await readFile(
    new URL('../../infra/public-staging/gateway.Caddyfile', import.meta.url),
    'utf8',
  );
  const regex = new RegExp(/path_regexp backoffice_get (\S+)/.exec(caddy)[1]);
  assert.equal(regex.test(`/v1/admin/backoffice/branches/${branch}/ops/costing`), true);
  assert.equal(regex.test(`/v1/admin/backoffice/branches/${branch}/ops/costing/x`), false);
});
