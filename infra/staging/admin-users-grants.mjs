/**
 * Cloud 100 («Администрирование», slice 1 «Пользователи и роли», owner 05.12.2026;
 * docs/operations/backoffice-admin.md): rights of the shared API role on the 100 relations and
 * functions, set by `admin-users-owner.mjs grants on|off`.
 *
 * - off: no access. BACKOFFICE_USERS_ENABLED must stay off (/health/ready answers 503 with it).
 * - on: what the cabinet commands, the sign-in and the bearer check need, nothing more:
 *   - bo_roles: SELECT, INSERT (an own role) and UPDATE of the editable columns of an own role
 *     (the guard trigger refuses every change of a ready role);
 *   - bo_user_roles: SELECT, INSERT (journal, immutable);
 *   - bo_cabinet_accounts: SELECT, INSERT and UPDATE of the state, password, invite, attempt and
 *     sign-in columns (never the login, the organization or who created it);
 *   - bo_cabinet_sessions: SELECT, INSERT and UPDATE(revoked_at) only;
 *   - EXECUTE of bo_cabinet_add_manager, bo_cabinet_add_branch and bo_cabinet_audit: the only
 *     writes to catalog_managers, catalog_manager_branches and bo_access_audit, so the grant scripts
 *     of those tables (catalog-admin-grants, backoffice-grants) can be re-run without breaking this.
 *   Nothing is deletable (guard and immutable triggers as well).
 *
 * The SQL is a reset of the 100 objects only (revoke all, column UPDATE grants included: REVOKE ALL
 * on a table leaves them in place), then the rights; an object that is not installed is skipped.
 */
export const ADMIN_USERS_RELATIONS = Object.freeze([
  'bo_roles',
  'bo_user_roles',
  'bo_cabinet_accounts',
  'bo_cabinet_sessions',
]);
export const ADMIN_USERS_FUNCTIONS = Object.freeze([
  'bo_cabinet_add_manager(uuid,uuid,text,text)',
  'bo_cabinet_add_branch(uuid,uuid,uuid)',
  'bo_cabinet_audit(uuid,uuid,uuid,text,text,uuid,text,text,jsonb)',
]);
/** UPDATE columns of `on` (the rest stays unwritable). */
export const ADMIN_USERS_UPDATE_COLUMNS = Object.freeze({
  bo_roles: Object.freeze(['name', 'base_role', 'permissions', 'revision', 'updated_at']),
  bo_user_roles: Object.freeze([]),
  bo_cabinet_accounts: Object.freeze([
    'state',
    'password_salt',
    'password_hash',
    'invite_hash',
    'invite_expires_at',
    'failed_attempts',
    'locked_until',
    'last_login_at',
    'password_changed_at',
  ]),
  bo_cabinet_sessions: Object.freeze(['revoked_at']),
});
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** Exact rights of the API role on the 100 relations: {relation: {table: [...], columns: [...]}}. */
export function adminUsersPrivileges(input) {
  if (!input || typeof input.enabled !== 'boolean') throw new Error('Invalid admin users grants');
  if (!input.enabled) return Object.freeze({});
  return Object.freeze(
    Object.fromEntries(
      ADMIN_USERS_RELATIONS.map((name) => [
        name,
        Object.freeze({
          table: ['SELECT', 'INSERT'],
          columns: [...ADMIN_USERS_UPDATE_COLUMNS[name]],
        }),
      ]),
    ),
  );
}

/** Reset SQL for `role` on the 100 relations and functions (module comment). */
export function adminUsersGrants(role, input, schema = 'public') {
  if (!NAME.test(role ?? '') || !NAME.test(schema)) throw new Error('Invalid admin users grants');
  const privileges = adminUsersPrivileges(input);
  const relation = (name) => `"${schema}"."${name}"`;
  const tables = ADMIN_USERS_RELATIONS.map((name) => {
    const columns = ADMIN_USERS_UPDATE_COLUMNS[name];
    const granted = privileges[name];
    return (
      `IF to_regclass('${schema}.${name}') IS NOT NULL THEN ` +
      `REVOKE ALL ON ${relation(name)} FROM "${role}";` +
      (columns.length
        ? `REVOKE UPDATE(${columns.join(',')}) ON ${relation(name)} FROM "${role}";`
        : '') +
      (granted ? `GRANT ${granted.table.join(', ')} ON ${relation(name)} TO "${role}";` : '') +
      (granted?.columns.length
        ? `GRANT UPDATE(${granted.columns.join(',')}) ON ${relation(name)} TO "${role}";`
        : '') +
      ' END IF;'
    );
  });
  const functions = ADMIN_USERS_FUNCTIONS.map((signature) => {
    const name = `"${schema}".${signature.replace(/^([a-z_]+)/, '"$1"')}`;
    return (
      `IF to_regprocedure('${schema}.${signature}') IS NOT NULL THEN ` +
      `REVOKE ALL ON FUNCTION ${name} FROM "${role}";` +
      (input.enabled ? `GRANT EXECUTE ON FUNCTION ${name} TO "${role}";` : '') +
      ' END IF;'
    );
  });
  return `DO $bo_admin_users$ BEGIN ${[...tables, ...functions].join(' ')} END $bo_admin_users$;`;
}
