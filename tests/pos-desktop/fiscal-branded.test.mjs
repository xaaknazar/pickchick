import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  brandedFiscalRows,
  encodeCp866,
  escposBytes,
  kazakhPickup,
  parseTicket,
  printable,
  russian,
  ticketHtml,
  ticketRows,
} from '../../apps/pos-desktop/printer.mjs';

const pad = (left, right = '') =>
  left + ' '.repeat(Math.max(1, 48 - left.length - right.length)) + right;
const center = (value) => ' '.repeat(Math.max(0, Math.floor((48 - value.length) / 2))) + value;
const sep = '-'.repeat(48);
const qr = Array.from({ length: 21 }, (_, y) =>
  Array.from({ length: 21 }, (_, x) => ((x * y) % 3 ? '0' : '1')).join(''),
);
/** The shape of a Webkassa Ticket/PrintFormat (test receipt 25.11), two goods. */
export const FORM = [
  center('PICK CHICK ALA AP'),
  center('ЖСН/ИИН 900101300000'),
  sep,
  center('Тестовая касса 26.11.26 12:00'),
  center('Ауысым/Смена 2'),
  'Чек/Чек №132600001',
  'Кассир/Кассир Иванов Иван',
  pad('САТУ/ПРОДАЖА', '№3'),
  sep,
  // Printed since the point sends ExternalOrderNumber (forms of 26.11, receipts 132431784, 132490612).
  'Тапсырыс нөмірі/Номер заказа: 27',
  '  1. Комбо Классик',
  '   2 дана/шт x 1 750,00',
  pad('   Құны/Стоимость', '3 500,00'),
  '  2. Морс клюквенный 0,4',
  '   1 дана/шт x 690,00',
  pad('   Құны/Стоимость', '690,00'),
  sep,
  pad('Қолма-қол/Наличные:', '4 190,00'),
  pad('БАРЛЫҒЫ/ИТОГО:', '4 190,00'),
  sep,
  'ФБ/ФП: 132600001',
  'Уақыты/Время: 26.11.2026 12:01:05',
  // Address, ОФД and site wrapped at 48 columns exactly as on the 26.11 test receipt.
  'Алматы қ., Алатау ауданы, Шаңырақ-2, көш.',
  'Рахымов ш.а., 172 үй, wk-devkkm-test',
  'г.Алматы, Алатауский район, мкр. Шанырак-2,',
  'көш. Рахымов, д. 172, wk-devkkm-test',
  'ФДО: ЖШС "Smartcontract" (WOFD)',
  'ОФД: ТОО "Smartcontract" (WOFD)',
  'Чекті тексеру үшін сайтқа кіріңіз/Для проверки',
  'чека зайдите на сайт: ctest2.wofd.kz/consumer',
  'Чек автономды режимде құрастырылған/Чек',
  'сформирован в автономном режиме',
  sep,
  center('ФИСКАЛДЫ ЧЕК/ФИСКАЛЬНЫЙ ЧЕК'),
  null,
  center('КСН/ИНК: 12132'),
  'МКК БКМ коды (КТН)/Код ККМ КГД (РНМ):',
  '057946199798',
  'КЗН/ЗНМ: SWK00036966',
  center('WEBKASSA.KZ'),
].map((value) =>
  value === null
    ? {
        type: 2,
        value: 'http://ctest2.wofd.kz/consumer?i=132600001&f=057946199798&s=4190.00',
        style: 0,
        qr,
      }
    : { type: 0, value, style: /ИТОГО|ФИСКАЛ/.test(value) ? 1 : 0 },
);
export const RECEIPT = {
  display_number: '27',
  lines: [
    { name: 'Комбо Классик', options: ['Соус сырный', 'Картофель фри большой', 'Без лука'] },
    { name: 'Морс клюквенный 0,4', options: [] },
  ],
  pickup_text: 'С собой',
  comment: 'Побольше салфеток',
  cashier: 'Айгерим',
  cash_tendered_minor: '500000',
  change_minor: '81000',
};
const ticket = (receipt = RECEIPT) =>
  parseTicket({
    kind: 'fiscal',
    fiscal_lines: FORM,
    printed_at: '2026-11-26T07:01:10Z',
    terminal_label: 'ТЦ Abay Plaza',
    ...(receipt ? { receipt } : {}),
  });

test('bilingual Webkassa labels keep their Russian half', () => {
  assert.equal(russian('Қолма-қол/Наличные:   4 190,00'), 'Наличные: 4 190,00');
  assert.equal(russian('КЗН/ЗНМ: SWK00036966'), 'ЗНМ: SWK00036966');
  assert.equal(russian('057946199798'), '057946199798');
});

test('branded receipt in Kazakh and Russian: logo, order, goods with choices, totals, requisites', () => {
  const rows = brandedFiscalRows(ticket());
  assert.ok(rows);
  const texts = rows.map((r) => r.text ?? `${r.left} | ${r.right}`);
  assert.equal(rows[0].type, 'logo');
  for (const kept of [
    'PICK CHICK ALA AP',
    'ЖСН/ИИН 900101300000',
    'Тапсырыс / Заказ',
    '№27',
    'С собой',
    'Комбо Классик | 3 500 ₸',
    '2 дана/шт × 1 750 ₸',
    '+ Соус сырный',
    'Морс клюквенный 0,4 | 690 ₸',
    'Ескерту/Комментарий: Побольше салфеток',
    'Барлығы/Итого | 4 190 ₸',
    'Қолма-қол/Наличные | 4 190 ₸',
    'Алынды/Получено | 5 000 ₸',
    'Қайтарым/Сдача | 810 ₸',
    'Ауысым/Смена 2',
    'Чек №132600001',
    'САТУ/ПРОДАЖА №3',
    'ФБ/ФП: 132600001',
    'Уақыты/Время: 26.11.2026 12:01:05',
    'Мекенжай: Алматы қ., Алатау ауданы, Шаңырақ-2, көш. Рахымов ш.а., 172 үй, wk-devkkm-test',
    'Адрес: г.Алматы, Алатауский район, мкр. Шанырак-2, көш. Рахымов, д. 172, wk-devkkm-test',
    'ФДО/ОФД: ТОО "Smartcontract" (WOFD)',
    'Чекті тексеру/Проверка чека: ctest2.wofd.kz/consumer',
    'Чек автономды режимде құрастырылған',
    'Чек сформирован в автономном режиме',
    'КСН/ИНК: 12132',
    '057946199798',
    'КЗН/ЗНМ: SWK00036966',
    'Кассир: Айгерим',
    'Фискалдық чек',
    'Фискальный чек',
    'PickChick-ті таңдағаныңызға рахмет!',
    'Спасибо, что выбрали PickChick!',
  ])
    assert.ok(texts.includes(kept), kept);
  assert.ok(rows.some((r) => r.type === 'qr' && r.qr.length === 21));
  const all = texts.join('\n');
  assert.ok(!all.includes('Иванов'), 'cabinet owner name is not printed');
  assert.ok(!all.includes('Тестовая касса'), 'cabinet cashbox title is not printed');
  assert.ok(!all.includes('ЖШС'), 'the ОФД is printed once');
  assert.ok(!all.includes('Чек/Чек'), 'identical halves are printed once');
  assert.ok(!all.includes('Номер заказа'), 'the order number is printed once, big, on top');
  assert.ok(
    texts.indexOf('ЖСН/ИИН 900101300000') < texts.indexOf('№27'),
    'taxpayer under the logo',
  );
  // The point and its address right under the logo (owner 26.11).
  assert.equal(texts[1], 'ТЦ Abay Plaza');
  assert.ok(texts[2].startsWith('Мекенжай: Алматы қ.'));
  assert.ok(texts[3].startsWith('Адрес: г.Алматы'));
  assert.equal(texts.filter((t) => t.startsWith('Адрес:')).length, 1, 'the address once');
});

test('a desk label that names no point prints no point line', () => {
  const rows = brandedFiscalRows(
    parseTicket({
      kind: 'fiscal',
      fiscal_lines: FORM,
      printed_at: '2026-11-26T07:01:10Z',
      terminal_label: 'Локальная точка',
      receipt: RECEIPT,
    }),
  );
  assert.ok(rows[1].text.startsWith('Мекенжай:'));
});

test('the pickup line gets a Kazakh line above it', () => {
  assert.equal(kazakhPickup('Забрать на выдаче'), 'Беру орнынан алыңыз');
  assert.equal(kazakhPickup('Заказ из киоска'), 'Киосктан тапсырыс');
  assert.equal(kazakhPickup('Выдача доставки · Wolt №12'), 'Жеткізуге беру · Wolt №12');
  assert.equal(kazakhPickup('С собой'), null);
});

test('a form without the expected sections, or no order context, prints as Webkassa made it', () => {
  assert.equal(brandedFiscalRows(ticket(null)), null);
  const rows = ticketRows(ticket(null));
  assert.equal(rows.length, FORM.length);
  const broken = parseTicket({
    kind: 'fiscal',
    fiscal_lines: FORM.filter((l) => !/^-+$/.test(l.value)),
    printed_at: '2026-11-26T07:01:10Z',
    terminal_label: 'Касса 1',
    receipt: RECEIPT,
  });
  assert.equal(brandedFiscalRows(broken), null);
});

test('HTML and ESC/POS both carry the branded receipt', () => {
  const html = ticketHtml(ticket());
  assert.match(html, /<svg[^>]+viewBox="0 0 220 202"/);
  assert.ok(
    !/<img|<script|https?:\/\/(?!www\.w3\.org)/.test(html.replace(/ctest2\.wofd\.kz[^<"]*/g, '')),
  );
  assert.match(html, /class="total"><span>Барлығы\/Итого<\/span><b>4 190 ₸<\/b>/);
  const bytes = escposBytes(ticket());
  const text = bytes.toString('latin1');
  assert.ok(text.includes('PICK CHICK'));
  assert.ok(bytes.includes(Buffer.from([0x1d, 0x28, 0x6b])), 'printer QR command');
});

test('receipt block is validated strictly', () => {
  assert.throws(() => ticket({ ...RECEIPT, extra: 1 }), /INVALID_TICKET/);
  assert.throws(() => ticket({ ...RECEIPT, cash_tendered_minor: '5.00' }), /INVALID_TICKET/);
});

test('the branded receipt survives extra 48-dash lines and a QR printed as its link', () => {
  const extra = { type: 0, value: '-'.repeat(48), style: 0 };
  const at = (pattern) => FORM.findIndex((l) => pattern.test(l.value));
  const form = [...FORM];
  form.splice(at(/ФДО:/), 0, extra); // requisites cut in two
  form.splice(at(/ИТОГО/), 0, extra); // payments apart from the total
  const qr = form.findIndex((l) => l.type === 2);
  form[qr] = { type: 0, value: form[qr].value, style: 0 };
  const rows = brandedFiscalRows(
    parseTicket({
      kind: 'fiscal',
      fiscal_lines: form,
      printed_at: '2026-11-26T07:01:10Z',
      terminal_label: 'Касса 1',
      receipt: RECEIPT,
    }),
  );
  assert.ok(rows);
  const texts = rows.map((r) => r.text ?? `${r.left} | ${r.right}`);
  for (const kept of [
    'Комбо Классик | 3 500 ₸',
    'Барлығы/Итого | 4 190 ₸',
    'Қолма-қол/Наличные | 4 190 ₸',
    'ФДО/ОФД: ТОО "Smartcontract" (WOFD)',
    'Фискальный чек',
    'КЗН/ЗНМ: SWK00036966',
  ])
    assert.ok(texts.includes(kept), kept);
});

test('the real form of receipt 132490612 (order 24, 26.11) gets the branded layout', () => {
  const form = [
    center('PICK CHICK ALA AP'),
    center('ЖСН/ИИН 900101300000'),
    sep,
    center('Тестовая касса 25.11.26 12:16'),
    center('Ауысым/Смена 1'),
    'Чек/Чек №132490612',
    'Кассир/Кассир Иванов Иван',
    pad('САТУ/ПРОДАЖА', '№4'),
    sep,
    'Тапсырыс нөмірі/Номер заказа: 24',
    '  1. Finger Combo',
    '   1 дана/шт x 1,00',
    pad('   Құны/Стоимость', '1,00'),
    sep,
    pad('Қолма-қол/Наличные:', '1,00'),
    pad('БАРЛЫҒЫ/ИТОГО:', '1,00'),
    sep,
    'ФБ/ФП: 132490612',
    'Уақыты/Время: 26.11.2026 13:37:41',
    'Алматы қ., Алатау ауданы, Шаңырақ-2, көш.',
    'Рахымов ш.а., 172 үй, wk-devkkm-test',
    'г.Алматы, Алатауский район, мкр. Шанырак-2,',
    'көш. Рахымов, д. 172, wk-devkkm-test',
    'ФДО: ЖШС "Smartcontract" (WOFD)',
    'ОФД: ТОО "Smartcontract" (WOFD)',
    'Чекті тексеру үшін сайтқа кіріңіз/Для проверки',
    'чека зайдите на сайт: ctest2.wofd.kz/consumer',
    'Чек автономды режимде құрастырылған/Чек',
    'сформирован в автономном режиме',
    sep,
    center('ФИСКАЛДЫ ЧЕК/ФИСКАЛЬНЫЙ ЧЕК'),
    null,
    center('КСН/ИНК: 12132'),
    'МКК БКМ коды (КТН)/Код ККМ КГД (РНМ):',
    '057946199798',
    'КЗН/ЗНМ: SWK00036966',
    center('WEBKASSA.KZ'),
  ].map((value) =>
    value === null
      ? { type: 2, value: 'http://ctest2.wofd.kz/consumer?i=132490612', style: 0, qr }
      : { type: 0, value, style: /ИТОГО|ФИСКАЛ/.test(value) ? 1 : 0 },
  );
  const rows = brandedFiscalRows(
    parseTicket({
      kind: 'fiscal',
      fiscal_lines: form,
      printed_at: '2026-11-26T08:37:42Z',
      terminal_label: 'Касса 1',
      receipt: {
        display_number: '24',
        lines: [{ name: 'Finger Combo', options: ['Соус барбекю', 'Кола 0,5'] }],
        cash_tendered_minor: '100',
      },
    }),
  );
  assert.ok(rows, 'not the plain Webkassa form');
  const texts = rows.map((r) => r.text ?? `${r.left} | ${r.right}`);
  for (const kept of [
    '№24',
    'Finger Combo | 1 ₸',
    '+ Соус барбекю',
    '+ Кола 0,5',
    'Барлығы/Итого | 1 ₸',
    'Қолма-қол/Наличные | 1 ₸',
    'Фискальный чек',
  ])
    assert.ok(texts.includes(kept), kept);
});

// «Настройки точки» (cloud 102 / edge 038, docs/operations/backoffice-admin.md «Срез 3»): the
// receipt texts of the point. Without them the paper is byte for byte the paper of before 102
// (the digests below are of the receipt above as printer.mjs printed it before the texts).
const BEFORE_102 = {
  escpos: '019f647569f2f34a963eb5c2ec07b82f822790c791ffddb860481215f5ba9866',
  html: 'cf9a21fd4bf0e1c632f10d9548ec26e4cbe5a1bbd81aeb7e2794cc09f80cc48a',
};
const TEXTS = {
  address_kk: 'Алматы қ., Абай даңғылы, 1',
  address_ru: 'г. Алматы, проспект Абая, 1',
  thanks_kk: ['Келгеніңізге рахмет!', 'Тағы күтеміз'],
  thanks_ru: ['Спасибо, что пришли!', 'Ждём снова'],
  footer_kk: ['Instagram: @synthetic.point'],
  footer_ru: ['Instagram: @synthetic.point'],
};
const NONE = {
  address_kk: null,
  address_ru: null,
  thanks_kk: [],
  thanks_ru: [],
  footer_kk: [],
  footer_ru: [],
};
const digest = (value) => createHash('sha256').update(value).digest('hex');

test('without receipt texts the paper is byte for byte the paper of before 102', () => {
  for (const receipt of [RECEIPT, { ...RECEIPT, texts: NONE }]) {
    assert.equal(digest(escposBytes(ticket(receipt))), BEFORE_102.escpos);
    assert.equal(digest(ticketHtml(ticket(receipt))), BEFORE_102.html);
  }
  const tail = brandedFiscalRows(ticket()).slice(-4);
  assert.deepEqual(tail, [
    { type: 'rule' },
    { type: 'center', text: 'PickChick-ті таңдағаныңызға рахмет!' },
    { type: 'center', text: 'Спасибо, что выбрали PickChick!' },
    { type: 'small', text: 'pickchick.kz' },
  ]);
});

test('receipt texts of the point: Kazakh lines first and larger, Russian second; the bottom line last', () => {
  const rows = brandedFiscalRows(ticket({ ...RECEIPT, texts: TEXTS }));
  assert.deepEqual(rows.slice(-8), [
    { type: 'rule' },
    { type: 'lead', text: 'Келгеніңізге рахмет!' },
    { type: 'lead', text: 'Тағы күтеміз' },
    { type: 'center', text: 'Спасибо, что пришли!' },
    { type: 'center', text: 'Ждём снова' },
    { type: 'small', text: 'pickchick.kz' },
    { type: 'lead', text: 'Instagram: @synthetic.point' },
    { type: 'center', text: 'Instagram: @synthetic.point' },
  ]);
  const all = rows.map((r) => r.text).join('\n');
  assert.ok(!all.includes('Спасибо, что выбрали PickChick!'), 'the built-in thanks is replaced');
  // The form names its fiscal address: the address of the settings is not printed twice.
  assert.ok(!all.includes('проспект Абая'));
  // Only the thanks: the bottom line stays absent.
  const thanks = brandedFiscalRows(
    ticket({ ...RECEIPT, texts: { ...NONE, thanks_kk: ['Рахмет!'], thanks_ru: ['Спасибо!'] } }),
  );
  assert.deepEqual(thanks.slice(-3), [
    { type: 'lead', text: 'Рахмет!' },
    { type: 'center', text: 'Спасибо!' },
    { type: 'small', text: 'pickchick.kz' },
  ]);
  // Only the bottom line: the built-in thanks stays.
  const footer = brandedFiscalRows(
    ticket({ ...RECEIPT, texts: { ...NONE, footer_kk: ['Сайт'], footer_ru: ['Сайт'] } }),
  );
  assert.ok(footer.some((r) => r.text === 'Спасибо, что выбрали PickChick!'));
  assert.deepEqual(footer.at(-2), { type: 'lead', text: 'Сайт' });
});

test('the address of the settings is printed only where the Webkassa form names none', () => {
  const form = FORM.filter((l) => !/Алатау|Рахымов|Алматы/.test(l.value));
  const rows = brandedFiscalRows(
    parseTicket({
      kind: 'fiscal',
      fiscal_lines: form,
      printed_at: '2026-11-26T07:01:10Z',
      terminal_label: 'ТЦ Abay Plaza',
      receipt: { ...RECEIPT, texts: TEXTS },
    }),
  );
  assert.deepEqual(rows.slice(1, 4), [
    { type: 'center', text: 'ТЦ Abay Plaza' },
    { type: 'lead', text: 'Алматы қ., Абай даңғылы, 1' },
    { type: 'center', text: 'г. Алматы, проспект Абая, 1' },
  ]);
  assert.ok(!rows.some((r) => /^(Мекенжай|Адрес)/.test(r.text ?? '')));
});

test('HTML and ESC/POS print the Kazakh line larger: a bold 12.5pt line, bold double height on paper', () => {
  const receipt = ticket({ ...RECEIPT, texts: TEXTS });
  const html = ticketHtml(receipt);
  assert.match(html, /\.lead \{ text-align: center; font-size: 12\.5pt; font-weight: bold; \}/);
  assert.match(
    html,
    /<div class="lead">Келгеніңізге рахмет!<\/div>\n<div class="lead">Тағы күтеміз<\/div>\n<div class="center">Спасибо, что пришли!<\/div>/,
  );
  const bytes = escposBytes(receipt);
  const lead = Buffer.from([0x1b, 0x61, 0x01, 0x1d, 0x21, 0x01, 0x1b, 0x45, 0x01]);
  const at = bytes.indexOf(lead);
  assert.ok(at > 0, 'center, double height, bold');
  // One block per Kazakh line (two of the thanks, one of the bottom line), each closed by bold
  // off, normal size and left; the PC866 printer gets the Kazakh letters spelled out.
  let blocks = 0;
  for (let i = bytes.indexOf(lead); i >= 0; i = bytes.indexOf(lead, i + 1)) blocks++;
  assert.equal(blocks, 3);
  const close = Buffer.from([0x1b, 0x45, 0x00, 0x1d, 0x21, 0x00, 0x1b, 0x61, 0x00]);
  const first = bytes.subarray(at + lead.length, bytes.indexOf(close, at));
  assert.deepEqual(first, Buffer.from([...encodeCp866(printable('Келгеніңізге рахмет!')), 0x0a]));
  assert.notEqual(digest(bytes), BEFORE_102.escpos);
});

test('receipt texts are validated strictly: two lines of 48, both languages or neither', () => {
  assert.equal(ticket({ ...RECEIPT, texts: TEXTS }).receipt.texts.thanks_kk.length, 2);
  for (const texts of [
    { ...TEXTS, thanks_kk: ['1', '2', '3'] },
    { ...TEXTS, footer_ru: ['я'.repeat(49)] },
    { ...TEXTS, thanks_ru: [] },
    { ...TEXTS, address_ru: null },
    { ...TEXTS, footer_kk: ['строка\nвторая'] },
    { ...TEXTS, extra: 'x' },
    { ...TEXTS, address_kk: 'а'.repeat(201) },
  ])
    assert.throws(() => ticket({ ...RECEIPT, texts }), /INVALID_TICKET/);
});
