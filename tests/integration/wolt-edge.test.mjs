import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { transaction } from '@pickchick/database';
import { applyMenu, hashToken, publishMenu } from '@pickchick/menu-sync';
import {
  approvalSubjectHash,
  createPosSale,
  createQuote,
  provisionStaff,
  readPosConfig,
  readShiftReport,
  refundPosSale,
  setOrdering,
  voidPosSale,
} from '@pickchick/local-orders';
import { localUnpaidExecution, provisionFulfillment } from '@pickchick/edge-fulfillment';
import {
  POS_PAYMENT_METHOD_POLICY,
  PosConfigSchema,
  PosPaymentMethodSchema,
  PosShiftReportSchema,
} from '@pickchick/contracts';
import { withSyncDatabases } from '../helpers/sync.mjs';
import { staffAuth } from '../helpers/orders.mjs';

// Wolt on the cashier edge (docs/operations/backoffice-wolt.md, edge 034): the third aggregator,
// exactly like Glovo. The method row arrives disabled; a sale needs it on, the Wolt price of the
// menu and the Wolt order number; a Wolt sale is voided, never refunded; a hall order never takes
// it. An edge before 034 answers pos/config, X and Z as before (eight methods, three channels).
// Synthetic data only: menu, staff and order numbers are made up.
const ALL = PosPaymentMethodSchema.options;
const BEFORE_034 = ALL.filter((code) => code !== 'aggregator_wolt');
const edgeDir = fileURLToPath(new URL('../../db/edge/migrations/', import.meta.url));
const code = (expected) => (error) => error.code === expected;

async function switchMode(pool, branch, from, to) {
  await transaction(pool, async (client) => {
    await client.query(
      `INSERT INTO pos_sales_setting_changes(change_id,branch_id,subject,before,after,actor,reason)
       VALUES($1,$2,'pos_service_mode',$3,$4,'operator','Синтетическое переключение')`,
      [randomUUID(), branch, { pos_service_mode: from }, { pos_service_mode: to }],
    );
    await client.query('UPDATE branch_config SET pos_service_mode=$2 WHERE id=$1', [branch, to]);
  });
}
async function setMethod(pool, branch, method, change) {
  await transaction(pool, async (client) => {
    const old = (
      await client.query(
        'SELECT enabled,fiscal_policy FROM pos_payment_methods WHERE branch_id=$1 AND code=$2 FOR UPDATE',
        [branch, method],
      )
    ).rows[0];
    const next = { ...old, ...change };
    await client.query(
      `INSERT INTO pos_sales_setting_changes(change_id,branch_id,subject,before,after,actor,reason)
       VALUES($1,$2,$3,$4,$5,'operator','Синтетическая настройка')`,
      [randomUUID(), branch, method, old, next],
    );
    await client.query(
      'UPDATE pos_payment_methods SET enabled=$3,fiscal_policy=$4 WHERE branch_id=$1 AND code=$2',
      [branch, method, next.enabled, next.fiscal_policy],
    );
  });
}

/** A burger with Yandex Eda, Glovo and Wolt prices and a hall-only drink. */
function woltMenu(ctx) {
  const base = ctx.menu();
  const burger = {
    ...base.items[0],
    aggregator_prices_minor: { yandex_eda: '399000', glovo: '389000', wolt: '379000' },
  };
  const drink = {
    ...base.items[0],
    product_id: randomUUID(),
    variant_id: randomUUID(),
    name: { ru: 'Синтетический напиток', kk: 'Синтетикалық сусын' },
    price_minor: '125000',
  };
  return { release: { ...base, items: [burger, drink] }, burger, drink };
}

/** A pos_sale desk with `methods` on (aggregator_wolt stays off unless named). */
async function desk(run, { methods = BEFORE_034, edgeMigrationDirectory } = {}) {
  await withSyncDatabases(
    async (ctx) => {
      const edge = ctx.edge.pool;
      const menu = woltMenu(ctx);
      await applyMenu(edge, ctx.branch, await publishMenu(ctx.cloud.pool, menu.release));
      const setup = (role, terminal = randomUUID()) => ({
        staff_id: randomUUID(),
        terminal_id: terminal,
        name: 'Синтетический сотрудник',
        role,
      });
      const cashier = await provisionStaff(edge, ctx.branch, setup('cashier'));
      const manager = await provisionStaff(
        edge,
        ctx.branch,
        setup('shift_manager', cashier.terminal_id),
      );
      const prep = randomUUID(),
        assembly = randomUUID();
      await provisionFulfillment(edge, {
        organizationId: ctx.org,
        branchId: ctx.branch,
        deviceId: ctx.device,
        producerId: randomUUID(),
        stations: [
          { id: prep, kind: 'prep', name: 'Synthetic prep' },
          { id: assembly, kind: 'assembly', name: 'Synthetic assembly' },
        ],
        routing: {
          version: 1,
          assemblyStationId: assembly,
          routes: menu.release.items.map((item) => ({
            productId: item.product_id,
            stationId: prep,
            kind: 'prep',
          })),
        },
      });
      await setOrdering(edge, ctx.branch, staffAuth(manager), randomUUID(), true, {
        expected_version: 1,
      });
      await switchMode(edge, ctx.branch, 'payment_required', 'pos_sale');
      for (const method of methods) await setMethod(edge, ctx.branch, method, { enabled: true });
      const shift = randomUUID();
      await edge.query(
        'INSERT INTO local_cash_shifts(id,branch_id,staff_id,terminal_id,opening_cash_minor,sales_mode) VALUES($1,$2,$3,$4,$5,true)',
        [shift, ctx.branch, manager.staff_id, cashier.terminal_id, '0'],
      );
      await run({
        ...ctx,
        ...menu,
        cashier,
        manager,
        shift,
        port: localUnpaidExecution({ enabled: true, deviceId: ctx.device }),
      });
    },
    edgeMigrationDirectory ? { edgeMigrationDirectory } : {},
  );
}

const quote = (ctx, { channel, items, serviceMode = 'takeaway' } = {}) =>
  createQuote(ctx.edge.pool, ctx.branch, staffAuth(ctx.cashier), {
    release_id: ctx.release.release_id,
    service_mode: serviceMode,
    items: items ?? [{ variant_id: ctx.burger.variant_id, quantity: 1 }],
    ...(channel ? { sales_channel: channel } : {}),
  });
const sale = (q, extra) => ({
  quote_id: q.quote_id,
  service_mode_confirmed: true,
  order_repeated: true,
  ...extra,
});
const sell = (ctx, body) =>
  createPosSale(ctx.edge.pool, ctx.branch, staffAuth(ctx.cashier), randomUUID(), body, ctx.port);
const wolt = (q, ref = 'WO-1001') =>
  sale(q, {
    tenders: [{ method: 'aggregator_wolt', amount_minor: q.total_minor }],
    ...(ref && { external_order_ref: ref }),
  });
async function grantApproval(ctx, action, subject) {
  const approval = { approval_id: randomUUID(), token: randomBytes(32).toString('hex') };
  await ctx.edge.pool.query(
    `INSERT INTO local_manager_approvals(id,branch_id,terminal_id,manager_staff_id,requested_by_staff_id,
     action,subject,subject_hash,token_hash,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp()+interval '120 seconds')`,
    [
      approval.approval_id,
      ctx.branch,
      ctx.cashier.terminal_id,
      ctx.manager.staff_id,
      ctx.cashier.staff_id,
      action,
      subject,
      approvalSubjectHash(action, subject),
      hashToken(approval.token),
    ],
  );
  return { approval_id: approval.approval_id, token: approval.token };
}
const count = async (pool, table) =>
  Number((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count);
const SALE_TABLES = ['local_orders', 'pos_sales', 'pos_sale_tenders', 'fulfillment_reservations'];
const counts = async (pool) =>
  Object.fromEntries(
    await Promise.all(SALE_TABLES.map(async (table) => [table, await count(pool, table)])),
  );
const methodsOf = (rows) =>
  Object.fromEntries(rows.map(({ method, ...row }) => [method, Object.values(row).join('/')]));

test('Wolt on edge 034: disabled by default, its price and number, sale, void but no refund, X', async () => {
  await desk(
    async (ctx) => {
      const pool = ctx.edge.pool;
      // 034 seeded the row off with the policy of Glovo; pos/config lists it and its channel off.
      assert.deepEqual(
        (
          await pool.query(
            "SELECT enabled,requires_approval,allow_in_mix,fiscal_policy FROM pos_payment_methods WHERE branch_id=$1 AND code='aggregator_wolt'",
            [ctx.branch],
          )
        ).rows,
        [
          {
            enabled: false,
            requires_approval: false,
            allow_in_mix: false,
            fiscal_policy: 'not_required',
          },
        ],
      );
      const config = await readPosConfig(pool, ctx.branch, staffAuth(ctx.cashier));
      assert.deepEqual(PosConfigSchema.parse(config), config);
      assert.deepEqual(
        config.methods.map((m) => m.code),
        ALL,
      );
      assert.deepEqual(config.methods.at(-1), {
        code: 'aggregator_wolt',
        enabled: false,
        requires_approval: POS_PAYMENT_METHOD_POLICY.aggregator_wolt.requires_approval,
        allow_in_mix: POS_PAYMENT_METHOD_POLICY.aggregator_wolt.allow_in_mix,
        fiscal_policy: POS_PAYMENT_METHOD_POLICY.aggregator_wolt.fiscal_policy,
      });
      assert.deepEqual(config.channels, [
        { code: 'hall', enabled: true },
        { code: 'yandex_eda', enabled: true },
        { code: 'glovo', enabled: true },
        { code: 'wolt', enabled: false },
      ]);

      // The quote prices the line at the Wolt price; an item without one is not sold in Wolt.
      const q = await quote(ctx, { channel: 'wolt' });
      assert.equal(q.sales_channel, 'wolt');
      assert.equal(q.lines[0].unit_price_minor, '379000');
      assert.equal(q.total_minor, '379000');
      await assert.rejects(
        quote(ctx, { channel: 'wolt', items: [{ variant_id: ctx.drink.variant_id, quantity: 1 }] }),
        code('CHANNEL_PRICE_UNAVAILABLE'),
      );
      await assert.rejects(
        quote(ctx, { channel: 'wolt', serviceMode: 'dine_in' }),
        code('INVALID_REQUEST'),
      );
      // Method off: refused, nothing written.
      const before = await counts(pool);
      await assert.rejects(sell(ctx, wolt(q)), code('METHOD_DISABLED'));
      assert.deepEqual(await counts(pool), before);

      await setMethod(pool, ctx.branch, 'aggregator_wolt', { enabled: true });
      const on = await readPosConfig(pool, ctx.branch, staffAuth(ctx.cashier));
      assert.deepEqual(on.channels.at(-1), { code: 'wolt', enabled: true });
      assert.equal(on.methods.at(-1).enabled, true);
      // The Wolt order number is required; another aggregator's method or a hall order is refused.
      await assert.rejects(sell(ctx, wolt(q, null)), code('EXTERNAL_REF_REQUIRED'));
      for (const tenders of [
        [{ method: 'aggregator_glovo', amount_minor: q.total_minor }],
        [{ method: 'cash', amount_minor: q.total_minor }],
      ])
        await assert.rejects(
          sell(ctx, sale(q, { tenders, external_order_ref: 'WO-1' })),
          code('INVALID_REQUEST'),
        );
      const hall = await quote(ctx);
      await assert.rejects(sell(ctx, wolt(hall, 'WO-2')), code('INVALID_REQUEST'));
      const glovoQuote = await quote(ctx, { channel: 'glovo' });
      await assert.rejects(sell(ctx, wolt(glovoQuote, 'WO-3')), code('INVALID_REQUEST'));
      assert.deepEqual(await counts(pool), before);

      const paid = await sell(ctx, wolt(q, 'wo-777-abc'));
      assert.equal(paid.sale.sales_channel, 'wolt');
      assert.equal(paid.sale.pickup, 'delivery_handover');
      assert.equal(paid.sale.external_order_ref, 'WO-777-ABC');
      assert.equal(paid.sale.service_mode, 'takeaway');
      assert.equal(paid.sale.tenders[0].method, 'aggregator_wolt');
      assert.equal(paid.sale.tenders[0].confirmation, 'aggregator_attested');
      assert.equal(paid.sale.fiscal[0].state, 'not_required');
      const kitchen = (
        await pool.query('SELECT snapshot FROM fulfillment_reservations WHERE order_id=$1', [
          paid.order.order_id,
        ])
      ).rows[0].snapshot;
      assert.deepEqual(kitchen.delivery, { provider: 'wolt', externalNumber: 'WO-777-ABC' });
      // Unique per channel: again in Wolt refused, the same number in Glovo is another order.
      await assert.rejects(
        sell(ctx, wolt(await quote(ctx, { channel: 'wolt' }), 'WO-777-ABC')),
        code('EXTERNAL_REF_DUPLICATE'),
      );
      const glovo = await sell(
        ctx,
        sale(glovoQuote, {
          tenders: [{ method: 'aggregator_glovo', amount_minor: glovoQuote.total_minor }],
          external_order_ref: 'WO-777-ABC',
        }),
      );
      assert.equal(glovo.sale.sales_channel, 'glovo');

      // A Wolt sale is not refunded (the platform returns the money), but it is voided.
      const refundAmount = '100';
      await assert.rejects(
        refundPosSale(pool, ctx.branch, staffAuth(ctx.cashier), randomUUID(), paid.order.order_id, {
          refund_id: randomUUID(),
          tenders: [{ tender_id: paid.sale.tenders[0].tender_id, amount_minor: refundAmount }],
          reason_code: 'quality',
          reason: 'Синтетический возврат',
          approval: await grantApproval(ctx, 'refund', {
            order_id: paid.order.order_id,
            amount_minor: refundAmount,
          }),
        }),
        code('REFUND_NOT_SUPPORTED'),
      );
      const second = await sell(ctx, wolt(await quote(ctx, { channel: 'wolt' }), 'WO-778'));
      const voided = await voidPosSale(
        pool,
        ctx.branch,
        staffAuth(ctx.cashier),
        randomUUID(),
        second.order.order_id,
        {
          expected_version: second.order.version,
          reason_code: 'cashier_error',
          reason: 'Синтетическая отмена',
          fiscal_sale_issued: false,
          approval: await grantApproval(ctx, 'void', {
            order_id: second.order.order_id,
            amount_minor: second.sale.total_minor,
          }),
        },
        ctx.port,
      );
      assert.equal(voided.order.state, 'cancelled');

      // X: the nine methods and four channels; the void comes back as a Wolt refund, as for Glovo.
      const x = await readShiftReport(pool, ctx.branch, staffAuth(ctx.manager), ctx.shift, 'x');
      assert.deepEqual(PosShiftReportSchema.parse(x), x);
      assert.deepEqual(Object.keys(methodsOf(x.methods)), ALL);
      assert.equal(methodsOf(x.methods).aggregator_wolt, '758000/379000/2');
      assert.deepEqual(
        x.channels.map((row) => row.sales_channel),
        ['hall', 'yandex_eda', 'glovo', 'wolt'],
      );
      assert.deepEqual(x.channels.at(-1), {
        sales_channel: 'wolt',
        total_minor: '758000',
        count: 2,
      });
    },
    { methods: BEFORE_034 },
  );
});

test('Wolt before edge 034: pos/config and X as before (eight methods, three channels), a Wolt sale refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wolt-edge-'));
  try {
    const before034 = join(root, 'edge');
    await mkdir(before034);
    for (const file of await readdir(edgeDir))
      if (/^\d{3}_[a-z_]+\.sql$/.test(file) && file < '034')
        await copyFile(join(edgeDir, file), join(before034, file));
    await desk(
      async (ctx) => {
        const pool = ctx.edge.pool;
        assert.equal(
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM pos_payment_methods WHERE code='aggregator_wolt'",
            )
          ).rows[0].n,
          0,
        );
        const config = await readPosConfig(pool, ctx.branch, staffAuth(ctx.cashier));
        assert.deepEqual(
          config.methods.map((m) => m.code),
          BEFORE_034,
        );
        assert.deepEqual(
          config.channels.map((c) => c.code),
          ['hall', 'yandex_eda', 'glovo'],
        );
        // No method row: a Wolt sale is refused like a disabled method; the DB has no Wolt.
        const q = await quote(ctx, { channel: 'wolt' });
        await assert.rejects(sell(ctx, wolt(q)), code('METHOD_DISABLED'));
        assert.equal(await count(pool, 'pos_sales'), 0);
        const x = await readShiftReport(pool, ctx.branch, staffAuth(ctx.manager), ctx.shift, 'x');
        assert.deepEqual(
          x.methods.map((row) => row.method),
          BEFORE_034,
        );
        assert.deepEqual(
          x.channels.map((row) => row.sales_channel),
          ['hall', 'yandex_eda', 'glovo'],
        );
      },
      { edgeMigrationDirectory: before034 },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
