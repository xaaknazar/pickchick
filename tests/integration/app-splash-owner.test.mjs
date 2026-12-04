import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate } from '@pickchick/database';
import { loadConfig } from '@pickchick/platform';
import { backofficeGrants } from '../../infra/staging/backoffice-grants.mjs';
import {
  APP_SPLASH_RELATIONS,
  MIGRATION,
  appSplashPrivileges,
} from '../../infra/staging/app-splash-grants.mjs';
import {
  AppSplashGuardError,
  appSplashHeld,
  deployAppSplash,
  switchAppSplashGrants,
} from '../../infra/staging/app-splash-owner.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));

/** The cloud ledger as production holds it on 04.12.2026: 001..head without 078. */
async function fixture(t, { backoffice = true, skip = [MIGRATION] } = {}) {
  const config = loadConfig('api');
  const admin = createPool(config.databaseUrl);
  const schema = 'sp_' + randomUUID().replaceAll('-', '');
  const role = 'sp_' + randomUUID().replaceAll('-', '').slice(0, 12);
  await admin.query(`CREATE SCHEMA ${schema};CREATE ROLE ${role} NOLOGIN`);
  const url = new URL(config.databaseUrl);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.href);
  const before = await mkdtemp(join(tmpdir(), 'app-splash-before-'));
  t.after(async () => {
    await rm(before, { recursive: true, force: true });
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE;DROP OWNED BY ${role};DROP ROLE ${role}`);
    await admin.end();
  });
  for (const n of await readdir(MIGRATIONS))
    if (n.endsWith('.sql') && !skip.includes(n))
      await copyFile(join(MIGRATIONS, n), join(before, n));
  await migrate(pool, before, 'cloud');
  await pool.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
  if (backoffice) await pool.query(backofficeGrants(role, true));
  return { pool, role };
}

async function inTransaction(pool, action, commit = true) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    const out = await action(c);
    await c.query(commit ? 'COMMIT' : 'ROLLBACK');
    return out;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

const ledger = async (pool) =>
  (await pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(
    (r) => r.version,
  );

test('deploy-078 heals skipped 078 on live 001..091 ledger, keeps grants off, and unlocks sequential migrate()', async (t) => {
  const { pool, role } = await fixture(t);
  assert.ok(!(await ledger(pool)).includes(MIGRATION));

  // inspect-078 validates and rolls back cleanly.
  const inspected = await inTransaction(
    pool,
    (c) => deployAppSplash(c, { directory: MIGRATIONS, role, inspect: true }),
    false,
  );
  assert.deepEqual(inspected, { inspect: true, applied: [MIGRATION], grants: {} });
  assert.ok(!(await ledger(pool)).includes(MIGRATION), 'inspect rolls back');

  // deploy-078 applies 078 out-of-order and keeps API role privileges revoked.
  const out = await inTransaction(pool, (c) => deployAppSplash(c, { directory: MIGRATIONS, role }));
  assert.deepEqual(out, { inspect: false, applied: [MIGRATION], grants: {} });
  assert.ok((await ledger(pool)).includes(MIGRATION));
  for (const name of APP_SPLASH_RELATIONS) {
    const r = await pool.query('SELECT to_regclass($1) r', [name]);
    assert.ok(r.rows[0].r !== null, `${name} created`);
  }
  const held = await inTransaction(pool, (c) => appSplashHeld(c, role));
  assert.deepEqual(held, {});

  // Standard migrate() now sees zero pending migrations and no out-of-order error.
  const later = await migrate(pool, MIGRATIONS, 'cloud');
  assert.deepEqual(later, []);

  // Re-running deploy-078 is refused.
  await assert.rejects(
    inTransaction(pool, (c) => deployAppSplash(c, { directory: MIGRATIONS, role })),
    (e) => e instanceof AppSplashGuardError && e.message === 'Already deployed',
  );

  // grants on/off toggle exact privileges on the 078 relations only.
  const on = await inTransaction(pool, (c) => switchAppSplashGrants(c, { enabled: true, role }));
  assert.deepEqual(on.grants, appSplashPrivileges({ backoffice: true, splash: true }));
  const off = await inTransaction(pool, (c) => switchAppSplashGrants(c, { enabled: false, role }));
  assert.deepEqual(off.grants, {});
});

test('deploy-078 refuses missing earlier migration and grants on refuses when backoffice is off', async (t) => {
  const gap = await fixture(t, { skip: [MIGRATION, '077_cloud_backoffice_expenses.sql'] });
  await assert.rejects(
    inTransaction(gap.pool, (c) => deployAppSplash(c, { directory: MIGRATIONS, role: gap.role })),
    (e) => e instanceof AppSplashGuardError && /Missing earlier migrations/.test(e.message),
  );

  const noBo = await fixture(t, { backoffice: false });
  await inTransaction(noBo.pool, (c) =>
    deployAppSplash(c, { directory: MIGRATIONS, role: noBo.role }),
  );
  await assert.rejects(
    inTransaction(noBo.pool, (c) => switchAppSplashGrants(c, { enabled: true, role: noBo.role })),
    (e) => e instanceof AppSplashGuardError && /Backoffice is off/.test(e.message),
  );
});
