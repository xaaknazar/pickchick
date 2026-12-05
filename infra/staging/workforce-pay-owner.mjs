/**
 * «Персонал», slice 3 (owner 05.12.2026; docs/operations/backoffice-staff.md «Срез 3»): the guarded
 * owner step of cloud 099 (pay schemes of positions, payments and staff meal matches).
 *
 *   node infra/staging/workforce-pay-owner.mjs inspect-099
 *   node infra/staging/workforce-pay-owner.mjs deploy-099
 *
 * Run inside the candidate API image as the cloud owner (CLOUD_DATABASE_URL of pickchick_owner on
 * pickchick_cloud), in ONE transaction each.
 * - deploy-099: every applied migration must match its file byte for byte, 098 must be applied
 *   (and with it 052 and 057, whose kind CHECK 099 replaces) and nothing but 099 and the tolerated
 *   078/083 may be pending up to 099 (later files are not looked at); then 099 with its ledger row.
 *   The stored workforce records stay as they are (counted before and after). No flag and no grant:
 *   the API role already writes workforce records (workforce-grants.mjs), and the time sheet shows
 *   the new blocks as soon as 099 is applied. inspect-099 does the same inside a transaction that is
 *   rolled back.
 * Not here: a grant on cloud_pos_sales and cloud_pos_refunds. The API role reads them when the
 * posSales receiver or the sales report is on (pos-sales-grants.mjs, owner of 073); the answer says
 * whether it does (`meal_rights`). Without it the time sheet shows no staff meals, nothing fails.
 * Output is names, counts and those rights, never the connection string.
 */
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TOLERATED_PENDING } from './nomenclature-owner.mjs';

export const MIGRATION_099 = '099_cloud_workforce_pay.sql';
const ATTENDANCE_098 = '098_cloud_pos_attendance.sql';
const ROLE = 'pickchick_app';
/** The relation 099 changes; its rows are counted before and after. */
export const WORKFORCE_PAY_099_CHANGED = Object.freeze(['bo_workforce_records']);
export class WorkforcePayGuardError extends Error {}
const guard = (value, message) => {
  if (!value) throw new WorkforcePayGuardError(message);
};

async function counts(client) {
  const result = {};
  for (const relation of WORKFORCE_PAY_099_CHANGED)
    result[relation] = Number(
      (await client.query(`SELECT count(*)::bigint n FROM ${relation}`)).rows[0]?.n ?? 0,
    );
  return result;
}

/**
 * 099 on the owner's open transaction with an exact ledger: every applied file byte for byte, 098
 * applied, pending up to 099 only 099 and the tolerated ones (module comment).
 */
export async function migrateWorkforcePay(client, directory) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(
    rows.some((r) => r.version === ATTENDANCE_098),
    '098 is not applied',
  );
  guard(!rows.some((r) => r.version === MIGRATION_099), 'Already deployed');
  const pending = files.filter((f) => f <= MIGRATION_099 && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === MIGRATION_099 &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const sql = await source(MIGRATION_099);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION_099,
    sha(sql),
    'cloud',
  ]);
  return [MIGRATION_099];
}

/** What `role` has: the workforce rights and the read of the staff meal sales (module comment). */
export async function workforcePayRights(client, role) {
  const row = (
    await client.query(
      `SELECT has_table_privilege($1,'bo_workforce_records','SELECT')
           AND has_table_privilege($1,'bo_workforce_records','INSERT')
           AND has_column_privilege($1,'bo_workforce_records','payload','UPDATE') AS workforce,
         CASE WHEN to_regclass('cloud_pos_sales') IS NULL OR to_regclass('cloud_pos_refunds') IS NULL
           THEN false ELSE has_table_privilege($1,'cloud_pos_sales','SELECT')
             AND has_table_privilege($1,'cloud_pos_refunds','SELECT') END AS meals
       FROM pg_roles WHERE rolname=$1`,
      [role],
    )
  ).rows[0];
  return { workforce_rights: row?.workforce === true, meal_rights: row?.meals === true };
}

/** deploy-099: 099 on an exact ledger, rows unchanged (module comment). */
export async function deployWorkforcePay(client, directory, { inspect = false, role = ROLE } = {}) {
  const before = await counts(client);
  const applied = await migrateWorkforcePay(client, directory);
  const after = await counts(client);
  guard(
    WORKFORCE_PAY_099_CHANGED.every((relation) => before[relation] === after[relation]),
    'Rows changed',
  );
  return { inspect, applied, rows: after, ...(await workforcePayRights(client, role)) };
}

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (['inspect-099', 'deploy-099'].includes(command)) {
    guard(rest.length === 0, `${command} takes no arguments`);
    return { command };
  }
  throw new WorkforcePayGuardError('Unknown command');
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
    const inspect = args.command === 'inspect-099';
    const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
    const result = await deployWorkforcePay(c, directory, { inspect });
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
      e instanceof WorkforcePayGuardError
        ? `Workforce pay owner guard: ${e.message}`
        : 'Workforce pay owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
