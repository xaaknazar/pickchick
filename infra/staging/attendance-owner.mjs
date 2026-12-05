/**
 * «Явки с кассы» (owner 05.12.2026; docs/operations/backoffice-staff.md, slice 2): the guarded
 * owner steps of cloud 098.
 *
 *   node infra/staging/attendance-owner.mjs inspect-098
 *   node infra/staging/attendance-owner.mjs deploy-098
 *   node infra/staging/attendance-owner.mjs grants <on|off>
 *
 * Run inside the candidate API image as the cloud owner (CLOUD_DATABASE_URL of pickchick_owner on
 * pickchick_cloud), in ONE transaction each.
 * - deploy-098: every applied migration must match its file byte for byte, 097 must be applied
 *   (and with it 052 and 073, which 098 changes) and nothing but 098 and the tolerated 078/083 may
 *   be pending up to 098 (later files are not looked at); then 098 with its ledger row and the
 *   grants `on` (attendance-grants.mjs). No flag: the receiver takes attendance marks as soon as
 *   098 is applied and granted, and no edge sends them before edge 036. The stored rows of the
 *   changed tables stay as they are (counted before and after). inspect-098 does the same inside a
 *   transaction that is rolled back.
 * - grants on|off: the rights of the API role pickchick_app on the 098 ledger. `off` makes the
 *   receiver end each batch before an attendance event (the edge keeps it and sends it later).
 * Output is names, counts and whether the API role has the workforce rights the receiver needs,
 * never the connection string.
 */
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TOLERATED_PENDING } from './nomenclature-owner.mjs';
import { ATTENDANCE_RELATIONS, attendanceGrants } from './attendance-grants.mjs';

export const MIGRATION_098 = '098_cloud_pos_attendance.sql';
const STAFF_ROSTER_097 = '097_cloud_pos_staff_roster.sql';
const ROLE = 'pickchick_app';
/** The relations 098 changes; their row counts are reported before and after. */
export const ATTENDANCE_098_CHANGED = Object.freeze([
  'cloud_pos_sale_inbox',
  'bo_workforce_events',
]);
export class AttendanceGuardError extends Error {}
const guard = (value, message) => {
  if (!value) throw new AttendanceGuardError(message);
};

async function counts(client) {
  const result = {};
  for (const relation of ATTENDANCE_098_CHANGED)
    result[relation] = Number(
      (await client.query(`SELECT count(*)::bigint n FROM ${relation}`)).rows[0]?.n ?? 0,
    );
  return result;
}

/**
 * 098 on the owner's open transaction with an exact ledger: every applied file byte for byte, 097
 * applied, pending up to 098 only 098 and the tolerated ones (module comment).
 */
export async function migrateAttendance(client, directory) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(
    rows.some((r) => r.version === STAFF_ROSTER_097),
    '097 is not applied',
  );
  guard(!rows.some((r) => r.version === MIGRATION_098), 'Already deployed');
  const pending = files.filter((f) => f <= MIGRATION_098 && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === MIGRATION_098 &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const sql = await source(MIGRATION_098);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION_098,
    sha(sql),
    'cloud',
  ]);
  return [MIGRATION_098];
}

/** Whether `role` has what the receiver needs besides the 098 ledger (module comment). */
async function workforceRights(client, role) {
  return (
    (
      await client.query(
        `SELECT has_table_privilege($1,'bo_workforce_events','SELECT')
           AND has_table_privilege($1,'bo_workforce_events','INSERT')
           AND has_table_privilege($1,'bo_records','SELECT') AS ok
         FROM pg_roles WHERE rolname=$1`,
        [role],
      )
    ).rows[0]?.ok === true
  );
}

/** deploy-098: 098 on an exact ledger, then the grants `on` (module comment). */
export async function deployAttendance(client, directory, { inspect = false, role = ROLE } = {}) {
  const before = await counts(client);
  const applied = await migrateAttendance(client, directory);
  const after = await counts(client);
  guard(
    ATTENDANCE_098_CHANGED.every((relation) => before[relation] === after[relation]),
    'Rows changed',
  );
  await client.query(attendanceGrants(role, true));
  return {
    inspect,
    applied,
    rows: after,
    grants: 'on',
    relations: ATTENDANCE_RELATIONS,
    workforce_rights: await workforceRights(client, role),
  };
}

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (['inspect-098', 'deploy-098'].includes(command)) {
    guard(rest.length === 0, `${command} takes no arguments`);
    return { command };
  }
  if (command === 'grants') {
    guard(rest.length === 1 && ['on', 'off'].includes(rest[0]), 'grants takes on or off');
    return { command, enabled: rest[0] === 'on' };
  }
  throw new AttendanceGuardError('Unknown command');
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
    const inspect = args.command === 'inspect-098';
    if (args.command === 'grants') {
      guard(
        (await c.query("SELECT to_regclass('cloud_pos_attendance') t")).rows[0].t !== null,
        '098 is not applied',
      );
      await c.query(attendanceGrants(ROLE, args.enabled));
      result = {
        grants: args.enabled ? 'on' : 'off',
        relations: ATTENDANCE_RELATIONS,
        workforce_rights: await workforceRights(c, ROLE),
      };
    } else {
      const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
      result = await deployAttendance(c, directory, { inspect });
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
      e instanceof AttendanceGuardError
        ? `Attendance owner guard: ${e.message}`
        : 'Attendance owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
