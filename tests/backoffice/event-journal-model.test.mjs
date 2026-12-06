// «Журнал событий» (cloud 101): the checks of the cabinet before it draws or sends anything, the
// texts, the Almaty time and the CSV; the paths of the cabinet and of its server proxy.
// Synthetic names and ids only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  JOURNAL_REASONS,
  csvMoney,
  csvName,
  csvText,
  defaultFilters,
  detailText,
  eventJournalAvailable,
  filtersProblem,
  journalCsv,
  journalError,
  journalQuery,
  journalTime,
  missingSources,
  moneyText,
  parseJournal,
  personText,
  terminalText,
} from '../../apps/backoffice/dist/event-journal-model.js';
import { ApiError, allowedPath } from '../../apps/backoffice/dist/api.js';
import { allowed } from '../../apps/backoffice/server.mjs';

const B1 = '10000000-0000-4000-8000-000000000001';
const B2 = '10000000-0000-4000-8000-000000000002';
const T1 = '10000000-0000-4000-8000-000000000003';
const ORDER = '10000000-0000-4000-8000-000000000004';
const STAFF = 'staff:a763a808-1bbb-8f67-9031-cbaa32f29b44';

const answer = (events, extra = {}) => ({
  schema_version: 1,
  branch_id: B1,
  from: '2026-11-19',
  to: '2026-11-19',
  time_zone: 'Asia/Almaty',
  scope: 'branch',
  branches: [
    { id: B1, name: 'Синтетическая точка' },
    { id: B2, name: 'Вторая точка' },
  ],
  types: [
    { code: 'void', title: 'Отмена чека' },
    { code: 'cash_movement', title: 'Внесение и изъятие' },
  ],
  sources: { pos: 'Касса', office: 'Кабинет' },
  coverage: { pos_audit: true, pos_refunds: true, device_audit: false },
  people: [{ key: STAFF, name: 'Синтетическая Алия' }],
  terminals: [{ branch_id: B1, terminal_id: T1, label: 'Касса 1' }],
  truncated: false,
  limit: 5000,
  events,
  ...extra,
});
const voided = {
  id: 'refund:1',
  at: '2026-11-19T06:20:00.000Z',
  source: 'pos',
  origin: 'pos_refunds',
  type: 'void',
  action: 'void',
  text: 'Отмена чека',
  branch_id: B1,
  person: { key: STAFF, name: '=Синтетическая Алия' },
  terminal_id: T1,
  object: null,
  order_id: ORDER,
  receipt: 17,
  amount_minor: '350050',
  reason: 'Синтетическая отмена; "ошибка"',
};
const office = {
  ...voided,
  id: 'bo:1',
  at: '2026-11-19T18:59:59.000Z',
  source: 'office',
  origin: 'bo_audit',
  type: 'office',
  text: 'Изменение в кабинете',
  person: null,
  terminal_id: null,
  order_id: null,
  receipt: null,
  amount_minor: null,
  reason: null,
};

test('the capability, the default day of Almaty and the problems of the filters', () => {
  assert.equal(eventJournalAvailable({ capabilities: { event_journal: true } }), true);
  assert.equal(eventJournalAvailable({ capabilities: { admin_users: true } }), false);
  assert.equal(eventJournalAvailable(null), false);
  // 19:30Z on the 19th is already the 20th in Almaty.
  const f = defaultFilters(new Date('2026-11-19T19:30:00Z'));
  assert.deepEqual(
    [f.from, f.to, f.all, f.type, f.source, f.person, f.receipt],
    ['2026-11-20', '2026-11-20', false, '', '', '', ''],
  );
  assert.equal(filtersProblem(f), null);
  assert.equal(filtersProblem({ ...f, from: '' }), 'Укажите даты начала и конца периода.');
  assert.equal(filtersProblem({ ...f, from: '2026-11-21' }), 'Начало периода позже конца.');
  assert.equal(filtersProblem({ ...f, from: '2026-10-20' }), 'Период - не больше 31 дня.');
  assert.equal(filtersProblem({ ...f, from: '2026-10-21', to: '2026-11-20' }), null);
  assert.equal(filtersProblem({ ...f, receipt: '0' }), 'Номер чека - целое число без знаков.');
  assert.equal(filtersProblem({ ...f, receipt: ' 17 ' }), null);
});

test('the query carries only what is set; the cabinet and its proxy pass only that', () => {
  const f = defaultFilters(new Date('2026-11-19T05:00:00Z'));
  assert.equal(journalQuery(f), 'from=2026-11-19&to=2026-11-19');
  const full = journalQuery({
    ...f,
    all: true,
    type: 'void',
    source: 'pos',
    person: STAFF,
    receipt: ' 17 ',
  });
  assert.equal(
    full,
    `from=2026-11-19&to=2026-11-19&scope=all&type=void&source=pos&person=${encodeURIComponent(STAFF)}&receipt=17`,
  );
  // An unknown person key or a wrong receipt never leaves.
  assert.equal(
    journalQuery({ ...f, person: 'x', receipt: 'abc' }),
    'from=2026-11-19&to=2026-11-19',
  );
  const path = (q) => `operations/branches/${B1}/admin/journal${q === undefined ? '' : '?' + q}`;
  const proxy = (q) =>
    `/v1/admin/backoffice/branches/${B1}/admin/journal${q === undefined ? '' : '?' + q}`;
  for (const [q, ok] of [
    [undefined, true],
    [full, true],
    ['from=2026-11-19&to=2026-11-19', true],
    ['from=2026-11-19', false],
    ['from=2026-11-19&to=2026-11-19&from=2026-11-18', false],
    ['from=2026-11-19&to=2026-11-19&limit=9', false],
    ['from=2026-11-19&to=2026-11-19&scope=org', false],
    ['from=2026-11-19&to=2026-11-19&person=staff:1', false],
    ['from=2026-11-19&to=2026-11-19&receipt=-1', false],
    ['from=19.11.2026&to=2026-11-19', false],
  ]) {
    assert.equal(allowedPath(path(q)), ok, `cabinet ${q}`);
    assert.equal(allowed('GET', proxy(q)), ok, `proxy ${q}`);
  }
  assert.equal(allowed('POST', proxy()), false);
  assert.equal(allowedPath(`operations/branches/not-a-uuid/admin/journal`), false);
});

test('the answer is checked before it is drawn', () => {
  const v = parseJournal(answer([voided, office]));
  assert.equal(v.events.length, 2);
  assert.deepEqual(missingSources(v), ['устройства']);
  for (const broken of [
    answer([voided], { schema_version: 2 }),
    answer([voided], { scope: 'org' }),
    answer([{ ...voided, source: 'kiosk' }]),
    answer([{ ...voided, amount_minor: '1.5' }]),
    answer([{ ...voided, at: 'вчера' }]),
    answer([{ ...voided, person: { key: 'x', name: 'y' } }]),
    answer([{ ...voided, branch_id: 'B1' }]),
    answer([voided], { coverage: { pos_audit: 'yes' } }),
    answer([voided], { truncated: 'no' }),
    null,
  ])
    assert.throws(() => parseJournal(broken), { message: 'INVALID_RESPONSE' });
});

test('texts: Almaty time, money, the cash desk, the receipt, the refusals', () => {
  const v = parseJournal(answer([voided, office]));
  assert.equal(journalTime('2026-11-19T06:20:00.000Z'), '19.11.2026 11:20:00');
  assert.equal(journalTime('2026-11-19T18:59:59.000Z'), '19.11.2026 23:59:59');
  assert.equal(journalTime('2026-11-19T19:00:00.000Z'), '20.11.2026 00:00:00');
  assert.equal(moneyText('350050'), '3 500,50 ₸');
  assert.equal(moneyText('100000'), '1 000 ₸');
  assert.equal(moneyText('-5'), '-0,05 ₸');
  assert.equal(moneyText(null), '');
  assert.equal(csvMoney('350050'), '3500,50');
  assert.equal(csvMoney('7'), '0,07');
  assert.equal(terminalText(v, v.events[0]), 'Касса 1');
  assert.equal(terminalText(v, { ...v.events[0], terminal_id: B2 }), 'Касса 10000000');
  assert.equal(terminalText(v, v.events[1]), '');
  assert.equal(detailText(v.events[0]), 'Чек 17');
  assert.equal(detailText({ ...v.events[0], object: 'Чек 17' }), 'Чек 17');
  assert.equal(personText(v.events[1]), 'Система');
  assert.equal(journalError(new ApiError('FORBIDDEN', 403)), JOURNAL_REASONS.FORBIDDEN);
  assert.equal(
    journalError(new ApiError('NOT_FOUND', 404)),
    'Журнал событий на этом сервере выключен.',
  );
  assert.equal(journalError(new Error('x')), 'Журнал не загрузился. Проверьте связь и повторите.');
  for (const text of Object.values(JOURNAL_REASONS)) {
    assert.doesNotMatch(text, /[—–]/);
    assert.doesNotMatch(text, /тест/i);
  }
});

test('CSV: BOM, «;», quoted cells, Almaty time, no formula from people', () => {
  const v = parseJournal(answer([voided, office]));
  const rows = journalCsv(v);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[1], [
    '19.11.2026 11:20:00',
    'Синтетическая точка',
    'Касса',
    'Отмена чека',
    'Отмена чека',
    "'=Синтетическая Алия",
    'Касса 1',
    '',
    '17',
    '3500,50',
    'Синтетическая отмена; "ошибка"',
  ]);
  assert.equal(rows[2][0], '19.11.2026 23:59:59');
  assert.equal(rows[2][5], 'Система');
  const text = csvText(rows);
  assert.ok(text.startsWith('﻿"Время (Алматы)";"Точка";'));
  assert.ok(text.includes('"Синтетическая отмена; ""ошибка"""'));
  assert.equal(text.split('\r\n').length, 3);
  assert.equal(csvName(v), 'pickchick-journal-2026-11-19-2026-11-19.csv');
  assert.equal(
    csvName(parseJournal(answer([], { scope: 'all' }))),
    'pickchick-journal-2026-11-19-2026-11-19-all.csv',
  );
  for (const cell of rows.flat()) assert.doesNotMatch(cell, /[—–]/);
});

test('search by the reason: one line of at most 100 signs, sent trimmed, shown and in the CSV name', () => {
  const f = defaultFilters(new Date('2026-11-19T05:00:00Z'));
  assert.equal(f.text, '');
  assert.equal(filtersProblem({ ...f, text: '  размен 50% ' }), null);
  assert.equal(
    filtersProblem({ ...f, text: 'x'.repeat(101) }),
    'Текст поиска - не больше 100 знаков.',
  );
  assert.equal(
    filtersProblem({ ...f, text: 'a\tb' }),
    'Текст поиска - одной строкой, без служебных символов.',
  );
  // Only a usable text leaves, trimmed and encoded; % and _ stay as they are.
  const q = journalQuery({ ...f, text: '  размен 50%_ ' });
  assert.equal(
    q,
    `from=2026-11-19&to=2026-11-19&text=${encodeURIComponent('размен 50%_').replaceAll('%20', '+')}`,
  );
  assert.equal(new URL(`http://x/?${q}`).searchParams.get('text'), 'размен 50%_');
  assert.equal(journalQuery({ ...f, text: '   ' }), 'from=2026-11-19&to=2026-11-19');
  assert.equal(journalQuery({ ...f, text: 'x'.repeat(101) }), 'from=2026-11-19&to=2026-11-19');
  // The cabinet and its proxy pass the text once, one line, a full Cyrillic text of 100 signs too.
  const path = (s) => `operations/branches/${B1}/admin/journal?${s}`;
  const proxy = (s) => `/v1/admin/backoffice/branches/${B1}/admin/journal?${s}`;
  const long = journalQuery({
    ...f,
    all: true,
    type: 'void',
    person: STAFF,
    text: 'ж'.repeat(100),
  });
  for (const [s, ok] of [
    [q, true],
    [long, true],
    [`${q}&text=x`, false],
    ['from=2026-11-19&to=2026-11-19&text=', false],
    [`from=2026-11-19&to=2026-11-19&text=${encodeURIComponent('a\nb')}`, false],
    [`from=2026-11-19&to=2026-11-19&text=${'x'.repeat(101)}`, false],
  ]) {
    assert.equal(allowedPath(path(s)), ok, `cabinet ${s}`);
    assert.equal(allowed('GET', proxy(s)), ok, `proxy ${s}`);
  }
  // The answer: no text from an older server, the text of the search otherwise.
  assert.equal(parseJournal(answer([voided])).text, null);
  const found = parseJournal(answer([voided], { text: 'ошибка' }));
  assert.equal(found.text, 'ошибка');
  assert.equal(csvName(found), 'pickchick-journal-2026-11-19-2026-11-19-search.csv');
  assert.throws(() => parseJournal(answer([voided], { text: 'x'.repeat(101) })), {
    message: 'INVALID_RESPONSE',
  });
  assert.throws(() => parseJournal(answer([voided], { text: 5 })), {
    message: 'INVALID_RESPONSE',
  });
});
