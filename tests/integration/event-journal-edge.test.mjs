// «Журнал событий» on the point (edge 037; docs/operations/backoffice-admin.md «Срез 2»): each new
// local_audit row of a listed action becomes one posSales event of kind 'audit' in the same
// transaction, with the details the edge knew at that moment and the payload hash of hashJson.
// Nothing else travels, and never a token or a PIN. Synthetic data only.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createPool, transaction } from '@pickchick/database';
import { applyMenu, hashJson, hashToken, publishMenu } from '@pickchick/menu-sync';
import {
  closeCashShift,
  createPosSale,
  createQuote,
  loginStaffPin,
  logoutStaff,
  moveCash,
  openCashShift,
  provisionStaff,
  readCashShift,
  readStop,
  refundPosSale,
  requestManagerApproval,
  setOrdering,
  setStaffPin,
  setStop,
  voidPosSale,
} from '@pickchick/local-orders';
import { localUnpaidExecution, provisionFulfillment } from '@pickchick/edge-fulfillment';
import { POS_AUDIT_ACTIONS, PosAuditEventSchema } from '@pickchick/contracts';
import { parsePosSaleEvent } from '@pickchick/pos-order-sync';
import { applyEdgeRuntimeGrants } from '../../infra/windows/edge-runtime-grants.mjs';
import {
  EVENT_JOURNAL_MIGRATION,
  eventJournalRuntimeNeeds,
  missingEventJournalRights,
} from '../../infra/windows/event-journal-grants.mjs';
import { withSyncDatabases } from '../helpers/sync.mjs';
import { staffAuth } from '../helpers/orders.mjs';

const PIN = '2468';
// Quotes, a backslash, a slash, control characters, a line separator, Cyrillic and an emoji: the
// SQL canonical JSON of the trigger must equal JSON.stringify for every one of them.
const TRICKY = 'Размен "мелочь" \\ a/b \t\n\u0001\u001f \u2028 </script> 🍗 ё';
const NAME = 'Синтетический "кассир" \\ 🍗';

async function setting(pool, branch, subject, before, after, update) {
  await transaction(pool, async (client) => {
    await client.query(
      `INSERT INTO pos_sales_setting_changes(change_id,branch_id,subject,before,after,actor,reason)
       VALUES($1,$2,$3,$4,$5,'operator','Синтетическая настройка')`,
      [randomUUID(), branch, subject, before, after],
    );
    await update(client);
  });
}

/** A pos_sale desk: menu, kitchen, a cashier and a shift manager with a PIN, cash enabled. */
async function desk(ctx) {
  const edge = ctx.edge.pool;
  const base = ctx.menu();
  const burger = base.items[0];
  const release = { ...base, items: [burger] };
  await applyMenu(edge, ctx.branch, await publishMenu(ctx.cloud.pool, release));
  const terminal = randomUUID();
  await edge.query('INSERT INTO local_terminals(id,branch_id) VALUES($1,$2)', [
    terminal,
    ctx.branch,
  ]);
  const person = (role, name = 'Синтетический сотрудник') => ({
    staff_id: randomUUID(),
    terminal_id: terminal,
    name,
    role,
  });
  const cashier = await provisionStaff(edge, ctx.branch, person('cashier', 'Синтетический кассир'));
  const managerSetup = person('shift_manager', NAME);
  await setStaffPin(
    edge,
    ctx.branch,
    staffAuth(await provisionStaff(edge, ctx.branch, managerSetup)),
    PIN,
  );
  const manager = await provisionStaff(edge, ctx.branch, managerSetup);
  const prep = randomUUID(),
    assembly = randomUUID();
  await provisionFulfillment(edge, {
    organizationId: ctx.org,
    branchId: ctx.branch,
    deviceId: ctx.device,
    producerId: randomUUID(),
    stations: [
      { id: prep, kind: 'prep', name: 'Synthetic prep' },
      { id: assembly, kind: 'assembly', name: 'Synthetic assembly' },
    ],
    routing: {
      version: 1,
      assemblyStationId: assembly,
      routes: [{ productId: burger.product_id, stationId: prep, kind: 'prep' }],
    },
  });
  await setOrdering(edge, ctx.branch, staffAuth(manager), randomUUID(), true, {
    expected_version: 1,
  });
  await setting(
    edge,
    ctx.branch,
    'pos_service_mode',
    { pos_service_mode: 'payment_required' },
    { pos_service_mode: 'pos_sale' },
    (client) =>
      client.query("UPDATE branch_config SET pos_service_mode='pos_sale' WHERE id=$1", [
        ctx.branch,
      ]),
  );
  const old = (
    await edge.query(
      "SELECT enabled,fiscal_policy FROM pos_payment_methods WHERE branch_id=$1 AND code='cash'",
      [ctx.branch],
    )
  ).rows[0];
  await setting(edge, ctx.branch, 'cash', old, { ...old, enabled: true }, (client) =>
    client.query("UPDATE pos_payment_methods SET enabled=true WHERE branch_id=$1 AND code='cash'", [
      ctx.branch,
    ]),
  );
  return {
    ...ctx,
    pool: edge,
    release,
    burger,
    terminal,
    cashier,
    manager,
    port: localUnpaidExecution({ enabled: true, deviceId: ctx.device }),
  };
}

const sell = async (ctx) => {
  const q = await createQuote(ctx.pool, ctx.branch, staffAuth(ctx.cashier), {
    release_id: ctx.release.release_id,
    service_mode: 'takeaway',
    items: [{ variant_id: ctx.burger.variant_id, quantity: 1 }],
  });
  return createPosSale(
    ctx.pool,
    ctx.branch,
    staffAuth(ctx.cashier),
    randomUUID(),
    {
      quote_id: q.quote_id,
      service_mode_confirmed: true,
      order_repeated: true,
      tenders: [{ method: 'cash', amount_minor: q.total_minor }],
      cash_tendered_minor: q.total_minor,
    },
    ctx.port,
  );
};
const approve = async (ctx, action, subject) => {
  const approval = await requestManagerApproval(ctx.pool, ctx.branch, staffAuth(ctx.cashier), {
    staff_id: ctx.manager.staff_id,
    pin: PIN,
    action,
    subject,
  });
  return { approval_id: approval.approval_id, token: approval.token };
};

/** The audit events as the sender reads them: hash checked, strictly parsed. */
async function auditEvents(pool) {
  const rows = (
    await pool.query("SELECT * FROM pos_sale_outbox WHERE kind='audit' ORDER BY sequence")
  ).rows;
  return rows.map((row) => {
    assert.equal(row.payload_hash, hashJson(row.payload), row.payload.action);
    assert.equal(row.entity_id, row.payload.audit_id);
    const event = parsePosSaleEvent({
      event_id: row.event_id,
      branch_id: row.branch_id,
      sequence: row.sequence,
      kind: row.kind,
      occurred_at: row.occurred_at.toISOString(),
      payload: row.payload,
    });
    assert.deepEqual(event.payload, PosAuditEventSchema.parse(row.payload));
    return row.payload;
  });
}

test('edge 037: the listed audit rows travel with their details, hashed as hashJson; nothing else and no secret', () =>
  withSyncDatabases(async (raw) => {
    const ctx = await desk(raw);
    const { pool } = ctx;
    // A cash shift with cash in (an awkward reason) and out, closed with a shortage.
    const manager = staffAuth(ctx.manager);
    const first = await openCashShift(pool, ctx.branch, manager, randomUUID(), {
      opening_cash_minor: '500000',
    });
    await moveCash(pool, ctx.branch, manager, randomUUID(), first.shift_id, {
      direction: 'in',
      amount_minor: '10000',
      reason: TRICKY,
    });
    await moveCash(pool, ctx.branch, manager, randomUUID(), first.shift_id, {
      direction: 'out',
      amount_minor: '2500',
      reason: 'Синтетическая инкассация',
    });
    const open = await readCashShift(pool, ctx.branch, manager, first.shift_id);
    assert.equal(open.expected_cash_minor, '507500');
    await closeCashShift(pool, ctx.branch, manager, randomUUID(), first.shift_id, {
      expected_version: open.version,
      counted_cash_minor: '507000',
      reason: 'Синтетическая недостача',
    });

    // A second shift: a sale voided, a sale refunded in part.
    const second = await openCashShift(pool, ctx.branch, manager, randomUUID(), {
      opening_cash_minor: '0',
    });
    const a = await sell(ctx);
    await voidPosSale(
      pool,
      ctx.branch,
      staffAuth(ctx.cashier),
      randomUUID(),
      a.order.order_id,
      {
        expected_version: a.order.version,
        reason_code: 'cashier_error',
        reason: 'Синтетическая отмена',
        fiscal_sale_issued: false,
        approval: await approve(ctx, 'void', {
          order_id: a.order.order_id,
          amount_minor: a.sale.total_minor,
        }),
      },
      ctx.port,
    );
    const b = await sell(ctx);
    const refundId = randomUUID();
    await refundPosSale(pool, ctx.branch, staffAuth(ctx.cashier), randomUUID(), b.order.order_id, {
      refund_id: refundId,
      tenders: [{ tender_id: b.sale.tenders[0].tender_id, amount_minor: '20000' }],
      reason_code: 'quality',
      reason: 'Синтетический возврат',
      approval: await approve(ctx, 'refund', {
        order_id: b.order.order_id,
        amount_minor: '20000',
      }),
    });

    // A stop and the order intake closed.
    const stop = await readStop(pool, ctx.branch, manager, ctx.burger.variant_id);
    await setStop(pool, ctx.branch, manager, randomUUID(), {
      variant_id: ctx.burger.variant_id,
      stopped: true,
      expected_version: stop.version,
      reason: 'Синтетически закончилась курица',
    });
    await setOrdering(pool, ctx.branch, manager, randomUUID(), false, { expected_version: 2 });
    // Sign-in by PIN on the cash desk and sign-out (which ends every session of the account).
    const session = await loginStaffPin(pool, ctx.branch, { pin: PIN, terminal_id: ctx.terminal });
    await logoutStaff(pool, ctx.branch, staffAuth(session));

    const events = await auditEvents(pool);
    const listed = (
      await pool.query(
        'SELECT id,action FROM local_audit WHERE action=ANY($1::text[]) ORDER BY occurred_at,id',
        [POS_AUDIT_ACTIONS],
      )
    ).rows;
    // Exactly one event per listed row; the others (session issued, PIN set, approval, sale)
    // stay on the edge.
    assert.deepEqual(events.map((e) => e.audit_id).sort(), listed.map((r) => r.id).sort());
    assert.ok(
      (await pool.query("SELECT 1 FROM local_audit WHERE action='pos_sale.created'")).rowCount,
    );
    assert.deepEqual(
      events.map((e) => e.action),
      [
        'ordering.opened',
        'cash_shift.opened',
        'cash_shift.movement',
        'cash_shift.movement',
        'cash_shift.closed',
        'cash_shift.opened',
        'pos_sale.voided',
        'pos_sale.refunded',
        'availability.changed',
        'ordering.closed',
        'staff.pin_login',
        'staff.session_logout',
      ],
    );
    const by = (action, index = 0) => events.filter((e) => e.action === action)[index];
    const at = (action, index = 0) => {
      const { audit_id, occurred_at, ...rest } = by(action, index);
      assert.match(audit_id, /^[0-9a-f-]{36}$/);
      assert.match(occurred_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
      return rest;
    };
    const who = (person) => ({ branch_id: ctx.branch, staff_id: person.staff_id });
    assert.deepEqual(at('staff.pin_login'), {
      ...who(ctx.manager),
      staff_name: NAME,
      action: 'staff.pin_login',
      resource_id: session.session_id,
      terminal_id: ctx.terminal,
    });
    assert.equal(by('staff.session_logout').resource_id, session.session_id);
    assert.deepEqual(by('cash_shift.opened').details, {
      cash_shift_id: first.shift_id,
      opening_cash_minor: '500000',
    });
    // The awkward reason and name arrive byte for byte.
    const cashIn = at('cash_shift.movement');
    assert.equal(cashIn.staff_name, NAME);
    assert.deepEqual(cashIn.details, {
      cash_shift_id: first.shift_id,
      direction: 'in',
      amount_minor: '10000',
      reason: TRICKY.trim(),
    });
    assert.equal(cashIn.terminal_id, ctx.terminal);
    assert.deepEqual(by('cash_shift.movement', 1).details, {
      cash_shift_id: first.shift_id,
      direction: 'out',
      amount_minor: '2500',
      reason: 'Синтетическая инкассация',
    });
    assert.deepEqual(by('cash_shift.closed').details, {
      cash_shift_id: first.shift_id,
      counted_cash_minor: '507000',
      discrepancy_minor: '-500',
      reason: 'Синтетическая недостача',
    });
    assert.equal(by('cash_shift.opened', 1).details.cash_shift_id, second.shift_id);
    const voidRow = (
      await pool.query("SELECT id FROM pos_refunds WHERE order_id=$1 AND kind='void'", [
        a.order.order_id,
      ])
    ).rows[0];
    assert.deepEqual(at('pos_sale.voided'), {
      ...who(ctx.cashier),
      staff_name: 'Синтетический кассир',
      action: 'pos_sale.voided',
      resource_id: a.order.order_id,
      terminal_id: ctx.terminal,
      details: {
        order_id: a.order.order_id,
        refund_id: voidRow.id,
        amount_minor: a.sale.total_minor,
        reason_code: 'cashier_error',
        reason: 'Синтетическая отмена',
        approved_by_staff_id: ctx.manager.staff_id,
      },
    });
    assert.deepEqual(by('pos_sale.refunded').details, {
      order_id: b.order.order_id,
      refund_id: refundId,
      amount_minor: '20000',
      reason_code: 'quality',
      reason: 'Синтетический возврат',
      approved_by_staff_id: ctx.manager.staff_id,
    });
    assert.deepEqual(by('availability.changed').details, {
      variant_id: ctx.burger.variant_id,
      state: 'stopped',
      reason: 'Синтетически закончилась курица',
    });
    assert.equal(by('ordering.closed').details, undefined);

    // Never a secret: no PIN, no session token, no hash of one.
    const text = JSON.stringify(events);
    for (const secret of [session.token, hashToken(session.token), ctx.cashier.token, PIN])
      assert.ok(!text.includes(secret));
    for (const key of ['token', 'pin', 'password', 'token_hash'])
      assert.ok(!text.includes(`"${key}"`), key);

    // A row whose resource the edge does not know still travels, with what it knows.
    const unknown = randomUUID();
    await pool.query(
      `INSERT INTO local_audit(id,branch_id,staff_id,action,resource_id)
       VALUES($1,$2,$3,'order.cancelled',$4),($5,$2,$3,'staff.revoked',$3)`,
      [randomUUID(), ctx.branch, ctx.cashier.staff_id, unknown, randomUUID()],
    );
    const after = await auditEvents(pool);
    assert.equal(after.length, events.length + 1);
    assert.deepEqual(after.at(-1).details, { order_id: unknown });
    assert.equal(after.at(-1).terminal_id, undefined);
  }));

test('edge 037: the runtime role writes the audit events with the rights it already holds', () =>
  withSyncDatabases(async (raw) => {
    const ctx = await desk(raw);
    const role = 'ej_runtime_' + randomUUID().replaceAll('-', '').slice(0, 12),
      password = randomBytes(24).toString('hex');
    await ctx.edge.admin.query(
      `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
    );
    let restricted;
    try {
      await applyEdgeRuntimeGrants(ctx.pool, role, { schema: ctx.edge.schema });
      assert.deepEqual(await missingEventJournalRights(ctx.pool, role, ctx.edge.schema), []);
      assert.equal(eventJournalRuntimeNeeds(role).length, 8);
      const url = new URL(ctx.edge.config.databaseUrl);
      url.username = role;
      url.password = password;
      restricted = createPool(url.toString(), 2);
      const manager = staffAuth(ctx.manager);
      const shift = await openCashShift(restricted, ctx.branch, manager, randomUUID(), {
        opening_cash_minor: '1000',
      });
      await moveCash(restricted, ctx.branch, manager, randomUUID(), shift.shift_id, {
        direction: 'out',
        amount_minor: '500',
        reason: 'Синтетическое изъятие',
      });
      const session = await loginStaffPin(restricted, ctx.branch, {
        pin: PIN,
        terminal_id: ctx.terminal,
      });
      await logoutStaff(restricted, ctx.branch, staffAuth(session));
      assert.deepEqual(
        (await auditEvents(ctx.pool)).map((e) => e.action),
        [
          'ordering.opened',
          'cash_shift.opened',
          'cash_shift.movement',
          'staff.pin_login',
          'staff.session_logout',
        ],
      );
      // A runtime without the outbox INSERT cannot write a listed action at all: the action and
      // its event are one transaction.
      await ctx.pool.query(`REVOKE INSERT ON pos_sale_outbox FROM ${role}`);
      assert.deepEqual(await missingEventJournalRights(ctx.pool, role, ctx.edge.schema), [
        `${role}|pos_sale_outbox||INSERT`,
      ]);
      await assert.rejects(
        moveCash(restricted, ctx.branch, manager, randomUUID(), shift.shift_id, {
          direction: 'in',
          amount_minor: '100',
          reason: 'Синтетический размен',
        }),
      );
      assert.equal(
        (await ctx.pool.query('SELECT count(*)::int AS n FROM local_cash_movements')).rows[0].n,
        1,
      );
      assert.equal(EVENT_JOURNAL_MIGRATION, '037_edge_event_journal.sql');
    } finally {
      await restricted?.end();
      await ctx.edge.admin.query(`DROP OWNED BY ${role}`).catch(() => {});
      await ctx.edge.admin.query(`DROP ROLE IF EXISTS ${role}`);
    }
  }));
