import { createHash } from 'node:crypto';
import type { DatabaseClient } from '@pickchick/database';

/**
 * «Администрирование», slice 1 «Пользователи и роли» (cloud 100; docs/operations/
 * backoffice-admin.md «Срез 1»): the one place where a cabinet bearer becomes a person and where the
 * access of a person to a point is decided, for every module of the cabinet (catalog, back office,
 * finance, time sheet, reconciliation, expenses, devices, stops, kitchen).
 *
 * BACKOFFICE_USERS_ENABLED (default off): with the flag off both functions run exactly the queries
 * of before (only catalog_managers.token_hash, only bo_access_grants) and read nothing of cloud 100.
 * With it on:
 * - a bearer is a catalog_managers.token_hash or, failing that, a live bo_cabinet_sessions row of an
 *   active cabinet account (not revoked, not expired);
 * - the access to a point is the latest bo_user_roles row of the person there when there is one
 *   (role NULL = no access), otherwise the bo_access_grants role as before.
 */
type Db = Pick<DatabaseClient, 'query'>;
export const managerTokenHash = (value: string) => createHash('sha256').update(value).digest('hex');

/** BACKOFFICE_USERS_ENABLED: 'true' or 'false' (default); anything else is refused at start-up. */
export function backofficeUsersEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const value = env['BACKOFFICE_USERS_ENABLED'] ?? 'false';
  if (!['true', 'false'].includes(value)) throw new Error('Invalid BACKOFFICE_USERS_ENABLED');
  return value === 'true';
}

export interface BearerManager {
  id: string;
  organization_id: string;
  name: string;
}
/**
 * The unrevoked person of a bearer (64 lower-case hex, checked by the caller), locked FOR SHARE
 * unless `lock` is false; undefined when unknown.
 */
export async function bearerManager(
  db: Db,
  token: string,
  { lock = true, users = backofficeUsersEnabled() }: { lock?: boolean; users?: boolean } = {},
): Promise<BearerManager | undefined> {
  const hash = managerTokenHash(token);
  const direct = (
    await db.query<BearerManager>(
      `SELECT id,organization_id,name FROM catalog_managers WHERE token_hash=$1 AND revoked_at IS NULL${lock ? ' FOR SHARE' : ''}`,
      [hash],
    )
  ).rows[0];
  if (direct || !users) return direct;
  if (!(await db.query("SELECT to_regclass('bo_cabinet_sessions') IS NOT NULL ok")).rows[0]?.ok)
    return undefined;
  return (
    await db.query<BearerManager>(
      `SELECT m.id,m.organization_id,m.name FROM bo_cabinet_sessions s
       JOIN bo_cabinet_accounts a ON a.actor_id=s.actor_id AND a.state='active'
       JOIN catalog_managers m ON m.id=a.actor_id AND m.organization_id=a.organization_id
       WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
         AND m.revoked_at IS NULL${lock ? ' FOR SHARE OF m' : ''}`,
      [hash],
    )
  ).rows[0];
}

/** The role of a person on a point from bo_user_roles (cloud 100). */
export interface UserRoleGrant {
  id: string;
  code: string;
  name: string;
  base_role: 'owner' | 'manager' | 'shift_manager' | 'accountant' | 'analyst';
  permissions: string[];
  system: boolean;
}
export interface BranchAccess {
  /**
   * The grant role the older checks compare against: the bo_access_grants role, or for a
   * bo_user_roles role 'manager' when its base is the owner or the manager, otherwise 'analyst'.
   */
  role: 'manager' | 'analyst';
  /** The bo_user_roles role in force, null when the access comes from bo_access_grants. */
  user: UserRoleGrant | null;
}

/** cloud 100 is applied and readable by the current role (bo_user_roles and bo_roles). */
export async function userRolesReadable(db: Db): Promise<boolean> {
  const r = await db.query<{ ok: boolean | null }>(
    `SELECT to_regclass('bo_user_roles') IS NOT NULL
      AND has_table_privilege(current_user, to_regclass('bo_user_roles'), 'SELECT')
      AND has_table_privilege(current_user, to_regclass('bo_roles'), 'SELECT') AS ok`,
  );
  return r.rows[0]?.ok === true;
}

/** The latest bo_user_roles row of the person on the point; undefined without one. */
export async function userRoleInForce(
  db: Db,
  actorId: string,
  branchId: string,
): Promise<{ user: UserRoleGrant | null } | undefined> {
  const row = (
    await db.query<{ role_id: string | null } & Partial<UserRoleGrant>>(
      `SELECT u.role_id,r.id,r.code,r.name,r.base_role,r.permissions,r.system FROM bo_user_roles u
       LEFT JOIN bo_roles r ON r.id=u.role_id
       WHERE u.actor_id=$1 AND u.branch_id=$2 ORDER BY u.id DESC LIMIT 1`,
      [actorId, branchId],
    )
  ).rows[0];
  if (!row) return undefined;
  if (row.role_id === null) return { user: null };
  return {
    user: {
      id: row.role_id,
      code: row.code!,
      name: row.name!,
      base_role: row.base_role!,
      permissions: [...(row.permissions ?? [])],
      system: row.system === true,
    },
  };
}

/**
 * The access of a person to a point of his organization (module comment); null = no access. The
 * point must be in the person's scope (catalog_manager_branches) either way. `lock` keeps the
 * FOR SHARE of the older grant query.
 */
export async function branchAccess(
  db: Db,
  actorId: string,
  organizationId: string,
  branchId: string,
  { lock = true, users = backofficeUsersEnabled() }: { lock?: boolean; users?: boolean } = {},
): Promise<BranchAccess | null> {
  if (users && (await userRolesReadable(db))) {
    const inForce = await userRoleInForce(db, actorId, branchId);
    if (inForce) {
      if (!inForce.user) return null;
      const scoped = (
        await db.query(
          `SELECT 1 FROM catalog_manager_branches WHERE actor_id=$1 AND branch_id=$2 AND organization_id=$3${lock ? ' FOR SHARE' : ''}`,
          [actorId, branchId, organizationId],
        )
      ).rows[0];
      if (!scoped) return null;
      return {
        role: ['owner', 'manager'].includes(inForce.user.base_role) ? 'manager' : 'analyst',
        user: inForce.user,
      };
    }
  }
  const grant = (
    await db.query<{ role: 'manager' | 'analyst' }>(
      `SELECT g.role FROM bo_access_grants g JOIN catalog_manager_branches s ON s.actor_id=g.actor_id AND s.branch_id=g.branch_id WHERE g.actor_id=$1 AND g.branch_id=$2 AND s.organization_id=$3${lock ? ' FOR SHARE OF g,s' : ''}`,
      [actorId, branchId, organizationId],
    )
  ).rows[0];
  return grant ? { role: grant.role, user: null } : null;
}

/**
 * The points of a person's scope whose bo_user_roles role was withdrawn (flag on and cloud 100
 * only): the lists of points leave them out.
 */
export async function withdrawnBranches(
  db: Db,
  actorId: string,
  { users = backofficeUsersEnabled() }: { users?: boolean } = {},
): Promise<Set<string>> {
  if (!users || !(await userRolesReadable(db))) return new Set();
  const rows = (
    await db.query<{ branch_id: string }>(
      `SELECT branch_id FROM (SELECT DISTINCT ON(branch_id) branch_id,role_id FROM bo_user_roles
         WHERE actor_id=$1 ORDER BY branch_id,id DESC) x WHERE role_id IS NULL`,
      [actorId],
    )
  ).rows;
  return new Set(rows.map((r) => r.branch_id));
}

/**
 * A write that older modules gave the manager grant only: with a cabinet role (cloud 100) the
 * role must hold `permission` instead (catalog: records.write, devices: devices.write, ...).
 */
export const mayWrite = (access: BranchAccess | null, permission: string): boolean =>
  access !== null &&
  (access.user ? access.user.permissions.includes(permission) : access.role === 'manager');
