// «Справочники кассы» (owner 04.12.2026, stage 4, cloud 092; docs/operations/
// backoffice-register-settings.md): payment types, removal reasons and cash types published as
// immutable versions in the back office, pulled by the cashier edge and answered with a receipt,
// and the «со списанием» flag of the applied version deciding the nightly act of dish removals.
// Unit tests of the starter set, the refusals, the grants and the owner tool, then PostgreSQL.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RegisterSettingsPullResponseSchema, RegisterSettingsSchema } from '@pickchick/contracts';
import { hashJson, provisionDevice } from '@pickchick/menu-sync';
import { withSyncDatabases } from '../../../tests/helpers/sync.mjs';
import {
  Backoffice,
  BackofficeError,
  BackofficeErrorReasonSchema,
  RegisterSettingsRequest,
  appliedRegisterLabels,
  mergeRegisterSettingsLabels,
  posOrderCard,
  pullRegisterSettings,
  readPosDay,
  readSalesReport,
  recordRegisterSettingsReceipt,
  registerSettingsStarter,
  removalWritesOff,
} from '../dist/index.js';
import {
  REGISTER_SETTINGS_RELATIONS,
  registerSettingsGrants,
  registerSettingsPrivileges,
} from '../../../infra/staging/register-settings-grants.mjs';
import {
  MIGRATION_092,
  migrateRegisterSettings,
  parseArguments,
} from '../../../infra/staging/register-settings-owner.mjs';
import { applyIikoExport, prepareIikoExport } from '../../../infra/staging/nomenclature-owner.mjs';
import { applyStores } from '../../../infra/staging/store-documents-owner.mjs';
import { I, syntheticIikoExport } from './nomenclature-fixture.mjs';
import { kitchen, people, posSale, publishMenuFixture } from './consumption-fixture.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../../db/cloud/migrations/', import.meta.url));
const KITCHEN = '00000000-0000-4000-8000-0000000000f1';
const refused = (code, reason, path) => (e) =>
  e instanceof BackofficeError &&
  e.code === code &&
  (reason === undefined || e.reason === reason) &&
  (path === undefined || e.path === path);
const request = (command, reason = 'Синтетические справочники кассы') => ({
  request_id: randomUUID(),
  reason,
  command,
});
const publish = (lists) => ({ type: 'register_settings_publish', ...lists });
const clone = (v) => JSON.parse(JSON.stringify(v));

// ------------------------------------------------------------------------------- unit ----

test('starter set: the eight methods off, the six reasons with write-off, the iiko cash types', () => {
  const s = registerSettingsStarter();
  assert.deepEqual(
    s.payment_types.map((p) => [p.code, p.name, p.enabled, p.fiscal_policy]),
    [
      ['cash', 'Наличные', false, 'manual_webkassa'],
      ['kaspi_terminal', 'Kaspi терминал', false, 'manual_webkassa'],
      ['kaspi_manual', 'Kaspi вручную', false, 'manual_webkassa'],
      ['chocofood', 'ChocoFood', false, 'not_required'],
      ['aggregator_yandex_eda', 'Яндекс Еда', false, 'not_required'],
      ['aggregator_glovo', 'Glovo', false, 'not_required'],
      ['staff_meal', 'Питание персонала', false, 'not_required'],
      ['marketing', 'Маркетинг', false, 'not_required'],
    ],
  );
  assert.deepEqual(
    s.removal_reasons.map((r) => [r.code, r.writeoff, r.active]),
    [
      'guest_changed_mind',
      'wrong_order',
      'quality',
      'aggregator_cancelled',
      'cashier_error',
      'other',
    ].map((code) => [code, true, true]),
  );
  assert.deepEqual(
    s.cash_types.map((t) => [t.name, t.direction, t.account]),
    [
      ['Внесение', 'in', null],
      ['Подотчёт', 'out', null],
      ['Инкассация', 'out', null],
      ['Аванс поставщику', 'out', null],
    ],
  );
  // The starter set is a valid version once the server fills its identity.
  const full = {
    schema_version: 1,
    settings_id: randomUUID(),
    branch_id: randomUUID(),
    version: 1,
    published_at: new Date().toISOString(),
    ...s,
  };
  assert.equal(RegisterSettingsSchema.safeParse(full).success, true);
});

test('register_settings_publish: envelope, reasons of the refusals, the write-off rule', () => {
  const ok = request(publish(registerSettingsStarter()));
  assert.equal(RegisterSettingsRequest.safeParse(ok).success, true);
  for (const bad of [
    { ...ok, command: { ...ok.command, extra: 1 } },
    { ...ok, reason: 'no' },
    { ...ok, command: { ...ok.command, payment_types: 'cash' } },
  ])
    assert.equal(RegisterSettingsRequest.safeParse(bad).success, false);
  for (const reason of [
    'REGISTER_SETTINGS_INVALID',
    'REGISTER_REASON_BUILTIN_MISSING',
    'REGISTER_NO_ACTIVE_REASON',
  ])
    assert.equal(BackofficeErrorReasonSchema.safeParse(reason).success, true, reason);
  // No applied version, or no recorded reason: written off as before 092.
  assert.equal(removalWritesOff(null, ['quality']), true);
  const v = new Map([
    ['quality', false],
    ['spill', true],
  ]);
  assert.equal(removalWritesOff(v, []), true);
  assert.equal(removalWritesOff(v, ['quality']), false);
  assert.equal(removalWritesOff(v, ['quality', 'spill']), true);
  assert.equal(removalWritesOff(v, ['removed_later']), true);
});

test('grants: on = SELECT, write = INSERT and the delivery/edge columns, off = nothing', () => {
  assert.deepEqual(registerSettingsPrivileges({ enabled: false }), {});
  assert.deepEqual(registerSettingsPrivileges({ enabled: true }).bo_register_settings, {
    table: ['SELECT'],
    columns: [],
  });
  const write = registerSettingsPrivileges({ enabled: true, write: true });
  assert.deepEqual(write.bo_register_settings, { table: ['SELECT', 'INSERT'], columns: [] });
  assert.deepEqual(write.bo_register_settings_deliveries.columns, [
    'device_id',
    'last_delivered_at',
    'deliveries',
  ]);
  assert.throws(() => registerSettingsPrivileges({ enabled: false, write: true }));
  assert.throws(() => registerSettingsGrants('Bad-Role', { enabled: true }));
  const sql = registerSettingsGrants('pickchick_app', { enabled: true, write: true });
  for (const name of REGISTER_SETTINGS_RELATIONS)
    assert.match(sql, new RegExp(`REVOKE ALL ON "public"."${name}" FROM "pickchick_app"`));
  assert.match(
    sql,
    /GRANT UPDATE\(device_id,active_settings_id,active_version,observed_at\) ON "public"."bo_register_settings_edge_state"/,
  );
  assert.doesNotMatch(registerSettingsGrants('pickchick_app', { enabled: false }), /GRANT/);
  assert.deepEqual(parseArguments(['grants', 'write']), {
    command: 'grants',
    enabled: true,
    write: true,
  });
  assert.throws(() => parseArguments(['grants']));
  assert.throws(() => parseArguments(['deploy-092', '--force']));
});

function ledger(upTo, missing = []) {
  const rows = readdirSync(MIGRATIONS)
    .filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n) && n < upTo && !missing.includes(n))
    .sort()
    .map((version) => ({
      version,
      scope: 'cloud',
      checksum: createHash('sha256')
        .update(readFileSync(MIGRATIONS + version, 'utf8'))
        .digest('hex'),
    }));
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      if (/^SELECT version,checksum,scope FROM schema_migrations/.test(sql)) return { rows };
      queries.push(params ? params[0] : sql.slice(0, 40));
      return { rows: [] };
    },
  };
}

test('deploy-092: only 092 pending (078/083 tolerated), 073 applied, never twice', async () => {
  const ok = ledger(MIGRATION_092);
  assert.deepEqual(await migrateRegisterSettings(ok, MIGRATIONS), [MIGRATION_092]);
  assert.deepEqual(
    ok.queries.filter((q) => /^\d{3}_/.test(q)),
    [MIGRATION_092],
  );
  const tolerated = ledger(MIGRATION_092, ['078_cloud_app_splash.sql']);
  assert.deepEqual(await migrateRegisterSettings(tolerated, MIGRATIONS), [MIGRATION_092]);
  for (const [client, error] of [
    [ledger(MIGRATION_092, ['073_cloud_pos_sales_sync.sql']), /073 is not applied/],
    [
      ledger(MIGRATION_092, ['091_cloud_backoffice_store_auto_writeoffs.sql']),
      /Unexpected pending/,
    ],
    [ledger('093'), /Already deployed/],
  ]) {
    await assert.rejects(migrateRegisterSettings(client, MIGRATIONS), error);
    assert.deepEqual(client.queries, []);
  }
});

// ------------------------------------------------------------------------- PostgreSQL ----

test('092: versions are immutable, the payload is checked, reason codes take the mask', () =>
  withSyncDatabases(async (c) => {
    const constraint = (
      await c.cloud.pool.query(
        `SELECT conname FROM pg_constraint WHERE conrelid='cloud_pos_refunds'::regclass
         AND contype='c' AND pg_get_constraintdef(oid) LIKE '%reason_code%'`,
      )
    ).rows.map((r) => r.conname);
    assert.deepEqual(constraint, ['cloud_pos_refunds_reason_code_mask_check']);
    const manager = (await people(c)).manager;
    const id = randomUUID();
    const insert = (payload, version = 1) =>
      c.cloud.pool.query(
        `INSERT INTO bo_register_settings(id,branch_id,organization_id,version,schema_version,payload,checksum,actor_id)
         VALUES($1,$2,$3,$4,1,$5,$6,$7)`,
        [id, c.branch, c.org, version, payload, 'a'.repeat(64), manager.actor_id],
      );
    const payload = {
      schema_version: 1,
      settings_id: id,
      branch_id: c.branch,
      version: 1,
      published_at: new Date().toISOString(),
      ...registerSettingsStarter(),
    };
    await assert.rejects(insert({ ...payload, version: 2 }), { code: '23514' });
    await assert.rejects(insert({ ...payload, payment_types: payload.payment_types.slice(1) }), {
      code: '23514',
    });
    await insert(payload);
    await assert.rejects(
      c.cloud.pool.query('UPDATE bo_register_settings SET created_at=now() WHERE id=$1', [id]),
    );
    await assert.rejects(c.cloud.pool.query('DELETE FROM bo_register_settings WHERE id=$1', [id]));
  }));

test('справочники кассы: read, publish, no-op, refusals, pull, receipt, audit', () =>
  withSyncDatabases(async (c) => {
    const { manager, analyst } = await people(c);
    const bo = new Backoffice(c.cloud.pool, true, {
      rolesEnabled: true,
      registerSettingsDeliveryEnabled: true,
    });
    const read = (token = manager.token) =>
      bo.ops(token, c.branch, 'nomenclature', { register: 'settings' });
    const send = (lists, token = manager.token) =>
      bo.command(token, c.branch, request(publish(lists)));
    const identity = await provisionDevice(c.cloud.pool, c.device);
    const auth = { deviceId: identity.device_id, token: identity.token };
    const pull = async (active = null) =>
      RegisterSettingsPullResponseSchema.parse(
        await pullRegisterSettings(c.cloud.pool, auth, { active }),
      ).delivery;
    const receipt = (settings, checksum, result, reason) =>
      recordRegisterSettingsReceipt(c.cloud.pool, auth, {
        settings_id: settings.settings_id,
        branch_id: settings.branch_id,
        version: settings.version,
        checksum,
        result,
        ...(reason ? { reason } : {}),
      });

    // Capability, the right of the manager only.
    const head = await bo.read(manager.token, c.branch);
    assert.equal(head.capabilities.register_settings, true);
    assert.ok(head.permissions.includes('register.settings'));
    assert.ok(!(await bo.read(analyst.token, c.branch)).permissions.includes('register.settings'));

    // Before the first version: the starter set, nothing delivered.
    const empty = await read();
    assert.deepEqual(empty, {
      version: null,
      settings_id: null,
      published_at: null,
      starter: true,
      payload: registerSettingsStarter(),
      delivery: {
        state: 'none',
        reason: null,
        delivered_at: null,
        recorded_at: null,
        applied_version: null,
      },
      delivery_enabled: true,
      can_edit: true,
    });
    assert.equal((await read(analyst.token)).can_edit, false);
    await assert.rejects(
      bo.ops(manager.token, c.branch, 'nomenclature', { register: 'settings', x: '1' }),
      refused('INVALID_REQUEST'),
    );
    assert.equal(await pull(), null, 'nothing to deliver before the first version');

    // Refusals: the right, a wrong row with its path, the rules of the whole set.
    const lists = clone(registerSettingsStarter());
    lists.payment_types[0].enabled = true;
    lists.removal_reasons.push({
      code: 'spill',
      name: 'Пролили',
      writeoff: true,
      active: true,
      sort: 100,
    });
    await assert.rejects(send(lists, analyst.token), refused('FORBIDDEN'));
    const unnamed = clone(lists);
    unnamed.payment_types[2].name = ' ';
    await assert.rejects(
      send(unnamed),
      refused('INVALID_REQUEST', 'REGISTER_SETTINGS_INVALID', 'payment_types.2.name'),
    );
    const badCode = clone(lists);
    badCode.cash_types[1].code = 'Bad code';
    await assert.rejects(
      send(badCode),
      refused('INVALID_REQUEST', 'REGISTER_SETTINGS_INVALID', 'cash_types.1.code'),
    );
    const seven = clone(lists);
    seven.payment_types.pop();
    await assert.rejects(
      send(seven),
      refused('INVALID_REQUEST', 'REGISTER_SETTINGS_INVALID', 'payment_types'),
    );
    const twice = clone(lists);
    twice.payment_types[1].code = 'cash';
    await assert.rejects(
      send(twice),
      refused('INVALID_REQUEST', 'REGISTER_SETTINGS_INVALID', 'payment_types'),
    );
    const missing = clone(lists);
    missing.removal_reasons = missing.removal_reasons.filter((r) => r.code !== 'quality');
    await assert.rejects(
      send(missing),
      refused('INVALID_REQUEST', 'REGISTER_REASON_BUILTIN_MISSING', 'removal_reasons'),
    );
    const hidden = clone(lists);
    for (const r of hidden.removal_reasons) r.active = false;
    await assert.rejects(
      send(hidden),
      refused('INVALID_REQUEST', 'REGISTER_NO_ACTIVE_REASON', 'removal_reasons'),
    );
    assert.equal(
      Number((await c.cloud.pool.query('SELECT count(*) FROM bo_register_settings')).rows[0].count),
      0,
    );

    // Version 1; the same set again (in another order, with padded names) changes nothing.
    const first = await send(lists);
    assert.equal(first.version, 1);
    assert.equal(first.changed, true);
    const again = clone(lists);
    again.payment_types.reverse();
    again.removal_reasons[0].name = `  ${again.removal_reasons[0].name}  `;
    assert.deepEqual(await send(again), { ...first, changed: false });
    const v1 = await read();
    assert.equal(v1.version, 1);
    assert.equal(v1.settings_id, first.settings_id);
    assert.equal(v1.starter, false);
    assert.deepEqual(v1.payload, lists);
    assert.equal(v1.delivery.state, 'published');
    const audit = (
      await c.cloud.pool.query(
        `SELECT entity_id,before_value,after_value FROM bo_audit WHERE branch_id=$1
         AND action='register_settings_publish' ORDER BY created_at`,
        [c.branch],
      )
    ).rows;
    assert.equal(audit.length, 2);
    assert.equal(audit[0].entity_id, first.settings_id);
    assert.equal(audit[0].before_value, null);
    assert.deepEqual(audit[0].after_value, first);
    assert.deepEqual(audit[1].before_value, { version: 1, ...lists });

    // The edge pulls the newest version: the server filled identity and checksum.
    const d1 = await pull();
    assert.equal(d1.settings.settings_id, first.settings_id);
    assert.equal(d1.settings.branch_id, c.branch);
    assert.equal(d1.settings.version, 1);
    assert.equal(d1.checksum, hashJson(d1.settings));
    assert.deepEqual((await pull()).settings, d1.settings, 'delivered again until answered');
    const delivered = await read();
    assert.equal(delivered.delivery.state, 'delivered');
    assert.ok(delivered.delivery.delivered_at);
    assert.equal(
      (await c.cloud.pool.query('SELECT deliveries FROM bo_register_settings_deliveries')).rows[0]
        .deliveries,
      2,
    );

    // Receipt: checked against the version, recorded once, a different verdict conflicts.
    await assert.rejects(receipt(d1.settings, 'b'.repeat(64), 'applied'), { code: 'CONFLICT' });
    await assert.rejects(
      receipt({ ...d1.settings, branch_id: randomUUID() }, d1.checksum, 'applied'),
      { code: 'NOT_FOUND' },
    );
    await assert.rejects(
      recordRegisterSettingsReceipt(c.cloud.pool, auth, {
        settings_id: d1.settings.settings_id,
        branch_id: c.branch,
        version: 1,
        checksum: d1.checksum,
        result: 'applied',
        reason: 'NO_ENABLED_PAYMENT',
      }),
      { code: 'INVALID_REQUEST' },
    );
    assert.deepEqual(await receipt(d1.settings, d1.checksum, 'applied'), {
      settings_id: first.settings_id,
      recorded: true,
    });
    assert.deepEqual(await receipt(d1.settings, d1.checksum, 'applied'), {
      settings_id: first.settings_id,
      recorded: true,
    });
    await assert.rejects(receipt(d1.settings, d1.checksum, 'rejected', 'INVALID_SETTINGS'), {
      code: 'CONFLICT',
    });
    const applied = await read();
    assert.equal(applied.delivery.state, 'applied');
    assert.equal(applied.delivery.applied_version, 1);
    assert.ok(applied.delivery.recorded_at);
    assert.equal(
      await pull({ settings_id: first.settings_id, version: 1 }),
      null,
      'an answered version is never offered again',
    );
    assert.deepEqual(
      (
        await c.cloud.pool.query(
          'SELECT active_settings_id,active_version FROM bo_register_settings_edge_state WHERE branch_id=$1',
          [c.branch],
        )
      ).rows[0],
      { active_settings_id: first.settings_id, active_version: 1 },
    );

    // A changed set is version 2; the edge rejects it: the state says why, v1 stays applied.
    const second = clone(lists);
    second.payment_types[0].enabled = false;
    const v2 = await send(second);
    assert.deepEqual([v2.version, v2.changed], [2, true]);
    const d2 = await pull({ settings_id: first.settings_id, version: 1 });
    assert.equal(d2.settings.version, 2);
    await receipt(d2.settings, d2.checksum, 'rejected', 'NO_ENABLED_PAYMENT');
    const rejected = await read();
    assert.equal(rejected.version, 2);
    assert.deepEqual(
      [rejected.delivery.state, rejected.delivery.reason, rejected.delivery.applied_version],
      ['rejected', 'NO_ENABLED_PAYMENT', 1],
    );
    // The same set after a rejection is a new version (the edge may accept it now).
    const v3 = await send(second);
    assert.deepEqual([v3.version, v3.changed], [3, true]);
    // An edge restored to an older state that reports version 7 lifts the next version above it.
    await pull({ settings_id: randomUUID(), version: 7 });
    const v8 = await send(lists);
    assert.equal(v8.version, 8);
  }));

test('справочники кассы: not installed or not granted = no capability, NOT_READY', () =>
  withSyncDatabases(async (c) => {
    const { manager } = await people(c);
    const bo = new Backoffice(c.cloud.pool, true, { rolesEnabled: true, calculatorEnabled: true });
    // Both flags off: no key and the command is unknown, whatever 092 says.
    const off = new Backoffice(c.cloud.pool, true, { rolesEnabled: true });
    assert.equal(
      (await off.read(manager.token, c.branch)).capabilities.register_settings,
      undefined,
    );
    assert.ok(!(await off.read(manager.token, c.branch)).permissions.includes('register.settings'));
    await assert.rejects(
      off.command(manager.token, c.branch, request(publish(registerSettingsStarter()))),
      (e) => e instanceof BackofficeError && e.code === 'INVALID_REQUEST' && e.reason === undefined,
    );
    const role = `regset_${randomUUID().slice(0, 8)}`;
    const db = await c.cloud.pool.connect();
    try {
      await db.query(`CREATE ROLE ${role}`);
      await db.query(`GRANT USAGE ON SCHEMA ${c.cloud.schema} TO ${role}`);
      await db.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${c.cloud.schema} TO ${role}`);
      await db.query(`REVOKE ALL ON ${REGISTER_SETTINGS_RELATIONS.join(',')} FROM ${role}`);
      await db.query('BEGIN');
      await db.query(`SET LOCAL ROLE ${role}`);
      const { registerSettingsReady, registerSettingsWritable } = await import('../dist/index.js');
      assert.equal(await registerSettingsReady(db), false);
      await db.query('RESET ROLE');
      await db.query(registerSettingsGrants(role, { enabled: true }, c.cloud.schema));
      await db.query(`SET LOCAL ROLE ${role}`);
      assert.equal(await registerSettingsReady(db), true);
      assert.equal(await registerSettingsWritable(db), false);
      await db.query('RESET ROLE');
      await db.query(registerSettingsGrants(role, { enabled: true, write: true }, c.cloud.schema));
      await db.query(`SET LOCAL ROLE ${role}`);
      assert.equal(await registerSettingsWritable(db), true);
      await db.query('ROLLBACK');
    } finally {
      await db.query('ROLLBACK').catch(() => {});
      await db.query(`DROP OWNED BY ${role}`).catch(() => {});
      await db.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
      db.release();
    }
    // Without 092 (dropped here) the key is absent and the read is NOT_READY.
    await c.cloud.pool.query('DROP TABLE bo_register_settings_edge_state');
    assert.equal(
      (await bo.read(manager.token, c.branch)).capabilities.register_settings,
      undefined,
    );
    await assert.rejects(
      bo.ops(manager.token, c.branch, 'nomenclature', { register: 'settings' }),
      refused('NOT_READY'),
    );
    await assert.rejects(
      bo.command(manager.token, c.branch, request(publish(registerSettingsStarter()))),
      refused('NOT_READY'),
    );
  }));

// ----------------------------------------------------------- the act of dish removals ----

async function inTransaction(c, run) {
  const client = await c.cloud.pool.connect();
  try {
    await client.query('BEGIN');
    const out = await run(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
const day = (offset) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(
    new Date(Date.now() + offset * 86_400_000),
  );
const at = (d, time) => `${d}T${time}:00+05:00`;
/** A void of the cashier with its reason (cloud073 row, as the posSales receiver writes it). */
const voidRow = (c, order, code, when) =>
  c.cloud.pool.query(
    `INSERT INTO cloud_pos_refunds(refund_id,order_id,branch_id,kind,amount_minor,reason_code,reason,
      staff_id,approved_by_staff_id,approval_id,terminal_id,shift_id,created_at)
     VALUES($1,$2,$3,'void',100000,$4,'Синтетическая отмена',$5,$6,$7,$8,$9,$10)`,
    [
      randomUUID(),
      order,
      c.branch,
      code,
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      when,
    ],
  );

test('акт удаления блюд: only reasons «со списанием» of the version the edge applied', () =>
  withSyncDatabases(async (c) => {
    const input = syntheticIikoExport();
    await inTransaction(c, (client) =>
      applyIikoExport(client, c.org, prepareIikoExport(input), {
        sha256: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
      }),
    );
    await inTransaction(c, (client) => applyStores(client, c.branch, KITCHEN));
    const { manager } = await people(c);
    const { release } = await publishMenuFixture(c);
    await c.cloud.pool.query(
      `INSERT INTO bo_menu_dish_links(branch_id,organization_id,catalog_key,channel,item_id,source)
       VALUES($1,$2,'burger','hall',$3,'import')`,
      [c.branch, c.org, I.burger],
    );
    const bo = new Backoffice(c.cloud.pool, true, {
      stockV2Enabled: true,
      rolesEnabled: true,
      calculatorEnabled: true,
    });
    const identity = await provisionDevice(c.cloud.pool, c.device);
    const auth = { deviceId: identity.device_id, token: identity.token };
    const d = day(-1);
    // A sale, two burgers voided after the kitchen started (a built-in and a custom reason), one
    // voided before it, and one cancelled after the start without any reason row.
    await posSale(c, release, { at: at(d, '12:00'), number: 1, lines: [['burger', 1]] });
    const quality = await posSale(c, release, {
      at: at(d, '13:00'),
      number: 2,
      lines: [['burger', 1]],
      voided: at(d, '13:10'),
    });
    await kitchen(c, quality, 'in_production');
    await voidRow(c, quality, 'quality', at(d, '13:10'));
    const spill = await posSale(c, release, {
      at: at(d, '14:00'),
      number: 3,
      lines: [['burger', 1]],
      voided: at(d, '14:10'),
    });
    await kitchen(c, spill, 'ready');
    await voidRow(c, spill, 'spill', at(d, '14:10'));
    const early = await posSale(c, release, {
      at: at(d, '15:00'),
      number: 4,
      lines: [['burger', 1]],
      voided: at(d, '15:01'),
    });
    await voidRow(c, early, 'spill', at(d, '15:01'));
    const silent = await posSale(c, release, {
      at: at(d, '16:00'),
      number: 5,
      lines: [['burger', 1]],
      voided: at(d, '16:10'),
    });
    await kitchen(c, silent, 'in_production');

    const post = () =>
      bo.command(
        manager.token,
        c.branch,
        request({ type: 'store_sales_act_post', day: d }, 'Синтетический акт дня'),
      );
    const removal = (result) =>
      result.documents.find((x) => x.document_type === 'writeoff' && x.account === 'dish_removal');
    const removedOrders = async () =>
      (await bo.ops(manager.token, c.branch, 'nomenclature', { realization: d })).orders;
    const fillet = async (id) =>
      (
        await bo.ops(manager.token, c.branch, 'nomenclature', { store: 'document', id })
      ).document.lines.find((l) => l.item_id === I.fillet)?.amount;

    // No version applied: every removal after the start is written off (three burgers).
    const before = await post();
    assert.equal(removal(before).status, 'processed');
    assert.equal(await fillet(removal(before).id), '0.36');
    assert.equal((await removedOrders()).excluded, 1);

    // A version where «Качество блюда» is without write-off: published only, nothing changes.
    const lists = clone(registerSettingsStarter());
    lists.payment_types[0].enabled = true;
    lists.removal_reasons.find((r) => r.code === 'quality').writeoff = false;
    lists.removal_reasons.push({
      code: 'spill',
      name: 'Пролили',
      writeoff: true,
      active: true,
      sort: 100,
    });
    await bo.command(manager.token, c.branch, request(publish(lists)));
    assert.equal(removal(await post()).action, 'unchanged');

    // The edge applies it: the «quality» burger leaves the act, «spill» and the silent one stay.
    const d1 = (await pullRegisterSettings(c.cloud.pool, auth, { active: null })).delivery;
    await recordRegisterSettingsReceipt(c.cloud.pool, auth, {
      settings_id: d1.settings.settings_id,
      branch_id: c.branch,
      version: 1,
      checksum: d1.checksum,
      result: 'applied',
    });
    const applied = await post();
    assert.equal(removal(applied).action, 'updated');
    assert.equal(await fillet(removal(applied).id), '0.24');
    assert.equal((await removedOrders()).excluded, 2);

    // A newer version the edge rejected does not count: «spill» without write-off is ignored.
    const next = clone(lists);
    next.removal_reasons.find((r) => r.code === 'spill').writeoff = false;
    await bo.command(manager.token, c.branch, request(publish(next)));
    const d2 = (
      await pullRegisterSettings(c.cloud.pool, auth, {
        active: { settings_id: d1.settings.settings_id, version: 1 },
      })
    ).delivery;
    await recordRegisterSettingsReceipt(c.cloud.pool, auth, {
      settings_id: d2.settings.settings_id,
      branch_id: c.branch,
      version: 2,
      checksum: d2.checksum,
      result: 'rejected',
      reason: 'INVALID_SETTINGS',
    });
    assert.equal(removal(await post()).action, 'unchanged');
  }));

test('mergeRegisterSettingsLabels: newest applied wins while earlier versions keep historical reasons', () => {
  const merged = mergeRegisterSettingsLabels([
    {
      payment_types: [
        { code: 'kaspi_terminal', name: 'Kaspi QR' },
        { code: 'cash', name: ' Наличные ' },
      ],
      removal_reasons: [{ code: 'prolil_gost', name: 'Пролил гость' }],
    },
    {
      payment_types: [{ code: 'kaspi_terminal', name: 'Kaspi Smart POS' }],
      removal_reasons: [{ code: 'quality', name: 'Качество блюда (кухня)' }],
    },
  ]);
  assert.deepEqual(merged, {
    payment_types: { kaspi_terminal: 'Kaspi Smart POS', cash: 'Наличные' },
    removal_reasons: { prolil_gost: 'Пролил гость', quality: 'Качество блюда (кухня)' },
  });
});

test('sales-report, pos-day and posOrderCard expose applied register_labels and ignore unapplied/rejected versions', () =>
  withSyncDatabases(async (c) => {
    const { manager } = await people(c);
    const { release } = await publishMenuFixture(c);
    const bo = new Backoffice(c.cloud.pool, true, {
      rolesEnabled: true,
      calculatorEnabled: true,
    });
    const identity = await provisionDevice(c.cloud.pool, c.device);
    const auth = { deviceId: identity.device_id, token: identity.token };
    const d = '2026-11-20';
    const orderId = await posSale(c, release, {
      at: at(d, '12:00'),
      number: 11,
      lines: [['burger', 1]],
      voided: at(d, '12:05'),
    });
    await voidRow(c, orderId, 'prolil_gost', at(d, '12:05'));
    const now = new Date(`${d}T18:00:00+05:00`);

    // Before any applied version: empty maps.
    assert.deepEqual(await appliedRegisterLabels(c.cloud.pool, c.branch), {
      payment_types: {},
      removal_reasons: {},
    });

    // Version 1 published only (not yet applied on edge): still empty.
    const v1 = clone(registerSettingsStarter());
    v1.payment_types.find((p) => p.code === 'kaspi_terminal').name = 'Kaspi QR/Карта';
    v1.payment_types.find((p) => p.code === 'kaspi_terminal').enabled = true;
    v1.removal_reasons.push({
      code: 'prolil_gost',
      name: 'Пролил гость',
      writeoff: true,
      active: true,
      sort: 100,
    });
    await bo.command(manager.token, c.branch, request(publish(v1)));
    assert.deepEqual(await appliedRegisterLabels(c.cloud.pool, c.branch), {
      payment_types: {},
      removal_reasons: {},
    });

    // Edge applies v1: sales-report, pos-day and posOrderCard receive the custom names.
    const d1 = (await pullRegisterSettings(c.cloud.pool, auth, { active: null })).delivery;
    await recordRegisterSettingsReceipt(c.cloud.pool, auth, {
      settings_id: d1.settings.settings_id,
      branch_id: c.branch,
      version: 1,
      checksum: d1.checksum,
      result: 'applied',
    });
    const sales = await readSalesReport(
      c.cloud.pool,
      c.branch,
      { start_date: d, end_date: d },
      now,
    );
    assert.equal(sales.register_labels.payment_types.kaspi_terminal, 'Kaspi QR/Карта');
    assert.equal(sales.register_labels.removal_reasons.prolil_gost, 'Пролил гость');
    assert.equal(sales.refunds[0].reason_code, 'prolil_gost');

    const pos = await readPosDay(c.cloud.pool, c.branch, { date: d }, now);
    assert.equal(pos.register_labels.payment_types.kaspi_terminal, 'Kaspi QR/Карта');
    assert.equal(pos.register_labels.removal_reasons.prolil_gost, 'Пролил гость');

    const card = await posOrderCard(c.cloud.pool, c.branch, orderId, false);
    assert.equal(card.pos_register_labels.payment_types.kaspi_terminal, 'Kaspi QR/Карта');
    assert.equal(card.pos_register_labels.removal_reasons.prolil_gost, 'Пролил гость');

    // Version 2 rejected by edge: its renamed cash method must NOT appear.
    const v2 = clone(v1);
    v2.payment_types.find((p) => p.code === 'cash').name = 'Неприменённый нал';
    await bo.command(manager.token, c.branch, request(publish(v2)));
    const d2 = (
      await pullRegisterSettings(c.cloud.pool, auth, {
        active: { settings_id: d1.settings.settings_id, version: 1 },
      })
    ).delivery;
    await recordRegisterSettingsReceipt(c.cloud.pool, auth, {
      settings_id: d2.settings.settings_id,
      branch_id: c.branch,
      version: 2,
      checksum: d2.checksum,
      result: 'rejected',
      reason: 'INVALID_SETTINGS',
    });
    const afterReject = await appliedRegisterLabels(c.cloud.pool, c.branch);
    assert.equal(afterReject.payment_types.cash, 'Наличные');

    // Version 3 applied: renames kaspi_terminal and hides prolil_gost; historical reason keeps its name.
    const v3 = clone(v1);
    v3.payment_types.find((p) => p.code === 'kaspi_terminal').name = 'Kaspi Smart POS';
    v3.removal_reasons.find((r) => r.code === 'prolil_gost').active = false;
    await bo.command(manager.token, c.branch, request(publish(v3)));
    const d3 = (
      await pullRegisterSettings(c.cloud.pool, auth, {
        active: { settings_id: d1.settings.settings_id, version: 1 },
      })
    ).delivery;
    await recordRegisterSettingsReceipt(c.cloud.pool, auth, {
      settings_id: d3.settings.settings_id,
      branch_id: c.branch,
      version: 3,
      checksum: d3.checksum,
      result: 'applied',
    });
    const afterV3 = await appliedRegisterLabels(c.cloud.pool, c.branch);
    assert.equal(afterV3.payment_types.kaspi_terminal, 'Kaspi Smart POS');
    assert.equal(afterV3.removal_reasons.prolil_gost, 'Пролил гость');
  }));
