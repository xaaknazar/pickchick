import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Ip,
  Param,
  Post,
  UseFilters,
} from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import { RESOURCE, Resources } from '@pickchick/platform';
import { BackofficeError } from '@pickchick/backoffice-core';
import {
  PointInstall,
  PointInstallError,
  pointTunnelKeys,
  type PointInstallOptions,
} from '@pickchick/backoffice-core/point-install';
import { BackofficeReasonException, BackofficeReasonFilter } from './backoffice-controller.js';

/**
 * «Установить кассу» (owner 02.12.2026). Off unless BACKOFFICE_POINT_INSTALL_ENABLED=true and the
 * back office is on. The claim also needs the tunnel the point server connects to
 * (POINT_INSTALL_TUNNEL_HOST/PORT/USER/HOST_KEY); without it codes can be issued and inspected,
 * and the claim answers 503. See docs/operations/point-server-install.md.
 */
export function pointInstallEnabled(env: NodeJS.ProcessEnv, backofficeEnabled: boolean) {
  const flag = env['BACKOFFICE_POINT_INSTALL_ENABLED'] ?? 'false';
  if (!['true', 'false'].includes(flag)) throw new Error('Invalid point install flag');
  return flag === 'true' && backofficeEnabled;
}
export function pointInstallOptions(env: NodeJS.ProcessEnv): PointInstallOptions {
  const host = env['POINT_INSTALL_TUNNEL_HOST'] ?? '';
  const port = Number(env['POINT_INSTALL_TUNNEL_PORT'] ?? '22');
  const user = env['POINT_INSTALL_TUNNEL_USER'] ?? '';
  const hostKey = env['POINT_INSTALL_TUNNEL_HOST_KEY'] ?? '';
  if (!host && !user && !hostKey) return { tunnel: null };
  if (
    !/^[a-z0-9.-]{1,253}$/.test(host) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !/^[a-z_][a-z0-9_-]{0,31}$/.test(user) ||
    !/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(hostKey)
  )
    throw new Error('Invalid point install tunnel');
  return { tunnel: { host, port, user, hostKey } };
}

const STATUS = { UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409 } as const;
async function run<T>(fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof BackofficeError) {
      if (error.reason) throw new BackofficeReasonException(error.code, error.reason);
      const status =
        STATUS[error.code as keyof typeof STATUS] ??
        (error.code === 'SERVICE_UNAVAILABLE' ? 503 : 400);
      throw new HttpException({ code: error.code }, status);
    }
    if (error instanceof PointInstallError) {
      const status = {
        INVALID_REQUEST: 400,
        INVALID_CODE: 404,
        POINT_HAS_SERVER: 409,
        RATE_LIMITED: 429,
        SERVICE_UNAVAILABLE: 503,
      }[error.code];
      throw new HttpException({ code: error.code }, status);
    }
    // A code or a device token must never reach exception logs.
    throw new HttpException({ code: 'SERVICE_UNAVAILABLE' }, 503);
  }
}
function bounded(body: unknown) {
  if (Buffer.byteLength(JSON.stringify(body ?? null)) > 4096)
    throw new HttpException({ code: 'PAYLOAD_TOO_LARGE' }, 413);
  return body;
}
function service(resources: Resources) {
  const enabled = pointInstallEnabled(process.env, resources.config.backofficeEnabled === true);
  return new PointInstall(
    resources.pool,
    enabled,
    enabled ? pointInstallOptions(process.env) : { tunnel: null },
  );
}

/** Back office: «Установить кассу» issues a one-time code for the point. */
@Controller('v1/admin/backoffice/branches/:branch/point-install-codes')
@UseFilters(BackofficeReasonFilter)
export class PointInstallAdminController {
  private readonly service: PointInstall;
  constructor(@Inject(RESOURCE) resources: Resources) {
    this.service = service(resources);
  }
  private token(auth?: string) {
    return auth?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] ?? '';
  }
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Param('branch') branch: string, @Headers('authorization') auth?: string) {
    return run(() => this.service.list(this.token(auth), branch));
  }
  @Post()
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  issue(
    @Param('branch') branch: string,
    @Body() body: unknown,
    @Headers('authorization') auth?: string,
  ) {
    return run(() => this.service.issue(this.token(auth), branch, bounded(body)));
  }
}

/**
 * Back office: «Заменить сервер точки» retires the point's server, so the next main register
 * installs from a code (cloud089).
 */
@Controller('v1/admin/backoffice/branches/:branch/point-server')
@UseFilters(BackofficeReasonFilter)
export class PointServerAdminController {
  private readonly service: PointInstall;
  constructor(@Inject(RESOURCE) resources: Resources) {
    this.service = service(resources);
  }
  @Post('retire')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  retire(
    @Param('branch') branch: string,
    @Body() body: unknown,
    @Headers('authorization') auth?: string,
  ) {
    const token = auth?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] ?? '';
    return run(() => this.service.retire(token, branch, bounded(body)));
  }
}

/** The register being installed: no account, only the code the back office showed. */
@Controller('v1/point-install')
export class PointInstallController {
  private readonly service: PointInstall;
  constructor(@Inject(RESOURCE) resources: Resources) {
    this.service = service(resources);
  }
  // Express trust-proxy is restricted by the host to known proxy hops; no raw X-Forwarded-For.
  @Post('inspect')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  inspect(@Body() body: unknown, @Ip() ip: string) {
    return run(() => this.service.inspect(bounded(body), ip ?? ''));
  }
  @Post('claim')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  claim(@Body() body: unknown, @Ip() ip: string) {
    return run(() => this.service.claim(bounded(body), ip ?? ''));
  }
}

/**
 * The tunnel account on the VPS asks for the keys of installed point servers
 * (sshd AuthorizedKeysCommand, infra/staging/point-tunnel-keys.sh). Off unless
 * POINT_INSTALL_TUNNEL_KEYS_TOKEN (64 hex) is set; the host keeps the same token readable only
 * by the command's own account. Edges reach this listener through the tunnel too, so the token,
 * not the address, is the check. Only public keys leave; one per line.
 */
export function pointTunnelKeysToken(env: NodeJS.ProcessEnv) {
  const token = env['POINT_INSTALL_TUNNEL_KEYS_TOKEN'] ?? '';
  if (!token) return null;
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid point tunnel keys token');
  return token;
}
const digest = (v: string) => createHash('sha256').update(v).digest();
@Controller('internal/v1/point-install/tunnel-keys')
export class PointTunnelKeysController {
  private readonly token: string | null;
  constructor(@Inject(RESOURCE) private readonly resources: Resources) {
    this.token = pointInstallEnabled(process.env, resources.config.backofficeEnabled === true)
      ? pointTunnelKeysToken(process.env)
      : null;
  }
  @Get()
  @Header('Cache-Control', 'no-store')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  async keys(@Headers('authorization') auth?: string) {
    if (!this.token) throw new HttpException({ code: 'NOT_FOUND' }, 404);
    const given = auth?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] ?? '';
    if (!timingSafeEqual(digest(given), digest(this.token)))
      throw new HttpException({ code: 'UNAUTHORIZED' }, 401);
    try {
      const keys = await pointTunnelKeys(this.resources.pool);
      return keys.map((k) => k.key + '\n').join('');
    } catch {
      throw new HttpException({ code: 'SERVICE_UNAVAILABLE' }, 503);
    }
  }
}
