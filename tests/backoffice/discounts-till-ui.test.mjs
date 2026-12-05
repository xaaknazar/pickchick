// «Скидки на кассе» (04.12, docs/operations/backoffice-pos-discounts.md) in the cabinet, pure, no
// browser: the discounts of the newest register settings version in the read
// GET .../ops/nomenclature?register=settings (`payload.discounts`, cloud 093), the «На кассе» line
// of an active discount (revision match and the delivery of that version) and the read-only tab
// «Скидки» of «Справочники кассы». A read without `discounts` (a server before 093) has none.
// Synthetic values only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  DISCOUNTS_TAB,
  DISCOUNTS_TAB_HEAD,
  PAYMENT_CODES,
  discountScopeText,
  discountsTabEmpty,
  registerDiscountRows,
  registerSettingsView,
} from '../../apps/backoffice/dist/register-settings-model.js';
import { forTill, tillStatus } from '../../apps/backoffice/dist/discounts-till-model.js';
import { RegisterDiscountSchema } from '../../packages/contracts/dist/index.js';

const LONG_DASH = /[–—]/;
const branch = randomUUID();
const schedule = { start_at: null, end_at: null, weekdays: [1, 2, 3, 4, 5, 6, 7], hours: [] };
/** A discount of a version, as the cloud builds it (RegisterDiscountSchema). */
const inVersion = (over = {}) => ({
  id: randomUUID(),
  revision: 2,
  name: 'Синтетическая скидка',
  receipt_name: null,
  kind: 'percent',
  percent_bp: 2500,
  value_minor: null,
  min_order_minor: null,
  scope: { categories: [], products: [] },
  channels: ['hall'],
  schedule,
  requires_manager_pin: true,
  combinable: true,
  ...over,
});
const lists = {
  // The eight methods of a schema 2 version (a server before cloud 096 has no aggregator_wolt).
  payment_types: PAYMENT_CODES.filter((code) => code !== 'aggregator_wolt').map((code, sort) => ({
    code,
    name: 'Оплата ' + sort,
    enabled: true,
    fiscal_policy: 'not_required',
    sort,
  })),
  removal_reasons: [
    { code: 'guest_changed_mind', name: 'Гость передумал', writeoff: true, active: true, sort: 0 },
  ],
  cash_types: [],
};
/** The read: a published version n with its discounts (undefined = a server before 093). */
const read = (n, discounts, delivery = {}) => ({
  version: n,
  settings_id: n === null ? null : randomUUID(),
  published_at: n === null ? null : '2026-12-04T05:00:00.000Z',
  starter: n === null,
  payload: { ...lists, ...(discounts === undefined ? {} : { discounts }) },
  delivery: {
    state: n === null ? 'none' : 'published',
    reason: null,
    delivered_at: null,
    recorded_at: null,
    applied_version: null,
    ...delivery,
  },
  delivery_enabled: true,
  can_edit: true,
});
/** A discount of the cabinet (GET .../ops/discounts), only what the line needs. */
const cabinet = (d, over = {}) => ({
  id: d.id,
  revision: d.revision,
  state: 'active',
  scope: { categories: [], products: [], channels: d.channels },
  ...over,
});

test('the read: payload.discounts of the newest version, none without the key', () => {
  const a = inVersion({ name: 'Скидка 25%' }),
    b = inVersion({
      name: 'FreedomSR',
      kind: 'open_amount',
      percent_bp: null,
      receipt_name: 'Скидка',
      channels: ['hall', 'glovo'],
      requires_manager_pin: false,
      combinable: false,
    });
  // The fixtures are what the contract allows in a schema-2 version.
  for (const d of [a, b]) assert.equal(RegisterDiscountSchema.safeParse(d).success, true);
  const v = registerSettingsView(read(4, [a, b]), branch);
  assert.deepEqual(
    v.discounts.map((d) => [d.id, d.revision, d.kind, d.receipt_name]),
    [
      [a.id, 2, 'percent', null],
      [b.id, 2, 'open_amount', 'Скидка'],
    ],
  );
  // Schema 2 of the read is taken; the lists of the editor stay as they were.
  assert.equal(registerSettingsView({ ...read(4, [a]), schema_version: 2 }, branch).version, 4);
  assert.equal(registerSettingsView(read(4, [a]), branch).payload.payment_types.length, 8);
  assert.equal('discounts' in registerSettingsView(read(4, [a]), branch).payload, false);
  // A server before cloud 093: no key, no discounts; the starter set has none either.
  assert.deepEqual(registerSettingsView(read(4, undefined), branch).discounts, []);
  assert.deepEqual(registerSettingsView(read(null, undefined), branch).discounts, []);
  assert.deepEqual(registerSettingsView(read(null, [a]), branch).discounts, []);
  const bad = (discounts, what) =>
    assert.throws(() => registerSettingsView(read(4, discounts), branch), /INVALID/, what);
  bad({}, 'not a list');
  bad([{ ...a, id: 'x' }], 'id');
  bad([{ ...a, revision: 0 }], 'revision');
  bad([{ ...a, kind: 'gift' }], 'kind');
  bad([{ ...a, percent_bp: null }], 'a percent without percent_bp');
  bad([{ ...a, kind: 'amount', percent_bp: null, value_minor: '50050' }], 'tiyn');
  bad([{ ...a, min_order_minor: 5000 }], 'min order as a number');
  bad([{ ...a, channels: [] }], 'no channel');
  bad([{ ...a, receipt_name: 'а'.repeat(41) }], 'receipt name');
  bad([a, a], 'twice');
  bad(
    Array.from({ length: 51 }, () => inVersion()),
    'more than 50',
  );
});

test('«На кассе»: revision match and the delivery of the newest version', () => {
  const a = inVersion();
  const line = (d, discounts, delivery, over = {}) =>
    tillStatus(d, { ...registerSettingsView(read(5, discounts, delivery), branch), ...over });
  const d = cabinet(a);
  // Not in the line: drafts, the archive, no read at all.
  assert.equal(
    tillStatus({ ...d, state: 'draft' }, registerSettingsView(read(5, [a]), branch)),
    null,
  );
  assert.equal(
    tillStatus({ ...d, state: 'archived' }, registerSettingsView(read(5, [a]), branch)),
    null,
  );
  assert.equal(tillStatus(d, null), null);
  // No published version yet.
  assert.deepEqual(tillStatus(d, registerSettingsView(read(null, undefined), branch)), {
    state: 'no_version',
    tone: 'off',
    text: 'Сначала опубликуйте справочники кассы',
  });
  // The version holds the discount with its current revision.
  assert.deepEqual(line(d, [a], { state: 'applied', applied_version: 5 }), {
    state: 'applied',
    tone: 'good',
    text: 'На кассе: применена, версия 5',
  });
  assert.deepEqual(line(d, [a], { state: 'delivered', delivered_at: '2026-12-04T05:01:00Z' }), {
    state: 'delivered',
    tone: 'wait',
    text: 'На кассе: доставлена на точку, версия 5, ждём применения',
  });
  assert.equal(line(d, [a], {}).state, 'waiting');
  assert.equal(line(d, [a], {}).text, 'На кассе: ждёт отправки');
  assert.deepEqual(line(d, [a], { state: 'rejected', reason: 'SCHEMA_UNSUPPORTED' }), {
    state: 'rejected',
    tone: 'bad',
    text: 'На кассе: точка не приняла версию 5 (сервер точки нужно обновить)',
  });
  // Delivery off on the server: the version waits as well.
  assert.equal(line(d, [a], {}, { delivery_enabled: false }).state, 'waiting');
  // An older revision in the version, another discount only, or no key: waits for a version.
  for (const discounts of [[{ ...a, revision: 1 }], [inVersion()], [], undefined])
    assert.deepEqual(line(d, discounts, { state: 'applied', applied_version: 5 }), {
      state: 'waiting',
      tone: 'wait',
      text: 'На кассе: ждёт отправки',
    });
  // A discount only for the app or the kiosk never goes to the cash desk.
  const app = cabinet(a, {
    scope: { categories: [], products: [], channels: ['mobile', 'kiosk'] },
  });
  assert.equal(forTill(app), false);
  assert.equal(forTill(d), true);
  assert.equal(line(app, [a], { state: 'applied' }).state, 'not_pos');
  assert.match(
    line(app, [a], { state: 'applied' }).text,
    /нет канала Зал, Яндекс Еда, Glovo или Wolt/,
  );
});

test('tab «Скидки»: one line per discount of the version, in words', () => {
  const v = registerSettingsView(
    read(6, [
      inVersion({
        name: 'Студенческий месяц',
        percent_bp: 1500,
        scope: { categories: ['students'], products: [] },
      }),
      inVersion({
        name: 'FreedomSR',
        kind: 'open_amount',
        percent_bp: null,
        channels: ['hall', 'yandex_eda', 'glovo'],
        requires_manager_pin: false,
        combinable: false,
      }),
      inVersion({
        name: 'Скидка 500',
        kind: 'amount',
        percent_bp: null,
        value_minor: '50000',
        min_order_minor: '500000',
        receipt_name: 'Скидка',
        scope: { categories: ['chicken', 'drinks'], products: ['cola'] },
      }),
    ]),
    branch,
  );
  assert.equal(DISCOUNTS_TAB, 'Скидки');
  assert.deepEqual(
    [...DISCOUNTS_TAB_HEAD],
    ['Скидка', 'Название в чеке', 'Размер', 'На что', 'Каналы', 'PIN', 'С другими скидками'],
  );
  // By name as the Russian alphabet sorts (Cyrillic first).
  assert.deepEqual(
    registerDiscountRows(v).map((r) => r.cells),
    [
      [
        'Скидка 500',
        'Скидка',
        '500 ₸, заказ от 5 000 ₸',
        'Категорий: 2, позиций: 1',
        'Зал',
        'Нужен',
        'Можно',
      ],
      ['Студенческий месяц', 'Как название', '15 %', 'Категорий: 1', 'Зал', 'Нужен', 'Можно'],
      [
        'FreedomSR',
        'Как название',
        'Сумму вводит кассир',
        'Всё меню',
        'Зал, Яндекс Еда, Glovo',
        'Не нужен',
        'Нельзя',
      ],
    ],
  );
  assert.equal(discountScopeText({ categories: [], products: ['a', 'b'] }), 'Позиций: 2');
  assert.match(
    discountsTabEmpty(registerSettingsView(read(null, undefined), branch)),
    /первую версию/,
  );
  assert.equal(
    discountsTabEmpty(registerSettingsView(read(3, []), branch)),
    'В версии 3 скидок нет.',
  );
  for (const row of registerDiscountRows(v))
    for (const cell of row.cells) assert.doesNotMatch(cell, LONG_DASH, cell);
});

test('sources: the till module is served by the operator proxy, plain hyphens only', async () => {
  const server = await readFile(
    new URL('../../apps/backoffice/server.mjs', import.meta.url),
    'utf8',
  );
  assert.match(server, /'discounts-model',\s+'discounts-till-model',/);
  for (const file of [
    'discounts-till-model.ts',
    'register-settings-model.ts',
    'register-settings.ts',
  ])
    assert.doesNotMatch(
      await readFile(new URL(`../../apps/backoffice/src/${file}`, import.meta.url), 'utf8'),
      LONG_DASH,
      file,
    );
});
