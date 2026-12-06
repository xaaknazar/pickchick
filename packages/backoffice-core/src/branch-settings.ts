import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DatabaseClient } from '@pickchick/database';
import {
  REGISTER_RECEIPT_ADDRESS_MAX,
  REGISTER_RECEIPT_LINE_MAX,
  REGISTER_RECEIPT_LINES_MAX,
  RegisterReceiptSchema,
  registerReceiptFilled,
} from '@pickchick/contracts';
import { canonicalJson } from '@pickchick/menu-sync';
import { BackofficeError as ErrorCode } from './model.js';
import {
  BUSINESS_DAY_START_MAX,
  BUSINESS_DAY_START_STEP,
  branchSettingsReady,
  branchSettingsWritable,
} from './branch-settings-store.js';
import {
  publishRegisterSettingsReceipt,
  registerSettingsReceiptState,
  type RegisterSettingsPublished,
} from './register-settings.js';

/**
 * «Администрирование» -> «Настройки точки» (slice 3, cloud 102, owner 05.12.2026;
 * docs/operations/backoffice-admin.md «Срез 3»): as the iiko «Администрирование -> Настройки».
 *
 * - Read: GET .../admin/settings (right admin.settings, only the ready role «Владелец»): the legal
 *   entity and the BIN, the code, the name and the time zone of the point (read only, changed by
 *   the operator), the newest settings version (or the defaults before the first one), the last
 *   versions with who saved them and why, and how far the receipt texts got to the cash desk.
 * - Command: branch_settings_save {expected_version, settings} in the envelope of POST
 *   .../commands (request id, reason, bo_audit, branch lock). Every save is a new version (cloud
 *   102 bo_branch_settings, append-only, the newest in force); the same settings again are a
 *   no-op. When the receipt block changed, a new register settings version carries it to the
 *   cash desk in the same transaction (register-settings.ts publishRegisterSettingsReceipt,
 *   schema 4; edge 038 and the printer of the cash desk).
 * - The start of the business day is read by the reports (branch-settings-store.ts).
 */
type Db = Pick<DatabaseClient, 'query'>;

export const BRANCH_SETTINGS_PERMISSION = 'admin.settings' as const;
/** How many versions the screen lists. */
export const BRANCH_SETTINGS_HISTORY = 20;

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
/** A working day: open and close «HH:MM»; close may be «24:00»; a close before open is after midnight. */
export const OpeningDaySchema = z
  .strictObject({
    open: z.string().regex(TIME),
    close: z.string().regex(TIME).or(z.literal('24:00')),
  })
  .refine((d) => d.open !== d.close, { message: 'Open and close differ', path: ['close'] })
  .nullable();
const trimmed = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    // eslint-disable-next-line no-control-regex
    .refine((v) => v === v.trim() && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(v));
const lines = z.array(trimmed(REGISTER_RECEIPT_LINE_MAX)).max(REGISTER_RECEIPT_LINES_MAX);
/** What the owner edits. */
export const BranchSettingsSchema = z
  .strictObject({
    address_kk: trimmed(REGISTER_RECEIPT_ADDRESS_MAX).nullable(),
    address_ru: trimmed(REGISTER_RECEIPT_ADDRESS_MAX).nullable(),
    /** +7 and ten digits (the phone of the point, never of a guest). */
    phone: z
      .string()
      .regex(/^\+7\d{10}$/)
      .nullable(),
    /** Monday first; null is a day off. */
    opening_hours: z.array(OpeningDaySchema).length(7),
    /** Minutes after Almaty midnight: 0-360, step 30. */
    business_day_start: z
      .number()
      .int()
      .min(0)
      .max(BUSINESS_DAY_START_MAX)
      .refine((m) => m % BUSINESS_DAY_START_STEP === 0),
    receipt: z.strictObject({
      thanks_kk: lines,
      thanks_ru: lines,
      footer_kk: lines,
      footer_ru: lines,
    }),
  })
  .superRefine((s, ctx) => {
    if ((s.address_kk === null) !== (s.address_ru === null))
      ctx.addIssue({
        code: 'custom',
        message: 'Both languages',
        path: [s.address_kk === null ? 'address_kk' : 'address_ru'],
      });
    for (const kind of ['thanks', 'footer'] as const) {
      const kk = s.receipt[`${kind}_kk`].length,
        ru = s.receipt[`${kind}_ru`].length;
      if ((kk === 0) !== (ru === 0))
        ctx.addIssue({
          code: 'custom',
          message: 'Both languages',
          path: ['receipt', kk === 0 ? `${kind}_kk` : `${kind}_ru`],
        });
    }
  });
export type BranchSettings = z.infer<typeof BranchSettingsSchema>;

/** The command of the envelope; the settings are checked in the handler (path of the refusal). */
export const BranchSettingsSaveCommand = z.strictObject({
  type: z.literal('branch_settings_save'),
  /** The version the owner edited (0 before the first one); another newest version is STALE. */
  expected_version: z.number().int().min(0).max(2147483647),
  settings: z.unknown(),
});
export type BranchSettingsSaveInput = z.infer<typeof BranchSettingsSaveCommand>;
/** POST .../commands body of branch_settings_save (the envelope of model.ts Request). */
export const BranchSettingsRequest = z.strictObject({
  request_id: z.uuid(),
  reason: z.string().trim().min(3).max(500),
  command: BranchSettingsSaveCommand,
});
export type BranchSettingsRequestInput = z.infer<typeof BranchSettingsRequest>;

/** The settings before the first version: no address, no phone, 10:00-22:00, midnight, no texts. */
export function branchSettingsDefaults(): BranchSettings {
  return {
    address_kk: null,
    address_ru: null,
    phone: null,
    opening_hours: Array.from({ length: 7 }, () => ({ open: '10:00', close: '22:00' })),
    business_day_start: 0,
    receipt: { thanks_kk: [], thanks_ru: [], footer_kk: [], footer_ru: [] },
  };
}

type Row = {
  id: string;
  version: number;
  address_kk: string | null;
  address_ru: string | null;
  phone: string | null;
  opening_hours: BranchSettings['opening_hours'];
  business_day_start: number;
  thanks_kk: string[];
  thanks_ru: string[];
  footer_kk: string[];
  footer_ru: string[];
  reason: string;
  actor_id: string;
  actor_name: string | null;
  created_at: Date;
};
const SELECT = `SELECT s.id,s.version,s.address_kk,s.address_ru,s.phone,s.opening_hours,s.business_day_start,
  s.receipt_thanks_kk thanks_kk,s.receipt_thanks_ru thanks_ru,s.receipt_footer_kk footer_kk,
  s.receipt_footer_ru footer_ru,s.reason,s.actor_id,m.name actor_name,s.created_at
  FROM bo_branch_settings s LEFT JOIN catalog_managers m ON m.id=s.actor_id`;
const settingsOf = (r: Row): BranchSettings => ({
  address_kk: r.address_kk,
  address_ru: r.address_ru,
  phone: r.phone,
  opening_hours: r.opening_hours,
  business_day_start: r.business_day_start,
  receipt: {
    thanks_kk: r.thanks_kk,
    thanks_ru: r.thanks_ru,
    footer_kk: r.footer_kk,
    footer_ru: r.footer_ru,
  },
});
async function latestRow(db: Db, branch: string) {
  return (
    await db.query<Row>(`${SELECT} WHERE s.branch_id=$1 ORDER BY s.version DESC LIMIT 1`, [branch])
  ).rows[0];
}
/** The receipt block a register settings version gets from these settings (contracts schema 4). */
export const receiptOfSettings = (s: BranchSettings) =>
  RegisterReceiptSchema.parse({
    address_kk: s.address_kk,
    address_ru: s.address_ru,
    ...s.receipt,
  });

/**
 * How far the receipt texts got: `none` (no texts and no address: the cash desk prints its own
 * lines), `no_register` (no register settings version yet, the texts go with the first one, or
 * 092 is not readable), `not_sent` (the newest register settings version has other texts),
 * `published` / `delivered` / `applied` / `rejected` (the newest register settings version has
 * these texts), `old_edge` (the edge applied it without the texts: a server of the point before
 * 038).
 */
export type ReceiptDeliveryState =
  | 'none'
  | 'no_register'
  | 'not_sent'
  | 'published'
  | 'delivered'
  | 'applied'
  | 'rejected'
  | 'old_edge';

export interface BranchSettingsView {
  schema_version: 1;
  branch: { id: string; code: string; name: string; timezone: string };
  /** null when the API role may not read legal_entities. */
  legal_entity: { name: string; bin: string } | null;
  /** The newest version, null before the first one (then `settings` are the defaults). */
  version: number | null;
  saved_at: string | null;
  saved_by: string | null;
  reason: string | null;
  settings: BranchSettings;
  history: { version: number; saved_at: string; saved_by: string | null; reason: string }[];
  receipt_delivery: {
    state: ReceiptDeliveryState;
    /** The register settings version of the state (null for none / no_register). */
    version: number | null;
    recorded_at: string | null;
  };
  /** The actor holds admin.settings and the API role may save (grants `on`). */
  can_edit: boolean;
}

/** GET .../admin/settings. The caller checks admin.settings and that 102 is readable. */
export async function readBranchSettings(
  db: Db,
  branch: string,
  access: { canEdit: boolean },
): Promise<BranchSettingsView> {
  if (!(await branchSettingsReady(db))) throw new ErrorCode('NOT_READY');
  const point = (
    await db.query<{
      id: string;
      code: string;
      name: string;
      timezone: string;
      legal_entity_id: string;
    }>('SELECT id::text,code,name,timezone,legal_entity_id::text FROM branches WHERE id=$1', [
      branch,
    ])
  ).rows[0];
  if (!point) throw new ErrorCode('NOT_FOUND');
  const legalReadable =
    (
      await db.query<{ ok: boolean }>(
        "SELECT has_table_privilege(current_user,'legal_entities','SELECT') ok",
      )
    ).rows[0]?.ok === true;
  const legal = legalReadable
    ? (
        await db.query<{ name: string; bin: string }>(
          'SELECT name,bin FROM legal_entities WHERE id=$1',
          [point.legal_entity_id],
        )
      ).rows[0]
    : undefined;
  const rows = (
    await db.query<Row>(`${SELECT} WHERE s.branch_id=$1 ORDER BY s.version DESC LIMIT $2`, [
      branch,
      BRANCH_SETTINGS_HISTORY,
    ])
  ).rows;
  const latest = rows[0];
  const settings = latest ? settingsOf(latest) : branchSettingsDefaults();
  return {
    schema_version: 1,
    branch: { id: point.id, code: point.code, name: point.name, timezone: point.timezone },
    legal_entity: legal ? { name: legal.name, bin: legal.bin } : null,
    version: latest?.version ?? null,
    saved_at: latest ? latest.created_at.toISOString() : null,
    saved_by: latest?.actor_name ?? null,
    reason: latest?.reason ?? null,
    settings,
    history: rows.map((r) => ({
      version: r.version,
      saved_at: r.created_at.toISOString(),
      saved_by: r.actor_name,
      reason: r.reason,
    })),
    receipt_delivery: await receiptDelivery(db, branch, settings),
    can_edit: access.canEdit && (await branchSettingsWritable(db)),
  };
}

async function receiptDelivery(
  db: Db,
  branch: string,
  settings: BranchSettings,
): Promise<BranchSettingsView['receipt_delivery']> {
  const receipt = receiptOfSettings(settings);
  const filled = registerReceiptFilled(receipt);
  const register = await registerSettingsReceiptState(db, branch);
  const none = { version: null, recorded_at: null };
  if (!filled && (!register || register.receipt === null)) return { state: 'none', ...none };
  if (!register) return { state: 'no_register', ...none };
  const at = { version: register.version, recorded_at: register.recorded_at };
  if (canonicalJson(register.receipt) !== canonicalJson(filled ? receipt : null))
    return { state: 'not_sent', ...at };
  if (!filled) return { state: 'none', ...none };
  if (register.state === 'applied' && register.without_receipt) return { state: 'old_edge', ...at };
  return { state: register.state, ...at };
}

/** The refusal of invalid settings: INVALID_REQUEST/BRANCH_SETTINGS_INVALID with the path. */
function refusal(issues: readonly z.core.$ZodIssue[]) {
  return new ErrorCode(
    'INVALID_REQUEST',
    'BRANCH_SETTINGS_INVALID',
    ['settings', ...(issues[0]?.path ?? [])].join('.'),
  );
}

export interface BranchSettingsSaved {
  version: number;
  /** false: the settings are the newest version already (nothing was written). */
  changed: boolean;
  /** The register settings version that carries the new receipt texts, or null. */
  register_version: number | null;
}

/**
 * branch_settings_save in the caller's back-office command transaction (the envelope holds the
 * branch lock, the request id and bo_audit). The caller checked admin.settings.
 */
export async function saveBranchSettings(
  db: Db,
  branch: string,
  organization: string,
  actor: string,
  request: { request_id: string; reason: string; command: BranchSettingsSaveInput },
): Promise<{ result: BranchSettingsSaved; before: BranchSettings | null; entity: string }> {
  if (!(await branchSettingsWritable(db))) throw new ErrorCode('NOT_READY');
  const parsed = BranchSettingsSchema.safeParse(request.command.settings);
  if (!parsed.success) throw refusal(parsed.error.issues);
  const settings = parsed.data;
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    'bo:branch-settings:' + branch,
  ]);
  const latest = await latestRow(db, branch);
  if ((latest?.version ?? 0) !== request.command.expected_version)
    throw new ErrorCode('CONFLICT', 'BRANCH_SETTINGS_STALE');
  const before = latest ? settingsOf(latest) : null;
  let version = latest?.version ?? 0;
  let entity = latest?.id ?? '';
  const changed = !before || canonicalJson(before) !== canonicalJson(settings);
  if (changed) {
    version += 1;
    entity = randomUUID();
    await db.query(
      `INSERT INTO bo_branch_settings(id,branch_id,organization_id,version,address_kk,address_ru,phone,
         opening_hours,business_day_start,receipt_thanks_kk,receipt_thanks_ru,receipt_footer_kk,
         receipt_footer_ru,reason,actor_id,request_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        entity,
        branch,
        organization,
        version,
        settings.address_kk,
        settings.address_ru,
        settings.phone,
        JSON.stringify(settings.opening_hours),
        settings.business_day_start,
        settings.receipt.thanks_kk,
        settings.receipt.thanks_ru,
        settings.receipt.footer_kk,
        settings.receipt.footer_ru,
        request.reason.trim(),
        actor,
        request.request_id,
      ],
    );
  }
  // The receipt texts go to the cash desk with a new register settings version (also when an
  // earlier save could not send them: the newest register settings version has other texts).
  const register: RegisterSettingsPublished | null = await publishRegisterSettingsReceipt(
    db,
    branch,
    actor,
  );
  return {
    result: { version, changed, register_version: register?.version ?? null },
    before,
    entity: entity || randomUUID(),
  };
}
