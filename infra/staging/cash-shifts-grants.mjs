/**
 * Cloud 095 («Кассовые смены и их приём», owner 04.12.2026; docs/operations/
 * backoffice-cash-shifts.md): rights of the shared API role on the 095 relation, set by
 * `cash-shifts-owner.mjs grants on|write|off`.
 *
 * - off: no access. The cash shift list (GET .../ops/cash-shifts) still answers from the cloud 073
 *   and 033 projections with coverage.acceptances=false and no shift accepted; cash_shift_accept
 *   answers NOT_READY.
 * - on: SELECT: the list shows the acceptances (who, when, comment); accepting is still NOT_READY.
 * - write: SELECT and INSERT: the manager's (or the shift manager's) command cash_shift_accept.
 *   Acceptances are never updatable or deletable (immutable trigger as well).
 *
 * The SQL is a reset of the 095 relation only (revoke all, then the rights); a relation that is
 * not installed is skipped (to_regclass guard). The Z reports (073) the acceptances point at keep
 * their own grants.
 */
export const CASH_SHIFTS_RELATIONS = Object.freeze(['bo_cash_shift_acceptances']);
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** Exact rights of the API role on the 095 relation: {relation: [rights]}. */
export function cashShiftsPrivileges(input) {
  if (
    !input ||
    typeof input.enabled !== 'boolean' ||
    !['undefined', 'boolean'].includes(typeof input.write) ||
    (input.write === true && !input.enabled)
  )
    throw new Error('Invalid cash shifts grants');
  if (!input.enabled) return Object.freeze({});
  return Object.freeze(
    Object.fromEntries(
      CASH_SHIFTS_RELATIONS.map((name) => [
        name,
        Object.freeze(input.write === true ? ['SELECT', 'INSERT'] : ['SELECT']),
      ]),
    ),
  );
}

/** Reset SQL for `role` on the 095 relation (module comment). */
export function cashShiftsGrants(role, input, schema = 'public') {
  if (!NAME.test(role ?? '') || !NAME.test(schema)) throw new Error('Invalid cash shifts grants');
  const privileges = cashShiftsPrivileges(input);
  const relation = (name) => `"${schema}"."${name}"`;
  const reset = CASH_SHIFTS_RELATIONS.map(
    (name) =>
      `IF to_regclass('${schema}.${name}') IS NOT NULL THEN ` +
      `REVOKE ALL ON ${relation(name)} FROM "${role}";` +
      (privileges[name]
        ? `GRANT ${privileges[name].join(', ')} ON ${relation(name)} TO "${role}";`
        : '') +
      ' END IF;',
  ).join(' ');
  return `DO $bo_cash_shifts$ BEGIN ${reset} END $bo_cash_shifts$;`;
}
