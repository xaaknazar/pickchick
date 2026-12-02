// «Меню и блюда» (owner 02.12.2026: the menu as in iiko): the cabinet side, pure, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { allowedPath } from '../../apps/backoffice/dist/api.js';
import { allowed } from '../../apps/backoffice/server.mjs';
import {
  confirmCommand,
  confirmable,
  dishByLabel,
  dishLabel,
  linkCommand,
  menuDishes,
  menuDishesAvailable,
  menuDishesEditable,
  pickable,
  rowShown,
} from '../../apps/backoffice/dist/menu-dishes-model.js';

const branch = randomUUID();
const dish = (id, name, num, type = 'DISH', price = 250000) => ({
  item_id: id,
  name,
  num,
  type,
  price_minor: price,
});
const cell = (over = {}) => ({
  sold: true,
  menu_price_minor: 250000,
  link: null,
  suggestion: null,
  ...over,
});
const link = (d, source = 'manager', same = true) => ({
  ...d,
  source,
  updated_at: '2026-12-02T10:00:00.000000Z',
  price_same: same,
});
const BURGER = dish('b', 'Синтетический бургер', '00021');
const GLOVO = dish('g', 'Д Синтетический бургер', '00022', 'DISH', 290000);
const SAUCE = dish('s', '-синтетический соус', '00031', 'MODIFIER', 0);
const row = (key, cells, over = {}) => ({
  catalog_key: key,
  kind: key.includes(':') ? 'option' : 'product',
  product_id: key.split(':')[0],
  name_ru: key,
  product_name_ru: key.split(':')[0],
  group_name_ru: key.includes(':') ? 'Соус' : null,
  listed: true,
  cells: {
    hall: cell(),
    glovo: cell({ sold: false, menu_price_minor: null }),
    yandex_eda: cell({ sold: false, menu_price_minor: null }),
    wolt: cell({ sold: false, menu_price_minor: null }),
    ...cells,
  },
  ...over,
});
const answer = (rows) => ({
  schema_version: 1,
  branch_id: branch,
  catalog: { version: 3, published_at: '2026-12-02T09:00:00.000Z' },
  channels: ['hall', 'glovo', 'yandex_eda', 'wolt'],
  rows,
  coverage: Object.fromEntries(
    ['hall', 'glovo', 'yandex_eda', 'wolt'].map((c) => [
      c,
      { sold: 0, linked: 0, to_check: 0, suggested: 0 },
    ]),
  ),
  price_differences: 0,
  orphans: [],
  dishes: [BURGER, GLOVO, SAUCE],
});

test('ops/nomenclature?menu=dishes in the cabinet, the operator proxy and the gateway', async () => {
  for (const [query, ok] of Object.entries({
    'menu=dishes': true,
    'menu=x': false,
    'menu=dishes&menu=dishes': false,
    'menu=dishes&date=2026-12-01': false,
    [`menu=dishes&id=${randomUUID()}`]: false,
    'date=2026-12-01': true,
  })) {
    const path = `operations/branches/${branch}/ops/nomenclature?${query}`;
    assert.equal(allowedPath(path), ok, 'cabinet ' + query);
    assert.equal(
      allowed('GET', `/v1/admin/backoffice/branches/${branch}/ops/nomenclature?${query}`),
      ok,
      'proxy ' + query,
    );
  }
  // The gateway lists the views by path only: the menu needs no gateway release.
  const caddy = await readFile(
    new URL('../../infra/public-staging/gateway.Caddyfile', import.meta.url),
    'utf8',
  );
  const regex = new RegExp(/path_regexp backoffice_get (\S+)/.exec(caddy)[1]);
  assert.equal(regex.test(`/v1/admin/backoffice/branches/${branch}/ops/nomenclature`), true);
  const server = await readFile(
    new URL('../../apps/backoffice/server.mjs', import.meta.url),
    'utf8',
  );
  for (const module of ['menu-dishes', 'menu-dishes-model'])
    assert.match(server, new RegExp(`'${module}',`), module + ' is served');
});

test('the answer is checked; capabilities', () => {
  const v = menuDishes(answer([row('burger', { hall: cell({ link: link(BURGER) }) })]), branch);
  assert.equal(v.rows[0].cells.hall.link.num, '00021');
  assert.throws(() => menuDishes(answer([]), randomUUID()), /INVALID_RESPONSE/);
  assert.throws(
    () => menuDishes(answer([row('x', { hall: cell({ menu_price_minor: '1' }) })]), branch),
    /INVALID_RESPONSE/,
  );
  assert.throws(
    () =>
      menuDishes(
        answer([row('x', { hall: cell({ link: { ...link(BURGER), source: 'x' } }) })]),
        branch,
      ),
    /INVALID_RESPONSE/,
  );
  assert.equal(menuDishesAvailable({ capabilities: { menu_dishes: true } }), true);
  assert.equal(menuDishesAvailable({ capabilities: {} }), false);
  assert.equal(menuDishesEditable({ capabilities: { menu_dishes: true } }), false);
  assert.equal(menuDishesEditable({ capabilities: { menu_dishes_edit: true } }), true);
});

test('filters, search, the confirmation and the commands', () => {
  const rows = [
    row('burger', {
      hall: cell({ link: link(BURGER, 'import') }),
      glovo: cell({ menu_price_minor: 300000, suggestion: GLOVO }),
    }),
    row('burger:sauce:sauce', { hall: cell({ menu_price_minor: 0, link: link(SAUCE) }) }),
    row('cola', { hall: cell({ menu_price_minor: 50000 }) }),
    row('fries', {
      hall: cell({ link: link(dish('f', 'Картофель', '00050'), 'manager', false) }),
    }),
  ];
  const keys = (filter, query = '') =>
    rows.filter((r) => rowShown(r, filter, query)).map((r) => r.catalog_key);
  assert.deepEqual(keys('all'), ['burger', 'burger:sauce:sauce', 'cola', 'fries']);
  assert.deepEqual(keys('unlinked'), ['burger', 'cola']); // Glovo of the burger, the cola
  assert.deepEqual(keys('check'), ['burger']);
  assert.deepEqual(keys('prices'), ['fries']);
  assert.deepEqual(keys('all', '00031'), ['burger:sauce:sauce']); // by артикул
  assert.deepEqual(keys('all', 'КАРТОФ'), ['fries']);
  assert.deepEqual(confirmable(rows), [
    { catalog_key: 'burger', channel: 'hall', item_id: 'b' },
    { catalog_key: 'burger', channel: 'glovo', item_id: 'g' },
  ]);
  assert.deepEqual(confirmCommand(confirmable(rows.slice(2))), {
    type: 'menu_dish_links_confirm',
    links: [],
  });
  assert.deepEqual(linkCommand('cola', 'wolt', 'b', null), {
    type: 'menu_dish_link_save',
    catalog_key: 'cola',
    channel: 'wolt',
    item_id: 'b',
    expected_item_id: null,
  });
  // The picker: a product takes a dish, an option a modifier or a dish; the exact label.
  const all = [BURGER, GLOVO, SAUCE];
  assert.deepEqual(
    pickable(all, false).map((d) => d.item_id),
    ['b', 'g'],
  );
  assert.deepEqual(
    pickable(all, true).map((d) => d.item_id),
    ['b', 'g', 's'],
  );
  assert.equal(dishLabel(SAUCE), '-синтетический соус · 00031');
  assert.equal(dishByLabel(all, ' Синтетический бургер · 00021 ').item_id, 'b');
  assert.equal(dishByLabel(all, 'Синтетический бургер'), null);
  assert.equal(dishLabel({ ...BURGER, name: null, num: null }), 'Удалённая позиция');
});
