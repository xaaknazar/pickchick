/**
 * «Администрирование» -> «Пользователи» и «Роли» (cloud 100, docs/operations/backoffice-admin.md,
 * срез 1), and the page of the one-time invite link where the person sets the password.
 * Every change asks for a reason and is written to the access journal on the server.
 * The tab «Журнал событий» (срез 2, cloud 101) is drawn by event-journal.ts.
 */
import { ApiError, message } from './api.js';
import { element as el, button, check, field, select } from './dom.js';
import { labelledCards } from './ui-fixes.js';
import type { EventJournalView } from './event-journal.js';
import type { BranchSettingsView } from './branch-settings.js';
import {
  ADMIN_REASONS,
  OWNER_ONLY_PERMISSIONS,
  BASE_ROLE_LABELS,
  PASSWORD_MAX,
  TEMPLATES,
  assignableRoles,
  inviteLink,
  inviteToken,
  journalText,
  manageableBranches,
  nameProblem,
  passwordProblem,
  reasonProblem,
  roleNameProblem,
  roleOn,
  rolesText,
  editorRights,
  saveRoleCommand,
  templateRights,
  usernameProblem,
  userStateText,
  when,
  type AdminRole,
  type AdminUser,
  type AdminView,
} from './admin-users-model.js';

export type AdminUsersCallbacks = {
  load: () => Promise<AdminView>;
  /** POST .../admin/commands {reason, command}; throws ApiError. */
  send: (reason: string, command: Record<string, unknown>) => Promise<unknown>;
  scope: () => string;
  changed: () => void;
  origin: () => string;
  /** «Пользователи» и «Роли» are on (capabilities.admin_users); default on. */
  users?: () => boolean;
  /** «Журнал событий» (capabilities.event_journal) and its view. */
  journal?: { shown: () => boolean; view: EventJournalView };
  /** «Настройки точки» (capabilities.branch_settings, cloud 102) and its view. */
  settings?: { shown: () => boolean; view: BranchSettingsView };
};
type Tab = 'users' | 'roles' | 'journal' | 'settings';
type Command = Record<string, unknown>;
const REFRESH_MS = 60_000;

export const adminError = (e: unknown) =>
  (e instanceof ApiError && e.reason ? ADMIN_REASONS[e.reason] : undefined) ?? message(e);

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
  return labelledCards(wrap, head);
}
const text = (value: string, cls = '') => el('span', cls, value);

export class AdminUsersPage {
  private view: AdminView | null = null;
  private error = '';
  private loading = false;
  private loadedFor = '';
  private loadedAt = 0;
  private tab: Tab = 'users';
  private dialog: HTMLDialogElement | null = null;
  constructor(private readonly cb: AdminUsersCallbacks) {}

  get busy() {
    return Boolean(this.dialog) || Boolean(this.cb.settings?.view.busy);
  }
  async reload() {
    const scope = this.cb.scope();
    this.loading = true;
    this.cb.changed();
    try {
      const view = await this.cb.load();
      if (this.cb.scope() !== scope) return;
      this.view = view;
      this.error = '';
      this.loadedAt = Date.now();
    } catch (e) {
      if (this.cb.scope() !== scope) return;
      this.error = adminError(e);
    } finally {
      this.loading = false;
      this.cb.changed();
    }
  }
  render(host: HTMLElement) {
    const users = this.cb.users?.() ?? true;
    const journal = this.cb.journal?.shown() ? this.cb.journal.view : null;
    const settings = this.cb.settings?.shown() ? this.cb.settings.view : null;
    const tabs = [
      ...(users
        ? ([
            ['users', 'Пользователи'],
            ['roles', 'Роли'],
          ] as const)
        : []),
      ...(journal ? ([['journal', 'Журнал событий']] as const) : []),
      ...(settings ? ([['settings', 'Настройки точки']] as const) : []),
    ];
    if (!tabs.some(([key]) => key === this.tab) && tabs[0]) this.tab = tabs[0][0];
    const other = this.tab === 'journal' ? journal : this.tab === 'settings' ? settings : null;
    if (other) {
      const page = el('section', 'panel admin-users');
      page.dataset.testid = 'admin-users';
      host.append(page);
      const head = el('div', 'au-head');
      head.append(this.tabBar(tabs));
      page.append(head);
      other.render(page);
      return;
    }
    const scope = this.cb.scope();
    if (this.loadedFor !== scope) {
      this.view = null;
      this.error = '';
      this.loadedFor = scope;
      this.closeDialog();
      void this.reload();
    } else if (
      !this.loading &&
      !this.dialog &&
      this.loadedAt &&
      Date.now() - this.loadedAt > REFRESH_MS
    )
      void this.reload();
    const page = el('section', 'panel admin-users');
    page.dataset.testid = 'admin-users';
    host.append(page);
    const head = el('div', 'au-head');
    const tabBar = this.tabBar(tabs);
    const refresh = button(
      this.loading ? 'Обновляем...' : 'Обновить',
      () => void this.reload(),
      'button subtle',
      'au-refresh',
    );
    refresh.disabled = this.loading;
    head.append(tabBar, refresh);
    page.append(head);
    if (this.error) page.append(alert(this.error));
    const v = this.view;
    if (!v) {
      if (!this.error) page.append(el('p', 'op-note', 'Загружаем пользователей и роли...'));
      return;
    }
    if (this.tab === 'users') this.users(page, v);
    else this.roles(page, v);
  }

  private tabBar(list: readonly (readonly [Tab, string])[]) {
    const tabs = el('nav', 'inventory-tabs');
    tabs.setAttribute('aria-label', 'Администрирование');
    for (const [key, label] of list) {
      const b = button(
        label,
        () => {
          this.tab = key;
          this.cb.changed();
        },
        'button' + (this.tab === key ? ' selected' : ''),
        `au-tab-${key}`,
      );
      b.setAttribute('aria-pressed', String(this.tab === key));
      tabs.append(b);
    }
    return tabs;
  }

  // ------------------------------------------------------------------ «Пользователи» ----
  private users(page: HTMLElement, v: AdminView) {
    const bar = el('div', 'au-bar');
    const invite = button('Пригласить', () => this.inviteDialog(v), 'button primary', 'au-invite');
    invite.disabled = !manageableBranches(v).length;
    bar.append(
      invite,
      el(
        'p',
        'op-note',
        `Роль задаётся на каждой точке отдельно. Ссылка приглашения действует ${v.rules.invite_hours} ч и показывается один раз. После ${v.rules.login_failures} неверных паролей вход приостанавливается на ${v.rules.login_pause_minutes} минут.`,
      ),
    );
    page.append(bar);
    const branch = v.branches.find((b) => b.id === v.branch_id);
    const rows = v.users.map((u) => {
      const name = el('div', 'au-name');
      name.append(el('strong', '', u.name));
      if (u.self) name.append(text('это вы', 'au-badge'));
      if (u.account === 'operator') name.append(text('файл доступа', 'au-badge muted'));
      const here = roleOn(u, v.branch_id);
      const actions = el('div', 'au-actions');
      actions.append(
        button('Роль', () => this.roleDialog(v, u), 'button subtle', `au-role-${u.actor_id}`),
      );
      if (u.account === 'cabinet' && !u.self) {
        if (u.state === 'disabled')
          actions.append(
            button(
              'Включить',
              () => this.simple(u, 'enable'),
              'button subtle',
              `au-enable-${u.actor_id}`,
            ),
          );
        else
          actions.append(
            button(
              'Отключить',
              () => this.simple(u, 'disable'),
              'button subtle',
              `au-disable-${u.actor_id}`,
            ),
          );
        actions.append(
          button(
            u.state === 'active' ? 'Сбросить пароль' : 'Новая ссылка',
            () => this.simple(u, 'reset_password'),
            'button subtle',
            `au-reset-${u.actor_id}`,
          ),
        );
      }
      const state = text(userStateText(u), `au-state au-state-${u.state}`);
      state.dataset.testid = `au-state-${u.actor_id}`;
      return [
        name,
        text(u.username ?? 'нет'),
        state,
        text(here ? here.role_name : 'Нет доступа'),
        text(rolesText(v, u)),
        text(when(u.last_login_at)),
        actions,
      ];
    });
    page.append(
      table(
        [
          'Сотрудник',
          'Логин',
          'Состояние',
          `Роль на точке ${branch?.name ?? ''}`.trim(),
          'Все точки',
          'Последний вход',
          'Действия',
        ],
        rows,
        'au-users',
        'Пользователей пока нет.',
      ),
    );
  }

  // ------------------------------------------------------------------------ «Роли» ----
  private roles(page: HTMLElement, v: AdminView) {
    const bar = el('div', 'au-bar');
    bar.append(
      button('Новая роль', () => this.roleEditor(v, null), 'button primary', 'au-new-role'),
      el(
        'p',
        'op-note',
        'Готовые роли не меняются. Своя роль собирается из прав, которые есть у вас самих. Управлять пользователями может только владелец.',
      ),
    );
    page.append(bar);
    const total = v.groups.reduce((n, g) => n + g.permissions.length, 0);
    page.append(
      table(
        ['Роль', 'Основа', 'Права', 'У кого', 'Действия'],
        v.roles.map((r) => {
          const name = el('div', 'au-name');
          name.append(el('strong', '', r.name));
          name.append(text(r.system ? 'готовая' : 'своя', 'au-badge muted'));
          return [
            name,
            text(BASE_ROLE_LABELS[r.base_role] ?? r.base_role),
            text(`${r.permissions.length} из ${total}`),
            text(String(r.holders)),
            button(
              r.system ? 'Посмотреть' : 'Изменить',
              () => this.roleEditor(v, r),
              'button subtle',
              `au-edit-${r.code}`,
            ),
          ];
        }),
        'au-roles',
        'Ролей нет.',
      ),
    );
    page.append(el('h3', 'au-journal-title', 'Журнал доступа'));
    page.append(
      table(
        ['Когда', 'Что', 'Кому', 'Кто', 'Точка', 'Причина'],
        v.journal.map((j) => [
          text(when(j.created_at)),
          text(journalText(j)),
          text(j.subject),
          text(j.issuer ?? 'Оператор'),
          text(j.branch ?? 'Все точки'),
          text(j.reason ?? ''),
        ]),
        'au-journal',
        'Записей пока нет.',
      ),
    );
  }

  // -------------------------------------------------------------------- dialogs ----
  private closeDialog() {
    const d = this.dialog;
    this.dialog = null;
    if (d?.open) d.close();
    d?.remove();
  }
  /**
   * A dialog with a reason: `fill` draws the fields and returns the reader of the command
   * (a string is the problem to show). `done` sees the answer after a success.
   */
  private form(
    title: string,
    testId: string,
    submitLabel: string,
    fill: (body: HTMLElement) => () => Command | string,
    done?: (out: unknown) => void,
    wide = false,
  ) {
    this.closeDialog();
    const d = el('dialog', 'op-dialog au-dialog' + (wide ? ' au-dialog-wide' : ''));
    d.dataset.testid = testId;
    d.setAttribute('aria-label', title);
    d.addEventListener('close', () => {
      d.remove();
      if (this.dialog === d) this.dialog = null;
      this.cb.changed();
    });
    const head = el('div', 'panel-head');
    head.append(el('h2', '', title));
    const body = el('div', 'au-dialog-body');
    const read = fill(body);
    let reason = '';
    const reasonField = field('Причина', '', (x) => (reason = x), {
      id: `${testId}-reason`,
      multiline: true,
      max: 500,
      required: true,
      hint: 'Попадёт в журнал доступа.',
    });
    const error = el('p', 'notice error op-form-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const actions = el('div', 'au-dialog-actions');
    const cancel = button('Отмена', () => this.closeDialog(), 'button subtle', `${testId}-cancel`);
    const submit = button(
      submitLabel,
      async () => {
        const command = read();
        const problem = typeof command === 'string' ? command : reasonProblem(reason);
        if (problem) {
          error.textContent = problem;
          error.hidden = false;
          return;
        }
        submit.disabled = cancel.disabled = true;
        submit.textContent = 'Сохраняем...';
        error.hidden = true;
        try {
          const out = await this.cb.send(reason.trim(), command as Command);
          this.closeDialog();
          done?.(out);
          await this.reload();
        } catch (e) {
          error.textContent = adminError(e);
          error.hidden = false;
          submit.disabled = cancel.disabled = false;
          submit.textContent = submitLabel;
        }
      },
      'button primary',
      `${testId}-submit`,
    );
    actions.append(cancel, submit);
    d.append(head, body, reasonField, error, actions);
    document.body.append(d);
    this.dialog = d;
    d.showModal();
  }
  /** The one-time link of an invite or a reset: shown once, never stored. */
  private secret(name: string, token: string) {
    this.closeDialog();
    const d = el('dialog', 'op-dialog au-dialog');
    d.dataset.testid = 'au-secret';
    d.addEventListener('close', () => {
      d.remove();
      if (this.dialog === d) this.dialog = null;
      this.cb.changed();
    });
    const head = el('div', 'panel-head');
    head.append(el('h2', '', 'Ссылка для входа'));
    const link = inviteLink(this.cb.origin(), token);
    const input = el('input', 'au-link');
    input.readOnly = true;
    input.value = link;
    input.dataset.testid = 'au-link';
    input.setAttribute('aria-label', 'Ссылка для входа');
    const status = el('p', 'op-note');
    status.setAttribute('role', 'status');
    const copy = button(
      'Скопировать',
      async () => {
        try {
          await navigator.clipboard.writeText(link);
          status.textContent = 'Ссылка скопирована.';
        } catch {
          input.select();
          status.textContent = 'Выделите ссылку и скопируйте её вручную.';
        }
      },
      'button',
      'au-copy',
    );
    const close = button('Готово', () => this.closeDialog(), 'button primary', 'au-secret-done');
    const actions = el('div', 'au-dialog-actions');
    actions.append(copy, close);
    d.append(
      head,
      el(
        'p',
        '',
        `Отправьте ссылку человеку (${name}) лично. По ней он сам придумает пароль. Ссылка показывается один раз и работает ${this.view?.rules.invite_hours ?? 24} ч.`,
      ),
      input,
      status,
      actions,
    );
    document.body.append(d);
    this.dialog = d;
    d.showModal();
    input.select();
  }
  private branchChoices(v: AdminView) {
    return manageableBranches(v).map((b) => ({ value: b.id, label: b.name }));
  }
  private roleChoices(v: AdminView) {
    return assignableRoles(v).map((r) => ({ value: r.id, label: r.name }));
  }
  private inviteDialog(v: AdminView) {
    let name = '',
      username = '';
    const branches = this.branchChoices(v);
    const roles = this.roleChoices(v);
    let branch = branches.some((b) => b.value === v.branch_id)
      ? v.branch_id
      : (branches[0]?.value ?? '');
    let role =
      roles.find((r) => v.roles.find((x) => x.id === r.value)?.code === 'analyst')?.value ??
      roles[0]?.value ??
      '';
    this.form(
      'Пригласить в кабинет',
      'au-invite-dialog',
      'Создать ссылку',
      (body) => {
        body.append(
          field('Имя и фамилия', '', (x) => (name = x), { id: 'au-invite-name', max: 100 }),
          field('Логин', '', (x) => (username = x), {
            id: 'au-invite-username',
            max: 32,
            hint: 'Латинские буквы и цифры, например aida.k',
          }),
          select('Точка', branch, branches, (x) => (branch = x), 'au-invite-branch'),
          select('Роль', role, roles, (x) => (role = x), 'au-invite-role'),
        );
        return () =>
          nameProblem(name) ??
          usernameProblem(username) ??
          (!branch || !role
            ? 'Выберите точку и роль.'
            : {
                type: 'invite',
                name: name.trim(),
                username: username.trim().toLowerCase(),
                branch_id: branch,
                role_id: role,
              });
      },
      (out) => {
        const token = inviteToken(out);
        if (token) this.secret(name.trim(), token);
      },
    );
  }
  private roleDialog(v: AdminView, u: AdminUser) {
    const branches = this.branchChoices(v);
    let branch = branches.some((b) => b.value === v.branch_id)
      ? v.branch_id
      : (branches[0]?.value ?? '');
    const choices = [...this.roleChoices(v), { value: '', label: 'Без доступа к точке' }];
    let role = roleOn(u, branch)?.role_id ?? '';
    this.form(`Роль: ${u.name}`, 'au-role-dialog', 'Сохранить роль', (body) => {
      const roleField = select('Роль', role, choices, (x) => (role = x), 'au-role-select');
      const note = el('p', 'op-note');
      const describe = () => {
        const now = roleOn(u, branch);
        note.textContent = `Сейчас: ${now ? now.role_name : 'нет доступа'}.`;
      };
      describe();
      body.append(
        select(
          'Точка',
          branch,
          branches,
          (x) => {
            branch = x;
            role = roleOn(u, branch)?.role_id ?? '';
            roleField.querySelector('select')!.value = role;
            describe();
          },
          'au-role-branch',
        ),
        note,
        roleField,
      );
      return () =>
        !branch
          ? 'Выберите точку.'
          : {
              type: 'set_role',
              actor_id: u.actor_id,
              branch_id: branch,
              role_id: role || null,
            };
    });
  }
  private simple(u: AdminUser, type: 'disable' | 'enable' | 'reset_password') {
    const titles = {
      disable: ['Отключить доступ', 'Отключить'],
      enable: ['Включить доступ', 'Включить'],
      reset_password: [
        u.state === 'active' ? 'Сбросить пароль' : 'Новая ссылка',
        'Получить ссылку',
      ],
    } as const;
    const notes = {
      disable:
        'Человек сразу выйдет на всех устройствах и не сможет войти, пока доступ не включат снова. Роли на точках сохранятся.',
      enable: 'Человек снова сможет войти со своим паролем.',
      reset_password:
        'Старый пароль перестанет работать, человек выйдет на всех устройствах. Появится новая ссылка, по которой он задаст пароль.',
    };
    this.form(
      `${titles[type][0]}: ${u.name}`,
      `au-${type}-dialog`,
      titles[type][1],
      (body) => {
        body.append(el('p', '', notes[type]));
        return () => ({ type, actor_id: u.actor_id });
      },
      (out) => {
        const token = inviteToken(out);
        if (token) this.secret(u.name, token);
      },
    );
  }
  /** «Новая роль» / «Изменить»: the rights by group; a ready role is shown read only. */
  private roleEditor(v: AdminView, role: AdminRole | null) {
    if (role?.system) {
      this.closeDialog();
      const d = el('dialog', 'op-dialog au-dialog au-dialog-wide');
      d.dataset.testid = 'au-role-view';
      d.addEventListener('close', () => {
        d.remove();
        if (this.dialog === d) this.dialog = null;
        this.cb.changed();
      });
      const head = el('div', 'panel-head');
      head.append(el('h2', '', `Роль: ${role.name}`));
      d.append(head, el('p', 'op-note', 'Готовая роль, её права не меняются.'));
      d.append(this.rights(v, role.permissions, () => {}, true));
      const actions = el('div', 'au-dialog-actions');
      actions.append(
        button('Закрыть', () => this.closeDialog(), 'button primary', 'au-role-view-close'),
      );
      d.append(actions);
      document.body.append(d);
      this.dialog = d;
      d.showModal();
      return;
    }
    let name = role?.name ?? '';
    let base: string = role?.base_role ?? 'analyst';
    const own = (list: readonly string[]) => list.filter((p) => v.me.permissions.includes(p));
    let rights = new Set(editorRights(v, role ? role.permissions : own(templateRights(v, base))));
    this.form(
      role ? `Роль: ${role.name}` : 'Новая роль',
      'au-role-editor',
      'Сохранить роль',
      (body) => {
        const holder = el('div');
        const draw = () =>
          holder.replaceChildren(
            this.rights(
              v,
              [...rights],
              (code, on) => {
                if (on) rights.add(code);
                else rights.delete(code);
              },
              false,
            ),
          );
        body.append(
          field('Название', name, (x) => (name = x), { id: 'au-role-name', max: 60 }),
          select(
            'Основа',
            base,
            TEMPLATES.map((t) => ({ value: t, label: BASE_ROLE_LABELS[t]! })),
            (x) => {
              base = x;
              if (!role) {
                rights = new Set(editorRights(v, own(templateRights(v, base))));
                draw();
              }
            },
            'au-role-base',
          ),
          el(
            'p',
            'op-note',
            role
              ? 'Изменения действуют у всех, кому выдана роль, при следующем запросе.'
              : 'Основа задаёт права по умолчанию. Их можно добавить или убрать.',
          ),
          el(
            'p',
            'op-note',
            'Права выключенных функций здесь не показаны. В роли они остаются как были.',
          ),
          holder,
        );
        draw();
        return () => {
          const problem = roleNameProblem(v, name, role?.id ?? null);
          if (problem) return problem;
          const missing = [...rights].filter((p) => !v.me.permissions.includes(p));
          if (missing.length) return ADMIN_REASONS['RIGHT_NOT_HELD']!;
          return saveRoleCommand(role, name, base, [...rights]);
        };
      },
      undefined,
      true,
    );
  }
  private rights(
    v: AdminView,
    held: readonly string[],
    onChange: (code: string, on: boolean) => void,
    readOnly: boolean,
  ) {
    const wrap = el('div', 'au-rights');
    wrap.dataset.testid = 'au-rights';
    for (const g of v.groups) {
      const set = el('fieldset', 'au-group');
      set.append(el('legend', '', g.title));
      for (const p of g.permissions) {
        const own = v.me.permissions.includes(p.code);
        const fixed =
          readOnly || p.code === 'reports.read' || OWNER_ONLY_PERMISSIONS.includes(p.code) || !own;
        const box = check(
          p.title,
          held.includes(p.code) || p.code === 'reports.read',
          (on) => onChange(p.code, on),
          `au-right-${p.code}`,
        );
        const input = box.querySelector('input')!;
        input.disabled = fixed;
        if (!readOnly && !own) box.title = 'У вас нет этого права';
        if (!readOnly && OWNER_ONLY_PERMISSIONS.includes(p.code)) box.title = 'Только у владельца';
        set.append(box);
      }
      wrap.append(set);
    }
    return wrap;
  }
}

// ------------------------------------------------------------------------ invite page ----
export type InviteCallbacks = {
  info: (token: string) => Promise<{ username: string; name: string }>;
  accept: (token: string, password: string, remember: boolean) => Promise<void>;
  /** Back to the sign-in page (the link is dropped). */
  leave: () => void;
  enabled: () => boolean;
};
/** The page of `#invite=<token>`: who it is for, then the password of at least 16 signs. */
export class InvitePage {
  private state: 'loading' | 'ready' | 'invalid' | 'error' = 'loading';
  private who: { username: string; name: string } | null = null;
  private problem = '';
  private busy = false;
  private started = false;
  constructor(
    private readonly token: string,
    private readonly cb: InviteCallbacks,
    private readonly redraw: () => void,
  ) {}
  private async start() {
    this.started = true;
    if (!this.cb.enabled()) {
      this.state = 'invalid';
      this.problem =
        'Приглашения на этом сервере не включены. Войдите обычным способом или спросите владельца.';
      this.redraw();
      return;
    }
    try {
      this.who = await this.cb.info(this.token);
      this.state = 'ready';
    } catch (e) {
      this.state = e instanceof ApiError && e.code === 'NOT_FOUND' ? 'invalid' : 'error';
      this.problem =
        this.state === 'invalid'
          ? 'Ссылка недействительна: её уже использовали или срок истёк. Попросите владельца прислать новую.'
          : adminError(e);
    }
    this.redraw();
  }
  render(root: HTMLElement) {
    if (!this.started) void this.start();
    const page = el('main', 'login-page'),
      card = el('section', 'login-card au-invite-card');
    card.dataset.testid = 'invite-page';
    card.append(el('h1', '', 'Приглашение в кабинет'));
    page.append(card);
    root.replaceChildren(page);
    const back = button('Перейти ко входу', () => this.cb.leave(), 'button subtle', 'invite-leave');
    if (this.state === 'loading') {
      card.append(el('p', 'muted', 'Проверяем ссылку...'));
      return;
    }
    if (this.state !== 'ready' || !this.who) {
      const n = alert(this.problem);
      n.dataset.testid = 'invite-problem';
      card.append(n);
      if (this.state === 'error')
        card.append(
          button(
            'Повторить',
            () => {
              this.state = 'loading';
              void this.start();
              this.redraw();
            },
            'button primary',
          ),
        );
      card.append(back);
      return;
    }
    const who = el(
      'p',
      'muted',
      `${this.who.name}, придумайте пароль для входа. Ваш логин: ${this.who.username}.`,
    );
    who.dataset.testid = 'invite-who';
    card.append(who);
    const form = el('form', 'login-form');
    // Our own words for a short or repeated password, not the bubble of the browser.
    form.noValidate = true;
    const mk = (label: string, id: string) => {
      const wrap = el('label', 'field');
      const input = el('input');
      input.type = 'password';
      input.autocomplete = 'new-password';
      input.required = true;
      input.minLength = 16;
      input.maxLength = PASSWORD_MAX;
      input.dataset.testid = id;
      wrap.append(el('span', 'field-label', label), input);
      return { wrap, input };
    };
    // The login next to the password, for the password manager of the browser.
    const login = el('input');
    login.type = 'text';
    login.autocomplete = 'username';
    login.value = this.who.username;
    login.hidden = true;
    login.readOnly = true;
    const first = mk('Пароль, не короче 16 знаков', 'invite-password');
    const second = mk('Повторите пароль', 'invite-repeat');
    let remember = true;
    const keep = check(
      'Не выходить на этом устройстве',
      remember,
      (x) => (remember = x),
      'invite-remember',
    );
    keep.classList.add('login-remember');
    const submit = el(
      'button',
      'button primary',
      this.busy ? 'Сохраняем...' : 'Сохранить пароль и войти',
    );
    submit.type = 'submit';
    submit.disabled = this.busy;
    submit.dataset.testid = 'invite-submit';
    const error = el('p', 'notice error');
    error.setAttribute('role', 'alert');
    error.dataset.testid = 'invite-error';
    error.hidden = true;
    form.append(
      login,
      first.wrap,
      second.wrap,
      el('p', 'muted', 'Подойдёт фраза из нескольких слов. Пароль знаете только вы.'),
      keep,
      submit,
      error,
    );
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (this.busy) return;
      const problem = passwordProblem(first.input.value, second.input.value);
      if (problem) {
        error.textContent = problem;
        error.hidden = false;
        return;
      }
      this.busy = true;
      submit.disabled = true;
      submit.textContent = 'Сохраняем...';
      error.hidden = true;
      try {
        await this.cb.accept(this.token, first.input.value, remember);
        first.input.value = second.input.value = '';
      } catch (e) {
        const gone = e instanceof ApiError && e.code === 'NOT_FOUND';
        error.textContent = gone
          ? 'Ссылка недействительна: её уже использовали или срок истёк. Попросите владельца прислать новую.'
          : adminError(e);
        error.hidden = false;
        submit.disabled = false;
        submit.textContent = 'Сохранить пароль и войти';
      } finally {
        this.busy = false;
      }
    });
    card.append(form, back);
  }
}
