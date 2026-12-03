import { element as el, button, field, select } from '../dom.js';
import { message } from '../api.js';
import {
  DevicesModel,
  deviceStatus,
  deviceConnection,
  type DeviceRow,
  type KioskBranch,
} from '../devices-model.js';
import type { PointInstallModel } from '../point-install-model.js';
const modes = [
  { value: 'prep', label: 'Кухня - приготовление' },
  { value: 'assembly', label: 'Кухня - сборка' },
  { value: 'display', label: 'Табло / LED' },
];
const modeLabel = (mode: string) =>
  mode === 'pos' ? 'Касса' : (modes.find((m) => m.value === mode)?.label ?? mode);
/** Shown with the code of the main register (owner 02.12.2026, «Установить кассу»). */
export const POINT_CODE_HINT =
  'Установите PickChick на новом компьютере и введите этот код при первом запуске. Касса покажет точку и станет её сервером.';
/** Which button for which register, one line in the dialog. */
export const POINT_CODE_WHEN =
  'Основная касса - первая касса точки, её сервер. Для второй и следующих касс нажмите «Добавить кассу».';
/** Shown with a desk code (owner wording, 02.12.2026). */
export const DESK_CODE_HINT =
  'Откройте PickChick POS на новом моноблоке и введите этот код. Касса сама найдёт сервер точки.';
/** «Код из 4 цифр» (owner 03.12.2026): the cashier types only the digits. */
export const DESK_SHORT_CODE_HINT =
  'Откройте PickChick POS на новом моноблоке и введите эти 4 цифры. Касса сама найдёт сервер точки.';
const date = (v: string | null) =>
  v ? new Date(v).toLocaleString('ru-RU', { timeZone: 'Asia/Almaty' }) : 'Нет данных';
/** How the manager recognizes the point's server: the computer it runs on, else its name. */
const serverLabel = (server: { name: string; computer_name: string | null }) =>
  server.computer_name ?? server.name;
function modal(title: string) {
  const d = el('dialog', 'op-dialog device-dialog');
  const heading = el('h2', '', title);
  heading.id = 'device-dialog-' + crypto.randomUUID();
  d.setAttribute('aria-labelledby', heading.id);
  d.append(heading);
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
  return d;
}
/** Component owns all visual classes. Callers supply the model, never appearance overrides. */
export class DeviceAccessView {
  constructor(
    private readonly model: DevicesModel,
    private readonly point: PointInstallModel | null = null,
  ) {}
  private search = '';
  private inventoryEditor: HTMLElement | null = null;
  private target: HTMLElement | null = null;
  private editorScope = '';

  private show = 'active';
  render(target: HTMLElement) {
    this.target = target;
    const scope = this.model.actor + ':' + this.model.branch;
    if (this.editorScope && this.editorScope !== scope) {
      this.inventoryEditor?.remove();
      this.inventoryEditor = null;
    }
    const m = this.model,
      panel = el('section', 'panel device-center');
    const heading = el('div', 'device-heading');
    const intro = el('div');
    intro.append(
      el('h2', '', 'Устройства точки'),
      el('p', 'muted', 'Подключение, состояние приложений и оборудование ресторана'),
    );
    const actions = el('div', 'op-actions');
    if (m.data?.role === 'manager') {
      if (this.point?.available)
        actions.append(
          button(
            'Установить основную кассу',
            () => this.installPoint(),
            'button',
            'device-point-install',
          ),
        );
      if (m.data.pairing_enabled !== false)
        actions.append(
          button('Подключить экран', () => this.pair(), 'button primary', 'device-add'),
          button('Добавить кассу', () => this.addDesk(), 'button', 'device-desk-add'),
        );
      if (m.data.kiosk_pairing_enabled)
        actions.append(
          button('Подключить киоск', () => this.pairKiosk(), 'button', 'device-kiosk-add'),
        );
      if (m.data.inventory_enabled)
        actions.append(
          button('Добавить телевизор', () => this.editInventory(), 'button', 'device-tv-add'),
        );
    }
    actions.append(
      button('Проверить связь', () => void m.load(m.actor, m.branch), 'button', 'device-refresh'),
    );
    heading.append(intro, actions);
    panel.append(heading);
    if (this.inventoryEditor) panel.append(this.inventoryEditor);
    if (m.error) {
      const notice = el(
        'p',
        'notice error',
        m.uncertain
          ? 'Ответ не получен. Проверьте список перед повтором. Для карточки оборудования можно повторить сохранение того же ввода.'
          : message(m.error),
      );
      notice.setAttribute('role', 'alert');
      panel.append(notice);
    }
    if (!m.data) {
      panel.append(
        el(
          'p',
          'muted',
          m.error
            ? 'Нет актуальных данных об устройствах. Проверьте соединение и повторите проверку.'
            : 'Загружаем устройства…',
        ),
      );
      target.append(panel);
      return;
    }
    if (m.data.pairing_enabled === false)
      panel.append(
        el(
          'p',
          'notice',
          'Список устройств доступен. Подключение новых экранов кухни требует завершения настройки кассы. Действующие привязки сохранены.',
        ),
      );
    if (m.data.kiosk_branch) panel.append(this.kioskBranch(m.data.kiosk_branch));
    if (m.code && Date.parse(m.code.expires_at) <= m.now()) m.hideCode();
    if (m.code) {
      const code = el('section', 'device-code');
      code.setAttribute('aria-label', 'Код подключения');
      const desk = m.code.purpose === 'pos';
      code.append(
        el(
          'h3',
          '',
          m.code.purpose === 'kitchen-password-reset'
            ? 'Код восстановления пароля кухни'
            : desk
              ? 'Код для новой кассы'
              : 'Код для нового экрана',
        ),
      );
      const short = desk ? m.code.short_code : undefined;
      if (short) {
        const digits = el('code', 'device-short-code', short);
        digits.dataset['testid'] = 'device-short-code';
        // The long code still pairs a register that has no field for 4 digits yet.
        const long = el('details', 'device-long-code');
        long.append(
          el('summary', '', 'Длинный код, если касса не принимает 4 цифры'),
          el('code', '', m.code.code),
        );
        code.append(digits, el('p', '', DESK_SHORT_CODE_HINT), long);
      } else {
        code.append(el('code', '', m.code.code));
        if (desk) code.append(el('p', '', DESK_CODE_HINT));
      }
      code.append(
        el(
          'p',
          'muted',
          desk
            ? `Код действует 10 минут, до ${date(m.code.expires_at)}, и показывается один раз.`
            : `Действует до ${date(m.code.expires_at)}. Введите его в PickChick на нужном экране.`,
        ),
      );
      const copy = button(
        'Скопировать код',
        () =>
          void navigator.clipboard
            .writeText(m.code?.short_code ?? m.code?.code ?? '')
            .then(() => {
              copy.textContent = 'Скопировано';
            })
            .catch(() => {
              copy.textContent = 'Выделите и скопируйте код';
            }),
        'button',
      );
      code.append(
        copy,
        button(
          'Скрыть код',
          () => {
            m.hideCode();
            code.remove();
          },
          'button subtle',
        ),
      );
      panel.append(code);
    }
    const point = this.point;
    if (point?.issued && Date.parse(point.issued.expires_at) <= Date.now()) point.hideCode();
    if (point?.issued) panel.append(this.pointCode(point));
    if (m.kiosk && Date.parse(m.kiosk.expires_at) <= m.now()) m.hideKiosk();
    if (m.kiosk) panel.append(this.kioskCredentials());
    const controls = el('div', 'device-filters');
    const rows: { node: HTMLTableRowElement; device: DeviceRow }[] = [];
    const apply = () => {
      let count = 0;
      for (const r of rows) {
        const d = r.device;
        const text = [d.name, d.location, d.notes, d.kind].join(' ').toLocaleLowerCase('ru');
        const state = deviceConnection(d, m.now());
        r.node.hidden = !(
          text.includes(this.search.toLocaleLowerCase('ru')) &&
          (this.show === 'archived'
            ? !!d.archived
            : this.show === 'attention'
              ? !d.archived && state.tone === 'warning'
              : !d.archived)
        );
        if (!r.node.hidden) count++;
      }
      empty.hidden = count > 0;
    };
    controls.append(
      field(
        'Найти устройство',
        this.search,
        (v) => {
          this.search = v;
          apply();
        },
        { id: 'device-search', hint: 'Название или место установки' },
      ),
      select(
        'Показать',
        this.show,
        [
          { value: 'active', label: 'Все действующие' },
          { value: 'attention', label: 'Требуют внимания' },
          { value: 'archived', label: 'Архив оборудования' },
        ],
        (v) => {
          this.show = v;
          apply();
        },
      ),
    );
    panel.append(controls);
    const wrap = el('div', 'device-table-wrap'),
      table = el('table', 'device-table'),
      head = el('thead'),
      hr = el('tr');
    for (const label of ['Устройство', 'Состояние', 'Последний ответ', 'Действия']) {
      const th = el('th', '', label);
      th.scope = 'col';
      hr.append(th);
    }
    head.append(hr);
    table.append(head);
    const body = el('tbody');
    for (const d of m.data.devices) {
      const node = this.row(d);
      rows.push({ node, device: d });
      body.append(node);
    }
    table.append(body);
    wrap.append(table);
    panel.append(wrap);
    const empty = el('p', 'device-empty', 'По выбранным условиям устройств нет.');
    panel.append(empty);
    apply();
    const footer = el(
      'p',
      'muted device-footnote',
      `Последняя проверка: ${date(m.data.as_of)}. Статус приложения не подтверждает питание самого дисплея.`,
    );
    panel.append(footer);
    if (m.data.pairing_enabled !== false) {
      const reset = el('details', 'device-help'),
        summary = el('summary', '', 'Доступ кухни и история восстановления');
      reset.append(
        summary,
        el(
          'p',
          'muted',
          'Привязка экрана и вход сотрудника независимы. Восстановление пароля kitchen не меняет личные PIN кассы.',
        ),
      );
      if (m.data.password_reset)
        reset.append(
          el(
            'p',
            '',
            `Последний запрос: ${m.data.password_reset.state === 'used' ? 'Пароль изменён' : m.data.password_reset.state === 'applied' ? 'Код готов на кассе' : Date.parse(m.data.password_reset.expires_at) <= m.now() ? 'Код истёк' : 'Ожидает подтверждения кассы'}`,
          ),
        );
      if (m.data.role === 'manager')
        reset.append(button('Восстановить пароль кухни', () => this.resetPassword(), 'button'));
      reset.append(
        button('Журнал восстановления', () => void this.resetHistory(), 'button subtle'),
      );
      panel.append(reset);
    }
    target.append(panel);
  }
  private row(d: DeviceRow) {
    const row = el('tr'),
      name = el('td'),
      status = el('td'),
      seen = el('td'),
      actions = el('td');
    const kinds: Record<string, string> = {
      edge: 'Кассовый моноблок / локальный сервер',
      pos: 'Касса',
      kiosk: 'Киоск iPad',
      kitchen: 'Кухня',
      display: 'Табло номеров',
      usb_tv: 'Телевизор с USB',
    };
    name.append(
      el('strong', '', d.name),
      el('span', 'muted', d.mode ? modeLabel(d.mode) : (kinds[d.kind] ?? d.kind)),
    );
    if (d.location) name.append(el('span', 'muted', d.location));
    const state = deviceConnection(d, this.model.now());
    status.append(
      el('span', `device-status ${state.tone}`, state.label),
      el('p', 'muted', state.detail),
    );
    const last = d.kind === 'edge' ? d.last_seen_at : (d.presence?.observed_at ?? null);
    seen.append(el('span', '', d.kind === 'usb_tv' ? 'Не передаётся' : date(last)));
    if (d.presence?.app_version)
      seen.append(el('span', 'muted', `Версия ${d.presence.app_version}`));
    if (d.presence?.menu_version)
      seen.append(el('span', 'muted', `Меню v${d.presence.menu_version}`));
    if (d.mode) seen.append(el('span', 'muted', `Привязка: ${deviceStatus(d, this.model.now())}`));
    const buttons = el('div', 'op-actions');
    if (this.model.data?.inventory_enabled) {
      if (this.model.data.role === 'manager')
        buttons.append(button('Изменить', () => this.editInventory(d), 'button subtle'));
      buttons.append(
        button('История карточки', () => void this.inventoryHistory(d), 'button subtle'),
      );
    }
    if (d.mode) {
      buttons.append(button('История доступа', () => void this.history(d), 'button subtle'));
      if (this.model.data?.role === 'manager' && this.model.data.pairing_enabled !== false) {
        const pair = button(
          d.status === 'revoked' ? 'Подключить снова' : 'Новый код',
          () => this.pair(d),
          'button',
        );
        pair.disabled = this.model.busy;
        buttons.append(pair);
        if (d.status !== 'revoked') {
          const revoke = button('Отключить', () => this.revoke(d), 'button danger');
          revoke.disabled = this.model.busy;
          buttons.append(revoke);
        }
      }
    }
    if (d.kind === 'edge')
      buttons.append(el('span', 'muted', 'Перенос основной кассы выполняется отдельно.'));
    if (d.kind === 'kiosk' && !d.kiosk_pairing)
      buttons.append(el('span', 'muted', 'Действующая регистрация iPad сохранена.'));
    actions.append(buttons);
    for (const [cell, label] of [
      [name, 'Устройство'],
      [status, 'Состояние'],
      [seen, 'Последний ответ'],
      [actions, 'Действия'],
    ] as const) {
      cell.dataset['label'] = label;
      row.append(cell);
    }
    return row;
  }
  private editInventory(device?: DeviceRow) {
    this.inventoryEditor?.remove();
    const dialog = el('section', 'device-editor');
    this.inventoryEditor = dialog;
    this.editorScope = this.model.actor + ':' + this.model.branch;
    const title = el('h3', '', device ? 'Карточка устройства' : 'Телевизор с USB');
    title.id = 'device-editor-title';
    dialog.setAttribute('aria-labelledby', title.id);
    dialog.append(title);
    const close = () => {
      dialog.remove();
      if (this.inventoryEditor === dialog) this.inventoryEditor = null;
    };
    const id = device?.id ?? crypto.randomUUID();
    let name = device?.name ?? '',
      location = device?.location ?? '',
      notes = device?.notes ?? '',
      reason = '',
      archived = device?.archived ?? false;
    dialog.append(
      el(
        'p',
        'muted',
        device?.kind === 'usb_tv' || !device
          ? 'Карточка оборудования. USB-воспроизведение не передаёт состояние телевизора.'
          : 'Название и место установки меняются без изменения ключей и прав устройства.',
      ),
    );
    dialog.append(
      field(
        'Название',
        name,
        (v) => {
          name = v;
        },
        { required: true, max: 120, id: 'inventory-device-name' },
      ),
      field(
        'Место установки',
        location,
        (v) => {
          location = v;
        },
        { max: 120, id: 'inventory-device-location' },
      ),
      field(
        'Примечание',
        notes,
        (v) => {
          notes = v;
        },
        { max: 500, id: 'inventory-device-notes' },
      ),
      field(
        'Причина изменения',
        reason,
        (v) => {
          reason = v;
        },
        { required: true, max: 500, id: 'inventory-device-reason' },
      ),
    );
    if (device?.kind === 'usb_tv')
      dialog.append(
        select(
          'Карточка',
          archived ? 'archived' : 'active',
          [
            { value: 'active', label: 'Используется' },
            { value: 'archived', label: 'В архиве' },
          ],
          (v) => {
            archived = v === 'archived';
          },
        ),
      );
    const error = el('p', 'notice error');
    error.setAttribute('role', 'alert');
    dialog.append(error);
    const save = button(
      'Сохранить',
      () =>
        void (async () => {
          if (!name.trim() || reason.trim().length < 3) {
            error.textContent = 'Укажите название и причину.';
            return;
          }
          save.disabled = true;
          try {
            const ok = await this.model.saveInventory({
              id,
              kind: device && device.kind !== 'usb_tv' ? 'registered' : 'usb_tv',
              expected_revision: device?.inventory_revision ?? 0,
              name: name.trim(),
              location: location.trim(),
              notes: notes.trim(),
              archived,
              reason: reason.trim(),
            });
            if (ok) close();
            else error.textContent = message(this.model.error);
          } finally {
            save.disabled = false;
          }
        })(),
      'button primary',
      'inventory-device-save',
    );
    const actions = el('div', 'op-actions');
    actions.append(save, button('Отмена', close, 'button'));
    dialog.append(actions);
    this.target?.querySelector('.device-heading')?.after(dialog);
    dialog.querySelector<HTMLInputElement>('input')?.focus();
  }
  private async inventoryHistory(device: DeviceRow) {
    const dialog = modal(`История карточки: ${device.name}`);
    try {
      const events = await this.model.inventoryHistory(device.id);
      if (!events.length) dialog.append(el('p', 'muted', 'Карточка ещё не изменялась.'));
      for (const e of events) {
        const after = e['after_state'] as Record<string, unknown>,
          before = (e['before_state'] ?? {}) as Record<string, unknown>;
        const entry = el('section', 'device-history-entry');
        entry.append(
          el('h3', '', `${date(String(e['at']))}: ${String(e['reason'])}`),
          el(
            'p',
            'muted',
            `Редакция ${String(after['revision'])}. Автор: ${
              typeof e['actor_name'] === 'string' && e['actor_name'] ? e['actor_name'] : 'не указан'
            }`,
          ),
        );
        // The raw author id stays reachable for support, out of the staff's reading line.
        (entry.lastElementChild as HTMLElement).title = String(e['actor_id'] ?? '');
        for (const [key, label] of [
          ['name', 'Название'],
          ['location', 'Место установки'],
          ['notes', 'Примечание'],
          ['archived', 'Архив'],
        ] as const) {
          if (before[key] !== after[key])
            entry.append(
              el('p', '', `${label}: ${String(before[key] ?? '-')} → ${String(after[key] ?? '-')}`),
            );
        }
        dialog.append(entry);
      }
    } catch {
      dialog.append(
        el('p', 'notice error', 'Не удалось загрузить историю. Закройте окно и повторите.'),
      );
    }
    dialog.append(button('Закрыть', () => dialog.close(), 'button'));
  }
  private pair(device?: DeviceRow) {
    const desk = device?.mode === 'pos',
      what = desk ? 'кассы' : 'экрана';
    const d = modal(device ? `Новый код для ${what}` : 'Подключить экран');
    let name = device?.name ?? '',
      mode = device?.mode ?? 'prep',
      reason = '',
      confirmation = '';
    if (!device)
      d.append(
        select('Назначение', mode, modes, (v) => {
          mode = v;
        }),
        field(
          'Название экрана',
          name,
          (v) => {
            name = v;
          },
          { required: true, max: 120, id: 'device-name' },
        ),
      );
    else
      d.append(
        el(
          'p',
          '',
          desk
            ? `После получения нового кода сервер точки отключит прежнюю привязку «${name}». Потребуется снова ввести код на этой кассе.`
            : `После получения нового кода касса отключит прежнюю привязку «${name}». Потребуется снова ввести код на этом экране.`,
        ),
        field(
          `Введите название ${what}`,
          '',
          (v) => {
            confirmation = v;
          },
          { required: true, max: 120, hint: name },
        ),
      );
    d.append(
      field(
        'Причина подключения',
        '',
        (v) => {
          reason = v;
        },
        { required: true, max: 500, id: 'device-reason' },
      ),
    );
    const error = el('p', 'notice error');
    error.setAttribute('role', 'alert');
    d.append(error);
    const send = button(
      'Выпустить код',
      () =>
        void (async () => {
          if (
            !name.trim() ||
            reason.trim().length < 3 ||
            (device && confirmation.trim() !== name)
          ) {
            error.textContent =
              'Заполните название и причину. При замене подтвердите точное название.';
            return;
          }
          send.disabled = true;
          try {
            if (
              await this.model.issue({
                name: name.trim(),
                mode,
                reason: reason.trim(),
                ...(device ? { device_id: device.id, confirm_name: confirmation.trim() } : {}),
              })
            )
              d.close();
            else error.textContent = message(this.model.error);
          } finally {
            send.disabled = false;
          }
        })(),
      'button primary',
      'device-issue',
    );
    d.append(
      button('Отмена', () => d.close(), 'button'),
      send,
    );
  }
  /** «Добавить кассу»: a name is enough; the code and the hint appear above the list. */
  private addDesk() {
    const d = modal('Добавить кассу');
    let name = '';
    d.append(
      el(
        'p',
        '',
        'Сервер выдаст одноразовый код на 10 минут. Получайте его, когда новая касса рядом с вами.',
      ),
      field(
        'Название кассы',
        name,
        (v) => {
          name = v;
        },
        { required: true, max: 120, id: 'desk-name', hint: 'Например: Касса 2' },
      ),
    );
    const error = el('p', 'notice error');
    error.setAttribute('role', 'alert');
    d.append(error);
    const send = button(
      'Получить код',
      () =>
        void (async () => {
          if (!name.trim()) {
            error.textContent = 'Введите название кассы.';
            return;
          }
          send.disabled = true;
          try {
            if (await this.model.issueDesk(name.trim())) d.close();
            else
              error.textContent = this.model.uncertain
                ? 'Ответ не получен. Обновите список: если касса появилась, а кода нет, нажмите у неё «Новый код».'
                : message(this.model.error);
          } finally {
            send.disabled = false;
          }
        })(),
      'button primary',
      'device-desk-issue',
    );
    d.append(
      button('Отмена', () => d.close(), 'button'),
      send,
    );
  }
  /** «Установить основную кассу»: the code is shown once; the server keeps only its hash. */
  private pointCode(point: PointInstallModel) {
    const issued = point.issued!;
    const box = el('section', 'device-code device-point-code');
    box.setAttribute('aria-label', 'Код для основной кассы');
    box.append(
      el('h3', '', 'Код для основной кассы'),
      el('code', 'device-short-code', issued.code),
      el('p', '', POINT_CODE_HINT),
      el(
        'p',
        'muted',
        `Код действует 15 минут, до ${date(issued.expires_at)}, и показывается один раз.`,
      ),
    );
    const copy = button(
      'Скопировать код',
      () =>
        void navigator.clipboard
          .writeText(issued.code)
          .then(() => {
            copy.textContent = 'Скопировано';
          })
          .catch(() => {
            copy.textContent = 'Выделите и скопируйте код';
          }),
      'button',
    );
    box.append(
      copy,
      button(
        'Скрыть код',
        () => {
          point.hideCode();
          box.remove();
        },
        'button subtle',
      ),
    );
    return box;
  }
  private installPoint() {
    const point = this.point;
    if (!point) return;
    const d = modal('Установить основную кассу');
    d.append(
      el('p', '', POINT_CODE_WHEN),
      el(
        'p',
        '',
        'Код из 4 цифр действует 15 минут и показывается один раз. Получайте его, когда новый компьютер рядом с вами и подключён к интернету.',
      ),
    );
    const server = point.server;
    if (server) {
      // «Заменить сервер точки» (owner 03.12.2026): a new main register needs the old one retired.
      const box = el('section', 'device-point-server');
      box.setAttribute('aria-label', 'Сервер точки');
      box.append(
        el('h3', '', 'Сервер точки сейчас'),
        el('p', '', serverLabel(server)),
        el('p', 'muted', `Установлен ${date(server.since)}. На связи: ${date(server.seen_at)}.`),
      );
      d.append(box);
      if (point.replaceAvailable) {
        d.append(
          el(
            'p',
            'notice',
            'У точки уже есть сервер. Чтобы сделать сервером другой компьютер, сначала замените сервер, потом получите код.',
          ),
          button('Отмена', () => d.close(), 'button'),
          button(
            'Заменить сервер',
            () => {
              d.close();
              this.replaceServer();
            },
            'button danger',
            'device-point-replace',
          ),
        );
        return;
      }
    }
    if (point.installed)
      d.append(
        el(
          'p',
          'notice',
          'У этой точки основная касса уже установлена. Чтобы заменить работающую, используйте флешку переноса сервера.',
        ),
      );
    const error = el('p', 'notice error');
    error.setAttribute('role', 'alert');
    d.append(error);
    const send = button(
      'Получить код',
      () =>
        void (async () => {
          send.disabled = true;
          try {
            if (await point.issue('Установка основной кассы точки')) d.close();
            else
              error.textContent = point.uncertain
                ? 'Ответ не получен. Подождите минуту и получите новый код: старый просто истечёт.'
                : message(point.error);
          } finally {
            send.disabled = false;
          }
        })(),
      'button primary',
      'device-point-issue',
    );
    d.append(
      button('Отмена', () => d.close(), 'button'),
      send,
    );
  }
  /**
   * «Заменить сервер точки» (owner 03.12.2026, cloud089): the old server is switched off in the
   * cloud for good, then the code for the new main register is one click away.
   */
  private replaceServer() {
    const point = this.point;
    const server = point?.server;
    if (!point || !server) return;
    const name = serverLabel(server);
    const d = modal('Заменить сервер точки');
    d.append(
      el(
        'p',
        '',
        `Сервер «${name}» сразу перестанет принимать заказы и продажи этой точки. Включить его обратно нельзя.`,
      ),
      el(
        'p',
        '',
        'Кассы и экраны кухни, подключённые к нему, отключатся. После установки нового сервера подключите их заново: «Добавить кассу» и «Подключить экран».',
      ),
    );
    const seen = server.seen_at ? Date.now() - Date.parse(server.seen_at) : Infinity;
    if (seen < 15 * 60_000)
      d.append(
        el(
          'p',
          'notice',
          `Этот сервер был на связи ${Math.max(1, Math.round(seen / 60_000))} мин. назад. Если он ещё работает на точке, сначала закройте смену на нём.`,
        ),
      );
    let confirmation = '',
      reason = 'Новый компьютер - сервер точки';
    d.append(
      field(
        `Введите «${name}», чтобы подтвердить`,
        '',
        (v) => {
          confirmation = v;
        },
        { required: true, max: 120, hint: name },
      ),
      field(
        'Причина',
        reason,
        (v) => {
          reason = v;
        },
        { required: true, max: 500 },
      ),
    );
    const error = el('p', 'notice error');
    error.setAttribute('role', 'alert');
    d.append(error);
    const requestId = crypto.randomUUID();
    const send = button(
      'Заменить сервер',
      () =>
        void (async () => {
          if (confirmation.trim() !== name || reason.trim().length < 3) {
            error.textContent = 'Введите точное название сервера и причину.';
            return;
          }
          send.disabled = true;
          try {
            // The same request id on a retry: a lost answer never retires twice.
            if (await point.retireServer(reason.trim(), requestId)) {
              d.close();
              this.installPoint();
            } else
              error.textContent = point.uncertain
                ? 'Ответ не получен. Нажмите «Заменить сервер» ещё раз: повтор безопасен.'
                : message(point.error);
          } finally {
            send.disabled = false;
          }
        })(),
      'button danger',
      'device-point-replace-confirm',
    );
    d.append(
      button('Отмена', () => d.close(), 'button'),
      send,
    );
  }
  /** Shown once after «Подключить киоск»; the server never returns these again. */
  private kioskCredentials() {
    const k = this.model.kiosk!;
    const box = el('section', 'device-code device-kiosk-code');
    box.setAttribute('aria-label', 'Данные для подключения iPad');
    const pair = (label: string, value: string, testId: string) => {
      const line = el('div', 'device-kiosk-line');
      const code = el('code', '', value);
      code.dataset['testid'] = testId;
      const copy = button(
        'Скопировать',
        () =>
          void navigator.clipboard
            .writeText(value)
            .then(() => {
              copy.textContent = 'Скопировано';
            })
            .catch(() => {
              copy.textContent = 'Выделите и скопируйте';
            }),
        'button subtle',
      );
      line.append(el('span', 'muted', label), code, copy);
      return line;
    };
    const steps = el('ol', 'device-kiosk-steps');
    for (const step of [
      'Откройте PickChick Kiosk на iPad. Появится экран «Настройка киоска».',
      'В поле «ID устройства» введите ID, в поле «Ключ устройства» - ключ. Только строчные буквы и цифры, без пробелов.',
      'Нажмите «Подключить киоск». Откроется заставка с меню, а здесь киоск станет подключённым.',
    ])
      steps.append(el('li', '', step));
    box.append(
      el('h3', '', 'Данные для iPad'),
      pair('ID устройства', k.login, 'kiosk-login'),
      pair('Ключ устройства', k.password, 'kiosk-password'),
      steps,
      el(
        'p',
        'muted',
        `Действуют до ${date(k.expires_at)} и показываются один раз. Не отправляйте их в чаты. Заказы этого iPad пойдут на кухню вашей точки.`,
      ),
      button(
        'Скрыть данные',
        () => {
          this.model.hideKiosk();
          box.remove();
        },
        'button subtle',
      ),
    );
    return box;
  }
  /** ADR-0019 «Киоски на этой точке»: state, the payment account, and the switch for a manager. */
  private kioskBranch(k: KioskBranch) {
    const box = el('section', 'device-kiosk-branch');
    box.setAttribute('aria-label', 'Киоски на этой точке');
    const account = k.payment_account
      ? `Оплата на терминале Kaspi: учётная запись ${k.payment_account.reference}` +
        (k.payment_account.enabled ? '.' : ' (выключена - оплата не пройдёт, сообщите владельцу).')
      : 'Учётная запись оплаты на терминале Kaspi появится при включении.';
    box.append(
      el('h3', '', 'Киоски на этой точке'),
      el(
        'p',
        k.enabled ? '' : 'muted',
        k.primary
          ? 'Основная точка: киоски включены всегда, оплата - как настроено на сервере.'
          : k.enabled
            ? 'Включены. Заказы с киосков этой точки идут на её кухню, оплата только на терминале Kaspi у киоска.'
            : 'Выключены. Включите, чтобы подключить iPad-киоск к этой точке.',
      ),
      el('p', 'muted', account),
    );
    if (!k.primary && this.model.data?.role === 'manager')
      box.append(
        button(
          k.enabled ? 'Выключить киоски' : 'Включить киоски',
          () => this.switchKioskBranch(!k.enabled),
          k.enabled ? 'button' : 'button primary',
          'device-kiosk-branch-toggle',
        ),
      );
    return box;
  }
  private switchKioskBranch(enabled: boolean) {
    const d = modal(enabled ? 'Включить киоски на точке' : 'Выключить киоски на точке');
    let reason = '';
    d.append(
      el(
        'p',
        '',
        enabled
          ? 'Киоски этой точки начнут принимать заказы с оплатой на своём терминале Kaspi. Затем нажмите «Подключить киоск» и настройте терминал в служебном меню iPad.'
          : 'Киоски этой точки перестанут принимать новые заказы. Уже оплаченные заказы останутся на кухне.',
      ),
      field(
        'Причина',
        '',
        (v) => {
          reason = v;
        },
        { required: true, max: 500, id: 'kiosk-branch-reason' },
      ),
    );
    const error = el('p', 'notice error');
    error.setAttribute('role', 'alert');
    d.append(error);
    const send = button(
      enabled ? 'Включить' : 'Выключить',
      () =>
        void (async () => {
          if (reason.trim().length < 3) {
            error.textContent = 'Укажите причину (не короче 3 символов).';
            return;
          }
          send.disabled = true;
          try {
            if (await this.model.setKioskBranch(enabled, reason.trim())) d.close();
            else
              error.textContent = this.model.uncertain
                ? 'Ответ не получен. Обновите список и проверьте состояние перед повтором.'
                : message(this.model.error);
          } finally {
            send.disabled = false;
          }
        })(),
      'button primary',
      'kiosk-branch-save',
    );
    d.append(
      button('Отмена', () => d.close(), 'button'),
      send,
    );
  }
  private pairKiosk() {
    const d = modal('Подключить киоск');
    let name = '',
      reason = '';
    d.append(
      el(
        'p',
        '',
        'Сервер выдаст ID и ключ для iPad на 30 минут. Выдавайте их, когда iPad рядом с вами. Уже подключённый iPad сначала нужно переустановить: приложение хранит прежнюю привязку.',
      ),
      field(
        'Название киоска',
        name,
        (v) => {
          name = v;
        },
        { required: true, max: 120, id: 'kiosk-name', hint: 'Например: Киоск у входа' },
      ),
      field(
        'Причина подключения',
        '',
        (v) => {
          reason = v;
        },
        { required: true, max: 500, id: 'kiosk-reason' },
      ),
    );
    const error = el('p', 'notice error');
    error.setAttribute('role', 'alert');
    d.append(error);
    const send = button(
      'Выдать ID и ключ',
      () =>
        void (async () => {
          if (!name.trim() || reason.trim().length < 3) {
            error.textContent = 'Заполните название и причину (не короче 3 символов).';
            return;
          }
          send.disabled = true;
          try {
            if (await this.model.issueKiosk({ name: name.trim(), reason: reason.trim() }))
              d.close();
            else
              error.textContent = this.model.uncertain
                ? 'Ответ не получен. Обновите список: если киоск появился со статусом «Ждём ввода на iPad», а данных нет, выдайте новые.'
                : message(this.model.error);
          } finally {
            send.disabled = false;
          }
        })(),
      'button primary',
      'kiosk-issue',
    );
    d.append(
      button('Отмена', () => d.close(), 'button'),
      send,
    );
  }
  private revoke(device: DeviceRow) {
    const desk = device.mode === 'pos';
    const d = modal(desk ? 'Отключить кассу' : 'Отключить экран');
    let confirmation = '',
      reason = '';
    d.append(
      el(
        'p',
        '',
        desk
          ? `Сервер точки отключит «${device.name}» после получения команды. На этой кассе нельзя будет работать, пока её не подключат снова. Другие кассы и экраны продолжат работу.`
          : `Касса отключит «${device.name}» после получения команды. Заказы и другие экраны останутся доступны.`,
      ),
      field(
        desk ? 'Введите название кассы' : 'Введите название экрана',
        '',
        (v) => {
          confirmation = v;
        },
        { required: true, max: 120, hint: device.name },
      ),
      field(
        'Причина отключения',
        '',
        (v) => {
          reason = v;
        },
        { required: true, max: 500 },
      ),
    );
    const error = el('p', 'notice error');
    error.setAttribute('role', 'alert');
    d.append(error);
    const send = button(
      desk ? 'Отключить кассу' : 'Отключить экран',
      () =>
        void (async () => {
          if (confirmation.trim() !== device.name || reason.trim().length < 3) {
            error.textContent = 'Введите точное название и причину.';
            return;
          }
          send.disabled = true;
          try {
            if (
              await this.model.revoke({
                device_id: device.id,
                confirm_name: confirmation.trim(),
                reason: reason.trim(),
              })
            )
              d.close();
            else error.textContent = message(this.model.error);
          } finally {
            send.disabled = false;
          }
        })(),
      'button danger',
    );
    d.append(
      button('Отмена', () => d.close(), 'button'),
      send,
    );
  }
  private resetPassword() {
    const d = modal('Восстановить пароль кухни');
    let login = '',
      reason = '';
    d.append(
      el(
        'p',
        '',
        'Код действует 10 минут и показывается один раз. Введите его на уже подключённом экране кухни или сборки. Новый пароль не передаётся бэкофису.',
      ),
      field(
        'Подтвердите логин',
        '',
        (v) => {
          login = v;
        },
        { required: true, max: 64, hint: 'kitchen' },
      ),
      field(
        'Причина восстановления',
        '',
        (v) => {
          reason = v;
        },
        { required: true, max: 500 },
      ),
    );
    const error = el('p', 'notice error');
    error.setAttribute('role', 'alert');
    d.append(error);
    const send = button(
      'Выдать одноразовый код',
      () =>
        void (async () => {
          if (login !== 'kitchen' || reason.trim().length < 3) {
            error.textContent = 'Введите kitchen и причину восстановления.';
            return;
          }
          send.disabled = true;
          try {
            if (await this.model.resetPassword({ confirm_login: login, reason: reason.trim() }))
              d.close();
            else
              error.textContent =
                'Код не выдан. Если действующий код уже был выпущен, дождитесь его истечения. Ответ неизвестен - проверьте журнал перед повтором.';
          } finally {
            send.disabled = false;
          }
        })(),
      'button primary',
    );
    d.append(
      button('Отмена', () => d.close(), 'button'),
      send,
    );
  }
  private async resetHistory() {
    const d = modal('Журнал восстановления пароля'),
      body = el('div');
    d.append(
      body,
      button('Закрыть', () => d.close(), 'button'),
    );
    try {
      const rows = await this.model.resetHistory();
      if (!d.isConnected) return;
      for (const e of rows)
        body.append(el('p', '', `${date(String(e['at']))} · ${e['action']} · ${e['reason']}`));
      if (!rows.length) body.append(el('p', 'muted', 'Записей пока нет.'));
    } catch (e) {
      body.textContent = message(e);
    }
  }
  private async history(device: DeviceRow) {
    const d = modal(`Журнал: ${device.name}`),
      body = el('div');
    d.append(
      body,
      button('Закрыть', () => d.close(), 'button'),
    );
    try {
      const entries = await this.model.history(device.id);
      if (!d.isConnected) return;
      for (const e of entries)
        body.append(el('p', '', `${date(String(e['at']))} · ${e['action']} · ${e['reason']}`));
      if (!entries.length) body.append(el('p', 'muted', 'Записей пока нет.'));
    } catch (error) {
      if (d.isConnected) body.append(el('p', 'notice error', message(error)));
    }
  }
}
