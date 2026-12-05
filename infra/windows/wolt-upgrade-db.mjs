import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MENU_SYNC_ROLE, assertMenuSyncPrivileges } from './menu-sync-worker-grants.mjs';

/**
 * Edge schema033 -> 034 (Wolt, the third aggregator, owner 05.12.2026;
 * docs/operations/backoffice-wolt.md «Действующая точка: 033 -> 034»). Run by the edge owner with
 * every edge service stopped and a fresh verified schema033 backup (the backup tool of this
 * release already knows schema034). `inspect` changes nothing. `apply` runs in one transaction:
 * exactly the reviewed 034 bytes and its ledger row. 034 widens the Glovo CHECKs of 026/027/028
 * (and the 032 register settings schema pin to 3) to Wolt, recreates pos_payment_method_seed and
 * pos_sale_assert_complete in place (same signature, owner and ACL) and adds one DISABLED
 * aggregator_wolt row to pos_payment_methods per branch. No relation, column or privilege is
 * added, so the tool proves that every privilege is unchanged, that every existing row is
 * unchanged and the only new rows are those disabled aggregator_wolt rows, that
 * pos_sale_assert_complete differs from the 033 one only by aggregator_wolt in the hall check,
 * and that the menu-sync worker still holds exactly its reviewed set with the register settings
 * rights of 031. A point already on the reviewed 034 is a verified no-op for both modes; any other
 * ledger is refused.
 *
 * Nothing is switched on: the Wolt method stays off until the owner enables it («Справочники
 * кассы» schema 3 or scripts/pos-sales-setup.mjs); until then the cash desk offers no Wolt.
 * Rollback: the previous runtime never lists aggregator_wolt (its method list is the eight of the
 * contract) and keeps selling as before on 034 while Wolt is off.
 */
export const WOLT_MIGRATION = '034_edge_wolt_channel.sql';
/** SHA-256 of the reviewed 034; any other 034 bytes are refused. */
export const WOLT_SHA256 = '76c88c2aeba155e67d8538dcea9ae3cbb101e8722655be442d43f07d9ce2c01d';
/** The reviewed final withdrawal 033 this step follows. */
export const CASH_SHIFT_WITHDRAWAL_SHA256 =
  '23ba0b51980ba9fbada91b2e9cf33c225ae0f322cfc32525c35f98946c7a005c';
export const RUNTIME_ROLE = 'pickchick_edge_runtime';
export const WOLT_METHOD = 'aggregator_wolt';
const PREVIOUS_LENGTH = 33;
/** Every CHECK 034 recreates, by table and name: before 034 none names Wolt, after it each does. */
export const WOLT_CHECKS = Object.freeze([
  ['pos_sales', 'pos_sales_sales_channel_check'],
  ['pos_sale_tenders', 'pos_sale_tenders_method_check'],
  ['pos_sale_tenders', 'pos_sale_tenders_check'],
  ['pos_refund_tenders', 'pos_refund_tenders_method_check'],
  ['pos_payment_methods', 'pos_payment_methods_code_check'],
  ['pos_sales_setting_changes', 'pos_sales_setting_changes_subject_check'],
  ['delivery_handovers', 'delivery_handovers_provider_check'],
  ['courier_incidents', 'courier_incidents_provider_check'],
]);
const SCHEMA_VERSION_CHECK = [
  'register_settings_snapshots',
  'register_settings_snapshots_schema_version_check',
];
const FUNCTIONS = Object.freeze([
  'pos_payment_method_seed(uuid)',
  'pos_sale_assert_complete(uuid,uuid)',
]);
/** The one line of pos_sale_assert_complete that 034 changes (026 -> 034). */
export const HALL_CHECK_033 =
  "OR (s.sales_channel='hall' AND methods&&ARRAY['aggregator_yandex_eda','aggregator_glovo'])";
export const HALL_CHECK_034 =
  "OR (s.sales_channel='hall' AND methods&&ARRAY['aggregator_yandex_eda','aggregator_glovo','aggregator_wolt'])";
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

/** Every table, column and function privilege in the schema as sorted text rows (no OIDs). */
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
       SELECT format('%s|%s()|%s|%s',CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,
                p.proname,pg_get_function_identity_arguments(p.oid),x.privilege_type)
         FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) x
        WHERE p.pronamespace=$1::regnamespace
       UNION ALL
       SELECT format('owner|%s|%s|%s',p.proname,pg_get_function_identity_arguments(p.oid),
                p.proowner::regrole::text||CASE WHEN p.prosecdef THEN ' definer' ELSE ' invoker' END)
         FROM pg_proc p WHERE p.pronamespace=$1::regnamespace`,
      [schema],
    )
  ).rows
    .map((r) => r.p)
    .sort();
}

/** The CHECKs and functions 034 touches, as text (constraint definitions and function bodies). */
async function woltObjects(client, schema) {
  const ns = identifier(schema);
  const checks = [];
  for (const [table, name] of [...WOLT_CHECKS, SCHEMA_VERSION_CHECK]) {
    const row = (
      await client.query(
        `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
          WHERE c.conrelid=($1 || '.' || $2)::regclass AND c.conname=$3 AND c.contype='c'`,
        [ns, identifier(table), name],
      )
    ).rows;
    checks.push(row.length === 1 ? row[0].def : null);
  }
  const functions = [];
  for (const fn of FUNCTIONS) {
    const row = (
      await client.query(`SELECT p.prosrc FROM pg_proc p WHERE p.oid=to_regprocedure($1)`, [
        `${ns}.${fn}`,
      ])
    ).rows;
    functions.push(row.length === 1 ? row[0].prosrc : null);
  }
  return { checks, functions };
}
const before034 = ({ checks, functions }) =>
  checks.every((def) => typeof def === 'string' && !def.includes('wolt')) &&
  checks.at(-1).includes('ARRAY[1, 2]') &&
  functions.every((src) => typeof src === 'string' && !src.includes('wolt')) &&
  functions[1].split(HALL_CHECK_033).length === 2;
const reviewed034 = ({ checks, functions }) =>
  checks
    .slice(0, -1)
    .every(
      (def) =>
        typeof def === 'string' && def.includes("'wolt'") !== def.includes("'aggregator_wolt'"),
    ) &&
  checks.at(-1)?.includes('ARRAY[1, 2, 3]') === true &&
  functions[0]?.includes("'aggregator_wolt'") === true &&
  typeof functions[1] === 'string' &&
  functions[1].split(HALL_CHECK_034).length === 2 &&
  !functions[1].includes(HALL_CHECK_033);

export async function woltMigration(
  client,
  {
    mode,
    appRoot,
    branchId,
    schema = 'public',
    runtimeRole = RUNTIME_ROLE,
    workerRole = MENU_SYNC_ROLE,
    databaseDefaultsRevoked = true,
  },
) {
  if (!['inspect', 'apply'].includes(mode)) throw refused('Invalid mode');
  const ns = identifier(schema);
  identifier(runtimeRole);
  identifier(workerRole);
  // The reviewed ledger file of the candidate: its first 34 rows end with the reviewed 033 and 034.
  const reviewedLedger = JSON.parse(
    await readFile(join(appRoot, 'infra/windows/native-edge-backup-ledger.json'), 'utf8'),
  );
  const pinned = Array.isArray(reviewedLedger) ? reviewedLedger.slice(0, PREVIOUS_LENGTH + 1) : [];
  const file = await readFile(join(appRoot, 'db/edge/migrations', WOLT_MIGRATION));
  if (
    digest(file) !== WOLT_SHA256 ||
    pinned.length !== PREVIOUS_LENGTH + 1 ||
    pinned[PREVIOUS_LENGTH - 1].checksum !== CASH_SHIFT_WITHDRAWAL_SHA256 ||
    pinned[PREVIOUS_LENGTH].version !== WOLT_MIGRATION ||
    pinned[PREVIOUS_LENGTH].checksum !== WOLT_SHA256
  )
    throw refused('Expected the reviewed migration034 and its ledger');
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query('SET LOCAL search_path TO ' + ns);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('pickchick-wolt-034',0))");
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
      throw refused('Expected unchanged schema033 and only reviewed migration034');
    const roles = (
      await client.query(
        `SELECT rolname FROM pg_roles WHERE rolname=ANY($1) AND NOT rolsuper AND NOT rolbypassrls
           AND NOT rolcreaterole AND NOT rolcreatedb ORDER BY 1`,
        [[runtimeRole, workerRole]],
      )
    ).rows;
    if (roles.length !== 2) throw refused('Existing restricted runtime and worker roles required');
    const objects = await woltObjects(client, schema);
    if (installed ? !reviewed034(objects) : !before034(objects))
      throw refused('Wolt checks or functions differ from the ledger');
    const methodRows = async () =>
      (
        await client.query(
          `SELECT b.id::text AS branch,
                  (SELECT jsonb_build_object('enabled',m.enabled,'requires_approval',m.requires_approval,
                     'allow_in_mix',m.allow_in_mix,'fiscal_policy',m.fiscal_policy)
                     FROM pos_payment_methods m WHERE m.branch_id=b.id AND m.code=$1) AS wolt
             FROM branch_config b ORDER BY b.id`,
          [WOLT_METHOD],
        )
      ).rows;
    const tables = (
      await client.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename', [
        schema,
      ])
    ).rows.map((r) => r.tablename);
    await client.query(
      'LOCK TABLE ' +
        tables.map((n) => ns + '.' + identifier(n)).join(',') +
        ' IN ACCESS EXCLUSIVE MODE',
    );
    // Rows of every table by content; pos_payment_methods without the Wolt rows (034 adds them).
    const columns = Object.fromEntries(
      (
        await client.query(
          `SELECT table_name AS name, array_agg(column_name::text ORDER BY ordinal_position) AS columns
             FROM information_schema.columns WHERE table_schema=$1 GROUP BY table_name`,
          [schema],
        )
      ).rows.map((r) => [r.name, r.columns]),
    );
    const existing = tables.filter((t) => t !== 'schema_migrations');
    const rows = async () => {
      const result = {};
      for (const table of existing) {
        const projection = `jsonb_build_object(${columns[table]
          .map((c) => `'${c}',t.${identifier(c)}`)
          .join(',')})`;
        const where = table === 'pos_payment_methods' ? ` WHERE t.code<>'${WOLT_METHOD}'` : '';
        result[table] = (
          await client.query(
            `SELECT count(*)::text AS count, md5(COALESCE(string_agg(h,'' ORDER BY h),'')) AS hash
               FROM (SELECT md5((${projection})::text) h FROM ${ns}.${identifier(table)} t${where}) r`,
          )
        ).rows[0];
      }
      return JSON.stringify(result);
    };
    const disabledRow = JSON.stringify({
      enabled: false,
      allow_in_mix: false,
      fiscal_policy: 'not_required',
      requires_approval: false,
    });
    const before = {
      rows: await rows(),
      privileges: await privilegeRows(client, schema),
      methods: await methodRows(),
    };
    let applied = false;
    if (installed) {
      // Already on 034: every branch has its Wolt row (enabled or not: the owner's choice).
      if (before.methods.some((m) => m.wolt === null))
        throw refused('Wolt payment method row missing; inspect');
    } else {
      if (before.methods.some((m) => m.wolt !== null))
        throw refused('Wolt payment method row before 034; inspect');
      await client.query(file.toString('utf8'));
      await client.query('INSERT INTO schema_migrations(scope,version,checksum) VALUES($1,$2,$3)', [
        'edge',
        WOLT_MIGRATION,
        WOLT_SHA256,
      ]);
      const after = await woltObjects(client, schema);
      // The sale rule is the 033 one with aggregator_wolt in the hall check, and nothing else.
      if (
        !reviewed034(after) ||
        after.functions[1] !== objects.functions[1].replace(HALL_CHECK_033, HALL_CHECK_034)
      )
        throw refused('Wolt checks or functions differ after 034');
      applied = mode === 'apply';
    }
    const after = {
      rows: await rows(),
      privileges: await privilegeRows(client, schema),
      methods: await methodRows(),
    };
    if (after.rows !== before.rows) throw refused('Data changed during migration');
    if (
      !installed &&
      after.methods.some((m) => m.wolt === null || JSON.stringify(m.wolt) !== disabledRow)
    )
      throw refused('Wolt payment method rows differ after 034');
    if (JSON.stringify(after.privileges) !== JSON.stringify(before.privileges))
      throw refused('Privileges changed during migration');
    await assertMenuSyncPrivileges(client, workerRole, schema, {
      databaseDefaultsRevoked,
      stationPlans: true,
      registerSettings: true,
    });
    const wolt = after.methods[0]?.wolt ?? null;
    await client.query(applied ? 'COMMIT' : 'ROLLBACK');
    return {
      mode,
      migration: WOLT_MIGRATION,
      migrations: installed || applied ? PREVIOUS_LENGTH + 1 : PREVIOUS_LENGTH,
      applied,
      alreadyInstalled: installed,
      runtimeRole,
      workerRole,
      woltEnabled: wolt?.enabled === true,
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
    throw refused('Invalid Wolt migration invocation');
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
    console.log(JSON.stringify(await woltMigration(client, { mode, appRoot, branchId })));
  } finally {
    await client.end();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    const reason = operatorMessage(error);
    console.error(`Wolt migration stopped${reason ? ': ' + reason : ''}; inspect protected state.`);
    process.exitCode = 1;
  });
