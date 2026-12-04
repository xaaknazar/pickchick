// Register settings (owner 04.12.2026): the guarded edge step 030 -> 031 on a real 030 edge with
// the installed menu-sync worker and runtime roles. inspect changes nothing; apply adds the reviewed
// 031, exactly the worker and runtime rights and keeps every row and every other privilege; a
// repeat on 031 is a verified no-op; refusals change nothing.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPool } from '@pickchick/database';
import { registerSettingsReadiness } from '@pickchick/menu-sync';
import {
  REGISTER_SETTINGS_MIGRATION,
  registerSettingsMigration,
} from '../../infra/windows/register-settings-upgrade-db.mjs';
import { applyEdgeRuntimeGrants } from '../../infra/windows/edge-runtime-grants.mjs';
import {
  assertMenuSyncPrivileges,
  menuSyncWorkerGrants,
} from '../../infra/windows/menu-sync-worker-grants.mjs';
import { withSyncDatabases } from '../helpers/sync.mjs';

const source = fileURLToPath(new URL('../../db/edge/migrations/', import.meta.url));
const appRoot = fileURLToPath(new URL('../../', import.meta.url));
const ledgerLength = async (client) =>
  (await client.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n;
const tableExists = async (client, name) =>
  (await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [name])).rows[0].present;

test('operator upgrade 030 -> 031: inspect changes nothing, apply adds 031 with exactly the worker and runtime rights, a repeat is a no-op', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pickchick-edge-030-'));
  try {
    const dir = join(root, 'migrations');
    await mkdir(dir);
    for (const name of (await readdir(source)).filter((n) => n.endsWith('.sql') && n < '031'))
      await copyFile(join(source, name), join(dir, name));
    // A candidate whose 031 bytes differ from the reviewed file.
    const foreign = join(root, 'foreign');
    await mkdir(join(foreign, 'db/edge'), { recursive: true });
    await cp(source, join(foreign, 'db/edge/migrations'), { recursive: true });
    await mkdir(join(foreign, 'infra/windows'), { recursive: true });
    await copyFile(
      join(appRoot, 'infra/windows/native-edge-backup-ledger.json'),
      join(foreign, 'infra/windows/native-edge-backup-ledger.json'),
    );
    await writeFile(
      join(foreign, 'db/edge/migrations', REGISTER_SETTINGS_MIGRATION),
      '-- another 031\nSELECT 1;\n',
    );
    await withSyncDatabases(
      async (ctx) => {
        const { pool, admin, schema } = ctx.edge;
        const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
        const workerRole = 'rs_worker_' + suffix,
          runtimeRole = 'rs_runtime_' + suffix,
          password = randomBytes(24).toString('hex');
        for (const role of [workerRole, runtimeRole])
          await admin.query(
            `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
          );
        const client = await pool.connect();
        try {
          // The 030 point: menu-sync worker with station plans (024) and the runtime grants.
          await pool.query(menuSyncWorkerGrants(workerRole, schema, { stationPlans: true }));
          await applyEdgeRuntimeGrants(pool, runtimeRole, { schema, fulfillment: true });
          const options = {
            appRoot,
            branchId: ctx.branch,
            schema,
            workerRole,
            runtimeRole,
            databaseDefaultsRevoked: false,
          };
          assert.equal(await ledgerLength(client), 30);
          const inspected = await registerSettingsMigration(client, {
            ...options,
            mode: 'inspect',
          });
          assert.deepEqual(inspected, {
            mode: 'inspect',
            migration: REGISTER_SETTINGS_MIGRATION,
            migrations: 30,
            applied: false,
            alreadyInstalled: false,
            workerRole,
            runtimeRole,
            settingsVersions: 0,
            dataPreserved: true,
            privilegesPreserved: true,
          });
          assert.equal(await tableExists(client, 'register_settings_active'), false, 'rolled back');
          assert.equal(await ledgerLength(client), 30);
          await assertMenuSyncPrivileges(client, workerRole, schema, {
            databaseDefaultsRevoked: false,
            stationPlans: true,
          });

          // Refusals change nothing.
          for (const [patch, message] of [
            [{ branchId: randomUUID() }, /Branch differs/],
            [{ appRoot: foreign }, /Expected the reviewed migration031 and its ledger/],
            [{ mode: 'replace' }, /Invalid mode/],
            [{ schema: 'Public' }, /Invalid identifier/],
            [{ workerRole: 'rs_absent_' + suffix }, /Existing restricted worker and runtime roles/],
          ])
            await assert.rejects(
              registerSettingsMigration(client, { ...options, mode: 'apply', ...patch }),
              message,
              JSON.stringify(patch),
            );
          // A ledger that is not the reviewed 030 (here: 030 missing) is refused.
          const pairing = (
            await client.query(
              "SELECT version,checksum,scope FROM schema_migrations WHERE version LIKE '030_%'",
            )
          ).rows[0];
          await client.query('DELETE FROM schema_migrations WHERE version=$1', [pairing.version]);
          await assert.rejects(
            registerSettingsMigration(client, { ...options, mode: 'apply' }),
            /Expected unchanged schema030 and only reviewed migration031/,
          );
          await client.query(
            'INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)',
            [pairing.version, pairing.checksum, pairing.scope],
          );
          // A role that already reaches a payment method column it should only get with 031.
          await pool.query(`GRANT UPDATE(enabled) ON pos_payment_methods TO ${workerRole}`);
          await assert.rejects(
            registerSettingsMigration(client, { ...options, mode: 'apply' }),
            /Register settings rights already present before 031/,
          );
          await pool.query(`REVOKE UPDATE(enabled) ON pos_payment_methods FROM ${workerRole}`);
          // Another writer connected (the edge service) stops the step.
          // The worker as it runs in auto mode: before 031 it reports schema_missing and never
          // asks the cloud. Its open connection is another writer and stops the step.
          const as = (role) => {
            const url = new URL(ctx.edge.config.databaseUrl);
            url.username = role;
            url.password = password;
            return createPool(url.href, 1);
          };
          const worker = as(workerRole);
          try {
            assert.equal(await registerSettingsReadiness(worker), 'schema_missing');
            await assert.rejects(
              registerSettingsMigration(client, { ...options, mode: 'apply' }),
              /Edge services must be stopped/,
            );
          } finally {
            await worker.end();
          }
          assert.equal(await tableExists(client, 'register_settings_active'), false);
          assert.equal(await ledgerLength(client), 30);

          const applied = await registerSettingsMigration(client, { ...options, mode: 'apply' });
          assert.deepEqual(applied, { ...inspected, mode: 'apply', migrations: 31, applied: true });
          assert.equal(await ledgerLength(client), 31);
          assert.equal(
            (
              await client.query('SELECT checksum FROM schema_migrations WHERE version=$1', [
                REGISTER_SETTINGS_MIGRATION,
              ])
            ).rows[0].checksum,
            '966e7fb524a5b853fc657008a7289e4375e82013b4e8ad151367fd484e0102f6',
          );
          await assertMenuSyncPrivileges(client, workerRole, schema, {
            databaseDefaultsRevoked: false,
            stationPlans: true,
            registerSettings: true,
          });
          const reads = (
            await client.query(
              `SELECT has_table_privilege($1,'register_settings_active','SELECT') AS active,
                      has_table_privilege($1,'register_settings_snapshots','SELECT') AS snapshots,
                      has_table_privilege($1,'register_settings_receipts','SELECT') AS receipts,
                      has_table_privilege($1,'register_settings_active','INSERT,UPDATE,DELETE') AS writes`,
              [runtimeRole],
            )
          ).rows[0];
          assert.deepEqual(reads, {
            active: true,
            snapshots: true,
            receipts: false,
            writes: false,
          });

          // The worker in auto mode now finds its rights (the cloud then decides: 404 = idle).
          const ready = as(workerRole);
          try {
            assert.equal(await registerSettingsReadiness(ready), 'ready');
          } finally {
            await ready.end();
          }
          // A repeat on 031 is a verified no-op in both modes.
          for (const mode of ['inspect', 'apply'])
            assert.deepEqual(await registerSettingsMigration(client, { ...options, mode }), {
              ...inspected,
              mode,
              migrations: 31,
              alreadyInstalled: true,
            });
          // ... unless the rights differ from the reviewed ones.
          await pool.query(`REVOKE SELECT ON register_settings_snapshots FROM ${runtimeRole}`);
          await assert.rejects(
            registerSettingsMigration(client, { ...options, mode: 'apply' }),
            /Register settings rights differ/,
          );
          await pool.query(`GRANT SELECT ON register_settings_snapshots TO ${runtimeRole}`);
          await pool.query(`GRANT SELECT ON register_settings_receipts TO ${runtimeRole}`);
          await assert.rejects(
            registerSettingsMigration(client, { ...options, mode: 'inspect' }),
            /Register settings rights differ/,
          );
          await pool.query(`REVOKE SELECT ON register_settings_receipts FROM ${runtimeRole}`);
          assert.equal(
            (await registerSettingsMigration(client, { ...options, mode: 'apply' }))
              .alreadyInstalled,
            true,
          );
        } finally {
          client.release();
          for (const role of [workerRole, runtimeRole]) {
            await admin.query(`DROP OWNED BY ${role}`).catch(() => {});
            await admin.query(`DROP ROLE IF EXISTS ${role}`);
          }
        }
      },
      { edgeMigrationDirectory: dir },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
