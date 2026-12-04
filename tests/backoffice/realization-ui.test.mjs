// «Акт реализации» (owner 02.12.2026, stage 3 «Склад как в iiko»): the cabinet side, pure, no
// browser. Synthetic values only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { allowedPath } from '../../apps/backoffice/dist/api.js';
import { allowed } from '../../apps/backoffice/server.mjs';
import {
  actQuantity,
  channelTotals,
  positionName,
  realizationAct,
  realizationCsv,
  realizationPrintModel,
} from '../../apps/backoffice/dist/realization-model.js';
import { writeoffText } from '../../apps/backoffice/dist/nomenclature-model.js';

const branch = randomUUID();
const BURGER = {
  item_id: randomUUID(),
  name: 'Синтетический бургер',
  num: '00021',
  type: 'DISH',
  deleted: false,
};
const position = (over = {}) => ({
  channel: 'hall',
  catalog_key: 'burger',
  kind: 'product',
  name_ru: 'Бургер',
  product_name_ru: 'Бургер',
  quantity: 3,
  item: BURGER,
  status: 'ok',
  cost_minor: '91086',
  complete: true,
  ...over,
});
const SAUCE = position({
  catalog_key: 'burger:extra:sauce',
  kind: 'option',
  name_ru: 'Соус',
  quantity: 2,
  item: null,
  status: 'no_link',
  cost_minor: null,
  complete: false,
});
function answer(over = {}) {
  return {
    schema_version: 1,
    branch_id: branch,
    view: 'nomenclature',
    mode: 'realization',
    as_of: '2026-12-02T10:00:00.000Z',
    date: '2026-12-01',
    department: { id: randomUUID(), name: 'Синтетическая точка' },
    sources: { pos: true, truncated: false },
    orders: { orders: 4, excluded: 1, without_revenue: 0, unknown_lines: 0 },
    channels: ['hall', 'glovo', 'yandex_eda', 'wolt'],
    positions: [
      position(),
      SAUCE,
      position({ channel: 'glovo', quantity: 1, cost_minor: '35362' }),
    ],
    goods: [
      {
        item_id: randomUUID(),
        name: 'С* Синтетическая соль',
        num: '00003',
        type: 'GOODS',
        deleted: false,
        unit: 'кг',
        kind: 'goods',
        quantity: '0.0048',
        unit_cost_minor: '10000',
        cost_minor: '48',
      },
    ],
    unlinked: [SAUCE],
    warnings: [{ code: 'NESTED_NO_CHART', item_id: randomUUID(), name: 'Синтетическая заготовка' }],
    totals: {
      positions: 3,
      sold_quantity: 6,
      unlinked: 1,
      unlinked_quantity: 2,
      goods: 1,
      cost_minor: '48',
      complete: false,
    },
    ...over,
  };
}

test('ops/nomenclature?realization=<day> in the cabinet, the operator proxy and the gateway', async () => {
  for (const [query, ok] of Object.entries({
    'realization=2026-12-01': true,
    'realization=01.12.2026': false,
    'realization=2026-12-01&realization=2026-12-02': false,
    'realization=2026-12-01&date=2026-12-01': false,
    'realization=2026-12-01&menu=dishes': false,
    [`realization=2026-12-01&id=${randomUUID()}`]: false,
    'menu=dishes': true,
  })) {
    const path = `operations/branches/${branch}/ops/nomenclature?${query}`;
    assert.equal(allowedPath(path), ok, 'cabinet ' + query);
    assert.equal(
      allowed('GET', `/v1/admin/backoffice/branches/${branch}/ops/nomenclature?${query}`),
      ok,
      'proxy ' + query,
    );
  }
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
  for (const module of ['realization', 'realization-model'])
    assert.match(server, new RegExp(`'${module}',`), module + ' is served');
});

test('the answer is checked against the branch and the day', () => {
  const act = realizationAct(answer(), branch, '2026-12-01');
  assert.equal(act.totals.cost_minor, '48');
  assert.equal(act.unlinked[0].status, 'no_link');
  assert.throws(() => realizationAct(answer(), randomUUID(), '2026-12-01'), /INVALID_RESPONSE/);
  assert.throws(() => realizationAct(answer(), branch, '2026-12-02'), /INVALID_RESPONSE/);
  assert.throws(
    () => realizationAct(answer({ mode: undefined }), branch, '2026-12-01'),
    /INVALID_RESPONSE/,
  );
  assert.throws(
    () =>
      realizationAct(
        answer({ goods: [{ ...answer().goods[0], quantity: '0,0048' }] }),
        branch,
        '2026-12-01',
      ),
    /INVALID_RESPONSE/,
  );
  assert.throws(
    () => realizationAct(answer({ positions: [position({ status: 'x' })] }), branch, '2026-12-01'),
    /INVALID_RESPONSE/,
  );
  assert.throws(
    () =>
      realizationAct(
        answer({ warnings: [{ code: 'X', item_id: 'a', name: null }] }),
        branch,
        '2026-12-01',
      ),
    /INVALID_RESPONSE/,
  );
});

test('quantities, names, channel totals and the CSV', () => {
  const act = realizationAct(answer(), branch, '2026-12-01');
  assert.equal(actQuantity('0.0048', 'кг'), '0,0048 кг');
  assert.equal(actQuantity('5'), '5');
  assert.equal(positionName(SAUCE), 'Соус (Бургер)');
  assert.deepEqual(channelTotals(act), [
    { channel: 'hall', sold: 5, unlinked: 2 },
    { channel: 'glovo', sold: 1, unlinked: 0 },
  ]);
  const csv = realizationCsv(act);
  assert.deepEqual(csv[0], ['Акт реализации', '2026-12-01', 'Синтетическая точка']);
  assert.deepEqual(csv[3], [
    'товар',
    '00003',
    'С* Синтетическая соль',
    'кг',
    '0,0048',
    '100,00',
    '0,48',
  ]);
  assert.deepEqual(csv[4], ['Итого', '', '', '', '', '', '0,48']);
  assert.deepEqual(csv.at(-2), [
    'Зал, приложение, киоск',
    'Соус (Бургер)',
    '2',
    '',
    '',
    '',
    'нет блюда в «Меню и блюда»',
  ]);
  assert.equal(csv.at(-1)[0], 'Glovo');
  for (const row of csv) for (const cell of row) assert.doesNotMatch(cell, /[—–]/);
});

test('the card says the same write-off as the act: iiko departments filter', () => {
  const v = (spec) => ({ writeoff_strategy: 'DIRECT', writeoff_departments: spec });
  const none = new Map();
  assert.equal(writeoffText(v(null), none), 'Списывать готовое изделие');
  assert.equal(
    writeoffText(v({ departments: [], inverse: true }), none),
    'Списывать готовое изделие на всех точках',
  );
  assert.equal(
    writeoffText(v({ departments: [], inverse: false }), none),
    'Списывать ингредиенты на всех точках',
  );
});

test('realizationPrintModel: printable A4 sheet has title, meta, unlinked, goods, positions, signatures', () => {
  const act = realizationAct(answer(), branch, '2026-12-01');
  const sheet = realizationPrintModel(act);
  assert.equal(sheet.title, 'Акт реализации за 01.12.2026');
  assert.ok(sheet.meta.some((m) => m.includes('Точка iiko: Синтетическая точка')));
  assert.ok(sheet.meta.some((m) => m.includes('0,48 ₸ (неполная)')));
  assert.equal(sheet.unlinked.length, 1);
  assert.equal(sheet.goods.length, 1);
  assert.deepEqual(sheet.goods[0], [
    '1',
    '00003',
    'С* Синтетическая соль',
    'товар',
    '0,0048 кг',
    '100 ₸',
    '0,48 ₸',
  ]);
  assert.equal(sheet.goodsTotal, '0,48 ₸');
  assert.equal(sheet.positions.length, 3);
  assert.equal(sheet.warnings.length, 1);
  assert.deepEqual(sheet.signatures, ['Управляющий', 'Бухгалтер-калькулятор']);
  for (const s of [sheet.title, ...sheet.meta, ...sheet.warnings, ...sheet.signatures])
    assert.doesNotMatch(s, /[—–]/);
});
