/**
 * «Администрирование» -> «Настройки точки» (cloud 102, docs/operations/backoffice-admin.md
 * «Срез 3»): the legal entity and the BIN read only; the address in Kazakh and Russian, the phone,
 * the opening hours per weekday, the start of the business day and the receipt texts with a
 * preview of the receipt. «Сохранить» sends branch_settings_save with a reason: a new version on
 * top of the one the owner edited. Shown only with capabilities.branch_settings.
 */
import { element as el, button, check, field, select } from './dom.js';
import { labelledCards } from './ui-fixes.js';
import {
  RECEIPT_LINE_MAX,
  RECEIPT_LINES_MAX,
  WEEKDAYS,
  deliveryText,
  formChanged,
  formOf,
  isProblem,
  reasonProblem,
  receiptPreview,
  saveCommand,
  savedText,
  settingsErrorText,
  settingsOfForm,
  startOptions,
  type FormProblem,
  type SettingsForm,
  type SettingsView,
} from './branch-settings-model.js';

export type BranchSettingsCallbacks = {
  /** GET .../admin/settings, parsed; throws ApiError. */
  load: () => Promise<SettingsView>;
  /** One back-office command with its reason: null when it was saved, else the error. */
  execute: (command: Record<string, unknown>, reason: string) => Promise<unknown>;
  scope: () => string;
  changed: () => void;
};

const text = (value: string, cls = '') => el('span', cls, value);

export class BranchSettingsView {
  private view: SettingsView | null = null;
  private form: SettingsForm | null = null;
  private error = '';
  private problem: FormProblem | null = null;
  private saved = '';
  private loading = false;
  private saving = false;
  private loadedFor = '';
  private preview: HTMLElement | null = null;
  private save: HTMLButtonElement | null = null;
  constructor(private readonly cb: BranchSettingsCallbacks) {}

  get busy() {
    return this.saving;
  }

  async reload() {
    const scope = this.cb.scope();
    this.loading = true;
    this.cb.changed();
    try {
      const view = await this.cb.load();
      if (this.cb.scope() !== scope) return;
      this.view = view;
      this.form = formOf(view.settings);
      this.error = '';
      this.problem = null;
    } catch (e) {
      if (this.cb.scope() !== scope) return;
      this.error = settingsErrorText(e);
    } finally {
      this.loading = false;
      this.cb.changed();
    }
  }

  render(host: HTMLElement) {
    const scope = this.cb.scope();
    if (this.loadedFor !== scope) {
      this.loadedFor = scope;
      this.view = null;
      this.form = null;
      this.error = '';
      this.problem = null;
      this.saved = '';
      void this.reload();
    }
    const page = el('div', 'bs');
    page.dataset.testid = 'branch-settings';
    host.append(page);
    if (this.error) {
      const n = el('p', 'notice error', this.error);
      n.setAttribute('role', 'alert');
      n.dataset.testid = 'bs-error';
      page.append(n);
      const again = button(
        this.loading ? 'Загружаем...' : 'Загрузить заново',
        () => void this.reload(),
        'button subtle',
        'bs-reload',
      );
      again.disabled = this.loading || this.saving;
      page.append(again);
    }
    const v = this.view,
      f = this.form;
    if (!v || !f) {
      if (!this.error) page.append(el('p', 'op-note', 'Загружаем настройки точки...'));
      return;
    }
    const readOnly = !v.can_edit;
    if (readOnly)
      page.append(
        el(
          'p',
          'notice',
          'Настройки открыты только для просмотра: менять их может владелец, когда сервер разрешает запись.',
        ),
      );
    if (this.saved) {
      const n = el('p', 'notice success', this.saved);
      n.setAttribute('role', 'status');
      n.dataset.testid = 'bs-saved';
      page.append(n);
    }
    page.append(this.pointCard(v, f, readOnly), this.hoursCard(f, readOnly));
    page.append(this.receiptCard(v, f, readOnly));
    if (!readOnly) page.append(this.saveCard(v, f));
    page.append(this.historyCard(v));
    this.refresh();
  }

  private card(title: string, testId: string) {
    const c = el('section', 'bs-card');
    c.dataset.testid = testId;
    c.append(el('h3', 'bs-title', title));
    return c;
  }

  private problemFor(c: HTMLElement, ...names: string[]) {
    const p = this.problem;
    if (!p || !names.includes(p.field)) return;
    const n = el('p', 'notice error', p.text);
    n.setAttribute('role', 'alert');
    n.dataset.testid = 'bs-problem';
    c.append(n);
  }

  /** Text inputs keep the form; the page only redraws the preview and the button. */
  private input(
    label: string,
    value: string,
    onValue: (x: string) => void,
    options: Parameters<typeof field>[3],
  ) {
    const wrap = field(
      label,
      value,
      (x) => {
        onValue(x);
        this.refresh();
      },
      options,
    );
    return wrap;
  }

  private pointCard(v: SettingsView, f: SettingsForm, readOnly: boolean) {
    const c = this.card('Точка', 'bs-point');
    const facts = el('dl', 'bs-facts');
    const fact = (name: string, value: string, id: string) => {
      const d = el('dd', '', value);
      d.dataset.testid = id;
      facts.append(el('dt', '', name), d);
    };
    fact('Точка', `${v.branch.name} (${v.branch.code})`, 'bs-branch');
    fact('Юридическое лицо', v.legal_entity?.name ?? 'Нет доступа', 'bs-legal');
    fact('БИН', v.legal_entity?.bin ?? 'Нет доступа', 'bs-bin');
    c.append(
      facts,
      el(
        'p',
        'op-note',
        'Юридическое лицо, БИН, код и название точки меняет оператор. Здесь они только для чтения.',
      ),
    );
    const grid = el('div', 'bs-grid');
    grid.append(
      this.input('Адрес на казахском', f.address_kk, (x) => (f.address_kk = x), {
        id: 'bs-address-kk',
        max: 200,
        readonly: readOnly,
      }),
      this.input('Адрес на русском', f.address_ru, (x) => (f.address_ru = x), {
        id: 'bs-address-ru',
        max: 200,
        readonly: readOnly,
      }),
      this.input('Телефон точки', f.phone, (x) => (f.phone = x), {
        id: 'bs-phone',
        type: 'tel',
        max: 20,
        readonly: readOnly,
        hint: 'Например +7 727 000 00 00. Можно оставить пустым.',
      }),
    );
    c.append(grid);
    this.problemFor(c, 'address_kk', 'address_ru', 'phone');
    return c;
  }

  private hoursCard(f: SettingsForm, readOnly: boolean) {
    const c = this.card('Часы работы', 'bs-hours');
    const head = ['День', 'Выходной', 'Открытие', 'Закрытие'];
    const wrap = el('div', 'inventory-table');
    const t = el('table', 'op-table bs-hours-table'),
      h = el('thead'),
      tr = el('tr');
    for (const name of head) {
      const th = el('th', '', name);
      th.scope = 'col';
      tr.append(th);
    }
    h.append(tr);
    const body = el('tbody');
    f.hours.forEach((d, i) => {
      const row = el('tr');
      row.dataset.testid = 'bs-day';
      const time = (value: string, onValue: (x: string) => void, id: string, label: string) => {
        const input = el('input', 'bs-time');
        input.type = 'text';
        input.inputMode = 'numeric';
        input.maxLength = 5;
        input.placeholder = '00:00';
        input.value = value;
        input.id = id;
        input.dataset.testid = id;
        input.setAttribute('aria-label', `${WEEKDAYS[i]}: ${label}`);
        input.readOnly = readOnly;
        input.disabled = d.closed;
        input.addEventListener('input', () => {
          onValue(input.value.trim());
          this.refresh();
        });
        return input;
      };
      const closed = check(
        'Выходной',
        d.closed,
        (x) => {
          d.closed = x;
          for (const input of row.querySelectorAll<HTMLInputElement>('input.bs-time'))
            input.disabled = x;
          this.refresh();
        },
        `bs-closed-${i}`,
      );
      const box = closed.querySelector('input');
      if (box) {
        box.disabled = readOnly;
        box.setAttribute('aria-label', `${WEEKDAYS[i]}: выходной`);
      }
      const cells: Node[] = [
        text(WEEKDAYS[i] ?? ''),
        closed,
        time(d.open, (x) => (d.open = x), `bs-open-${i}`, 'открытие'),
        time(d.close, (x) => (d.close = x), `bs-close-${i}`, 'закрытие'),
      ];
      for (const cell of cells) {
        const td = el('td');
        td.append(cell);
        row.append(td);
      }
      body.append(row);
    });
    t.append(h, body);
    wrap.append(t);
    c.append(labelledCards(wrap, head));
    c.append(
      el('p', 'op-note', 'Время в формате ЧЧ:ММ. Круглосуточно: открытие 00:00, закрытие 24:00.'),
    );
    const start = select(
      'Начало учётного дня',
      String(f.start),
      startOptions(),
      (x) => {
        f.start = Number(x);
        this.refresh();
      },
      'bs-start',
    );
    const startInput = start.querySelector('select');
    if (startInput) startInput.disabled = readOnly;
    c.append(
      start,
      el(
        'p',
        'op-note',
        'Продажи до этого времени относятся к предыдущему дню в отчёте о продажах и выручке ОПиУ. Например, при 04:00 продажа в 02:30 попадёт во вчерашний день.',
      ),
    );
    this.problemFor(c, 'start', 'hours', ...f.hours.map((_, i) => `hours.${i}`));
    return c;
  }

  private receiptCard(v: SettingsView, f: SettingsForm, readOnly: boolean) {
    const c = this.card('Тексты чека', 'bs-receipt');
    c.append(
      el(
        'p',
        'op-note',
        `Казахский текст печатается первым и крупнее, русский ниже. Не больше ${RECEIPT_LINES_MAX} строк по ${RECEIPT_LINE_MAX} символов на каждый язык. Пустые поля: касса печатает свои строки.`,
      ),
    );
    const grid = el('div', 'bs-grid');
    const area = (label: string, value: string, onValue: (x: string) => void, id: string) =>
      this.input(label, value, onValue, {
        id,
        multiline: true,
        readonly: readOnly,
        max: RECEIPT_LINES_MAX * (RECEIPT_LINE_MAX + 1),
      });
    grid.append(
      area('Благодарность на казахском', f.thanks_kk, (x) => (f.thanks_kk = x), 'bs-thanks-kk'),
      area('Благодарность на русском', f.thanks_ru, (x) => (f.thanks_ru = x), 'bs-thanks-ru'),
      area('Строка внизу на казахском', f.footer_kk, (x) => (f.footer_kk = x), 'bs-footer-kk'),
      area('Строка внизу на русском', f.footer_ru, (x) => (f.footer_ru = x), 'bs-footer-ru'),
    );
    c.append(grid);
    this.problemFor(c, 'thanks_kk', 'thanks_ru', 'footer_kk', 'footer_ru');
    const preview = el('div', 'bs-preview');
    preview.dataset.testid = 'bs-preview';
    preview.setAttribute('aria-label', 'Низ чека кассы');
    this.preview = preview;
    c.append(el('h4', 'bs-subtitle', 'Низ чека кассы'), preview);
    const delivery = el('p', 'op-note bs-delivery', deliveryText(v.delivery));
    delivery.dataset.testid = 'bs-delivery';
    c.append(delivery);
    return c;
  }

  private saveCard(v: SettingsView, f: SettingsForm) {
    const c = this.card('Сохранение', 'bs-save-card');
    const form = el('form', 'bs-save');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submit();
    });
    form.append(
      this.input('Причина изменения', f.reason, (x) => (f.reason = x), {
        id: 'bs-reason',
        max: 500,
        hint: 'Видна в истории и в журнале событий.',
      }),
    );
    this.problemFor(form, 'reason');
    const actions = el('div', 'bs-actions');
    const save = button(
      this.saving ? 'Сохраняем...' : 'Сохранить',
      () => {},
      'button primary',
      'bs-save',
    );
    save.type = 'submit';
    this.save = save;
    const reset = button(
      'Отменить изменения',
      () => {
        this.form = formOf(v.settings);
        this.problem = null;
        this.saved = '';
        this.cb.changed();
      },
      'button subtle',
      'bs-reset',
    );
    reset.disabled = this.saving;
    actions.append(save, reset);
    form.append(actions);
    c.append(form);
    if (v.version !== null && v.saved_at)
      c.append(
        el(
          'p',
          'op-note',
          `Версия ${v.version} от ${savedText(v.saved_at)}${v.saved_by ? `, ${v.saved_by}` : ''}.`,
        ),
      );
    else
      c.append(el('p', 'op-note', 'Настройки ещё не сохраняли: показаны значения по умолчанию.'));
    return c;
  }

  private historyCard(v: SettingsView) {
    const c = this.card('История изменений', 'bs-history');
    const head = ['Версия', 'Когда', 'Кто', 'Причина'];
    const wrap = el('div', 'inventory-table'),
      t = el('table', 'op-table'),
      h = el('thead'),
      tr = el('tr');
    for (const name of head) {
      const th = el('th', '', name);
      th.scope = 'col';
      tr.append(th);
    }
    h.append(tr);
    const body = el('tbody');
    for (const x of v.history) {
      const row = el('tr');
      row.dataset.testid = 'bs-history-row';
      for (const cell of [
        text(String(x.version)),
        text(savedText(x.saved_at)),
        text(x.saved_by ?? ''),
        text(x.reason),
      ]) {
        const td = el('td');
        td.append(cell);
        row.append(td);
      }
      body.append(row);
    }
    t.append(h, body);
    wrap.append(t);
    if (!v.history.length) wrap.append(el('p', 'op-note', 'Изменений пока не было.'));
    c.append(labelledCards(wrap, head));
    return c;
  }

  /** Redraws the receipt preview and the state of «Сохранить» in place (no page render). */
  private refresh() {
    const f = this.form,
      v = this.view;
    if (!f || !v) return;
    if (this.preview?.isConnected) {
      this.preview.replaceChildren(
        ...receiptPreview(f).map((line) => {
          const n = el('div', line.lead ? 'bs-line bs-lead' : 'bs-line', line.text);
          n.dataset.testid = line.lead ? 'bs-preview-lead' : 'bs-preview-line';
          return n;
        }),
      );
    }
    if (this.save?.isConnected)
      this.save.disabled = this.saving || !v.can_edit || !formChanged(v, f);
  }

  private async submit() {
    const v = this.view,
      f = this.form;
    if (!v || !f || this.saving || !v.can_edit) return;
    this.saved = '';
    const out = settingsOfForm(f);
    if (isProblem(out)) {
      this.problem = out;
      this.cb.changed();
      return;
    }
    const reason = reasonProblem(f.reason);
    if (reason) {
      this.problem = { field: 'reason', text: reason };
      this.error = '';
      this.cb.changed();
      return;
    }
    this.problem = null;
    this.error = '';
    this.saving = true;
    this.cb.changed();
    const failed = await this.cb.execute(saveCommand(v, out.settings), f.reason.trim());
    this.saving = false;
    if (failed) {
      this.error = settingsErrorText(failed);
      // A stale version stays in the form; the owner reloads to see the newer one.
      this.cb.changed();
      return;
    }
    this.saved = 'Настройки сохранены.';
    await this.reload();
  }
}
