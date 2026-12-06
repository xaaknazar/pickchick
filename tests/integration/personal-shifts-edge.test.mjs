// «Явки с кассы» on the point (edge 036; docs/operations/backoffice-staff.md «Срез 2»): a person
// opens and closes their own personal shift at the cash desk; every open and close is one
// attendance mark and one posSales event of kind 'attendance' in the same transaction; a shift
// manager lists the open shifts and closes a forgotten one of another person. A personal shift is
// not the cash shift: a person without any cash shift opens one. Synthetic data only.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool } from '@pickchick/database';
import { createEdge } from '@pickchick/edge';
import {
  closeOtherPersonalShift,
  closePersonalShift,
  currentPersonalShift,
  listOpenPersonalShifts,
  openPersonalShift,
  provisionStaff,
} from '@pickchick/local-orders';
import {
  ErrorSchema,
  POS_ATTENDANCE_EVENT_KIND,
  PosAttendanceEventSchema,
  PosPersonalShiftCloseResultSchema,
  PosPersonalShiftListSchema,
  PosPersonalShiftStateSchema,
} from '@pickchick/contracts';
import { hashJson } from '@pickchick/menu-sync';
import {
  createPosSalesSchedule,
  parsePosSaleEvent,
  provisionEdgePosSync,
  syncPosSalesOnce,
} from '@pickchick/pos-order-sync';
import { applyEdgeRuntimeGrants } from '../../infra/windows/edge-runtime-grants.mjs';
import {
  PERSONAL_SHIFTS_MIGRATION,
  personalShiftsEntries,
} from '../../infra/windows/personal-shifts-grants.mjs';
import { request, running, withSyncDatabases } from '../helpers/sync.mjs';
import { staffAuth, staffHeaders } from '../helpers/orders.mjs';

const code = (expected) => (error) => error.code === expected;

/** A branch with a cashier and a cook on one desk and a shift manager on another; no cash shift. */
function desk(run) {
  return withSyncDatabases(async (ctx) => {
    const terminal = randomUUID(),
      other = randomUUID();
    const staff = (role, name, terminalId = terminal) =>
      provisionStaff(ctx.edge.pool, ctx.branch, {
        staff_id: randomUUID(),
        terminal_id: terminalId,
        name,
        role,
      });
    const cashier = await staff('cashier', 'Синтетический кассир');
    const cook = await staff('cashier', 'Синтетический повар');
    const manager = await staff('shift_manager', 'Синтетический начальник', other);
    await run({ ...ctx, pool: ctx.edge.pool, terminal, other, cashier, cook, manager });
  });
}
const outbox = async (pool) =>
  (
    await pool.query(
      `SELECT kind,entity_id,payload,payload_hash,sequence::text AS sequence FROM pos_sale_outbox
       ORDER BY sequence`,
    )
  ).rows;
const marks = async (pool) =>
  (
    await pool.query(
      `SELECT id,personal_shift_id,staff_id,terminal_id,direction,closed_by_staff_id
       FROM local_attendance_marks ORDER BY recorded_at,id`,
    )
  ).rows;
const audits = async (pool) =>
  (
    await pool.query(
      "SELECT staff_id,action,resource_id FROM local_audit WHERE action LIKE 'personal_shift.%' ORDER BY occurred_at,id",
    )
  ).rows;

test('open and close: one shift, one mark and one attendance event each; idempotent; no cash shift needed', () =>
  desk(async (ctx) => {
    const { pool, branch, cook } = ctx;
    const auth = staffAuth(cook);
    assert.deepEqual(await currentPersonalShift(pool, branch, auth), { shift: null });
    const key = randomUUID();
    const opened = await openPersonalShift(pool, branch, auth, key, {});
    PosPersonalShiftStateSchema.parse(opened);
    assert.equal(opened.shift.staff_id, cook.staff_id);
    assert.equal(opened.shift.terminal_id, ctx.terminal);
    // The same request again: the stored result, nothing new.
    assert.deepEqual(await openPersonalShift(pool, branch, auth, key, {}), opened);
    // A new request while open: the open shift as it is, no second mark.
    assert.deepEqual(await openPersonalShift(pool, branch, auth, randomUUID()), opened);
    assert.deepEqual(await currentPersonalShift(pool, branch, auth), opened);
    // A different body under a used key is a conflict; a body with keys is refused.
    assert.throws(
      () => openPersonalShift(pool, branch, auth, randomUUID(), { staff_id: cook.staff_id }),
      code('INVALID_REQUEST'),
    );
    assert.equal(
      (await pool.query('SELECT count(*)::int AS n FROM local_cash_shifts')).rows[0].n,
      0,
    );
    let events = await outbox(pool);
    assert.equal(events.length, 1);
    const shiftId = opened.shift.personal_shift_id;

    const closeKey = randomUUID();
    const closed = await closePersonalShift(pool, branch, auth, closeKey, {
      personal_shift_id: shiftId,
    });
    PosPersonalShiftCloseResultSchema.parse(closed);
    assert.equal(closed.closed.personal_shift_id, shiftId);
    assert.equal(closed.closed.closed_by_staff_id, cook.staff_id);
    assert.ok(Date.parse(closed.closed.closed_at) >= Date.parse(opened.shift.opened_at));
    assert.deepEqual(
      await closePersonalShift(pool, branch, auth, closeKey, { personal_shift_id: shiftId }),
      closed,
    );
    await assert.rejects(
      closePersonalShift(pool, branch, auth, closeKey, { personal_shift_id: randomUUID() }),
      code('CONFLICT'),
    );
    // Closing when nothing is open is a typed refusal.
    await assert.rejects(
      closePersonalShift(pool, branch, auth, randomUUID(), { personal_shift_id: shiftId }),
      code('PERSONAL_SHIFT_NOT_OPEN'),
    );
    assert.throws(
      () => closePersonalShift(pool, branch, auth, randomUUID(), {}),
      code('INVALID_REQUEST'),
    );
    assert.deepEqual(await currentPersonalShift(pool, branch, auth), { shift: null });

    // The outbox: in, then out, each the exact PosAttendanceEventSchema payload with its hash.
    events = await outbox(pool);
    assert.deepEqual(
      events.map((e) => [e.kind, e.payload.direction]),
      [
        [POS_ATTENDANCE_EVENT_KIND, 'in'],
        [POS_ATTENDANCE_EVENT_KIND, 'out'],
      ],
    );
    for (const event of events) {
      assert.deepEqual(PosAttendanceEventSchema.parse(event.payload), event.payload);
      assert.equal(event.payload_hash, hashJson(event.payload));
      assert.equal(event.entity_id, event.payload.attendance_id);
      assert.equal(event.payload.personal_shift_id, shiftId);
      assert.equal(event.payload.branch_id, branch);
      assert.equal(event.payload.staff_id, cook.staff_id);
      assert.equal(event.payload.terminal_id, ctx.terminal);
      assert.ok(!('closed_by_staff_id' in event.payload));
    }
    assert.equal(events[0].payload.occurred_at, opened.shift.opened_at);
    assert.equal(events[1].payload.occurred_at, closed.closed.closed_at);
    // The marks are the payloads column by column.
    assert.deepEqual(
      (await marks(pool)).map((m) => [m.id, m.direction, m.closed_by_staff_id]),
      events.map((e) => [e.payload.attendance_id, e.payload.direction, null]),
    );
    assert.deepEqual(
      (await audits(pool)).map((a) => a.action),
      ['personal_shift.opened', 'personal_shift.closed'],
    );
    // A new day: a new shift and a new pair.
    const again = await openPersonalShift(pool, branch, auth, randomUUID());
    assert.notEqual(again.shift.personal_shift_id, shiftId);
    assert.equal((await outbox(pool)).length, 3);
  }));

test('one open shift per person; another person cannot close it; a shift manager lists and closes it', () =>
  desk(async (ctx) => {
    const { pool, branch, cashier, cook, manager } = ctx;
    const mine = await openPersonalShift(pool, branch, staffAuth(cashier), randomUUID());
    const cooks = await openPersonalShift(pool, branch, staffAuth(cook), randomUUID());
    assert.notEqual(mine.shift.personal_shift_id, cooks.shift.personal_shift_id);
    // The own close route never reaches another person's shift.
    await assert.rejects(
      closePersonalShift(pool, branch, staffAuth(cashier), randomUUID(), {
        personal_shift_id: cooks.shift.personal_shift_id,
      }),
      code('PERSONAL_SHIFT_NOT_OPEN'),
    );
    // Only a shift manager lists or closes others.
    await assert.rejects(
      listOpenPersonalShifts(pool, branch, staffAuth(cashier)),
      code('FORBIDDEN'),
    );
    await assert.rejects(
      closeOtherPersonalShift(pool, branch, staffAuth(cashier), randomUUID(), {
        personal_shift_id: cooks.shift.personal_shift_id,
      }),
      code('FORBIDDEN'),
    );
    const list = await listOpenPersonalShifts(pool, branch, staffAuth(manager));
    PosPersonalShiftListSchema.parse(list);
    assert.deepEqual(
      list.shifts.map((s) => [s.personal_shift_id, s.name, s.role]),
      [
        [mine.shift.personal_shift_id, 'Синтетический кассир', 'cashier'],
        [cooks.shift.personal_shift_id, 'Синтетический повар', 'cashier'],
      ],
    );
    // The database keeps one open shift per person and branch whatever the caller does.
    await assert.rejects(
      pool.query(
        'INSERT INTO local_personal_shifts(id,branch_id,staff_id,terminal_id) VALUES($1,$2,$3,$4)',
        [randomUUID(), branch, cook.staff_id, ctx.terminal],
      ),
      { code: '23505' },
    );
    const key = randomUUID();
    const closed = await closeOtherPersonalShift(pool, branch, staffAuth(manager), key, {
      personal_shift_id: cooks.shift.personal_shift_id,
    });
    assert.equal(closed.closed.closed_by_staff_id, manager.staff_id);
    assert.equal(closed.closed.closed_terminal_id, ctx.other);
    assert.deepEqual(
      await closeOtherPersonalShift(pool, branch, staffAuth(manager), key, {
        personal_shift_id: cooks.shift.personal_shift_id,
      }),
      closed,
    );
    await assert.rejects(
      closeOtherPersonalShift(pool, branch, staffAuth(manager), randomUUID(), {
        personal_shift_id: cooks.shift.personal_shift_id,
      }),
      code('PERSONAL_SHIFT_NOT_OPEN'),
    );
    const out = (await outbox(pool)).at(-1);
    assert.deepEqual(PosAttendanceEventSchema.parse(out.payload), out.payload);
    assert.equal(out.payload.direction, 'out');
    assert.equal(out.payload.staff_id, cook.staff_id);
    assert.equal(out.payload.closed_by_staff_id, manager.staff_id);
    assert.equal(out.payload.terminal_id, ctx.other);
    assert.equal(out.payload_hash, hashJson(out.payload));
    assert.deepEqual((await audits(pool)).at(-1), {
      staff_id: manager.staff_id,
      action: 'personal_shift.closed_other',
      resource_id: cooks.shift.personal_shift_id,
    });
    // A manager closing their own shift through close-other names nobody else.
    const own = await openPersonalShift(pool, branch, staffAuth(manager), randomUUID());
    await closeOtherPersonalShift(pool, branch, staffAuth(manager), randomUUID(), {
      personal_shift_id: own.shift.personal_shift_id,
    });
    assert.ok(!('closed_by_staff_id' in (await outbox(pool)).at(-1).payload));
    assert.deepEqual(
      (await listOpenPersonalShifts(pool, branch, staffAuth(manager))).shifts.map(
        (s) => s.staff_id,
      ),
      [cashier.staff_id],
    );
  }));

test('036 guards: a shift closes once, never changes identity, is never deleted; marks are immutable', () =>
  desk(async (ctx) => {
    const { pool, branch, cook } = ctx;
    const opened = await openPersonalShift(pool, branch, staffAuth(cook), randomUUID());
    const id = opened.shift.personal_shift_id;
    await assert.rejects(
      pool.query('UPDATE local_personal_shifts SET opened_at=opened_at-interval $$1 hour$$'),
      { code: '23514' },
    );
    await assert.rejects(pool.query('DELETE FROM local_personal_shifts WHERE id=$1', [id]), {
      code: '23514',
    });
    await closePersonalShift(pool, branch, staffAuth(cook), randomUUID(), {
      personal_shift_id: id,
    });
    await assert.rejects(
      pool.query('UPDATE local_personal_shifts SET closed_at=clock_timestamp() WHERE id=$1', [id]),
      { code: '23514' },
    );
    await assert.rejects(pool.query("UPDATE local_attendance_marks SET direction='in'"), {
      code: '23514',
    });
    await assert.rejects(pool.query('DELETE FROM local_attendance_marks'), { code: '23514' });
    // The posSales kind list is 026's plus 'attendance' and nothing else.
    const check = (
      await pool.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
         WHERE conrelid='pos_sale_outbox'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%kind%'`,
      )
    ).rows.map((r) => r.def);
    assert.equal(check.length, 1);
    for (const kind of ['sale', 'void', 'refund', 'fiscal', 'shift_report', 'attendance'])
      assert.match(check[0], new RegExp(`'${kind}'`));
    await assert.rejects(
      pool.query(
        `INSERT INTO pos_sale_outbox(branch_id,kind,entity_id,payload,payload_hash)
         VALUES($1,'other',$2,'{}',$3)`,
        [branch, randomUUID(), 'a'.repeat(64)],
      ),
      { code: '23514' },
    );
  }));

test('the posSales sender sends attendance events in sequence order with the other kinds', () =>
  desk(async (ctx) => {
    const { pool, branch, cook, manager } = ctx;
    const opened = await openPersonalShift(pool, branch, staffAuth(cook), randomUUID());
    await openPersonalShift(pool, branch, staffAuth(manager), randomUUID());
    await closeOtherPersonalShift(pool, branch, staffAuth(manager), randomUUID(), {
      personal_shift_id: opened.shift.personal_shift_id,
    });
    await provisionEdgePosSync(pool, {
      branchId: branch,
      organizationId: ctx.org,
      deviceId: ctx.device,
    });
    const identity = {
      device_id: ctx.device,
      branch_id: branch,
      token: randomBytes(32).toString('hex'),
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const sent = [];
    // A cloud that accepts the first event and stops the batch before the next (as a cloud
    // without 098 does in front of an attendance event): nothing is dropped or reordered.
    let accept = 1;
    const fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      sent.push(body.events.map((e) => [e.sequence, e.kind]));
      const receipts = body.events.slice(0, accept).map((e) => ({
        event_id: e.event_id,
        sequence: e.sequence,
        payload_hash: hashJson(e.payload),
        acknowledged: true,
      }));
      return new Response(JSON.stringify({ receipts }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const options = { enabled: true, branchId: branch, origin: 'https://cloud.invalid', identity };
    const schedule = createPosSalesSchedule();
    let now = 0;
    const io = { fetch, now: () => now };
    const rows = await outbox(pool);
    assert.equal(rows.length, 3);
    for (const row of rows) {
      const event = parsePosSaleEvent({
        event_id: randomUUID(),
        branch_id: branch,
        sequence: row.sequence,
        kind: row.kind,
        occurred_at: new Date().toISOString(),
        payload: row.payload,
      });
      assert.equal(event.kind, 'attendance');
    }
    assert.deepEqual(await syncPosSalesOnce(pool, options, schedule, io), {
      state: 'delivered',
      count: 1,
      more: true,
    });
    accept = 50;
    now += 1;
    assert.deepEqual(await syncPosSalesOnce(pool, options, schedule, io), {
      state: 'delivered',
      count: 2,
      more: false,
    });
    const sequences = rows.map((r) => r.sequence);
    assert.deepEqual(sent, [
      sequences.map((s) => [s, 'attendance']),
      sequences.slice(1).map((s) => [s, 'attendance']),
    ]);
    assert.equal(
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM pos_sale_outbox WHERE acknowledged_at IS NULL',
        )
      ).rows[0].n,
      0,
    );
  }));

test('HTTP routes: own shift, open, close, manager list and close-other; 409 and 403 bodies', () =>
  desk(async (ctx) => {
    const server = await running(createEdge, ctx.edge.config);
    try {
      const call = (path, credential, body) =>
        request(server.url + '/edge/v1/' + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: staffHeaders(credential),
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      let response = await call('pos/personal-shift', ctx.cook);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), { shift: null });
      response = await call('pos/personal-shift/open', ctx.cook, {});
      assert.equal(response.status, 200);
      const opened = PosPersonalShiftStateSchema.parse(await response.json());
      response = await call('pos/personal-shift', ctx.cook);
      assert.deepEqual(await response.json(), opened);
      response = await call('pos/personal-shifts', ctx.cook);
      assert.equal(response.status, 403);
      assert.equal(ErrorSchema.parse(await response.json()).code, 'FORBIDDEN');
      response = await call('pos/personal-shifts', ctx.manager);
      assert.equal(response.status, 200);
      assert.equal(PosPersonalShiftListSchema.parse(await response.json()).shifts.length, 1);
      response = await call('pos/personal-shift/close-other', ctx.manager, {
        personal_shift_id: opened.shift.personal_shift_id,
      });
      assert.equal(response.status, 200);
      PosPersonalShiftCloseResultSchema.parse(await response.json());
      response = await call('pos/personal-shift/close', ctx.cook, {
        personal_shift_id: opened.shift.personal_shift_id,
      });
      assert.equal(response.status, 409);
      assert.equal(ErrorSchema.parse(await response.json()).code, 'PERSONAL_SHIFT_NOT_OPEN');
      response = await call('pos/personal-shift/open', ctx.cook, { extra: true });
      assert.equal(response.status, 400);
      response = await request(server.url + '/edge/v1/pos/personal-shift');
      assert.equal(response.status, 401);
    } finally {
      await server.app.close();
    }
  }));

test('runtime role: exactly the 036 grants suffice; without them every route is NOT_FOUND', () =>
  desk(async (ctx) => {
    const role = 'ps_runtime_' + randomUUID().replaceAll('-', '').slice(0, 12),
      password = randomBytes(24).toString('hex');
    await ctx.edge.admin.query(
      `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
    );
    let restricted;
    try {
      await applyEdgeRuntimeGrants(ctx.pool, role, { schema: ctx.edge.schema });
      const held = (
        await ctx.pool.query(
          `SELECT format('%s|%s||%s',$1::text,c.relname,x.privilege_type) AS p
             FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x
            WHERE c.relnamespace=$2::regnamespace AND x.grantee=$1::regrole
              AND c.relname IN ('local_personal_shifts','local_attendance_marks')
           UNION ALL
           SELECT format('%s|%s|%s|%s',$1::text,c.relname,a.attname,x.privilege_type)
             FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
             CROSS JOIN LATERAL aclexplode(a.attacl) x
            WHERE c.relnamespace=$2::regnamespace AND x.grantee=$1::regrole AND a.attnum>0
              AND c.relname IN ('local_personal_shifts','local_attendance_marks')
           ORDER BY 1`,
          [role, ctx.edge.schema],
        )
      ).rows.map((r) => r.p);
      assert.deepEqual(held, personalShiftsEntries(role));
      const url = new URL(ctx.edge.config.databaseUrl);
      url.username = role;
      url.password = password;
      restricted = createPool(url.toString(), 2);
      const auth = staffAuth(ctx.cook);
      const opened = await openPersonalShift(restricted, ctx.branch, auth, randomUUID());
      await closePersonalShift(restricted, ctx.branch, auth, randomUUID(), {
        personal_shift_id: opened.shift.personal_shift_id,
      });
      await listOpenPersonalShifts(restricted, ctx.branch, staffAuth(ctx.manager));
      assert.equal((await outbox(ctx.pool)).length, 2);
      // A runtime without the 036 rights (an older grant set) sees no personal shifts at all.
      await ctx.pool.query(
        `REVOKE ALL ON local_personal_shifts, local_attendance_marks FROM ${role};
         REVOKE UPDATE(state, closed_at, closed_terminal_id, closed_by_staff_id)
           ON local_personal_shifts FROM ${role}`,
      );
      await assert.rejects(currentPersonalShift(restricted, ctx.branch, auth), code('NOT_FOUND'));
      await assert.rejects(
        openPersonalShift(restricted, ctx.branch, auth, randomUUID()),
        code('NOT_FOUND'),
      );
      assert.equal(PERSONAL_SHIFTS_MIGRATION, '036_edge_personal_shifts.sql');
    } finally {
      await restricted?.end();
      await ctx.edge.admin.query(`DROP OWNED BY ${role}`).catch(() => {});
      await ctx.edge.admin.query(`DROP ROLE IF EXISTS ${role}`);
    }
  }));
