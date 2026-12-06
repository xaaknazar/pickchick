// Register settings («Справочники кассы», stage 4; docs/operations/backoffice-register-settings.md):
// the edge side of edge schema031. The menu-sync worker applies or rejects a delivered version in
// one transaction (with the 026 operator audit of every payment method it switches) and reports a
// durable receipt; the edge runtime serves the version in GET pos/config and gates void/refund
// reasons and cash in/out types by it. Synthetic data only.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createPool, transaction } from '@pickchick/database';
import { createEdge } from '@pickchick/edge';
import {
  applyMenu,
  applyRegisterSettings,
  hashJson,
  posRegisterSettings,
  provisionDevice,
  publishMenu,
  readActiveRegisterSettings,
  registerSettingsAuditReason,
  registerSettingsReadiness,
  registerSettingsReport,
  syncRegisterSettingsOnce,
  advertisedMenuFeatures,
  WOLT_CHANNEL_MIGRATION,
} from '@pickchick/menu-sync';
import {
  approvalSubjectHash,
  createPosSale,
  createQuote,
  moveCash,
  provisionStaff,
  readCashShift,
  readPosConfig,
  refundPosSale,
  setOrdering,
  setStaffPin,
  voidPosSale,
} from '@pickchick/local-orders';
import { localUnpaidExecution, provisionFulfillment } from '@pickchick/edge-fulfillment';
import {
  ErrorSchema,
  PosConfigSchema,
  PosRegisterSettingsSchema,
  REGISTER_BUILTIN_REASON_CODES,
  REGISTER_LEGACY_PAYMENT_METHODS,
  RegisterSettingsSchema,
} from '@pickchick/contracts';
import { hashToken } from '@pickchick/menu-sync';
import { applyEdgeRuntimeGrants } from '../../infra/windows/edge-runtime-grants.mjs';
import {
  assertMenuSyncPrivileges,
  menuSyncWorkerGrants,
} from '../../infra/windows/menu-sync-worker-grants.mjs';
import { request, running, withSyncDatabases } from '../helpers/sync.mjs';
import { staffAuth, staffHeaders } from '../helpers/orders.mjs';

// The eight methods of a settings schema 1/2 version (Wolt only in schema 3, edge 034).
const ALL = REGISTER_LEGACY_PAYMENT_METHODS;
const root = fileURLToPath(new URL('../../', import.meta.url));
const NAMES = {
  cash: 'Наличные',
  kaspi_terminal: 'Kaspi QR',
  aggregator_yandex_eda: 'Яндекс',
  aggregator_glovo: 'Glovo',
  staff_meal: 'Питание',
  marketing: 'Маркетинг',
  kaspi_manual: 'Kaspi перевод',
  chocofood: 'Choco',
};
const SEEDED_POLICY = (code) =>
  ['cash', 'kaspi_terminal', 'kaspi_manual'].includes(code) ? 'manual_webkassa' : 'not_required';
/** Runs `run` with a migration directory of the edge before 034 (the repo files 001-033). */
async function before034(run) {
  const dir = await mkdtemp(join(tmpdir(), 'pickchick-edge-before-034-'));
  try {
    const source = join(root, 'db', 'edge', 'migrations');
    for (const name of await readdir(source))
      if (/^\d{3}_[a-z_]+\.sql$/.test(name) && name < '034')
        await copyFile(join(source, name), join(dir, name));
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const count = async (pool, table, where = 'true', values = []) =>
  Number((await pool.query(`SELECT count(*) FROM ${table} WHERE ${where}`, values)).rows[0].count);

/** A full v1 version for `branch`: `enabled` methods on, seeded fiscal policies, built-ins. */
function settings(branch, version, { enabled = [], patch = {}, methods = {} } = {}) {
  return {
    schema_version: 1,
    settings_id: randomUUID(),
    branch_id: branch,
    version,
    published_at: '2026-12-04T06:00:00.000Z',
    payment_types: ALL.map((code, index) => ({
      code,
      name: NAMES[code],
      enabled: enabled.includes(code),
      fiscal_policy: SEEDED_POLICY(code),
      // Kaspi QR first, then the contract order.
      sort: code === 'kaspi_terminal' ? 0 : index + 1,
      ...methods[code],
    })),
    removal_reasons: [
      ...REGISTER_BUILTIN_REASON_CODES.map((code, index) => ({
        code,
        name: `Встроенная ${index + 1}`,
        writeoff: code !== 'cashier_error',
        active: code !== 'quality',
        sort: 10 + index,
      })),
      { code: 'spilled', name: 'Пролили', writeoff: true, active: true, sort: 1 },
      { code: 'old_reason', name: 'Старая', writeoff: false, active: false, sort: 2 },
    ],
    cash_types: [
      { code: 'deposit', name: 'Внесение', direction: 'in', account: null, active: true, sort: 0 },
      {
        code: 'imprest',
        name: 'Подотчёт',
        direction: 'out',
        account: 'Подотчётные суммы',
        active: true,
        sort: 2,
      },
      {
        code: 'collection',
        name: 'Инкассация',
        direction: 'out',
        account: null,
        active: true,
        sort: 1,
      },
      {
        code: 'supplier_advance',
        name: 'Аванс поставщику',
        direction: 'out',
        account: null,
        active: false,
        sort: 3,
      },
    ],
    ...patch,
  };
}
const delivery = (value) => ({ settings: value, checksum: hashJson(value) });

async function switchMode(pool, branch, from, to) {
  await transaction(pool, async (client) => {
    await client.query(
      `INSERT INTO pos_sales_setting_changes(change_id,branch_id,subject,before,after,actor,reason)
       VALUES($1,$2,'pos_service_mode',$3,$4,'operator','Синтетическое переключение')`,
      [randomUUID(), branch, { pos_service_mode: from }, { pos_service_mode: to }],
    );
    await client.query('UPDATE branch_config SET pos_service_mode=$2 WHERE id=$1', [branch, to]);
  });
}
const methodRows = async (pool, branch) =>
  Object.fromEntries(
    (
      await pool.query(
        'SELECT code,enabled,fiscal_policy FROM pos_payment_methods WHERE branch_id=$1',
        [branch],
      )
    ).rows.map((row) => [row.code, { enabled: row.enabled, fiscal_policy: row.fiscal_policy }]),
  );

test('apply: snapshot, active version, receipt and the 026 audit row of each changed method; replays', () =>
  withSyncDatabases(async (c) => {
    const pool = c.edge.pool;
    assert.equal(await registerSettingsReadiness(pool), 'ready');
    assert.equal(await readActiveRegisterSettings(pool, c.branch), null);
    const v1 = settings(c.branch, 1, {
      enabled: ['cash', 'kaspi_terminal'],
      methods: { chocofood: { fiscal_policy: 'manual_webkassa' } },
    });
    const applied = await applyRegisterSettings(pool, c.branch, delivery(v1));
    assert.deepEqual(applied, {
      settings_id: v1.settings_id,
      branch_id: c.branch,
      version: 1,
      checksum: hashJson(v1),
      result: 'applied',
    });
    // Audit first, exactly as the 026 guard expects: only the three methods that changed.
    const audit = (
      await pool.query(
        `SELECT subject,before,after,actor,staff_id,reason FROM pos_sales_setting_changes
         WHERE branch_id=$1 ORDER BY change_sequence`,
        [c.branch],
      )
    ).rows;
    assert.deepEqual(
      audit.map((row) => row.subject),
      ['cash', 'kaspi_terminal', 'chocofood'],
    );
    for (const row of audit) {
      assert.equal(row.actor, 'operator');
      assert.equal(row.staff_id, null);
      assert.equal(row.reason, 'Бэк-офис: справочники кассы v1');
    }
    assert.deepEqual(audit[0].before, { enabled: false, fiscal_policy: 'manual_webkassa' });
    assert.deepEqual(audit[0].after, { enabled: true, fiscal_policy: 'manual_webkassa' });
    assert.deepEqual(audit[2].after, { enabled: false, fiscal_policy: 'manual_webkassa' });
    const methods = await methodRows(pool, c.branch);
    assert.deepEqual(methods.cash, { enabled: true, fiscal_policy: 'manual_webkassa' });
    assert.deepEqual(methods.chocofood, { enabled: false, fiscal_policy: 'manual_webkassa' });
    assert.deepEqual(methods.aggregator_glovo, {
      enabled: false,
      fiscal_policy: 'not_required',
    });
    const active = await readActiveRegisterSettings(pool, c.branch);
    assert.equal(active.version, 1);
    assert.equal(active.settings_id, v1.settings_id);
    assert.deepEqual(active.settings, RegisterSettingsSchema.parse(v1));
    const snapshot = (await pool.query('SELECT payload,checksum FROM register_settings_snapshots'))
      .rows[0];
    assert.equal(snapshot.checksum, hashJson(snapshot.payload));
    // The same delivery again: the stored verdict, nothing new.
    assert.deepEqual(await applyRegisterSettings(pool, c.branch, delivery(v1)), applied);
    assert.equal(await count(pool, 'pos_sales_setting_changes'), 3);
    assert.equal(await count(pool, 'register_settings_receipts'), 1);

    // v2 with the same methods: no audit row, the active version moves on.
    const v2 = settings(c.branch, 2, {
      enabled: ['cash', 'kaspi_terminal'],
      methods: { chocofood: { fiscal_policy: 'manual_webkassa' } },
    });
    assert.equal((await applyRegisterSettings(pool, c.branch, delivery(v2))).result, 'applied');
    assert.equal(await count(pool, 'pos_sales_setting_changes'), 3);
    assert.equal((await readActiveRegisterSettings(pool, c.branch)).version, 2);

    // Deterministic refusals commit only their receipt; the active version stays.
    const reject = async (value, reason) => {
      const receipt = await applyRegisterSettings(pool, c.branch, delivery(value));
      assert.equal(receipt.result, 'rejected');
      assert.equal(receipt.reason, reason);
      assert.deepEqual(await applyRegisterSettings(pool, c.branch, delivery(value)), receipt);
    };
    await reject(settings(c.branch, 2, { enabled: ['cash'] }), 'VERSION_NOT_NEWER');
    await reject(settings(c.branch, 1), 'VERSION_NOT_NEWER');
    // Edge 038 understands schema 4 (the receipt texts); schema 5 is still unknown.
    await reject(settings(c.branch, 3, { patch: { schema_version: 5 } }), 'SCHEMA_UNSUPPORTED');
    // Edge 032: schema 2 is understood, but it needs its discounts list.
    await reject(settings(c.branch, 3, { patch: { schema_version: 2 } }), 'INVALID_SETTINGS');
    const noOther = settings(c.branch, 3);
    noOther.removal_reasons = noOther.removal_reasons.filter((r) => r.code !== 'other');
    await reject(noOther, 'INVALID_SETTINGS');
    const sevenMethods = settings(c.branch, 3);
    sevenMethods.payment_types.pop();
    await reject(sevenMethods, 'INVALID_SETTINGS');
    const badCode = settings(c.branch, 3);
    badCode.cash_types[0].code = 'Bad-Code';
    await reject(badCode, 'INVALID_SETTINGS');
    assert.equal((await readActiveRegisterSettings(pool, c.branch)).version, 2);
    assert.equal(await count(pool, 'register_settings_snapshots'), 2);
    assert.equal(await count(pool, 'pos_sales_setting_changes'), 3);
    assert.deepEqual(await methodRows(pool, c.branch), methods);

    // Integrity failures are not answered: a corrupt or foreign version is a CONFLICT, a
    // malformed envelope INVALID_REQUEST, a reused id with other content a CONFLICT.
    const code = (expected) => (error) => error.code === expected;
    const v3 = settings(c.branch, 3, { enabled: ['cash'] });
    await assert.rejects(
      applyRegisterSettings(pool, c.branch, { settings: v3, checksum: 'a'.repeat(64) }),
      code('CONFLICT'),
    );
    const foreign = settings(randomUUID(), 3);
    await assert.rejects(
      applyRegisterSettings(pool, c.branch, delivery(foreign)),
      code('CONFLICT'),
    );
    await assert.rejects(
      applyRegisterSettings(pool, c.branch, { ...delivery(v3), extra: true }),
      code('INVALID_REQUEST'),
    );
    await assert.rejects(
      applyRegisterSettings(pool, c.branch, delivery({ ...v2, version: 5 })),
      code('CONFLICT'),
    );
    assert.equal(await count(pool, 'register_settings_receipts'), 9);

    // The guards: snapshots are immutable, the active version only moves forward, a receipt is
    // reported once.
    await assert.rejects(pool.query('DELETE FROM register_settings_snapshots'));
    await assert.rejects(pool.query('UPDATE register_settings_active SET version=1'));
    await assert.rejects(pool.query('DELETE FROM register_settings_receipts'));
    await pool.query('UPDATE register_settings_receipts SET reported_at=clock_timestamp()');
    await assert.rejects(pool.query('UPDATE register_settings_receipts SET reported_at=now()'));
  }));

test('pos_sale mode: a version without an enabled method is rejected NO_ENABLED_PAYMENT; elsewhere it applies', () =>
  withSyncDatabases(async (c) => {
    const pool = c.edge.pool;
    const none = settings(c.branch, 1);
    // payment_required: switching every method off is the operator's choice.
    assert.equal((await applyRegisterSettings(pool, c.branch, delivery(none))).result, 'applied');
    assert.equal(await count(pool, 'pos_sales_setting_changes'), 0);
    assert.equal(
      (
        await applyRegisterSettings(
          pool,
          c.branch,
          delivery(settings(c.branch, 2, { enabled: ['cash', 'marketing'] })),
        )
      ).result,
      'applied',
    );
    await switchMode(pool, c.branch, 'payment_required', 'pos_sale');
    const before = await methodRows(pool, c.branch);
    const audit = await count(pool, 'pos_sales_setting_changes');
    const receipt = await applyRegisterSettings(pool, c.branch, delivery(settings(c.branch, 3)));
    assert.equal(receipt.reason, 'NO_ENABLED_PAYMENT');
    assert.deepEqual(await methodRows(pool, c.branch), before);
    assert.equal(await count(pool, 'pos_sales_setting_changes'), audit);
    assert.equal((await readActiveRegisterSettings(pool, c.branch)).version, 2);
    // One method left on is enough.
    const kaspi = await applyRegisterSettings(
      pool,
      c.branch,
      delivery(settings(c.branch, 4, { enabled: ['kaspi_terminal'] })),
    );
    assert.equal(kaspi.result, 'applied');
    const after = await methodRows(pool, c.branch);
    assert.deepEqual(
      Object.keys(after).filter((code) => after[code].enabled),
      ['kaspi_terminal'],
    );
    assert.equal(
      await count(pool, 'pos_sales_setting_changes', 'reason=$1', [registerSettingsAuditReason(4)]),
      3,
    );
  }));

/** A loopback stand-in for the cloud transport (cloud092 is built separately). */
async function fakeCloud(handler) {
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      const call = { path: req.url, body: JSON.parse(body || 'null'), headers: req.headers };
      calls.push(call);
      const [status, answer] = await handler(call);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// The pull of an edge 032/033 (accepts [1, 2]); edge 034 adds settings schema 3 (Wolt).
test('sync over HTTP as the menu-sync role: 404 unavailable, pull, apply, receipt; a lost receipt is reported next cycle', () =>
  before034((edgeMigrationDirectory) =>
    withSyncDatabases(
      async (c) => {
        const identity = await provisionDevice(c.cloud.pool, c.device);
        const suffix = randomUUID().replaceAll('-', '').slice(0, 20);
        const role = `rs_menu_${suffix}`,
          password = randomBytes(32).toString('hex');
        let restricted;
        let offered = null,
          receiptStatus = 200,
          enabled = false;
        const cloud = await fakeCloud(async ({ path, body }) => {
          if (!enabled) return [404, { code: 'NOT_FOUND' }];
          if (path === '/internal/v1/edge/register-settings/pull')
            return [
              200,
              {
                delivery: body.active?.version >= (offered?.settings.version ?? 0) ? null : offered,
              },
            ];
          if (path === '/internal/v1/edge/register-settings/receipt')
            return receiptStatus === 200
              ? [200, { settings_id: body.settings_id, recorded: true }]
              : [receiptStatus, { code: 'SERVICE_UNAVAILABLE' }];
          return [404, {}];
        });
        try {
          await c.edge.admin.query(
            `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
          );
          // Without the 031 rights the step stays local and quiet.
          await c.edge.pool.query(
            menuSyncWorkerGrants(role, c.edge.schema, { stationPlans: true }),
          );
          const url = new URL(c.edge.config.databaseUrl);
          url.username = role;
          url.password = password;
          restricted = createPool(url.toString(), 2);
          assert.deepEqual(
            await syncRegisterSettingsOnce(restricted, c.branch, cloud.url, identity),
            {
              state: 'grants_missing',
            },
          );
          assert.equal(cloud.calls.length, 0);
          await c.edge.pool.query(
            menuSyncWorkerGrants(role, c.edge.schema, {
              stationPlans: true,
              registerSettings: true,
            }),
          );
          const client = await c.edge.pool.connect();
          try {
            assert.deepEqual(
              await assertMenuSyncPrivileges(client, role, c.edge.schema, {
                databaseDefaultsRevoked: false,
                stationPlans: true,
                registerSettings: true,
              }),
              { role, schema: c.edge.schema, tables: 20, verified: true },
            );
          } finally {
            client.release();
          }
          // The cloud flag is off (404): unavailable, nothing stored.
          assert.deepEqual(
            await syncRegisterSettingsOnce(restricted, c.branch, cloud.url, identity),
            {
              state: 'unavailable',
            },
          );
          enabled = true;
          assert.deepEqual(
            await syncRegisterSettingsOnce(restricted, c.branch, cloud.url, identity),
            {
              state: 'idle',
            },
          );
          // Edge 032: the pull lists the settings schemas it applies.
          assert.deepEqual(cloud.calls.at(-1).body, { active: null, accepts: [1, 2] });
          assert.equal(cloud.calls.at(-1).headers['x-device-id'], c.device);
          offered = delivery(settings(c.branch, 1, { enabled: ['cash'] }));
          assert.deepEqual(
            await syncRegisterSettingsOnce(restricted, c.branch, cloud.url, identity),
            {
              state: 'applied',
              version: 1,
            },
          );
          assert.deepEqual(cloud.calls.at(-1).body, {
            settings_id: offered.settings.settings_id,
            branch_id: c.branch,
            version: 1,
            checksum: offered.checksum,
            result: 'applied',
          });
          assert.equal(
            await count(c.edge.pool, 'register_settings_receipts', 'reported_at IS NULL'),
            0,
          );
          // The method switch went through the 026 guard as the worker role.
          assert.equal((await methodRows(c.edge.pool, c.branch)).cash.enabled, true);
          assert.deepEqual(
            await syncRegisterSettingsOnce(restricted, c.branch, cloud.url, identity),
            {
              state: 'idle',
            },
          );
          assert.deepEqual(cloud.calls.at(-1).body, {
            active: { settings_id: offered.settings.settings_id, version: 1 },
            accepts: [1, 2],
          });
          // A receipt that did not reach the cloud stays durable and goes first next time.
          offered = delivery(settings(c.branch, 2, { patch: { schema_version: 9 } }));
          receiptStatus = 503;
          assert.deepEqual(
            await syncRegisterSettingsOnce(restricted, c.branch, cloud.url, identity),
            {
              state: 'rejected',
              version: 2,
              reason: 'SCHEMA_UNSUPPORTED',
            },
          );
          assert.equal(
            await count(c.edge.pool, 'register_settings_receipts', 'reported_at IS NULL'),
            1,
          );
          receiptStatus = 200;
          assert.deepEqual(
            await syncRegisterSettingsOnce(restricted, c.branch, cloud.url, identity),
            {
              state: 'reported',
              version: 2,
            },
          );
          assert.equal(cloud.calls.at(-1).body.reason, 'SCHEMA_UNSUPPORTED');
          assert.equal(
            await count(c.edge.pool, 'register_settings_receipts', 'reported_at IS NULL'),
            0,
          );
        } finally {
          await restricted?.end();
          await cloud.close();
          await c.edge.admin.query(`DROP OWNED BY ${role}`).catch(() => {});
          await c.edge.admin.query(`DROP ROLE IF EXISTS ${role}`);
        }
      },
      { edgeMigrationDirectory },
    ),
  ));

test('an edge before 031 skips quietly: schema_missing, no request', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pickchick-edge-before-031-'));
  try {
    const source = join(root, 'db', 'edge', 'migrations');
    for (const name of await readdir(source))
      if (/^\d{3}_[a-z_]+\.sql$/.test(name) && name < '031')
        await copyFile(join(source, name), join(dir, name));
    await withSyncDatabases(
      async (c) => {
        const identity = await provisionDevice(c.cloud.pool, c.device);
        const cloud = await fakeCloud(async () => [500, {}]);
        try {
          assert.deepEqual(
            await syncRegisterSettingsOnce(c.edge.pool, c.branch, cloud.url, identity),
            { state: 'schema_missing' },
          );
          assert.equal(cloud.calls.length, 0);
        } finally {
          await cloud.close();
        }
      },
      { edgeMigrationDirectory: dir },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** withSyncDatabases on the edge schema of every migration that sorts before `before`. */
async function withEdgeBefore(before, run) {
  const dir = await mkdtemp(join(tmpdir(), `pickchick-edge-before-${before}-`));
  try {
    const source = join(root, 'db', 'edge', 'migrations');
    for (const name of await readdir(source))
      if (/^\d{3}_[a-z0-9_]+\.sql$/.test(name) && name < before)
        await copyFile(join(source, name), join(dir, name));
    return await withSyncDatabases(run, { edgeMigrationDirectory: dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// «Wolt на кассе» (docs/operations/backoffice-wolt.md): an edge before 034 keeps the eight methods
// of 092 and never takes a Wolt version; the 034 ledger row (the edge lane's migration, simulated
// here by its row only on a schema before 034) is what makes the pull list schema 3 and the menu
// pull wolt_prices.
test('Wolt before edge 034: accepts [1, 2], schema 3 refused, eight names; the 034 row asks for 3 and falls back as 032', () =>
  withEdgeBefore('034', async (c) => {
    const pool = c.edge.pool;
    assert.deepEqual(await registerSettingsReport(pool, c.branch), {
      active: null,
      accepts: [1, 2],
    });
    assert.deepEqual(await advertisedMenuFeatures(pool), ['combo_stops', 'aggregator_prices']);
    const before = await methodRows(pool, c.branch);
    assert.equal('aggregator_wolt' in before, false);
    // A schema 3 version is refused SCHEMA_UNSUPPORTED; nothing of the edge changes.
    const wolt = {
      code: 'aggregator_wolt',
      name: 'Wolt',
      enabled: true,
      fiscal_policy: 'not_required',
      sort: 9,
    };
    const v3 = settings(c.branch, 1, { enabled: ['cash'] });
    v3.schema_version = 3;
    v3.payment_types = [...v3.payment_types, wolt];
    v3.discounts = [];
    assert.equal(
      (await applyRegisterSettings(pool, c.branch, delivery(v3))).reason,
      'SCHEMA_UNSUPPORTED',
    );
    // A schema 1 version that carries aggregator_wolt is not a valid version.
    const bad = settings(c.branch, 2, { enabled: ['cash'] });
    bad.payment_types = [...bad.payment_types, wolt];
    assert.equal(
      (await applyRegisterSettings(pool, c.branch, delivery(bad))).reason,
      'INVALID_SETTINGS',
    );
    assert.deepEqual(await methodRows(pool, c.branch), before);
    // The eight methods of a schema 1/2 version name exactly eight methods for the POS.
    const v = settings(c.branch, 3, { enabled: ['cash'] });
    assert.equal((await applyRegisterSettings(pool, c.branch, delivery(v))).result, 'applied');
    const pos = PosRegisterSettingsSchema.parse(posRegisterSettings(v));
    assert.deepEqual(Object.keys(pos.payment_names).sort(), [...ALL].sort());
    // With the 034 row the pull lists schema 3 and the menu pull wolt_prices.
    await pool.query("INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,'edge')", [
      WOLT_CHANNEL_MIGRATION,
      'f'.repeat(64),
    ]);
    try {
      assert.deepEqual(await registerSettingsReport(pool, c.branch), {
        active: { settings_id: v.settings_id, version: 3 },
        accepts: [1, 2, 3],
      });
      assert.deepEqual(await advertisedMenuFeatures(pool), [
        'combo_stops',
        'aggregator_prices',
        'wolt_prices',
      ]);
      // A cloud before 096 refuses accepts 3 (400): the edge asks again as 032, then as 031.
      const identity = await provisionDevice(c.cloud.pool, c.device);
      let strict = 2;
      const cloud = await fakeCloud(async (call) => {
        if (call.path.endsWith('/receipt'))
          return [200, { settings_id: call.body.settings_id, recorded: true }];
        const accepts = call.body.accepts ?? [1];
        return Math.max(...accepts) > strict
          ? [400, { code: 'INVALID_REQUEST' }]
          : [200, { delivery: null }];
      });
      try {
        // The receipts not reported yet go first (two rejected versions and the applied one).
        for (const version of [1, 2, 3])
          assert.deepEqual(await syncRegisterSettingsOnce(pool, c.branch, cloud.url, identity), {
            state: 'reported',
            version,
          });
        const pulls = () => cloud.calls.filter((call) => call.path.endsWith('/pull'));
        assert.deepEqual(await syncRegisterSettingsOnce(pool, c.branch, cloud.url, identity), {
          state: 'idle',
        });
        const active = { settings_id: v.settings_id, version: 3 };
        assert.deepEqual(
          pulls().map((call) => call.body),
          [
            { active, accepts: [1, 2, 3] },
            { active, accepts: [1, 2] },
          ],
        );
        strict = 1;
        assert.deepEqual(await syncRegisterSettingsOnce(pool, c.branch, cloud.url, identity), {
          state: 'idle',
        });
        assert.deepEqual(
          pulls()
            .slice(2)
            .map((call) => call.body),
          [{ active, accepts: [1, 2, 3] }, { active, accepts: [1, 2] }, { active }],
        );
      } finally {
        await cloud.close();
      }
    } finally {
      await pool.query('DELETE FROM schema_migrations WHERE version=$1', [WOLT_CHANNEL_MIGRATION]);
    }
  }));

// ---- Edge runtime: GET pos/config, the reason gate and the cash in/out types -------------------

const PIN = '2468';
const CASHIER_PIN = '135790';

/** A pos_sale desk (as tests/integration/pos-sales.test.mjs) with every method on. */
async function desk(run) {
  await withSyncDatabases(async (ctx) => {
    const edge = ctx.edge.pool;
    const menu = ctx.menu();
    await applyMenu(edge, ctx.branch, await publishMenu(ctx.cloud.pool, menu));
    const setup = (role, terminal = randomUUID()) => ({
      staff_id: randomUUID(),
      terminal_id: terminal,
      name: 'Синтетический сотрудник',
      role,
    });
    const cashierSetup = setup('cashier');
    await setStaffPin(
      edge,
      ctx.branch,
      staffAuth(await provisionStaff(edge, ctx.branch, cashierSetup)),
      CASHIER_PIN,
    );
    const cashier = await provisionStaff(edge, ctx.branch, cashierSetup);
    const managerSetup = { ...setup('shift_manager', cashier.terminal_id) };
    await setStaffPin(
      edge,
      ctx.branch,
      staffAuth(await provisionStaff(edge, ctx.branch, managerSetup)),
      PIN,
    );
    const manager = await provisionStaff(edge, ctx.branch, managerSetup);
    const prep = randomUUID(),
      assembly = randomUUID();
    await provisionFulfillment(edge, {
      organizationId: ctx.org,
      branchId: ctx.branch,
      deviceId: ctx.device,
      producerId: randomUUID(),
      stations: [
        { id: prep, kind: 'prep', name: 'Synthetic prep' },
        { id: assembly, kind: 'assembly', name: 'Synthetic assembly' },
      ],
      routing: {
        version: 1,
        assemblyStationId: assembly,
        routes: menu.items.map((item) => ({
          productId: item.product_id,
          stationId: prep,
          kind: 'prep',
        })),
      },
    });
    await setOrdering(edge, ctx.branch, staffAuth(manager), randomUUID(), true, {
      expected_version: 1,
    });
    await switchMode(edge, ctx.branch, 'payment_required', 'pos_sale');
    // Every method on through a first version (the operator path of this stage).
    assert.equal(
      (
        await applyRegisterSettings(
          edge,
          ctx.branch,
          delivery(settings(ctx.branch, 1, { enabled: ALL })),
        )
      ).result,
      'applied',
    );
    const shift = randomUUID();
    await edge.query(
      'INSERT INTO local_cash_shifts(id,branch_id,staff_id,terminal_id,opening_cash_minor,sales_mode) VALUES($1,$2,$3,$4,$5,true)',
      [shift, ctx.branch, manager.staff_id, cashier.terminal_id, '500000'],
    );
    await run({
      ...ctx,
      menu,
      cashier,
      manager,
      shift,
      port: localUnpaidExecution({ enabled: true, deviceId: ctx.device }),
    });
  });
}
async function grantApproval(ctx, action, subject) {
  const approval = { approval_id: randomUUID(), token: randomBytes(32).toString('hex') };
  await ctx.edge.pool.query(
    `INSERT INTO local_manager_approvals(id,branch_id,terminal_id,manager_staff_id,requested_by_staff_id,
     action,subject,subject_hash,token_hash,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp()+interval '120 seconds')`,
    [
      approval.approval_id,
      ctx.branch,
      ctx.cashier.terminal_id,
      ctx.manager.staff_id,
      ctx.cashier.staff_id,
      action,
      subject,
      approvalSubjectHash(action, subject),
      hashToken(approval.token),
    ],
  );
  return approval;
}
const cashSale = async (ctx) => {
  const q = await createQuote(ctx.edge.pool, ctx.branch, staffAuth(ctx.cashier), {
    release_id: ctx.menu.release_id,
    service_mode: 'takeaway',
    items: [{ variant_id: ctx.menu.items[0].variant_id, quantity: 1 }],
  });
  return createPosSale(
    ctx.edge.pool,
    ctx.branch,
    staffAuth(ctx.cashier),
    randomUUID(),
    {
      quote_id: q.quote_id,
      service_mode_confirmed: true,
      order_repeated: true,
      tenders: [{ method: 'cash', amount_minor: q.total_minor }],
      cash_tendered_minor: q.total_minor,
    },
    ctx.port,
  );
};
const voidBody = async (ctx, paid, reason_code) => ({
  expected_version: paid.order.version,
  reason_code,
  reason: 'Синтетическая отмена',
  fiscal_sale_issued: false,
  approval: await grantApproval(ctx, 'void', {
    order_id: paid.order.order_id,
    amount_minor: paid.sale.total_minor,
  }).then(({ approval_id, token }) => ({ approval_id, token })),
});
const refundBody = async (ctx, paid, reason_code) => ({
  refund_id: randomUUID(),
  tenders: [{ tender_id: paid.sale.tenders[0].tender_id, amount_minor: '10000' }],
  reason_code,
  reason: 'Синтетический возврат',
  approval: await grantApproval(ctx, 'refund', {
    order_id: paid.order.order_id,
    amount_minor: '10000',
  }).then(({ approval_id, token }) => ({ approval_id, token })),
});
const code = (expected) => (error) => error.code === expected;

test('without a version: register_settings null, the six built-in reasons only, no cash types', () =>
  withSyncDatabases(async (c) => {
    // A desk on an edge whose worker has not applied anything (schema031 present).
    const pool = c.edge.pool;
    const cashier = await provisionStaff(pool, c.branch, {
      staff_id: randomUUID(),
      terminal_id: randomUUID(),
      name: 'Синтетический кассир',
      role: 'cashier',
    });
    const config = await readPosConfig(pool, c.branch, staffAuth(cashier));
    assert.equal(config.register_settings, null);
    // Schema033 appends the desk's last closing balance after the register settings.
    assert.deepEqual(Object.keys(config).slice(-4), [
      'desk_number',
      'kaspi_terminal_link',
      'register_settings',
      'last_closing_balance_minor',
    ]);
    assert.deepEqual(PosConfigSchema.parse(config), config);
  }));

test('pos/config serves the applied version; void/refund reasons and cash types are gated by it', () =>
  desk(async (ctx) => {
    const pool = ctx.edge.pool;
    const config = await readPosConfig(pool, ctx.branch, staffAuth(ctx.cashier));
    const active = await readActiveRegisterSettings(pool, ctx.branch);
    assert.deepEqual(config.register_settings, posRegisterSettings(active.settings));
    assert.deepEqual(PosRegisterSettingsSchema.parse(config.register_settings), {
      version: 1,
      payment_names: NAMES,
      payment_order: ['kaspi_terminal', ...ALL.filter((m) => m !== 'kaspi_terminal')],
      // Active only, by sort: the custom reason first, quality and old_reason hidden.
      removal_reasons: [
        { code: 'spilled', name: 'Пролили', writeoff: true },
        { code: 'guest_changed_mind', name: 'Встроенная 1', writeoff: true },
        { code: 'wrong_order', name: 'Встроенная 2', writeoff: true },
        { code: 'aggregator_cancelled', name: 'Встроенная 4', writeoff: true },
        { code: 'cashier_error', name: 'Встроенная 5', writeoff: false },
        { code: 'other', name: 'Встроенная 6', writeoff: true },
      ],
      cash_types: [
        { code: 'deposit', name: 'Внесение', direction: 'in' },
        { code: 'collection', name: 'Инкассация', direction: 'out' },
        { code: 'imprest', name: 'Подотчёт', direction: 'out' },
      ],
    });
    assert.deepEqual(config.methods.filter((m) => m.enabled).length, ALL.length);

    // Refund and void reasons: only active codes of the version.
    const paid = await cashSale(ctx);
    for (const hidden of ['quality', 'old_reason', 'never_published'])
      await assert.rejects(
        refundPosSale(
          pool,
          ctx.branch,
          staffAuth(ctx.cashier),
          randomUUID(),
          paid.order.order_id,
          await refundBody(ctx, paid, hidden),
        ),
        code('REASON_UNKNOWN'),
      );
    assert.equal(await count(pool, 'pos_refunds'), 0);
    // The approvals of the refused commands stay unspent.
    assert.equal(await count(pool, 'local_manager_approvals', 'consumed_at IS NOT NULL'), 0);
    const refunded = await refundPosSale(
      pool,
      ctx.branch,
      staffAuth(ctx.cashier),
      randomUUID(),
      paid.order.order_id,
      await refundBody(ctx, paid, 'spilled'),
    );
    assert.equal(refunded.refunds[0].reason_code, 'spilled');
    const second = await cashSale(ctx);
    await assert.rejects(
      voidPosSale(
        pool,
        ctx.branch,
        staffAuth(ctx.cashier),
        randomUUID(),
        second.order.order_id,
        await voidBody(ctx, second, 'quality'),
        ctx.port,
      ),
      code('REASON_UNKNOWN'),
    );
    const voided = await voidPosSale(
      pool,
      ctx.branch,
      staffAuth(ctx.cashier),
      randomUUID(),
      second.order.order_id,
      await voidBody(ctx, second, 'cashier_error'),
      ctx.port,
    );
    assert.equal(voided.sale.refunds[0].reason_code, 'cashier_error');
    // The 031 CHECK takes any slug, nothing else.
    assert.deepEqual(
      (await pool.query('SELECT reason_code FROM pos_refunds ORDER BY created_at')).rows.map(
        (row) => row.reason_code,
      ),
      ['spilled', 'cashier_error'],
    );

    // Cash in/out: an active type of the same direction is stored with the movement.
    const move = async (body, key = randomUUID()) =>
      moveCash(pool, ctx.branch, staffAuth(ctx.manager), key, ctx.shift, body);
    const out = { direction: 'out', amount_minor: '20000', reason: 'Сдали в банк' };
    for (const type_code of ['deposit', 'supplier_advance', 'unknown_type'])
      await assert.rejects(move({ ...out, type_code }), code('CASH_TYPE_UNKNOWN'));
    await assert.rejects(move({ ...out, type_code: 'Bad Code' }), code('INVALID_REQUEST'));
    const typed = await move({ ...out, type_code: 'collection' });
    const free = await move({ direction: 'in', amount_minor: '5000', reason: 'Размен' });
    const movements = free.cash_movements;
    assert.deepEqual(
      movements.map(({ reason, type_code, type_name }) => ({ reason, type_code, type_name })),
      [
        { reason: 'Сдали в банк', type_code: 'collection', type_name: 'Инкассация' },
        { reason: 'Размен', type_code: undefined, type_name: undefined },
      ],
    );
    assert.equal('type_code' in movements[1], false);
    assert.equal(typed.expected_cash_minor, (BigInt(free.expected_cash_minor) - 5000n).toString());
    assert.deepEqual(
      (await readCashShift(pool, ctx.branch, staffAuth(ctx.manager), ctx.shift)).cash_movements,
      movements,
    );
    assert.deepEqual(
      (await pool.query('SELECT type_code FROM local_cash_movements ORDER BY created_at')).rows,
      [{ type_code: 'collection' }, { type_code: null }],
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO local_cash_movements(id,branch_id,shift_id,staff_id,direction,amount_minor,reason,type_code)
         VALUES($1,$2,$3,$4,'in',1,'x','Bad')`,
        [randomUUID(), ctx.branch, ctx.shift, ctx.manager.staff_id],
      ),
      (error) => error.code === '23514',
    );
    // A typed movement still cannot take more than the drawer holds.
    await assert.rejects(
      move({ direction: 'out', amount_minor: '99999999', reason: 'Много', type_code: 'imprest' }),
    );

    // A newer version hides the type: it is refused, history keeps its name.
    const v2 = settings(ctx.branch, 2, { enabled: ALL });
    v2.cash_types[2].active = false;
    v2.cash_types[2].name = 'Инкассация банк';
    assert.equal((await applyRegisterSettings(pool, ctx.branch, delivery(v2))).result, 'applied');
    await assert.rejects(move({ ...out, type_code: 'collection' }), code('CASH_TYPE_UNKNOWN'));
    assert.equal(
      (await readCashShift(pool, ctx.branch, staffAuth(ctx.manager), ctx.shift)).cash_movements[0]
        .type_name,
      'Инкассация банк',
    );
  }));

test('HTTP: pos/config with register_settings, REASON_UNKNOWN and CASH_TYPE_UNKNOWN as 409; the restricted runtime reads the version', () =>
  desk(async (ctx) => {
    const role = 'rs_runtime_' + randomUUID().replaceAll('-', ''),
      password = randomBytes(32).toString('hex');
    let pool;
    try {
      await ctx.edge.admin.query(
        `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
      );
      await applyEdgeRuntimeGrants(ctx.edge.pool, role, {
        schema: ctx.edge.schema,
        fulfillment: true,
      });
      for (const table of ['register_settings_active', 'register_settings_snapshots'])
        assert.deepEqual(
          (
            await ctx.edge.pool.query(
              "SELECT has_table_privilege($1,$2,'SELECT') AS sel, has_table_privilege($1,$2,'INSERT,UPDATE,DELETE') AS write",
              [role, table],
            )
          ).rows[0],
          { sel: true, write: false },
        );
      assert.equal(
        (
          await ctx.edge.pool.query(
            `SELECT has_table_privilege($1,'register_settings_receipts','SELECT') OR
              has_column_privilege($1,'pos_payment_methods','enabled','UPDATE') OR
              has_table_privilege($1,'pos_sales_setting_changes','INSERT') AS any`,
            [role],
          )
        ).rows[0].any,
        false,
      );
      const url = new URL(ctx.edge.config.databaseUrl);
      url.username = role;
      url.password = password;
      pool = createPool(url.toString());
      const restricted = await readPosConfig(pool, ctx.branch, staffAuth(ctx.cashier));
      assert.equal(restricted.register_settings.version, 1);
      // A runtime without the read grant answers null and keeps the built-ins.
      await ctx.edge.pool.query(`REVOKE SELECT ON register_settings_active FROM ${role}`);
      assert.equal(
        (await readPosConfig(pool, ctx.branch, staffAuth(ctx.cashier))).register_settings,
        null,
      );
    } finally {
      await pool?.end();
      await ctx.edge.admin.query(`DROP OWNED BY ${role}`).catch(() => {});
      await ctx.edge.admin.query(`DROP ROLE IF EXISTS ${role}`);
    }

    const server = await running(createEdge, {
      ...ctx.edge.config,
      edgeFulfillmentEnabled: true,
      edgeDeviceId: ctx.device,
    });
    try {
      const url = (path) => server.url + '/edge/v1/' + path;
      const config = await request(url('pos/config'), { headers: staffHeaders(ctx.cashier) });
      assert.equal(config.status, 200);
      const body = PosConfigSchema.parse(await config.json());
      assert.equal(body.register_settings.version, 1);
      const paid = await cashSale(ctx);
      const refused = await request(url(`pos/sales/${paid.order.order_id}/refunds`), {
        method: 'POST',
        headers: staffHeaders(ctx.cashier),
        body: JSON.stringify(await refundBody(ctx, paid, 'quality')),
      });
      assert.equal(refused.status, 409);
      const error = ErrorSchema.parse(await refused.json());
      assert.equal(error.code, 'REASON_UNKNOWN');
      const cash = await request(url(`cash-shifts/${ctx.shift}/movements`), {
        method: 'POST',
        headers: staffHeaders(ctx.manager),
        body: JSON.stringify({
          direction: 'in',
          amount_minor: '1000',
          reason: 'Размен',
          type_code: 'imprest',
        }),
      });
      assert.equal(cash.status, 409);
      assert.equal(ErrorSchema.parse(await cash.json()).code, 'CASH_TYPE_UNKNOWN');
      const typed = await request(url(`cash-shifts/${ctx.shift}/movements`), {
        method: 'POST',
        headers: staffHeaders(ctx.manager),
        body: JSON.stringify({
          direction: 'in',
          amount_minor: '1000',
          reason: 'Внесение',
          type_code: 'deposit',
        }),
      });
      assert.ok([200, 201].includes(typed.status), String(typed.status));
      const shift = await typed.json();
      assert.equal(shift.cash_movements.at(-1).type_name, 'Внесение');
    } finally {
      await server.app.close();
    }
  }));
