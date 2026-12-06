// «Явки с кассы» (docs/operations/backoffice-staff.md «Действующая точка: 035 -> 036»): the guarded
// edge step 035 -> 036 on a real 035 edge with the installed runtime role, staff, an open cash
// shift and a posSales event. inspect changes nothing; apply adds the reviewed 036 (two tables, two
// invoker trigger guards, the wider pos_sale_outbox kind CHECK) and the runtime's rights on the new
// tables, and keeps every other row and privilege; a repeat on 036 is a verified no-op; refusals
// change nothing. A clean install at 035 upgraded by the step equals a clean install at 036.
// Synthetic data only.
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
  closePersonalShift,
  currentPersonalShift,
  openCashShift,
  openPersonalShift,
  provisionStaff,
} from '@pickchick/local-orders';
import {
  OUTBOX_KINDS,
  PERSONAL_SHIFTS_FUNCTIONS,
  PERSONAL_SHIFTS_MIGRATION,
  PERSONAL_SHIFTS_SHA256,
  PERSONAL_SHIFTS_TABLES,
  operatorMessage,
  personalShiftsMigration,
} from '../../infra/windows/personal-shifts-upgrade-db.mjs';
import { applyEdgeRuntimeGrants } from '../../infra/windows/edge-runtime-grants.mjs';
import {
  SERVICE_ROLES,
  privilegeCatalog,
  serviceGrantSql,
} from '../../infra/windows/point-server-install-db.mjs';
import { withSyncDatabases } from '../helpers/sync.mjs';
import { staffAuth } from '../helpers/orders.mjs';

const source = fileURLToPath(new URL('../../db/edge/migrations/', import.meta.url));
const appRoot = fileURLToPath(new URL('../../', import.meta.url));
const code = (expected) => (error) => error.code === expected;
const ledgerLength = async (client) =>
  (await client.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n;
const migrationsBefore = async (root, prefix) => {
  const dir = join(root, 'migrations-' + prefix);
  await mkdir(dir);
  for (const name of (await readdir(source)).filter((n) => n.endsWith('.sql') && n < prefix))
    await copyFile(join(source, name), join(dir, name));
  return dir;
};
/** The 036 objects as text: tables, functions and the outbox kind CHECK (no OIDs, no schema). */
const shiftObjects = async (client, schema) => ({
  tables: (
    await client.query(
      `SELECT tablename FROM pg_tables WHERE schemaname=$1
          AND tablename IN ('local_personal_shifts','local_attendance_marks') ORDER BY 1`,
      [schema],
    )
  ).rows.map((r) => r.tablename),
  functions: (
    await client.query(
      `SELECT p.oid::regprocedure::text AS f FROM pg_proc p WHERE p.pronamespace=$1::regnamespace
          AND p.proname IN ('guard_local_personal_shift','guard_local_attendance_mark') ORDER BY 1`,
      [schema],
    )
  ).rows.map((r) => r.f),
  kinds: (
    await client.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid='pos_sale_outbox'::regclass AND contype='c'
          AND pg_get_constraintdef(oid) LIKE '%shift_report%'`,
    )
  ).rows.map((r) => [...r.def.matchAll(/'([a-z_]+)'::text/g)].map(([, k]) => k)),
});
/** Every row of the tables a point already holds, by content. */
const pointRows = async (client) => ({
  staff: (await client.query('SELECT id,name,role,active FROM local_staff ORDER BY id')).rows,
  shifts: (await client.query('SELECT id,state FROM local_cash_shifts ORDER BY id')).rows,
  outbox: (
    await client.query('SELECT sequence::text,kind,entity_id FROM pos_sale_outbox ORDER BY 1')
  ).rows,
});

test('operator upgrade 035 -> 036: inspect changes nothing, apply adds the personal shift objects and rights, a repeat is a no-op', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pickchick-edge-035-'));
  try {
    const dir = await migrationsBefore(root, '036');
    // A candidate whose 036 bytes differ from the reviewed file.
    const foreign = join(root, 'foreign');
    await mkdir(join(foreign, 'db/edge'), { recursive: true });
    await cp(source, join(foreign, 'db/edge/migrations'), { recursive: true });
    await mkdir(join(foreign, 'infra/windows'), { recursive: true });
    await copyFile(
      join(appRoot, 'infra/windows/native-edge-backup-ledger.json'),
      join(foreign, 'infra/windows/native-edge-backup-ledger.json'),
    );
    await writeFile(
      join(foreign, 'db/edge/migrations', PERSONAL_SHIFTS_MIGRATION),
      '-- another 036\nSELECT 1;\n',
    );
    await withSyncDatabases(
      async (ctx) => {
        const { pool, admin, schema } = ctx.edge;
        const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
        const runtimeRole = 'ps_runtime_' + suffix,
          otherRole = 'ps_other_' + suffix,
          password = randomBytes(24).toString('hex');
        for (const role of [runtimeRole, otherRole])
          await admin.query(
            `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
          );
        const client = await pool.connect();
        let runtime;
        try {
          // The 035 point: the runtime role, a manager with an open cash shift and a cashier.
          await applyEdgeRuntimeGrants(pool, runtimeRole, { schema, fulfillment: true });
          const manager = await provisionStaff(pool, ctx.branch, {
            staff_id: randomUUID(),
            terminal_id: randomUUID(),
            name: 'Синтетический начальник',
            role: 'shift_manager',
          });
          await openCashShift(pool, ctx.branch, staffAuth(manager), randomUUID(), {
            opening_cash_minor: '1000',
          });
          const cashier = await provisionStaff(pool, ctx.branch, {
            staff_id: randomUUID(),
            terminal_id: randomUUID(),
            name: 'Синтетический кассир',
            role: 'cashier',
          });
          // A posSales event already waiting in the stream (an earlier shift report).
          await pool.query(
            `INSERT INTO pos_sale_outbox(branch_id,kind,entity_id,payload,payload_hash)
             VALUES($1,'shift_report',$2,'{}'::jsonb,$3)`,
            [ctx.branch, randomUUID(), 'a'.repeat(64)],
          );
          const url = new URL(ctx.edge.config.databaseUrl);
          url.username = runtimeRole;
          url.password = password;
          // The previous runtime on 035 sees no personal shifts.
          runtime = createPool(url.href, 1);
          await assert.rejects(
            currentPersonalShift(runtime, ctx.branch, staffAuth(cashier)),
            code('NOT_FOUND'),
          );
          await runtime.end();
          runtime = null;
          const options = {
            appRoot,
            branchId: ctx.branch,
            schema,
            runtimeRole,
          };
          assert.equal(await ledgerLength(client), 35);
          const rows035 = await pointRows(client);
          const catalog035 = await privilegeCatalog(client, schema);
          const objects035 = await shiftObjects(client, schema);
          assert.deepEqual(objects035, {
            tables: [],
            functions: [],
            kinds: [OUTBOX_KINDS.filter((k) => k !== 'attendance')],
          });
          const inspected = await personalShiftsMigration(client, { ...options, mode: 'inspect' });
          assert.deepEqual(inspected, {
            mode: 'inspect',
            migration: PERSONAL_SHIFTS_MIGRATION,
            migrations: 35,
            applied: false,
            alreadyInstalled: false,
            runtimeRole,
            attendanceMarks: 0,
            openPersonalShifts: 0,
            dataPreserved: true,
            privilegesPreserved: true,
          });
          assert.equal(await ledgerLength(client), 35, 'rolled back');
          assert.deepEqual(await shiftObjects(client, schema), objects035);
          assert.deepEqual(await privilegeCatalog(client, schema), catalog035, 'rolled back');

          // Refusals change nothing.
          for (const [patch, message] of [
            [{ branchId: randomUUID() }, /Branch differs/],
            [{ appRoot: foreign }, /Expected the reviewed migration036 and its ledger/],
            [{ mode: 'replace' }, /Invalid mode/],
            [{ schema: 'Public' }, /Invalid identifier/],
            [{ runtimeRole: 'ps_absent_' + suffix }, /Existing restricted runtime role required/],
          ])
            await assert.rejects(
              personalShiftsMigration(client, { ...options, mode: 'apply', ...patch }),
              message,
              JSON.stringify(patch),
            );
          // A ledger that is not the reviewed 035 (here: 035 missing) is refused.
          const roster = (
            await client.query(
              "SELECT version,checksum,scope FROM schema_migrations WHERE version LIKE '035_%'",
            )
          ).rows[0];
          await client.query('DELETE FROM schema_migrations WHERE version=$1', [roster.version]);
          await assert.rejects(
            personalShiftsMigration(client, { ...options, mode: 'apply' }),
            /Expected unchanged schema035 and only reviewed migration036/,
          );
          await client.query(
            'INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)',
            [roster.version, roster.checksum, roster.scope],
          );
          // A personal shift table that already exists on 035 is not the reviewed schema.
          await client.query('CREATE TABLE local_personal_shifts (id uuid)');
          await assert.rejects(
            personalShiftsMigration(client, { ...options, mode: 'inspect' }),
            /Personal shift objects differ from the ledger/,
          );
          await client.query('DROP TABLE local_personal_shifts');
          // Another writer connected (the edge runtime) stops the step.
          runtime = createPool(url.href, 1);
          await runtime.query('SELECT 1');
          await assert.rejects(
            personalShiftsMigration(client, { ...options, mode: 'apply' }),
            /Edge services must be stopped/,
          );
          await runtime.end();
          runtime = null;
          assert.equal(await ledgerLength(client), 35);
          assert.deepEqual(await pointRows(client), rows035);
          // The operator sees only fixed refusal texts.
          assert.equal(operatorMessage(new Error('secret detail')), '');
          assert.equal(
            operatorMessage(Object.assign(new Error('Branch differs'), { refusal: true })),
            'Branch differs',
          );

          const applied = await personalShiftsMigration(client, { ...options, mode: 'apply' });
          assert.deepEqual(applied, { ...inspected, mode: 'apply', migrations: 36, applied: true });
          assert.equal(await ledgerLength(client), 36);
          assert.equal(
            (
              await client.query('SELECT checksum FROM schema_migrations WHERE version=$1', [
                PERSONAL_SHIFTS_MIGRATION,
              ])
            ).rows[0].checksum,
            PERSONAL_SHIFTS_SHA256,
          );
          assert.deepEqual(await shiftObjects(client, schema), {
            tables: [...PERSONAL_SHIFTS_TABLES],
            functions: [...PERSONAL_SHIFTS_FUNCTIONS].sort(),
            kinds: [[...OUTBOX_KINDS]],
          });
          // Rows unchanged; privileges = 035 + exactly the runtime's reviewed ones.
          assert.deepEqual(await pointRows(client), rows035);
          const catalog036 = await privilegeCatalog(client, schema);
          assert.deepEqual(
            catalog035.filter((row) => !catalog036.includes(row)),
            [],
            'nothing removed',
          );
          const owner = (await client.query('SELECT current_user::text AS u')).rows[0].u;
          const addedRows = catalog036
            .filter((row) => !catalog035.includes(row))
            .filter((row) => !row.includes(`|owner=${owner}|${owner}|`))
            .filter((row) => !row.includes(`|${owner}|`))
            .filter((row) => !/^function\|guard_local_\w+\(\)\|.*\|PUBLIC\|/.test(row));
          assert.deepEqual(
            addedRows.map((row) => row.replace(/\|grant=f$/, '')).sort(),
            [
              `column|local_personal_shifts.closed_at|${runtimeRole}|UPDATE`,
              `column|local_personal_shifts.closed_by_staff_id|${runtimeRole}|UPDATE`,
              `column|local_personal_shifts.closed_terminal_id|${runtimeRole}|UPDATE`,
              `column|local_personal_shifts.state|${runtimeRole}|UPDATE`,
              `relation|local_attendance_marks|r|owner=${owner}|${runtimeRole}|INSERT`,
              `relation|local_attendance_marks|r|owner=${owner}|${runtimeRole}|SELECT`,
              `relation|local_personal_shifts|r|owner=${owner}|${runtimeRole}|INSERT`,
              `relation|local_personal_shifts|r|owner=${owner}|${runtimeRole}|SELECT`,
            ].sort(),
          );
          // A repeat on 036 is a verified no-op in both modes.
          for (const mode of ['inspect', 'apply'])
            assert.deepEqual(await personalShiftsMigration(client, { ...options, mode }), {
              ...inspected,
              mode,
              migrations: 36,
              alreadyInstalled: true,
            });

          // The runtime of this release opens and closes a personal shift with exactly those
          // rights; each mark is one 'attendance' event after the waiting shift report.
          runtime = createPool(url.href, 1);
          const auth = staffAuth(cashier);
          const opened = await openPersonalShift(runtime, ctx.branch, auth, randomUUID());
          await closePersonalShift(runtime, ctx.branch, auth, randomUUID(), {
            personal_shift_id: opened.shift.personal_shift_id,
          });
          await openPersonalShift(runtime, ctx.branch, auth, randomUUID());
          await runtime.end();
          runtime = null;
          assert.deepEqual(
            (await client.query('SELECT kind FROM pos_sale_outbox ORDER BY sequence')).rows.map(
              (r) => r.kind,
            ),
            ['shift_report', 'attendance', 'attendance', 'attendance'],
          );
          // With marks the step is still a verified no-op.
          assert.deepEqual(await personalShiftsMigration(client, { ...options, mode: 'inspect' }), {
            ...inspected,
            migrations: 36,
            alreadyInstalled: true,
            attendanceMarks: 3,
            openPersonalShifts: 1,
          });
          // A 036 point where another role reaches the new tables is refused.
          await client.query(`GRANT SELECT ON local_attendance_marks TO ${otherRole}`);
          await assert.rejects(
            personalShiftsMigration(client, { ...options, mode: 'inspect' }),
            /Personal shift rights differ; inspect/,
          );
          await client.query(`REVOKE SELECT ON local_attendance_marks FROM ${otherRole}`);
          // A 036 point without the runtime's rights is refused as well (inspect names it).
          await client.query(`REVOKE INSERT ON local_attendance_marks FROM ${runtimeRole}`);
          await assert.rejects(
            personalShiftsMigration(client, { ...options, mode: 'apply' }),
            /Personal shift rights differ; inspect/,
          );
        } finally {
          client.release();
          await runtime?.end();
          for (const role of [runtimeRole, otherRole]) {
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

// A point installed clean at 035 (install-point-server.ps1 before 036) with the installer's roles
// and grants: the step accepts it and afterwards it is indistinguishable from a clean 036 install.
test('clean point install at 035 (installer roles and grants): inspect, apply, then equal to a clean 036 install', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pickchick-point-035-'));
  const roles = ['pickchick_edge_runtime', ...Object.values(SERVICE_ROLES)];
  let created = false;
  try {
    const dir = await migrationsBefore(root, '036');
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
      objects: await shiftObjects(client, schema),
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
        await install(ctx, 35);
        const client = await ctx.edge.pool.connect();
        try {
          const options = { appRoot, branchId: ctx.branch, schema: ctx.edge.schema };
          // The CLI default: pickchick_edge_runtime.
          const inspected = await personalShiftsMigration(client, { ...options, mode: 'inspect' });
          assert.deepEqual(
            [inspected.migrations, inspected.applied, inspected.alreadyInstalled],
            [35, false, false],
          );
          assert.equal(inspected.runtimeRole, 'pickchick_edge_runtime');
          const applied = await personalShiftsMigration(client, { ...options, mode: 'apply' });
          assert.deepEqual([applied.migrations, applied.applied], [36, true]);
          assert.equal(
            (await personalShiftsMigration(client, { ...options, mode: 'inspect' }))
              .alreadyInstalled,
            true,
          );
          upgraded = await state(client, ctx.edge.schema);
        } finally {
          client.release();
        }
      },
      { edgeMigrationDirectory: dir },
    );
    // A clean install at 036 (the installer of the attendance release; 037 follows with its own
    // step).
    const dir036 = await migrationsBefore(root, '037');
    await withSyncDatabases(
      async (ctx) => {
        await install(ctx, 36);
        const client = await ctx.edge.pool.connect();
        try {
          const fresh = await personalShiftsMigration(client, {
            mode: 'inspect',
            appRoot,
            branchId: ctx.branch,
            schema: ctx.edge.schema,
          });
          assert.equal(fresh.alreadyInstalled, true);
          assert.deepEqual(await state(client, ctx.edge.schema), upgraded);
        } finally {
          client.release();
        }
      },
      { edgeMigrationDirectory: dir036 },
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
