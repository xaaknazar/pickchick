/**
 * Edge schema031 (register settings, «Справочники кассы», docs/operations/backoffice-register-settings.md):
 * the exact privileges of the 031 objects for the two roles that touch them.
 *
 * - Edge HTTP runtime (staff-facing): reads the applied version for GET pos/config, the void and
 *   refund reason gate and the cash in/out types. It never writes a version, a receipt, a payment
 *   method or its audit row. Without the grant the runtime answers register_settings null and
 *   keeps the six built-in reasons (packages/menu-sync readRuntimeRegisterSettings).
 * - Menu-sync worker (pickchick_menu_sync, menu-sync-worker-grants.mjs registerSettings): applies
 *   versions; it also switches the schema026 payment methods with their operator audit rows, the
 *   only writer of those settings besides scripts/pos-sales-setup.mjs (owner).
 * local_cash_movements.type_code needs nothing new: the runtime already holds table INSERT/SELECT.
 */
export const REGISTER_SETTINGS_MIGRATION = '031_edge_register_settings.sql';

/** Tables the edge runtime reads (SELECT on the whole table). */
export const REGISTER_SETTINGS_RUNTIME_READ = Object.freeze([
  'register_settings_active',
  'register_settings_snapshots',
]);

/** Menu-sync worker privileges, in the shape of MENU_SYNC_PRIVILEGES. */
export const REGISTER_SETTINGS_WORKER_PRIVILEGES = Object.freeze({
  register_settings_snapshots: { select: true, insert: true, update: [] },
  // INSERT ... ON CONFLICT DO UPDATE SET settings_id, version, activated_at (trigger: only newer).
  register_settings_active: {
    select: true,
    insert: true,
    update: ['settings_id', 'version', 'activated_at'],
  },
  register_settings_receipts: { select: true, insert: true, update: ['reported_at'] },
  // FOR UPDATE and UPDATE SET enabled, fiscal_policy (the 026 guard stamps updated_at itself).
  pos_payment_methods: { select: true, insert: false, update: ['enabled', 'fiscal_policy'] },
  // The audit row first; the 026 guard of pos_payment_methods reads the latest one.
  pos_sales_setting_changes: { select: true, insert: true, update: [] },
});

function identifier(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value))
    throw new Error('Invalid register settings grant identifier');
  return '"' + value + '"';
}

/** Additive SELECT grant of the runtime read tables (an applied schema031 is required). */
export function registerSettingsRuntimeGrantSql(role, schema = 'public') {
  const namespace = identifier(schema);
  return `GRANT SELECT ON ${REGISTER_SETTINGS_RUNTIME_READ.map((t) => `${namespace}.${identifier(t)}`).join(', ')} TO ${identifier(role)};`;
}
