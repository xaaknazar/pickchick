/**
 * Edge schema036 («Явки с кассы», docs/operations/backoffice-staff.md «Срез 2»): the exact
 * privileges of the 036 objects. Only the edge HTTP runtime (staff-facing) touches them:
 *
 * - local_personal_shifts: SELECT, INSERT (open) and UPDATE of exactly the four closing columns
 *   (state, closed_at, closed_terminal_id, closed_by_staff_id); the 036 guard allows only one
 *   open -> closed change and never a DELETE.
 * - local_attendance_marks: SELECT and INSERT (immutable rows).
 *
 * The posSales event of a mark goes into pos_sale_outbox with the runtime's existing 026 INSERT
 * (pos-sales-grants.mjs RUNTIME_PRIVILEGES), and the POS sync worker sends it with its existing
 * 026 rights; 036 widens only the kind CHECK. No other role reaches the 036 tables. Additive:
 * edge-runtime-grants.mjs (a full reset) composes this after 036, and the guarded 035 -> 036 step
 * (personal-shifts-upgrade-db.mjs) grants exactly this. Without it the runtime answers 404 on the
 * personal shift routes and the cash desk shows no personal shift.
 */
export const PERSONAL_SHIFTS_MIGRATION = '036_edge_personal_shifts.sql';

/** Runtime table privileges, in the shape of STAFF_ROSTER_WORKER_PRIVILEGES. */
export const PERSONAL_SHIFTS_RUNTIME_PRIVILEGES = Object.freeze({
  local_personal_shifts: Object.freeze({
    select: true,
    insert: true,
    update: Object.freeze(['closed_at', 'closed_by_staff_id', 'closed_terminal_id', 'state']),
  }),
  local_attendance_marks: Object.freeze({ select: true, insert: true, update: Object.freeze([]) }),
});

const identifier = (value) => {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value))
    throw new Error('Invalid personal shifts grant identifier');
  return '"' + value + '"';
};

/** The privilege rows this step adds, in the role|relation|column|privilege form of the tools. */
export function personalShiftsEntries(role) {
  identifier(role);
  const rows = [];
  for (const [table, p] of Object.entries(PERSONAL_SHIFTS_RUNTIME_PRIVILEGES)) {
    if (p.select) rows.push(`${role}|${table}||SELECT`);
    if (p.insert) rows.push(`${role}|${table}||INSERT`);
    for (const column of p.update) rows.push(`${role}|${table}|${column}|UPDATE`);
  }
  return rows.sort();
}

/** Pure SQL for the runtime role (no REVOKE; the caller owns any reset). Needs an applied 036. */
export function personalShiftsRuntimeGrantSql(role, schema = 'public') {
  const target = identifier(role),
    namespace = identifier(schema);
  return Object.entries(PERSONAL_SHIFTS_RUNTIME_PRIVILEGES)
    .map(([table, p]) => {
      const name = `${namespace}.${identifier(table)}`;
      const list = [
        ...(p.select ? ['SELECT'] : []),
        ...(p.insert ? ['INSERT'] : []),
        ...(p.update.length ? [`UPDATE(${p.update.map(identifier).join(', ')})`] : []),
      ];
      return `GRANT ${list.join(', ')} ON ${name} TO ${target};`;
    })
    .join('\n');
}
