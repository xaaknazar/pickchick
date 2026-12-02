import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { createHttpApplication, RESOURCE } from '@pickchick/platform';
import {
  DeviceRegistryController,
  DeviceAccessTransportController,
} from '../../services/api/dist/device-registry-controller.js';
import { createBackofficeServer } from '../../apps/backoffice/server.mjs';
import { createPool } from '@pickchick/database';
import { withSyncDatabases } from '../helpers/sync.mjs';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { Backoffice, grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import {
  DeviceRegistry,
  exchangeDeviceAccess,
  hashDeviceCode,
  issueInstallDesk,
} from '../../packages/backoffice-core/dist/device-registry.js';
import { backofficeGrants } from '../../infra/staging/backoffice-grants.mjs';
import { deviceRegistryGrants } from '../../infra/staging/device-registry-grants.mjs';
import {
  posPairingGrants,
  posPairingPrivileges,
  POS_PAIRING_RELATION,
} from '../../infra/staging/pos-pairing-grants.mjs';
import { runtimePrivileges } from '../../infra/staging/unified-menu-owner.mjs';

async function fixture(fn) {
  return withSyncDatabases(async (c) => {
    const manager = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Synthetic device manager',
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
    await fn({
      ...c,
      manager,
      auth: { deviceId: c.device, token },
      registry: new DeviceRegistry(c.cloud.pool, true),
      body: () => ({
        request_id: randomUUID(),
        reason: 'Synthetic setup',
        mode: 'display',
        name: 'Synthetic board',
      }),
    });
  });
}
test('existing edge revoke is rejected atomically; confirmed non-edge revoke is audited once', () =>
  fixture(async (c) => {
    const bo = new Backoffice(c.cloud.pool, true),
      request = {
        request_id: randomUUID(),
        reason: 'Synthetic safety',
        command: { type: 'revoke_device', id: c.device, confirm_name: 'Synthetic' },
      };
    await assert.rejects(bo.command(c.manager.token, c.branch, request), {
      reason: 'EDGE_REVOKE_REQUIRES_REPLACEMENT_PROTOCOL',
    });
    assert.equal(
      (await c.cloud.pool.query('SELECT status FROM devices WHERE id=$1', [c.device])).rows[0]
        .status,
      'active',
    );
    assert.equal((await c.cloud.pool.query('SELECT count(*) FROM bo_audit')).rows[0].count, '0');
    const id = randomUUID();
    await c.cloud.pool.query(
      "INSERT INTO devices(id,branch_id,organization_id,kind,name,status) VALUES($1,$2,$3,'display','Synthetic board','active')",
      [id, c.branch, c.org],
    );
    const ok = {
      ...request,
      command: { type: 'revoke_device', id, confirm_name: 'Synthetic board' },
    };
    await assert.rejects(
      bo.command(c.manager.token, c.branch, {
        ...ok,
        command: { ...ok.command, confirm_name: 'Other' },
      }),
      { reason: 'DEVICE_NAME_CONFIRMATION_REQUIRED' },
    );
    assert.equal((await bo.command(c.manager.token, c.branch, ok)).status, 'revoked');
    await bo.command(c.manager.token, c.branch, ok);
    assert.equal((await c.cloud.pool.query('SELECT count(*) FROM bo_audit')).rows[0].count, '1');
  }));
test('manager codes are hash-only, scoped, bounded and cannot be replayed or issued by analyst', () =>
  fixture(async (c) => {
    const body = c.body(),
      issued = await c.registry.issue(c.manager.token, c.branch, body);
    assert.match(issued.code, /^([a-f0-9]{4}-){7}[a-f0-9]{4}$/);
    const stored = (await c.cloud.pool.query('SELECT * FROM cloud_device_commands')).rows[0];
    assert.equal(stored.code_hash, hashDeviceCode(issued.code.replaceAll('-', '')));
    assert.ok(!JSON.stringify(stored).includes(issued.code));
    await assert.rejects(c.registry.issue(c.manager.token, c.branch, body), {
      code: 'CODE_ALREADY_ISSUED',
    });
    await assert.rejects(c.registry.issue(c.manager.token, c.branch, { ...body, name: 'Other' }), {
      code: 'CONFLICT',
    });
    await assert.rejects(c.registry.read(c.manager.token, randomUUID()), { code: 'FORBIDDEN' });
    await grantBackoffice(c.cloud.pool, c.manager.actor_id, c.branch, 'analyst');
    assert.equal((await c.registry.read(c.manager.token, c.branch)).devices.length, 2);
    await assert.rejects(c.registry.issue(c.manager.token, c.branch, c.body()), {
      code: 'FORBIDDEN',
    });
    await assert.rejects(c.cloud.pool.query('DELETE FROM device_events'), /immutable/);
    await assert.rejects(
      c.cloud.pool.query('UPDATE cloud_device_commands SET code_hash=$1', ['b'.repeat(64)]),
      /immutable/,
    );
  }));
test('edge mailbox binds receipts and commands; stale generations do not reactivate a revoked screen', () =>
  fixture(async (c) => {
    const issued = await c.registry.issue(c.manager.token, c.branch, c.body());
    const exchange = (receipts) =>
      exchangeDeviceAccess(c.cloud.pool, c.auth, { protocolVersion: 1, receipts });
    const pull = await exchange([]);
    assert.equal(pull.commands.length, 1);
    const cmd = pull.commands[0],
      receipt = {
        commandId: cmd.commandId,
        terminalId: cmd.terminalId,
        generation: cmd.generation,
        state: 'applied',
      };
    await assert.rejects(exchange([{ ...receipt, terminalId: randomUUID() }]), {
      code: 'CONFLICT',
    });
    await exchange([receipt]);
    await exchange([{ ...receipt, state: 'paired' }]);
    assert.equal(
      (await c.registry.read(c.manager.token, c.branch)).devices.find(
        (d) => d.id === issued.device_id,
      ).status,
      'active',
    );
    const revoke = await c.registry.revoke(c.manager.token, c.branch, {
      request_id: randomUUID(),
      reason: 'Synthetic revoke',
      device_id: issued.device_id,
      confirm_name: 'Synthetic board',
    });
    await exchange([{ ...receipt, state: 'paired' }]);
    const rev = (await exchange([])).commands.find((c) => c.commandId === revoke.command_id);
    await exchange([
      {
        commandId: rev.commandId,
        terminalId: rev.terminalId,
        generation: rev.generation,
        state: 'applied',
      },
    ]);
    await exchange([{ ...receipt, state: 'paired' }]);
    assert.equal(
      (await c.registry.read(c.manager.token, c.branch)).devices.find(
        (d) => d.id === issued.device_id,
      ).status,
      'revoked',
    );
    assert.equal(
      (await c.cloud.pool.query('SELECT status FROM devices WHERE id=$1', [c.device])).rows[0]
        .status,
      'active',
    );
  }));
const desk = (name = 'Касса 2') => ({
  request_id: randomUUID(),
  reason: 'Synthetic desk',
  mode: 'pos',
  name,
});
const receiptFor = (cmd, state) => ({
  commandId: cmd.commandId,
  terminalId: cmd.terminalId,
  generation: cmd.generation,
  state,
});
test('«Добавить кассу»: no desk code for a point server that never advertised pos', () =>
  fixture(async (c) => {
    await assert.rejects(c.registry.issue(c.manager.token, c.branch, desk()), {
      code: 'EDGE_UPDATE_REQUIRED',
    });
    // An older edge sends no capabilities: it is remembered as none and still gets no desk code.
    await exchangeDeviceAccess(c.cloud.pool, c.auth, { protocolVersion: 1, receipts: [] });
    assert.deepEqual(
      (
        await c.cloud.pool.query(
          'SELECT branch_id,capabilities FROM device_access_edge_capabilities WHERE edge_device_id=$1',
          [c.device],
        )
      ).rows,
      [{ branch_id: c.branch, capabilities: [] }],
    );
    await assert.rejects(c.registry.issue(c.manager.token, c.branch, desk()), {
      code: 'EDGE_UPDATE_REQUIRED',
    });
    assert.equal(
      (await c.cloud.pool.query("SELECT count(*) FROM devices WHERE kind='pos'")).rows[0].count,
      '0',
    );
    assert.equal(
      (await c.cloud.pool.query('SELECT count(*) FROM cloud_device_commands')).rows[0].count,
      '0',
    );
    // Kitchen screens are unaffected by the capability.
    assert.match(
      (await c.registry.issue(c.manager.token, c.branch, c.body())).code,
      /^([a-f0-9]{4}-){7}[a-f0-9]{4}$/,
    );
  }));
test('«Добавить кассу»: desk code reaches only an edge that advertised pos; paired, then revoked', () =>
  fixture(async (c) => {
    const exchange = (receipts = [], capabilities) =>
      exchangeDeviceAccess(c.cloud.pool, c.auth, {
        protocolVersion: 1,
        receipts,
        ...(capabilities ? { capabilities } : {}),
      });
    await exchange([], ['pos']);
    const before = (
      await c.cloud.pool.query(
        'SELECT changed_at FROM device_access_edge_capabilities WHERE edge_device_id=$1',
        [c.device],
      )
    ).rows[0].changed_at;
    await exchange([], ['pos', 'pos']);
    assert.deepEqual(
      (
        await c.cloud.pool.query(
          'SELECT capabilities,changed_at FROM device_access_edge_capabilities WHERE edge_device_id=$1',
          [c.device],
        )
      ).rows[0],
      { capabilities: ['pos'], changed_at: before },
      'an unchanged advertisement is not rewritten',
    );
    const issued = await c.registry.issue(c.manager.token, c.branch, desk());
    assert.match(issued.code, /^([a-f0-9]{4}-){7}[a-f0-9]{4}$/);
    const ttl = Date.parse(issued.expires_at) - Date.now();
    assert.ok(ttl <= 600_000 && ttl > 540_000, 'valid 10 minutes');
    assert.deepEqual(
      (
        await c.cloud.pool.query(
          'SELECT d.kind,d.name,d.status,r.mode FROM devices d JOIN device_terminal_registry r ON r.device_id=d.id WHERE d.id=$1',
          [issued.device_id],
        )
      ).rows[0],
      { kind: 'pos', name: 'Касса 2', status: 'pending', mode: 'pos' },
    );
    const stored = (
      await c.cloud.pool.query('SELECT code_hash FROM cloud_device_commands WHERE id=$1', [
        issued.command_id,
      ])
    ).rows[0];
    assert.equal(stored.code_hash, hashDeviceCode(issued.code.replaceAll('-', '')));
    // A screen code issued afterwards is delivered to an older edge; the desk code is withheld.
    const screen = await c.registry.issue(c.manager.token, c.branch, c.body());
    const old = await exchange();
    assert.deepEqual(
      old.commands.map((x) => x.commandId),
      [screen.command_id],
    );
    assert.ok(!JSON.stringify(old).includes(issued.device_id));
    assert.equal(
      (
        await c.cloud.pool.query('SELECT state FROM cloud_device_commands WHERE id=$1', [
          issued.command_id,
        ])
      ).rows[0].state,
      'pending',
    );
    // That exchange said «no pos»: a new desk code now asks for an update again.
    await assert.rejects(c.registry.issue(c.manager.token, c.branch, desk('Касса 3')), {
      code: 'EDGE_UPDATE_REQUIRED',
    });
    const pull = await exchange([], ['pos']);
    const cmd = pull.commands.find((x) => x.commandId === issued.command_id);
    assert.deepEqual(
      {
        mode: cmd.mode,
        name: cmd.name,
        action: cmd.action,
        terminalId: cmd.terminalId,
        codeHash: cmd.codeHash,
      },
      {
        mode: 'pos',
        name: 'Касса 2',
        action: 'pair',
        terminalId: issued.device_id,
        codeHash: stored.code_hash,
      },
    );
    await exchange([receiptFor(cmd, 'applied')], ['pos']);
    assert.equal(
      (await c.cloud.pool.query('SELECT status FROM devices WHERE id=$1', [issued.device_id]))
        .rows[0].status,
      'pending',
    );
    await exchange([receiptFor(cmd, 'paired')], ['pos']);
    const row = (await c.registry.read(c.manager.token, c.branch)).devices.find(
      (d) => d.id === issued.device_id,
    );
    assert.equal(row.kind, 'pos');
    assert.equal(row.mode, 'pos');
    assert.equal(row.status, 'active');
    assert.equal(row.command_state, 'paired');
    assert.ok(row.paired_at);
    assert.ok(!JSON.stringify(row).includes(issued.code));
    // Revoke works as for screens, and is likewise held back from an edge without pos.
    await assert.rejects(
      c.registry.revoke(c.manager.token, c.branch, {
        request_id: randomUUID(),
        reason: 'Synthetic desk revoke',
        device_id: issued.device_id,
        confirm_name: 'Касса 1',
      }),
      { reason: 'DEVICE_NAME_CONFIRMATION_REQUIRED' },
    );
    const revoke = await c.registry.revoke(c.manager.token, c.branch, {
      request_id: randomUUID(),
      reason: 'Synthetic desk revoke',
      device_id: issued.device_id,
      confirm_name: 'Касса 2',
    });
    assert.ok(!(await exchange()).commands.some((x) => x.commandId === revoke.command_id));
    const rev = (await exchange([], ['pos'])).commands.find(
      (x) => x.commandId === revoke.command_id,
    );
    assert.equal(rev.action, 'revoke');
    assert.equal(rev.mode, 'pos');
    await exchange([receiptFor(rev, 'applied')], ['pos']);
    // A late paired receipt of the old generation cannot bring the desk back.
    await exchange([receiptFor(cmd, 'paired')], ['pos']);
    assert.equal(
      (await c.registry.read(c.manager.token, c.branch)).devices.find(
        (d) => d.id === issued.device_id,
      ).status,
      'revoked',
    );
    assert.deepEqual(
      (await c.registry.events(c.manager.token, c.branch, issued.device_id)).events
        .map((e) => e.action)
        .sort(),
      ['applied', 'applied', 'code_issued', 'delivered', 'delivered', 'paired', 'revoke_requested'],
    );
  }));
test('«Добавить кассу»: a new code for a desk also needs the point server to know pos', () =>
  fixture(async (c) => {
    const advertise = (capabilities) =>
      exchangeDeviceAccess(c.cloud.pool, c.auth, {
        protocolVersion: 1,
        receipts: [],
        ...(capabilities ? { capabilities } : {}),
      });
    await advertise(['pos']);
    const issued = await c.registry.issue(c.manager.token, c.branch, desk());
    await advertise();
    const again = { ...desk(), device_id: issued.device_id, confirm_name: 'Касса 2' };
    await assert.rejects(c.registry.issue(c.manager.token, c.branch, again), {
      code: 'EDGE_UPDATE_REQUIRED',
    });
    await advertise(['pos']);
    const next = await c.registry.issue(c.manager.token, c.branch, {
      ...again,
      request_id: randomUUID(),
    });
    assert.equal(next.device_id, issued.device_id);
    assert.equal(
      (
        await c.cloud.pool.query(
          'SELECT generation FROM device_terminal_registry WHERE device_id=$1',
          [issued.device_id],
        )
      ).rows[0].generation,
      2,
    );
  }));
test('restricted API role can issue and acknowledge access without any key or staff verifier writes', () =>
  fixture(async (c) => {
    const role = 'device_test_' + randomUUID().replaceAll('-', '');
    let pool;
    await c.cloud.admin.query(
      `CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
    );
    try {
      await c.cloud.pool.query(`GRANT USAGE ON SCHEMA ${c.cloud.schema} TO ${role}`);
      await c.cloud.pool.query(
        `GRANT SELECT ON devices,device_credentials,branches TO ${role}; GRANT UPDATE(id) ON devices TO ${role}; GRANT UPDATE(device_id) ON device_credentials TO ${role}`,
      );
      await c.cloud.pool.query(backofficeGrants(role, true));
      await c.cloud.pool.query(deviceRegistryGrants(role, true));
      await c.cloud.pool.query(posPairingGrants(role, true, c.cloud.schema));
      assert.deepEqual(
        (await runtimePrivileges(c.cloud.pool, role)).filter((p) =>
          p.startsWith(POS_PAIRING_RELATION + '|'),
        ),
        [...posPairingPrivileges(true)],
      );
      const url = new URL(c.cloud.config.databaseUrl);
      url.searchParams.set('options', `-c search_path=${c.cloud.schema} -c role=${role}`);
      pool = createPool(url.toString());
      const registry = new DeviceRegistry(pool, true);
      await registry.read(c.manager.token, c.branch);
      await registry.issue(c.manager.token, c.branch, c.body());
      await registry.issueKitchenReset(c.manager.token, c.branch, {
        request_id: randomUUID(),
        reason: 'Synthetic password recovery',
        confirm_login: 'kitchen',
      });
      await registry.resetEvents(c.manager.token, c.branch);
      await assert.rejects(registry.issue(c.manager.token, c.branch, desk()), {
        code: 'EDGE_UPDATE_REQUIRED',
      });
      await exchangeDeviceAccess(pool, c.auth, {
        protocolVersion: 1,
        receipts: [],
        capabilities: ['pos'],
      });
      const deskCode = await registry.issue(c.manager.token, c.branch, desk());
      const pull = await exchangeDeviceAccess(pool, c.auth, {
        protocolVersion: 1,
        receipts: [],
        capabilities: ['pos'],
      });
      assert.ok(pull.commands.some((x) => x.terminalId === deskCode.device_id && x.mode === 'pos'));
      const cmd = pull.commands.find((x) => x.mode !== 'pos'),
        reset = pull.resetCommands[0];
      await exchangeDeviceAccess(pool, c.auth, {
        protocolVersion: 1,
        receipts: [
          {
            commandId: cmd.commandId,
            terminalId: cmd.terminalId,
            generation: cmd.generation,
            state: 'paired',
          },
        ],
        resetReceipts: [{ commandId: reset.commandId, state: 'used' }],
      });
      await assert.rejects(
        pool.query('UPDATE device_credentials SET token_hash=$1', ['c'.repeat(64)]),
        { code: '42501' },
      );
      await assert.rejects(pool.query('DELETE FROM device_events'), { code: '42501' });
      await assert.rejects(pool.query('DELETE FROM device_access_edge_capabilities'), {
        code: '42501',
      });
      await assert.rejects(
        pool.query('UPDATE device_access_edge_capabilities SET branch_id=$1', [randomUUID()]),
        { code: '42501' },
      );
      await c.cloud.pool.query(posPairingGrants(role, false, c.cloud.schema));
      assert.deepEqual(
        (await runtimePrivileges(c.cloud.pool, role)).filter((p) =>
          p.startsWith(POS_PAIRING_RELATION + '|'),
        ),
        [],
      );
      await c.cloud.pool.query(deviceRegistryGrants(role, false));
      await assert.rejects(registry.issue(c.manager.token, c.branch, c.body()), { code: '42501' });
    } finally {
      await pool?.end();
      await c.cloud.pool.query(`DROP OWNED BY ${role}`);
      await c.cloud.admin.query(`DROP ROLE ${role}`);
    }
  }));

test('managed screen cannot use legacy cloud-only revoke; cloud reset is scoped, hash-only and audited', () =>
  fixture(async (c) => {
    const issued = await c.registry.issue(c.manager.token, c.branch, c.body());
    const bo = new Backoffice(c.cloud.pool, true);
    await assert.rejects(
      bo.command(c.manager.token, c.branch, {
        request_id: randomUUID(),
        reason: 'Synthetic bypass',
        command: { type: 'revoke_device', id: issued.device_id, confirm_name: 'Synthetic board' },
      }),
      { reason: 'DEVICE_REVOKE_REQUIRES_EDGE_ACK' },
    );
    const body = {
      request_id: randomUUID(),
      reason: 'Synthetic forgotten password',
      confirm_login: 'kitchen',
    };
    await assert.rejects(
      c.registry.issueKitchenReset(c.manager.token, c.branch, {
        ...body,
        confirm_login: 'manager',
      }),
      { code: 'INVALID_REQUEST' },
    );
    const reset = await c.registry.issueKitchenReset(c.manager.token, c.branch, body);
    assert.equal(reset.purpose, 'kitchen-password-reset');
    const stored = (await c.cloud.pool.query('SELECT * FROM cloud_kitchen_password_resets'))
      .rows[0];
    assert.equal(stored.code_hash, hashDeviceCode(reset.code.replaceAll('-', '')));
    assert.ok(!JSON.stringify(stored).includes(reset.code));
    await assert.rejects(c.registry.issueKitchenReset(c.manager.token, c.branch, body), {
      code: 'CODE_ALREADY_ISSUED',
    });
    await assert.rejects(
      c.registry.issueKitchenReset(c.manager.token, c.branch, {
        ...body,
        request_id: randomUUID(),
      }),
      { code: 'CODE_ALREADY_ISSUED' },
    );
    await assert.rejects(c.registry.issueKitchenReset(c.manager.token, randomUUID(), body), {
      code: 'FORBIDDEN',
    });
    const pull = await exchangeDeviceAccess(c.cloud.pool, c.auth, {
      protocolVersion: 1,
      receipts: [],
    });
    assert.equal(pull.resetCommands[0].login, 'kitchen');
    assert.equal(pull.resetCommands[0].commandId, reset.command_id);
    assert.ok(!JSON.stringify(pull).includes(reset.code));
    const ack = (state) =>
      exchangeDeviceAccess(c.cloud.pool, c.auth, {
        protocolVersion: 1,
        receipts: [],
        resetReceipts: [{ commandId: reset.command_id, state }],
      });
    await ack('applied');
    await ack('used');
    await ack('applied');
    await ack('used');
    assert.equal((await c.registry.read(c.manager.token, c.branch)).password_reset.state, 'used');
    assert.deepEqual(
      (await c.registry.resetEvents(c.manager.token, c.branch)).events.map((x) => x.action).sort(),
      ['applied', 'delivered', 'issued', 'used'],
    );
    await assert.rejects(
      c.cloud.pool.query('UPDATE cloud_kitchen_password_resets SET code_hash=$1', ['b'.repeat(64)]),
      /immutable/,
    );
    await assert.rejects(
      c.cloud.pool.query('DELETE FROM kitchen_password_reset_events'),
      /immutable/,
    );
    await grantBackoffice(c.cloud.pool, c.manager.actor_id, c.branch, 'analyst');
    await assert.rejects(
      c.registry.issueKitchenReset(c.manager.token, c.branch, {
        ...body,
        request_id: randomUUID(),
      }),
      { code: 'FORBIDDEN' },
    );
  }));
test('concurrent reset requests yield one outstanding code; foreign or revoked edge cannot read it', () =>
  fixture(async (c) => {
    const result = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        c.registry.issueKitchenReset(c.manager.token, c.branch, {
          request_id: randomUUID(),
          reason: 'Synthetic parallel request',
          confirm_login: 'kitchen',
        }),
      ),
    );
    assert.equal(result.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(
      (await c.cloud.pool.query('SELECT count(*) FROM cloud_kitchen_password_resets')).rows[0]
        .count,
      '1',
    );
    await assert.rejects(
      exchangeDeviceAccess(
        c.cloud.pool,
        { ...c.auth, deviceId: randomUUID() },
        { protocolVersion: 1, receipts: [] },
      ),
      { code: 'UNAUTHORIZED' },
    );
    await c.cloud.pool.query("UPDATE devices SET status='revoked' WHERE id=$1", [c.device]);
    await assert.rejects(
      exchangeDeviceAccess(c.cloud.pool, c.auth, { protocolVersion: 1, receipts: [] }),
      { code: 'UNAUTHORIZED' },
    );
  }));

test('actual HTTP controller + BO proxy preserves auth, exact routes and secret-free responses', () =>
  fixture(async (c) => {
    const previous = process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED;
    process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED = 'true';
    const require = createRequire(new URL('../../services/api/package.json', import.meta.url));
    const { Module } = require('@nestjs/common');
    class TestModule {}
    Module({
      controllers: [DeviceRegistryController, DeviceAccessTransportController],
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
    let app, proxy;
    try {
      app = await createHttpApplication(TestModule);
      await app.listen(0, '127.0.0.1');
      proxy = createBackofficeServer({ apiPort: Number(new URL(await app.getUrl()).port) });
      await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${proxy.address().port}/v1/admin/backoffice/branches/${c.branch}/devices`;
      const request = (path, body, token = c.manager.token) =>
        fetch(base + path, {
          method: body ? 'POST' : 'GET',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      const list = await request('');
      assert.equal(list.status, 200);
      assert.equal((await list.json()).devices.length, 1);
      const issued = await request('/kitchen-password-reset', {
        request_id: randomUUID(),
        reason: 'Synthetic HTTP reset',
        confirm_login: 'kitchen',
      });
      assert.equal(issued.status, 201);
      const response = await issued.json();
      assert.match(response.code, /^([a-f0-9]{4}-){7}[a-f0-9]{4}$/);
      const history = await request('/kitchen-password-reset/events');
      assert.equal(history.status, 200);
      assert.ok(!JSON.stringify(await history.json()).includes(response.code));
      const anonymous = await request('', undefined, 'a'.repeat(64));
      assert.equal(anonymous.status, 401);
      await anonymous.body.cancel();
      const invalid = await request('/other', {});
      assert.equal(invalid.status, 404);
      await invalid.body.cancel();
      // «Сервер точки нужно обновить»: a stable reason the cabinet can name, never a code.
      const outdated = await request('/pairing-codes', desk());
      assert.equal(outdated.status, 409);
      const envelope = await outdated.json();
      assert.equal(envelope.code, 'CONFLICT');
      assert.deepEqual(envelope.error, { code: 'EDGE_UPDATE_REQUIRED' });
      await exchangeDeviceAccess(c.cloud.pool, c.auth, {
        protocolVersion: 1,
        receipts: [],
        capabilities: ['pos'],
      });
      const deskIssued = await request('/pairing-codes', desk());
      assert.equal(deskIssued.status, 201);
      assert.match((await deskIssued.json()).code, /^([a-f0-9]{4}-){7}[a-f0-9]{4}$/);
      // No active point server: 503 with a reason the cabinet names («Сначала основная касса»).
      await c.cloud.pool.query(
        'UPDATE fulfillment_transport_bindings SET active=false WHERE branch_id=$1',
        [c.branch],
      );
      const serverless = await request('/pairing-codes', desk());
      assert.equal(serverless.status, 503);
      const unavailable = await serverless.json();
      assert.equal(unavailable.code, 'SERVICE_UNAVAILABLE');
      assert.deepEqual(unavailable.error, { code: 'EDGE_UNAVAILABLE' });
      await c.cloud.pool.query(
        'UPDATE fulfillment_transport_bindings SET active=true WHERE branch_id=$1',
        [c.branch],
      );
      await grantBackoffice(c.cloud.pool, c.manager.actor_id, c.branch, 'analyst');
      const denied = await request('/pairing-codes', c.body());
      assert.equal(denied.status, 403);
      await denied.body.cancel();
    } finally {
      if (proxy) {
        proxy.closeAllConnections();
        await new Promise((r) => proxy.close(r));
      }
      await app?.close();
      if (previous === undefined) delete process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED;
      else process.env.BACKOFFICE_DEVICE_ACCESS_ENABLED = previous;
    }
  }));

test('the main desk code of a point install is issued in the caller transaction and reaches its server', () =>
  fixture(async (c) => {
    const inTransaction = async (action) => {
      const db = await c.cloud.pool.connect();
      try {
        await db.query('BEGIN');
        const out = await action(db);
        await db.query('COMMIT');
        return out;
      } catch (e) {
        await db.query('ROLLBACK');
        throw e;
      } finally {
        db.release();
      }
    };
    const input = {
      branch: c.branch,
      organizationId: c.org,
      edgeDeviceId: c.device,
      managerId: c.manager.actor_id,
      requestId: randomUUID(),
    };
    // Another edge id than the active one of the point: nothing is written.
    await assert.rejects(
      inTransaction((db) => issueInstallDesk(db, { ...input, edgeDeviceId: randomUUID() })),
      { code: 'EDGE_UNAVAILABLE' },
    );
    assert.equal(
      (await c.cloud.pool.query('SELECT count(*) FROM cloud_device_commands')).rows[0].count,
      '0',
    );
    const issued = await inTransaction((db) => issueInstallDesk(db, input));
    assert.match(issued.code, /^([a-f0-9]{4}-){7}[a-f0-9]{4}$/);
    const capabilities = (
      await c.cloud.pool.query(
        'SELECT capabilities FROM device_access_edge_capabilities WHERE edge_device_id=$1',
        [c.device],
      )
    ).rows[0].capabilities;
    assert.deepEqual(capabilities, ['pos']);
    const stored = (
      await c.cloud.pool.query('SELECT * FROM cloud_device_commands WHERE id=$1', [
        issued.command_id,
      ])
    ).rows[0];
    assert.equal(stored.code_hash, hashDeviceCode(issued.code.replaceAll('-', '')));
    assert.equal(stored.actor_id, c.manager.actor_id);
    assert.ok(!JSON.stringify(stored).includes(issued.code));
    const pull = await exchangeDeviceAccess(c.cloud.pool, c.auth, {
      protocolVersion: 1,
      receipts: [],
      capabilities: ['pos'],
    });
    const cmd = pull.commands.find((x) => x.commandId === issued.command_id);
    assert.deepEqual(
      { mode: cmd.mode, name: cmd.name, action: cmd.action, terminalId: cmd.terminalId },
      { mode: 'pos', name: 'Касса 1', action: 'pair', terminalId: issued.device_id },
    );
    const row = (await c.registry.read(c.manager.token, c.branch)).devices.find(
      (d) => d.id === issued.device_id,
    );
    assert.equal(row.kind, 'pos');
  }));

test('enrolled iPad inventory reads only identity/state and never rotates its credentials', () =>
  fixture(async (c) => {
    const id = randomUUID(),
      hash = randomBytes(32).toString('hex');
    await c.cloud.pool.query(
      'INSERT INTO kiosk_devices(id,organization_id,branch_id,token_hash) VALUES($1,$2,$3,$4)',
      [id, c.org, c.branch, hash],
    );
    const list = await c.registry.read(c.manager.token, c.branch),
      row = list.devices.find((d) => d.id === id);
    assert.equal(row.kind, 'kiosk');
    assert.equal(row.status, 'active');
    assert.ok(!JSON.stringify(list).includes(hash));
    await assert.rejects(
      c.registry.revoke(c.manager.token, c.branch, {
        request_id: randomUUID(),
        reason: 'Synthetic refusal',
        device_id: id,
        confirm_name: row.name,
      }),
      { code: 'NOT_FOUND' },
    );
    assert.equal(
      (await c.cloud.pool.query('SELECT token_hash FROM kiosk_devices WHERE id=$1', [id])).rows[0]
        .token_hash,
      hash,
    );
  }));
