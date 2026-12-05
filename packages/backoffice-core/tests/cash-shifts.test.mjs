// «Кассовые смены и их приём» (owner 04.12.2026, stage 4, cloud 095; docs/operations/
// backoffice-cash-shifts.md): the iiko list of cash shifts per cash desk (GET .../ops/cash-shifts)
// and the acceptance of a closed shift (cash_shift_accept). Unit tests of the window, the money,
// the command, the rights, the grants and the owner tool, then PostgreSQL on the synthetic day of
// pos-day-fixture.mjs. Every name, number and amount is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withSyncDatabases } from '../../../tests/helpers/sync.mjs';
import {
  BACKOFFICE_P1_PERMISSIONS,
  Backoffice,
  BackofficeError,
  BackofficeErrorReasonSchema,
  CASH_SHIFTS_ACCEPT_PERMISSION,
  CashShiftRequest,
  CashShiftsQuery,
  P1_ROLE_PERMISSIONS,
  can,
  cashShiftsReadable,
  cashShiftsWindow,
  cashShiftsWritable,
  readCashShifts,
  shiftRevenue,
} from '../dist/index.js';
import {
  CASH_SHIFTS_RELATIONS,
  cashShiftsGrants,
  cashShiftsPrivileges,
} from '../../../infra/staging/cash-shifts-grants.mjs';
import {
  MIGRATION_095,
  deployCashShifts,
  migrateCashShifts,
  parseArguments,
} from '../../../infra/staging/cash-shifts-owner.mjs';
import { people } from './consumption-fixture.mjs';
import { DAY, NAMES, SHIFT, STAFF, TERMINAL, at, seedDay, zReport } from './pos-day-fixture.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../../db/cloud/migrations/', import.meta.url));
const sha = (text) => createHash('sha256').update(text).digest('hex');
const refused = (code, reason) => (e) =>
  e instanceof BackofficeError && e.code === code && (reason === undefined || e.reason === reason);
const accept = (shift_id, comment, request_id = randomUUID()) => ({
  request_id,
  reason: 'Синтетический приём смены',
  command: { type: 'cash_shift_accept', shift_id, ...(comment !== undefined ? { comment } : {}) },
});
const on = (c, extra = {}) =>
  new Backoffice(c.cloud.pool, true, { rolesEnabled: true, posDayEnabled: true, ...extra });
const M = (sales, refunds = 0n, count = 1) => ({ sales, refunds, count });

// ------------------------------------------------------------------------------- unit ----

test('window: the last 7 Almaty days by default, both ends or neither, from <= to, at most 31', () => {
  // 03.12 21:30 UTC is already 04.12 in Almaty.
  const now = new Date('2026-12-03T21:30:00Z');
  assert.deepEqual(cashShiftsWindow({}, now), { from: '2026-11-28', to: '2026-12-04' });
  assert.deepEqual(cashShiftsWindow({ from: '2026-11-01', to: '2026-12-01' }, now), {
    from: '2026-11-01',
    to: '2026-12-01',
  });
  assert.deepEqual(cashShiftsWindow({ from: DAY, to: DAY }, now), { from: DAY, to: DAY });
  for (const q of [
    { from: '2026-11-01', to: '2026-12-02' },
    { from: '2026-11-20', to: '2026-11-19' },
  ])
    assert.throws(() => cashShiftsWindow(q, now), refused('INVALID_REQUEST'));
  const id = randomUUID();
  for (const q of [{}, { from: DAY, to: DAY, terminal_id: id, accepted: 'only' }])
    assert.equal(CashShiftsQuery.safeParse(q).success, true, JSON.stringify(q));
  for (const q of [
    { from: DAY },
    { to: DAY },
    { from: '2026-02-30', to: DAY },
    { from: DAY, to: DAY, accepted: 'all' },
    { from: DAY, to: DAY, terminal_id: 'x' },
    { from: [DAY, DAY], to: DAY },
    { date: DAY },
  ])
    assert.equal(CashShiftsQuery.safeParse(q).success, false, JSON.stringify(q));
});

test('revenue: sales minus refunds of the revenue methods, staff meal and marketing never', () => {
  const methods = new Map([
    ['cash', M(500000n, 700000n, 3)],
    ['kaspi_terminal', M(200000n, 50000n)],
    ['aggregator_glovo', M(200000n, 200000n)],
    ['staff_meal', M(90000n)],
    ['marketing', M(60000n)],
  ]);
  assert.deepEqual(shiftRevenue(methods), {
    cash_minor: -200000n,
    cashless_minor: 150000n,
    total_minor: -50000n,
  });
  assert.deepEqual(shiftRevenue(new Map([['staff_meal', M(90000n)]])), {
    cash_minor: 0n,
    cashless_minor: 0n,
    total_minor: 0n,
  });
});

test('cash_shift_accept: envelope, comment 3-300 without control characters, reasons', () => {
  const id = randomUUID();
  for (const ok of [
    accept(id),
    accept(id, 'Сверено'),
    accept(id, null),
    accept(id, 'а'.repeat(300)),
  ])
    assert.equal(CashShiftRequest.safeParse(ok).success, true, JSON.stringify(ok.command));
  for (const bad of [
    accept('x'),
    accept(id, 'ок'),
    accept(id, '   ок   '),
    accept(id, 'а'.repeat(301)),
    accept(id, 'Сверено\u0007'),
    { ...accept(id), reason: 'no' },
    { ...accept(id), command: { ...accept(id).command, extra: 1 } },
  ])
    assert.equal(CashShiftRequest.safeParse(bad).success, false, JSON.stringify(bad.command));
  // The comment is stored trimmed.
  assert.equal(CashShiftRequest.parse(accept(id, '  Сверено  ')).command.comment, 'Сверено');
  for (const reason of [
    'CASH_SHIFT_NOT_CLOSED',
    'CASH_SHIFT_ACCEPTED',
    'CASH_SHIFT_COMMENT_REQUIRED',
  ])
    assert.equal(BackofficeErrorReasonSchema.safeParse(reason).success, true, reason);
});

test('right cash_shifts.accept: the manager and the shift manager, after the other P1 permissions', () => {
  assert.equal(CASH_SHIFTS_ACCEPT_PERMISSION, 'cash_shifts.accept');
  // The last P1 permission until the POS PINs (05.12) appended staff.pin and the event journal
  // (05.12) audit.read.
  assert.equal(BACKOFFICE_P1_PERMISSIONS.at(-3), 'cash_shifts.accept');
  assert.ok(P1_ROLE_PERMISSIONS.shift_manager.includes('cash_shifts.accept'));
  for (const [role, yes] of [
    ['manager', true],
    ['shift_manager', true],
    ['accountant', false],
    ['analyst', false],
  ]) {
    assert.equal(can(role, 'cash_shifts.accept'), yes, role);
    assert.equal(can(role, 'cash_shifts.accept', true), yes, `${role} with the calculator`);
  }
});

test('grants: on = SELECT, write = SELECT and INSERT, off = nothing', () => {
  assert.deepEqual(CASH_SHIFTS_RELATIONS, ['bo_cash_shift_acceptances']);
  assert.deepEqual(cashShiftsPrivileges({ enabled: false }), {});
  assert.deepEqual(cashShiftsPrivileges({ enabled: true }), {
    bo_cash_shift_acceptances: ['SELECT'],
  });
  assert.deepEqual(cashShiftsPrivileges({ enabled: true, write: true }), {
    bo_cash_shift_acceptances: ['SELECT', 'INSERT'],
  });
  assert.throws(() => cashShiftsPrivileges({ enabled: false, write: true }));
  assert.throws(() => cashShiftsPrivileges({ enabled: 'yes' }));
  assert.throws(() => cashShiftsGrants('Bad-Role', { enabled: true }));
  const sql = cashShiftsGrants('pickchick_app', { enabled: true, write: true });
  assert.match(sql, /REVOKE ALL ON "public"."bo_cash_shift_acceptances" FROM "pickchick_app"/);
  assert.match(
    sql,
    /GRANT SELECT, INSERT ON "public"."bo_cash_shift_acceptances" TO "pickchick_app"/,
  );
  assert.doesNotMatch(sql, /UPDATE|DELETE/);
  assert.doesNotMatch(cashShiftsGrants('pickchick_app', { enabled: false }), /GRANT/);
  assert.deepEqual(parseArguments(['grants', 'write']), {
    command: 'grants',
    enabled: true,
    write: true,
  });
  assert.deepEqual(parseArguments(['grants', 'off']), {
    command: 'grants',
    enabled: false,
    write: false,
  });
  assert.deepEqual(parseArguments(['deploy-095']), { command: 'deploy-095' });
  assert.deepEqual(parseArguments(['inspect-095']), { command: 'inspect-095' });
  assert.throws(() => parseArguments(['grants']));
  assert.throws(() => parseArguments(['deploy-095', '--force']));
  assert.throws(() => parseArguments(['deploy-094']));
});

/** Copies the cloud migrations that sort before `before` (an installed older schema). */
async function olderSchema(before, run) {
  const dir = await mkdtemp(join(tmpdir(), `pickchick-cloud-before-${before}-`));
  try {
    for (const name of await readdir(MIGRATIONS))
      if (/^\d{3}_[a-z0-9_]+\.sql$/.test(name) && name < before)
        await copyFile(join(MIGRATIONS, name), join(dir, name));
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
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
    queries,
    async query(sql, params) {
      if (/^SELECT version,checksum,scope FROM schema_migrations/.test(sql)) return { rows };
      queries.push(params ? params[0] : sql.slice(0, 40));
      return { rows: [] };
    },
  };
}

test('deploy-095: 094 applied, only 095 pending (078/083 tolerated), never twice, ledger exact', async () => {
  const ok = await ledger(MIGRATION_095);
  assert.deepEqual(await migrateCashShifts(ok, MIGRATIONS), [MIGRATION_095]);
  assert.deepEqual(
    ok.queries.filter((q) => /^\d{3}_/.test(q)),
    [MIGRATION_095],
  );
  for (const tolerated of ['078_cloud_app_splash.sql', '083_cloud_webkassa_receipts.sql']) {
    const client = await ledger(MIGRATION_095, [tolerated]);
    assert.deepEqual(await migrateCashShifts(client, MIGRATIONS), [MIGRATION_095]);
  }
  // deploy closes the new relation to the API role after the migration and its ledger row.
  const deployed = await ledger(MIGRATION_095);
  assert.deepEqual(await deployCashShifts(deployed, MIGRATIONS, { inspect: true }), {
    inspect: true,
    applied: [MIGRATION_095],
    relations: CASH_SHIFTS_RELATIONS,
  });
  assert.match(deployed.queries.at(-1), /^DO \$bo_cash_shifts\$/);
  for (const [client, error] of [
    [await ledger(MIGRATION_095, ['094_cloud_backoffice_pos_discounts.sql']), /094 is not applied/],
    [await ledger(MIGRATION_095, ['093_cloud_edge_menu_state_replace.sql']), /Unexpected pending/],
    [await ledger('096'), /Already deployed/],
  ]) {
    await assert.rejects(migrateCashShifts(client, MIGRATIONS), error);
    assert.deepEqual(client.queries, []);
  }
  // A changed applied file stops everything.
  const changed = await ledger(MIGRATION_095);
  const rows = (await changed.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  rows[rows.length - 1].checksum = 'f'.repeat(64);
  await assert.rejects(migrateCashShifts(changed, MIGRATIONS), /Changed migration/);
});

test('inspect-095 on PostgreSQL: applied in the open transaction, nothing left after the rollback', () =>
  olderSchema('095', (directory) =>
    withSyncDatabases(
      async (c) => {
        const db = await c.cloud.pool.connect();
        try {
          await db.query('BEGIN');
          // The ledger of the stub directory (up to 094) is the database's own.
          const result = await migrateCashShifts(db, MIGRATIONS);
          assert.deepEqual(result, [MIGRATION_095]);
          assert.equal(
            (await db.query("SELECT to_regclass('bo_cash_shift_acceptances') IS NOT NULL ok"))
              .rows[0].ok,
            true,
          );
          await db.query('ROLLBACK');
        } finally {
          db.release();
        }
        assert.equal(
          (await c.cloud.pool.query("SELECT to_regclass('bo_cash_shift_acceptances') t")).rows[0].t,
          null,
        );
        assert.equal(
          (
            await c.cloud.pool.query('SELECT 1 FROM schema_migrations WHERE version=$1', [
              MIGRATION_095,
            ])
          ).rows.length,
          0,
        );
      },
      { cloudMigrationDirectory: directory },
    ),
  ));

// ------------------------------------------------------------------------- PostgreSQL ----

test('095: acceptances are immutable, of the Z of the same branch, with a comment when needed', () =>
  withSyncDatabases(async (c) => {
    const { manager } = await people(c);
    await seedDay(c);
    const insert = (shift, branch, comment, discrepancy = 0, terminal = null, pending = 0) =>
      c.cloud.pool.query(
        `INSERT INTO bo_cash_shift_acceptances(shift_id,branch_id,actor_id,comment,discrepancy_minor,
           terminal_discrepancy_minor,pending_fiscal_count) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [shift, branch, manager.actor_id, comment, discrepancy, terminal, pending],
      );
    // No Z (the open shift of desk two), another branch, a missing or a bad comment.
    await assert.rejects(insert(SHIFT.two, c.branch, null), { code: '23503' });
    await assert.rejects(insert(SHIFT.earlier, randomUUID(), null), { code: '23503' });
    await assert.rejects(insert(SHIFT.one, c.branch, null, -5000), { code: '23514' });
    await assert.rejects(insert(SHIFT.one, c.branch, null, 0, -10000), { code: '23514' });
    await assert.rejects(insert(SHIFT.one, c.branch, null, 0, null, 1), { code: '23514' });
    await assert.rejects(insert(SHIFT.one, c.branch, ' ок', -5000), { code: '23514' });
    await assert.rejects(insert(SHIFT.one, c.branch, 'Сверено\n', -5000), { code: '23514' });
    await insert(SHIFT.earlier, c.branch, null, 0, 0);
    await assert.rejects(insert(SHIFT.earlier, c.branch, 'Ещё раз'), { code: '23505' });
    await assert.rejects(
      c.cloud.pool.query(
        "UPDATE bo_cash_shift_acceptances SET comment='Правка' WHERE shift_id=$1",
        [SHIFT.earlier],
      ),
    );
    await assert.rejects(
      c.cloud.pool.query('DELETE FROM bo_cash_shift_acceptances WHERE shift_id=$1', [
        SHIFT.earlier,
      ]),
    );
  }));

test('list: desks as in iiko, numbers of the desk, revenue of the Z, the open shift projected', () =>
  withSyncDatabases(async (c) => {
    const p = await people(c);
    await seedDay(c);
    const bo = on(c);
    const view = (query, token = p.manager.token) => bo.ops(token, c.branch, 'cash-shifts', query);
    const r = await view({ from: '2026-11-18', to: DAY });
    assert.deepEqual(Object.keys(r), [
      'schema_version',
      'branch_id',
      'timezone',
      'from',
      'to',
      'accept_available',
      'coverage',
      'desks',
    ]);
    assert.equal(r.schema_version, 1);
    assert.equal(r.timezone, 'Asia/Almaty');
    assert.deepEqual([r.from, r.to], ['2026-11-18', DAY]);
    assert.equal(r.accept_available, true);
    assert.deepEqual(r.coverage, { pos_tables: true, acceptances: true });
    // The shifts known only from sales (desk three, and the 20.11 shift of desk two) are not
    // cash shifts of the list: the cloud has neither their Z nor their cashier report.
    assert.deepEqual(
      r.desks.map((d) => [d.terminal_id, d.desk_number, d.label, d.shifts.map((s) => s.shift_id)]),
      [
        [TERMINAL.one, 1, 'Касса 1', [SHIFT.earlier, SHIFT.one]],
        [TERMINAL.two, 2, 'Касса 2', [SHIFT.two]],
      ],
    );
    const [one, two] = r.desks;
    const earlier = one.shifts[0],
      shift = one.shifts[1],
      open = two.shifts[0];
    assert.deepEqual(earlier, {
      shift_id: SHIFT.earlier,
      number: 1,
      business_date: '2026-11-18',
      opened_at: at('2026-11-18', '09:00:00').toISOString(),
      closed_at: at('2026-11-18', '23:55:00').toISOString(),
      status: 'closed',
      cash_minor: '700000',
      cashless_minor: '0',
      total_minor: '700000',
      opened_by: null,
      closed_by: null,
      discrepancy_minor: '0',
      terminal_discrepancy_minor: null,
      pending_fiscal: 0,
      card: {
        opening_cash_minor: '1000000',
        cash_sales_minor: '700000',
        cash_refunds_minor: '0',
        cash_in_minor: '0',
        cash_out_minor: '0',
        expected_cash_minor: '1700000',
        counted_cash_minor: '1700000',
        final_withdrawal_minor: null,
        closing_balance_minor: '1700000',
        methods: [
          { method: 'cash', sales_minor: '700000', refunds_minor: '0', count: 1 },
          ...[
            'kaspi_terminal',
            'kaspi_manual',
            'aggregator_yandex_eda',
            'aggregator_glovo',
            'aggregator_wolt',
            'chocofood',
            'staff_meal',
            'marketing',
          ].map((method) => ({ method, sales_minor: '0', refunds_minor: '0', count: 0 })),
        ],
        channels: [],
      },
      acceptance: null,
    });
    // Shift «one» (19.11, closes after midnight): cash 500000 - 700000 (the refund of the 18.11
    // receipt), cashless Kaspi 200000 - 50000, Yandex 400000, Glovo 200000 - 200000 (void); the
    // staff meal 90000 and the marketing 60000 are not revenue.
    assert.equal(shift.number, 2);
    assert.equal(shift.business_date, DAY);
    assert.equal(shift.status, 'closed');
    assert.deepEqual(
      [shift.cash_minor, shift.cashless_minor, shift.total_minor],
      ['-200000', '550000', '350000'],
    );
    assert.deepEqual(
      [shift.discrepancy_minor, shift.terminal_discrepancy_minor, shift.pending_fiscal],
      ['-5000', '-10000', 3],
    );
    assert.equal(shift.card.counted_cash_minor, '795000');
    assert.equal(shift.card.closing_balance_minor, '795000');
    assert.equal(shift.card.expected_cash_minor, '800000');
    assert.deepEqual(
      shift.card.methods.map((m) => [m.method, m.sales_minor, m.refunds_minor, m.count]),
      [
        ['cash', '500000', '700000', 3],
        ['kaspi_terminal', '200000', '50000', 1],
        ['kaspi_manual', '0', '0', 0],
        ['aggregator_yandex_eda', '400000', '0', 1],
        ['aggregator_glovo', '200000', '200000', 1],
        ['aggregator_wolt', '0', '0', 0],
        ['chocofood', '0', '0', 0],
        ['staff_meal', '90000', '0', 1],
        ['marketing', '60000', '0', 1],
      ],
    );
    assert.deepEqual(one.totals, {
      cash_minor: '500000',
      cashless_minor: '550000',
      total_minor: '1050000',
    });
    // The open shift of desk two: no Z, so no card; its money so far from the projections.
    assert.deepEqual(
      {
        number: open.number,
        status: open.status,
        closed_at: open.closed_at,
        cash: open.cash_minor,
        cashless: open.cashless_minor,
        total: open.total_minor,
        opened_by: open.opened_by,
        closed_by: open.closed_by,
        discrepancy: open.discrepancy_minor,
        pending: open.pending_fiscal,
        card: open.card,
      },
      {
        number: 1,
        status: 'open',
        closed_at: null,
        cash: '150000',
        cashless: '300000',
        total: '450000',
        opened_by: { staff_id: STAFF.second, name: NAMES.second },
        closed_by: null,
        discrepancy: null,
        pending: 1,
        card: null,
      },
    );
    assert.deepEqual(two.totals, {
      cash_minor: '150000',
      cashless_minor: '300000',
      total_minor: '450000',
    });

    // Numbers are of all time: shift «one» keeps 2 in a window without the 18th.
    const day = await view({ from: DAY, to: DAY });
    assert.deepEqual(
      day.desks.map((d) => d.shifts.map((s) => [s.shift_id, s.number])),
      [[[SHIFT.one, 2]], [[SHIFT.two, 1]]],
    );
    // One cash desk; nothing accepted yet; an empty window.
    const deskTwo = await view({ from: '2026-11-18', to: DAY, terminal_id: TERMINAL.two });
    assert.deepEqual(
      deskTwo.desks.map((d) => d.terminal_id),
      [TERMINAL.two],
    );
    assert.deepEqual((await view({ from: '2026-11-18', to: DAY, accepted: 'only' })).desks, []);
    assert.deepEqual((await view({ from: '2026-11-25', to: '2026-11-30' })).desks, []);
    // Refusals of the query; every role reads; analyst may not accept.
    for (const q of [
      { from: DAY },
      { from: '2026-10-01', to: DAY },
      { from: DAY, to: '2026-11-18' },
      { from: DAY, to: DAY, x: '1' },
    ])
      await assert.rejects(view(q), refused('INVALID_REQUEST'), JSON.stringify(q));
    for (const who of [p.shift, p.accountant, p.analyst]) {
      const seen = await view({ from: DAY, to: DAY }, who.token);
      assert.equal(seen.accept_available, who === p.shift);
      assert.equal(seen.desks.length, 2);
    }
  }));

test('card: the final withdrawal and the closing balance come from a Z that carries them (edge 033)', () =>
  withSyncDatabases(async (c) => {
    const p = await people(c);
    await seedDay(c);
    const next = new Date(Date.parse(`${DAY}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    const later = randomUUID();
    // The next shift of desk one starts with the counted cash of shift «one» and ends with the
    // cashier taking 800050 of the 815000 counted: 14950 stay in the drawer.
    const z = await zReport(c, {
      shift: later,
      terminal: TERMINAL.one,
      opened: at(next, '09:00:00'),
      closed: at(next, '22:00:00'),
      opening: '795000',
      cash_sales: '20000',
      cash_refunds: '0',
      expected: '815000',
      counted: '815000',
      withdrawal: '800050',
      methods: [M('cash', '20000', '0', 1)],
    });
    assert.deepEqual(Object.keys(z).slice(-3), [
      'report_at',
      'final_withdrawal_minor',
      'closing_balance_minor',
    ]);
    const r = await on(c).ops(p.manager.token, c.branch, 'cash-shifts', { from: DAY, to: next });
    const shifts = r.desks.find((d) => d.terminal_id === TERMINAL.one).shifts;
    assert.deepEqual(
      shifts.map((s) => s.shift_id),
      [SHIFT.one, later],
    );
    const [plain, taken] = shifts;
    assert.equal(taken.number, 3);
    assert.deepEqual(
      [
        taken.card.opening_cash_minor,
        taken.card.counted_cash_minor,
        taken.card.final_withdrawal_minor,
        taken.card.closing_balance_minor,
      ],
      ['795000', '815000', '800050', '14950'],
    );
    // A Z without the keys (every point before 033): no withdrawal, the counted cash stays.
    assert.deepEqual(
      [plain.card.final_withdrawal_minor, plain.card.closing_balance_minor],
      [null, '795000'],
    );
  }));

test('accept: happy path, idempotent, twice CONFLICT, comment required, roles, audit', () =>
  withSyncDatabases(async (c) => {
    const p = await people(c);
    await seedDay(c);
    const bo = on(c);
    const send = (body, token = p.manager.token) => bo.command(token, c.branch, body);

    // Capability with the flag, the right of the manager and the shift manager only.
    const head = await bo.read(p.manager.token, c.branch);
    assert.equal(head.capabilities.cash_shifts, true);
    assert.equal(head.permissions.at(-1), 'cash_shifts.accept');
    assert.ok((await bo.read(p.shift.token, c.branch)).permissions.includes('cash_shifts.accept'));
    for (const who of [p.accountant, p.analyst])
      assert.ok(!(await bo.read(who.token, c.branch)).permissions.includes('cash_shifts.accept'));

    await assert.rejects(send(accept(SHIFT.earlier), p.analyst.token), refused('FORBIDDEN'));
    await assert.rejects(
      send(accept(SHIFT.earlier), p.accountant.token),
      refused('FORBIDDEN', 'ROLE_FORBIDDEN'),
    );
    await assert.rejects(send(accept(randomUUID())), refused('NOT_FOUND'));
    // A sales-only shift is not a cash shift the cloud knows.
    await assert.rejects(send(accept(SHIFT.unknown)), refused('NOT_FOUND'));
    await assert.rejects(send(accept(SHIFT.two)), refused('CONFLICT', 'CASH_SHIFT_NOT_CLOSED'));
    // Shift «one» has a cash and a terminal discrepancy and pending receipts.
    await assert.rejects(
      send(accept(SHIFT.one)),
      refused('INVALID_REQUEST', 'CASH_SHIFT_COMMENT_REQUIRED'),
    );
    await assert.rejects(send(accept(SHIFT.one, 'ок')), refused('INVALID_REQUEST'));

    // Shift «earlier» is clean: no comment needed.
    const body = accept(SHIFT.earlier);
    const done = await send(body);
    assert.deepEqual(Object.keys(done), [
      'shift_id',
      'status',
      'discrepancy_minor',
      'terminal_discrepancy_minor',
      'pending_fiscal',
      'acceptance',
    ]);
    assert.equal(done.shift_id, SHIFT.earlier);
    assert.equal(done.status, 'accepted');
    assert.deepEqual(
      [done.discrepancy_minor, done.terminal_discrepancy_minor, done.pending_fiscal],
      ['0', null, 0],
    );
    assert.deepEqual(done.acceptance.actor, {
      id: p.manager.actor_id,
      name: 'Синтетический управляющий',
    });
    assert.equal(done.acceptance.comment, null);
    // The same request again answers the same; another request is refused.
    assert.deepEqual(await send(body), done);
    await assert.rejects(send(accept(SHIFT.earlier)), refused('CONFLICT', 'CASH_SHIFT_ACCEPTED'));
    await assert.rejects(send({ ...body, reason: 'Другая причина приёма' }), refused('CONFLICT'));

    // The shift manager accepts «one» with the explanation.
    const withComment = await send(
      accept(SHIFT.one, '  Недостача 50 ₸, терминал сверен, чеки оформят утром  '),
      p.shift.token,
    );
    assert.deepEqual(
      [
        withComment.discrepancy_minor,
        withComment.terminal_discrepancy_minor,
        withComment.pending_fiscal,
        withComment.acceptance.comment,
        withComment.acceptance.actor.name,
      ],
      [
        '-5000',
        '-10000',
        3,
        'Недостача 50 ₸, терминал сверен, чеки оформят утром',
        'Синтетический начальник смены',
      ],
    );
    const stored = (
      await c.cloud.pool.query(
        `SELECT branch_id::text,discrepancy_minor::text,terminal_discrepancy_minor::text,pending_fiscal_count
         FROM bo_cash_shift_acceptances WHERE shift_id=$1`,
        [SHIFT.one],
      )
    ).rows[0];
    assert.deepEqual(stored, {
      branch_id: c.branch,
      discrepancy_minor: '-5000',
      terminal_discrepancy_minor: '-10000',
      pending_fiscal_count: 3,
    });

    // The list shows both as accepted, also with accepted=only.
    const list = await bo.ops(p.analyst.token, c.branch, 'cash-shifts', {
      from: '2026-11-18',
      to: DAY,
      accepted: 'only',
    });
    assert.deepEqual(
      list.desks.map((d) => d.shifts.map((s) => [s.shift_id, s.status, s.acceptance.comment])),
      [
        [
          [SHIFT.earlier, 'accepted', null],
          [SHIFT.one, 'accepted', 'Недостача 50 ₸, терминал сверен, чеки оформят утром'],
        ],
      ],
    );
    assert.equal(list.desks[0].shifts[0].acceptance.accepted_at, done.acceptance.accepted_at);

    // Audit like every back-office command.
    const audit = (
      await c.cloud.pool.query(
        `SELECT action,entity_id::text AS entity,reason,actor_id::text AS actor FROM bo_audit
         WHERE branch_id=$1 AND action='cash_shift_accept' ORDER BY created_at`,
        [c.branch],
      )
    ).rows;
    assert.deepEqual(audit, [
      {
        action: 'cash_shift_accept',
        entity: SHIFT.earlier,
        reason: 'Синтетический приём смены',
        actor: p.manager.actor_id,
      },
      {
        action: 'cash_shift_accept',
        entity: SHIFT.one,
        reason: 'Синтетический приём смены',
        actor: p.shift.actor_id,
      },
    ]);
  }));

test('flag off: no view, no capability, no right, the command is unknown', () =>
  withSyncDatabases(async (c) => {
    const p = await people(c);
    await seedDay(c);
    const off = new Backoffice(c.cloud.pool, true, { rolesEnabled: true });
    await assert.rejects(
      off.ops(p.manager.token, c.branch, 'cash-shifts', { from: DAY, to: DAY }),
      refused('NOT_FOUND'),
    );
    const head = await off.read(p.manager.token, c.branch);
    assert.equal('cash_shifts' in head.capabilities, false);
    assert.ok(!head.permissions.includes('cash_shifts.accept'));
    await assert.rejects(
      off.command(p.manager.token, c.branch, accept(SHIFT.earlier)),
      refused('INVALID_REQUEST'),
    );
  }));

test('without cloud 095: the list is served, nothing accepted, accepting is NOT_READY', () =>
  olderSchema('095', (directory) =>
    withSyncDatabases(
      async (c) => {
        const p = await people(c);
        await seedDay(c);
        const bo = on(c);
        const head = await bo.read(p.manager.token, c.branch);
        assert.equal(head.capabilities.cash_shifts, true);
        assert.ok(!head.permissions.includes('cash_shifts.accept'));
        const r = await bo.ops(p.manager.token, c.branch, 'cash-shifts', { from: DAY, to: DAY });
        assert.deepEqual(r.coverage, { pos_tables: true, acceptances: false });
        assert.equal(r.accept_available, false);
        assert.deepEqual(
          r.desks.map((d) => d.shifts.map((s) => [s.shift_id, s.status])),
          [[[SHIFT.one, 'closed']], [[SHIFT.two, 'open']]],
        );
        const accepted = await bo.ops(p.manager.token, c.branch, 'cash-shifts', {
          from: DAY,
          to: DAY,
          accepted: 'only',
        });
        assert.deepEqual(accepted.desks, []);
        await assert.rejects(
          bo.command(p.manager.token, c.branch, accept(SHIFT.earlier)),
          refused('NOT_READY'),
        );
        // The analyst is refused by the right first.
        await assert.rejects(
          bo.command(p.analyst.token, c.branch, accept(SHIFT.earlier)),
          refused('FORBIDDEN'),
        );
      },
      { cloudMigrationDirectory: directory },
    ),
  ));

test('grants on PostgreSQL: off reads without acceptances, on reads them, write may accept', () =>
  withSyncDatabases(async (c) => {
    const p = await people(c);
    await seedDay(c);
    await zReport(c, {
      shift: randomUUID(),
      terminal: TERMINAL.three,
      opened: at('2026-11-20', '09:00:00'),
      closed: at('2026-11-20', '21:00:00'),
      opening: '0',
      cash_sales: '0',
      cash_refunds: '0',
      expected: '0',
      counted: '0',
      methods: [],
    });
    await on(c).command(p.manager.token, c.branch, accept(SHIFT.earlier));
    const role = 'cashshift_probe_' + randomUUID().replaceAll('-', '').slice(0, 12);
    const schema = (await c.cloud.pool.query('SELECT current_schema() s')).rows[0].s;
    await c.cloud.pool.query(`CREATE ROLE ${role} NOLOGIN`);
    try {
      await c.cloud.pool.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
      await c.cloud.pool.query(
        `GRANT SELECT ON cloud_pos_sales,cloud_pos_tenders,cloud_pos_refunds,cloud_pos_refund_tenders,
          cloud_pos_fiscal_receipts,cloud_pos_shift_reports,cloud_cashier_shifts,cloud_cashier_orders,
          bo_records,catalog_managers TO ${role}`,
      );
      const db = await c.cloud.pool.connect();
      const as = async (grants, run) => {
        await db.query('BEGIN');
        await db.query(cashShiftsGrants(role, grants, schema));
        await db.query(`SET LOCAL ROLE ${role}`);
        try {
          return await run();
        } finally {
          await db.query('ROLLBACK');
        }
      };
      const read = (canAccept = true) =>
        readCashShifts(db, c.branch, { from: '2026-11-18', to: DAY }, new Date(), { canAccept });
      try {
        await as({ enabled: false }, async () => {
          assert.equal(await cashShiftsReadable(db), false);
          const r = await read();
          assert.deepEqual(r.coverage, { pos_tables: true, acceptances: false });
          assert.equal(r.accept_available, false);
          assert.equal(r.desks[0].shifts[0].status, 'closed');
        });
        await as({ enabled: true }, async () => {
          assert.equal(await cashShiftsReadable(db), true);
          assert.equal(await cashShiftsWritable(db), false);
          const r = await read();
          assert.deepEqual(r.coverage, { pos_tables: true, acceptances: true });
          assert.equal(r.accept_available, false);
          assert.equal(r.desks[0].shifts[0].status, 'accepted');
          assert.equal(r.desks[0].shifts[0].acceptance.actor.name, 'Синтетический управляющий');
        });
        await as({ enabled: true, write: true }, async () => {
          assert.equal(await cashShiftsWritable(db), true);
          assert.equal((await read()).accept_available, true);
          assert.equal((await read(false)).accept_available, false);
          // The 20.11 shift of desk three is outside the window.
          assert.deepEqual(
            (await read()).desks.map((d) => d.terminal_id),
            [TERMINAL.one, TERMINAL.two],
          );
          await assert.rejects(
            db.query('UPDATE bo_cash_shift_acceptances SET comment=$1', ['Правка роли']),
            { code: '42501' },
          );
        });
      } finally {
        db.release();
      }
    } finally {
      await c.cloud.pool.query(`DROP OWNED BY ${role}`);
      await c.cloud.pool.query(`DROP ROLE ${role}`);
    }
  }));
