import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { transaction, type DatabaseClient, type DatabasePool } from '@pickchick/database';
import {
  REGISTER_BUILTIN_REASON_CODES,
  REGISTER_SETTINGS_SCHEMA_VERSION,
  REGISTER_SETTINGS_SCHEMA_VERSION_DISCOUNTS,
  REGISTER_SETTINGS_SCHEMA_VERSION_RECEIPT,
  REGISTER_SETTINGS_SCHEMA_VERSION_WOLT,
  REGISTER_WOLT_PAYMENT_METHOD,
  RegisterSettingsPullRequestSchema,
  RegisterSettingsReceiptSchema,
  RegisterSettingsSchema,
  RegisterSettingsV2Schema,
  RegisterSettingsV3Schema,
  RegisterSettingsV4Schema,
  type PosPaymentMethod,
  type RegisterReceipt,
  type RegisterCashType,
  type RegisterDiscount,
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
import { registerDiscounts } from './discounts.js';
import { branchReceipt } from './branch-settings-store.js';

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
 *
 * «Скидки на кассе» (cloud 094, docs/operations/backoffice-pos-discounts.md): with 094 every new
 * version is schema 2, the lists plus the active discounts of the branch (`discounts`, empty while
 * the discount editor is not available). checksum is the SHA-256 of the stored version, checksum_v1
 * the SHA-256 of its schema 1 form (registerSettingsV1Form: without `discounts`, schema_version 1).
 * An edge that pulls with `accepts` [1, 2] (032) gets schema 2 and checksum; an edge without
 * `accepts` (031) gets the schema 1 form and checksum_v1, byte for byte what 092 sent for a
 * schema 1 version. The receipt names either checksum. A change of the active discounts publishes
 * a new version with the lists of the newest one (publishRegisterSettingsDiscounts), only when the
 * branch already has a version. Without 094 everything is exactly as in 092 (schema 1 only).
 *
 * «Wolt на кассе» (cloud 096, docs/operations/backoffice-wolt.md): with 096 every new version is
 * schema 3, schema 2 with the ninth payment method aggregator_wolt (a set without it, from a
 * cabinet before 096 or the lists of a schema 1/2 version, gets it switched off, named «Wolt»).
 * Who gets what is decided by `accepts` of the pull, never guessed: [1, 2, 3] (edge 034) the
 * stored version and checksum; [1, 2] (032/033) the schema 2 form (registerSettingsV2Form:
 * without aggregator_wolt and without the Wolt channel of the discounts, a discount left without a
 * channel dropped, schema_version 2) and its SHA-256, computed from the stored version; no
 * `accepts` (031) the schema 1 form (also without aggregator_wolt) and checksum_v1. So an edge
 * before 034 never receives aggregator_wolt or the channel wolt, which it would refuse
 * INVALID_SETTINGS (it parses the eight methods of 092 and the three channels strictly). The
 * receipt names any of the three checksums. Without 096 everything is exactly as in 094.
 *
 * «Настройки точки» (cloud 102, docs/operations/backoffice-admin.md «Срез 3»): with 102 a new
 * version is schema 4 when the point has a receipt block that says something (address, thanks or
 * the bottom line; branch-settings-store.ts branchReceipt): schema 3 plus `receipt`. Without one
 * it is schema 3 exactly as before. [1, 2, 3, 4] (edge 038) gets the stored version and checksum;
 * [1, 2, 3] (034-037) the schema 3 form (registerSettingsV3Form: without `receipt`,
 * schema_version 3) and its SHA-256; [1, 2] and no `accepts` the schema 2 and schema 1 forms of
 * that, as before. So an edge before 038 never receives `receipt`, which it would refuse. The
 * receipt names any of the four checksums. Saving texts on «Настройки точки» publishes a new
 * version with the lists and the discounts of the newest one (publishRegisterSettingsReceipt).
 */
type Db = Pick<DatabaseClient, 'query'>;

/** cloud 092 relations (register-settings-grants.mjs). */
export const REGISTER_SETTINGS_RELATIONS = Object.freeze([
  'bo_register_settings',
  'bo_register_settings_deliveries',
  'bo_register_settings_receipts',
  'bo_register_settings_edge_state',
]);

/** Russian names of the eight payment methods of 092 in the order of the starter set. */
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
/** The ninth method (cloud 096): its starter name and its place, right after Glovo. */
export const REGISTER_WOLT_STARTER_NAME = 'Wolt';
const WOLT_STARTER_INDEX = 6;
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
export function registerSettingsStarter(wolt = false): RegisterSettingsLists {
  const methods = wolt
    ? [
        ...REGISTER_PAYMENT_STARTER.slice(0, WOLT_STARTER_INDEX),
        [REGISTER_WOLT_PAYMENT_METHOD, REGISTER_WOLT_STARTER_NAME] as const,
        ...REGISTER_PAYMENT_STARTER.slice(WOLT_STARTER_INDEX),
      ]
    : REGISTER_PAYMENT_STARTER;
  return {
    payment_types: methods.map(([code, name], i) => ({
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

/** cloud 094 is installed: versions carry checksum_v1 and may be schema 2. */
export async function registerSettings094(db: Db): Promise<boolean> {
  const r = await db.query<{ ok: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('bo_register_settings')
       AND attname='checksum_v1' AND NOT attisdropped) ok`,
  );
  return r.rows[0]?.ok === true;
}

/**
 * cloud 096 is installed: versions may be schema 3 (aggregator_wolt). Cloud 102 replaces the CHECK
 * of 096 by its wider one (schema 4), which implies 096.
 */
export async function registerSettings096(db: Db): Promise<boolean> {
  const r = await db.query<{ ok: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('bo_register_settings')
       AND conname IN ('bo_register_settings_schema_096_check','bo_register_settings_schema_102_check')) ok`,
  );
  return r.rows[0]?.ok === true;
}

/** The payment types of 092: without aggregator_wolt (an older edge parses exactly eight). */
const withoutWoltPayment = (types: unknown) =>
  Array.isArray(types)
    ? types.filter((t) => !isObject(t) || t['code'] !== REGISTER_WOLT_PAYMENT_METHOD)
    : types;
/** The discounts as an edge before 034 takes them: no channel wolt, none left without a channel. */
const withoutWoltDiscountChannels = (discounts: unknown) =>
  Array.isArray(discounts)
    ? discounts.flatMap((d) => {
        if (!isObject(d) || !Array.isArray(d['channels'])) return [d];
        if (!d['channels'].includes('wolt')) return [d];
        const channels = d['channels'].filter((c) => c !== 'wolt');
        return channels.length ? [{ ...d, channels }] : [];
      })
    : discounts;

/**
 * The schema 3 form of a stored version (what an edge with `accepts` [1, 2, 3] receives, 034-037):
 * a schema 1, 2 or 3 version as it is; a schema 4 one without `receipt` and with schema_version 3,
 * every other key in its place.
 */
export function registerSettingsV3Form(payload: Record<string, unknown>): Record<string, unknown> {
  if (payload['schema_version'] !== REGISTER_SETTINGS_SCHEMA_VERSION_RECEIPT) return payload;
  return Object.fromEntries(
    Object.entries(payload)
      .filter(([key]) => key !== 'receipt')
      .map(([key, value]) =>
        key === 'schema_version' ? [key, REGISTER_SETTINGS_SCHEMA_VERSION_WOLT] : [key, value],
      ),
  );
}

/**
 * The schema 1 form of a stored version (what an edge without `accepts` receives): a schema 1
 * version as it is; a schema 2, 3 or 4 one without `discounts` (and without aggregator_wolt and
 * `receipt`) and with schema_version 1, every other key in its place.
 */
export function registerSettingsV1Form(stored: Record<string, unknown>): Record<string, unknown> {
  const payload = registerSettingsV3Form(stored);
  const schema = payload['schema_version'];
  if (
    schema !== REGISTER_SETTINGS_SCHEMA_VERSION_DISCOUNTS &&
    schema !== REGISTER_SETTINGS_SCHEMA_VERSION_WOLT
  )
    return payload;
  return Object.fromEntries(
    Object.entries(payload)
      .filter(([key]) => key !== 'discounts')
      .map(([key, value]) =>
        key === 'schema_version'
          ? [key, REGISTER_SETTINGS_SCHEMA_VERSION]
          : key === 'payment_types'
            ? [key, withoutWoltPayment(value)]
            : [key, value],
      ),
  );
}

/**
 * The schema 2 form of a stored version (what an edge with `accepts` [1, 2] receives, 032/033): a
 * schema 1 or 2 version as it is; a schema 3 (or the schema 3 form of a schema 4) one without
 * aggregator_wolt, without the channel wolt of its discounts (a discount of Wolt only is left out)
 * and with schema_version 2, every other key in its place.
 */
export function registerSettingsV2Form(stored: Record<string, unknown>): Record<string, unknown> {
  const payload = registerSettingsV3Form(stored);
  if (payload['schema_version'] !== REGISTER_SETTINGS_SCHEMA_VERSION_WOLT) return payload;
  return Object.fromEntries(
    Object.entries(payload).map(([key, value]) =>
      key === 'schema_version'
        ? [key, REGISTER_SETTINGS_SCHEMA_VERSION_DISCOUNTS]
        : key === 'payment_types'
          ? [key, withoutWoltPayment(value)]
          : key === 'discounts'
            ? [key, withoutWoltDiscountChannels(value)]
            : [key, value],
    ),
  );
}

/**
 * A set of lists for a schema 3 version: aggregator_wolt added switched off, named «Wolt», sorted
 * after the methods there are, when the set does not have it (a cabinet before 096, or the lists
 * of a schema 1/2 version). A set that has it stays as it is.
 */
export function withWoltPaymentType(lists: RegisterSettingsLists): RegisterSettingsLists {
  if (lists.payment_types.some((t) => t.code === REGISTER_WOLT_PAYMENT_METHOD)) return lists;
  const sort = Math.min(999, Math.max(-10, ...lists.payment_types.map((t) => t.sort)) + 10);
  return {
    ...lists,
    payment_types: byOrder([
      ...lists.payment_types,
      {
        code: REGISTER_WOLT_PAYMENT_METHOD,
        name: REGISTER_WOLT_STARTER_NAME,
        enabled: false,
        fiscal_policy: 'not_required',
        sort,
      },
    ]),
  };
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
  payload: RegisterSettingsLists & {
    published_at: string;
    schema_version: number;
    discounts?: RegisterDiscount[];
    receipt?: RegisterReceipt;
  };
  delivered_at: Date | null;
  result: 'applied' | 'rejected' | null;
  reason: string | null;
  recorded_at: Date | null;
  /**
   * The edge answered for a reduced form of the version: the schema 1 form of a version that holds
   * discounts (an edge 031), or any older form of a schema 3 version (an edge before 034 never
   * got aggregator_wolt) or of a schema 4 one (an edge before 038 never got the receipt texts).
   * Publishing the same set again then makes a new version.
   */
  answered_without_discounts: boolean;
};
async function latestOf(db: Db, branch: string): Promise<Latest | undefined> {
  return (
    await db.query<Latest>(
      `SELECT s.id,s.version,s.payload,d.first_delivered_at delivered_at,r.result,r.reason,r.recorded_at,
         coalesce(r.checksum<>s.checksum AND (jsonb_array_length(s.payload->'discounts')>0
           OR s.schema_version>=3),false) answered_without_discounts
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
  /**
   * «Скидки на кассе» (cloud 094): schema of the newest version (1 before 094, null without one)
   * and its discounts (RegisterDiscountSchema; empty for schema 1).
   */
  schema_version: number | null;
  discounts: RegisterDiscount[];
  /**
   * The newest version the edge applied: its schema as the edge took it (1 = an edge without
   * discounts, 031, or a schema 1 version; 2 = without Wolt, 032/033, or a schema 2 version) and
   * the discounts it holds, by id and revision (the cabinet's «На кассе» of each discount). null
   * before the first applied version.
   */
  applied: {
    version: number;
    schema_version: number;
    discounts: { id: string; revision: number }[];
  } | null;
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
  const appliedRow = (
    await db.query<{
      version: number;
      checksum: string;
      stored: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT r.version,r.checksum,s.checksum stored,s.payload
       FROM bo_register_settings_receipts r
       JOIN bo_register_settings s ON s.id=r.settings_id AND s.branch_id=r.branch_id
       WHERE r.branch_id=$1 AND r.result='applied' ORDER BY r.version DESC LIMIT 1`,
      [branch],
    )
  ).rows[0];
  // The form the edge took is the one whose checksum it answered with (pullRegisterSettings).
  const appliedForm = appliedRow ? formAnswered(appliedRow.payload, appliedRow.checksum) : null;
  const appliedSchema = Number(appliedForm?.['schema_version'] ?? 1);
  const appliedDiscounts =
    appliedSchema >= REGISTER_SETTINGS_SCHEMA_VERSION_DISCOUNTS &&
    Array.isArray(appliedForm?.['discounts'])
      ? (appliedForm['discounts'] as RegisterDiscount[]).map((d) => ({
          id: d.id,
          revision: d.revision,
        }))
      : [];
  const applied = appliedRow ? { version: appliedRow.version } : undefined;
  return {
    version: latest?.version ?? null,
    settings_id: latest?.id ?? null,
    published_at: latest?.payload.published_at ?? null,
    starter: !latest,
    payload: latest
      ? listsOf(latest.payload)
      : registerSettingsStarter(await registerSettings096(db)),
    delivery: {
      state: !latest
        ? 'none'
        : (latest.result ?? (latest.delivered_at ? 'delivered' : 'published')),
      reason: latest?.reason ?? null,
      delivered_at: iso(latest?.delivered_at ?? null),
      recorded_at: iso(latest?.recorded_at ?? null),
      applied_version: applied?.version ?? null,
    },
    schema_version: latest?.payload.schema_version ?? null,
    discounts: latest?.payload.discounts ?? [],
    applied: applied
      ? {
          version: applied.version,
          schema_version: appliedSchema,
          discounts: appliedDiscounts,
        }
      : null,
    delivery_enabled: access.deliveryEnabled,
    can_edit: access.canEdit,
  };
}

/**
 * The form of a stored version an edge answered for, by the checksum of its receipt: the stored
 * one, the schema 3 form, the schema 2 form, otherwise the schema 1 form.
 */
export function formAnswered(payload: Record<string, unknown>, checksum: string) {
  if (hashJson(payload) === checksum) return payload;
  for (const form of [registerSettingsV3Form(payload), registerSettingsV2Form(payload)])
    if (hashJson(form) === checksum) return form;
  return registerSettingsV1Form(payload);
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
  // Wolt (cloud 096): only a schema 3 version has aggregator_wolt.
  'Schema 1 and 2 carry the eight methods of 092': {
    reason: 'REGISTER_SETTINGS_INVALID',
    path: 'payment_types',
  },
  'Schema 3 carries aggregator_wolt': {
    reason: 'REGISTER_SETTINGS_INVALID',
    path: 'payment_types',
  },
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
 * already has exactly this set (each list ordered by sort, then code) and the same discounts, the
 * edge did not reject it and the edge did not report another version after confirming it (a
 * restored or replaced edge: then only a new version delivers the set again, pull never re-offers
 * an answered version). The version is above every cloud version and above the version the edge
 * reports as active. `discounts`: the active discounts go into the version (the discount editor is
 * available, discounts.ts discountsAvailable); otherwise a schema 2 version has none.
 */
export async function publishRegisterSettings(
  db: Db,
  branch: string,
  actor: string,
  c: RegisterSettingsPublishInput,
  options: { discounts?: boolean } = {},
): Promise<{
  result: RegisterSettingsPublished;
  before: (RegisterSettingsLists & { version: number }) | null;
  entity: string;
}> {
  await lockSettings(db, branch);
  const org = await organizationOf(db, branch);
  const now = (await db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
  // With 096 a set may carry aggregator_wolt (checked as schema 3); a set without it (a cabinet
  // before 096) is checked as before and gets it switched off in writeVersion. Without 096 a set
  // with it is refused (REGISTER_SETTINGS_INVALID, payment_types).
  const wolt =
    (await registerSettings096(db)) &&
    c.payment_types.some((t) => isObject(t) && t['code'] === REGISTER_WOLT_PAYMENT_METHOD);
  const identity = {
    settings_id: randomUUID(),
    branch_id: branch,
    version: 1,
    published_at: now.toISOString(),
    payment_types: c.payment_types,
    removal_reasons: c.removal_reasons,
    cash_types: c.cash_types,
  };
  const draft = wolt
    ? RegisterSettingsV3Schema.safeParse({
        schema_version: REGISTER_SETTINGS_SCHEMA_VERSION_WOLT,
        ...identity,
        discounts: [],
      })
    : RegisterSettingsSchema.safeParse({
        schema_version: REGISTER_SETTINGS_SCHEMA_VERSION,
        ...identity,
      });
  if (!draft.success) throw registerSettingsRefusal(draft.error.issues);
  const lists: RegisterSettingsLists = {
    payment_types: byOrder(draft.data.payment_types),
    removal_reasons: byOrder(draft.data.removal_reasons),
    cash_types: byOrder(draft.data.cash_types),
  };
  return writeVersion(db, branch, org, actor, now, lists, options.discounts === true);
}

async function organizationOf(db: Db, branch: string) {
  const org = (
    await db.query<{ organization_id: string }>(
      'SELECT organization_id FROM branches WHERE id=$1',
      [branch],
    )
  ).rows[0]?.organization_id;
  if (!org) throw new ErrorCode('NOT_FOUND');
  return org;
}

/**
 * What a version says, for "nothing changed": the lists, the discounts (none in schema 1) and the
 * receipt block (only schema 4 has one).
 */
const contentOf = (
  lists: RegisterSettingsLists,
  discounts: readonly RegisterDiscount[] | undefined,
  receipt: RegisterReceipt | null | undefined,
) => canonicalJson({ ...listsOf(lists), discounts: discounts ?? [], receipt: receipt ?? null });

/** The shared write of a version (publishRegisterSettings, publishRegisterSettingsDiscounts). */
async function writeVersion(
  db: Db,
  branch: string,
  org: string,
  actor: string,
  now: Date,
  setLists: RegisterSettingsLists,
  /** true: the live discounts; false: none; a list: exactly these (the newest version's). */
  withDiscounts: boolean | readonly RegisterDiscount[],
) {
  let lists = setLists;
  // Without cloud 094 the version is schema 1, exactly as in 092; with 096 schema 3, with the
  // ninth method always there (switched off when the set has none) and the Wolt discounts.
  const wolt = await registerSettings096(db);
  if (wolt) lists = withWoltPaymentType(lists);
  const discounts = (await registerSettings094(db))
    ? Array.isArray(withDiscounts)
      ? [...withDiscounts]
      : withDiscounts
        ? await registerDiscounts(db, branch, { wolt })
        : []
    : null;
  // «Настройки точки» (cloud 102): the receipt block of the point makes it schema 4.
  const receipt = wolt && discounts !== null ? await branchReceipt(db, branch) : null;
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
  // An edge that took the newest version without its discounts (031) gets them only from a new
  // version once it is 032: publishing the same set again makes one.
  if (
    latest &&
    latest.result !== 'rejected' &&
    !edgeLostLatest &&
    !latest.answered_without_discounts &&
    contentOf(latest.payload, latest.payload.discounts, latest.payload.receipt) ===
      contentOf(lists, discounts ?? undefined, receipt)
  )
    return {
      result: { version: latest.version, settings_id: latest.id, changed: false },
      before,
      entity: latest.id,
    };
  const version = Math.max(latest?.version ?? 0, edge?.active_version ?? 0) + 1;
  if (version > 2147483647) throw new ErrorCode('CONFLICT');
  const identity = {
    settings_id: randomUUID(),
    branch_id: branch,
    version,
    published_at: now.toISOString(),
  };
  if (discounts === null) {
    const settings = RegisterSettingsSchema.parse({
      schema_version: REGISTER_SETTINGS_SCHEMA_VERSION,
      ...identity,
      ...lists,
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
  } else {
    const parsed = (
      receipt
        ? RegisterSettingsV4Schema
        : wolt
          ? RegisterSettingsV3Schema
          : RegisterSettingsV2Schema
    ).safeParse({
      schema_version: receipt
        ? REGISTER_SETTINGS_SCHEMA_VERSION_RECEIPT
        : wolt
          ? REGISTER_SETTINGS_SCHEMA_VERSION_WOLT
          : REGISTER_SETTINGS_SCHEMA_VERSION_DISCOUNTS,
      ...identity,
      ...lists,
      discounts,
      ...(receipt ? { receipt } : {}),
    });
    if (!parsed.success)
      throw new ErrorCode(
        'INVALID_REQUEST',
        'REGISTER_SETTINGS_INVALID',
        parsed.error.issues.some((i) => i.path[0] === 'receipt') ? 'receipt' : 'discounts',
      );
    const settings = parsed.data;
    const v1 = RegisterSettingsSchema.parse(registerSettingsV1Form(settings));
    await db.query(
      `INSERT INTO bo_register_settings(id,branch_id,organization_id,version,schema_version,payload,checksum,
         checksum_v1,actor_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        settings.settings_id,
        branch,
        org,
        version,
        settings.schema_version,
        settings,
        hashJson(settings),
        hashJson(v1),
        actor,
      ],
    );
  }
  return {
    result: { version, settings_id: identity.settings_id, changed: true },
    before,
    entity: identity.settings_id,
  };
}

/**
 * «Скидки на кассе»: after a command that changed the active discounts of the branch (discount_state
 * or discount_save of an active discount), in the same transaction, a new version with the lists
 * of the newest version and the active discounts now, published by `actor` (the manager who
 * changed the discount). Nothing (null) without cloud 094, without read rights on 092 or before the
 * first version of the branch («Сначала опубликуйте справочники кассы»). A role that may read but
 * not publish versions (grants `on`) refuses the command: NOT_READY/REGISTER_SETTINGS_READ_ONLY,
 * so a discount never changes in the cloud while the cash desk keeps the old one silently.
 */
export async function publishRegisterSettingsDiscounts(
  db: Db,
  branch: string,
  actor: string,
): Promise<RegisterSettingsPublished | null> {
  if (!(await registerSettingsReady(db)) || !(await registerSettings094(db))) return null;
  await lockSettings(db, branch);
  const latest = await latestOf(db, branch);
  if (!latest) return null;
  if (!(await registerSettingsWritable(db)))
    throw new ErrorCode('NOT_READY', 'REGISTER_SETTINGS_READ_ONLY');
  const org = await organizationOf(db, branch);
  const now = (await db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
  return (await writeVersion(db, branch, org, actor, now, listsOf(latest.payload), true)).result;
}

/**
 * «Настройки точки» (cloud 102): after the owner saved settings whose receipt block differs from
 * the one of the newest version, in the same transaction, a new version with the lists and the
 * discounts of the newest version and the receipt block now, published by `actor`. Nothing (null)
 * without read rights on 092 or before the first version of the point (the texts then go with the
 * first one). A role that may read but not publish versions (grants `on`) refuses the command:
 * NOT_READY/REGISTER_SETTINGS_READ_ONLY, so the texts never change in the cloud while the cash desk
 * keeps the old ones silently.
 */
export async function publishRegisterSettingsReceipt(
  db: Db,
  branch: string,
  actor: string,
): Promise<RegisterSettingsPublished | null> {
  if (!(await registerSettingsReady(db))) return null;
  await lockSettings(db, branch);
  const latest = await latestOf(db, branch);
  if (!latest) return null;
  if (
    canonicalJson(latest.payload.receipt ?? null) ===
    canonicalJson((await branchReceipt(db, branch)) ?? null)
  )
    return null;
  if (!(await registerSettingsWritable(db)))
    throw new ErrorCode('NOT_READY', 'REGISTER_SETTINGS_READ_ONLY');
  const org = await organizationOf(db, branch);
  const now = (await db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
  return (
    await writeVersion(
      db,
      branch,
      org,
      actor,
      now,
      listsOf(latest.payload),
      latest.payload.discounts ?? [],
    )
  ).result;
}

/**
 * The newest version of the point and how far it got, for «Настройки точки»: its version, its
 * receipt block, the delivery state, and whether the edge answered for a form without the receipt
 * (an edge before 038). null without 092 rights or without a version.
 */
export async function registerSettingsReceiptState(db: Db, branch: string) {
  if (!(await registerSettingsReady(db))) return null;
  const latest = await latestOf(db, branch);
  if (!latest) return null;
  return {
    version: latest.version,
    receipt: latest.payload.receipt ?? null,
    state: (latest.result ?? (latest.delivered_at ? 'delivered' : 'published')) as
      'published' | 'delivered' | 'applied' | 'rejected',
    without_receipt: latest.answered_without_discounts,
    recorded_at: iso(latest.recorded_at),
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
    // checksum_v1 exists from cloud 094 on; before it every version is schema 1.
    const latest = (
      await db.query<{
        id: string;
        payload: Record<string, unknown>;
        checksum: string;
        checksum_v1: string;
        answered: boolean;
      }>(
        `SELECT s.id,s.payload,s.checksum,coalesce(to_jsonb(s)->>'checksum_v1',s.checksum) checksum_v1,
           r.settings_id IS NOT NULL AS answered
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
    // 038 lists 4 in `accepts`, 034-037 list 3 (the schema 3 form: no receipt), 032 lists 2 (the
    // schema 2 form: no Wolt), an edge without it (031) gets the schema 1 form.
    const accepts = parsed.data.accepts ?? [];
    if (accepts.includes(4))
      return { delivery: { settings: latest.payload, checksum: latest.checksum } };
    if (accepts.includes(3)) {
      const settings = registerSettingsV3Form(latest.payload);
      return {
        delivery: {
          settings,
          checksum: settings === latest.payload ? latest.checksum : hashJson(settings),
        },
      };
    }
    if (accepts.includes(2)) {
      const settings = registerSettingsV2Form(latest.payload);
      return {
        delivery: {
          settings,
          checksum: settings === latest.payload ? latest.checksum : hashJson(settings),
        },
      };
    }
    return {
      delivery: {
        settings: registerSettingsV1Form(latest.payload),
        checksum: latest.checksum_v1,
      },
    };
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
      await db.query<{
        version: number;
        checksum: string;
        checksum_v1: string;
        payload: Record<string, unknown>;
      }>(
        `SELECT version,checksum,coalesce(to_jsonb(s)->>'checksum_v1',checksum) checksum_v1,payload
         FROM bo_register_settings s WHERE id=$1 AND branch_id=$2`,
        [receipt.settings_id, branch],
      )
    ).rows[0];
    if (!settings) throw new SyncError('NOT_FOUND');
    // The edge answers for the form it received: the stored one (checksum), the schema 3 form of
    // a schema 4 version or the schema 2 form of a schema 3/4 version (their SHA-256) or the
    // schema 1 form (checksum_v1).
    if (
      settings.version !== receipt.version ||
      (settings.checksum !== receipt.checksum &&
        settings.checksum_v1 !== receipt.checksum &&
        hashJson(registerSettingsV3Form(settings.payload)) !== receipt.checksum &&
        hashJson(registerSettingsV2Form(settings.payload)) !== receipt.checksum)
    )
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
