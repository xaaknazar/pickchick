// Wolt (docs/operations/backoffice-wolt.md «Действующая точка: 033 -> 034»): the guarded edge step
// 033 -> 034 on a real 033 edge with the installed menu-sync worker and runtime roles and a sale
// history. inspect changes nothing; apply adds the reviewed 034 (the Glovo CHECKs widened to Wolt,
// the hall rule of pos_sale_assert_complete with aggregator_wolt and nothing else) and one
// DISABLED aggregator_wolt row per branch, and keeps every other row and every privilege; a repeat
// on 034 is a verified no-op; refusals change nothing. A clean install at 033 upgraded by the step
// equals a clean install at 034.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPool, transaction } from '@pickchick/database';
import { loadConfig } from '@pickchick/platform';
import {
  HALL_CHECK_033,
  HALL_CHECK_034,
  WOLT_CHECKS,
  WOLT_MIGRATION,
  WOLT_SHA256,
  operatorMessage,
  woltMigration,
} from '../../infra/windows/wolt-upgrade-db.mjs';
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
const methodRows = async (client) =>
  (
    await client.query(
      'SELECT code,enabled,requires_approval,allow_in_mix,fiscal_policy FROM pos_payment_methods ORDER BY code',
    )
  ).rows;
/** Every CHECK and function of the schema as text, by table and name (no OIDs, no schema). */
const definitions = async (client, schema) => ({
  checks: (
    await client.query(
      `SELECT c.relname||'|'||k.conname||'|'||pg_get_constraintdef(k.oid) AS d FROM pg_constraint k
         JOIN pg_class c ON c.oid=k.conrelid WHERE c.relnamespace=$1::regnamespace AND k.contype='c'
        ORDER BY 1`,
      [schema],
    )
  ).rows.map((r) => r.d),
  functions: (
    await client.query(
      `SELECT p.proname||'('||pg_get_function_identity_arguments(p.oid)||')|'||p.prosrc AS d
         FROM pg_proc p WHERE p.pronamespace=$1::regnamespace ORDER BY 1`,
      [schema],
    )
  ).rows.map((r) => r.d),
});
const assertSource = async (client) =>
  (
    await client.query(
      "SELECT prosrc FROM pg_proc WHERE oid=to_regprocedure('pos_sale_assert_complete(uuid,uuid)')",
    )
  ).rows[0].prosrc;
async function setMethod(pool, branch, method, change) {
  await transaction(pool, async (client) => {
    const old = (
      await client.query(
        'SELECT enabled,fiscal_policy FROM pos_payment_methods WHERE branch_id=$1 AND code=$2 FOR UPDATE',
        [branch, method],
      )
    ).rows[0];
    const next = { ...old, ...change };
    await client.query(
      `INSERT INTO pos_sales_setting_changes(change_id,branch_id,subject,before,after,actor,reason)
       VALUES($1,$2,$3,$4,$5,'operator','Синтетическая настройка')`,
      [randomUUID(), branch, method, old, next],
    );
    await client.query(
      'UPDATE pos_payment_methods SET enabled=$3,fiscal_policy=$4 WHERE branch_id=$1 AND code=$2',
      [branch, method, next.enabled, next.fiscal_policy],
    );
  });
}

/** A closed shift and an open one on a desk of the branch (as a 033 point has them). */
async function shifts(pool, branchId) {
  const manager = await provisionStaff(pool, branchId, {
    staff_id: randomUUID(),
    terminal_id: randomUUID(),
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

test('operator upgrade 033 -> 034: inspect changes nothing, apply widens the checks and adds the disabled Wolt row, a repeat is a no-op', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pickchick-edge-033-'));
  try {
    const dir = await migrationsBefore(root, '034');
    // A candidate whose 034 bytes differ from the reviewed file.
    const foreign = join(root, 'foreign');
    await mkdir(join(foreign, 'db/edge'), { recursive: true });
    await cp(source, join(foreign, 'db/edge/migrations'), { recursive: true });
    await mkdir(join(foreign, 'infra/windows'), { recursive: true });
    await copyFile(
      join(appRoot, 'infra/windows/native-edge-backup-ledger.json'),
      join(foreign, 'infra/windows/native-edge-backup-ledger.json'),
    );
    await writeFile(
      join(foreign, 'db/edge/migrations', WOLT_MIGRATION),
      '-- another 034\nSELECT 1;\n',
    );
    await withSyncDatabases(
      async (ctx) => {
        const { pool, admin, schema } = ctx.edge;
        const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
        const workerRole = 'wo_worker_' + suffix,
          runtimeRole = 'wo_runtime_' + suffix,
          password = randomBytes(24).toString('hex');
        for (const role of [workerRole, runtimeRole])
          await admin.query(
            `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
          );
        const client = await pool.connect();
        try {
          // The 033 point: menu-sync worker with station plans and register settings, runtime.
          await pool.query(
            menuSyncWorkerGrants(workerRole, schema, {
              stationPlans: true,
              registerSettings: true,
            }),
          );
          await applyEdgeRuntimeGrants(pool, runtimeRole, { schema, fulfillment: true });
          const manager = await shifts(pool, ctx.branch);
          await setMethod(pool, ctx.branch, 'aggregator_glovo', { enabled: true });
          // The runtime of this release on 033: pos/config as before (eight methods, three channels).
          const old = await readPosConfig(pool, ctx.branch, staffAuth(manager));
          assert.equal(old.methods.length, 8);
          assert.deepEqual(
            old.channels.map((c) => c.code),
            ['hall', 'yandex_eda', 'glovo'],
          );
          const options = {
            appRoot,
            branchId: ctx.branch,
            schema,
            workerRole,
            runtimeRole,
            databaseDefaultsRevoked: false,
          };
          assert.equal(await ledgerLength(client), 33);
          const methods033 = await methodRows(client);
          const definitions033 = await definitions(client, schema);
          const inspected = await woltMigration(client, { ...options, mode: 'inspect' });
          assert.deepEqual(inspected, {
            mode: 'inspect',
            migration: WOLT_MIGRATION,
            migrations: 33,
            applied: false,
            alreadyInstalled: false,
            runtimeRole,
            workerRole,
            woltEnabled: false,
            dataPreserved: true,
            privilegesPreserved: true,
          });
          assert.equal(await ledgerLength(client), 33, 'rolled back');
          assert.deepEqual(await methodRows(client), methods033, 'rolled back');
          assert.deepEqual(await definitions(client, schema), definitions033, 'rolled back');

          // Refusals change nothing.
          for (const [patch, message] of [
            [{ branchId: randomUUID() }, /Branch differs/],
            [{ appRoot: foreign }, /Expected the reviewed migration034 and its ledger/],
            [{ mode: 'replace' }, /Invalid mode/],
            [{ schema: 'Public' }, /Invalid identifier/],
            [
              { workerRole: 'wo_absent_' + suffix },
              /Existing restricted runtime and worker roles required/,
            ],
            [
              { runtimeRole: 'wo_absent_' + suffix },
              /Existing restricted runtime and worker roles required/,
            ],
          ])
            await assert.rejects(
              woltMigration(client, { ...options, mode: 'apply', ...patch }),
              message,
              JSON.stringify(patch),
            );
          // A ledger that is not the reviewed 033 (here: 033 missing) is refused.
          const withdrawal = (
            await client.query(
              "SELECT version,checksum,scope FROM schema_migrations WHERE version LIKE '033_%'",
            )
          ).rows[0];
          await client.query('DELETE FROM schema_migrations WHERE version=$1', [
            withdrawal.version,
          ]);
          await assert.rejects(
            woltMigration(client, { ...options, mode: 'apply' }),
            /Expected unchanged schema033 and only reviewed migration034/,
          );
          await client.query(
            'INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)',
            [withdrawal.version, withdrawal.checksum, withdrawal.scope],
          );
          // A CHECK that already names Wolt is not the reviewed 033 schema.
          const [table, name] = WOLT_CHECKS.at(-1);
          const original = (
            await client.query(
              `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid=$1::regclass AND conname=$2`,
              [table, name],
            )
          ).rows[0].d;
          await client.query(
            `ALTER TABLE ${table} DROP CONSTRAINT ${name}, ADD CONSTRAINT ${name} CHECK (provider IN ('yandex_eda','glovo','other','wolt'))`,
          );
          await assert.rejects(
            woltMigration(client, { ...options, mode: 'inspect' }),
            /Wolt checks or functions differ from the ledger/,
          );
          await client.query(
            `ALTER TABLE ${table} DROP CONSTRAINT ${name}, ADD CONSTRAINT ${name} ${original}`,
          );
          assert.deepEqual(await definitions(client, schema), definitions033);
          // Another writer connected (the edge runtime) stops the step.
          const url = new URL(ctx.edge.config.databaseUrl);
          url.username = runtimeRole;
          url.password = password;
          const runtime = createPool(url.href, 1);
          try {
            await runtime.query('SELECT 1');
            await assert.rejects(
              woltMigration(client, { ...options, mode: 'apply' }),
              /Edge services must be stopped/,
            );
          } finally {
            await runtime.end();
          }
          // The worker lost a reviewed register settings right: refused.
          await pool.query(`REVOKE INSERT ON register_settings_receipts FROM ${workerRole}`);
          await assert.rejects(woltMigration(client, { ...options, mode: 'apply' }), /Menu sync/);
          await pool.query(`GRANT INSERT ON register_settings_receipts TO ${workerRole}`);
          assert.equal(await ledgerLength(client), 33);
          assert.deepEqual(await methodRows(client), methods033);
          // The operator sees only fixed refusal texts.
          assert.equal(operatorMessage(new Error('secret detail')), '');

          const catalogBefore = await privilegeCatalog(client, schema);
          const applied = await woltMigration(client, { ...options, mode: 'apply' });
          assert.deepEqual(applied, { ...inspected, mode: 'apply', migrations: 34, applied: true });
          assert.equal(await ledgerLength(client), 34);
          assert.equal(
            (
              await client.query('SELECT checksum FROM schema_migrations WHERE version=$1', [
                WOLT_MIGRATION,
              ])
            ).rows[0].checksum,
            WOLT_SHA256,
          );
          // No privilege added or removed; the eight rows unchanged, one disabled Wolt row more.
          assert.deepEqual(await privilegeCatalog(client, schema), catalogBefore);
          assert.deepEqual(
            await methodRows(client),
            [
              ...methods033,
              {
                code: 'aggregator_wolt',
                enabled: false,
                requires_approval: false,
                allow_in_mix: false,
                fiscal_policy: 'not_required',
              },
            ].sort((a, b) => a.code.localeCompare(b.code)),
          );
          // Exactly the reviewed definitions changed: the Wolt CHECKs, the register settings schema
          // pin, the seed and the hall line of the sale rule.
          const definitions034 = await definitions(client, schema);
          const changed = definitions034.checks.filter((d) => !definitions033.checks.includes(d));
          assert.deepEqual(
            changed.map((d) => d.split('|').slice(0, 2).join('|')).sort(),
            [
              ...WOLT_CHECKS,
              ['register_settings_snapshots', 'register_settings_snapshots_schema_version_check'],
            ]
              .map((pair) => pair.join('|'))
              .sort(),
          );
          assert.equal(definitions034.checks.length, definitions033.checks.length);
          assert.deepEqual(
            definitions034.functions
              .filter((d) => !definitions033.functions.includes(d))
              .map((d) => d.split('(')[0]),
            ['pos_payment_method_seed', 'pos_sale_assert_complete'],
          );
          assert.equal(definitions034.functions.length, definitions033.functions.length);
          const sale034 = await assertSource(client);
          assert.ok(sale034.includes(HALL_CHECK_034));
          assert.equal(
            sale034,
            definitions033.functions
              .find((d) => d.startsWith('pos_sale_assert_complete('))
              .split('|')
              .slice(1)
              .join('|')
              .replace(HALL_CHECK_033, HALL_CHECK_034),
          );
          // A repeat on 034 is a verified no-op in both modes.
          for (const mode of ['inspect', 'apply'])
            assert.deepEqual(await woltMigration(client, { ...options, mode }), {
              ...inspected,
              mode,
              migrations: 34,
              alreadyInstalled: true,
            });
          // On 034 pos/config lists the Wolt method and channel, both off.
          const config = await readPosConfig(pool, ctx.branch, staffAuth(manager));
          assert.deepEqual(config.methods.at(-1).code, 'aggregator_wolt');
          assert.equal(config.methods.at(-1).enabled, false);
          assert.deepEqual(config.channels.at(-1), { code: 'wolt', enabled: false });
          // The owner switches Wolt on (an audited change): still a no-op, reported as enabled.
          await setMethod(pool, ctx.branch, 'aggregator_wolt', { enabled: true });
          assert.deepEqual(await woltMigration(client, { ...options, mode: 'inspect' }), {
            ...inspected,
            migrations: 34,
            alreadyInstalled: true,
            woltEnabled: true,
          });
          // A 034 point whose rule differs from the reviewed one is refused.
          await client.query(
            `ALTER TABLE ${table} DROP CONSTRAINT ${name}, ADD CONSTRAINT ${name} CHECK (provider IN ('yandex_eda','glovo','other'))`,
          );
          await assert.rejects(
            woltMigration(client, { ...options, mode: 'inspect' }),
            /Wolt checks or functions differ from the ledger/,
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

// A point installed clean at 033 (install-point-server.ps1 before 034) with the installer's roles
// and grants: the step accepts it and afterwards it is indistinguishable from a clean 034 install.
test('clean point install at 033 (installer roles and grants): inspect, apply, then equal to a clean 034 install', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pickchick-point-033-'));
  const roles = ['pickchick_edge_runtime', ...Object.values(SERVICE_ROLES)];
  let created = false;
  try {
    const dir = await migrationsBefore(root, '034');
    const install = async (ctx, head) => {
      const { pool, schema } = ctx.edge;
      await applyEdgeRuntimeGrants(pool, 'pickchick_edge_runtime', {
        schema,
        fulfillment: true,
        cloudLink: true,
      });
      await pool.query(serviceGrantSql(schema, { head }));
    };
    const state = async (client, schema) => ({
      privileges: (await privilegeCatalog(client, schema)).filter((row) =>
        /^(relation|column|function)\|/.test(row),
      ),
      definitions: await definitions(client, schema),
      methods: await methodRows(client),
    });
    let upgraded;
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
        await install(ctx, 33);
        const client = await ctx.edge.pool.connect();
        try {
          const options = {
            appRoot,
            branchId: ctx.branch,
            schema: ctx.edge.schema,
            databaseDefaultsRevoked: false,
          };
          // The CLI defaults: pickchick_edge_runtime and pickchick_menu_sync.
          const inspected = await woltMigration(client, { ...options, mode: 'inspect' });
          assert.deepEqual(
            [inspected.migrations, inspected.applied, inspected.alreadyInstalled],
            [33, false, false],
          );
          assert.deepEqual(
            [inspected.runtimeRole, inspected.workerRole],
            ['pickchick_edge_runtime', 'pickchick_menu_sync'],
          );
          const applied = await woltMigration(client, { ...options, mode: 'apply' });
          assert.deepEqual([applied.migrations, applied.applied], [34, true]);
          assert.equal(
            (await woltMigration(client, { ...options, mode: 'inspect' })).alreadyInstalled,
            true,
          );
          upgraded = await state(client, ctx.edge.schema);
        } finally {
          client.release();
        }
      },
      { edgeMigrationDirectory: dir },
    );
    // A clean install at 034 (the installer of the Wolt release; 035 follows with its own step).
    const dir034 = await migrationsBefore(root, '035');
    await withSyncDatabases(
      async (ctx) => {
        await install(ctx, 34);
        const client = await ctx.edge.pool.connect();
        try {
          const fresh = await woltMigration(client, {
            mode: 'inspect',
            appRoot,
            branchId: ctx.branch,
            schema: ctx.edge.schema,
            databaseDefaultsRevoked: false,
          });
          assert.equal(fresh.alreadyInstalled, true);
          assert.deepEqual(await state(client, ctx.edge.schema), upgraded);
        } finally {
          client.release();
        }
      },
      { edgeMigrationDirectory: dir034 },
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
