/**
 * Cloud schema084 («Номенклатура и техкарты», owner 30.11/01.12.2026;
 * docs/operations/backoffice-nomenclature.md): rights of the shared API role on the 084
 * relations. The back office only reads them (GET .../ops/nomenclature, roles with finance.read
 * while BACKOFFICE_CALCULATOR_ENABLED is on); the iiko import writes them as the owner
 * (nomenclature-owner.mjs), never through the API role.
 *
 * The SQL is a reset of the 084 relations only (revoke all, then SELECT when enabled); on a
 * database without 084 it is a no-op (to_regclass guards).
 */
export const MIGRATION = '084_cloud_backoffice_nomenclature.sql';
export const BACKOFFICE_NOMENCLATURE_RELATIONS = Object.freeze([
  'bo_nomenclature_refs',
  'bo_nomenclature_groups',
  'bo_nomenclature_items',
  'bo_assembly_charts',
  'bo_assembly_chart_lines',
  'bo_nomenclature_cost_prices',
  'bo_nomenclature_imports',
]);
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** Exact rights of the API role on the 084 relations. */
export function backofficeNomenclaturePrivileges(input) {
  if (!input || typeof input.enabled !== 'boolean')
    throw new Error('Invalid backoffice nomenclature grants');
  if (!input.enabled) return Object.freeze({});
  return Object.freeze(
    Object.fromEntries(BACKOFFICE_NOMENCLATURE_RELATIONS.map((name) => [name, ['SELECT']])),
  );
}

/** Reset SQL for `role` on the 084 relations (module comment). */
export function backofficeNomenclatureGrants(role, input, schema = 'public') {
  if (!NAME.test(role ?? '') || !NAME.test(schema))
    throw new Error('Invalid backoffice nomenclature grants');
  const privileges = backofficeNomenclaturePrivileges(input);
  const relation = (name) => `"${schema}"."${name}"`;
  const reset = BACKOFFICE_NOMENCLATURE_RELATIONS.map(
    (name) =>
      `IF to_regclass('${schema}.${name}') IS NOT NULL THEN ` +
      `REVOKE ALL ON ${relation(name)} FROM "${role}";` +
      (privileges[name]
        ? `GRANT ${privileges[name].join(', ')} ON ${relation(name)} TO "${role}";`
        : '') +
      ' END IF;',
  ).join(' ');
  return `DO $bo_nomenclature$ BEGIN ${reset} END $bo_nomenclature$;`;
}
