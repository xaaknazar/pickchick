// Cross-lane check of «Сотрудники и ПИН из кабинета» (docs/operations/backoffice-staff.md, slice 1):
// the real API on cloud 097 and the real edge worker on edge 035, over HTTP. A PIN set in the
// cabinet logs in on the edge, a cleared PIN stops working, a card without POS access loses its
// edge account, and the cabinet sees the version the edge applied. Synthetic names and PINs only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createApi } from '@pickchick/api';
import { provisionDevice, syncStaffRosterOnce } from '@pickchick/menu-sync';
import { loginStaffPin } from '@pickchick/local-orders';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { edgeStaffId, grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import { withSyncDatabases, running, request } from '../helpers/sync.mjs';

const FLAG = 'BACKOFFICE_STAFF_ROSTER_ENABLED';

test('cross-lane: cabinet PIN reaches the edge worker, logs in, is cleared and revoked', () =>
  withSyncDatabases(async (c) => {
    const previous = process.env[FLAG];
    process.env[FLAG] = 'true';
    const server = await running(createApi, {
      ...c.cloud.config,
      backofficeEnabled: true,
      backofficeStaffPositionsEnabled: true,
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
      const admin = {
        Authorization: `Bearer ${manager.token}`,
        'Content-Type': 'application/json',
      };
      const command = async (cmd) => {
        const r = await request(`${url}/v1/admin/backoffice/branches/${c.branch}/commands`, {
          method: 'POST',
          headers: admin,
          body: JSON.stringify({
            request_id: randomUUID(),
            reason: 'Синтетическая проверка состава кассы',
            command: cmd,
          }),
        });
        const body = await r.json();
        assert.equal(r.status, 200, JSON.stringify(body));
        return body;
      };
      const status = async () => {
        const r = await request(
          `${url}/v1/admin/backoffice/branches/${c.branch}/ops/staff-roster?delivery=status`,
          { headers: admin },
        );
        assert.equal(r.status, 200);
        return r.json();
      };
      const sync = () => syncStaffRosterOnce(c.edge.pool, c.branch, url, identity);
      const terminal = randomUUID();
      await c.edge.pool.query('INSERT INTO local_terminals(id,branch_id) VALUES($1,$2)', [
        terminal,
        c.branch,
      ]);
      const login = (pin) => loginStaffPin(c.edge.pool, c.branch, { pin, terminal_id: terminal });

      const A = randomUUID();
      const card = (posAccess, revision) => ({
        type: 'save',
        kind: 'employee',
        id: A,
        expected_revision: revision,
        payload: {
          name: 'Синтетическая Алия',
          role: 'cashier',
          active: true,
          note: '',
          position_code: posAccess === 'none' ? 'fryer' : 'cashier',
          pos_access: posAccess,
        },
      });
      const saved = await command(card('cashier', 0));
      await command({ type: 'staff_pin_set', employee_id: A, pin: '5937' });

      // The edge worker pulls, applies through staff_roster_apply and reports the receipt.
      const first = await sync();
      assert.equal(first.state, 'applied', JSON.stringify(first));
      const session = await login('5937');
      assert.equal(session.staff_id, edgeStaffId(A, 'cashier'));
      assert.equal(session.role, 'cashier');
      await assert.rejects(login('5938'), { code: 'UNAUTHORIZED' });
      // The next cycle reports the receipt (or has nothing new); the cabinet sees it applied.
      await sync();
      let view = await status();
      assert.equal(view.delivery.state, 'applied', JSON.stringify(view.delivery));

      // Cleared in the cabinet: the next version removes the roster PIN on the edge.
      await command({ type: 'staff_pin_clear', employee_id: A });
      assert.equal((await sync()).state, 'applied');
      await assert.rejects(login('5937'), { code: 'UNAUTHORIZED' });

      // No POS access any more: the edge account is revoked.
      await command(card('none', saved.revision ?? saved.result?.revision ?? 1));
      assert.equal((await sync()).state, 'applied');
      const row = (
        await c.edge.pool.query('SELECT active FROM local_staff WHERE id = $1', [
          edgeStaffId(A, 'cashier'),
        ])
      ).rows[0];
      assert.equal(row?.active ?? false, false);
      await sync();
      view = await status();
      assert.equal(view.delivery.state, 'applied');
    } finally {
      await server.app.close();
      if (previous === undefined) delete process.env[FLAG];
      else process.env[FLAG] = previous;
    }
  }));
