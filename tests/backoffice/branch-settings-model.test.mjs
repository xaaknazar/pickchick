// «Настройки точки» (cloud 102): the checks of the cabinet before it draws or sends anything, the
// form, the receipt preview (Kazakh first and larger), the texts in Russian; the paths of the
// cabinet and of its server proxy, and the right of the command. Synthetic names and ids only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WEEKDAYS,
  branchSettingsAvailable,
  deliveryText,
  formChanged,
  formOf,
  isProblem,
  normalPhone,
  parseBranchSettings,
  reasonProblem,
  receiptPreview,
  saveCommand,
  settingsErrorText,
  settingsOfForm,
  startOptions,
  startText,
} from '../../apps/backoffice/dist/branch-settings-model.js';
import { ApiError, allowedPath } from '../../apps/backoffice/dist/api.js';
import { commandPermission } from '../../apps/backoffice/dist/operations-model.js';
import { OWNER_ONLY_PERMISSIONS } from '../../apps/backoffice/dist/admin-users-model.js';
import { allowed } from '../../apps/backoffice/server.mjs';

const B1 = '10000000-0000-4000-8000-000000000001';
const hours = () => [
  { open: '10:00', close: '22:00' },
  { open: '10:00', close: '22:00' },
  { open: '10:00', close: '22:00' },
  { open: '10:00', close: '22:00' },
  { open: '10:00', close: '02:00' },
  { open: '00:00', close: '24:00' },
  null,
];
const settings = (extra = {}) => ({
  address_kk: 'Алматы қ., Абай даңғылы, 1',
  address_ru: 'г. Алматы, проспект Абая, 1',
  phone: '+77000000000',
  opening_hours: hours(),
  business_day_start: 240,
  receipt: {
    thanks_kk: ['Рахмет!'],
    thanks_ru: ['Спасибо!'],
    footer_kk: [],
    footer_ru: [],
  },
  ...extra,
});
const answer = (extra = {}) => ({
  schema_version: 1,
  branch: { id: B1, code: 'SYN1', name: 'Синтетическая точка', timezone: 'Asia/Almaty' },
  legal_entity: { name: 'ТОО Синтетика', bin: '000000000000' },
  version: 2,
  saved_at: '2026-12-05T08:30:00.000Z',
  saved_by: 'Синтетический владелец',
  reason: 'Новые часы',
  settings: settings(),
  history: [
    {
      version: 2,
      saved_at: '2026-12-05T08:30:00.000Z',
      saved_by: 'Синтетический владелец',
      reason: 'Новые часы',
    },
    { version: 1, saved_at: '2026-12-04T08:30:00.000Z', saved_by: null, reason: 'Первая версия' },
  ],
  receipt_delivery: { state: 'published', version: 7, recorded_at: '2026-12-05T08:30:01.000Z' },
  can_edit: true,
  ...extra,
});

test('the capability, the right of the command and the paths of the cabinet and its proxy', () => {
  assert.equal(branchSettingsAvailable({ capabilities: { branch_settings: true } }), true);
  for (const data of [null, undefined, {}, { capabilities: { branch_settings: 'true' } }])
    assert.equal(branchSettingsAvailable(data), false);
  assert.equal(commandPermission({ type: 'branch_settings_save' }), 'admin.settings');
  assert.ok(OWNER_ONLY_PERMISSIONS.includes('admin.settings'));
  assert.equal(allowedPath(`operations/branches/${B1}/admin/settings`), true);
  assert.equal(allowedPath(`operations/branches/${B1}/admin/settings?x=1`), false);
  assert.equal(allowedPath(`operations/branches/not-a-uuid/admin/settings`), false);
  assert.equal(allowed('GET', `/v1/admin/backoffice/branches/${B1}/admin/settings`), true);
  assert.equal(allowed('POST', `/v1/admin/backoffice/branches/${B1}/admin/settings`), false);
  assert.equal(allowed('GET', `/v1/admin/backoffice/branches/${B1}/admin/settings/1`), false);
});

test('the answer is checked before it is drawn', () => {
  const v = parseBranchSettings(answer());
  assert.equal(v.version, 2);
  assert.equal(v.delivery.state, 'published');
  assert.equal(v.settings.opening_hours[6], null);
  assert.equal(v.history.length, 2);
  assert.equal(parseBranchSettings(answer({ legal_entity: null })).legal_entity, null);
  const first = parseBranchSettings(
    answer({ version: null, saved_at: null, saved_by: null, reason: null, history: [] }),
  );
  assert.equal(first.version, null);
  const bad = [
    { schema_version: 2 },
    { branch: { id: 'x', code: 'SYN1', name: 'Точка' } },
    { receipt_delivery: { state: 'lost', version: null, recorded_at: null } },
    { settings: settings({ business_day_start: 45 }) },
    { settings: settings({ business_day_start: 390 }) },
    { settings: settings({ phone: '87000000000' }) },
    { settings: settings({ opening_hours: hours().slice(0, 6) }) },
    {
      settings: settings({
        opening_hours: [...hours().slice(0, 6), { open: '25:00', close: '22:00' }],
      }),
    },
    {
      settings: settings({
        receipt: { thanks_kk: ['a', 'b', 'c'], thanks_ru: [], footer_kk: [], footer_ru: [] },
      }),
    },
    {
      settings: settings({
        receipt: { thanks_kk: ['x'.repeat(49)], thanks_ru: [], footer_kk: [], footer_ru: [] },
      }),
    },
    { saved_at: 'вчера' },
    {
      history: [{ version: 0, saved_at: '2026-12-05T08:30:00.000Z', saved_by: null, reason: 'a' }],
    },
  ];
  for (const extra of bad)
    assert.throws(
      () => parseBranchSettings(answer(extra)),
      (e) => e instanceof ApiError && e.code === 'INVALID_RESPONSE',
      JSON.stringify(extra),
    );
});

test('the form: a phone as typed, the hours, the start, the receipt lines and the problems in Russian', () => {
  const v = parseBranchSettings(answer());
  const f = formOf(v.settings);
  assert.equal(f.hours[6].closed, true);
  assert.equal(f.thanks_kk, 'Рахмет!');
  assert.equal(formChanged(v, f), false);
  const out = settingsOfForm(f);
  assert.ok(!isProblem(out));
  assert.deepEqual(out.settings, v.settings);
  assert.deepEqual(saveCommand(v, out.settings), {
    type: 'branch_settings_save',
    expected_version: 2,
    settings: v.settings,
  });
  assert.equal(saveCommand({ ...v, version: null }, out.settings).expected_version, 0);

  assert.equal(normalPhone('8 (700) 000-00-00'), '+77000000000');
  assert.equal(normalPhone('7 700 000 00 00'), '+77000000000');
  assert.equal(normalPhone('+7 700 000 00 00'), '+77000000000');
  f.phone = '8 700 000 00 01';
  f.thanks_ru = '  Спасибо!  \n\n  Ждём снова  ';
  const changed = settingsOfForm(f);
  assert.ok(!isProblem(changed));
  assert.equal(changed.settings.phone, '+77000000001');
  assert.deepEqual(changed.settings.receipt.thanks_ru, ['Спасибо!', 'Ждём снова']);
  assert.equal(formChanged(v, f), true);

  assert.equal(startText(0), '00:00');
  assert.equal(startText(330), '05:30');
  const options = startOptions();
  assert.equal(options.length, 13);
  assert.deepEqual(options.at(-1), { value: '360', label: '06:00' });
  assert.equal(WEEKDAYS[0], 'Понедельник');

  const problem = (patch) => {
    const out = settingsOfForm({ ...formOf(v.settings), ...patch });
    assert.ok(isProblem(out), JSON.stringify(patch));
    return out;
  };
  assert.equal(problem({ address_ru: '' }).field, 'address_ru');
  assert.equal(problem({ phone: '12345' }).field, 'phone');
  const day = formOf(v.settings).hours;
  day[2] = { closed: false, open: '10:00', close: '10:00' };
  assert.match(problem({ hours: day }).text, /^Среда: открытие и закрытие совпадают/);
  const late = formOf(v.settings).hours;
  late[0] = { closed: false, open: '9:00', close: '22:00' };
  assert.equal(problem({ hours: late }).field, 'hours.0');
  assert.equal(problem({ start: 45 }).field, 'start');
  assert.equal(problem({ start: 390 }).field, 'start');
  assert.match(problem({ thanks_kk: 'а\nб\nв' }).text, /не больше 2 строк/);
  assert.match(problem({ footer_ru: 'я'.repeat(49) }).text, /строка 1 длиннее 48 символов/);
  assert.equal(problem({ footer_kk: 'Сау болыңыз' }).field, 'footer_ru');
  assert.equal(problem({ address_kk: 'а б' }).field, 'address_kk');
  assert.equal(reasonProblem(' а '), 'Напишите причину изменения (не меньше 3 символов).');
  assert.equal(reasonProblem('Новые часы'), null);

  // Every Russian text: no long dash, no «тест».
  const texts = [
    ...['address_ru', 'phone', 'start', 'thanks_kk', 'footer_kk'].map((k) =>
      settingsOfForm({ ...formOf(v.settings), [k]: k === 'start' ? 45 : 'а\nб\nв' }),
    ),
  ]
    .filter(isProblem)
    .map((p) => p.text);
  for (const t of texts) assert.doesNotMatch(t, /[–—]|тест/i, t);
});

test('the receipt preview: Kazakh first and larger, the built-in lines without texts, the footer after the site', () => {
  const f = formOf(parseBranchSettings(answer()).settings);
  assert.deepEqual(receiptPreview(f), [
    { lead: true, text: 'Рахмет!' },
    { lead: false, text: 'Спасибо!' },
    { lead: false, text: 'pickchick.kz' },
  ]);
  f.footer_kk = 'Instagram: @synthetic';
  f.footer_ru = 'Инстаграм: @synthetic';
  assert.deepEqual(receiptPreview(f).slice(-2), [
    { lead: true, text: 'Instagram: @synthetic' },
    { lead: false, text: 'Инстаграм: @synthetic' },
  ]);
  f.thanks_kk = '';
  const plain = receiptPreview(f);
  assert.equal(plain[0].lead, false);
  assert.equal(plain[0].text, 'PickChick-ті таңдағаныңызға рахмет!');
  assert.equal(plain[1].text, 'Спасибо, что выбрали PickChick!');
});

test('texts: the delivery of the receipt texts and the refusals of the server', () => {
  const at = { version: 7, recorded_at: '2026-12-05T08:30:01.000Z' };
  const states = [
    'none',
    'no_register',
    'not_sent',
    'published',
    'delivered',
    'applied',
    'rejected',
    'old_edge',
  ];
  const seen = new Set();
  for (const state of states) {
    const t = deliveryText({ state, ...at });
    assert.ok(t.length > 10, state);
    assert.doesNotMatch(t, /[–—]|тест/i, t);
    seen.add(t);
  }
  assert.equal(seen.size, states.length);
  assert.match(deliveryText({ state: 'applied', ...at }), /версия справочников 7/);
  assert.match(
    settingsErrorText(new ApiError('CONFLICT', 409, 'BRANCH_SETTINGS_STALE')),
    /изменили в другом окне/,
  );
  assert.match(settingsErrorText(new ApiError('FORBIDDEN', 403)), /только владелец/);
  assert.match(settingsErrorText(new ApiError('NOT_READY', 503)), /не включены/);
  assert.match(settingsErrorText(new Error('x')), /Не удалось связаться/);
});
