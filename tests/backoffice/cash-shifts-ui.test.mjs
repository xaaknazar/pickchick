// «Кассовые смены» of «Касса» (stage 4, owner 04.12.2026, as iiko «Активные смены», cloud 095):
// the cabinet side, pure, no browser. The allowlists of GET .../ops/cash-shifts (cabinet, operator
// proxy, public gateway), the parser, the period, the rows of a desk table, the shift card
// («Наличные в кассе», «Выручка», Kaspi terminal, Webkassa, «Приём») and the command
// cash_shift_accept with its comment rule and refusals. Synthetic values only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { allowedPath } from '../../apps/backoffice/dist/api.js';
import { allowed } from '../../apps/backoffice/server.mjs';
import {
  RIGHTS_TEXT,
  commandPermission,
  permitted,
  rightsText,
} from '../../apps/backoffice/dist/operations-model.js';
import { auditAction } from '../../apps/backoffice/dist/audit-model.js';
import * as m from '../../apps/backoffice/dist/cash-shifts-model.js';

const branch = randomUUID();
const desk = { one: randomUUID(), two: randomUUID() };
const LONG_DASHES = /[–—]/;

/** A closed shift with a Z report, everything matching, as the server answers it. */
function shift(over = {}) {
  return {
    shift_id: randomUUID(),
    number: 158,
    business_date: '2026-12-03',
    opened_at: '2026-12-03T04:00:00.000Z', // 09:00 Almaty
    closed_at: '2026-12-03T18:10:00.000Z', // 23:10 Almaty
    status: 'closed',
    cash_minor: '22292000',
    cashless_minor: '5000000',
    total_minor: '27292000',
    opened_by: { staff_id: 's-1', name: 'Айгерим' },
    closed_by: { staff_id: 's-1', name: 'Айгерим' },
    discrepancy_minor: '0',
    terminal_discrepancy_minor: '0',
    pending_fiscal: 0,
    card: {
      opening_cash_minor: '0',
      cash_sales_minor: '22292000',
      cash_refunds_minor: '0',
      cash_in_minor: '185000',
      cash_out_minor: '0',
      expected_cash_minor: '22477000',
      counted_cash_minor: '22477000',
      final_withdrawal_minor: null,
      closing_balance_minor: null,
      methods: [
        { method: 'cash', sales_minor: '22292000', refunds_minor: '0', count: 40 },
        { method: 'kaspi_terminal', sales_minor: '5200000', refunds_minor: '200000', count: 12 },
        { method: 'kaspi_manual', sales_minor: '0', refunds_minor: '0', count: 0 },
        { method: 'staff_meal', sales_minor: '300000', refunds_minor: '0', count: 2 },
        { method: 'marketing', sales_minor: '0', refunds_minor: '0', count: 0 },
      ],
      channels: [{ channel: 'hall_dine_in', total_minor: '27292000', count: 52 }],
    },
    acceptance: null,
    ...over,
  };
}
function view(over = {}) {
  return {
    schema_version: 1,
    branch_id: branch,
    timezone: 'Asia/Almaty',
    from: '2026-11-28',
    to: '2026-12-04',
    accept_available: true,
    coverage: { pos_tables: true, acceptances: true },
    desks: [
      {
        terminal_id: desk.one,
        desk_number: 3,
        label: 'Касса 3',
        shifts: [shift()],
        totals: { cash_minor: '22292000', cashless_minor: '5000000', total_minor: '27292000' },
      },
    ],
    ...over,
  };
}

test('allowlists: ops/cash-shifts takes from, to, one desk and accepted=only, nothing else', async () => {
  const cabinet = (q) => allowedPath(`operations/branches/${branch}/ops/cash-shifts?${q}`);
  const proxy = (q) =>
    allowed('GET', `/v1/admin/backoffice/branches/${branch}/ops/cash-shifts?${q}`);
  for (const check of [cabinet, proxy]) {
    assert.equal(check('from=2026-11-28&to=2026-12-04'), true);
    assert.equal(check(`from=2026-11-28&to=2026-12-04&terminal_id=${desk.one}`), true);
    assert.equal(check('from=2026-11-28&to=2026-12-04&accepted=only'), true);
    assert.equal(
      check(`to=2026-12-04&accepted=only&terminal_id=${desk.one}&from=2026-11-28`),
      true,
    );
    for (const q of [
      '',
      'from=2026-11-28',
      'to=2026-12-04',
      'from=28.11.2026&to=2026-12-04',
      'from=2026-11-28&to=2026-12-04&from=2026-11-27',
      'from=2026-11-28&to=2026-12-04&terminal_id=desk-1',
      `from=2026-11-28&to=2026-12-04&terminal_id=${desk.one}&terminal_id=${desk.two}`,
      'from=2026-11-28&to=2026-12-04&accepted=all',
      'from=2026-11-28&to=2026-12-04&accepted=only&accepted=only',
      'from=2026-11-28&to=2026-12-04&date=2026-12-04',
    ])
      assert.equal(check(q), false, q);
  }
  assert.equal(allowedPath(`operations/branches/${branch}/ops/cash-shifts`), false);
  assert.equal(allowed('POST', `/v1/admin/backoffice/branches/${branch}/ops/cash-shifts`), false);
  // The command goes the way of every cabinet command.
  assert.equal(allowedPath(`operations/branches/${branch}/commands`), true);
  assert.equal(allowed('POST', `/v1/admin/backoffice/branches/${branch}/commands`), true);
  // The modules of the tab are among the static files of the operator proxy.
  const server = await readFile(
    new URL('../../apps/backoffice/server.mjs', import.meta.url),
    'utf8',
  );
  assert.match(server, /'cash-shifts',\s+'cash-shifts-model',/);
  // The public gateway lets the view through and nothing under it.
  const caddy = await readFile(
    new URL('../../infra/public-staging/gateway.Caddyfile', import.meta.url),
    'utf8',
  );
  const regex = new RegExp(/path_regexp backoffice_get (\S+)/.exec(caddy)[1]);
  const base = `/v1/admin/backoffice/branches/${branch}`;
  assert.equal(regex.test(`${base}/ops/cash-shifts`), true);
  assert.equal(regex.test(`${base}/ops/pos-day`), true);
  for (const path of [`${base}/ops/cash-shifts/x`, `${base}/ops/cash-shift`])
    assert.equal(regex.test(path), false, path);
});

test('parser: the contract answer passes, a foreign or half answer never renders', () => {
  const v = m.cashShiftsView(view(), branch);
  assert.equal(v.desks.length, 1);
  const s = v.desks[0].shifts[0];
  assert.equal(s.number, '158');
  assert.equal(s.status, 'closed');
  assert.equal(s.card.final_withdrawal_minor, null);
  assert.equal(s.acceptance, null);
  assert.equal(v.accept_available, true);
  const accepted = m.cashShiftsView(
    view({
      desks: [
        {
          ...view().desks[0],
          shifts: [
            shift({
              status: 'accepted',
              card: null,
              acceptance: {
                actor: { id: randomUUID(), name: 'Управляющий' },
                accepted_at: '2026-12-04T05:00:00.000Z',
                comment: null,
              },
            }),
          ],
        },
      ],
    }),
    branch,
  );
  assert.equal(accepted.desks[0].shifts[0].acceptance.actor.name, 'Управляющий');
  const bad = [
    view({ branch_id: randomUUID() }),
    view({ schema_version: 2 }),
    view({ accept_available: 'yes' }),
    view({ coverage: { pos_tables: true } }),
    view({ desks: null }),
    view({ from: '28.11.2026' }),
    view({ desks: [{ ...view().desks[0], totals: { cash_minor: 1 } }] }),
    view({ desks: [{ ...view().desks[0], shifts: [shift({ status: 'deleted' })] }] }),
    view({ desks: [{ ...view().desks[0], shifts: [shift({ cash_minor: '12.5' })] }] }),
    view({ desks: [{ ...view().desks[0], shifts: [shift({ pending_fiscal: -1 })] }] }),
    view({ desks: [{ ...view().desks[0], shifts: [shift({ number: 'один' })] }] }),
    view({
      desks: [
        { ...view().desks[0], shifts: [shift({ card: { ...shift().card, methods: null } })] },
      ],
    }),
    view({
      desks: [{ ...view().desks[0], shifts: [shift({ acceptance: { accepted_at: 'x' } })] }],
    }),
  ];
  for (const b of bad) assert.throws(() => m.cashShiftsView(b, branch), /INVALID_RESPONSE/);
});

test('period: the last 7 days of Almaty by default, at most 31 days, the query keys', () => {
  // 04.12.2026 02:00 Almaty is still 03.12 in UTC.
  const now = Date.parse('2026-12-03T21:00:00.000Z');
  assert.deepEqual(m.defaultPeriod(now), { from: '2026-11-28', to: '2026-12-04' });
  assert.equal(m.periodProblem('2026-11-28', '2026-12-04'), null);
  assert.equal(m.periodProblem('2026-11-04', '2026-12-04'), null);
  assert.match(m.periodProblem('2026-11-03', '2026-12-04'), /не больше 31 дня/);
  assert.match(m.periodProblem('2026-12-05', '2026-12-04'), /раньше/);
  assert.match(m.periodProblem('', '2026-12-04'), /обе даты/);
  assert.deepEqual(
    m.cashShiftsQuery({ from: '2026-11-28', to: '2026-12-04', terminal: '', acceptedOnly: false }),
    { from: '2026-11-28', to: '2026-12-04' },
  );
  assert.deepEqual(
    m.cashShiftsQuery({
      from: '2026-11-28',
      to: '2026-12-04',
      terminal: desk.one,
      acceptedOnly: true,
    }),
    { from: '2026-11-28', to: '2026-12-04', terminal_id: desk.one, accepted: 'only' },
  );
});

test('desk table: the iiko columns, the time span, the cashier and the desk totals', () => {
  assert.deepEqual(
    [...m.DESK_TABLE_HEAD],
    ['Смена №', 'Учётный день', 'Время', 'Наличные', 'Карты', 'Итого', 'Кассир', 'Статус'],
  );
  assert.deepEqual(m.CASH_SHIFT_STATUS_LABELS, {
    open: 'Открыта',
    closed: 'Закрыта',
    accepted: 'Принята',
  });
  const s = m.cashShiftsView(view(), branch).desks[0].shifts[0];
  assert.deepEqual(m.shiftRow(s), [
    '№158',
    '03.12.2026',
    '09:00 - 23:10',
    '222 920 ₸',
    '50 000 ₸',
    '272 920 ₸',
    'Айгерим',
    'Закрыта',
  ]);
  // Past midnight the closing date is shown; an open shift has no end.
  assert.equal(
    m.shiftTimeText({ opened_at: '2026-12-03T17:00:00Z', closed_at: '2026-12-03T20:10:00Z' }),
    '22:00 - 04.12 01:10',
  );
  assert.equal(m.shiftTimeText({ opened_at: '2026-12-03T04:00:00Z', closed_at: null }), 'с 09:00');
  assert.equal(
    m.cashierText({
      opened_by: { staff_id: 'a', name: 'Айгерим' },
      closed_by: { staff_id: 'b', name: 'Данияр' },
    }),
    'Айгерим, закрыл Данияр',
  );
  assert.equal(m.cashierText({ opened_by: null, closed_by: null }), '-');
  assert.equal(
    m.deskTotalsText(view().desks[0]),
    'Итого по кассе: наличные 222 920 ₸, карты 50 000 ₸, всего 272 920 ₸',
  );
  assert.equal(m.emptyText(false, true), 'Кассовых смен за этот период нет.');
  assert.equal(m.emptyText(true, true), 'Принятых смен за этот период нет.');
  assert.deepEqual(m.coverageNotes(m.cashShiftsView(view(), branch), false), []);
  assert.equal(
    m.coverageNotes(
      m.cashShiftsView(view({ coverage: { pos_tables: false, acceptances: false } }), branch),
      false,
    ).length,
    2,
  );
});

test('card: «Наличные в кассе» as in iiko, the final withdrawal only when sent', () => {
  const s = m.cashShiftsView(view(), branch).desks[0].shifts[0];
  assert.deepEqual(
    m.cashRows(s).map((r) => [r.label, r.value]),
    [
      ['Входящий остаток', '0 ₸'],
      ['Наличная выручка', '222 920 ₸'],
      ['Возвраты наличными', '0 ₸'],
      ['Всего внесено', '1 850 ₸'],
      ['Всего изъято', '0 ₸'],
      ['Ожидалось', '224 770 ₸'],
      ['Пересчитано', '224 770 ₸'],
      ['Расхождение', '0 ₸'],
      // Until the cash desk sends the balance it is the counted cash (docs, step 3).
      ['Остаток на конец дня', '224 770 ₸'],
    ],
  );
  const withdrawn = m.cashRows({
    ...s,
    // The Z of edge 033 carries the amount taken as a positive sum, like «Всего изъято».
    card: { ...s.card, final_withdrawal_minor: '22477000', closing_balance_minor: '0' },
  });
  assert.deepEqual(withdrawn.slice(-2), [
    { key: 'final', label: 'Итоговое изъятие', value: '224 770 ₸' },
    { key: 'closing', label: 'Остаток на конец дня', value: '0 ₸', strong: true },
  ]);
  assert.deepEqual(m.cashRows({ ...s, card: null }), []);
  const missing = m.cashRows({
    ...s,
    discrepancy_minor: null,
    card: { ...s.card, counted_cash_minor: null },
  });
  assert.equal(missing.find((r) => r.key === 'counted').value, 'нет данных');
  assert.equal(missing.find((r) => r.key === 'discrepancy').value, 'нет данных');
});

test('card: «Выручка» by method in the cabinet names, staff meal and marketing apart', () => {
  const s = m.cashShiftsView(view(), branch).desks[0].shifts[0];
  const rows = m.revenueRows(s.card);
  assert.deepEqual(
    rows.revenue.map((r) => [r.label, r.count, r.sales, r.refunds, r.net]),
    [
      ['Наличные', 40, '222 920 ₸', '0 ₸', '222 920 ₸'],
      ['Kaspi терминал', 12, '52 000 ₸', '2 000 ₸', '50 000 ₸'],
    ],
  );
  assert.deepEqual(
    rows.noRevenue.map((r) => [r.label, r.count, r.net]),
    [['Питание сотрудников', 2, '3 000 ₸']],
  );
  assert.deepEqual(m.revenueRows(null), { revenue: [], noRevenue: [] });
  assert.equal(m.terminalText(s), 'Сумма терминала совпала с итогом кассы.');
  assert.equal(
    m.terminalText({ ...s, terminal_discrepancy_minor: '-50000' }),
    'Разница терминала с итогом кассы: -500 ₸.',
  );
  assert.match(m.terminalText({ ...s, terminal_discrepancy_minor: null }), /не введена/);
  assert.match(m.fiscalText({ pending_fiscal: 2 }), /Не оформлено чеков Webkassa: 2/);
  assert.match(m.fiscalText({ pending_fiscal: 0 }), /Все чеки/);
  assert.deepEqual(
    m.acceptanceLines({
      actor: { id: 'x', name: 'Управляющий' },
      accepted_at: '2026-12-04T05:00:00.000Z',
      comment: null,
    }),
    [
      ['Принял', 'Управляющий'],
      ['Когда', '04.12.2026 10:00'],
      ['Комментарий', 'без комментария'],
    ],
  );
});

test('accept: comment required on a discrepancy, the terminal or unrecorded receipts', () => {
  const s = m.cashShiftsView(view(), branch).desks[0].shifts[0];
  assert.equal(m.commentRequired(s), false);
  assert.equal(m.commentProblem(s, ''), null);
  assert.match(m.commentHint(s), /по желанию/);
  assert.match(m.commentProblem(s, 'ок'), /не короче 3/);
  assert.match(m.commentProblem(s, 'x'.repeat(301)), /не длиннее 300/);
  for (const over of [
    { discrepancy_minor: '-50000' },
    { terminal_discrepancy_minor: '100' },
    { pending_fiscal: 1 },
  ]) {
    const x = { ...s, ...over };
    assert.equal(m.commentRequired(x), true, JSON.stringify(over));
    assert.match(m.commentProblem(x, '  '), /Напишите комментарий/);
    assert.match(m.commentHint(x), /обязателен/);
    assert.equal(m.commentProblem(x, 'Недостача, кассир объяснил'), null);
  }
  assert.deepEqual(m.shiftIssues({ ...s, discrepancy_minor: '-50000', pending_fiscal: 2 }), [
    'расхождение наличных -500 ₸',
    'не оформлено чеков Webkassa: 2',
  ]);
  assert.deepEqual(m.acceptCommand(s, '  '), { type: 'cash_shift_accept', shift_id: s.shift_id });
  assert.deepEqual(m.acceptCommand(s, ' Недостача 500 '), {
    type: 'cash_shift_accept',
    shift_id: s.shift_id,
    comment: 'Недостача 500',
  });
  assert.equal(
    m.acceptReason({ label: 'Касса 3' }, s),
    'Касса: приём кассовой смены №158, Касса 3',
  );
  // The button: only a closed shift, only with the server and the right.
  assert.equal(m.acceptState({ accept_available: true }, s, true), 'button');
  assert.equal(m.acceptState({ accept_available: true }, s, false), 'no-right');
  assert.equal(m.acceptState({ accept_available: false }, s, true), 'unavailable');
  assert.equal(m.acceptState({ accept_available: true }, { status: 'open' }, true), 'open');
  assert.equal(m.acceptState({ accept_available: true }, { status: 'accepted' }, true), 'accepted');
});

test('accept: the right, the audit line and every refusal in words', () => {
  assert.equal(m.CASH_SHIFTS_ACCEPT_PERMISSION, 'cash_shifts.accept');
  assert.equal(commandPermission({ type: 'cash_shift_accept' }), 'cash_shifts.accept');
  assert.equal(
    permitted({ role: 'analyst', permissions: ['cash_shifts.accept'] }, 'cash_shifts.accept'),
    true,
  );
  assert.equal(permitted({ role: 'manager', permissions: [] }, 'cash_shifts.accept'), false);
  assert.ok(RIGHTS_TEXT['cash_shifts.accept']);
  assert.equal(
    rightsText({ permissions: [] }, 'cash_shifts.accept'),
    RIGHTS_TEXT['cash_shifts.accept'],
  );
  assert.deepEqual(auditAction('cash_shift_accept'), {
    section: 'Касса',
    text: 'Приём кассовой смены',
  });
  for (const code of ['FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'INVALID_REQUEST', 'NOT_READY'])
    assert.ok(m.acceptErrorText({ code }), code);
  assert.equal(m.acceptErrorText({ code: 'NETWORK' }), null);
  assert.match(m.acceptErrorText({ code: 'CONFLICT' }), /уже приняли или она ещё не закрыта/);
  assert.match(m.acceptErrorText({ code: 'NOT_READY' }), /не включён на сервере/);
});

test('words: Russian, the plain hyphen, no «тест»', () => {
  const s = m.cashShiftsView(view(), branch).desks[0].shifts[0];
  const x = {
    ...s,
    discrepancy_minor: '-50000',
    terminal_discrepancy_minor: '100',
    pending_fiscal: 3,
  };
  const texts = [
    m.CASH_SHIFTS_TAB,
    m.ACCEPT_UNAVAILABLE,
    ...m.DESK_TABLE_HEAD,
    ...Object.values(m.CASH_SHIFT_STATUS_LABELS),
    ...m.shiftRow(s),
    ...m.cashRows(s).map((r) => r.label + r.value),
    m.commentHint(x),
    m.commentProblem(x, ''),
    m.terminalText(x),
    m.fiscalText(x),
    m.openedClosedText(s),
    m.deskTotalsText(view().desks[0]),
    m.periodProblem('2026-11-01', '2026-12-04'),
    ...m.coverageNotes(
      m.cashShiftsView(view({ coverage: { pos_tables: false, acceptances: false } }), branch),
      true,
    ),
    ...['FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'INVALID_REQUEST', 'NOT_READY'].map((code) =>
      m.acceptErrorText({ code }),
    ),
    RIGHTS_TEXT['cash_shifts.accept'],
  ];
  for (const t of texts) {
    assert.doesNotMatch(t, LONG_DASHES, t);
    assert.doesNotMatch(t.toLowerCase(), /тест/, t);
  }
});
