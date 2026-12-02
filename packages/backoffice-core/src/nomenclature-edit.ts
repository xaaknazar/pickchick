import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DatabaseClient } from '@pickchick/database';
import { BackofficeError as ErrorCode } from './model.js';
import { NOMENCLATURE_MAX_DEPTH, decimalText, scaled } from './nomenclature.js';

/**
 * Editing «Номенклатура и техкарты» in the back office, as iiko edits it (owner 30.11.2026: the
 * processes exactly as in iiko; 02.12.2026: the back office is now the master of the
 * nomenclature; docs/operations/backoffice-nomenclature.md «Правка»).
 *
 * iikoWeb keeps three rights, and so do we (P1 permissions of roles.ts):
 * - «Редактирование элементов номенклатуры» = `nomenclature.write`: create, edit, delete and
 *   restore an item (nomenclature_item_save, nomenclature_item_state);
 * - «Работа с технологической картой» = `charts.write`: a version of a card that starts today or
 *   later (assembly_chart_save, assembly_chart_delete);
 * - «Работа с технологической картой в прошлом» = `charts.write_past`: a version that starts
 *   before today, or a change of one that is already in force (its past write-offs change).
 *
 * Versions as in iiko: a new version from a date closes the version in force on that date the
 * day before and lasts until the next version; a version that already starts on that date is
 * overwritten only on request («Перезаписать технологическую карту?»); a deleted version leaves
 * its period to the version before it. An item is never in its own card, also through заготовки.
 *
 * Every change marks the item as kept by the back office (`source_revision` NULL, the iiko
 * revision is gone): a later iiko import leaves such an item and its card versions as they are
 * and lists them (nomenclature-owner.mjs). Each command checks the item's `updated_at` as the
 * card showed it (`expected_updated_at`, microseconds): a change made in another window is a
 * CONFLICT. bo_audit (the shared command envelope of index.ts) keeps the before and after of
 * every change: iiko's «вся история изменения технологических карт сохраняется».
 *
 * The API role writes only while BACKOFFICE_CALCULATOR_ENABLED is on and the owner gave it the
 * write rights (`nomenclature-owner.mjs grants write`); otherwise NOT_READY.
 */
type Db = Pick<DatabaseClient, 'query'>;

export const ITEM_TYPES = ['GOODS', 'DISH', 'PREPARED', 'MODIFIER', 'SERVICE'] as const;
/** Types that have a tech card in iiko. */
export const CHART_TYPES = ['DISH', 'PREPARED', 'MODIFIER'] as const;
export const CHART_LINES_MAX = 300;
export const CONTAINERS_MAX = 50;

/** Rights the editor needs, beyond the SELECT of 084 (nomenclature-owner.mjs grants write). */
export const NOMENCLATURE_WRITE_PRIVILEGES = Object.freeze({
  bo_nomenclature_items: ['INSERT', 'UPDATE'],
  bo_assembly_charts: ['INSERT', 'UPDATE', 'DELETE'],
  bo_assembly_chart_lines: ['INSERT', 'DELETE'],
} as const);

/** The API role may edit the nomenclature (one query). */
export async function nomenclatureWritable(db: Db) {
  const pairs = Object.entries(NOMENCLATURE_WRITE_PRIVILEGES).flatMap(([t, ps]) =>
    ps.map((p) => [t, p] as const),
  );
  const r = await db.query<{ ok: boolean }>(
    `SELECT bool_and(CASE WHEN to_regclass(t) IS NULL THEN false
       ELSE has_table_privilege(t,p) END) ok
     FROM unnest($1::text[],$2::text[]) x(t,p)`,
    [pairs.map((x) => x[0]), pairs.map((x) => x[1])],
  );
  return r.rows[0]?.ok === true;
}

const id = z.uuid();
const token = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
  .nullable();
/** An exact decimal with at most 9 places, below 10^9. */
const quantity = z
  .string()
  .trim()
  .regex(/^(0|[1-9][0-9]{0,8})(\.[0-9]{1,9})?$/);
const positiveQuantity = quantity.refine((v) => scaled(v, 9) > 0n);
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && v >= '2020-01-01' && v < '2100-01-01',
  );
const text = (max: number) => z.string().max(max);

export const NomenclatureItem = z.strictObject({
  type: z.enum(ITEM_TYPES),
  name: z.string().trim().min(1).max(200),
  /** Артикул; empty = the next free number (iiko: «сгенерировать артикул автоматически»). */
  num: z.string().trim().max(40),
  code: z.string().trim().max(40),
  group_id: id.nullable(),
  unit_id: id,
  category_id: id.nullable(),
  accounting_category_id: id.nullable(),
  tax_category_id: id.nullable(),
  cooking_place_id: id.nullable(),
  sale_price_minor: z.string().regex(/^(0|[1-9][0-9]{0,13})$/),
  unit_weight: quantity,
  description: text(2000),
  /** Фасовки: count in the main unit, full_weight (вес с тарой) in kg. */
  containers: z
    .array(
      z.strictObject({
        id,
        name: z.string().trim().min(1).max(100),
        num: z.string().trim().max(40),
        count: positiveQuantity,
        full_weight: quantity,
        deleted: z.boolean(),
      }),
    )
    .max(CONTAINERS_MAX),
});
export const NomenclatureItemSaveCommand = z.strictObject({
  type: z.literal('nomenclature_item_save'),
  id,
  /** null creates the item; otherwise its updated_at as the card showed it. */
  expected_updated_at: token,
  item: NomenclatureItem,
});
export const NomenclatureItemStateCommand = z.strictObject({
  type: z.literal('nomenclature_item_state'),
  id,
  expected_updated_at: token.unwrap(),
  deleted: z.boolean(),
  /** Restore with the next free артикул when the old one is taken again. */
  renumber: z.boolean().default(false),
});
const ChartLine = z.strictObject({
  item_id: id,
  /** Брутто: what is written off. */
  amount_in: quantity,
  /** Нетто: after the cold processing. */
  amount_middle: quantity,
  /** Выход: after the hot processing. */
  amount_out: quantity,
});
export const AssemblyChart = z.strictObject({
  /** Норма закладки: the yield of the card in the main unit of the item. */
  assembled_amount: positiveQuantity,
  writeoff_strategy: z.enum(['ASSEMBLE', 'DIRECT']),
  /** Норма выхода as iiko shows it («150/80/15»). */
  output_comment: text(8000),
  technology: text(8000),
  description: text(8000),
  appearance: text(8000),
  organoleptic: text(8000),
  lines: z.array(ChartLine).min(1).max(CHART_LINES_MAX),
});
export const AssemblyChartSaveCommand = z.strictObject({
  type: z.literal('assembly_chart_save'),
  item_id: id,
  expected_updated_at: token.unwrap(),
  /** create: a new version from date_from (chart_id is its new id); edit: that version. */
  mode: z.enum(['create', 'edit']),
  chart_id: id,
  date_from: day,
  /** create on a date where a version already starts: overwrite it. */
  overwrite: z.boolean().default(false),
  chart: AssemblyChart,
});
export const AssemblyChartDeleteCommand = z.strictObject({
  type: z.literal('assembly_chart_delete'),
  item_id: id,
  expected_updated_at: token.unwrap(),
  chart_id: id,
});
export type NomenclatureCommand =
  | z.infer<typeof NomenclatureItemSaveCommand>
  | z.infer<typeof NomenclatureItemStateCommand>
  | z.infer<typeof AssemblyChartSaveCommand>
  | z.infer<typeof AssemblyChartDeleteCommand>;
export const NOMENCLATURE_COMMANDS = [
  'nomenclature_item_save',
  'nomenclature_item_state',
  'assembly_chart_save',
  'assembly_chart_delete',
] as const;

const TOKEN_SQL = `to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
export const almatyDay = (now: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(now);

type ItemRow = {
  id: string;
  type: string;
  name: string;
  num: string;
  code: string;
  group_id: string | null;
  unit_id: string;
  category_id: string | null;
  accounting_category_id: string | null;
  tax_category_id: string | null;
  cooking_place_id: string | null;
  sale_price_minor: string;
  unit_weight: string;
  description: string;
  containers: unknown[];
  deleted: boolean;
  source_revision: string | null;
  token: string;
};
const ITEM_SQL = `SELECT id,type,name,num,code,group_id,unit_id,category_id,accounting_category_id,tax_category_id,
  cooking_place_id,sale_price_minor::text,unit_weight::text,description,containers,deleted,
  source_revision::text,${TOKEN_SQL} token FROM bo_nomenclature_items`;

async function organizationOf(db: Db, branch: string) {
  const org = (
    await db.query<{ organization_id: string }>(
      'SELECT organization_id FROM branches WHERE id=$1',
      [branch],
    )
  ).rows[0]?.organization_id;
  if (!org) throw new ErrorCode('NOT_FOUND');
  // One writer of an organization's nomenclature at a time (артикулы, cycles of cards).
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    'bo:nomenclature:' + org,
  ]);
  return org;
}
async function lockItem(db: Db, org: string, item: string) {
  return (
    await db.query<ItemRow>(`${ITEM_SQL} WHERE organization_id=$1 AND id=$2 FOR UPDATE`, [
      org,
      item,
    ])
  ).rows[0];
}
/** The item as the card showed it, or CONFLICT / NOT_FOUND. */
async function expectItem(db: Db, org: string, item: string, expected: string) {
  const row = await lockItem(db, org, item);
  if (!row) throw new ErrorCode('NOT_FOUND');
  if (row.token !== expected) throw new ErrorCode('CONFLICT');
  return row;
}
async function touchItem(db: Db, org: string, item: string) {
  const r = await db.query<{ token: string }>(
    `UPDATE bo_nomenclature_items SET source_revision=NULL,updated_at=clock_timestamp()
     WHERE organization_id=$1 AND id=$2 RETURNING ${TOKEN_SQL} token`,
    [org, item],
  );
  return r.rows[0]!.token;
}
/** The next free numeric артикул of the organization, five digits as iiko numbers items. */
async function nextNum(db: Db, org: string) {
  const r = await db.query<{ n: string }>(
    `SELECT coalesce(max(num::numeric),0)::text n FROM bo_nomenclature_items
     WHERE organization_id=$1 AND num ~ '^[0-9]{1,18}$'`,
    [org],
  );
  return (BigInt(r.rows[0]!.n) + 1n).toString().padStart(5, '0');
}
async function numTaken(db: Db, org: string, num: string, except: string) {
  const r = await db.query(
    'SELECT 1 FROM bo_nomenclature_items WHERE organization_id=$1 AND num=$2 AND id<>$3 AND NOT deleted LIMIT 1',
    [org, num, except],
  );
  return (r.rowCount ?? 0) > 0;
}
async function refOk(db: Db, org: string, kind: string, ref: string | null, kept: string | null) {
  if (ref === null || ref === kept) return;
  const r = await db.query(
    'SELECT 1 FROM bo_nomenclature_refs WHERE organization_id=$1 AND kind=$2 AND id=$3 AND NOT deleted',
    [org, kind, ref],
  );
  if (!r.rowCount) throw new ErrorCode('INVALID_REQUEST');
}
async function groupOk(db: Db, org: string, group: string | null, kept: string | null) {
  if (group === null || group === kept) return;
  const r = await db.query<{ deleted: boolean }>(
    'SELECT deleted FROM bo_nomenclature_groups WHERE organization_id=$1 AND id=$2',
    [org, group],
  );
  if (!r.rows[0]) throw new ErrorCode('INVALID_REQUEST');
  if (r.rows[0].deleted) throw new ErrorCode('CONFLICT', 'NOMENCLATURE_GROUP_DELETED');
}
async function usedInCharts(db: Db, org: string, item: string) {
  const r = await db.query(
    'SELECT 1 FROM bo_assembly_chart_lines WHERE organization_id=$1 AND item_id=$2 LIMIT 1',
    [org, item],
  );
  return (r.rowCount ?? 0) > 0;
}
async function hasCharts(db: Db, org: string, item: string) {
  const r = await db.query(
    'SELECT 1 FROM bo_assembly_charts WHERE organization_id=$1 AND item_id=$2 LIMIT 1',
    [org, item],
  );
  return (r.rowCount ?? 0) > 0;
}

type Versions = {
  id: string;
  date_from: string;
  date_to: string | null;
  assembled_amount: string;
  writeoff_strategy: string;
  writeoff_departments: unknown;
  technology: string;
  description: string;
  appearance: string;
  organoleptic: string;
  output_comment: string;
  lines: {
    item_id: string;
    amount_in: string;
    amount_middle: string;
    amount_out: string;
    package_count: string;
    store_spec: unknown;
  }[];
};
async function versionsOf(db: Db, org: string, item: string): Promise<Versions[]> {
  const charts = (
    await db.query<Omit<Versions, 'lines'>>(
      `SELECT id,to_char(date_from,'YYYY-MM-DD') date_from,to_char(date_to,'YYYY-MM-DD') date_to,
         assembled_amount::text,writeoff_strategy,writeoff_departments,technology,description,appearance,
         organoleptic,output_comment
       FROM bo_assembly_charts WHERE organization_id=$1 AND item_id=$2 ORDER BY date_from FOR UPDATE`,
      [org, item],
    )
  ).rows;
  const lines = (
    await db.query<Versions['lines'][number] & { chart_id: string }>(
      `SELECT chart_id,item_id,amount_in::text,amount_middle::text,amount_out::text,package_count::text,store_spec
       FROM bo_assembly_chart_lines WHERE organization_id=$1 AND chart_id = ANY($2::uuid[])
       ORDER BY chart_id,position`,
      [org, charts.map((c) => c.id)],
    )
  ).rows;
  return charts.map((c) => ({
    ...c,
    lines: lines
      .filter((l) => l.chart_id === c.id)
      .map((l) => ({
        item_id: l.item_id,
        amount_in: decimalText(scaled(l.amount_in, 9), 9),
        amount_middle: decimalText(scaled(l.amount_middle, 9), 9),
        amount_out: decimalText(scaled(l.amount_out, 9), 9),
        package_count: decimalText(scaled(l.package_count, 9), 9),
        store_spec: l.store_spec ?? null,
      })),
  }));
}
const itemSnapshot = (row: ItemRow | undefined) =>
  row
    ? {
        type: row.type,
        name: row.name,
        num: row.num,
        code: row.code,
        group_id: row.group_id,
        unit_id: row.unit_id,
        category_id: row.category_id,
        accounting_category_id: row.accounting_category_id,
        tax_category_id: row.tax_category_id,
        cooking_place_id: row.cooking_place_id,
        sale_price_minor: row.sale_price_minor,
        unit_weight: decimalText(scaled(row.unit_weight, 9), 9),
        description: row.description,
        containers: row.containers,
        deleted: row.deleted,
        from_iiko: row.source_revision !== null,
      }
    : null;

/** The item is in its own card, directly or through the cards of its lines (any version). */
async function makesCycle(db: Db, org: string, item: string, lineItems: string[]) {
  let frontier = [...new Set(lineItems)];
  const seen = new Set<string>();
  for (let depth = 0; frontier.length && depth <= NOMENCLATURE_MAX_DEPTH * 4; depth++) {
    if (frontier.includes(item)) return true;
    for (const f of frontier) seen.add(f);
    const next = (
      await db.query<{ item_id: string }>(
        `SELECT DISTINCT l.item_id FROM bo_assembly_charts c
         JOIN bo_assembly_chart_lines l ON l.organization_id=c.organization_id AND l.chart_id=c.id
         WHERE c.organization_id=$1 AND c.item_id = ANY($2::uuid[])`,
        [org, frontier],
      )
    ).rows.map((r) => r.item_id);
    frontier = next.filter((n) => !seen.has(n));
  }
  return frontier.includes(item);
}

export type NomenclatureEditResult = {
  result: Record<string, unknown>;
  before: unknown;
  entity: string;
};

/**
 * One nomenclature command in the caller's transaction (the shared envelope holds the branch
 * lock, the request id and bo_audit). `can(permission)` answers for the acting role.
 */
export async function nomenclatureCommand(
  db: Db,
  branch: string,
  c: NomenclatureCommand,
  now: Date,
  canDo: (permission: 'charts.write_past') => boolean,
): Promise<NomenclatureEditResult> {
  const org = await organizationOf(db, branch);
  const today = almatyDay(now);
  if (c.type === 'nomenclature_item_save') {
    const old = await lockItem(db, org, c.id);
    if (c.expected_updated_at === null ? old !== undefined : old?.token !== c.expected_updated_at)
      throw new ErrorCode(old || c.expected_updated_at !== null ? 'CONFLICT' : 'NOT_FOUND');
    const i = c.item;
    if (!old && i.accounting_category_id === null) throw new ErrorCode('INVALID_REQUEST');
    if (old?.deleted) throw new ErrorCode('CONFLICT');
    await groupOk(db, org, i.group_id, old?.group_id ?? null);
    await refOk(db, org, 'unit', i.unit_id, old?.unit_id ?? null);
    await refOk(db, org, 'category', i.category_id, old?.category_id ?? null);
    await refOk(
      db,
      org,
      'accounting_category',
      i.accounting_category_id,
      old?.accounting_category_id ?? null,
    );
    await refOk(db, org, 'tax_category', i.tax_category_id, old?.tax_category_id ?? null);
    await refOk(db, org, 'cooking_place', i.cooking_place_id, old?.cooking_place_id ?? null);
    if (old) {
      // A товар or a услуга has no card; an ingredient keeps its unit and stays an ingredient:
      // the quantities of the cards it is in are in its unit.
      if (
        (i.type === 'GOODS' || i.type === 'SERVICE') &&
        i.type !== old.type &&
        (await hasCharts(db, org, c.id))
      )
        throw new ErrorCode('CONFLICT', 'NOMENCLATURE_HAS_CHART');
      if (
        (i.unit_id !== old.unit_id || (i.type === 'SERVICE' && old.type !== 'SERVICE')) &&
        (await usedInCharts(db, org, c.id))
      )
        throw new ErrorCode('CONFLICT', 'NOMENCLATURE_IN_CHARTS');
    }
    const ids = i.containers.map((x) => x.id);
    if (new Set(ids).size !== ids.length) throw new ErrorCode('INVALID_REQUEST');
    const num =
      i.num ||
      (old?.num && !(await numTaken(db, org, old.num, c.id)) ? old.num : await nextNum(db, org));
    if (await numTaken(db, org, num, c.id))
      throw new ErrorCode('CONFLICT', 'NOMENCLATURE_NUM_TAKEN');
    const containers = i.containers.map((x) => ({
      id: x.id,
      name: x.name,
      num: x.num,
      count: decimalText(scaled(x.count, 9), 9),
      full_weight: decimalText(scaled(x.full_weight, 9), 9),
      deleted: x.deleted,
    }));
    const values = [
      org,
      c.id,
      i.type,
      i.name,
      num,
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
      JSON.stringify(containers),
    ];
    const r = await db.query<{ token: string }>(
      old
        ? `UPDATE bo_nomenclature_items SET type=$3,name=$4,num=$5,code=$6,group_id=$7,unit_id=$8,category_id=$9,
             accounting_category_id=$10,tax_category_id=$11,cooking_place_id=$12,sale_price_minor=$13,
             unit_weight=$14,description=$15,containers=$16::jsonb,source_revision=NULL,updated_at=clock_timestamp()
           WHERE organization_id=$1 AND id=$2 RETURNING ${TOKEN_SQL} token`
        : `INSERT INTO bo_nomenclature_items(organization_id,id,type,name,num,code,group_id,unit_id,category_id,
             accounting_category_id,tax_category_id,cooking_place_id,sale_price_minor,unit_weight,description,containers)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb) RETURNING ${TOKEN_SQL} token`,
      values,
    );
    const after = await lockItem(db, org, c.id);
    return {
      result: {
        id: c.id,
        num,
        created: !old,
        updated_at: r.rows[0]!.token,
        item: itemSnapshot(after),
      },
      before: itemSnapshot(old),
      entity: c.id,
    };
  }
  if (c.type === 'nomenclature_item_state') {
    const old = await expectItem(db, org, c.id, c.expected_updated_at);
    if (old.deleted === c.deleted) throw new ErrorCode('CONFLICT');
    let num = old.num;
    if (!c.deleted) {
      // iiko: «Нельзя восстановить элемент, группа которого удалена»; a taken артикул is
      // renumbered only on request.
      if (old.group_id) {
        const g = await db.query<{ deleted: boolean }>(
          'SELECT deleted FROM bo_nomenclature_groups WHERE organization_id=$1 AND id=$2',
          [org, old.group_id],
        );
        if (g.rows[0]?.deleted) throw new ErrorCode('CONFLICT', 'NOMENCLATURE_GROUP_DELETED');
      }
      if (num && (await numTaken(db, org, num, c.id))) {
        if (!c.renumber) throw new ErrorCode('CONFLICT', 'NOMENCLATURE_NUM_TAKEN');
        num = await nextNum(db, org);
      }
    }
    const r = await db.query<{ token: string }>(
      `UPDATE bo_nomenclature_items SET deleted=$3,num=$4,source_revision=NULL,updated_at=clock_timestamp()
       WHERE organization_id=$1 AND id=$2 RETURNING ${TOKEN_SQL} token`,
      [org, c.id, c.deleted, num],
    );
    return {
      result: { id: c.id, deleted: c.deleted, num, updated_at: r.rows[0]!.token },
      before: { deleted: old.deleted, num: old.num, from_iiko: old.source_revision !== null },
      entity: c.id,
    };
  }
  const item = await expectItem(db, org, c.item_id, c.expected_updated_at);
  const versions = await versionsOf(db, org, c.item_id);
  const past = (from: string) => from < today;
  const needPast = () => {
    if (!canDo('charts.write_past')) throw new ErrorCode('FORBIDDEN', 'CHART_PAST_DATE');
  };
  if (c.type === 'assembly_chart_delete') {
    const v = versions.find((x) => x.id === c.chart_id);
    if (!v) throw new ErrorCode('NOT_FOUND');
    if (past(v.date_from)) needPast();
    // The period of the deleted version goes to the version before it (iiko: its write-offs
    // are re-posted by that version).
    const prev = versions.find((x) => x.date_to === v.date_from);
    await db.query('DELETE FROM bo_assembly_chart_lines WHERE organization_id=$1 AND chart_id=$2', [
      org,
      v.id,
    ]);
    await db.query('DELETE FROM bo_assembly_charts WHERE organization_id=$1 AND id=$2', [
      org,
      v.id,
    ]);
    if (prev)
      await db.query(
        'UPDATE bo_assembly_charts SET date_to=$3,updated_at=clock_timestamp() WHERE organization_id=$1 AND id=$2',
        [org, prev.id, v.date_to],
      );
    const updated_at = await touchItem(db, org, c.item_id);
    return {
      result: {
        item_id: c.item_id,
        deleted_chart: v.id,
        extended_chart: prev?.id ?? null,
        updated_at,
      },
      before: v,
      entity: c.item_id,
    };
  }
  // assembly_chart_save
  if (!(CHART_TYPES as readonly string[]).includes(item.type))
    throw new ErrorCode('CONFLICT', 'NOMENCLATURE_HAS_CHART');
  const ch = c.chart;
  if (!ch.lines.some((l) => scaled(l.amount_in, 9) > 0n))
    throw new ErrorCode('INVALID_REQUEST', 'CHART_EMPTY');
  let target: Versions | undefined;
  let dateTo: string | null;
  let base: Versions | undefined;
  if (c.mode === 'edit') {
    target = versions.find((x) => x.id === c.chart_id);
    if (!target) throw new ErrorCode('NOT_FOUND');
    if (target.date_from !== c.date_from) throw new ErrorCode('INVALID_REQUEST');
    if (past(target.date_from)) needPast();
    dateTo = target.date_to;
    base = target;
  } else {
    if (past(c.date_from)) needPast();
    const same = versions.find((x) => x.date_from === c.date_from);
    if (same) {
      if (!c.overwrite) throw new ErrorCode('CONFLICT', 'CHART_EXISTS');
      target = same;
      dateTo = same.date_to;
    } else {
      if (versions.some((x) => x.id === c.chart_id)) throw new ErrorCode('CONFLICT');
      const next = versions.find((x) => x.date_from > c.date_from);
      dateTo = next?.date_from ?? null;
    }
    base =
      target ??
      versions.find(
        (x) => x.date_from < c.date_from && (x.date_to === null || x.date_to > c.date_from),
      );
  }
  // Lines: existing items of a type that can be an ingredient; a deleted item only if the
  // version it continues already had it (iiko: «Удаленные ингредиенты в технологической карте»).
  const lineIds = [...new Set(ch.lines.map((l) => l.item_id))];
  const found = new Map(
    (
      await db.query<{ id: string; type: string; deleted: boolean }>(
        'SELECT id,type,deleted FROM bo_nomenclature_items WHERE organization_id=$1 AND id = ANY($2::uuid[])',
        [org, lineIds],
      )
    ).rows.map((r) => [r.id, r]),
  );
  const kept = new Set(base?.lines.map((l) => l.item_id) ?? []);
  for (const l of lineIds) {
    const f = found.get(l);
    if (!f || f.type === 'SERVICE' || (f.deleted && !kept.has(l)))
      throw new ErrorCode('INVALID_REQUEST');
  }
  if (await makesCycle(db, org, c.item_id, lineIds)) throw new ErrorCode('CONFLICT', 'CHART_CYCLE');
  const chartId = target?.id ?? c.chart_id;
  const departments =
    ch.writeoff_strategy === 'DIRECT' && base?.writeoff_strategy === 'DIRECT'
      ? (base.writeoff_departments ?? null)
      : null;
  if (!target) {
    const prev = versions.find(
      (x) => x.date_from < c.date_from && (x.date_to === null || x.date_to > c.date_from),
    );
    if (prev)
      await db.query(
        'UPDATE bo_assembly_charts SET date_to=$3,updated_at=clock_timestamp() WHERE organization_id=$1 AND id=$2',
        [org, prev.id, c.date_from],
      );
    await db.query(
      `INSERT INTO bo_assembly_charts(organization_id,id,item_id,date_from,date_to,assembled_amount,writeoff_strategy,
         writeoff_departments,technology,description,appearance,organoleptic,output_comment)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13)`,
      [
        org,
        chartId,
        c.item_id,
        c.date_from,
        dateTo,
        ch.assembled_amount,
        ch.writeoff_strategy,
        departments === null ? null : JSON.stringify(departments),
        ch.technology,
        ch.description,
        ch.appearance,
        ch.organoleptic,
        ch.output_comment,
      ],
    );
  } else {
    await db.query(
      `UPDATE bo_assembly_charts SET assembled_amount=$3,writeoff_strategy=$4,writeoff_departments=$5::jsonb,
         technology=$6,description=$7,appearance=$8,organoleptic=$9,output_comment=$10,source_revision=NULL,
         updated_at=clock_timestamp()
       WHERE organization_id=$1 AND id=$2`,
      [
        org,
        chartId,
        ch.assembled_amount,
        ch.writeoff_strategy,
        departments === null ? null : JSON.stringify(departments),
        ch.technology,
        ch.description,
        ch.appearance,
        ch.organoleptic,
        ch.output_comment,
      ],
    );
    await db.query('DELETE FROM bo_assembly_chart_lines WHERE organization_id=$1 AND chart_id=$2', [
      org,
      chartId,
    ]);
  }
  // A line keeps the фасовка count and the stores filter of the same item in the version it
  // continues (iiko keeps them per line; the editor does not change them yet).
  const baseLine = new Map((base?.lines ?? []).map((l) => [l.item_id, l]));
  for (const [position, l] of ch.lines.entries()) {
    const b = baseLine.get(l.item_id);
    await db.query(
      `INSERT INTO bo_assembly_chart_lines(organization_id,chart_id,position,id,item_id,amount_in,amount_middle,
         amount_out,package_count,store_spec) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
      [
        org,
        chartId,
        position,
        randomUUID(),
        l.item_id,
        l.amount_in,
        l.amount_middle,
        l.amount_out,
        b?.package_count ?? '0',
        b?.store_spec === null || b?.store_spec === undefined ? null : JSON.stringify(b.store_spec),
      ],
    );
  }
  const updated_at = await touchItem(db, org, c.item_id);
  return {
    result: {
      item_id: c.item_id,
      chart_id: chartId,
      date_from: target?.date_from ?? c.date_from,
      date_to: dateTo,
      overwritten: c.mode === 'create' && target !== undefined,
      updated_at,
    },
    before: target ?? null,
    entity: c.item_id,
  };
}
