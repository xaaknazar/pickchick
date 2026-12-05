import { randomUUID } from 'node:crypto';
import {
  EdgeMenuFeatureSchema,
  EdgeMenuStateQuerySchema,
  MenuAckSchema,
  MenuPublishedSchema,
  MenuSnapshotSchema,
  menuAckResult,
} from '@pickchick/contracts';
import type { EdgeMenuFeature, EdgeMenuStateQuery, MenuPublished } from '@pickchick/contracts';
import { transaction } from '@pickchick/database';
import type { DatabaseClient, DatabasePool } from '@pickchick/database';
import { authenticateDevice } from './identity.js';
import type { DeviceAuth } from './identity.js';
import { canonicalJson, hashJson, SyncError } from './common.js';
import {
  withoutAggregatorPrices,
  withoutComboStopLinks,
  withoutWoltPrices,
} from './catalog-projection.js';
import type { MenuSnapshot } from '@pickchick/contracts';

/**
 * Menu features from the edge's `menu_features` query value. Lenient on purpose: unknown or
 * future values are ignored and anything malformed means "none", never an error, so a newer
 * edge keeps working against this cloud.
 */
export function edgeMenuFeatures(value: unknown): EdgeMenuFeature[] {
  if (typeof value !== 'string' || value.length > 200) return [];
  return [
    ...new Set(
      value.split(',').flatMap((part) => {
        const parsed = EdgeMenuFeatureSchema.safeParse(part);
        return parsed.success ? [parsed.data] : [];
      }),
    ),
  ];
}

/**
 * The cashier fields of each menu feature and the function removing them. Every feature in
 * EdgeMenuFeatureSchema must be listed (the Record type enforces it); each stripper returns the
 * same object when there is nothing to remove.
 */
const FEATURE_STRIPPERS: Readonly<Record<EdgeMenuFeature, (menu: MenuSnapshot) => MenuSnapshot>> = {
  combo_stops: withoutComboStopLinks,
  aggregator_prices: withoutAggregatorPrices,
  wolt_prices: withoutWoltPrices,
};

/**
 * Delivery form of a stored publication for the features an edge advertised. For every feature
 * the edge did not list (an installed edge parses the menu strictly and lists none) the fields
 * of that feature are removed and the checksum is the one of exactly that menu. A publication
 * with nothing to remove is returned unchanged (byte-identical reply).
 */
export function menuDeliveryForm(event: MenuPublished, features: readonly string[]): MenuPublished {
  let menu = event.payload.menu;
  for (const feature of EdgeMenuFeatureSchema.options)
    if (!features.includes(feature)) menu = FEATURE_STRIPPERS[feature](menu);
  if (menu === event.payload.menu) return event;
  return MenuPublishedSchema.parse({ ...event, payload: { menu, checksum: hashJson(menu) } });
}

/** Every subset of the known menu features: the forms an edge may have been given. */
function featureSubsets(): EdgeMenuFeature[][] {
  return EdgeMenuFeatureSchema.options.reduce<EdgeMenuFeature[][]>(
    (subsets, feature) => [...subsets, ...subsets.map((subset) => [...subset, feature])],
    [[]],
  );
}

/**
 * Checksums an ACK of this publication may carry: one per delivery form over the subsets of
 * {combo_stops, aggregator_prices, wolt_prices} (equal forms collapse). The stored checksum is
 * the form with every feature; an unmarked publication has exactly one.
 */
export function menuDeliveryChecksums(event: MenuPublished): Set<string> {
  return new Set(
    featureSubsets().map((features) => menuDeliveryForm(event, features).payload.checksum),
  );
}

const eventColumns = `event_id, producer_id, producer_sequence, branch_id, aggregate_type,
  aggregate_id, aggregate_version, schema_version, event_type, payload, occurred_at, correlation_id, causation_id`;

async function readEvent(client: DatabaseClient, eventId: string): Promise<MenuPublished> {
  const result = await client.query(
    `SELECT ${eventColumns} FROM outbox_events WHERE event_id = $1`,
    [eventId],
  );
  const row = result.rows[0];
  if (!row) throw new SyncError('NOT_FOUND');
  return MenuPublishedSchema.parse({
    ...row,
    aggregate_version: Number(row.aggregate_version),
    occurred_at: row.occurred_at.toISOString(),
  });
}

// Local operator command; release UUID is the idempotency key. Publication is never activation.
export async function publishMenu(pool: DatabasePool, input: unknown): Promise<MenuPublished> {
  const parsed = MenuSnapshotSchema.safeParse(input);
  if (!parsed.success) throw new SyncError('INVALID_REQUEST');
  const menu = parsed.data;
  if (
    Buffer.byteLength(canonicalJson(menu)) > 2_000_000 ||
    new Set(menu.items.map((item) => item.variant_id)).size !== menu.items.length
  ) {
    throw new SyncError('INVALID_REQUEST');
  }
  return transaction(pool, (client) => publishMenuInTransaction(client, menu));
}

export interface PublishMenuOptions {
  /**
   * Highest menu version already active outside cloud history (the edge-reported version).
   * The new version must then be exactly max(cloud versions, floorVersion) + 1.
   */
  floorVersion?: number;
}

/** Caller must hold a transaction; publication and CMS source commit atomically. */
export async function publishMenuInTransaction(
  client: DatabaseClient,
  input: unknown,
  options: PublishMenuOptions = {},
): Promise<MenuPublished> {
  const parsed = MenuSnapshotSchema.safeParse(input);
  if (!parsed.success) throw new SyncError('INVALID_REQUEST');
  const menu = parsed.data;
  if (
    Buffer.byteLength(canonicalJson(menu)) > 2_000_000 ||
    new Set(menu.items.map((item) => item.variant_id)).size !== menu.items.length
  )
    throw new SyncError('INVALID_REQUEST');

  const branch = await client.query('SELECT id FROM branches WHERE id = $1 FOR UPDATE', [
    menu.branch_id,
  ]);
  if (!branch.rowCount) throw new SyncError('NOT_FOUND');
  const existing = await client.query('SELECT payload FROM menu_releases WHERE id = $1', [
    menu.release_id,
  ]);
  if (existing.rowCount) {
    if (hashJson(existing.rows[0].payload) !== hashJson(menu)) throw new SyncError('CONFLICT');
    const event = await client.query(
      "SELECT event_id FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'menu.published'",
      [menu.release_id],
    );
    if (!event.rows[0]) throw new SyncError('CONFLICT'); // Legacy seed is not a publication command.
    return readEvent(client, event.rows[0].event_id);
  }
  const latest = await client.query(
    'SELECT coalesce(max(version), 0) AS version FROM menu_releases WHERE branch_id = $1',
    [menu.branch_id],
  );
  const floor = options.floorVersion ?? 0;
  if (!Number.isSafeInteger(floor) || floor < 0) throw new SyncError('INVALID_REQUEST');
  if (menu.version !== Math.max(Number(latest.rows[0].version), floor) + 1)
    throw new SyncError('CONFLICT');
  const checksum = hashJson(menu);
  await client.query(
    `INSERT INTO menu_releases(id, branch_id, version, schema_version, payload, checksum, published_at)
      VALUES ($1, $2, $3, 1, $4, $5, $6)`,
    [
      menu.release_id,
      menu.branch_id,
      menu.version,
      canonicalJson(menu),
      checksum,
      menu.published_at,
    ],
  );
  await client.query(
    'INSERT INTO menu_streams(branch_id, producer_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [menu.branch_id, randomUUID()],
  );
  const stream = await client.query(
    'UPDATE menu_streams SET last_sequence = last_sequence + 1 WHERE branch_id = $1 RETURNING producer_id, last_sequence',
    [menu.branch_id],
  );
  const event = MenuPublishedSchema.parse({
    event_id: randomUUID(),
    producer_id: stream.rows[0].producer_id,
    producer_sequence: stream.rows[0].last_sequence,
    branch_id: menu.branch_id,
    aggregate_type: 'menu_release',
    aggregate_id: menu.release_id,
    aggregate_version: menu.version,
    schema_version: 1,
    event_type: 'menu.published',
    payload: { menu, checksum },
    occurred_at: new Date().toISOString(),
    correlation_id: randomUUID(),
    causation_id: null,
  });
  await client.query(
    `INSERT INTO outbox_events(${eventColumns}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      event.event_id,
      event.producer_id,
      event.producer_sequence,
      event.branch_id,
      event.aggregate_type,
      event.aggregate_id,
      event.aggregate_version,
      event.schema_version,
      event.event_type,
      event.payload,
      event.occurred_at,
      event.correlation_id,
      event.causation_id,
    ],
  );
  return event;
}

/**
 * Records the menu the authenticated edge reports as active. The first reporting device owns
 * the row; reports from another device or with an older version are ignored (no fencing yet).
 */
async function recordEdgeMenuState(
  client: DatabaseClient,
  branchId: string,
  deviceId: string,
  state: EdgeMenuStateQuery,
) {
  await client.query(
    `INSERT INTO edge_menu_state AS s(branch_id, device_id, active_release_id, active_version, observed_at)
      VALUES ($1, $2, $3, $4, clock_timestamp())
      ON CONFLICT (branch_id) DO UPDATE SET active_release_id = EXCLUDED.active_release_id,
        active_version = EXCLUDED.active_version, observed_at = EXCLUDED.observed_at
      WHERE s.device_id = EXCLUDED.device_id AND EXCLUDED.active_version >= s.active_version`,
    [branchId, deviceId, state.active_release_id, state.active_version],
  );
}

export interface PullMenuOptions {
  /** Features the pulling edge advertised (edgeMenuFeatures); none for an installed edge. */
  features?: readonly string[];
}

export async function pullMenu(
  pool: DatabasePool,
  auth: DeviceAuth,
  state?: unknown,
  options: PullMenuOptions = {},
) {
  let reported: EdgeMenuStateQuery | undefined;
  if (state !== undefined) {
    const parsed = EdgeMenuStateQuerySchema.safeParse(state);
    if (!parsed.success) throw new SyncError('INVALID_REQUEST');
    reported = parsed.data;
  }
  return transaction(pool, async (client) => {
    const branchId = await authenticateDevice(client, auth);
    if (reported) await recordEdgeMenuState(client, branchId, auth.deviceId, reported);
    // No caller-controlled cursor: the earliest unacknowledged event is always redelivered.
    const result = await client.query(
      `SELECT event_id FROM outbox_events
      WHERE branch_id = $1 AND event_type = 'menu.published' AND acknowledged_at IS NULL
      ORDER BY producer_sequence LIMIT 1 FOR UPDATE`,
      [branchId],
    );
    if (!result.rows[0]) return { event: null };
    const eventId = result.rows[0].event_id;
    await client.query('UPDATE outbox_events SET attempts = attempts + 1 WHERE event_id = $1', [
      eventId,
    ]);
    return { event: menuDeliveryForm(await readEvent(client, eventId), options.features ?? []) };
  });
}

export async function acknowledgeMenu(pool: DatabasePool, auth: DeviceAuth, input: unknown) {
  const parsed = MenuAckSchema.safeParse(input);
  if (!parsed.success) throw new SyncError('INVALID_REQUEST');
  const ack = parsed.data;
  return transaction(pool, async (client) => {
    const branchId = await authenticateDevice(client, auth);
    if (ack.branch_id !== branchId) throw new SyncError('NOT_FOUND');
    await client.query('SELECT id FROM branches WHERE id = $1 FOR UPDATE', [branchId]);
    const row = await client.query(
      `SELECT event_id, acknowledged_at FROM outbox_events
      WHERE event_id = $1 AND branch_id = $2 AND event_type = 'menu.published' FOR UPDATE`,
      [ack.event_id, branchId],
    );
    if (!row.rows[0]) throw new SyncError('NOT_FOUND');
    const event = await readEvent(client, ack.event_id);
    // The edge acknowledges the exact form it was given: the stored publication, or for an edge
    // without some menu features the same publication without those features' cashier fields.
    if (
      ack.producer_id !== event.producer_id ||
      ack.producer_sequence !== event.producer_sequence ||
      ack.release_id !== event.aggregate_id ||
      !menuDeliveryChecksums(event).has(ack.checksum)
    )
      throw new SyncError('CONFLICT');
    const previous = await client.query(
      'SELECT payload_hash FROM inbox_messages WHERE producer_id = $1 AND event_id = $2',
      [auth.deviceId, ack.event_id],
    );
    const result = { event_id: ack.event_id, acknowledged: true as const };
    if (previous.rows[0]) {
      if (previous.rows[0].payload_hash !== hashJson(ack)) throw new SyncError('CONFLICT');
      return result;
    }
    // Replacing an edge requires its own snapshot/fencing protocol, not a forged old ACK.
    if (row.rows[0].acknowledged_at) throw new SyncError('CONFLICT');
    const first = await client.query(
      `SELECT event_id FROM outbox_events WHERE branch_id = $1
      AND event_type = 'menu.published' AND acknowledged_at IS NULL ORDER BY producer_sequence LIMIT 1`,
      [branchId],
    );
    if (first.rows[0]?.event_id !== ack.event_id) throw new SyncError('CONFLICT');
    const applied = menuAckResult(ack) === 'applied';
    // A rejected release is acknowledged so it stops blocking later releases, but the edge
    // kept its previous menu, so the cloud activation pointer must not move.
    if (applied)
      await client.query(
        `INSERT INTO branch_menu_activations(branch_id, release_id, acknowledged_at)
        VALUES ($1, $2, now()) ON CONFLICT (branch_id) DO UPDATE
        SET release_id = EXCLUDED.release_id, acknowledged_at = EXCLUDED.acknowledged_at
        WHERE (SELECT version FROM menu_releases WHERE id = branch_menu_activations.release_id) < $3`,
        [branchId, ack.release_id, event.aggregate_version],
      );
    await client.query(
      `INSERT INTO catalog_menu_delivery_results(branch_id, release_id, result, reason)
      VALUES ($1, $2, $3, $4)`,
      [branchId, ack.release_id, applied ? 'applied' : 'rejected', ack.reason ?? null],
    );
    await client.query('UPDATE outbox_events SET acknowledged_at = now() WHERE event_id = $1', [
      ack.event_id,
    ]);
    await client.query(
      `INSERT INTO inbox_messages(producer_id, event_id, branch_id, payload_hash, result)
      VALUES ($1,$2,$3,$4,$5)`,
      [auth.deviceId, ack.event_id, branchId, hashJson(ack), result],
    );
    return result;
  });
}
