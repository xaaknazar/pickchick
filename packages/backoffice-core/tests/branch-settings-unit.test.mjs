// «Администрирование», срез 3 «Настройки точки» (cloud 102, edge 038; docs/operations/
// backoffice-admin.md): the right admin.settings and the ready role of 102, the settings and the
// receipt texts (length, both languages), the schema 4 forms for older edges, the business day
// on its borders, the owner tool and the grants, without a database. PostgreSQL:
// tests/branch-settings.test.mjs. Synthetic ids and texts only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  RegisterReceiptSchema,
  RegisterSettingsSchema,
  RegisterSettingsV2Schema,
  RegisterSettingsV3Schema,
  RegisterSettingsV4Schema,
  RegisterSettingsPullRequestSchema,
  PosRegisterSettingsSchema,
} from '@pickchick/contracts';
import { hashJson } from '@pickchick/menu-sync';
import {
  BACKOFFICE_ALL_PERMISSIONS,
  BRANCH_SETTINGS_PERMISSION,
  BranchSettingsSchema,
  PERMISSION_GROUPS,
  SYSTEM_ROLE_IDS,
  branchSettingsDefaults,
  businessDayOf,
  businessDaySql,
  businessDayStartText,
  businessDayWindow,
  can,
  formAnswered,
  receiptOfSettings,
  registerSettingsStarter,
  registerSettingsV1Form,
  registerSettingsV2Form,
  registerSettingsV3Form,
  roleOfUser,
  salesReportDaySql,
  systemRolePermissions,
} from '../dist/index.js';
import {
  BRANCH_SETTINGS_102_CHANGED,
  MIGRATION_102,
  parseArguments,
} from '../../../infra/staging/branch-settings-owner.mjs';
import {
  BRANCH_SETTINGS_RELATIONS,
  branchSettingsGrants,
} from '../../../infra/staging/branch-settings-grants.mjs';

const CLOUD = fileURLToPath(new URL('../../../db/cloud/migrations/', import.meta.url));
const SQL = readFileSync(CLOUD + MIGRATION_102, 'utf8');
const quoted = (text) => [...text.matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
const clone = (v) => JSON.parse(JSON.stringify(v));

test('right admin.settings: only the ready role «Владелец», never a code role or an own role', () => {
  assert.equal(BRANCH_SETTINGS_PERMISSION, 'admin.settings');
  assert.equal(BACKOFFICE_ALL_PERMISSIONS.at(-1), 'admin.settings');
  for (const code of ['manager', 'shift_manager', 'accountant', 'analyst']) {
    assert.equal(can(code, 'admin.settings'), false, code);
    assert.equal(systemRolePermissions(code).includes('admin.settings'), false, code);
  }
  const owner = roleOfUser({ id: SYSTEM_ROLE_IDS.owner, code: 'owner', system: true });
  assert.ok(can(owner, 'admin.settings'));
  const own = roleOfUser({
    id: randomUUID(),
    code: 'c_own',
    name: 'Синтетическая роль',
    base_role: 'manager',
    permissions: ['reports.read', 'admin.settings', 'admin.users'],
    system: false,
  });
  assert.deepEqual([...own.permissions], ['reports.read']);
  // The «Роли» screen lists it under «Администрирование».
  const admin = PERMISSION_GROUPS.find((g) => g.code === 'admin');
  assert.equal(admin.permissions.find((p) => p.code === 'admin.settings').title, 'Настройки точки');
});

test('102 updates exactly «Владелец» to the rights of the code, revision 3, guard off once', () => {
  const updates = [
    ...SQL.matchAll(/UPDATE bo_roles SET revision=3,[^;]*?ARRAY\[([^\]]*)\]\s*WHERE id='([^']+)'/g),
  ].map((m) => [m[2], quoted(m[1])]);
  assert.deepEqual(
    updates.map(([id]) => id),
    [SYSTEM_ROLE_IDS.owner],
  );
  assert.deepEqual(updates[0][1], systemRolePermissions('owner'));
  assert.match(SQL, /AND system AND revision=2;/);
  assert.equal((SQL.match(/DISABLE TRIGGER bo_roles_guard/g) ?? []).length, 1);
  assert.equal((SQL.match(/ENABLE TRIGGER bo_roles_guard/g) ?? []).length, 1);
  assert.deepEqual([...BRANCH_SETTINGS_102_CHANGED], ['bo_register_settings', 'bo_roles']);
  // No GRANT in the migration: the rights are the owner tool's.
  assert.equal(/\bGRANT\b/.test(SQL), false);
});

const settings = (patch = {}) => ({
  ...branchSettingsDefaults(),
  address_kk: 'Алматы қ., Синтетикалық к-сі, 1',
  address_ru: 'г. Алматы, ул. Синтетическая, 1',
  phone: '+77000000000',
  ...patch,
});

test('settings: hours, start 00:00-06:00 step 30, phone, both languages', () => {
  assert.equal(BranchSettingsSchema.safeParse(branchSettingsDefaults()).success, true);
  assert.equal(BranchSettingsSchema.safeParse(settings()).success, true);
  const bad = (patch) => BranchSettingsSchema.safeParse(settings(patch)).success;
  for (const minutes of [0, 30, 240, 360])
    assert.equal(bad({ business_day_start: minutes }), true, String(minutes));
  for (const minutes of [-30, 15, 390, 1.5])
    assert.equal(bad({ business_day_start: minutes }), false, String(minutes));
  assert.equal(bad({ phone: '87000000000' }), false);
  assert.equal(bad({ phone: '+7700000000' }), false);
  assert.equal(bad({ address_ru: null }), false);
  const hours = branchSettingsDefaults().opening_hours;
  assert.equal(bad({ opening_hours: hours.slice(0, 6) }), false);
  // A day off, past midnight, until 24:00; the same time twice is refused.
  assert.equal(
    bad({
      opening_hours: [
        null,
        { open: '18:00', close: '02:00' },
        { open: '08:00', close: '24:00' },
        ...hours.slice(3),
      ],
    }),
    true,
  );
  assert.equal(
    bad({ opening_hours: [{ open: '10:00', close: '10:00' }, ...hours.slice(1)] }),
    false,
  );
  assert.equal(
    bad({ opening_hours: [{ open: '24:00', close: '10:00' }, ...hours.slice(1)] }),
    false,
  );
});

test('receipt texts: up to 2 lines of 48 characters per language, Kazakh and Russian together', () => {
  const ok = (receipt) =>
    BranchSettingsSchema.safeParse(
      settings({ receipt: { ...branchSettingsDefaults().receipt, ...receipt } }),
    ).success;
  const line48 = 'Қ'.repeat(48);
  assert.equal(ok({ thanks_kk: [line48, 'Екінші жол'], thanks_ru: ['Спасибо!'] }), true);
  assert.equal(ok({ thanks_kk: ['Қ'.repeat(49)], thanks_ru: ['Спасибо!'] }), false);
  assert.equal(ok({ thanks_kk: ['a', 'b', 'c'], thanks_ru: ['Спасибо!'] }), false);
  assert.equal(ok({ thanks_kk: [' Рахмет'], thanks_ru: ['Спасибо'] }), false);
  assert.equal(ok({ thanks_kk: ['Рахмет\nжол'], thanks_ru: ['Спасибо'] }), false);
  assert.equal(ok({ thanks_kk: ['Рахмет'], thanks_ru: [] }), false);
  assert.equal(ok({ footer_kk: [], footer_ru: ['@pickchick'] }), false);
  assert.equal(ok({ footer_kk: ['@pickchick'], footer_ru: ['@pickchick'] }), true);
  // The refusal points at the language that is missing.
  const r = BranchSettingsSchema.safeParse(
    settings({ receipt: { ...branchSettingsDefaults().receipt, thanks_kk: ['Рахмет'] } }),
  );
  assert.deepEqual(r.error.issues[0].path, ['receipt', 'thanks_ru']);
  // The block of a register settings version: the address of the settings and the texts.
  const block = receiptOfSettings(
    settings({
      receipt: {
        ...branchSettingsDefaults().receipt,
        thanks_kk: ['Рахмет'],
        thanks_ru: ['Спасибо'],
      },
    }),
  );
  assert.deepEqual(Object.keys(block), [
    'address_kk',
    'address_ru',
    'thanks_kk',
    'thanks_ru',
    'footer_kk',
    'footer_ru',
  ]);
  assert.equal(RegisterReceiptSchema.safeParse(block).success, true);
  assert.equal(RegisterReceiptSchema.safeParse({ ...block, thanks_ru: [] }).success, false);
});

test('schema 4: receipt only there; older edges get the schema 3, 2 and 1 forms without it', () => {
  const receipt = {
    address_kk: 'Алматы қ., Синтетикалық к-сі, 1',
    address_ru: 'г. Алматы, ул. Синтетическая, 1',
    thanks_kk: ['Рахмет!'],
    thanks_ru: ['Спасибо!'],
    footer_kk: [],
    footer_ru: [],
  };
  const base = {
    settings_id: randomUUID(),
    branch_id: randomUUID(),
    version: 7,
    published_at: '2026-12-05T06:00:00.000Z',
    ...registerSettingsStarter(true),
    discounts: [],
  };
  const v4 = RegisterSettingsV4Schema.parse({ schema_version: 4, ...base, receipt });
  // An empty block is never schema 4; schema 3 never carries one.
  const empty = { ...receipt, address_kk: null, address_ru: null, thanks_kk: [], thanks_ru: [] };
  assert.equal(
    RegisterSettingsV4Schema.safeParse({ schema_version: 4, ...base, receipt: empty }).success,
    false,
  );
  assert.equal(
    RegisterSettingsV3Schema.safeParse({ schema_version: 3, ...base, receipt }).success,
    false,
  );
  const v3 = registerSettingsV3Form(v4);
  assert.equal(v3.schema_version, 3);
  assert.equal('receipt' in v3, false);
  assert.deepEqual(
    Object.keys(v3),
    Object.keys(v4).filter((k) => k !== 'receipt'),
  );
  assert.equal(RegisterSettingsV3Schema.safeParse(v3).success, true);
  // Exactly what a schema 3 version of the same content gives the older edges.
  const plain = RegisterSettingsV3Schema.parse({ schema_version: 3, ...base });
  assert.equal(hashJson(v3), hashJson(plain));
  assert.equal(hashJson(registerSettingsV2Form(v4)), hashJson(registerSettingsV2Form(plain)));
  assert.equal(hashJson(registerSettingsV1Form(v4)), hashJson(registerSettingsV1Form(plain)));
  assert.equal(RegisterSettingsV2Schema.safeParse(registerSettingsV2Form(v4)).success, true);
  assert.equal(RegisterSettingsSchema.safeParse(registerSettingsV1Form(v4)).success, true);
  assert.equal(/receipt|Рахмет/.test(JSON.stringify(registerSettingsV1Form(v4))), false);
  // Older versions are their own schema 3 form.
  assert.equal(registerSettingsV3Form(plain), plain);
  // The receipt names the form the edge took.
  assert.equal(formAnswered(v4, hashJson(v4)), v4);
  assert.deepEqual(formAnswered(v4, hashJson(v3)), v3);
  assert.deepEqual(
    formAnswered(v4, hashJson(registerSettingsV2Form(v4))),
    registerSettingsV2Form(v4),
  );
  // accepts: 4 with 1-3 (edge 038); a cloud before 102 refused it (the edge then asks [1, 2, 3]).
  assert.equal(
    RegisterSettingsPullRequestSchema.safeParse({ active: null, accepts: [1, 2, 3, 4] }).success,
    true,
  );
  assert.equal(
    RegisterSettingsPullRequestSchema.safeParse({ active: null, accepts: [1, 2, 3, 5] }).success,
    false,
  );
  // pos/config of an edge 038 may say the receipt; an older POS ignores the key.
  assert.equal(
    PosRegisterSettingsSchema.safeParse({
      version: 1,
      payment_names: {},
      payment_order: [],
      removal_reasons: [],
      cash_types: [],
      receipt,
    }).success,
    true,
  );
});

test('business day: (Almaty time - start)::date on 23:59, 00:00 and the start', () => {
  // 2026-12-05 23:59 Almaty = 18:59Z; 2026-12-06 00:00 = 19:00Z of the 5th.
  assert.equal(businessDayOf('2026-12-05T18:59:00Z', 0), '2026-12-05');
  assert.equal(businessDayOf('2026-12-05T19:00:00Z', 0), '2026-12-06');
  // With 04:00: 00:00 and 03:59 still belong to the 5th, 04:00 starts the 6th.
  assert.equal(businessDayOf('2026-12-05T19:00:00Z', 240), '2026-12-05');
  assert.equal(businessDayOf('2026-12-05T22:59:00Z', 240), '2026-12-05');
  assert.equal(businessDayOf('2026-12-05T23:00:00Z', 240), '2026-12-06');
  assert.equal(businessDayOf('2026-12-05T18:59:00Z', 240), '2026-12-05');
  assert.equal(businessDayOf('2026-12-06T01:00:00Z', 360), '2026-12-06');
  assert.equal(businessDayOf('2026-12-06T00:59:00Z', 360), '2026-12-05');
  assert.throws(() => businessDayOf(0, 45));
  assert.equal(businessDayStartText(0), '00:00');
  assert.equal(businessDayStartText(270), '04:30');
  // The window of the days 1..2: [01 + S, 03 + S).
  assert.deepEqual(businessDayWindow('2026-12-01', '2026-12-02', 0), {
    start: new Date('2026-11-30T19:00:00Z'),
    end: new Date('2026-12-02T19:00:00Z'),
  });
  assert.deepEqual(businessDayWindow('2026-12-01', '2026-12-02', 240), {
    start: new Date('2026-11-30T23:00:00Z'),
    end: new Date('2026-12-02T23:00:00Z'),
  });
  // With 00:00 the SQL of the reports is exactly the one of before.
  assert.equal(
    businessDaySql('c.occurred_at', 0),
    "(c.occurred_at AT TIME ZONE 'Asia/Almaty')::date",
  );
  const before = `SELECT s.business_date::text AS day,(r.created_at AT TIME ZONE 'Asia/Almaty')::date::text,
    extract(hour FROM c.occurred_at AT TIME ZONE 'Asia/Almaty') FROM x WHERE s.business_date BETWEEN $2::date AND $3::date`;
  assert.equal(salesReportDaySql(before, 0), before);
  const shifted = salesReportDaySql(before, 240);
  assert.equal(shifted.includes('s.business_date'), false);
  assert.match(
    shifted,
    /\(\(s\.sold_at AT TIME ZONE 'Asia\/Almaty'\) - interval '240 minutes'\)::date/,
  );
  assert.match(
    shifted,
    /\(\(r\.created_at AT TIME ZONE 'Asia\/Almaty'\) - interval '240 minutes'\)::date::text/,
  );
  // Hours stay clock hours.
  assert.match(shifted, /extract\(hour FROM c\.occurred_at AT TIME ZONE 'Asia\/Almaty'\)/);
  assert.throws(() => businessDaySql('x', 400));
});

test('owner tool: inspect-102 and deploy-102 without arguments, grants on|off; grants SQL', () => {
  assert.deepEqual(parseArguments(['inspect-102']), { command: 'inspect-102' });
  assert.deepEqual(parseArguments(['deploy-102']), { command: 'deploy-102' });
  assert.deepEqual(parseArguments(['grants', 'off']), { command: 'grants', enabled: false });
  for (const argv of [['deploy-102', 'x'], ['grants'], ['grants', 'write'], ['deploy-101'], []])
    assert.throws(() => parseArguments(argv));
  assert.deepEqual([...BRANCH_SETTINGS_RELATIONS], ['bo_branch_settings']);
  const on = branchSettingsGrants('pickchick_app', true);
  assert.match(on, /GRANT SELECT, INSERT ON "public"\."bo_branch_settings" TO "pickchick_app"/);
  assert.equal(/UPDATE|DELETE/.test(on), false);
  assert.equal(/GRANT/.test(branchSettingsGrants('pickchick_app', false)), false);
  assert.throws(() => branchSettingsGrants('bad role', true));
  assert.throws(() => branchSettingsGrants('pickchick_app', 'on'));
  // Clone stays a plain copy (no shared arrays between the defaults of two reads).
  const a = branchSettingsDefaults();
  clone(a).opening_hours[0].open = '09:00';
  assert.equal(a.opening_hours[0].open, '10:00');
});
