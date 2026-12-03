import { statfs } from 'node:fs/promises';
import { EdgeCloudLinkSchema } from '@pickchick/contracts';
import type { EdgeCloudLink } from '@pickchick/contracts';
import type { DatabasePool } from '@pickchick/database';
import { transaction } from '@pickchick/database';
import { authenticateStaff } from './staff.js';
import type { StaffAuth } from './staff.js';

/** Server health is read at most this often per edge process; registers poll every 10 s. */
export const SERVER_HEALTH_CACHE_MS = 60000;
type ServerHealth = { disk_free_bytes: number | null; database_bytes: number | null };
let healthCache: { at: number; key: string; value: ServerHealth } | null = null;
const safeBytes = (value: unknown) => {
  const n = typeof value === 'bigint' ? Number(value) : Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
/**
 * Free space of the disk that holds the edge's working directory (the point server installs the
 * edge, PostgreSQL and its data on the same system disk) and the size of the branch database.
 * Each part is null when it cannot be read; a failure never fails the cloud-link answer.
 */
export async function readServerHealth(
  pool: DatabasePool,
  diskPath = process.cwd(),
  now = Date.now(),
): Promise<ServerHealth> {
  const key = diskPath;
  if (healthCache && healthCache.key === key && now - healthCache.at < SERVER_HEALTH_CACHE_MS)
    return healthCache.value;
  let disk: number | null;
  try {
    const stats = await statfs(diskPath, { bigint: true });
    disk = safeBytes(stats.bavail * stats.bsize);
  } catch {
    disk = null;
  }
  let database: number | null;
  try {
    const row = (
      await pool.query<{ bytes: string }>(
        'SELECT pg_database_size(current_database())::text AS bytes',
      )
    ).rows[0];
    database = row ? safeBytes(BigInt(row.bytes)) : null;
  } catch {
    database = null;
  }
  const value = { disk_free_bytes: disk, database_bytes: database };
  healthCache = { at: now, key, value };
  return value;
}
/** Tests: forget the cached server health. */
export function resetServerHealthCache() {
  healthCache = null;
}

/** Same window in which the cloud trusts the cashier heartbeat for kiosk/mobile sales. */
export const CLOUD_LINK_FRESH_SECONDS = 30;

/**
 * The cashier's own view of the internet link (offline stand finding, stage 2): the fulfillment
 * worker records `last_success_at` after every answered cloud pull. Online while that is younger
 * than the window; offline once the worker has a row but no recent answer. 'unknown' when no
 * transport has run here yet, on an older schema, or when the runtime role was not given the
 * opt-in column grant (edge-runtime-grants cloudLink); the POS then shows nothing new.
 * Any signed-in staff may read it; nothing else is revealed.
 */
export async function readCloudLink(
  pool: DatabasePool,
  branchId: string,
  auth: StaffAuth,
  options: { diskPath?: string } = {},
): Promise<EdgeCloudLink> {
  const checkedAt = await transaction(pool, async (client) => {
    await authenticateStaff(client, branchId, auth);
    return (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
  });
  const server = await readServerHealth(pool, options.diskPath);
  const unknown = EdgeCloudLinkSchema.parse({
    state: 'unknown',
    last_contact_at: null,
    checked_at: checkedAt.toISOString(),
    server,
  });
  let row: { last_success_at: Date | null; fresh: boolean; now: Date } | undefined;
  try {
    // Ask first instead of failing: without the opt-in grant (the default) a refused SELECT on
    // every POS poll would write a permission error into the cashier's PostgreSQL log.
    const readable = (
      await pool.query<{ readable: boolean | null }>(
        `SELECT has_column_privilege(t, 'branch_id', 'SELECT')
        AND has_column_privilege(t, 'last_success_at', 'SELECT') AS readable
        FROM (SELECT to_regclass('fulfillment_transport_state') AS t) s`,
      )
    ).rows[0]?.readable;
    if (readable !== true) return unknown;
    row = (
      await pool.query<{ last_success_at: Date | null; fresh: boolean; now: Date }>(
        `SELECT last_success_at, clock_timestamp() AS now,
        coalesce(last_success_at > clock_timestamp() - make_interval(secs => $2), false) AS fresh
        FROM fulfillment_transport_state WHERE branch_id = $1`,
        [branchId, CLOUD_LINK_FRESH_SECONDS],
      )
    ).rows[0];
  } catch (error) {
    // 42501/42P01: grant revoked or table gone between the two statements; same answer.
    const code = (error as { code?: unknown } | null)?.code;
    if (code === '42501' || code === '42P01') return unknown;
    throw error;
  }
  if (!row) return unknown;
  return EdgeCloudLinkSchema.parse({
    state: row.fresh ? 'online' : 'offline',
    last_contact_at: row.last_success_at ? row.last_success_at.toISOString() : null,
    checked_at: row.now.toISOString(),
    server,
  });
}
