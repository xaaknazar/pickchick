// «Единое меню» (owner 02.12.2026, cloud 086): the menu linked to the dishes of the nomenclature
// as in iiko, per channel. On PostgreSQL with the synthetic iiko export and a synthetic catalog.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { withSyncDatabases } from '../../../tests/helpers/sync.mjs';
import { CatalogAdmin, provisionCatalogManager } from '../../catalog-admin/dist/index.js';
import { CatalogPayloadSchema } from '@pickchick/catalog-admin/contracts';
import {
  Backoffice,
  BackofficeError,
  designateBackoffice,
  dishName,
  grantBackoffice,
  menuRows,
  suggestLinks,
} from '../dist/index.js';
import { applyIikoExport, prepareIikoExport } from '../../../infra/staging/nomenclature-owner.mjs';
import {
  MIGRATION_086,
  applySheetLinks,
  migrateMenuDishes,
  planSheetLinks,
  sheetRows,
} from '../../../infra/staging/menu-dishes-owner.mjs';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { backofficeNomenclatureGrants } from '../../../infra/staging/backoffice-nomenclature-grants.mjs';
import { publishDiscountCatalog as publish } from './discounts-fixture.mjs';
import { I, syntheticIikoExport } from './nomenclature-fixture.mjs';

const CALC = { stockV2Enabled: true, rolesEnabled: true, calculatorEnabled: true };
const text = (ru) => ({ ru, kk: '' });
const product = (id, name, price, extra = {}) => ({
  id,
  sku: id.toUpperCase(),
  name: text(name),
  description: text('Синтетическое описание'),
  category_id: 'main',
  price_minor: price,
  image_asset_key: 'i0.jpg',
  available: true,
  prep_required: true,
  prep_minutes: 5,
  serving_label: text('1 шт'),
  weight_g: 100,
  volume_ml: null,
  ingredients: text('Синтетический состав'),
  allergens: [],
  allergens_status: 'declared',
  nutrition: { basis: 'per_serving', energy_kcal: 100, protein_g: 10, fat_g: 4, carbs_g: 6 },
  nutrition_status: 'operator_entered',
  kind: 'item',
  combo_components: [],
  modifier_groups: [],
  ...extra,
});
const sauceGroup = (delta) => ({
  id: 'sauce',
  title: text('Соус'),
  min: 0,
  max: 1,
  options: [
    {
      id: 'sauce',
      label: text('Синтетический соус'),
      price_delta_minor: delta,
      default_quantity: 0,
      max_quantity: 1,
      available: true,
      linked_product_id: null,
    },
  ],
});
/** Burger sold in the hall at the dish price and on Glovo 100 ₸ above its wrapper; cola has no dish. */
const catalog = (burgerPrice = '250000') =>
  CatalogPayloadSchema.parse({
    schema_version: 1,
    currency: 'KZT',
    content_source: 'operator',
    content_reviewed: true,
    categories: [{ id: 'main', name: text('Синтетика') }],
    products: [
      product('burger', 'Синтетический бургер', burgerPrice, {
        channel_prices_minor: { glovo: '300000' },
        modifier_groups: [sauceGroup('20000')],
      }),
      product('cola', 'Синтетическая кола', '50000'),
    ],
    estimated_minutes: { min: 5, max: 10 },
    upsell_product_ids: [],
  });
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
const load = (c, input = syntheticIikoExport()) =>
  inTransaction(c, (client) =>
    applyIikoExport(client, c.org, prepareIikoExport(input), {
      sha256: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    }),
  );
const request = (command, reason = 'Синтетическая привязка меню') => ({
  request_id: randomUUID(),
  reason,
  command,
});
const refused = (code, reason) => (e) =>
  e instanceof BackofficeError && e.code === code && (reason === undefined || e.reason === reason);

test('names compare without case, brackets, surcharges and units', () => {
  assert.equal(dishName('Картофельные дольки (1порц)'), 'картофельные дольки');
  assert.equal(dishName('-кола жб +100 т'), dishName('-кола ж/б +150 т'));
  assert.equal(dishName('Острый соус 60 г'), dishName('Острый соус 60 мл'));
  assert.equal(dishName('Фьюс персик 0,5'), 'фьюс персик 0.5');
  assert.notEqual(dishName('Фирменный соус 300 мл'), dishName('Фирменный соус 500 мл'));
});

test('suggestions: one candidate only; wrappers by their card, options by the wrapper scheme', () => {
  const rows = menuRows(catalog());
  assert.deepEqual(
    rows.map((r) => [r.catalog_key, r.prices.hall, r.prices.glovo, r.prices.wolt]),
    [
      ['burger', 250000, 300000, null],
      ['burger:sauce:sauce', 20000, 20000, null],
      ['cola', 50000, null, null],
    ],
  );
  const dish = (id, type, name, card = [], scheme = []) => [
    id,
    { id, type, name, num: '', sale_price_minor: '0', card, scheme },
  ];
  const dishes = new Map([
    dish('h', 'DISH', 'Синтетический бургер'),
    dish('g', 'DISH', 'Д Бургер в пакете', ['h', 'box'], ['dm', 'dk']),
    dish('y', 'DISH', 'Я Синтетический бургер'),
    dish('w1', 'DISH', 'В Синтетический бургер'),
    dish('w2', 'DISH', 'В Синтетический бургер (1порц)'),
    dish('m', 'MODIFIER', '-синтетический соус'),
    dish('dm', 'MODIFIER', '--синтетический соус +50 т'),
    // Goods in a modifier scheme (iiko allows it: the owner's dips are goods).
    dish('k', 'GOODS', 'С* Синтетический дип'),
    dish('dk', 'GOODS', 'С* Синтетический дип'),
  ]);
  // The hall option link comes from the sheets (no name match for a modifier is guessed).
  const links = new Map([
    [
      'burger:sauce:sauce|hall',
      { catalog_key: 'burger:sauce:sauce', channel: 'hall', item_id: 'm', source: 'import' },
    ],
  ]);
  const s = suggestLinks(rows, dishes, links);
  assert.equal(s.get('burger|hall'), 'h');
  assert.equal(s.get('burger|glovo'), 'g'); // its card holds the hall dish
  assert.equal(s.get('burger|yandex_eda'), 'y'); // its name without «Я»
  assert.equal(s.has('burger|wolt'), false); // two candidates: no guess
  assert.equal(s.get('burger:sauce:sauce|glovo'), 'dm'); // the wrapper's scheme
  assert.equal(s.has('burger:sauce:sauce|hall'), false); // linked already
  assert.equal(s.has('cola|hall'), false);
  // A sauce that is goods in the hall finds the goods of the wrapper's scheme.
  const goods = suggestLinks(
    rows,
    dishes,
    new Map([
      [
        'burger:sauce:sauce|hall',
        { catalog_key: 'burger:sauce:sauce', channel: 'hall', item_id: 'k', source: 'import' },
      ],
    ]),
  );
  assert.equal(goods.get('burger:sauce:sauce|glovo'), 'dk');
});

test('sheet import: an option takes a modifier, a dish or goods by артикул; a product a dish', () => {
  const sheets = {
    positions: sheetRows('slug\tiiko_sku\nburger\t00004\ncola\t00021\n'),
    groups: sheetRows('group_id\toption_id\tiiko_sku\nsauce\tsauce\t00004\n'),
  };
  const items = [
    { id: 'box', num: '00004', type: 'GOODS' },
    { id: 'burger', num: '00021', type: 'DISH' },
  ];
  const plan = planSheetLinks({ ...sheets, catalog: catalog(), items, existing: new Set() });
  assert.deepEqual(
    plan.links.map((l) => [l.catalog_key, l.item_id]),
    [
      ['burger:sauce:sauce', 'box'],
      ['cola', 'burger'],
    ],
  );
  assert.deepEqual(plan.missing, [{ catalog_key: 'burger', num: '00004' }]);
});

// The cloud ledger once 084 (and 085 of the POS pairing) went in: 078 still pending by design.
const MIGRATIONS = fileURLToPath(new URL('../../../db/cloud/migrations/', import.meta.url));
function ledger(missing) {
  const rows = readdirSync(MIGRATIONS)
    .filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n) && n < '086' && !missing.includes(n))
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
test('deploy-086: after 084, only 078 may stay pending; applies 086 with its ledger row', async () => {
  const ok = ledger(['078_cloud_app_splash.sql']);
  assert.deepEqual(await migrateMenuDishes(ok, MIGRATIONS), [MIGRATION_086]);
  assert.deepEqual(
    ok.queries.filter((q) => /^\d{3}_/.test(q)),
    [MIGRATION_086],
  );
  for (const [missing, error] of [
    [['084_cloud_backoffice_nomenclature.sql'], /084 is not applied/],
    [['081_cloud_kiosk_branch_settings.sql'], /Unexpected pending migrations/],
  ]) {
    const client = ledger(missing);
    await assert.rejects(migrateMenuDishes(client, MIGRATIONS), error);
    assert.deepEqual(client.queries, []);
  }
});

test('grants: write covers the menu links', () => {
  const on = backofficeNomenclatureGrants('pickchick_app', { enabled: true });
  const write = backofficeNomenclatureGrants('pickchick_app', { enabled: true, write: true });
  assert.match(on, /GRANT SELECT ON "public"."bo_menu_dish_links"/);
  assert.match(write, /GRANT SELECT, INSERT, UPDATE, DELETE ON "public"."bo_menu_dish_links"/);
  assert.match(on, /to_regclass\('public.bo_menu_dish_links'\)/);
});

test('menu dishes: sheet import, suggestions, prices, confirm, edit and rights', () =>
  withSyncDatabases(async (c) => {
    await load(c);
    const manager = await person(c, 'Синтетический управляющий', 'manager');
    const shift = await person(c, 'Синтетический начальник смены', 'analyst', 'shift_manager');
    await publish(c, 1, catalog());
    const bo = new Backoffice(c.cloud.pool, true, CALC);
    const off = new Backoffice(c.cloud.pool, true, { stockV2Enabled: true, rolesEnabled: true });
    const view = () => bo.ops(manager.token, c.branch, 'nomenclature', { menu: 'dishes' });
    const cell = (v, key, ch) => v.rows.find((r) => r.catalog_key === key).cells[ch];

    const caps = (await bo.read(manager.token, c.branch)).capabilities;
    assert.equal(caps.menu_dishes, true);
    assert.equal(caps.menu_dishes_edit, true);
    assert.equal('menu_dishes' in (await off.read(manager.token, c.branch)).capabilities, false);
    await assert.rejects(
      off.ops(manager.token, c.branch, 'nomenclature', { menu: 'dishes' }),
      refused('NOT_FOUND'),
    );
    await assert.rejects(
      bo.ops(manager.token, c.branch, 'nomenclature', { menu: 'x' }),
      refused('INVALID_REQUEST'),
    );
    await assert.rejects(
      bo.ops(shift.token, c.branch, 'nomenclature', { menu: 'dishes' }),
      refused('FORBIDDEN'),
    );

    // The owner tool: the hall links of the sheets by артикул; the cola has none.
    const sheets = {
      positions: sheetRows(
        'slug\tiiko_sku\tiiko_name\nburger\t00021\tСинтетический бургер\ncola\t\t\n',
      ),
      groups: sheetRows('group_id\toption_id\tiiko_sku\nsauce\tsauce\t00031\n'),
    };
    const plan = await inTransaction(c, async (client) => {
      const items = (
        await client.query(
          "SELECT id,num,type FROM bo_nomenclature_items WHERE organization_id=$1 AND NOT deleted AND type IN ('DISH','MODIFIER','GOODS')",
          [c.org],
        )
      ).rows;
      return planSheetLinks({ ...sheets, catalog: catalog(), items, existing: new Set() });
    });
    assert.deepEqual(
      plan.links.map((l) => [l.catalog_key, l.item_id]),
      [
        ['burger', I.burger],
        ['burger:sauce:sauce', I.sauce],
      ],
    );
    await assert.rejects(
      inTransaction(c, (client) => applySheetLinks(client, c.branch, sheets, '0'.repeat(64))),
      /Plan changed/,
    );
    const done = await inTransaction(c, (client) =>
      applySheetLinks(client, c.branch, sheets, plan.plan),
    );
    assert.equal(done.written, 2);

    // The table: imported links to check, the Glovo wrapper suggested by its card.
    let v = await view();
    assert.equal(v.catalog.version, 1);
    const hall = cell(v, 'burger', 'hall');
    assert.equal(hall.link.item_id, I.burger);
    assert.equal(hall.link.source, 'import');
    assert.equal(hall.link.price_same, true); // 2 500 ₸ = 2 500 ₸
    assert.equal(cell(v, 'burger:sauce:sauce', 'hall').link.price_same, true); // 200 ₸
    const glovo = cell(v, 'burger', 'glovo');
    assert.equal(glovo.link, null);
    assert.equal(glovo.suggestion.item_id, I.glovo);
    assert.equal(glovo.menu_price_minor, 300000);
    assert.equal(cell(v, 'burger', 'wolt').sold, false);
    assert.equal(cell(v, 'cola', 'hall').suggestion, null);
    assert.deepEqual(v.coverage.hall, { sold: 3, linked: 2, to_check: 2, suggested: 0 });
    assert.equal(v.coverage.glovo.suggested, 1);
    assert.equal(v.price_differences, 0);
    assert.ok(v.dishes.some((d) => d.item_id === I.sauce && d.type === 'MODIFIER'));
    assert.ok(v.dishes.some((d) => d.item_id === I.box && d.type === 'GOODS'));
    assert.ok(!v.dishes.some((d) => d.item_id === I.marinated)); // a заготовка is never offered

    // Rights: the shift lead has no nomenclature.write.
    const confirm = {
      type: 'menu_dish_links_confirm',
      links: [
        { catalog_key: 'burger', channel: 'hall', item_id: I.burger },
        { catalog_key: 'burger', channel: 'glovo', item_id: I.glovo },
      ],
    };
    await assert.rejects(bo.command(shift.token, c.branch, request(confirm)), refused('FORBIDDEN'));
    // Only what the table showed: another dish for the suggestion is a conflict.
    await assert.rejects(
      bo.command(
        manager.token,
        c.branch,
        request({
          ...confirm,
          links: [{ catalog_key: 'burger', channel: 'glovo', item_id: I.burger }],
        }),
      ),
      refused('CONFLICT'),
    );
    await bo.command(manager.token, c.branch, request(confirm));
    v = await view();
    assert.equal(cell(v, 'burger', 'hall').link.source, 'manager');
    assert.equal(cell(v, 'burger', 'glovo').link.item_id, I.glovo);
    // Glovo: the menu sells at 3 000 ₸, the wrapper dish costs 2 900 ₸.
    assert.equal(cell(v, 'burger', 'glovo').link.price_same, false);
    assert.equal(v.price_differences, 1);
    // Confirming the same again is a conflict: nothing to check there any more.
    await assert.rejects(
      bo.command(manager.token, c.branch, request(confirm)),
      refused('CONFLICT'),
    );

    // One cell: a product takes a dish only; expected = what the table showed.
    const save = (key, ch, item, expected) => ({
      type: 'menu_dish_link_save',
      catalog_key: key,
      channel: ch,
      item_id: item,
      expected_item_id: expected,
    });
    await assert.rejects(
      bo.command(manager.token, c.branch, request(save('cola', 'hall', I.sauce, null))),
      refused('INVALID_REQUEST'),
    );
    await assert.rejects(
      bo.command(manager.token, c.branch, request(save('cola', 'hall', I.burger, I.glovo))),
      refused('CONFLICT'),
    );
    await assert.rejects(
      bo.command(manager.token, c.branch, request(save('nope', 'hall', I.burger, null))),
      refused('NOT_FOUND', 'CATALOG_ITEM_NOT_FOUND'),
    );
    await bo.command(manager.token, c.branch, request(save('cola', 'wolt', I.burger, null)));
    assert.equal(cell(await view(), 'cola', 'wolt').link.item_id, I.burger);
    await bo.command(manager.token, c.branch, request(save('cola', 'wolt', null, I.burger)));
    assert.equal(cell(await view(), 'cola', 'wolt').link, null);
    // An option may take goods (an iiko modifier scheme holds goods); a product never does.
    await assert.rejects(
      bo.command(manager.token, c.branch, request(save('cola', 'hall', I.box, null))),
      refused('INVALID_REQUEST'),
    );
    await assert.rejects(
      bo.command(
        manager.token,
        c.branch,
        request(save('burger:sauce:sauce', 'glovo', I.fried, null)),
      ),
      refused('INVALID_REQUEST'),
    );
    const sauceGlovo = 'burger:sauce:sauce';
    await bo.command(manager.token, c.branch, request(save(sauceGlovo, 'glovo', I.box, null)));
    assert.equal(cell(await view(), sauceGlovo, 'glovo').link.type, 'GOODS');
    await bo.command(manager.token, c.branch, request(save(sauceGlovo, 'glovo', null, I.box)));
    const audit = await c.cloud.pool.query(
      "SELECT count(*)::int n FROM bo_audit WHERE branch_id=$1 AND action LIKE 'menu_dish%'",
      [c.branch],
    );
    assert.equal(audit.rows[0].n, 5);

    // A new publication with another hall price: the difference shows; the import keeps links.
    await publish(c, 2, catalog('260000'));
    v = await view();
    assert.equal(cell(v, 'burger', 'hall').link.price_same, false);
    assert.equal(v.price_differences, 2);
    const again = await inTransaction(c, async (client) => {
      const items = (
        await client.query(
          "SELECT id,num,type FROM bo_nomenclature_items WHERE organization_id=$1 AND NOT deleted AND type IN ('DISH','MODIFIER')",
          [c.org],
        )
      ).rows;
      const existing = new Set(
        (
          await client.query(
            "SELECT catalog_key||'|'||channel cell FROM bo_menu_dish_links WHERE branch_id=$1",
            [c.branch],
          )
        ).rows.map((r) => r.cell),
      );
      return planSheetLinks({ ...sheets, catalog: catalog(), items, existing });
    });
    assert.equal(again.links.length, 0);
    assert.equal(again.kept.length, 2);
  }));

test('«Добавить в меню»: the editor saves the draft, the dish links in the hall, publish', () =>
  withSyncDatabases(async (c) => {
    await load(c);
    const manager = await person(c, 'Синтетический управляющий', 'manager');
    const shift = await person(c, 'Синтетический начальник смены', 'analyst', 'shift_manager');
    await publish(c, 1, catalog());
    const bo = new Backoffice(c.cloud.pool, true, CALC);
    const admin = new CatalogAdmin(c.cloud.pool, { enabled: true });
    const card = async () =>
      (await bo.ops(manager.token, c.branch, 'nomenclature', { id: I.burger })).menu;
    // The burger is not linked yet; a goods card has no menu.
    assert.deepEqual(await card(), { hall: [] });
    assert.equal((await bo.ops(manager.token, c.branch, 'nomenclature', { id: I.box })).menu, null);

    // The cabinet: the blank product with the dish's name and price, saved by the editor's path.
    const state = await admin.read(manager.token, c.branch);
    const added = {
      ...state.draft.payload.products.find((p) => p.id === 'cola'),
      id: 'dish-00021',
      sku: '00021',
      name: text('Синтетический бургер'),
      price_minor: '250000',
    };
    const saved = await admin.save(manager.token, c.branch, {
      request_id: randomUUID(),
      expected_revision: state.draft.revision,
      payload: {
        ...state.draft.payload,
        content_reviewed: true,
        // Aggregator prices publish only to the cashier branch (owner flag), not here.
        products: [
          ...state.draft.payload.products.map((p) => {
            const copy = { ...p };
            delete copy.channel_prices_minor;
            return copy;
          }),
          added,
        ],
      },
    });
    const revision = saved.draft.revision;
    assert.equal(revision, 2);
    const link = (over = {}) => ({
      type: 'menu_dish_draft_link',
      catalog_key: 'dish-00021',
      item_id: I.burger,
      expected_draft_revision: revision,
      ...over,
    });
    await assert.rejects(bo.command(shift.token, c.branch, request(link())), refused('FORBIDDEN'));
    for (const [over, check] of [
      [{ expected_draft_revision: 1 }, refused('CONFLICT')],
      [{ item_id: I.sauce }, refused('INVALID_REQUEST')], // a modifier
      [{ item_id: I.glovo }, refused('INVALID_REQUEST')], // the Glovo wrapper «Д …»
      [{ catalog_key: 'nope' }, refused('NOT_FOUND', 'CATALOG_ITEM_NOT_FOUND')],
      [{ catalog_key: 'cola' }, refused('INVALID_REQUEST')], // published: the table links it
    ])
      await assert.rejects(bo.command(manager.token, c.branch, request(link(over))), check);
    await bo.command(manager.token, c.branch, request(link()));
    assert.deepEqual(await card(), {
      hall: [
        {
          catalog_key: 'dish-00021',
          name_ru: 'Синтетический бургер',
          published: false,
          in_draft: true,
        },
      ],
    });
    // Once is enough: the dish is in the draft of the menu now.
    await assert.rejects(bo.command(manager.token, c.branch, request(link())), refused('CONFLICT'));
    let v = await bo.ops(manager.token, c.branch, 'nomenclature', { menu: 'dishes' });
    assert.deepEqual(
      v.orphans.map((o) => [o.catalog_key, o.channel, o.in_draft]),
      [['dish-00021', 'hall', true]],
    );
    assert.equal(
      (
        await c.cloud.pool.query(
          "SELECT source FROM bo_menu_dish_links WHERE branch_id=$1 AND catalog_key='dish-00021'",
          [c.branch],
        )
      ).rows[0].source,
      'manager',
    );

    // Live only when the manager publishes the menu, as today.
    await admin.publish(manager.token, c.branch, {
      request_id: randomUUID(),
      expected_revision: revision,
      expected_published_version: 1,
      confirmation: 'publish_catalog',
    });
    v = await bo.ops(manager.token, c.branch, 'nomenclature', { menu: 'dishes' });
    assert.deepEqual(v.orphans, []);
    const hall = v.rows.find((r) => r.catalog_key === 'dish-00021').cells.hall;
    assert.equal(hall.link.item_id, I.burger);
    assert.equal(hall.link.price_same, true);
    assert.equal((await card()).hall[0].published, true);
  }));
