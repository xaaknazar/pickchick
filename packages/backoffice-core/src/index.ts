import { randomUUID } from 'node:crypto';
import { listRestoreReviews, decideRestoreReview } from './restore-review.js';
import { assertDeviceRevocation } from './device-access.js';
import { z } from 'zod';
import { transaction, type DatabasePool, type DatabaseClient } from '@pickchick/database';
import { backofficeUsersEnabled, bearerManager, branchAccess } from '@pickchick/catalog-admin';
import { adminUsersReadable } from './admin-users.js';
import { AUDIT_READ_PERMISSION } from './event-journal.js';
import {
  BRANCH_SETTINGS_PERMISSION,
  BranchSettingsRequest,
  readBranchSettings,
  saveBranchSettings,
  type BranchSettingsRequestInput,
} from './branch-settings.js';
import { branchSettingsReady, branchSettingsWritable } from './branch-settings-store.js';
import { CommerceRepository, CommerceError, digest } from '@pickchick/commerce-core';
import {
  BackofficeError as ErrorCode,
  parse,
  Query,
  Request,
  Schemas,
  Recipe,
  StopRequest,
  type Kind,
  periodWindow,
  stockEffect,
  LEGACY_GAME_TEMPLATES,
} from './model.js';
import {
  catalogStopNames,
  readStopList,
  requestStopInTransaction,
  type BackofficeOptions,
} from './stops.js';
import { createStationPlanInTransaction, readStationPlanStatus } from './station-plans.js';
import {
  can,
  commandPermission,
  permissionsOf,
  requirePermission,
  resolveBackofficeRole,
  roleBase,
  type BackofficeAnyPermission,
  type BackofficeRole,
} from './roles.js';
import { readCosting } from './costing.js';
import { nomenclatureReady, readNomenclature } from './nomenclature.js';
import { isRealizationQuery, readRealization } from './realization.js';
import {
  isStoreQuery,
  readStore,
  storeDocumentCommand,
  storeDocumentsReady,
  storeDocumentsWritable,
} from './store-documents.js';
import { postSalesActs, salesActsBefore, salesActsReady } from './store-sales-acts.js';
import {
  isPlaceRulesQuery,
  placeRulesReady,
  placeRulesWritable,
  readPlaceRules,
  savePlaceRules,
} from './store-place-rules.js';
import {
  REGISTER_SETTINGS_PERMISSION,
  RegisterSettingsRequest,
  isRegisterSettingsQuery,
  publishRegisterSettings,
  publishRegisterSettingsDiscounts,
  readRegisterSettings,
  registerSettingsReady,
  registerSettingsWritable,
  type RegisterSettingsRequestInput,
} from './register-settings.js';
import { almatyDay, nomenclatureCommand, nomenclatureWritable } from './nomenclature-edit.js';
import {
  isMenuQuery,
  menuDishCommand,
  menuDishesReady,
  menuDishesWritable,
  readMenuDishes,
} from './menu-dishes.js';
import { assertStockV2, readStockOps, stockV2Readable, stockV2Writable } from './stock-v2.js';
import { readSalesReport } from './sales-report.js';
import { readKitchenSpeed } from './kitchen-speed.js';
import { p1Capabilities } from './p1-flags.js';
import { p2Capabilities, staffAssignmentAvailable, supplyAvailable } from './p2-flags.js';
import {
  P2Request,
  P2_COMMAND_FLAGS,
  P2_COMMAND_PERMISSIONS,
  STAFF_ASSIGNMENT_PERMISSIONS,
  SUPPLY_PERMISSIONS,
  type P2RequestInput,
} from './p2-commands.js';
import { readStaffAssignments, staffAssignmentCommand } from './staff-assignments.js';
import { readSuppliers, readSupplyRequests, supplyCommand } from './supply.js';
import { importSupplierPrices, readSupplierImports } from './supplier-import.js';
import {
  ingredientP2Keys,
  readStockBalances,
  readStockReorder,
  readStockTurnover,
  stockConsumption,
  withIngredientP2,
} from './stock-reports.js';
import {
  cashierReportsReadable,
  posDayReadable,
  posOrderCard,
  posOrderExtras,
  posStaffNames,
  readPosDay,
} from './pos-day.js';
import {
  CASH_SHIFTS_ACCEPT_PERMISSION,
  CashShiftRequest,
  acceptCashShift,
  cashShiftsWritable,
  readCashShifts,
  type CashShiftRequestInput,
} from './cash-shifts.js';
import {
  IngredientP1,
  STOCK_P1_RECORD_KEYS,
  keepStoredFields,
  stripKeptFields,
  P1_COMMAND_FLAGS,
  P1_COMMAND_PERMISSIONS,
  P1_DOCUMENTS_SQL,
  P1Request,
  markCounted,
  readStockOpsP1,
  reverseStockDocument,
  stockP1Ready,
  type P1RequestInput,
} from './stock-p1.js';
import { RecipeP1 } from './consumption.js';
import {
  STAFF_PIN_COMMANDS,
  STAFF_PIN_PERMISSION,
  StaffPinRequest,
  isStaffRosterStatusQuery,
  readStaffRosterStatus,
  staffPinCommand,
  staffPinDigestInput,
  staffPinVerifier,
  staffRosterReady,
  staffRosterWritable,
  syncStaffRoster,
  type StaffPinRequestInput,
} from './pos-staff-roster.js';
import {
  approveMenuLinks,
  assertManualConsume,
  autoconsumeAvailable,
  consumptionBacklog,
  linkedOutputs,
  readConsumption,
  readMenuLinks,
  readStockSettings,
  retryConsumption,
  saveMenuLink,
  saveStockSettings,
  skipConsumption,
} from './consumption-store.js';
import {
  managerShiftCommand,
  managerShiftsAvailable,
  readManagerShifts,
} from './manager-shifts-store.js';
import {
  EMPLOYEE_P1_KEYS,
  EmployeeP1,
  assertEmployeePositions,
  keepEmployeePositions,
  readStaffPositions,
  readStaffRoster,
  saveStaffPositions,
  stripKeptPositions,
} from './positions.js';
import { discountCommand, discountsAvailable, readDiscounts } from './discounts.js';
import { readOrdersRegistry } from './orders-registry.js';
import { guestView } from './guests.js';
import {
  finishUpload,
  publishedSplash,
  readSplash,
  setSplash,
  splashFile,
  splashInstalled,
  uploadPart,
} from './splash.js';
export * from './model.js';
export * from './stops.js';
export * from './guests.js';
export * from './splash.js';
export * from './station-plans.js';
export * from './roles.js';
export * from './admin-users.js';
export * from './event-journal.js';
export * from './costing.js';
export * from './nomenclature.js';
export * from './menu-dishes.js';
export * from './realization.js';
export * from './store-documents.js';
export * from './store-sales-acts.js';
export * from './store-place-rules.js';
export * from './register-settings.js';
export * from './branch-settings.js';
export * from './branch-settings-store.js';
export * from './stock-v2.js';
export * from './sales-report.js';
export * from './kitchen-speed.js';
export * from './p1-flags.js';
export * from './p2-flags.js';
export * from './p2-commands.js';
export * from './supply.js';
export * from './supplier-import.js';
export * from './stock-reports.js';
export * from './staff-assignments.js';
export * from './pos-day.js';
export * from './cash-shifts.js';
export * from './pos-staff-roster.js';
export * from './edge-staff.js';
export * from './stock-p1.js';
export * from './consumption.js';
export * from './consumption-store.js';
export * from './manager-shifts.js';
export * from './manager-shifts-store.js';
export * from './positions.js';
export * from './discounts.js';
export * from './p1-rollback.js';
export * from './orders-registry.js';
export const BACKOFFICE = Symbol('BACKOFFICE');
/** The old manager journal (bo_records kind shift) in GET branches/:id while the shift runs. */
export const LEGACY_JOURNAL_LIMIT = 200;
type Actor = {
  id: string;
  organization_id: string;
  /** The bo_access_grants role, unchanged in every response (`role`). */
  role: 'manager' | 'analyst';
  /**
   * Cutover CC-5: equal to `role` unless BACKOFFICE_ROLES_ENABLED and a designation apply; a
   * cabinet role of cloud 100 while BACKOFFICE_USERS_ENABLED is on.
   */
  effective: BackofficeRole;
  /** BACKOFFICE_ROLES_ENABLED and cloud074 readable. */
  designations: boolean;
};
type Row = {
  id: string;
  kind: Kind;
  revision: number;
  payload: Record<string, unknown>;
  updated_at: Date;
};
const fail = (code: ConstructorParameters<typeof ErrorCode>[0]): never => {
  throw new ErrorCode(code);
};
/** Explicit trusted grant. A catalog token alone never grants new operational powers. */
export async function grantBackoffice(
  pool: DatabasePool,
  actorId: string,
  branchId: string,
  role: 'manager' | 'analyst',
) {
  parse(z.uuid(), actorId);
  parse(z.uuid(), branchId);
  parse(z.enum(['manager', 'analyst']), role);
  await transaction(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      'bo:grant:' + actorId + ':' + branchId,
    ]);
    const old = (
      await db.query('SELECT role FROM bo_access_grants WHERE actor_id=$1 AND branch_id=$2', [
        actorId,
        branchId,
      ])
    ).rows[0];
    await db.query(
      'INSERT INTO bo_access_grants(actor_id,branch_id,role) VALUES($1,$2,$3) ON CONFLICT(actor_id,branch_id) DO UPDATE SET role=excluded.role',
      [actorId, branchId, role],
    );
    await db.query(
      'INSERT INTO bo_access_audit(id,actor_id,branch_id,previous_role,role) VALUES($1,$2,$3,$4,$5)',
      [randomUUID(), actorId, branchId, old?.role ?? null, role],
    );
  });
}
export class Backoffice {
  constructor(
    private pool: DatabasePool,
    private enabled = false,
    private options: BackofficeOptions = {},
  ) {}
  /**
   * «Администрирование» -> «Настройки точки» (cloud 102, branch-settings.ts): GET .../admin/settings
   * for admin.settings; NOT_READY without 102 or its read right.
   */
  async branchSettings(token: string, branch: string) {
    return transaction(this.pool, async (db) => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await this.scope(db, token, branch, BRANCH_SETTINGS_PERMISSION);
      return readBranchSettings(db, branch, { canEdit: true });
    });
  }
  async restoreReviews(token: string, branch: string, query: unknown = {}) {
    return transaction(this.pool, async (db) => {
      await this.scope(db, token, branch);
      return listRestoreReviews(db, branch, query);
    });
  }
  async reviewRestore(token: string, branch: string, input: unknown) {
    return transaction(this.pool, async (db) => {
      const actor = await this.scope(db, token, branch, 'restore_reviews.write');
      return decideRestoreReview(db, branch, actor.id, input);
    });
  }
  /**
   * Token, branch grant and the permission `need` of the effective role (roles.ts). With
   * BACKOFFICE_ROLES_ENABLED off the effective role is the grant role: reads for both roles and
   * writes for the manager only, with the same errors as before.
   */
  private async scope(
    db: DatabaseClient,
    token: string,
    branch: string,
    need: BackofficeAnyPermission = 'reports.read',
  ): Promise<Actor> {
    if (!this.enabled) fail('SERVICE_UNAVAILABLE');
    parse(z.uuid(), branch);
    if (!/^[a-f0-9]{64}$/.test(token)) fail('UNAUTHORIZED');
    // A cabinet session and a cabinet role (cloud 100) only while BACKOFFICE_USERS_ENABLED is on.
    const person = await bearerManager(db, token);
    if (!person) return fail('UNAUTHORIZED');
    const actor = { id: person.id, organization_id: person.organization_id };
    const grant = await branchAccess(db, actor.id, actor.organization_id, branch);
    if (!grant) return fail('FORBIDDEN');
    const resolved = await resolveBackofficeRole(
      db,
      actor.id,
      branch,
      grant.role,
      this.options.rolesEnabled === true,
      grant.user,
    );
    requirePermission(resolved.role, need, this.options.calculatorEnabled === true);
    return {
      ...actor,
      role: grant.role,
      effective: resolved.role,
      designations: resolved.designations,
    };
  }
  /**
   * Video of the app storefront (splash.ts, owner request 15.11.2026): every role reads, a role
   * with records.write uploads and chooses. The settings table itself is the change log.
   */
  private async splashScope(db: DatabaseClient, token: string, branch: string, write: boolean) {
    if (this.options.appSplashEnabled !== true) fail('NOT_FOUND');
    const actor = await this.scope(db, token, branch, write ? 'records.write' : 'reports.read');
    if (!(await splashInstalled(db))) fail('SERVICE_UNAVAILABLE');
    return actor;
  }
  async splash(token: string, branch: string) {
    return transaction(this.pool, async (db) =>
      readSplash(db, (await this.splashScope(db, token, branch, false)).organization_id),
    );
  }
  async splashPart(
    token: string,
    branch: string,
    uploadId: string,
    part: string,
    query: unknown,
    bytes: unknown,
  ) {
    return transaction(this.pool, async (db) =>
      uploadPart(
        db,
        await this.splashScope(db, token, branch, true),
        uploadId,
        /^\d{1,3}$/.test(part) ? Number(part) : -1,
        query,
        bytes,
      ),
    );
  }
  async splashFinish(token: string, branch: string, uploadId: string) {
    return transaction(this.pool, async (db) =>
      finishUpload(db, await this.splashScope(db, token, branch, true), uploadId),
    );
  }
  async splashSet(token: string, branch: string, body: unknown) {
    return transaction(this.pool, async (db) =>
      setSplash(db, await this.splashScope(db, token, branch, true), body),
    );
  }
  /** Public video bytes for the app (GET /v1/media/app/<sha256>.mp4), flag on only. */
  async splashMedia(file: string, range?: string) {
    if (!this.enabled || this.options.appSplashEnabled !== true) fail('NOT_FOUND');
    return splashFile(this.pool, file, range);
  }
  async content(branch: string, channel: string) {
    parse(z.uuid(), branch);
    parse(z.enum(['mobile', 'kiosk', 'display']), channel);
    if (!this.enabled)
      return { schema_version: 1, branch_id: branch, promos: [], games: [], game_cards: [] };
    const rows = (
      await this.pool.query(
        `SELECT DISTINCT ON(kind,record_id) record_id,kind,revision,payload,published_at FROM bo_publications WHERE branch_id=$1 AND kind IN ('promo','game') ORDER BY kind,record_id,revision DESC`,
        [branch],
      )
    ).rows;
    const now = Date.now();
    const inWindow = (p: { schedule: { starts_at: string; ends_at: string } }) =>
      Date.parse(p.schedule.starts_at) <= now && Date.parse(p.schedule.ends_at) > now;
    const promos = rows
      .filter((r) => r.kind === 'promo')
      .map((r) => ({ id: r.record_id, revision: r.revision, ...parse(Schemas.promo, r.payload) }))
      .filter(
        (p) =>
          p.status === 'active' &&
          p.channels.includes(channel as 'mobile' | 'kiosk' | 'display') &&
          inWindow(p),
      );
    // One record per game (bo_game_template_idx), so one publication per template.
    const published = rows
      .filter((r) => r.kind === 'game')
      .map((row) => ({ row, p: parse(Schemas.game, row.payload) }))
      .sort((a, b) => a.p.template.localeCompare(b.p.template));
    // App Store build 37 reads only these three templates in `games` and rejects anything else.
    const games = published
      .filter(({ p }) => (LEGACY_GAME_TEMPLATES as readonly string[]).includes(p.template))
      .map(({ row, p }) => ({
        template: p.template,
        enabled: p.enabled && inWindow(p),
        revision: row.revision,
      }));
    // Owner 15.11.2026: names and covers from the back office, read by the next app build.
    const covers = new Map<string, Record<string, string>>();
    const assetIds = published.flatMap(({ p }) => (p.cover ? [p.cover.asset_id] : []));
    if (assetIds.length)
      for (const v of (
        await this.pool.query<{ asset_id: string; variant: string; sha256: string }>(
          `SELECT v.asset_id,v.variant,v.sha256 FROM catalog_asset_variants v JOIN catalog_assets a ON a.id=v.asset_id
           JOIN branches b ON b.organization_id=a.organization_id WHERE b.id=$1 AND v.asset_id=ANY($2::uuid[])`,
          [branch, assetIds],
        )
      ).rows)
        covers.set(v.asset_id, {
          ...covers.get(v.asset_id),
          [v.variant]: `/v1/media/catalog/${v.sha256}.${v.variant}.webp`,
        });
    const game_cards = published.map(({ row, p }) => {
      const urls = p.cover ? covers.get(p.cover.asset_id) : undefined;
      return {
        template: p.template,
        enabled: p.enabled && inWindow(p),
        revision: row.revision,
        title: p.title ?? null,
        cover: urls?.['card'] && urls['hero'] ? { card: urls['card'], hero: urls['hero'] } : null,
      };
    });
    // Owner 15.11.2026: video of the storefront; only while the flag is on and cloud078 exists.
    const splash =
      this.options.appSplashEnabled === true && (await splashInstalled(this.pool))
        ? await publishedSplash(this.pool, branch)
        : undefined;
    return {
      schema_version: 1,
      branch_id: branch,
      promos: promos.slice(0, 20),
      games,
      game_cards,
      ...(splash !== undefined ? { splash } : {}),
    };
  }
  async read(token: string, branch: string, input: unknown = {}) {
    const q = parse(Query, input);
    return transaction(this.pool, async (db) => {
      // One coherent snapshot for metrics, documents and their balances.
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const actor = await this.scope(db, token, branch);
      const now = new Date(),
        { start, end } = periodWindow(q, now);

      const rows = async (sql: string, args: unknown[] = [branch]) =>
        (await db.query(sql, args)).rows;
      // Back-office P1 «Касса» (bo-ui): paid POS sales, cash desks, Webkassa state. Off: as before.
      const posDay = this.options.posDayEnabled === true;
      const reportsInstalled =
        (await rows("SELECT 1 WHERE to_regclass('cloud_cashier_orders') IS NOT NULL", [])).length >
        0;
      const shiftRows = reportsInstalled
        ? await rows(
            `SELECT * FROM cloud_cashier_shifts WHERE branch_id=$1
        AND ((payload->>'opened_at')::timestamptz < $3 AND (payload->>'closed_at' IS NULL OR (payload->>'closed_at')::timestamptz >= $2) OR id=$4::uuid)
        ORDER BY (payload->>'opened_at')::timestamptz DESC,id LIMIT 201`,
            [branch, start, end, q.shift_id ?? null],
          )
        : [];
      const flattenShift = (row: Record<string, unknown>) => ({
        ...(row.payload as Record<string, unknown>),
        id: row.id,
        device_id: row.device_id,
        observed_at: row.observed_at,
      });
      const selectedRow =
        q.shift_id && reportsInstalled
          ? (
              await rows('SELECT * FROM cloud_cashier_shifts WHERE id=$2 AND branch_id=$1', [
                branch,
                q.shift_id,
              ])
            )[0]
          : null;
      if (q.shift_id && !selectedRow)
        throw new ErrorCode(reportsInstalled ? 'NOT_FOUND' : 'NOT_READY');
      const selectedShift = selectedRow ? flattenShift(selectedRow) : null;
      const cashierRows = reportsInstalled
        ? await rows(
            `SELECT * FROM cloud_cashier_orders WHERE branch_id=$1
        AND (($4::uuid IS NOT NULL AND cash_shift_id=$4) OR ($4::uuid IS NULL AND created_at >= $2 AND created_at < $3))
        ORDER BY created_at DESC,id LIMIT 201`,
            [branch, start, end, q.shift_id ?? null],
          )
        : [];
      const cashierMetrics = reportsInstalled
        ? (
            await rows(
              `SELECT count(*)::int orders,
        count(*) FILTER(WHERE payload->>'state'='cancelled')::int cancelled_orders,
        coalesce(sum((payload->>'total_minor')::numeric) FILTER(WHERE payload->>'state'='awaiting_payment'),0)::text unpaid_total_minor,
        coalesce(sum((payload->>'total_minor')::numeric) FILTER(WHERE payload->>'kitchen_state'='handed_over'),0)::text completed_total_minor${posDay ? ",\n        coalesce(sum((payload->>'total_minor')::numeric) FILTER(WHERE payload->>'state'='paid'),0)::text paid_total_minor" : ''}
        FROM cloud_cashier_orders WHERE branch_id=$1 AND (($4::uuid IS NOT NULL AND cash_shift_id=$4) OR ($4::uuid IS NULL AND created_at >= $2 AND created_at < $3))`,
              [branch, start, end, q.shift_id ?? null],
            )
          )[0]
        : {
            orders: 0,
            cancelled_orders: 0,
            unpaid_total_minor: '0',
            completed_total_minor: '0',
            ...(posDay ? { paid_total_minor: '0' } : {}),
          };
      const cashierObserved = reportsInstalled
        ? (
            await rows(
              `SELECT greatest((SELECT max(observed_at) FROM cloud_cashier_orders WHERE branch_id=$1),(SELECT max(observed_at) FROM cloud_cashier_shifts WHERE branch_id=$1)) observed_at`,
            )
          )[0].observed_at
        : null;
      const cashierAvailable = reportsInstalled && cashierObserved !== null;
      const cashierShifts = shiftRows.slice(0, 200).map(flattenShift);
      if (selectedShift && !cashierShifts.some((row) => row.id === selectedShift.id))
        cashierShifts.unshift(selectedShift);
      // Manager shift (bo-ui step 6): the old journal (kind shift) is read only and listed apart,
      // its newest 200, so it never crowds stations and tickets out of the 2000 records
      // (design-backoffice 1). Without the feature: the cloud lane's statement.
      const managerShifts =
        this.options.managerShiftsEnabled === true &&
        (await managerShiftsAvailable(db, this.options));
      let records = await rows(
        managerShifts
          ? `SELECT id,kind,revision,payload,updated_at FROM (
              (SELECT id,kind,revision,payload,updated_at FROM bo_records WHERE branch_id=$1 AND kind<>'shift' ORDER BY kind,updated_at DESC,id LIMIT 2000)
              UNION ALL
              (SELECT id,kind,revision,payload,updated_at FROM bo_records WHERE branch_id=$1 AND kind='shift' ORDER BY updated_at DESC,id LIMIT ${LEGACY_JOURNAL_LIMIT + 1})
            ) r ORDER BY kind,updated_at DESC,id`
          : 'SELECT id,kind,revision,payload,updated_at FROM bo_records WHERE branch_id=$1 ORDER BY kind,updated_at DESC,id LIMIT 2000',
      );
      const journal = records.filter((r) => r.kind === 'shift');
      const journalTruncated = managerShifts && journal.length > LEGACY_JOURNAL_LIMIT;
      if (journalTruncated) records = records.filter((r) => r !== journal[LEGACY_JOURNAL_LIMIT]);
      // Stock P1 (bo-ui, stock-p1.ts): only with stock v2, cloud075 and its rights; otherwise the
      // stock rows, the documents and the capabilities are the cloud lane's.
      const stockP1 = this.options.stockV2Enabled === true && (await stockP1Ready(db));
      const stock = await rows(
        `SELECT r.id,r.payload,b.quantity::text,b.value_minor::text,b.revision${stockP1 ? ',b.counted_at' : ''} FROM bo_records r LEFT JOIN bo_stock_balances b ON b.branch_id=r.branch_id AND b.ingredient_id=r.id WHERE r.branch_id=$1 AND r.kind='ingredient' ORDER BY r.payload->>'name',r.id`,
      );
      const orders = await rows(
        `SELECT o.id,o.created_at,o.total_minor::text,o.version::text,o.state,o.snapshot->>'channel' channel,'cloud' owner,p.state payment_state,f.state kitchen_state,f.observed_at,f.display_number::text,
    (SELECT coalesce(sum(c.amount_minor),0)::text FROM commerce_captures c WHERE c.order_id=o.id) captured_minor,
    (SELECT coalesce(sum(r.amount_minor),0)::text FROM commerce_refund_effects r WHERE r.order_id=o.id) refunded_minor
    FROM commerce_orders o LEFT JOIN commerce_payment_intents p ON p.order_id=o.id LEFT JOIN cloud_fulfillment_projection f ON f.order_id=o.id WHERE o.branch_id=$1 AND o.created_at >= $2 AND o.created_at < $3 ORDER BY o.created_at DESC,o.id LIMIT 201`,
        [branch, start, end],
      );
      const pos = await rows(
        `SELECT p.order_id id,p.first_observed_at created_at,p.total_minor::text,p.version::text,p.state,'pos' channel,p.commercial_owner owner,p.payment_state,coalesce(k.state,p.fulfillment_state) kitchen_state,coalesce(k.observed_at,p.updated_at) observed_at,p.execution_mode FROM pos_order_sync_projection p LEFT JOIN pos_kitchen_sync_projection k ON k.order_id=p.order_id AND k.branch_id=p.branch_id WHERE p.branch_id=$1 AND p.first_observed_at >= $2 AND p.first_observed_at < $3 ${reportsInstalled ? 'AND NOT EXISTS(SELECT 1 FROM cloud_cashier_orders c WHERE c.id=p.order_id AND c.branch_id=p.branch_id)' : ''} ORDER BY p.first_observed_at DESC,p.order_id LIMIT 201`,
        [branch, start, end],
      );
      const extras = posDay
        ? await posOrderExtras(
            db,
            branch,
            [
              ...cashierRows
                .slice(0, 200)
                .map((row) => ({ id: row.id, shift_id: row.cash_shift_id })),
              ...pos.slice(0, 200).map((row) => ({ id: row.id, shift_id: null })),
            ],
            reportsInstalled,
          )
        : null;
      const cashierOrders = cashierRows.slice(0, 200).map((row) => ({
        ...row.payload,
        id: row.id,
        created_at: row.created_at,
        observed_at: row.observed_at,
        owner: 'edge_pos',
        channel: 'pos',
        source: 'cashier_report',
        // CR pos-4 section 2: a paid POS sale is paid, its receipt state comes from cloud073.
        payment_state:
          extras && row.payload.execution_mode === 'pos_sale' ? 'captured' : 'not_started',
        fiscal_state: extras?.fiscal.get(row.id) ?? 'not_requested',
        ...(extras ? { terminal_id: extras.terminal.get(row.id) ?? null } : {}),
      }));
      const metrics = (
        await rows(
          `SELECT
    (SELECT count(*)::int FROM commerce_orders WHERE branch_id=$1 AND created_at >= $2 AND created_at < $3) orders,
    (SELECT count(*)::int FROM cloud_fulfillment_projection f JOIN commerce_orders o ON o.id=f.order_id WHERE o.branch_id=$1 AND o.created_at >= $2 AND o.created_at < $3 AND f.state='handed_over') handed_over,
    (SELECT coalesce(sum(c.amount_minor),0)::text FROM commerce_captures c JOIN commerce_orders o ON o.id=c.order_id WHERE o.branch_id=$1 AND c.occurred_at >= $2 AND c.occurred_at < $3) captured_minor,
    (SELECT coalesce(sum(r.amount_minor),0)::text FROM commerce_refund_effects r JOIN commerce_orders o ON o.id=r.order_id WHERE o.branch_id=$1 AND r.occurred_at >= $2 AND r.occurred_at < $3) refunded_minor,
    (SELECT count(*)::int FROM commerce_payment_attempts p JOIN commerce_orders o ON o.id=p.order_id WHERE o.branch_id=$1 AND o.created_at >= $2 AND o.created_at < $3 AND p.state='unknown') unknown_payments,
    ((SELECT count(*)::int FROM cloud_fulfillment_projection f JOIN commerce_orders o ON o.id=f.order_id WHERE f.branch_id=$1 AND o.created_at >= $2 AND o.created_at < $3 AND f.state IN ('accepted','in_production')) + (SELECT count(*)::int FROM pos_kitchen_sync_projection k JOIN pos_order_sync_projection p ON p.order_id=k.order_id AND p.branch_id=k.branch_id WHERE k.branch_id=$1 AND p.first_observed_at >= $2 AND p.first_observed_at < $3 AND k.state IN ('accepted','in_production'))) kitchen_active,
    (SELECT count(*)::int FROM pos_order_sync_projection p WHERE branch_id=$1 AND first_observed_at >= $2 AND first_observed_at < $3 ${reportsInstalled ? 'AND NOT EXISTS(SELECT 1 FROM cloud_cashier_orders c WHERE c.id=p.order_id AND c.branch_id=p.branch_id)' : ''}) pos_orders,
    (SELECT coalesce(sum(o.total_minor),0)::text FROM commerce_orders o JOIN cloud_fulfillment_projection f ON f.order_id=o.id WHERE o.branch_id=$1 AND o.created_at >= $2 AND o.created_at < $3 AND f.state='handed_over') completed_total_minor`,
          [branch, start, end],
        )
      )[0];
      const chart = await rows(
        `SELECT (c.occurred_at AT TIME ZONE 'Asia/Almaty')::date::text AS "day",sum(c.amount_minor)::text amount_minor FROM commerce_captures c JOIN commerce_orders o ON o.id=c.order_id WHERE o.branch_id=$1 AND c.occurred_at >= $2 AND c.occurred_at < $3 GROUP BY 1 ORDER BY 1`,
        [branch, start, end],
      );
      const finance = await rows(
        `SELECT d.id,d.order_id,d.kind,d.amount_minor::text,d.state,d.created_at FROM commerce_fiscal_documents d JOIN commerce_orders o ON o.id=d.order_id WHERE o.branch_id=$1 AND d.created_at >= $2 AND d.created_at < $3 ORDER BY d.created_at DESC,d.id LIMIT 201`,
        [branch, start, end],
      );
      const refunds = await rows(
        `SELECT r.id,r.order_id,r.amount_minor::text,r.state,r.reason,r.created_at FROM commerce_refunds r JOIN commerce_orders o ON o.id=r.order_id WHERE o.branch_id=$1 AND r.created_at >= $2 AND r.created_at < $3 ORDER BY r.created_at DESC,r.id LIMIT 201`,
        [branch, start, end],
      );
      const issues = await rows(
        'SELECT r.id,r.order_id,r.code,r.created_at FROM commerce_reconciliation_issues r JOIN commerce_orders o ON o.id=r.order_id WHERE o.branch_id=$1 AND r.created_at >= $2 AND r.created_at < $3 ORDER BY r.created_at DESC,r.id LIMIT 101',
        [branch, start, end],
      );
      const devices = await rows(`SELECT d.id,d.name,d.kind,d.status,
    (SELECT max(received_at) FROM cloud_fulfillment_inbox i WHERE i.device_id=d.id) last_fulfillment_at,
    greatest((SELECT max(received_at) FROM pos_order_sync_inbox p WHERE p.device_id=d.id),(SELECT max(received_at) FROM pos_kitchen_sync_inbox p WHERE p.device_id=d.id)) last_pos_at
    FROM devices d WHERE d.branch_id=$1 ORDER BY d.name,d.id`);
      const availability = (
        await rows(`SELECT a.device_id,a.stopped_ids,a.revision::text,a.observed_at,
        (a.observed_at > clock_timestamp()-interval '30 seconds') fresh
        FROM cloud_branch_availability a
        JOIN fulfillment_transport_bindings b ON b.branch_id=a.branch_id AND b.device_id=a.device_id AND b.active
        JOIN devices d ON d.id=b.device_id AND d.status='active' WHERE a.branch_id=$1`)
      )[0] ?? { device_id: null, stopped_ids: [], revision: null, observed_at: null, fresh: false };
      const stoppedItems = await rows(
        `SELECT p.id,p.name_ru name,'product' kind FROM products p
        WHERE p.organization_id=$2 AND p.id=ANY($1::uuid[])
        UNION ALL SELECT v.id,p.name_ru name,'variant' kind FROM product_variants v
        JOIN products p ON p.id=v.product_id AND p.organization_id=v.organization_id
        WHERE v.organization_id=$2 AND v.id=ANY($1::uuid[])`,
        [availability.stopped_ids, actor.organization_id],
      );
      // Production stop ids are catalog hashes; resolve the rest from the published catalog.
      stoppedItems.push(
        ...(await catalogStopNames(
          db,
          branch,
          availability.stopped_ids.filter((id: string) => !stoppedItems.some((i) => i.id === id)),
        )),
      );
      const kitchen = await rows(
        `SELECT * FROM (SELECT f.order_id,f.state,f.version,f.display_number::text,f.routing_version,f.assembly_station_id,f.observed_at,'cloud' commercial_owner FROM cloud_fulfillment_projection f WHERE f.branch_id=$1 UNION ALL SELECT k.order_id,k.state,k.version,k.display_number::text,k.routing_version,k.assembly_station_id,k.observed_at,'edge_pos' commercial_owner FROM pos_kitchen_sync_projection k WHERE k.branch_id=$1) observations ORDER BY observed_at DESC,order_id LIMIT 200`,
      );
      const guestRows =
        await rows(`SELECT c.id,c.created_at,c.phone_cipher,c.profile_cipher,count(o.id)::int orders,max(o.created_at) last_order_at,
    coalesce((SELECT i.accepted FROM identity_consents i WHERE i.customer_id=c.id AND i.kind='marketing' ORDER BY i.recorded_at DESC,i.id DESC LIMIT 1),false) marketing_consent
    FROM identity_customers c JOIN commerce_orders o ON o.customer_id=c.id WHERE o.branch_id=$1 AND c.deleted_at IS NULL GROUP BY c.id ORDER BY max(o.created_at) DESC,c.id LIMIT 200`);
      // Owner 15.11.2026: name and phone instead of an id. The ciphers never leave the server.
      const guests = guestRows.map(({ phone_cipher, profile_cipher, ...g }) =>
        this.options.guestContact
          ? {
              ...g,
              ...guestView(
                () => this.options.guestContact!({ id: g.id, phone_cipher, profile_cipher }),
                actor.role === 'manager',
              ),
            }
          : g,
      );
      // Lane bo-ui (audit F08): with BACKOFFICE_POS_DAY_ENABLED the log rows carry the author's
      // name (actor_name, null for a removed login); without it the statements are unchanged.
      const named = this.options.posDayEnabled === true;
      const audit = await rows(
        named
          ? 'SELECT a.id,a.actor_id,m.name actor_name,a.action,a.entity_id,a.reason,a.created_at FROM bo_audit a LEFT JOIN catalog_managers m ON m.id=a.actor_id WHERE a.branch_id=$1 ORDER BY a.created_at DESC,a.id LIMIT 200'
          : 'SELECT id,actor_id,action,entity_id,reason,created_at FROM bo_audit WHERE branch_id=$1 ORDER BY created_at DESC,id LIMIT 200',
      );
      const catalog_audit = await rows(
        named
          ? 'SELECT a.id,a.actor_id,m.name actor_name,a.action,a.occurred_at created_at FROM catalog_audit a LEFT JOIN catalog_managers m ON m.id=a.actor_id WHERE a.branch_id=$1 ORDER BY a.occurred_at DESC,a.id LIMIT 100'
          : 'SELECT id,actor_id,action,occurred_at created_at FROM catalog_audit WHERE branch_id=$1 ORDER BY occurred_at DESC,id LIMIT 100',
      );
      const documents = await rows(
        stockP1
          ? P1_DOCUMENTS_SQL
          : `SELECT d.id,d.kind,d.reference,d.reason,d.order_id,d.created_at,d.actor_id,a.name actor_name,
          coalesce((SELECT jsonb_agg(jsonb_build_object(
            'ingredient_id',m.ingredient_id,'name',r.payload->>'name','unit',r.payload->>'unit',
            'quantity_delta',m.quantity_delta::text,'value_delta_minor',m.value_delta_minor::text,
            'balance_after',m.balance_after::text,'value_after_minor',m.value_after_minor::text
          ) ORDER BY m.ingredient_id) FROM bo_stock_movements m
          JOIN bo_records r ON r.id=m.ingredient_id AND r.branch_id=m.branch_id AND r.kind='ingredient'
          WHERE m.document_id=d.id AND m.branch_id=d.branch_id),'[]'::jsonb) lines
          FROM bo_stock_documents d JOIN catalog_managers a ON a.id=d.actor_id WHERE d.branch_id=$1 ORDER BY d.created_at DESC,d.id LIMIT 200`,
      );
      const publications = await rows(
        `SELECT DISTINCT ON(kind,record_id) id,kind,record_id,revision,published_at,payload FROM bo_publications WHERE branch_id=$1 ORDER BY kind,record_id,revision DESC`,
      );
      // Station plan delivery: what the cashier edge confirmed, not only the cloud publication.
      const stationPlan = await readStationPlanStatus(
        db,
        branch,
        this.options.stationPlanDeliveryEnabled === true,
      );
      // Cutover CC-5/CC-6: new keys only while their flag is on (the installed UI reads `role`).
      // P1 permissions only for the features that are available (design-bo-ui 2 rule 5).
      const autoconsume = stockP1 && (await autoconsumeAvailable(db, this.options));
      // Staff positions (bo-ui step 6): card fields only, always usable while the flag is on.
      const staffPositions = this.options.staffPositionsEnabled === true;
      // «Номенклатура и техкарты» (02.12): editable with the flag, 084 and the write rights.
      const nomenclatureEdit =
        this.options.calculatorEnabled === true &&
        (await nomenclatureReady(db)) &&
        (await nomenclatureWritable(db));
      // «Склад как в iiko» (03.12, cloud 090): read with 084 and 090, edit with the write rights.
      const storeDocs = this.options.calculatorEnabled === true && (await storeDocumentsReady(db));
      const storeDocsEdit = storeDocs && (await storeDocumentsWritable(db));
      // «Склады списания по типам мест приготовления» (04.12, cloud 091): the rules are edited
      // with the write rights of 090 and of the rule table.
      const placeRules =
        storeDocsEdit && (await placeRulesReady(db)) && (await placeRulesWritable(db));
      // «Справочники кассы» (04.12, cloud 092): with its flag, read with the 092 rights, published
      // with `write`.
      const registerSettings = this.registerSettingsOn() && (await registerSettingsReady(db));
      const registerSettingsEdit = registerSettings && (await registerSettingsWritable(db));
      // «Кассовые смены и их приём» (04.12, cloud 095): the list rides BACKOFFICE_POS_DAY_ENABLED,
      // accepting also needs the 095 write rights.
      const cashShiftsAccept =
        this.options.posDayEnabled === true && (await cashShiftsWritable(db));
      // «Сотрудники и ПИН из кабинета» (05.12, cloud 097): with its flag and the positions, read
      // with the 097 rights, PINs set with `write`.
      const staffRoster = this.staffRosterOn() && (await staffRosterReady(db));
      const staffPins = staffRoster && (await staffRosterWritable(db));
      // Back-office P1 (bo-ui): {} without a query while every P1 flag is off.
      const p1 = await p1Capabilities(db, this.options, stockP1);
      // Back-office second wave (bo-ui2): {} without a query while its three flags are off.
      const p2 = await p2Capabilities(db, this.options);
      // «Администрирование» (cloud 100): with BACKOFFICE_USERS_ENABLED the rights are listed
      // whatever BACKOFFICE_ROLES_ENABLED says (the cabinet hides what a role may not do).
      const users = backofficeUsersEnabled() && (await adminUsersReadable(db));
      const roles =
        this.options.rolesEnabled === true || users
          ? {
              effective_role: roleBase(actor.effective),
              ...(typeof actor.effective === 'string' ? {} : { role_name: actor.effective.name }),
              permissions: permissionsOf(
                actor.effective,
                [
                  ...(stockP1
                    ? (['stock.reverse', 'menu_links.write', 'menu_links.approve'] as const)
                    : []),
                  ...(autoconsume ? (['stock.settings', 'consumption.write'] as const) : []),
                  ...(managerShifts
                    ? (['manager_shifts.write', 'manager_shifts.template'] as const)
                    : []),
                  ...(staffPositions ? (['staff.positions'] as const) : []),
                  // Discounts (step 7): the editor, while the 075 rights are there.
                  ...(p1.discounts === true ? (['discounts.write'] as const) : []),
                  // Бухгалтер-калькулятор (28.11): ingredients and recipes apart from records.
                  ...(this.options.calculatorEnabled === true
                    ? (['stock_records.write'] as const)
                    : []),
                  // «Номенклатура и техкарты» (02.12): the three iiko rights of the editor.
                  ...(nomenclatureEdit
                    ? (['nomenclature.write', 'charts.write', 'charts.write_past'] as const)
                    : []),
                  ...(storeDocsEdit
                    ? (['store_docs.write', 'store_docs.write_past'] as const)
                    : []),
                  ...(placeRules ? (['stock.settings'] as const) : []),
                  ...(registerSettingsEdit ? ([REGISTER_SETTINGS_PERMISSION] as const) : []),
                  ...(cashShiftsAccept ? ([CASH_SHIFTS_ACCEPT_PERMISSION] as const) : []),
                  ...(staffPins ? ([STAFF_PIN_PERMISSION] as const) : []),
                  // «Журнал событий» (05.12, cloud 101): while its flag is on.
                  ...(this.options.eventJournalEnabled === true
                    ? ([AUDIT_READ_PERMISSION] as const)
                    : []),
                ],
                // Second wave (bo-ui2): suppliers and requests, while the 076 rights are there;
                // step 5: the staff assignment, while it is available.
                [
                  ...(p2.supply === true ? SUPPLY_PERMISSIONS : []),
                  ...(p2.staff_assignment === true ? STAFF_ASSIGNMENT_PERMISSIONS : []),
                ],
                this.options.calculatorEnabled === true,
              ),
            }
          : {};
      const stockV2 =
        this.options.stockV2Enabled === true ? { stock_v2: await stockV2Writable(db) } : {};
      return {
        schema_version: 1,
        branch_id: branch,
        role: actor.role,
        ...roles,
        as_of: now.toISOString(),
        period_start: start.toISOString(),
        period_end: end.toISOString(),
        timezone: 'Asia/Almaty',
        operational_shift_filter: {
          available: cashierAvailable,
          selected_shift_id: q.shift_id ?? null,
          mode: q.shift_id ? 'cashier_shift' : 'calendar',
          financials_available: q.shift_id ? false : true,
          reason: cashierAvailable ? null : 'runtime_shift_not_replicated',
        },
        cashier_shifts: cashierShifts,
        cashier_orders: cashierOrders,
        cashier_metrics: cashierMetrics,
        selected_shift: selectedShift,
        // «Касса» (bo-ui): the named cash desks of the registry column and the names of the
        // cashiers who opened the listed shifts (edgeStaffId), only with the flag on.
        ...(extras
          ? {
              pos_terminals: extras.terminals,
              pos_staff: await posStaffNames(
                db,
                branch,
                cashierShifts
                  .map((shift) => (shift as Record<string, unknown>)['staff_id'])
                  .filter((id): id is string => typeof id === 'string'),
              ),
            }
          : {}),
        coverage: {
          cashier_reports_available: cashierAvailable,
          cashier_reports_complete: false,
          cashier_financials: false,
          observed_at: cashierObserved,
        },
        period: q.period,
        records,
        stock,
        orders: q.shift_id ? [] : orders.slice(0, 200),
        pos: q.shift_id
          ? []
          : pos
              .slice(0, 200)
              .filter((row) => !cashierOrders.some((c) => c.id === row.id))
              .map((row) =>
                extras ? { ...row, terminal_id: extras.terminal.get(row.id) ?? null } : row,
              ),
        metrics: q.shift_id
          ? {
              ...metrics,
              orders: 0,
              pos_orders: 0,
              handed_over: 0,
              kitchen_active: 0,
              unknown_payments: 0,
              captured_minor: null,
              refunded_minor: null,
              completed_total_minor: null,
            }
          : metrics,
        chart: q.shift_id ? [] : chart,
        finance: q.shift_id ? [] : finance.slice(0, 200),
        refunds: q.shift_id ? [] : refunds.slice(0, 200),
        issues: q.shift_id ? [] : issues.slice(0, 100),
        devices,
        availability: {
          ...availability,
          stopped_items: stoppedItems,
          source: 'edge_transport',
          writable: false,
        },
        kitchen,
        guests,
        audit,
        catalog_audit,
        documents,
        publications,
        station_plan: stationPlan,
        // Automatic consumption (step 5): the branch mode for the stock page, only while it runs.
        ...(autoconsume
          ? {
              stock_settings: await readStockSettings(db, branch).then(async (v) => ({
                autoconsume_mode: v.autoconsume_mode,
                start_at: v.start_at,
                revision: v.revision,
                // Review BOUI-R2: sales the worker should have handled and has not.
                backlog: await consumptionBacklog(db, branch, v, now),
              })),
            }
          : {}),
        // Staff positions (step 6): the list in force for the cards, the roster and «Доступы».
        ...(staffPositions ? { staff_positions: await readStaffPositions(db, branch) } : {}),
        limits: {
          cashier_orders: 200,
          cashier_shifts: 200,
          orders: 200,
          pos: 200,
          finance: 200,
          refunds: 200,
          issues: 100,
          records: 2000,
          ...(managerShifts ? { shift_records: LEGACY_JOURNAL_LIMIT } : {}),
        },
        truncated: {
          cashier_orders: cashierRows.length > 200,
          cashier_shifts: shiftRows.length > 200,
          orders: orders.length > 200,
          pos: pos.length > 200,
          finance: finance.length > 200,
          refunds: refunds.length > 200,
          issues: issues.length > 100,
          ...(managerShifts ? { shift_records: journalTruncated } : {}),
        },
        capabilities: {
          operational_shift_filter: cashierAvailable,
          bank_settlement: false,
          push_delivery: false,
          external_reviews: false,
          fiscal_shift: false,
          edge_configuration_delivery: stationPlan.enabled && stationPlan.available,
          ...(this.options.rolesEnabled === true ? { roles: actor.designations } : {}),
          ...stockV2,
          // Cutover CC-7: only while BACKOFFICE_SALES_REPORT_ENABLED is on.
          ...(this.options.salesReportEnabled === true ? { sales_report: true } : {}),
          // Owner 15.11.2026: «Заставка приложения» (BACKOFFICE_APP_SPLASH_ENABLED with cloud078).
          ...(this.options.appSplashEnabled === true && (await splashInstalled(db))
            ? { app_splash: true }
            : {}),
          ...p1,
          // Second wave (bo-ui2): after every bo-ui key, stock_p1 included.
          ...p2,
          // Бухгалтер-калькулятор (28.11): the costing card, only while the flag is on.
          ...(this.options.calculatorEnabled === true ? { costing: true } : {}),
          // «Номенклатура и техкарты» (01.12): with the flag and the 084 rights.
          ...(this.options.calculatorEnabled === true && (await nomenclatureReady(db))
            ? { nomenclature: true }
            : {}),
          // 02.12: the editor, once the owner gave the API role the write rights.
          ...(nomenclatureEdit ? { nomenclature_edit: true } : {}),
          // «Единое меню» (02.12, cloud 086): read with 084 and 086, edit with the write rights.
          ...(this.options.calculatorEnabled === true &&
          (await nomenclatureReady(db)) &&
          (await menuDishesReady(db))
            ? {
                menu_dishes: true,
                ...(nomenclatureEdit && (await menuDishesWritable(db))
                  ? { menu_dishes_edit: true }
                  : {}),
              }
            : {}),
          // «Склад как в iiko» (03.12, cloud 090): read with 084 and 090, edit with write rights.
          ...(storeDocs
            ? { store_documents: true, ...(storeDocsEdit ? { store_documents_edit: true } : {}) }
            : {}),
          // 04.12: the stores of the cooking places and the automatic write-offs (cloud 091).
          ...(placeRules ? { store_place_rules: true } : {}),
          // 04.12: «Справочники кассы» (cloud 092): GET .../ops/nomenclature?register=settings.
          ...(registerSettings ? { register_settings: true } : {}),
          // 05.12: «Сотрудники и ПИН из кабинета» (cloud 097): GET .../ops/staff-roster?delivery=status.
          ...(staffRoster ? { staff_roster: true } : {}),
          // «Администрирование» (cloud 100): «Пользователи» and «Роли» for admin.users only.
          ...(users && can(actor.effective, 'admin.users') ? { admin_users: true } : {}),
          // «Журнал событий» (cloud 101): GET .../admin/journal for audit.read, with its flag.
          ...(this.options.eventJournalEnabled === true &&
          can(actor.effective, AUDIT_READ_PERMISSION)
            ? { event_journal: true }
            : {}),
          // «Настройки точки» (cloud 102): GET .../admin/settings for admin.settings («Владелец»)
          // while 102 is readable; no flag (only a cabinet role holds the right).
          ...(can(actor.effective, BRANCH_SETTINGS_PERMISSION) && (await branchSettingsReady(db))
            ? { branch_settings: true }
            : {}),
        },
      };
    });
  }
  /**
   * Cutover read views under one prefix (contracts 5.10): GET .../ops/<view>, one REPEATABLE READ
   * snapshot each, permission reports.read.
   * - `stock` (CC-6): stock v2 report of waste by reason and of every document with its v2
   *   fields, only while BACKOFFICE_STOCK_V2_ENABLED is on and cloud074 is readable; otherwise
   *   404 STOCK_V2_DISABLED.
   * - `sales` (CC-7, sales-report.ts): only while BACKOFFICE_SALES_REPORT_ENABLED is on;
   *   otherwise exactly the 404 of an unknown view.
   * - `pos-day` (bo-ui «Касса», pos-day.ts) and `orders` (the order registry on the server,
   *   orders-registry.ts, audit F10): only while BACKOFFICE_POS_DAY_ENABLED is on; otherwise
   *   exactly the 404 of an unknown view. `cash-shifts` («Кассовые смены», cash-shifts.ts, owner
   *   04.12.2026) with the same flag.
   * - `discounts` (bo-ui step 7, discounts.ts): only while BACKOFFICE_DISCOUNTS_ENABLED is on;
   *   otherwise exactly the 404 of an unknown view.
   * - `suppliers`, `supply-requests` and `supplier-imports` (bo-ui2 steps 2-3, supply.ts and
   *   supplier-import.ts): only while BACKOFFICE_SUPPLY_ENABLED is on; otherwise exactly the 404
   *   of an unknown view.
   * - `stock?view=balances|reorder` and the `turnover` of `stock?view=movement` (bo-ui2 step 4,
   *   stock-reports.ts): only while BACKOFFICE_STOCK_REPORTS_ENABLED is on; otherwise the query
   *   is refused (INVALID_REQUEST) and view=movement answers exactly as before.
   * - `staff-assignments` (bo-ui2 step 5, staff-assignments.ts): only while
   *   BACKOFFICE_STAFF_ASSIGNMENT_ENABLED is on; otherwise exactly the 404 of an unknown view.
   * - `costing` (бухгалтер-калькулятор, costing.ts): only while BACKOFFICE_CALCULATOR_ENABLED is
   *   on, for roles with finance.read; otherwise exactly the 404 of an unknown view.
   * - `nomenclature` (owner 01.12.2026, nomenclature.ts): the iiko nomenclature and tech cards of
   *   cloud 084, with the same flag and permission; NOT_READY without the 084 rights.
   */
  async ops(token: string, branch: string, view: string, input: unknown = {}) {
    return transaction(this.pool, async (db) => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const actor = await this.scope(db, token, branch);
      if (view === 'sales' && this.options.salesReportEnabled === true)
        return readSalesReport(db, branch, input, new Date());
      // Калькуляционная карта (28.11): who reads the money reads the cost of a dish.
      if (view === 'costing' && this.options.calculatorEnabled === true) {
        requirePermission(actor.effective, 'finance.read', true);
        return readCosting(db, branch, new Date());
      }
      // «Справочники кассы» (04.12, cloud 092, register-settings.ts): `{register: 'settings'}`
      // rides the nomenclature view (the gateway lists the views); every role reads (the cashier
      // settings are not the stock, so no finance.read), while registerSettingsOn.
      if (view === 'nomenclature' && isRegisterSettingsQuery(input) && this.registerSettingsOn()) {
        if (!(await registerSettingsReady(db))) throw new ErrorCode('NOT_READY');
        return readRegisterSettings(db, branch, input, {
          canEdit:
            can(actor.effective, REGISTER_SETTINGS_PERMISSION) &&
            (await registerSettingsWritable(db)),
          deliveryEnabled: this.options.registerSettingsDeliveryEnabled === true,
        });
      }
      // «Номенклатура и техкарты» (01.12, cloud 084): the iiko nomenclature with its cards.
      if (view === 'nomenclature' && this.options.calculatorEnabled === true) {
        requirePermission(actor.effective, 'finance.read', true);
        // «Единое меню» (02.12, cloud 086): `{menu: 'dishes'}`, the menu against the dishes. It
        // rides this view because the public gateway lists the views (no gateway release).
        if (isMenuQuery(input)) {
          if (!(await nomenclatureReady(db))) throw new ErrorCode('NOT_READY');
          return readMenuDishes(db, branch, input, new Date());
        }
        // «Акт реализации» (02.12, stage 3): `{realization: date}`, read only (realization.ts).
        if (isRealizationQuery(input)) return readRealization(db, branch, input, new Date());
        // «Склады списания по типам мест приготовления» (04.12, cloud 091): `{store:
        // 'place_rules'}` (store-place-rules.ts); `ready: false` before 091.
        if (isPlaceRulesQuery(input)) {
          if (!(await storeDocumentsReady(db))) throw new ErrorCode('NOT_READY');
          return readPlaceRules(db, branch, input);
        }
        // «Склад как в iiko» (03.12, stage 3, cloud 090): `{store: …}` (store-documents.ts).
        if (isStoreQuery(input)) return readStore(db, branch, input, new Date());
        return readNomenclature(db, branch, input, new Date());
      }
      // «Скорость кухни» (owner 27.11): read only, every role reads.
      if (view === 'kitchen-speed') return readKitchenSpeed(db, branch, input, new Date());
      // Back-office P1 «Касса» (bo-ui, pos-day.ts): only while BACKOFFICE_POS_DAY_ENABLED is on.
      if (view === 'pos-day' && this.options.posDayEnabled === true)
        return readPosDay(db, branch, input, new Date());
      // «Кассовые смены» (04.12, cash-shifts.ts): exactly while ops/pos-day is; every role reads,
      // the answer says whether this actor may accept (cash_shifts.accept and the 095 rights).
      if (view === 'cash-shifts' && this.options.posDayEnabled === true)
        return readCashShifts(db, branch, input, new Date(), {
          canAccept: can(actor.effective, CASH_SHIFTS_ACCEPT_PERMISSION),
        });
      // The order registry searched, sorted, paged and totalled on the server (audit F10).
      if (view === 'orders' && this.options.posDayEnabled === true)
        return readOrdersRegistry(db, branch, input, new Date());
      // Back-office P1 menu-stock links (stock P1) and the consumption queue (autoconsume).
      if (view === 'menu-links' && this.options.stockV2Enabled === true) {
        if (!(await stockP1Ready(db))) throw new ErrorCode('NOT_FOUND', 'STOCK_V2_DISABLED');
        return readMenuLinks(db, branch, input);
      }
      if (
        view === 'consumption' &&
        this.options.stockAutoconsumeEnabled === true &&
        this.options.stockV2Enabled === true
      ) {
        if (!(await autoconsumeAvailable(db, this.options))) throw new ErrorCode('NOT_READY');
        return readConsumption(db, branch, input, new Date());
      }
      // Back-office P1 manager shift (step 6): only while BACKOFFICE_MANAGER_SHIFTS_ENABLED is on.
      if (view === 'manager-shifts' && this.options.managerShiftsEnabled === true) {
        if (!(await managerShiftsAvailable(db, this.options))) throw new ErrorCode('NOT_READY');
        return readManagerShifts(db, branch, input, new Date(), this.options);
      }
      // «Сотрудники и ПИН из кабинета» (05.12, cloud 097, pos-staff-roster.ts): `{delivery:
      // 'status'}` rides the roster view (the gateway lists the views); every role reads it (only
      // whether a PIN is set, never PIN material), while the cloud roster is on; otherwise exactly
      // the 404 of an unknown view.
      if (view === 'staff-roster' && isStaffRosterStatusQuery(input)) {
        if (!this.staffRosterOn()) return fail('NOT_FOUND');
        if (!(await staffRosterReady(db))) throw new ErrorCode('NOT_READY');
        return readStaffRosterStatus(db, branch, input, {
          canEdit: can(actor.effective, STAFF_PIN_PERMISSION) && (await staffRosterWritable(db)),
          deliveryEnabled: true,
        });
      }
      // The roster of the cashier edge (step 6): the manager only (staff.positions).
      if (view === 'staff-roster' && this.options.staffPositionsEnabled === true) {
        requirePermission(actor.effective, 'staff.positions');
        parse(z.strictObject({}), input);
        return readStaffRoster(db, branch, new Date());
      }
      // Discounts (step 7): only while BACKOFFICE_DISCOUNTS_ENABLED is on; every role reads.
      if (view === 'discounts' && this.options.discountsEnabled === true) {
        if (!(await discountsAvailable(db, this.options))) throw new ErrorCode('NOT_READY');
        return readDiscounts(db, branch, input, new Date());
      }
      // Second wave (bo-ui2 step 2, supply.ts): suppliers with their prices and the supply
      // requests, only while BACKOFFICE_SUPPLY_ENABLED is on; every role reads.
      // Step 3 (supplier-import.ts): the price imports with their reports.
      if (
        (view === 'suppliers' || view === 'supply-requests' || view === 'supplier-imports') &&
        this.options.supplyEnabled === true
      ) {
        if (!(await supplyAvailable(db, this.options))) throw new ErrorCode('NOT_READY');
        return view === 'suppliers'
          ? readSuppliers(db, branch, input, new Date())
          : view === 'supplier-imports'
            ? readSupplierImports(db, branch, input, new Date())
            : readSupplyRequests(db, branch, input, new Date());
      }
      // Second wave (bo-ui2 step 5, staff-assignments.ts): the staff assignment of a business day
      // or of a window, only while BACKOFFICE_STAFF_ASSIGNMENT_ENABLED is on; every role reads.
      if (view === 'staff-assignments' && this.options.staffAssignmentEnabled === true) {
        if (!(await staffAssignmentAvailable(db, this.options))) throw new ErrorCode('NOT_READY');
        return readStaffAssignments(db, branch, input, new Date(), this.options);
      }
      if (view !== 'stock') return fail('NOT_FOUND');
      if (this.options.stockV2Enabled !== true || !(await stockV2Readable(db)))
        throw new ErrorCode('NOT_FOUND', 'STOCK_V2_DISABLED');
      const now = new Date();
      // Second wave (bo-ui2 step 4, stock-reports.ts): the balances and the reorder hint, only
      // while BACKOFFICE_STOCK_REPORTS_ENABLED is on; without it their query stays invalid.
      const reports = this.options.stockReportsEnabled === true;
      const asked =
        input !== null && typeof input === 'object'
          ? (input as Record<string, unknown>)['view']
          : null;
      if (reports && asked === 'balances')
        return readStockBalances(db, branch, input, this.options, now);
      if (reports && asked === 'reorder')
        return readStockReorder(db, branch, input, this.options, now);
      // Stock P1 (bo-ui): storno in the reports and the storno links of the documents.
      const answer = (await stockP1Ready(db))
        ? await readStockOpsP1(db, branch, input, now)
        : await readStockOps(db, branch, input, now);
      // The movement of the window gains its turnover per ingredient (opening, kinds, closing).
      if (!reports || answer.view !== 'movement') return answer;
      return {
        ...answer,
        turnover: await readStockTurnover(db, branch, {
          start: new Date(answer.period_start),
          end: new Date(answer.period_end),
        }),
        consumption: await stockConsumption(db, branch, this.options, now),
      };
    });
  }
  /** Stop list v2 (catalog names, edge versions, open commands); analysts may read it. */
  async stops(token: string, branch: string) {
    return transaction(this.pool, async (db) => {
      await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const actor = await this.scope(db, token, branch);
      // A designated shift manager may send stop commands (roles.ts); `role` stays the grant.
      return readStopList(
        db,
        this.options.rolesEnabled === true
          ? { ...actor, can_write_stops: can(actor.effective, 'stops.write') }
          : actor,
        branch,
        this.options,
      );
    });
  }
  /** Manager-only stop/unstop command for the cashier edge, behind BACKOFFICE_REMOTE_STOPS_ENABLED. */
  async requestStop(token: string, branch: string, input: unknown) {
    const request = parse(StopRequest, input);
    try {
      return await transaction(this.pool, async (db) => {
        const actor = await this.scope(db, token, branch, 'stops.write');
        return requestStopInTransaction(db, actor, branch, request, this.options);
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error) {
        if (error.code === '23505')
          throw new ErrorCode(
            'CONFLICT',
            'constraint' in error && error.constraint === 'cloud_stop_commands_open_idx'
              ? 'STOP_COMMAND_IN_PROGRESS'
              : undefined,
          );
        if (['23503', '23514'].includes(String(error.code))) throw new ErrorCode('INVALID_REQUEST');
        if (['40001', '40P01'].includes(String(error.code)))
          throw new ErrorCode('SERVICE_UNAVAILABLE');
      }
      throw error;
    }
  }
  async order(token: string, branch: string, id: string) {
    parse(z.uuid(), id);
    return transaction(this.pool, async (db) => {
      await this.scope(db, token, branch);
      const o = (
        await db.query(
          'SELECT id,snapshot,state,version::text,total_minor::text,created_at FROM commerce_orders WHERE id=$1 AND branch_id=$2',
          [id, branch],
        )
      ).rows[0];
      if (!o) {
        const reportsInstalled = (
          await db.query("SELECT 1 WHERE to_regclass('cloud_cashier_orders') IS NOT NULL")
        ).rowCount;
        const report = reportsInstalled
          ? (
              await db.query('SELECT * FROM cloud_cashier_orders WHERE id=$1 AND branch_id=$2', [
                id,
                branch,
              ])
            ).rows[0]
          : null;
        // Back-office P1 «Касса» (bo-ui): the cashier receipt (tenders, voids, refunds, Webkassa).
        const posDay = this.options.posDayEnabled === true;
        if (report) {
          const card = posDay ? await posOrderCard(db, branch, id, true) : null;
          return {
            order: {
              ...report.payload,
              id: report.id,
              created_at: report.created_at,
              observed_at: report.observed_at,
              snapshot: {
                lines: report.payload.lines.map((l: Record<string, unknown>) => ({
                  ...l,
                  name: l.name,
                })),
              },
              source: 'cashier_report',
              owner: 'edge_pos',
              channel: 'pos',
              // CR pos-4 section 2: a paid POS sale is paid; its receipt state is in pos_sale.
              payment_state:
                posDay && report.payload.execution_mode === 'pos_sale' ? 'captured' : 'not_started',
              fiscal_state:
                card?.pos_sale?.fiscal.find((f) => f.kind === 'sale')?.state ?? 'not_requested',
            },
            owner: 'edge_pos',
            source: 'cashier_report',
            captures: [],
            refunds: [],
            fiscal: [],
            events: [],
            capabilities: { can_cancel: false, can_refund: false },
            ...(card ?? {}),
          };
        }
        const pos = (
          await db.query(
            'SELECT p.order_id id,p.snapshot,p.state,p.version,p.total_minor::text,p.payment_state,p.fiscal_state,p.execution_mode,coalesce(k.state,p.fulfillment_state) kitchen_state,k.version kitchen_version,k.observed_at FROM pos_order_sync_projection p LEFT JOIN pos_kitchen_sync_projection k ON k.order_id=p.order_id AND k.branch_id=p.branch_id WHERE p.order_id=$1 AND p.branch_id=$2',
            [id, branch],
          )
        ).rows[0];
        if (!pos) return fail('NOT_FOUND');
        const events = (
          await db.query(
            `SELECT event_id,envelope->>'event_type' event_type,aggregate_version,received_at,'order_commercial' aggregate_type,envelope->'payload'->>'state' state,NULL::text task_state FROM pos_order_sync_inbox WHERE order_id=$1 AND branch_id=$2
           UNION ALL SELECT event_id,event_type,aggregate_version,received_at,'order_fulfillment' aggregate_type,envelope->'payload'->>'state' state,envelope->'payload'->>'taskState' task_state FROM pos_kitchen_sync_inbox WHERE order_id=$1 AND branch_id=$2
           ORDER BY received_at,event_id LIMIT 500`,
            [id, branch],
          )
        ).rows;
        return {
          order: pos,
          owner: 'edge',
          captures: [],
          refunds: [],
          fiscal: [],
          events,
          ...(posDay ? await posOrderCard(db, branch, id, Boolean(reportsInstalled)) : {}),
        };
      }
      const captures = (
        await db.query(
          // Flag off: the former query exactly (no provider account read). A capture is never
          // hidden by a missing account row (LEFT JOIN).
          this.options.tipTopPayRefundsEnabled === true
            ? `SELECT c.id,c.amount_minor::text,c.occurred_at,
               COALESCE(a.provider='tiptoppay',false) refund_adapter
               FROM commerce_captures c LEFT JOIN commerce_provider_accounts a ON a.id=c.account_id
               WHERE c.order_id=$1 ORDER BY c.occurred_at`
            : 'SELECT id,amount_minor::text,occurred_at FROM commerce_captures WHERE order_id=$1 ORDER BY occurred_at',
          [id],
        )
      ).rows.map(({ refund_adapter, ...capture }) =>
        // Present only for a TipTopPay payment with its refunds on (older readers unchanged).
        refund_adapter ? { ...capture, refund_adapter: true } : capture,
      );
      // A manual refund keeps its Kaspi Pay reference as the effect's operation id (manual:...).
      const refunds = (
        await db.query(
          `SELECT r.id,r.capture_id,r.amount_minor::text,r.state,r.reason,r.created_at,
           (SELECT string_agg(e.operation_id,', ' ORDER BY e.received_at) FROM commerce_refund_effects e WHERE e.refund_id=r.id) bank_reference
           FROM commerce_refunds r WHERE r.order_id=$1 ORDER BY r.created_at`,
          [id],
        )
      ).rows;
      const fiscal = (
        await db.query(
          'SELECT id,kind,amount_minor::text,state FROM commerce_fiscal_documents WHERE order_id=$1',
          [id],
        )
      ).rows;
      const events = (
        await db.query(
          'SELECT event_id,event_type,aggregate_version,received_at FROM cloud_fulfillment_inbox WHERE order_id=$1 ORDER BY aggregate_version,received_at LIMIT 500',
          [id],
        )
      ).rows;
      // Reconciliation signals, e.g. PAID_AFTER_RESTAURANT_CANCEL: the guest needs a refund.
      const issues = (
        await db.query(
          'SELECT code,created_at FROM commerce_reconciliation_issues WHERE order_id=$1 ORDER BY created_at,id LIMIT 50',
          [id],
        )
      ).rows;
      return {
        order: o,
        owner: 'cloud',
        captures,
        refunds,
        fiscal,
        events,
        issues,
        // Without a refund adapter the old "request refund" button would create a refund that
        // nothing ever executes; staff refund in Kaspi Pay and record it here instead.
        refund_capabilities: {
          adapter: this.options.refundAdapterEnabled === true,
          manual: this.options.manualRefundsEnabled === true,
        },
      };
    });
  }
  /** The capture or refund belongs to a TipTopPay account (its refunds go to the bank). */
  private async tipTopPayRefund(
    db: DatabaseClient | DatabasePool,
    table: 'commerce_captures' | 'commerce_refunds',
    id: unknown,
  ): Promise<boolean> {
    if (typeof id !== 'string') return false;
    return Boolean(
      (
        await db.query(
          `SELECT 1 FROM ${table} x JOIN commerce_provider_accounts a ON a.id=x.account_id
           WHERE x.id=$1::uuid AND a.provider='tiptoppay'`,
          [id],
        )
      ).rowCount,
    );
  }
  /**
   * A P1 command (stock-p1.ts, `stock_reverse`): parsed by its own schema and only while its flag
   * is on, so with the flag off it is exactly an unknown command (INVALID_REQUEST) and the shared
   * Command union stays the cloud lane's.
   */
  private p1Request(input: unknown): P1RequestInput | null {
    const o = this.options;
    if (
      !(
        o.stockV2Enabled === true ||
        o.managerShiftsEnabled === true ||
        o.staffPositionsEnabled === true ||
        o.discountsEnabled === true ||
        o.calculatorEnabled === true
      ) ||
      Request.safeParse(input).success
    )
      return null;
    const parsed = P1Request.safeParse(input);
    if (!parsed.success) return null;
    // Each P1 command exists only while its flags are on (P1_COMMAND_FLAGS).
    if (P1_COMMAND_FLAGS[parsed.data.command.type].some((flag) => o[flag] !== true)) return null;
    return parsed.data;
  }
  /**
   * A second-wave command (p2-commands.ts): parsed by its own schema and only while one of the
   * second-wave flags is on, so with all three off nothing is parsed here and every such command
   * is exactly an unknown command (INVALID_REQUEST), as in bo-ui.
   */
  private p2Request(input: unknown): P2RequestInput | null {
    const o = this.options;
    if (!(
      o.supplyEnabled === true ||
      o.stockReportsEnabled === true ||
      o.staffAssignmentEnabled === true
    ))
      return null;
    const parsed = P2Request.safeParse(input);
    if (!parsed.success) return null;
    if (P2_COMMAND_FLAGS[parsed.data.command.type].some((flag) => o[flag] !== true)) return null;
    return parsed.data;
  }
  /**
   * «Справочники кассы» in the cabinet (read, command, capability): with
   * BACKOFFICE_CALCULATOR_ENABLED (the view family of the nomenclature, like the stores of the
   * cooking places) or BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED. With both off nothing
   * changes: no key, the command is unknown, the read is the nomenclature's.
   */
  private registerSettingsOn() {
    return (
      this.options.calculatorEnabled === true ||
      this.options.registerSettingsDeliveryEnabled === true
    );
  }
  /**
   * «Справочники кассы» (register-settings.ts): a command of type register_settings_publish is
   * parsed by its own envelope while registerSettingsOn (it also needs cloud 092 and the write
   * rights, checked in the transaction); its lists are checked by the contract there.
   */
  private registerRequest(input: unknown): RegisterSettingsRequestInput | null {
    if (!this.registerSettingsOn()) return null;
    const command =
      input !== null && typeof input === 'object'
        ? (input as { command?: unknown }).command
        : undefined;
    if (
      command === null ||
      typeof command !== 'object' ||
      (command as { type?: unknown }).type !== 'register_settings_publish'
    )
      return null;
    return parse(RegisterSettingsRequest, input);
  }
  /**
   * «Кассовые смены и их приём» (cash-shifts.ts): a command of type cash_shift_accept is parsed by
   * its own envelope while BACKOFFICE_POS_DAY_ENABLED is on (it also needs cloud 095 and its write
   * rights, checked in the transaction). With the flag off it is an unknown command.
   */
  private cashShiftRequest(input: unknown): CashShiftRequestInput | null {
    if (this.options.posDayEnabled !== true) return null;
    const command =
      input !== null && typeof input === 'object'
        ? (input as { command?: unknown }).command
        : undefined;
    if (
      command === null ||
      typeof command !== 'object' ||
      (command as { type?: unknown }).type !== 'cash_shift_accept'
    )
      return null;
    return parse(CashShiftRequest, input);
  }
  /**
   * «Сотрудники и ПИН из кабинета» (05.12, cloud 097): BACKOFFICE_STAFF_ROSTER_ENABLED, and only
   * with the staff positions (the cashier access of a card is a position field).
   */
  private staffRosterOn() {
    return this.options.staffRosterEnabled === true && this.options.staffPositionsEnabled === true;
  }
  /**
   * staff_pin_set / staff_pin_clear (pos-staff-roster.ts): parsed by their own envelope while the
   * cloud roster is on (they also need cloud 097 and its write rights, checked in the
   * transaction). With the flag off they are unknown commands.
   */
  private staffPinRequest(input: unknown): StaffPinRequestInput | null {
    if (!this.staffRosterOn()) return null;
    const command =
      input !== null && typeof input === 'object'
        ? (input as { command?: unknown }).command
        : undefined;
    const type =
      command !== null && typeof command === 'object'
        ? (command as { type?: unknown }).type
        : undefined;
    if (!(STAFF_PIN_COMMANDS as readonly unknown[]).includes(type)) return null;
    return parse(StaffPinRequest, input);
  }
  /**
   * «Настройки точки» (branch-settings.ts, cloud 102): branch_settings_save is parsed by its own
   * envelope (no flag: it needs admin.settings and 102 with its rights, checked in the
   * transaction; the settings are checked there by their schema, with the path of the refusal).
   */
  private branchSettingsRequest(input: unknown): BranchSettingsRequestInput | null {
    const command =
      input !== null && typeof input === 'object'
        ? (input as { command?: unknown }).command
        : undefined;
    if (
      command === null ||
      typeof command !== 'object' ||
      (command as { type?: unknown }).type !== 'branch_settings_save'
    )
      return null;
    return parse(BranchSettingsRequest, input);
  }
  async command(token: string, branch: string, input: unknown) {
    const pinRequest = this.staffPinRequest(input);
    // The scrypt work of a new PIN runs before the command transaction (no lock held), and only
    // for an actor who may set PINs on this branch: a stranger never makes the server derive.
    let hashed: { salt: string; verifier: string } | null = null;
    if (pinRequest?.command.type === 'staff_pin_set') {
      await transaction(this.pool, (db) => this.scope(db, token, branch, STAFF_PIN_PERMISSION));
      hashed = await staffPinVerifier(pinRequest.command.pin);
    }
    const req:
      | z.infer<typeof Request>
      | P1RequestInput
      | P2RequestInput
      | RegisterSettingsRequestInput
      | CashShiftRequestInput
      | StaffPinRequestInput
      | BranchSettingsRequestInput =
      pinRequest ??
      this.branchSettingsRequest(input) ??
      this.registerRequest(input) ??
      this.cashShiftRequest(input) ??
      this.p1Request(input) ??
      this.p2Request(input) ??
      parse(Request, input);
    const manualRefund = req.command.type === 'manual_refund';
    const c0 = req.command;
    // A second-wave command checks every permission of its list (receive: supply.close and
    // stock.receipt); the first one is the scope check.
    const p2Permissions =
      c0.type in P2_COMMAND_PERMISSIONS
        ? P2_COMMAND_PERMISSIONS[c0.type as keyof typeof P2_COMMAND_PERMISSIONS]
        : null;
    const permission: BackofficeAnyPermission = p2Permissions
      ? p2Permissions[0]!
      : c0.type === 'register_settings_publish'
        ? REGISTER_SETTINGS_PERMISSION
        : c0.type === 'branch_settings_save'
          ? BRANCH_SETTINGS_PERMISSION
          : c0.type === 'cash_shift_accept'
            ? CASH_SHIFTS_ACCEPT_PERMISSION
            : c0.type === 'staff_pin_set' || c0.type === 'staff_pin_clear'
              ? STAFF_PIN_PERMISSION
              : c0.type in P1_COMMAND_PERMISSIONS
                ? P1_COMMAND_PERMISSIONS[c0.type as keyof typeof P1_COMMAND_PERMISSIONS]
                : commandPermission(
                    c0 as z.infer<typeof Request>['command'],
                    this.options.calculatorEnabled === true,
                  );
    try {
      return await transaction(this.pool, async (db) => {
        const actor = await this.scope(db, token, branch, permission);
        for (const extra of p2Permissions?.slice(1) ?? [])
          requirePermission(actor.effective, extra);
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          'bo:actor:' + actor.id + ':' + req.request_id,
        ]);
        // A PIN never reaches bo_commands, not even as a digest input (staffPinDigestInput).
        const hash = digest({ branch, ...(pinRequest ? staffPinDigestInput(pinRequest) : req) });
        const previous = (
          await db.query(
            'SELECT digest,result FROM bo_commands WHERE actor_id=$1 AND request_id=$2',
            [actor.id, req.request_id],
          )
        ).rows[0];
        if (previous) {
          if (previous.digest !== hash) return fail('CONFLICT');
          return previous.result;
        }
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          'bo:branch:' + branch,
        ]);
        const c = req.command;
        let result: unknown;
        let before: unknown = null;
        let entity: string | null;
        if (c.type === 'staff_assign' || c.type === 'staff_unassign') {
          // Staff assignment (staff-assignments.ts): the flag, the positions and the 076 rights.
          // A station outside the employee's positions also checks staff.assign_override.
          if (!(await staffAssignmentAvailable(db, this.options))) throw new ErrorCode('NOT_READY');
          const done = await staffAssignmentCommand(db, branch, actor.id, actor.effective, c);
          result = done.result;
          before = done.before;
          entity = done.entity;
        } else if (c.type === 'supplier_prices_import') {
          // The price import of scripts/supplier-prices-import.mjs (supplier-import.ts): one part
          // of a plan, only adding suppliers and prices; the flag, stock v2 and the 076 rights.
          if (!(await supplyAvailable(db, this.options))) throw new ErrorCode('NOT_READY');
          const done = await importSupplierPrices(db, branch, actor.id, c);
          result = done.result;
          entity = done.entity;
        } else if (
          c.type === 'supplier_save' ||
          c.type === 'supplier_price_save' ||
          c.type === 'supply_request_save' ||
          c.type === 'supply_request_submit' ||
          c.type === 'supply_request_cancel' ||
          c.type === 'supply_request_receive'
        ) {
          // Suppliers and supply requests (supply.ts): the flag, stock v2 and the 076 rights. A
          // received request posts its receipt with the stock command's own code, in this
          // transaction.
          if (!(await supplyAvailable(db, this.options))) throw new ErrorCode('NOT_READY');
          const done = await supplyCommand(
            db,
            branch,
            actor.id,
            req.reason,
            c,
            new Date(),
            (reference, lines, meta) =>
              this.stock(db, branch, actor, req.reason, 'receipt', reference, lines, {
                reason_code: null,
                meta,
              }),
          );
          result = done.result;
          before = done.before;
          entity = done.entity;
        } else if (c.type === 'stock_reverse') {
          // Stock P1 storno (stock-p1.ts): flag on, cloud075 and its rights, or not at all.
          if (!(await stockP1Ready(db))) throw new ErrorCode('NOT_READY', 'STOCK_V2_DISABLED');
          result = await reverseStockDocument(db, branch, actor.id, req.reason, c);
          entity = (result as { id: string }).id;
        } else if (c.type === 'menu_link_save' || c.type === 'menu_links_approve') {
          // Menu-stock links (consumption-store.ts): stock P1 or not at all.
          if (!(await stockP1Ready(db))) throw new ErrorCode('NOT_READY', 'STOCK_V2_DISABLED');
          result =
            c.type === 'menu_link_save'
              ? await saveMenuLink(db, branch, actor.id, c)
              : await approveMenuLinks(db, branch, actor.id, c);
          entity = null;
        } else if (
          c.type === 'stock_settings' ||
          c.type === 'consumption_retry' ||
          c.type === 'consumption_skip'
        ) {
          // Automatic consumption (consumption-store.ts): flag, stock P1 and the 075 rights.
          if (!(await autoconsumeAvailable(db, this.options))) throw new ErrorCode('NOT_READY');
          if (c.type === 'stock_settings') {
            result = await saveStockSettings(db, branch, actor.id, c);
            entity = null;
          } else {
            result =
              c.type === 'consumption_retry'
                ? await retryConsumption(db, branch, actor.id, c)
                : await skipConsumption(db, branch, actor.id, req.reason, c);
            entity = c.order_id;
          }
        } else if (
          c.type === 'manager_shift_open' ||
          c.type === 'manager_shift_save' ||
          c.type === 'manager_shift_close' ||
          c.type === 'manager_shift_template'
        ) {
          // Manager shift (manager-shifts-store.ts): the flag and the cloud075 rights.
          if (!(await managerShiftsAvailable(db, this.options))) throw new ErrorCode('NOT_READY');
          result = await managerShiftCommand(db, branch, actor.id, c, new Date(), this.options);
          entity = c.type === 'manager_shift_template' ? null : c.id;
        } else if (c.type === 'staff_positions_save') {
          // The branch list of positions (positions.ts).
          result = await saveStaffPositions(db, branch, actor.id, c);
          entity = null;
          // «Сотрудники и ПИН из кабинета» (cloud 097): a new roster version if the list changed it.
          if (this.staffRosterOn()) await syncStaffRoster(db, branch, actor.id);
        } else if (
          c.type === 'nomenclature_item_save' ||
          c.type === 'nomenclature_item_state' ||
          c.type === 'assembly_chart_save' ||
          c.type === 'assembly_chart_delete'
        ) {
          // «Номенклатура и техкарты» (nomenclature-edit.ts, owner 02.12.2026): the flag, the
          // 084 relations and the write rights of the owner tool; the past needs its own right.
          if (!(await nomenclatureReady(db)) || !(await nomenclatureWritable(db)))
            throw new ErrorCode('NOT_READY');
          const done = await nomenclatureCommand(db, branch, c, new Date(), (permission) =>
            can(actor.effective, permission, this.options.calculatorEnabled === true),
          );
          result = done.result;
          before = done.before;
          entity = done.entity;
        } else if (
          c.type === 'menu_dish_link_save' ||
          c.type === 'menu_dish_links_confirm' ||
          c.type === 'menu_dish_draft_link'
        ) {
          // «Единое меню» (menu-dishes.ts): 084 and 086 with their write rights.
          if (
            !(await nomenclatureReady(db)) ||
            !(await menuDishesReady(db)) ||
            !(await menuDishesWritable(db))
          )
            throw new ErrorCode('NOT_READY');
          const done = await menuDishCommand(db, branch, actor.id, c, new Date());
          result = done.result;
          before = done.before;
          entity = done.entity;
        } else if (c.type === 'store_document_save' || c.type === 'store_document_state') {
          // «Склад как в iiko» (store-documents.ts, owner 03.12.2026): 084 and 090 with the write
          // rights of the owner tool; a document dated before today needs its own right.
          if (!(await storeDocumentsReady(db)) || !(await storeDocumentsWritable(db)))
            throw new ErrorCode('NOT_READY');
          const done = await storeDocumentCommand(
            db,
            branch,
            actor.id,
            c,
            new Date(),
            (permission) =>
              can(actor.effective, permission, this.options.calculatorEnabled === true),
          );
          result = done.result;
          before = done.before;
          entity = done.entity;
        } else if (c.type === 'store_sales_act_post') {
          // «Акт реализации» posted to the stock (store-sales-acts.ts, owner 03.12.2026): 084, 086
          // and 090 with the write rights; a day before today needs store_docs.write_past, a day
          // after today is refused. The nightly worker posts the same act as the system.
          if (!(await salesActsReady(db))) throw new ErrorCode('NOT_READY');
          const now = new Date();
          if (
            c.day < almatyDay(now) &&
            !can(actor.effective, 'store_docs.write_past', this.options.calculatorEnabled === true)
          )
            throw new ErrorCode('FORBIDDEN', 'STORE_PAST_DATE');
          before = await salesActsBefore(db, branch, c.day);
          const done = await postSalesActs(db, branch, c.day, now, actor.id);
          result = done;
          // The audit names the first act of realization of the day (else its first document).
          entity =
            done.documents.find((d) => d.document_type === 'sales')?.id ??
            done.documents[0]?.id ??
            null;
        } else if (c.type === 'register_settings_publish') {
          // «Справочники кассы» (register-settings.ts, owner 04.12.2026): 092 with the write
          // rights; the right register.settings (the manager). The same set is a no-op.
          if (!(await registerSettingsReady(db)) || !(await registerSettingsWritable(db)))
            throw new ErrorCode('NOT_READY');
          // «Скидки на кассе» (cloud 094): the active discounts go into the version while the
          // discount editor is available.
          const done = await publishRegisterSettings(db, branch, actor.id, c, {
            discounts: await discountsAvailable(db, this.options),
          });
          result = done.result;
          before = done.before;
          entity = done.entity;
        } else if (c.type === 'branch_settings_save') {
          // «Настройки точки» (branch-settings.ts, owner 05.12.2026): 102 with its rights; the
          // right admin.settings («Владелец»). The same settings are a no-op; new receipt texts
          // publish a register settings version (schema 4) in this transaction.
          if (!(await branchSettingsWritable(db))) throw new ErrorCode('NOT_READY');
          const done = await saveBranchSettings(db, branch, actor.organization_id, actor.id, {
            request_id: req.request_id,
            reason: req.reason,
            command: c,
          });
          result = done.result;
          before = done.before;
          entity = done.entity;
        } else if (c.type === 'cash_shift_accept') {
          // «Кассовые смены и их приём» (cash-shifts.ts, owner 04.12.2026): the Z reports of
          // cloud 073 and the 095 write rights; the right cash_shifts.accept (the manager, the
          // shift manager). Once per shift; the comment explains a discrepancy.
          if (!(await posDayReadable(db)) || !(await cashShiftsWritable(db)))
            throw new ErrorCode('NOT_READY');
          const done = await acceptCashShift(
            db,
            branch,
            actor.id,
            c,
            await cashierReportsReadable(db),
          );
          result = done.result;
          entity = done.entity;
        } else if (c.type === 'staff_pin_set' || c.type === 'staff_pin_clear') {
          // «Сотрудники и ПИН из кабинета» (pos-staff-roster.ts, owner 05.12.2026): 097 with its
          // write rights; the right staff.pin (the manager). The answer, the audit row and
          // bo_commands say only whether a PIN is set, never the PIN or its hash.
          if (!(await staffRosterReady(db)) || !(await staffRosterWritable(db)))
            throw new ErrorCode('NOT_READY');
          const done = await staffPinCommand(db, branch, actor.id, c, hashed);
          result = done.result;
          before = done.before;
          entity = done.entity;
        } else if (c.type === 'store_place_rules_save') {
          // «Склады списания по типам мест приготовления» (store-place-rules.ts, owner 04.12.2026):
          // 090 and 091 with their write rights; the right stock.settings (the manager).
          if (
            !(await storeDocumentsReady(db)) ||
            !(await storeDocumentsWritable(db)) ||
            !(await placeRulesReady(db)) ||
            !(await placeRulesWritable(db))
          )
            throw new ErrorCode('NOT_READY');
          const done = await savePlaceRules(db, branch, actor.id, c);
          result = done.result;
          before = done.before;
          entity = done.entity;
        } else if (c.type === 'discount_save' || c.type === 'discount_state') {
          // Discount editor (discounts.ts): the flag, the cloud075 rights and cloud 094. «Скидки на
          // кассе»: a command that changes the active discounts (switched on, off, archived, or an
          // active discount edited back to draft) publishes a new register settings version in
          // this transaction when the branch has one (register-settings.ts); the answer then
          // carries it as `register_settings`.
          if (!(await discountsAvailable(db, this.options))) throw new ErrorCode('NOT_READY');
          const done = await discountCommand(db, branch, actor.id, c, new Date());
          const changed =
            done.result.revision !== done.before?.revision &&
            (done.before?.state === 'active' || done.result.state === 'active');
          const published = changed
            ? await publishRegisterSettingsDiscounts(db, branch, actor.id)
            : null;
          result = published ? { ...done.result, register_settings: published } : done.result;
          before = done.before;
          entity = c.id;
        } else if (c.type === 'save') {
          // Manager shift on (step 6): the old journal is read only.
          if (
            c.kind === 'shift' &&
            this.options.managerShiftsEnabled === true &&
            (await managerShiftsAvailable(db, this.options))
          )
            throw new ErrorCode('NOT_READY', 'LEGACY_JOURNAL_READ_ONLY');
          // Stock P1: an ingredient may carry its quick waste tile; otherwise the strict schema.
          // A recipe may carry its stock_policy (explode, stock) for the automatic consumption.
          const p1Record =
            (c.kind === 'ingredient' || c.kind === 'recipe') &&
            this.options.stockV2Enabled === true &&
            (await stockP1Ready(db));
          // Staff positions (step 6): an employee card may carry its position fields.
          const positions = c.kind === 'employee' && this.options.staffPositionsEnabled === true;
          // Review BOUI-R3: while stock P1 is not available an ingredient or a recipe keeps its
          // P1 fields (the employee pattern): sent back unchanged they are not refused, left out
          // they are not wiped.
          // Second wave (bo-ui2 step 4, stock-reports.ts): an ingredient may carry supply_kind
          // (supply) and meat (stock reports) while their flag is on; otherwise it keeps them the
          // same way, so with the flags off a bo-ui card is saved exactly as before.
          const p2 = c.kind === 'ingredient' ? ingredientP2Keys(this.options) : { on: [], off: [] };
          const keptKeys: readonly string[] = [
            ...((c.kind === 'ingredient' || c.kind === 'recipe') && !p1Record
              ? STOCK_P1_RECORD_KEYS[c.kind]
              : []),
            ...p2.off,
          ];
          const keptP1 = keptKeys.length ? keptKeys : null;
          const sentP1 =
            keptP1 !== null &&
            typeof c.payload === 'object' &&
            c.payload !== null &&
            keptP1.some((k) => k in (c.payload as Record<string, unknown>));
          const lockOld = async () =>
            (
              await db.query<Row>(
                'SELECT * FROM bo_records WHERE branch_id=$1 AND kind=$2 AND id=$3 FOR UPDATE',
                [branch, c.kind, c.id],
              )
            ).rows[0];
          // An employee card, and a stock card that names P1 fields while stock P1 is off, is
          // read before the payload check (its kept fields); every other record after it.
          let old = c.kind === 'employee' || sentP1 ? await lockOld() : undefined;
          const parsed = parse(
            (c.kind === 'ingredient'
              ? withIngredientP2(p1Record ? IngredientP1 : Schemas.ingredient, p2.on)
              : p1Record
                ? RecipeP1
                : positions
                  ? EmployeeP1
                  : Schemas[c.kind]) as z.ZodType<Record<string, unknown>>,
            // A card that already has position fields keeps them with the flag off: a cabinet
            // that sends them back unchanged is not refused (positions.ts).
            c.kind === 'employee' && !positions
              ? stripKeptPositions(c.payload, old?.payload)
              : sentP1
                ? stripKeptFields(c.payload, old?.payload, keptP1)
                : c.payload,
          );
          if (c.kind !== 'employee' && !sentP1) old = await lockOld();
          // stock_policy belongs to a production recipe only: a menu recipe is pinned into the
          // immutable order snapshots (cloud017), which the cloud lane parses strictly.
          if (
            p1Record &&
            c.kind === 'recipe' &&
            'stock_policy' in parsed &&
            parsed['output_ingredient_id'] === null
          )
            fail('INVALID_REQUEST');
          if ((old?.revision ?? 0) !== c.expected_revision) return fail('CONFLICT');
          if (positions && EMPLOYEE_P1_KEYS.some((k) => k in parsed)) {
            requirePermission(actor.effective, 'staff.positions');
            assertEmployeePositions(
              (await readStaffPositions(db, branch)).positions,
              parsed,
              old?.payload ?? null,
            );
          }
          const payload =
            c.kind === 'employee'
              ? keepEmployeePositions(parsed, old?.payload)
              : keptP1
                ? keepStoredFields(parsed, old?.payload, keptP1)
                : parsed;
          before = old?.payload ?? null;
          entity = c.id;
          await this.validateRecord(db, branch, c.kind, payload, old);
          result = (
            await db.query(
              'INSERT INTO bo_records(id,branch_id,organization_id,kind,revision,payload) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(branch_id,kind,id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload,updated_at=clock_timestamp() RETURNING id,kind,revision,payload,updated_at',
              [c.id, branch, actor.organization_id, c.kind, c.expected_revision + 1, payload],
            )
          ).rows[0];
          if (c.kind === 'ingredient')
            await db.query(
              'INSERT INTO bo_stock_balances(branch_id,ingredient_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
              [branch, c.id],
            );
          // «Сотрудники и ПИН из кабинета» (cloud 097): a card whose name, cashier access or
          // working status changed the roster makes a new roster version in this transaction.
          if (c.kind === 'employee' && this.staffRosterOn())
            await syncStaffRoster(db, branch, actor.id);
        } else if (c.type === 'publish') {
          const row = (
            await db.query<Row>(
              'SELECT * FROM bo_records WHERE branch_id=$1 AND kind=$2 AND id=$3',
              [branch, c.kind, c.id],
            )
          ).rows[0];
          if (!row) return fail('NOT_FOUND');
          if (row.revision !== c.expected_revision) return fail('CONFLICT');
          if (c.kind === 'promo' && row.payload['status'] === 'draft') return fail('NOT_READY');
          entity = c.id;
          const publication = randomUUID();
          result = (
            await db.query(
              'INSERT INTO bo_publications(id,branch_id,organization_id,record_id,kind,revision,payload,actor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(branch_id,kind,record_id,revision) DO NOTHING RETURNING id,revision,published_at',
              [
                publication,
                branch,
                actor.organization_id,
                c.id,
                c.kind,
                c.expected_revision,
                row.payload,
                actor.id,
              ],
            )
          ).rows[0];
          if (!result) return fail('CONFLICT');
          await db.query(
            'INSERT INTO bo_delivery_outbox(id,branch_id,kind,payload) VALUES($1,$2,$3,$4)',
            [publication, branch, c.kind, row.payload],
          );
          // The new station revision reaches the cashier edge as the next plan version.
          if (c.kind === 'station' && this.options.stationPlanDeliveryEnabled) {
            const plan = await createStationPlanInTransaction(db, {
              branch,
              organization: actor.organization_id,
              actor: actor.id,
              publication,
              reuse: false,
            });
            result = {
              ...(result as Record<string, unknown>),
              station_plan: { id: plan.id, version: plan.version },
            };
          }
        } else if (c.type === 'deliver_station_plan') {
          if (!this.options.stationPlanDeliveryEnabled)
            throw new ErrorCode('NOT_READY', 'STATION_PLAN_DELIVERY_DISABLED');
          const plan = await createStationPlanInTransaction(db, {
            branch,
            organization: actor.organization_id,
            actor: actor.id,
            publication: null,
            reuse: true,
          });
          entity = plan.id;
          result = { station_plan: plan };
        } else if (c.type === 'stock') {
          // Stock v2 (CC-6): the flag and cloud074 decide whether reason_code/meta are accepted.
          const v2 = this.options.stockV2Enabled === true && (await stockV2Writable(db));
          assertStockV2(c, v2);
          result = await this.stock(db, branch, actor, req.reason, c.kind, c.reference, c.lines, {
            reason_code: c.reason_code ?? null,
            meta: c.meta ?? null,
          });
          entity = (result as { id: string }).id;
          // Stock P1: a count is the physical truth of its ingredients from now on (counted_at).
          if (c.kind === 'count' && v2 && (await stockP1Ready(db)))
            await markCounted(
              db,
              branch,
              entity,
              c.lines.map((line) => line.ingredient_id),
            );
        } else if (c.type === 'produce' || c.type === 'consume') {
          // A branch that writes off automatically (dry_run or on) takes no manual consume.
          if (c.type === 'consume') await assertManualConsume(db, branch, this.options);
          // Stock P1: a recipe marked «раскладывать при продаже» is never produced to stock.
          const policy =
            c.type === 'produce' &&
            this.options.stockV2Enabled === true &&
            (await stockP1Ready(db));
          result = await this.production(db, branch, actor, req.reason, c, policy);
          entity = (result as { id: string }).id;
        } else if (c.type === 'revoke_device') {
          const d = (
            await db.query(
              'SELECT id,kind,name,status FROM devices WHERE id=$1 AND branch_id=$2 FOR UPDATE',
              [c.id, branch],
            )
          ).rows[0];
          if (!d) return fail('NOT_FOUND');
          assertDeviceRevocation(d, c.confirm_name);
          const registryExists = (
            await db.query("SELECT to_regclass('device_terminal_registry') IS NOT NULL AS present")
          ).rows[0]?.present;
          if (
            registryExists &&
            (await db.query('SELECT 1 FROM device_terminal_registry WHERE device_id=$1', [c.id]))
              .rowCount
          )
            throw new ErrorCode('CONFLICT', 'DEVICE_REVOKE_REQUIRES_EDGE_ACK');
          before = d;
          entity = c.id;
          await db.query("UPDATE devices SET status='revoked' WHERE id=$1", [c.id]);
          result = { id: c.id, status: 'revoked' };
        } else {
          entity = c.id;
          const o = (
            await db.query(
              'SELECT id,version FROM commerce_orders WHERE id=$1 AND branch_id=$2 FOR UPDATE',
              [c.id, branch],
            )
          ).rows[0];
          if (!o) return fail('NOT_FOUND');
          const scope = {
            organizationId: actor.organization_id,
            branchId: branch,
            principalId: actor.id,
            role: 'manager' as const,
          };
          const commerce = new CommerceRepository(this.pool);
          if (c.type === 'cancel_order') {
            if (Number(o.version) !== c.expected_version) return fail('CONFLICT');
            result = await commerce.requestUnpaidCancellation(
              scope,
              req.request_id,
              { orderId: c.id, reason: req.reason },
              db,
            );
          } else if (c.type === 'manual_refund') {
            if (!this.options.manualRefundsEnabled)
              throw new ErrorCode('NOT_READY', 'MANUAL_REFUNDS_DISABLED');
            result = await commerce.registerManualRefund(
              scope,
              req.request_id,
              {
                orderId: c.id,
                captureId: c.capture_id,
                amountMinor: c.amount_minor,
                bankReference: c.bank_reference,
                reason: req.reason,
                ...(c.refund_id ? { refundId: c.refund_id } : {}),
                ...(c.items
                  ? {
                      items: c.items.map((item) => ({
                        lineId: item.line_id,
                        quantity: item.quantity,
                      })),
                    }
                  : {}),
              },
              db,
            );
          } else if (c.type === 'withdraw_refund') {
            // With an adapter a pending request may already be at the bank: never withdraw it.
            if (!this.options.manualRefundsEnabled || this.options.refundAdapterEnabled)
              throw new ErrorCode('NOT_READY', 'MANUAL_REFUNDS_DISABLED');
            if (await this.tipTopPayRefund(db, 'commerce_refunds', c.refund_id))
              throw new ErrorCode('NOT_READY', 'MANUAL_REFUNDS_DISABLED');
            result = await commerce.withdrawRefundRequest(
              scope,
              req.request_id,
              { orderId: c.id, refundId: c.refund_id, reason: req.reason },
              db,
            );
          } else {
            // No adapter executes refund.submit_requested: such a refund would stay pending forever.
            // TipTopPay payments have one (tiptoppay-worker.ts) once its refunds are switched on.
            if (
              !this.options.refundAdapterEnabled &&
              !(
                this.options.tipTopPayRefundsEnabled === true &&
                (await this.tipTopPayRefund(db, 'commerce_captures', c.capture_id))
              )
            )
              throw new ErrorCode('NOT_READY', 'REFUND_ADAPTER_NOT_CONFIGURED');
            result = await commerce.requestRefund(
              scope,
              req.request_id,
              {
                orderId: c.id,
                captureId: c.capture_id,
                ...(c.items
                  ? {
                      items: c.items.map((item) => ({
                        lineId: item.line_id,
                        quantity: item.quantity,
                      })),
                    }
                  : {}),
                amountMinor: c.amount_minor,
                reason: req.reason,
                fulfillmentPolicy: 'manager_reviewed',
              },
              db,
            );
          }
        }
        await db.query(
          'INSERT INTO bo_audit(id,branch_id,organization_id,actor_id,request_id,action,entity_id,reason,before_value,after_value) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
          [
            randomUUID(),
            branch,
            actor.organization_id,
            actor.id,
            req.request_id,
            c.type + ('kind' in c ? ':' + c.kind : ''),
            entity,
            req.reason,
            before,
            result,
          ],
        );
        await db.query(
          'INSERT INTO bo_commands(actor_id,request_id,branch_id,digest,result) VALUES($1,$2,$3,$4,$5)',
          [actor.id, req.request_id, branch, hash, result],
        );
        return result;
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error) {
        if (error.code === '23505') throw new ErrorCode('CONFLICT');
        if (['23503', '23514'].includes(String(error.code))) throw new ErrorCode('INVALID_REQUEST');
        if (['40001', '40P01'].includes(String(error.code)))
          throw new ErrorCode('SERVICE_UNAVAILABLE');
      }
      if (error instanceof CommerceError && manualRefund) {
        if (error.code === 'REFUND_LIMIT')
          throw new ErrorCode('CONFLICT', 'REFUND_EXCEEDS_PAYMENT');
        if (error.code === 'CONFLICT')
          throw new ErrorCode('CONFLICT', 'REFUND_REFERENCE_ALREADY_USED');
      }
      if (error instanceof CommerceError)
        throw new ErrorCode(
          error.code === 'INVALID'
            ? 'INVALID_REQUEST'
            : error.code === 'NOT_READY' ||
                error.code === 'RESTAURANT_CLOSED' ||
                error.code === 'CATALOG_UPGRADE_REQUIRED'
              ? 'NOT_READY'
              : error.code === 'REFUND_LIMIT'
                ? 'CONFLICT'
                : error.code === 'EXPIRED'
                  ? 'CONFLICT'
                  : error.code,
        );
      throw error;
    }
  }
  private async validateRecord(
    db: DatabaseClient,
    branch: string,
    kind: Kind,
    payload: Record<string, unknown>,
    old?: Row,
  ) {
    const exists = async (k: Kind, id: string) =>
      Boolean(
        (
          await db.query(
            "SELECT 1 FROM bo_records WHERE branch_id=$1 AND kind=$2 AND id=$3 AND payload->>'deleted' IS DISTINCT FROM 'true'",
            [branch, k, id],
          )
        ).rowCount,
      );
    if (kind === 'employee' && (payload['deleted'] || old?.payload['deleted'])) fail('CONFLICT');
    if (kind === 'game' && old && payload['template'] !== old.payload['template']) fail('CONFLICT');
    if (kind === 'game') {
      // One record per game is the unique index bo_game_template_idx (cloud017).
      const cover = payload['cover'] as { asset_id: string; sha256: string } | undefined;
      // The cover is an uploaded photo of this organisation (catalog_assets, the menu store).
      if (
        cover &&
        !(
          await db.query(
            `SELECT 1 FROM catalog_assets a JOIN catalog_asset_variants v ON v.asset_id=a.id AND v.variant='card'
             JOIN branches b ON b.organization_id=a.organization_id
             WHERE b.id=$1 AND a.id=$2 AND v.sha256=$3`,
            [branch, cover.asset_id, cover.sha256],
          )
        ).rowCount
      )
        fail('INVALID_REQUEST');
    }
    if (kind === 'ingredient' && old && payload['unit'] !== old.payload['unit']) fail('CONFLICT');
    if (kind === 'recipe') {
      // RecipeP1 = Recipe plus the optional stock_policy (accepted only under stock P1).
      const p = parse(RecipeP1, payload);
      for (const l of p.lines)
        if (!(await exists('ingredient', l.ingredient_id))) fail('INVALID_REQUEST');
      if (p.output_ingredient_id && !(await exists('ingredient', p.output_ingredient_id)))
        fail('INVALID_REQUEST');
      if (p.lines.some((l) => l.ingredient_id === p.output_ingredient_id)) fail('INVALID_REQUEST');
      const catalog = (
        await db.query(
          'SELECT v.payload FROM catalog_branch_heads h JOIN catalog_draft_versions v ON v.branch_id=h.branch_id AND v.revision=h.draft_revision WHERE h.branch_id=$1',
          [branch],
        )
      ).rows[0];
      if (
        !p.output_ingredient_id &&
        !catalog?.payload.products.some((v: { id: string }) => v.id === p.product_id)
      )
        fail('INVALID_REQUEST');
    }
    if (kind === 'shift') {
      const p = parse(Schemas.shift, payload),
        previous = old ? parse(Schemas.shift, old.payload) : null;
      if (!(await exists('employee', p.employee_id))) fail('INVALID_REQUEST');
      if (p.closed_at && Date.parse(p.closed_at) < Date.parse(p.opened_at)) fail('INVALID_REQUEST');
      if (Boolean(p.closed_at) !== (p.closing_cash_minor !== null)) fail('INVALID_REQUEST');
      if (
        previous &&
        (previous.closed_at ||
          p.opened_at !== previous.opened_at ||
          p.employee_id !== previous.employee_id ||
          p.opening_cash_minor !== previous.opening_cash_minor)
      )
        fail('CONFLICT');
      if (
        !old &&
        (
          await db.query(
            "SELECT 1 FROM bo_records WHERE branch_id=$1 AND kind='shift' AND payload->>'closed_at' IS NULL",
            [branch],
          )
        ).rowCount
      )
        fail('CONFLICT');
    }
    if (kind === 'ticket') {
      const p = parse(Schemas.ticket, payload);
      if (p.assignee_id && !(await exists('employee', p.assignee_id))) fail('INVALID_REQUEST');
    }
    if (kind === 'ticket' || kind === 'review') {
      if (old?.payload.source === 'mobile_test') {
        for (const field of [
          'source',
          'order_id',
          ...(kind === 'review' ? ['stars', 'text'] : ['description']),
        ]) {
          if (payload[field] !== old.payload[field]) fail('CONFLICT');
        }
      }

      const p = kind === 'ticket' ? parse(Schemas.ticket, payload) : parse(Schemas.review, payload);
      if (
        p.order_id &&
        !(
          await db.query(
            'SELECT 1 FROM commerce_orders WHERE id=$1 AND branch_id=$2 UNION ALL SELECT 1 FROM pos_order_sync_projection WHERE order_id=$1 AND branch_id=$2 UNION ALL SELECT 1 FROM test_orders WHERE id=$1 AND branch_id=$2',
            [p.order_id, branch],
          )
        ).rowCount
      )
        fail('INVALID_REQUEST');
    }
    if (kind === 'station') {
      const p = parse(Schemas.station, payload);
      // The cashier kitchen has only prep and assembly stations to bind to.
      if (p.edge_station_id && !['prep', 'assembly'].includes(p.role)) fail('INVALID_REQUEST');
      if (
        p.device_id &&
        !(
          await db.query(
            "SELECT 1 FROM devices WHERE id=$1 AND branch_id=$2 AND kind IN ('kitchen','display') AND status<>'revoked'",
            [p.device_id, branch],
          )
        ).rowCount
      )
        fail('INVALID_REQUEST');
    }
  }

  private async stock(
    db: DatabaseClient,
    branch: string,
    actor: Actor,
    reason: string,
    kind: 'receipt' | 'waste' | 'count',
    reference: string,
    lines: {
      ingredient_id: string;
      quantity: string;
      value_minor: string;
      expected_revision: number;
    }[],
    v2: { reason_code: string | null; meta: Record<string, unknown> | null },
  ) {
    const id = randomUUID();
    // A v1 document is written with exactly the pre-074 statement (works with or without 074).
    if (v2.reason_code === null && v2.meta === null)
      await db.query(
        'INSERT INTO bo_stock_documents(id,branch_id,actor_id,kind,reference,reason) VALUES($1,$2,$3,$4,$5,$6)',
        [id, branch, actor.id, kind, reference, reason],
      );
    else
      await db.query(
        'INSERT INTO bo_stock_documents(id,branch_id,actor_id,kind,reference,reason,reason_code,meta) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        [id, branch, actor.id, kind, reference, reason, v2.reason_code, v2.meta],
      );
    for (const line of lines) {
      const b = (
        await db.query(
          'SELECT quantity::text,value_minor::text,revision FROM bo_stock_balances WHERE branch_id=$1 AND ingredient_id=$2 FOR UPDATE',
          [branch, line.ingredient_id],
        )
      ).rows[0];
      if (!b) return fail('INVALID_REQUEST');
      if (b.revision !== line.expected_revision) return fail('CONFLICT');
      const e = stockEffect(kind, b, line);
      await this.movement(db, id, branch, line.ingredient_id, e);
    }
    return { id, kind, reference };
  }
  private async movement(
    db: DatabaseClient,
    id: string,
    branch: string,
    ingredient: string,
    e: ReturnType<typeof stockEffect>,
  ) {
    await db.query(
      'UPDATE bo_stock_balances SET quantity=$3,value_minor=$4,revision=revision+1 WHERE branch_id=$1 AND ingredient_id=$2',
      [branch, ingredient, e.quantity, e.value_minor],
    );
    await db.query(
      'INSERT INTO bo_stock_movements(document_id,branch_id,ingredient_id,quantity_delta,value_delta_minor,balance_after,value_after_minor) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [id, branch, ingredient, e.quantity_delta, e.value_delta_minor, e.quantity, e.value_minor],
    );
  }
  private async production(
    db: DatabaseClient,
    branch: string,
    actor: Actor,
    reason: string,
    c: Extract<z.infer<typeof Request>['command'], { type: 'produce' | 'consume' }>,
    /**
     * Stock P1 (step 8): refuse a recipe whose stock_policy is explicitly 'explode'. Its output
     * is laid out into raw ingredients at every sale, so a produced batch would write the raw
     * ingredients off twice and keep the output in stock forever. A recipe without a policy
     * whose output an approved menu link writes off at the sale is refused too (review BOUI-R1:
     * the chef chooses first). Any other recipe without a policy: the cloud lane rule stands.
     */
    policy = false,
  ) {
    const needs = new Map<string, bigint>();
    let output: { id: string; quantity: bigint } | null = null;
    let snapshot: unknown;
    const add = (recipe: z.infer<typeof Recipe>, multiplier: bigint) => {
      for (const l of recipe.lines)
        needs.set(
          l.ingredient_id,
          (needs.get(l.ingredient_id) ?? 0n) + BigInt(l.quantity) * multiplier,
        );
    };
    if (c.type === 'produce') {
      const r = (
        await db.query<Row>(
          "SELECT * FROM bo_records WHERE branch_id=$1 AND kind='recipe' AND id=$2",
          [branch, c.recipe_id],
        )
      ).rows[0];
      if (!r) return fail('NOT_FOUND');
      if (r.revision !== c.recipe_revision) return fail('CONFLICT');
      const recipe = parse(RecipeP1, r.payload);
      if (!recipe.output_ingredient_id) return fail('INVALID_REQUEST');
      if (policy && recipe.stock_policy === 'explode')
        throw new ErrorCode('INVALID_REQUEST', 'RECIPE_POLICY_EXPLODE');
      if (
        policy &&
        recipe.stock_policy === undefined &&
        (await linkedOutputs(db, branch)).has(recipe.output_ingredient_id)
      )
        throw new ErrorCode('INVALID_REQUEST', 'RECIPE_POLICY_UNSET');
      snapshot = r;
      add(recipe, BigInt(c.batches));
      output = {
        id: recipe.output_ingredient_id,
        quantity: BigInt(recipe.yield_quantity) * BigInt(c.batches),
      };
    } else {
      const row = (
        await db.query(
          'SELECT r.snapshot,f.state FROM bo_order_recipes r JOIN cloud_fulfillment_projection f ON f.order_id=r.order_id WHERE r.order_id=$1 AND r.branch_id=$2',
          [c.order_id, branch],
        )
      ).rows[0];
      if (!row || !['in_production', 'ready', 'handed_over'].includes(row.state))
        return fail('NOT_READY');
      if (
        (
          await db.query(
            "SELECT 1 FROM bo_stock_documents WHERE order_id=$1 AND kind='consumption'",
            [c.order_id],
          )
        ).rowCount
      )
        return fail('CONFLICT');
      snapshot = row.snapshot;
      for (const line of row.snapshot) {
        if (!line.recipe) return fail('NOT_READY');
        // Variant and combo norms require a dedicated recipe; never silently use base norms.
        const details = line.selected_details;
        if (
          details &&
          (details.kind === 'combo' || details.modifiers?.length || details.components?.length)
        )
          return fail('NOT_READY');
        add(parse(RecipeP1, line.recipe), BigInt(line.quantity));
      }
      if (needs.size === 0) return fail('NOT_READY');
    }
    const id = randomUUID();
    await db.query(
      'INSERT INTO bo_stock_documents(id,branch_id,actor_id,kind,reference,reason,order_id,recipe_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [
        id,
        branch,
        actor.id,
        c.type === 'produce' ? 'production' : 'consumption',
        c.type === 'produce' ? c.reference : c.order_id,
        reason,
        c.type === 'consume' ? c.order_id : null,
        JSON.stringify(snapshot),
      ],
    );
    let cost = 0n;
    for (const [ingredient, quantity] of needs) {
      const b = (
        await db.query(
          'SELECT quantity::text,value_minor::text,revision FROM bo_stock_balances WHERE branch_id=$1 AND ingredient_id=$2 FOR UPDATE',
          [branch, ingredient],
        )
      ).rows[0];
      if (!b || b.revision !== c.expected_balances[ingredient]) return fail('CONFLICT');
      const e = stockEffect('waste', b, { quantity: quantity.toString(), value_minor: '0' });
      cost -= BigInt(e.value_delta_minor);
      await this.movement(db, id, branch, ingredient, e);
    }
    if (output) {
      const b = (
        await db.query(
          'SELECT quantity::text,value_minor::text,revision FROM bo_stock_balances WHERE branch_id=$1 AND ingredient_id=$2 FOR UPDATE',
          [branch, output.id],
        )
      ).rows[0];
      if (!b || b.revision !== c.expected_balances[output.id]) return fail('CONFLICT');
      await this.movement(
        db,
        id,
        branch,
        output.id,
        stockEffect('receipt', b, {
          quantity: output.quantity.toString(),
          value_minor: cost.toString(),
        }),
      );
    }
    return { id, kind: c.type === 'produce' ? 'production' : 'consumption' };
  }
}
