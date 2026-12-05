// «Wolt на кассе» (owner 05.12.2026, stage «Доставка»; docs/operations/backoffice-wolt.md): cloud
// 096 widens the 073 CHECKs (channel wolt, tender aggregator_wolt) and lets a register settings
// version be schema 3 (the ninth method aggregator_wolt, discounts of the channel wolt). An edge
// before 034 never receives either: it gets the schema 2 or schema 1 form, chosen by `accepts`.
// The owner tool deploys 096 on an exact ledger. Every name, number and amount is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RegisterSettingsAnyPullResponseSchema,
  RegisterSettingsPullResponseSchema,
  RegisterSettingsSchema,
  RegisterSettingsV2Schema,
  RegisterSettingsV3Schema,
} from '@pickchick/contracts';
import { hashJson, provisionDevice } from '@pickchick/menu-sync';
import { withSyncDatabases } from '../../../tests/helpers/sync.mjs';
import {
  Backoffice,
  BackofficeError,
  pullRegisterSettings,
  recordRegisterSettingsReceipt,
  registerSettingsStarter,
  registerSettingsV1Form,
  registerSettingsV2Form,
  withWoltPaymentType,
} from '../dist/index.js';
import {
  MIGRATION_096,
  WOLT_096_RELATIONS,
  deployWolt,
  migrateWolt,
  parseArguments,
} from '../../../infra/staging/wolt-owner.mjs';
import { people } from './consumption-fixture.mjs';
import { publishDiscountCatalog } from './discounts-fixture.mjs';
import { withCloud095, withCloudBefore } from './wolt-fixture.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../../db/cloud/migrations/', import.meta.url));
const sha = (text) => createHash('sha256').update(text).digest('hex');
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];
const ON = Object.freeze({
  rolesEnabled: true,
  discountsEnabled: true,
  registerSettingsDeliveryEnabled: true,
});
const refused = (code, reason, path) => (e) =>
  e instanceof BackofficeError &&
  e.code === code &&
  (reason === undefined || e.reason === reason) &&
  (path === undefined || e.path === path);
const request = (command, reason = 'Синтетический Wolt на кассе') => ({
  request_id: randomUUID(),
  reason,
  command,
});
const publish = (lists) => ({ type: 'register_settings_publish', ...lists });
const clone = (v) => JSON.parse(JSON.stringify(v));
const codes = (types) => types.map((t) => t.code);

// ------------------------------------------------------------------------------- unit ----

test('owner tool: inspect-096 and deploy-096 only, no arguments', () => {
  assert.equal(MIGRATION_096, '096_cloud_wolt_channel.sql');
  assert.deepEqual(parseArguments(['deploy-096']), { command: 'deploy-096' });
  assert.deepEqual(parseArguments(['inspect-096']), { command: 'inspect-096' });
  for (const argv of [[], ['deploy-096', '--force'], ['deploy-095'], ['grants', 'on']])
    assert.throws(() => parseArguments(argv), JSON.stringify(argv));
});

/** A stub owner connection whose ledger holds every migration below `upTo` but `missing`. */
async function ledger(upTo, missing = []) {
  const names = (await readdir(MIGRATIONS)).filter(
    (n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n) && n < upTo && !missing.includes(n),
  );
  const rows = [];
  for (const version of names.sort())
    rows.push({
      version,
      scope: 'cloud',
      checksum: sha(await readFile(join(MIGRATIONS, version), 'utf8')),
    });
  const queries = [];
  return {
    rows,
    queries,
    async query(sql, params) {
      if (/^SELECT version,checksum,scope FROM schema_migrations/.test(sql)) return { rows };
      if (/^SELECT count\(\*\)::bigint n FROM /.test(sql)) return { rows: [{ n: '7' }] };
      queries.push(params ? params[0] : sql.slice(0, 40));
      return { rows: [] };
    },
  };
}

test('deploy-096: 095 applied, only 096 pending (078/083 tolerated), never twice, ledger exact', async () => {
  const ok = await ledger(MIGRATION_096);
  assert.deepEqual(await migrateWolt(ok, MIGRATIONS), [MIGRATION_096]);
  assert.deepEqual(
    ok.queries.filter((q) => /^\d{3}_/.test(q)),
    [MIGRATION_096],
  );
  for (const tolerated of ['078_cloud_app_splash.sql', '083_cloud_webkassa_receipts.sql']) {
    const client = await ledger(MIGRATION_096, [tolerated]);
    assert.deepEqual(await migrateWolt(client, MIGRATIONS), [MIGRATION_096]);
  }
  // deploy counts the covered rows before and after; no grant statement follows the ledger row.
  const deployed = await ledger(MIGRATION_096);
  assert.deepEqual(await deployWolt(deployed, MIGRATIONS, { inspect: true }), {
    inspect: true,
    applied: [MIGRATION_096],
    rows: Object.fromEntries(WOLT_096_RELATIONS.map((relation) => [relation, 7])),
  });
  assert.equal(deployed.queries.at(-1), MIGRATION_096);
  assert.equal(
    deployed.queries.some((q) => /GRANT|REVOKE|\$bo_/.test(q)),
    false,
  );
  for (const [client, error] of [
    [
      await ledger(MIGRATION_096, ['095_cloud_backoffice_cash_shift_acceptances.sql']),
      /095 is not applied/,
    ],
    [await ledger(MIGRATION_096, ['094_cloud_backoffice_pos_discounts.sql']), /Unexpected pending/],
    [await ledger('097'), /Already deployed/],
  ]) {
    await assert.rejects(migrateWolt(client, MIGRATIONS), error);
    assert.deepEqual(client.queries, []);
  }
  // A changed applied file stops everything.
  const changed = await ledger(MIGRATION_096);
  changed.rows[changed.rows.length - 1].checksum = 'f'.repeat(64);
  await assert.rejects(migrateWolt(changed, MIGRATIONS), /Changed migration/);
  assert.deepEqual(changed.queries, []);
});

test('register settings forms: schema 3 loses only Wolt for 032, and discounts too for 031', () => {
  const lists = withWoltPaymentType(registerSettingsStarter());
  assert.deepEqual(codes(lists.payment_types).at(-1), 'aggregator_wolt');
  assert.deepEqual(lists.payment_types.at(-1), {
    code: 'aggregator_wolt',
    name: 'Wolt',
    enabled: false,
    fiscal_policy: 'not_required',
    sort: 80,
  });
  // A set that has it stays the same object; the 096 starter has it after Glovo.
  assert.equal(withWoltPaymentType(lists), lists);
  const starter = registerSettingsStarter(true);
  assert.deepEqual(codes(starter.payment_types), [
    'cash',
    'kaspi_terminal',
    'kaspi_manual',
    'chocofood',
    'aggregator_yandex_eda',
    'aggregator_glovo',
    'aggregator_wolt',
    'staff_meal',
    'marketing',
  ]);
  assert.equal(withWoltPaymentType(starter), starter);
  const discount = (id, channels) => ({
    id,
    revision: 1,
    name: `Синтетическая ${id.slice(0, 4)}`,
    receipt_name: null,
    kind: 'percent',
    percent_bp: 1000,
    value_minor: null,
    min_order_minor: null,
    scope: { categories: [], products: [] },
    channels,
    schedule: { start_at: null, end_at: null, weekdays: ALL_DAYS, hours: [] },
    requires_manager_pin: false,
    combinable: false,
  });
  const both = randomUUID(),
    only = randomUUID();
  const v3 = RegisterSettingsV3Schema.parse({
    schema_version: 3,
    settings_id: randomUUID(),
    branch_id: randomUUID(),
    version: 4,
    published_at: '2026-12-05T06:00:00.000Z',
    ...starter,
    discounts: [discount(both, ['hall', 'wolt']), discount(only, ['wolt'])],
  });
  const v2 = registerSettingsV2Form(v3);
  assert.deepEqual(Object.keys(v2), Object.keys(v3), 'every key in its place');
  assert.equal(v2.schema_version, 2);
  assert.deepEqual(
    codes(v2.payment_types),
    codes(starter.payment_types).filter((c) => c !== 'aggregator_wolt'),
  );
  assert.deepEqual(
    v2.discounts.map((d) => [d.id, d.channels]),
    [[both, ['hall']]],
  );
  assert.equal(RegisterSettingsV2Schema.safeParse(v2).success, true);
  assert.equal(/wolt/.test(JSON.stringify(v2)), false);
  const v1 = registerSettingsV1Form(v3);
  assert.equal(v1.schema_version, 1);
  assert.equal('discounts' in v1, false);
  assert.equal(RegisterSettingsSchema.safeParse(v1).success, true);
  assert.equal(/wolt/.test(JSON.stringify(v1)), false);
  // Schema 1 and 2 versions are their own schema 2 form; the contract keeps Wolt out of them.
  assert.equal(registerSettingsV2Form(v2), v2);
  assert.equal(registerSettingsV2Form(v1), v1);
  assert.equal(RegisterSettingsV2Schema.safeParse({ ...v3, schema_version: 2 }).success, false);
  assert.equal(
    RegisterSettingsV3Schema.safeParse({ ...v2, schema_version: 3, discounts: [] }).success,
    false,
  );
});

// ------------------------------------------------------------------------- PostgreSQL ----

/** A cashier sale of `channel` paid by `method`, with a refund of 1 000 ₸ (073 projections). */
async function sale(db, c, channel, method) {
  const order = randomUUID(),
    tender = randomUUID(),
    refund = randomUUID(),
    staff = randomUUID();
  const hall = channel === 'hall';
  await db.query(
    `INSERT INTO cloud_pos_sales(order_id,branch_id,device_id,shift_id,terminal_id,cashier_staff_id,
      display_number,sold_at,business_date,sales_channel,service_mode,revenue_kind,external_order_ref,
      subtotal_minor,total_minor,release_id,menu_version,lines,last_sequence)
     VALUES($1,$2,$3,$4,$4,$4,7,'2026-12-05T12:00:00+05:00','2026-12-05',$5,$6,'revenue',$7,350000,
      350000,$4,1,'[]',$8)`,
    [
      order,
      c.branch,
      c.device,
      staff,
      channel,
      hall ? 'dine_in' : 'takeaway',
      hall ? null : 'SYN-WOLT-1',
      Math.floor(Math.random() * 1e9) + 1,
    ],
  );
  await db.query(
    `INSERT INTO cloud_pos_tenders(tender_id,order_id,branch_id,method,amount_minor,confirmation,created_at)
     VALUES($1,$2,$3,$4,350000,$5,'2026-12-05T12:00:00+05:00')`,
    [tender, order, c.branch, method, method === 'cash' ? 'drawer' : 'aggregator_attested'],
  );
  await db.query(
    `INSERT INTO cloud_pos_refunds(refund_id,order_id,branch_id,kind,amount_minor,reason_code,reason,
      staff_id,approved_by_staff_id,shift_id,created_at)
     VALUES($1,$2,$3,'refund',100000,'aggregator_cancelled','Синтетическая отмена',$4,$4,$4,
      '2026-12-05T13:00:00+05:00')`,
    [refund, order, c.branch, staff],
  );
  await db.query(
    `INSERT INTO cloud_pos_refund_tenders(refund_id,tender_id,order_id,branch_id,method,amount_minor)
     VALUES($1,$2,$3,$4,$5,100000)`,
    [refund, tender, order, c.branch, method],
  );
  return order;
}
const rowCounts = async (pool) =>
  Object.fromEntries(
    await Promise.all(
      WOLT_096_RELATIONS.map(async (relation) => [
        relation,
        Number((await pool.query(`SELECT count(*) FROM ${relation}`)).rows[0].count),
      ]),
    ),
  );

test('inspect-096 on PostgreSQL: applied in the open transaction, rows kept, nothing left after the rollback; deploy keeps every row', () =>
  withCloud095(async (c) => {
    // A cloud of 095 with a Glovo sale and a schema 2 version: 096 changes none of it.
    const glovo = await sale(c.cloud.pool, c, 'glovo', 'aggregator_glovo');
    await assert.rejects(sale(c.cloud.pool, c, 'wolt', 'aggregator_wolt'), { code: '23514' });
    const before = await rowCounts(c.cloud.pool);
    const db = await c.cloud.pool.connect();
    try {
      await db.query('BEGIN');
      // The ledger of the stub directory (up to 095) is the database's own.
      const result = await deployWolt(db, MIGRATIONS, { inspect: true });
      assert.deepEqual(result, { inspect: true, applied: [MIGRATION_096], rows: before });
      await sale(db, c, 'wolt', 'aggregator_wolt');
      await db.query('ROLLBACK');
    } finally {
      db.release();
    }
    assert.deepEqual(await rowCounts(c.cloud.pool), before);
    assert.equal(
      (
        await c.cloud.pool.query('SELECT 1 FROM schema_migrations WHERE version=$1', [
          MIGRATION_096,
        ])
      ).rows.length,
      0,
    );
    await assert.rejects(sale(c.cloud.pool, c, 'wolt', 'aggregator_wolt'), { code: '23514' });
    // deploy-096 for real: the same rows, the Glovo sale byte for byte, Wolt accepted afterwards.
    const glovoRow = async () =>
      (
        await c.cloud.pool.query('SELECT to_jsonb(s) j FROM cloud_pos_sales s WHERE order_id=$1', [
          glovo,
        ])
      ).rows[0].j;
    const stored = await glovoRow();
    const client = await c.cloud.pool.connect();
    try {
      await client.query('BEGIN');
      await deployWolt(client, MIGRATIONS);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    assert.deepEqual(await rowCounts(c.cloud.pool), before);
    assert.deepEqual(await glovoRow(), stored);
    await sale(c.cloud.pool, c, 'wolt', 'aggregator_wolt');
  }));

test('096: the channel wolt and the tender aggregator_wolt are stored; anything else is refused as before', () =>
  withSyncDatabases(async (c) => {
    for (const [channel, method] of [
      ['wolt', 'aggregator_wolt'],
      ['glovo', 'aggregator_glovo'],
      ['yandex_eda', 'aggregator_yandex_eda'],
      ['hall', 'cash'],
    ])
      await sale(c.cloud.pool, c, channel, method);
    const methods = (
      await c.cloud.pool.query(
        `SELECT t.method,s.sales_channel,r.method refund FROM cloud_pos_tenders t
         JOIN cloud_pos_sales s USING(order_id) JOIN cloud_pos_refund_tenders r USING(tender_id)
         ORDER BY 1`,
      )
    ).rows;
    assert.deepEqual(
      methods.find((r) => r.method === 'aggregator_wolt'),
      {
        method: 'aggregator_wolt',
        sales_channel: 'wolt',
        refund: 'aggregator_wolt',
      },
    );
    assert.equal(methods.length, 4);
    for (const [channel, method] of [
      ['uber', 'aggregator_wolt'],
      ['wolt', 'aggregator_uber'],
    ])
      await assert.rejects(sale(c.cloud.pool, c, channel, method), { code: '23514' });
    // A Wolt sale is an aggregator sale: takeaway with the order number (073 rule kept).
    await assert.rejects(
      c.cloud.pool.query(
        `INSERT INTO cloud_pos_sales(order_id,branch_id,device_id,shift_id,terminal_id,cashier_staff_id,
          display_number,sold_at,business_date,sales_channel,service_mode,revenue_kind,subtotal_minor,
          total_minor,release_id,menu_version,lines,last_sequence)
         VALUES($1,$2,$3,$1,$1,$1,8,now(),'2026-12-05','wolt','takeaway','revenue',1,1,$1,1,'[]',1)`,
        [randomUUID(), c.branch, c.device],
      ),
      { code: '23514' },
    );
    // The register settings CHECK: eight methods for schema 1 and 2, nine (with Wolt) for 3 (as
    // in 092 the codes themselves are the contract's to check, not the database's).
    const org = (
      await c.cloud.pool.query('SELECT organization_id FROM branches WHERE id=$1', [c.branch])
    ).rows[0].organization_id;
    const { manager } = await people(c);
    const insert = (schema, types, version) => {
      const id = randomUUID();
      const payload = {
        schema_version: schema,
        settings_id: id,
        branch_id: c.branch,
        version,
        published_at: '2026-12-05T06:00:00.000Z',
        payment_types: types,
        removal_reasons: registerSettingsStarter().removal_reasons,
        cash_types: [],
        ...(schema > 1 ? { discounts: [] } : {}),
      };
      return c.cloud.pool.query(
        `INSERT INTO bo_register_settings(id,branch_id,organization_id,version,schema_version,payload,
           checksum,checksum_v1,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          c.branch,
          org,
          version,
          schema,
          payload,
          hashJson(payload),
          schema === 1 ? hashJson(payload) : 'a'.repeat(64),
          manager.actor_id,
        ],
      );
    };
    const eight = registerSettingsStarter().payment_types;
    const nine = registerSettingsStarter(true).payment_types;
    await insert(2, eight, 1);
    await insert(3, nine, 2);
    for (const [schema, types] of [
      [3, eight],
      [2, nine],
      [1, nine],
      [3, eight.slice(1)],
      [4, nine],
    ])
      await assert.rejects(insert(schema, types, 9), { code: '23514' }, `${schema}`);
  }));

test('справочники кассы with 096: schema 3 for 034, the schema 2 form for 032, schema 1 for 031; Wolt discounts only for 034', () =>
  withSyncDatabases(async (c) => {
    const { manager } = await people(c);
    await publishDiscountCatalog(c);
    const bo = new Backoffice(c.cloud.pool, true, ON);
    const read = () => bo.ops(manager.token, c.branch, 'nomenclature', { register: 'settings' });
    const send = (command) => bo.command(manager.token, c.branch, request(command));
    const identity = await provisionDevice(c.cloud.pool, c.device);
    const auth = { deviceId: identity.device_id, token: identity.token };
    const pull = async (body) =>
      RegisterSettingsAnyPullResponseSchema.parse(
        await pullRegisterSettings(c.cloud.pool, auth, body),
      ).delivery;
    const receipt = (settings, checksum) =>
      recordRegisterSettingsReceipt(c.cloud.pool, auth, {
        settings_id: settings.settings_id,
        branch_id: c.branch,
        version: settings.version,
        checksum,
        result: 'applied',
      });
    const versions = async () =>
      (
        await c.cloud.pool.query(
          `SELECT version,schema_version,payload,checksum,checksum_v1 FROM bo_register_settings
           WHERE branch_id=$1 ORDER BY version`,
          [c.branch],
        )
      ).rows;

    // The starter set of a 096 cloud: nine methods, Wolt switched off, named «Wolt».
    const empty = await read();
    assert.deepEqual(empty.payload, registerSettingsStarter(true));
    // The manager switches Wolt on, a discount for the hall and Wolt and one for Wolt only go live.
    const lists = clone(empty.payload);
    lists.payment_types.find((t) => t.code === 'cash').enabled = true;
    lists.payment_types.find((t) => t.code === 'aggregator_wolt').enabled = true;
    const v1 = await send(publish(lists));
    assert.deepEqual([v1.version, v1.changed], [1, true]);
    const discount = (name, channels) => ({
      name,
      kind: 'percent',
      percent_bp: 1000,
      value_minor: null,
      receipt_name: null,
      scope: { categories: [], products: [], channels },
      schedule: { start_at: null, end_at: null, weekdays: ALL_DAYS, hours: [] },
      requires_manager_pin: false,
      combinable: false,
    });
    const both = randomUUID(),
      only = randomUUID();
    for (const [id, payload] of [
      [both, discount('Синтетическая зал и Wolt', ['hall', 'wolt'])],
      [only, discount('Синтетическая только Wolt', ['wolt'])],
    ]) {
      await send({ type: 'discount_save', id, expected_revision: 0, payload });
      await send({ type: 'discount_state', id, state: 'active', expected_revision: 1 });
    }
    const rows = await versions();
    assert.deepEqual(
      rows.map((r) => [r.version, r.schema_version]),
      [
        [1, 3],
        [2, 3],
        [3, 3],
      ],
    );
    const latest = rows.at(-1);
    const stored = RegisterSettingsV3Schema.parse(latest.payload);
    assert.deepEqual(
      stored.discounts.map((d) => [d.id, d.channels]).sort(),
      [
        [both, ['hall', 'wolt']],
        [only, ['wolt']],
      ].sort(),
    );
    assert.equal(stored.payment_types.find((t) => t.code === 'aggregator_wolt').enabled, true);
    assert.equal(latest.checksum, hashJson(latest.payload));
    assert.equal(latest.checksum_v1, hashJson(registerSettingsV1Form(latest.payload)));
    const view = await read();
    assert.equal(view.schema_version, 3);
    assert.equal(view.payload.payment_types.length, 9);

    // 031 (no accepts): the schema 1 form, eight methods, checksum_v1, parsed by the 031 contract.
    const old = RegisterSettingsPullResponseSchema.parse(
      await pullRegisterSettings(c.cloud.pool, auth, { active: null }),
    ).delivery;
    assert.equal(old.settings.schema_version, 1);
    assert.equal(old.checksum, latest.checksum_v1);
    assert.equal(/wolt/.test(JSON.stringify(old.settings)), false);
    // 032/033 ([1, 2]): the schema 2 form, the Wolt-only discount left out, its own checksum.
    const v2 = await pull({ active: null, accepts: [1, 2] });
    assert.equal(v2.settings.schema_version, 2);
    assert.equal(RegisterSettingsV2Schema.safeParse(v2.settings).success, true);
    assert.equal(/wolt/.test(JSON.stringify(v2.settings)), false);
    assert.deepEqual(
      v2.settings.discounts.map((d) => [d.id, d.channels]),
      [[both, ['hall']]],
    );
    assert.equal(v2.checksum, hashJson(v2.settings));
    assert.notEqual(v2.checksum, latest.checksum);
    assert.notEqual(v2.checksum, latest.checksum_v1);
    // 034 ([1, 2, 3]): the stored version and checksum.
    const v3 = await pull({ active: null, accepts: [1, 2, 3] });
    assert.deepEqual(v3, { settings: latest.payload, checksum: latest.checksum });
    // A checksum of no form conflicts; the schema 2 checksum is accepted (an edge 033).
    await assert.rejects(receipt(v2.settings, 'c'.repeat(64)), { code: 'CONFLICT' });
    await receipt(v2.settings, v2.checksum);
    let applied = (await read()).applied;
    assert.deepEqual(applied, {
      version: 3,
      schema_version: 2,
      discounts: [{ id: both, revision: 2 }],
    });
    // The edge took the version without Wolt: the same set again is a new version (it becomes 034
    // later and then gets Wolt), and nothing is offered again for an answered version.
    assert.equal(await pull({ active: null, accepts: [1, 2, 3] }), null);
    const again = await send(publish(lists));
    assert.deepEqual([again.version, again.changed], [4, true]);
    const v4 = await pull({
      active: { settings_id: stored.settings_id, version: 3 },
      accepts: [1, 2, 3],
    });
    assert.equal(v4.settings.schema_version, 3);
    await receipt(v4.settings, v4.checksum);
    applied = (await read()).applied;
    assert.equal(applied.schema_version, 3);
    assert.deepEqual(applied.discounts.map((d) => d.id).sort(), [both, only].sort());
    // Answered with the stored form: the same set is a no-op again.
    assert.equal((await send(publish(lists))).changed, false);
    // A cabinet before 096 sends the eight methods: Wolt is added switched off, last.
    const eight = clone(lists);
    eight.payment_types = eight.payment_types.filter((t) => t.code !== 'aggregator_wolt');
    const fromOld = await send(publish(eight));
    assert.equal(fromOld.changed, true);
    const last = (await versions()).at(-1);
    assert.equal(last.schema_version, 3);
    assert.deepEqual(last.payload.payment_types.at(-1), {
      code: 'aggregator_wolt',
      name: 'Wolt',
      enabled: false,
      fiscal_policy: 'not_required',
      sort: Math.max(...eight.payment_types.map((t) => t.sort)) + 10,
    });
    // Rules of the set hold for Wolt too: a nameless Wolt row is refused with its path.
    const unnamed = clone(lists);
    unnamed.payment_types.find((t) => t.code === 'aggregator_wolt').name = ' ';
    await assert.rejects(
      send(publish(unnamed)),
      refused('INVALID_REQUEST', 'REGISTER_SETTINGS_INVALID', 'payment_types.6.name'),
    );
  }));

test('справочники кассы before 096: eight methods, a set with Wolt refused, Wolt discounts stay in the cloud', () =>
  withCloudBefore('096', async (c) => {
    const { manager } = await people(c);
    await publishDiscountCatalog(c);
    const bo = new Backoffice(c.cloud.pool, true, ON);
    const send = (command) => bo.command(manager.token, c.branch, request(command));
    const empty = await bo.ops(manager.token, c.branch, 'nomenclature', { register: 'settings' });
    assert.deepEqual(empty.payload, registerSettingsStarter());
    await assert.rejects(
      send(publish(registerSettingsStarter(true))),
      refused('INVALID_REQUEST', 'REGISTER_SETTINGS_INVALID', 'payment_types'),
    );
    const lists = clone(empty.payload);
    lists.payment_types[0].enabled = true;
    assert.equal((await send(publish(lists))).version, 1);
    const id = randomUUID();
    await send({
      type: 'discount_save',
      id,
      expected_revision: 0,
      payload: {
        name: 'Синтетическая зал и Wolt',
        kind: 'percent',
        percent_bp: 1000,
        value_minor: null,
        receipt_name: null,
        scope: { categories: [], products: [], channels: ['wolt', 'hall'] },
        schedule: { start_at: null, end_at: null, weekdays: ALL_DAYS, hours: [] },
        requires_manager_pin: false,
        combinable: false,
      },
    });
    await send({ type: 'discount_state', id, state: 'active', expected_revision: 1 });
    const [, row] = (
      await c.cloud.pool.query(
        'SELECT schema_version,payload FROM bo_register_settings WHERE branch_id=$1 ORDER BY version',
        [c.branch],
      )
    ).rows;
    assert.equal(row.schema_version, 2);
    assert.deepEqual(
      row.payload.discounts.map((d) => d.channels),
      [['hall']],
    );
    assert.equal(/wolt/.test(JSON.stringify(row.payload)), false);
  }));
