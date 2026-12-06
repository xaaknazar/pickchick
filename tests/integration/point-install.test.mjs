// «Установить кассу» (owner 02.12.2026): a branch manager issues a one-time code in the back
// office; the register being installed sees its point and registers with it and, as the main
// register, receives the point server identity once. Real PostgreSQL and the real API controller.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHttpApplication, RESOURCE } from '@pickchick/platform';
import { createPool } from '@pickchick/database';
import { authenticateDevice } from '@pickchick/menu-sync';
import { withSyncDatabases } from '../helpers/sync.mjs';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import {
  PointInstall,
  normalizePointInstallCode,
  pointInstallCodeHash,
} from '../../packages/backoffice-core/dist/point-install.js';
import {
  PointInstallAdminController,
  PointInstallController,
  PointTunnelKeysController,
  pointInstallEnabled,
  pointInstallOptions,
} from '../../services/api/dist/point-install-controller.js';
import { pointInstallGrants } from '../../infra/staging/point-install-grants.mjs';
import { pairingShortCodeGrants } from '../../infra/staging/pairing-short-code-grants.mjs';
import { claimPoint, writeClaim } from '../../infra/windows/point-install-claim.mjs';

const key = () => {
  const blob = (b) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  return (
    'ssh-ed25519 ' +
    Buffer.concat([blob(Buffer.from('ssh-ed25519')), blob(randomBytes(32))]).toString('base64')
  );
};
const tunnel = {
  host: 'link.example.test',
  port: 22,
  user: 'pickchick-edge-link',
  hostKey: key(),
};
async function fixture(fn) {
  return withSyncDatabases(async (c) => {
    // The helper's pending edge stands for a leftover of an unfinished manual setup.
    const manager = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Synthetic point manager',
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, manager.actor_id, c.branch, 'manager');
    await fn({
      ...c,
      manager,
      install: new PointInstall(c.cloud.pool, true, { tunnel }),
      body: (extra = {}) => ({
        request_id: randomUUID(),
        reason: 'Новый моноблок - сервер точки',
        ...extra,
      }),
      claim: (code, extra = {}) => ({
        code,
        computer_name: 'PICKCHICK-01',
        tunnel_public_key: key(),
        ...extra,
      }),
    });
  });
}

test('code → point and registers → one server identity that menu-sync accepts', () =>
  fixture(async (c) => {
    const pos = randomUUID();
    await c.cloud.pool.query(
      "INSERT INTO devices(id,branch_id,organization_id,kind,name,status) VALUES($1,$2,$3,'pos','Касса 2','active')",
      [pos, c.branch, c.org],
    );
    const issued = await c.install.issue(c.manager.token, c.branch, c.body());
    assert.match(issued.code, /^[0-9]{4}$/);
    const ttl = Date.parse(issued.expires_at) - Date.now();
    assert.ok(ttl > 14 * 60_000 && ttl <= 15 * 60_000, String(ttl));
    // Only a hash bound to the row is stored: neither the digits nor their plain SHA-256.
    const stored = (await c.cloud.pool.query('SELECT * FROM point_install_codes')).rows;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].code_hash, pointInstallCodeHash(stored[0].id, issued.code));
    assert.notEqual(stored[0].code_hash, createHash('sha256').update(issued.code).digest('hex'));
    assert.ok(!Object.values(stored[0]).includes(issued.code));

    // What the owner types: lower case and spaces are fine; the code stays open.
    const typed = ' ' + issued.code.slice(0, 2) + ' ' + issued.code.slice(2) + ' ';
    const seen = await c.install.inspect({ code: typed }, '10.0.0.1');
    assert.deepEqual(seen.branch, { id: c.branch, code: 'SYNC', name: 'Synthetic' });
    assert.equal(seen.server, null);
    assert.deepEqual(seen.registers, [{ id: pos, name: 'Касса 2', status: 'active' }]);
    assert.equal((await c.install.inspect({ code: issued.code }, '10.0.0.1')).server, null);

    // The point already published menus through an earlier server (03.12.2026 monoblock).
    const menuProducer = randomUUID();
    await c.cloud.pool.query(
      'INSERT INTO menu_streams(branch_id,producer_id,last_sequence) VALUES($1,$2,17)',
      [c.branch, menuProducer],
    );
    const body = c.claim(issued.code);
    const claimed = await c.install.claim(body, '10.0.0.1');
    assert.equal(claimed.device_identity.branch_id, c.branch);
    assert.match(claimed.device_identity.token, /^[a-f0-9]{64}$/);
    assert.deepEqual(claimed.server, {
      id: claimed.device_identity.device_id,
      name: 'Сервер точки',
    });
    assert.deepEqual(claimed.tunnel, {
      host: tunnel.host,
      port: tunnel.port,
      user: tunnel.user,
      host_key: tunnel.hostKey,
    });
    // The same check every edge worker passes today.
    assert.equal(
      await authenticateDevice(c.cloud.pool, {
        deviceId: claimed.device_identity.device_id,
        token: claimed.device_identity.token,
      }),
      c.branch,
    );
    const row = (
      await c.cloud.pool.query('SELECT * FROM point_install_codes WHERE edge_device_id=$1', [
        claimed.device_identity.device_id,
      ])
    ).rows[0];
    assert.equal(row.computer_name, 'PICKCHICK-01');
    assert.equal(row.tunnel_public_key, body.tunnel_public_key);
    assert.deepEqual(
      (
        await c.cloud.pool.query('SELECT action,actor FROM device_audit WHERE device_id=$1', [
          claimed.device_identity.device_id,
        ])
      ).rows,
      [{ action: 'provisioned', actor: 'point_install' }],
    );
    // Orders of the point go to the new server; no desk code while device access is off.
    assert.deepEqual(claimed.fulfillment.organization_id, c.org);
    assert.deepEqual(
      (
        await c.cloud.pool.query(
          'SELECT device_id,producer_id,active FROM fulfillment_transport_bindings WHERE branch_id=$1',
          [c.branch],
        )
      ).rows,
      [
        {
          device_id: claimed.device_identity.device_id,
          producer_id: claimed.fulfillment.producer_id,
          active: true,
        },
      ],
    );
    // Register sales of the point: their own stream to the same server.
    assert.deepEqual(
      (
        await c.cloud.pool.query(
          'SELECT organization_id,device_id,producer_id,active FROM pos_order_sync_bindings WHERE branch_id=$1',
          [c.branch],
        )
      ).rows,
      [
        {
          organization_id: c.org,
          device_id: claimed.device_identity.device_id,
          producer_id: claimed.pos_sync.producer_id,
          active: true,
        },
      ],
    );
    assert.equal(claimed.pos_sync.organization_id, c.org);
    assert.notEqual(claimed.pos_sync.producer_id, claimed.fulfillment.producer_id);
    assert.equal(claimed.desk, null);
    // The menu stream the new server fences its cursor on.
    assert.deepEqual(claimed.menu, { producer_id: menuProducer });
    // The leftover pending edge is not touched.
    assert.equal(
      (await c.cloud.pool.query('SELECT status FROM devices WHERE id=$1', [c.device])).rows[0]
        .status,
      'pending',
    );

    // Used once: the same code is now wrong, and a second server needs the move kit.
    await assert.rejects(c.install.claim(c.claim(issued.code), '10.0.0.1'), {
      code: 'INVALID_CODE',
    });
    const again = await c.install.issue(c.manager.token, c.branch, c.body());
    const second = await c.install.inspect({ code: again.code }, '10.0.0.1');
    assert.deepEqual(second.server, claimed.server);
    await assert.rejects(c.install.claim(c.claim(again.code), '10.0.0.1'), {
      code: 'POINT_HAS_SERVER',
    });
    // The refused claim leaves the code open.
    assert.ok(await c.install.inspect({ code: again.code }, '10.0.0.1'));

    // The back-office list shows states, never a code.
    const list = await c.install.list(c.manager.token, c.branch);
    assert.deepEqual(
      list.codes.map((x) => [x.state, x.computer_name]),
      [
        ['waiting', null],
        ['used', 'PICKCHICK-01'],
      ],
    );
    assert.ok(list.codes.every((x) => !('code' in x) && !('code_hash' in x)));
  }));

test('with device access on, the register on the server gets its «Добавить кассу» code', () =>
  fixture(async (c) => {
    const saved = process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED;
    process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED = 'true';
    try {
      const issued = await c.install.issue(c.manager.token, c.branch, c.body());
      const claimed = await c.install.claim(c.claim(issued.code), '10.0.0.4');
      assert.match(claimed.desk.code, /^([0-9a-f]{4}-){7}[0-9a-f]{4}$/);
      const ttl = Date.parse(claimed.desk.expires_at) - Date.now();
      assert.ok(ttl > 9 * 60_000 && ttl <= 10 * 60_000, String(ttl));
      assert.deepEqual(claimed.registers, [
        { id: claimed.desk.terminal_id, name: 'Касса 1', status: 'pending' },
      ]);
      const registry = (
        await c.cloud.pool.query(
          'SELECT edge_device_id,mode FROM device_terminal_registry WHERE device_id=$1',
          [claimed.desk.terminal_id],
        )
      ).rows;
      assert.deepEqual(registry, [
        { edge_device_id: claimed.device_identity.device_id, mode: 'pos' },
      ]);
      const command = (
        await c.cloud.pool.query(
          'SELECT action,state,actor_id,code_hash FROM cloud_device_commands WHERE device_id=$1',
          [claimed.desk.terminal_id],
        )
      ).rows[0];
      // On behalf of the manager who issued the install code; the code itself is not stored.
      assert.equal(command.action, 'pair');
      assert.equal(command.actor_id, c.manager.actor_id);
      assert.ok(!JSON.stringify(command).includes(claimed.desk.code.replaceAll('-', '')));
    } finally {
      if (saved === undefined) delete process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED;
      else process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED = saved;
    }
  }));

test('a point whose orders are bound to an earlier server is moved, never claimed', () =>
  fixture(async (c) => {
    // An earlier server, now off, still owns the point's order transport.
    const old = randomUUID();
    await c.cloud.pool.query(
      "INSERT INTO devices(id,branch_id,organization_id,kind,name,status) VALUES($1,$2,$3,'edge','Старый сервер','revoked')",
      [old, c.branch, c.org],
    );
    await c.cloud.pool.query(
      'INSERT INTO fulfillment_transport_bindings(organization_id,branch_id,device_id,producer_id,active) VALUES($1,$2,$3,$4,false)',
      [c.org, c.branch, old, randomUUID()],
    );
    const issued = await c.install.issue(c.manager.token, c.branch, c.body());
    assert.deepEqual((await c.install.inspect({ code: issued.code }, '10.0.0.5')).server, {
      id: old,
      name: 'Сервер точки',
    });
    await assert.rejects(c.install.claim(c.claim(issued.code), '10.0.0.5'), {
      code: 'POINT_HAS_SERVER',
    });
    assert.equal(
      (
        await c.cloud.pool.query(
          "SELECT count(*)::int n FROM devices WHERE branch_id=$1 AND kind='edge' AND status='active'",
          [c.branch],
        )
      ).rows[0].n,
      0,
    );
  }));

test('a point whose register sales are bound to an earlier server is refused too', () =>
  fixture(async (c) => {
    const old = randomUUID();
    await c.cloud.pool.query(
      "INSERT INTO devices(id,branch_id,organization_id,kind,name,status) VALUES($1,$2,$3,'edge','Старый сервер','revoked')",
      [old, c.branch, c.org],
    );
    await c.cloud.pool.query(
      'INSERT INTO pos_order_sync_bindings(branch_id,organization_id,device_id,producer_id,active) VALUES($1,$2,$3,$4,false)',
      [c.branch, c.org, old, randomUUID()],
    );
    const issued = await c.install.issue(c.manager.token, c.branch, c.body());
    assert.equal((await c.install.inspect({ code: issued.code }, '10.0.0.6')).server.id, old);
    await assert.rejects(c.install.claim(c.claim(issued.code), '10.0.0.6'), {
      code: 'POINT_HAS_SERVER',
    });
    assert.equal(
      (
        await c.cloud.pool.query(
          'SELECT count(*)::int n FROM fulfillment_transport_bindings WHERE branch_id=$1',
          [c.branch],
        )
      ).rows[0].n,
      0,
    );
  }));

test('a code is claimed once, never edited or deleted; a tunnel key is used once', () =>
  fixture(async (c) => {
    const issued = await c.install.issue(c.manager.token, c.branch, c.body());
    const body = c.claim(issued.code);
    // Two registers at the same time: exactly one becomes the server.
    const results = await Promise.allSettled([
      c.install.claim(body, '10.0.0.2'),
      c.install.claim({ ...body, tunnel_public_key: key() }, '10.0.0.3'),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(
      (
        await c.cloud.pool.query(
          "SELECT count(*)::int n FROM devices WHERE kind='edge' AND status='active'",
        )
      ).rows[0].n,
      1,
    );
    await assert.rejects(c.cloud.pool.query('DELETE FROM point_install_codes'), /append-only/);
    await assert.rejects(
      c.cloud.pool.query("UPDATE point_install_codes SET computer_name='OTHER'"),
      /only one claim/,
    );
    await assert.rejects(
      c.cloud.pool.query("UPDATE point_install_codes SET reason='Другое'"),
      /only one claim/,
    );
    // Another point cannot reuse the tunnel key of an installed server.
    const other = randomUUID();
    await c.cloud.pool.query(
      "INSERT INTO branches(id,organization_id,legal_entity_id,code,name) SELECT $1,organization_id,legal_entity_id,'OTHER','Other' FROM branches WHERE id=$2",
      [other, c.branch],
    );
    const manager = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Synthetic other manager',
      branch_ids: [other],
    });
    await grantBackoffice(c.cloud.pool, manager.actor_id, other, 'manager');
    const next = await c.install.issue(manager.token, other, c.body());
    const used = (
      await c.cloud.pool.query(
        'SELECT tunnel_public_key FROM point_install_codes WHERE claimed_at IS NOT NULL',
      )
    ).rows[0].tunnel_public_key;
    await assert.rejects(
      c.install.claim(c.claim(next.code, { tunnel_public_key: used }), '10.0.0.2'),
      {
        code: 'INVALID_REQUEST',
      },
    );
  }));

test('only a manager issues; replay, limits, expiry and wrong-code throttling', () =>
  fixture(async (c) => {
    const body = c.body();
    await c.install.issue(c.manager.token, c.branch, body);
    await assert.rejects(c.install.issue(c.manager.token, c.branch, body), {
      code: 'CONFLICT',
      reason: 'POINT_INSTALL_ALREADY_ISSUED',
    });
    await assert.rejects(
      c.install.issue(c.manager.token, c.branch, { ...body, reason: 'Другая причина' }),
      (e) => e.code === 'CONFLICT' && e.reason === undefined,
    );
    await assert.rejects(c.install.issue(c.manager.token, c.branch, { reason: 'x' }), {
      code: 'INVALID_REQUEST',
    });
    await assert.rejects(c.install.issue('f'.repeat(64), c.branch, c.body()), {
      code: 'UNAUTHORIZED',
    });
    const cashier = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Synthetic analyst',
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, cashier.actor_id, c.branch, 'analyst');
    await assert.rejects(c.install.issue(cashier.token, c.branch, c.body()), { code: 'FORBIDDEN' });
    await assert.rejects(c.install.issue(c.manager.token, randomUUID(), c.body()), {
      code: 'FORBIDDEN',
    });
    // At most three open codes per point.
    await c.install.issue(c.manager.token, c.branch, c.body());
    const third = await c.install.issue(c.manager.token, c.branch, c.body());
    await assert.rejects(c.install.issue(c.manager.token, c.branch, c.body()), {
      code: 'CONFLICT',
      reason: 'POINT_INSTALL_LIMIT',
    });
    // An expired code is wrong, and no longer counts as open.
    await c.cloud.pool.query(
      "ALTER TABLE point_install_codes DISABLE TRIGGER point_install_codes_guard; UPDATE point_install_codes SET created_at=created_at-interval '1 hour', expires_at=expires_at-interval '1 hour'; ALTER TABLE point_install_codes ENABLE TRIGGER point_install_codes_guard",
    );
    await assert.rejects(c.install.inspect({ code: third.code }, '10.8.8.8'), {
      code: 'INVALID_CODE',
    });
    assert.equal((await c.install.list(c.manager.token, c.branch)).codes[0].state, 'expired');
    const fresh = await c.install.issue(c.manager.token, c.branch, c.body());
    // Five wrong tries from one address; the sixth is refused even with the right code.
    for (let i = 0; i < 5; i++)
      await assert.rejects(c.install.inspect({ code: 'AAAAA-AAAAA' }, '10.9.9.9'), {
        code: 'INVALID_CODE',
      });
    await assert.rejects(c.install.inspect({ code: fresh.code }, '10.9.9.9'), {
      code: 'RATE_LIMITED',
    });
    assert.ok(await c.install.inspect({ code: fresh.code }, '10.9.9.8'));
    await assert.rejects(c.install.inspect({ code: 'x'.repeat(41) }, '10.9.9.8'), {
      code: 'INVALID_REQUEST',
    });
    await assert.rejects(
      c.install.claim(c.claim(fresh.code, { computer_name: 'bad name' }), '10.9.9.8'),
      {
        code: 'INVALID_REQUEST',
      },
    );
    // 4 digits are guessable: 20 wrong tries in the whole cloud per 10 minutes, then nobody.
    const { rows } = await c.cloud.pool.query(
      "SELECT count(*)::int n FROM pairing_short_code_failures WHERE failed_at>clock_timestamp()-interval '10 minutes'",
    );
    for (let i = rows[0].n; i < 20; i++)
      await assert.rejects(c.install.inspect({ code: 'AAAAA-AAAAA' }, '10.7.0.' + i), {
        code: 'INVALID_CODE',
      });
    await assert.rejects(c.install.inspect({ code: fresh.code }, '10.6.6.6'), {
      code: 'RATE_LIMITED',
    });
    assert.equal(normalizePointInstallCode(' 48-27 '), '4827');
    assert.equal(normalizePointInstallCode('ABCDE-FGHJK'), null, 'the old 10-symbol code is gone');
    assert.equal(normalizePointInstallCode('482'), null);
  }));

test('off, without the tunnel or without 087 rights: refused cleanly', () =>
  fixture(async (c) => {
    const off = new PointInstall(c.cloud.pool, false, { tunnel });
    await assert.rejects(off.issue(c.manager.token, c.branch, c.body()), {
      code: 'SERVICE_UNAVAILABLE',
      reason: 'POINT_INSTALL_DISABLED',
    });
    await assert.rejects(off.inspect({ code: 'AAAAA-AAAAA' }, '1'), {
      code: 'SERVICE_UNAVAILABLE',
    });
    const noTunnel = new PointInstall(c.cloud.pool, true, { tunnel: null });
    const issued = await noTunnel.issue(c.manager.token, c.branch, c.body());
    assert.ok(await noTunnel.inspect({ code: issued.code }, '1'));
    await assert.rejects(noTunnel.claim(c.claim(issued.code), '1'), {
      code: 'SERVICE_UNAVAILABLE',
    });

    const role = 'point_install_' + randomBytes(4).toString('hex');
    const password = randomBytes(12).toString('hex');
    const schema = new URL(c.cloud.config.databaseUrl).searchParams
      .get('options')
      .match(/search_path=(\S+)/)[1];
    const admin = c.cloud.pool;
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    let pool;
    try {
      // Baseline of the shared API role: reads everything, row-locks back-office scope tables.
      await admin.query(
        `GRANT USAGE ON SCHEMA "${schema}" TO ${role}; GRANT SELECT, UPDATE ON ALL TABLES IN SCHEMA "${schema}" TO ${role};
         REVOKE UPDATE ON "${schema}".devices, "${schema}".device_credentials FROM ${role};
         GRANT UPDATE(id) ON "${schema}".devices TO ${role};
         REVOKE ALL ON "${schema}".point_install_codes, "${schema}".point_install_failures FROM ${role}`,
      );
      const url = new URL(c.cloud.config.databaseUrl);
      url.username = role;
      url.password = password;
      pool = createPool(url.toString());
      const install = new PointInstall(pool, true, { tunnel });
      await assert.rejects(install.issue(c.manager.token, c.branch, c.body()), {
        reason: 'POINT_INSTALL_DISABLED',
      });
      await assert.rejects(install.inspect({ code: issued.code }, '1'), {
        code: 'SERVICE_UNAVAILABLE',
      });
      await admin.query(pointInstallGrants(role, { backoffice: true, install: true }, schema));
      // The 4 digits live in the shared space of 088, with its own rights.
      await admin.query(
        pairingShortCodeGrants(
          role,
          { backoffice: true, deviceAccess: false, install: true },
          schema,
        ),
      );
      const code = (await install.issue(c.manager.token, c.branch, c.body())).code;
      await assert.rejects(install.inspect({ code: 'AAAAA-AAAAA' }, '2'), { code: 'INVALID_CODE' });
      const claimed = await install.claim(c.claim(code), '2');
      assert.equal(claimed.device_identity.branch_id, c.branch);
      // Never a rewrite of a token, a device status or a branch.
      await assert.rejects(pool.query("UPDATE device_credentials SET token_hash=repeat('0',64)"), {
        code: '42501',
      });
      await assert.rejects(pool.query("UPDATE devices SET status='revoked'"), { code: '42501' });
      await assert.rejects(pool.query('UPDATE point_install_codes SET branch_id=branch_id'), {
        code: '42501',
      });
      // Flag off: the reset takes back only what it gave.
      await admin.query(pointInstallGrants(role, { backoffice: true, install: false }, schema));
      await assert.rejects(install.inspect({ code }, '2'), { code: 'SERVICE_UNAVAILABLE' });
      await assert.rejects(
        pool.query(
          "INSERT INTO device_audit(id,device_id,action,actor) VALUES($1,$2,'provisioned','point_install')",
          [randomUUID(), c.device],
        ),
        { code: '42501' },
      );
      await assert.rejects(
        pool.query(
          'INSERT INTO fulfillment_transport_bindings(organization_id,branch_id,device_id,producer_id) VALUES($1,$2,$3,$4)',
          [c.org, c.branch, c.device, randomUUID()],
        ),
        { code: '42501' },
      );
      await assert.rejects(
        pool.query(
          'INSERT INTO pos_order_sync_bindings(branch_id,organization_id,device_id,producer_id) VALUES($1,$2,$3,$4)',
          [c.branch, c.org, c.device, randomUUID()],
        ),
        { code: '42501' },
      );
      assert.ok((await pool.query('SELECT count(*)::int n FROM devices')).rows[0].n >= 2);
    } finally {
      await pool?.end();
      await admin.query(`REASSIGN OWNED BY ${role} TO CURRENT_USER; DROP OWNED BY ${role}`);
      await admin.query(`DROP ROLE ${role}`);
    }
  }));

test('the grants SQL is exact and refuses unsafe names; API options are strict', () => {
  const sql = pointInstallGrants('pickchick_app', { backoffice: true, install: true });
  assert.match(sql, /to_regclass\('public\.point_install_codes'\)/);
  assert.match(
    sql,
    /GRANT SELECT, INSERT, UPDATE\(claimed_at,edge_device_id,computer_name,tunnel_public_key\) ON "public"\."point_install_codes"/,
  );
  assert.match(
    sql,
    /GRANT INSERT\(device_id,token_hash,expires_at\) ON "public"\."device_credentials"/,
  );
  assert.match(
    sql,
    /GRANT INSERT\(organization_id,branch_id,device_id,producer_id\) ON "public"\."fulfillment_transport_bindings"/,
  );
  assert.match(
    sql,
    /GRANT SELECT\(branch_id,device_id\), INSERT\(branch_id,organization_id,device_id,producer_id\) ON "public"\."pos_order_sync_bindings"/,
  );
  assert.ok(
    !/GRANT/.test(pointInstallGrants('pickchick_app', { backoffice: true, install: false })),
  );
  assert.throws(() => pointInstallGrants('x"; DROP', { backoffice: true, install: true }));
  assert.throws(() => pointInstallGrants('pickchick_app', { backoffice: true, install: 'yes' }));

  assert.equal(pointInstallEnabled({}, true), false);
  assert.equal(pointInstallEnabled({ BACKOFFICE_POINT_INSTALL_ENABLED: 'true' }, false), false);
  assert.equal(pointInstallEnabled({ BACKOFFICE_POINT_INSTALL_ENABLED: 'true' }, true), true);
  assert.throws(() => pointInstallEnabled({ BACKOFFICE_POINT_INSTALL_ENABLED: 'yes' }, true));
  assert.deepEqual(pointInstallOptions({}), { tunnel: null });
  const env = {
    POINT_INSTALL_TUNNEL_HOST: 'link.example.test',
    POINT_INSTALL_TUNNEL_USER: 'pickchick-edge-link',
    POINT_INSTALL_TUNNEL_HOST_KEY: tunnel.hostKey,
  };
  assert.deepEqual(pointInstallOptions(env).tunnel, { ...tunnel, hostKey: tunnel.hostKey });
  assert.throws(() => pointInstallOptions({ ...env, POINT_INSTALL_TUNNEL_PORT: '0' }));
  assert.throws(() =>
    pointInstallOptions({ ...env, POINT_INSTALL_TUNNEL_HOST_KEY: 'ssh-rsa AAAA' }),
  );
  assert.throws(() => pointInstallOptions({ POINT_INSTALL_TUNNEL_HOST: 'only-host' }));
});

test('HTTP: issue, inspect and claim through the API; the code never reaches an error body', () =>
  fixture(async (c) => {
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
      controllers: [PointInstallAdminController, PointInstallController, PointTunnelKeysController],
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
      const post = (path, body, auth) =>
        fetch(base + path, {
          method: 'POST',
          headers: {
            ...(auth ? { Authorization: 'Bearer ' + auth } : {}),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });
      const admin = `/v1/admin/backoffice/branches/${c.branch}/point-install-codes`;
      const issued = await post(admin, c.body(), c.manager.token);
      assert.equal(issued.status, 201);
      assert.equal(issued.headers.get('cache-control'), 'no-store');
      const { code } = await issued.json();
      const forbidden = await post(admin, c.body(), 'a'.repeat(64));
      assert.equal(forbidden.status, 401);
      const limit = await post(admin, { ...c.body(), reason: 'x' }, c.manager.token);
      assert.equal(limit.status, 400);

      const seen = await post('/v1/point-install/inspect', { code });
      assert.equal(seen.status, 200);
      assert.equal((await seen.json()).branch.id, c.branch);
      const wrong = await post('/v1/point-install/inspect', { code: 'AAAAA-AAAAA' });
      assert.equal(wrong.status, 404);
      assert.ok(!(await wrong.text()).includes('AAAAA'));
      // The installer's claim step against the real API: the files it writes are what the
      // workers and ssh read, and the token is a working edge credential.
      const body = c.claim(code);
      let claimed;
      const claim = await claimPoint({
        fetch: async (url, init) => (claimed = await fetch(url, init)),
        origin: base,
        code: code.toLowerCase().replace('-', ' '),
        publicKey: body.tunnel_public_key,
        name: 'PICKCHICK-01',
      });
      assert.equal(claimed.status, 200);
      assert.equal(claimed.headers.get('cache-control'), 'no-store');
      const out = mkdtempSync(join(tmpdir(), 'point-claim-'));
      try {
        await writeClaim(out, claim);
        const identity = JSON.parse(readFileSync(join(out, 'device-identity.json'), 'utf8'));
        assert.equal(identity.branch_id, c.branch);
        assert.equal(
          await authenticateDevice(c.cloud.pool, {
            deviceId: identity.device_id,
            token: identity.token,
          }),
          c.branch,
        );
        assert.equal(
          readFileSync(join(out, 'known_hosts'), 'utf8'),
          `${tunnel.host} ${tunnel.hostKey}\n`,
        );
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
      const twice = await post('/v1/point-install/claim', c.claim(code));
      assert.equal(twice.status, 404);
      const list = await fetch(base + admin, {
        headers: { Authorization: 'Bearer ' + c.manager.token },
      });
      assert.equal((await list.json()).codes[0].state, 'used');

      // sshd AuthorizedKeysCommand: only with the token, only key lines, restricted like the
      // hand-written key; anything else from the API is dropped by the script.
      const keys = base + '/internal/v1/point-install/tunnel-keys';
      assert.equal((await fetch(keys)).status, 401);
      assert.equal(
        (await fetch(keys, { headers: { Authorization: 'Bearer ' + 'd'.repeat(64) } })).status,
        401,
      );
      const answer = await fetch(keys, { headers: { Authorization: 'Bearer ' + 'c'.repeat(64) } });
      assert.equal(answer.status, 200);
      assert.equal(await answer.text(), body.tunnel_public_key + '\n');
      const dir = mkdtempSync(join(tmpdir(), 'tunnel-keys-'));
      try {
        const header = join(dir, 'header');
        writeFileSync(header, 'Authorization: Bearer ' + 'c'.repeat(64) + '\n', { mode: 0o600 });
        const script = fileURLToPath(
          new URL('../../infra/staging/point-tunnel-keys.sh', import.meta.url),
        );
        // Asynchronous: the API answering the script runs in this process.
        const run = async (...args) =>
          (await promisify(execFile)('sh', [script, ...args], { encoding: 'utf8' })).stdout;
        assert.equal(
          await run('pickchick-edge-link', keys, header),
          'restrict,port-forwarding,permitopen="127.0.0.1:13100",command="/usr/sbin/nologin" ' +
            body.tunnel_public_key +
            '\n',
        );
        assert.equal(await run('root', keys, header), '', 'other accounts get no keys');
        writeFileSync(header, 'Authorization: Bearer ' + 'd'.repeat(64) + '\n');
        assert.equal(
          await run('pickchick-edge-link', keys, header),
          '',
          'a refused token: no keys',
        );
        assert.equal(await run('pickchick-edge-link', 'http://127.0.0.1:9/x', header), '');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      await app?.close();
      process.env = saved;
    }
  }));
