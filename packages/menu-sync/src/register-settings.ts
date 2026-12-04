import { randomUUID } from 'node:crypto';
import {
  DeviceIdentitySchema,
  PosPaymentMethodSchema,
  REGISTER_BUILTIN_REASON_CODES,
  REGISTER_SETTINGS_SCHEMA_VERSION,
  RegisterSettingsReceiptResultSchema,
  RegisterSettingsReceiptSchema,
  RegisterSettingsSchema,
  UuidSchema,
} from '@pickchick/contracts';
import type {
  DeviceIdentity,
  PosRegisterSettings,
  RegisterSettings,
  RegisterSettingsPullRequest,
  RegisterSettingsReceipt,
  RegisterSettingsRejectReason,
} from '@pickchick/contracts';
import { transaction } from '@pickchick/database';
import type { DatabaseClient, DatabasePool } from '@pickchick/database';
import { hashJson, SyncError } from './common.js';
import { deviceRequest, localCloudOrigin } from './device-http.js';

/**
 * Edge side of register settings delivery («Справочники кассы», edge schema031, stage 4;
 * docs/operations/backoffice-register-settings.md). Mirrors station plans (station-plan.ts): the
 * cloud owns immutable versions; this edge applies one in a single transaction (snapshot, active
 * version, payment methods with their 026 audit rows, receipt) or commits only a rejected receipt
 * and keeps the previous version. The edge runtime reads the active version for GET pos/config,
 * the void/refund reason gate and the cash in/out types.
 */
export const REGISTER_SETTINGS_MIGRATION = '031_edge_register_settings.sql';

type Db = Pick<DatabaseClient | DatabasePool, 'query'>;

class RegisterSettingsRejection extends Error {
  constructor(readonly reason: RegisterSettingsRejectReason) {
    super(reason);
    this.name = 'RegisterSettingsRejection';
  }
}

interface DeliveredSettings {
  settings_id: string;
  version: number;
  checksum: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Integrity first: a malformed envelope is INVALID_REQUEST and a foreign or corrupt one is a
 * CONFLICT; neither is answered with a receipt, so the cloud keeps offering the version. A version
 * that arrived intact but that this edge cannot use is answered (rejected) instead.
 */
function deliveredSettings(branchId: string, input: unknown) {
  if (
    !isRecord(input) ||
    Object.keys(input).sort().join(',') !== 'checksum,settings' ||
    !isRecord(input.settings) ||
    typeof input.checksum !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.checksum)
  )
    throw new SyncError('INVALID_REQUEST');
  const raw = input.settings;
  const version = raw.version;
  if (
    !UuidSchema.safeParse(raw.settings_id).success ||
    typeof version !== 'number' ||
    !Number.isInteger(version) ||
    version < 1 ||
    version > 2147483647
  )
    throw new SyncError('INVALID_REQUEST');
  const checksum = hashJson(raw);
  if (raw.branch_id !== branchId || checksum !== input.checksum) throw new SyncError('CONFLICT');
  return { raw, delivered: { settings_id: raw.settings_id as string, version, checksum } };
}

function receiptFor(
  branchId: string,
  delivered: DeliveredSettings,
  reason?: RegisterSettingsRejectReason | null,
): RegisterSettingsReceipt {
  // An absent reason keeps a replayed receipt byte-identical for the cloud's payload hash.
  return RegisterSettingsReceiptSchema.parse({
    settings_id: delivered.settings_id,
    branch_id: branchId,
    version: delivered.version,
    checksum: delivered.checksum,
    result: reason ? 'rejected' : 'applied',
    ...(reason ? { reason } : {}),
  });
}

interface ReceiptRow {
  settings_id: string;
  branch_id: string;
  version: number;
  checksum: string;
  reason: RegisterSettingsRejectReason | null;
}
const receiptFromRow = (row: ReceiptRow) => receiptFor(row.branch_id, row, row.reason);

/** Serializes register settings effects of this edge and replays a stored verdict. */
async function admit(db: DatabaseClient, branchId: string, delivered: DeliveredSettings) {
  const binding = await db.query('SELECT id FROM branch_config WHERE id = $1 FOR UPDATE', [
    branchId,
  ]);
  if (!binding.rowCount) throw new SyncError('CONFLICT');
  const existing = (
    await db.query<ReceiptRow>(
      `SELECT settings_id, branch_id, version, checksum, reason
       FROM register_settings_receipts WHERE settings_id = $1`,
      [delivered.settings_id],
    )
  ).rows[0];
  if (!existing) return null;
  if (
    existing.branch_id !== branchId ||
    existing.version !== delivered.version ||
    existing.checksum !== delivered.checksum
  )
    throw new SyncError('CONFLICT');
  return receiptFromRow(existing);
}

/** Content this edge understands; the schema version is checked before anything else. */
function checkedSettings(raw: Record<string, unknown>): RegisterSettings {
  if (raw.schema_version !== REGISTER_SETTINGS_SCHEMA_VERSION)
    throw new RegisterSettingsRejection('SCHEMA_UNSUPPORTED');
  const parsed = RegisterSettingsSchema.safeParse(raw);
  if (!parsed.success) throw new RegisterSettingsRejection('INVALID_SETTINGS');
  return parsed.data;
}

async function insertReceipt(db: DatabaseClient, receipt: RegisterSettingsReceipt) {
  await db.query(
    `INSERT INTO register_settings_receipts(settings_id, branch_id, version, checksum, result, reason)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [
      receipt.settings_id,
      receipt.branch_id,
      receipt.version,
      receipt.checksum,
      receipt.result,
      receipt.reason ?? null,
    ],
  );
}

/** Audit reason of every payment method change made by version `version` (schema026 CHECK 3..300). */
export const registerSettingsAuditReason = (version: number) =>
  `Бэк-офис: справочники кассы v${version}`;

/**
 * The eight schema026 payment methods follow the version: a method whose enabled or fiscal_policy
 * changes gets its operator audit row first (the 026 guard compares before/after with the row it
 * updates), then the method row. requires_approval and allow_in_mix stay pinned by 026.
 */
async function applyPaymentMethods(
  db: DatabaseClient,
  branchId: string,
  settings: RegisterSettings,
) {
  const rows = new Map(
    (
      await db.query<{ code: string; enabled: boolean; fiscal_policy: string }>(
        'SELECT code, enabled, fiscal_policy FROM pos_payment_methods WHERE branch_id = $1 FOR UPDATE',
        [branchId],
      )
    ).rows.map((row) => [row.code, row]),
  );
  const mode = (
    await db.query<{ pos_service_mode: string }>(
      'SELECT pos_service_mode FROM branch_config WHERE id = $1',
      [branchId],
    )
  ).rows[0]?.pos_service_mode;
  if (mode === 'pos_sale' && !settings.payment_types.some((type) => type.enabled))
    throw new RegisterSettingsRejection('NO_ENABLED_PAYMENT');
  for (const type of settings.payment_types) {
    const row = rows.get(type.code);
    // 026 seeds all eight methods for every branch; a missing one is a damaged edge, retried.
    if (!row) throw new Error('POS payment method row missing');
    if (row.enabled === type.enabled && row.fiscal_policy === type.fiscal_policy) continue;
    await db.query(
      `INSERT INTO pos_sales_setting_changes(change_id, branch_id, subject, before, after, actor, reason)
       VALUES ($1,$2,$3,$4,$5,'operator',$6)`,
      [
        randomUUID(),
        branchId,
        type.code,
        { enabled: row.enabled, fiscal_policy: row.fiscal_policy },
        { enabled: type.enabled, fiscal_policy: type.fiscal_policy },
        registerSettingsAuditReason(settings.version),
      ],
    );
    await db.query(
      'UPDATE pos_payment_methods SET enabled = $3, fiscal_policy = $4 WHERE branch_id = $1 AND code = $2',
      [branchId, type.code, type.enabled, type.fiscal_policy],
    );
  }
}

/**
 * Applies one delivered version: replay check, schema, contract, version, the pos_sale payment
 * check, snapshot, active version, payment methods and receipt in one transaction. A deterministic
 * rejection (SCHEMA_UNSUPPORTED, INVALID_SETTINGS, VERSION_NOT_NEWER, NO_ENABLED_PAYMENT) rolls
 * that back and commits only the rejected receipt.
 */
export async function applyRegisterSettings(
  pool: DatabasePool,
  branchId: string,
  input: unknown,
): Promise<RegisterSettingsReceipt> {
  const { raw, delivered } = deliveredSettings(branchId, input);
  try {
    return await transaction(pool, async (db) => {
      const replay = await admit(db, branchId, delivered);
      if (replay) return replay;
      const settings = checkedSettings(raw);
      const active = (
        await db.query<{ version: number }>(
          'SELECT version FROM register_settings_active WHERE branch_id = $1',
          [branchId],
        )
      ).rows[0];
      if (active && active.version >= settings.version)
        throw new RegisterSettingsRejection('VERSION_NOT_NEWER');
      await applyPaymentMethods(db, branchId, settings);
      await db.query(
        `INSERT INTO register_settings_snapshots(settings_id, branch_id, version, schema_version, payload, checksum)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          settings.settings_id,
          branchId,
          settings.version,
          settings.schema_version,
          raw,
          delivered.checksum,
        ],
      );
      await db.query(
        `INSERT INTO register_settings_active(branch_id, settings_id, version) VALUES ($1,$2,$3)
         ON CONFLICT(branch_id) DO UPDATE SET settings_id = EXCLUDED.settings_id,
           version = EXCLUDED.version, activated_at = clock_timestamp()`,
        [branchId, settings.settings_id, settings.version],
      );
      const receipt = receiptFor(branchId, delivered);
      await insertReceipt(db, receipt);
      return receipt;
    });
  } catch (error) {
    if (!(error instanceof RegisterSettingsRejection)) throw error;
    return transaction(pool, async (db) => {
      const replay = await admit(db, branchId, delivered);
      if (replay) return replay;
      const receipt = receiptFor(branchId, delivered, error.reason);
      await insertReceipt(db, receipt);
      return receipt;
    });
  }
}

/** The version this edge follows now, or null before the first applied one. */
export async function readActiveRegisterSettings(db: Db, branchId: string) {
  const row = (
    await db.query<{
      settings_id: string;
      version: number;
      activated_at: Date;
      payload: RegisterSettings;
    }>(
      `SELECT a.settings_id, a.version, a.activated_at, s.payload FROM register_settings_active a
       JOIN register_settings_snapshots s ON s.settings_id = a.settings_id AND s.branch_id = a.branch_id
       WHERE a.branch_id = $1`,
      [branchId],
    )
  ).rows[0];
  return row
    ? {
        settings_id: row.settings_id,
        version: row.version,
        activated_at: row.activated_at.toISOString(),
        // Stored as delivered (the checksum covers those bytes); the contract trims the names.
        settings: RegisterSettingsSchema.parse(row.payload),
      }
    : null;
}

const bySort = <T extends { sort: number }>(items: readonly T[]) =>
  items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.sort - b.item.sort || a.index - b.index)
    .map(({ item }) => item);

/**
 * What GET pos/config shows the POS (PosRegisterSettingsSchema): payment names and order, the
 * active removal reasons and cash in/out types, each ordered by sort (ties keep version order).
 */
export function posRegisterSettings(settings: RegisterSettings): PosRegisterSettings {
  const payments = bySort(settings.payment_types);
  return {
    version: settings.version,
    payment_names: Object.fromEntries(
      PosPaymentMethodSchema.options.map((code) => [
        code,
        settings.payment_types.find((type) => type.code === code)!.name,
      ]),
    ) as PosRegisterSettings['payment_names'],
    payment_order: payments.map((type) => type.code),
    removal_reasons: bySort(settings.removal_reasons.filter((reason) => reason.active)).map(
      ({ code, name, writeoff }) => ({ code, name, writeoff }),
    ),
    cash_types: bySort(settings.cash_types.filter((type) => type.active)).map(
      ({ code, name, direction }) => ({ code, name, direction }),
    ),
  };
}

/**
 * Reads the applied version for the edge runtime. null when none is applied, and also on an edge
 * without schema031 or when the runtime role lacks the read grant (the POS then behaves as before).
 */
export async function readRuntimeRegisterSettings(
  db: Db,
  branchId: string,
): Promise<RegisterSettings | null> {
  const ready = (
    await db.query<{ ok: boolean }>(
      `SELECT to_regclass('register_settings_active') IS NOT NULL
        AND to_regclass('register_settings_snapshots') IS NOT NULL
        AND has_table_privilege(current_user, 'register_settings_active', 'SELECT')
        AND has_table_privilege(current_user, 'register_settings_snapshots', 'SELECT') AS ok`,
    )
  ).rows[0];
  if (!ready?.ok) return null;
  return (await readActiveRegisterSettings(db, branchId))?.settings ?? null;
}

/** Removal/refund reason codes the cash desk may send now: active ones, built-ins without a version. */
export function activeReasonCodes(settings: RegisterSettings | null): ReadonlySet<string> {
  return new Set(
    settings
      ? settings.removal_reasons.filter((reason) => reason.active).map((reason) => reason.code)
      : REGISTER_BUILTIN_REASON_CODES,
  );
}

export type RegisterSettingsReadiness = 'ready' | 'schema_missing' | 'grants_missing';
/** Edge schema031 present and writable by the current role (the menu-sync worker role). */
export async function registerSettingsReadiness(db: Db): Promise<RegisterSettingsReadiness> {
  const migrated = await db.query(
    "SELECT 1 FROM schema_migrations WHERE scope = 'edge' AND version = $1",
    [REGISTER_SETTINGS_MIGRATION],
  );
  if (!migrated.rowCount) return 'schema_missing';
  const rights = (
    await db.query<{ ok: boolean }>(
      `SELECT has_table_privilege(current_user, 'register_settings_snapshots', 'INSERT')
        AND has_table_privilege(current_user, 'register_settings_active', 'INSERT')
        AND has_column_privilege(current_user, 'register_settings_active', 'version', 'UPDATE')
        AND has_table_privilege(current_user, 'register_settings_receipts', 'INSERT')
        AND has_column_privilege(current_user, 'register_settings_receipts', 'reported_at', 'UPDATE')
        AND has_table_privilege(current_user, 'pos_payment_methods', 'SELECT')
        AND has_column_privilege(current_user, 'pos_payment_methods', 'enabled', 'UPDATE')
        AND has_column_privilege(current_user, 'pos_payment_methods', 'fiscal_policy', 'UPDATE')
        AND has_table_privilege(current_user, 'pos_sales_setting_changes', 'INSERT')
        AND has_table_privilege(current_user, 'pos_sales_setting_changes', 'SELECT') AS ok`,
    )
  ).rows[0];
  return rights?.ok ? 'ready' : 'grants_missing';
}

/** What the edge reports on every pull: the version it serves now. */
export async function registerSettingsReport(
  db: Db,
  branchId: string,
): Promise<RegisterSettingsPullRequest> {
  const active = (
    await db.query<{ settings_id: string; version: number }>(
      'SELECT settings_id, version FROM register_settings_active WHERE branch_id = $1',
      [branchId],
    )
  ).rows[0];
  return { active: active ? { settings_id: active.settings_id, version: active.version } : null };
}

export type RegisterSettingsSyncResult =
  | { state: 'idle' | 'unavailable' | 'schema_missing' | 'grants_missing' }
  | { state: 'reported' | 'applied'; version: number }
  | { state: 'rejected'; version: number; reason: RegisterSettingsRejectReason };

export interface SyncRegisterSettingsOptions {
  /**
   * Receipts the cloud refused (404/409) in this process: they stay unreported in the database
   * but no longer block pulling newer versions. A restart retries them.
   */
  refused?: Set<string>;
}
const processRefused = new Set<string>();
const httpStatus = (error: unknown) =>
  error instanceof Error ? Number(/^Sync HTTP (\d{3})$/.exec(error.message)?.[1] ?? 0) : 0;

/** 50 reasons and 50 cash types of at most 100 characters each stay far below 1 MB. */
async function requestJson(origin: string, path: string, identity: DeviceIdentity, body: unknown) {
  const bytes = await deviceRequest(origin, path, identity, { body, maxBytes: 1_000_000 });
  return JSON.parse(bytes.toString('utf8')) as unknown;
}

async function sendReceipt(
  pool: DatabasePool,
  origin: string,
  identity: DeviceIdentity,
  receipt: RegisterSettingsReceipt,
) {
  const answer = RegisterSettingsReceiptResultSchema.parse(
    await requestJson(origin, '/internal/v1/edge/register-settings/receipt', identity, receipt),
  );
  if (answer.settings_id !== receipt.settings_id) throw new SyncError('CONFLICT');
  await pool.query(
    'UPDATE register_settings_receipts SET reported_at = clock_timestamp() WHERE settings_id = $1 AND reported_at IS NULL',
    [receipt.settings_id],
  );
}

/**
 * One worker cycle: report the oldest unreported receipt, otherwise pull the newest version with
 * the active one, apply it and report the receipt at once. The cloud answers 404 while
 * BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED is off (or before cloud092): 'unavailable'.
 * Before schema031 or its worker grants nothing is sent ('schema_missing'/'grants_missing').
 * Network sends never hold a database transaction open.
 */
export async function syncRegisterSettingsOnce(
  pool: DatabasePool,
  branchId: string,
  originInput: string,
  identityInput: unknown,
  options: SyncRegisterSettingsOptions = {},
): Promise<RegisterSettingsSyncResult> {
  const origin = localCloudOrigin(originInput);
  const identity = DeviceIdentitySchema.parse(identityInput);
  if (identity.branch_id !== branchId) throw new SyncError('CONFLICT');
  const readiness = await registerSettingsReadiness(pool);
  if (readiness !== 'ready') return { state: readiness };
  const refused = options.refused ?? processRefused;
  try {
    const pending = (
      await pool.query<ReceiptRow>(
        `SELECT settings_id, branch_id, version, checksum, reason FROM register_settings_receipts
         WHERE branch_id = $1 AND reported_at IS NULL AND NOT (settings_id = ANY($2::uuid[]))
         ORDER BY recorded_at, settings_id LIMIT 1`,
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
        refused.add(pending.settings_id);
      }
    }
    const body = await requestJson(
      origin,
      '/internal/v1/edge/register-settings/pull',
      identity,
      await registerSettingsReport(pool, branchId),
    );
    if (!isRecord(body) || Object.keys(body).join(',') !== 'delivery')
      throw new SyncError('INVALID_REQUEST');
    if (body.delivery === null) return { state: 'idle' };
    const receipt = await applyRegisterSettings(pool, branchId, body.delivery);
    try {
      await sendReceipt(pool, origin, identity, receipt);
      refused.delete(receipt.settings_id);
    } catch {
      // The receipt is durable; the next cycle reports it.
    }
    return receipt.result === 'applied'
      ? { state: 'applied', version: receipt.version }
      : {
          state: 'rejected',
          version: receipt.version,
          reason: receipt.reason as RegisterSettingsRejectReason,
        };
  } catch (error) {
    if (httpStatus(error) === 404) return { state: 'unavailable' };
    throw error;
  }
}
