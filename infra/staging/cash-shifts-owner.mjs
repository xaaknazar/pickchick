/**
 * «Кассовые смены и их приём» (owner 04.12.2026; docs/operations/backoffice-cash-shifts.md): the
 * guarded owner steps of cloud 095.
 *
 *   node infra/staging/cash-shifts-owner.mjs inspect-095
 *   node infra/staging/cash-shifts-owner.mjs deploy-095
 *   node infra/staging/cash-shifts-owner.mjs grants <on|write|off>
 *
 * Run inside the candidate API image as the cloud owner (CLOUD_DATABASE_URL of pickchick_owner on
 * pickchick_cloud), in ONE transaction each.
 * - deploy-095: every applied migration must match its file byte for byte, 094 must be applied
 *   (and with it 073, whose Z reports the acceptances point at), and nothing but 095 and the
 *   tolerated 078/083 may be pending up to 095 (later files are not looked at); then 095 with its
 *   ledger row and the grants `off` (the new relation closed to the API role). inspect-095 does
 *   the same inside a transaction that is rolled back.
 * - grants on|write|off: the rights of the API role pickchick_app on the 095 relation
 *   (cash-shifts-grants.mjs): `on` SELECT (the list shows the acceptances), `write` also INSERT
 *   (the command cash_shift_accept), `off` none. The list itself needs only the 073/033 rights the
 *   «Касса» view already has.
 * Output is names and counts, never the connection string.
 */
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TOLERATED_PENDING } from './nomenclature-owner.mjs';
import { CASH_SHIFTS_RELATIONS, cashShiftsGrants } from './cash-shifts-grants.mjs';

export const MIGRATION_095 = '095_cloud_backoffice_cash_shift_acceptances.sql';
const ROLE = 'pickchick_app';
export class CashShiftsGuardError extends Error {}
const guard = (value, message) => {
  if (!value) throw new CashShiftsGuardError(message);
};

/**
 * 095 on the owner's open transaction with an exact ledger: every applied file byte for byte, 094
 * applied, pending up to 095 only 095 and the tolerated ones (module comment).
 */
export async function migrateCashShifts(client, directory) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(
    rows.some((r) => r.version.startsWith('094_')),
    '094 is not applied',
  );
  guard(!rows.some((r) => r.version === MIGRATION_095), 'Already deployed');
  const pending = files.filter((f) => f <= MIGRATION_095 && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === MIGRATION_095 &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const sql = await source(MIGRATION_095);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION_095,
    sha(sql),
    'cloud',
  ]);
  return [MIGRATION_095];
}

/** deploy-095: 095 on an exact ledger, then the grants `off` (module comment). */
export async function deployCashShifts(client, directory, { inspect = false } = {}) {
  const applied = await migrateCashShifts(client, directory);
  await client.query(cashShiftsGrants(ROLE, { enabled: false }));
  return { inspect, applied, relations: CASH_SHIFTS_RELATIONS };
}

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (['inspect-095', 'deploy-095'].includes(command)) {
    guard(rest.length === 0, `${command} takes no arguments`);
    return { command };
  }
  if (command === 'grants') {
    guard(
      rest.length === 1 && ['on', 'write', 'off'].includes(rest[0]),
      'grants takes on, write or off',
    );
    return { command, enabled: rest[0] !== 'off', write: rest[0] === 'write' };
  }
  throw new CashShiftsGuardError('Unknown command');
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
    const inspect = args.command === 'inspect-095';
    if (args.command === 'grants') {
      guard(
        (await c.query("SELECT to_regclass('bo_cash_shift_acceptances') t")).rows[0].t !== null,
        '095 is not applied',
      );
      await c.query(cashShiftsGrants(ROLE, { enabled: args.enabled, write: args.write }));
      result = {
        grants: args.write ? 'write' : args.enabled ? 'on' : 'off',
        relations: CASH_SHIFTS_RELATIONS,
      };
    } else {
      const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
      result = await deployCashShifts(c, directory, { inspect });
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
      e instanceof CashShiftsGuardError
        ? `Cash shifts owner guard: ${e.message}`
        : 'Cash shifts owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
