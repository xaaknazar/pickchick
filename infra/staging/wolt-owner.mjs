/**
 * «Wolt на кассе» (owner 05.12.2026; docs/operations/backoffice-wolt.md): the guarded owner step
 * of cloud 096.
 *
 *   node infra/staging/wolt-owner.mjs inspect-096
 *   node infra/staging/wolt-owner.mjs deploy-096
 *
 * Run inside the candidate API image as the cloud owner (CLOUD_DATABASE_URL of pickchick_owner on
 * pickchick_cloud), in ONE transaction. Every applied migration must match its file byte for
 * byte, 095 must be applied (and with it 073, 092 and 094, whose CHECKs 096 widens) and nothing but
 * 096 and the tolerated 078/083 may be pending up to 096 (later files are not looked at); then 096
 * with its ledger row. 096 only widens CHECKs: no row is written and no grant changes (the API
 * role keeps the 073/092 rights it has). inspect-096 does the same and rolls back.
 * Output: the applied file and the stored row counts the widened CHECKs cover (they stay the
 * same), never the connection string.
 */
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TOLERATED_PENDING } from './nomenclature-owner.mjs';

export const MIGRATION_096 = '096_cloud_wolt_channel.sql';
const CASH_SHIFTS_095 = '095_cloud_backoffice_cash_shift_acceptances.sql';
/** The relations whose CHECKs 096 widens; their row counts are reported before and after. */
export const WOLT_096_RELATIONS = Object.freeze([
  'cloud_pos_sales',
  'cloud_pos_tenders',
  'cloud_pos_refund_tenders',
  'bo_register_settings',
]);
export class WoltGuardError extends Error {}
const guard = (value, message) => {
  if (!value) throw new WoltGuardError(message);
};

async function counts(client) {
  const result = {};
  for (const relation of WOLT_096_RELATIONS)
    result[relation] = Number(
      (await client.query(`SELECT count(*)::bigint n FROM ${relation}`)).rows[0]?.n ?? 0,
    );
  return result;
}

/** 096 on the owner's open transaction with an exact ledger (module comment). */
export async function migrateWolt(client, directory) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(
    rows.some((r) => r.version === CASH_SHIFTS_095),
    '095 is not applied',
  );
  guard(!rows.some((r) => r.version === MIGRATION_096), 'Already deployed');
  const pending = files.filter((f) => f <= MIGRATION_096 && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === MIGRATION_096 &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const sql = await source(MIGRATION_096);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION_096,
    sha(sql),
    'cloud',
  ]);
  return [MIGRATION_096];
}

/** deploy-096: 096 on an exact ledger; the covered rows are counted before and after. */
export async function deployWolt(client, directory, { inspect = false } = {}) {
  const before = await counts(client);
  const applied = await migrateWolt(client, directory);
  const after = await counts(client);
  guard(
    WOLT_096_RELATIONS.every((relation) => before[relation] === after[relation]),
    'Rows changed',
  );
  return { inspect, applied, rows: after };
}

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  guard(command === 'inspect-096' || command === 'deploy-096', 'Unknown command');
  guard(rest.length === 0, `${command} takes no arguments`);
  return { command };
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
    const inspect = args.command === 'inspect-096';
    const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
    const result = await deployWolt(c, directory, { inspect });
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
      e instanceof WoltGuardError
        ? `Wolt owner guard: ${e.message}`
        : 'Wolt owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
