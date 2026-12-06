import { element as el, button, field, select, grid, check } from './dom.js';
import {
  MAX_EXTRA_POSITIONS,
  POS_ACCESS_LABELS,
  accessLabel,
  accessText,
  defaultAccess,
  extraCodes,
  extraText,
  newPositionCode,
  positionLabel,
  positionPayload,
  rosterFileName,
  rosterSummary,
  selectablePositions,
  type StaffPosition,
  type StaffPositions,
} from './staff-positions-model.js';
import { almatyDateTime, cards, isoMonth, ui, yearOptions } from './ui-fixes.js';
import {
  STAFF_PIN_REASONS,
  STAFF_PIN_SECTION,
  STAFF_ROSTER_SECTION,
  hasPin,
  pinAllowed,
  pinClearCommand,
  pinDigits,
  pinDone,
  pinProblem,
  pinSetCommand,
  pinState,
  rosterLine,
  type StaffRosterStatus,
} from './staff-pins-model.js';
import { monthWindow, placedOn, stationStrip, type AssignmentRange } from './assignment-model.js';
import {
  MEAL_MATCH_LABELS,
  MEAL_POLICY_LABELS,
  MEAL_SKIP,
  PAYMENT_KIND_LABELS,
  PAYMENT_METHOD_LABELS,
  PAY_TYPE_LABELS,
  STATEMENT_NOTE,
  mealChecksText,
  mealMatchPayload,
  mealPolicyText,
  overpaid,
  paymentPayload,
  schemePayload,
  schemeText,
  statementCsv,
  statementTotals,
  voidedPayment,
} from './workforce-pay-model.js';
import {
  WorkforceModel,
  type WorkRecord,
  type EmployeeRecord,
  today,
  money,
  minor,
  csv,
  hours,
  localDateTime,
  intervalSeconds,
  attendanceProposals,
  intervalsText,
  markLine,
  markTime,
  MARK_DIRECTIONS,
  MARK_ISSUES,
  POS_SOURCE,
  type MarkProposal,
  type WorkforceSnapshot,
} from './workforce-model.js';

type Data = Record<string, unknown>;
/**
 * Lane bo-ui step 6 (capabilities.staff_positions): what app.ts hands to the «Сотрудники» tab.
 * `list` is null without the capability, and the tab is then the cloud lane's.
 */
export type PositionsHooks = {
  list: StaffPositions | null;
  /** The person may set positions, the list and download the roster (staff.positions). */
  may: boolean;
  rights: string | null;
  roster: () => Promise<Data>;
  /** Sends staff_positions_save; null on success, else the error in words. */
  savePositions: (command: Data, reason: string) => Promise<string | null>;
};
/**
 * «Сотрудники и ПИН из кабинета» (stage 5, 05.12.2026, capabilities.staff_roster): what app.ts
 * hands to the «Сотрудники» tab. `available` is false without the capability, and the tab is
 * then exactly as before.
 */
export type PinsHooks = {
  available: boolean;
  /** The person may set and clear PINs (staff.pin). */
  may: boolean;
  rights: string | null;
  /** GET .../ops/staff-roster?delivery=status, checked (staff-pins-model.ts). */
  status: () => Promise<StaffRosterStatus>;
  /** Sends staff_pin_set / staff_pin_clear without keeping it anywhere; null or the error. */
  send: (command: Data, reason: string) => Promise<string | null>;
};
/** Audit F08: the kinds of workforce records in the history, in words. */
const HISTORY_KINDS: Record<string, string> = {
  plan: 'График',
  time: 'Табель',
  rate: 'Ставка',
  bonus: 'Премия',
  payroll: 'Ведомость',
  employee: 'Карточка сотрудника',
  pay_scheme: 'Схема оплаты должности',
  payment: 'Выплата',
  meal_match: 'Питание персонала',
};
type Form = {
  kind: string;
  id: string;
  revision: number;
  values: Record<string, string>;
  active: boolean;
  /**
   * «Явки с кассы»: a time entry opened from marks keeps their ids and the exact intervals (to
   * the second) while its date and intervals text stay as proposed.
   */
  marks?: {
    ids: string[];
    intervals: { start: string; end: string }[];
    text: string;
    date: string;
  };
};
const labels: Record<string, string> = {
  staff: 'Сотрудник',
  working: 'Работает',
  inactive: 'Не работает',
  unknown: 'Статус нужно уточнить',
  draft: 'Черновик',
  published: 'Опубликована',
  cancelled: 'Отменена',
  approved: 'Подтверждено',
  voided: 'Аннулировано',
  active: 'Действует',
  worked: 'Работал',
  day_off: 'Выходной',
  absence: 'Неявка',
  leave: 'Отпуск',
  sick: 'Больничный',
  manager: 'Управляющий',
  cashier: 'Кассир',
  cook: 'Повар',
  assembler: 'Сборщик',
};
const issues: Record<string, string> = {
  UNAPPROVED_PAYROLL: 'Начисление ждёт проверки',
  MISSING_PAYROLL_BASE: 'Не задана база начисления',
  MISSING_RATE: 'Не задана ставка',
  MISSING_TIME: 'Нет подтверждённого табеля',
  UNAPPROVED_TIME: 'Табель ждёт проверки',
  UNAPPROVED_BONUS: 'Премия ждёт подтверждения',
};
const decimalHours = (milliseconds: number) =>
  new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 }).format(milliseconds / 3600000);
const dateText = (v: string) =>
  v ? new Date(v.slice(0, 10) + 'T12:00:00Z').toLocaleDateString('ru-RU') : '-';
const addDays = (v: string, n: number) =>
  new Date(Date.parse(v + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const status = (v: unknown) => labels[String(v)] ?? String(v ?? '-');
const spanText = (spans: { start: string; end: string }[]) =>
  spans
    .map(
      (s) =>
        `${localDateTime(s.start).slice(11)} - ${localDateTime(s.end).slice(11)}${localDateTime(s.end).slice(0, 10) !== localDateTime(s.start).slice(0, 10) ? ' (+1 день)' : ''}`,
    )
    .join(', ');

export class WorkforceView {
  private tab = 'plan';
  private range = 'month';
  private day = today();
  private displayedMonth = '';
  private employee = '';
  private form: Form | null = null;
  private formError = '';
  /** Step 6: the list of positions being edited, its reason and errors, the roster note. */
  private positionsForm: StaffPosition[] | null = null;
  private positionsReason = '';
  private positionsError = '';
  private rosterNote = '';
  /**
   * «ПИН для кассы»: the roster status (undefined before the first load, null after a failed one),
   * and the open PIN form. The PIN lives only here, never in `form.values`, a draft or storage.
   */
  private pinStatus: StaffRosterStatus | null | undefined = undefined;
  private pinLoading = false;
  private pinForm: { employee: string; pin: string; again: string; error: string } | null = null;
  private pinNote = '';
  private pinBusy = false;
  constructor(
    private model: WorkforceModel,
    private changed: () => void,
  ) {}
  get dirty() {
    return this.form !== null || this.positionsForm !== null || this.pinForm !== null;
  }
  /** «ПИН для кассы»: app.ts sets it; without capabilities.staff_roster nothing is shown. */
  pins: () => PinsHooks = () => ({
    available: false,
    may: false,
    rights: null,
    status: async () => {
      throw new Error('UNAVAILABLE');
    },
    send: async () => null,
  });
  /** Lane bo-ui step 6: staff positions; app.ts sets it. */
  positions: () => PositionsHooks = () => ({
    list: null,
    may: false,
    rights: null,
    roster: async () => ({}),
    savePositions: async () => null,
  });
  /**
   * Lane bo-ui (audit F03, F09): who may change the schedule, in words, for a person who cannot.
   * app.ts sets it; null keeps the cabinet's silent disabled buttons.
   */
  rights: () => string | null = () => null;
  /**
   * Lane bo-ui2 step 5: the staff assignment of a window (GET .../ops/staff-assignments), the
   * stations of each employee and day in «Табель». null without capabilities.staff_assignment:
   * the time sheet is then exactly bo-ui's.
   */
  assignments: () => ((start: string, end: string) => Promise<AssignmentRange>) | null = () => null;
  private placement: { month: string; range: AssignmentRange | null } | null = null;
  private placementLoading = '';
  /** The roster status, loaded once and again after a PIN command or «Обновить». */
  private rosterStatus(reload = false): StaffRosterStatus | null | undefined {
    const hooks = this.pins();
    if (!hooks.available) return null;
    if ((this.pinStatus === undefined || reload) && !this.pinLoading) {
      this.pinLoading = true;
      void hooks.status().then(
        (status) => {
          this.pinLoading = false;
          this.pinStatus = status;
          this.changed();
        },
        () => {
          this.pinLoading = false;
          this.pinStatus = null;
          this.changed();
        },
      );
    }
    return this.pinStatus;
  }
  /** «Состав кассы»: the version and what the cash desk did with it, with «Обновить». */
  private rosterSection(root: HTMLElement) {
    const status = this.rosterStatus();
    const box = el('section', 'wf-roster-status');
    box.dataset.testid = 'wf-roster-status';
    box.append(el('h2', '', STAFF_ROSTER_SECTION));
    box.append(
      el(
        'p',
        status === null ? 'wf-alert' : 'muted',
        status === undefined
          ? 'Загружаем состав кассы...'
          : status === null
            ? 'Состав кассы не загрузился. Проверьте связь и нажмите «Обновить».'
            : rosterLine(status),
      ),
    );
    box.append(
      button('Обновить', () => {
        this.rosterStatus(true);
        this.changed();
      }),
    );
    root.append(box);
  }
  /** «ПИН для кассы» of a saved card: задан / не задан, «Задать», «Сменить», «Сбросить». */
  private pinSection(root: HTMLElement, employee: string) {
    const hooks = this.pins();
    if (!hooks.available) return;
    const card = this.model.data?.employees.find((e) => e.id === employee);
    if (!card) return;
    const status = this.rosterStatus();
    const box = el('section', 'wf-editor wf-pin');
    box.dataset.testid = 'wf-pin';
    box.append(el('h2', '', STAFF_PIN_SECTION));
    const state = el(
      'p',
      '',
      status === undefined
        ? 'ПИН: проверяем...'
        : status === null
          ? 'ПИН: не удалось проверить. Нажмите «Обновить» в составе кассы.'
          : `ПИН: ${pinState(status, employee)}`,
    );
    state.dataset.testid = 'wf-pin-state';
    box.append(state);
    if (this.pinNote) {
      const n = el('p', 'wf-notice', this.pinNote);
      n.setAttribute('role', 'status');
      box.append(n);
    }
    const payload = card.payload as unknown as Data;
    const set = status ? hasPin(status, employee) : false;
    if (!pinAllowed(payload)) {
      box.append(
        el(
          'p',
          'wf-note',
          'ПИН задают работающему сотруднику с доступом к кассе (кассир или начальник смены). Сначала сохраните карточку с доступом к кассе.',
        ),
      );
    }
    if (!hooks.may) {
      if (hooks.rights) box.append(el('p', 'wf-note', hooks.rights));
      root.append(box);
      return;
    }
    const form = this.pinForm?.employee === employee ? this.pinForm : null;
    if (form) {
      if (form.error) {
        const e = el('p', 'wf-alert', form.error);
        e.setAttribute('role', 'alert');
        box.append(e);
      }
      const controls = grid();
      const pinInput = (label: string, key: 'pin' | 'again', testId: string) => {
        const wrap = el('label', 'field');
        wrap.append(el('span', '', label));
        const input = el('input');
        input.type = 'password';
        input.inputMode = 'numeric';
        input.autocomplete = 'new-password';
        input.maxLength = 4;
        input.pattern = '[0-9]{4}';
        input.value = form[key];
        input.dataset.testid = testId;
        input.setAttribute('aria-label', label);
        input.addEventListener('input', () => {
          const digits = pinDigits(input.value);
          if (digits !== input.value) input.value = digits;
          form[key] = digits;
        });
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void this.savePin(employee, set);
          }
        });
        wrap.append(input);
        return wrap;
      };
      controls.append(
        pinInput('Новый ПИН (4 цифры)', 'pin', 'wf-pin-new'),
        pinInput('Повторите ПИН', 'again', 'wf-pin-again'),
      );
      box.append(controls);
      const actions = el('div', 'wf-actions');
      const save = button(
        'Сохранить ПИН',
        () => void this.savePin(employee, set),
        'button primary',
        'wf-pin-save',
      );
      save.disabled = this.pinBusy;
      actions.append(
        save,
        button('Отмена', () => {
          this.pinForm = null;
          this.changed();
        }),
      );
      box.append(actions);
    } else {
      const actions = el('div', 'wf-actions');
      const open = button(
        set ? 'Сменить' : 'Задать',
        () => {
          this.pinForm = { employee, pin: '', again: '', error: '' };
          this.pinNote = '';
          this.changed();
          requestAnimationFrame(() =>
            document.querySelector<HTMLInputElement>('[data-testid="wf-pin-new"]')?.focus(),
          );
        },
        'button',
        'wf-pin-open',
      );
      open.disabled = this.pinBusy || !pinAllowed(payload) || status === undefined;
      actions.append(open);
      if (set) {
        const clear = button(
          'Сбросить',
          () => {
            if (!window.confirm('Сбросить ПИН? Сотрудник не сможет войти на кассу по ПИН.')) return;
            void this.sendPin(pinClearCommand(employee), STAFF_PIN_REASONS.clear, 'clear');
          },
          'button',
          'wf-pin-clear',
        );
        clear.disabled = this.pinBusy;
        actions.append(clear);
      }
      box.append(actions);
    }
    box.append(
      el(
        'p',
        'muted',
        'ПИН виден только при вводе и нигде не хранится в открытом виде. Касса получит его сама.',
      ),
    );
    root.append(box);
  }
  private async savePin(employee: string, change: boolean) {
    const form = this.pinForm;
    if (!form || this.pinBusy) return;
    const problem = pinProblem(form.pin, form.again);
    if (problem) {
      form.error = problem;
      this.changed();
      return;
    }
    const command = pinSetCommand(employee, form.pin);
    // The PIN leaves the form at once: a failed request means typing it again.
    form.pin = '';
    form.again = '';
    await this.sendPin(
      command,
      change ? STAFF_PIN_REASONS.change : STAFF_PIN_REASONS.set,
      change ? 'change' : 'set',
    );
  }
  private async sendPin(command: Data, reason: string, kind: 'set' | 'change' | 'clear') {
    this.pinBusy = true;
    this.changed();
    let failed: string | null;
    try {
      failed = await this.pins().send(command, reason);
    } catch {
      failed = 'ПИН не сохранён. Проверьте связь и повторите.';
    }
    this.pinBusy = false;
    if (failed) {
      if (this.pinForm) this.pinForm.error = failed;
      else this.pinNote = failed;
    } else {
      this.pinForm = null;
      this.pinNote = pinDone(kind);
      this.rosterStatus(true);
    }
    this.changed();
  }
  clear() {
    this.form = null;
    this.formError = '';
    this.positionsForm = null;
    this.positionsError = '';
    this.rosterNote = '';
    this.pinForm = null;
    this.pinNote = '';
    this.placement = null;
    this.placementLoading = '';
  }
  /**
   * Step 5: the assignment of the shown month, loaded once per month; undefined while it loads,
   * null when it failed (the time sheet then says so and shows nothing made up).
   */
  private placementOf(): AssignmentRange | null | undefined {
    const load = this.assignments();
    if (!load) return null;
    const month = this.model.month;
    if (this.placement?.month === month) return this.placement.range;
    if (this.placementLoading !== month) {
      this.placementLoading = month;
      const { start, end } = monthWindow(month);
      const done = (range: AssignmentRange | null) => {
        if (this.placementLoading !== month) return;
        this.placement = { month, range };
        this.changed();
      };
      void load(start, end).then(done, () => done(null));
    }
    return undefined;
  }
  private name(id: unknown) {
    return (
      this.model.data?.employees.find((e) => e.id === id)?.payload.name ?? 'Сотрудник недоступен'
    );
  }
  /** The label of a position code (the list of «Должности точки», else the code). */
  private positionName(code: unknown) {
    const list = this.positions().list;
    return list ? positionLabel(list, code) : typeof code === 'string' ? code : '-';
  }
  /** Positions a pay scheme can take: the list of the branch, else the codes on the cards. */
  private schemePositions(current: string) {
    const list = this.positions().list;
    if (list)
      return selectablePositions(list, [current]).map((p) => ({ value: p.code, label: p.label }));
    const codes = new Set(
      (this.model.data?.employees ?? [])
        .map((e) => (e.payload as unknown as Data)['position_code'])
        .filter((c): c is string => typeof c === 'string'),
    );
    if (current) codes.add(current);
    return [...codes].sort().map((c) => ({ value: c, label: c }));
  }
  private button(text: string, action: () => void, primary = false) {
    const b = button(text, action, primary ? 'button primary' : 'button');
    b.disabled = !this.model.writable;
    const why = this.model.roleWrites ? null : this.rights();
    if (why) b.title = why;
    return b;
  }
  /** Audit F08 (with the fixes): what a history row changed and for whom. */
  private historyAction(a: { action: string; before_value?: unknown; after_value?: unknown }) {
    const after = (a.after_value ?? null) as Data | null,
      before = (a.before_value ?? null) as Data | null;
    const kind = String(after?.['kind'] ?? before?.['kind'] ?? '');
    const payload = (after?.['payload'] ?? before?.['payload'] ?? null) as Data | null;
    const who =
      kind === 'employee'
        ? String(payload?.['name'] ?? after?.['name'] ?? '')
        : payload?.['employee_id']
          ? this.name(payload['employee_id'])
          : '';
    const what = HISTORY_KINDS[kind];
    const base =
      a.action === 'workforce.save'
        ? (what ?? 'Изменение записи')
        : a.action === 'workforce.delete'
          ? 'Удаление: ' + (what ?? 'запись').toLowerCase()
          : a.action === 'workforce.period'
            ? `${after?.['closed'] ? 'Закрытие' : 'Открытие'} табеля за ${isoMonth(String(after?.['month'] ?? '').slice(0, 7))}`
            : a.action === 'workforce.generate_payroll'
              ? 'Расчёт ведомости'
              : a.action === 'save:employee'
                ? 'Карточка сотрудника'
                : a.action === 'workforce.import'
                  ? 'Импорт явок'
                  : 'Изменение записи';
    return who && a.action !== 'workforce.period' ? `${base}: ${who}` : base;
  }
  private recordActions(kind: string, record: WorkRecord | EmployeeRecord) {
    const actions = el('div', 'wf-row-actions');
    actions.append(this.button('Изменить', () => this.edit(kind, record)));
    const remove = this.button('Удалить', () => {
      this.form = {
        kind: 'delete',
        id: record.id,
        revision: record.revision,
        active: false,
        values: {
          target_kind: kind,
          name:
            kind === 'employee'
              ? String(record.payload['name'])
              : kind === 'pay_scheme'
                ? `Схема оплаты: ${this.positionName((record.payload as Data)['position_code'])}`
                : this.name((record.payload as Data)['employee_id']),
          reason: '',
        },
      };
      this.formError = '';
      this.changed();
      this.focusEditor();
    });
    remove.classList.add('wf-delete');
    actions.append(remove);
    return actions;
  }
  private focusEditor() {
    requestAnimationFrame(() => {
      const editor = document.querySelector<HTMLElement>('.wf-editor');
      editor?.scrollIntoView({ block: 'center', behavior: 'auto' });
      editor?.querySelector<HTMLElement>('input, select, textarea')?.focus({ preventScroll: true });
    });
  }
  private download(title: string, rows: string[][]) {
    const a = el('a');
    const url = URL.createObjectURL(new Blob([csv(rows)], { type: 'text/csv;charset=utf-8' }));
    a.href = url;
    a.download = `PickChick-${title}-${this.model.month.slice(0, 7)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  private table(headers: string[], rows: (string | HTMLElement)[][], empty: string) {
    if (!rows.length) return el('p', 'wf-empty', empty);
    const wrap = el('div', 'wf-table-wrap'),
      table = el('table', 'wf-table'),
      head = el('thead'),
      tr = el('tr'),
      body = el('tbody');
    wrap.tabIndex = 0;
    wrap.setAttribute('aria-label', 'Таблица, можно прокручивать по горизонтали');
    headers.forEach((v) => {
      const th = el('th', '', v);
      th.scope = 'col';
      tr.append(th);
    });
    head.append(tr);
    rows.forEach((row) => {
      const tr = el('tr');
      row.forEach((v) => {
        const td = el('td');
        td.append(v);
        tr.append(td);
      });
      body.append(tr);
    });
    table.append(head, body);
    wrap.append(table);
    return cards(wrap, headers);
  }
  private matching(r: WorkRecord) {
    if (r.payload['deleted']) return false;
    // A pay scheme belongs to a position, not to a person (cloud 099).
    if (r.kind === 'pay_scheme') return true;
    if (this.employee && r.payload['employee_id'] !== this.employee) return false;
    const p = r.payload,
      date =
        r.kind === 'plan'
          ? localDateTime(String(p['start'])).slice(0, 10)
          : String(p['date'] ?? p['effective_date'] ?? p['month']);
    if (r.kind === 'rate') return true;
    if (r.kind === 'bonus' || r.kind === 'payroll') return date === this.model.month;
    if (r.kind === 'payment') return date.slice(0, 7) === this.model.month.slice(0, 7);
    if (this.range === 'day') return date === this.day;
    if (this.range === 'week') {
      const offset = (new Date(this.day + 'T12:00:00Z').getUTCDay() + 6) % 7;
      const start = addDays(this.day, -offset);
      return date >= start && date < addDays(start, 7);
    }
    return date.slice(0, 7) === this.model.month.slice(0, 7);
  }
  render(host: HTMLElement) {
    const root = el('section', 'workforce');
    root.dataset.testid = 'workforce';
    host.append(root);
    const top = el('div', 'wf-header');
    const title = el('div');
    title.append(
      el('h2', '', 'Смены и команда'),
      el('p', 'muted', 'Планируйте график, подтверждайте часы и контролируйте начисления.'),
    );
    top.append(title);
    root.append(top);
    if (this.model.error) {
      const error = el('div', 'wf-alert', this.model.error);
      error.setAttribute('role', 'alert');
      root.append(error);
    }
    if (this.model.notice) {
      const notice = el('p', 'wf-notice', this.model.notice);
      notice.setAttribute('role', 'status');
      root.append(notice);
    }
    if (this.model.pending)
      root.append(
        el(
          'p',
          'wf-alert',
          'Результат последней операции ещё не подтверждён. Новые записи временно заблокированы.',
        ),
        button('Проверить результат', () => {
          void this.model.recover().then((ok) => {
            if (ok) {
              this.clear();
              this.changed();
            }
          });
        }),
      );
    const data = this.model.data;
    const why = data && !this.model.roleWrites ? this.rights() : null;
    if (why) {
      const n = el('p', 'wf-notice wf-rights', why + ' У вас - просмотр.');
      n.dataset.testid = 'workforce-rights';
      root.append(n);
    }
    if (!data) {
      root.append(
        el(
          'p',
          'wf-empty',
          this.model.busy ? 'Загружаем график и табель...' : 'Данные не загружены.',
        ),
        button('Повторить загрузку', () => void this.model.load()),
      );
      return;
    }
    if (this.displayedMonth !== this.model.month) {
      this.displayedMonth = this.model.month;
      this.day = today().slice(0, 7) === this.model.month.slice(0, 7) ? today() : this.model.month;
    }
    const filters = el('div', 'wf-toolbar');
    const changeMonth = (year: string, month: string) => {
      this.model.month = `${year}-${month}-01`;
      this.day = this.model.month;
      void this.model.load();
    };
    const selectedYear = this.model.month.slice(0, 4);
    // Audit F19 (with the fixes): the years of PickChick data, not 2000-2099.
    const years = ui.fixes
      ? yearOptions(selectedYear)
      : [
          ...new Set([...Array.from({ length: 101 }, (_, i) => String(2000 + i)), selectedYear]),
        ].sort();
    filters.append(
      select(
        'Месяц',
        this.model.month.slice(5, 7),
        [
          'Январь',
          'Февраль',
          'Март',
          'Апрель',
          'Май',
          'Июнь',
          'Июль',
          'Август',
          'Сентябрь',
          'Октябрь',
          'Ноябрь',
          'Декабрь',
        ].map((label, i) => ({ value: String(i + 1).padStart(2, '0'), label })),
        (v) => changeMonth(selectedYear, v),
      ),
      select(
        'Год',
        selectedYear,
        years.map((value) => ({ value, label: value })),
        (v) => changeMonth(v, this.model.month.slice(5, 7)),
      ),
      select(
        'Сотрудник',
        this.employee,
        [
          { value: '', label: 'Вся команда' },
          ...data.employees
            .filter((e) => !e.payload.deleted)
            .map((e) => ({ value: e.id, label: e.payload.name })),
        ],
        (v) => {
          this.employee = v;
          this.changed();
        },
      ),
      button('Обновить', () => void this.model.load()),
    );
    filters.querySelectorAll('select').forEach((control) => {
      control.setAttribute(
        'aria-label',
        control.parentElement!.querySelector('.field-label')!.textContent!,
      );
    });
    filters
      .querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
        'input,select,button',
      )
      .forEach((n) => (n.disabled = this.model.busy || Boolean(this.model.pending) || this.dirty));
    root.append(filters);
    const nav = el('nav', 'wf-tabs');
    nav.setAttribute('aria-label', 'Управление сменами');
    for (const [id, label] of [
      ['plan', 'График'],
      ['time', 'Табель'],
      ['pay', 'Начисления'],
      ['team', 'Сотрудники'],
      ['history', 'История'],
    ]) {
      const b = button(
        label!,
        () => {
          if (this.dirty && !window.confirm('Отменить несохранённый ввод?')) return;
          this.clear();
          this.tab = id!;
          this.changed();
        },
        this.tab === id ? 'button selected' : 'button',
      );
      b.setAttribute('aria-current', this.tab === id ? 'page' : 'false');
      nav.append(b);
    }
    root.append(nav);
    if (this.form) {
      this.editor(root);
      return;
    }
    if (['plan', 'time'].includes(this.tab)) {
      const bar = el('div', 'wf-actions');
      const rangeField = el('div', 'field wf-range-field');
      const rangeButtons = el('div', 'wf-range-buttons');
      rangeButtons.setAttribute('role', 'group');
      rangeButtons.setAttribute('aria-label', 'Вид графика');
      rangeField.append(el('span', 'field-label', 'Вид графика'), rangeButtons);
      bar.append(rangeField);
      for (const [v, label] of [
        ['day', 'День'],
        ['week', 'Неделя'],
        ['month', 'Месяц'],
      ]) {
        const b = button(
          label!,
          () => {
            this.range = v!;
            this.changed();
          },
          this.range === v ? 'button selected' : 'button',
        );
        b.setAttribute('aria-pressed', String(this.range === v));
        rangeButtons.append(b);
      }
      if (this.range !== 'month')
        bar.append(
          field(
            'Дата',
            this.day,
            (v) => {
              if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
                this.day = v;
                const month = v.slice(0, 7) + '-01';
                if (month !== this.model.month) {
                  this.displayedMonth = month;
                  this.model.month = month;
                  void this.model.load();
                } else this.changed();
              }
            },
            { type: 'date' },
          ),
        );
      bar.append(
        this.button(
          this.tab === 'plan' ? 'Добавить смену' : 'Внести явку',
          () => this.edit(this.tab),
          true,
        ),
      );
      root.append(bar);
      if (this.tab === 'time') {
        root.append(
          el(
            'p',
            'wf-note',
            `${data.pos_attendance ? 'Отметки с кассы приходят сами, проверьте их ниже. ' : ''}BioCheck пока не подключён. Вводите фактические часы или интервалы вручную. Пустая ячейка не означает выходной. ${data.period.closed ? 'Месячный табель закрыт.' : 'Табель открыт.'}`,
          ),
        );
        this.marksSection(root, data);
      }
      // Step 5: the stations of the day from «Расстановка» (only with the staff assignment).
      const stations = this.tab === 'time' && this.assignments() !== null;
      const placement = stations ? this.placementOf() : null;
      if (stations) {
        const note = el(
          'p',
          'wf-note',
          placement === undefined
            ? 'Загружаем станции из «Расстановки»...'
            : placement === null
              ? 'Станции из «Расстановки» не загрузились. Табель показан без них.'
              : // Step 6 pass: the month grid says what its dot means.
                `Станции - из «Расстановки», по дню смены.${this.range === 'month' ? ' Точка в ячейке - сотрудник стоял на станции в этот день, какие станции - в подсказке ячейки.' : ''}${placement.truncated.intervals ? ' Показаны не все интервалы месяца.' : ''}`,
        );
        note.dataset.testid = 'wf-stations-note';
        root.append(note);
      }
      const records = data.records
        .filter((r) => r.kind === this.tab && this.matching(r))
        .sort((a, b) =>
          String(a.payload['start'] ?? a.payload['date']).localeCompare(
            String(b.payload['start'] ?? b.payload['date']),
          ),
        );
      if (this.range === 'month') {
        this.monthGrid(root, records, placement);
        return;
      }
      const rows = records.map((r) => {
        const p = r.payload;
        const spans =
          this.tab === 'plan'
            ? [{ start: String(p['start']), end: String(p['end']) }]
            : (p['intervals'] as { start: string; end: string }[]);
        const date =
          this.tab === 'plan' ? localDateTime(String(p['start'])).slice(0, 10) : String(p['date']);
        const total =
          (p['paid_duration_ms'] !== undefined
            ? Number(p['paid_duration_ms']) / 1000
            : intervalSeconds(spans)) -
          (this.tab === 'plan' ? Number(p['unpaid_break_minutes']) * 60 : 0);
        const actions = this.recordActions(r.kind, r);
        if (this.tab === 'plan')
          actions.append(this.button('+7 дней', () => this.edit('plan', r, true)));
        const strip = placement
          ? stationStrip(placement, String(p['employee_id']), date) || 'Не расставлен'
          : '-';
        return [
          dateText(date),
          this.name(p['employee_id']),
          p['paid_duration_ms'] !== undefined
            ? 'Длительность, без времени прихода'
            : spans.length
              ? spanText(spans)
              : status(p['attendance']),
          ...(stations ? [strip] : []),
          hours(total),
          status(p['status']),
          actions,
        ];
      });
      const headers = [
        'Дата',
        'Сотрудник',
        'Интервалы',
        ...(stations ? ['Станции'] : []),
        'Часы',
        'Статус',
      ];
      root.append(
        this.table(
          [...headers, 'Действия'],
          rows,
          this.tab === 'plan'
            ? 'В этом периоде ещё нет смен. Добавьте первую смену сотрудника.'
            : 'Явки ещё не внесены. Плановые смены не считаются отработанными.',
        ),
      );
      // Step 5: placed on a station that day but without a time sheet entry.
      if (placement) {
        const shown =
          this.range === 'day'
            ? [this.day]
            : Array.from({ length: 7 }, (_, i) =>
                addDays(
                  addDays(this.day, -((new Date(this.day + 'T12:00:00Z').getUTCDay() + 6) % 7)),
                  i,
                ),
              );
        const missing = shown.flatMap((day) =>
          [...placedOn(placement, day)]
            .filter(
              (id) =>
                (!this.employee || id === this.employee) &&
                !records.some((r) => r.payload['employee_id'] === id && r.payload['date'] === day),
            )
            .map((id) => `${this.name(id)} (${dateText(day)})`),
        );
        if (missing.length) {
          const n = el(
            'p',
            'wf-note',
            `По «Расстановке» работали, но в табеле нет записи: ${missing.join(', ')}.`,
          );
          n.dataset.testid = 'wf-stations-missing';
          root.append(n);
        }
      }
      root.append(
        button('Скачать CSV', () =>
          this.download(this.tab, [
            headers,
            ...rows.map((r) => r.slice(0, headers.length).map(String)),
          ]),
        ),
      );
      return;
    }
    if (this.tab === 'team') {
      const bar = el('div', 'wf-actions');
      bar.append(
        this.button('Добавить сотрудника', () => this.edit('employee'), true),
        this.button('Добавить ставку', () => this.edit('rate')),
      );
      if (data.pay_ready)
        bar.append(this.button('Добавить схему оплаты', () => this.edit('pay_scheme')));
      // Lane bo-ui step 6: positions, cashier access and the roster of the cash desk.
      const hooks = this.positions();
      const list = hooks.list;
      if (list) {
        const roster = button('Выгрузить состав для кассы', () => void this.downloadRoster());
        roster.dataset.testid = 'wf-roster';
        const positions = button('Должности', () => {
          this.positionsForm = list.positions.map((p) => ({ ...p, kds: [...p.kds] }));
          this.positionsReason = '';
          this.positionsError = '';
          this.changed();
        });
        positions.dataset.testid = 'wf-positions';
        positions.disabled = !list.editable;
        for (const b of [roster, positions]) {
          if (!hooks.may) {
            b.disabled = true;
            if (hooks.rights) b.title = hooks.rights;
          }
          bar.append(b);
        }
      }
      root.append(bar);
      if (list && !hooks.may && hooks.rights) root.append(el('p', 'wf-note', hooks.rights));
      if (this.rosterNote) {
        const n = el('p', 'wf-notice', this.rosterNote);
        n.dataset.testid = 'wf-roster-note';
        root.append(n);
      }
      if (list && this.positionsForm) {
        this.positionsEditor(root, list);
        return;
      }
      // «Состав кассы» (cloud 097): only with capabilities.staff_roster.
      if (this.pins().available) this.rosterSection(root);
      const people = data.employees.filter(
        (e) => !e.payload.deleted && (!this.employee || e.id === this.employee),
      );
      root.append(
        list
          ? this.table(
              [
                'Сотрудник',
                'Должность',
                'Доп. станции',
                'Доступ к кассе',
                'Доступы',
                'Статус',
                'Действия',
              ],
              people.map((e) => {
                const p = e.payload as unknown as Data;
                return [
                  e.payload.name,
                  // A card without a position from the list shows its old free text, if any.
                  typeof p['position_code'] === 'string'
                    ? positionLabel(list, p['position_code'])
                    : (e.payload.position ?? 'Не выбрана'),
                  extraText(list, p),
                  // «ПИН для кассы» (cloud 097): whether the card has a PIN, never the PIN.
                  this.pins().available && pinAllowed(p) && this.pinStatus
                    ? `${accessLabel(p)}, ПИН ${pinState(this.pinStatus, e.id)}`
                    : accessLabel(p),
                  accessText(list, p),
                  status(
                    e.payload.employment_status ?? (e.payload.active ? 'working' : 'inactive'),
                  ),
                  this.recordActions('employee', e),
                ];
              }),
              'Добавьте сотрудников, чтобы составлять график и табель.',
            )
          : this.table(
              ['Сотрудник', 'Роль', 'Статус', 'Действия'],
              people.map((e) => [
                e.payload.name,
                e.payload.position ?? status(e.payload.role),
                status(e.payload.employment_status ?? (e.payload.active ? 'working' : 'inactive')),
                this.recordActions('employee', e),
              ]),
              'Добавьте сотрудников, чтобы составлять график и табель.',
            ),
      );
      root.append(
        el('h2', '', 'Почасовые ставки'),
        el(
          'p',
          'muted',
          'Новая дата - новая ставка. Исправления открытого периода сохраняются в истории.',
        ),
      );
      root.append(
        this.table(
          ['Сотрудник', 'Действует с', 'Ставка / час', 'Действия'],
          data.records
            .filter((r) => r.kind === 'rate' && this.matching(r))
            .sort((a, b) =>
              String(b.payload['effective_date']).localeCompare(
                String(a.payload['effective_date']),
              ),
            )
            .map((r) => [
              this.name(r.payload['employee_id']),
              dateText(String(r.payload['effective_date'])) +
                (r.payload['valid_until']
                  ? ' - ' + dateText(String(r.payload['valid_until']))
                  : ''),
              money(String(r.payload['hourly_minor'])),
              this.recordActions('rate', r),
            ]),
          'Ставки ещё не заданы. Без ставки начисление не подтверждается.',
        ),
      );
      if (data.pay_ready) this.schemesSection(root, data);
      return;
    }
    if (this.tab === 'history') {
      root.append(
        el(
          'p',
          'muted',
          `Последние ${data.audit_limit} действий. Отмена записи не удаляет её историю.`,
        ),
      );
      root.append(
        this.table(
          ['Когда', 'Автор', 'Действие', 'Причина', 'Изменения'],
          data.audit.map((a) => {
            const details = el('details');
            details.append(el('summary', '', 'Посмотреть'));
            for (const [label, raw] of [
              ['До', a.before_value],
              ['После', a.after_value],
            ] as const) {
              const d = el('div', 'wf-history');
              d.append(el('h3', '', label));
              const value = raw as Data | null;
              const payload = (value?.['payload'] ?? value?.['command'] ?? value) as Data | null;
              if (!payload) d.append(el('p', '', 'Нет записи'));
              else
                for (const [k, v] of Object.entries(payload)) {
                  if (
                    [
                      'id',
                      'request_id',
                      'type',
                      'revision',
                      'kind',
                      'source_event_ids',
                      'records',
                      'snapshot',
                    ].includes(k)
                  )
                    continue;
                  const names: Record<string, string> = {
                    employee_id: 'Сотрудник',
                    deleted: 'Удалено',
                    date: 'Дата',
                    start: 'Начало',
                    end: 'Конец',
                    status: 'Статус',
                    hourly_minor: 'Ставка',
                    effective_date: 'Действует с',
                    name: 'Название',
                    active: 'Активен',
                    role: 'Роль',
                    note: 'Примечание',
                    attendance: 'Явка',
                    intervals: 'Интервалы',
                    amount_minor: 'Премия',
                    reason: 'Причина',
                    month: 'Месяц',
                    closed: 'Закрыт',
                    position: 'Должность',
                    employment_status: 'Статус сотрудника',
                    paid_duration_ms: 'Оплачиваемые часы',
                    base_override_minor: 'База вручную',
                    items: 'Доплаты и удержания',
                    valid_until: 'Действует по',
                    unpaid_break_minutes: 'План перерыва, мин',
                    target: 'План KPI',
                    actual: 'Факт KPI',
                    evidence: 'Основание',
                    // Cloud 099: pay schemes, payments, meal matches.
                    position_code: 'Должность',
                    type: 'Тип оплаты',
                    norm_hours: 'Норма часов',
                    meal_policy: 'Питание персонала',
                    meal_limit_minor: 'Лимит питания',
                    effective_from: 'Действует с',
                    method: 'Способ',
                    void_reason: 'Причина аннулирования',
                    beneficiary: 'Кому',
                  };
                  if (!names[k]) continue;
                  // An amount that is no bonus (a scheme or a payment) is a plain sum.
                  if (k === 'amount_minor' && !('target' in payload)) names[k] = 'Сумма';
                  let text = String(v);
                  if (k === 'employee_id') text = v === null ? 'Не удерживать' : this.name(v);
                  else if (k === 'position_code') text = this.positionName(v);
                  else if (k === 'type') text = PAY_TYPE_LABELS[String(v)] ?? String(v);
                  else if (k === 'meal_policy') text = MEAL_POLICY_LABELS[String(v)] ?? String(v);
                  else if (k === 'method') text = PAYMENT_METHOD_LABELS[String(v)] ?? String(v);
                  else if (k.endsWith('_minor'))
                    text = v === null ? 'Автоматически' : money(String(v));
                  else if (k === 'paid_duration_ms') text = decimalHours(Number(v));
                  else if (k === 'items')
                    text = (v as { name: string; effect: string; amount_minor: string }[])
                      .map(
                        (i) =>
                          `${i.name}: ${i.effect === 'deduction' ? '-' : '+'}${money(i.amount_minor)}`,
                      )
                      .join('; ');
                  else if (k === 'intervals')
                    text = spanText(v as { start: string; end: string }[]);
                  else if (['status', 'attendance', 'role', 'employment_status'].includes(k))
                    text = status(v);
                  else if (typeof v === 'boolean') text = v ? 'Да' : 'Нет';
                  d.append(el('p', '', `${names[k]}: ${text}`));
                }
              details.append(d);
            }
            return [
              ui.fixes
                ? almatyDateTime(a.created_at)
                : new Date(a.created_at).toLocaleString('ru-RU', { timeZone: 'Asia/Almaty' }),
              a.author ?? a.actor_id,
              ui.fixes
                ? this.historyAction(a)
                : a.action === 'workforce.delete'
                  ? 'Удаление записи'
                  : a.action === 'workforce.period'
                    ? 'Закрытие / открытие табеля'
                    : a.action === 'save:employee'
                      ? 'Карточка сотрудника'
                      : a.action === 'workforce.import'
                        ? 'Импорт явок'
                        : 'Изменение записи',
              a.reason,
              details,
            ];
          }),
          'Изменений пока нет.',
        ),
      );
      return;
    }
    if (data.pay_ready) {
      this.statementSection(root, data);
      this.paymentsSection(root, data);
      this.mealsSection(root, data);
    }
    this.payrollTable(root);
    const breakdown = el('details', 'wf-calculation');
    breakdown.append(el('summary', '', 'Расчёт по часам, ставки и проверка табеля'));
    root.append(breakdown);
    const calc = data.calculation;
    const lines = calc.lines.filter((r) => !this.employee || r.employee_id === this.employee);
    const problems = calc.issues.filter((r) => !this.employee || r.employee_id === this.employee);
    const linked = new Set(
      data.records
        .filter(
          (r) => r.kind === 'time' && !r.payload['deleted'] && r.payload['status'] === 'approved',
        )
        .flatMap((r) => r.payload['source_event_ids'] as string[]),
    );
    const unresolved = data.events.filter(
      (e) =>
        (!this.employee || e.employee_id === this.employee) &&
        localDateTime(e.occurred_at).slice(0, 7) === this.model.month.slice(0, 7) &&
        !linked.has(e.id),
    ).length;
    breakdown.append(
      el('h2', '', 'Предварительные начисления'),
      el(
        'p',
        'wf-note',
        'Базовая оплата за подтверждённые часы и утверждённые премии. Доплаты за ночные, сверхурочные и праздничные часы, налоги и удержания здесь не рассчитаны. Это не сумма к выплате.',
      ),
    );
    const summary = el('div', 'wf-summary');
    for (const [label, value] of [
      ['Подтверждённые часы', hours(lines.reduce((n, r) => n + r.seconds, 0))],
      ['База + премии', money(String(lines.reduce((n, r) => n + BigInt(r.total_minor), 0n)))],
      ['Требуют проверки', String(problems.length + unresolved)],
      ['Табель всей точки', data.period.closed ? 'Закрыт' : 'Открыт'],
    ]) {
      const cell = el('div');
      cell.append(el('span', 'muted', label), el('strong', '', value));
      summary.append(cell);
    }
    breakdown.append(summary);
    if (problems.length || unresolved) {
      const box = el('div', 'wf-alert');
      box.append(el('strong', '', 'Расчёт неполный - проверьте записи'));
      problems.forEach((i) =>
        box.append(
          el(
            'p',
            '',
            `${this.name(i.employee_id)}: ${
              i.code === 'MISSING_RATE' && data.pay_ready
                ? 'Не задана ставка или схема оплаты должности'
                : (issues[i.code] ?? i.code)
            }`,
          ),
        ),
      );
      if (unresolved) box.append(el('p', '', `Не разобрано отметок: ${unresolved}`));
      breakdown.append(box);
    }
    const rows = lines.map((r) => [
      this.name(r.employee_id),
      hours(r.seconds),
      r.unknown_clock_seconds ? 'Время не указано' : hours(r.night_seconds),
      money(r.base_minor),
      money(r.bonus_minor),
      money(r.total_minor),
    ]);
    const headers = [
      'Сотрудник',
      'Часы',
      'Из них ночные',
      'Базовая оплата',
      'Премии',
      'Предварительно',
    ];
    breakdown.append(
      this.table(headers, rows, 'После подтверждения явок здесь появится расчёт по сотрудникам.'),
    );
    const bar = el('div', 'wf-actions');
    bar.append(
      button('Скачать CSV', () =>
        this.download('начисления', [
          ['Предварительный расчёт, не ведомость выплаты'],
          headers,
          ...rows,
        ]),
      ),
      this.button('Добавить премию', () => this.edit('bonus')),
      this.button(data.period.closed ? 'Переоткрыть табель' : 'Закрыть табель', () =>
        this.edit('period'),
      ),
    );
    breakdown.append(bar, el('h2', '', 'Премии KPI'));
    breakdown.append(
      this.table(
        ['Сотрудник', 'Показатель', 'План / факт', 'Сумма', 'Статус', 'Действия'],
        data.records
          .filter((r) => r.kind === 'bonus' && this.matching(r))
          .map((r) => [
            this.name(r.payload['employee_id']),
            String(r.payload['name']),
            `${r.payload['target']} / ${r.payload['actual']}`,
            money(String(r.payload['amount_minor'])),
            status(r.payload['status']),
            this.recordActions('bonus', r),
          ]),
        'Автоматические KPI не назначены. Можно добавить премию с подтверждённым основанием.',
      ),
    );
  }
  /** «Оплата по должностям» (cloud 099): the pay schemes, in the place of the hourly rates. */
  private schemesSection(root: HTMLElement, data: WorkforceSnapshot) {
    const box = el('section', 'wf-pay-section');
    box.dataset.testid = 'wf-schemes';
    box.append(
      el('h2', '', 'Оплата по должностям'),
      el(
        'p',
        'muted',
        'Схема действует с даты для всех сотрудников должности. Своя почасовая ставка сотрудника важнее схемы. Оклад начисляется по подтверждённым часам к норме месяца, не больше оклада.',
      ),
    );
    const schemes = data.records
      .filter((r) => r.kind === 'pay_scheme' && !r.payload['deleted'])
      .sort(
        (a, b) =>
          this.positionName(a.payload['position_code']).localeCompare(
            this.positionName(b.payload['position_code']),
            'ru',
          ) ||
          String(b.payload['effective_from']).localeCompare(String(a.payload['effective_from'])),
      );
    box.append(
      this.table(
        ['Должность', 'Действует с', 'Оплата', 'Питание', 'Действия'],
        schemes.map((r) => [
          this.positionName(r.payload['position_code']),
          dateText(String(r.payload['effective_from'])),
          schemeText(r.payload),
          mealPolicyText(r.payload),
          this.recordActions('pay_scheme', r),
        ]),
        'Схемы оплаты не заданы. Сотрудник без своей ставки и без схемы должности попадёт в предупреждения.',
      ),
    );
    root.append(box);
  }
  /** «Расчётная ведомость» (cloud 099): accrued, withheld, paid and to pay per person. */
  private statementSection(root: HTMLElement, data: WorkforceSnapshot) {
    const lines = (data.calculation.statement ?? [])
      .filter((l) => !this.employee || l.employee_id === this.employee)
      .sort((a, b) => this.name(a.employee_id).localeCompare(this.name(b.employee_id), 'ru'));
    const box = el('section', 'wf-pay-section');
    box.dataset.testid = 'wf-statement';
    const title = el('h2', '', 'Расчётная ведомость');
    const label = el('span', 'wf-review-label', STATEMENT_NOTE);
    label.dataset.testid = 'wf-statement-review';
    title.append(label);
    box.append(
      title,
      el(
        'p',
        'muted',
        'Начислено: по ставке или схеме должности, утверждённые премии и доплаты. Удержано: питание персонала и удержания ведомости. Выплачено: авансы и выплаты месяца. Налоги и обязательные доплаты не рассчитаны.',
      ),
    );
    const totals = statementTotals(lines);
    const summary = el('div', 'wf-summary');
    for (const [name, amount] of [
      ['Начислено', totals.accrued_minor],
      ['Удержано', totals.withheld_minor],
      ['Выплачено', totals.paid_minor],
      ['К выплате', totals.to_pay_minor],
    ] as const) {
      const cell = el('div');
      cell.append(
        el('span', 'muted', name),
        el('strong', BigInt(amount) < 0n ? 'wf-overpaid' : '', money(amount)),
      );
      summary.append(cell);
    }
    box.append(summary);
    const rows = lines.map((l) => {
      const withheld = el('div');
      withheld.append(el('span', '', money(l.withheld_minor)));
      if (l.meals_minor !== '0') {
        const meals = el('small', 'muted', `питание ${money(l.meals_minor)}`);
        meals.title = mealChecksText(l.meal_checks);
        withheld.append(el('br'), meals);
      }
      const due = el('div');
      due.append(el('strong', overpaid(l) ? 'wf-overpaid' : '', money(l.to_pay_minor)));
      if (overpaid(l)) due.append(el('small', 'wf-overpaid', ' переплата'));
      return [
        this.name(l.employee_id),
        money(l.accrued_minor),
        withheld,
        money(l.paid_minor) + (l.payments ? ` (${l.payments})` : ''),
        due,
        l.status ? status(l.status) : 'Нет строки ведомости',
      ];
    });
    const table = this.table(
      ['Сотрудник', 'Начислено', 'Удержано', 'Выплачено', 'К выплате', 'Статус'],
      rows,
      'За месяц нет начислений, удержаний и выплат.',
    );
    table.classList.add('wf-statement-table');
    box.append(table);
    box.append(
      button('Скачать расчётную ведомость CSV', () =>
        this.download(
          'расчётная-ведомость',
          statementCsv(this.model.month, lines, (id) => this.name(id)),
        ),
      ),
    );
    root.append(box);
  }
  /** «Выплаты» (cloud 099): advances and salary payments of the month; voided, never deleted. */
  private paymentsSection(root: HTMLElement, data: WorkforceSnapshot) {
    const box = el('section', 'wf-pay-section');
    box.dataset.testid = 'wf-payments';
    box.append(
      el('h2', '', 'Выплаты'),
      el(
        'p',
        'muted',
        'Авансы и выплаты зарплаты месяца. Ошибочную выплату аннулируйте с причиной, она останется в списке. Выплата не создаёт расход и движение денег.',
      ),
    );
    if (data.period.closed)
      box.append(
        el('p', 'wf-note', 'Табель месяца закрыт. Выплату можно внести после переоткрытия.'),
      );
    const add = this.button('Добавить выплату', () => this.edit('payment'));
    if (data.period.closed) add.disabled = true;
    box.append(add);
    const payments = data.records
      .filter((r) => r.kind === 'payment' && this.matching(r))
      .sort(
        (a, b) =>
          String(a.payload['date']).localeCompare(String(b.payload['date'])) ||
          a.id.localeCompare(b.id),
      );
    box.append(
      this.table(
        ['Дата', 'Сотрудник', 'Вид', 'Способ', 'Сумма', 'Примечание', 'Статус', 'Действия'],
        payments.map((r) => {
          const p = r.payload;
          const voided = p['status'] === 'voided';
          const actions = el('div', 'wf-row-actions');
          if (!voided) {
            const cancel = this.button('Аннулировать', () => this.edit('payment_void', r));
            cancel.classList.add('wf-delete');
            if (data.period.closed) cancel.disabled = true;
            actions.append(cancel);
          }
          return [
            dateText(String(p['date'])),
            this.name(p['employee_id']),
            PAYMENT_KIND_LABELS[String(p['kind'])] ?? '-',
            PAYMENT_METHOD_LABELS[String(p['method'])] ?? '-',
            el('span', voided ? 'wf-voided' : '', money(String(p['amount_minor']))),
            String(p['note'] || '-'),
            voided ? `Аннулирована: ${p['void_reason']}` : 'Действует',
            actions,
          ];
        }),
        'Выплат за месяц нет.',
      ),
    );
    root.append(box);
  }
  /**
   * «Питание персонала» (cloud 099): the staff meals of the month by «Кому», matched to a card by
   * name or by hand, or «не удерживать». Without the read of the cash desk sales it says so.
   */
  private mealsSection(root: HTMLElement, data: WorkforceSnapshot) {
    const box = el('section', 'wf-pay-section');
    box.dataset.testid = 'wf-meals';
    box.append(el('h2', '', 'Питание персонала'));
    const meals = data.calculation.meals;
    if (!data.meals_ready || !meals) {
      box.append(
        el(
          'p',
          'wf-note',
          'Продажи кассы «Питание персонала» в облаке недоступны. Удержания за питание не считаются.',
        ),
      );
      root.append(box);
      return;
    }
    box.append(
      el(
        'p',
        'muted',
        'Продажи «Питание персонала» за месяц по полю «Кому», за вычетом возвратов. Совпадение с ФИО карточки сопоставляется само. Сколько удержать, задаёт правило питания в схеме должности.',
      ),
    );
    const groups = meals.groups.filter((g) => !this.employee || g.employee_id === this.employee);
    if (!this.employee && meals.unresolved) {
      const alert = el(
        'p',
        'wf-alert',
        `Не сопоставлено: ${meals.unresolved}. Выберите сотрудника или «Не удерживать».`,
      );
      alert.dataset.testid = 'wf-meals-unresolved';
      box.append(alert);
    }
    const people = data.employees
      .filter((e) => !e.payload.deleted && e.payload.active !== false)
      .map((e) => ({ value: e.id, label: e.payload.name }));
    const closed = data.period.closed;
    box.append(
      this.table(
        ['Кому', 'Чеки', 'Сумма', 'Сопоставление', 'Сотрудник'],
        groups.map((g) => {
          const checks = el('span', '', String(g.checks.length));
          checks.title = mealChecksText(g.checks);
          const cell = el('div', 'wf-meal-match');
          const current = g.match === 'skip' ? MEAL_SKIP : (g.employee_id ?? '');
          const choice = select(
            'Сотрудник',
            current,
            [
              { value: '', label: 'Выберите сотрудника' },
              ...people,
              ...(g.employee_id && !people.some((p) => p.value === g.employee_id)
                ? [{ value: g.employee_id, label: this.name(g.employee_id) }]
                : []),
              { value: MEAL_SKIP, label: 'Не удерживать' },
            ],
            (value) => void this.saveMealMatch(g.beneficiary, g.match_id, value),
          );
          const input = choice.querySelector('select')!;
          input.setAttribute('aria-label', `Сотрудник для «${g.texts[0] ?? 'Не указано'}»`);
          input.disabled = !this.model.writable || closed;
          cell.append(choice);
          if (g.match_id) {
            const reset = this.button('Сбросить', () => void this.resetMealMatch(g.match_id!));
            if (closed) reset.disabled = true;
            cell.append(reset);
          }
          return [
            g.texts.join(', ') || 'Не указано',
            checks,
            money(g.total_minor),
            MEAL_MATCH_LABELS[g.match] ?? g.match,
            cell,
          ];
        }),
        'За месяц продаж «Питание персонала» нет.',
      ),
    );
    root.append(box);
  }
  private async saveMealMatch(beneficiary: string, matchId: string | null, choice: string) {
    try {
      const payload = mealMatchPayload(this.model.month, beneficiary, choice);
      const record = matchId ? this.model.data?.records.find((r) => r.id === matchId) : null;
      await this.model.send(
        {
          type: 'save',
          kind: 'meal_match',
          id: record?.id ?? crypto.randomUUID(),
          expected_revision: record?.revision ?? 0,
          payload,
        },
        'Сопоставление питания персонала',
      );
    } catch (e) {
      this.model.error = e instanceof Error ? e.message : 'Проверьте выбор.';
      this.changed();
    }
  }
  private async resetMealMatch(matchId: string) {
    const record = this.model.data?.records.find((r) => r.id === matchId);
    if (!record) return;
    await this.model.send(
      { type: 'delete', kind: 'meal_match', id: record.id, expected_revision: record.revision },
      'Сброс сопоставления питания персонала',
    );
  }
  private monthGrid(
    root: HTMLElement,
    records: WorkRecord[],
    placement: AssignmentRange | null | undefined = null,
  ) {
    const month = this.model.month;
    const count = new Date(
      Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0),
    ).getUTCDate();
    const days = Array.from(
      { length: count },
      (_, i) => month.slice(0, 8) + String(i + 1).padStart(2, '0'),
    );
    const people = this.model.data!.employees.filter(
      (e) => !e.payload.deleted && (!this.employee || e.id === this.employee),
    );
    const totals = new Map<string, number>();
    const rows = people.map((e) => {
      const title = el('div', 'wf-person');
      title.append(
        el('strong', '', e.payload.name),
        el('small', 'muted', e.payload.position ?? status(e.payload.role)),
      );
      let sum = 0,
        shifts = 0;
      const cells = days.map((date) => {
        const entries = records.filter(
          (r) =>
            r.payload['employee_id'] === e.id &&
            (this.tab === 'plan'
              ? localDateTime(String(r.payload['start'])).slice(0, 10)
              : r.payload['date']) === date &&
            !['cancelled', 'voided'].includes(String(r.payload['status'])),
        );
        const duration = entries.reduce(
          (n, r) =>
            n +
            (this.tab === 'plan'
              ? Date.parse(String(r.payload['end'])) -
                Date.parse(String(r.payload['start'])) -
                Number(r.payload['unpaid_break_minutes']) * 60000
              : Number(
                  r.payload['paid_duration_ms'] ??
                    intervalSeconds(r.payload['intervals'] as { start: string; end: string }[]) *
                      1000,
                )),
          0,
        );
        sum += duration;
        if (duration) shifts++;
        const b = button(
          entries.length
            ? duration
              ? decimalHours(duration)
              : status(entries[0]!.payload['attendance'])
            : '+',
          () => {
            this.day = date;
            this.edit(this.tab, entries[0]);
            if (this.form) {
              this.form.values['employee_id'] = e.id;
              this.form.values['date'] = date;
              this.changed();
            }
          },
          'wf-day-cell',
        );
        b.disabled = !this.model.writable || this.model.data!.period.closed;
        // Step 5: the stations of the day from «Расстановка», in the label and the hint.
        const strip = placement ? stationStrip(placement, e.id, date) : '';
        b.setAttribute(
          'aria-label',
          `${e.payload.name}, ${dateText(date)}: ${entries.length ? decimalHours(duration) + ' ч' : 'нет записи'}${strip ? '. Станции: ' + strip : ''}`,
        );
        b.title =
          (entries.map((r) => status(r.payload['status'])).join(', ') || 'Добавить запись') +
          (strip ? `\nСтанции: ${strip}` : '');
        if (strip) b.classList.add('wf-placed');
        if (entries.some((r) => r.payload['status'] === 'draft')) {
          b.classList.add('wf-draft');
          b.append(el('span', 'wf-cell-note', 'черн.'));
        }
        if (entries.length > 1) b.append(el('span', 'wf-cell-note', `${entries.length} смены`));
        return b;
      });
      totals.set(e.id, sum);
      return [title, ...cells, decimalHours(sum), String(shifts)];
    });
    root.append(
      el(
        'p',
        'muted',
        `Нажмите на день сотрудника, чтобы внести или исправить запись. Всего: ${decimalHours([...totals.values()].reduce((a, b) => a + b, 0))} ч. Часы в десятичном формате. В итог входят черновики; начисления используют только подтверждённый факт.`,
      ),
    );
    const table = this.table(
      ['Сотрудник', ...days.map((d) => d.slice(8)), 'Часы', 'Дни'],
      rows,
      'Добавьте сотрудника, чтобы вести месячный табель.',
    );
    table.classList.add('wf-month-grid');
    root.append(table);
    root.append(
      button('Скачать CSV', () =>
        this.download(this.tab, [
          ['Сотрудник', ...days.map((d) => d.slice(8)), 'Часы', 'Дни'],
          ...rows.map((r, i) => [
            people[i]!.payload.name,
            ...r
              .slice(1)
              .map((x) =>
                typeof x === 'string' ? x : x.textContent === '+' ? '' : (x.textContent ?? ''),
              ),
          ]),
        ]),
      ),
    );
  }
  private payrollTable(root: HTMLElement) {
    const data = this.model.data!;
    root.append(
      el('h2', '', 'Ведомость начислений'),
      el(
        'p',
        'muted',
        'База, доплаты, авансы и удержания по каждому сотруднику. Исходные суммы Excel сохранены для сверки. Подтверждение ведомости не отправляет деньги и не рассчитывает налоги.',
      ),
    );
    const payroll = (data.calculation.payroll ?? [])
      .filter((p) => !this.employee || p.employee_id === this.employee)
      .sort((a, b) => this.name(a.employee_id).localeCompare(this.name(b.employee_id), 'ru'));
    const summary = el('div', 'wf-summary wf-payroll-summary');
    const sum = (
      key: 'base_minor' | 'bonus_minor' | 'additions_minor' | 'deductions_minor' | 'total_minor',
    ) => payroll.reduce((n, p) => n + BigInt(p[key]), 0n);
    for (const [label, amount] of [
      ['Начислено', sum('base_minor') + sum('bonus_minor') + sum('additions_minor')],
      ['Авансы и удержания', sum('deductions_minor')],
      ['Остаток по ведомости', sum('total_minor')],
    ] as const) {
      const cell = el('div');
      cell.append(el('span', 'muted', label), el('strong', '', money(String(amount))));
      summary.append(cell);
    }
    root.append(summary);
    const rows = payroll.map((p) => {
      const record = data.records.find((r) => r.id === p.id)!;
      const source = record.payload['source'] as
        | {
            sheet: string;
            row: number;
            cells: { cell: string; label: string; value: string; formula: string }[];
            issues: string[];
          }
        | undefined;
      const details = el('details');
      details.append(el('summary', '', 'Исходные данные'));
      if (source) {
        details.append(el('p', 'muted', `${source.sheet}, строка ${source.row}`));
        source.issues.forEach((issue) => details.append(el('p', 'wf-alert', issue)));
        details.append(
          this.table(
            ['Ячейка', 'Поле', 'Значение', 'Формула'],
            source.cells.map((c) => [c.cell, c.label, c.value, c.formula || '-']),
            'Нет исходных полей',
          ),
        );
      } else details.append(el('p', '', 'Введено в кабинете'));
      const total = el('div');
      total.append(el('strong', '', money(p.total_minor)));
      if (p.source_net_minor !== null && p.total_minor !== p.source_net_minor)
        total.append(el('small', 'wf-difference', `В Excel: ${money(p.source_net_minor)}`));
      return [
        this.name(p.employee_id),
        money(p.base_minor),
        money(String(BigInt(p.additions_minor) + BigInt(p.bonus_minor))),
        money(p.deductions_minor),
        total,
        status(p.status),
        this.recordActions('payroll', record),
        details,
      ];
    });
    const worksheet = this.table(
      [
        'Сотрудник',
        'База',
        'Доплаты / KPI',
        'Удержано / аванс',
        'Остаток по ведомости',
        'Статус',
        'Действия',
        'Сверка',
      ],
      rows,
      'Ведомость ещё не создана. Добавьте начисление сотруднику.',
    );
    worksheet.classList.add('wf-payroll-table');
    root.append(worksheet);
    const actions = el('div', 'wf-actions');
    actions.append(
      this.button(
        'Сформировать по табелю',
        () => {
          void this.model.send(
            { type: 'generate_payroll', month: this.model.month },
            'Формирование ведомости по подтверждённому табелю',
          );
        },
        true,
      ),
      this.button('Добавить вручную', () => this.edit('payroll')),
    );
    actions.append(
      button('Скачать ведомость CSV', () =>
        this.download('ведомость', [
          ['Сотрудник', 'База', 'Доплаты / KPI', 'Авансы / удержания', 'Остаток', 'Статус'],
          ...payroll.map((p) => [
            this.name(p.employee_id),
            money(p.base_minor),
            money(String(BigInt(p.additions_minor) + BigInt(p.bonus_minor))),
            money(p.deductions_minor),
            money(p.total_minor),
            status(p.status),
          ]),
        ]),
      ),
    );
    root.append(actions);
  }
  private edit(kind: string, record?: WorkRecord | EmployeeRecord, duplicate = false) {
    const p = (record?.payload ?? {}) as Data;
    const values: Record<string, string> = {};
    for (const [k, v] of Object.entries(p)) if (typeof v !== 'object') values[k] = String(v);
    values['employee_id'] ??=
      this.employee ||
      this.model.data?.employees.find((e) => e.payload.active)?.id ||
      this.model.data?.employees.find((e) => !e.payload.deleted)?.id ||
      '';
    values['date'] ??= this.day;
    values['effective_date'] ??= today();
    values['status'] ??= 'draft';
    values['attendance'] ??= 'worked';
    values['reason'] = '';
    values['role'] ??= 'cook';
    values['employment_status'] ??= p['active'] === false ? 'inactive' : 'working';
    if (kind === 'employee' && this.positions().list) {
      values['extra_position_codes'] = extraCodes(p).join(',');
      values['pos_access'] ??= 'none';
    }
    if (kind === 'plan') {
      values['start'] = p['start'] ? localDateTime(String(p['start'])) : this.day + 'T09:00';
      values['end'] = p['end'] ? localDateTime(String(p['end'])) : this.day + 'T18:00';
      if (duplicate) {
        for (const k of ['start', 'end'])
          values[k] = addDays(values[k]!.slice(0, 10), 7) + values[k]!.slice(10);
        values['status'] = 'draft';
      }
    }
    if (kind === 'time') {
      values['entry_mode'] =
        p['paid_duration_ms'] !== undefined || !record ? 'duration' : 'intervals';
      values['paid_hours'] =
        p['paid_duration_ms'] !== undefined ? String(Number(p['paid_duration_ms']) / 3600000) : '';
      values['intervals'] =
        (p['intervals'] as { start: string; end: string }[] | undefined)
          ?.map((s) => `${localDateTime(s.start).slice(11)}-${localDateTime(s.end).slice(11)}`)
          .join('\n') ?? '';
    }
    if (kind === 'pay_scheme') {
      values['type'] ??= 'hourly';
      values['meal_policy'] ??= 'free';
      values['effective_from'] ??= today();
      values['position_code'] ??= this.schemePositions('')[0]?.value ?? '';
    }
    if (kind === 'payment') {
      const month = this.model.month.slice(0, 7);
      const next = new Date(this.model.month + 'T12:00:00Z');
      next.setUTCMonth(next.getUTCMonth() + 1);
      const last = addDays(next.toISOString().slice(0, 10), -1);
      values['date'] = today().slice(0, 7) === month || last > today() ? today() : last;
      values['kind'] = 'advance';
      values['method'] = 'cash';
      values['note'] = '';
    }
    if (kind === 'payment_void') values['previous'] = JSON.stringify(p);
    if (kind === 'payroll') {
      values['base_override_minor'] =
        p['base_override_minor'] == null ? '' : String(Number(p['base_override_minor']) / 100);
      values['items'] = JSON.stringify(p['items'] ?? []);
    }
    for (const k of ['hourly_minor', 'amount_minor', 'meal_limit_minor'])
      if (p[k] !== undefined) values[k] = String(Number(p[k]) / 100);
    this.form = {
      kind,
      id: duplicate ? '' : (record?.id ?? ''),
      revision: duplicate ? 0 : (record?.revision ?? 0),
      values,
      active: p['active'] !== false,
    };
    this.formError = '';
    this.changed();
    this.focusEditor();
  }
  /**
   * «Явки с кассы» (cloud 098): the marks of the month not yet in an approved entry, proposed as
   * intervals («с кассы» or «с устройства»), and the marks of cash desk accounts that are no card.
   */
  private marksSection(root: HTMLElement, data: WorkforceSnapshot) {
    const proposals = attendanceProposals(data.events ?? [], data.records, this.model.month).filter(
      (p) => !this.employee || p.employee_id === this.employee,
    );
    const unknown = this.employee ? [] : (data.pos_unknown_marks ?? []);
    if (!proposals.length && !unknown.length) return;
    const box = el('section', 'wf-marks');
    box.dataset.testid = 'wf-marks';
    if (proposals.length)
      box.append(
        el('h2', '', 'Отметки для проверки'),
        el(
          'p',
          'muted',
          'Отметки с кассы и устройства предлагают оплачиваемый интервал. Подтвердите его или исправьте с причиной.',
        ),
        this.table(
          ['Дата', 'Сотрудник', 'Отметки', 'Предложение', 'Действия'],
          proposals.map((p) => {
            const actions = el('div', 'wf-row-actions');
            actions.append(
              this.button(
                p.intervals.length ? 'Подтвердить' : 'Внести явку',
                () => this.fromMarks(p),
                p.intervals.length > 0,
              ),
            );
            return [
              dateText(p.date),
              this.name(p.employee_id),
              markLine(p),
              p.issue
                ? MARK_ISSUES[p.issue]
                : `${p.intervals.map((s) => `${markTime(s.start, p.date)} - ${markTime(s.end, p.date)}`).join(', ')}, ${hours(intervalSeconds(p.intervals))}`,
              actions,
            ];
          }),
          '',
        ),
      );
    if (unknown.length) {
      box.append(
        el('h3', '', 'Неизвестные сотрудники кассы'),
        el(
          'p',
          'muted',
          'Учётная запись кассы не связана с карточкой сотрудника. Внесите явку нужному сотруднику вручную.',
        ),
        this.table(
          ['Когда', 'Отметка', 'Сотрудник кассы'],
          unknown.map((m) => [
            almatyDateTime(m.occurred_at),
            `${MARK_DIRECTIONS[m.direction]}, с кассы${m.closed_by_staff_id ? ', закрыл менеджер смены' : ''}`,
            `Неизвестный сотрудник кассы, код ${m.staff_id.slice(0, 8)}`,
          ]),
          '',
        ),
      );
      if (data.pos_unknown_truncated)
        box.append(el('p', 'wf-note', 'Показаны первые 500 таких отметок месяца.'));
    }
    root.append(box);
  }
  /** The time entry of a proposal: a new one, or the entry of that day with the marks added. */
  private fromMarks(p: MarkProposal) {
    const existing = p.existing
      ? this.model.data?.records.find((r) => r.id === p.existing)
      : undefined;
    this.edit('time', existing);
    const f = this.form!,
      v = f.values;
    const before = (existing?.payload['intervals'] as { start: string; end: string }[]) ?? [];
    const intervals = [...before, ...p.intervals].sort(
      (a, b) => Date.parse(a.start) - Date.parse(b.start),
    );
    v['employee_id'] = p.employee_id;
    v['date'] = p.date;
    v['entry_mode'] = 'intervals';
    v['attendance'] = 'worked';
    v['status'] = p.intervals.length ? 'approved' : 'draft';
    v['intervals'] = intervalsText(intervals);
    if ((v['note'] ?? '').trim().length < 3)
      v['note'] = p.source === POS_SOURCE ? 'По отметкам с кассы' : 'По отметкам устройства';
    f.marks = {
      ids: [
        ...new Set([
          ...((existing?.payload['source_event_ids'] as string[] | undefined) ?? []),
          ...p.events.map((e) => e.id),
        ]),
      ],
      intervals,
      text: v['intervals'],
      date: p.date,
    };
    this.changed();
  }
  /** Lane bo-ui step 6: «Должность», «Доп. станции», «Доступ к кассе» of the card. */
  private positionFields(controls: HTMLElement, list: StaffPositions, v: Record<string, string>) {
    const current = v['position_code'] ?? '';
    const extra = (v['extra_position_codes'] ?? '').split(',').filter(Boolean);
    const choices = selectablePositions(list, [current, ...extra]);
    const position = select(
      'Должность',
      current,
      [
        { value: '', label: 'Не выбрана' },
        ...choices.map((p) => ({
          value: p.code,
          label:
            p.label +
            (p.station ? ` (станция ${p.station})` : '') +
            (p.active ? '' : ' - выключена'),
        })),
      ],
      (value) => {
        v['position_code'] = value;
        // A new position brings its default cashier access until the person picks one.
        if (value && v['pos_access_set'] !== 'true') v['pos_access'] = defaultAccess(list, value);
        v['extra_position_codes'] = (v['extra_position_codes'] ?? '')
          .split(',')
          .filter((c) => c && c !== value)
          .join(',');
        this.changed();
      },
      'wf-position',
    );
    position.querySelector('select')!.setAttribute('aria-label', 'Должность');
    controls.append(position);
    const box = el('fieldset', 'wf-extra');
    box.dataset.testid = 'wf-extra';
    box.append(el('legend', '', `Доп. станции (до ${MAX_EXTRA_POSITIONS})`));
    for (const p of choices.filter((c) => c.code !== current))
      box.append(
        check(
          p.label,
          extra.includes(p.code),
          (on) => {
            const now = (v['extra_position_codes'] ?? '').split(',').filter(Boolean);
            v['extra_position_codes'] = (
              on ? [...new Set([...now, p.code])] : now.filter((c) => c !== p.code)
            ).join(',');
          },
          'wf-extra-' + p.code,
        ),
      );
    controls.append(box);
    const access = select(
      'Доступ к кассе',
      v['pos_access'] ?? 'none',
      Object.entries(POS_ACCESS_LABELS).map(([value, label]) => ({ value, label })),
      (value) => {
        v['pos_access'] = value;
        v['pos_access_set'] = 'true';
      },
      'wf-pos-access',
    );
    access.querySelector('select')!.setAttribute('aria-label', 'Доступ к кассе');
    controls.append(
      access,
      el(
        'p',
        'wf-note',
        'Кассир и начальник смены входят на кассу по личному PIN. Экраны кухни - общим входом кухни. Доступ на кассе появится после выгрузки состава и запуска скриптов на сервере точки.',
      ),
    );
  }
  /** «Выгрузить состав для кассы»: the roster file for scripts/staff-roster-apply.mjs. */
  private async downloadRoster() {
    try {
      const roster = await this.positions().roster();
      const a = el('a');
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(roster, null, 2) + '\n'], { type: 'application/json' }),
      );
      a.href = url;
      a.download = rosterFileName(String(roster['generated_at'] ?? new Date().toISOString()));
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.rosterNote =
        rosterSummary(roster) +
        ' Передайте файл оператору точки: staff-roster-apply.mjs, затем staff-pin-batch.mjs.';
    } catch {
      this.rosterNote = 'Состав не выгрузился. Проверьте связь и повторите.';
    }
    this.changed();
  }
  /** The branch list of positions: rename, default access, station, on/off, new positions. */
  private positionsEditor(root: HTMLElement, list: StaffPositions) {
    const rows = this.positionsForm!;
    const box = el('section', 'wf-editor wf-positions-editor');
    box.dataset.testid = 'wf-positions-editor';
    box.append(
      el('h2', '', 'Должности точки'),
      el(
        'p',
        'muted',
        `Версия ${list.version}. Должность нельзя удалить: её можно выключить, у сотрудников она останется.`,
      ),
    );
    if (this.positionsError) {
      const e = el('p', 'wf-alert', this.positionsError);
      e.setAttribute('role', 'alert');
      box.append(e);
    }
    rows.forEach((p, i) => {
      const row = el('div', 'wf-actions wf-position-row');
      row.append(
        field(
          'Должность',
          p.label,
          (value) => {
            p.label = value;
          },
          { id: 'wf-position-label-' + i, max: 60 },
        ),
        select(
          'Станция',
          p.station === null ? '' : String(p.station),
          [
            { value: '', label: 'Без станции' },
            ...Array.from({ length: 9 }, (_, n) => ({
              value: String(n + 1),
              label: String(n + 1),
            })),
          ],
          (value) => {
            p.station = value ? Number(value) : null;
          },
        ),
        select(
          'Доступ к кассе',
          p.pos_access,
          Object.entries(POS_ACCESS_LABELS).map(([value, label]) => ({ value, label })),
          (value) => {
            p.pos_access = value as StaffPosition['pos_access'];
          },
        ),
        check(
          'Действует',
          p.active,
          (on) => {
            p.active = on;
          },
          'wf-position-active-' + i,
        ),
      );
      box.append(row);
    });
    const add = button('Добавить должность', () => {
      rows.push({
        code: newPositionCode(rows),
        label: '',
        station: null,
        kds: [],
        pos_access: 'none',
        active: true,
      });
      this.changed();
    });
    add.dataset.testid = 'wf-position-add';
    box.append(
      add,
      field(
        'Причина изменения',
        this.positionsReason,
        (value) => {
          this.positionsReason = value;
        },
        { id: 'wf-positions-reason', max: 500, required: true },
      ),
    );
    const actions = el('div', 'wf-actions');
    const save = button(
      'Сохранить список',
      () =>
        void (async () => {
          if (rows.some((p) => !p.label.trim())) {
            this.positionsError = 'У каждой должности должно быть название.';
            this.changed();
            return;
          }
          if (this.positionsReason.trim().length < 3) {
            this.positionsError = 'Укажите причину: минимум 3 символа.';
            this.changed();
            return;
          }
          const failed = await this.positions().savePositions(
            {
              type: 'staff_positions_save',
              positions: rows.map((p) => ({ ...p, label: p.label.trim() })),
              expected_version: list.version,
            },
            this.positionsReason,
          );
          if (failed) this.positionsError = failed;
          else {
            this.positionsForm = null;
            this.positionsError = '';
          }
          this.changed();
        })(),
      'button primary',
    );
    save.dataset.testid = 'wf-positions-save';
    actions.append(
      save,
      button('Отмена', () => {
        this.positionsForm = null;
        this.positionsError = '';
        this.changed();
      }),
    );
    box.append(actions);
    root.append(box);
  }
  /** The fields of a pay scheme: position, type, amount, norm, meal rule, date. */
  private schemeFields(controls: HTMLElement, f: Form) {
    const v = f.values;
    const position = select(
      'Должность',
      v['position_code'] ?? '',
      [
        { value: '', label: 'Выберите должность' },
        ...this.schemePositions(v['position_code'] ?? ''),
      ],
      (value) => {
        v['position_code'] = value;
      },
      'wf-scheme-position',
    );
    const positionSelect = position.querySelector('select')!;
    positionSelect.setAttribute('aria-label', 'Должность');
    positionSelect.disabled = Boolean(f.id);
    const type = select(
      'Тип оплаты',
      v['type'] ?? 'hourly',
      Object.entries(PAY_TYPE_LABELS).map(([value, label]) => ({ value, label })),
      (value) => {
        v['type'] = value;
        this.changed();
      },
      'wf-scheme-type',
    );
    type.querySelector('select')!.setAttribute('aria-label', 'Тип оплаты');
    controls.append(position, type);
    controls.append(
      field(
        v['type'] === 'salary'
          ? 'Оклад за месяц, ₸'
          : v['type'] === 'shift'
            ? 'За смену, ₸'
            : 'За час, ₸',
        v['amount_minor'] ?? '',
        (value) => {
          v['amount_minor'] = value;
        },
        { id: 'wf-scheme-amount', required: true, max: 20 },
      ),
    );
    if (v['type'] === 'salary')
      controls.append(
        field(
          'Норма часов в месяце',
          v['norm_hours'] ?? '',
          (value) => {
            v['norm_hours'] = value;
          },
          {
            id: 'wf-scheme-norm',
            required: true,
            max: 3,
            hint: 'Оклад делится на норму: за меньшее число подтверждённых часов - пропорционально, переработка сама не начисляется.',
          },
        ),
      );
    const policy = select(
      'Питание персонала',
      v['meal_policy'] ?? 'free',
      Object.entries(MEAL_POLICY_LABELS).map(([value, label]) => ({ value, label })),
      (value) => {
        v['meal_policy'] = value;
        this.changed();
      },
      'wf-scheme-meal',
    );
    policy.querySelector('select')!.setAttribute('aria-label', 'Питание персонала');
    controls.append(policy);
    if (v['meal_policy'] === 'over_limit')
      controls.append(
        field(
          'Лимит питания за смену, ₸',
          v['meal_limit_minor'] ?? '',
          (value) => {
            v['meal_limit_minor'] = value;
          },
          { id: 'wf-scheme-limit', required: true, max: 20 },
        ),
      );
    controls.append(
      field(
        'Действует с',
        v['effective_from'] ?? '',
        (value) => {
          v['effective_from'] = value;
        },
        { id: 'wf-scheme-from', type: 'date', required: true, readonly: Boolean(f.id) },
      ),
    );
  }
  private editor(root: HTMLElement) {
    const f = this.form!,
      v = f.values,
      box = el('form', 'wf-editor');
    const titles: Record<string, string> = {
      delete: 'Удалить запись?',
      plan: 'Смена в графике',
      time: 'Фактическая явка',
      rate: 'Почасовая ставка',
      bonus: 'Премия KPI',
      payroll: 'Начисление за месяц',
      employee: 'Карточка сотрудника',
      pay_scheme: 'Схема оплаты должности',
      payment: 'Выплата',
      payment_void: 'Аннулировать выплату?',
      period: this.model.data!.period.closed ? 'Переоткрыть табель' : 'Закрыть табель',
    };
    box.append(el('h2', '', titles[f.kind]));
    if (this.formError) {
      const e = el('p', 'wf-alert', this.formError);
      e.setAttribute('role', 'alert');
      box.append(e);
    }
    const controls = grid();
    const input = (name: string, label: string, type = 'text', required = true) =>
      controls.append(
        field(
          label,
          v[name] ?? '',
          (s) => {
            v[name] = s;
          },
          { type, required, max: 500 },
        ),
      );
    const choice = (name: string, label: string, choices: string[]) => {
      const control = select(
        label,
        v[name] ?? choices[0]!,
        choices.map((s) => ({ value: s, label: status(s) })),
        (s) => {
          v[name] = s;
        },
      );
      control.querySelector('select')!.setAttribute('aria-label', label);
      controls.append(control);
    };
    if (f.kind === 'delete')
      controls.append(
        el(
          'p',
          'wf-note',
          `${v['name']}. Запись исчезнет из рабочих списков и расчётов. Автор, причина и прежние данные останутся в истории. ${v['target_kind'] === 'employee' ? 'Сначала удалите ошибочные графики, явки, ставки и премии этого сотрудника. Сотрудника с кассовыми сменами или отметками устройства можно только сделать неактивным.' : 'Закрытый табель сначала нужно переоткрыть.'}`,
        ),
      );
    if (!['employee', 'period', 'delete', 'pay_scheme', 'payment_void'].includes(f.kind))
      controls.append(
        select(
          'Сотрудник',
          v['employee_id']!,
          this.model
            .data!.employees.filter((e) => !e.payload.deleted)
            .map((e) => ({ value: e.id, label: e.payload.name })),
          (s) => {
            v['employee_id'] = s;
          },
        ),
      );
    if (f.id && !['employee', 'delete', 'period', 'pay_scheme', 'payment_void'].includes(f.kind))
      controls.querySelector('select')!.disabled = true;
    if (f.kind === 'pay_scheme') this.schemeFields(controls, f);
    if (f.kind === 'payment') {
      input('date', 'Дата выплаты', 'date');
      const kind = select(
        'Вид выплаты',
        v['kind'] ?? 'advance',
        Object.entries(PAYMENT_KIND_LABELS).map(([value, label]) => ({ value, label })),
        (value) => {
          v['kind'] = value;
        },
      );
      kind.querySelector('select')!.setAttribute('aria-label', 'Вид выплаты');
      const method = select(
        'Способ',
        v['method'] ?? 'cash',
        Object.entries(PAYMENT_METHOD_LABELS).map(([value, label]) => ({ value, label })),
        (value) => {
          v['method'] = value;
        },
      );
      method.querySelector('select')!.setAttribute('aria-label', 'Способ');
      controls.append(kind, method);
      input('amount_minor', 'Сумма, ₸');
      input('note', 'Примечание', 'text', false);
      controls.append(
        el(
          'p',
          'wf-note',
          'Выплата уменьшает сумму к выплате в расчётной ведомости месяца. Расход и движение денег не создаются.',
        ),
      );
    }
    if (f.kind === 'payment_void') {
      const prev = JSON.parse(v['previous'] ?? '{}') as Data;
      controls.append(
        el(
          'p',
          'wf-note',
          `${this.name(prev['employee_id'])}, ${dateText(String(prev['date'] ?? ''))}, ${PAYMENT_KIND_LABELS[String(prev['kind'])] ?? ''} ${money(String(prev['amount_minor'] ?? '0'))}. Выплата останется в списке как аннулированная и перестанет учитываться.`,
        ),
      );
    }
    if (f.kind === 'plan') {
      input('start', 'Начало (Алматы)', 'datetime-local');
      input('end', 'Конец (Алматы)', 'datetime-local');
      const positions = [
        ...new Set([
          ...['manager', 'cashier', 'cook', 'assembler'].map((role) => labels[role]!),
          ...this.model.data!.employees.map((e) => e.payload.position ?? ''),
          ...this.model
            .data!.records.filter((record) => record.kind === 'plan')
            .map((record) => String(record.payload['position'] ?? '')),
          v['position'] ?? '',
        ]),
      ].filter(Boolean);
      const position = select(
        'Должность на смене',
        v['position'] ?? '',
        [
          { value: '', label: 'Выберите должность' },
          ...positions.map((value) => ({ value, label: value })),
        ],
        (value) => {
          v['position'] = value;
        },
      );
      position.querySelector('select')!.required = true;
      position.querySelector('select')!.setAttribute('aria-label', 'Должность на смене');
      controls.append(position);
      v['unpaid_break_minutes'] ??= '0';
      input('unpaid_break_minutes', 'План неоплачиваемого перерыва, мин', 'number');
      choice('status', 'Статус', ['draft', 'published', 'cancelled']);
    }
    if (f.kind === 'time') {
      input('date', 'Дата явки', 'date');
      choice('attendance', 'Тип явки', ['worked', 'day_off', 'absence', 'leave', 'sick']);
      const mode = select(
        'Способ ввода',
        v['entry_mode'] ?? 'duration',
        [
          { value: 'duration', label: 'Количество часов за день' },
          { value: 'intervals', label: 'Время прихода и ухода' },
        ],
        (value) => {
          v['entry_mode'] = value;
          this.changed();
        },
      );
      mode.querySelector('select')!.setAttribute('aria-label', 'Способ ввода');
      controls.append(mode);
      if (v['entry_mode'] === 'duration') {
        controls.append(
          field(
            'Отработано часов',
            v['paid_hours'] ?? '',
            (value) => {
              v['paid_hours'] = value;
            },
            {
              hint: 'Десятичные часы: 8,5 = 8 ч 30 мин. До трёх знаков после запятой. Для отсутствия оставьте пустым.',
            },
          ),
        );
      } else
        controls.append(
          field(
            'Оплачиваемые интервалы',
            v['intervals'] ?? '',
            (s) => {
              v['intervals'] = s;
            },
            {
              multiline: true,
              hint: 'По одному на строку: 09:00-12:00 и 12:30-18:00. Для отсутствия оставьте пустым. Конец раньше начала означает следующий день.',
            },
          ),
        );
      choice('status', 'Подтверждение', ['draft', 'approved', 'voided']);
      input('note', 'Примечание / основание явки');
    }
    if (f.kind === 'rate') {
      input('effective_date', 'Действует с', 'date');
      if (f.id) controls.querySelectorAll('input')[0]!.readOnly = true;
      input('hourly_minor', 'Ставка за час, ₸');
      input('valid_until', 'Действует по (необязательно)', 'date', false);
    }
    if (f.kind === 'bonus') {
      input('name', 'Показатель KPI');
      input('target', 'План');
      input('actual', 'Факт');
      input('evidence', 'Основание премии');
      input('amount_minor', 'Премия, ₸');
      choice('status', 'Подтверждение', ['draft', 'approved', 'voided']);
      controls.append(el('p', 'muted', `Месяц: ${this.model.month.slice(0, 7)}`));
    }
    if (f.kind === 'payroll') {
      controls.append(
        el(
          'p',
          'wf-note',
          'Пустая база - автоматический расчёт по подтверждённым часам и ставкам. Явная сумма заменяет только базу. Премии KPI учитываются отдельно. Запись не создаёт выплату.',
        ),
      );
      input('base_override_minor', 'База вручную, ₸ (необязательно)', 'text', false);
      input('note', 'Основание расчёта');
      choice('status', 'Подтверждение', ['draft', 'approved', 'voided']);
      const items = JSON.parse(v['items'] ?? '[]') as {
        name: string;
        effect: string;
        amount_minor: string;
      }[];
      const list = el('div', 'wf-pay-items');
      const sync = () => {
        v['items'] = JSON.stringify(items);
      };
      items.forEach((item, index) => {
        const row = el('div', 'wf-pay-item');
        row.append(
          field('Статья', item.name, (value) => {
            item.name = value;
            sync();
          }),
          select(
            'Вид',
            item.effect,
            [
              { value: 'addition', label: 'Доплата' },
              { value: 'deduction', label: 'Удержание / аванс' },
            ],
            (value) => {
              item.effect = value;
              sync();
            },
          ),
          field('Сумма, ₸', String(Number(item.amount_minor) / 100), (value) => {
            try {
              item.amount_minor = minor(value);
              sync();
            } catch {
              item.amount_minor = 'invalid';
              sync();
            }
          }),
        );
        row.append(
          button('Убрать', () => {
            items.splice(index, 1);
            sync();
            this.changed();
          }),
        );
        list.append(row);
      });
      list.append(
        button('Добавить статью', () => {
          items.push({ name: '', effect: 'deduction', amount_minor: '0' });
          sync();
          this.changed();
        }),
      );
      controls.append(list);
    }
    if (f.kind === 'employee') {
      input('name', 'Имя сотрудника');
      choice('role', 'Роль', ['cook', 'cashier', 'assembler', 'manager', 'staff']);
      const hooks = this.positions();
      if (hooks.list && hooks.may) this.positionFields(controls, hooks.list, v);
      else input('position', 'Должность', 'text', false);
      input('note', 'Примечание', 'text', false);
      choice('employment_status', 'Текущий статус', ['working', 'inactive', 'unknown']);
    }
    if (f.kind === 'period')
      controls.append(
        el(
          'p',
          'wf-note',
          this.model.data!.period.closed
            ? 'После переоткрытия можно исправить табель. Предыдущий снимок и причина останутся в истории.'
            : 'Закрытие фиксирует подтверждённый табель и базовый расчёт за месяц. Оно не создаёт выплату зарплаты.',
        ),
      );
    input(
      'reason',
      f.kind === 'delete'
        ? 'Причина удаления'
        : f.kind === 'payment_void'
          ? 'Причина аннулирования'
          : 'Причина добавления или изменения',
    );
    box.append(controls);
    const actions = el('div', 'wf-actions'),
      save = el(
        'button',
        f.kind === 'delete' || f.kind === 'payment_void'
          ? 'button wf-delete-confirm'
          : 'button primary',
        f.kind === 'delete'
          ? 'Удалить запись'
          : f.kind === 'payment_void'
            ? 'Аннулировать выплату'
            : 'Сохранить',
      );
    save.type = 'submit';
    save.disabled = !this.model.writable;
    actions.append(
      save,
      button('Отмена', () => {
        if (this.model.busy || this.model.pending) return;
        this.clear();
        this.changed();
      }),
    );
    box.append(actions);
    box.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submit();
    });
    root.append(box);
    // «ПИН для кассы» (cloud 097): apart from the card form, so the PIN never joins its payload.
    if (f.kind === 'employee' && f.id) this.pinSection(root, f.id);
  }
  private async submit() {
    const f = this.form!,
      v = f.values;
    try {
      if ((v['reason'] ?? '').trim().length < 3) throw Error('Укажите причину: минимум 3 символа.');
      let payload: Data = { employee_id: v['employee_id'] };
      let command: Data;
      if (f.kind === 'plan')
        payload = {
          ...payload,
          start: v['start'] + ':00+05:00',
          end: v['end'] + ':00+05:00',
          position: v['position'],
          unpaid_break_minutes: Number(v['unpaid_break_minutes']),
          status: v['status'],
        };
      if (f.kind === 'rate')
        payload = {
          ...payload,
          effective_date: v['effective_date'],
          ...(v['valid_until'] ? { valid_until: v['valid_until'] } : {}),
          hourly_minor: minor(v['hourly_minor'] ?? ''),
        };
      if (f.kind === 'time') {
        const intervals = (v['entry_mode'] === 'duration' ? '' : (v['intervals'] ?? ''))
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const m = line.trim().match(/^(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})$/);
            if (!m) throw Error('Интервал должен быть в формате 09:00-18:00.');
            return {
              start: `${v['date']}T${m[1]}:00+05:00`,
              end: `${m[2]! < m[1]! ? addDays(v['date']!, 1) : v['date']}T${m[2]}:00+05:00`,
            };
          });
        const previous = this.model.data!.records.find((r) => r.id === f.id);
        // «Явки с кассы»: the proposed intervals to the second while they stay as proposed.
        const exact =
          f.marks &&
          v['entry_mode'] !== 'duration' &&
          v['date'] === f.marks.date &&
          (v['intervals'] ?? '').trim() === f.marks.text;
        payload = {
          ...payload,
          date: v['date'],
          status: v['status'],
          attendance: v['attendance'],
          intervals: exact ? f.marks!.intervals : intervals,
          source_event_ids:
            v['entry_mode'] === 'duration'
              ? []
              : (f.marks?.ids ?? previous?.payload['source_event_ids'] ?? []),
          ...(previous?.payload['source'] ? { source: previous.payload['source'] } : {}),
          note: v['note'],
        };
        if (v['entry_mode'] === 'duration' && v['attendance'] === 'worked') {
          const text = (v['paid_hours'] ?? '').trim().replace(',', '.');
          if (!/^\d+(\.\d{1,3})?$/.test(text) || Number(text) <= 0 || Number(text) > 24)
            throw Error('Укажите отработанные часы от 0 до 24, до трёх знаков после запятой.');
          payload['paid_duration_ms'] = Math.round(Number(text) * 3600000);
        }
      }
      if (f.kind === 'bonus')
        payload = {
          ...payload,
          month: this.model.month,
          name: v['name'],
          target: v['target'],
          actual: v['actual'],
          evidence: v['evidence'],
          amount_minor: minor(v['amount_minor'] ?? ''),
          status: v['status'],
        };
      if (f.kind === 'payroll') {
        const previous = this.model.data!.records.find((r) => r.id === f.id);
        payload = {
          ...payload,
          month: this.model.month,
          status: v['status'],
          note: v['note'],
          base_override_minor: v['base_override_minor']?.trim()
            ? minor(v['base_override_minor'])
            : null,
          items: JSON.parse(v['items'] ?? '[]'),
          ...(previous?.payload['source'] ? { source: previous.payload['source'] } : {}),
        };
      }
      if (f.kind === 'pay_scheme') payload = schemePayload(v);
      if (f.kind === 'payment') payload = paymentPayload(v, today());
      if (f.kind === 'payment_void')
        payload = voidedPayment(JSON.parse(v['previous'] ?? '{}') as Data, v['reason'] ?? '');
      if (f.kind === 'employee') {
        const hooks = this.positions();
        payload = {
          name: v['name'],
          role: v['role'],
          active: v['employment_status'] === 'working',
          employment_status: v['employment_status'],
          ...(v['position']?.trim() ? { position: v['position'] } : {}),
          note: v['note'] ?? '',
          // Lane bo-ui step 6: the position fields only with staff positions on the server.
          ...(hooks.list && hooks.may ? positionPayload(hooks.list, v) : {}),
        };
      }
      if (f.kind === 'delete')
        command = {
          type: 'delete',
          kind: v['target_kind'],
          id: f.id,
          expected_revision: f.revision,
        };
      else if (f.kind === 'period')
        command = {
          type: 'period',
          month: this.model.month,
          closed: !this.model.data!.period.closed,
          expected_revision: this.model.data!.period.revision,
        };
      else
        command = {
          type: f.kind === 'employee' ? 'employee' : 'save',
          ...(f.kind === 'employee'
            ? {}
            : { kind: f.kind === 'payment_void' ? 'payment' : f.kind }),
          id: f.id || crypto.randomUUID(),
          expected_revision: f.revision,
          payload,
        };
      if (await this.model.send(command, v['reason']!)) {
        this.clear();
        this.changed();
      }
    } catch (e) {
      this.formError = e instanceof Error ? e.message : 'Проверьте поля.';
      this.changed();
    }
  }
}
