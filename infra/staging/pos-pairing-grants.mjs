/**
 * Cloud schema085 («Добавить кассу», owner 02.12.2026): rights of the shared API role on the one
 * relation 085 adds. The device mailbox (POST internal/v1/edge/devices/exchange) records what each
 * point server advertises; issuing a desk code reads it. Both run under the device-access ACL
 * (device-registry-grants.mjs), so this follows the same switch: nothing when it is off.
 *
 * The SQL is a reset of the 085 relation only (revoke all, then the exact rights when enabled); on
 * a database without 085 it is a no-op (to_regclass guard). Never grants DELETE: an edge's row is
 * rewritten, not removed.
 */
export const MIGRATION = '085_cloud_pos_pairing.sql';
export const POS_PAIRING_RELATION = 'device_access_edge_capabilities';
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** Exact privileges as `relation|column|privilege` (column empty for a table-wide right). */
export function posPairingPrivileges(enabled) {
  if (typeof enabled !== 'boolean') throw new Error('Invalid POS pairing grants');
  if (!enabled) return Object.freeze([]);
  return Object.freeze(
    [
      `${POS_PAIRING_RELATION}||SELECT`,
      `${POS_PAIRING_RELATION}||INSERT`,
      `${POS_PAIRING_RELATION}|capabilities|UPDATE`,
      `${POS_PAIRING_RELATION}|changed_at|UPDATE`,
    ].sort(),
  );
}

/** Reset SQL for `role` on the 085 relation (module comment). */
export function posPairingGrants(role, enabled, schema = 'public') {
  if (!NAME.test(role ?? '') || !NAME.test(schema) || typeof enabled !== 'boolean')
    throw new Error('Invalid POS pairing grants');
  const relation = `"${schema}"."${POS_PAIRING_RELATION}"`;
  const grant = enabled
    ? `GRANT SELECT, INSERT ON ${relation} TO "${role}";` +
      `GRANT UPDATE(capabilities, changed_at) ON ${relation} TO "${role}";`
    : '';
  return (
    `DO $pos_pairing$ BEGIN IF to_regclass('${schema}.${POS_PAIRING_RELATION}') IS NOT NULL THEN ` +
    `REVOKE ALL ON ${relation} FROM "${role}";${grant} END IF; END $pos_pairing$;`
  );
}
