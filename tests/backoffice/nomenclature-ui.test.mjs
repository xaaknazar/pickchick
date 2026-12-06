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
  nomenclatureListPrintModel,
  periodText,
  quantityText,
  tabCounts,
  versionCost,
  writeoffText,
  afterLoss,
  chartCommand,
  chartDraft,
  chartDraftProblem,
  chartPrintModel,
  decimalInput,
  draftCost,
  itemCommand,
  itemDraft,
  itemDraftProblem,
  itemStateCommand,
  lossPercent,
  nomenclatureEditable,
  tengeInput,
  tengeText,
  versionEditable,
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

test('editing (owner 02.12.2026): numbers as typed, losses, drafts and commands', () => {
  assert.equal(nomenclatureEditable({ capabilities: { nomenclature: true } }), false);
  assert.equal(nomenclatureEditable({ capabilities: { nomenclature_edit: true } }), true);
  assert.equal(decimalInput('0,250'), '0.25');
  assert.equal(decimalInput(' 12 '), '12');
  assert.equal(decimalInput('1.0000000001'), null);
  assert.equal(decimalInput('-1'), null);
  assert.equal(decimalInput('01'), null);
  assert.equal(tengeInput('2 500,5'), '250050');
  assert.equal(tengeInput('2500'), '250000');
  assert.equal(tengeInput('1,234'), null);
  assert.equal(tengeText('250050'), '2500,50');
  assert.equal(tengeText('250000'), '2500');
  // iiko: нетто = брутто × (1 − потери при холодной); the percent back from the two amounts.
  assert.equal(afterLoss('0.08', '25'), '0.06');
  assert.equal(afterLoss('1', '0'), '1');
  assert.equal(afterLoss('1', '101'), null);
  assert.equal(lossPercent('0.08', '0.06'), '25,00');
  assert.equal(lossPercent('3', '2'), '33,33');
  assert.equal(lossPercent('1', '1'), '0,00');
  assert.equal(lossPercent('0', '0'), '');
  assert.equal(lossPercent('1', '2'), '');

  const blank = itemDraft(null, 'PREPARED');
  assert.equal(blank.type, 'PREPARED');
  assert.equal(itemDraftProblem(blank, true), 'Укажите название.');
  const d = { ...blank, name: ' Сахар ', unit_id: 'u', price: '150,5', unit_weight: '1' };
  assert.equal(itemDraftProblem(d, true), 'Выберите бухгалтерскую категорию.');
  assert.equal(itemDraftProblem(d, false), null);
  d.accounting_category_id = 'a';
  d.containers.push({
    id: 'p',
    name: 'Мешок',
    num: '',
    count: '0',
    full_weight: '0',
    deleted: false,
  });
  assert.match(itemDraftProblem(d, true), /Мешок/);
  d.containers[0].count = '25';
  assert.equal(itemDraftProblem(d, true), null);
  const created = itemCommand('i', null, d);
  assert.deepEqual(
    { ...created, item: { ...created.item, containers: undefined } },
    {
      type: 'nomenclature_item_save',
      id: 'i',
      expected_updated_at: null,
      item: {
        type: 'PREPARED',
        name: 'Сахар',
        num: '',
        code: '',
        group_id: null,
        unit_id: 'u',
        category_id: null,
        accounting_category_id: 'a',
        tax_category_id: null,
        cooking_place_id: null,
        sale_price_minor: '15050',
        unit_weight: '1',
        description: '',
        containers: undefined,
      },
    },
  );
  assert.deepEqual(created.item.containers, [
    { id: 'p', name: 'Мешок', num: '', count: '25', full_weight: '0', deleted: false },
  ]);
  assert.deepEqual(itemStateCommand('i', 't', false, true), {
    type: 'nomenclature_item_state',
    id: 'i',
    expected_updated_at: 't',
    deleted: false,
    renumber: true,
  });
  assert.equal('renumber' in itemStateCommand('i', 't', true), false);

  const base = {
    id: 'v1',
    date_from: '2026-11-01',
    date_to: null,
    in_force: true,
    assembled_amount: '2',
    writeoff_strategy: 'ASSEMBLE',
    writeoff_departments: null,
    technology: 'Т',
    description: '',
    appearance: '',
    organoleptic: '',
    output_comment: '2 порции',
    lines: [
      {
        item_id: 'oil',
        name: 'Масло',
        type: 'GOODS',
        unit: 'л',
        deleted: false,
        amount_in: '0.06',
        amount_middle: '0.06',
        amount_out: '0.06',
        package_count: '0',
        unit_cost_minor: '90000',
        cost_minor: '5400',
      },
    ],
  };
  const fresh = chartDraft(base, 'create', 'v2', '2026-12-03');
  assert.equal(fresh.chart_id, 'v2');
  assert.equal(fresh.date_from, '2026-12-03');
  assert.equal(fresh.technology, 'Т');
  const edit = chartDraft(base, 'edit', 'ignored', '2026-12-03');
  assert.equal(edit.chart_id, 'v1');
  assert.equal(edit.date_from, '2026-11-01');
  assert.equal(chartDraftProblem(fresh), null);
  assert.match(chartDraftProblem({ ...fresh, assembled_amount: '0' }), /Норма закладки/);
  assert.match(chartDraftProblem({ ...fresh, lines: [] }), /добавьте ингредиент/);
  assert.match(
    chartDraftProblem({ ...fresh, lines: [{ ...fresh.lines[0], amount_in: '0' }] }),
    /брутто больше нуля/,
  );
  assert.match(
    chartDraftProblem({ ...fresh, lines: [...fresh.lines, { ...fresh.lines[0], item_id: '' }] }),
    /Строка 2/,
  );
  const unitCost = (id) => (id === 'oil' ? '90000' : null);
  assert.deepEqual(draftCost(fresh, unitCost), {
    total_minor: '5400',
    unit_minor: '2700',
    complete: true,
  });
  fresh.lines[0].amount_in = '0,08';
  fresh.lines.push({ item_id: 'x', amount_in: '1', amount_middle: '1', amount_out: '1' });
  assert.deepEqual(draftCost(fresh, unitCost), {
    total_minor: '7200',
    unit_minor: '3600',
    complete: false,
  });
  fresh.lines.pop();
  const command = chartCommand('sauce', 't', fresh, true);
  assert.equal(command.type, 'assembly_chart_save');
  assert.equal(command.mode, 'create');
  assert.equal(command.overwrite, true);
  assert.deepEqual(command.chart.lines, [
    { item_id: 'oil', amount_in: '0.08', amount_middle: '0.06', amount_out: '0.06' },
  ]);
  assert.equal('overwrite' in chartCommand('sauce', 't', fresh), false);
  // iiko's rights: today and later with «Работа с техкартой», the past only with «... в прошлом».
  assert.equal(versionEditable({ date_from: '2026-12-02' }, '2026-12-02', true, false), true);
  assert.equal(versionEditable({ date_from: '2026-12-01' }, '2026-12-02', true, false), false);
  assert.equal(versionEditable({ date_from: '2026-12-01' }, '2026-12-02', true, true), true);
});

test('chartPrintModel builds printable TTK sheet with facts, lines, sections, and plain hyphens', () => {
  const card = {
    schema_version: 1,
    branch_id: branch,
    view: 'nomenclature',
    as_of: '2026-12-01T00:00:00Z',
    date: '2026-12-01',
    imported: null,
    item: {
      ...item({ id: randomUUID(), sale_price_minor: '250000', cost_minor: '30362' }),
      unit_id: randomUUID(),
      tax_category_id: null,
      updated_at: '2026-12-01T00:00:00Z',
      description: '',
      unit_weight: '0.25',
      containers: [],
      modifiers: [],
      modifier_names: {},
    },
    versions: [],
    used_in: [],
    menu: null,
  };
  const version = {
    id: randomUUID(),
    date_from: '2026-12-01',
    date_to: null,
    in_force: true,
    assembled_amount: '1',
    writeoff_strategy: 'ASSEMBLE',
    writeoff_departments: null,
    technology: 'Обжарить филе и собрать бургер.',
    description: '',
    appearance: '',
    organoleptic: '',
    output_comment: '',
    lines: [
      {
        item_id: randomUUID(),
        name: 'Филе',
        type: 'GOODS',
        unit: 'кг',
        deleted: false,
        amount_in: '0.15',
        amount_middle: '0.14',
        amount_out: '0.12',
        package_count: '0',
        store_spec: null,
        unit_cost_minor: '200000',
        cost_minor: '30000',
      },
    ],
  };
  const sheet = chartPrintModel(card, version, { group: 'Бургеры', cookingPlace: 'Гор цех' });
  assert.equal(sheet.title, 'Технологическая карта - Бургер');
  assert.equal(sheet.rows.length, 1);
  assert.equal(sheet.rows[0][3], '0,15');
  assert.equal(sheet.footer[7], '300,00 ₸');
  assert.deepEqual(sheet.sections, [
    ['Технология приготовления', 'Обжарить филе и собрать бургер.'],
  ]);
  assert.ok(sheet.facts.some(([k, v]) => k === 'Место приготовления' && v === 'Гор цех'));
  assert.doesNotMatch(sheet.title, /[—–]/);
});

test('nomenclatureListPrintModel builds A4 list with food cost and no long dashes', () => {
  const groupId = randomUUID();
  const list = {
    branch_id: branch,
    date: '2026-12-05',
    imported: null,
    groups: [{ id: groupId, name: 'Бургеры', parent_id: null, deleted: false }],
    items: [
      item({
        name: 'Синтетический бургер',
        num: '00021',
        type: 'DISH',
        group_id: groupId,
        sale_price_minor: '250000',
        cost_minor: '50000',
      }),
      item({
        name: 'С* Филе',
        num: '00001',
        type: 'GOODS',
        unit: 'кг',
        group_id: null,
        sale_price_minor: '0',
        cost_minor: '200000',
      }),
    ],
  };
  const filter = { type: 'ALL', query: '000', group: '', deleted: false };
  const sheet = nomenclatureListPrintModel(list, list.items, filter);
  assert.equal(sheet.title, 'Номенклатура и себестоимость на 05.12.2026');
  assert.equal(sheet.rows.length, 2);
  assert.deepEqual(sheet.rows[0], [
    '1',
    '00021',
    'Синтетический бургер',
    'Блюдо',
    'порц',
    'Бургеры',
    '2500,00 ₸',
    '500,00 ₸',
    '20,0 %',
  ]);
  assert.equal(sheet.rows[1][6], '-');
  assert.equal(sheet.rows[1][8], '-');
  const hasSearchFact = sheet.facts.some(([k, v]) => k === 'Поиск' && v === '000');
  assert.equal(hasSearchFact, true);
  const texts = [
    sheet.title,
    ...sheet.facts.flat(),
    ...sheet.head,
    ...sheet.rows.flat(),
    sheet.signatures,
  ];
  for (const t of texts) assert.doesNotMatch(t, /[—–]/);
});
