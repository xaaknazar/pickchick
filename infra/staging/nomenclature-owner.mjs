/**
 * «Номенклатура и техкарты» (owner 30.11.2026 and 01.12.2026: accounting exactly as iiko keeps
 * it; docs/operations/backoffice-nomenclature.md): the guarded owner steps of cloud 084.
 *
 *   node infra/staging/nomenclature-owner.mjs inspect-084 [--with-083]
 *   node infra/staging/nomenclature-owner.mjs deploy-084 [--with-083]
 *   node infra/staging/nomenclature-owner.mjs grants <on|write|off>
 *   node infra/staging/nomenclature-owner.mjs import <export.json> --organization <uuid>
 *   node infra/staging/nomenclature-owner.mjs import <export.json> --organization <uuid> --apply --expect <plan sha256>
 *
 * Run inside the candidate API image as the cloud owner (CLOUD_DATABASE_URL of pickchick_owner on
 * pickchick_cloud), in ONE transaction each.
 * - deploy-084: every applied migration must match its file byte for byte, and nothing but 084 and
 *   the tolerated 078/083 (TOLERATED_PENDING) may be pending; then 084 with its ledger row (083
 *   before it with --with-083), then the grants with the flag off.
 *   inspect-084 does the same and rolls back.
 * - grants on|write|off: SELECT of the API role on the 084 relations, `write` also the rights of
 *   the editor of the back office (backoffice-nomenclature-grants.mjs), `off` none.
 * - import: the iiko export (the JSON written by the nomenclature page of iikoWeb, see the doc) is
 *   checked and turned into rows (prepareIikoExport, pure). Without --apply it prints the plan:
 *   counts, issues and the SHA-256 of the rows. With --apply and the same SHA-256 it writes them:
 *   the ids are the iiko ids, a repeat updates the same rows, card versions that are no longer in
 *   the export are removed, every import is a row of bo_nomenclature_imports. Nothing outside the
 *   084 tables changes.
 *   Owner 02.12.2026: the back office is the master of the nomenclature. An item created or
 *   changed in the back office (`source_revision` NULL, nomenclature-edit.ts) is kept as it is,
 *   with every version of its card: the import neither updates nor removes it and lists it
 *   (`kept_local`), in the preview too (read only).
 * Output is names, counts and hashes, never the connection string.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  MIGRATION,
  backofficeNomenclatureGrants,
  BACKOFFICE_NOMENCLATURE_RELATIONS,
} from './backoffice-nomenclature-grants.mjs';

export class NomenclatureGuardError extends Error {}
const guard = (value, message) => {
  if (!value) throw new NomenclatureGuardError(message);
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = (v) => typeof v === 'string' && UUID.test(v);
const TYPES = ['GOODS', 'DISH', 'PREPARED', 'MODIFIER', 'SERVICE'];
const canonical = (v) =>
  Array.isArray(v)
    ? v.map(canonical)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, canonical(v[k])]),
        )
      : v;
export const digest = (v) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(v)))
    .digest('hex');

/** An iiko number (a JSON double) as an exact decimal string with at most `scale` places. */
export function decimal(value, scale = 9) {
  guard(typeof value === 'number' && Number.isFinite(value) && value >= 0, 'Invalid quantity');
  const s = value.toFixed(scale).replace(/\.?0+$/, '');
  return s === '' ? '0' : s;
}
/** Tenge with at most two decimals (an iiko double) as whole tiyn; anything finer is refused. */
export function tiyn(value) {
  guard(typeof value === 'number' && Number.isFinite(value), 'Invalid money');
  const n = Math.round(value * 100);
  guard(
    Math.abs(n - value * 100) < 1e-6 && Math.abs(n) <= 99999999999999,
    'Money finer than a tiyn',
  );
  return String(n);
}
const text = (v, max) => {
  const s = typeof v === 'string' ? v.trim() : '';
  guard(s.length <= max, 'Text exceeds its limit');
  return s;
};
const nameOf = (v) => {
  const s = text(typeof v === 'string' ? v : v?.customValue, 200).replace(/\s+/g, ' ');
  guard(s.length > 0, 'Empty name');
  return s;
};
const day = (v) => {
  guard(typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v), 'Invalid card date');
  return v.slice(0, 10);
};
/** iiko keeps an open card version until 2500-01-01. */
const until = (v) => (v === null || v === undefined || day(v) >= '2500-01-01' ? null : day(v));
const spec = (v) => {
  if (v === null || v === undefined) return null;
  guard(
    typeof v === 'object' &&
      Array.isArray(v.departments) &&
      v.departments.every(uuid) &&
      typeof v.inverse === 'boolean',
    'Invalid store filter',
  );
  return { departments: [...v.departments], inverse: v.inverse };
};
const modifier = (m) => {
  guard(uuid(m?.modifier), 'Invalid modifier');
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    modifier: m.modifier,
    min: n(m.minimumAmount),
    max: n(m.maximumAmount),
    default: n(m.defaultAmount),
    free: n(m.freeOfChargeAmount),
    required: m.required === true,
    splittable: m.splittable === true,
    hide_if_default: m.hideIfDefaultAmount === true,
    children: Array.isArray(m.childModifiers) ? m.childModifiers.map(modifier) : [],
  };
};

/**
 * The iiko export as rows of the 084 tables (pure). Refuses an export it does not understand;
 * what it understands but cannot place is listed in `issues` and left out.
 */
export function prepareIikoExport(input) {
  guard(input && typeof input === 'object', 'Invalid export');
  guard(
    typeof input.exported_at === 'string' && !Number.isNaN(Date.parse(input.exported_at)),
    'Invalid export time',
  );
  guard(/^[a-z0-9.-]+\.iikoweb\.ru$/.test(input.source ?? ''), 'Unknown export source');
  guard(
    Array.isArray(input.products) && input.products.length > 0 && input.products.length <= 20000,
    'Invalid products',
  );
  guard(Array.isArray(input.groups) && input.groups.length <= 5000, 'Invalid groups');
  guard(input.details && typeof input.details === 'object', 'Invalid product details');
  guard(input.charts && typeof input.charts === 'object', 'Invalid cards');
  guard(input.entities && typeof input.entities === 'object', 'Invalid references');
  const issues = [];
  const refs = [];
  const entity = (key, kind) => {
    const list = input.entities[key] ?? [];
    guard(Array.isArray(list), 'Invalid references');
    for (const e of list) {
      guard(uuid(e?.id), 'Invalid reference id');
      refs.push({
        kind,
        id: e.id,
        name: nameOf(e.name),
        full_name: text(e.fullName ?? '', 200),
        code: text(e.code === null || e.code === undefined ? '' : String(e.code), 40),
        parent_id: null,
        deleted: e.isDeleted === true,
      });
    }
  };
  entity('MeasureUnit', 'unit');
  entity('ProductCategory', 'category');
  entity('AccountingCategory', 'accounting_category');
  entity('TaxCategory', 'tax_category');
  entity('CookingPlaceType', 'cooking_place');
  for (const s of input.stores ?? []) {
    const kind = s?.type === 'DEPARTMENT' ? 'department' : s?.type === 'STORAGE' ? 'store' : null;
    if (!kind) continue;
    guard(uuid(s.iikoUuid) && (s.parentId === null || uuid(s.parentId)), 'Invalid store');
    refs.push({
      kind,
      id: s.iikoUuid,
      name: nameOf(s.name),
      full_name: '',
      code: text(s.code === null || s.code === undefined ? '' : String(s.code), 40),
      parent_id: s.parentId,
      deleted: s.deleted === true,
    });
  }
  const has = (kind, id) => refs.some((r) => r.kind === kind && r.id === id);
  const groups = input.groups.map((g) => {
    guard(uuid(g?.id) && (g.parent === null || uuid(g.parent)), 'Invalid group');
    return {
      id: g.id,
      parent_id: g.parent,
      name: nameOf(g.name),
      num: text(g.num ?? '', 40),
      deleted: g.deleted === true,
    };
  });
  const groupIds = new Set(groups.map((g) => g.id));
  for (const g of groups)
    if (g.parent_id && !groupIds.has(g.parent_id)) {
      issues.push({ reason: 'unknown_parent_group', group: g.id });
      g.parent_id = null;
    }
  const items = [];
  const seen = new Set();
  for (const p of input.products) {
    guard(uuid(p?.id) && !seen.has(p.id), 'Invalid or repeated product id');
    seen.add(p.id);
    const d = input.details[p.id];
    guard(d && d.id === p.id, 'Missing product details');
    guard(TYPES.includes(d.type) && d.type === p.type, 'Unknown product type');
    guard(uuid(d.mainUnit) && has('unit', d.mainUnit), 'Unknown unit');
    const ref = (kind, id, reason) => {
      if (id === null || id === undefined) return null;
      if (uuid(id) && has(kind, id)) return id;
      issues.push({ reason, item: p.id });
      return null;
    };
    let group = d.parent ?? null;
    if (group !== null && !groupIds.has(group)) {
      issues.push({ reason: 'unknown_group', item: p.id });
      group = null;
    }
    const containers = (Array.isArray(d.containers) ? d.containers : []).map((c) => {
      guard(uuid(c?.id), 'Invalid container');
      return {
        id: c.id,
        name: nameOf(c.name),
        num: text(c.num ?? '', 40),
        count: decimal(c.count),
        full_weight: decimal(c.fullContainerWeight ?? 0),
        deleted: c.deleted === true,
      };
    });
    items.push({
      id: p.id,
      type: d.type,
      name: nameOf(d.name),
      num: text(d.num ?? '', 40),
      code: text(d.code ?? '', 40),
      group_id: group,
      unit_id: d.mainUnit,
      category_id: ref('category', d.category, 'unknown_category'),
      accounting_category_id: ref(
        'accounting_category',
        d.accountingCategory,
        'unknown_accounting_category',
      ),
      tax_category_id: ref('tax_category', d.taxCategory, 'unknown_tax_category'),
      cooking_place_id: ref('cooking_place', d.placeType, 'unknown_cooking_place'),
      sale_price_minor: tiyn(d.defaultSalePrice ?? 0),
      unit_weight: decimal(d.unitWeight ?? 0),
      description: text(d.description ?? '', 2000),
      containers,
      modifiers: (Array.isArray(d.modifiers) ? d.modifiers : []).map(modifier),
      deleted: d.deleted === true,
      source_revision: Number.isSafeInteger(d.revision) ? d.revision : null,
      source_modified_at: typeof d.modified === 'string' ? d.modified : null,
    });
  }
  const itemIds = new Set(items.map((i) => i.id));
  const charts = [];
  const chartIds = new Set();
  for (const [productId, versions] of Object.entries(input.charts)) {
    guard(itemIds.has(productId), 'Card of an unknown product');
    guard(versions === null || Array.isArray(versions), 'Invalid card versions');
    const sorted = [...(versions ?? [])].sort((a, b) =>
      day(a.dateFrom).localeCompare(day(b.dateFrom)),
    );
    for (const [n, v] of sorted.entries()) {
      guard(uuid(v?.id) && !chartIds.has(v.id) && v.product === productId, 'Invalid card version');
      chartIds.add(v.id);
      guard(['ASSEMBLE', 'DIRECT'].includes(v.writeoffStrategy), 'Unknown write-off strategy');
      guard(typeof v.assembledAmount === 'number' && v.assembledAmount > 0, 'Invalid card yield');
      const from = day(v.dateFrom),
        to = until(v.dateTo);
      guard(to === null || to > from, 'Invalid card period');
      const next = sorted[n + 1];
      if (next && (to === null || to > day(next.dateFrom)))
        issues.push({ reason: 'overlapping_versions', item: productId, chart: v.id });
      guard(Array.isArray(v.items) && v.items.length <= 300, 'Invalid card lines');
      const lines = [...v.items]
        .sort((a, b) => (a.sortWeight ?? 0) - (b.sortWeight ?? 0))
        .map((l, position) => {
          guard(uuid(l?.id) && itemIds.has(l.product), 'Card line of an unknown product');
          return {
            position,
            id: l.id,
            item_id: l.product,
            amount_in: decimal(l.amountIn),
            amount_middle: decimal(l.amountMiddle),
            amount_out: decimal(l.amountOut),
            package_count: decimal(l.packageCount ?? 0),
            store_spec: spec(l.storeSpecification),
          };
        });
      charts.push({
        id: v.id,
        item_id: productId,
        date_from: from,
        date_to: to,
        assembled_amount: decimal(v.assembledAmount),
        writeoff_strategy: v.writeoffStrategy,
        writeoff_departments: spec(v.directWriteoffStoreSpecification),
        technology: text(v.technologyDescription ?? '', 8000),
        description: text(v.description ?? '', 8000),
        appearance: text(v.appearance ?? '', 8000),
        organoleptic: text(v.organoleptic ?? '', 8000),
        output_comment: text(v.outputComment ?? '', 8000),
        source_revision: Number.isSafeInteger(v.revision) ? v.revision : null,
        lines,
      });
    }
  }
  const prices = [];
  const cost = input.cost_prices?.data;
  if (Array.isArray(cost))
    for (const c of cost) {
      if (!itemIds.has(c?.product)) {
        issues.push({ reason: 'cost_of_unknown_product', item: c?.product ?? null });
        continue;
      }
      prices.push({
        item_id: c.product,
        operating_cost_minor: tiyn(c.operatingCost),
        sliding_average_cost_minor: tiyn(c.slidingAverageCost),
      });
    }
  const rows = { refs, groups, items, charts, prices };
  const counts = {
    refs: refs.length,
    groups: groups.length,
    items: items.length,
    items_by_type: Object.fromEntries(
      TYPES.map((t) => [t, items.filter((i) => i.type === t && !i.deleted).length]),
    ),
    deleted_items: items.filter((i) => i.deleted).length,
    charts: charts.length,
    chart_lines: charts.reduce((s, c) => s + c.lines.length, 0),
    cost_prices: prices.length,
  };
  return {
    exported_at: input.exported_at,
    source: input.source,
    rows,
    counts,
    issues,
    plan: digest(rows),
  };
}

const json = (v) => (v === null ? null : JSON.stringify(v));
/**
 * Items the back office keeps (created or changed there, owner 02.12.2026): an import leaves them
 * and every version of their card as they are.
 */
export async function keptLocal(client, organization) {
  return (
    await client.query(
      `SELECT id,name,num FROM bo_nomenclature_items WHERE organization_id=$1 AND source_revision IS NULL
       ORDER BY name,id`,
      [organization],
    )
  ).rows;
}
/** Write a prepared export for `organization` (one transaction, the caller commits). */
export async function applyIikoExport(client, organization, prepared, meta) {
  guard(uuid(organization), 'Invalid organization');
  guard(/^[0-9a-f]{64}$/.test(meta?.sha256 ?? ''), 'Invalid file hash');
  const org = (await client.query('SELECT 1 FROM organizations WHERE id=$1', [organization]))
    .rowCount;
  guard(org === 1, 'Unknown organization');
  const { refs, groups, prices } = prepared.rows;
  const kept = await keptLocal(client, organization);
  const keptIds = kept.map((k) => k.id);
  const keep = new Set(keptIds);
  const keptCharts = new Set(
    (
      await client.query(
        'SELECT id FROM bo_assembly_charts WHERE organization_id=$1 AND item_id = ANY($2::uuid[])',
        [organization, keptIds],
      )
    ).rows.map((r) => r.id),
  );
  const items = prepared.rows.items.filter((i) => !keep.has(i.id));
  const charts = prepared.rows.charts.filter((c) => !keep.has(c.item_id) && !keptCharts.has(c.id));
  const exported = new Set(prepared.rows.items.map((i) => i.id));
  for (const r of refs)
    await client.query(
      `INSERT INTO bo_nomenclature_refs(organization_id,kind,id,name,full_name,code,parent_id,deleted)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT(organization_id,kind,id) DO UPDATE SET name=EXCLUDED.name,full_name=EXCLUDED.full_name,
         code=EXCLUDED.code,parent_id=EXCLUDED.parent_id,deleted=EXCLUDED.deleted,updated_at=clock_timestamp()`,
      [organization, r.kind, r.id, r.name, r.full_name, r.code, r.parent_id, r.deleted],
    );
  for (const g of groups)
    await client.query(
      `INSERT INTO bo_nomenclature_groups(organization_id,id,parent_id,name,num,deleted) VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT(organization_id,id) DO UPDATE SET parent_id=EXCLUDED.parent_id,name=EXCLUDED.name,
         num=EXCLUDED.num,deleted=EXCLUDED.deleted,updated_at=clock_timestamp()`,
      [organization, g.id, g.parent_id, g.name, g.num, g.deleted],
    );
  for (const i of items)
    await client.query(
      `INSERT INTO bo_nomenclature_items(organization_id,id,type,name,num,code,group_id,unit_id,category_id,
         accounting_category_id,tax_category_id,cooking_place_id,sale_price_minor,unit_weight,description,containers,
         modifiers,deleted,source_revision,source_modified_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17::jsonb,$18,$19,$20)
       ON CONFLICT(organization_id,id) DO UPDATE SET type=EXCLUDED.type,name=EXCLUDED.name,num=EXCLUDED.num,
         code=EXCLUDED.code,group_id=EXCLUDED.group_id,unit_id=EXCLUDED.unit_id,category_id=EXCLUDED.category_id,
         accounting_category_id=EXCLUDED.accounting_category_id,tax_category_id=EXCLUDED.tax_category_id,
         cooking_place_id=EXCLUDED.cooking_place_id,sale_price_minor=EXCLUDED.sale_price_minor,unit_weight=EXCLUDED.unit_weight,
         description=EXCLUDED.description,containers=EXCLUDED.containers,modifiers=EXCLUDED.modifiers,
         deleted=EXCLUDED.deleted,source_revision=EXCLUDED.source_revision,
         source_modified_at=EXCLUDED.source_modified_at,updated_at=clock_timestamp()`,
      [
        organization,
        i.id,
        i.type,
        i.name,
        i.num,
        i.code,
        i.group_id,
        i.unit_id,
        i.category_id,
        i.accounting_category_id,
        i.tax_category_id,
        i.cooking_place_id,
        i.sale_price_minor,
        i.unit_weight,
        i.description,
        JSON.stringify(i.containers),
        JSON.stringify(i.modifiers),
        i.deleted,
        i.source_revision,
        i.source_modified_at,
      ],
    );
  // The export is the whole list of card versions: a version iiko no longer has is removed,
  // except the versions of the items the back office keeps.
  await client.query(
    `DELETE FROM bo_assembly_chart_lines l USING bo_assembly_charts c
     WHERE l.organization_id=$1 AND c.organization_id=$1 AND l.chart_id=c.id
       AND NOT (c.id = ANY($2::uuid[])) AND NOT (c.item_id = ANY($3::uuid[]))`,
    [organization, charts.map((c) => c.id), keptIds],
  );
  const removed = (
    await client.query(
      `DELETE FROM bo_assembly_charts WHERE organization_id=$1 AND NOT (id = ANY($2::uuid[]))
         AND NOT (item_id = ANY($3::uuid[]))`,
      [organization, charts.map((c) => c.id), keptIds],
    )
  ).rowCount;
  for (const c of charts) {
    await client.query(
      `INSERT INTO bo_assembly_charts(organization_id,id,item_id,date_from,date_to,assembled_amount,
         writeoff_strategy,writeoff_departments,technology,description,appearance,organoleptic,output_comment,
         source_revision)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14)
       ON CONFLICT(organization_id,id) DO UPDATE SET item_id=EXCLUDED.item_id,date_from=EXCLUDED.date_from,
         date_to=EXCLUDED.date_to,assembled_amount=EXCLUDED.assembled_amount,
         writeoff_strategy=EXCLUDED.writeoff_strategy,writeoff_departments=EXCLUDED.writeoff_departments,
         technology=EXCLUDED.technology,description=EXCLUDED.description,appearance=EXCLUDED.appearance,
         organoleptic=EXCLUDED.organoleptic,output_comment=EXCLUDED.output_comment,
         source_revision=EXCLUDED.source_revision,updated_at=clock_timestamp()`,
      [
        organization,
        c.id,
        c.item_id,
        c.date_from,
        c.date_to,
        c.assembled_amount,
        c.writeoff_strategy,
        json(c.writeoff_departments),
        c.technology,
        c.description,
        c.appearance,
        c.organoleptic,
        c.output_comment,
        c.source_revision,
      ],
    );
    await client.query(
      'DELETE FROM bo_assembly_chart_lines WHERE organization_id=$1 AND chart_id=$2',
      [organization, c.id],
    );
    for (const l of c.lines)
      await client.query(
        `INSERT INTO bo_assembly_chart_lines(organization_id,chart_id,position,id,item_id,amount_in,amount_middle,
           amount_out,package_count,store_spec) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
        [
          organization,
          c.id,
          l.position,
          l.id,
          l.item_id,
          l.amount_in,
          l.amount_middle,
          l.amount_out,
          l.package_count,
          json(l.store_spec),
        ],
      );
  }
  await client.query(
    "DELETE FROM bo_nomenclature_cost_prices WHERE organization_id=$1 AND source='iiko'",
    [organization],
  );
  for (const p of prices)
    await client.query(
      `INSERT INTO bo_nomenclature_cost_prices(organization_id,item_id,source,as_of,operating_cost_minor,
         sliding_average_cost_minor)
       VALUES($1,$2,'iiko',$3,$4,$5)`,
      [
        organization,
        p.item_id,
        prepared.exported_at,
        p.operating_cost_minor,
        p.sliding_average_cost_minor,
      ],
    );
  const id = (await client.query('SELECT gen_random_uuid() id')).rows[0].id;
  await client.query(
    `INSERT INTO bo_nomenclature_imports(id,organization_id,source,sha256,exported_at,counts,imported_by)
     VALUES($1,$2,$3,$4,$5,$6::jsonb,$7)`,
    [
      id,
      organization,
      prepared.source,
      meta.sha256,
      prepared.exported_at,
      JSON.stringify({
        ...prepared.counts,
        removed_charts: removed,
        kept_local: kept.length,
        plan: prepared.plan,
      }),
      text(meta.by ?? 'nomenclature-owner', 200) || 'nomenclature-owner',
    ],
  );
  // Check what was written against the plan.
  const countKept = async (sql) =>
    Number((await client.query(sql, [organization, keptIds])).rows[0].n);
  guard(
    (await countKept(
      'SELECT count(*) n FROM bo_assembly_charts WHERE organization_id=$1 AND NOT (item_id = ANY($2::uuid[]))',
    )) === charts.length,
    'Card versions differ after the import',
  );
  guard(
    (await countKept(
      `SELECT count(*) n FROM bo_assembly_chart_lines l JOIN bo_assembly_charts c
         ON c.organization_id=l.organization_id AND c.id=l.chart_id
       WHERE l.organization_id=$1 AND NOT (c.item_id = ANY($2::uuid[]))`,
    )) === charts.reduce((s, c) => s + c.lines.length, 0),
    'Card lines differ after the import',
  );
  return {
    import_id: id,
    removed_charts: removed,
    ...prepared.counts,
    kept_local: kept.map((k) => ({ ...k, in_export: exported.has(k.id) })),
  };
}

/**
 * Migrations of other workstreams that the cloud ledger of 02.12.2026 does not hold yet: 078 (app
 * splash, behind its flag; already out of order, after 079-082 went in) and 083 (Webkassa receipts
 * of the cloud worker, not running yet). deploy-084 leaves them pending, or applies 083 first with
 * --with-083 so the ledger stays in order; any other pending migration is refused.
 */
export const TOLERATED_PENDING = Object.freeze([
  '078_cloud_app_splash.sql',
  '083_cloud_webkassa_receipts.sql',
]);
const WEBKASSA_083 = '083_cloud_webkassa_receipts.sql';

/** deploy-084: 084 (and 083 with --with-083) on an exact ledger, then the grants with the flag off. */
export async function deployNomenclature(client, { directory, migrate, inspect, with083 = false }) {
  const before = (
    await client.query('SELECT version FROM schema_migrations ORDER BY version')
  ).rows.map((r) => r.version);
  guard(!before.includes(MIGRATION), 'Already deployed');
  guard(before.at(-1) < MIGRATION, 'Unexpected migration ledger');
  const applied = await migrate(client, directory, { with083 });
  guard(applied.at(-1) === MIGRATION, 'Unexpected pending migrations');
  await client.query(backofficeNomenclatureGrants('pickchick_app', { enabled: false }));
  return { inspect, applied, relations: BACKOFFICE_NOMENCLATURE_RELATIONS };
}

/**
 * Ledger-exact migrate() for 084 on the owner's open transaction (the pool's own is not used):
 * every applied file byte for byte, pending only 084 and the tolerated ones; applies 083 (when
 * asked and pending) and 084 in order, each recorded with its checksum.
 */
export async function migrateNomenclature(client, directory, { with083 = false } = {}) {
  const { readdir } = await import('node:fs/promises');
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  // Later migrations (085 on) are not deploy-084's business: they have their own owner steps.
  const pending = files.filter((f) => f <= MIGRATION && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === MIGRATION &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const order = [...(with083 && pending.includes(WEBKASSA_083) ? [WEBKASSA_083] : []), MIGRATION];
  guard(!with083 || order.length === 2, 'Migration 083 is not pending');
  for (const name of order) {
    const sql = await source(name);
    await client.query(sql);
    await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
      name,
      sha(sql),
      'cloud',
    ]);
  }
  return order;
}

function parseArguments(argv) {
  const [command, ...rest] = argv;
  const flag = (name) => {
    const at = rest.indexOf(name);
    return at >= 0 ? rest[at + 1] : undefined;
  };
  if (command === 'inspect-084' || command === 'deploy-084') {
    guard(
      rest.every((arg) => arg === '--with-083'),
      `${command} takes only --with-083`,
    );
    return { command, with083: rest.includes('--with-083') };
  }
  if (command === 'grants') {
    guard(
      rest.length === 1 && ['on', 'write', 'off'].includes(rest[0]),
      'grants takes on, write or off',
    );
    return { command, enabled: rest[0] !== 'off', write: rest[0] === 'write' };
  }
  if (command === 'import') {
    guard(typeof rest[0] === 'string' && rest[0].endsWith('.json'), 'import takes the export file');
    const organization = flag('--organization');
    guard(uuid(organization), 'import takes --organization <uuid>');
    const apply = rest.includes('--apply');
    const expect = flag('--expect');
    guard(!apply || /^[0-9a-f]{64}$/.test(expect ?? ''), '--apply takes --expect <plan sha256>');
    return { command, file: rest[0], organization, apply, expect };
  }
  throw new NomenclatureGuardError('Unknown command');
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
  let prepared = null,
    sha256 = null;
  if (args.command === 'import') {
    const bytes = await readFile(args.file);
    sha256 = createHash('sha256').update(bytes).digest('hex');
    prepared = prepareIikoExport(JSON.parse(bytes.toString('utf8')));
    if (args.apply) guard(prepared.plan === args.expect, 'Plan changed; inspect the preview again');
  }
  const { createPool } = await import('@pickchick/database');
  const pool = createPool(url.href),
    c = await pool.connect();
  try {
    if (args.command === 'import' && !args.apply) {
      // The preview reads only: what the back office keeps is listed with the plan.
      await c.query('BEGIN READ ONLY');
      const kept = await keptLocal(c, args.organization);
      await c.query('ROLLBACK');
      const exported = new Set(prepared.rows.items.map((i) => i.id));
      console.log(
        JSON.stringify({
          plan: prepared.plan,
          sha256,
          counts: prepared.counts,
          issues: prepared.issues,
          kept_local: kept.map((k) => ({ ...k, in_export: exported.has(k.id) })),
        }),
      );
      return;
    }
    await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
    let result;
    if (args.command === 'grants') {
      await c.query(
        backofficeNomenclatureGrants('pickchick_app', { enabled: args.enabled, write: args.write }),
      );
      result = {
        grants: args.write ? 'write' : args.enabled ? 'on' : 'off',
        relations: BACKOFFICE_NOMENCLATURE_RELATIONS,
      };
    } else if (args.command === 'import') {
      result = await applyIikoExport(c, args.organization, prepared, {
        sha256,
        by: 'nomenclature-owner',
      });
    } else
      result = await deployNomenclature(c, {
        directory,
        migrate: migrateNomenclature,
        inspect: args.command === 'inspect-084',
        with083: args.with083,
      });
    await c.query(args.command === 'inspect-084' ? 'ROLLBACK' : 'COMMIT');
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
      e instanceof NomenclatureGuardError
        ? `Nomenclature owner guard: ${e.message}`
        : 'Nomenclature owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
