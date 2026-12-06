// «Цены Wolt из iiko» (owner 06.12.2026): the Wolt wrapper «В …» of every menu product and its
// price, pure. Synthetic names and prices shaped like the owner's iiko (no real export here).
import test from 'node:test';
import assert from 'node:assert/strict';
import { isWoltPricesQuery, planWoltPrices } from '../dist/index.js';

const item = (id, type, name, price = 0, card = []) => ({
  id,
  type,
  name,
  num: id.padStart(5, '0').slice(-5),
  sale_price_minor: String(price * 100),
  card,
});
const product = (id, name_ru, wolt = null, available = true) => ({
  id,
  name_ru,
  available,
  wolt_minor: wolt,
});
const items = (...list) => new Map(list.map((i) => [i.id, i]));
const links = (hall = {}, wolt = {}) => ({
  hall: new Map(Object.entries(hall)),
  wolt: new Map(Object.entries(wolt)),
});
const BAG = item('900', 'GOODS', 'У* Синтетический пакет');
const CUP = item('901', 'GOODS', 'У* Синтетический стакан');
const COLA = item('910', 'GOODS', 'С* Синтетическая кола 500мл');
const FUSE = item('911', 'GOODS', 'С* Синтетический чай 500мл (в ассортименте)');
const BREAD = item('912', 'GOODS', 'С* Синтетический хлеб');
const BUTTER = item('913', 'PREPARED', 'П* Синтетическое масло');
const TOASTED = item('914', 'PREPARED', 'Б* Синтетический тост', 0, ['912', '913']);
const SAUCE = item('915', 'PREPARED', 'Упак Синтетический соус');

test('the query', () => {
  assert.equal(isWoltPricesQuery({ menu: 'wolt_prices' }), true);
  assert.equal(isWoltPricesQuery({ menu: 'dishes' }), false);
  assert.equal(isWoltPricesQuery(null), false);
});

test('a wrapper by its card, by the contents of the hall card, by name; prices against the draft', () => {
  const nomenclature = items(
    BAG,
    CUP,
    COLA,
    FUSE,
    BREAD,
    BUTTER,
    TOASTED,
    SAUCE,
    // Combo: the wrapper's card holds the hall dish and the packaging.
    item('1', 'DISH', 'Синтетик Комбо', 3690, []),
    item('2', 'DISH', 'В Синтетик Комбо ', 4390, ['1', '900']),
    item('3', 'DISH', 'Д Синтетик Комбо', 4190, ['1', '900']),
    // Drink: the hall dish is the goods; the wrapper holds the same goods, another name.
    item('10', 'DISH', 'Синтетическая кола', 690, ['910']),
    item('11', 'DISH', 'В Кола 500 мл', 790, ['910']),
    // Two flavours share one goods: the name decides.
    item('20', 'DISH', 'Чай персик 0,5', 690, ['911']),
    item('21', 'DISH', 'Чай лимон 0,5', 690, ['911']),
    item('22', 'DISH', 'В Чай персик 0,5', 790, ['911']),
    item('23', 'DISH', 'В Чай лимон 0,5', 790, ['911']),
    item('24', 'DISH', 'В Чай арбуз 0,5', 790, ['911']),
    // Toast: the hall card is a semi-finished item, the wrapper holds its card.
    item('30', 'DISH', 'Тост доп', 290, ['914']),
    item('31', 'DISH', 'В Тост', 490, ['912', '913']),
    // Sauce: no card in common with any wrapper, the name finds it.
    item('40', 'DISH', 'Соус 300 г', 990, ['999']),
    item('41', 'DISH', 'В Соус 300 мл', 1290, ['915', '901']),
    // A wrapper without a price.
    item('50', 'DISH', 'Синтетический ролл', 1990, []),
    item('51', 'DISH', 'В Синтетический ролл', 0, ['50']),
  );
  const plan = planWoltPrices(
    [
      product('combo', 'Синтетик Комбо', 439000),
      product('cola', 'Кола', 690_00),
      product('peach', 'Чай персик'),
      product('lemon', 'Чай лимон', null, false),
      product('toast', 'Тост 1 шт'),
      product('sauce', 'Соус 300 г'),
      product('roll', 'Синтетический ролл'),
      product('nothing', 'Синтетика без блюда'),
    ],
    nomenclature,
    links({ combo: '1', cola: '10', peach: '20', lemon: '21', toast: '30' }),
  );
  const by = Object.fromEntries(plan.rows.map((r) => [r.product_id, r]));
  const brief = (r) => [r.status, r.method, r.wrapper?.item_id ?? null, r.proposed_minor, r.change];
  assert.deepEqual(brief(by.combo), ['ready', 'chart', '2', 439000, 'same']);
  assert.equal(by.combo.wrapper.name, 'В Синтетик Комбо', 'names are trimmed');
  assert.deepEqual(by.combo.hall, {
    item_id: '1',
    name: 'Синтетик Комбо',
    num: '00001',
    source: 'link',
  });
  assert.deepEqual(brief(by.cola), ['ready', 'contents', '11', 79000, 'change']);
  assert.deepEqual(brief(by.peach), ['ready', 'contents_name', '22', 79000, 'new']);
  assert.deepEqual(brief(by.lemon), ['ready', 'contents_name', '23', 79000, 'new']);
  assert.equal(by.lemon.listed, false);
  assert.deepEqual(brief(by.toast), ['ready', 'contents', '31', 49000, 'new']);
  // The hall dish by the product's name (no hall link), the wrapper by name.
  assert.deepEqual(brief(by.sauce), ['ready', 'name', '41', 129000, 'new']);
  assert.equal(by.sauce.hall.source, 'name');
  assert.deepEqual(brief(by.roll), ['unmatched', 'chart', '51', null, null]);
  assert.equal(by.roll.reason, 'NO_PRICE');
  assert.deepEqual(brief(by.nothing), ['unmatched', null, null, null, null]);
  assert.equal(by.nothing.reason, 'NO_HALL_DISH');
  assert.deepEqual(plan.summary, {
    products: 8,
    ready: 6,
    to_write: 5,
    same: 1,
    ambiguous: 0,
    unmatched: 2,
    wrappers: 8,
    wrappers_unused: 1,
  });
  assert.deepEqual(
    plan.wrappers.filter((w) => !w.product_ids.length).map((w) => w.name),
    ['В Чай арбуз 0,5'],
  );
  // Only Wolt wrappers are listed, never Glovo or Yandex.
  assert.equal(
    plan.wrappers.some((w) => w.name.startsWith('Д ')),
    false,
  );
});

test('several candidates, a shared wrapper, the owner link and a deleted linked dish', () => {
  const nomenclature = items(
    FUSE,
    item('20', 'DISH', 'Чай персик', 690, ['911']),
    item('22', 'DISH', 'В Чай манго', 790, ['911']),
    item('23', 'DISH', 'В Чай ананас', 790, ['911']),
    item('30', 'DISH', 'Бургер', 1990),
    item('31', 'DISH', 'В Бургер', 2590, ['30']),
    item('32', 'DISH', 'В Бургер большой', 2990, ['30']),
    item('40', 'DISH', 'Кола', 690),
    item('41', 'DISH', 'В Кола', 790),
  );
  const plan = planWoltPrices(
    [
      product('tea', 'Чай персик'),
      product('burger', 'Бургер'),
      product('burger-big', 'Большой бургер'),
      product('cola', 'Кола'),
      product('cola-2', 'Кола'),
      product('gone', 'Удалённое'),
    ],
    nomenclature,
    links(
      { tea: '20', burger: '30', 'burger-big': '30', cola: '40' },
      { 'burger-big': '32', gone: 'deleted-item' },
    ),
  );
  const by = Object.fromEntries(plan.rows.map((r) => [r.product_id, r]));
  // Two flavours fit by contents and none by name: the owner picks.
  assert.equal(by.tea.status, 'ambiguous');
  assert.equal(by.tea.reason, 'SEVERAL_WRAPPERS');
  assert.deepEqual(by.tea.candidates.map((c) => c.item_id).sort(), ['22', '23']);
  assert.equal(by.tea.proposed_minor, null);
  // Two wrappers hold the burger: the name narrows to one; the owner's link wins elsewhere.
  assert.equal(by.burger.status, 'ready');
  assert.equal(by.burger.wrapper.item_id, '31');
  assert.equal(by.burger.method, 'chart');
  assert.equal(by['burger-big'].method, 'link');
  assert.equal(by['burger-big'].proposed_minor, 299000);
  // The same wrapper for two products: neither is proposed.
  assert.equal(by.cola.status, 'ambiguous');
  assert.equal(by.cola.reason, 'SHARED_WRAPPER');
  assert.equal(by['cola-2'].reason, 'SHARED_WRAPPER');
  assert.equal(by.cola.proposed_minor, null);
  assert.equal(by.gone.reason, 'LINKED_DISH_MISSING');
  assert.equal(plan.summary.ambiguous, 3);
});
