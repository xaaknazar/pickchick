import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MENU_SYNC_ROLE,
  assertMenuSyncPrivileges,
  registerSettingsWorkerGrants,
} from './menu-sync-worker-grants.mjs';
import {
  REGISTER_SETTINGS_MIGRATION,
  REGISTER_SETTINGS_RUNTIME_READ,
  REGISTER_SETTINGS_WORKER_PRIVILEGES,
  registerSettingsRuntimeGrantSql,
} from './register-settings-grants.mjs';

/**
 * Edge schema030 -> 031 (register settings, «Справочники кассы», owner 04.12.2026;
 * docs/operations/backoffice-register-settings.md). Run by the edge owner with every edge service
 * stopped and a fresh verified schema030 backup (the backup tool of this release already knows
 * schema031). `inspect` changes nothing. `apply` runs in one transaction: exactly the reviewed 031
 * bytes and its ledger row, the register settings rights of the existing menu-sync worker role
 * (register-settings-grants.mjs) and SELECT on the two read tables for the edge runtime. The tool
 * proves that every existing row is unchanged, that no other privilege of any existing relation
 * changed, that the worker holds exactly its reviewed set and that only the worker and the runtime
 * reach the new tables. A point already on the reviewed 031 with exactly these rights is a
 * verified no-op for both modes; any other ledger is refused.
 *
 * Nothing is switched on: the Windows menu-sync worker (EDGE_REGISTER_SETTINGS_SYNC_MODE absent =
 * auto) starts asking the cloud only once these rights exist, and a cloud without delivery answers
 * 404 (idle). Until the back office publishes a version, GET pos/config answers
 * register_settings null and the cash desk keeps today's names, reasons and cash buttons.
 * Rollback: the previous runtime never reads the new tables and keeps working on 031.
 */
export { REGISTER_SETTINGS_MIGRATION };
/** SHA-256 of the reviewed 031; any other 031 bytes are refused. */
export const REGISTER_SETTINGS_SHA256 =
  '966e7fb524a5b853fc657008a7289e4375e82013b4e8ad151367fd484e0102f6';
/** The reviewed pairing 030 (ADR-0020) this step follows. */
export const POS_PAIRING_SHA256 =
  'fa68919a50255dfa5aa449401925c1715b4a05c0c85ab5ed35a4bf7c7708e344';
export const RUNTIME_ROLE = 'pickchick_edge_runtime';
const PREVIOUS_LENGTH = 30;
const NEW_TABLES = [
  'register_settings_active',
  'register_settings_receipts',
  'register_settings_snapshots',
];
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

/** Every table and column privilege in the schema as sorted text rows (no OIDs). */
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
       ORDER BY 1`,
      [schema],
    )
  ).rows.map((r) => r.p);
}

/** The exact entries this step adds (owner entries of the new tables aside). */
function addedEntries(workerRole, runtimeRole) {
  const rows = [];
  for (const [table, p] of Object.entries(REGISTER_SETTINGS_WORKER_PRIVILEGES)) {
    if (p.select) rows.push(`${workerRole}|${table}||SELECT`);
    if (p.insert) rows.push(`${workerRole}|${table}||INSERT`);
    for (const column of p.update) rows.push(`${workerRole}|${table}|${column}|UPDATE`);
  }
  for (const table of REGISTER_SETTINGS_RUNTIME_READ) rows.push(`${runtimeRole}|${table}||SELECT`);
  return rows.sort();
}

export async function registerSettingsMigration(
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
  // The reviewed ledger file of the candidate: its first 31 rows end with the reviewed 030 and 031.
  const reviewedLedger = JSON.parse(
    await readFile(join(appRoot, 'infra/windows/native-edge-backup-ledger.json'), 'utf8'),
  );
  const pinned = Array.isArray(reviewedLedger) ? reviewedLedger.slice(0, PREVIOUS_LENGTH + 1) : [];
  const file = await readFile(join(appRoot, 'db/edge/migrations', REGISTER_SETTINGS_MIGRATION));
  if (
    digest(file) !== REGISTER_SETTINGS_SHA256 ||
    pinned.length !== PREVIOUS_LENGTH + 1 ||
    pinned[PREVIOUS_LENGTH - 1].checksum !== POS_PAIRING_SHA256 ||
    pinned[PREVIOUS_LENGTH].version !== REGISTER_SETTINGS_MIGRATION ||
    pinned[PREVIOUS_LENGTH].checksum !== REGISTER_SETTINGS_SHA256
  )
    throw refused('Expected the reviewed migration031 and its ledger');
  const added = addedEntries(workerRole, runtimeRole);
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query('SET LOCAL search_path TO ' + ns);
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('pickchick-register-settings-031',0))",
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
      throw refused('Expected unchanged schema030 and only reviewed migration031');
    const roles = (
      await client.query(
        `SELECT rolname FROM pg_roles WHERE rolname=ANY($1) AND NOT rolsuper AND NOT rolbypassrls
           AND NOT rolcreaterole AND NOT rolcreatedb ORDER BY 1`,
        [[workerRole, runtimeRole]],
      )
    ).rows.map((r) => r.rolname);
    if (roles.length !== 2) throw refused('Existing restricted worker and runtime roles required');
    const tables = (
      await client.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename', [
        schema,
      ])
    ).rows.map((r) => r.tablename);
    if (NEW_TABLES.some((t) => tables.includes(t)) !== installed)
      throw refused('Register settings objects differ from the ledger');
    await client.query(
      'LOCK TABLE ' +
        tables.map((n) => ns + '.' + identifier(n)).join(',') +
        ' IN ACCESS EXCLUSIVE MODE',
    );
    // Rows of every existing table by content, with the columns read before 031 (it adds one).
    const columns = Object.fromEntries(
      (
        await client.query(
          `SELECT table_name AS name, array_agg(column_name::text ORDER BY ordinal_position) AS columns
             FROM information_schema.columns WHERE table_schema=$1 GROUP BY table_name`,
          [schema],
        )
      ).rows.map((r) => [r.name, r.columns]),
    );
    const existing = tables.filter((t) => t !== 'schema_migrations' && !NEW_TABLES.includes(t));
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
    const owner = (await client.query('SELECT current_user::text AS u')).rows[0].u;
    // Entries of other roles than the owner: the step may add exactly `added`, nothing else.
    const foreign = async () =>
      (await privilegeRows(client, schema)).filter((p) => !p.startsWith(owner + '|'));
    const before = { rows: await rows(), privileges: await foreign() };
    const expectedAfter = [...new Set([...before.privileges, ...added])].sort();
    const onNewTables = (list) => list.filter((p) => NEW_TABLES.includes(p.split('|')[1]));
    let applied = false;
    if (installed) {
      // Already on 031: a verified no-op when every reviewed right exists and only the worker and
      // the runtime reach the new tables, with exactly their reviewed rights.
      if (
        added.some((p) => !before.privileges.includes(p)) ||
        JSON.stringify(onNewTables(before.privileges)) !== JSON.stringify(onNewTables(added))
      )
        throw refused('Register settings rights differ; inspect');
    } else {
      if (added.some((p) => before.privileges.includes(p)))
        throw refused('Register settings rights already present before 031');
      await client.query(file.toString('utf8'));
      await client.query('INSERT INTO schema_migrations(scope,version,checksum) VALUES($1,$2,$3)', [
        'edge',
        REGISTER_SETTINGS_MIGRATION,
        REGISTER_SETTINGS_SHA256,
      ]);
      await client.query(registerSettingsWorkerGrants(workerRole, schema));
      await client.query(registerSettingsRuntimeGrantSql(runtimeRole, schema));
      applied = mode === 'apply';
    }
    const after = { rows: await rows(), privileges: await foreign() };
    if (after.rows !== before.rows) throw refused('Data changed during migration');
    if (JSON.stringify(after.privileges) !== JSON.stringify(expectedAfter))
      throw refused('Privileges changed beyond the reviewed register settings rights');
    // Only the worker and the runtime reach the new tables, each with exactly its reviewed rights.
    if (JSON.stringify(onNewTables(after.privileges)) !== JSON.stringify(onNewTables(added)))
      throw refused('Unexpected role can reach register settings tables');
    await assertMenuSyncPrivileges(client, workerRole, schema, {
      databaseDefaultsRevoked,
      stationPlans: true,
      registerSettings: true,
    });
    const versions = Number(
      (await client.query('SELECT count(*)::text AS n FROM register_settings_snapshots')).rows[0].n,
    );
    if (!installed && versions !== 0)
      throw refused('No register settings version may exist before 031');
    await client.query(applied ? 'COMMIT' : 'ROLLBACK');
    return {
      mode,
      migration: REGISTER_SETTINGS_MIGRATION,
      migrations: installed || applied ? PREVIOUS_LENGTH + 1 : PREVIOUS_LENGTH,
      applied,
      alreadyInstalled: installed,
      workerRole,
      runtimeRole,
      settingsVersions: versions,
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
    throw refused('Invalid register settings migration invocation');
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
    console.log(
      JSON.stringify(await registerSettingsMigration(client, { mode, appRoot, branchId })),
    );
  } finally {
    await client.end();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    const reason = operatorMessage(error);
    console.error(
      `Register settings migration stopped${reason ? ': ' + reason : ''}; inspect protected state.`,
    );
    process.exitCode = 1;
  });
