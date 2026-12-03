/**
 * «Единое меню» (owner 02.12.2026: the menu as in iiko; docs/operations/backoffice-menu-dishes.md):
 * the guarded owner steps of cloud 086.
 *
 *   node infra/staging/menu-dishes-owner.mjs inspect-086
 *   node infra/staging/menu-dishes-owner.mjs deploy-086
 *   node infra/staging/menu-dishes-owner.mjs import <sheets dir> --branch <uuid>
 *   node infra/staging/menu-dishes-owner.mjs import <sheets dir> --branch <uuid> --apply --expect <plan sha256>
 *
 * Run inside the candidate API image as the cloud owner (CLOUD_DATABASE_URL of pickchick_owner on
 * pickchick_cloud), in ONE transaction each.
 * - deploy-086: every applied migration must match its file byte for byte, 084 must be applied and
 *   nothing but 086 and the tolerated 078 may be pending; then 086 with its ledger row. The grants
 *   are not touched (086 rides `nomenclature-owner.mjs grants on|write|off`, run it after).
 *   inspect-086 does the same and rolls back.
 * - import: the hall links of the menu sheets the catalog was published from
 *   (packages/catalog-admin/fixtures/manager-menu-*: positions.tsv and groups.tsv carry the iiko
 *   артикул of every product and option). Every product and option of the head publication of
 *   the branch whose sheet row has an артикул is linked in the hall channel to the live item of the
 *   organization with that артикул (a dish for a product; a modifier, dish or goods for an
 *   option), as source `import`: the back office shows it as «проверьте» until the manager
 *   confirms it. A cell that already has a link is never changed. Without --apply it prints the
 *   plan (links, what was not found) and its SHA-256; with --apply and the same SHA-256 it
 *   writes it.
 * Output is names, counts and hashes, never the connection string.
 */
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TOLERATED_PENDING, digest } from './nomenclature-owner.mjs';

export const MIGRATION_086 = '086_cloud_backoffice_menu_dishes.sql';
const NOMENCLATURE_084 = '084_cloud_backoffice_nomenclature.sql';
export class MenuDishesGuardError extends Error {}
const guard = (value, message) => {
  if (!value) throw new MenuDishesGuardError(message);
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SKU = /^\d{5}$/;

/** Rows of a tab-separated sheet with a header line; empty lines are skipped. */
export function sheetRows(text) {
  const lines = text
    .replace(/\r/g, '')
    .split('\n')
    .filter((l) => l.trim() !== '');
  guard(lines.length > 0, 'Empty sheet');
  const head = lines[0].split('\t');
  return lines.slice(1).map((l) => {
    const cells = l.split('\t');
    return Object.fromEntries(head.map((h, i) => [h, (cells[i] ?? '').trim()]));
  });
}

/** An iiko modifier scheme may hold goods too (the owner's ketchup and BBQ dips are goods). */
const OPTION_TYPES = ['MODIFIER', 'DISH', 'GOODS'];

/**
 * The plan of the import (pure): `catalog` = the head publication payload, `items` = the live
 * DISH, MODIFIER and GOODS items {id,num,type}, `existing` = the catalog_key|channel cells that
 * have a link. Returns the links to write, what is not found and the plan SHA-256.
 */
export function planSheetLinks({ positions, groups, catalog, items, existing }) {
  const product = new Map();
  for (const r of positions) {
    guard(SLUG.test(r.slug ?? ''), 'Invalid positions.tsv slug');
    if (r.iiko_sku) {
      guard(SKU.test(r.iiko_sku), `Invalid артикул: ${r.slug}`);
      product.set(r.slug, r.iiko_sku);
    }
  }
  const option = new Map();
  for (const r of groups) {
    guard(SLUG.test(r.group_id ?? '') && SLUG.test(r.option_id ?? ''), 'Invalid groups.tsv id');
    if (r.iiko_sku) {
      guard(SKU.test(r.iiko_sku), `Invalid артикул: ${r.group_id}:${r.option_id}`);
      option.set(`${r.group_id}:${r.option_id}`, r.iiko_sku);
    }
  }
  const byNum = new Map();
  for (const i of items) byNum.set(i.num, [...(byNum.get(i.num) ?? []), i]);
  const links = [],
    missing = [],
    kept = [];
  const add = (key, sku, types) => {
    if (!sku) return;
    if (existing.has(`${key}|hall`)) return kept.push(key);
    const found = (byNum.get(sku) ?? []).filter((i) => types.includes(i.type));
    if (found.length !== 1) return missing.push({ catalog_key: key, num: sku });
    links.push({ catalog_key: key, channel: 'hall', item_id: found[0].id, num: sku });
  };
  for (const p of catalog?.products ?? []) {
    add(p.id, product.get(p.id), ['DISH']);
    for (const g of p.modifier_groups ?? [])
      for (const o of g.options ?? [])
        add(`${p.id}:${g.id}:${o.id}`, option.get(`${g.id}:${o.id}`), OPTION_TYPES);
  }
  links.sort((a, b) => a.catalog_key.localeCompare(b.catalog_key));
  return { links, missing, kept, plan: digest(links) };
}

async function readPlanInput(client, branch) {
  const org = (await client.query('SELECT organization_id FROM branches WHERE id=$1', [branch]))
    .rows[0]?.organization_id;
  guard(org, 'Unknown branch');
  const head = (
    await client.query(
      `SELECT p.version,p.payload FROM catalog_branch_heads h
       JOIN catalog_publications p ON p.branch_id=h.branch_id AND p.version=h.published_version
       WHERE h.branch_id=$1`,
      [branch],
    )
  ).rows[0];
  guard(head, 'The branch has no published catalog');
  const items = (
    await client.query(
      `SELECT id,num,type FROM bo_nomenclature_items
       WHERE organization_id=$1 AND NOT deleted AND type IN ('DISH','MODIFIER','GOODS')`,
      [org],
    )
  ).rows;
  const existing = new Set(
    (
      await client.query(
        "SELECT catalog_key||'|'||channel cell FROM bo_menu_dish_links WHERE branch_id=$1",
        [branch],
      )
    ).rows.map((r) => r.cell),
  );
  return { org, version: head.version, catalog: head.payload, items, existing };
}

/** Write the planned links (the caller's transaction); the plan must still be the same. */
export async function applySheetLinks(client, branch, sheets, expect) {
  const input = await readPlanInput(client, branch);
  const planned = planSheetLinks({ ...sheets, ...input });
  guard(planned.plan === expect, 'Plan changed; inspect the preview again');
  for (const l of planned.links)
    await client.query(
      `INSERT INTO bo_menu_dish_links(branch_id,organization_id,catalog_key,channel,item_id,source)
       VALUES($1,$2,$3,$4,$5,'import')`,
      [branch, input.org, l.catalog_key, l.channel, l.item_id],
    );
  return { catalog_version: input.version, written: planned.links.length, ...summary(planned) };
}
const summary = (p) => ({ missing: p.missing, kept: p.kept.length, plan: p.plan });

/**
 * Ledger-exact migrate() for 086 on the owner's open transaction: every applied file byte for
 * byte, 084 applied, pending only 086 and the tolerated 078.
 */
export async function migrateMenuDishes(client, directory) {
  const { readdir } = await import('node:fs/promises');
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(
    rows.some((r) => r.version === NOMENCLATURE_084),
    '084 is not applied',
  );
  guard(!rows.some((r) => r.version === MIGRATION_086), 'Already deployed');
  // Later migrations (087 point install, 02.12) are their own tools' business, not 086's.
  const pending = files.filter((f) => f <= MIGRATION_086 && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === MIGRATION_086 &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const sql = await source(MIGRATION_086);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION_086,
    sha(sql),
    'cloud',
  ]);
  return [MIGRATION_086];
}

function parseArguments(argv) {
  const [command, ...rest] = argv;
  const flag = (name) => {
    const at = rest.indexOf(name);
    return at >= 0 ? rest[at + 1] : undefined;
  };
  if (command === 'inspect-086' || command === 'deploy-086') {
    guard(rest.length === 0, `${command} takes no arguments`);
    return { command };
  }
  if (command === 'import') {
    guard(typeof rest[0] === 'string' && !rest[0].startsWith('--'), 'import takes the sheets dir');
    const branch = flag('--branch');
    guard(UUID.test(branch ?? ''), 'import takes --branch <uuid>');
    const apply = rest.includes('--apply');
    const expect = flag('--expect');
    guard(!apply || /^[0-9a-f]{64}$/.test(expect ?? ''), '--apply takes --expect <plan sha256>');
    return { command, dir: rest[0], branch, apply, expect };
  }
  throw new MenuDishesGuardError('Unknown command');
}

async function main(argv) {
  const args = parseArguments(argv);
  let url;
  try {
    url = new URL(process.env.CLOUD_DATABASE_URL ?? '');
  } catch {
    url = null;
  }
  guard(
    url?.username === 'pickchick_owner' && url.pathname === '/pickchick_cloud',
    'Owner database required',
  );
  let sheets = null;
  if (args.command === 'import') {
    const dir = args.dir.endsWith('/') ? args.dir : `${args.dir}/`;
    sheets = {
      positions: sheetRows(await readFile(`${dir}positions.tsv`, 'utf8')),
      groups: sheetRows(await readFile(`${dir}groups.tsv`, 'utf8')),
    };
  }
  const { createPool } = await import('@pickchick/database');
  const pool = createPool(url.href),
    c = await pool.connect();
  try {
    if (args.command === 'import' && !args.apply) {
      await c.query('BEGIN READ ONLY');
      const input = await readPlanInput(c, args.branch);
      await c.query('ROLLBACK');
      const planned = planSheetLinks({ ...sheets, ...input });
      console.log(
        JSON.stringify({
          catalog_version: input.version,
          links: planned.links.length,
          ...summary(planned),
        }),
      );
      return;
    }
    await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    let result;
    if (args.command === 'import')
      result = await applySheetLinks(c, args.branch, sheets, args.expect);
    else {
      const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
      result = {
        inspect: args.command === 'inspect-086',
        applied: await migrateMenuDishes(c, directory),
      };
    }
    await c.query(args.command === 'inspect-086' ? 'ROLLBACK' : 'COMMIT');
    console.log(JSON.stringify(result));
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
    await pool.end();
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main(process.argv.slice(2)).catch((e) => {
    console.error(
      e instanceof MenuDishesGuardError
        ? `Menu dishes owner guard: ${e.message}`
        : 'Menu dishes owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
