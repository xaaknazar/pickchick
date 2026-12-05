import { element as el, button, check, field, select } from './dom.js';
import { ApiError, message } from './api.js';
import { channelLabel } from './pos-day-model.js';
import { dayLabel, money } from './sales-report-model.js';
import {
  ACCEPT_UNAVAILABLE,
  CASH_SHIFTS_ACCEPT_PERMISSION,
  CASH_SHIFT_STATUS_LABELS,
  COMMENT_MAX,
  DESK_TABLE_HEAD,
  acceptCommand,
  acceptErrorText,
  acceptReason,
  acceptState,
  acceptanceLines,
  acceptedText,
  cashRows,
  cashierText,
  commentHint,
  commentProblem,
  commentRequired,
  coverageNotes,
  defaultPeriod,
  deskTotalsText,
  emptyText,
  fiscalText,
  openedClosedText,
  periodProblem,
  revenueRows,
  shiftIssues,
  shiftRow,
  terminalText,
  type CardRow,
  type CashDesk,
  type CashShift,
  type CashShiftsQuery,
  type CashShiftsView as View,
  type MethodRow,
} from './cash-shifts-model.js';

/**
 * What OperationsView hands to «Кассовые смены». `execute` sends one command with its reason and
 * answers null on success or the error itself (the same envelope, request id and recovery as the
 * other cabinet commands); `pending` and `recover` are the unconfirmed command of the cabinet.
 */
export type CashShiftsCallbacks = {
  load: (q: CashShiftsQuery) => Promise<View>;
  execute: (command: Record<string, unknown>, reason: string) => Promise<unknown>;
  can: (permission: string) => boolean;
  rights: (permission: string) => string | null;
  pending: () => boolean;
  recover: () => Promise<unknown>;
  /** actor:branch: a change of login or branch starts the tab anew. */
  scope: () => string;
};
type Accept = { comment: string; busy: boolean; error: string; done: string };

function notice(text: string, tone: 'info' | 'warn', testId: string) {
  const n = el('p', 'notice compact pos-notice' + (tone === 'warn' ? ' pos-warn' : ''), text);
  n.setAttribute('role', tone === 'warn' ? 'alert' : 'status');
  n.dataset.testid = testId;
  return n;
}
function badge(status: CashShift['status']) {
  return el(
    'span',
    'op-badge' + (status === 'accepted' ? ' good' : status === 'open' ? ' cs-open-badge' : ''),
    CASH_SHIFT_STATUS_LABELS[status],
  );
}
/** «Показатель ... сумма» lines of the card (never wider than the card). */
function lines(rows: CardRow[], testId: string) {
  const t = el('table', 'cs-lines');
  t.dataset.testid = testId;
  const body = el('tbody');
  for (const r of rows) {
    const tr = el('tr', r.strong ? 'cs-line-strong' : '');
    tr.dataset.key = r.key;
    const th = el('th', '', r.label);
    th.scope = 'row';
    // Amounts never break; a comment or a name wraps inside the card.
    tr.append(th, el('td', /₸$/.test(r.value) ? 'pos-nowrap' : 'cs-line-text', r.value));
    body.append(tr);
  }
  t.append(body);
  return t;
}
/** A table that scrolls inside its own box on a narrow screen (the page never does). */
function scrollTable(head: readonly string[], rows: Node[][], testId: string, cls = '') {
  const wrap = el('div', 'cs-table-wrap' + (cls ? ' ' + cls : ''));
  wrap.dataset.testid = testId;
  wrap.tabIndex = 0;
  const t = el('table', 'op-table cs-table'),
    h = el('thead'),
    tr = el('tr');
  for (const text of head) {
    const th = el('th', '', text);
    th.scope = 'col';
    tr.append(th);
  }
  h.append(tr);
  const body = el('tbody');
  for (const cells of rows) {
    const row = el('tr');
    for (const cell of cells) {
      const td = el('td');
      td.append(cell);
      row.append(td);
    }
    body.append(row);
  }
  t.append(h, body);
  wrap.append(t);
  return wrap;
}
const methodTable = (rows: MethodRow[], testId: string) =>
  scrollTable(
    ['Способ оплаты', 'Оплат', 'Продажи', 'Возвраты', 'Итого'],
    rows.map((r) => [
      document.createTextNode(r.label),
      document.createTextNode(String(r.count)),
      el('span', 'pos-nowrap', r.sales),
      el('span', 'pos-nowrap', r.refunds),
      el('span', 'pos-nowrap', r.net),
    ]),
    testId,
    'cs-card-table',
  );

/**
 * «Кассовые смены» of «Касса» (stage 4, owner 04.12.2026, as iiko «Активные смены»): a period
 * (the last 7 days by default), one table per cash desk with its totals under it, «Только
 * принятые», and the side card «Смена №N» with «Принять смену». Keeps its period, filters, last
 * answer and the open card between the renders of the page.
 */
export class CashShiftsView {
  private from = '';
  private to = '';
  private terminal = '';
  private acceptedOnly = false;
  private result: View | null = null;
  private key = '';
  private error = '';
  private busy = false;
  private scope = '';
  private root: HTMLElement | null = null;
  /** Every desk seen in this scope: the picker keeps them while one desk is shown. */
  private desks = new Map<string, string>();
  private openId: string | null = null;
  private dialog: HTMLDialogElement | null = null;
  private accepts = new Map<string, Accept>();
  constructor(private readonly cb: CashShiftsCallbacks) {}

  render(): HTMLElement {
    const scope = this.cb.scope();
    if (scope !== this.scope) this.reset(scope);
    const root = el('section', 'cash-shifts');
    root.dataset.testid = 'cash-shifts';
    this.root = root;
    this.draw();
    if (this.key !== this.want() && !this.busy) void this.fetch();
    return root;
  }
  private reset(scope: string) {
    this.scope = scope;
    const p = defaultPeriod();
    this.from = p.from;
    this.to = p.to;
    this.terminal = '';
    this.acceptedOnly = false;
    this.result = null;
    this.key = '';
    this.error = '';
    this.desks.clear();
    this.accepts.clear();
    this.closeCard();
  }
  private query(): CashShiftsQuery {
    return {
      from: this.from,
      to: this.to,
      terminal: this.terminal,
      acceptedOnly: this.acceptedOnly,
    };
  }
  private want() {
    return JSON.stringify([this.scope, this.query()]);
  }
  private async fetch(force = false) {
    if (force) this.key = '';
    const problem = periodProblem(this.from, this.to);
    if (problem) {
      this.draw();
      return;
    }
    const key = this.want(),
      scope = this.scope;
    this.busy = true;
    this.draw();
    try {
      const value = await this.cb.load(this.query());
      if (key !== this.want() || scope !== this.cb.scope()) return;
      this.result = value;
      this.key = key;
      this.error = '';
      for (const d of value.desks) this.desks.set(d.terminal_id, d.label);
    } catch (e) {
      if (key !== this.want() || scope !== this.cb.scope()) return;
      this.key = key;
      this.error =
        e instanceof ApiError && e.code === 'INVALID_REQUEST'
          ? 'Сервер не принял период: нужны даты «с» и «по», не больше 31 дня.'
          : e instanceof ApiError && e.code === 'NOT_FOUND'
            ? 'Список кассовых смен на сервере пока не включён. Обновите страницу позже.'
            : e instanceof ApiError && e.code === 'FORBIDDEN'
              ? 'У этой учётной записи нет доступа к данным точки.'
              : 'Кассовые смены не загрузились. Проверьте связь и нажмите «Обновить».';
    } finally {
      this.busy = false;
      if (key === this.want()) {
        this.draw();
        this.drawCard();
      }
    }
  }

  // ------------------------------------------------------------------------- list ----
  private draw() {
    const root = this.root;
    if (!root) return;
    root.replaceChildren();
    const controls = el('div', 'cs-controls');
    const period = (label: string, value: string, id: string, set: (v: string) => void) =>
      field(
        label,
        value,
        (v) => {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return;
          set(v);
          void this.fetch();
        },
        { id, type: 'date' },
      );
    const options = [
      { value: '', label: 'Все кассы' },
      ...[...this.desks].map(([value, label]) => ({ value, label })),
    ];
    if (this.terminal && !this.desks.has(this.terminal))
      options.push({ value: this.terminal, label: 'Выбранная касса' });
    const refresh = button(
      this.busy ? 'Загружаем...' : 'Обновить',
      () => void this.fetch(true),
      'button',
      'cs-refresh',
    );
    refresh.disabled = this.busy;
    controls.append(
      period('С', this.from, 'cs-from', (v) => (this.from = v)),
      period('По', this.to, 'cs-to', (v) => (this.to = v)),
      select(
        'Касса',
        this.terminal,
        options,
        (v) => {
          this.terminal = v;
          void this.fetch();
        },
        'cs-terminal',
      ),
      check(
        'Только принятые',
        this.acceptedOnly,
        (v) => {
          this.acceptedOnly = v;
          void this.fetch();
        },
        'cs-accepted-only',
      ),
      refresh,
    );
    root.append(controls);
    const problem = periodProblem(this.from, this.to);
    if (problem) root.append(notice(problem, 'warn', 'cs-period-problem'));
    if (this.error) root.append(notice(this.error, 'warn', 'cs-error'));
    if (this.cb.pending()) {
      const n = notice(
        'Результат прошлой операции ещё не подтверждён. Проверьте его, прежде чем принимать смену.',
        'info',
        'cs-pending',
      );
      n.append(
        ' ',
        button(
          'Проверить результат',
          () => void this.cb.recover().then(() => this.fetch(true)),
          'button',
          'cs-recover',
        ),
      );
      root.append(n);
    }
    const r = this.result;
    if (!r) {
      if (!this.error)
        root.append(
          notice(
            this.busy ? 'Загружаем кассовые смены...' : 'Данных пока нет.',
            'info',
            'cs-state',
          ),
        );
      return;
    }
    if (this.error) root.append(el('p', 'op-note', 'Ниже - последние полученные данные.'));
    root.append(el('p', 'op-note', `Учётные дни ${dayRange(r.from, r.to)}, время Алматы.`));
    for (const text of coverageNotes(r, this.acceptedOnly))
      root.append(notice(text, 'info', 'cs-coverage'));
    if (!r.accept_available) {
      const n = el('p', 'op-note', ACCEPT_UNAVAILABLE);
      n.dataset.testid = 'cs-accept-unavailable';
      root.append(n);
    }
    const desks = r.desks.filter((d) => d.shifts.length || !this.acceptedOnly);
    if (!desks.length || desks.every((d) => !d.shifts.length)) {
      root.append(notice(emptyText(this.acceptedOnly, r.coverage.pos_tables), 'info', 'cs-empty'));
      if (!desks.length) return;
    }
    for (const d of desks) root.append(this.deskBlock(d));
  }
  private deskBlock(d: CashDesk) {
    const box = el('article', 'panel op-panel cs-desk');
    box.dataset.testid = 'cs-desk';
    box.dataset.terminal = d.terminal_id;
    box.append(el('h3', '', d.label));
    const rows = d.shifts.map((s) => {
      const text = shiftRow(s);
      const open = button(text[0]!, () => this.openCard(s.shift_id), 'button subtle cs-open');
      open.dataset.testid = 'cs-open';
      open.dataset.shift = s.shift_id;
      open.setAttribute('aria-label', `Открыть смену ${text[0]!}, ${d.label}`);
      const status = el('div', 'cs-status');
      status.append(badge(s.status));
      const issues = s.status === 'open' ? [] : shiftIssues(s);
      if (issues.length) status.append(el('small', 'cs-issue', issues.join(', ')));
      return [
        open,
        document.createTextNode(text[1]!),
        el('span', 'pos-nowrap', text[2]!),
        el('span', 'pos-nowrap', text[3]!),
        el('span', 'pos-nowrap', text[4]!),
        el('strong', 'pos-nowrap', text[5]!),
        document.createTextNode(text[6]!),
        status,
      ];
    });
    const table = scrollTable(DESK_TABLE_HEAD, rows, 'cs-desk-table');
    // The whole row opens the card, as in iiko; the number is the keyboard way.
    table.querySelectorAll<HTMLTableRowElement>('tbody tr').forEach((tr, i) => {
      const s = d.shifts[i];
      if (!s) return;
      tr.classList.add('cs-row');
      tr.dataset.shift = s.shift_id;
      tr.addEventListener('click', (event) => {
        if ((event.target as HTMLElement).closest('button')) return;
        this.openCard(s.shift_id);
      });
    });
    if (!d.shifts.length) table.append(el('p', 'op-note', 'Смен за этот период нет.'));
    const totals = el('p', 'cs-desk-totals', deskTotalsText(d));
    totals.dataset.testid = 'cs-desk-totals';
    box.append(table, totals);
    return box;
  }

  // ------------------------------------------------------------------------- card ----
  private find(id: string): { desk: CashDesk; shift: CashShift } | null {
    for (const desk of this.result?.desks ?? []) {
      const shift = desk.shifts.find((s) => s.shift_id === id);
      if (shift) return { desk, shift };
    }
    return null;
  }
  private openCard(id: string) {
    this.openId = id;
    if (!this.dialog) {
      const d = el('dialog', 'op-dialog cs-card');
      d.dataset.testid = 'cs-card';
      d.addEventListener('close', () => {
        d.remove();
        if (this.dialog === d) {
          this.dialog = null;
          this.openId = null;
        }
      });
      document.body.append(d);
      this.dialog = d;
      d.showModal();
    }
    this.drawCard();
  }
  private closeCard() {
    const d = this.dialog;
    this.dialog = null;
    this.openId = null;
    if (d?.open) d.close();
    d?.remove();
  }
  private accept(id: string): Accept {
    let a = this.accepts.get(id);
    if (!a) {
      a = { comment: '', busy: false, error: '', done: '' };
      this.accepts.set(id, a);
    }
    return a;
  }
  private drawCard() {
    const d = this.dialog,
      id = this.openId;
    if (!d || !id) return;
    const found = this.find(id);
    const head = el('div', 'panel-head');
    const close = button('Закрыть', () => this.closeCard(), 'button subtle', 'cs-card-close');
    if (!found) {
      head.append(el('h2', '', 'Смена'), close);
      d.replaceChildren(
        head,
        el('p', 'op-note', 'Этой смены нет в списке за выбранный период. Закройте карточку.'),
      );
      return;
    }
    const { desk, shift: s } = found;
    const a = this.accept(id);
    const title = el('div');
    title.append(el('h2', '', `Смена №${s.number}`), badge(s.status));
    head.append(title, close);
    const facts = el('div', 'cs-card-facts');
    facts.append(
      el('p', 'op-note', `${desk.label} · учётный день ${dayLabel(s.business_date)}`),
      el('p', 'op-note', openedClosedText(s)),
      el('p', 'op-note', `Кассир: ${cashierText(s)}`),
    );
    const body: Node[] = [head, facts];
    // «Наличные в кассе».
    body.push(el('h3', '', 'Наличные в кассе'));
    if (s.card) body.push(lines(cashRows(s), 'cs-card-cash'));
    else
      body.push(
        el(
          'p',
          'op-note',
          s.status === 'open'
            ? 'Смена открыта: наличные в кассе будут видны после закрытия смены и Z-отчёта.'
            : 'Z-отчёт смены в облако ещё не поступал: строки наличных появятся после него.',
        ),
      );
    // «Выручка».
    body.push(el('h3', '', 'Выручка'));
    body.push(
      lines(
        [
          { key: 'cash', label: 'Наличные', value: money(s.cash_minor) },
          { key: 'cashless', label: 'Карты и другие безналичные', value: money(s.cashless_minor) },
          { key: 'total', label: 'Итого', value: money(s.total_minor), strong: true },
        ],
        'cs-card-revenue-total',
      ),
    );
    const rev = revenueRows(s.card);
    if (rev.revenue.length) body.push(methodTable(rev.revenue, 'cs-card-revenue'));
    else if (s.card) body.push(el('p', 'op-note', 'Оплат с выручкой в смене нет.'));
    if (rev.noRevenue.length) {
      body.push(el('h4', '', 'Без выручки'));
      body.push(
        el('p', 'op-note', 'Питание сотрудников и маркетинг не входят в выручку смены.'),
        methodTable(rev.noRevenue, 'cs-card-no-revenue'),
      );
    }
    if (s.card?.channels.length) {
      body.push(el('h4', '', 'По каналам'));
      body.push(
        scrollTable(
          ['Канал', 'Чеков', 'Сумма'],
          s.card.channels.map((c) => [
            document.createTextNode(channelLabel(c.channel)),
            document.createTextNode(String(c.count)),
            el('span', 'pos-nowrap', money(c.total_minor)),
          ]),
          'cs-card-channels',
          'cs-card-table',
        ),
      );
    }
    // Kaspi terminal and Webkassa.
    body.push(el('h3', '', 'Kaspi терминал'));
    const terminal = el(
      'p',
      'op-note' +
        (s.terminal_discrepancy_minor !== null && BigInt(s.terminal_discrepancy_minor) !== 0n
          ? ' cs-attention'
          : ''),
      terminalText(s),
    );
    terminal.dataset.testid = 'cs-card-terminal';
    body.push(terminal);
    body.push(el('h3', '', 'Чеки Webkassa'));
    const fiscal = el(
      'p',
      'op-note' + (s.pending_fiscal > 0 ? ' cs-attention' : ''),
      fiscalText(s),
    );
    fiscal.dataset.testid = 'cs-card-fiscal';
    body.push(fiscal);
    // «Приём».
    body.push(el('h3', '', 'Приём'));
    body.push(this.acceptBlock(desk, s, a));
    d.replaceChildren(...body);
  }
  private acceptBlock(desk: CashDesk, s: CashShift, a: Accept): HTMLElement {
    const box = el('div', 'cs-accept');
    box.dataset.testid = 'cs-card-acceptance';
    if (a.done) {
      const n = notice(a.done, 'info', 'cs-accept-done');
      box.append(n);
    }
    const state = acceptState(this.result ?? { accept_available: false }, s, this.can());
    // A refusal stays in sight after the list is refreshed (accepted in another window).
    if (a.error && state !== 'button') box.append(notice(a.error, 'warn', 'cs-accept-error'));
    if (state === 'accepted') {
      if (s.acceptance)
        box.append(
          lines(
            acceptanceLines(s.acceptance).map(([label, value], i) => ({
              key: ['actor', 'at', 'comment'][i]!,
              label,
              value,
            })),
            'cs-acceptance-lines',
          ),
        );
      else box.append(el('p', 'op-note', 'Смена принята.'));
      return box;
    }
    if (state === 'open') {
      box.append(
        el('p', 'op-note', 'Смена ещё открыта: принять её можно после закрытия на кассе.'),
      );
      return box;
    }
    if (state === 'unavailable') {
      const n = el('p', 'op-note', ACCEPT_UNAVAILABLE);
      n.dataset.testid = 'cs-card-accept-unavailable';
      box.append(n);
      return box;
    }
    if (state === 'no-right') {
      const n = el(
        'p',
        'op-note',
        this.cb.rights(CASH_SHIFTS_ACCEPT_PERMISSION) ??
          'Принять смену может управляющий точки или старший смены с этим правом.',
      );
      n.dataset.testid = 'cs-accept-rights';
      box.append(n);
      return box;
    }
    box.append(
      el('p', 'op-note', 'Принимая смену, вы подтверждаете её суммы. Отменить приём нельзя.'),
    );
    const required = commentRequired(s);
    const comment = field(
      required ? 'Комментарий (обязательно)' : 'Комментарий',
      a.comment,
      (v) => {
        a.comment = v;
        if (a.error) {
          a.error = '';
          errorLine.textContent = '';
        }
      },
      { id: 'cs-comment', multiline: true, max: COMMENT_MAX, required },
    );
    const hint = el('small', 'muted cs-comment-hint', commentHint(s));
    hint.dataset.testid = 'cs-comment-hint';
    hint.id = 'cs-comment-hint';
    comment.querySelector('textarea')?.setAttribute('aria-describedby', 'cs-comment-hint');
    comment.append(hint);
    const errorLine = el('p', 'op-form-error', a.error);
    errorLine.dataset.testid = 'cs-accept-error';
    errorLine.setAttribute('role', 'alert');
    const go = button(
      a.busy ? 'Принимаем...' : 'Принять смену',
      () => void this.send(desk, s),
      'button primary',
      'cs-accept',
    );
    go.disabled = a.busy;
    box.append(comment, errorLine, go);
    return box;
  }
  private can() {
    return this.cb.can(CASH_SHIFTS_ACCEPT_PERMISSION);
  }
  private async send(desk: CashDesk, s: CashShift) {
    const a = this.accept(s.shift_id);
    if (a.busy) return;
    const problem = commentProblem(s, a.comment);
    a.done = '';
    if (problem) {
      a.error = problem;
      this.drawCard();
      this.dialog?.querySelector<HTMLTextAreaElement>('#cs-comment')?.focus();
      return;
    }
    a.busy = true;
    a.error = '';
    this.drawCard();
    const failed = await this.cb.execute(acceptCommand(s, a.comment), acceptReason(desk, s));
    a.busy = false;
    if (failed) {
      a.error =
        (failed instanceof ApiError
          ? acceptErrorText({ code: failed.code, reason: failed.reason })
          : null) ?? message(failed);
      this.drawCard();
      // Accepted elsewhere or no longer closed: show what the server has now.
      if (failed instanceof ApiError && ['CONFLICT', 'NOT_FOUND'].includes(failed.code))
        await this.fetch(true);
      return;
    }
    a.comment = '';
    a.done = acceptedText(s);
    this.drawCard();
    await this.fetch(true);
  }
}
/** «28.11.2026 - 04.12.2026», one date when the period is one day. */
const dayRange = (from: string, to: string) =>
  from === to ? dayLabel(from) : `${dayLabel(from)} - ${dayLabel(to)}`;
