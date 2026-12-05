import { z } from 'zod';
import { SalesChannelSchema } from './cutover-enums.js';

/**
 * «Скидки на кассе» (stage 4 «Касса и зал», owner 04.12.2026, decision «Оба по очереди»):
 * discounts made in the back office (bo_discounts, cloud 075 + 094) reach the cashier edge inside
 * the register settings delivery (schema_version 2, edge 032) and the cashier applies them to an
 * order. Replicates the discounts the point uses in iiko today (live read 04.12): manual percent
 * on the whole order or on chosen dishes, a fixed amount, an amount the cashier types (FreedomSR),
 * a name for the receipt, combinable or not, optional manager PIN.
 * docs/operations/backoffice-pos-discounts.md.
 *
 * Computed only by the edge (checkout/quotes): the POS lists what may apply now and shows what the
 * edge priced. iiko method «К полной сумме заказа»: every discount is taken from the gross amount
 * of its lines, never after another discount.
 */
const uuid = z.uuid();
const revision = z.number().int().min(1).max(2147483647);
const tenge = z.string().regex(/^[1-9][0-9]{0,14}00$/);
const clock = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/);
const clockEnd = z.string().regex(/^(?:(?:[01][0-9]|2[0-3]):[0-5][0-9]|24:00)$/);
const distinct = (values: readonly unknown[]) => new Set(values).size === values.length;
/** Catalog slug (= MenuSourceIdSchema of index.ts, repeated here to avoid an import cycle). */
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

/** percent: percent_bp of its lines; amount: value_minor; open_amount: the cashier types it. */
export const PosDiscountKindSchema = z.enum(['percent', 'amount', 'open_amount']);
/** At most this many discounts on one order (iiko has no limit; five is far above use). */
export const POS_DISCOUNTS_PER_ORDER = 5;
/** At most this many live discounts in one register settings version. */
export const POS_DISCOUNTS_PER_VERSION = 50;

/**
 * When a discount may be applied, as the back office stores it: [start_at, end_at) (each
 * optional), ISO weekdays 1..7 and up to four daily windows in Almaty time (none = all day).
 */
export const PosDiscountScheduleSchema = z
  .strictObject({
    start_at: z.iso.datetime().nullable(),
    end_at: z.iso.datetime().nullable(),
    weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7).refine(distinct),
    hours: z.array(z.strictObject({ from: clock, to: clockEnd })).max(4),
  })
  .refine((s) => s.hours.every((h) => h.from < h.to), 'A window ends before it starts');

/**
 * One discount inside register settings v2 (cloud builds it from an active bo_discounts row).
 * scope by catalog slugs: a line is in scope when its menu item source_id is in `products` or
 * its menu category source_id is in `categories`; both empty = every line.
 */
export const RegisterDiscountSchema = z
  .strictObject({
    id: uuid,
    revision,
    name: z.string().trim().min(1).max(80),
    /** iiko «Название в пречеке»; null = name. Printed on the receipt and order ticket. */
    receipt_name: z.string().trim().min(1).max(40).nullable(),
    kind: PosDiscountKindSchema,
    /** percent only: 100..10000 basis points (1 %..100 %). */
    percent_bp: z.number().int().min(1).max(10000).nullable(),
    /** amount only: whole tenge in tiyn. */
    value_minor: tenge.nullable(),
    /** iiko «Применять, если сумма заказа не менее»: on the order subtotal; null = any. */
    min_order_minor: tenge.nullable(),
    scope: z.strictObject({
      categories: z.array(slug).max(30).refine(distinct),
      products: z.array(slug).max(100).refine(distinct),
    }),
    /** POS channels only (the app and kiosk ones stay in the cloud). Never empty. */
    // At most every channel once (Wolt: only in settings schema 3, edge 034).
    channels: z
      .array(SalesChannelSchema)
      .min(1)
      .max(SalesChannelSchema.options.length)
      .refine(distinct),
    schedule: PosDiscountScheduleSchema,
    requires_manager_pin: z.boolean(),
    /** iiko «Можно использовать с другими скидками». */
    combinable: z.boolean(),
  })
  .refine(
    (d) =>
      (d.kind === 'percent') === (d.percent_bp !== null) &&
      (d.kind === 'amount') === (d.value_minor !== null),
    'A percent has percent_bp, an amount has value_minor, an open amount has neither',
  );

/** What pos/config.register_settings adds for the POS (edge 032; absent on a 031 edge). */
export const PosDiscountSchema = z.strictObject({
  id: uuid,
  name: z.string().trim().min(1).max(80),
  receipt_name: z.string().trim().min(1).max(40).nullable(),
  kind: PosDiscountKindSchema,
  percent_bp: z.number().int().min(1).max(10000).nullable(),
  value_minor: tenge.nullable(),
  min_order_minor: tenge.nullable(),
  /** true when scope lists products or categories (the POS says «на выбранные блюда»). */
  partial: z.boolean(),
  channels: z.array(SalesChannelSchema).min(1).max(SalesChannelSchema.options.length),
  schedule: PosDiscountScheduleSchema,
  requires_manager_pin: z.boolean(),
  combinable: z.boolean(),
});

/** The cashier's choice in POST checkout/quotes (pos_sale only). */
export const PosDiscountChoiceSchema = z.strictObject({
  discount_id: uuid,
  /** open_amount only: whole tenge typed by the cashier; absent for the other kinds. */
  amount_minor: tenge.optional(),
});
export const PosDiscountChoicesSchema = z
  .array(PosDiscountChoiceSchema)
  .min(1)
  .max(POS_DISCOUNTS_PER_ORDER)
  .refine((c) => distinct(c.map((x) => x.discount_id)), 'A discount is chosen once');

/** A discount the edge applied, carried by the quote (and so by the order and the sale). */
export const AppliedDiscountSchema = z.strictObject({
  discount_id: uuid,
  revision,
  name: z.string().trim().min(1).max(80),
  receipt_name: z.string().trim().min(1).max(40).nullable(),
  kind: PosDiscountKindSchema,
  amount_minor: tenge,
});

/** Edge errors of discounts in checkout/quotes (409 unless noted). */
export const PosDiscountErrorSchema = z.enum([
  /** Not in the applied register settings version (or no version / a 031 payload). */
  'DISCOUNT_UNKNOWN',
  /** Outside its schedule, not for this sales channel, or no line in its scope. */
  'DISCOUNT_NOT_APPLICABLE',
  /** Subtotal below min_order_minor. */
  'DISCOUNT_MIN_ORDER',
  /** open_amount without amount, another kind with one, or more than its lines. 400. */
  'DISCOUNT_AMOUNT_INVALID',
  /** Two or more discounts and one of them is not combinable. */
  'DISCOUNT_NOT_COMBINABLE',
  /**
   * The discounts would leave nothing to pay. A free order is «Питание персонала» or «Маркетинг»
   * (без выручки); a sale of 0 ₸ has no tender and no fiscal receipt.
   */
  'DISCOUNT_WHOLE_ORDER',
  /** A chosen discount requires the manager PIN and the approval is missing or does not match. */
  'APPROVAL_REQUIRED',
]);

/** Approval subject of action 'discount': the discounts chosen and the subtotal the manager saw. */
export const DiscountApprovalSubjectSchema = z.strictObject({
  discount_ids: z.array(uuid).min(1).max(POS_DISCOUNTS_PER_ORDER).refine(distinct),
  amount_minor: z.string().regex(/^(?:0|[1-9][0-9]{0,17})$/),
});

const ALMATY_OFFSET_MS = 5 * 60 * 60 * 1000;
/**
 * Whether a schedule allows a discount at `at` (Almaty, UTC+5 without DST): inside
 * [start_at, end_at), on one of the weekdays and, when windows exist, inside one of them.
 * Shared by the edge (authoritative) and the POS (which only lists what applies now).
 */
export function discountActiveAt(
  schedule: z.infer<typeof PosDiscountScheduleSchema>,
  at: Date,
): boolean {
  const t = at.getTime();
  if (schedule.start_at && t < Date.parse(schedule.start_at)) return false;
  if (schedule.end_at && t >= Date.parse(schedule.end_at)) return false;
  const local = new Date(t + ALMATY_OFFSET_MS);
  const weekday = ((local.getUTCDay() + 6) % 7) + 1;
  if (!schedule.weekdays.includes(weekday)) return false;
  if (schedule.hours.length === 0) return true;
  const hhmm = `${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')}`;
  return schedule.hours.some((h) => hhmm >= h.from && hhmm < h.to);
}

export type PosDiscountKind = z.infer<typeof PosDiscountKindSchema>;
export type PosDiscountSchedule = z.infer<typeof PosDiscountScheduleSchema>;
export type RegisterDiscount = z.infer<typeof RegisterDiscountSchema>;
export type PosDiscount = z.infer<typeof PosDiscountSchema>;
export type PosDiscountChoice = z.infer<typeof PosDiscountChoiceSchema>;
export type AppliedDiscount = z.infer<typeof AppliedDiscountSchema>;
export type PosDiscountError = z.infer<typeof PosDiscountErrorSchema>;
