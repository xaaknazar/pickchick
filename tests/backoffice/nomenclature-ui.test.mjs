// «Номенклатура и техкарты» (owner 01.12.2026): the cabinet side, pure, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { allowedPath } from '../../apps/backoffice/dist/api.js';
import { allowed } from '../../apps/backoffice/server.mjs';
import {
  agreesWithIiko,
  filterItems,
  foodCost,
  groupOptions,
  groupPath,
  nomenclatureAvailable,
  nomenclatureCard,
  nomenclatureCsv,
  nomenclatureList,
  periodText,
  quantityText,
  tabCounts,
  versionCost,
  writeoffText,
} from '../../apps/backoffice/dist/nomenclature-model.js';

const branch = randomUUID();
const item = (over) => ({
  id: randomUUID(),
  type: 'DISH',
  name: 'Бургер',
  num: '00021',
  code: '21',
  group_id: null,
  unit: 'порц',
  category_id: null,
  accounting_category_id: null,
  cooking_place_id: null,
  sale_price_minor: '250000',
  deleted: false,
  versions: 1,
  chart: 'c',
  cost_minor: '30362',
  cost_source: 'chart',
  complete: true,
  missing: [],
  iiko_cost_minor: '30362',
  ...over,
});
const groups = [
  { id: 'k', parent_id: null, name: 'Кухня', num: '1', deleted: false },
  { id: 's', parent_id: 'k', name: 'Заготовки', num: '2', deleted: false },
  { id: 'a', parent_id: 'k', name: 'Архив', num: '3', deleted: true },
  { id: 'u', parent_id: null, name: 'Упаковка', num: '4', deleted: false },
];
const list = (items) => ({
  schema_version: 1,
  view: 'nomenclature',
  branch_id: branch,
  as_of: '2026-12-01T10:00:00.000Z',
  date: '2026-12-01',
  imported: null,
  groups,
  refs: [],
  items,
});

test('ops/nomenclature in the cabinet, the operator proxy and the gateway', async () => {
  const id = randomUUID();
  for (const [path, ok] of Object.entries({
    nomenclature: true,
    'nomenclature?date=2026-12-01': true,
    [`nomenclature?id=${id}`]: true,
    [`nomenclature?id=${id}&date=2026-12-01`]: true,
    'nomenclature?id=x': false,
    'nomenclature?date=1.12.2026': false,
    'nomenclature?view=x': false,
    [`nomenclature?id=${id}&id=${id}`]: false,
    'nomenclature/x': false,
    nomenclatures: false,
  })) {
    assert.equal(allowedPath(`operations/branches/${branch}/ops/${path}`), ok, 'cabinet ' + path);
    assert.equal(
      allowed('GET', `/v1/admin/backoffice/branches/${branch}/ops/${path}`),
      ok,
      'proxy ' + path,
    );
  }
  assert.equal(allowed('POST', `/v1/admin/backoffice/branches/${branch}/ops/nomenclature`), false);
  const caddy = await readFile(
    new URL('../../infra/public-staging/gateway.Caddyfile', import.meta.url),
    'utf8',
  );
  const regex = new RegExp(/path_regexp backoffice_get (\S+)/.exec(caddy)[1]);
  assert.equal(regex.test(`/v1/admin/backoffice/branches/${branch}/ops/nomenclature`), true);
  assert.equal(regex.test(`/v1/admin/backoffice/branches/${branch}/ops/nomenclature/x`), false);
  const server = await readFile(
    new URL('../../apps/backoffice/server.mjs', import.meta.url),
    'utf8',
  );
  for (const module of ['nomenclature', 'nomenclature-model'])
    assert.match(server, new RegExp(`'${module}',`), module + ' is served');
});

test('the list: tabs, search by name or артикул, the group with its subgroups, deleted', () => {
  const v = nomenclatureList(
    list([
      item({ name: 'Бургер', group_id: 'k' }),
      item({ name: 'Соус', type: 'MODIFIER', num: '00031', group_id: 's' }),
      item({ name: 'Филе', type: 'GOODS', num: '00001', group_id: 's' }),
      item({ name: 'Коробка', type: 'GOODS', num: '00004', group_id: 'u' }),
      item({ name: 'Старое', type: 'GOODS', num: '00005', deleted: true }),
    ]),
    branch,
  );
  const names = (f) =>
    filterItems(v, { type: 'ALL', query: '', group: '', deleted: false, ...f }).map((i) => i.name);
  assert.deepEqual(names({}), ['Бургер', 'Коробка', 'Соус', 'Филе']);
  assert.deepEqual(names({ type: 'GOODS' }), ['Коробка', 'Филе']);
  assert.deepEqual(names({ type: 'GOODS', deleted: true }), ['Коробка', 'Старое', 'Филе']);
  assert.deepEqual(names({ query: '0003' }), ['Соус']);
  assert.deepEqual(names({ query: 'фил' }), ['Филе']);
  assert.deepEqual(names({ group: 'k' }), ['Бургер', 'Соус', 'Филе'], 'with the subgroups');
  assert.deepEqual(names({ group: 's' }), ['Соус', 'Филе']);
  assert.deepEqual(tabCounts(v, false), {
    ALL: 4,
    DISH: 1,
    GOODS: 2,
    MODIFIER: 1,
    PREPARED: 0,
    SERVICE: 0,
  });
  assert.equal(tabCounts(v, true).GOODS, 3);
  assert.deepEqual(
    groupOptions(groups).map((g) => [g.label, g.depth]),
    [
      ['Кухня', 0],
      ['Заготовки', 1],
      ['Упаковка', 0],
    ],
  );
  assert.equal(groupOptions(groups, true).length, 4);
  assert.equal(groupPath(groups, 's'), 'Кухня / Заготовки');
  const csv = nomenclatureCsv(
    v,
    filterItems(v, { type: 'ALL', query: '', group: '', deleted: false }),
  );
  assert.equal(csv[0][0], 'Название');
  assert.deepEqual(csv[1].slice(0, 8), [
    'Бургер',
    '00021',
    'Блюдо',
    'порц',
    'Кухня',
    '2500,00',
    '303,62',
    '303,62',
  ]);
  assert.throws(
    () => nomenclatureList(list([item({ cost_minor: 1 })]), branch),
    /INVALID_RESPONSE/,
  );
  assert.throws(() => nomenclatureList(list([item({ type: 'X' })]), branch), /INVALID_RESPONSE/);
  assert.throws(() => nomenclatureList(list([]), 'other'), /INVALID_RESPONSE/);
  assert.equal(nomenclatureAvailable({ capabilities: { nomenclature: true } }), true);
  assert.equal(nomenclatureAvailable({ capabilities: { costing: true } }), false);
});

test('the card: periods, write-off in words, food cost, quantities, agreement with iiko', () => {
  assert.equal(
    periodText({ date_from: '2026-11-01', date_to: '2026-12-01' }),
    'с 01.11.2026 по 30.11.2026',
  );
  assert.equal(periodText({ date_from: '2026-12-01', date_to: null }), 'с 01.12.2026');
  const departments = new Map([['d', 'Абай Плаза']]);
  const v = (strategy, spec) => ({ writeoff_strategy: strategy, writeoff_departments: spec });
  assert.equal(
    writeoffText(v('ASSEMBLE', null), departments),
    'Списывать ингредиенты (по техкарте)',
  );
  assert.equal(
    writeoffText(v('DIRECT', { departments: ['d'], inverse: false }), departments),
    'Списывать готовое изделие на: Абай Плаза',
  );
  assert.equal(
    writeoffText(v('DIRECT', { departments: ['d'], inverse: true }), departments),
    'Списывать готовое изделие, кроме: Абай Плаза',
  );
  assert.equal(foodCost('30362', '250000'), '12,1 %');
  assert.equal(foodCost(null, '250000'), null);
  assert.equal(foodCost('100', '0'), null);
  assert.equal(quantityText('0.0416', 'л'), '0,0416 л');
  assert.equal(agreesWithIiko({ cost_minor: '100', iiko_cost_minor: '101' }), true);
  assert.equal(agreesWithIiko({ cost_minor: '100', iiko_cost_minor: '105' }), false);
  assert.equal(agreesWithIiko({ cost_minor: null, iiko_cost_minor: '105' }), null);
  const id = randomUUID();
  const version = {
    id: 'c',
    date_from: '2026-12-01',
    date_to: null,
    in_force: true,
    assembled_amount: '1',
    writeoff_strategy: 'ASSEMBLE',
    writeoff_departments: null,
    technology: '',
    description: '',
    appearance: '',
    organoleptic: '',
    output_comment: '',
    lines: [
      {
        item_id: 'f',
        name: 'Филе',
        type: 'GOODS',
        unit: 'кг',
        deleted: false,
        amount_in: '1',
        amount_middle: '0.95',
        amount_out: '0.95',
        package_count: '0',
        unit_cost_minor: '200000',
        cost_minor: '200000',
      },
      {
        item_id: 's',
        name: 'Соль',
        type: 'GOODS',
        unit: 'кг',
        deleted: false,
        amount_in: '0.01',
        amount_middle: '0.01',
        amount_out: '0.01',
        package_count: '0',
        unit_cost_minor: null,
        cost_minor: null,
      },
    ],
  };
  assert.deepEqual(versionCost(version), { total_minor: '200000', complete: false });
  const card = nomenclatureCard(
    {
      ...list([]),
      item: {
        ...item({ id }),
        description: '',
        unit_weight: '0',
        containers: [],
        modifiers: [],
        modifier_names: {},
      },
      versions: [version],
      used_in: [],
    },
    branch,
    id,
  );
  assert.equal(card.versions.length, 1);
  assert.throws(
    () =>
      nomenclatureCard(
        {
          ...list([]),
          item: item({ id }),
          versions: [{ ...version, assembled_amount: 'x' }],
          used_in: [],
        },
        branch,
        id,
      ),
    /INVALID_RESPONSE/,
  );
  assert.throws(
    () => nomenclatureCard({ ...list([]), item: item(), versions: [], used_in: [] }, branch, id),
    /INVALID_RESPONSE/,
  );
});
