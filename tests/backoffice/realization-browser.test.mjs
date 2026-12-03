// «Акт реализации» (owner 02.12.2026, stage 3 «Склад как в iiko») in the real back office
// (Chromium; realization_ui.py): the tab inside «Номенклатура», the day of sales written off by
// the cards of the linked dishes, the sold positions without a dish, the CSV and the phone width.
// Real API and PostgreSQL behind the operator proxy. Synthetic data only.
// Screenshots: .local/backoffice-realization/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { withCatalog } from './helpers.mjs';
import { CatalogPayloadSchema } from '@pickchick/catalog-admin/contracts';
import { applyIikoExport, prepareIikoExport } from '../../infra/staging/nomenclature-owner.mjs';
import { publishDiscountCatalog as publish } from '../../packages/backoffice-core/tests/discounts-fixture.mjs';
import { cloudOrder } from '../../packages/backoffice-core/tests/consumption-fixture.mjs';
import {
  I,
  syntheticIikoExport,
} from '../../packages/backoffice-core/tests/nomenclature-fixture.mjs';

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
/** The burger in the hall and on Glovo with a paid sauce; the cola has no dish in the nomenclature. */
const catalog = (burgerPrice) =>
  CatalogPayloadSchema.parse({
    schema_version: 1,
    currency: 'KZT',
    content_source: 'operator',
    content_reviewed: true,
    categories: [{ id: 'main', name: text('Синтетика') }],
    products: [
      product('burger', 'Синтетический бургер', burgerPrice, {
        channel_prices_minor: { glovo: '300000' },
        modifier_groups: [
          {
            id: 'sauce',
            title: text('Соус'),
            min: 0,
            max: 1,
            options: [
              {
                id: 'sauce',
                label: text('Синтетический соус'),
                price_delta_minor: '20000',
                default_quantity: 0,
                max_quantity: 1,
                available: true,
                linked_product_id: null,
              },
            ],
          },
        ],
      }),
      product('cola', 'Синтетическая кола', '50000'),
    ],
    estimated_minutes: { min: 5, max: 10 },
    upsell_product_ids: [],
  });

async function transaction(ctx, run) {
  const client = await ctx.cloud.pool.connect();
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
async function load(ctx) {
  const input = syntheticIikoExport();
  await transaction(ctx, (client) =>
    applyIikoExport(client, ctx.org, prepareIikoExport(input), {
      sha256: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    }),
  );
  await publish(ctx, 1, catalog('250000'));
  for (const [key, channel, item] of [
    ['burger', 'hall', I.burger],
    ['burger', 'glovo', I.glovo],
    ['burger:sauce:sauce', 'hall', I.sauce],
  ])
    await ctx.cloud.pool.query(
      `INSERT INTO bo_menu_dish_links(branch_id,organization_id,catalog_key,channel,item_id,source)
       VALUES($1,$2,$3,$4,$5,'import')`,
      [ctx.branch, ctx.org, key, channel, item],
    );
  // 01.12 in the app: two burgers with the sauce and a cola that has no dish.
  await cloudOrder(ctx, {
    at: '2026-12-01T13:00:00+05:00',
    state: null,
    lines: [
      ['burger', 2, [['sauce', 'sauce']]],
      ['cola', 1],
    ],
  });
}
async function browser(ctx, file, output) {
  return await new Promise((resolve, reject) => {
    const child = spawn(
      process.env.BACKOFFICE_TEST_PYTHON ?? 'python3',
      [fileURLToPath(new URL('realization_ui.py', import.meta.url)), file],
      { stdio: ['ignore', 'pipe', 'inherit'], detached: process.platform !== 'win32' },
    );
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      process.stdout.write(chunk);
    });
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, 300000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (signal) reject(new Error(`Realization browser terminated by ${signal}`));
      else resolve({ code, out, output });
    });
  });
}

test('«Акт реализации»: the day written off by the cards at 1440 and 390 px', () =>
  withCatalog(
    async (ctx) => {
      await load(ctx);
      const output = new URL('../../.local/backoffice-realization/', import.meta.url);
      await mkdir(output, { recursive: true, mode: 0o700 });
      const temp = await mkdtemp(fileURLToPath(new URL('run-', output))),
        file = temp + '/fixture.json';
      try {
        await writeFile(
          file,
          JSON.stringify({
            url: ctx.url + '/backoffice/',
            branch: ctx.branch,
            manager: ctx.manager,
            output: fileURLToPath(output),
            downloads: temp,
          }),
          { mode: 0o600 },
        );
        const run = await browser(ctx, file, output);
        assert.equal(run.code, 0, 'realization must pass');
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
      // Read only: no stock document was written.
      const docs = await ctx.cloud.pool.query(
        'SELECT count(*)::int n FROM bo_stock_documents WHERE branch_id=$1',
        [ctx.branch],
      );
      assert.equal(docs.rows[0].n, 0);
    },
    { staticPrefix: '/backoffice', roles: true, stockV2: true, calculator: true },
  ));
