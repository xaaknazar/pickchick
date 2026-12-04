import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { transaction, type DatabaseClient, type DatabasePool } from '@pickchick/database';
import type { Fraction } from './consumption.js';
import { BackofficeError as ErrorCode } from './model.js';
import { decimalText, scaled } from './nomenclature.js';
import { almatyDay } from './nomenclature-edit.js';
import { menuDishesReady } from './menu-dishes.js';
import { addFraction, halfUp, readRealization, type SalesClass } from './realization.js';
import type { BackofficeOptions } from './stops.js';
import {
  STOCK_ITEM_TYPES,
  storeDocumentsReady,
  storeDocumentsWritable,
} from './store-documents.js';
import { placeRouting, placeRulesOf, placeRulesReady } from './store-place-rules.js';

/**
 * The automatic documents of a day posted to the stock (owner 02.12-04.12.2026: the stock repeats
 * iiko; stage 3, docs/operations/backoffice-store-documents.md «Акт реализации (автоматически)»
 * and «Склады списания и автоматические акты списания»). iiko closes every day with:
 *
 * - the «Акт реализации» of the revenue sales: the sold dishes expanded by the tech cards into the
 *   goods, written off at the average cost of the store;
 * - an automatic «Акт списания» per account for what was not sold for money: 6.06 «Питание
 *   персонала» (staff_meal), «Маркетинг» (marketing) and 5.07 «Удаление блюд со списанием»
 *   (dish_removal: an order cancelled after the kitchen started it; once the edge applied a
 *   version of «Справочники кассы», cloud 092, only when its void/refund reason is «со списанием»
 *   in the newest applied version: realization.ts with register-settings.ts removalWritesOff);
 * - each by store: the goods of a dish leave the store the department assigns to the dish's
 *   cooking place type («Склады списания по типам мест приготовления», cloud 091,
 *   store-place-rules.ts); no type, no rule = the main store (bo_stores.is_default).
 *
 * Here the act of realization.ts (readRealization with `split`, read only) of one Asia/Almaty day
 * becomes posted auto documents of cloud 090/091:
 *
 * - per store: one `sales` document (revenue) and one `writeoff` per account whose class has
 *   lines; source auto, source_day = the day, created_by NULL, date_at = 23:59:59 of that Almaty
 *   day, status processed; lines = the written-off goods merged per item (item_id, amount at 9
 *   places, one half-up rounding per document line; sum_minor and direction NULL). The cost is not
 *   stored: the replay of store-documents.ts writes them off at the average cost of that moment.
 *   Numbers: the `sales` counter for the act, the `writeoff` counter for the write-offs.
 * - before 091 (no rule table, the CHECK of 090 allows only sales as auto) everything goes into the
 *   `sales` act of the main store, as before.
 * - idempotent: re-posting a day replaces the lines of an existing auto document (revision + 1)
 *   when they changed, keeps it when they did not, creates it with the next number when there is
 *   none; an auto document whose class and store now write off nothing is marked deleted (status
 *   deleted, processed_at NULL), never removed.
 * - sold positions realization could not write off (no link, no card, deleted dish) and the
 *   warnings of the expansion and of the routing are returned, they never fail the post.
 *
 * Everything runs in the caller's transaction under the advisory lock of the branch and day, so a
 * manager's press and the nightly worker never create a document twice (the unique index of 091
 * would refuse it anyway). The command `store_sales_act_post` (index.ts) runs it under the P1
 * envelope; the worker (services/api/src/store-sales-act-worker.ts, runStoreSalesActs) re-posts
 * the last closed days as the system (actor NULL).
 */
type Db = Pick<DatabaseClient, 'query'>;
const Q = 1_000_000_000n;

/** At most this many lines per document (cloud 090 line_no 1..2000). */
export const SALES_ACT_LINES_MAX = 2000;
/** A day is closed at 04:00 Asia/Almaty of the next day (after the night's cashier sync). */
export const SALES_ACT_CLOSE_HOUR = 4;
/** The worker posts the last closed day and re-posts this many days before it. */
export const SALES_ACT_CATCHUP_DAYS = 2;
/** The accounts of the automatic write-offs of a day (cloud 091), in the order they are listed. */
export const AUTO_WRITEOFF_ACCOUNTS = ['staff_meal', 'marketing', 'dish_removal'] as const;
export type AutoWriteoffAccount = (typeof AUTO_WRITEOFF_ACCOUNTS)[number];

const Day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (v) =>
      !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) &&
      new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v &&
      v >= '2020-01-01' &&
      v < '2100-01-01',
  );
export const StoreSalesActPostCommand = z.strictObject({
  type: z.literal('store_sales_act_post'),
  day: Day,
});
export type StoreSalesActPostInput = z.infer<typeof StoreSalesActPostCommand>;

/** A written-off line before it is routed to a store. */
export type SalesActLine = {
  item_id: string;
  type: string;
  /** goods: a товар; direct: a DIRECT card; no_chart: a nested item without a card. */
  kind: string;
  /** The sold dish whose card wrote this line off (its item of «Единое меню»). */
  dish_id: string | null;
  /**
   * The cooking place type of the sold dish (an option without its own: of the dish it was sold
   * with); null = none.
   */
  place_id: string | null;
};
/**
 * Which store a written-off line leaves (module comment): a store id, null when no store can take
 * it, or a store with a warning for the item warnings (a rule whose store is deleted).
 */
export type SalesActRoute = string | null | { store_id: string | null; warning: string };
export type SalesActRouting = (line: SalesActLine) => SalesActRoute;
/** Before 091: every line leaves the main store of the branch (iiko «Склад Кухня»). */
export const defaultStoreRouting =
  (defaultStore: string | null): SalesActRouting =>
  () =>
    defaultStore;

export type SalesActDocument = {
  id: string;
  number: string;
  store_id: string;
  /** sales = «Акт реализации»; writeoff = the automatic «Акт списания» of `account`. */
  document_type: 'sales' | 'writeoff';
  account: '' | AutoWriteoffAccount;
  status: 'processed' | 'deleted';
  revision: number;
  /** Lines of the document (a count). */
  lines: number;
  action: 'created' | 'updated' | 'unchanged' | 'deleted';
};
export type SalesActResult = {
  day: string;
  /** date_at of the documents, Asia/Almaty, to the minute (as the documents list shows it). */
  date_at: string;
  documents: SalesActDocument[];
  /** Sold positions not written off (realization `unlinked`). */
  warnings: {
    code: 'no_link' | 'no_chart' | 'item_missing';
    channel: string;
    catalog_key: string;
    kind: string;
    name: string;
    product_name: string;
    quantity: number;
    item_id: string | null;
  }[];
  /**
   * Expansion warnings of realization, items that are no stock item (NOT_STOCK_ITEM) and sold
   * dishes whose cooking place rule names a deleted store (STORE_RULE_DELETED, the main store
   * took them).
   */
  item_warnings: { code: string; item_id: string; name: string | null }[];
  /** More orders in the day than realization reads (REALIZATION_ORDERS_MAX). */
  truncated: boolean;
  totals: { positions: number; sold_quantity: number; not_written_off: number; lines: number };
};

type AutoDoc = {
  id: string;
  number: string;
  store_id: string;
  document_type: 'sales' | 'writeoff';
  account: '' | AutoWriteoffAccount;
  status: 'new' | 'processed' | 'deleted';
  revision: number;
};
const docOf = (cls: SalesClass) =>
  cls === 'sales'
    ? { document_type: 'sales' as const, account: '' as const }
    : { document_type: 'writeoff' as const, account: cls };
const keyOf = (store: string, type: string, account: string) => `${store}|${type}|${account}`;
/** The documents of a store in the order of iiko's day close: the act, then the write-offs. */
const rank = (type: string, account: string) =>
  type === 'sales' ? 0 : 1 + AUTO_WRITEOFF_ACCOUNTS.indexOf(account as AutoWriteoffAccount);

/**
 * Posts the automatic documents of `day` (module comment) in the caller's transaction. `actor` is
 * the manager who pressed «Сформировать акт реализации», or null for the worker. `routing`
 * replaces the routing of the branch (tests). The rights and the readiness are the caller's; a day
 * after today (Asia/Almaty) is refused here.
 */
export async function postSalesActs(
  db: Db,
  branch: string,
  day: string,
  now: Date,
  actor: string | null,
  routing?: SalesActRouting,
): Promise<SalesActResult> {
  if (!Day.safeParse(day).success) throw new ErrorCode('INVALID_REQUEST');
  if (day > almatyDay(now)) throw new ErrorCode('INVALID_REQUEST', 'SALES_DAY_FUTURE');
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    'bo:store-sales-act:' + branch + ':' + day,
  ]);
  const branchRow = (
    await db.query<{ organization_id: string }>(
      'SELECT organization_id FROM branches WHERE id=$1',
      [branch],
    )
  ).rows[0];
  if (!branchRow) throw new ErrorCode('NOT_FOUND');
  const org = branchRow.organization_id;

  // 091: the classes get their own write-offs and the cooking places their stores.
  const split = await placeRulesReady(db);
  const act = await readRealization(db, branch, { realization: day }, now, { split: true });
  const main =
    (
      await db.query<{ id: string }>(
        'SELECT id FROM bo_stores WHERE branch_id=$1 AND is_default AND NOT deleted',
        [branch],
      )
    ).rows[0]?.id ?? null;
  const route =
    routing ??
    (split ? placeRouting(await placeRulesOf(db, branch), main) : defaultStoreRouting(main));

  // The written-off goods by document (store × class), exact, merged per item; one rounding per
  // document line at the end.
  const itemWarnings: SalesActResult['item_warnings'] = act.warnings.map((w) => ({
    code: w.code,
    item_id: w.item_id,
    name: w.name,
  }));
  const names = new Map(act.goods.map((g) => [g.item_id, g.name]));
  const warned = new Set<string>();
  const warnOnce = (code: string, item: string, name: string | null) => {
    if (warned.has(`${code}|${item}`)) return;
    warned.add(`${code}|${item}`);
    itemWarnings.push({ code, item_id: item, name });
  };
  const exact = new Map<string, Map<string, Fraction>>();
  for (const p of act.split ?? []) {
    const { document_type, account } = docOf(split ? p.class : 'sales');
    for (const g of p.goods) {
      if (g.quantity.n <= 0n) continue;
      if (!STOCK_ITEM_TYPES.includes(g.type)) {
        warnOnce('NOT_STOCK_ITEM', g.item_id, names.get(g.item_id) ?? null);
        continue;
      }
      const r = route({
        item_id: g.item_id,
        type: g.type,
        kind: g.kind,
        dish_id: p.item_id,
        place_id: p.place_id,
      });
      const store = r !== null && typeof r === 'object' ? r.store_id : r;
      if (r !== null && typeof r === 'object') warnOnce(r.warning, p.item_id, p.name);
      if (store === null) throw new ErrorCode('NOT_READY', 'STORE_NO_DEFAULT');
      const key = keyOf(store, document_type, account);
      const lines = exact.get(key) ?? new Map<string, Fraction>();
      lines.set(g.item_id, addFraction(lines.get(g.item_id) ?? { n: 0n, d: 1n }, g.quantity));
      exact.set(key, lines);
    }
  }
  const byDoc = new Map<string, Map<string, bigint>>();
  for (const [key, lines] of exact) {
    const rounded = new Map<string, bigint>();
    for (const [item, q] of lines) {
      const amount = halfUp(q.n * Q, q.d);
      if (amount > 0n) rounded.set(item, amount);
    }
    if (rounded.size > SALES_ACT_LINES_MAX)
      throw new ErrorCode('INVALID_REQUEST', 'SALES_ACT_TOO_LARGE');
    if (rounded.size > 0) byDoc.set(key, rounded);
  }
  const routed = [...new Set([...byDoc.keys()].map((k) => k.split('|')[0]!))];
  if (routed.length > 0) {
    const live = (
      await db.query<{ id: string }>(
        'SELECT id FROM bo_stores WHERE branch_id=$1 AND NOT deleted AND id=ANY($2::uuid[])',
        [branch, routed],
      )
    ).rows;
    if (live.length !== routed.length) throw new ErrorCode('INVALID_REQUEST', 'STORE_UNKNOWN');
  }

  const existing = (
    await db.query<AutoDoc>(
      `SELECT id,number,store_id,document_type,account,status,revision FROM bo_store_documents
       WHERE branch_id=$1 AND source='auto' AND source_day=$2::date
       ORDER BY store_id,document_type,account FOR UPDATE`,
      [branch, day],
    )
  ).rows;
  const old = new Map(existing.map((d) => [keyOf(d.store_id, d.document_type, d.account), d]));
  const oldLines = new Map<string, Map<string, bigint>>();
  if (existing.length > 0)
    for (const l of (
      await db.query<{ document_id: string; item_id: string; amount: string }>(
        `SELECT document_id,item_id,amount::text FROM bo_store_document_lines
         WHERE document_id=ANY($1::uuid[])`,
        [existing.map((d) => d.id)],
      )
    ).rows) {
      const m = oldLines.get(l.document_id) ?? new Map<string, bigint>();
      m.set(l.item_id, (m.get(l.item_id) ?? 0n) + scaled(l.amount, 9));
      oldLines.set(l.document_id, m);
    }
  const same = (a: Map<string, bigint> | undefined, b: Map<string, bigint>) =>
    a !== undefined && a.size === b.size && [...b].every(([k, v]) => a.get(k) === v);
  // Lines in the order of the act (by name, as realization sorts the goods).
  const order = new Map(act.goods.map((g, i) => [g.item_id, i]));
  const ordered = (lines: Map<string, bigint>) =>
    [...lines]
      .sort(([a], [b]) => (order.get(a) ?? 0) - (order.get(b) ?? 0) || a.localeCompare(b))
      .map(([item_id, amount], i) => ({
        line_no: i + 1,
        item_id,
        amount: decimalText(amount, 9),
      }));
  const writeLines = (id: string, lines: Map<string, bigint>) =>
    db.query(
      `INSERT INTO bo_store_document_lines(document_id,line_no,organization_id,item_id,amount)
       SELECT $1,l.line_no,$2,l.item_id,l.amount
       FROM jsonb_to_recordset($3::jsonb) AS l(line_no int,item_id uuid,amount numeric)`,
      [id, org, JSON.stringify(ordered(lines))],
    );
  // 23:59:59 of the Almaty day (Asia/Almaty has no DST).
  const END = `(($2::date + 1)::timestamp AT TIME ZONE 'Asia/Almaty') - interval '1 second'`;

  const documents: SalesActDocument[] = [];
  const keys = [...new Set([...byDoc.keys(), ...old.keys()])]
    .map((k) => {
      const [store, type, account] = k.split('|') as [string, 'sales' | 'writeoff', string];
      return { key: k, store, type, account: account as '' | AutoWriteoffAccount };
    })
    .sort(
      (a, b) => a.store.localeCompare(b.store) || rank(a.type, a.account) - rank(b.type, b.account),
    );
  for (const { key, store, type, account } of keys) {
    const lines = byDoc.get(key);
    const doc = old.get(key);
    const head = { store_id: store, document_type: type, account };
    if (!lines) {
      // Nothing to write off from this store in this class any more: marked deleted.
      if (!doc) continue;
      if (doc.status === 'deleted') {
        documents.push({
          id: doc.id,
          number: doc.number,
          ...head,
          status: 'deleted',
          revision: doc.revision,
          lines: oldLines.get(doc.id)?.size ?? 0,
          action: 'unchanged',
        });
        continue;
      }
      const r = (
        await db.query<{ revision: number }>(
          `UPDATE bo_store_documents SET status='deleted',processed_at=NULL,revision=revision+1,
             updated_by=$3,updated_at=clock_timestamp()
           WHERE id=$1 AND branch_id=$2 RETURNING revision`,
          [doc.id, branch, actor],
        )
      ).rows[0]!;
      documents.push({
        id: doc.id,
        number: doc.number,
        ...head,
        status: 'deleted',
        revision: r.revision,
        lines: oldLines.get(doc.id)?.size ?? 0,
        action: 'deleted',
      });
      continue;
    }
    if (doc) {
      if (doc.status === 'processed' && same(oldLines.get(doc.id), lines)) {
        documents.push({
          id: doc.id,
          number: doc.number,
          ...head,
          status: 'processed',
          revision: doc.revision,
          lines: lines.size,
          action: 'unchanged',
        });
        continue;
      }
      const r = (
        await db.query<{ revision: number }>(
          `UPDATE bo_store_documents SET status='processed',date_at=${END},revision=revision+1,
             updated_by=$3,updated_at=clock_timestamp(),processed_at=clock_timestamp()
           WHERE id=$1 AND branch_id=$4 RETURNING revision`,
          [doc.id, day, actor, branch],
        )
      ).rows[0]!;
      await db.query('DELETE FROM bo_store_document_lines WHERE document_id=$1', [doc.id]);
      await writeLines(doc.id, lines);
      documents.push({
        id: doc.id,
        number: doc.number,
        ...head,
        status: 'processed',
        revision: r.revision,
        lines: lines.size,
        action: 'updated',
      });
      continue;
    }
    // The act takes the next `sales` number, a write-off the next `writeoff` number (iiko numbers
    // each document type on its own; the automatic write-offs share it with the manager's).
    const number = String(
      (
        await db.query<{ last_number: number }>(
          `INSERT INTO bo_store_document_numbers(branch_id,document_type,last_number) VALUES($1,$2,1)
           ON CONFLICT(branch_id,document_type) DO UPDATE SET last_number=bo_store_document_numbers.last_number+1
           RETURNING last_number`,
          [branch, type],
        )
      ).rows[0]!.last_number,
    );
    const id = randomUUID();
    await db.query(
      `INSERT INTO bo_store_documents(id,branch_id,organization_id,document_type,number,date_at,status,
         store_id,account,revision,source,source_day,created_by,updated_by,processed_at)
       VALUES($1,$5,$6,$8,$7,${END},'processed',$3,$9,1,'auto',$2::date,NULL,$4,clock_timestamp())`,
      [id, day, store, actor, branch, org, number, type, account],
    );
    await writeLines(id, lines);
    documents.push({
      id,
      number,
      ...head,
      status: 'processed',
      revision: 1,
      lines: lines.size,
      action: 'created',
    });
  }

  return {
    day,
    date_at: `${day}T23:59`,
    documents,
    warnings: act.unlinked.map((p) => ({
      code: p.status as 'no_link' | 'no_chart' | 'item_missing',
      channel: p.channel,
      catalog_key: p.catalog_key,
      kind: p.kind,
      name: p.name_ru,
      product_name: p.product_name_ru,
      quantity: p.quantity,
      item_id: p.item_id,
    })),
    item_warnings: itemWarnings,
    truncated: act.sources.truncated,
    totals: {
      positions: act.totals.positions,
      sold_quantity: act.totals.sold_quantity,
      not_written_off: act.totals.unlinked_quantity,
      lines: [...byDoc.values()].reduce((n, l) => n + l.size, 0),
    },
  };
}

/**
 * The auto documents of the day as they are before a post (the audit of store_sales_act_post):
 * their headers and lines.
 */
export async function salesActsBefore(db: Db, branch: string, day: string) {
  const docs = (
    await db.query<AutoDoc>(
      `SELECT id,number,store_id,document_type,account,status,revision FROM bo_store_documents
       WHERE branch_id=$1 AND source='auto' AND source_day=$2::date
       ORDER BY store_id,document_type,account`,
      [branch, day],
    )
  ).rows;
  if (docs.length === 0) return null;
  const lines = (
    await db.query<{ document_id: string; item_id: string; amount: string }>(
      `SELECT document_id,item_id,amount::text FROM bo_store_document_lines
       WHERE document_id=ANY($1::uuid[]) ORDER BY document_id,line_no`,
      [docs.map((d) => d.id)],
    )
  ).rows;
  // An object, never a bare array: node-postgres sends an array as a PostgreSQL array, not jsonb.
  return {
    day,
    documents: docs.map((d) => ({
      ...d,
      lines: lines
        .filter((l) => l.document_id === d.id)
        .map((l) => ({ item_id: l.item_id, amount: l.amount })),
    })),
  };
}

/** The act can be posted by this role: 084, 086 readable, 090 readable and writable. */
export async function salesActsReady(db: Db) {
  return (
    (await storeDocumentsReady(db)) &&
    (await storeDocumentsWritable(db)) &&
    (await menuDishesReady(db))
  );
}

// ---------------------------------------------------------------------------- worker ----

/** Days the worker posts at `now`: the last closed Almaty day and SALES_ACT_CATCHUP_DAYS before. */
export function salesActDays(now: Date) {
  const closedAt = new Date(now.getTime() - SALES_ACT_CLOSE_HOUR * 3_600_000);
  const today = almatyDay(closedAt);
  const days: string[] = [];
  for (let back = 1; back <= 1 + SALES_ACT_CATCHUP_DAYS; back++) {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - back);
    days.push(d.toISOString().slice(0, 10));
  }
  return days;
}

export type SalesActTick = {
  ready: boolean;
  branches: number;
  days: number;
  /** Days before the branch's stock starts (its first manager document): not posted. */
  skipped: number;
  created: number;
  updated: number;
  deleted: number;
  unchanged: number;
  /** Sold positions not written off, summed over the posted days. */
  not_written_off: number;
  errors: number;
};

/**
 * One tick of the worker (services/api/src/store-sales-act-worker.ts): for every branch with a
 * main store, the closed days of salesActDays are posted as the system, each day in its own
 * transaction under the branch lock of the back-office commands, then the day lock of
 * postSalesActs. A branch's stock starts with its first manager document (an opening inventory
 * or a receipt): days before it are not posted by the worker, so loading the stores does not
 * write acts against an empty stock (a manager may still post such a day by the command).
 */
export async function runStoreSalesActs(
  pool: DatabasePool,
  options: BackofficeOptions,
  now: () => Date = () => new Date(),
  onError: (error: unknown) => void = () => undefined,
): Promise<SalesActTick> {
  const tick: SalesActTick = {
    ready: false,
    branches: 0,
    days: 0,
    skipped: 0,
    created: 0,
    updated: 0,
    deleted: 0,
    unchanged: 0,
    not_written_off: 0,
    errors: 0,
  };
  if (options.calculatorEnabled !== true) return tick;
  const branches = await transaction(pool, async (db) => {
    if (!(await salesActsReady(db))) return null;
    return (
      await db.query<{ branch_id: string; first_day: string | null }>(
        `SELECT s.branch_id,
           (SELECT to_char(min(d.date_at AT TIME ZONE 'Asia/Almaty'),'YYYY-MM-DD') FROM bo_store_documents d
            WHERE d.branch_id=s.branch_id AND d.source='manager' AND d.status<>'deleted') first_day
         FROM bo_stores s WHERE s.is_default AND NOT s.deleted ORDER BY s.branch_id`,
      )
    ).rows;
  });
  if (!branches) return tick;
  tick.ready = true;
  const days = salesActDays(now());
  for (const b of branches) {
    tick.branches++;
    for (const day of days) {
      if (b.first_day === null || day < b.first_day) {
        tick.skipped++;
        continue;
      }
      try {
        const done = await transaction(pool, async (db) => {
          await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
            'bo:branch:' + b.branch_id,
          ]);
          return postSalesActs(db, b.branch_id, day, now(), null);
        });
        tick.days++;
        tick.not_written_off += done.totals.not_written_off;
        for (const d of done.documents) tick[d.action]++;
      } catch (error) {
        tick.errors++;
        onError(error);
      }
    }
  }
  return tick;
}
