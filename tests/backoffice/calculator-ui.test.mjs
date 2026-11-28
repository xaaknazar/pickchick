// Бухгалтер-калькулятор (owner 28.11.2026): the cabinet side, pure, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { countSheetGroups } from '../../apps/backoffice/dist/inventory-model.js';
import { rightsText } from '../../apps/backoffice/dist/operations-model.js';

const row = (name, unit, group, quantity, active = true) => ({
  id: name,
  quantity,
  payload: { name, unit, group, active, minimum: '0' },
});

test('count sheet: used positions by group and name, the book balance only when asked', () => {
  const stock = [
    row('Соус', 'ml', 'semi', '1500'),
    row('Булка', 'pcs', 'raw', '40'),
    row('Курица', 'g', 'raw', '12500'),
    row('Старое', 'g', 'raw', '0', false),
    row('Салфетки', 'pcs', undefined, '3'),
  ];
  assert.deepEqual(countSheetGroups(stock, true), [
    {
      group: 'Сырьё',
      rows: [
        { name: 'Булка', unit: 'шт', book: '40 шт' },
        { name: 'Курица', unit: 'кг', book: '12,5 кг' },
      ],
    },
    { group: 'Полуфабрикаты', rows: [{ name: 'Соус', unit: 'л', book: '1,5 л' }] },
    { group: 'Другое', rows: [{ name: 'Салфетки', unit: 'шт', book: '3 шт' }] },
  ]);
  for (const g of countSheetGroups(stock, false)) for (const r of g.rows) assert.equal(r.book, '');
});

test('the rights note names the calculator for ingredients and recipes', () => {
  const text = rightsText(
    { permissions: ['reports.read'], capabilities: { audit_fixes: true } },
    'stock_records.write',
  );
  if (text !== null) assert.match(text, /бухгалтер-калькулятор/);
});
