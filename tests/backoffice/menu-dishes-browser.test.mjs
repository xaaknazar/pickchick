// «Меню и блюда» (owner 02.12.2026: the menu as in iiko, cloud 086) in the real back office
// (Chromium; menu_dishes_ui.py): the menu against the dishes of the nomenclature per channel, the
// links of the menu sheets to check, the Glovo wrapper suggested by its card, the confirmation,
// a link changed by hand, goods offered for an option, a price difference after a new publication,
// «Добавить в меню» from the card of a dish, and the phone width. Real
// API and PostgreSQL behind the operator proxy. Synthetic data only.
// Screenshots: .local/backoffice-menu-dishes/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { withCatalog } from './helpers.mjs';
import { CatalogPayloadSchema } from '@pickchick/catalog-admin/contracts';
import { applyIikoExport, prepareIikoExport } from '../../infra/staging/nomenclature-owner.mjs';
import {
  applySheetLinks,
  planSheetLinks,
  sheetRows,
} from '../../infra/staging/menu-dishes-owner.mjs';
import { publishDiscountCatalog as publish } from '../../packages/backoffice-core/tests/discounts-fixture.mjs';
import {
  I,
  syntheticIikoExport,
} from '../../packages/backoffice-core/tests/nomenclature-fixture.mjs';

/** A hall dish no product of the menu sells yet: «Добавить в меню» turns it into one. */
const WINGS = '11111111-1111-4111-8111-000000000025';
function withWings(input) {
  const list = input.products.find((p) => p.id === I.burger);
  const detail = input.details[I.burger];
  const wings = {
    id: WINGS,
    num: '00025',
    name: { ...list.name, customValue: 'Синтетические крылья' },
  };
  input.products.push({ ...list, ...wings });
  input.details[WINGS] = {
    ...detail,
    ...wings,
    code: '25',
    defaultSalePrice: 1800,
    modifiers: [],
    description: null,
  };
  return input;
}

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
  const input = withWings(syntheticIikoExport());
  await transaction(ctx, (client) =>
    applyIikoExport(client, ctx.org, prepareIikoExport(input), {
      sha256: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    }),
  );
  await publish(ctx, 1, catalog('250000'));
  // The owner tool: the hall links of the menu sheets by артикул, to check in the back office.
  const sheets = {
    positions: sheetRows('slug\tiiko_sku\nburger\t00021\ncola\t\n'),
    groups: sheetRows('group_id\toption_id\tiiko_sku\nsauce\tsauce\t00031\n'),
  };
  await transaction(ctx, async (client) => {
    const items = (
      await client.query(
        "SELECT id,num,type FROM bo_nomenclature_items WHERE organization_id=$1 AND type IN ('DISH','MODIFIER')",
        [ctx.org],
      )
    ).rows;
    const plan = planSheetLinks({
      ...sheets,
      catalog: catalog('250000'),
      items,
      existing: new Set(),
    });
    assert.equal(plan.links.length, 2);
    return applySheetLinks(client, ctx.branch, sheets, plan.plan);
  });
}
async function browser(ctx, file, output) {
  return await new Promise((resolve, reject) => {
    const child = spawn(
      process.env.BACKOFFICE_TEST_PYTHON ?? 'python3',
      [fileURLToPath(new URL('menu_dishes_ui.py', import.meta.url)), file],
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
      if (signal) reject(new Error(`Menu dishes browser terminated by ${signal}`));
      else resolve({ code, out, output });
    });
  });
}

test('«Меню и блюда»: check, accept, confirm, change a link and see a price at 1440 and 390 px', () =>
  withCatalog(
    async (ctx) => {
      await load(ctx);
      const output = new URL('../../.local/backoffice-menu-dishes/', import.meta.url);
      await mkdir(output, { recursive: true, mode: 0o700 });
      const temp = await mkdtemp(fileURLToPath(new URL('run-', output))),
        file = temp + '/fixture.json',
        go = temp + '/republish';
      try {
        await writeFile(
          file,
          JSON.stringify({
            url: ctx.url + '/backoffice/',
            branch: ctx.branch,
            manager: ctx.manager,
            output: fileURLToPath(output),
            republish: go,
          }),
          { mode: 0o600 },
        );
        // The browser waits for a new publication with another hall price of the burger.
        const watcher = (async () => {
          const { access } = await import('node:fs/promises');
          for (let i = 0; i < 600; i++) {
            try {
              await access(go);
              await publish(ctx, 2, catalog('260000'));
              await writeFile(go + '.done', '1');
              return;
            } catch {
              await new Promise((r) => setTimeout(r, 250));
            }
          }
        })();
        const run = await browser(ctx, file, output);
        await watcher;
        assert.equal(run.code, 0, 'menu dishes must pass');
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
      // What the browser did is in the journal and the table.
      const links = (
        await ctx.cloud.pool.query(
          'SELECT catalog_key,channel,source FROM bo_menu_dish_links WHERE branch_id=$1',
          [ctx.branch],
        )
      ).rows
        .map((r) => `${r.catalog_key}|${r.channel}|${r.source}`)
        .sort();
      assert.deepEqual(links, [
        'burger:sauce:sauce|hall|manager',
        'burger|glovo|manager',
        'burger|hall|manager',
        'dish-00025|hall|manager',
      ]);
      // The product is in the draft, saved by the catalog editor's path; not published.
      const head = (
        await ctx.cloud.pool.query(
          `SELECT h.draft_revision,h.published_version,v.payload FROM catalog_branch_heads h
           JOIN catalog_draft_versions v ON v.branch_id=h.branch_id AND v.revision=h.draft_revision
           WHERE h.branch_id=$1`,
          [ctx.branch],
        )
      ).rows[0];
      assert.deepEqual([head.draft_revision, head.published_version], [3, 2]);
      const wings = head.payload.products.find((p) => p.id === 'dish-00025');
      assert.equal(wings.name.ru, 'Синтетические крылья');
      assert.equal(wings.price_minor, '180000');
      assert.equal(head.payload.content_reviewed, false);
    },
    { staticPrefix: '/backoffice', roles: true, stockV2: true, calculator: true },
  ));
