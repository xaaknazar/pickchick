// «Меню и блюда» (owner 02.12.2026: the menu as in iiko): the cabinet side, pure, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { allowedPath } from '../../apps/backoffice/dist/api.js';
import { allowed } from '../../apps/backoffice/server.mjs';
import { commandPermission } from '../../apps/backoffice/dist/operations-model.js';
import { nomenclatureCard } from '../../apps/backoffice/dist/nomenclature-model.js';
import { emptyProduct } from '../../apps/backoffice/dist/domain.js';
import {
  cellStatusText,
  confirmCommand,
  confirmable,
  dishByLabel,
  dishLabel,
  draftLinkCommand,
  isWrapperName,
  linkCommand,
  menuAddable,
  menuDishes,
  menuDishesAvailable,
  menuDishesCsv,
  menuDishesEditable,
  menuProduct,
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
const DIP = dish('k', 'С* Дип-соус Кетчуп', '00229', 'GOODS', 0);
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
  for (const module of ['menu-dishes', 'menu-dishes-model', 'menu-add'])
    assert.match(server, new RegExp(`'${module}',`), module + ' is served');
  // «Добавить в меню» saves the draft through the catalog editor's own route.
  assert.equal(allowedPath(`branches/${branch}/draft`), true);
  assert.equal(allowed('PUT', `/v1/admin/catalog/branches/${branch}/draft`), true);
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
  // The picker: a product takes a dish, an option a modifier, a dish or goods (the dips are
  // goods in iiko's modifier scheme); the exact label.
  const all = [BURGER, GLOVO, SAUCE, DIP, dish('p', 'П* Заготовка', '00011', 'PREPARED', 0)];
  assert.deepEqual(
    pickable(all, false).map((d) => d.item_id),
    ['b', 'g'],
  );
  assert.deepEqual(
    pickable(all, true).map((d) => d.item_id),
    ['b', 'g', 's', 'k'],
  );
  assert.equal(dishByLabel(pickable(all, true), 'С* Дип-соус Кетчуп · 00229').item_id, 'k');
  assert.equal(dishLabel(SAUCE), '-синтетический соус · 00031');
  assert.equal(dishByLabel(all, ' Синтетический бургер · 00021 ').item_id, 'b');
  assert.equal(dishByLabel(all, 'Синтетический бургер'), null);
  assert.equal(dishLabel({ ...BURGER, name: null, num: null }), 'Удалённая позиция');
});

test('«Добавить в меню»: when the card offers it, the draft product and the link command', () => {
  const item = {
    id: '11111111-1111-4111-8111-000000000021',
    type: 'DISH',
    name: 'Синтетический бургер',
    num: '00021',
    sale_price_minor: '250000',
    deleted: false,
  };
  const menu = (hall = []) => ({ hall });
  const at = (published, in_draft) => ({
    catalog_key: 'burger',
    name_ru: 'Бургер',
    published,
    in_draft,
  });
  assert.equal(menuAddable(item, menu()), true);
  assert.equal(menuAddable(item, menu([at(false, false)])), true); // the product left the menu
  assert.equal(menuAddable(item, menu([at(true, true)])), false);
  assert.equal(menuAddable(item, menu([at(false, true)])), false); // in the draft already
  assert.equal(menuAddable(item, null), false); // before 086
  assert.equal(menuAddable(item, undefined), false); // an older server
  assert.equal(menuAddable({ ...item, deleted: true }, menu()), false);
  assert.equal(menuAddable({ ...item, type: 'GOODS' }, menu()), false);
  assert.equal(menuAddable({ ...item, name: 'Д Синтетический бургер' }, menu()), false);
  assert.equal(isWrapperName('Я Бургер'), true);
  assert.equal(isWrapperName('Ядрёный бургер'), false);

  const text = (ru) => ({ ru, kk: '' });
  const payload = {
    categories: [
      { id: 'main', name: text('Основное') },
      { id: 'burgers', name: text('Бургеры') },
    ],
    products: [{ ...emptyProduct({ categories: [{ id: 'main' }] }), id: 'cola', sku: '00021' }],
  };
  const made = menuProduct(payload, item, 'burgers', new Set(['cola']));
  assert.equal(made.existing, false);
  assert.equal(made.product.id, 'dish-00021');
  assert.equal(made.product.sku, '00021-2'); // the артикул is taken by the cola
  assert.deepEqual(made.product.name, text('Синтетический бургер'));
  assert.equal(made.product.price_minor, '250000');
  assert.equal(made.product.category_id, 'burgers');
  assert.equal(made.product.available, true); // shown once the menu is published
  assert.equal(made.product.kind, 'item');
  // A retry finds the product an earlier try put in the draft; a published one is not reused.
  const again = { ...payload, products: [...payload.products, made.product] };
  assert.equal(menuProduct(again, item, 'main', new Set(['cola'])).existing, true);
  assert.equal(
    menuProduct(again, item, 'main', new Set(['cola', 'dish-00021'])).product.id,
    'dish-00021-2',
  );
  assert.equal(
    menuProduct(payload, { ...item, num: 'с кириллицей' }, 'main', new Set()).product.id,
    'dish-11111111',
  );
  assert.deepEqual(draftLinkCommand('dish-00021', item.id, 4), {
    type: 'menu_dish_draft_link',
    catalog_key: 'dish-00021',
    item_id: item.id,
    expected_draft_revision: 4,
  });
  assert.equal(commandPermission(draftLinkCommand('x', item.id, 1)), 'nomenclature.write');
});

test('the nomenclature card carries the hall products of a dish', () => {
  const id = randomUUID();
  const card = (menu) => ({
    schema_version: 1,
    view: 'nomenclature',
    branch_id: branch,
    as_of: '2026-12-02T10:00:00.000Z',
    date: '2026-12-02',
    imported: null,
    item: {
      id,
      type: 'DISH',
      name: 'Синтетический бургер',
      num: '00021',
      code: '21',
      group_id: null,
      unit: 'порц',
      category_id: null,
      accounting_category_id: null,
      cooking_place_id: null,
      sale_price_minor: '250000',
      deleted: false,
      versions: 0,
      chart: null,
      cost_minor: null,
      cost_source: null,
      complete: false,
      missing: [],
      iiko_cost_minor: null,
      description: '',
      unit_weight: '0',
      containers: [],
      modifiers: [],
      modifier_names: {},
    },
    versions: [],
    used_in: [],
    ...(menu === undefined ? {} : { menu }),
  });
  const hall = [{ catalog_key: 'dish-00021', name_ru: null, published: false, in_draft: true }];
  assert.equal(nomenclatureCard(card(undefined), branch, id).menu, undefined); // older server
  assert.equal(nomenclatureCard(card(null), branch, id).menu, null);
  assert.equal(nomenclatureCard(card({ hall }), branch, id).menu.hall[0].in_draft, true);
  for (const bad of [{}, { hall: [{ ...hall[0], published: 'no' }] }, { hall: [{}] }])
    assert.throws(() => nomenclatureCard(card(bad), branch, id), /INVALID_RESPONSE/);
});

test('menuDishesCsv exports statuses, prices, formula-safe text and no long dashes', () => {
  const rows = [
    row(
      'burger',
      {
        hall: cell({ link: link(BURGER, 'import') }),
        glovo: cell({ menu_price_minor: 300000, suggestion: GLOVO }),
      },
      { name_ru: '=СУММ(A1)' },
    ),
    row(
      'burger:sauce:sauce',
      { hall: cell({ menu_price_minor: 0, link: link(SAUCE, 'manager', true) }) },
      { name_ru: 'Соус чесночный', product_name_ru: 'Бургер', listed: false },
    ),
    row('fries', {
      hall: cell({
        menu_price_minor: 120000,
        link: link(dish('f', 'Картофель', '00050', 'DISH', 100000), 'manager', false),
      }),
    }),
  ];
  const view = menuDishes(answer(rows), branch);
  assert.equal(cellStatusText(cell({ sold: false, menu_price_minor: null })), 'не продаётся');
  assert.equal(cellStatusText(cell()), 'не привязано');
  assert.equal(cellStatusText(cell({ suggestion: GLOVO })), 'есть предложение');
  assert.equal(cellStatusText(cell({ link: link(BURGER, 'import') })), 'проверить (импорт)');
  assert.equal(cellStatusText(cell({ link: link(BURGER, 'manager', false) })), 'цены расходятся');
  assert.equal(cellStatusText(cell({ link: link(BURGER, 'manager', true) })), 'привязано');
  const csv = menuDishesCsv(view);
  assert.deepEqual(csv[0], ['Меню и блюда PickChick', 'Версия 3']);
  assert.deepEqual(csv[1], ['Позиций в выгрузке', '3']);
  assert.equal(csv[3].length, 5 + 4 * 4);
  // First row: formula-safe name, import status in hall, suggestion in Glovo.
  assert.equal(csv[4][0], "'=СУММ(A1)");
  assert.equal(csv[4][1], 'Товар');
  assert.equal(csv[4][4], 'Да');
  assert.equal(csv[4][5], 'проверить (импорт)');
  assert.equal(csv[4][6], '2500,00');
  assert.equal(csv[4][7], 'Синтетический бургер · 00021');
  assert.equal(csv[4][8], '2500,00');
  assert.equal(csv[4][9], 'есть предложение');
  assert.equal(csv[4][10], '3000,00');
  assert.equal(csv[4][11], 'Предложено: Д Синтетический бургер · 00022');
  assert.equal(csv[4][12], '');
  // Second row: option with leading '-' modifier name escaped for spreadsheets.
  assert.equal(csv[5][1], 'Опция');
  assert.equal(csv[5][2], 'Бургер');
  assert.equal(csv[5][3], 'Соус');
  assert.equal(csv[5][4], 'Скрыта');
  assert.equal(csv[5][7], "'-синтетический соус · 00031");
  // Third row: price mismatch status and both prices.
  assert.equal(csv[6][5], 'цены расходятся');
  assert.equal(csv[6][6], '1200,00');
  assert.equal(csv[6][8], '1000,00');
  // Filtered subset export and no long dashes anywhere.
  const filtered = menuDishesCsv(view, rows.slice(2));
  assert.deepEqual(filtered[1], ['Позиций в выгрузке', '1']);
  assert.equal(filtered.length, 5);
  for (const line of csv) {
    for (const value of line) assert.doesNotMatch(value, /[–—]/);
  }
});
