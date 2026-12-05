import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MENU_SYNC_ROLE, assertMenuSyncPrivileges } from './menu-sync-worker-grants.mjs';
import {
  CASH_SHIFT_WITHDRAWAL_COLUMN,
  CASH_SHIFT_WITHDRAWAL_MIGRATION,
  CASH_SHIFT_WITHDRAWAL_TABLE,
  cashShiftWithdrawalEntry,
  cashShiftWithdrawalRuntimeGrantSql,
} from './cash-shift-withdrawal-grants.mjs';

/**
 * Edge schema032 -> 033 («Итоговое изъятие» at cash shift close, owner 04.12.2026;
 * docs/operations/backoffice-cash-shifts.md step 3). Run by the edge owner with every edge service
 * stopped and a fresh verified schema032 backup (the backup tool of this release already knows
 * schema033). `inspect` changes nothing. `apply` runs in one transaction: exactly the reviewed 033
 * bytes and its ledger row, then UPDATE on the one new column local_cash_shifts.final_withdrawal_minor
 * for the edge runtime (its column-level UPDATE of the close does not reach a later column). The
 * tool proves that every existing row is unchanged, that the privileges of every relation and
 * column differ by exactly that one entry, that only the runtime reaches the new column (UPDATE)
 * and that the menu-sync worker still holds exactly its reviewed set with the register settings
 * rights of 031. A point already on the reviewed 033 with exactly that right is a verified no-op
 * for both modes; any other ledger is refused.
 *
 * Nothing is switched on: until the cash desk sends a final withdrawal every close and Z report is
 * as before. GET pos/config gains last_closing_balance_minor (the opening cash the POS offers).
 * Rollback: the previous runtime never reads the column and keeps closing shifts as before on 033.
 */
export { CASH_SHIFT_WITHDRAWAL_MIGRATION };
/** SHA-256 of the reviewed 033; any other 033 bytes are refused. */
export const CASH_SHIFT_WITHDRAWAL_SHA256 =
  '23ba0b51980ba9fbada91b2e9cf33c225ae0f322cfc32525c35f98946c7a005c';
/** The reviewed POS discounts 032 this step follows. */
export const POS_DISCOUNTS_SHA256 =
  '5f72d3d1c8dcc3ec8ea218e1164e808097cf4bbe51225c283f2f7b158b9db830';
export const RUNTIME_ROLE = 'pickchick_edge_runtime';
const PREVIOUS_LENGTH = 32;
const CHECK_NAME = 'local_cash_shift_final_withdrawal';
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
`,
      [schema],
    )
  ).rows
    .map((r) => r.p)
    .sort();
}

/** The new column and its CHECK as text: [] before 033, one row on the reviewed 033. */
async function withdrawalObjects(client, schema) {
  return (
    await client.query(
      `SELECT format('%s|%s|%s',a.attname,format_type(a.atttypid,a.atttypmod),
                CASE WHEN a.attnotnull THEN 'not null' ELSE 'null' END) AS column,
              (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
                WHERE c.conrelid=a.attrelid AND c.conname=$3 AND c.contype='c') AS "check"
         FROM pg_attribute a
        WHERE a.attrelid=($1 || '.' || $2)::regclass AND a.attname=$4 AND NOT a.attisdropped`,
      [
        identifier(schema),
        identifier(CASH_SHIFT_WITHDRAWAL_TABLE),
        CHECK_NAME,
        CASH_SHIFT_WITHDRAWAL_COLUMN,
      ],
    )
  ).rows;
}
const reviewedObjects = (rows) =>
  rows.length === 1 &&
  rows[0].column === `${CASH_SHIFT_WITHDRAWAL_COLUMN}|bigint|null` &&
  typeof rows[0].check === 'string' &&
  /final_withdrawal_minor IS NULL/.test(rows[0].check) &&
  /final_withdrawal_minor <= counted_cash_minor/.test(rows[0].check);

export async function cashShiftWithdrawalMigration(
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
  // The reviewed ledger file of the candidate: its first 33 rows end with the reviewed 032 and 033.
  const reviewedLedger = JSON.parse(
    await readFile(join(appRoot, 'infra/windows/native-edge-backup-ledger.json'), 'utf8'),
  );
  const pinned = Array.isArray(reviewedLedger) ? reviewedLedger.slice(0, PREVIOUS_LENGTH + 1) : [];
  const file = await readFile(join(appRoot, 'db/edge/migrations', CASH_SHIFT_WITHDRAWAL_MIGRATION));
  if (
    digest(file) !== CASH_SHIFT_WITHDRAWAL_SHA256 ||
    pinned.length !== PREVIOUS_LENGTH + 1 ||
    pinned[PREVIOUS_LENGTH - 1].checksum !== POS_DISCOUNTS_SHA256 ||
    pinned[PREVIOUS_LENGTH].version !== CASH_SHIFT_WITHDRAWAL_MIGRATION ||
    pinned[PREVIOUS_LENGTH].checksum !== CASH_SHIFT_WITHDRAWAL_SHA256
  )
    throw refused('Expected the reviewed migration033 and its ledger');
  const added = cashShiftWithdrawalEntry(runtimeRole);
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query('SET LOCAL search_path TO ' + ns);
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('pickchick-cash-shift-withdrawal-033',0))",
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
      throw refused('Expected unchanged schema032 and only reviewed migration033');
    const roles = (
      await client.query(
        `SELECT rolname FROM pg_roles WHERE rolname=ANY($1) AND NOT rolsuper AND NOT rolbypassrls
           AND NOT rolcreaterole AND NOT rolcreatedb ORDER BY 1`,
        [[runtimeRole, workerRole]],
      )
    ).rows;
    if (roles.length !== 2) throw refused('Existing restricted runtime and worker roles required');
    const objects = await withdrawalObjects(client, schema);
    if (installed ? !reviewedObjects(objects) : objects.length !== 0)
      throw refused('Cash shift withdrawal column differs from the ledger');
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
    // Rows of every table by content, with the columns read before 033 (it adds one).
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
    const onColumn = (list) =>
      list.filter((p) => {
        const [, relation, column] = p.split('|');
        return relation === CASH_SHIFT_WITHDRAWAL_TABLE && column === CASH_SHIFT_WITHDRAWAL_COLUMN;
      });
    const before = { rows: await rows(), privileges: await privilegeRows(client, schema) };
    let applied = false;
    let expected;
    if (installed) {
      // Already on 033: a verified no-op when the runtime alone holds exactly its right there.
      if (JSON.stringify(onColumn(before.privileges)) !== JSON.stringify([added]))
        throw refused('Cash shift withdrawal rights differ; inspect');
      expected = before.privileges;
    } else {
      await client.query(file.toString('utf8'));
      await client.query('INSERT INTO schema_migrations(scope,version,checksum) VALUES($1,$2,$3)', [
        'edge',
        CASH_SHIFT_WITHDRAWAL_MIGRATION,
        CASH_SHIFT_WITHDRAWAL_SHA256,
      ]);
      if (!reviewedObjects(await withdrawalObjects(client, schema)))
        throw refused('Cash shift withdrawal column differs after 033');
      await client.query(cashShiftWithdrawalRuntimeGrantSql(runtimeRole, schema));
      expected = [...before.privileges, added].sort();
      applied = mode === 'apply';
    }
    const after = { rows: await rows(), privileges: await privilegeRows(client, schema) };
    if (after.rows !== before.rows) throw refused('Data changed during migration');
    if (JSON.stringify(after.privileges) !== JSON.stringify(expected))
      throw refused('Privileges changed beyond the reviewed withdrawal right');
    await assertMenuSyncPrivileges(client, workerRole, schema, {
      databaseDefaultsRevoked,
      stationPlans: true,
      registerSettings: true,
    });
    const shifts = (
      await client.query(
        `SELECT count(*)::integer AS total,
                count(*) FILTER (WHERE to_jsonb(s)->>'final_withdrawal_minor' IS NOT NULL)::integer AS withdrawals
           FROM local_cash_shifts s`,
      )
    ).rows[0];
    await client.query(applied ? 'COMMIT' : 'ROLLBACK');
    return {
      mode,
      migration: CASH_SHIFT_WITHDRAWAL_MIGRATION,
      migrations: installed || applied ? PREVIOUS_LENGTH + 1 : PREVIOUS_LENGTH,
      applied,
      alreadyInstalled: installed,
      runtimeRole,
      workerRole,
      shifts: shifts.total,
      withdrawals: shifts.withdrawals,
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
    throw refused('Invalid cash shift withdrawal migration invocation');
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
      JSON.stringify(await cashShiftWithdrawalMigration(client, { mode, appRoot, branchId })),
    );
  } finally {
    await client.end();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    const reason = operatorMessage(error);
    console.error(
      `Cash shift withdrawal migration stopped${reason ? ': ' + reason : ''}; inspect protected state.`,
    );
    process.exitCode = 1;
  });
