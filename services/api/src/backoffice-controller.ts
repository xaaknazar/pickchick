import { randomUUID } from 'node:crypto';
import {
  Body,
  Catch,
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
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { BACKOFFICE, Backoffice, BackofficeError } from '@pickchick/backoffice-core';
import type { BackofficeErrorReason } from '@pickchick/backoffice-core';
const statuses: Record<BackofficeError['code'], number> = {
  INVALID_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  SERVICE_UNAVAILABLE: 503,
  INSUFFICIENT_STOCK: 409,
  NOT_READY: 409,
};
/** Stop commands are small; the generic 100 KiB JSON limit is far more than they need. */
export const BACKOFFICE_STOP_BODY_LIMIT = 16 * 1024;
/** Carries only the stable reason code; never a message, stack or database detail. */
export class BackofficeReasonException extends HttpException {
  constructor(
    readonly code: BackofficeError['code'],
    readonly reason: BackofficeErrorReason,
    readonly path?: string,
  ) {
    super({ code }, statuses[code]);
  }
}
/** Standard error envelope plus `error: {code}` with the precise stop-command reason. */
@Catch(BackofficeReasonException)
export class BackofficeReasonFilter implements ExceptionFilter {
  catch(error: BackofficeReasonException, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const request = http.getRequest<{ traceId?: string }>();
    const status = error.getStatus();
    http
      .getResponse<{ status(code: number): { json(body: unknown): void } }>()
      .status(status)
      .json({
        code: error.code,
        message_key: `errors.${error.code.toLowerCase()}`,
        trace_id: request.traceId ?? randomUUID(),
        retryable: status === 503,
        // `path` (register_settings_publish): where in the request the refusal points.
        error: { code: error.reason, ...(error.path !== undefined ? { path: error.path } : {}) },
      });
  }
}
@Controller('v1/admin/backoffice')
@UseFilters(BackofficeReasonFilter)
export class BackofficeController {
  constructor(@Inject(BACKOFFICE) private service: Backoffice) {}
  private token(auth?: string) {
    return auth?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] ?? '';
  }
  private async run<T>(fn: () => Promise<T>) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof BackofficeError) {
        if (e.reason) throw new BackofficeReasonException(e.code, e.reason, e.path);
        throw new HttpException({ code: e.code }, statuses[e.code]);
      }
      throw e;
    }
  }
  @Get('branches/:id') read(
    @Param('id') id: string,
    @Headers('authorization') auth?: string,
    @Query() query?: unknown,
  ) {
    return this.run(() => this.service.read(this.token(auth), id, query ?? {}));
  }
  /**
   * Cutover read views (contracts 5.10): one prefix for the gateway and the operator proxy.
   * P0: `stock` behind BACKOFFICE_STOCK_V2_ENABLED, `sales` behind BACKOFFICE_SALES_REPORT_ENABLED;
   * P1 (bo-ui): `pos-day` («Касса») behind BACKOFFICE_POS_DAY_ENABLED; everything else is 404.
   */
  @Get('branches/:id/ops/:view') ops(
    @Param('id') id: string,
    @Param('view') view: string,
    @Headers('authorization') auth?: string,
    @Query() query?: unknown,
  ) {
    return this.run(() => this.service.ops(this.token(auth), id, view, query ?? {}));
  }
  /**
   * «Администрирование» -> «Настройки точки» (cloud 102): admin.settings («Владелец»); the save is
   * the command branch_settings_save of POST .../commands.
   */
  @Get('branches/:id/admin/settings') branchSettings(
    @Param('id') id: string,
    @Headers('authorization') auth?: string,
  ) {
    return this.run(() => this.service.branchSettings(this.token(auth), id));
  }
  @Get('branches/:id/restore-reviews') restoreReviews(
    @Param('id') id: string,
    @Headers('authorization') auth?: string,
    @Query() query?: unknown,
  ) {
    return this.run(() => this.service.restoreReviews(this.token(auth), id, query ?? {}));
  }
  @Post('branches/:id/restore-reviews') @HttpCode(200) reviewRestore(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('authorization') auth?: string,
  ) {
    return this.run(() => this.service.reviewRestore(this.token(auth), id, body));
  }
  @Get('branches/:id/orders/:orderId') order(
    @Param('id') id: string,
    @Param('orderId') orderId: string,
    @Headers('authorization') auth?: string,
  ) {
    return this.run(() => this.service.order(this.token(auth), id, orderId));
  }
  @Post('branches/:id/commands') @HttpCode(200) command(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('authorization') auth?: string,
  ) {
    return this.run(() => this.service.command(this.token(auth), id, body));
  }
  /** Stop list v2. The v1 list inside GET branches/:id keeps its shape for the installed UI. */
  @Get('branches/:id/stops') stops(
    @Param('id') id: string,
    @Headers('authorization') auth?: string,
  ) {
    return this.run(() => this.service.stops(this.token(auth), id));
  }
  @Post('branches/:id/stops') @HttpCode(202) requestStop(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('authorization') auth?: string,
    @Headers('content-length') length?: string,
  ) {
    if (
      Number(length ?? 0) > BACKOFFICE_STOP_BODY_LIMIT ||
      Buffer.byteLength(JSON.stringify(body ?? null)) > BACKOFFICE_STOP_BODY_LIMIT
    )
      throw new HttpException({ code: 'PAYLOAD_TOO_LARGE' }, 413);
    return this.run(() => this.service.requestStop(this.token(auth), id, body));
  }
}

@Controller('v1/content')
export class BackofficeContentController {
  constructor(@Inject(BACKOFFICE) private service: Backoffice) {}
  @Get('branches/:id') async content(
    @Param('id') id: string,
    @Query('channel') channel = 'mobile',
  ) {
    try {
      return await this.service.content(id, channel);
    } catch (error) {
      if (error instanceof BackofficeError) throw new HttpException({ code: error.code }, 400);
      throw error;
    }
  }
}
