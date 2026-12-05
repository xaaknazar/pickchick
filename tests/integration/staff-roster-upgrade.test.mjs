// Staff roster (docs/operations/backoffice-staff.md «Действующая точка: 034 -> 035»): the guarded
// edge step 034 -> 035 on a real 034 edge with the installed menu-sync worker and runtime roles,
// staff, PINs and a cash shift. inspect changes nothing; apply adds the reviewed 035 (five tables,
// two trigger guards, the owner-rights staff_roster_apply without PUBLIC EXECUTE), the worker's
// roster rights with EXECUTE on that function and the runtime's read of the PIN key, and keeps
// every other row and privilege; a repeat on 035 is a verified no-op; refusals change nothing. A
// clean install at 034 upgraded by the step equals a clean install at 035. Synthetic data only.
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPool } from '@pickchick/database';
import { loadConfig } from '@pickchick/platform';
import { applyStaffRoster, hashJson } from '@pickchick/menu-sync';
import { loginStaffPin, openCashShift, provisionStaff, setStaffPin } from '@pickchick/local-orders';
import {
  STAFF_ROSTER_FUNCTIONS,
  STAFF_ROSTER_MIGRATION,
  STAFF_ROSTER_SHA256,
  STAFF_ROSTER_TABLES,
  operatorMessage,
  staffRosterMigration,
} from '../../infra/windows/staff-roster-upgrade-db.mjs';
import { applyEdgeRuntimeGrants } from '../../infra/windows/edge-runtime-grants.mjs';
import { menuSyncWorkerGrants } from '../../infra/windows/menu-sync-worker-grants.mjs';
import {
  SERVICE_ROLES,
  privilegeCatalog,
  serviceGrantSql,
} from '../../infra/windows/point-server-install-db.mjs';
import { edgeStaffId } from '../../scripts/edge-staff-id.mjs';
import { withSyncDatabases } from '../helpers/sync.mjs';
import { staffAuth } from '../helpers/orders.mjs';

const source = fileURLToPath(new URL('../../db/edge/migrations/', import.meta.url));
const appRoot = fileURLToPath(new URL('../../', import.meta.url));
const PIN_KEY = randomBytes(32).toString('hex');
const ledgerLength = async (client) =>
  (await client.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n;
const migrationsBefore = async (root, prefix) => {
  const dir = join(root, 'migrations-' + prefix);
  await mkdir(dir);
  for (const name of (await readdir(source)).filter((n) => n.endsWith('.sql') && n < prefix))
    await copyFile(join(source, name), join(dir, name));
  return dir;
};
/** Staff, PINs and sessions as text rows (no secrets printed; compared only). */
const staffState = async (client) => ({
  staff: (await client.query('SELECT id,name,role,active FROM local_staff ORDER BY id')).rows,
  pins: (await client.query('SELECT staff_id,login FROM local_staff_pins ORDER BY staff_id')).rows,
  sessions: Number(
    (await client.query('SELECT count(*) FROM staff_sessions WHERE NOT revoked')).rows[0].count,
  ),
});
/** The 035 objects as text: tables and functions with their kind (no OIDs, no schema). */
const rosterObjects = async (client, schema) => ({
  tables: (
    await client.query(
      `SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename LIKE 'staff\\_roster\\_%'
        ORDER BY 1`,
      [schema],
    )
  ).rows.map((r) => r.tablename),
  functions: (
    await client.query(
      `SELECT p.oid::regprocedure::text AS f FROM pg_proc p WHERE p.pronamespace=$1::regnamespace
          AND p.proname LIKE '%staff\\_roster%' ORDER BY 1`,
      [schema],
    )
  ).rows.map((r) => r.f),
});
function cloudPin(pin) {
  const salt = randomBytes(32).toString('hex');
  return {
    algorithm: 'scrypt-v1',
    login: createHmac('sha256', PIN_KEY).update(pin).digest('hex'),
    salt,
    verifier: scryptSync('PickChick-PIN:' + pin, Buffer.from(salt, 'hex'), 32, {
      N: 32768,
      r: 8,
      p: 3,
      maxmem: 64 * 1024 * 1024,
    }).toString('hex'),
  };
}

test('operator upgrade 034 -> 035: inspect changes nothing, apply adds the roster objects and rights, a repeat is a no-op', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pickchick-edge-034-'));
  try {
    const dir = await migrationsBefore(root, '035');
    // A candidate whose 035 bytes differ from the reviewed file.
    const foreign = join(root, 'foreign');
    await mkdir(join(foreign, 'db/edge'), { recursive: true });
    await cp(source, join(foreign, 'db/edge/migrations'), { recursive: true });
    await mkdir(join(foreign, 'infra/windows'), { recursive: true });
    await copyFile(
      join(appRoot, 'infra/windows/native-edge-backup-ledger.json'),
      join(foreign, 'infra/windows/native-edge-backup-ledger.json'),
    );
    await writeFile(
      join(foreign, 'db/edge/migrations', STAFF_ROSTER_MIGRATION),
      '-- another 035\nSELECT 1;\n',
    );
    await withSyncDatabases(
      async (ctx) => {
        const { pool, admin, schema } = ctx.edge;
        const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
        const workerRole = 'sr_worker_' + suffix,
          runtimeRole = 'sr_runtime_' + suffix,
          password = randomBytes(24).toString('hex');
        for (const role of [workerRole, runtimeRole])
          await admin.query(
            `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
          );
        const client = await pool.connect();
        try {
          // The 034 point: menu-sync worker with station plans and register settings, runtime;
          // a manager with a script PIN and an open shift, a cashier without a PIN.
          await pool.query(
            menuSyncWorkerGrants(workerRole, schema, {
              stationPlans: true,
              registerSettings: true,
            }),
          );
          await applyEdgeRuntimeGrants(pool, runtimeRole, { schema, fulfillment: true });
          const employee = randomUUID();
          const manager = await provisionStaff(pool, ctx.branch, {
            staff_id: edgeStaffId(employee, 'shift_manager'),
            terminal_id: randomUUID(),
            name: 'Синтетический менеджер',
            role: 'shift_manager',
          });
          await openCashShift(pool, ctx.branch, staffAuth(manager), randomUUID(), {
            opening_cash_minor: '1000',
          });
          // The script PIN ends the bootstrap session (as staff-pin-setup.mjs on a point).
          await setStaffPin(pool, ctx.branch, staffAuth(manager), '4821');
          await provisionStaff(pool, ctx.branch, {
            staff_id: randomUUID(),
            terminal_id: randomUUID(),
            name: 'Синтетический кассир',
            role: 'cashier',
          });
          const options = {
            appRoot,
            branchId: ctx.branch,
            schema,
            workerRole,
            runtimeRole,
            databaseDefaultsRevoked: false,
          };
          assert.equal(await ledgerLength(client), 34);
          const state034 = await staffState(client);
          const catalog034 = await privilegeCatalog(client, schema);
          assert.deepEqual(await rosterObjects(client, schema), { tables: [], functions: [] });
          const inspected = await staffRosterMigration(client, { ...options, mode: 'inspect' });
          assert.deepEqual(inspected, {
            mode: 'inspect',
            migration: STAFF_ROSTER_MIGRATION,
            migrations: 34,
            applied: false,
            alreadyInstalled: false,
            workerRole,
            runtimeRole,
            rosterVersions: 0,
            staffAccounts: 2,
            dataPreserved: true,
            privilegesPreserved: true,
          });
          assert.equal(await ledgerLength(client), 34, 'rolled back');
          assert.deepEqual(await rosterObjects(client, schema), { tables: [], functions: [] });
          assert.deepEqual(await privilegeCatalog(client, schema), catalog034, 'rolled back');

          // Refusals change nothing.
          for (const [patch, message] of [
            [{ branchId: randomUUID() }, /Branch differs/],
            [{ appRoot: foreign }, /Expected the reviewed migration035 and its ledger/],
            [{ mode: 'replace' }, /Invalid mode/],
            [{ schema: 'Public' }, /Invalid identifier/],
            [
              { workerRole: 'sr_absent_' + suffix },
              /Existing restricted worker and runtime roles required/,
            ],
            [
              { runtimeRole: 'sr_absent_' + suffix },
              /Existing restricted worker and runtime roles required/,
            ],
          ])
            await assert.rejects(
              staffRosterMigration(client, { ...options, mode: 'apply', ...patch }),
              message,
              JSON.stringify(patch),
            );
          // A ledger that is not the reviewed 034 (here: 034 missing) is refused.
          const wolt = (
            await client.query(
              "SELECT version,checksum,scope FROM schema_migrations WHERE version LIKE '034_%'",
            )
          ).rows[0];
          await client.query('DELETE FROM schema_migrations WHERE version=$1', [wolt.version]);
          await assert.rejects(
            staffRosterMigration(client, { ...options, mode: 'apply' }),
            /Expected unchanged schema034 and only reviewed migration035/,
          );
          await client.query(
            'INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)',
            [wolt.version, wolt.checksum, wolt.scope],
          );
          // A roster table that already exists on 034 is not the reviewed schema.
          await client.query('CREATE TABLE staff_roster_active (branch_id uuid)');
          await assert.rejects(
            staffRosterMigration(client, { ...options, mode: 'inspect' }),
            /Staff roster objects differ from the ledger/,
          );
          await client.query('DROP TABLE staff_roster_active');
          // Another writer connected (the edge runtime) stops the step.
          const url = new URL(ctx.edge.config.databaseUrl);
          url.username = runtimeRole;
          url.password = password;
          const runtime = createPool(url.href, 1);
          try {
            await runtime.query('SELECT 1');
            await assert.rejects(
              staffRosterMigration(client, { ...options, mode: 'apply' }),
              /Edge services must be stopped/,
            );
          } finally {
            await runtime.end();
          }
          // The worker lost a reviewed register settings right: refused.
          await pool.query(`REVOKE INSERT ON register_settings_receipts FROM ${workerRole}`);
          await assert.rejects(
            staffRosterMigration(client, { ...options, mode: 'apply' }),
            /Menu sync/,
          );
          await pool.query(`GRANT INSERT ON register_settings_receipts TO ${workerRole}`);
          assert.equal(await ledgerLength(client), 34);
          assert.deepEqual(await staffState(client), state034);
          // The operator sees only fixed refusal texts.
          assert.equal(operatorMessage(new Error('secret detail')), '');
          assert.equal(
            operatorMessage(Object.assign(new Error('Branch differs'), { refusal: true })),
            'Branch differs',
          );

          const applied = await staffRosterMigration(client, { ...options, mode: 'apply' });
          assert.deepEqual(applied, { ...inspected, mode: 'apply', migrations: 35, applied: true });
          assert.equal(await ledgerLength(client), 35);
          assert.equal(
            (
              await client.query('SELECT checksum FROM schema_migrations WHERE version=$1', [
                STAFF_ROSTER_MIGRATION,
              ])
            ).rows[0].checksum,
            STAFF_ROSTER_SHA256,
          );
          assert.deepEqual(await rosterObjects(client, schema), {
            tables: [...STAFF_ROSTER_TABLES],
            functions: [...STAFF_ROSTER_FUNCTIONS].sort(),
          });
          // Accounts, PINs and sessions unchanged; privileges = 034 + exactly the reviewed ones.
          assert.deepEqual(await staffState(client), state034);
          const catalog035 = await privilegeCatalog(client, schema);
          assert.deepEqual(
            catalog034.filter((row) => !catalog035.includes(row)),
            [],
            'nothing removed',
          );
          const owner = (await client.query('SELECT current_user::text AS u')).rows[0].u;
          const addedRows = catalog035
            .filter((row) => !catalog034.includes(row))
            .filter((row) => !row.includes(`|owner=${owner}|${owner}|`))
            .filter((row) => !row.includes(`|${owner}|`))
            .filter((row) => !/^function\|guard_staff_roster_\w+\(\)\|.*\|PUBLIC\|/.test(row));
          assert.deepEqual(
            addedRows.map((row) => row.replace(/\|grant=f$/, '')).sort(),
            [
              `column|staff_roster_receipts.reported_at|${workerRole}|UPDATE`,
              `function|staff_roster_apply(jsonb,text,text)|owner=${owner}|secdef=t|${workerRole}|EXECUTE`,
              `relation|staff_roster_active|r|owner=${owner}|${workerRole}|SELECT`,
              `relation|staff_roster_pin_keys|r|owner=${owner}|${runtimeRole}|SELECT`,
              `relation|staff_roster_receipts|r|owner=${owner}|${workerRole}|SELECT`,
            ].sort(),
          );
          assert.ok(
            !catalog035.some(
              (row) => row.startsWith('function|staff_roster_apply(') && /\|PUBLIC\|/.test(row),
            ),
            'no PUBLIC EXECUTE on the apply function',
          );
          // A repeat on 035 is a verified no-op in both modes.
          for (const mode of ['inspect', 'apply'])
            assert.deepEqual(await staffRosterMigration(client, { ...options, mode }), {
              ...inspected,
              mode,
              migrations: 35,
              alreadyInstalled: true,
            });

          // The worker applies a first roster through the function: the manager keeps his script
          // PIN (local key) and the cashier from the cabinet logs in with the cloud PIN.
          const workerUrl = new URL(ctx.edge.config.databaseUrl);
          workerUrl.username = workerRole;
          workerUrl.password = password;
          const worker = createPool(workerUrl.href, 1);
          try {
            await worker.query(`SET search_path TO ${schema}`);
            const cashier = randomUUID();
            const value = {
              schema_version: 1,
              roster_id: randomUUID(),
              branch_id: ctx.branch,
              version: 1,
              created_at: '2026-12-05T10:00:00.000Z',
              pin_key: PIN_KEY,
              staff: [
                {
                  edge_staff_id: manager.staff_id,
                  employee_id: employee,
                  name: 'Синтетический менеджер',
                  role: 'shift_manager',
                  pin: null,
                },
                {
                  edge_staff_id: edgeStaffId(cashier, 'cashier'),
                  employee_id: cashier,
                  name: 'Кассир из кабинета',
                  role: 'cashier',
                  pin: cloudPin('7305'),
                },
              ],
            };
            const result = await applyStaffRoster(worker, ctx.branch, {
              roster: value,
              checksum: hashJson(value),
            });
            assert.equal(result.result, 'applied');
          } finally {
            await worker.end();
          }
          const terminal = async () => {
            const id = randomUUID();
            await pool.query('INSERT INTO local_terminals(id,branch_id) VALUES($1,$2)', [
              id,
              ctx.branch,
            ]);
            return id;
          };
          assert.equal(
            (await loginStaffPin(pool, ctx.branch, { pin: '4821', terminal_id: await terminal() }))
              .staff_id,
            manager.staff_id,
          );
          assert.equal(
            (await loginStaffPin(pool, ctx.branch, { pin: '7305', terminal_id: await terminal() }))
              .role,
            'cashier',
          );
          // With a roster version the step is still a verified no-op.
          assert.deepEqual(await staffRosterMigration(client, { ...options, mode: 'inspect' }), {
            ...inspected,
            migrations: 35,
            alreadyInstalled: true,
            rosterVersions: 1,
            staffAccounts: 3,
          });
          // A 035 point where another role reaches the apply function is refused.
          await client.query(
            `GRANT EXECUTE ON FUNCTION staff_roster_apply(jsonb,text,text) TO ${runtimeRole}`,
          );
          await assert.rejects(
            staffRosterMigration(client, { ...options, mode: 'inspect' }),
            /Staff roster rights differ; inspect/,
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

// A point installed clean at 034 (install-point-server.ps1 before 035) with the installer's roles
// and grants: the step accepts it and afterwards it is indistinguishable from a clean 035 install.
test('clean point install at 034 (installer roles and grants): inspect, apply, then equal to a clean 035 install', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pickchick-point-034-'));
  const roles = ['pickchick_edge_runtime', ...Object.values(SERVICE_ROLES)];
  let created = false;
  try {
    const dir = await migrationsBefore(root, '035');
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
      objects: await rosterObjects(client, schema),
      config: (
        await client.query(
          `SELECT proconfig FROM pg_proc WHERE oid=to_regprocedure('staff_roster_apply(jsonb,text,text)')`,
        )
      ).rows,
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
        await install(ctx, 34);
        const client = await ctx.edge.pool.connect();
        try {
          const options = {
            appRoot,
            branchId: ctx.branch,
            schema: ctx.edge.schema,
            databaseDefaultsRevoked: false,
          };
          // The CLI defaults: pickchick_edge_runtime and pickchick_menu_sync.
          const inspected = await staffRosterMigration(client, { ...options, mode: 'inspect' });
          assert.deepEqual(
            [inspected.migrations, inspected.applied, inspected.alreadyInstalled],
            [34, false, false],
          );
          assert.deepEqual(
            [inspected.runtimeRole, inspected.workerRole],
            ['pickchick_edge_runtime', 'pickchick_menu_sync'],
          );
          const applied = await staffRosterMigration(client, { ...options, mode: 'apply' });
          assert.deepEqual([applied.migrations, applied.applied], [35, true]);
          assert.equal(
            (await staffRosterMigration(client, { ...options, mode: 'inspect' })).alreadyInstalled,
            true,
          );
          upgraded = await state(client, ctx.edge.schema);
        } finally {
          client.release();
        }
      },
      { edgeMigrationDirectory: dir },
    );
    // A clean install at 035 (the installer of the staff roster release; 036 follows with its own
    // step).
    const dir035 = await migrationsBefore(root, '036');
    await withSyncDatabases(
      async (ctx) => {
        await install(ctx, 35);
        const client = await ctx.edge.pool.connect();
        try {
          const fresh = await staffRosterMigration(client, {
            mode: 'inspect',
            appRoot,
            branchId: ctx.branch,
            schema: ctx.edge.schema,
            databaseDefaultsRevoked: false,
          });
          assert.equal(fresh.alreadyInstalled, true);
          const clean = await state(client, ctx.edge.schema);
          // The pinned search_path names the schema of each test database.
          assert.deepEqual(clean.config, [
            { proconfig: [`search_path=pg_catalog, ${ctx.edge.schema}, pg_temp`] },
          ]);
          assert.deepEqual(
            { ...clean, config: null },
            {
              ...upgraded,
              config: null,
            },
          );
        } finally {
          client.release();
        }
      },
      { edgeMigrationDirectory: dir035 },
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
