import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { posSaleReceiptFor, receivePosSales } from '../dist/index.js';
import { authFor } from '../../../tests/helpers/sync.mjs';
import {
  cashSale,
  migrationsUpTo,
  vectorEvent,
  withPosSalesDatabases,
  zReportFor,
} from './sales-cloud-fixture.mjs';

// «Wolt на кассе» (cloud 096, edge 034; docs/operations/backoffice-wolt.md): the cloud receiver
// of posSales stores a Wolt sale, its refund and the Z of its shift like Glovo ones; a cloud
// before 096 keeps the Wolt sale on the edge, never parks it. Synthetic data only.
const SHIFT = '10000000-0000-4000-8000-0000000000f2';

/** A fresh Wolt sale of 2 750 ₸ in its own shift: the Glovo vector with channel and method. */
function woltSale(branch, sequence) {
  return vectorEvent('sale_glovo', branch, (p, event) => {
    event.event_id = randomUUID();
    event.sequence = String(sequence);
    p.order_id = randomUUID();
    p.quote.quote_id = randomUUID();
    p.quote.sales_channel = 'wolt';
    p.sales_channel = 'wolt';
    p.external_order_ref = 'WO-SYN-0001';
    p.shift_id = SHIFT;
    p.tenders[0].tender_id = randomUUID();
    p.tenders[0].method = 'aggregator_wolt';
  });
}
/** Wolt cancelled 1 000 ₸ of `sale`: a refund to aggregator_wolt in the same shift. */
function woltRefund(branch, sequence, sale) {
  return vectorEvent('refund_terminal_part', branch, (p, event) => {
    event.event_id = randomUUID();
    event.sequence = String(sequence);
    p.refund_id = randomUUID();
    p.order_id = sale.payload.order_id;
    p.shift_id = SHIFT;
    p.approval_id = randomUUID();
    p.reason_code = 'aggregator_cancelled';
    p.reason = 'Синтетическая отмена Wolt';
    p.tenders = [
      {
        tender_id: sale.payload.tenders[0].tender_id,
        method: 'aggregator_wolt',
        amount_minor: '100000',
      },
    ];
  });
}

test('a Wolt sale, its refund and the Z of its shift (nine methods, four channels) are stored', () =>
  withPosSalesDatabases(async (c) => {
    const auth = authFor(c.identity);
    const sale = woltSale(c.branch, 1);
    const refund = woltRefund(c.branch, 2, sale);
    const z = vectorEvent('shift_report_z', c.branch, (p, event) => {
      event.event_id = randomUUID();
      event.sequence = '3';
      p.shift_id = SHIFT;
      p.report.shift_id = SHIFT;
      p.report.terminal_reported_minor = null;
      p.report.terminal_discrepancy_minor = null;
      p.report.cash_out_minor = '0';
      p.report.counted_cash_minor = '1000000';
      p.report.fiscal = { pending: 0, recorded: 0, not_required: 0 };
      p.report.orders = { count: 1, voided_count: 0 };
    });
    z.payload.report = zReportFor([sale, refund], z.payload.report, {}, { wolt: true });
    assert.deepEqual(
      z.payload.report.methods.map((m) => m.method).filter((m) => m.endsWith('wolt')),
      ['aggregator_wolt'],
    );
    assert.equal(z.payload.report.channels.length, 4);
    const rejected = [];
    const result = await receivePosSales(
      c.cloud.pool,
      auth,
      { events: [sale, refund, z] },
      { onRejected: (r) => rejected.push(r) },
    );
    assert.deepEqual(rejected, []);
    assert.deepEqual(result, {
      receipts: [sale, refund, z].map((event) => posSaleReceiptFor(event)),
    });
    const stored = (
      await c.cloud.pool.query(
        `SELECT s.sales_channel,s.external_order_ref,t.method,rt.method refund_method,
           rt.amount_minor::text refunded
         FROM cloud_pos_sales s JOIN cloud_pos_tenders t USING(order_id)
         JOIN cloud_pos_refund_tenders rt USING(tender_id) WHERE s.order_id=$1`,
        [sale.payload.order_id],
      )
    ).rows;
    assert.deepEqual(stored, [
      {
        sales_channel: 'wolt',
        external_order_ref: 'WO-SYN-0001',
        method: 'aggregator_wolt',
        refund_method: 'aggregator_wolt',
        refunded: '100000',
      },
    ]);
    const report = (
      await c.cloud.pool.query('SELECT report FROM cloud_pos_shift_reports WHERE shift_id=$1', [
        SHIFT,
      ])
    ).rows[0].report;
    assert.deepEqual(
      report.methods.find((m) => m.method === 'aggregator_wolt'),
      { method: 'aggregator_wolt', sales_minor: '275000', refunds_minor: '100000', count: 1 },
    );
    assert.deepEqual(
      report.channels.find((ch) => ch.sales_channel === 'wolt'),
      {
        sales_channel: 'wolt',
        total_minor: '275000',
        count: 1,
      },
    );
    // A repeat is a duplicate, acknowledged again.
    assert.deepEqual(await receivePosSales(c.cloud.pool, auth, { events: [sale, refund, z] }), {
      receipts: [sale, refund, z].map((event) => posSaleReceiptFor(event)),
    });
  }));

test('a cloud before 096 keeps a Wolt sale on the edge, never parks it; other sales go on', async () => {
  const older = await migrationsUpTo('cloud', 95);
  try {
    await withPosSalesDatabases(
      async (c) => {
        const auth = authFor(c.identity);
        const plain = cashSale(c.branch, 1, 1);
        const sale = woltSale(c.branch, 2);
        const rejected = [];
        const result = await receivePosSales(
          c.cloud.pool,
          auth,
          { events: [plain, sale] },
          { onRejected: (r) => rejected.push(r) },
        );
        assert.deepEqual(result, { receipts: [posSaleReceiptFor(plain)] });
        assert.deepEqual(rejected, []);
        assert.equal(
          (
            await c.cloud.pool.query(
              'SELECT count(*)::int n FROM cloud_pos_sales WHERE order_id=$1',
              [sale.payload.order_id],
            )
          ).rows[0].n,
          0,
        );
        assert.deepEqual(await receivePosSales(c.cloud.pool, auth, { events: [sale] }), {
          receipts: [],
        });
        // A Glovo sale is stored as before on that cloud.
        const glovo = vectorEvent('sale_glovo', c.branch, (p, event) => {
          event.sequence = '2';
        });
        assert.deepEqual(await receivePosSales(c.cloud.pool, auth, { events: [glovo] }), {
          receipts: [posSaleReceiptFor(glovo)],
        });
      },
      { cloudMigrationDirectory: older.directory },
    );
  } finally {
    await older.remove();
  }
});
