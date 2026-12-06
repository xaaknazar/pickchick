// «Администрирование», срез 1 «Пользователи и роли» (cloud 100; docs/operations/backoffice-admin.md):
// the role rules, the ready roles against the migration seed, the command shapes, the owner tool and
// the grants, without a database. The store over PostgreSQL is
// tests/integration/admin-users-cloud.test.mjs. Synthetic names and ids only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  AdminCommand,
  AdminRequest,
  AdminUsers,
  BACKOFFICE_ALL_PERMISSIONS,
  PERMISSION_GROUPS,
  SessionRequest,
  SYSTEM_ROLE_IDS,
  SYSTEM_ROLE_NAMES,
  backofficeUsersEnabled,
  can,
  permissionsOf,
  requirePermission,
  roleBase,
  roleOfUser,
  systemRolePermissions,
  BACKOFFICE_P1_PERMISSIONS,
  BACKOFFICE_P2_PERMISSIONS,
  BACKOFFICE_PERMISSIONS,
  featureAvailability,
  featureRightLists,
  savedRights,
  shownGroups,
  shownRights,
} from '../dist/index.js';
import {
  MIGRATION_100,
  OWNER_ROLE_ID,
  migrateAdminUsers,
  parseArguments,
} from '../../../infra/staging/admin-users-owner.mjs';
import {
  ADMIN_USERS_FUNCTIONS,
  ADMIN_USERS_RELATIONS,
  adminUsersGrants,
  adminUsersPrivileges,
} from '../../../infra/staging/admin-users-grants.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../../db/cloud/migrations/', import.meta.url));
const SQL = readFileSync(MIGRATIONS + MIGRATION_100, 'utf8');
const ID = '00000000-0000-4000-8000-000000000001';
const BRANCH = '00000000-0000-4000-8000-000000000002';
const user = (over = {}) => ({
  id: '00000000-0000-4000-8000-0000000000aa',
  code: 'cashier_lead',
  name: 'Старший кассир',
  base_role: 'shift_manager',
  permissions: ['reports.read', 'stops.write'],
  system: false,
  ...over,
});

test('ready roles: the rights of the code, «Владелец» = управляющий + admin.users, same as the seed', () => {
  const seeded = new Map(
    [
      ...SQL.matchAll(
        /\('(b0000100-[0-9a-f-]+)',NULL,'([a-z_]+)','([^']+)','([a-z_]+)',ARRAY\[([^\]]*)\],true,1\)/g,
      ),
    ].map((m) => [
      m[2],
      {
        id: m[1],
        name: m[3],
        base: m[4],
        rights: [...m[5].matchAll(/'([a-z_.]+)'/g)].map((x) => x[1]),
      },
    ]),
  );
  assert.deepEqual([...seeded.keys()], Object.keys(SYSTEM_ROLE_IDS));
  for (const [code, row] of seeded) {
    assert.equal(row.id, SYSTEM_ROLE_IDS[code]);
    assert.equal(row.name, SYSTEM_ROLE_NAMES[code]);
    assert.equal(row.base, code);
    // 101 («Журнал событий») gives audit.read to the owner, the manager and the accountant and
    // 102 («Настройки точки») admin.settings to the owner by an update of the seed
    // (event-journal-unit, branch-settings-unit); the 100 seed is the code without them.
    assert.deepEqual(
      row.rights,
      systemRolePermissions(code).filter((p) => p !== 'audit.read' && p !== 'admin.settings'),
      code,
    );
  }
  assert.equal(OWNER_ROLE_ID, SYSTEM_ROLE_IDS.owner);
  const owner = systemRolePermissions('owner');
  assert.deepEqual(owner, [...systemRolePermissions('manager'), 'admin.users', 'admin.settings']);
  for (const code of ['manager', 'shift_manager', 'accountant', 'analyst'])
    assert.ok(!systemRolePermissions(code).includes('admin.users'), code);
  // Every right of the matrices has a place on the «Роли» screen, exactly once.
  const listed = PERMISSION_GROUPS.flatMap((g) => g.permissions.map((p) => p.code));
  assert.deepEqual([...listed].sort(), [...BACKOFFICE_ALL_PERMISSIONS].sort());
  assert.equal(new Set(listed).size, listed.length);
  for (const g of PERMISSION_GROUPS)
    for (const text of [g.title, ...g.permissions.map((p) => p.title)])
      assert.doesNotMatch(text, /[—–]|тест/i);
});

test('roleOfUser: a ready role is its code role, the owner an object, an own role its known rights', () => {
  for (const code of ['manager', 'shift_manager', 'accountant', 'analyst'])
    assert.equal(
      roleOfUser(user({ id: SYSTEM_ROLE_IDS[code], code, base_role: code, system: true })),
      code,
    );
  const owner = roleOfUser(
    user({ id: SYSTEM_ROLE_IDS.owner, code: 'owner', base_role: 'owner', system: true }),
  );
  assert.equal(typeof owner, 'object');
  assert.equal(roleBase(owner), 'manager');
  assert.ok(can(owner, 'admin.users'));
  assert.ok(can(owner, 'finance.write'));
  assert.ok(
    permissionsOf(owner, BACKOFFICE_P1_PERMISSIONS, BACKOFFICE_P2_PERMISSIONS).includes(
      'admin.users',
    ),
  );
  for (const code of ['manager', 'shift_manager', 'accountant', 'analyst'])
    assert.ok(!can(code, 'admin.users'), code);
  // An own role: only what it stores, never admin.users, unknown rights dropped.
  const own = roleOfUser(
    user({ permissions: ['reports.read', 'stops.write', 'admin.users', 'rocket.launch'] }),
  );
  assert.deepEqual([...own.permissions], ['reports.read', 'stops.write']);
  assert.equal(roleBase(own), 'shift_manager');
  assert.ok(can(own, 'stops.write'));
  assert.ok(!can(own, 'orders.refund'));
  assert.ok(!can(own, 'admin.users'));
  assert.throws(() => requirePermission(own, 'finance.write'), /ROLE_FORBIDDEN|FORBIDDEN/);
  requirePermission(own, 'stops.write');
  // A base «Владелец» of a custom row is still only a manager base (no admin.users).
  assert.equal(roleBase(roleOfUser(user({ base_role: 'owner' }))), 'manager');
  // An unknown ready code is refused, not guessed.
  assert.throws(() => roleOfUser(user({ code: 'director', system: true })));
});

test('commands: strict shapes, a reason of 3 to 500 signs, logins and the session requests', () => {
  const ok = (command) => AdminRequest.parse({ reason: 'Новый сотрудник', command });
  ok({ type: 'invite', name: 'Айгуль С.', username: 'Aigul.S', branch_id: BRANCH, role_id: ID });
  assert.equal(
    AdminCommand.parse({
      type: 'invite',
      name: 'Айгуль С.',
      username: ' Aigul.S ',
      branch_id: BRANCH,
      role_id: ID,
    }).username,
    'aigul.s',
  );
  ok({ type: 'set_role', actor_id: ID, branch_id: BRANCH, role_id: null });
  for (const type of ['disable', 'enable', 'reset_password']) ok({ type, actor_id: ID });
  ok({
    type: 'save_role',
    name: 'Кассир плюс',
    base_role: 'analyst',
    permissions: ['stops.write'],
  });
  for (const bad of [
    { type: 'invite', name: 'А', username: 'ab', branch_id: BRANCH, role_id: ID },
    { type: 'invite', name: 'Айгуль', username: '1ab', branch_id: BRANCH, role_id: ID },
    { type: 'invite', name: 'Айгуль', username: 'a', branch_id: BRANCH, role_id: ID },
    { type: 'disable', actor_id: ID, extra: true },
    { type: 'save_role', name: 'Роль', base_role: 'owner', permissions: [] },
    { type: 'save_role', name: 'Роль', base_role: 'analyst', permissions: ['rocket.launch'] },
    { type: 'delete_user', actor_id: ID },
  ])
    assert.throws(() => ok(bad), JSON.stringify(bad));
  for (const reason of ['', '  а ', 'x'.repeat(501)])
    assert.throws(() => AdminRequest.parse({ reason, command: { type: 'enable', actor_id: ID } }));
  const secret = 'a'.repeat(64);
  SessionRequest.parse({ action: 'login', username: 'aigul.s', password: 'x', remember: true });
  SessionRequest.parse({ action: 'invite', invite: secret });
  SessionRequest.parse({
    action: 'accept',
    invite: secret,
    password: 'p'.repeat(16),
    remember: false,
  });
  SessionRequest.parse({ action: 'logout', token: secret });
  assert.throws(() => SessionRequest.parse({ action: 'invite', invite: 'A'.repeat(64) }));
  assert.throws(() =>
    SessionRequest.parse({
      action: 'login',
      username: 'a',
      password: 'p'.repeat(257),
      remember: true,
    }),
  );
});

test('flag: BACKOFFICE_USERS_ENABLED is false by default, only true/false; off answers NOT_FOUND without a query', async () => {
  assert.equal(backofficeUsersEnabled({}), false);
  assert.equal(backofficeUsersEnabled({ BACKOFFICE_USERS_ENABLED: 'false' }), false);
  assert.equal(backofficeUsersEnabled({ BACKOFFICE_USERS_ENABLED: 'true' }), true);
  for (const value of ['1', 'yes', 'TRUE', ''])
    assert.throws(() => backofficeUsersEnabled({ BACKOFFICE_USERS_ENABLED: value }));
  let queried = 0;
  const pool = {
    connect: async () => {
      queried++;
      throw new Error('no database here');
    },
    query: async () => {
      queried++;
      throw new Error('no database here');
    },
  };
  const off = new AdminUsers(pool, { enabled: false });
  await assert.rejects(off.read('a'.repeat(64), BRANCH), /NOT_FOUND/);
  await assert.rejects(
    off.command('a'.repeat(64), BRANCH, {
      reason: 'Проверка флага',
      command: { type: 'enable', actor_id: ID },
    }),
    /NOT_FOUND/,
  );
  await assert.rejects(off.session({ action: 'logout', token: 'a'.repeat(64) }), /NOT_FOUND/);
  assert.equal(queried, 0);
});

function ledger(upTo, missing = []) {
  const rows = readdirSync(MIGRATIONS)
    .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f) && f < upTo && !missing.includes(f))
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

test('deploy-100: only 100 pending (078/083 tolerated), 099 applied, never twice; the arguments', async () => {
  const ok = ledger(MIGRATION_100);
  assert.deepEqual(await migrateAdminUsers(ok, MIGRATIONS), [MIGRATION_100]);
  assert.deepEqual(
    ok.queries.filter((q) => /^\d{3}_/.test(q)),
    [MIGRATION_100],
  );
  const tolerated = ledger(MIGRATION_100, [
    '078_cloud_app_splash.sql',
    '083_cloud_webkassa_receipts.sql',
  ]);
  assert.deepEqual(await migrateAdminUsers(tolerated, MIGRATIONS), [MIGRATION_100]);
  for (const [client, error] of [
    [ledger(MIGRATION_100, ['099_cloud_workforce_pay.sql']), /099 is not applied/],
    [ledger(MIGRATION_100, ['097_cloud_pos_staff_roster.sql']), /Unexpected pending/],
    [ledger('101'), /Already deployed/],
  ]) {
    await assert.rejects(migrateAdminUsers(client, MIGRATIONS), error);
    assert.deepEqual(client.queries, []);
  }
  const changed = ledger(MIGRATION_100);
  const rows = (await changed.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  rows[rows.length - 1].checksum = '0'.repeat(64);
  await assert.rejects(migrateAdminUsers(changed, MIGRATIONS), /Changed migration/);
  assert.deepEqual(parseArguments(['inspect-100']), { command: 'inspect-100' });
  assert.deepEqual(parseArguments(['deploy-100']), { command: 'deploy-100' });
  assert.deepEqual(parseArguments(['grants', 'on']), { command: 'grants', enabled: true });
  assert.deepEqual(parseArguments(['grants', 'off']), { command: 'grants', enabled: false });
  assert.deepEqual(parseArguments(['owner', ID]), { command: 'owner', actor: ID });
  for (const argv of [
    [],
    ['deploy-100', '--force'],
    ['grants'],
    ['grants', 'yes'],
    ['owner', 'x'],
    ['deploy-099'],
  ])
    assert.throws(() => parseArguments(argv), JSON.stringify(argv));
});

test('grants: on is select/insert plus the listed columns and the three functions; nothing deletes', () => {
  assert.deepEqual(adminUsersPrivileges({ enabled: false }), {});
  const on = adminUsersPrivileges({ enabled: true });
  assert.deepEqual(Object.keys(on), [...ADMIN_USERS_RELATIONS]);
  for (const name of ADMIN_USERS_RELATIONS) assert.deepEqual(on[name].table, ['SELECT', 'INSERT']);
  assert.deepEqual(on.bo_cabinet_sessions.columns, ['revoked_at']);
  assert.deepEqual(on.bo_user_roles.columns, []);
  assert.ok(!on.bo_cabinet_accounts.columns.includes('username'));
  assert.ok(!on.bo_cabinet_accounts.columns.includes('organization_id'));
  const sqlOn = adminUsersGrants('pickchick_app', { enabled: true });
  const sqlOff = adminUsersGrants('pickchick_app', { enabled: false });
  assert.doesNotMatch(sqlOn, /DELETE|TRUNCATE|GRANT ALL/i);
  for (const fn of ADMIN_USERS_FUNCTIONS) {
    assert.ok(sqlOn.includes(fn.replace(/^[a-z_]+/, '')), fn);
    assert.match(sqlOn, new RegExp(`GRANT EXECUTE ON FUNCTION [^;]*${fn.split('(')[0]}`));
  }
  assert.doesNotMatch(sqlOff, /GRANT/);
  assert.match(sqlOff, /REVOKE ALL/);
  for (const bad of ['Pickchick', 'x;drop', ''])
    assert.throws(() => adminUsersGrants(bad, { enabled: true }));
  assert.throws(() => adminUsersGrants('pickchick_app', { enabled: 'yes' }));
});

test('migration 100: additive, journals immutable, ready roles guarded, no secret in the seed', () => {
  assert.doesNotMatch(SQL, /\bDROP\s+(TABLE|COLUMN|INDEX|FUNCTION)\b/i);
  assert.doesNotMatch(SQL, /\bDELETE\s+FROM\b|\bTRUNCATE\b/i);
  assert.match(
    SQL,
    /CREATE TRIGGER [a-z_]+\s+BEFORE UPDATE OR DELETE ON bo_user_roles[\s\S]*?commerce_immutable/,
  );
  assert.match(SQL, /bo_roles_guard/);
  assert.match(SQL, /'cabinet'/);
  assert.doesNotMatch(SQL, /password_hash\s*=\s*'[a-f0-9]{64}'/);
  assert.match(SQL, /SECURITY DEFINER/);
  assert.match(SQL, /REVOKE ALL ON FUNCTION/);
});

const NONE = Object.freeze({
  stockP1: false,
  autoconsume: false,
  managerShifts: false,
  staffPositions: false,
  discounts: false,
  calculator: false,
  nomenclatureEdit: false,
  storeDocsEdit: false,
  placeRules: false,
  registerSettingsEdit: false,
  cashShiftsAccept: false,
  staffPins: false,
  eventJournal: false,
  supply: false,
  staffAssignment: false,
});

test('role editor: a P1 right is shown only while its feature is available', () => {
  assert.deepEqual(featureRightLists(NONE), { p1: [], p2: [] });
  const every = featureRightLists(Object.fromEntries(Object.keys(NONE).map((k) => [k, true])));
  // Every P1 and second-wave right belongs to some feature.
  assert.deepEqual(new Set(every.p1), new Set(BACKOFFICE_P1_PERMISSIONS));
  assert.deepEqual(new Set(every.p2), new Set(BACKOFFICE_P2_PERMISSIONS));
  assert.deepEqual(featureRightLists({ ...NONE, eventJournal: true }).p1, ['audit.read']);
  assert.deepEqual(featureRightLists({ ...NONE, staffAssignment: true }).p2, [
    'staff.assign',
    'staff.assign_override',
  ]);

  const off = shownRights();
  for (const p of BACKOFFICE_PERMISSIONS) assert.ok(off.has(p), p);
  assert.ok(off.has('admin.users') && off.has('admin.settings'));
  for (const p of [...BACKOFFICE_P1_PERMISSIONS, ...BACKOFFICE_P2_PERMISSIONS])
    assert.ok(!off.has(p), p);
  const groups = shownGroups(off);
  const codes = groups.flatMap((g) => g.permissions.map((p) => p.code));
  assert.ok(!codes.includes('audit.read') && !codes.includes('discounts.write'));
  // «Скидки» and «Смена менеджера» have P1 rights only: no empty group is listed.
  assert.ok(!groups.some((g) => g.code === 'discounts' || g.code === 'shift'));
  assert.ok(groups.every((g) => g.permissions.length > 0));
  const journal = shownGroups(shownRights(['audit.read']));
  assert.deepEqual(
    journal.find((g) => g.code === 'admin').permissions.map((p) => p.code),
    ['admin.users', 'audit.read', 'admin.settings'],
  );
  // Every right of the groups is a known right, every known right is in a group.
  assert.deepEqual(
    new Set(PERMISSION_GROUPS.flatMap((g) => g.permissions.map((p) => p.code))),
    new Set(BACKOFFICE_ALL_PERMISSIONS),
  );
});

test('role editor: a save keeps the hidden rights of the role and never adds one', () => {
  const shown = shownRights(['stock.reverse']);
  const stored = ['reports.read', 'stops.write', 'audit.read', 'discounts.write', 'future.right'];
  // stops.write is taken away, stock.reverse given; audit.read and discounts.write are hidden and
  // stay, an unknown right of a later release stays too.
  assert.deepEqual(savedRights(stored, ['reports.read', 'stock.reverse', 'staff.pin'], shown), [
    'reports.read',
    'stock.reverse',
    'discounts.write',
    'audit.read',
    'future.right',
  ]);
  // A hidden right in the request is neither given nor taken.
  assert.deepEqual(savedRights([], ['reports.read', 'audit.read'], shown), ['reports.read']);
  assert.deepEqual(savedRights(['reports.read', 'audit.read'], ['reports.read'], shownRights()), [
    'reports.read',
    'audit.read',
  ]);
  // With the feature on the right is shown, so it can be taken away.
  assert.deepEqual(
    savedRights(['reports.read', 'audit.read'], ['reports.read'], shownRights(['audit.read'])),
    ['reports.read'],
  );
});

test('role editor: every flag off reads nothing; a flag on asks only its own feature', async () => {
  const queries = [];
  const db = {
    query: async (sql) => {
      queries.push(sql);
      return { rows: [{ ok: true }] };
    },
  };
  assert.deepEqual(await featureAvailability(db, {}), NONE);
  assert.deepEqual(queries, []);
  assert.deepEqual(
    await featureAvailability(db, { eventJournalEnabled: true, staffPositionsEnabled: true }),
    { ...NONE, eventJournal: true, staffPositions: true },
  );
  assert.deepEqual(queries, []);
});
