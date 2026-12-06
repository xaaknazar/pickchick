/**
 * «Администрирование», slice 1 «Пользователи и роли» (owner 05.12.2026;
 * docs/operations/backoffice-admin.md «Срез 1»): the guarded owner steps of cloud 100.
 *
 *   node infra/staging/admin-users-owner.mjs inspect-100
 *   node infra/staging/admin-users-owner.mjs deploy-100
 *   node infra/staging/admin-users-owner.mjs grants <on|off>
 *   node infra/staging/admin-users-owner.mjs owner <actor-uuid>
 *
 * Make a backup of the cloud database first. Run inside the candidate API image as the cloud owner
 * (CLOUD_DATABASE_URL of pickchick_owner on pickchick_cloud), in ONE transaction each.
 * - deploy-100: every applied migration must match its file byte for byte, 099 must be applied
 *   and nothing but 100 and the tolerated 078/083 may be pending up to 100 (later files are not
 *   looked at); then 100 with its ledger row and the grants `off` (the new relations closed to the
 *   API role). The rows of bo_access_audit stay as they are (counted before and after).
 *   inspect-100 does the same inside a transaction that is rolled back.
 * - grants on|off: the rights of the API role pickchick_app on the 100 relations and functions
 *   (admin-users-grants.mjs). BACKOFFICE_USERS_ENABLED=true needs `on` (/health/ready is 503
 *   without it).
 * - owner <actor-uuid>: the first owner of an organization (there is no other way to get one: only
 *   an owner gives the role «Владелец»). The person of catalog_managers gets the ready role «Владелец»
 *   on every point of his scope (catalog_manager_branches), journal source trusted_local_setup.
 *   Refused when the organization already has an owner.
 * Output is names, counts and ids, never the connection string, a token or a hash.
 */
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TOLERATED_PENDING } from './nomenclature-owner.mjs';
import {
  ADMIN_USERS_FUNCTIONS,
  ADMIN_USERS_RELATIONS,
  adminUsersGrants,
} from './admin-users-grants.mjs';

export const MIGRATION_100 = '100_cloud_backoffice_users.sql';
const WORKFORCE_PAY_099 = '099_cloud_workforce_pay.sql';
const ROLE = 'pickchick_app';
/** The ready role «Владелец» of cloud 100. */
export const OWNER_ROLE_ID = 'b0000100-0000-4000-8000-000000000001';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export class AdminUsersGuardError extends Error {}
const guard = (value, message) => {
  if (!value) throw new AdminUsersGuardError(message);
};

const auditRows = async (client) =>
  Number((await client.query('SELECT count(*)::bigint n FROM bo_access_audit')).rows[0]?.n ?? 0);

/**
 * 100 on the owner's open transaction with an exact ledger: every applied file byte for byte, 099
 * applied, pending up to 100 only 100 and the tolerated ones (module comment).
 */
export async function migrateAdminUsers(client, directory) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(
    rows.some((r) => r.version === WORKFORCE_PAY_099),
    '099 is not applied',
  );
  guard(!rows.some((r) => r.version === MIGRATION_100), 'Already deployed');
  const pending = files.filter((f) => f <= MIGRATION_100 && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === MIGRATION_100 &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const sql = await source(MIGRATION_100);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION_100,
    sha(sql),
    'cloud',
  ]);
  return [MIGRATION_100];
}

/** deploy-100: 100 on an exact ledger, the journal unchanged, then the grants `off`. */
export async function deployAdminUsers(client, directory, { inspect = false, role = ROLE } = {}) {
  const before = await auditRows(client);
  const applied = await migrateAdminUsers(client, directory);
  guard((await auditRows(client)) === before, 'Rows changed');
  await client.query(adminUsersGrants(role, { enabled: false }));
  return {
    inspect,
    applied,
    rows: { bo_access_audit: before },
    relations: ADMIN_USERS_RELATIONS,
    functions: ADMIN_USERS_FUNCTIONS,
  };
}

/** owner <actor>: the ready role «Владелец» on every point of the person (module comment). */
export async function designateFirstOwner(client, actorId) {
  guard(UUID.test(actorId ?? ''), 'owner takes an actor uuid');
  guard(
    (await client.query("SELECT to_regclass('bo_user_roles') t")).rows[0].t !== null,
    '100 is not applied',
  );
  const actor = (
    await client.query(
      'SELECT id,organization_id FROM catalog_managers WHERE id=$1 AND revoked_at IS NULL FOR UPDATE',
      [actorId],
    )
  ).rows[0];
  guard(actor, 'Unknown or revoked actor');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    'bo:users:' + actor.organization_id,
  ]);
  const owners = (
    await client.query(
      `SELECT count(*)::int n FROM (SELECT DISTINCT ON(u.actor_id,u.branch_id) u.role_id
         FROM bo_user_roles u WHERE u.organization_id=$1 ORDER BY u.actor_id,u.branch_id,u.id DESC) x
       WHERE x.role_id=$2`,
      [actor.organization_id, OWNER_ROLE_ID],
    )
  ).rows[0].n;
  guard(owners === 0, 'The organization already has an owner');
  const branches = (
    await client.query(
      'SELECT branch_id FROM catalog_manager_branches WHERE actor_id=$1 ORDER BY branch_id',
      [actorId],
    )
  ).rows.map((r) => r.branch_id);
  guard(branches.length > 0, 'The actor has no point');
  const reason = 'Первый владелец организации (оператор)';
  for (const branch of branches) {
    await client.query(
      `INSERT INTO bo_user_roles(actor_id,organization_id,branch_id,role_id,reason,source)
       VALUES($1,$2,$3,$4,$5,'trusted_local_setup')`,
      [actorId, actor.organization_id, branch, OWNER_ROLE_ID, reason],
    );
    await client.query(
      `INSERT INTO bo_access_audit(id,actor_id,branch_id,role,source,organization_id,reason,action)
       VALUES(gen_random_uuid(),$1,$2,'owner','trusted_local_setup',$3,$4,'owner')`,
      [actorId, branch, actor.organization_id, reason],
    );
  }
  return { owner: actorId, branches: branches.length };
}

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (['inspect-100', 'deploy-100'].includes(command)) {
    guard(rest.length === 0, `${command} takes no arguments`);
    return { command };
  }
  if (command === 'grants') {
    guard(rest.length === 1 && ['on', 'off'].includes(rest[0]), 'grants takes on or off');
    return { command, enabled: rest[0] === 'on' };
  }
  if (command === 'owner') {
    guard(rest.length === 1 && UUID.test(rest[0]), 'owner takes an actor uuid');
    return { command, actor: rest[0] };
  }
  throw new AdminUsersGuardError('Unknown command');
}

async function main(argv) {
  const args = parseArguments(argv);
  let url;
  try {
    url = new URL(process.env.CLOUD_DATABASE_URL ?? '');
  } catch {
    url = null;
  }
  guard(
    url?.username === 'pickchick_owner' && url.pathname === '/pickchick_cloud',
    'Owner database required',
  );
  const { createPool } = await import('@pickchick/database');
  const pool = createPool(url.href),
    c = await pool.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    let result;
    const inspect = args.command === 'inspect-100';
    if (args.command === 'grants') {
      guard(
        (await c.query("SELECT to_regclass('bo_cabinet_accounts') t")).rows[0].t !== null,
        '100 is not applied',
      );
      await c.query(adminUsersGrants(ROLE, { enabled: args.enabled }));
      result = {
        grants: args.enabled ? 'on' : 'off',
        relations: ADMIN_USERS_RELATIONS,
        functions: ADMIN_USERS_FUNCTIONS,
      };
    } else if (args.command === 'owner') {
      result = await designateFirstOwner(c, args.actor);
    } else {
      const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
      result = await deployAdminUsers(c, directory, { inspect });
    }
    await c.query(inspect ? 'ROLLBACK' : 'COMMIT');
    console.log(JSON.stringify(result));
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
    await pool.end();
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main(process.argv.slice(2)).catch((e) => {
    console.error(
      e instanceof AdminUsersGuardError
        ? `Admin users owner guard: ${e.message}`
        : 'Admin users owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
