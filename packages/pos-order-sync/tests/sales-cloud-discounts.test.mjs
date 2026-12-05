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
} from './sales-cloud-fixture.mjs';

// «Скидки на кассе» (cloud 094, edge 032; docs/operations/backoffice-pos-discounts.md): the cloud
// receiver of posSales stores the discounts a cashier sale applied. Synthetic data only.
const DISCOUNT = '10000000-0000-4000-8000-000000000a01';
const SECOND = '10000000-0000-4000-8000-000000000a02';

/** A fresh cash sale of 3 500 ₸ with 350 ₸ (10 %) and 200 ₸ (cashier) off its only line. */
function discountedSale(branch, sequence) {
  return vectorEvent('sale_cash_with_change', branch, (payload, event) => {
    event.event_id = randomUUID();
    event.sequence = String(sequence);
    payload.order_id = randomUUID();
    payload.quote.quote_id = randomUUID();
    payload.tenders[0].tender_id = randomUUID();
    const q = payload.quote;
    q.lines[0].discount_minor = '55000';
    q.discount_minor = '55000';
    q.total_minor = '295000';
    q.discounts = [
      {
        discount_id: DISCOUNT,
        revision: 2,
        name: 'Синтетическая скидка 10',
        receipt_name: 'Скидка',
        kind: 'percent',
        amount_minor: '35000',
      },
      {
        discount_id: SECOND,
        revision: 1,
        name: 'Синтетическая сумма кассира',
        receipt_name: null,
        kind: 'open_amount',
        amount_minor: '20000',
      },
    ];
    payload.total_minor = '295000';
    payload.tenders[0].amount_minor = '295000';
    payload.change_minor = '205000';
  });
}

test('a sale with discounts: the rows of its discounts add up to its discount', () =>
  withPosSalesDatabases(async (c) => {
    const auth = authFor(c.identity);
    const sale = discountedSale(c.branch, 1);
    const plain = cashSale(c.branch, 2, 2);
    const result = await receivePosSales(c.cloud.pool, auth, { events: [sale, plain] });
    assert.deepEqual(result, { receipts: [posSaleReceiptFor(sale), posSaleReceiptFor(plain)] });
    const stored = (
      await c.cloud.pool.query(
        `SELECT subtotal_minor::text s,discount_minor::text d,total_minor::text t,lines
         FROM cloud_pos_sales WHERE order_id=$1`,
        [sale.payload.order_id],
      )
    ).rows[0];
    assert.deepEqual([stored.s, stored.d, stored.t], ['350000', '55000', '295000']);
    assert.equal(stored.lines[0].discount_minor, '55000');
    const rows = (
      await c.cloud.pool.query(
        `SELECT position,discount_id,revision,name,receipt_name,kind,amount_minor::text amount
         FROM cloud_pos_sale_discounts WHERE sale_id=$1 ORDER BY position`,
        [sale.payload.order_id],
      )
    ).rows;
    assert.deepEqual(rows, [
      {
        position: 1,
        discount_id: DISCOUNT,
        revision: 2,
        name: 'Синтетическая скидка 10',
        receipt_name: 'Скидка',
        kind: 'percent',
        amount: '35000',
      },
      {
        position: 2,
        discount_id: SECOND,
        revision: 1,
        name: 'Синтетическая сумма кассира',
        receipt_name: null,
        kind: 'open_amount',
        amount: '20000',
      },
    ]);
    // A sale without discounts writes none.
    assert.equal(
      (
        await c.cloud.pool.query(
          'SELECT count(*)::int n FROM cloud_pos_sale_discounts WHERE sale_id=$1',
          [plain.payload.order_id],
        )
      ).rows[0].n,
      0,
    );
    // The same events again are duplicates; nothing is written twice.
    assert.deepEqual(await receivePosSales(c.cloud.pool, auth, { events: [sale] }), {
      receipts: [posSaleReceiptFor(sale)],
    });
    assert.equal(
      (await c.cloud.pool.query('SELECT count(*)::int n FROM cloud_pos_sale_discounts')).rows[0].n,
      2,
    );
    // Discounts that do not add up fail the wire model (QuoteSchema): the batch is refused.
    const wrong = discountedSale(c.branch, 3);
    wrong.payload.quote.discounts[1].amount_minor = '10000';
    await assert.rejects(receivePosSales(c.cloud.pool, auth, { events: [wrong] }), {
      code: 'INVALID_REQUEST',
    });

    // The table is immutable and the sum is checked at COMMIT whoever writes.
    await assert.rejects(
      c.cloud.pool.query('UPDATE cloud_pos_sale_discounts SET amount_minor=100 WHERE sale_id=$1', [
        sale.payload.order_id,
      ]),
      { code: '23514' },
    );
    await assert.rejects(
      c.cloud.pool.query('DELETE FROM cloud_pos_sale_discounts WHERE sale_id=$1', [
        sale.payload.order_id,
      ]),
      { code: '23514' },
    );
    const client = await c.cloud.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO cloud_pos_sales(order_id,branch_id,device_id,shift_id,terminal_id,cashier_staff_id,
         display_number,sold_at,business_date,sales_channel,service_mode,revenue_kind,subtotal_minor,
         discount_minor,total_minor,release_id,menu_version,lines,state,last_sequence)
         SELECT $1,branch_id,device_id,shift_id,terminal_id,cashier_staff_id,99,sold_at,business_date,
         sales_channel,service_mode,revenue_kind,subtotal_minor,discount_minor,total_minor,release_id,
         menu_version,lines,'paid',99 FROM cloud_pos_sales WHERE order_id=$2`,
        [randomUUID(), sale.payload.order_id],
      );
      await assert.rejects(client.query('COMMIT'), { code: '23514' });
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }));

test('a cloud without 094 keeps a sale with discounts on the edge, never parks it', async () => {
  const older = await migrationsUpTo('cloud', 92);
  try {
    await withPosSalesDatabases(
      async (c) => {
        const auth = authFor(c.identity);
        const plain = cashSale(c.branch, 1, 1);
        const sale = discountedSale(c.branch, 2);
        const rejected = [];
        const result = await receivePosSales(
          c.cloud.pool,
          auth,
          { events: [plain, sale] },
          { onRejected: (r) => rejected.push(r) },
        );
        // The accepted prefix only: no rejection, the edge sends the sale again later.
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
      },
      { cloudMigrationDirectory: older.directory },
    );
  } finally {
    await older.remove();
  }
});
