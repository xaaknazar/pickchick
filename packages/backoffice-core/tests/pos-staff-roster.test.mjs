// «Сотрудники и ПИН из кабинета» (owner 05.12.2026, stage 5 «Персонал», slice 1, cloud 097;
// docs/operations/backoffice-staff.md): the POS PIN set in the back office, immutable roster
// versions made by every change of the roster, the edge pull and receipt, the cabinet status.
// Unit tests of the PIN hash (byte-compatible with the edge), the envelope, the rights, the
// grants and the owner tool, then PostgreSQL. Every name and PIN is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID, scrypt } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  StaffRosterPullResponseSchema,
  StaffRosterSchema,
  STAFF_ROSTER_MAX_STAFF,
} from '@pickchick/contracts';
import { hashJson, provisionDevice } from '@pickchick/menu-sync';
import { withSyncDatabases } from '../../../tests/helpers/sync.mjs';
import {
  BACKOFFICE_P1_PERMISSIONS,
  Backoffice,
  BackofficeError,
  BackofficeErrorReasonSchema,
  P1_ROLE_PERMISSIONS,
  STAFF_PIN_PERMISSION,
  STAFF_PIN_SCRYPT,
  ScryptSlots,
  StaffPinRequest,
  backofficeOptions,
  can,
  edgeStaffId,
  pullStaffRoster,
  recordStaffRosterReceipt,
  staffPinDigestInput,
  staffPinLogin,
  staffPinMatches,
  staffPinVerifier,
  staffRosterReady,
  staffRosterWritable,
} from '../dist/index.js';
import {
  STAFF_ROSTER_RELATIONS,
  staffRosterGrants,
  staffRosterPrivileges,
} from '../../../infra/staging/staff-roster-grants.mjs';
import {
  MIGRATION_097,
  migrateStaffRoster,
  parseArguments,
} from '../../../infra/staging/staff-roster-owner.mjs';
import { Workforce } from '../dist/workforce-store.js';
import { people } from './consumption-fixture.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../../db/cloud/migrations/', import.meta.url));
const EDGE_PASSWORDS = fileURLToPath(
  new URL('../../local-orders/src/staff-passwords.ts', import.meta.url),
);
const refused = (code, reason) => (e) =>
  e instanceof BackofficeError && e.code === code && (reason === undefined || e.reason === reason);
const request = (command, reason = 'Синтетический ПИН для кассы') => ({
  request_id: randomUUID(),
  reason,
  command,
});
const setPin = (employee_id, pin) => ({ type: 'staff_pin_set', employee_id, pin });
const clearPin = (employee_id) => ({ type: 'staff_pin_clear', employee_id });

// ------------------------------------------------------------------------------- unit ----

/**
 * The edge's own derivation, written out from packages/local-orders staff-passwords.ts
 * (pinLoginName, setStaffPin, derive): the reference the cloud must match byte for byte.
 */
const edgeLogin = (key, pin) => createHmac('sha256', key).update(pin).digest('hex');
const edgeVerifier = (pin, salt) =>
  new Promise((resolve, reject) =>
    scrypt(
      'PickChick-PIN:' + pin,
      Buffer.from(salt, 'hex'),
      32,
      { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key.toString('hex'))),
    ),
  );
const VECTOR = Object.freeze({
  key: 'a1'.repeat(32),
  pin: '4821',
  salt: '5c'.repeat(32),
});
/** The pinned answers for VECTOR (the edge lane can check its own code against them). */
const STAFF_PIN_VECTOR = Object.freeze({
  login: 'bcd7e0b364489dda370f2b9dcf6d2e524d72f087b084e12dd1f3fe02a499558f',
  verifier: 'bb56ae36c40ee04193d47e25ae43f9582abd3ef87e8e005fa9112120e15312d0',
});

test('PIN hash: the edge login and scrypt-v1 verifier byte for byte (pinned vector)', async () => {
  // The edge source still derives exactly this way (a change there must change both sides).
  const edge = readFileSync(EDGE_PASSWORDS, 'utf8');
  assert.match(
    edge,
    /const SCRYPT = \{ N: 32768, r: 8, p: 3, maxmem: 64 \* 1024 \* 1024 \} as const;/,
  );
  assert.match(edge, /createHmac\('sha256', key\)\.update\(pin\)\.digest\('hex'\)/);
  assert.match(edge, /'PickChick-PIN:' \+ pin/);
  assert.match(edge, /scrypt\(password, Buffer\.from\(salt, 'hex'\), 32, SCRYPT,/);
  assert.match(edge, /randomBytes\(32\)\.toString\('hex'\)/);
  assert.deepEqual({ ...STAFF_PIN_SCRYPT }, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });

  // The key is used as its hex TEXT, never decoded (the edge passes the `secret` column string).
  const login = staffPinLogin(VECTOR.key, VECTOR.pin);
  assert.equal(login, edgeLogin(VECTOR.key, VECTOR.pin));
  assert.notEqual(
    login,
    createHmac('sha256', Buffer.from(VECTOR.key, 'hex')).update(VECTOR.pin).digest('hex'),
  );
  assert.equal(login, STAFF_PIN_VECTOR.login);
  const hashed = await staffPinVerifier(VECTOR.pin, VECTOR.salt);
  assert.deepEqual(hashed, {
    algorithm: 'scrypt-v1',
    salt: VECTOR.salt,
    verifier: await edgeVerifier(VECTOR.pin, VECTOR.salt),
  });
  assert.equal(hashed.verifier, STAFF_PIN_VECTOR.verifier);
  assert.match(hashed.verifier, /^[a-f0-9]{64}$/);
  assert.equal(await staffPinMatches(VECTOR.pin, hashed.salt, hashed.verifier), true);
  assert.equal(await staffPinMatches('4822', hashed.salt, hashed.verifier), false);
  // A new salt every time: 32 random bytes in hex.
  const a = await staffPinVerifier(VECTOR.pin);
  const b = await staffPinVerifier(VECTOR.pin);
  assert.match(a.salt, /^[a-f0-9]{64}$/);
  assert.notEqual(a.salt, b.salt);
  assert.notEqual(a.verifier, b.verifier);
  for (const pin of ['482', '48210', '48a1', '', ' 4821'])
    await assert.rejects(staffPinVerifier(pin), refused('INVALID_REQUEST'));
});

test('scrypt slots: two at once, a short queue, the rest SERVICE_UNAVAILABLE', async () => {
  const slots = new ScryptSlots(2, 1, 50);
  await slots.acquire();
  await slots.acquire();
  assert.equal(slots.inUse, 2);
  const waiting = slots.acquire();
  assert.equal(slots.queued, 1);
  await assert.rejects(slots.acquire(), refused('SERVICE_UNAVAILABLE'));
  slots.release();
  await waiting;
  assert.equal(slots.inUse, 2);
  const late = slots.acquire();
  await assert.rejects(late, refused('SERVICE_UNAVAILABLE'));
  slots.release();
  slots.release();
  assert.equal(slots.inUse, 0);
});

test('envelope: 4 digits only, the digest input never holds the PIN', () => {
  const id = randomUUID();
  for (const ok of [request(setPin(id, '0000')), request(clearPin(id))])
    assert.equal(StaffPinRequest.safeParse(ok).success, true);
  for (const bad of [
    request(setPin(id, '123')),
    request(setPin(id, '12345')),
    request(setPin(id, 1234)),
    request(setPin('x', '1234')),
    request({ ...setPin(id, '1234'), extra: true }),
    request({ ...clearPin(id), pin: '1234' }),
    request(setPin(id, '1234'), 'ок'),
  ])
    assert.equal(StaffPinRequest.safeParse(bad).success, false, JSON.stringify(bad.command));
  const req = StaffPinRequest.parse(request(setPin(id, '7391')));
  const input = staffPinDigestInput(req);
  assert.doesNotMatch(JSON.stringify(input), /7391/);
  assert.equal(input.command.pin, 'redacted');
  assert.equal(input.request_id, req.request_id);
  const clear = StaffPinRequest.parse(request(clearPin(id)));
  assert.equal(staffPinDigestInput(clear), clear);
  for (const reason of [
    'STAFF_PIN_TAKEN',
    'STAFF_PIN_NO_ACCESS',
    'STAFF_ROSTER_LIMIT',
    'STAFF_ROSTER_READ_ONLY',
  ])
    assert.equal(BackofficeErrorReasonSchema.safeParse(reason).success, true, reason);
});

test('right staff.pin: the manager only, the P1 permission before audit.read; flag from the env', () => {
  assert.equal(STAFF_PIN_PERMISSION, 'staff.pin');
  assert.equal(BACKOFFICE_P1_PERMISSIONS.at(-2), 'staff.pin');
  assert.equal(can('manager', 'staff.pin'), true);
  for (const role of ['shift_manager', 'accountant', 'analyst']) {
    assert.equal(can(role, 'staff.pin'), false, role);
    assert.equal(P1_ROLE_PERMISSIONS[role].includes('staff.pin'), false);
  }
  assert.equal(backofficeOptions({}).staffRosterEnabled, false);
  assert.equal(
    backofficeOptions({ BACKOFFICE_STAFF_ROSTER_ENABLED: 'true' }).staffRosterEnabled,
    true,
  );
  assert.throws(() => backofficeOptions({ BACKOFFICE_STAFF_ROSTER_ENABLED: '1' }));
});

test('grants: on = SELECT, write = INSERT and the PIN/delivery/edge columns, off = nothing', () => {
  assert.deepEqual(STAFF_ROSTER_RELATIONS, [
    'bo_pos_staff_pin_keys',
    'bo_pos_staff_pins',
    'bo_pos_staff_rosters',
    'bo_pos_staff_roster_deliveries',
    'bo_pos_staff_roster_receipts',
    'bo_pos_staff_roster_edge_state',
  ]);
  assert.deepEqual(staffRosterPrivileges({ enabled: false }), {});
  const on = staffRosterPrivileges({ enabled: true });
  for (const name of STAFF_ROSTER_RELATIONS)
    assert.deepEqual(on[name], { table: ['SELECT'], columns: [] });
  const write = staffRosterPrivileges({ enabled: true, write: true });
  assert.deepEqual(write.bo_pos_staff_pin_keys, { table: ['SELECT', 'INSERT'], columns: [] });
  assert.deepEqual(write.bo_pos_staff_rosters, { table: ['SELECT', 'INSERT'], columns: [] });
  assert.deepEqual(write.bo_pos_staff_pins.columns, [
    'algorithm',
    'login',
    'salt',
    'verifier',
    'revision',
    'set_at',
    'set_by',
  ]);
  assert.throws(() => staffRosterPrivileges({ enabled: false, write: true }));
  const sql = staffRosterGrants('pickchick_app', { enabled: true, write: true });
  for (const name of STAFF_ROSTER_RELATIONS)
    assert.match(sql, new RegExp(`REVOKE ALL ON "public"."${name}" FROM "pickchick_app"`));
  assert.doesNotMatch(sql, /DELETE|TRUNCATE/);
  assert.doesNotMatch(staffRosterGrants('pickchick_app', { enabled: false }), /GRANT/);
  assert.throws(() => staffRosterGrants('bad role', { enabled: true }));
  assert.deepEqual(parseArguments(['grants', 'write']), {
    command: 'grants',
    enabled: true,
    write: true,
  });
  assert.deepEqual(parseArguments(['inspect-097']), { command: 'inspect-097' });
  assert.throws(() => parseArguments(['grants']));
  assert.throws(() => parseArguments(['deploy-097', '--force']));
  assert.throws(() => parseArguments(['deploy-096']));
});

function ledger(upTo, missing = []) {
  const rows = readdirSync(MIGRATIONS)
    .filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n) && n < upTo && !missing.includes(n))
    .sort()
    .map((version) => ({
      version,
      scope: 'cloud',
      checksum: createHash('sha256')
        .update(readFileSync(MIGRATIONS + version, 'utf8'))
        .digest('hex'),
    }));
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      if (/^SELECT version,checksum,scope FROM schema_migrations/.test(sql)) return { rows };
      queries.push(params ? params[0] : sql.slice(0, 40));
      return { rows: [] };
    },
  };
}

test('deploy-097: only 097 pending (078/083 tolerated), 096 applied, never twice', async () => {
  const ok = ledger(MIGRATION_097);
  assert.deepEqual(await migrateStaffRoster(ok, MIGRATIONS), [MIGRATION_097]);
  assert.deepEqual(
    ok.queries.filter((q) => /^\d{3}_/.test(q)),
    [MIGRATION_097],
  );
  const tolerated = ledger(MIGRATION_097, ['083_cloud_webkassa_receipts.sql']);
  assert.deepEqual(await migrateStaffRoster(tolerated, MIGRATIONS), [MIGRATION_097]);
  for (const [client, error] of [
    [ledger(MIGRATION_097, ['096_cloud_wolt_channel.sql']), /096 is not applied/],
    [
      ledger(MIGRATION_097, ['095_cloud_backoffice_cash_shift_acceptances.sql']),
      /Unexpected pending/,
    ],
    [ledger('098'), /Already deployed/],
  ]) {
    await assert.rejects(migrateStaffRoster(client, MIGRATIONS), error);
    assert.deepEqual(client.queries, []);
  }
});

// ------------------------------------------------------------------------- PostgreSQL ----

const card = (name, pos_access, extra = {}) => ({
  name,
  role: 'cashier',
  active: true,
  note: '',
  pos_access,
  ...extra,
});
const ON = { rolesEnabled: true, staffPositionsEnabled: true, staffRosterEnabled: true };

async function cabinet(c, options = ON) {
  const roles = await people(c);
  const bo = new Backoffice(c.cloud.pool, true, options);
  const revisions = new Map();
  const save = async (id, payload, token = roles.manager.token) => {
    const r = await bo.command(
      token,
      c.branch,
      request({
        type: 'save',
        kind: 'employee',
        id,
        expected_revision: revisions.get(id) ?? 0,
        payload,
      }),
    );
    revisions.set(id, r.revision);
    return r;
  };
  const pin = (command, token = roles.manager.token) =>
    bo.command(token, c.branch, request(command));
  const status = (token = roles.manager.token) =>
    bo.ops(token, c.branch, 'staff-roster', { delivery: 'status' });
  const versions = async () =>
    (
      await c.cloud.pool.query(
        'SELECT version,payload,checksum FROM bo_pos_staff_rosters WHERE branch_id=$1 ORDER BY version',
        [c.branch],
      )
    ).rows;
  return { ...roles, bo, save, pin, status, versions, revisions };
}

test('097: keys, versions and receipts are immutable, PINs never deleted and only move forward', () =>
  withSyncDatabases(async (c) => {
    const { manager } = await people(c);
    const q = (sql, params) => c.cloud.pool.query(sql, params);
    await q('INSERT INTO bo_pos_staff_pin_keys(branch_id,secret) VALUES($1,$2)', [
      c.branch,
      'b'.repeat(64),
    ]);
    await assert.rejects(
      q('UPDATE bo_pos_staff_pin_keys SET secret=$2 WHERE branch_id=$1', [
        c.branch,
        'c'.repeat(64),
      ]),
    );
    await assert.rejects(q('DELETE FROM bo_pos_staff_pin_keys WHERE branch_id=$1', [c.branch]));
    const employee = randomUUID();
    const insertPin = (login, who = employee) =>
      q(
        `INSERT INTO bo_pos_staff_pins(branch_id,employee_id,algorithm,login,salt,verifier,revision,set_by)
         VALUES($1,$2,'scrypt-v1',$3,$4,$4,1,$5)`,
        [c.branch, who, login, 'd'.repeat(64), manager.actor_id],
      );
    await insertPin('e'.repeat(64));
    // Two people of a branch never share a login.
    await assert.rejects(insertPin('e'.repeat(64), randomUUID()), { code: '23505' });
    // Half a PIN is refused; a cleared PIN is all NULL.
    await assert.rejects(
      q('UPDATE bo_pos_staff_pins SET login=NULL,revision=2 WHERE employee_id=$1', [employee]),
      { code: '23514' },
    );
    await assert.rejects(
      q(
        'UPDATE bo_pos_staff_pins SET login=NULL,salt=NULL,verifier=NULL,algorithm=NULL WHERE employee_id=$1',
        [employee],
      ),
      { code: '23514' },
    );
    await q(
      'UPDATE bo_pos_staff_pins SET login=NULL,salt=NULL,verifier=NULL,algorithm=NULL,revision=2 WHERE employee_id=$1',
      [employee],
    );
    await assert.rejects(q('DELETE FROM bo_pos_staff_pins WHERE employee_id=$1', [employee]), {
      code: '23514',
    });
    const id = randomUUID();
    const roster = {
      schema_version: 1,
      roster_id: id,
      branch_id: c.branch,
      version: 1,
      created_at: new Date().toISOString(),
      pin_key: 'b'.repeat(64),
      staff: [],
    };
    const insert = (payload) =>
      q(
        `INSERT INTO bo_pos_staff_rosters(id,branch_id,organization_id,version,schema_version,payload,checksum,actor_id)
         VALUES($1,$2,$3,1,1,$4,$5,$6)`,
        [id, c.branch, c.org, payload, hashJson(payload), manager.actor_id],
      );
    await assert.rejects(insert({ ...roster, version: 2 }), { code: '23514' });
    await assert.rejects(insert({ ...roster, pin_key: 'x' }), { code: '23514' });
    await insert(roster);
    await assert.rejects(q('UPDATE bo_pos_staff_rosters SET created_at=now() WHERE id=$1', [id]));
    await assert.rejects(q('DELETE FROM bo_pos_staff_rosters WHERE id=$1', [id]));
  }));

test('PIN from the cabinet: access, uniqueness, versions, nothing plain anywhere, pull, receipt', () =>
  withSyncDatabases(async (c) => {
    const s = await cabinet(c);
    const A = randomUUID(),
      B = randomUUID(),
      C = randomUUID(),
      D = randomUUID();
    // Nobody with access to the cash desk yet: no version.
    await s.save(C, card('Синтетический жарщик', 'none', { position_code: 'fryer' }));
    assert.deepEqual(await s.versions(), []);
    let view = await s.status();
    assert.equal(view.version, null);
    assert.equal(view.delivery.state, 'none');
    assert.equal(view.can_edit, true);
    // The first card with access makes version 1, the second version 2.
    await s.save(A, card('Синтетическая Алия', 'cashier', { position_code: 'cashier' }));
    await s.save(B, card('Синтетический Бек', 'shift_manager', { position_code: 'shift_manager' }));
    await s.save(D, card('Синтетический уволенный', 'cashier', { active: false }));
    let versions = await s.versions();
    assert.deepEqual(
      versions.map((v) => v.version),
      [1, 2],
    );
    const v2 = StaffRosterSchema.parse(versions[1].payload);
    assert.equal(versions[1].checksum, hashJson(versions[1].payload));
    assert.deepEqual(
      v2.staff.map((e) => [e.employee_id, e.role, e.edge_staff_id, e.pin]),
      [
        [A, 'cashier', edgeStaffId(A, 'cashier'), null],
        [B, 'shift_manager', edgeStaffId(B, 'shift_manager'), null],
      ].sort((x, y) => (x[0] < y[0] ? -1 : 1)),
    );
    // A change outside the roster (the note) makes no version.
    await s.save(
      A,
      card('Синтетическая Алия', 'cashier', { position_code: 'cashier', note: 'Утро' }),
    );
    assert.equal((await s.versions()).length, 2);

    // PIN: no access, unknown card, then Алия gets 4821; Бек cannot take the same PIN.
    await assert.rejects(s.pin(setPin(C, '4821')), refused('CONFLICT', 'STAFF_PIN_NO_ACCESS'));
    await assert.rejects(s.pin(setPin(D, '4821')), refused('CONFLICT', 'STAFF_PIN_NO_ACCESS'));
    await assert.rejects(s.pin(setPin(randomUUID(), '4821')), refused('NOT_FOUND'));
    const set = await s.pin(setPin(A, '4821'));
    assert.equal(set.employee_id, A);
    assert.equal(set.pin_set, true);
    assert.equal(set.changed, true);
    assert.equal(set.revision, 1);
    assert.deepEqual(
      { version: set.roster.version, changed: set.roster.changed },
      { version: 3, changed: true },
    );
    assert.doesNotMatch(JSON.stringify(set), /4821|login|salt|verifier/);
    await assert.rejects(s.pin(setPin(B, '4821')), refused('CONFLICT', 'STAFF_PIN_TAKEN'));
    // The same PIN again changes nothing; another PIN makes a new version.
    const again = await s.pin(setPin(A, '4821'));
    assert.equal(again.changed, false);
    assert.equal(again.roster.changed, false);
    await s.pin(setPin(B, '7305'));
    versions = await s.versions();
    assert.equal(versions.length, 4);
    const v4 = StaffRosterSchema.parse(versions[3].payload);
    const alia = v4.staff.find((e) => e.employee_id === A);
    const key = v4.pin_key;
    assert.equal(alia.pin.login, staffPinLogin(key, '4821'));
    assert.equal(await staffPinMatches('4821', alia.pin.salt, alia.pin.verifier), true);
    assert.equal(v4.staff.find((e) => e.employee_id === B).pin.login, staffPinLogin(key, '7305'));

    // Never plain: not in a row of the audit, the command store, the PINs or the versions.
    const plain = await c.cloud.pool.query(
      `SELECT 'audit' t FROM bo_audit WHERE branch_id=$1 AND (coalesce(before_value::text,'')
         || coalesce(after_value::text,'') || reason || action) ~ '(^|[^0-9a-f])(4821|7305)([^0-9a-f]|$)'
       UNION ALL SELECT 'commands' FROM bo_commands WHERE branch_id=$1
         AND result::text ~ '(^|[^0-9a-f])(4821|7305)([^0-9a-f]|$)'
       UNION ALL SELECT 'pins' FROM bo_pos_staff_pins p WHERE branch_id=$1
         AND row_to_json(p)::text ~ '(^|[^0-9a-f])(4821|7305)([^0-9a-f]|$)'
       UNION ALL SELECT 'rosters' FROM bo_pos_staff_rosters r WHERE branch_id=$1
         AND payload::text ~ '(^|[^0-9a-f])(4821|7305)([^0-9a-f]|$)'`,
      [c.branch],
    );
    assert.deepEqual(plain.rows, []);
    const audit = (
      await c.cloud.pool.query(
        `SELECT action,entity_id::text entity,before_value,after_value FROM bo_audit
         WHERE branch_id=$1 AND action LIKE 'staff_pin%' ORDER BY created_at`,
        [c.branch],
      )
    ).rows;
    assert.deepEqual(
      audit.map((a) => [a.action, a.entity]),
      [
        ['staff_pin_set', A],
        ['staff_pin_set', A],
        ['staff_pin_set', B],
      ],
    );
    for (const a of audit)
      assert.doesNotMatch(JSON.stringify(a), /login|salt|verifier|"pin"/, 'no PIN material');
    // The digest of a PIN command is the digest of the request without the PIN: a repeat of the
    // same request id answers the first result even with another PIN.
    const repeat = request(setPin(A, '1111'));
    const first = await s.bo.command(s.manager.token, c.branch, repeat);
    const second = await s.bo.command(s.manager.token, c.branch, {
      ...repeat,
      command: setPin(A, '2222'),
    });
    assert.deepEqual(second, first);
    const v = StaffRosterSchema.parse((await s.versions()).at(-1).payload);
    assert.equal(v.staff.find((e) => e.employee_id === A).pin.login, staffPinLogin(key, '1111'));

    // Rights: only the manager sets a PIN; every role reads the status (can_edit false).
    for (const who of [s.shift, s.accountant, s.analyst]) {
      await assert.rejects(s.pin(setPin(A, '5555'), who.token), refused('FORBIDDEN'));
      await assert.rejects(s.pin(clearPin(A), who.token), refused('FORBIDDEN'));
      const read = await s.status(who.token);
      assert.equal(read.can_edit, false);
    }
    const state = await s.bo.read(s.manager.token, c.branch);
    assert.equal(state.capabilities.staff_roster, true);
    assert.equal(state.permissions.at(-1), 'staff.pin');
    assert.ok(!(await s.bo.read(s.analyst.token, c.branch)).permissions.includes('staff.pin'));

    // Pull: the newest version, nothing once the edge serves it; receipt idempotent.
    const identity = await provisionDevice(c.cloud.pool, c.device);
    const auth = { deviceId: identity.device_id, token: identity.token };
    const pull = async (active) =>
      StaffRosterPullResponseSchema.parse(
        await pullStaffRoster(c.cloud.pool, auth, { active, accepts: [1] }),
      ).delivery;
    await assert.rejects(pullStaffRoster(c.cloud.pool, auth, { active: null }), {
      code: 'INVALID_REQUEST',
    });
    await assert.rejects(
      pullStaffRoster(
        c.cloud.pool,
        { ...auth, token: '0'.repeat(64) },
        { active: null, accepts: [1] },
      ),
      { code: 'UNAUTHORIZED' },
    );
    const delivery = await pull(null);
    const newest = (await s.versions()).at(-1);
    assert.equal(delivery.roster.version, newest.version);
    assert.equal(delivery.checksum, hashJson(delivery.roster));
    assert.equal(delivery.checksum, newest.checksum);
    view = await s.status();
    assert.equal(view.delivery.state, 'delivered');
    const active = { roster_id: delivery.roster.roster_id, version: delivery.roster.version };
    assert.equal(await pull(active), null);
    const receipt = {
      roster_id: active.roster_id,
      branch_id: c.branch,
      version: active.version,
      checksum: delivery.checksum,
      result: 'applied',
    };
    await assert.rejects(
      recordStaffRosterReceipt(c.cloud.pool, auth, { ...receipt, checksum: 'f'.repeat(64) }),
      { code: 'CONFLICT' },
    );
    await assert.rejects(
      recordStaffRosterReceipt(c.cloud.pool, auth, { ...receipt, branch_id: randomUUID() }),
      { code: 'NOT_FOUND' },
    );
    assert.deepEqual(await recordStaffRosterReceipt(c.cloud.pool, auth, receipt), {
      roster_id: active.roster_id,
      recorded: true,
    });
    assert.deepEqual(await recordStaffRosterReceipt(c.cloud.pool, auth, receipt), {
      roster_id: active.roster_id,
      recorded: true,
    });
    await assert.rejects(
      recordStaffRosterReceipt(c.cloud.pool, auth, {
        ...receipt,
        result: 'rejected',
        reason: 'PIN_CONFLICT',
      }),
      { code: 'CONFLICT' },
    );
    view = await s.status();
    assert.equal(view.delivery.state, 'applied');
    assert.equal(view.delivery.applied_version, active.version);
    assert.match(view.delivery.applied_at, /^\d{4}-/);
    assert.equal(view.staff_count, 2);
    assert.equal(view.pins_in_roster, 2);
    assert.deepEqual(
      view.pins.map((p) => [p.employee_id, p.pin_set]).sort(),
      [
        [A, true],
        [B, true],
      ].sort(),
    );
    assert.doesNotMatch(JSON.stringify(view), /login|salt|verifier|pin_key/);
    // An edge restored to an older version gets the newest again.
    assert.equal(
      (await pull({ roster_id: randomUUID(), version: 1 })).roster.version,
      active.version,
    );

    // Clearing the PIN, a name change, losing the access: each a new version; a rejection is
    // reported with its reason and not offered again.
    const cleared = await s.pin(clearPin(B));
    assert.equal(cleared.pin_set, false);
    assert.equal(cleared.changed, true);
    assert.equal((await s.pin(clearPin(B))).changed, false);
    let latest = StaffRosterSchema.parse((await s.versions()).at(-1).payload);
    assert.equal(latest.staff.find((e) => e.employee_id === B).pin, null);
    const next = await pull(active);
    const rejected = {
      roster_id: next.roster.roster_id,
      branch_id: c.branch,
      version: next.roster.version,
      checksum: next.checksum,
      result: 'rejected',
      reason: 'SOMETHING_NEW',
    };
    await recordStaffRosterReceipt(c.cloud.pool, auth, rejected);
    view = await s.status();
    assert.equal(view.delivery.state, 'rejected');
    assert.equal(view.delivery.reason, 'SOMETHING_NEW');
    assert.equal(view.delivery.applied_version, active.version);
    assert.equal(await pull(active), null);
    await s.save(A, card('Синтетическая Алия Б.', 'cashier', { position_code: 'cashier' }));
    latest = StaffRosterSchema.parse((await s.versions()).at(-1).payload);
    assert.equal(latest.staff.find((e) => e.employee_id === A).name, 'Синтетическая Алия Б.');
    assert.equal((await pull(active)).roster.version, latest.version);
    await s.save(B, card('Синтетический Бек', 'shift_manager', { active: false }));
    latest = StaffRosterSchema.parse((await s.versions()).at(-1).payload);
    assert.deepEqual(
      latest.staff.map((e) => e.employee_id),
      [A],
    );
    // A role change gives a new edge staff id, the PIN goes with the person.
    await s.save(A, card('Синтетическая Алия Б.', 'shift_manager', { position_code: 'cashier' }));
    latest = StaffRosterSchema.parse((await s.versions()).at(-1).payload);
    assert.equal(latest.staff[0].edge_staff_id, edgeStaffId(A, 'shift_manager'));
    assert.equal(latest.staff[0].pin.login, staffPinLogin(key, '1111'));
    // Versions are numbered above what the edge reports.
    await pullStaffRoster(c.cloud.pool, auth, {
      active: { roster_id: randomUUID(), version: 40 },
      accepts: [1],
    });
    await s.pin(setPin(A, '9090'));
    assert.equal((await s.versions()).at(-1).version, 41);

    // The card removed in «Смены» (workforce) leaves the roster.
    const E = randomUUID();
    await s.save(E, card('Синтетический новичок', 'cashier'));
    const wf = new Workforce(c.cloud.pool, true, { rolesEnabled: true, staffRosterEnabled: true });
    await wf.command(s.manager.token, c.branch, {
      request_id: randomUUID(),
      reason: 'Синтетическое удаление',
      command: { type: 'delete', kind: 'employee', id: E, expected_revision: s.revisions.get(E) },
    });
    latest = StaffRosterSchema.parse((await s.versions()).at(-1).payload);
    assert.equal(
      latest.staff.some((e) => e.employee_id === E),
      false,
    );
  }));

test('flag off, read-only grants, more than 200 people', () =>
  withSyncDatabases(async (c) => {
    const s = await cabinet(c, { rolesEnabled: true, staffPositionsEnabled: true });
    const A = randomUUID();
    await s.save(A, card('Синтетическая Алия', 'cashier'));
    // Flag off: no versions, no capability, an unknown command, the status view 404.
    assert.deepEqual(await s.versions(), []);
    assert.equal((await s.bo.read(s.manager.token, c.branch)).capabilities.staff_roster, undefined);
    await assert.rejects(s.pin(setPin(A, '4821')), refused('INVALID_REQUEST'));
    await assert.rejects(s.status(), refused('NOT_FOUND'));
    // The roster flag without the positions is off too.
    const half = new Backoffice(c.cloud.pool, true, {
      rolesEnabled: true,
      staffRosterEnabled: true,
    });
    await assert.rejects(
      half.command(s.manager.token, c.branch, request(setPin(A, '4821'))),
      refused('INVALID_REQUEST'),
    );

    // Grants: none, on, write for a plain role.
    const role = `staffpin_${randomUUID().slice(0, 8)}`;
    const db = await c.cloud.pool.connect();
    try {
      await db.query(`CREATE ROLE ${role}`);
      await db.query(`GRANT USAGE ON SCHEMA ${c.cloud.schema} TO ${role}`);
      await db.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${c.cloud.schema} TO ${role}`);
      await db.query(`REVOKE ALL ON ${STAFF_ROSTER_RELATIONS.join(',')} FROM ${role}`);
      await db.query('BEGIN');
      await db.query(`SET LOCAL ROLE ${role}`);
      assert.equal(await staffRosterReady(db), false);
      await db.query('RESET ROLE');
      await db.query(staffRosterGrants(role, { enabled: true }, c.cloud.schema));
      await db.query(`SET LOCAL ROLE ${role}`);
      assert.equal(await staffRosterReady(db), true);
      assert.equal(await staffRosterWritable(db), false);
      await db.query('RESET ROLE');
      await db.query(staffRosterGrants(role, { enabled: true, write: true }, c.cloud.schema));
      await db.query(`SET LOCAL ROLE ${role}`);
      assert.equal(await staffRosterWritable(db), true);
      await assert.rejects(
        db.query(`DELETE FROM ${c.cloud.schema}.bo_pos_staff_pins`),
        /permission denied/,
      );
      await db.query('ROLLBACK');
    } finally {
      await db.query('ROLLBACK').catch(() => {});
      await db.query(`DROP OWNED BY ${role}`).catch(() => {});
      await db.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
      db.release();
    }

    // More people with access than a version holds: the change is refused with its reason.
    const on = new Backoffice(c.cloud.pool, true, ON);
    for (let i = 0; i < STAFF_ROSTER_MAX_STAFF; i++)
      await c.cloud.pool.query(
        `INSERT INTO bo_records(id,branch_id,organization_id,kind,revision,payload)
         VALUES($1,$2,$3,'employee',1,$4)`,
        [randomUUID(), c.branch, c.org, card(`Синтетический ${i}`, 'cashier')],
      );
    await assert.rejects(
      on.command(s.manager.token, c.branch, request(setPin(A, '4821'))),
      refused('CONFLICT', 'STAFF_ROSTER_LIMIT'),
    );
    assert.deepEqual(await s.versions(), []);
  }));
