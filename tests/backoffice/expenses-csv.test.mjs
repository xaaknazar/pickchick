import test from 'node:test';
import assert from 'node:assert/strict';
import { excel, excelAmount, pnlPrintModel } from '../../apps/backoffice/dist/expenses-model.js';
import { deviceStatus } from '../../apps/backoffice/dist/devices-model.js';

test('expenses CSV: staff text never starts an Excel formula, amounts stay numbers', () => {
  const out = excel([
    ['=HYPERLINK("http://x";"y")', '+7 700', '-скидка', '@a', excelAmount('-123450'), -5, 12],
  ]);
  const cells = out.slice(1).split(';');
  assert.equal(cells[0].startsWith(`"'=HYPERLINK`), true);
  assert.equal(out.includes("'+7 700;'-скидка;'@a;-1234,50;-5;12"), true);
});

test('a kiosk outside working mode is named without the word demo', () => {
  const s = deviceStatus({
    kind: 'kiosk',
    status: 'active',
    presence: { observed_at: new Date().toISOString(), state: 'active', issue: 'demo' },
  });
  assert.equal(/демо|тест/i.test(s.label + s.detail), false);
});

test('pnlPrintModel: A4 P&L sheet formats period, shares, dishes and signatures without long dashes', () => {
  const pnl = {
    months: ['2026-11'],
    locations: [{ id: 'b1', name: 'Абай Плаза' }],
    columns: ['b1', 'total'],
    lines: [
      {
        key: 'revenue',
        label: 'Выручка',
        kind: 'total',
        values: { b1: '1000000', total: '1000000' },
      },
      {
        key: 'cogs',
        label: 'Себестоимость',
        kind: 'line',
        values: { b1: '300000', total: '300000' },
      },
      {
        key: 'margin',
        label: 'Рентабельность',
        kind: 'percent',
        values: { b1: '25.5', total: '25.5' },
      },
    ],
    tiles: {
      revenue_minor: '1000000',
      expenses_minor: '300000',
      ebitda_minor: '700000',
      margin_percent: '25.5',
    },
    unallocated_months: [],
    cogs_available: true,
    dishes: [
      {
        product_id: 'p1',
        name: 'Бургер',
        revenue_minor: '500000',
        cogs_minor: '150000',
        foodcost_percent: '30.0',
      },
    ],
  };
  const sheet = pnlPrintModel(pnl, {
    from: '2026-10',
    to: '2026-11',
    columns: 'locations',
    cogs: 'ttk',
    allocate: true,
    percent: true,
    columnName: (c) => (c === 'total' ? 'Итого' : 'Абай Плаза'),
  });
  assert.equal(sheet.title, 'Отчёт о прибылях и убытках (ОПУ): октябрь 2026 - ноябрь 2026');
  assert.deepEqual(sheet.headers, ['Статья', 'Абай Плаза', 'Итого']);
  assert.deepEqual(sheet.rows[0].cells, ['Выручка', '10 000', '10 000']);
  assert.deepEqual(sheet.rows[1].cells, ['Себестоимость', '3 000 (30,0%)', '3 000 (30,0%)']);
  assert.deepEqual(sheet.rows[2].cells, ['Рентабельность', '25,5%', '25,5%']);
  assert.deepEqual(sheet.dishes, [['Бургер', '5 000', '1 500', '30,0%']]);
  assert.deepEqual(sheet.signatures, ['Руководитель', 'Финансист']);
  for (const s of [sheet.title, ...sheet.meta, ...sheet.signatures]) assert.doesNotMatch(s, /[—–]/);
});
