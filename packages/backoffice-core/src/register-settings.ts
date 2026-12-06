import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { transaction, type DatabaseClient, type DatabasePool } from '@pickchick/database';
import {
  REGISTER_BUILTIN_REASON_CODES,
  REGISTER_SETTINGS_SCHEMA_VERSION,
  RegisterSettingsPullRequestSchema,
  RegisterSettingsReceiptSchema,
  RegisterSettingsSchema,
  type PosPaymentMethod,
  type RegisterCashType,
  type RegisterPaymentType,
  type RegisterRemovalReason,
  type RegisterSettingsPullRequest,
} from '@pickchick/contracts';
import {
  authenticateDevice,
  canonicalJson,
  hashJson,
  SyncError,
  type DeviceAuth,
} from '@pickchick/menu-sync';
import { BackofficeError as ErrorCode } from './model.js';

/**
 * «Справочники кассы» (stage 4 «Касса и зал», owner 04.12.2026; cloud 092,
 * docs/operations/backoffice-register-settings.md, contract packages/contracts/src/register-settings.ts):
 * payment types, removal/refund reasons and cash in/out types edited in the back office and
 * delivered to the cashier edge exactly like station plans (station-plans.ts, cloud 070).
 *
 * - Read: GET .../ops/nomenclature?register=settings (every role; the public gateway lists the
 *   views, so it rides the nomenclature view like `store=place_rules`). The newest version, or the
 *   starter set while there is none, with the delivery state of the newest version.
 * - Command: register_settings_publish {payment_types, removal_reasons, cash_types} (envelope of
 *   POST .../commands, right register.settings: the manager). The server fills schema_version,
 *   settings_id, branch_id, version, published_at and the checksum; the set is checked by the
 *   contract; the same set as the newest version is a no-op.
 * - Transport: pullRegisterSettings / recordRegisterSettingsReceipt behind
 *   POST internal/v1/edge/register-settings/pull|receipt (services/api register-settings-controller.ts),
 *   device auth as station plans.
 * - appliedRemovalWriteoff: the «со списанием» flag of each reason in the newest version the
 *   edge applied (the nightly act of dish removals, realization.ts).
 */
type Db = Pick<DatabaseClient, 'query'>;

/** cloud 092 relations (register-settings-grants.mjs). */
export const REGISTER_SETTINGS_RELATIONS = Object.freeze([
  'bo_register_settings',
  'bo_register_settings_deliveries',
  'bo_register_settings_receipts',
  'bo_register_settings_edge_state',
]);

/** Russian names of the eight payment methods in the order of the starter set. */
export const REGISTER_PAYMENT_STARTER: readonly (readonly [PosPaymentMethod, string])[] =
  Object.freeze([
    ['cash', 'Наличные'],
    ['kaspi_terminal', 'Kaspi терминал'],
    ['kaspi_manual', 'Kaspi вручную'],
    ['chocofood', 'ChocoFood'],
    ['aggregator_yandex_eda', 'Яндекс Еда'],
    ['aggregator_glovo', 'Glovo'],
    ['staff_meal', 'Питание персонала'],
    ['marketing', 'Маркетинг'],
  ] as const);
/** Methods whose sale needs a fiscal receipt by default (contracts section 00). */
const FISCAL_BY_DEFAULT: readonly PosPaymentMethod[] = ['cash', 'kaspi_terminal', 'kaspi_manual'];
/** The cashier names of the six built-in reasons (apps/pos REFUND_REASON_NAMES). */
export const REGISTER_REASON_STARTER_NAMES: Readonly<
  Record<(typeof REGISTER_BUILTIN_REASON_CODES)[number], string>
> = Object.freeze({
  guest_changed_mind: 'Гость передумал',
  wrong_order: 'Неверный заказ',
  quality: 'Качество блюда',
  aggregator_cancelled: 'Агрегатор отменил',
  cashier_error: 'Ошибка кассира',
  other: 'Другое',
});
/** The iiko starting types of cash in/out. */
const CASH_STARTER = [
  ['deposit', 'Внесение', 'in'],
  ['imprest', 'Подотчёт', 'out'],
  ['collection', 'Инкассация', 'out'],
  ['supplier_advance', 'Аванс поставщику', 'out'],
] as const;

export type RegisterSettingsLists = {
  payment_types: RegisterPaymentType[];
  removal_reasons: RegisterRemovalReason[];
  cash_types: RegisterCashType[];
};

/**
 * The set the cabinet shows before the first version: every payment method switched off (the
 * edge keeps its own switches until a version is applied), the built-in reasons «со списанием»,
 * and the four iiko cash types.
 */
export function registerSettingsStarter(): RegisterSettingsLists {
  return {
    payment_types: REGISTER_PAYMENT_STARTER.map(([code, name], i) => ({
      code,
      name,
      enabled: false,
      fiscal_policy: FISCAL_BY_DEFAULT.includes(code) ? 'manual_webkassa' : 'not_required',
      sort: i * 10,
    })),
    removal_reasons: REGISTER_BUILTIN_REASON_CODES.map((code, i) => ({
      code,
      name: REGISTER_REASON_STARTER_NAMES[code],
      writeoff: true,
      active: true,
      sort: i * 10,
    })),
    cash_types: CASH_STARTER.map(([code, name, direction], i) => ({
      code,
      name,
      direction,
      account: null,
      active: true,
      sort: i * 10,
    })),
  };
}

/** Serializes versions, deliveries and receipts of one branch. */
async function lockSettings(db: Db, branch: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    'bo:register-settings:' + branch,
  ]);
}

const privileges = async (db: Db, pairs: readonly (readonly [string, string])[]) =>
  (
    await db.query<{ ok: boolean | null }>(
      `SELECT bool_and(to_regclass(p.name) IS NOT NULL
         AND coalesce(has_table_privilege(current_user, to_regclass(p.name), p.privilege), false)) AS ok
       FROM unnest($1::text[], $2::text[]) AS p(name, privilege)`,
      [pairs.map(([name]) => name), pairs.map(([, right]) => right)],
    )
  ).rows[0]?.ok === true;

/** cloud 092 is installed and every relation is readable by this role (grants `on`). */
export const registerSettingsReady = (db: Db) =>
  privileges(
    db,
    REGISTER_SETTINGS_RELATIONS.map((name) => [name, 'SELECT'] as const),
  );
/**
 * The role may publish versions and record the edge transport (grants `write`: INSERT, and UPDATE
 * of only the delivery counter and the edge report columns).
 */
export async function registerSettingsWritable(db: Db) {
  if (
    !(await privileges(
      db,
      REGISTER_SETTINGS_RELATIONS.map((name) => [name, 'INSERT'] as const),
    ))
  )
    return false;
  const r = await db.query<{ ok: boolean }>(
    `SELECT has_column_privilege('bo_register_settings_deliveries','deliveries','UPDATE')
      AND has_column_privilege('bo_register_settings_edge_state','active_version','UPDATE') ok`,
  );
  return r.rows[0]?.ok === true;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
/** Is this query of GET .../ops/nomenclature the register settings (`register=settings`)? */
export const isRegisterSettingsQuery = (input: unknown) =>
  isObject(input) && input.register === 'settings';

const iso = (value: Date | null) => (value ? value.toISOString() : null);
const byOrder = <T extends { sort: number; code: string }>(list: T[]) =>
  [...list].sort((a, b) => a.sort - b.sort || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
const listsOf = (payload: RegisterSettingsLists): RegisterSettingsLists => ({
  payment_types: payload.payment_types,
  removal_reasons: payload.removal_reasons,
  cash_types: payload.cash_types,
});

type Latest = {
  id: string;
  version: number;
  payload: RegisterSettingsLists & { published_at: string };
  delivered_at: Date | null;
  result: 'applied' | 'rejected' | null;
  reason: string | null;
  recorded_at: Date | null;
};
async function latestOf(db: Db, branch: string): Promise<Latest | undefined> {
  return (
    await db.query<Latest>(
      `SELECT s.id,s.version,s.payload,d.first_delivered_at delivered_at,r.result,r.reason,r.recorded_at
       FROM bo_register_settings s
       LEFT JOIN bo_register_settings_deliveries d ON d.settings_id=s.id
       LEFT JOIN bo_register_settings_receipts r ON r.settings_id=s.id
       WHERE s.branch_id=$1 ORDER BY s.version DESC LIMIT 1`,
      [branch],
    )
  ).rows[0];
}

export type RegisterSettingsDeliveryState =
  'none' | 'published' | 'delivered' | 'applied' | 'rejected';
export interface RegisterSettingsView {
  /** Newest version, null before the first one. */
  version: number | null;
  settings_id: string | null;
  published_at: string | null;
  /** No version yet: `payload` is the starter set (registerSettingsStarter). */
  starter: boolean;
  payload: RegisterSettingsLists;
  delivery: {
    /** Of the newest version: none (no version), published, delivered, applied or rejected. */
    state: RegisterSettingsDeliveryState;
    /** Reason code of a rejected version (SCHEMA_UNSUPPORTED, NO_ENABLED_PAYMENT, ...). */
    reason: string | null;
    /** First hand-over of the newest version to the edge. */
    delivered_at: string | null;
    /** When the edge answered for the newest version. */
    recorded_at: string | null;
    /** Newest version the edge applied (it serves this one while a newer one is pending). */
    applied_version: number | null;
  };
  /** BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED: the edge routes answer. */
  delivery_enabled: boolean;
  /** The actor has register.settings and the role may publish (grants `write`). */
  can_edit: boolean;
}

/**
 * GET .../ops/nomenclature?register=settings (module comment). The caller checks that 092 is
 * readable and passes whether the actor may publish.
 */
export async function readRegisterSettings(
  db: Db,
  branch: string,
  input: unknown,
  access: { canEdit: boolean; deliveryEnabled: boolean },
): Promise<RegisterSettingsView> {
  if (!isObject(input) || Object.keys(input).some((k) => k !== 'register'))
    throw new ErrorCode('INVALID_REQUEST');
  const latest = await latestOf(db, branch);
  const applied = (
    await db.query<{ version: number }>(
      `SELECT version FROM bo_register_settings_receipts
       WHERE branch_id=$1 AND result='applied' ORDER BY version DESC LIMIT 1`,
      [branch],
    )
  ).rows[0];
  return {
    version: latest?.version ?? null,
    settings_id: latest?.id ?? null,
    published_at: latest?.payload.published_at ?? null,
    starter: !latest,
    payload: latest ? listsOf(latest.payload) : registerSettingsStarter(),
    delivery: {
      state: !latest
        ? 'none'
        : (latest.result ?? (latest.delivered_at ? 'delivered' : 'published')),
      reason: latest?.reason ?? null,
      delivered_at: iso(latest?.delivered_at ?? null),
      recorded_at: iso(latest?.recorded_at ?? null),
      applied_version: applied?.version ?? null,
    },
    delivery_enabled: access.deliveryEnabled,
    can_edit: access.canEdit,
  };
}

/** At most this many rows per list in the envelope; the contract narrows it further. */
const LIST_MAX = 100;
/**
 * The command of the envelope. The lists are checked by the contract in the handler, so a wrong
 * row is refused with REGISTER_SETTINGS_INVALID and the path of the first issue, not with the bare
 * INVALID_REQUEST of an unknown command.
 */
export const RegisterSettingsPublishCommand = z.strictObject({
  type: z.literal('register_settings_publish'),
  payment_types: z.array(z.unknown()).max(LIST_MAX),
  removal_reasons: z.array(z.unknown()).max(LIST_MAX),
  cash_types: z.array(z.unknown()).max(LIST_MAX),
});
export type RegisterSettingsPublishInput = z.infer<typeof RegisterSettingsPublishCommand>;
/** POST .../commands body of register_settings_publish (the envelope of model.ts Request). */
export const RegisterSettingsRequest = z.strictObject({
  request_id: z.uuid(),
  reason: z.string().trim().min(3).max(500),
  command: RegisterSettingsPublishCommand,
});
export type RegisterSettingsRequestInput = z.infer<typeof RegisterSettingsRequest>;
/** The right of register_settings_publish (roles.ts BACKOFFICE_P1_PERMISSIONS). */
export const REGISTER_SETTINGS_PERMISSION = 'register.settings' as const;

/** The refinements of RegisterSettingsSchema and how they are refused. */
const REFINEMENTS: Readonly<
  Record<
    string,
    {
      reason:
        | 'REGISTER_REASON_BUILTIN_MISSING'
        | 'REGISTER_NO_ACTIVE_REASON'
        | 'REGISTER_SETTINGS_INVALID';
      path: string;
    }
  >
> = Object.freeze({
  'Each payment method appears once': {
    reason: 'REGISTER_SETTINGS_INVALID',
    path: 'payment_types',
  },
  'Removal reason codes are unique': {
    reason: 'REGISTER_SETTINGS_INVALID',
    path: 'removal_reasons',
  },
  'Every built-in removal reason is present': {
    reason: 'REGISTER_REASON_BUILTIN_MISSING',
    path: 'removal_reasons',
  },
  'At least one removal reason is active': {
    reason: 'REGISTER_NO_ACTIVE_REASON',
    path: 'removal_reasons',
  },
  'Cash type codes are unique': { reason: 'REGISTER_SETTINGS_INVALID', path: 'cash_types' },
});

/**
 * The refusal of an invalid set: the first issue of the row checks (REGISTER_SETTINGS_INVALID with
 * its path, e.g. `payment_types.2.name`), otherwise the first failed rule of the whole set.
 */
export function registerSettingsRefusal(issues: readonly z.core.$ZodIssue[]): ErrorCode {
  const row = issues.find((i) => i.code !== 'custom');
  if (row) return new ErrorCode('INVALID_REQUEST', 'REGISTER_SETTINGS_INVALID', row.path.join('.'));
  const rule = issues.map((i) => REFINEMENTS[i.message]).find((r) => r !== undefined);
  return new ErrorCode(
    'INVALID_REQUEST',
    rule?.reason ?? 'REGISTER_SETTINGS_INVALID',
    rule?.path ?? issues[0]?.path.join('.') ?? '',
  );
}

export interface RegisterSettingsPublished {
  version: number;
  settings_id: string;
  /** false: the set is the newest version already (nothing was written). */
  changed: boolean;
}

/**
 * register_settings_publish in the caller's back-office command transaction (the envelope holds
 * the branch lock, the request id and bo_audit). The newest version is returned unchanged when it
 * already has exactly this set (each list ordered by sort, then code), the edge did not reject it
 * and the edge did not report another version after confirming it (a restored or replaced edge:
 * then only a new version delivers the set again, pull never re-offers an answered version). The
 * version is above every cloud version and above the version the edge reports as active.
 */
export async function publishRegisterSettings(
  db: Db,
  branch: string,
  actor: string,
  c: RegisterSettingsPublishInput,
): Promise<{
  result: RegisterSettingsPublished;
  before: (RegisterSettingsLists & { version: number }) | null;
  entity: string;
}> {
  await lockSettings(db, branch);
  const org = (
    await db.query<{ organization_id: string }>(
      'SELECT organization_id FROM branches WHERE id=$1',
      [branch],
    )
  ).rows[0]?.organization_id;
  if (!org) throw new ErrorCode('NOT_FOUND');
  const now = (await db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
  const draft = RegisterSettingsSchema.safeParse({
    schema_version: REGISTER_SETTINGS_SCHEMA_VERSION,
    settings_id: randomUUID(),
    branch_id: branch,
    version: 1,
    published_at: now.toISOString(),
    payment_types: c.payment_types,
    removal_reasons: c.removal_reasons,
    cash_types: c.cash_types,
  });
  if (!draft.success) throw registerSettingsRefusal(draft.error.issues);
  const lists: RegisterSettingsLists = {
    payment_types: byOrder(draft.data.payment_types),
    removal_reasons: byOrder(draft.data.removal_reasons),
    cash_types: byOrder(draft.data.cash_types),
  };
  const latest = await latestOf(db, branch);
  const edge = (
    await db.query<{
      active_settings_id: string | null;
      active_version: number | null;
      observed_at: Date;
    }>(
      `SELECT active_settings_id,active_version,observed_at FROM bo_register_settings_edge_state
       WHERE branch_id=$1`,
      [branch],
    )
  ).rows[0];
  const before = latest ? { version: latest.version, ...listsOf(latest.payload) } : null;
  const edgeLostLatest =
    latest?.result === 'applied' &&
    latest.recorded_at !== null &&
    edge !== undefined &&
    edge.observed_at.getTime() > latest.recorded_at.getTime() &&
    edge.active_settings_id !== latest.id;
  if (
    latest &&
    latest.result !== 'rejected' &&
    !edgeLostLatest &&
    canonicalJson(listsOf(latest.payload)) === canonicalJson(lists)
  )
    return {
      result: { version: latest.version, settings_id: latest.id, changed: false },
      before,
      entity: latest.id,
    };
  const version = Math.max(latest?.version ?? 0, edge?.active_version ?? 0) + 1;
  if (version > 2147483647) throw new ErrorCode('CONFLICT');
  const settings = RegisterSettingsSchema.parse({
    ...draft.data,
    ...lists,
    version,
  });
  await db.query(
    `INSERT INTO bo_register_settings(id,branch_id,organization_id,version,schema_version,payload,checksum,actor_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      settings.settings_id,
      branch,
      org,
      version,
      REGISTER_SETTINGS_SCHEMA_VERSION,
      settings,
      hashJson(settings),
      actor,
    ],
  );
  return {
    result: { version, settings_id: settings.settings_id, changed: true },
    before,
    entity: settings.settings_id,
  };
}

/**
 * Edge-reported state: an observation, never a command; the latest report is what the edge
 * serves now (the same rules as the station plan edge state, station-plans.ts).
 */
async function recordEdgeState(
  db: Db,
  branch: string,
  device: string,
  request: RegisterSettingsPullRequest,
) {
  await db.query(
    `INSERT INTO bo_register_settings_edge_state AS s(branch_id,device_id,active_settings_id,active_version,observed_at)
     VALUES($1,$2,$3,$4,clock_timestamp())
     ON CONFLICT(branch_id) DO UPDATE SET device_id=EXCLUDED.device_id,
       active_settings_id=EXCLUDED.active_settings_id,active_version=EXCLUDED.active_version,
       observed_at=greatest(s.observed_at,EXCLUDED.observed_at)`,
    [branch, device, request.active?.settings_id ?? null, request.active?.version ?? null],
  );
}

/**
 * The newest version of the device's branch, unless the edge already answered for it. Older
 * versions are never offered: each version is the complete set, so the newest supersedes them.
 */
export async function pullRegisterSettings(pool: DatabasePool, auth: DeviceAuth, input: unknown) {
  const parsed = RegisterSettingsPullRequestSchema.safeParse(input);
  if (!parsed.success) throw new SyncError('INVALID_REQUEST');
  return transaction(pool, async (db) => {
    const branch = await authenticateDevice(db, auth);
    await lockSettings(db, branch);
    await recordEdgeState(db, branch, auth.deviceId, parsed.data);
    const latest = (
      await db.query<{ id: string; payload: unknown; checksum: string; answered: boolean }>(
        `SELECT s.id,s.payload,s.checksum,r.settings_id IS NOT NULL AS answered
         FROM bo_register_settings s
         LEFT JOIN bo_register_settings_receipts r ON r.settings_id=s.id
         WHERE s.branch_id=$1 ORDER BY s.version DESC LIMIT 1`,
        [branch],
      )
    ).rows[0];
    if (!latest || latest.answered) return { delivery: null };
    await db.query(
      `INSERT INTO bo_register_settings_deliveries AS d(settings_id,branch_id,device_id) VALUES($1,$2,$3)
       ON CONFLICT(settings_id) DO UPDATE SET device_id=EXCLUDED.device_id,
         last_delivered_at=greatest(d.last_delivered_at,clock_timestamp()),
         deliveries=least(d.deliveries+1,2147483647)`,
      [latest.id, branch, auth.deviceId],
    );
    return { delivery: { settings: latest.payload, checksum: latest.checksum } };
  });
}

/**
 * Stores the edge verdict once. The receipt must match the version and checksum; an identical
 * repeat returns the same answer, a different verdict for the same version conflicts.
 */
export async function recordRegisterSettingsReceipt(
  pool: DatabasePool,
  auth: DeviceAuth,
  input: unknown,
) {
  const parsed = RegisterSettingsReceiptSchema.safeParse(input);
  if (!parsed.success) throw new SyncError('INVALID_REQUEST');
  const receipt = parsed.data;
  return transaction(pool, async (db) => {
    const branch = await authenticateDevice(db, auth);
    if (receipt.branch_id !== branch) throw new SyncError('NOT_FOUND');
    await lockSettings(db, branch);
    const settings = (
      await db.query<{ version: number; checksum: string }>(
        'SELECT version,checksum FROM bo_register_settings WHERE id=$1 AND branch_id=$2',
        [receipt.settings_id, branch],
      )
    ).rows[0];
    if (!settings) throw new SyncError('NOT_FOUND');
    if (settings.version !== receipt.version || settings.checksum !== receipt.checksum)
      throw new SyncError('CONFLICT');
    const payloadHash = hashJson(receipt);
    const result = { settings_id: receipt.settings_id, recorded: true as const };
    const previous = (
      await db.query<{ payload_hash: string }>(
        'SELECT payload_hash FROM bo_register_settings_receipts WHERE settings_id=$1',
        [receipt.settings_id],
      )
    ).rows[0];
    if (previous) {
      if (previous.payload_hash !== payloadHash) throw new SyncError('CONFLICT');
      return result;
    }
    await db.query(
      `INSERT INTO bo_register_settings_receipts(settings_id,branch_id,device_id,version,checksum,result,reason,payload_hash)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        receipt.settings_id,
        branch,
        auth.deviceId,
        receipt.version,
        receipt.checksum,
        receipt.result,
        receipt.reason ?? null,
        payloadHash,
      ],
    );
    return result;
  });
}

/**
 * The «со списанием» flag of each removal reason in the newest version the edge of the branch
 * APPLIED (receipt result applied), or null when there is none (or 092 is not readable): then
 * every reason writes off, as before 092. Read by the act of realization (realization.ts).
 */
export async function appliedRemovalWriteoff(
  db: Db,
  branch: string,
): Promise<ReadonlyMap<string, boolean> | null> {
  if (
    !(await privileges(db, [
      ['bo_register_settings', 'SELECT'],
      ['bo_register_settings_receipts', 'SELECT'],
    ]))
  )
    return null;
  const row = (
    await db.query<{ reasons: { code: string; writeoff: boolean }[] }>(
      `SELECT s.payload->'removal_reasons' reasons FROM bo_register_settings_receipts r
       JOIN bo_register_settings s ON s.id=r.settings_id AND s.branch_id=r.branch_id
       WHERE r.branch_id=$1 AND r.result='applied' ORDER BY r.version DESC LIMIT 1`,
      [branch],
    )
  ).rows[0];
  return row ? new Map(row.reasons.map((r) => [r.code, r.writeoff === true])) : null;
}

/**
 * Whether an order cancelled after the kitchen started is written off as a dish removal: always
 * without an applied version or without a recorded reason (an app order, a void that carried no
 * reason row); otherwise when one of its void/refund reasons is «со списанием» in the applied
 * version. A reason the version does not list (removed later) writes off, as before. Pure.
 */
export function removalWritesOff(
  writeoff: ReadonlyMap<string, boolean> | null,
  reasons: readonly string[],
): boolean {
  if (writeoff === null || reasons.length === 0) return true;
  return reasons.some((code) => writeoff.get(code) ?? true);
}

export type RegisterSettingsLabels = {
  payment_types: Record<string, string>;
  removal_reasons: Record<string, string>;
};
export const hasRegisterLabels = (labels: RegisterSettingsLabels) =>
  Object.keys(labels.payment_types).length > 0 || Object.keys(labels.removal_reasons).length > 0;

/**
 * Pure merge of payment type and removal reason names across applied versions of a branch
 * (oldest to newest): the newest applied version wins for active names while earlier versions
 * keep names for historical custom removal reasons so past voids/refunds never fall back to codes.
 */
export function mergeRegisterSettingsLabels(
  versions: readonly {
    payment_types?: readonly { code?: unknown; name?: unknown }[] | null;
    removal_reasons?: readonly { code?: unknown; name?: unknown }[] | null;
  }[],
): RegisterSettingsLabels {
  const payment_types: Record<string, string> = {};
  const removal_reasons: Record<string, string> = {};
  for (const v of versions) {
    for (const p of v.payment_types ?? []) {
      if (typeof p.code === 'string' && typeof p.name === 'string' && p.name.trim())
        payment_types[p.code] = p.name.trim();
    }
    for (const r of v.removal_reasons ?? []) {
      if (typeof r.code === 'string' && typeof r.name === 'string' && r.name.trim())
        removal_reasons[r.code] = r.name.trim();
    }
  }
  return { payment_types, removal_reasons };
}

/**
 * Display names from cloud 092 (`bo_register_settings`) for backoffice reports (`sales-report.ts`,
 * `pos-day.ts`): merges every APPLIED version of `branch` (receipt result='applied') oldest to
 * newest. Returns empty maps when 092 is not installed, not readable by this role, or no version
 * has been applied on the point yet (published/rejected versions are never treated as applied).
 */
export async function appliedRegisterLabels(
  db: Db,
  branch: string,
): Promise<RegisterSettingsLabels> {
  if (
    !(await privileges(db, [
      ['bo_register_settings', 'SELECT'],
      ['bo_register_settings_receipts', 'SELECT'],
    ]))
  )
    return { payment_types: {}, removal_reasons: {} };
  const rows = (
    await db.query<{
      payment_types: { code: string; name: string }[] | null;
      removal_reasons: { code: string; name: string }[] | null;
    }>(
      `SELECT s.payload->'payment_types' payment_types,
              s.payload->'removal_reasons' removal_reasons
       FROM bo_register_settings_receipts r
       JOIN bo_register_settings s ON s.id=r.settings_id AND s.branch_id=r.branch_id
       WHERE r.branch_id=$1 AND r.result='applied'
       ORDER BY r.version ASC`,
      [branch],
    )
  ).rows;
  return mergeRegisterSettingsLabels(rows);
}
