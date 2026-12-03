import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate } from '@pickchick/database';
import { loadConfig } from '@pickchick/platform';
import {
  PointInstallGuardError,
  deployPointInstall,
  pointInstallHeld,
  switchPointInstallGrants,
} from '../../infra/staging/point-install-owner.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
const SPLASH = '078_cloud_app_splash.sql';
const POINT = '087_cloud_point_install.sql';

/** The cloud ledger as production holds it on 03.12.2026: 001-086 without 078. */
async function fixture(t, { skip = [SPLASH] } = {}) {
  const config = loadConfig('api'),
    admin = createPool(config.databaseUrl),
    schema = 'pi_' + randomUUID().replaceAll('-', ''),
    role = 'pi_' + randomUUID().replaceAll('-', '').slice(0, 12);
  await admin.query(`CREATE SCHEMA ${schema};CREATE ROLE ${role} NOLOGIN`);
  const url = new URL(config.databaseUrl);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.href);
  const before = await mkdtemp(join(tmpdir(), 'point-install-before-'));
  t.after(async () => {
    await rm(before, { recursive: true, force: true });
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE;DROP OWNED BY ${role};DROP ROLE ${role}`);
    await admin.end();
  });
  for (const n of await readdir(MIGRATIONS))
    if (n.endsWith('.sql') && n < '087' && !skip.includes(n))
      await copyFile(join(MIGRATIONS, n), join(before, n));
  await migrate(pool, before, 'cloud');
  await pool.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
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

test('deploy-087 on the 03.12 cloud ledger: 087 only, 078 stays pending, no rights until grants on', async (t) => {
  const { pool, role } = await fixture(t);
  const inspected = await inTransaction(
    pool,
    (c) => deployPointInstall(c, { directory: MIGRATIONS, role, inspect: true }),
    false,
  );
  assert.deepEqual(inspected.applied, [POINT]);
  assert.ok(!(await ledger(pool)).includes(POINT), 'inspect rolls back');
  const out = await inTransaction(pool, (c) =>
    deployPointInstall(c, { directory: MIGRATIONS, role }),
  );
  assert.deepEqual(out, { inspect: false, applied: [POINT], grants: 'off' });
  const after = await ledger(pool);
  assert.equal(after.at(-1), POINT);
  assert.ok(!after.includes(SPLASH));
  await assert.rejects(
    inTransaction(pool, (c) => deployPointInstall(c, { directory: MIGRATIONS, role })),
    (e) => e instanceof PointInstallGuardError && e.message === 'Already deployed',
  );

  const on = await inTransaction(pool, (c) => switchPointInstallGrants(c, { enabled: true, role }));
  assert.equal(on.grants, 'on');
  const held = await inTransaction(pool, (c) => pointInstallHeld(c, role));
  assert.deepEqual(held.missing, []);
  const off = await inTransaction(pool, (c) =>
    switchPointInstallGrants(c, { enabled: false, role }),
  );
  assert.deepEqual(off, { grants: 'off', own: [] });
});

test('grants on is refused before 087 is applied', async (t) => {
  const { pool, role } = await fixture(t);
  await assert.rejects(
    inTransaction(pool, (c) => switchPointInstallGrants(c, { enabled: true, role })),
    (e) => e instanceof PointInstallGuardError && e.message === 'Migration 087 is not applied',
  );
});

test('deploy-087 refuses any other pending migration and changes nothing', async (t) => {
  const { pool, role } = await fixture(t, {
    skip: [SPLASH, '086_cloud_backoffice_menu_dishes.sql'],
  });
  const before = await ledger(pool);
  await assert.rejects(
    inTransaction(pool, (c) => deployPointInstall(c, { directory: MIGRATIONS, role })),
    (e) => e instanceof PointInstallGuardError && e.message === 'Unexpected pending migrations',
  );
  assert.deepEqual(await ledger(pool), before);
});
