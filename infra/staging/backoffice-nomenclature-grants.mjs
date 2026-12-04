/**
 * Cloud schema084 («Номенклатура и техкарты», owner 30.11/01.12.2026;
 * docs/operations/backoffice-nomenclature.md): rights of the shared API role on the 084
 * relations. The back office reads them (GET .../ops/nomenclature, roles with finance.read
 * while BACKOFFICE_CALCULATOR_ENABLED is on); the iiko import writes them as the owner
 * (nomenclature-owner.mjs), never through the API role.
 *
 * `write` (owner 02.12.2026: the back office is the master of the nomenclature) adds what the
 * editor of packages/backoffice-core/src/nomenclature-edit.ts needs: INSERT and UPDATE of the
 * items, INSERT, UPDATE and DELETE of the card versions, INSERT and DELETE of their lines. The
 * groups, reference lists, cost prices and the import journal stay read only.
 *
 * «Единое меню» (owner 02.12.2026, cloud 086, menu-dishes.ts): bo_menu_dish_links rides the same
 * switch, SELECT with `on`, also INSERT, UPDATE and DELETE with `write` (the links of the menu to
 * the dishes are edited by the same role as the nomenclature).
 *
 * «Склад как в iiko» (owner 03.12.2026, cloud 090, store-documents.ts) rides the same switch too:
 * SELECT of the stores, documents, lines and numbers with `on`; with `write` INSERT and UPDATE of
 * the documents and the numbers, INSERT and DELETE of the lines (a saved document replaces its
 * lines). The stores are written by the owner tool only (store-documents-owner.mjs `stores`).
 *
 * «Склады списания по типам мест приготовления» (owner 04.12.2026, cloud 091, store-place-rules.ts):
 * bo_store_place_rules, SELECT with `on` (the nightly documents route by it), also INSERT, UPDATE
 * and DELETE with `write` (the manager's command store_place_rules_save).
 *
 * The SQL is a reset of the 084, 086, 090 and 091 relations only (revoke all, then the rights when
 * enabled); a relation that is not installed is skipped (to_regclass guards).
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
  // cloud 086
  'bo_menu_dish_links',
  // cloud 090
  'bo_stores',
  'bo_store_documents',
  'bo_store_document_lines',
  'bo_store_document_numbers',
  // cloud 091
  'bo_store_place_rules',
]);
/** The write rights of `write` (084: NOMENCLATURE_WRITE_PRIVILEGES of the core; 086: menu-dishes.ts). */
export const BACKOFFICE_NOMENCLATURE_WRITE = Object.freeze({
  bo_nomenclature_items: Object.freeze(['INSERT', 'UPDATE']),
  bo_assembly_charts: Object.freeze(['INSERT', 'UPDATE', 'DELETE']),
  bo_assembly_chart_lines: Object.freeze(['INSERT', 'DELETE']),
  bo_menu_dish_links: Object.freeze(['INSERT', 'UPDATE', 'DELETE']),
  bo_store_documents: Object.freeze(['INSERT', 'UPDATE']),
  bo_store_document_lines: Object.freeze(['INSERT', 'DELETE']),
  bo_store_document_numbers: Object.freeze(['INSERT', 'UPDATE']),
  bo_store_place_rules: Object.freeze(['INSERT', 'UPDATE', 'DELETE']),
});
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** Exact rights of the API role on the 084 relations. */
export function backofficeNomenclaturePrivileges(input) {
  if (
    !input ||
    typeof input.enabled !== 'boolean' ||
    !['undefined', 'boolean'].includes(typeof input.write) ||
    (input.write === true && !input.enabled)
  )
    throw new Error('Invalid backoffice nomenclature grants');
  if (!input.enabled) return Object.freeze({});
  const write = input.write === true ? BACKOFFICE_NOMENCLATURE_WRITE : {};
  return Object.freeze(
    Object.fromEntries(
      BACKOFFICE_NOMENCLATURE_RELATIONS.map((name) => [name, ['SELECT', ...(write[name] ?? [])]]),
    ),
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
