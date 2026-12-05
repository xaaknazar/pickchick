import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Edge schema037 -> 038 («Настройки точки», owner 05.12.2026; docs/operations/backoffice-admin.md
 * «Сделано (102/038)»). Run by the edge owner with every edge service stopped and a fresh verified
 * schema037 backup (the backup tool of this release already knows schema038). `inspect` changes
 * nothing. `apply` runs in one transaction: exactly the reviewed 038 bytes and its ledger row. 038
 * grants nothing and creates nothing: it only widens the schema CHECK of register_settings_snapshots
 * (031/034) to settings schema 4 (the receipt texts). The tool proves that every existing row is
 * unchanged, that no privilege of any relation or function changed, that the snapshot CHECK is
 * exactly the reviewed one before (schemas 1-3) and after (1-4 with `receipt` exactly in 4), and
 * that no schema 4 snapshot exists before. A point already on the reviewed 038 is a verified no-op
 * for both modes; any other ledger is refused.
 *
 * From the commit on, the menu-sync worker pulls the register settings with accepts [1, 2, 3, 4]
 * (a cloud before 102 refuses 4 and the worker asks as 034-037 do) and the cash desk gets the
 * receipt texts of the point in GET pos/config. Rollback: restore the verified schema037 copy, as
 * after every step (whatever the point did after the copy is not in it).
 */
export const RECEIPT_TEXTS_MIGRATION = '038_edge_receipt_texts.sql';
/** SHA-256 of the reviewed 038; any other 038 bytes are refused. */
export const RECEIPT_TEXTS_SHA256 =
  'a9f05e72413e20ae3c5eff696f9664b8af3509fc17637101fdcef62049886cbe';
/** The reviewed event journal 037 this step follows. */
export const EVENT_JOURNAL_SHA256 =
  '40ad0cfd0c9a6a0fb4760fe08e0c80515277d9b47a971a1cfcec490e618c0965';
const PREVIOUS_LENGTH = 37;
const CHECK_NAME = 'register_settings_snapshots_schema_version_check';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const refused = (message) => Object.assign(new Error(message), { refusal: true });
const identifier = (value) => {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value))
    throw refused('Invalid identifier');
  return '"' + value + '"';
};
export function operatorMessage(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  return error?.refusal === true ? message : '';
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

/** The schema CHECKs of register_settings_snapshots (name and definition). */
async function snapshotChecks(client, schema) {
  return (
    await client.query(
      `SELECT c.conname AS name, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
        WHERE c.conrelid=to_regclass($1) AND c.contype='c'
          AND pg_get_constraintdef(c.oid) LIKE '%schema_version%' ORDER BY 1`,
      [`${identifier(schema)}.register_settings_snapshots`],
    )
  ).rows;
}
/** Exactly the one CHECK of 034 (schemas 1-3) or of 038 (1-4, `receipt` exactly in 4). */
const reviewedCheck = (rows, after) =>
  rows.length === 1 &&
  rows[0].name === CHECK_NAME &&
  /schema_version = ANY \(ARRAY\[(\d+(?:, \d+)*)\]\)/.exec(rows[0].def)?.[1] ===
    (after ? '1, 2, 3, 4' : '1, 2, 3') &&
  rows[0].def.includes("'receipt'") === after;

export async function receiptTextsMigration(
  client,
  { mode, appRoot, branchId, schema = 'public' },
) {
  if (!['inspect', 'apply'].includes(mode)) throw refused('Invalid mode');
  const ns = identifier(schema);
  // The reviewed ledger file of the candidate: its first 38 rows end with the reviewed 037 and 038.
  const reviewedLedger = JSON.parse(
    await readFile(join(appRoot, 'infra/windows/native-edge-backup-ledger.json'), 'utf8'),
  );
  const pinned = Array.isArray(reviewedLedger) ? reviewedLedger.slice(0, PREVIOUS_LENGTH + 1) : [];
  const file = await readFile(join(appRoot, 'db/edge/migrations', RECEIPT_TEXTS_MIGRATION));
  if (
    digest(file) !== RECEIPT_TEXTS_SHA256 ||
    pinned.length !== PREVIOUS_LENGTH + 1 ||
    pinned[PREVIOUS_LENGTH - 1].checksum !== EVENT_JOURNAL_SHA256 ||
    pinned[PREVIOUS_LENGTH].version !== RECEIPT_TEXTS_MIGRATION ||
    pinned[PREVIOUS_LENGTH].checksum !== RECEIPT_TEXTS_SHA256
  )
    throw refused('Expected the reviewed migration038 and its ledger');
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query('SET LOCAL search_path TO ' + ns);
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('pickchick-receipt-texts-038',0))",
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
      throw refused('Expected unchanged schema037 and only reviewed migration038');
    if (!reviewedCheck(await snapshotChecks(client, schema), installed))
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
    // Rows of every existing table by content (038 adds no table and no column).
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
    const before = { rows: await rows(), privileges: await privilegeRows(client, schema) };
    const receipts = Number(
      (
        await client.query(
          'SELECT count(*)::text AS n FROM register_settings_snapshots WHERE schema_version=4',
        )
      ).rows[0].n,
    );
    if (!installed && receipts !== 0) throw refused('No schema 4 snapshot may exist before 038');
    let applied = false;
    if (!installed) {
      await client.query(file.toString('utf8'));
      await client.query('INSERT INTO schema_migrations(scope,version,checksum) VALUES($1,$2,$3)', [
        'edge',
        RECEIPT_TEXTS_MIGRATION,
        RECEIPT_TEXTS_SHA256,
      ]);
      if (!reviewedCheck(await snapshotChecks(client, schema), true))
        throw refused('Register settings snapshot check differs after 038');
      applied = mode === 'apply';
    }
    const after = { rows: await rows(), privileges: await privilegeRows(client, schema) };
    if (after.rows !== before.rows) throw refused('Data changed during migration');
    if (JSON.stringify(after.privileges) !== JSON.stringify(before.privileges))
      throw refused('Privileges changed during the receipt texts step');
    await client.query(applied ? 'COMMIT' : 'ROLLBACK');
    return {
      mode,
      migration: RECEIPT_TEXTS_MIGRATION,
      migrations: installed || applied ? PREVIOUS_LENGTH + 1 : PREVIOUS_LENGTH,
      applied,
      alreadyInstalled: installed,
      receiptSnapshots: receipts,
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
    throw refused('Invalid receipt texts migration invocation');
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
    console.log(JSON.stringify(await receiptTextsMigration(client, { mode, appRoot, branchId })));
  } finally {
    await client.end();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    const reason = operatorMessage(error);
    console.error(
      `Receipt texts migration stopped${reason ? ': ' + reason : ''}; inspect protected state.`,
    );
    process.exitCode = 1;
  });
