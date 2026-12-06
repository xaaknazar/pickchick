// «Журнал событий» in the cloud (cloud 101, «Администрирование» slice 2; docs/operations/
// backoffice-admin.md): the posSales receiver stores each `audit` row of the cash desk once; a
// cloud before 101 ends the batch before it (never parked) and takes it after deploy-101, which
// also gives the three ready roles audit.read; the back-office journal reads the cash desk and
// the office journals of a period in one list, names the person by the employee card, shows a
// void once, filters, and answers only to audit.read behind its flag. Synthetic names and ids only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import {
  Backoffice,
  EventJournal,
  SYSTEM_ROLE_IDS,
  designateBackoffice,
  edgeStaffId,
  foldSql,
  grantBackoffice,
  systemRolePermissions,
} from '../../packages/backoffice-core/dist/index.js';
import { posSaleReceiptFor, receivePosSales } from '../../packages/pos-order-sync/dist/index.js';
import {
  cashSale,
  migrationsUpTo,
  vectorEvent,
  withPosSalesDatabases,
} from '../../packages/pos-order-sync/tests/sales-cloud-fixture.mjs';
import { authFor } from '../helpers/sync.mjs';
import { MIGRATION_101, deployEventJournal } from '../../infra/staging/event-journal-owner.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
const DAY = '2026-11-19'; // the day of the pinned sale and void vectors (Almaty)
const TERMINAL = '10000000-0000-4000-8000-000000000003';
const request = (command, reason = 'Синтетическая проверка журнала') => ({
  request_id: randomUUID(),
  reason,
  command,
});

/** One audit event of the posSales stream (contracts pos-audit.ts). */
function audit(branch, sequence, fields) {
  const payload = {
    audit_id: randomUUID(),
    branch_id: branch,
    staff_id: randomUUID(),
    action: 'staff.pin_login',
    resource_id: randomUUID(),
    occurred_at: `${DAY}T05:00:00.000000Z`,
    terminal_id: TERMINAL,
    ...fields,
  };
  return {
    event_id: randomUUID(),
    branch_id: branch,
    sequence: String(sequence),
    kind: 'audit',
    occurred_at: new Date(payload.occurred_at).toISOString(),
    payload,
  };
}

/** posSales databases, a manager with an employee card, the journal and the receiver. */
const setup = (run, options) =>
  withPosSalesDatabases(async (c) => {
    const person = async (name, role) => {
      const p = await provisionCatalogManager(c.cloud.pool, {
        organization_id: c.org,
        name,
        branch_ids: [c.branch],
      });
      await grantBackoffice(c.cloud.pool, p.actor_id, c.branch, role);
      return p;
    };
    const manager = await person('Синтетический управляющий', 'manager');
    const bo = new Backoffice(c.cloud.pool, true);
    const cashier = randomUUID();
    await bo.command(
      manager.token,
      c.branch,
      request({
        type: 'save',
        kind: 'employee',
        id: cashier,
        expected_revision: 0,
        payload: { name: 'Синтетическая Алия', role: 'cashier', active: true, note: '' },
      }),
    );
    const journal = new EventJournal(c.cloud.pool, { enabled: true, rolesEnabled: true });
    const receive = (events, rejected = []) =>
      receivePosSales(
        c.cloud.pool,
        authFor(c.identity),
        { events },
        { onRejected: (r) => rejected.push(r) },
      );
    const q = async (sql, params) => (await c.cloud.pool.query(sql, params)).rows;
    await run({ ...c, person, manager, bo, cashier, journal, receive, q });
  }, options);

test('an audit row is stored once: repeats are acknowledged, another payload is a conflict', () =>
  setup(async (c) => {
    const staff = edgeStaffId(c.cashier, 'cashier');
    const first = audit(c.branch, 1, {
      staff_id: staff,
      staff_name: 'Синтетическая Алия',
      action: 'cash_shift.movement',
      details: {
        cash_shift_id: randomUUID(),
        direction: 'out',
        amount_minor: '250000',
        reason: 'Синтетическая инкассация',
      },
    });
    assert.deepEqual(await c.receive([first]), { receipts: [posSaleReceiptFor(first)] });
    assert.deepEqual(await c.receive([first]), { receipts: [posSaleReceiptFor(first)] });
    const again = { ...first, event_id: randomUUID(), sequence: '2' };
    assert.deepEqual(await c.receive([again]), { receipts: [posSaleReceiptFor(again)] });
    const changed = {
      ...first,
      event_id: randomUUID(),
      sequence: '3',
      payload: { ...first.payload, details: { ...first.payload.details, amount_minor: '1' } },
    };
    const rejected = [];
    assert.deepEqual(await c.receive([changed], rejected), {
      receipts: [],
      rejected: { event_id: changed.event_id, code: 'CONFLICT' },
    });
    assert.deepEqual(rejected, [
      { event_id: changed.event_id, kind: 'audit', code: 'CONFLICT', reason: 'audit_identity' },
    ]);
    // A payload of another branch than its envelope is an invalid event.
    const foreign = audit(c.branch, 3, { staff_id: staff });
    foreign.payload.branch_id = randomUUID();
    assert.equal((await c.receive([foreign])).rejected?.code, 'INVALID_EVENT');
    // A secret or an unlisted action fails the strict schema: the whole request is refused.
    for (const change of [
      (p) => (p.token = 'a'.repeat(64)),
      (p) => (p.action = 'personal_shift.opened'),
    ]) {
      const bad = audit(c.branch, 3, { staff_id: staff });
      change(bad.payload);
      await assert.rejects(c.receive([bad]), { code: 'INVALID_REQUEST' });
    }
    const rows = await c.q(
      `SELECT audit_id::text,event_id::text,staff_id::text,staff_name,action,terminal_id::text,
         details FROM cloud_pos_audit`,
    );
    assert.deepEqual(rows, [
      {
        audit_id: first.payload.audit_id,
        event_id: first.event_id,
        staff_id: staff,
        staff_name: 'Синтетическая Алия',
        action: 'cash_shift.movement',
        terminal_id: TERMINAL,
        details: first.payload.details,
      },
    ]);
    // The ledger is append-only.
    await assert.rejects(c.cloud.pool.query("UPDATE cloud_pos_audit SET staff_name='Другое'"));
    await assert.rejects(c.cloud.pool.query('DELETE FROM cloud_pos_audit'));
  }));

test('a cloud before 101 ends the batch before an audit row, never parks it; deploy-101 takes it and gives audit.read', async () => {
  const older = await migrationsUpTo('cloud', 100);
  try {
    await setup(
      async (c) => {
        const sale = cashSale(c.branch, 1);
        const login = audit(c.branch, 2, { staff_id: edgeStaffId(c.cashier, 'cashier') });
        const next = cashSale(c.branch, 3, 2);
        const rejected = [];
        assert.deepEqual(await c.receive([sale, login, next], rejected), {
          receipts: [posSaleReceiptFor(sale)],
        });
        assert.deepEqual(rejected, []);
        assert.deepEqual(await c.receive([login, next]), { receipts: [] });
        // The journal without 101 shows the office and says the cash desk rows are missing.
        const before = await c.journal.read(c.manager.token, c.branch, { from: DAY, to: DAY });
        assert.equal(before.coverage.pos_audit, false);
        const ready = async () =>
          Object.fromEntries(
            (
              await c.q(
                `SELECT code,revision,'audit.read'=ANY(permissions) AS audit FROM bo_roles
                 WHERE system ORDER BY code`,
              )
            ).map((r) => [r.code, [r.revision, r.audit]]),
          );
        assert.deepEqual(await ready(), {
          accountant: [1, false],
          analyst: [1, false],
          manager: [1, false],
          owner: [1, false],
          shift_manager: [1, false],
        });

        const connection = await c.cloud.pool.connect();
        try {
          const role = (await connection.query('SELECT current_user AS name')).rows[0].name;
          await connection.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
          const inspected = await deployEventJournal(connection, MIGRATIONS, {
            inspect: true,
            role,
          });
          assert.deepEqual(inspected.applied, [MIGRATION_101]);
          await connection.query('ROLLBACK');
          assert.equal(
            (await connection.query("SELECT to_regclass('cloud_pos_audit') t")).rows[0].t,
            null,
          );
          await connection.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
          const deployed = await deployEventJournal(connection, MIGRATIONS, { role });
          await connection.query('COMMIT');
          assert.deepEqual(deployed.applied, [MIGRATION_101]);
          assert.deepEqual(deployed.rows, { cloud_pos_sale_inbox: 1, bo_roles: 5 });
          assert.equal(deployed.grants, 'on');
          await connection.query('BEGIN');
          await assert.rejects(
            deployEventJournal(connection, MIGRATIONS, { role }),
            /Already deployed/,
          );
          await connection.query('ROLLBACK');
        } finally {
          connection.release();
        }
        assert.deepEqual(await ready(), {
          accountant: [2, true],
          analyst: [1, false],
          manager: [2, true],
          owner: [2, true],
          shift_manager: [1, false],
        });
        // The ready roles are exactly the rights of the code, and still guarded (admin.settings
        // of «Владелец» comes with cloud 102, after this step).
        for (const code of ['owner', 'manager', 'accountant']) {
          const [row] = await c.q('SELECT permissions FROM bo_roles WHERE id=$1', [
            SYSTEM_ROLE_IDS[code],
          ]);
          assert.deepEqual(
            row.permissions,
            systemRolePermissions(code).filter((p) => p !== 'admin.settings'),
            code,
          );
        }
        await assert.rejects(
          c.cloud.pool.query("UPDATE bo_roles SET name='Другая' WHERE id=$1", [
            SYSTEM_ROLE_IDS.owner,
          ]),
        );
        assert.deepEqual(await c.receive([login, next]), {
          receipts: [login, next].map((e) => posSaleReceiptFor(e)),
        });
        const after = await c.journal.read(c.manager.token, c.branch, { from: DAY, to: DAY });
        assert.equal(after.coverage.pos_audit, true);
        assert.deepEqual(
          after.events.filter((e) => e.origin === 'pos_audit').map((e) => [e.text, e.person.name]),
          [['Вход по ПИН', 'Синтетическая Алия']],
        );
      },
      { cloudMigrationDirectory: older.directory },
    );
  } finally {
    await older.remove();
  }
});

test('journal: cash desk and office in one list, named by the card, a void once, filters and rights', () =>
  setup(async (c) => {
    const staff = edgeStaffId(c.cashier, 'cashier');
    const stranger = randomUUID();
    // The pinned sale (receipt 1) and its void, made by an edge account without a card.
    const sale = vectorEvent('sale_cash_with_change', c.branch);
    const voided = vectorEvent('void_cash_sale', c.branch, (_, e) => (e.sequence = '2'));
    const events = [
      sale,
      voided,
      // The same void as an audit row of the edge (037): shown once.
      audit(c.branch, 3, {
        staff_id: voided.payload.staff_id,
        action: 'pos_sale.voided',
        resource_id: voided.payload.order_id,
        occurred_at: `${DAY}T06:20:00.000000Z`,
        details: {
          order_id: voided.payload.order_id,
          refund_id: voided.payload.refund_id,
          amount_minor: voided.payload.amount_minor,
          reason_code: voided.payload.reason_code,
          reason: voided.payload.reason,
        },
      }),
      audit(c.branch, 4, {
        staff_id: staff,
        staff_name: 'Учётка кассы',
        occurred_at: `${DAY}T04:00:00.000000Z`,
      }),
      audit(c.branch, 5, {
        staff_id: staff,
        action: 'cash_shift.movement',
        occurred_at: `${DAY}T05:30:00.000000Z`,
        details: {
          cash_shift_id: randomUUID(),
          direction: 'in',
          amount_minor: '10000',
          reason: 'Синтетический размен',
        },
      }),
      audit(c.branch, 6, {
        staff_id: stranger,
        staff_name: 'Синтетический гость кассы',
        action: 'ordering.closed',
        occurred_at: `${DAY}T19:30:00.000000Z`, // 00:30 on 20.11 in Almaty: outside the day
      }),
    ];
    assert.deepEqual(await c.receive(events), {
      receipts: events.map((e) => posSaleReceiptFor(e)),
    });

    const read = (token, query = { from: DAY, to: DAY }, branch = c.branch) =>
      c.journal.read(token, branch, query);
    const day = await read(c.manager.token);
    assert.equal(day.time_zone, 'Asia/Almaty');
    assert.deepEqual([day.from, day.to, day.scope, day.truncated], [DAY, DAY, 'branch', false]);
    assert.ok(Object.values(day.coverage).every(Boolean), JSON.stringify(day.coverage));
    const pos = day.events.filter((e) => e.source === 'pos');
    assert.deepEqual(
      pos.map((e) => [e.origin, e.text, e.person.key, e.person.name, e.amount_minor, e.receipt]),
      [
        [
          'pos_refunds',
          'Отмена чека',
          `staff:${voided.payload.staff_id}`,
          `Сотрудник кассы ${voided.payload.staff_id.slice(0, 8)}`,
          voided.payload.amount_minor,
          1,
        ],
        ['pos_audit', 'Внесение', `employee:${c.cashier}`, 'Синтетическая Алия', '10000', null],
        ['pos_audit', 'Вход по ПИН', `employee:${c.cashier}`, 'Синтетическая Алия', null, null],
      ],
    );
    assert.equal(pos[0].object, 'Чек 1');
    assert.equal(pos[0].reason, voided.payload.reason);
    assert.equal(pos[1].reason, 'Синтетический размен');
    assert.equal(pos[2].terminal_id, TERMINAL);
    // Every instant is in the day of Almaty, newest first.
    assert.deepEqual(
      day.events.map((e) => e.at),
      [...day.events.map((e) => e.at)].sort().reverse(),
    );
    // The next day of Almaty holds the late row of an account without a card.
    const next = await read(c.manager.token, { from: '2026-11-20', to: '2026-11-20' });
    assert.deepEqual(
      next.events.map((e) => [e.text, e.person.key, e.person.name]),
      [['Приём заказов закрыт', `staff:${stranger}`, 'Синтетический гость кассы']],
    );

    // Filters: type, source, person, receipt.
    const ids = async (query) =>
      (await read(c.manager.token, { from: DAY, to: DAY, ...query })).events.map((e) => e.id);
    assert.deepEqual(await ids({ type: 'void' }), [pos[0].id]);
    assert.deepEqual(await ids({ type: 'cash_movement' }), [pos[1].id]);
    assert.deepEqual(await ids({ person: `employee:${c.cashier}` }), [pos[1].id, pos[2].id]);
    assert.deepEqual(await ids({ receipt: '1' }), [pos[0].id]);
    assert.deepEqual(await ids({ receipt: '2' }), []);
    assert.deepEqual(await ids({ source: 'pos', type: 'login' }), [pos[2].id]);

    // Today: the office journal (the card saved by the manager) next to nothing of the desk.
    const today = await c.journal.read(c.manager.token, c.branch, {});
    const office = today.events.filter((e) => e.source === 'office');
    assert.ok(office.length >= 1);
    const saved = office.find((e) => e.origin === 'bo_audit');
    assert.ok(saved);
    assert.equal(saved.person.name, 'Синтетический управляющий');
    assert.deepEqual(
      [saved.action, saved.type, saved.text],
      ['save:employee', 'access', 'Карточка сотрудника сохранена'],
    );
    assert.equal(saved.reason, 'Синтетическая проверка журнала');
    assert.ok(today.events.every((e) => e.source === 'office'));
    for (const e of [...day.events, ...today.events])
      assert.doesNotMatch(`${e.text} ${e.object ?? ''}`, /[—–]|тест/i);

    // Rights: the accountant reads; the shift manager and the analyst do not.
    const accountant = await c.person('Синтетический бухгалтер', 'analyst');
    await designateBackoffice(
      c.cloud.pool,
      accountant.actor_id,
      c.branch,
      'accountant',
      'Синтетически',
    );
    assert.equal((await read(accountant.token)).events.length, day.events.length);
    const shift = await c.person('Синтетический начальник смены', 'analyst');
    await designateBackoffice(
      c.cloud.pool,
      shift.actor_id,
      c.branch,
      'shift_manager',
      'Синтетически',
    );
    const analyst = await c.person('Синтетический аналитик', 'analyst');
    for (const p of [shift, analyst])
      await assert.rejects(read(p.token), (e) => e.code === 'FORBIDDEN');
    await assert.rejects(read('0'.repeat(64)), { code: 'UNAUTHORIZED' });
    // At most 31 days, from and to together, and nothing behind the flag.
    await assert.rejects(read(c.manager.token, { from: '2026-10-01', to: DAY }), {
      code: 'INVALID_REQUEST',
    });
    await assert.rejects(read(c.manager.token, { from: DAY }), { code: 'INVALID_REQUEST' });
    await assert.rejects(
      new EventJournal(c.cloud.pool, { enabled: false }).read(c.manager.token, c.branch, {}),
      { code: 'NOT_FOUND' },
    );
    // scope=all: every point of the organization where the person reads the journal.
    const all = await read(c.manager.token, { from: DAY, to: DAY, scope: 'all' });
    assert.ok(all.branches.some((b) => b.id === c.branch));
    assert.equal(all.events.length, day.events.length);
  }));

test('search by the reason: in SQL, any case, ё as е, %, _ and \\ mean themselves, any locale', () =>
  setup(async (c) => {
    const staff = edgeStaffId(c.cashier, 'cashier');
    const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString();
    const movement = (sequence, n, reason) =>
      audit(c.branch, sequence, {
        staff_id: staff,
        action: 'cash_shift.movement',
        occurred_at: minutesAgo(n),
        details: { cash_shift_id: randomUUID(), direction: 'out', amount_minor: '500', reason },
      });
    const events = [
      movement(1, 9, 'Инкассация 50% выручки'),
      movement(2, 8, 'Инкассация 500 тенге'),
      movement(3, 7, 'Ёлка_у_входа'),
      movement(4, 6, 'Путь C:\\касса'),
      audit(c.branch, 5, { staff_id: staff, occurred_at: minutesAgo(5) }),
    ];
    assert.deepEqual(await c.receive(events), {
      receipts: events.map((e) => posSaleReceiptFor(e)),
    });
    const reasons = async (text, extra = {}) =>
      (await c.journal.read(c.manager.token, c.branch, { text, ...extra })).events.map(
        (e) => e.reason,
      );
    // Without the text: also the sign-in, the device and the access of the setup.
    const all = await c.journal.read(c.manager.token, c.branch, {});
    assert.equal(all.text, null);
    assert.ok(all.events.length > 6, String(all.events.length));
    assert.deepEqual(await reasons('ИНКАССАЦИЯ'), [
      'Инкассация 500 тенге',
      'Инкассация 50% выручки',
    ]);
    assert.deepEqual(await reasons('50%'), ['Инкассация 50% выручки']);
    assert.deepEqual(await reasons('%'), ['Инкассация 50% выручки']);
    assert.deepEqual(await reasons('5_0'), []);
    assert.deepEqual(await reasons('_у_'), ['Ёлка_у_входа']);
    assert.deepEqual(await reasons('елка'), ['Ёлка_у_входа']);
    assert.deepEqual(await reasons('ЁЛКА'), ['Ёлка_у_входа']);
    assert.deepEqual(await reasons('c:\\'), ['Путь C:\\касса']);
    // The cabinet: the reason of the card the manager saved.
    const office = await c.journal.read(c.manager.token, c.branch, { text: 'проверка ЖУРНАЛА' });
    assert.deepEqual(
      office.events.map((e) => [e.source, e.text]),
      [['office', 'Карточка сотрудника сохранена']],
    );
    assert.equal(office.text, 'проверка ЖУРНАЛА');
    // Together with the other filters, inside the window of at most 31 days.
    assert.deepEqual(await reasons('инкассация', { type: 'login' }), []);
    assert.deepEqual(await reasons('инкассация', { source: 'office' }), []);
    assert.deepEqual(await reasons('инкассация', { person: `employee:${c.cashier}` }), [
      'Инкассация 500 тенге',
      'Инкассация 50% выручки',
    ]);
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(new Date());
    await assert.rejects(
      c.journal.read(c.manager.token, c.branch, { text: 'размен', from: '2026-01-01', to: day }),
      { code: 'INVALID_REQUEST' },
    );
    for (const text of ['', '   ', 'x'.repeat(101), 'a\u0000b'])
      await assert.rejects(c.journal.read(c.manager.token, c.branch, { text }), {
        code: 'INVALID_REQUEST',
      });
    // The folding needs no collation: the same answer under the C locale of a point database.
    const [folded] = await c.q(
      `SELECT ${foldSql('$1::text COLLATE "C"')} AS v, ${foldSql('$1::text COLLATE "C"')}
         LIKE ${foldSql('$2::text COLLATE "C"')} ESCAPE '\\' AS hit`,
      ['ЁЛКА Әже ҒҚҢӨҰҮҺІ Abc', '%ӘЖЕ%'],
    );
    assert.deepEqual(folded, { v: 'елка әже ғқңөұүһі abc', hit: true });
  }));
