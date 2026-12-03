import { z } from 'zod';
import type { DatabaseClient } from '@pickchick/database';
import { BackofficeError as ErrorCode, parse } from './model.js';
import { decimalText, nomenclatureReady, scaled } from './nomenclature.js';
import { almatyDay } from './nomenclature-edit.js';

/**
 * «Склад как в iiko» (owner 02.12.2026 and 03.12.2026, stage 3; cloud 090,
 * docs/operations/backoffice-store-documents.md). The stock is kept on the nomenclature of 084
 * by the iiko stores of the branch, with the documents of iiko and their states: new (не
 * проведён), processed (проведён), deleted (удалён). Nothing is stored about balances: the
 * posted documents of the branch are replayed in order (date_at, then the moment they were
 * created) per store × item, quantity and value, so a document edited in the past re-posts
 * everything after it exactly as iiko does, and the stock may go below zero as in iiko.
 *
 * - incoming invoice: + amount, + the money of the line;
 * - outgoing invoice, write-off, act of realization: − amount at the average cost of that moment
 *   (value / quantity; at zero or below, the last average the store had; otherwise 0);
 * - internal transfer: out of the store at the average cost, into the other store with that cost;
 * - processing: the `out` lines leave at the average cost; their cost is shared by the `in` lines
 *   in proportion to their amounts (the last one takes the remainder);
 * - inventory: the counted amount against the book amount at its moment; a surplus comes in at
 *   the average (or last) cost, a shortage leaves at the average cost.
 *
 * Quantities are exact at 9 places of the main unit (numeric(20,9)); money is whole tiyn, one
 * half-up rounding per line.
 *
 * Read: GET .../ops/nomenclature?store=stores|balances|documents|document (the public gateway
 * lists the views, so the stock rides the view of the nomenclature like `menu=dishes`).
 * Commands: store_document_save and store_document_state, rights store_docs.write and (a date
 * before today, new or old) store_docs.write_past.
 */
type Db = Pick<DatabaseClient, 'query'>;
const Q = 1_000_000_000n;

export const STORE_DOCUMENT_TYPES = [
  'incoming_invoice',
  'outgoing_invoice',
  'writeoff',
  'internal_transfer',
  'processing',
  'inventory',
  'sales',
] as const;
export type StoreDocumentType = (typeof STORE_DOCUMENT_TYPES)[number];
/** Typed in the back office; `sales` is written only by the nightly act (stage 3.3). */
export const MANUAL_DOCUMENT_TYPES = STORE_DOCUMENT_TYPES.filter((t) => t !== 'sales');
/** iiko's write-off accounts the owner's point uses (live iiko 30.11.2026). */
export const WRITEOFF_ACCOUNTS = [
  'staff_meal',
  'representation',
  'dish_removal',
  'spoilage',
  'defect',
  'dish_development',
  'marketing',
  'other',
] as const;
export const STORE_DOCUMENT_STATES = ['new', 'processed', 'deleted'] as const;
/** Item types a stock document takes (iiko: no services). */
export const STOCK_ITEM_TYPES: readonly string[] = Object.freeze([
  'GOODS',
  'PREPARED',
  'DISH',
  'MODIFIER',
]);
export const STORE_DOCUMENT_LINES_MAX = 500;
export const STORE_DOCUMENTS_LIST_MAX = 500;
export const STORE_DOCUMENTS_MAX_DAYS = 92;
export const STORE_RELATIONS = [
  'bo_stores',
  'bo_store_documents',
  'bo_store_document_lines',
  'bo_store_document_numbers',
];

/** 090 is installed and readable by this role (and 084, whose items the lines are). */
export async function storeDocumentsReady(db: Db) {
  if (!(await nomenclatureReady(db))) return false;
  const r = await db.query<{ ok: boolean }>(
    `SELECT bool_and(CASE WHEN to_regclass(t) IS NULL THEN false
       ELSE has_table_privilege(t,'SELECT') END) ok
     FROM unnest($1::text[]) t`,
    [STORE_RELATIONS],
  );
  return r.rows[0]?.ok === true;
}
/** The API role may write the documents (grants `write` of nomenclature-owner.mjs). */
export async function storeDocumentsWritable(db: Db) {
  const r = await db.query<{ ok: boolean }>(
    `SELECT CASE WHEN to_regclass('bo_store_documents') IS NULL THEN false
       ELSE has_table_privilege('bo_store_documents','INSERT')
        AND has_table_privilege('bo_store_documents','UPDATE')
        AND has_table_privilege('bo_store_document_lines','INSERT')
        AND has_table_privilege('bo_store_document_lines','DELETE')
        AND has_table_privilege('bo_store_document_numbers','INSERT')
        AND has_table_privilege('bo_store_document_numbers','UPDATE') END ok`,
  );
  return r.rows[0]?.ok === true;
}

// ----------------------------------------------------------------------------- replay ----

export type ReplayLine = {
  line_no: number;
  item_id: string;
  /** Scaled by 1e9. */
  amount: bigint;
  sum_minor: bigint | null;
  actual_amount: bigint | null;
  direction: 'in' | 'out' | null;
};
export type ReplayDocument = {
  id: string;
  document_type: StoreDocumentType;
  /** Epoch ms of date_at, then of created_at: the order of posting. */
  at: number;
  created: number;
  store_id: string;
  store_to_id: string | null;
  lines: ReplayLine[];
};
export type LineResult = {
  /** Cost of the line in tiyn (absolute), null where the line carries its own money. */
  cost_minor: bigint | null;
  /** Inventory: the book amount at the document's moment (scaled). */
  book_amount: bigint | null;
};
type Position = { qty: bigint; value: bigint; lastQty: bigint; lastValue: bigint };

/** a × b / c rounded half up (c > 0; a, b may be negative). */
export function mulDivRound(a: bigint, b: bigint, c: bigint): bigint {
  const n = a * b;
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const q = (abs * 2n + c) / (2n * c);
  return neg ? -q : q;
}
const order = (a: ReplayDocument, b: ReplayDocument) =>
  a.at - b.at || a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Replays the posted documents (any order; sorted here) and returns the positions store × item
 * after them and the computed result of every line of every document.
 */
export function replayStock(documents: ReplayDocument[]) {
  const positions = new Map<string, Position>();
  const results = new Map<string, LineResult[]>();
  const key = (store: string, item: string) => `${store}|${item}`;
  const pos = (store: string, item: string) => {
    const k = key(store, item);
    let p = positions.get(k);
    if (!p) {
      p = { qty: 0n, value: 0n, lastQty: 0n, lastValue: 0n };
      positions.set(k, p);
    }
    return p;
  };
  /** The cost of `amount` at the average of the position (module comment). */
  const costOf = (p: Position, amount: bigint) => {
    if (p.qty > 0n) return mulDivRound(p.value, amount, p.qty);
    if (p.lastQty > 0n) return mulDivRound(p.lastValue, amount, p.lastQty);
    return 0n;
  };
  const remember = (p: Position) => {
    if (p.qty > 0n && p.value >= 0n) {
      p.lastQty = p.qty;
      p.lastValue = p.value;
    }
  };
  const take = (store: string, item: string, amount: bigint) => {
    const p = pos(store, item);
    const cost = costOf(p, amount);
    p.qty -= amount;
    p.value = p.qty === 0n ? 0n : p.value - cost;
    remember(p);
    return cost;
  };
  const put = (store: string, item: string, amount: bigint, value: bigint) => {
    const p = pos(store, item);
    p.qty += amount;
    p.value = p.qty === 0n ? 0n : p.value + value;
    remember(p);
  };
  for (const d of [...documents].sort(order)) {
    const out: LineResult[] = [];
    if (d.document_type === 'incoming_invoice') {
      for (const l of d.lines) {
        put(d.store_id, l.item_id, l.amount, l.sum_minor ?? 0n);
        out.push({ cost_minor: null, book_amount: null });
      }
    } else if (
      d.document_type === 'outgoing_invoice' ||
      d.document_type === 'writeoff' ||
      d.document_type === 'sales'
    ) {
      for (const l of d.lines)
        out.push({ cost_minor: take(d.store_id, l.item_id, l.amount), book_amount: null });
    } else if (d.document_type === 'internal_transfer') {
      for (const l of d.lines) {
        const cost = take(d.store_id, l.item_id, l.amount);
        put(d.store_to_id!, l.item_id, l.amount, cost);
        out.push({ cost_minor: cost, book_amount: null });
      }
    } else if (d.document_type === 'processing') {
      const costs = new Map<number, bigint>();
      let total = 0n;
      for (const l of d.lines)
        if (l.direction === 'out') {
          const cost = take(d.store_id, l.item_id, l.amount);
          costs.set(l.line_no, cost);
          total += cost;
        }
      const ins = d.lines.filter((l) => l.direction === 'in');
      const amountIn = ins.reduce((s, l) => s + l.amount, 0n);
      let left = total;
      ins.forEach((l, i) => {
        const share =
          i === ins.length - 1 ? left : amountIn > 0n ? mulDivRound(total, l.amount, amountIn) : 0n;
        left -= share;
        costs.set(l.line_no, share);
        put(d.store_id, l.item_id, l.amount, share);
      });
      for (const l of d.lines)
        out.push({ cost_minor: costs.get(l.line_no) ?? 0n, book_amount: null });
    } else {
      // inventory
      for (const l of d.lines) {
        const p = pos(d.store_id, l.item_id);
        const book = p.qty;
        const actual = l.actual_amount ?? 0n;
        const diff = actual - book;
        let cost = 0n;
        if (diff > 0n) {
          cost = costOf(p, diff);
          put(d.store_id, l.item_id, diff, cost);
        } else if (diff < 0n) cost = take(d.store_id, l.item_id, -diff);
        out.push({ cost_minor: cost, book_amount: book });
      }
    }
    results.set(d.id, out);
  }
  return { positions, results };
}

// ------------------------------------------------------------------------------- reads ----

const Day = z.iso.date();
const Moment = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
export const StoreQuery = z.discriminatedUnion('store', [
  z.strictObject({ store: z.literal('stores') }),
  z.strictObject({ store: z.literal('balances'), at: Moment.optional() }),
  z.strictObject({
    store: z.literal('documents'),
    from: Day,
    to: Day,
    type: z.enum(STORE_DOCUMENT_TYPES).optional(),
    store_id: z.uuid().optional(),
  }),
  z.strictObject({ store: z.literal('document'), id: z.uuid() }),
]);
/** Is this query of GET .../ops/nomenclature a stock query? */
export const isStoreQuery = (input: unknown) =>
  typeof input === 'object' && input !== null && 'store' in input;

type DocRow = {
  id: string;
  document_type: StoreDocumentType;
  number: string;
  date_at: string;
  date_ms: string;
  created_ms: string;
  status: (typeof STORE_DOCUMENT_STATES)[number];
  store_id: string;
  store_to_id: string | null;
  counteragent: string;
  account: string;
  comment: string;
  revision: number;
  source: 'manager' | 'auto';
  source_day: string | null;
  updated_at: string;
};
type LineRow = {
  document_id: string;
  line_no: number;
  item_id: string;
  amount: string;
  sum_minor: string | null;
  actual_amount: string | null;
  direction: 'in' | 'out' | null;
};
const DOC_COLUMNS = `d.id,d.document_type,d.number,
  to_char(d.date_at AT TIME ZONE 'Asia/Almaty','YYYY-MM-DD"T"HH24:MI') date_at,
  (extract(epoch FROM d.date_at)*1000)::bigint::text date_ms,
  (extract(epoch FROM d.created_at)*1000)::bigint::text created_ms,
  d.status,d.store_id,d.store_to_id,d.counteragent,d.account,d.comment,d.revision,d.source,
  d.source_day::text source_day,
  to_char(d.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') updated_at`;

async function branchOf(db: Db, branch: string) {
  const b = (
    await db.query<{ organization_id: string }>(
      'SELECT organization_id FROM branches WHERE id=$1',
      [branch],
    )
  ).rows[0];
  if (!b) throw new ErrorCode('NOT_FOUND');
  return b.organization_id;
}
async function storesOf(db: Db, branch: string) {
  return (
    await db.query<{ id: string; name: string; is_default: boolean; deleted: boolean }>(
      'SELECT id,name,is_default,deleted FROM bo_stores WHERE branch_id=$1 ORDER BY NOT is_default,name,id',
      [branch],
    )
  ).rows;
}
async function linesOf(db: Db, ids: string[]) {
  if (ids.length === 0) return new Map<string, LineRow[]>();
  const rows = (
    await db.query<LineRow>(
      `SELECT document_id,line_no,item_id,amount::text,sum_minor::text,actual_amount::text,direction
       FROM bo_store_document_lines WHERE document_id=ANY($1::uuid[]) ORDER BY document_id,line_no`,
      [ids],
    )
  ).rows;
  const m = new Map<string, LineRow[]>();
  for (const r of rows) {
    const list = m.get(r.document_id) ?? [];
    list.push(r);
    m.set(r.document_id, list);
  }
  return m;
}
const toReplay = (d: DocRow, lines: LineRow[]): ReplayDocument => ({
  id: d.id,
  document_type: d.document_type,
  at: Number(d.date_ms),
  created: Number(d.created_ms),
  store_id: d.store_id,
  store_to_id: d.store_to_id,
  lines: lines.map((l) => ({
    line_no: l.line_no,
    item_id: l.item_id,
    amount: scaled(l.amount, 9),
    sum_minor: l.sum_minor === null ? null : BigInt(l.sum_minor),
    actual_amount: l.actual_amount === null ? null : scaled(l.actual_amount, 9),
    direction: l.direction,
  })),
});
/** The posted documents of the branch up to `untilMs` (inclusive), ready to replay. */
async function postedUntil(db: Db, branch: string, untilMs: number | null) {
  const docs = (
    await db.query<DocRow>(
      `SELECT ${DOC_COLUMNS} FROM bo_store_documents d
       WHERE d.branch_id=$1 AND d.status='processed'
         AND ($2::bigint IS NULL OR d.date_at<=to_timestamp($2::bigint/1000.0))`,
      [branch, untilMs],
    )
  ).rows;
  const lines = await linesOf(
    db,
    docs.map((d) => d.id),
  );
  return docs.map((d) => toReplay(d, lines.get(d.id) ?? []));
}
type ItemInfo = { num: string; name: string; type: string; unit: string };
async function itemsOf(db: Db, org: string, ids: string[]) {
  if (ids.length === 0) return new Map<string, ItemInfo>();
  const rows = (
    await db.query<ItemInfo & { id: string }>(
      `SELECT i.id,i.num,i.name,i.type,coalesce(u.name,'') unit FROM bo_nomenclature_items i
       LEFT JOIN bo_nomenclature_refs u ON u.organization_id=i.organization_id AND u.kind='unit' AND u.id=i.unit_id
       WHERE i.organization_id=$1 AND i.id=ANY($2::uuid[])`,
      [org, ids],
    )
  ).rows;
  return new Map(rows.map((r) => [r.id, { num: r.num, name: r.name, type: r.type, unit: r.unit }]));
}
/** 'YYYY-MM-DDTHH:mm' of Asia/Almaty → epoch ms (Asia/Almaty has no DST: UTC+5). */
async function momentMs(db: Db, moment: string) {
  const r = await db.query<{ ms: string }>(
    `SELECT (extract(epoch FROM ($1::timestamp AT TIME ZONE 'Asia/Almaty'))*1000)::bigint::text ms`,
    [moment],
  );
  return Number(r.rows[0]!.ms);
}
const nowMoment = (now: Date) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Almaty',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};

/** GET .../ops/nomenclature?store=… (module comment). */
export async function readStore(db: Db, branch: string, input: unknown, now: Date) {
  const q = parse(StoreQuery, input);
  if (!(await storeDocumentsReady(db))) throw new ErrorCode('NOT_READY');
  const org = await branchOf(db, branch);
  const stores = await storesOf(db, branch);
  if (q.store === 'stores') return { stores };
  if (q.store === 'balances') {
    const at = q.at ?? nowMoment(now);
    const until = (await momentMs(db, at)) + 59_999;
    const { positions } = replayStock(await postedUntil(db, branch, until));
    const ids = [...new Set([...positions.keys()].map((k) => k.split('|')[1]!))];
    const items = await itemsOf(db, org, ids);
    const rows = [...positions.entries()]
      .filter(([, p]) => p.qty !== 0n || p.value !== 0n)
      .map(([k, p]) => {
        const [store_id, item_id] = k.split('|') as [string, string];
        const i = items.get(item_id);
        return {
          store_id,
          item_id,
          num: i?.num ?? '',
          name: i?.name ?? '',
          type: i?.type ?? '',
          unit: i?.unit ?? '',
          amount: decimalText(p.qty, 9),
          sum_minor: p.value.toString(),
          avg_cost_minor:
            p.qty > 0n
              ? mulDivRound(p.value, Q, p.qty).toString()
              : p.lastQty > 0n
                ? mulDivRound(p.lastValue, Q, p.lastQty).toString()
                : '0',
        };
      })
      .sort((a, b) => a.store_id.localeCompare(b.store_id) || a.name.localeCompare(b.name, 'ru'));
    return { at, stores, rows };
  }
  if (q.store === 'documents') {
    if (q.to < q.from) throw new ErrorCode('INVALID_REQUEST');
    const days = (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 + 1;
    if (days > STORE_DOCUMENTS_MAX_DAYS) throw new ErrorCode('INVALID_REQUEST');
    const docs = (
      await db.query<DocRow & { lines: string; sum_minor: string | null }>(
        `SELECT ${DOC_COLUMNS},
           (SELECT count(*) FROM bo_store_document_lines l WHERE l.document_id=d.id)::text lines,
           (SELECT sum(l.sum_minor) FROM bo_store_document_lines l WHERE l.document_id=d.id)::text sum_minor
         FROM bo_store_documents d
         WHERE d.branch_id=$1
           AND d.date_at>=($2::date::timestamp AT TIME ZONE 'Asia/Almaty')
           AND d.date_at<(($3::date+1)::timestamp AT TIME ZONE 'Asia/Almaty')
           AND ($4::text IS NULL OR d.document_type=$4)
           AND ($5::uuid IS NULL OR d.store_id=$5 OR d.store_to_id=$5)
         ORDER BY d.date_at DESC,d.created_at DESC,d.id
         LIMIT $6`,
        [branch, q.from, q.to, q.type ?? null, q.store_id ?? null, STORE_DOCUMENTS_LIST_MAX + 1],
      )
    ).rows;
    const truncated = docs.length > STORE_DOCUMENTS_LIST_MAX;
    const shown = docs.slice(0, STORE_DOCUMENTS_LIST_MAX);
    // The money of a document without its own (write-off, transfer…) is its cost: one replay.
    const needCost = shown.some(
      (d) => d.status === 'processed' && d.document_type !== 'incoming_invoice',
    );
    const results = needCost ? replayStock(await postedUntil(db, branch, null)).results : null;
    return {
      stores,
      documents: shown.map((d) => {
        const cost = results?.get(d.id);
        const sum =
          d.document_type === 'incoming_invoice' ||
          (d.document_type === 'outgoing_invoice' && d.sum_minor !== null)
            ? (d.sum_minor ?? '0')
            : cost
              ? cost.reduce((s, r) => s + (r.cost_minor ?? 0n), 0n).toString()
              : null;
        return {
          ...header(d),
          sum_minor: sum,
          lines: Number(d.lines),
        };
      }),
      truncated,
    };
  }
  const d = (
    await db.query<DocRow>(
      `SELECT ${DOC_COLUMNS} FROM bo_store_documents d WHERE d.branch_id=$1 AND d.id=$2`,
      [branch, q.id],
    )
  ).rows[0];
  if (!d) throw new ErrorCode('NOT_FOUND');
  const own = (await linesOf(db, [d.id])).get(d.id) ?? [];
  // A posted document as it was posted; a draft or a deleted one as if it were posted now at its
  // date (what posting it would give).
  const posted = await postedUntil(db, branch, null);
  const docs = d.status === 'processed' ? posted : [...posted, toReplay(d, own)];
  const result = replayStock(docs).results.get(d.id) ?? [];
  const items = await itemsOf(
    db,
    org,
    own.map((l) => l.item_id),
  );
  return {
    stores,
    document: {
      ...header(d),
      lines: own.map((l, i) => {
        const info = items.get(l.item_id);
        const r = result[i];
        return {
          line_no: l.line_no,
          item_id: l.item_id,
          num: info?.num ?? '',
          name: info?.name ?? '',
          type: info?.type ?? '',
          unit: info?.unit ?? '',
          amount: decimalText(scaled(l.amount, 9), 9),
          sum_minor: l.sum_minor,
          actual_amount:
            l.actual_amount === null ? null : decimalText(scaled(l.actual_amount, 9), 9),
          book_amount:
            r?.book_amount === null || r?.book_amount === undefined
              ? null
              : decimalText(r.book_amount, 9),
          direction: l.direction,
          cost_minor:
            r?.cost_minor === null || r?.cost_minor === undefined ? null : r.cost_minor.toString(),
        };
      }),
    },
  };
}
const header = (d: DocRow) => ({
  id: d.id,
  document_type: d.document_type,
  number: d.number,
  date_at: d.date_at,
  status: d.status,
  store_id: d.store_id,
  store_to_id: d.store_to_id,
  counteragent: d.counteragent,
  account: d.account,
  comment: d.comment,
  revision: d.revision,
  source: d.source,
  source_day: d.source_day,
  updated_at: d.updated_at,
});

// ---------------------------------------------------------------------------- commands ----

const Amount = z
  .string()
  .regex(/^\d{1,11}(\.\d{1,9})?$/)
  .refine((v) => scaled(v, 9) > 0n);
const AmountOrZero = z.string().regex(/^\d{1,11}(\.\d{1,9})?$/);
const Line = z.strictObject({
  item_id: z.uuid(),
  amount: AmountOrZero,
  sum_minor: z.int().min(0).max(99_999_999_999_999).nullable(),
  actual_amount: AmountOrZero.nullable(),
  direction: z.enum(['in', 'out']).nullable(),
});
export const StoreDocumentSaveCommand = z
  .strictObject({
    type: z.literal('store_document_save'),
    id: z.uuid(),
    expected_revision: z.int().min(0),
    document_type: z.enum(MANUAL_DOCUMENT_TYPES as unknown as [string, ...string[]]),
    date_at: Moment,
    store_id: z.uuid(),
    store_to_id: z.uuid().nullable(),
    counteragent: z.string().trim().max(200),
    account: z.enum(['', ...WRITEOFF_ACCOUNTS]),
    comment: z.string().trim().max(1000),
    lines: z.array(Line).min(1).max(STORE_DOCUMENT_LINES_MAX),
    post: z.boolean(),
  })
  .superRefine((c, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: 'custom', message });
    const t = c.document_type as StoreDocumentType;
    if ((t === 'internal_transfer') !== (c.store_to_id !== null)) bad('store_to_id');
    if (c.store_to_id !== null && c.store_to_id === c.store_id) bad('store_to_id');
    if ((t === 'writeoff') !== (c.account !== '')) bad('account');
    for (const l of c.lines) {
      if (t === 'inventory') {
        if (l.actual_amount === null || scaled(l.amount, 9) !== 0n) bad('inventory line');
      } else {
        if (l.actual_amount !== null || !Amount.safeParse(l.amount).success) bad('amount');
      }
      if ((t === 'processing') !== (l.direction !== null)) bad('direction');
      if (t === 'incoming_invoice' && l.sum_minor === null) bad('sum_minor');
      if (t !== 'incoming_invoice' && t !== 'outgoing_invoice' && l.sum_minor !== null)
        bad('sum_minor');
    }
    if (
      t === 'processing' &&
      (!c.lines.some((l) => l.direction === 'in') || !c.lines.some((l) => l.direction === 'out'))
    )
      bad('processing');
    if (t === 'inventory' && new Set(c.lines.map((l) => l.item_id)).size !== c.lines.length)
      bad('inventory duplicate');
  });
export const StoreDocumentStateCommand = z.strictObject({
  type: z.literal('store_document_state'),
  id: z.uuid(),
  expected_revision: z.int().min(1),
  state: z.enum(STORE_DOCUMENT_STATES),
});
export type StoreDocumentCommand =
  z.infer<typeof StoreDocumentSaveCommand> | z.infer<typeof StoreDocumentStateCommand>;
export const STORE_DOCUMENT_COMMANDS = ['store_document_save', 'store_document_state'] as const;

/**
 * One stock-document command in the caller's transaction (the shared envelope holds the branch
 * lock, the request id and bo_audit). `canDo` answers the past right of the actor.
 */
export async function storeDocumentCommand(
  db: Db,
  branch: string,
  actor: string,
  c: StoreDocumentCommand,
  now: Date,
  canDo: (permission: 'store_docs.write_past') => boolean,
) {
  const org = await branchOf(db, branch);
  const today = almatyDay(now);
  const past = (moment: string) => moment.slice(0, 10) < today;
  const old = (
    await db.query<DocRow>(
      `SELECT ${DOC_COLUMNS} FROM bo_store_documents d WHERE d.id=$1 AND d.branch_id=$2 FOR UPDATE`,
      [c.id, branch],
    )
  ).rows[0];
  const before = old
    ? {
        ...header(old),
        lines: ((await linesOf(db, [old.id])).get(old.id) ?? []).map((l) => ({
          item_id: l.item_id,
          amount: l.amount,
          sum_minor: l.sum_minor,
          actual_amount: l.actual_amount,
          direction: l.direction,
        })),
      }
    : null;
  if (c.type === 'store_document_state') {
    if (!old) throw new ErrorCode('NOT_FOUND');
    if (old.revision !== c.expected_revision) throw new ErrorCode('CONFLICT');
    if (old.source === 'auto') throw new ErrorCode('INVALID_REQUEST', 'AUTO_DOCUMENT');
    if (old.status === c.state) throw new ErrorCode('CONFLICT');
    // A deleted document comes back as a draft first (iiko: восстановить).
    if (old.status === 'deleted' && c.state === 'processed') throw new ErrorCode('INVALID_REQUEST');
    if (past(old.date_at) && !canDo('store_docs.write_past'))
      throw new ErrorCode('FORBIDDEN', 'STORE_PAST_DATE');
    if (c.state === 'processed')
      await checkLines(
        db,
        org,
        branch,
        old.document_type,
        old.store_id,
        old.store_to_id,
        (await linesOf(db, [old.id])).get(old.id) ?? [],
      );
    const r = (
      await db.query<{ revision: number }>(
        `UPDATE bo_store_documents SET status=$3,revision=revision+1,updated_by=$4,updated_at=clock_timestamp(),
           processed_at=CASE WHEN $3='processed' THEN clock_timestamp() END
         WHERE id=$1 AND branch_id=$2 RETURNING revision`,
        [c.id, branch, c.state, actor],
      )
    ).rows[0]!;
    return {
      result: { id: c.id, number: old.number, status: c.state, revision: r.revision },
      before,
      entity: c.id,
    };
  }
  // store_document_save
  if (old) {
    if (old.revision !== c.expected_revision) throw new ErrorCode('CONFLICT');
    if (old.source === 'auto') throw new ErrorCode('INVALID_REQUEST', 'AUTO_DOCUMENT');
    if (old.document_type !== c.document_type) throw new ErrorCode('INVALID_REQUEST');
    if (old.status === 'deleted') throw new ErrorCode('INVALID_REQUEST', 'DOCUMENT_DELETED');
    if (past(old.date_at) && !canDo('store_docs.write_past'))
      throw new ErrorCode('FORBIDDEN', 'STORE_PAST_DATE');
  } else {
    if (c.expected_revision !== 0) throw new ErrorCode('CONFLICT');
    const taken = await db.query('SELECT 1 FROM bo_store_documents WHERE id=$1', [c.id]);
    if (taken.rows.length > 0) throw new ErrorCode('CONFLICT');
  }
  if (past(c.date_at) && !canDo('store_docs.write_past'))
    throw new ErrorCode('FORBIDDEN', 'STORE_PAST_DATE');
  const lines = c.lines.map((l, i) => ({
    document_id: c.id,
    line_no: i + 1,
    item_id: l.item_id,
    amount: decimalText(scaled(l.amount, 9), 9),
    sum_minor: l.sum_minor === null ? null : String(l.sum_minor),
    actual_amount: l.actual_amount === null ? null : decimalText(scaled(l.actual_amount, 9), 9),
    direction: l.direction,
  }));
  await checkLines(db, org, branch, c.document_type, c.store_id, c.store_to_id, lines);
  const status = c.post ? 'processed' : (old?.status ?? 'new');
  let number = old?.number;
  let revision: number;
  if (!old) {
    number = String(
      (
        await db.query<{ last_number: number }>(
          `INSERT INTO bo_store_document_numbers(branch_id,document_type,last_number) VALUES($1,$2,1)
           ON CONFLICT(branch_id,document_type) DO UPDATE SET last_number=bo_store_document_numbers.last_number+1
           RETURNING last_number`,
          [branch, c.document_type],
        )
      ).rows[0]!.last_number,
    );
    revision = (
      await db.query<{ revision: number }>(
        `INSERT INTO bo_store_documents(id,branch_id,organization_id,document_type,number,date_at,status,
           store_id,store_to_id,counteragent,account,comment,revision,source,created_by,updated_by,processed_at)
         VALUES($1,$2,$3,$4,$5,($6::timestamp AT TIME ZONE 'Asia/Almaty'),$7,$8,$9,$10,$11,$12,1,'manager',$13,$13,
           CASE WHEN $7='processed' THEN clock_timestamp() END)
         RETURNING revision`,
        [
          c.id,
          branch,
          org,
          c.document_type,
          number,
          c.date_at,
          status,
          c.store_id,
          c.store_to_id,
          c.counteragent,
          c.account,
          c.comment,
          actor,
        ],
      )
    ).rows[0]!.revision;
  } else {
    revision = (
      await db.query<{ revision: number }>(
        `UPDATE bo_store_documents SET date_at=($3::timestamp AT TIME ZONE 'Asia/Almaty'),status=$4,store_id=$5,
           store_to_id=$6,counteragent=$7,account=$8,comment=$9,revision=revision+1,updated_by=$10,
           updated_at=clock_timestamp(),
           processed_at=CASE WHEN $4='processed' THEN coalesce(processed_at,clock_timestamp()) END
         WHERE id=$1 AND branch_id=$2 RETURNING revision`,
        [
          c.id,
          branch,
          c.date_at,
          status,
          c.store_id,
          c.store_to_id,
          c.counteragent,
          c.account,
          c.comment,
          actor,
        ],
      )
    ).rows[0]!.revision;
    await db.query('DELETE FROM bo_store_document_lines WHERE document_id=$1', [c.id]);
  }
  await db.query(
    `INSERT INTO bo_store_document_lines(document_id,line_no,organization_id,item_id,amount,sum_minor,actual_amount,direction)
     SELECT $1,l.line_no,$2,l.item_id,l.amount,l.sum_minor,l.actual_amount,l.direction
     FROM jsonb_to_recordset($3::jsonb) AS l(line_no int,item_id uuid,amount numeric,sum_minor bigint,
       actual_amount numeric,direction text)`,
    [c.id, org, JSON.stringify(lines)],
  );
  return {
    result: { id: c.id, number: number!, status, revision },
    before,
    entity: c.id,
  };
}

/** The stores belong to the branch and are live; every item is a live stock item. */
async function checkLines(
  db: Db,
  org: string,
  branch: string,
  type: string,
  store: string,
  storeTo: string | null,
  lines: { item_id: string }[],
) {
  const stores = (
    await db.query<{ id: string }>(
      'SELECT id FROM bo_stores WHERE branch_id=$1 AND NOT deleted AND id=ANY($2::uuid[])',
      [branch, storeTo ? [store, storeTo] : [store]],
    )
  ).rows;
  if (stores.length !== (storeTo ? 2 : 1)) throw new ErrorCode('INVALID_REQUEST', 'STORE_UNKNOWN');
  const ids = [...new Set(lines.map((l) => l.item_id))];
  const items = (
    await db.query<{ id: string; type: string; deleted: boolean }>(
      'SELECT id,type,deleted FROM bo_nomenclature_items WHERE organization_id=$1 AND id=ANY($2::uuid[])',
      [org, ids],
    )
  ).rows;
  if (
    items.length !== ids.length ||
    items.some((i) => i.deleted || !STOCK_ITEM_TYPES.includes(i.type))
  )
    throw new ErrorCode('INVALID_REQUEST', type === 'inventory' ? 'ITEM_UNKNOWN' : 'ITEM_UNKNOWN');
}
