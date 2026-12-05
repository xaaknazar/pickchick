import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { lstat, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate } from '@pickchick/database';
import { configureDatabase, validateCredentials } from './native-foundation-db.mjs';
import { applyEdgeRuntimeGrants } from './edge-runtime-grants.mjs';
import { fulfillmentWorkerGrants } from './fulfillment-worker-grants.mjs';
import { posSyncWorkerGrants } from './pos-sync-worker-grants.mjs';
import { kdsWorkerGrantSql } from './kds-grants.mjs';
import { menuSyncWorkerGrants } from './menu-sync-worker-grants.mjs';
import { terminalAccessGrants } from './terminal-access-grants.mjs';
import { scramVerifier } from './menu-sync-upgrade-db.mjs';
import { functionGrantPlan } from './cashier-report-function-grants.mjs';
import { STATION_PLAN_READ_TABLES } from './station-plan-read-grant.mjs';
import { ensureBackupRole, grantBackupAccess } from './edge-backup-setup.mjs';

/**
 * Point core on a clean computer (owner 02.12.2026: the main register is installed from a
 * back-office code, without the historical ladder). One call builds the edge database at the
 * current schema with the roles and privileges the ladder leaves on a live point:
 *
 * - foundation (native-foundation-db.mjs, stage 2): pickchick_edge_owner, pickchick_edge_runtime,
 *   the dedicated database and the PUBLIC revokes;
 * - every migration of db/edge/migrations as the owner (scripts/edge-migrate.mjs);
 * - the service logins with the grant functions the ladder tools use, composed at head.
 *
 * Only for an empty cluster: any pickchick role other than the foundation pair, or a non-empty
 * ledger, is refused. Passwords come from the caller's private files and never reach the output.
 */
export const SERVICE_ROLES = Object.freeze({
  fulfillment: 'pickchick_fulfillment_sync',
  deviceAccess: 'pickchick_device_access_sync',
  posSync: 'pickchick_pos_sync',
  menuSync: 'pickchick_menu_sync',
});
export const BACKUP_ROLE = 'pickchick_edge_backup';
export const HEAD_MIGRATIONS = 38;
/**
 * Schemas an installation may be built at: head, 030 as the installer before 031 left it (the
 * test monoblock of 04.12.2026), 031 as the installer before 032 left it, 032 as the installer
 * before 033 left it, 033 as the installer before 034 left it, 034 as the installer before 035
 * left it, 035 as the installer before 036 left it, 036 as the installer before 037 left it and
 * 037 as the installer before 038 left it; the guarded 030 -> 031, 031 -> 032, 032 -> 033,
 * 033 -> 034, 034 -> 035, 035 -> 036, 036 -> 037 and 037 -> 038 steps are proven against those.
 */
export const INSTALL_HEADS = Object.freeze([30, 31, 32, 33, 34, 35, 36, 37, HEAD_MIGRATIONS]);
const installHead = (head) => {
  if (!INSTALL_HEADS.includes(head)) throw new Error('Unsupported installation schema');
  return head;
};
const FOUNDATION_ROLES = ['pickchick_bootstrap', 'pickchick_edge_owner', 'pickchick_edge_runtime'];
const hex64 = /^[a-f0-9]{64}$/;

export function validateServicePasswords(value) {
  const expected = [...Object.values(SERVICE_ROLES), BACKUP_ROLE].sort();
  if (
    !value ||
    typeof value !== 'object' ||
    JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(expected) ||
    Object.values(value).some((password) => typeof password !== 'string' || !hex64.test(password))
  )
    throw new Error('Service passwords differ');
  return value;
}

/** Composed SQL for the service logins at head (grant functions of the ladder tools). */
export function serviceGrantSql(
  schema = 'public',
  { workerRoles = [SERVICE_ROLES.fulfillment], head = HEAD_MIGRATIONS } = {},
) {
  installHead(head);
  const connect = (role) => `GRANT CONNECT ON DATABASE pickchick_edge TO "${role}";`;
  const execute = ({ role, fn }) => `GRANT EXECUTE ON FUNCTION "${schema}".${fn} TO "${role}";`;
  const plan = functionGrantPlan(head, { workerRoles });
  return [
    // FulfillmentWorker: transport with remote stops (019) and restore fence (023), KDS read (027),
    // the cashier order report helper (cashier-report-function-grants.mjs).
    ...workerRoles.flatMap((role) => [
      connect(role),
      fulfillmentWorkerGrants(role, schema, { remoteStops: true, restoreFence: true }),
      kdsWorkerGrantSql(role, schema),
    ]),
    // Edge runtime additions outside edge-runtime-grants.mjs: terminal access (020) and presence
    // (021), sales/report helpers, station plan norms (27.11).
    terminalAccessGrants('pickchick_edge_runtime', schema, { presence: true }),
    `GRANT SELECT ON ${STATION_PLAN_READ_TABLES.map((t) => `"${schema}"."${t}"`).join(',')} TO "pickchick_edge_runtime";`,
    ...plan.map(execute),
    // DeviceAccessWorker (020/021).
    connect(SERVICE_ROLES.deviceAccess),
    terminalAccessGrants(SERVICE_ROLES.deviceAccess, schema, { worker: true, presence: true }),
    // PosSync with the 026 sales sender.
    connect(SERVICE_ROLES.posSync),
    posSyncWorkerGrants(SERVICE_ROLES.posSync, schema, { posSales: true }),
    // MenuSyncWorker with station plans (024), register settings (031) and the staff roster (035).
    connect(SERVICE_ROLES.menuSync),
    menuSyncWorkerGrants(SERVICE_ROLES.menuSync, schema, {
      stationPlans: true,
      registerSettings: head >= 31,
      staffRoster: head >= 35,
    }),
  ].join('\n');
}

/**
 * Every privilege of the cluster that the installation decides, as sorted text rows without OIDs:
 * role attributes and memberships, database and schema ACLs, default privileges and the ACL of
 * every relation, column and function of the schema. Two installations with equal rows are
 * indistinguishable to the upgrade tools' privilege checks.
 */
export async function privilegeCatalog(client, schema = 'public') {
  const rows = (
    await client.query(
      `SELECT format('role|%s|login=%s inherit=%s super=%s createdb=%s createrole=%s repl=%s bypassrls=%s connlimit=%s',
              rolname,rolcanlogin,rolinherit,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,rolconnlimit) AS p
         FROM pg_roles WHERE rolname LIKE 'pickchick%'
       UNION ALL
       SELECT format('member|%s|%s|admin=%s inherit=%s set=%s',m.roleid::regrole,m.member::regrole,
              m.admin_option,m.inherit_option,m.set_option)
         FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname LIKE 'pickchick%'
       UNION ALL
       SELECT format('database|%s|owner=%s|%s|%s|grant=%s',d.datname,d.datdba::regrole,
              CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,x.privilege_type,x.is_grantable)
         FROM pg_database d CROSS JOIN LATERAL aclexplode(COALESCE(d.datacl,acldefault('d',d.datdba))) x
        WHERE d.datname IN ('pickchick_edge','postgres','template1')
       UNION ALL
       SELECT format('schema|%s|owner=%s|%s|%s|grant=%s',n.nspname,n.nspowner::regrole,
              CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,x.privilege_type,x.is_grantable)
         FROM pg_namespace n CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) x
        WHERE n.nspname=$1
       UNION ALL
       SELECT format('default|%s|%s|%s|%s|%s',d.defaclrole::regrole,COALESCE(n.nspname,'*'),d.defaclobjtype,
              CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,x.privilege_type)
         FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid=d.defaclnamespace
         CROSS JOIN LATERAL aclexplode(d.defaclacl) x
       UNION ALL
       SELECT format('relation|%s|%s|owner=%s|%s|%s|grant=%s',c.relname,c.relkind,c.relowner::regrole,
              CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,x.privilege_type,x.is_grantable)
         FROM pg_class c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault(
              CASE WHEN c.relkind='S' THEN 's' ELSE 'r' END::"char",c.relowner))) x
        WHERE c.relnamespace=$1::regnamespace AND c.relkind IN ('r','p','v','m','f','S')
       UNION ALL
       SELECT format('column|%s.%s|%s|%s|grant=%s',c.relname,a.attname,
              CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,x.privilege_type,x.is_grantable)
         FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid CROSS JOIN LATERAL aclexplode(a.attacl) x
        WHERE c.relnamespace=$1::regnamespace AND a.attnum>0 AND NOT a.attisdropped
       UNION ALL
       SELECT format('function|%s|owner=%s|secdef=%s|%s|%s|grant=%s',p.oid::regprocedure,p.proowner::regrole,p.prosecdef,
              CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,x.privilege_type,x.is_grantable)
         FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x
        WHERE p.pronamespace=$1::regnamespace`,
      [schema],
    )
  ).rows;
  return rows.map((row) => row.p).sort();
}

async function assertEmptyCluster(admin) {
  const extra = (
    await admin.query(
      `SELECT rolname FROM pg_roles WHERE rolname LIKE 'pickchick%' AND NOT rolname=ANY($1::text[])`,
      [FOUNDATION_ROLES],
    )
  ).rows;
  if (extra.length) throw new Error('Cluster already has service roles: not a clean install');
}

async function createServiceRole(admin, role, password) {
  const exists = await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role]);
  if (exists.rowCount) throw new Error('Service role already exists');
  await admin.query(
    `CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${scramVerifier(password)}'`,
  );
}

/**
 * Clean install of the edge database at head. `Client` is pg's Client; `credentials` the
 * foundation-credentials.json value; `servicePasswords` one 64-hex password per service role.
 */
export async function installPointDatabase(
  Client,
  {
    credentials,
    servicePasswords,
    pgData,
    migrationsDir,
    port = 55433,
    schema = 'public',
    head = HEAD_MIGRATIONS,
  },
) {
  installHead(head);
  validateCredentials(credentials, credentials?.branchId);
  validateServicePasswords(servicePasswords);
  const base = {
    host: '127.0.0.1',
    port,
    ssl: false,
    connectionTimeoutMillis: 3000,
    statement_timeout: 60000,
    application_name: 'pickchick-point-install',
  };
  const admin = new Client({
    ...base,
    database: 'postgres',
    user: 'pickchick_bootstrap',
    password: credentials.passwords.pickchick_bootstrap,
  });
  admin.on('error', () => {});
  await admin.connect();
  try {
    await assertEmptyCluster(admin);
  } finally {
    await admin.end();
  }
  const foundation = await configureDatabase(Client, credentials, pgData, 'bootstrap', '', port);
  const ownerUrl = `postgresql://pickchick_edge_owner:${credentials.passwords.pickchick_edge_owner}@127.0.0.1:${port}/pickchick_edge`;
  const pool = createPool(ownerUrl, 1);
  let applied;
  try {
    const before = (
      await pool.query(`SELECT to_regclass('${schema}.schema_migrations') IS NOT NULL AS present`)
    ).rows[0];
    if (before.present) throw new Error('Edge database is not empty: not a clean install');
    applied = await migrate(pool, migrationsDir, 'edge');
    const ledger = (
      await pool.query(
        `SELECT version FROM ${schema}.schema_migrations WHERE scope='edge' ORDER BY version`,
      )
    ).rows;
    if (
      ledger.length !== head ||
      ledger.some((r, i) => !r.version.startsWith(String(i + 1).padStart(3, '0') + '_'))
    )
      throw new Error('Edge migration ledger differs from head');
    await applyEdgeRuntimeGrants(pool, 'pickchick_edge_runtime', {
      schema,
      fulfillment: true,
      cloudLink: true,
    });
  } finally {
    await pool.end();
  }
  const owner = new Client({
    ...base,
    database: 'pickchick_edge',
    user: 'pickchick_bootstrap',
    password: credentials.passwords.pickchick_bootstrap,
  });
  owner.on('error', () => {});
  await owner.connect();
  try {
    await owner.query('BEGIN');
    for (const role of Object.values(SERVICE_ROLES))
      await createServiceRole(owner, role, servicePasswords[role]);
    await owner.query('COMMIT');
    // Grants are issued as the object owner, exactly as the ladder tools run them.
    await owner.query('SET ROLE pickchick_edge_owner');
    await owner.query('BEGIN');
    await owner.query(serviceGrantSql(schema, { head }));
    await owner.query('COMMIT');
    await owner.query('RESET ROLE');
    await ensureBackupRole(owner, { password: servicePasswords[BACKUP_ROLE] });
    await grantBackupAccess(owner, { database: 'pickchick_edge' });
  } catch (error) {
    await owner.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await owner.end();
  }
  return {
    installed: true,
    systemIdentifier: foundation.systemIdentifier,
    migrations: head,
    applied: Array.isArray(applied) ? applied.length : applied,
  };
}

async function readPrivateJson(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 10000)
    throw new Error('Invalid private credential file');
  return JSON.parse(await readFile(file, 'utf8'));
}

/** `install <operatorRoot> <branchId> <pgData>`: private/foundation-credentials.json and
 * private/service-credentials.json under the operator root; output is one JSON line. */
async function main() {
  const [mode, operatorRoot, branchId, pgData, ...extra] = process.argv.slice(2);
  if (mode === 'new-passwords' && !operatorRoot) {
    const passwords = Object.fromEntries(
      [...Object.values(SERVICE_ROLES), BACKUP_ROLE].map((r) => [
        r,
        randomBytes(32).toString('hex'),
      ]),
    );
    process.stdout.write(JSON.stringify({ format: 'pickchick-point-services-v1', passwords }));
    return;
  }
  if (mode !== 'install' || extra.length || !operatorRoot || !pgData)
    throw new Error('Invalid operator invocation');
  const root = resolve(operatorRoot);
  const credentials = validateCredentials(
    await readPrivateJson(join(root, 'private', 'foundation-credentials.json')),
    branchId,
  );
  const services = await readPrivateJson(join(root, 'private', 'service-credentials.json'));
  if (services.format !== 'pickchick-point-services-v1')
    throw new Error('Service credentials differ');
  const { Client } = createRequire(join(root, 'package.json'))('pg');
  console.log(
    JSON.stringify(
      await installPointDatabase(Client, {
        credentials,
        servicePasswords: services.passwords,
        pgData,
        migrationsDir: join(root, 'db', 'edge', 'migrations'),
      }),
    ),
  );
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error(JSON.stringify({ event: 'point_database_install_failed' }));
    process.exitCode = 1;
  });
}
