/**
 * Cloud 098 («Явки с кассы», owner 05.12.2026; docs/operations/backoffice-staff.md, slice 2):
 * rights of the shared API role on the 098 ledger of cash desk attendance marks, set by
 * `attendance-owner.mjs deploy-098` (on) and `attendance-owner.mjs grants on|off`.
 *
 * - on: SELECT and INSERT on cloud_pos_attendance: the posSales receiver stores a mark once and the
 *   time sheet lists the marks of unknown cash desk accounts. Never UPDATE or DELETE (the 098
 *   trigger refuses both as well).
 * - off: none; the receiver then ends a batch before an attendance event (the edge sends it again
 *   later) and the time sheet shows no unknown marks.
 *
 * The receiver also needs what the API role has from other owners: INSERT on bo_workforce_events
 * (workforce-grants.mjs) and SELECT on bo_records. Nothing else changes here.
 */
export const ATTENDANCE_RELATIONS = Object.freeze(['cloud_pos_attendance']);
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** Reset SQL for `role` on the 098 ledger (module comment); skipped before 098. */
export function attendanceGrants(role, enabled, schema = 'public') {
  if (!NAME.test(role ?? '') || !NAME.test(schema) || typeof enabled !== 'boolean')
    throw new Error('Invalid attendance grants');
  const body = ATTENDANCE_RELATIONS.map(
    (name) =>
      `IF to_regclass('${schema}.${name}') IS NOT NULL THEN ` +
      `REVOKE ALL ON "${schema}"."${name}" FROM "${role}";` +
      (enabled ? `GRANT SELECT, INSERT ON "${schema}"."${name}" TO "${role}";` : '') +
      ' END IF;',
  ).join(' ');
  return `DO $pos_attendance$ BEGIN ${body} END $pos_attendance$;`;
}
