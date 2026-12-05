// «Настройки точки» on the cash desk (edge 038, docs/operations/backoffice-admin.md «Срез 3»): the
// receipt block of pos/config reaches the branded fiscal receipt as `texts`, exactly what the
// printer of pos-desktop takes; a malformed block is dropped, never the settings. Synthetic data.
import assert from 'node:assert/strict';
import test from 'node:test';
import { receiptTexts, registerSettings } from '../../apps/pos/dist/types.js';
import { fiscalTicket, receiptOf } from '../../apps/pos/dist/v2/ops-view.js';
import { brandedFiscalRows, parseTicket } from '../../apps/pos-desktop/printer.mjs';
import { FORM } from '../pos-desktop/fiscal-branded.test.mjs';

const TEXTS = {
  address_kk: 'Алматы қ., Абай даңғылы, 1',
  address_ru: 'г. Алматы, проспект Абая, 1',
  thanks_kk: ['Келгеніңізге рахмет!'],
  thanks_ru: ['Спасибо, что пришли!'],
  footer_kk: [],
  footer_ru: [],
};
const SETTINGS = {
  version: 4,
  payment_names: { cash: 'Наличные' },
  payment_order: ['cash'],
  removal_reasons: [],
  cash_types: [],
};

test('pos/config: the receipt block is kept when valid and dropped alone when malformed', () => {
  assert.deepEqual(registerSettings({ ...SETTINGS, receipt: TEXTS })?.receipt, TEXTS);
  assert.equal('receipt' in registerSettings(SETTINGS), false);
  for (const bad of [
    { ...TEXTS, thanks_ru: [] },
    { ...TEXTS, thanks_kk: ['а'.repeat(49)] },
    { ...TEXTS, footer_kk: ['1', '2', '3'], footer_ru: ['1'] },
    { ...TEXTS, address_ru: null },
    { ...TEXTS, thanks_kk: [' рахмет'] },
    'текст',
  ]) {
    assert.equal(receiptTexts(bad), undefined);
    const settings = registerSettings({ ...SETTINGS, receipt: bad });
    assert.equal(settings?.version, 4, 'the settings themselves stay');
    assert.equal('receipt' in settings, false);
  }
});

test('the branded fiscal receipt of the desk carries the texts the printer takes', () => {
  const order = { snapshot: { lines: [{ name: { ru: 'Комбо Классик' }, modifiers: [] }] } };
  const sale = { display_number: '27', service_mode: 'takeaway', cash_tendered_minor: '500000' };
  const without = receiptOf(order, sale, { name: 'Айгерим Синтетическая' });
  assert.equal('texts' in without, false);
  const receipt = receiptOf(order, sale, { name: 'Айгерим Синтетическая' }, TEXTS);
  assert.deepEqual(receipt.texts, TEXTS);
  const ticket = parseTicket(fiscalTicket(FORM, 'ТЦ Abay Plaza', '2026-11-26T07:01:10Z', receipt));
  const rows = brandedFiscalRows(ticket);
  assert.ok(rows.some((r) => r.type === 'lead' && r.text === 'Келгеніңізге рахмет!'));
  assert.ok(!rows.some((r) => r.text === 'Спасибо, что выбрали PickChick!'));
});
