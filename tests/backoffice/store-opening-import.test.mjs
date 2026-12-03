// «Ввод остатков из iiko» (owner 03.12.2026, stage 3): the report «Остатки на складах» read in
// the browser (.xlsx and .csv), matched to the nomenclature and turned into draft приходные
// накладные. Pure, no browser. Synthetic values only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  OPENING_COUNTERAGENT,
  OPENING_ERRORS,
  cellAmount,
  cellTiyn,
  decodeText,
  headerColumns,
  openingCommands,
  openingPreview,
  openingReason,
  openingTable,
  parseCsv,
  readTable,
  savedNumber,
} from '../../apps/backoffice/dist/store-opening-import.js';
import { xlsx, zip } from './xlsx-fixture.mjs';

const item = (name, num, type = 'GOODS', unit = 'кг', over = {}) => ({
  id: randomUUID(),
  type,
  name,
  num,
  code: num,
  unit,
  deleted: false,
  ...over,
});
const FILLET = item('С* Синтетическое филе', '00001');
const OIL = item('С* Синтетическое масло', '00002', 'GOODS', 'л');
const SAUCE = item('С* Синтетический Соус ёлочный', '00010', 'PREPARED');
const SERVICE = item('Синтетическая доставка', '00099', 'SERVICE', 'шт');
const OLD = item('С* Синтетический сахар', '00020', 'GOODS', 'кг', { deleted: true });
const TWIN_A = item('С* Синтетическая соль', '00030');
const TWIN_B = item('С* Синтетическая соль', '00031');
const ITEMS = [FILLET, OIL, SAUCE, SERVICE, OLD, TWIN_A, TWIN_B];

const bytes = (b) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
/** Windows-1251 of Cyrillic and ASCII (what Excel saves as «CSV (разделители - запятые)»). */
const cp1251 = (text) =>
  Buffer.from(
    [...text].map((ch) => {
      const c = ch.codePointAt(0);
      if (c < 0x80) return c;
      if (c >= 0x410 && c <= 0x44f) return c - 0x350;
      if (c === 0x401) return 0xa8;
      if (c === 0x451) return 0xb8;
      if (c === 0xab) return 0xab;
      if (c === 0xbb) return 0xbb;
      throw new Error('not in the fixture: ' + ch);
    }),
  );

test('numbers of the report: comma or dot, spaces, Excel exponent, half up', () => {
  assert.equal(cellAmount('2,5'), '2.5');
  assert.equal(cellAmount('1 234,567'), '1234.567');
  assert.equal(cellAmount('1 234.5'), '1234.5');
  assert.equal(cellAmount('1.234.567,8'), '1234567.8');
  assert.equal(cellAmount('1,234.5'), '1234.5');
  assert.equal(cellAmount('-0,250'), '-0.25');
  assert.equal(cellAmount('0'), '0');
  assert.equal(cellAmount('-0'), '0');
  assert.equal(cellAmount('1.5E-3'), '0.0015');
  assert.equal(cellAmount('2.5E+3'), '2500');
  assert.equal(cellAmount('0.30000000000000004'), '0.3');
  assert.equal(cellAmount('0.1234567895'), '0.12345679');
  assert.equal(cellAmount('abc'), null);
  assert.equal(cellAmount('1,2,3,4'), '1234');
  assert.equal(cellAmount(''), null);
  assert.equal(cellTiyn('11 670,505'), '1167051');
  assert.equal(cellTiyn('11670,504'), '1167050');
  assert.equal(cellTiyn('5000'), '500000');
  assert.equal(cellTiyn('-12,3'), '-1230');
  assert.equal(cellTiyn('1234.5678'), '123457');
  assert.equal(cellTiyn('сто'), null);
});

test('CSV: delimiter, quotes, UTF-8 with BOM and Windows-1251', () => {
  assert.deepEqual(parseCsv('a;b;c\r\n1;"x;y";"он сказал ""да"""\n'), [
    ['a', 'b', 'c'],
    ['1', 'x;y', 'он сказал "да"'],
  ]);
  assert.deepEqual(parseCsv('a,b\n"1,5",2'), [
    ['a', 'b'],
    ['1,5', '2'],
  ]);
  assert.deepEqual(parseCsv('a\tb\n1\t2'), [
    ['a', 'b'],
    ['1', '2'],
  ]);
  const text = 'Товар;Количество\nСинтетическое филе ёж;1,5\n';
  assert.equal(decodeText(bytes(Buffer.from('﻿' + text, 'utf8'))), text);
  assert.equal(decodeText(bytes(Buffer.from(text, 'utf8'))), text);
  assert.equal(decodeText(bytes(cp1251(text))), text);
});

test('.xlsx: shared and inline strings, numbers, the sheet of the workbook, stored or deflated', async () => {
  const rows = [
    ['Отчёт «Остатки на складах»'],
    [],
    ['Артикул', 'Товар', 'Ед. изм.', 'Конечный остаток', 'Сумма'],
    ['00001', 'С* Синтетическое филе & Ко <1>', 'кг', 12.5, 25000.5],
    [null, 'С* Синтетическое масло', 'л', 3, null],
  ];
  for (const options of [{}, { inline: true }, { store: true }]) {
    const table = await readTable(bytes(xlsx(rows, options)));
    assert.deepEqual(table[0], ['Отчёт «Остатки на складах»'], JSON.stringify(options));
    assert.deepEqual(table[1], []);
    assert.deepEqual(table[3], [
      '00001',
      'С* Синтетическое филе & Ко <1>',
      'кг',
      '12.5',
      '25000.5',
    ]);
    assert.deepEqual(table[4], ['', 'С* Синтетическое масло', 'л', '3']);
  }
  // Without the workbook relations: sheet1.
  const plain = zip({
    'xl/worksheets/sheet1.xml':
      '<worksheet><sheetData><row r="2"><c r="B2" t="str"><v>x</v></c><c r="D2"><v>1.5E-2</v></c></row></sheetData></worksheet>',
  });
  assert.deepEqual(await readTable(bytes(plain)), [[], ['', 'x', '', '1.5E-2']]);
  await assert.rejects(readTable(bytes(zip({ 'a.txt': 'x' }))), {
    message: OPENING_ERRORS.noSheet,
  });
  await assert.rejects(readTable(bytes(Buffer.from('PK\u0003\u0004broken'))), {
    message: OPENING_ERRORS.zip,
  });
  await assert.rejects(readTable(bytes(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2]))), {
    message: OPENING_ERRORS.xls,
  });
  await assert.rejects(readTable(new Uint8Array()), { message: OPENING_ERRORS.empty });
  // CSV through the same entry.
  assert.deepEqual(await readTable(bytes(cp1251('Товар;Остаток\nфиле;2'))), [
    ['Товар', 'Остаток'],
    ['филе', '2'],
  ]);
});

test('columns by their Russian headers, case and punctuation aside', () => {
  assert.deepEqual(
    headerColumns([
      'Склад',
      'АРТИКУЛ',
      'Код',
      'Наименование',
      'Ед.изм.',
      'Количество',
      'Себестоимость',
    ]),
    { store: 0, article: 1, code: 2, name: 3, unit: 4, amount: 5, sum: 6 },
  );
  // The end balance wins over the opening one, the sum over a unit cost.
  const c = headerColumns([
    'Товар',
    'Остаток',
    'Средняя себестоимость ед.',
    'Конечный остаток',
    'Сумма, тг',
  ]);
  assert.equal(c.amount, 3);
  assert.equal(c.sum, 4);
  assert.equal(c.article, null);
  assert.equal(c.unit, null);
  assert.equal(headerColumns(['Артикул', 'Сумма']), null);
  assert.equal(headerColumns(['Товар', 'Сумма']), null, 'a sum is not an amount');
  assert.throws(() => openingTable([['что-то'], ['Код', 'Сумма']]), {
    message: OPENING_ERRORS.header,
  });
});

const REPORT = [
  ['Остатки на складах на 01.12.2026 00:00'],
  ['Склад', 'Артикул', 'Товар', 'Ед. изм.', 'Конечный остаток', 'Сумма'],
  ['Склад Кухня', '00001', 'С* Синтетическое филе', 'кг', '12,5', '25 000,50'],
  // Excel dropped the leading zeros of the article.
  ['Склад Кухня', '2', 'С* Синтетическое масло', 'кг', '3', '1500'],
  // By the name: ё as е, case and spaces aside.
  ['склад кухня', '', '  с* синтетический  соус елочный ', 'кг', '0,750', '900,3'],
  ['Склад Кухня', '', 'Синтетическая доставка', 'шт', '1', '0'],
  ['Склад Кухня', '00020', 'С* Синтетический сахар', 'кг', '1', '100'],
  ['Склад Кухня', '', 'С* Синтетическая соль', 'кг', '1', '100'],
  ['Склад Кухня', '777', 'С* Неизвестная позиция', 'кг', '4', '400'],
  ['Склад Кухня', '00001', 'С* Синтетическое филе', 'кг', '0', '0'],
  ['Склад Кухня', '00002', 'С* Синтетическое масло', 'л', '-2', '-100'],
  ['Склад Кухня', '00010', 'С* Синтетический соус', 'кг', 'много', '1'],
  ['Склад Бар', '00002', 'С* Синтетическое масло', 'л', '7', '700'],
  ['Склад Бар', '00001', 'С* Синтетическое филе', 'кг', '1', '1'],
  ['', '', 'Группа: Мясо', '', '', ''],
  ['', '', '', '', '', ''],
  ['', '', 'Итого', '', '22', '29001,8'],
];

test('rows under the header: other stores, groups and totals left out', () => {
  const t = openingTable(REPORT, 'Склад Кухня');
  assert.equal(t.rows.length, 10);
  assert.equal(t.other_store, 2);
  assert.deepEqual(t.other_store_names, ['Склад Бар']);
  assert.deepEqual(t.rows[0], {
    line: 3,
    article: '00001',
    code: '',
    name: 'С* Синтетическое филе',
    unit: 'кг',
    store: 'Склад Кухня',
    amount_text: '12,5',
    amount: '12.5',
    sum_text: '25 000,50',
    sum_minor: '2500050',
  });
  // No store chosen or no store column: every row.
  assert.equal(openingTable(REPORT).rows.length, 12);
});

test('matching: артикул first, then the exact name; statuses and the sum', () => {
  const p = openingPreview(openingTable(REPORT, 'Склад Кухня'), ITEMS);
  const by = (line) => p.rows.find((r) => r.line === line);
  assert.equal(by(3).status, 'matched');
  assert.equal(by(3).item.id, FILLET.id);
  assert.equal(by(3).by, 'article');
  assert.equal(by(4).item.id, OIL.id, 'leading zeros aside');
  assert.match(by(4).note, /единица в файле «кг», в номенклатуре «л»/);
  assert.equal(by(5).status, 'matched');
  assert.equal(by(5).item.id, SAUCE.id);
  assert.equal(by(5).by, 'name');
  assert.equal(by(6).status, 'unmatched');
  assert.equal(by(6).note, 'позиция удалена или это услуга');
  assert.equal(by(7).status, 'unmatched', 'a deleted item is not taken');
  assert.equal(by(8).status, 'unmatched');
  assert.equal(by(8).note, 'несколько позиций с таким названием');
  assert.equal(by(9).status, 'unmatched');
  assert.equal(by(9).note, 'нет в номенклатуре');
  assert.equal(by(10).status, 'zero');
  assert.equal(by(11).status, 'negative');
  assert.equal(by(11).item.id, OIL.id);
  assert.equal(by(12).status, 'invalid');
  assert.match(by(12).note, /«много» не число/);
  assert.deepEqual(p.counts, { matched: 3, zero: 1, negative: 1, unmatched: 4, invalid: 1 });
  assert.equal(p.sum_minor, String(2500050 + 150000 + 90030));
  assert.equal(p.no_sum, false);
  assert.equal(p.parts, 1);
  // A file without a sum column: the cost is zero, and said so.
  const bare = openingPreview(
    openingTable([
      ['Наименование', 'Количество'],
      ['С* Синтетическое филе', '2'],
    ]),
    ITEMS,
  );
  assert.equal(bare.no_sum, true);
  assert.equal(bare.rows[0].sum_minor, null);
  assert.equal(bare.counts.matched, 1);
  // A bad sum, a negative sum, a huge amount.
  const bad = openingPreview(
    openingTable([
      ['Код', 'Товар', 'Количество', 'Сумма'],
      ['00001', 'x', '1', 'дорого'],
      ['00001', 'x', '1', '-5'],
      ['00001', 'x', '123456789012', '5'],
    ]),
    ITEMS,
  );
  assert.deepEqual(
    bad.rows.map((r) => [r.status, r.by]),
    [
      ['invalid', 'code'],
      ['invalid', 'code'],
      ['invalid', 'code'],
    ],
  );
});

test('the drafts: one приходная накладная, not posted, 500 lines each', () => {
  const store = randomUUID();
  const p = openingPreview(openingTable(REPORT, 'Склад Кухня'), ITEMS);
  const id = randomUUID();
  const [c, ...rest] = openingCommands(p, {
    store_id: store,
    date_at: '2026-12-01T00:00',
    file: 'остатки кухня.xlsx',
    ids: [id],
  });
  assert.equal(rest.length, 0);
  assert.deepEqual(c, {
    type: 'store_document_save',
    id,
    expected_revision: 0,
    document_type: 'incoming_invoice',
    date_at: '2026-12-01T00:00',
    store_id: store,
    store_to_id: null,
    counteragent: OPENING_COUNTERAGENT,
    account: '',
    comment: 'Ввод остатков из iiko: остатки кухня.xlsx',
    lines: [
      {
        item_id: FILLET.id,
        amount: '12.5',
        sum_minor: 2500050,
        actual_amount: null,
        direction: null,
      },
      { item_id: OIL.id, amount: '3', sum_minor: 150000, actual_amount: null, direction: null },
      { item_id: SAUCE.id, amount: '0.75', sum_minor: 90030, actual_amount: null, direction: null },
    ],
    post: false,
  });
  assert.equal(OPENING_COUNTERAGENT, 'Ввод остатков iiko');

  // 1201 rows: three drafts of 500, 500 and 201.
  const many = Array.from({ length: 1201 }, (_, n) => item(`С* Синтетика ${n}`, String(10000 + n)));
  const big = openingPreview(
    openingTable([
      ['Артикул', 'Товар', 'Остаток', 'Сумма'],
      ...many.map((i) => [i.num, i.name, '1', '10']),
    ]),
    many,
  );
  assert.equal(big.parts, 3);
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const parts = openingCommands(big, {
    store_id: store,
    date_at: '2026-12-01T00:00',
    file: 'f.csv',
    ids,
  });
  assert.deepEqual(
    parts.map((x) => [x.id, x.lines.length, x.comment]),
    [
      [ids[0], 500, 'Ввод остатков из iiko: f.csv (часть 1 из 3)'],
      [ids[1], 500, 'Ввод остатков из iiko: f.csv (часть 2 из 3)'],
      [ids[2], 201, 'Ввод остатков из iiko: f.csv (часть 3 из 3)'],
    ],
  );
  assert.equal(parts[2].lines.at(-1).item_id, many[1200].id);
  assert.equal(openingReason('f.csv', 1, 3), 'Склад: ввод остатков из iiko, f.csv, часть 2 из 3');
  assert.equal(openingReason('f.csv', 0, 1), 'Склад: ввод остатков из iiko, f.csv');
  const long = 'я'.repeat(400) + '.xlsx';
  assert.ok(openingReason(long, 0, 1).length <= 500);
  assert.ok(
    openingCommands(big, { store_id: store, date_at: '2026-12-01T00:00', file: long, ids })[0]
      .comment.length <= 1000,
  );
  assert.equal(savedNumber({ status: 'applied', result: { id: 'x', number: '7' } }), '7');
  assert.equal(savedNumber({ id: 'x', number: 8 }), '8');
  assert.equal(savedNumber(null), '');
});

test('the words of the import: no long dashes, no «тест»', () => {
  for (const t of Object.values(OPENING_ERRORS)) {
    assert.doesNotMatch(t, /[—–]/);
    assert.doesNotMatch(t.toLowerCase(), /тест/);
  }
});
