import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';
import { transaction, type DatabaseClient, type DatabasePool } from '@pickchick/database';
import {
  backofficeUsersEnabled,
  bearerManager,
  branchAccess,
  managerTokenHash,
  type UserRoleGrant,
} from '@pickchick/catalog-admin';
import { BackofficeError, parse } from './model.js';
import {
  BACKOFFICE_ADMIN_PERMISSIONS,
  BACKOFFICE_ALL_PERMISSIONS,
  BACKOFFICE_PERMISSIONS,
  SYSTEM_ROLE_IDS,
  SYSTEM_ROLE_NAMES,
  can,
  permissionsOf,
  requirePermission,
  resolveBackofficeRole,
  systemRolePermissions,
  type BackofficeAnyPermission,
  type BackofficeRole,
  type SystemRoleCode,
} from './roles.js';
import { featureAvailability, featureRightLists } from './feature-rights.js';
import type { BackofficeOptions } from './stops.js';

/**
 * «Администрирование», slice 1 «Пользователи и роли» (cloud 100, owner 05.12.2026;
 * docs/operations/backoffice-admin.md «Срез 1»), behind BACKOFFICE_USERS_ENABLED (default off).
 *
 * - The cabinet screens «Пользователи» and «Роли» (read, command) need admin.users on the point of
 *   the request, a right of the ready role «Владелец» only. A role is given on a point where the
 *   issuer holds admin.users too, and only when the issuer holds every right of that role there.
 * - Refused: disabling or resetting oneself (SELF), any change that leaves the organization
 *   without an active owner (LAST_OWNER), a right the issuer lacks (RIGHT_NOT_HELD).
 * - Every change goes to bo_access_audit (source 'cabinet', who, reason) through the SECURITY
 *   DEFINER function of cloud 100; the journals are append-only.
 * - Sign-in (`session`): only the cabinet server calls it, with the service key, over the internal
 *   route. An invite is a one-time link valid 24 hours; the person sets the password (16-256
 *   characters, the rule of the private staff file); a password is a scrypt verifier N=2^17 as in
 *   apps/backoffice/staff-auth.mjs; five failures in a row pause the login for 15 minutes; a
 *   session is 12 hours, or 30 days with «Не выходить». Disabling, resetting or changing the role
 *   never needs the old session to end by itself: disabling and resetting revoke every session.
 * - «Права P1 видны в роли, только пока включена их функция»: the role editor lists a P1 or
 *   second-wave right only while its feature is available (feature-rights.ts, the same list as
 *   permissions[] of GET branches/:id). A saved own role keeps its hidden rights exactly as they
 *   were; a hidden right in the request is ignored, so the editor can neither give nor take one.
 */
export const ADMIN_USERS = Symbol('ADMIN_USERS');
export const ADMIN_USERS_PERMISSION = 'admin.users' as const;
export const INVITE_HOURS = 24;
export const SESSION_HOURS = { remembered: 30 * 24, browser: 12 } as const;
export const LOGIN_FAILURES = 5;
export const LOGIN_PAUSE_MINUTES = 15;
export const PASSWORD = { min: 16, max: 256 } as const;

type Db = Pick<DatabaseClient, 'query'>;
const fail = (code: ConstructorParameters<typeof BackofficeError>[0], reason?: Reason): never => {
  throw new BackofficeError(code, reason);
};
type Reason = ConstructorParameters<typeof BackofficeError>[1];
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

/** The rights of the «роль × право» table by group, in the order of iiko (owner 05.12.2026). */
export const PERMISSION_GROUPS: readonly {
  code: string;
  title: string;
  permissions: readonly { code: BackofficeAnyPermission; title: string }[];
}[] = Object.freeze([
  {
    code: 'reports',
    title: 'Отчёты',
    permissions: [{ code: 'reports.read', title: 'Смотреть отчёты, заказы и стоп-листы' }],
  },
  {
    code: 'finance',
    title: 'Финансы',
    permissions: [
      { code: 'finance.read', title: 'Смотреть финансы' },
      { code: 'finance.write', title: 'Вносить финансовые операции' },
    ],
  },
  {
    code: 'reconciliation',
    title: 'Сверка оплат',
    permissions: [
      { code: 'reconciliation.read', title: 'Смотреть сверку' },
      { code: 'reconciliation.write', title: 'Закрывать и открывать день сверки' },
    ],
  },
  {
    code: 'staff',
    title: 'Персонал',
    permissions: [
      { code: 'workforce.read', title: 'Смотреть табель и начисления' },
      { code: 'workforce.write', title: 'Править график, табель и ставки' },
      { code: 'staff.positions', title: 'Должности и состав кассы' },
      { code: 'staff.pin', title: 'ПИН для кассы' },
      { code: 'staff.assign', title: 'Расставлять по станциям' },
      { code: 'staff.assign_override', title: 'Ставить на станцию вне должности' },
    ],
  },
  {
    code: 'records',
    title: 'Справочники и меню',
    permissions: [
      { code: 'records.write', title: 'Менять меню, промо и справочники, публиковать' },
      { code: 'register.settings', title: 'Справочники кассы' },
    ],
  },
  {
    code: 'discounts',
    title: 'Скидки',
    permissions: [{ code: 'discounts.write', title: 'Создавать и менять скидки' }],
  },
  {
    code: 'nomenclature',
    title: 'Номенклатура и техкарты',
    permissions: [
      { code: 'nomenclature.write', title: 'Редактировать номенклатуру' },
      { code: 'charts.write', title: 'Техкарты с сегодняшнего дня' },
      { code: 'charts.write_past', title: 'Техкарты задним числом' },
      { code: 'stock_records.write', title: 'Ингредиенты и рецепты' },
      { code: 'menu_links.write', title: 'Связи меню и склада' },
      { code: 'menu_links.approve', title: 'Утверждать связи меню и склада' },
    ],
  },
  {
    code: 'stock',
    title: 'Склад',
    permissions: [
      { code: 'stock.receipt', title: 'Приход' },
      { code: 'stock.waste', title: 'Списание' },
      { code: 'stock.count', title: 'Инвентаризация' },
      { code: 'stock.production', title: 'Производство' },
      { code: 'stock.reverse', title: 'Сторно документа' },
      { code: 'stock.settings', title: 'Настройки списания' },
      { code: 'consumption.write', title: 'Очередь списания по продажам' },
      { code: 'store_docs.write', title: 'Складские документы с сегодняшнего дня' },
      { code: 'store_docs.write_past', title: 'Складские документы задним числом' },
      { code: 'suppliers.write', title: 'Поставщики и цены' },
      { code: 'supply.write', title: 'Заявки на закупку' },
      { code: 'supply.close', title: 'Принимать и отменять заявки' },
    ],
  },
  {
    code: 'stops',
    title: 'Стопы',
    permissions: [{ code: 'stops.write', title: 'Ставить и снимать стопы' }],
  },
  {
    code: 'orders',
    title: 'Заказы и возвраты',
    permissions: [
      { code: 'orders.cancel', title: 'Отменять неоплаченные заказы' },
      { code: 'orders.refund', title: 'Возвраты' },
    ],
  },
  {
    code: 'devices',
    title: 'Устройства',
    permissions: [
      { code: 'devices.write', title: 'Подключать и отключать устройства' },
      { code: 'restore_reviews.write', title: 'Проверка восстановления точки' },
    ],
  },
  {
    code: 'shift',
    title: 'Смена менеджера',
    permissions: [
      { code: 'manager_shifts.write', title: 'Открывать и закрывать смену менеджера' },
      { code: 'manager_shifts.template', title: 'Чек-лист смены' },
      { code: 'cash_shifts.accept', title: 'Принимать кассовые смены' },
    ],
  },
  {
    code: 'admin',
    title: 'Администрирование',
    permissions: [
      { code: 'admin.users', title: 'Пользователи и роли' },
      // Cloud 101: «Журнал событий» of the cash desk and the office (read only).
      { code: 'audit.read', title: 'Журнал событий' },
      // Cloud 102: «Настройки точки», only the ready role «Владелец».
      { code: 'admin.settings', title: 'Настройки точки' },
    ],
  },
]);

/** Cloud 100 is applied and the current role reads its relations. */
export async function adminUsersReadable(db: Db): Promise<boolean> {
  const r = await db.query<{ ok: boolean | null }>(
    `SELECT to_regclass('bo_cabinet_accounts') IS NOT NULL
      AND bool_and(has_table_privilege(current_user, to_regclass(t), 'SELECT')) AS ok
     FROM unnest(ARRAY['bo_roles','bo_user_roles','bo_cabinet_accounts','bo_cabinet_sessions']) t`,
  );
  return r.rows[0]?.ok === true;
}
/** The rights of `admin-users-owner.mjs grants on` (the readiness check of /health/ready). */
export async function adminUsersWritable(db: Db): Promise<boolean> {
  if (!(await adminUsersReadable(db))) return false;
  const r = await db.query<{ ok: boolean | null }>(
    `SELECT bool_and(has_table_privilege(current_user, to_regclass(t), 'INSERT'))
      AND has_column_privilege(current_user,'bo_cabinet_accounts','state','UPDATE')
      AND has_column_privilege(current_user,'bo_cabinet_accounts','password_hash','UPDATE')
      AND has_column_privilege(current_user,'bo_cabinet_sessions','revoked_at','UPDATE')
      AND has_column_privilege(current_user,'bo_roles','permissions','UPDATE')
      AND has_function_privilege(current_user,'bo_cabinet_add_manager(uuid,uuid,text,text)','EXECUTE')
      AND has_function_privilege(current_user,'bo_cabinet_add_branch(uuid,uuid,uuid)','EXECUTE')
      AND has_function_privilege(current_user,
        'bo_cabinet_audit(uuid,uuid,uuid,text,text,uuid,text,text,jsonb)','EXECUTE') AS ok
     FROM unnest(ARRAY['bo_roles','bo_user_roles','bo_cabinet_accounts','bo_cabinet_sessions']) t`,
  );
  return r.rows[0]?.ok === true;
}

/**
 * The rights the editor shows: every P0 right, the P1 and second-wave rights of the available
 * features (`p1`, `p2`) and the two rights of «Владелец».
 */
export function shownRights(
  p1: readonly string[] = [],
  p2: readonly string[] = [],
): ReadonlySet<string> {
  return new Set<string>([
    ...BACKOFFICE_PERMISSIONS,
    ...p1,
    ...p2,
    ...BACKOFFICE_ADMIN_PERMISSIONS,
  ]);
}
/** The «роль × право» groups with the shown rights only; a group left empty is not listed. */
export const shownGroups = (shown: ReadonlySet<string>) =>
  PERMISSION_GROUPS.map((g) => ({
    ...g,
    permissions: g.permissions.filter((p) => shown.has(p.code)),
  })).filter((g) => g.permissions.length > 0);
/**
 * The rights of a saved own role: the shown rights of the request and every hidden right the role
 * already had (also a right this release does not know), in the order of permissions[].
 */
export function savedRights(
  stored: readonly string[],
  requested: readonly string[],
  shown: ReadonlySet<string>,
): string[] {
  const keep = stored.filter((p) => !shown.has(p));
  const asked = requested.filter((p) => shown.has(p));
  return [
    ...BACKOFFICE_ALL_PERMISSIONS.filter((p) => asked.includes(p) || keep.includes(p)),
    ...keep.filter((p) => !(BACKOFFICE_ALL_PERMISSIONS as readonly string[]).includes(p)),
  ];
}

// ------------------------------------------------------------------------ passwords ----
const derive = promisify(scrypt) as (
  password: string,
  salt: string,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;
/** The scrypt parameters of apps/backoffice/staff-auth.mjs (N=2^17, 128 MiB per call). */
const SCRYPT = { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
/**
 * The verifier the API checks: scrypt of the password with the hex salt as a string, 32 bytes. The
 * operator moves a login of the private staff file into the database only while this equals the
 * file's STAFF_SCRYPT (infra/backoffice-login/accounts.mjs to-db); otherwise the person needs an
 * invite.
 */
export const CABINET_SCRYPT = Object.freeze({ N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, keylen: 32 });
let running = 0;
const waiting: (() => void)[] = [];
/** At most two scrypt calls at once in this process, a short queue, then 503. */
async function slot<T>(task: () => Promise<T>): Promise<T> {
  if (running >= 2) {
    if (waiting.length >= 8) fail('SERVICE_UNAVAILABLE');
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else running++;
  try {
    return await task();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}
export async function hashCabinetPassword(
  password: string,
  salt = randomBytes(16).toString('hex'),
) {
  if (password.length < PASSWORD.min || password.length > PASSWORD.max) fail('INVALID_REQUEST');
  return {
    salt,
    hash: (await slot(() => derive(password, salt, CABINET_SCRYPT.keylen, SCRYPT))).toString('hex'),
  };
}
async function passwordMatches(password: string, salt: string, hash: string) {
  const derived = await slot(() => derive(password, salt, CABINET_SCRYPT.keylen, SCRYPT));
  return timingSafeEqual(derived, Buffer.from(hash, 'hex'));
}
// An unknown login still runs one scrypt, so the answer time does not tell which logins exist.
const DECOY = { salt: randomBytes(16).toString('hex'), hash: randomBytes(32).toString('hex') };

// -------------------------------------------------------------------------- inputs ----
const Username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z][a-z0-9._-]{1,31}$/);
const Reason = z.string().trim().min(3).max(500);
const Name = z.string().trim().min(2).max(100);
const RoleName = z.string().trim().min(2).max(60);
const Permission = z.enum(BACKOFFICE_ALL_PERMISSIONS as [string, ...string[]]);
const Template = z.enum(['manager', 'shift_manager', 'accountant', 'analyst']);
export const AdminCommand = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('invite'),
    name: Name,
    username: Username,
    branch_id: z.uuid(),
    role_id: z.uuid(),
  }),
  z.strictObject({
    type: z.literal('set_role'),
    actor_id: z.uuid(),
    branch_id: z.uuid(),
    role_id: z.uuid().nullable(),
  }),
  z.strictObject({ type: z.literal('disable'), actor_id: z.uuid() }),
  z.strictObject({ type: z.literal('enable'), actor_id: z.uuid() }),
  z.strictObject({ type: z.literal('reset_password'), actor_id: z.uuid() }),
  z.strictObject({
    type: z.literal('save_role'),
    role_id: z.uuid().optional(),
    expected_revision: z.number().int().min(1).optional(),
    name: RoleName,
    base_role: Template,
    permissions: z.array(Permission).max(100),
  }),
]);
export const AdminRequest = z.strictObject({ reason: Reason, command: AdminCommand });
export type AdminCommandInput = z.infer<typeof AdminCommand>;
const Secret = z.string().regex(/^[a-f0-9]{64}$/);
export const SessionRequest = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('login'),
    username: z.string().max(80),
    password: z.string().max(256),
    remember: z.boolean(),
  }),
  z.strictObject({ action: z.literal('invite'), invite: Secret }),
  z.strictObject({
    action: z.literal('accept'),
    invite: Secret,
    password: z.string().max(256),
    remember: z.boolean(),
  }),
  z.strictObject({ action: z.literal('logout'), token: Secret }),
]);

// --------------------------------------------------------------------------- roles ----
type RoleRow = {
  id: string;
  organization_id: string | null;
  code: string;
  name: string;
  base_role: UserRoleGrant['base_role'];
  permissions: string[];
  system: boolean;
  revision: number;
};
const SYSTEM_CODES = Object.keys(SYSTEM_ROLE_IDS) as SystemRoleCode[];
/** A role of the organization or a ready one, as the runtime sees it (ready rights from code). */
function roleView(row: RoleRow) {
  const system = row.system && (SYSTEM_CODES as string[]).includes(row.code);
  return {
    id: row.id,
    code: row.code,
    name: system ? SYSTEM_ROLE_NAMES[row.code as SystemRoleCode] : row.name,
    base_role: row.base_role,
    permissions: system
      ? systemRolePermissions(row.code as SystemRoleCode)
      : row.permissions.filter((p) =>
          (BACKOFFICE_ALL_PERMISSIONS as readonly string[]).includes(p),
        ),
    system,
    revision: row.revision,
  };
}
async function rolesOf(db: Db, organization: string) {
  return (
    await db.query<RoleRow>(
      `SELECT id,organization_id,code,name,base_role,permissions,system,revision FROM bo_roles
       WHERE system OR organization_id=$1 ORDER BY system DESC,
         array_position(ARRAY['owner','manager','shift_manager','accountant','analyst'],code),lower(name),id`,
      [organization],
    )
  ).rows.map(roleView);
}
// ---------------------------------------------------------------------------- core ----
type Issuer = { id: string; organization_id: string; name: string; role: BackofficeRole };
export interface AdminUsersOptions {
  /** BACKOFFICE_ENABLED and BACKOFFICE_USERS_ENABLED. */
  enabled: boolean;
  /** BACKOFFICE_ROLES_ENABLED: the designations count in the role shown for a grant. */
  rolesEnabled?: boolean;
  /**
   * The back-office flags (backofficeOptions with the P1 and second-wave options of the API): which
   * features are available, so which P1 rights the role editor shows. None: no P1 right is shown.
   */
  features?: BackofficeOptions;
  now?: () => Date;
}
export class AdminUsers {
  private readonly now: () => Date;
  constructor(
    private readonly pool: DatabasePool,
    private readonly options: AdminUsersOptions,
  ) {
    this.now = options.now ?? (() => new Date());
  }
  private on() {
    if (!this.options.enabled) fail('NOT_FOUND');
  }
  /** The role of a person on a point: the cabinet role, or the grant as the back office sees it. */
  private async roleOn(db: Db, actor: string, organization: string, branch: string) {
    const access = await branchAccess(db, actor, organization, branch, {
      lock: false,
      users: true,
    });
    if (!access) return null;
    const { role } = await resolveBackofficeRole(
      db,
      actor,
      branch,
      access.role,
      this.options.rolesEnabled === true,
      access.user,
    );
    return { role, user: access.user };
  }
  /** The P1 and second-wave rights of the available features and the rights the editor shows. */
  private async rights(db: Db) {
    const { p1, p2 } = featureRightLists(
      await featureAvailability(db, this.options.features ?? {}),
    );
    return { p1, p2, shown: shownRights(p1, p2) };
  }
  /** Bearer, point and admin.users there (the cabinet screens). */
  private async scope(db: Db, token: string, branch: string): Promise<Issuer> {
    this.on();
    parse(z.uuid(), branch);
    if (!/^[a-f0-9]{64}$/.test(token)) fail('UNAUTHORIZED');
    if (!(await adminUsersReadable(db))) fail('NOT_READY');
    const person = await bearerManager(db, token, { users: true });
    if (!person) return fail('UNAUTHORIZED');
    const access = await this.roleOn(db, person.id, person.organization_id, branch);
    if (!access) return fail('FORBIDDEN');
    requirePermission(access.role, ADMIN_USERS_PERMISSION);
    return { ...person, role: access.role };
  }

  /** «Пользователи» and «Роли»: people, their roles per point, the roles, the journal. */
  async read(token: string, branch: string) {
    this.on();
    return transaction(this.pool, async (db) => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const issuer = await this.scope(db, token, branch);
      const org = issuer.organization_id;
      const branches = (
        await db.query<{ id: string; code: string; name: string }>(
          'SELECT id,code,name FROM branches WHERE organization_id=$1 ORDER BY code,id',
          [org],
        )
      ).rows;
      const managed = new Set<string>();
      for (const b of branches) {
        const mine = await this.roleOn(db, issuer.id, org, b.id);
        if (mine && can(mine.role, ADMIN_USERS_PERMISSION)) managed.add(b.id);
      }
      const people = (
        await db.query<{
          id: string;
          name: string;
          username: string | null;
          state: string | null;
          last_login_at: Date | null;
          invite_expires_at: Date | null;
          locked_until: Date | null;
          scope: string[];
        }>(
          `SELECT m.id,m.name,a.username,a.state,a.last_login_at,a.invite_expires_at,a.locked_until,
             coalesce(array_agg(s.branch_id) FILTER (WHERE s.branch_id IS NOT NULL),'{}') scope
           FROM catalog_managers m
           LEFT JOIN bo_cabinet_accounts a ON a.actor_id=m.id
           LEFT JOIN catalog_manager_branches s ON s.actor_id=m.id AND s.organization_id=m.organization_id
           WHERE m.organization_id=$1 AND m.revoked_at IS NULL
           GROUP BY m.id,a.actor_id ORDER BY lower(m.name),m.id LIMIT 500`,
          [org],
        )
      ).rows;
      const now = this.now().getTime();
      const users = [];
      for (const p of people) {
        const roles = [];
        for (const b of branches) {
          if (!p.scope.includes(b.id)) continue;
          const r = await this.roleOn(db, p.id, org, b.id);
          if (!r) continue;
          roles.push({
            branch_id: b.id,
            role_id: typeof r.role === 'string' ? (r.user?.id ?? null) : r.role.id,
            role_code: typeof r.role === 'string' ? r.role : r.role.code,
            role_name: typeof r.role === 'string' ? SYSTEM_ROLE_NAMES[r.role] : r.role.name,
            source: r.user ? 'cabinet' : 'operator',
          });
        }
        users.push({
          actor_id: p.id,
          name: p.name,
          username: p.username,
          // A login of the private staff file (or a bare token) has no cabinet account.
          account: p.state === null ? 'operator' : 'cabinet',
          state:
            p.state === null
              ? 'active'
              : p.state === 'invited' && (p.invite_expires_at?.getTime() ?? 0) <= now
                ? 'invite_expired'
                : p.state,
          last_login_at: p.last_login_at?.toISOString() ?? null,
          invite_expires_at: p.invite_expires_at?.toISOString() ?? null,
          paused: (p.locked_until?.getTime() ?? 0) > now,
          self: p.id === issuer.id,
          roles,
        });
      }
      const roles = await rolesOf(db, org);
      const rights = await this.rights(db);
      const holders = (
        await db.query<{ role_id: string; n: number }>(
          `SELECT role_id,count(*)::int n FROM (SELECT DISTINCT ON(actor_id,branch_id) role_id
             FROM bo_user_roles WHERE organization_id=$1 ORDER BY actor_id,branch_id,id DESC) x
           WHERE role_id IS NOT NULL GROUP BY role_id`,
          [org],
        )
      ).rows;
      const journal = (
        await db.query<{
          created_at: Date;
          action: string;
          subject: string;
          issuer: string | null;
          reason: string | null;
          branch: string | null;
          previous_role: string | null;
          role: string | null;
        }>(
          `SELECT a.created_at,a.action,m.name subject,i.name issuer,a.reason,b.name branch,
             a.previous_role,a.role
           FROM bo_access_audit a JOIN catalog_managers m ON m.id=a.actor_id
           LEFT JOIN catalog_managers i ON i.id=a.issued_by
           LEFT JOIN branches b ON b.id=a.branch_id
           WHERE a.organization_id=$1 ORDER BY a.created_at DESC,a.id LIMIT 100`,
          [org],
        )
      ).rows;
      return {
        schema_version: 1,
        branch_id: branch,
        me: {
          actor_id: issuer.id,
          permissions: permissionsOf(issuer.role, rights.p1, rights.p2),
        },
        branches: branches.map((b) => ({ ...b, manageable: managed.has(b.id) })),
        users,
        // A right of a feature that is not available is not shown (it stays in the stored role).
        roles: roles.map((r) => ({
          ...r,
          permissions: r.permissions.filter((p) => rights.shown.has(p)),
          holders: holders.find((h) => h.role_id === r.id)?.n ?? 0,
        })),
        groups: shownGroups(rights.shown),
        journal: journal.map((j) => ({ ...j, created_at: j.created_at.toISOString() })),
        rules: {
          invite_hours: INVITE_HOURS,
          password_min: PASSWORD.min,
          login_failures: LOGIN_FAILURES,
          login_pause_minutes: LOGIN_PAUSE_MINUTES,
        },
      };
    });
  }

  /** The commands of both screens (module comment); one organization lock each. */
  async command(token: string, branch: string, input: unknown) {
    this.on();
    const body = parse(AdminRequest, input);
    return transaction(this.pool, async (db) => {
      const issuer = await this.scope(db, token, branch);
      const org = issuer.organization_id;
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['bo:users:' + org]);
      const c = body.command;
      const audit = (
        subject: string,
        action: string,
        details: Record<string, unknown>,
        point: string | null = null,
        previous: string | null = null,
        role: string | null = null,
      ) =>
        db.query('SELECT bo_cabinet_audit($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)', [
          subject,
          org,
          point,
          previous,
          role,
          issuer.id,
          body.reason,
          action,
          JSON.stringify(details),
        ]);
      switch (c.type) {
        case 'invite': {
          const role = await this.grantable(db, issuer, c.branch_id, c.role_id);
          const taken = (
            await db.query('SELECT 1 FROM bo_cabinet_accounts WHERE username=$1', [c.username])
          ).rows[0];
          if (taken) fail('CONFLICT', 'USERNAME_TAKEN');
          const actor = randomUUID();
          // A bearer nobody knows: the person signs in with a cabinet session only.
          await db.query('SELECT bo_cabinet_add_manager($1,$2,$3,$4)', [
            actor,
            org,
            c.name,
            managerTokenHash(randomBytes(32).toString('hex')),
          ]);
          const invite = randomBytes(32).toString('hex');
          const expires = new Date(this.now().getTime() + INVITE_HOURS * 3600_000);
          await db.query(
            `INSERT INTO bo_cabinet_accounts(actor_id,organization_id,username,state,invite_hash,
               invite_expires_at,created_by) VALUES($1,$2,$3,'invited',$4,$5,$6)`,
            [actor, org, c.username, sha(invite), expires, issuer.id],
          );
          await this.setRole(db, issuer, actor, c.branch_id, role.id, body.reason);
          await audit(actor, 'invite', { username: c.username }, c.branch_id, null, role.code);
          return {
            actor_id: actor,
            username: c.username,
            // Shown once: only its SHA-256 is kept.
            invite_token: invite,
            invite_expires_at: expires.toISOString(),
          };
        }
        case 'set_role': {
          const subject = await this.person(db, org, c.actor_id);
          const role =
            c.role_id === null ? null : await this.grantable(db, issuer, c.branch_id, c.role_id);
          if (c.role_id === null) await this.manages(db, issuer, c.branch_id);
          const before = await this.roleOn(db, subject.id, org, c.branch_id);
          const previous = before
            ? typeof before.role === 'string'
              ? before.role
              : before.role.code
            : null;
          if (before?.user && before.user.id === (role?.id ?? null))
            return { actor_id: subject.id, branch_id: c.branch_id, changed: false };
          if (!before?.user && role === null && before === null)
            return { actor_id: subject.id, branch_id: c.branch_id, changed: false };
          await this.setRole(db, issuer, subject.id, c.branch_id, role?.id ?? null, body.reason);
          await this.ownersRemain(db, org);
          await audit(subject.id, 'set_role', {}, c.branch_id, previous, role?.code ?? null);
          return { actor_id: subject.id, branch_id: c.branch_id, changed: true };
        }
        case 'disable':
        case 'enable':
        case 'reset_password': {
          const subject = await this.person(db, org, c.actor_id);
          if (c.type !== 'enable' && subject.id === issuer.id) fail('CONFLICT', 'SELF');
          const account = (
            await db.query<{ state: string; password_hash: string | null }>(
              'SELECT state,password_hash FROM bo_cabinet_accounts WHERE actor_id=$1 FOR UPDATE',
              [subject.id],
            )
          ).rows[0];
          if (!account) return fail('CONFLICT', 'NOT_CABINET_ACCOUNT');
          let invite: string | null = null;
          let expires: Date | null = null;
          if (c.type === 'disable') {
            if (account.state === 'disabled') return { actor_id: subject.id, changed: false };
            await db.query(
              `UPDATE bo_cabinet_accounts SET state='disabled',invite_hash=NULL,invite_expires_at=NULL
               WHERE actor_id=$1`,
              [subject.id],
            );
          } else if (c.type === 'enable') {
            if (account.state !== 'disabled') return { actor_id: subject.id, changed: false };
            await db.query(
              `UPDATE bo_cabinet_accounts SET state=$2,failed_attempts=0,locked_until=NULL
               WHERE actor_id=$1`,
              [subject.id, account.password_hash ? 'active' : 'invited'],
            );
          } else {
            if (account.state === 'disabled') fail('CONFLICT');
            invite = randomBytes(32).toString('hex');
            expires = new Date(this.now().getTime() + INVITE_HOURS * 3600_000);
            await db.query(
              `UPDATE bo_cabinet_accounts SET state='invited',password_salt=NULL,password_hash=NULL,
                 invite_hash=$2,invite_expires_at=$3,failed_attempts=0,locked_until=NULL
               WHERE actor_id=$1`,
              [subject.id, sha(invite), expires],
            );
          }
          // Disabling and a new password end every session of the person at once.
          const revoked =
            c.type === 'enable'
              ? 0
              : ((
                  await db.query(
                    `UPDATE bo_cabinet_sessions SET revoked_at=clock_timestamp()
                     WHERE actor_id=$1 AND revoked_at IS NULL`,
                    [subject.id],
                  )
                ).rowCount ?? 0);
          await this.ownersRemain(db, org);
          await audit(subject.id, c.type, { sessions_revoked: revoked });
          return {
            actor_id: subject.id,
            changed: true,
            sessions_revoked: revoked,
            ...(invite ? { invite_token: invite, invite_expires_at: expires!.toISOString() } : {}),
          };
        }
        case 'save_role':
          return this.saveRole(db, issuer, c, audit);
      }
    });
  }
  /** A person of the organization, not revoked. */
  private async person(db: Db, org: string, actor: string) {
    const row = (
      await db.query<{ id: string }>(
        'SELECT id FROM catalog_managers WHERE id=$1 AND organization_id=$2 AND revoked_at IS NULL',
        [actor, org],
      )
    ).rows[0];
    return row ?? fail('NOT_FOUND');
  }
  /** The issuer holds admin.users on the point too (a point of the organization). */
  private async manages(db: Db, issuer: Issuer, branch: string) {
    const point = (
      await db.query('SELECT 1 FROM branches WHERE id=$1 AND organization_id=$2', [
        branch,
        issuer.organization_id,
      ])
    ).rows[0];
    if (!point) fail('NOT_FOUND');
    const mine = await this.roleOn(db, issuer.id, issuer.organization_id, branch);
    if (!mine || !can(mine.role, ADMIN_USERS_PERMISSION)) fail('FORBIDDEN');
    return mine!.role;
  }
  /** A role of the organization the issuer may give on the point: he holds each of its rights. */
  private async grantable(db: Db, issuer: Issuer, branch: string, roleId: string) {
    const mine = await this.manages(db, issuer, branch);
    const role = (await rolesOf(db, issuer.organization_id)).find((r) => r.id === roleId);
    if (!role) return fail('NOT_FOUND');
    if (!role.permissions.every((p) => can(mine, p as BackofficeAnyPermission)))
      fail('FORBIDDEN', 'RIGHT_NOT_HELD');
    return role;
  }
  private async setRole(
    db: Db,
    issuer: Issuer,
    actor: string,
    branch: string,
    role: string | null,
    reason: string,
  ) {
    if (role !== null)
      await db.query('SELECT bo_cabinet_add_branch($1,$2,$3)', [
        actor,
        issuer.organization_id,
        branch,
      ]);
    await db.query(
      `INSERT INTO bo_user_roles(actor_id,organization_id,branch_id,role_id,reason,issued_by,source)
       VALUES($1,$2,$3,$4,$5,$6,'cabinet')`,
      [actor, issuer.organization_id, branch, role, reason, issuer.id],
    );
  }
  /**
   * After the change the organization keeps an owner who can sign in: the role «Владелец» in
   * force on a point, an unrevoked person, no disabled cabinet account.
   */
  private async ownersRemain(db: Db, org: string) {
    const n = (
      await db.query<{ n: number }>(
        `SELECT count(DISTINCT x.actor_id)::int n FROM (SELECT DISTINCT ON(actor_id,branch_id)
           actor_id,role_id FROM bo_user_roles WHERE organization_id=$1
           ORDER BY actor_id,branch_id,id DESC) x
         JOIN catalog_managers m ON m.id=x.actor_id AND m.revoked_at IS NULL
         LEFT JOIN bo_cabinet_accounts a ON a.actor_id=x.actor_id
         WHERE x.role_id=$2 AND (a.actor_id IS NULL OR a.state<>'disabled')`,
        [org, SYSTEM_ROLE_IDS.owner],
      )
    ).rows[0]!.n;
    if (n < 1) fail('CONFLICT', 'LAST_OWNER');
  }
  private async saveRole(
    db: Db,
    issuer: Issuer,
    c: Extract<AdminCommandInput, { type: 'save_role' }>,
    audit: (s: string, a: string, d: Record<string, unknown>) => Promise<unknown>,
  ) {
    // Every role reads the reports; admin.users stays the owner's (a ready role).
    const asked = [...new Set(['reports.read', ...c.permissions])];
    if (asked.some((p) => (BACKOFFICE_ADMIN_PERMISSIONS as readonly string[]).includes(p)))
      fail('FORBIDDEN', 'RIGHT_NOT_HELD');
    // Only the shown rights count; a right of a feature that is off is neither given nor taken.
    const { shown } = await this.rights(db);
    const rights = asked.filter((p) => shown.has(p));
    if (!rights.every((p) => can(issuer.role, p as BackofficeAnyPermission)))
      fail('FORBIDDEN', 'RIGHT_NOT_HELD');
    const ordered = savedRights([], rights, shown);
    const named = (
      await db.query<{ id: string }>(
        'SELECT id FROM bo_roles WHERE organization_id=$1 AND lower(name)=lower($2)',
        [issuer.organization_id, c.name],
      )
    ).rows[0];
    if (
      (named && named.id !== c.role_id) ||
      Object.values(SYSTEM_ROLE_NAMES).some((n) => n.toLowerCase() === c.name.toLowerCase())
    )
      fail('CONFLICT', 'ROLE_NAME_TAKEN');
    if (c.role_id === undefined) {
      const id = randomUUID();
      const code = 'c_' + id.replaceAll('-', '').slice(0, 16);
      await db.query(
        `INSERT INTO bo_roles(id,organization_id,code,name,base_role,permissions,system,revision,created_by)
         VALUES($1,$2,$3,$4,$5,$6,false,1,$7)`,
        [id, issuer.organization_id, code, c.name, c.base_role, ordered, issuer.id],
      );
      await audit(issuer.id, 'save_role', {
        role_id: id,
        name: c.name,
        before: null,
        after: ordered,
      });
      return { role_id: id, revision: 1, permissions: ordered };
    }
    const row = (
      await db.query<RoleRow>(
        `SELECT id,organization_id,code,name,base_role,permissions,system,revision FROM bo_roles
         WHERE id=$1 AND (system OR organization_id=$2) FOR UPDATE`,
        [c.role_id, issuer.organization_id],
      )
    ).rows[0];
    if (!row) return fail('NOT_FOUND');
    if (row.system) fail('CONFLICT', 'SYSTEM_ROLE');
    if (c.expected_revision !== undefined && c.expected_revision !== row.revision)
      fail('CONFLICT', 'ROLE_STALE');
    // The hidden rights of the role stay as they were.
    const next = savedRights(row.permissions, rights, shown);
    // The issuer may not take away a right of a role he does not hold either.
    if (!row.permissions.every((p) => next.includes(p) || can(issuer.role, p as never)))
      fail('FORBIDDEN', 'RIGHT_NOT_HELD');
    await db.query(
      `UPDATE bo_roles SET name=$2,base_role=$3,permissions=$4,revision=revision+1,
         updated_at=clock_timestamp() WHERE id=$1`,
      [row.id, c.name, c.base_role, next],
    );
    await audit(issuer.id, 'save_role', {
      role_id: row.id,
      name: c.name,
      before: row.permissions,
      after: next,
    });
    // The answer shows what the editor shows; the stored role keeps its hidden rights.
    return {
      role_id: row.id,
      revision: row.revision + 1,
      permissions: next.filter((p) => shown.has(p)),
    };
  }

  /**
   * POST /internal/v1/backoffice/sessions (the cabinet server only, with the service key):
   * sign-in, the invite read and accept, sign-out (module comment). Never returns a hash.
   */
  async session(input: unknown) {
    this.on();
    const body = parse(SessionRequest, input);
    return transaction(this.pool, async (db) => {
      if (!(await adminUsersReadable(db))) fail('NOT_READY');
      const now = this.now();
      if (body.action === 'logout') {
        await db.query(
          `UPDATE bo_cabinet_sessions SET revoked_at=clock_timestamp()
           WHERE token_hash=$1 AND revoked_at IS NULL`,
          [sha(body.token)],
        );
        return { ok: true };
      }
      if (body.action === 'invite' || body.action === 'accept') {
        const account = (
          await db.query<{ actor_id: string; username: string; name: string }>(
            `SELECT a.actor_id,a.username,m.name FROM bo_cabinet_accounts a
             JOIN catalog_managers m ON m.id=a.actor_id AND m.revoked_at IS NULL
             WHERE a.invite_hash=$1 AND a.state='invited' AND a.invite_expires_at>$2 FOR UPDATE OF a`,
            [sha(body.invite), now],
          )
        ).rows[0];
        if (!account) return fail('NOT_FOUND');
        if (body.action === 'invite') return { username: account.username, name: account.name };
        if (body.password.length < PASSWORD.min) fail('INVALID_REQUEST');
        const { salt, hash } = await hashCabinetPassword(body.password);
        await db.query(
          `UPDATE bo_cabinet_accounts SET state='active',password_salt=$2,password_hash=$3,
             invite_hash=NULL,invite_expires_at=NULL,failed_attempts=0,locked_until=NULL,
             password_changed_at=$4,last_login_at=$4 WHERE actor_id=$1`,
          [account.actor_id, salt, hash, now],
        );
        return this.open(db, account.actor_id, account.username, body.remember, now);
      }
      const username = body.username.trim().toLowerCase();
      const account = (
        await db.query<{
          actor_id: string;
          username: string;
          state: string;
          password_salt: string | null;
          password_hash: string | null;
          failed_attempts: number;
          locked_until: Date | null;
        }>(
          `SELECT a.actor_id,a.username,a.state,a.password_salt,a.password_hash,a.failed_attempts,
             a.locked_until FROM bo_cabinet_accounts a
           JOIN catalog_managers m ON m.id=a.actor_id AND m.revoked_at IS NULL
           WHERE a.username=$1 FOR UPDATE OF a`,
          [username],
        )
      ).rows[0];
      const usable =
        account?.state === 'active' &&
        account.password_hash !== null &&
        (account.locked_until?.getTime() ?? 0) <= now.getTime();
      const matches = await passwordMatches(
        body.password,
        usable ? account.password_salt! : DECOY.salt,
        usable ? account.password_hash! : DECOY.hash,
      );
      if (!usable || !matches) {
        // Five failures in a row pause the login; the failure is kept (no exception, commit).
        if (usable) {
          const failures = account.failed_attempts + 1;
          await db.query(
            'UPDATE bo_cabinet_accounts SET failed_attempts=$2,locked_until=$3 WHERE actor_id=$1',
            [
              account.actor_id,
              failures >= LOGIN_FAILURES ? 0 : failures,
              failures >= LOGIN_FAILURES
                ? new Date(now.getTime() + LOGIN_PAUSE_MINUTES * 60_000)
                : null,
            ],
          );
        }
        return { ok: false as const };
      }
      await db.query(
        `UPDATE bo_cabinet_accounts SET failed_attempts=0,locked_until=NULL,last_login_at=$2
         WHERE actor_id=$1`,
        [account.actor_id, now],
      );
      return this.open(db, account.actor_id, account.username, body.remember, now);
    });
  }
  private async open(db: Db, actor: string, username: string, remember: boolean, now: Date) {
    const token = randomBytes(32).toString('hex');
    const expires = new Date(
      now.getTime() + (remember ? SESSION_HOURS.remembered : SESSION_HOURS.browser) * 3600_000,
    );
    await db.query(
      'INSERT INTO bo_cabinet_sessions(token_hash,actor_id,issued_at,expires_at) VALUES($1,$2,$3,$4)',
      [sha(token), actor, now, expires],
    );
    return {
      ok: true as const,
      actor_id: actor,
      username,
      token,
      expires_at: expires.toISOString(),
    };
  }
}

/** BACKOFFICE_USERS_ENABLED (default off), the flag of this module and of catalog-admin access. */
export { backofficeUsersEnabled };
