// Staff roster («Сотрудники и ПИН из кабинета», stage 5 «Персонал» slice 1;
// docs/operations/backoffice-staff.md): the edge side of edge schema035. The menu-sync worker
// applies or rejects a delivered roster through the owner-rights function staff_roster_apply in
// one transaction and reports a durable receipt; PIN login finds roster PINs (cloud key) and the
// PINs set earlier by the scripts (local key). The cloud PIN material is computed here with the
// same HMAC and scrypt parameters as the cloud (097). Synthetic data only.
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createPool } from '@pickchick/database';
import {
  applyStaffRoster,
  hashJson,
  provisionDevice,
  readActiveStaffRoster,
  STAFF_ROSTER_MIGRATION,
  staffRosterReadiness,
  staffRosterReport,
  syncStaffRosterOnce,
} from '@pickchick/menu-sync';
import {
  loginStaffPin,
  provisionStaff,
  revokeStaff,
  setStaffPin,
  verifyStaffPin,
} from '@pickchick/local-orders';
import { StaffRosterSchema } from '@pickchick/contracts';
import { applyEdgeRuntimeGrants } from '../../infra/windows/edge-runtime-grants.mjs';
import {
  assertMenuSyncPrivileges,
  menuSyncWorkerGrants,
} from '../../infra/windows/menu-sync-worker-grants.mjs';
import { edgeStaffId } from '../../scripts/edge-staff-id.mjs';
import { withSyncDatabases } from '../helpers/sync.mjs';
import { staffAuth } from '../helpers/orders.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const PIN_KEY = randomBytes(32).toString('hex');
const SCRYPT = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

/** The PIN material the cloud stores and delivers (097): login, scrypt-v1 salt and verifier. */
function cloudPin(pin, key = PIN_KEY) {
  const salt = randomBytes(32).toString('hex');
  return {
    algorithm: 'scrypt-v1',
    login: createHmac('sha256', key).update(pin).digest('hex'),
    salt,
    verifier: scryptSync('PickChick-PIN:' + pin, Buffer.from(salt, 'hex'), 32, SCRYPT).toString(
      'hex',
    ),
  };
}
const person = (employee, name, role, pin = null) => ({
  edge_staff_id: edgeStaffId(employee, role),
  employee_id: employee,
  name,
  role,
  pin,
});
const roster = (branch, version, staff, patch = {}) => ({
  schema_version: 1,
  roster_id: randomUUID(),
  branch_id: branch,
  version,
  created_at: '2026-12-05T10:00:00.000Z',
  pin_key: PIN_KEY,
  staff,
  ...patch,
});
const delivery = (value) => ({ roster: value, checksum: hashJson(value) });
const receipt = (value, reason) => ({
  roster_id: value.roster_id,
  branch_id: value.branch_id,
  version: value.version,
  checksum: hashJson(value),
  result: reason ? 'rejected' : 'applied',
  ...(reason ? { reason } : {}),
});
const count = async (pool, table, where = 'true', values = []) =>
  Number((await pool.query(`SELECT count(*) FROM ${table} WHERE ${where}`, values)).rows[0].count);
const account = async (pool, id) =>
  (await pool.query('SELECT name,role,active FROM local_staff WHERE id=$1', [id])).rows[0];
const pinLogin = async (pool, id) =>
  (await pool.query('SELECT login FROM local_staff_pins WHERE staff_id=$1', [id])).rows[0]?.login;
/** A fresh active terminal of the branch (PIN login counts failures per terminal). */
async function terminal(pool, branch) {
  const id = randomUUID();
  await pool.query('INSERT INTO local_terminals(id,branch_id) VALUES($1,$2)', [id, branch]);
  return id;
}
const login = (pool, branch, terminalId, pin) =>
  loginStaffPin(pool, branch, { pin, terminal_id: terminalId });

/** Runs `run` with a migration directory of the edge before `prefix` (repo files below it). */
async function before(prefix, run) {
  const dir = await mkdtemp(join(tmpdir(), `pickchick-edge-before-${prefix}-`));
  try {
    const source = join(root, 'db', 'edge', 'migrations');
    for (const name of await readdir(source))
      if (/^\d{3}_[a-z_]+\.sql$/.test(name) && name < prefix)
        await copyFile(join(source, name), join(dir, name));
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function fakeCloud(handler) {
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      const call = { path: req.url, body: JSON.parse(body || 'null'), headers: req.headers };
      calls.push(call);
      const [status, answer] = await handler(call);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('apply: new people with a roster PIN, a script PIN keeps working, rename, role change, drop and return', () =>
  withSyncDatabases(async (c) => {
    const pool = c.edge.pool;
    const anna = randomUUID(),
      boris = randomUUID(),
      vera = randomUUID();
    // Before 035 the operator path made Boris a cashier with a script PIN (local key).
    const operator = await provisionStaff(pool, c.branch, {
      staff_id: edgeStaffId(boris, 'cashier'),
      terminal_id: randomUUID(),
      name: 'Борис',
      role: 'cashier',
    });
    await setStaffPin(pool, c.branch, staffAuth(operator), '5555');
    // The shared kitchen login is never on a roster and is never touched.
    const kitchen = await provisionStaff(pool, c.branch, {
      staff_id: randomUUID(),
      terminal_id: operator.terminal_id,
      name: 'Кухня',
      role: 'kitchen',
    });
    assert.equal(await readActiveStaffRoster(pool, c.branch), null);
    assert.deepEqual(await staffRosterReport(pool, c.branch), { active: null, accepts: [1] });

    const annaPin = cloudPin('1234');
    const v1 = roster(c.branch, 1, [
      person(anna, ' Анна ', 'cashier', annaPin),
      person(boris, 'Борис', 'cashier'),
    ]);
    assert.ok(StaffRosterSchema.safeParse(v1).success, 'the fixture is a contract roster');
    assert.deepEqual(await applyStaffRoster(pool, c.branch, delivery(v1)), receipt(v1));
    const annaId = edgeStaffId(anna, 'cashier'),
      borisId = edgeStaffId(boris, 'cashier');
    assert.deepEqual(await account(pool, annaId), { name: 'Анна', role: 'cashier', active: true });
    assert.equal(await pinLogin(pool, annaId), annaPin.login);
    assert.deepEqual(
      (
        await pool.query(
          'SELECT staff_id,employee_id,role,state,pin_login,version FROM staff_roster_accounts ORDER BY staff_id',
        )
      ).rows,
      [
        {
          staff_id: annaId,
          employee_id: anna,
          role: 'cashier',
          state: 'active',
          pin_login: annaPin.login,
          version: 1,
        },
        {
          staff_id: borisId,
          employee_id: boris,
          role: 'cashier',
          state: 'active',
          pin_login: null,
          version: 1,
        },
      ].sort((a, b) => a.staff_id.localeCompare(b.staff_id)),
    );
    // Boris was adopted: his script PIN stays (no roster PIN for him).
    const borisScriptLogin = await pinLogin(pool, borisId);
    assert.ok(borisScriptLogin);
    // The snapshot keeps who is on the roster, no key and no PIN material.
    const snapshot = (await pool.query('SELECT payload,checksum FROM staff_roster_snapshots'))
      .rows[0];
    assert.equal(snapshot.checksum, hashJson(v1));
    assert.equal(snapshot.payload.pin_key, undefined);
    assert.deepEqual(snapshot.payload.staff[0].pin, { algorithm: 'scrypt-v1' });
    assert.equal(snapshot.payload.staff[1].pin, null);
    assert.ok(!JSON.stringify(snapshot.payload).includes(annaPin.verifier));
    assert.deepEqual((await pool.query('SELECT pin_key FROM staff_roster_pin_keys')).rows, [
      { pin_key: PIN_KEY },
    ]);
    assert.deepEqual(
      (
        await pool.query(
          "SELECT staff_id,action FROM local_audit WHERE action LIKE 'staff.roster_%' ORDER BY action",
        )
      ).rows.map((r) => [r.staff_id, r.action]),
      [
        [borisId, 'staff.roster_adopted'],
        [annaId, 'staff.roster_pin_set'],
        [annaId, 'staff.roster_provisioned'],
      ],
    );
    assert.deepEqual(await readActiveStaffRoster(pool, c.branch).then((a) => a.version), 1);

    // PIN login: the roster PIN (cloud key) and the script PIN (local key) both work.
    const desk = await terminal(pool, c.branch);
    const annaSession = await login(pool, c.branch, desk, '1234');
    assert.deepEqual(
      [annaSession.staff_id, annaSession.role, annaSession.name],
      [annaId, 'cashier', 'Анна'],
    );
    assert.equal((await login(pool, c.branch, desk, '5555')).staff_id, borisId);
    await assert.rejects(login(pool, c.branch, desk, '9999'), { code: 'UNAUTHORIZED' });
    // Manager approvals find a roster PIN the same way.
    assert.equal((await verifyStaffPin(pool, c.branch, desk, annaId, '1234')).staff_id, annaId);
    // The kitchen login and its sessions are untouched.
    assert.deepEqual(await account(pool, kitchen.staff_id), {
      name: 'Кухня',
      role: 'kitchen',
      active: true,
    });

    // v2: Anna renamed and promoted (old account revoked with its sessions, PIN moves to the new
    // account), Boris gets a roster PIN (replaces his script PIN), Vera joins.
    const borisPin = cloudPin('2468');
    const v2 = roster(c.branch, 2, [
      person(anna, 'Анна Петрова', 'shift_manager', annaPin),
      person(boris, 'Борис', 'cashier', borisPin),
      person(vera, 'Вера', 'cashier', cloudPin('1357')),
    ]);
    assert.deepEqual(await applyStaffRoster(pool, c.branch, delivery(v2)), receipt(v2));
    const annaManager = edgeStaffId(anna, 'shift_manager');
    assert.deepEqual(await account(pool, annaId), { name: 'Анна', role: 'cashier', active: false });
    assert.equal(await count(pool, 'staff_sessions', 'staff_id=$1 AND NOT revoked', [annaId]), 0);
    assert.equal(await pinLogin(pool, annaId), undefined);
    assert.deepEqual(await account(pool, annaManager), {
      name: 'Анна Петрова',
      role: 'shift_manager',
      active: true,
    });
    assert.equal(await pinLogin(pool, annaManager), annaPin.login);
    assert.equal(await pinLogin(pool, borisId), borisPin.login);
    // Boris's change of PIN ends his sessions, as a PIN reset by script does.
    assert.equal(await count(pool, 'staff_sessions', 'staff_id=$1 AND NOT revoked', [borisId]), 0);
    const desk2 = await terminal(pool, c.branch);
    assert.equal((await login(pool, c.branch, desk2, '1234')).role, 'shift_manager');
    assert.equal((await login(pool, c.branch, desk2, '2468')).staff_id, borisId);
    await assert.rejects(login(pool, c.branch, desk2, '5555'), { code: 'UNAUTHORIZED' });

    // v3: Boris's roster PIN reset (no PIN), Vera dropped. Anna's script PIN set meanwhile by the
    // operator stays (the roster removes only its own PIN).
    const v3 = roster(c.branch, 3, [
      person(anna, 'Анна Петрова', 'shift_manager', annaPin),
      person(boris, 'Борис', 'cashier'),
    ]);
    assert.deepEqual(await applyStaffRoster(pool, c.branch, delivery(v3)), receipt(v3));
    const veraId = edgeStaffId(vera, 'cashier');
    assert.equal(await pinLogin(pool, borisId), undefined);
    assert.equal((await account(pool, borisId)).active, true);
    assert.equal((await account(pool, veraId)).active, false);
    assert.equal(await pinLogin(pool, veraId), undefined);
    assert.equal(
      (await pool.query('SELECT state FROM staff_roster_accounts WHERE staff_id=$1', [veraId]))
        .rows[0].state,
      'revoked',
    );
    // v4: Vera returns (revoked by a roster, so re-activated) and Anna goes back to cashier: her
    // cashier account, revoked by the v2 roster, comes back too.
    const v4 = roster(c.branch, 4, [
      person(anna, 'Анна Петрова', 'cashier', annaPin),
      person(vera, 'Вера', 'cashier', cloudPin('8642')),
    ]);
    assert.deepEqual(await applyStaffRoster(pool, c.branch, delivery(v4)), receipt(v4));
    assert.deepEqual(await account(pool, annaId), {
      name: 'Анна Петрова',
      role: 'cashier',
      active: true,
    });
    assert.equal((await account(pool, annaManager)).active, false);
    assert.equal((await account(pool, borisId)).active, false);
    assert.equal((await account(pool, veraId)).active, true);
    const desk3 = await terminal(pool, c.branch);
    assert.equal((await login(pool, c.branch, desk3, '8642')).staff_id, veraId);
    assert.equal((await login(pool, c.branch, desk3, '1234')).staff_id, annaId);
    assert.deepEqual(await account(pool, kitchen.staff_id), {
      name: 'Кухня',
      role: 'kitchen',
      active: true,
    });
    assert.equal(await count(pool, 'staff_roster_snapshots'), 4);
    assert.equal(await count(pool, 'staff_roster_receipts', "result='applied'"), 4);
  }));

test('rejections keep the previous version and commit only the receipt; replays are idempotent', () =>
  withSyncDatabases(async (c) => {
    const pool = c.edge.pool;
    const anna = randomUUID(),
      boris = randomUUID();
    const annaPin = cloudPin('1234');
    const v1 = roster(c.branch, 1, [person(anna, 'Анна', 'cashier', annaPin)]);
    assert.deepEqual(await applyStaffRoster(pool, c.branch, delivery(v1)), receipt(v1));
    const state = async () => ({
      staff: (await pool.query('SELECT id,name,role,active FROM local_staff ORDER BY id')).rows,
      pins: (
        await pool.query(
          'SELECT staff_id,login,salt,verifier FROM local_staff_pins ORDER BY staff_id',
        )
      ).rows,
      sessions: (await pool.query('SELECT id,revoked FROM staff_sessions ORDER BY id')).rows,
      accounts: (await pool.query('SELECT * FROM staff_roster_accounts ORDER BY staff_id')).rows,
      active: await readActiveStaffRoster(pool, c.branch),
      snapshots: await count(pool, 'staff_roster_snapshots'),
      keys: (await pool.query('SELECT pin_key FROM staff_roster_pin_keys')).rows,
    });

    // Replay: the stored receipt, nothing new. A different version under the same id: CONFLICT.
    assert.deepEqual(await applyStaffRoster(pool, c.branch, delivery(v1)), receipt(v1));
    assert.equal(await count(pool, 'staff_roster_receipts'), 1);
    await assert.rejects(
      applyStaffRoster(pool, c.branch, delivery({ ...v1, created_at: '2026-12-05T11:00:00Z' })),
      { code: 'CONFLICT' },
    );
    // Integrity failures get no receipt: another branch, a wrong checksum, a broken envelope.
    await assert.rejects(applyStaffRoster(pool, c.branch, delivery(roster(randomUUID(), 2, []))), {
      code: 'CONFLICT',
    });
    await assert.rejects(
      applyStaffRoster(pool, c.branch, {
        roster: roster(c.branch, 2, []),
        checksum: '0'.repeat(64),
      }),
      { code: 'CONFLICT' },
    );
    await assert.rejects(applyStaffRoster(pool, c.branch, { roster: {} }), {
      code: 'INVALID_REQUEST',
    });
    assert.equal(await count(pool, 'staff_roster_receipts'), 1);

    // An outside account (set up by hand) already holds Boris's PIN login.
    const outsider = await provisionStaff(pool, c.branch, {
      staff_id: randomUUID(),
      terminal_id: randomUUID(),
      name: 'Вручную',
      role: 'cashier',
    });
    const borisPin = cloudPin('4321');
    await pool.query(
      `INSERT INTO local_staff_pins(staff_id,branch_id,login,salt,verifier) VALUES($1,$2,$3,$4,$5)`,
      [outsider.staff_id, c.branch, borisPin.login, borisPin.salt, borisPin.verifier],
    );
    const before = await state();
    const cases = [
      // Schema first, then the contract (worker), then the contract again (function), version.
      [roster(c.branch, 2, [], { schema_version: 2 }), 'SCHEMA_UNSUPPORTED'],
      [roster(c.branch, 2, [person(boris, '', 'cashier')]), 'INVALID_ROSTER'],
      [
        roster(c.branch, 2, [{ ...person(boris, 'Борис', 'cashier'), role: 'kitchen' }]),
        'INVALID_ROSTER',
      ],
      // An edge id that is not edgeStaffId(employee, role): found by the function itself.
      [
        roster(c.branch, 2, [
          { ...person(boris, 'Борис', 'cashier'), edge_staff_id: outsider.staff_id },
        ]),
        'INVALID_ROSTER',
      ],
      [
        roster(c.branch, 2, [
          {
            ...person(boris, 'Борис', 'cashier'),
            edge_staff_id: edgeStaffId(boris, 'shift_manager'),
          },
        ]),
        'INVALID_ROSTER',
      ],
      [
        roster(c.branch, 1, [person(anna, 'Анна Иванова', 'cashier', annaPin)]),
        'VERSION_NOT_NEWER',
      ],
      [
        roster(c.branch, 2, [
          person(anna, 'Анна Иванова', 'cashier', annaPin),
          person(boris, 'Борис', 'cashier', borisPin),
        ]),
        'PIN_CONFLICT',
      ],
    ];
    for (const [value, reason] of cases) {
      assert.deepEqual(
        await applyStaffRoster(pool, c.branch, delivery(value)),
        receipt(value, reason),
        reason,
      );
      assert.deepEqual(await state(), before, reason);
    }
    // The function refuses a bad id even when the worker check is skipped.
    const forged = roster(c.branch, 2, [
      { ...person(boris, 'Борис', 'cashier'), edge_staff_id: outsider.staff_id },
    ]);
    assert.deepEqual(
      (
        await pool.query('SELECT * FROM staff_roster_apply($1::jsonb,$2,NULL)', [
          JSON.stringify(forged),
          hashJson(forged),
        ])
      ).rows,
      [{ roster_result: 'rejected', roster_reason: 'INVALID_ROSTER' }],
    );
    assert.equal((await account(pool, outsider.staff_id)).name, 'Вручную');

    // The operator revoked Anna's roster account: a roster that lists her is refused for good.
    await revokeStaff(pool, c.branch, edgeStaffId(anna, 'cashier'));
    const revoked = roster(c.branch, 3, [person(anna, 'Анна', 'cashier', annaPin)]);
    assert.deepEqual(
      await applyStaffRoster(pool, c.branch, delivery(revoked)),
      receipt(revoked, 'ACCOUNT_REVOKED'),
    );
    assert.equal((await account(pool, edgeStaffId(anna, 'cashier'))).active, false);
    // Without her (she moved to manager in the back office) the roster applies.
    const moved = roster(c.branch, 4, [person(anna, 'Анна', 'shift_manager', annaPin)]);
    assert.deepEqual(await applyStaffRoster(pool, c.branch, delivery(moved)), receipt(moved));
    assert.equal((await readActiveStaffRoster(pool, c.branch)).version, 4);
    // Every verdict was recorded once; replays of rejections answer the stored verdict.
    assert.equal(await count(pool, 'staff_roster_receipts'), cases.length + 4);
    const [first] = cases[0];
    assert.deepEqual(
      await applyStaffRoster(pool, c.branch, delivery(first)),
      receipt(first, 'SCHEMA_UNSUPPORTED'),
    );
    // Receipts and snapshots are final.
    await assert.rejects(pool.query('DELETE FROM staff_roster_receipts'), /cannot be deleted/);
    await assert.rejects(pool.query("UPDATE staff_roster_snapshots SET checksum=repeat('0',64)"));
  }));

test('one PIN under both keys: an ambiguous PIN names nobody; the script refuses a roster PIN of someone else', () =>
  withSyncDatabases(async (c) => {
    const pool = c.edge.pool;
    const anna = randomUUID();
    const kitchen = await provisionStaff(pool, c.branch, {
      staff_id: randomUUID(),
      terminal_id: randomUUID(),
      name: 'Кухня',
      role: 'kitchen',
    });
    await setStaffPin(pool, c.branch, staffAuth(kitchen), '7777');
    // The back office gives Anna the same digits (it cannot know the local PIN).
    const v1 = roster(c.branch, 1, [person(anna, 'Анна', 'cashier', cloudPin('7777'))]);
    assert.deepEqual(await applyStaffRoster(pool, c.branch, delivery(v1)), receipt(v1));
    const desk = await terminal(pool, c.branch);
    await assert.rejects(login(pool, c.branch, desk, '7777'), { code: 'UNAUTHORIZED' });
    // Once Anna's account is revoked, the PIN names only the kitchen again.
    const v2 = roster(c.branch, 2, []);
    assert.deepEqual(await applyStaffRoster(pool, c.branch, delivery(v2)), receipt(v2));
    assert.equal((await login(pool, c.branch, desk, '7777')).staff_id, kitchen.staff_id);
    // A script PIN equal to a roster PIN of someone else is refused (CONFLICT).
    const v3 = roster(c.branch, 3, [person(anna, 'Анна', 'cashier', cloudPin('3333'))]);
    assert.deepEqual(await applyStaffRoster(pool, c.branch, delivery(v3)), receipt(v3));
    const manager = await provisionStaff(pool, c.branch, {
      staff_id: randomUUID(),
      terminal_id: kitchen.terminal_id,
      name: 'Вручную',
      role: 'shift_manager',
    });
    await assert.rejects(setStaffPin(pool, c.branch, staffAuth(manager), '3333'), {
      code: 'CONFLICT',
    });
    await setStaffPin(pool, c.branch, staffAuth(manager), '3334');
    assert.equal((await login(pool, c.branch, desk, '3333')).name, 'Анна');
  }));

test('sync over HTTP as the menu-sync role: grants, 404 unavailable, pull, apply, durable receipt; the roles stay narrow', () =>
  withSyncDatabases(async (c) => {
    const identity = await provisionDevice(c.cloud.pool, c.device);
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const role = 'sr_worker_' + suffix,
      runtimeRole = 'sr_runtime_' + suffix,
      password = randomBytes(24).toString('hex');
    let enabled = false,
      offered = null,
      receiptStatus = 200,
      restricted,
      runtime;
    const cloud = await fakeCloud(async ({ path, body }) => {
      if (!enabled) return [404, { code: 'NOT_FOUND' }];
      if (path === '/internal/v1/edge/staff-roster/pull')
        return [
          200,
          { delivery: body.active?.version >= (offered?.roster.version ?? 0) ? null : offered },
        ];
      if (path === '/internal/v1/edge/staff-roster/receipt')
        return receiptStatus === 200
          ? [200, { roster_id: body.roster_id, recorded: true }]
          : [receiptStatus, { code: 'SERVICE_UNAVAILABLE' }];
      return [404, {}];
    });
    try {
      for (const name of [role, runtimeRole])
        await c.edge.admin.query(
          `CREATE ROLE ${name} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
        );
      await c.edge.pool.query(
        menuSyncWorkerGrants(role, c.edge.schema, { stationPlans: true, registerSettings: true }),
      );
      const url = new URL(c.edge.config.databaseUrl);
      url.username = role;
      url.password = password;
      restricted = createPool(url.toString(), 2);
      // Without the 035 rights the step stays local and quiet.
      assert.equal(await staffRosterReadiness(restricted), 'grants_missing');
      assert.deepEqual(await syncStaffRosterOnce(restricted, c.branch, cloud.url, identity), {
        state: 'grants_missing',
      });
      assert.equal(cloud.calls.length, 0);
      await c.edge.pool.query(
        menuSyncWorkerGrants(role, c.edge.schema, {
          stationPlans: true,
          registerSettings: true,
          staffRoster: true,
        }),
      );
      const client = await c.edge.pool.connect();
      try {
        assert.deepEqual(
          await assertMenuSyncPrivileges(client, role, c.edge.schema, {
            databaseDefaultsRevoked: false,
            stationPlans: true,
            registerSettings: true,
            staffRoster: true,
          }),
          { role, schema: c.edge.schema, tables: 22, verified: true },
        );
        await assert.rejects(
          assertMenuSyncPrivileges(client, role, c.edge.schema, {
            databaseDefaultsRevoked: false,
            stationPlans: true,
            registerSettings: true,
          }),
          /Menu sync/,
        );
      } finally {
        client.release();
      }
      assert.deepEqual(await syncStaffRosterOnce(restricted, c.branch, cloud.url, identity), {
        state: 'unavailable',
      });
      enabled = true;
      assert.deepEqual(await syncStaffRosterOnce(restricted, c.branch, cloud.url, identity), {
        state: 'idle',
      });
      assert.deepEqual(cloud.calls.at(-1).body, { active: null, accepts: [1] });
      assert.equal(cloud.calls.at(-1).headers['x-device-id'], c.device);
      const anna = randomUUID();
      offered = delivery(roster(c.branch, 1, [person(anna, 'Анна', 'cashier', cloudPin('1234'))]));
      assert.deepEqual(await syncStaffRosterOnce(restricted, c.branch, cloud.url, identity), {
        state: 'applied',
        version: 1,
      });
      assert.deepEqual(cloud.calls.at(-1).body, receipt(offered.roster));
      assert.equal(await count(c.edge.pool, 'staff_roster_receipts', 'reported_at IS NULL'), 0);
      assert.equal((await account(c.edge.pool, edgeStaffId(anna, 'cashier'))).active, true);
      assert.deepEqual(await syncStaffRosterOnce(restricted, c.branch, cloud.url, identity), {
        state: 'idle',
      });
      assert.deepEqual(cloud.calls.at(-1).body, {
        active: { roster_id: offered.roster.roster_id, version: 1 },
        accepts: [1],
      });
      // A receipt that did not reach the cloud stays durable and goes first next time.
      offered = delivery(roster(c.branch, 2, [], { schema_version: 2 }));
      receiptStatus = 503;
      assert.deepEqual(await syncStaffRosterOnce(restricted, c.branch, cloud.url, identity), {
        state: 'rejected',
        version: 2,
        reason: 'SCHEMA_UNSUPPORTED',
      });
      assert.equal(await count(c.edge.pool, 'staff_roster_receipts', 'reported_at IS NULL'), 1);
      receiptStatus = 200;
      assert.deepEqual(await syncStaffRosterOnce(restricted, c.branch, cloud.url, identity), {
        state: 'reported',
        version: 2,
      });
      assert.equal(cloud.calls.at(-1).body.reason, 'SCHEMA_UNSUPPORTED');
      // The worker still never reads staff or credentials, nor writes a roster table itself.
      for (const sql of [
        'SELECT 1 FROM local_staff',
        'SELECT 1 FROM local_staff_pins',
        'SELECT 1 FROM staff_roster_pin_keys',
        'SELECT 1 FROM staff_roster_accounts',
        'SELECT 1 FROM staff_roster_snapshots',
        `INSERT INTO staff_roster_receipts(roster_id,branch_id,version,checksum,result)
           VALUES('${randomUUID()}','${c.branch}',9,repeat('a',64),'applied')`,
      ])
        await assert.rejects(restricted.query(sql), /permission denied/, sql);

      // The runtime reads the cloud key (PIN login) and nothing else of 035; it cannot apply.
      await applyEdgeRuntimeGrants(c.edge.pool, runtimeRole, { schema: c.edge.schema });
      url.username = runtimeRole;
      runtime = createPool(url.toString(), 2);
      assert.deepEqual((await runtime.query('SELECT pin_key FROM staff_roster_pin_keys')).rows, [
        { pin_key: PIN_KEY },
      ]);
      for (const sql of [
        'SELECT 1 FROM staff_roster_accounts',
        'SELECT 1 FROM staff_roster_receipts',
        `SELECT * FROM staff_roster_apply('{}'::jsonb, repeat('a',64), NULL)`,
      ])
        await assert.rejects(runtime.query(sql), /permission denied/, sql);
      // PIN login as the runtime role finds the roster PIN under the cloud key.
      const desk = await terminal(c.edge.pool, c.branch);
      assert.equal(
        (await login(runtime, c.branch, desk, '1234')).staff_id,
        edgeStaffId(anna, 'cashier'),
      );
      // PUBLIC holds no EXECUTE; the function is owner-rights with a pinned search_path.
      const fn = (
        await c.edge.pool.query(
          `SELECT p.prosecdef, p.proconfig, p.proacl::text AS acl FROM pg_proc p
            WHERE p.oid=to_regprocedure('staff_roster_apply(jsonb,text,text)')`,
        )
      ).rows[0];
      assert.equal(fn.prosecdef, true);
      assert.deepEqual(fn.proconfig, [`search_path=pg_catalog, ${c.edge.schema}, pg_temp`]);
      assert.ok(!/(^|[{,])=X/.test(fn.acl), fn.acl);
    } finally {
      await restricted?.end();
      await runtime?.end();
      await cloud.close();
      for (const name of [role, runtimeRole]) {
        await c.edge.admin.query(`DROP OWNED BY ${name}`).catch(() => {});
        await c.edge.admin.query(`DROP ROLE IF EXISTS ${name}`);
      }
    }
  }));

test('an edge before 035 never pulls (schema_missing) and PIN login keeps the local key', () =>
  before('035', (dir) =>
    withSyncDatabases(
      async (c) => {
        const identity = await provisionDevice(c.cloud.pool, c.device);
        const cloud = await fakeCloud(async () => [500, {}]);
        try {
          assert.equal(
            (
              await c.edge.pool.query('SELECT 1 FROM schema_migrations WHERE version=$1', [
                STAFF_ROSTER_MIGRATION,
              ])
            ).rowCount,
            0,
          );
          assert.deepEqual(await syncStaffRosterOnce(c.edge.pool, c.branch, cloud.url, identity), {
            state: 'schema_missing',
          });
          assert.equal(cloud.calls.length, 0);
          const manager = await provisionStaff(c.edge.pool, c.branch, {
            staff_id: randomUUID(),
            terminal_id: randomUUID(),
            name: 'Менеджер',
            role: 'shift_manager',
          });
          await setStaffPin(c.edge.pool, c.branch, staffAuth(manager), '2580');
          assert.equal(
            (await login(c.edge.pool, c.branch, manager.terminal_id, '2580')).staff_id,
            manager.staff_id,
          );
        } finally {
          await cloud.close();
        }
      },
      { edgeMigrationDirectory: dir },
    ),
  ));
