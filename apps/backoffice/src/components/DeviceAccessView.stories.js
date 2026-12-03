import { DeviceAccessView } from './DeviceAccessView.js';
import { DevicesModel } from '../devices-model.js';
import { PointInstallModel } from '../point-install-model.js';
import { surface, rows, branch, actor } from '../../../operations-storybook/surface.mjs';
export default { title: 'Backoffice/Devices' };
function render(
  role = 'manager',
  showCode = false,
  kiosk = false,
  desk = false,
  point = false,
  server = false,
) {
  return surface('backoffice', (root) => {
    const css = globalThis.document.createElement('link');
    css.rel = 'stylesheet';
    css.href = '/backoffice-assets/device-center.css';
    css.dataset.operationStory = '';
    globalThis.document.head.append(css);
    const now = new Date().toISOString();
    const devices = rows.map((d, i) => ({
      ...d,
      inventory_revision: 0,
      location: i === 0 ? 'Кассовая зона' : '',
      last_seen_at: i === 0 ? now : null,
      edge_last_seen_at: now,
      presence: [1, 2].includes(i)
        ? {
            observed_at: now,
            state: 'active',
            issue: 'none',
            app_version: i === 1 ? '0.1.0 (15)' : null,
            menu_version: 10,
          }
        : null,
    }));
    devices.push({
      id: '00000000-0000-4000-8000-000000000008',
      name: 'Меню над кассой',
      kind: 'usb_tv',
      status: 'unmonitored',
      location: 'Зал',
      inventory_revision: 1,
      archived: false,
    });
    if (kiosk)
      devices.push({
        id: '00000000-0000-4000-8000-000000000009',
        name: 'Киоск у входа',
        kind: 'kiosk',
        status: 'active',
        kiosk_pairing: { login: 'ipad-k7m2q9', expires_at: '2099-01-01T00:00:00Z' },
      });
    // «Добавить кассу»: one paired desk and one waiting for its code.
    if (desk)
      devices.push(
        {
          id: '00000000-0000-4000-8000-000000000010',
          name: 'Касса 1',
          kind: 'pos',
          status: 'active',
          mode: 'pos',
          generation: 1,
          paired_at: '2026-12-02T05:00:00Z',
          edge_device_id: rows[0].id,
          edge_last_seen_at: now,
          command_action: 'pair',
          command_state: 'paired',
          presence: null,
        },
        {
          id: '00000000-0000-4000-8000-000000000011',
          name: 'Касса 2',
          kind: 'pos',
          status: 'pending',
          mode: 'pos',
          generation: 1,
          paired_at: null,
          edge_device_id: rows[0].id,
          edge_last_seen_at: now,
          command_action: 'pair',
          command_state: 'applied',
          code_expires_at: '2099-01-01T00:00:00Z',
          presence: null,
        },
      );
    const snapshot = {
      kiosk_pairing_enabled: role === 'manager',
      branch_id: branch,
      role,
      devices,
      as_of: now,
      pairing_enabled: true,
      inventory_enabled: true,
    };
    const model = new DevicesModel(
      async (path) => (path.endsWith('/events') ? { events: [] } : snapshot),
      () => {
        root.replaceChildren();
        view.render(root);
      },
    );
    model.now = () => Date.now();
    model.actor = actor;
    model.branch = branch;
    model.data = snapshot;
    if (showCode)
      model.code = {
        command_id: actor,
        device_id: desk ? '00000000-0000-4000-8000-000000000011' : rows[3].id,
        code: 'abcd-abcd-abcd-abcd-abcd-abcd-abcd-abcd',
        expires_at: '2099-01-01T00:00:00Z',
        ...(desk ? { purpose: 'pos', short_code: '4827' } : {}),
      };
    if (kiosk)
      model.kiosk = {
        device_id: '00000000-0000-4000-8000-000000000009',
        login: 'ipad-k7m2q9',
        password: 'abcd2345efgh6789',
        expires_at: '2099-01-01T00:00:00Z',
      };
    // «Установить основную кассу»: offered by the server, one code issued and one used before.
    let install = null;
    if (point) {
      install = new PointInstallModel(
        async () => ({ codes: [] }),
        () => {},
      );
      install.actor = actor;
      install.branch = branch;
      install.available = true;
      install.codes = [
        {
          id: '00000000-0000-4000-8000-000000000012',
          created_at: now,
          expires_at: '2099-01-01T00:00:00Z',
          state: 'waiting',
          computer_name: null,
        },
      ];
      install.issued = { code: '4827', expires_at: '2099-01-01T00:00:00Z' };
      // «Заменить сервер точки»: the point already has a server installed from a code.
      if (server) {
        install.issued = null;
        install.serverKnown = true;
        install.replaceAvailable = true;
        install.server = {
          id: '00000000-0000-4000-8000-000000000013',
          name: 'Сервер точки',
          computer_name: 'PICKCHICK-01',
          since: '2026-12-03T06:00:00Z',
          seen_at: null,
        };
      }
    }
    const view = new DeviceAccessView(model, install);
    view.render(root);
  });
}
export const Manager = { render: () => render() };
export const Analyst = { render: () => render('analyst') };
export const OneTimeCode = { render: () => render('manager', true) };
export const KioskPairing = { render: () => render('manager', false, true) };
export const DeskCode = { render: () => render('manager', true, false, true) };
export const PointCode = { render: () => render('manager', false, false, false, true) };
export const PointServer = { render: () => render('manager', false, false, false, true, true) };
