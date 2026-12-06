import { z } from 'zod';

/**
 * Staff roster of the cashier edge («Сотрудники и ПИН из кабинета», stage 5 «Персонал» of the iiko
 * map, owner 05.12; docs/operations/backoffice-staff.md, slice 1). As in iiko, the employee and the
 * POS PIN are kept in the back office and reach the cash desk by themselves: the cloud owns
 * immutable roster versions, the edge (schema035) pulls one, applies it in one transaction or
 * rejects it, and answers with a durable receipt, exactly like register settings
 * (register-settings.ts). An edge without 035 never pulls; the operator roster file and the local
 * PIN scripts (scripts/staff-roster-apply.mjs, staff-pin-setup.mjs) stay as they are.
 *
 * The PIN itself never leaves the back-office request that sets it. A roster carries, per person,
 * only what scripts/staff-pin-setup.mjs stores on the edge today (packages/local-orders
 * staff-passwords.ts setStaffPin): the lookup login HMAC-SHA256(pin_key, pin) and the scrypt-v1
 * salt and verifier of 'PickChick-PIN:' + pin. pin_key is the branch's cloud lookup key; the edge
 * keeps it next to its own local key and looks a PIN up under both, so PINs set earlier by the
 * scripts keep working.
 */
const uuid = z.uuid();
const hex64 = z.string().regex(/^[a-f0-9]{64}$/);
const version = z.number().int().min(1).max(2147483647);

/** The only roster schema this edge understands; anything else is rejected SCHEMA_UNSUPPORTED. */
export const STAFF_ROSTER_SCHEMA_VERSION = 1;
/** Upper bound of people in one roster (one point). */
export const STAFF_ROSTER_MAX_STAFF = 200;
/** POS PINs set in the back office: 4 digits, the length of the installed POS PIN pad. */
export const STAFF_PIN_FORMAT = /^[0-9]{4}$/;

/** Edge roles a roster grants (the kitchen keeps its shared login, never in a roster). */
export const StaffRosterRoleSchema = z.enum(['cashier', 'shift_manager']);

export const StaffRosterPinSchema = z.strictObject({
  algorithm: z.literal('scrypt-v1'),
  /** HMAC-SHA256(pin_key, pin), hex: the local_staff_passwords login of the PIN. */
  login: hex64,
  salt: hex64,
  verifier: hex64,
});

export const StaffRosterEntrySchema = z.strictObject({
  /** edgeStaffId(employee_id, role) (backoffice-core edge-staff.ts): the local_staff id. */
  edge_staff_id: uuid,
  employee_id: uuid,
  name: z.string().trim().min(1).max(100),
  role: StaffRosterRoleSchema,
  /** null: no PIN set in the back office; the edge keeps whatever local PIN the person has. */
  pin: StaffRosterPinSchema.nullable(),
});

/**
 * One roster version: every person with access to the cash desk of the branch. A person who is
 * not in the newest applied roster but was in an earlier one is revoked by the edge (sessions
 * too); accounts that were never in a roster (shared kitchen login, accounts set up by hand) are
 * never touched.
 */
export const StaffRosterSchema = z
  .strictObject({
    schema_version: z.literal(STAFF_ROSTER_SCHEMA_VERSION),
    roster_id: uuid,
    branch_id: uuid,
    version,
    created_at: z.iso.datetime({ offset: true }),
    pin_key: hex64,
    staff: z.array(StaffRosterEntrySchema).max(STAFF_ROSTER_MAX_STAFF),
  })
  .superRefine((r, ctx) => {
    const ids = r.staff.map((s) => s.edge_staff_id);
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({ code: 'custom', message: 'Edge staff ids are unique' });
    const employees = r.staff.map((s) => s.employee_id);
    if (new Set(employees).size !== employees.length)
      ctx.addIssue({ code: 'custom', message: 'One role per employee' });
    const logins = r.staff.flatMap((s) => (s.pin ? [s.pin.login] : []));
    if (new Set(logins).size !== logins.length)
      ctx.addIssue({ code: 'custom', message: 'PINs are unique within the branch' });
  });

/** checksum: SHA-256 of the canonical JSON of `roster` (menu-sync protocol v1 canonicalisation). */
export const StaffRosterDeliverySchema = z.strictObject({
  roster: StaffRosterSchema,
  checksum: hex64,
});
export const StaffRosterPullRequestSchema = z.strictObject({
  /** Roster version the edge serves now, or null before the first one. */
  active: z.strictObject({ roster_id: uuid, version }).nullable(),
  accepts: z.array(z.literal(STAFF_ROSTER_SCHEMA_VERSION)).min(1).max(1),
});
export const StaffRosterPullResponseSchema = z.strictObject({
  delivery: StaffRosterDeliverySchema.nullable(),
});

/** Reasons this edge emits. The cloud accepts any upper-case code from a newer edge. */
export const StaffRosterRejectReasonSchema = z.enum([
  'SCHEMA_UNSUPPORTED',
  'INVALID_ROSTER',
  'VERSION_NOT_NEWER',
  /** A roster PIN login is already the login of an account outside the roster on this edge. */
  'PIN_CONFLICT',
  /** An account of the roster was revoked by the operator and cannot be re-activated. */
  'ACCOUNT_REVOKED',
]);
export const StaffRosterReceiptSchema = z
  .strictObject({
    roster_id: uuid,
    branch_id: uuid,
    version,
    checksum: hex64,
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
export const StaffRosterReceiptResultSchema = z.strictObject({
  roster_id: uuid,
  recorded: z.literal(true),
});

/** Back-office command bodies (right staff.pin, cloud 097). The PIN is never echoed or logged. */
export const StaffPinSetSchema = z.strictObject({
  employee_id: uuid,
  pin: z.string().regex(STAFF_PIN_FORMAT),
});
export const StaffPinClearSchema = z.strictObject({
  employee_id: uuid,
});

export type StaffRosterRole = z.infer<typeof StaffRosterRoleSchema>;
export type StaffRosterPin = z.infer<typeof StaffRosterPinSchema>;
export type StaffRosterEntry = z.infer<typeof StaffRosterEntrySchema>;
export type StaffRoster = z.infer<typeof StaffRosterSchema>;
export type StaffRosterDelivery = z.infer<typeof StaffRosterDeliverySchema>;
export type StaffRosterPullRequest = z.infer<typeof StaffRosterPullRequestSchema>;
export type StaffRosterReceipt = z.infer<typeof StaffRosterReceiptSchema>;
export type StaffRosterRejectReason = z.infer<typeof StaffRosterRejectReasonSchema>;
