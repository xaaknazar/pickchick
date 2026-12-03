#!/usr/bin/env node
/**
 * Cloud schema089 owner step («Заменить сервер точки», owner 03.12.2026). One transaction as the
 * database owner (CLOUD_DATABASE_URL of pickchick_owner):
 *
 *   node infra/staging/point-server-replace-owner.mjs inspect-089   # same checks and work, then ROLLBACK
 *   node infra/staging/point-server-replace-owner.mjs deploy-089    # COMMIT
 *   node infra/staging/point-server-replace-owner.mjs grants on|off # only the rights of point-server-replace-grants.mjs
 *
 * deploy-089: every applied migration must match its file byte for byte; nothing up to 089 may be
 * pending except 078 (app splash, left pending by design); later migrations are their own tools'
 * business. 089 is applied and recorded with its checksum; it is compatible with the running API
 * (no branch has a retired binding until the new API retires one), so it goes first. Afterwards
 * no binding is retired, every point keeps exactly its binding, and the API role holds nothing on
 * the new function and table. `grants on` follows with the API that knows cloud089; `grants off`
 * is the rollback and closes «Заменить сервер» again.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  MIGRATION,
  RETIRE_FUNCTION,
  pointServerReplaceGrants,
  pointServerReplacePrivileges,
} from './point-server-replace-grants.mjs';

export class PointServerGuardError extends Error {}
const guard = (condition, message) => {
  if (!condition) throw new PointServerGuardError(message);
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

/** Every right `role` holds on what 089 adds, as `object|column|privilege`. */
export async function pointServerReplaceHeld(client, role) {
  const held = [];
  const f = await client.query('SELECT has_function_privilege($1,$2,$3) v', [
    role,
    RETIRE_FUNCTION,
    'EXECUTE',
  ]);
  if (f.rows[0].v) held.push(`${RETIRE_FUNCTION}||EXECUTE`);
  for (const p of RIGHTS) {
    const r = await client.query('SELECT has_table_privilege($1,$2,$3) v', [
      role,
      'point_server_retirements',
      p,
    ]);
    if (r.rows[0].v) held.push(`point_server_retirements||${p}`);
  }
  return held.sort();
}

/** Ledger-exact apply of 089 on the owner's open transaction. */
export async function migratePointServerReplace(client, directory) {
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
  const count = async () =>
    (
      await client.query(
        `SELECT (SELECT count(*) FROM fulfillment_transport_bindings)::int transport,
                (SELECT count(*) FROM pos_order_sync_bindings)::int pos`,
      )
    ).rows[0];
  const before = await count();
  const sql = await source(MIGRATION);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION,
    sha(sql),
    'cloud',
  ]);
  const after = await count();
  guard(JSON.stringify(after) === JSON.stringify(before), 'Bindings changed by the migration');
  const retired = (
    await client.query(
      `SELECT (SELECT count(*) FROM fulfillment_transport_bindings WHERE retired_at IS NOT NULL)
            + (SELECT count(*) FROM pos_order_sync_bindings WHERE retired_at IS NOT NULL) n`,
    )
  ).rows[0];
  guard(Number(retired.n) === 0, 'A binding is retired by the migration');
  return { applied: [MIGRATION], bindings: after };
}

export async function deployPointServerReplace(
  client,
  { directory, role = API_ROLE, inspect = false },
) {
  const result = await migratePointServerReplace(client, directory);
  guard(
    (await pointServerReplaceHeld(client, role)).length === 0,
    'Unexpected 089 rights after the migration',
  );
  return { inspect, ...result, grants: 'off' };
}

export async function switchPointServerReplaceGrants(client, { enabled, role = API_ROLE }) {
  const schema = (await client.query('SELECT current_schema() s')).rows[0].s;
  guard(
    (await client.query('SELECT to_regclass($1) r', ['point_server_retirements'])).rows[0].r !==
      null,
    'Migration 089 is not applied',
  );
  const input = { backoffice: true, install: enabled };
  await client.query(pointServerReplaceGrants(role, input, schema));
  const held = await pointServerReplaceHeld(client, role);
  guard(
    JSON.stringify(held) === JSON.stringify([...pointServerReplacePrivileges(input)]),
    `Unexpected 089 rights after grants ${enabled ? 'on' : 'off'}`,
  );
  if (enabled) {
    const r = await client.query(
      `SELECT has_column_privilege($1,'pos_order_sync_bindings','retired_at','SELECT') v`,
      [role],
    );
    guard(r.rows[0].v, 'The API role cannot read retired register streams');
  }
  return { grants: enabled ? 'on' : 'off', held };
}

function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (command === 'inspect-089' || command === 'deploy-089') {
    guard(rest.length === 0, `${command} takes no arguments`);
    return { command };
  }
  if (command === 'grants') {
    guard(rest.length === 1 && ['on', 'off'].includes(rest[0]), 'grants takes on or off');
    return { command, enabled: rest[0] === 'on' };
  }
  throw new PointServerGuardError('Unknown command');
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
        ? await switchPointServerReplaceGrants(c, { enabled: args.enabled })
        : await deployPointServerReplace(c, {
            directory,
            inspect: args.command === 'inspect-089',
          });
    await c.query(args.command === 'inspect-089' ? 'ROLLBACK' : 'COMMIT');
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
      e instanceof PointServerGuardError
        ? `Point server owner guard: ${e.message}`
        : 'Point server owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
