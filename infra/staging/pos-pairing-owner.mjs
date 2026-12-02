#!/usr/bin/env node
/**
 * Cloud schema085 owner step («Добавить кассу», owner 02.12.2026). One transaction as the database
 * owner (CLOUD_DATABASE_URL of pickchick_owner), BEFORE the API of this release starts:
 *
 *   node infra/staging/pos-pairing-owner.mjs inspect-085   # same checks and work, then ROLLBACK
 *   node infra/staging/pos-pairing-owner.mjs deploy-085    # COMMIT
 *   node infra/staging/pos-pairing-owner.mjs grants on|off # only the 085 relation's rights
 *
 * deploy-085: every applied migration must match its file byte for byte; nothing but 085 may be
 * pending except 078 (app splash, out of order since 02.12, left pending by design). 085 is applied
 * and recorded with its checksum, then the API role gets the 085 rights exactly when the
 * device-access ACL is on for it (the device mailbox writes the new table on every exchange, so
 * the new API with the ACL on and no 085 rights would fail every exchange).
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  MIGRATION,
  POS_PAIRING_RELATION,
  posPairingGrants,
  posPairingPrivileges,
} from './pos-pairing-grants.mjs';

export class PosPairingGuardError extends Error {}
const guard = (condition, message) => {
  if (!condition) throw new PosPairingGuardError(message);
};
const sha = (text) => createHash('sha256').update(text).digest('hex');

/** Pending migrations of other workstreams that deploy-085 leaves as they are. */
export const TOLERATED_PENDING = Object.freeze(['078_cloud_app_splash.sql']);
export const API_ROLE = 'pickchick_app';

/** Rights the role holds now on the 085 relation, as `relation|column|privilege`, sorted. */
export async function posPairingHeld(client, role) {
  const held = [];
  for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'])
    if (
      (
        await client.query('SELECT has_table_privilege($1,$2,$3) v', [
          role,
          POS_PAIRING_RELATION,
          p,
        ])
      ).rows[0].v
    )
      held.push(`${POS_PAIRING_RELATION}||${p}`);
  if (!held.includes(`${POS_PAIRING_RELATION}||UPDATE`))
    for (const c of ['edge_device_id', 'branch_id', 'capabilities', 'changed_at'])
      if (
        (
          await client.query('SELECT has_column_privilege($1,$2,$3,$4) v', [
            role,
            POS_PAIRING_RELATION,
            c,
            'UPDATE',
          ])
        ).rows[0].v
      )
        held.push(`${POS_PAIRING_RELATION}|${c}|UPDATE`);
  return held.sort();
}

/** Is the device-access ACL on for `role` (device-registry-grants.mjs enabled)? */
export async function deviceAccessOn(client, role) {
  const r = await client.query(
    `SELECT has_table_privilege($1,'device_terminal_registry','INSERT') registry,
            has_table_privilege($1,'cloud_device_commands','INSERT') commands`,
    [role],
  );
  return r.rows[0].registry === true && r.rows[0].commands === true;
}

/** Ledger-exact apply of 085 on the owner's open transaction. Returns the applied file names. */
export async function migratePosPairing(client, directory) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(!rows.some((r) => r.version === MIGRATION), 'Already deployed');
  // Later migrations (086 of the menu, 02.12) are their own tools' business, not 085's.
  const pending = files.filter((f) => f <= MIGRATION && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === MIGRATION &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const sql = await source(MIGRATION);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION,
    sha(sql),
    'cloud',
  ]);
  return [MIGRATION];
}

/** deploy-085 / inspect-085 (module comment). The caller commits or rolls back. */
export async function deployPosPairing(client, { directory, role = API_ROLE, inspect = false }) {
  const applied = await migratePosPairing(client, directory);
  const schema = (await client.query('SELECT current_schema() s')).rows[0].s;
  const enabled = await deviceAccessOn(client, role);
  await client.query(posPairingGrants(role, enabled, schema));
  const held = await posPairingHeld(client, role);
  guard(
    JSON.stringify(held) === JSON.stringify(posPairingPrivileges(enabled)),
    'Unexpected 085 rights after the grants',
  );
  return { inspect, applied, device_access: enabled ? 'on' : 'off', grants: held };
}

/** grants on|off: only the 085 relation; on is refused while the device-access ACL is off. */
export async function switchPosPairingGrants(client, { enabled, role = API_ROLE }) {
  const schema = (await client.query('SELECT current_schema() s')).rows[0].s;
  guard(
    (await client.query('SELECT to_regclass($1) r', [POS_PAIRING_RELATION])).rows[0].r !== null,
    'Migration 085 is not applied',
  );
  guard(!enabled || (await deviceAccessOn(client, role)), 'Device access is off for the API role');
  await client.query(posPairingGrants(role, enabled, schema));
  const held = await posPairingHeld(client, role);
  guard(
    JSON.stringify(held) === JSON.stringify(posPairingPrivileges(enabled)),
    'Unexpected 085 rights after the grants',
  );
  return { grants: held };
}

function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (command === 'inspect-085' || command === 'deploy-085') {
    guard(rest.length === 0, `${command} takes no arguments`);
    return { command };
  }
  if (command === 'grants') {
    guard(rest.length === 1 && ['on', 'off'].includes(rest[0]), 'grants takes on or off');
    return { command, enabled: rest[0] === 'on' };
  }
  throw new PosPairingGuardError('Unknown command');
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
    const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
    const result =
      args.command === 'grants'
        ? await switchPosPairingGrants(c, { enabled: args.enabled })
        : await deployPosPairing(c, { directory, inspect: args.command === 'inspect-085' });
    await c.query(args.command === 'inspect-085' ? 'ROLLBACK' : 'COMMIT');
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
      e instanceof PosPairingGuardError
        ? `POS pairing owner guard: ${e.message}`
        : 'POS pairing owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
