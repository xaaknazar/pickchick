// «Итоговое изъятие» (owner 04.12.2026): the guarded edge step 032 -> 033 on a real 032 edge with
// the installed menu-sync worker and runtime roles and existing closed and open shifts. inspect
// changes nothing; apply adds the reviewed 033 and the runtime's UPDATE on the one new column and
// keeps every row and every other privilege; a repeat on 033 is a verified no-op; refusals change
// nothing. A clean install at 032 upgraded by the step equals a clean install at 033.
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
  CASH_SHIFT_WITHDRAWAL_MIGRATION,
  CASH_SHIFT_WITHDRAWAL_SHA256,
  cashShiftWithdrawalMigration,
  operatorMessage,
} from '../../infra/windows/cash-shift-withdrawal-upgrade-db.mjs';
import {
  cashShiftWithdrawalEntry,
  cashShiftWithdrawalRuntimeGrantSql,
} from '../../infra/windows/cash-shift-withdrawal-grants.mjs';
import { applyEdgeRuntimeGrants } from '../../infra/windows/edge-runtime-grants.mjs';
import { menuSyncWorkerGrants } from '../../infra/windows/menu-sync-worker-grants.mjs';
import {
  SERVICE_ROLES,
  privilegeCatalog,
  serviceGrantSql,
} from '../../infra/windows/point-server-install-db.mjs';
import {
  closeCashShift,
  openCashShift,
  provisionStaff,
  readPosConfig,
} from '@pickchick/local-orders';
import { withSyncDatabases } from '../helpers/sync.mjs';
import { staffAuth } from '../helpers/orders.mjs';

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
const hasColumn = async (client) =>
  (
    await client.query(
      `SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid='local_cash_shifts'::regclass
       AND attname='final_withdrawal_minor' AND NOT attisdropped`,
    )
  ).rows[0].n === 1;

/** A closed ordinary shift and an open one on a desk of the branch (as a 032 point has them). */
async function shifts(pool, branchId) {
  const terminal = randomUUID();
  const manager = await provisionStaff(pool, branchId, {
    staff_id: randomUUID(),
    terminal_id: terminal,
    name: 'Синтетический менеджер',
    role: 'shift_manager',
  });
  const auth = staffAuth(manager);
  const open = () =>
    openCashShift(pool, branchId, auth, randomUUID(), { opening_cash_minor: '1000' });
  const first = await open();
  await closeCashShift(pool, branchId, auth, randomUUID(), first.shift_id, {
    expected_version: 1,
    counted_cash_minor: '1000',
    reason: 'Синтетика',
  });
  await open();
  return manager;
}

test('operator upgrade 032 -> 033: inspect changes nothing, apply adds the column and one runtime right, a repeat is a no-op', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pickchick-edge-032-'));
  try {
    const dir = await migrationsBefore(root, '033');
    // A candidate whose 033 bytes differ from the reviewed file.
    const foreign = join(root, 'foreign');
    await mkdir(join(foreign, 'db/edge'), { recursive: true });
    await cp(source, join(foreign, 'db/edge/migrations'), { recursive: true });
    await mkdir(join(foreign, 'infra/windows'), { recursive: true });
    await copyFile(
      join(appRoot, 'infra/windows/native-edge-backup-ledger.json'),
      join(foreign, 'infra/windows/native-edge-backup-ledger.json'),
    );
    await writeFile(
      join(foreign, 'db/edge/migrations', CASH_SHIFT_WITHDRAWAL_MIGRATION),
      '-- another 033\nSELECT 1;\n',
    );
    await withSyncDatabases(
      async (ctx) => {
        const { pool, admin, schema } = ctx.edge;
        const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
        const workerRole = 'cw_worker_' + suffix,
          runtimeRole = 'cw_runtime_' + suffix,
          password = randomBytes(24).toString('hex');
        for (const role of [workerRole, runtimeRole])
          await admin.query(
            `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
          );
        const client = await pool.connect();
        try {
          // The 032 point: menu-sync worker with station plans and register settings, runtime.
          await pool.query(
            menuSyncWorkerGrants(workerRole, schema, {
              stationPlans: true,
              registerSettings: true,
            }),
          );
          await applyEdgeRuntimeGrants(pool, runtimeRole, { schema, fulfillment: true });
          const manager = await shifts(pool, ctx.branch);
          // The runtime of this release on 032: pos/config has no withdrawal key (as before 033).
          assert.ok(
            !(
              'last_closing_balance_minor' in
              (await readPosConfig(pool, ctx.branch, staffAuth(manager)))
            ),
          );
          const options = {
            appRoot,
            branchId: ctx.branch,
            schema,
            workerRole,
            runtimeRole,
            databaseDefaultsRevoked: false,
          };
          assert.equal(await ledgerLength(client), 32);
          assert.equal(await hasColumn(client), false);
          const inspected = await cashShiftWithdrawalMigration(client, {
            ...options,
            mode: 'inspect',
          });
          assert.deepEqual(inspected, {
            mode: 'inspect',
            migration: CASH_SHIFT_WITHDRAWAL_MIGRATION,
            migrations: 32,
            applied: false,
            alreadyInstalled: false,
            runtimeRole,
            workerRole,
            shifts: 2,
            withdrawals: 0,
            dataPreserved: true,
            privilegesPreserved: true,
          });
          assert.equal(await ledgerLength(client), 32, 'rolled back');
          assert.equal(await hasColumn(client), false, 'rolled back');

          // Refusals change nothing.
          for (const [patch, message] of [
            [{ branchId: randomUUID() }, /Branch differs/],
            [{ appRoot: foreign }, /Expected the reviewed migration033 and its ledger/],
            [{ mode: 'replace' }, /Invalid mode/],
            [{ schema: 'Public' }, /Invalid identifier/],
            [
              { workerRole: 'cw_absent_' + suffix },
              /Existing restricted runtime and worker roles required/,
            ],
            [
              { runtimeRole: 'cw_absent_' + suffix },
              /Existing restricted runtime and worker roles required/,
            ],
          ])
            await assert.rejects(
              cashShiftWithdrawalMigration(client, { ...options, mode: 'apply', ...patch }),
              message,
              JSON.stringify(patch),
            );
          // A ledger that is not the reviewed 032 (here: 032 missing) is refused.
          const discounts = (
            await client.query(
              "SELECT version,checksum,scope FROM schema_migrations WHERE version LIKE '032_%'",
            )
          ).rows[0];
          await client.query('DELETE FROM schema_migrations WHERE version=$1', [discounts.version]);
          await assert.rejects(
            cashShiftWithdrawalMigration(client, { ...options, mode: 'apply' }),
            /Expected unchanged schema032 and only reviewed migration033/,
          );
          await client.query(
            'INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)',
            [discounts.version, discounts.checksum, discounts.scope],
          );
          // Another writer connected (the edge runtime) stops the step.
          const url = new URL(ctx.edge.config.databaseUrl);
          url.username = runtimeRole;
          url.password = password;
          const runtime = createPool(url.href, 1);
          try {
            await runtime.query('SELECT 1');
            await assert.rejects(
              cashShiftWithdrawalMigration(client, { ...options, mode: 'apply' }),
              /Edge services must be stopped/,
            );
          } finally {
            await runtime.end();
          }
          // The worker lost a reviewed register settings right: refused.
          await pool.query(`REVOKE INSERT ON register_settings_receipts FROM ${workerRole}`);
          await assert.rejects(
            cashShiftWithdrawalMigration(client, { ...options, mode: 'apply' }),
            /Menu sync/,
          );
          await pool.query(`GRANT INSERT ON register_settings_receipts TO ${workerRole}`);
          assert.equal(await ledgerLength(client), 32);
          assert.equal(await hasColumn(client), false);
          // The operator sees only fixed refusal texts.
          assert.equal(operatorMessage(new Error('secret detail')), '');

          const catalogBefore = await privilegeCatalog(client, schema);
          const applied = await cashShiftWithdrawalMigration(client, {
            ...options,
            mode: 'apply',
          });
          assert.deepEqual(applied, { ...inspected, mode: 'apply', migrations: 33, applied: true });
          assert.equal(await ledgerLength(client), 33);
          assert.equal(
            (
              await client.query('SELECT checksum FROM schema_migrations WHERE version=$1', [
                CASH_SHIFT_WITHDRAWAL_MIGRATION,
              ])
            ).rows[0].checksum,
            CASH_SHIFT_WITHDRAWAL_SHA256,
          );
          assert.equal(await hasColumn(client), true);
          // Exactly one privilege more: UPDATE of the new column for the runtime.
          const catalogAfter = await privilegeCatalog(client, schema);
          const added = catalogAfter.filter((row) => !catalogBefore.includes(row));
          assert.deepEqual(
            catalogBefore.filter((row) => !catalogAfter.includes(row)),
            [],
          );
          assert.equal(added.length, 1);
          for (const part of [runtimeRole, 'local_cash_shifts', 'final_withdrawal_minor'])
            assert.ok(added[0].includes(part), added[0]);
          assert.equal(
            (
              await client.query(
                "SELECT has_column_privilege($1,'local_cash_shifts','final_withdrawal_minor','UPDATE') AS ok",
                [runtimeRole],
              )
            ).rows[0].ok,
            true,
          );
          // Existing shifts keep NULL; the CHECK refuses a withdrawal on an open shift.
          assert.deepEqual(
            (
              await client.query(
                'SELECT count(*)::int AS n FROM local_cash_shifts WHERE final_withdrawal_minor IS NOT NULL',
              )
            ).rows[0].n,
            0,
          );
          await assert.rejects(
            client.query(
              "UPDATE local_cash_shifts SET final_withdrawal_minor=0 WHERE state='open'",
            ),
            { code: '23514' },
          );
          // A repeat on 033 is a verified no-op in both modes.
          for (const mode of ['inspect', 'apply'])
            assert.deepEqual(await cashShiftWithdrawalMigration(client, { ...options, mode }), {
              ...inspected,
              mode,
              migrations: 33,
              alreadyInstalled: true,
            });
          assert.deepEqual(await privilegeCatalog(client, schema), catalogAfter);
          // On 033 pos/config offers the last closing balance (the counted cash of the closed one).
          assert.equal(
            (await readPosConfig(pool, ctx.branch, staffAuth(manager))).last_closing_balance_minor,
            '1000',
          );
          // ... unless the runtime right is missing, or another role reaches the column.
          await pool.query(
            `REVOKE UPDATE(final_withdrawal_minor) ON local_cash_shifts FROM ${runtimeRole}`,
          );
          await assert.rejects(
            cashShiftWithdrawalMigration(client, { ...options, mode: 'inspect' }),
            /Cash shift withdrawal rights differ; inspect/,
          );
          await pool.query(cashShiftWithdrawalRuntimeGrantSql(runtimeRole, schema));
          await pool.query(
            `GRANT UPDATE(final_withdrawal_minor) ON local_cash_shifts TO ${workerRole}`,
          );
          await assert.rejects(
            cashShiftWithdrawalMigration(client, { ...options, mode: 'inspect' }),
            /Cash shift withdrawal rights differ; inspect/,
          );
          await pool.query(
            `REVOKE UPDATE(final_withdrawal_minor) ON local_cash_shifts FROM ${workerRole}`,
          );
          // ... or the column is not the reviewed one.
          await client.query('BEGIN');
          await client.query(
            'ALTER TABLE local_cash_shifts DROP CONSTRAINT local_cash_shift_final_withdrawal',
          );
          await client.query('COMMIT');
          await assert.rejects(
            cashShiftWithdrawalMigration(client, { ...options, mode: 'inspect' }),
            /Cash shift withdrawal column differs from the ledger/,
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

test('the grant module: one fixed entry and statement, identifiers checked', () => {
  assert.equal(
    cashShiftWithdrawalEntry('pickchick_edge_runtime'),
    'pickchick_edge_runtime|local_cash_shifts|final_withdrawal_minor|UPDATE',
  );
  assert.equal(
    cashShiftWithdrawalRuntimeGrantSql('pickchick_edge_runtime'),
    'GRANT UPDATE("final_withdrawal_minor") ON "public"."local_cash_shifts" TO "pickchick_edge_runtime";',
  );
  for (const bad of ['Runtime', 'a;b', '', undefined])
    assert.throws(() => cashShiftWithdrawalRuntimeGrantSql(bad), /Invalid/);
});

// A point installed clean at 032 (install-point-server.ps1 before 033) with the installer's roles
// and grants: the step accepts it and afterwards it is indistinguishable from a clean 033 install.
test('clean point install at 032 (installer roles and grants): inspect, apply, then equal to a clean 033 install', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pickchick-point-032-'));
  const roles = ['pickchick_edge_runtime', ...Object.values(SERVICE_ROLES)];
  let created = false;
  try {
    const dir = await migrationsBefore(root, '033');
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
    let applied032;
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
        await install(ctx, 32);
        const client = await ctx.edge.pool.connect();
        try {
          const options = {
            appRoot,
            branchId: ctx.branch,
            schema: ctx.edge.schema,
            databaseDefaultsRevoked: false,
          };
          // The CLI defaults: pickchick_edge_runtime and pickchick_menu_sync.
          const inspected = await cashShiftWithdrawalMigration(client, {
            ...options,
            mode: 'inspect',
          });
          assert.deepEqual(
            [inspected.migrations, inspected.applied, inspected.alreadyInstalled],
            [32, false, false],
          );
          assert.deepEqual(
            [inspected.runtimeRole, inspected.workerRole],
            ['pickchick_edge_runtime', 'pickchick_menu_sync'],
          );
          const applied = await cashShiftWithdrawalMigration(client, {
            ...options,
            mode: 'apply',
          });
          assert.deepEqual([applied.migrations, applied.applied], [33, true]);
          assert.equal(
            (await cashShiftWithdrawalMigration(client, { ...options, mode: 'inspect' }))
              .alreadyInstalled,
            true,
          );
          applied032 = await relationRows(client, ctx.edge.schema);
        } finally {
          client.release();
        }
      },
      { edgeMigrationDirectory: dir },
    );
    // A clean install at 033 (the installer before 034); head moved on to 034 (Wolt).
    const dir033 = await migrationsBefore(root, '034');
    await withSyncDatabases(
      async (ctx) => {
        await install(ctx, 33);
        const client = await ctx.edge.pool.connect();
        try {
          // A clean 033 install is already what the step leaves: a verified no-op.
          const fresh = await cashShiftWithdrawalMigration(client, {
            mode: 'inspect',
            appRoot,
            branchId: ctx.branch,
            schema: ctx.edge.schema,
            databaseDefaultsRevoked: false,
          });
          assert.equal(fresh.alreadyInstalled, true);
          assert.deepEqual(await relationRows(client, ctx.edge.schema), applied032);
        } finally {
          client.release();
        }
      },
      { edgeMigrationDirectory: dir033 },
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
