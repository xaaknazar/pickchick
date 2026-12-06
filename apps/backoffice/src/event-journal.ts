/**
 * «Администрирование» -> «Журнал событий» (cloud 101, docs/operations/backoffice-admin.md «Срез 2»):
 * the filters (period of Almaty days, all points, type, where, employee, receipt, a part of the
 * reason), the list newest first, and a CSV of what is shown. Read only; shown only with capabilities.event_journal.
 */
import { element as el, button, check, field, select } from './dom.js';
import { labelledCards } from './ui-fixes.js';
import {
  JOURNAL_MAX_DAYS,
  JOURNAL_TEXT_MAX,
  branchText,
  csvName,
  csvText,
  dayText,
  defaultFilters,
  detailText,
  filtersProblem,
  journalCsv,
  journalError,
  journalQuery,
  journalTime,
  missingSources,
  moneyText,
  personText,
  sourceText,
  terminalText,
  type JournalFilters,
  type JournalView,
} from './event-journal-model.js';

export type EventJournalCallbacks = {
  /** GET .../admin/journal?<query>, parsed; throws ApiError. */
  load: (query: string) => Promise<JournalView>;
  scope: () => string;
  changed: () => void;
  /** The person may read several points (scope=all is worth offering). */
  manyBranches: () => boolean;
};

const text = (value: string, cls = '') => el('span', cls, value);

export class EventJournalView {
  private filters: JournalFilters = defaultFilters();
  private view: JournalView | null = null;
  private error = '';
  private loading = false;
  private loadedFor = '';
  /** The people seen on this point since it was opened (the employee filter). */
  private names = new Map<string, string>();
  constructor(private readonly cb: EventJournalCallbacks) {}

  async reload() {
    const problem = filtersProblem(this.filters);
    if (problem) {
      this.error = problem;
      this.cb.changed();
      return;
    }
    const scope = this.cb.scope();
    this.loading = true;
    this.cb.changed();
    try {
      const view = await this.cb.load(journalQuery(this.filters));
      if (this.cb.scope() !== scope) return;
      this.view = view;
      for (const p of view.people) this.names.set(p.key, p.name);
      this.error = '';
    } catch (e) {
      if (this.cb.scope() !== scope) return;
      this.error = journalError(e);
    } finally {
      this.loading = false;
      this.cb.changed();
    }
  }

  render(host: HTMLElement) {
    const scope = this.cb.scope();
    if (this.loadedFor !== scope) {
      this.loadedFor = scope;
      this.filters = defaultFilters();
      this.names = new Map();
      this.view = null;
      this.error = '';
      void this.reload();
    }
    const page = el('div', 'ej');
    page.dataset.testid = 'event-journal';
    host.append(page);
    page.append(this.filterBar());
    if (this.error) {
      const n = el('p', 'notice error', this.error);
      n.setAttribute('role', 'alert');
      page.append(n);
    }
    const v = this.view;
    if (!v) {
      if (!this.error) page.append(el('p', 'op-note', 'Загружаем журнал событий...'));
      return;
    }
    const missing = missingSources(v);
    if (missing.length)
      page.append(
        el(
          'p',
          'notice',
          `Сервер пока не отдаёт часть событий: ${missing.join('; ')}. Их в журнале нет.`,
        ),
      );
    if (v.truncated)
      page.append(
        el(
          'p',
          'notice',
          'Событий за период слишком много: показаны самые новые. Сократите период или уточните фильтр.',
        ),
      );
    const period = v.from === v.to ? dayText(v.from) : `${dayText(v.from)} - ${dayText(v.to)}`;
    const summary = el(
      'p',
      'op-note ej-summary',
      `${period}, время Алматы. Событий: ${v.events.length}.${v.scope === 'all' ? ' Все точки.' : ''}${v.text ? ` Причина содержит «${v.text}».` : ''}`,
    );
    summary.dataset.testid = 'ej-summary';
    page.append(summary);
    page.append(this.table(v));
  }

  private filterBar() {
    const f = this.filters;
    const v = this.view;
    const form = el('form', 'ej-filters');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.reload();
    });
    const from = field('С', f.from, (x) => (f.from = x), { id: 'ej-from', type: 'date' });
    const to = field('По', f.to, (x) => (f.to = x), { id: 'ej-to', type: 'date' });
    const types = [
      { value: '', label: 'Все события' },
      ...(v?.types ?? []).map((t) => ({ value: t.code, label: t.title })),
    ];
    if (f.type && !types.some((t) => t.value === f.type)) f.type = '';
    // Everyone seen on this point so far: a search by the reason reads fewer rows, the list stays.
    const people = [
      { value: '', label: 'Все сотрудники' },
      ...[...this.names]
        .map(([value, label]) => ({ value, label }))
        .sort((a, b) => a.label.localeCompare(b.label, 'ru') || a.value.localeCompare(b.value)),
    ];
    if (f.person && !people.some((p) => p.value === f.person)) f.person = '';
    form.append(
      from,
      to,
      select('Тип', f.type, types, (x) => (f.type = x), 'ej-type'),
      select(
        'Где',
        f.source,
        [
          { value: '', label: 'Касса и кабинет' },
          { value: 'pos', label: 'Касса' },
          { value: 'office', label: 'Кабинет' },
        ],
        (x) => (f.source = x === 'pos' || x === 'office' ? x : ''),
        'ej-source',
      ),
      select('Сотрудник', f.person, people, (x) => (f.person = x), 'ej-person'),
      field('Номер чека', f.receipt, (x) => (f.receipt = x), {
        id: 'ej-receipt',
        max: 9,
      }),
      field('Причина содержит', f.text, (x) => (f.text = x), {
        id: 'ej-text',
        max: JOURNAL_TEXT_MAX,
      }),
    );
    if (this.cb.manyBranches())
      form.append(check('Все мои точки', f.all, (x) => (f.all = x), 'ej-all'));
    const actions = el('div', 'ej-actions');
    const show = button(
      this.loading ? 'Загружаем...' : 'Показать',
      () => void this.reload(),
      'button primary',
      'ej-show',
    );
    show.type = 'submit';
    show.disabled = this.loading;
    const csv = button(
      'Скачать CSV',
      () => {
        const view = this.view;
        if (!view) return;
        const url = URL.createObjectURL(
          new Blob([csvText(journalCsv(view))], { type: 'text/csv;charset=utf-8' }),
        );
        const a = el('a');
        a.href = url;
        a.download = csvName(view);
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      },
      'button subtle',
      'ej-csv',
    );
    csv.disabled = !v || !v.events.length;
    actions.append(show, csv);
    form.append(actions);
    const hint = el(
      'p',
      'op-note ej-hint',
      `Период - не больше ${JOURNAL_MAX_DAYS} дня. Касса: вход по ПИН, смены, внесения и изъятия, отмены, возвраты, скидки, стоп-лист, явки. Кабинет: изменения с причиной, доступы, меню, устройства. Поиск по причине - часть текста, большие и маленькие буквы не различаются.`,
    );
    const wrap = el('div', 'ej-filter-wrap');
    wrap.append(form, hint);
    return wrap;
  }

  private table(v: JournalView) {
    const many = v.scope === 'all';
    const head = [
      'Время',
      ...(many ? ['Точка'] : []),
      'Где',
      'Событие',
      'Сотрудник',
      'Касса',
      'Подробности',
      'Сумма',
      'Причина',
    ];
    const wrap = el('div', 'inventory-table');
    wrap.dataset.testid = 'ej-table';
    const t = el('table', 'op-table ej-table'),
      h = el('thead'),
      tr = el('tr');
    for (const name of head) {
      const th = el('th', '', name);
      th.scope = 'col';
      tr.append(th);
    }
    h.append(tr);
    const body = el('tbody');
    for (const e of v.events) {
      const row = el('tr');
      row.dataset.testid = 'ej-row';
      const cells = [
        text(journalTime(e.at), 'ej-time'),
        ...(many ? [text(branchText(v, e.branch_id))] : []),
        text(sourceText(v, e), `ej-source ej-source-${e.source}`),
        text(e.text, 'ej-text'),
        text(personText(e)),
        text(terminalText(v, e)),
        text(detailText(e)),
        text(moneyText(e.amount_minor), 'ej-amount'),
        text(e.reason ?? ''),
      ];
      for (const cell of cells) {
        const td = el('td');
        td.append(cell);
        row.append(td);
      }
      body.append(row);
    }
    t.append(h, body);
    wrap.append(t);
    if (!v.events.length)
      wrap.append(el('p', 'op-note', 'За этот период событий нет. Измените даты или фильтры.'));
    return labelledCards(wrap, head);
  }
}
