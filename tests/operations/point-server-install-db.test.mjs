import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
import {
  copyFile,
  mkdtemp,
  writeFile,
  rm,
  chmod,
  readFile,
  mkdir,
  readdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  BACKUP_ROLE,
  SERVICE_ROLES,
  installPointDatabase,
  privilegeCatalog,
  serviceGrantSql,
  validateServicePasswords,
} from '../../infra/windows/point-server-install-db.mjs';
import { cashierReportFunctionGrants } from '../../infra/windows/cashier-report-function-grants.mjs';
import { stationPlanReadGrant } from '../../infra/windows/station-plan-read-grant.mjs';
import { assertRemoteStopPrivileges } from '../../infra/windows/remote-stops-upgrade-db.mjs';
import { deviceAclEntries } from '../../infra/windows/terminal-access-upgrade-db.mjs';
import { assertSyncRelationRights } from '../../infra/windows/native-pos-sync-db.mjs';
import { assertBackupPrivileges } from '../../infra/windows/edge-backup-setup.mjs';
import { registerSettingsMigration } from '../../infra/windows/register-settings-upgrade-db.mjs';
import { posDiscountsMigration } from '../../infra/windows/pos-discounts-upgrade-db.mjs';
import { cashShiftWithdrawalMigration } from '../../infra/windows/cash-shift-withdrawal-upgrade-db.mjs';
import { woltMigration } from '../../infra/windows/wolt-upgrade-db.mjs';
import { staffRosterMigration } from '../../infra/windows/staff-roster-upgrade-db.mjs';
import { personalShiftsMigration } from '../../infra/windows/personal-shifts-upgrade-db.mjs';
import { eventJournalMigration } from '../../infra/windows/event-journal-upgrade-db.mjs';
import { receiptTextsMigration } from '../../infra/windows/receipt-texts-upgrade-db.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const execute = promisify(execFile);
const hex = () => randomBytes(32).toString('hex');
const foundation = () => ({
  format: 'pickchick-native-secrets-v1',
  installId: randomUUID(),
  branchId: randomUUID(),
  passwords: Object.fromEntries(
    ['pickchick_bootstrap', 'pickchick_edge_owner', 'pickchick_edge_runtime'].map((r) => [
      r,
      hex(),
    ]),
  ),
});
const services = () =>
  Object.fromEntries([...Object.values(SERVICE_ROLES), BACKUP_ROLE].map((r) => [r, hex()]));

test('service password file shape', () => {
  const value = services();
  assert.equal(validateServicePasswords(value), value);
  assert.throws(() => validateServicePasswords({ ...value, extra: hex() }));
  assert.throws(() => validateServicePasswords({ ...value, [BACKUP_ROLE]: 'short' }));
  assert.match(
    serviceGrantSql(),
    /GRANT CONNECT ON DATABASE pickchick_edge TO "pickchick_pos_sync"/,
  );
});

// Opt-in: a disposable PostgreSQL 18 cluster in a new private directory on a reserved port.
test(
  'clean point install: edge database at head with the ladder roles and privileges',
  { skip: !process.env.PICKCHICK_TEST_PG_BIN, timeout: 240_000 },
  async () => {
    const { Client } = createRequire(join(repo, 'packages/database/package.json'))('pg');
    const reservation = createServer();
    await new Promise((done, reject) => {
      reservation.once('error', reject);
      reservation.listen(0, '127.0.0.1', done);
    });
    const port = reservation.address().port;
    const root = await mkdtemp(join(tmpdir(), 'pickchick-point-install-test-'));
    await chmod(root, 0o700);
    const data = join(root, 'data');
    const credentials = foundation();
    const servicePasswords = services();
    const secrets = [...Object.values(credentials.passwords), ...Object.values(servicePasswords)];
    const run = async (name, args) => {
      try {
        return await execute(join(process.env.PICKCHICK_TEST_PG_BIN, name), args, {
          timeout: 60_000,
          maxBuffer: 1024 * 1024,
        });
      } catch (error) {
        let diagnostic = String(error.stderr ?? '');
        for (const secret of secrets) diagnostic = diagnostic.replaceAll(secret, '[redacted]');
        // eslint-disable-next-line preserve-caught-error
        throw new Error(`Disposable database command failed: ${name}: ${diagnostic}`);
      }
    };
    const pwFile = join(root, 'initdb-password');
    await writeFile(pwFile, credentials.passwords.pickchick_bootstrap + '\n', { mode: 0o600 });
    let started = false;
    const connect = async (user, password, database = 'pickchick_edge') => {
      const client = new Client({ host: '127.0.0.1', port, user, password, database, ssl: false });
      client.on('error', () => {});
      await client.connect();
      return client;
    };
    try {
      await run('initdb', [
        '-D',
        data,
        '--username=pickchick_bootstrap',
        '--pwfile=' + pwFile,
        '--encoding=UTF8',
        '--locale=C',
        '--data-checksums',
        '--auth-host=scram-sha-256',
        '--auth-local=scram-sha-256',
      ]);
      await rm(pwFile);
      await writeFile(
        join(data, 'postgresql.conf'),
        `listen_addresses='127.0.0.1'\nport=${port}\npassword_encryption='scram-sha-256'\nunix_socket_directories=''\nlog_statement='none'\nlog_min_error_statement='panic'\n`,
        { mode: 0o600 },
      );
      await new Promise((done) => reservation.close(done));
      started = true;
      await run('pg_ctl', ['-D', data, '-l', join(root, 'postgres.log'), '-w', 'start']);

      const result = await installPointDatabase(Client, {
        credentials,
        servicePasswords,
        pgData: data,
        port,
        migrationsDir: join(repo, 'db/edge/migrations'),
      });
      assert.equal(result.installed, true);
      assert.equal(result.migrations, 38);
      assert.match(result.systemIdentifier, /^\d{10,20}$/);
      assert.ok(!JSON.stringify(result).includes(credentials.passwords.pickchick_edge_owner));

      // A second run on the same cluster is refused before any change.
      await assert.rejects(
        installPointDatabase(Client, {
          credentials,
          servicePasswords,
          pgData: data,
          port,
          migrationsDir: join(repo, 'db/edge/migrations'),
        }),
        /not a clean install/,
      );

      const owner = await connect(
        'pickchick_edge_owner',
        credentials.passwords.pickchick_edge_owner,
      );
      try {
        const catalog = await privilegeCatalog(owner);
        if (process.env.PICKCHICK_POINT_CATALOG_OUT) {
          await mkdir(dirname(process.env.PICKCHICK_POINT_CATALOG_OUT), { recursive: true });
          await writeFile(
            process.env.PICKCHICK_POINT_CATALOG_OUT,
            JSON.stringify(catalog, null, 1),
          );
        }
        // No PUBLIC access to any relation, column or function of the schema.
        assert.deepEqual(
          catalog.filter((row) => /^(relation|column|function)\|.*\|PUBLIC\|/.test(row)),
          [],
        );
        // Every pickchick login but the initdb superuser is restricted and inherits nothing but
        // the backup's read role.
        const roles = catalog.filter(
          (r) => r.startsWith('role|') && !r.startsWith('role|pickchick_bootstrap|'),
        );
        assert.equal(roles.length, 7);
        for (const row of roles)
          assert.match(row, /login=t inherit=f super=f createdb=f createrole=f repl=f bypassrls=f/);
        assert.deepEqual(
          catalog.filter((r) => r.startsWith('member|')),
          [`member|pg_read_all_data|${BACKUP_ROLE}|admin=f inherit=t set=f`],
        );

        // The cloud binds the branch later; the ladder's own tools need one branch row.
        await owner.query(
          "INSERT INTO branch_config(id,code,name,timezone) VALUES($1,'point','Точка','Asia/Almaty')",
          [credentials.branchId],
        );
        const pinned = JSON.parse(
          await readFile(join(repo, 'infra/windows/native-edge-backup-ledger.json'), 'utf8'),
        );
        // Additive ladder tools find nothing to add: the fresh install already holds their grants.
        await cashierReportFunctionGrants(owner, {
          mode: 'apply',
          pinned: pinned.migrations ?? pinned,
          branchId: credentials.branchId,
        });
        await stationPlanReadGrant(owner, { mode: 'apply', branchId: credentials.branchId });
        assert.deepEqual(await privilegeCatalog(owner), catalog);

        // Exact-privilege checks of the ladder tools for each service login.
        await assertRemoteStopPrivileges(owner);
        // The 020 tool's exact device worker profile plus the presence read of the 1021 release
        // (runtime-schema-1021.mjs); assertDevicePrivileges itself predates 021.
        const device = SERVICE_ROLES.deviceAccess;
        const held = catalog.flatMap((row) => {
          const relation =
            /^relation\|([a-z0-9_]+)\|[a-zS]\|owner=[a-z_]+\|([a-z_]+)\|([A-Z]+)\|/.exec(row);
          if (relation && relation[2] === device)
            return [`${device}|${relation[1]}||${relation[3]}`];
          const column = /^column\|([a-z0-9_]+)\.([a-z0-9_]+)\|([a-z_]+)\|([A-Z]+)\|/.exec(row);
          if (column && column[3] === device)
            return [`${device}|${column[1]}|${column[2]}|${column[4]}`];
          return [];
        });
        assert.deepEqual(
          held.sort(),
          [
            ...deviceAclEntries(device, 'public', true),
            `${device}|terminal_presence||SELECT`,
          ].sort(),
        );
        await assertSyncRelationRights(owner, { requireGranted: true, posSales: true });
        await assertBackupPrivileges(owner);

        // Reference from a live point after the ladder (030), when present: exact equality.
        const reference = join(repo, 'tests/fixtures/point-acl-030.json');
        if (existsSync(reference))
          assert.deepEqual(catalog, JSON.parse(await readFile(reference, 'utf8')));
      } finally {
        await owner.end();
      }

      // Every login connects with its own password and reads what its service starts with.
      const probes = {
        pickchick_edge_runtime: [
          credentials.passwords.pickchick_edge_runtime,
          'SELECT id FROM local_orders LIMIT 0',
        ],
        [SERVICE_ROLES.fulfillment]: [
          servicePasswords[SERVICE_ROLES.fulfillment],
          'SELECT 1 FROM fulfillment_outbox LIMIT 0',
        ],
        [SERVICE_ROLES.deviceAccess]: [
          servicePasswords[SERVICE_ROLES.deviceAccess],
          'SELECT 1 FROM terminal_access_registry LIMIT 0',
        ],
        [SERVICE_ROLES.posSync]: [
          servicePasswords[SERVICE_ROLES.posSync],
          'SELECT 1 FROM pos_order_sync_state LIMIT 0',
        ],
        [SERVICE_ROLES.menuSync]: [
          servicePasswords[SERVICE_ROLES.menuSync],
          'SELECT 1 FROM menu_snapshots LIMIT 0',
        ],
        [BACKUP_ROLE]: [servicePasswords[BACKUP_ROLE], 'SELECT 1 FROM local_orders LIMIT 0'],
      };
      for (const [role, [password, sql]] of Object.entries(probes)) {
        const client = await connect(role, password);
        try {
          await client.query(sql);
        } finally {
          await client.end();
        }
      }
      // The runtime still cannot read the staff password verifiers' neighbours it never had.
      const runtime = await connect(
        'pickchick_edge_runtime',
        credentials.passwords.pickchick_edge_runtime,
      );
      try {
        await assert.rejects(runtime.query('SELECT 1 FROM pos_payment_methods FOR UPDATE'));
        await assert.rejects(runtime.query('CREATE TABLE x(a int)'));
      } finally {
        await runtime.end();
      }
    } finally {
      if (started) await run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']).catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  },
);

// The test monoblock of 04.12.2026 was installed clean at schema030 (this installer before 031).
// Install 030 the same way, then the guarded 030 -> 031 step with the CLI defaults (menu-sync and
// runtime roles, PUBLIC database defaults revoked): inspect changes nothing, apply leaves the
// relation, column and function privileges of a clean 031 install. Then the same for a clean 031
// install and the guarded 031 -> 032 step (POS discounts), for a clean 032 install and the
// guarded 032 -> 033 step (final withdrawal), for a clean 033 install and the guarded
// 033 -> 034 step (Wolt), for a clean 034 install and the guarded 034 -> 035 step (staff
// roster), for a clean 035 install and the guarded 035 -> 036 step (attendance), for a clean 036
// install and the guarded 036 -> 037 step (event journal), and for a clean 037 install and the
// guarded 037 -> 038 step (receipt texts). Opt-in like the test above.
test(
  'clean point install at 030 (031, 032, 033, 034, 035, 036, 037), then the guarded 030 -> 031 (031 -> 032, 032 -> 033, 033 -> 034, 034 -> 035, 035 -> 036, 036 -> 037, 037 -> 038) step: equal to a clean 031 (032, 033, 034, 035, 036, 037, 038) install',
  { skip: !process.env.PICKCHICK_TEST_PG_BIN, timeout: 300_000 },
  async () => {
    const { Client } = createRequire(join(repo, 'packages/database/package.json'))('pg');
    const relationRows = (catalog) =>
      catalog.filter((row) => /^(relation|column|function)\|/.test(row));
    const cluster = async (head, migrationsDir, inspect) => {
      const reservation = createServer();
      await new Promise((done, reject) => {
        reservation.once('error', reject);
        reservation.listen(0, '127.0.0.1', done);
      });
      const port = reservation.address().port;
      const root = await mkdtemp(join(tmpdir(), 'pickchick-point-031-test-'));
      await chmod(root, 0o700);
      const data = join(root, 'data');
      const credentials = foundation();
      const run = (name, args) =>
        execute(join(process.env.PICKCHICK_TEST_PG_BIN, name), args, {
          timeout: 60_000,
          maxBuffer: 1024 * 1024,
        }).catch(() => {
          throw new Error(`Disposable database command failed: ${name}`);
        });
      let started = false;
      try {
        const pwFile = join(root, 'initdb-password');
        await writeFile(pwFile, credentials.passwords.pickchick_bootstrap + '\n', { mode: 0o600 });
        await run('initdb', [
          '-D',
          data,
          '--username=pickchick_bootstrap',
          '--pwfile=' + pwFile,
          '--encoding=UTF8',
          '--locale=C',
          '--data-checksums',
          '--auth-host=scram-sha-256',
          '--auth-local=scram-sha-256',
        ]);
        await rm(pwFile);
        await writeFile(
          join(data, 'postgresql.conf'),
          `listen_addresses='127.0.0.1'\nport=${port}\npassword_encryption='scram-sha-256'\nunix_socket_directories=''\n`,
          { mode: 0o600 },
        );
        await new Promise((done) => reservation.close(done));
        started = true;
        await run('pg_ctl', ['-D', data, '-l', join(root, 'postgres.log'), '-w', 'start']);
        const result = await installPointDatabase(Client, {
          credentials,
          servicePasswords: services(),
          pgData: data,
          port,
          migrationsDir,
          head,
        });
        assert.equal(result.migrations, head);
        const owner = new Client({
          host: '127.0.0.1',
          port,
          user: 'pickchick_edge_owner',
          password: credentials.passwords.pickchick_edge_owner,
          database: 'pickchick_edge',
          ssl: false,
        });
        owner.on('error', () => {});
        await owner.connect();
        try {
          await owner.query(
            "INSERT INTO branch_config(id,code,name,timezone) VALUES($1,'point','Точка','Asia/Almaty')",
            [credentials.branchId],
          );
          return await inspect(owner, credentials.branchId);
        } finally {
          await owner.end();
        }
      } finally {
        if (started) await run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']).catch(() => {});
        await rm(root, { recursive: true, force: true });
      }
    };
    const work = await mkdtemp(join(tmpdir(), 'pickchick-point-030-migrations-'));
    const work031 = await mkdtemp(join(tmpdir(), 'pickchick-point-031-migrations-'));
    const work032 = await mkdtemp(join(tmpdir(), 'pickchick-point-032-migrations-'));
    const work033 = await mkdtemp(join(tmpdir(), 'pickchick-point-033-migrations-'));
    const work034 = await mkdtemp(join(tmpdir(), 'pickchick-point-034-migrations-'));
    const work035 = await mkdtemp(join(tmpdir(), 'pickchick-point-035-migrations-'));
    const work036 = await mkdtemp(join(tmpdir(), 'pickchick-point-036-migrations-'));
    const work037 = await mkdtemp(join(tmpdir(), 'pickchick-point-037-migrations-'));
    try {
      const all = join(repo, 'db/edge/migrations');
      for (const name of (await readdir(all)).filter((n) => n.endsWith('.sql') && n < '031'))
        await copyFile(join(all, name), join(work, name));
      for (const name of (await readdir(all)).filter((n) => n.endsWith('.sql') && n < '032'))
        await copyFile(join(all, name), join(work031, name));
      for (const name of (await readdir(all)).filter((n) => n.endsWith('.sql') && n < '033'))
        await copyFile(join(all, name), join(work032, name));
      for (const name of (await readdir(all)).filter((n) => n.endsWith('.sql') && n < '034'))
        await copyFile(join(all, name), join(work033, name));
      for (const name of (await readdir(all)).filter((n) => n.endsWith('.sql') && n < '035'))
        await copyFile(join(all, name), join(work034, name));
      for (const name of (await readdir(all)).filter((n) => n.endsWith('.sql') && n < '036'))
        await copyFile(join(all, name), join(work035, name));
      for (const name of (await readdir(all)).filter((n) => n.endsWith('.sql') && n < '037'))
        await copyFile(join(all, name), join(work036, name));
      for (const name of (await readdir(all)).filter((n) => n.endsWith('.sql') && n < '038'))
        await copyFile(join(all, name), join(work037, name));
      const step = (owner, branchId, mode) =>
        registerSettingsMigration(owner, { mode, appRoot: repo, branchId });
      const upgraded = await cluster(30, work, async (owner, branchId) => {
        const before = await privilegeCatalog(owner);
        const inspected = await step(owner, branchId, 'inspect');
        assert.deepEqual(
          [inspected.migrations, inspected.applied, inspected.alreadyInstalled],
          [30, false, false],
        );
        assert.deepEqual(await privilegeCatalog(owner), before);
        assert.equal((await step(owner, branchId, 'apply')).applied, true);
        assert.equal((await step(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      const fresh = await cluster(31, work031, async (owner, branchId) => {
        // A clean 031 install is what the step leaves: a verified no-op for it.
        assert.equal((await step(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      assert.deepEqual(upgraded, fresh);
      // POS discounts: a clean 031 install, the guarded 031 -> 032 step, a clean 032 install.
      const step032 = (owner, branchId, mode) =>
        posDiscountsMigration(owner, { mode, appRoot: repo, branchId });
      const upgraded032 = await cluster(31, work031, async (owner, branchId) => {
        const before = await privilegeCatalog(owner);
        const inspected = await step032(owner, branchId, 'inspect');
        assert.deepEqual(
          [inspected.migrations, inspected.applied, inspected.alreadyInstalled],
          [31, false, false],
        );
        assert.equal((await step032(owner, branchId, 'apply')).applied, true);
        assert.deepEqual(await privilegeCatalog(owner), before);
        assert.equal((await step032(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      const fresh032 = await cluster(32, work032, async (owner, branchId) => {
        assert.equal((await step032(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      assert.deepEqual(upgraded032, fresh032);
      // Final withdrawal: a clean 032 install, the guarded 032 -> 033 step, a clean 033 install.
      // The step adds exactly the runtime's UPDATE on the new column.
      const step033 = (owner, branchId, mode) =>
        cashShiftWithdrawalMigration(owner, { mode, appRoot: repo, branchId });
      const upgraded033 = await cluster(32, work032, async (owner, branchId) => {
        const before = await privilegeCatalog(owner);
        const inspected = await step033(owner, branchId, 'inspect');
        assert.deepEqual(
          [inspected.migrations, inspected.applied, inspected.alreadyInstalled],
          [32, false, false],
        );
        assert.deepEqual(await privilegeCatalog(owner), before);
        assert.equal((await step033(owner, branchId, 'apply')).applied, true);
        assert.equal((await step033(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      const fresh033 = await cluster(33, work033, async (owner, branchId) => {
        assert.equal((await step033(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      assert.deepEqual(upgraded033, fresh033);
      // Wolt: a clean 033 install, the guarded 033 -> 034 step (no privilege change), a clean 034.
      const step034 = (owner, branchId, mode) =>
        woltMigration(owner, { mode, appRoot: repo, branchId });
      const upgraded034 = await cluster(33, work033, async (owner, branchId) => {
        const before = await privilegeCatalog(owner);
        const inspected = await step034(owner, branchId, 'inspect');
        assert.deepEqual(
          [inspected.migrations, inspected.applied, inspected.alreadyInstalled],
          [33, false, false],
        );
        assert.equal((await step034(owner, branchId, 'apply')).applied, true);
        assert.deepEqual(await privilegeCatalog(owner), before);
        assert.equal((await step034(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      const fresh034 = await cluster(34, work034, async (owner, branchId) => {
        assert.equal((await step034(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      assert.deepEqual(upgraded034, fresh034);
      // Staff roster: a clean 034 install, the guarded 034 -> 035 step (the worker's roster rights
      // and EXECUTE on the apply function, the runtime's read of the PIN key), a clean 035.
      const step035 = (owner, branchId, mode) =>
        staffRosterMigration(owner, { mode, appRoot: repo, branchId });
      const upgraded035 = await cluster(34, work034, async (owner, branchId) => {
        const inspected = await step035(owner, branchId, 'inspect');
        assert.deepEqual(
          [inspected.migrations, inspected.applied, inspected.alreadyInstalled],
          [34, false, false],
        );
        assert.equal((await step035(owner, branchId, 'apply')).applied, true);
        assert.equal((await step035(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      const fresh035 = await cluster(35, work035, async (owner, branchId) => {
        assert.equal((await step035(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      assert.deepEqual(upgraded035, fresh035);
      // Attendance from the cash desk: a clean 035 install, the guarded 035 -> 036 step (the
      // runtime's rights on the personal shifts and attendance marks), a clean 036.
      const step036 = (owner, branchId, mode) =>
        personalShiftsMigration(owner, { mode, appRoot: repo, branchId });
      const upgraded036 = await cluster(35, work035, async (owner, branchId) => {
        const inspected = await step036(owner, branchId, 'inspect');
        assert.deepEqual(
          [inspected.migrations, inspected.applied, inspected.alreadyInstalled],
          [35, false, false],
        );
        assert.equal((await step036(owner, branchId, 'apply')).applied, true);
        assert.equal((await step036(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      const fresh036 = await cluster(36, work036, async (owner, branchId) => {
        assert.equal((await step036(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      assert.deepEqual(upgraded036, fresh036);
      // The event journal: a clean 036 install, the guarded 036 -> 037 step (no new right: the
      // runtime already holds what the trigger uses), a clean 037.
      const step037 = (owner, branchId, mode) =>
        eventJournalMigration(owner, { mode, appRoot: repo, branchId });
      const upgraded037 = await cluster(36, work036, async (owner, branchId) => {
        const inspected = await step037(owner, branchId, 'inspect');
        assert.deepEqual(
          [inspected.migrations, inspected.applied, inspected.alreadyInstalled],
          [36, false, false],
        );
        assert.equal((await step037(owner, branchId, 'apply')).applied, true);
        assert.equal((await step037(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      const fresh037 = await cluster(37, work037, async (owner, branchId) => {
        assert.equal((await step037(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      assert.deepEqual(upgraded037, fresh037);
      // Receipt texts: a clean 037 install, the guarded 037 -> 038 step (one wider CHECK, no new
      // right), a clean 038.
      const step038 = (owner, branchId, mode) =>
        receiptTextsMigration(owner, { mode, appRoot: repo, branchId });
      const upgraded038 = await cluster(37, work037, async (owner, branchId) => {
        const inspected = await step038(owner, branchId, 'inspect');
        assert.deepEqual(
          [inspected.migrations, inspected.applied, inspected.alreadyInstalled],
          [37, false, false],
        );
        assert.equal((await step038(owner, branchId, 'apply')).applied, true);
        assert.equal((await step038(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      const fresh038 = await cluster(38, all, async (owner, branchId) => {
        assert.equal((await step038(owner, branchId, 'inspect')).alreadyInstalled, true);
        return relationRows(await privilegeCatalog(owner));
      });
      assert.deepEqual(upgraded038, fresh038);
    } finally {
      await rm(work, { recursive: true, force: true });
      await rm(work031, { recursive: true, force: true });
      await rm(work032, { recursive: true, force: true });
      await rm(work033, { recursive: true, force: true });
      await rm(work034, { recursive: true, force: true });
      await rm(work035, { recursive: true, force: true });
      await rm(work036, { recursive: true, force: true });
      await rm(work037, { recursive: true, force: true });
    }
  },
);
