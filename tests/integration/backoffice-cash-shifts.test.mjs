// «Кассовые смены и их приём» over HTTP (cloud 095; docs/operations/backoffice-cash-shifts.md): the
// real API controllers, GET .../ops/cash-shifts and the command cash_shift_accept behind
// BACKOFFICE_POS_DAY_ENABLED (the 404 of an unknown view and an unknown command otherwise).
// Synthetic day of packages/backoffice-core/tests/pos-day-fixture.mjs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { URLSearchParams } from 'node:url';
import test from 'node:test';
import { createApi } from '@pickchick/api';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import {
  DAY,
  SHIFT,
  TERMINAL,
  seedDay,
} from '../../packages/backoffice-core/tests/pos-day-fixture.mjs';
import { withSyncDatabases, running, request } from '../helpers/sync.mjs';

async function api(c, posDay, run) {
  const server = await running(createApi, {
    ...c.cloud.config,
    backofficeEnabled: true,
    ...(posDay ? { backofficePosDayEnabled: true } : {}),
  });
  try {
    return await run(server.url);
  } finally {
    await server.app.close();
  }
}

test('cash shifts over HTTP: the list, the acceptance with its refusals, 404 with the flag off', () =>
  withSyncDatabases(async (c) => {
    await seedDay(c);
    const manager = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Синтетический управляющий сменами',
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, manager.actor_id, c.branch, 'manager');
    const analyst = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Синтетический аналитик смен',
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, analyst.actor_id, c.branch, 'analyst');
    const headers = (token) => ({
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    });
    const list = (url, query, token = manager.token) =>
      request(
        `${url}/v1/admin/backoffice/branches/${c.branch}/ops/cash-shifts?${new URLSearchParams(query)}`,
        { headers: headers(token) },
      );
    const accept = (url, shift_id, comment, token = manager.token) =>
      request(`${url}/v1/admin/backoffice/branches/${c.branch}/commands`, {
        method: 'POST',
        headers: headers(token),
        body: JSON.stringify({
          request_id: randomUUID(),
          reason: 'Синтетический приём смены',
          command: {
            type: 'cash_shift_accept',
            shift_id,
            ...(comment !== undefined ? { comment } : {}),
          },
        }),
      });

    await api(c, false, async (url) => {
      const off = await list(url, { from: DAY, to: DAY });
      assert.equal(off.status, 404);
      assert.equal((await off.json()).code, 'NOT_FOUND');
      const unknown = await accept(url, SHIFT.earlier);
      assert.equal(unknown.status, 400);
      assert.equal((await unknown.json()).error, undefined);
    });

    await api(c, true, async (url) => {
      const state = await (
        await request(`${url}/v1/admin/backoffice/branches/${c.branch}?period=day`, {
          headers: headers(manager.token),
        })
      ).json();
      assert.equal(state.capabilities.pos_day, true);
      assert.equal(state.capabilities.cash_shifts, true);

      const read = await list(url, { from: '2026-11-18', to: DAY, terminal_id: TERMINAL.one });
      assert.equal(read.status, 200);
      assert.match(read.headers.get('content-type'), /^application\/json/);
      const view = await read.json();
      assert.equal(view.accept_available, true);
      assert.deepEqual(
        view.desks.map((d) => [d.label, d.shifts.map((s) => [s.number, s.status])]),
        [
          [
            'Касса 1',
            [
              [1, 'closed'],
              [2, 'closed'],
            ],
          ],
        ],
      );
      assert.equal(
        (await (await list(url, { from: DAY, to: DAY }, analyst.token)).json()).accept_available,
        false,
      );
      const bad = await list(url, { from: '2026-10-01', to: DAY });
      assert.equal(bad.status, 400);
      await bad.body?.cancel();

      const forbidden = await accept(url, SHIFT.earlier, undefined, analyst.token);
      assert.equal(forbidden.status, 403);
      await forbidden.body?.cancel();
      const missing = await accept(url, SHIFT.one);
      assert.equal(missing.status, 400);
      assert.deepEqual((await missing.json()).error, { code: 'CASH_SHIFT_COMMENT_REQUIRED' });
      const open = await accept(url, SHIFT.two);
      assert.equal(open.status, 409);
      assert.deepEqual((await open.json()).error, { code: 'CASH_SHIFT_NOT_CLOSED' });
      const nothing = await accept(url, randomUUID());
      assert.equal(nothing.status, 404);
      await nothing.body?.cancel();

      const ok = await accept(url, SHIFT.one, 'Недостача 50 ₸ объяснена кассиром');
      assert.equal(ok.status, 200);
      const done = await ok.json();
      assert.equal(done.status, 'accepted');
      assert.equal(done.acceptance.actor.name, 'Синтетический управляющий сменами');
      const twice = await accept(url, SHIFT.one, 'Повторный приём');
      assert.equal(twice.status, 409);
      assert.deepEqual((await twice.json()).error, { code: 'CASH_SHIFT_ACCEPTED' });

      const only = await (await list(url, { from: DAY, to: DAY, accepted: 'only' })).json();
      assert.deepEqual(
        only.desks.map((d) => d.shifts.map((s) => [s.shift_id, s.acceptance.comment])),
        [[[SHIFT.one, 'Недостача 50 ₸ объяснена кассиром']]],
      );
    });
  }));
