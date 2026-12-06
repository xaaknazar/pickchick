// «Администрирование» (cloud 100): the checks of the cabinet before it draws or sends anything.
// Synthetic names and ids only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN_REASONS,
  ADMIN_SECTION,
  ACTION_LABELS,
  BASE_ROLE_LABELS,
  STATE_LABELS,
  adminUsersAvailable,
  adminView,
  assignableRoles,
  editorRights,
  inviteFromHash,
  inviteLink,
  inviteToken,
  journalText,
  manageableBranches,
  nameProblem,
  passwordProblem,
  reasonProblem,
  roleNameProblem,
  rolesText,
  saveRoleCommand,
  templateRights,
  usernameProblem,
  userStateText,
} from '../../apps/backoffice/dist/admin-users-model.js';
import { allowedPath } from '../../apps/backoffice/dist/api.js';

const B1 = '10000000-0000-4000-8000-000000000001';
const B2 = '10000000-0000-4000-8000-000000000002';
const ME = '20000000-0000-4000-8000-000000000001';
const LEAD = '20000000-0000-4000-8000-000000000002';
const OWNER = 'b0000100-0000-4000-8000-000000000001';
const ANALYST = 'b0000100-0000-4000-8000-000000000005';
const OWN = '30000000-0000-4000-8000-000000000001';
const MANAGER_RIGHTS = ['reports.read', 'finance.read', 'finance.write', 'stops.write'];
const answer = (over = {}) => ({
  schema_version: 1,
  branch_id: B1,
  me: { actor_id: ME, permissions: [...MANAGER_RIGHTS, 'admin.users'] },
  branches: [
    { id: B1, code: 'center', name: 'Центр', manageable: true },
    { id: B2, code: 'airport', name: 'Аэропорт', manageable: false },
  ],
  users: [
    {
      actor_id: ME,
      name: 'Владелец Синтетический',
      username: null,
      account: 'operator',
      state: 'active',
      last_login_at: null,
      invite_expires_at: null,
      paused: false,
      self: true,
      roles: [
        {
          branch_id: B1,
          role_id: OWNER,
          role_code: 'owner',
          role_name: 'Владелец',
          source: 'cabinet',
        },
      ],
    },
    {
      actor_id: LEAD,
      name: 'Айгуль С.',
      username: 'aigul.s',
      account: 'cabinet',
      state: 'active',
      last_login_at: '2026-12-05T09:30:00.000Z',
      invite_expires_at: null,
      paused: true,
      self: false,
      roles: [
        {
          branch_id: B1,
          role_id: ANALYST,
          role_code: 'analyst',
          role_name: 'Аналитик',
          source: 'cabinet',
        },
        {
          branch_id: B2,
          role_id: OWN,
          role_code: 'r1',
          role_name: 'Кассир плюс',
          source: 'cabinet',
        },
      ],
    },
  ],
  roles: [
    {
      id: OWNER,
      code: 'owner',
      name: 'Владелец',
      base_role: 'owner',
      permissions: [...MANAGER_RIGHTS, 'admin.users'],
      system: true,
      revision: 1,
      holders: 1,
    },
    {
      id: ANALYST,
      code: 'analyst',
      name: 'Аналитик',
      base_role: 'analyst',
      permissions: ['reports.read', 'finance.read'],
      system: true,
      revision: 1,
      holders: 1,
    },
    {
      id: OWN,
      code: 'r1',
      name: 'Кассир плюс',
      base_role: 'shift_manager',
      permissions: ['reports.read', 'stops.write', 'orders.refund'],
      system: false,
      revision: 3,
      holders: 1,
    },
  ],
  groups: [
    {
      code: 'reports',
      title: 'Отчёты',
      permissions: [{ code: 'reports.read', title: 'Смотреть отчёты' }],
    },
  ],
  journal: [
    {
      created_at: '2026-12-05T09:00:00.000Z',
      action: 'set_role',
      subject: 'Айгуль С.',
      issuer: 'Владелец Синтетический',
      reason: 'Перевод на другую точку',
      branch: 'Центр',
      previous_role: 'shift_manager',
      role: 'analyst',
    },
  ],
  rules: { invite_hours: 24, password_min: 16, login_failures: 5, login_pause_minutes: 15 },
  ...over,
});

test('the section appears only with capabilities.admin_users; the paths go only to the two routes', () => {
  assert.equal(ADMIN_SECTION[0], 'admin');
  assert.equal(ADMIN_SECTION[1], 'Администрирование');
  assert.equal(adminUsersAvailable(null), false);
  assert.equal(adminUsersAvailable({ capabilities: {} }), false);
  assert.equal(adminUsersAvailable({ capabilities: { admin_users: 'true' } }), false);
  assert.equal(adminUsersAvailable({ capabilities: { admin_users: true } }), true);
  assert.equal(allowedPath(`operations/branches/${B1}/admin/users`), true);
  assert.equal(allowedPath(`operations/branches/${B1}/admin/commands`), true);
  assert.equal(allowedPath(`operations/branches/${B1}/admin/users?x=1`), false);
  assert.equal(allowedPath(`operations/branches/${B1}/admin/sessions`), false);
  assert.equal(allowedPath(`operations/branches/not-a-uuid/admin/users`), false);
});

test('the read is checked value by value; anything unexpected is INVALID_RESPONSE', () => {
  const v = adminView(answer(), B1);
  assert.equal(v.users.length, 2);
  assert.equal(v.roles[2].revision, 3);
  assert.deepEqual(
    manageableBranches(v).map((b) => b.id),
    [B1],
  );
  for (const bad of [
    answer({ schema_version: 2 }),
    answer({ branch_id: B2 }),
    answer({ users: [{ ...answer().users[0], state: 'deleted' }] }),
    answer({ users: [{ ...answer().users[0], actor_id: 'x' }] }),
    answer({ roles: [{ ...answer().roles[0], revision: -1 }] }),
    answer({ journal: [{ ...answer().journal[0], created_at: 'вчера' }] }),
    answer({ me: null }),
    null,
    [],
  ])
    assert.throws(() => adminView(bad, B1), /INVALID_RESPONSE/);
});

test('words: states, roles on points, the journal, the reasons; no long dashes, no service words', () => {
  const v = adminView(answer(), B1);
  assert.equal(userStateText(v.users[1]), 'Вход приостановлен после неверных паролей');
  assert.equal(
    userStateText({ ...v.users[1], paused: false, state: 'invite_expired' }),
    'Приглашение истекло',
  );
  assert.equal(rolesText(v, v.users[1]), 'Аналитик (Центр), Кассир плюс (Аэропорт)');
  assert.equal(rolesText(v, { ...v.users[1], roles: [] }), 'Нет доступа');
  assert.equal(journalText(v.journal[0]), 'Смена роли: Старший смены → Аналитик');
  assert.equal(
    journalText({ ...v.journal[0], action: 'disable', previous_role: null, role: null }),
    'Отключение',
  );
  for (const text of [
    ...ADMIN_SECTION,
    ...Object.values(ADMIN_REASONS),
    ...Object.values(STATE_LABELS),
    ...Object.values(ACTION_LABELS),
    ...Object.values(BASE_ROLE_LABELS),
  ])
    assert.doesNotMatch(text, /[—–]|тест/i, text);
  for (const reason of [
    'USERNAME_TAKEN',
    'LAST_OWNER',
    'SELF',
    'RIGHT_NOT_HELD',
    'NOT_CABINET_ACCOUNT',
    'ROLE_NAME_TAKEN',
    'ROLE_STALE',
    'SYSTEM_ROLE',
  ])
    assert.ok(ADMIN_REASONS[reason], reason);
});

test('the invite link: 64 hex once, after #, read from the address only in that form', () => {
  const token = 'ab'.repeat(32);
  assert.equal(inviteToken({ invite_token: token }), token);
  assert.equal(inviteToken({ invite_token: 'AB'.repeat(32) }), null);
  assert.equal(inviteToken({}), null);
  assert.equal(inviteToken(null), null);
  const link = inviteLink('https://pickchick.example', token);
  assert.equal(link, `https://pickchick.example/backoffice/#invite=${token}`);
  assert.equal(inviteFromHash(new URL(link).hash), token);
  for (const hash of ['', '#invite=', '#invite=abc', `#invite=${token}&x=1`, `#admin`])
    assert.equal(inviteFromHash(hash), null, hash);
});

test('checks before sending: reason, name, login, password, role names and rights', () => {
  assert.ok(reasonProblem('ок'));
  assert.equal(reasonProblem('  Новый сотрудник  '), null);
  assert.ok(reasonProblem('x'.repeat(501)));
  assert.ok(nameProblem('А'));
  assert.equal(nameProblem('Айгуль С.'), null);
  assert.equal(usernameProblem('Aigul.S'), null);
  for (const bad of ['', 'a', '1abc', 'ai gul', 'айгуль', 'a'.repeat(33)])
    assert.ok(usernameProblem(bad), bad);
  assert.match(passwordProblem('short', 'short'), /16/);
  assert.equal(passwordProblem('p'.repeat(16), 'p'.repeat(16)), null);
  assert.match(passwordProblem('p'.repeat(16), 'q'.repeat(16)), /не совпадают/);
  assert.ok(passwordProblem('p'.repeat(257), 'p'.repeat(257)));
  const v = adminView(answer(), B1);
  assert.ok(roleNameProblem(v, ' кассир ПЛЮС ', null));
  assert.equal(roleNameProblem(v, 'Кассир плюс', OWN), null);
  assert.ok(roleNameProblem(v, 'К', null));
  // Only roles whose every right the owner holds are offered (orders.refund is not held here).
  assert.deepEqual(
    assignableRoles(v).map((r) => r.code),
    ['owner', 'analyst'],
  );
  assert.deepEqual(templateRights(v, 'analyst'), ['reports.read', 'finance.read']);
  assert.deepEqual(templateRights(v, 'accountant'), ['reports.read']);
  assert.deepEqual(saveRoleCommand(null, ' Кассир ', 'analyst', ['stops.write', 'admin.users']), {
    type: 'save_role',
    name: 'Кассир',
    base_role: 'analyst',
    permissions: ['stops.write', 'reports.read'],
  });
  assert.deepEqual(saveRoleCommand(v.roles[2], 'Кассир плюс', 'shift_manager', []), {
    type: 'save_role',
    role_id: OWN,
    expected_revision: 3,
    name: 'Кассир плюс',
    base_role: 'shift_manager',
    permissions: ['reports.read'],
  });
});

test('the role editor draws and sends only the rights of the groups of the answer', () => {
  const v = adminView(
    answer({
      groups: [
        {
          code: 'reports',
          title: 'Отчёты',
          permissions: [{ code: 'reports.read', title: 'Смотреть отчёты' }],
        },
        {
          code: 'stops',
          title: 'Стопы',
          permissions: [{ code: 'stops.write', title: 'Ставить и снимать стопы' }],
        },
      ],
    }),
    B1,
  );
  // audit.read (a P1 right of a feature that is off) is not in the groups: never drawn or sent.
  assert.deepEqual(editorRights(v, ['reports.read', 'audit.read', 'stops.write']), [
    'reports.read',
    'stops.write',
  ]);
  assert.deepEqual(editorRights(v, []), []);
});
