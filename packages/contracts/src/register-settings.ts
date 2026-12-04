import { z } from 'zod';
import { PosPaymentMethodSchema, PosRefundReasonSchema } from './cutover-enums.js';
import { PosFiscalPolicySchema, PosRemovalReasonCodeSchema } from './pos-sales.js';
import {
  POS_DISCOUNTS_PER_VERSION,
  PosDiscountSchema,
  RegisterDiscountSchema,
} from './pos-discounts.js';

/**
 * Register settings («Справочники кассы», stage 4 of the iiko map, owner 04.12): payment types,
 * removal/refund reasons and cash in/out types are edited in the back office and delivered to the
 * cashier edge the same way as station plans (cloud owns immutable versions, the edge pulls,
 * applies or rejects, and answers with a durable receipt). docs/operations/backoffice-register-settings.md.
 *
 * v1 keeps the eight payment methods of contracts section 00: the back office switches them on
 * and off, names them for the cashier, orders them and sets their fiscal policy. New payment
 * kinds (Wolt, FreedomSR, «без выручки») are a later contract change.
 */
const uuid = z.uuid();
const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const version = z.number().int().min(1).max(2147483647);
const label = z.string().trim().min(1).max(60);
const sort = z.number().int().min(0).max(999);

/** The only settings schema this edge understands; anything else is rejected SCHEMA_UNSUPPORTED. */
export const REGISTER_SETTINGS_SCHEMA_VERSION = 1;

/** Built-in reason codes stay in every version (they may be renamed or hidden, not removed). */
export const REGISTER_BUILTIN_REASON_CODES = PosRefundReasonSchema.options;
/** Code of a removal reason: one of the built-ins or a custom slug made in the back office. */
export const RegisterReasonCodeSchema = PosRemovalReasonCodeSchema;
/** Code of a cash in/out type (a slug made in the back office). */
export const RegisterCashTypeCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{1,47}$/);

export const RegisterPaymentTypeSchema = z.strictObject({
  code: PosPaymentMethodSchema,
  /** Shown on the cashier screen instead of the built-in name. */
  name: label,
  enabled: z.boolean(),
  fiscal_policy: PosFiscalPolicySchema,
  sort,
});

export const RegisterRemovalReasonSchema = z.strictObject({
  code: RegisterReasonCodeSchema,
  name: label,
  /**
   * iiko «со списанием»: a void or refund with this reason of an order the kitchen already
   * started is written off (store act account 5.07 «Удаление блюд со списанием»). false: no
   * write-off for it.
   */
  writeoff: z.boolean(),
  /** Hidden reasons are not offered on the POS; history keeps their code. */
  active: z.boolean(),
  sort,
});

export const RegisterCashTypeSchema = z.strictObject({
  code: RegisterCashTypeCodeSchema,
  name: label,
  /** in = внесение, out = изъятие. */
  direction: z.enum(['in', 'out']),
  /** Optional cash-flow article (статья ДДС) for finance reports; free text in v1. */
  account: z.string().trim().min(1).max(100).nullable(),
  active: z.boolean(),
  sort,
});

const registerSettingsFields = {
  settings_id: uuid,
  branch_id: uuid,
  version,
  published_at: z.iso.datetime(),
  /** Exactly the eight methods, each once. */
  payment_types: z.array(RegisterPaymentTypeSchema).length(PosPaymentMethodSchema.options.length),
  removal_reasons: z.array(RegisterRemovalReasonSchema).min(1).max(50),
  cash_types: z.array(RegisterCashTypeSchema).max(50),
};
type SettingsRules = {
  payment_types: { code: string }[];
  removal_reasons: { code: string; active: boolean }[];
  cash_types: { code: string }[];
};
const settingsIssues = (s: SettingsRules): string[] => [
  ...(new Set(s.payment_types.map((p) => p.code)).size === s.payment_types.length
    ? []
    : ['Each payment method appears once']),
  ...(new Set(s.removal_reasons.map((r) => r.code)).size === s.removal_reasons.length
    ? []
    : ['Removal reason codes are unique']),
  ...(REGISTER_BUILTIN_REASON_CODES.every((code) => s.removal_reasons.some((r) => r.code === code))
    ? []
    : ['Every built-in removal reason is present']),
  ...(s.removal_reasons.some((r) => r.active) ? [] : ['At least one removal reason is active']),
  ...(new Set(s.cash_types.map((c) => c.code)).size === s.cash_types.length
    ? []
    : ['Cash type codes are unique']),
];

export const RegisterSettingsSchema = z
  .strictObject({
    schema_version: z.literal(REGISTER_SETTINGS_SCHEMA_VERSION),
    ...registerSettingsFields,
  })
  .superRefine((s, ctx) =>
    settingsIssues(s).forEach((message) => ctx.addIssue({ code: 'custom', message })),
  );

/**
 * Schema 2 (cloud 093 / edge 032, «Скидки на кассе»): schema 1 plus the live discounts of the
 * branch. The cloud sends it only to an edge whose pull lists 2 in `accepts`; an edge without
 * `accepts` (031) gets the same version as schema 1 (discounts left out, its own checksum).
 */
export const REGISTER_SETTINGS_SCHEMA_VERSION_DISCOUNTS = 2;
export const RegisterSettingsV2Schema = z
  .strictObject({
    schema_version: z.literal(REGISTER_SETTINGS_SCHEMA_VERSION_DISCOUNTS),
    ...registerSettingsFields,
    discounts: z.array(RegisterDiscountSchema).max(POS_DISCOUNTS_PER_VERSION),
  })
  .superRefine((s, ctx) => {
    settingsIssues(s).forEach((message) => ctx.addIssue({ code: 'custom', message }));
    if (new Set(s.discounts.map((d) => d.id)).size !== s.discounts.length)
      ctx.addIssue({ code: 'custom', message: 'Discount ids are unique' });
    if (new Set(s.discounts.map((d) => d.name.toLowerCase())).size !== s.discounts.length)
      ctx.addIssue({ code: 'custom', message: 'Discount names are unique' });
  });

/** checksum: SHA-256 of the canonical JSON of `settings` (menu-sync protocol v1 canonicalisation). */
export const RegisterSettingsDeliverySchema = z.strictObject({
  settings: RegisterSettingsSchema,
  checksum,
});
/** What a schema-2 edge (032) parses: either form, the cloud picks by `accepts`. */
export const RegisterSettingsAnyDeliverySchema = z.strictObject({
  settings: z.union([RegisterSettingsSchema, RegisterSettingsV2Schema]),
  checksum,
});
export const RegisterSettingsPullRequestSchema = z.strictObject({
  /** Settings version the edge serves now, or null before the first one. */
  active: z.strictObject({ settings_id: uuid, version }).nullable(),
  /** Schema versions this edge applies (032: [1, 2]); absent = [1] (031). */
  accepts: z
    .array(z.union([z.literal(1), z.literal(2)]))
    .min(1)
    .max(2)
    .refine((a) => new Set(a).size === a.length && a.includes(1))
    .optional(),
});
export const RegisterSettingsPullResponseSchema = z.strictObject({
  delivery: RegisterSettingsDeliverySchema.nullable(),
});
export const RegisterSettingsAnyPullResponseSchema = z.strictObject({
  delivery: RegisterSettingsAnyDeliverySchema.nullable(),
});

/** Reasons this edge emits. The cloud accepts any upper-case code from a newer edge. */
export const RegisterSettingsRejectReasonSchema = z.enum([
  'SCHEMA_UNSUPPORTED',
  'INVALID_SETTINGS',
  'VERSION_NOT_NEWER',
  /** pos_sale mode is on and the version would leave no enabled payment method. */
  'NO_ENABLED_PAYMENT',
]);
export const RegisterSettingsReceiptSchema = z
  .strictObject({
    settings_id: uuid,
    branch_id: uuid,
    version,
    checksum,
    result: z.enum(['applied', 'rejected']),
    reason: z
      .string()
      .regex(/^[A-Z][A-Z_]{0,63}$/)
      .optional(),
  })
  .refine(
    (receipt) => (receipt.result === 'rejected') === (receipt.reason !== undefined),
    'A rejected version needs a reason; an applied version must not carry one',
  );
export const RegisterSettingsReceiptResultSchema = z.strictObject({
  settings_id: uuid,
  recorded: z.literal(true),
});

/**
 * What GET pos/config adds for the POS (edge schema031). null when the edge has not applied any
 * version yet: the POS then keeps its built-in names, reasons and free-text cash movements.
 */
export const PosRegisterSettingsSchema = z.strictObject({
  version,
  payment_names: z.record(PosPaymentMethodSchema, label),
  payment_order: z.array(PosPaymentMethodSchema),
  removal_reasons: z.array(
    z.strictObject({ code: RegisterReasonCodeSchema, name: label, writeoff: z.boolean() }),
  ),
  cash_types: z.array(
    z.strictObject({
      code: RegisterCashTypeCodeSchema,
      name: label,
      direction: z.enum(['in', 'out']),
    }),
  ),
  /** Edge 032 with a schema-2 version: the live discounts (POS 0.6.15 ignores the key). */
  discounts: z.array(PosDiscountSchema).max(POS_DISCOUNTS_PER_VERSION).optional(),
});

export type RegisterPaymentType = z.infer<typeof RegisterPaymentTypeSchema>;
export type RegisterRemovalReason = z.infer<typeof RegisterRemovalReasonSchema>;
export type RegisterCashType = z.infer<typeof RegisterCashTypeSchema>;
export type RegisterSettings = z.infer<typeof RegisterSettingsSchema>;
export type RegisterSettingsV2 = z.infer<typeof RegisterSettingsV2Schema>;
export type RegisterSettingsDelivery = z.infer<typeof RegisterSettingsDeliverySchema>;
export type RegisterSettingsPullRequest = z.infer<typeof RegisterSettingsPullRequestSchema>;
export type RegisterSettingsReceipt = z.infer<typeof RegisterSettingsReceiptSchema>;
export type RegisterSettingsRejectReason = z.infer<typeof RegisterSettingsRejectReasonSchema>;
export type PosRegisterSettings = z.infer<typeof PosRegisterSettingsSchema>;
