import type { DatabaseClient } from '@pickchick/database';
import {
  replayStock,
  storeGoodsAverageCosts,
  type ReplayDocument,
  type StoreDocumentType,
} from './store-replay.js';

/**
 * Database bridge from «Склад как в iiko» (cloud 090/091) to ОПУ (`expenses.ts`) and live
 * nomenclature costing (`nomenclature.ts`). Keeps every valuation aligned with `replayStock`
 * while degrading cleanly when 090 is not installed or not granted to the current DB role.
 */
type Db = Pick<DatabaseClient, 'query'>;

const STORE_COGS_RELATIONS = ['bo_store_documents', 'bo_store_document_lines'] as const;
const STORE_PRICE_RELATIONS = [
  'bo_stores',
  'bo_store_documents',
  'bo_store_document_lines',
] as const;

type PostedDocRow = {
  id: string;
  branch_id: string;
  document_type: StoreDocumentType;
  date_ms: string;
  created_ms: string;
  store_id: string;
  store_to_id: string | null;
  source_day: string | null;
};

type PostedLineRow = {
  document_id: string;
  line_no: number;
  item_id: string;
  amount: string;
  sum_minor: string | null;
  actual_amount: string | null;
  direction: 'in' | 'out' | null;
};

function scaled9(value: string): bigint {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!m) throw new Error('Invalid decimal');
  const fraction = (m[3] ?? '').replace(/0+$/, '');
  if (fraction.length > 9) throw new Error('Decimal exceeds its scale');
  const n = BigInt(m[2]!) * 1_000_000_000n + BigInt(fraction.padEnd(9, '0') || '0');
  return m[1] === '-' ? -n : n;
}

async function relationsReadable(db: Db, tables: readonly string[]): Promise<boolean> {
  const r = await db.query<{ ok: boolean }>(
    `SELECT bool_and(CASE WHEN to_regclass(t) IS NULL THEN false
       ELSE has_table_privilege(t,'SELECT') END) ok
     FROM unnest($1::text[]) t`,
    [[...tables]],
  );
  return r.rows[0]?.ok === true;
}

export const storeCogsReadable = (db: Db) => relationsReadable(db, STORE_COGS_RELATIONS);

async function loadPostedLines(db: Db, docIds: string[]): Promise<Map<string, PostedLineRow[]>> {
  const out = new Map<string, PostedLineRow[]>();
  if (docIds.length === 0) return out;
  const rows = (
    await db.query<PostedLineRow>(
      `SELECT document_id,line_no,item_id,amount::text,sum_minor::text,actual_amount::text,direction
       FROM bo_store_document_lines
       WHERE document_id=ANY($1::uuid[])
       ORDER BY document_id,line_no`,
      [docIds],
    )
  ).rows;
  for (const row of rows) {
    const list = out.get(row.document_id) ?? [];
    list.push(row);
    out.set(row.document_id, list);
  }
  return out;
}

function toReplayDoc(d: PostedDocRow, lines: PostedLineRow[]): ReplayDocument {
  return {
    id: d.id,
    document_type: d.document_type,
    at: Number(d.date_ms),
    created: Number(d.created_ms),
    store_id: d.store_id,
    store_to_id: d.store_to_id,
    lines: lines.map((l) => ({
      line_no: l.line_no,
      item_id: l.item_id,
      amount: scaled9(l.amount),
      sum_minor: l.sum_minor === null ? null : BigInt(l.sum_minor),
      actual_amount: l.actual_amount === null ? null : scaled9(l.actual_amount),
      direction: l.direction,
    })),
  };
}

/**
 * Daily COGS (whole tiyn) from posted automatic realization acts (`document_type='sales'`) of 090
 * for `[start, end]` (inclusive, Asia/Almaty). Only `sales` acts are included; write-offs such as
 * staff meals or marketing are separate expense accounts and are not counted as sales COGS.
 */
export async function readStoreSalesCogsByDay(
  db: Db,
  branches: string[],
  start: string,
  end: string,
): Promise<Map<string, Map<string, bigint>>> {
  const out = new Map<string, Map<string, bigint>>();
  if (branches.length === 0 || !(await storeCogsReadable(db))) return out;
  const active = (
    await db.query<{ branch_id: string }>(
      `SELECT DISTINCT branch_id
       FROM bo_store_documents
       WHERE branch_id=ANY($1::uuid[])
         AND document_type='sales'
         AND status='processed'
         AND source_day BETWEEN $2::date AND $3::date`,
      [branches, start, end],
    )
  ).rows.map((r) => r.branch_id);
  if (active.length === 0) return out;
  const docs = (
    await db.query<PostedDocRow>(
      `SELECT d.id,d.branch_id,d.document_type,
         (extract(epoch FROM d.date_at)*1000)::bigint::text date_ms,
         (extract(epoch FROM d.created_at)*1000)::bigint::text created_ms,
         d.store_id,d.store_to_id,d.source_day::text source_day
       FROM bo_store_documents d
       WHERE d.branch_id=ANY($1::uuid[])
         AND d.status='processed'
         AND d.date_at<(($2::date+1)::timestamp AT TIME ZONE 'Asia/Almaty')`,
      [active, end],
    )
  ).rows;
  const lines = await loadPostedLines(
    db,
    docs.map((d) => d.id),
  );
  const byBranch = new Map<string, PostedDocRow[]>();
  for (const d of docs) {
    const list = byBranch.get(d.branch_id) ?? [];
    list.push(d);
    byBranch.set(d.branch_id, list);
  }
  for (const [branchId, branchDocs] of byBranch) {
    const { results } = replayStock(branchDocs.map((d) => toReplayDoc(d, lines.get(d.id) ?? [])));
    const days = new Map<string, bigint>();
    for (const d of branchDocs) {
      if (d.document_type !== 'sales') continue;
      if (d.source_day === null || d.source_day < start || d.source_day > end) continue;
      const docCost = (results.get(d.id) ?? []).reduce((s, r) => s + (r.cost_minor ?? 0n), 0n);
      days.set(d.source_day, (days.get(d.source_day) ?? 0n) + docCost);
    }
    if (days.size > 0) out.set(branchId, days);
  }
  return out;
}

/**
 * Live weighted average cost prices (micro-tiyn per main unit) from posted 090 store documents of
 * `branch` as of the end of `date` (Asia/Almaty). Returns an empty map when 090 is unavailable or
 * has no posted documents up to `date`.
 */
export async function readStoreGoodsCostPrices(
  db: Db,
  branch: string,
  date: string,
): Promise<Map<string, bigint>> {
  if (!(await relationsReadable(db, STORE_PRICE_RELATIONS))) return new Map();
  const has = (
    await db.query<{ ok: boolean }>(
      `SELECT EXISTS(
         SELECT 1 FROM bo_store_documents
         WHERE branch_id=$1
           AND status='processed'
           AND date_at<(($2::date+1)::timestamp AT TIME ZONE 'Asia/Almaty')
       ) ok`,
      [branch, date],
    )
  ).rows[0]?.ok;
  if (!has) return new Map();
  const defaultStoreId =
    (
      await db.query<{ id: string }>(
        `SELECT id FROM bo_stores
         WHERE branch_id=$1 AND is_default AND NOT deleted
         LIMIT 1`,
        [branch],
      )
    ).rows[0]?.id ?? null;
  const docs = (
    await db.query<PostedDocRow>(
      `SELECT d.id,d.branch_id,d.document_type,
         (extract(epoch FROM d.date_at)*1000)::bigint::text date_ms,
         (extract(epoch FROM d.created_at)*1000)::bigint::text created_ms,
         d.store_id,d.store_to_id,d.source_day::text source_day
       FROM bo_store_documents d
       WHERE d.branch_id=$1
         AND d.status='processed'
         AND d.date_at<(($2::date+1)::timestamp AT TIME ZONE 'Asia/Almaty')`,
      [branch, date],
    )
  ).rows;
  const lines = await loadPostedLines(
    db,
    docs.map((d) => d.id),
  );
  const { positions } = replayStock(docs.map((d) => toReplayDoc(d, lines.get(d.id) ?? [])));
  return storeGoodsAverageCosts(positions, defaultStoreId);
}
