/**
 * Edge schema035 (staff roster, «Сотрудники и ПИН из кабинета», docs/operations/backoffice-staff.md
 * «Срез 1»): the exact privileges of the 035 objects for the two roles that touch them.
 *
 * - Menu-sync worker (pickchick_menu_sync, menu-sync-worker-grants.mjs staffRoster): EXECUTE on
 *   the owner-rights function staff_roster_apply(jsonb,text,text), which alone writes accounts,
 *   sessions, PIN verifiers, the snapshot, the active version and the receipt; SELECT on the active
 *   version (pull report) and the receipts, UPDATE(reported_at) of a receipt once the cloud has it.
 *   It still never reads staff, sessions or credentials.
 * - Edge HTTP runtime (staff-facing): SELECT on staff_roster_pin_keys, the cloud PIN lookup key,
 *   so PIN login looks a PIN up under the local and the cloud key. It never writes a roster table
 *   and never runs the function. Without the grant PIN login uses the local key only.
 * Nothing else reaches the 035 relations; PUBLIC holds no EXECUTE on the function (035 revokes it).
 */
export const STAFF_ROSTER_MIGRATION = '035_edge_staff_roster.sql';
export const STAFF_ROSTER_APPLY_FUNCTION = 'staff_roster_apply(jsonb,text,text)';

/** Tables the edge runtime reads (SELECT on the whole table). */
export const STAFF_ROSTER_RUNTIME_READ = Object.freeze(['staff_roster_pin_keys']);

/** Menu-sync worker table privileges, in the shape of MENU_SYNC_PRIVILEGES. */
export const STAFF_ROSTER_WORKER_PRIVILEGES = Object.freeze({
  staff_roster_active: { select: true, insert: false, update: [] },
  staff_roster_receipts: { select: true, insert: false, update: ['reported_at'] },
});

function identifier(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value))
    throw new Error('Invalid staff roster grant identifier');
  return '"' + value + '"';
}

/** Additive SELECT grant of the runtime read table (an applied schema035 is required). */
export function staffRosterRuntimeGrantSql(role, schema = 'public') {
  const namespace = identifier(schema);
  return `GRANT SELECT ON ${STAFF_ROSTER_RUNTIME_READ.map((t) => `${namespace}.${identifier(t)}`).join(', ')} TO ${identifier(role)};`;
}

/** EXECUTE of the apply function for the menu-sync worker role (an applied schema035). */
export function staffRosterExecuteGrantSql(role, schema = 'public') {
  return `GRANT EXECUTE ON FUNCTION ${identifier(schema)}.${STAFF_ROSTER_APPLY_FUNCTION} TO ${identifier(role)};`;
}
