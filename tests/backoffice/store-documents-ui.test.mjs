// «Склад» как в iiko (owner 02-03.12.2026, stage 3): the cabinet side, pure, no browser.
// Synthetic values only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { allowedPath, reasonMessage } from '../../apps/backoffice/dist/api.js';
import { allowed } from '../../apps/backoffice/server.mjs';
import { commandPermission, RIGHTS_TEXT } from '../../apps/backoffice/dist/operations-model.js';
import { auditAction } from '../../apps/backoffice/dist/audit-model.js';
import {
  ACCOUNT_LABELS,
  DOCUMENT_TYPE_LABELS,
  MANUAL_TYPES,
  STATE_LABELS,
  almatyMoment,
  amountText,
  balanceRows,
  balancesView,
  blankLine,
  commandReason,
  defaultStore,
  documentActions,
  documentTitle,
  documentView,
  documentsQuery,
  documentsView,
  draftOf,
  draftProblem,
  draftSum,
  inventoryDifference,
  momentText,
  moneyText,
  newDraft,
  pastBlocked,
  periodProblem,
  positionsText,
  priceMinor,
  SALES_ITEM_WARNING_LABELS,
  SALES_WARNING_LABELS,
  salesActCommand,
  salesActHeadline,
  salesActReason,
  salesActResult,
  salesDayProblem,
  salesWarningText,
  saveCommand,
  stateCommand,
  storeChoices,
  storeDocumentsAvailable,
  storeDocumentsEditable,
  storeText,
  storesView,
  unitPrice,
} from '../../apps/backoffice/dist/store-documents-model.js';

const branch = randomUUID();
const KITCHEN = randomUUID(),
  BAR = randomUUID(),
  OLD = randomUUID();
const STORES = [
  { id: KITCHEN, name: 'Склад Кухня', is_default: true, deleted: false },
  { id: BAR, name: 'Склад Бар', is_default: false, deleted: false },
  { id: OLD, name: 'Склад Старый', is_default: false, deleted: true },
];
const FILLET = randomUUID(),
  SALT = randomUUID();
const header = (over = {}) => ({
  id: randomUUID(),
  document_type: 'incoming_invoice',
  number: '12',
  date_at: '2026-12-03T09:30',
  status: 'processed',
  store_id: KITCHEN,
  store_to_id: null,
  counteragent: 'ТОО Синтетический поставщик',
  account: '',
  comment: '',
  revision: 2,
  source: 'manager',
  source_day: null,
  updated_at: '2026-12-03T04:31:00.000Z',
  ...over,
});
const line = (over = {}) => ({
  line_no: 1,
  item_id: FILLET,
  num: '00001',
  name: 'С* Синтетическое филе',
  type: 'GOODS',
  unit: 'кг',
  amount: '2.500000000',
  sum_minor: '500000',
  actual_amount: null,
  book_amount: null,
  direction: null,
  cost_minor: null,
  ...over,
});

test('ops/nomenclature?store=… in the cabinet and the operator proxy', async () => {
  const doc = randomUUID();
  for (const [query, ok] of Object.entries({
    'store=stores': true,
    'store=stores&at=2026-12-03T10:00': false,
    'store=balances': true,
    'store=balances&at=2026-12-03T10:00': true,
    'store=balances&at=2026-12-03': false,
    'store=balances&at=2026-12-03T10:00&at=2026-12-03T11:00': false,
    'store=documents&from=2026-12-01&to=2026-12-03': true,
    [`store=documents&from=2026-12-01&to=2026-12-03&type=writeoff&store_id=${KITCHEN}`]: true,
    'store=documents&from=2026-12-01': false,
    'store=documents&from=2026-12-01&to=2026-12-03&store_id=kitchen': false,
    'store=documents&from=2026-12-01&to=2026-12-03&type=WRITE OFF': false,
    'store=documents&from=2026-12-01&to=2026-12-03&date=2026-12-01': false,
    [`store=document&id=${doc}`]: true,
    'store=document&id=12': false,
    'store=document': false,
    [`store=document&id=${doc}&menu=dishes`]: false,
    'store=other': false,
    'store=balances&realization=2026-12-01': false,
    'menu=dishes': true,
    'realization=2026-12-01': true,
  })) {
    const path = `operations/branches/${branch}/ops/nomenclature?${query}`;
    assert.equal(allowedPath(path), ok, 'cabinet ' + query);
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
  for (const module of ['store-documents', 'store-documents-model', 'store-opening-import'])
    assert.match(server, new RegExp(`'${module}',`), module + ' is served');
});

test('capabilities, rights, reasons and the audit in words', () => {
  assert.equal(storeDocumentsAvailable({ capabilities: { store_documents: true } }), true);
  assert.equal(storeDocumentsAvailable({ features: { store_documents: true } }), true);
  assert.equal(storeDocumentsAvailable({ capabilities: { store_documents: 'yes' } }), false);
  assert.equal(storeDocumentsAvailable(null), false);
  assert.equal(storeDocumentsEditable({ capabilities: { store_documents_edit: true } }), true);
  assert.equal(storeDocumentsEditable({ capabilities: { store_documents: true } }), false);
  assert.equal(commandPermission({ type: 'store_document_save' }), 'store_docs.write');
  assert.equal(commandPermission({ type: 'store_document_state' }), 'store_docs.write');
  assert.ok(RIGHTS_TEXT['store_docs.write']);
  assert.match(RIGHTS_TEXT['store_docs.write_past'], /управляющий/);
  for (const reason of [
    'STORE_PAST_DATE',
    'STORE_UNKNOWN',
    'ITEM_UNKNOWN',
    'AUTO_DOCUMENT',
    'DOCUMENT_DELETED',
  ])
    assert.ok(reasonMessage(reason), reason);
  assert.equal(auditAction('store_document_save').section, 'Склад');
  assert.equal(auditAction('store_document_state').section, 'Склад');
});

test('labels of iiko: document types, accounts and states', () => {
  assert.equal(DOCUMENT_TYPE_LABELS.incoming_invoice, 'Приходная накладная');
  assert.equal(DOCUMENT_TYPE_LABELS.outgoing_invoice, 'Расходная накладная');
  assert.equal(DOCUMENT_TYPE_LABELS.writeoff, 'Акт списания');
  assert.equal(DOCUMENT_TYPE_LABELS.internal_transfer, 'Внутреннее перемещение');
  assert.equal(DOCUMENT_TYPE_LABELS.processing, 'Акт переработки');
  assert.equal(DOCUMENT_TYPE_LABELS.inventory, 'Инвентаризация');
  assert.equal(DOCUMENT_TYPE_LABELS.sales, 'Акт реализации');
  assert.equal(MANUAL_TYPES.includes('sales'), false);
  assert.equal(MANUAL_TYPES.length, 6);
  assert.equal(ACCOUNT_LABELS.staff_meal, '6.06 Питание персонала');
  assert.equal(ACCOUNT_LABELS.representation, '6.03 Представительские расходы');
  assert.equal(ACCOUNT_LABELS.dish_removal, '5.07 Удаление блюд со списанием');
  assert.equal(ACCOUNT_LABELS.spoilage, 'Истек срок хранения (порча)');
  assert.equal(Object.keys(ACCOUNT_LABELS).length, 8);
  assert.deepEqual(Object.values(STATE_LABELS), ['Не проведён', 'Проведён', 'Удалён']);
  const texts = [
    ...Object.values(DOCUMENT_TYPE_LABELS),
    ...Object.values(ACCOUNT_LABELS),
    ...Object.values(STATE_LABELS),
  ];
  for (const t of texts) {
    assert.doesNotMatch(t, /[—–]/);
    assert.doesNotMatch(t.toLowerCase(), /тест/);
  }
});

test('the four views are checked before the page trusts them', () => {
  assert.deepEqual(storesView({ stores: STORES }, branch), STORES);
  assert.deepEqual(storesView({ schema_version: 1, branch_id: branch, stores: [] }, branch), []);
  assert.throws(() => storesView({ branch_id: randomUUID(), stores: [] }, branch), /INVALID/);
  assert.throws(() => storesView({ stores: [{ ...STORES[0], id: 'kitchen' }] }, branch), /INVALID/);
  assert.throws(() => storesView({ stores: [{ ...STORES[0], deleted: 0 }] }, branch), /INVALID/);

  const row = {
    store_id: KITCHEN,
    item_id: FILLET,
    num: '00001',
    name: 'С* Синтетическое филе',
    type: 'GOODS',
    unit: 'кг',
    amount: '-0.250000000',
    sum_minor: '-5000',
    avg_cost_minor: '20000',
  };
  const b = balancesView(
    { at: '2026-12-03T10:00', stores: STORES, rows: [row] },
    branch,
    '2026-12-03T10:00',
  );
  assert.equal(b.rows[0].amount, '-0.250000000');
  assert.throws(
    () =>
      balancesView(
        { at: '2026-12-03T10:00', stores: STORES, rows: [row] },
        branch,
        '2026-12-03T11:00',
      ),
    /INVALID/,
  );
  for (const bad of [{ amount: '1,5' }, { sum_minor: 50 }, { store_id: null }, { amount: '1e3' }])
    assert.throws(
      () =>
        balancesView(
          { at: '2026-12-03T10:00', stores: STORES, rows: [{ ...row, ...bad }] },
          branch,
        ),
      /INVALID/,
      JSON.stringify(bad),
    );
  // '' for a deleted item (the server's itemsOf) and null are both empty texts.
  assert.equal(
    balancesView({ at: '2026-12-03T10:00', stores: [], rows: [{ ...row, name: null }] }, branch)
      .rows[0].name,
    '',
  );

  const list = documentsView(
    {
      stores: STORES,
      documents: [
        { ...header(), sum_minor: '500000', lines: 1 },
        {
          ...header({ document_type: 'writeoff', status: 'new', account: 'spoilage', number: '3' }),
          sum_minor: null,
          lines: 2,
        },
      ],
      truncated: false,
    },
    branch,
  );
  assert.equal(list.documents.length, 2);
  assert.equal(list.documents[1].account, 'spoilage');
  for (const bad of [
    { status: 'posted' },
    { document_type: 'receipt' },
    { account: 'kitchen' },
    { date_at: '2026-12-03 09:30' },
    { date_at: '2026-12-03T04:30:00Z' },
    { revision: 0 },
    { sum_minor: 5000 },
    { lines: '1' },
    { store_to_id: 'bar' },
  ])
    assert.throws(
      () =>
        documentsView(
          { documents: [{ ...header(), sum_minor: '1', lines: 1, ...bad }], truncated: false },
          branch,
        ),
      /INVALID/,
      JSON.stringify(bad),
    );
  assert.throws(() => documentsView({ documents: [] }, branch), /INVALID/);

  const h = header();
  const one = documentView({ stores: STORES, document: { ...h, lines: [line()] } }, branch, h.id);
  assert.equal(one.document.lines[0].amount, '2.500000000');
  assert.throws(
    () => documentView({ document: { ...h, lines: [line()] } }, branch, randomUUID()),
    /INVALID/,
  );
  for (const bad of [
    { direction: 'up' },
    { cost_minor: 1 },
    { book_amount: '1,0' },
    { line_no: '1' },
  ])
    assert.throws(
      () => documentView({ document: { ...h, lines: [line(bad)] } }, branch, h.id),
      /INVALID/,
      JSON.stringify(bad),
    );
});

test('amounts, money, moments, stores and periods in words', () => {
  assert.equal(amountText('2.500000000', 'кг'), '2,5 кг');
  assert.equal(amountText('-0.250000000'), '-0,25');
  assert.equal(amountText('-0.000000000'), '0');
  assert.equal(amountText('3'), '3');
  assert.equal(moneyText('500000'), '5 000 ₸');
  assert.equal(moneyText('-5050'), '-50,50 ₸');
  assert.equal(moneyText(null), '-');
  assert.equal(momentText('2026-12-03T09:05'), '03.12.2026 09:05');
  assert.match(almatyMoment(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.equal(almatyMoment(new Date('2026-12-02T19:30:00Z')), '2026-12-03T00:30');
  assert.equal(defaultStore(STORES), KITCHEN);
  assert.equal(defaultStore([{ ...STORES[0], deleted: true }, STORES[1]]), BAR);
  assert.deepEqual(
    storeChoices(STORES).map((s) => s.id),
    [KITCHEN, BAR],
  );
  assert.equal(storeChoices(STORES, [OLD]).length, 3);
  assert.equal(
    storeText(STORES, { store_id: KITCHEN, store_to_id: BAR }),
    'Склад Кухня → Склад Бар',
  );
  assert.equal(storeText(STORES, { store_id: randomUUID(), store_to_id: null }), 'склад удалён');
  assert.equal(documentTitle(header()), 'Приходная накладная № 12');
  assert.equal(periodProblem('2026-12-01', '2026-12-03'), null);
  assert.match(periodProblem('2026-12-03', '2026-12-01'), /раньше/);
  assert.match(periodProblem('2026-01-01', '2026-12-01'), /92/);
  assert.match(periodProblem('', '2026-12-01'), /обе даты/);
  assert.deepEqual(
    documentsQuery({ from: '2026-12-01', to: '2026-12-03', type: '', store_id: '' }),
    {
      store: 'documents',
      from: '2026-12-01',
      to: '2026-12-03',
    },
  );
  assert.deepEqual(
    documentsQuery({ from: '2026-12-01', to: '2026-12-03', type: 'writeoff', store_id: BAR }),
    { store: 'documents', from: '2026-12-01', to: '2026-12-03', type: 'writeoff', store_id: BAR },
  );
  assert.equal(priceMinor('2.5', '500000'), '200000');
  assert.equal(priceMinor('3', '100'), '33');
  assert.equal(priceMinor('0', '100'), null);
  assert.equal(unitPrice('2,5', '5 000'), '200000');
  assert.equal(unitPrice('', '5000'), null);
  assert.equal(inventoryDifference('3', '4.500000000'), '-1.5');
  assert.equal(inventoryDifference('3', '-1'), '4');
  assert.equal(inventoryDifference('3', null), null);
});

test('balances of one store: search and totals, minus allowed', () => {
  const b = {
    at: '2026-12-03T10:00',
    stores: STORES,
    rows: [
      {
        store_id: KITCHEN,
        item_id: FILLET,
        num: '00001',
        name: 'Филе',
        type: 'GOODS',
        unit: 'кг',
        amount: '2',
        sum_minor: '40000',
        avg_cost_minor: '20000',
      },
      {
        store_id: KITCHEN,
        item_id: SALT,
        num: '00003',
        name: 'Соль',
        type: 'GOODS',
        unit: 'кг',
        amount: '-0.5',
        sum_minor: '-500',
        avg_cost_minor: '1000',
      },
      {
        store_id: BAR,
        item_id: SALT,
        num: '00003',
        name: 'Соль',
        type: 'GOODS',
        unit: 'кг',
        amount: '1',
        sum_minor: '1000',
        avg_cost_minor: '1000',
      },
    ],
  };
  const all = balanceRows(b, KITCHEN, '');
  assert.equal(all.rows.length, 2);
  assert.equal(all.sum_minor, '39500');
  assert.equal(all.negative, 1);
  assert.equal(balanceRows(b, KITCHEN, '0003').rows[0].name, 'Соль');
  assert.equal(balanceRows(b, KITCHEN, 'филе').rows.length, 1);
  assert.equal(balanceRows(b, BAR, '').sum_minor, '1000');
});

test('drafts: the client checks before the command', () => {
  const now = '2026-12-03T10:15';
  const d = newDraft('incoming_invoice', STORES, now, randomUUID());
  assert.equal(d.revision, 0);
  assert.equal(d.store_id, KITCHEN);
  assert.equal(d.date_at, now);
  assert.match(draftProblem(d), /Строка 1: выберите позицию/);
  d.lines[0].item_id = FILLET;
  d.lines[0].amount = '0';
  assert.match(draftProblem(d), /больше нуля/);
  d.lines[0].amount = '2,5';
  assert.match(draftProblem(d), /сумму/);
  d.lines[0].sum = '5 000';
  assert.equal(draftProblem(d), null);
  assert.equal(draftSum(d), '500000');
  d.store_id = '';
  assert.match(draftProblem(d), /Выберите склад/);
  d.store_id = KITCHEN;
  d.lines = [];
  assert.match(draftProblem(d), /хотя бы одну строку/);
  d.date_at = '2026-12-03';
  assert.match(draftProblem(d), /дату и время/);

  const t = newDraft('internal_transfer', STORES, now, randomUUID());
  t.lines[0] = { ...blankLine(), item_id: SALT, amount: '1' };
  assert.match(draftProblem(t), /получатель/);
  t.store_to_id = KITCHEN;
  assert.match(draftProblem(t), /отличаться/);
  t.store_to_id = BAR;
  assert.equal(draftProblem(t), null);

  const w = newDraft('writeoff', STORES, now, randomUUID());
  w.lines[0] = { ...blankLine(), item_id: SALT, amount: '0,1' };
  assert.match(draftProblem(w), /счёт списания/);
  w.account = 'spoilage';
  assert.equal(draftProblem(w), null);

  const p = newDraft('processing', STORES, now, randomUUID());
  assert.equal(p.lines[0].direction, 'out');
  p.lines[0] = { ...p.lines[0], item_id: FILLET, amount: '1' };
  assert.match(draftProblem(p), /исходный товар/);
  p.lines.push({ ...blankLine(''), item_id: SALT, amount: '1' });
  assert.match(draftProblem(p), /Строка 2: укажите, расход это или приход/);
  p.lines[1].direction = 'in';
  assert.equal(draftProblem(p), null);

  const inv = newDraft('inventory', STORES, now, randomUUID());
  inv.lines[0] = { ...blankLine(), item_id: SALT, amount: '0' };
  assert.equal(draftProblem(inv), null, 'a counted zero is an amount');
  inv.lines.push({ ...blankLine(), item_id: SALT, amount: '1' });
  assert.match(draftProblem(inv), /уже есть/);

  const o = newDraft('outgoing_invoice', STORES, now, randomUUID());
  o.lines[0] = { ...blankLine(), item_id: SALT, amount: '1' };
  assert.equal(draftProblem(o), null, 'the sale sum is optional');
  o.lines[0].sum = 'abc';
  assert.match(draftProblem(o), /числом/);
  assert.match(draftProblem({ ...o, document_type: 'sales' }), /автоматически/);
});

test('store_document_save and store_document_state as the server parses them', () => {
  const id = randomUUID();
  const now = '2026-12-03T10:15';
  const inc = newDraft('incoming_invoice', STORES, now, id);
  inc.counteragent = '  ТОО Синтетический поставщик ';
  inc.comment = ' Счёт 15 ';
  inc.lines[0] = { ...blankLine(), item_id: FILLET, amount: '2,5', sum: '5 000,50' };
  assert.deepEqual(saveCommand(inc, false), {
    type: 'store_document_save',
    id,
    expected_revision: 0,
    document_type: 'incoming_invoice',
    date_at: now,
    store_id: KITCHEN,
    store_to_id: null,
    counteragent: 'ТОО Синтетический поставщик',
    account: '',
    comment: 'Счёт 15',
    lines: [
      { item_id: FILLET, amount: '2.5', sum_minor: 500050, actual_amount: null, direction: null },
    ],
    post: false,
  });
  assert.equal(saveCommand(inc, true).post, true);

  const inv = newDraft('inventory', STORES, now, id);
  inv.counteragent = 'не уходит';
  inv.lines[0] = { ...blankLine(), item_id: SALT, amount: '3,25', sum: '100' };
  assert.deepEqual(saveCommand(inv, true).lines, [
    { item_id: SALT, amount: '0', sum_minor: null, actual_amount: '3.25', direction: null },
  ]);
  assert.equal(saveCommand(inv, true).counteragent, '');

  const t = newDraft('internal_transfer', STORES, now, id);
  t.store_to_id = BAR;
  t.lines[0] = { ...blankLine(), item_id: SALT, amount: '1' };
  assert.equal(saveCommand(t, false).store_to_id, BAR);
  const w = { ...t, document_type: 'writeoff', account: 'staff_meal' };
  assert.equal(saveCommand(w, false).store_to_id, null);
  assert.equal(saveCommand(w, false).account, 'staff_meal');

  const p = newDraft('processing', STORES, now, id);
  p.lines = [
    { ...blankLine('out'), item_id: FILLET, amount: '1' },
    { ...blankLine('in'), item_id: SALT, amount: '0,9' },
  ];
  assert.deepEqual(
    saveCommand(p, false).lines.map((l) => [l.direction, l.amount, l.sum_minor]),
    [
      ['out', '1', null],
      ['in', '0.9', null],
    ],
  );

  const o = newDraft('outgoing_invoice', STORES, now, id);
  o.lines = [
    { ...blankLine(), item_id: SALT, amount: '1' },
    { ...blankLine(), item_id: FILLET, amount: '1', sum: '700' },
  ];
  assert.deepEqual(
    saveCommand(o, false).lines.map((l) => l.sum_minor),
    [null, 70000],
  );

  assert.deepEqual(stateCommand(id, 3, 'processed'), {
    type: 'store_document_state',
    id,
    expected_revision: 3,
    state: 'processed',
  });
});

test('a saved document comes back to the editor as it was typed', () => {
  const h = header({ document_type: 'inventory', revision: 4 });
  const doc = documentView(
    {
      document: {
        ...h,
        lines: [
          line({
            amount: '0.000000000',
            sum_minor: null,
            actual_amount: '3.250000000',
            book_amount: '4.000000000',
            cost_minor: '-15000',
          }),
        ],
      },
    },
    branch,
    h.id,
  ).document;
  const d = draftOf(doc);
  assert.equal(d.revision, 4);
  assert.equal(d.lines[0].amount, '3,25');
  assert.equal(d.lines[0].book_amount, '4.000000000');
  assert.equal(saveCommand(d, false).expected_revision, 4);
  assert.equal(saveCommand(d, false).lines[0].actual_amount, '3.25');
  const ih = header();
  const inc = draftOf(
    documentView({ document: { ...ih, lines: [line({ sum_minor: '500050' })] } }, branch, ih.id)
      .document,
  );
  assert.equal(inc.lines[0].amount, '2,5');
  assert.equal(inc.lines[0].sum, '5000,50');
  assert.equal(inc.counteragent, 'ТОО Синтетический поставщик');
  assert.equal(saveCommand(inc, true).lines[0].sum_minor, 500050);
});

test('buttons by status, read only act of realization and the past', () => {
  assert.deepEqual(documentActions({ document_type: 'writeoff', status: null }), ['save', 'post']);
  assert.deepEqual(documentActions({ document_type: 'writeoff', status: 'new' }), [
    'save',
    'post',
    'delete',
  ]);
  assert.deepEqual(documentActions({ document_type: 'writeoff', status: 'processed' }), [
    'save',
    'unpost',
    'delete',
  ]);
  assert.deepEqual(documentActions({ document_type: 'writeoff', status: 'deleted' }), ['restore']);
  assert.deepEqual(documentActions({ document_type: 'sales', status: 'processed' }), []);
  assert.deepEqual(
    documentActions({ document_type: 'writeoff', status: 'processed', source: 'auto' }),
    [],
  );
  const today = '2026-12-03';
  assert.equal(pastBlocked(null, '2026-12-03T00:00', today, false), false);
  assert.equal(pastBlocked(null, '2026-12-02T23:59', today, false), true);
  assert.equal(pastBlocked('2026-12-01T10:00', '2026-12-03T10:00', today, false), true, 'old date');
  assert.equal(pastBlocked('2026-12-01T10:00', '2026-12-01T10:00', today, true), false);
  assert.equal(
    commandReason({ document_type: 'writeoff', date_at: '2026-12-03T09:05' }, '7', 'post'),
    'Склад: проведение, Акт списания № 7 от 03.12.2026 09:05',
  );
  assert.equal(
    commandReason({ document_type: 'inventory', date_at: '2026-12-03T09:05' }, null, 'save'),
    'Склад: сохранение, Инвентаризация от 03.12.2026 09:05',
  );
});

test('«Сформировать акт реализации»: the day, the command and its result in words', () => {
  const today = '2026-12-03';
  assert.equal(salesDayProblem('2026-12-02', today, true), null);
  assert.equal(salesDayProblem('2026-12-03', today, false), null, 'today: the act so far');
  assert.equal(salesDayProblem('2026-12-02', today, false), 'past');
  assert.match(salesDayProblem('2026-12-04', today, true), /Будущий день/);
  assert.match(salesDayProblem('', today, true), /Выберите день/);
  assert.deepEqual(salesActCommand('2026-12-02'), {
    type: 'store_sales_act_post',
    day: '2026-12-02',
  });
  assert.equal(salesActReason('2026-12-02'), 'Склад: акт реализации за 02.12.2026');
  assert.equal(commandPermission({ type: 'store_sales_act_post' }), 'store_docs.write');
  assert.equal(auditAction('store_sales_act_post').section, 'Склад');
  for (const reason of ['SALES_DAY_FUTURE', 'STORE_NO_DEFAULT', 'SALES_ACT_TOO_LARGE'])
    assert.ok(reasonMessage(reason), reason);
  assert.deepEqual([1, 2, 4, 5, 11, 12, 21, 22, 25, 111].map(positionsText), [
    '1 позиция',
    '2 позиции',
    '4 позиции',
    '5 позиций',
    '11 позиций',
    '12 позиций',
    '21 позиция',
    '22 позиции',
    '25 позиций',
    '111 позиций',
  ]);

  const act = randomUUID(),
    gone = randomUUID();
  const answer = {
    day: '2026-12-02',
    date_at: '2026-12-02T23:59',
    documents: [
      {
        id: act,
        number: 4,
        store_id: KITCHEN,
        status: 'processed',
        revision: 2,
        lines: 12,
        action: 'updated',
      },
      {
        id: gone,
        number: '1',
        store_id: BAR,
        status: 'deleted',
        revision: 3,
        lines: 0,
        action: 'deleted',
      },
    ],
    warnings: [
      { code: 'no_link', name: 'Синтетический бургер', quantity: '2', kind: 'product' },
      {
        code: 'no_chart',
        name: 'Сырный соус',
        product_name: 'Синтетический бургер',
        quantity: 1.5,
      },
      { code: 'item_missing', name: '', quantity: '1.000000000' },
      { code: 'other', name: 'X', quantity: 'много' },
    ],
    item_warnings: [{ code: 'NESTED_NO_CHART', item_id: FILLET, name: 'С* Заготовка' }],
    truncated: false,
    totals: { positions: 4, sold_quantity: '6', not_written_off: '5.5', lines: 12 },
  };
  // The gateway envelope or the bare result: the same.
  const r = salesActResult({ status: 'applied', result: answer }, '2026-12-02');
  assert.deepEqual(salesActResult(answer, '2026-12-02'), r);
  assert.equal(r.positions, 12);
  assert.deepEqual(
    r.documents.map((d) => [d.number, d.status, d.lines, d.action]),
    [
      ['4', 'processed', 12, 'updated'],
      ['1', 'deleted', 0, 'deleted'],
    ],
  );
  assert.equal(salesActHeadline(r), 'Акт за 02.12.2026 проведён: 12 позиций');
  assert.deepEqual(r.warnings.map(salesWarningText), [
    'Не списано: Синтетический бургер × 2 (нет связи с меню)',
    'Не списано: Сырный соус (Синтетический бургер) × 1,5 (нет техкарты)',
    'Не списано: позиция без названия × 1 (позиция удалена)',
    'Не списано: X × ? (причина не указана)',
  ]);
  assert.deepEqual(r.item_warnings, [{ code: 'NESTED_NO_CHART', name: 'С* Заготовка' }]);
  assert.equal(SALES_WARNING_LABELS.no_link, 'нет связи с меню');
  assert.equal(SALES_WARNING_LABELS.no_chart, 'нет техкарты');
  assert.equal(SALES_WARNING_LABELS.item_missing, 'позиция удалена');
  // Lines as an array count the same.
  assert.equal(
    salesActResult(
      { ...answer, documents: [{ ...answer.documents[0], lines: [{}, {}, {}] }] },
      '2026-12-02',
    ).positions,
    3,
  );
  // A day without sales.
  const none = salesActResult({ day: '2026-12-02', documents: [], warnings: [] }, '2026-12-02');
  assert.equal(salesActHeadline(none), 'Акт за 02.12.2026: продаж для списания нет.');
  const deleted = salesActResult({ ...answer, documents: [answer.documents[1]] }, '2026-12-02');
  assert.match(salesActHeadline(deleted), /прежний акт удалён/);
  // Not the day asked, not an act.
  assert.equal(salesActResult(answer, '2026-12-01'), null);
  assert.equal(salesActResult({ result: { day: '2026-12-02' } }, '2026-12-02'), null);
  assert.equal(
    salesActResult({ ...answer, documents: [{ ...answer.documents[0], id: 'x' }] }, '2026-12-02'),
    null,
  );
  assert.equal(salesActResult(null, '2026-12-02'), null);
  for (const t of [
    ...Object.values(SALES_WARNING_LABELS),
    ...Object.values(SALES_ITEM_WARNING_LABELS),
    salesActHeadline(r),
  ]) {
    assert.doesNotMatch(t, /[—–]/);
    assert.doesNotMatch(t.toLowerCase(), /тест/);
  }
});
