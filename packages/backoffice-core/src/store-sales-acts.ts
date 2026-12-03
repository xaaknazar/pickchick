import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { transaction, type DatabaseClient, type DatabasePool } from '@pickchick/database';
import { BackofficeError as ErrorCode } from './model.js';
import { decimalText, scaled } from './nomenclature.js';
import { almatyDay } from './nomenclature-edit.js';
import { menuDishesReady } from './menu-dishes.js';
import { readRealization } from './realization.js';
import type { BackofficeOptions } from './stops.js';
import {
  STOCK_ITEM_TYPES,
  storeDocumentsReady,
  storeDocumentsWritable,
} from './store-documents.js';

/**
 * «Акт реализации» posted to the stock (owner 02.12 and 03.12.2026: the stock repeats iiko; stage
 * 3, docs/operations/backoffice-store-documents.md «Акт реализации (автоматически)»). iiko writes
 * the act of realization of a day every night: the sales of the day expanded by the tech cards
 * into the goods, written off at the average cost of the store. Here the act of
 * realization.ts (readRealization, read only) of one Asia/Almaty day becomes posted `sales`
 * documents of cloud 090:
 *
 * - one auto document (source auto, source_day = the day, created_by NULL) per store and day,
 *   date_at = 23:59:59 of that Almaty day, status processed; lines = the written-off goods merged
 *   per item (item_id, amount at 9 places; sum_minor and direction NULL). The cost is not stored:
 *   the replay of store-documents.ts writes them off at the average cost of that moment.
 * - store routing: iiko takes the store of a written-off line from the store settings of the
 *   department (by product group / cooking place). v1 routes every line to the main store of the
 *   branch (bo_stores.is_default). `SalesActRouting` is the one place where a later rule table
 *   (group or cooking place → store) plugs in.
 * - idempotent: re-posting a day replaces the lines of the existing auto document (revision + 1)
 *   when they changed, keeps it when they did not, creates it with the next `sales` number when
 *   there is none; an auto document whose day now writes off nothing is marked deleted (status
 *   deleted, processed_at NULL), never removed.
 * - sold positions realization could not write off (no link, no card, deleted dish) and the
 *   warnings of the expansion are returned, they never fail the post.
 *
 * Everything runs in the caller's transaction under the advisory lock of the branch and day, so a
 * manager's press and the nightly worker never create the act twice (the unique index of 090
 * would refuse it anyway). The command `store_sales_act_post` (index.ts) runs it under the P1
 * envelope; the worker (services/api/src/store-sales-act-worker.ts, runStoreSalesActs) re-posts
 * the last closed days as the system (actor NULL).
 */
type Db = Pick<DatabaseClient, 'query'>;

/** At most this many lines per act (cloud 090 line_no 1..2000). */
export const SALES_ACT_LINES_MAX = 2000;
/** A day is closed at 04:00 Asia/Almaty of the next day (after the night's cashier sync). */
export const SALES_ACT_CLOSE_HOUR = 4;
/** The worker posts the last closed day and re-posts this many days before it. */
export const SALES_ACT_CATCHUP_DAYS = 2;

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
};
/**
 * Which store a written-off line leaves (module comment). Returns null when no store can take it.
 */
export type SalesActRouting = (line: SalesActLine) => string | null;
/** v1: every line leaves the main store of the branch (iiko «Склад Кухня» at the owner's point). */
export const defaultStoreRouting =
  (defaultStore: string | null): SalesActRouting =>
  () =>
    defaultStore;

export type SalesActDocument = {
  id: string;
  number: string;
  store_id: string;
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
  /** Expansion warnings of realization, and items that are no stock item (NOT_STOCK_ITEM). */
  item_warnings: { code: string; item_id: string; name: string | null }[];
  /** More orders in the day than realization reads (REALIZATION_ORDERS_MAX). */
  truncated: boolean;
  totals: { positions: number; sold_quantity: number; not_written_off: number; lines: number };
};

type AutoDoc = {
  id: string;
  number: string;
  store_id: string;
  status: 'new' | 'processed' | 'deleted';
  revision: number;
};

/**
 * Posts the act of realization of `day` (module comment) in the caller's transaction. `actor` is
 * the manager who pressed «Провести акт реализации», or null for the worker. The rights and the
 * readiness are the caller's; a day after today (Asia/Almaty) is refused here.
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

  const act = await readRealization(db, branch, { realization: day }, now);
  const main =
    (
      await db.query<{ id: string }>(
        'SELECT id FROM bo_stores WHERE branch_id=$1 AND is_default AND NOT deleted',
        [branch],
      )
    ).rows[0]?.id ?? null;
  const route = routing ?? defaultStoreRouting(main);

  // The written-off goods by store, merged per item (realization already merges per item; a
  // routing table may still send two kinds of one item to one store).
  const itemWarnings: SalesActResult['item_warnings'] = act.warnings.map((w) => ({
    code: w.code,
    item_id: w.item_id,
    name: w.name,
  }));
  const byStore = new Map<string, Map<string, bigint>>();
  for (const g of act.goods) {
    const amount = scaled(g.quantity, 9);
    if (amount <= 0n) continue;
    if (!STOCK_ITEM_TYPES.includes(g.type ?? '')) {
      itemWarnings.push({ code: 'NOT_STOCK_ITEM', item_id: g.item_id, name: g.name });
      continue;
    }
    const store = route({ item_id: g.item_id, type: g.type ?? '', kind: g.kind });
    if (store === null) throw new ErrorCode('NOT_READY', 'STORE_NO_DEFAULT');
    const lines = byStore.get(store) ?? new Map<string, bigint>();
    lines.set(g.item_id, (lines.get(g.item_id) ?? 0n) + amount);
    byStore.set(store, lines);
  }
  for (const lines of byStore.values())
    if (lines.size > SALES_ACT_LINES_MAX)
      throw new ErrorCode('INVALID_REQUEST', 'SALES_ACT_TOO_LARGE');
  if (byStore.size > 0) {
    const live = (
      await db.query<{ id: string }>(
        'SELECT id FROM bo_stores WHERE branch_id=$1 AND NOT deleted AND id=ANY($2::uuid[])',
        [branch, [...byStore.keys()]],
      )
    ).rows;
    if (live.length !== byStore.size) throw new ErrorCode('INVALID_REQUEST', 'STORE_UNKNOWN');
  }

  const existing = (
    await db.query<AutoDoc>(
      `SELECT id,number,store_id,status,revision FROM bo_store_documents
       WHERE branch_id=$1 AND source='auto' AND source_day=$2::date ORDER BY store_id FOR UPDATE`,
      [branch, day],
    )
  ).rows;
  const old = new Map(existing.map((d) => [d.store_id, d]));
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
  const stores = [...new Set([...byStore.keys(), ...old.keys()])].sort();
  for (const store of stores) {
    const lines = byStore.get(store);
    const doc = old.get(store);
    if (!lines) {
      // Nothing to write off from this store any more: the act is marked deleted.
      if (!doc) continue;
      if (doc.status === 'deleted') {
        documents.push({
          ...doc,
          status: 'deleted',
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
        store_id: store,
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
          ...doc,
          status: 'processed',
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
        store_id: store,
        status: 'processed',
        revision: r.revision,
        lines: lines.size,
        action: 'updated',
      });
      continue;
    }
    const number = String(
      (
        await db.query<{ last_number: number }>(
          `INSERT INTO bo_store_document_numbers(branch_id,document_type,last_number) VALUES($1,'sales',1)
           ON CONFLICT(branch_id,document_type) DO UPDATE SET last_number=bo_store_document_numbers.last_number+1
           RETURNING last_number`,
          [branch],
        )
      ).rows[0]!.last_number,
    );
    const id = randomUUID();
    await db.query(
      `INSERT INTO bo_store_documents(id,branch_id,organization_id,document_type,number,date_at,status,
         store_id,revision,source,source_day,created_by,updated_by,processed_at)
       VALUES($1,$5,$6,'sales',$7,${END},'processed',$3,1,'auto',$2::date,NULL,$4,clock_timestamp())`,
      [id, day, store, actor, branch, org, number],
    );
    await writeLines(id, lines);
    documents.push({
      id,
      number,
      store_id: store,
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
      lines: [...byStore.values()].reduce((n, l) => n + l.size, 0),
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
      `SELECT id,number,store_id,status,revision FROM bo_store_documents
       WHERE branch_id=$1 AND source='auto' AND source_day=$2::date ORDER BY store_id`,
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
