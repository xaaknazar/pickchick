// Cross-lane check of «Явки с кассы» (docs/operations/backoffice-staff.md, slice 2) on top of
// slice 1: the real API on cloud 098 and the real edge on 036, over HTTP. A card with a PIN set in
// the cabinet reaches the edge through the staff roster, the person signs in on the cash desk,
// starts and ends a personal shift, the posSales worker delivers both marks, and the cabinet time
// sheet shows them as marks «с кассы» of that very card. Synthetic names and PINs only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createApi } from '@pickchick/api';
import { provisionDevice, syncStaffRosterOnce } from '@pickchick/menu-sync';
import { closePersonalShift, loginStaffPin, openPersonalShift } from '@pickchick/local-orders';
import {
  createPosSalesSchedule,
  provisionCloudPosSync,
  provisionEdgePosSync,
  syncPosSalesOnce,
} from '@pickchick/pos-order-sync';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { edgeStaffId, grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import { Workforce } from '../../packages/backoffice-core/dist/workforce-store.js';
import { withSyncDatabases, running, request } from '../helpers/sync.mjs';
import { staffAuth } from '../helpers/orders.mjs';

const FLAG = 'BACKOFFICE_STAFF_ROSTER_ENABLED';

/** First day of the current month in Almaty (UTC+5), the time sheet month of a mark made now. */
const almatyMonth = () => `${new Date(Date.now() + 5 * 3_600_000).toISOString().slice(0, 7)}-01`;

test('cross-lane: a cabinet card signs in on the cash desk, its personal shift reaches the time sheet', () =>
  withSyncDatabases(async (c) => {
    const previous = process.env[FLAG];
    process.env[FLAG] = 'true';
    const server = await running(createApi, {
      ...c.cloud.config,
      backofficeEnabled: true,
      backofficeStaffPositionsEnabled: true,
      posOrderSyncEnabled: true,
      posSalesSyncEnabled: true,
    });
    try {
      const url = server.url;
      const manager = await provisionCatalogManager(c.cloud.pool, {
        organization_id: c.org,
        name: 'Синтетический управляющий персоналом',
        branch_ids: [c.branch],
      });
      await grantBackoffice(c.cloud.pool, manager.actor_id, c.branch, 'manager');
      const identity = await provisionDevice(c.cloud.pool, c.device);
      const command = async (cmd) => {
        const r = await request(`${url}/v1/admin/backoffice/branches/${c.branch}/commands`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${manager.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            request_id: randomUUID(),
            reason: 'Синтетическая проверка явок с кассы',
            command: cmd,
          }),
        });
        const body = await r.json();
        assert.equal(r.status, 200, JSON.stringify(body));
        return body;
      };
      const terminal = randomUUID();
      await c.edge.pool.query('INSERT INTO local_terminals(id,branch_id) VALUES($1,$2)', [
        terminal,
        c.branch,
      ]);

      // Slice 1: the card and its PIN reach the edge through the staff roster.
      const A = randomUUID();
      await command({
        type: 'save',
        kind: 'employee',
        id: A,
        expected_revision: 0,
        payload: {
          name: 'Синтетическая Алия',
          role: 'cashier',
          active: true,
          note: '',
          position_code: 'cashier',
          pos_access: 'cashier',
        },
      });
      await command({ type: 'staff_pin_set', employee_id: A, pin: '4826' });
      assert.equal(
        (await syncStaffRosterOnce(c.edge.pool, c.branch, url, identity)).state,
        'applied',
      );
      const session = await loginStaffPin(c.edge.pool, c.branch, {
        pin: '4826',
        terminal_id: terminal,
      });
      const staff = edgeStaffId(A, 'cashier');
      assert.equal(session.staff_id, staff);

      // Slice 2: «Начать смену» and «Закончить смену» on the cash desk.
      const auth = staffAuth(session);
      const opened = await openPersonalShift(c.edge.pool, c.branch, auth, randomUUID());
      const shiftId = opened.shift.personal_shift_id;
      await closePersonalShift(c.edge.pool, c.branch, auth, randomUUID(), {
        personal_shift_id: shiftId,
      });

      // The posSales worker of the edge delivers both marks to the real API.
      const scope = await provisionEdgePosSync(c.edge.pool, {
        organizationId: c.org,
        branchId: c.branch,
        deviceId: c.device,
      });
      await provisionCloudPosSync(c.cloud.pool, scope);
      const sent = await syncPosSalesOnce(
        c.edge.pool,
        { enabled: true, branchId: c.branch, origin: url, identity },
        createPosSalesSchedule(),
      );
      // Both marks and the PIN sign-in (a journal event of edge 037 / cloud 101).
      assert.deepEqual(sent, { state: 'delivered', count: 3, more: false });
      const pending = await c.edge.pool.query(
        'SELECT count(*)::int AS n FROM pos_sale_outbox WHERE acknowledged_at IS NULL',
      );
      assert.equal(pending.rows[0].n, 0);

      // The cloud: one ledger row per mark, each linked to a workforce event of source pos.
      const ledger = (
        await c.cloud.pool.query(
          `SELECT a.employee_id::text,a.direction,a.personal_shift_id::text,e.source,
             e.employee_id::text AS event_employee,e.actor_id
           FROM cloud_pos_attendance a JOIN bo_workforce_events e ON e.id=a.workforce_event_id
           ORDER BY a.occurred_at,a.direction`,
        )
      ).rows;
      assert.deepEqual(ledger, [
        {
          employee_id: A,
          direction: 'in',
          personal_shift_id: shiftId,
          source: 'pos',
          event_employee: A,
          actor_id: null,
        },
        {
          employee_id: A,
          direction: 'out',
          personal_shift_id: shiftId,
          source: 'pos',
          event_employee: A,
          actor_id: null,
        },
      ]);

      // The cabinet time sheet shows both marks of the card, none of them unknown.
      const sheet = await new Workforce(c.cloud.pool, true).read(
        manager.token,
        c.branch,
        almatyMonth(),
      );
      assert.equal(sheet.pos_attendance, true);
      assert.deepEqual(sheet.pos_unknown_marks, []);
      const mine = sheet.events.filter((e) => e.employee_id === A);
      assert.deepEqual(
        mine.map((e) => [e.source, e.direction, e.payload.personal_shift_id]),
        [
          ['pos', 'in', shiftId],
          ['pos', 'out', shiftId],
        ],
      );
    } finally {
      await server.app.close();
      if (previous === undefined) delete process.env[FLAG];
      else process.env[FLAG] = previous;
    }
  }));
