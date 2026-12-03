import {
  priceComboGift,
  assertComboGiftPayable,
  reserveComboGift,
  reconcileComboRewards,
  recordComboRefundLines,
  type ComboProgramOptions,
} from './combo-reward-ledger.js';
import { MenuChangedError } from './menu-changed.js';
import { UnpaidCancellationRequestSchema, UnpaidCancellationViewSchema } from './model.js';
import { randomUUID } from 'node:crypto';
import { authenticateDevice } from '@pickchick/menu-sync';
import type { DeviceAuth } from '@pickchick/menu-sync';
import { transaction } from '@pickchick/database';
import { priceCatalogSnapshot, CatalogPricingError } from '@pickchick/catalog-pricing';
import type { DatabaseClient, DatabasePool } from '@pickchick/database';
import {
  CommerceError,
  ScopeSchema,
  ProviderSchema,
  EdgeSchema,
  CreateOrderSchema,
  AttemptSchema,
  AdmissionSchema,
  PaymentObservationSchema,
  RefundRequestSchema,
  ManualRefundSchema,
  RefundWithdrawalSchema,
  RefundObservationSchema,
  FiscalObservationSchema,
  UUIDSchema,
  LeaseSchema,
  AckSchema,
  parse,
  digest,
  priceSnapshot,
} from './model.js';
import type { CommerceScope, TrustedProvider, TrustedEdge } from './model.js';
import {
  cloudChannelEpoch,
  cloudChannelNumberFree,
  cloudChannelOrder,
  cloudKitchenAdmission,
  registerCloudChannelOrder,
} from './cloud-channel.js';
import type { CloudChannelOrder } from './cloud-channel.js';

type Boundary = { organizationId: string; branchId: string };
interface OrderRow {
  id: string;
  organization_id: string;
  branch_id: string;
  principal_id: string;
  customer_id: string | null;
  quote_id: string;
  fiscal_account_id: string | null;
  fiscal_policy: 'required' | 'deferred_pilot';
  snapshot: Record<string, unknown>;
  total_minor: string;
  currency: string;
  quote_digest: string;
  state: string;
  version: string;
  admission_device_id: string | null;
  admission_reservation_id: string | null;
  attention_required: boolean;
  kitchen_effect_id: string | null;
  created_at: Date;
  updated_at: Date;
}
interface AttemptRow {
  id: string;
  order_id: string;
  account_id: string;
  intent_id: string;
  state: string;
  intended_minor: string;
}
interface RefundRow {
  id: string;
  order_id: string;
  account_id: string;
  capture_id: string;
  amount_minor: string;
  state: string;
}
interface FiscalRow {
  id: string;
  order_id: string;
  account_id: string;
  kind: string;
  amount_minor: string;
  original_sale_id: string | null;
  state: string;
  request: Record<string, unknown>;
}
interface MoneyRow {
  captured: string;
  refunded: string;
  reserved: string;
}

async function boundary(client: DatabaseClient, scope: Boundary) {
  const result = await client.query('SELECT 1 FROM branches WHERE id=$1 AND organization_id=$2', [
    scope.branchId,
    scope.organizationId,
  ]);
  if (!result.rowCount) throw new CommerceError('FORBIDDEN');
}
async function account(
  client: DatabaseClient,
  scope: Boundary,
  id: string,
  kind: 'payment' | 'fiscal',
  enabled = false,
  legalEntityId?: unknown,
) {
  const legal = legalEntityId === undefined ? null : parse(UUIDSchema, legalEntityId);
  const result = await client.query(
    'SELECT 1 FROM commerce_provider_accounts WHERE id=$1 AND branch_id=$2 AND organization_id=$3 AND kind=$4 AND (NOT $5 OR enabled) AND ($6::uuid IS NULL OR legal_entity_id=$6)',
    [id, scope.branchId, scope.organizationId, kind, enabled, legal],
  );
  if (!result.rowCount) throw new CommerceError('FORBIDDEN');
}
async function lock(client: DatabaseClient, key: unknown) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [digest(key)]);
}
async function order(client: DatabaseClient, scope: Boundary, id: string, principal?: string) {
  const result = await client.query<OrderRow>(
    `SELECT * FROM commerce_orders WHERE id=$1 AND branch_id=$2 AND organization_id=$3 AND ($4::uuid IS NULL OR principal_id=$4) FOR UPDATE`,
    [id, scope.branchId, scope.organizationId, principal ?? null],
  );
  if (!result.rows[0]) throw new CommerceError('NOT_FOUND');
  return result.rows[0];
}
async function totals(client: DatabaseClient, id: string): Promise<MoneyRow> {
  return (
    await client.query<MoneyRow>(
      `SELECT
    COALESCE((SELECT SUM(amount_minor) FROM commerce_captures WHERE order_id=$1),0)::text captured,
    COALESCE((SELECT SUM(amount_minor) FROM commerce_refund_effects WHERE order_id=$1),0)::text refunded,
    COALESCE((SELECT SUM(amount_minor) FROM commerce_refunds WHERE order_id=$1 AND state IN ('pending','unknown')),0)::text reserved`,
      [id],
    )
  ).rows[0]!;
}
async function emit(
  client: DatabaseClient,
  id: string,
  effect: string,
  eventType: string,
  payload: unknown,
) {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO commerce_outbox(id,order_id,effect_key,event_type,payload) VALUES($1,$2,$3,$4,$5) ON CONFLICT(order_id,effect_key) DO NOTHING RETURNING id`,
    [randomUUID(), id, effect, eventType, payload],
  );
  if (inserted.rows[0]) return inserted.rows[0].id;
  return (
    await client.query<{ id: string }>(
      'SELECT id FROM commerce_outbox WHERE order_id=$1 AND effect_key=$2',
      [id, effect],
    )
  ).rows[0]!.id;
}
async function issue(
  client: DatabaseClient,
  row: OrderRow,
  key: string,
  code: string,
  details: unknown,
) {
  const result = await client.query(
    'INSERT INTO commerce_reconciliation_issues(id,order_id,issue_key,code,details) VALUES($1,$2,$3,$4,$5) ON CONFLICT(order_id,issue_key) DO NOTHING',
    [randomUUID(), row.id, key, code, details],
  );
  await client.query('UPDATE commerce_orders SET attention_required=true WHERE id=$1', [row.id]);
  row.attention_required = true;
  if (result.rowCount)
    await emit(client, row.id, 'review:' + key, 'commerce.review_required', {
      orderId: row.id,
      code,
      details,
    });
}
async function fiscalDocument(
  client: DatabaseClient,
  row: OrderRow,
  kind: 'sale' | 'refund',
  operationId: string,
  amount: string,
  cloud?: CloudChannelOrder | null,
) {
  // Deferred pilots record real money, but never manufacture a fiscal receipt.
  if (row.fiscal_policy === 'deferred_pilot') return;
  // Cloud channel orders carry no receipt for now (deferred_no_receipt, cloud 056).
  if (cloud === undefined ? await cloudChannelOrder(client, row.id) : cloud) return;
  const sale =
    kind === 'refund'
      ? (
          await client.query<{ id: string }>(
            "SELECT id FROM commerce_fiscal_documents WHERE order_id=$1 AND kind='sale'",
            [row.id],
          )
        ).rows[0]
      : null;
  if (kind === 'refund' && !sale) throw new CommerceError('NOT_READY');
  const id = randomUUID();
  await client.query(
    `INSERT INTO commerce_fiscal_documents(id,order_id,account_id,kind,business_operation_id,original_sale_id,amount_minor,request) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(kind,business_operation_id) DO NOTHING`,
    [
      id,
      row.id,
      row.fiscal_account_id,
      kind,
      operationId,
      sale?.id ?? null,
      amount,
      {
        orderId: row.id,
        kind,
        businessOperationId: operationId,
        originalSaleId: sale?.id ?? null,
        amountMinor: amount,
        currency: row.currency,
        snapshot: row.snapshot,
      },
    ],
  );
}
/**
 * Cloud channel order paid in full: admit it into the cloud kitchen in this capture
 * transaction. A failure never undoes the capture: the savepoint is rolled back and the kitchen
 * feed retries (admitPendingPaid). If the branch left mode 'cloud' before payment completed,
 * the order is put up for review instead (no kitchen owns it).
 */
/**
 * F-4 (audit 26.11; owner 27.11 «Да, чек догонит»): a fully paid order with fiscal policy
 * `required` goes to the kitchen once its sale receipt is queued, and the Webkassa queue issues the
 * receipt after it. COMMERCE_KITCHEN_BEFORE_RECEIPT=false restores the earlier rule (the kitchen
 * waits for the issued receipt). Read on every call, so a restart is enough to switch.
 */
export function kitchenBeforeReceipt(env: NodeJS.ProcessEnv = process.env) {
  return env.COMMERCE_KITCHEN_BEFORE_RECEIPT?.trim() !== 'false';
}

async function admitCloudOrder(client: DatabaseClient, row: OrderRow) {
  const port = cloudKitchenAdmission();
  if (!port) return;
  await client.query('SAVEPOINT cloud_kitchen_admission');
  let outcome: string | null = null;
  try {
    outcome = (await port.admitCloudChannelOrderInTransaction(client, row.id)).outcome;
    await client.query('RELEASE SAVEPOINT cloud_kitchen_admission');
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT cloud_kitchen_admission');
    await client.query('RELEASE SAVEPOINT cloud_kitchen_admission');
  }
  if (outcome === 'mode_changed')
    await issue(client, row, 'cloud-mode-changed', 'CLOUD_MODE_CHANGED_BEFORE_ADMISSION', {});
}
/** Edge admission state, or null (cloud channel order, old schema or a role without access). */
async function admissionState(client: DatabaseClient, orderId: string) {
  const readable = (
    await client.query<{ readable: boolean }>(
      "SELECT CASE WHEN to_regclass('cloud_fulfillment_projection') IS NULL THEN false ELSE has_table_privilege('cloud_fulfillment_projection','SELECT') END AS readable",
    )
  ).rows[0]?.readable;
  if (!readable) return null;
  return (
    (
      await client.query<{ state: string }>(
        'SELECT state FROM cloud_fulfillment_projection WHERE order_id=$1',
        [orderId],
      )
    ).rows[0]?.state ?? null
  );
}
/**
 * Money arrived for an order the restaurant released or cancelled before its kitchen admission
 * reached the cashier: the payment came after the cancellation, or the cashier cancelled the hold
 * while the paid admission was still queued (for example while offline). The transport never
 * delivers that admission, so the order is never cooked and a manager must refund it (0.4).
 */
async function paidAfterRestaurantCancel(client: DatabaseClient, row: OrderRow, captured: bigint) {
  if (captured <= 0n) return false;
  const state = await admissionState(client, row.id);
  if (!['released', 'cancelled', 'cancel_requested'].includes(state ?? '')) return false;
  if (!row.kitchen_effect_id) return true;
  // An admission the cashier already applied makes this a cancellation of an accepted order.
  return !(
    await client.query(
      'SELECT 1 FROM commerce_outbox WHERE id=$1 AND order_id=$2 AND acknowledged_at IS NOT NULL',
      [row.kitchen_effect_id, row.id],
    )
  ).rowCount;
}
async function reconcile(client: DatabaseClient, row: OrderRow) {
  if (await reconcileComboRewards(client, row.id))
    await issue(client, row, 'combo-gift-conflict', 'COMBO_REWARD_RECONCILIATION_REQUIRED', {});
  const cloud = await cloudChannelOrder(client, row.id);
  const money = await totals(client, row.id);
  const captured = BigInt(money.captured),
    total = BigInt(row.total_minor);
  if (captured > total)
    await issue(client, row, 'overcapture', 'CAPTURE_EXCEEDS_INTENT', {
      intendedMinor: row.total_minor,
    });
  // Money arrived for an order the restaurant had already released or cancelled before it was
  // sent to the kitchen: never cook it, show it to a manager for a refund.
  if (await paidAfterRestaurantCancel(client, row, captured))
    await issue(client, row, 'paid-after-restaurant-cancel', 'PAID_AFTER_RESTAURANT_CANCEL', {});
  if (BigInt(money.refunded) + BigInt(money.reserved) > captured)
    await issue(client, row, 'refund-exposure', 'REFUND_EXPOSURE_EXCEEDS_CAPTURE', {});
  const attempts = (
    await client.query<{ state: string }>(
      'SELECT state FROM commerce_payment_attempts WHERE order_id=$1',
      [row.id],
    )
  ).rows;
  if (captured > 0n && attempts.some((a) => a.state === 'pending' || a.state === 'unknown'))
    await issue(client, row, 'capture-pending-attempt', 'CAPTURE_WITH_ANOTHER_PENDING_ATTEMPT', {});
  const paymentState =
    captured >= total
      ? 'succeeded'
      : captured > 0n || attempts.some((a) => a.state === 'unknown')
        ? 'unknown'
        : attempts.some((a) => a.state === 'pending')
          ? 'pending'
          : attempts.length
            ? 'failed'
            : 'created';
  await client.query('UPDATE commerce_payment_intents SET state=$2 WHERE order_id=$1', [
    row.id,
    paymentState,
  ]);
  if (captured >= total && total > 0n)
    await fiscalDocument(client, row, 'sale', row.id, row.total_minor, cloud);
  const documents = (
    await client.query<FiscalRow>('SELECT * FROM commerce_fiscal_documents WHERE order_id=$1', [
      row.id,
    ])
  ).rows;
  const saleIssued = documents.some((d) => d.kind === 'sale' && d.state === 'issued');
  const saleQueued = kitchenBeforeReceipt() ? documents.some((d) => d.kind === 'sale') : saleIssued;
  for (const document of documents) {
    if (
      document.state === 'queued' &&
      !row.attention_required &&
      (document.kind === 'sale' || saleIssued)
    ) {
      await emit(client, row.id, 'fiscal:' + document.id, 'fiscal.submit_requested', {
        documentId: document.id,
        accountId: document.account_id,
        kind: document.kind,
        request: document.request,
      });
    }
  }
  if (
    captured === total &&
    // F-4: see kitchenBeforeReceipt().
    (saleQueued || row.fiscal_policy === 'deferred_pilot') &&
    row.admission_reservation_id &&
    !row.attention_required &&
    BigInt(money.refunded) === 0n &&
    BigInt(money.reserved) === 0n &&
    !(await client.query('SELECT 1 FROM commerce_cancellation_intents WHERE order_id=$1', [row.id]))
      .rowCount
  ) {
    const effectId = await emit(
      client,
      row.id,
      'kitchen-admission',
      'edge.kitchen_admission_requested',
      {
        orderId: row.id,
        branchId: row.branch_id,
        owner: 'cloud',
        reservationId: row.admission_reservation_id,
        deviceId: row.admission_device_id,
        quoteDigest: row.quote_digest,
        snapshot: row.snapshot,
      },
    );
    row.kitchen_effect_id = effectId;
  }
  // Cloud channel orders have no edge reservation; the cloud kitchen admits them instead.
  if (
    cloud &&
    captured === total &&
    !row.attention_required &&
    BigInt(money.refunded) === 0n &&
    BigInt(money.reserved) === 0n &&
    !(await client.query('SELECT 1 FROM commerce_cancellation_intents WHERE order_id=$1', [row.id]))
      .rowCount
  )
    await admitCloudOrder(client, row);
  const state = row.attention_required
    ? 'attention_required'
    : captured >= total
      ? 'paid_pending_acceptance'
      : row.admission_reservation_id || cloud
        ? 'awaiting_payment'
        : 'awaiting_admission';
  await client.query(
    'UPDATE commerce_orders SET state=$2,version=version+1,updated_at=clock_timestamp(),kitchen_effect_id=$3 WHERE id=$1',
    [row.id, state, row.kitchen_effect_id],
  );
  return {
    orderId: row.id,
    state,
    paymentState,
    capturedMinor: money.captured,
    refundedMinor: money.refunded,
    reservedRefundMinor: money.reserved,
    attentionRequired: row.attention_required,
    kitchenEffectId: row.kitchen_effect_id,
  };
}

/**
 * Puts one order up for a manager's review from a process other than its payment transaction
 * (the cloud kitchen catch-up admission). Takes the order lock, records the issue once per key
 * and recomputes the order state, inside the caller's transaction.
 */
export async function reviewOrderInTransaction(
  client: DatabaseClient,
  orderId: string,
  key: string,
  code: string,
  details: Record<string, unknown>,
) {
  const row = (
    await client.query<OrderRow>('SELECT * FROM commerce_orders WHERE id=$1 FOR UPDATE', [orderId])
  ).rows[0];
  if (!row) throw new CommerceError('NOT_FOUND');
  await issue(client, row, key, code, details);
  return reconcile(client, row);
}

export class CommerceRepository {
  constructor(
    private readonly pool: DatabasePool,
    private readonly fiscalPilot?: {
      organizationId: string;
      branchId: string;
      approvalReference: string;
      repeatOrdersEnabled?: boolean | undefined;
    },
  ) {}

  /** Server-only opt-in. No client parameter can turn fiscalization off. */
  async createDeferredFiscalOrder(scope: CommerceScope, key: string, quoteId: string) {
    const policy = this.fiscalPilot;
    if (
      !policy ||
      policy.organizationId !== scope.organizationId ||
      policy.branchId !== scope.branchId ||
      policy.approvalReference.trim().length < 3 ||
      policy.approvalReference.length > 250
    )
      throw new CommerceError('FORBIDDEN');
    parse(UUIDSchema, quoteId);
    return this.createOrderWithPolicy(
      scope,
      key,
      { quoteId, fiscalAccountId: null },
      policy.approvalReference,
    );
  }

  private async command<T>(
    scopeInput: CommerceScope,
    key: string,
    operation: string,
    input: unknown,
    run: (client: DatabaseClient, scope: CommerceScope) => Promise<T>,
    manager = false,
    db?: DatabaseClient,
  ): Promise<T> {
    const scope = parse(ScopeSchema, scopeInput);
    parse(UUIDSchema, key);
    if (manager && scope.role !== 'manager') throw new CommerceError('FORBIDDEN');
    const execute = async (client: DatabaseClient) => {
      await boundary(client, scope);
      const parts = [scope.organizationId, scope.branchId, scope.principalId, operation, key];
      await lock(client, ['command', ...parts]);
      const hash = digest(input);
      const old = (
        await client.query<{ request_digest: string; result: T }>(
          `SELECT request_digest,result FROM commerce_commands WHERE organization_id=$1 AND branch_id=$2 AND principal_id=$3 AND operation=$4 AND idempotency_key=$5`,
          parts,
        )
      ).rows[0];
      if (old) {
        if (old.request_digest !== hash) throw new CommerceError('CONFLICT');
        return old.result;
      }
      const result = await run(client, scope);
      await client.query(
        'INSERT INTO commerce_commands(organization_id,branch_id,principal_id,operation,idempotency_key,request_digest,result) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [...parts, hash, result],
      );
      return result;
    };
    return db ? execute(db) : transaction(this.pool, execute);
  }

  /** Internal pricing port: amounts MUST originate from a trusted pricing service. */
  async issueQuote(
    scope: CommerceScope,
    key: string,
    input: unknown,
    gift?: { lineIndex: number; options: ComboProgramOptions },
  ) {
    const quote = priceSnapshot(input);
    return this.command(
      scope,
      key,
      'quote',
      gift ? { quote, gift } : quote,
      async (client, actor) => {
        const branch = (
          await client.query<{ legal_entity_id: string; ordering_enabled: boolean }>(
            'SELECT legal_entity_id,ordering_enabled FROM branches WHERE id=$1',
            [actor.branchId],
          )
        ).rows[0]!;
        if ('catalogReference' in quote) {
          const ref = quote.catalogReference;
          if (!branch.ordering_enabled) throw new CommerceError('NOT_READY');
          if (
            ref.organizationId !== actor.organizationId ||
            ref.branchId !== actor.branchId ||
            quote.taxBinding.legalEntityId !== branch.legal_entity_id
          )
            throw new CommerceError('FORBIDDEN');
          // Publication takes FOR UPDATE on the same mutable head. Minimal runtime
          // UPDATE(lock_anchor) permits this lock, without permission to publish.
          const head = (
            await client.query<{ published_version: number | null }>(
              'SELECT published_version FROM catalog_branch_heads WHERE branch_id=$1 AND organization_id=$2 FOR SHARE',
              [actor.branchId, actor.organizationId],
            )
          ).rows[0];
          if (!head) throw new CommerceError('NOT_FOUND');
          if (head.published_version !== ref.version) throw new CommerceError('CONFLICT');
          const publication = (
            await client.query<{ payload: unknown; payload_hash: string; published_at: Date }>(
              'SELECT payload,payload_hash,published_at FROM catalog_publications WHERE branch_id=$1 AND organization_id=$2 AND version=$3',
              [actor.branchId, actor.organizationId, ref.version],
            )
          ).rows[0];
          if (!publication) throw new CommerceError('NOT_FOUND');
          if (
            publication.payload_hash !== ref.payloadHash ||
            publication.published_at.toISOString() !== ref.publishedAt
          )
            throw new CommerceError('CONFLICT');
          const cart = {
            catalog_version: ref.version,
            service_mode: quote.serviceMode,
            items: quote.lines.map((line) => ({
              sku: line.sku,
              quantity: line.quantity,
              selections: line.selectedDetails.modifiers.map((option) => ({
                group_id: option.groupId,
                option_id: option.optionId,
                quantity: option.quantity,
              })),
            })),
          };
          let repriced;
          try {
            repriced = priceCatalogSnapshot(
              {
                reference: ref,
                orderingEnabled: branch.ordering_enabled,
                payload: publication.payload,
              },
              {
                organizationId: actor.organizationId,
                branchId: actor.branchId,
                customerId: quote.customerId,
                channel: quote.channel,
              },
              cart,
            );
          } catch (error) {
            if (error instanceof CatalogPricingError) throw new CommerceError('INVALID');
            throw error;
          }
          // Prices, SKU/selection identity, components, allergens and nutrition
          // must match the immutable PG publication, not just internally add up.
          const comparable = {
            ...quote,
            lines: quote.lines.map(({ taxCode, ...line }) => {
              void taxCode;
              return line;
            }),
          };
          const { taxBinding, kitchenComment, ...withoutTax } = comparable;
          void taxBinding;
          void kitchenComment;
          if (digest(withoutTax) !== digest(repriced)) throw new CommerceError('INVALID');
        } else {
          const release = await client.query(
            'SELECT 1 FROM menu_releases WHERE id=$1 AND branch_id=$2',
            [quote.releaseId, actor.branchId],
          );
          if (!release.rowCount) throw new CommerceError('NOT_FOUND');
        }
        const originalSnapshot = {
          ...quote,
          organizationId: actor.organizationId,
          branchId: actor.branchId,
          legalEntityId: branch.legal_entity_id,
        };
        const snapshot = gift
          ? await priceComboGift(client, actor, originalSnapshot, gift)
          : originalSnapshot;
        const id = randomUUID();
        const result = await client.query<{ created_at: Date; expires_at: Date }>(
          `INSERT INTO commerce_quotes(id,organization_id,branch_id,principal_id,customer_id,release_id,total_minor,currency,snapshot,digest,created_at,expires_at,catalog_version,catalog_payload_hash,catalog_published_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,statement_timestamp(),statement_timestamp()+$11*interval '1 second',$12,$13,$14) RETURNING created_at,expires_at`,
          [
            id,
            actor.organizationId,
            actor.branchId,
            actor.principalId,
            quote.customerId,
            'releaseId' in quote ? quote.releaseId : null,
            snapshot.totalMinor,
            quote.currency,
            snapshot,
            digest(snapshot),
            quote.ttlSeconds,
            'catalogReference' in quote ? quote.catalogReference.version : null,
            'catalogReference' in quote ? quote.catalogReference.payloadHash : null,
            'catalogReference' in quote ? quote.catalogReference.publishedAt : null,
          ],
        );
        return {
          quoteId: id,
          snapshot,
          digest: digest(snapshot),
          createdAt: result.rows[0]!.created_at.toISOString(),
          expiresAt: result.rows[0]!.expires_at.toISOString(),
        };
      },
    );
  }
  async createOrder(scope: CommerceScope, key: string, input: unknown) {
    return this.createOrderWithPolicy(scope, key, parse(CreateOrderSchema, input), null);
  }
  private async createOrderWithPolicy(
    scope: CommerceScope,
    key: string,
    request: { quoteId: string; fiscalAccountId: string | null },
    deferral: string | null,
  ) {
    // Preserve the pre-pilot command hash for replay of existing fiscal orders.
    const commandInput = deferral ? { ...request, deferral } : request;
    return this.command(scope, key, 'order', commandInput, async (client, actor) => {
      // Quotes are immutable. Serialize consumption without granting UPDATE
      // merely to SELECT FOR UPDATE an immutable financial snapshot.
      await lock(client, ['consume-quote', request.quoteId]);
      const quote = (
        await client.query<{
          id: string;
          snapshot: Record<string, unknown>;
          customer_id: string | null;
          total_minor: string;
          currency: string;
          digest: string;
          valid: boolean;
        }>(
          'SELECT *,expires_at>clock_timestamp() valid FROM commerce_quotes WHERE id=$1 AND organization_id=$2 AND branch_id=$3 AND principal_id=$4',
          [request.quoteId, actor.organizationId, actor.branchId, actor.principalId],
        )
      ).rows[0];
      if (!quote) throw new CommerceError('NOT_FOUND');
      const old = (
        await client.query<OrderRow>('SELECT * FROM commerce_orders WHERE quote_id=$1', [quote.id])
      ).rows[0];
      if (old) {
        if (old.fiscal_account_id !== request.fiscalAccountId) throw new CommerceError('CONFLICT');
        return { orderId: old.id, quoteId: old.quote_id };
      }
      if (!quote.valid) throw new CommerceError('EXPIRED');
      if (deferral && !this.fiscalPilot?.repeatOrdersEnabled) {
        // First live pilot is explicitly limited to one order per admitted customer.
        // Serialize inside this transaction so two different quotes cannot race it.
        await lock(client, [
          'pilot-budget',
          actor.organizationId,
          actor.branchId,
          actor.principalId,
        ]);
        if (
          (
            await client.query(
              "SELECT 1 FROM commerce_orders WHERE organization_id=$1 AND branch_id=$2 AND principal_id=$3 AND fiscal_policy='deferred_pilot' LIMIT 1",
              [actor.organizationId, actor.branchId, actor.principalId],
            )
          ).rowCount
        )
          throw new CommerceError('NOT_READY');
      }
      if (request.fiscalAccountId)
        await account(
          client,
          actor,
          request.fiscalAccountId,
          'fiscal',
          true,
          quote.snapshot.legalEntityId,
        );
      const id = randomUUID();
      await client.query(
        `INSERT INTO commerce_orders(id,organization_id,branch_id,principal_id,customer_id,quote_id,fiscal_account_id,snapshot,total_minor,currency,quote_digest,fiscal_policy,fiscal_deferral_reference) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          id,
          actor.organizationId,
          actor.branchId,
          actor.principalId,
          quote.customer_id,
          quote.id,
          request.fiscalAccountId,
          quote.snapshot,
          quote.total_minor,
          quote.currency,
          quote.digest,
          deferral ? 'deferred_pilot' : 'required',
          deferral,
        ],
      );
      await reserveComboGift(client, actor, id, quote.snapshot);
      await client.query(
        'INSERT INTO commerce_payment_intents(id,order_id,intended_minor) VALUES($1,$2,$3)',
        [randomUUID(), id, quote.total_minor],
      );
      // Branch in mode 'cloud': the cloud kitchen owns kiosk/mobile orders, the cashier is
      // never asked for admission and payment opens at once (ADR-0014 S4).
      const channel = quote.snapshot.channel;
      const epoch =
        channel === 'kiosk' || channel === 'mobile'
          ? await cloudChannelEpoch(client, actor.branchId)
          : null;
      if (epoch !== null) {
        await registerCloudChannelOrder(client, {
          orderId: id,
          branchId: actor.branchId,
          channel: channel as 'kiosk' | 'mobile',
          epoch,
        });
        await client.query(
          "UPDATE commerce_orders SET state='awaiting_payment',version=version+1,updated_at=clock_timestamp() WHERE id=$1",
          [id],
        );
        if (quote.total_minor === '0') await reconcile(client, await order(client, actor, id));
        return { orderId: id, quoteId: quote.id };
      }
      await emit(client, id, 'admission', 'edge.admission_requested', {
        orderId: id,
        branchId: actor.branchId,
        quoteId: quote.id,
        quoteDigest: quote.digest,
        snapshot: quote.snapshot,
        owner: 'cloud',
      });
      return { orderId: id, quoteId: quote.id };
    });
  }
  /** Legacy trusted internal port; network adapters must use actual DeviceAuth below. */
  async confirmAdmission(edgeInput: TrustedEdge, input: unknown) {
    const edge = parse(EdgeSchema, edgeInput),
      event = parse(AdmissionSchema, input);
    return transaction(this.pool, async (client) => {
      const device = await client.query(
        "SELECT 1 FROM devices WHERE id=$1 AND branch_id=$2 AND organization_id=$3 AND kind='edge' AND status='active'",
        [edge.deviceId, edge.branchId, edge.organizationId],
      );
      if (!device.rowCount) throw new CommerceError('FORBIDDEN');
      return this.applyAdmission(client, edge, event);
    });
  }
  /** Authenticate inside the effect transaction. The optional client is only for an
   * internal transaction owner which atomically persists its transport inbox. */
  async confirmAdmissionAuthenticated(auth: DeviceAuth, input: unknown, client?: DatabaseClient) {
    const event = parse(AdmissionSchema, input),
      identity = { ...auth };
    const apply = async (connection: DatabaseClient) => {
      const branchId = await authenticateDevice(connection, identity);
      const row = (
        await connection.query<{ organization_id: string }>(
          'SELECT organization_id FROM branches WHERE id=$1',
          [branchId],
        )
      ).rows[0];
      if (!row) throw new CommerceError('FORBIDDEN');
      return this.applyAdmission(
        connection,
        { organizationId: row.organization_id, branchId, deviceId: identity.deviceId },
        event,
      );
    };
    return client ? apply(client) : transaction(this.pool, apply);
  }
  /**
   * The bound cashier refused one cloud admission command (closed ordering, stopped item, lost
   * reservation, conflict). Only the authenticated transport pull calls this, inside its
   * transaction. A paid order becomes a manager case at once: the guest needs staff and
   * possibly a refund, and an attention order is never delivered to the kitchen later on its
   * own. An unpaid order is left alone: no money moved, the command is retried and payment
   * stays gated by the cashier's availability. Repeated reports change nothing.
   */
  async recordAdmissionRefusal(
    client: DatabaseClient,
    edge: TrustedEdge,
    refusal: { eventId: string; reason: string },
  ): Promise<'ignored' | 'unpaid' | 'attention'> {
    const found = (
      await client.query<{ order_id: string; event_type: string }>(
        `SELECT e.order_id,e.event_type FROM commerce_outbox e JOIN commerce_orders o ON o.id=e.order_id
        WHERE e.id=$1 AND o.organization_id=$2 AND o.branch_id=$3 AND e.acknowledged_at IS NULL
        AND e.event_type IN ('edge.admission_requested','edge.kitchen_admission_requested')
        AND (o.admission_device_id IS NULL OR o.admission_device_id=$4)`,
        [refusal.eventId, edge.organizationId, edge.branchId, edge.deviceId],
      )
    ).rows[0];
    if (!found) return 'ignored';
    const row = await order(client, edge, found.order_id);
    if (row.attention_required) return 'attention';
    const money = await totals(client, row.id);
    if (BigInt(money.captured) < BigInt(row.total_minor)) return 'unpaid';
    await issue(client, row, 'kitchen-admission-refused', 'KITCHEN_ADMISSION_REFUSED', {
      reason: refusal.reason,
      eventType: found.event_type,
    });
    await reconcile(client, row);
    return 'attention';
  }
  /**
   * Safety net for cashiers that cannot report a refusal (installed edge builds) or were offline:
   * a paid order whose kitchen admission is still undelivered `minutes` after its payment is
   * put up for review instead of being admitted late into a later kitchen queue (for example
   * the next morning). Orders the kitchen already accepted are never touched. Called inside the
   * authenticated transport pull transaction, before a command is selected for delivery.
   */
  async reviewOverdueAdmissions(
    client: DatabaseClient,
    edge: TrustedEdge,
    minutes: number,
    limit = 20,
  ) {
    if (!Number.isInteger(minutes) || minutes < 1) return 0;
    const overdue = (id: string | null) =>
      client.query<{ id: string }>(
        `SELECT o.id FROM commerce_orders o
        WHERE o.organization_id=$1 AND o.branch_id=$2 AND o.state='paid_pending_acceptance'
        AND NOT o.attention_required AND (o.admission_device_id IS NULL OR o.admission_device_id=$3)
        AND ($6::uuid IS NULL OR o.id=$6)
        AND EXISTS(SELECT 1 FROM commerce_outbox e WHERE e.order_id=o.id AND e.acknowledged_at IS NULL
          AND e.event_type IN ('edge.admission_requested','edge.kitchen_admission_requested'))
        AND NOT EXISTS(SELECT 1 FROM cloud_fulfillment_projection p WHERE p.order_id=o.id
          AND p.state NOT IN ('held','released'))
        AND (SELECT max(c.received_at) FROM commerce_captures c WHERE c.order_id=o.id)
          < clock_timestamp()-$4*interval '1 minute'
        ORDER BY o.created_at,o.id LIMIT $5`,
        [edge.organizationId, edge.branchId, edge.deviceId, minutes, limit, id],
      );
    let reviewed = 0;
    for (const { id } of (await overdue(null)).rows) {
      const row = await order(client, edge, id);
      // Rechecked with a fresh snapshot after taking the order lock.
      if (!(await overdue(id)).rowCount) continue;
      await issue(client, row, 'kitchen-admission-overdue', 'KITCHEN_ADMISSION_OVERDUE', {
        minutes,
      });
      await reconcile(client, row);
      reviewed++;
    }
    return reviewed;
  }
  private async applyAdmission(
    client: DatabaseClient,
    edge: TrustedEdge,
    event: ReturnType<typeof AdmissionSchema.parse>,
  ) {
    // Order first also matches the outer authenticated transport transaction.
    const row = await order(client, edge, event.orderId);
    await lock(client, ['edge', edge.deviceId, event.eventId]);
    const old = (
      await client.query<{ request_digest: string; result: unknown }>(
        'SELECT request_digest,result FROM commerce_edge_inbox WHERE device_id=$1 AND event_id=$2',
        [edge.deviceId, event.eventId],
      )
    ).rows[0];
    if (old) {
      if (old.request_digest !== digest(event)) throw new CommerceError('CONFLICT');
      return old.result;
    }
    if (row.quote_digest !== event.quoteDigest) throw new CommerceError('CONFLICT');
    if (
      row.admission_reservation_id &&
      (row.admission_reservation_id !== event.reservationId ||
        row.admission_device_id !== edge.deviceId)
    )
      throw new CommerceError('CONFLICT');
    await client.query(
      'UPDATE commerce_orders SET admission_device_id=$2,admission_reservation_id=$3 WHERE id=$1',
      [row.id, edge.deviceId, event.reservationId],
    );
    row.admission_device_id = edge.deviceId;
    row.admission_reservation_id = event.reservationId;
    const result = await reconcile(client, row);
    await client.query(
      'INSERT INTO commerce_edge_inbox(device_id,event_id,request_digest,result) VALUES($1,$2,$3,$4)',
      [edge.deviceId, event.eventId, digest(event), result],
    );
    return result;
  }
  /** Trusted internal manager port only; no HTTP principal is accepted here. */
  async requestUnpaidCancellation(
    scope: CommerceScope,
    key: string,
    input: unknown,
    db?: DatabaseClient,
  ) {
    const request = parse(UnpaidCancellationRequestSchema, input);
    return this.command(
      scope,
      key,
      'unpaid_cancellation',
      request,
      (client, actor) => this.queueUnpaidCancellation(client, actor, request),
      true,
      db,
    );
  }
  private async queueUnpaidCancellation(
    client: DatabaseClient,
    actor: CommerceScope,
    request: { orderId: string; reason: string },
  ) {
    const row = await order(client, actor, request.orderId);
    const binding = (
      await client.query(
        // The newest binding: the current one, else the retired one (cloud089), inactive until a new
        // server. A retired binding is never newer than the current one.
        'SELECT active FROM fulfillment_transport_bindings WHERE branch_id=$1 ORDER BY created_at DESC LIMIT 1 FOR SHARE',
        [actor.branchId],
      )
    ).rows[0];
    if (!binding?.active) throw new CommerceError('NOT_READY');
    if (
      (
        await client.query('SELECT 1 FROM commerce_cancellation_intents WHERE order_id=$1', [
          row.id,
        ])
      ).rowCount
    )
      throw new CommerceError('CONFLICT');
    if (
      row.kitchen_effect_id ||
      row.attention_required ||
      (
        await client.query(
          `SELECT 1 FROM commerce_payment_attempts WHERE order_id=$1 UNION ALL SELECT 1 FROM commerce_captures WHERE order_id=$1 UNION ALL SELECT 1 FROM commerce_refunds WHERE order_id=$1 LIMIT 1`,
          [row.id],
        )
      ).rowCount
    )
      throw new CommerceError('NOT_READY');
    await client.query(
      "INSERT INTO commerce_cancellation_intents(id,order_id,organization_id,branch_id,requested_by,reason,state) VALUES($1,$2,$3,$4,$5,$6,'waiting_admission')",
      [
        randomUUID(),
        row.id,
        actor.organizationId,
        actor.branchId,
        actor.principalId,
        request.reason,
      ],
    );
    await this.scheduleUnpaidCancellation(client, actor, row.id);
    return this.cancellationView(client, actor, row.id);
  }

  /**
   * Trusted server port (no HTTP principal): durably cancel an unpaid order that can never be
   * billed - refused at payment (stopped item, closed restaurant, released admission, sales
   * switched off) or unpaid past its TTL. Same intent and edge release protocol as a manager
   * cancellation, but it is a no-op once any payment history exists. Returns true when the order
   * now carries an unpaid cancellation.
   */
  async abandonUnpaidOrder(scopeInput: CommerceScope, orderId: string, reason: string) {
    const scope = parse(ScopeSchema, scopeInput);
    parse(UUIDSchema, orderId);
    parse(UnpaidCancellationRequestSchema, { orderId, reason });
    return transaction(this.pool, async (client) => {
      await boundary(client, scope);
      const row = await order(client, scope, orderId);
      if (
        (
          await client.query('SELECT 1 FROM commerce_cancellation_intents WHERE order_id=$1', [
            row.id,
          ])
        ).rowCount
      )
        return true;
      if (
        row.kitchen_effect_id ||
        row.attention_required ||
        row.total_minor === '0' ||
        (
          await client.query(
            `SELECT 1 FROM commerce_payment_attempts WHERE order_id=$1 UNION ALL SELECT 1 FROM commerce_captures WHERE order_id=$1 UNION ALL SELECT 1 FROM commerce_refunds WHERE order_id=$1 LIMIT 1`,
            [row.id],
          )
        ).rowCount
      )
        return false;
      await client.query(
        "INSERT INTO commerce_cancellation_intents(id,order_id,organization_id,branch_id,requested_by,reason,state) VALUES($1,$2,$3,$4,$5,$6,'waiting_admission')",
        [randomUUID(), row.id, scope.organizationId, scope.branchId, scope.principalId, reason],
      );
      await this.scheduleUnpaidCancellation(client, scope, row.id);
      // Releases a held combo gift once nothing can bill this order any more.
      await reconcile(client, await order(client, scope, row.id));
      return true;
    });
  }

  /** Trusted mobile port: published prices and first attempt are serialized with publication. */
  async startMobilePaymentAttempt(scopeInput: CommerceScope, key: string, input: unknown) {
    const scope = parse(ScopeSchema, scopeInput),
      request = parse(AttemptSchema, input);
    const changed = await transaction(this.pool, async (client) => {
      await boundary(client, scope);
      const row = await order(client, scope, request.orderId, scope.principalId);
      if (row.customer_id !== scope.principalId || row.snapshot.channel !== 'mobile')
        throw new CommerceError('FORBIDDEN');
      // An already attempted order owns its original amount forever, even after a republish.
      if (
        (
          await client.query(
            'SELECT 1 FROM commerce_payment_attempts WHERE order_id=$1 UNION ALL SELECT 1 FROM commerce_captures WHERE order_id=$1 LIMIT 1',
            [row.id],
          )
        ).rowCount
      )
        return false;
      const head = (
        await client.query<{ published_version: number | null }>(
          'SELECT published_version FROM catalog_branch_heads WHERE branch_id=$1 AND organization_id=$2 FOR SHARE',
          [scope.branchId, scope.organizationId],
        )
      ).rows[0];
      const quote = (
        await client.query<{ catalog_version: number | null }>(
          'SELECT catalog_version FROM commerce_quotes WHERE id=$1',
          [row.quote_id],
        )
      ).rows[0];
      if (!head || !quote?.catalog_version || quote.catalog_version !== head.published_version) {
        const cancellation = (
          await client.query<{ reason: string }>(
            'SELECT reason FROM commerce_cancellation_intents WHERE order_id=$1',
            [row.id],
          )
        ).rows[0];
        if (!cancellation)
          await this.queueUnpaidCancellation(client, scope, {
            orderId: row.id,
            reason: 'CATALOG_CHANGED_BEFORE_PAYMENT',
          });
        else if (cancellation.reason !== 'CATALOG_CHANGED_BEFORE_PAYMENT')
          throw new CommerceError('NOT_READY');
        return true;
      }
      await this.startAttempt(scope, key, request, null, client);
      return false;
    });
    // The durable release must commit before the customer is offered a new quote.
    if (changed) throw new MenuChangedError();
  }

  private async cancellationView(client: DatabaseClient, scope: Boundary, orderId: string) {
    const row = (
      await client.query(
        'SELECT * FROM commerce_cancellation_intents WHERE order_id=$1 AND organization_id=$2 AND branch_id=$3',
        [orderId, scope.organizationId, scope.branchId],
      )
    ).rows[0];
    if (!row) throw new CommerceError('NOT_FOUND');
    return UnpaidCancellationViewSchema.parse({
      cancellationId: row.id,
      orderId: row.order_id,
      state: row.state,
      releaseEventId: row.release_event_id,
      expectedEdgeVersion: row.expected_edge_version,
      resultEventId: row.result_event_id,
      resolutionCode: row.resolution_code,
    });
  }
  async readUnpaidCancellation(scopeInput: CommerceScope, orderId: string) {
    const scope = parse(ScopeSchema, scopeInput);
    parse(UUIDSchema, orderId);
    if (scope.role !== 'manager') throw new CommerceError('FORBIDDEN');
    return transaction(this.pool, async (client) => {
      await boundary(client, scope);
      return this.cancellationView(client, scope, orderId);
    });
  }
  /** Called inside authenticated admission/projection TX; never across HTTP. */
  async scheduleUnpaidCancellation(client: DatabaseClient, scope: Boundary, orderId: string) {
    const row = await order(client, scope, orderId);
    // The cashier released or cancelled a hold whose payment already arrived (the admission was
    // still queued): put it up for a refund now instead of leaving a paid order silently uncooked.
    if (
      !row.attention_required &&
      (await paidAfterRestaurantCancel(
        client,
        row,
        BigInt((await totals(client, row.id)).captured),
      ))
    ) {
      await issue(client, row, 'paid-after-restaurant-cancel', 'PAID_AFTER_RESTAURANT_CANCEL', {});
      await reconcile(client, row);
    }
    const intent = (
      await client.query(
        'SELECT * FROM commerce_cancellation_intents WHERE order_id=$1 FOR UPDATE',
        [orderId],
      )
    ).rows[0];
    if (!intent || intent.state !== 'waiting_admission') return;
    if (!row.admission_reservation_id) return;
    const p = (
      await client.query('SELECT * FROM cloud_fulfillment_projection WHERE order_id=$1', [row.id])
    ).rows[0];
    let problem: string | null = null;
    if (
      (
        await client.query('SELECT 1 FROM commerce_payment_attempts WHERE order_id=$1 LIMIT 1', [
          row.id,
        ])
      ).rowCount ||
      row.kitchen_effect_id
    )
      problem = 'PAYMENT_HISTORY';
    else if (
      !p ||
      p.device_id !== row.admission_device_id ||
      p.reservation_id !== row.admission_reservation_id
    )
      problem = 'ADMISSION_UNCONFIRMED';
    else if (p.state !== 'held') problem = 'EDGE_NOT_HELD';
    if (problem) {
      await client.query(
        "UPDATE commerce_cancellation_intents SET state='needs_review',resolution_code=$2,updated_at=clock_timestamp() WHERE id=$1",
        [intent.id, problem],
      );
      return;
    }
    const eventId = await emit(
      client,
      row.id,
      'unpaid-release:' + intent.id,
      'edge.admission_release_requested',
      {
        orderId: row.id,
        branchId: row.branch_id,
        reservationId: row.admission_reservation_id,
        quoteDigest: row.quote_digest,
        owner: 'cloud',
        expectedVersion: p.version,
        reason: intent.reason,
      },
    );
    await client.query(
      "UPDATE commerce_cancellation_intents SET state='release_pending',release_event_id=$2,expected_edge_version=$3,reservation_id=$4,updated_at=clock_timestamp() WHERE id=$1",
      [intent.id, eventId, p.version, row.admission_reservation_id],
    );
  }
  async startPaymentAttempt(scope: CommerceScope, key: string, input: unknown) {
    return this.startAttempt(scope, key, input, null);
  }
  /** Kiosk QR is paid before edge admission by the owner's explicit policy.
   * This trusted port is not a caller-supplied skip flag. Other rails keep admission. */
  async startKioskQrPaymentAttempt(scope: CommerceScope, key: string, input: unknown) {
    return this.startAttempt(scope, key, input, 'kaspi-qr');
  }
  /**
   * ADR-0018: the kiosk's own Kaspi Smart POS terminal ('kaspi-pos') follows the kiosk QR policy
   * (payment before edge admission, original non-ended guest). Runs inside the caller's
   * transaction so the terminal attempt row is created atomically with the payment attempt.
   */
  async startKioskTerminalPaymentAttempt(
    scope: CommerceScope,
    key: string,
    input: unknown,
    client: DatabaseClient,
  ) {
    return this.startAttempt(scope, key, input, 'kaspi-pos', client);
  }
  private async startAttempt(
    scope: CommerceScope,
    key: string,
    input: unknown,
    kioskRail: 'kaspi-qr' | 'kaspi-pos' | null,
    db?: DatabaseClient,
  ) {
    const kioskQr = kioskRail !== null;
    const request = parse(AttemptSchema, input);
    return this.command(
      scope,
      key,
      'attempt',
      request,
      async (client, actor) => {
        const row = await order(
          client,
          actor,
          request.orderId,
          actor.role === 'manager' ? undefined : actor.principalId,
        );
        if (kioskQr) {
          const guest = await client.query(
            `SELECT 1 FROM kiosk_sessions s JOIN kiosk_devices d ON d.id=s.device_id
           JOIN commerce_provider_accounts a ON a.id=$4
           JOIN commerce_orders o ON o.id=$5
           WHERE s.id=$1 AND s.organization_id=$2 AND s.branch_id=$3
            AND s.ended_at IS NULL AND s.created_at<=o.created_at
            AND s.expires_at>o.created_at AND d.active
            AND a.provider=$6`,
            [
              row.principal_id,
              row.organization_id,
              row.branch_id,
              request.providerAccountId,
              row.id,
              kioskRail,
            ],
          );
          if (row.customer_id !== null || row.snapshot.channel !== 'kiosk' || !guest.rowCount)
            throw new CommerceError('FORBIDDEN');
        }
        if (
          (
            await client.query('SELECT 1 FROM commerce_cancellation_intents WHERE order_id=$1', [
              row.id,
            ])
          ).rowCount
        )
          throw new CommerceError('NOT_READY');
        // A cloud channel order needs its branch still in mode 'cloud' and a free display
        // number; the cashier and its reservation play no part (ADR-0014 S4).
        const cloud = await cloudChannelOrder(client, row.id);
        if (
          cloud &&
          ((await cloudChannelEpoch(client, row.branch_id)) === null ||
            !(await cloudChannelNumberFree(client, row.branch_id, cloud.channel)))
        )
          throw new CommerceError('NOT_READY');
        // A transport-owned admission may have been released/cancelled by its edge.
        // The order lock serializes this decision with incoming fulfillment facts.
        const transport = cloud
          ? undefined
          : (
              await client.query<{ device_id: string; active: boolean }>(
                // A point whose server was retired (cloud089) still has a transport: inactive, not «none».
                'SELECT device_id,active FROM fulfillment_transport_bindings WHERE branch_id=$1 ORDER BY created_at DESC LIMIT 1 FOR SHARE',
                [actor.branchId],
              )
            ).rows[0];
        if (transport) {
          if (!transport.active) throw new CommerceError('NOT_READY');
          const admission = (
            await client.query<{ state: string; device_id: string; reservation_id: string }>(
              'SELECT state,device_id,reservation_id FROM cloud_fulfillment_projection WHERE order_id=$1',
              [row.id],
            )
          ).rows[0];
          if (
            (!admission && !kioskQr) ||
            (admission &&
              (admission.state !== 'held' ||
                admission.device_id !== transport.device_id ||
                admission.device_id !== row.admission_device_id ||
                admission.reservation_id !== row.admission_reservation_id))
          )
            throw new CommerceError('NOT_READY');
        }
        await account(
          client,
          actor,
          request.providerAccountId,
          'payment',
          true,
          row.snapshot.legalEntityId,
        );
        if ((!row.admission_reservation_id && !kioskQr && !cloud) || row.attention_required)
          throw new CommerceError('NOT_READY');
        const money = await totals(client, row.id);
        if (BigInt(money.captured) > 0n) throw new CommerceError('NOT_READY');
        if (
          (
            await client.query(
              "SELECT 1 FROM commerce_payment_attempts WHERE order_id=$1 AND state IN ('pending','unknown')",
              [row.id],
            )
          ).rowCount
        )
          throw new CommerceError('NOT_READY');
        await assertComboGiftPayable(client, row.id, row.snapshot);
        const intent = (
          await client.query<{ id: string }>(
            'SELECT id FROM commerce_payment_intents WHERE order_id=$1',
            [row.id],
          )
        ).rows[0]!;
        const id = randomUUID();
        await client.query(
          'INSERT INTO commerce_payment_attempts(id,intent_id,order_id,account_id,intended_minor) VALUES($1,$2,$3,$4,$5)',
          [id, intent.id, row.id, request.providerAccountId, row.total_minor],
        );
        await emit(client, row.id, 'payment:' + id, 'payment.submit_requested', {
          attemptId: id,
          orderId: row.id,
          accountId: request.providerAccountId,
          amountMinor: row.total_minor,
          currency: row.currency,
          externalReference: id,
        });
        await reconcile(client, row);
        return { attemptId: id, orderId: row.id, amountMinor: row.total_minor, state: 'pending' };
      },
      false,
      db,
    );
  }

  private async observation<T>(
    providerInput: TrustedProvider,
    kind: 'payment' | 'refund' | 'fiscal',
    event: { eventId: string },
    run: (client: DatabaseClient, provider: TrustedProvider) => Promise<T>,
    db?: DatabaseClient,
  ) {
    const provider = parse(ProviderSchema, providerInput);
    const execute = async (client: DatabaseClient) => {
      // Disabled accounts still accept observations for their in-flight effects.
      await account(client, provider, provider.accountId, kind === 'fiscal' ? 'fiscal' : 'payment');
      await lock(client, ['provider', provider.accountId, kind, event.eventId]);
      const old = (
        await client.query<{ request_digest: string; result: T }>(
          'SELECT request_digest,result FROM commerce_provider_inbox WHERE account_id=$1 AND event_kind=$2 AND event_id=$3',
          [provider.accountId, kind, event.eventId],
        )
      ).rows[0];
      if (old) {
        if (old.request_digest !== digest(event)) throw new CommerceError('CONFLICT');
        return old.result;
      }
      const result = await run(client, provider);
      await client.query(
        'INSERT INTO commerce_provider_inbox(account_id,event_kind,event_id,request_digest,observation,result) VALUES($1,$2,$3,$4,$5,$6)',
        [provider.accountId, kind, event.eventId, digest(event), event, result],
      );
      return result;
    };
    return db ? execute(db) : transaction(this.pool, execute);
  }
  async observePayment(provider: TrustedProvider, input: unknown) {
    return this.observePaymentWith(provider, input);
  }
  /** Same observation inside the caller's transaction (kiosk-attested terminal results). */
  async observePaymentInTransaction(
    client: DatabaseClient,
    provider: TrustedProvider,
    input: unknown,
  ) {
    return this.observePaymentWith(provider, input, client);
  }
  private async observePaymentWith(provider: TrustedProvider, input: unknown, db?: DatabaseClient) {
    const event = parse(PaymentObservationSchema, input);
    return this.observation(
      provider,
      'payment',
      event,
      async (client, trusted) => {
        const hint = (
          await client.query<AttemptRow>(
            'SELECT * FROM commerce_payment_attempts WHERE id=$1 AND account_id=$2',
            [event.attemptId, trusted.accountId],
          )
        ).rows[0];
        if (!hint) throw new CommerceError('NOT_FOUND');
        const row = await order(client, trusted, hint.order_id);
        const attempt = (
          await client.query<AttemptRow>('SELECT * FROM commerce_payment_attempts WHERE id=$1', [
            hint.id,
          ])
        ).rows[0]!;
        if (event.outcome === 'captured') {
          const inserted = await client.query<{ id: string }>(
            'INSERT INTO commerce_captures(id,order_id,attempt_id,account_id,operation_id,amount_minor,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(account_id,operation_id) DO NOTHING RETURNING id',
            [
              randomUUID(),
              row.id,
              attempt.id,
              trusted.accountId,
              event.operationId,
              event.amountMinor,
              event.occurredAt,
            ],
          );
          const existing = (
            await client.query<{
              id: string;
              order_id: string;
              attempt_id: string;
              amount_minor: string;
            }>('SELECT * FROM commerce_captures WHERE account_id=$1 AND operation_id=$2', [
              trusted.accountId,
              event.operationId,
            ])
          ).rows[0]!;
          if (
            existing.order_id !== row.id ||
            existing.attempt_id !== attempt.id ||
            existing.amount_minor !== event.amountMinor
          ) {
            await issue(
              client,
              row,
              'capture-conflict:' + digest(event.operationId),
              'CAPTURE_REFERENCE_CONFLICT',
              { operationId: event.operationId, existingOrderId: existing.order_id },
            );
          } else {
            await client.query(
              "UPDATE commerce_payment_attempts SET state='succeeded' WHERE id=$1",
              [attempt.id],
            );
            if (inserted.rowCount)
              await emit(client, row.id, 'capture:' + existing.id, 'payment.capture_recorded', {
                orderId: row.id,
                captureId: existing.id,
                amountMinor: event.amountMinor,
              });
            if (BigInt((await totals(client, row.id)).captured) < BigInt(row.total_minor))
              await emit(
                client,
                row.id,
                'payment-resolution:' + attempt.id,
                'payment.reconcile_requested',
                { attemptId: attempt.id, accountId: trusted.accountId },
              );
          }
        } else {
          const rank: Record<string, number> = { pending: 0, unknown: 1, failed: 2, succeeded: 3 };
          if (rank[event.outcome]! > rank[attempt.state]!)
            await client.query('UPDATE commerce_payment_attempts SET state=$2 WHERE id=$1', [
              attempt.id,
              event.outcome,
            ]);
          if (
            event.outcome === 'unknown' &&
            attempt.state !== 'succeeded' &&
            attempt.state !== 'failed'
          )
            await emit(
              client,
              row.id,
              'payment-resolution:' + attempt.id,
              'payment.reconcile_requested',
              { attemptId: attempt.id, accountId: trusted.accountId },
            );
        }
        return reconcile(client, row);
      },
      db,
    );
  }
  async requestRefund(scope: CommerceScope, key: string, input: unknown, db?: DatabaseClient) {
    const request = parse(RefundRequestSchema, input);
    return this.command(
      scope,
      key,
      'refund',
      request,
      async (client, actor) => {
        const row = await order(client, actor, request.orderId);
        if (row.kitchen_effect_id && request.fulfillmentPolicy !== 'manager_reviewed')
          throw new CommerceError('NOT_READY');
        const capture = (
          await client.query<{ id: string; account_id: string; amount_minor: string }>(
            'SELECT * FROM commerce_captures WHERE id=$1 AND order_id=$2',
            [request.captureId, row.id],
          )
        ).rows[0];
        if (!capture) throw new CommerceError('NOT_FOUND');
        const balance = (
          await client.query<{ refunded: string; reserved: string }>(
            `SELECT
        COALESCE((SELECT SUM(e.amount_minor) FROM commerce_refund_effects e JOIN commerce_refunds r ON r.id=e.refund_id WHERE r.capture_id=$1),0)::text refunded,
        COALESCE((SELECT SUM(amount_minor) FROM commerce_refunds WHERE capture_id=$1 AND state IN ('pending','unknown')),0)::text reserved`,
            [capture.id],
          )
        ).rows[0]!;
        if (
          BigInt(request.amountMinor) + BigInt(balance.refunded) + BigInt(balance.reserved) >
          BigInt(capture.amount_minor)
        )
          throw new CommerceError('REFUND_LIMIT');
        await account(
          client,
          actor,
          capture.account_id,
          'payment',
          true,
          row.snapshot.legalEntityId,
        );
        const id = randomUUID();
        await client.query(
          'INSERT INTO commerce_refunds(id,order_id,capture_id,account_id,principal_id,amount_minor,reason,fulfillment_policy) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
          [
            id,
            row.id,
            capture.id,
            capture.account_id,
            actor.principalId,
            request.amountMinor,
            request.reason,
            request.fulfillmentPolicy,
          ],
        );
        await recordComboRefundLines(client, row.id, id, request.amountMinor, request.items);
        await emit(client, row.id, 'refund:' + id, 'refund.submit_requested', {
          refundId: id,
          orderId: row.id,
          captureId: capture.id,
          accountId: capture.account_id,
          amountMinor: request.amountMinor,
          externalReference: id,
        });
        await reconcile(client, row);
        return {
          refundId: id,
          orderId: row.id,
          amountMinor: request.amountMinor,
          state: 'pending',
        };
      },
      true,
      db,
    );
  }
  /**
   * Manager-only: record a refund staff already made by hand in Kaspi Pay (no refund adapter
   * exists). The Kaspi operation reference is the effect's operation id, so one bank refund is
   * recorded once. The refund is completed in the ledger at once; combo stamps/gifts follow the
   * same confirmed-refund rules as an adapter refund. No bank call is made.
   */
  async registerManualRefund(
    scope: CommerceScope,
    key: string,
    input: unknown,
    db?: DatabaseClient,
  ) {
    const request = parse(ManualRefundSchema, input);
    const operationId = 'manual:' + request.bankReference.replace(/\s+/gu, ' ');
    return this.command(
      scope,
      key,
      'manual_refund',
      request,
      async (client, actor) => {
        const row = await order(client, actor, request.orderId);
        const capture = (
          await client.query<{ id: string; account_id: string; amount_minor: string }>(
            'SELECT id,account_id,amount_minor::text FROM commerce_captures WHERE id=$1 AND order_id=$2',
            [request.captureId, row.id],
          )
        ).rows[0];
        if (!capture) throw new CommerceError('NOT_FOUND');
        // Staff may refund after the account was disabled; the scope must still match.
        await account(
          client,
          actor,
          capture.account_id,
          'payment',
          false,
          row.snapshot.legalEntityId,
        );
        if (
          (
            await client.query(
              'SELECT 1 FROM commerce_refund_effects WHERE account_id=$1 AND operation_id=$2',
              [capture.account_id, operationId],
            )
          ).rowCount
        )
          throw new CommerceError('CONFLICT');
        let refundId: string;
        if (request.refundId) {
          // Resolve a request left pending by the old adapter button: same amount, same lines.
          if (request.items) throw new CommerceError('INVALID');
          const refund = (
            await client.query<RefundRow>(
              'SELECT * FROM commerce_refunds WHERE id=$1 AND order_id=$2 AND capture_id=$3 FOR UPDATE',
              [request.refundId, row.id, capture.id],
            )
          ).rows[0];
          if (!refund) throw new CommerceError('NOT_FOUND');
          if (refund.state !== 'pending' && refund.state !== 'unknown')
            throw new CommerceError('CONFLICT');
          if (refund.amount_minor !== request.amountMinor) throw new CommerceError('INVALID');
          refundId = refund.id;
        } else {
          const balance = (
            await client.query<{ refunded: string; reserved: string }>(
              `SELECT
          COALESCE((SELECT SUM(e.amount_minor) FROM commerce_refund_effects e JOIN commerce_refunds r ON r.id=e.refund_id WHERE r.capture_id=$1),0)::text refunded,
          COALESCE((SELECT SUM(amount_minor) FROM commerce_refunds WHERE capture_id=$1 AND state IN ('pending','unknown')),0)::text reserved`,
              [capture.id],
            )
          ).rows[0]!;
          if (
            BigInt(request.amountMinor) + BigInt(balance.refunded) + BigInt(balance.reserved) >
            BigInt(capture.amount_minor)
          )
            throw new CommerceError('REFUND_LIMIT');
          refundId = randomUUID();
          await client.query(
            "INSERT INTO commerce_refunds(id,order_id,capture_id,account_id,principal_id,amount_minor,reason,fulfillment_policy) VALUES($1,$2,$3,$4,$5,$6,$7,'manager_reviewed')",
            [
              refundId,
              row.id,
              capture.id,
              capture.account_id,
              actor.principalId,
              request.amountMinor,
              request.reason,
            ],
          );
          await recordComboRefundLines(
            client,
            row.id,
            refundId,
            request.amountMinor,
            request.items,
          );
        }
        const effectId = randomUUID();
        await client.query(
          'INSERT INTO commerce_refund_effects(id,refund_id,order_id,account_id,operation_id,amount_minor,occurred_at) VALUES($1,$2,$3,$4,$5,$6,clock_timestamp())',
          [effectId, refundId, row.id, capture.account_id, operationId, request.amountMinor],
        );
        await client.query("UPDATE commerce_refunds SET state='succeeded' WHERE id=$1", [refundId]);
        const hasSale = (
          await client.query(
            "SELECT 1 FROM commerce_fiscal_documents WHERE order_id=$1 AND kind='sale'",
            [row.id],
          )
        ).rowCount;
        // Receipt-less pilots never had a sale receipt, so no refund receipt is owed either.
        if (hasSale) await fiscalDocument(client, row, 'refund', effectId, request.amountMinor);
        else if (row.fiscal_policy === 'required' && !(await cloudChannelOrder(client, row.id)))
          await issue(client, row, 'refund-no-sale:' + refundId, 'REFUND_WITHOUT_SALE_DOCUMENT', {
            refundId,
          });
        await emit(client, row.id, 'refund-recorded:' + effectId, 'refund.effect_recorded', {
          orderId: row.id,
          refundId,
          effectId,
          amountMinor: request.amountMinor,
          manual: true,
        });
        await reconcile(client, row);
        return {
          refundId,
          orderId: row.id,
          amountMinor: request.amountMinor,
          state: 'succeeded' as const,
          bankReference: request.bankReference,
        };
      },
      true,
      db,
    );
  }
  /** Manager-only: withdraw a refund request no adapter ever sent (no money moved). */
  async withdrawRefundRequest(
    scope: CommerceScope,
    key: string,
    input: unknown,
    db?: DatabaseClient,
  ) {
    const request = parse(RefundWithdrawalSchema, input);
    return this.command(
      scope,
      key,
      'refund_withdrawal',
      request,
      async (client, actor) => {
        const row = await order(client, actor, request.orderId);
        const refund = (
          await client.query<RefundRow>(
            'SELECT * FROM commerce_refunds WHERE id=$1 AND order_id=$2 FOR UPDATE',
            [request.refundId, row.id],
          )
        ).rows[0];
        if (!refund) throw new CommerceError('NOT_FOUND');
        if (
          refund.state !== 'pending' ||
          (
            await client.query('SELECT 1 FROM commerce_refund_effects WHERE refund_id=$1', [
              refund.id,
            ])
          ).rowCount
        )
          throw new CommerceError('CONFLICT');
        await client.query("UPDATE commerce_refunds SET state='failed' WHERE id=$1", [refund.id]);
        await reconcile(client, row);
        return { refundId: refund.id, orderId: row.id, state: 'failed' as const };
      },
      true,
      db,
    );
  }
  async observeRefund(provider: TrustedProvider, input: unknown) {
    const event = parse(RefundObservationSchema, input);
    return this.observation(provider, 'refund', event, async (client, trusted) => {
      const hint = (
        await client.query<RefundRow>(
          'SELECT * FROM commerce_refunds WHERE id=$1 AND account_id=$2',
          [event.refundId, trusted.accountId],
        )
      ).rows[0];
      if (!hint) throw new CommerceError('NOT_FOUND');
      const row = await order(client, trusted, hint.order_id);
      const refund = (
        await client.query<RefundRow>('SELECT * FROM commerce_refunds WHERE id=$1', [hint.id])
      ).rows[0]!;
      if (event.outcome === 'succeeded') {
        const inserted = await client.query<{ id: string }>(
          'INSERT INTO commerce_refund_effects(id,refund_id,order_id,account_id,operation_id,amount_minor,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(account_id,operation_id) DO NOTHING RETURNING id',
          [
            randomUUID(),
            refund.id,
            row.id,
            trusted.accountId,
            event.operationId,
            event.amountMinor,
            event.occurredAt,
          ],
        );
        const existing = (
          await client.query<{ id: string; refund_id: string; amount_minor: string }>(
            'SELECT * FROM commerce_refund_effects WHERE account_id=$1 AND operation_id=$2',
            [trusted.accountId, event.operationId],
          )
        ).rows[0]!;
        if (existing.refund_id !== refund.id || existing.amount_minor !== event.amountMinor)
          await issue(
            client,
            row,
            'refund-conflict:' + digest(event.operationId),
            'REFUND_REFERENCE_CONFLICT',
            { operationId: event.operationId },
          );
        else {
          await client.query("UPDATE commerce_refunds SET state='succeeded' WHERE id=$1", [
            refund.id,
          ]);
          const count = (
            await client.query<{ count: string }>(
              'SELECT COUNT(*)::text count FROM commerce_refund_effects WHERE refund_id=$1',
              [refund.id],
            )
          ).rows[0]!;
          if (event.amountMinor !== refund.amount_minor || Number(count.count) > 1)
            await issue(client, row, 'refund-amount:' + refund.id, 'UNEXPECTED_REFUND_EFFECT', {
              refundId: refund.id,
            });
          if (inserted.rowCount) {
            // Preserve every actual refund; uncertain legal corrections remain
            // visible for review instead of issuing a guessed fiscal document.
            if (event.amountMinor === refund.amount_minor && Number(count.count) === 1) {
              const hasSale = (
                await client.query(
                  "SELECT 1 FROM commerce_fiscal_documents WHERE order_id=$1 AND kind='sale'",
                  [row.id],
                )
              ).rowCount;
              if (hasSale)
                await fiscalDocument(client, row, 'refund', existing.id, event.amountMinor);
              else
                await issue(
                  client,
                  row,
                  'refund-no-sale:' + refund.id,
                  'REFUND_WITHOUT_SALE_DOCUMENT',
                  { refundId: refund.id },
                );
            }
            await emit(client, row.id, 'refund-recorded:' + existing.id, 'refund.effect_recorded', {
              orderId: row.id,
              refundId: refund.id,
              effectId: existing.id,
              amountMinor: event.amountMinor,
            });
          }
        }
      } else {
        const rank: Record<string, number> = { pending: 0, unknown: 1, failed: 2, succeeded: 3 };
        if (rank[event.outcome]! > rank[refund.state]!)
          await client.query('UPDATE commerce_refunds SET state=$2 WHERE id=$1', [
            refund.id,
            event.outcome,
          ]);
        if (
          event.outcome === 'unknown' &&
          refund.state !== 'succeeded' &&
          refund.state !== 'failed'
        )
          await emit(
            client,
            row.id,
            'refund-resolution:' + refund.id,
            'refund.reconcile_requested',
            { refundId: refund.id, accountId: trusted.accountId },
          );
      }
      return reconcile(client, row);
    });
  }
  async observeFiscal(provider: TrustedProvider, input: unknown) {
    const event = parse(FiscalObservationSchema, input);
    return this.observation(provider, 'fiscal', event, async (client, trusted) => {
      const hint = (
        await client.query<FiscalRow>(
          'SELECT * FROM commerce_fiscal_documents WHERE id=$1 AND account_id=$2',
          [event.documentId, trusted.accountId],
        )
      ).rows[0];
      if (!hint) throw new CommerceError('NOT_FOUND');
      const row = await order(client, trusted, hint.order_id);
      const document = (
        await client.query<FiscalRow>('SELECT * FROM commerce_fiscal_documents WHERE id=$1', [
          hint.id,
        ])
      ).rows[0]!;
      if (event.outcome === 'issued') {
        const inserted = await client.query<{ id: string }>(
          'INSERT INTO commerce_fiscal_effects(id,document_id,order_id,account_id,provider_document_id,fiscal_mark,receipt_url,amount_minor,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(account_id,provider_document_id) DO NOTHING RETURNING id',
          [
            randomUUID(),
            document.id,
            row.id,
            trusted.accountId,
            event.providerDocumentId,
            event.fiscalMark,
            event.receiptUrl,
            event.amountMinor,
            event.occurredAt,
          ],
        );
        const existing = (
          await client.query<{ document_id: string; amount_minor: string; fiscal_mark: string }>(
            'SELECT * FROM commerce_fiscal_effects WHERE account_id=$1 AND provider_document_id=$2',
            [trusted.accountId, event.providerDocumentId],
          )
        ).rows[0]!;
        if (
          existing.document_id !== document.id ||
          existing.amount_minor !== event.amountMinor ||
          existing.fiscal_mark !== event.fiscalMark
        )
          await issue(
            client,
            row,
            'fiscal-conflict:' + digest(event.providerDocumentId),
            'FISCAL_REFERENCE_CONFLICT',
            { providerDocumentId: event.providerDocumentId },
          );
        else {
          const count = (
            await client.query<{ count: string }>(
              'SELECT COUNT(*)::text count FROM commerce_fiscal_effects WHERE document_id=$1',
              [document.id],
            )
          ).rows[0]!;
          if (event.amountMinor !== document.amount_minor || Number(count.count) > 1)
            await issue(client, row, 'fiscal-amount:' + document.id, 'UNEXPECTED_FISCAL_EFFECT', {
              documentId: document.id,
            });
          await client.query("UPDATE commerce_fiscal_documents SET state='issued' WHERE id=$1", [
            document.id,
          ]);
          if (inserted.rowCount)
            await emit(client, row.id, 'fiscal-issued:' + document.id, 'fiscal.issued', {
              orderId: row.id,
              documentId: document.id,
              kind: document.kind,
            });
        }
      } else {
        const rank: Record<string, number> = {
          queued: 0,
          pending: 1,
          unknown: 2,
          failed: 3,
          issued: 4,
        };
        if (rank[event.outcome]! > rank[document.state]!)
          await client.query('UPDATE commerce_fiscal_documents SET state=$2 WHERE id=$1', [
            document.id,
            event.outcome,
          ]);
        if (
          event.outcome === 'unknown' &&
          document.state !== 'issued' &&
          document.state !== 'failed'
        )
          await emit(
            client,
            row.id,
            'fiscal-resolution:' + document.id,
            'fiscal.reconcile_requested',
            { documentId: document.id, accountId: trusted.accountId },
          );
      }
      return reconcile(client, row);
    });
  }
  async readOrder(scopeInput: CommerceScope, id: string) {
    const scope = parse(ScopeSchema, scopeInput);
    parse(UUIDSchema, id);
    return transaction(this.pool, async (client) => {
      const row = await order(
        client,
        scope,
        id,
        scope.role === 'manager' ? undefined : scope.principalId,
      );
      return {
        orderId: row.id,
        quoteId: row.quote_id,
        branchId: row.branch_id,
        owner: 'cloud',
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        state: row.state,
        version: row.version,
        totalMinor: row.total_minor,
        currency: row.currency,
        snapshot: row.snapshot,
        attentionRequired: row.attention_required,
        kitchenEffectId: row.kitchen_effect_id,
        fiscalPolicy: row.fiscal_policy,
        money: await totals(client, id),
        attempts: (
          await client.query<AttemptRow>(
            'SELECT * FROM commerce_payment_attempts WHERE order_id=$1 ORDER BY created_at,id',
            [id],
          )
        ).rows,
        captures: (
          await client.query(
            'SELECT * FROM commerce_captures WHERE order_id=$1 ORDER BY received_at,id',
            [id],
          )
        ).rows,
        refunds: (
          await client.query<RefundRow>(
            'SELECT * FROM commerce_refunds WHERE order_id=$1 ORDER BY created_at,id',
            [id],
          )
        ).rows,
        fiscalDocuments: (
          await client.query<FiscalRow>(
            'SELECT * FROM commerce_fiscal_documents WHERE order_id=$1 ORDER BY created_at,id',
            [id],
          )
        ).rows,
        issues: (
          await client.query(
            'SELECT code,details FROM commerce_reconciliation_issues WHERE order_id=$1 ORDER BY created_at,id',
            [id],
          )
        ).rows,
      };
    });
  }
  /** Internal branch worker: leasing is at-least-once; adapters must reconcile timeouts. */
  async claimOutbox(scopeInput: CommerceScope, input: unknown) {
    const scope = parse(ScopeSchema, scopeInput),
      request = parse(LeaseSchema, input);
    if (scope.role !== 'manager') throw new CommerceError('FORBIDDEN');
    return transaction(this.pool, async (client) => {
      await boundary(client, scope);
      const token = randomUUID();
      return (
        await client.query(
          `WITH selected AS (
        SELECT e.id FROM commerce_outbox e JOIN commerce_orders o ON o.id=e.order_id
        WHERE o.organization_id=$1 AND o.branch_id=$2 AND e.acknowledged_at IS NULL AND (e.lease_until IS NULL OR e.lease_until<clock_timestamp())
        AND (e.event_type NOT IN ('edge.admission_requested','edge.kitchen_admission_requested','edge.admission_release_requested') OR NOT EXISTS (SELECT 1 FROM fulfillment_transport_bindings b WHERE b.branch_id=o.branch_id))
        AND (e.event_type NOT IN ('payment.submit_requested','edge.kitchen_admission_requested') OR NOT EXISTS(SELECT 1 FROM commerce_cancellation_intents i WHERE i.order_id=o.id))
        AND (e.event_type NOT IN ('payment.submit_requested','refund.submit_requested','fiscal.submit_requested','edge.kitchen_admission_requested') OR NOT o.attention_required)
        AND (e.event_type NOT IN ('payment.submit_requested','refund.submit_requested','fiscal.submit_requested') OR EXISTS(SELECT 1 FROM commerce_provider_accounts a WHERE a.id=(e.payload->>'accountId')::uuid AND a.enabled))
        AND (e.event_type<>'payment.submit_requested' OR EXISTS(SELECT 1 FROM commerce_payment_attempts a WHERE a.id=(e.payload->>'attemptId')::uuid AND a.state='pending'))
        AND (e.event_type<>'refund.submit_requested' OR EXISTS(SELECT 1 FROM commerce_refunds r WHERE r.id=(e.payload->>'refundId')::uuid AND r.state='pending'))
        AND (e.event_type<>'fiscal.submit_requested' OR EXISTS(SELECT 1 FROM commerce_fiscal_documents d WHERE d.id=(e.payload->>'documentId')::uuid AND d.state IN ('queued','pending')))
        AND (e.event_type<>'edge.kitchen_admission_requested' OR NOT EXISTS(SELECT 1 FROM commerce_refunds r WHERE r.order_id=o.id AND r.state<>'failed'))
        AND (e.event_type<>'edge.kitchen_admission_requested' OR EXISTS(SELECT 1 FROM devices d WHERE d.id=o.admission_device_id AND d.branch_id=o.branch_id AND d.status='active'))
        ORDER BY e.sequence LIMIT $3 FOR UPDATE OF e SKIP LOCKED)
        UPDATE commerce_outbox e SET lease_worker=$4,lease_token=$5,lease_until=clock_timestamp()+$6*interval '1 second',attempts=attempts+1
        FROM selected s WHERE e.id=s.id RETURNING e.*`,
          [
            scope.organizationId,
            scope.branchId,
            request.limit,
            request.workerId,
            token,
            request.leaseSeconds,
          ],
        )
      ).rows;
    });
  }
  async acknowledgeOutbox(scopeInput: CommerceScope, input: unknown) {
    const scope = parse(ScopeSchema, scopeInput),
      request = parse(AckSchema, input);
    if (scope.role !== 'manager') throw new CommerceError('FORBIDDEN');
    const result = await this.pool.query(
      `UPDATE commerce_outbox e SET acknowledged_at=COALESCE(e.acknowledged_at,clock_timestamp()) FROM commerce_orders o WHERE e.order_id=o.id AND o.organization_id=$1 AND o.branch_id=$2 AND e.id=$3 AND (e.event_type NOT IN ('edge.admission_requested','edge.kitchen_admission_requested','edge.admission_release_requested') OR NOT EXISTS (SELECT 1 FROM fulfillment_transport_bindings b WHERE b.branch_id=o.branch_id)) AND e.lease_worker=$4 AND e.lease_token=$5 AND (e.lease_until>clock_timestamp() OR e.acknowledged_at IS NOT NULL) RETURNING e.id`,
      [scope.organizationId, scope.branchId, request.eventId, request.workerId, request.leaseToken],
    );
    if (!result.rowCount) throw new CommerceError('CONFLICT');
    return { eventId: request.eventId, acknowledged: true };
  }
}
