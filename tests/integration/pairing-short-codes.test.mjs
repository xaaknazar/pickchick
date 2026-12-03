// «Код из 4 цифр» (owner 03.12.2026): one cloud-wide space of 4-digit codes for «Добавить кассу»
// and «Установить кассу». The register sends the digits to the cloud and learns what they stand
// for; wrong tries of both kinds share one tight limit. Real PostgreSQL and the real controller.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createHttpApplication, RESOURCE } from '@pickchick/platform';
import { createPool } from '@pickchick/database';
import { withSyncDatabases } from '../helpers/sync.mjs';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import {
  DeviceRegistry,
  exchangeDeviceAccess,
  hashDeviceCode,
} from '../../packages/backoffice-core/dist/device-registry.js';
import { PointInstall } from '../../packages/backoffice-core/dist/point-install.js';
import {
  allocateShortCode,
  claimShortCode,
  normalizeShortCode,
  shortCodeHash,
  shortCodeSource,
} from '../../packages/backoffice-core/dist/short-codes.js';
import { PairingClaimController } from '../../services/api/dist/pairing-claim-controller.js';
import {
  pairingShortCodeGrants,
  pairingShortCodePrivileges,
} from '../../infra/staging/pairing-short-code-grants.mjs';
import {
  deployPairingShortCodes,
  pairingShortCodeHeld,
  switchPairingShortCodeGrants,
} from '../../infra/staging/pairing-short-code-owner.mjs';

async function fixture(fn) {
  return withSyncDatabases(async (c) => {
    const manager = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Synthetic desk manager',
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, manager.actor_id, c.branch, 'manager');
    const token = randomBytes(32).toString('hex');
    await c.cloud.pool.query("UPDATE devices SET status='active' WHERE id=$1", [c.device]);
    await c.cloud.pool.query(
      "INSERT INTO device_credentials(device_id,token_hash,expires_at) VALUES($1,$2,clock_timestamp()+interval '1 day')",
      [c.device, hashDeviceCode(token)],
    );
    await c.cloud.pool.query(
      'INSERT INTO fulfillment_transport_bindings(branch_id,organization_id,device_id,producer_id) VALUES($1,$2,$3,$4)',
      [c.branch, c.org, c.device, randomUUID()],
    );
    const auth = { deviceId: c.device, token };
    // The point server advertises desks, as an updated runtime does.
    await exchangeDeviceAccess(c.cloud.pool, auth, {
      protocolVersion: 1,
      receipts: [],
      capabilities: ['pos'],
    });
    await fn({
      ...c,
      manager,
      auth,
      registry: new DeviceRegistry(c.cloud.pool, true),
      desk: (name = 'Касса 2') => ({
        request_id: randomUUID(),
        reason: 'Новая касса',
        mode: 'pos',
        name,
      }),
    });
  });
}
const failures = async (c) =>
  (await c.cloud.pool.query('SELECT count(*)::int n FROM pairing_short_code_failures')).rows[0].n;

test('«Добавить кассу»: 4 digits give the long code of the same command until the desk pairs', () =>
  fixture(async (c) => {
    const issued = await c.registry.issue(c.manager.token, c.branch, c.desk());
    assert.match(issued.short_code, /^[0-9]{4}$/);
    assert.match(issued.code, /^([a-f0-9]{4}-){7}[a-f0-9]{4}$/);
    // Only a hash bound to its row is stored for the digits.
    const row = (
      await c.cloud.pool.query('SELECT * FROM pairing_short_codes WHERE ref_id=$1', [
        issued.command_id,
      ])
    ).rows[0];
    assert.equal(row.kind, 'desk');
    assert.equal(row.code_hash, shortCodeHash(row.id, issued.short_code));
    assert.equal(row.secret, issued.code.replaceAll('-', ''));
    // The register on the point's network: the digits, spaces allowed, from any address.
    const claimed = await claimShortCode(c.cloud.pool, ' ' + issued.short_code + ' ', '10.0.0.5');
    assert.deepEqual(
      { ...claimed, expires_at: undefined },
      { kind: 'desk', code: issued.code, name: 'Касса 2', expires_at: undefined },
    );
    assert.ok(Date.parse(claimed.expires_at) <= new Date(issued.expires_at).getTime());
    // A register that lost the network may ask again while the command can pair.
    assert.equal(
      (await claimShortCode(c.cloud.pool, issued.short_code, '10.0.0.5')).code,
      issued.code,
    );
    assert.equal(await failures(c), 0);
    // The desk pairs: the digits are used, the long code is wiped, a further try is a wrong one.
    const pull = await exchangeDeviceAccess(c.cloud.pool, c.auth, {
      protocolVersion: 1,
      receipts: [],
      capabilities: ['pos'],
    });
    const cmd = pull.commands.find((x) => x.commandId === issued.command_id);
    await exchangeDeviceAccess(c.cloud.pool, c.auth, {
      protocolVersion: 1,
      receipts: [
        {
          commandId: cmd.commandId,
          terminalId: cmd.terminalId,
          generation: cmd.generation,
          state: 'paired',
        },
      ],
      capabilities: ['pos'],
    });
    assert.equal(await claimShortCode(c.cloud.pool, issued.short_code, '10.0.0.5'), null);
    const used = (
      await c.cloud.pool.query('SELECT used_at,secret FROM pairing_short_codes WHERE id=$1', [
        row.id,
      ])
    ).rows[0];
    assert.ok(used.used_at);
    assert.equal(used.secret, null);
    assert.equal(await failures(c), 1);
    // Kitchen screens and displays keep only the long code.
    const screen = await c.registry.issue(c.manager.token, c.branch, {
      ...c.desk('Табло'),
      mode: 'display',
    });
    assert.equal(screen.short_code, undefined);
  }));

test('one space for both kinds: open digits never repeat; point install gives only its kind', () =>
  fixture(async (c) => {
    const install = new PointInstall(c.cloud.pool, true, { tunnel: null });
    const point = await install.issue(c.manager.token, c.branch, {
      request_id: randomUUID(),
      reason: 'Новый сервер точки',
    });
    assert.match(point.code, /^[0-9]{4}$/);
    const answer = await claimShortCode(c.cloud.pool, point.code, '10.0.0.6');
    assert.equal(answer.kind, 'point_install');
    assert.deepEqual(Object.keys(answer).sort(), ['expires_at', 'kind']);
    // Not used by the answer: the install screen inspects with the same digits.
    assert.ok(await install.inspect({ code: point.code }, '10.0.0.6'));
    // Fill most of the space: every open code keeps distinct digits.
    const seen = new Set([point.code]);
    await c.cloud.pool.query('BEGIN');
    try {
      for (let i = 0; i < 300; i++) {
        const { digits } = await allocateShortCode(c.cloud.pool, {
          kind: 'point_install',
          refId: randomUUID(),
          branchId: c.branch,
          ttlSeconds: 60,
        });
        assert.ok(!seen.has(digits), digits);
        seen.add(digits);
      }
    } finally {
      await c.cloud.pool.query('ROLLBACK');
    }
    await assert.rejects(
      allocateShortCode(c.cloud.pool, {
        kind: 'desk',
        refId: randomUUID(),
        branchId: c.branch,
        ttlSeconds: 600,
      }),
      /secret/,
    );
    assert.equal(normalizeShortCode('12-34'), '1234');
    assert.equal(normalizeShortCode('123'), null);
    assert.equal(normalizeShortCode('abcd'), null);
    assert.equal(normalizeShortCode(1234), null);
  }));

test('wrong tries of both kinds share the limit: 5 per source, 20 in the cloud per 10 minutes', () =>
  fixture(async (c) => {
    const install = new PointInstall(c.cloud.pool, true, { tunnel: null });
    const point = await install.issue(c.manager.token, c.branch, {
      request_id: randomUUID(),
      reason: 'Новый сервер точки',
    });
    const wrong = point.code === '0000' ? '0001' : '0000';
    for (let i = 0; i < 3; i++)
      assert.equal(await claimShortCode(c.cloud.pool, wrong, '10.1.1.1'), null);
    for (let i = 0; i < 2; i++)
      await assert.rejects(install.inspect({ code: wrong }, '10.1.1.1'), { code: 'INVALID_CODE' });
    // The sixth try from that address is refused even with the right digits, by either door.
    await assert.rejects(claimShortCode(c.cloud.pool, point.code, '10.1.1.1'), {
      code: 'RATE_LIMITED',
    });
    await assert.rejects(install.inspect({ code: point.code }, '10.1.1.1'), {
      code: 'RATE_LIMITED',
    });
    assert.equal(
      (await claimShortCode(c.cloud.pool, point.code, '10.1.1.2')).kind,
      'point_install',
    );
    for (let i = await failures(c); i < 20; i++)
      assert.equal(await claimShortCode(c.cloud.pool, wrong, '10.2.0.' + i), null);
    await assert.rejects(claimShortCode(c.cloud.pool, point.code, '10.3.3.3'), {
      code: 'RATE_LIMITED',
    });
    assert.equal(
      (
        await c.cloud.pool.query(
          'SELECT count(DISTINCT source_hash)::int n FROM pairing_short_code_failures WHERE source_hash=$1',
          [shortCodeSource('10.1.1.1')],
        )
      ).rows[0].n,
      1,
    );
  }));

test('a code is used once and its long code only disappears; never deleted', () =>
  fixture(async (c) => {
    const issued = await c.registry.issue(c.manager.token, c.branch, c.desk());
    const id = (
      await c.cloud.pool.query('SELECT id FROM pairing_short_codes WHERE ref_id=$1', [
        issued.command_id,
      ])
    ).rows[0].id;
    for (const sql of [
      "UPDATE pairing_short_codes SET code_hash=repeat('0',64) WHERE id=$1",
      "UPDATE pairing_short_codes SET expires_at=expires_at+interval '1 minute' WHERE id=$1",
      "UPDATE pairing_short_codes SET secret=repeat('a',32) WHERE id=$1",
      'DELETE FROM pairing_short_codes WHERE id=$1',
    ])
      await assert.rejects(c.cloud.pool.query(sql, [id]), /pairing_short_codes/);
    await assert.rejects(
      c.cloud.pool.query('UPDATE pairing_short_codes SET used_at=clock_timestamp() WHERE id=$1', [
        id,
      ]),
      /check/,
      'a used code keeps no long code',
    );
    await c.cloud.pool.query(
      'UPDATE pairing_short_codes SET used_at=clock_timestamp(),secret=NULL WHERE id=$1',
      [id],
    );
    await assert.rejects(
      c.cloud.pool.query('UPDATE pairing_short_codes SET used_at=NULL WHERE id=$1', [id]),
      /pairing_short_codes/,
    );
    // Re-issuing the desk code makes the older digits stale.
    const again = await c.registry.issue(c.manager.token, c.branch, {
      ...c.desk(),
      device_id: issued.device_id,
      confirm_name: 'Касса 2',
    });
    assert.match(again.short_code, /^[0-9]{4}$/);
    assert.equal(
      (await claimShortCode(c.cloud.pool, again.short_code, '10.0.0.9')).code,
      again.code,
    );
  }));

test('grants: exact rights on with either flag, nothing off; the owner tool applies 088 ledger-exact', () =>
  fixture(async (c) => {
    assert.deepEqual(
      pairingShortCodePrivileges({ backoffice: true, deviceAccess: false, install: false }),
      [],
    );
    assert.deepEqual(
      pairingShortCodePrivileges({ backoffice: false, deviceAccess: true, install: true }),
      [],
    );
    assert.equal(
      pairingShortCodePrivileges({ backoffice: true, deviceAccess: false, install: true }).length,
      6,
    );
    assert.throws(() =>
      pairingShortCodeGrants('x"; DROP', { backoffice: true, deviceAccess: true, install: true }),
    );
    assert.throws(() =>
      pairingShortCodePrivileges({ backoffice: true, deviceAccess: 'yes', install: false }),
    );
    assert.ok(
      !/GRANT/.test(
        pairingShortCodeGrants('pickchick_app', {
          backoffice: true,
          deviceAccess: false,
          install: false,
        }),
      ),
    );

    const role = 'short_codes_' + randomBytes(4).toString('hex');
    const password = randomBytes(12).toString('hex');
    const schema = new URL(c.cloud.config.databaseUrl).searchParams
      .get('options')
      .match(/search_path=(\S+)/)[1];
    const admin = c.cloud.pool;
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    let pool;
    const client = await admin.connect();
    try {
      await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO ${role}`);
      assert.deepEqual(await pairingShortCodeHeld(client, role), []);
      await client.query('BEGIN');
      assert.deepEqual(await switchPairingShortCodeGrants(client, { enabled: true, role }), {
        grants: 'on',
        held: [
          ...pairingShortCodePrivileges({ backoffice: true, deviceAccess: true, install: false }),
        ],
      });
      await client.query('COMMIT');
      const url = new URL(c.cloud.config.databaseUrl);
      url.username = role;
      url.password = password;
      pool = createPool(url.toString());
      await pool.query('INSERT INTO pairing_short_code_failures(source_hash) VALUES($1)', [
        'a'.repeat(64),
      ]);
      await assert.rejects(pool.query('DELETE FROM pairing_short_code_failures'), {
        code: '42501',
      });
      await assert.rejects(pool.query('UPDATE pairing_short_codes SET kind=kind'), {
        code: '42501',
      });
      await client.query('BEGIN');
      assert.equal(
        (await switchPairingShortCodeGrants(client, { enabled: false, role })).grants,
        'off',
      );
      await client.query('COMMIT');
      assert.deepEqual(await pairingShortCodeHeld(client, role), []);
      // The test database already has 088 in its ledger: the owner tool refuses a second apply.
      await client.query('BEGIN');
      await assert.rejects(
        deployPairingShortCodes(client, {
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

test('HTTP: POST v1/pairing/claim answers the kind, never echoes a code in an error', () =>
  fixture(async (c) => {
    const saved = process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED;
    process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED = 'true';
    const require = createRequire(new URL('../../services/api/package.json', import.meta.url));
    const { Module } = require('@nestjs/common');
    class TestModule {}
    Module({
      controllers: [PairingClaimController],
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
      const post = (body) =>
        fetch(base + '/v1/pairing/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const issued = await c.registry.issue(c.manager.token, c.branch, c.desk());
      const ok = await post({ code: issued.short_code });
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('cache-control'), 'no-store');
      const body = await ok.json();
      assert.equal(body.kind, 'desk');
      assert.equal(body.code, issued.code);
      const wrong = issued.short_code === '0000' ? '0001' : '0000';
      const miss = await post({ code: wrong });
      assert.equal(miss.status, 404);
      const missBody = await miss.json();
      assert.ok(!JSON.stringify(missBody).includes(wrong));
      for (const bad of [
        {},
        { code: 1234 },
        { code: '1234', extra: 1 },
        { code: 'x'.repeat(17) },
      ]) {
        const r = await post(bad);
        assert.equal(r.status, 400);
        assert.ok(!JSON.stringify(await r.json()).includes('1234'));
      }
      process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED = 'false';
      const off = new PairingClaimController({
        pool: c.cloud.pool,
        config: { backofficeEnabled: true },
      });
      await assert.rejects(
        off.claim({ code: issued.short_code }, '1'),
        (e) => e.getStatus() === 503,
      );
    } finally {
      await app?.close();
      if (saved === undefined) delete process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED;
      else process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED = saved;
    }
  }));
