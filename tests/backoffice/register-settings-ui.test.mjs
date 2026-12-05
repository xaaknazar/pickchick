// «Справочники кассы» (stage 4, owner 04.12.2026): the cabinet side, pure, no browser. The read
// GET .../ops/nomenclature?register=settings, the command register_settings_publish, the draft,
// the codes of new rows, the client checks and the delivery line. Synthetic values only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { allowedPath, reasonMessage } from '../../apps/backoffice/dist/api.js';
import { allowed } from '../../apps/backoffice/server.mjs';
import { commandPermission, RIGHTS_TEXT } from '../../apps/backoffice/dist/operations-model.js';
import { auditAction } from '../../apps/backoffice/dist/audit-model.js';
import {
  BUILTIN_REASONS,
  PAYMENT_CODES,
  PAYMENT_LABELS,
  REGISTER_SECTION,
  REGISTER_SETTINGS_REASON,
  WRITEOFF_HINT,
  addCashType,
  addReason,
  almatyClock,
  canPublish,
  canRemoveCash,
  canRemoveReason,
  changedBlocks,
  codeFromName,
  draftPayload,
  moveRow,
  publishCommand,
  publishResult,
  publishResultText,
  registerDirty,
  registerDraft,
  registerErrorText,
  registerProblems,
  registerSettingsAvailable,
  registerSettingsQuery,
  registerSettingsView,
  registerStatus,
  registerWarnings,
  rejectReasonText,
  transliterate,
} from '../../apps/backoffice/dist/register-settings-model.js';

const branch = randomUUID();
const LONG_DASHES = ['—', '–'];
const FISCAL = {
  cash: 'manual_webkassa',
  kaspi_terminal: 'manual_webkassa',
  kaspi_manual: 'manual_webkassa',
  chocofood: 'not_required',
  aggregator_yandex_eda: 'not_required',
  aggregator_glovo: 'not_required',
  staff_meal: 'not_required',
  marketing: 'not_required',
};
const NAMES = {
  cash: 'Наличные',
  kaspi_terminal: 'Kaspi',
  kaspi_manual: 'Kaspi перевод',
  chocofood: 'ChocoFood',
  aggregator_yandex_eda: 'Яндекс',
  aggregator_glovo: 'Glovo',
  staff_meal: 'Питание персонала',
  marketing: 'Маркетинг',
};
const REASONS = [
  ['guest_changed_mind', 'Гость передумал', true],
  ['wrong_order', 'Неверный заказ', true],
  ['quality', 'Качество блюда', true],
  ['aggregator_cancelled', 'Агрегатор отменил', false],
  ['cashier_error', 'Ошибка кассира', false],
  ['other', 'Другое', false],
];
/** The answer of the server: the starter set (as in iiko) or a published version. */
const answer = (over = {}) => ({
  version: null,
  settings_id: null,
  published_at: null,
  starter: true,
  payload: {
    // Sort numbers of the server are not 0, 1, 2…: the order is what counts.
    // A server before cloud 096: the eight methods of 092 (the 096 answer is checked below).
    payment_types: PAYMENT_CODES.filter((code) => code !== 'aggregator_wolt').map((code, i) => ({
      code,
      name: NAMES[code],
      enabled: i < 6,
      fiscal_policy: FISCAL[code],
      sort: (i + 1) * 10,
    })),
    removal_reasons: REASONS.map(([code, name, writeoff], i) => ({
      code,
      name,
      writeoff,
      active: true,
      sort: (i + 1) * 10,
    })),
    cash_types: [
      ['cash_in', 'Внесение', 'in'],
      ['podotchet', 'Подотчёт', 'out'],
      ['collection', 'Инкассация', 'out'],
      ['supplier_advance', 'Аванс поставщику', 'out'],
    ].map(([code, name, direction], i) => ({
      code,
      name,
      direction,
      account: null,
      active: true,
      sort: (i + 1) * 10,
    })),
  },
  delivery: {
    state: 'none',
    reason: null,
    delivered_at: null,
    recorded_at: null,
    applied_version: null,
  },
  can_edit: true,
  ...over,
});
const published = (n = 3, delivery = {}) =>
  answer({
    version: n,
    settings_id: randomUUID(),
    published_at: '2026-12-04T05:00:00.000Z',
    starter: false,
    delivery: {
      state: 'published',
      reason: null,
      delivered_at: null,
      recorded_at: null,
      applied_version: null,
      ...delivery,
    },
  });

test('«Справочники кассы»: the query, the capability, the right, the audit and the errors', async () => {
  assert.deepEqual(registerSettingsQuery(), { register: 'settings' });
  for (const [query, ok] of Object.entries({
    'register=settings': true,
    'register=settings&date=2026-12-04': false,
    'register=settings&register=settings': false,
    'register=other': false,
    'register=settings&store=stores': false,
    [`register=settings&id=${randomUUID()}`]: false,
    'store=place_rules': true,
  })) {
    const path = `operations/branches/${branch}/ops/nomenclature?${query}`;
    assert.equal(allowedPath(path), ok, 'cabinet ' + query);
    assert.equal(
      allowed('GET', `/v1/admin/backoffice/branches/${branch}/ops/nomenclature?${query}`),
      ok,
      'proxy ' + query,
    );
  }
  // The modules of the page are among the static files of the operator proxy.
  const server = await readFile(
    new URL('../../apps/backoffice/server.mjs', import.meta.url),
    'utf8',
  );
  assert.match(server, /'register-settings',\s+'register-settings-model',/);
  assert.equal(registerSettingsAvailable({ capabilities: { register_settings: true } }), true);
  assert.equal(registerSettingsAvailable({ capabilities: { register_settings: 'yes' } }), false);
  assert.equal(registerSettingsAvailable({ capabilities: { pos_day: true } }), false);
  assert.equal(registerSettingsAvailable(null), false);
  assert.deepEqual(REGISTER_SECTION.slice(0, 2), ['register', 'Справочники кассы']);
  assert.equal(commandPermission({ type: 'register_settings_publish' }), 'register.settings');
  assert.ok(RIGHTS_TEXT['register.settings']);
  assert.deepEqual(auditAction('register_settings_publish').section, 'Касса');
  assert.match(REGISTER_SETTINGS_REASON, /^Касса: справочники кассы/);
  for (const reason of [
    'REGISTER_SETTINGS_INVALID',
    'REGISTER_REASON_BUILTIN_MISSING',
    'REGISTER_NO_ACTIVE_REASON',
  ]) {
    assert.ok(reasonMessage(reason), reason);
    assert.ok(registerErrorText({ code: 'INVALID_REQUEST', reason }), reason);
  }
  assert.match(registerErrorText({ code: 'FORBIDDEN' }), /управляющий/);
  assert.match(registerErrorText({ code: 'NOT_READY' }), /не включены/);
  assert.match(registerErrorText({ code: 'CONFLICT' }), /Загрузите их заново/);
  assert.equal(registerErrorText({ code: 'SERVICE_UNAVAILABLE' }), null);
  assert.match(WRITEOFF_HINT, /Удаление блюд со списанием/);
  assert.match(WRITEOFF_HINT, /кухня уже начала готовить/);
});

test('«Справочники кассы»: the answer is checked', () => {
  const v = registerSettingsView(answer(), branch);
  assert.equal(v.starter, true);
  assert.equal(v.version, null);
  assert.equal(v.payload.payment_types.length, 8);
  // «Wolt на кассе» (cloud 096): nine methods with aggregator_wolt, or eight without it.
  const wolt = answer();
  wolt.payload.payment_types.splice(6, 0, {
    code: 'aggregator_wolt',
    name: 'Wolt',
    enabled: false,
    fiscal_policy: 'not_required',
    sort: 65,
  });
  const nine = registerSettingsView({ ...wolt, schema_version: 3 }, branch);
  assert.deepEqual(
    nine.payload.payment_types.map((t) => t.code),
    [...PAYMENT_CODES],
  );
  assert.equal(PAYMENT_LABELS.aggregator_wolt, 'Wolt');
  const eightWithWolt = globalThis.structuredClone(wolt);
  eightWithWolt.payload.payment_types.splice(0, 1);
  assert.throws(() => registerSettingsView(eightWithWolt, branch), /INVALID/);
  assert.equal(registerSettingsView({ ...answer(), branch_id: branch }, branch).can_edit, true);
  const p = published(4, { state: 'applied', recorded_at: '2026-12-04T05:10:00.000Z' });
  assert.equal(registerSettingsView(p, branch).delivery.applied_version, null);
  const bad = (over, what) =>
    assert.throws(() => registerSettingsView({ ...answer(), ...over }, branch), /INVALID/, what);
  bad({ branch_id: randomUUID() }, 'another branch');
  bad({ starter: 'yes' }, 'starter');
  bad({ can_edit: undefined }, 'can_edit');
  bad({ version: 0, settings_id: randomUUID() }, 'version 0');
  bad({ version: 2 }, 'a version without its id');
  bad({ delivery: { ...answer().delivery, state: 'lost' } }, 'delivery state');
  const payload = answer().payload;
  bad({ payload: { ...payload, payment_types: payload.payment_types.slice(1) } }, 'seven methods');
  bad(
    {
      payload: {
        ...payload,
        payment_types: [...payload.payment_types.slice(1), payload.payment_types[1]],
      },
    },
    'a method twice',
  );
  bad(
    {
      payload: {
        ...payload,
        payment_types: payload.payment_types.map((x, i) =>
          i ? x : { ...x, fiscal_policy: 'webkassa_auto' },
        ),
      },
    },
    'fiscal policy',
  );
  bad(
    {
      payload: {
        ...payload,
        removal_reasons: [...payload.removal_reasons, { ...payload.removal_reasons[0] }],
      },
    },
    'a reason code twice',
  );
  bad(
    {
      payload: {
        ...payload,
        cash_types: [{ ...payload.cash_types[0], code: 'Cash In' }],
      },
    },
    'a cash code of the contract',
  );
  bad(
    { payload: { ...payload, cash_types: [{ ...payload.cash_types[0], direction: 'both' }] } },
    'direction',
  );
});

test('«Справочники кассы»: codes of new rows come from the name in Latin letters', () => {
  assert.equal(transliterate('Пролил гость'), 'prolil_gost');
  assert.equal(transliterate('  Щи, борщ и ЁЖ!  '), 'shchi_borshch_i_ezh');
  assert.equal(transliterate('Қате тапсырыс'), 'qate_tapsyrys');
  assert.equal(transliterate('Café №5'), 'cafe_no5');
  const none = new Set();
  assert.equal(codeFromName('Пролил гость', none, 'reason'), 'prolil_gost');
  // Not starting with a letter, too short or empty: the prefix in front.
  assert.equal(codeFromName('5 минут ожидания', none, 'reason'), 'reason_5_minut_ozhidaniya');
  assert.equal(codeFromName('Я', none, 'cash'), 'ya');
  assert.equal(codeFromName('Ы', none, 'cash'), 'cash_y');
  assert.equal(codeFromName('!!!', none, 'cash'), 'cash');
  assert.equal(codeFromName('', none, 'reason'), 'reason');
  // Taken: _2, _3…
  const taken = new Set(['prolil_gost', 'prolil_gost_2', 'other']);
  assert.equal(codeFromName('Пролил гость', taken, 'reason'), 'prolil_gost_3');
  assert.equal(codeFromName('other', taken, 'reason'), 'other_2');
  // At most 48 signs, also with the suffix.
  const long = 'Очень длинное название причины удаления блюда для кассы';
  const code = codeFromName(long, none, 'reason');
  assert.ok(code.length <= 48, code);
  const again = codeFromName(long, new Set([code]), 'reason');
  assert.ok(again.length <= 48 && again.endsWith('_2'), again);
  for (const c of [code, again, 'cash', 'cash_y', 'ya', 'reason_5_minut_ozhidaniya'])
    assert.match(c, /^[a-z][a-z0-9_]{1,47}$/);
});

test('«Справочники кассы»: draft, order, add, remove, diff and the publish command', () => {
  const v = registerSettingsView(published(3), branch);
  const d = registerDraft(v);
  assert.equal(registerDirty(v, d), false);
  assert.deepEqual(changedBlocks(v, d), []);
  assert.equal(canPublish(v, d), false, 'nothing changed');
  // The order: up and down, the sort numbers 0, 1, 2… on publish.
  assert.equal(moveRow(d.payment_types, 0, -1), false, 'the first row stays');
  assert.equal(moveRow(d.payment_types, 7, 1), false, 'the last row stays');
  assert.equal(moveRow(d.payment_types, 1, -1), true);
  assert.deepEqual(changedBlocks(v, d), ['payments']);
  assert.equal(canPublish(v, d), true);
  assert.equal(moveRow(d.payment_types, 0, 1), true);
  assert.equal(registerDirty(v, d), false, 'moved back: no change');
  // A name typed with spaces is the same name.
  d.payment_types[0].name = '  Наличные ';
  assert.equal(registerDirty(v, d), false);
  d.payment_types[0].fiscal_policy = 'not_required';
  assert.deepEqual(changedBlocks(v, d), ['payments']);
  d.payment_types[0].fiscal_policy = 'manual_webkassa';
  // Cash: an empty article is null.
  d.cash_types[0].account = '   ';
  assert.equal(registerDirty(v, d), false);
  d.cash_types[0].account = 'Прочие поступления';
  assert.deepEqual(changedBlocks(v, d), ['cash']);
  // A new own reason and a new cash type: codes from the names, unique.
  const r = addReason(d);
  r.name = 'Пролил гость';
  r.writeoff = true;
  const r2 = addReason(d);
  r2.name = 'Пролил гость!';
  const c = addCashType(d);
  c.name = 'Подотчёт';
  c.account = '';
  assert.deepEqual(changedBlocks(v, d), ['reasons', 'cash']);
  // Built-ins never go; an own published reason neither; new rows do.
  assert.equal(canRemoveReason(v, d.removal_reasons[0]), false);
  assert.equal(canRemoveReason(v, r), true);
  assert.equal(canRemoveCash(v, d.cash_types[1]), false, 'published: hidden, not removed');
  assert.equal(canRemoveCash(v, c), true);
  const command = publishCommand(d);
  assert.equal(command.type, 'register_settings_publish');
  assert.deepEqual(
    command.payment_types.map((p) => p.sort),
    [0, 1, 2, 3, 4, 5, 6, 7],
  );
  assert.deepEqual(command.removal_reasons.slice(-2), [
    { code: 'prolil_gost', name: 'Пролил гость', writeoff: true, active: true, sort: 6 },
    { code: 'prolil_gost_2', name: 'Пролил гость!', writeoff: false, active: true, sort: 7 },
  ]);
  // «Подотчёт» is taken by the published type: the new one gets _2.
  assert.deepEqual(command.cash_types.at(-1), {
    code: 'podotchet_2',
    name: 'Подотчёт',
    direction: 'out',
    account: null,
    active: true,
    sort: 4,
  });
  assert.equal(command.cash_types[0].account, 'Прочие поступления');
  assert.deepEqual(Object.keys(command).sort(), [
    'cash_types',
    'payment_types',
    'removal_reasons',
    'type',
  ]);
  // The payload has exactly the fields of the contract.
  assert.deepEqual(Object.keys(draftPayload(d).payment_types[0]).sort(), [
    'code',
    'enabled',
    'fiscal_policy',
    'name',
    'sort',
  ]);
  // Removing the new rows brings the draft back.
  d.removal_reasons.splice(-2, 2);
  d.cash_types.pop();
  d.cash_types[0].account = '';
  assert.equal(registerDirty(v, d), false);
  // Hidden reason is a change; removed by nobody.
  d.removal_reasons[5].active = false;
  assert.deepEqual(changedBlocks(v, d), ['reasons']);
});

test('«Справочники кассы»: the starter set goes as it is, removable before the first send', () => {
  const v = registerSettingsView(answer(), branch);
  const d = registerDraft(v);
  assert.equal(registerDirty(v, d), false);
  assert.equal(canPublish(v, d), true, 'the starter set is not on the cash desk yet');
  assert.equal(canRemoveCash(v, d.cash_types[0]), true, 'never sent');
  assert.equal(canRemoveReason(v, d.removal_reasons[0]), false, 'built-in');
  // Read only: never.
  const ro = registerSettingsView(answer({ can_edit: false }), branch);
  assert.equal(canPublish(ro, registerDraft(ro)), false);
  // At most 50 reasons.
  for (let i = d.removal_reasons.length; i < 50; i++) addReason(d).name = `Причина ${i}`;
  assert.equal(addReason(d), null);
  assert.equal(registerProblems(d).length, 0, JSON.stringify(registerProblems(d)));
});

test('«Справочники кассы»: client checks in words', () => {
  const v = registerSettingsView(published(2), branch);
  const d = registerDraft(v);
  assert.deepEqual(registerProblems(d), []);
  const texts = () => registerProblems(d).map((p) => `${p.block}: ${p.text}`);
  d.payment_types[1].name = '   ';
  d.removal_reasons[0].name = 'Ж'.repeat(61);
  assert.deepEqual(texts(), [
    'payments: Тип оплаты «Kaspi терминал»: впишите название.',
    'reasons: Причина удаления № 1: название длиннее 60 знаков, сократите его.',
  ]);
  assert.equal(canPublish(v, d), false);
  d.payment_types[1].name = 'Kaspi';
  d.removal_reasons[0].name = 'Гость передумал';
  // At least one active reason.
  for (const r of d.removal_reasons) r.active = false;
  assert.match(texts().join('\n'), /хотя бы одну причину удаления/);
  d.removal_reasons[2].active = true;
  // The same name twice.
  const r = addReason(d);
  r.name = ' гость ПЕРЕДУМАЛ ';
  assert.match(texts().join('\n'), /два раза «гость ПЕРЕДУМАЛ»/);
  r.name = '';
  assert.match(texts().join('\n'), /Причина удаления № 7: впишите название/);
  d.removal_reasons.pop();
  // A built-in removed (a damaged editor): refused.
  const builtin = d.removal_reasons.shift();
  assert.match(texts().join('\n'), /Гость передумал.*встроенная/);
  d.removal_reasons.unshift(builtin);
  // Codes: unique and of the contract (a damaged answer).
  d.cash_types[1].code = d.cash_types[0].code;
  assert.match(texts().join('\n'), /cash: Внесения и изъятия: два элемента совпадают/);
  d.cash_types[1].code = 'podotchet';
  d.cash_types[2].account = 'Ж'.repeat(101);
  assert.match(texts().join('\n'), /статья ДДС длиннее 100 знаков/);
  d.cash_types[2].account = '';
  assert.deepEqual(registerProblems(d), []);
  // No payment on: a warning, not a stop.
  for (const p of d.payment_types) p.enabled = false;
  assert.match(registerWarnings(d).join(' '), /ни один тип оплаты/);
  assert.deepEqual(registerProblems(d), []);
  assert.equal(canPublish(v, d), true);
  for (const t of [...texts(), ...registerWarnings(d)])
    assert.ok(!LONG_DASHES.some((x) => t.includes(x)), t);
});

test('«Справочники кассы»: the delivery line and the answer of the command', () => {
  const now = new Date('2026-12-04T09:00:00.000Z'); // 14:00 in Almaty
  const status = (over, delivery) =>
    registerStatus(registerSettingsView({ ...published(5, delivery), ...over }, branch), now);
  const starter = registerStatus(registerSettingsView(answer(), branch), now);
  assert.equal(starter.title, 'Ещё не отправлялось на кассу: ниже стартовый набор, как в iiko.');
  assert.equal(starter.tone, 'off');
  assert.equal(status({}, {}).title, 'Версия 5: отправлена - ждём сервер точки');
  assert.equal(
    status({}, { state: 'delivered', delivered_at: '2026-12-04T08:58:00.000Z' }).title,
    'Версия 5: получена точкой в 13:58',
  );
  const applied = status(
    {},
    { state: 'applied', recorded_at: '2026-12-04T08:59:00.000Z', applied_version: 5 },
  );
  assert.equal(applied.title, 'Версия 5: применена на кассе в 13:59');
  assert.equal(applied.tone, 'good');
  // Just after midnight in Almaty is today; another Almaty day comes with the date.
  assert.equal(almatyClock('2026-12-03T19:30:00.000Z', now), '00:30');
  assert.equal(almatyClock('2026-12-02T08:00:00.000Z', now), '02.12 13:00');
  const rejected = status(
    {},
    { state: 'rejected', reason: 'NO_ENABLED_PAYMENT', applied_version: 4 },
  );
  assert.equal(
    rejected.title,
    'Версия 5: точка отклонила: на кассе включены продажи, а в версии не осталось ни одной включённой оплаты',
  );
  assert.equal(rejected.tone, 'bad');
  assert.match(rejected.detail, /осталась версия 4/);
  assert.match(rejectReasonText('SCHEMA_UNSUPPORTED'), /сервер точки нужно обновить/);
  assert.match(rejectReasonText('VERSION_NOT_NEWER'), /такая же или более новая/);
  assert.match(rejectReasonText('INVALID_SETTINGS'), /не принял/);
  assert.match(rejectReasonText('FUTURE_REASON'), /FUTURE_REASON/);
  assert.match(status({}, { state: 'none' }).title, /на кассу ещё не отправлялась/);
  // The server says 'published' also while delivery is off: then nobody will pull it.
  assert.match(
    status({ delivery_enabled: false }, { state: 'published' }).title,
    /на кассу ещё не отправлялась/,
  );
  assert.match(
    status({ delivery_enabled: true }, { state: 'published' }).title,
    /ждём сервер точки/,
  );
  assert.match(status({}, { state: 'published', applied_version: 4 }).detail, /действует версия 4/);
  for (const s of [starter, applied, rejected])
    for (const t of [s.title, s.detail]) {
      assert.ok(!LONG_DASHES.some((x) => t.includes(x)), t);
      assert.ok(!/тест/i.test(t), t);
    }
  // The answer of register_settings_publish, inside the command envelope or bare.
  const id = randomUUID();
  const r = publishResult({
    status: 'applied',
    result: { version: 6, settings_id: id, changed: true },
  });
  assert.deepEqual(r, { version: 6, settings_id: id, changed: true });
  assert.match(publishResultText(r), /Версия 6 сохранена и отправлена на кассу/);
  assert.match(
    publishResultText(publishResult({ version: 5, settings_id: id, changed: false })),
    /уже отправлен на кассу \(версия 5\)/,
  );
  assert.equal(publishResult({ result: { version: 0, settings_id: id, changed: true } }), null);
  assert.match(publishResultText(null), /отправлены на кассу/);
  assert.equal(BUILTIN_REASONS.length, 6);
});
