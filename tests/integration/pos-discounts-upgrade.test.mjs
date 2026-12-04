// POS discounts (owner 04.12.2026): the guarded edge step 031 -> 032 on a real 031 edge with the
// installed menu-sync worker and runtime roles and an applied schema-1 register settings version.
// inspect changes nothing; apply adds the reviewed 032 and keeps every row and every privilege; a
// repeat on 032 is a verified no-op; refusals change nothing. A clean install at 031 upgraded by
// the step equals a clean install at 032.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPool } from '@pickchick/database';
import { loadConfig } from '@pickchick/platform';
import {
  POS_DISCOUNTS_MIGRATION,
  posDiscountsMigration,
} from '../../infra/windows/pos-discounts-upgrade-db.mjs';
import { applyEdgeRuntimeGrants } from '../../infra/windows/edge-runtime-grants.mjs';
import { menuSyncWorkerGrants } from '../../infra/windows/menu-sync-worker-grants.mjs';
import {
  SERVICE_ROLES,
  privilegeCatalog,
  serviceGrantSql,
} from '../../infra/windows/point-server-install-db.mjs';
import { withSyncDatabases } from '../helpers/sync.mjs';

const source = fileURLToPath(new URL('../../db/edge/migrations/', import.meta.url));
const appRoot = fileURLToPath(new URL('../../', import.meta.url));
const ledgerLength = async (client) =>
  (await client.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n;
const migrationsBefore = async (root, prefix) => {
  const dir = join(root, 'migrations-' + prefix);
  await mkdir(dir);
  for (const name of (await readdir(source)).filter((n) => n.endsWith('.sql') && n < prefix))
    await copyFile(join(source, name), join(dir, name));
  return dir;
};
/** A schema-1 version stored by the 031 worker (the payload is opaque to the step). */
const storeVersion = async (client, branchId, schemaVersion = 1) => {
  const settingsId = randomUUID();
  await client.query(
    `INSERT INTO register_settings_snapshots(settings_id,branch_id,version,schema_version,payload,checksum)
     VALUES($1,$2,1,$3,$4,$5)`,
    [settingsId, branchId, schemaVersion, { schema_version: schemaVersion }, 'a'.repeat(64)],
  );
  await client.query(
    'INSERT INTO register_settings_active(branch_id,settings_id,version) VALUES($1,$2,1)',
    [branchId, settingsId],
  );
};

test('operator upgrade 031 -> 032: inspect changes nothing, apply widens the snapshot schema only, a repeat is a no-op', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pickchick-edge-031-'));
  try {
    const dir = await migrationsBefore(root, '032');
    // A candidate whose 032 bytes differ from the reviewed file.
    const foreign = join(root, 'foreign');
    await mkdir(join(foreign, 'db/edge'), { recursive: true });
    await cp(source, join(foreign, 'db/edge/migrations'), { recursive: true });
    await mkdir(join(foreign, 'infra/windows'), { recursive: true });
    await copyFile(
      join(appRoot, 'infra/windows/native-edge-backup-ledger.json'),
      join(foreign, 'infra/windows/native-edge-backup-ledger.json'),
    );
    await writeFile(
      join(foreign, 'db/edge/migrations', POS_DISCOUNTS_MIGRATION),
      '-- another 032\nSELECT 1;\n',
    );
    await withSyncDatabases(
      async (ctx) => {
        const { pool, admin, schema } = ctx.edge;
        const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
        const workerRole = 'pd_worker_' + suffix,
          runtimeRole = 'pd_runtime_' + suffix,
          password = randomBytes(24).toString('hex');
        for (const role of [workerRole, runtimeRole])
          await admin.query(
            `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
          );
        const client = await pool.connect();
        try {
          // The 031 point: menu-sync worker with station plans and register settings, runtime.
          await pool.query(
            menuSyncWorkerGrants(workerRole, schema, {
              stationPlans: true,
              registerSettings: true,
            }),
          );
          await applyEdgeRuntimeGrants(pool, runtimeRole, { schema, fulfillment: true });
          await storeVersion(client, ctx.branch);
          const options = {
            appRoot,
            branchId: ctx.branch,
            schema,
            workerRole,
            databaseDefaultsRevoked: false,
          };
          assert.equal(await ledgerLength(client), 31);
          // 031 refuses a schema-2 version.
          await assert.rejects(storeVersion(client, ctx.branch, 2), { code: '23514' });
          const inspected = await posDiscountsMigration(client, { ...options, mode: 'inspect' });
          assert.deepEqual(inspected, {
            mode: 'inspect',
            migration: POS_DISCOUNTS_MIGRATION,
            migrations: 31,
            applied: false,
            alreadyInstalled: false,
            workerRole,
            settingsVersions: 1,
            discountVersions: 0,
            dataPreserved: true,
            privilegesPreserved: true,
          });
          assert.equal(await ledgerLength(client), 31, 'rolled back');

          // Refusals change nothing.
          for (const [patch, message] of [
            [{ branchId: randomUUID() }, /Branch differs/],
            [{ appRoot: foreign }, /Expected the reviewed migration032 and its ledger/],
            [{ mode: 'replace' }, /Invalid mode/],
            [{ schema: 'Public' }, /Invalid identifier/],
            [{ workerRole: 'pd_absent_' + suffix }, /Existing restricted worker role required/],
          ])
            await assert.rejects(
              posDiscountsMigration(client, { ...options, mode: 'apply', ...patch }),
              message,
              JSON.stringify(patch),
            );
          // A ledger that is not the reviewed 031 (here: 031 missing) is refused.
          const settings = (
            await client.query(
              "SELECT version,checksum,scope FROM schema_migrations WHERE version LIKE '031_%'",
            )
          ).rows[0];
          await client.query('DELETE FROM schema_migrations WHERE version=$1', [settings.version]);
          await assert.rejects(
            posDiscountsMigration(client, { ...options, mode: 'apply' }),
            /Expected unchanged schema031 and only reviewed migration032/,
          );
          await client.query(
            'INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)',
            [settings.version, settings.checksum, settings.scope],
          );
          // Another writer connected (the menu-sync worker) stops the step.
          const url = new URL(ctx.edge.config.databaseUrl);
          url.username = workerRole;
          url.password = password;
          const worker = createPool(url.href, 1);
          try {
            await worker.query('SELECT 1');
            await assert.rejects(
              posDiscountsMigration(client, { ...options, mode: 'apply' }),
              /Edge services must be stopped/,
            );
          } finally {
            await worker.end();
          }
          // The worker lost a reviewed register settings right: refused.
          await pool.query(`REVOKE INSERT ON register_settings_receipts FROM ${workerRole}`);
          await assert.rejects(
            posDiscountsMigration(client, { ...options, mode: 'apply' }),
            /Menu sync/,
          );
          await pool.query(`GRANT INSERT ON register_settings_receipts TO ${workerRole}`);
          assert.equal(await ledgerLength(client), 31);

          const catalogBefore = await privilegeCatalog(client, schema);
          const applied = await posDiscountsMigration(client, { ...options, mode: 'apply' });
          assert.deepEqual(applied, { ...inspected, mode: 'apply', migrations: 32, applied: true });
          assert.equal(await ledgerLength(client), 32);
          assert.equal(
            (
              await client.query('SELECT checksum FROM schema_migrations WHERE version=$1', [
                POS_DISCOUNTS_MIGRATION,
              ])
            ).rows[0].checksum,
            '5f72d3d1c8dcc3ec8ea218e1164e808097cf4bbe51225c283f2f7b158b9db830',
          );
          assert.deepEqual(await privilegeCatalog(client, schema), catalogBefore);
          // 032 stores a schema-2 version; a payload that disagrees with its column is refused.
          await client.query('BEGIN');
          await client.query(
            `INSERT INTO register_settings_snapshots(settings_id,branch_id,version,schema_version,payload,checksum)
             VALUES($1,$2,2,2,'{"schema_version":2}',$3)`,
            [randomUUID(), ctx.branch, 'b'.repeat(64)],
          );
          await client.query('ROLLBACK');
          await assert.rejects(
            client.query(
              `INSERT INTO register_settings_snapshots(settings_id,branch_id,version,schema_version,payload,checksum)
               VALUES($1,$2,2,2,'{"schema_version":1}',$3)`,
              [randomUUID(), ctx.branch, 'b'.repeat(64)],
            ),
            { code: '23514' },
          );
          await assert.rejects(
            client.query(
              `INSERT INTO register_settings_snapshots(settings_id,branch_id,version,schema_version,payload,checksum)
               VALUES($1,$2,2,3,'{"schema_version":3}',$3)`,
              [randomUUID(), ctx.branch, 'b'.repeat(64)],
            ),
            { code: '23514' },
          );
          // A repeat on 032 is a verified no-op in both modes.
          for (const mode of ['inspect', 'apply'])
            assert.deepEqual(await posDiscountsMigration(client, { ...options, mode }), {
              ...inspected,
              mode,
              migrations: 32,
              alreadyInstalled: true,
            });
          // ... unless the 031 check came back with the 032 ledger row.
          await client.query('BEGIN');
          await client.query(
            'ALTER TABLE register_settings_snapshots DROP CONSTRAINT register_settings_snapshots_schema_version_check',
          );
          await client.query(
            'ALTER TABLE register_settings_snapshots ADD CHECK (schema_version = 1)',
          );
          await client.query('COMMIT');
          await assert.rejects(
            posDiscountsMigration(client, { ...options, mode: 'inspect' }),
            /Register settings snapshot check differs from the ledger/,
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

// A point installed clean at 031 (install-point-server.ps1 before 032) with the installer's roles
// and grants: the step accepts it and afterwards it is indistinguishable from a clean 032 install.
test('clean point install at 031 (installer roles and grants): inspect, apply, then equal to a clean 032 install', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pickchick-point-031-'));
  const roles = ['pickchick_edge_runtime', ...Object.values(SERVICE_ROLES)];
  let created = false;
  try {
    const dir = await migrationsBefore(root, '032');
    const install = async (ctx, head) => {
      const { pool, schema } = ctx.edge;
      await applyEdgeRuntimeGrants(pool, 'pickchick_edge_runtime', {
        schema,
        fulfillment: true,
        cloudLink: true,
      });
      await pool.query(serviceGrantSql(schema, { head }));
    };
    const relationRows = async (client, schema) =>
      (await privilegeCatalog(client, schema)).filter((row) =>
        /^(relation|column|function)\|/.test(row),
      );
    let applied031;
    await withSyncDatabases(
      async (ctx) => {
        const { admin } = ctx.edge;
        const present = (
          await admin.query('SELECT rolname FROM pg_roles WHERE rolname=ANY($1)', [roles])
        ).rows;
        assert.deepEqual(present, [], 'installer role names are free in the test cluster');
        created = true;
        for (const role of roles)
          await admin.query(
            `CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${randomBytes(24).toString('hex')}'`,
          );
        await install(ctx, 31);
        const client = await ctx.edge.pool.connect();
        try {
          const options = {
            appRoot,
            branchId: ctx.branch,
            schema: ctx.edge.schema,
            databaseDefaultsRevoked: false,
          };
          // The CLI default worker: pickchick_menu_sync.
          const inspected = await posDiscountsMigration(client, { ...options, mode: 'inspect' });
          assert.deepEqual(
            [inspected.migrations, inspected.applied, inspected.alreadyInstalled],
            [31, false, false],
          );
          assert.equal(inspected.workerRole, 'pickchick_menu_sync');
          const applied = await posDiscountsMigration(client, { ...options, mode: 'apply' });
          assert.deepEqual([applied.migrations, applied.applied], [32, true]);
          assert.equal(
            (await posDiscountsMigration(client, { ...options, mode: 'inspect' })).alreadyInstalled,
            true,
          );
          applied031 = await relationRows(client, ctx.edge.schema);
        } finally {
          client.release();
        }
      },
      { edgeMigrationDirectory: dir },
    );
    // A clean install at 032 (the installer before 033); head moved on to 033 (final withdrawal).
    const dir032 = await migrationsBefore(root, '033');
    await withSyncDatabases(
      async (ctx) => {
        await install(ctx, 32);
        const client = await ctx.edge.pool.connect();
        try {
          const fresh = await posDiscountsMigration(client, {
            mode: 'inspect',
            appRoot,
            branchId: ctx.branch,
            schema: ctx.edge.schema,
            databaseDefaultsRevoked: false,
          });
          assert.equal(fresh.alreadyInstalled, true);
          assert.deepEqual(await relationRows(client, ctx.edge.schema), applied031);
        } finally {
          client.release();
        }
      },
      { edgeMigrationDirectory: dir032 },
    );
  } finally {
    if (created) {
      const cleanup = createPool(loadConfig('edge').databaseUrl, 1);
      try {
        for (const role of roles) {
          await cleanup.query(`DROP OWNED BY "${role}"`);
          await cleanup.query(`DROP ROLE "${role}"`);
        }
      } finally {
        await cleanup.end();
      }
    }
    await rm(root, { recursive: true, force: true });
  }
});
