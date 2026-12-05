import {
  DeviceIdentitySchema,
  STAFF_ROSTER_SCHEMA_VERSION,
  StaffRosterReceiptResultSchema,
  StaffRosterReceiptSchema,
  StaffRosterSchema,
  UuidSchema,
} from '@pickchick/contracts';
import type {
  DeviceIdentity,
  StaffRosterPullRequest,
  StaffRosterReceipt,
  StaffRosterRejectReason,
} from '@pickchick/contracts';
import { transaction } from '@pickchick/database';
import type { DatabaseClient, DatabasePool } from '@pickchick/database';
import { hashJson, SyncError } from './common.js';
import { deviceRequest, localCloudOrigin } from './device-http.js';

/**
 * Edge side of the staff roster («Сотрудники и ПИН из кабинета», edge schema035, stage 5
 * «Персонал» slice 1; docs/operations/backoffice-staff.md). Mirrors register settings
 * (register-settings.ts): the cloud owns immutable roster versions; this edge applies one in a
 * single transaction or commits only a rejected receipt and keeps the previous version. The
 * apply itself is the owner-rights function staff_roster_apply of 035 (accounts, sessions, PIN
 * verifiers): this worker never reads or writes staff, sessions or credentials, it only passes
 * the verified delivery and reads the active version and the receipts.
 *
 * Gated by the exact ledger row of 035 (like WOLT_CHANNEL_MIGRATION): an edge without it never
 * asks the cloud, and the operator roster file and the local PIN scripts stay as they are.
 */
export const STAFF_ROSTER_MIGRATION = '035_edge_staff_roster.sql';
/** The apply function of 035 (EXECUTE only for the menu-sync worker role). */
export const STAFF_ROSTER_APPLY_FUNCTION = 'staff_roster_apply(jsonb,text,text)';

type Db = Pick<DatabaseClient | DatabasePool, 'query'>;

interface DeliveredRoster {
  roster_id: string;
  version: number;
  checksum: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Integrity first: a malformed envelope is INVALID_REQUEST and a foreign or corrupt one a
 * CONFLICT; neither gets a receipt, so the cloud keeps offering the version. A version that
 * arrived intact but that this edge cannot use is answered (rejected) instead.
 */
function deliveredRoster(branchId: string, input: unknown) {
  if (
    !isRecord(input) ||
    Object.keys(input).sort().join(',') !== 'checksum,roster' ||
    !isRecord(input.roster) ||
    typeof input.checksum !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.checksum)
  )
    throw new SyncError('INVALID_REQUEST');
  const raw = input.roster;
  const version = raw.version;
  if (
    !UuidSchema.safeParse(raw.roster_id).success ||
    typeof version !== 'number' ||
    !Number.isInteger(version) ||
    version < 1 ||
    version > 2147483647
  )
    throw new SyncError('INVALID_REQUEST');
  const checksum = hashJson(raw);
  if (raw.branch_id !== branchId || checksum !== input.checksum) throw new SyncError('CONFLICT');
  return { raw, delivered: { roster_id: raw.roster_id as string, version, checksum } };
}

function receiptFor(
  branchId: string,
  delivered: DeliveredRoster,
  reason?: StaffRosterRejectReason | null,
): StaffRosterReceipt {
  // An absent reason keeps a replayed receipt byte-identical for the cloud's payload hash.
  return StaffRosterReceiptSchema.parse({
    roster_id: delivered.roster_id,
    branch_id: branchId,
    version: delivered.version,
    checksum: delivered.checksum,
    result: reason ? 'rejected' : 'applied',
    ...(reason ? { reason } : {}),
  });
}

interface ReceiptRow {
  roster_id: string;
  branch_id: string;
  version: number;
  checksum: string;
  reason: StaffRosterRejectReason | null;
}
const receiptFromRow = (row: ReceiptRow) => receiptFor(row.branch_id, row, row.reason);

/** The contract verdict of the worker: schema first, then the contract schema. */
function contractRejection(raw: Record<string, unknown>): StaffRosterRejectReason | null {
  if (raw.schema_version !== STAFF_ROSTER_SCHEMA_VERSION) return 'SCHEMA_UNSUPPORTED';
  return StaffRosterSchema.safeParse(raw).success ? null : 'INVALID_ROSTER';
}

/**
 * Applies one delivered roster: replay check, the contract check of this worker, then
 * staff_roster_apply (schema, contract again, version, accounts, PINs, snapshot, active version,
 * receipt; a rejection commits only the receipt). A replay returns the stored receipt.
 */
export async function applyStaffRoster(
  pool: DatabasePool,
  branchId: string,
  input: unknown,
): Promise<StaffRosterReceipt> {
  const { raw, delivered } = deliveredRoster(branchId, input);
  return transaction(pool, async (db) => {
    const existing = (
      await db.query<ReceiptRow>(
        `SELECT roster_id, branch_id, version, checksum, reason FROM staff_roster_receipts
         WHERE roster_id = $1`,
        [delivered.roster_id],
      )
    ).rows[0];
    if (existing) {
      if (
        existing.branch_id !== branchId ||
        existing.version !== delivered.version ||
        existing.checksum !== delivered.checksum
      )
        throw new SyncError('CONFLICT');
      return receiptFromRow(existing);
    }
    const verdict = (
      await db.query<{ roster_result: 'applied' | 'rejected'; roster_reason: string | null }>(
        'SELECT roster_result, roster_reason FROM staff_roster_apply($1::jsonb, $2, $3)',
        [JSON.stringify(raw), delivered.checksum, contractRejection(raw)],
      )
    ).rows[0];
    if (!verdict) throw new Error('Staff roster verdict missing');
    return receiptFor(branchId, delivered, verdict.roster_reason as StaffRosterRejectReason | null);
  });
}

/** Edge schema035 is in the ledger (the exact file name): rosters may be pulled and applied. */
export async function staffRosterInstalled(db: Db): Promise<boolean> {
  return Boolean(
    (
      await db.query("SELECT 1 FROM schema_migrations WHERE scope = 'edge' AND version = $1", [
        STAFF_ROSTER_MIGRATION,
      ])
    ).rowCount,
  );
}

export type StaffRosterReadiness = 'ready' | 'schema_missing' | 'grants_missing';
/** Edge schema035 present and the current role (the menu-sync worker) holds its reviewed rights. */
export async function staffRosterReadiness(db: Db): Promise<StaffRosterReadiness> {
  if (!(await staffRosterInstalled(db))) return 'schema_missing';
  const rights = (
    await db.query<{ ok: boolean }>(
      `SELECT COALESCE(has_function_privilege(to_regprocedure($1), 'EXECUTE'), false)
        AND COALESCE(has_table_privilege(to_regclass('staff_roster_active'), 'SELECT'), false)
        AND COALESCE(has_table_privilege(to_regclass('staff_roster_receipts'), 'SELECT'), false)
        AND COALESCE(has_column_privilege(to_regclass('staff_roster_receipts'), 'reported_at',
          'UPDATE'), false) AS ok`,
      [STAFF_ROSTER_APPLY_FUNCTION],
    )
  ).rows[0];
  return rights?.ok ? 'ready' : 'grants_missing';
}

/** The version this edge follows now, or null before the first applied one. */
export async function readActiveStaffRoster(db: Db, branchId: string) {
  const row = (
    await db.query<{ roster_id: string; version: number; activated_at: Date }>(
      'SELECT roster_id, version, activated_at FROM staff_roster_active WHERE branch_id = $1',
      [branchId],
    )
  ).rows[0];
  return row
    ? {
        roster_id: row.roster_id,
        version: row.version,
        activated_at: row.activated_at.toISOString(),
      }
    : null;
}

/** What the edge reports on every pull: the version it serves now and the schemas it applies. */
export async function staffRosterReport(db: Db, branchId: string): Promise<StaffRosterPullRequest> {
  const active = await readActiveStaffRoster(db, branchId);
  return {
    active: active ? { roster_id: active.roster_id, version: active.version } : null,
    accepts: [STAFF_ROSTER_SCHEMA_VERSION],
  };
}

export type StaffRosterSyncResult =
  | { state: 'idle' | 'unavailable' | 'schema_missing' | 'grants_missing' }
  | { state: 'reported' | 'applied'; version: number }
  | { state: 'rejected'; version: number; reason: StaffRosterRejectReason };

export interface SyncStaffRosterOptions {
  /**
   * Receipts the cloud refused (404/409) in this process: they stay unreported in the database
   * but no longer block pulling newer versions. A restart retries them.
   */
  refused?: Set<string>;
}
const processRefused = new Set<string>();
const httpStatus = (error: unknown) =>
  error instanceof Error ? Number(/^Sync HTTP (\d{3})$/.exec(error.message)?.[1] ?? 0) : 0;

/** 200 people with a PIN each stay far below 1 MB. */
async function requestJson(origin: string, path: string, identity: DeviceIdentity, body: unknown) {
  const bytes = await deviceRequest(origin, path, identity, { body, maxBytes: 1_000_000 });
  return JSON.parse(bytes.toString('utf8')) as unknown;
}

async function sendReceipt(
  pool: DatabasePool,
  origin: string,
  identity: DeviceIdentity,
  receipt: StaffRosterReceipt,
) {
  const answer = StaffRosterReceiptResultSchema.parse(
    await requestJson(origin, '/internal/v1/edge/staff-roster/receipt', identity, receipt),
  );
  if (answer.roster_id !== receipt.roster_id) throw new SyncError('CONFLICT');
  await pool.query(
    'UPDATE staff_roster_receipts SET reported_at = clock_timestamp() WHERE roster_id = $1 AND reported_at IS NULL',
    [receipt.roster_id],
  );
}

/**
 * One worker cycle: report the oldest unreported receipt, otherwise pull the newest roster with
 * the active one, apply it and report the receipt at once. A cloud without the roster routes (or
 * with delivery switched off) answers 404: 'unavailable'. Before schema035 or its worker grants
 * nothing is sent ('schema_missing'/'grants_missing'). Network sends never hold a database
 * transaction open.
 */
export async function syncStaffRosterOnce(
  pool: DatabasePool,
  branchId: string,
  originInput: string,
  identityInput: unknown,
  options: SyncStaffRosterOptions = {},
): Promise<StaffRosterSyncResult> {
  const origin = localCloudOrigin(originInput);
  const identity = DeviceIdentitySchema.parse(identityInput);
  if (identity.branch_id !== branchId) throw new SyncError('CONFLICT');
  const readiness = await staffRosterReadiness(pool);
  if (readiness !== 'ready') return { state: readiness };
  const refused = options.refused ?? processRefused;
  try {
    const pending = (
      await pool.query<ReceiptRow>(
        `SELECT roster_id, branch_id, version, checksum, reason FROM staff_roster_receipts
         WHERE branch_id = $1 AND reported_at IS NULL AND NOT (roster_id = ANY($2::uuid[]))
         ORDER BY recorded_at, roster_id LIMIT 1`,
        [branchId, [...refused]],
      )
    ).rows[0];
    if (pending) {
      try {
        await sendReceipt(pool, origin, identity, receiptFromRow(pending));
        return { state: 'reported', version: pending.version };
      } catch (error) {
        if (![404, 409].includes(httpStatus(error))) throw error;
        if (refused.size >= 100) refused.clear();
        refused.add(pending.roster_id);
      }
    }
    const body = await requestJson(
      origin,
      '/internal/v1/edge/staff-roster/pull',
      identity,
      await staffRosterReport(pool, branchId),
    );
    if (!isRecord(body) || Object.keys(body).join(',') !== 'delivery')
      throw new SyncError('INVALID_REQUEST');
    if (body.delivery === null) return { state: 'idle' };
    const receipt = await applyStaffRoster(pool, branchId, body.delivery);
    try {
      await sendReceipt(pool, origin, identity, receipt);
      refused.delete(receipt.roster_id);
    } catch {
      // The receipt is durable; the next cycle reports it.
    }
    return receipt.result === 'applied'
      ? { state: 'applied', version: receipt.version }
      : {
          state: 'rejected',
          version: receipt.version,
          reason: receipt.reason as StaffRosterRejectReason,
        };
  } catch (error) {
    if (httpStatus(error) === 404) return { state: 'unavailable' };
    throw error;
  }
}
