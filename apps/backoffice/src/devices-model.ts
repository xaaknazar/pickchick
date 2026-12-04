import { ApiError, message, type Request } from './api.js';
import { object, type Data } from './operations-model.js';
type Api = (path: string, request?: Request) => Promise<unknown>;
export type DeviceRow = {
  presence?: {
    observed_at: string;
    app_version: string | null;
    state: string;
    issue: string;
    menu_version: number | null;
  } | null;
  edge_last_seen_at?: string | null;
  /** A kiosk issued from «Подключить киоск» whose iPad has not entered its password yet. */
  kiosk_pairing?: { login: string; expires_at: string } | null;
  edge_device_id?: string | null;
  location?: string;
  notes?: string;
  archived?: boolean;
  inventory_revision?: number;
  id: string;
  name: string;
  kind: string;
  status: string;
  mode: string | null;
  generation: number | null;
  paired_at: string | null;
  last_seen_at: string | null;
  key_expires_at: string | null;
  command_id: string | null;
  command_action: string | null;
  command_state: string | null;
  code_expires_at: string | null;
};
export type DeviceList = {
  pairing_enabled?: boolean;
  inventory_enabled?: boolean;
  kiosk_pairing_enabled?: boolean;
  /** ADR-0019 «Киоски на этой точке»; absent while kiosks serve one point only. */
  kiosk_branch?: KioskBranch;
  branch_id: string;
  role: 'manager' | 'analyst';
  devices: DeviceRow[];
  as_of: string;
  password_reset?: { command_id: string; state: string; expires_at: string } | null;
};
export type IssuedCode = {
  device_id?: string;
  command_id: string;
  code: string;
  expires_at: string;
  /** 'kitchen-password-reset', or 'pos' for a desk code from «Добавить кассу». */
  purpose?: string;
  /** «Код из 4 цифр» (owner 03.12.2026): what the cashier types on a desk; the long code stays. */
  short_code?: string;
};
export type KioskBranch = {
  /** The main point of the kiosk server: always on, not switched here. */
  primary: boolean;
  enabled: boolean;
  version: number;
  payment_account: { id: string; reference: string; enabled: boolean } | null;
};
/** ID and one-time password for the iPad form «Настройка киоска»; memory-only, shown once. */
export type IssuedKiosk = {
  device_id: string;
  login: string;
  password: string;
  expires_at: string;
};
function list(raw: unknown, branch: string): DeviceList {
  const value = object(raw);
  if (
    value['branch_id'] !== branch ||
    !['manager', 'analyst'].includes(String(value['role'])) ||
    !Array.isArray(value['devices'])
  )
    throw new ApiError('INVALID_RESPONSE');
  for (const row of value['devices']) {
    const d = object(row);
    if (!['id', 'name', 'kind', 'status'].every((k) => typeof d[k] === 'string'))
      throw new ApiError('INVALID_RESPONSE');
  }
  return value as DeviceList;
}
/** Codes are memory-only, never persisted in pending requests, storage, URLs or audit. */
export class DevicesModel {
  actor = '';
  branch = '';
  data: DeviceList | null = null;
  code: IssuedCode | null = null;
  kiosk: IssuedKiosk | null = null;
  error: unknown = null;
  busy = false;
  uncertain = false;
  private epoch = 0;
  private loadSequence = 0;
  private receivedAt = 0;
  /** What the page last showed: a background refresh that changes nothing does not redraw it. */
  private shown = '';
  private shownAt = 0;
  private pendingInventory: { fingerprint: string; request_id: string } | null = null;
  now() {
    return this.data
      ? Date.parse(this.data.as_of) + Math.max(0, Date.now() - this.receivedAt)
      : Date.now();
  }
  constructor(
    private readonly api: Api,
    private readonly changed: () => void,
  ) {}
  clear() {
    this.epoch++;
    this.actor = '';
    this.branch = '';
    this.data = null;
    this.code = null;
    this.kiosk = null;
    this.error = null;
    this.pendingInventory = null;
    this.busy = false;
    this.uncertain = false;
    this.shown = '';
  }
  hideCode() {
    this.code = null;
  }
  hideKiosk() {
    this.kiosk = null;
  }
  async load(actor: string, branch: string) {
    if (this.actor !== actor || this.branch !== branch) {
      this.clear();
      this.actor = actor;
      this.branch = branch;
    }
    const epoch = this.epoch,
      sequence = ++this.loadSequence;
    try {
      const data = list(await this.api(`branches/${branch}/devices`), branch);
      if (epoch !== this.epoch || sequence !== this.loadSequence) return;
      this.data = data;
      this.receivedAt = Date.now();
      this.error = null;
      if (
        this.code &&
        (Date.parse(this.code.expires_at) <= Date.now() ||
          data.devices.some(
            (d) =>
              d.id === this.code?.device_id &&
              d.command_id === this.code.command_id &&
              d.command_state === 'paired',
          ) ||
          (this.code.purpose === 'kitchen-password-reset' &&
            data.password_reset?.command_id === this.code.command_id &&
            ['used', 'expired', 'rejected'].includes(data.password_reset.state)))
      )
        this.code = null;
      // The iPad has used the password (no longer waiting) or it has expired.
      if (
        this.kiosk &&
        (Date.parse(this.kiosk.expires_at) <= Date.now() ||
          !data.devices.some(
            (d) => d.id === this.kiosk?.device_id && d.kiosk_pairing?.login === this.kiosk.login,
          ))
      )
        this.kiosk = null;
    } catch (error) {
      if (epoch === this.epoch && sequence === this.loadSequence) {
        this.error = error;
        this.data = null;
        this.code = null;
        this.kiosk = null;
      }
    }
    if (epoch !== this.epoch) return;
    // Owner 03.12.2026: the page froze and jumped to the top every 3 s. Redraw only when the
    // devices, the error, or the shown code changed, and at least every 30 s for «в сети».
    // Heartbeat times move every few seconds; they alone wait for the 30 s redraw.
    const beat = new Set(['as_of', 'observed_at', 'last_seen_at', 'edge_last_seen_at']);
    const shown = JSON.stringify(
      [
        this.data,
        this.error ? message(this.error) : null,
        this.code?.command_id ?? null,
        this.kiosk?.login ?? null,
      ],
      (key, value: unknown) => (beat.has(key) ? undefined : value),
    );
    if (shown === this.shown && Date.now() - this.shownAt < 30_000) return;
    this.shown = shown;
    this.shownAt = Date.now();
    this.changed();
  }
  async issue(body: Data) {
    return this.send('pairing-codes', body);
  }
  /** «Добавить кассу»: a one-time code for PickChick POS on a new monoblock of this point. */
  async issueDesk(name: string) {
    return this.send('pairing-codes', {
      mode: 'pos',
      name,
      reason: `Новая касса: ${name}`.slice(0, 500),
    });
  }
  async issueKiosk(body: Data) {
    return this.send('kiosk-pairing', body);
  }
  /** «Киоски на этой точке»: on or off, against the version on screen. */
  async setKioskBranch(enabled: boolean, reason: string) {
    const current = this.data?.kiosk_branch;
    if (!current || current.primary) throw new ApiError('FORBIDDEN');
    const done = await this.send('kiosk-branch', {
      enabled,
      expected_version: current.version,
      reason,
    });
    // Changed by someone else meanwhile: show the current state, keep the notice.
    if (!done && this.error instanceof ApiError && this.error.reason === 'KIOSK_BRANCH_VERSION') {
      const error = this.error;
      await this.load(this.actor, this.branch);
      this.error = error;
      this.changed();
    }
    return done;
  }
  async resetPassword(body: Data) {
    return this.send('kitchen-password-reset', body);
  }
  async saveInventory(body: Data) {
    const fingerprint = JSON.stringify(body);
    if (this.pendingInventory?.fingerprint !== fingerprint)
      this.pendingInventory = { fingerprint, request_id: crypto.randomUUID() };
    const result = await this.send('inventory', {
      ...body,
      request_id: this.pendingInventory.request_id,
    });
    if (result) this.pendingInventory = null;
    return result;
  }
  async inventoryHistory(id: string) {
    const epoch = this.epoch;
    const raw = object(await this.api(`branches/${this.branch}/devices/${id}/inventory-events`));
    return epoch === this.epoch && Array.isArray(raw['events']) ? raw['events'].map(object) : [];
  }
  async revoke(body: Data) {
    return this.send('revoke', body);
  }
  private async send(action: string, body: Data) {
    if (this.busy || this.data?.role !== 'manager') throw new ApiError('FORBIDDEN');
    const epoch = this.epoch,
      branch = this.branch,
      actor = this.actor;
    this.busy = true;
    this.error = null;
    this.uncertain = false;
    this.code = null;
    this.kiosk = null;
    try {
      const raw = object(
        await this.api(`branches/${branch}/devices/${action}`, {
          method: 'POST',
          body: { ...body, request_id: body['request_id'] ?? crypto.randomUUID() },
        }),
      );
      if (epoch !== this.epoch) return false;
      if (action === 'pairing-codes' || action === 'kitchen-password-reset') {
        if (
          typeof raw['code'] !== 'string' ||
          !/^([a-f0-9]{4}-){7}[a-f0-9]{4}$/.test(raw['code']) ||
          typeof raw['expires_at'] !== 'string' ||
          (action === 'pairing-codes' && typeof raw['device_id'] !== 'string') ||
          typeof raw['command_id'] !== 'string' ||
          (raw['short_code'] !== undefined &&
            (typeof raw['short_code'] !== 'string' || !/^[0-9]{4}$/.test(raw['short_code'])))
        )
          throw new ApiError('INVALID_RESPONSE');
        this.code = {
          ...(raw as IssuedCode),
          ...(action === 'pairing-codes' && body['mode'] === 'pos' ? { purpose: 'pos' } : {}),
        };
      }
      if (action === 'kiosk-pairing') {
        if (
          typeof raw['device_id'] !== 'string' ||
          typeof raw['login'] !== 'string' ||
          !/^ipad-[a-z0-9]{6}$/.test(raw['login']) ||
          typeof raw['password'] !== 'string' ||
          !/^[a-z0-9]{16}$/.test(raw['password']) ||
          typeof raw['expires_at'] !== 'string'
        )
          throw new ApiError('INVALID_RESPONSE');
        this.kiosk = {
          device_id: raw['device_id'],
          login: raw['login'],
          password: raw['password'],
          expires_at: raw['expires_at'],
        };
      }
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
  async resetHistory() {
    const epoch = this.epoch;
    const raw = object(
      await this.api(`branches/${this.branch}/devices/kitchen-password-reset/events`),
    );
    return epoch === this.epoch && Array.isArray(raw['events']) ? raw['events'].map(object) : [];
  }
  async history(id: string) {
    const epoch = this.epoch,
      raw = object(await this.api(`branches/${this.branch}/devices/${id}/events`));
    if (epoch !== this.epoch) return [];
    if (!Array.isArray(raw['events'])) throw new ApiError('INVALID_RESPONSE');
    return raw['events'].map(object);
  }
}
/** Wording for a cash desk: there «касса» is the device itself, the edge is «сервер точки». */
function deskStatus(d: DeviceRow, now: number) {
  if (d.command_state === 'rejected') return 'Сервер точки отклонил команду';
  if (d.command_action === 'revoke' && ['pending', 'delivered'].includes(d.command_state ?? ''))
    return 'Отключение ждёт сервер точки';
  if (d.status === 'revoked') return 'Отключена';
  if (d.command_action === 'pair' && d.command_state !== 'paired') {
    if (d.code_expires_at && Date.parse(d.code_expires_at) <= now) return 'Код истёк';
    return d.command_state === 'applied' ? 'Введите код на кассе' : 'Ждём сервер точки';
  }
  return d.paired_at ? 'Подключена' : 'Ожидает подключения';
}
export function deviceStatus(d: DeviceRow, now = Date.now()) {
  if (d.mode === 'pos') return deskStatus(d, now);
  if (d.command_state === 'rejected') return 'Касса отклонила команду';
  if (d.command_action === 'revoke' && ['pending', 'delivered'].includes(d.command_state ?? ''))
    return 'Отключение ждёт кассу';
  if (d.status === 'revoked') return 'Отключено';
  if (d.command_action === 'pair' && d.command_state !== 'paired') {
    if (d.code_expires_at && Date.parse(d.code_expires_at) <= now) return 'Код истёк';
    return d.command_state === 'applied' ? 'Введите код на экране' : 'Ждём кассу';
  }
  if (d.mode) return d.paired_at ? 'Подключено' : 'Ожидает подключения';
  if (d.kind === 'edge' && d.last_seen_at)
    return now - Date.parse(d.last_seen_at) < 120_000
      ? 'Касса на связи'
      : 'Нет свежего ответа кассы';
  return 'Связь экрана не проверена';
}

/** Edge device key warning lead time (docs/operations/edge-identity-rotation.md). */
export const KEY_EXPIRY_WARNING_MS = 7 * 86_400_000;

export function deviceConnection(
  d: DeviceRow,
  now = Date.now(),
): { label: string; tone: string; detail: string } {
  if (d.kind === 'usb_tv')
    return {
      label: 'Без мониторинга',
      tone: 'neutral',
      detail: 'Видео с USB. Состояние телевизора не передаётся на сервер.',
    };
  if (d.status === 'revoked')
    return {
      label: 'Доступ отключён',
      tone: 'neutral',
      detail: 'Подключение с прежним ключом недоступно.',
    };
  if (d.command_action === 'revoke' && ['pending', 'delivered'].includes(d.command_state ?? ''))
    return {
      label: 'Отключение ожидается',
      tone: 'warning',
      detail:
        d.mode === 'pos'
          ? 'Сервер точки ещё не подтвердил команду.'
          : 'Касса ещё не подтвердила команду.',
    };
  if (d.key_expires_at && Date.parse(d.key_expires_at) <= now)
    return {
      label: 'Истёк ключ',
      tone: 'warning',
      detail: 'Требуется обновление доступа устройства.',
    };
  // Shown whatever the renewal flags are: the cabinet only reads device_credentials.expires_at.
  if (d.key_expires_at && Date.parse(d.key_expires_at) - now <= KEY_EXPIRY_WARNING_MS) {
    const days = Math.floor((Date.parse(d.key_expires_at) - now) / 86_400_000);
    return {
      label: days < 1 ? 'Ключ истекает сегодня' : `Ключ истекает через ${days} дн.`,
      tone: 'warning',
      detail:
        'После истечения ключа остановятся заказы из приложения и киоска, стопы и обмен с кабинетом. Продлите ключ кассы по регламенту.',
    };
  }
  const recent = (time?: string | null) =>
    !!time && now - Date.parse(time) < 90_000 && now - Date.parse(time) >= -30_000;
  if (d.mode === 'pos') return deskConnection(d, now, recent);
  if (d.kind === 'edge')
    return recent(d.last_seen_at)
      ? {
          label: 'Касса на связи',
          tone: 'good',
          detail: 'Локальный сервер передаёт состояние точки.',
        }
      : {
          label: 'Нет связи с точкой',
          tone: 'warning',
          detail: 'Локальная работа неизвестна. Проверьте интернет и питание кассы.',
        };
  if (d.kind === 'kiosk' && d.kiosk_pairing)
    return Date.parse(d.kiosk_pairing.expires_at) <= now
      ? {
          label: 'Данные для iPad истекли',
          tone: 'warning',
          detail: 'Нажмите «Подключить киоск» и выдайте новые ID и ключ.',
        }
      : {
          label: 'Ждём ввода на iPad',
          tone: 'neutral',
          detail: `Введите ID ${d.kiosk_pairing.login} и ключ в PickChick Kiosk на iPad.`,
        };
  if (d.mode && !d.paired_at) {
    const failed =
      d.command_state === 'rejected' ||
      d.command_state === 'expired' ||
      (!!d.code_expires_at && Date.parse(d.code_expires_at) <= now);
    return {
      label: deviceStatus(d, now),
      tone: failed ? 'warning' : 'neutral',
      detail: failed
        ? 'Проверьте связь с кассой и выпустите новый код для экрана.'
        : 'После подтверждения привязки появится проверка связи.',
    };
  }
  if (d.mode && !recent(d.edge_last_seen_at))
    return {
      label: 'Состояние неизвестно',
      tone: 'warning',
      detail: 'Нет свежего ответа кассы. Экран может работать в локальной сети.',
    };
  if (!d.presence)
    return {
      label: 'Связь не проверена',
      tone: 'neutral',
      detail: 'Устройство зарегистрировано, но ещё не передавало состояние приложения.',
    };
  if (!recent(d.presence.observed_at))
    return {
      label: 'Нет свежего ответа',
      tone: 'warning',
      detail: 'Проверьте питание, Wi-Fi и открыто ли приложение. Привязка сохранена.',
    };
  if (d.presence.state === 'background')
    return {
      label: 'Приложение свёрнуто',
      tone: 'warning',
      detail: 'Откройте PickChick на устройстве.',
    };
  if (d.presence.issue === 'demo')
    return {
      label: 'Не в рабочем режиме',
      tone: 'warning',
      detail: 'Переключите киоск в рабочий режим.',
    };
  if (d.presence.issue !== 'none')
    return {
      label: 'Требует внимания',
      tone: 'warning',
      detail: 'Приложение отвечает, но сообщает о проблеме загрузки данных или соединения.',
    };
  return {
    label: 'Приложение на связи',
    tone: 'good',
    detail:
      d.kind === 'kiosk'
        ? 'Киоск передаёт состояние приложения.'
        : 'Экран отвечает локальному серверу. Это не проверка изображения на дисплее.',
  };
}

/** «Касса» rows (mode 'pos'): the desk signs in by PIN, so the edge only proves the pairing. */
function deskConnection(
  d: DeviceRow,
  now: number,
  recent: (time?: string | null) => boolean,
): { label: string; tone: string; detail: string } {
  if (!d.paired_at) {
    const failed =
      d.command_state === 'rejected' ||
      d.command_state === 'expired' ||
      (!!d.code_expires_at && Date.parse(d.code_expires_at) <= now);
    return {
      label: deviceStatus(d, now),
      tone: failed ? 'warning' : 'neutral',
      detail: failed
        ? 'Нажмите «Новый код» и введите его в PickChick POS на этой кассе.'
        : 'Откройте PickChick POS на кассе и введите код. Касса сама найдёт сервер точки.',
    };
  }
  if (d.presence && recent(d.presence.observed_at))
    return {
      label: 'Касса на связи',
      tone: 'good',
      detail: 'Касса отвечает серверу точки.',
    };
  if (!recent(d.edge_last_seen_at))
    return {
      label: 'Состояние неизвестно',
      tone: 'warning',
      detail: 'Нет свежего ответа сервера точки. Касса может работать в локальной сети.',
    };
  return {
    label: 'Подключена',
    tone: 'good',
    detail: 'Касса подключена к серверу точки. Сотрудники входят по своему PIN.',
  };
}
