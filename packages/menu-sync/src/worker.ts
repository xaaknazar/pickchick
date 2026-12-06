import {
  AckReceiptSchema,
  DeviceIdentitySchema,
  EDGE_MENU_FEATURES_QUERY_KEY,
  MenuAckSchema,
  MenuPublishedSchema,
  MenuPullSchema,
  menuAckResult,
} from '@pickchick/contracts';
import type { DeviceIdentity, EdgeMenuFeature, MenuRejectReason } from '@pickchick/contracts';
import type { DatabasePool } from '@pickchick/database';
import { applyMenu, readActiveMenuState } from './edge.js';
import { SyncError } from './common.js';
import { woltChannelInstalled } from './register-settings.js';
import { deviceRequest, localCloudOrigin } from './device-http.js';
import {
  fetchMenuMedia,
  isPermanentMediaFailure,
  menuImageShas,
  missingMenuMedia,
} from './media.js';

export { localCloudOrigin } from './device-http.js';

/**
 * Menu features this edge runtime applies, advertised on every pull. combo_stops: local-orders
 * and the POS screen use combo_component_variant_ids / linked_variant_id (stage 2).
 * aggregator_prices (cutover Аг4): the menu schema of this runtime parses
 * aggregator_prices_minor and the cashier prices aggregator channels from it
 * (channelItemPriceMinor); hall prices stay price_minor. The cloud sends those fields only to
 * an edge that lists the feature; installed clouds ignore the key and unknown values.
 */
export const EDGE_MENU_FEATURES: readonly EdgeMenuFeature[] = ['combo_stops', 'aggregator_prices'];
/**
 * The features advertised on a pull: EDGE_MENU_FEATURES, plus wolt_prices once edge schema034 is
 * installed (docs/operations/backoffice-wolt.md: the cashier sells Wolt only from 034 on, so
 * aggregator_prices_minor.wolt is taken only then; before it the cloud drops that key and the
 * menu is byte for byte what this edge got before Wolt).
 */
export async function advertisedMenuFeatures(
  db: Pick<DatabasePool, 'query'>,
): Promise<EdgeMenuFeature[]> {
  return [
    ...EDGE_MENU_FEATURES,
    ...((await woltChannelInstalled(db)) ? (['wolt_prices'] as const) : []),
  ];
}

/** Download attempts for a publication's photos before it is rejected as MEDIA_UNAVAILABLE. */
export const MENU_MEDIA_ATTEMPTS = 3;
/**
 * Transient download failures (timeouts, connection errors, 5xx) allowed before the same
 * rejection. With the worker backoff capped at 60 s this rides out a ~25 min outage instead of
 * rejecting a price/photo publication for the cashier after a few seconds of tunnel trouble.
 */
export const MENU_MEDIA_TRANSIENT_ATTEMPTS = 30;
/** One permanent failure costs as much as this many transient ones. */
const PERMANENT_MEDIA_FAILURE_WEIGHT = MENU_MEDIA_TRANSIENT_ATTEMPTS / MENU_MEDIA_ATTEMPTS;

export interface SyncMenuOptions {
  /**
   * Photo download failure weight per menu event (permanent failures weigh more), kept across
   * calls by the long-running worker.
   * Defaults to one map per process. A restart only grants a fresh set of attempts.
   */
  mediaAttempts?: Map<string, number>;
  /**
   * false: report the active menu and drain durable ACKs, but hold a delivered publication
   * without downloading photos or applying it (operator 'report' mode). Defaults to true.
   */
  applyEvents?: boolean;
}
const processMediaAttempts = new Map<string, number>();

// Bounded JSON reads; redirects are forbidden so a token cannot be forwarded elsewhere.
async function requestJson(origin: string, path: string, identity: DeviceIdentity, body?: unknown) {
  const bytes = await deviceRequest(origin, path, identity, { body, maxBytes: 3_000_000 });
  return JSON.parse(bytes.toString('utf8')) as unknown;
}

/** A pulled event the edge cannot parse is still handed to applyMenu to be ACKed INVALID_MENU. */
function pulledEvent(body: unknown): unknown {
  const parsed = MenuPullSchema.safeParse(body);
  if (parsed.success) return parsed.data.event;
  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).join(',') !== 'event'
  )
    throw new SyncError('INVALID_REQUEST');
  return (body as { event: unknown }).event;
}

export type SyncMenuResult =
  | { state: 'idle' | 'acknowledged' | 'applied' }
  | { state: 'rejected'; reason: MenuRejectReason }
  | { state: 'held'; release_id: string | null; version: number | null };

export async function syncMenuOnce(
  pool: DatabasePool,
  branchId: string,
  originInput: string,
  identityInput: unknown,
  options: SyncMenuOptions = {},
): Promise<SyncMenuResult> {
  const origin = localCloudOrigin(originInput);
  const identity = DeviceIdentitySchema.parse(identityInput);
  if (identity.branch_id !== branchId) throw new SyncError('CONFLICT');
  const attempts = options.mediaAttempts ?? processMediaAttempts;
  // Drain durable ACK before pulling another event. Retries after lost responses are safe.
  async function sendPendingAck() {
    const pending = await pool.query(
      `SELECT event_id, payload FROM outbox_events WHERE branch_id = $1
      AND event_type = 'menu.applied' AND acknowledged_at IS NULL ORDER BY producer_sequence LIMIT 1`,
      [branchId],
    );
    const row = pending.rows[0];
    if (!row) return false;
    const ack = MenuAckSchema.parse(row.payload);
    await pool.query('UPDATE outbox_events SET attempts = attempts + 1 WHERE event_id = $1', [
      row.event_id,
    ]);
    const result = AckReceiptSchema.parse(
      await requestJson(origin, '/internal/v1/edge/sync/ack', identity, ack),
    );
    if (result.event_id !== ack.event_id) throw new SyncError('CONFLICT');
    await pool.query('UPDATE outbox_events SET acknowledged_at = now() WHERE event_id = $1', [
      row.event_id,
    ]);
    return true;
  }
  if (await sendPendingAck()) return { state: 'acknowledged' };
  // Report the active menu so the cloud publishes a strictly newer version (bootstrap), and the
  // menu features this runtime applies.
  const active = await readActiveMenuState(pool, branchId);
  const query = `?${new URLSearchParams({
    ...(active
      ? { active_release_id: active.release_id, active_version: String(active.version) }
      : {}),
    [EDGE_MENU_FEATURES_QUERY_KEY]: (await advertisedMenuFeatures(pool)).join(','),
  })}`;
  const event = pulledEvent(
    await requestJson(origin, `/internal/v1/edge/sync/pull${query}`, identity),
  );
  if (event === null) return { state: 'idle' };
  const published = MenuPublishedSchema.safeParse(event);
  if (options.applyEvents === false)
    return {
      state: 'held',
      release_id: published.success ? published.data.aggregate_id : null,
      version: published.success ? published.data.aggregate_version : null,
    };
  if (published.success) {
    const missing = await missingMenuMedia(pool, menuImageShas(published.data.payload.menu));
    const key = published.data.event_id;
    if (missing.length) {
      try {
        await fetchMenuMedia(pool, origin, identity, missing);
        attempts.delete(key);
      } catch (error) {
        const failures =
          (attempts.get(key) ?? 0) +
          (isPermanentMediaFailure(error) ? PERMANENT_MEDIA_FAILURE_WEIGHT : 1);
        if (failures < MENU_MEDIA_TRANSIENT_ATTEMPTS) {
          if (attempts.size >= 100) attempts.clear();
          attempts.set(key, failures);
          throw error;
        }
        // Exhausted: applyMenu now records a rejected MEDIA_UNAVAILABLE ACK.
        attempts.delete(key);
      }
    }
  }
  const ack = await applyMenu(pool, branchId, event);
  await sendPendingAck();
  return menuAckResult(ack) === 'rejected' && ack.reason
    ? { state: 'rejected', reason: ack.reason }
    : { state: 'applied' };
}
