import {
  Body,
  Controller,
  Header,
  HttpCode,
  HttpException,
  Inject,
  Ip,
  Post,
} from '@nestjs/common';
import { RESOURCE, Resources } from '@pickchick/platform';
import { deviceAccessEnabled } from '@pickchick/backoffice-core/devices';
import { claimShortCode, ShortCodeError } from '@pickchick/backoffice-core/short-codes';
import { pointInstallEnabled } from './point-install-controller.js';

/**
 * «Код из 4 цифр» (owner 03.12.2026): a register sends the 4 digits the back office showed and
 * learns what they stand for (packages/backoffice-core/src/short-codes.ts). No account: the
 * digits are the whole credential, so wrong tries are tightly limited. Answers 503 unless the
 * back office is on with «Добавить кассу» (BACKOFFICE_DEVICE_ACCESS_ENABLED) or «Установить
 * кассу» (BACKOFFICE_POINT_INSTALL_ENABLED), and 088 rights are granted.
 */
@Controller('v1/pairing')
export class PairingClaimController {
  private readonly enabled: boolean;
  constructor(@Inject(RESOURCE) private readonly resources: Resources) {
    const backoffice = resources.config.backofficeEnabled === true;
    this.enabled =
      backoffice && (deviceAccessEnabled() || pointInstallEnabled(process.env, backoffice));
  }
  // Express trust-proxy is restricted by the host to known proxy hops; no raw X-Forwarded-For.
  @Post('claim')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async claim(@Body() body: unknown, @Ip() ip: string) {
    if (!this.enabled) throw new HttpException({ code: 'SERVICE_UNAVAILABLE' }, 503);
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).join() !== 'code' ||
      typeof (body as { code: unknown }).code !== 'string' ||
      (body as { code: string }).code.length > 16
    )
      throw new HttpException({ code: 'INVALID_REQUEST' }, 400);
    try {
      const found = await claimShortCode(
        this.resources.pool,
        (body as { code: string }).code,
        ip ?? '',
      );
      if (!found) throw new HttpException({ code: 'INVALID_CODE' }, 404);
      return found;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (error instanceof ShortCodeError && error.code === 'RATE_LIMITED')
        throw new HttpException({ code: 'RATE_LIMITED' }, 429);
      // A code must never reach exception logs.
      throw new HttpException({ code: 'SERVICE_UNAVAILABLE' }, 503);
    }
  }
}
