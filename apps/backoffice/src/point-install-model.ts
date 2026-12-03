import { ApiError } from './api.js';
import type { Request } from './api.js';
import { object } from './operations-model.js';
type Api = (path: string, request?: Request) => Promise<unknown>;

/**
 * «Установить основную кассу» (owner 02.12.2026): a one-time code for the main register of the
 * point, the one that becomes the point server. The register asks for it on first start, shows
 * the point and its registers, and installs the server. Second and later registers use
 * «Добавить кассу» (desk code) instead.
 */
export type PointInstallCodeRow = {
  id: string;
  created_at: string;
  expires_at: string;
  state: 'waiting' | 'used' | 'expired';
  computer_name: string | null;
};
export type IssuedPointCode = { code: string; expires_at: string };
/** The point's server (cloud089 «Заменить сервер точки»). */
export type PointServer = {
  id: string;
  name: string;
  computer_name: string | null;
  since: string;
  seen_at: string | null;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The server of the list answer; an API without cloud089 sends none: null. */
export function parsePointServer(value: unknown): PointServer | null {
  const raw = object(value)['server'];
  if (raw === undefined || raw === null) return null;
  const r = object(raw);
  if (
    typeof r['id'] !== 'string' ||
    !UUID.test(r['id']) ||
    typeof r['name'] !== 'string' ||
    !(r['computer_name'] === null || typeof r['computer_name'] === 'string') ||
    typeof r['since'] !== 'string' ||
    !(r['seen_at'] === null || typeof r['seen_at'] === 'string')
  )
    throw new ApiError('INVALID_RESPONSE');
  return {
    id: r['id'],
    name: r['name'],
    computer_name: r['computer_name'] as string | null,
    since: r['since'],
    seen_at: r['seen_at'] as string | null,
  };
}
/** 4 digits (owner 03.12.2026), checked by the cloud with tight limits on wrong tries. */
const CODE = /^[0-9]{4}$/;

export function parsePointInstallList(value: unknown): PointInstallCodeRow[] {
  const raw = object(value)['codes'];
  if (!Array.isArray(raw) || raw.length > 20) throw new ApiError('INVALID_RESPONSE');
  return raw.map((item) => {
    const r = object(item);
    if (
      typeof r['id'] !== 'string' ||
      typeof r['created_at'] !== 'string' ||
      typeof r['expires_at'] !== 'string' ||
      !['waiting', 'used', 'expired'].includes(r['state'] as string) ||
      !(r['computer_name'] === null || typeof r['computer_name'] === 'string')
    )
      throw new ApiError('INVALID_RESPONSE');
    return r as PointInstallCodeRow;
  });
}

export class PointInstallModel {
  actor = '';
  branch = '';
  /** null until the server answered; false when the feature is off or the reader is not a manager. */
  codes: PointInstallCodeRow[] | null = null;
  available = false;
  issued: IssuedPointCode | null = null;
  /** The point's server; null when it has none (or the API does not report it). */
  server: PointServer | null = null;
  /** «Заменить сервер» is open on the server (cloud089 and its rights). */
  replaceAvailable = false;
  error: unknown = null;
  busy = false;
  uncertain = false;
  private epoch = 0;
  constructor(
    private readonly api: Api,
    private readonly changed: () => void,
  ) {}
  clear() {
    this.epoch++;
    this.actor = '';
    this.branch = '';
    this.codes = null;
    this.available = false;
    this.issued = null;
    this.server = null;
    this.serverKnown = false;
    this.replaceAvailable = false;
    this.error = null;
    this.busy = false;
    this.uncertain = false;
  }
  hideCode() {
    this.issued = null;
  }
  /** The cloud reports the point's server (an API that knows cloud089). */
  serverKnown = false;
  /** The point has a server: as the cloud reports it, else from a used code. */
  get installed() {
    if (this.serverKnown) return this.server !== null;
    return this.codes?.some((c) => c.state === 'used') ?? false;
  }
  async load(actor: string, branch: string) {
    if (this.actor !== actor || this.branch !== branch) {
      this.clear();
      this.actor = actor;
      this.branch = branch;
    }
    const epoch = this.epoch;
    try {
      const raw = await this.api(`branches/${branch}/point-install-codes`);
      const codes = parsePointInstallList(raw);
      const server = parsePointServer(raw);
      if (epoch !== this.epoch) return;
      this.codes = codes;
      this.server = server;
      this.serverKnown = 'server' in object(raw);
      this.replaceAvailable = object(raw)['server_replace'] === true;
      this.available = true;
    } catch {
      // Off on the server (503) or not a manager (403): the button is simply not shown.
      if (epoch !== this.epoch) return;
      this.codes = null;
      this.server = null;
      this.serverKnown = false;
      this.replaceAvailable = false;
      this.available = false;
    }
    this.changed();
  }
  /**
   * «Заменить сервер точки»: retires the server the manager sees, so the next main register
   * installs from a code. True when it is retired (now or by this same request before).
   */
  async retireServer(reason: string, requestId: string = crypto.randomUUID()) {
    const server = this.server;
    if (this.busy || !this.available || !this.replaceAvailable || !server)
      throw new ApiError('FORBIDDEN');
    const epoch = this.epoch,
      actor = this.actor,
      branch = this.branch;
    this.busy = true;
    this.error = null;
    this.uncertain = false;
    try {
      const raw = object(
        await this.api(`branches/${branch}/point-server/retire`, {
          method: 'POST',
          body: { request_id: requestId, server_id: server.id, reason },
        }),
      );
      if (epoch !== this.epoch) return false;
      if (!Array.isArray(raw['retired']) || !raw['retired'].includes(server.id))
        throw new ApiError('INVALID_RESPONSE');
      await this.load(actor, branch);
      return true;
    } catch (error) {
      if (epoch === this.epoch) {
        this.error = error;
        this.uncertain = !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
      }
      return false;
    } finally {
      if (epoch === this.epoch) {
        this.busy = false;
        this.changed();
      }
    }
  }
  async issue(reason: string) {
    if (this.busy || !this.available) throw new ApiError('FORBIDDEN');
    const epoch = this.epoch,
      actor = this.actor,
      branch = this.branch;
    this.busy = true;
    this.error = null;
    this.uncertain = false;
    this.issued = null;
    try {
      const raw = object(
        await this.api(`branches/${branch}/point-install-codes`, {
          method: 'POST',
          body: { request_id: crypto.randomUUID(), reason },
        }),
      );
      if (epoch !== this.epoch) return false;
      if (
        typeof raw['code'] !== 'string' ||
        !CODE.test(raw['code']) ||
        typeof raw['expires_at'] !== 'string'
      )
        throw new ApiError('INVALID_RESPONSE');
      this.issued = { code: raw['code'], expires_at: raw['expires_at'] };
      await this.load(actor, branch);
      return true;
    } catch (error) {
      if (epoch === this.epoch) {
        this.error = error;
        this.uncertain = !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
      }
      return false;
    } finally {
      if (epoch === this.epoch) {
        this.busy = false;
        this.changed();
      }
    }
  }
}
