/**
 * «Настройки точки» («Администрирование», slice 3, owner 05.12.2026; docs/operations/
 * backoffice-admin.md «Срез 3»): the guarded owner steps of cloud 102.
 *
 *   node infra/staging/branch-settings-owner.mjs inspect-102
 *   node infra/staging/branch-settings-owner.mjs deploy-102
 *   node infra/staging/branch-settings-owner.mjs grants <on|off>
 *
 * Make a backup of the cloud database first. Run inside the candidate API image as the cloud owner
 * (CLOUD_DATABASE_URL of pickchick_owner on pickchick_cloud), in ONE transaction each.
 * - deploy-102: every applied migration must match its file byte for byte, 101 must be applied
 *   (and with it 096, whose register settings CHECKs 102 widens, and the ready roles of 100 at
 *   revision 2) and nothing but 102 and the tolerated 078/083 may be pending up to 102 (later
 *   files are not looked at); then 102 with its ledger row and the grants `on`
 *   (branch-settings-grants.mjs). No flag: the cabinet shows «Настройки точки» to «Владелец» as
 *   soon as 102 is applied and granted (with BACKOFFICE_USERS_ENABLED, the only way to hold the
 *   ready role), and no version carries a receipt block before the owner saves texts. The stored
 *   rows of the changed tables stay as they are (counted before and after; the ready role
 *   «Владелец» gains admin.settings). inspect-102 does the same inside a transaction that is
 *   rolled back.
 * - grants on|off: the rights of the API role pickchick_app on the 102 ledger. `off` hides the
 *   screen; the reports cut the day at midnight again and new register settings versions are
 *   schema 3.
 * Output is names and counts, never the connection string.
 */
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TOLERATED_PENDING } from './nomenclature-owner.mjs';
import { BRANCH_SETTINGS_RELATIONS, branchSettingsGrants } from './branch-settings-grants.mjs';

export const MIGRATION_102 = '102_cloud_branch_settings.sql';
const EVENT_JOURNAL_101 = '101_cloud_event_journal.sql';
const ROLE = 'pickchick_app';
/** The relations 102 changes; their row counts are reported before and after. */
export const BRANCH_SETTINGS_102_CHANGED = Object.freeze(['bo_register_settings', 'bo_roles']);
export class BranchSettingsGuardError extends Error {}
const guard = (value, message) => {
  if (!value) throw new BranchSettingsGuardError(message);
};

async function counts(client) {
  const result = {};
  for (const relation of BRANCH_SETTINGS_102_CHANGED)
    result[relation] = Number(
      (await client.query(`SELECT count(*)::bigint n FROM ${relation}`)).rows[0]?.n ?? 0,
    );
  return result;
}

/**
 * 102 on the owner's open transaction with an exact ledger: every applied file byte for byte, 101
 * applied, pending up to 102 only 102 and the tolerated ones (module comment).
 */
export async function migrateBranchSettings(client, directory) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(
    rows.some((r) => r.version === EVENT_JOURNAL_101),
    '101 is not applied',
  );
  guard(!rows.some((r) => r.version === MIGRATION_102), 'Already deployed');
  const pending = files.filter((f) => f <= MIGRATION_102 && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === MIGRATION_102 &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const sql = await source(MIGRATION_102);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION_102,
    sha(sql),
    'cloud',
  ]);
  return [MIGRATION_102];
}

/** deploy-102: 102 on an exact ledger, then the grants `on` (module comment). */
export async function deployBranchSettings(
  client,
  directory,
  { inspect = false, role = ROLE } = {},
) {
  const before = await counts(client);
  const applied = await migrateBranchSettings(client, directory);
  const after = await counts(client);
  guard(
    BRANCH_SETTINGS_102_CHANGED.every((relation) => before[relation] === after[relation]),
    'Rows changed',
  );
  await client.query(branchSettingsGrants(role, true));
  return { inspect, applied, rows: after, grants: 'on', relations: BRANCH_SETTINGS_RELATIONS };
}

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (['inspect-102', 'deploy-102'].includes(command)) {
    guard(rest.length === 0, `${command} takes no arguments`);
    return { command };
  }
  if (command === 'grants') {
    guard(rest.length === 1 && ['on', 'off'].includes(rest[0]), 'grants takes on or off');
    return { command, enabled: rest[0] === 'on' };
  }
  throw new BranchSettingsGuardError('Unknown command');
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
    const inspect = args.command === 'inspect-102';
    if (args.command === 'grants') {
      guard(
        (await c.query("SELECT to_regclass('bo_branch_settings') t")).rows[0].t !== null,
        '102 is not applied',
      );
      await c.query(branchSettingsGrants(ROLE, args.enabled));
      result = { grants: args.enabled ? 'on' : 'off', relations: BRANCH_SETTINGS_RELATIONS };
    } else {
      const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
      result = await deployBranchSettings(c, directory, { inspect });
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
      e instanceof BranchSettingsGuardError
        ? `Branch settings owner guard: ${e.message}`
        : 'Branch settings owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
