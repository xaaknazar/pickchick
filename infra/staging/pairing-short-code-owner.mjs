#!/usr/bin/env node
/**
 * Cloud schema088 owner step («Код из 4 цифр», owner 03.12.2026). One transaction as the database
 * owner (CLOUD_DATABASE_URL of pickchick_owner):
 *
 *   node infra/staging/pairing-short-code-owner.mjs inspect-088   # same checks and work, then ROLLBACK
 *   node infra/staging/pairing-short-code-owner.mjs deploy-088    # COMMIT
 *   node infra/staging/pairing-short-code-owner.mjs grants on|off # only the rights of pairing-short-code-grants.mjs
 *
 * deploy-088: every applied migration must match its file byte for byte; nothing up to 088 may be
 * pending except 078 (app splash, left pending by design); later migrations are their own tools'
 * business. 088 is applied and recorded with its checksum; the API role gets no rights there.
 * `grants on` may run before or after the API release: the old API never reads the 088 tables,
 * and the new one shows only the long desk code and keeps «Установить кассу» closed until then.
 * `grants off` is the rollback.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  MIGRATION,
  SHORT_CODE_TABLES,
  pairingShortCodeGrants,
  pairingShortCodePrivileges,
} from './pairing-short-code-grants.mjs';

export class ShortCodeGuardError extends Error {}
const guard = (condition, message) => {
  if (!condition) throw new ShortCodeGuardError(message);
};
const sha = (text) => createHash('sha256').update(text).digest('hex');

export const TOLERATED_PENDING = Object.freeze(['078_cloud_app_splash.sql']);
export const API_ROLE = 'pickchick_app';
const RIGHTS = Object.freeze([
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
]);
const COLUMNS = Object.freeze({
  pairing_short_codes: [
    'id',
    'kind',
    'ref_id',
    'branch_id',
    'code_hash',
    'secret',
    'created_at',
    'expires_at',
    'used_at',
  ],
  pairing_short_code_failures: ['id', 'source_hash', 'failed_at'],
});

/** Every right `role` holds on the 088 tables, as `table|column|privilege`. */
export async function pairingShortCodeHeld(client, role) {
  const held = [];
  for (const table of SHORT_CODE_TABLES) {
    for (const p of RIGHTS) {
      const r = await client.query('SELECT has_table_privilege($1,$2,$3) v', [role, table, p]);
      if (r.rows[0].v) held.push(`${table}||${p}`);
    }
    for (const column of COLUMNS[table]) {
      const r = await client.query(`SELECT has_column_privilege($1,$2,$3,'UPDATE') v`, [
        role,
        table,
        column,
      ]);
      if (r.rows[0].v && !held.includes(`${table}||UPDATE`)) held.push(`${table}|${column}|UPDATE`);
    }
  }
  return held.sort();
}

/** Ledger-exact apply of 088 on the owner's open transaction. */
export async function migratePairingShortCodes(client, directory) {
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

export async function deployPairingShortCodes(
  client,
  { directory, role = API_ROLE, inspect = false },
) {
  const applied = await migratePairingShortCodes(client, directory);
  guard(
    (await pairingShortCodeHeld(client, role)).length === 0,
    'Unexpected 088 rights after the migration',
  );
  return { inspect, applied, grants: 'off' };
}

export async function switchPairingShortCodeGrants(client, { enabled, role = API_ROLE }) {
  const schema = (await client.query('SELECT current_schema() s')).rows[0].s;
  guard(
    (await client.query('SELECT to_regclass($1) r', ['pairing_short_codes'])).rows[0].r !== null,
    'Migration 088 is not applied',
  );
  const input = { backoffice: true, deviceAccess: enabled, install: false };
  await client.query(pairingShortCodeGrants(role, input, schema));
  const held = await pairingShortCodeHeld(client, role);
  guard(
    JSON.stringify(held) === JSON.stringify([...pairingShortCodePrivileges(input)]),
    `Unexpected 088 rights after grants ${enabled ? 'on' : 'off'}`,
  );
  return { grants: enabled ? 'on' : 'off', held };
}

function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (command === 'inspect-088' || command === 'deploy-088') {
    guard(rest.length === 0, `${command} takes no arguments`);
    return { command };
  }
  if (command === 'grants') {
    guard(rest.length === 1 && ['on', 'off'].includes(rest[0]), 'grants takes on or off');
    return { command, enabled: rest[0] === 'on' };
  }
  throw new ShortCodeGuardError('Unknown command');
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
        ? await switchPairingShortCodeGrants(c, { enabled: args.enabled })
        : await deployPairingShortCodes(c, { directory, inspect: args.command === 'inspect-088' });
    await c.query(args.command === 'inspect-088' ? 'ROLLBACK' : 'COMMIT');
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
      e instanceof ShortCodeGuardError
        ? `Short code owner guard: ${e.message}`
        : 'Short code owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
