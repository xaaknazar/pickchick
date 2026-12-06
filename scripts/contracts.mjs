import {
  NotificationConfigSchema,
  NotificationPreferencesSchema,
  NotificationPreferencePatchSchema,
  PushDeviceSchema,
  NotificationInboxSchema,
} from '@pickchick/contracts';
import { FarmStateSchema, FarmCommandSchema } from '@pickchick/farm-game';
import { FarmRequestSchema } from '@pickchick/farm-persistence';
import { readFile, writeFile } from 'node:fs/promises';
import {
  Request as BackofficeRequest,
  Schemas as BackofficeRecords,
} from '@pickchick/backoffice-core/model';
import {
  CustomerComboRewardsSchema,
  BranchSchema,
  CapabilitiesSchema,
  MenuSnapshotSchema,
  HealthSchema,
  ReadinessSchema,
  ErrorSchema,
  EventEnvelopeSchema,
  MenuPublishedSchema,
  MenuPullSchema,
  MenuAckSchema,
  AckReceiptSchema,
  StaffSessionSchema,
  StaffCredentialSchema,
  StaffLoginSchema,
  StaffPinLoginSchema,
  CashMovementInputSchema,
  StopListSchema,
  EdgeCloudLinkSchema,
  CartSchema,
  QuoteSchema,
  LocalOrderSchema,
  CashShiftSchema,
  CashShiftOpenSchema,
  CashShiftCloseSchema,
  CashShiftCurrentSchema,
  CashShiftListSchema,
  LocalOrderListSchema,
  CreateLocalOrderSchema,
  CancelLocalOrderSchema,
  OrderingCommandSchema,
  OrderingStateSchema,
  StopCommandSchema,
  StopStateSchema,
  FulfillmentConfigSchema,
  FulfillmentSummarySchema,
  FulfillmentKitchenOrderSchema,
  FulfillmentOrderSchema,
  FulfillmentKitchenSchema,
  FulfillmentStationsSchema,
  FulfillmentDisplaySchema,
  FulfillmentActionSchema,
  FulfillmentRestoreDecisionSchema,
  FulfillmentRestoreResultSchema,
  StationPlanPullRequestSchema,
  StationPlanPullResponseSchema,
  StationPlanReceiptSchema,
  StationPlanReceiptResultSchema,
  RegisterSettingsPullRequestSchema,
  RegisterSettingsPullResponseSchema,
  RegisterSettingsReceiptSchema,
  RegisterSettingsReceiptResultSchema,
  StaffRosterPullRequestSchema,
  StaffRosterPullResponseSchema,
  StaffRosterReceiptSchema,
  StaffRosterReceiptResultSchema,
  jsonSchema,
} from '@pickchick/contracts';
import {
  PullRequestSchema,
  PullResponseSchema,
  TransportAckSchema,
  TransportEdgeEventSchema,
  TransportReceiptSchema,
} from '@pickchick/fulfillment-transport';
import * as testContracts from '@pickchick/test-order-flow/contracts';
import {
  PosOrderEventSchema,
  PosKitchenEventSchema,
  PosOrderReceiptSchema,
  PosSaleBatchSchema,
  PosSaleBatchResultSchema,
} from '@pickchick/pos-order-sync';
import {
  CatalogStateSchema,
  CatalogBranchesSchema,
  CatalogPublicSchema,
  CatalogMobileStorefrontSchema,
  CatalogSaveSchema,
  CatalogSeedSchema,
  CatalogPublishSchema,
} from '@pickchick/catalog-admin/contracts';
import {
  CustomerSchema,
  CustomerSessionSchema,
  CustomerPatchSchema,
  CustomerLegalSchema,
  OtpRequestSchema,
  OtpVerifySchema,
  OtpResponseSchema,
  RefreshRequestSchema,
} from '@pickchick/customer-identity';

const response = (name, description = 'Success') => ({
  description,
  content: { 'application/json': { schema: { $ref: `#/components/schemas/${name}` } } },
});
const get = (operationId, name, extra = {}) => ({
  get: {
    operationId,
    responses: { 200: response(name), 500: response('Error', 'Internal error'), ...extra },
  },
});
function staffOperation(
  method,
  operationId,
  result,
  input,
  {
    status = 200,
    idempotent = false,
    orderId = false,
    variantId = false,
    shiftId = false,
    shiftFilter = false,
  } = {},
) {
  const parameters = [];
  if (shiftId)
    parameters.push({
      name: 'shiftId',
      in: 'path',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    });
  if (shiftFilter)
    parameters.push({
      name: 'shift_id',
      in: 'query',
      required: false,
      schema: { type: 'string', format: 'uuid' },
    });
  if (variantId)
    parameters.push({
      name: 'variantId',
      in: 'path',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    });
  if (idempotent)
    parameters.push({
      name: 'Idempotency-Key',
      in: 'header',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    });
  if (orderId)
    parameters.push({
      name: 'orderId',
      in: 'path',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    });
  return {
    [method]: {
      operationId,
      security: [{ staffBearer: [], staffSession: [] }],
      parameters,
      ...(input
        ? {
            requestBody: {
              required: true,
              content: {
                'application/json': { schema: { $ref: `#/components/schemas/${input}` } },
              },
            },
          }
        : {}),
      responses: {
        [status]: response(result),
        400: response('Error', 'Invalid request'),
        401: response('Error', 'Invalid or expired local staff session'),
        403: response('Error', 'Role cannot perform operation'),
        404: response('Error', 'Resource missing or outside actor scope'),
        409: response('Error', 'Version, idempotency, quote expiry, menu or availability conflict'),
        413: response('Error', 'Request too large'),
        500: response('Error', 'Internal error'),
      },
    },
  };
}
const openapi = {
  openapi: '3.1.0',
  info: {
    title: 'PickChick foundation API',
    version: '0.5.0',
    description:
      'Local menu sync and unpaid POS orders, a gated synthetic TEST journey through two kitchen stations, and separate opt-in customer identity. Real identity requires approved policy URLs/version, protected keys, SMS budget and enabled Mobizon delivery. It never authenticates a local demo profile or adopts anonymous TEST history. Real checkout, payments and fiscal provider delivery remain disabled.',
  },
  paths: {
    '/v1/customer-farm': {
      get: {
        operationId: 'getCustomerFarm',
        security: [{ customerBearer: [] }],
        parameters: [
          {
            name: 'protocol',
            in: 'query',
            required: true,
            schema: { type: 'string', enum: ['2'] },
            description:
              'Farm gameplay protocol. Older clients receive FARM_UNAVAILABLE with minimumProtocol=2 before reading or mutating saves.',
          },
        ],
        responses: {
          200: response('FarmSnapshot'),
          401: response('FarmError'),
          503: response('FarmError'),
        },
      },
    },
    '/v1/customer-farm/commands': {
      post: {
        operationId: 'commandCustomerFarm',
        security: [{ customerBearer: [] }],
        parameters: [
          {
            name: 'protocol',
            in: 'query',
            required: true,
            schema: { type: 'string', enum: ['2'] },
            description:
              'Farm gameplay protocol. Older clients receive FARM_UNAVAILABLE with minimumProtocol=2 before reading or mutating saves.',
          },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/FarmRequest' } } },
        },
        responses: {
          200: response('FarmSnapshot'),
          400: response('FarmError'),
          401: response('FarmError'),
          409: response('FarmError'),
          429: response('FarmError'),
          503: response('FarmError'),
        },
      },
    },
    '/health/live': get('liveness', 'Health'),
    '/health/ready': get('readiness', 'Readiness', {
      503: response('Readiness', 'Required dependency unavailable'),
    }),
    '/v1/branches': get('listBranches', 'BranchList'),
    '/v1/capabilities': get('getCapabilities', 'Capabilities'),
    '/v1/branches/{branchId}/menu': {
      get: {
        ...get('getBranchMenu', 'MenuSnapshot', {
          400: response('Error', 'Invalid UUID'),
          404: response('Error', 'No active menu'),
        }).get,
        parameters: [
          {
            name: 'branchId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
      },
    },
    '/edge/v1/menu': get('getLocalMenu', 'MenuSnapshot', {
      404: response('Error', 'No local menu'),
    }),
    '/edge/v1/staff/login': {
      post: {
        operationId: 'loginLocalStaff',
        security: [],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/StaffLogin' } } },
        },
        responses: {
          200: response('StaffCredential'),
          401: response('Error', 'Invalid login, password, staff or terminal'),
          413: response('Error', 'Login body exceeds 2 KiB'),
          429: {
            ...response('Error', 'AUTH_RATE_LIMITED'),
            headers: { 'Retry-After': { schema: { type: 'string', const: '60' } } },
          },
          503: response('Error', 'Local service unavailable'),
        },
      },
    },
    '/edge/v1/staff/pin': {
      post: {
        operationId: 'loginLocalStaffPin',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/StaffPinLogin' } },
          },
        },
        responses: {
          200: response('StaffCredential'),
          401: response('Error', 'Invalid PIN, staff or terminal'),
          413: response('Error', 'Login body exceeds 2 KiB'),
          429: {
            ...response('Error', 'AUTH_RATE_LIMITED'),
            headers: { 'Retry-After': { schema: { type: 'string', const: '60' } } },
          },
          503: response('Error', 'Local service unavailable'),
        },
      },
    },
    '/edge/v1/staff/logout': {
      post: {
        operationId: 'logoutLocalStaff',
        security: [{ staffBearer: [], staffSession: [] }],
        responses: {
          204: { description: 'Current session revoked' },
          401: response('Error', 'Invalid or expired session'),
          503: response('Error', 'Local service unavailable'),
        },
      },
    },
    '/edge/v1/session': staffOperation('get', 'getLocalStaffSession', 'StaffSession'),
    '/edge/v1/checkout/quotes': staffOperation('post', 'createLocalQuote', 'Quote', 'Cart', {
      status: 201,
    }),
    '/edge/v1/orders': {
      ...staffOperation('get', 'listLocalOrders', 'LocalOrderList', undefined, {
        shiftFilter: true,
      }),
      ...staffOperation('post', 'createLocalOrder', 'LocalOrder', 'CreateLocalOrder', {
        status: 201,
        idempotent: true,
      }),
    },
    '/edge/v1/cash-shifts': {
      ...staffOperation('get', 'listCashShifts', 'CashShiftList'),
      ...staffOperation('post', 'openCashShift', 'CashShift', 'CashShiftOpen', {
        status: 201,
        idempotent: true,
      }),
    },
    '/edge/v1/cash-shifts/current': staffOperation('get', 'currentCashShift', 'CashShiftCurrent'),
    '/edge/v1/cloud-link': staffOperation('get', 'readCloudLink', 'EdgeCloudLink'),
    '/edge/v1/cash-shifts/{shiftId}': staffOperation(
      'get',
      'readCashShift',
      'CashShift',
      undefined,
      { shiftId: true },
    ),
    '/edge/v1/cash-shifts/{shiftId}/close': staffOperation(
      'post',
      'closeCashShift',
      'CashShift',
      'CashShiftClose',
      { idempotent: true, shiftId: true },
    ),
    '/edge/v1/cash-shifts/{shiftId}/movements': staffOperation(
      'post',
      'moveLocalCash',
      'CashShift',
      'CashMovementInput',
      { idempotent: true, shiftId: true },
    ),
    // cutover:pos begin
    // Paid POS sales on the cashier edge (docs/architecture/cutover-2026-11-contracts.md 5.1).
    // Schemas are inlined so this block needs no shared import or component edit (contracts 4.2).
    ...(await (async () => {
      const c = await import('@pickchick/contracts');
      const body = (schema) => ({
        required: true,
        content: { 'application/json': { schema: jsonSchema(schema) } },
      });
      const ok = (schema, description = 'Success') => ({
        description,
        content: { 'application/json': { schema: jsonSchema(schema) } },
      });
      const uuidParameter = (name, where = 'path') => ({
        name,
        in: where,
        required: true,
        schema: { type: 'string', format: 'uuid' },
      });
      const errors = {
        400: response('Error', 'Invalid request'),
        401: response('Error', 'Invalid or expired local staff session'),
        403: response('Error', 'Role cannot perform operation'),
        404: response('Error', 'Edge without schema026, or resource outside actor scope'),
        500: response('Error', 'Internal error'),
      };
      const staff = [{ staffBearer: [], staffSession: [] }];
      const conflicts =
        'Paid-sale rule refused (contracts 5.1): SERVICE_MODE_DISABLED, METHOD_DISABLED, TENDER_SUM_MISMATCH, CASH_TENDERED_TOO_LOW, TERMINAL_AMOUNT_NOT_WHOLE, CHANNEL_PRICE_UNAVAILABLE, EXTERNAL_REF_REQUIRED, EXTERNAL_REF_DUPLICATE, APPROVAL_REQUIRED, APPROVAL_INVALID, CASH_SHIFT_REQUIRED, QUOTE_EXPIRED, MENU_CHANGED, ITEM_STOPPED, KITCHEN_UNAVAILABLE, or an idempotency conflict. Until ErrorSchema lists the POS codes (CR pos-1) the body says CONFLICT.';
      return {
        // The hall cart is unchanged; an aggregator quote names sales_channel ('hall' = absent).
        '/edge/v1/checkout/quotes': {
          post: {
            ...staffOperation('post', 'createLocalQuote', 'Quote', 'Cart', { status: 201 }).post,
            requestBody: body(c.PosQuoteRequestSchema),
            description:
              'sales_channel yandex_eda|glovo only in pos_sale mode and only takeaway; lines are priced with the aggregator price (409 CHANNEL_PRICE_UNAVAILABLE when the item is not sold there). Without the field (or with hall) the quote is exactly the hall quote.',
          },
        },
        '/edge/v1/pos/config': {
          get: {
            operationId: 'readPosConfig',
            security: staff,
            parameters: [
              {
                name: 'client_version',
                in: 'query',
                required: false,
                schema: { type: 'string', pattern: '^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$' },
                description: 'Client build of this cash desk, recorded with its last config fetch.',
              },
            ],
            responses: { 200: ok(c.PosConfigSchema), ...errors },
            description:
              'Service mode, the eight payment methods and channels of the branch. 404 on an edge without schema026: the POS keeps its unpaid UI.',
          },
        },
        '/edge/v1/pos/sales': {
          post: {
            operationId: 'createPosSale',
            security: staff,
            parameters: [uuidParameter('Idempotency-Key', 'header')],
            requestBody: body(c.PosSaleRequestSchema),
            responses: {
              201: ok(c.PosSaleResultSchema, 'Paid order admitted to the kitchen'),
              ...errors,
              409: response('Error', conflicts),
              413: response('Error', 'Request too large'),
            },
            description:
              'One PostgreSQL transaction: paid captured order, tenders, kitchen admission, Webkassa receipt record and durable posSales events. A replay with the same Idempotency-Key and body returns the stored result and never spends an approval twice. An aggregator or ChocoFood order number belongs to at most one sale of its channel that is not voided (EXTERNAL_REF_DUPLICATE): a void frees it for the corrected re-entry.',
          },
        },
        '/edge/v1/pos/terminal-payments': {
          post: {
            operationId: 'createPosTerminalPayment',
            security: staff,
            parameters: [uuidParameter('Idempotency-Key', 'header')],
            requestBody: body(c.PosTerminalPaymentRequestSchema),
            responses: {
              201: ok(
                c.PosTerminalPaymentSchema,
                'Amount sent to the Kaspi Smart POS of this desk',
              ),
              ...errors,
              409: response(
                'Error',
                'TERMINAL_NOT_LINKED, TERMINAL_BUSY or the quote cannot be paid',
              ),
            },
            description:
              'ADR-0017: sends the whole quote total to the Kaspi Smart POS linked to this desk (edge 029). The attempt is answered as it stands after sending (wait, send_failed or lost); a lost answer is never sent again. A replay with the same Idempotency-Key returns the same attempt.',
          },
        },
        '/edge/v1/pos/terminal-payments/open': {
          get: {
            operationId: 'listOpenPosTerminalPayments',
            security: staff,
            responses: { 200: ok(c.PosTerminalPaymentListSchema), ...errors },
            description:
              'Attempts of this desk from the last 24 h a person must finish: unfinished, lost, or paid without their sale.',
          },
        },
        '/edge/v1/pos/terminal-payments/{attemptId}': {
          get: {
            operationId: 'readPosTerminalPayment',
            security: staff,
            parameters: [uuidParameter('attemptId')],
            responses: { 200: ok(c.PosTerminalPaymentSchema), ...errors },
            description:
              'One attempt of this desk; while it waits, the edge asks the terminal once per read (status, or actualize at most every 10 s for unknown). Its success is spent by POST pos/sales with tenders[].attempt_id.',
          },
        },
        '/edge/v1/pos/sales/{orderId}': {
          get: {
            operationId: 'readPosSale',
            security: staff,
            parameters: [uuidParameter('orderId')],
            responses: { 200: ok(c.PosSaleSchema), ...errors },
          },
        },
        '/edge/v1/staff/approvals': {
          post: {
            operationId: 'requestManagerApproval',
            security: staff,
            requestBody: body(c.ManagerApprovalRequestSchema),
            responses: {
              201: ok(c.ManagerApprovalSchema, 'One-time approval token, valid 120 s'),
              ...errors,
              401: response('Error', 'Invalid session, or wrong manager PIN'),
              403: response('Error', 'The PIN is not a shift manager'),
              429: {
                ...response('Error', 'AUTH_RATE_LIMITED: PIN backoff of this cash desk'),
                headers: { 'Retry-After': { schema: { type: 'string' } } },
              },
              503: response('Error', 'Local service unavailable'),
            },
            description:
              'The shift manager PIN on this cash desk (the terminal of the session) with the backoff of staff/pin. staff_id names the manager, or is the session staff itself: then the owner of the PIN must be a shift manager. The token is bound to the desk, action and subject hash and is spent once by the command that needs it.',
          },
        },
        '/edge/v1/pos/sales/{orderId}/void': {
          post: {
            operationId: 'voidPosSale',
            security: staff,
            parameters: [uuidParameter('orderId'), uuidParameter('Idempotency-Key', 'header')],
            requestBody: body(c.PosVoidRequestSchema),
            responses: {
              200: ok(c.PosSaleResultSchema, 'Order cancelled (version 2) and the sale returned'),
              ...errors,
              409: response(
                'Error',
                'ORDER_IN_PRODUCTION (the kitchen started: refund instead), DRAWER_INSUFFICIENT, APPROVAL_INVALID, CASH_SHIFT_REQUIRED, SERVICE_MODE_DISABLED, or CONFLICT (version, a refund already made, a recorded sale receipt with fiscal_sale_issued false, a sale receipt that was not required with fiscal_sale_issued true, idempotency). Until ErrorSchema lists the POS codes (CR pos-1) the body says CONFLICT.',
              ),
            },
            description:
              "Before the kitchen starts, with the approval 'void' for {order_id, amount_minor: total}: one transaction cancels the kitchen admission and the order, returns every tender in full at this desk's open sales shift (cash from its drawer) and records the return receipt (pending when fiscal_sale_issued, else not_required; a pending sale receipt then becomes not_required).",
          },
        },
        '/edge/v1/pos/sales/{orderId}/refunds': {
          post: {
            operationId: 'refundPosSale',
            security: staff,
            parameters: [uuidParameter('orderId'), uuidParameter('Idempotency-Key', 'header')],
            requestBody: body(c.PosRefundRequestSchema),
            responses: {
              201: ok(c.PosSaleSchema, 'Refund recorded; the order row is unchanged'),
              ...errors,
              409: response(
                'Error',
                'REFUND_LIMIT (above what a tender still holds, or 100 refunds), REFUND_NOT_SUPPORTED (aggregator, ChocoFood, staff meal, marketing), TERMINAL_AMOUNT_NOT_WHOLE, DRAWER_INSUFFICIENT, APPROVAL_INVALID, CASH_SHIFT_REQUIRED, SERVICE_MODE_DISABLED, or CONFLICT (voided sale, known refund_id, idempotency). Until ErrorSchema lists the POS codes (CR pos-1) the body says CONFLICT.',
              ),
            },
            description:
              "Full or partial amounts per tender with the approval 'refund' for {order_id, amount_minor: the refund}, at this desk's open sales shift; cash never above its drawer. The refund receipt is pending when the sale had a receipt, else not_required.",
          },
        },
        '/edge/v1/pos/fiscal-receipts/pending': {
          get: {
            operationId: 'listPendingFiscalReceipts',
            security: staff,
            parameters: [
              {
                name: 'shift_id',
                in: 'query',
                required: false,
                schema: { type: 'string', format: 'uuid' },
                description: 'Receipts of the sales and refunds of this shift (its closing gate).',
              },
            ],
            responses: { 200: ok(c.PosFiscalPendingSchema), ...errors },
            description:
              'Receipts still to be punched in the Webkassa cabinet, oldest first: of this cash desk for a cashier, of every desk for a shift manager.',
          },
        },
        '/edge/v1/pos/fiscal-receipts/{receiptId}/record': {
          post: {
            operationId: 'recordFiscalReceipt',
            security: staff,
            parameters: [uuidParameter('receiptId'), uuidParameter('Idempotency-Key', 'header')],
            requestBody: body(c.PosFiscalRecordRequestSchema),
            responses: {
              200: ok(c.PosFiscalReceiptSchema, 'The receipt record (a new version)'),
              ...errors,
              409: response(
                'Error',
                'APPROVAL_REQUIRED or APPROVAL_INVALID (correcting a recorded number), or CONFLICT (stale version, receipt not required, idempotency). Until ErrorSchema lists the POS codes (CR pos-1) the body says CONFLICT.',
              ),
            },
            description:
              "The Webkassa receipt number typed at the sale or later. Correcting a recorded number needs the approval 'fiscal_correct' for {order_id, amount_minor: the receipt amount}.",
          },
        },
        '/edge/v1/cash-shifts/{shiftId}/x-report': {
          get: {
            operationId: 'readCashShiftXReport',
            security: staff,
            parameters: [uuidParameter('shiftId')],
            responses: { 200: ok(c.PosShiftReportSchema), ...errors },
            description:
              'PickChick X report of a sales shift, computed now (not fiscal). 404 for a shift that did not open in pos_sale mode and on an edge without schema026.',
          },
        },
        '/edge/v1/cash-shifts/{shiftId}/z-report': {
          get: {
            operationId: 'readCashShiftZReport',
            security: staff,
            parameters: [uuidParameter('shiftId')],
            responses: {
              200: ok(c.PosShiftReportSchema),
              ...errors,
              409: response('Error', 'CONFLICT: the shift is still open'),
            },
            description:
              'PickChick Z report frozen when the sales shift closed (not fiscal). 404 for a shift that did not open in pos_sale mode.',
          },
        },
        // The close of a sales shift also takes the Kaspi terminal total and, with pending
        // receipts, the approval; an ordinary shift refuses both keys (400) as before.
        '/edge/v1/cash-shifts/{shiftId}/close': {
          post: {
            ...staffOperation('post', 'closeCashShift', 'CashShift', 'CashShiftClose', {
              idempotent: true,
              shiftId: true,
            }).post,
            requestBody: body(c.PosCashShiftCloseSchema),
            description:
              "terminal_reported_minor and approval only for a sales shift. With receipts of its sales and refunds pending, the approval 'shift_close_pending_fiscal' for {shift_id, amount_minor: their sum}, typed on the shift's own desk, is required (409 FISCAL_PENDING without it; until ErrorSchema lists the POS codes the body says CONFLICT). The shift closes, then its Z report is frozen.",
          },
        },
        // «Явки с кассы» (edge schema036, packages/contracts/src/pos-attendance.ts): the personal
        // shift of the signed-in person; not the cash shift. 404 on an edge without 036.
        '/edge/v1/pos/personal-shift': {
          get: {
            operationId: 'readPersonalShift',
            security: staff,
            responses: { 200: ok(c.PosPersonalShiftStateSchema), ...errors },
            description:
              'The open personal shift of the signed-in person, or null. 404 on an edge without schema036: the cash desk shows no personal shift.',
          },
        },
        '/edge/v1/pos/personal-shift/open': {
          post: {
            operationId: 'openPersonalShift',
            security: staff,
            parameters: [uuidParameter('Idempotency-Key', 'header')],
            requestBody: {
              required: false,
              content: {
                'application/json': {
                  schema: { type: 'object', additionalProperties: false, maxProperties: 0 },
                },
              },
            },
            responses: {
              200: ok(c.PosPersonalShiftStateSchema, 'The open personal shift'),
              ...errors,
            },
            description:
              "«Начать смену». One transaction: the shift, its 'in' attendance mark and the posSales event of kind 'attendance'. While a shift of this person is open it is returned as it is, with no second mark. Selling never needs a personal shift.",
          },
        },
        '/edge/v1/pos/personal-shift/close': {
          post: {
            operationId: 'closePersonalShift',
            security: staff,
            parameters: [uuidParameter('Idempotency-Key', 'header')],
            requestBody: body(c.PosPersonalShiftCloseSchema),
            responses: {
              200: ok(c.PosPersonalShiftCloseResultSchema, 'The closed personal shift'),
              ...errors,
              409: response('Error', 'PERSONAL_SHIFT_NOT_OPEN, or CONFLICT (idempotency)'),
            },
            description:
              "«Закончить смену»: the person's own open shift, named by its id, with its 'out' attendance mark and posSales event.",
          },
        },
        '/edge/v1/pos/personal-shifts': {
          get: {
            operationId: 'listOpenPersonalShifts',
            security: staff,
            responses: { 200: ok(c.PosPersonalShiftListSchema), ...errors },
            description: 'Open personal shifts of the branch with names; shift manager only (403).',
          },
        },
        '/edge/v1/pos/personal-shift/close-other': {
          post: {
            operationId: 'closeOtherPersonalShift',
            security: staff,
            parameters: [uuidParameter('Idempotency-Key', 'header')],
            requestBody: body(c.PosPersonalShiftCloseSchema),
            responses: {
              200: ok(c.PosPersonalShiftCloseResultSchema, 'The closed personal shift'),
              ...errors,
              409: response('Error', 'PERSONAL_SHIFT_NOT_OPEN, or CONFLICT (idempotency)'),
            },
            description:
              "A shift manager closes someone's forgotten open shift; its 'out' attendance mark names closed_by_staff_id (403 for any other role).",
          },
        },
      };
    })()),
    // cutover:pos end
    '/edge/v1/orders/{orderId}': staffOperation('get', 'readLocalOrder', 'LocalOrder', undefined, {
      orderId: true,
    }),
    '/edge/v1/orders/{orderId}/cancel': staffOperation(
      'post',
      'cancelUnpaidLocalOrder',
      'LocalOrder',
      'CancelLocalOrder',
      { idempotent: true, orderId: true },
    ),
    '/edge/v1/ordering': staffOperation('get', 'readLocalOrdering', 'OrderingState'),
    '/edge/v1/availability/stops/{variantId}': staffOperation(
      'get',
      'readLocalStop',
      'StopState',
      undefined,
      { variantId: true },
    ),
    '/edge/v1/ordering/open': staffOperation(
      'post',
      'openLocalOrdering',
      'OrderingState',
      'OrderingCommand',
      { idempotent: true },
    ),
    '/edge/v1/ordering/close': staffOperation(
      'post',
      'closeLocalOrdering',
      'OrderingState',
      'OrderingCommand',
      { idempotent: true },
    ),
    '/edge/v1/availability/stops': {
      ...staffOperation('get', 'listLocalStops', 'StopList'),
      ...staffOperation('post', 'setLocalStop', 'StopState', 'StopCommand', { idempotent: true }),
    },
    '/internal/v1/edge/sync/pull': {
      get: {
        ...get('pullPendingMenu', 'MenuPull', {
          401: response('Error', 'Invalid or inactive device identity'),
        }).get,
        security: [{ deviceBearer: [], deviceId: [] }],
        description:
          'Returns the oldest unacknowledged event for the authenticated edge branch, or null. Repeated delivery is expected. No caller cursor is accepted.',
      },
    },
    '/internal/v1/edge/sync/ack': {
      post: {
        operationId: 'acknowledgeAppliedMenu',
        security: [{ deviceBearer: [], deviceId: [] }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/MenuAck' } } },
        },
        responses: {
          200: response('AckReceipt'),
          400: response('Error', 'Malformed acknowledgment'),
          401: response('Error', 'Invalid or inactive device identity'),
          404: response('Error', 'Event outside device branch or missing'),
          409: response('Error', 'Sequence, release or checksum mismatch'),
          413: response('Error', 'Request body exceeds HTTP limit'),
          500: response('Error', 'Internal error'),
        },
        description:
          'Edge sends only after durable local commit. Cloud activates the release and stores the ACK in one transaction. Duplicate ACK is safe.',
      },
    },
  },
  components: {
    securitySchemes: {
      deviceBearer: {
        type: 'http',
        scheme: 'bearer',
        description: 'Local provisioned 256-bit device key; revocable and expiring.',
      },
      deviceId: { type: 'apiKey', in: 'header', name: 'X-Device-Id' },
      staffBearer: {
        type: 'http',
        scheme: 'bearer',
        description: 'Local staff session secret, distinct from cloud device credentials.',
      },
      staffSession: { type: 'apiKey', in: 'header', name: 'X-Staff-Session-Id' },
    },
    schemas: {
      FarmState: jsonSchema(FarmStateSchema),
      FarmCommand: jsonSchema(FarmCommandSchema),
      FarmRequest: jsonSchema(FarmRequestSchema),
      FarmSnapshot: {
        type: 'object',
        required: ['state', 'serverNow'],
        additionalProperties: false,
        properties: {
          state: { $ref: '#/components/schemas/FarmState' },
          serverNow: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        },
      },
      FarmError: {
        type: 'object',
        required: ['code'],
        additionalProperties: false,
        properties: {
          code: { type: 'string' },
          state: { $ref: '#/components/schemas/FarmState' },
          minimumProtocol: { type: 'integer', enum: [2] },
          message: { type: 'string' },
        },
      },

      Branch: jsonSchema(BranchSchema),
      Capabilities: jsonSchema(CapabilitiesSchema),
      BranchList: {
        type: 'object',
        additionalProperties: false,
        required: ['branches'],
        properties: { branches: { type: 'array', items: { $ref: '#/components/schemas/Branch' } } },
      },
      MenuSnapshot: jsonSchema(MenuSnapshotSchema),
      Health: jsonSchema(HealthSchema),
      Readiness: jsonSchema(ReadinessSchema),
      Error: jsonSchema(ErrorSchema),
      MenuPublished: jsonSchema(MenuPublishedSchema),
      MenuPull: jsonSchema(MenuPullSchema),
      MenuAck: jsonSchema(MenuAckSchema),
      AckReceipt: jsonSchema(AckReceiptSchema),
      StaffSession: jsonSchema(StaffSessionSchema),
      StaffCredential: jsonSchema(StaffCredentialSchema),
      StaffLogin: jsonSchema(StaffLoginSchema),
      StaffPinLogin: jsonSchema(StaffPinLoginSchema),
      CashMovementInput: jsonSchema(CashMovementInputSchema),
      StopList: jsonSchema(StopListSchema),
      EdgeCloudLink: jsonSchema(EdgeCloudLinkSchema),
      Cart: jsonSchema(CartSchema),
      Quote: jsonSchema(QuoteSchema),
      LocalOrder: jsonSchema(LocalOrderSchema),
      LocalOrderList: jsonSchema(LocalOrderListSchema),
      CashShift: jsonSchema(CashShiftSchema),
      CashShiftOpen: jsonSchema(CashShiftOpenSchema),
      CashShiftClose: jsonSchema(CashShiftCloseSchema),
      CashShiftCurrent: jsonSchema(CashShiftCurrentSchema),
      CashShiftList: jsonSchema(CashShiftListSchema),
      CreateLocalOrder: jsonSchema(CreateLocalOrderSchema),
      CancelLocalOrder: jsonSchema(CancelLocalOrderSchema),
      OrderingCommand: jsonSchema(OrderingCommandSchema),
      OrderingState: jsonSchema(OrderingStateSchema),
      StopCommand: jsonSchema(StopCommandSchema),
      StopState: jsonSchema(StopStateSchema),
    },
  },
};

// Keep the public TEST contract generated from the same browser-safe schemas
// used by the native client, kiosk, kitchen and runtime validation.
openapi.components.securitySchemes.testBearer = {
  type: 'http',
  scheme: 'bearer',
  description:
    'Opaque expiring TEST customer or station credential; staff issuance is trusted CLI only.',
};
for (const [name, schema] of Object.entries(testContracts)) {
  if (name.endsWith('Schema') && name !== 'TestActorSchema')
    openapi.components.schemas[name.replace(/Schema$/, '')] = jsonSchema(schema);
}
function testOperation(method, operationId, result, input, options = {}) {
  const parameters = (options.path ?? []).map((name) => ({
    name,
    in: 'path',
    required: true,
    schema: { type: 'string', format: 'uuid' },
  }));
  parameters.push({
    name: 'catalog_version',
    in: 'query',
    required: false,
    description:
      'Response representation. Omit for strict build-3 compatibility (mockup-v0.2). Select mockup-v0.3 for descriptions, nutrition, variants and selected options. Existing immutable snapshots retain their original version; v0.2 responses project newer choices into readable names without rewriting stored data. Quote input chooses its own catalog version.',
    schema: { type: 'string', enum: ['mockup-v0.2', 'mockup-v0.3'], default: 'mockup-v0.2' },
  });
  parameters.push({
    name: 'number_format',
    in: 'query',
    required: false,
    description:
      'Select daily for a persistent branch-local order number starting at 1 when a new operational shift opens; the parameter name is retained for compatibility. Omit to preserve legacy global T-number responses. UUID remains the order identity.',
    schema: { type: 'string', enum: ['daily'] },
  });
  if (options.idempotent)
    parameters.push({
      name: 'Idempotency-Key',
      in: 'header',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    });
  return {
    [method]: {
      operationId,
      tags: ['Synthetic TEST'],
      description: `Only available when TEST_ORDER_FLOW_ENABLED=true. ${options.roles ?? 'Synthetic customer data only.'}`,
      security: options.public ? [] : [{ testBearer: [] }],
      parameters,
      ...(input
        ? {
            requestBody: {
              required: true,
              content: {
                'application/json': { schema: { $ref: `#/components/schemas/${input}` } },
              },
            },
          }
        : {}),
      responses: {
        [options.status ?? 200]: response(result),
        400: response('Error', 'Invalid input'),
        401: response('Error', 'Missing or expired TEST credential'),
        403: response('Error', 'Wrong station role'),
        404: response('Error', 'TEST gate disabled or resource outside actor scope'),
        409: response(
          'Error',
          'Stale version, expired quote, idempotency conflict or unresolved simulation',
        ),
        413: response('Error', 'Body exceeds limit'),
        429: response('Error', 'Durable synthetic quota reached'),
        500: response('Error', 'Internal error'),
        503: response('Error', 'Synthetic branch unavailable'),
      },
    },
  };
}
Object.assign(openapi.paths, {
  '/v1/test/catalog': testOperation('get', 'getTestCatalog', 'TestCatalog', undefined, {
    public: true,
  }),
  '/v1/test/sessions': testOperation(
    'post',
    'createTestSession',
    'TestSession',
    'TestSessionInput',
    {
      public: true,
      status: 201,
      roles:
        'Mobile requires customerBearer when phone_auth is enabled. Verified customers reuse their own actor; anonymous history is never adopted. Kiosk remains a separate pilot channel.',
    },
  ),
  '/v1/test/quotes': testOperation('post', 'quoteTestCart', 'TestQuote', 'TestCart', {
    idempotent: true,
    status: 201,
  }),
  '/v1/test/sessions/continue': testOperation(
    'post',
    'continueTestSession',
    'TestSession',
    'TestContinueSessionInput',
    {
      roles:
        'Explicit continuation for an unrevoked customer with no active or unknown orders. Same actor/token/history/quotas; expired access extends by two hours, active access is unchanged.',
    },
  ),
  '/v1/test/orders': {
    ...testOperation('get', 'listOwnTestOrders', 'TestOrders'),
    ...testOperation('post', 'createTestOrder', 'TestOrder', 'TestCreateOrder', {
      idempotent: true,
      status: 201,
    }),
  },
  '/v1/test/combo-progress': testOperation(
    'get',
    'readOwnPracticeComboProgress',
    'TestComboProgress',
    undefined,
    {
      roles:
        'Verified customer only. Server journal of future fulfilled single combos in the practice namespace. No commercial entitlement or redemption.',
    },
  ),
  '/v1/test/history': testOperation('get', 'listOwnTestHistory', 'TestHistory', undefined, {
    roles:
      'Customer only. Finished orders, newest first, twenty per page. Optional before UUID must belong to this customer.',
  }),
  '/v1/test/orders/{orderId}/feedback': {
    ...testOperation('get', 'readOwnTestFeedback', 'TestFeedback', undefined, {
      path: ['orderId'],
    }),
    ...testOperation('post', 'submitOwnTestFeedback', 'TestFeedback', 'TestFeedbackInput', {
      path: ['orderId'],
      idempotent: true,
    }),
  },
  '/v1/test/orders/watch': testOperation(
    'post',
    'watchOwnTestOrders',
    'TestOrders',
    'TestOrderWatch',
    {
      roles:
        'Customer only. Event-driven wait up to 20s for own committed order versions; snapshot on reconnect. Read-only, no idempotency key.',
    },
  ),
  '/v1/test/orders/{orderId}': testOperation('get', 'readTestOrder', 'TestOrder', undefined, {
    path: ['orderId'],
  }),
  '/v1/test/orders/{orderId}/simulated-payment': testOperation(
    'post',
    'simulateTestPayment',
    'TestOrder',
    'TestPayment',
    { path: ['orderId'], idempotent: true },
  ),
  '/v1/test/orders/{orderId}/cancel': testOperation(
    'post',
    'cancelTestOrder',
    'TestOrder',
    'TestCancellation',
    {
      path: ['orderId'],
      idempotent: true,
      roles: 'Owning customer or manager; no financial refund is produced.',
    },
  ),
  '/v1/test/orders/{orderId}/resolve-payment': testOperation(
    'post',
    'resolveTestPayment',
    'TestOrder',
    'TestResolvePayment',
    { path: ['orderId'], idempotent: true, roles: 'Manager only.' },
  ),
  '/v1/test/kitchen': testOperation('get', 'listTestKitchen', 'TestKitchen', undefined, {
    roles: 'Prep, assembly or manager.',
  }),
  '/v1/test/orders/{orderId}/tasks/{taskId}/complete': testOperation(
    'post',
    'completeTestKitchenTask',
    'TestOrder',
    'TestVersion',
    {
      path: ['orderId', 'taskId'],
      idempotent: true,
      roles: 'Assigned station or manager. Assembly requires all mandatory preparation.',
    },
  ),
  '/v1/test/orders/{orderId}/handoff': testOperation(
    'post',
    'handoffTestOrder',
    'TestOrder',
    'TestVersion',
    { path: ['orderId'], idempotent: true, roles: 'Assembly or manager. Requires ready state.' },
  ),
  '/v1/test/display': testOperation('get', 'readTestDisplay', 'TestDisplay', undefined, {
    roles:
      'Display or manager. Returns public order numbers only. Optional shift_context=1 adds shift_number with number_format=daily for duplicate numbers across shifts.',
  }),
  '/v1/test/shift': testOperation(
    'get',
    'readTestServiceShift',
    'TestServiceShiftCurrent',
    undefined,
    {
      roles:
        'Manager only. Current operational shift of the synthetic cloud queue; independent of Windows cash shifts.',
    },
  ),
  '/v1/test/shift/open': testOperation(
    'post',
    'openTestServiceShift',
    'TestServiceShiftCurrent',
    'TestServiceShiftChange',
    {
      roles:
        'Manager only. Checks previous shift and version; starts numbering at 1. Null previous identity is valid only before the first shift.',
      idempotent: true,
      status: 201,
    },
  ),
  '/v1/test/shift/close': testOperation(
    'post',
    'closeTestServiceShift',
    'TestServiceShiftCurrent',
    'TestServiceShiftChange',
    {
      roles:
        'Manager only. Stops new orders; existing orders can still complete. Requires the open shift identity and version.',
      idempotent: true,
      status: 201,
    },
  ),
  '/v1/test/manager/orders': testOperation(
    'get',
    'listManagedTestOrders',
    'TestOrders',
    undefined,
    { roles: 'Manager only.' },
  ),
});

Object.assign(openapi.components.schemas, {
  Customer: jsonSchema(CustomerSchema),
  CustomerSession: jsonSchema(CustomerSessionSchema),
  CustomerPatch: jsonSchema(CustomerPatchSchema),
  OtpRequest: jsonSchema(OtpRequestSchema),
  OtpVerify: jsonSchema(OtpVerifySchema),
  OtpResponse: jsonSchema(OtpResponseSchema),
  RefreshRequest: jsonSchema(RefreshRequestSchema),
  CustomerMe: {
    type: 'object',
    additionalProperties: false,
    required: ['customer'],
    properties: {
      customer: { $ref: '#/components/schemas/Customer' },
      legal: jsonSchema(CustomerLegalSchema),
    },
  },
  CustomerOk: {
    type: 'object',
    additionalProperties: false,
    required: ['ok'],
    properties: { ok: { const: true } },
  },
  CustomerAuthConfig: {
    type: 'object',
    additionalProperties: false,
    required: ['enabled', 'consent_version', 'terms_url', 'privacy_url'],
    properties: {
      enabled: { type: 'boolean' },
      delivery_consent_required: { type: 'boolean' },
      channels: {
        type: 'array',
        minItems: 1,
        uniqueItems: true,
        items: { type: 'string', enum: ['sms', 'telegram'] },
      },
      consent_version: { type: ['string', 'null'] },
      terms_url: { type: ['string', 'null'], format: 'uri' },
      privacy_url: { type: ['string', 'null'], format: 'uri' },
    },
  },
});
openapi.components.securitySchemes.customerBearer = {
  type: 'http',
  scheme: 'bearer',
  description:
    'Opaque short-lived customer access token. Refresh rotation is persisted and revocable; no calendar or inactivity logout.',
};
function customerOperation(operationId, result, input, authenticated = false, status = 200) {
  return {
    operationId,
    tags: ['Customer identity'],
    security: authenticated ? [{ customerBearer: [] }] : [],
    description:
      'Separate from synthetic TEST ordering. Disabled by default. Responses are no-store; keys and OTP never appear in logs. Persist device/request UUIDs before mutation, and repeat exact input after an unknown response.',
    ...(input
      ? {
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: `#/components/schemas/${input}` } } },
          },
        }
      : {}),
    responses: {
      [status]: response(result),
      400: response('Error', 'Invalid input or changed consent version'),
      401: response('Error', 'Unverified code or revoked/expired access'),
      409: response('Error', 'Conflicting or consumed command'),
      413: response('Error', 'Request too large'),
      429: response('Error', 'Durable OTP or SMS budget limit'),
      503: response('Error', 'Identity disabled or provider unavailable'),
      500: response('Error', 'Internal error'),
    },
  };
}
Object.assign(openapi.paths, {
  '/v1/auth/config': { get: customerOperation('getCustomerAuthConfig', 'CustomerAuthConfig') },
  '/v1/auth/otp/request': {
    post: customerOperation('requestCustomerOtp', 'OtpResponse', 'OtpRequest', false, 202),
  },
  '/v1/auth/otp/verify': {
    post: customerOperation('verifyCustomerOtp', 'CustomerSession', 'OtpVerify'),
  },
  '/v1/auth/refresh': {
    post: customerOperation('refreshCustomerSession', 'CustomerSession', 'RefreshRequest'),
  },
  '/v1/auth/logout': { post: customerOperation('logoutCustomer', 'CustomerOk', undefined, true) },
  '/v1/customers/me': {
    get: customerOperation('getCustomerProfile', 'CustomerMe', undefined, true),
    patch: customerOperation('patchCustomerProfile', 'CustomerMe', 'CustomerPatch', true),
    delete: customerOperation('deleteCustomerAccount', 'CustomerOk', undefined, true),
  },
});

for (const [name, schema] of Object.entries({
  CustomerComboRewardsSchema,
  CatalogStateSchema,
  CatalogBranchesSchema,
  CatalogPublicSchema,
  CatalogMobileStorefrontSchema,
  CatalogSaveSchema,
  CatalogSeedSchema,
  CatalogPublishSchema,
}))
  openapi.components.schemas[name.replace(/Schema$/, '')] = jsonSchema(schema);
openapi.components.securitySchemes.catalogManagerBearer = {
  type: 'http',
  scheme: 'bearer',
  description:
    'Opaque manager credential issued only through the trusted operator CLI; restricted to explicitly assigned branches.',
};
function catalogOperation(operationId, result, input, branch = true, publicRead = false) {
  return {
    operationId,
    tags: ['Catalog'],
    security: publicRead ? [] : [{ catalogManagerBearer: [] }],
    description:
      'Versioned neutral catalog; publication does not enable checkout or replace the old TEST catalog. Mutations require persisted request_id and exact expected revisions. Draft payload is at most 256 KiB; HTTP PUT is capped at 320 KiB. Every response is no-store.',
    ...(branch
      ? {
          parameters: [
            {
              name: 'branchId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
        }
      : {}),
    ...(input
      ? {
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: `#/components/schemas/${input}` } } },
          },
        }
      : {}),
    responses: {
      200: response(result),
      400: response('Error', 'Invalid catalog or input'),
      401: response('Error', 'Invalid manager credential'),
      403: response('Error', 'Branch is outside assigned scope'),
      404: response('Error', 'Unknown branch or no publication'),
      409: response('Error', 'Revision or idempotency conflict'),
      413: response('Error', 'Request too large'),
      429: response('Error', 'HTTP capacity exceeded'),
      503: response('Error', 'Editor disabled'),
      500: response('Error', 'Internal error'),
    },
  };
}
Object.assign(openapi.paths, {
  '/v1/admin/catalog/branches': {
    get: catalogOperation('listCatalogManagerBranches', 'CatalogBranches', undefined, false),
  },
  '/v1/admin/catalog/branches/{branchId}': {
    get: catalogOperation('readCatalogDraft', 'CatalogState'),
  },
  '/v1/admin/catalog/branches/{branchId}/draft/seed': {
    post: catalogOperation('seedMockupCatalogDraft', 'CatalogState', 'CatalogSeed'),
  },
  '/v1/admin/catalog/branches/{branchId}/draft': {
    put: catalogOperation('saveCatalogDraft', 'CatalogState', 'CatalogSave'),
  },
  '/v1/admin/catalog/branches/{branchId}/publish': {
    post: catalogOperation('publishCatalogDraft', 'CatalogState', 'CatalogPublish'),
  },
  '/v1/customer-checkout/combo-rewards': {
    get: customerOperation('getCustomerComboRewards', 'CustomerComboRewards', undefined, true),
  },
  '/v1/customer-checkout/catalog': {
    get: catalogOperation(
      'readMobilePublishedCatalog',
      'CatalogMobileStorefront',
      undefined,
      false,
      true,
    ),
  },
  '/v1/catalog/branches/{branchId}': {
    get: catalogOperation('readPublishedCatalog', 'CatalogPublic', undefined, true, true),
  },
});

// Staff-only LAN kitchen. No cloud ingress, setup or payment contract is exposed.
Object.assign(openapi.components.schemas, {
  FulfillmentConfig: jsonSchema(FulfillmentConfigSchema),
  FulfillmentSummary: jsonSchema(FulfillmentSummarySchema),
  FulfillmentKitchenOrder: jsonSchema(FulfillmentKitchenOrderSchema),
  FulfillmentOrder: jsonSchema(FulfillmentOrderSchema),
  FulfillmentKitchen: jsonSchema(FulfillmentKitchenSchema),
  FulfillmentStations: jsonSchema(FulfillmentStationsSchema),
  FulfillmentDisplay: jsonSchema(FulfillmentDisplaySchema),
  FulfillmentAction: jsonSchema(FulfillmentActionSchema),
  FulfillmentRestoreDecision: jsonSchema(FulfillmentRestoreDecisionSchema),
  FulfillmentRestoreResult: jsonSchema(FulfillmentRestoreResultSchema),
});
openapi.components.securitySchemes.staffTerminal = {
  type: 'apiKey',
  in: 'header',
  name: 'X-Terminal-Id',
  description: 'Must match the active staff session terminal; does not replace the bearer secret.',
};
function fulfillmentOperation(method, operationId, result, input, options = {}, parameters = []) {
  const operation = staffOperation(method, operationId, result, input, options)[method];
  operation.security = [{ staffBearer: [], staffSession: [], staffTerminal: [] }];
  operation.parameters.push(...parameters);
  operation.description =
    'Local edge only, EDGE_FULFILLMENT_ENABLED required. Kitchen/shift_manager session, own branch and active terminal. Responses are no-store and bounded to 3 MiB; commands to 16 KiB. No payment or cloud admission authority.';
  operation.responses[503] = response('Error', 'Device binding or service unavailable');
  return { [method]: operation };
}
const stationParameter = {
  name: 'stationId',
  in: 'query',
  required: false,
  description:
    'Required for kitchen staff; must be assigned to that staff. Shift manager may omit to read its whole branch.',
  schema: { type: 'string', format: 'uuid' },
};
const limitParameter = {
  name: 'limit',
  in: 'query',
  required: false,
  schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
};
Object.assign(openapi.paths, {
  '/edge/v1/fulfillment/config': get('getLocalFulfillmentConfig', 'FulfillmentConfig'),
  '/edge/v1/fulfillment/stations': fulfillmentOperation(
    'get',
    'getLocalFulfillmentStations',
    'FulfillmentStations',
  ),
  '/edge/v1/fulfillment/kitchen': fulfillmentOperation(
    'get',
    'getLocalKitchenQueue',
    'FulfillmentKitchen',
    undefined,
    {},
    [
      stationParameter,
      limitParameter,
      {
        name: 'afterOrderId',
        in: 'query',
        required: false,
        schema: { type: 'string', format: 'uuid' },
        description: 'Continue the returned cursor until null; begin again for the next poll.',
      },
    ],
  ),
  '/edge/v1/fulfillment/orders/{orderId}': fulfillmentOperation(
    'get',
    'getLocalFulfillmentOrder',
    'FulfillmentOrder',
    undefined,
    { orderId: true },
    [stationParameter],
  ),
  '/edge/v1/fulfillment/orders/{orderId}/restore-review': fulfillmentOperation(
    'post',
    'reviewRestoredLocalTicket',
    'FulfillmentRestoreResult',
    'FulfillmentRestoreDecision',
    { orderId: true },
  ),
  '/edge/v1/fulfillment/orders/{orderId}/actions': fulfillmentOperation(
    'post',
    'actOnLocalFulfillment',
    'FulfillmentSummary',
    'FulfillmentAction',
    { orderId: true, idempotent: true },
  ),
  '/edge/v1/fulfillment/display': fulfillmentOperation(
    'get',
    'getLocalFulfillmentDisplay',
    'FulfillmentDisplay',
    undefined,
    {},
    [
      limitParameter,
      {
        name: 'afterNumber',
        in: 'query',
        required: false,
        schema: { type: 'string', pattern: '^(0|[1-9][0-9]{0,18})$', default: '0' },
        description:
          'PostgreSQL bigint decimal, at most 9223372036854775807. Response has only number/state and cursor.',
      },
    ],
  ),
});
// cutover:kds begin
// Cutover KDS (contracts section 5.4). The edge serves these only while its KDS layout is enabled.
{
  const kds = await import('@pickchick/contracts');
  Object.assign(openapi.components.schemas, {
    KdsLayout: jsonSchema(kds.KdsLayoutSchema),
    FulfillmentLayout: jsonSchema(kds.FulfillmentLayoutSchema),
    KdsBreading: jsonSchema(kds.KdsBreadingSchema),
    CourierIncidentRequest: jsonSchema(kds.CourierIncidentRequestSchema),
    CourierIncident: jsonSchema(kds.CourierIncidentSchema),
    CourierIncidentList: jsonSchema(kds.CourierIncidentListSchema),
  });
  Object.assign(openapi.paths, {
    '/edge/v1/fulfillment/layout': fulfillmentOperation(
      'get',
      'getLocalKdsLayout',
      'FulfillmentLayout',
    ),
    '/edge/v1/fulfillment/kds/breading': fulfillmentOperation(
      'get',
      'getLocalKdsBreading',
      'KdsBreading',
      undefined,
      {},
      [limitParameter],
    ),
    '/edge/v1/fulfillment/incidents': {
      ...fulfillmentOperation(
        'get',
        'listLocalCourierIncidents',
        'CourierIncidentList',
        undefined,
        {},
        [
          {
            name: 'scope',
            in: 'query',
            required: true,
            schema: { type: 'string', enum: ['open', 'today'] },
            description:
              'open: the "manager called" banner (recorded in the last 30 minutes, order still live); today: the journal of the Asia/Almaty day.',
          },
        ],
      ),
      ...fulfillmentOperation(
        'post',
        'recordLocalCourierIncident',
        'CourierIncident',
        'CourierIncidentRequest',
        { status: 201, idempotent: true },
      ),
    },
  });
  openapi.paths['/edge/v1/fulfillment/incidents'].get.description +=
    ' Courier protocol refusals of the point, newest first, at most 200. 404 while the KDS layout is off.';
  openapi.paths['/edge/v1/fulfillment/incidents'].post.description +=
    ' Records a courier protocol refusal (insert-only journal, no cloud event). Idempotency-Key is the incident id: the same staff, terminal and body replay the stored record, anything else under that key is 409. A kitchen login needs access to the order finishing station (else station 3, else 2 of the layout); a managed screen must be an assembly screen. 404 while the KDS layout is off.';
  openapi.paths['/edge/v1/fulfillment/orders/{orderId}/actions'].post.description +=
    ' Cutover KDS-4: while the KDS layout is on, the handoff of an aggregator order requires handover {numberMatched, courierAccepted, photoTaken} all true (400 HANDOVER_MARKS_REQUIRED otherwise) and writes the courier handover journal row in the same transaction; marks on any other order or with the layout off are 400.';
  openapi.paths['/edge/v1/fulfillment/layout'].get.description +=
    ' KDS layout of the point: {enabled:false} while kds_settings.layout_enabled is off or schema027 is missing (the kitchen client keeps its old screen); otherwise the layout version, shift mode, the KDS stations and the stations of the requesting terminal (0..2 screens). An older edge answers 404.';
  openapi.paths['/edge/v1/fulfillment/kds/breading'].get.description +=
    ' Breading station 6 view: prep terminal and access to the breading station. Accepted or in-production orders, oldest first, whose open assembly table tasks hold breading products; fingers only when the layout counts them. 404 while the KDS layout is off.';
}
// cutover:kds end

openapi.paths['/edge/v1/fulfillment/orders/{orderId}/restore-review'].post.description =
  'Local edge only. Shift manager for this branch and an active non-display terminal. Immutable decision with reason, epoch, expected version and body commandId. Resume allows local kitchen work; retire suppresses it. Neither changes canonical state, payment or handoff. Exact body retry returns the original decision.';

Object.assign(openapi.components.schemas, {
  FulfillmentTransportPullRequest: jsonSchema(PullRequestSchema),
  FulfillmentTransportPullResponse: jsonSchema(PullResponseSchema),
  FulfillmentTransportAck: jsonSchema(TransportAckSchema),
  FulfillmentTransportEvent: jsonSchema(TransportEdgeEventSchema),
  FulfillmentTransportReceipt: jsonSchema(TransportReceiptSchema),
});
for (const [path, operationId, input, result, description] of [
  [
    'pull',
    'pullCommercialFulfillment',
    'FulfillmentTransportPullRequest',
    'FulfillmentTransportPullResponse',
    'Claims one eligible admission/authorization event for the authenticated pinned edge. Lease ownership and expiry are required; no bank, fiscal or refund events can be claimed.',
  ],
  [
    'ack',
    'acknowledgeCommercialFulfillment',
    'FulfillmentTransportAck',
    'FulfillmentTransportReceipt',
    'Called only after durable edge inbox/domain commit. The event and original worker/lease are immutable; an expired lease requires reclaim, never deletion of the reservation.',
  ],
  [
    'events',
    'recordEdgeFulfillment',
    'FulfillmentTransportEvent',
    'FulfillmentTransportReceipt',
    'Authenticated immutable versioned edge fact. Admission uses actual device credentials; order/task observations never overwrite commercial money or award loyalty. Reordered facts cannot lower projection versions.',
  ],
])
  openapi.paths['/internal/v1/edge/fulfillment/' + path] = {
    post: {
      operationId,
      description:
        description +
        ' Disabled by default, private transport only; not routed by the public gateway. Requests at most 64 KiB and responses at most 1,300,000 bytes.',
      security: [{ deviceBearer: [], deviceId: [] }],
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/' + input } } },
      },
      responses: {
        200: response(result),
        400: response('Error', 'Invalid request'),
        401: response('Error', 'Invalid, expired or revoked device'),
        403: response('Error', 'Device binding mismatch'),
        404: response('Error', 'Disabled or missing'),
        409: response('Error', 'Lease, immutable event or version conflict'),
        413: response('Error', 'Request exceeds 64 KiB'),
        503: response('Error', 'Transport unavailable'),
        500: response('Error', 'Internal error'),
      },
    },
  };

Object.assign(openapi.components.schemas, {
  PosOrderSyncEvent: jsonSchema(PosOrderEventSchema),
  PosKitchenSyncEvent: jsonSchema(PosKitchenEventSchema),
  PosOrderSyncReceipt: jsonSchema(PosOrderReceiptSchema),
});
openapi.paths['/internal/v1/edge/pos-orders/events'] = {
  post: {
    operationId: 'observeEdgePosOrder',
    description:
      'Private, disabled-by-default unpaid POS lifecycle observation. Authenticated edge/branch/producer binding; immutable envelope hash, producer sequence identity and strict per-order commercial create v1 then cancel v2, or kitchen version+1. Kitchen has a separate immutable inbox and requires the unpaid commercial snapshot/owner hash. Sequence gaps across different orders are allowed. Never authorizes payment, fiscalization or kitchen admission. Not routed by the public gateway. Maximum accepted event 96 KiB; response 8 KiB.',
    security: [{ deviceBearer: [], deviceId: [] }],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            oneOf: [
              { $ref: '#/components/schemas/PosOrderSyncEvent' },
              { $ref: '#/components/schemas/PosKitchenSyncEvent' },
            ],
          },
        },
      },
    },
    responses: {
      200: response('PosOrderSyncReceipt'),
      400: response('Error', 'Malformed, oversized or unsupported event'),
      401: response('Error', 'Invalid, expired or revoked device'),
      403: response('Error', 'Device, branch or producer binding mismatch'),
      404: response('Error', 'Feature disabled'),
      409: response('Error', 'Changed duplicate, snapshot or order version conflict'),
      413: response('Error', 'Global HTTP body limit exceeded'),
      500: response('Error', 'Internal error'),
    },
  },
};
// cutover:cloud begin
// posSales stream of the cashier edge (contracts 5.6, cutover CC-4; CR cloud-2 section 3).
Object.assign(openapi.components.schemas, {
  PosSaleBatch: jsonSchema(PosSaleBatchSchema),
  PosSaleBatchResult: jsonSchema(PosSaleBatchResultSchema),
});
openapi.paths['/internal/v1/edge/pos-orders/sales'] = {
  post: {
    operationId: 'receiveEdgePosSales',
    description:
      'Private, disabled-by-default (CLOUD_POS_SALES_SYNC_ENABLED) posSales stream of paid POS sales, voids, refunds, Webkassa receipt records and Z reports of the cashier edge (contracts 5.6). Up to 50 events in edge sequence order; {events: []} is the support probe. Each event commits on its own and is acknowledged only after COMMIT; the answer is the accepted prefix, the first refused event ends it as rejected CONFLICT or INVALID_EVENT. 404 without the flag or schema073. Not routed by the public gateway.',
    security: [{ deviceBearer: [], deviceId: [] }],
    requestBody: {
      required: true,
      content: { 'application/json': { schema: { $ref: '#/components/schemas/PosSaleBatch' } } },
    },
    responses: {
      200: response('PosSaleBatchResult'),
      400: response(
        'Error',
        'Malformed batch, query string, over 50 events or 96 KiB, unordered sequences',
      ),
      401: response('Error', 'Invalid, expired or revoked device'),
      403: response('Error', 'Inactive POS sync binding or another branch'),
      404: response('Error', 'Feature disabled or schema073 missing'),
      413: response('Error', 'Global HTTP body limit exceeded'),
      500: response('Error', 'Internal error'),
    },
  },
};
// cutover:cloud end

// Station plans for the cashier edge (cloud070, stage 2 lane cfg).
Object.assign(openapi.components.schemas, {
  StationPlanPullRequest: jsonSchema(StationPlanPullRequestSchema),
  StationPlanPullResponse: jsonSchema(StationPlanPullResponseSchema),
  StationPlanReceipt: jsonSchema(StationPlanReceiptSchema),
  StationPlanReceiptResult: jsonSchema(StationPlanReceiptResultSchema),
});
for (const [path, operationId, input, result, description] of [
  [
    'pull',
    'pullStationPlan',
    'StationPlanPullRequest',
    'StationPlanPullResponse',
    'Records the plan the authenticated edge serves and its local kitchen stations, then returns the newest station plan of its branch unless the edge already answered for it (null otherwise). Repeated delivery is expected; report_only never hands out a plan.',
  ],
  [
    'receipt',
    'recordStationPlanReceipt',
    'StationPlanReceipt',
    'StationPlanReceiptResult',
    'Edge verdict after its durable local commit: applied, or rejected with a reason while the previous plan stays active. Version and checksum must match; an identical repeat returns the same answer, a different verdict for the same plan conflicts.',
  ],
])
  openapi.paths['/internal/v1/edge/station-plans/' + path] = {
    post: {
      operationId,
      description:
        description +
        ' Disabled by default (BACKOFFICE_STATION_PLAN_DELIVERY_ENABLED), private transport only; not routed by the public gateway.',
      security: [{ deviceBearer: [], deviceId: [] }],
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/' + input } } },
      },
      responses: {
        200: response(result),
        400: response('Error', 'Invalid request'),
        401: response('Error', 'Invalid, expired or revoked device'),
        404: response('Error', 'Disabled, or plan outside the device branch'),
        409: response('Error', 'Version, checksum or verdict conflict'),
        413: response('Error', 'Request body exceeds HTTP limit'),
        500: response('Error', 'Internal error'),
      },
    },
  };

// «Справочники кассы» for the cashier edge (cloud 092, docs/operations/backoffice-register-settings.md).
Object.assign(openapi.components.schemas, {
  RegisterSettingsPullRequest: jsonSchema(RegisterSettingsPullRequestSchema),
  RegisterSettingsPullResponse: jsonSchema(RegisterSettingsPullResponseSchema),
  RegisterSettingsReceipt: jsonSchema(RegisterSettingsReceiptSchema),
  RegisterSettingsReceiptResult: jsonSchema(RegisterSettingsReceiptResultSchema),
});
for (const [path, operationId, input, result, description] of [
  [
    'pull',
    'pullRegisterSettings',
    'RegisterSettingsPullRequest',
    'RegisterSettingsPullResponse',
    'Records the register settings version the authenticated edge serves, then returns the newest version of its branch unless the edge already answered for it (null otherwise). Repeated delivery is expected.',
  ],
  [
    'receipt',
    'recordRegisterSettingsReceipt',
    'RegisterSettingsReceipt',
    'RegisterSettingsReceiptResult',
    'Edge verdict after its durable local commit: applied, or rejected with a reason while the previous version stays active. Version and checksum must match; an identical repeat returns the same answer, a different verdict for the same version conflicts.',
  ],
])
  openapi.paths['/internal/v1/edge/register-settings/' + path] = {
    post: {
      operationId,
      description:
        description +
        ' Disabled by default (BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED), private transport only; not routed by the public gateway.',
      security: [{ deviceBearer: [], deviceId: [] }],
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/' + input } } },
      },
      responses: {
        200: response(result),
        400: response('Error', 'Invalid request'),
        401: response('Error', 'Invalid, expired or revoked device'),
        404: response('Error', 'Disabled, or version outside the device branch'),
        409: response('Error', 'Version, checksum or verdict conflict'),
        413: response('Error', 'Request body exceeds HTTP limit'),
        500: response('Error', 'Internal error'),
      },
    },
  };

// «Сотрудники и ПИН из кабинета» for the cashier edge (cloud 097, edge 035,
// docs/operations/backoffice-staff.md).
Object.assign(openapi.components.schemas, {
  StaffRosterPullRequest: jsonSchema(StaffRosterPullRequestSchema),
  StaffRosterPullResponse: jsonSchema(StaffRosterPullResponseSchema),
  StaffRosterReceipt: jsonSchema(StaffRosterReceiptSchema),
  StaffRosterReceiptResult: jsonSchema(StaffRosterReceiptResultSchema),
});
for (const [path, operationId, input, result, description] of [
  [
    'pull',
    'pullStaffRoster',
    'StaffRosterPullRequest',
    'StaffRosterPullResponse',
    'Records the staff roster version the authenticated edge serves, then returns the newest roster version of its branch when it is newer than that one and was not rejected (null otherwise). Repeated delivery is expected. The roster carries PIN lookup logins and scrypt verifiers, never a PIN.',
  ],
  [
    'receipt',
    'recordStaffRosterReceipt',
    'StaffRosterReceipt',
    'StaffRosterReceiptResult',
    'Edge verdict after its durable local commit: applied, or rejected with a reason while the previous roster stays active. Version and checksum must match; an identical repeat returns the same answer, a different verdict for the same version conflicts.',
  ],
])
  openapi.paths['/internal/v1/edge/staff-roster/' + path] = {
    post: {
      operationId,
      description:
        description +
        ' Disabled by default (BACKOFFICE_STAFF_ROSTER_ENABLED with BACKOFFICE_STAFF_POSITIONS_ENABLED), private transport only; not routed by the public gateway.',
      security: [{ deviceBearer: [], deviceId: [] }],
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/' + input } } },
      },
      responses: {
        200: response(result),
        400: response('Error', 'Invalid request'),
        401: response('Error', 'Invalid, expired or revoked device'),
        404: response('Error', 'Disabled, or version outside the device branch'),
        409: response('Error', 'Version, checksum or verdict conflict'),
        413: response('Error', 'Request body exceeds HTTP limit'),
        500: response('Error', 'Internal error'),
      },
    },
  };

// Branch-scoped operational API. Record payloads are validated by the command discriminator.
openapi.components.schemas.BackofficeRequest = jsonSchema(BackofficeRequest);
for (const [kind, schema] of Object.entries(BackofficeRecords))
  openapi.components.schemas['BackofficeRecord_' + kind] = jsonSchema(schema);
openapi.components.schemas.BackofficeSnapshot = {
  type: 'object',
  required: ['schema_version', 'branch_id', 'records', 'metrics'],
  properties: {
    schema_version: { const: 1 },
    branch_id: { type: 'string', format: 'uuid' },
    records: { type: 'array', items: { type: 'object' } },
    metrics: { type: 'object' },
  },
  additionalProperties: true,
};
openapi.components.schemas.BackofficeResult = { type: 'object', additionalProperties: true };
openapi.components.schemas.BackofficeContent = {
  type: 'object',
  required: ['schema_version', 'branch_id', 'promos', 'games'],
  properties: {
    schema_version: { const: 1 },
    branch_id: { type: 'string', format: 'uuid' },
    promos: { type: 'array', maxItems: 20, items: { type: 'object' } },
    games: { type: 'array', maxItems: 3, items: { type: 'object' } },
  },
  additionalProperties: false,
};
function boOperation(id, result, input, publicRead = false) {
  const op = catalogOperation(id, result, input, true, publicRead);
  op.tags = ['Backoffice'];
  op.description = publicRead
    ? 'Explicitly published, scheduled public content. No guest/staff/order data.'
    : 'Requires explicit manager or analyst grant for this branch. Writes require manager, durable request_id and reason; matching replay returns the previous result. Refunds remain pending until a trusted payment observation. Stock changes and audit commit atomically. HTTP commands are limited to 16 KiB.';
  return op;
}
const boRead = boOperation('readBackoffice', 'BackofficeSnapshot');
boRead.parameters.push({
  name: 'period',
  in: 'query',
  schema: { type: 'string', enum: ['day', 'week', 'month', 'quarter'], default: 'day' },
});
const boOrder = boOperation('readBackofficeOrder', 'BackofficeResult');
boOrder.parameters.push({
  name: 'orderId',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
});
const boContent = boOperation(
  'readBackofficePublishedContent',
  'BackofficeContent',
  undefined,
  true,
);
boContent.parameters.push({
  name: 'channel',
  in: 'query',
  schema: { type: 'string', enum: ['mobile', 'kiosk', 'display'], default: 'mobile' },
});
Object.assign(openapi.paths, {
  '/v1/admin/backoffice/branches/{branchId}': { get: boRead },
  '/v1/admin/backoffice/branches/{branchId}/orders/{orderId}': { get: boOrder },
  '/v1/admin/backoffice/branches/{branchId}/commands': {
    post: boOperation('executeBackofficeCommand', 'BackofficeResult', 'BackofficeRequest'),
  },
  '/v1/content/branches/{branchId}': { get: boContent },
});
// cutover:cloud begin
// Cutover read views GET .../ops/<view> (contracts 5.10): stock v2 (CC-6, CR cloud-3 section 3)
// and the sales report (CC-7, CR cloud-4 section 3). Both answer 404 while their flag is off.
const boStockReport = boOperation('readBackofficeStockReport', 'BackofficeResult');
boStockReport.parameters.push(
  {
    name: 'view',
    in: 'query',
    required: true,
    schema: { type: 'string', enum: ['waste', 'movement'] },
  },
  { name: 'start_date', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
  { name: 'end_date', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
);
openapi.paths['/v1/admin/backoffice/branches/{branchId}/ops/stock'] = { get: boStockReport };
const boSalesReport = boOperation('readBackofficeSalesReport', 'BackofficeResult');
boSalesReport.parameters.push(
  { name: 'start_date', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
  { name: 'end_date', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
);
openapi.paths['/v1/admin/backoffice/branches/{branchId}/ops/sales'] = { get: boSalesReport };
// cutover:cloud end
// cutover:bo-ui begin
// Back-office P1 read views of lane bo-ui under the same prefix (contracts 5.10; CR bo-ui-8
// section 2, CR bo-ui-9 section 3; added by integration). Each answers only while its flag is on
// (pos-day and orders: BACKOFFICE_POS_DAY_ENABLED; menu-links: stock v2 on cloud075 with the P1
// grants; consumption: BACKOFFICE_STOCK_AUTOCONSUME_ENABLED; manager-shifts, staff-roster,
// discounts: their own flags; cash-shifts: with pos-day), otherwise 404 like an unknown view. The query keys of each view are
// exactly the allowlist of the cabinet proxy (apps/backoffice/server.mjs) and the gateway
// (infra/public-staging/gateway.Caddyfile); ops/stock and ops/sales keep their own paths above.
const boP1View = boOperation('readBackofficeOperationsView', 'BackofficeResult');
boP1View.description +=
  ' Back-office P1 view of lane bo-ui (schema_version 1), each behind its own disabled-by-default flag: while it is off the view answers 404 like an unknown view.';
boP1View.parameters.push({
  name: 'view',
  in: 'path',
  required: true,
  schema: {
    type: 'string',
    enum: [
      'pos-day',
      'orders',
      'menu-links',
      'consumption',
      'manager-shifts',
      'staff-roster',
      'discounts',
      'cash-shifts',
    ],
  },
});
openapi.paths['/v1/admin/backoffice/branches/{branchId}/ops/{view}'] = { get: boP1View };
// cutover:bo-ui end

for (const [name, schema] of Object.entries({
  NotificationConfigSchema,
  NotificationPreferencesSchema,
  NotificationPreferencePatchSchema,
  PushDeviceSchema,
  NotificationInboxSchema,
})) {
  openapi.components.schemas[name.replace(/Schema$/, '')] = jsonSchema(schema);
}
openapi.components.schemas.PushRegistration = {
  type: 'object',
  required: ['registered'],
  properties: { registered: { type: 'boolean' } },
  additionalProperties: false,
};
openapi.components.schemas.NotificationRead = {
  type: 'object',
  required: ['read'],
  properties: { read: { type: 'boolean' } },
  additionalProperties: false,
};
for (const [path, method, operation, result, input] of [
  ['/v1/notifications/config', 'get', 'notificationConfig', 'NotificationConfig'],
  [
    '/v1/customers/me/notification-preferences',
    'get',
    'notificationPreferences',
    'NotificationPreferences',
  ],
  [
    '/v1/customers/me/notification-preferences',
    'patch',
    'updateNotificationPreferences',
    'NotificationPreferences',
    'NotificationPreferencePatch',
  ],
  ['/v1/customers/me/push-devices', 'post', 'registerPushDevice', 'PushRegistration', 'PushDevice'],
  ['/v1/customers/me/push-devices/{id}', 'delete', 'unregisterPushDevice', 'PushRegistration'],
  ['/v1/customers/me/notifications', 'get', 'notificationInbox', 'NotificationInbox'],
  ['/v1/customers/me/notifications/{id}/read', 'post', 'readNotification', 'NotificationRead'],
]) {
  const endpoint = customerOperation(
    operation,
    result,
    input,
    path !== '/v1/notifications/config',
    method === 'post' ? 201 : 200,
  );
  endpoint.tags = ['Customer notifications'];
  endpoint.description =
    'Off by default. Opaque customer bearer; preferences, devices and inbox are scoped to the current account. Separate explicit promotions consent. Push never authorizes a payment or changes an order. No raw token in responses or logs.';
  if (path.includes('{id}'))
    endpoint.parameters = [
      { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
    ];
  openapi.paths[path] ??= {};
  openapi.paths[path][method] = endpoint;
}

for (const [filename, value] of [
  ['openapi.json', openapi],
  ['event.schema.json', jsonSchema(EventEnvelopeSchema)],
]) {
  const target = new URL(`../packages/contracts/${filename}`, import.meta.url);
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (process.argv.includes('--check')) {
    if ((await readFile(target, 'utf8')) !== text)
      throw new Error(`Generated contract drift: ${filename}`);
  } else {
    await writeFile(target, text);
  }
}
console.log('Runtime schemas and generated contracts agree.');
