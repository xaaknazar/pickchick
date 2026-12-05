import { element as el, button, field, select, check } from './dom.js';
import { cards, isoDay, isoMonth, ui } from './ui-fixes.js';
import { csvTenge } from './sales-report-model.js';
import {
  FinanceModel,
  money,
  minor,
  today,
  csv,
  type FinanceEntry,
  type JournalRow,
  type FinanceHistoryEvent,
} from './finance-model.js';
import {
  financeReportPrintModel,
  reportData,
  percent,
  type Basis,
  type FinancePrintSheet,
} from './finance-report.js';
import { expenseChart, trendChart } from './finance-charts.js';

const kinds: Record<string, string> = {
  expense: 'Расход',
  income: 'Поступление',
  transfer: 'Перевод между счетами',
  accrual_expense: 'Начисление расхода',
  accrual_income: 'Начисление дохода',
};
function table(headers: string[], rows: (string | HTMLElement)[][]) {
  const wrap = el('div', 'table-scroll');
  const t = el('table');
  const head = el('thead'),
    tr = el('tr');
  headers.forEach((h) => tr.append(el('th', '', h)));
  head.append(tr);
  const body = el('tbody');
  for (const cells of rows) {
    const r = el('tr');
    for (const c of cells) {
      const td = el('td');
      if (typeof c === 'string') td.textContent = c;
      else td.append(c);
      r.append(td);
    }
    body.append(r);
  }
  if (!rows.length) {
    const td = el('td', 'empty', 'За выбранный период записей нет.');
    td.colSpan = headers.length;
    const r = el('tr');
    r.append(td);
    body.append(r);
  }
  t.append(head, body);
  wrap.append(t);
  return cards(wrap, headers);
}
const options = (v: Record<string, string>) =>
  Object.entries(v).map(([value, label]) => ({ value, label }));
function download(name: string, rows: string[][]) {
  const a = el('a');
  const url = URL.createObjectURL(new Blob([csv(rows)], { type: 'text/csv;charset=utf-8' }));
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
/** A4 print sheet for «ОПиУ» / «ДДС» (workforce.css @media print, .sp-print-root). */
function printFinanceReport(sheet: FinancePrintSheet) {
  document.querySelector('.sp-print-root')?.remove();
  const root = el('div', 'sp-print-root');
  root.dataset.testid = 'sp-print-root';
  root.append(el('h1', '', sheet.title));
  for (const line of sheet.meta) root.append(el('p', '', line));
  const summary = el('table', 'count-sheet');
  const sumHead = el('tr');
  for (const h of ['Показатель', 'Сумма']) sumHead.append(el('th', '', h));
  summary.append(sumHead);
  for (const [label, value] of sheet.totals) {
    const tr = el('tr');
    tr.append(el('td', '', label), el('td', '', value));
    summary.append(tr);
  }
  root.append(summary);
  const detail = el('table', 'count-sheet');
  const detHead = el('tr');
  for (const h of sheet.headers) detHead.append(el('th', '', h));
  detail.append(detHead);
  for (const row of sheet.rows) {
    const tr = el('tr');
    for (const text of row.cells) {
      const td = el('td');
      if (row.emphasis === 'item') td.textContent = text;
      else td.append(el('strong', '', text));
      tr.append(td);
    }
    detail.append(tr);
  }
  root.append(detail);
  for (const note of sheet.notes) root.append(el('p', '', note));
  for (const sig of sheet.signatures) root.append(el('p', '', sig));
  document.body.append(root);
  document.documentElement.classList.add('sp-printing');
  const done = () => {
    document.documentElement.classList.remove('sp-printing');
    root.remove();
  };
  window.addEventListener('afterprint', done, { once: true });
  window.print();
  setTimeout(() => {
    if (document.documentElement.classList.contains('sp-printing')) done();
  }, 60000);
}
const fresh = (): FinanceEntry => ({
  id: crypto.randomUUID(),
  kind: 'expense',
  amount_minor: '',
  cash_date: today(),
  recognition_date: today(),
  account_id: null,
  to_account_id: null,
  category_id: 'rent',
  center: 'restaurant',
  counterparty: '',
  reference: '',
  note: '',
});

const entryStatus = (r: JournalRow) =>
  r.replaced_by ? 'Изменена' : r.void_reason ? 'Удалена' : 'Проведена';
const timestamp = (v: string) => new Date(v).toLocaleString('ru-RU', { timeZone: 'Asia/Almaty' });

export class FinanceView {
  private tab = 'overview';
  private extraOpen = false;
  private editing = false;
  private draft = fresh();
  private amount = '';
  private recognize = true;
  private formError = '';
  private detail: JournalRow | null = null;
  private scope = '';
  private accountDraft = { name: '', kind: 'cash', opening_date: today(), opening: '0' };
  private accountOpen = false;
  private periodDraft = { month: '', reason: '' };
  private voidReason = '';
  private deleteOpen = false;
  private replacingId = '';
  private editReason = '';
  constructor(
    private model: FinanceModel,
    private changed: () => void,
    private payments: () => void,
  ) {}
  get dirty() {
    return this.editing;
  }
  /**
   * Lane bo-ui (audit F03, F09): who may write the ledger, in words, for a person who cannot.
   * app.ts sets it; null keeps the cabinet's silent disabled buttons.
   */
  rights: () => string | null = () => null;
  clear() {
    this.editing = false;
    this.extraOpen = false;
    this.draft = fresh();
    this.amount = '';
    this.formError = '';
    this.detail = null;
    this.accountDraft = { name: '', kind: 'cash', opening_date: today(), opening: '0' };
    this.accountOpen = false;
    this.periodDraft = { month: '', reason: '' };
    this.voidReason = '';
    this.deleteOpen = false;
    this.replacingId = '';
    this.editReason = '';
  }
  private act(label: string, fn: () => void, primary = false) {
    const b = button(label, fn, primary ? 'button primary' : 'button');
    b.disabled = !this.model.writable;
    const why = this.model.roleWrites ? null : this.rights();
    if (why) b.title = why;
    return b;
  }
  render(target: HTMLElement) {
    const m = this.model,
      d = m.data;
    if (this.scope !== m.actor + ':' + m.branch) {
      this.scope = m.actor + ':' + m.branch;
      this.clear();
    }
    if (this.editing && m.lastEntryId === this.draft.id) this.clear();
    const area = el('div', 'finance-workspace');
    target.append(area);
    const filterPanel = el('section', 'finance-filters');
    filterPanel.setAttribute('aria-label', 'Период и подразделение');
    const toolbar = el('form', 'finance-toolbar finance-period-filter');
    const start = field('С даты', m.start, () => {}, {
        type: 'date',
        required: true,
        id: 'finance-start',
      }),
      end = field('По дату', m.end, () => {}, { type: 'date', required: true, id: 'finance-end' });
    const center = select(
      'Подразделение',
      m.center,
      options({
        all: 'Все подразделения',
        restaurant: 'Ресторан',
        workshop: 'Цех',
        office: 'Офис',
        shared: 'Общие',
      }),
      () => {},
      'finance-center',
    );
    const apply = button('Показать', () => {
      if (!toolbar.reportValidity()) return;
      m.start = start.querySelector('input')!.value;
      m.end = end.querySelector('input')!.value;
      m.center = center.querySelector('select')!.value;
      m.page = 0;
      void m.load();
    });
    apply.disabled = m.busy || !!m.pending || this.editing;
    toolbar.append(start, end, center, apply);
    toolbar.addEventListener('submit', (e) => {
      e.preventDefault();
      apply.click();
    });
    filterPanel.append(toolbar);
    const quick = el('div', 'finance-quick-periods');
    const current = today();
    const previousEnd = new Date(Date.parse(current.slice(0, 7) + '-01T00:00:00Z') - 86400000)
      .toISOString()
      .slice(0, 10);
    for (const [label, from, to] of [
      ['Этот месяц', current.slice(0, 7) + '-01', current],
      ['Прошлый месяц', previousEnd.slice(0, 7) + '-01', previousEnd],
      ['С начала года', current.slice(0, 4) + '-01-01', current],
    ]) {
      const shortcut = button(
        label!,
        () => {
          m.start = from!;
          m.end = to!;
          m.page = 0;
          void m.load();
        },
        'finance-period-shortcut',
      );
      shortcut.setAttribute('aria-pressed', String(m.start === from && m.end === to));
      shortcut.disabled = m.busy || !!m.pending || this.editing;
      quick.append(shortcut);
    }
    filterPanel.append(quick);
    area.append(filterPanel);
    const tabs = el('nav', 'finance-tabs');
    tabs.setAttribute('aria-label', 'Финансовые отчёты');
    for (const [id, label] of [
      ['overview', 'Сводка'],
      ['journal', 'Журнал операций'],
      ['cash', 'ДДС'],
      ['pnl', 'ОПиУ'],
      ['accounts', 'Настройки'],
    ]) {
      const b = button(
        label!,
        () => {
          m.notice = '';
          this.tab = id!;
          this.detail = null;
          this.deleteOpen = false;
          this.voidReason = '';
          this.changed();
        },
        this.tab === id ? 'button selected' : 'button',
      );
      b.setAttribute('aria-current', this.tab === id ? 'page' : 'false');
      b.disabled = this.editing || m.busy || !!m.pending;
      tabs.append(b);
    }
    const payments = button('Оплаты и чеки', this.payments, 'button subtle');
    payments.disabled = this.editing || m.busy || !!m.pending;
    tabs.append(payments);
    area.append(tabs);
    if (m.error) {
      const n = el('div', 'notice error', m.error);
      n.setAttribute('role', 'alert');
      area.append(n);
    }
    if (m.notice) {
      const n = el('p', 'notice compact', m.notice);
      n.setAttribute('role', 'status');
      area.append(n);
    }
    const why = d && !m.roleWrites ? this.rights() : null;
    if (why) {
      const n = el('p', 'notice compact finance-rights', why + ' У вас - просмотр.');
      n.dataset.testid = 'finance-rights';
      area.append(n);
    }
    if (m.pending) {
      const n = el(
        'div',
        'notice',
        'Запрос сохранён, но его результат ещё не подтверждён. Проверка повторит тот же запрос без второй записи.',
      );
      const b = button('Проверить результат', () => void m.recover());
      b.disabled = m.busy;
      n.append(b);
      area.append(n);
    }
    if (!d || m.busy) {
      area.append(
        el(
          'p',
          'muted',
          m.busy
            ? 'Загружаем финансовый журнал...'
            : 'Нет подтверждённых данных. Нажмите «Показать», чтобы повторить загрузку.',
        ),
      );
      return;
    }
    area.append(
      el(
        'p',
        'finance-source',
        'По внесённым операциям. Продажи и банковские выписки автоматически не загружаются.',
      ),
    );
    if (this.editing) {
      area.append(this.editor());
      return;
    }
    if (this.detail) {
      const selectedId = this.detail.id;
      const visible = d.journal.find((r) => r.id === selectedId);
      if (visible) this.detail = visible;
      else {
        // A correction may move the latest version outside the selected period.
        // Refresh it from the complete chain, including a just-confirmed deletion.
        const linked = d.journal.find((r) =>
          r.history?.some((event) => event.after?.id === selectedId),
        );
        if (linked?.history) {
          const removed = linked.history.find((event) => event.before?.id === selectedId);
          this.detail = {
            ...this.detail,
            history: linked.history,
            replaced_by: removed?.after?.id ?? null,
            void_reason: removed?.reason ?? null,
            void_author: removed?.author ?? null,
            voided_at: removed?.created_at ?? null,
          };
        }
      }
      area.append(this.details(this.detail));
      return;
    }
    if (this.tab === 'journal') this.journal(area);
    if (this.tab === 'overview') this.overview(area);
    if (this.tab === 'cash' || this.tab === 'pnl') this.report(area, this.tab);
    if (this.tab === 'accounts') this.accounts(area);
  }
  private journal(area: HTMLElement) {
    const m = this.model,
      d = m.data!;
    const top = el('div', 'finance-heading');
    top.append(
      el('h2', '', 'Операции'),
      this.act(
        'Добавить операцию',
        () => {
          this.draft = fresh();
          this.amount = '';
          this.recognize = true;
          this.editing = true;
          this.changed();
        },
        true,
      ),
    );
    area.append(top);
    const filters = el('form', 'finance-toolbar finance-journal-filter');
    const search = field('Найти в журнале', m.search, () => {}, {
      max: 80,
      id: 'finance-search',
    });
    search.querySelector('input')!.setAttribute('aria-describedby', 'finance-search-hint');
    const article = select(
      'Статья журнала',
      m.category,
      [
        { value: '', label: 'Все статьи' },
        ...d.categories.map((c) => ({ value: c.id, label: c.name })),
      ],
      () => {},
      'finance-filter-category',
    );
    const basis = select(
      'Дата отбора',
      m.basis,
      options({ both: 'Оплата или начисление', cash: 'Только движение денег', pnl: 'Только ОПиУ' }),
      () => {},
      'finance-filter-basis',
    );
    const find = button('Найти', () => {
      m.search = search.querySelector('input')!.value;
      m.category = article.querySelector('select')!.value;
      m.basis = basis.querySelector('select')!.value;
      m.page = 0;
      void m.load();
    });
    find.disabled = m.busy;
    filters.append(search, article, basis, find);
    filters.addEventListener('submit', (e) => {
      e.preventDefault();
      find.click();
    });
    const hint = el('p', 'finance-filter-hint', 'Поиск по документу, контрагенту или примечанию.');
    hint.id = 'finance-search-hint';
    const filterGroup = el('div', 'finance-journal-filters');
    filterGroup.append(filters, hint);
    area.append(filterGroup);
    const rows = d.journal.map((r) => {
      const e = r.payload;
      const name = el('div');
      name.append(
        button(
          e.reference,
          () => {
            this.detail = r;
            this.changed();
          },
          'finance-link',
        ),
        el('small', 'muted', e.counterparty || 'Контрагент не указан'),
      );
      const value = el('strong', r.void_reason ? 'muted' : '', money(e.amount_minor));
      return [
        isoDay(e.cash_date ?? e.recognition_date ?? '-'),
        name,
        kinds[e.kind] ?? e.kind,
        d.categories.find((c) => c.id === e.category_id)?.name ?? 'Перевод',
        d.centers[e.center] ?? e.center,
        value,
        el('span', r.void_reason ? 'entry-badge voided' : 'entry-badge', entryStatus(r)),
      ];
    });
    const journalTable = table(
      ['Дата', 'Документ / контрагент', 'Операция', 'Статья', 'Подразделение', 'Сумма', 'Статус'],
      rows,
    );
    journalTable.classList.add('finance-journal-table');
    area.append(journalTable);
    const pages = el('div', 'finance-pagination');
    const back = button('Назад', () => {
        m.page--;
        void m.load();
      }),
      next = button('Далее', () => {
        m.page++;
        void m.load();
      });
    back.disabled = m.page === 0 || m.busy;
    next.disabled = (m.page + 1) * 100 >= d.total || m.busy;
    pages.append(
      el(
        'span',
        'muted',
        `${d.total ? m.page * 100 + 1 : 0}-${Math.min((m.page + 1) * 100, d.total)} из ${d.total}. Итоги отчётов учитывают весь период.`,
      ),
      back,
      next,
      button('CSV этой страницы', () =>
        download('pickchick-operations.csv', [
          [
            'Дата оплаты',
            'Дата ОПиУ',
            'Операция',
            'Статья',
            'Подразделение',
            'Контрагент',
            'Документ',
            // Audit F11 (with the fixes): CSV money in tenge, «Сумма, ₸».
            ui.fixes ? 'Сумма, ₸' : 'Сумма, тиын',
            'Автор',
            'Статус',
            'Примечание',
          ],
          ...d.journal.map((r) => {
            const e = r.payload;
            return [
              e.cash_date ?? '',
              e.recognition_date ?? '',
              kinds[e.kind]!,
              d.categories.find((c) => c.id === e.category_id)?.name ?? 'Перевод',
              d.centers[e.center]!,
              e.counterparty,
              e.reference,
              ui.fixes ? csvTenge(e.amount_minor) : e.amount_minor,
              r.author,
              entryStatus(r),
              e.note,
            ];
          }),
        ]),
      ),
    );
    area.append(pages);
  }
  private editor() {
    const m = this.model,
      d = m.data!,
      e = this.draft;
    const form = el('form', 'panel finance-editor');
    form.append(
      el('h2', '', this.replacingId ? 'Изменить операцию' : 'Новая операция'),
      el(
        'p',
        'muted',
        this.replacingId
          ? 'Исправьте нужные поля. Прежняя версия останется в истории, а отчёты будут учитывать новую.'
          : 'Укажите сумму, статью и назначение. Отчёты обновятся после сохранения.',
      ),
    );
    const grid = el('div', 'finance-form-grid');
    const redraw = () => {
      this.formError = '';
      this.changed();
    };
    grid.append(
      select(
        'Тип операции',
        e.kind,
        options(
          Object.fromEntries(
            Object.entries(kinds).filter(([key]) => key !== 'transfer' || e.kind === 'transfer'),
          ),
        ),
        (v) => {
          e.kind = v;
          const incoming = v.endsWith('income');
          const accrual = v.startsWith('accrual');
          e.category_id = v === 'transfer' ? null : incoming ? 'sales' : 'rent';
          e.to_account_id = null;
          e.cash_date = accrual ? null : (e.cash_date ?? today());
          e.account_id = null;
          this.recognize = v !== 'transfer';
          e.recognition_date = this.recognize
            ? (e.recognition_date ?? e.cash_date ?? today())
            : null;
          redraw();
        },
        'finance-kind',
      ),
    );
    const value = field(
      'Сумма, ₸',
      this.amount,
      (v) => {
        this.amount = v;
      },
      { id: 'finance-amount', required: true, hint: 'Тенге, до двух знаков после запятой' },
    );
    value.querySelector('input')!.inputMode = 'decimal';
    grid.append(value);
    const accrual = e.kind.startsWith('accrual'),
      transfer = e.kind === 'transfer';
    if (!accrual) {
      grid.append(
        field(
          'Дата движения денег',
          e.cash_date ?? '',
          (v) => {
            if (e.recognition_date === e.cash_date) {
              e.recognition_date = v;
              const recognition = form.querySelector<HTMLInputElement>(
                '[data-testid="finance-recognition-date"]',
              );
              if (recognition) recognition.value = v;
            }
            e.cash_date = v;
          },
          {
            type: 'date',
            required: true,
            id: 'finance-cash-date',
          },
        ),
      );
    }
    if (transfer) {
      grid.append(
        select(
          'Со счёта',
          e.account_id ?? '',
          [
            { value: '', label: 'Выберите счёт' },
            ...d.accounts.map((a) => ({ value: a.id, label: a.name })),
          ],
          (v) => (e.account_id = v || null),
          'finance-account',
        ),
      );
    }
    if (transfer)
      grid.append(
        select(
          'На счёт',
          e.to_account_id ?? '',
          [
            { value: '', label: 'Выберите другой счёт' },
            ...d.accounts
              .filter((a) => a.id !== e.account_id)
              .map((a) => ({ value: a.id, label: a.name })),
          ],
          (v) => (e.to_account_id = v || null),
          'finance-to-account',
        ),
      );
    else
      grid.append(
        select(
          'Статья',
          e.category_id ?? '',
          d.categories
            .filter(
              (c) =>
                c.direction === (e.kind.endsWith('income') ? 'in' : 'out') &&
                (accrual ? c.recognition !== 'never' : c.recognition !== 'required'),
            )
            .map((c) => ({ value: c.id, label: c.name })),
          (v) => {
            e.category_id = v;
            const c = d.categories.find((c) => c.id === v)!;
            this.recognize = c.recognition !== 'never';
            e.recognition_date = this.recognize ? (e.recognition_date ?? today()) : null;
            redraw();
          },
          'finance-category',
        ),
      );
    grid.append(
      select(
        'Подразделение',
        e.center,
        options(d.centers),
        (v) => (e.center = v),
        'finance-entry-center',
      ),
    );
    const cat = d.categories.find((c) => c.id === e.category_id);
    grid.append(
      field('Назначение', e.reference, (v) => (e.reference = v), {
        id: 'finance-reference',
        required: true,
        max: 200,
        hint: 'Например: аренда за октябрь',
      }),
    );
    const extra = el('details', 'finance-extra');
    extra.open = this.extraOpen;
    extra.addEventListener('toggle', () => {
      if (extra.isConnected) this.extraOpen = extra.open;
    });
    const summary = el('summary', '', 'Дополнительно: ОПиУ, контрагент, примечание');
    summary.addEventListener('click', (event) => {
      // Persist before a category redraw; native toggle events are asynchronous.
      event.preventDefault();
      this.extraOpen = !extra.open;
      extra.open = this.extraOpen;
    });
    extra.append(summary);
    const extraGrid = el('div', 'finance-form-grid');
    if (!transfer && cat?.recognition !== 'never') {
      if (!accrual)
        extraGrid.append(
          check(
            'Включить в ОПиУ',
            this.recognize,
            (v) => {
              this.recognize = v;
              e.recognition_date = v ? (e.cash_date ?? today()) : null;
              redraw();
            },
            'finance-recognize',
          ),
        );
      if (this.recognize)
        extraGrid.append(
          field(
            'Дата дохода / расхода для ОПиУ',
            e.recognition_date ?? '',
            (v) => (e.recognition_date = v),
            { type: 'date', required: true, id: 'finance-recognition-date' },
          ),
        );
    }
    extraGrid.append(
      field('Контрагент', e.counterparty, (v) => (e.counterparty = v), {
        id: 'finance-counterparty',
        max: 200,
        hint: 'Поставщик, сотрудник или источник поступления',
      }),
      field('Примечание', e.note, (v) => (e.note = v), {
        id: 'finance-note',
        multiline: true,
        max: 1000,
      }),
    );
    extra.append(extraGrid);
    form.append(grid, extra);
    if (this.replacingId) {
      if (e.account_id && !transfer)
        form.append(
          el(
            'p',
            'muted',
            `Сохранится привязка к счёту: ${d.accounts.find((a) => a.id === e.account_id)?.name ?? '-'}.`,
          ),
        );
      form.append(
        field('Причина изменения', this.editReason, (v) => (this.editReason = v), {
          id: 'finance-edit-reason',
          required: true,
          max: 500,
          hint: 'Что было указано неверно. Причина останется в истории.',
        }),
      );
    }
    const effect = transfer
      ? 'Изменятся остатки двух счетов. Общий денежный поток и прибыль не изменятся.'
      : accrual
        ? 'Изменится только ОПиУ. Движения денег не будет.'
        : this.recognize && cat?.recognition !== 'never'
          ? 'Запись попадёт в ДДС и в ОПиУ по соответствующим датам.'
          : 'Запись попадёт только в ДДС. Для признания расхода или дохода внесите отдельное начисление.';
    form.append(el('p', 'finance-effect', effect));
    if (this.formError) {
      const n = el('p', 'notice error', this.formError);
      n.setAttribute('role', 'alert');
      form.append(n);
    }
    const save = this.act(
      this.replacingId ? 'Сохранить изменения' : 'Провести операцию',
      () => {
        if (!form.reportValidity()) return;
        try {
          e.amount_minor = minor(this.amount);
          if (!transfer && !this.replacingId) e.account_id = null;
          if (this.replacingId && this.editReason.trim().length < 3)
            throw Error('Укажите причину изменения, минимум 3 символа.');
          if (transfer && (!e.account_id || !e.to_account_id || e.to_account_id === e.account_id))
            throw Error('Выберите другой счёт для перевода.');
          this.formError = '';
          void m
            .send(
              this.replacingId
                ? { type: 'replace', id: this.replacingId, entry: { ...e } }
                : { type: 'entry', entry: { ...e } },
              this.replacingId ? this.editReason : 'Ввод бухгалтерской операции',
            )
            .then((ok) => {
              if (ok) {
                this.clear();
                this.changed();
              }
            });
        } catch (error) {
          this.formError = (error as Error).message;
          this.changed();
        }
      },
      true,
    );
    const cancel = button('Отменить ввод', () => {
      if (window.confirm('Отменить несохранённый ввод?')) {
        this.clear();
        this.changed();
      }
    });
    cancel.disabled = m.busy || !!m.pending;
    const actions = el('div', 'finance-actions');
    actions.append(save, cancel);
    form.append(actions);
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      save.click();
    });
    form
      .querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
        'input,select,textarea',
      )
      .forEach((i) => (i.disabled = m.busy || !!m.pending));
    return form;
  }
  private entryFields(e: FinanceEntry): [keyof FinanceEntry, string, string][] {
    const d = this.model.data!;
    return [
      ['reference', 'Назначение', e.reference],
      ['kind', 'Тип', kinds[e.kind] ?? e.kind],
      ['amount_minor', 'Сумма', money(e.amount_minor)],
      ['cash_date', 'Дата движения денег', isoDay(e.cash_date ?? '-')],
      ['recognition_date', 'Дата ОПиУ', isoDay(e.recognition_date ?? '-')],
      ['account_id', 'Счёт', d.accounts.find((a) => a.id === e.account_id)?.name ?? '-'],
      ['to_account_id', 'На счёт', d.accounts.find((a) => a.id === e.to_account_id)?.name ?? '-'],
      ['category_id', 'Статья', d.categories.find((c) => c.id === e.category_id)?.name ?? '-'],
      ['center', 'Подразделение', d.centers[e.center] ?? e.center],
      ['counterparty', 'Контрагент', e.counterparty || '-'],
      ['note', 'Примечание', e.note || '-'],
    ];
  }
  private history(events: FinanceHistoryEvent[]) {
    const section = el('section', 'finance-history');
    section.append(
      el('h3', '', 'История операции'),
      el('p', 'muted', 'Все версии, включая удалённые. Время Алматы.'),
    );
    const list = el('ol', 'finance-history-list');
    for (const event of events) {
      const item = el('li');
      const title =
        event.action === 'finance.entry'
          ? 'Операция создана'
          : event.action === 'finance.replace'
            ? 'Операция изменена'
            : 'Операция удалена';
      const head = el('div', 'finance-history-heading');
      const time = el('time', 'muted', timestamp(event.created_at));
      time.dateTime = event.created_at;
      head.append(el('h4', '', title), time);
      const author = el('p', 'finance-history-author', event.author);
      author.title = `ID сотрудника: ${event.actor_id}`;
      item.append(head, author, el('p', '', `Причина: ${event.reason}`));
      if (event.before && event.after) {
        const before = this.entryFields(event.before);
        const changes = this.entryFields(event.after).filter(
          ([key]) => event.before![key] !== event.after![key],
        );
        if (changes.length)
          item.append(
            table(
              ['Поле', 'Было', 'Стало'],
              changes.map(([key, label, value]) => [
                label,
                before.find(([k]) => k === key)![2],
                value,
              ]),
            ),
          );
        else item.append(el('p', 'muted', 'Значения полей не изменились.'));
      } else {
        const entry = event.after ?? event.before;
        if (entry) {
          item.append(
            el('p', 'finance-history-amount', `${entry.reference} · ${money(entry.amount_minor)}`),
          );
          const values = el('details');
          values.append(
            el('summary', '', 'Данные этой версии'),
            table(
              ['Поле', 'Значение'],
              this.entryFields(entry).map(([, label, value]) => [label, value]),
            ),
          );
          item.append(values);
        }
      }
      list.append(item);
    }
    section.append(list);
    return section;
  }
  private details(r: JournalRow) {
    const m = this.model,
      e = r.payload;
    const p = el('section', 'panel finance-editor finance-detail');
    const head = el('div', 'finance-heading');
    head.append(el('h2', '', e.reference), el('span', 'finance-entry-status', entryStatus(r)));
    p.append(
      head,
      el('p', 'muted', `Автор версии: ${r.author}. Внесено: ${timestamp(r.created_at)}`),
    );
    const actions = el('div', 'finance-actions');
    if (!r.void_reason) {
      if (m.data?.capabilities?.replace)
        actions.append(
          this.act(
            'Изменить',
            () => {
              this.replacingId = e.id;
              this.editReason = '';
              this.draft = { ...e, id: crypto.randomUUID() };
              const n = BigInt(e.amount_minor);
              this.amount = `${n / 100n}.${String(n % 100n).padStart(2, '0')}`;
              this.recognize = !!e.recognition_date;
              this.extraOpen = true;
              this.editing = true;
              this.formError = '';
              this.changed();
            },
            true,
          ),
        );
      const remove = this.act('Удалить', () => {
        this.deleteOpen = true;
        this.voidReason = '';
        this.changed();
      });
      remove.classList.add('finance-danger');
      remove.setAttribute('aria-expanded', String(this.deleteOpen));
      remove.setAttribute('aria-controls', 'finance-delete-confirm');
      actions.append(remove);
    }
    const back = button('К журналу', () => {
      this.detail = null;
      this.deleteOpen = false;
      this.voidReason = '';
      this.changed();
    });
    back.disabled = m.busy || !!m.pending;
    actions.append(back);
    p.append(actions);
    if (!r.void_reason && this.deleteOpen) {
      const confirmation = el('form', 'finance-delete-confirm');
      confirmation.id = 'finance-delete-confirm';
      confirmation.setAttribute('aria-label', 'Подтверждение удаления');
      confirmation.append(
        el('h3', '', 'Удалить эту операцию?'),
        el(
          'p',
          '',
          `«${e.reference}», ${money(e.amount_minor)}. Сумма будет исключена из отчётов. Запись, автор и причина удаления останутся в истории.`,
        ),
        field('Причина удаления', this.voidReason, (v) => (this.voidReason = v), {
          id: 'finance-delete-reason',
          required: true,
          max: 500,
        }),
      );
      const confirm = this.act('Подтвердить удаление', () => {
        if (!confirmation.reportValidity()) return;
        if (this.voidReason.trim().length < 3) {
          m.error = 'Укажите причину удаления, минимум 3 символа.';
          this.changed();
          return;
        }
        void m.send({ type: 'void', id: e.id }, this.voidReason).then((ok) => {
          if (ok) {
            this.deleteOpen = false;
            this.voidReason = '';
            this.changed();
          }
        });
      });
      confirm.classList.add('finance-danger');
      const cancel = button('Не удалять', () => {
        this.deleteOpen = false;
        this.voidReason = '';
        this.changed();
      });
      cancel.disabled = m.busy || !!m.pending;
      const controls = el('div', 'finance-actions');
      controls.append(confirm, cancel);
      confirmation.append(controls);
      confirmation.addEventListener('submit', (ev) => {
        ev.preventDefault();
        confirm.click();
      });
      p.append(confirmation);
    }
    if (r.void_reason)
      p.append(
        el(
          'p',
          'notice',
          r.replaced_by
            ? 'Это прежняя версия. Отчёты учитывают исправленную операцию, вся цепочка изменений приведена ниже.'
            : `Удалена: ${r.void_reason}. Удалил(а): ${r.void_author}. Сумма исключена из отчётов.`,
        ),
      );
    if (r.replaced_by && r.history?.length) {
      const versions = r.history.filter((v) => v.after);
      const last = versions[versions.length - 1]!;
      const deletion = r.history.find(
        (v) => v.action === 'finance.void' && v.before?.id === last.after!.id,
      );
      p.append(
        button('Открыть последнюю версию', () => {
          this.detail = {
            id: last.after!.id,
            payload: last.after!,
            created_at: last.created_at,
            author: last.author,
            void_reason: deletion?.reason ?? null,
            void_author: deletion?.author ?? null,
            voided_at: deletion?.created_at ?? null,
            replaced_by: null,
            history: r.history!,
          };
          this.deleteOpen = false;
          this.voidReason = '';
          this.changed();
        }),
      );
    }
    const values = el('dl', 'finance-detail-values');
    for (const [key, label, value] of this.entryFields(e)) {
      if (key === 'reference' || ((key === 'account_id' || key === 'to_account_id') && !e[key]))
        continue;
      const pair = el('div');
      pair.append(el('dt', 'muted', label), el('dd', '', value));
      values.append(pair);
    }
    p.append(values);
    if (r.history?.length) p.append(this.history(r.history));
    else
      p.append(el('p', 'muted', 'Подробная история появится после обновления данных с сервера.'));
    p.append(
      this.act('Повторить как новую', () => {
        this.replacingId = '';
        this.editReason = '';
        this.formError = '';
        this.draft = {
          ...e,
          account_id: e.kind === 'transfer' ? e.account_id : null,
          id: crypto.randomUUID(),
          cash_date: e.cash_date ? today() : null,
          recognition_date: e.recognition_date ? today() : null,
        };
        const n = BigInt(e.amount_minor);
        this.amount = `${n / 100n}.${String(n % 100n).padStart(2, '0')}`;
        this.recognize = !!e.recognition_date;
        this.detail = null;
        this.editing = true;
        this.changed();
      }),
    );
    return p;
  }
  private openCategory(category: string, basis: Basis) {
    const m = this.model;
    m.category = category;
    m.basis = basis;
    m.search = '';
    m.page = 0;
    this.tab = 'journal';
    void m.load();
  }
  private newEntry() {
    this.draft = fresh();
    this.amount = '';
    this.recognize = true;
    this.extraOpen = false;
    this.editing = true;
    this.changed();
  }
  private overview(area: HTMLElement) {
    const m = this.model,
      d = m.data!;
    const head = el('div', 'finance-heading');
    head.append(
      el('h2', '', 'Финансы за период'),
      this.act('Добавить операцию', () => this.newEntry(), true),
    );
    area.append(head);
    const reports = el('div', 'finance-overview');
    for (const basis of ['cash', 'pnl'] as const) {
      const r = reportData(d, basis);
      const block = el('section', 'finance-overview-block');
      block.append(el('h3', '', basis === 'cash' ? 'Движение денег' : 'Прибыль и убытки'));
      const list = el('dl', 'finance-key-values');
      const values: [string, bigint][] = [
        [basis === 'cash' ? 'Поступления' : 'Выручка', r.incoming],
        [basis === 'cash' ? 'Выплаты' : 'Расходы', r.outgoing],
        [basis === 'cash' ? 'Чистый денежный поток' : 'Результат по внесённым данным', r.net],
      ];
      for (const [name, value] of values) {
        const pair = el('div');
        pair.append(
          el('dt', '', name),
          el('dd', value < 0n ? 'finance-negative' : '', money(String(value))),
        );
        list.append(pair);
      }
      block.append(
        list,
        button(
          basis === 'cash' ? 'Открыть ДДС' : 'Открыть ОПиУ',
          () => {
            this.tab = basis;
            this.changed();
          },
          'finance-link',
        ),
      );
      reports.append(block);
    }
    area.append(reports);
    if (!d.summaries.length)
      area.append(
        el(
          'p',
          'notice',
          'За период ещё нет внесённых операций. Начните с доходов и расходов дня.',
        ),
      );
    const charts = el('div', 'finance-charts');
    charts.append(
      trendChart(d, 'cash', m.start, m.end),
      expenseChart(d, 'pnl', (id) => this.openCategory(id, 'pnl')),
    );
    area.append(charts);
  }
  private report(area: HTMLElement, kind: string) {
    const m = this.model,
      d = m.data!,
      basis: Basis = kind === 'pnl' ? 'pnl' : 'cash',
      pnl = basis === 'pnl';
    const r = reportData(d, basis);
    const heading = el('div', 'finance-heading');
    heading.append(el('h2', '', pnl ? 'Отчёт о прибылях и убытках' : 'Движение денежных средств'));
    area.append(
      heading,
      el(
        'p',
        'muted',
        pnl
          ? 'Доходы и расходы по дате признания. Доля каждой строки - от выручки.'
          : 'Поступления и выплаты по дате движения денег. Переводы между своими счетами исключены.',
      ),
    );
    const total = el('section', 'finance-totals');
    total.append(
      table(
        ['Показатель', 'Сумма'],
        [
          [pnl ? 'Выручка' : 'Поступления', money(String(r.incoming))],
          [pnl ? 'Расходы' : 'Выплаты', money(String(r.outgoing))],
          [pnl ? 'Результат по внесённым данным' : 'Чистый денежный поток', money(String(r.net))],
        ],
      ),
    );
    area.append(total);
    const charts = el('div', 'finance-charts');
    charts.append(
      trendChart(d, basis, m.start, m.end),
      expenseChart(d, basis, (id) => this.openCategory(id, basis)),
    );
    area.append(charts);
    const groupNames = pnl
      ? d.groups
      : {
          operating: 'Операционная деятельность',
          investing: 'Инвестиционная деятельность',
          financing: 'Финансовая деятельность',
        };
    const rows: (string | HTMLElement)[][] = [];
    const exported: string[][] = [];
    let running = 0n;
    const addTotal = (label: string, value: bigint) => {
      rows.push([
        el('strong', '', label),
        el('strong', 'finance-number', money(String(value))),
        ...(pnl ? [el('strong', '', percent(value, r.incoming))] : []),
      ]);
      exported.push([label, '', String(value), ...(pnl ? [percent(value, r.incoming)] : [])]);
    };
    for (const [key, label] of Object.entries(groupNames)) {
      if (key === 'none') continue;
      const lines = r.lines.filter((c) => (pnl ? c.group : c.cashflow) === key);
      const value = r.groups[key] ?? 0n;
      running += value;
      const details = el('details', 'finance-report-group');
      details.append(el('summary', '', label));
      const children: (string | HTMLElement)[][] = [];
      for (const c of lines) {
        const article = el('details');
        article.append(el('summary', '', c.name));
        for (const match of c.matches) {
          const v = pnl ? match.pnl_minor : match.cash_minor;
          if (v !== '0')
            article.append(el('p', 'muted', `${d.centers[match.center]}: ${money(v)}`));
        }
        article.append(
          button('Показать операции', () => this.openCategory(c.id, basis), 'finance-link'),
        );
        children.push([
          article,
          money(String(c.signed)),
          ...(pnl ? [percent(c.signed, r.incoming)] : []),
        ]);
        exported.push([
          label,
          c.name,
          String(c.signed),
          ...(pnl ? [percent(c.signed, r.incoming)] : []),
        ]);
      }
      details.append(table(['Статья', 'Сумма', ...(pnl ? ['% выручки'] : [])], children));
      rows.push([details, money(String(value)), ...(pnl ? [percent(value, r.incoming)] : [])]);
      if (pnl && key === 'cogs') addTotal('Валовая прибыль после комиссий', running);
      if (pnl && key === 'loss') addTotal('Прибыль после потерь', running);
      if (pnl && key === 'other') {
        addTotal(
          'Итого операционные расходы',
          Object.entries(r.groups)
            .filter(
              ([group]) =>
                !['revenue', 'commission', 'cogs', 'loss', 'nonoperating'].includes(group),
            )
            .reduce((n, [, value]) => n + value, 0n),
        );
        addTotal('Операционная прибыль / убыток', running);
      }
    }
    addTotal(pnl ? 'Результат по внесённым данным' : 'Чистый денежный поток', r.net);
    const sheet = el('section', 'finance-sheet');
    sheet.append(
      el('h3', '', 'Сводный отчёт'),
      el('p', 'muted', 'Раскройте группу, чтобы увидеть статьи и операции.'),
      table(['Статья', 'Сумма', ...(pnl ? ['% выручки'] : [])], rows),
    );
    area.insertBefore(sheet, charts);
    const actions = el('div', 'finance-actions');
    const onCsv = () =>
      download(`pickchick-${basis}-${m.start}-${m.end}.csv`, [
        ['Отчёт', pnl ? 'ОПиУ' : 'ДДС'],
        ['Период', m.start, m.end],
        ['Подразделение', m.center === 'all' ? 'Все' : d.centers[m.center]!],
        ['Группа', 'Статья', 'Сумма, тиын', ...(pnl ? ['% выручки'] : [])],
        ...exported,
      ]);
    const onPrint = () =>
      printFinanceReport(financeReportPrintModel(d, basis, m.start, m.end, m.center));
    actions.append(
      button('Скачать отчёт CSV', onCsv),
      button('Печать', onPrint, 'button subtle', 'finance-report-print'),
    );
    heading.append(actions);
    if (!r.incoming && !r.outgoing)
      area.append(
        el(
          'p',
          'notice',
          'Нет внесённых данных за период. Нулевые итоги не подтверждают отсутствие продаж или расходов ресторана.',
        ),
      );
    if (pnl)
      area.append(
        el(
          'p',
          'finance-source',
          'Закупки не равны себестоимости продаж. Себестоимость и полноту начислений бухгалтер проверяет перед закрытием месяца.',
        ),
      );
  }
  private accounts(area: HTMLElement) {
    const m = this.model,
      d = m.data!;
    const settings = el('details', 'finance-account-settings');
    settings.append(el('summary', '', 'Учёт по счетам (необязательно)'));
    area.append(settings);
    settings.append(
      el('h2', '', 'Денежные счета'),
      el(
        'p',
        'muted',
        'Только операции с указанным счётом, по всем подразделениям точки. Эти остатки не показывают все деньги ресторана. Начальный остаток не считается доходом.',
      ),
    );
    settings.append(
      table(
        [
          'Счёт',
          'Дата начала',
          'На начало периода',
          'Начальные остатки новых счетов',
          'Приход',
          'Расход',
          'На конец периода',
        ],
        d.accounts.map((a) => [
          a.name,
          a.opening_date,
          money(a.before_minor),
          money(a.introduced_minor),
          money(a.in_minor),
          money(a.out_minor),
          money(a.after_minor),
        ]),
      ),
    );
    const add = el('details', 'panel finance-editor');
    add.open = this.accountOpen;
    add.addEventListener('toggle', () => {
      this.accountOpen = add.open;
    });
    add.append(el('summary', '', 'Добавить денежный счёт'));
    const draft = this.accountDraft;
    const form = el('form', 'finance-form-grid');
    form.append(
      field('Название счёта', draft.name, (v) => (draft.name = v), { required: true, max: 100 }),
      select(
        'Вид счёта',
        draft.kind,
        options({
          cash: 'Наличные',
          bank: 'Банковский счёт',
          wallet: 'Расчёты с платёжным сервисом',
        }),
        (v) => (draft.kind = v),
      ),
      field('Начало учёта', draft.opening_date, (v) => (draft.opening_date = v), {
        type: 'date',
        required: true,
      }),
      field('Начальный остаток, ₸', draft.opening, (v) => (draft.opening = v), {
        required: true,
        hint: 'Подтвердите по кассе или выписке. Ноль допустим.',
      }),
    );
    const save = this.act(
      'Добавить счёт',
      () => {
        if (!form.reportValidity()) return;
        try {
          const normalized = draft.opening.trim();
          const sign = normalized.startsWith('-') ? '-' : '';
          const raw = normalized.replace(/^-/, '');
          const opening_minor = /^0([.,]00?)?$/.test(raw) ? '0' : sign + minor(raw);
          void m
            .send(
              {
                type: 'account',
                id: crypto.randomUUID(),
                name: draft.name,
                kind: draft.kind,
                opening_date: draft.opening_date,
                opening_minor,
              },
              'Открытие управленческого денежного счёта',
            )
            .then((ok) => {
              if (ok) {
                this.accountDraft = { name: '', kind: 'cash', opening_date: today(), opening: '0' };
                this.accountOpen = false;
                this.changed();
              }
            });
        } catch (e) {
          m.error = (e as Error).message;
          this.changed();
        }
      },
      true,
    );
    form.append(save);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      save.click();
    });
    add.append(form);
    settings.append(
      add,
      this.act('Перевод между счетами', () => {
        this.draft = { ...fresh(), kind: 'transfer', category_id: null, recognition_date: null };
        this.amount = '';
        this.recognize = false;
        this.editing = true;
        this.changed();
      }),
    );
    if (d.unassigned?.entries)
      settings.append(
        el(
          'p',
          'notice',
          `${d.unassigned.entries} операций без счёта входят в ДДС, но не в остатки счетов. Поступления: ${money(d.unassigned.in_minor)}. Выплаты: ${money(d.unassigned.out_minor)}.`,
        ),
      );
    const period = el('section', 'panel finance-editor');
    if (!this.periodDraft.month) this.periodDraft.month = m.start.slice(0, 7) + '-01';
    const month = this.periodDraft.month;
    const state = d.periods.find((p) => p.month === month);
    const lastClosed = d.periods
      .filter((p) => p.closed)
      .map((p) => p.month)
      .sort()
      .at(-1);
    const inheritedLock = !!lastClosed && month < lastClosed;
    const status = (value: string, closed: boolean) =>
      closed
        ? 'закрыт'
        : lastClosed && value < lastClosed
          ? `заблокирован закрытием ${isoMonth(lastClosed.slice(0, 7))}`
          : 'открыт';
    period.append(
      el('h2', '', 'Закрытие месяца'),
      el(
        'p',
        'muted',
        'Закрытие защищает выбранный месяц и все более ранние: нельзя добавлять, исправлять и отменять операции или открывать счета задним числом. Проверяются дата движения денег и дата признания дохода или расхода.',
      ),
      field(
        'Месяц',
        month.slice(0, 7),
        (v) => {
          this.periodDraft.month = v + '-01';
          this.changed();
        },
        { type: 'month', required: true, id: 'finance-period-month' },
      ),
      field(
        'Причина закрытия / открытия',
        this.periodDraft.reason,
        (v) => (this.periodDraft.reason = v),
        {
          required: true,
          max: 500,
        },
      ),
    );
    if (lastClosed)
      period.append(
        el(
          'p',
          'notice',
          `Для исправлений открывайте периоды в обратном порядке, начиная с последнего закрытого месяца: ${lastClosed.slice(0, 7)}. Более ранние месяцы заблокированы, даже если отдельно не закрывались. Открытие требует причины и сохраняется в аудите.`,
        ),
      );
    const change = (closed: boolean) => {
      if (!/^\d{4}-\d{2}-01$/.test(month) || this.periodDraft.reason.trim().length < 3) {
        m.error = 'Выберите месяц и укажите причину, минимум 3 символа.';
        this.changed();
        return;
      }
      const current = d.periods.find((p) => p.month === month);
      void m.send(
        { type: 'period', month, closed, expected_revision: current?.revision ?? 0 },
        this.periodDraft.reason,
      );
    };
    const reopen = this.act('Открыть для исправлений', () => change(false));
    reopen.disabled ||= inheritedLock || !state?.closed;
    period.append(
      el(
        'p',
        '',
        `Статус ${isoMonth(month.slice(0, 7))}: ${status(month, state?.closed ?? false)}`,
      ),
      this.act('Закрыть месяц', () => change(true)),
      reopen,
      table(
        ['Месяц', 'Статус', 'Версия'],
        d.periods.map((p) => [
          isoMonth(p.month.slice(0, 7)),
          status(p.month, p.closed).replace(/^./, (letter) => letter.toUpperCase()),
          String(p.revision),
        ]),
      ),
    );
    area.append(period);
  }
}
