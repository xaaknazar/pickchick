/**
 * Cloud schema088 («Код из 4 цифр», owner 03.12.2026): rights of the shared API role on the two
 * 088 tables. They serve «Добавить кассу» (device access, 085) and «Установить кассу» (087), so
 * the rights are on when the back office is on with either of them.
 *
 * - pairing_short_codes: SELECT, INSERT, UPDATE(used_at, secret) (its trigger allows only marking
 *   a code used and wiping its long code).
 * - pairing_short_code_failures: SELECT, INSERT (wrong tries, for the shared guessing limit).
 *
 * Never DELETE. The SQL is a reset of only these two tables (revoke all, then the enabled set);
 * on a database without 088 it is a no-op (to_regclass guard).
 */
export const MIGRATION = '088_cloud_pairing_short_codes.sql';
export const SHORT_CODE_TABLES = Object.freeze([
  'pairing_short_codes',
  'pairing_short_code_failures',
]);
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** Exact rights as `table|column|privilege` (column empty for a table-wide right). */
export function pairingShortCodePrivileges(input) {
  if (
    !input ||
    typeof input.backoffice !== 'boolean' ||
    typeof input.deviceAccess !== 'boolean' ||
    typeof input.install !== 'boolean'
  )
    throw new Error('Invalid pairing short code grants');
  if (!input.backoffice || !(input.deviceAccess || input.install)) return Object.freeze([]);
  return Object.freeze(
    [
      'pairing_short_codes||SELECT',
      'pairing_short_codes||INSERT',
      'pairing_short_codes|used_at|UPDATE',
      'pairing_short_codes|secret|UPDATE',
      'pairing_short_code_failures||SELECT',
      'pairing_short_code_failures||INSERT',
    ].sort(),
  );
}

/** Reset SQL for `role` (module comment). */
export function pairingShortCodeGrants(role, input, schema = 'public') {
  if (!NAME.test(role ?? '') || !NAME.test(schema))
    throw new Error('Invalid pairing short code grants');
  const enabled = pairingShortCodePrivileges(input).length > 0;
  const r = `"${role}"`,
    t = (name) => `"${schema}"."${name}"`;
  const grant = enabled
    ? `GRANT SELECT, INSERT ON ${t('pairing_short_codes')}, ${t('pairing_short_code_failures')} TO ${r}; ` +
      `GRANT UPDATE(used_at, secret) ON ${t('pairing_short_codes')} TO ${r};`
    : '';
  return (
    `DO $short_codes$ BEGIN IF to_regclass('${schema}.pairing_short_codes') IS NOT NULL THEN ` +
    `REVOKE ALL ON ${t('pairing_short_codes')}, ${t('pairing_short_code_failures')} FROM ${r}; ` +
    grant +
    ` END IF; END $short_codes$;`
  );
}

/** CLI: node infra/staging/pairing-short-code-grants.mjs <role> <true|false> prints the SQL. */
if (import.meta.url === `file://${process.argv[1]}`) {
  const [role, flag] = process.argv.slice(2);
  if (!['true', 'false'].includes(flag ?? '')) throw new Error('Usage: <role> <true|false>');
  process.stdout.write(
    pairingShortCodeGrants(role, {
      backoffice: true,
      deviceAccess: flag === 'true',
      install: false,
    }) + '\n',
  );
}
