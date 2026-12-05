// «Скидки на кассе» on the point (edge 032; docs/operations/backoffice-pos-discounts.md, «Точка
// (edge 032) и касса»): the menu-sync worker applies a settings schema-2 version (pull with
// accepts [1, 2], or without it against a cloud before 093), GET pos/config serves the discounts,
// checkout/quotes prices the chosen ones (steps 1-8, the 'discount' manager approval) and a
// discounted sale, its Webkassa lines, refund, void and every sync stream carry the discounts.
// Synthetic data only.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { transaction } from '@pickchick/database';
import { createEdge } from '@pickchick/edge';
import {
  applyMenu,
  applyRegisterSettings,
  hashJson,
  hashToken,
  provisionDevice,
  publishMenu,
  readActiveRegisterSettings,
  syncRegisterSettingsOnce,
} from '@pickchick/menu-sync';
import {
  approvalSubjectHash,
  createPosSale,
  createQuote,
  fiscalLinesOf,
  fitFiscalLines,
  provisionStaff,
  readPosConfig,
  refundPosSale,
  setOrdering,
  setStaffPin,
  voidPosSale,
} from '@pickchick/local-orders';
import { localUnpaidExecution, provisionFulfillment } from '@pickchick/edge-fulfillment';
import {
  ErrorSchema,
  PosConfigSchema,
  PosPaymentMethodSchema,
  QuoteSchema,
  REGISTER_BUILTIN_REASON_CODES,
} from '@pickchick/contracts';
import { parseEvent, parsePosSaleEvent } from '@pickchick/pos-order-sync';
import { receiveCashierReports } from '../../packages/fulfillment-transport/dist/cashier-reports.js';
import { fixtureMenu } from '@pickchick/test-fixtures';
import { request, running, withSyncDatabases } from '../helpers/sync.mjs';
import { staffAuth, staffHeaders } from '../helpers/orders.mjs';

// Settings schemas 1 and 2 name the eight methods before Wolt (schema 3, edge 034, adds the ninth).
const ALL = PosPaymentMethodSchema.options.filter((code) => code !== 'aggregator_wolt');
const PIN = '2468';
const CASHIER_PIN = '135790';
const MEALS = randomUUID(),
  DRINKS = randomUUID();
const always = { start_at: null, end_at: null, weekdays: [1, 2, 3, 4, 5, 6, 7], hours: [] };
const discount = (name, patch = {}) => ({
  id: randomUUID(),
  revision: 1,
  name,
  receipt_name: null,
  kind: 'percent',
  percent_bp: 1000,
  value_minor: null,
  min_order_minor: null,
  scope: { categories: [], products: [] },
  channels: ['hall', 'yandex_eda', 'glovo'],
  schedule: always,
  requires_manager_pin: false,
  combinable: true,
  ...patch,
});
const D = {
  order10: discount('Десять процентов', { receipt_name: 'Скидка 10%' }),
  drinks: discount('Напитки пополам', {
    percent_bp: 5000,
    scope: { categories: ['drinks'], products: [] },
  }),
  pin: discount('Пятьсот с PIN', {
    kind: 'amount',
    percent_bp: null,
    value_minor: '50000',
    requires_manager_pin: true,
  }),
  open: discount('FreedomSR', { kind: 'open_amount', percent_bp: null, combinable: false }),
  later: discount('Новогодняя', { schedule: { ...always, start_at: '2099-01-01T00:00:00.000Z' } }),
  min: discount('От 10 000', { min_order_minor: '1000000' }),
  glovo: discount('Только Glovo', { channels: ['glovo'] }),
};

function settings(branch, version, discounts) {
  return {
    schema_version: discounts ? 2 : 1,
    settings_id: randomUUID(),
    branch_id: branch,
    version,
    published_at: '2026-12-04T06:00:00.000Z',
    payment_types: ALL.map((code, index) => ({
      code,
      name: `Способ ${index + 1}`,
      enabled: true,
      fiscal_policy: ['cash', 'kaspi_terminal', 'kaspi_manual'].includes(code)
        ? 'manual_webkassa'
        : 'not_required',
      sort: index,
    })),
    removal_reasons: REGISTER_BUILTIN_REASON_CODES.map((code, index) => ({
      code,
      name: `Причина ${index + 1}`,
      writeoff: code !== 'cashier_error',
      active: true,
      sort: index,
    })),
    cash_types: [],
    ...(discounts ? { discounts } : {}),
  };
}
/** Runs `run` with a migration directory of the edge before 034 (the repo files 001-033). */
async function before034(run) {
  const dir = await mkdtemp(join(tmpdir(), 'pickchick-edge-before-034-'));
  try {
    const source = fileURLToPath(new URL('../../db/edge/migrations/', import.meta.url));
    for (const name of await readdir(source))
      if (/^\d{3}_[a-z_]+\.sql$/.test(name) && name < '034')
        await copyFile(join(source, name), join(dir, name));
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const delivery = (value) => ({ settings: value, checksum: hashJson(value) });
const code = (expected) => (error) => error.code === expected;

/** The fixture menu with three dishes in two categories, each with a catalog slug. */
const discountMenu = (ctx) => {
  const base = ctx.menu();
  const dish = (slug, price, category, name) => ({
    product_id: randomUUID(),
    variant_id: randomUUID(),
    category_id: category,
    name: { ru: name, kk: name },
    price_minor: price,
    currency: 'KZT',
    source_id: slug,
  });
  return {
    ...base,
    items: [
      { ...fixtureMenu.items[0], ...dish('pick-meal', '250000', MEALS, 'Пик-обед') },
      dish('fingers', '100000', MEALS, 'Стрипсы'),
      dish('cola', '50000', DRINKS, 'Кола'),
    ],
    categories: [
      { id: MEALS, source_id: 'meals', name: { ru: 'Блюда', kk: 'Тағамдар' }, sort_order: 0 },
      { id: DRINKS, source_id: 'drinks', name: { ru: 'Напитки', kk: 'Сусындар' }, sort_order: 1 },
    ],
  };
};

/** A pos_sale desk (as register-settings-edge.test.mjs) on the discount menu, v1 applied. */
async function desk(run) {
  await withSyncDatabases(async (ctx) => {
    const edge = ctx.edge.pool;
    const menu = discountMenu(ctx);
    await applyMenu(edge, ctx.branch, await publishMenu(ctx.cloud.pool, menu));
    const setup = (role, terminal = randomUUID()) => ({
      staff_id: randomUUID(),
      terminal_id: terminal,
      name: 'Синтетический сотрудник',
      role,
    });
    const cashierSetup = setup('cashier');
    await setStaffPin(
      edge,
      ctx.branch,
      staffAuth(await provisionStaff(edge, ctx.branch, cashierSetup)),
      CASHIER_PIN,
    );
    const cashier = await provisionStaff(edge, ctx.branch, cashierSetup);
    const managerSetup = setup('shift_manager', cashier.terminal_id);
    await setStaffPin(
      edge,
      ctx.branch,
      staffAuth(await provisionStaff(edge, ctx.branch, managerSetup)),
      PIN,
    );
    const manager = await provisionStaff(edge, ctx.branch, managerSetup);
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
        routes: menu.items.map((item) => ({
          productId: item.product_id,
          stationId: prep,
          kind: 'prep',
        })),
      },
    });
    await setOrdering(edge, ctx.branch, staffAuth(manager), randomUUID(), true, {
      expected_version: 1,
    });
    await transaction(edge, async (client) => {
      await client.query(
        `INSERT INTO pos_sales_setting_changes(change_id,branch_id,subject,before,after,actor,reason)
         VALUES($1,$2,'pos_service_mode',$3,$4,'operator','Синтетическое переключение')`,
        [
          randomUUID(),
          ctx.branch,
          { pos_service_mode: 'payment_required' },
          { pos_service_mode: 'pos_sale' },
        ],
      );
      await client.query("UPDATE branch_config SET pos_service_mode='pos_sale' WHERE id=$1", [
        ctx.branch,
      ]);
    });
    assert.equal(
      (await applyRegisterSettings(edge, ctx.branch, delivery(settings(ctx.branch, 1)))).result,
      'applied',
    );
    const shift = randomUUID();
    await edge.query(
      'INSERT INTO local_cash_shifts(id,branch_id,staff_id,terminal_id,opening_cash_minor,sales_mode) VALUES($1,$2,$3,$4,$5,true)',
      [shift, ctx.branch, manager.staff_id, cashier.terminal_id, '500000'],
    );
    await run({
      ...ctx,
      menu,
      cashier,
      manager,
      shift,
      port: localUnpaidExecution({ enabled: true, deviceId: ctx.device }),
    });
  });
}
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
  return approval;
}
const applyV2 = async (ctx, version = 2) =>
  assert.equal(
    (
      await applyRegisterSettings(
        ctx.edge.pool,
        ctx.branch,
        delivery(settings(ctx.branch, version, Object.values(D))),
      )
    ).result,
    'applied',
  );
/** Cart of [item index, quantity] pairs. */
const cart = (ctx, lines, extra = {}) => ({
  release_id: ctx.menu.release_id,
  service_mode: 'takeaway',
  items: lines.map(([index, quantity]) => ({
    variant_id: ctx.menu.items[index].variant_id,
    quantity,
  })),
  ...extra,
});
const quote = (ctx, lines, extra) =>
  createQuote(ctx.edge.pool, ctx.branch, staffAuth(ctx.cashier), cart(ctx, lines, extra));
const sale = (ctx, q) =>
  createPosSale(
    ctx.edge.pool,
    ctx.branch,
    staffAuth(ctx.cashier),
    randomUUID(),
    {
      quote_id: q.quote_id,
      service_mode_confirmed: true,
      order_repeated: true,
      tenders: [{ method: 'cash', amount_minor: q.total_minor }],
      cash_tendered_minor: q.total_minor,
    },
    ctx.port,
  );

test('pos/config: discounts only for a schema-2 version, as PosDiscountSchema', () =>
  desk(async (ctx) => {
    const pool = ctx.edge.pool;
    const v1 = await readPosConfig(pool, ctx.branch, staffAuth(ctx.cashier));
    assert.equal(v1.register_settings.version, 1);
    assert.ok(!('discounts' in v1.register_settings));
    await applyV2(ctx);
    const active = await readActiveRegisterSettings(pool, ctx.branch);
    assert.equal(active.settings.schema_version, 2);
    const config = await readPosConfig(pool, ctx.branch, staffAuth(ctx.cashier));
    assert.deepEqual(PosConfigSchema.parse(config), config);
    assert.equal(config.register_settings.version, 2);
    const listed = config.register_settings.discounts;
    assert.deepEqual(
      listed.map((d) => d.id),
      Object.values(D).map((d) => d.id),
    );
    assert.deepEqual(listed[1], {
      id: D.drinks.id,
      name: D.drinks.name,
      receipt_name: null,
      kind: 'percent',
      percent_bp: 5000,
      value_minor: null,
      min_order_minor: null,
      partial: true,
      channels: D.drinks.channels,
      schedule: always,
      requires_manager_pin: false,
      combinable: true,
    });
    assert.equal(listed[0].partial, false);
    assert.equal(listed[0].receipt_name, 'Скидка 10%');
    // A later schema-1 version takes the discounts away again.
    assert.equal(
      (await applyRegisterSettings(pool, ctx.branch, delivery(settings(ctx.branch, 3)))).result,
      'applied',
    );
    const after = await readPosConfig(pool, ctx.branch, staffAuth(ctx.cashier));
    assert.ok(!('discounts' in after.register_settings));
    await assert.rejects(
      quote(ctx, [[0, 1]], { discounts: [{ discount_id: D.order10.id }] }),
      code('DISCOUNT_UNKNOWN'),
    );
  }));

test('checkout/quotes: a quote without discounts is as before; steps 1-8 with every refusal', () =>
  desk(async (ctx) => {
    const plain = await quote(ctx, [
      [0, 1],
      [2, 2],
    ]);
    assert.deepEqual(Object.keys(plain), [
      'quote_id',
      'branch_id',
      'release_id',
      'menu_version',
      'service_mode',
      'channel',
      'lines',
      'currency',
      'subtotal_minor',
      'discount_minor',
      'total_minor',
      'created_at',
      'expires_at',
    ]);
    assert.equal(plain.discount_minor, '0');
    assert.ok(plain.lines.every((line) => !('discount_minor' in line)));
    // Without a schema-2 version every discount is unknown.
    await assert.rejects(
      quote(ctx, [[0, 1]], { discounts: [{ discount_id: D.order10.id }] }),
      code('DISCOUNT_UNKNOWN'),
    );
    await applyV2(ctx);
    const refuse = (lines, discounts, expected, extra = {}) =>
      assert.rejects(quote(ctx, lines, { discounts, ...extra }), code(expected), expected);
    await refuse([[0, 1]], [{ discount_id: randomUUID() }], 'DISCOUNT_UNKNOWN');
    await refuse([[0, 1]], [{ discount_id: D.later.id }], 'DISCOUNT_NOT_APPLICABLE');
    await refuse([[0, 1]], [{ discount_id: D.glovo.id }], 'DISCOUNT_NOT_APPLICABLE');
    await refuse([[0, 1]], [{ discount_id: D.drinks.id }], 'DISCOUNT_NOT_APPLICABLE');
    await refuse(
      [[0, 1]],
      [{ discount_id: D.open.id, amount_minor: '10000' }, { discount_id: D.order10.id }],
      'DISCOUNT_NOT_COMBINABLE',
    );
    await refuse([[0, 1]], [{ discount_id: D.min.id }], 'DISCOUNT_MIN_ORDER');
    await refuse([[0, 1]], [{ discount_id: D.open.id }], 'DISCOUNT_AMOUNT_INVALID');
    await refuse(
      [[0, 1]],
      [{ discount_id: D.open.id, amount_minor: '250100' }],
      'DISCOUNT_AMOUNT_INVALID',
    );
    // Step 9: nothing left to pay is not a sale (a free order is staff meal or marketing).
    await refuse(
      [[0, 1]],
      [{ discount_id: D.open.id, amount_minor: '250000' }],
      'DISCOUNT_WHOLE_ORDER',
    );
    await refuse(
      [[0, 1]],
      [{ discount_id: D.order10.id, amount_minor: '10000' }],
      'DISCOUNT_AMOUNT_INVALID',
    );
    // An approval without discounts, or the same discount twice, is a malformed request.
    await refuse([[0, 1]], undefined, 'INVALID_REQUEST', {
      approval: { approval_id: randomUUID(), token: 'a'.repeat(64) },
    });
    await refuse(
      [[0, 1]],
      [{ discount_id: D.order10.id }, { discount_id: D.order10.id }],
      'INVALID_REQUEST',
    );
    // The Glovo one prices on the Glovo channel (no Glovo price on these dishes: refused first).
    await refuse([[0, 1]], [{ discount_id: D.glovo.id }], 'CHANNEL_PRICE_UNAVAILABLE', {
      sales_channel: 'glovo',
    });

    // Step 4: the manager approval of action 'discount' on {ids ascending, subtotal}.
    await refuse([[0, 1]], [{ discount_id: D.pin.id }], 'APPROVAL_REQUIRED');
    const ids = [D.pin.id, D.order10.id].map((id) => id.toLowerCase()).sort();
    const wrong = await grantApproval(ctx, 'discount', {
      discount_ids: ids,
      amount_minor: '1',
    });
    await refuse(
      [[0, 1]],
      [{ discount_id: D.order10.id }, { discount_id: D.pin.id }],
      'APPROVAL_INVALID',
      { approval: wrong },
    );
    const right = await grantApproval(ctx, 'discount', {
      discount_ids: ids,
      amount_minor: '250000',
    });
    const approved = await quote(ctx, [[0, 1]], {
      discounts: [{ discount_id: D.order10.id }, { discount_id: D.pin.id }],
      approval: right,
    });
    // 10 % of 2 500 = 250 ₸, then 500 ₸: 750 ₸ off.
    assert.equal(approved.discount_minor, '75000');
    assert.equal(approved.total_minor, '175000');
    assert.deepEqual(
      approved.discounts.map((d) => [d.discount_id, d.amount_minor, d.kind, d.revision]),
      [
        [D.order10.id, '25000', 'percent', 1],
        [D.pin.id, '50000', 'amount', 1],
      ],
    );
    const consumed = (
      await ctx.edge.pool.query(
        'SELECT consumed_command_key FROM local_manager_approvals WHERE id=$1',
        [right.approval_id],
      )
    ).rows[0];
    assert.equal(consumed.consumed_command_key, approved.quote_id);
    // Spent once.
    await refuse(
      [[0, 1]],
      [{ discount_id: D.order10.id }, { discount_id: D.pin.id }],
      'APPROVAL_INVALID',
      { approval: right },
    );
    // A discount without PIN ignores an approval it does not need (nothing is spent).
    const spare = await grantApproval(ctx, 'discount', {
      discount_ids: [D.order10.id],
      amount_minor: '250000',
    });
    await quote(ctx, [[0, 1]], { discounts: [{ discount_id: D.order10.id }], approval: spare });
    assert.equal(
      (
        await ctx.edge.pool.query('SELECT consumed_at FROM local_manager_approvals WHERE id=$1', [
          spare.approval_id,
        ])
      ).rows[0].consumed_at,
      null,
    );
    // The stored quote is the answer.
    const stored = (
      await ctx.edge.pool.query('SELECT snapshot,total_minor FROM checkout_quotes WHERE id=$1', [
        approved.quote_id,
      ])
    ).rows[0];
    assert.deepEqual(QuoteSchema.parse(stored.snapshot), approved);
    assert.equal(String(stored.total_minor), '175000');
  }));

test('a discounted sale: net tenders, Webkassa lines, refund, void and every sync stream', () =>
  desk(async (ctx) => {
    await applyV2(ctx);
    const pool = ctx.edge.pool;
    // Пик-обед 2 500 + 2 × Кола 500 = 3 500 ₸. 10 % of the order (350 ₸: 250 / 100), then 50 % of
    // the drinks (500 ₸ of the 900 ₸ the cola line still holds): 850 ₸ off, 2 650 ₸ to pay.
    const q = await quote(
      ctx,
      [
        [0, 1],
        [2, 2],
      ],
      { discounts: [{ discount_id: D.order10.id }, { discount_id: D.drinks.id }] },
    );
    assert.equal(q.subtotal_minor, '350000');
    assert.equal(q.discount_minor, '85000');
    assert.equal(q.total_minor, '265000');
    assert.deepEqual(
      q.lines.map((line) => line.discount_minor),
      ['25000', '60000'],
    );
    // Tenders are checked against the net total.
    await assert.rejects(
      createPosSale(
        pool,
        ctx.branch,
        staffAuth(ctx.cashier),
        randomUUID(),
        {
          quote_id: q.quote_id,
          service_mode_confirmed: true,
          order_repeated: true,
          tenders: [{ method: 'cash', amount_minor: q.subtotal_minor }],
          cash_tendered_minor: q.subtotal_minor,
        },
        ctx.port,
      ),
      code('TENDER_SUM_MISMATCH'),
    );
    const paid = await sale(ctx, q);
    assert.equal(paid.sale.total_minor, '265000');
    assert.equal(paid.order.snapshot.discounts.length, 2);

    // Webkassa: each line carries its discount; the receipt is the net total.
    const snapshot = (
      await pool.query('SELECT snapshot FROM checkout_quotes WHERE id=$1', [q.quote_id])
    ).rows[0].snapshot;
    const lines = fiscalLinesOf(snapshot, 265000n);
    assert.deepEqual(
      lines.map((l) => [l.quantity, l.unitPriceMinor, l.discountMinor]),
      [
        [1, 250000n, 25000n],
        [2, 50000n, 60000n],
      ],
    );
    const fitted = fitFiscalLines(lines, 100000n);
    assert.equal(
      fitted.reduce((s, l) => s + l.unitPriceMinor * BigInt(l.quantity) - l.discountMinor, 0n),
      100000n,
    );

    // The sale event embeds the discounted quote; the sync model accepts it.
    const outbox = (
      await pool.query(
        `SELECT event_id,branch_id,sequence::text AS sequence,kind,occurred_at,payload
           FROM pos_sale_outbox WHERE kind='sale' ORDER BY sequence`,
      )
    ).rows;
    const saleEvent = parsePosSaleEvent({
      ...outbox.at(-1),
      occurred_at: outbox.at(-1).occurred_at.toISOString(),
    });
    assert.equal(saleEvent.payload.total_minor, '265000');
    assert.equal(saleEvent.payload.quote.discount_minor, '85000');
    assert.deepEqual(saleEvent.payload.quote.discounts, q.discounts);
    assert.deepEqual(
      saleEvent.payload.quote.lines.map((line) => line.discount_minor),
      ['25000', '60000'],
    );

    // The commercial order stream (pos-order-sync) accepts the discounted paid sale.
    const created = (
      await pool.query(
        "SELECT * FROM outbox_events WHERE aggregate_id=$1 AND event_type='order.created'",
        [paid.order.order_id],
      )
    ).rows[0];
    const commercial = parseEvent({
      event_id: created.event_id,
      producer_id: created.producer_id,
      producer_sequence: created.producer_sequence,
      aggregate_type: created.aggregate_type,
      aggregate_id: created.aggregate_id,
      aggregate_version: Number(created.aggregate_version),
      event_type: created.event_type,
      schema_version: created.schema_version,
      branch_id: created.branch_id,
      occurred_at: created.occurred_at.toISOString(),
      correlation_id: created.correlation_id,
      causation_id: created.causation_id,
      payload: created.payload,
    });
    assert.equal(commercial.payload.total_minor, '265000');

    // The cashier report of the order keeps the line discounts; the cloud receiver takes it.
    const reports = (
      await pool.query(
        "SELECT * FROM cashier_report_outbox WHERE kind='order' AND entity_id=$1 ORDER BY sequence",
        [paid.order.order_id],
      )
    ).rows;
    assert.ok(reports.length >= 1);
    for (const report of reports) {
      assert.equal(report.payload.total_minor, '265000');
      assert.deepEqual(
        report.payload.lines.map((line) => line.discount_minor),
        ['25000', '60000'],
      );
    }
    // The cloud receiver takes the whole report stream so far (the shift first).
    const stream = (
      await pool.query('SELECT * FROM cashier_report_outbox ORDER BY sequence LIMIT 25')
    ).rows;
    assert.ok(stream.some((r) => r.event_id === reports[0].event_id));
    await transaction(ctx.cloud.pool, (client) =>
      receiveCashierReports(
        client,
        ctx.branch,
        ctx.device,
        stream.map((r) => ({
          eventId: r.event_id,
          sequence: String(r.sequence),
          kind: r.kind,
          entityId: r.entity_id,
          payload: r.payload,
        })),
      ),
    );
    const cloudOrder = (
      await ctx.cloud.pool.query('SELECT payload FROM cloud_cashier_orders WHERE id=$1', [
        paid.order.order_id,
      ])
    ).rows[0].payload;
    assert.equal(cloudOrder.lines[1].discount_minor, '60000');
    // A plain (undiscounted) order report is exactly as before: no discount_minor keys.
    const plainPaid = await sale(ctx, await quote(ctx, [[1, 1]]));
    const plainReport = (
      await pool.query(
        "SELECT payload FROM cashier_report_outbox WHERE kind='order' AND entity_id=$1 ORDER BY sequence DESC LIMIT 1",
        [plainPaid.order.order_id],
      )
    ).rows[0].payload;
    assert.deepEqual(Object.keys(plainReport.lines[0]).sort(), [
      'name',
      'quantity',
      'total_minor',
      'unit_price_minor',
      'variant_id',
    ]);

    // Refund: money from what was paid (at most 2 650 ₸).
    const refundApproval = await grantApproval(ctx, 'refund', {
      order_id: paid.order.order_id,
      amount_minor: '100000',
    });
    const refunded = await refundPosSale(
      pool,
      ctx.branch,
      staffAuth(ctx.cashier),
      randomUUID(),
      paid.order.order_id,
      {
        refund_id: randomUUID(),
        tenders: [{ tender_id: paid.sale.tenders[0].tender_id, amount_minor: '100000' }],
        reason_code: 'quality',
        reason: 'Синтетический возврат',
        approval: refundApproval,
      },
    );
    assert.equal(refunded.refundable_minor, '165000');

    // Void of another discounted sale: the whole net total.
    const second = await sale(
      ctx,
      await quote(ctx, [[1, 3]], { discounts: [{ discount_id: D.order10.id }] }),
    );
    assert.equal(second.sale.total_minor, '270000');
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
          amount_minor: '270000',
        }),
      },
      ctx.port,
    );
    assert.equal(voided.order.state, 'cancelled');
    const cancelled = (
      await pool.query(
        "SELECT payload FROM outbox_events WHERE aggregate_id=$1 AND event_type='order.cancelled'",
        [second.order.order_id],
      )
    ).rows[0];
    assert.equal(cancelled.payload.snapshot.discount_minor, '30000');
  }));

test('HTTP: discount refusals are 409, DISCOUNT_AMOUNT_INVALID is 400', () =>
  desk(async (ctx) => {
    await applyV2(ctx);
    const server = await running(createEdge, {
      ...ctx.edge.config,
      edgeFulfillmentEnabled: true,
      edgeDeviceId: ctx.device,
    });
    try {
      const post = async (discounts) => {
        const response = await request(server.url + '/edge/v1/checkout/quotes', {
          method: 'POST',
          headers: staffHeaders(ctx.cashier),
          body: JSON.stringify(cart(ctx, [[0, 1]], { discounts })),
        });
        return [response.status, await response.json()];
      };
      for (const [discounts, status, expected] of [
        [[{ discount_id: randomUUID() }], 409, 'DISCOUNT_UNKNOWN'],
        [[{ discount_id: D.later.id }], 409, 'DISCOUNT_NOT_APPLICABLE'],
        [[{ discount_id: D.min.id }], 409, 'DISCOUNT_MIN_ORDER'],
        [
          [{ discount_id: D.open.id, amount_minor: '10000' }, { discount_id: D.order10.id }],
          409,
          'DISCOUNT_NOT_COMBINABLE',
        ],
        [[{ discount_id: D.open.id }], 400, 'DISCOUNT_AMOUNT_INVALID'],
      ]) {
        const [actual, body] = await post(discounts);
        assert.equal(actual, status, expected);
        assert.equal(ErrorSchema.parse(body).code, expected);
      }
      const [ok, body] = await post([{ discount_id: D.open.id, amount_minor: '30000' }]);
      assert.ok([200, 201].includes(ok), String(ok));
      assert.equal(QuoteSchema.parse(body).total_minor, '220000');
      const config = await request(server.url + '/edge/v1/pos/config', {
        headers: staffHeaders(ctx.cashier),
      });
      assert.equal(
        PosConfigSchema.parse(await config.json()).register_settings.discounts.length,
        Object.keys(D).length,
      );
    } finally {
      await server.app.close();
    }
  }));

/** A loopback stand-in for the cloud register settings transport. */
async function fakeCloud(handler) {
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      const call = { path: req.url, body: JSON.parse(body || 'null') };
      calls.push(call);
      const [status, answer] = await handler(call);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// The pull of an edge 032/033; edge 034 adds settings schema 3 (Wolt) to accepts.
test('worker: pulls with accepts [1, 2], applies schema 2 and reports its checksum; a cloud before 093 (400) gets a 031 pull', () =>
  before034((edgeMigrationDirectory) =>
    withSyncDatabases(
      async (c) => {
        const identity = await provisionDevice(c.cloud.pool, c.device);
        let offered = null,
          strict = false;
        const cloud = await fakeCloud(async ({ path, body }) => {
          if (path === '/internal/v1/edge/register-settings/pull') {
            if (strict && 'accepts' in body) return [400, { code: 'INVALID_REQUEST' }];
            const newer = offered && (body.active?.version ?? 0) < offered.settings.version;
            return [200, { delivery: newer ? offered : null }];
          }
          if (path === '/internal/v1/edge/register-settings/receipt')
            return [200, { settings_id: body.settings_id, recorded: true }];
          return [404, {}];
        });
        try {
          offered = delivery(settings(c.branch, 1, [D.order10, D.open]));
          assert.deepEqual(
            await syncRegisterSettingsOnce(c.edge.pool, c.branch, cloud.url, identity),
            {
              state: 'applied',
              version: 1,
            },
          );
          assert.deepEqual(cloud.calls[0].body, { active: null, accepts: [1, 2] });
          assert.deepEqual(cloud.calls.at(-1).body, {
            settings_id: offered.settings.settings_id,
            branch_id: c.branch,
            version: 1,
            checksum: offered.checksum,
            result: 'applied',
          });
          const active = await readActiveRegisterSettings(c.edge.pool, c.branch);
          assert.deepEqual(
            active.settings.discounts.map((d) => d.id),
            [D.order10.id, D.open.id],
          );
          // A cloud before 093 refuses the field: the same cycle asks again as a 031 edge.
          strict = true;
          offered = delivery(settings(c.branch, 2));
          const before = cloud.calls.length;
          assert.deepEqual(
            await syncRegisterSettingsOnce(c.edge.pool, c.branch, cloud.url, identity),
            {
              state: 'applied',
              version: 2,
            },
          );
          assert.deepEqual(
            cloud.calls.slice(before, before + 2).map((call) => call.body),
            [
              { active: { settings_id: active.settings_id, version: 1 }, accepts: [1, 2] },
              { active: { settings_id: active.settings_id, version: 1 } },
            ],
          );
          assert.equal(
            (await readActiveRegisterSettings(c.edge.pool, c.branch)).settings.schema_version,
            1,
          );
        } finally {
          await cloud.close();
        }
      },
      { edgeMigrationDirectory },
    ),
  ));
