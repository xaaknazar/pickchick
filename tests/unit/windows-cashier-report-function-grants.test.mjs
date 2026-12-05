// 18.11.2026 (cutover 19.11): the additive EXECUTE tool for the cashier report and sales helpers
// that invoker triggers call as the edge runtime and the fulfillment worker on a native edge
// (PUBLIC EXECUTE revoked by native-foundation-db.mjs). Plan per schema, names bound to the
// migrations, nothing but EXECUTE, and a CLI that refuses anything but the local edge owner.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  KASPI_SCHEMA_ROW,
  POS_PAIRING_SCHEMA_ROW,
  REGISTER_SETTINGS_SCHEMA_ROW,
  POS_DISCOUNTS_SCHEMA_ROW,
  CASH_SHIFT_WITHDRAWAL_SCHEMA_ROW,
  WOLT_SCHEMA_ROW,
  STAFF_ROSTER_SCHEMA_ROW,
  PERSONAL_SHIFTS_SCHEMA_ROW,
  EVENT_JOURNAL_SCHEMA_ROW,
  RECEIPT_TEXTS_SCHEMA_ROW,
  OWNER_FUNCTIONS,
  PINNED_MIN,
  REPORT_FUNCTIONS,
  RUNTIME_ROLE,
  SALES_FUNCTIONS,
  WORKER_FUNCTIONS,
  WORKER_ROLES,
  functionGrantPlan,
} from '../../infra/windows/cashier-report-function-grants.mjs';

const windows = new URL('../../infra/windows/', import.meta.url);
const migrations = new URL('../../db/edge/migrations/', import.meta.url);
const migration = (name) => readFile(new URL(name, migrations), 'utf8');

test('functionGrantPlan: report helpers from schema016, sales helpers from schema026, worker gets the order report only', () => {
  for (const length of [15, 39, 16.5, '28', undefined])
    assert.throws(() => functionGrantPlan(length), /Reviewed schema016 to schema038 required/);
  const runtime = (fns) => fns.map((fn) => ({ role: RUNTIME_ROLE, fn }));
  assert.deepEqual(functionGrantPlan(16), runtime(REPORT_FUNCTIONS));
  assert.deepEqual(functionGrantPlan(25), runtime(REPORT_FUNCTIONS));
  assert.deepEqual(functionGrantPlan(26), runtime([...REPORT_FUNCTIONS, ...SALES_FUNCTIONS]));
  assert.deepEqual(functionGrantPlan(28, { workerRoles: [...WORKER_ROLES] }), [
    ...runtime([...REPORT_FUNCTIONS, ...SALES_FUNCTIONS]),
    { role: 'pickchick_fulfillment_sync', fn: 'append_cashier_order_report(uuid)' },
    { role: 'pickchick_fulfillment_worker', fn: 'append_cashier_order_report(uuid)' },
  ]);
  // The reviewed Kaspi 029 (test cashier) adds no helper: exactly the 028 plan.
  assert.deepEqual(
    functionGrantPlan(29, { workerRoles: [...WORKER_ROLES] }),
    functionGrantPlan(28, { workerRoles: [...WORKER_ROLES] }),
  );
  // The reviewed pairing 030 (ADR-0020) only widens a CHECK: exactly the 028 plan as well.
  assert.deepEqual(
    functionGrantPlan(30, { workerRoles: [...WORKER_ROLES] }),
    functionGrantPlan(28, { workerRoles: [...WORKER_ROLES] }),
  );
  // The reviewed register settings 031 adds trigger functions only: the 028 plan again.
  assert.deepEqual(
    functionGrantPlan(31, { workerRoles: [...WORKER_ROLES] }),
    functionGrantPlan(28, { workerRoles: [...WORKER_ROLES] }),
  );
  // The reviewed POS discounts 032 only widens a CHECK: the 028 plan again.
  assert.deepEqual(
    functionGrantPlan(32, { workerRoles: [...WORKER_ROLES] }),
    functionGrantPlan(28, { workerRoles: [...WORKER_ROLES] }),
  );
  // The reviewed cash shift withdrawal 033 adds a column and a CHECK only: the 028 plan again.
  assert.deepEqual(
    functionGrantPlan(33, { workerRoles: [...WORKER_ROLES] }),
    functionGrantPlan(28, { workerRoles: [...WORKER_ROLES] }),
  );
  assert.deepEqual(WORKER_FUNCTIONS, ['append_cashier_order_report(uuid)']);
  for (const options of [
    { runtimeRole: 'Pickchick' },
    { runtimeRole: 'a;b' },
    { workerRoles: ['x"y'] },
  ])
    assert.throws(() => functionGrantPlan(28, options), /Invalid identifier/);
  // The POS sync login must hold no EXECUTE at all (native-pos-sync-db.mjs): never planned.
  assert.ok(!WORKER_ROLES.includes('pickchick_pos_sync'));
});

test('the planned helpers are the invoker functions the migrations call from triggers and code', async () => {
  const m016 = await migration('016_edge_cashier_reports.sql');
  const m026 = await migration('026_edge_pos_sales.sql');
  const signature = (fn) => {
    const [, name, args] = /^([a-z_]+)\(([a-z,]*)\)$/.exec(fn);
    return { name, args: args ? args.split(',') : [] };
  };
  const defined = (text, fn) => {
    const { name, args } = signature(fn);
    const match = new RegExp(
      `CREATE (?:OR REPLACE )?FUNCTION ${name}\\(([^)]*)\\)[^$]*?(LANGUAGE \\w+[^$]*?)AS \\$\\$`,
    ).exec(text);
    assert.ok(match, fn);
    // IN arguments only, as regprocedure prints them.
    const types = match[1]
      .split(',')
      .map((a) => a.trim())
      .filter((a) => a && !a.startsWith('OUT '))
      .map((a) => a.split(/\s+/).at(-1));
    assert.deepEqual(types, args, fn);
    // Attributes may stand before the body or after it, up to the end of the statement.
    const end = text.indexOf('$$', match.index + match[0].length);
    const tail = text.slice(end + 2, text.indexOf(';', end + 2));
    assert.doesNotMatch(match[2] + tail, /SECURITY DEFINER/, fn);
  };
  for (const fn of REPORT_FUNCTIONS) defined(m016, fn);
  for (const fn of SALES_FUNCTIONS) defined(m026, fn);
  // The 016 trigger calls both report helpers as the role that wrote the row.
  assert.match(m016, /PERFORM append_cashier_shift_report\(NEW\.id\)/);
  assert.match(m016, /PERFORM append_cashier_order_report\(NEW\.local_order_id\)/);
  assert.match(m016, /AFTER INSERT OR UPDATE ON fulfillment_reservations/);
  // Reported owner-rights functions exist as definers in their own migrations.
  assert.deepEqual(OWNER_FUNCTIONS, [
    'edge_restore_fence(boolean)',
    'fulfillment_display_allocate(uuid)',
  ]);
});

test('029 is accepted only as the reviewed Kaspi file: trigger functions only, nothing replaced', async () => {
  assert.deepEqual(Object.keys(KASPI_SCHEMA_ROW), ['scope', 'version', 'checksum']);
  assert.equal(KASPI_SCHEMA_ROW.scope, 'edge');
  assert.match(KASPI_SCHEMA_ROW.version, /^029_[a-z_]+\.sql$/);
  assert.match(KASPI_SCHEMA_ROW.checksum, /^[a-f0-9]{64}$/);
  const ledger = JSON.parse(
    await readFile(new URL('native-edge-backup-ledger.json', windows), 'utf8'),
  );
  assert.ok(ledger.length >= PINNED_MIN);
  const files = (await readdir(migrations)).filter((name) => name.startsWith('029_'));
  if (files.length === 0) {
    // The cutover branch ends at 028; the Kaspi 029 runs on the test cashier only.
    assert.equal(ledger.length, PINNED_MIN);
    return;
  }
  // Once 029 is in this repository it must be the reviewed file, or this tool is reviewed again.
  assert.deepEqual(files, [KASPI_SCHEMA_ROW.version]);
  const text = await migration(KASPI_SCHEMA_ROW.version);
  assert.equal(createHash('sha256').update(text).digest('hex'), KASPI_SCHEMA_ROW.checksum);
  const { version, checksum, scope } = ledger[PINNED_MIN];
  assert.deepEqual({ scope, version, checksum }, KASPI_SCHEMA_ROW);
  const created = [...text.matchAll(/CREATE (OR REPLACE )?FUNCTION (\w+)\(\) RETURNS (\w+)/g)];
  assert.equal(created.length, (text.match(/CREATE (?:OR REPLACE )?FUNCTION/g) ?? []).length);
  assert.ok(created.length > 0);
  for (const [, replace, name, returns] of created) {
    assert.equal(replace, undefined, name);
    assert.equal(returns, 'trigger', name);
  }
  assert.doesNotMatch(text, /SECURITY DEFINER|GRANT |REVOKE /);
  // Its triggers call built-ins only: no earlier non-trigger edge function is named in it.
  const earlier = (await readdir(migrations)).filter((name) => /^0(0\d|1\d|2[0-8])_/.test(name));
  const helpers = new Set();
  for (const name of earlier)
    for (const [, fn, head] of (await migration(name)).matchAll(
      /CREATE (?:OR REPLACE )?FUNCTION (\w+)\(([^$]*?)AS \$\$/g,
    ))
      if (!/RETURNS trigger\b/.test(head)) helpers.add(fn);
  assert.ok(helpers.has('append_cashier_order_report') && helpers.has('pos_shift_cash'));
  for (const fn of helpers) assert.doesNotMatch(text, new RegExp(`\\b${fn}\\s*\\(`), fn);
});

test('030 is accepted only as the reviewed pairing file: one CHECK widened, no function, relation or grant', async () => {
  assert.deepEqual(Object.keys(POS_PAIRING_SCHEMA_ROW), ['scope', 'version', 'checksum']);
  assert.equal(POS_PAIRING_SCHEMA_ROW.scope, 'edge');
  assert.match(POS_PAIRING_SCHEMA_ROW.version, /^030_[a-z_]+\.sql$/);
  const ledger = JSON.parse(
    await readFile(new URL('native-edge-backup-ledger.json', windows), 'utf8'),
  );
  const files = (await readdir(migrations)).filter((name) => name.startsWith('030_'));
  if (files.length === 0) {
    // A branch without 030 keeps the reviewed ledger at 029 at most.
    assert.ok(ledger.length <= PINNED_MIN + 1);
    return;
  }
  // Once 030 is in this repository it must be the reviewed file, or this tool is reviewed again.
  assert.deepEqual(files, [POS_PAIRING_SCHEMA_ROW.version]);
  const text = await migration(POS_PAIRING_SCHEMA_ROW.version);
  assert.equal(createHash('sha256').update(text).digest('hex'), POS_PAIRING_SCHEMA_ROW.checksum);
  const { version, checksum, scope } = ledger[PINNED_MIN + 1];
  assert.deepEqual({ scope, version, checksum }, POS_PAIRING_SCHEMA_ROW);
  const statements = text
    .split('\n')
    .filter((line) => !line.startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  assert.deepEqual(statements, [
    'ALTER TABLE terminal_access_registry DROP CONSTRAINT terminal_access_registry_mode_check',
    "ALTER TABLE terminal_access_registry ADD CONSTRAINT terminal_access_registry_mode_check CHECK (mode IN ('prep','assembly','display','pos'))",
  ]);
});

test('031 is accepted only as the reviewed register settings file: trigger functions only, no helper or grant', async () => {
  assert.deepEqual(Object.keys(REGISTER_SETTINGS_SCHEMA_ROW), ['scope', 'version', 'checksum']);
  assert.equal(REGISTER_SETTINGS_SCHEMA_ROW.scope, 'edge');
  assert.match(REGISTER_SETTINGS_SCHEMA_ROW.version, /^031_[a-z_]+\.sql$/);
  const ledger = JSON.parse(
    await readFile(new URL('native-edge-backup-ledger.json', windows), 'utf8'),
  );
  const files = (await readdir(migrations)).filter((name) => name.startsWith('031_'));
  if (files.length === 0) {
    assert.ok(ledger.length <= PINNED_MIN + 2);
    return;
  }
  // Once 031 is in this repository it must be the reviewed file, or this tool is reviewed again.
  assert.deepEqual(files, [REGISTER_SETTINGS_SCHEMA_ROW.version]);
  const text = await migration(REGISTER_SETTINGS_SCHEMA_ROW.version);
  assert.equal(
    createHash('sha256').update(text).digest('hex'),
    REGISTER_SETTINGS_SCHEMA_ROW.checksum,
  );
  const { version, checksum, scope } = ledger[PINNED_MIN + 2];
  assert.deepEqual({ scope, version, checksum }, REGISTER_SETTINGS_SCHEMA_ROW);
  const created = [...text.matchAll(/CREATE (OR REPLACE )?FUNCTION (\w+)\(\) RETURNS (\w+)/g)];
  assert.equal(created.length, (text.match(/CREATE (?:OR REPLACE )?FUNCTION/g) ?? []).length);
  assert.deepEqual(
    created.map(([, replace, name, returns]) => [replace, name, returns]),
    [
      [undefined, 'guard_register_settings_active', 'trigger'],
      [undefined, 'guard_register_settings_receipt', 'trigger'],
    ],
  );
  assert.doesNotMatch(text, /SECURITY DEFINER|GRANT |REVOKE /);
  // No earlier non-trigger edge function is called from it.
  const earlier = (await readdir(migrations)).filter((name) => /^0([0-2]\d|30)_/.test(name));
  const helpers = new Set();
  for (const name of earlier)
    for (const [, fn, head] of (await migration(name)).matchAll(
      /CREATE (?:OR REPLACE )?FUNCTION (\w+)\(([^$]*?)AS \$\$/g,
    ))
      if (!/RETURNS trigger\b/.test(head)) helpers.add(fn);
  assert.ok(helpers.has('append_cashier_order_report') && helpers.has('pos_shift_cash'));
  for (const fn of helpers) assert.doesNotMatch(text, new RegExp(`\\b${fn}\\s*\\(`), fn);
});

test('032 is accepted only as the reviewed POS discounts file: one widened CHECK, the order report replaced in place, no grant', async () => {
  assert.deepEqual(Object.keys(POS_DISCOUNTS_SCHEMA_ROW), ['scope', 'version', 'checksum']);
  assert.equal(POS_DISCOUNTS_SCHEMA_ROW.version, '032_edge_pos_discounts.sql');
  const ledger = JSON.parse(
    await readFile(new URL('native-edge-backup-ledger.json', windows), 'utf8'),
  );
  assert.deepEqual(
    (await readdir(migrations)).filter((name) => name.startsWith('032_')),
    [POS_DISCOUNTS_SCHEMA_ROW.version],
  );
  const text = await migration(POS_DISCOUNTS_SCHEMA_ROW.version);
  assert.equal(createHash('sha256').update(text).digest('hex'), POS_DISCOUNTS_SCHEMA_ROW.checksum);
  const { version, checksum, scope } = ledger[PINNED_MIN + 3];
  assert.deepEqual({ scope, version, checksum }, POS_DISCOUNTS_SCHEMA_ROW);
  // The only function: append_cashier_order_report(uuid) replaced with the same signature (so
  // its owner and the EXECUTE entries of this tool stay), invoker, no new helper it would call.
  assert.deepEqual(
    [...text.matchAll(/CREATE (OR REPLACE )?FUNCTION ([\w(). ]+?) RETURNS/g)].map((m) => [
      m[1],
      m[2],
    ]),
    [['OR REPLACE ', 'append_cashier_order_report(target uuid)']],
  );
  assert.doesNotMatch(text, /TRIGGER|SECURITY DEFINER|GRANT |REVOKE |SET search_path/);
  const tables = [...text.matchAll(/(?:ALTER TABLE|conrelid = ')(\w+)/g)].map(([, t]) => t);
  assert.deepEqual([...new Set(tables)], ['register_settings_snapshots']);
  // The function body calls no function other than built-ins.
  const body = text.slice(text.indexOf('CREATE OR REPLACE FUNCTION'));
  assert.deepEqual(
    [...new Set([...body.matchAll(/\b([a-z_]+)\(/g)].map(([, name]) => name))].sort(),
    [
      'append_cashier_order_report',
      'cashier_report_outbox',
      'jsonb_agg',
      'jsonb_array_elements',
      'jsonb_build_object',
    ],
  );
});

test('the tool grants or revokes EXECUTE on functions only and never prints driver text', async () => {
  const tool = (await readFile(new URL('cashier-report-function-grants.mjs', windows), 'utf8'))
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const statements = tool.match(
    /`\$\{mode === 'apply' \? 'GRANT' : 'REVOKE'\} EXECUTE ON FUNCTION/g,
  );
  assert.equal(statements?.length, 1);
  assert.doesNotMatch(
    tool,
    /GRANT (ALL|SELECT|INSERT|UPDATE|DELETE|USAGE)|ALTER DEFAULT|SECURITY DEFINER/,
  );
  assert.doesNotMatch(tool, /pickchick_pos_sync/);
  assert.match(tool, /pg_advisory_xact_lock/);
  assert.match(tool, /SET LOCAL lock_timeout='5s'/);
  // The CLI refuses anything but the local edge owner before loading a driver.
  const script = fileURLToPath(new URL('cashier-report-function-grants.mjs', windows));
  for (const [env, args, message] of [
    [
      { EDGE_DATABASE_URL: 'postgresql://pickchick_edge_runtime:x@127.0.0.1:55433/pickchick_edge' },
      ['inspect', fileURLToPath(windows)],
      'Local edge owner required',
    ],
    [
      { EDGE_DATABASE_URL: 'postgresql://pickchick_edge_owner:x@10.0.0.5:55433/pickchick_edge' },
      ['apply', fileURLToPath(windows)],
      'Local edge owner required',
    ],
    [
      { EDGE_DATABASE_URL: 'postgresql://pickchick_edge_owner:x@127.0.0.1:55433/pickchick_edge' },
      ['apply'],
      'Invalid invocation',
    ],
    [{}, ['inspect', fileURLToPath(windows)], undefined],
  ])
    await assert.rejects(
      promisify(execFile)(process.execPath, [script, ...args], {
        env: { PATH: process.env.PATH, ...env },
      }),
      (error) => {
        assert.equal(error.code, 1);
        const line = JSON.parse(error.stderr.trim());
        assert.equal(line.event, 'cashier_report_function_grants_failed');
        assert.equal(line.message, message);
        assert.doesNotMatch(error.stderr, /:x@|10\.0\.0\.5/);
        return true;
      },
    );
});

test('033 is accepted only as the reviewed cash shift withdrawal file: one column and one CHECK, no function, no grant', async () => {
  assert.deepEqual(Object.keys(CASH_SHIFT_WITHDRAWAL_SCHEMA_ROW), ['scope', 'version', 'checksum']);
  assert.equal(
    CASH_SHIFT_WITHDRAWAL_SCHEMA_ROW.version,
    '033_edge_cash_shift_final_withdrawal.sql',
  );
  const ledger = JSON.parse(
    await readFile(new URL('native-edge-backup-ledger.json', windows), 'utf8'),
  );
  assert.deepEqual(
    (await readdir(migrations)).filter((name) => name.startsWith('033_')),
    [CASH_SHIFT_WITHDRAWAL_SCHEMA_ROW.version],
  );
  const text = await migration(CASH_SHIFT_WITHDRAWAL_SCHEMA_ROW.version);
  assert.equal(
    createHash('sha256').update(text).digest('hex'),
    CASH_SHIFT_WITHDRAWAL_SCHEMA_ROW.checksum,
  );
  const { version, checksum, scope } = ledger[PINNED_MIN + 4];
  assert.deepEqual({ scope, version, checksum }, CASH_SHIFT_WITHDRAWAL_SCHEMA_ROW);
  assert.doesNotMatch(text, /FUNCTION|TRIGGER|SECURITY DEFINER|GRANT |REVOKE /);
  const tables = [...text.matchAll(/ALTER TABLE (\w+)/g)].map(([, t]) => t);
  assert.deepEqual(tables, ['local_cash_shifts', 'local_cash_shifts']);
});

test('034 is accepted only as the reviewed Wolt file: CHECKs, one method row, two functions replaced in place, no grant', async () => {
  assert.deepEqual(Object.keys(WOLT_SCHEMA_ROW), ['scope', 'version', 'checksum']);
  assert.equal(WOLT_SCHEMA_ROW.version, '034_edge_wolt_channel.sql');
  const ledger = JSON.parse(
    await readFile(new URL('native-edge-backup-ledger.json', windows), 'utf8'),
  );
  assert.deepEqual(
    (await readdir(migrations)).filter((name) => name.startsWith('034_')),
    [WOLT_SCHEMA_ROW.version],
  );
  const text = await migration(WOLT_SCHEMA_ROW.version);
  assert.equal(createHash('sha256').update(text).digest('hex'), WOLT_SCHEMA_ROW.checksum);
  const { version, checksum, scope } = ledger[PINNED_MIN + 5];
  assert.deepEqual({ scope, version, checksum }, WOLT_SCHEMA_ROW);
  assert.doesNotMatch(text, /TRIGGER|SECURITY DEFINER|GRANT |REVOKE |CREATE FUNCTION|CREATE TABLE/);
  // Only existing functions, replaced in place (same signature: owner and ACL stay).
  assert.deepEqual(
    [...text.matchAll(/CREATE OR REPLACE FUNCTION (\w+\([^)]*\))/g)].map(([, f]) => f),
    [
      'pos_payment_method_seed(p_branch uuid)',
      'pos_sale_assert_complete(p_order uuid, p_branch uuid)',
    ],
  );
  assert.ok(SALES_FUNCTIONS.includes('pos_sale_assert_complete(uuid,uuid)'));
});

test('035 is accepted only as the reviewed staff roster file: new tables, two trigger guards and one owner-rights apply function without PUBLIC EXECUTE, no helper replaced', async () => {
  assert.deepEqual(Object.keys(STAFF_ROSTER_SCHEMA_ROW), ['scope', 'version', 'checksum']);
  assert.equal(STAFF_ROSTER_SCHEMA_ROW.version, '035_edge_staff_roster.sql');
  const ledger = JSON.parse(
    await readFile(new URL('native-edge-backup-ledger.json', windows), 'utf8'),
  );
  assert.deepEqual(
    (await readdir(migrations)).filter((name) => name.startsWith('035_')),
    [STAFF_ROSTER_SCHEMA_ROW.version],
  );
  const text = await migration(STAFF_ROSTER_SCHEMA_ROW.version);
  assert.equal(createHash('sha256').update(text).digest('hex'), STAFF_ROSTER_SCHEMA_ROW.checksum);
  const { version, checksum, scope } = ledger[PINNED_MIN + 6];
  assert.deepEqual({ scope, version, checksum }, STAFF_ROSTER_SCHEMA_ROW);
  assert.doesNotMatch(text, /CREATE OR REPLACE|GRANT /);
  assert.deepEqual(
    [...text.matchAll(/^CREATE FUNCTION (\w+)\(/gm)].map(([, f]) => f),
    ['guard_staff_roster_active', 'guard_staff_roster_receipt', 'staff_roster_apply'],
  );
  // The only owner-rights function: the apply step, callable by nobody until a grant tool runs.
  assert.equal(text.match(/^LANGUAGE plpgsql SECURITY DEFINER/gm)?.length, 1);
  assert.deepEqual(
    [...text.matchAll(/^REVOKE [^;]+;/gm)].map(([r]) => r),
    ['REVOKE ALL ON FUNCTION staff_roster_apply(jsonb, text, text) FROM PUBLIC;'],
  );
  for (const fn of [...REPORT_FUNCTIONS, ...SALES_FUNCTIONS, ...OWNER_FUNCTIONS])
    assert.ok(!text.includes(fn.split('(')[0] + '('), fn);
});

test('036 is accepted only as the reviewed personal shifts file: two tables, two invoker trigger guards and a wider kind CHECK, no owner-rights function, no helper replaced', async () => {
  assert.deepEqual(Object.keys(PERSONAL_SHIFTS_SCHEMA_ROW), ['scope', 'version', 'checksum']);
  assert.equal(PERSONAL_SHIFTS_SCHEMA_ROW.version, '036_edge_personal_shifts.sql');
  const ledger = JSON.parse(
    await readFile(new URL('native-edge-backup-ledger.json', windows), 'utf8'),
  );
  assert.deepEqual(
    (await readdir(migrations)).filter((name) => name.startsWith('036_')),
    [PERSONAL_SHIFTS_SCHEMA_ROW.version],
  );
  const text = await migration(PERSONAL_SHIFTS_SCHEMA_ROW.version);
  assert.equal(
    createHash('sha256').update(text).digest('hex'),
    PERSONAL_SHIFTS_SCHEMA_ROW.checksum,
  );
  const { version, checksum, scope } = ledger[PINNED_MIN + 7];
  assert.deepEqual({ scope, version, checksum }, PERSONAL_SHIFTS_SCHEMA_ROW);
  assert.doesNotMatch(text, /CREATE OR REPLACE|GRANT |REVOKE |SECURITY DEFINER/);
  assert.deepEqual(
    [...text.matchAll(/^CREATE FUNCTION (\w+)\(/gm)].map(([, f]) => f),
    ['guard_local_personal_shift', 'guard_local_attendance_mark'],
  );
  for (const fn of [...REPORT_FUNCTIONS, ...SALES_FUNCTIONS, ...OWNER_FUNCTIONS])
    assert.ok(!text.includes(fn.split('(')[0] + '('), fn);
  // The same plan as 028: no helper is added or replaced.
  assert.deepEqual(functionGrantPlan(36), functionGrantPlan(28));
});

test('037 is accepted only as the reviewed event journal file: one invoker trigger function, its trigger and a wider kind CHECK, no owner-rights function, no helper replaced', async () => {
  assert.deepEqual(Object.keys(EVENT_JOURNAL_SCHEMA_ROW), ['scope', 'version', 'checksum']);
  assert.equal(EVENT_JOURNAL_SCHEMA_ROW.version, '037_edge_event_journal.sql');
  const ledger = JSON.parse(
    await readFile(new URL('native-edge-backup-ledger.json', windows), 'utf8'),
  );
  assert.deepEqual(
    (await readdir(migrations)).filter((name) => name.startsWith('037_')),
    [EVENT_JOURNAL_SCHEMA_ROW.version],
  );
  const text = await migration(EVENT_JOURNAL_SCHEMA_ROW.version);
  assert.equal(createHash('sha256').update(text).digest('hex'), EVENT_JOURNAL_SCHEMA_ROW.checksum);
  const { version, checksum, scope } = ledger[PINNED_MIN + 8];
  assert.deepEqual({ scope, version, checksum }, EVENT_JOURNAL_SCHEMA_ROW);
  assert.doesNotMatch(text, /CREATE OR REPLACE|GRANT |REVOKE |SECURITY DEFINER/);
  assert.deepEqual(
    [...text.matchAll(/^CREATE FUNCTION (\w+)\(/gm)].map(([, f]) => f),
    ['enqueue_local_audit_event'],
  );
  for (const fn of [...REPORT_FUNCTIONS, ...SALES_FUNCTIONS, ...OWNER_FUNCTIONS])
    assert.ok(!text.includes(fn.split('(')[0] + '('), fn);
  // The same plan as 028: no helper is added or replaced.
  assert.deepEqual(functionGrantPlan(37), functionGrantPlan(28));
});

test('038 is accepted only as the reviewed receipt texts file: one wider snapshots CHECK, no function, no right', async () => {
  assert.deepEqual(Object.keys(RECEIPT_TEXTS_SCHEMA_ROW), ['scope', 'version', 'checksum']);
  assert.equal(RECEIPT_TEXTS_SCHEMA_ROW.version, '038_edge_receipt_texts.sql');
  const ledger = JSON.parse(
    await readFile(new URL('native-edge-backup-ledger.json', windows), 'utf8'),
  );
  assert.deepEqual(
    (await readdir(migrations)).filter((name) => name.startsWith('038_')),
    [RECEIPT_TEXTS_SCHEMA_ROW.version],
  );
  const text = await migration(RECEIPT_TEXTS_SCHEMA_ROW.version);
  assert.equal(createHash('sha256').update(text).digest('hex'), RECEIPT_TEXTS_SCHEMA_ROW.checksum);
  const { version, checksum, scope } = ledger[PINNED_MIN + 9];
  assert.deepEqual({ scope, version, checksum }, RECEIPT_TEXTS_SCHEMA_ROW);
  assert.doesNotMatch(text, /CREATE OR REPLACE|CREATE FUNCTION|GRANT |REVOKE |SECURITY DEFINER/);
  for (const fn of [...REPORT_FUNCTIONS, ...SALES_FUNCTIONS, ...OWNER_FUNCTIONS])
    assert.ok(!text.includes(fn.split('(')[0] + '('), fn);
  // The same plan as 028: no helper is added or replaced.
  assert.deepEqual(functionGrantPlan(38), functionGrantPlan(28));
});
