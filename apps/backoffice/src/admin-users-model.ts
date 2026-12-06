/**
 * «Администрирование» (cloud 100, docs/operations/backoffice-admin.md, срез 1): the people of the
 * cabinet, their role on each point and the roles of the organization. Shown only when the server
 * reports capabilities.admin_users (BACKOFFICE_USERS_ENABLED and the right admin.users of the
 * «Владелец» role). Every value of the read is checked here before the page draws it.
 */
import { ApiError } from './api.js';

export const ADMIN_SECTION = [
  'admin',
  'Администрирование',
  'Пользователи кабинета, их роли на точках, права ролей и журнал событий',
] as const;
export const ADMIN_PERMISSION = 'admin.users';
/**
 * The rights only the ready role «Владелец» holds (roles.ts BACKOFFICE_ADMIN_PERMISSIONS): the
 * people and roles (cloud 100) and «Настройки точки» (cloud 102). A role of the owner never
 * carries them; the server refuses them as well.
 */
export const OWNER_ONLY_PERMISSIONS: readonly string[] = [ADMIN_PERMISSION, 'admin.settings'];
export const REASON_MIN = 3;
export const REASON_MAX = 500;
export const PASSWORD_MIN = 16;
export const PASSWORD_MAX = 256;
export const USERNAME_RE = /^[a-z][a-z0-9._-]{1,31}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TOKEN = /^[a-f0-9]{64}$/;

export type AdminRoleRef = {
  branch_id: string;
  role_id: string | null;
  role_code: string;
  role_name: string;
  source: 'cabinet' | 'operator';
};
export type AdminUserState = 'active' | 'invited' | 'invite_expired' | 'disabled';
export type AdminUser = {
  actor_id: string;
  name: string;
  username: string | null;
  account: 'operator' | 'cabinet';
  state: AdminUserState;
  last_login_at: string | null;
  invite_expires_at: string | null;
  paused: boolean;
  self: boolean;
  roles: AdminRoleRef[];
};
export type AdminRole = {
  id: string;
  code: string;
  name: string;
  base_role: string;
  permissions: string[];
  system: boolean;
  revision: number;
  holders: number;
};
export type AdminGroup = {
  code: string;
  title: string;
  permissions: { code: string; title: string }[];
};
export type AdminJournalEntry = {
  created_at: string;
  action: string;
  subject: string;
  issuer: string | null;
  reason: string | null;
  branch: string | null;
  previous_role: string | null;
  role: string | null;
};
export type AdminView = {
  branch_id: string;
  me: { actor_id: string; permissions: string[] };
  branches: { id: string; code: string; name: string; manageable: boolean }[];
  users: AdminUser[];
  roles: AdminRole[];
  groups: AdminGroup[];
  journal: AdminJournalEntry[];
  rules: {
    invite_hours: number;
    password_min: number;
    login_failures: number;
    login_pause_minutes: number;
  };
};

export const adminUsersAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Record<string, unknown>)['admin_users'] === true,
  );

// ------------------------------------------------------------------------- parsing ----
type Raw = Record<string, unknown>;
function bad(): never {
  throw new ApiError('INVALID_RESPONSE');
}
const obj = (v: unknown): Raw =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : bad();
const arr = (v: unknown, max = 1000): unknown[] =>
  Array.isArray(v) && v.length <= max ? v : bad();
const str = (v: unknown, max = 500): string =>
  typeof v === 'string' && v.length <= max ? v : bad();
const optStr = (v: unknown, max = 500): string | null => (v === null ? null : str(v, max));
const id = (v: unknown): string => (typeof v === 'string' && UUID.test(v) ? v : bad());
const bool = (v: unknown): boolean => (typeof v === 'boolean' ? v : bad());
const int = (v: unknown): number =>
  Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : bad();
const time = (v: unknown): string | null => {
  if (v === null) return null;
  const s = str(v, 40);
  return Number.isFinite(Date.parse(s)) ? s : bad();
};
function oneOf<T extends string>(v: unknown, values: readonly T[]): T {
  return typeof v === 'string' && (values as readonly string[]).includes(v) ? (v as T) : bad();
}
const perms = (v: unknown) => arr(v, 200).map((p) => str(p, 60));

/** The answer of GET .../admin/users for `branch`; INVALID_RESPONSE on anything unexpected. */
export function adminView(value: unknown, branch: string): AdminView {
  const v = obj(value);
  if (v['schema_version'] !== 1 || v['branch_id'] !== branch) bad();
  const me = obj(v['me']);
  const rules = obj(v['rules']);
  return {
    branch_id: branch,
    me: { actor_id: id(me['actor_id']), permissions: perms(me['permissions']) },
    branches: arr(v['branches'], 500).map((x) => {
      const b = obj(x);
      return {
        id: id(b['id']),
        code: str(b['code'], 100),
        name: str(b['name'], 200),
        manageable: bool(b['manageable']),
      };
    }),
    users: arr(v['users'], 500).map((x) => {
      const u = obj(x);
      return {
        actor_id: id(u['actor_id']),
        name: str(u['name'], 200),
        username: optStr(u['username'], 32),
        account: oneOf(u['account'], ['operator', 'cabinet'] as const),
        state: oneOf(u['state'], ['active', 'invited', 'invite_expired', 'disabled'] as const),
        last_login_at: time(u['last_login_at']),
        invite_expires_at: time(u['invite_expires_at']),
        paused: bool(u['paused']),
        self: bool(u['self']),
        roles: arr(u['roles'], 500).map((y) => {
          const r = obj(y);
          return {
            branch_id: id(r['branch_id']),
            role_id: r['role_id'] === null ? null : id(r['role_id']),
            role_code: str(r['role_code'], 60),
            role_name: str(r['role_name'], 100),
            source: oneOf(r['source'], ['cabinet', 'operator'] as const),
          };
        }),
      };
    }),
    roles: arr(v['roles'], 200).map((x) => {
      const r = obj(x);
      return {
        id: id(r['id']),
        code: str(r['code'], 60),
        name: str(r['name'], 100),
        base_role: str(r['base_role'], 40),
        permissions: perms(r['permissions']),
        system: bool(r['system']),
        revision: int(r['revision']),
        holders: int(r['holders']),
      };
    }),
    groups: arr(v['groups'], 50).map((x) => {
      const g = obj(x);
      return {
        code: str(g['code'], 40),
        title: str(g['title'], 100),
        permissions: arr(g['permissions'], 50).map((y) => {
          const p = obj(y);
          return { code: str(p['code'], 60), title: str(p['title'], 200) };
        }),
      };
    }),
    journal: arr(v['journal'], 200).map((x) => {
      const j = obj(x);
      return {
        created_at: time(j['created_at']) ?? bad(),
        action: str(j['action'], 40),
        subject: str(j['subject'], 200),
        issuer: optStr(j['issuer'], 200),
        reason: optStr(j['reason'], 500),
        branch: optStr(j['branch'], 200),
        previous_role: optStr(j['previous_role'], 60),
        role: optStr(j['role'], 60),
      };
    }),
    rules: {
      invite_hours: int(rules['invite_hours']),
      password_min: int(rules['password_min']),
      login_failures: int(rules['login_failures']),
      login_pause_minutes: int(rules['login_pause_minutes']),
    },
  };
}

/** A one-time secret of an answer (invite or reset): exactly 64 hex, or nothing is shown. */
export function inviteToken(value: unknown): string | null {
  const t = value && typeof value === 'object' ? (value as Raw)['invite_token'] : undefined;
  return typeof t === 'string' && TOKEN.test(t) ? t : null;
}
/** The link the owner hands over: the token stays after `#`, never sent to a server log. */
export const inviteLink = (origin: string, token: string) =>
  `${origin}/backoffice/#invite=${token}`;
/** `#invite=<64 hex>` of the address, or null. */
export function inviteFromHash(hash: string): string | null {
  const m = /^#invite=([a-f0-9]{64})$/.exec(hash);
  return m ? m[1]! : null;
}

// ---------------------------------------------------------------------- words ----
export const STATE_LABELS: Record<AdminUserState, string> = {
  active: 'Работает',
  invited: 'Приглашён',
  invite_expired: 'Приглашение истекло',
  disabled: 'Отключён',
};
export const ACTION_LABELS: Record<string, string> = {
  invite: 'Приглашение',
  set_role: 'Смена роли',
  disable: 'Отключение',
  enable: 'Включение',
  reset_password: 'Сброс пароля',
  save_role: 'Роль сохранена',
  owner: 'Назначен владелец',
};
export const BASE_ROLE_LABELS: Record<string, string> = {
  owner: 'Владелец',
  manager: 'Управляющий',
  shift_manager: 'Старший смены',
  accountant: 'Бухгалтер',
  analyst: 'Аналитик',
};
/** The ready roles a new role may start from (the owner is never a template). */
export const TEMPLATES = ['manager', 'shift_manager', 'accountant', 'analyst'] as const;
/** Precise answers of the commands, in words (ApiError.reason). */
export const ADMIN_REASONS: Record<string, string> = {
  USERNAME_TAKEN: 'Этот логин уже занят. Придумайте другой.',
  LAST_OWNER: 'Это последний владелец организации. Сначала назначьте владельцем другого человека.',
  SELF: 'Себя нельзя отключить или сбросить себе пароль. Попросите другого владельца.',
  RIGHT_NOT_HELD: 'В роли есть право, которого нет у вас. Уберите его или попросите владельца.',
  NOT_CABINET_ACCOUNT:
    'У этого человека вход по файлу доступа. Отключить его или сбросить пароль может оператор.',
  ROLE_NAME_TAKEN: 'Роль с таким названием уже есть. Выберите другое название.',
  ROLE_STALE: 'Роль уже изменили. Обновите страницу и повторите.',
  SYSTEM_ROLE: 'Готовые роли не меняются. Создайте свою роль на их основе.',
};

export function userStateText(u: AdminUser): string {
  return u.paused && u.state === 'active'
    ? 'Вход приостановлен после неверных паролей'
    : STATE_LABELS[u.state];
}
/** «05.12.2026 14:30» in Almaty, or «нет». */
export function when(value: string | null): string {
  if (!value) return 'нет';
  const d = new Date(value);
  const parts = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Asia/Almaty',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('day')}.${get('month')}.${get('year')} ${get('hour')}:${get('minute')}`;
}
/** The role of a person on `branch`, or null without access there. */
export const roleOn = (u: AdminUser, branch: string) =>
  u.roles.find((r) => r.branch_id === branch) ?? null;
/** «Владелец (Центр), Аналитик (Аэропорт)». */
export function rolesText(view: AdminView, u: AdminUser): string {
  if (!u.roles.length) return 'Нет доступа';
  return u.roles
    .map((r) => {
      const b = view.branches.find((x) => x.id === r.branch_id);
      return `${r.role_name} (${b?.name ?? 'точка'})`;
    })
    .join(', ');
}
export function journalText(j: AdminJournalEntry): string {
  const head = ACTION_LABELS[j.action] ?? j.action;
  const change =
    j.previous_role !== null || j.role !== null
      ? `: ${j.previous_role ? (BASE_ROLE_LABELS[j.previous_role] ?? j.previous_role) : 'нет'} → ${j.role ? (BASE_ROLE_LABELS[j.role] ?? j.role) : 'нет доступа'}`
      : '';
  return head + change;
}

// ---------------------------------------------------------------------- checks ----
export function reasonProblem(reason: string): string | null {
  const r = reason.trim();
  if (r.length < REASON_MIN) return 'Укажите причину: хотя бы три буквы.';
  if (r.length > REASON_MAX) return 'Причина слишком длинная: не больше 500 знаков.';
  return null;
}
export function usernameProblem(username: string): string | null {
  const u = username.trim().toLowerCase();
  if (!u) return 'Укажите логин.';
  if (!USERNAME_RE.test(u))
    return 'Логин: латинские буквы, цифры, точка, дефис или подчёркивание, от 2 до 32 знаков, первым идёт буква.';
  return null;
}
export function nameProblem(name: string): string | null {
  const n = name.trim();
  return n.length < 2 || n.length > 100 ? 'Имя: от 2 до 100 знаков.' : null;
}
export function passwordProblem(
  password: string,
  repeat: string,
  min = PASSWORD_MIN,
): string | null {
  if (password.length < min) return `Пароль должен быть не короче ${min} знаков.`;
  if (password.length > PASSWORD_MAX) return 'Пароль слишком длинный: не больше 256 знаков.';
  if (password !== repeat) return 'Пароли не совпадают.';
  return null;
}
export function roleNameProblem(
  view: AdminView,
  name: string,
  roleId: string | null,
): string | null {
  const n = name.trim();
  if (n.length < 2 || n.length > 60) return 'Название роли: от 2 до 60 знаков.';
  const same = view.roles.find(
    (r) => r.id !== roleId && r.name.trim().toLowerCase() === n.toLowerCase(),
  );
  return same ? 'Роль с таким названием уже есть.' : null;
}
/** The roles the owner may give: every role whose rights the owner holds. */
export function assignableRoles(view: AdminView): AdminRole[] {
  return view.roles.filter((r) => r.permissions.every((p) => view.me.permissions.includes(p)));
}
/** The points where the signed-in person keeps the people (admin.users there). */
export const manageableBranches = (view: AdminView) => view.branches.filter((b) => b.manageable);
/** The rights of a template, as a starting point of a new role. */
export function templateRights(view: AdminView, base: string): string[] {
  const r = view.roles.find((x) => x.system && x.code === base);
  return r ? r.permissions.filter((p) => !OWNER_ONLY_PERMISSIONS.includes(p)) : ['reports.read'];
}
/**
 * The rights the editor shows: those of the groups of the answer. The server lists a P1 right only
 * while its feature is on (backoffice-admin.md «Срез 1»); a right outside the groups is never
 * drawn or sent, and the server keeps it in the stored role as it was.
 */
export function editorRights(view: AdminView, list: readonly string[]): string[] {
  const shown = new Set(view.groups.flatMap((g) => g.permissions.map((p) => p.code)));
  return list.filter((p) => shown.has(p));
}
/** The command of the role editor; reports.read is always part of a role. */
export function saveRoleCommand(
  role: AdminRole | null,
  name: string,
  base: string,
  permissions: readonly string[],
) {
  const set = new Set(permissions);
  set.add('reports.read');
  for (const p of OWNER_ONLY_PERMISSIONS) set.delete(p);
  return {
    type: 'save_role' as const,
    ...(role ? { role_id: role.id, expected_revision: role.revision } : {}),
    name: name.trim(),
    base_role: base,
    permissions: [...set],
  };
}
