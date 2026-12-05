import { z } from 'zod';
import { transaction, type DatabaseClient, type DatabasePool } from '@pickchick/database';
import type { UserRoleGrant } from '@pickchick/catalog-admin';
import { BackofficeError, parse, type Command } from './model.js';

/**
 * Back-office roles (cutover CC-5; contracts 5.10, 6.1; design-backoffice 4).
 *
 * bo_access_grants keeps its two roles: manager writes, analyst reads. Behind
 * BACKOFFICE_ROLES_ENABLED (default off) the operator may designate a personal login that has an
 * analyst grant as shift_manager or accountant of a branch (bo_role_designations, cloud074,
 * append-only, the latest row is in force until the actor's grant role changes):
 *
 *   effectiveRole = grant.manager ? 'manager' : (BACKOFFICE_ROLES_ENABLED ? designation : null) ?? 'analyst'
 *
 * With the flag off nothing here reads the database and every role is exactly the grant role, so
 * manager and analyst keep today's rights and errors (FORBIDDEN without a reason). A designated
 * role that lacks a permission gets FORBIDDEN with reason ROLE_FORBIDDEN.
 */

/** Verbatim copy of BackofficeDesignationSchema (packages/contracts/src/cutover-enums.ts). */
export const BACKOFFICE_DESIGNATIONS = ['shift_manager', 'accountant'] as const;
/** Verbatim copy of BackofficeEffectiveRoleSchema (packages/contracts/src/cutover-enums.ts). */
export const BACKOFFICE_EFFECTIVE_ROLES = [
  'manager',
  'shift_manager',
  'accountant',
  'analyst',
] as const;
export type BackofficeDesignation = (typeof BACKOFFICE_DESIGNATIONS)[number];
export type BackofficeEffectiveRole = (typeof BACKOFFICE_EFFECTIVE_ROLES)[number];
export type BackofficeGrantRole = 'manager' | 'analyst';

/** Every action the back-office API checks. The list order is the order of `permissions[]`. */
export const BACKOFFICE_PERMISSIONS = [
  /** GET branches/:id, order cards, stop lists, ops views: every role. */
  'reports.read',
  /** Management finance ledger (ДДС/ОПиУ). */
  'finance.read',
  'finance.write',
  /** Daily payment reconciliation. */
  'reconciliation.read',
  'reconciliation.write',
  /** Schedule, time sheet, hourly rates and payroll. */
  'workforce.read',
  'workforce.write',
  /** Back-office records (menu content, promo, stations, employees, tickets, ...) and publishing. */
  'records.write',
  'devices.write',
  'restore_reviews.write',
  /** Stop/unstop on the cashier edge and in the cloud channels. */
  'stops.write',
  /** Cancel an unpaid cloud order. */
  'orders.cancel',
  /** Refunds of cloud orders: manual Kaspi Pay refunds (У3), adapter requests and withdrawals. */
  'orders.refund',
  'stock.receipt',
  'stock.waste',
  'stock.count',
  /** Production by a recipe and consumption by a cloud order. */
  'stock.production',
] as const;
export type BackofficePermission = (typeof BACKOFFICE_PERMISSIONS)[number];
/**
 * Back-office P1 permissions (lane bo-ui, design-bo-ui 4), never part of BACKOFFICE_PERMISSIONS:
 * a P1 permission is checked only by a P1 command and listed in permissions[] only while its
 * feature is available (design-bo-ui 2 rule 5), so the P0 matrix stays the cloud lane's.
 */
export const BACKOFFICE_P1_PERMISSIONS = [
  /** Storno of a stock document (stock P1, BACKOFFICE_STOCK_V2_ENABLED with cloud075). */
  'stock.reverse',
  /** Menu-stock links: edit a link (menu_link_save) and approve links for the chef (stock P1). */
  'menu_links.write',
  'menu_links.approve',
  /** Branch mode of the automatic consumption (BACKOFFICE_STOCK_AUTOCONSUME_ENABLED). */
  'stock.settings',
  /** Retry or skip a queued consumption (BACKOFFICE_STOCK_AUTOCONSUME_ENABLED). */
  'consumption.write',
  /** Open, save and close the manager shift (BACKOFFICE_MANAGER_SHIFTS_ENABLED). */
  'manager_shifts.write',
  /** Save a new version of the branch checklist (BACKOFFICE_MANAGER_SHIFTS_ENABLED). */
  'manager_shifts.template',
  /**
   * Position fields of an employee card, the branch list of positions and the roster of the
   * cashier edge (BACKOFFICE_STAFF_POSITIONS_ENABLED).
   */
  'staff.positions',
  /**
   * Create, edit, switch on and off and archive discounts (BACKOFFICE_DISCOUNTS_ENABLED). The
   * cashier applies them later with the shift manager's PIN (P1 of the pos lane).
   */
  'discounts.write',
  /**
   * Ingredients and recipes (техкарты): save (BACKOFFICE_CALCULATOR_ENABLED). Without the flag a
   * save of either kind needs records.write as before; with it the manager and the accountant
   * (бухгалтер-калькулятор) save them, and records.write keeps the rest of the catalog.
   */
  'stock_records.write',
  /**
   * «Номенклатура и техкарты» (nomenclature-edit.ts, owner 02.12.2026: the back office is the
   * master of the nomenclature), the three rights of iiko, while BACKOFFICE_CALCULATOR_ENABLED is
   * on and the API role may write the 084 relations: create, edit, delete and restore an item
   * («Редактирование элементов номенклатуры»); a card version from today on («Работа с
   * технологической картой»); a version that starts in the past or is already in force («Работа
   * с технологической картой в прошлом»).
   */
  'nomenclature.write',
  'charts.write',
  'charts.write_past',
  /**
   * «Склад как в iiko» (store-documents.ts, cloud 090, owner 03.12.2026), while
   * BACKOFFICE_CALCULATOR_ENABLED is on and the API role may write the 090 relations: create,
   * edit, post, unpost and delete stock documents from today on; a document dated before today
   * (iiko: работа с документами в закрытом/прошлом периоде).
   */
  'store_docs.write',
  'store_docs.write_past',
  /**
   * «Справочники кассы» (register-settings.ts, cloud 092, owner 04.12.2026): publish a version of
   * the payment types, removal reasons and cash types of the cashier, while the API role may write
   * the 092 relations. The manager only (the iiko settings of the department).
   */
  'register.settings',
  /**
   * «Кассовые смены и их приём» (cash-shifts.ts, cloud 095, owner 04.12.2026): accept a closed
   * cash shift (iiko «Принять смену»), while ops/cash-shifts is available
   * (BACKOFFICE_POS_DAY_ENABLED) and the API role may write the 095 relation. The manager and the
   * shift manager (the shift is handed over to them); the accountant and the analyst only read.
   */
  'cash_shifts.accept',
  /**
   * «Сотрудники и ПИН из кабинета» (pos-staff-roster.ts, cloud 097, owner 05.12.2026): set, change
   * and clear the POS PIN of an employee card (staff_pin_set, staff_pin_clear), while the cloud
   * roster is on (BACKOFFICE_STAFF_ROSTER_ENABLED with BACKOFFICE_STAFF_POSITIONS_ENABLED) and the
   * API role may write the 097 relations. The manager only, like the positions and the roster.
   */
  'staff.pin',
  /**
   * «Администрирование», slice 2 «Журнал событий» (event-journal.ts, cloud 101, owner
   * 05.12.2026): read the one journal of the cash desk and the office, while
   * BACKOFFICE_EVENT_JOURNAL_ENABLED is on. The manager and the accountant, so the ready roles
   * «Владелец», «Управляющий» and «Бухгалтер» (as the iiko «Журнал событий» of the office).
   */
  'audit.read',
] as const;
export type BackofficeP1Permission = (typeof BACKOFFICE_P1_PERMISSIONS)[number];
/**
 * Back-office second-wave permissions (lane bo-ui2, design-bo-ui «Вторая волна» §9.3), apart
 * from the P0 and P1 lists for the same reason: checked only by a second-wave command and listed
 * in permissions[] only while its feature is available, after every P1 permission.
 */
export const BACKOFFICE_P2_PERMISSIONS = [
  /** Suppliers and their prices: create, edit, archive, enter a price (BACKOFFICE_SUPPLY_ENABLED). */
  'suppliers.write',
  /** Supply requests: create and edit a draft, submit it (BACKOFFICE_SUPPLY_ENABLED). */
  'supply.write',
  /**
   * Close a supply request: receive it (together with stock.receipt: it posts the stock receipt
   * of the request) or cancel it with a reason (BACKOFFICE_SUPPLY_ENABLED).
   */
  'supply.close',
  /**
   * Staff assignment: put an employee on a station from HH:MM, move him, end his interval
   * (BACKOFFICE_STAFF_ASSIGNMENT_ENABLED, step 5).
   */
  'staff.assign',
  /** Put an employee on a station his positions do not allow, with a reason (step 5). */
  'staff.assign_override',
] as const;
export type BackofficeP2Permission = (typeof BACKOFFICE_P2_PERMISSIONS)[number];
/**
 * «Администрирование», slice 1 (cloud 100, owner 05.12.2026): the right to invite people, give
 * them roles per point, disable them and keep the own roles. Only the ready role «Владелец» has it
 * (never a role of the code matrices below, never an own role); it exists only while
 * BACKOFFICE_USERS_ENABLED is on, since only a bo_user_roles role carries it.
 *
 * Slice 3 (cloud 102, owner 05.12.2026): admin.settings, «Настройки точки» (address, phone,
 * opening hours, the start of the business day, the receipt texts; branch-settings.ts). The same
 * rule: only «Владелец», never a code role or an own role.
 */
export const BACKOFFICE_ADMIN_PERMISSIONS = ['admin.users', 'admin.settings'] as const;
export type BackofficeAdminPermission = (typeof BACKOFFICE_ADMIN_PERMISSIONS)[number];
export type BackofficeAnyPermission =
  | BackofficePermission
  | BackofficeP1Permission
  | BackofficeP2Permission
  | BackofficeAdminPermission;
/** Every right a role may hold, in the order of permissions[] (P0, P1, P2, administration). */
export const BACKOFFICE_ALL_PERMISSIONS: readonly BackofficeAnyPermission[] = Object.freeze([
  ...BACKOFFICE_PERMISSIONS,
  ...BACKOFFICE_P1_PERMISSIONS,
  ...BACKOFFICE_P2_PERMISSIONS,
  ...BACKOFFICE_ADMIN_PERMISSIONS,
]);
/**
 * A role of the cabinet (cloud 100) that is not one of the four code roles: the ready role
 * «Владелец» or an own role of the organization. `base` is the code role it answers as
 * (effective_role, the older manager/analyst checks); its rights are exactly `permissions`.
 */
export type BackofficeCustomRole = Readonly<{
  id: string;
  code: string;
  name: string;
  base: BackofficeEffectiveRole;
  permissions: readonly BackofficeAnyPermission[];
  system: boolean;
}>;
/** The role of a person on a point: a code role (as before) or a cabinet role (cloud 100). */
export type BackofficeRole = BackofficeEffectiveRole | BackofficeCustomRole;
/** The code role a role answers as (effective_role in the responses). */
export const roleBase = (role: BackofficeRole): BackofficeEffectiveRole =>
  typeof role === 'string' ? role : role.base;

/**
 * P0 matrix (contracts 5.10): manager - everything; shift_manager - cancellations of cloud
 * orders, manual refunds, receipt/waste/count, stops, reports, without finance, reconciliation,
 * rates and payroll; accountant - finance and reconciliation (write), receipts, reports, without
 * cancellations, refunds and waste; analyst - read-only, as today.
 */
export const ROLE_PERMISSIONS: Readonly<
  Record<BackofficeEffectiveRole, readonly BackofficePermission[]>
> = Object.freeze({
  manager: BACKOFFICE_PERMISSIONS,
  shift_manager: Object.freeze([
    'reports.read',
    'stops.write',
    'orders.cancel',
    'orders.refund',
    'stock.receipt',
    'stock.waste',
    'stock.count',
  ] as const),
  accountant: Object.freeze([
    'reports.read',
    'finance.read',
    'finance.write',
    'reconciliation.read',
    'reconciliation.write',
    'workforce.read',
    'stock.receipt',
  ] as const),
  analyst: Object.freeze([
    'reports.read',
    'finance.read',
    'reconciliation.read',
    'workforce.read',
  ] as const),
});
/**
 * P1 matrix (design-bo-ui 4): storno by the manager and the accountant (design-backoffice 4
 * table, design-bo-ui 8 q2; the shift manager only if the owner says so); links and the branch
 * mode by the manager only (the chef approves through the manager); retry and skip of a queued
 * consumption by the manager and the shift manager; the manager shift by the manager and the
 * shift manager (design-bo-ui 4), its checklist template by the manager; positions and the roster
 * by the manager; discounts by the manager only (owner decision 05.11: they are made only in the
 * back office; the shift manager approves one at the cash desk with a PIN, P1); cash shifts
 * accepted by the manager and the shift manager (owner 04.12.2026); POS PINs by the manager
 * only (owner 05.12.2026); the event journal by the manager and the accountant (owner 05.12.2026).
 */
export const P1_ROLE_PERMISSIONS: Readonly<
  Record<BackofficeEffectiveRole, readonly BackofficeP1Permission[]>
> = Object.freeze({
  manager: BACKOFFICE_P1_PERMISSIONS,
  shift_manager: Object.freeze([
    'consumption.write',
    'manager_shifts.write',
    // Decision 07.11: evening deliveries are received by shift leads.
    'store_docs.write',
    // Owner 04.12.2026: the shift manager accepts the cash shifts of the point.
    'cash_shifts.accept',
  ] as const),
  // Owner 05.12.2026 (cloud 101): the accountant reads the event journal too.
  accountant: Object.freeze(['stock.reverse', 'audit.read'] as const),
  analyst: Object.freeze([] as const),
});
/**
 * Second-wave matrix (design-bo-ui §9.3 with the rules of step 2): suppliers and their prices by
 * the manager and the accountant; supply requests created and submitted by the manager and the
 * shift manager, received and cancelled by the manager only; the accountant and the analyst read
 * the requests. Step 5: the staff assignment by the manager and the shift manager; a station
 * outside the employee's positions only by the manager (the task of step 5: «unless the manager
 * confirms an override with a reason»); the accountant and the analyst read it.
 */
export const P2_ROLE_PERMISSIONS: Readonly<
  Record<BackofficeEffectiveRole, readonly BackofficeP2Permission[]>
> = Object.freeze({
  manager: BACKOFFICE_P2_PERMISSIONS,
  shift_manager: Object.freeze(['supply.write', 'staff.assign'] as const),
  accountant: Object.freeze(['suppliers.write'] as const),
  analyst: Object.freeze([] as const),
});

export function effectiveRole(
  grant: BackofficeGrantRole,
  designation: BackofficeDesignation | null,
  rolesEnabled: boolean,
): BackofficeEffectiveRole {
  return grant === 'manager' ? 'manager' : ((rolesEnabled ? designation : null) ?? 'analyst');
}
/**
 * Owner decision 28.11.2026 (BACKOFFICE_CALCULATOR_ENABLED, default off): the accountant is the
 * бухгалтер-калькулятор of iiko, who also counts the stock, writes off, records production, keeps
 * the ingredients and recipes and the menu-stock links (approval stays with the manager) and
 * retries the consumption queue. Never part of the matrices above: with the flag off every role
 * keeps exactly the rights of today.
 */
export const CALCULATOR_ACCOUNTANT_PERMISSIONS: readonly BackofficeAnyPermission[] = Object.freeze([
  'stock.waste',
  'stock.count',
  'stock.production',
  'stock_records.write',
  'menu_links.write',
  'consumption.write',
  // 02.12.2026: the nomenclature and the cards from today on; the past stays the manager's.
  'nomenclature.write',
  'charts.write',
  // 03.12.2026: the stock documents from today on; the past stays the manager's.
  'store_docs.write',
] as const);
export function can(
  role: BackofficeRole,
  permission: BackofficeAnyPermission,
  calculator = false,
): boolean {
  if (typeof role !== 'string') return role.permissions.includes(permission);
  return (
    (ROLE_PERMISSIONS[role] as readonly string[]).includes(permission) ||
    (P1_ROLE_PERMISSIONS[role] as readonly string[]).includes(permission) ||
    (P2_ROLE_PERMISSIONS[role] as readonly string[]).includes(permission) ||
    (calculator && role === 'accountant' && CALCULATOR_ACCOUNTANT_PERMISSIONS.includes(permission))
  );
}
/**
 * permissions[] of GET branches/:id, in BACKOFFICE_PERMISSIONS order, then the P1 permissions of
 * the features listed in `p1`, then the second-wave permissions listed in `p2` (none by default:
 * the cloud lane's list).
 */
export function permissionsOf(
  role: BackofficeRole,
  p1: readonly BackofficeP1Permission[] = [],
  p2: readonly BackofficeP2Permission[] = [],
  calculator = false,
): BackofficeAnyPermission[] {
  return [
    ...BACKOFFICE_PERMISSIONS.filter((permission) => can(role, permission, calculator)),
    ...BACKOFFICE_P1_PERMISSIONS.filter(
      (permission) => p1.includes(permission) && can(role, permission, calculator),
    ),
    ...BACKOFFICE_P2_PERMISSIONS.filter(
      (permission) => p2.includes(permission) && can(role, permission, calculator),
    ),
    // Cloud 100: only a cabinet role can hold admin.users, so a code role lists nothing more.
    ...BACKOFFICE_ADMIN_PERMISSIONS.filter((permission) => can(role, permission, calculator)),
  ];
}
/**
 * FORBIDDEN unless `role` has `permission`. Manager and analyst keep the bare FORBIDDEN of today;
 * a designated role is told why (ROLE_FORBIDDEN).
 */
export function requirePermission(
  role: BackofficeRole,
  permission: BackofficeAnyPermission,
  calculator = false,
): void {
  if (can(role, permission, calculator)) return;
  throw new BackofficeError(
    'FORBIDDEN',
    typeof role !== 'string' || role === 'shift_manager' || role === 'accountant'
      ? 'ROLE_FORBIDDEN'
      : undefined,
  );
}

/**
 * The ready roles of cloud 100 (bo_roles, system): code, name and the rights of the code matrices
 * (P0, P1, P2; «Владелец» = the manager plus admin.users and, cloud 102, admin.settings). The
 * migrations store the same lists; a
 * unit test keeps them equal. The runtime takes these, never the stored copy.
 */
export const SYSTEM_ROLE_IDS = Object.freeze({
  owner: 'b0000100-0000-4000-8000-000000000001',
  manager: 'b0000100-0000-4000-8000-000000000002',
  shift_manager: 'b0000100-0000-4000-8000-000000000003',
  accountant: 'b0000100-0000-4000-8000-000000000004',
  analyst: 'b0000100-0000-4000-8000-000000000005',
} as const);
export type SystemRoleCode = keyof typeof SYSTEM_ROLE_IDS;
export const SYSTEM_ROLE_NAMES: Readonly<Record<SystemRoleCode, string>> = Object.freeze({
  owner: 'Владелец',
  manager: 'Управляющий',
  shift_manager: 'Старший смены',
  accountant: 'Бухгалтер',
  analyst: 'Аналитик',
});
const codeRights = (role: BackofficeEffectiveRole): BackofficeAnyPermission[] => [
  ...ROLE_PERMISSIONS[role],
  ...P1_ROLE_PERMISSIONS[role],
  ...P2_ROLE_PERMISSIONS[role],
];
export function systemRolePermissions(code: SystemRoleCode): BackofficeAnyPermission[] {
  return code === 'owner'
    ? [...codeRights('manager'), ...BACKOFFICE_ADMIN_PERMISSIONS]
    : codeRights(code);
}
const OWNER_ROLE: BackofficeCustomRole = Object.freeze({
  id: SYSTEM_ROLE_IDS.owner,
  code: 'owner',
  name: SYSTEM_ROLE_NAMES.owner,
  base: 'manager',
  permissions: Object.freeze(systemRolePermissions('owner')),
  system: true,
});
/**
 * The role a bo_user_roles row gives (cloud 100): a ready code role is that code role (so its P1
 * features and the calculator behave exactly as for a grant), «Владелец» is the manager plus
 * admin.users (and admin.settings), an own role has exactly its stored rights (known ones only,
 * never an admin.* right).
 */
export function roleOfUser(user: UserRoleGrant): BackofficeRole {
  if (user.system) {
    if (user.code === 'owner') return OWNER_ROLE;
    if ((BACKOFFICE_EFFECTIVE_ROLES as readonly string[]).includes(user.code))
      return user.code as BackofficeEffectiveRole;
    throw new BackofficeError('NOT_READY');
  }
  const known = new Set<string>(BACKOFFICE_ALL_PERMISSIONS);
  return Object.freeze({
    id: user.id,
    code: user.code,
    name: user.name,
    base: user.base_role === 'owner' ? 'manager' : user.base_role,
    permissions: Object.freeze(
      user.permissions.filter(
        (p): p is BackofficeAnyPermission =>
          known.has(p) && !(BACKOFFICE_ADMIN_PERMISSIONS as readonly string[]).includes(p),
      ),
    ),
    system: false,
  });
}

/** The permission a POST .../commands command needs (one place, also for the UI matrix test). */
export function commandPermission(
  command: z.infer<typeof Command>,
  calculator = false,
): BackofficePermission | 'stock_records.write' {
  switch (command.type) {
    case 'save':
      return calculator && (command.kind === 'ingredient' || command.kind === 'recipe')
        ? 'stock_records.write'
        : 'records.write';
    case 'publish':
    case 'deliver_station_plan':
      return 'records.write';
    case 'stock':
      return command.kind === 'receipt'
        ? 'stock.receipt'
        : command.kind === 'waste'
          ? 'stock.waste'
          : 'stock.count';
    case 'produce':
    case 'consume':
      return 'stock.production';
    case 'revoke_device':
      return 'devices.write';
    case 'cancel_order':
      return 'orders.cancel';
    case 'refund':
    case 'manual_refund':
    case 'withdraw_refund':
      return 'orders.refund';
  }
}

type Db = Pick<DatabaseClient, 'query'>;
/**
 * cloud074 is applied and the current database role may read the designations and the grant
 * audit they are checked against (bo_access_audit, read by the back-office role since cloud017).
 */
export async function roleDesignationsReadable(db: Db): Promise<boolean> {
  const r = await db.query<{ ok: boolean | null }>(
    `SELECT to_regclass('bo_role_designations') IS NOT NULL
      AND has_table_privilege(current_user, to_regclass('bo_role_designations'), 'SELECT')
      AND to_regclass('bo_access_audit') IS NOT NULL
      AND has_table_privilege(current_user, to_regclass('bo_access_audit'), 'SELECT') AS ok`,
  );
  return r.rows[0]?.ok === true;
}
/**
 * The designation in force: the latest row of the actor on the branch, and only while it is
 * newer than the last change of the actor's grant role there (bo_access_audit rows whose role
 * differs from previous_role; both are written under the same advisory lock). A grant change
 * ends a designation, so an analyst promoted to manager and demoted again is an analyst until
 * the operator designates anew. Re-recording the same grant role changes nothing.
 */
async function designationInForce(db: Db, actorId: string, branchId: string) {
  const row = (
    await db.query<{ role: BackofficeDesignation | null; current: boolean }>(
      `SELECT d.role,d.created_at > coalesce((SELECT max(a.created_at) FROM bo_access_audit a
         WHERE a.actor_id=$1 AND a.branch_id=$2 AND a.previous_role IS DISTINCT FROM a.role
         AND a.source='trusted_local_setup'),
         '-infinity'::timestamptz) AS current
       FROM bo_role_designations d WHERE d.actor_id=$1 AND d.branch_id=$2 ORDER BY d.id DESC LIMIT 1`,
      [actorId, branchId],
    )
  ).rows[0];
  return row?.current ? row.role : null;
}
export type ResolvedRole = {
  role: BackofficeRole;
  /** BACKOFFICE_ROLES_ENABLED and cloud074 readable: designations are in force. */
  designations: boolean;
};
/**
 * The effective role of an actor whose grant was already checked. With the flag off this never
 * touches the database (a runtime on a schema without 074 behaves exactly as before). A cabinet
 * role of cloud 100 (`user`, from branchAccess while BACKOFFICE_USERS_ENABLED is on) replaces the
 * grant and any designation.
 */
export async function resolveBackofficeRole(
  db: Db,
  actorId: string,
  branchId: string,
  grant: BackofficeGrantRole,
  rolesEnabled: boolean,
  user: UserRoleGrant | null = null,
): Promise<ResolvedRole> {
  if (user) return { role: roleOfUser(user), designations: false };
  if (!rolesEnabled) return { role: grant, designations: false };
  const designations = await roleDesignationsReadable(db);
  const designation =
    designations && grant !== 'manager' ? await designationInForce(db, actorId, branchId) : null;
  return { role: effectiveRole(grant, designation, designations), designations };
}

const DesignationInput = z.enum(BACKOFFICE_DESIGNATIONS).nullable();
const Reason = z.string().trim().min(3).max(500);
/**
 * Trusted local setup only (scripts/backoffice-setup.mjs --designation, run with the owner
 * database URL). Appends a designation for an actor that already has a grant on the branch;
 * `null` withdraws it. A manager grant always wins, so designating a manager is refused.
 */
export async function designateBackoffice(
  pool: DatabasePool,
  actorId: string,
  branchId: string,
  designation: BackofficeDesignation | null,
  reason: string,
) {
  parse(z.uuid(), actorId);
  parse(z.uuid(), branchId);
  const role = parse(DesignationInput, designation);
  const text = parse(Reason, reason);
  return transaction(pool, async (db) => {
    // Same lock as grantBackoffice: a grant change and a designation never interleave.
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      'bo:grant:' + actorId + ':' + branchId,
    ]);
    if (!(await db.query("SELECT to_regclass('bo_role_designations') IS NOT NULL ok")).rows[0].ok)
      throw new BackofficeError('NOT_READY');
    const grant = (
      await db.query<{ role: BackofficeGrantRole }>(
        'SELECT g.role FROM bo_access_grants g JOIN catalog_manager_branches s ON s.actor_id=g.actor_id AND s.branch_id=g.branch_id WHERE g.actor_id=$1 AND g.branch_id=$2 FOR SHARE OF g,s',
        [actorId, branchId],
      )
    ).rows[0];
    if (!grant) throw new BackofficeError('FORBIDDEN');
    if (role !== null && grant.role === 'manager') throw new BackofficeError('CONFLICT');
    const previous = await designationInForce(db, actorId, branchId);
    const row = (
      await db.query<{ id: string; created_at: Date }>(
        `INSERT INTO bo_role_designations(actor_id,branch_id,role,reason) VALUES($1,$2,$3,$4)
         RETURNING id::text,created_at`,
        [actorId, branchId, role, text],
      )
    ).rows[0]!;
    return {
      id: row.id,
      actor_id: actorId,
      branch_id: branchId,
      grant: grant.role,
      previous_role: previous,
      role,
      created_at: row.created_at.toISOString(),
    };
  });
}
