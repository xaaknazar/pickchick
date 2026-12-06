import { z } from 'zod';

/**
 * Event journal of the cash desk («Администрирование», slice 2 «Журнал событий», owner 05.12;
 * docs/operations/backoffice-admin.md). As the iiko «Журнал событий»: who signed in at the cash
 * desk, opened and closed the cash shift, put money in or took it out, voided or refunded a
 * receipt, cancelled an order, stopped a dish or closed the order intake. The edge (schema037)
 * keeps these rows in local_audit (schema004) as before and, for the actions listed here only,
 * sends each new row in the durable posSales stream as event kind `audit` (pos_sale_outbox,
 * contracts 5.6), with the details the edge knows at that moment. The cloud (101) stores each
 * event once (cloud_pos_audit, append-only) and the back-office journal shows it next to the
 * office journals.
 *
 * Never a token, a PIN, a password or a hash of one: the payload is the audit row, the account
 * name and the business details below.
 */
const uuid = z.uuid();
const money = z.string().regex(/^(0|[1-9]\d{0,18})$/, 'Must be whole minor units');
const signedMoney = z.string().regex(/^(0|-?[1-9]\d{0,18})$/, 'Must be whole minor units');
// The edge bounds these texts in characters (at most 300, a name 100); a JavaScript length counts
// UTF-16 units, so the bound here is wider: a row the edge accepted is never refused on the way.
const text = z.string().min(1).max(1200);

/** The posSales event kind of an audit row (edge 037 / cloud 101). */
export const POS_AUDIT_EVENT_KIND = 'audit' as const;

/**
 * The local_audit actions that travel (the trigger of edge 037 lists exactly these). Everything
 * else stays on the edge: sales and receipts travel as their own events, personal shifts as
 * `attendance`, and the roster, PIN set-up and password changes are not journal events here.
 */
export const POS_AUDIT_ACTIONS = [
  'staff.pin_login',
  'staff.password_login',
  'staff.session_logout',
  'cash_shift.opened',
  'cash_shift.closed',
  'cash_shift.movement',
  'pos_sale.voided',
  'pos_sale.refunded',
  'order.cancelled',
  'availability.changed',
  'ordering.opened',
  'ordering.closed',
] as const;
export const PosAuditActionSchema = z.enum(POS_AUDIT_ACTIONS);

/**
 * What the edge knew at the moment of the action, by action:
 * - cash_shift.opened: cash_shift_id, opening_cash_minor;
 * - cash_shift.closed: cash_shift_id, counted_cash_minor, discrepancy_minor, reason (the closing
 *   comment, when there was one);
 * - cash_shift.movement: cash_shift_id, direction (`in` = внесение, `out` = изъятие),
 *   amount_minor, reason;
 * - pos_sale.voided and pos_sale.refunded: order_id, refund_id, amount_minor, reason_code, reason,
 *   approved_by_staff_id (who confirmed it with the PIN);
 * - order.cancelled: order_id, reason;
 * - availability.changed: variant_id, state (`stopped` or `available`), reason.
 * Sign-ins, sign-outs and the order intake carry no details.
 */
export const PosAuditDetailsSchema = z.strictObject({
  cash_shift_id: uuid.optional(),
  opening_cash_minor: money.optional(),
  counted_cash_minor: money.optional(),
  discrepancy_minor: signedMoney.optional(),
  direction: z.enum(['in', 'out']).optional(),
  amount_minor: money.optional(),
  reason: text.optional(),
  order_id: uuid.optional(),
  refund_id: uuid.optional(),
  reason_code: z
    .string()
    .regex(/^[a-z][a-z_]{0,39}$/)
    .optional(),
  approved_by_staff_id: uuid.optional(),
  variant_id: uuid.optional(),
  state: z.enum(['stopped', 'available']).optional(),
});

/**
 * The payload of one `audit` event: the local_audit row (audit_id, staff_id, action, resource_id,
 * occurred_at), the account name of local_staff at that moment, the cash desk when the edge knows
 * it (the session of a sign-in, the shift of a cash action, the desk of a void or refund) and the
 * details above. `staff_id` is the edge account; for a roster account it is
 * edgeStaffId(employee, role), so the cloud finds the employee card.
 */
export const PosAuditEventSchema = z.strictObject({
  audit_id: uuid,
  branch_id: uuid,
  staff_id: uuid,
  staff_name: text.optional(),
  action: PosAuditActionSchema,
  resource_id: uuid,
  occurred_at: z.iso.datetime({ offset: true }),
  terminal_id: uuid.optional(),
  details: PosAuditDetailsSchema.optional(),
});

export type PosAuditAction = z.infer<typeof PosAuditActionSchema>;
export type PosAuditDetails = z.infer<typeof PosAuditDetailsSchema>;
export type PosAuditEvent = z.infer<typeof PosAuditEventSchema>;
