import { randomUUID } from 'node:crypto';
import {
  PosQuoteRequestSchema,
  QuoteSchema,
  LocalOrderSchema,
  CreateLocalOrderSchema,
  CancelLocalOrderSchema,
  OrderingCommandSchema,
  OrderingStateSchema,
  StopCommandSchema,
  StopStateSchema,
  MenuSnapshotSchema,
  UuidSchema,
  EventEnvelopeSchema,
  LocalOrderListSchema,
} from '@pickchick/contracts';
import type {
  AggregatorChannel,
  StaffSession,
  LocalOrder,
  Quote,
  MenuSnapshot,
} from '@pickchick/contracts';
import { transaction } from '@pickchick/database';
import type { DatabaseClient, DatabasePool } from '@pickchick/database';
import { menuLineStopIds } from '@pickchick/menu-sync';
import { authenticateStaff, requirePermission, audit } from './staff.js';
import type { StaffAuth } from './staff.js';
import { OrderError } from './errors.js';
import { priceCart } from './pricing.js';
import { command, lockBranch } from './commands.js';
import { requireOpenCashShift, loadCashShift } from './shifts.js';
import { chosenDiscounts, discountApprovalSubject, priceDiscounts } from './discounts.js';
import { consumeApproval } from './approvals.js';
import { runtimeRegisterSettings } from './register-settings.js';

/** Kitchen admission of a cashier order: unpaid service, or a paid POS sale (cutover 5.2). */
export type LocalAdmissionKind = 'unpaid_service' | 'pos_sale';
/** Aggregator sale on the kitchen snapshot (contracts R2, 5.2): the upper-case order number. */
export interface LocalDeliveryRef {
  provider: AggregatorChannel;
  externalNumber: string;
}
/** Trusted in-process kitchen port. It shares the order's PG transaction, never
 * receives client-supplied prices or a paid flag, and must be wired by the host. */
export interface LocalOrderExecutionPort {
  admit(
    client: DatabaseClient,
    order: {
      orderId: string;
      branchId: string;
      quote: Quote;
      /** Absent: unpaid_service, exactly as before the cutover. */
      kind?: LocalAdmissionKind;
      delivery?: LocalDeliveryRef;
    },
    actor: StaffSession,
    commandId: string,
  ): Promise<void>;
  /**
   * Cancels the kitchen admission while every task is still queued (else ORDER_IN_PRODUCTION).
   * `kind` absent: unpaid_service, exactly as before the cutover; 'pos_sale' for a void.
   */
  cancel(
    client: DatabaseClient,
    branchId: string,
    orderId: string,
    actor: StaffSession,
    reason: string,
    kind?: LocalAdmissionKind,
  ): Promise<void>;
}

/** @internal Active edge menu of the branch (shared by orders and POS sales). */
export async function activeMenu(client: DatabaseClient, branchId: string) {
  const result = await client.query(
    `SELECT s.payload FROM active_menu a JOIN menu_snapshots s
    ON s.id = a.release_id AND s.branch_id = a.branch_id WHERE a.branch_id = $1`,
    [branchId],
  );
  if (!result.rows[0]) throw new OrderError('BRANCH_UNAVAILABLE');
  return MenuSnapshotSchema.parse(result.rows[0].payload);
}
/** The variant (base item or modifier option) is sellable in the active edge menu. */
export function menuHasVariant(menu: MenuSnapshot, variantId: string) {
  return menu.items.some(
    (item) =>
      item.variant_id === variantId ||
      item.modifier_groups?.some((g) => g.options.some((o) => o.id === variantId)),
  );
}
/** Active-menu membership for stop commands; a branch without an active menu has no variants. */
export async function activeMenuHasVariant(
  client: DatabaseClient,
  branchId: string,
  variantId: string,
) {
  try {
    return menuHasVariant(await activeMenu(client, branchId), variantId);
  } catch (error) {
    if (error instanceof OrderError && error.code === 'BRANCH_UNAVAILABLE') return false;
    throw error;
  }
}
/** Stop history (edge migration 019) is written only once its table and grants are installed,
 * so a POS stop keeps working during a staged Windows upgrade. */
export async function stopAuditReady(client: DatabaseClient) {
  const table = (
    await client.query<{ ready: boolean }>(
      "SELECT to_regclass('local_stop_events') IS NOT NULL AND EXISTS(SELECT 1 FROM schema_migrations WHERE scope='edge' AND version='019_edge_remote_stops.sql') AS ready",
    )
  ).rows[0]!.ready;
  if (!table) return false;
  return (
    await client.query<{ ready: boolean }>(
      "SELECT has_table_privilege('local_stop_events','INSERT') AND has_column_privilege('local_stops','source','UPDATE') AND has_column_privilege('local_stops','source','INSERT') AS ready",
    )
  ).rows[0]!.ready;
}
/** @internal */
export async function checkStops(client: DatabaseClient, branchId: string, variants: string[]) {
  const stopped = await client.query(
    `SELECT 1 FROM local_stops WHERE branch_id = $1 AND variant_id = ANY($2::uuid[]) AND stopped AND (expires_at IS NULL OR expires_at > clock_timestamp()) AND (expires_shift_id IS NULL OR EXISTS(SELECT 1 FROM local_cash_shifts c WHERE c.id=expires_shift_id AND c.state='open')) LIMIT 1`,
    [branchId, variants],
  );
  if (stopped.rowCount) throw new OrderError('ITEM_STOPPED');
}
/**
 * Stop ids of priced lines in the active menu (combo stop rule, PM decision 1). With the
 * optional combo_component_variant_ids / linked_variant_id fields the fixed components and the
 * products behind chosen options count too; an old menu gives the old ids (item and options).
 */
export function cartStopIds(
  menu: MenuSnapshot,
  lines: readonly {
    variant_id: string;
    modifiers?: readonly { group_id: string; option_id: string }[] | undefined;
  }[],
) {
  const items = new Map(menu.items.map((item) => [item.variant_id, item]));
  return lines.flatMap((line) => {
    const item = items.get(line.variant_id);
    const selections = line.modifiers ?? [];
    return item
      ? menuLineStopIds(item, selections)
      : [line.variant_id, ...selections.map((s) => s.option_id)];
  });
}

/**
 * POST checkout/quotes. The cart may name an aggregator sales_channel (cutover 5.1): only in
 * pos_sale mode, only takeaway, priced by the channel; 'hall' or no field is the hall quote,
 * byte for byte as before. «Скидки на кассе» (edge 032): `discounts` only in pos_sale mode, priced
 * by discounts.ts on the applied register settings; a manager approval of action 'discount' is
 * spent here, in the quote's transaction. Without discounts the quote is byte for byte as before.
 */
export async function createQuote(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  input: unknown,
) {
  const parsed = PosQuoteRequestSchema.safeParse(input);
  if (!parsed.success) throw new OrderError('INVALID_REQUEST');
  const { sales_channel: requested, discounts: choices, approval, ...cart } = parsed.data;
  const channel = requested === 'hall' ? undefined : requested;
  if (channel && cart.service_mode !== 'takeaway') throw new OrderError('INVALID_REQUEST');
  if (approval && !choices) throw new OrderError('INVALID_REQUEST');
  return transaction(pool, async (client) => {
    const actor = await authenticateStaff(client, branchId, auth);
    requirePermission(actor, 'checkout');
    const branch = await lockBranch(client, branchId);
    if (!branch.ordering_enabled) throw new OrderError('BRANCH_UNAVAILABLE');
    if ((channel || choices) && branch.pos_service_mode !== 'pos_sale')
      throw new OrderError('SERVICE_MODE_DISABLED');
    const menu = await activeMenu(client, branchId);
    let pricing: ReturnType<typeof priceCart> & { discounts?: Quote['discounts'] } = priceCart(
      menu,
      cart,
      channel ?? 'hall',
    );
    await checkStops(client, branchId, cartStopIds(menu, cart.items));
    const time = (await client.query('SELECT clock_timestamp() AS time')).rows[0].time as Date;
    const quoteId = randomUUID();
    if (choices) {
      const settings = await runtimeRegisterSettings(client, branchId);
      const chosen = chosenDiscounts(menu, pricing, {
        choices,
        // Schema 2 and every later schema that carries discounts (Wolt schema 3, cloud 096).
        available: settings && 'discounts' in settings ? settings.discounts : null,
        channel: channel ?? 'hall',
        at: time,
      });
      if (chosen.some((discount) => discount.requires_manager_pin))
        await consumeApproval(
          client,
          branchId,
          actor,
          quoteId,
          approval,
          'discount',
          discountApprovalSubject(chosen, pricing.subtotal_minor),
        );
      pricing = { ...pricing, ...priceDiscounts(menu, pricing, chosen, choices) };
      // Nothing left to pay is not a sale: no tender, no fiscal receipt (DISCOUNT_WHOLE_ORDER).
      if (BigInt(pricing.total_minor) === 0n) throw new OrderError('DISCOUNT_WHOLE_ORDER');
    }
    const quote = QuoteSchema.parse({
      quote_id: quoteId,
      branch_id: branchId,
      release_id: menu.release_id,
      menu_version: menu.version,
      service_mode: cart.service_mode,
      channel: 'pos',
      ...(channel ? { sales_channel: channel } : {}),
      ...(cart.details ? { details: cart.details } : {}),
      ...pricing,
      created_at: time.toISOString(),
      expires_at: new Date(time.getTime() + 300000).toISOString(),
    });
    await client.query(
      `INSERT INTO checkout_quotes(id,branch_id,staff_id,terminal_id,release_id,total_minor,snapshot,created_at,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        quote.quote_id,
        branchId,
        actor.staff_id,
        actor.terminal_id,
        quote.release_id,
        quote.total_minor,
        quote,
        quote.created_at,
        quote.expires_at,
      ],
    );
    return quote;
  });
}

/** @internal */
export async function loadOrder(
  client: DatabaseClient,
  branchId: string,
  actor: StaffSession,
  id: string,
): Promise<LocalOrder> {
  const result = await client.query(
    `SELECT o.*,q.staff_id,q.terminal_id,q.snapshot FROM local_orders o
    JOIN checkout_quotes q ON q.id=o.quote_id WHERE o.id=$1 AND o.branch_id=$2`,
    [id, branchId],
  );
  const row = result.rows[0];
  if (!row || (actor.role !== 'shift_manager' && row.terminal_id !== actor.terminal_id))
    throw new OrderError('NOT_FOUND');
  // Both cashier admissions (unpaid service and, cutover, a paid pos_sale) own a kitchen reservation.
  const admitted = row.execution_mode === 'unpaid_service' || row.execution_mode === 'pos_sale';
  const execution = admitted
    ? (
        await client.query(
          "SELECT version,state,display_number FROM fulfillment_reservations WHERE order_id=$1 AND branch_id=$2 AND commercial_owner='edge_pos'",
          [id, branchId],
        )
      ).rows[0]
    : undefined;
  if (admitted && !execution) throw new OrderError('KITCHEN_UNAVAILABLE');
  return LocalOrderSchema.parse({
    ...(execution ? { execution_mode: row.execution_mode, fulfillment: execution } : {}),
    order_id: row.id,
    branch_id: row.branch_id,
    quote_id: row.quote_id,
    version: row.version,
    state: row.state,
    payment_state: row.payment_state,
    fiscal_state: row.fiscal_state,
    fulfillment_state: execution?.state ?? row.fulfillment_state,
    next_action: row.state === 'cancelled' || execution ? 'none' : 'payment_not_available',
    snapshot: row.snapshot,
    created_at: row.created_at.toISOString(),
    cancellation_reason: row.cancellation_reason,
    ...(row.cash_shift_id ? { cash_shift_id: row.cash_shift_id } : {}),
  });
}

/** @internal */
export async function orderEvent(
  client: DatabaseClient,
  order: LocalOrder,
  type: 'order.created' | 'order.cancelled',
) {
  await client.query(
    'INSERT INTO local_order_streams(branch_id,producer_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
    [order.branch_id, randomUUID()],
  );
  const stream = (
    await client.query(
      'UPDATE local_order_streams SET last_sequence=last_sequence+1 WHERE branch_id=$1 RETURNING *',
      [order.branch_id],
    )
  ).rows[0];
  const event = EventEnvelopeSchema.parse({
    event_id: randomUUID(),
    producer_id: stream.producer_id,
    producer_sequence: stream.last_sequence,
    aggregate_type: 'order_commercial',
    aggregate_id: order.order_id,
    aggregate_version: order.version,
    event_type: type,
    schema_version: 1,
    branch_id: order.branch_id,
    occurred_at: new Date().toISOString(),
    correlation_id: order.order_id,
    causation_id: null,
    payload: {
      order_id: order.order_id,
      quote_id: order.quote_id,
      state: order.state,
      payment_state: order.payment_state,
      // Commercial sync preserves the legacy financial projection. The separate
      // edge-owned fulfillment stream carries authoritative kitchen progress.
      fulfillment_state: 'blocked',
      ...(order.execution_mode ? { execution_mode: order.execution_mode } : {}),
      total_minor: order.snapshot.total_minor,
      currency: 'KZT',
      channel: 'pos',
      service_mode: order.snapshot.service_mode,
      snapshot: order.snapshot,
    },
  });
  await client.query(
    `INSERT INTO outbox_events(event_id,producer_id,producer_sequence,branch_id,aggregate_type,aggregate_id,
    aggregate_version,schema_version,event_type,payload,occurred_at,correlation_id,causation_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8,$9,$10,$11,NULL)`,
    [
      event.event_id,
      event.producer_id,
      event.producer_sequence,
      event.branch_id,
      event.aggregate_type,
      event.aggregate_id,
      event.aggregate_version,
      event.event_type,
      event.payload,
      event.occurred_at,
      event.correlation_id,
    ],
  );
}

export async function createLocalOrder(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  key: string,
  input: unknown,
  execution?: LocalOrderExecutionPort,
) {
  const parsed = CreateLocalOrderSchema.safeParse(input);
  if (!parsed.success) throw new OrderError('INVALID_REQUEST');
  return command(
    pool,
    branchId,
    auth,
    'checkout',
    'order.create',
    key,
    parsed.data,
    async (client, actor, branch) => {
      const unpaid = parsed.data.kitchen_admission === 'unpaid';
      // pos_sale (cutover 5.1): orders are created only by POST pos/sales, paid in one step.
      if (
        branch.pos_service_mode === 'pos_sale' ||
        (unpaid && (branch.pos_service_mode !== 'unpaid_service' || !execution)) ||
        (!unpaid && branch.pos_service_mode === 'unpaid_service')
      )
        throw new OrderError('SERVICE_MODE_DISABLED');
      const row = (
        await client.query(
          `SELECT *, expires_at > clock_timestamp() AS valid FROM checkout_quotes
      WHERE id=$1 AND branch_id=$2 AND staff_id=$3 AND terminal_id=$4`,
          [parsed.data.quote_id, branchId, actor.staff_id, actor.terminal_id],
        )
      ).rows[0];
      if (!row) throw new OrderError('NOT_FOUND');
      if ((await client.query('SELECT 1 FROM local_orders WHERE quote_id=$1', [row.id])).rowCount)
        throw new OrderError('CONFLICT');
      if (!row.valid) throw new OrderError('QUOTE_EXPIRED');
      if (!branch.ordering_enabled) throw new OrderError('BRANCH_UNAVAILABLE');
      const menu = await activeMenu(client, branchId);
      if (menu.release_id !== row.release_id) throw new OrderError('MENU_CHANGED');
      const quote = QuoteSchema.parse(row.snapshot);
      // An aggregator quote (left over from pos_sale mode) is priced for a paid sale only.
      if (quote.sales_channel) throw new OrderError('SERVICE_MODE_DISABLED');
      // The quote was priced on this same release (MENU_CHANGED above), so its lines resolve.
      await checkStops(client, branchId, cartStopIds(menu, quote.lines));
      const shift = await requireOpenCashShift(client, branchId, actor);
      const shiftTotal = (
        await client.query(
          'SELECT coalesce(sum(total_minor),0)::text AS total FROM local_orders WHERE cash_shift_id=$1 AND branch_id=$2',
          [shift.id, branchId],
        )
      ).rows[0].total;
      if (BigInt(shiftTotal) + BigInt(quote.total_minor) > 9223372036854775807n)
        throw new OrderError('INVALID_REQUEST');
      const orderId = randomUUID();
      await client.query(
        'INSERT INTO local_orders(id,branch_id,quote_id,total_minor,cash_shift_id,execution_mode) VALUES ($1,$2,$3,$4,$5,$6)',
        [
          orderId,
          branchId,
          quote.quote_id,
          quote.total_minor,
          shift.id,
          unpaid ? 'unpaid_service' : 'payment_required',
        ],
      );
      if (unpaid) await execution!.admit(client, { orderId, branchId, quote }, actor, key);
      const order = await loadOrder(client, branchId, actor, orderId);
      await orderEvent(client, order, 'order.created');
      await audit(client, branchId, actor.staff_id, 'order.created', orderId);
      return order;
    },
  );
}

export function readLocalOrder(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  orderId: string,
) {
  if (!UuidSchema.safeParse(orderId).success) throw new OrderError('INVALID_REQUEST');
  return transaction(pool, async (client) => {
    const actor = await authenticateStaff(client, branchId, auth);
    requirePermission(actor, 'read');
    return loadOrder(client, branchId, actor, orderId);
  });
}

export function cancelLocalOrder(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  key: string,
  orderId: string,
  input: unknown,
  execution?: LocalOrderExecutionPort,
) {
  const parsed = CancelLocalOrderSchema.safeParse(input);
  if (!parsed.success || !UuidSchema.safeParse(orderId).success)
    throw new OrderError('INVALID_REQUEST');
  return command(
    pool,
    branchId,
    auth,
    'checkout',
    'order.cancel',
    key,
    { order_id: orderId, ...parsed.data },
    async (client, actor) => {
      const old = await loadOrder(client, branchId, actor, orderId);
      if (old.version !== parsed.data.expected_version || old.state !== 'awaiting_payment')
        throw new OrderError('CONFLICT');
      if (old.execution_mode === 'unpaid_service') {
        if (!execution) throw new OrderError('KITCHEN_UNAVAILABLE');
        await execution.cancel(client, branchId, orderId, actor, parsed.data.reason);
      }
      await client.query(
        "UPDATE local_orders SET state='cancelled',version=version+1,cancellation_reason=$2 WHERE id=$1",
        [orderId, parsed.data.reason],
      );
      const order = await loadOrder(client, branchId, actor, orderId);
      await orderEvent(client, order, 'order.cancelled');
      await audit(client, branchId, actor.staff_id, 'order.cancelled', orderId);
      return order;
    },
  );
}

export function setOrdering(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  key: string,
  enabled: boolean,
  input: unknown,
) {
  const parsed = OrderingCommandSchema.safeParse(input);
  if (!parsed.success) throw new OrderError('INVALID_REQUEST');
  return command(
    pool,
    branchId,
    auth,
    'manage',
    'ordering.set',
    key,
    { ...parsed.data, enabled },
    async (client, actor, branch) => {
      if (branch.ordering_version !== parsed.data.expected_version)
        throw new OrderError('CONFLICT');
      if (enabled) await activeMenu(client, branchId);
      const result = await client.query(
        `UPDATE branch_config SET ordering_enabled=$2,ordering_version=ordering_version+1
      WHERE id=$1 RETURNING id AS branch_id,ordering_enabled,ordering_version AS version,pos_service_mode`,
        [branchId, enabled],
      );
      await audit(
        client,
        branchId,
        actor.staff_id,
        enabled ? 'ordering.opened' : 'ordering.closed',
        branchId,
      );
      return OrderingStateSchema.parse(result.rows[0]);
    },
  );
}
export function readOrdering(pool: DatabasePool, branchId: string, auth: StaffAuth) {
  return transaction(pool, async (client) => {
    const actor = await authenticateStaff(client, branchId, auth);
    requirePermission(actor, 'read');
    const row = (
      await client.query(
        'SELECT id AS branch_id,ordering_enabled,ordering_version AS version,pos_service_mode FROM branch_config WHERE id=$1',
        [branchId],
      )
    ).rows[0];
    return OrderingStateSchema.parse(row);
  });
}
export function setStop(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  key: string,
  input: unknown,
) {
  const parsed = StopCommandSchema.safeParse(input);
  if (!parsed.success) throw new OrderError('INVALID_REQUEST');
  const stop = parsed.data;
  return command(
    pool,
    branchId,
    auth,
    'checkout',
    'availability.stop',
    key,
    stop,
    async (client, actor) => {
      const menu = await activeMenu(client, branchId);
      if (!menuHasVariant(menu, stop.variant_id)) throw new OrderError('NOT_FOUND');
      const old = (
        await client.query('SELECT version FROM local_stops WHERE branch_id=$1 AND variant_id=$2', [
          branchId,
          stop.variant_id,
        ])
      ).rows[0];
      if ((old?.version ?? 0) !== stop.expected_version) throw new OrderError('CONFLICT');
      const shift =
        stop.duration === 'shift' && stop.stopped
          ? await requireOpenCashShift(client, branchId, actor)
          : null;
      const history = await stopAuditReady(client);
      const result = await client.query(
        history
          ? `INSERT INTO local_stops(branch_id,variant_id,stopped,version,reason,expires_at,expires_shift_id,updated_by,source) VALUES ($1,$2,$3,1,$4,CASE WHEN $5 THEN clock_timestamp()+interval '1 hour' ELSE NULL END,$6,$7,'pos')
      ON CONFLICT(branch_id,variant_id) DO UPDATE SET stopped=EXCLUDED.stopped,version=local_stops.version+1,reason=EXCLUDED.reason,expires_at=EXCLUDED.expires_at,expires_shift_id=EXCLUDED.expires_shift_id,updated_by=EXCLUDED.updated_by,source=EXCLUDED.source,updated_at=clock_timestamp()
      RETURNING variant_id,stopped,version`
          : `INSERT INTO local_stops(branch_id,variant_id,stopped,version,reason,expires_at,expires_shift_id,updated_by) VALUES ($1,$2,$3,1,$4,CASE WHEN $5 THEN clock_timestamp()+interval '1 hour' ELSE NULL END,$6,$7)
      ON CONFLICT(branch_id,variant_id) DO UPDATE SET stopped=EXCLUDED.stopped,version=local_stops.version+1,reason=EXCLUDED.reason,expires_at=EXCLUDED.expires_at,expires_shift_id=EXCLUDED.expires_shift_id,updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()
      RETURNING variant_id,stopped,version`,
        [
          branchId,
          stop.variant_id,
          stop.stopped,
          stop.reason,
          stop.stopped && stop.duration === 'hour',
          shift?.id ?? null,
          actor.staff_id,
        ],
      );
      await audit(client, branchId, actor.staff_id, 'availability.changed', stop.variant_id);
      if (history)
        await client.query(
          `INSERT INTO local_stop_events(id,branch_id,variant_id,stopped,version,source,staff_id,duration,reason)
          VALUES ($1,$2,$3,$4,$5,'pos',$6,$7,$8)`,
          [
            randomUUID(),
            branchId,
            stop.variant_id,
            stop.stopped,
            result.rows[0].version,
            actor.staff_id,
            stop.duration ?? 'manual',
            stop.reason,
          ],
        );
      return StopStateSchema.parse(result.rows[0]);
    },
  );
}

export function readStop(pool: DatabasePool, branchId: string, auth: StaffAuth, variantId: string) {
  if (!UuidSchema.safeParse(variantId).success) throw new OrderError('INVALID_REQUEST');
  return transaction(pool, async (client) => {
    const actor = await authenticateStaff(client, branchId, auth);
    requirePermission(actor, 'read');
    const menu = await activeMenu(client, branchId);
    if (!menuHasVariant(menu, variantId)) throw new OrderError('NOT_FOUND');
    const result = await client.query(
      `SELECT variant_id, (stopped AND (expires_at IS NULL OR expires_at>clock_timestamp()) AND (expires_shift_id IS NULL OR EXISTS(SELECT 1 FROM local_cash_shifts c WHERE c.id=expires_shift_id AND c.state='open'))) AS stopped, version FROM local_stops WHERE branch_id=$1 AND variant_id=$2`,
      [branchId, variantId],
    );
    return StopStateSchema.parse(
      result.rows[0] ?? { variant_id: variantId, stopped: false, version: 0 },
    );
  });
}

export function listLocalOrders(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  shiftId?: string,
) {
  if (shiftId !== undefined && !UuidSchema.safeParse(shiftId).success)
    throw new OrderError('INVALID_REQUEST');
  return transaction(pool, async (client) => {
    const actor = await authenticateStaff(client, branchId, auth);
    requirePermission(actor, 'read');
    await lockBranch(client, branchId);
    if (shiftId) await loadCashShift(client, branchId, actor, shiftId);
    const rows = await client.query(
      `SELECT o.id FROM local_orders o JOIN checkout_quotes q ON q.id=o.quote_id
      WHERE o.branch_id=$1 AND ($2::boolean OR ($3::uuid IS NOT NULL AND q.terminal_id=$4))
      AND ($5::uuid IS NULL OR o.cash_shift_id=$5) ORDER BY o.created_at DESC,o.id DESC LIMIT 100`,
      [
        branchId,
        actor.role === 'shift_manager',
        actor.staff_id,
        actor.terminal_id,
        shiftId ?? null,
      ],
    );
    const orders = [];
    for (const row of rows.rows) orders.push(await loadOrder(client, branchId, actor, row.id));
    const time = (await client.query('SELECT clock_timestamp() AS time')).rows[0].time;
    return LocalOrderListSchema.parse({ orders, server_time: time.toISOString() });
  });
}

export async function readStops(pool: DatabasePool, branchId: string, auth: StaffAuth) {
  return transaction(pool, async (client) => {
    const actor = await authenticateStaff(client, branchId, auth);
    requirePermission(actor, 'read');
    const menu = await activeMenu(client, branchId);
    const ids = [
      ...new Set(
        menu.items.flatMap((i) => [
          i.variant_id,
          ...(i.modifier_groups ?? []).flatMap((g) => g.options.map((o) => o.id)),
        ]),
      ),
    ];
    const rows = (
      await client.query(
        `SELECT variant_id, version, (stopped AND (expires_at IS NULL OR expires_at>clock_timestamp()) AND (expires_shift_id IS NULL OR EXISTS(SELECT 1 FROM local_cash_shifts c WHERE c.id=expires_shift_id AND c.state='open'))) AS stopped FROM local_stops WHERE branch_id=$1`,
        [branchId],
      )
    ).rows;
    const saved = new Map(rows.map((r) => [r.variant_id, r]));
    return {
      stops: ids.map((id) =>
        StopStateSchema.parse(saved.get(id) ?? { variant_id: id, stopped: false, version: 0 }),
      ),
    };
  });
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/**
 * «Заказы» of the cashier (23.11 owner): every order of the branch between two Almaty days,
 * whatever its channel: the desk (hall and aggregators), the app and the kiosk. Read from the
 * kitchen admissions (fulfillment_reservations), where every admitted order lands; at most
 * 31 days and 2000 orders, newest first. Read-only, for any signed-in cashier or shift manager.
 */
export function listBranchOrders(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  from: string | undefined,
  to: string | undefined,
) {
  if (!from || !to || !DAY.test(from) || !DAY.test(to)) throw new OrderError('INVALID_REQUEST');
  const start = Date.parse(from + 'T00:00:00Z'),
    end = Date.parse(to + 'T00:00:00Z');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 30 * 864e5)
    throw new OrderError('INVALID_REQUEST');
  return transaction(pool, async (client) => {
    const actor = await authenticateStaff(client, branchId, auth);
    requirePermission(actor, 'read');
    const rows = (
      await client.query(
        `SELECT r.order_id, r.display_number::text AS display_number, r.created_at, r.state,
          r.commercial_owner, r.admission_kind, r.snapshot
        FROM fulfillment_reservations r
        WHERE r.branch_id=$1 AND r.state NOT IN ('held','released')
          AND (r.created_at AT TIME ZONE 'Asia/Almaty')::date BETWEEN $2::date AND $3::date
        ORDER BY r.created_at DESC, r.order_id DESC LIMIT 2001`,
        [branchId, from, to],
      )
    ).rows;
    const time = (await client.query('SELECT clock_timestamp() AS time')).rows[0].time;
    return {
      from,
      to,
      truncated: rows.length > 2000,
      orders: rows.slice(0, 2000).map((r) => {
        const s = r.snapshot ?? {};
        const channel =
          s.channel === 'pos'
            ? (s.delivery?.provider ?? 'pos')
            : s.channel === 'kiosk'
              ? 'kiosk'
              : 'mobile';
        return {
          order_id: r.order_id,
          number: r.display_number,
          created_at: new Date(r.created_at).toISOString(),
          channel,
          external_number: s.delivery?.externalNumber ?? null,
          service_mode: s.serviceMode === 'dine_in' ? 'dine_in' : 'takeaway',
          display_name: typeof s.displayName === 'string' ? s.displayName : null,
          total_minor: String(s.totalMinor ?? '0'),
          state: r.state,
          // Desk orders are paid at the desk or passed unpaid; app and kiosk orders are paid
          // before the kitchen gets them (cloud_authorized).
          paid: r.admission_kind !== 'unpaid_service',
          desk: r.commercial_owner === 'edge_pos',
          lines: (Array.isArray(s.lines) ? s.lines : []).map(
            (l: { title?: unknown; quantity?: unknown }) => ({
              title: String(l.title ?? ''),
              quantity: Number(l.quantity ?? 1),
            }),
          ),
        };
      }),
      server_time: time.toISOString(),
    };
  });
}
