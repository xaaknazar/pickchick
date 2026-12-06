import { Admission } from './admission.js';
import { createPool } from '@pickchick/database';
import type { DatabasePool } from '@pickchick/database';
import type { OnApplicationShutdown } from '@nestjs/common';
import { createClient } from 'redis';
import type { Readiness } from '@pickchick/contracts';
import type { ServiceConfig } from './config.js';

export const RESOURCE = Symbol('PICKCHICK_RESOURCES');

/** Cloud-only monitoring snapshot of edge device credential expiry (no ids or hashes). */
export interface EdgeIdentityExpirySnapshot {
  activeDevices: number;
  minSecondsRemaining: number | null;
  observedAt: number;
}
const EDGE_IDENTITY_REFRESH_MS = 60_000;

export class Resources implements OnApplicationShutdown {
  readonly pool: DatabasePool;
  readonly admission: Admission;
  private readinessPending: Promise<Readiness> | undefined;
  /** Refreshed by readiness probes at most once a minute; /health/metrics never queries. */
  edgeIdentityExpiry: EdgeIdentityExpirySnapshot | undefined;
  private edgeIdentityCheckedAt = 0;

  constructor(readonly config: ServiceConfig) {
    this.pool = createPool(config.databaseUrl, config.databasePoolMax);
    this.admission = new Admission({
      limit: config.httpMaxInFlight,
      longPollLimit: config.httpMaxLongPoll,
      longPollPerClient: config.httpMaxLongPollPerIp,
      edgeLimit: config.httpMaxEdgeInFlight,
      overflowDelayMs: config.httpLongPollOverflowDelayMs,
      // Opt-in; without explicit proxy hops every client shares the gateway address.
      perClient:
        config.httpLongPollPerIpEnabled === true && (config.trustedProxyIps?.length ?? 0) > 0,
    });
  }

  readiness(): Promise<Readiness> {
    // Concurrent probes share one bounded check. Do not cache a previously
    // healthy result across probes: dependency failures must remain observable.
    if (!this.readinessPending) {
      this.readinessPending = this.checkReadiness().finally(() => {
        this.readinessPending = undefined;
      });
    }
    return this.readinessPending;
  }

  private async checkReadiness(): Promise<Readiness> {
    let database: 'up' | 'down' = 'down';
    let schema: 'up' | 'down' = 'down';
    try {
      await this.pool.query('SELECT 1');
      database = 'up';
      const scope = this.config.service === 'api' ? 'cloud' : 'edge';
      const version =
        scope === 'cloud' ? '003_cloud_menu_sync.sql' : '012_edge_pos_unpaid_fulfillment.sql';
      const result = await this.pool.query(
        'SELECT 1 FROM schema_migrations WHERE scope = $1 AND version = $2',
        [scope, version],
      );
      if (result.rowCount === 1) {
        // Also verify the serving tables and branch binding, not only SELECT 1.
        if (scope === 'cloud') {
          await this.pool.query('SELECT branch_id FROM branch_menu_activations LIMIT 1');
          // Every edge request authenticates against the rotation overlap columns (cloud066).
          await this.pool.query(
            'SELECT previous_token_hash, previous_expires_at FROM device_credentials LIMIT 0',
          );
          if (this.config.edgeIdentityRotationEnabled) {
            const rotation = await this.pool.query(
              "SELECT 1 FROM schema_migrations WHERE scope='cloud' AND version='066_cloud_edge_identity_rotation.sql'",
            );
            if (rotation.rowCount !== 1)
              throw new Error('Edge identity rotation schema unavailable');
            const grant = await this.pool.query(
              `SELECT has_column_privilege('device_credentials','token_hash','UPDATE')
                AND has_column_privilege('device_credentials','previous_token_hash','UPDATE')
                AND has_table_privilege('device_identity_rotations','INSERT')
                AND has_column_privilege('device_identity_rotations','confirmed_at','UPDATE') AS ok`,
            );
            if (!grant.rows[0]?.ok) throw new Error('Edge identity rotation grant unavailable');
          }
          await this.refreshEdgeIdentityExpiry();
          // Published catalog remains readable when its editor is disabled.
          const catalogVersion = await this.pool.query(
            'SELECT 1 FROM schema_migrations WHERE scope=$1 AND version=$2',
            ['cloud', '009_cloud_catalog_admin.sql'],
          );
          if (catalogVersion.rowCount !== 1) throw new Error('Catalog schema is unavailable');
          for (const table of ['catalog_publications', 'catalog_branch_heads'])
            await this.pool.query(`SELECT 1 FROM ${table} LIMIT 0`);
          if (this.config.catalogAdminEnabled)
            for (const table of [
              'catalog_managers',
              'catalog_manager_branches',
              'catalog_draft_versions',
              'catalog_audit',
              'catalog_command_receipts',
              'catalog_manager_audit',
            ])
              await this.pool.query(`SELECT 1 FROM ${table} LIMIT 0`);
          if (this.config.catalogAdminEnabled) {
            for (const table of ['catalog_managers', 'catalog_manager_branches'])
              await this.pool.query(`SELECT lock_anchor FROM ${table} LIMIT 0`);
          }
          if (this.config.workforceEnabled) {
            const ledger = await this.pool.query(
              "SELECT 1 FROM schema_migrations WHERE scope='cloud' AND version='052_cloud_workforce.sql'",
            );
            if (ledger.rowCount !== 1) throw new Error('Workforce schema unavailable');
            for (const table of [
              'bo_workforce_records',
              'bo_workforce_events',
              'bo_workforce_periods',
              'bo_workforce_commands',
            ])
              await this.pool.query(`SELECT 1 FROM ${table} LIMIT 0`);
          }
          if (this.config.backofficeEnabled) {
            const kitchen = await this.pool.query(
              "SELECT 1 FROM schema_migrations WHERE scope='cloud' AND version='018_pos_kitchen_sync.sql'",
            );
            if (kitchen.rowCount !== 1)
              throw new Error('POS kitchen observation schema unavailable');
            for (const table of ['pos_kitchen_sync_inbox', 'pos_kitchen_sync_projection'])
              await this.pool.query(`SELECT 1 FROM ${table} LIMIT 0`);
            const version = await this.pool.query(
              "SELECT 1 FROM schema_migrations WHERE version='017_cloud_backoffice.sql' AND scope='cloud'",
            );
            if (version.rowCount !== 1) throw new Error('Backoffice schema unavailable');
            for (const table of [
              'bo_records',
              'bo_audit',
              'bo_commands',
              'bo_stock_balances',
              'bo_stock_documents',
              'bo_stock_movements',
              'bo_publications',
              'bo_delivery_outbox',
              'bo_access_grants',
              'bo_order_recipes',
              'pos_order_sync_projection',
              'commerce_captures',
              'commerce_refund_effects',
              'cloud_fulfillment_projection',
            ])
              await this.pool.query(`SELECT 1 FROM ${table} LIMIT 0`);
            for (const table of [
              'bo_audit',
              'bo_commands',
              'bo_stock_documents',
              'bo_stock_movements',
              'bo_publications',
              'bo_delivery_outbox',
            ]) {
              const grant = await this.pool.query(
                "SELECT has_table_privilege(current_user,$1,'INSERT') ok",
                [table],
              );
              if (!grant.rows[0]?.ok) throw new Error('Backoffice write grant unavailable');
            }
            // Station plan delivery (stage 2): cloud070 and its write grants, only when enabled.
            const stationPlans = process.env['BACKOFFICE_STATION_PLAN_DELIVERY_ENABLED'] ?? 'false';
            if (!['true', 'false'].includes(stationPlans))
              throw new Error('Invalid station plan delivery flag');
            if (stationPlans === 'true') {
              const ledger = await this.pool.query(
                "SELECT 1 FROM schema_migrations WHERE scope='cloud' AND version='070_cloud_station_plans.sql'",
              );
              if (ledger.rowCount !== 1) throw new Error('Station plan schema unavailable');
              const rights = await this.pool.query(
                `SELECT bool_and(has_table_privilege(current_user,t,'SELECT,INSERT')) AND
                  has_column_privilege(current_user,'bo_station_plan_deliveries','deliveries','UPDATE') AND
                  has_column_privilege(current_user,'bo_station_plan_edge_state','active_version','UPDATE') ok
                  FROM unnest(ARRAY['bo_station_plans','bo_station_plan_deliveries','bo_station_plan_receipts','bo_station_plan_edge_state']) t`,
              );
              if (!rights.rows[0]?.ok) throw new Error('Station plan grants unavailable');
            }
            // «Справочники кассы» delivery (cloud092): its schema and write grants when enabled.
            const registerSettings =
              process.env['BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED'] ?? 'false';
            if (!['true', 'false'].includes(registerSettings))
              throw new Error('Invalid register settings delivery flag');
            if (registerSettings === 'true') {
              const ledger = await this.pool.query(
                "SELECT 1 FROM schema_migrations WHERE scope='cloud' AND version='092_cloud_backoffice_register_settings.sql'",
              );
              if (ledger.rowCount !== 1) throw new Error('Register settings schema unavailable');
              const rights = await this.pool.query(
                `SELECT bool_and(has_table_privilege(current_user,t,'SELECT,INSERT')) AND
                  has_column_privilege(current_user,'bo_register_settings_deliveries','deliveries','UPDATE') AND
                  has_column_privilege(current_user,'bo_register_settings_edge_state','active_version','UPDATE') ok
                  FROM unnest(ARRAY['bo_register_settings','bo_register_settings_deliveries','bo_register_settings_receipts','bo_register_settings_edge_state']) t`,
              );
              if (!rights.rows[0]?.ok) throw new Error('Register settings grants unavailable');
            }
            // «Сотрудники и ПИН из кабинета» (cloud097): with the staff positions, its schema and
            // its write grants when enabled.
            const staffRoster = process.env['BACKOFFICE_STAFF_ROSTER_ENABLED'] ?? 'false';
            if (!['true', 'false'].includes(staffRoster))
              throw new Error('Invalid staff roster flag');
            if (staffRoster === 'true') {
              if (this.config.backofficeStaffPositionsEnabled !== true)
                throw new Error(
                  'BACKOFFICE_STAFF_ROSTER_ENABLED requires BACKOFFICE_STAFF_POSITIONS_ENABLED',
                );
              const ledger = await this.pool.query(
                "SELECT 1 FROM schema_migrations WHERE scope='cloud' AND version='097_cloud_pos_staff_roster.sql'",
              );
              if (ledger.rowCount !== 1) throw new Error('Staff roster schema unavailable');
              const rights = await this.pool.query(
                `SELECT bool_and(has_table_privilege(current_user,t,'SELECT,INSERT')) AND
                  has_column_privilege(current_user,'bo_pos_staff_pins','verifier','UPDATE') AND
                  has_column_privilege(current_user,'bo_pos_staff_roster_deliveries','deliveries','UPDATE') AND
                  has_column_privilege(current_user,'bo_pos_staff_roster_edge_state','active_version','UPDATE') ok
                  FROM unnest(ARRAY['bo_pos_staff_pin_keys','bo_pos_staff_pins','bo_pos_staff_rosters','bo_pos_staff_roster_deliveries','bo_pos_staff_roster_receipts','bo_pos_staff_roster_edge_state']) t`,
              );
              if (!rights.rows[0]?.ok) throw new Error('Staff roster grants unavailable');
            }
            // «Администрирование», «Пользователи и роли» (cloud100): its schema, the grants of
            // `admin-users-owner.mjs grants on` and the service key of the cabinet server.
            const users = process.env['BACKOFFICE_USERS_ENABLED'] ?? 'false';
            if (!['true', 'false'].includes(users)) throw new Error('Invalid users flag');
            if (users === 'true') {
              if (!/^[a-f0-9]{64}$/.test(process.env['BACKOFFICE_USERS_SERVICE_KEY'] ?? ''))
                throw new Error('BACKOFFICE_USERS_ENABLED requires BACKOFFICE_USERS_SERVICE_KEY');
              const ledger = await this.pool.query(
                "SELECT 1 FROM schema_migrations WHERE scope='cloud' AND version='100_cloud_backoffice_users.sql'",
              );
              if (ledger.rowCount !== 1) throw new Error('Cabinet users schema unavailable');
              const rights = await this.pool.query(
                `SELECT bool_and(has_table_privilege(current_user,t,'SELECT,INSERT')) AND
                  has_column_privilege(current_user,'bo_cabinet_accounts','state','UPDATE') AND
                  has_column_privilege(current_user,'bo_cabinet_sessions','revoked_at','UPDATE') AND
                  has_column_privilege(current_user,'bo_roles','permissions','UPDATE') AND
                  has_function_privilege(current_user,'bo_cabinet_add_manager(uuid,uuid,text,text)','EXECUTE') AND
                  has_function_privilege(current_user,'bo_cabinet_add_branch(uuid,uuid,uuid)','EXECUTE') AND
                  has_function_privilege(current_user,'bo_cabinet_audit(uuid,uuid,uuid,text,text,uuid,text,text,jsonb)','EXECUTE') ok
                  FROM unnest(ARRAY['bo_roles','bo_user_roles','bo_cabinet_accounts','bo_cabinet_sessions']) t`,
              );
              if (!rights.rows[0]?.ok) throw new Error('Cabinet users grants unavailable');
            }
          }
          if (this.config.testOrderFlowEnabled) {
            for (const migration of [
              '004_cloud_test_order_flow.sql',
              '005_cloud_test_modifier_task_titles.sql',
              '006_cloud_test_permanent_access.sql',
              '019_cloud_unpaid_test_orders.sql',
              '020_cloud_daily_test_numbers.sql',
              '021_cloud_test_service_shifts.sql',
            ]) {
              const testVersion = await this.pool.query(
                'SELECT 1 FROM schema_migrations WHERE scope = $1 AND version = $2',
                ['cloud', migration],
              );
              if (testVersion.rowCount !== 1) throw new Error('TEST order schema is unavailable');
            }
            // Parsing these reads checks the actual serving tables and runtime
            // SELECT grants, without exposing or scanning synthetic order data.
            for (const table of [
              'test_flow_lock',
              'test_actors',
              'test_quotes',
              'test_orders',
              'test_kitchen_tasks',
              'test_order_numbers',
              'test_order_day_counters',
              'test_service_shifts',
              'test_command_results',
              'test_outbox',
            ]) {
              await this.pool.query(`SELECT 1 FROM ${table} LIMIT 0`);
            }
          }
          if (this.config.customerAuthEnabled) {
            for (const migration of [
              '007_cloud_customer_identity.sql',
              '013_cloud_identity_receipt_limits.sql',
              '022_cloud_otp_channels.sql',
              '023_cloud_otp_delivery_consent.sql',
              '024_cloud_customer_pilot_orders.sql',
              '068_cloud_identity_abuse_limits.sql',
            ]) {
              const identityVersion = await this.pool.query(
                'SELECT 1 FROM schema_migrations WHERE scope=$1 AND version=$2',
                ['cloud', migration],
              );
              if (identityVersion.rowCount !== 1)
                throw new Error('Customer identity schema is unavailable');
            }
            for (const table of [
              'identity_customers',
              'identity_sessions',
              'identity_refresh_receipts',
              'identity_otp_request_tombstones',
              'identity_otp_challenges',
              'identity_sms_daily_budget',
              'identity_consents',
              'identity_deletions',
              'identity_customer_test_actors',
              'identity_otp_failures',
            ]) {
              await this.pool.query(`SELECT 1 FROM ${table} LIMIT 0`);
            }
            await this.pool.query(
              'SELECT receipt_failed_attempts, delivery_channel, delivery_provider, delivery_reference, delivery_consent_version, ip_net_hash FROM identity_otp_challenges LIMIT 0',
            );
            await this.pool.query(
              'SELECT new_phone_reservations FROM identity_sms_daily_budget LIMIT 0',
            );
            await this.pool.query('SELECT retired_refresh_hashes FROM identity_sessions LIMIT 0');
          }
          if (this.config.fulfillmentTransportEnabled) {
            for (const version of [
              '014_cloud_fulfillment_transport.sql',
              '015_cloud_unpaid_cancellation.sql',
            ]) {
              const transport = await this.pool.query(
                'SELECT 1 FROM schema_migrations WHERE scope=$1 AND version=$2',
                ['cloud', version],
              );
              if (transport.rowCount !== 1)
                throw new Error('Cloud fulfillment transport schema is unavailable');
            }
            for (const table of [
              'fulfillment_transport_bindings',
              'cloud_fulfillment_inbox',
              'cloud_fulfillment_versions',
              'cloud_fulfillment_projection',
              'cloud_fulfillment_observed_tasks',
              'cloud_fulfillment_task_versions',
              'commerce_cancellation_intents',
              'commerce_cancellation_results',
            ])
              await this.pool.query(`SELECT 1 FROM ${table} LIMIT 0`);
          }
          if (this.config.posOrderSyncEnabled) {
            const kitchen = await this.pool.query(
              "SELECT 1 FROM schema_migrations WHERE scope='cloud' AND version='018_pos_kitchen_sync.sql'",
            );
            if (kitchen.rowCount !== 1)
              throw new Error('POS kitchen observation schema unavailable');
            for (const table of ['pos_kitchen_sync_inbox', 'pos_kitchen_sync_projection'])
              await this.pool.query(`SELECT 1 FROM ${table} LIMIT 0`);
            const pos = await this.pool.query(
              'SELECT 1 FROM schema_migrations WHERE scope=$1 AND version=$2',
              ['cloud', '016_cloud_pos_order_sync.sql'],
            );
            if (pos.rowCount !== 1) throw new Error('POS sync schema unavailable');
            for (const table of [
              'pos_order_sync_bindings',
              'pos_order_sync_inbox',
              'pos_order_sync_projection',
            ])
              await this.pool.query(`SELECT 1 FROM ${table} LIMIT 0`);
          }
          schema = 'up';
        } else {
          const assigned = await this.pool.query('SELECT 1 FROM branch_config WHERE id = $1', [
            this.config.branchId,
          ]);
          await this.pool.query('SELECT branch_id FROM active_menu LIMIT 1');
          // Persisted terminal classification is required even with enrollment disabled:
          // a feature rollback must not convert registered devices into legacy staff terminals.
          if (
            (
              await this.pool.query(
                "SELECT 1 FROM schema_migrations WHERE scope='edge' AND version='020_terminal_access.sql'",
              )
            ).rowCount !== 1
          )
            throw new Error('Local terminal classification schema unavailable');
          await this.pool.query('SELECT device_access_managed FROM local_terminals LIMIT 0');
          const deviceAccess = process.env['EDGE_DEVICE_ACCESS_ENABLED'] ?? 'false';
          if (!['true', 'false'].includes(deviceAccess))
            throw new Error('Invalid terminal access flag');
          if (deviceAccess === 'true') {
            if (!this.config.edgeFulfillmentEnabled)
              throw new Error('Device access requires local fulfillment');
            for (const [table, columns] of [
              ['terminal_access_commands', 'command_id,branch_id,edge_device_id,state'],
              [
                'terminal_access_registry',
                'terminal_id,branch_id,edge_device_id,mode,generation,state,key_hash,code_hash',
              ],
              ['terminal_pair_limits', 'branch_id,attempts,window_started_at'],
              [
                'kitchen_password_reset_commands',
                'command_id,branch_id,edge_device_id,staff_id,code_hash,state,expires_at',
              ],
            ])
              await this.pool.query(`SELECT ${columns} FROM ${table} LIMIT 0`);
            for (const [table, column] of [
              ['local_terminals', 'active'],
              ['terminal_access_commands', 'state'],
              ['terminal_access_registry', 'state'],
              ['terminal_access_registry', 'code_hash'],
              ['terminal_access_registry', 'key_hash'],
              ['terminal_pair_limits', 'attempts'],
              ['terminal_pair_limits', 'window_started_at'],
              ['kitchen_password_reset_commands', 'state'],
              ['local_staff_passwords', 'salt'],
              ['local_staff_passwords', 'verifier'],
              ['local_staff_passwords', 'updated_at'],
            ]) {
              const permission = await this.pool.query(
                "SELECT has_column_privilege(current_user,$1,$2,'UPDATE') AS permitted",
                [table, column],
              );
              if (!permission.rows[0]?.permitted)
                throw new Error('Device access write privilege unavailable');
            }
            if (
              !(
                await this.pool.query(
                  "SELECT has_table_privilege(current_user,'terminal_pair_limits','INSERT') AS permitted",
                )
              ).rows[0]?.permitted
            )
              throw new Error('Device access rate limit privilege unavailable');
          }
          await this.pool.query('SELECT id,cash_shift_id FROM local_orders LIMIT 0');
          await this.pool.query('SELECT id FROM local_cash_shifts LIMIT 0');
          await this.pool.query('SELECT id FROM local_cash_movements LIMIT 0');
          await this.pool.query('SELECT staff_id FROM local_staff_pins LIMIT 0');
          await this.pool.query('SELECT branch_id FROM local_pin_lookup_keys LIMIT 0');
          await this.pool.query(
            'SELECT staff_id,salt,verifier,failed_attempts,locked_until FROM local_staff_passwords LIMIT 0',
          );
          await this.pool.query(
            'SELECT terminal_id,attempts FROM local_staff_login_limits LIMIT 0',
          );
          if (this.config.edgeFulfillmentEnabled) {
            const fulfillment = await this.pool.query(
              'SELECT 1 FROM schema_migrations WHERE scope=$1 AND version=$2',
              ['edge', '005_edge_fulfillment.sql'],
            );
            if (fulfillment.rowCount !== 1)
              throw new Error('Local fulfillment schema is unavailable');
            for (const table of [
              'fulfillment_config',
              'fulfillment_stations',
              'fulfillment_station_grants',
              'fulfillment_routing',
              'fulfillment_reservations',
              'fulfillment_tasks',
              'fulfillment_inbox',
              'fulfillment_commands',
              'fulfillment_outbox',
            ])
              await this.pool.query(`SELECT 1 FROM ${table} LIMIT 0`);
            const binding = await this.pool.query(
              'SELECT 1 FROM fulfillment_config c JOIN fulfillment_routing r ON r.branch_id=c.branch_id AND r.version=c.active_routing_version WHERE c.branch_id=$1 AND c.device_id=$2',
              [this.config.branchId, this.config.edgeDeviceId],
            );
            if (binding.rowCount !== 1) throw new Error('Local fulfillment binding is unavailable');
          }
          if (this.config.fulfillmentTransportEnabled) {
            for (const version of [
              '006_edge_fulfillment_transport.sql',
              '007_edge_release_results.sql',
            ]) {
              const transport = await this.pool.query(
                'SELECT 1 FROM schema_migrations WHERE scope=$1 AND version=$2',
                ['edge', version],
              );
              if (transport.rowCount !== 1)
                throw new Error('Edge fulfillment transport schema is unavailable');
            }
            await this.pool.query('SELECT branch_id FROM fulfillment_release_results LIMIT 0');
            await this.pool.query('SELECT branch_id FROM fulfillment_transport_state LIMIT 0');
            await this.pool.query('SELECT branch_id FROM fulfillment_transport_failures LIMIT 0');
            await this.pool.query(
              'SELECT branch_id FROM fulfillment_transport_reverse_failures LIMIT 0',
            );
          }
          if (this.config.posOrderSyncEnabled) {
            const kitchen = await this.pool.query(
              "SELECT 1 FROM schema_migrations WHERE scope='edge' AND version='013_pos_kitchen_sync.sql'",
            );
            if (kitchen.rowCount !== 1) throw new Error('POS kitchen delivery schema unavailable');
            await this.pool.query('SELECT branch_id FROM pos_kitchen_sync_state LIMIT 0');
            const pos = await this.pool.query(
              'SELECT 1 FROM schema_migrations WHERE scope=$1 AND version=$2',
              ['edge', '008_edge_pos_order_sync.sql'],
            );
            if (pos.rowCount !== 1) throw new Error('POS sync schema unavailable');
            const binding = await this.pool.query(
              'SELECT 1 FROM pos_order_sync_state s JOIN pos_kitchen_sync_state k ON k.branch_id=s.branch_id WHERE s.branch_id=$1 AND s.device_id=$2',
              [this.config.branchId, this.config.edgeDeviceId],
            );
            if (binding.rowCount !== 1) throw new Error('POS sync binding unavailable');
          }
          if (assigned.rowCount === 1) schema = 'up';
        }
      }
    } catch {
      // Dependency details stay in the status enum; driver errors are not public.
    }
    const redis = this.config.redisUrl ? await redisHealth(this.config.redisUrl) : 'not_required';
    const ready = database === 'up' && schema === 'up';
    return {
      service: this.config.service,
      ready,
      degraded: !ready || redis === 'down',
      dependencies: { database, schema, redis },
    };
  }

  /** Monitoring only: a failure here never changes readiness. */
  private async refreshEdgeIdentityExpiry() {
    if (Date.now() - this.edgeIdentityCheckedAt < EDGE_IDENTITY_REFRESH_MS) return;
    this.edgeIdentityCheckedAt = Date.now();
    try {
      const row = (
        await this.pool.query<{ devices: string; min_seconds: number | null }>(
          `SELECT count(*) AS devices,
             min(extract(epoch FROM c.expires_at - clock_timestamp()))::float8 AS min_seconds
           FROM devices d JOIN device_credentials c ON c.device_id = d.id
           WHERE d.kind = 'edge' AND d.status = 'active'`,
        )
      ).rows[0];
      if (row)
        this.edgeIdentityExpiry = {
          activeDevices: Number(row.devices),
          minSecondsRemaining: row.min_seconds === null ? null : Number(row.min_seconds),
          observedAt: Date.now(),
        };
    } catch {
      // Stale snapshot stays visible through its observed age.
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}

async function redisHealth(url: string): Promise<'up' | 'down'> {
  // A bounded probe; a failed Redis connection must not keep the process alive.
  const client = createClient({
    url,
    socket: { connectTimeout: 500, reconnectStrategy: false },
    disableOfflineQueue: true,
  });
  client.on('error', () => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        await client.connect();
        return (await client.ping()) === 'PONG' ? ('up' as const) : ('down' as const);
      })(),
      new Promise<'down'>((resolve) => {
        timer = setTimeout(() => resolve('down'), 750);
      }),
    ]);
  } catch {
    return 'down';
  } finally {
    if (timer) clearTimeout(timer);
    if (client.isOpen) client.destroy();
  }
}
