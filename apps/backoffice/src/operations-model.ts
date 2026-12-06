import { ApiError, type Request } from './api.js';
import { salesReport, type SalesReport } from './sales-report-model.js';
import type { KitchenSpeed } from './sales-report.js';
import { posDay, type PosDay } from './pos-day-model.js';
import {
  cashShiftsQuery,
  cashShiftsView,
  type CashShiftsQuery,
  type CashShiftsView,
} from './cash-shifts-model.js';
import { ordersSearch, ordersView, type OrdersParams, type OrdersView } from './orders-model.js';
import {
  consumptionView,
  menuLinksView,
  type ConsumptionView,
  type MenuLinksView,
} from './autoconsume-model.js';
import { managerShiftsView, type ManagerShiftsView } from './manager-shift-model.js';
import { discountsView, type DiscountsView } from './discounts-model.js';
export type Data = Record<string, unknown>;
export type Entry = {
  id: string;
  kind: string;
  revision: number;
  payload: Data;
  updated_at: string;
};
export type ReportFilters = { startDate?: string; endDate?: string; shiftId?: string };
export type Snapshot = {
  schema_version: 1;
  branch_id: string;
  role: string;
  as_of: string;
  period_start: string;
  period: string;
  period_end?: string;
  timezone?: string;
  availability?: Data;
  truncated?: Data;
  cashier_shifts?: Data[];
  cashier_orders?: Data[];
  cashier_metrics?: Data;
  selected_shift?: Data | null;
  coverage?: Data;
  operational_shift_filter?: Data;
  records: Entry[];
  stock: Data[];
  orders: Data[];
  pos: Data[];
  metrics: Data;
  chart: Data[];
  finance: Data[];
  refunds: Data[];
  issues: Data[];
  devices: Data[];
  kitchen: Data[];
  guests: Data[];
  audit: Data[];
  catalog_audit: Data[];
  documents: Data[];
  publications: Data[];
  /** Station plan delivery to the cashier (absent from servers before stage 2). */
  station_plan?: unknown;
  /** Cutover CC-5: only from servers with BACKOFFICE_ROLES_ENABLED; `role` stays the grant. */
  effective_role?: string;
  permissions?: string[];
  capabilities: Data;
  /** «Касса» (lane bo-ui): only from servers with BACKOFFICE_POS_DAY_ENABLED. */
  pos_terminals?: { terminal_id: string; label: string; first_seen_at: string | null }[];
  pos_staff?: Record<string, { name: string; employee_id: string; role: string }>;
  /** Staff positions (lane bo-ui step 6): only with BACKOFFICE_STAFF_POSITIONS_ENABLED. */
  staff_positions?: unknown;
};
/**
 * Whether the signed-in person may do `permission` (cutover CC-5, contracts 5.10). Servers with
 * BACKOFFICE_ROLES_ENABLED send permissions[]; every other server keeps the old rule: the
 * manager grant writes, an analyst reads.
 */
export function permitted(
  data: { role: string; permissions?: unknown } | null | undefined,
  permission: string,
): boolean {
  if (!data) return false;
  if (Array.isArray(data.permissions)) return data.permissions.includes(permission);
  return permission.endsWith('.read') || data.role === 'manager';
}
/** UI copy of the server mapping (packages/backoffice-core/src/roles.ts commandPermission). */
export function commandPermission(command: Data): string {
  switch (command['type']) {
    case 'stock':
      return command['kind'] === 'receipt'
        ? 'stock.receipt'
        : command['kind'] === 'waste'
          ? 'stock.waste'
          : 'stock.count';
    case 'produce':
    case 'consume':
      return 'stock.production';
    // Lane bo-ui stock P1: storno of a stock document (servers with capabilities.stock_p1).
    case 'stock_reverse':
      return 'stock.reverse';
    // Lane bo-ui step 5: menu-stock links and the automatic consumption.
    case 'menu_link_save':
      return 'menu_links.write';
    case 'menu_links_approve':
      return 'menu_links.approve';
    // «Склады списания» (04.12.2026, store_place_rules_save): the store of the sales by cooking
    // place, as in iiko.
    case 'stock_settings':
    case 'store_place_rules_save':
      return 'stock.settings';
    case 'consumption_retry':
    case 'consumption_skip':
      return 'consumption.write';
    // Lane bo-ui step 6: the manager shift and the branch list of positions.
    case 'manager_shift_open':
    case 'manager_shift_save':
    case 'manager_shift_close':
      return 'manager_shifts.write';
    case 'manager_shift_template':
      return 'manager_shifts.template';
    case 'staff_positions_save':
      return 'staff.positions';
    // Lane bo-ui step 7: the discount editor (manager only).
    case 'discount_save':
    case 'discount_state':
      return 'discounts.write';
    // Lane bo-ui2 step 2: suppliers and supply requests (receive also needs stock.receipt).
    case 'supplier_save':
    case 'supplier_price_save':
      return 'suppliers.write';
    case 'supply_request_save':
    case 'supply_request_submit':
      return 'supply.write';
    case 'supply_request_cancel':
    case 'supply_request_receive':
      return 'supply.close';
    // Lane bo-ui2 step 5: the staff assignment (an override also needs staff.assign_override).
    case 'staff_assign':
    case 'staff_unassign':
      return 'staff.assign';
    // «Номенклатура и техкарты» (02.12): a past version also needs charts.write_past. «Меню и
    // блюда» (02.12): the links of the menu to the dishes take the same right, as in iiko.
    case 'nomenclature_item_save':
    case 'nomenclature_item_state':
    case 'menu_dish_link_save':
    case 'menu_dish_links_confirm':
    case 'menu_dish_draft_link':
      return 'nomenclature.write';
    case 'assembly_chart_save':
    case 'assembly_chart_delete':
      return 'charts.write';
    // «Склад» (stage 3, 03.12.2026): a date before today also needs store_docs.write_past;
    // «Сформировать акт реализации» (store_sales_act_post) too for a day before today.
    case 'store_document_save':
    case 'store_document_state':
    case 'store_sales_act_post':
      return 'store_docs.write';
    // «Справочники кассы» (stage 4, 04.12.2026): the whole set as a new version for the cash desk.
    case 'register_settings_publish':
      return 'register.settings';
    // «Настройки точки» (cloud 102, «Администрирование»): a new version of the point settings.
    case 'branch_settings_save':
      return 'admin.settings';
    // «Кассовые смены» (stage 4, 04.12.2026, cloud 095): accept a closed cash shift.
    case 'cash_shift_accept':
      return 'cash_shifts.accept';
    // «ПИН для кассы» (stage 5, 05.12.2026, cloud 097): set, change or clear a POS PIN.
    case 'staff_pin_set':
    case 'staff_pin_clear':
      return 'staff.pin';
    case 'revoke_device':
      return 'devices.write';
    case 'cancel_order':
      return 'orders.cancel';
    case 'refund':
    case 'manual_refund':
    case 'withdraw_refund':
      return 'orders.refund';
    default:
      return 'records.write';
  }
}
/** Role line under the name in the sidebar; null on servers without designations. */
export function roleTitle(
  data: { effective_role?: unknown; role_name?: unknown } | null | undefined,
): string | null {
  // Cloud 100: a role of «Администрирование» (the owner or a role of the organization) by name.
  if (typeof data?.role_name === 'string' && data.role_name.length <= 60)
    return `Вы: ${data.role_name}`;
  const titles: Record<string, string> = {
    manager: 'Вы: управляющий',
    shift_manager: 'Вы: начальник смены',
    accountant: 'Вы: бухгалтер',
    analyst: 'Вы: просмотр',
  };
  return typeof data?.effective_role === 'string' ? (titles[data.effective_role] ?? null) : null;
}
/** Sales report (cutover CC-7): the server answers GET .../ops/sales. */
export const salesReportAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Data)['sales_report'] === true,
  );
/** «Касса» (lane bo-ui, BACKOFFICE_POS_DAY_ENABLED): the server answers GET .../ops/pos-day. */
export const posDayAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Data)['pos_day'] === true,
  );
/** Stock v2 (cutover CC-6): the server takes waste reasons and receipt details. */
export const stockV2 = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Data)['stock_v2'] === true,
  );
/**
 * Stock P1 (lane bo-ui, design-bo-ui 2 and 5.4): the server with stock v2, cloud075 and its rights
 * takes storno, quick waste tiles and reports counted_at; without the key the cabinet is the
 * cloud lane's stock page.
 */
export const stockP1 = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Data)['stock_p1'] === true,
  );
/**
 * Automatic consumption (lane bo-ui step 5, BACKOFFICE_STOCK_AUTOCONSUME_ENABLED): the server
 * answers GET .../ops/consumption and takes the mode, retry and skip commands.
 */
export const autoconsumeAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Data)['stock_autoconsume'] === true,
  );
/**
 * Manager shift (lane bo-ui step 6, BACKOFFICE_MANAGER_SHIFTS_ENABLED): the server answers GET
 * .../ops/manager-shifts, takes the shift commands and keeps the old journal read only.
 */
export const managerShiftsAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Data)['manager_shifts'] === true,
  );
/** Staff positions (lane bo-ui step 6, BACKOFFICE_STAFF_POSITIONS_ENABLED). */
export const staffPositionsAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Data)['staff_positions'] === true,
  );
/**
 * Discount editor (lane bo-ui step 7, BACKOFFICE_DISCOUNTS_ENABLED): the server answers GET
 * .../ops/discounts and takes discount_save and discount_state. Never applied at the cash desk yet.
 */
export const discountsAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Data)['discounts'] === true,
  );
/**
 * Suppliers and supply requests (lane bo-ui2 step 2, BACKOFFICE_SUPPLY_ENABLED with stock v2 and
 * the cloud076 rights): the server answers GET .../ops/suppliers and .../ops/supply-requests and
 * takes the supplier and supply request commands.
 */
export const supplyAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Data)['supply'] === true,
  );
/**
 * Staff assignment «Расстановка» (lane bo-ui2 step 5, BACKOFFICE_STAFF_ASSIGNMENT_ENABLED with the
 * staff positions and the cloud076 rights): the server answers GET .../ops/staff-assignments and
 * takes staff_assign and staff_unassign.
 */
export const staffAssignmentAvailable = (data: { capabilities?: unknown } | null | undefined) =>
  Boolean(
    data?.capabilities &&
    typeof data.capabilities === 'object' &&
    (data.capabilities as Data)['staff_assignment'] === true,
  );
/**
 * Audit fixes of lane bo-ui that change the cabinet without a flag of their own (design-bo-ui
 * §6, §8 q1; audit F05-F08, F13-F20): on while the server reports capabilities.pos_day, the flag
 * of the cutover back office (BACKOFFICE_POS_DAY_ENABLED). With it off the cabinet is exactly
 * the cloud lane's. The only place that decides; CR bo-ui-3 asks integration to confirm it.
 */
export const auditFixes = (data: { capabilities?: unknown } | null | undefined) =>
  posDayAvailable(data);
/** Stock dialog fixes (audit F01, F02, F17 of the stock): stock v2 or the audit fixes. */
export const stockFixes = (data: { capabilities?: unknown } | null | undefined) =>
  stockV2(data) || auditFixes(data);
/**
 * «Вы: ...» in the page header (audit F09): the effective role from servers with roles; with the
 * audit fixes also the grant role of servers without them. null: the header has no role line.
 */
export function headerRole(
  data:
    | { role?: unknown; effective_role?: unknown; role_name?: unknown; capabilities?: unknown }
    | null
    | undefined,
): string | null {
  const designated = roleTitle(data);
  if (designated) return designated;
  if (!auditFixes(data)) return null;
  return data?.role === 'manager'
    ? 'Вы: управляющий'
    : data?.role === 'analyst'
      ? 'Вы: просмотр'
      : null;
}
/** Who may do it under the role matrix (contracts 5.10), for servers with roles. */
export const RIGHTS_TEXT: Record<string, string> = {
  'finance.write': 'Вносить и исправлять операции могут управляющий и бухгалтер точки.',
  'workforce.write': 'График, табель, ставки и начисления меняет управляющий точки.',
  'stock.receipt': 'Поставку проводят управляющий, начальник смены и бухгалтер.',
  'stock.waste': 'Списание проводят управляющий и начальник смены.',
  'stock.count': 'Инвентаризацию проводят управляющий и начальник смены.',
  'stock.reverse': 'Сторно делают управляющий и бухгалтер.',
  'menu_links.write': 'Связи меню со складом заводит управляющий: шеф утверждает их через него.',
  'menu_links.approve': 'Связи меню со складом утверждает управляющий по решению шефа.',
  'stock.settings': 'Режим списания по продажам меняет управляющий.',
  'consumption.write': 'Повторить или пропустить списание могут управляющий и начальник смены.',
  'manager_shifts.write': 'Открывают и закрывают смену управляющий и начальник смены.',
  'manager_shifts.template': 'Чек-лист смены меняет управляющий.',
  'staff.positions': 'Должности, доступ к кассе и выгрузку состава ведёт управляющий.',
  'discounts.write': 'Скидки создаёт и меняет только управляющий точки.',
  'suppliers.write': 'Поставщиков и их цены ведут управляющий и бухгалтер.',
  'supply.write': 'Заявки создают и подают управляющий и начальник смены.',
  'supply.close': 'Принять поставку по заявке и отменить заявку может только управляющий.',
  'staff.assign': 'Расстановку ведут управляющий и начальник смены.',
  'staff.assign_override': 'Поставить сотрудника не по должности может только управляющий.',
  'records.write': 'Изменять записи может управляющий точки.',
  'stock_records.write': 'Ингредиенты и техкарты ведут управляющий и бухгалтер-калькулятор.',
  'nomenclature.write': 'Номенклатуру ведут управляющий и бухгалтер-калькулятор.',
  'charts.write': 'Техкарты с сегодняшнего дня ведут управляющий и бухгалтер-калькулятор.',
  'charts.write_past':
    'Техкарту в прошлом или уже действующую меняет только управляющий. Создайте новую версию с сегодняшнего дня.',
  'store_docs.write':
    'Складские документы ведут управляющий, начальник смены и бухгалтер-калькулятор.',
  'store_docs.write_past':
    'Документ с датой до сегодняшнего дня создаёт и меняет только управляющий.',
  'register.settings':
    'Справочники кассы меняет управляющий точки. Для вашей роли они только для просмотра.',
  'cash_shifts.accept':
    'Принять кассовую смену может управляющий точки или старший смены с этим правом.',
  'staff.pin': 'ПИН для кассы задаёт и сбрасывает только управляющий точки.',
};
/**
 * Why a button is not available to this person, in words (audit F03, F09), or null when the
 * cabinet keeps today's silent rule (no roles on the server and no audit fixes).
 */
export function rightsText(
  data: { permissions?: unknown; capabilities?: unknown } | null | undefined,
  permission: string,
): string | null {
  if (Array.isArray(data?.permissions))
    return RIGHTS_TEXT[permission] ?? 'Для вашей роли это действие недоступно.';
  if (!auditFixes(data)) return null;
  return 'У вас доступ только для просмотра. Это действие выполняет управляющий точки.';
}
export type OperationalApi = (path: string, request?: Request) => Promise<unknown>;
type Pending = {
  actor: string;
  branch: string;
  request: { request_id: string; reason: string; command: Data };
};
const KEY = 'pickchick.backoffice.operations.v1';
const FIXES_KEY = 'pickchick.backoffice.audit-fixes.v1';
/**
 * Refund actions of a cloud order card. Without a bank refund adapter the old "request refund"
 * button is hidden (nothing would execute it); managers record refunds made in Kaspi Pay when
 * the server enables manual registration. Old servers send no capabilities: adapter is assumed
 * off, so the button that never worked stays hidden there too.
 */
export function refundActions(detail: Data): { adapter: boolean; manual: boolean } {
  const caps = detail['refund_capabilities'];
  const value = caps && typeof caps === 'object' ? (caps as Data) : {};
  return { adapter: value['adapter'] === true, manual: value['manual'] === true };
}
export function object(value: unknown): Data {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ApiError('INVALID_RESPONSE');
  return value as Data;
}
function snapshot(value: unknown, branch: string): Snapshot {
  const o = object(value);
  if (
    o['schema_version'] !== 1 ||
    o['branch_id'] !== branch ||
    typeof o['as_of'] !== 'string' ||
    !['manager', 'analyst'].includes(String(o['role']))
  )
    throw new ApiError('INVALID_RESPONSE');
  for (const k of [
    'records',
    'stock',
    'orders',
    'pos',
    'chart',
    'finance',
    'refunds',
    'issues',
    'devices',
    'kitchen',
    'guests',
    'audit',
    'catalog_audit',
    'documents',
    'publications',
  ])
    if (!Array.isArray(o[k])) throw new ApiError('INVALID_RESPONSE');
  object(o['metrics']);
  object(o['capabilities']);
  return o as Snapshot;
}
export class OperationsModel {
  data: Snapshot | null = null;
  busy = false;
  error: unknown = null;
  pending: Pending | null = null;
  actor = '';
  branch = '';
  period = 'day';
  filters: ReportFilters = {};
  /**
   * The answer of the last command that went through (null before one, after a failure or a
   * recovered request): «Сформировать акт реализации» shows its day, documents and warnings.
   */
  lastResult: unknown = null;
  private generation = 0;
  /** auditFixes of the last snapshot of this person and branch (survives a reload of the tab). */
  private known = false;
  constructor(
    /** Shared with the reconciliation section of the settlements page (same transport). */
    readonly api: OperationalApi,
    private store: Storage,
    readonly changed: () => void,
  ) {}
  private key() {
    return KEY + ':' + this.actor;
  }
  private fixesKey() {
    return FIXES_KEY + ':' + this.actor + ':' + this.branch;
  }
  /**
   * Lane bo-ui (audit F05): whether the audit fixes apply. Known from the snapshot, and while
   * none is loaded (first load, lost connection) from the last one of this person and branch.
   */
  get fixes(): boolean {
    return this.data ? auditFixes(this.data) : this.known;
  }
  clear() {
    this.generation++;
    this.data = null;
    this.actor = '';
    this.branch = '';
    this.period = 'day';
    this.filters = {};
    this.busy = false;
    this.pending = null;
    this.error = null;
    this.known = false;
    this.lastResult = null;
  }
  async load(
    actor: string,
    branch: string,
    period = this.period,
    filters: ReportFilters = this.filters,
  ) {
    const changedScope = actor !== this.actor || branch !== this.branch;
    if (changedScope && filters.shiftId) {
      filters = { ...filters };
      delete filters.shiftId;
    }
    if (this.pending && changedScope && actor === this.actor) throw new ApiError('PENDING');
    const changedWindow =
      period !== this.period || JSON.stringify(filters) !== JSON.stringify(this.filters);
    // Audit F05 (with the fixes): another period keeps the shown data, marked «Обновляем…»,
    // until the new snapshot arrives; a failed load returns to the period of the shown data.
    const keep = !changedScope && this.fixes && this.data !== null;
    const previous = { period: this.period, filters: this.filters };
    if (changedWindow && !keep) this.data = null;
    if (changedScope) {
      this.data = null;
      this.pending = null;
    }
    this.actor = actor;
    this.branch = branch;
    this.period = period;
    this.filters = { ...filters };
    if (changedScope) {
      try {
        this.known = this.store.getItem(this.fixesKey()) === '1';
      } catch {
        this.known = false;
      }
    }
    const generation = ++this.generation;
    this.busy = true;
    this.error = null;
    try {
      const raw = this.store.getItem(this.key());
      if (raw) {
        const p = object(JSON.parse(raw));
        const r = object(p['request']);
        if (
          p['actor'] !== actor ||
          typeof p['branch'] !== 'string' ||
          typeof r['request_id'] !== 'string' ||
          typeof r['reason'] !== 'string' ||
          !r['command']
        )
          throw new ApiError('CORRUPTED');
        this.pending = p as Pending;
      }
      this.changed();
      const query = new URLSearchParams({ period });
      if (period === 'custom') {
        if (filters.startDate) query.set('start_date', filters.startDate);
        if (filters.endDate) query.set('end_date', filters.endDate);
      }
      if (filters.shiftId) query.set('shift_id', filters.shiftId);
      const value = await this.api(`branches/${branch}?${query.toString()}`);
      if (generation === this.generation) {
        this.data = snapshot(value, branch);
        this.known = auditFixes(this.data);
        try {
          if (this.known) this.store.setItem(this.fixesKey(), '1');
          else this.store.removeItem(this.fixesKey());
        } catch {
          // Only the first screen of the next reload depends on it.
        }
      }
    } catch (e) {
      if (generation === this.generation) {
        this.error = e;
        if (e instanceof ApiError && [401, 403].includes(e.status)) this.data = null;
        else if (keep && changedWindow) {
          this.period = previous.period;
          this.filters = previous.filters;
        }
      }
    } finally {
      if (generation === this.generation) {
        this.busy = false;
        this.changed();
      }
    }
  }
  async execute(command: Data, reason: string) {
    if (this.busy || this.pending) throw new ApiError('PENDING');
    // Бухгалтер-калькулятор (28.11): a server with the flag lists stock_records.write for the
    // ingredients and recipes; without it records.write decides, as before.
    const stockRecord =
      command['type'] === 'save' &&
      (command['kind'] === 'ingredient' || command['kind'] === 'recipe') &&
      permitted(this.data, 'stock_records.write');
    if (!stockRecord && !permitted(this.data, commandPermission(command)))
      throw new ApiError('FORBIDDEN');
    const pending = {
      actor: this.actor,
      branch: this.branch,
      request: { request_id: crypto.randomUUID(), reason, command },
    };
    // The exact request is durable before the first HTTP byte is sent.
    try {
      this.store.setItem(this.key(), JSON.stringify(pending));
    } catch {
      throw new ApiError('STORAGE');
    }
    this.pending = pending;
    return this.recover();
  }
  /**
   * «ПИН для кассы» (cloud 097): a command that carries a PIN is sent once and never written to
   * the session storage of the recovery (execute keeps the exact request there before the first
   * byte). A lost answer is not repeated: the person sets the PIN again, with a new request id.
   */
  async executeSecret(command: Data, reason: string) {
    if (this.busy || this.pending) throw new ApiError('PENDING');
    if (!permitted(this.data, commandPermission(command))) throw new ApiError('FORBIDDEN');
    const generation = this.generation;
    const branch = this.branch;
    this.busy = true;
    this.error = null;
    this.lastResult = null;
    this.changed();
    let success = false;
    try {
      const answer = await this.api(`branches/${branch}/commands`, {
        method: 'POST',
        body: { request_id: crypto.randomUUID(), reason, command },
      });
      if (generation !== this.generation) return false;
      this.lastResult = answer ?? null;
      success = true;
    } catch (e) {
      if (generation !== this.generation) return false;
      this.error = e;
      if (e instanceof ApiError && [401, 403].includes(e.status)) this.data = null;
    } finally {
      if (generation === this.generation) {
        this.busy = false;
        this.changed();
      }
    }
    if (success) await this.load(this.actor, this.branch);
    return success;
  }
  /** «Состав кассы» (GET .../ops/staff-roster?delivery=status, cloud 097): every role. */
  async staffRosterStatus(): Promise<unknown> {
    const generation = this.generation;
    const branch = this.branch;
    const value = await this.api(`branches/${branch}/ops/staff-roster?delivery=status`);
    if (generation !== this.generation) throw new ApiError('FORBIDDEN');
    return value;
  }
  async recover() {
    if (!this.pending || this.busy) return false;
    const p = this.pending;
    if (p.actor !== this.actor) throw new ApiError('FORBIDDEN');
    const generation = this.generation;
    this.busy = true;
    this.error = null;
    this.changed();
    let success = false;
    this.lastResult = null;
    try {
      const answer = await this.api(`branches/${p.branch}/commands`, {
        method: 'POST',
        body: p.request,
      });
      if (generation !== this.generation) return false;
      this.lastResult = answer ?? null;
      this.store.removeItem(this.key());
      this.pending = null;
      success = true;
    } catch (e) {
      if (generation !== this.generation) return false;
      this.error = e;
      if (e instanceof ApiError && [401, 403].includes(e.status)) this.data = null;
      if (e instanceof ApiError && [400, 403, 404, 409, 413].includes(e.status)) {
        this.store.removeItem(this.key());
        this.pending = null;
      }
    } finally {
      if (generation === this.generation) {
        this.busy = false;
        this.changed();
      }
    }
    if (success) await this.load(this.actor, this.branch);
    return success;
  }
  entries(kind: string) {
    return this.data?.records.filter((r) => r.kind === kind) ?? [];
  }
  async order(id: string) {
    const generation = this.generation;
    const value = await this.api(`branches/${this.branch}/orders/${id}`);
    if (generation !== this.generation) throw new ApiError('FORBIDDEN');
    return object(value);
  }
  /** Stock v2 report (GET .../ops/stock, cutover CC-6): waste by reason or every document. */
  async stockReport(
    view: 'waste' | 'movement' | 'variance' | 'consumption',
    startDate: string,
    endDate: string,
  ) {
    const generation = this.generation;
    const query = new URLSearchParams({ view, start_date: startDate, end_date: endDate });
    const value = await this.api(`branches/${this.branch}/ops/stock?${query.toString()}`);
    if (generation !== this.generation) throw new ApiError('FORBIDDEN');
    return stockReport(value, this.branch, view);
  }
  /** One cashier day for «Касса» (GET .../ops/pos-day, lane bo-ui), optionally one cash desk. */
  async posDay(date: string, terminal = ''): Promise<PosDay> {
    const generation = this.generation;
    const branch = this.branch;
    const query = new URLSearchParams({ date });
    if (terminal) query.set('terminal_id', terminal);
    const value = await this.api(`branches/${branch}/ops/pos-day?${query.toString()}`);
    if (generation !== this.generation) throw new ApiError('FORBIDDEN');
    return posDay(value, branch);
  }
  /**
   * «Кассовые смены» of «Касса» (GET .../ops/cash-shifts, cloud 095): the shifts of a period by
   * cash desk, optionally one desk and only the accepted ones.
   */
  async cashShifts(q: CashShiftsQuery): Promise<CashShiftsView> {
    const generation = this.generation;
    const branch = this.branch;
    const query = new URLSearchParams(cashShiftsQuery(q));
    const value = await this.api(`branches/${branch}/ops/cash-shifts?${query.toString()}`);
    if (generation !== this.generation) throw new ApiError('FORBIDDEN');
    try {
      return cashShiftsView(value, branch);
    } catch {
      throw new ApiError('INVALID_RESPONSE');
    }
  }
  /**
   * GET branches/:id of one Almaty day, not kept as the shown snapshot (audit F13: «Оплаты и
   * чеки» show the reconciliation day, the header period stays as it is for the other pages).
   */
  async daySnapshot(day: string): Promise<Snapshot> {
    const branch = this.branch;
    const query = new URLSearchParams({ period: 'custom', start_date: day, end_date: day });
    const value = await this.api(`branches/${branch}?${query.toString()}`);
    if (branch !== this.branch) throw new ApiError('FORBIDDEN');
    return snapshot(value, branch);
  }
  /** One page of the order registry on the server (GET .../ops/orders, audit F10). */
  async orders(params: OrdersParams): Promise<OrdersView> {
    const generation = this.generation;
    const branch = this.branch;
    const value = await this.api(`branches/${branch}/ops/orders?${ordersSearch(params)}`);
    if (generation !== this.generation) throw new ApiError('FORBIDDEN');
    return ordersView(value, branch);
  }
  /** Menu-stock links of the head catalog (GET .../ops/menu-links, lane bo-ui step 5). */
  async menuLinks(): Promise<MenuLinksView> {
    const generation = this.generation;
    const branch = this.branch;
    const value = await this.api(`branches/${branch}/ops/menu-links`);
    if (generation !== this.generation) throw new ApiError('FORBIDDEN');
    return menuLinksView(value, branch);
  }
  /** Mode, queue and coverage of the automatic consumption (GET .../ops/consumption). */
  async consumption(state = '', date = ''): Promise<ConsumptionView> {
    const generation = this.generation;
    const branch = this.branch;
    const query = new URLSearchParams();
    if (state) query.set('state', state);
    if (date) query.set('date', date);
    const search = query.toString();
    const value = await this.api(`branches/${branch}/ops/consumption${search ? '?' + search : ''}`);
    if (generation !== this.generation) throw new ApiError('FORBIDDEN');
    return consumptionView(value, branch);
  }
  /** Manager shift of one Almaty day (GET .../ops/manager-shifts, lane bo-ui step 6). */
  async managerShifts(date: string): Promise<ManagerShiftsView> {
    const generation = this.generation;
    const branch = this.branch;
    const value = await this.api(
      `branches/${branch}/ops/manager-shifts?${new URLSearchParams({ date }).toString()}`,
    );
    if (generation !== this.generation) throw new ApiError('FORBIDDEN');
    return managerShiftsView(value, branch);
  }
  /** The roster of the cash desk (GET .../ops/staff-roster, manager, lane bo-ui step 6). */
  async staffRoster(): Promise<Data> {
    const generation = this.generation;
    const branch = this.branch;
    const value = object(await this.api(`branches/${branch}/ops/staff-roster`));
    if (generation !== this.generation) throw new ApiError('FORBIDDEN');
    if (value['branch_id'] !== branch || !Array.isArray(value['staff']))
      throw new ApiError('INVALID_RESPONSE');
    return value;
  }
  /** Discounts of the branch, with the revisions of one (GET .../ops/discounts, step 7). */
  async discounts(id = ''): Promise<DiscountsView> {
    const generation = this.generation;
    const branch = this.branch;
    const value = await this.api(
      `branches/${branch}/ops/discounts${id ? '?' + new URLSearchParams({ id }).toString() : ''}`,
    );
    if (generation !== this.generation) throw new ApiError('FORBIDDEN');
    return discountsView(value, branch);
  }
  /**
   * One second-wave view (lane bo-ui2: GET .../ops/suppliers, .../ops/supply-requests and, step
   * 3, .../ops/supplier-imports), as
   * the server answered it; the page checks the shape (supply-model.ts).
   */
  async opsView(
    // Lane bo-ui2 step 4: 'stock' with view=balances|reorder (stock-reports-model.ts).
    // Step 5: 'staff-assignments' (assignment-model.ts).
    // Бухгалтер-калькулятор (28.11): 'costing' (costing-model.ts).
    view:
      | 'suppliers'
      | 'supply-requests'
      | 'supplier-imports'
      | 'stock'
      | 'staff-assignments'
      | 'costing'
      // «Номенклатура и техкарты» (01.12): 'nomenclature' (nomenclature-model.ts).
      // «Меню и блюда» (02.12): 'nomenclature' with menu=dishes (menu-dishes-model.ts).
      // «Склад» (03.12): 'nomenclature' with store=… (store-documents-model.ts).
      // «Справочники кассы» (04.12): 'nomenclature' with register=settings.
      | 'nomenclature',
    query: Record<string, string> = {},
  ) {
    const generation = this.generation;
    const branch = this.branch;
    const search = new URLSearchParams(query).toString();
    const value = await this.api(`branches/${branch}/ops/${view}${search ? '?' + search : ''}`);
    if (generation !== this.generation) throw new ApiError('FORBIDDEN');
    return { value, branch };
  }
  /** «Скорость кухни» (owner 27.11): GET .../ops/kitchen-speed of one Almaty day. */
  async kitchenSpeed(date: string): Promise<KitchenSpeed> {
    const generation = this.generation;
    const branch = this.branch;
    const value = object(
      await this.api(`branches/${branch}/ops/kitchen-speed?${new URLSearchParams({ date })}`),
    );
    if (generation !== this.generation) throw new ApiError('FORBIDDEN');
    if (
      value['date'] !== date ||
      !Array.isArray(value['stations']) ||
      typeof value['truncated'] !== 'boolean'
    )
      throw new ApiError('INVALID_RESPONSE');
    object(value['orders']);
    object(value['sources']);
    return value as unknown as KitchenSpeed;
  }
  /** Sales report (GET .../ops/sales, cutover CC-7) of an Almaty date window. */
  async salesReport(startDate: string, endDate: string): Promise<SalesReport> {
    const generation = this.generation;
    const query = new URLSearchParams({ start_date: startDate, end_date: endDate });
    const value = await this.api(`branches/${this.branch}/ops/sales?${query.toString()}`);
    if (generation !== this.generation) throw new ApiError('FORBIDDEN');
    return salesReport(value, this.branch);
  }
}
export type StockReport = {
  schema_version: 1;
  branch_id: string;
  view: 'waste' | 'movement';
  start_date: string;
  end_date: string;
  totals: Data;
  summary: Data;
  documents: Data[];
  truncated: boolean;
};
export function stockReport(value: unknown, branch: string, view: string): StockReport {
  const o = object(value);
  if (
    o['schema_version'] !== 1 ||
    o['branch_id'] !== branch ||
    o['view'] !== view ||
    !Array.isArray(o['documents']) ||
    typeof o['truncated'] !== 'boolean'
  )
    throw new ApiError('INVALID_RESPONSE');
  object(o['totals']);
  const summary = object(o['summary']);
  for (const key of Object.keys(summary))
    if (!Array.isArray(summary[key])) throw new ApiError('INVALID_RESPONSE');
  return o as StockReport;
}

export type StopDuration = 'manual' | 'hour' | 'shift';
export type StopRef = { product_id: string; group_id?: string; option_id?: string };
export type StopPending = {
  command_id: string;
  stopped: boolean;
  duration: StopDuration;
  state: 'pending' | 'delivered';
  actor_label: string;
  created_at: string | null;
  expires_at: string | null;
};
export type StopResult = {
  command_id: string;
  stopped: boolean;
  state: string;
  result_version: number | null;
  actor_label: string;
  created_at: string | null;
  resolved_at: string | null;
};
export type StopItem = {
  catalog_ref: StopRef;
  variant_id: string;
  kind: 'product' | 'option';
  name_ru: string;
  product_name_ru: string;
  group_name_ru: string | null;
  listed: boolean;
  stopped: boolean;
  version: number | null;
  source: 'pos' | 'backoffice' | null;
  expires_at: string | null;
  shift_scoped: boolean;
  sales_blocked: boolean;
  pending: StopPending | null;
  last_result: StopResult | null;
};
/** Stop list v2 (GET .../stops): published catalog rows with the cashier state per variant. */
export type StopList = {
  schema_version: 2;
  branch_id: string;
  role: 'manager' | 'analyst';
  as_of: string;
  remote_stops: { enabled: boolean; edge_ready: boolean; writable: boolean };
  catalog: { version: number; published_at: string } | null;
  availability: {
    device_id: string | null;
    revision: string | null;
    observed_at: string | null;
    fresh: boolean;
    stopped_count: number;
    states_reported: boolean;
  };
  items: StopItem[];
  unknown_stops: {
    variant_id: string;
    name_ru: string | null;
    kind: string | null;
    version: number | null;
    source: 'pos' | 'backoffice' | null;
    expires_at: string | null;
    shift_scoped: boolean;
  }[];
};
const nullableString = (v: unknown) => v === null || typeof v === 'string';
const nullableVersion = (v: unknown) => v === null || (Number.isInteger(v) && (v as number) >= 0);
function stopPending(v: unknown): StopPending | null {
  if (v === null) return null;
  const o = object(v);
  if (
    typeof o['command_id'] !== 'string' ||
    typeof o['stopped'] !== 'boolean' ||
    !['manual', 'hour', 'shift'].includes(String(o['duration'])) ||
    !['pending', 'delivered'].includes(String(o['state'])) ||
    typeof o['actor_label'] !== 'string' ||
    !nullableString(o['created_at']) ||
    !nullableString(o['expires_at'])
  )
    throw new ApiError('INVALID_RESPONSE');
  return o as StopPending;
}
function stopResult(v: unknown): StopResult | null {
  if (v === null) return null;
  const o = object(v);
  if (
    typeof o['command_id'] !== 'string' ||
    typeof o['stopped'] !== 'boolean' ||
    typeof o['state'] !== 'string' ||
    !nullableVersion(o['result_version']) ||
    typeof o['actor_label'] !== 'string' ||
    !nullableString(o['created_at']) ||
    !nullableString(o['resolved_at'])
  )
    throw new ApiError('INVALID_RESPONSE');
  return o as StopResult;
}
export function stopList(value: unknown, branch: string): StopList {
  const o = object(value);
  const remote = object(o['remote_stops']),
    availability = object(o['availability']);
  if (
    o['schema_version'] !== 2 ||
    o['branch_id'] !== branch ||
    !['manager', 'analyst'].includes(String(o['role'])) ||
    typeof o['as_of'] !== 'string' ||
    typeof remote['enabled'] !== 'boolean' ||
    typeof remote['edge_ready'] !== 'boolean' ||
    typeof remote['writable'] !== 'boolean' ||
    typeof availability['fresh'] !== 'boolean' ||
    !nullableString(availability['observed_at']) ||
    !Array.isArray(o['items']) ||
    !Array.isArray(o['unknown_stops']) ||
    (o['catalog'] !== null &&
      (!Number.isInteger(object(o['catalog'])['version']) ||
        typeof object(o['catalog'])['published_at'] !== 'string'))
  )
    throw new ApiError('INVALID_RESPONSE');
  for (const raw of o['items'] as unknown[]) {
    const item = object(raw),
      ref = object(item['catalog_ref']);
    if (
      typeof ref['product_id'] !== 'string' ||
      (ref['group_id'] === undefined) !== (ref['option_id'] === undefined) ||
      typeof item['variant_id'] !== 'string' ||
      !['product', 'option'].includes(String(item['kind'])) ||
      typeof item['name_ru'] !== 'string' ||
      typeof item['product_name_ru'] !== 'string' ||
      !nullableString(item['group_name_ru']) ||
      typeof item['listed'] !== 'boolean' ||
      typeof item['stopped'] !== 'boolean' ||
      typeof item['sales_blocked'] !== 'boolean' ||
      !nullableVersion(item['version']) ||
      !nullableString(item['expires_at'])
    )
      throw new ApiError('INVALID_RESPONSE');
    item['pending'] = stopPending(item['pending'] ?? null);
    item['last_result'] = stopResult(item['last_result'] ?? null);
  }
  for (const raw of o['unknown_stops'] as unknown[]) {
    const s = object(raw);
    if (typeof s['variant_id'] !== 'string' || !nullableString(s['name_ru']))
      throw new ApiError('INVALID_RESPONSE');
  }
  return o as unknown as StopList;
}
export type StopIntent = { stopped: boolean; duration: StopDuration; reason: string };
/** Reason sent when the manager leaves it empty: the API requires 3-300 characters. */
export const defaultStopReason = (stopped: boolean) =>
  stopped ? 'Стоп из кабинета управляющего' : 'Возврат в продажу из кабинета управляющего';
/** Polling cadence: fast while a command waits for the cashier, slow otherwise. */
export const STOP_POLL_FAST_MS = 2000,
  STOP_POLL_SLOW_MS = 10000;
/**
 * Back-office stop/unstop commands for the cashier edge. The edge stays the source of truth:
 * a command only queues intent with the row's expected_version; the list shows the verdict.
 */
export class StopsModel {
  data: StopList | null = null;
  busy = false;
  error: unknown = null;
  /** The API has no v2 stop list (older deployment): the v1 snapshot view is used instead. */
  unsupported = false;
  actor = '';
  branch = '';
  /** Start of the latest load (ms); polling waits nextDelay() from here. */
  loadedAt = 0;
  private generation = 0;
  /** Request ids are reused for an identical retry after a lost reply (server idempotency). */
  private sent = new Map<string, { body: string; requestId: string }>();
  constructor(
    private api: OperationalApi,
    private changed: () => void,
    private requestId = () => crypto.randomUUID(),
  ) {}
  clear() {
    this.generation++;
    this.data = null;
    this.busy = false;
    this.error = null;
    this.unsupported = false;
    this.actor = '';
    this.branch = '';
    this.loadedAt = 0;
    this.sent.clear();
  }
  get waiting() {
    return Boolean(this.data?.items.some((item) => item.pending));
  }
  nextDelay() {
    return this.waiting ? STOP_POLL_FAST_MS : STOP_POLL_SLOW_MS;
  }
  async load(actor: string, branch: string) {
    if (actor !== this.actor || branch !== this.branch) {
      this.clear();
      this.actor = actor;
      this.branch = branch;
    }
    const generation = ++this.generation;
    this.busy = true;
    this.loadedAt = Date.now();
    try {
      const value = await this.api(`branches/${branch}/stops`);
      if (generation !== this.generation) return;
      this.data = stopList(value, branch);
      this.unsupported = false;
      this.error = null;
    } catch (e) {
      if (generation !== this.generation) return;
      if (e instanceof ApiError && e.status === 404 && !e.reason) {
        this.unsupported = true;
        this.data = null;
        this.error = null;
      } else {
        this.error = e;
        if (e instanceof ApiError && [401, 403].includes(e.status)) this.data = null;
      }
    } finally {
      if (generation === this.generation) {
        this.busy = false;
        this.changed();
      }
    }
  }
  /** Queues one command; the row turns pending at once and polling picks up the verdict. */
  async request(item: StopItem, intent: StopIntent) {
    const data = this.data;
    if (!data || data.branch_id !== this.branch) throw new ApiError('INVALID_REQUEST');
    if (!data.remote_stops.enabled)
      throw new ApiError('SERVICE_UNAVAILABLE', 0, 'REMOTE_STOPS_DISABLED');
    // A designated shift manager has an analyst grant; the server marks the list writable.
    if (data.role !== 'manager' && !data.remote_stops.writable)
      throw new ApiError('FORBIDDEN', 0, 'STOP_FORBIDDEN');
    if (item.pending) throw new ApiError('CONFLICT', 0, 'STOP_COMMAND_IN_PROGRESS');
    if (item.version === null || !item.listed)
      throw new ApiError('NOT_READY', 0, 'EDGE_STOPS_NOT_READY');
    const reason =
      intent.reason.trim().length >= 3 ? intent.reason.trim() : defaultStopReason(intent.stopped);
    const fields = {
      catalog_ref: item.catalog_ref,
      stopped: intent.stopped,
      duration: intent.stopped ? intent.duration : 'manual',
      reason: reason.slice(0, 300),
      expected_version: item.version,
    };
    const body = JSON.stringify(fields);
    const previous = this.sent.get(item.variant_id);
    const requestId = previous?.body === body ? previous.requestId : this.requestId();
    this.sent.set(item.variant_id, { body, requestId });
    const branch = this.branch,
      generation = this.generation;
    let result: Data;
    try {
      result = object(
        await this.api(`branches/${branch}/stops`, {
          method: 'POST',
          body: { request_id: requestId, ...fields },
        }),
      );
    } catch (e) {
      // A definitive answer ends this attempt; a lost reply keeps the id for an exact retry.
      if (e instanceof ApiError && e.status >= 400 && e.status < 500)
        this.sent.delete(item.variant_id);
      if (e instanceof ApiError && e.code === 'FORBIDDEN' && !e.reason)
        throw new ApiError('FORBIDDEN', e.status, 'STOP_FORBIDDEN');
      throw e;
    }
    this.sent.delete(item.variant_id);
    if (generation !== this.generation || branch !== this.branch) return false;
    const row = this.data?.items.find((v) => v.variant_id === item.variant_id);
    if (row && typeof result['command_id'] === 'string')
      row.pending = {
        command_id: result['command_id'],
        stopped: fields.stopped,
        duration: fields.duration as StopDuration,
        state: 'pending',
        actor_label: 'Вы',
        created_at: typeof result['created_at'] === 'string' ? result['created_at'] : null,
        expires_at: typeof result['expires_at'] === 'string' ? result['expires_at'] : null,
      };
    this.changed();
    void this.load(this.actor, branch);
    return true;
  }
}

/** One plan version as the server reports it (cloud070). */
export type StationPlanVersion = {
  id: string;
  version: number;
  published_at: string;
  stations: number;
  state: 'published' | 'delivered' | 'applied' | 'rejected' | 'superseded';
  delivered_at: string | null;
  deliveries: number;
  reason: string | null;
  station_id: string | null;
  station_name: string | null;
  answered_at: string | null;
};
export type EdgeKitchenStation = { id: string; kind: 'prep' | 'assembly'; name: string };
export type StationPlanStatus = {
  enabled: boolean;
  available: boolean;
  latest: StationPlanVersion | null;
  applied: { id: string; version: number; applied_at: string } | null;
  edge: {
    active_plan_id: string | null;
    active_version: number | null;
    stations: EdgeKitchenStation[];
    observed_at: string;
  } | null;
  plans: StationPlanVersion[];
};
const PLAN_STATES = ['published', 'delivered', 'applied', 'rejected', 'superseded'];
const positive = (v: unknown) => Number.isInteger(v) && (v as number) > 0;
const nullableText = (v: unknown) => v === null || typeof v === 'string';
function planVersion(value: unknown): StationPlanVersion {
  const o = object(value);
  if (
    typeof o['id'] !== 'string' ||
    !positive(o['version']) ||
    typeof o['published_at'] !== 'string' ||
    !Number.isInteger(o['stations']) ||
    !PLAN_STATES.includes(String(o['state'])) ||
    !nullableText(o['delivered_at']) ||
    !Number.isInteger(o['deliveries']) ||
    !nullableText(o['reason']) ||
    !nullableText(o['station_id']) ||
    !nullableText(o['station_name']) ||
    !nullableText(o['answered_at'])
  )
    throw new ApiError('INVALID_RESPONSE');
  return o as StationPlanVersion;
}
/**
 * Station plan delivery state of the snapshot. null for a server that does not report it yet
 * (the cabinet then shows the station list as before); a malformed report is rejected.
 */
export function stationPlanStatus(value: unknown): StationPlanStatus | null {
  if (value === undefined || value === null) return null;
  const o = object(value);
  if (typeof o['enabled'] !== 'boolean' || typeof o['available'] !== 'boolean')
    throw new ApiError('INVALID_RESPONSE');
  if (!Array.isArray(o['plans'])) throw new ApiError('INVALID_RESPONSE');
  const plans = (o['plans'] as unknown[]).map(planVersion);
  const latest = o['latest'] === null ? null : planVersion(o['latest']);
  let applied: StationPlanStatus['applied'] = null;
  if (o['applied'] !== null) {
    const a = object(o['applied']);
    if (
      typeof a['id'] !== 'string' ||
      !positive(a['version']) ||
      typeof a['applied_at'] !== 'string'
    )
      throw new ApiError('INVALID_RESPONSE');
    applied = a as StationPlanStatus['applied'];
  }
  let edge: StationPlanStatus['edge'] = null;
  if (o['edge'] !== null) {
    const e = object(o['edge']);
    if (
      !nullableText(e['active_plan_id']) ||
      !(e['active_version'] === null || positive(e['active_version'])) ||
      typeof e['observed_at'] !== 'string' ||
      !Array.isArray(e['stations'])
    )
      throw new ApiError('INVALID_RESPONSE');
    for (const raw of e['stations'] as unknown[]) {
      const station = object(raw);
      if (
        typeof station['id'] !== 'string' ||
        !['prep', 'assembly'].includes(String(station['kind'])) ||
        typeof station['name'] !== 'string'
      )
        throw new ApiError('INVALID_RESPONSE');
    }
    edge = e as StationPlanStatus['edge'];
  }
  return { enabled: o['enabled'], available: o['available'], latest, applied, edge, plans };
}
export const STATION_PLAN_STATE_LABELS: Record<StationPlanVersion['state'], string> = {
  published: 'Опубликовано в облаке, касса ещё не получила',
  delivered: 'Касса получила, ждём подтверждения',
  applied: 'Применено на кассе',
  rejected: 'Касса отклонила',
  superseded: 'Заменено более новой версией',
};
const STATION_PLAN_REASONS: Record<string, string> = {
  SCHEMA_UNSUPPORTED: 'касса не поддерживает этот формат плана, нужно обновить кассу',
  INVALID_PLAN:
    'план некорректен: две активные станции привязаны к одной станции кухни или данные повреждены',
  VERSION_NOT_NEWER: 'на кассе уже действует такая же или более новая версия',
  UNKNOWN_STATION: 'станция кухни не найдена на кассе',
  STATION_KIND_MISMATCH: 'роль станции не совпадает с типом станции кухни на кассе',
};
/** Reason of a rejected version in plain Russian; unknown codes from a newer cashier stay codes. */
export function stationPlanReason(version: Pick<StationPlanVersion, 'reason' | 'station_name'>) {
  if (!version.reason) return '';
  const text = STATION_PLAN_REASONS[version.reason] ?? version.reason;
  return version.station_name ? `${text} (станция «${version.station_name}»)` : text;
}
export type StationPlanSummary = {
  tone: 'off' | 'wait' | 'good' | 'bad';
  title: string;
  detail: string;
  /**
   * Version the cashier confirmed: its applied receipt or the plan it reports active, whichever
   * the cloud recorded later.
   */
  edgeVersion: number | null;
  /** Managers may send the plan again only while delivery is on. */
  canDeliver: boolean;
};
/**
 * The newer evidence wins. A receipt proves the apply at once and the edge report catches up on
 * its next pull; a report made after the receipt is what the cashier serves now (a cashier
 * restored from a backup, or a replaced one, reports an older plan or none).
 */
function confirmedVersion(status: StationPlanStatus): number | null {
  const reported = status.edge?.active_version ?? null;
  const applied = status.applied;
  if (!applied) return reported;
  if (status.edge && Date.parse(status.edge.observed_at) > Date.parse(applied.applied_at))
    return reported;
  return Math.max(applied.version, reported ?? 0);
}
/** What the cabinet says about the plan: the edge-confirmed version, never only the cloud one. */
export function stationPlanSummary(status: StationPlanStatus): StationPlanSummary {
  const edgeVersion = confirmedVersion(status);
  const confirmed =
    edgeVersion === null
      ? 'Касса ещё не подтвердила ни одной версии плана.'
      : `На кассе действует версия ${edgeVersion}.`;
  if (!status.available)
    return {
      tone: 'off',
      title: 'Доставка плана на кассу не установлена на сервере',
      detail: 'Отметка «Опубликовано» означает только версию в облаке.',
      edgeVersion: null,
      canDeliver: false,
    };
  if (!status.enabled)
    return {
      tone: 'off',
      title: 'Доставка плана на кассу выключена',
      detail: `Отметка «Опубликовано» означает только версию в облаке. ${confirmed}`,
      edgeVersion,
      canDeliver: false,
    };
  const latest = status.latest;
  if (!latest)
    return {
      tone: 'wait',
      title: 'План ещё не отправлялся на кассу',
      detail: `Опубликуйте станцию или отправьте текущий план. ${confirmed}`,
      edgeVersion,
      canDeliver: true,
    };
  const title = `Версия ${latest.version}: ${STATION_PLAN_STATE_LABELS[latest.state].toLowerCase()}`;
  if (latest.state === 'rejected')
    return {
      tone: 'bad',
      title,
      detail: `Причина: ${stationPlanReason(latest)}. Предыдущий план остаётся на кассе. ${confirmed}`,
      edgeVersion,
      canDeliver: true,
    };
  if (latest.state === 'applied' && edgeVersion !== latest.version)
    return {
      tone: 'bad',
      title,
      detail: `${confirmed} После подтверждения касса сообщила другой план (например, базу кассы восстановили из копии) - отправьте план на кассу ещё раз.`,
      edgeVersion,
      canDeliver: true,
    };
  return {
    tone: latest.state === 'applied' ? 'good' : 'wait',
    title,
    detail: confirmed,
    edgeVersion,
    canDeliver: true,
  };
}

/** Aggregators whose own apps take no stops from PickChick yet (no direct API, tracker Аг5/Аг7/Аг8). */
export const STOP_AGGREGATORS = [
  ['yandex_eda', 'Яндекс Еда'],
  ['glovo', 'Glovo'],
  ['wolt', 'Wolt'],
] as const;
export type StopAggregator = (typeof STOP_AGGREGATORS)[number][0];
export type AggregatorStopReminder = {
  variant_id: string;
  name: string;
  aggregators: StopAggregator[];
};
/**
 * Stopped positions that are also sold on an aggregator (the product has its Yandex Eda / Glovo /
 * Wolt price in the published catalog). The PickChick stop already blocks such an order on the
 * cashier, but the aggregator's own app keeps selling the dish until the manager stops it in its cabinet.
 * An option stop is listed under its product's aggregators. Pure; the order of the stop list stays.
 */
export function aggregatorStopReminders(
  items: readonly Pick<
    StopItem,
    | 'catalog_ref'
    | 'variant_id'
    | 'kind'
    | 'name_ru'
    | 'product_name_ru'
    | 'listed'
    | 'sales_blocked'
  >[],
  products: readonly {
    id: string;
    channel_prices_minor?: Partial<Record<string, string | undefined>> | undefined;
  }[],
): AggregatorStopReminder[] {
  const sold = new Map<string, StopAggregator[]>();
  for (const p of products) {
    const prices = p.channel_prices_minor ?? {};
    const channels = STOP_AGGREGATORS.map(([key]) => key).filter(
      (key) => typeof prices[key] === 'string',
    );
    if (channels.length) sold.set(p.id, channels);
  }
  const result: AggregatorStopReminder[] = [];
  for (const item of items) {
    if (!item.listed || !item.sales_blocked) continue;
    const aggregators = sold.get(item.catalog_ref.product_id);
    if (!aggregators) continue;
    result.push({
      variant_id: item.variant_id,
      name: item.kind === 'option' ? `${item.product_name_ru}: ${item.name_ru}` : item.name_ru,
      aggregators,
    });
  }
  return result;
}
