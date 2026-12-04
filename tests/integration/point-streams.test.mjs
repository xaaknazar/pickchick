// Edge side of the streams a point install claim binds (infra/windows/point-streams-db.mjs):
// the register sales stream keeps the cloud producer, and the first menu from the back office
// gives the kitchen its stations and a routing that menu sync then extends on its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as database from '@pickchick/database';
import {
  applyMenu,
  deriveRouting,
  projectCatalogMenu,
  provisionDevice,
  publishMenu,
} from '../../packages/menu-sync/dist/index.js';
import { mockupCatalogDraft } from '../../packages/catalog-admin/dist/seed.js';
import * as fulfillment from '../../packages/edge-fulfillment/dist/index.js';
import * as posSync from '../../packages/pos-order-sync/dist/index.js';
import { withSyncDatabases } from '../helpers/sync.mjs';
import {
  bindPosStream,
  firstRouting,
  pointStations,
  provisionPointFulfillment,
  readClaimScope,
} from '../../infra/windows/point-streams-db.mjs';

const scopeOf = (c) => ({
  branchId: c.branch,
  deviceId: c.device,
  organizationId: c.org,
  fulfillmentProducerId: randomUUID(),
  posProducerId: randomUUID(),
});

test('the register sales stream keeps the producer the cloud bound', () =>
  withSyncDatabases(async (c) => {
    const scope = scopeOf(c);
    assert.deepEqual(await bindPosStream(c.edge.pool, scope, posSync), {
      state: 'bound',
      producer_id: scope.posProducerId,
    });
    assert.deepEqual(await bindPosStream(c.edge.pool, scope, posSync), {
      state: 'bound',
      producer_id: scope.posProducerId,
    });
    const state = (
      await c.edge.pool.query(
        'SELECT organization_id,device_id,producer_id,active FROM pos_order_sync_state WHERE branch_id=$1',
        [c.branch],
      )
    ).rows;
    assert.deepEqual(state, [
      {
        organization_id: c.org,
        device_id: c.device,
        producer_id: scope.posProducerId,
        active: true,
      },
    ]);
    // A server whose stream already has another producer is refused.
    await assert.rejects(
      bindPosStream(c.edge.pool, { ...scope, posProducerId: randomUUID() }, posSync),
      /POS_STREAM_CONFLICT/,
    );
  }));

test('a replacement server applies the oldest menu the old server left unacknowledged', () =>
  withSyncDatabases(async (c) => {
    // The old server applied and acknowledged release 1; the cloud now offers release 2 only.
    const first = await publishMenu(c.cloud.pool, c.menu(1));
    await c.cloud.pool.query(
      "UPDATE outbox_events SET acknowledged_at=now() WHERE event_id=$1 AND event_type='menu.published'",
      [first.event_id],
    );
    const second = await publishMenu(c.cloud.pool, c.menu(2));
    const isConflict = (error) => error.code === 'CONFLICT';
    // Without the claim's menu.json the fresh database waits for No. 1 forever.
    await assert.rejects(applyMenu(c.edge.pool, c.branch, second), isConflict);
    const scope = { ...scopeOf(c), menuProducerId: second.producer_id };
    await bindPosStream(c.edge.pool, scope, posSync);
    await bindPosStream(c.edge.pool, scope, posSync);
    assert.deepEqual(
      (
        await c.edge.pool.query(
          'SELECT producer_id,last_sequence::int AS s,restore_resync_from::int AS r FROM menu_sync_state',
        )
      ).rows,
      [{ producer_id: second.producer_id, s: 0, r: 0 }],
    );
    await applyMenu(c.edge.pool, c.branch, second);
    assert.equal(
      (await c.edge.pool.query('SELECT release_id FROM active_menu')).rows[0].release_id,
      second.aggregate_id,
    );
    // Strict order again, and a second bind never moves the cursor back.
    await bindPosStream(c.edge.pool, scope, posSync);
    await publishMenu(c.cloud.pool, c.menu(3));
    const fourth = await publishMenu(c.cloud.pool, c.menu(4));
    await assert.rejects(applyMenu(c.edge.pool, c.branch, fourth), isConflict);
    assert.equal(
      (await c.edge.pool.query('SELECT last_sequence::int AS s FROM menu_sync_state')).rows[0].s,
      2,
    );
  }));

test('kitchen: waits for the first menu, then stations, routing and KDS; menu sync extends it', () =>
  withSyncDatabases(async (c) => {
    const scope = scopeOf(c);
    const libs = { db: database, fulfillment };
    assert.deepEqual(await provisionPointFulfillment(c.edge.pool, scope, libs), {
      state: 'waiting_menu',
    });
    // The first back-office menu arrives through menu sync before the kitchen exists.
    await provisionDevice(c.cloud.pool, c.device);
    const first = projectCatalogMenu(mockupCatalogDraft, c.branch, 1, new Date().toISOString());
    const ack = await applyMenu(c.edge.pool, c.branch, await publishMenu(c.cloud.pool, first));
    assert.equal(ack.result ?? 'applied', 'applied');
    const done = await provisionPointFulfillment(c.edge.pool, scope, libs);
    assert.equal(done.state, 'provisioned');
    assert.equal(done.created, true);
    assert.equal(done.kds_stations, 6);
    assert.ok(done.routes >= first.items.length);
    // The fresh point takes orders once its kitchen exists (no register switch is needed).
    assert.equal(done.ordering, 'opened');
    assert.deepEqual(
      (
        await c.edge.pool.query(
          'SELECT ordering_enabled,ordering_version FROM branch_config WHERE id=$1',
          [c.branch],
        )
      ).rows[0],
      { ordering_enabled: true, ordering_version: 2 },
    );
    const config = (
      await c.edge.pool.query(
        'SELECT organization_id,device_id,cloud_producer_id,active_routing_version FROM fulfillment_config WHERE branch_id=$1',
        [c.branch],
      )
    ).rows[0];
    assert.deepEqual(config, {
      organization_id: c.org,
      device_id: c.device,
      cloud_producer_id: scope.fulfillmentProducerId,
      active_routing_version: 1,
    });
    assert.equal(
      (
        await c.edge.pool.query(
          'SELECT count(*)::int n FROM fulfillment_stations WHERE branch_id=$1',
          [c.branch],
        )
      ).rows[0].n,
      8,
    );
    assert.equal(
      (
        await c.edge.pool.query('SELECT layout_enabled FROM kds_settings WHERE branch_id=$1', [
          c.branch,
        ])
      ).rows[0].layout_enabled,
      false,
    );
    // Exactly what menu sync would derive: nothing more to add for the same menu.
    const routing = (
      await c.edge.pool.query(
        'SELECT payload FROM fulfillment_routing WHERE branch_id=$1 AND version=1',
        [c.branch],
      )
    ).rows[0].payload;
    const stations = (
      await c.edge.pool.query(
        'SELECT id,kind FROM fulfillment_stations WHERE branch_id=$1 ORDER BY id',
        [c.branch],
      )
    ).rows;
    assert.equal(deriveRouting(first, routing, stations), null);
    // The next back-office menu with a new item applies and extends the routing itself.
    const payload = JSON.parse(JSON.stringify(mockupCatalogDraft));
    const extra = JSON.parse(JSON.stringify(payload.products.at(-1)));
    extra.id = 'point-install-new-item';
    extra.sku = 'point-install-new-item';
    extra.name = { ...extra.name, ru: extra.name.ru + ' новинка' };
    payload.products.push(extra);
    const second = projectCatalogMenu(payload, c.branch, 2, new Date().toISOString());
    const next = await applyMenu(c.edge.pool, c.branch, await publishMenu(c.cloud.pool, second));
    assert.notEqual(next.result, 'rejected');
    assert.equal(
      (
        await c.edge.pool.query(
          'SELECT active_routing_version FROM fulfillment_config WHERE branch_id=$1',
          [c.branch],
        )
      ).rows[0].active_routing_version,
      2,
    );
    // Repeating the step changes nothing; another server's scope is refused.
    assert.deepEqual(await provisionPointFulfillment(c.edge.pool, scope, libs), {
      state: 'provisioned',
      created: false,
    });
    await assert.rejects(
      provisionPointFulfillment(c.edge.pool, { ...scope, deviceId: randomUUID() }, libs),
      /FULFILLMENT_CONFLICT/,
    );
  }));

test('first routing needs the published kitchen field; the claim scope is checked', async () => {
  const branch = randomUUID();
  const stations = pointStations(branch);
  assert.deepEqual(
    stations.map((s) => s.id),
    pointStations(branch).map((s) => s.id),
  );
  assert.throws(
    () => firstRouting({ items: [{ product_id: 'p1' }] }, stations),
    /MENU_WITHOUT_KITCHEN/,
  );
  assert.throws(() => firstRouting({ items: [] }, stations), /MENU_NOT_READY/);
  const routing = firstRouting(
    {
      items: [
        {
          product_id: 'p1',
          source_id: 'combo',
          kitchen: { route: 'prep', unexpanded_combo: 'whole_product' },
        },
        { product_id: 'p2', kitchen: { route: 'assembly_item' } },
      ],
    },
    stations,
  );
  assert.deepEqual(
    routing.routes.map((r) => [r.productId, r.kind, r.unexpandedCombo ?? null]),
    [
      ['p1', 'prep', 'whole_product'],
      ['combo', 'prep', 'whole_product'],
      ['p2', 'assembly_item', null],
    ],
  );
  const files = {
    'device-identity.json': { branch_id: branch, device_id: randomUUID() },
    'fulfillment.json': { organization_id: randomUUID(), producer_id: randomUUID() },
  };
  files['pos-sync.json'] = {
    organization_id: files['fulfillment.json'].organization_id,
    producer_id: randomUUID(),
  };
  const read = async (_dir, name) => files[name];
  assert.equal((await readClaimScope('/claim', read)).branchId, branch);
  assert.equal((await readClaimScope('/claim', read)).branch, undefined);
  files['branch.json'] = { id: branch, code: 'ABAY', name: 'ТЦ Abay Plaza' };
  assert.deepEqual((await readClaimScope('/claim', read)).branch, {
    code: 'ABAY',
    name: 'ТЦ Abay Plaza',
  });
  files['branch.json'] = { id: randomUUID(), code: 'ABAY', name: 'x' };
  await assert.rejects(readClaimScope('/claim', read), /Invalid claim scope/);
  delete files['branch.json'];
  const menuProducer = randomUUID();
  files['menu.json'] = { producer_id: menuProducer };
  assert.equal((await readClaimScope('/claim', read)).menuProducerId, menuProducer);
  files['menu.json'] = { producer_id: 'x' };
  await assert.rejects(readClaimScope('/claim', read), /Invalid claim scope/);
  delete files['menu.json'];
  assert.equal((await readClaimScope('/claim', read)).menuProducerId, undefined);
  files['pos-sync.json'] = { ...files['fulfillment.json'] };
  await assert.rejects(readClaimScope('/claim', read), /Invalid claim scope/);
});

test('a fresh point database gets its branch row from the claim before the sales stream', async () => {
  const branch = randomUUID();
  const rows = [];
  const pool = {
    async query(sql, params) {
      if (sql.startsWith('INSERT INTO branch_config')) {
        if (!rows.length) rows.push({ id: params[0], code: params[1], name: params[2] });
        return { rows: [] };
      }
      if (sql === 'SELECT id FROM branch_config') return { rows: rows.map(({ id }) => ({ id })) };
      if (sql.startsWith('INSERT INTO local_order_streams')) {
        assert.equal(rows[0]?.id, params[0], 'the branch exists before its stream');
        return { rows: [] };
      }
      throw new Error('unexpected ' + sql);
    },
  };
  const scope = {
    branchId: branch,
    deviceId: randomUUID(),
    organizationId: randomUUID(),
    fulfillmentProducerId: randomUUID(),
    posProducerId: randomUUID(),
    branch: { code: 'ABAY', name: 'ТЦ Abay Plaza' },
  };
  const lib = { provisionEdgePosSync: async () => ({ producerId: scope.posProducerId }) };
  assert.deepEqual(await bindPosStream(pool, scope, lib), {
    state: 'bound',
    producer_id: scope.posProducerId,
  });
  assert.deepEqual(rows, [{ id: branch, code: 'ABAY', name: 'ТЦ Abay Plaza' }]);
  // Another point's database is refused, nothing is bound to it.
  await assert.rejects(
    bindPosStream(pool, { ...scope, branchId: randomUUID() }, lib),
    /BRANCH_CONFLICT/,
  );
});
