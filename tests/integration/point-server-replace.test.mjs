// «Заменить сервер точки» (owner 03.12.2026, cloud089): a manager retires the point's server in
// the back office, the old server is fenced at once, and the next main register installs from a
// 4-digit code as on a new point. Real PostgreSQL and the real API controller.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createHttpApplication, RESOURCE } from '@pickchick/platform';
import { createPool } from '@pickchick/database';
import { authenticateDevice, provisionDevice } from '@pickchick/menu-sync';
import { provisionCloudPosSync } from '@pickchick/pos-order-sync';
import { provisionFulfillmentTransport } from '@pickchick/fulfillment-transport';
import { withSyncDatabases } from '../helpers/sync.mjs';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import { DeviceRegistry } from '../../packages/backoffice-core/dist/device-registry.js';
import { PointInstall } from '../../packages/backoffice-core/dist/point-install.js';
import { PointServerAdminController } from '../../services/api/dist/point-install-controller.js';
import { pointInstallGrants } from '../../infra/staging/point-install-grants.mjs';
import { pairingShortCodeGrants } from '../../infra/staging/pairing-short-code-grants.mjs';
import {
  pointServerReplaceGrants,
  pointServerReplacePrivileges,
} from '../../infra/staging/point-server-replace-grants.mjs';
import {
  deployPointServerReplace,
  pointServerReplaceHeld,
  switchPointServerReplaceGrants,
} from '../../infra/staging/point-server-replace-owner.mjs';

const key = () => {
  const blob = (b) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  return (
    'ssh-ed25519 ' +
    Buffer.concat([blob(Buffer.from('ssh-ed25519')), blob(randomBytes(32))]).toString('base64')
  );
};
const tunnel = { host: 'link.example.test', port: 22, user: 'pickchick-edge-link', hostKey: key() };

async function fixture(fn) {
  return withSyncDatabases(async (c) => {
    const manager = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Synthetic point manager',
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, manager.actor_id, c.branch, 'manager');
    const install = new PointInstall(c.cloud.pool, true, { tunnel });
    const saved = process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED;
    process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED = 'true';
    const installServer = async (computer = 'PICKCHICK-01', source = '10.0.0.1') => {
      const issued = await install.issue(manager.token, c.branch, {
        request_id: randomUUID(),
        reason: 'Новый моноблок - сервер точки',
      });
      return install.claim(
        { code: issued.code, computer_name: computer, tunnel_public_key: key() },
        source,
      );
    };
    try {
      await fn({
        ...c,
        manager,
        install,
        installServer,
        retire: (server_id, extra = {}) => ({
          request_id: randomUUID(),
          server_id,
          reason: 'Новый двухэкранный моноблок',
          ...extra,
        }),
        q: async (sql, params = []) => (await c.cloud.pool.query(sql, params)).rows,
      });
    } finally {
      if (saved === undefined) delete process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED;
      else process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED = saved;
    }
  });
}

test('retire the server → old one fenced, its desks off → a new main register installs by code', () =>
  fixture(async (c) => {
    const first = await c.installServer('PICKCHICK-01');
    const a = first.device_identity.device_id;
    const auth = { deviceId: a, token: first.device_identity.token };
    assert.equal(await authenticateDevice(c.cloud.pool, auth), c.branch);

    // The back office shows the server and offers the replacement.
    const listed = await c.install.list(c.manager.token, c.branch);
    assert.equal(listed.server_replace, true);
    assert.equal(listed.server.id, a);
    assert.equal(listed.server.computer_name, 'PICKCHICK-01');
    assert.equal(listed.server.seen_at, null);

    // A stale page, another reader or a short reason retire nothing.
    await assert.rejects(c.install.retire(c.manager.token, c.branch, c.retire(randomUUID())), {
      code: 'CONFLICT',
      reason: 'POINT_SERVER_CHANGED',
    });
    await assert.rejects(c.install.retire('0'.repeat(64), c.branch, c.retire(a)), {
      code: 'UNAUTHORIZED',
    });
    await assert.rejects(
      c.install.retire(c.manager.token, c.branch, c.retire(a, { reason: 'x' })),
      {
        code: 'INVALID_REQUEST',
      },
    );
    assert.equal(await authenticateDevice(c.cloud.pool, auth), c.branch);

    // The old server reported its menu (edge_menu_state, 047): catalog publication needs the row.
    await c.q(
      'INSERT INTO edge_menu_state(branch_id,device_id,active_release_id,active_version) VALUES($1,$2,$3,18)',
      [c.branch, a, randomUUID()],
    );
    const body = c.retire(a);
    const retired = await c.install.retire(c.manager.token, c.branch, body);
    // cloud 093: its row goes with it, so the new server's first report owns the row and the
    // back office can publish again (04.12.2026 the stale row refused every publication).
    assert.deepEqual(
      await c.q('SELECT device_id FROM edge_menu_state WHERE branch_id=$1', [c.branch]),
      [],
    );
    assert.deepEqual(retired.retired.sort(), [a, c.device].sort());
    // Fenced: the old server's token is refused from the commit on.
    await assert.rejects(authenticateDevice(c.cloud.pool, auth), { code: 'UNAUTHORIZED' });
    assert.deepEqual(
      await c.q("SELECT id,status FROM devices WHERE branch_id=$1 AND kind='edge' ORDER BY id", [
        c.branch,
      ]),
      [
        { id: a, status: 'revoked' },
        { id: c.device, status: 'revoked' },
      ].sort((x, y) => (x.id < y.id ? -1 : 1)),
    );
    // Its «Касса 1» was paired with the old server's database: disconnected with it.
    assert.equal(
      (await c.q('SELECT status FROM devices WHERE id=$1', [first.desk.terminal_id]))[0].status,
      'revoked',
    );
    for (const table of ['fulfillment_transport_bindings', 'pos_order_sync_bindings']) {
      const rows = await c.q(
        `SELECT device_id,active,retired_at FROM ${table} WHERE branch_id=$1`,
        [c.branch],
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0].device_id, a);
      assert.equal(rows[0].active, false);
      assert.ok(rows[0].retired_at instanceof Date);
    }
    assert.deepEqual(
      await c.q('SELECT action,actor FROM device_audit WHERE device_id=$1 ORDER BY occurred_at', [
        a,
      ]),
      [
        { action: 'provisioned', actor: 'point_install' },
        { action: 'revoked', actor: 'point_replace' },
      ],
    );
    const audit = await c.q(
      'SELECT device_id,actor_id,reason FROM point_server_retirements WHERE branch_id=$1 ORDER BY device_id',
      [c.branch],
    );
    assert.equal(audit.length, 2);
    assert.ok(audit.every((r) => r.actor_id === c.manager.actor_id));
    assert.ok(audit.every((r) => r.reason === 'Новый двухэкранный моноблок'));

    // A repeated request answers the same; a new one finds nothing to retire.
    assert.deepEqual(await c.install.retire(c.manager.token, c.branch, body), retired);
    await assert.rejects(c.install.retire(c.manager.token, c.branch, c.retire(a)), {
      code: 'CONFLICT',
      reason: 'POINT_SERVER_NONE',
    });
    // Between the two servers the point is «not ready», never «without a transport».
    assert.deepEqual(
      await c.q(
        'SELECT active FROM fulfillment_transport_bindings WHERE branch_id=$1 ORDER BY retired_at DESC NULLS FIRST LIMIT 1 FOR SHARE',
        [c.branch],
      ),
      [{ active: false }],
    );
    const empty = await c.install.list(c.manager.token, c.branch);
    assert.equal(empty.server, null);

    // The old desk is connected anew to the new server, never through the old one.
    const registry = new DeviceRegistry(c.cloud.pool, true);
    await assert.rejects(
      registry.issue(c.manager.token, c.branch, {
        request_id: randomUUID(),
        reason: 'Снова подключить',
        device_id: first.desk.terminal_id,
        mode: 'pos',
        name: 'Касса 1',
        confirm_name: 'Касса 1',
      }),
      { code: 'CONFLICT', reason: 'TERMINAL_ON_OLD_SERVER' },
    );

    // The new main register: a code as on a new point.
    const second = await c.installServer('PICKCHICK-02', '10.0.0.2');
    const b = second.device_identity.device_id;
    assert.notEqual(b, a);
    assert.equal(second.desk.terminal_id === first.desk.terminal_id, false);
    assert.equal(
      await authenticateDevice(c.cloud.pool, { deviceId: b, token: second.device_identity.token }),
      c.branch,
    );
    for (const table of ['fulfillment_transport_bindings', 'pos_order_sync_bindings'])
      assert.deepEqual(
        await c.q(
          `SELECT device_id,active,retired_at IS NOT NULL retired FROM ${table} WHERE branch_id=$1 ORDER BY retired_at NULLS LAST`,
          [c.branch],
        ),
        [
          { device_id: a, active: false, retired: true },
          { device_id: b, active: true, retired: false },
        ],
      );
    // Single-row lookups of commerce take the current server.
    assert.deepEqual(
      await c.q(
        'SELECT device_id,active FROM fulfillment_transport_bindings WHERE branch_id=$1 ORDER BY retired_at DESC NULLS FIRST LIMIT 1 FOR SHARE',
        [c.branch],
      ),
      [{ device_id: b, active: true }],
    );
    const now = await c.install.list(c.manager.token, c.branch);
    assert.equal(now.server.id, b);
    assert.equal(now.server.computer_name, 'PICKCHICK-02');
    // One server per point still: a third claim is refused while B is the server.
    await assert.rejects(c.installServer('PICKCHICK-03', '10.0.0.3'), {
      code: 'POINT_HAS_SERVER',
    });
  }));

test('a retired binding is final; bindings are never deleted; one current binding per point', () =>
  fixture(async (c) => {
    const first = await c.installServer();
    const a = first.device_identity.device_id;
    await c.install.retire(c.manager.token, c.branch, c.retire(a));
    for (const table of ['fulfillment_transport_bindings', 'pos_order_sync_bindings']) {
      await assert.rejects(c.q(`UPDATE ${table} SET retired_at=NULL WHERE device_id=$1`, [a]), {
        code: '23514',
      });
      await assert.rejects(c.q(`UPDATE ${table} SET active=true WHERE device_id=$1`, [a]), {
        code: '23514',
      });
      await assert.rejects(
        c.q(`UPDATE ${table} SET retired_at=clock_timestamp() WHERE device_id=$1`, [a]),
        { code: '23514' },
      );
      await assert.rejects(c.q(`DELETE FROM ${table} WHERE device_id=$1`, [a]), {
        code: '23514',
      });
    }
    await assert.rejects(
      c.q('DELETE FROM point_server_retirements'),
      /immutable|append|23514|P0001/,
    );
    // Two current bindings of one point are impossible.
    const second = await c.installServer('PICKCHICK-02', '10.0.0.2');
    const other = randomUUID();
    await c.q(
      "INSERT INTO devices(id,branch_id,organization_id,kind,name,status) VALUES($1,$2,$3,'edge','Лишний','pending')",
      [other, c.branch, c.org],
    );
    await assert.rejects(
      c.q(
        'INSERT INTO fulfillment_transport_bindings(organization_id,branch_id,device_id,producer_id) VALUES($1,$2,$3,$4)',
        [c.org, c.branch, other, randomUUID()],
      ),
      { code: '23505', constraint: 'fulfillment_transport_bindings_current_idx' },
    );
    await assert.rejects(
      c.q(
        'INSERT INTO pos_order_sync_bindings(branch_id,organization_id,device_id,producer_id) VALUES($1,$2,$3,$4)',
        [c.branch, c.org, other, randomUUID()],
      ),
      { code: '23505', constraint: 'pos_order_sync_bindings_current_idx' },
    );
    assert.ok(second.device_identity.device_id);
  }));

test('the trusted operator setup also binds a new server after a retirement', () =>
  fixture(async (c) => {
    const first = await c.installServer();
    await c.install.retire(c.manager.token, c.branch, c.retire(first.device_identity.device_id));
    const id = randomUUID();
    await c.q(
      "INSERT INTO devices(id,branch_id,organization_id,kind,name) VALUES($1,$2,$3,'edge','Сервер оператора')",
      [id, c.branch, c.org],
    );
    const edge = await provisionDevice(c.cloud.pool, id);
    const scope = {
      organizationId: c.org,
      branchId: c.branch,
      deviceId: edge.device_id,
      producerId: randomUUID(),
    };
    assert.deepEqual(await provisionFulfillmentTransport(c.cloud.pool, scope), scope);
    const pos = { ...scope, producerId: randomUUID() };
    assert.deepEqual(await provisionCloudPosSync(c.cloud.pool, pos), pos);
    // Repeating the setup changes nothing; the retired rows stay as they were.
    assert.deepEqual(await provisionCloudPosSync(c.cloud.pool, pos), pos);
    assert.deepEqual(
      await c.q(
        'SELECT count(*)::int n, count(*) FILTER (WHERE retired_at IS NULL)::int current FROM pos_order_sync_bindings WHERE branch_id=$1',
        [c.branch],
      ),
      [{ n: 2, current: 1 }],
    );
  }));

test('grants: only EXECUTE and SELECT, nothing off; the owner tool refuses a second apply', () =>
  fixture(async (c) => {
    assert.deepEqual(pointServerReplacePrivileges({ backoffice: true, install: false }), []);
    assert.deepEqual(pointServerReplacePrivileges({ backoffice: false, install: true }), []);
    assert.throws(() => pointServerReplaceGrants('x"; DROP', { backoffice: true, install: true }));
    assert.throws(() => pointServerReplacePrivileges({ backoffice: true, install: 'yes' }));
    assert.ok(
      !/GRANT/.test(
        pointServerReplaceGrants('pickchick_app', { backoffice: true, install: false }),
      ),
    );

    // Desk codes have their own rights profile (device-registry-grants.mjs); not this test's.
    process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED = 'false';
    const role = 'point_server_' + randomBytes(4).toString('hex');
    const password = randomBytes(12).toString('hex');
    const schema = new URL(c.cloud.config.databaseUrl).searchParams
      .get('options')
      .match(/search_path=(\S+)/)[1];
    const admin = c.cloud.pool;
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    let pool;
    const client = await admin.connect();
    try {
      // The shared API role: reads the back-office scope, never rewrites a device or a binding.
      await admin.query(
        `GRANT USAGE ON SCHEMA "${schema}" TO ${role}; GRANT SELECT, UPDATE ON ALL TABLES IN SCHEMA "${schema}" TO ${role};
         REVOKE UPDATE ON "${schema}".devices, "${schema}".device_credentials, "${schema}".fulfillment_transport_bindings,
           "${schema}".pos_order_sync_bindings FROM ${role};
         REVOKE SELECT ON "${schema}".pos_order_sync_bindings FROM ${role};
         GRANT UPDATE(id) ON "${schema}".devices TO ${role};
         GRANT UPDATE(lock_anchor) ON "${schema}".fulfillment_transport_bindings TO ${role};
         REVOKE ALL ON "${schema}".point_install_codes, "${schema}".point_install_failures,
           "${schema}".point_server_retirements FROM ${role}`,
      );
      await admin.query(pointInstallGrants(role, { backoffice: true, install: true }, schema));
      await admin.query(
        pairingShortCodeGrants(
          role,
          { backoffice: true, deviceAccess: true, install: true },
          schema,
        ),
      );
      assert.deepEqual(await pointServerReplaceHeld(client, role), []);
      const url = new URL(c.cloud.config.databaseUrl);
      url.username = role;
      url.password = password;
      pool = createPool(url.toString());
      const install = new PointInstall(pool, true, { tunnel });
      // Before 089 rights: the install works as before, the replacement is closed.
      const issued = await install.issue(c.manager.token, c.branch, {
        request_id: randomUUID(),
        reason: 'Сервер точки',
      });
      const claimed = await install.claim(
        { code: issued.code, computer_name: 'PICKCHICK-01', tunnel_public_key: key() },
        '1',
      );
      const a = claimed.device_identity.device_id;
      const closed = await install.list(c.manager.token, c.branch);
      assert.equal(closed.server_replace, false);
      assert.equal(closed.server.id, a);
      await assert.rejects(install.retire(c.manager.token, c.branch, c.retire(a)), {
        code: 'SERVICE_UNAVAILABLE',
      });
      await assert.rejects(
        pool.query('SELECT * FROM retire_point_server($1,$2,$3,$4,$5)', [
          c.branch,
          c.org,
          c.manager.actor_id,
          randomUUID(),
          'Обход',
        ]),
        { code: '42501' },
      );

      await client.query('BEGIN');
      assert.deepEqual(await switchPointServerReplaceGrants(client, { enabled: true, role }), {
        grants: 'on',
        held: [...pointServerReplacePrivileges({ backoffice: true, install: true })],
      });
      await client.query('COMMIT');
      assert.equal((await install.list(c.manager.token, c.branch)).server_replace, true);
      assert.deepEqual(
        (await install.retire(c.manager.token, c.branch, c.retire(a))).retired.includes(a),
        true,
      );
      // Still never a direct rewrite of a device or a binding.
      await assert.rejects(pool.query("UPDATE devices SET status='active' WHERE id=$1", [a]), {
        code: '42501',
      });
      await assert.rejects(
        pool.query('UPDATE fulfillment_transport_bindings SET active=true WHERE device_id=$1', [a]),
        { code: '42501' },
      );
      await assert.rejects(pool.query('INSERT INTO point_server_retirements DEFAULT VALUES'), {
        code: '42501',
      });
      // A new main register installs through the same restricted role.
      const next = await install.issue(c.manager.token, c.branch, {
        request_id: randomUUID(),
        reason: 'Новый сервер точки',
      });
      const b = await install.claim(
        { code: next.code, computer_name: 'PICKCHICK-02', tunnel_public_key: key() },
        '2',
      );
      assert.notEqual(b.device_identity.device_id, a);

      await client.query('BEGIN');
      assert.equal(
        (await switchPointServerReplaceGrants(client, { enabled: false, role })).grants,
        'off',
      );
      await client.query('COMMIT');
      assert.deepEqual(await pointServerReplaceHeld(client, role), []);
      // The test database has 089 in its ledger: the owner tool refuses a second apply.
      await client.query('BEGIN');
      await assert.rejects(
        deployPointServerReplace(client, {
          directory: new URL('../../db/cloud/migrations/', import.meta.url).pathname,
          role,
        }),
        /Already deployed|Unexpected/,
      );
      await client.query('ROLLBACK');
    } finally {
      client.release();
      await pool?.end();
      await admin.query(`REASSIGN OWNED BY ${role} TO CURRENT_USER; DROP OWNED BY ${role}`);
      await admin.query(`DROP ROLE ${role}`);
    }
  }));

test('HTTP: POST point-server/retire answers the reason codes; no token in an error', () =>
  fixture(async (c) => {
    const first = await c.installServer();
    const a = first.device_identity.device_id;
    const saved = { ...process.env };
    Object.assign(process.env, {
      BACKOFFICE_POINT_INSTALL_ENABLED: 'true',
      POINT_INSTALL_TUNNEL_HOST: tunnel.host,
      POINT_INSTALL_TUNNEL_USER: tunnel.user,
      POINT_INSTALL_TUNNEL_HOST_KEY: tunnel.hostKey,
      POINT_INSTALL_TUNNEL_KEYS_TOKEN: 'c'.repeat(64),
    });
    const require = createRequire(new URL('../../services/api/package.json', import.meta.url));
    const { Module } = require('@nestjs/common');
    class TestModule {}
    Module({
      controllers: [PointServerAdminController],
      providers: [
        {
          provide: RESOURCE,
          useValue: {
            pool: c.cloud.pool,
            config: { ...c.cloud.config, backofficeEnabled: true },
            admission: {
              intercept(_c, next) {
                return next.handle();
              },
            },
          },
        },
      ],
    })(TestModule);
    let app;
    try {
      app = await createHttpApplication(TestModule);
      await app.listen(0, '127.0.0.1');
      const base = await app.getUrl();
      const post = (body, token = c.manager.token) =>
        fetch(`${base}/v1/admin/backoffice/branches/${c.branch}/point-server/retire`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        });
      const stale = await post(c.retire(randomUUID()));
      assert.equal(stale.status, 409);
      assert.equal((await stale.json()).error.code, 'POINT_SERVER_CHANGED');
      const anonymous = await post(c.retire(a), 'f'.repeat(64));
      assert.equal(anonymous.status, 401);
      assert.ok(!(await anonymous.text()).includes('f'.repeat(64)));
      const ok = await post(c.retire(a));
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('cache-control'), 'no-store');
      assert.ok((await ok.json()).retired.includes(a));
      const none = await post(c.retire(a));
      assert.equal(none.status, 409);
      assert.equal((await none.json()).error.code, 'POINT_SERVER_NONE');
    } finally {
      await app?.close();
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  }));
