/** Dedicated edge menu-sync worker role (pickchick_menu_sync, edge schema018).
 *
 * The worker applies cloud menu publications (packages/menu-sync edge.ts/worker.ts/media.ts):
 * snapshot, active menu, inbox, cursor, durable ACK outbox, apply result, photo cache and the
 * derived kitchen routing. It never reads staff, orders, stops, cash or credentials.
 * Every UPDATE column below is one that edge.ts or worker.ts actually writes; FOR UPDATE on
 * branch_config/fulfillment_config needs an UPDATE privilege, so the narrowest one is used.
 */
import {
  REGISTER_SETTINGS_MIGRATION,
  REGISTER_SETTINGS_WORKER_PRIVILEGES,
} from './register-settings-grants.mjs';
import {
  STAFF_ROSTER_APPLY_FUNCTION,
  STAFF_ROSTER_MIGRATION,
  STAFF_ROSTER_WORKER_PRIVILEGES,
  staffRosterExecuteGrantSql,
} from './staff-roster-grants.mjs';

export const MENU_SYNC_ROLE = 'pickchick_menu_sync';

/** Expected privileges per table: SELECT/INSERT on the whole table, UPDATE on listed columns. */
export const MENU_SYNC_PRIVILEGES = Object.freeze({
  schema_migrations: { select: true, insert: false, update: [] },
  // Branch lock (SELECT ... FOR UPDATE). The singleton column only accepts true.
  branch_config: { select: true, insert: false, update: ['singleton'] },
  menu_snapshots: { select: true, insert: true, update: [] },
  active_menu: { select: true, insert: true, update: ['release_id'] },
  // INSERT ... ON CONFLICT DO UPDATE SET last_sequence; producer_id is only inserted.
  menu_sync_state: { select: true, insert: true, update: ['last_sequence'] },
  inbox_messages: { select: true, insert: true, update: [] },
  outbox_events: { select: true, insert: true, update: ['attempts', 'acknowledged_at'] },
  menu_media: { select: true, insert: true, update: [] },
  menu_apply_results: { select: true, insert: true, update: [] },
  fulfillment_config: { select: true, insert: false, update: ['active_routing_version'] },
  fulfillment_routing: { select: true, insert: true, update: [] },
  fulfillment_stations: { select: true, insert: false, update: [] },
});

/**
 * Edge schema024 station plans (stage 2, lane cfg), applied by the same worker when
 * EDGE_STATION_PLAN_SYNC_MODE is report/apply (packages/menu-sync station-plan.ts). Opt-in: an
 * edge before schema024 has none of these relations, and the role must not hold them then.
 * The plan reads fulfillment_stations, which MENU_SYNC_PRIVILEGES already allows.
 */
export const STATION_PLAN_SCHEMA = '024_edge_station_plans.sql';
export const STATION_PLAN_PRIVILEGES = Object.freeze({
  station_plan_snapshots: { select: true, insert: true, update: [] },
  // INSERT ... ON CONFLICT DO UPDATE SET plan_id, version, activated_at (trigger: only newer).
  station_plan_active: {
    select: true,
    insert: true,
    update: ['plan_id', 'version', 'activated_at'],
  },
  station_plan_receipts: { select: true, insert: true, update: ['reported_at'] },
});

/**
 * Edge schema031 register settings, applied by the same worker (packages/menu-sync
 * register-settings.ts; register-settings-grants.mjs). Opt-in like the station plans.
 */
export const REGISTER_SETTINGS_SCHEMA = REGISTER_SETTINGS_MIGRATION;
export const REGISTER_SETTINGS_PRIVILEGES = REGISTER_SETTINGS_WORKER_PRIVILEGES;

/**
 * Edge schema035 staff roster, applied by the same worker (packages/menu-sync staff-roster.ts;
 * staff-roster-grants.mjs): two read tables, UPDATE(reported_at) of a receipt and EXECUTE on the
 * owner-rights apply function, the only function this role may run. Opt-in like the others.
 */
export const STAFF_ROSTER_SCHEMA = STAFF_ROSTER_MIGRATION;
export const STAFF_ROSTER_PRIVILEGES = STAFF_ROSTER_WORKER_PRIVILEGES;
export { STAFF_ROSTER_APPLY_FUNCTION };

/**
 * Reviewed table privilege set of the role; with stationPlans after edge schema024, with
 * registerSettings after edge schema031 and with staffRoster after edge schema035.
 */
export function menuSyncPrivileges({
  stationPlans = false,
  registerSettings = false,
  staffRoster = false,
} = {}) {
  if (
    typeof stationPlans !== 'boolean' ||
    typeof registerSettings !== 'boolean' ||
    typeof staffRoster !== 'boolean'
  )
    throw new Error('Invalid menu sync grant option');
  if (!stationPlans && !registerSettings && !staffRoster) return MENU_SYNC_PRIVILEGES;
  return Object.freeze({
    ...MENU_SYNC_PRIVILEGES,
    ...(stationPlans ? STATION_PLAN_PRIVILEGES : {}),
    ...(registerSettings ? REGISTER_SETTINGS_PRIVILEGES : {}),
    ...(staffRoster ? STAFF_ROSTER_PRIVILEGES : {}),
  });
}

function identifier(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value))
    throw new Error('Invalid menu sync grant identifier');
  return '"' + value + '"';
}

/**
 * Pure SQL for an already reset, dedicated role. Requires applied edge schema018, and schema024
 * with `stationPlans`.
 */
export function menuSyncWorkerGrants(
  role = MENU_SYNC_ROLE,
  schema = 'public',
  { stationPlans = false, registerSettings = false, staffRoster = false } = {},
) {
  const target = identifier(role),
    namespace = identifier(schema);
  return [
    `GRANT USAGE ON SCHEMA ${namespace} TO ${target};`,
    ...grantLines(
      menuSyncPrivileges({ stationPlans, registerSettings, staffRoster }),
      target,
      namespace,
    ),
    ...(staffRoster ? [staffRosterExecuteGrantSql(role, schema)] : []),
  ].join('\n');
}

/** Only the schema035 additions (tables and EXECUTE), for the guarded 034 -> 035 upgrade. */
export function staffRosterWorkerGrants(role = MENU_SYNC_ROLE, schema = 'public') {
  return [
    ...grantLines(STAFF_ROSTER_PRIVILEGES, identifier(role), identifier(schema)),
    staffRosterExecuteGrantSql(role, schema),
  ].join('\n');
}

/** Only the schema031 additions, for the guarded 030 -> 031 upgrade of an installed role. */
export function registerSettingsWorkerGrants(role = MENU_SYNC_ROLE, schema = 'public') {
  return grantLines(REGISTER_SETTINGS_PRIVILEGES, identifier(role), identifier(schema)).join('\n');
}

/** Only the schema024 additions, for the guarded 023 -> 024 upgrade of an installed role. */
export function stationPlanWorkerGrants(role = MENU_SYNC_ROLE, schema = 'public') {
  return grantLines(STATION_PLAN_PRIVILEGES, identifier(role), identifier(schema)).join('\n');
}

function grantLines(privilegeMap, target, namespace) {
  const relation = (name) => `${namespace}.${identifier(name)}`;
  const entries = Object.entries(privilegeMap);
  const tables = (predicate) =>
    entries
      .filter(([, privileges]) => predicate(privileges))
      .map(([name]) => relation(name))
      .join(', ');
  return [
    `GRANT SELECT ON ${tables((p) => p.select)} TO ${target};`,
    // The schema035 additions insert nothing themselves (the apply function does).
    ...(entries.some(([, privileges]) => privileges.insert)
      ? [`GRANT INSERT ON ${tables((p) => p.insert)} TO ${target};`]
      : []),
    ...entries
      .filter(([, privileges]) => privileges.update.length)
      .map(
        ([name, privileges]) =>
          `GRANT UPDATE(${privileges.update.map(identifier).join(', ')}) ON ${relation(name)} TO ${target};`,
      ),
  ];
}

/** Removes every table, column, sequence and schema privilege the role holds in this schema. */
export async function revokeMenuSyncPrivileges(client, role = MENU_SYNC_ROLE, schema = 'public') {
  const target = identifier(role),
    namespace = identifier(schema);
  const relations = await client.query(
    `SELECT c.relname,c.relkind,array_agg(a.attname::text ORDER BY a.attnum)
       FILTER(WHERE a.attnum>0 AND NOT a.attisdropped) AS columns
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
     LEFT JOIN pg_attribute a ON a.attrelid=c.oid
     WHERE n.nspname=$1 AND c.relkind IN ('r','p','S','v','m','f') GROUP BY c.oid`,
    [schema],
  );
  for (const row of relations.rows) {
    const name = `${namespace}.${identifier(row.relname)}`;
    if (row.relkind === 'S') {
      await client.query(`REVOKE ALL ON SEQUENCE ${name} FROM ${target}`);
      continue;
    }
    await client.query(`REVOKE ALL ON TABLE ${name} FROM ${target}`);
    // REVOKE ALL ON TABLE does not remove earlier column grants.
    if (row.columns?.length) {
      const columns = row.columns.map(identifier).join(',');
      await client.query(
        `REVOKE SELECT(${columns}),INSERT(${columns}),UPDATE(${columns}),REFERENCES(${columns}) ON ${name} FROM ${target}`,
      );
    }
  }
  // EXECUTE of the schema035 apply function (and any other explicit function grant).
  await client.query(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${namespace} FROM ${target}`);
  await client.query(`REVOKE ALL ON SCHEMA ${namespace} FROM ${target}`);
}

/**
 * Proves the exact privilege set with has_table_privilege/has_column_privilege over every
 * relation and column in the schema: nothing missing, nothing extra, no sequences, no
 * functions beyond PostgreSQL defaults, no CREATE. Throws without naming secrets.
 */
export async function assertMenuSyncPrivileges(
  client,
  role = MENU_SYNC_ROLE,
  schema = 'public',
  // The native foundation revokes PUBLIC CREATE/TEMP on pickchick_edge; shared development
  // databases keep the PostgreSQL defaults, so isolated tests opt out of that one check.
  // stationPlans: the role also holds the schema024 station plan privileges (and nothing else).
  // registerSettings: also the schema031 register settings privileges.
  // staffRoster: also the schema035 staff roster privileges and EXECUTE on its apply function.
  {
    databaseDefaultsRevoked = true,
    stationPlans = false,
    registerSettings = false,
    staffRoster = false,
  } = {},
) {
  identifier(role);
  identifier(schema);
  const privileges = menuSyncPrivileges({ stationPlans, registerSettings, staffRoster });
  const relations = (
    await client.query(
      `SELECT c.oid,c.relname,
        has_table_privilege($1,c.oid,'SELECT') AS sel,
        has_table_privilege($1,c.oid,'INSERT') AS ins,
        has_table_privilege($1,c.oid,'UPDATE') AS upd,
        has_table_privilege($1,c.oid,'DELETE,TRUNCATE,REFERENCES,TRIGGER') AS other
       FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname=$2 AND c.relkind IN ('r','p','v','m','f') ORDER BY c.relname`,
      [role, schema],
    )
  ).rows;
  for (const name of Object.keys(privileges))
    if (!relations.some((relation) => relation.relname === name))
      throw new Error('Menu sync schema018 relation missing');
  for (const relation of relations) {
    const expected = privileges[relation.relname];
    if (
      relation.other ||
      relation.sel !== Boolean(expected?.select) ||
      relation.ins !== Boolean(expected?.insert) ||
      relation.upd
    )
      throw new Error(`Menu sync table privileges differ: ${relation.relname}`);
    const columns = (
      await client.query(
        `SELECT attname,
          has_column_privilege($1,attrelid,attnum,'SELECT') AS sel,
          has_column_privilege($1,attrelid,attnum,'INSERT') AS ins,
          has_column_privilege($1,attrelid,attnum,'UPDATE') AS upd,
          has_column_privilege($1,attrelid,attnum,'REFERENCES') AS ref
         FROM pg_attribute WHERE attrelid=$2 AND attnum>0 AND NOT attisdropped`,
        [role, relation.oid],
      )
    ).rows;
    for (const column of columns)
      if (
        column.ref ||
        column.sel !== Boolean(expected?.select) ||
        column.ins !== Boolean(expected?.insert) ||
        column.upd !== Boolean(expected?.update.includes(column.attname))
      )
        throw new Error(`Menu sync column privileges differ: ${relation.relname}`);
  }
  const extra = (
    await client.query(
      `SELECT
        has_schema_privilege($1,$2,'CREATE') AS schema_create,
        NOT has_schema_privilege($1,$2,'USAGE') AS schema_usage_missing,
        ($3 AND has_database_privilege($1,current_database(),'CREATE,TEMP')) AS database_write,
        EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname=$2 AND CASE WHEN c.relkind='S'
            THEN has_sequence_privilege($1,c.oid,'USAGE,SELECT,UPDATE') ELSE false END) AS sequences,
        EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname=$1 AND (r.rolsuper OR r.rolcreatedb
          OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls OR r.rolinherit)) AS attributes,
        EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member OR r.oid=m.roleid
          WHERE r.rolname=$1) AS membership`,
      [role, schema, databaseDefaultsRevoked === true],
    )
  ).rows[0];
  if (Object.values(extra).some(Boolean)) throw new Error('Menu sync role exceeds reviewed rights');
  // The staff roster apply function (schema035): EXECUTE exactly with staffRoster (035 revokes
  // PUBLIC, so only an explicit grant reaches it).
  const apply = (
    await client.query(
      `SELECT COALESCE(has_function_privilege($1,to_regprocedure($2),'EXECUTE'),false) AS execute,
        to_regprocedure($2) IS NOT NULL AS present`,
      [role, `${identifier(schema)}.${STAFF_ROSTER_APPLY_FUNCTION}`],
    )
  ).rows[0];
  if ((staffRoster && !apply.present) || apply.execute !== staffRoster)
    throw new Error('Menu sync staff roster function rights differ');
  return { role, schema, tables: Object.keys(privileges).length, verified: true };
}
