// «Скидки на кассе» (owner 04.12.2026, stage 4, cloud 094; docs/operations/backoffice-pos-discounts.md):
// the discounts of the back office reach the cashier edge inside the register settings versions
// (schema 2), a change of the active discounts publishes a new version, an edge without `accepts`
// (031) keeps getting the schema 1 form with its own checksum, and the reports show the discounts
// of the sales. Unit tests of the owner tool and the grants, then PostgreSQL. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RegisterSettingsAnyPullResponseSchema,
  RegisterSettingsPullResponseSchema,
  RegisterSettingsV2Schema,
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
} from '../dist/index.js';
import {
  POS_DISCOUNTS_RELATIONS,
  registerSettingsGrants,
  registerSettingsPrivileges,
} from '../../../infra/staging/register-settings-grants.mjs';
import {
  MIGRATION_094,
  migratePosDiscounts,
  parseArguments,
} from '../../../infra/staging/register-settings-owner.mjs';
import { people } from './consumption-fixture.mjs';
import { publishDiscountCatalog } from './discounts-fixture.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../../db/cloud/migrations/', import.meta.url));
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];
const ON = Object.freeze({
  rolesEnabled: true,
  discountsEnabled: true,
  registerSettingsDeliveryEnabled: true,
  posDayEnabled: true,
});
const refused = (code, reason) => (e) =>
  e instanceof BackofficeError && e.code === code && (reason === undefined || e.reason === reason);
const request = (command, reason = 'Синтетические скидки на кассе') => ({
  request_id: randomUUID(),
  reason,
  command,
});
const percent = (extra = {}) => ({
  name: 'Синтетическая скидка 10',
  kind: 'percent',
  percent_bp: 1000,
  value_minor: null,
  receipt_name: 'Скидка',
  scope: { categories: [], products: [], channels: ['hall', 'mobile'] },
  schedule: { start_at: null, end_at: null, weekdays: ALL_DAYS, hours: [] },
  requires_manager_pin: true,
  combinable: false,
  ...extra,
});
const save = (id, revision, payload) => ({
  type: 'discount_save',
  id,
  expected_revision: revision,
  payload,
});
const state = (id, revision, value) => ({
  type: 'discount_state',
  id,
  state: value,
  expected_revision: revision,
});
const sha = (text) => createHash('sha256').update(text).digest('hex');

// ------------------------------------------------------------------------------- unit ----

/** A migration directory with the real files below 094, a stand-in 093 and the real 094. */
async function withDirectory(run, { with093 = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pickchick-094-'));
  try {
    for (const name of await readdir(MIGRATIONS))
      if (/^\d{3}_[a-z0-9_]+\.sql$/.test(name) && name <= MIGRATION_094)
        await copyFile(join(MIGRATIONS, name), join(dir, name));
    if (with093) await writeFile(join(dir, '093_cloud_synthetic_menu_fix.sql'), 'SELECT 1;\n');
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
/** A stub owner connection whose ledger holds every file of `dir` below `upTo`. */
async function ledger(dir, upTo, missing = []) {
  const names = (await readdir(dir)).filter(
    (n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n) && n < upTo && !missing.includes(n),
  );
  const rows = [];
  for (const version of names.sort())
    rows.push({
      version,
      scope: 'cloud',
      checksum: sha(await readFile(join(dir, version), 'utf8')),
    });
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

test('deploy-094: 093 applied first, only 094 pending (078/083 tolerated), never twice', () =>
  withDirectory(async (dir) => {
    const ok = await ledger(dir, MIGRATION_094);
    assert.deepEqual(await migratePosDiscounts(ok, dir), [MIGRATION_094]);
    assert.deepEqual(
      ok.queries.filter((q) => /^\d{3}_/.test(q)),
      [MIGRATION_094],
    );
    const tolerated = await ledger(dir, MIGRATION_094, ['083_cloud_webkassa_receipts.sql']);
    assert.deepEqual(await migratePosDiscounts(tolerated, dir), [MIGRATION_094]);
    for (const [client, error] of [
      [
        await ledger(dir, MIGRATION_094, ['093_cloud_synthetic_menu_fix.sql']),
        /093 is not applied/,
      ],
      [
        await ledger(dir, MIGRATION_094, ['092_cloud_backoffice_register_settings.sql']),
        /Unexpected pending/,
      ],
      [await ledger(dir, '095'), /Already deployed/],
    ]) {
      await assert.rejects(migratePosDiscounts(client, dir), error);
      assert.deepEqual(client.queries, []);
    }
    assert.deepEqual(parseArguments(['deploy-094']), { command: 'deploy-094' });
    assert.deepEqual(parseArguments(['inspect-094']), { command: 'inspect-094' });
    assert.throws(() => parseArguments(['deploy-094', '--force']));
    assert.throws(() => parseArguments(['deploy-093']));
  }));

test('grants: the discounts of the sales with the same switch, deploy-094 closes only them', () => {
  assert.deepEqual(POS_DISCOUNTS_RELATIONS, ['cloud_pos_sale_discounts']);
  assert.deepEqual(registerSettingsPrivileges({ enabled: true }).cloud_pos_sale_discounts, {
    table: ['SELECT'],
    columns: [],
  });
  assert.deepEqual(
    registerSettingsPrivileges({ enabled: true, write: true }).cloud_pos_sale_discounts,
    { table: ['SELECT', 'INSERT'], columns: [] },
  );
  const only = registerSettingsGrants(
    'pickchick_app',
    { enabled: false },
    'public',
    POS_DISCOUNTS_RELATIONS,
  );
  assert.match(only, /REVOKE ALL ON "public"."cloud_pos_sale_discounts"/);
  assert.doesNotMatch(only, /"bo_register_settings/);
  assert.doesNotMatch(only, /GRANT/);
  assert.throws(() =>
    registerSettingsGrants('pickchick_app', { enabled: false }, 'public', ['bo_discounts']),
  );
  assert.match(
    registerSettingsGrants('pickchick_app', { enabled: true, write: true }),
    /GRANT SELECT, INSERT ON "public"."cloud_pos_sale_discounts" TO "pickchick_app"/,
  );
});

test('schema 1 form: without discounts and with schema_version 1, every other key in place', () => {
  const v1 = { schema_version: 1, settings_id: 'x', version: 3 };
  assert.equal(registerSettingsV1Form(v1), v1);
  const v2 = { schema_version: 2, settings_id: 'x', discounts: [], version: 3 };
  const form = registerSettingsV1Form(v2);
  assert.deepEqual(Object.keys(form), ['schema_version', 'settings_id', 'version']);
  assert.equal(form.schema_version, 1);
  assert.deepEqual(v2.discounts, [], 'the stored version is not changed');
});

// ------------------------------------------------------------------------- PostgreSQL ----

test('094: open amount, receipt name, minimum order; schema 2 versions; immutable discounts of sales', () =>
  withSyncDatabases(async (c) => {
    const { manager } = await people(c);
    const q = (sql, args) => c.cloud.pool.query(sql, args);
    const discount = (extra) =>
      q(
        `INSERT INTO bo_discounts(id,branch_id,name,kind,value_minor,percent_bp,receipt_name,min_order_minor,
           revision,created_by,updated_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,1,$9,$9)`,
        [
          randomUUID(),
          c.branch,
          extra.name ?? `Синтетическая ${randomUUID().slice(0, 8)}`,
          extra.kind,
          extra.value ?? null,
          extra.bp ?? null,
          extra.receipt ?? null,
          extra.min ?? null,
          manager.actor_id,
        ],
      );
    await discount({ kind: 'open_amount', receipt: 'Скидка', min: 200000 });
    await assert.rejects(discount({ kind: 'open_amount', bp: 1000 }), { code: '23514' });
    await assert.rejects(discount({ kind: 'fixed' }), { code: '23514' });
    for (const receipt of [' Скидка', '', 'а'.repeat(41), 'a\nb'])
      await assert.rejects(discount({ kind: 'percent', bp: 1000, receipt }), { code: '23514' });
    for (const min of [0, 150])
      await assert.rejects(discount({ kind: 'percent', bp: 1000, min }), { code: '23514' });

    const insert = (schema, payload, checksumV1) =>
      q(
        `INSERT INTO bo_register_settings(id,branch_id,organization_id,version,schema_version,payload,checksum,
           checksum_v1,actor_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          payload.settings_id,
          c.branch,
          c.org,
          payload.version,
          schema,
          payload,
          'a'.repeat(64),
          checksumV1,
          manager.actor_id,
        ],
      );
    const payload = (schema, version, extra = {}) => ({
      schema_version: schema,
      settings_id: randomUUID(),
      branch_id: c.branch,
      version,
      published_at: new Date().toISOString(),
      ...registerSettingsStarter(),
      ...extra,
    });
    // Schema 1 never carries discounts and its checksum_v1 is its checksum (filled when absent).
    await assert.rejects(insert(1, payload(1, 1, { discounts: [] }), null), { code: '23514' });
    await assert.rejects(insert(1, payload(1, 1), 'b'.repeat(64)), { code: '23514' });
    const first = payload(1, 1);
    await insert(1, first, null);
    assert.equal(
      (await q('SELECT checksum_v1 FROM bo_register_settings WHERE id=$1', [first.settings_id]))
        .rows[0].checksum_v1,
      'a'.repeat(64),
    );
    // Schema 2: an array of at most 50 discounts, its own checksum_v1.
    await assert.rejects(insert(2, payload(2, 2), 'b'.repeat(64)), { code: '23514' });
    await assert.rejects(
      insert(
        2,
        payload(2, 2, { discounts: Array.from({ length: 51 }, () => ({})) }),
        'b'.repeat(64),
      ),
      { code: '23514' },
    );
    await assert.rejects(insert(3, payload(3, 2, { discounts: [] }), 'b'.repeat(64)), {
      code: '23514',
    });
    const second = payload(2, 2, { discounts: [] });
    await insert(2, second, 'b'.repeat(64));
    await assert.rejects(
      q("UPDATE bo_register_settings SET checksum_v1=repeat('c',64) WHERE id=$1", [
        second.settings_id,
      ]),
      { code: '23514' },
    );
  }));

test('094 on a 092 cloud: the versions keep their checksum as checksum_v1, 031 pulls the same bytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pickchick-before-094-'));
  try {
    for (const name of await readdir(MIGRATIONS))
      if (/^\d{3}_[a-z0-9_]+\.sql$/.test(name) && name < MIGRATION_094)
        await copyFile(join(MIGRATIONS, name), join(dir, name));
    await withSyncDatabases(
      async (c) => {
        const { manager } = await people(c);
        const bo = new Backoffice(c.cloud.pool, true, ON);
        const lists = registerSettingsStarter();
        lists.payment_types[0].enabled = true;
        // Before 094: the 092 code path, schema 1. The discount editor keeps its 075 fields: the
        // 094 ones are refused, and a change of an active discount publishes nothing.
        await bo.command(
          manager.token,
          c.branch,
          request({ type: 'register_settings_publish', ...lists }),
        );
        assert.equal(
          (await bo.ops(manager.token, c.branch, 'discounts', {})).register_fields,
          false,
        );
        const id = randomUUID();
        for (const extra of [
          {},
          { kind: 'open_amount', percent_bp: null },
          { receipt_name: null, min_order_minor: '500000' },
        ])
          await assert.rejects(
            bo.command(manager.token, c.branch, request(save(id, 0, percent(extra)))),
            refused('NOT_READY'),
          );
        await bo.command(
          manager.token,
          c.branch,
          request(save(id, 0, percent({ receipt_name: null }))),
        );
        const live = await bo.command(manager.token, c.branch, request(state(id, 1, 'active')));
        assert.equal(live.state, 'active');
        assert.equal(live.register_settings, undefined);
        assert.equal(
          (await c.cloud.pool.query('SELECT count(*)::int n FROM bo_register_settings')).rows[0].n,
          1,
        );
        const identity = await provisionDevice(c.cloud.pool, c.device);
        const auth = { deviceId: identity.device_id, token: identity.token };
        const before = await pullRegisterSettings(c.cloud.pool, auth, { active: null });
        assert.equal(before.delivery.settings.schema_version, 1);
        // The owner applies 094 (the migration file as deploy-094 runs it).
        await c.cloud.pool.query(await readFile(join(MIGRATIONS, MIGRATION_094), 'utf8'));
        const row = (
          await c.cloud.pool.query('SELECT checksum,checksum_v1 FROM bo_register_settings')
        ).rows[0];
        assert.equal(row.checksum_v1, row.checksum);
        assert.deepEqual(
          JSON.stringify(await pullRegisterSettings(c.cloud.pool, auth, { active: null })),
          JSON.stringify(before),
          '031 gets the same bytes',
        );
        // A 032 edge gets the same schema 1 version (there are no discounts in it).
        const v2 = await pullRegisterSettings(c.cloud.pool, auth, {
          active: null,
          accepts: [1, 2],
        });
        assert.deepEqual(v2, before);
      },
      { cloudMigrationDirectory: dir },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('скидки на кассе: a change of the active discounts publishes register settings, 031 and 032 pull their form', () =>
  withSyncDatabases(async (c) => {
    const { manager, analyst } = await people(c);
    await publishDiscountCatalog(c);
    const bo = new Backoffice(c.cloud.pool, true, ON);
    const command = (cmd) => bo.command(manager.token, c.branch, request(cmd));
    const read = () => bo.ops(manager.token, c.branch, 'nomenclature', { register: 'settings' });
    const versions = async () =>
      (
        await c.cloud.pool.query(
          `SELECT version,schema_version,payload,checksum,checksum_v1,actor_id FROM bo_register_settings
           WHERE branch_id=$1 ORDER BY version`,
          [c.branch],
        )
      ).rows;
    const identity = await provisionDevice(c.cloud.pool, c.device);
    const auth = { deviceId: identity.device_id, token: identity.token };
    const pull = (body) => pullRegisterSettings(c.cloud.pool, auth, body);
    const receipt = (settings, checksum) =>
      recordRegisterSettingsReceipt(c.cloud.pool, auth, {
        settings_id: settings.settings_id,
        branch_id: c.branch,
        version: settings.version,
        checksum,
        result: 'applied',
      });

    // Before the first version of the branch a discount changes nothing at the cash desk.
    const id = randomUUID();
    const created = await command(save(id, 0, percent()));
    assert.equal(created.register_settings, undefined);
    const on = await command(state(id, 1, 'active'));
    assert.equal(on.state, 'active');
    assert.equal(on.register_settings, undefined);
    assert.equal((await versions()).length, 0);

    // register_settings_publish puts the active discounts into the version (schema 2).
    const lists = registerSettingsStarter();
    lists.payment_types[0].enabled = true;
    const v1 = await command({ type: 'register_settings_publish', ...lists });
    assert.deepEqual([v1.version, v1.changed], [1, true]);
    let [row] = await versions();
    assert.equal(row.schema_version, 2);
    const settings1 = RegisterSettingsV2Schema.parse(row.payload);
    assert.deepEqual(
      settings1.discounts.map((d) => [d.id, d.revision, d.name, d.receipt_name, d.channels]),
      [[id, 2, 'Синтетическая скидка 10', 'Скидка', ['hall']]],
    );
    assert.equal(row.checksum, hashJson(row.payload));
    assert.equal(row.checksum_v1, hashJson(registerSettingsV1Form(row.payload)));
    assert.notEqual(row.checksum, row.checksum_v1);
    // The same set again is a no-op (the discounts too).
    assert.equal((await command({ type: 'register_settings_publish', ...lists })).changed, false);
    const view = await read();
    assert.equal(view.schema_version, 2);
    assert.deepEqual(view.discounts, settings1.discounts);
    assert.equal(view.applied, null);

    // 031 (no `accepts`): the schema 1 form and checksum_v1; its receipt names checksum_v1.
    const old = RegisterSettingsPullResponseSchema.parse(await pull({ active: null })).delivery;
    assert.equal(old.settings.schema_version, 1);
    assert.equal('discounts' in old.settings, false);
    assert.equal(old.checksum, row.checksum_v1);
    assert.equal(old.checksum, hashJson(old.settings));
    await receipt(old.settings, old.checksum);
    const appliedV1 = await read();
    assert.deepEqual(appliedV1.applied, { version: 1, schema_version: 1, discounts: [] });

    // Switching the discount off publishes version 2 by the manager, without it.
    const off = await command(state(id, 2, 'draft'));
    assert.deepEqual(off.register_settings, {
      version: 2,
      settings_id: off.register_settings.settings_id,
      changed: true,
    });
    row = (await versions())[1];
    assert.equal(row.actor_id, manager.actor_id);
    assert.deepEqual(row.payload.discounts, []);
    assert.deepEqual(row.payload.payment_types, settings1.payment_types);
    // 032 (`accepts` [1, 2]): schema 2 and checksum; its receipt names checksum.
    const active = { settings_id: settings1.settings_id, version: 1 };
    const current = RegisterSettingsAnyPullResponseSchema.parse(
      await pull({ active, accepts: [1, 2] }),
    ).delivery;
    assert.equal(current.settings.schema_version, 2);
    assert.equal(current.checksum, row.checksum);
    // A checksum of neither form conflicts.
    await assert.rejects(receipt(current.settings, 'c'.repeat(64)), { code: 'CONFLICT' });
    await receipt(current.settings, current.checksum);

    // On again (version 3), then an edit of the live discount returns it to draft (version 4).
    const again = await command(state(id, 3, 'active'));
    assert.equal(again.register_settings.version, 3);
    const v3 = (await versions())[2];
    const d3 = await pull({
      active: { settings_id: row.payload.settings_id, version: 2 },
      accepts: [1, 2],
    });
    assert.equal(d3.delivery.settings.discounts[0].revision, 4);
    await receipt(d3.delivery.settings, d3.delivery.checksum);
    const applied = await read();
    assert.deepEqual(applied.applied, {
      version: 3,
      schema_version: 2,
      discounts: [{ id, revision: 4 }],
    });
    assert.equal(v3.payload.discounts.length, 1);
    const edited = await command(
      save(id, 4, percent({ kind: 'open_amount', percent_bp: null, min_order_minor: '300000' })),
    );
    assert.equal(edited.state, 'draft');
    assert.equal(edited.register_settings.version, 4);
    // Draft to archive does not touch the cash desk.
    const archived = await command(state(id, 5, 'archived'));
    assert.equal(archived.register_settings, undefined);
    assert.equal((await versions()).length, 4);

    // A discount of the app only goes live without reaching the cash desk: no new version.
    const app = randomUUID();
    await command(
      save(
        app,
        0,
        percent({
          name: 'Синтетическая скидка приложения',
          scope: { categories: [], products: [], channels: ['mobile'] },
        }),
      ),
    );
    const appOn = await command(state(app, 1, 'active'));
    assert.equal(appOn.register_settings.changed, false);
    assert.equal((await versions()).length, 4);

    // The analyst may not change discounts at all.
    await assert.rejects(
      bo.command(analyst.token, c.branch, request(state(app, 2, 'draft'))),
      refused('FORBIDDEN'),
    );
  }));

test('скидки на кассе: the sales report and the day of the cash desk show the discounts', () =>
  withSyncDatabases(async (c) => {
    const { manager } = await people(c);
    const bo = new Backoffice(c.cloud.pool, true, { ...ON, salesReportEnabled: true });
    const day = '2026-11-19';
    const db = await c.cloud.pool.connect();
    const order = randomUUID();
    const plain = randomUUID();
    const sale = async (id, number, discount) => {
      const line = {
        product_id: randomUUID(),
        variant_id: randomUUID(),
        name: { ru: 'Синтетическое комбо' },
        quantity: 1,
        unit_price_minor: '350000',
        total_minor: '350000',
        ...(discount ? { discount_minor: '55000' } : {}),
      };
      await db.query(
        `INSERT INTO cloud_pos_sales(order_id,branch_id,device_id,shift_id,terminal_id,cashier_staff_id,
          display_number,sold_at,business_date,sales_channel,service_mode,revenue_kind,subtotal_minor,
          discount_minor,total_minor,release_id,menu_version,lines,state,last_sequence)
         VALUES($1,$2,$3,$4,$4,$4,$5::int,$6,$7,'hall','dine_in','revenue',350000,$8,$9,$4,1,$10,'paid',$5::bigint)`,
        [
          id,
          c.branch,
          c.device,
          randomUUID(),
          number,
          `${day}T12:00:00+05:00`,
          day,
          discount ? 55000 : 0,
          discount ? 295000 : 350000,
          JSON.stringify([line]),
        ],
      );
      await db.query(
        `INSERT INTO cloud_pos_tenders(tender_id,order_id,branch_id,method,amount_minor,confirmation,created_at)
         VALUES($1,$2,$3,'cash',$4,'drawer',$5)`,
        [randomUUID(), id, c.branch, discount ? 295000 : 350000, `${day}T12:00:00+05:00`],
      );
      if (discount)
        for (const [position, name, kind, amount] of [
          [1, 'Синтетическая скидка 10', 'percent', 35000],
          [2, 'Синтетическая сумма кассира', 'open_amount', 20000],
        ])
          await db.query(
            `INSERT INTO cloud_pos_sale_discounts(sale_id,branch_id,position,discount_id,revision,name,
              receipt_name,kind,amount_minor) VALUES($1,$2,$3,$4,1,$5,NULL,$6,$7)`,
            [id, c.branch, position, randomUUID(), name, kind, amount],
          );
    };
    try {
      await db.query('BEGIN');
      await sale(order, 1, true);
      await sale(plain, 2, false);
      await db.query('COMMIT');
    } finally {
      db.release();
    }

    const report = await bo.ops(manager.token, c.branch, 'sales', {
      start_date: day,
      end_date: day,
    });
    assert.equal(report.coverage.discounts, true);
    assert.equal(report.totals.discount_minor, '55000');
    assert.equal(report.totals.sales_minor, '645000');
    assert.deepEqual(report.discounts, [
      { name: 'Синтетическая скидка 10', checks: 1, voided_checks: 0, amount_minor: '35000' },
      { name: 'Синтетическая сумма кассира', checks: 1, voided_checks: 0, amount_minor: '20000' },
    ]);

    const posDay = await bo.ops(manager.token, c.branch, 'pos-day', { date: day });
    assert.equal(posDay.totals.discount_minor, '55000');
    assert.equal(posDay.channels.find((v) => v.channel === 'hall_dine_in').discount_minor, '55000');
    const card = posDay.sales.find((s) => s.order_id === order);
    assert.equal(card.discount_minor, '55000');
    assert.equal(card.lines[0].discount_minor, '55000');
    assert.deepEqual(
      card.discounts.map((d) => [d.name, d.kind, d.amount_minor]),
      [
        ['Синтетическая скидка 10', 'percent', '35000'],
        ['Синтетическая сумма кассира', 'open_amount', '20000'],
      ],
    );
    const other = posDay.sales.find((s) => s.order_id === plain);
    assert.deepEqual(other.discounts, []);
    assert.equal(other.lines[0].discount_minor, '0');
  }));
