// «Администрирование», срез 2 «Журнал событий» (cloud 101, edge 037;
// docs/operations/backoffice-admin.md): the right audit.read, the ready roles of 101, the query and
// its window, the Russian texts, the filters, the owner tool and the grants, without a database.
// The journal over PostgreSQL is tests/integration/event-journal-cloud.test.mjs. Synthetic ids only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { POS_AUDIT_ACTIONS, PosAuditEventSchema } from '@pickchick/contracts';
import {
  AUDIT_READ_PERMISSION,
  BACKOFFICE_P1_PERMISSIONS,
  EVENT_JOURNAL_LIMITS,
  EVENT_JOURNAL_SOURCES,
  EVENT_JOURNAL_TYPES,
  EventJournalQuery,
  PERMISSION_GROUPS,
  P1_ROLE_PERMISSIONS,
  SYSTEM_ROLE_IDS,
  accessAuditText,
  can,
  eventJournalWindow,
  filterJournal,
  foldSql,
  foldText,
  likeContains,
  officeAuditText,
  permissionsOf,
  posAuditText,
  sortJournal,
  systemRolePermissions,
} from '../dist/index.js';
import {
  EVENT_JOURNAL_101_CHANGED,
  MIGRATION_101,
  parseArguments,
} from '../../../infra/staging/event-journal-owner.mjs';
import {
  EVENT_JOURNAL_RELATIONS,
  eventJournalGrants,
} from '../../../infra/staging/event-journal-grants.mjs';

const CLOUD = fileURLToPath(new URL('../../../db/cloud/migrations/', import.meta.url));
const EDGE = fileURLToPath(new URL('../../../db/edge/migrations/', import.meta.url));
const SQL = readFileSync(CLOUD + MIGRATION_101, 'utf8');
const EDGE_SQL = readFileSync(EDGE + '037_edge_event_journal.sql', 'utf8');
const UUID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const quoted = (text) => [...text.matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);

test('right audit.read: «Владелец», «Управляющий», «Бухгалтер»; the last P1 right, listed when asked', () => {
  assert.equal(AUDIT_READ_PERMISSION, 'audit.read');
  assert.equal(BACKOFFICE_P1_PERMISSIONS.at(-1), 'audit.read');
  assert.deepEqual(
    Object.fromEntries(
      ['manager', 'shift_manager', 'accountant', 'analyst'].map((r) => [r, can(r, 'audit.read')]),
    ),
    { manager: true, shift_manager: false, accountant: true, analyst: false },
  );
  assert.deepEqual([...P1_ROLE_PERMISSIONS.accountant], ['stock.reverse', 'audit.read']);
  for (const code of ['owner', 'manager', 'accountant'])
    assert.ok(systemRolePermissions(code).includes('audit.read'), code);
  for (const code of ['shift_manager', 'analyst'])
    assert.ok(!systemRolePermissions(code).includes('audit.read'), code);
  // Without the flag permissions[] does not name it.
  assert.equal(permissionsOf('manager').includes('audit.read'), false);
  assert.equal(permissionsOf('manager', ['audit.read']).at(-1), 'audit.read');
  assert.equal(permissionsOf('analyst', ['audit.read']).includes('audit.read'), false);
  // The «Роли» screen lists it under «Администрирование».
  const admin = PERMISSION_GROUPS.find((g) => g.permissions.some((p) => p.code === 'audit.read'));
  assert.ok(admin);
  assert.ok(admin.permissions.some((p) => p.code === 'admin.users'));
  assert.equal(admin.permissions.find((p) => p.code === 'audit.read').title, 'Журнал событий');
});

test('101 updates exactly the three ready roles to the rights of the code, revision 2', () => {
  const updates = [
    ...SQL.matchAll(/UPDATE bo_roles SET revision=2,[^;]*?ARRAY\[([^\]]*)\]\s*WHERE id='([^']+)'/g),
  ].map((m) => [m[2], quoted(m[1])]);
  assert.deepEqual(
    updates.map(([id]) => id),
    [SYSTEM_ROLE_IDS.owner, SYSTEM_ROLE_IDS.manager, SYSTEM_ROLE_IDS.accountant],
  );
  for (const [id, rights] of updates) {
    const code = Object.keys(SYSTEM_ROLE_IDS).find((c) => SYSTEM_ROLE_IDS[c] === id);
    // 102 («Настройки точки») adds admin.settings to the owner later (branch-settings-unit).
    assert.deepEqual(
      rights,
      systemRolePermissions(code).filter((p) => p !== 'admin.settings'),
      code,
    );
  }
  // The guard of 100 is off for exactly this update.
  assert.equal((SQL.match(/DISABLE TRIGGER bo_roles_guard/g) ?? []).length, 1);
  assert.equal((SQL.match(/ENABLE TRIGGER bo_roles_guard/g) ?? []).length, 1);
  assert.ok(
    SQL.indexOf('DISABLE TRIGGER bo_roles_guard') < SQL.indexOf('UPDATE bo_roles') &&
      SQL.lastIndexOf('UPDATE bo_roles') < SQL.indexOf('ENABLE TRIGGER bo_roles_guard'),
  );
  assert.deepEqual([...EVENT_JOURNAL_101_CHANGED], ['cloud_pos_sale_inbox', 'bo_roles']);
});

test('the actions that travel: one list in the contract, the edge trigger and the cloud CHECK', () => {
  const when = EDGE_SQL.slice(EDGE_SQL.indexOf('FOR EACH ROW WHEN'));
  assert.deepEqual(quoted(when.slice(0, when.indexOf('EXECUTE'))), [...POS_AUDIT_ACTIONS]);
  const check = SQL.slice(SQL.indexOf('action text NOT NULL CHECK'));
  assert.deepEqual(quoted(check.slice(0, check.indexOf('resource_id'))), [...POS_AUDIT_ACTIONS]);
  // Personal shifts travel as attendance, sales and receipts as their own events.
  for (const action of ['personal_shift.opened', 'pos_sale.created', 'staff.roster_pin_set'])
    assert.ok(!POS_AUDIT_ACTIONS.includes(action), action);
  // The edge never sends a secret: the payload has no place for one.
  const event = {
    audit_id: UUID(1),
    branch_id: UUID(2),
    staff_id: UUID(3),
    action: 'staff.pin_login',
    resource_id: UUID(4),
    occurred_at: '2026-12-05T10:00:00.000000Z',
  };
  assert.equal(PosAuditEventSchema.safeParse(event).success, true);
  for (const extra of [{ token: 'x' }, { pin: '1234' }, { details: { token_hash: 'a' } }])
    assert.equal(PosAuditEventSchema.safeParse({ ...event, ...extra }).success, false);
  const code = EDGE_SQL.replace(/--.*$/gm, '');
  assert.doesNotMatch(code, /token|_pins|pin_hash|password_hash|secret/i);
});

test('query: Almaty day by default, at most 31 days, strict filters', () => {
  const now = new Date('2026-12-04T19:30:00Z'); // 05.12 00:30 in Almaty
  assert.deepEqual(eventJournalWindow({}, now), { from: '2026-12-05', to: '2026-12-05' });
  assert.deepEqual(eventJournalWindow({ from: '2026-11-05', to: '2026-12-05' }, now), {
    from: '2026-11-05',
    to: '2026-12-05',
  });
  assert.equal(EVENT_JOURNAL_LIMITS.max_days, 31);
  for (const q of [
    { from: '2026-11-04', to: '2026-12-05' },
    { from: '2026-12-06', to: '2026-12-05' },
  ])
    assert.throws(
      () => eventJournalWindow(q, now),
      (e) => e.code === 'INVALID_REQUEST',
    );
  for (const ok of [
    {},
    { from: '2026-12-01', to: '2026-12-05', scope: 'all', type: 'cash_movement', source: 'pos' },
    { person: `employee:${UUID(1)}`, receipt: '17' },
    { person: `STAFF:${UUID(1).toUpperCase()}` },
  ])
    assert.equal(EventJournalQuery.safeParse(ok).success, true, JSON.stringify(ok));
  for (const bad of [
    { from: '2026-12-01' },
    { from: '2026-02-30', to: '2026-03-01' },
    { type: 'sales' },
    { source: 'kiosk' },
    { person: UUID(1) },
    { receipt: '0' },
    { receipt: '12a' },
    { scope: 'org' },
    { limit: '10' },
  ])
    assert.equal(EventJournalQuery.safeParse(bad).success, false, JSON.stringify(bad));
});

test('texts: every cash desk action in Russian, no dash, no «тест»', () => {
  const texts = [];
  for (const action of POS_AUDIT_ACTIONS) {
    const { type, text } = posAuditText(action, {});
    assert.notEqual(text, 'Событие кассы', action);
    assert.ok(
      EVENT_JOURNAL_TYPES.some((t) => t.code === type),
      action,
    );
    texts.push(text);
  }
  assert.deepEqual(posAuditText('cash_shift.movement', { direction: 'in' }), {
    type: 'cash_movement',
    text: 'Внесение',
  });
  assert.deepEqual(posAuditText('cash_shift.movement', { direction: 'out' }), {
    type: 'cash_movement',
    text: 'Изъятие',
  });
  assert.equal(posAuditText('availability.changed', { state: 'stopped' }).text, 'Стоп на кассе');
  assert.equal(posAuditText('unknown.action').type, 'office');
  assert.equal(officeAuditText('cancel_order').type, 'order_cancel');
  assert.equal(officeAuditText('remote_stop:other').type, 'stop');
  assert.equal(officeAuditText('save').type, 'office');
  assert.equal(officeAuditText('save:employee').text, 'Карточка сотрудника сохранена');
  assert.equal(accessAuditText(null), 'Доступ изменён оператором');
  texts.push(
    ...EVENT_JOURNAL_TYPES.map((t) => t.title),
    ...Object.values(EVENT_JOURNAL_SOURCES),
    officeAuditText('cancel_order').text,
    accessAuditText('invite'),
  );
  for (const text of texts) assert.doesNotMatch(text, /[—–]|тест/i, text);
});

test('filters and order: type, source, person, receipt; newest first', () => {
  const event = (id, at, over = {}) => ({
    id,
    at,
    source: 'pos',
    origin: 'pos_audit',
    type: 'void',
    action: 'pos_sale.voided',
    text: 'Отмена чека',
    branch_id: UUID(9),
    person: { key: `employee:${UUID(1)}`, name: 'Синтетическая Алия' },
    terminal_id: null,
    object: null,
    order_id: null,
    receipt: 17,
    amount_minor: '349000',
    reason: null,
    ...over,
  });
  const events = sortJournal([
    event('a', '2026-12-05T04:00:00.000Z'),
    event('b', '2026-12-05T05:00:00.000Z', { type: 'cash_movement', receipt: null }),
    event('c', '2026-12-05T05:00:00.000Z', { source: 'office', person: null, receipt: null }),
  ]);
  assert.deepEqual(
    events.map((e) => e.id),
    ['b', 'c', 'a'],
  );
  const ids = (q) => filterJournal(events, q).map((e) => e.id);
  assert.deepEqual(ids({}), ['b', 'c', 'a']);
  assert.deepEqual(ids({ type: 'void' }), ['c', 'a']);
  assert.deepEqual(ids({ source: 'office' }), ['c']);
  assert.deepEqual(ids({ person: `employee:${UUID(1)}` }), ['b', 'a']);
  assert.deepEqual(ids({ receipt: '17' }), ['a']);
  assert.deepEqual(ids({ receipt: '18' }), []);
});

test('owner tool and grants: inspect-101 | deploy-101 | grants on|off; SELECT and INSERT only', () => {
  assert.deepEqual(parseArguments(['inspect-101']), { command: 'inspect-101' });
  assert.deepEqual(parseArguments(['deploy-101']), { command: 'deploy-101' });
  assert.deepEqual(parseArguments(['grants', 'on']), { command: 'grants', enabled: true });
  assert.deepEqual(parseArguments(['grants', 'off']), { command: 'grants', enabled: false });
  for (const bad of [[], ['deploy-100'], ['deploy-101', 'x'], ['grants'], ['grants', 'yes']])
    assert.throws(() => parseArguments(bad), undefined, JSON.stringify(bad));
  assert.deepEqual([...EVENT_JOURNAL_RELATIONS], ['cloud_pos_audit']);
  const on = eventJournalGrants('pickchick_cloud', true);
  assert.match(on, /REVOKE ALL ON "public"."cloud_pos_audit" FROM "pickchick_cloud"/);
  assert.match(on, /GRANT SELECT, INSERT ON "public"."cloud_pos_audit" TO "pickchick_cloud"/);
  assert.match(on, /to_regclass\('public.cloud_pos_audit'\) IS NOT NULL/);
  assert.doesNotMatch(on, /UPDATE|DELETE/);
  assert.doesNotMatch(eventJournalGrants('pickchick_cloud', false), /GRANT/);
  for (const bad of [
    ['Bad-Role', true],
    ['pickchick_cloud', 'yes'],
  ])
    assert.throws(() => eventJournalGrants(...bad));
});

test('search by the reason: any case, ё as е, wildcards mean themselves, at most 100 signs', () => {
  assert.equal(EVENT_JOURNAL_LIMITS.text, 100);
  for (const ok of [{ text: 'размен' }, { text: '  Ошибка кассира ' }, { text: '50%_\\' }])
    assert.equal(EventJournalQuery.safeParse(ok).success, true, JSON.stringify(ok));
  assert.equal(EventJournalQuery.parse({ text: '  Размен ' }).text, 'Размен');
  for (const bad of [{ text: '' }, { text: '   ' }, { text: 'a'.repeat(101) }, { text: 'a\nb' }])
    assert.equal(EventJournalQuery.safeParse(bad).success, false, JSON.stringify(bad));
  assert.equal(foldText('ЁЛКА Ёж ӘҒҚҢӨҰҮҺІ Abc'), 'елка еж әғқңөұүһі abc');
  // A wildcard of the text is escaped: «50%» finds «50%», not «500».
  assert.equal(likeContains('50%_a\\b'), '%50\\%\\_a\\\\b%');
  // The SQL folding needs no collation: lower() for A-Z, translate() for Cyrillic and Kazakh.
  const sql = foldSql('x');
  assert.match(sql, /^translate\(lower\(x\),'[^']+','[^']+'\)$/);
  const [, from, to] = /'([^']+)','([^']+)'/.exec(sql);
  assert.equal([...from].length, [...to].length);
  assert.equal(foldText(from), to);
  assert.doesNotMatch(sql, /COLLATE|ILIKE/);

  const event = (id, reason, origin = 'bo_audit') => ({
    id,
    at: '2026-12-05T04:00:00.000Z',
    source: 'office',
    origin,
    type: 'office',
    action: 'save:promo',
    text: 'Акция сохранена',
    branch_id: UUID(9),
    person: null,
    terminal_id: null,
    object: null,
    order_id: null,
    receipt: null,
    amount_minor: null,
    reason,
  });
  const events = [
    event('a', 'Размен для КАССЫ'),
    event('b', 'Скидка 50% гостю'),
    event('c', 'Скидка 500 гостю'),
    event('d', null),
    event('e', 'Ёлка на витрине'),
    // The «reason» of a device row is who did it, not a text of people.
    event('f', 'Оператор', 'device_audit'),
  ];
  const ids = (text) => filterJournal(events, { text }).map((e) => e.id);
  assert.deepEqual(ids('касс'), ['a']);
  assert.deepEqual(ids('РАЗМЕН'), ['a']);
  assert.deepEqual(ids('50%'), ['b']);
  assert.deepEqual(ids('5_0'), []);
  assert.deepEqual(ids('елка'), ['e']);
  assert.deepEqual(ids('оператор'), []);
  assert.deepEqual(ids(undefined), ['a', 'b', 'c', 'd', 'e', 'f']);
});
