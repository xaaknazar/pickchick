// «Администрирование», slice 3 «Настройки точки» in the cloud (cloud 102; docs/operations/
// backoffice-admin.md «Срез 3»): the guarded deploy-102 on a 101 cloud, the screen of «Владелец»
// (read, save as a new version, no-op, stale, refusals with their path, bo_audit, the append-only
// ledger, the manager without the right), the receipt texts in register settings schema 4 for an
// edge 038 and the older forms for 034-037, 032/033 and 031, and the start of the business day in
// the sales report and the ОПиУ revenue (unchanged at 00:00). Synthetic names and data only.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  RegisterSettingsAnyPullResponseSchema,
  RegisterSettingsPullResponseSchema,
  RegisterSettingsV2Schema,
  RegisterSettingsV3Schema,
  RegisterSettingsV4Schema,
} from '@pickchick/contracts';
import { hashJson, provisionDevice } from '@pickchick/menu-sync';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import {
  Backoffice,
  BackofficeError,
  SYSTEM_ROLE_IDS,
  branchSettingsDefaults,
  grantBackoffice,
  pullRegisterSettings,
  readSalesReport,
  recordRegisterSettingsReceipt,
  registerSettingsV1Form,
  registerSettingsV2Form,
  registerSettingsV3Form,
  systemRolePermissions,
} from '../../packages/backoffice-core/dist/index.js';
import { revenueByDay } from '../../packages/backoffice-core/dist/expenses.js';
import { D, at, posSale } from '../../packages/backoffice-core/tests/sales-report-fixture.mjs';
import { withSyncDatabases } from '../helpers/sync.mjs';
import { designateFirstOwner } from '../../infra/staging/admin-users-owner.mjs';
import {
  BRANCH_SETTINGS_102_CHANGED,
  MIGRATION_102,
  deployBranchSettings,
} from '../../infra/staging/branch-settings-owner.mjs';
import { branchSettingsGrants } from '../../infra/staging/branch-settings-grants.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
const KEY = randomBytes(32).toString('hex');
const ON = { BACKOFFICE_USERS_ENABLED: 'true', BACKOFFICE_USERS_SERVICE_KEY: KEY };
const OPTIONS = Object.freeze({
  rolesEnabled: true,
  discountsEnabled: true,
  registerSettingsDeliveryEnabled: true,
});
const refused = (code, reason, path) => (e) =>
  e instanceof BackofficeError &&
  e.code === code &&
  (reason === undefined || e.reason === reason) &&
  (path === undefined || e.path === path);
const envelope = (command, reason = 'Синтетические настройки точки') => ({
  request_id: randomUUID(),
  reason,
  command,
});
const save = (expected_version, settings) => ({
  type: 'branch_settings_save',
  expected_version,
  settings,
});
const clone = (v) => JSON.parse(JSON.stringify(v));

async function withEnv(values, run) {
  const previous = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(values))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  try {
    return await run();
  } finally {
    for (const [k, v] of Object.entries(previous))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}

/** withSyncDatabases on the cloud schema of every migration that sorts before `before`. */
async function withCloudBefore(before, run) {
  const dir = await mkdtemp(join(tmpdir(), `pickchick-cloud-before-${before}-`));
  try {
    for (const name of await readdir(MIGRATIONS))
      if (/^\d{3}_[a-z0-9_]+\.sql$/.test(name) && name < before)
        await copyFile(join(MIGRATIONS, name), join(dir, name));
    return await withSyncDatabases(run, { cloudMigrationDirectory: dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The first owner («Владелец», cloud 100) and a manager of the point. */
async function people(c) {
  const person = async (name) => {
    const p = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name,
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, p.actor_id, c.branch, 'manager');
    return p;
  };
  const owner = await person('Синтетический владелец');
  const manager = await person('Синтетический управляющий');
  const client = await c.cloud.pool.connect();
  try {
    await designateFirstOwner(client, owner.actor_id);
  } finally {
    client.release();
  }
  return { owner, manager };
}

const TEXTS = {
  address_kk: 'Алматы қ., Абай даңғылы, 1',
  address_ru: 'г. Алматы, проспект Абая, 1',
  phone: '+77000000000',
  opening_hours: [
    { open: '10:00', close: '22:00' },
    { open: '10:00', close: '22:00' },
    { open: '10:00', close: '22:00' },
    { open: '10:00', close: '22:00' },
    { open: '10:00', close: '02:00' },
    { open: '11:00', close: '24:00' },
    null,
  ],
  business_day_start: 0,
  receipt: {
    thanks_kk: ['Келгеніңізге рахмет!'],
    thanks_ru: ['Спасибо, что пришли!'],
    footer_kk: ['Instagram: @synthetic.point'],
    footer_ru: ['Instagram: @synthetic.point'],
  },
};
const RECEIPT = {
  address_kk: TEXTS.address_kk,
  address_ru: TEXTS.address_ru,
  ...TEXTS.receipt,
};

test('deploy-102 on a 101 cloud: inspect rolls back, deploy adds the ledger with its grants and gives «Владелец» admin.settings; repeat refused', () =>
  withCloudBefore('102', async (c) => {
    const { owner } = await people(c);
    const q = async (sql, params) => (await c.cloud.pool.query(sql, params)).rows;
    const bo = new Backoffice(c.cloud.pool, true, OPTIONS);
    await withEnv(ON, async () => {
      // Before 102: no capability, and the screen is NOT_READY (the rights of a ready role come
      // from the code, roles.ts; the 102 row only mirrors them for the cabinet).
      assert.equal((await bo.read(owner.token, c.branch)).capabilities.branch_settings, undefined);
      await assert.rejects(bo.branchSettings(owner.token, c.branch), refused('NOT_READY'));
      await assert.rejects(
        bo.command(owner.token, c.branch, envelope(save(0, TEXTS))),
        refused('NOT_READY'),
      );
      const [role] = await q('SELECT revision,permissions FROM bo_roles WHERE id=$1', [
        SYSTEM_ROLE_IDS.owner,
      ]);
      assert.equal(role.revision, 2);
      assert.equal(role.permissions.includes('admin.settings'), false);

      const connection = await c.cloud.pool.connect();
      try {
        const name = (await connection.query('SELECT current_user AS name')).rows[0].name;
        await connection.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        const inspected = await deployBranchSettings(connection, MIGRATIONS, {
          inspect: true,
          role: name,
        });
        assert.deepEqual(inspected.applied, [MIGRATION_102]);
        await connection.query('ROLLBACK');
        assert.equal(
          (await connection.query("SELECT to_regclass('bo_branch_settings') t")).rows[0].t,
          null,
        );
        await connection.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        const deployed = await deployBranchSettings(connection, MIGRATIONS, { role: name });
        await connection.query('COMMIT');
        assert.deepEqual(deployed.applied, [MIGRATION_102]);
        assert.deepEqual(Object.keys(deployed.rows), [...BRANCH_SETTINGS_102_CHANGED]);
        assert.deepEqual(deployed.rows, { bo_register_settings: 0, bo_roles: 5 });
        assert.equal(deployed.grants, 'on');
        await connection.query('BEGIN');
        await assert.rejects(
          deployBranchSettings(connection, MIGRATIONS, { role: name }),
          /Already deployed/,
        );
        await connection.query('ROLLBACK');
      } finally {
        connection.release();
      }
      // «Владелец» holds exactly the rights of the code at revision 3, still guarded.
      const [after] = await q('SELECT revision,permissions FROM bo_roles WHERE id=$1', [
        SYSTEM_ROLE_IDS.owner,
      ]);
      assert.deepEqual([after.revision, after.permissions], [3, systemRolePermissions('owner')]);
      assert.equal(
        (await q("SELECT count(*)::int n FROM bo_roles WHERE 'admin.settings'=ANY(permissions)"))[0]
          .n,
        1,
      );
      await assert.rejects(
        c.cloud.pool.query("UPDATE bo_roles SET name='Другая' WHERE id=$1", [
          SYSTEM_ROLE_IDS.owner,
        ]),
      );
      assert.equal((await bo.read(owner.token, c.branch)).capabilities.branch_settings, true);
      const view = await bo.branchSettings(owner.token, c.branch);
      assert.deepEqual([view.version, view.settings], [null, branchSettingsDefaults()]);
    });
  }));

test('«Настройки точки»: read, a new version per save, no-op, stale, refusals with their path, bo_audit, append-only, only «Владелец»', () =>
  withSyncDatabases(async (c) => {
    const { owner, manager } = await people(c);
    const bo = new Backoffice(c.cloud.pool, true, OPTIONS);
    const q = async (sql, params) => (await c.cloud.pool.query(sql, params)).rows;
    await withEnv(ON, async () => {
      const send = (command, token = owner.token, reason) =>
        bo.command(token, c.branch, envelope(command, reason));
      const first = await bo.branchSettings(owner.token, c.branch);
      assert.equal(first.schema_version, 1);
      assert.deepEqual(first.branch.id, c.branch);
      assert.equal(first.branch.timezone, 'Asia/Almaty');
      assert.ok(first.legal_entity === null || typeof first.legal_entity.bin === 'string');
      assert.deepEqual(
        [first.version, first.saved_at, first.history, first.can_edit],
        [null, null, [], true],
      );
      assert.deepEqual(first.settings, branchSettingsDefaults());
      // No register settings version yet: the texts go with the first one.
      assert.equal(first.receipt_delivery.state, 'none');

      // The manager holds no admin.settings: neither the screen nor the command.
      assert.equal(
        (await bo.read(manager.token, c.branch)).capabilities.branch_settings,
        undefined,
      );
      await assert.rejects(bo.branchSettings(manager.token, c.branch), refused('FORBIDDEN'));
      await assert.rejects(send(save(0, TEXTS), manager.token), refused('FORBIDDEN'));
      assert.equal((await bo.read(owner.token, c.branch)).capabilities.branch_settings, true);

      const saved = await send(save(0, TEXTS), owner.token, 'Синтетический адрес и тексты');
      assert.deepEqual(saved, { version: 1, changed: true, register_version: null });
      const view = await bo.branchSettings(owner.token, c.branch);
      assert.deepEqual([view.version, view.settings], [1, TEXTS]);
      assert.equal(view.saved_by, 'Синтетический владелец');
      assert.equal(view.reason, 'Синтетический адрес и тексты');
      assert.equal(view.receipt_delivery.state, 'no_register');
      // The same settings again: a no-op, no version.
      const again = await send(save(1, clone(TEXTS)));
      assert.deepEqual(again, { version: 1, changed: false, register_version: null });
      // A save on an older version is stale; the newest stays.
      await assert.rejects(
        send(save(0, { ...TEXTS, phone: null })),
        refused('CONFLICT', 'BRANCH_SETTINGS_STALE'),
      );
      // Refusals name the field.
      const invalid = [
        [{ ...TEXTS, business_day_start: 45 }, 'settings.business_day_start'],
        [{ ...TEXTS, business_day_start: 390 }, 'settings.business_day_start'],
        [{ ...TEXTS, phone: '87001234567' }, 'settings.phone'],
        [{ ...TEXTS, address_ru: null }, 'settings.address_ru'],
        [{ ...TEXTS, receipt: { ...TEXTS.receipt, thanks_ru: [] } }, 'settings.receipt.thanks_ru'],
        [
          { ...TEXTS, receipt: { ...TEXTS.receipt, footer_kk: ['а'.repeat(49)] } },
          'settings.receipt.footer_kk.0',
        ],
        [
          { ...TEXTS, receipt: { ...TEXTS.receipt, thanks_kk: ['1', '2', '3'] } },
          'settings.receipt.thanks_kk',
        ],
        [{ ...TEXTS, opening_hours: TEXTS.opening_hours.slice(0, 6) }, 'settings.opening_hours'],
        [
          {
            ...TEXTS,
            opening_hours: [{ open: '10:00', close: '10:00' }, ...TEXTS.opening_hours.slice(1)],
          },
          'settings.opening_hours.0.close',
        ],
      ];
      for (const [settings, path] of invalid)
        await assert.rejects(
          send(save(1, settings)),
          refused('INVALID_REQUEST', 'BRANCH_SETTINGS_INVALID', path),
          path,
        );
      // A second version: the start of the business day at 04:00.
      const second = await send(save(1, { ...TEXTS, business_day_start: 240 }));
      assert.deepEqual(second.version, 2);
      const two = await bo.branchSettings(owner.token, c.branch);
      assert.deepEqual(
        two.history.map((h) => h.version),
        [2, 1],
      );
      // Every save is in bo_audit with its reason; the ledger is append-only.
      const audit = await q(
        `SELECT reason,actor_id::text actor,after_value IS NOT NULL after FROM bo_audit
         WHERE branch_id=$1 AND action='branch_settings_save' ORDER BY created_at`,
        [c.branch],
      );
      assert.ok(audit.length >= 2);
      assert.deepEqual(audit[0], {
        reason: 'Синтетический адрес и тексты',
        actor: owner.actor_id,
        after: true,
      });
      assert.ok(audit.every((a) => a.actor === owner.actor_id));
      const rows = await q(
        'SELECT version,business_day_start,actor_id::text FROM bo_branch_settings WHERE branch_id=$1 ORDER BY version',
        [c.branch],
      );
      assert.deepEqual(
        rows.map((r) => [r.version, r.business_day_start, r.actor_id]),
        [
          [1, 0, owner.actor_id],
          [2, 240, owner.actor_id],
        ],
      );
      await assert.rejects(q("UPDATE bo_branch_settings SET reason='Другая'"));
      await assert.rejects(q('DELETE FROM bo_branch_settings'));
      // The database refuses what the screen refuses (a direct insert of one language only).
      await assert.rejects(
        q(
          `INSERT INTO bo_branch_settings(id,branch_id,organization_id,version,address_kk,opening_hours,
             reason,actor_id,request_id) VALUES($1,$2,$3,3,'Тек қазақша','[null,null,null,null,null,null,null]',
             'Синтетика',$4,$5)`,
          [randomUUID(), c.branch, c.org, owner.actor_id, randomUUID()],
        ),
      );

      // The API role gets exactly SELECT and INSERT on the ledger; `off` takes them away.
      const role = 'branch_settings_' + randomUUID().replaceAll('-', '').slice(0, 12);
      await q(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
      const has = async (sql) => (await q(`SELECT ${sql} AS ok`))[0].ok;
      try {
        await q(branchSettingsGrants(role, true, c.cloud.schema));
        assert.equal(
          await has(`has_table_privilege('${role}','bo_branch_settings','SELECT,INSERT')`),
          true,
        );
        for (const right of ['UPDATE', 'DELETE', 'TRUNCATE'])
          assert.equal(
            await has(`has_table_privilege('${role}','bo_branch_settings','${right}')`),
            false,
            right,
          );
        await q(branchSettingsGrants(role, false, c.cloud.schema));
        assert.equal(
          await has(`has_table_privilege('${role}','bo_branch_settings','SELECT')`),
          false,
        );
      } finally {
        await q(`DROP OWNED BY ${role}`);
        await q(`DROP ROLE ${role}`);
      }
    });
  }));

test('register settings schema 4: the receipt block for edge 038, the schema 3 form for 034-037, older forms for 032 and 031; the delivery state', () =>
  withSyncDatabases(async (c) => {
    const { owner, manager } = await people(c);
    const bo = new Backoffice(c.cloud.pool, true, OPTIONS);
    const identity = await provisionDevice(c.cloud.pool, c.device);
    const auth = { deviceId: identity.device_id, token: identity.token };
    const pull = async (body) =>
      RegisterSettingsAnyPullResponseSchema.parse(
        await pullRegisterSettings(c.cloud.pool, auth, body),
      ).delivery;
    const receipt = (settings, checksum, result = 'applied') =>
      recordRegisterSettingsReceipt(c.cloud.pool, auth, {
        settings_id: settings.settings_id,
        branch_id: c.branch,
        version: settings.version,
        checksum,
        result,
      });
    const versions = async () =>
      (
        await c.cloud.pool.query(
          `SELECT version,schema_version,payload,checksum,checksum_v1 FROM bo_register_settings
           WHERE branch_id=$1 ORDER BY version`,
          [c.branch],
        )
      ).rows;
    await withEnv(ON, async () => {
      const state = async () => (await bo.branchSettings(owner.token, c.branch)).receipt_delivery;
      // The first register settings version of the manager: schema 3 (no texts yet).
      const lists = clone(
        (await bo.ops(manager.token, c.branch, 'nomenclature', { register: 'settings' })).payload,
      );
      lists.payment_types.find((t) => t.code === 'cash').enabled = true;
      await bo.command(
        manager.token,
        c.branch,
        envelope({ type: 'register_settings_publish', ...lists }, 'Синтетические справочники'),
      );
      assert.deepEqual(
        (await versions()).map((v) => v.schema_version),
        [3],
      );
      // The owner saves the texts: a schema 4 version in the same command.
      const saved = await bo.command(owner.token, c.branch, envelope(save(0, TEXTS)));
      assert.deepEqual(saved, { version: 1, changed: true, register_version: 2 });
      const rows = await versions();
      assert.deepEqual(
        rows.map((v) => v.schema_version),
        [3, 4],
      );
      const latest = rows.at(-1);
      const stored = RegisterSettingsV4Schema.parse(latest.payload);
      assert.deepEqual(stored.receipt, RECEIPT);
      assert.equal(latest.checksum, hashJson(latest.payload));
      assert.deepEqual(stored.payment_types, rows[0].payload.payment_types);
      assert.equal(latest.checksum_v1, hashJson(registerSettingsV1Form(latest.payload)));
      assert.deepEqual((await state()).state, 'published');
      // A save that only changes the phone sends no new register version.
      const phone = await bo.command(
        owner.token,
        c.branch,
        envelope(save(1, { ...TEXTS, phone: '+77000000001' })),
      );
      assert.deepEqual(phone, { version: 2, changed: true, register_version: null });

      // 038 ([1, 2, 3, 4]): the stored version and checksum.
      const v4 = await pull({ active: null, accepts: [1, 2, 3, 4] });
      assert.deepEqual(v4, { settings: latest.payload, checksum: latest.checksum });
      assert.equal((await state()).state, 'delivered');
      // 034-037 ([1, 2, 3]): the schema 3 form, without the receipt, its own checksum.
      const v3 = await pull({ active: null, accepts: [1, 2, 3] });
      assert.equal(v3.settings.schema_version, 3);
      assert.equal('receipt' in v3.settings, false);
      assert.deepEqual(v3.settings, registerSettingsV3Form(latest.payload));
      assert.equal(RegisterSettingsV3Schema.safeParse(v3.settings).success, true);
      assert.equal(v3.checksum, hashJson(v3.settings));
      assert.notEqual(v3.checksum, latest.checksum);
      // 032/033 ([1, 2]) and 031 (no accepts): the older forms, without the receipt.
      const v2 = await pull({ active: null, accepts: [1, 2] });
      assert.equal(v2.settings.schema_version, 2);
      assert.equal(RegisterSettingsV2Schema.safeParse(v2.settings).success, true);
      assert.deepEqual(v2.settings, registerSettingsV2Form(latest.payload));
      assert.equal(/receipt|Instagram/.test(JSON.stringify(v2.settings)), false);
      const v1 = RegisterSettingsPullResponseSchema.parse(
        await pullRegisterSettings(c.cloud.pool, auth, { active: null }),
      ).delivery;
      assert.equal(v1.settings.schema_version, 1);
      assert.equal(v1.checksum, latest.checksum_v1);
      assert.equal(/receipt|Instagram/.test(JSON.stringify(v1.settings)), false);

      // An edge 037 answers for the schema 3 form: applied without the texts (old_edge).
      await assert.rejects(receipt(v3.settings, 'c'.repeat(64)), { code: 'CONFLICT' });
      await receipt(v3.settings, v3.checksum);
      assert.equal((await state()).state, 'old_edge');
      // Once the edge is 038, the next register publish of the manager carries the texts again
      // as a new version (the edge answered without them), and the edge applies it.
      const republished = await bo.command(
        manager.token,
        c.branch,
        envelope({ type: 'register_settings_publish', ...lists }, 'Синтетические справочники'),
      );
      assert.equal(republished.changed, true);
      const next = await pull({
        active: { settings_id: stored.settings_id, version: stored.version },
        accepts: [1, 2, 3, 4],
      });
      assert.equal(next.settings.schema_version, 4);
      assert.deepEqual(next.settings.receipt, RECEIPT);
      await receipt(next.settings, next.checksum);
      assert.deepEqual(await state(), {
        state: 'applied',
        version: next.settings.version,
        recorded_at: (await state()).recorded_at,
      });

      // Without texts and address (cleared by the owner): a schema 3 version again.
      const cleared = await bo.command(
        owner.token,
        c.branch,
        envelope(
          save(2, {
            ...TEXTS,
            phone: '+77000000001',
            address_kk: null,
            address_ru: null,
            receipt: { thanks_kk: [], thanks_ru: [], footer_kk: [], footer_ru: [] },
          }),
        ),
      );
      assert.equal(typeof cleared.register_version, 'number');
      assert.equal((await versions()).at(-1).schema_version, 3);
      assert.equal((await state()).state, 'none');
    });
  }));

test('the start of the business day: the sales report and the ОПиУ revenue are unchanged at 00:00 and move the night to the day before at 04:00', () =>
  withSyncDatabases(async (c) => {
    const { owner } = await people(c);
    const bo = new Backoffice(c.cloud.pool, true, OPTIONS);
    const db = c.cloud.pool;
    const NOW = new Date('2026-11-22T06:00:00.000Z');
    const shift = randomUUID();
    const sale = (number, day, time, amount) =>
      posSale(db, c, {
        shift,
        number,
        at: at(day, time),
        tenders: [['cash', amount, 'drawer']],
      });
    // 19.11 02:30 (night of the 18th), 19.11 12:00, 19.11 23:55 and 20.11 03:00 (night of the 19th).
    await sale(1, D, '02:30:00', '10000');
    await sale(2, D, '12:00:00', '20000');
    await sale(3, D, '23:55:00', '40000');
    await sale(4, '2026-11-20', '03:00:00', '80000');
    const report = () =>
      readSalesReport(db, c.branch, { start_date: '2026-11-18', end_date: '2026-11-20' }, NOW);
    const days = (r) => r.by_day.map((d) => [d.day, d.checks, d.sales_minor]);
    const revenue = async () => {
      const out = await revenueByDay(db, [c.branch], '2026-11-18', '2026-11-20');
      return Object.fromEntries(
        [...(out.get(c.branch) ?? new Map())].map(([day, types]) => [
          day,
          [...types.values()].reduce((a, v) => a + v, 0n).toString(),
        ]),
      );
    };
    // No version (as before 102): calendar days of Almaty.
    const before = await report();
    const revenueBefore = await revenue();
    assert.deepEqual(days(before), [
      ['2026-11-18', 0, '0'],
      ['2026-11-19', 3, '70000'],
      ['2026-11-20', 1, '80000'],
    ]);
    assert.equal('business_day_start' in before, false);
    assert.deepEqual(revenueBefore, { '2026-11-19': '70000', '2026-11-20': '80000' });
    await withEnv(ON, async () => {
      // A version with 00:00: everything exactly as before.
      await bo.command(owner.token, c.branch, envelope(save(0, TEXTS)));
      assert.deepEqual(await report(), before);
      assert.deepEqual(await revenue(), revenueBefore);
      // 04:00: the night belongs to the day before; the period starts and ends at 04:00.
      await bo.command(
        owner.token,
        c.branch,
        envelope(save(1, { ...TEXTS, business_day_start: 240 })),
      );
      const shifted = await report();
      assert.equal(shifted.business_day_start, '04:00');
      assert.deepEqual(days(shifted), [
        ['2026-11-18', 1, '10000'],
        ['2026-11-19', 3, '140000'],
        ['2026-11-20', 0, '0'],
      ]);
      assert.equal(shifted.period_start, '2026-11-17T23:00:00.000Z');
      assert.equal(shifted.period_end, '2026-11-20T23:00:00.000Z');
      assert.equal(shifted.totals.sales_minor, before.totals.sales_minor);
      assert.deepEqual(await revenue(), { '2026-11-18': '10000', '2026-11-19': '140000' });
      // The hours stay clock hours.
      assert.deepEqual(
        shifted.by_hour?.map((h) => h.hour) ?? null,
        before.by_hour?.map((h) => h.hour) ?? null,
      );
    });
  }));
