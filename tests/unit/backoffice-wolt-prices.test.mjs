// «Цены Wolt из iiko» (owner 06.12.2026): the cabinet side, pure, no browser. Synthetic data.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { allowedPath } from '../../apps/backoffice/dist/api.js';
import { allowed } from '../../apps/backoffice/server.mjs';
import {
  WOLT_METHOD_LABELS,
  WOLT_REASON_LABELS,
  woltApplyBlocker,
  woltDefaultChoices,
  woltOptions,
  woltPriceProducts,
  woltPrices,
  woltPricesAvailable,
} from '../../apps/backoffice/dist/wolt-prices-model.js';

const branch = randomUUID();
const dish = (id, name, price) => ({
  item_id: id,
  name,
  num: id.padStart(5, '0'),
  price_minor: price,
});
const COMBO = dish('2', 'В Синтетик Комбо', 439000);
const TEA_A = dish('22', 'В Чай манго', 79000);
const TEA_B = dish('23', 'В Чай ананас', 79000);
const SPARE = dish('24', 'В Чай арбуз', 79000);
const FREE = dish('25', 'В Без цены', 0);
const row = (id, over = {}) => ({
  product_id: id,
  name_ru: `Позиция ${id}`,
  listed: true,
  current_minor: null,
  status: 'unmatched',
  reason: 'NO_WRAPPER',
  method: null,
  hall: null,
  wrapper: null,
  candidates: [],
  proposed_minor: null,
  change: null,
  ...over,
});
const answer = (rows, over = {}) => ({
  schema_version: 1,
  branch_id: branch,
  draft: { revision: 7 },
  rows,
  wrappers: [COMBO, TEA_A, TEA_B, SPARE, FREE].map((w) => ({ ...w, product_ids: [] })),
  summary: {
    products: rows.length,
    ready: 0,
    to_write: 0,
    same: 0,
    ambiguous: 0,
    unmatched: 0,
    wrappers: 5,
    wrappers_unused: 3,
  },
  ...over,
});
const ready = (id, wrapper, current, change) =>
  row(id, {
    status: 'ready',
    reason: null,
    method: 'chart',
    hall: { item_id: '1', name: 'Синтетик Комбо', num: '00001', source: 'link' },
    wrapper,
    proposed_minor: wrapper.price_minor,
    current_minor: current,
    change,
  });
const VIEW = () =>
  woltPrices(
    answer([
      ready('combo', COMBO, null, 'new'),
      ready('same', COMBO, 439000, 'same'),
      row('tea', { status: 'ambiguous', reason: 'SEVERAL_WRAPPERS', candidates: [TEA_A, TEA_B] }),
      row('none'),
    ]),
    branch,
  );
const product = (id, prices) => ({
  id,
  sku: id,
  name: { ru: `Позиция ${id}`, kk: '' },
  price_minor: '199000',
  available: true,
  ...(prices ? { channel_prices_minor: prices } : {}),
});

test('the answer is checked; the capability', () => {
  const v = VIEW();
  assert.equal(v.draft_revision, 7);
  assert.equal(v.rows.length, 4);
  assert.throws(() => woltPrices(answer([]), randomUUID()), /INVALID_RESPONSE/);
  assert.throws(() => woltPrices({ ...answer([]), schema_version: 2 }, branch), /INVALID_RESPONSE/);
  assert.throws(
    () => woltPrices(answer([row('x', { status: 'ready' })]), branch),
    /INVALID_RESPONSE/,
    'ready without a wrapper',
  );
  assert.throws(
    () => woltPrices(answer([row('x', { method: 'guess' })]), branch),
    /INVALID_RESPONSE/,
  );
  assert.throws(
    () => woltPrices(answer([ready('x', { ...COMBO, price_minor: -1 }, null, 'new')]), branch),
    /INVALID_RESPONSE/,
  );
  assert.equal(woltPrices(answer([], { draft: null }), branch).draft_revision, null);
  assert.equal(woltPricesAvailable({ capabilities: { menu_wolt_prices: true } }), true);
  assert.equal(woltPricesAvailable({ capabilities: { menu_dishes: true } }), false);
  assert.equal(woltPricesAvailable(null), false);
});

test('defaults: only found prices that change; options put the candidates first', () => {
  const v = VIEW();
  assert.deepEqual([...woltDefaultChoices(v)], [['combo', '2']]);
  const tea = v.rows.find((r) => r.product_id === 'tea');
  assert.deepEqual(
    woltOptions(v, tea).map((d) => d.item_id),
    ['22', '23', '2', '24'],
    'candidates, then the rest; never a wrapper without a price',
  );
});

test('only the Wolt price of the chosen products changes', () => {
  const v = VIEW();
  const products = [
    product('combo', { glovo: '419000' }),
    product('same', { wolt: '439000' }),
    product('tea'),
    product('none', { yandex_eda: '100' }),
  ];
  const choices = new Map([
    ['combo', '2'],
    ['same', '2'],
    ['tea', '23'],
    ['none', ''],
  ]);
  const changed = woltPriceProducts(products, v, choices);
  assert.deepEqual(
    changed.map((p) => [p.id, p.channel_prices_minor]),
    [
      ['combo', { glovo: '419000', wolt: '439000' }],
      ['tea', { wolt: '79000' }],
    ],
  );
  assert.equal(products[0].channel_prices_minor.wolt, undefined, 'the draft copy stays as it was');
  assert.throws(() => woltPriceProducts(products, v, new Map([['gone', '2']])), /Обновите/);
  assert.throws(() => woltPriceProducts(products, v, new Map([['tea', '25']])), /нет цены/);
  assert.throws(() => woltPriceProducts(products, v, new Map([['tea', 'nope']])), /нет цены/);
});

test('the draft must be clean and the one compared', () => {
  const v = VIEW();
  const clean = { busy: false, dirty: false, pending: null, revision: 7 };
  assert.equal(woltApplyBlocker(clean, v), null);
  assert.match(woltApplyBlocker({ ...clean, dirty: true }, v), /несохранённые/);
  assert.match(woltApplyBlocker({ ...clean, pending: {} }, v), /сохраняется/);
  assert.match(woltApplyBlocker({ ...clean, revision: 8 }, v), /изменился/);
  assert.match(
    woltApplyBlocker(clean, woltPrices(answer([], { draft: null }), branch)),
    /изменился/,
  );
});

test('texts: Russian, no long dashes, no «тест»', async () => {
  const source = await readFile(
    new URL('../../apps/backoffice/src/wolt-prices.ts', import.meta.url),
    'utf8',
  );
  for (const text of [
    ...Object.values(WOLT_METHOD_LABELS),
    ...Object.values(WOLT_REASON_LABELS),
    source,
  ]) {
    assert.doesNotMatch(text, /[–—]/);
    assert.doesNotMatch(text, /тест/i);
  }
});

test('ops/nomenclature?menu=wolt_prices in the cabinet and the operator proxy', async () => {
  for (const [query, ok] of Object.entries({
    'menu=wolt_prices': true,
    'menu=dishes': true,
    'menu=wolt_prices&date=2026-12-01': false,
    'menu=wolt': false,
  })) {
    assert.equal(
      allowedPath(`operations/branches/${branch}/ops/nomenclature?${query}`),
      ok,
      'cabinet ' + query,
    );
    assert.equal(
      allowed('GET', `/v1/admin/backoffice/branches/${branch}/ops/nomenclature?${query}`),
      ok,
      'proxy ' + query,
    );
  }
  const server = await readFile(
    new URL('../../apps/backoffice/server.mjs', import.meta.url),
    'utf8',
  );
  for (const module of ['wolt-prices', 'wolt-prices-model'])
    assert.match(server, new RegExp(`'${module}',`), module + ' is served');
});
