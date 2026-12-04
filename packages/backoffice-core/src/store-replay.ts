/**
 * Pure replay and average-cost math for «Склад как в iiko» (cloud 090/091).
 *
 * Kept separate from store-documents.ts and nomenclature.ts so expenses.ts, nomenclature.ts and
 * store-documents.ts can share one exact valuation engine without circular imports.
 */
export const STORE_Q = 1_000_000_000n;
const MICRO_TIYN = 1_000_000n;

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

export type StockPosition = {
  qty: bigint;
  value: bigint;
  lastQty: bigint;
  lastValue: bigint;
};

export type MovementDirection = 'in' | 'out' | 'none';

export type ReplayMovementRow = {
  document_id: string;
  document_type: StoreDocumentType;
  at: number;
  line_no: number;
  store_id: string;
  store_to_id: string | null;
  direction: MovementDirection;
  qty_delta: bigint;
  sum_delta_minor: bigint;
  book_amount: bigint | null;
  actual_amount: bigint | null;
  balance_after_qty: bigint;
  balance_after_value: bigint;
  avg_cost_after_minor: bigint;
};

export type BalanceSnapshot = {
  qty: bigint;
  value: bigint;
  avg_cost_minor: bigint;
};

export type ItemMovementsReplay = {
  opening: BalanceSnapshot;
  closing: BalanceSnapshot;
  totals: {
    in_qty: bigint;
    in_sum_minor: bigint;
    out_qty: bigint;
    out_sum_minor: bigint;
  };
  rows: ReplayMovementRow[];
};

/** a × b / c rounded half up (c > 0; a, b may be negative). */
export function mulDivRound(a: bigint, b: bigint, c: bigint): bigint {
  const n = a * b;
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const q = (abs * 2n + c) / (2n * c);
  return neg ? -q : q;
}

/** Average cost per main unit in whole tiyn from a store position. */
export function avgCostMinor(
  p: Pick<StockPosition, 'qty' | 'value' | 'lastQty' | 'lastValue'>,
): bigint {
  if (p.qty > 0n) return mulDivRound(p.value, STORE_Q, p.qty);
  if (p.lastQty > 0n) return mulDivRound(p.lastValue, STORE_Q, p.lastQty);
  return 0n;
}

const order = (a: ReplayDocument, b: ReplayDocument) =>
  a.at - b.at || a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

type StepEvent = {
  doc: ReplayDocument;
  line: ReplayLine;
  store_id: string;
  direction: MovementDirection;
  qty_delta: bigint;
  sum_delta_minor: bigint;
  book_amount: bigint | null;
  actual_amount: bigint | null;
  after: StockPosition;
};

function runReplay(
  documents: ReplayDocument[],
  hooks?: {
    onBeforeDoc?: (doc: ReplayDocument, positions: Map<string, StockPosition>) => void;
    onStep?: (step: StepEvent) => void;
  },
) {
  const positions = new Map<string, StockPosition>();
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
  const snap = (p: StockPosition): StockPosition => ({
    qty: p.qty,
    value: p.value,
    lastQty: p.lastQty,
    lastValue: p.lastValue,
  });
  const costOf = (p: StockPosition, amount: bigint) => {
    if (p.qty > 0n) return mulDivRound(p.value, amount, p.qty);
    if (p.lastQty > 0n) return mulDivRound(p.lastValue, amount, p.lastQty);
    return 0n;
  };
  const remember = (p: StockPosition) => {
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
    return { cost, after: snap(p) };
  };
  const put = (store: string, item: string, amount: bigint, value: bigint) => {
    const p = pos(store, item);
    p.qty += amount;
    p.value = p.qty === 0n ? 0n : p.value + value;
    remember(p);
    return snap(p);
  };
  for (const d of [...documents].sort(order)) {
    hooks?.onBeforeDoc?.(d, positions);
    const out: LineResult[] = [];
    if (d.document_type === 'incoming_invoice') {
      for (const l of d.lines) {
        const value = l.sum_minor ?? 0n;
        const after = put(d.store_id, l.item_id, l.amount, value);
        out.push({ cost_minor: null, book_amount: null });
        hooks?.onStep?.({
          doc: d,
          line: l,
          store_id: d.store_id,
          direction: 'in',
          qty_delta: l.amount,
          sum_delta_minor: value,
          book_amount: null,
          actual_amount: null,
          after,
        });
      }
    } else if (
      d.document_type === 'outgoing_invoice' ||
      d.document_type === 'writeoff' ||
      d.document_type === 'sales'
    ) {
      for (const l of d.lines) {
        const { cost, after } = take(d.store_id, l.item_id, l.amount);
        out.push({ cost_minor: cost, book_amount: null });
        hooks?.onStep?.({
          doc: d,
          line: l,
          store_id: d.store_id,
          direction: 'out',
          qty_delta: -l.amount,
          sum_delta_minor: -cost,
          book_amount: null,
          actual_amount: null,
          after,
        });
      }
    } else if (d.document_type === 'internal_transfer') {
      for (const l of d.lines) {
        const { cost, after: fromAfter } = take(d.store_id, l.item_id, l.amount);
        hooks?.onStep?.({
          doc: d,
          line: l,
          store_id: d.store_id,
          direction: 'out',
          qty_delta: -l.amount,
          sum_delta_minor: -cost,
          book_amount: null,
          actual_amount: null,
          after: fromAfter,
        });
        const toAfter = put(d.store_to_id!, l.item_id, l.amount, cost);
        hooks?.onStep?.({
          doc: d,
          line: l,
          store_id: d.store_to_id!,
          direction: 'in',
          qty_delta: l.amount,
          sum_delta_minor: cost,
          book_amount: null,
          actual_amount: null,
          after: toAfter,
        });
        out.push({ cost_minor: cost, book_amount: null });
      }
    } else if (d.document_type === 'processing') {
      const costs = new Map<number, bigint>();
      let total = 0n;
      for (const l of d.lines)
        if (l.direction === 'out') {
          const { cost, after } = take(d.store_id, l.item_id, l.amount);
          costs.set(l.line_no, cost);
          total += cost;
          hooks?.onStep?.({
            doc: d,
            line: l,
            store_id: d.store_id,
            direction: 'out',
            qty_delta: -l.amount,
            sum_delta_minor: -cost,
            book_amount: null,
            actual_amount: null,
            after,
          });
        }
      const ins = d.lines.filter((l) => l.direction === 'in');
      const amountIn = ins.reduce((s, l) => s + l.amount, 0n);
      let left = total;
      ins.forEach((l, i) => {
        const share =
          i === ins.length - 1 ? left : amountIn > 0n ? mulDivRound(total, l.amount, amountIn) : 0n;
        left -= share;
        costs.set(l.line_no, share);
        const after = put(d.store_id, l.item_id, l.amount, share);
        hooks?.onStep?.({
          doc: d,
          line: l,
          store_id: d.store_id,
          direction: 'in',
          qty_delta: l.amount,
          sum_delta_minor: share,
          book_amount: null,
          actual_amount: null,
          after,
        });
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
        let after: StockPosition;
        let direction: MovementDirection = 'none';
        let sumDelta = 0n;
        if (diff > 0n) {
          cost = costOf(p, diff);
          after = put(d.store_id, l.item_id, diff, cost);
          direction = 'in';
          sumDelta = cost;
        } else if (diff < 0n) {
          const taken = take(d.store_id, l.item_id, -diff);
          cost = taken.cost;
          after = taken.after;
          direction = 'out';
          sumDelta = -cost;
        } else {
          after = snap(p);
        }
        out.push({ cost_minor: cost, book_amount: book });
        hooks?.onStep?.({
          doc: d,
          line: l,
          store_id: d.store_id,
          direction,
          qty_delta: diff,
          sum_delta_minor: sumDelta,
          book_amount: book,
          actual_amount: actual,
          after,
        });
      }
    }
    results.set(d.id, out);
  }
  return { positions, results };
}

/**
 * Replays the posted documents (any order; sorted here) and returns the positions store × item
 * after them and the computed result of every line of every document.
 */
export function replayStock(documents: ReplayDocument[]) {
  return runReplay(documents);
}

/**
 * Weighted average unit cost per item in micro-tiyn per main unit across the branch stores.
 * Uses positive-balance positions first; if an item is at or below zero on every store, falls back
 * to the default store's last known average (or the branch-wide weighted last average). Items with
 * no positive receipt history are omitted so nomenclature keeps its iiko fallback price.
 */
export function storeGoodsAverageCosts(
  positions: Map<string, StockPosition>,
  defaultStoreId?: string | null,
): Map<string, bigint> {
  const byItem = new Map<string, Array<{ storeId: string; p: StockPosition }>>();
  for (const [k, p] of positions) {
    const sep = k.indexOf('|');
    if (sep <= 0) continue;
    const storeId = k.slice(0, sep);
    const itemId = k.slice(sep + 1);
    const list = byItem.get(itemId) ?? [];
    list.push({ storeId, p });
    byItem.set(itemId, list);
  }
  const out = new Map<string, bigint>();
  for (const [itemId, list] of byItem) {
    let posQty = 0n;
    let posValue = 0n;
    for (const { p } of list) {
      if (p.qty > 0n && p.value >= 0n) {
        posQty += p.qty;
        posValue += p.value;
      }
    }
    if (posQty > 0n) {
      out.set(itemId, mulDivRound(posValue * MICRO_TIYN, STORE_Q, posQty));
      continue;
    }
    if (defaultStoreId) {
      const def = list.find((x) => x.storeId === defaultStoreId && x.p.lastQty > 0n);
      if (def) {
        out.set(itemId, mulDivRound(def.p.lastValue * MICRO_TIYN, STORE_Q, def.p.lastQty));
        continue;
      }
    }
    let lastQty = 0n;
    let lastValue = 0n;
    for (const { p } of list) {
      if (p.lastQty > 0n) {
        lastQty += p.lastQty;
        lastValue += p.lastValue;
      }
    }
    if (lastQty > 0n) {
      out.set(itemId, mulDivRound(lastValue * MICRO_TIYN, STORE_Q, lastQty));
    }
  }
  return out;
}

function scopeSnapshot(
  positions: Map<string, StockPosition>,
  itemId: string,
  storeId: string | null | undefined,
): BalanceSnapshot {
  if (storeId) {
    const p = positions.get(`${storeId}|${itemId}`);
    if (!p) return { qty: 0n, value: 0n, avg_cost_minor: 0n };
    return { qty: p.qty, value: p.value, avg_cost_minor: avgCostMinor(p) };
  }
  let qty = 0n;
  let value = 0n;
  let lastQty = 0n;
  let lastValue = 0n;
  for (const [k, p] of positions) {
    if (!k.endsWith(`|${itemId}`)) continue;
    qty += p.qty;
    value += p.value;
    if (p.lastQty > 0n) {
      lastQty += p.lastQty;
      lastValue += p.lastValue;
    }
  }
  return {
    qty,
    value,
    avg_cost_minor: avgCostMinor({ qty, value, lastQty, lastValue }),
  };
}

/**
 * Replays posted documents up to `toMs` and extracts the item movement ledger («Движение товара»)
 * for `[fromMs, toMs]`, optionally filtered to one store.
 */
export function replayItemMovements(
  documents: ReplayDocument[],
  filter: {
    item_id: string;
    store_id?: string | null;
    fromMs: number;
    toMs: number;
  },
): ItemMovementsReplay {
  const upto = documents.filter((d) => d.at <= filter.toMs);
  let opening: BalanceSnapshot | null = null;
  const rows: ReplayMovementRow[] = [];
  let inQty = 0n;
  let inSum = 0n;
  let outQty = 0n;
  let outSum = 0n;
  const { positions } = runReplay(upto, {
    onBeforeDoc: (doc, pos) => {
      if (opening === null && doc.at >= filter.fromMs) {
        opening = scopeSnapshot(pos, filter.item_id, filter.store_id);
      }
    },
    onStep: (step) => {
      if (step.doc.at < filter.fromMs) return;
      if (step.line.item_id !== filter.item_id) return;
      if (filter.store_id && step.store_id !== filter.store_id) return;
      if (step.qty_delta > 0n) {
        inQty += step.qty_delta;
        inSum += step.sum_delta_minor;
      } else if (step.qty_delta < 0n) {
        outQty += -step.qty_delta;
        outSum += -step.sum_delta_minor;
      }
      rows.push({
        document_id: step.doc.id,
        document_type: step.doc.document_type,
        at: step.doc.at,
        line_no: step.line.line_no,
        store_id: step.store_id,
        store_to_id: step.doc.store_to_id,
        direction: step.direction,
        qty_delta: step.qty_delta,
        sum_delta_minor: step.sum_delta_minor,
        book_amount: step.book_amount,
        actual_amount: step.actual_amount,
        balance_after_qty: step.after.qty,
        balance_after_value: step.after.value,
        avg_cost_after_minor: avgCostMinor(step.after),
      });
    },
  });
  const closing = scopeSnapshot(positions, filter.item_id, filter.store_id);
  return {
    opening: opening ?? closing,
    closing,
    totals: {
      in_qty: inQty,
      in_sum_minor: inSum,
      out_qty: outQty,
      out_sum_minor: outSum,
    },
    rows,
  };
}
