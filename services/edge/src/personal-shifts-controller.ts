import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Post,
} from '@nestjs/common';
import { RESOURCE, Resources } from '@pickchick/platform';
import {
  closeOtherPersonalShift,
  closePersonalShift,
  currentPersonalShift,
  listOpenPersonalShifts,
  openPersonalShift,
  OrderError,
  orderErrorStatus,
} from '@pickchick/local-orders';
import type { StaffAuth } from '@pickchick/local-orders';
import { deskCredentials } from './staff-credentials.js';

/**
 * «Явки с кассы» (edge schema036, docs/operations/backoffice-staff.md «Срез 2»): the personal shift
 * of the signed-in person and, for a shift manager, the open shifts of the branch. Cash desk routes
 * with desk credentials, like the cash shift routes. An edge without 036 answers 404 on every one
 * of them, so the cash desk shows no personal shift and keeps its screens as before.
 */
@Controller('edge/v1')
export class PersonalShiftsController {
  constructor(@Inject(RESOURCE) private readonly resources: Resources) {}

  private async run<T>(
    headers: Record<string, string | undefined>,
    action: (auth: StaffAuth) => Promise<T>,
  ) {
    try {
      return await action(deskCredentials(headers));
    } catch (error) {
      if (error instanceof OrderError)
        throw new HttpException({ code: error.code }, orderErrorStatus[error.code]);
      throw error;
    }
  }
  private get branchId() {
    return this.resources.config.branchId!;
  }
  private get pool() {
    return this.resources.pool;
  }

  @Get('pos/personal-shift')
  @Header('Cache-Control', 'no-store')
  current(@Headers() headers: Record<string, string | undefined>) {
    return this.run(headers, (auth) => currentPersonalShift(this.pool, this.branchId, auth));
  }

  /** «Начать смену»: idempotent; an open personal shift is returned as it is. */
  @Post('pos/personal-shift/open')
  @HttpCode(200)
  open(@Headers() headers: Record<string, string | undefined>, @Body() body: unknown) {
    return this.run(headers, (auth) =>
      openPersonalShift(this.pool, this.branchId, auth, headers['idempotency-key'] ?? '', body),
    );
  }

  /** «Закончить смену»: the person's own open shift, named by its id. */
  @Post('pos/personal-shift/close')
  @HttpCode(200)
  close(@Headers() headers: Record<string, string | undefined>, @Body() body: unknown) {
    return this.run(headers, (auth) =>
      closePersonalShift(this.pool, this.branchId, auth, headers['idempotency-key'] ?? '', body),
    );
  }

  /** «Открытые смены» of the shift manager. */
  @Get('pos/personal-shifts')
  @Header('Cache-Control', 'no-store')
  list(@Headers() headers: Record<string, string | undefined>) {
    return this.run(headers, (auth) => listOpenPersonalShifts(this.pool, this.branchId, auth));
  }

  /** «Закрыть» in «Открытые смены»: a shift manager closes someone's forgotten shift. */
  @Post('pos/personal-shift/close-other')
  @HttpCode(200)
  closeOther(@Headers() headers: Record<string, string | undefined>, @Body() body: unknown) {
    return this.run(headers, (auth) =>
      closeOtherPersonalShift(
        this.pool,
        this.branchId,
        auth,
        headers['idempotency-key'] ?? '',
        body,
      ),
    );
  }
}
