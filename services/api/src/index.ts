import {
  CUSTOMER_NOTIFICATIONS,
  CustomerNotifications,
  pushOptions,
} from '@pickchick/customer-notifications';
import { CustomerNotificationsController } from './customer-notifications-controller.js';
import { CatalogPublicationListener } from './catalog-publication-listener.js';
import { capabilities } from './capabilities.js';
import { FarmController } from './farm-controller.js';
import { Workforce } from '@pickchick/backoffice-core/workforce';
import { WorkforceController, WORKFORCE } from './workforce-controller.js';
import { FinanceController } from './finance-controller.js';
import { ExpensesController } from './expenses-controller.js';
import { EXPENSES, Expenses } from '@pickchick/backoffice-core/expenses';
import { FINANCE, Finance } from '@pickchick/backoffice-core/finance';
import {
  RECONCILIATION,
  Reconciliation,
  reconciliationOptions,
} from '@pickchick/backoffice-core/reconciliation';
import { ReconciliationController } from './reconciliation-controller.js';
import { KioskIncidentController } from './kiosk-incident-controller.js';
import { KIOSK_INCIDENTS, KioskPaymentIncidents } from '@pickchick/backoffice-core/kiosk-incidents';
import { FARM, FarmPersistence } from '@pickchick/farm-persistence';
import { KioskCheckoutController } from './kiosk-checkout-controller.js';
import { CustomerCheckoutController } from './customer-checkout-controller.js';
import type { IncomingMessage } from 'node:http';
import { TipTopPayController } from './tiptoppay-controller.js';
import { KaspiRemoteController } from './kaspi-remote-controller.js';
import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  Module,
  NotFoundException,
  Param,
  Post,
  Body,
  Headers,
  HttpCode,
  HttpException,
  Query,
} from '@nestjs/common';
import {
  acknowledgeMenu,
  edgeMenuFeatures,
  pullMenu,
  SyncError,
  withoutEdgeOnlyFields,
} from '@pickchick/menu-sync';
import {
  BranchSchema,
  EDGE_MENU_FEATURES_QUERY_KEY,
  MenuSnapshotSchema,
  UuidSchema,
} from '@pickchick/contracts';
import {
  createHttpApplication,
  EdgeDeviceRoute,
  HealthController,
  loadConfig,
  RESOURCE,
  Resources,
} from '@pickchick/platform';
import type { ServiceConfig } from '@pickchick/platform';
import { TestOrderController } from './test-order-controller.js';
import { CustomerAuthController } from './customer-auth-controller.js';
import {
  CUSTOMER_IDENTITY,
  CustomerIdentity,
  createCustomerIdentityOptions,
  readGuestContact,
} from '@pickchick/customer-identity';
import { createPhoneCodeDelivery } from '@pickchick/phone-verification';
import {
  CATALOG_ADMIN,
  CATALOG_MEDIA,
  CatalogAdmin,
  CatalogMedia,
  catalogAdminOptions,
  catalogMediaOptions,
} from '@pickchick/catalog-admin';
import { CatalogAdminController } from './catalog-admin-controller.js';
import { encodeCatalogImage } from './catalog-image-encoder.js';
import { CatalogMediaController, useCatalogAssetBodyParser } from './catalog-media-controller.js';
import {
  AdminUsers,
  BACKOFFICE,
  EventJournal,
  Backoffice,
  backofficeUsersEnabled,
  backofficeOptions,
  backofficeP1Options,
  backofficeP2Options,
} from '@pickchick/backoffice-core';
import {
  DeviceRegistryController,
  KioskPresenceController,
  DeviceAccessTransportController,
} from './device-registry-controller.js';
import { BackofficeController, BackofficeContentController } from './backoffice-controller.js';
import {
  ADMIN_USERS_SERVICE,
  AdminSessionsController,
  AdminUsersController,
  EVENT_JOURNAL_SERVICE,
  EventJournalController,
} from './admin-users-controller.js';
import {
  AppSplashController,
  AppSplashMediaController,
  useSplashPartBodyParser,
} from './app-splash-controller.js';
import { FulfillmentTransportController } from './fulfillment-transport-controller.js';
import { StationPlanTransportController } from './station-plan-controller.js';
import { RegisterSettingsTransportController } from './register-settings-controller.js';
import { StaffRosterTransportController } from './staff-roster-controller.js';
import { PosOrderSyncController } from './pos-order-sync-controller.js';
import {
  CLOUD_KITCHEN,
  CLOUD_KITCHEN_OPTIONS,
  CLOUD_KITCHEN_SCREENS,
  CloudKitchenController,
  cloudKitchenOptions,
} from './cloud-kitchen-controller.js';
import {
  CLOUD_CHANNEL_STOPS,
  CLOUD_KITCHEN_BACKOFFICE,
  CloudKitchenBackofficeController,
} from './cloud-kitchen-backoffice-controller.js';
import { CloudChannelStops, cloudStopOptions } from '@pickchick/backoffice-core';
import {
  CloudKitchen,
  CloudKitchenBackoffice,
  KitchenScreens,
  cloudKitchenBackofficeOptions,
  cloudKitchenStaleReadySeconds,
} from '@pickchick/backoffice-core/cloud-kitchen';
import { reviewOrderInTransaction, useCloudKitchenAdmission } from '@pickchick/commerce-core';
import { EdgeIdentityController } from './edge-identity-controller.js';
import {
  PointInstallAdminController,
  PointInstallController,
  PointServerAdminController,
  PointTunnelKeysController,
} from './point-install-controller.js';
import { PairingClaimController } from './pairing-claim-controller.js';

@Controller('v1/capabilities')
class CapabilitiesController {
  constructor(@Inject(RESOURCE) private readonly resources: Resources) {}

  @Get()
  get() {
    return capabilities(this.resources.config);
  }
}

@Controller('v1/branches')
class BranchesController {
  constructor(@Inject(RESOURCE) private readonly resources: Resources) {}

  @Get()
  async list() {
    const { rows } = await this.resources.pool.query(
      'SELECT id, code, name, timezone, ordering_enabled FROM branches ORDER BY code, id LIMIT 100',
    );
    return { branches: rows.map((row: unknown) => BranchSchema.parse(row)) };
  }

  @Get(':branchId/menu')
  async menu(@Param('branchId') branchId: string) {
    const id = UuidSchema.safeParse(branchId);
    if (!id.success) throw new BadRequestException();
    const { rows } = await this.resources.pool.query<{ payload: unknown }>(
      `SELECT r.payload FROM branch_menu_activations a
       JOIN menu_releases r ON r.id = a.release_id AND r.branch_id = a.branch_id
       WHERE a.branch_id = $1`,
      [id.data],
    );
    if (!rows[0]) throw new NotFoundException();
    // Public read-only menu (installed mobile parses it strictly): the cashier-only fields of
    // every menu feature (combo stop links, aggregator prices) stay off this route.
    return withoutEdgeOnlyFields(MenuSnapshotSchema.parse(rows[0].payload));
  }
}

/**
 * Optional edge-reported active menu (EdgeMenuStateQuerySchema, validated by pullMenu).
 * Other query keys stay ignored as before; a partial or malformed pair is a 400 with no echo.
 * `menu_features` is read on its own (edgeMenuFeatures) and never fails a pull.
 */
function edgeMenuState(query: Record<string, unknown>) {
  const { active_release_id: releaseId, active_version: version } = query;
  if (releaseId === undefined && version === undefined) return undefined;
  return { active_release_id: releaseId, active_version: version };
}

@Controller('internal/v1/edge/sync')
@EdgeDeviceRoute()
class MenuSyncController {
  constructor(@Inject(RESOURCE) private readonly resources: Resources) {}

  private async execute(
    deviceId: string | undefined,
    authorization: string | undefined,
    body?: unknown,
    query: Record<string, unknown> = {},
  ) {
    const auth = {
      deviceId: deviceId ?? '',
      token: authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] ?? '',
    };
    try {
      return body === undefined
        ? await pullMenu(this.resources.pool, auth, edgeMenuState(query), {
            features: edgeMenuFeatures(query[EDGE_MENU_FEATURES_QUERY_KEY]),
          })
        : await acknowledgeMenu(this.resources.pool, auth, body);
    } catch (error) {
      if (error instanceof SyncError) {
        const statuses = { INVALID_REQUEST: 400, UNAUTHORIZED: 401, CONFLICT: 409, NOT_FOUND: 404 };
        throw new HttpException(error.code, statuses[error.code]);
      }
      throw error;
    }
  }

  @Get('pull')
  pull(
    @Query() query: Record<string, unknown>,
    @Headers('x-device-id') deviceId?: string,
    @Headers('authorization') authorization?: string,
  ) {
    return this.execute(deviceId, authorization, undefined, query);
  }

  @Post('ack')
  @HttpCode(200)
  ack(
    @Body() body: unknown,
    @Headers('x-device-id') deviceId?: string,
    @Headers('authorization') authorization?: string,
  ) {
    return this.execute(deviceId, authorization, body ?? null);
  }
}

export async function createApi(config: ServiceConfig = loadConfig('api')) {
  if (config.service !== 'api') throw new Error('API requires api configuration');
  // ADR-0014 S4, both off by default: the cloud kitchen feed for paired kitchen screens and the
  // back-office routes for screens, branch mode and cloud stops.
  const kitchenApi = cloudKitchenOptions(process.env);
  const kitchenBackoffice = {
    ...cloudKitchenBackofficeOptions(process.env),
    enabled: config.backofficeEnabled === true,
  };
  const kitchenProviders = kitchenApi.enabled
    ? [
        {
          provide: CLOUD_KITCHEN,
          inject: [RESOURCE],
          useFactory: (resources: Resources) => {
            // Release fixes 19.10: catch-up failures go to commerce review; stale ready
            // orders and refunded orders free their display numbers.
            const kitchen = new CloudKitchen(resources.pool, {
              review: reviewOrderInTransaction,
              staleReadySeconds: cloudKitchenStaleReadySeconds(process.env),
            });
            // Paid cloud channel orders are admitted inside the capture transaction.
            useCloudKitchenAdmission(kitchen);
            return kitchen;
          },
        },
        {
          provide: CLOUD_KITCHEN_SCREENS,
          inject: [RESOURCE],
          useFactory: (resources: Resources) => new KitchenScreens(resources.pool),
        },
        { provide: CLOUD_KITCHEN_OPTIONS, useValue: kitchenApi },
      ]
    : [];
  const kitchenBackofficeProviders = kitchenBackoffice.cloudKitchenEnabled
    ? [
        {
          provide: CLOUD_KITCHEN_BACKOFFICE,
          inject: [RESOURCE],
          useFactory: (resources: Resources) =>
            new CloudKitchenBackoffice(resources.pool, kitchenBackoffice),
        },
        {
          provide: CLOUD_CHANNEL_STOPS,
          inject: [RESOURCE],
          useFactory: (resources: Resources) =>
            new CloudChannelStops(resources.pool, {
              ...cloudStopOptions(process.env),
              enabled: config.backofficeEnabled === true,
              // Cutover CC-5: designated shift managers change stops (default off).
              rolesEnabled: backofficeOptions(process.env).rolesEnabled === true,
            }),
        },
      ]
    : [];
  @Module({
    controllers: [
      WorkforceController,
      FinanceController,
      ExpensesController,
      ReconciliationController,
      KioskIncidentController,
      FarmController,
      KioskCheckoutController,
      HealthController,
      TipTopPayController,
      KaspiRemoteController,
      CapabilitiesController,
      BranchesController,
      MenuSyncController,
      CustomerAuthController,
      CustomerNotificationsController,
      CustomerCheckoutController,
      CatalogAdminController,
      CatalogMediaController,
      BackofficeController,
      BackofficeContentController,
      // «Администрирование» -> «Пользователи» и «Роли» (cloud 100): 404 while the flag is off.
      AdminUsersController,
      AdminSessionsController,
      // «Администрирование» -> «Журнал событий» (cloud 101): 404 while its flag is off.
      EventJournalController,
      // Video of the app storefront (owner 15.11.2026): answers 404 while the flag is off.
      AppSplashController,
      AppSplashMediaController,
      DeviceRegistryController,
      KioskPresenceController,
      DeviceAccessTransportController,
      StationPlanTransportController,
      RegisterSettingsTransportController,
      StaffRosterTransportController,
      FulfillmentTransportController,
      PosOrderSyncController,
      ...(kitchenApi.enabled ? [CloudKitchenController] : []),
      ...(kitchenBackoffice.cloudKitchenEnabled ? [CloudKitchenBackofficeController] : []),
      EdgeIdentityController,
      // «Установить кассу» (owner 02.12.2026): answers 503 while the flag is off.
      PointInstallAdminController,
      PointInstallController,
      // «Заменить сервер точки» (owner 03.12.2026): answers 503 until cloud089 and its grants.
      PointServerAdminController,
      PointTunnelKeysController,
      // «Код из 4 цифр» (owner 03.12.2026): answers 503 while both flags are off.
      PairingClaimController,
      ...(config.testOrderFlowEnabled ? [TestOrderController] : []),
    ],
    providers: [
      ...kitchenProviders,
      ...kitchenBackofficeProviders,
      CatalogPublicationListener,
      {
        provide: CUSTOMER_NOTIFICATIONS,
        inject: [RESOURCE],
        useFactory: (resources: Resources) =>
          new CustomerNotifications(resources.pool, pushOptions(process.env)),
      },
      {
        provide: WORKFORCE,
        inject: [RESOURCE],
        useFactory: (resources: Resources) =>
          new Workforce(resources.pool, config.workforceEnabled === true, {
            rolesEnabled: backofficeOptions(process.env).rolesEnabled === true,
            // «Сотрудники и ПИН из кабинета» (cloud 097): only together with the positions.
            staffRosterEnabled:
              backofficeOptions(process.env).staffRosterEnabled === true &&
              config.backofficeStaffPositionsEnabled === true,
          }),
      },
      {
        provide: ADMIN_USERS_SERVICE,
        inject: [RESOURCE],
        useFactory: (resources: Resources) =>
          new AdminUsers(resources.pool, {
            enabled: config.backofficeEnabled === true && backofficeUsersEnabled(process.env),
            rolesEnabled: backofficeOptions(process.env).rolesEnabled === true,
            // «Права P1 видны в роли, только пока включена их функция»: the same flags as the
            // back office, so the role editor shows the rights GET branches/:id lists.
            features: {
              ...backofficeOptions(process.env),
              ...backofficeP1Options(config),
              ...backofficeP2Options(config),
            },
          }),
      },
      {
        provide: EVENT_JOURNAL_SERVICE,
        inject: [RESOURCE],
        useFactory: (resources: Resources) =>
          new EventJournal(resources.pool, {
            enabled:
              config.backofficeEnabled === true &&
              backofficeOptions(process.env).eventJournalEnabled === true,
            rolesEnabled: backofficeOptions(process.env).rolesEnabled === true,
          }),
      },
      {
        provide: EXPENSES,
        inject: [RESOURCE],
        useFactory: (resources: Resources) =>
          new Expenses(
            resources.pool,
            config.backofficeEnabled === true && config.backofficeExpensesEnabled === true,
          ),
      },
      {
        provide: FINANCE,
        inject: [RESOURCE],
        useFactory: (resources: Resources) =>
          new Finance(resources.pool, config.backofficeEnabled === true, {
            rolesEnabled: backofficeOptions(process.env).rolesEnabled === true,
          }),
      },
      {
        provide: RECONCILIATION,
        inject: [RESOURCE],
        useFactory: (resources: Resources) =>
          new Reconciliation(
            resources.pool,
            config.backofficeEnabled === true &&
              reconciliationOptions(process.env).enabled === true,
            { rolesEnabled: backofficeOptions(process.env).rolesEnabled === true },
          ),
      },
      {
        provide: KIOSK_INCIDENTS,
        inject: [RESOURCE],
        useFactory: (resources: Resources) =>
          new KioskPaymentIncidents(resources.pool, config.backofficeEnabled === true),
      },
      {
        provide: FARM,
        inject: [RESOURCE],
        useFactory: (resources: Resources) =>
          new FarmPersistence(resources.pool, process.env.FARM_ENABLED === '1'),
      },
      {
        provide: BACKOFFICE,
        inject: [RESOURCE],
        useFactory: (resources: Resources) => {
          // «Гости» (owner 15.11.2026): the customer-identity PII key, only while customer auth runs.
          const identity = createCustomerIdentityOptions({
            ...process.env,
            CUSTOMER_AUTH_ENABLED: String(config.customerAuthEnabled === true),
          });
          const piiKey = identity.enabled ? identity.piiKey : null;
          return new Backoffice(resources.pool, config.backofficeEnabled === true, {
            ...backofficeOptions(process.env),
            ...(piiKey
              ? {
                  guestContact: (row: Parameters<typeof readGuestContact>[1]) =>
                    readGuestContact(piiKey, row),
                }
              : {}),
            // Back-office P1 (bo-ui): validated by loadConfig, no key while a flag is off.
            ...backofficeP1Options(config),
            // Back-office second wave (bo-ui2): the same rule.
            ...backofficeP2Options(config),
          });
        },
      },
      { provide: RESOURCE, useFactory: () => new Resources(config) },
      {
        provide: CATALOG_ADMIN,
        inject: [RESOURCE],
        useFactory: (resources: Resources) =>
          new CatalogAdmin(resources.pool, {
            ...catalogAdminOptions(process.env),
            enabled: config.catalogAdminEnabled === true,
          }),
      },
      {
        provide: CATALOG_MEDIA,
        inject: [RESOURCE],
        useFactory: (resources: Resources) =>
          new CatalogMedia(
            resources.pool,
            {
              ...catalogAdminOptions(process.env),
              ...catalogMediaOptions(process.env),
              enabled: config.catalogAdminEnabled === true,
            },
            encodeCatalogImage,
          ),
      },
      {
        provide: CUSTOMER_IDENTITY,
        inject: [RESOURCE],
        useFactory: (resources: Resources) => {
          const env = {
            ...process.env,
            CUSTOMER_AUTH_ENABLED: String(config.customerAuthEnabled === true),
          };
          const options = createCustomerIdentityOptions(env);
          return new CustomerIdentity(
            resources.pool,
            options,
            createPhoneCodeDelivery(options.enabled ? env : {}),
          );
        },
      },
    ],
  })
  class ApiModule {}
  const app = await createHttpApplication(ApiModule, {
    // The Kaspi bridge signs the exact JSON bytes it sends.
    rawJsonRoutes: [/^\/v1\/integrations\/kaspi-remote\/webhook\/?$/],
  });
  // Photo uploads (CATALOG_MEDIA_UPLOAD_ENABLED): raw image bytes on one route only.
  if (catalogMediaOptions(process.env).mediaEnabled) useCatalogAssetBodyParser(app);
  // Raw video parts of the back office, only while BACKOFFICE_APP_SPLASH_ENABLED is on.
  if (backofficeOptions(process.env).appSplashEnabled) useSplashPartBodyParser(app);
  // The bank's 3-D Secure answer (PaRes) of a TipTopPay card payment may exceed 16 KiB.
  const threeDsReturn = /^\/v1\/integrations\/tiptoppay\/(?:test-)?3ds-return\/?$/;
  app.useBodyParser('raw', {
    limit: 64 * 1024,
    type: (request: IncomingMessage) =>
      request.method === 'POST' &&
      threeDsReturn.test(request.url?.split('?')[0] ?? '') &&
      /^application\/x-www-form-urlencoded(?:;|$)/i.test(request.headers['content-type'] ?? ''),
  });
  app.useBodyParser('raw', {
    limit: 16 * 1024,
    type: (request: IncomingMessage) =>
      request.method === 'POST' &&
      !threeDsReturn.test(request.url?.split('?')[0] ?? '') &&
      /^\/v1\/integrations\/tiptoppay\/[^/?]+\/?$/.test(request.url?.split('?')[0] ?? '') &&
      /^application\/x-www-form-urlencoded(?:;|$)/i.test(request.headers['content-type'] ?? ''),
  });
  return app;
}
