/**
 * «Справочники кассы» (owner 04.12.2026; docs/operations/backoffice-register-settings.md): the
 * guarded owner steps of cloud 092.
 *
 *   node infra/staging/register-settings-owner.mjs inspect-092
 *   node infra/staging/register-settings-owner.mjs deploy-092
 *   node infra/staging/register-settings-owner.mjs inspect-094
 *   node infra/staging/register-settings-owner.mjs deploy-094
 *   node infra/staging/register-settings-owner.mjs grants <on|write|off>
 *
 * Run inside the candidate API image as the cloud owner (CLOUD_DATABASE_URL of pickchick_owner on
 * pickchick_cloud), in ONE transaction each.
 * - deploy-092: every applied migration must match its file byte for byte, 073 must be applied
 *   (092 widens cloud_pos_refunds.reason_code) and nothing but 092 and the tolerated 078/083 may be
 *   pending up to 092 (later files are not looked at); then 092 with its ledger row and the grants
 *   `off` (the new relations closed to the API role). inspect-092 does the same and rolls back.
 * - deploy-094 («Скидки на кассе», docs/operations/backoffice-pos-discounts.md): every applied
 *   migration byte for byte, 093 applied (the urgent menu publication fix ships first, so 092 is
 *   applied too), and nothing but 094 and the tolerated 078/083 pending up
 *   to 094; then 094 with its ledger row, and cloud_pos_sale_discounts closed to the API role (the
 *   092 rights stay as they are). Afterwards `grants on|write` again opens the new relation with
 *   the same switch. inspect-094 does the same and rolls back.
 * - grants on|write|off: the rights of the API role pickchick_app on the 092 relations
 *   (register-settings-grants.mjs): `on` SELECT (the cabinet reads, the nightly act reads the
 *   applied version), `write` also what the publish command and the edge transport need, `off`
 *   none. BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED=true needs `write` (the API refuses to
 *   start without it).
 * Output is names and counts, never the connection string.
 */
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TOLERATED_PENDING } from './nomenclature-owner.mjs';
import {
  POS_DISCOUNTS_RELATIONS,
  REGISTER_SETTINGS_RELATIONS,
  registerSettingsGrants,
} from './register-settings-grants.mjs';

export const MIGRATION_092 = '092_cloud_backoffice_register_settings.sql';
export const MIGRATION_094 = '094_cloud_backoffice_pos_discounts.sql';
const ROLE = 'pickchick_app';
export class RegisterSettingsGuardError extends Error {}
const guard = (value, message) => {
  if (!value) throw new RegisterSettingsGuardError(message);
};

/**
 * Ledger-exact migrate() of one migration on the owner's open transaction: every applied file
 * byte for byte, the migration numbered `requires` applied, pending up to `migration` only it and
 * the tolerated ones.
 */
async function migrateExact(client, directory, migration, requires) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(
    rows.some((r) => r.version.startsWith(`${requires}_`)),
    `${requires} is not applied`,
  );
  guard(!rows.some((r) => r.version === migration), 'Already deployed');
  const pending = files.filter((f) => f <= migration && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === migration &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const sql = await source(migration);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    migration,
    sha(sql),
    'cloud',
  ]);
  return [migration];
}

/** 092 on an exact ledger: 073 applied, pending up to 092 only 092 and the tolerated ones. */
export const migrateRegisterSettings = (client, directory) =>
  migrateExact(client, directory, MIGRATION_092, '073');
/**
 * 094 on an exact ledger: 093 applied (the menu publication fix ships before it, and 092 before
 * that), pending up to 094 only 094 and the tolerated ones.
 */
export const migratePosDiscounts = (client, directory) =>
  migrateExact(client, directory, MIGRATION_094, '093');

/** deploy-092: 092 on an exact ledger, then the grants `off` (module comment). */
export async function deployRegisterSettings(client, directory, { inspect = false } = {}) {
  const applied = await migrateRegisterSettings(client, directory);
  await client.query(registerSettingsGrants(ROLE, { enabled: false }));
  return { inspect, applied, relations: REGISTER_SETTINGS_RELATIONS };
}

/**
 * deploy-094: 094 on an exact ledger, then its relation closed to the API role (module comment);
 * the 092 rights are not touched.
 */
export async function deployPosDiscounts(client, directory, { inspect = false } = {}) {
  const applied = await migratePosDiscounts(client, directory);
  await client.query(
    registerSettingsGrants(ROLE, { enabled: false }, 'public', POS_DISCOUNTS_RELATIONS),
  );
  return { inspect, applied, relations: POS_DISCOUNTS_RELATIONS };
}

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (['inspect-092', 'deploy-092', 'inspect-094', 'deploy-094'].includes(command)) {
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
  throw new RegisterSettingsGuardError('Unknown command');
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
    const inspect = args.command.startsWith('inspect-');
    if (args.command === 'grants') {
      guard(
        (await c.query("SELECT to_regclass('bo_register_settings') t")).rows[0].t !== null,
        '092 is not applied',
      );
      await c.query(registerSettingsGrants(ROLE, { enabled: args.enabled, write: args.write }));
      result = {
        grants: args.write ? 'write' : args.enabled ? 'on' : 'off',
        relations: [...REGISTER_SETTINGS_RELATIONS, ...POS_DISCOUNTS_RELATIONS],
      };
    } else {
      const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
      result = args.command.endsWith('094')
        ? await deployPosDiscounts(c, directory, { inspect })
        : await deployRegisterSettings(c, directory, { inspect });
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
      e instanceof RegisterSettingsGuardError
        ? `Register settings owner guard: ${e.message}`
        : 'Register settings owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
