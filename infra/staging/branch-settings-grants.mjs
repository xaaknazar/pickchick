/**
 * Cloud 102 («Настройки точки», «Администрирование» slice 3, owner 05.12.2026;
 * docs/operations/backoffice-admin.md «Срез 3»): rights of the shared API role on the 102 ledger
 * of the point settings, set by `branch-settings-owner.mjs deploy-102` (on) and
 * `branch-settings-owner.mjs grants on|off`.
 *
 * - on: SELECT and INSERT on bo_branch_settings: the owner saves a new version (command
 *   branch_settings_save) and the cabinet and the reports read the newest one. Never UPDATE or
 *   DELETE (the 102 trigger refuses both as well).
 * - off: none; the cabinet then has no «Настройки точки», the reports cut the day at Almaty
 *   midnight as before and a register settings version carries no receipt block (schema 3).
 *
 * The schema 4 versions of bo_register_settings need nothing new (the 092 rights of
 * register-settings-grants.mjs cover them). Nothing else changes here.
 */
export const BRANCH_SETTINGS_RELATIONS = Object.freeze(['bo_branch_settings']);
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** Reset SQL for `role` on the 102 ledger (module comment); skipped before 102. */
export function branchSettingsGrants(role, enabled, schema = 'public') {
  if (!NAME.test(role ?? '') || !NAME.test(schema) || typeof enabled !== 'boolean')
    throw new Error('Invalid branch settings grants');
  const body = BRANCH_SETTINGS_RELATIONS.map(
    (name) =>
      `IF to_regclass('${schema}.${name}') IS NOT NULL THEN ` +
      `REVOKE ALL ON "${schema}"."${name}" FROM "${role}";` +
      (enabled ? `GRANT SELECT, INSERT ON "${schema}"."${name}" TO "${role}";` : '') +
      ' END IF;',
  ).join(' ');
  return `DO $branch_settings$ BEGIN ${body} END $branch_settings$;`;
}
