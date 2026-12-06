// Cross-lane check of «Журнал событий» (docs/operations/backoffice-admin.md «Срез 2»): the real API
// on cloud 101 and the real edge on 037, over HTTP. Two cards with PINs set in the cabinet reach
// the edge through the staff roster; the shift manager signs in by PIN, opens the cash shift, puts
// cash in and takes cash out; the cashier signs in, sells and voids the sale with the manager's
// PIN. The posSales worker delivers the sale, the void and the journal rows, and the cabinet
// journal (GET .../admin/journal) shows them once, named by the cards. Synthetic names and PINs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { URLSearchParams } from 'node:url';
import { createApi } from '@pickchick/api';
import { transaction } from '@pickchick/database';
import { applyMenu, provisionDevice, publishMenu, syncStaffRosterOnce } from '@pickchick/menu-sync';
import {
  createPosSale,
  createQuote,
  loginStaffPin,
  moveCash,
  openCashShift,
  requestManagerApproval,
  setOrdering,
  voidPosSale,
} from '@pickchick/local-orders';
import { localUnpaidExecution, provisionFulfillment } from '@pickchick/edge-fulfillment';
import {
  createPosSalesSchedule,
  provisionCloudPosSync,
  provisionEdgePosSync,
  syncPosSalesOnce,
} from '@pickchick/pos-order-sync';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { edgeStaffId, grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import { withSyncDatabases, running, request } from '../helpers/sync.mjs';
import { staffAuth } from '../helpers/orders.mjs';

const FLAGS = ['BACKOFFICE_STAFF_ROSTER_ENABLED', 'BACKOFFICE_EVENT_JOURNAL_ENABLED'];
const almatyDay = () => new Date(Date.now() + 5 * 3_600_000).toISOString().slice(0, 10);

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

test('cross-lane: PIN sign-in, cash in and out and a void on the cash desk reach the cabinet journal once', () =>
  withSyncDatabases(async (c) => {
    const previous = FLAGS.map((f) => process.env[f]);
    for (const f of FLAGS) process.env[f] = 'true';
    const server = await running(createApi, {
      ...c.cloud.config,
      backofficeEnabled: true,
      backofficeStaffPositionsEnabled: true,
      posOrderSyncEnabled: true,
      posSalesSyncEnabled: true,
    });
    try {
      const url = server.url;
      const owner = await provisionCatalogManager(c.cloud.pool, {
        organization_id: c.org,
        name: 'Синтетический владелец',
        branch_ids: [c.branch],
      });
      await grantBackoffice(c.cloud.pool, owner.actor_id, c.branch, 'manager');
      const identity = await provisionDevice(c.cloud.pool, c.device);
      const headers = {
        Authorization: `Bearer ${owner.token}`,
        'Content-Type': 'application/json',
      };
      const command = async (cmd) => {
        const r = await request(`${url}/v1/admin/backoffice/branches/${c.branch}/commands`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            request_id: randomUUID(),
            reason: 'Синтетическая проверка журнала событий',
            command: cmd,
          }),
        });
        const body = await r.json();
        assert.equal(r.status, 200, JSON.stringify(body));
        return body;
      };
      const card = async (name, access, pin) => {
        const id = randomUUID();
        await command({
          type: 'save',
          kind: 'employee',
          id,
          expected_revision: 0,
          payload: {
            name,
            role: access === 'shift_manager' ? 'manager' : 'cashier',
            active: true,
            note: '',
            position_code: access,
            pos_access: access,
          },
        });
        await command({ type: 'staff_pin_set', employee_id: id, pin });
        return id;
      };
      const M = await card('Синтетическая Дана', 'shift_manager', '5173');
      const A = await card('Синтетический Ерлан', 'cashier', '4826');
      assert.equal(
        (await syncStaffRosterOnce(c.edge.pool, c.branch, url, identity)).state,
        'applied',
      );

      // The point: menu, kitchen, one desk, pos_sale mode with cash.
      const edge = c.edge.pool;
      const base = c.menu();
      const burger = base.items[0];
      const release = { ...base, items: [burger] };
      await applyMenu(edge, c.branch, await publishMenu(c.cloud.pool, release));
      const terminal = randomUUID();
      await edge.query('INSERT INTO local_terminals(id,branch_id) VALUES($1,$2)', [
        terminal,
        c.branch,
      ]);
      const prep = randomUUID(),
        assembly = randomUUID();
      await provisionFulfillment(edge, {
        organizationId: c.org,
        branchId: c.branch,
        deviceId: c.device,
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
      await setting(
        edge,
        c.branch,
        'pos_service_mode',
        { pos_service_mode: 'payment_required' },
        { pos_service_mode: 'pos_sale' },
        (client) =>
          client.query("UPDATE branch_config SET pos_service_mode='pos_sale' WHERE id=$1", [
            c.branch,
          ]),
      );
      const cash = (
        await edge.query(
          "SELECT enabled,fiscal_policy FROM pos_payment_methods WHERE branch_id=$1 AND code='cash'",
          [c.branch],
        )
      ).rows[0];
      await setting(edge, c.branch, 'cash', cash, { ...cash, enabled: true }, (client) =>
        client.query(
          "UPDATE pos_payment_methods SET enabled=true WHERE branch_id=$1 AND code='cash'",
          [c.branch],
        ),
      );

      // The shift manager: PIN sign-in, the order intake, the cash shift, cash in and out.
      const managerSession = await loginStaffPin(edge, c.branch, {
        pin: '5173',
        terminal_id: terminal,
      });
      assert.equal(managerSession.staff_id, edgeStaffId(M, 'shift_manager'));
      const manager = staffAuth(managerSession);
      await setOrdering(edge, c.branch, manager, randomUUID(), true, { expected_version: 1 });
      const shift = await openCashShift(edge, c.branch, manager, randomUUID(), {
        opening_cash_minor: '500000',
      });
      await moveCash(edge, c.branch, manager, randomUUID(), shift.shift_id, {
        direction: 'in',
        amount_minor: '10000',
        reason: 'Синтетический размен',
      });
      await moveCash(edge, c.branch, manager, randomUUID(), shift.shift_id, {
        direction: 'out',
        amount_minor: '2500',
        reason: 'Синтетическая инкассация',
      });

      // The cashier: PIN sign-in, a cash sale, its void approved by the manager's PIN.
      const cashierSession = await loginStaffPin(edge, c.branch, {
        pin: '4826',
        terminal_id: terminal,
      });
      assert.equal(cashierSession.staff_id, edgeStaffId(A, 'cashier'));
      const cashier = staffAuth(cashierSession);
      const port = localUnpaidExecution({ enabled: true, deviceId: c.device });
      const quote = await createQuote(edge, c.branch, cashier, {
        release_id: release.release_id,
        service_mode: 'takeaway',
        items: [{ variant_id: burger.variant_id, quantity: 1 }],
      });
      const sale = await createPosSale(
        edge,
        c.branch,
        cashier,
        randomUUID(),
        {
          quote_id: quote.quote_id,
          service_mode_confirmed: true,
          order_repeated: true,
          tenders: [{ method: 'cash', amount_minor: quote.total_minor }],
          cash_tendered_minor: quote.total_minor,
        },
        port,
      );
      const approval = await requestManagerApproval(edge, c.branch, cashier, {
        staff_id: managerSession.staff_id,
        pin: '5173',
        action: 'void',
        subject: { order_id: sale.order.order_id, amount_minor: sale.sale.total_minor },
      });
      await voidPosSale(
        edge,
        c.branch,
        cashier,
        randomUUID(),
        sale.order.order_id,
        {
          expected_version: sale.order.version,
          reason_code: 'cashier_error',
          reason: 'Синтетическая отмена',
          fiscal_sale_issued: false,
          approval: { approval_id: approval.approval_id, token: approval.token },
        },
        port,
      );

      // The posSales worker delivers everything to the real API.
      const scope = await provisionEdgePosSync(edge, {
        organizationId: c.org,
        branchId: c.branch,
        deviceId: c.device,
      });
      await provisionCloudPosSync(c.cloud.pool, scope);
      let sent;
      do {
        sent = await syncPosSalesOnce(
          edge,
          { enabled: true, branchId: c.branch, origin: url, identity },
          createPosSalesSchedule(),
        );
        assert.equal(sent.state, 'delivered', JSON.stringify(sent));
      } while (sent.more);
      assert.equal(
        (
          await edge.query(
            'SELECT count(*)::int AS n FROM pos_sale_outbox WHERE acknowledged_at IS NULL',
          )
        ).rows[0].n,
        0,
      );
      assert.equal(
        (await c.cloud.pool.query('SELECT count(*)::int AS n FROM cloud_pos_audit')).rows[0].n,
        (await edge.query("SELECT count(*)::int AS n FROM pos_sale_outbox WHERE kind='audit'"))
          .rows[0].n,
      );

      // The cabinet journal over HTTP: the day of Almaty, cash desk rows only.
      const journal = async (query) => {
        const qs = new URLSearchParams({ from: almatyDay(), to: almatyDay(), ...query });
        const r = await request(
          `${url}/v1/admin/backoffice/branches/${c.branch}/admin/journal?${qs}`,
          { headers: { Authorization: headers.Authorization } },
        );
        const body = await r.json();
        assert.equal(r.status, 200, JSON.stringify(body));
        return body;
      };
      const day = await journal({ source: 'pos' });
      assert.equal(day.time_zone, 'Asia/Almaty');
      assert.ok(Object.values(day.coverage).every(Boolean), JSON.stringify(day.coverage));
      const rows = [...day.events]
        .reverse()
        .map((e) => [e.text, e.person?.name ?? null, e.amount_minor, e.receipt]);
      const receipt = sale.sale.display_number;
      assert.deepEqual(rows, [
        ['Вход по ПИН', 'Синтетическая Дана', null, null],
        ['Приём заказов открыт', 'Синтетическая Дана', null, null],
        ['Открытие кассовой смены', 'Синтетическая Дана', '500000', null],
        ['Внесение', 'Синтетическая Дана', '10000', null],
        ['Изъятие', 'Синтетическая Дана', '2500', null],
        ['Вход по ПИН', 'Синтетический Ерлан', null, null],
        ['Отмена чека', 'Синтетический Ерлан', sale.sale.total_minor, receipt],
      ]);
      assert.equal(typeof receipt, 'number');
      // Filters by type, person and receipt answer from the same rows.
      const texts = async (query) => (await journal(query)).events.map((e) => e.text);
      assert.deepEqual(await texts({ type: 'cash_movement' }), ['Изъятие', 'Внесение']);
      assert.deepEqual(await texts({ person: `employee:${A}` }), ['Отмена чека', 'Вход по ПИН']);
      assert.deepEqual(await texts({ receipt: String(receipt) }), ['Отмена чека']);
      // No secret of the edge reaches the cabinet.
      const raw = JSON.stringify(day);
      for (const secret of ['5173', '4826', approval.token, cashierSession.token])
        assert.equal(raw.includes(secret), false);
    } finally {
      await server.app.close();
      FLAGS.forEach((f, i) => {
        if (previous[i] === undefined) delete process.env[f];
        else process.env[f] = previous[i];
      });
    }
  }));
