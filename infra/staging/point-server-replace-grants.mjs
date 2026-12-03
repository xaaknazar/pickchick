/**
 * Cloud schema089 («Заменить сервер точки», owner 03.12.2026): rights of the shared API role, with
 * BACKOFFICE_ENABLED and BACKOFFICE_POINT_INSTALL_ENABLED on.
 *
 * - retire_point_server(uuid,uuid,uuid,uuid,text): EXECUTE. The function belongs to the database
 *   owner (SECURITY DEFINER): it revokes the point's edge and the terminals paired with it and
 *   retires its bindings. The API role never gets UPDATE of devices or of the bindings.
 * - point_server_retirements: SELECT (a repeated request answers the same result).
 * - pos_order_sync_bindings: SELECT(retired_at), next to SELECT(branch_id,device_id) of
 *   point-install-grants.mjs, so the install sees a retired register stream as retired.
 *   fulfillment_transport_bindings is readable as a whole through backoffice-grants.mjs.
 *
 * The SQL is a reset of only these rights (revoke, then grant the enabled set); with a flag off it
 * only revokes; on a database without 089 it is a no-op (to_regclass guard).
 */
export const MIGRATION = '089_cloud_point_server_replace.sql';
export const RETIRE_FUNCTION = 'retire_point_server(uuid,uuid,uuid,uuid,text)';
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/**
 * Exact rights on what 089 adds, as `object|column|privilege` (column empty for a whole-object
 * right). SELECT(retired_at) of pos_order_sync_bindings is not in this list: the POS receiver
 * profile (pos-sync-grants.mjs) may read the whole table anyway, so it is checked as «readable»
 * with the profile on, and its revoke with the profile off is only a cleanup.
 */
export function pointServerReplacePrivileges(input) {
  if (!input || typeof input.backoffice !== 'boolean' || typeof input.install !== 'boolean')
    throw new Error('Invalid point server replace grants');
  if (!input.backoffice || !input.install) return Object.freeze([]);
  return Object.freeze([`${RETIRE_FUNCTION}||EXECUTE`, 'point_server_retirements||SELECT'].sort());
}

/** Reset SQL for `role` (module comment). */
export function pointServerReplaceGrants(role, input, schema = 'public') {
  if (!NAME.test(role ?? '') || !NAME.test(schema))
    throw new Error('Invalid point server replace grants');
  const enabled = pointServerReplacePrivileges(input).length > 0;
  const r = `"${role}"`,
    t = (name) => `"${schema}"."${name}"`,
    f = `"${schema}".retire_point_server(uuid,uuid,uuid,uuid,text)`;
  const grant = enabled
    ? `GRANT EXECUTE ON FUNCTION ${f} TO ${r}; ` +
      `GRANT SELECT ON ${t('point_server_retirements')} TO ${r}; ` +
      `GRANT SELECT(retired_at) ON ${t('pos_order_sync_bindings')} TO ${r};`
    : '';
  return (
    `DO $point_server$ BEGIN IF to_regclass('${schema}.point_server_retirements') IS NOT NULL THEN ` +
    `REVOKE ALL ON FUNCTION ${f} FROM ${r}; ` +
    `REVOKE ALL ON ${t('point_server_retirements')} FROM ${r}; ` +
    `REVOKE SELECT(retired_at) ON ${t('pos_order_sync_bindings')} FROM ${r}; ` +
    grant +
    ` END IF; END $point_server$;`
  );
}

/** CLI: node infra/staging/point-server-replace-grants.mjs <role> <true|false> prints the SQL. */
if (import.meta.url === `file://${process.argv[1]}`) {
  const [role, flag] = process.argv.slice(2);
  if (!['true', 'false'].includes(flag ?? '')) throw new Error('Usage: <role> <true|false>');
  process.stdout.write(
    pointServerReplaceGrants(role, { backoffice: true, install: flag === 'true' }) + '\n',
  );
}
