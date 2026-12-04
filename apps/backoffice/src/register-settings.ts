import { element as el, button, select } from './dom.js';
import { ApiError, message } from './api.js';
import { labelledCards } from './ui-fixes.js';
import {
  BLOCK_LABELS,
  CASH_HINT,
  DIRECTION_LABELS,
  DISCOUNTS_TAB,
  DISCOUNTS_TAB_HEAD,
  DISCOUNTS_TAB_HINT,
  FISCAL_LABELS,
  FISCAL_POLICIES,
  LIST_MAX,
  NAME_MAX,
  ACCOUNT_MAX,
  PAYMENTS_HINT,
  PAYMENT_LABELS,
  REGISTER_SETTINGS_PERMISSION,
  REGISTER_SETTINGS_REASON,
  WRITEOFF_HINT,
  addCashType,
  addReason,
  canPublish,
  canRemoveCash,
  canRemoveReason,
  changedBlocks,
  discountsTabEmpty,
  isBuiltinReason,
  moveRow,
  publishCommand,
  publishResult,
  publishResultText,
  registerDiscountRows,
  registerDraft,
  registerDirty,
  registerErrorText,
  registerProblems,
  registerStatus,
  registerWarnings,
  type Block,
  type FiscalPolicy,
  type RegisterDraft,
  type RegisterSettingsView,
} from './register-settings-model.js';

/**
 * What app.ts hands to «Справочники кассы». `execute` sends one command with its reason and
 * answers null on success or the error itself; `lastResult` is the answer of that command.
 */
export type RegisterSettingsCallbacks = {
  load: () => Promise<RegisterSettingsView>;
  execute: (command: Record<string, unknown>, reason: string) => Promise<unknown>;
  lastResult: () => unknown;
  can: (permission: string) => boolean;
  rights: (permission: string) => string | null;
  /** actor:branch: a change of login or branch starts the page anew. */
  scope: () => string;
  changed: () => void;
};
type Editor = {
  draft: RegisterDraft;
  /** The version the draft was made from (null: the starter set). */
  base: number | null;
  busy: boolean;
  error: string;
  conflict: boolean;
  saved: string;
};
/** The three blocks of the editor and the read-only «Скидки» of the version (cloud 093). */
type Tab = Block | 'discounts';
const TAB_LABELS: Record<Tab, string> = { ...BLOCK_LABELS, discounts: DISCOUNTS_TAB };
/** The delivery status of the point server comes again at most this often while the page is on. */
const REFRESH_MS = 30000;

function alert(text: string) {
  const n = el('p', 'notice error', text);
  n.setAttribute('role', 'alert');
  return n;
}
function table(head: readonly string[], rows: Node[][], testId: string, empty: string) {
  const wrap = el('div', 'inventory-table'),
    t = el('table', 'op-table'),
    h = el('thead'),
    tr = el('tr');
  wrap.dataset.testid = testId;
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
  if (!rows.length) wrap.append(el('p', 'op-note', empty));
  // Phone cards always: the section exists only behind capabilities.register_settings.
  return labelledCards(wrap, head);
}
/** A switch that keeps its words next to it («Включён», «Со списанием»). */
function toggle(
  label: string,
  value: boolean,
  disabled: boolean,
  onValue: (v: boolean) => void,
  testId: string,
  key: string,
) {
  const wrap = el('label', 'check rs-switch'),
    input = el('input');
  input.type = 'checkbox';
  input.setAttribute('role', 'switch');
  input.checked = value;
  input.disabled = disabled;
  input.dataset.testid = testId;
  input.dataset.key = key;
  input.addEventListener('change', () => onValue(input.checked));
  wrap.append(input, el('span', '', label));
  return wrap;
}
function textInput(
  label: string,
  value: string,
  max: number,
  disabled: boolean,
  onValue: (v: string) => void,
  testId: string,
  key: string,
  placeholder = '',
) {
  const input = el('input');
  input.type = 'text';
  input.value = value;
  input.maxLength = max;
  input.disabled = disabled;
  input.placeholder = placeholder;
  input.setAttribute('aria-label', label);
  input.dataset.testid = testId;
  input.dataset.key = key;
  input.addEventListener('input', () => onValue(input.value));
  return input;
}

/**
 * «Справочники кассы» (stage 4, owner 04.12.2026, as in iiko): three tabs (types of payment,
 * removal reasons, cash in and out), one «Сохранить и отправить на кассу» for the whole set, the
 * delivery line of the point server above. The manager edits while the server answers can_edit;
 * everyone else reads.
 */
export class RegisterSettingsPage {
  private view: RegisterSettingsView | null = null;
  private editor: Editor | null = null;
  private error = '';
  private loading = false;
  private loadedFor = '';
  private loadedAt = 0;
  private tab: Tab = 'payments';
  private body: HTMLElement | null = null;
  constructor(private readonly cb: RegisterSettingsCallbacks) {}

  clear() {
    this.view = null;
    this.editor = null;
    this.error = '';
    this.loadedFor = '';
    this.loadedAt = 0;
    this.tab = 'payments';
  }
  /** Unsent edits of the set (asked before leaving the section). */
  get dirty() {
    return Boolean(this.view && this.editor && registerDirty(this.view, this.editor.draft));
  }
  private write() {
    return Boolean(this.view?.can_edit) && this.cb.can(REGISTER_SETTINGS_PERMISSION);
  }

  async reload() {
    const scope = this.cb.scope();
    this.loading = true;
    this.cb.changed();
    try {
      const v = await this.cb.load();
      if (scope !== this.cb.scope()) return;
      this.view = v;
      this.error = '';
      this.loadedAt = Date.now();
      // A saved set comes back as the draft; unsent edits of the person stay.
      const e = this.editor;
      if (!e || (!e.busy && !registerDirty(v, e.draft)))
        this.editor = {
          draft: registerDraft(v),
          base: v.version,
          busy: false,
          error: e?.error ?? '',
          conflict: false,
          saved: e?.saved ?? '',
        };
    } catch {
      if (scope !== this.cb.scope()) return;
      this.error = 'Справочники кассы не загрузились. Проверьте связь и нажмите «Обновить».';
    } finally {
      this.loading = false;
      this.cb.changed();
    }
  }

  render(host: HTMLElement) {
    const scope = this.cb.scope();
    if (this.loadedFor !== scope) {
      this.clear();
      this.loadedFor = scope;
      void this.reload();
    } else if (
      !this.loading &&
      !this.editor?.busy &&
      this.loadedAt &&
      Date.now() - this.loadedAt > REFRESH_MS
    )
      // The receipt of the point server: «получена точкой», «применена на кассе».
      void this.reload();
    const page = el('section', 'panel register-settings');
    page.dataset.testid = 'register-settings';
    host.append(page);
    // The page title already names the section: only the refresh here.
    const head = el('div', 'rs-head');
    const refresh = button(
      this.loading ? 'Обновляем...' : 'Обновить',
      () => void this.reload(),
      'button subtle',
      'rs-refresh',
    );
    refresh.disabled = this.loading || Boolean(this.editor?.busy);
    head.append(refresh);
    page.append(head);
    if (this.error) page.append(alert(this.error));
    const v = this.view,
      e = this.editor;
    if (!v || !e) {
      if (!this.error) page.append(el('p', 'op-note', 'Загружаем справочники кассы...'));
      return;
    }
    const s = registerStatus(v);
    const status = el('div', `notice rs-status rs-${s.tone}`);
    status.dataset.testid = 'rs-status';
    status.dataset.tone = s.tone;
    status.setAttribute('role', 'status');
    status.append(el('strong', '', s.title), el('span', '', s.detail));
    page.append(status);
    if (!this.write()) {
      const why =
        (v.can_edit ? this.cb.rights(REGISTER_SETTINGS_PERMISSION) : null) ??
        'Справочники кассы меняет управляющий точки. Для вашей роли они только для просмотра.';
      const n = el('p', 'op-note', why);
      n.dataset.testid = 'rs-readonly';
      page.append(n);
    }
    if (e.base !== v.version && registerDirty(v, e.draft)) {
      const n = el(
        'p',
        'notice',
        `Пока вы редактировали, на кассу отправили версию ${v.version ?? ''}. Ваши правки не отправлены: проверьте их или отмените.`,
      );
      n.dataset.testid = 'rs-stale';
      page.append(n);
    }
    const tabs = el('nav', 'inventory-tabs');
    tabs.setAttribute('aria-label', 'Справочники кассы');
    const changed = changedBlocks(v, e.draft);
    for (const key of ['payments', 'reasons', 'cash', 'discounts'] as const) {
      const b = button(
        TAB_LABELS[key] + (key !== 'discounts' && changed.includes(key) ? ' •' : ''),
        () => {
          this.tab = key;
          this.redraw();
          tabs.querySelectorAll('button').forEach((x) => {
            const on = x.dataset.testid === `rs-tab-${key}`;
            x.classList.toggle('selected', on);
            x.setAttribute('aria-pressed', String(on));
          });
        },
        'button' + (this.tab === key ? ' selected' : ''),
        `rs-tab-${key}`,
      );
      b.setAttribute('aria-pressed', String(this.tab === key));
      tabs.append(b);
    }
    page.append(tabs);
    const body = el('div', 'rs-body');
    this.body = body;
    page.append(body);
    this.drawBody(body);
  }

  /** The body redrawn in place; `focus` is the control to focus again (a moved row's arrow). */
  private redraw(focus?: { testid: string; key: string }) {
    if (!this.body?.isConnected) {
      this.cb.changed();
      return;
    }
    this.body.replaceChildren();
    this.drawBody(this.body);
    // The tab markers of changed blocks follow the draft.
    const v = this.view,
      e = this.editor;
    if (v && e) {
      const changed = changedBlocks(v, e.draft);
      for (const key of ['payments', 'reasons', 'cash'] as const) {
        const b = this.body.parentElement?.querySelector(`[data-testid="rs-tab-${key}"]`);
        if (b) b.textContent = BLOCK_LABELS[key] + (changed.includes(key) ? ' •' : '');
      }
    }
    if (focus)
      this.body
        .querySelector<HTMLElement>(`[data-testid="${focus.testid}"][data-key="${focus.key}"]`)
        ?.focus();
  }

  private drawBody(body: HTMLElement) {
    const v = this.view,
      e = this.editor;
    if (!v || !e) return;
    const write = this.write() && !e.busy;
    if (this.tab === 'discounts') {
      // Read only: the cabinet never sends discounts, the cloud puts them into each version.
      this.refreshFooter = null;
      this.drawDiscounts(body, v);
      return;
    }
    if (this.tab === 'payments') this.drawPayments(body, e, write);
    else if (this.tab === 'reasons') this.drawReasons(body, v, e, write);
    else this.drawCash(body, v, e, write);
    this.drawFooter(body, v, e);
  }

  /** «Скидки»: the discounts of the newest version, as the cash desk gets them. */
  private drawDiscounts(body: HTMLElement, v: RegisterSettingsView) {
    const hint = el('p', 'op-note', DISCOUNTS_TAB_HINT);
    hint.dataset.testid = 'rs-discounts-hint';
    body.append(hint);
    const rows = registerDiscountRows(v).map((r) => {
      const cells: Node[] = r.cells.map((text, i) =>
        i === 0 ? el('strong', '', text) : el('span', '', text),
      );
      (cells[0] as HTMLElement).dataset.key = r.id;
      return cells;
    });
    body.append(table(DISCOUNTS_TAB_HEAD, rows, 'rs-discounts', discountsTabEmpty(v)));
  }

  /** Up and down arrows of a row. */
  private order(list: unknown[], index: number, key: string, write: boolean, label: string) {
    const wrap = el('div', 'rs-order');
    const up = button(
      '↑',
      () => {
        if (moveRow(list, index, -1)) this.touched({ testid: 'rs-up', key });
      },
      'button subtle rs-arrow',
      'rs-up',
    );
    const down = button(
      '↓',
      () => {
        if (moveRow(list, index, 1)) this.touched({ testid: 'rs-down', key });
      },
      'button subtle rs-arrow',
      'rs-down',
    );
    up.dataset.key = down.dataset.key = key;
    up.setAttribute('aria-label', `Выше: ${label}`);
    down.setAttribute('aria-label', `Ниже: ${label}`);
    up.disabled = !write || index === 0;
    down.disabled = !write || index === list.length - 1;
    wrap.append(up, down);
    return wrap;
  }
  /** A change of the draft: the old result note goes, the body and its buttons follow. */
  private touched(focus?: { testid: string; key: string }) {
    if (this.editor) {
      this.editor.saved = '';
      this.editor.error = '';
    }
    this.redraw(focus);
  }
  /** A typed change: only the footer (problems, buttons) follows, the field keeps its focus. */
  private typed() {
    if (this.editor) {
      this.editor.saved = '';
      this.editor.error = '';
    }
    this.refreshFooter?.();
  }
  private refreshFooter: (() => void) | null = null;

  private drawPayments(body: HTMLElement, e: Editor, write: boolean) {
    const hint = el('p', 'op-note', PAYMENTS_HINT);
    hint.dataset.testid = 'rs-payments-hint';
    body.append(hint);
    const list = e.draft.payment_types;
    const head = ['Порядок', 'Тип оплаты', 'Включён', 'Название на кассе', 'Фискальный чек'];
    body.append(
      table(
        head,
        list.map((p, i) => {
          const label = PAYMENT_LABELS[p.code];
          const fiscal = select(
            `Фискальный чек: ${label}`,
            p.fiscal_policy,
            FISCAL_POLICIES.map((f) => ({ value: f, label: FISCAL_LABELS[f] })),
            (value) => {
              p.fiscal_policy = value as FiscalPolicy;
              this.typed();
            },
          );
          const s = fiscal.querySelector('select')!;
          s.dataset.testid = 'rs-pay-fiscal';
          s.dataset.key = p.code;
          s.disabled = !write;
          fiscal.querySelector('.field-label')?.classList.add('visually-hidden');
          const name = el('strong', '', label);
          return [
            this.order(list, i, p.code, write, label),
            name,
            toggle(
              p.enabled ? 'Включён' : 'Выключен',
              p.enabled,
              !write,
              (on) => {
                p.enabled = on;
                this.touched({ testid: 'rs-pay-enabled', key: p.code });
              },
              'rs-pay-enabled',
              p.code,
            ),
            textInput(
              `Название на кассе: ${label}`,
              p.name,
              NAME_MAX,
              !write,
              (value) => {
                p.name = value;
                this.typed();
              },
              'rs-pay-name',
              p.code,
            ),
            fiscal,
          ];
        }),
        'rs-payments',
        '',
      ),
    );
  }

  private drawReasons(body: HTMLElement, v: RegisterSettingsView, e: Editor, write: boolean) {
    const hint = el('p', 'notice rs-hint', WRITEOFF_HINT);
    hint.dataset.testid = 'rs-writeoff-hint';
    body.append(
      hint,
      el(
        'p',
        'op-note',
        'Шесть встроенных причин можно переименовать и скрыть, но не удалить. Свою причину можно удалить, пока она не отправлена на кассу, потом - только скрыть.',
      ),
    );
    const list = e.draft.removal_reasons;
    const head = ['Порядок', 'Название', 'Со списанием', 'Показывать на кассе', ''];
    body.append(
      table(
        head,
        list.map((r, i) => {
          const label = r.name.trim() || `Причина № ${i + 1}`;
          const name = el('div', 'rs-name');
          name.append(
            textInput(
              `Название причины № ${i + 1}`,
              r.name,
              NAME_MAX,
              !write,
              (value) => {
                r.name = value;
                this.typed();
              },
              'rs-reason-name',
              r.key,
              'Например: Пролил гость',
            ),
          );
          if (isBuiltinReason(r.code)) name.append(el('small', 'muted', 'Встроенная'));
          else if (r.generated) name.append(el('small', 'muted', 'Новая, ещё не на кассе'));
          const actions = el('div', 'rs-row-actions');
          if (write && canRemoveReason(v, r)) {
            const remove = button(
              'Удалить',
              () => {
                const at = list.indexOf(r);
                if (at >= 0) list.splice(at, 1);
                this.touched();
              },
              'button subtle',
              'rs-reason-remove',
            );
            remove.dataset.key = r.key;
            remove.setAttribute('aria-label', `Удалить: ${label}`);
            actions.append(remove);
          }
          return [
            this.order(list, i, r.key, write, label),
            name,
            toggle(
              r.writeoff ? 'Со списанием' : 'Без списания',
              r.writeoff,
              !write,
              (on) => {
                r.writeoff = on;
                this.touched({ testid: 'rs-reason-writeoff', key: r.key });
              },
              'rs-reason-writeoff',
              r.key,
            ),
            toggle(
              r.active ? 'Показывать' : 'Скрыта',
              r.active,
              !write,
              (on) => {
                r.active = on;
                this.touched({ testid: 'rs-reason-active', key: r.key });
              },
              'rs-reason-active',
              r.key,
            ),
            actions,
          ];
        }),
        'rs-reasons',
        'Причин пока нет.',
      ),
    );
    if (!write) return;
    const add = button(
      'Добавить причину',
      () => {
        const row = addReason(e.draft);
        if (row) this.touched({ testid: 'rs-reason-name', key: row.key });
      },
      'button',
      'rs-reason-add',
    );
    add.disabled = list.length >= LIST_MAX;
    const tools = el('div', 'nm-actions rs-add');
    tools.append(add);
    body.append(tools);
  }

  private drawCash(body: HTMLElement, v: RegisterSettingsView, e: Editor, write: boolean) {
    const hint = el('p', 'op-note', CASH_HINT);
    hint.dataset.testid = 'rs-cash-hint';
    body.append(hint);
    const list = e.draft.cash_types;
    const head = ['Порядок', 'Название', 'Вид', 'Статья ДДС', 'Действует', ''];
    body.append(
      table(
        head,
        list.map((c, i) => {
          const label = c.name.trim() || `Тип № ${i + 1}`;
          const direction = select(
            `Вид: ${label}`,
            c.direction,
            (['in', 'out'] as const).map((d) => ({ value: d, label: DIRECTION_LABELS[d] })),
            (value) => {
              c.direction = value === 'in' ? 'in' : 'out';
              this.typed();
            },
          );
          const s = direction.querySelector('select')!;
          s.dataset.testid = 'rs-cash-direction';
          s.dataset.key = c.key;
          s.disabled = !write;
          direction.querySelector('.field-label')?.classList.add('visually-hidden');
          const name = el('div', 'rs-name');
          name.append(
            textInput(
              `Название типа № ${i + 1}`,
              c.name,
              NAME_MAX,
              !write,
              (value) => {
                c.name = value;
                this.typed();
              },
              'rs-cash-name',
              c.key,
              'Например: Инкассация',
            ),
          );
          if (c.generated) name.append(el('small', 'muted', 'Новый, ещё не на кассе'));
          const actions = el('div', 'rs-row-actions');
          if (write && canRemoveCash(v, c)) {
            const remove = button(
              'Удалить',
              () => {
                const at = list.indexOf(c);
                if (at >= 0) list.splice(at, 1);
                this.touched();
              },
              'button subtle',
              'rs-cash-remove',
            );
            remove.dataset.key = c.key;
            remove.setAttribute('aria-label', `Удалить: ${label}`);
            actions.append(remove);
          }
          return [
            this.order(list, i, c.key, write, label),
            name,
            direction,
            textInput(
              `Статья ДДС: ${label}`,
              c.account,
              ACCOUNT_MAX,
              !write,
              (value) => {
                c.account = value;
                this.typed();
              },
              'rs-cash-account',
              c.key,
              'Можно не заполнять',
            ),
            toggle(
              c.active ? 'Действует' : 'Скрыт',
              c.active,
              !write,
              (on) => {
                c.active = on;
                this.touched({ testid: 'rs-cash-active', key: c.key });
              },
              'rs-cash-active',
              c.key,
            ),
            actions,
          ];
        }),
        'rs-cash',
        'Типов внесений и изъятий пока нет: кассир вносит и забирает деньги без выбора типа.',
      ),
    );
    if (!write) return;
    const add = button(
      'Добавить тип',
      () => {
        const row = addCashType(e.draft);
        if (row) this.touched({ testid: 'rs-cash-name', key: row.key });
      },
      'button',
      'rs-cash-add',
    );
    add.disabled = list.length >= LIST_MAX;
    const tools = el('div', 'nm-actions rs-add');
    tools.append(add);
    body.append(tools);
  }

  /** Problems, the warning, «Есть несохранённые изменения» and the one send button. */
  private drawFooter(body: HTMLElement, v: RegisterSettingsView, e: Editor) {
    if (e.error) {
      const n = alert(e.error);
      n.dataset.testid = 'rs-error';
      if (e.conflict)
        n.append(
          ' ',
          button(
            'Загрузить заново',
            () => {
              this.editor = null;
              void this.reload();
            },
            'button primary',
            'rs-reload',
          ),
        );
      body.append(n);
    }
    const saved = el('p', 'notice', e.saved);
    saved.dataset.testid = 'rs-saved';
    saved.setAttribute('role', 'status');
    saved.hidden = !e.saved;
    body.append(saved);
    if (!this.write()) {
      this.refreshFooter = null;
      return;
    }
    const problems = el('ul', 'notice error rs-problems');
    problems.dataset.testid = 'rs-problems';
    const warning = el('p', 'notice', '');
    warning.dataset.testid = 'rs-warning';
    const dirtyNote = el('p', 'op-note', '');
    dirtyNote.dataset.testid = 'rs-dirty';
    const publish = button(
      'Сохранить и отправить на кассу',
      () => void this.publish(),
      'button primary',
      'rs-publish',
    );
    const reset = button(
      'Отменить изменения',
      () => {
        e.draft = registerDraft(v);
        e.base = v.version;
        this.touched();
      },
      'button subtle',
      'rs-reset',
    );
    const refresh = () => {
      const blocks = changedBlocks(v, e.draft);
      const list = registerProblems(e.draft);
      problems.replaceChildren(
        ...list.map((p) => el('li', '', `${BLOCK_LABELS[p.block]}: ${p.text}`)),
      );
      problems.hidden = list.length === 0;
      const warn = registerWarnings(e.draft);
      warning.textContent = warn.join(' ');
      warning.hidden = warn.length === 0;
      dirtyNote.textContent = blocks.length
        ? `Есть неотправленные изменения: ${blocks.map((b) => BLOCK_LABELS[b]).join(', ')}.`
        : v.starter
          ? 'Стартовый набор ещё не на кассе: его можно отправить как есть.'
          : 'Изменений нет: на кассу отправлен этот же набор.';
      publish.disabled = e.busy || !canPublish(v, e.draft);
      publish.textContent = e.busy ? 'Отправляем...' : 'Сохранить и отправить на кассу';
      reset.disabled = e.busy || blocks.length === 0;
    };
    this.refreshFooter = refresh;
    refresh();
    const actions = el('div', 'nm-actions rs-actions');
    actions.dataset.testid = 'rs-actions';
    actions.append(reset, publish);
    body.append(problems, warning, dirtyNote, actions);
  }

  private async publish() {
    const v = this.view,
      e = this.editor;
    if (!v || !e || e.busy || !this.write() || !canPublish(v, e.draft)) return;
    e.busy = true;
    e.error = '';
    e.conflict = false;
    e.saved = '';
    this.redraw();
    const failed = await this.cb.execute(publishCommand(e.draft), REGISTER_SETTINGS_REASON);
    e.busy = false;
    if (failed) {
      e.error =
        (failed instanceof ApiError
          ? registerErrorText({ code: failed.code, reason: failed.reason })
          : null) ?? message(failed);
      e.conflict = failed instanceof ApiError && failed.code === 'CONFLICT' && !failed.reason;
      this.redraw();
      return;
    }
    e.saved = publishResultText(publishResult(this.cb.lastResult()));
    // The new version and its delivery come again from the server; the draft becomes it.
    e.draft = registerDraft({ ...v, payload: publishCommand(e.draft) });
    this.redraw();
    await this.reload();
  }
}
