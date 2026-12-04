// «Склады списания по типам мест приготовления» and the automatic write-offs of the day (owner
// 04.12.2026, stage 3 «Склад как в iiko», cloud 091): the goods of a sold dish leave the store of
// its cooking place type (no type, no rule: the main store); staff meals, marketing and dishes
// removed after the kitchen started go into their own automatic «Акт списания», not into the act
// of realization. Unit tests of the routing, the owner tool and the grants, then PostgreSQL with
// the synthetic iiko export, a synthetic catalog and synthetic cashier sales.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withSyncDatabases } from '../../../tests/helpers/sync.mjs';
import {
  Backoffice,
  BackofficeError,
  P1_COMMAND_FLAGS,
  P1_COMMAND_PERMISSIONS,
  P1Command,
  STORE_RULE_DELETED,
  defaultStoreRouting,
  placeRouting,
} from '../dist/index.js';
import { applyIikoExport, prepareIikoExport } from '../../../infra/staging/nomenclature-owner.mjs';
import {
  MIGRATION_090,
  MIGRATION_091,
  applyPlaceRules,
  applyStores,
  migrateStoreAutoWriteoffs,
  migrateStoreDocuments,
  planPlaceRules,
} from '../../../infra/staging/store-documents-owner.mjs';
import { backofficeNomenclatureGrants } from '../../../infra/staging/backoffice-nomenclature-grants.mjs';
import { I, syntheticIikoExport } from './nomenclature-fixture.mjs';
import { kitchen, people, posSale, publishMenuFixture } from './consumption-fixture.mjs';

const CALC = { stockV2Enabled: true, rolesEnabled: true, calculatorEnabled: true };
const KITCHEN = '00000000-0000-4000-8000-0000000000f1';
const BAR = '00000000-0000-4000-8000-0000000000f2';
// The cooking places: «Кухня» of the synthetic export, «Бар» added by the test.
const PLACE_KITCHEN = '00000000-0000-4000-8000-0000000000c1';
const PLACE_BAR = '00000000-0000-4000-8000-0000000000c2';
const MIGRATIONS = fileURLToPath(new URL('../../../db/cloud/migrations/', import.meta.url));
const Q = 1_000_000_000n;
const refused = (code, reason) => (e) =>
  e instanceof BackofficeError && e.code === code && (reason === undefined || e.reason === reason);
const request = (command, reason = 'Синтетические склады списания') => ({
  request_id: randomUUID(),
  reason,
  command,
});
const day = (offset) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(
    new Date(Date.now() + offset * 86_400_000),
  );
const scaled = (v) => {
  const [i, f = ''] = v.split('.');
  return BigInt(i) * Q + BigInt(f.padEnd(9, '0'));
};
const text = (n) => {
  const s = n.toString().padStart(10, '0');
  const f = s.slice(-9).replace(/0+$/, '');
  return s.slice(0, -9).replace(/^0+(?=\d)/, '') + (f ? '.' + f : '');
};

// ------------------------------------------------------------------------------- unit ----

test('placeRouting: the rule of the sold dish’s place, else the main store', () => {
  const route = placeRouting(
    [
      { place_id: PLACE_BAR, store_id: BAR, store_deleted: false },
      { place_id: 'p-gone', store_id: 'old', store_deleted: true },
    ],
    KITCHEN,
  );
  const line = (place_id) => ({
    item_id: 'x',
    type: 'GOODS',
    kind: 'goods',
    dish_id: 'd',
    place_id,
  });
  assert.equal(route(line(PLACE_BAR)), BAR);
  assert.equal(route(line(PLACE_KITCHEN)), KITCHEN, 'a place without a rule');
  assert.equal(route(line(null)), KITCHEN, 'a dish without a cooking place');
  assert.deepEqual(route(line('p-gone')), { store_id: KITCHEN, warning: STORE_RULE_DELETED });
  assert.equal(placeRouting([], null)(line(null)), null);
  assert.equal(defaultStoreRouting(KITCHEN)(line(PLACE_BAR)), KITCHEN);
});

test('store_place_rules_save: a P1 command of the calculator with stock.settings', () => {
  assert.equal(P1_COMMAND_PERMISSIONS.store_place_rules_save, 'stock.settings');
  assert.deepEqual(P1_COMMAND_FLAGS.store_place_rules_save, ['calculatorEnabled']);
  const ok = {
    type: 'store_place_rules_save',
    rules: [
      { place_id: PLACE_BAR, store_id: BAR },
      { place_id: PLACE_KITCHEN, store_id: null },
    ],
  };
  assert.equal(P1Command.safeParse(ok).success, true);
  for (const bad of [
    { ...ok, rules: [] },
    { ...ok, rules: [ok.rules[0], { place_id: PLACE_BAR, store_id: null }] },
    { ...ok, rules: [{ place_id: 'bar', store_id: BAR }] },
    { ...ok, rules: [{ place_id: PLACE_BAR }] },
    { ...ok, branch_id: KITCHEN },
  ])
    assert.equal(P1Command.safeParse(bad).success, false, JSON.stringify(bad));
});

test('place-rules: «Бар» to the bar store, «Кухня» and «Гор цех» to the main store', () => {
  const stores = [
    { id: KITCHEN, name: 'Склад Кухня', is_default: true, deleted: false },
    { id: BAR, name: 'Склад Бар', is_default: false, deleted: false },
    { id: 'old', name: 'Старый бар', is_default: false, deleted: true },
  ];
  const places = [
    { id: 'p1', name: 'Кухня', deleted: false },
    { id: 'p2', name: 'Бар', deleted: false },
    { id: 'p3', name: 'Гор цех', deleted: false },
    { id: 'p4', name: 'Кондитерская', deleted: false },
    { id: 'p5', name: 'Бар старый', deleted: true },
  ];
  assert.deepEqual(planPlaceRules({ places, stores }), {
    main_store: { id: KITCHEN, name: 'Склад Кухня' },
    rules: [
      { place_id: 'p1', place: 'Кухня', store_id: KITCHEN, store: 'Склад Кухня' },
      { place_id: 'p2', place: 'Бар', store_id: BAR, store: 'Склад Бар' },
      { place_id: 'p3', place: 'Гор цех', store_id: KITCHEN, store: 'Склад Кухня' },
    ],
    skipped: [{ place_id: 'p4', place: 'Кондитерская', reason: 'not known: the main store' }],
  });
  const two = [...stores, { id: 'b2', name: 'Бар 2', is_default: false, deleted: false }];
  assert.deepEqual(planPlaceRules({ places: places.slice(1, 2), stores: two }).skipped, [
    { place_id: 'p2', place: 'Бар', reason: 'several bar stores' },
  ]);
  assert.throws(
    () => planPlaceRules({ places, stores: stores.slice(1) }),
    /The branch has no main store/,
  );
});

test('grants: the rules SELECT with on, INSERT, UPDATE and DELETE with write', () => {
  const on = backofficeNomenclatureGrants('pickchick_app', { enabled: true });
  const write = backofficeNomenclatureGrants('pickchick_app', { enabled: true, write: true });
  assert.match(on, /GRANT SELECT ON "public"."bo_store_place_rules" TO "pickchick_app"/);
  assert.match(
    write,
    /GRANT SELECT, INSERT, UPDATE, DELETE ON "public"."bo_store_place_rules" TO "pickchick_app"/,
  );
});

// A ledger of everything before `upTo` except `missing` (the shape nomenclature.test.mjs uses).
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

test('deploy-091: 090 applied, only 091 pending; deploy-090 still passes with 091 present', async () => {
  const ok = ledger(MIGRATION_091);
  assert.deepEqual(await migrateStoreAutoWriteoffs(ok, MIGRATIONS), [MIGRATION_091]);
  assert.deepEqual(
    ok.queries.filter((q) => /^\d{3}_/.test(q)),
    [MIGRATION_091],
  );
  // The 078 the owner's ledger tolerates.
  const tolerated = ledger(MIGRATION_091, ['078_cloud_app_splash.sql']);
  assert.deepEqual(await migrateStoreAutoWriteoffs(tolerated, MIGRATIONS), [MIGRATION_091]);
  for (const [client, error] of [
    [ledger(MIGRATION_091, [MIGRATION_090]), /090 is not applied/],
    [ledger(MIGRATION_091, ['089_cloud_point_server_replace.sql']), /Unexpected pending/],
    [ledger('092'), /Already deployed/],
  ]) {
    await assert.rejects(migrateStoreAutoWriteoffs(client, MIGRATIONS), error);
    assert.deepEqual(client.queries, []);
  }
  // deploy-090 looks only up to 090: 091 in the directory does not stop it.
  const at090 = ledger(MIGRATION_090);
  assert.deepEqual(await migrateStoreDocuments(at090, MIGRATIONS), [MIGRATION_090]);
});

// ------------------------------------------------------------------------- PostgreSQL ----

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
const link = (c, key, channel, item) =>
  c.cloud.pool.query(
    `INSERT INTO bo_menu_dish_links(branch_id,organization_id,catalog_key,channel,item_id,source)
     VALUES($1,$2,$3,$4,$5,'import')`,
    [c.branch, c.org, key, channel, item],
  );
/** The synthetic export, the main store, the menu and its links; the bar of `bar`. */
async function load(c, { bar = true } = {}) {
  const input = syntheticIikoExport();
  await inTransaction(c, (client) =>
    applyIikoExport(client, c.org, prepareIikoExport(input), {
      sha256: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    }),
  );
  await inTransaction(c, (client) => applyStores(client, c.branch, KITCHEN));
  if (bar) {
    await c.cloud.pool.query(
      `INSERT INTO bo_stores(branch_id,organization_id,id,name) VALUES($1,$2,$3,'Синтетический склад Бар')`,
      [c.branch, c.org, BAR],
    );
    await c.cloud.pool.query(
      `INSERT INTO bo_nomenclature_refs(organization_id,kind,id,name) VALUES($1,'cooking_place',$2,'Бар')`,
      [c.org, PLACE_BAR],
    );
    // The aggregator's dish is the bar's here: «nuggets» of the hall sells it.
    await c.cloud.pool.query(
      'UPDATE bo_nomenclature_items SET cooking_place_id=$2 WHERE organization_id=$1 AND id=$3',
      [c.org, PLACE_BAR, I.glovo],
    );
  }
  const who = await people(c);
  const { release } = await publishMenuFixture(c);
  await link(c, 'burger', 'hall', I.burger);
  await link(c, 'burger:extra:sauce', 'hall', I.sauce);
  await link(c, 'nuggets', 'hall', I.glovo);
  return { ...who, release };
}
const at = (d, time) => `${d}T${time}:00+05:00`;
// Per sold unit (the synthetic cards): a burger is fried fillet (0.12 kg fillet, 0.0012 kg salt,
// 0.015 l oil) and a box; the sauce 0.03 l oil; the aggregator's dish a burger and a box more.
const BURGER = { [I.fillet]: '0.12', [I.salt]: '0.0012', [I.oil]: '0.015', [I.box]: '1' };
const SAUCE = { [I.oil]: '0.03' };
const GLOVO = { ...BURGER, [I.box]: '2' };
const sum = (...parts) => {
  const out = {};
  for (const [part, times] of parts)
    for (const [item, amount] of Object.entries(part))
      out[item] = (out[item] ?? 0n) + scaled(amount) * BigInt(times);
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, text(v)]));
};

test('склады списания: rules, routing by the dish’s place and the automatic write-offs', () =>
  withSyncDatabases(async (c) => {
    const { manager, accountant, release } = await load(c);
    const bo = new Backoffice(c.cloud.pool, true, CALC);
    const nomenclature = (q) => bo.ops(manager.token, c.branch, 'nomenclature', q);
    const save = (token, rules) =>
      bo.command(token, c.branch, request({ type: 'store_place_rules_save', rules }));
    const post = (d) =>
      bo.command(manager.token, c.branch, request({ type: 'store_sales_act_post', day: d }));

    // Capabilities and the right: the manager only.
    const read = await bo.read(manager.token, c.branch);
    assert.equal(read.capabilities.store_place_rules, true);
    assert.ok(read.permissions.includes('stock.settings'));
    const acc = await bo.read(accountant.token, c.branch);
    assert.ok(!acc.permissions.includes('stock.settings'));

    // The rules read: the places of the organization, none set, the main store.
    const empty = await nomenclature({ store: 'place_rules' });
    assert.deepEqual(empty, {
      places: [
        { id: PLACE_BAR, name: 'Бар', deleted: false },
        { id: PLACE_KITCHEN, name: 'Кухня', deleted: false },
      ],
      rules: [],
      default_store_id: KITCHEN,
      ready: true,
    });
    await assert.rejects(
      nomenclature({ store: 'place_rules', extra: '1' }),
      refused('INVALID_REQUEST'),
    );

    // The command: rights, an unknown place, a store of another branch.
    await assert.rejects(
      save(accountant.token, [{ place_id: PLACE_BAR, store_id: BAR }]),
      refused('FORBIDDEN'),
    );
    await assert.rejects(
      save(manager.token, [{ place_id: randomUUID(), store_id: BAR }]),
      refused('INVALID_REQUEST', 'PLACE_UNKNOWN'),
    );
    const other = randomUUID();
    const otherStore = randomUUID();
    await c.cloud.pool.query(
      "INSERT INTO branches(id,organization_id,legal_entity_id,code,name) VALUES($1,$2,$3,'SYNC2','Synthetic 2')",
      [other, c.org, c.legal],
    );
    await c.cloud.pool.query(
      "INSERT INTO bo_stores(branch_id,organization_id,id,name) VALUES($1,$2,$3,'Чужой склад')",
      [other, c.org, otherStore],
    );
    await assert.rejects(
      save(manager.token, [{ place_id: PLACE_BAR, store_id: otherStore }]),
      refused('INVALID_REQUEST', 'STORE_UNKNOWN'),
    );
    const set = await save(manager.token, [
      { place_id: PLACE_BAR, store_id: BAR },
      { place_id: PLACE_KITCHEN, store_id: KITCHEN },
    ]);
    assert.deepEqual(set, {
      rules: [
        { place_id: PLACE_KITCHEN, store_id: KITCHEN },
        { place_id: PLACE_BAR, store_id: BAR },
      ].sort((a, b) => a.place_id.localeCompare(b.place_id)),
      default_store_id: KITCHEN,
    });
    // null removes a rule: «Кухня» goes to the main store again.
    const removed = await save(manager.token, [{ place_id: PLACE_KITCHEN, store_id: null }]);
    assert.deepEqual(removed.rules, [{ place_id: PLACE_BAR, store_id: BAR }]);
    assert.deepEqual((await nomenclature({ store: 'place_rules' })).rules, removed.rules);
    // The audit keeps what was there before and what is after.
    const audit = (
      await c.cloud.pool.query(
        `SELECT before_value,after_value FROM bo_audit WHERE branch_id=$1
           AND action='store_place_rules_save' ORDER BY created_at`,
        [c.branch],
      )
    ).rows;
    assert.equal(audit.length, 2);
    assert.deepEqual(audit[0].before_value, { rules: [] });
    assert.deepEqual(audit[1].before_value, { rules: set.rules });
    assert.deepEqual(audit[1].after_value, removed);

    // An opening receipt the day before so the worker would look at the day too.
    await bo.command(
      manager.token,
      c.branch,
      request({
        type: 'store_document_save',
        id: randomUUID(),
        expected_revision: 0,
        document_type: 'incoming_invoice',
        date_at: `${day(-2)}T08:00`,
        store_id: KITCHEN,
        store_to_id: null,
        counteragent: 'Синтетический поставщик',
        account: '',
        comment: '',
        lines: [I.fillet, I.salt, I.oil, I.box].map((item_id) => ({
          item_id,
          amount: '100',
          sum_minor: 1_000_000,
          actual_amount: null,
          direction: null,
        })),
        post: true,
      }),
    );

    // Yesterday: revenue (two burgers with the sauce, one aggregator's dish of the bar), a staff
    // meal, marketing of the bar, a burger voided after the kitchen started, one voided before.
    const d = day(-1);
    await posSale(c, release, {
      at: at(d, '12:00'),
      number: 1,
      lines: [
        ['burger', 2, [['extra', 'sauce']]],
        ['nuggets', 1],
      ],
    });
    await posSale(c, release, {
      at: at(d, '13:00'),
      number: 2,
      lines: [['burger', 1]],
      revenue: 'staff_meal',
    });
    await posSale(c, release, {
      at: at(d, '14:00'),
      number: 3,
      lines: [['nuggets', 1]],
      revenue: 'marketing',
    });
    const removedOrder = await posSale(c, release, {
      at: at(d, '15:00'),
      number: 4,
      lines: [['burger', 1]],
      voided: at(d, '15:10'),
    });
    await kitchen(c, removedOrder, 'in_production');
    await posSale(c, release, {
      at: at(d, '16:00'),
      number: 5,
      lines: [['burger', 1]],
      voided: at(d, '16:01'),
    });

    const first = await post(d);
    const shape = (docs) =>
      docs.map((x) => [x.store_id, x.document_type, x.account, x.number, x.revision, x.action]);
    assert.deepEqual(shape(first.documents), [
      [KITCHEN, 'sales', '', '1', 1, 'created'],
      [KITCHEN, 'writeoff', 'staff_meal', '1', 1, 'created'],
      [KITCHEN, 'writeoff', 'dish_removal', '2', 1, 'created'],
      [BAR, 'sales', '', '2', 1, 'created'],
      [BAR, 'writeoff', 'marketing', '3', 1, 'created'],
    ]);
    const lines = async (id) => {
      const doc = (await nomenclature({ store: 'document', id })).document;
      return Object.fromEntries(doc.lines.map((l) => [l.item_id, l.amount]));
    };
    const [kitchenAct, staff, removal, barAct, marketing] = first.documents;
    assert.deepEqual(await lines(kitchenAct.id), sum([BURGER, 2], [SAUCE, 2]));
    assert.deepEqual(await lines(staff.id), sum([BURGER, 1]));
    assert.deepEqual(await lines(removal.id), sum([BURGER, 1]));
    assert.deepEqual(await lines(barAct.id), sum([GLOVO, 1]));
    assert.deepEqual(await lines(marketing.id), sum([GLOVO, 1]));
    assert.equal(first.totals.lines, 4 * 5);
    assert.deepEqual(first.item_warnings, []);
    // All of them together are exactly the act of realization of the day (the read-only report
    // still counts every class, and the voided-before-the-kitchen burger nowhere).
    const report = await nomenclature({ realization: d });
    assert.equal(report.split, undefined);
    assert.deepEqual(
      Object.fromEntries(report.goods.map((g) => [g.item_id, g.quantity])),
      sum([BURGER, 4], [SAUCE, 2], [GLOVO, 2]),
    );

    // The journal: automatic write-offs with their accounts, read only.
    const list = await nomenclature({ store: 'documents', from: d, to: d });
    assert.deepEqual(
      list.documents
        .map((x) => [x.document_type, x.account, x.source, x.status, x.store_id])
        .sort((a, b) => a.join().localeCompare(b.join())),
      [
        ['sales', '', 'auto', 'processed', BAR],
        ['sales', '', 'auto', 'processed', KITCHEN],
        ['writeoff', 'dish_removal', 'auto', 'processed', KITCHEN],
        ['writeoff', 'marketing', 'auto', 'processed', BAR],
        ['writeoff', 'staff_meal', 'auto', 'processed', KITCHEN],
      ].sort((a, b) => a.join().localeCompare(b.join())),
    );
    await assert.rejects(
      bo.command(
        manager.token,
        c.branch,
        request({ type: 'store_document_state', id: staff.id, expected_revision: 1, state: 'new' }),
      ),
      refused('INVALID_REQUEST', 'AUTO_DOCUMENT'),
    );
    await assert.rejects(
      bo.command(
        manager.token,
        c.branch,
        request({
          type: 'store_document_save',
          id: staff.id,
          expected_revision: 1,
          document_type: 'writeoff',
          date_at: `${d}T23:59`,
          store_id: KITCHEN,
          store_to_id: null,
          counteragent: '',
          account: 'staff_meal',
          comment: '',
          lines: [
            { item_id: I.salt, amount: '1', sum_minor: null, actual_amount: null, direction: null },
          ],
          post: true,
        }),
      ),
      refused('INVALID_REQUEST', 'AUTO_DOCUMENT'),
    );
    const head = (
      await c.cloud.pool.query(
        `SELECT to_char(date_at AT TIME ZONE 'Asia/Almaty','YYYY-MM-DD"T"HH24:MI:SS') at,created_by,source_day::text
         FROM bo_store_documents WHERE id=$1`,
        [staff.id],
      )
    ).rows[0];
    assert.deepEqual(head, { at: `${d}T23:59:59`, created_by: null, source_day: d });

    // Again: nothing changed. A late staff meal: only its write-off is replaced.
    const again = await post(d);
    assert.deepEqual(
      again.documents.map((x) => [x.id, x.revision, x.action]),
      first.documents.map((x) => [x.id, 1, 'unchanged']),
    );
    await posSale(c, release, {
      at: at(d, '21:00'),
      number: 6,
      lines: [['burger', 1]],
      revenue: 'staff_meal',
    });
    const late = await post(d);
    assert.deepEqual(
      late.documents.map((x) => [x.id, x.revision, x.action]),
      first.documents.map((x) =>
        x.id === staff.id ? [x.id, 2, 'updated'] : [x.id, 1, 'unchanged'],
      ),
    );
    assert.deepEqual(await lines(staff.id), sum([BURGER, 2]));

    // «Кухня» to the bar: every kitchen document leaves; the sauce (a modifier without its own
    // place) follows the burger it was sold with.
    await save(manager.token, [{ place_id: PLACE_KITCHEN, store_id: BAR }]);
    const moved = await post(d);
    assert.deepEqual(shape(moved.documents), [
      [KITCHEN, 'sales', '', '1', 2, 'deleted'],
      [KITCHEN, 'writeoff', 'staff_meal', '1', 3, 'deleted'],
      [KITCHEN, 'writeoff', 'dish_removal', '2', 2, 'deleted'],
      [BAR, 'sales', '', '2', 2, 'updated'],
      [BAR, 'writeoff', 'staff_meal', '4', 1, 'created'],
      [BAR, 'writeoff', 'marketing', '3', 1, 'unchanged'],
      [BAR, 'writeoff', 'dish_removal', '5', 1, 'created'],
    ]);
    assert.deepEqual(await lines(barAct.id), sum([BURGER, 2], [SAUCE, 2], [GLOVO, 1]));
    // Back to the main store: the deleted documents come back with their numbers.
    await save(manager.token, [{ place_id: PLACE_KITCHEN, store_id: null }]);
    const back = await post(d);
    assert.deepEqual(shape(back.documents), [
      [KITCHEN, 'sales', '', '1', 3, 'updated'],
      [KITCHEN, 'writeoff', 'staff_meal', '1', 4, 'updated'],
      [KITCHEN, 'writeoff', 'dish_removal', '2', 3, 'updated'],
      [BAR, 'sales', '', '2', 3, 'updated'],
      [BAR, 'writeoff', 'staff_meal', '4', 2, 'deleted'],
      [BAR, 'writeoff', 'marketing', '3', 1, 'unchanged'],
      [BAR, 'writeoff', 'dish_removal', '5', 2, 'deleted'],
    ]);

    // The bar store deleted: its dishes leave the main store, the dish is reported.
    await c.cloud.pool.query('UPDATE bo_stores SET deleted=true WHERE branch_id=$1 AND id=$2', [
      c.branch,
      BAR,
    ]);
    const gone = await post(d);
    assert.deepEqual(gone.item_warnings, [
      { code: 'STORE_RULE_DELETED', item_id: I.glovo, name: 'Д Синтетический бургер' },
    ]);
    assert.deepEqual(await lines(kitchenAct.id), sum([BURGER, 2], [SAUCE, 2], [GLOVO, 1]));
    assert.deepEqual(
      shape(gone.documents).filter(([store]) => store === BAR),
      [
        [BAR, 'sales', '', '2', 4, 'deleted'],
        [BAR, 'writeoff', 'staff_meal', '4', 2, 'unchanged'],
        [BAR, 'writeoff', 'marketing', '3', 2, 'deleted'],
        [BAR, 'writeoff', 'dish_removal', '5', 2, 'unchanged'],
      ],
    );
    assert.ok(
      gone.documents.some(
        (x) => x.store_id === KITCHEN && x.account === 'marketing' && x.action === 'created',
      ),
    );
    // A deleted store cannot be named by a rule.
    await assert.rejects(
      save(manager.token, [{ place_id: PLACE_BAR, store_id: BAR }]),
      refused('INVALID_REQUEST', 'STORE_UNKNOWN'),
    );
  }));

test('without 091: no rules, everything into the act of the main store; then deploy-091', async () => {
  const before = mkdtempSync(join(tmpdir(), 'pickchick-090-'));
  try {
    for (const f of readdirSync(MIGRATIONS))
      if (/^\d{3}_[a-z0-9_]+\.sql$/.test(f) && f < MIGRATION_091)
        copyFileSync(MIGRATIONS + f, join(before, f));
    await withSyncDatabases(
      async (c) => {
        const { manager, release } = await load(c, { bar: false });
        const bo = new Backoffice(c.cloud.pool, true, CALC);
        const read = await bo.read(manager.token, c.branch);
        assert.equal(read.capabilities.store_documents_edit, true);
        assert.equal(read.capabilities.store_place_rules, undefined);
        assert.deepEqual(
          await bo.ops(manager.token, c.branch, 'nomenclature', { store: 'place_rules' }),
          {
            places: [{ id: PLACE_KITCHEN, name: 'Кухня', deleted: false }],
            rules: [],
            default_store_id: KITCHEN,
            ready: false,
          },
        );
        await assert.rejects(
          bo.command(
            manager.token,
            c.branch,
            request({
              type: 'store_place_rules_save',
              rules: [{ place_id: PLACE_KITCHEN, store_id: KITCHEN }],
            }),
          ),
          refused('NOT_READY'),
        );
        const d = day(-1);
        await posSale(c, release, { at: at(d, '12:00'), number: 1, lines: [['burger', 1]] });
        await posSale(c, release, {
          at: at(d, '13:00'),
          number: 2,
          lines: [['burger', 1]],
          revenue: 'staff_meal',
        });
        const post = () =>
          bo.command(manager.token, c.branch, request({ type: 'store_sales_act_post', day: d }));
        const old = await post();
        assert.deepEqual(
          old.documents.map((x) => [x.document_type, x.account, x.revision, x.action]),
          [['sales', '', 1, 'created']],
        );
        const act = (
          await bo.ops(manager.token, c.branch, 'nomenclature', {
            store: 'document',
            id: old.documents[0].id,
          })
        ).document;
        assert.deepEqual(
          Object.fromEntries(act.lines.map((l) => [l.item_id, l.amount])),
          sum([BURGER, 2]),
        );

        // deploy-091 on this database (the ledger of migrate() is the owner's ledger), then the
        // same day again: the staff meal leaves the act for its own write-off.
        const applied = await inTransaction(c, (client) =>
          migrateStoreAutoWriteoffs(client, MIGRATIONS),
        );
        assert.deepEqual(applied, [MIGRATION_091]);
        const after = await post();
        assert.deepEqual(
          after.documents.map((x) => [x.document_type, x.account, x.number, x.revision, x.action]),
          [
            ['sales', '', '1', 2, 'updated'],
            ['writeoff', 'staff_meal', '1', 1, 'created'],
          ],
        );
        // The rules now exist (the main store until the manager names others).
        await applyPlaceRules(c.cloud.pool, c.branch);
        assert.deepEqual(
          (await bo.ops(manager.token, c.branch, 'nomenclature', { store: 'place_rules' })).rules,
          [{ place_id: PLACE_KITCHEN, store_id: KITCHEN }],
        );
        // An auto write-off of another account is still refused by the CHECK of 091.
        await assert.rejects(
          c.cloud.pool.query(`UPDATE bo_store_documents SET account='spoilage' WHERE id=$1`, [
            after.documents[1].id,
          ]),
          /bo_store_documents_auto_source_check/,
        );
      },
      { cloudMigrationDirectory: before },
    );
  } finally {
    rmSync(before, { recursive: true, force: true });
  }
});
