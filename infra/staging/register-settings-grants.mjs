/**
 * Cloud 092 («Справочники кассы», owner 04.12.2026; docs/operations/backoffice-register-settings.md):
 * rights of the shared API role on the 092 relations, set by
 * `register-settings-owner.mjs grants on|write|off`.
 *
 * - off: no access (the cabinet has no register_settings capability, the edge routes cannot work).
 * - on: SELECT of the four relations: the cabinet reads the versions and their delivery state, the
 *   nightly act of realization reads the applied version (register-settings.ts).
 * - write: also INSERT of versions, deliveries, receipts and edge reports, and UPDATE of only the
 *   delivery counter/time and the edge report columns (the manager's command
 *   register_settings_publish and the edge pull/receipt behind
 *   BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED). Versions and receipts are never updatable or
 *   deletable (immutable triggers as well).
 *
 * «Скидки на кассе» (cloud 094, docs/operations/backoffice-pos-discounts.md): the same switch also
 * sets cloud_pos_sale_discounts (POS_DISCOUNTS_RELATIONS): `on` SELECT (the sales report, the day
 * of the cash desk), `write` also INSERT (the posSales receiver stores the discounts of a sale;
 * without it a sale with discounts waits on the edge, it is not refused). Never updatable or
 * deletable (immutable trigger as well). The 094 columns of bo_discounts and bo_register_settings
 * need nothing new (table rights of 075/092 cover them).
 *
 * The SQL is a reset of the 092 (and 094) relations only (revoke all, column UPDATE grants included: REVOKE
 * ALL on a table leaves them in place), then the rights; a relation that is not installed is
 * skipped (to_regclass guards). cloud_pos_refunds (073, widened by 092) keeps its own helper.
 */
export const REGISTER_SETTINGS_RELATIONS = Object.freeze([
  'bo_register_settings',
  'bo_register_settings_deliveries',
  'bo_register_settings_receipts',
  'bo_register_settings_edge_state',
]);
/** cloud 094 relations of this switch. */
export const POS_DISCOUNTS_RELATIONS = Object.freeze(['cloud_pos_sale_discounts']);
const ALL_RELATIONS = Object.freeze([...REGISTER_SETTINGS_RELATIONS, ...POS_DISCOUNTS_RELATIONS]);
/** UPDATE columns of `write` (the rest stays unwritable). */
export const REGISTER_SETTINGS_UPDATE_COLUMNS = Object.freeze({
  bo_register_settings_deliveries: Object.freeze(['device_id', 'last_delivered_at', 'deliveries']),
  bo_register_settings_edge_state: Object.freeze([
    'device_id',
    'active_settings_id',
    'active_version',
    'observed_at',
  ]),
});
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/**
 * Exact rights of the API role on the 092 and 094 relations:
 * {relation: {table: [...], columns: [...]}}.
 */
export function registerSettingsPrivileges(input) {
  if (
    !input ||
    typeof input.enabled !== 'boolean' ||
    !['undefined', 'boolean'].includes(typeof input.write) ||
    (input.write === true && !input.enabled)
  )
    throw new Error('Invalid register settings grants');
  if (!input.enabled) return Object.freeze({});
  return Object.freeze(
    Object.fromEntries(
      ALL_RELATIONS.map((name) => [
        name,
        Object.freeze({
          table: input.write === true ? ['SELECT', 'INSERT'] : ['SELECT'],
          columns: input.write === true ? [...(REGISTER_SETTINGS_UPDATE_COLUMNS[name] ?? [])] : [],
        }),
      ]),
    ),
  );
}

/**
 * Reset SQL for `role` on the 092 and 094 relations (module comment); `relations` narrows it (the
 * deploy of 094 closes only its own relation and leaves the 092 rights as they are).
 */
export function registerSettingsGrants(role, input, schema = 'public', relations = ALL_RELATIONS) {
  if (!relations.length || relations.some((name) => !ALL_RELATIONS.includes(name)))
    throw new Error('Invalid register settings grants');
  if (!NAME.test(role ?? '') || !NAME.test(schema))
    throw new Error('Invalid register settings grants');
  const privileges = registerSettingsPrivileges(input);
  const relation = (name) => `"${schema}"."${name}"`;
  const reset = relations
    .map((name) => {
      const columns = REGISTER_SETTINGS_UPDATE_COLUMNS[name];
      const granted = privileges[name];
      return (
        `IF to_regclass('${schema}.${name}') IS NOT NULL THEN ` +
        `REVOKE ALL ON ${relation(name)} FROM "${role}";` +
        (columns
          ? `REVOKE UPDATE(${columns.join(',')}) ON ${relation(name)} FROM "${role}";`
          : '') +
        (granted ? `GRANT ${granted.table.join(', ')} ON ${relation(name)} TO "${role}";` : '') +
        (granted?.columns.length
          ? `GRANT UPDATE(${granted.columns.join(',')}) ON ${relation(name)} TO "${role}";`
          : '') +
        ' END IF;'
      );
    })
    .join(' ');
  return `DO $bo_register_settings$ BEGIN ${reset} END $bo_register_settings$;`;
}
