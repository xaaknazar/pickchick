import { transaction } from '@pickchick/database';
import { displayNumberGrant } from './fulfillment-worker-grants.mjs';
import { MIGRATION as POS_SALES_MIGRATION, posSalesRuntimeGrants } from './pos-sales-grants.mjs';
import { MIGRATION as KDS_MIGRATION, kdsRuntimeGrantSql } from './kds-grants.mjs';
import { MIGRATION as KASPI_POS_MIGRATION, kaspiPosRuntimeGrantSql } from './kaspi-pos-grants.mjs';
import {
  REGISTER_SETTINGS_MIGRATION,
  registerSettingsRuntimeGrantSql,
} from './register-settings-grants.mjs';
import {
  CASH_SHIFT_WITHDRAWAL_MIGRATION,
  cashShiftWithdrawalRuntimeGrantSql,
} from './cash-shift-withdrawal-grants.mjs';
import { STAFF_ROSTER_MIGRATION, staffRosterRuntimeGrantSql } from './staff-roster-grants.mjs';
import {
  PERSONAL_SHIFTS_MIGRATION,
  personalShiftsRuntimeGrantSql,
} from './personal-shifts-grants.mjs';

const posRead = [
  'schema_migrations',
  'branch_config',
  'menu_snapshots',
  'active_menu',
  'local_staff',
  'local_terminals',
  'staff_sessions',
  'local_stops',
  'checkout_quotes',
  'local_orders',
  'local_command_results',
  'local_order_streams',
  'local_cash_shifts',
  'local_cash_movements',
  'local_staff_passwords',
  'local_staff_pins',
  'local_pin_lookup_keys',
  'local_staff_login_limits',
];
const kitchenRead = [
  'fulfillment_config',
  'fulfillment_stations',
  'fulfillment_station_grants',
  'fulfillment_routing',
  'fulfillment_reservations',
  'fulfillment_tasks',
  'fulfillment_inbox',
  'fulfillment_commands',
  'fulfillment_outbox',
];

function identifier(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value))
    throw new Error('Invalid edge grant identifier');
  return '"' + value + '"';
}

/**
 * Command line of scripts/edge-runtime-grants.mjs: `<role> [--fulfillment] [--cloud-link]`.
 * Each option at most once, in any order; anything else is refused. --cloud-link is recognised
 * only to be refused with a pointer to infra/windows/cloud-link-grant.mjs (issue #278): the grants
 * are a reset, and on a live cashier that would drop rights granted by other tools.
 */
export function runtimeGrantCliOptions(args) {
  const [role, ...flags] = args;
  const known = ['--fulfillment', '--cloud-link'];
  if (
    typeof role !== 'string' ||
    !role ||
    role.startsWith('--') ||
    flags.some((flag) => !known.includes(flag)) ||
    new Set(flags).size !== flags.length
  )
    throw new Error('Usage: edge-runtime-grants.mjs <role> [--fulfillment] [--cloud-link]');
  // The cloud-link column grant on a live cashier is additive only (issue #278).
  if (flags.includes('--cloud-link'))
    throw new Error(
      '--cloud-link is refused: use infra/windows/cloud-link-grant.mjs inspect|apply|revoke',
    );
  return {
    role,
    options: {
      fulfillment: flags.includes('--fulfillment'),
      cloudLink: flags.includes('--cloud-link'),
    },
  };
}

/** Pure SQL: caller must explicitly opt into applied schema016 with cashierReports,
 * applied schema018 with menuMedia, applied schema019 with remoteStops and applied schema023
 * with restoreFence. cloudLink (default off) lets the POS show the internet state: two columns
 * of the transport heartbeat, nothing about pending commands or leases. */
export function edgeRuntimeGrantSql(
  role,
  {
    schema = 'public',
    fulfillment = false,
    cashierReports = false,
    remoteStops = false,
    menuMedia = false,
    restoreFence = false,
    cloudLink = false,
  } = {},
) {
  const target = identifier(role),
    namespace = identifier(schema);
  if (
    typeof fulfillment !== 'boolean' ||
    typeof cashierReports !== 'boolean' ||
    typeof remoteStops !== 'boolean' ||
    typeof menuMedia !== 'boolean' ||
    typeof restoreFence !== 'boolean' ||
    typeof cloudLink !== 'boolean'
  )
    throw new Error('Invalid runtime grant flag');
  const tables = (names) => names.map((name) => `${namespace}.${identifier(name)}`).join(', ');
  const grant = (privilege, names) => `GRANT ${privilege} ON ${tables(names)} TO ${target};`;
  return [
    `GRANT USAGE ON SCHEMA ${namespace} TO ${target};`,
    grant('SELECT', posRead),
    grant('UPDATE(access_expires_at)', ['local_staff']),
    grant('UPDATE(revoked)', ['staff_sessions']),
    grant('UPDATE(failed_attempts, locked_until)', ['local_staff_passwords', 'local_staff_pins']),
    grant('INSERT', ['staff_sessions', 'local_staff_login_limits']),
    grant('UPDATE(window_started_at, attempts)', ['local_staff_login_limits']),
    grant('UPDATE(lock_anchor)', ['local_staff', 'local_terminals', 'staff_sessions']),
    grant('UPDATE(ordering_enabled, ordering_version)', ['branch_config']),
    // GET edge/v1/cloud-link: last answered cloud pull, for the POS internet line.
    ...(cloudLink
      ? [grant('SELECT(branch_id, last_success_at)', ['fulfillment_transport_state'])]
      : []),
    // GET edge/v1/media serves photos the menu-sync worker cached; read-only for the runtime.
    ...(menuMedia ? [grant('SELECT', ['menu_media'])] : []),
    // The edge service fences a restored database at start (owner-rights function, schema023).
    ...(restoreFence
      ? [`GRANT EXECUTE ON FUNCTION ${namespace}.edge_restore_fence(boolean) TO ${target};`]
      : []),
    ...(cashierReports
      ? [
          grant('INSERT', ['cashier_report_outbox']),
          grant('USAGE', ['cashier_report_outbox_sequence_seq']).replace(' ON ', ' ON SEQUENCE '),
        ]
      : []),
    grant('INSERT', [
      'checkout_quotes',
      'local_orders',
      'local_command_results',
      'local_order_streams',
      'outbox_events',
      'local_audit',
      'local_cash_shifts',
      'local_cash_movements',
    ]),
    grant('UPDATE(state, version, cancellation_reason)', ['local_orders']),
    grant(
      'UPDATE(state, version, closed_at, closed_by_staff_id, counted_cash_minor, discrepancy_minor, closing_reason, closed_report)',
      ['local_cash_shifts'],
    ),
    grant('UPDATE(last_sequence)', ['local_order_streams']),
    grant('INSERT', ['local_stops']),
    grant(
      'UPDATE(stopped, version, reason, expires_at, expires_shift_id, updated_at, updated_by)',
      ['local_stops'],
    ),
    // The edge service applies back-office stop commands; the worker only fills the inbox.
    ...(remoteStops
      ? [
          grant('UPDATE(source)', ['local_stops']),
          grant('SELECT', ['remote_stop_commands']),
          grant('UPDATE(state, result_version, applied_at)', ['remote_stop_commands']),
          grant('INSERT', ['local_stop_events']),
        ]
      : []),
    ...(fulfillment
      ? [
          grant('SELECT', kitchenRead),
          grant('UPDATE(lock_anchor)', [
            'fulfillment_config',
            'fulfillment_stations',
            'fulfillment_station_grants',
          ]),
          grant('UPDATE(state, version, updated_at)', ['fulfillment_tasks']),
          grant('UPDATE(state, version, updated_at, cancellation_reason, inventory_disposition)', [
            'fulfillment_reservations',
          ]),
          grant('INSERT', [
            'fulfillment_commands',
            'fulfillment_outbox',
            'fulfillment_reservations',
            'fulfillment_tasks',
          ]),
          `GRANT USAGE ON SEQUENCE ${namespace}.fulfillment_display_sequence TO ${target};`,
          `GRANT USAGE ON SEQUENCE ${namespace}.fulfillment_outbox_sequence_seq TO ${target};`,
          displayNumberGrant(namespace, target),
        ]
      : []),
  ].join('\n');
}

/** Apply to a pre-created, dedicated, unprivileged runtime role in one transaction. Before 020
 * this is a reset (historical installers rely on it). From schema020 on it only grants a role
 * that holds nothing in the schema yet and refuses a live role before the first REVOKE. */
export async function applyEdgeRuntimeGrants(pool, role, options = {}) {
  const schema = options.schema ?? 'public';
  const target = identifier(role),
    namespace = identifier(schema);
  return transaction(pool, async (client) => {
    const roleResult = await client.query(
      `SELECT oid,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls
       FROM pg_roles WHERE rolname=$1`,
      [role],
    );
    const actual = roleResult.rows[0];
    if (!actual || Object.entries(actual).some(([key, value]) => key !== 'oid' && value))
      throw new Error('Unprivileged runtime role required');
    const unsafe = await client.query(
      `SELECT 1 WHERE EXISTS(SELECT 1 FROM pg_auth_members WHERE member=$1)
       OR EXISTS(SELECT 1 FROM pg_shdepend
         WHERE refclassid='pg_authid'::regclass AND refobjid=$1 AND deptype='o')`,
      [actual.oid],
    );
    if (unsafe.rowCount) throw new Error('Runtime role may not own objects or inherit roles');
    const ledger = await client.query(
      `SELECT 1 FROM ${namespace}.schema_migrations WHERE scope='edge' AND version='012_edge_pos_unpaid_fulfillment.sql'`,
    );
    if (ledger.rowCount !== 1) throw new Error('Edge migration 012 required');
    const otherScope = await client.query(
      `SELECT 1 FROM ${namespace}.schema_migrations WHERE scope<>'edge' LIMIT 1`,
    );
    if (otherScope.rowCount) throw new Error('Edge-only schema required');
    const reports = await client.query(
      `SELECT EXISTS(SELECT 1 FROM ${namespace}.schema_migrations WHERE scope='edge' AND version='016_edge_cashier_reports.sql') AS applied,
       to_regclass($1) IS NOT NULL AS outbox, to_regclass($2) IS NOT NULL AS sequence`,
      [`${namespace}.cashier_report_outbox`, `${namespace}.cashier_report_outbox_sequence_seq`],
    );
    const capability = reports.rows[0];
    if (capability.applied !== capability.outbox || capability.applied !== capability.sequence)
      throw new Error('Cashier report migration objects differ');
    if (options.cashierReports !== undefined && options.cashierReports !== capability.applied)
      throw new Error('Cashier report grant flag differs from applied schema');
    const stops = (
      await client.query(
        `SELECT EXISTS(SELECT 1 FROM ${namespace}.schema_migrations WHERE scope='edge' AND version='019_edge_remote_stops.sql') AS applied,
       to_regclass($1) IS NOT NULL AS inbox, to_regclass($2) IS NOT NULL AS events`,
        [`${namespace}.remote_stop_commands`, `${namespace}.local_stop_events`],
      )
    ).rows[0];
    if (stops.applied !== stops.inbox || stops.applied !== stops.events)
      throw new Error('Remote stop migration objects differ');
    if (options.remoteStops !== undefined && options.remoteStops !== stops.applied)
      throw new Error('Remote stop grant flag differs from applied schema');
    const media = (
      await client.query(
        `SELECT EXISTS(SELECT 1 FROM ${namespace}.schema_migrations WHERE scope='edge' AND version='018_edge_menu_publication.sql') AS applied,
       to_regclass($1) IS NOT NULL AS cache`,
        [`${namespace}.menu_media`],
      )
    ).rows[0];
    if (media.applied !== media.cache) throw new Error('Menu publication migration objects differ');
    if (options.menuMedia !== undefined && options.menuMedia !== media.applied)
      throw new Error('Menu media grant flag differs from applied schema');
    // Schema020+ is a live cashier: terminal access/presence, restore fence and kitchen review
    // rights come from other guarded tools, and the reset below would silently drop them.
    // Decide from the database before the first REVOKE: only a role that holds nothing in this
    // schema yet (first install, isolated test schema) may be granted here. No override flag.
    const live = await client.query(
      `SELECT 1 FROM ${namespace}.schema_migrations WHERE scope='edge' AND version='020_terminal_access.sql'`,
    );
    if (live.rowCount) {
      const held = await client.query(
        `SELECT 1 FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) p
         WHERE n.nspname=$1 AND p.grantee=$2
         UNION ALL
         SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
         CROSS JOIN LATERAL aclexplode(c.relacl) p WHERE n.nspname=$1 AND p.grantee=$2
         UNION ALL
         SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
         JOIN pg_namespace n ON n.oid=c.relnamespace
         CROSS JOIN LATERAL aclexplode(a.attacl) p WHERE n.nspname=$1 AND p.grantee=$2
         UNION ALL
         SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
         CROSS JOIN LATERAL aclexplode(f.proacl) p WHERE n.nspname=$1 AND p.grantee=$2
         LIMIT 1`,
        [schema, actual.oid],
      );
      if (held.rowCount)
        throw new Error(
          'Live runtime role on schema020+: reset refused; use infra/windows/cloud-link-grant.mjs or another additive tool',
        );
    }
    const fence = (
      await client.query(
        `SELECT EXISTS(SELECT 1 FROM ${namespace}.schema_migrations WHERE scope='edge' AND version='023_edge_restore_fence.sql') AS applied,
       to_regprocedure($1) IS NOT NULL AS function`,
        [`${namespace}.edge_restore_fence(boolean)`],
      )
    ).rows[0];
    if (fence.applied !== fence.function) throw new Error('Restore fence migration objects differ');
    if (options.restoreFence !== undefined && options.restoreFence !== fence.applied)
      throw new Error('Restore fence grant flag differs from applied schema');
    if (fence.function)
      await client.query(
        `REVOKE EXECUTE ON FUNCTION ${namespace}.edge_restore_fence(boolean) FROM ${target}`,
      );
    const sql = edgeRuntimeGrantSql(role, {
      ...options,
      cashierReports: capability.applied,
      remoteStops: stops.applied,
      menuMedia: media.applied,
      restoreFence: fence.applied,
    });

    // PUBLIC grants cannot be removed from just this role and would defeat the
    // allowlist below. The installer must use a dedicated private database.
    const publicAccess = await client.query(
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       CROSS JOIN LATERAL aclexplode(c.relacl) p
       WHERE n.nspname=$1 AND p.grantee=0
       UNION ALL
       SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       JOIN pg_attribute a ON a.attrelid=c.oid
       CROSS JOIN LATERAL aclexplode(a.attacl) p
       WHERE n.nspname=$1 AND p.grantee=0 LIMIT 1`,
      [schema],
    );
    if (publicAccess.rowCount)
      throw new Error('Remove public relation privileges before runtime grants');
    // Reapply is a reset, including prior explicit column grants. REVOKE ALL ON
    // TABLE alone does not revoke column privileges. Never touch another schema.
    const relations = await client.query(
      `SELECT c.relname,c.relkind,array_agg(a.attname::text ORDER BY a.attnum) FILTER(WHERE a.attnum>0 AND NOT a.attisdropped) AS columns
       FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       LEFT JOIN pg_attribute a ON a.attrelid=c.oid
       WHERE n.nspname=$1 AND c.relkind IN ('r','p','S','v','m','f') GROUP BY c.oid`,
      [schema],
    );
    for (const relation of relations.rows) {
      const name = `${namespace}.${identifier(relation.relname)}`;
      if (relation.relkind === 'S') {
        await client.query(`REVOKE ALL ON SEQUENCE ${name} FROM ${target}`);
      } else {
        await client.query(`REVOKE ALL ON TABLE ${name} FROM ${target}`);
        if (relation.columns?.length) {
          const columns = relation.columns.map(identifier).join(',');
          await client.query(
            `REVOKE SELECT(${columns}),INSERT(${columns}),UPDATE(${columns}),REFERENCES(${columns}) ON ${name} FROM ${target}`,
          );
        }
      }
    }
    await client.query(`REVOKE ALL ON SCHEMA ${namespace} FROM ${target}`);
    await client.query(sql);
    const review = (
      await client.query(
        `SELECT EXISTS(SELECT 1 FROM ${namespace}.schema_migrations WHERE scope='edge' AND version='025_edge_kitchen_restore_review.sql') AS applied,
       to_regclass($1) IS NOT NULL AS reviews,to_regclass($2) IS NOT NULL AS decisions`,
        [`${namespace}.fulfillment_restore_reviews`, `${namespace}.fulfillment_restore_decisions`],
      )
    ).rows[0];
    if (review.applied !== review.reviews || review.applied !== review.decisions)
      throw new Error('Restore review migration objects differ');
    if (review.applied && options.fulfillment)
      await client.query(`GRANT SELECT ON ${namespace}.fulfillment_restore_reviews,${namespace}.fulfillment_restore_decisions TO ${target};
        GRANT INSERT ON ${namespace}.fulfillment_restore_decisions TO ${target};`);
    // Edge schema026 (cutover 19.11, CR pos-1 section 1): the paid POS sale objects. The reset
    // above revoked them, so a reinstall keeps exactly the reviewed 026 runtime privileges
    // (infra/windows/pos-sales-grants.mjs). Before 026 nothing is granted.
    const sales = (
      await client.query(
        `SELECT EXISTS(SELECT 1 FROM ${namespace}.schema_migrations WHERE scope='edge' AND version=$1) AS applied,
       to_regclass($2) IS NOT NULL AS sales`,
        [POS_SALES_MIGRATION, `${namespace}.pos_sales`],
      )
    ).rows[0];
    if (sales.applied !== sales.sales) throw new Error('POS sales migration objects differ');
    if (sales.applied) await client.query(posSalesRuntimeGrants(role, schema));
    // Edge schema027 (cutover 19.11, CR kds-1 section 3): the KDS switch, layouts and courier
    // journals are kitchen privileges, so only with fulfillment (infra/windows/kds-grants.mjs).
    const kds = (
      await client.query(
        `SELECT EXISTS(SELECT 1 FROM ${namespace}.schema_migrations WHERE scope='edge' AND version=$1) AS applied,
       to_regclass($2) IS NOT NULL AS settings`,
        [KDS_MIGRATION, `${namespace}.kds_settings`],
      )
    ).rows[0];
    if (kds.applied !== kds.settings) throw new Error('KDS migration objects differ');
    if (kds.applied && options.fulfillment) await client.query(kdsRuntimeGrantSql(role, schema));
    // Edge schema029 (ADR-0017): the Kaspi Smart POS link and attempts of the cash desks
    // (infra/windows/kaspi-pos-grants.mjs). Before 029 nothing is granted.
    const kaspi = (
      await client.query(
        `SELECT EXISTS(SELECT 1 FROM ${namespace}.schema_migrations WHERE scope='edge' AND version=$1) AS applied,
       to_regclass($2) IS NOT NULL AS attempts`,
        [KASPI_POS_MIGRATION, `${namespace}.kaspi_pos_attempts`],
      )
    ).rows[0];
    if (kaspi.applied !== kaspi.attempts) throw new Error('Kaspi POS migration objects differ');
    if (kaspi.applied) await client.query(kaspiPosRuntimeGrantSql(role, schema));
    // Edge schema031 (register settings): read-only for the runtime (register-settings-grants.mjs).
    const settings = (
      await client.query(
        `SELECT EXISTS(SELECT 1 FROM ${namespace}.schema_migrations WHERE scope='edge' AND version=$1) AS applied,
       to_regclass($2) IS NOT NULL AS active`,
        [REGISTER_SETTINGS_MIGRATION, `${namespace}.register_settings_active`],
      )
    ).rows[0];
    if (settings.applied !== settings.active)
      throw new Error('Register settings migration objects differ');
    if (settings.applied) await client.query(registerSettingsRuntimeGrantSql(role, schema));
    // Edge schema033 («Итоговое изъятие»): UPDATE of the one new column the runtime sets at closing
    // (cash-shift-withdrawal-grants.mjs). Before 033 nothing is granted.
    const withdrawal = (
      await client.query(
        `SELECT EXISTS(SELECT 1 FROM ${namespace}.schema_migrations WHERE scope='edge' AND version=$1) AS applied,
       EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass($2) AND attname='final_withdrawal_minor'
         AND NOT attisdropped) AS column`,
        [CASH_SHIFT_WITHDRAWAL_MIGRATION, `${namespace}.local_cash_shifts`],
      )
    ).rows[0];
    if (withdrawal.applied !== withdrawal.column)
      throw new Error('Cash shift withdrawal migration objects differ');
    if (withdrawal.applied) await client.query(cashShiftWithdrawalRuntimeGrantSql(role, schema));
    // Edge schema035 (staff roster): SELECT of the cloud PIN lookup key for PIN login
    // (staff-roster-grants.mjs). Before 035 nothing is granted.
    const roster = (
      await client.query(
        `SELECT EXISTS(SELECT 1 FROM ${namespace}.schema_migrations WHERE scope='edge' AND version=$1) AS applied,
       to_regclass($2) IS NOT NULL AS keys`,
        [STAFF_ROSTER_MIGRATION, `${namespace}.staff_roster_pin_keys`],
      )
    ).rows[0];
    if (roster.applied !== roster.keys) throw new Error('Staff roster migration objects differ');
    if (roster.applied) await client.query(staffRosterRuntimeGrantSql(role, schema));
    // Edge schema036 («Явки с кассы»): personal shifts and attendance marks of the cash desk
    // (personal-shifts-grants.mjs). Before 036 nothing is granted.
    const attendance = (
      await client.query(
        `SELECT EXISTS(SELECT 1 FROM ${namespace}.schema_migrations WHERE scope='edge' AND version=$1) AS applied,
       to_regclass($2) IS NOT NULL AS shifts`,
        [PERSONAL_SHIFTS_MIGRATION, `${namespace}.local_personal_shifts`],
      )
    ).rows[0];
    if (attendance.applied !== attendance.shifts)
      throw new Error('Personal shifts migration objects differ');
    if (attendance.applied) await client.query(personalShiftsRuntimeGrantSql(role, schema));

    const create = await client.query("SELECT has_schema_privilege($1,$2,'CREATE') AS permitted", [
      role,
      schema,
    ]);
    if (create.rows[0].permitted)
      throw new Error('Public schema CREATE must be removed before runtime grants');
    return {
      role,
      schema,
      fulfillment: options.fulfillment ?? false,
      cloudLink: options.cloudLink ?? false,
    };
  });
}
