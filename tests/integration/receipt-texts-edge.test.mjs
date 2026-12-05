// «Настройки точки» on the cash desk (docs/operations/backoffice-admin.md «Срез 3», edge 038): the
// menu-sync worker takes settings schema 4 (schema 3 plus the receipt texts and the address) only
// with 038 in the ledger, pulls with accepts [1, 2, 3, 4] and falls back to [1, 2, 3] on a cloud
// before 102; GET pos/config names the texts. The guarded 037 -> 038 step widens one CHECK and
// changes no row and no right. Synthetic data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  applyRegisterSettings,
  hashJson,
  provisionDevice,
  readActiveRegisterSettings,
  registerSettingsReport,
  syncRegisterSettingsOnce,
  RECEIPT_TEXTS_MIGRATION,
} from '@pickchick/menu-sync';
import { provisionStaff, readPosConfig } from '@pickchick/local-orders';
import {
  PosConfigSchema,
  REGISTER_BUILTIN_REASON_CODES,
  REGISTER_LEGACY_PAYMENT_METHODS,
} from '@pickchick/contracts';
import { receiptTextsMigration } from '../../infra/windows/receipt-texts-upgrade-db.mjs';
import { withSyncDatabases } from '../helpers/sync.mjs';
import { staffAuth } from '../helpers/orders.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

const RECEIPT = {
  address_kk: 'Алматы қ., Абай даңғылы, 1',
  address_ru: 'г. Алматы, проспект Абая, 1',
  thanks_kk: ['Келгеніңізге рахмет!', 'Тағы күтеміз'],
  thanks_ru: ['Спасибо, что пришли!', 'Ждём снова'],
  footer_kk: ['Instagram: @synthetic.point'],
  footer_ru: ['Instagram: @synthetic.point'],
};

/** A full schema 3 version (nine methods with Wolt) for `branch`; with `receipt` schema 4. */
function settings(branch, version, receipt = null) {
  const methods = [...REGISTER_LEGACY_PAYMENT_METHODS, 'aggregator_wolt'];
  return {
    schema_version: receipt ? 4 : 3,
    settings_id: randomUUID(),
    branch_id: branch,
    version,
    published_at: '2026-12-05T06:00:00.000Z',
    payment_types: methods.map((code, index) => ({
      code,
      name: `Способ ${index + 1}`,
      enabled: code === 'cash',
      fiscal_policy: ['cash', 'kaspi_terminal', 'kaspi_manual'].includes(code)
        ? 'manual_webkassa'
        : 'not_required',
      sort: index,
    })),
    removal_reasons: REGISTER_BUILTIN_REASON_CODES.map((code, index) => ({
      code,
      name: `Причина ${index + 1}`,
      writeoff: code !== 'cashier_error',
      active: true,
      sort: index,
    })),
    cash_types: [],
    discounts: [],
    ...(receipt ? { receipt } : {}),
  };
}
const delivery = (value) => ({ settings: value, checksum: hashJson(value) });

async function fakeCloud(handler) {
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      const call = { path: req.url, body: JSON.parse(body || 'null') };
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

const cashier = (pool, branch) =>
  provisionStaff(pool, branch, {
    staff_id: randomUUID(),
    terminal_id: randomUUID(),
    name: 'Синтетический кассир',
    role: 'cashier',
  });

test('edge 038: accepts [1, 2, 3, 4], a schema 4 version applies and pos/config names its receipt texts', () =>
  withSyncDatabases(async (c) => {
    const pool = c.edge.pool;
    assert.deepEqual(await registerSettingsReport(pool, c.branch), {
      active: null,
      accepts: [1, 2, 3, 4],
    });
    const v4 = settings(c.branch, 1, RECEIPT);
    assert.equal((await applyRegisterSettings(pool, c.branch, delivery(v4))).result, 'applied');
    assert.deepEqual((await readActiveRegisterSettings(pool, c.branch))?.settings.receipt, RECEIPT);
    const stored = (
      await pool.query(
        'SELECT schema_version FROM register_settings_snapshots WHERE settings_id=$1',
        [v4.settings_id],
      )
    ).rows;
    assert.deepEqual(stored, [{ schema_version: 4 }]);
    const config = await readPosConfig(pool, c.branch, staffAuth(await cashier(pool, c.branch)));
    assert.deepEqual(config.register_settings.receipt, RECEIPT);
    assert.deepEqual(PosConfigSchema.parse(config), config);
    // A schema 4 version without a receipt block that says something is not a valid version.
    const empty = settings(c.branch, 2, {
      address_kk: null,
      address_ru: null,
      thanks_kk: [],
      thanks_ru: [],
      footer_kk: [],
      footer_ru: [],
    });
    assert.equal(
      (await applyRegisterSettings(pool, c.branch, delivery(empty))).reason,
      'INVALID_SETTINGS',
    );
    // A line over 48 characters is refused too; the active version stays.
    const long = settings(c.branch, 3, { ...RECEIPT, thanks_ru: ['Я'.repeat(49)] });
    assert.equal(
      (await applyRegisterSettings(pool, c.branch, delivery(long))).reason,
      'INVALID_SETTINGS',
    );
    // A schema 3 version after it serves no receipt block: the printer prints its own lines.
    const v3 = settings(c.branch, 4);
    assert.equal((await applyRegisterSettings(pool, c.branch, delivery(v3))).result, 'applied');
    const after = await readPosConfig(pool, c.branch, staffAuth(await cashier(pool, c.branch)));
    assert.equal('receipt' in after.register_settings, false);
  }));

test('edge 037 (no 038 row): accepts [1, 2, 3], schema 4 refused SCHEMA_UNSUPPORTED; a cloud before 102 answers 400 and 038 asks again as 034', () =>
  withSyncDatabases(async (c) => {
    const pool = c.edge.pool;
    await pool.query('DELETE FROM schema_migrations WHERE version=$1', [RECEIPT_TEXTS_MIGRATION]);
    try {
      assert.deepEqual(await registerSettingsReport(pool, c.branch), {
        active: null,
        accepts: [1, 2, 3],
      });
      assert.equal(
        (await applyRegisterSettings(pool, c.branch, delivery(settings(c.branch, 1, RECEIPT))))
          .reason,
        'SCHEMA_UNSUPPORTED',
      );
    } finally {
      await pool.query(
        "INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,'a9f05e72413e20ae3c5eff696f9664b8af3509fc17637101fdcef62049886cbe','edge')",
        [RECEIPT_TEXTS_MIGRATION],
      );
    }
    const identity = await provisionDevice(c.cloud.pool, c.device);
    let strict = 3;
    const cloud = await fakeCloud(async (call) => {
      if (call.path.endsWith('/receipt'))
        return [200, { settings_id: call.body.settings_id, recorded: true }];
      const accepts = call.body.accepts ?? [1];
      return Math.max(...accepts) > strict
        ? [400, { code: 'INVALID_REQUEST' }]
        : [200, { delivery: null }];
    });
    try {
      // The rejected schema 4 version is reported first.
      assert.deepEqual(await syncRegisterSettingsOnce(pool, c.branch, cloud.url, identity), {
        state: 'reported',
        version: 1,
      });
      const pulls = () =>
        cloud.calls.filter((call) => call.path.endsWith('/pull')).map((call) => call.body);
      assert.deepEqual(await syncRegisterSettingsOnce(pool, c.branch, cloud.url, identity), {
        state: 'idle',
      });
      assert.deepEqual(pulls(), [
        { active: null, accepts: [1, 2, 3, 4] },
        { active: null, accepts: [1, 2, 3] },
      ]);
      // A cloud before 096 as well: [1, 2], then without accepts.
      strict = 1;
      assert.deepEqual(await syncRegisterSettingsOnce(pool, c.branch, cloud.url, identity), {
        state: 'idle',
      });
      assert.deepEqual(pulls().slice(2), [
        { active: null, accepts: [1, 2, 3, 4] },
        { active: null, accepts: [1, 2, 3] },
        { active: null, accepts: [1, 2] },
        { active: null },
      ]);
    } finally {
      await cloud.close();
    }
  }));

test('receipt-texts-upgrade-db: 037 -> 038 widens the snapshot CHECK only; inspect changes nothing, repeat is a no-op, a changed CHECK or branch is refused', () =>
  withEdgeBefore('038', async (c) => {
    const pool = c.edge.pool;
    const tool = async (options) => {
      const client = await pool.connect();
      try {
        return await receiptTextsMigration(client, {
          appRoot: root,
          branchId: c.branch,
          schema: c.edge.schema,
          ...options,
        });
      } finally {
        client.release();
      }
    };
    const check = async () =>
      (
        await pool.query(
          `SELECT pg_get_constraintdef(oid) def FROM pg_constraint
           WHERE conname='register_settings_snapshots_schema_version_check'
             AND conrelid='register_settings_snapshots'::regclass`,
        )
      ).rows.map((r) => r.def);
    const v3 = settings(c.branch, 1);
    assert.equal((await applyRegisterSettings(pool, c.branch, delivery(v3))).result, 'applied');
    const before = await check();
    assert.equal(before.length, 1);
    assert.match(before[0], /schema_version = ANY \(ARRAY\[1, 2, 3\]\)/);
    const inspected = await tool({ mode: 'inspect' });
    assert.deepEqual(
      [
        inspected.migrations,
        inspected.applied,
        inspected.alreadyInstalled,
        inspected.receiptSnapshots,
      ],
      [37, false, false, 0],
    );
    assert.deepEqual(await check(), before);
    await assert.rejects(tool({ mode: 'inspect', branchId: randomUUID() }), /Branch differs/);
    await assert.rejects(tool({ mode: 'other' }), /Invalid mode/);
    const applied = await tool({ mode: 'apply' });
    assert.deepEqual([applied.migrations, applied.applied], [38, true]);
    const widened = await check();
    assert.match(widened[0], /schema_version = ANY \(ARRAY\[1, 2, 3, 4\]\)/);
    assert.match(widened[0], /'receipt'/);
    assert.equal((await tool({ mode: 'inspect' })).alreadyInstalled, true);
    assert.equal((await tool({ mode: 'apply' })).applied, false);
    // The snapshot of before is still the active version; a schema 4 one now applies.
    assert.equal((await readActiveRegisterSettings(pool, c.branch))?.settings_id, v3.settings_id);
    const v4 = settings(c.branch, 2, RECEIPT);
    assert.equal((await applyRegisterSettings(pool, c.branch, delivery(v4))).result, 'applied');
    // A schema 4 row without its receipt object (or a schema 3 row with one) is refused by the
    // CHECK itself.
    const raw = (schema, payload) =>
      pool.query(
        `INSERT INTO register_settings_snapshots(settings_id,branch_id,version,schema_version,payload,checksum)
         VALUES($1,$2,$3,$4,$5,$6)`,
        [payload.settings_id, c.branch, payload.version, schema, payload, 'b'.repeat(64)],
      );
    const bare = { ...settings(c.branch, 3), schema_version: 4 };
    await assert.rejects(raw(4, bare), /register_settings_snapshots_schema_version_check/);
    const extra = { ...settings(c.branch, 3, RECEIPT), schema_version: 3 };
    await assert.rejects(raw(3, extra), /register_settings_snapshots_schema_version_check/);
    // A CHECK changed by hand is refused (here: back to the 034 form while the ledger says 038).
    await pool.query(`ALTER TABLE register_settings_snapshots
      DROP CONSTRAINT register_settings_snapshots_schema_version_check`);
    await assert.rejects(tool({ mode: 'inspect' }), /snapshot check differs/);
  }));
