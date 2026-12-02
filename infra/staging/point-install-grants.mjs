/**
 * Cloud schema087 («Установить кассу», owner 02.12.2026): rights of the shared API role for the
 * point install codes, with BACKOFFICE_ENABLED and BACKOFFICE_POINT_INSTALL_ENABLED on.
 *
 * - point_install_codes: SELECT, INSERT, UPDATE of the four claim columns (its trigger allows one
 *   claim of an open code and nothing else).
 * - point_install_failures: SELECT, INSERT (wrong codes, for the guessing limit).
 * - devices: INSERT of the columns of a new edge device (never UPDATE of status or a branch).
 * - device_credentials: INSERT of a new credential (never UPDATE of a token).
 * - device_audit: INSERT (actor 'point_install' only for this API, by the table check).
 * - fulfillment_transport_bindings: INSERT of a new binding (its trigger keeps it immutable).
 * - pos_order_sync_bindings: SELECT(branch_id,device_id) and INSERT of a new binding (its
 *   trigger keeps it immutable); the POS receiver rights of pos-sync-grants.mjs stay as they are.
 *
 * With BACKOFFICE_DEVICE_ACCESS_ENABLED the claim also issues the «Касса 1» desk code through
 * issueInstallDesk (device-registry.ts): those rights come from device-registry-grants.mjs and
 * pos-pairing-grants.mjs, not from here.
 *
 * SELECT on devices, device_credentials and device_audit and the back-office scope tables stay
 * with their existing profiles. The SQL is a reset of only the rights listed above (revoke, then
 * grant the enabled set); with a flag off it only revokes; on a database without 087 it is a
 * no-op. Column rights on devices and device_credentials are separate from the table-level
 * INSERT of device-registry-grants.mjs, but a table-level REVOKE removes them too: run this script
 * again after device-registry-grants.mjs, fulfillment-transport-grants.mjs, pos-sync-grants.mjs
 * and after any script that revokes ALL on those tables.
 */
export const MIGRATION = '087_cloud_point_install.sql';
const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const DEVICE_COLUMNS = 'id,branch_id,organization_id,kind,name,status';
const CREDENTIAL_COLUMNS = 'device_id,token_hash,expires_at';
const BINDING_COLUMNS = 'organization_id,branch_id,device_id,producer_id';
const POS_COLUMNS = 'branch_id,organization_id,device_id,producer_id';
const CLAIM_COLUMNS = 'claimed_at,edge_device_id,computer_name,tunnel_public_key';

/** Exact rights for the module comment; empty when either flag is off. */
export function pointInstallPrivileges(input) {
  if (!input || typeof input.backoffice !== 'boolean' || typeof input.install !== 'boolean')
    throw new Error('Invalid point install grants');
  if (!input.backoffice || !input.install) return Object.freeze({});
  return Object.freeze({
    point_install_codes: ['SELECT', 'INSERT', `UPDATE(${CLAIM_COLUMNS})`],
    point_install_failures: ['SELECT', 'INSERT'],
    devices: [`INSERT(${DEVICE_COLUMNS})`],
    device_credentials: [`INSERT(${CREDENTIAL_COLUMNS})`],
    device_audit: ['INSERT'],
    fulfillment_transport_bindings: [`INSERT(${BINDING_COLUMNS})`],
    pos_order_sync_bindings: ['SELECT(branch_id,device_id)', `INSERT(${POS_COLUMNS})`],
  });
}

/** Reset SQL for `role` (module comment). */
export function pointInstallGrants(role, input, schema = 'public') {
  if (!NAME.test(role ?? '') || !NAME.test(schema)) throw new Error('Invalid point install grants');
  const privileges = pointInstallPrivileges(input);
  const r = `"${role}"`,
    t = (name) => `"${schema}"."${name}"`;
  const grant = Object.entries(privileges)
    .map(([name, list]) => `GRANT ${list.join(', ')} ON ${t(name)} TO ${r};`)
    .join(' ');
  return (
    `DO $point_install$ BEGIN IF to_regclass('${schema}.point_install_codes') IS NOT NULL THEN ` +
    `REVOKE ALL ON ${t('point_install_codes')}, ${t('point_install_failures')} FROM ${r}; ` +
    `REVOKE INSERT(${DEVICE_COLUMNS}) ON ${t('devices')} FROM ${r}; ` +
    `REVOKE INSERT(${CREDENTIAL_COLUMNS}) ON ${t('device_credentials')} FROM ${r}; ` +
    `REVOKE INSERT ON ${t('device_audit')} FROM ${r}; ` +
    `REVOKE INSERT(${BINDING_COLUMNS}) ON ${t('fulfillment_transport_bindings')} FROM ${r}; ` +
    `REVOKE SELECT(branch_id,device_id), INSERT(${POS_COLUMNS}) ON ${t('pos_order_sync_bindings')} FROM ${r}; ` +
    grant +
    ` END IF; END $point_install$;`
  );
}

/** CLI: node infra/staging/point-install-grants.mjs <role> <true|false> prints the SQL. */
if (import.meta.url === `file://${process.argv[1]}`) {
  const [role, flag] = process.argv.slice(2);
  if (!['true', 'false'].includes(flag ?? '')) throw new Error('Usage: <role> <true|false>');
  process.stdout.write(
    pointInstallGrants(role, { backoffice: true, install: flag === 'true' }) + '\n',
  );
}
