import { z } from 'zod';

/**
 * Attendance from the cash desk («Явки с кассы», stage 5 «Персонал», slice 2, owner 05.12;
 * docs/operations/backoffice-staff.md). As the personal shift of iikoFront: a person opens their
 * own working shift at the cash desk with their PIN and closes it at the end; every open/close is
 * an attendance mark. The edge (schema036) stores the mark and sends it in the durable posSales
 * stream as event kind `attendance` (pos_sale_outbox, contracts 5.6); the cloud (098) stores it
 * once and turns it into a back-office workforce event (bo_workforce_events, source `pos`), which
 * the time sheet («Табель») proposes as a paid interval for the manager to confirm, exactly like
 * imported device marks today (docs/operations/workforce.md).
 *
 * A personal shift is not the cash shift (local_cash_shifts): a cook or a runner with a PIN opens
 * a personal shift without any cash desk money; a cashier opens both.
 */
const uuid = z.uuid();

/** The posSales event kind of an attendance mark (edge 036 / cloud 098). */
export const POS_ATTENDANCE_EVENT_KIND = 'attendance' as const;

export const PosAttendanceDirectionSchema = z.enum(['in', 'out']);

/**
 * The payload of one `attendance` event. `staff_id` is the edge account (local_staff.id); for a
 * roster account it is edgeStaffId(employee, role), so the cloud finds the employee card.
 * `personal_shift_id` pairs the `in` with its `out`. `closed_by`: who closed the shift when it was
 * not the person (a shift manager closing a forgotten shift); absent when the person did.
 */
export const PosAttendanceEventSchema = z
  .strictObject({
    attendance_id: uuid,
    personal_shift_id: uuid,
    branch_id: uuid,
    staff_id: uuid,
    terminal_id: uuid,
    direction: PosAttendanceDirectionSchema,
    occurred_at: z.iso.datetime({ offset: true }),
    closed_by_staff_id: uuid.optional(),
  })
  .refine(
    (e) => e.direction === 'out' || e.closed_by_staff_id === undefined,
    'Only a close can name who closed it',
  );

/** GET pos/personal-shift: the personal shift of the signed-in person, or null. */
export const PosPersonalShiftSchema = z.strictObject({
  personal_shift_id: uuid,
  staff_id: uuid,
  opened_at: z.iso.datetime({ offset: true }),
  terminal_id: uuid,
});
export const PosPersonalShiftStateSchema = z.strictObject({
  shift: PosPersonalShiftSchema.nullable(),
});

/**
 * Additive request and list shapes of the edge routes (edge 036). POST pos/personal-shift/close
 * names the open shift it closes (a retry never closes a later one); POST
 * pos/personal-shift/close-other is the shift manager closing the open shift of another person.
 * GET pos/personal-shifts lists the open shifts of the branch for the shift manager.
 */
export const PosPersonalShiftCloseSchema = z.strictObject({ personal_shift_id: uuid });
export const PosPersonalShiftClosedSchema = z.strictObject({
  personal_shift_id: uuid,
  staff_id: uuid,
  opened_at: z.iso.datetime({ offset: true }),
  closed_at: z.iso.datetime({ offset: true }),
  terminal_id: uuid,
  closed_terminal_id: uuid,
  closed_by_staff_id: uuid,
});
export const PosPersonalShiftCloseResultSchema = z.strictObject({
  closed: PosPersonalShiftClosedSchema,
});
export const PosOpenPersonalShiftSchema = PosPersonalShiftSchema.extend({
  name: z.string().min(1).max(100),
  role: z.enum(['cashier', 'shift_manager', 'kitchen']),
});
export const PosPersonalShiftListSchema = z.strictObject({
  shifts: z.array(PosOpenPersonalShiftSchema).max(500),
  server_time: z.iso.datetime({ offset: true }),
});

export type PosAttendanceDirection = z.infer<typeof PosAttendanceDirectionSchema>;
export type PosAttendanceEvent = z.infer<typeof PosAttendanceEventSchema>;
export type PosPersonalShift = z.infer<typeof PosPersonalShiftSchema>;
export type PosPersonalShiftClosed = z.infer<typeof PosPersonalShiftClosedSchema>;
export type PosOpenPersonalShift = z.infer<typeof PosOpenPersonalShiftSchema>;
export type PosPersonalShiftList = z.infer<typeof PosPersonalShiftListSchema>;
