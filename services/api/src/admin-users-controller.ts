import { createHash, timingSafeEqual } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Param,
  Post,
  Query,
  UseFilters,
} from '@nestjs/common';
import { AdminUsers, BackofficeError, EventJournal } from '@pickchick/backoffice-core';
import { BackofficeReasonException, BackofficeReasonFilter } from './backoffice-controller.js';

export const ADMIN_USERS_SERVICE = Symbol('ADMIN_USERS_SERVICE');
export const EVENT_JOURNAL_SERVICE = Symbol('EVENT_JOURNAL_SERVICE');
const statuses = {
  INVALID_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  SERVICE_UNAVAILABLE: 503,
  INSUFFICIENT_STOCK: 409,
  NOT_READY: 409,
} as const;
async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof BackofficeError && e.reason)
      throw new BackofficeReasonException(e.code, e.reason);
    if (e instanceof BackofficeError) throw new HttpException({ code: e.code }, statuses[e.code]);
    throw e;
  }
}
const bearer = (auth?: string) => auth?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] ?? '';

/**
 * «Администрирование» -> «Пользователи» and «Роли» (cloud 100; docs/operations/
 * backoffice-admin.md «Срез 1»): 404 unless BACKOFFICE_ENABLED and BACKOFFICE_USERS_ENABLED, then
 * admin.users on the point (the ready role «Владелец»).
 */
@Controller('v1/admin/backoffice/branches/:id/admin')
@UseFilters(BackofficeReasonFilter)
export class AdminUsersController {
  constructor(@Inject(ADMIN_USERS_SERVICE) private readonly service: AdminUsers) {}
  @Get('users') read(@Param('id') branch: string, @Headers('authorization') auth?: string) {
    return run(() => this.service.read(bearer(auth), branch));
  }
  @Post('commands') @HttpCode(200) command(
    @Param('id') branch: string,
    @Body() body: unknown,
    @Headers('authorization') auth?: string,
  ) {
    return run(() => this.service.command(bearer(auth), branch, body));
  }
}

/**
 * «Администрирование» -> «Журнал событий» (cloud 101; docs/operations/backoffice-admin.md «Срез
 * 2»): 404 unless BACKOFFICE_ENABLED and BACKOFFICE_EVENT_JOURNAL_ENABLED, then audit.read on the
 * point. Read only; the query is checked by backoffice-core (EventJournalQuery).
 */
@Controller('v1/admin/backoffice/branches/:id/admin')
@UseFilters(BackofficeReasonFilter)
export class EventJournalController {
  constructor(@Inject(EVENT_JOURNAL_SERVICE) private readonly service: EventJournal) {}
  @Get('journal') read(
    @Param('id') branch: string,
    @Headers('authorization') auth?: string,
    @Query() query?: unknown,
  ) {
    return run(() => this.service.read(bearer(auth), branch, query ?? {}));
  }
}

/** BACKOFFICE_USERS_SERVICE_KEY: 64 lower-case hex shared with the cabinet server, or null. */
export function adminUsersServiceKey(env: Readonly<Record<string, string | undefined>>) {
  const key = env['BACKOFFICE_USERS_SERVICE_KEY'];
  return key !== undefined && /^[a-f0-9]{64}$/.test(key) ? key : null;
}
const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Sign-in of a cabinet account (cloud 100): the cabinet server sends the login and password, an
 * invite to read or accept, or a session to end, with `Authorization: Bearer <service key>`. The
 * public gateway does not route /internal/*; without the flag or the key the route is 404. A wrong
 * password is a bare 401 (the cabinet server keeps its own per-address and per-login limits).
 */
@Controller('internal/v1/backoffice/sessions')
@UseFilters(BackofficeReasonFilter)
export class AdminSessionsController {
  constructor(@Inject(ADMIN_USERS_SERVICE) private readonly service: AdminUsers) {}
  @Post() @HttpCode(200) async session(
    @Body() body: unknown,
    @Headers('authorization') auth?: string,
  ) {
    const key = adminUsersServiceKey(process.env);
    if (!key) throw new HttpException({ code: 'NOT_FOUND' }, 404);
    const presented = bearer(auth);
    if (!presented || !timingSafeEqual(digest(presented), digest(key)))
      throw new HttpException({ code: 'UNAUTHORIZED' }, 401);
    const result = await run(() => this.service.session(body));
    if ('ok' in result && result.ok === false)
      throw new HttpException({ code: 'UNAUTHORIZED' }, 401);
    return result;
  }
}
