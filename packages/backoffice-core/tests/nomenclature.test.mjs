// «Номенклатура и техкарты» (owner 30.11/01.12.2026, cloud 084) on PostgreSQL: the iiko import of
// the owner tool and GET .../ops/nomenclature. Synthetic data only (nomenclature-fixture.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { withSyncDatabases } from '../../../tests/helpers/sync.mjs';
import { provisionCatalogManager } from '../../catalog-admin/dist/index.js';
import {
  Backoffice,
  BackofficeError,
  costNomenclature,
  decimalText,
  designateBackoffice,
  grantBackoffice,
  scaled,
} from '../dist/index.js';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  TOLERATED_PENDING,
  applyIikoExport,
  decimal,
  deployNomenclature,
  migrateNomenclature,
  prepareIikoExport,
  tiyn,
} from '../../../infra/staging/nomenclature-owner.mjs';
import { applyStores } from '../../../infra/staging/store-documents-owner.mjs';
import {
  BACKOFFICE_NOMENCLATURE_RELATIONS,
  backofficeNomenclatureGrants,
} from '../../../infra/staging/backoffice-nomenclature-grants.mjs';
import {
  EXPECTED_ON_1115,
  EXPECTED_ON_1201,
  I,
  syntheticIikoExport,
} from './nomenclature-fixture.mjs';

const CALC = { stockV2Enabled: true, rolesEnabled: true, calculatorEnabled: true };
async function person(c, name, grant, designation) {
  const p = await provisionCatalogManager(c.cloud.pool, {
    organization_id: c.org,
    name,
    branch_ids: [c.branch],
  });
  await grantBackoffice(c.cloud.pool, p.actor_id, c.branch, grant);
  if (designation)
    await designateBackoffice(c.cloud.pool, p.actor_id, c.branch, designation, 'Синтетика');
  return p;
}
const sha = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
async function load(c, input = syntheticIikoExport()) {
  const prepared = prepareIikoExport(input);
  const client = await c.cloud.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await applyIikoExport(client, c.org, prepared, { sha256: sha(input) });
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

test('prepare: the iiko export as exact rows, refused when not understood', () => {
  const p = prepareIikoExport(syntheticIikoExport());
  assert.deepEqual(p.counts, {
    refs: 8,
    groups: 3,
    items: 12,
    items_by_type: { GOODS: 4, DISH: 2, PREPARED: 3, MODIFIER: 1, SERVICE: 1 },
    deleted_items: 1,
    charts: 7,
    chart_lines: 12,
    cost_prices: 10,
  });
  assert.deepEqual(p.issues, []);
  assert.equal(p.plan, prepareIikoExport(syntheticIikoExport()).plan, 'the plan is stable');
  const marinated = p.rows.charts.filter((c) => c.item_id === I.marinated);
  assert.deepEqual(
    marinated.map((c) => [c.date_from, c.date_to]),
    [
      ['2026-11-01', '2026-12-01'],
      ['2026-12-01', null],
    ],
  );
  assert.equal(marinated[0].lines[1].amount_in, '0.0005', 'half a gram stays exact');
  const vacuum = p.rows.charts.find((c) => c.item_id === I.vacuum);
  assert.equal(vacuum.writeoff_strategy, 'DIRECT');
  assert.equal(vacuum.lines[0].store_spec.inverse, true);
  const oil = p.rows.items.find((i) => i.id === I.oil);
  assert.deepEqual(oil.containers[0], {
    id: oil.containers[0].id,
    name: 'Канистра 5 л',
    num: '1',
    count: '5',
    full_weight: '4.7',
    deleted: false,
  });
  assert.equal(p.rows.items.find((i) => i.id === I.burger).sale_price_minor, '250000');
  assert.equal(p.rows.prices.find((x) => x.item_id === I.fried).operating_cost_minor, '25362');
  assert.equal(tiyn(253.62), '25362');
  assert.throws(() => tiyn(1.005), /finer than a tiyn/);
  assert.equal(decimal(0.1 + 0.2), '0.3');
  assert.equal(decimal(0.0416), '0.0416');
  // Anything not understood stops the import.
  const bad = (change) => {
    const x = syntheticIikoExport();
    change(x);
    return () => prepareIikoExport(x);
  };
  assert.throws(
    bad((x) => (x.source = 'example.com')),
    /Unknown export source/,
  );
  assert.throws(
    bad((x) => (x.details[I.salt].type = 'WEIRD')),
    /Unknown product type/,
  );
  assert.throws(
    bad((x) => (x.charts[I.burger][0].items[0].product = I.burger.replace('21', '99'))),
    /unknown product/,
  );
  assert.throws(
    bad((x) => (x.charts[I.burger][0].writeoffStrategy = 'LATER')),
    /strategy/,
  );
  assert.throws(
    bad((x) => (x.charts[I.burger][0].assembledAmount = 0)),
    /yield/,
  );
  assert.throws(
    bad((x) => (x.charts[I.burger][0].items[0].amountIn = -1)),
    /Invalid quantity/,
  );
  // Overlapping versions are imported as they are and reported.
  const overlap = syntheticIikoExport();
  overlap.charts[I.marinated][1].dateTo = '2026-12-05T00:00:00.000+05:00';
  assert.deepEqual(
    prepareIikoExport(overlap).issues.map((i) => i.reason),
    ['overlapping_versions'],
  );
});

test('cost: брутто × price / yield, nested, exact decimals', () => {
  assert.equal(scaled('0.0005', 9), 500000n);
  assert.equal(decimalText(500000n, 9), '0.0005');
  assert.throws(() => scaled('0.0000000001', 9));
  const items = [
    { id: 'g', type: 'GOODS' },
    { id: 'p', type: 'PREPARED' },
    { id: 'd', type: 'DISH' },
    { id: 'loop', type: 'PREPARED' },
  ];
  const charts = [
    {
      id: 'c1',
      item_id: 'p',
      date_from: '2026-01-01',
      date_to: null,
      assembled_amount: '0.5',
      lines: [{ item_id: 'g', amount_in: '0.25' }],
    },
    {
      id: 'c2',
      item_id: 'd',
      date_from: '2026-01-01',
      date_to: null,
      assembled_amount: '1',
      lines: [
        { item_id: 'p', amount_in: '0.1' },
        { item_id: 'x', amount_in: '1' },
      ],
    },
    {
      id: 'c3',
      item_id: 'loop',
      date_from: '2026-01-01',
      date_to: null,
      assembled_amount: '1',
      lines: [{ item_id: 'loop', amount_in: '1' }],
    },
  ];
  // 1000 ₸ per kg = 100000 tiyn = 10^11 micro-tiyn.
  const r = costNomenclature(items, charts, new Map([['g', 100_000_000_000n]]), '2026-06-01');
  assert.equal(r.cost('p').unit, 50_000_000_000n, '0.25 kg × 1000 ₸ / 0.5 = 500 ₸');
  const d = r.cost('d');
  assert.equal(d.unit, 5_000_000_000n, 'the known lines: 0.1 × 500 ₸');
  assert.deepEqual([...d.missing], ['x']);
  assert.deepEqual([...r.cost('loop').missing], ['loop'], 'a cycle is missing, never endless');
  assert.equal(costNomenclature(items, charts, new Map(), '2025-01-01').cost('p').unit, null);
});

test('grants: SELECT only, reset of the 084 relations', () => {
  const on = backofficeNomenclatureGrants('pickchick_app', { enabled: true });
  const off = backofficeNomenclatureGrants('pickchick_app', { enabled: false });
  for (const r of BACKOFFICE_NOMENCLATURE_RELATIONS) {
    assert.match(on, new RegExp(`GRANT SELECT ON "public"."${r}" TO "pickchick_app"`));
    assert.match(off, new RegExp(`REVOKE ALL ON "public"."${r}" FROM "pickchick_app"`));
  }
  assert.doesNotMatch(on, /INSERT|UPDATE|DELETE/);
  assert.doesNotMatch(off, /GRANT/);
  assert.throws(() => backofficeNomenclatureGrants('bad role', { enabled: true }));
});

// The cloud ledger of 02.12.2026: everything up to 082 except 078; 083 and 084 not yet.
const MIGRATIONS = fileURLToPath(new URL('../../../db/cloud/migrations/', import.meta.url));
function ledger(missing) {
  const files = readdirSync(MIGRATIONS)
    .filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n))
    .sort();
  const rows = files
    .filter((n) => n < '085' && !missing.includes(n))
    .map((version) => ({
      version,
      scope: 'cloud',
      checksum: createHash('sha256')
        .update(readFileSync(MIGRATIONS + version, 'utf8'))
        .digest('hex'),
    }));
  const queries = [];
  const client = {
    queries,
    async query(sql, params) {
      if (/^SELECT version,checksum,scope FROM schema_migrations/.test(sql)) return { rows };
      if (/^SELECT version FROM schema_migrations/.test(sql))
        return { rows: rows.map(({ version }) => ({ version })) };
      queries.push(params ? params[0] : sql.slice(0, 40));
      return { rows: [] };
    },
  };
  return client;
}
const PROD = [
  '078_cloud_app_splash.sql',
  '083_cloud_webkassa_receipts.sql',
  '084_cloud_backoffice_nomenclature.sql',
];

test('deploy-084: tolerates only 078/083 pending; applies 084, or 083 then 084 on request', async () => {
  assert.deepEqual(TOLERATED_PENDING, PROD.slice(0, 2));
  const only = ledger(PROD);
  const result = await deployNomenclature(only, {
    directory: MIGRATIONS,
    migrate: migrateNomenclature,
    inspect: true,
  });
  assert.deepEqual(result.applied, ['084_cloud_backoffice_nomenclature.sql']);
  assert.deepEqual(
    only.queries.filter((q) => /^\d{3}_/.test(q)),
    ['084_cloud_backoffice_nomenclature.sql'],
  );
  const both = ledger(PROD);
  const ordered = await deployNomenclature(both, {
    directory: MIGRATIONS,
    migrate: migrateNomenclature,
    inspect: false,
    with083: true,
  });
  assert.deepEqual(ordered.applied, PROD.slice(1));
  assert.deepEqual(
    both.queries.filter((q) => /^\d{3}_/.test(q)),
    PROD.slice(1),
  );
  // Nothing pending but 084: the same; --with-083 then has nothing to apply and refuses.
  assert.deepEqual(await migrateNomenclature(ledger(PROD.slice(2)), MIGRATIONS), [
    '084_cloud_backoffice_nomenclature.sql',
  ]);
  await assert.rejects(
    migrateNomenclature(ledger(PROD.slice(2)), MIGRATIONS, { with083: true }),
    /083 is not pending/,
  );
  // Another pending migration, a changed file or an applied 084 are refused before any write.
  for (const [missing, error] of [
    [[...PROD, '081_cloud_kiosk_branch_settings.sql'], /Unexpected pending migrations/],
  ]) {
    const client = ledger(missing);
    await assert.rejects(migrateNomenclature(client, MIGRATIONS), error);
    assert.deepEqual(client.queries, []);
  }
  const changed = ledger(PROD);
  const original = changed.query;
  changed.query = async (sql, params) => {
    const answer = await original(sql, params);
    if (/^SELECT version,checksum/.test(sql))
      answer.rows[3] = { ...answer.rows[3], checksum: '0'.repeat(64) };
    return answer;
  };
  await assert.rejects(migrateNomenclature(changed, MIGRATIONS), /Changed migration/);
  await assert.rejects(
    deployNomenclature(ledger(PROD.slice(0, 2)), {
      directory: MIGRATIONS,
      migrate: migrateNomenclature,
    }),
    /Already deployed/,
  );
});

test('import on PostgreSQL: rows, a repeat changes nothing, a removed version goes', () =>
  withSyncDatabases(async (c) => {
    const first = await load(c);
    assert.equal(first.charts, 7);
    assert.equal(first.removed_charts, 0);
    const again = await load(c);
    assert.equal(again.removed_charts, 0);
    const count = async (t) =>
      Number((await c.cloud.pool.query(`SELECT count(*) n FROM ${t}`)).rows[0].n);
    assert.equal(await count('bo_nomenclature_items'), 12);
    assert.equal(await count('bo_assembly_chart_lines'), 12);
    assert.equal(await count('bo_nomenclature_imports'), 2);
    const fewer = syntheticIikoExport();
    fewer.charts[I.marinated] = fewer.charts[I.marinated].slice(0, 1);
    const third = await load(c, fewer);
    assert.equal(third.removed_charts, 1);
    assert.equal(await count('bo_assembly_charts'), 6);
    await assert.rejects(c.cloud.pool.query('DELETE FROM bo_nomenclature_imports'), /append-only/);
  }));

test('ops/nomenclature: the list and the card with the cost of the day, for money readers', () =>
  withSyncDatabases(async (c) => {
    const manager = await person(c, 'Синтетический управляющий', 'manager');
    const shift = await person(c, 'Синтетический начальник смены', 'analyst', 'shift_manager');
    const off = new Backoffice(c.cloud.pool, true, { stockV2Enabled: true, rolesEnabled: true });
    await assert.rejects(
      off.ops(manager.token, c.branch, 'nomenclature'),
      (e) => e instanceof BackofficeError && e.code === 'NOT_FOUND',
    );
    assert.equal('nomenclature' in (await off.read(manager.token, c.branch)).capabilities, false);
    await load(c);
    const bo = new Backoffice(c.cloud.pool, true, CALC);
    assert.equal((await bo.read(manager.token, c.branch)).capabilities.nomenclature, true);
    await assert.rejects(
      bo.ops(shift.token, c.branch, 'nomenclature'),
      (e) => e instanceof BackofficeError && e.code === 'FORBIDDEN',
    );
    await assert.rejects(
      bo.ops(manager.token, c.branch, 'nomenclature', { date: '1.12' }),
      BackofficeError,
    );
    const list = await bo.ops(manager.token, c.branch, 'nomenclature', { date: '2026-12-01' });
    assert.equal(list.view, 'nomenclature');
    assert.equal(list.items.length, 12);
    assert.equal(list.groups.length, 3);
    assert.equal(list.imported.source, 'synthetic.iikoweb.ru');
    const item = (key) => list.items.find((i) => i.id === I[key]);
    for (const [key, cost] of Object.entries(EXPECTED_ON_1201)) {
      assert.equal(item(key).cost_minor, cost, key);
      assert.equal(item(key).complete, true, key);
      assert.equal(item(key).iiko_cost_minor, cost, key + ' agrees with iiko');
    }
    assert.equal(item('fillet').cost_source, 'price');
    assert.equal(item('burger').cost_source, 'chart');
    assert.equal(item('burger').sale_price_minor, '250000');
    assert.equal(item('marinated').versions, 2);
    assert.equal(item('delivery').cost_minor, null);
    assert.equal(item('old').deleted, true);
    const before = await bo.ops(manager.token, c.branch, 'nomenclature', { date: '2026-11-15' });
    for (const [key, cost] of Object.entries(EXPECTED_ON_1115))
      assert.equal(before.items.find((i) => i.id === I[key]).cost_minor, cost, key);
    // The Glovo card starts on 14.11: before it the dish has no card in force.
    const early = await bo.ops(manager.token, c.branch, 'nomenclature', { date: '2026-11-10' });
    assert.equal(early.items.find((i) => i.id === I.glovo).cost_minor, null);
    const card = await bo.ops(manager.token, c.branch, 'nomenclature', {
      id: I.marinated,
      date: '2026-12-01',
    });
    assert.equal(card.item.name, 'П* Синтетическое филе маринованное');
    assert.deepEqual(
      card.versions.map((v) => [v.date_from, v.date_to, v.in_force]),
      [
        ['2026-11-01', '2026-12-01', false],
        ['2026-12-01', null, true],
      ],
    );
    const now = card.versions[1];
    assert.equal(now.technology, 'Синтетическая технология');
    assert.deepEqual(
      now.lines.map((l) => [
        l.name,
        l.unit,
        l.amount_in,
        l.amount_middle,
        l.amount_out,
        l.cost_minor,
      ]),
      [
        ['С* Синтетическое филе', 'кг', '1', '0.95', '0.95', '200000'],
        ['С* Синтетическая соль', 'кг', '0.01', '0.01', '0.01', '100'],
      ],
    );
    assert.deepEqual(
      card.used_in.map((u) => u.id),
      [I.fried],
    );
    const vacuum = await bo.ops(manager.token, c.branch, 'nomenclature', { id: I.vacuum });
    assert.equal(vacuum.versions[0].writeoff_strategy, 'DIRECT');
    assert.equal(vacuum.versions[0].writeoff_departments.departments.length, 1);
    const burger = await bo.ops(manager.token, c.branch, 'nomenclature', { id: I.burger });
    assert.equal(burger.item.modifier_names[I.sauce], 'Синтетический соус');
    assert.equal(burger.item.modifiers[0].children[0].free, 1);
    const oil = await bo.ops(manager.token, c.branch, 'nomenclature', { id: I.oil });
    assert.equal(oil.item.containers[0].count, '5');
    await assert.rejects(
      bo.ops(manager.token, c.branch, 'nomenclature', {
        id: '00000000-0000-4000-8000-000000000999',
      }),
      (e) => e instanceof BackofficeError && e.code === 'NOT_FOUND',
    );
  }));

test('ops/nomenclature: live 090 warehouse average cost overrides iiko price on and after invoice date', () =>
  withSyncDatabases(async (c) => {
    const manager = await person(c, 'Синтетический управляющий', 'manager');
    await load(c);
    const KITCHEN = '00000000-0000-4000-8000-0000000000f1';
    const client = await c.cloud.pool.connect();
    try {
      await client.query('BEGIN');
      await applyStores(client, c.branch, KITCHEN);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    const bo = new Backoffice(c.cloud.pool, true, CALC);
    // Post an incoming invoice on 2026-12-01 buying fillet at 3000 ₸/kg (vs iiko 2000 ₸/kg).
    await bo.command(manager.token, c.branch, {
      request_id: randomUUID(),
      reason: 'Синтетический приход для себестоимости',
      command: {
        type: 'store_document_save',
        id: randomUUID(),
        expected_revision: 0,
        document_type: 'incoming_invoice',
        date_at: '2026-12-01T10:00',
        store_id: KITCHEN,
        store_to_id: null,
        counteragent: 'Поставщик',
        account: '',
        comment: '',
        lines: [
          {
            item_id: I.fillet,
            amount: '10',
            sum_minor: 3000000,
            actual_amount: null,
            direction: null,
          },
        ],
        post: true,
      },
    });
    const onDay = await bo.ops(manager.token, c.branch, 'nomenclature', { date: '2026-12-01' });
    const get = (res, key) => res.items.find((i) => i.id === I[key]);
    assert.equal(get(onDay, 'fillet').cost_minor, '300000');
    assert.equal(get(onDay, 'fillet').iiko_cost_minor, '200000');
    assert.equal(get(onDay, 'fillet').cost_source, 'price');
    assert.equal(get(onDay, 'marinated').cost_minor, '300100');
    assert.equal(get(onDay, 'fried').cost_minor, '37362');
    assert.equal(get(onDay, 'burger').cost_minor, '42362');
    assert.equal(get(onDay, 'glovo').cost_minor, '47362');
    assert.equal(get(onDay, 'vacuum').cost_minor, '300000');
    // Before the invoice date, fillet still falls back to iiko's exported price.
    const dayBefore = await bo.ops(manager.token, c.branch, 'nomenclature', { date: '2026-11-30' });
    assert.equal(get(dayBefore, 'fillet').cost_minor, '200000');
  }));
