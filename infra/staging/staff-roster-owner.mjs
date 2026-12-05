/**
 * «Сотрудники и ПИН из кабинета» (owner 05.12.2026; docs/operations/backoffice-staff.md): the
 * guarded owner steps of cloud 097.
 *
 *   node infra/staging/staff-roster-owner.mjs inspect-097
 *   node infra/staging/staff-roster-owner.mjs deploy-097
 *   node infra/staging/staff-roster-owner.mjs grants <on|write|off>
 *
 * Run inside the candidate API image as the cloud owner (CLOUD_DATABASE_URL of pickchick_owner on
 * pickchick_cloud), in ONE transaction each.
 * - deploy-097: every applied migration must match its file byte for byte, 096 must be applied
 *   (and with it 092, whose transport 097 mirrors) and nothing but 097 and the tolerated 078/083
 *   may be pending up to 097 (later files are not looked at); then 097 with its ledger row and the
 *   grants `off` (the new relations closed to the API role). inspect-097 does the same inside a
 *   transaction that is rolled back.
 * - grants on|write|off: the rights of the API role pickchick_app on the 097 relations
 *   (staff-roster-grants.mjs): `on` SELECT (the cabinet reads the roster state), `write` also
 *   what the PIN commands, the automatic versions and the edge transport need, `off` none.
 *   BACKOFFICE_STAFF_ROSTER_ENABLED=true needs `write` (the API refuses to start without it).
 * Output is names and counts, never the connection string.
 */
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TOLERATED_PENDING } from './nomenclature-owner.mjs';
import { STAFF_ROSTER_RELATIONS, staffRosterGrants } from './staff-roster-grants.mjs';

export const MIGRATION_097 = '097_cloud_pos_staff_roster.sql';
const WOLT_096 = '096_cloud_wolt_channel.sql';
const ROLE = 'pickchick_app';
export class StaffRosterGuardError extends Error {}
const guard = (value, message) => {
  if (!value) throw new StaffRosterGuardError(message);
};

/**
 * 097 on the owner's open transaction with an exact ledger: every applied file byte for byte, 096
 * applied, pending up to 097 only 097 and the tolerated ones (module comment).
 */
export async function migrateStaffRoster(client, directory) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(
    rows.some((r) => r.version === WOLT_096),
    '096 is not applied',
  );
  guard(!rows.some((r) => r.version === MIGRATION_097), 'Already deployed');
  const pending = files.filter((f) => f <= MIGRATION_097 && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === MIGRATION_097 &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const sql = await source(MIGRATION_097);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION_097,
    sha(sql),
    'cloud',
  ]);
  return [MIGRATION_097];
}

/** deploy-097: 097 on an exact ledger, then the grants `off` (module comment). */
export async function deployStaffRoster(client, directory, { inspect = false } = {}) {
  const applied = await migrateStaffRoster(client, directory);
  await client.query(staffRosterGrants(ROLE, { enabled: false }));
  return { inspect, applied, relations: STAFF_ROSTER_RELATIONS };
}

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (['inspect-097', 'deploy-097'].includes(command)) {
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
  throw new StaffRosterGuardError('Unknown command');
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
    const inspect = args.command === 'inspect-097';
    if (args.command === 'grants') {
      guard(
        (await c.query("SELECT to_regclass('bo_pos_staff_rosters') t")).rows[0].t !== null,
        '097 is not applied',
      );
      await c.query(staffRosterGrants(ROLE, { enabled: args.enabled, write: args.write }));
      result = {
        grants: args.write ? 'write' : args.enabled ? 'on' : 'off',
        relations: STAFF_ROSTER_RELATIONS,
      };
    } else {
      const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
      result = await deployStaffRoster(c, directory, { inspect });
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
      e instanceof StaffRosterGuardError
        ? `Staff roster owner guard: ${e.message}`
        : 'Staff roster owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
