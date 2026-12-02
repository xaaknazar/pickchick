import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate } from '@pickchick/database';
import { loadConfig } from '@pickchick/platform';
import { deviceRegistryGrants } from '../../infra/staging/device-registry-grants.mjs';
import { posPairingPrivileges } from '../../infra/staging/pos-pairing-grants.mjs';
import {
  PosPairingGuardError,
  deployPosPairing,
  posPairingHeld,
  switchPosPairingGrants,
} from '../../infra/staging/pos-pairing-owner.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
const SPLASH = '078_cloud_app_splash.sql';

/** The cloud ledger as production holds it on 02.12.2026: 001-084 without 078. */
async function fixture(t, { deviceAccess = true, skip = [SPLASH] } = {}) {
  const config = loadConfig('api'),
    admin = createPool(config.databaseUrl),
    schema = 'pp_' + randomUUID().replaceAll('-', ''),
    role = 'pp_' + randomUUID().replaceAll('-', '').slice(0, 12);
  await admin.query(`CREATE SCHEMA ${schema};CREATE ROLE ${role} NOLOGIN`);
  const url = new URL(config.databaseUrl);
  url.searchParams.set('options', '-c search_path=' + schema);
  const pool = createPool(url.href);
  const before = await mkdtemp(join(tmpdir(), 'pos-pairing-before-'));
  t.after(async () => {
    await rm(before, { recursive: true, force: true });
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE;DROP OWNED BY ${role};DROP ROLE ${role}`);
    await admin.end();
  });
  for (const n of await readdir(MIGRATIONS))
    if (n.endsWith('.sql') && n < '085' && !skip.includes(n))
      await copyFile(join(MIGRATIONS, n), join(before, n));
  await migrate(pool, before, 'cloud');
  await pool.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
  if (deviceAccess) await pool.query(deviceRegistryGrants(role, true));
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

test('deploy-085 on the 02.12 cloud ledger: 085 only, 078 stays pending, API rights follow device access', async (t) => {
  const { pool, role } = await fixture(t);
  const inspected = await inTransaction(
    pool,
    (c) => deployPosPairing(c, { directory: MIGRATIONS, role, inspect: true }),
    false,
  );
  assert.deepEqual(inspected.applied, ['085_cloud_pos_pairing.sql']);
  assert.ok(!(await ledger(pool)).includes('085_cloud_pos_pairing.sql'), 'inspect rolls back');
  const out = await inTransaction(pool, (c) =>
    deployPosPairing(c, { directory: MIGRATIONS, role }),
  );
  assert.equal(out.device_access, 'on');
  assert.deepEqual(out.grants, [...posPairingPrivileges(true)]);
  const after = await ledger(pool);
  assert.equal(after.at(-1), '085_cloud_pos_pairing.sql');
  assert.ok(!after.includes(SPLASH));
  // The registry takes the desk mode; old rows and modes are unchanged.
  const check = await pool.query(
    "SELECT pg_get_constraintdef(oid) d FROM pg_constraint WHERE conname='device_terminal_registry_mode_check'",
  );
  assert.match(check.rows[0].d, /'pos'/);
  await assert.rejects(
    inTransaction(pool, (c) => deployPosPairing(c, { directory: MIGRATIONS, role })),
    (e) => e instanceof PosPairingGuardError && e.message === 'Already deployed',
  );
  // grants off and on again touch only the 085 relation.
  assert.deepEqual(
    (await inTransaction(pool, (c) => switchPosPairingGrants(c, { enabled: false, role }))).grants,
    [],
  );
  assert.deepEqual(await inTransaction(pool, (c) => posPairingHeld(c, role)), []);
  assert.deepEqual(
    (await inTransaction(pool, (c) => switchPosPairingGrants(c, { enabled: true, role }))).grants,
    [...posPairingPrivileges(true)],
  );
});

test('deploy-085 gives no 085 rights while device access is off, and grants on is refused then', async (t) => {
  const { pool, role } = await fixture(t, { deviceAccess: false });
  const out = await inTransaction(pool, (c) =>
    deployPosPairing(c, { directory: MIGRATIONS, role }),
  );
  assert.equal(out.device_access, 'off');
  assert.deepEqual(out.grants, []);
  await assert.rejects(
    inTransaction(pool, (c) => switchPosPairingGrants(c, { enabled: true, role })),
    (e) => e instanceof PosPairingGuardError && /Device access is off/.test(e.message),
  );
});

test('deploy-085 refuses any other pending migration and changes nothing', async (t) => {
  const { pool, role } = await fixture(t, {
    skip: [SPLASH, '084_cloud_backoffice_nomenclature.sql'],
  });
  const before = await ledger(pool);
  await assert.rejects(
    inTransaction(pool, (c) => deployPosPairing(c, { directory: MIGRATIONS, role })),
    (e) => e instanceof PosPairingGuardError && e.message === 'Unexpected pending migrations',
  );
  assert.deepEqual(await ledger(pool), before);
});
