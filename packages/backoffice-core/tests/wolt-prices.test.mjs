// «Цены Wolt из iiko» (owner 06.12.2026): the Wolt wrappers «В …» of the iiko nomenclature (084)
// against the draft of the menu, on PostgreSQL with the synthetic iiko export. Read only: the
// prices reach the draft by the catalog editor's own save, never by this view.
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
  grantBackoffice,
} from '../dist/index.js';
import { applyIikoExport, prepareIikoExport } from '../../../infra/staging/nomenclature-owner.mjs';
import { publishDiscountCatalog as publish } from './discounts-fixture.mjs';
import { I, syntheticIikoExport } from './nomenclature-fixture.mjs';

const CALC = { stockV2Enabled: true, rolesEnabled: true, calculatorEnabled: true };
const WOLT = '11111111-1111-4111-8111-000000000023';
const text = (ru) => ({ ru, kk: '' });
const clone = (v) => JSON.parse(JSON.stringify(v));
const product = (id, name, price) => ({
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
});
const catalog = () =>
  CatalogPayloadSchema.parse({
    schema_version: 1,
    currency: 'KZT',
    content_source: 'operator',
    content_reviewed: true,
    categories: [{ id: 'main', name: text('Синтетика') }],
    products: [
      product('burger', 'Синтетический бургер', '250000'),
      product('cola', 'Синтетическая кола', '50000'),
    ],
    estimated_minutes: { min: 5, max: 10 },
    upsell_product_ids: [],
  });
/** The synthetic export with a Wolt wrapper «В …» of the burger: its card holds the hall dish. */
function exportWithWolt() {
  const out = syntheticIikoExport();
  const list = clone(out.products.find((p) => p.id === I.glovo));
  const detail = clone(out.details[I.glovo]);
  const name = {
    currentResourceId: null,
    customValue: 'В Синтетический бургер',
    defaultResourceId: null,
  };
  Object.assign(list, { id: WOLT, num: '00023', name });
  Object.assign(detail, { id: WOLT, num: '00023', code: '23', name, defaultSalePrice: 3100 });
  out.products.push(list);
  out.details[WOLT] = detail;
  const chart = clone(out.charts[I.glovo][0]);
  chart.id = '11111111-1111-4111-8111-000000003099';
  chart.product = WOLT;
  chart.items = chart.items.map((l, n) => ({
    ...l,
    id: `11111111-1111-4111-8111-00000000509${n}`,
  }));
  out.charts[WOLT] = [chart];
  return out;
}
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
async function load(c, input) {
  const client = await c.cloud.pool.connect();
  try {
    await client.query('BEGIN');
    await applyIikoExport(client, c.org, prepareIikoExport(input), {
      sha256: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    });
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
const refused = (code) => (e) => e instanceof BackofficeError && e.code === code;

test('Wolt prices from iiko: the wrapper by its card, rights, the draft saved by the editor', () =>
  withSyncDatabases(async (c) => {
    await load(c, exportWithWolt());
    const manager = await person(c, 'Синтетический управляющий', 'manager');
    const shift = await person(c, 'Синтетический начальник смены', 'analyst', 'shift_manager');
    await publish(c, 1, catalog());
    const bo = new Backoffice(c.cloud.pool, true, CALC);
    const off = new Backoffice(c.cloud.pool, true, { stockV2Enabled: true, rolesEnabled: true });
    const admin = new CatalogAdmin(c.cloud.pool, { enabled: true });
    const view = () => bo.ops(manager.token, c.branch, 'nomenclature', { menu: 'wolt_prices' });

    assert.equal((await bo.read(manager.token, c.branch)).capabilities.menu_wolt_prices, true);
    assert.equal(
      'menu_wolt_prices' in (await off.read(manager.token, c.branch)).capabilities,
      false,
    );
    await assert.rejects(
      off.ops(manager.token, c.branch, 'nomenclature', { menu: 'wolt_prices' }),
      refused('NOT_FOUND'),
    );
    await assert.rejects(
      bo.ops(shift.token, c.branch, 'nomenclature', { menu: 'wolt_prices' }),
      refused('FORBIDDEN'),
    );
    await assert.rejects(
      bo.ops(manager.token, c.branch, 'nomenclature', { menu: 'wolt_prices', date: '2026-12-01' }),
      refused('INVALID_REQUEST'),
    );

    // The burger: hall dish by name, Wolt wrapper by its card, 3 100 ₸; the cola has no dish.
    let v = await view();
    assert.equal(v.schema_version, 1);
    assert.deepEqual(v.draft, { revision: 1 });
    const row = (id) => v.rows.find((r) => r.product_id === id);
    assert.equal(row('burger').status, 'ready');
    assert.equal(row('burger').method, 'chart');
    assert.equal(row('burger').hall.item_id, I.burger);
    assert.equal(row('burger').hall.source, 'name');
    assert.deepEqual(row('burger').wrapper, {
      item_id: WOLT,
      name: 'В Синтетический бургер',
      num: '00023',
      price_minor: 310000,
    });
    assert.equal(row('burger').proposed_minor, 310000);
    assert.equal(row('burger').change, 'new');
    assert.equal(row('cola').status, 'unmatched');
    assert.equal(row('cola').reason, 'NO_HALL_DISH');
    // Only Wolt wrappers, never the Glovo one.
    assert.deepEqual(
      v.wrappers.map((w) => [w.item_id, w.product_ids]),
      [[WOLT, ['burger']]],
    );
    assert.equal(v.summary.to_write, 1);

    // The view writes nothing: the draft and the links stay as they were.
    let state = await admin.read(manager.token, c.branch);
    assert.equal(state.draft.revision, 1);
    assert.equal(
      (await c.cloud.pool.query('SELECT count(*)::int n FROM bo_menu_dish_links')).rows[0].n,
      0,
    );

    // The cabinet saves the Wolt price into the draft by the editor's own save.
    const saved = await admin.save(manager.token, c.branch, {
      request_id: randomUUID(),
      expected_revision: state.draft.revision,
      payload: {
        ...state.draft.payload,
        content_reviewed: false,
        products: state.draft.payload.products.map((p) =>
          p.id === 'burger' ? { ...p, channel_prices_minor: { wolt: '310000' } } : p,
        ),
      },
    });
    assert.equal(saved.draft.revision, 2);
    assert.equal(saved.published.version, 1, 'nothing is published');
    v = await view();
    assert.deepEqual(v.draft, { revision: 2 });
    assert.equal(row('burger').current_minor, 310000);
    assert.equal(row('burger').change, 'same');
    assert.equal(v.summary.to_write, 0);

    // The owner's Wolt link in «Меню и блюда» wins over the card.
    await bo.command(manager.token, c.branch, {
      request_id: randomUUID(),
      reason: 'Синтетическая привязка Wolt',
      command: {
        type: 'menu_dish_link_save',
        catalog_key: 'cola',
        channel: 'wolt',
        item_id: WOLT,
        expected_item_id: null,
      },
    });
    v = await view();
    assert.equal(row('cola').method, 'link');
    // Two products on one wrapper: the owner decides for both.
    assert.equal(row('cola').reason, 'SHARED_WRAPPER');
    assert.equal(row('burger').reason, 'SHARED_WRAPPER');
    assert.equal(v.summary.ambiguous, 2);
  }));
