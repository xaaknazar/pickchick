/**
 * Cloud 097 («Сотрудники и ПИН из кабинета», owner 05.12.2026; docs/operations/
 * backoffice-staff.md): rights of the shared API role on the 097 relations, set by
 * `staff-roster-owner.mjs grants on|write|off`.
 *
 * - off: no access (the cabinet has no staff_roster capability, the edge routes cannot work).
 * - on: SELECT of the six relations: the cabinet reads the roster versions, their delivery state
 *   and which cards have a PIN; a PIN cannot be set (NOT_READY), and a card change that would
 *   change the roster is refused NOT_READY/STAFF_ROSTER_READ_ONLY (the cash desk never keeps an
 *   old roster silently).
 * - write: also INSERT of keys, PINs, versions, deliveries, receipts and edge reports, and UPDATE
 *   of only the PIN columns, the delivery counter/time and the edge report columns (the manager's
 *   commands staff_pin_set and staff_pin_clear, the automatic versions, and the edge pull/receipt
 *   behind BACKOFFICE_STAFF_ROSTER_ENABLED). Keys, versions and receipts are never updatable;
 *   nothing is deletable (immutable and guard triggers as well).
 *
 * The SQL is a reset of the 097 relations only (revoke all, column UPDATE grants included: REVOKE
 * ALL on a table leaves them in place), then the rights; a relation that is not installed is
 * skipped (to_regclass guards).
 */
export const STAFF_ROSTER_RELATIONS = Object.freeze([
  'bo_pos_staff_pin_keys',
  'bo_pos_staff_pins',
  'bo_pos_staff_rosters',
  'bo_pos_staff_roster_deliveries',
  'bo_pos_staff_roster_receipts',
  'bo_pos_staff_roster_edge_state',
]);
/** UPDATE columns of `write` (the rest stays unwritable). */
export const STAFF_ROSTER_UPDATE_COLUMNS = Object.freeze({
  bo_pos_staff_pins: Object.freeze([
    'algorithm',
    'login',
    'salt',
    'verifier',
    'revision',
    'set_at',
    'set_by',
  ]),
  bo_pos_staff_roster_deliveries: Object.freeze(['device_id', 'last_delivered_at', 'deliveries']),
  bo_pos_staff_roster_edge_state: Object.freeze([
    'device_id',
    'active_roster_id',
    'active_version',
    'observed_at',
  ]),
});
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** Exact rights of the API role on the 097 relations: {relation: {table: [...], columns: [...]}}. */
export function staffRosterPrivileges(input) {
  if (
    !input ||
    typeof input.enabled !== 'boolean' ||
    !['undefined', 'boolean'].includes(typeof input.write) ||
    (input.write === true && !input.enabled)
  )
    throw new Error('Invalid staff roster grants');
  if (!input.enabled) return Object.freeze({});
  return Object.freeze(
    Object.fromEntries(
      STAFF_ROSTER_RELATIONS.map((name) => [
        name,
        Object.freeze({
          table: input.write === true ? ['SELECT', 'INSERT'] : ['SELECT'],
          columns: input.write === true ? [...(STAFF_ROSTER_UPDATE_COLUMNS[name] ?? [])] : [],
        }),
      ]),
    ),
  );
}

/** Reset SQL for `role` on the 097 relations (module comment). */
export function staffRosterGrants(role, input, schema = 'public') {
  if (!NAME.test(role ?? '') || !NAME.test(schema)) throw new Error('Invalid staff roster grants');
  const privileges = staffRosterPrivileges(input);
  const relation = (name) => `"${schema}"."${name}"`;
  const reset = STAFF_ROSTER_RELATIONS.map((name) => {
    const columns = STAFF_ROSTER_UPDATE_COLUMNS[name];
    const granted = privileges[name];
    return (
      `IF to_regclass('${schema}.${name}') IS NOT NULL THEN ` +
      `REVOKE ALL ON ${relation(name)} FROM "${role}";` +
      (columns ? `REVOKE UPDATE(${columns.join(',')}) ON ${relation(name)} FROM "${role}";` : '') +
      (granted ? `GRANT ${granted.table.join(', ')} ON ${relation(name)} TO "${role}";` : '') +
      (granted?.columns.length
        ? `GRANT UPDATE(${granted.columns.join(',')}) ON ${relation(name)} TO "${role}";`
        : '') +
      ' END IF;'
    );
  }).join(' ');
  return `DO $bo_staff_roster$ BEGIN ${reset} END $bo_staff_roster$;`;
}
