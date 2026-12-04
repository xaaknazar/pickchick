#!/usr/bin/env node
/**
 * Cloud schema078 owner step (video of the app storefront, «заставка»; docs/operations/app-splash.md).
 * Safely applies the skipped out-of-order migration `078_cloud_app_splash.sql` on a cloud database
 * where later migrations (079..091+) are already applied, in ONE serializable transaction as the
 * database owner (`CLOUD_DATABASE_URL` of `pickchick_owner` on `pickchick_cloud`):
 *
 *   node infra/staging/app-splash-owner.mjs inspect-078    # same checks and work, then ROLLBACK
 *   node infra/staging/app-splash-owner.mjs deploy-078     # COMMIT (grants stay revoked / off)
 *   node infra/staging/app-splash-owner.mjs grants on|off  # only the 078 relations' rights
 *
 * `deploy-078`:
 * - Every applied migration in `schema_migrations` must be `scope='cloud'`, exist on disk and match
 *   its file byte-for-byte.
 * - `078_cloud_app_splash.sql` must not be applied yet, and every migration earlier than 078 must
 *   already be applied (later migrations 079+ may already be applied).
 * - None of the four additive 078 tables may already exist.
 * - Applies 078, records its checksum in `schema_migrations`, and revokes all privileges on the
 *   four tables from `pickchick_app` so the feature stays off until explicitly enabled with
 *   `grants on`, `BACKOFFICE_APP_SPLASH_ENABLED=true`, and the gateway rule.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  APP_SPLASH_RELATIONS,
  MIGRATION,
  appSplashGrants,
  appSplashPrivileges,
} from './app-splash-grants.mjs';

export class AppSplashGuardError extends Error {}
const guard = (condition, message) => {
  if (!condition) throw new AppSplashGuardError(message);
};
const sha = (text) => createHash('sha256').update(text).digest('hex');

export const API_ROLE = 'pickchick_app';
const TABLE_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
];

/** Rights the role holds now on the 078 relations, keyed by relation (empty relations omitted). */
export async function appSplashHeld(client, role) {
  const held = {};
  for (const name of APP_SPLASH_RELATIONS) {
    const rights = [];
    for (const p of TABLE_PRIVILEGES) {
      if ((await client.query('SELECT has_table_privilege($1,$2,$3) v', [role, name, p])).rows[0].v)
        rights.push(p);
    }
    if (rights.length > 0) held[name] = rights;
  }
  return held;
}

/** Is backoffice read access on for `role` (required before granting 078 splash rights)? */
export async function backofficeOn(client, role) {
  const r = await client.query(
    `SELECT to_regclass('bo_records') IS NOT NULL AND has_table_privilege($1,'bo_records','SELECT') v`,
    [role],
  );
  return r.rows[0]?.v === true;
}

/**
 * Ledger-exact out-of-order apply of 078 on the owner's open transaction.
 * Allows migrations > 078 to already be applied; refuses any gap before 078, any changed checksum,
 * or pre-existing 078 tables.
 */
export async function migrateAppSplash(client, directory) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n));
  files.sort();
  guard(files.includes(MIGRATION), 'Migration file 078 is missing');
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  const already = rows.some((r) => r.version === MIGRATION);
  guard(!already, 'Already deployed');
  const earlierPending = files.filter((f) => f < MIGRATION && !rows.some((r) => r.version === f));
  guard(earlierPending.length === 0, `Missing earlier migrations: ${earlierPending.join(', ')}`);
  for (const name of APP_SPLASH_RELATIONS) {
    const exists = (await client.query('SELECT to_regclass($1) r', [name])).rows[0]?.r !== null;
    guard(!exists, `Relation already exists: ${name}`);
  }
  const sql = await source(MIGRATION);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION,
    sha(sql),
    'cloud',
  ]);
  return [MIGRATION];
}

/** deploy-078 / inspect-078 (module comment). The caller commits or rolls back. */
export async function deployAppSplash(client, { directory, role = API_ROLE, inspect = false }) {
  const applied = await migrateAppSplash(client, directory);
  const schema = (await client.query('SELECT current_schema() s')).rows[0].s;
  await client.query(appSplashGrants(role, { backoffice: true, splash: false }, schema));
  const held = await appSplashHeld(client, role);
  guard(JSON.stringify(held) === '{}', 'Unexpected 078 rights after revoke');
  return { inspect, applied, grants: held };
}

/** grants on|off: only the 078 relations; `on` is refused while backoffice ACL is off. */
export async function switchAppSplashGrants(client, { enabled, role = API_ROLE }) {
  const schema = (await client.query('SELECT current_schema() s')).rows[0].s;
  for (const name of APP_SPLASH_RELATIONS) {
    guard(
      (await client.query('SELECT to_regclass($1) r', [name])).rows[0]?.r !== null,
      'Migration 078 is not applied',
    );
  }
  guard(!enabled || (await backofficeOn(client, role)), 'Backoffice is off for the API role');
  await client.query(appSplashGrants(role, { backoffice: true, splash: enabled }, schema));
  const held = await appSplashHeld(client, role);
  const expected = appSplashPrivileges({ backoffice: true, splash: enabled });
  guard(
    JSON.stringify(held) === JSON.stringify(expected),
    'Unexpected 078 rights after the grants',
  );
  return { grants: held };
}

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (command === 'inspect-078' || command === 'deploy-078') {
    guard(rest.length === 0, `${command} takes no arguments`);
    return { command };
  }
  if (command === 'grants') {
    guard(rest.length === 1 && ['on', 'off'].includes(rest[0]), 'grants takes on or off');
    return { command, enabled: rest[0] === 'on' };
  }
  throw new AppSplashGuardError('Unknown command');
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
  const pool = createPool(url.href);
  const c = await pool.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
    const result =
      args.command === 'grants'
        ? await switchAppSplashGrants(c, { enabled: args.enabled })
        : await deployAppSplash(c, { directory, inspect: args.command === 'inspect-078' });
    await c.query(args.command === 'inspect-078' ? 'ROLLBACK' : 'COMMIT');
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
      e instanceof AppSplashGuardError
        ? `App splash owner guard: ${e.message}`
        : 'App splash owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
