// «Сотрудники и ПИН из кабинета» over HTTP (cloud 097, stage 5 «Персонал», slice 1;
// docs/operations/backoffice-staff.md): the cabinet sets a POS PIN, the roster version reaches the
// private edge transport behind BACKOFFICE_ENABLED, BACKOFFICE_STAFF_POSITIONS_ENABLED and
// BACKOFFICE_STAFF_ROSTER_ENABLED (404 otherwise), and the PIN material of the roster logs in on a
// real edge database through the edge's own loginStaffPin. Synthetic names and PINs only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createApi } from '@pickchick/api';
import { StaffRosterPullResponseSchema } from '@pickchick/contracts';
import { hashJson, provisionDevice } from '@pickchick/menu-sync';
import { loginStaffPin, provisionStaff } from '@pickchick/local-orders';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { edgeStaffId, grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import { withSyncDatabases, running, headersFor, request } from '../helpers/sync.mjs';

const FLAG = 'BACKOFFICE_STAFF_ROSTER_ENABLED';
const root = fileURLToPath(new URL('../../', import.meta.url));

async function withFlag(value, run) {
  const previous = process.env[FLAG];
  if (value === undefined) delete process.env[FLAG];
  else process.env[FLAG] = value;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env[FLAG];
    else process.env[FLAG] = previous;
  }
}
async function olderSchema(before, run) {
  const dir = await mkdtemp(join(tmpdir(), `pickchick-cloud-before-${before}-`));
  try {
    const source = join(root, 'db', 'cloud', 'migrations');
    for (const name of await readdir(source))
      if (/^\d{3}_[a-z0-9_]+\.sql$/.test(name) && name < before)
        await copyFile(join(source, name), join(dir, name));
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function api(c, run, positions = true) {
  const server = await running(createApi, {
    ...c.cloud.config,
    backofficeEnabled: true,
    ...(positions ? { backofficeStaffPositionsEnabled: true } : {}),
  });
  try {
    return await run(server.url);
  } finally {
    await server.app.close();
  }
}

test('staff roster: PIN from the cabinet, edge pull and receipt over HTTP, the PIN logs in on the edge', () =>
  withSyncDatabases(async (c) => {
    const manager = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Синтетический управляющий персоналом',
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, manager.actor_id, c.branch, 'manager');
    const identity = await provisionDevice(c.cloud.pool, c.device);
    const edge = headersFor(identity);
    const admin = { Authorization: `Bearer ${manager.token}`, 'Content-Type': 'application/json' };
    const A = randomUUID();
    const command = (url, cmd) =>
      request(`${url}/v1/admin/backoffice/branches/${c.branch}/commands`, {
        method: 'POST',
        headers: admin,
        body: JSON.stringify({
          request_id: randomUUID(),
          reason: 'Синтетический ПИН для кассы',
          command: cmd,
        }),
      });
    const status = (url) =>
      request(`${url}/v1/admin/backoffice/branches/${c.branch}/ops/staff-roster?delivery=status`, {
        headers: admin,
      });

    // Flag off: the edge routes and the status are 404, the PIN command is unknown.
    await withFlag(undefined, () =>
      api(c, async (url) => {
        const saved = await command(url, {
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
        assert.equal(saved.status, 200);
        await saved.body?.cancel();
        for (const path of ['pull', 'receipt']) {
          const r = await request(`${url}/internal/v1/edge/staff-roster/${path}`, {
            method: 'POST',
            headers: edge,
            body: JSON.stringify({ active: null, accepts: [1] }),
          });
          assert.equal(r.status, 404, path);
          await r.body?.cancel();
        }
        const read = await status(url);
        assert.equal(read.status, 404);
        await read.body?.cancel();
        const unknown = await command(url, { type: 'staff_pin_set', employee_id: A, pin: '4821' });
        assert.equal(unknown.status, 400);
        await unknown.body?.cancel();
        const branch = await request(`${url}/v1/admin/backoffice/branches/${c.branch}?period=day`, {
          headers: admin,
        });
        assert.equal((await branch.json()).capabilities.staff_roster, undefined);
      }),
    );
    // The flag without the positions: the API is not ready and the edge routes never answer.
    await withFlag('true', () =>
      api(
        c,
        async (url) => {
          const ready = await request(`${url}/health/ready`);
          assert.equal(ready.status, 503);
          await ready.body?.cancel();
          const r = await request(`${url}/internal/v1/edge/staff-roster/pull`, {
            method: 'POST',
            headers: edge,
            body: JSON.stringify({ active: null, accepts: [1] }),
          });
          assert.ok([404, 503].includes(r.status), String(r.status));
          await r.body?.cancel();
        },
        false,
      ),
    );

    await withFlag('true', () =>
      api(c, async (url) => {
        const post = (path, body, headers = edge) =>
          request(`${url}/internal/v1/edge/staff-roster/${path}`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
          });
        // No version yet (the card was saved with the flag off): nothing to pull.
        let pulled = await post('pull', { active: null, accepts: [1] });
        assert.equal(pulled.status, 200);
        assert.deepEqual(await pulled.json(), { delivery: null });

        const bad = await command(url, { type: 'staff_pin_set', employee_id: A, pin: '48210' });
        assert.equal(bad.status, 400);
        const badBody = await bad.text();
        assert.doesNotMatch(badBody, /48210/);
        const set = await command(url, { type: 'staff_pin_set', employee_id: A, pin: '4821' });
        assert.equal(set.status, 200);
        const setBody = await set.text();
        assert.doesNotMatch(setBody, /4821/);
        assert.equal(JSON.parse(setBody).roster.version, 1);
        const other = randomUUID();
        const saved = await command(url, {
          type: 'save',
          kind: 'employee',
          id: other,
          expected_revision: 0,
          payload: {
            name: 'Синтетический Бек',
            role: 'cashier',
            active: true,
            note: '',
            position_code: 'shift_manager',
            pos_access: 'shift_manager',
          },
        });
        assert.equal(saved.status, 200);
        await saved.body?.cancel();
        const taken = await command(url, {
          type: 'staff_pin_set',
          employee_id: other,
          pin: '4821',
        });
        assert.equal(taken.status, 409);
        const takenBody = await taken.json();
        assert.deepEqual(takenBody.error, { code: 'STAFF_PIN_TAKEN' });
        assert.doesNotMatch(JSON.stringify(takenBody), /4821/);

        let read = await status(url);
        assert.equal(read.status, 200);
        let view = await read.json();
        assert.equal(view.version, 2);
        assert.equal(view.delivery.state, 'published');
        assert.equal(view.can_edit, true);
        assert.deepEqual(
          view.pins.map((p) => [p.employee_id, p.pin_set]),
          [[A, true]],
        );

        const unauthorized = await post(
          'pull',
          { active: null, accepts: [1] },
          { ...edge, Authorization: `Bearer ${'0'.repeat(64)}` },
        );
        assert.equal(unauthorized.status, 401);
        await unauthorized.body?.cancel();
        const invalid = await post('pull', { active: null });
        assert.equal(invalid.status, 400);
        await invalid.body?.cancel();
        pulled = await post('pull', { active: null, accepts: [1] });
        assert.equal(pulled.status, 200);
        const { delivery } = StaffRosterPullResponseSchema.parse(await pulled.json());
        assert.equal(delivery.roster.version, 2);
        assert.equal(delivery.checksum, hashJson(delivery.roster));
        assert.doesNotMatch(JSON.stringify(delivery), /"4821"/);

        // The golden check: the roster PIN material logs in through the edge's own code path.
        const entry = delivery.roster.staff.find((s) => s.employee_id === A);
        assert.equal(entry.edge_staff_id, edgeStaffId(A, 'cashier'));
        const terminal = randomUUID();
        await provisionStaff(c.edge.pool, c.branch, {
          staff_id: entry.edge_staff_id,
          terminal_id: terminal,
          name: entry.name,
          role: entry.role,
        });
        await c.edge.pool.query(
          'INSERT INTO local_pin_lookup_keys(branch_id,secret) VALUES($1,$2)',
          [c.branch, delivery.roster.pin_key],
        );
        await c.edge.pool.query(
          `INSERT INTO local_staff_pins(staff_id,branch_id,login,algorithm,salt,verifier)
           VALUES($1,$2,$3,$4,$5,$6)`,
          [
            entry.edge_staff_id,
            c.branch,
            entry.pin.login,
            entry.pin.algorithm,
            entry.pin.salt,
            entry.pin.verifier,
          ],
        );
        const session = await loginStaffPin(c.edge.pool, c.branch, {
          pin: '4821',
          terminal_id: terminal,
        });
        assert.equal(session.staff_id, entry.edge_staff_id);
        assert.equal(session.role, 'cashier');
        await assert.rejects(
          loginStaffPin(c.edge.pool, c.branch, { pin: '4822', terminal_id: terminal }),
          { code: 'UNAUTHORIZED' },
        );

        const receipt = {
          roster_id: delivery.roster.roster_id,
          branch_id: c.branch,
          version: 2,
          checksum: delivery.checksum,
          result: 'applied',
        };
        const recorded = await post('receipt', receipt);
        assert.equal(recorded.status, 200);
        assert.deepEqual(await recorded.json(), { roster_id: receipt.roster_id, recorded: true });
        const again = await post('receipt', receipt);
        assert.equal(again.status, 200);
        await again.body?.cancel();
        const conflict = await post('receipt', {
          ...receipt,
          result: 'rejected',
          reason: 'PIN_CONFLICT',
        });
        assert.equal(conflict.status, 409);
        await conflict.body?.cancel();
        const unknown = await post('receipt', { ...receipt, roster_id: randomUUID() });
        assert.equal(unknown.status, 404);
        await unknown.body?.cancel();
        const none = await post('pull', {
          active: { roster_id: receipt.roster_id, version: 2 },
          accepts: [1],
        });
        assert.deepEqual(await none.json(), { delivery: null });

        read = await status(url);
        view = await read.json();
        assert.deepEqual([view.delivery.state, view.delivery.applied_version], ['applied', 2]);
        assert.doesNotMatch(JSON.stringify(view), /login|salt|verifier|pin_key/);
        const branch = await request(`${url}/v1/admin/backoffice/branches/${c.branch}?period=day`, {
          headers: admin,
        });
        assert.equal((await branch.json()).capabilities.staff_roster, true);
      }),
    );
  }));

test('staff roster: the flag on before cloud 097 keeps the API out of service', () =>
  olderSchema('097', (cloudMigrationDirectory) =>
    withSyncDatabases(
      async (c) => {
        for (const [flag, status] of [
          [undefined, 200],
          ['true', 503],
        ])
          await withFlag(flag, () =>
            api(c, async (url) => {
              const ready = await request(`${url}/health/ready`);
              assert.equal(ready.status, status, `flag ${flag}`);
              await ready.body?.cancel();
            }),
          );
      },
      { cloudMigrationDirectory },
    ),
  ));
