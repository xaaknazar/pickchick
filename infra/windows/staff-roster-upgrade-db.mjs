import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MENU_SYNC_ROLE,
  assertMenuSyncPrivileges,
  staffRosterWorkerGrants,
} from './menu-sync-worker-grants.mjs';
import {
  STAFF_ROSTER_APPLY_FUNCTION,
  STAFF_ROSTER_MIGRATION,
  STAFF_ROSTER_RUNTIME_READ,
  STAFF_ROSTER_WORKER_PRIVILEGES,
  staffRosterRuntimeGrantSql,
} from './staff-roster-grants.mjs';

/**
 * Edge schema034 -> 035 (staff roster, «Сотрудники и ПИН из кабинета», owner 05.12.2026;
 * docs/operations/backoffice-staff.md «Сделано на точке (035)»). Run by the edge owner with every
 * edge service stopped and a fresh verified schema034 backup (the backup tool of this release
 * already knows schema035). `inspect` changes nothing. `apply` runs in one transaction: exactly the
 * reviewed 035 bytes and its ledger row, the staff roster rights of the existing menu-sync worker
 * role (SELECT on the active version and the receipts, UPDATE(reported_at) of a receipt, EXECUTE on
 * the owner-rights staff_roster_apply(jsonb,text,text)) and SELECT on staff_roster_pin_keys for the
 * edge runtime (PIN login under the cloud key). The tool proves that every existing row is
 * unchanged, that no other privilege of any existing relation or function changed, that only the
 * worker and the runtime reach the new objects with exactly their reviewed rights, that the apply
 * function is owner-rights, owned by the edge owner, with a pinned search_path and no PUBLIC
 * EXECUTE, and that the worker holds exactly its reviewed set. A point already on the reviewed 035
 * with exactly these rights is a verified no-op for both modes; any other ledger is refused.
 *
 * Nothing is switched on: the Windows menu-sync worker (EDGE_STAFF_ROSTER_SYNC_MODE absent = auto)
 * starts asking the cloud only once these rights exist, and a cloud without delivery answers 404
 * (idle). Until the back office publishes a roster, every account, PIN and session stays as it is.
 * Rollback: before the first roster is applied the previous runtime ignores the new tables; after
 * it, restore the verified schema034 copy (a roster has written accounts and PIN verifiers).
 */
export { STAFF_ROSTER_MIGRATION };
/** SHA-256 of the reviewed 035; any other 035 bytes are refused. */
export const STAFF_ROSTER_SHA256 =
  'da4bfb4db9ff5df2ecbca9019ca5c84aa416b5a2ea6d3fc499c8c451f3ce27fa';
/** The reviewed Wolt 034 this step follows. */
export const WOLT_SHA256 = '76c88c2aeba155e67d8538dcea9ae3cbb101e8722655be442d43f07d9ce2c01d';
export const RUNTIME_ROLE = 'pickchick_edge_runtime';
const PREVIOUS_LENGTH = 34;
export const STAFF_ROSTER_TABLES = Object.freeze([
  'staff_roster_accounts',
  'staff_roster_active',
  'staff_roster_pin_keys',
  'staff_roster_receipts',
  'staff_roster_snapshots',
]);
/** Every function 035 creates: two invoker trigger guards and the owner-rights apply function. */
export const STAFF_ROSTER_FUNCTIONS = Object.freeze([
  'guard_staff_roster_active()',
  'guard_staff_roster_receipt()',
  STAFF_ROSTER_APPLY_FUNCTION,
]);
const GUARD_FUNCTIONS = STAFF_ROSTER_FUNCTIONS.filter((f) => f !== STAFF_ROSTER_APPLY_FUNCTION);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const refused = (message) => Object.assign(new Error(message), { refusal: true });
const identifier = (value) => {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value))
    throw refused('Invalid identifier');
  return '"' + value + '"';
};
export function operatorMessage(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (error?.refusal === true) return message;
  // assertMenuSyncPrivileges names only relations and codes.
  if (/^Menu sync [A-Za-z0-9 ,:._-]{3,160}$/.test(message)) return message;
  return '';
}

/**
 * Every table, column and function privilege in the schema as sorted text rows (no OIDs). A
 * function without an explicit ACL shows PostgreSQL's default (owner and PUBLIC EXECUTE).
 */
async function privilegeRows(client, schema) {
  return (
    await client.query(
      `SELECT format('%s|%s||%s',CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,
                c.relname,x.privilege_type) AS p
         FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x
        WHERE c.relnamespace=$1::regnamespace AND c.relkind IN ('r','v','m','S','p')
       UNION ALL
       SELECT format('%s|%s|%s|%s',CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,
                c.relname,a.attname,x.privilege_type)
         FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid CROSS JOIN LATERAL aclexplode(a.attacl) x
        WHERE c.relnamespace=$1::regnamespace AND a.attnum>0 AND NOT a.attisdropped
       UNION ALL
       SELECT format('%s|%s(%s)||%s',CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,
                p.proname,
                (SELECT string_agg(format_type(t.oid,NULL),',' ORDER BY a.n)
                   FROM unnest(p.proargtypes) WITH ORDINALITY a(oid,n) JOIN pg_type t ON t.oid=a.oid),
                x.privilege_type)
         FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x
        WHERE p.pronamespace=$1::regnamespace
       ORDER BY 1`,
      [schema],
    )
  ).rows
    .map((r) => r.p)
    .sort();
}

/** The exact entries this step adds (owner entries of the new objects aside). */
function addedEntries(workerRole, runtimeRole) {
  const rows = [];
  for (const [table, p] of Object.entries(STAFF_ROSTER_WORKER_PRIVILEGES)) {
    if (p.select) rows.push(`${workerRole}|${table}||SELECT`);
    if (p.insert) rows.push(`${workerRole}|${table}||INSERT`);
    for (const column of p.update) rows.push(`${workerRole}|${table}|${column}|UPDATE`);
  }
  rows.push(`${workerRole}|${STAFF_ROSTER_APPLY_FUNCTION}||EXECUTE`);
  for (const table of STAFF_ROSTER_RUNTIME_READ) rows.push(`${runtimeRole}|${table}||SELECT`);
  return rows.sort();
}

/** The 035 functions as text: [] before 035, the reviewed three on 035. */
async function rosterFunctions(client, schema) {
  return (
    await client.query(
      `SELECT p.oid::regprocedure::text AS signature, p.prosecdef AS definer,
              p.proowner::regrole::text AS owner, p.proconfig AS config
         FROM pg_proc p
        WHERE p.pronamespace=$1::regnamespace
          AND (p.proname LIKE 'staff\\_roster\\_%' OR p.proname LIKE 'guard\\_staff\\_roster\\_%')
        ORDER BY 1`,
      [schema],
    )
  ).rows;
}
const reviewedFunctions = (rows, owner, schema) =>
  JSON.stringify(rows.map((r) => r.signature)) ===
    JSON.stringify([...STAFF_ROSTER_FUNCTIONS].sort()) &&
  rows.every((r) =>
    r.signature === STAFF_ROSTER_APPLY_FUNCTION
      ? r.definer === true &&
        r.owner === owner &&
        JSON.stringify(r.config) === JSON.stringify([`search_path=pg_catalog, ${schema}, pg_temp`])
      : r.definer === false && r.config === null,
  );

export async function staffRosterMigration(
  client,
  {
    mode,
    appRoot,
    branchId,
    schema = 'public',
    workerRole = MENU_SYNC_ROLE,
    runtimeRole = RUNTIME_ROLE,
    databaseDefaultsRevoked = true,
  },
) {
  if (!['inspect', 'apply'].includes(mode)) throw refused('Invalid mode');
  const ns = identifier(schema);
  identifier(workerRole);
  identifier(runtimeRole);
  // The reviewed ledger file of the candidate: its first 35 rows end with the reviewed 034 and 035.
  const reviewedLedger = JSON.parse(
    await readFile(join(appRoot, 'infra/windows/native-edge-backup-ledger.json'), 'utf8'),
  );
  const pinned = Array.isArray(reviewedLedger) ? reviewedLedger.slice(0, PREVIOUS_LENGTH + 1) : [];
  const file = await readFile(join(appRoot, 'db/edge/migrations', STAFF_ROSTER_MIGRATION));
  if (
    digest(file) !== STAFF_ROSTER_SHA256 ||
    pinned.length !== PREVIOUS_LENGTH + 1 ||
    pinned[PREVIOUS_LENGTH - 1].checksum !== WOLT_SHA256 ||
    pinned[PREVIOUS_LENGTH].version !== STAFF_ROSTER_MIGRATION ||
    pinned[PREVIOUS_LENGTH].checksum !== STAFF_ROSTER_SHA256
  )
    throw refused('Expected the reviewed migration035 and its ledger');
  const added = addedEntries(workerRole, runtimeRole);
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query('SET LOCAL search_path TO ' + ns);
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('pickchick-staff-roster-035',0))",
    );
    const others = (
      await client.query(
        `SELECT DISTINCT usename::text AS role FROM pg_stat_activity
         WHERE datname=current_database() AND pid<>pg_backend_pid()
           AND backend_type='client backend' AND usename IS DISTINCT FROM current_user ORDER BY 1`,
      )
    ).rows;
    if (others.length) throw refused('Edge services must be stopped');
    const branches = (await client.query('SELECT id FROM branch_config')).rows;
    if (branches.length !== 1 || branches[0].id !== branchId) throw refused('Branch differs');
    const ledger = (
      await client.query('SELECT scope,version,checksum FROM schema_migrations ORDER BY version')
    ).rows.map(({ scope, version, checksum }) => ({ version, checksum, scope }));
    const row = ({ version, checksum, scope }) => JSON.stringify({ version, checksum, scope });
    const same = (actual, expected) =>
      actual.length === expected.length && actual.every((r, i) => row(r) === row(expected[i]));
    const installed = same(ledger, pinned);
    if (!installed && !same(ledger, pinned.slice(0, PREVIOUS_LENGTH)))
      throw refused('Expected unchanged schema034 and only reviewed migration035');
    const roles = (
      await client.query(
        `SELECT rolname FROM pg_roles WHERE rolname=ANY($1) AND NOT rolsuper AND NOT rolbypassrls
           AND NOT rolcreaterole AND NOT rolcreatedb ORDER BY 1`,
        [[workerRole, runtimeRole]],
      )
    ).rows.map((r) => r.rolname);
    if (roles.length !== 2) throw refused('Existing restricted worker and runtime roles required');
    const owner = (await client.query('SELECT current_user::text AS u')).rows[0].u;
    const tables = (
      await client.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename', [
        schema,
      ])
    ).rows.map((r) => r.tablename);
    const present = STAFF_ROSTER_TABLES.filter((t) => tables.includes(t));
    const functions = await rosterFunctions(client, schema);
    if (
      installed
        ? present.length !== STAFF_ROSTER_TABLES.length ||
          !reviewedFunctions(functions, owner, schema)
        : present.length !== 0 || functions.length !== 0
    )
      throw refused('Staff roster objects differ from the ledger');
    await client.query(
      'LOCK TABLE ' +
        tables.map((n) => ns + '.' + identifier(n)).join(',') +
        ' IN ACCESS EXCLUSIVE MODE',
    );
    // Rows of every existing table by content (035 adds no column to an existing table).
    const columns = Object.fromEntries(
      (
        await client.query(
          `SELECT table_name AS name, array_agg(column_name::text ORDER BY ordinal_position) AS columns
             FROM information_schema.columns WHERE table_schema=$1 GROUP BY table_name`,
          [schema],
        )
      ).rows.map((r) => [r.name, r.columns]),
    );
    const existing = tables.filter(
      (t) => t !== 'schema_migrations' && !STAFF_ROSTER_TABLES.includes(t),
    );
    const rows = async () => {
      const result = {};
      for (const table of existing) {
        const projection = `jsonb_build_object(${columns[table]
          .map((c) => `'${c}',t.${identifier(c)}`)
          .join(',')})`;
        result[table] = (
          await client.query(
            `SELECT count(*)::text AS count, md5(COALESCE(string_agg(h,'' ORDER BY h),'')) AS hash
               FROM (SELECT md5((${projection})::text) h FROM ${ns}.${identifier(table)} t) r`,
          )
        ).rows[0];
      }
      return JSON.stringify(result);
    };
    // Entries of other roles than the owner: the step may add exactly `added`, nothing else (the
    // 035 trigger guards keep PostgreSQL's function default, like every earlier trigger function).
    const newObject = (p) => {
      const object = p.split('|')[1];
      return STAFF_ROSTER_TABLES.includes(object) || STAFF_ROSTER_FUNCTIONS.includes(object);
    };
    const foreign = async () =>
      (await privilegeRows(client, schema)).filter((p) => !p.startsWith(owner + '|'));
    const before = { rows: await rows(), privileges: await foreign() };
    const onNew = (list) => list.filter(newObject);
    const guards = (list) => list.filter((p) => GUARD_FUNCTIONS.includes(p.split('|')[1]));
    let applied = false;
    let expectedAfter;
    if (installed) {
      // Already on 035: a verified no-op when every reviewed right exists and only the worker and
      // the runtime reach the new tables and the apply function, with exactly their rights.
      const reviewed = [...added, ...guards(before.privileges)].sort();
      if (
        added.some((p) => !before.privileges.includes(p)) ||
        JSON.stringify(onNew(before.privileges)) !== JSON.stringify(reviewed)
      )
        throw refused('Staff roster rights differ; inspect');
      expectedAfter = before.privileges;
    } else {
      if (added.some((p) => before.privileges.includes(p)))
        throw refused('Staff roster rights already present before 035');
      await client.query(file.toString('utf8'));
      await client.query('INSERT INTO schema_migrations(scope,version,checksum) VALUES($1,$2,$3)', [
        'edge',
        STAFF_ROSTER_MIGRATION,
        STAFF_ROSTER_SHA256,
      ]);
      if (!reviewedFunctions(await rosterFunctions(client, schema), owner, schema))
        throw refused('Staff roster functions differ after 035');
      await client.query(staffRosterWorkerGrants(workerRole, schema));
      await client.query(staffRosterRuntimeGrantSql(runtimeRole, schema));
      applied = mode === 'apply';
    }
    const after = { rows: await rows(), privileges: await foreign() };
    if (after.rows !== before.rows) throw refused('Data changed during migration');
    // The trigger guards may only carry PostgreSQL's PUBLIC default (CI databases keep it).
    if (!installed)
      expectedAfter = [...new Set([...before.privileges, ...added, ...guards(after.privileges)])];
    if (JSON.stringify(after.privileges) !== JSON.stringify([...expectedAfter].sort()))
      throw refused('Privileges changed beyond the reviewed staff roster rights');
    // Only the worker and the runtime reach the new tables and the apply function; the trigger
    // guards hold no grant beyond PostgreSQL's default (they run only as triggers).
    const reach = onNew(after.privileges).filter((p) => !guards(after.privileges).includes(p));
    if (JSON.stringify(reach) !== JSON.stringify(added))
      throw refused('Unexpected role can reach staff roster objects');
    if (guards(after.privileges).some((p) => !p.startsWith('PUBLIC|')))
      throw refused('Unexpected role can reach staff roster objects');
    await assertMenuSyncPrivileges(client, workerRole, schema, {
      databaseDefaultsRevoked,
      stationPlans: true,
      registerSettings: true,
      staffRoster: true,
    });
    const rosters = Number(
      (await client.query('SELECT count(*)::text AS n FROM staff_roster_snapshots')).rows[0].n,
    );
    if (!installed && rosters !== 0) throw refused('No staff roster may exist before 035');
    const staff = Number(
      (await client.query('SELECT count(*)::text AS n FROM local_staff')).rows[0].n,
    );
    await client.query(applied ? 'COMMIT' : 'ROLLBACK');
    return {
      mode,
      migration: STAFF_ROSTER_MIGRATION,
      migrations: installed || applied ? PREVIOUS_LENGTH + 1 : PREVIOUS_LENGTH,
      applied,
      alreadyInstalled: installed,
      workerRole,
      runtimeRole,
      rosterVersions: rosters,
      staffAccounts: staff,
      dataPreserved: true,
      privilegesPreserved: true,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

async function main() {
  const [mode, toolsRoot, appRoot, branchId, ...extra] = process.argv.slice(2);
  if (
    !['inspect', 'apply'].includes(mode ?? '') ||
    extra.length ||
    !toolsRoot ||
    !appRoot ||
    !/^[a-f0-9-]{36}$/.test(branchId ?? '')
  )
    throw refused('Invalid staff roster migration invocation');
  const url = new URL(process.env.EDGE_DATABASE_URL ?? '');
  if (
    url.hostname !== '127.0.0.1' ||
    url.port !== '55433' ||
    url.pathname !== '/pickchick_edge' ||
    url.username !== 'pickchick_edge_owner'
  )
    throw refused('Expected local edge owner');
  const { Client } = createRequire(join(resolve(toolsRoot), 'package.json'))('pg');
  const client = new Client({
    connectionString: url.href,
    connectionTimeoutMillis: 3000,
    statement_timeout: 120000,
  });
  client.on('error', () => {});
  await client.connect();
  try {
    console.log(JSON.stringify(await staffRosterMigration(client, { mode, appRoot, branchId })));
  } finally {
    await client.end();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    const reason = operatorMessage(error);
    console.error(
      `Staff roster migration stopped${reason ? ': ' + reason : ''}; inspect protected state.`,
    );
    process.exitCode = 1;
  });
