// «Журнал событий» (docs/operations/backoffice-admin.md «Действующая точка: 036 -> 037»): the
// guarded edge step 036 -> 037 on a real 036 edge with the installed runtime role, staff, an open
// cash shift and a posSales event. inspect changes nothing; apply adds the reviewed 037 (one invoker
// trigger function, its trigger on local_audit, the wider pos_sale_outbox kind CHECK), grants
// nothing and keeps every row and privilege; a repeat on 037 is a verified no-op; refusals change
// nothing. A clean install at 036 upgraded by the step equals a clean install at 037. Synthetic
// data only.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPool } from '@pickchick/database';
import { loadConfig } from '@pickchick/platform';
import { hashJson } from '@pickchick/menu-sync';
import { moveCash, openCashShift, provisionStaff } from '@pickchick/local-orders';
import {
  EVENT_JOURNAL_FUNCTIONS,
  EVENT_JOURNAL_MIGRATION,
  EVENT_JOURNAL_SHA256,
  EVENT_JOURNAL_TRIGGER,
  OUTBOX_KINDS,
  eventJournalMigration,
  operatorMessage,
} from '../../infra/windows/event-journal-upgrade-db.mjs';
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
const ledgerLength = async (client) =>
  (await client.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n;
const migrationsBefore = async (root, prefix) => {
  const dir = join(root, 'migrations-' + prefix);
  await mkdir(dir);
  for (const name of (await readdir(source)).filter((n) => n.endsWith('.sql') && n < prefix))
    await copyFile(join(source, name), join(dir, name));
  return dir;
};
/** The 037 objects as text: function, triggers on local_audit and the outbox kind CHECK. */
const journalObjects = async (client, schema) => ({
  functions: (
    await client.query(
      `SELECT p.oid::regprocedure::text AS f FROM pg_proc p WHERE p.pronamespace=$1::regnamespace
          AND p.proname='enqueue_local_audit_event' ORDER BY 1`,
      [schema],
    )
  ).rows.map((r) => r.f),
  triggers: (
    await client.query(
      `SELECT tgname, tgenabled FROM pg_trigger
        WHERE tgrelid='local_audit'::regclass AND NOT tgisinternal ORDER BY 1`,
    )
  ).rows.map((r) => `${r.tgname}:${r.tgenabled}`),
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
  audit: (await client.query('SELECT id,action FROM local_audit ORDER BY id')).rows,
  outbox: (
    await client.query('SELECT sequence::text,kind,entity_id FROM pos_sale_outbox ORDER BY 1')
  ).rows,
});
const PUBLIC_DEFAULT = /^function\|enqueue_local_audit_event\(\)\|.*\|PUBLIC\|/;

test('operator upgrade 036 -> 037: inspect changes nothing, apply adds the journal trigger and no right, a repeat is a no-op', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pickchick-edge-036-'));
  try {
    const dir = await migrationsBefore(root, '037');
    // A candidate whose 037 bytes differ from the reviewed file.
    const foreign = join(root, 'foreign');
    await mkdir(join(foreign, 'db/edge'), { recursive: true });
    await cp(source, join(foreign, 'db/edge/migrations'), { recursive: true });
    await mkdir(join(foreign, 'infra/windows'), { recursive: true });
    await copyFile(
      join(appRoot, 'infra/windows/native-edge-backup-ledger.json'),
      join(foreign, 'infra/windows/native-edge-backup-ledger.json'),
    );
    await writeFile(
      join(foreign, 'db/edge/migrations', EVENT_JOURNAL_MIGRATION),
      '-- another 037\nSELECT 1;\n',
    );
    await withSyncDatabases(
      async (ctx) => {
        const { pool, admin, schema } = ctx.edge;
        const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
        const runtimeRole = 'ej_runtime_' + suffix,
          password = randomBytes(24).toString('hex');
        await admin.query(
          `CREATE ROLE ${runtimeRole} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
        );
        const client = await pool.connect();
        let runtime;
        try {
          // The 036 point: the runtime role, a manager with an open cash shift.
          await applyEdgeRuntimeGrants(pool, runtimeRole, { schema, fulfillment: true });
          const manager = await provisionStaff(pool, ctx.branch, {
            staff_id: randomUUID(),
            terminal_id: randomUUID(),
            name: 'Синтетический начальник',
            role: 'shift_manager',
          });
          const shift = await openCashShift(pool, ctx.branch, staffAuth(manager), randomUUID(), {
            opening_cash_minor: '1000',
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
          const options = { appRoot, branchId: ctx.branch, schema, runtimeRole };
          assert.equal(await ledgerLength(client), 36);
          const rows036 = await pointRows(client);
          // The shift was opened on 036: its audit row stays on the point.
          assert.deepEqual(
            rows036.outbox.map((r) => r.kind),
            ['shift_report'],
          );
          const catalog036 = await privilegeCatalog(client, schema);
          const objects036 = await journalObjects(client, schema);
          assert.deepEqual(objects036, {
            functions: [],
            triggers: [],
            kinds: [OUTBOX_KINDS.filter((k) => k !== 'audit')],
          });
          const inspected = await eventJournalMigration(client, { ...options, mode: 'inspect' });
          assert.deepEqual(inspected, {
            mode: 'inspect',
            migration: EVENT_JOURNAL_MIGRATION,
            migrations: 36,
            applied: false,
            alreadyInstalled: false,
            runtimeRole,
            auditEvents: 0,
            dataPreserved: true,
            privilegesPreserved: true,
          });
          assert.equal(await ledgerLength(client), 36, 'rolled back');
          assert.deepEqual(await journalObjects(client, schema), objects036);
          assert.deepEqual(await privilegeCatalog(client, schema), catalog036, 'rolled back');

          // Refusals change nothing.
          for (const [patch, message] of [
            [{ branchId: randomUUID() }, /Branch differs/],
            [{ appRoot: foreign }, /Expected the reviewed migration037 and its ledger/],
            [{ mode: 'replace' }, /Invalid mode/],
            [{ schema: 'Public' }, /Invalid identifier/],
            [{ runtimeRole: 'ej_absent_' + suffix }, /Existing restricted runtime role required/],
          ])
            await assert.rejects(
              eventJournalMigration(client, { ...options, mode: 'apply', ...patch }),
              message,
              JSON.stringify(patch),
            );
          // A runtime that could not write the outbox would fail every listed action: refused.
          await client.query(`REVOKE INSERT ON pos_sale_outbox FROM ${runtimeRole}`);
          await assert.rejects(
            eventJournalMigration(client, { ...options, mode: 'apply' }),
            /Runtime lacks the rights the event journal uses; inspect/,
          );
          await client.query(`GRANT INSERT ON pos_sale_outbox TO ${runtimeRole}`);
          // A ledger that is not the reviewed 036 (here: 036 missing) is refused.
          const shifts = (
            await client.query(
              "SELECT version,checksum,scope FROM schema_migrations WHERE version LIKE '036_%'",
            )
          ).rows[0];
          await client.query('DELETE FROM schema_migrations WHERE version=$1', [shifts.version]);
          await assert.rejects(
            eventJournalMigration(client, { ...options, mode: 'apply' }),
            /Expected unchanged schema036 and only reviewed migration037/,
          );
          await client.query(
            'INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)',
            [shifts.version, shifts.checksum, shifts.scope],
          );
          // A journal function already there on 036 is not the reviewed schema.
          await client.query(
            `CREATE FUNCTION enqueue_local_audit_event() RETURNS trigger LANGUAGE plpgsql
             AS $$ BEGIN RETURN NULL; END $$`,
          );
          await assert.rejects(
            eventJournalMigration(client, { ...options, mode: 'inspect' }),
            /Event journal objects differ from the ledger/,
          );
          await client.query('DROP FUNCTION enqueue_local_audit_event()');
          // Another writer connected (the edge runtime) stops the step.
          runtime = createPool(url.href, 1);
          await runtime.query('SELECT 1');
          await assert.rejects(
            eventJournalMigration(client, { ...options, mode: 'apply' }),
            /Edge services must be stopped/,
          );
          await runtime.end();
          runtime = null;
          assert.equal(await ledgerLength(client), 36);
          assert.deepEqual(await pointRows(client), rows036);
          assert.deepEqual(await privilegeCatalog(client, schema), catalog036);
          // The operator sees only fixed refusal texts.
          assert.equal(operatorMessage(new Error('secret detail')), '');
          assert.equal(
            operatorMessage(Object.assign(new Error('Branch differs'), { refusal: true })),
            'Branch differs',
          );

          const applied = await eventJournalMigration(client, { ...options, mode: 'apply' });
          assert.deepEqual(applied, { ...inspected, mode: 'apply', migrations: 37, applied: true });
          assert.equal(await ledgerLength(client), 37);
          assert.equal(
            (
              await client.query('SELECT checksum FROM schema_migrations WHERE version=$1', [
                EVENT_JOURNAL_MIGRATION,
              ])
            ).rows[0].checksum,
            EVENT_JOURNAL_SHA256,
          );
          assert.deepEqual(await journalObjects(client, schema), {
            functions: [...EVENT_JOURNAL_FUNCTIONS],
            triggers: [`${EVENT_JOURNAL_TRIGGER}:O`],
            kinds: [[...OUTBOX_KINDS]],
          });
          // Rows unchanged; privileges unchanged but for the new function's PostgreSQL default.
          assert.deepEqual(await pointRows(client), rows036);
          const owner = (await client.query('SELECT current_user::text AS u')).rows[0].u;
          const catalog037 = await privilegeCatalog(client, schema);
          assert.deepEqual(
            catalog036.filter((row) => !catalog037.includes(row)),
            [],
            'nothing removed',
          );
          assert.deepEqual(
            catalog037
              .filter((row) => !catalog036.includes(row))
              .filter((row) => !row.includes(`|${owner}|`))
              .filter((row) => !PUBLIC_DEFAULT.test(row)),
            [],
            'nothing granted',
          );
          // A repeat on 037 is a verified no-op in both modes.
          for (const mode of ['inspect', 'apply'])
            assert.deepEqual(await eventJournalMigration(client, { ...options, mode }), {
              ...inspected,
              mode,
              migrations: 37,
              alreadyInstalled: true,
            });

          // The runtime of the point, with the rights it already had, takes cash out: the action
          // and its 'audit' event, after the waiting shift report.
          runtime = createPool(url.href, 1);
          await moveCash(runtime, ctx.branch, staffAuth(manager), randomUUID(), shift.shift_id, {
            direction: 'out',
            amount_minor: '500',
            reason: 'Синтетическое изъятие',
          });
          await runtime.end();
          runtime = null;
          const outbox = (
            await client.query(
              'SELECT kind,payload,payload_hash FROM pos_sale_outbox ORDER BY sequence',
            )
          ).rows;
          assert.deepEqual(
            outbox.map((r) => r.kind),
            ['shift_report', 'audit'],
          );
          assert.equal(outbox[1].payload.action, 'cash_shift.movement');
          assert.equal(outbox[1].payload_hash, hashJson(outbox[1].payload));
          // With events the step is still a verified no-op.
          assert.deepEqual(await eventJournalMigration(client, { ...options, mode: 'inspect' }), {
            ...inspected,
            migrations: 37,
            alreadyInstalled: true,
            auditEvents: 1,
          });
          // A 037 point whose trigger was switched off is refused.
          await client.query(`ALTER TABLE local_audit DISABLE TRIGGER ${EVENT_JOURNAL_TRIGGER}`);
          await assert.rejects(
            eventJournalMigration(client, { ...options, mode: 'inspect' }),
            /Event journal objects differ from the ledger/,
          );
          await client.query(`ALTER TABLE local_audit ENABLE TRIGGER ${EVENT_JOURNAL_TRIGGER}`);
          // A 037 point where another role reaches the function is refused.
          await client.query(
            `GRANT EXECUTE ON FUNCTION enqueue_local_audit_event() TO ${runtimeRole}`,
          );
          await assert.rejects(
            eventJournalMigration(client, { ...options, mode: 'inspect' }),
            /Unexpected role can reach event journal objects/,
          );
        } finally {
          client.release();
          await runtime?.end();
          await admin.query(`DROP OWNED BY ${runtimeRole}`).catch(() => {});
          await admin.query(`DROP ROLE IF EXISTS ${runtimeRole}`);
        }
      },
      { edgeMigrationDirectory: dir },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// A point installed clean at 036 (install-point-server.ps1 before 037) with the installer's roles
// and grants: the step accepts it and afterwards it is indistinguishable from a clean 037 install.
test('clean point install at 036 (installer roles and grants): inspect, apply, then equal to a clean 037 install', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pickchick-point-036-'));
  const roles = ['pickchick_edge_runtime', ...Object.values(SERVICE_ROLES)];
  let created = false;
  try {
    const dir = await migrationsBefore(root, '037');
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
      objects: await journalObjects(client, schema),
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
        await install(ctx, 36);
        const client = await ctx.edge.pool.connect();
        try {
          const options = { appRoot, branchId: ctx.branch, schema: ctx.edge.schema };
          // The CLI default: pickchick_edge_runtime.
          const inspected = await eventJournalMigration(client, { ...options, mode: 'inspect' });
          assert.deepEqual(
            [inspected.migrations, inspected.applied, inspected.alreadyInstalled],
            [36, false, false],
          );
          assert.equal(inspected.runtimeRole, 'pickchick_edge_runtime');
          const applied = await eventJournalMigration(client, { ...options, mode: 'apply' });
          assert.deepEqual([applied.migrations, applied.applied], [37, true]);
          assert.equal(
            (await eventJournalMigration(client, { ...options, mode: 'inspect' })).alreadyInstalled,
            true,
          );
          upgraded = await state(client, ctx.edge.schema);
        } finally {
          client.release();
        }
      },
      { edgeMigrationDirectory: dir },
    );
    // A clean install at 037 (the installer of the event journal release; 038 follows with its
    // own step).
    const dir037 = await migrationsBefore(root, '038');
    await withSyncDatabases(
      async (ctx) => {
        await install(ctx, 37);
        const client = await ctx.edge.pool.connect();
        try {
          const fresh = await eventJournalMigration(client, {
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
      { edgeMigrationDirectory: dir037 },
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
