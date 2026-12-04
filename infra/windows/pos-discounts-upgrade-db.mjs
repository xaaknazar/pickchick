import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MENU_SYNC_ROLE, assertMenuSyncPrivileges } from './menu-sync-worker-grants.mjs';

/**
 * Edge schema031 -> 032 (POS discounts, «Скидки на кассе», owner 04.12.2026;
 * docs/operations/backoffice-pos-discounts.md). Run by the edge owner with every edge service
 * stopped and a fresh verified schema031 backup (the backup tool of this release already knows
 * schema032). `inspect` changes nothing. `apply` runs in one transaction: exactly the reviewed 032
 * bytes and its ledger row. 032 lets register_settings_snapshots hold settings schema 2 (with the
 * discounts) and replaces append_cashier_order_report(uuid) in place so an order report keeps the
 * line discounts; it grants nothing. The tool proves that every existing row is unchanged, that no
 * privilege of any relation or column changed, that the replaced function keeps its owner, ACL,
 * invoker rights and settings, and that the menu-sync worker still holds exactly its reviewed set
 * with the register settings rights of 031. A point already on the reviewed 032
 * is a verified no-op for both modes; any other ledger is refused.
 *
 * Nothing is switched on: the menu-sync worker of this runtime asks the cloud for settings schema
 * 1 or 2 only once 032 is in the ledger, and until a schema-2 version is applied GET pos/config has
 * no discounts and the cash desk shows no «Скидка» button.
 * Rollback: the previous runtime reads schema-1 versions only; a schema-2 version applied by the
 * new runtime is parsed by it as invalid, so roll back only before the cloud delivers schema 2
 * (or restore the schema031 copy).
 */
export const POS_DISCOUNTS_MIGRATION = '032_edge_pos_discounts.sql';
/** SHA-256 of the reviewed 032; any other 032 bytes are refused. */
export const POS_DISCOUNTS_SHA256 =
  '5f72d3d1c8dcc3ec8ea218e1164e808097cf4bbe51225c283f2f7b158b9db830';
/** The reviewed register settings 031 this step follows. */
export const REGISTER_SETTINGS_SHA256 =
  '966e7fb524a5b853fc657008a7289e4375e82013b4e8ad151367fd484e0102f6';
const PREVIOUS_LENGTH = 31;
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

/** The CHECK constraints of the snapshot table as text (the only thing 032 changes). */
async function snapshotChecks(client, schema) {
  return (
    await client.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid=($1 || '.register_settings_snapshots')::regclass AND contype='c'
          AND pg_get_constraintdef(oid) LIKE '%schema_version%' ORDER BY 1`,
      [identifier(schema)],
    )
  ).rows.map((r) => r.def);
}

/** Owner, ACL, security and settings of the report function 032 replaces (never its body). */
async function reportFunction(client, schema) {
  const rows = (
    await client.query(
      `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS secdef,
              COALESCE(p.proconfig::text,'') AS config,
              COALESCE((SELECT string_agg(x::text,',' ORDER BY x::text) FROM unnest(p.proacl) x),'') AS acl
         FROM pg_proc p WHERE p.pronamespace=$1::regnamespace
          AND p.oid=($2 || '.append_cashier_order_report(uuid)')::regprocedure`,
      [schema, identifier(schema)],
    )
  ).rows;
  if (rows.length !== 1) throw refused('Cashier order report function required');
  return JSON.stringify(rows[0]);
}

export async function posDiscountsMigration(
  client,
  {
    mode,
    appRoot,
    branchId,
    schema = 'public',
    workerRole = MENU_SYNC_ROLE,
    databaseDefaultsRevoked = true,
  },
) {
  if (!['inspect', 'apply'].includes(mode)) throw refused('Invalid mode');
  const ns = identifier(schema);
  identifier(workerRole);
  // The reviewed ledger file of the candidate: its first 32 rows end with the reviewed 031 and 032.
  const reviewedLedger = JSON.parse(
    await readFile(join(appRoot, 'infra/windows/native-edge-backup-ledger.json'), 'utf8'),
  );
  const pinned = Array.isArray(reviewedLedger) ? reviewedLedger.slice(0, PREVIOUS_LENGTH + 1) : [];
  const file = await readFile(join(appRoot, 'db/edge/migrations', POS_DISCOUNTS_MIGRATION));
  if (
    digest(file) !== POS_DISCOUNTS_SHA256 ||
    pinned.length !== PREVIOUS_LENGTH + 1 ||
    pinned[PREVIOUS_LENGTH - 1].checksum !== REGISTER_SETTINGS_SHA256 ||
    pinned[PREVIOUS_LENGTH].version !== POS_DISCOUNTS_MIGRATION ||
    pinned[PREVIOUS_LENGTH].checksum !== POS_DISCOUNTS_SHA256
  )
    throw refused('Expected the reviewed migration032 and its ledger');
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query('SET LOCAL search_path TO ' + ns);
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('pickchick-pos-discounts-032',0))",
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
      throw refused('Expected unchanged schema031 and only reviewed migration032');
    const roles = (
      await client.query(
        `SELECT rolname FROM pg_roles WHERE rolname=$1 AND NOT rolsuper AND NOT rolbypassrls
           AND NOT rolcreaterole AND NOT rolcreatedb`,
        [workerRole],
      )
    ).rows;
    if (roles.length !== 1) throw refused('Existing restricted worker role required');
    const checks = await snapshotChecks(client, schema);
    const widened = checks.length === 1 && /\b1, 2\b/.test(checks[0]);
    if (checks.length !== 1 || widened !== installed)
      throw refused('Register settings snapshot check differs from the ledger');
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
        result[table] = (
          await client.query(
            `SELECT count(*)::text AS count, md5(COALESCE(string_agg(h,'' ORDER BY h),'')) AS hash
               FROM (SELECT md5((${projection})::text) h FROM ${ns}.${identifier(table)} t) r`,
          )
        ).rows[0];
      }
      return JSON.stringify(result);
    };
    const before = {
      rows: await rows(),
      privileges: await privilegeRows(client, schema),
      report: await reportFunction(client, schema),
    };
    let applied = false;
    if (!installed) {
      await client.query(file.toString('utf8'));
      await client.query('INSERT INTO schema_migrations(scope,version,checksum) VALUES($1,$2,$3)', [
        'edge',
        POS_DISCOUNTS_MIGRATION,
        POS_DISCOUNTS_SHA256,
      ]);
      const after = await snapshotChecks(client, schema);
      if (after.length !== 1 || !/\b1, 2\b/.test(after[0]))
        throw refused('Register settings snapshot check differs after 032');
      applied = mode === 'apply';
    }
    const after = {
      rows: await rows(),
      privileges: await privilegeRows(client, schema),
      report: await reportFunction(client, schema),
    };
    if (after.rows !== before.rows) throw refused('Data changed during migration');
    if (
      JSON.stringify(after.privileges) !== JSON.stringify(before.privileges) ||
      after.report !== before.report
    )
      throw refused('Privileges changed during migration');
    await assertMenuSyncPrivileges(client, workerRole, schema, {
      databaseDefaultsRevoked,
      stationPlans: true,
      registerSettings: true,
    });
    const versions = (
      await client.query(
        `SELECT count(*)::integer AS total, count(*) FILTER (WHERE schema_version=2)::integer AS v2
           FROM register_settings_snapshots`,
      )
    ).rows[0];
    await client.query(applied ? 'COMMIT' : 'ROLLBACK');
    return {
      mode,
      migration: POS_DISCOUNTS_MIGRATION,
      migrations: installed || applied ? PREVIOUS_LENGTH + 1 : PREVIOUS_LENGTH,
      applied,
      alreadyInstalled: installed,
      workerRole,
      settingsVersions: versions.total,
      discountVersions: versions.v2,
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
    throw refused('Invalid POS discounts migration invocation');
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
    console.log(JSON.stringify(await posDiscountsMigration(client, { mode, appRoot, branchId })));
  } finally {
    await client.end();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    const reason = operatorMessage(error);
    console.error(
      `POS discounts migration stopped${reason ? ': ' + reason : ''}; inspect protected state.`,
    );
    process.exitCode = 1;
  });
