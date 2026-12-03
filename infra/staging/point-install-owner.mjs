#!/usr/bin/env node
/**
 * Cloud schema087 owner step («Установить основную кассу», owner 03.12.2026). One transaction as
 * the database owner (CLOUD_DATABASE_URL of pickchick_owner):
 *
 *   node infra/staging/point-install-owner.mjs inspect-087   # same checks and work, then ROLLBACK
 *   node infra/staging/point-install-owner.mjs deploy-087    # COMMIT
 *   node infra/staging/point-install-owner.mjs grants on|off # only the rights of point-install-grants.mjs
 *
 * deploy-087: every applied migration must match its file byte for byte; nothing up to 087 may be
 * pending except 078 (app splash, out of order since 02.12, left pending by design); migrations
 * after 087 are their own tools' business. 087 is applied and recorded with its checksum. The API
 * role gets no 087 rights here: `grants on` follows once the API runs with
 * BACKOFFICE_POINT_INSTALL_ENABLED=true (the old API never reads the new tables), and `grants off`
 * is the rollback after the flag is off again.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { MIGRATION, pointInstallGrants, pointInstallPrivileges } from './point-install-grants.mjs';

export class PointInstallGuardError extends Error {}
const guard = (condition, message) => {
  if (!condition) throw new PointInstallGuardError(message);
};
const sha = (text) => createHash('sha256').update(text).digest('hex');

/** Pending migrations of other workstreams that deploy-087 leaves as they are. */
export const TOLERATED_PENDING = Object.freeze(['078_cloud_app_splash.sql']);
export const API_ROLE = 'pickchick_app';
/** Tables only point-install-grants.mjs grants on; with grants off the role holds nothing there. */
const OWN_TABLES = Object.freeze(['point_install_codes', 'point_install_failures']);
const TABLE_RIGHTS = Object.freeze(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']);

/**
 * Does `role` hold every right of the enabled profile, and nothing on the two 087 tables beyond
 * it? Column-level entries are checked per column; a table right other scripts give (INSERT on
 * devices) also answers yes there, which is what the API needs.
 */
export async function pointInstallHeld(client, role) {
  const want = pointInstallPrivileges({ backoffice: true, install: true });
  const missing = [];
  for (const [table, list] of Object.entries(want))
    for (const entry of list) {
      const m = /^([A-Z]+)(?:\(([a-z_,]+)\))?$/.exec(entry);
      const columns = m[2] ? m[2].split(',') : [null];
      for (const column of columns) {
        const r = column
          ? await client.query('SELECT has_column_privilege($1,$2,$3,$4) v', [
              role,
              table,
              column,
              m[1],
            ])
          : await client.query('SELECT has_table_privilege($1,$2,$3) v', [role, table, m[1]]);
        if (!r.rows[0].v) missing.push(`${table}|${column ?? ''}|${m[1]}`);
      }
    }
  const own = [];
  for (const table of OWN_TABLES)
    for (const p of TABLE_RIGHTS) {
      const r = await client.query('SELECT has_table_privilege($1,$2,$3) v', [role, table, p]);
      if (r.rows[0].v) own.push(`${table}|${p}`);
    }
  return { missing, own: own.sort() };
}
const ENABLED_OWN = Object.freeze([
  'point_install_codes|INSERT',
  'point_install_codes|SELECT',
  'point_install_failures|INSERT',
  'point_install_failures|SELECT',
]);

/** Ledger-exact apply of 087 on the owner's open transaction. Returns the applied file names. */
export async function migratePointInstall(client, directory) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(!rows.some((r) => r.version === MIGRATION), 'Already deployed');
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

/** deploy-087 / inspect-087 (module comment). The caller commits or rolls back. */
export async function deployPointInstall(client, { directory, role = API_ROLE, inspect = false }) {
  const applied = await migratePointInstall(client, directory);
  const { own } = await pointInstallHeld(client, role);
  guard(own.length === 0, 'Unexpected 087 rights after the migration');
  return { inspect, applied, grants: 'off' };
}

/** grants on|off: the reset SQL of point-install-grants.mjs, then the exact check. */
export async function switchPointInstallGrants(client, { enabled, role = API_ROLE }) {
  const schema = (await client.query('SELECT current_schema() s')).rows[0].s;
  guard(
    (await client.query('SELECT to_regclass($1) r', ['point_install_codes'])).rows[0].r !== null,
    'Migration 087 is not applied',
  );
  await client.query(pointInstallGrants(role, { backoffice: true, install: enabled }, schema));
  const held = await pointInstallHeld(client, role);
  if (enabled)
    guard(
      held.missing.length === 0 && JSON.stringify(held.own) === JSON.stringify(ENABLED_OWN),
      'Unexpected 087 rights after grants on',
    );
  else guard(held.own.length === 0, 'Unexpected 087 rights after grants off');
  return { grants: enabled ? 'on' : 'off', own: held.own };
}

function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (command === 'inspect-087' || command === 'deploy-087') {
    guard(rest.length === 0, `${command} takes no arguments`);
    return { command };
  }
  if (command === 'grants') {
    guard(rest.length === 1 && ['on', 'off'].includes(rest[0]), 'grants takes on or off');
    return { command, enabled: rest[0] === 'on' };
  }
  throw new PointInstallGuardError('Unknown command');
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
        ? await switchPointInstallGrants(c, { enabled: args.enabled })
        : await deployPointInstall(c, { directory, inspect: args.command === 'inspect-087' });
    await c.query(args.command === 'inspect-087' ? 'ROLLBACK' : 'COMMIT');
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
      e instanceof PointInstallGuardError
        ? `Point install owner guard: ${e.message}`
        : 'Point install owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
