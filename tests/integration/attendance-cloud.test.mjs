// «Явки с кассы» in the cloud (cloud 098, stage 5 «Персонал», slice 2; docs/operations/
// backoffice-staff.md): the posSales receiver stores each `attendance` mark once and turns the
// mark of an employee card into a workforce event of source `pos`, which the time sheet proposes
// and the manager confirms; an unknown cash desk account keeps its mark without a card; a cloud
// before 098 ends the batch before the mark (never parked) and takes it after deploy-098; a late
// mark of a closed month stays «неразобранная». Synthetic names and ids only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { hashJson } from '@pickchick/menu-sync';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import {
  Backoffice,
  EDGE_STAFF_ID_VECTOR,
  edgeStaffId,
  grantBackoffice,
} from '../../packages/backoffice-core/dist/index.js';
import { Workforce } from '../../packages/backoffice-core/dist/workforce-store.js';
import { proposeAttendance } from '../../packages/backoffice-core/dist/workforce.js';
import { posSaleReceiptFor, receivePosSales } from '../../packages/pos-order-sync/dist/index.js';
import {
  cashSale,
  migrationsUpTo,
  withPosSalesDatabases,
} from '../../packages/pos-order-sync/tests/sales-cloud-fixture.mjs';
import { authFor } from '../helpers/sync.mjs';
import {
  MIGRATION_098,
  deployAttendance,
  parseArguments,
} from '../../infra/staging/attendance-owner.mjs';
import { attendanceGrants } from '../../infra/staging/attendance-grants.mjs';

const MONTH = '2026-09-01';
const MIGRATIONS = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
const request = (command, reason = 'Синтетическая проверка явок') => ({
  request_id: randomUUID(),
  reason,
  command,
});

/** One attendance event of the posSales stream (contracts pos-attendance.ts). */
function mark(branch, sequence, fields) {
  const payload = {
    attendance_id: randomUUID(),
    personal_shift_id: randomUUID(),
    branch_id: branch,
    terminal_id: '10000000-0000-4000-8000-0000000000a1',
    direction: 'in',
    occurred_at: '2026-09-01T09:00:12.345+05:00',
    ...fields,
  };
  return {
    event_id: randomUUID(),
    branch_id: branch,
    sequence: String(sequence),
    kind: 'attendance',
    occurred_at: new Date(payload.occurred_at).toISOString(),
    payload,
  };
}

/** posSales databases, a back-office manager, two employee cards and the time sheet. */
const setup = (run, options) =>
  withPosSalesDatabases(async (c) => {
    const manager = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Синтетический управляющий',
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, manager.actor_id, c.branch, 'manager');
    const bo = new Backoffice(c.cloud.pool, true);
    const card = async (name, role) => {
      const employee = randomUUID();
      await bo.command(
        manager.token,
        c.branch,
        request({
          type: 'save',
          kind: 'employee',
          id: employee,
          expected_revision: 0,
          payload: { name, role, active: true, note: '' },
        }),
      );
      return employee;
    };
    const cashier = await card('Синтетическая Алия', 'cashier');
    const cook = await card('Синтетический Ерлан', 'cook');
    const workforce = new Workforce(c.cloud.pool, true);
    const send = (command) => workforce.command(manager.token, c.branch, request(command));
    const read = () => workforce.read(manager.token, c.branch, MONTH);
    const receive = (events, rejected = []) =>
      receivePosSales(
        c.cloud.pool,
        authFor(c.identity),
        { events },
        {
          onRejected: (r) => rejected.push(r),
        },
      );
    const q = async (sql, params) => (await c.cloud.pool.query(sql, params)).rows;
    await run({ ...c, manager, bo, cashier, cook, workforce, send, read, receive, q });
  }, options);

test('098: bo_edge_staff_id is edgeStaffId byte for byte; actor is NULL exactly for source pos', () =>
  setup(async (c) => {
    const vector = (
      await c.q(
        `SELECT bo_edge_staff_id($1,'cashier')::text cashier,
           bo_edge_staff_id($1,'shift_manager')::text shift_manager,
           bo_edge_staff_id($1,'kitchen')::text kitchen`,
        [EDGE_STAFF_ID_VECTOR.employee_id],
      )
    )[0];
    assert.deepEqual(vector, { ...EDGE_STAFF_ID_VECTOR.ids });
    for (let i = 0; i < 20; i++) {
      const employee = randomUUID();
      const [row] = await c.q(`SELECT bo_edge_staff_id($1,'kitchen')::text id`, [employee]);
      assert.equal(row.id, edgeStaffId(employee, 'kitchen'));
    }
    const insert = (source, actor) =>
      c.cloud.pool.query(
        `INSERT INTO bo_workforce_events(id,branch_id,employee_id,source,external_id,occurred_at,
         direction,payload,actor_id) VALUES($1,$2,$3,$4,$5,'2026-09-01T04:00:00Z','in','{}',$6)`,
        [randomUUID(), c.branch, c.cashier, source, randomUUID(), actor],
      );
    await assert.rejects(insert('pos', c.manager.actor_id), { code: '23514' });
    await assert.rejects(insert('manual_csv', null), { code: '23514' });
    // The import command never writes the source of the receiver.
    await assert.rejects(
      c.send({
        type: 'import',
        source: 'pos',
        events: [
          {
            external_id: 'x-1',
            employee_id: c.cashier,
            occurred_at: '2026-09-01T09:00:00+05:00',
            direction: 'in',
          },
        ],
      }),
      { code: 'INVALID_REQUEST' },
    );
    // The ledger is immutable.
    const event = mark(c.branch, 1, { staff_id: edgeStaffId(c.cashier, 'cashier') });
    await c.receive([event]);
    await assert.rejects(
      c.cloud.pool.query('UPDATE cloud_pos_attendance SET staff_id=$1', [randomUUID()]),
      { code: '23514' },
    );
    await assert.rejects(c.cloud.pool.query('DELETE FROM cloud_pos_attendance'), {
      code: '23514',
    });
  }));

test('a cashier opens and closes a personal shift: workforce events of source pos, proposed and confirmed', () =>
  setup(async (c) => {
    const staff = edgeStaffId(c.cashier, 'cashier'),
      manager = edgeStaffId(c.cook, 'shift_manager'),
      shift = randomUUID();
    const open = mark(c.branch, 1, { staff_id: staff, personal_shift_id: shift });
    const close = mark(c.branch, 2, {
      staff_id: staff,
      personal_shift_id: shift,
      direction: 'out',
      occurred_at: '2026-09-01T17:30:05.900+05:00',
      closed_by_staff_id: manager,
    });
    // A cook opens with the kitchen role of the card.
    const kitchen = mark(c.branch, 3, {
      staff_id: edgeStaffId(c.cook, 'kitchen'),
      occurred_at: '2026-09-02T08:00:00Z',
    });
    const rejected = [];
    assert.deepEqual(await c.receive([open, close, kitchen], rejected), {
      receipts: [open, close, kitchen].map((e) => posSaleReceiptFor(e)),
    });
    assert.deepEqual(rejected, []);
    const ledger = await c.q(
      `SELECT attendance_id::text,employee_id::text,direction,closed_by_staff_id::text,
         payload_hash,workforce_event_id IS NOT NULL AS linked
       FROM cloud_pos_attendance ORDER BY occurred_at`,
    );
    assert.deepEqual(ledger, [
      {
        attendance_id: open.payload.attendance_id,
        employee_id: c.cashier,
        direction: 'in',
        closed_by_staff_id: null,
        payload_hash: hashJson(open.payload),
        linked: true,
      },
      {
        attendance_id: close.payload.attendance_id,
        employee_id: c.cashier,
        direction: 'out',
        closed_by_staff_id: manager,
        payload_hash: hashJson(close.payload),
        linked: true,
      },
      {
        attendance_id: kitchen.payload.attendance_id,
        employee_id: c.cook,
        direction: 'in',
        closed_by_staff_id: null,
        payload_hash: hashJson(kitchen.payload),
        linked: true,
      },
    ]);
    const events = await c.q(
      `SELECT e.employee_id::text,e.source,e.external_id,e.direction,e.actor_id,
         to_char(e.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS') utc,e.payload
       FROM bo_workforce_events e JOIN cloud_pos_attendance a ON a.workforce_event_id=e.id
       ORDER BY e.occurred_at`,
    );
    assert.deepEqual(
      events.map((e) => [e.employee_id, e.source, e.external_id, e.direction, e.actor_id, e.utc]),
      [
        [c.cashier, 'pos', open.payload.attendance_id, 'in', null, '2026-09-01T04:00:12.000'],
        [c.cashier, 'pos', close.payload.attendance_id, 'out', null, '2026-09-01T12:30:05.000'],
        [c.cook, 'pos', kitchen.payload.attendance_id, 'in', null, '2026-09-02T08:00:00.000'],
      ],
    );
    assert.deepEqual(events[1].payload, {
      attendance_id: close.payload.attendance_id,
      personal_shift_id: shift,
      staff_id: staff,
      terminal_id: close.payload.terminal_id,
      occurred_at: close.payload.occurred_at,
      closed_by_staff_id: manager,
    });

    // The time sheet: two unresolved marks of the cashier and one of the cook.
    let sheet = await c.read();
    assert.equal(sheet.pos_attendance, true);
    assert.deepEqual(sheet.pos_unknown_marks, []);
    assert.equal(sheet.unresolved_events, 3);
    const mine = sheet.events.filter((e) => e.employee_id === c.cashier);
    assert.deepEqual(
      mine.map((e) => [e.source, e.payload.personal_shift_id]),
      [
        ['pos', shift],
        ['pos', shift],
      ],
    );
    const proposal = proposeAttendance(
      // Whole seconds (098 truncates), as the time sheet takes them.
      mine.map((e) => ({
        ...e,
        occurred_at: new Date(e.occurred_at).toISOString().replace('.000Z', 'Z'),
      })),
    );
    assert.equal(proposal.approvable, true);
    assert.deepEqual(proposal.intervals, [
      { start: '2026-09-01T04:00:12Z', end: '2026-09-01T12:30:05Z' },
    ]);
    // The manager confirms the proposed interval with a reason: the marks are resolved.
    await c.send({
      type: 'save',
      kind: 'time',
      id: randomUUID(),
      expected_revision: 0,
      payload: {
        employee_id: c.cashier,
        date: '2026-09-01',
        status: 'approved',
        attendance: 'worked',
        intervals: [{ start: '2026-09-01T09:00:12+05:00', end: '2026-09-01T17:30:05+05:00' }],
        source_event_ids: mine.map((e) => e.id),
        note: 'По отметкам с кассы',
      },
    });
    sheet = await c.read();
    assert.equal(sheet.unresolved_events, 1);
    // A card with workforce marks cannot be deleted (only made inactive), as with device marks.
    const [card] = await c.q(
      "SELECT revision FROM bo_records WHERE branch_id=$1 AND kind='employee' AND id=$2",
      [c.branch, c.cook],
    );
    await assert.rejects(
      c.send({ type: 'delete', kind: 'employee', id: c.cook, expected_revision: card.revision }),
      { code: 'NOT_READY' },
    );
  }));

test('a mark is stored once: repeats are acknowledged, another payload is a conflict', () =>
  setup(async (c) => {
    const first = mark(c.branch, 1, { staff_id: edgeStaffId(c.cashier, 'cashier') });
    assert.deepEqual(await c.receive([first]), { receipts: [posSaleReceiptFor(first)] });
    // The same event again: a duplicate, acknowledged again.
    assert.deepEqual(await c.receive([first]), { receipts: [posSaleReceiptFor(first)] });
    // The same mark under another event id (the edge wrote it twice): acknowledged, one row.
    const again = { ...first, event_id: randomUUID(), sequence: '2' };
    assert.deepEqual(await c.receive([again]), { receipts: [posSaleReceiptFor(again)] });
    // The same attendance_id with another payload: CONFLICT, nothing of it is stored.
    const changed = {
      ...first,
      event_id: randomUUID(),
      sequence: '3',
      payload: { ...first.payload, occurred_at: '2026-09-01T09:05:00+05:00' },
    };
    const rejected = [];
    assert.deepEqual(await c.receive([changed], rejected), {
      receipts: [],
      rejected: { event_id: changed.event_id, code: 'CONFLICT' },
    });
    assert.deepEqual(rejected, [
      {
        event_id: changed.event_id,
        kind: 'attendance',
        code: 'CONFLICT',
        reason: 'attendance_identity',
      },
    ]);
    // A second open of the same personal shift is refused by the ledger.
    const twice = mark(c.branch, 3, {
      staff_id: edgeStaffId(c.cashier, 'cashier'),
      personal_shift_id: first.payload.personal_shift_id,
    });
    assert.equal((await c.receive([twice])).rejected?.code, 'INVALID_EVENT');
    // A payload of another branch than its envelope is invalid.
    const foreign = mark(c.branch, 3, { staff_id: edgeStaffId(c.cashier, 'cashier') });
    foreign.payload.branch_id = randomUUID();
    assert.equal((await c.receive([foreign])).rejected?.code, 'INVALID_EVENT');
    assert.deepEqual(
      await c.q(
        `SELECT (SELECT count(*)::int FROM cloud_pos_attendance) marks,
           (SELECT count(*)::int FROM bo_workforce_events WHERE source='pos') events,
           (SELECT count(*)::int FROM cloud_pos_sale_inbox WHERE kind='attendance') inbox`,
      ),
      [{ marks: 1, events: 1, inbox: 2 }],
    );
  }));

test('an unknown cash desk account keeps its mark without a card; the batch goes on', () =>
  setup(async (c) => {
    // A card removed in the cabinet is no target either.
    const [removed] = await c.q(
      "SELECT revision FROM bo_records WHERE branch_id=$1 AND kind='employee' AND id=$2",
      [c.branch, c.cook],
    );
    await c.send({
      type: 'delete',
      kind: 'employee',
      id: c.cook,
      expected_revision: removed.revision,
    });
    const stranger = randomUUID();
    const unknown = mark(c.branch, 1, { staff_id: stranger });
    const gone = mark(c.branch, 2, {
      staff_id: edgeStaffId(c.cook, 'cashier'),
      direction: 'in',
      occurred_at: '2026-09-03T10:00:00+05:00',
    });
    const sale = cashSale(c.branch, 3);
    const known = mark(c.branch, 4, { staff_id: edgeStaffId(c.cashier, 'shift_manager') });
    const rejected = [];
    assert.deepEqual(await c.receive([unknown, gone, sale, known], rejected), {
      receipts: [unknown, gone, sale, known].map((e) => posSaleReceiptFor(e)),
    });
    assert.deepEqual(rejected, []);
    assert.deepEqual(
      await c.q(
        `SELECT staff_id::text,employee_id,workforce_event_id FROM cloud_pos_attendance
         WHERE employee_id IS NULL ORDER BY occurred_at`,
      ),
      [
        { staff_id: stranger, employee_id: null, workforce_event_id: null },
        { staff_id: edgeStaffId(c.cook, 'cashier'), employee_id: null, workforce_event_id: null },
      ],
    );
    const sheet = await c.read();
    assert.deepEqual(
      sheet.pos_unknown_marks.map((m) => [m.staff_id, m.direction]),
      [
        [stranger, 'in'],
        [edgeStaffId(c.cook, 'cashier'), 'in'],
      ],
    );
    assert.equal(sheet.pos_unknown_truncated, false);
    // Only the known mark is a workforce event to resolve.
    assert.equal(sheet.unresolved_events, 1);
  }));

test('a late mark of a closed month is stored and stays «неразобранная»; the snapshot keeps', () =>
  setup(async (c) => {
    const closed = await c.send({
      type: 'period',
      month: MONTH,
      closed: true,
      expected_revision: 0,
    });
    assert.equal(closed.closed, true);
    const before = (await c.read()).period.snapshot;
    const late = mark(c.branch, 1, {
      staff_id: edgeStaffId(c.cashier, 'cashier'),
      occurred_at: '2026-09-15T09:00:00+05:00',
    });
    assert.deepEqual(await c.receive([late]), { receipts: [posSaleReceiptFor(late)] });
    const sheet = await c.read();
    assert.equal(sheet.period.closed, true);
    assert.deepEqual(sheet.period.snapshot, before);
    assert.equal(sheet.unresolved_events, 1);
    assert.equal(sheet.events[0].source, 'pos');
    // Resolving it needs an explicit reopening, as for any late event.
    await assert.rejects(
      c.send({
        type: 'save',
        kind: 'time',
        id: randomUUID(),
        expected_revision: 0,
        payload: {
          employee_id: c.cashier,
          date: '2026-09-15',
          status: 'approved',
          attendance: 'worked',
          intervals: [{ start: '2026-09-15T09:00:00+05:00', end: '2026-09-15T18:00:00+05:00' }],
          source_event_ids: [sheet.events[0].id],
          note: 'По отметкам с кассы',
        },
      }),
      { code: 'CONFLICT' },
    );
  }));

test('a cloud before 098 ends the batch before a mark, never parks it; deploy-098 takes it', async () => {
  const older = await migrationsUpTo('cloud', 97);
  try {
    await setup(
      async (c) => {
        const sale = cashSale(c.branch, 1);
        const open = mark(c.branch, 2, { staff_id: edgeStaffId(c.cashier, 'cashier') });
        const next = cashSale(c.branch, 3, 2);
        const rejected = [];
        assert.deepEqual(await c.receive([sale, open, next], rejected), {
          receipts: [posSaleReceiptFor(sale)],
        });
        assert.deepEqual(rejected, []);
        // Heading the batch it is simply not acknowledged (NO_PROGRESS on the edge).
        assert.deepEqual(await c.receive([open, next]), { receipts: [] });
        const sheet = await c.read();
        assert.equal(sheet.pos_attendance, false);
        assert.deepEqual(sheet.pos_unknown_marks, []);

        // The owner step, on the same ledger the API sees, with the role of this test.
        const connection = await c.cloud.pool.connect();
        try {
          const role = (await connection.query('SELECT current_user AS name')).rows[0].name;
          await connection.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
          const inspected = await deployAttendance(connection, MIGRATIONS, { inspect: true, role });
          assert.deepEqual(inspected.applied, [MIGRATION_098]);
          await connection.query('ROLLBACK');
          assert.equal(
            (await connection.query("SELECT to_regclass('cloud_pos_attendance') t")).rows[0].t,
            null,
          );
          await connection.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
          const deployed = await deployAttendance(connection, MIGRATIONS, { role });
          await connection.query('COMMIT');
          assert.deepEqual(deployed.applied, [MIGRATION_098]);
          assert.deepEqual(deployed.rows, { cloud_pos_sale_inbox: 1, bo_workforce_events: 0 });
          assert.equal(deployed.grants, 'on');
          assert.equal(deployed.workforce_rights, true);
          await connection.query('BEGIN');
          await assert.rejects(
            deployAttendance(connection, MIGRATIONS, { role }),
            /Already deployed/,
          );
          await connection.query('ROLLBACK');
        } finally {
          connection.release();
        }
        assert.deepEqual(await c.receive([open, next]), {
          receipts: [open, next].map((e) => posSaleReceiptFor(e)),
        });
        assert.equal((await c.read()).unresolved_events, 1);
      },
      { cloudMigrationDirectory: older.directory },
    );
  } finally {
    await older.remove();
  }
});

test('attendance owner: arguments and grants SQL', () => {
  assert.deepEqual(parseArguments(['inspect-098']), { command: 'inspect-098' });
  assert.deepEqual(parseArguments(['deploy-098']), { command: 'deploy-098' });
  assert.deepEqual(parseArguments(['grants', 'off']), { command: 'grants', enabled: false });
  assert.throws(() => parseArguments(['deploy-098', '--force']));
  assert.throws(() => parseArguments(['grants', 'write']));
  assert.throws(() => parseArguments(['deploy-097']));
  const on = attendanceGrants('pickchick_app', true);
  assert.match(on, /REVOKE ALL ON "public"."cloud_pos_attendance" FROM "pickchick_app"/);
  assert.match(on, /GRANT SELECT, INSERT ON "public"."cloud_pos_attendance" TO "pickchick_app"/);
  assert.doesNotMatch(on, /UPDATE|DELETE|TRUNCATE/);
  assert.doesNotMatch(attendanceGrants('pickchick_app', false), /GRANT/);
  assert.throws(() => attendanceGrants('bad role', true));
});
