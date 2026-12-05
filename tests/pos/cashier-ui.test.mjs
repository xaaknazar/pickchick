import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  POS_CONFIG_MISSING_MS,
  POS_CONFIG_POLL_MS,
  PosController,
  STOPS_STALE_FAILURES,
  STOPS_STALE_MS,
  connectionLabel,
  approvalQuoteSpare,
  closeSubject,
  fiscalSubject,
  mixableMethods,
  refundSubject,
  voidSubject,
} from '../../apps/pos/dist/model.js';
import { ApiError, errorMessage, saleErrorMessage } from '../../apps/pos/dist/api.js';
import { SaleView, paymentTiles } from '../../apps/pos/dist/v2/sale-view.js';
import {
  DAY_SUM_NOTE,
  OpsView,
  drawerMessage,
  orderTicket,
  paidDayStats,
  printMessage,
  refundTicket,
  reportTicket,
  WEBKASSA_WAIT_MS,
} from '../../apps/pos/dist/v2/ops-view.js';
import { RECEIPT_READS, parseBranchOrders } from '../../apps/pos/dist/model.js';
import {
  MAX_RANGE_DAYS,
  monthGrid,
  normalizeRange,
  quickRanges,
  rangeLabel,
  stepRange,
} from '../../apps/pos/dist/v2/day-range.js';
import {
  openingCashTenge,
  ordersDay,
  receiptRow,
  reportLines,
  reportRows,
} from '../../apps/pos/dist/v2/ops-view.js';
import {
  DESK_MODE_KEY,
  DESK_NUMBER_KEY,
  PAID_TEXTS,
  TEST_TEXTS,
  awaitingValues,
  closeReasonText,
  deskSells,
  deskTexts,
  findGuestText,
  kitchenOffText,
  rememberDeskMode,
  rememberDeskNumber,
  shiftClosedText,
  shiftOpenedText,
  storedDeskNumber,
  storedDeskPaid,
  unavailableText,
} from '../../apps/pos/dist/v2/mode-texts.js';
import { parseTicket, ticketRows } from '../../apps/pos-desktop/printer.mjs';
import { validateCustomerView } from '../../apps/pos-desktop/customer-display.mjs';
import { discountRows, lineSums } from '../../apps/pos/dist/v2/sale-view.js';
import {
  discountActiveAt,
  discountValueLabel,
  quote as parseQuote,
} from '../../apps/pos/dist/types.js';
import { JOURNAL_PREFIX, validateJournal } from '../../apps/pos-desktop/journal.mjs';
import {
  cashShift as parseShift,
  inputMoney,
  lineKey,
  linePrice,
  money,
  menu as parseMenu,
  order as parseOrder,
  pickupText,
  posConfig as parsePosConfig,
  posSale as parseSale,
  shiftReport as parseReport,
  tenderRefundable,
  cashChoices,
  cashMovementBody,
  cashMovementText,
  paymentName,
  paymentOrder,
  reasonName,
  removalReasons,
} from '../../apps/pos/dist/types.js';

const memory = () => {
  const data = new Map();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, v),
    removeItem: (k) => data.delete(k),
  };
};
function fixture() {
  const actor = {
    session_id: randomUUID(),
    staff_id: randomUUID(),
    terminal_id: randomUUID(),
    branch_id: randomUUID(),
    role: 'cashier',
    expires_at: new Date(Date.now() + 3600000).toISOString(),
  };
  const credential = { ...actor, token: 'b'.repeat(64) };
  const group = randomUUID(),
    option = randomUUID(),
    extra = randomUUID();
  const item = {
    product_id: randomUUID(),
    variant_id: randomUUID(),
    category_id: randomUUID(),
    name: { ru: 'Комбо на двоих', kk: '-' },
    price_minor: '699000',
    currency: 'KZT',
    image_url: '/assets/menu/i7.jpg',
    modifier_groups: [
      {
        id: group,
        name: { ru: 'Напитки', kk: '-' },
        min_selected: 2,
        max_selected: 2,
        options: [
          {
            id: option,
            name: { ru: 'Кола', kk: '-' },
            price_minor: '10000',
            max_quantity: 2,
            default_quantity: 2,
            available: true,
          },
          {
            id: extra,
            name: { ru: 'Чай', kk: '-' },
            price_minor: '0',
            max_quantity: 2,
            default_quantity: 0,
            available: true,
          },
        ],
      },
    ],
  };
  const menu = {
    schema_version: 1,
    release_id: randomUUID(),
    branch_id: actor.branch_id,
    version: 2,
    published_at: new Date().toISOString(),
    items: [item],
  };
  const shift = {
    shift_id: randomUUID(),
    branch_id: actor.branch_id,
    terminal_id: actor.terminal_id,
    staff_id: actor.staff_id,
    version: 1,
    state: 'open',
    opened_at: new Date().toISOString(),
    closed_at: null,
    closed_by_staff_id: null,
    opening_cash_minor: '500000',
    expected_cash_minor: '500000',
    counted_cash_minor: null,
    discrepancy_minor: null,
    closing_reason: null,
    currency: 'KZT',
    order_count: 137,
    awaiting_payment_count: 130,
    cancelled_count: 7,
    order_total_minor: '98000000',
    unpaid_total_minor: '97000000',
    cash_received_minor: '0',
    cash_refunded_minor: '0',
    payment_processing_available: false,
    report_at: new Date().toISOString(),
  };
  let current = shift;
  const calls = [];
  const api = async (path, auth, options = {}) => {
    assert.equal(auth.token, credential.token);
    calls.push({ path, ...globalThis.structuredClone(options) });
    if (path === 'session') return actor;
    if (path === 'menu') return menu;
    if (path === 'ordering')
      return { branch_id: actor.branch_id, ordering_enabled: true, version: 1 };
    if (path.startsWith('availability/stops/'))
      return { variant_id: item.variant_id, stopped: false, version: 0 };
    if (path === 'checkout/quotes')
      return {
        quote_id: randomUUID(),
        branch_id: actor.branch_id,
        release_id: menu.release_id,
        menu_version: menu.version,
        service_mode: options.body.service_mode,
        channel: 'pos',
        lines: [
          {
            product_id: item.product_id,
            variant_id: item.variant_id,
            name: item.name,
            quantity: 1,
            unit_price_minor: item.price_minor,
            total_minor: item.price_minor,
          },
        ],
        currency: 'KZT',
        subtotal_minor: item.price_minor,
        discount_minor: '0',
        total_minor: item.price_minor,
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 120000).toISOString(),
      };
    if (path === 'cash-shifts/current')
      return { shift: current, server_time: new Date().toISOString() };
    if (path === 'cash-shifts' && options.method !== 'POST')
      return { shifts: current ? [current] : [], server_time: new Date().toISOString() };
    if (path === 'orders') return { orders: [], server_time: new Date().toISOString() };
    if (path === `cash-shifts/${shift.shift_id}`) return current;
    throw new Error('Unexpected synthetic transport path');
  };
  return {
    actor,
    credential,
    item,
    menu,
    group,
    option,
    extra,
    shift,
    api,
    calls,
    setCurrent: (s) => {
      current = s;
    },
  };
}

test('modifier quantities affect identity and price; distinct compositions survive journal reload', async () => {
  const f = fixture(),
    sessions = memory(),
    storage = memory();
  const model = new PosController(f.api, sessions, storage, randomUUID);
  await model.login(JSON.stringify(f.credential));
  model.configure(f.item.variant_id, [{ group_id: f.group, option_id: f.option, quantity: 2 }], 1);
  model.configure(
    f.item.variant_id,
    [
      { group_id: f.group, option_id: f.option, quantity: 1 },
      { group_id: f.group, option_id: f.extra, quantity: 1 },
    ],
    2,
  );
  assert.equal(model.state.draft.items.length, 2);
  assert.equal(linePrice(f.item, model.state.draft.items[0].modifiers), 719000n);
  assert.equal(linePrice(f.item, model.state.draft.items[1].modifiers), 709000n);
  assert.notEqual(lineKey(model.state.draft.items[0]), lineKey(model.state.draft.items[1]));
  model.quantity(lineKey(model.state.draft.items[0]), 3);
  const reloaded = new PosController(f.api, sessions, storage, randomUUID);
  await reloaded.boot();
  assert.deepEqual(reloaded.state.draft, model.state.draft);
  assert.ok(!JSON.stringify([...storage.data.values()]).includes(f.credential.token));
  const before = globalThis.structuredClone(model.state.draft);
  model.configure(f.item.variant_id, [{ group_id: f.group, option_id: f.option, quantity: 1 }], 1);
  assert.equal(model.state.error.message, 'INVALID_MODIFIERS');
  assert.deepEqual(model.state.draft, before);
  assert.equal(
    lineKey({
      variant_id: f.item.variant_id,
      modifiers: [{ group_id: f.group, option_id: f.option }],
    }),
    lineKey({
      variant_id: f.item.variant_id,
      modifiers: [{ group_id: f.group, option_id: f.option, quantity: 1 }],
    }),
  );
});

test('shift open unknown result persists exact key/body; restart retries once and reads current report', async () => {
  const f = fixture(),
    sessions = memory(),
    storage = memory();
  f.setCurrent(null);
  let posted = 0,
    first;
  const api = async (path, credential, options = {}) => {
    if (path === 'cash-shifts' && options.method === 'POST') {
      const stored = JSON.parse([...storage.data.values()][0]);
      assert.equal(stored.pending.kind, 'shift_open');
      assert.equal(stored.pending.key, options.key);
      assert.deepEqual(stored.pending.body, { opening_cash_minor: '500000' });
      posted++;
      if (posted === 1) {
        first = globalThis.structuredClone(options);
        f.setCurrent(f.shift);
        throw new ApiError('EDGE_UNREACHABLE');
      }
      assert.deepEqual(options, first);
      return f.shift;
    }
    return f.api(path, credential, options);
  };
  const model = new PosController(api, sessions, storage, randomUUID);
  await model.login(JSON.stringify(f.credential));
  await model.openShift('500000');
  assert.equal(model.state.pending.kind, 'shift_open');
  const restored = new PosController(api, sessions, storage, randomUUID);
  await restored.boot();
  assert.equal(posted, 1, 'boot must never resubmit an unknown command automatically');
  await restored.recover();
  assert.equal(posted, 2);
  assert.equal(restored.state.pending, null);
  assert.equal(
    restored.state.shift.order_count,
    137,
    'counter comes from authoritative shift report, not the 0-item feed',
  );
});

test('shift close flushes counted cash and reason before POST and failed write blocks dispatch', async () => {
  const f = fixture(),
    storage = memory(),
    sessions = memory();
  let closes = 0,
    posts = 0;
  const api = async (path, credential, options = {}) => {
    if (options.method === 'POST') posts++;
    if (path.endsWith('/close')) {
      closes++;
      const saved = JSON.parse([...storage.data.values()][0]).pending;
      assert.equal(saved.kind, 'shift_close');
      assert.deepEqual(saved.body, {
        expected_version: 1,
        counted_cash_minor: '490000',
        reason: 'Пересчёт наличных',
      });
      assert.equal(saved.key, options.key);
      throw new ApiError('EDGE_UNREACHABLE');
    }
    return f.api(path, credential, options);
  };
  const model = new PosController(api, sessions, storage, randomUUID);
  await model.login(JSON.stringify(f.credential));
  await model.closeShift(f.shift.shift_id, '490000', ' Пересчёт наличных ');
  assert.equal(closes, 1);
  assert.equal(model.state.pending.kind, 'shift_close');
  const blocked = new PosController(
    api,
    memory(),
    {
      ...memory(),
      setItem() {
        throw new Error('disk full');
      },
    },
    randomUUID,
  );
  await blocked.login(JSON.stringify(f.credential));
  await blocked.openShift('0');
  assert.equal(posts, 1, 'failed journal write must block every POST');
  assert.equal(blocked.state.storageBlocked, true);
});

test('display parser rejects external images and cash inputs never round through float', () => {
  const f = fixture();
  assert.equal(parseMenu(f.menu).items[0].image_url, '/assets/menu/i7.jpg');
  assert.throws(() =>
    parseMenu({ ...f.menu, items: [{ ...f.item, image_url: 'https://example.com/image.jpg' }] }),
  );
  assert.throws(() =>
    parseMenu({ ...f.menu, items: [{ ...f.item, image_url: '/assets/menu/../secret.jpg' }] }),
  );
  assert.equal(inputMoney('5000,09'), '500009');
  assert.equal(inputMoney('90071992547409.91'), '9007199254740991');
  for (const input of ['-1', '1e4', '0.001', 'NaN', '', '1,2,3'])
    assert.throws(() => inputMoney(input));
});

test('late operations reads cannot overwrite a newer authoritative shift count', async () => {
  const f = fixture();
  let hold = false,
    resume,
    markHeld;
  const held = new Promise((resolve) => {
    markHeld = resolve;
  });
  const api = async (...args) => {
    const value = await f.api(...args);
    if (hold && args[0] === 'cash-shifts/current') {
      hold = false;
      markHeld();
      await new Promise((resolve) => {
        resume = resolve;
      });
    }
    return value;
  };
  const model = new PosController(api, memory(), memory(), randomUUID);
  await model.login(JSON.stringify(f.credential));
  hold = true;
  const staleRead = model.refreshOperations();
  await held;
  f.setCurrent({ ...f.shift, order_count: 138, awaiting_payment_count: 131 });
  await model.refreshOperations();
  resume();
  await staleRead;
  assert.equal(model.state.shift.order_count, 138);
});

test('a failed background stop poll never replaces the error of an action; a lost session signs out', async () => {
  const f = fixture();
  let stops = () => ({ stops: [{ variant_id: f.item.variant_id, stopped: true, version: 3 }] });
  const api = async (...args) => (args[0] === 'availability/stops' ? stops() : f.api(...args));
  const model = new PosController(api, memory(), memory(), randomUUID);
  await model.login(JSON.stringify(f.credential));
  await model.refreshStops(true);
  assert.equal(model.stopsError, null);
  assert.equal(model.state.stops.get(f.item.variant_id).stopped, true);
  // The poll fails while the cashier looks at the result of an action.
  const action = new Error('ACTION_RESULT');
  model.state.error = action;
  const down = new ApiError('EDGE_UNREACHABLE', 0);
  stops = () => {
    throw down;
  };
  await model.refreshStops(true);
  assert.equal(model.state.error, action, 'the poll keeps its failure to itself');
  assert.equal(model.stopsError, down);
  assert.equal(model.state.stops.get(f.item.variant_id).stopped, true, 'the last list is kept');
  assert.ok(model.state.actor);
  // The same failure of a read the cashier asked for is shown, as before.
  await model.refreshStops();
  assert.equal(model.state.error, down);
  // A good poll clears the record.
  stops = () => ({ stops: [] });
  await model.refreshStops(true);
  assert.equal(model.stopsError, null);
  assert.equal(model.state.stops.size, 0);
  // A lost session is never kept quiet.
  stops = () => {
    throw new ApiError('UNAUTHORIZED', 401);
  };
  await model.refreshStops(true);
  assert.equal(model.state.actor, null);
  assert.equal(model.state.error.code, 'UNAUTHORIZED');
});

test('a stop poll that keeps failing marks the stop-list as out of date in the header; a good read clears it', async () => {
  const f = fixture();
  let clock = 1_000_000,
    stops = () => ({ stops: [{ variant_id: f.item.variant_id, stopped: true, version: 3 }] });
  const api = async (...args) => (args[0] === 'availability/stops' ? stops() : f.api(...args));
  const model = new PosController(
    api,
    memory(),
    memory(),
    randomUUID,
    undefined,
    undefined,
    () => clock,
  );
  await model.login(JSON.stringify(f.credential));
  await model.refreshOperations();
  const header = () => connectionLabel({ ...model.state, stopsStale: model.stopsStale });
  let draws = 0;
  model.subscribe(() => (draws += 1));
  await model.refreshStops(true);
  assert.equal(model.stopsStale, false);
  assert.deepEqual(header(), { label: 'Локальная сеть', tone: 'ok' });
  // Only the stop-list read fails; operations still answer.
  stops = () => {
    throw new ApiError('EDGE_TIMEOUT', 0);
  };
  for (let i = 1; i < STOPS_STALE_FAILURES; i++) {
    clock += 3000;
    draws = 0;
    await model.refreshStops(true);
    assert.equal(model.stopsStale, false, 'a short hiccup is not shown');
    assert.equal(draws, 0);
  }
  clock += 3000;
  await model.refreshStops(true);
  assert.equal(model.stopsStale, true);
  assert.equal(draws, 1, 'the header is redrawn once when it changes');
  assert.deepEqual(header(), { label: 'Стоп-лист не обновляется', tone: 'warn' });
  assert.equal(model.state.error, null);
  assert.equal(model.state.stops.get(f.item.variant_id).stopped, true, 'the last list is kept');
  await model.refreshStops(true);
  assert.equal(draws, 1, 'no redraw per failed poll');
  // The next good answer clears it.
  stops = () => ({ stops: [] });
  await model.refreshStops(true);
  assert.equal(model.stopsStale, false);
  assert.deepEqual(header(), { label: 'Локальная сеть', tone: 'ok' });
  // One slow failure long after the last good answer is enough.
  stops = () => {
    throw new ApiError('EDGE_TIMEOUT', 0);
  };
  clock += STOPS_STALE_MS - 1;
  await model.refreshStops(true);
  assert.equal(model.stopsStale, false);
  clock += 1;
  assert.equal(model.stopsStale, true);
  // Time alone made it stale: the next failed poll redraws the header.
  draws = 0;
  await model.refreshStops(true);
  assert.equal(draws, 1);
  // No connection to the cashier server at all is still the red line.
  assert.deepEqual(
    connectionLabel({ ...model.state, operationsError: new Error('x'), stopsStale: true }),
    { label: 'Нет связи с кассой', tone: 'down' },
  );
});

test('oversized modifier drafts leave the last recoverable journal intact', async () => {
  const f = fixture(),
    sessions = memory(),
    storage = memory();
  f.item.modifier_groups = Array.from({ length: 5 }, () => ({
    id: randomUUID(),
    name: { ru: 'Добавки', kk: '-' },
    min_selected: 0,
    max_selected: 99,
    options: Array.from({ length: 20 }, () => ({
      id: randomUUID(),
      name: { ru: 'Вариант', kk: '-' },
      price_minor: '0',
      max_quantity: 99,
    })),
  }));
  const selected = f.item.modifier_groups.flatMap((g) =>
    g.options.map((o) => ({ group_id: g.id, option_id: o.id, quantity: 1 })),
  );
  const model = new PosController(f.api, sessions, storage, randomUUID);
  await model.login(JSON.stringify(f.credential));
  for (let quantity = 1; quantity <= 40; quantity++) {
    model.configure(f.item.variant_id, [{ ...selected[0], quantity }, ...selected.slice(1)], 1);
    if (model.state.error) break;
  }
  assert.equal(model.state.error.message, 'LIMIT');
  assert.equal(model.state.storageBlocked, false);
  assert(model.state.draft.items.length > 1 && model.state.draft.items.length < 40);
  const restored = new PosController(f.api, sessions, storage, randomUUID);
  await restored.boot();
  assert.equal(restored.state.error, null);
  assert.deepEqual(restored.state.draft, model.state.draft);
});

for (const state of ['never_confirmed', 'last_read_failed', 'closed']) {
  test(`valid quote cannot create an order when shift is ${state}`, async () => {
    const f = fixture();
    f.item.modifier_groups = [];
    if (state === 'closed') f.setCurrent(null);
    let readFails = state === 'never_confirmed',
      posts = 0;
    const api = async (path, actor, options = {}) => {
      if (path === 'cash-shifts/current' && readFails) throw new ApiError('EDGE_UNREACHABLE');
      if (path === 'orders' && options.method === 'POST') {
        posts++;
        throw new ApiError('EDGE_UNREACHABLE');
      }
      return f.api(path, actor, options);
    };
    const model = new PosController(api, memory(), memory(), randomUUID);
    await model.login(JSON.stringify(f.credential));
    model.quantity(f.item.variant_id, 1);
    await model.calculate();
    assert(model.state.quote);
    if (state === 'last_read_failed') {
      assert(model.hasConfirmedOpenShift);
      readFails = true;
      await model.refreshOperations();
    }
    assert.equal(model.hasConfirmedOpenShift, false);
    await model.create();
    assert.equal(posts, 0);
    assert.equal(model.state.pending, null);
    assert.equal(
      model.state.error.message,
      state === 'closed' ? 'CASH_SHIFT_REQUIRED' : 'CASH_SHIFT_STATUS_UNKNOWN',
    );
    readFails = false;
    f.setCurrent(f.shift);
    await model.refreshOperations();
    assert(model.hasConfirmedOpenShift);
    await model.create();
    assert.equal(posts, 1, 'confirmed own open shift permits dispatch');
    assert.equal(model.state.pending.kind, 'create');
  });
}

for (const kind of ['open', 'close']) {
  for (const refreshFails of [false, true]) {
    test(`definitive shift ${kind} conflict resolves journal and refreshes state, refresh fails=${refreshFails}`, async () => {
      const f = fixture(),
        storage = memory(),
        sessions = memory();
      if (kind === 'open') f.setCurrent(null);
      let posts = 0,
        readsAfterConflict = 0;
      const api = async (path, actor, options = {}) => {
        if (options.method === 'POST') {
          posts++;
          assert.equal(JSON.parse([...storage.data.values()][0]).pending.kind, `shift_${kind}`);
          f.setCurrent(kind === 'open' ? f.shift : null);
          throw new ApiError('CONFLICT', 409);
        }
        if (path === 'cash-shifts/current' && posts) {
          readsAfterConflict++;
          if (refreshFails) throw new ApiError('EDGE_UNREACHABLE');
        }
        return f.api(path, actor, options);
      };
      const model = new PosController(api, sessions, storage, randomUUID);
      await model.login(JSON.stringify(f.credential));
      if (kind === 'open') await model.openShift('500000');
      else await model.closeShift(f.shift.shift_id, '500000', 'Пересчёт');
      assert.equal(posts, 1);
      assert.equal(model.state.pending, null, 'HTTP 409 rejected this exact command');
      assert.equal(model.state.error.code, 'CONFLICT');
      assert.equal(readsAfterConflict, 1);
      assert.equal(model.hasConfirmedOpenShift, !refreshFails && kind === 'open');
      if (refreshFails) assert.equal(model.state.operationsAvailable, false);
      else
        assert.equal(
          model.state.shift?.shift_id ?? null,
          kind === 'open' ? f.shift.shift_id : null,
        );
      await model.recover();
      const restored = new PosController(api, sessions, storage, randomUUID);
      await restored.boot();
      assert.equal(restored.state.pending, null);
      assert.equal(posts, 1, 'rejected command must not retry forever');
    });
  }
}

for (const error of [
  new ApiError('EDGE_UNREACHABLE'),
  new ApiError('CONFLICT', 500),
  new ApiError('INVALID_RESPONSE', 200),
]) {
  test(`uncertain shift result ${error.code}/${error.status} retains exact replay command`, async () => {
    const f = fixture(),
      sessions = memory(),
      storage = memory(),
      requests = [];
    f.setCurrent(null);
    const api = async (path, actor, options = {}) => {
      if (options.method === 'POST') {
        requests.push(globalThis.structuredClone(options));
        throw error;
      }
      return f.api(path, actor, options);
    };
    const model = new PosController(api, sessions, storage, randomUUID);
    await model.login(JSON.stringify(f.credential));
    await model.openShift('500000');
    const pending = globalThis.structuredClone(model.state.pending);
    assert.equal(pending.kind, 'shift_open');
    const restored = new PosController(api, sessions, storage, randomUUID);
    await restored.boot();
    assert.equal(requests.length, 1);
    assert.deepEqual(restored.state.pending, pending);
    await restored.recover();
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1], requests[0]);
    assert.deepEqual(restored.state.pending, pending);
  });
}

// ---- Cutover 19.11: paid sales on the cashier (contracts section 5.1, section 00) -----------
// The edge side is built by the pos lane in parallel; this synthetic edge follows section 5.1.

const METHODS = [
  'cash',
  'kaspi_terminal',
  'kaspi_manual',
  'aggregator_yandex_eda',
  'aggregator_glovo',
  'chocofood',
  'staff_meal',
  'marketing',
];
const MIXABLE = ['cash', 'kaspi_terminal', 'kaspi_manual'];
const MANAGER_PIN = '2468';
// The PIN as a value of its own. A plain substring search also hit the four digits inside a
// random id or a timestamp of the journal and failed the run by chance (CI 22.11.2026).
const PIN_STORED = new RegExp(`(?<![0-9a-f-])${MANAGER_PIN}(?![0-9a-f-])`, 'i');
const posConfigFor = (overrides = {}) => ({
  mode: 'pos_sale',
  methods: METHODS.map((code) => ({
    code,
    enabled: true,
    requires_approval: code === 'staff_meal' || code === 'marketing',
    allow_in_mix: MIXABLE.includes(code),
    fiscal_policy: MIXABLE.includes(code) ? 'manual_webkassa' : 'not_required',
  })),
  channels: ['hall', 'yandex_eda', 'glovo'].map((code) => ({ code, enabled: true })),
  fiscal_mode: 'manual_webkassa',
  approval_ttl_seconds: 120,
  server_time: new Date().toISOString(),
  ...overrides,
});
const confirmationOf = (method) =>
  method === 'cash'
    ? 'drawer'
    : method.startsWith('aggregator_') || method === 'chocofood'
      ? 'aggregator_attested'
      : method === 'staff_meal' || method === 'marketing'
        ? 'manager_approved'
        : 'cashier_attested';
/**
 * Synthetic paid-mode edge: GET pos/config, quotes with sales_channel and channel prices,
 * POST pos/sales through an idempotent command store, approvals and Webkassa numbers.
 */
function saleEdge({
  config = posConfigFor(),
  price = '699000',
  channelPrice = '750000',
  quoteTtlMs = 120000,
  // The edge clock of quote times; a test that moves the cashier clock passes the same one.
  clock = () => Date.now(),
} = {}) {
  const f = fixture();
  f.item.modifier_groups = [];
  f.item.price_minor = price;
  const state = {
    config,
    price,
    quotes: new Map(),
    orders: new Map(),
    sales: new Map(),
    commands: new Map(),
    approvals: new Map(),
    number: 26,
    posts: [],
    reject: null,
    loseNextSale: false,
    quoteError: null,
    echoChannel: true,
    // Part B: voids, refunds, receipts, X/Z and closing (contracts section 5.1, POS-3..5).
    ops: [],
    opReject: null,
    loseNextOp: false,
    started: new Set(),
    used: new Set(),
    closed: null,
    reportOverride: null,
    drawerTaken: 0n,
    // Automatic Webkassa answers (receiptId, withPrint) => body; null: manual point (404).
    webkassa: null,
    // Kiosk receipts of the day ({list, forms}); null: manual point (404).
    kiosk: null,
  };
  const quoteFor = (body) => {
    const unit = body.sales_channel ? channelPrice : state.price;
    const at = clock();
    const quote = {
      quote_id: randomUUID(),
      branch_id: f.actor.branch_id,
      release_id: f.menu.release_id,
      menu_version: f.menu.version,
      service_mode: body.service_mode,
      ...(body.sales_channel && state.echoChannel ? { sales_channel: body.sales_channel } : {}),
      channel: 'pos',
      lines: [
        {
          product_id: f.item.product_id,
          variant_id: f.item.variant_id,
          name: f.item.name,
          quantity: body.items[0].quantity,
          unit_price_minor: unit,
          total_minor: (BigInt(unit) * BigInt(body.items[0].quantity)).toString(),
        },
      ],
      currency: 'KZT',
      subtotal_minor: (BigInt(unit) * BigInt(body.items[0].quantity)).toString(),
      discount_minor: '0',
      total_minor: (BigInt(unit) * BigInt(body.items[0].quantity)).toString(),
      created_at: new Date(at).toISOString(),
      expires_at: new Date(at + quoteTtlMs).toISOString(),
    };
    state.quotes.set(quote.quote_id, quote);
    return quote;
  };
  const sell = (body) => {
    const quote = state.quotes.get(body.quote_id);
    const order_id = randomUUID(),
      number = ++state.number,
      total = quote.total_minor,
      created_at = new Date().toISOString();
    const cash = body.tenders.find((t) => t.method === 'cash');
    const single = body.tenders.length === 1 ? body.tenders[0].method : null;
    const order = {
      cash_shift_id: f.shift.shift_id,
      order_id,
      branch_id: f.actor.branch_id,
      quote_id: quote.quote_id,
      version: 1,
      state: 'paid',
      payment_state: 'captured',
      fiscal_state: 'not_requested',
      fulfillment_state: 'accepted',
      execution_mode: 'pos_sale',
      fulfillment: { version: 1, display_number: String(number), state: 'accepted' },
      next_action: 'none',
      snapshot: quote,
      created_at,
      cancellation_reason: null,
    };
    const fiscalPolicy = state.config.methods.find((m) => m.code === body.tenders[0].method);
    const sale = {
      order_id,
      display_number: number,
      pickup: quote.sales_channel ? 'delivery_handover' : 'issue',
      sales_channel: quote.sales_channel ?? 'hall',
      external_order_ref: body.external_order_ref ?? null,
      service_mode: quote.service_mode,
      revenue_kind: single === 'staff_meal' || single === 'marketing' ? single : 'revenue',
      total_minor: total,
      cash_tendered_minor: cash ? body.cash_tendered_minor : null,
      change_minor: cash
        ? (BigInt(body.cash_tendered_minor) - BigInt(cash.amount_minor)).toString()
        : null,
      tenders: body.tenders.map((t) => ({
        tender_id: randomUUID(),
        method: t.method,
        amount_minor: t.amount_minor,
        confirmation: confirmationOf(t.method),
        reference: t.reference ?? null,
      })),
      refunds: [],
      refundable_minor: total,
      fiscal: [
        {
          receipt_id: randomUUID(),
          kind: 'sale',
          state: fiscalPolicy.fiscal_policy === 'manual_webkassa' ? 'pending' : 'not_required',
          receipt_number: null,
          version: 1,
          amount_minor: total,
        },
      ],
      shift_id: f.shift.shift_id,
      terminal_id: f.actor.terminal_id,
      cashier_staff_id: f.actor.staff_id,
      created_at,
    };
    state.orders.set(order_id, order);
    state.sales.set(order_id, sale);
    return { order, sale };
  };
  const api = async (path, auth, options = {}) => {
    f.calls.push({ path, ...globalThis.structuredClone(options) });
    if (path === 'pos/config') {
      if (state.config instanceof Error) throw state.config;
      return state.config;
    }
    if (path === 'checkout/quotes') {
      if (state.quoteError) throw state.quoteError;
      return quoteFor(options.body);
    }
    if (path === 'pos/sales' && options.method === 'POST') {
      state.posts.push(globalThis.structuredClone(options));
      const saved = state.commands.get(options.key);
      if (saved) {
        assert.equal(saved.body, JSON.stringify(options.body), 'same key, same body');
        return saved.result;
      }
      if (state.reject) throw state.reject;
      const result = sell(options.body);
      state.commands.set(options.key, { body: JSON.stringify(options.body), result });
      if (state.loseNextSale) {
        state.loseNextSale = false;
        throw new ApiError('EDGE_UNREACHABLE');
      }
      return result;
    }
    if (/^pos\/sales\/[0-9a-f-]+$/.test(path)) {
      const sale = state.sales.get(path.split('/')[2]);
      if (!sale) throw new ApiError('NOT_FOUND', 404);
      return sale;
    }
    if (/^orders\/[0-9a-f-]+$/.test(path)) {
      const order = state.orders.get(path.split('/')[1]);
      if (!order) throw new ApiError('NOT_FOUND', 404);
      return order;
    }
    if (path === 'staff/approvals') {
      assert.equal(options.method, 'POST');
      assert.ok(options.key, 'approvals are sent with an Idempotency-Key');
      if (options.body.pin === '0000') throw new ApiError('ROLE_NOT_ALLOWED', 403);
      if (options.body.pin !== MANAGER_PIN) throw new ApiError('UNAUTHORIZED', 401);
      const approval = {
        approval_id: randomUUID(),
        token: 'c'.repeat(64),
        expires_at: new Date(Date.now() + 120000).toISOString(),
        manager: { staff_id: randomUUID(), name: 'Тестовый начальник' },
      };
      state.approvals.set(approval.approval_id, {
        ...options.body,
        manager: approval.manager.staff_id,
      });
      return approval;
    }
    if (/^pos\/fiscal-receipts\/[0-9a-f-]+\/record$/.test(path))
      return command(path, options, () => {
        const id = path.split('/')[2];
        for (const sale of state.sales.values())
          for (const receipt of sale.fiscal)
            if (receipt.receipt_id === id) {
              if (options.body.expected_version !== receipt.version)
                throw new ApiError('CONFLICT', 409);
              // A recorded number is corrected only with a fiscal_correct approval.
              if (receipt.state === 'recorded')
                consume(options.body.approval, 'fiscal_correct', {
                  order_id: sale.order_id,
                  amount_minor: receipt.amount_minor,
                });
              else assert.equal(options.body.approval, undefined);
              Object.assign(receipt, {
                state: 'recorded',
                receipt_number: options.body.receipt_number,
                version: receipt.version + 1,
              });
              return { ...receipt, order_id: sale.order_id, mode: 'manual_webkassa' };
            }
        throw new ApiError('NOT_FOUND', 404);
      });
    {
      if (path === 'pos/kiosk-receipts') {
        if (!state.kiosk) throw new ApiError('NOT_FOUND', 404);
        return { receipts: state.kiosk.list };
      }
      const kiosk = path.match(/^pos\/kiosk-receipts\/([0-9a-f-]+)\/print$/);
      if (kiosk) {
        const form = state.kiosk?.forms[kiosk[1]];
        if (!form) throw new ApiError('NOT_FOUND', 404);
        return form;
      }
      const auto = path.match(/^pos\/fiscal-receipts\/([0-9a-f-]+)\/webkassa(\/print)?$/);
      if (auto) {
        if (!state.webkassa) throw new ApiError('NOT_FOUND', 404);
        return state.webkassa(auto[1], Boolean(auto[2]));
      }
    }
    if (path.startsWith('pos/fiscal-receipts/pending')) {
      const shift = new URL(path, 'http://edge.invalid/').searchParams.get('shift_id');
      return { receipts: pendingReceipts(shift) };
    }
    if (/^pos\/sales\/[0-9a-f-]+\/void$/.test(path))
      return command(path, options, () => voidSale(path.split('/')[2], options.body));
    if (/^pos\/sales\/[0-9a-f-]+\/refunds$/.test(path))
      return command(path, options, () => refundSale(path.split('/')[2], options.body));
    if (/^cash-shifts\/[0-9a-f-]+\/x-report$/.test(path))
      return state.reportOverride ?? report('x');
    if (/^cash-shifts\/[0-9a-f-]+\/z-report$/.test(path)) {
      if (!state.closed) throw new ApiError('CONFLICT', 409);
      return report('z');
    }
    if (path === `cash-shifts/${f.shift.shift_id}/close` && options.method === 'POST')
      return command(path, options, () => closeShift(options.body));
    if (state.closed && path === 'cash-shifts/current')
      return { shift: null, server_time: new Date().toISOString() };
    if (state.closed && path === 'cash-shifts')
      return { shifts: [state.closed], server_time: new Date().toISOString() };
    if (state.closed && path === `cash-shifts/${f.shift.shift_id}`) return state.closed;
    return f.api(path, auth, options);
  };
  /** Idempotent command store of the synthetic edge: same key, same body, same result. */
  const command = (path, options, run) => {
    assert.equal(options.method, 'POST');
    state.ops.push({ path, ...globalThis.structuredClone(options) });
    const saved = state.commands.get(options.key);
    if (saved) {
      assert.equal(saved.body, JSON.stringify(options.body), 'same key, same body');
      return globalThis.structuredClone(saved.result);
    }
    if (state.opReject) throw state.opReject;
    const result = run();
    state.commands.set(options.key, {
      body: JSON.stringify(options.body),
      result: globalThis.structuredClone(result),
    });
    if (state.loseNextOp) {
      state.loseNextOp = false;
      throw new ApiError('EDGE_UNREACHABLE');
    }
    return result;
  };
  /** One-time approval: same action, same subject, unused (contracts section 5.1). */
  const consume = (proof, action, subject) => {
    const issued = proof && state.approvals.get(proof.approval_id);
    if (!proof) throw new ApiError('APPROVAL_REQUIRED', 409);
    if (
      !issued ||
      issued.action !== action ||
      JSON.stringify(issued.subject) !== JSON.stringify(subject) ||
      state.used.has(proof.approval_id)
    )
      throw new ApiError('APPROVAL_INVALID', 409);
    state.used.add(proof.approval_id);
  };
  const manualFiscal = (method) =>
    state.config.methods.find((m) => m.code === method)?.fiscal_policy === 'manual_webkassa';
  const tenderLeft = (sale, tender) =>
    BigInt(tender.amount_minor) -
    sale.refunds
      .flatMap((r) => r.tenders)
      .filter((t) => t.tender_id === tender.tender_id)
      .reduce((n, t) => n + BigInt(t.amount_minor), 0n);
  const pendingReceipts = (shift) =>
    [...state.sales.values()]
      .filter((sale) => !shift || sale.shift_id === shift)
      .flatMap((sale) =>
        sale.fiscal
          .filter((r) => r.state === 'pending')
          .map((r) => ({
            receipt_id: r.receipt_id,
            order_id: sale.order_id,
            display_number: sale.display_number,
            kind: r.kind,
            amount_minor: r.amount_minor,
            methods: sale.tenders.map((t) => t.method),
            created_at: sale.created_at,
            version: r.version,
          })),
      );
  const drawer = () =>
    BigInt(f.shift.opening_cash_minor) +
    [...state.sales.values()].reduce((n, sale) => {
      const cash = sale.tenders.find((t) => t.method === 'cash');
      return cash ? n + tenderLeft(sale, cash) : n;
    }, 0n);
  const voidSale = (id, body) => {
    const order = state.orders.get(id),
      sale = state.sales.get(id);
    if (!order || !sale) throw new ApiError('NOT_FOUND', 404);
    if (state.started.has(id)) throw new ApiError('ORDER_IN_PRODUCTION', 409);
    if (body.expected_version !== order.version || order.state !== 'paid')
      throw new ApiError('CONFLICT', 409);
    consume(body.approval, 'void', { order_id: id, amount_minor: sale.refundable_minor });
    const refund = {
      refund_id: randomUUID(),
      kind: 'void',
      amount_minor: sale.refundable_minor,
      reason_code: body.reason_code,
      approved_by_staff_id: state.approvals.get(body.approval.approval_id).manager,
      created_at: new Date().toISOString(),
      tenders: sale.tenders
        .map((t) => ({ tender_id: t.tender_id, amount_minor: tenderLeft(sale, t).toString() }))
        .filter((t) => t.amount_minor !== '0'),
    };
    sale.refunds.push(refund);
    sale.refundable_minor = '0';
    const receipt = sale.fiscal.find((r) => r.kind === 'sale');
    if (receipt.state === 'pending' && !body.fiscal_sale_issued)
      Object.assign(receipt, { state: 'not_required', version: receipt.version + 1 });
    else if (receipt.state !== 'not_required')
      sale.fiscal.push({
        receipt_id: randomUUID(),
        kind: 'refund',
        state: 'pending',
        receipt_number: null,
        version: 1,
        amount_minor: refund.amount_minor,
      });
    Object.assign(order, {
      state: 'cancelled',
      version: order.version + 1,
      fulfillment_state: 'cancelled',
      fulfillment: { ...order.fulfillment, version: 2, state: 'cancelled' },
      cancellation_reason: body.reason,
    });
    return { order: { ...order }, sale: globalThis.structuredClone(sale) };
  };
  const refundSale = (id, body) => {
    const sale = state.sales.get(id);
    if (!sale) throw new ApiError('NOT_FOUND', 404);
    const sum = body.tenders.reduce((n, t) => n + BigInt(t.amount_minor), 0n);
    consume(body.approval, 'refund', { order_id: id, amount_minor: sum.toString() });
    let cash = 0n;
    for (const part of body.tenders) {
      const tender = sale.tenders.find((t) => t.tender_id === part.tender_id);
      if (!tender || BigInt(part.amount_minor) > tenderLeft(sale, tender))
        throw new ApiError('REFUND_LIMIT', 409);
      if (tender.method === 'cash') cash += BigInt(part.amount_minor);
    }
    if (cash > drawer() - state.drawerTaken) throw new ApiError('DRAWER_INSUFFICIENT', 409);
    sale.refunds.push({
      refund_id: body.refund_id,
      kind: 'refund',
      amount_minor: sum.toString(),
      reason_code: body.reason_code,
      approved_by_staff_id: state.approvals.get(body.approval.approval_id).manager,
      created_at: new Date().toISOString(),
      tenders: body.tenders.map((t) => ({ ...t })),
    });
    sale.refundable_minor = (BigInt(sale.refundable_minor) - sum).toString();
    if (sale.tenders.some((t) => manualFiscal(t.method)))
      sale.fiscal.push({
        receipt_id: randomUUID(),
        kind: 'refund',
        state: 'pending',
        receipt_number: null,
        version: 1,
        amount_minor: sum.toString(),
      });
    return globalThis.structuredClone(sale);
  };
  const report = (kind) => {
    const methods = new Map(),
      channels = new Map(),
      fiscal = { pending: 0, recorded: 0, not_required: 0 };
    let voided = 0;
    const sales = [...state.sales.values()];
    for (const sale of sales) {
      for (const t of sale.tenders) {
        const m = methods.get(t.method) ?? { sales: 0n, refunds: 0n, count: 0 };
        m.sales += BigInt(t.amount_minor);
        m.count++;
        methods.set(t.method, m);
      }
      for (const r of sale.refunds) {
        if (r.kind === 'void') voided++;
        for (const part of r.tenders) {
          const method = sale.tenders.find((t) => t.tender_id === part.tender_id).method;
          methods.get(method).refunds += BigInt(part.amount_minor);
        }
      }
      const c = channels.get(sale.sales_channel) ?? { total: 0n, count: 0 };
      c.total += BigInt(sale.total_minor);
      c.count++;
      channels.set(sale.sales_channel, c);
      for (const r of sale.fiscal) fiscal[r.state]++;
    }
    const cash = methods.get('cash') ?? { sales: 0n, refunds: 0n };
    const expected = BigInt(f.shift.opening_cash_minor) + cash.sales - cash.refunds;
    const terminal = methods.get('kaspi_terminal') ?? { sales: 0n, refunds: 0n };
    const closed = state.closed;
    return {
      kind,
      shift_id: f.shift.shift_id,
      terminal_id: f.actor.terminal_id,
      state: closed ? 'closed' : 'open',
      opened_at: f.shift.opened_at,
      closed_at: closed?.closed_at ?? null,
      opening_cash_minor: f.shift.opening_cash_minor,
      cash_in_minor: '0',
      cash_out_minor: '0',
      cash_sales_minor: cash.sales.toString(),
      cash_refunds_minor: cash.refunds.toString(),
      expected_cash_minor: expected.toString(),
      counted_cash_minor: closed?.counted_cash_minor ?? null,
      discrepancy_minor: closed ? (BigInt(closed.counted_cash_minor) - expected).toString() : null,
      methods: [...methods].map(([method, m]) => ({
        method,
        sales_minor: m.sales.toString(),
        refunds_minor: m.refunds.toString(),
        count: m.count,
      })),
      channels: [...channels].map(([sales_channel, c]) => ({
        sales_channel,
        total_minor: c.total.toString(),
        count: c.count,
      })),
      terminal_reported_minor: closed?.terminal_reported ?? null,
      terminal_discrepancy_minor: closed?.terminal_reported
        ? (BigInt(closed.terminal_reported) - (terminal.sales - terminal.refunds)).toString()
        : null,
      fiscal,
      orders: { count: sales.length, voided_count: voided },
      report_at: new Date().toISOString(),
      // Edge 033: the final withdrawal and what stays, only when the close carried one.
      ...(closed?.withdrawal == null
        ? {}
        : {
            final_withdrawal_minor: closed.withdrawal,
            closing_balance_minor: (
              BigInt(closed.counted_cash_minor) - BigInt(closed.withdrawal)
            ).toString(),
          }),
    };
  };
  const closeShift = (body) => {
    if (state.closed || body.expected_version !== f.shift.version)
      throw new ApiError('CONFLICT', 409);
    const pending = pendingReceipts(f.shift.shift_id);
    if (pending.length)
      consume(body.approval, 'shift_close_pending_fiscal', {
        shift_id: f.shift.shift_id,
        amount_minor: pending.reduce((n, r) => n + BigInt(r.amount_minor), 0n).toString(),
      });
    const expected = BigInt(report('x').expected_cash_minor);
    state.closed = {
      ...f.shift,
      version: f.shift.version + 1,
      state: 'closed',
      closed_at: new Date().toISOString(),
      closed_by_staff_id: f.actor.staff_id,
      expected_cash_minor: expected.toString(),
      counted_cash_minor: body.counted_cash_minor,
      discrepancy_minor: (BigInt(body.counted_cash_minor) - expected).toString(),
      closing_reason: body.reason,
      terminal_reported: body.terminal_reported_minor ?? null,
      withdrawal: body.final_withdrawal_minor ?? null,
    };
    const { terminal_reported: _reported, withdrawal: _withdrawal, ...shift } = state.closed;
    void _reported;
    void _withdrawal;
    return shift;
  };
  return { ...f, api, edge: state };
}
/**
 * The cash desks run pos-desktop, whose main process writes the journal only when its own
 * validator (apps/pos-desktop/journal.mjs) accepts it; a refused write blocks the desk with
 * STORAGE_UNAVAILABLE before anything is sent. Every paid-mode cashier here saves through it.
 */
function desktopJournal(inner) {
  return {
    ...inner,
    getItem: (key) => inner.getItem(key),
    setItem: (key, value) => {
      validateJournal(key, value, key.slice(JOURNAL_PREFIX.length));
      inner.setItem(key, value);
    },
  };
}
/** pos-desktop main keeps (ok) or refuses a journal as the cashier reads it back (the tables). */
function desktopKeeps(scope, raw, ok, label) {
  const key = JOURNAL_PREFIX + scope;
  if (ok) assert.equal(validateJournal(key, raw, scope), raw, label);
  else assert.throws(() => validateJournal(key, raw, scope), /STORAGE_UNAVAILABLE/, label);
}
/** When a journaled command was saved, as the cashier writes it (an ISO time). */
const SAVED_AT = '2026-11-19T03:00:00.000Z';
async function saleCashier(edge, storage = memory(), sessions = memory(), options = {}) {
  const model = new PosController(
    edge.api,
    sessions,
    desktopJournal(storage),
    randomUUID,
    undefined,
    undefined,
    options.now,
  );
  await model.login(JSON.stringify(edge.credential));
  return model;
}
/** Cart of one item, service mode chosen, quoted and confirmed on the repeat screen. */
async function reviewed(model, edge, mode = 'dine_in') {
  model.quantity(edge.item.variant_id, 1);
  model.chooseServiceMode(mode);
  await model.calculate();
  assert.ok(model.state.quote, String(model.state.error));
  model.confirmReview();
  assert.equal(model.reviewed, true);
}
const posted = (edge) => edge.edge.posts.map((p) => p.body);

test('pos/config 404 or any refused read keeps today unpaid cashier with the same requests', async () => {
  // `reads`: GET pos/config at login and the next refresh. A definite answer (404 or a mode) is
  // kept for the poll interval; a failed first read is asked again at once (review 07.11 R1).
  const run = async (answer, reads = 1) => {
    const f = fixture();
    f.item.modifier_groups = [];
    const api = async (path, auth, options = {}) => {
      if (path === 'pos/config') {
        f.calls.push({ path, ...options });
        if (answer instanceof Error) throw answer;
        return answer;
      }
      if (path === 'orders' && options.method === 'POST') {
        f.calls.push({ path, ...globalThis.structuredClone(options) });
        throw new ApiError('EDGE_UNREACHABLE');
      }
      if (path === 'ordering')
        return { ...(await f.api(path, auth, options)), pos_service_mode: 'unpaid_service' };
      return f.api(path, auth, options);
    };
    const key = '11111111-1111-4111-8111-111111111111';
    const model = new PosController(api, memory(), memory(), () => key);
    await model.login(JSON.stringify(f.credential));
    // The operations poll of today's cashier asks nothing new (no receipts, no X report).
    await model.refreshOperations();
    await model.refreshSaleOperations(true);
    model.quantity(f.item.variant_id, 1);
    await model.calculate();
    await model.create(true);
    assert.equal(model.saleMode, false);
    assert.equal(model.state.sale, null);
    assert.equal(model.state.pending.kind, 'create');
    const config = f.calls.filter((c) => c.path === 'pos/config');
    assert.deepEqual(
      config,
      Array.from({ length: reads }, () => ({ path: 'pos/config' })),
      'plain GETs only: one at login, again at the next refresh only without an answer',
    );
    assert.equal(model.awaitingSale, false, 'GET ordering says unpaid_service');
    assert.deepEqual(
      f.calls.filter((c) => /^pos\/(?!config$)|-report$|^staff\/approvals/.test(c.path)),
      [],
      'no paid-mode route is ever asked by the unpaid cashier',
    );
    const quote = f.calls.find((c) => c.path === 'checkout/quotes');
    assert.deepEqual(Object.keys(quote.body), ['release_id', 'service_mode', 'items']);
    assert.deepEqual(f.calls.find((c) => c.path === 'orders' && c.method === 'POST').body, {
      quote_id: model.state.pending.body.quote_id,
      kitchen_admission: 'unpaid',
    });
    return {
      model,
      calls: f.calls
        .filter((c) => c.path !== 'pos/config')
        .map((c) => {
          const { body, path, ...rest } = c;
          // Ids differ between runs; their shape and every other byte must not.
          const ids = (text) => text.replace(/[0-9a-f-]{36}/g, 'id');
          return { ...rest, path: ids(path), body: body && ids(JSON.stringify(body)) };
        }),
    };
  };
  const missing = await run(new ApiError('NOT_FOUND', 404));
  assert.equal(missing.model.state.posConfigMissing, true);
  for (const [other, reads] of [
    [new ApiError('EDGE_UNREACHABLE'), 2],
    [new Error('Unexpected synthetic transport path'), 2],
    [{ ...posConfigFor(), mode: 'unpaid_service' }, 1],
    // Edge 028 numbers the desk before payments are on (CR pos-7): nothing else changes.
    [{ ...posConfigFor(), mode: 'unpaid_service', desk_number: 2 }, 1],
    [{ ...posConfigFor(), mode: 'payment_required' }, 1],
    [{ mode: 'pos_sale' }, 2],
  ]) {
    const result = await run(other, reads);
    assert.equal(result.model.state.posConfigMissing, false);
    assert.deepEqual(result.calls, missing.calls, 'pos/config never changes another request');
  }
});

test('pos/config is polled with operations; a failed read keeps the mode, a 404 waits 10 min', async () => {
  const edge = saleEdge();
  let now = 1_000_000;
  const model = await saleCashier(edge, memory(), memory(), { now: () => now });
  assert.equal(model.saleMode, true);
  const reads = () => edge.calls.filter((c) => c.path === 'pos/config').length;
  assert.equal(reads(), 1);
  await model.refreshOperations();
  assert.equal(reads(), 1, 'not asked again inside the poll interval');
  now += POS_CONFIG_POLL_MS;
  edge.edge.config = new ApiError('EDGE_UNREACHABLE');
  await model.refreshOperations();
  assert.equal(reads(), 2);
  assert.equal(model.saleMode, true, 'a lost LAN answer never flips the screens');
  now += POS_CONFIG_POLL_MS;
  edge.edge.config = new ApiError('NOT_FOUND', 404);
  await model.refreshOperations();
  assert.equal(model.saleMode, false);
  assert.equal(model.state.posConfigMissing, true);
  now += POS_CONFIG_POLL_MS * 2;
  await model.refreshOperations();
  assert.equal(reads(), 3, 'an edge without the route is not asked every poll');
  now += POS_CONFIG_MISSING_MS;
  edge.edge.config = posConfigFor();
  await model.refreshOperations();
  assert.equal(reads(), 4);
  assert.equal(model.saleMode, true);
});

test('a failed first pos/config on an edge that sells: asked again at the next refresh, nothing says test', async () => {
  // Review 07.11 R1: GET ordering says pos_sale, the first GET pos/config answers 503.
  const edge = saleEdge();
  let now = 1_000_000,
    failures = 1;
  const desk = {
    ...edge,
    api: async (path, auth, options = {}) => {
      if (path === 'pos/config' && failures > 0) {
        failures--;
        edge.calls.push({ path });
        throw new ApiError('EDGE_UNREACHABLE', 503);
      }
      const answer = await edge.api(path, auth, options);
      return path === 'ordering' ? { ...answer, pos_service_mode: 'pos_sale' } : answer;
    },
  };
  const model = await saleCashier(desk, memory(), memory(), { now: () => now });
  assert.equal(model.saleMode, false);
  assert.equal(model.awaitingSale, true);
  // A desk never told anything (no hint) on this edge speaks as one that sells.
  const paid = deskSells(model, false);
  assert.equal(paid, true);
  assert.equal(unavailableText(paid), PAID_TEXTS.unavailable);
  assert.equal(findGuestText(paid), PAID_TEXTS.findGuest);
  assert.equal(kitchenOffText(model.state.ordering), PAID_TEXTS.kitchenWait);
  assert.deepEqual(deskTexts(paid, '0.5.0'), {
    deskPrefix: '',
    deskChip: '',
    appLine: 'Pick Chick POS 0.5.0',
  });
  // Today's pay, shift and closing values: «К ОПЛАТЕ» and closing ask to wait, no test text.
  const said = [];
  const legacy = {
    payBtnLabel: 'НА КУХНЮ · 6 990 ₸',
    totalLabel: '6 990 ₸',
    cashLog: [
      { time: '09:00', what: 'Внесение · Размен', sum: '+1 000 ₸', fg: 'var(--green)' },
      { time: '08:00', what: 'Начальный остаток', sum: '5 000 ₸', fg: 'var(--green)' },
    ],
  };
  const values = awaitingValues(legacy, { busy: false, empty: false, say: (t) => said.push(t) });
  assert.equal(values.payBtnLabel, 'К ОПЛАТЕ · 6 990 ₸');
  assert.equal(
    awaitingValues(legacy, { busy: false, empty: true, say: () => {} }).payBtnLabel,
    'К ОПЛАТЕ',
  );
  assert.equal(
    awaitingValues({ ...legacy, payBtnLabel: 'Проверяем запрос...' }, { busy: true, empty: false })
      .payBtnLabel,
    'Проверяем запрос...',
  );
  for (const key of ['toPay', 'confirmPay', 'sayX', 'sayTotals', 'startClose']) values[key]();
  assert.deepEqual(said, Array(5).fill(PAID_TEXTS.kitchenWait));
  assert.deepEqual(
    values.cashLog.map((row) => row.what),
    ['Внесение · Размен', 'Начальный остаток'],
  );
  const shown = [...texts(values), ...said];
  for (const text of shown) {
    assert.doesNotMatch(text, /тест|test/i, text);
    assert.ok(!Object.values(TEST_TEXTS).includes(text), text);
  }
  // A paid row says "-" until its receipt is read; an unpaid one keeps "без чека".
  assert.deepEqual(receiptRow({ execution_mode: 'pos_sale' }, model.state.saleReceipts.x), {
    fiscalLabel: '-',
    fiscal: 'var(--n300)',
  });
  // Nothing is sold, sent or read for the paid mode meanwhile.
  await model.refreshSaleOperations(true);
  await model.refreshSaleReceipts([randomUUID()]);
  model.quantity(edge.item.variant_id, 1);
  await model.calculate();
  await model.create(true);
  assert.equal(model.state.order, null);
  assert.equal(model.state.error?.message, 'SERVICE_MODE_DISABLED');
  assert.deepEqual(
    edge.calls.filter(
      (c) =>
        (c.method === 'POST' && c.path !== 'checkout/quotes') ||
        /^pos\/(?!config$)|-report$/.test(c.path),
    ),
    [],
    'nothing written and no paid-mode read while pos/config is awaited',
  );
  // The next operations refresh (3 s, not POS_CONFIG_POLL_MS) asks again: the desk sells.
  const reads = () => edge.calls.filter((c) => c.path === 'pos/config').length;
  assert.equal(reads(), 1);
  now += 3000;
  await model.refreshOperations();
  assert.equal(reads(), 2);
  assert.equal(model.saleMode, true);
  assert.equal(model.awaitingSale, false);
  // A definite answer is newer than GET ordering: unpaid_service or 404 keep today's texts.
  for (const answer of [
    { ...posConfigFor(), mode: 'unpaid_service' },
    new ApiError('NOT_FOUND', 404),
  ]) {
    const other = saleEdge({ config: answer });
    const stale = await saleCashier(
      {
        ...other,
        api: async (path, auth, options = {}) => {
          const value = await other.api(path, auth, options);
          return path === 'ordering' ? { ...value, pos_service_mode: 'pos_sale' } : value;
        },
      },
      memory(),
      memory(),
    );
    assert.equal(stale.awaitingSale, false);
    assert.equal(deskSells(stale, true), false, 'the hint never outvotes an answer');
  }
  // Before a session read GET ordering (the lock screen) only the desk's last answer counts.
  const locked = new PosController(edge.api, memory(), memory(), randomUUID);
  assert.equal(deskSells(locked, false), false);
  assert.equal(deskSells(locked, true), true);
});

test('paid mode: no POST without "В зале / С собой" and the repeat screen; cash with change', async () => {
  const edge = saleEdge();
  const storage = memory();
  const model = await saleCashier(edge, storage);
  assert.equal(model.saleMode, true);
  model.quantity(edge.item.variant_id, 1);
  assert.equal(model.state.saleDraft.serviceModeChosen, false, 'never assumed');
  await model.calculate();
  await model.sell({ method: 'cash', tendered_minor: '1000000' });
  assert.equal(model.state.error.message, 'SERVICE_MODE_REQUIRED');
  model.chooseServiceMode('dine_in');
  await model.calculate();
  const quote = edge.calls.findLast((c) => c.path === 'checkout/quotes');
  assert.equal(quote.body.service_mode, 'dine_in');
  assert.equal('sales_channel' in quote.body, false, 'hall quotes are the plain cart');
  await model.sell({ method: 'cash', tendered_minor: '1000000' });
  assert.equal(model.state.error.message, 'ORDER_REVIEW_REQUIRED');
  await model.create(true);
  assert.equal(model.state.error.message, 'SERVICE_MODE_DISABLED', 'POST orders never in pos_sale');
  assert.equal(edge.edge.posts.length, 0);
  assert.equal(edge.calls.filter((c) => c.path === 'orders' && c.method === 'POST').length, 0);
  model.confirmReview();
  const quoteId = model.state.quote.quote_id;
  await model.sell({ method: 'cash', tendered_minor: '1000000' });
  assert.deepEqual(posted(edge), [
    {
      quote_id: quoteId,
      service_mode_confirmed: true,
      order_repeated: true,
      tenders: [{ method: 'cash', amount_minor: '699000' }],
      cash_tendered_minor: '1000000',
    },
  ]);
  assert.equal(model.state.pending, null);
  assert.equal(model.state.sale.display_number, '27');
  assert.equal(model.state.sale.change_minor, '301000');
  assert.equal(pickupText(model.state.sale), 'Забрать на выдаче');
  assert.equal(model.state.order.state, 'paid');
  assert.equal(JSON.parse([...storage.data.values()][0]).draft, null, 'the sold cart is gone');
  model.newDraft();
  assert.equal(model.state.sale, null);
  assert.equal(model.state.saleDraft.serviceModeChosen, false, 'next order asks again');
});

test('lost sale answer: journaled before POST, never resent on boot, recovered with its key', async () => {
  const edge = saleEdge(),
    storage = memory(),
    sessions = memory();
  const model = await saleCashier(edge, storage, sessions);
  await reviewed(model, edge, 'takeaway');
  edge.edge.loseNextSale = true;
  const journaled = [];
  const write = storage.setItem;
  storage.setItem = (k, v) => {
    journaled.push(JSON.parse(v).pending);
    write(k, v);
  };
  await model.sell({ method: 'kaspi_terminal' });
  assert.equal(edge.edge.posts.length, 1);
  assert.equal(journaled[0].kind, 'sale', 'the exact command is saved before it is sent');
  assert.equal(journaled[0].key, edge.edge.posts[0].key);
  assert.deepEqual(journaled[0].body, edge.edge.posts[0].body);
  assert.equal(model.state.pending.kind, 'sale');
  assert.equal(model.state.error.code, 'EDGE_UNREACHABLE');
  const restored = new PosController(edge.api, sessions, storage, randomUUID);
  await restored.boot();
  assert.equal(edge.edge.posts.length, 1, 'boot never resubmits an unknown sale');
  assert.equal(restored.state.pending.kind, 'sale');
  await restored.recover();
  assert.equal(edge.edge.posts.length, 2);
  assert.equal(edge.edge.posts[1].key, edge.edge.posts[0].key);
  assert.deepEqual(edge.edge.posts[1].body, edge.edge.posts[0].body);
  assert.equal(edge.edge.sales.size, 1, 'the guest paid once');
  assert.equal(restored.state.pending, null);
  assert.equal(restored.state.sale.tenders[0].method, 'kaspi_terminal');
  assert.equal(restored.state.sale.tenders[0].confirmation, 'cashier_attested');
});

test('cash below the total and fractional terminal amounts are refused before sending', async () => {
  const edge = saleEdge({ price: '699050' });
  const model = await saleCashier(edge);
  await reviewed(model, edge);
  await model.sell({ method: 'cash', tendered_minor: '600000' });
  assert.equal(model.state.error.message, 'CASH_TENDERED_TOO_LOW');
  await model.sell({ method: 'kaspi_terminal' });
  assert.equal(model.state.error.message, 'TERMINAL_AMOUNT_NOT_WHOLE');
  await model.sell({
    method: 'mixed',
    parts: [
      { method: 'cash', amount_minor: '200000' },
      { method: 'kaspi_terminal', amount_minor: '499050' },
    ],
  });
  assert.equal(model.state.error.message, 'TERMINAL_AMOUNT_NOT_WHOLE');
  assert.equal(edge.edge.posts.length, 0);
  // Kaspi manual needs no whole tenge (section 00): the fraction goes there.
  await model.sell({
    method: 'mixed',
    parts: [
      { method: 'kaspi_terminal', amount_minor: '500000' },
      { method: 'kaspi_manual', amount_minor: '199050', reference: ' TEST-OP-1 ' },
    ],
  });
  assert.equal(model.state.error, null);
  assert.deepEqual(posted(edge)[0].tenders, [
    { method: 'kaspi_terminal', amount_minor: '500000' },
    { method: 'kaspi_manual', amount_minor: '199050', reference: 'TEST-OP-1' },
  ]);
  assert.equal('cash_tendered_minor' in posted(edge)[0], false);
});

for (const [name, payment, expected] of [
  ['Kaspi terminal', { method: 'kaspi_terminal' }, { tenders: [['kaspi_terminal', '699000']] }],
  [
    'Kaspi manual without a number',
    { method: 'kaspi_manual', reference: '  ' },
    { tenders: [['kaspi_manual', '699000']] },
  ],
  [
    'Kaspi manual with an operation number',
    { method: 'kaspi_manual', reference: 'TEST-123' },
    { tenders: [['kaspi_manual', '699000', 'TEST-123']] },
  ],
  [
    'mixed cash and Kaspi terminal with change from cash',
    {
      method: 'mixed',
      parts: [
        { method: 'cash', amount_minor: '199000' },
        { method: 'kaspi_terminal', amount_minor: '500000' },
      ],
      tendered_minor: '200000',
    },
    {
      tenders: [
        ['cash', '199000'],
        ['kaspi_terminal', '500000'],
      ],
      cash_tendered_minor: '200000',
      change: '1000',
    },
  ],
  [
    'mixed cash and Kaspi manual, exact cash',
    {
      method: 'mixed',
      parts: [
        { method: 'kaspi_manual', amount_minor: '399000' },
        { method: 'cash', amount_minor: '300000' },
      ],
    },
    {
      tenders: [
        ['kaspi_manual', '399000'],
        ['cash', '300000'],
      ],
      cash_tendered_minor: '300000',
      change: '0',
    },
  ],
]) {
  test(`paid tenders: ${name}`, async () => {
    const edge = saleEdge();
    const model = await saleCashier(edge);
    await reviewed(model, edge);
    await model.sell(payment);
    assert.equal(model.state.error, null, String(model.state.error));
    const body = posted(edge)[0];
    assert.deepEqual(
      body.tenders,
      expected.tenders.map(([method, amount_minor, reference]) => ({
        method,
        amount_minor,
        ...(reference ? { reference } : {}),
      })),
    );
    assert.equal(body.cash_tendered_minor, expected.cash_tendered_minor);
    assert.equal(model.state.sale.change_minor, expected.change ?? null);
    assert.equal(
      model.state.sale.tenders.reduce((n, t) => n + BigInt(t.amount_minor), 0n),
      699000n,
    );
  });
}

test('mixed payment: exactly two parts of cash/Kaspi, at most one cash, sums must match', async () => {
  const config = posConfigFor();
  config.methods.find((m) => m.code === 'kaspi_manual').allow_in_mix = false;
  const edge = saleEdge({ config });
  const model = await saleCashier(edge);
  assert.deepEqual(mixableMethods(model.state.posConfig), ['cash', 'kaspi_terminal']);
  await reviewed(model, edge);
  for (const [parts, code] of [
    [
      [
        { method: 'cash', amount_minor: '300000' },
        { method: 'cash', amount_minor: '399000' },
      ],
      'MIX_INVALID',
    ],
    [[{ method: 'cash', amount_minor: '699000' }], 'MIX_INVALID'],
    [
      [
        { method: 'cash', amount_minor: '300000' },
        { method: 'kaspi_manual', amount_minor: '399000' },
      ],
      'MIX_INVALID',
    ],
    [
      [
        { method: 'cash', amount_minor: '300000' },
        { method: 'chocofood', amount_minor: '399000' },
      ],
      'MIX_INVALID',
    ],
    [
      [
        { method: 'cash', amount_minor: '300000' },
        { method: 'kaspi_terminal', amount_minor: '300000' },
      ],
      'TENDER_SUM_MISMATCH',
    ],
    [
      [
        { method: 'cash', amount_minor: '0' },
        { method: 'kaspi_terminal', amount_minor: '699000' },
      ],
      'TENDER_SUM_MISMATCH',
    ],
  ]) {
    await model.sell({ method: 'mixed', parts });
    assert.equal(model.state.error.message, code, JSON.stringify(parts));
  }
  await model.sell({
    method: 'mixed',
    parts: [
      { method: 'cash', amount_minor: '199000' },
      { method: 'kaspi_terminal', amount_minor: '500000' },
    ],
    tendered_minor: '100000',
  });
  assert.equal(model.state.error.message, 'CASH_TENDERED_TOO_LOW');
  assert.equal(edge.edge.posts.length, 0);
});

test('ChocoFood: its order number is required, hall prices and the chosen service mode', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  await reviewed(model, edge, 'dine_in');
  await model.sell({ method: 'chocofood', external_order_ref: ' ' });
  assert.equal(model.state.error.message, 'EXTERNAL_REF_REQUIRED');
  assert.equal(
    saleErrorMessage(model.state.error, { method: 'chocofood' }),
    'Введите номер заказа ChocoFood',
  );
  await model.sell({ method: 'chocofood', external_order_ref: 'cf-1001' });
  assert.deepEqual(posted(edge), [
    {
      quote_id: model.state.order.quote_id,
      service_mode_confirmed: true,
      order_repeated: true,
      external_order_ref: 'CF-1001',
      tenders: [{ method: 'chocofood', amount_minor: '699000' }],
    },
  ]);
  assert.equal(model.state.sale.service_mode, 'dine_in');
  assert.equal(model.state.sale.pickup, 'issue');
  assert.equal(model.state.sale.fiscal[0].state, 'not_required');
});

test('aggregator: channel price from the quote, takeaway forced, number required, delivery pickup', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  model.quantity(edge.item.variant_id, 1);
  model.chooseServiceMode('dine_in');
  model.setChannel('yandex_eda');
  assert.equal(model.state.draft.service_mode, 'takeaway');
  assert.equal(model.state.saleDraft.serviceModeChosen, true);
  model.chooseServiceMode('dine_in');
  assert.equal(model.state.error.message, 'AGGREGATOR_TAKEAWAY_ONLY');
  assert.equal(saleErrorMessage(model.state.error), 'Заказ агрегатора - только с собой');
  await model.calculate();
  const request = edge.calls.findLast((c) => c.path === 'checkout/quotes');
  assert.equal(request.body.sales_channel, 'yandex_eda');
  assert.equal(request.body.service_mode, 'takeaway');
  assert.equal(model.state.quote.total_minor, '750000', 'aggregator price, not the hall price');
  model.confirmReview();
  await model.sell({ method: 'cash', tendered_minor: '750000' });
  assert.equal(model.state.error.message, 'METHOD_DISABLED', 'hall methods never pay a delivery');
  await model.sell({ method: 'aggregator' });
  assert.equal(model.state.error.message, 'EXTERNAL_REF_REQUIRED');
  assert.equal(saleErrorMessage(model.state.error, {}), 'Введите номер заказа агрегатора');
  model.setExternalOrderRef(' ya-123 ');
  assert.equal(model.reviewed, false, 'a changed number is repeated to the guest again');
  model.confirmReview();
  await model.sell({ method: 'aggregator' });
  assert.equal(model.state.error, null, String(model.state.error));
  assert.deepEqual(posted(edge)[0], {
    quote_id: model.state.order.quote_id,
    service_mode_confirmed: true,
    order_repeated: true,
    external_order_ref: 'YA-123',
    tenders: [{ method: 'aggregator_yandex_eda', amount_minor: '750000' }],
  });
  assert.equal(pickupText(model.state.sale), 'Выдача доставки · Яндекс Еда №YA-123');
  assert.equal(model.state.sale.tenders[0].confirmation, 'aggregator_attested');
  assert.equal(model.state.saleDraft.channel, 'hall', 'the next order starts in the hall');
});

// Wolt (edge 034): the third aggregator, offered only when pos/config lists it.
const woltConfig = (enabled = true) => {
  const config = posConfigFor();
  config.methods.push({
    code: 'aggregator_wolt',
    enabled,
    requires_approval: false,
    allow_in_mix: false,
    fiscal_policy: 'not_required',
  });
  config.channels.push({ code: 'wolt', enabled });
  return config;
};

test('Wolt: offered only when pos/config lists it on, its number required, paid by Wolt', async () => {
  // An edge before 034 (eight methods, three channels) and a 034 edge with Wolt off: no Wolt.
  for (const config of [posConfigFor(), woltConfig(false)]) {
    const edge = saleEdge({ config });
    const model = await saleCashier(edge);
    const { view } = screens(model);
    assert.deepEqual(
      view.templateValues(legacyValues).saleChannels.map((c) => c.label),
      ['ЗАЛ', 'ЯНДЕКС ЕДА', 'GLOVO'],
    );
    model.quantity(edge.item.variant_id, 1);
    model.setChannel('wolt');
    assert.equal(model.state.error.message, 'METHOD_DISABLED');
    assert.equal(model.state.saleDraft.channel, 'hall');
  }
  const edge = saleEdge({ config: woltConfig() });
  const model = await saleCashier(edge);
  const { view } = screens(model);
  let order = view.templateValues(legacyValues);
  assert.deepEqual(
    order.saleChannels.map((c) => c.label),
    ['ЗАЛ', 'ЯНДЕКС ЕДА', 'GLOVO', 'WOLT'],
  );
  model.quantity(edge.item.variant_id, 1);
  await order.saleChannels[3].pick();
  assert.equal(model.state.saleDraft.channel, 'wolt');
  assert.equal(model.state.draft.service_mode, 'takeaway', 'Wolt orders are takeaway');
  order = view.orderValues(legacyValues);
  assert.equal(order.saleRefShown, true);
  assert.equal(order.saleRefTitle, 'Номер заказа Wolt*');
  assert.equal(order.payBtnLabel, 'Введите номер заказа агрегатора');
  await model.calculate();
  const request = edge.calls.findLast((c) => c.path === 'checkout/quotes');
  assert.equal(request.body.sales_channel, 'wolt');
  assert.equal(model.state.quote.total_minor, '750000', 'the Wolt price, not the hall price');
  model.confirmReview();
  await model.sell({ method: 'aggregator' });
  assert.equal(model.state.error.message, 'EXTERNAL_REF_REQUIRED');
  model.setExternalOrderRef(' wo-77 ');
  model.confirmReview();
  view.setState({ screen: 'pay', method: 'aggregator' });
  const values = view.values();
  assert.deepEqual(
    values.saleTiles.map((t) => [t.label, t.icon]),
    [['ОПЛАЧЕНО АГРЕГАТОРОМ', 'W']],
  );
  assert.equal(values.saleReviewType, 'ДОСТАВКА · WOLT №WO-77');
  assert.equal(
    values.saleAggregatorNote,
    'Заказ оплачен в Wolt №WO-77 - деньги придут от агрегатора.',
  );
  assert.equal(values.salePayLabel, 'Провести заказ Wolt');
  await model.sell({ method: 'aggregator' });
  assert.equal(model.state.error, null, String(model.state.error));
  assert.deepEqual(posted(edge)[0], {
    quote_id: model.state.order.quote_id,
    service_mode_confirmed: true,
    order_repeated: true,
    external_order_ref: 'WO-77',
    tenders: [{ method: 'aggregator_wolt', amount_minor: '750000' }],
  });
  assert.equal(pickupText(model.state.sale), 'Выдача доставки · Wolt №WO-77');
  assert.equal(model.state.sale.tenders[0].confirmation, 'aggregator_attested');
  // X shows the Wolt payment and channel; the paper report names it «Wolt» and prints.
  model.newDraft();
  await model.xReport();
  const x = model.state.shiftReport;
  assert.deepEqual(
    x.methods.map((m) => [m.method, m.sales_minor, m.count]),
    [['aggregator_wolt', '750000', 1]],
  );
  assert.deepEqual(
    x.channels.map((c) => [c.sales_channel, c.total_minor]),
    [['wolt', '750000']],
  );
  const ticket = reportTicket(x, 'Касса');
  assert.equal(ticket.tenders[0].label, 'Wolt');
  assert.doesNotThrow(() => parseTicket(JSON.parse(JSON.stringify(ticket))));
  assert.equal(
    saleErrorMessage(new ApiError('CHANNEL_PRICE_UNAVAILABLE', 409), { channel: 'wolt' }),
    'Нет в меню Wolt',
  );
  for (const text of [
    values.saleReviewType,
    values.saleAggregatorNote,
    values.salePayLabel,
    order.saleRefTitle,
  ])
    assert.doesNotMatch(text, /[\u2013\u2014]|тест/i, text);
});

test('aggregator quote must echo its channel; missing channel price shows the channel menu', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  model.quantity(edge.item.variant_id, 1);
  model.setChannel('glovo');
  edge.edge.echoChannel = false;
  await model.calculate();
  assert.equal(model.state.quote, null);
  assert.equal(model.state.error.message, 'INVALID_RESPONSE');
  edge.edge.echoChannel = true;
  edge.edge.quoteError = new ApiError('CHANNEL_PRICE_UNAVAILABLE', 409);
  await model.calculate();
  assert.equal(saleErrorMessage(model.state.error, { channel: 'glovo' }), 'Нет в меню Glovo');
  assert.equal(
    saleErrorMessage(model.state.error, { channel: 'yandex_eda' }),
    'Нет в меню Яндекс Еды',
  );
});

test('staff meal and marketing need a one-time shift manager approval; the PIN is never stored', async () => {
  // Quotes outlive the approval here, so only the approval TTL is under test.
  const edge = saleEdge({ quoteTtlMs: 600000 }),
    storage = memory();
  let now = Date.now();
  const model = await saleCashier(edge, storage, memory(), { now: () => now });
  await reviewed(model, edge);
  await model.sell({ method: 'staff_meal', beneficiary: 'Тестовый сотрудник' });
  assert.equal(model.state.error.message, 'APPROVAL_REQUIRED');
  await model.requestApproval('9999', 'staff_meal');
  assert.equal(model.state.error.code, 'APPROVAL_PIN_REJECTED');
  assert.equal(saleErrorMessage(model.state.error), 'Неверный PIN или нет прав начальника смены');
  assert.ok(model.state.actor, 'a refused manager PIN never ends the cashier session');
  await model.requestApproval('0000', 'staff_meal');
  assert.equal(model.state.error.code, 'APPROVAL_PIN_REJECTED', 'any 403 code is a refused PIN');
  assert.ok(model.state.actor);
  await model.requestApproval(MANAGER_PIN, 'staff_meal');
  const request = edge.calls.findLast((c) => c.path === 'staff/approvals');
  assert.deepEqual(request.body, {
    staff_id: edge.actor.staff_id,
    pin: MANAGER_PIN,
    action: 'staff_meal',
    subject: { quote_id: model.state.quote.quote_id, amount_minor: '699000' },
  });
  assert.ok(model.approvalFor('staff_meal'));
  assert.equal(model.approvalFor('marketing'), null, 'an approval covers one action');
  await model.sell({ method: 'marketing', reason: 'Тестовая дегустация' });
  assert.equal(model.state.error.message, 'APPROVAL_INVALID');
  await model.sell({ method: 'staff_meal', beneficiary: ' ' });
  assert.equal(model.state.error.message, 'BENEFICIARY_REQUIRED');
  now += 116000;
  assert.equal(model.approvalFor('staff_meal'), null, 'expires before the edge TTL runs out');
  await model.sell({ method: 'staff_meal', beneficiary: 'Тестовый сотрудник' });
  assert.equal(model.state.error.message, 'APPROVAL_INVALID', 'the edge TTL also binds the client');
  now -= 116000;
  await model.sell({ method: 'staff_meal', beneficiary: ' Тестовый сотрудник ' });
  assert.equal(model.state.error, null, String(model.state.error));
  const body = posted(edge)[0];
  assert.deepEqual(body.tenders, [{ method: 'staff_meal', amount_minor: '699000' }]);
  assert.equal(body.beneficiary, 'Тестовый сотрудник');
  assert.deepEqual(body.approval, {
    approval_id: [...edge.edge.approvals.keys()][0],
    token: 'c'.repeat(64),
  });
  assert.equal(model.state.sale.revenue_kind, 'staff_meal');
  assert.equal(model.state.approval, null, 'an approval is used once');
  for (const value of storage.data.values())
    assert.ok(!value.includes(`"pin"`) && !PIN_STORED.test(value), 'no PIN in the journal');
});

test('marketing: a reason of 3..300 characters and a marketing approval', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  await reviewed(model, edge);
  await model.requestApproval(MANAGER_PIN, 'marketing');
  await model.sell({ method: 'marketing', reason: 'аб' });
  assert.equal(model.state.error.message, 'REASON_REQUIRED');
  await model.sell({ method: 'marketing', reason: 'Тестовая дегустация' });
  assert.equal(model.state.error, null, String(model.state.error));
  assert.equal(posted(edge)[0].reason, 'Тестовая дегустация');
  assert.equal(model.state.sale.revenue_kind, 'marketing');
});

test('methods and channels switched off by the operator are never offered or sent', async () => {
  const config = posConfigFor();
  config.methods.find((m) => m.code === 'kaspi_manual').enabled = false;
  config.methods.find((m) => m.code === 'aggregator_glovo').enabled = false;
  config.channels.find((c) => c.code === 'yandex_eda').enabled = false;
  const edge = saleEdge({ config });
  const model = await saleCashier(edge);
  model.quantity(edge.item.variant_id, 1);
  for (const channel of ['yandex_eda', 'glovo']) {
    model.setChannel(channel);
    assert.equal(model.state.error.message, 'METHOD_DISABLED', channel);
    assert.equal(model.state.saleDraft.channel, 'hall');
  }
  model.chooseServiceMode('takeaway');
  await model.calculate();
  model.confirmReview();
  await model.sell({ method: 'kaspi_manual' });
  assert.equal(model.state.error.message, 'METHOD_DISABLED');
  assert.deepEqual(mixableMethods(model.state.posConfig), ['cash', 'kaspi_terminal']);
  assert.equal(edge.edge.posts.length, 0);
});

test('definite edge refusals end the command and keep the quote; uncertain answers keep it pending', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  await reviewed(model, edge);
  const quote = model.state.quote.quote_id;
  edge.edge.reject = new ApiError('METHOD_DISABLED', 409);
  await model.sell({ method: 'kaspi_manual' });
  assert.equal(model.state.pending, null);
  assert.equal(model.state.error.code, 'METHOD_DISABLED');
  assert.equal(model.state.quote.quote_id, quote, 'pay another way without quoting again');
  assert.equal(model.reviewed, true);
  await model.requestApproval(MANAGER_PIN, 'staff_meal');
  edge.edge.reject = new ApiError('APPROVAL_INVALID', 409);
  await model.sell({ method: 'staff_meal', beneficiary: 'Тестовый сотрудник' });
  assert.equal(model.state.pending, null);
  assert.equal(model.state.approval, null, 'a refused approval is asked again');
  edge.edge.reject = new ApiError('SERVICE_UNAVAILABLE', 503);
  await model.sell({ method: 'cash', tendered_minor: '699000' });
  assert.equal(model.state.pending.kind, 'sale', 'a 5xx is not an answer: same key later');
  const key = model.state.pending.key;
  edge.edge.reject = null;
  await model.recover();
  assert.equal(edge.edge.posts.at(-1).key, key);
  assert.equal(model.state.sale.tenders[0].method, 'cash');
  assert.equal(edge.edge.posts.length, 4);
  assert.equal(new Set(edge.edge.posts.map((p) => p.key)).size, 3, 'each refusal took a new key');
});

test('an edge that answers only a bare CONFLICT for the POS codes: each command ends, none is retried', async () => {
  // Until ErrorSchema lists the 13 POS codes (CR pos-1 section 2, CR client-4), the edge error
  // filter turns EXTERNAL_REF_DUPLICATE, REFUND_LIMIT, DRAWER_INSUFFICIENT... into 409 CONFLICT.
  // Degraded but safe: the command ends, the generic text shows, nothing is sent again.
  const edge = saleEdge();
  const model = await saleCashier(edge);
  await reviewed(model, edge, 'takeaway');
  edge.edge.reject = new ApiError('CONFLICT', 409);
  await model.sell({ method: 'cash', tendered_minor: '700000' });
  assert.equal(model.state.pending, null, 'the sale command ends');
  assert.equal(model.state.error.code, 'CONFLICT');
  assert.equal(
    saleErrorMessage(model.state.error, { method: 'cash' }),
    errorMessage(new ApiError('CONFLICT', 409)),
    'today the generic text, not a section 5.1 text',
  );
  assert.equal(model.state.quote, null, 'quoted again before the next try');
  assert.ok(model.state.draft?.items.length, 'the cart stays');
  await model.recover();
  await model.refreshOperations();
  assert.equal(edge.edge.posts.length, 1, 'never sent again with its key');
  assert.equal(edge.edge.sales.size, 0, 'nothing was sold');
  // The next try is a new command: new quote, new key, the guest's confirmation again.
  edge.edge.reject = null;
  await model.calculate();
  model.confirmReview();
  await model.sell({ method: 'cash', tendered_minor: '700000' });
  assert.equal(model.state.error, null, String(model.state.error));
  assert.equal(edge.edge.posts.length, 2);
  assert.notEqual(edge.edge.posts[1].key, edge.edge.posts[0].key);
  assert.notEqual(edge.edge.posts[1].body.quote_id, edge.edge.posts[0].body.quote_id);
  // A refund refused the same way (REFUND_LIMIT or DRAWER_INSUFFICIENT on a merged edge).
  const id = model.state.sale.order_id;
  model.newDraft();
  await model.openSale(id);
  const parts = [{ tender_id: model.state.sale.tenders[0].tender_id, amount_minor: '100000' }];
  await model.requestApproval(MANAGER_PIN, 'refund', refundSubject(id, parts));
  assert.ok(model.approvalFor('refund', refundSubject(id, parts)));
  edge.edge.opReject = new ApiError('CONFLICT', 409);
  const ops = edge.edge.ops.length;
  await model.refund({ tenders: parts, reason_code: 'quality', reason: 'Качество блюда' });
  assert.equal(model.state.pending, null, 'the refund command ends');
  assert.equal(model.state.error.code, 'CONFLICT');
  assert.equal(model.state.approval, null, 'the approval it carried is asked again');
  assert.equal(edge.edge.ops.length, ops + 1);
  await model.recover();
  await model.refreshOperations();
  assert.equal(edge.edge.ops.length, ops + 1, 'never sent again');
  assert.equal(edge.edge.sales.get(id).refunds.length, 0);
});

test('a 401 on staff/approvals asks the session once: an ended session logs the desk out, a wrong PIN does not', async () => {
  const edge = saleEdge();
  // The edge says 401 to every request of an ended session; a probe answer can be lost.
  let ended = false,
    probeLost = false;
  const asked = { 'cash-shifts/current': 0, session: 0 };
  const desk = {
    ...edge,
    api: async (path, auth, options) => {
      if (path in asked) asked[path]++;
      if (path === 'cash-shifts/current' && probeLost) throw new ApiError('EDGE_UNREACHABLE');
      if (ended && path !== 'staff/approvals') throw new ApiError('UNAUTHORIZED', 401);
      return edge.api(path, auth, options);
    },
  };
  const model = await saleCashier(desk);
  await reviewed(model, edge);
  const probes = () => asked['cash-shifts/current'];
  const sessions = asked.session;
  let before = probes();
  await model.requestApproval('9999', 'staff_meal');
  assert.equal(model.state.error.code, 'APPROVAL_PIN_REJECTED');
  assert.equal(probes(), before + 1, 'a 401 asks the session once');
  assert.ok(model.state.actor, 'the session is alive: only the PIN was wrong');
  before = probes();
  await model.requestApproval('0000', 'staff_meal');
  assert.equal(model.state.error.code, 'APPROVAL_PIN_REJECTED', 'PIN right, not a shift manager');
  assert.equal(probes(), before, 'a 403 never asks the session');
  // A lost probe answer is not an ended session: the PIN is refused, the desk stays.
  probeLost = true;
  await model.requestApproval('9999', 'staff_meal');
  assert.equal(model.state.error.code, 'APPROVAL_PIN_REJECTED');
  assert.ok(model.state.actor);
  probeLost = false;
  // Never GET session: on pos-desktop that read takes the journal away until it answers 200.
  assert.equal(asked.session, sessions, 'GET session is asked at login only');
  // The cashier's own session ended on the edge: staff/approvals and the probe both say 401.
  ended = true;
  before = probes();
  await model.requestApproval('9999', 'staff_meal');
  assert.equal(probes(), before + 1);
  assert.equal(model.state.error.code, 'UNAUTHORIZED');
  assert.equal(
    saleErrorMessage(model.state.error),
    errorMessage(new ApiError('UNAUTHORIZED', 401)),
    'the desk says the session ended, not that the PIN is wrong',
  );
  assert.equal(model.state.actor, null, 'the desk logs out at once');
  assert.equal(edge.edge.posts.length, 0);
});

test('every section 5.1 error code has the Russian cashier text; unpaid texts are unchanged', () => {
  const texts = {
    SERVICE_MODE_DISABLED: 'Касса не принимает оплату - сообщите менеджеру',
    METHOD_DISABLED: 'Этот способ оплаты выключен',
    TENDER_SUM_MISMATCH: 'Сумма оплат не равна сумме заказа',
    CASH_TENDERED_TOO_LOW: 'Внесено меньше суммы наличными',
    TERMINAL_AMOUNT_NOT_WHOLE: 'На терминале - только целые тенге',
    CHANNEL_PRICE_UNAVAILABLE: 'Нет в меню Яндекс Еды',
    EXTERNAL_REF_REQUIRED: 'Введите номер заказа агрегатора',
    EXTERNAL_REF_DUPLICATE: 'Этот номер заказа уже пробит',
    APPROVAL_REQUIRED: 'Нужен PIN начальника смены',
    APPROVAL_INVALID: 'Подтверждение недействительно или истекло - введите PIN ещё раз',
    ORDER_IN_PRODUCTION: 'Кухня уже начала - оформите возврат',
    REFUND_LIMIT: 'Сумма больше доступной к возврату',
    REFUND_NOT_SUPPORTED: 'Возврат агрегатора оформляется в кабинете агрегатора',
    DRAWER_INSUFFICIENT: 'В кассе недостаточно наличных',
    FISCAL_PENDING: 'Есть неоформленные чеки Webkassa',
  };
  for (const [code, text] of Object.entries(texts))
    assert.equal(saleErrorMessage(new ApiError(code, 409), { channel: 'yandex_eda' }), text);
  assert.equal(
    saleErrorMessage(new ApiError('CHANNEL_PRICE_UNAVAILABLE', 409), { channel: 'glovo' }),
    'Нет в меню Glovo',
  );
  assert.equal(
    saleErrorMessage(new ApiError('REFUND_NOT_SUPPORTED', 409), { method: 'chocofood' }),
    'Возврат ChocoFood оформляется в кабинете ChocoFood',
  );
  for (const code of ['EDGE_UNREACHABLE', 'QUOTE_EXPIRED', 'CASH_SHIFT_REQUIRED', 'NOPE'])
    assert.equal(saleErrorMessage(new ApiError(code)), errorMessage(new ApiError(code)));
  // The unpaid cashier keeps its own wording for the shared codes.
  assert.equal(
    errorMessage(new ApiError('SERVICE_MODE_DISABLED')),
    'Передача без оплаты сейчас отключена. Обратитесь к управляющему.',
  );
  assert.equal(
    errorMessage(new ApiError('ORDER_IN_PRODUCTION')),
    'Приготовление уже началось. Отмена с кассы недоступна.',
  );
  for (const text of Object.values(texts)) assert.ok(!/[\u2013\u2014]/.test(text), text);
});

test('Webkassa receipt number on the done screen is journaled and the sale read again', async () => {
  const edge = saleEdge(),
    storage = memory();
  const model = await saleCashier(edge, storage);
  await reviewed(model, edge);
  await model.sell({ method: 'cash', tendered_minor: '700000' });
  const receipt = model.state.sale.fiscal[0];
  assert.equal(receipt.state, 'pending');
  await model.recordReceipt(' ');
  assert.equal(model.state.error.message, 'RECEIPT_NUMBER_INVALID');
  let saved;
  const write = storage.setItem;
  storage.setItem = (k, v) => {
    saved ??= JSON.parse(v).pending;
    write(k, v);
  };
  await model.recordReceipt(' TEST-WK-1 ');
  assert.deepEqual(saved, {
    kind: 'fiscal_record',
    path: `pos/fiscal-receipts/${receipt.receipt_id}/record`,
    body: { expected_version: 1, receipt_number: 'TEST-WK-1' },
    key: saved.key,
    at: saved.at,
    subject: model.state.sale.order_id,
  });
  assert.equal(model.state.pending, null);
  assert.equal(model.state.sale.fiscal[0].state, 'recorded');
  assert.equal(model.state.sale.fiscal[0].receipt_number, 'TEST-WK-1');
  assert.equal(edge.calls.findLast((c) => c.path.startsWith('pos/sales/')).method, undefined);
  await model.recordReceipt('TEST-WK-2');
  assert.equal(model.state.error.message, 'RECEIPT_NOT_PENDING');
});

test('journal keeps only well-formed paid commands; damaged ones block every POST', async () => {
  const edge = saleEdge();
  const scope = `${edge.actor.branch_id}.${edge.actor.staff_id}.${edge.actor.terminal_id}`;
  const body = {
    quote_id: randomUUID(),
    service_mode_confirmed: true,
    order_repeated: true,
    tenders: [{ method: 'cash', amount_minor: '699000' }],
    cash_tendered_minor: '700000',
  };
  const journal = (pending) =>
    JSON.stringify({ version: 1, scope, draft: null, pending, known: [], selected: null });
  const pending = { kind: 'sale', path: 'pos/sales', body, key: randomUUID(), at: SAVED_AT };
  const approval = { approval_id: randomUUID(), token: 'c'.repeat(64) };
  const sale = (changes) => ({ ...pending, body: { ...body, ...changes } });
  const one = (method, amount_minor = '699000') => [{ method, amount_minor }];
  for (const [value, ok] of [
    [pending, true],
    [
      sale({
        tenders: [
          { method: 'cash', amount_minor: '400000' },
          { method: 'kaspi_manual', amount_minor: '299000', reference: 'OP-1' },
        ],
        cash_tendered_minor: '500000',
      }),
      true,
    ],
    [
      {
        ...pending,
        body: {
          quote_id: body.quote_id,
          service_mode_confirmed: true,
          order_repeated: true,
          external_order_ref: 'YA-123',
          tenders: one('aggregator_yandex_eda', '750000'),
        },
      },
      true,
    ],
    [
      {
        ...pending,
        body: {
          quote_id: body.quote_id,
          service_mode_confirmed: true,
          order_repeated: true,
          tenders: one('staff_meal'),
          beneficiary: 'Тестовый сотрудник',
          approval,
        },
      },
      true,
    ],
    [sale({ discount_minor: '100' }), false],
    [sale({ order_repeated: false }), false],
    [sale({ tenders: [{ method: 'card', amount_minor: '1' }] }), false],
    [sale({ tenders: one('cash', '0') }), false],
    [sale({ tenders: [...one('cash'), ...one('kaspi_manual'), ...one('kaspi_terminal')] }), false],
    [sale({ tenders: [{ ...one('cash')[0], pin: '1234' }] }), false],
    [sale({ external_order_ref: 'YA 123' }), false],
    [sale({ approval: { approval_id: randomUUID() } }), false],
    [sale({ approval: { ...approval, token: 't' } }), false],
    [sale({ approval: { ...approval, pin: MANAGER_PIN } }), false],
    [sale({ reason: ' аб ' }), false],
    [{ ...pending, path: 'orders' }, false],
    [
      {
        kind: 'fiscal_record',
        path: `pos/fiscal-receipts/${randomUUID()}/record`,
        body: { expected_version: 1, receipt_number: 'TEST-WK-1' },
        key: randomUUID(),
        at: SAVED_AT,
        subject: randomUUID(),
      },
      true,
    ],
    [
      {
        kind: 'fiscal_record',
        path: `pos/fiscal-receipts/${randomUUID()}/record`,
        body: { expected_version: 1, receipt_number: 'TEST-WK-1' },
        key: randomUUID(),
        at: SAVED_AT,
      },
      false,
    ],
  ]) {
    desktopKeeps(scope, journal(value), ok, JSON.stringify(value));
    const storage = memory();
    storage.setItem(`pickchick.pos.journal.v1.${scope}`, journal(value));
    const model = await saleCashier(edge, storage);
    assert.equal(model.state.storageBlocked, !ok, JSON.stringify(value));
    if (ok) assert.equal(model.state.pending.kind, value.kind);
    else assert.equal(model.state.error.message, 'STORAGE_DAMAGED');
  }
});

test('the «Заказы» screen day follows today: a POS running since yesterday shows today', () => {
  // 18.11 test point: the POS started 17.11 13:01 and kept running; the day was fixed at start,
  // so the screen showed 17.11 with no orders. Offset 0 is today at every draw.
  const at = (iso) => new Date(iso);
  assert.equal(ordersDay(0, at('2026-11-17T08:01:57Z')), '2026-11-17');
  assert.equal(ordersDay(0, at('2026-11-18T14:30:00Z')), '2026-11-18');
  assert.equal(ordersDay(0, at('2026-11-18T17:30:00Z')), '2026-11-18');
  assert.equal(ordersDay(0, at('2026-11-18T19:30:00Z')), '2026-11-19');
  assert.equal(ordersDay(-1, at('2026-11-18T14:30:00Z')), '2026-11-17');
  assert.equal(ordersDay(1, at('2026-11-30T14:30:00Z')), '2026-12-01');
  assert.equal(ordersDay(-1, at('2026-03-01T06:00:00Z')), '2026-02-28');
  assert.match(ordersDay(), /^\d{4}-\d{2}-\d{2}$/);
});
test('paid orders, sales and sales-mode shifts parse; unpaid parsing stays strict', () => {
  const edge = saleEdge();
  const quote = {
    quote_id: randomUUID(),
    branch_id: edge.actor.branch_id,
    release_id: edge.menu.release_id,
    menu_version: 2,
    service_mode: 'takeaway',
    channel: 'pos',
    lines: [
      {
        product_id: edge.item.product_id,
        variant_id: edge.item.variant_id,
        name: edge.item.name,
        quantity: 1,
        unit_price_minor: '699000',
        total_minor: '699000',
      },
    ],
    currency: 'KZT',
    subtotal_minor: '699000',
    discount_minor: '0',
    total_minor: '699000',
    created_at: new Date().toISOString(),
    expires_at: new Date().toISOString(),
  };
  const paid = {
    order_id: randomUUID(),
    branch_id: edge.actor.branch_id,
    quote_id: quote.quote_id,
    version: 1,
    state: 'paid',
    payment_state: 'captured',
    fiscal_state: 'not_requested',
    fulfillment_state: 'accepted',
    execution_mode: 'pos_sale',
    fulfillment: { version: 1, display_number: '27', state: 'accepted' },
    next_action: 'none',
    snapshot: quote,
    created_at: new Date().toISOString(),
    cancellation_reason: null,
  };
  assert.equal(parseOrder(paid).state, 'paid');
  assert.equal(parseOrder({ ...paid, state: 'cancelled' }).state, 'cancelled');
  for (const broken of [
    { ...paid, payment_state: 'not_started' },
    { ...paid, state: 'awaiting_payment' },
    { ...paid, execution_mode: 'unpaid_service' },
    { ...paid, execution_mode: undefined, fulfillment: undefined, fulfillment_state: 'blocked' },
    {
      ...paid,
      execution_mode: 'unpaid_service',
      state: 'awaiting_payment',
      payment_state: 'not_started',
      snapshot: { ...quote, sales_channel: 'glovo' },
    },
    { ...paid, snapshot: { ...quote, sales_channel: 'hall' } },
    { ...paid, snapshot: { ...quote, service_mode: 'dine_in', sales_channel: 'glovo' } },
  ])
    assert.throws(() => parseOrder(broken), /INVALID_RESPONSE/, JSON.stringify(broken));
  const shift = { ...edge.shift, cash_movements: [] };
  assert.equal(parseShift(shift).cash_received_minor, '0');
  const sales = parseShift({
    ...shift,
    cash_received_minor: '350000',
    cash_refunded_minor: '0',
    payment_processing_available: true,
  });
  assert.equal(sales.cash_received_minor, '350000');
  assert.equal(sales.payment_processing_available, true);
  assert.throws(() => parseShift({ ...shift, cash_received_minor: '-1' }));
  assert.throws(() => parseShift({ ...shift, payment_processing_available: 'yes' }));
  const sale = {
    order_id: paid.order_id,
    display_number: 27,
    pickup: 'issue',
    sales_channel: 'hall',
    external_order_ref: null,
    service_mode: 'takeaway',
    revenue_kind: 'revenue',
    total_minor: '699000',
    cash_tendered_minor: '1000000',
    change_minor: '301000',
    tenders: [
      {
        tender_id: randomUUID(),
        method: 'cash',
        amount_minor: '699000',
        confirmation: 'drawer',
        reference: null,
      },
    ],
    refunds: [],
    refundable_minor: '699000',
    fiscal: [
      {
        receipt_id: randomUUID(),
        kind: 'sale',
        state: 'pending',
        receipt_number: null,
        version: 1,
        amount_minor: '699000',
      },
    ],
    shift_id: edge.shift.shift_id,
    terminal_id: edge.actor.terminal_id,
    cashier_staff_id: edge.actor.staff_id,
    created_at: new Date().toISOString(),
  };
  assert.equal(parseSale(sale).display_number, '27');
  assert.equal(parseSale({ ...sale, display_number: '27' }).display_number, '27');
  for (const broken of [
    { ...sale, change_minor: '300000' },
    { ...sale, cash_tendered_minor: '600000', change_minor: '0' },
    { ...sale, total_minor: '700000' },
    { ...sale, pickup: 'delivery_handover' },
    { ...sale, revenue_kind: 'staff_meal' },
    { ...sale, display_number: 0 },
    {
      ...sale,
      sales_channel: 'glovo',
      pickup: 'delivery_handover',
      tenders: [{ ...sale.tenders[0], method: 'aggregator_glovo' }],
      cash_tendered_minor: null,
      change_minor: null,
    },
    { ...sale, fiscal: [{ ...sale.fiscal[0], state: 'recorded' }] },
    { ...sale, fiscal: [{ ...sale.fiscal[0], receipt_number: 'TEST-WK-1' }] },
  ])
    assert.throws(() => parseSale(broken), /INVALID_RESPONSE/, JSON.stringify(broken));
  const config = parsePosConfig({
    ...posConfigFor(),
    methods: [...posConfigFor().methods, { code: 'card_terminal', enabled: true }],
    channels: [...posConfigFor().channels, { code: 'wolt', enabled: true }],
    extra: 'ignored',
  });
  assert.deepEqual(
    config.methods.map((m) => m.code),
    METHODS,
    'unknown future codes are skipped, never offered',
  );
  assert.throws(() => parsePosConfig({ ...posConfigFor(), mode: 'sale' }));
  assert.throws(() => parsePosConfig({ ...posConfigFor(), fiscal_mode: 'webkassa_api' }));
  assert.throws(() =>
    parsePosConfig({
      ...posConfigFor(),
      methods: [...posConfigFor().methods, posConfigFor().methods[0]],
    }),
  );
});

test('pos/config desk number: an integer 1..99, else null; the rest of the answer is the same', () => {
  // Edge 028 (CR pos-7) adds desk_number last; an edge 026 without it omits the key.
  assert.equal(parsePosConfig(posConfigFor()).desk_number, null);
  for (const number of [1, 2, 99])
    assert.equal(parsePosConfig(posConfigFor({ desk_number: number })).desk_number, number);
  // Only a display value: a bad one is no number, never a refused pos/config.
  for (const bad of [null, 0, 100, -1, 2.5, '2', '02', true, {}, [2], NaN, Infinity])
    assert.equal(parsePosConfig(posConfigFor({ desk_number: bad })).desk_number, null, String(bad));
  const server_time = new Date().toISOString();
  const rest = (config) => {
    const other = { ...config };
    delete other.desk_number;
    return other;
  };
  const plain = parsePosConfig(posConfigFor({ server_time }));
  for (const number of [undefined, null, 2, 'x'])
    assert.deepEqual(
      rest(parsePosConfig(posConfigFor({ server_time, desk_number: number }))),
      rest(plain),
      String(number),
    );
});

test('a quote close to expiry is quoted again before payment; same content keeps the review', async () => {
  const edge = saleEdge();
  let now = Date.now();
  const model = await saleCashier(edge, memory(), memory(), { now: () => now });
  await reviewed(model, edge);
  const first = model.state.quote.quote_id;
  now += 110000;
  await model.sell({ method: 'cash', tendered_minor: '700000' });
  assert.equal(model.state.error, null, String(model.state.error));
  assert.notEqual(posted(edge)[0].quote_id, first, 'paid on a fresh quote');
  assert.equal(edge.edge.quotes.get(posted(edge)[0].quote_id).total_minor, '699000');
  // A price change between the two quotes must be repeated to the guest before payment.
  model.newDraft();
  await reviewed(model, edge);
  edge.edge.price = '709000';
  now += 110000;
  await model.sell({ method: 'cash', tendered_minor: '710000' });
  assert.equal(model.state.error.message, 'ORDER_REVIEW_REQUIRED');
  assert.equal(model.state.quote.total_minor, '709000');
  assert.equal(edge.edge.posts.length, 1);
});

test('a sale approval is taken on a quote that outlives it: paying later needs no second PIN', async () => {
  let now = Date.now();
  // Edge quotes live 300 s, approvals 120 s (contracts section 5.1).
  const edge = saleEdge({ quoteTtlMs: 300000, clock: () => now });
  const model = await saleCashier(edge, memory(), memory(), { now: () => now });
  await reviewed(model, edge);
  const first = model.state.quote.quote_id;
  now += 200000; // 100 s of the quote left: less than the approval may still be used
  await model.requestApproval(MANAGER_PIN, 'staff_meal');
  assert.equal(model.state.error, null, String(model.state.error));
  const approved = edge.calls.findLast((c) => c.path === 'staff/approvals').body.subject;
  assert.notEqual(approved.quote_id, first, 'quoted again before the PIN, not at payment');
  assert.equal(approved.quote_id, model.state.quote.quote_id);
  assert.equal(model.reviewed, true, 'same lines and prices keep the guest confirmation');
  now += 100000; // paid 100 s later, inside the approval
  await model.sell({ method: 'staff_meal', beneficiary: 'Тестовый сотрудник' });
  assert.equal(model.state.error, null, String(model.state.error));
  assert.equal(posted(edge)[0].quote_id, approved.quote_id, 'the approved quote is the one sold');
  assert.equal(edge.edge.approvals.size, 1, 'one PIN');
  // A quote with enough life left is approved as it is: no extra quote.
  model.newDraft();
  await reviewed(model, edge);
  const fresh = model.state.quote.quote_id,
    quotes = edge.edge.quotes.size;
  now += 10000;
  await model.requestApproval(MANAGER_PIN, 'marketing');
  assert.equal(
    edge.calls.findLast((c) => c.path === 'staff/approvals').body.subject.quote_id,
    fresh,
  );
  assert.equal(edge.edge.quotes.size, quotes);
  // An edge whose quotes live shorter than the approval is not asked again in vain.
  assert.equal(
    approvalQuoteSpare(
      { created_at: '2026-11-19T03:00:00.000Z', expires_at: '2026-11-19T03:02:00.000Z' },
      120,
    ),
    105000,
  );
  assert.equal(
    approvalQuoteSpare(
      { created_at: '2026-11-19T03:00:00.000Z', expires_at: '2026-11-19T03:05:00.000Z' },
      120,
    ),
    147000,
  );
});

// ---- Part B: void, refunds, Webkassa receipts, X/Z and closing a sales shift --------------

/** One paid sale on the synthetic edge, then opened again in the order card. */
async function soldAndOpened(model, edge, payment = { method: 'cash', tendered_minor: '700000' }) {
  await reviewed(model, edge);
  await model.sell(payment);
  assert.equal(model.state.error, null, String(model.state.error));
  const id = model.state.sale.order_id;
  model.newDraft();
  await model.openSale(id);
  assert.equal(model.state.error, null, String(model.state.error));
  assert.equal(model.state.order.order_id, id);
  return id;
}
const lastOp = (edge) => edge.edge.ops.at(-1);

test('void before the kitchen starts: reason, the Webkassa answer and a void PIN for the order', async () => {
  const edge = saleEdge(),
    storage = memory();
  const model = await saleCashier(edge, storage);
  const id = await soldAndOpened(model, edge);
  const input = { reason_code: 'guest_changed_mind', reason: 'Гость передумал' };
  await model.voidSale({ ...input, fiscal_sale_issued: false });
  assert.equal(model.state.error.message, 'APPROVAL_REQUIRED');
  await model.voidSale({ reason_code: 'mistake', reason: 'Гость передумал' });
  assert.equal(model.state.error.message, 'REFUND_REASON_REQUIRED');
  await model.voidSale({ ...input, reason: ' аб ' });
  assert.equal(model.state.error.message, 'REASON_REQUIRED');
  // An approval for another amount does not cover this void.
  await model.requestApproval(MANAGER_PIN, 'void', { order_id: id, amount_minor: '1' });
  await model.voidSale({ ...input, fiscal_sale_issued: false });
  assert.equal(model.state.error.message, 'APPROVAL_INVALID');
  await model.requestApproval(MANAGER_PIN, 'void', voidSubject(model.state.sale));
  assert.deepEqual(edge.calls.findLast((c) => c.path === 'staff/approvals').body, {
    staff_id: edge.actor.staff_id,
    pin: MANAGER_PIN,
    action: 'void',
    subject: { order_id: id, amount_minor: '699000' },
  });
  // The sale receipt is still pending: the cashier must say whether it was punched.
  await model.voidSale(input);
  assert.equal(model.state.error.message, 'FISCAL_SALE_ANSWER_REQUIRED');
  assert.equal(edge.edge.ops.length, 0, 'nothing is sent before every answer is given');
  let journaled;
  const write = storage.setItem;
  storage.setItem = (k, v) => {
    journaled ??= JSON.parse(v).pending;
    write(k, v);
  };
  await model.voidSale({ ...input, fiscal_sale_issued: false });
  assert.equal(model.state.error, null, String(model.state.error));
  assert.equal(journaled.kind, 'void', 'saved before it is sent');
  assert.equal(journaled.key, lastOp(edge).key);
  assert.equal(lastOp(edge).path, `pos/sales/${id}/void`);
  assert.deepEqual(lastOp(edge).body, {
    expected_version: 1,
    reason_code: 'guest_changed_mind',
    reason: 'Гость передумал',
    fiscal_sale_issued: false,
    approval: { approval_id: [...edge.edge.approvals.keys()][1], token: 'c'.repeat(64) },
  });
  assert.equal(model.state.pending, null);
  assert.equal(model.state.approval, null, 'an approval is used once');
  assert.equal(model.state.order.state, 'cancelled');
  assert.equal(model.state.sale.refunds[0].kind, 'void');
  assert.equal(model.state.sale.refundable_minor, '0');
  assert.equal(model.state.sale.fiscal[0].state, 'not_required', 'never punched, never needed');
  await model.voidSale({ ...input, fiscal_sale_issued: false });
  assert.equal(model.state.error.message, 'SALE_NOT_ACTIVE');
  assert.equal(saleErrorMessage(model.state.error), 'Заказ уже отменён или возвращён полностью');
  for (const value of storage.data.values())
    assert.ok(!PIN_STORED.test(value), 'no PIN in the journal');
});

test('void after the kitchen started is refused before sending; the edge refusal ends it too', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const id = await soldAndOpened(model, edge);
  const order = edge.edge.orders.get(id);
  Object.assign(order, {
    fulfillment_state: 'in_production',
    fulfillment: { ...order.fulfillment, state: 'in_production' },
  });
  await model.openSale(id);
  await model.requestApproval(MANAGER_PIN, 'void', voidSubject(model.state.sale));
  const input = { reason_code: 'wrong_order', reason: 'Неверный заказ', fiscal_sale_issued: true };
  await model.voidSale(input);
  assert.equal(model.state.error.message, 'ORDER_IN_PRODUCTION');
  assert.equal(saleErrorMessage(model.state.error), 'Кухня уже начала - оформите возврат');
  assert.equal(edge.edge.ops.length, 0);
  // The cashier saw "На кухне", but the kitchen starts before the PIN: the edge decides.
  Object.assign(order, {
    fulfillment_state: 'accepted',
    fulfillment: { ...order.fulfillment, state: 'accepted' },
  });
  edge.edge.started.add(id);
  await model.openSale(id);
  await model.requestApproval(MANAGER_PIN, 'void', voidSubject(model.state.sale));
  await model.voidSale(input);
  assert.equal(model.state.error.code, 'ORDER_IN_PRODUCTION');
  assert.equal(edge.edge.ops.length, 1);
  assert.equal(model.state.pending, null, 'a definite refusal ends the command');
  assert.equal(model.state.approval, null);
  assert.equal(model.state.order.state, 'paid', 'the order is read again and stays paid');
  assert.equal(model.state.sale.refunds.length, 0);
});

test('refund by tender: partial amounts, per-tender and order limits, whole tenge on the terminal', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const id = await soldAndOpened(model, edge, {
    method: 'mixed',
    parts: [
      { method: 'cash', amount_minor: '199000' },
      { method: 'kaspi_terminal', amount_minor: '500000' },
    ],
    tendered_minor: '200000',
  });
  const [cash, terminal] = model.state.sale.tenders;
  const reason = { reason_code: 'quality', reason: 'Качество блюда' };
  const refund = (tenders) => model.refund({ tenders, ...reason });
  await refund([]);
  assert.equal(model.state.error.message, 'REFUND_AMOUNT_INVALID');
  await refund([{ tender_id: cash.tender_id, amount_minor: '0' }]);
  assert.equal(model.state.error.message, 'REFUND_AMOUNT_INVALID');
  await refund([{ tender_id: cash.tender_id, amount_minor: '199001' }]);
  assert.equal(model.state.error.message, 'REFUND_LIMIT', 'never more than the tender paid');
  await refund([{ tender_id: terminal.tender_id, amount_minor: '100050' }]);
  assert.equal(model.state.error.message, 'TERMINAL_AMOUNT_NOT_WHOLE');
  const parts = [
    { tender_id: cash.tender_id, amount_minor: '100000' },
    { tender_id: terminal.tender_id, amount_minor: '200000' },
  ];
  await refund(parts);
  assert.equal(model.state.error.message, 'APPROVAL_REQUIRED');
  await model.requestApproval(MANAGER_PIN, 'refund', refundSubject(id, parts));
  assert.deepEqual(edge.calls.findLast((c) => c.path === 'staff/approvals').body.subject, {
    order_id: id,
    amount_minor: '300000',
  });
  await refund(parts);
  assert.equal(model.state.error, null, String(model.state.error));
  const body = lastOp(edge).body;
  assert.equal(lastOp(edge).path, `pos/sales/${id}/refunds`);
  assert.deepEqual(Object.keys(body), [
    'refund_id',
    'tenders',
    'reason_code',
    'reason',
    'approval',
  ]);
  assert.match(body.refund_id, /^[0-9a-f-]{36}$/);
  assert.notEqual(body.refund_id, lastOp(edge).key, 'the refund id is not the command key');
  assert.deepEqual(body.tenders, parts);
  assert.equal(model.state.sale.refundable_minor, '399000');
  assert.equal(tenderRefundable(model.state.sale, cash.tender_id), 99000n);
  assert.equal(tenderRefundable(model.state.sale, terminal.tender_id), 300000n);
  assert.deepEqual(
    model.state.sale.fiscal.map((r) => [r.kind, r.state, r.amount_minor]),
    [
      ['sale', 'pending', '699000'],
      ['refund', 'pending', '300000'],
    ],
    'a refund receipt is to be punched in Webkassa',
  );
  assert.equal(model.state.approval, null);
  await refund([{ tender_id: cash.tender_id, amount_minor: '100000' }]);
  assert.equal(model.state.error.message, 'REFUND_LIMIT', 'what is left of the tender');
  // The drawer cannot pay out: a definite refusal, read the sale again, nothing pending.
  edge.edge.drawerTaken = 10_000_000n;
  const rest = [{ tender_id: cash.tender_id, amount_minor: '99000' }];
  await model.requestApproval(MANAGER_PIN, 'refund', refundSubject(id, rest));
  await refund(rest);
  assert.equal(model.state.error.code, 'DRAWER_INSUFFICIENT');
  assert.equal(saleErrorMessage(model.state.error), 'В кассе недостаточно наличных');
  assert.equal(model.state.pending, null);
  assert.equal(model.state.approval, null);
  assert.equal(model.state.sale.refunds.length, 1);
});

test('aggregator and ChocoFood money is refunded in their cabinets, never from the desk', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  await reviewed(model, edge);
  await model.sell({ method: 'chocofood', external_order_ref: 'CF-1001' });
  const sale = model.state.sale;
  model.newDraft();
  await model.openSale(sale.order_id);
  await model.refund({
    tenders: [{ tender_id: sale.tenders[0].tender_id, amount_minor: '100000' }],
    reason_code: 'quality',
    reason: 'Качество блюда',
  });
  assert.equal(model.state.error.message, 'REFUND_NOT_SUPPORTED');
  assert.equal(
    saleErrorMessage(model.state.error, { method: 'chocofood' }),
    'Возврат ChocoFood оформляется в кабинете ChocoFood',
  );
  assert.equal(edge.edge.ops.length, 0);
});

test('lost void and refund answers stay journaled and are recovered with their own key and body', async () => {
  const edge = saleEdge(),
    storage = memory(),
    sessions = memory();
  const model = await saleCashier(edge, storage, sessions);
  const id = await soldAndOpened(model, edge);
  const parts = [{ tender_id: model.state.sale.tenders[0].tender_id, amount_minor: '100000' }];
  await model.requestApproval(MANAGER_PIN, 'refund', refundSubject(id, parts));
  edge.edge.loseNextOp = true;
  await model.refund({ tenders: parts, reason_code: 'quality', reason: 'Качество блюда' });
  assert.equal(model.state.error.code, 'EDGE_UNREACHABLE');
  assert.equal(model.state.pending.kind, 'refund');
  const sent = lastOp(edge);
  const restored = new PosController(edge.api, sessions, storage, randomUUID);
  await restored.boot();
  assert.equal(edge.edge.ops.length, 1, 'boot never resends an unknown refund');
  assert.equal(restored.state.pending.kind, 'refund');
  assert.equal(restored.state.pending.key, sent.key);
  await restored.recover();
  assert.equal(restored.state.error, null, String(restored.state.error));
  assert.equal(lastOp(edge).key, sent.key, 'the same key');
  assert.deepEqual(lastOp(edge).body, sent.body, 'the same body, the same refund_id');
  assert.equal(restored.state.pending, null);
  assert.equal(restored.state.sale.refunds.length, 1, 'refunded once');
  assert.equal(restored.state.order.order_id, id, 'the selected order comes back after a restart');
  await restored.requestApproval(MANAGER_PIN, 'void', voidSubject(restored.state.sale));
  edge.edge.loseNextOp = true;
  await restored.voidSale({ reason_code: 'other', reason: 'Гость ушёл', fiscal_sale_issued: true });
  assert.equal(restored.state.pending.kind, 'void');
  const voidKey = restored.state.pending.key;
  await restored.recover();
  assert.equal(lastOp(edge).key, voidKey);
  assert.equal(restored.state.order.state, 'cancelled');
  assert.equal(restored.state.sale.refunds.length, 2);
  assert.deepEqual(
    restored.state.sale.fiscal.map((r) => [r.kind, r.state]),
    [
      ['sale', 'pending'],
      ['refund', 'pending'],
      ['refund', 'pending'],
    ],
    'a punched sale receipt is cancelled by a refund receipt',
  );
});

test('journal keeps only well-formed void, refund, receipt and close commands', async () => {
  const edge = saleEdge();
  const scope = `${edge.actor.branch_id}.${edge.actor.staff_id}.${edge.actor.terminal_id}`;
  const approval = { approval_id: randomUUID(), token: 'c'.repeat(64) };
  const order = randomUUID();
  const entry = (kind, path, body, extra = {}) => ({
    kind,
    path,
    body,
    key: randomUUID(),
    at: SAVED_AT,
    ...extra,
  });
  const voidBody = {
    expected_version: 1,
    reason_code: 'guest_changed_mind',
    reason: 'Гость передумал',
    fiscal_sale_issued: false,
    approval,
  };
  const refundBody = {
    refund_id: randomUUID(),
    tenders: [{ tender_id: randomUUID(), amount_minor: '1000' }],
    reason_code: 'quality',
    reason: 'Качество блюда',
    approval,
  };
  const closeBody = {
    expected_version: 1,
    counted_cash_minor: '100',
    reason: 'Закрытие смены',
    terminal_reported_minor: '0',
    approval,
  };
  const fiscalPath = `pos/fiscal-receipts/${randomUUID()}/record`;
  for (const [value, ok] of [
    [entry('void', `pos/sales/${order}/void`, voidBody), true],
    [entry('void', `pos/sales/${order}/void`, { ...voidBody, approval: undefined }), false],
    [entry('void', `pos/sales/${order}/void`, { ...voidBody, fiscal_sale_issued: 'no' }), false],
    [entry('void', `pos/sales/${order}/void`, { ...voidBody, reason_code: 'x' }), false],
    [entry('void', `pos/sales/${order}/refunds`, voidBody), false],
    [entry('refund', `pos/sales/${order}/refunds`, refundBody), true],
    [
      entry('refund', `pos/sales/${order}/refunds`, {
        ...refundBody,
        tenders: [refundBody.tenders[0], refundBody.tenders[0]],
      }),
      false,
    ],
    [
      entry('refund', `pos/sales/${order}/refunds`, {
        ...refundBody,
        tenders: [{ ...refundBody.tenders[0], amount_minor: '0' }],
      }),
      false,
    ],
    [entry('refund', `pos/sales/${order}/refunds`, { ...refundBody, lines: [] }), false],
    [
      entry('refund', `pos/sales/${order}/refunds`, {
        ...refundBody,
        tenders: [{ ...refundBody.tenders[0], method: 'cash' }],
      }),
      false,
    ],
    [entry('refund', `pos/sales/${order}/refunds/x`, refundBody), false],
    [entry('shift_close', `cash-shifts/${edge.shift.shift_id}/close`, closeBody), true],
    [
      entry('shift_close', `cash-shifts/${edge.shift.shift_id}/close`, {
        expected_version: 1,
        counted_cash_minor: '100',
        reason: 'Закрытие смены',
      }),
      true,
    ],
    [
      entry('shift_close', `cash-shifts/${edge.shift.shift_id}/close`, {
        ...closeBody,
        pin: MANAGER_PIN,
      }),
      false,
    ],
    // Edge 033: the final withdrawal, 0..counted, only as whole tiyn.
    ...[
      ['100', true],
      ['0', true],
      ['101', false],
      ['-1', false],
      ['1.5', false],
    ].map(([final_withdrawal_minor, ok]) => [
      entry('shift_close', `cash-shifts/${edge.shift.shift_id}/close`, {
        ...closeBody,
        final_withdrawal_minor,
      }),
      ok,
    ]),
    [
      entry('shift_close', `cash-shifts/${edge.shift.shift_id}/close`, {
        ...closeBody,
        terminal_reported_minor: '-1',
      }),
      false,
    ],
    [
      entry('shift_close', `cash-shifts/${edge.shift.shift_id}/close`, {
        ...closeBody,
        approval: { approval_id: 'x', token: 't' },
      }),
      false,
    ],
    [
      entry(
        'fiscal_record',
        fiscalPath,
        { expected_version: 2, receipt_number: 'TEST-WK-2', approval },
        { subject: order },
      ),
      true,
    ],
    [
      entry(
        'fiscal_record',
        fiscalPath,
        { expected_version: 2, receipt_number: 'TEST-WK-2', pin: MANAGER_PIN },
        { subject: order },
      ),
      false,
    ],
    [entry('fiscal_record', fiscalPath, { expected_version: 2 }, { subject: order }), false],
  ]) {
    const storage = memory();
    const body = JSON.parse(JSON.stringify(value));
    const raw = JSON.stringify({
      version: 1,
      scope,
      draft: null,
      pending: body,
      known: [],
      selected: null,
    });
    desktopKeeps(scope, raw, ok, JSON.stringify(value));
    storage.setItem(`pickchick.pos.journal.v1.${scope}`, raw);
    const model = await saleCashier(edge, storage);
    assert.equal(model.state.storageBlocked, !ok, JSON.stringify(value));
    if (ok) assert.equal(model.state.pending.kind, value.kind);
    else assert.equal(model.state.error.message, 'STORAGE_DAMAGED');
  }
});

test('Webkassa tab: pending receipts of this shift, numbers recorded later, a correction needs a PIN', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  await reviewed(model, edge);
  await model.sell({ method: 'cash', tendered_minor: '700000' });
  model.newDraft();
  await reviewed(model, edge);
  await model.sell({ method: 'kaspi_manual' });
  model.newDraft();
  await model.refreshFiscal();
  assert.equal(
    edge.calls.findLast((c) => c.path.startsWith('pos/fiscal-receipts/pending')).path,
    `pos/fiscal-receipts/pending?shift_id=${edge.shift.shift_id}`,
  );
  assert.equal(model.state.fiscal.scope, 'shift');
  assert.deepEqual(
    model.state.fiscal.receipts.map((r) => [r.display_number, r.kind, r.methods]),
    [
      ['27', 'sale', ['cash']],
      ['28', 'sale', ['kaspi_manual']],
    ],
  );
  await model.refreshFiscal('all');
  assert.equal(
    edge.calls.findLast((c) => c.path.startsWith('pos/fiscal-receipts/pending')).path,
    'pos/fiscal-receipts/pending',
    'every shift: no query',
  );
  const [first] = model.state.fiscal.receipts;
  await model.recordFiscal({ ...first, state: 'pending' }, '\u0007');
  assert.equal(model.state.error.message, 'RECEIPT_NUMBER_INVALID');
  await model.recordFiscal({ ...first, state: 'pending' }, ' TEST-WK-7 ');
  assert.equal(model.state.error, null, String(model.state.error));
  assert.deepEqual(lastOp(edge).body, { expected_version: 1, receipt_number: 'TEST-WK-7' });
  assert.deepEqual(
    model.state.fiscal.receipts.map((r) => r.display_number),
    ['28'],
    'the list is read again',
  );
  // A wrong number already recorded: corrected from the order card with fiscal_correct.
  await model.openSale(first.order_id);
  const receipt = { ...model.state.sale.fiscal[0], order_id: first.order_id };
  assert.deepEqual(
    [receipt.state, receipt.receipt_number, receipt.version],
    ['recorded', 'TEST-WK-7', 2],
  );
  await model.recordFiscal(receipt, 'TEST-WK-7');
  assert.equal(model.state.error.message, 'RECEIPT_NUMBER_SAME');
  await model.recordFiscal(receipt, 'TEST-WK-8');
  assert.equal(model.state.error.message, 'APPROVAL_REQUIRED');
  await model.requestApproval(MANAGER_PIN, 'fiscal_correct', fiscalSubject(receipt));
  await model.recordFiscal(receipt, 'TEST-WK-8');
  assert.equal(model.state.error, null, String(model.state.error));
  assert.deepEqual(lastOp(edge).body, {
    expected_version: 2,
    receipt_number: 'TEST-WK-8',
    approval: { approval_id: [...edge.edge.approvals.keys()].at(-1), token: 'c'.repeat(64) },
  });
  assert.deepEqual(
    [model.state.sale.fiscal[0].receipt_number, model.state.sale.fiscal[0].version],
    ['TEST-WK-8', 3],
  );
  assert.equal(model.state.approval, null);
  // A stale version: the edge refuses (CONFLICT), the command ends, the sale is read again.
  await model.requestApproval(MANAGER_PIN, 'fiscal_correct', fiscalSubject(receipt));
  await model.recordFiscal(receipt, 'TEST-WK-9');
  assert.equal(model.state.error.code, 'CONFLICT');
  assert.equal(model.state.pending, null);
  assert.equal(model.state.sale.fiscal[0].receipt_number, 'TEST-WK-8');
});

test('X report, closing a sales shift with the Kaspi total and a PIN for pending receipts, then Z', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  await reviewed(model, edge);
  await model.sell({ method: 'cash', tendered_minor: '700000' });
  model.newDraft();
  await reviewed(model, edge);
  await model.sell({ method: 'kaspi_terminal' });
  model.newDraft();
  await model.xReport();
  const x = model.state.shiftReport;
  assert.equal(x.kind, 'x');
  assert.equal(x.cash_sales_minor, '699000');
  assert.equal(x.expected_cash_minor, '1199000', 'opening 5 000 + cash sales 6 990');
  assert.deepEqual(
    x.methods.map((m) => [m.method, m.sales_minor]),
    [
      ['cash', '699000'],
      ['kaspi_terminal', '699000'],
    ],
  );
  // A report that does not add up is never shown or printed.
  edge.edge.reportOverride = { ...x, expected_cash_minor: '1' };
  await model.xReport();
  assert.equal(model.state.error.message, 'INVALID_RESPONSE');
  assert.equal(model.state.shiftReport, x);
  edge.edge.reportOverride = null;
  assert.throws(() => parseReport({ ...x, kind: 'z' }), /INVALID_RESPONSE/, 'Z of an open shift');
  const shiftId = edge.shift.shift_id;
  const input = {
    counted_cash_minor: '1199000',
    terminal_reported_minor: '699000',
    reason: 'Закрытие смены',
  };
  await model.closeSaleShift(shiftId, input);
  assert.equal(model.state.error.message, 'FISCAL_PENDING');
  assert.equal(saleErrorMessage(model.state.error), 'Есть неоформленные чеки Webkassa');
  assert.equal(edge.edge.ops.length, 0);
  const pending = await model.pendingForClose(shiftId);
  assert.equal(pending.length, 2);
  await model.requestApproval(
    MANAGER_PIN,
    'shift_close_pending_fiscal',
    closeSubject(shiftId, pending),
  );
  assert.deepEqual(edge.calls.findLast((c) => c.path === 'staff/approvals').body.subject, {
    shift_id: shiftId,
    amount_minor: '1398000',
  });
  await model.closeSaleShift(shiftId, input);
  assert.equal(model.state.error, null, String(model.state.error));
  assert.equal(lastOp(edge).path, `cash-shifts/${shiftId}/close`);
  assert.deepEqual(lastOp(edge).body, {
    expected_version: 1,
    counted_cash_minor: '1199000',
    reason: 'Закрытие смены',
    terminal_reported_minor: '699000',
    approval: { approval_id: [...edge.edge.approvals.keys()].at(-1), token: 'c'.repeat(64) },
  });
  assert.equal(model.state.pending, null);
  assert.equal(model.state.approval, null);
  assert.equal(model.state.shift, null, 'no open shift on this desk any more');
  await model.zReport(shiftId);
  const z = model.state.zReport;
  assert.deepEqual(
    [z.kind, z.state, z.counted_cash_minor, z.discrepancy_minor, z.terminal_discrepancy_minor],
    ['z', 'closed', '1199000', '0', '0'],
  );
  assert.equal(z.fiscal.pending, 2);
});

test('closing approval is bound to what is pending; without receipts no approval is sent', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  await reviewed(model, edge);
  await model.sell({ method: 'cash', tendered_minor: '700000' });
  model.newDraft();
  await reviewed(model, edge);
  await model.sell({ method: 'kaspi_manual' });
  model.newDraft();
  const shiftId = edge.shift.shift_id;
  const pending = await model.pendingForClose(shiftId);
  assert.equal(pending.length, 2);
  await model.requestApproval(
    MANAGER_PIN,
    'shift_close_pending_fiscal',
    closeSubject(shiftId, pending),
  );
  // Another desk records one of the numbers after the PIN: the approval names a sum now gone.
  const recordOnEdge = (receipt) =>
    Object.assign(edge.edge.sales.get(receipt.order_id).fiscal[0], {
      state: 'recorded',
      receipt_number: 'TEST-WK-' + receipt.display_number,
      version: 2,
    });
  recordOnEdge(pending[0]);
  const input = { counted_cash_minor: '1199000', reason: 'Закрытие смены' };
  await model.closeSaleShift(shiftId, input);
  assert.equal(model.state.error.message, 'APPROVAL_INVALID');
  assert.equal(edge.edge.ops.length, 0);
  recordOnEdge(pending[1]);
  await model.closeSaleShift(shiftId, input);
  assert.equal(model.state.error, null, String(model.state.error));
  assert.deepEqual(
    lastOp(edge).body,
    { expected_version: 1, counted_cash_minor: '1199000', reason: 'Закрытие смены' },
    'nothing pending: no approval and no terminal total were sent',
  );
});

// ---- Paid-mode screens (apps/pos/src/v2/sale-view.js): DOM-free template values -------------

function screens(model) {
  const said = [];
  let nexts = 0;
  const view = new SaleView(model, {
    onChange: () => {},
    guard:
      (fn) =>
      async (...args) => {
        if (model.state.busy || model.state.pending) return;
        await fn(...args);
      },
    say: (text) => said.push(text),
    pinLength: 4,
    next: () => {
      nexts++;
      model.newDraft();
      view.reset();
    },
  });
  return { view, said, nexts: () => nexts };
}
const legacyValues = { totalLabel: '6 990 ₸', interactionBusy: false };
const tap = async (keys, labels) => {
  for (const label of labels) await keys.find((k) => k.label === label).tap();
};
const texts = (value, out = []) => {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) texts(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) texts(v, out);
  return out;
};

test('screens: the unpaid cashier renders none of the paid-mode blocks', async () => {
  const f = fixture();
  const api = async (path, auth, options) => {
    if (path === 'pos/config') throw new ApiError('NOT_FOUND', 404);
    return f.api(path, auth, options);
  };
  const model = new PosController(api, memory(), memory(), randomUUID);
  await model.login(JSON.stringify(f.credential));
  const { view } = screens(model);
  view.setState({ screen: 'pay', method: 'cash', approvalOpen: true });
  assert.deepEqual(view.templateValues(legacyValues), {
    saleChannelBar: false,
    saleRefShown: false,
    isSaleReview: false,
    isSalePay: false,
    isSaleDone: false,
    saleApprovalOpen: false,
    saleEntryOpen: false,
  });
});

test('screens: order screen never preselects the service mode and names what is missing', async () => {
  const config = posConfigFor();
  config.channels.find((c) => c.code === 'glovo').enabled = false;
  const edge = saleEdge({ config });
  const model = await saleCashier(edge);
  const { view, said } = screens(model);
  // What the app renders: the order screen values win over the closed overlays.
  let order = view.templateValues(legacyValues);
  assert.equal(order.saleChannelBar, true);
  assert.equal(order.isSalePay, false);
  assert.equal(order.payBtnLabel, 'К ОПЛАТЕ');
  assert.deepEqual(
    order.saleChannels.map((c) => c.label),
    ['ЗАЛ', 'ЯНДЕКС ЕДА'],
    'a switched-off channel is not shown',
  );
  model.quantity(edge.item.variant_id, 1);
  order = view.orderValues(legacyValues);
  assert.equal(order.payBtnLabel, 'Выберите: в зале или с собой');
  assert.equal(order.payBtnBg, 'var(--n300)');
  assert.deepEqual(
    order.modeOpts.map((o) => o.bg),
    ['#fff', '#fff'],
    'neither option looks chosen',
  );
  await order.toPay();
  assert.deepEqual(said, ['Выберите: в зале или с собой']);
  assert.equal(edge.calls.filter((c) => c.path === 'checkout/quotes').length, 0);
  await order.modeOpts[1].pick();
  order = view.orderValues(legacyValues);
  assert.equal(model.state.draft.service_mode, 'dine_in');
  assert.equal(order.modeOpts[1].bg, 'var(--blue)');
  assert.equal(order.payBtnLabel, 'К ОПЛАТЕ · 6 990 ₸');
  assert.equal(order.payBtnBg, undefined, 'the designer colours of an active button stay');
  await order.saleChannels[1].pick();
  order = view.orderValues(legacyValues);
  assert.equal(order.saleRefShown, true);
  assert.equal(order.saleRefTitle, 'Номер заказа Яндекс Еды*');
  assert.equal(order.payBtnLabel, 'Введите номер заказа агрегатора');
  assert.equal(order.modeOpts[0].bg, 'var(--blue)', 'aggregator orders are takeaway');
  assert.equal(order.modeOpts[0].note, 'доставка');
  await order.toPay();
  assert.equal(view.values().saleEntryOpen, true, 'the number is asked first');
  assert.equal(view.values().saleEntryTitle, 'Номер заказа Яндекс Еды');
});

test('screens: payment tiles follow pos/config; an aggregator order has one tile', async () => {
  const config = posConfigFor();
  config.methods.find((m) => m.code === 'kaspi_manual').enabled = false;
  const edge = saleEdge({ config });
  const model = await saleCashier(edge);
  const { view } = screens(model);
  await reviewed(model, edge);
  view.setState({ screen: 'pay' });
  assert.deepEqual(
    view.values().saleTiles.map((t) => t.label),
    ['НАЛИЧНЫЕ', 'KASPI ТЕРМИНАЛ', 'СМЕШАННАЯ', 'CHOCOFOOD', 'ПИТАНИЕ СОТРУДНИКА', 'МАРКЕТИНГ'],
  );
  model.state.posConfig.methods.find((m) => m.code === 'kaspi_terminal').allow_in_mix = false;
  assert.ok(!view.values().saleTiles.some((t) => t.label === 'СМЕШАННАЯ'), 'needs two methods');
  model.newDraft();
  model.quantity(edge.item.variant_id, 1);
  model.setChannel('glovo');
  model.setExternalOrderRef('GL-77');
  await model.calculate();
  model.confirmReview();
  view.setState({ screen: 'pay', method: 'aggregator' });
  const values = view.values();
  assert.deepEqual(
    values.saleTiles.map((t) => t.label),
    ['ОПЛАЧЕНО АГРЕГАТОРОМ'],
  );
  assert.equal(values.saleReviewType, 'ДОСТАВКА · GLOVO №GL-77');
  assert.equal(
    values.saleAggregatorNote,
    'Заказ оплачен в Glovo №GL-77 - деньги придут от агрегатора.',
  );
  assert.equal(values.salePayLabel, 'Провести заказ Glovo');
  // A new quote under the open payment screen goes back to "Повторите заказ гостю".
  await model.calculate();
  assert.equal(model.reviewed, false);
  assert.equal(view.values().isSalePay, false);
  assert.equal(view.values().isSaleReview, true);
});

test('screens: cash from the keypad with change, then the done screen with number and Webkassa', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const { view, nexts } = screens(model);
  model.quantity(edge.item.variant_id, 1);
  await view.orderValues(legacyValues).modeOpts[0].pick();
  await view.orderValues(legacyValues).toPay();
  let values = view.values();
  assert.equal(values.isSaleReview, true);
  assert.equal(values.saleReviewType, 'С СОБОЙ');
  assert.deepEqual(
    values.saleReviewLines.map((l) => [l.qty, l.name, l.total]),
    [['1 ×', 'Комбо на двоих', '6 990 ₸']],
  );
  assert.equal(values.saleReviewTotal, '6 990 ₸');
  await values.saleReviewConfirm();
  values = view.values();
  assert.equal(values.isSalePay, true);
  assert.equal(values.salePanelNone, true);
  await values.saleTiles[0].pick();
  values = view.values();
  assert.equal(values.salePayDisabled, 'true');
  await tap(values.saleCashKeys, ['1', '0', '0', '0', '0']);
  values = view.values();
  assert.equal(values.saleCashLabel, '10 000 ₸');
  assert.equal(values.saleChangeTitle, 'Сдача');
  assert.equal(values.saleChangeLabel, '3 010 ₸');
  assert.equal(values.salePayLabel, 'Принять 10 000 ₸ · сдача 3 010 ₸');
  await values.saleCashQuick.find((q) => q.label === 'Без сдачи').tap();
  assert.equal(view.values().saleCashLabel, '6 990 ₸');
  await view
    .values()
    .saleCashQuick.find((q) => q.label === '10 000 ₸')
    .tap();
  await view.values().salePayConfirm();
  assert.deepEqual(posted(edge)[0].tenders, [{ method: 'cash', amount_minor: '699000' }]);
  assert.equal(posted(edge)[0].cash_tendered_minor, '1000000');
  values = view.values();
  assert.equal(values.isSaleDone, true);
  assert.equal(values.isSalePay, false);
  assert.equal(values.saleDoneNo, '27');
  assert.equal(values.saleDonePickup, 'Забрать на выдаче');
  assert.equal(values.saleDoneMethod, 'Наличные');
  assert.equal(values.saleDoneChange, 'Сдача 3 010 ₸');
  assert.equal(values.saleFiscalPending, true);
  await values.saleReceiptSave();
  assert.equal(view.values().saleEntryTitle, 'Номер чека Webkassa', 'an empty number is asked');
  await tap(view.values().saleEntryKeys, ['T', 'E', 'S', 'T', '-', 'W', 'K', '-', '1']);
  await view.values().saleEntrySave();
  await view.values().saleReceiptSave();
  values = view.values();
  assert.equal(values.saleFiscalPending, false);
  assert.equal(values.saleFiscalNote, 'Чек Webkassa №TEST-WK-1 сохранён');
  await values.saleNext();
  assert.equal(nexts(), 1);
  assert.equal(view.values().isSaleDone, false);
  assert.equal(model.state.sale, null);
});

test('screens: Kaspi terminal instructions, declined terminal, and Webkassa later', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const { view, said } = screens(model);
  await reviewed(model, edge);
  view.setState({ screen: 'pay' });
  await view
    .values()
    .saleTiles.find((t) => t.label === 'KASPI ТЕРМИНАЛ')
    .pick();
  let values = view.values();
  assert.deepEqual(values.saleTerminalSteps, [
    '1. Введите на терминале Kaspi 6 990 ₸.',
    '2. Дождитесь на терминале «Оплата прошла».',
    '3. Только после этого нажмите «Оплата на терминале прошла».',
  ]);
  assert.equal(values.salePayLabel, 'Оплата на терминале прошла');
  await values.saleTerminalDecline();
  assert.equal(view.values().salePanelNone, true);
  assert.match(said.at(-1), /Оплата не прошла/);
  assert.equal(edge.edge.posts.length, 0);
  await view
    .values()
    .saleTiles.find((t) => t.label === 'KASPI ТЕРМИНАЛ')
    .pick();
  await view.values().salePayConfirm();
  values = view.values();
  assert.equal(values.saleDoneMethod, 'Kaspi терминал');
  assert.equal(values.saleDoneChange, false);
  await values.saleReceiptLater();
  assert.equal(view.values().saleFiscalNote, 'Номер чека Webkassa нужно внести до закрытия смены');
});

test('screens: mixed payment parts, staff meal with the PIN modal, aggregator number entry', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const { view } = screens(model);
  await reviewed(model, edge);
  view.setState({ screen: 'pay' });
  await view
    .values()
    .saleTiles.find((t) => t.label === 'СМЕШАННАЯ')
    .pick();
  let values = view.values();
  assert.deepEqual(
    values.saleMixParts.map((p) => p.methods.find((m) => m.pressed === 'true').label),
    ['Наличные', 'Kaspi терминал'],
  );
  assert.equal(values.salePayDisabled, 'true');
  await tap(values.saleMixKeys, ['1', '9', '9', '0']);
  values = view.values();
  assert.deepEqual(
    values.saleMixParts.map((p) => p.amount),
    ['1 990 ₸', '5 000 ₸'],
  );
  assert.equal(values.saleMixRestTitle, 'Сдача');
  await values.saleMixCashPick();
  await tap(view.values().saleMixKeys, ['2', '0', '0', '0']);
  values = view.values();
  assert.equal(values.saleMixCashLabel, '2 000 ₸');
  assert.equal(values.saleMixRestLabel, '10 ₸');
  // Choosing cash for the second part moves the first part to the other method.
  await values.saleMixParts[1].methods.find((m) => m.label === 'Наличные').pick();
  assert.deepEqual(view.state.mix, ['kaspi_terminal', 'cash']);
  await view
    .values()
    .saleMixParts[1].methods.find((m) => m.label === 'Kaspi терминал')
    .pick();
  await view
    .values()
    .saleMixParts[0].methods.find((m) => m.label === 'Наличные')
    .pick();
  await view.values().saleMixCashPick();
  await tap(view.values().saleMixKeys, ['2', '0', '0', '0']);
  await view.values().salePayConfirm();
  assert.deepEqual(posted(edge)[0], {
    quote_id: model.state.order.quote_id,
    service_mode_confirmed: true,
    order_repeated: true,
    tenders: [
      { method: 'cash', amount_minor: '199000' },
      { method: 'kaspi_terminal', amount_minor: '500000' },
    ],
    cash_tendered_minor: '200000',
  });
  assert.equal(view.values().saleDoneMethod, 'Наличные 1 990 ₸ + Kaspi терминал 5 000 ₸');
  await view.values().saleNext();

  await reviewed(model, edge);
  view.setState({ screen: 'pay' });
  await view
    .values()
    .saleTiles.find((t) => t.label === 'ПИТАНИЕ СОТРУДНИКА')
    .pick();
  values = view.values();
  assert.equal(values.saleFreeTextTitle, 'Кому*');
  await values.saleFreeTextPick();
  await tap(view.values().saleEntryKeys, ['А', 'Й', 'Г', 'Е', 'Р', 'И', 'М']);
  assert.equal(view.values().saleEntryShown, 'Айгерим');
  await view.values().saleEntrySave();
  assert.equal(view.state.beneficiary, 'Айгерим');
  await view.values().saleApprovalPick();
  values = view.values();
  assert.equal(values.saleApprovalOpen, true);
  assert.equal(values.saleApprovalSub, 'Питание сотрудника · 6 990 ₸');
  await tap(values.saleApprovalKeys, ['1', '1', '1', '1']);
  assert.equal(view.values().saleApprovalError, 'Неверный PIN или нет прав начальника смены');
  assert.equal(view.state.approvalPin, '', 'a typed PIN is never kept');
  await tap(view.values().saleApprovalKeys, MANAGER_PIN.split(''));
  values = view.values();
  assert.equal(values.saleApprovalOpen, false);
  assert.equal(values.saleApprovalLabel, 'Подтвердил: Тестовый начальник');
  assert.equal(values.salePayDisabled, false);
  await values.salePayConfirm();
  assert.equal(posted(edge)[1].beneficiary, 'Айгерим');
  assert.equal(view.values().saleDoneTitle, 'Заказ без выручки передан на кухню');
  assert.equal(view.values().saleFiscalNote, 'Чек Webkassa для этого способа оплаты не нужен');
  await view.values().saleNext();

  model.quantity(edge.item.variant_id, 1);
  await view.orderValues(legacyValues).saleChannels[1].pick();
  await view.orderValues(legacyValues).saleRefPick();
  await tap(view.values().saleEntryKeys, ['Y', 'A']);
  await view.values().saleEntrySave();
  assert.equal(model.state.saleDraft.externalOrderRef, '', 'two characters are not a number');
  await tap(view.values().saleEntryKeys, ['-', '1', '2', '3']);
  await view.values().saleEntrySave();
  assert.equal(model.state.saleDraft.externalOrderRef, 'YA-123');
  await view.orderValues(legacyValues).toPay();
  values = view.values();
  assert.equal(values.saleReviewType, 'ДОСТАВКА · ЯНДЕКС ЕДА №YA-123');
  await values.saleReviewConfirm();
  assert.equal(view.state.method, 'aggregator', 'the only method is preselected');
  await view.values().salePayConfirm();
  assert.equal(view.values().saleDonePickup, 'Выдача доставки · Яндекс Еда №YA-123');
});

test('screens: every paid-mode text is Russian copy with the plain hyphen only', async () => {
  const edge = saleEdge({ price: '699050' });
  const model = await saleCashier(edge);
  const { view } = screens(model);
  const seen = [...texts(view.orderValues(legacyValues))];
  await reviewed(model, edge);
  for (const method of [
    'cash',
    'kaspi_terminal',
    'kaspi_manual',
    'mixed',
    'chocofood',
    'staff_meal',
    'marketing',
  ]) {
    view.setState({ screen: 'pay' });
    view.pick(method);
    seen.push(...texts(view.values()), view.missing());
    view.setState({ approvalOpen: true, entry: { purpose: 'reason', value: '' } });
    seen.push(...texts(view.values()));
    view.setState({ approvalOpen: false, entry: null });
  }
  for (const text of seen) assert.ok(!/[\u2013\u2014]/.test(text), text);
  assert.ok(seen.includes('На терминале - только целые тенге. Выберите другой способ.'));
});

// ---- Part B screens (apps/pos/src/v2/ops-view.js): DOM-free template values ----------------

function opsScreens(model, options = {}) {
  const base = screens(model);
  const tabs = [];
  let ended = 0;
  const ops = new OpsView(model, base.view, {
    onChange: () => {},
    guard:
      (fn) =>
      async (...args) => {
        if (model.state.busy || model.state.pending) return;
        await fn(...args);
      },
    say: (text) => base.said.push(text),
    setTab: (tab) => tabs.push(tab),
    pinCredential:
      options.pinCredential ??
      (async () => {
        throw new Error('Неверный PIN или нет доступа к рабочему месту');
      }),
    logoutCredential: async () => {},
    endSession: () => ended++,
    printer: options.printer,
    terminalLabel: 'Тестовая точка',
  });
  return { ...base, ops, tabs, ended: () => ended };
}
const legacyShift = {
  ...legacyValues,
  shiftOrders: 137,
  drawerLabel: '5 000 ₸',
  cashLog: [{ time: '09:00', what: 'Начальный остаток', sum: '5 000 ₸', fg: 'var(--green)' }],
  navItems: [{ label: 'ЗАКАЗ' }],
};
const pinTap = (view, pin) => tap(view.values().saleApprovalKeys, pin.split(''));

test('screens: part B renders nothing for the unpaid cashier', async () => {
  const f = fixture();
  const api = async (path, auth, options) => {
    if (path === 'pos/config') throw new ApiError('NOT_FOUND', 404);
    return f.api(path, auth, options);
  };
  const model = new PosController(api, memory(), memory(), randomUUID);
  await model.login(JSON.stringify(f.credential));
  const { ops } = opsScreens(model);
  ops.setState({ card: { mode: 'view' }, report: 'x', close: { step: 1 } });
  assert.deepEqual(ops.templateValues(legacyShift, 'fiscal'), {
    isFiscalTab: false,
    isOpsCard: false,
    isOpsReport: false,
    isOpsClose: false,
  });
});

test('screens: paid order card - void with a reason, the Webkassa answer and the PIN modal', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const { view, ops, said } = opsScreens(model);
  await reviewed(model, edge);
  await model.sell({ method: 'cash', tendered_minor: '700000' });
  const id = model.state.sale.order_id;
  model.newDraft();
  await ops.openCard(id);
  let values = ops.templateValues(legacyShift, 'orders');
  assert.equal(values.isOpsCard, true);
  assert.equal(values.opsCardTitle, 'Заказ №27');
  assert.equal(values.opsCardStatus, 'На кухне · оплачен · в зале');
  assert.equal(values.opsCardPickup, 'Забрать на выдаче');
  assert.deepEqual(
    values.opsCardReceipts.map((r) => [r.text, r.action]),
    [['Чек продажи · 6 990 ₸ · не оформлен', 'Внести номер']],
  );
  assert.equal(values.opsCardCanVoid, true);
  assert.equal(values.opsCardCanRefund, true);
  await values.opsCardVoidPick();
  values = ops.templateValues(legacyShift, 'orders');
  assert.equal(values.opsCardVoid, true);
  assert.equal(values.opsConfirmDisabled, 'true');
  await values.opsConfirm();
  assert.equal(said.at(-1), 'Выберите причину');
  await values.opsReasons.find((r) => r.label === 'Гость передумал').pick();
  values = ops.templateValues(legacyShift, 'orders');
  assert.equal(values.opsReasonValue, 'Гость передумал', 'the reason text starts from the chip');
  await values.opsConfirm();
  assert.equal(said.at(-1), 'Ответьте: чек продажи уже пробит в Webkassa?');
  await values.opsVoidAnswers.find((a) => a.label === 'Чек продажи не пробит').pick();
  values = ops.templateValues(legacyShift, 'orders');
  assert.equal(values.opsConfirmLabel, 'Отменить заказ · PIN начальника смены');
  await values.opsConfirm();
  let modal = view.values();
  assert.equal(modal.saleApprovalOpen, true);
  assert.equal(modal.saleApprovalSub, 'Отмена заказа №27 · 6 990 ₸');
  await pinTap(view, '1111');
  assert.equal(view.values().saleApprovalError, 'Неверный PIN или нет прав начальника смены');
  assert.equal(edge.edge.ops.length, 0);
  await pinTap(view, MANAGER_PIN);
  assert.equal(view.values().saleApprovalOpen, false);
  values = ops.templateValues(legacyShift, 'orders');
  assert.equal(values.opsCardView, true);
  assert.match(values.opsCardStatus, /^Отменён/);
  assert.equal(values.opsCardRefunds.length, 1);
  assert.match(values.opsCardRefunds[0].text, /^Отмена · \d\d:\d\d · Гость передумал$/);
  assert.equal(values.opsCardRefunds[0].sum, '-6 990 ₸');
  assert.equal(values.opsCardCanVoid, false);
  assert.equal(values.opsCardCanRefund, false);
  assert.equal(values.opsCardNote, 'Заказ отменён.');
  assert.deepEqual(lastOp(edge).body.fiscal_sale_issued, false);
  assert.ok(said.includes('Заказ отменён'));
  await values.opsCardClose();
  assert.equal(ops.templateValues(legacyShift, 'orders').isOpsCard, false);
  assert.equal(model.state.order, null, 'the cart is editable again');
});

test('screens: refund by tender with the keypad and "Всё"; the desk never refunds an aggregator', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const { view, ops, said } = opsScreens(model);
  await reviewed(model, edge);
  await model.sell({
    method: 'mixed',
    parts: [
      { method: 'cash', amount_minor: '199000' },
      { method: 'kaspi_terminal', amount_minor: '500000' },
    ],
    tendered_minor: '200000',
  });
  const id = model.state.sale.order_id;
  model.newDraft();
  await ops.openCard(id);
  await ops.templateValues(legacyShift, 'orders').opsCardRefundPick();
  let values = ops.templateValues(legacyShift, 'orders');
  assert.deepEqual(
    values.opsRefundTenders.map((t) => [t.name, t.left, t.amount, t.note]),
    [
      ['Наличные', 'можно вернуть 1 990 ₸', '-', 'Выдайте наличные из ящика кассы.'],
      [
        'Kaspi терминал',
        'можно вернуть 5 000 ₸',
        '-',
        'Сначала проведите возврат на терминале Kaspi, затем подтвердите.',
      ],
    ],
  );
  assert.equal(values.opsConfirmLabel, 'Введите сумму возврата');
  await tap(values.opsRefundKeys, ['1', '0', '0', '0']);
  await ops.templateValues(legacyShift, 'orders').opsRefundTenders[1].all();
  await ops
    .templateValues(legacyShift, 'orders')
    .opsReasons.find((r) => r.label === 'Качество блюда')
    .pick();
  values = ops.templateValues(legacyShift, 'orders');
  assert.deepEqual(
    values.opsRefundTenders.map((t) => t.amount),
    ['1 000 ₸', '5 000 ₸'],
  );
  assert.equal(values.opsRefundSum, '6 000 ₸');
  assert.equal(values.opsConfirmLabel, 'Вернуть 6 000 ₸ · PIN начальника смены');
  await values.opsConfirm();
  assert.equal(view.values().saleApprovalSub, 'Возврат по заказу №27 · 6 000 ₸');
  await pinTap(view, MANAGER_PIN);
  assert.deepEqual(lastOp(edge).body.tenders, [
    { tender_id: model.state.sale.tenders[0].tender_id, amount_minor: '100000' },
    { tender_id: model.state.sale.tenders[1].tender_id, amount_minor: '500000' },
  ]);
  values = ops.templateValues(legacyShift, 'orders');
  assert.equal(values.opsCardView, true);
  assert.ok(said.includes('Возврат проведён. Пробейте чек возврата в Webkassa.'));
  assert.deepEqual(
    values.opsCardReceipts.map((r) => r.text),
    ['Чек продажи · 6 990 ₸ · не оформлен', 'Чек возврата · 6 000 ₸ · не оформлен'],
  );
  assert.equal(values.opsCardTenders[0].left, 'доступно к возврату 990 ₸');
  await values.opsCardClose();
  // Aggregator money goes back in the aggregator cabinet: no refund screen at the desk.
  model.quantity(edge.item.variant_id, 1);
  model.setChannel('yandex_eda');
  model.setExternalOrderRef('YA-77');
  await model.calculate();
  model.confirmReview();
  await model.sell({ method: 'aggregator' });
  const aggregator = model.state.sale.order_id;
  model.newDraft();
  await ops.openCard(aggregator);
  values = ops.templateValues(legacyShift, 'orders');
  assert.equal(values.opsCardCanRefund, false);
  assert.equal(values.opsCardCanVoid, true, 'an aggregator order is voided before the kitchen');
  ops.startRefund();
  assert.equal(said.at(-1), 'Возврат агрегатора оформляется в кабинете агрегатора');
});

test('screens: Webkassa tab lists pending receipts, records numbers, a correction asks the PIN', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const { view, ops, said, tabs } = opsScreens(model);
  for (const payment of [
    { method: 'cash', tendered_minor: '700000' },
    { method: 'kaspi_manual' },
  ]) {
    await reviewed(model, edge);
    await model.sell(payment);
    model.newDraft();
  }
  let values = ops.templateValues(legacyShift, 'order');
  const nav = values.navItems.at(-1);
  assert.deepEqual([nav.label, nav.badge], ['ЧЕКИ WEBKASSA', '2']);
  assert.equal(values.isFiscalTab, false);
  await nav.go();
  assert.deepEqual(tabs, ['fiscal']);
  values = ops.templateValues(legacyShift, 'fiscal');
  assert.equal(values.isFiscalTab, true);
  assert.equal(values.opsFiscalTitle, 'Не оформлено: 2 на 13 980 ₸');
  assert.match(values.opsFiscalSub, /^Эта смена · обновлено в \d\d:\d\d$/);
  assert.deepEqual(
    values.opsFiscalRows.map((r) => [r.no, r.kind, r.methods, r.sum]),
    [
      ['№27', 'Продажа', 'Наличные', '6 990 ₸'],
      ['№28', 'Продажа', 'Kaspi вручную', '6 990 ₸'],
    ],
  );
  await values.opsFiscalRows[0].record();
  assert.equal(view.values().saleEntryTitle, 'Номер чека Webkassa');
  await view.values().saleEntrySave();
  assert.equal(said.at(-1), 'Номер чека Webkassa - от 1 до 40 символов', 'an empty number');
  await tap(view.values().saleEntryKeys, ['T', 'E', 'S', 'T', '-', 'W', 'K', '-', '5']);
  await view.values().saleEntrySave();
  assert.equal(said.at(-1), 'Чек заказа №27 оформлен');
  values = ops.templateValues(legacyShift, 'fiscal');
  assert.equal(values.opsFiscalTitle, 'Не оформлено: 1 на 6 990 ₸');
  assert.equal(values.navItems.at(-1).badge, '1');
  await values.opsFiscalScopes.find((c) => c.label === 'Все смены').pick();
  assert.equal(
    edge.calls.findLast((c) => c.path.startsWith('pos/fiscal-receipts/pending')).path,
    'pos/fiscal-receipts/pending',
  );
  assert.match(ops.templateValues(legacyShift, 'fiscal').opsFiscalSub, /^Все смены точки/);
  // A wrong number already recorded: from the order card, a new number and the manager's PIN.
  await ops.openCard([...edge.edge.sales.keys()][0]);
  values = ops.templateValues(legacyShift, 'fiscal');
  assert.deepEqual(
    values.opsCardReceipts.map((r) => [r.text, r.action]),
    [['Чек продажи · 6 990 ₸ · №TEST-WK-5', 'Исправить']],
  );
  await values.opsCardReceipts[0].tap();
  await tap(view.values().saleEntryKeys, ['T', 'E', 'S', 'T', '-', 'W', 'K', '-', '5']);
  await view.values().saleEntrySave();
  assert.equal(said.at(-1), 'Это тот же номер чека');
  await ops.templateValues(legacyShift, 'fiscal').opsCardReceipts[0].tap();
  await tap(view.values().saleEntryKeys, ['T', 'E', 'S', 'T', '-', 'W', 'K', '-', '6']);
  await view.values().saleEntrySave();
  assert.equal(view.values().saleApprovalSub, 'Исправление чека Webkassa №TEST-WK-5');
  await pinTap(view, MANAGER_PIN);
  assert.equal(view.values().saleApprovalOpen, false);
  assert.equal(said.at(-1), 'Номер чека Webkassa исправлен');
  assert.equal(lastOp(edge).body.receipt_number, 'TEST-WK-6');
  assert.ok(lastOp(edge).body.approval, 'the correction carries its approval');
});

test('screens: day cards of the order tab are order sums, not takings, and say so', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  // A cash sale refunded in part, a staff meal, and a sale voided before the kitchen started.
  const refunded = await soldAndOpened(model, edge);
  const parts = [{ tender_id: model.state.sale.tenders[0].tender_id, amount_minor: '100000' }];
  await model.requestApproval(MANAGER_PIN, 'refund', refundSubject(refunded, parts));
  await model.refund({ tenders: parts, reason_code: 'quality', reason: 'Качество блюда' });
  assert.equal(model.state.error, null, String(model.state.error));
  assert.equal(model.state.sale.refundable_minor, '599000');
  model.newDraft();
  await reviewed(model, edge);
  await model.requestApproval(MANAGER_PIN, 'staff_meal');
  await model.sell({ method: 'staff_meal', beneficiary: 'Тестовый сотрудник' });
  assert.equal(model.state.error, null, String(model.state.error));
  assert.equal(model.state.sale.revenue_kind, 'staff_meal');
  model.newDraft();
  const voided = await soldAndOpened(model, edge);
  await model.requestApproval(MANAGER_PIN, 'void', voidSubject(model.state.sale));
  await model.voidSale({
    reason_code: 'guest_changed_mind',
    reason: 'Гость передумал',
    fiscal_sale_issued: false,
  });
  assert.equal(model.state.error, null, String(model.state.error));
  assert.equal(edge.edge.orders.get(voided).state, 'cancelled');
  const orders = [...edge.edge.orders.values()];
  assert.deepEqual(
    orders.map((o) => o.state),
    ['paid', 'paid', 'cancelled'],
  );
  const [all, hall, delivery] = paidDayStats(orders);
  assert.equal(all.label, 'ВСЕ ЗАКАЗЫ');
  assert.equal(all.orders, '2', 'the voided order is left out');
  // 6 990 ₸ refunded in part plus a 6 990 ₸ staff meal: 13 980 ₸ of orders, 5 990 ₸ of takings.
  assert.equal(all.revenue, money('1398000'), 'order totals: the refund is not taken off');
  assert.equal(all.avg, money('699000'));
  assert.equal(hall.orders, '2');
  assert.equal(delivery.orders, '0');
  assert.equal(delivery.avg, '-');
  for (const card of [all, hall, delivery]) {
    assert.equal(card.note, DAY_SUM_NOTE);
    assert.equal(card.share, 'Без отменённых заказов');
  }
  assert.match(DAY_SUM_NOTE, /^Не выручка: питание и маркетинг включены, возвраты не вычтены/);
  assert.match(DAY_SUM_NOTE, /выручка в X-отчёте$/);
  assert.ok(!/[–—]/.test(DAY_SUM_NOTE), 'the plain hyphen only');
});

test('screens: shift tab of the paid mode shows real money; X report prints a typed ticket', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const printed = [];
  let fail = false;
  const printer = {
    print: async (ticket) => {
      printed.push(ticket);
      if (fail) throw new Error('lost');
      return { state: 'sent' };
    },
  };
  const { ops, said } = opsScreens(model, { printer });
  await reviewed(model, edge);
  await model.sell({ method: 'cash', tendered_minor: '700000' });
  model.newDraft();
  let values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.shiftRevenue, '6 990 ₸');
  assert.equal(values.shiftOrders, 1);
  assert.deepEqual(
    values.shiftPays.map((p) => [p.name, p.sum]),
    [['Наличные', '6 990 ₸']],
  );
  assert.equal(values.drawerLabel, '11 990 ₸');
  assert.equal(values.kkmLine, 'Чеки: вручную в Webkassa · не оформлено: 1');
  assert.equal(values.cashLog[0].what, 'Начальный остаток');
  assert.ok(!texts(values).some((t) => /Тест/.test(t)), 'no test-mode texts in the paid mode');
  await values.sayRetry();
  await values.sayX();
  values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.isOpsReport, true);
  assert.equal(values.opsReportTitle, 'X-отчёт PickChick (не фискальный)');
  assert.deepEqual(
    values.opsReportRows.map((r) => [r.label, r.value]),
    [
      ['Начальный остаток', '5 000 ₸'],
      ['Внесения', '0 ₸'],
      ['Изъятия', '0 ₸'],
      ['Наличные продажи', '6 990 ₸'],
      ['Наличные возвраты', '0 ₸'],
      ['Ожидается в ящике', '11 990 ₸'],
    ],
  );
  assert.equal(values.opsReportRevenue, '6 990 ₸');
  await values.opsReportPrint();
  assert.equal(printed.length, 1);
  assert.deepEqual(
    { ...printed[0], printed_at: 'x' },
    {
      kind: 'x_report',
      title: 'X-отчёт PickChick (не фискальный)',
      lines: ['Заказов: 1, отменено: 0', 'Чеки Webkassa: оформлено 0, не оформлено 1, не нужен 0'],
      totals: values.opsReportRows.map((r, i) => ({
        label: r.label,
        amount_minor: ['500000', '0', '0', '699000', '0', '1199000'][i],
      })),
      tenders: [
        {
          method: 'cash',
          label: 'Наличные',
          sales_minor: '699000',
          refunds_minor: '0',
          count: 1,
        },
      ],
      printed_at: 'x',
      terminal_label: 'Тестовая точка',
    },
  );
  assert.equal(said.at(-1), 'Отправлено на печать');
  fail = true;
  await values.opsReportPrint();
  assert.equal(printed.length, 2, 'one attempt per tap, never repeated by itself');
  assert.equal(said.at(-1), saleErrorMessage(new Error('PRINT_FAILED')));
  await values.opsReportClose();
  assert.equal(ops.templateValues(legacyShift, 'shift').isOpsReport, false);
  const bare = opsScreens(model);
  await bare.ops.templateValues(legacyShift, 'shift').sayDrawer();
  assert.equal(bare.said.at(-1), 'Печать не настроена');
});

test('screens: closing wizard - counted cash, Kaspi total, receipts, PIN, then Z and the lock', async () => {
  const edge = saleEdge();
  edge.actor.role = 'shift_manager';
  edge.credential.role = 'shift_manager';
  const model = await saleCashier(edge);
  let credentials = 0;
  const { view, ops, said, ended } = opsScreens(model, {
    pinCredential: async (pin) => {
      credentials++;
      if (pin !== MANAGER_PIN) throw new Error('Неверный PIN или нет доступа к рабочему месту');
      return edge.credential;
    },
  });
  for (const payment of [
    { method: 'cash', tendered_minor: '700000' },
    { method: 'kaspi_terminal' },
  ]) {
    await reviewed(model, edge);
    await model.sell(payment);
    model.newDraft();
  }
  await ops.templateValues(legacyShift, 'shift').startClose();
  let values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.isOpsClose, true);
  assert.equal(values.opsCloseSteps.length, 6, 'the Kaspi terminal step is asked');
  assert.equal(values.opsCloseTitle, '1 · Сводка смены');
  assert.deepEqual(
    values.opsCloseRows.map((r) => [r.label, r.value]),
    [
      ['Наличные', '6 990 ₸'],
      ['Kaspi терминал', '6 990 ₸'],
      ['Выручка', '13 980 ₸'],
      ['Заказов', '2'],
    ],
  );
  await values.opsCloseNext();
  values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.opsCloseTitle, '2 · Пересчитайте наличные');
  await tap(values.opsCloseKeys, ['1', '1', '9', '9', '0']);
  values = ops.templateValues(legacyShift, 'shift');
  assert.deepEqual([values.opsCloseAmount, values.opsCloseDiff], ['11 990 ₸', 'Расхождения нет']);
  await values.opsCloseNext();
  values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.opsCloseTitle, '3 · Итог терминала Kaspi за смену');
  await tap(values.opsCloseKeys, ['6', '9', '0', '0']);
  assert.equal(
    ops.templateValues(legacyShift, 'shift').opsCloseDiff,
    'Расхождение терминала -90 ₸',
  );
  await tap(ops.templateValues(legacyShift, 'shift').opsCloseKeys, ['⌫', '⌫', '9', '0']);
  values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.opsCloseDiff, 'Совпадает с кассой');
  await values.opsCloseNext();
  values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.opsCloseTitle, '4 · Чеки Webkassa');
  assert.equal(
    values.opsCloseNote,
    'Не оформлено: 2 на 13 980 ₸. Закрыть смену можно только с PIN начальника смены.',
  );
  assert.equal(values.opsCloseAction, 'Оформить чеки сейчас');
  await values.opsCloseNext();
  values = ops.templateValues(legacyShift, 'shift');
  assert.deepEqual(
    [values.opsCloseTitle, values.opsCloseNote],
    ['5 · Причина', 'Расхождений нет.'],
  );
  await values.opsCloseNext();
  values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.opsCloseCta, 'Закрыть смену · PIN начальника смены');
  await values.opsCloseNext();
  assert.equal(view.values().saleApprovalSub, 'Закрытие смены · не оформлено чеков Webkassa: 2');
  await pinTap(view, '1111');
  assert.equal(view.values().saleApprovalError, 'Неверный PIN или нет доступа к рабочему месту');
  assert.equal(edge.edge.ops.length, 0, 'a wrong PIN changes nothing');
  await pinTap(view, MANAGER_PIN);
  assert.equal(credentials, 2);
  assert.equal(view.values().saleApprovalOpen, false);
  assert.deepEqual(lastOp(edge).body, {
    expected_version: 1,
    counted_cash_minor: '1199000',
    reason: 'Закрытие смены',
    terminal_reported_minor: '699000',
    approval: { approval_id: [...edge.edge.approvals.keys()].at(-1), token: 'c'.repeat(64) },
  });
  assert.equal(
    edge.edge.approvals.get([...edge.edge.approvals.keys()].at(-1)).action,
    'shift_close_pending_fiscal',
  );
  values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.isOpsClose, false);
  assert.equal(values.isOpsReport, true);
  assert.equal(values.opsReportTitle, 'Z-отчёт PickChick (не фискальный)');
  assert.equal(values.opsReportZ, true);
  assert.ok(said.includes('Смена закрыта. Не забудьте закрыть смену в кабинете Webkassa.'));
  assert.ok(values.opsReportLines.some((l) => l.text === 'Расхождение терминала Kaspi: 0 ₸'));
  await values.opsReportClose();
  assert.equal(ended(), 1, 'the desk is locked after the Z report');
});

test('screens: a discrepancy at closing needs a typed reason', async () => {
  const edge = saleEdge();
  edge.actor.role = 'shift_manager';
  edge.credential.role = 'shift_manager';
  const config = posConfigFor();
  config.methods.find((m) => m.code === 'kaspi_terminal').enabled = false;
  edge.edge.config = config;
  const model = await saleCashier(edge);
  const { view, ops, said } = opsScreens(model);
  await ops.templateValues(legacyShift, 'shift').startClose();
  let values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.opsCloseSteps.length, 5, 'no Kaspi terminal step without the method');
  await values.opsCloseNext();
  await tap(ops.templateValues(legacyShift, 'shift').opsCloseKeys, ['4', '9', '0', '0']);
  values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.opsCloseDiff, 'Расхождение -100 ₸');
  await values.opsCloseNext();
  assert.equal(ops.templateValues(legacyShift, 'shift').opsCloseTitle, '4 · Чеки Webkassa');
  await ops.templateValues(legacyShift, 'shift').opsCloseNext();
  values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.opsCloseField, true);
  await values.opsCloseNext();
  assert.equal(said.at(-1), 'Укажите причину - от 3 до 300 символов');
  await values.opsCloseFieldPick();
  await tap(view.values().saleEntryKeys, ['Н', 'Е', 'Д', 'О', 'С', 'Т', 'А', 'Ч', 'А']);
  await view.values().saleEntrySave();
  values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.opsCloseFieldValue, 'Недостача');
  await values.opsCloseNext();
  assert.equal(ops.templateValues(legacyShift, 'shift').opsCloseTitle, '6 · PIN начальника смены');
  await ops.templateValues(legacyShift, 'shift').opsCloseBack();
  assert.equal(ops.templateValues(legacyShift, 'shift').opsCloseTitle, '5 · Причина');
});

test('«Итоговое изъятие» (edge 033): pos/config and Z parsing, the close body, the opening pre-fill', async () => {
  // pos/config: the key only when the edge offers the step; null before the first close.
  const plain = parsePosConfig(posConfigFor());
  assert.equal('last_closing_balance_minor' in plain, false);
  assert.equal(openingCashTenge(plain), null);
  assert.equal(openingCashTenge(null), null);
  const first = parsePosConfig(posConfigFor({ last_closing_balance_minor: null }));
  assert.equal(first.last_closing_balance_minor, null);
  assert.equal(openingCashTenge(first), null, 'no close yet: the screen keeps its amount');
  const after = parsePosConfig(posConfigFor({ last_closing_balance_minor: '1995050' }));
  assert.equal(after.last_closing_balance_minor, '1995050');
  assert.equal(openingCashTenge(after), 19950.5);
  assert.equal(Math.round(openingCashTenge(after) * 100), 1995050, 'sent back exactly');
  for (const bad of ['-1', '1.5', 100])
    assert.throws(() => parsePosConfig(posConfigFor({ last_closing_balance_minor: bad })));

  // The close sends the withdrawal only when given, 0..counted.
  const edge = saleEdge();
  edge.edge.config = posConfigFor({ last_closing_balance_minor: '500000' });
  const model = await saleCashier(edge);
  const shiftId = edge.shift.shift_id;
  await model.closeSaleShift(shiftId, {
    counted_cash_minor: '500000',
    final_withdrawal_minor: '500001',
    reason: 'Закрытие смены',
  });
  assert.equal(model.state.error.message, 'INVALID_REQUEST');
  assert.equal(edge.edge.ops.length, 0);
  await model.closeSaleShift(shiftId, {
    counted_cash_minor: '500000',
    final_withdrawal_minor: '480050',
    reason: 'Закрытие смены',
  });
  assert.equal(model.state.error, null, String(model.state.error));
  assert.deepEqual(lastOp(edge).body, {
    expected_version: 1,
    counted_cash_minor: '500000',
    reason: 'Закрытие смены',
    final_withdrawal_minor: '480050',
  });
  await model.zReport(shiftId);
  const z = model.state.zReport;
  assert.deepEqual(
    [z.counted_cash_minor, z.final_withdrawal_minor, z.closing_balance_minor],
    ['500000', '480050', '19950'],
  );
  assert.deepEqual(reportRows(z).slice(-2), [
    ['Итоговое изъятие', '480050'],
    ['Остаток на конец смены', '19950'],
  ]);
  // The paper Z carries the same rows; the printer accepts the ticket.
  const ticket = reportTicket(z, 'Тестовая точка', '2026-12-04T10:00:00.000Z');
  assert.deepEqual(
    ticket.totals.slice(-3).map((t) => [t.label, t.amount_minor]),
    [
      ['Пересчитано', '500000'],
      ['Итоговое изъятие', '480050'],
      ['Остаток на конец смены', '19950'],
    ],
  );
  assert.doesNotThrow(() => parseTicket(JSON.parse(JSON.stringify(ticket))));
  // A Z whose withdrawal does not add up, or with one key only, is never shown or printed.
  const without = (...keys) =>
    Object.fromEntries(Object.entries(z).filter(([key]) => !keys.includes(key)));
  for (const broken of [
    { ...z, closing_balance_minor: '19951' },
    { ...z, final_withdrawal_minor: '500001', closing_balance_minor: '0' },
    without('closing_balance_minor'),
    without('final_withdrawal_minor'),
  ])
    assert.throws(() => parseReport(broken), /INVALID_RESPONSE/);
  const old = without('final_withdrawal_minor', 'closing_balance_minor');
  assert.deepEqual(reportRows(parseReport(old)).at(-1), ['Пересчитано', '500000']);
});

test('screens: closing with «Итоговое изъятие» - all the counted cash by default, the rest shown, never more than counted', async () => {
  const edge = saleEdge();
  edge.actor.role = 'shift_manager';
  edge.credential.role = 'shift_manager';
  const config = posConfigFor({ last_closing_balance_minor: null });
  config.methods.find((m) => m.code === 'kaspi_terminal').enabled = false;
  edge.edge.config = config;
  const model = await saleCashier(edge);
  const { view, ops, said } = opsScreens(model, { pinCredential: async () => edge.credential });
  await reviewed(model, edge);
  await model.sell({ method: 'cash', tendered_minor: '700000' });
  model.newDraft();
  await ops.templateValues(legacyShift, 'shift').startClose();
  let values = ops.templateValues(legacyShift, 'shift');
  assert.deepEqual(
    values.opsCloseSteps.map((s) => s.label),
    ['Сводка', 'Наличные', 'Итоговое изъятие', 'Чеки Webkassa', 'Причина', 'PIN'],
  );
  await values.opsCloseNext();
  await tap(ops.templateValues(legacyShift, 'shift').opsCloseKeys, ['1', '1', '9', '9', '0']);
  await ops.templateValues(legacyShift, 'shift').opsCloseNext();
  values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.opsCloseTitle, '3 · Итоговое изъятие');
  assert.deepEqual(
    values.opsCloseRows.map((r) => [r.label, r.value]),
    [['Пересчитано в ящике', '11 990 ₸']],
  );
  // Like iiko: everything counted is taken, nothing stays.
  assert.deepEqual(
    [values.opsCloseAmountTitle, values.opsCloseAmount, values.opsCloseDiff],
    ['Забираете из кассы', '11 990 ₸', 'Остаток в кассе 0 ₸'],
  );
  // The first digit replaces the pre-filled amount; the rest is shown live.
  await tap(values.opsCloseKeys, ['2', '0', '0', '0', '0']);
  values = ops.templateValues(legacyShift, 'shift');
  assert.deepEqual(
    [values.opsCloseAmount, values.opsCloseDiff],
    ['20 000 ₸', 'Изъятие больше, чем в ящике'],
  );
  await values.opsCloseNext();
  assert.equal(said.at(-1), 'Изъятие больше, чем пересчитано в ящике');
  assert.equal(ops.templateValues(legacyShift, 'shift').opsCloseTitle, '3 · Итоговое изъятие');
  await tap(ops.templateValues(legacyShift, 'shift').opsCloseKeys, ['C', '1', '1', '0', '0', '0']);
  values = ops.templateValues(legacyShift, 'shift');
  assert.deepEqual(
    [values.opsCloseAmount, values.opsCloseDiff],
    ['11 000 ₸', 'Остаток в кассе 990 ₸'],
  );
  // Back to the counted cash and forward again: the typed withdrawal is kept.
  await values.opsCloseBack();
  assert.equal(ops.templateValues(legacyShift, 'shift').opsCloseTitle, '2 · Пересчитайте наличные');
  await ops.templateValues(legacyShift, 'shift').opsCloseNext();
  assert.equal(ops.templateValues(legacyShift, 'shift').opsCloseAmount, '11 000 ₸');
  await ops.templateValues(legacyShift, 'shift').opsCloseNext();
  assert.equal(ops.templateValues(legacyShift, 'shift').opsCloseTitle, '5 · Чеки Webkassa');
  await ops.templateValues(legacyShift, 'shift').opsCloseNext();
  assert.equal(ops.templateValues(legacyShift, 'shift').opsCloseTitle, '6 · Причина');
  await ops.templateValues(legacyShift, 'shift').opsCloseNext();
  values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.opsCloseTitle, '7 · PIN начальника смены');
  assert.deepEqual(
    values.opsCloseRows.map((r) => [r.label, r.value]),
    [
      ['В ящике', '11 990 ₸'],
      ['Итоговое изъятие', '11 000 ₸'],
      ['Остаток в кассе', '990 ₸'],
      ['Не оформлено чеков', '1'],
    ],
  );
  await values.opsCloseNext();
  await pinTap(view, MANAGER_PIN);
  assert.deepEqual(lastOp(edge).body, {
    expected_version: 1,
    counted_cash_minor: '1199000',
    reason: 'Закрытие смены',
    approval: { approval_id: [...edge.edge.approvals.keys()].at(-1), token: 'c'.repeat(64) },
    final_withdrawal_minor: '1100000',
  });
  values = ops.templateValues(legacyShift, 'shift');
  assert.equal(values.opsReportZ, true);
  assert.deepEqual(values.opsReportRows.map((r) => [r.label, r.value]).slice(-3), [
    ['Пересчитано', '11 990 ₸'],
    ['Итоговое изъятие', '11 000 ₸'],
    ['Остаток на конец смены', '990 ₸'],
  ]);
  for (const text of texts(values)) assert.ok(!/[–—]|[Тт]ест/.test(text), text);
});

test('screens: every part B text is Russian copy with the plain hyphen only', async () => {
  const edge = saleEdge();
  edge.actor.role = 'shift_manager';
  edge.credential.role = 'shift_manager';
  // Edge 033: the close offers «Итоговое изъятие» too, so its texts are checked as well.
  edge.edge.config = posConfigFor({ last_closing_balance_minor: '0' });
  const model = await saleCashier(edge);
  const { ops, view } = opsScreens(model);
  await reviewed(model, edge);
  await model.sell({ method: 'cash', tendered_minor: '700000' });
  const id = model.state.sale.order_id;
  model.newDraft();
  const seen = [];
  const collect = (tab = 'shift') => seen.push(...texts(ops.templateValues(legacyShift, tab)));
  await ops.openCard(id);
  collect('fiscal');
  ops.startVoid();
  collect();
  ops.setState({ card: { mode: 'view' } });
  ops.startRefund();
  collect();
  ops.closeCard();
  await ops.openX();
  collect();
  ops.setState({ report: null });
  await ops.startClose();
  for (let step = 1; step <= 7; step++) {
    ops.setState({ close: { ...ops.state.close, step } });
    collect();
  }
  for (const purpose of ['opsReason', 'fiscalNumber', 'closeReason']) {
    view.setState({ entry: { purpose, value: '' } });
    seen.push(...texts(view.values()));
  }
  for (const code of [
    'REFUND_REASON_REQUIRED',
    'REFUND_AMOUNT_INVALID',
    'FISCAL_SALE_ANSWER_REQUIRED',
    'SALE_NOT_ACTIVE',
    'RECEIPT_NUMBER_SAME',
    'PRINTER_NOT_CONFIGURED',
    'PRINT_FAILED',
  ])
    seen.push(saleErrorMessage(new Error(code)));
  assert.ok(seen.length > 100);
  for (const text of seen) assert.ok(!/[\u2013\u2014]/.test(text), text);
});

// ---- Cutover 19.11 (CL-3): tickets and the cash drawer from the cashier screens -------------

/** The pos-desktop printer bridge (preload): answers what main would answer. */
function printerBridge(answers = {}) {
  const calls = [];
  return {
    calls,
    answers,
    print: async (ticket) => {
      calls.push(['print', ticket]);
      return answers.print ?? { state: 'sent' };
    },
    openDrawer: async () => {
      calls.push(['drawer']);
      return answers.drawer ?? { state: 'sent' };
    },
  };
}
/** SaleView and OpsView wired as in app.js: the sale hands its drawer and ticket to ops. */
function wiredScreens(model, printer, extra = {}) {
  const said = [];
  const guard =
    (fn) =>
    async (...args) => {
      if (model.state.busy || model.state.pending) return;
      await fn(...args);
    };
  let ops;
  const view = new SaleView(model, {
    onChange: () => {},
    guard,
    say: (text) => said.push(text),
    pinLength: 4,
    next: () => {
      model.newDraft();
      view.reset();
    },
    onSold: (paid) => ops.sold(paid),
    printOrder: () => ops.donePrint(),
  });
  ops = new OpsView(model, view, {
    onChange: () => {},
    guard,
    say: (text) => said.push(text),
    setTab: () => {},
    pinCredential: async () => {
      throw new Error('Неверный PIN или нет доступа к рабочему месту');
    },
    logoutCredential: async () => {},
    endSession: () => {},
    printer,
    terminalLabel: 'Тестовая точка',
    ...extra,
  });
  return { view, ops, said };
}
async function payOnScreen(view, method, cash) {
  view.setState({ screen: 'pay', method, cash: cash ?? '' });
  await view.values().salePayConfirm();
  assert.equal(view.values().isSaleDone, true);
}

test('screens: automatic Webkassa prints the fiscal receipt with its QR once it is issued', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const printer = printerBridge();
  const qr = Array.from({ length: 21 }, (_, i) => (i % 2 ? '1' : '0').repeat(21));
  const asked = [];
  let tries = 0;
  edge.edge.webkassa = (id, withPrint) => {
    asked.push([id, withPrint]);
    tries++;
    const sale = [...edge.edge.sales.values()][0];
    const receipt = sale.fiscal.find((f) => f.receipt_id === id);
    if (tries < 3)
      return {
        receiptId: id,
        state: 'pending',
        receiptNumber: null,
        error: tries === 2 ? { code: 13, text: 'Нет открытой смены' } : null,
        attempts: tries,
        print: null,
      };
    Object.assign(receipt, { state: 'recorded', receipt_number: '132524690', version: 2 });
    return {
      receiptId: id,
      state: 'recorded',
      receiptNumber: '132524690',
      error: null,
      attempts: 3,
      print: withPrint
        ? [
            { order: 1, type: 0, value: 'PICK CHICK ALA AP', style: 1 },
            { order: 2, type: 1, value: 'logo', style: 0 },
            { order: 3, type: 2, value: 'https://consumer.oofd.kz?i=1', style: 0, qr },
            { order: 4, type: 0, value: 'ФП 132524690', style: 7 },
          ]
        : null,
    };
  };
  const slept = [];
  const { view, ops, said } = wiredScreens(model, printer, {
    sleep: async (ms) => slept.push(ms),
    clock: () => 0,
  });
  await reviewed(model, edge, 'takeaway');
  await payOnScreen(view, 'cash', '10000');
  await ops.autoFiscal;
  const receiptId = [...edge.edge.sales.values()][0].fiscal[0].receipt_id;
  assert.deepEqual(asked, [
    [receiptId, false],
    [receiptId, false],
    [receiptId, false],
    [receiptId, true],
  ]);
  assert.deepEqual(slept, [2000, 2000]);
  assert.equal(said[0], 'Webkassa не приняла чек: Нет открытой смены. Точка повторит сама');
  assert.equal(printer.calls.length, 2, 'drawer, then the fiscal receipt');
  const ticket = printer.calls[1][1];
  // The branded receipt (26.11): the order number and lines of this very sale ride along.
  const { receipt, ...form } = ticket;
  assert.equal(receipt.display_number, model.state.sale.display_number);
  assert.deepEqual(
    receipt.lines.map((l) => l.name),
    model.state.order.snapshot.lines.map((l) => l.name.ru),
  );
  assert.equal(receipt.pickup_text, pickupText(model.state.sale));
  assert.deepEqual(
    { ...form, printed_at: 'x' },
    {
      kind: 'fiscal',
      fiscal_lines: [
        { type: 0, value: 'PICK CHICK ALA AP', style: 1 },
        { type: 2, value: 'https://consumer.oofd.kz?i=1', style: 0, qr },
        { type: 0, value: 'ФП 132524690', style: 0 },
      ],
      printed_at: 'x',
      terminal_label: 'Тестовая точка',
    },
  );
  assert.deepEqual(parseTicket(ticket), { ...ticket, title: 'Фискальный чек' });
  assert.equal(model.state.webkassaAuto, true);
  assert.equal(model.state.sale.fiscal[0].state, 'recorded', 'the sale was read again');
  assert.equal(view.orderValues(legacyValues).kkmLine, 'Чеки: Webkassa автоматически');
  // «Печать чека» of the done screen repeats the branded fiscal receipt, no second short slip.
  await view.values().saleDonePrint();
  assert.equal(printer.calls.at(-1)[1].kind, 'fiscal');
  assert.equal(printer.calls.at(-1)[1].receipt.display_number, model.state.sale.display_number);
  // «Чек» of the order card prints the fiscal receipt again, not the order ticket.
  await ops.printReceipt(model.state.sale.order_id);
  assert.equal(printer.calls.at(-1)[1].kind, 'fiscal');
});

test('screens: a manual point (404) prints nothing by itself; a slow Webkassa gives up once', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const printer = printerBridge();
  const { view, ops, said } = wiredScreens(model, printer);
  await reviewed(model, edge, 'takeaway');
  await payOnScreen(view, 'cash', '10000');
  await ops.autoFiscal;
  assert.deepEqual(printer.calls, [['drawer']]);
  assert.deepEqual(said, []);
  assert.equal(model.state.webkassaAuto, false);
  assert.equal(view.orderValues(legacyValues).kkmLine, 'Чеки: вручную в Webkassa');

  const slow = saleEdge();
  const model2 = await saleCashier(slow);
  let now = 0;
  slow.edge.webkassa = (id) => ({
    receiptId: id,
    state: 'pending',
    receiptNumber: null,
    error: null,
    attempts: 1,
    print: null,
  });
  const printer2 = printerBridge();
  const screens = wiredScreens(model2, printer2, {
    sleep: async (ms) => {
      now += ms;
    },
    clock: () => now,
  });
  await reviewed(model2, slow, 'takeaway');
  await payOnScreen(screens.view, 'cash', '10000');
  await screens.ops.autoFiscal;
  assert.ok(now >= WEBKASSA_WAIT_MS);
  assert.deepEqual(printer2.calls, [['drawer']]);
  assert.deepEqual(screens.said, [
    'Чек Webkassa ещё не готов: точка пришлёт его сама, печать из карточки заказа',
  ]);
});

test('screens: kiosk receipts print once on this desk; a restarted desk skips the backlog', async () => {
  const edge = saleEdge();
  const storage = memory();
  const model = await saleCashier(edge, storage);
  const printer = printerBridge();
  let now = Date.parse('2026-11-25T10:00:00Z');
  const { ops, said } = wiredScreens(model, printer, { clock: () => now });
  // A manual point: one 404, then quiet for 5 minutes.
  await ops.kioskTick();
  await ops.kioskTick();
  assert.equal(edge.calls.filter((c) => c.path === 'pos/kiosk-receipts').length, 1);
  const qr = Array.from({ length: 21 }, () => '0'.repeat(21));
  const old = randomUUID(),
    fresh = randomUUID(),
    later = randomUUID();
  const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  edge.edge.kiosk = {
    list: [
      { order_id: fresh, display_number: '31', created_at: at(1) },
      { order_id: old, display_number: '12', created_at: at(60) },
    ],
    forms: {
      [fresh]: {
        order_id: fresh,
        display_number: '31',
        print: [
          { order: 1, type: 0, value: 'PICK CHICK ALA AP', style: 1 },
          { order: 2, type: 2, value: 'https://consumer.oofd.kz?i=2', style: 0, qr },
        ],
      },
    },
  };
  now += 6 * 60_000;
  await ops.kioskTick();
  assert.equal(printer.calls.length, 1, 'only the fresh order; the hour-old one is backlog');
  assert.deepEqual(printer.calls[0][1].receipt, {
    display_number: '31',
    lines: [],
    pickup_text: 'Заказ из киоска',
  });
  assert.deepEqual(printer.calls[0][1].fiscal_lines, [
    { type: 0, value: 'PICK CHICK ALA AP', style: 1 },
    { type: 2, value: 'https://consumer.oofd.kz?i=2', style: 0, qr },
  ]);
  assert.equal(said.at(-1), 'Отправлено на печать');
  // Printed once: the next pass prints nothing; a form not ready yet waits for the next pass.
  edge.edge.kiosk.list.unshift({ order_id: later, display_number: '32', created_at: at(0) });
  await ops.kioskTick();
  assert.equal(printer.calls.length, 1);
  edge.edge.kiosk.forms[later] = {
    ...edge.edge.kiosk.forms[fresh],
    order_id: later,
    display_number: '32',
  };
  await ops.kioskTick();
  assert.equal(printer.calls.length, 2);
  assert.equal(printer.calls[1][1].receipt.display_number, '32');
  // A restarted desk takes what is older than a few minutes as handled.
  for (const r of edge.edge.kiosk.list) r.created_at = at(5);
  const again = await saleCashier(edge, storage);
  const other = printerBridge();
  const screens = wiredScreens(again, other, { clock: () => now });
  await screens.ops.kioskTick();
  assert.deepEqual(other.calls, []);
});

test('screens: a cash sale opens the drawer once; the done screen prints the order ticket', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const printer = printerBridge();
  const { view, said } = wiredScreens(model, printer);
  await reviewed(model, edge, 'takeaway');
  await payOnScreen(view, 'cash', '10000');
  assert.deepEqual(printer.calls, [['drawer']], 'one pulse, nothing printed by itself');
  assert.deepEqual(said, [], 'a drawer that opened says nothing');
  await view.values().saleDonePrint();
  assert.equal(printer.calls.length, 2);
  const ticket = printer.calls[1][1];
  assert.deepEqual(
    { ...ticket, printed_at: 'x' },
    {
      kind: 'order',
      title: 'Чек заказа (не фискальный)',
      display_number: '27',
      pickup_text: 'Забрать на выдаче',
      lines: [{ name: 'Комбо на двоих', quantity: 1, total_minor: '699000', options: [] }],
      totals: [{ label: 'Итого', amount_minor: '699000' }],
      tenders: [{ method: 'cash', label: 'Наличные', amount_minor: '699000' }],
      change_minor: '301000',
      printed_at: 'x',
      terminal_label: 'Тестовая точка',
    },
  );
  // Main accepts exactly what the renderer sends (apps/pos-desktop/printer.mjs).
  assert.deepEqual(parseTicket(ticket), ticket);
  assert.equal(said.at(-1), 'Отправлено на печать');
  // Every answer of main has its own words; none is printed again by itself.
  for (const [answer, text] of [
    [{ state: 'unknown' }, saleErrorMessage(new Error('PRINT_UNKNOWN'))],
    [{ state: 'failed' }, saleErrorMessage(new Error('PRINT_FAILED'))],
    [{ state: 'failed', code: 'PRINTER_BUSY' }, saleErrorMessage(new Error('PRINTER_BUSY'))],
    [{ state: 'not_configured' }, 'Печать не настроена'],
    [undefined, saleErrorMessage(new Error('PRINT_UNKNOWN'))],
  ]) {
    printer.answers.print = answer ?? null;
    if (!answer) printer.print = async (t) => (printer.calls.push(['print', t]), undefined);
    const before = printer.calls.length;
    await view.values().saleDonePrint();
    assert.equal(printer.calls.length, before + 1);
    assert.equal(said.at(-1), text, JSON.stringify(answer));
  }
  assert.equal(
    saleErrorMessage(new Error('PRINT_UNKNOWN')),
    'Неизвестно, напечатан ли чек. Проверьте принтер; при необходимости повторите печать вручную.',
  );
  assert.equal(model.state.pending, null, 'printing never touches the command journal');
});

test('screens: only cash opens the drawer; a drawer that did not open is said once', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const printer = printerBridge();
  const { view, said } = wiredScreens(model, printer);
  await reviewed(model, edge);
  await payOnScreen(view, 'kaspi_terminal');
  assert.deepEqual(printer.calls, [], 'no drawer for a Kaspi terminal sale');
  await view.values().saleNext();
  printer.answers.drawer = { state: 'unknown' };
  await reviewed(model, edge);
  await payOnScreen(view, 'cash', '7000');
  assert.deepEqual(printer.calls, [['drawer']]);
  assert.equal(said.at(-1), 'Неизвестно, открылся ли ящик - проверьте его');
  assert.equal(drawerMessage({ state: 'failed' }, true), 'Ящик не открылся - откройте его ключом');
  assert.equal(drawerMessage({ state: 'unsupported' }, true), null);
  assert.equal(drawerMessage({ state: 'not_configured' }, true), null);
  assert.equal(drawerMessage({ state: 'sent' }, true), null);
  // The shift tab button says every answer.
  assert.equal(drawerMessage({ state: 'sent' }), 'Ящик кассы открыт');
  assert.equal(drawerMessage({ state: 'unsupported' }), 'Ящик открывается ключом');
  assert.equal(drawerMessage({ state: 'not_configured' }), 'Печать не настроена');
  assert.equal(printMessage({ state: 'sent' }), 'Отправлено на печать');
});

test('screens: without a printer the sale completes and printing says "Печать не настроена"', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const { view, said } = wiredScreens(model, undefined);
  await reviewed(model, edge);
  await payOnScreen(view, 'cash', '7000');
  assert.equal(model.state.sale.display_number, '27');
  assert.deepEqual(said, [], 'no drawer message without a printer');
  await view.values().saleDonePrint();
  assert.equal(said.at(-1), 'Печать не настроена');
  // The browser cashier (no printOrder at all) says the same.
  const bare = screens(model);
  bare.view.done();
  await bare.view.values().saleDonePrint();
  assert.equal(bare.said.at(-1), 'Печать не настроена');
});

test('screens: the order card reprints the order ticket and the slip of each refund; cash refunds open the drawer', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const printer = printerBridge();
  const { view, ops } = wiredScreens(model, printer);
  await reviewed(model, edge);
  await model.sell({
    method: 'mixed',
    parts: [
      { method: 'cash', amount_minor: '199000' },
      { method: 'kaspi_terminal', amount_minor: '500000' },
    ],
    tendered_minor: '200000',
  });
  const id = model.state.sale.order_id;
  model.newDraft();
  await ops.openCard(id);
  await ops.templateValues(legacyShift, 'orders').opsCardPrint();
  let ticket = printer.calls.at(-1)[1];
  assert.equal(ticket.kind, 'order');
  assert.deepEqual(ticket.tenders, [
    { method: 'cash', label: 'Наличные', amount_minor: '199000' },
    { method: 'kaspi_terminal', label: 'Kaspi терминал', amount_minor: '500000' },
  ]);
  assert.equal(ticket.change_minor, '1000');
  assert.deepEqual(parseTicket(ticket), ticket);
  // A Kaspi-only refund: no drawer.
  await ops.templateValues(legacyShift, 'orders').opsCardRefundPick();
  await ops.templateValues(legacyShift, 'orders').opsRefundTenders[1].all();
  await ops
    .templateValues(legacyShift, 'orders')
    .opsReasons.find((r) => r.label === 'Качество блюда')
    .pick();
  printer.calls.length = 0;
  await ops.templateValues(legacyShift, 'orders').opsConfirm();
  await pinTap(view, MANAGER_PIN);
  assert.deepEqual(printer.calls, [], 'no drawer when no cash goes back');
  // A cash refund: one pulse.
  await ops.templateValues(legacyShift, 'orders').opsCardRefundPick();
  await ops.templateValues(legacyShift, 'orders').opsRefundTenders[0].all();
  await ops
    .templateValues(legacyShift, 'orders')
    .opsReasons.find((r) => r.label === 'Качество блюда')
    .pick();
  await ops.templateValues(legacyShift, 'orders').opsConfirm();
  await pinTap(view, MANAGER_PIN);
  assert.deepEqual(printer.calls, [['drawer']]);
  const values = ops.templateValues(legacyShift, 'orders');
  assert.equal(values.opsCardRefunds.length, 2);
  await values.opsCardRefunds[0].print();
  ticket = printer.calls.at(-1)[1];
  assert.deepEqual(
    { ...ticket, printed_at: 'x' },
    {
      kind: 'refund',
      title: 'Возврат (не фискальный)',
      display_number: '27',
      totals: [{ label: 'Возвращено', amount_minor: '500000' }],
      tenders: [{ method: 'kaspi_terminal', label: 'Kaspi терминал', amount_minor: '500000' }],
      printed_at: 'x',
      terminal_label: 'Тестовая точка',
    },
  );
  assert.deepEqual(parseTicket(ticket), { ...ticket, lines: [] });
  const sale = model.state.sale;
  const slip = refundTicket(sale, { ...sale.refunds[0], kind: 'void' }, 'Касса');
  assert.equal(slip.title, 'Отмена заказа (не фискальный)');
  assert.deepEqual(slip.totals, [{ label: 'Отменено', amount_minor: '500000' }]);
  assert.equal(orderTicket(model.state.order, sale, 'Касса').kind, 'order');
});

test('screens: the X report ticket of the renderer is a valid PosTicket for main', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const printer = printerBridge();
  const { ops, said } = wiredScreens(model, printer);
  await reviewed(model, edge);
  await model.sell({ method: 'cash', tendered_minor: '700000' });
  model.newDraft();
  await ops.templateValues(legacyShift, 'shift').sayX();
  await ops.templateValues(legacyShift, 'shift').opsReportPrint();
  const ticket = printer.calls.at(-1)[1];
  assert.equal(ticket.kind, 'x_report');
  assert.deepEqual(parseTicket(ticket), ticket);
  // The shift tab drawer button of a Windows-driver desk: the drawer opens by key.
  printer.answers.drawer = { state: 'unsupported' };
  await ops.templateValues(legacyShift, 'shift').sayDrawer();
  assert.deepEqual(printer.calls.at(-1), ['drawer']);
  assert.equal(said.at(-1), 'Ящик открывается ключом');
});

test('screens: voiding a cash sale opens the drawer once; the void slip prints', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const printer = printerBridge();
  const { view, ops } = wiredScreens(model, printer);
  await reviewed(model, edge);
  await model.sell({ method: 'cash', tendered_minor: '700000' });
  const id = model.state.sale.order_id;
  model.newDraft();
  await ops.openCard(id);
  await ops.templateValues(legacyShift, 'orders').opsCardVoidPick();
  await ops
    .templateValues(legacyShift, 'orders')
    .opsReasons.find((r) => r.label === 'Гость передумал')
    .pick();
  await ops
    .templateValues(legacyShift, 'orders')
    .opsVoidAnswers.find((a) => a.label === 'Чек продажи не пробит')
    .pick();
  await ops.templateValues(legacyShift, 'orders').opsConfirm();
  assert.deepEqual(printer.calls, []);
  await pinTap(view, MANAGER_PIN);
  assert.deepEqual(printer.calls, [['drawer']], 'the cash goes back from the drawer');
  await ops.templateValues(legacyShift, 'orders').opsCardRefunds[0].print();
  const slip = printer.calls.at(-1)[1];
  assert.equal(slip.title, 'Отмена заказа (не фискальный)');
  assert.deepEqual(slip.totals, [{ label: 'Отменено', amount_minor: '699000' }]);
  assert.deepEqual(parseTicket(slip), { ...slip, lines: [] });
});

// ---- CR client-5: test-mode texts of today's screens on a desk that sells ------------------

test('mode texts: a desk without payments says so, never "test", and shows its real version', () => {
  // The owner asked for no "test" on the screens (12.11.2026).
  assert.deepEqual(TEST_TEXTS, {
    shiftOpened: 'Смена открыта · без оплаты',
    shiftClosed: 'Смена закрыта. Оплат не было, Z-отчёт не формировался.',
    closeReason: 'Смена без оплаты',
    unavailable: 'Эта функция пока не подключена. Деньги и чеки не проводятся.',
    findGuest: 'Поиск аккаунтов и Чики подключим отдельно. Укажите имя на табло.',
    kitchenOff: 'Передачу на кухню ещё не включил оператор.',
    deskPrefix: 'Касса 1 · ',
    deskChip: ' · касса 1',
  });
  for (const text of texts(TEST_TEXTS)) {
    assert.doesNotMatch(text, /тест|test/i, text);
    assert.doesNotMatch(text, /[‒-―]/, 'plain hyphen only: ' + text);
  }
  const testShift = fixture().shift;
  assert.equal(testShift.payment_processing_available, false);
  for (const shift of [testShift, null, undefined]) {
    assert.equal(shiftOpenedText(shift), 'Смена открыта · без оплаты');
    assert.equal(shiftClosedText(shift), 'Смена закрыта. Оплат не было, Z-отчёт не формировался.');
    assert.equal(closeReasonText(shift), 'Смена без оплаты');
  }
  assert.equal(unavailableText(false), TEST_TEXTS.unavailable);
  assert.equal(findGuestText(false), TEST_TEXTS.findGuest);
  for (const ordering of [
    null,
    { pos_service_mode: 'payment_required' },
    { pos_service_mode: 'unpaid_service' },
    {},
  ])
    assert.equal(kitchenOffText(ordering), TEST_TEXTS.kitchenOff, JSON.stringify(ordering));
  // The footer names the installed build; "Касса 1" stays until the edge sells.
  assert.deepEqual(deskTexts(false, '0.5.3'), {
    deskPrefix: 'Касса 1 · ',
    deskChip: ' · касса 1',
    appLine: 'Pick Chick POS 0.5.3',
  });
  for (const version of [undefined, 'x'])
    assert.equal(deskTexts(false, version).appLine, 'Pick Chick POS', String(version));
});

test('mode texts: a desk that sells names no test, no wrong desk and its real version', () => {
  const sales = { ...fixture().shift, payment_processing_available: true };
  assert.equal(shiftOpenedText(sales), 'Смена открыта');
  assert.equal(
    shiftClosedText(sales),
    'Смена закрыта. Не забудьте закрыть смену в кабинете Webkassa.',
  );
  assert.equal(closeReasonText(sales), 'Закрытие смены');
  assert.equal(unavailableText(true), 'Эта функция пока не подключена.');
  assert.equal(
    findGuestText(true),
    'Поиск аккаунтов и Чики подключим отдельно. Укажите имя на табло.',
  );
  assert.equal(
    kitchenOffText({ pos_service_mode: 'pos_sale' }),
    'Касса получает настройки оплаты - повторите через полминуты.',
  );
  assert.deepEqual(deskTexts(true, '0.5.0'), {
    deskPrefix: '',
    deskChip: '',
    appLine: 'Pick Chick POS 0.5.0',
  });
  assert.equal(deskTexts(true, '0.5.1-rc.2').appLine, 'Pick Chick POS 0.5.1-rc.2');
  for (const version of [undefined, null, '', '0.5', '0.5.0+build', '<b>1.0.0</b>', 5])
    assert.equal(deskTexts(true, version).appLine, 'Pick Chick POS', String(version));
  for (const text of texts(PAID_TEXTS)) {
    assert.doesNotMatch(text, /тест|test/i, text);
    assert.doesNotMatch(text, /[‒-―]/, 'plain hyphen only: ' + text);
    assert.doesNotMatch(text, /Касса \d|касса \d/, text);
  }
});

test('mode texts: the lock screen keeps the edge last definite answer per desk', () => {
  const storage = memory();
  assert.equal(storedDeskPaid(storage), false, 'a desk never told anything shows today texts');
  const config = (mode) => ({ posConfig: { mode }, posConfigMissing: false });
  const unknown = { posConfig: null, posConfigMissing: false };
  // A desk without payments writes nothing at all.
  assert.equal(rememberDeskMode(storage, config('unpaid_service'), false), false);
  assert.equal(
    rememberDeskMode(storage, { posConfig: null, posConfigMissing: true }, false),
    false,
  );
  assert.equal(storage.data.size, 0);
  // pos_sale is kept for the next lock screen, also after a restart (read back from storage).
  assert.equal(rememberDeskMode(storage, config('pos_sale'), false), true);
  assert.equal(storage.data.get(DESK_MODE_KEY), 'pos_sale');
  assert.equal(storedDeskPaid(storage), true);
  // No session or a failed read is no answer: the last one stays.
  assert.equal(rememberDeskMode(storage, unknown, true), true);
  assert.equal(storage.data.get(DESK_MODE_KEY), 'pos_sale');
  // Back to unpaid (rollback, or 404 of an edge without schema026): today texts again.
  assert.equal(rememberDeskMode(storage, config('unpaid_service'), true), false);
  assert.equal(storedDeskPaid(storage), false);
  assert.equal(rememberDeskMode(storage, config('pos_sale'), false), true);
  assert.equal(rememberDeskMode(storage, { posConfig: null, posConfigMissing: true }, true), false);
  assert.equal(storedDeskPaid(storage), false);
  // Blocked storage never breaks the screen; only the hint is lost after a restart.
  const blocked = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
  };
  assert.equal(storedDeskPaid(blocked), false);
  assert.equal(rememberDeskMode(blocked, config('pos_sale'), false), true);
  assert.equal(storedDeskPaid(undefined), false);
});

test('mode texts: a desk that sells shows the number of pos/config in today wording', () => {
  assert.deepEqual(deskTexts(true, '0.5.0', 2), {
    deskPrefix: 'Касса 2 · ',
    deskChip: ' · касса 2',
    appLine: 'Pick Chick POS 0.5.0',
  });
  assert.deepEqual(deskTexts(true, undefined, 99), {
    deskPrefix: 'Касса 99 · ',
    deskChip: ' · касса 99',
    appLine: 'Pick Chick POS',
  });
  // No number (an edge without 028, or not set yet) or a bad one: no number, as before.
  for (const number of [null, undefined, 0, 100, 2.5, '2'])
    assert.deepEqual(deskTexts(true, '0.5.0', number), deskTexts(true, '0.5.0'), String(number));
  assert.deepEqual(deskTexts(true, '0.5.0', null), {
    deskPrefix: '',
    deskChip: '',
    appLine: 'Pick Chick POS 0.5.0',
  });
  // Without payments the number is never used: today's «Касса 1».
  for (const number of [2, 99, null])
    assert.deepEqual(deskTexts(false, '0.5.0', number), {
      deskPrefix: TEST_TEXTS.deskPrefix,
      deskChip: TEST_TEXTS.deskChip,
      appLine: 'Pick Chick POS 0.5.0',
    });
});

test('mode texts: the lock screen keeps the number of the last pos_sale answer only', () => {
  const storage = memory();
  const config = (mode, desk_number) => ({
    posConfig: { mode, desk_number },
    posConfigMissing: false,
  });
  assert.equal(storedDeskNumber(storage), null);
  // A desk without payments writes nothing, even when its edge already numbers it; a desk that
  // sells on an edge without 028 has nothing to write.
  assert.equal(rememberDeskNumber(storage, config('unpaid_service', 2), null), null);
  assert.equal(
    rememberDeskNumber(storage, { posConfig: null, posConfigMissing: true }, null),
    null,
  );
  assert.equal(rememberDeskNumber(storage, config('pos_sale', null), null), null);
  assert.equal(storage.data.size, 0);
  // pos_sale with a number: kept in its own key and read back after a restart.
  assert.equal(rememberDeskNumber(storage, config('pos_sale', 2), null), 2);
  assert.deepEqual([...storage.data], [[DESK_NUMBER_KEY, '2']], 'the mode key is not touched');
  assert.equal(storedDeskNumber(storage), 2);
  // No answer (the lock, a failed read) and other modes keep it; the mode hint decides whether
  // it is shown.
  assert.equal(rememberDeskNumber(storage, { posConfig: null, posConfigMissing: false }, 2), 2);
  assert.equal(rememberDeskNumber(storage, config('unpaid_service', 3), 2), 2);
  assert.equal(storage.data.get(DESK_NUMBER_KEY), '2');
  // The operator renumbers or clears it: the next pos_sale answer says so.
  assert.equal(rememberDeskNumber(storage, config('pos_sale', 1), 2), 1);
  assert.equal(storedDeskNumber(storage), 1);
  assert.equal(rememberDeskNumber(storage, config('pos_sale', null), 1), null);
  assert.equal(storage.data.has(DESK_NUMBER_KEY), false);
  for (const bad of ['0', '100', '02', '2.5', 'x', '', ' 2']) {
    storage.data.set(DESK_NUMBER_KEY, bad);
    assert.equal(storedDeskNumber(storage), null, bad);
  }
  const blocked = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
    removeItem: () => {
      throw new Error('blocked');
    },
  };
  assert.equal(storedDeskNumber(blocked), null);
  assert.equal(rememberDeskNumber(blocked, config('pos_sale', 2), null), 2);
  assert.equal(rememberDeskNumber(blocked, config('pos_sale', null), 2), null);
  assert.equal(storedDeskNumber(undefined), null);
});

/** The desk line, chip and footer app.js renders: the model plus this desk's display hints. */
function deskScreen(hints) {
  let paid = storedDeskPaid(hints),
    number = storedDeskNumber(hints);
  return (model) => {
    paid = rememberDeskMode(hints, model.state, paid);
    number = rememberDeskNumber(hints, model.state, number);
    return deskTexts(deskSells(model, paid), '0.5.0', paid ? number : null);
  };
}

test('desk number on the screens: the session, the lock, a restart; no number and unpaid as today', async () => {
  const hints = memory();
  const numbered = {
    deskPrefix: 'Касса 2 · ',
    deskChip: ' · касса 2',
    appLine: 'Pick Chick POS 0.5.0',
  };
  const unnumbered = { deskPrefix: '', deskChip: '', appLine: 'Pick Chick POS 0.5.0' };
  const today = deskTexts(false, '0.5.0');
  const edge = saleEdge({ config: posConfigFor({ desk_number: 2 }) });
  // Before the first PIN login on this desk nothing is known: today's lock texts.
  assert.deepEqual(
    deskScreen(hints)(new PosController(edge.api, memory(), memory(), randomUUID)),
    today,
  );
  const model = await saleCashier(edge);
  const screen = deskScreen(hints);
  assert.equal(model.state.posConfig.desk_number, 2);
  assert.deepEqual(screen(model), numbered, 'opening screen and header');
  model.logout();
  assert.deepEqual(screen(model), numbered, 'the lock screen');
  // After a restart, before anyone logs in: the hint of the last pos_sale answer.
  const restarted = new PosController(edge.api, memory(), memory(), randomUUID);
  assert.deepEqual(deskScreen(hints)(restarted), numbered);
  // The session's first pos/config fails while GET ordering says pos_sale: the hint's number.
  const failing = {
    ...edge,
    api: async (path, auth, options = {}) => {
      if (path === 'pos/config') throw new ApiError('EDGE_UNREACHABLE', 503);
      const value = await edge.api(path, auth, options);
      return path === 'ordering' ? { ...value, pos_service_mode: 'pos_sale' } : value;
    },
  };
  const awaiting = await saleCashier(failing);
  assert.equal(awaiting.awaitingSale, true);
  assert.deepEqual(deskScreen(hints)(awaiting), numbered);
  assert.deepEqual(deskScreen(memory())(awaiting), unnumbered, 'no hint: no number');
  // Renumbered: the session's own answer wins over the hint at once.
  edge.edge.config = posConfigFor({ desk_number: 1 });
  const renumbered = await saleCashier(edge);
  assert.equal(deskScreen(hints)(renumbered).deskChip, ' · касса 1');
  assert.equal(storedDeskNumber(hints), 1);
  // An edge without 028 (no key) or a number cleared: a desk that sells without a number.
  edge.edge.config = posConfigFor();
  assert.deepEqual(screen(await saleCashier(edge)), unnumbered);
  assert.equal(hints.data.has(DESK_NUMBER_KEY), false);
  // Without payments (unpaid_service with a number, or 404): today's «Касса 1»,
  // on the session screens and on the next lock screen.
  edge.edge.config = posConfigFor({ desk_number: 2 });
  await saleCashier(edge).then(screen);
  for (const answer of [
    posConfigFor({ mode: 'unpaid_service', desk_number: 2 }),
    new ApiError('NOT_FOUND', 404),
  ]) {
    edge.edge.config = answer;
    const unpaid = await saleCashier(edge);
    assert.deepEqual(screen(unpaid), today);
    unpaid.logout();
    assert.deepEqual(screen(unpaid), today);
    assert.deepEqual(
      deskScreen(hints)(new PosController(edge.api, memory(), memory(), randomUUID)),
      today,
    );
    edge.edge.config = posConfigFor({ desk_number: 2 });
    await saleCashier(edge).then(screen);
  }
});

test('screens: a paid order row says its Webkassa receipt as the X report counts it', () => {
  const order = (execution_mode) => ({ order_id: randomUUID(), execution_mode });
  assert.deepEqual(receiptRow(order('unpaid_service'), undefined), {
    fiscalLabel: 'без чека',
    fiscal: 'var(--n300)',
  });
  assert.deepEqual(receiptRow(order(undefined), 'pending'), {
    fiscalLabel: 'без чека',
    fiscal: 'var(--n300)',
  });
  const paid = order('pos_sale');
  assert.deepEqual(
    ['pending', 'recorded', 'not_required', undefined].map((state) => receiptRow(paid, state)),
    [
      { fiscalLabel: 'не оформлен', fiscal: 'var(--orange)' },
      { fiscalLabel: 'оформлен', fiscal: '#0B7A3B' },
      { fiscalLabel: 'не нужен', fiscal: 'var(--n600)' },
      { fiscalLabel: '-', fiscal: 'var(--n300)' },
    ],
  );
  // The words of the X report line «Чеки Webkassa: оформлено …, не оформлено …, не нужен …».
  const line = reportLines({
    discrepancy_minor: null,
    terminal_discrepancy_minor: null,
    orders: { count: 3, voided_count: 0 },
    fiscal: { pending: 1, recorded: 1, not_required: 1 },
  }).find((text) => text.startsWith('Чеки Webkassa'));
  assert.equal(line, 'Чеки Webkassa: оформлено 1, не оформлено 1, не нужен 1');
});

/** A desk that sells, with the orders feed listing the sales of the synthetic edge. */
function feedEdge(edge) {
  return {
    ...edge,
    api: async (path, auth, options) =>
      path === 'orders'
        ? {
            orders: [...edge.edge.orders.values()].reverse(),
            server_time: new Date().toISOString(),
          }
        : edge.api(path, auth, options),
  };
}

test('ЗАКАЗЫ in the paid mode: each paid row is read once; a pending receipt again after the pause', async () => {
  const edge = saleEdge();
  const seller = await saleCashier(edge);
  for (const payment of [
    { method: 'cash', tendered_minor: '700000' },
    { method: 'chocofood', external_order_ref: 'CF-100' },
    { method: 'kaspi_manual' },
  ]) {
    await reviewed(seller, edge);
    await seller.sell(payment);
    assert.equal(seller.state.error, null, String(seller.state.error));
    seller.newDraft();
  }
  const [cash, choco, manual] = [...edge.edge.sales.values()];
  // The desk sold them: their receipts are known without any extra read.
  assert.deepEqual(seller.state.saleReceipts, {
    [cash.order_id]: 'pending',
    [choco.order_id]: 'not_required',
    [manual.order_id]: 'pending',
  });
  // The next cashier of the desk (a new session) reads each listed paid order once.
  let now = Date.now();
  const desk = feedEdge(edge);
  const model = await saleCashier(desk, memory(), memory(), { now: () => now });
  assert.deepEqual(model.state.saleReceipts, {});
  const ids = model.state.orders.map((o) => o.order_id);
  assert.deepEqual(ids, [manual.order_id, choco.order_id, cash.order_id], 'newest first');
  const reads = () => edge.calls.filter((c) => /^pos\/sales\/[0-9a-f-]+$/.test(c.path));
  const before = reads().length;
  await model.refreshSaleReceipts([...ids, randomUUID()]);
  assert.deepEqual(
    reads()
      .slice(before)
      .map((c) => c.path),
    ids.map((id) => `pos/sales/${id}`),
    'only listed paid orders, in the order of the rows',
  );
  assert.deepEqual(model.state.saleReceipts, {
    [cash.order_id]: 'pending',
    [choco.order_id]: 'not_required',
    [manual.order_id]: 'pending',
  });
  await model.refreshSaleReceipts(ids);
  assert.equal(reads().length, before + 3, 'nothing again before the pause');
  // The other desk records the cash receipt in Webkassa; after the pause only pending ones
  // are read again, and the cash one turns "оформлен".
  Object.assign(cash.fiscal[0], { state: 'recorded', receipt_number: 'TEST-WK-1', version: 2 });
  now += POS_CONFIG_POLL_MS;
  await model.refreshSaleReceipts(ids);
  assert.deepEqual(
    reads()
      .slice(before + 3)
      .map((c) => c.path),
    [`pos/sales/${manual.order_id}`, `pos/sales/${cash.order_id}`],
  );
  assert.equal(model.state.saleReceipts[cash.order_id], 'recorded');
  // A pending receipt on this shift's list needs no read: the list says it.
  now += POS_CONFIG_POLL_MS;
  await model.refreshFiscal();
  await model.refreshSaleReceipts(ids);
  assert.equal(reads().length, before + 5, 'recorded and not required stay; pending is listed');
  assert.equal(model.state.saleReceipts[manual.order_id], 'pending');
  // A read that fails is asked again only after the pause; the row keeps "-".
  const failing = feedEdge({
    ...edge,
    api: async (path, auth, options) => {
      if (/^pos\/sales\/[0-9a-f-]+$/.test(path)) throw new ApiError('EDGE_TIMEOUT', 504);
      return edge.api(path, auth, options);
    },
  });
  const other = await saleCashier(failing, memory(), memory(), { now: () => now });
  await other.refreshSaleReceipts(ids);
  await other.refreshSaleReceipts(ids);
  assert.deepEqual(other.state.saleReceipts, {});
  assert.equal(other.state.error, null, 'best effort: no error toast for a background read');
  // Leaving the paid mode forgets them.
  edge.edge.config = new ApiError('NOT_FOUND', 404);
  await model.refreshPosConfig(true);
  assert.equal(model.saleMode, false);
  assert.deepEqual(model.state.saleReceipts, {});
});

test('ЗАКАЗЫ in the paid mode: at most RECEIPT_READS reads per refresh; none without payments', async () => {
  const edge = saleEdge();
  const seller = await saleCashier(edge);
  for (let n = 0; n < RECEIPT_READS + 2; n++) {
    await reviewed(seller, edge);
    await seller.sell({ method: 'cash', tendered_minor: '700000' });
    seller.newDraft();
  }
  const desk = feedEdge(edge);
  const model = await saleCashier(desk);
  const ids = model.state.orders.map((o) => o.order_id);
  assert.equal(ids.length, RECEIPT_READS + 2);
  const reads = () => edge.calls.filter((c) => /^pos\/sales\/[0-9a-f-]+$/.test(c.path)).length;
  const before = reads();
  await model.refreshSaleReceipts(ids);
  assert.equal(reads() - before, RECEIPT_READS);
  await model.refreshSaleReceipts(ids);
  assert.equal(reads() - before, RECEIPT_READS + 2, 'the rest at the next refresh');
  assert.equal(Object.keys(model.state.saleReceipts).length, RECEIPT_READS + 2);
  // An edge without paid sales (pos/config 404): the same rows ask nothing.
  const f = fixture();
  const calls = [];
  const unpaid = new PosController(
    async (path, auth, options) => {
      calls.push(path);
      if (path === 'pos/config') throw new ApiError('NOT_FOUND', 404);
      return f.api(path, auth, options);
    },
    memory(),
    memory(),
    randomUUID,
  );
  await unpaid.login(JSON.stringify(f.credential));
  const asked = calls.length;
  await unpaid.refreshSaleReceipts(ids);
  assert.equal(calls.length, asked);
});

test('ЗАКАЗЫ in the paid mode: one receipt read at a time on a slow gateway', async () => {
  // Review 07.11 R3: the 3 s refresh does not wait; a second call must not read the same ids.
  const edge = saleEdge();
  const seller = await saleCashier(edge);
  for (let n = 0; n < 3; n++) {
    await reviewed(seller, edge);
    await seller.sell({ method: 'cash', tendered_minor: '700000' });
    seller.newDraft();
  }
  const held = [];
  const slow = feedEdge({
    ...edge,
    api: async (path, auth, options) => {
      if (/^pos\/sales\/[0-9a-f-]+$/.test(path)) await new Promise((resolve) => held.push(resolve));
      return edge.api(path, auth, options);
    },
  });
  let now = Date.now();
  const model = await saleCashier(slow, memory(), memory(), { now: () => now });
  const ids = model.state.orders.map((o) => o.order_id);
  const reads = () => edge.calls.filter((c) => /^pos\/sales\/[0-9a-f-]+$/.test(c.path)).length;
  const before = reads();
  const first = model.refreshSaleReceipts(ids);
  await nextTurn();
  assert.equal(held.length, 1, 'the first read is on its way');
  // The next refreshes while it runs return at once and ask nothing.
  await model.refreshSaleReceipts(ids);
  await model.refreshSaleReceipts(ids);
  assert.equal(held.length, 1);
  // The running call reads each listed paid order once, one after another.
  const release = async (total) => {
    for (let n = 0; n < 50 && reads() - before < total; n++) {
      held.shift()?.();
      await nextTurn();
    }
  };
  await release(3);
  await first;
  assert.equal(reads() - before, 3);
  assert.deepEqual(Object.values(model.state.saleReceipts), ['pending', 'pending', 'pending']);
  // Once it is done the next call runs again: after the pause the pending ones are read.
  now += POS_CONFIG_POLL_MS;
  const again = model.refreshSaleReceipts(ids);
  await nextTurn();
  await release(6);
  await again;
  assert.equal(reads() - before, 6);
});

test('screens: «Чек» of a paid row: the Webkassa entry of a receipt to punch, else the order ticket', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const printer = printerBridge();
  const { view, ops, said } = wiredScreens(model, printer);
  await reviewed(model, edge, 'takeaway');
  await model.sell({ method: 'kaspi_manual' });
  const sale = model.state.sale;
  model.newDraft();
  // Not punched yet: the card of the order opens at the number entry, nothing is printed.
  await ops.printReceipt(sale.order_id);
  assert.equal(ops.state.card?.mode, 'view', 'the card shows its Webkassa receipt');
  assert.deepEqual(
    ops.cardValues().opsCardReceipts.map((r) => [r.text, r.action]),
    [['Чек продажи · 6 990 ₸ · не оформлен', 'Внести номер']],
  );
  assert.equal(view.state.entry?.purpose, 'fiscalNumber');
  assert.equal(view.values().saleEntryTitle, 'Номер чека Webkassa');
  assert.deepEqual(printer.calls, [], 'no paper the cashier did not ask for');
  view.setState({ entry: { ...view.state.entry, value: 'WK-7' } });
  await view.saveEntry();
  assert.equal(said.at(-1), 'Номер чека Webkassa сохранён');
  assert.equal(model.state.saleReceipts[sale.order_id], 'recorded', 'the row says оформлен');
  ops.closeCard();
  // Punched (or not needed): «Чек» prints «Чек заказа (не фискальный)» once.
  await ops.printReceipt(sale.order_id);
  assert.equal(ops.state.card?.mode, 'view');
  assert.equal(view.state.entry, null);
  assert.equal(printer.calls.length, 1);
  const [kind, ticket] = printer.calls[0];
  assert.equal(kind, 'print');
  assert.equal(ticket.title, 'Чек заказа (не фискальный)');
  assert.equal(ticket.display_number, sale.display_number);
  assert.deepEqual(parseTicket(ticket), ticket);
  assert.equal(said.at(-1), 'Отправлено на печать');
  // Without a printer the card still opens and the desk says so; nothing claims a test mode.
  const bare = wiredScreens(model, undefined);
  await bare.ops.printReceipt(sale.order_id);
  assert.equal(bare.ops.state.card?.mode, 'view');
  assert.equal(bare.said.at(-1), 'Печать не настроена');
  assert.ok(![...said, ...bare.said].some((t) => /тест/i.test(t)), bare.said.join(' | '));
  // A cancelled order prints nothing by itself: its card has the slip of the void.
  bare.ops.closeCard();
  const voided = edge.edge.orders.get(sale.order_id);
  Object.assign(voided, {
    state: 'cancelled',
    version: voided.version + 1,
    fulfillment_state: 'cancelled',
    fulfillment: { ...voided.fulfillment, version: 2, state: 'cancelled' },
    cancellation_reason: 'Синтетическая отмена',
  });
  const quiet = printerBridge();
  const after = wiredScreens(model, quiet);
  await after.ops.printReceipt(sale.order_id);
  assert.equal(after.ops.state.card?.mode, 'view');
  assert.equal(after.view.state.entry, null);
  assert.deepEqual(quiet.calls, []);
});

test('web POS publishes the app version for the lock screen only when it is given', async () => {
  const { createPosServer } = await import('../../apps/pos/server.mjs');
  for (const bad of ['', '0.5', '0.5.0+build', 5, '1.0.0 '])
    assert.throws(() => createPosServer({ appVersion: bad }), /app version/, String(bad));
  for (const [options, expected] of [
    [{}, undefined],
    [{ appVersion: '0.5.0' }, '0.5.0'],
  ]) {
    const pos = createPosServer({ edgePort: 9, ...options });
    await new Promise((resolve) => pos.listen(0, '127.0.0.1', resolve));
    try {
      const config = await (
        await fetch(`http://127.0.0.1:${pos.address().port}/config.json`)
      ).json();
      assert.equal(config.appVersion, expected);
      if (expected === undefined)
        assert.deepEqual(Object.keys(config).sort(), ['branchLabel', 'categories']);
    } finally {
      await new Promise((resolve) => pos.close(resolve));
    }
  }
});

// ADR-0017: the amount goes to the Kaspi Smart POS of this desk; its success makes the sale.
function terminalEdge() {
  const base = saleEdge({ config: { ...posConfigFor(), kaspi_terminal_link: true } });
  const terminal = { attempts: new Map(), next: [], posts: [] };
  const api = async (path, auth, options = {}) => {
    if (path === 'pos/terminal-payments' && options.method === 'POST') {
      base.calls.push({ path, ...globalThis.structuredClone(options) });
      terminal.posts.push(globalThis.structuredClone(options));
      assert.ok(options.key, 'sent with an Idempotency-Key');
      const attempt = {
        attempt_id: randomUUID(),
        quote_id: options.body.quote_id,
        terminal_id: randomUUID(),
        amount_minor: options.body.amount_minor,
        state: 'wait',
        sub_status: null,
        transaction_id: null,
        payment_method: null,
        message: null,
        order_id: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      terminal.attempts.set(attempt.attempt_id, attempt);
      return attempt;
    }
    if (path === 'pos/terminal-payments/open') return { items: terminal.open ?? [] };
    if (path.startsWith('pos/terminal-payments/')) {
      base.calls.push({ path, ...globalThis.structuredClone(options) });
      const attempt = terminal.attempts.get(path.split('/')[2]);
      if (!attempt) throw new ApiError('NOT_FOUND', 404);
      const step = terminal.next.shift();
      if (step) Object.assign(attempt, step);
      return attempt;
    }
    if (path === 'pos/sales' && options.method === 'POST') {
      for (const t of options.body.tenders)
        if (t.attempt_id) {
          const attempt = terminal.attempts.get(t.attempt_id);
          assert.equal(attempt.state, 'success', 'only a paid attempt is sold');
          assert.equal(attempt.quote_id, options.body.quote_id);
        }
    }
    return base.api(path, auth, options);
  };
  return { ...base, api, terminal };
}

test('Kaspi terminal linked: send the amount, poll, success sells without a tap', async () => {
  const edge = terminalEdge(),
    storage = memory();
  const model = await saleCashier(edge, storage);
  assert.equal(model.state.posConfig.kaspi_terminal_link, true);
  await reviewed(model, edge, 'takeaway');
  const quote = model.state.quote;
  await model.sendToTerminal();
  assert.equal(model.state.error, null, String(model.state.error));
  assert.deepEqual(
    edge.terminal.posts.map((p) => p.body),
    [{ quote_id: quote.quote_id, amount_minor: quote.total_minor }],
  );
  assert.equal(model.state.terminal.state, 'wait');
  assert.equal(model.terminalHold, true);
  // While the terminal decides the cart stays as it is and no second amount is sent.
  model.quantity(edge.item.variant_id, 2);
  assert.equal(model.state.error.message, 'TERMINAL_IN_PROGRESS');
  await model.sendToTerminal();
  assert.equal(edge.terminal.posts.length, 1);
  assert.equal(edge.edge.posts.length, 0);
  // Still waiting: nothing is sold.
  await model.checkTerminalPayment();
  assert.equal(edge.edge.posts.length, 0);
  edge.terminal.next.push({ state: 'success', transaction_id: '1234567890', payment_method: 'qr' });
  await model.checkTerminalPayment();
  const attempt = [...edge.terminal.attempts.values()][0];
  assert.deepEqual(posted(edge), [
    {
      quote_id: quote.quote_id,
      service_mode_confirmed: true,
      order_repeated: true,
      tenders: [
        {
          method: 'kaspi_terminal',
          amount_minor: quote.total_minor,
          attempt_id: attempt.attempt_id,
        },
      ],
    },
  ]);
  assert.equal(model.state.pending, null);
  assert.ok(model.state.sale, 'the sale is made, so the kitchen gets the order');
  assert.equal(model.state.terminal, null);
  assert.equal(model.terminalHold, false);
});

test('Kaspi terminal linked: a declined or undelivered amount is sent again only by the cashier', async () => {
  const edge = terminalEdge();
  const model = await saleCashier(edge);
  await reviewed(model, edge, 'dine_in');
  await model.sendToTerminal();
  edge.terminal.next.push({ state: 'fail', message: 'Операция отклонена' });
  await model.checkTerminalPayment();
  assert.equal(model.state.terminal.state, 'fail');
  assert.equal(model.terminalHold, false);
  await model.checkTerminalPayment();
  assert.equal(edge.edge.posts.length, 0, 'a declined amount never sells');
  assert.equal(
    edge.calls.filter((c) => c.path.startsWith('pos/terminal-payments/')).length,
    1,
    'a finished attempt is not asked again',
  );
  await model.sendToTerminal();
  assert.equal(edge.terminal.posts.length, 2);
  // Lost answer: the screen falls back to the manual confirmation; nothing is resent.
  edge.terminal.next.push({ state: 'lost' });
  await model.checkTerminalPayment();
  assert.equal(model.state.terminal.state, 'lost');
  assert.equal(edge.terminal.posts.length, 2);
  // A stale or foreign attempt id is refused before anything is sent.
  await model.sell({ method: 'kaspi_terminal', attempt_id: randomUUID() });
  assert.equal(model.state.error.message, 'TERMINAL_ATTEMPT_INVALID');
  assert.equal(edge.edge.posts.length, 0);
  model.dismissTerminal();
  assert.equal(model.state.terminal, null);
});

test('Kaspi terminal linked: a restart while the guest pays finds the amount and sells it (audit 26.11 P0-4)', async () => {
  const edge = terminalEdge(),
    storage = memory();
  const first = await saleCashier(edge, storage);
  await reviewed(first, edge, 'takeaway');
  const quote = first.state.quote;
  await first.sendToTerminal();
  assert.equal(first.terminalHold, true);
  // The cashier cannot lock the desk while the amount is on the terminal.
  first.logout();
  assert.equal(first.state.error.message, 'TERMINAL_IN_PROGRESS');
  assert.ok(first.state.actor);
  // The window crashes: a new controller on the same journal, same desk and cashier.
  const second = await saleCashier(edge, storage);
  assert.equal(second.state.error, null, String(second.state.error));
  assert.equal(second.state.terminal?.state, 'wait');
  assert.equal(second.state.quote?.quote_id, quote.quote_id);
  assert.equal(second.reviewed, true);
  assert.equal(second.terminalHold, true);
  // Never a second amount for the same order.
  await second.sendToTerminal();
  assert.equal(edge.terminal.posts.length, 1);
  edge.terminal.next.push({ state: 'success', transaction_id: '777', payment_method: 'qr' });
  await second.checkTerminalPayment();
  const attempt = [...edge.terminal.attempts.values()][0];
  assert.deepEqual(
    posted(edge).map((b) => b.tenders),
    [
      [
        {
          method: 'kaspi_terminal',
          amount_minor: quote.total_minor,
          attempt_id: attempt.attempt_id,
        },
      ],
    ],
  );
  assert.ok(second.state.sale, 'the guest who paid gets the order');
  // The hold is gone with the sale: a third start finds nothing to resume.
  const third = await saleCashier(edge, storage);
  assert.equal(third.state.terminal, null);
  assert.equal(third.state.quote, null);
});

test('Kaspi terminal linked: a declined amount found after a restart is dropped (audit 26.11 P0-4)', async () => {
  const edge = terminalEdge(),
    storage = memory();
  const first = await saleCashier(edge, storage);
  await reviewed(first, edge, 'dine_in');
  await first.sendToTerminal();
  const attempt = [...edge.terminal.attempts.values()][0];
  Object.assign(attempt, { state: 'fail', message: 'Операция отклонена' });
  const second = await saleCashier(edge, storage);
  assert.equal(second.state.terminal, null);
  assert.equal(second.terminalHold, false);
  const third = await saleCashier(edge, storage);
  assert.equal(
    edge.calls.filter((c) => c.path === `pos/terminal-payments/${attempt.attempt_id}`).length,
    1,
    'the dropped hold is not asked about again',
  );
  assert.equal(third.state.terminal, null);
});

test('Kaspi terminal linked: another operation of the desk shows in the header and is polled (audit 26.11 P0-4)', async () => {
  const edge = terminalEdge();
  const model = await saleCashier(edge);
  const foreign = {
    attempt_id: randomUUID(),
    quote_id: randomUUID(),
    terminal_id: randomUUID(),
    amount_minor: '150000',
    state: 'wait',
    sub_status: null,
    transaction_id: null,
    payment_method: null,
    message: null,
    order_id: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  edge.terminal.attempts.set(foreign.attempt_id, foreign);
  edge.terminal.open = [foreign];
  await model.refreshTerminalRecovery();
  assert.equal(model.terminalRecovery, 'Терминал Kaspi занят: идёт оплата другого заказа');
  assert.equal(
    connectionLabel({ ...model.state, terminalRecovery: model.terminalRecovery }).tone,
    'down',
  );
  assert.ok(
    edge.calls.some((c) => c.path === `pos/terminal-payments/${foreign.attempt_id}`),
    'the edge is asked to check the terminal',
  );
  edge.terminal.open = [{ ...foreign, state: 'success', transaction_id: '9' }];
  await model.refreshTerminalRecovery();
  assert.match(model.terminalRecovery, /^Оплачено на терминале .* без заказа/);
  edge.terminal.open = [];
  await model.refreshTerminalRecovery();
  assert.equal(model.terminalRecovery, null);
});

test('a point on the Webkassa TEST register says so in the header (audit 26.11 P0-2)', async () => {
  const base = saleEdge();
  let answer = { environment: 'test' };
  const edge = {
    ...base,
    api: async (path, auth, options = {}) => {
      if (path === 'pos/webkassa') {
        if (answer === null) throw new ApiError('NOT_FOUND', 404);
        return answer;
      }
      return base.api(path, auth, options);
    },
  };
  const model = await saleCashier(edge);
  await model.refreshWebkassaRegister();
  assert.equal(model.state.webkassaEnvironment, 'test');
  assert.deepEqual(connectionLabel(model.state), {
    label: 'Webkassa: тестовая касса, чеки не уходят в ОФД',
    tone: 'warn',
  });
  answer = { environment: 'live' };
  await model.refreshWebkassaRegister();
  assert.equal(connectionLabel(model.state).tone, 'ok');
  // An older point server (404) or Webkassa off: no line.
  answer = null;
  await model.refreshWebkassaRegister();
  assert.equal(model.state.webkassaEnvironment, null);
});

test('Kaspi terminal linked: the pay screen sends, waits and blocks going back', async () => {
  const edge = terminalEdge();
  const model = await saleCashier(edge);
  const said = [];
  const view = new SaleView(model, { guard: (fn) => fn, say: (t) => said.push(t) });
  await reviewed(model, edge, 'takeaway');
  view.setState({ screen: 'pay', method: 'kaspi_terminal' });
  let values = view.payValues();
  assert.match(values.salePayLabel, /^Отправить .* на терминал$/);
  assert.equal(values.saleTerminalDeclineLabel, 'Другой способ оплаты');
  await values.salePayConfirm();
  values = view.payValues();
  assert.equal(values.salePayLabel, 'Ждём оплату на терминале…');
  // 23.11: while the guest pays nothing on screen reads like the terminal's answer.
  assert.equal(values.saleTerminalDeclineLabel, false);
  assert.equal(values.salePayDisabled, 'true');
  view.values().salePayBack();
  assert.equal(view.state.screen, 'pay', 'the order stays on screen while the terminal decides');
  assert.equal(said.pop(), saleErrorMessage(new Error('TERMINAL_IN_PROGRESS')));
  edge.terminal.next.push({ state: 'success', transaction_id: '42', payment_method: 'card' });
  await view.tick();
  assert.equal(view.state.screen, 'done');
  assert.ok(model.state.sale);
  assert.equal(said.length, 0, said.join('; '));
});

// ---- 23.11 owner: «Заказы» lists every order of the branch for a day, a period or a month ----
const branchOrder = (over = {}) => ({
  order_id: randomUUID(),
  number: '12',
  created_at: '2026-11-23T05:00:00.000Z',
  channel: 'mobile',
  external_number: null,
  service_mode: 'takeaway',
  display_name: 'Аня',
  total_minor: '349000',
  state: 'ready',
  paid: true,
  desk: false,
  lines: [{ title: 'Комбо', quantity: 2 }],
  ...over,
});

test('days of ЗАКАЗЫ: never after today, a period up to 31 days, a month cut at today', () => {
  const today = '2026-11-23';
  assert.equal(normalizeRange({ mode: 'day', from: '2026-11-24', to: '2026-11-24' }, today), null);
  assert.deepEqual(normalizeRange({ mode: 'range', from: '2026-11-25', to: '2026-11-20' }, today), {
    mode: 'range',
    from: '2026-11-20',
    to: today,
  });
  assert.deepEqual(normalizeRange({ mode: 'range', from: '2026-11-05', to: '2026-11-05' }, today), {
    mode: 'day',
    from: '2026-11-05',
    to: '2026-11-05',
  });
  assert.equal(MAX_RANGE_DAYS, 31);
  assert.ok(normalizeRange({ mode: 'range', from: '2026-10-24', to: today }, today));
  assert.equal(normalizeRange({ mode: 'range', from: '2026-10-23', to: today }, today), null);
  assert.deepEqual(normalizeRange({ mode: 'month', from: '2026-11-01', to: '2026-11-30' }, today), {
    mode: 'month',
    from: '2026-11-01',
    to: today,
  });
  // «›» on today stays; «‹» goes back a day, a month, a period of the same length.
  const day = { mode: 'day', from: today, to: today };
  assert.equal(stepRange(day, 1, today), null);
  assert.deepEqual(stepRange(day, -1, today), {
    mode: 'day',
    from: '2026-11-22',
    to: '2026-11-22',
  });
  const month = { mode: 'month', from: '2026-11-01', to: today };
  assert.deepEqual(stepRange(month, -1, today), {
    mode: 'month',
    from: '2026-10-01',
    to: '2026-10-31',
  });
  assert.equal(stepRange(month, 1, today), null);
  assert.deepEqual(
    stepRange({ mode: 'month', from: '2026-10-01', to: '2026-10-31' }, 1, today),
    month,
  );
  const week = { mode: 'range', from: '2026-11-17', to: today };
  assert.deepEqual(stepRange(week, -1, today), {
    mode: 'range',
    from: '2026-11-10',
    to: '2026-11-16',
  });
  assert.equal(stepRange(week, 1, today), null);
  assert.equal(rangeLabel(day), '23 ноября 2026');
  assert.equal(rangeLabel(week), '17 – 23 ноября 2026');
  assert.equal(rangeLabel(month), 'Ноябрь 2026');
  assert.equal(
    rangeLabel({ mode: 'range', from: '2026-10-28', to: '2026-11-03' }),
    '28 октября – 3 ноября 2026',
  );
  assert.deepEqual(
    quickRanges(today).map(([label, r]) => [label, r.from, r.to]),
    [
      ['Сегодня', today, today],
      ['Вчера', '2026-11-22', '2026-11-22'],
      ['7 дней', '2026-11-17', today],
      ['Этот месяц', '2026-11-01', today],
      ['Прошлый месяц', '2026-10-01', '2026-10-31'],
    ],
  );
  // November 2026 starts on a Sunday: six empty cells before the 1st.
  const weeks = monthGrid('2026-11');
  assert.deepEqual(weeks[0], [null, null, null, null, null, null, '2026-11-01']);
  assert.ok(weeks.every((w) => w.length === 7));
  assert.equal(weeks.flat().filter(Boolean).length, 30);
});

test('GET pos/branch-orders is checked field by field', () => {
  const ok = { from: '2026-11-01', to: '2026-11-23', truncated: false, orders: [branchOrder()] };
  const parsed = parseBranchOrders(ok, '2026-11-01', '2026-11-23');
  assert.equal(parsed.orders[0].channel, 'mobile');
  assert.equal(parsed.orders[0].lines[0].title, 'Комбо');
  assert.throws(() => parseBranchOrders(ok, '2026-11-02', '2026-11-23'), /INVALID_RESPONSE/);
  // Wolt (edge 034) is a delivery channel of the branch like Glovo.
  assert.equal(
    parseBranchOrders({ ...ok, orders: [branchOrder({ channel: 'wolt' })] }, ok.from, ok.to)
      .orders[0].channel,
    'wolt',
  );
  for (const bad of [
    { channel: 'chocofood' },
    { total_minor: '-1' },
    { total_minor: 12 },
    { created_at: 'вчера' },
    { order_id: null },
    { lines: null },
  ])
    assert.throws(
      () => parseBranchOrders({ ...ok, orders: [branchOrder(bad)] }, ok.from, ok.to),
      /INVALID_RESPONSE/,
      JSON.stringify(bad),
    );
  // Unknown extra text is cut to null, not shown.
  const long = parseBranchOrders(
    { ...ok, orders: [branchOrder({ display_name: 'x'.repeat(41), number: null })] },
    ok.from,
    ok.to,
  );
  assert.equal(long.orders[0].display_name, null);
  assert.equal(long.orders[0].number, null);
});

test('ЗАКАЗЫ reads the whole branch; an edge without the route keeps the desk list', async () => {
  const edge = saleEdge();
  const app = branchOrder();
  let answer = 'ok';
  const calls = [];
  const branchEdge = {
    ...edge,
    api: async (path, auth, options) => {
      if (!path.startsWith('pos/branch-orders')) return edge.api(path, auth, options);
      calls.push(path);
      if (answer === 'missing') throw new ApiError('NOT_FOUND', 404);
      if (answer === 'down') throw new ApiError('UNAVAILABLE', 503);
      return { from: '2026-11-01', to: '2026-11-23', truncated: false, orders: [app] };
    },
  };
  const model = await saleCashier(branchEdge);
  assert.equal(model.state.branchOrders, null);
  await model.refreshBranchOrders('2026-11-01', '2026-11-23');
  assert.deepEqual(calls, ['pos/branch-orders?from=2026-11-01&to=2026-11-23']);
  assert.equal(model.state.branchOrders.orders[0].order_id, app.order_id);
  // Not a day: nothing is asked.
  await model.refreshBranchOrders('1 ноября', '2026-11-23');
  assert.equal(calls.length, 1);
  // A dropped connection keeps the last list and the error banner stays away.
  answer = 'down';
  await model.refreshBranchOrders('2026-11-01', '2026-11-23');
  assert.equal(model.state.branchOrders.orders.length, 1);
  assert.equal(model.state.error, null);
  // A cashier server still without the route: the desk list, and no more asks.
  answer = 'missing';
  await model.refreshBranchOrders('2026-11-01', '2026-11-23');
  assert.equal(model.state.branchOrdersMissing, true);
  await model.refreshBranchOrders('2026-11-01', '2026-11-23');
  assert.equal(calls.length, 3);
  assert.equal(model.state.error, null);
});

// ---- Register settings («Справочники кассы», edge 031) --------------------------------------

const REGISTER_SETTINGS = {
  version: 3,
  payment_names: {
    cash: 'Наличка',
    kaspi_terminal: 'Каспи QR',
    kaspi_manual: 'Kaspi вручную',
    aggregator_yandex_eda: 'Яндекс Еда',
    aggregator_glovo: 'Glovo',
    chocofood: 'ChocoFood',
    staff_meal: 'Питание сотрудника',
    marketing: 'Маркетинг',
  },
  payment_order: [
    'kaspi_terminal',
    'cash',
    'chocofood',
    'kaspi_manual',
    'marketing',
    'staff_meal',
    'aggregator_yandex_eda',
    'aggregator_glovo',
  ],
  removal_reasons: [
    { code: 'defect', name: 'Брак', writeoff: true },
    { code: 'guest_changed_mind', name: 'Гость передумал', writeoff: false },
  ],
  cash_types: [
    { code: 'petty_cash', name: 'Подотчёт', direction: 'out' },
    { code: 'change_in', name: 'Размен из банка', direction: 'in' },
  ],
};

test('register settings: the pos/config parser keeps a valid version and drops a malformed one', () => {
  const base = posConfigFor();
  assert.equal(parsePosConfig(base).register_settings, null, 'absent: none');
  assert.equal(parsePosConfig({ ...base, register_settings: null }).register_settings, null);
  assert.deepEqual(
    parsePosConfig({ ...base, register_settings: REGISTER_SETTINGS }).register_settings,
    REGISTER_SETTINGS,
  );
  const broken = [
    { ...REGISTER_SETTINGS, version: 0 },
    { ...REGISTER_SETTINGS, payment_names: { cash: ' ' } },
    { ...REGISTER_SETTINGS, payment_order: ['cash', 'cash'] },
    { ...REGISTER_SETTINGS, removal_reasons: [{ code: 'Брак', name: 'Брак', writeoff: true }] },
    { ...REGISTER_SETTINGS, removal_reasons: [{ code: 'defect', name: 'Брак' }] },
    { ...REGISTER_SETTINGS, cash_types: [{ code: 'x1', name: 'Подотчёт', direction: 'up' }] },
    'settings',
  ];
  for (const value of broken)
    assert.equal(
      parsePosConfig({ ...base, register_settings: value }).register_settings,
      null,
      'a malformed version never refuses the config; the desk keeps today',
    );
});

test('register settings: payment names, order, reasons and cash choices; null keeps today', () => {
  const none = posConfigFor({ register_settings: null });
  const set = { register_settings: REGISTER_SETTINGS };
  assert.equal(paymentName(none, 'kaspi_terminal'), 'Kaspi терминал');
  assert.equal(paymentName(set, 'kaspi_terminal'), 'Каспи QR');
  assert.deepEqual(paymentOrder(none, ['cash', 'kaspi_terminal']), ['cash', 'kaspi_terminal']);
  assert.deepEqual(paymentOrder(set, ['cash', 'staff_meal', 'kaspi_terminal']), [
    'kaspi_terminal',
    'cash',
    'staff_meal',
  ]);
  assert.deepEqual(
    removalReasons(none).map((r) => r.name),
    [
      'Гость передумал',
      'Неверный заказ',
      'Качество блюда',
      'Агрегатор отменил',
      'Ошибка кассира',
      'Другое',
    ],
  );
  assert.deepEqual(removalReasons(set), [
    { code: 'defect', name: 'Брак' },
    { code: 'guest_changed_mind', name: 'Гость передумал' },
  ]);
  assert.equal(reasonName(set, 'defect'), 'Брак');
  assert.equal(reasonName(set, 'quality'), 'Качество блюда', 'a hidden built-in keeps its name');
  assert.equal(reasonName(none, 'old_custom'), 'old_custom');
  assert.deepEqual(cashChoices(none, 'in'), [{ label: 'Размен' }, { label: 'Пополнение' }]);
  assert.deepEqual(cashChoices(none, 'out'), [
    { label: 'Инкассация' },
    { label: 'Выдача размена' },
  ]);
  assert.deepEqual(cashChoices(set, 'out'), [{ label: 'Подотчёт', type_code: 'petty_cash' }]);
  assert.deepEqual(
    cashChoices({ register_settings: { ...REGISTER_SETTINGS, cash_types: [] } }, 'in'),
    [{ label: 'Размен' }, { label: 'Пополнение' }],
    'no active type of a direction: today presets',
  );
  assert.deepEqual(cashMovementBody('in', '1000', { label: 'Размен' }), {
    direction: 'in',
    amount_minor: '1000',
    reason: 'Размен',
  });
  assert.deepEqual(
    cashMovementBody('out', '5000', { label: 'Подотчёт', type_code: 'petty_cash' }, ' Ивану '),
    { direction: 'out', amount_minor: '5000', reason: 'Ивану', type_code: 'petty_cash' },
  );
  assert.equal(cashMovementText({ direction: 'in', reason: 'Размен' }), 'Внесение · Размен');
  assert.equal(
    cashMovementText({
      direction: 'out',
      reason: 'Подотчёт',
      type_code: 'petty_cash',
      type_name: 'Подотчёт',
    }),
    'Подотчёт',
  );
  assert.equal(
    cashMovementText({ direction: 'out', reason: 'Ивану', type_code: 'gone' }),
    'Изъятие · Ивану',
    'a type of an older version without a name',
  );
  assert.equal(paymentTiles(none), paymentTiles(posConfigFor()), 'null: the built-in tiles');
});

test('screens: register settings order and name the payment tiles; «Смешанная» follows its methods', async () => {
  const edge = saleEdge({ config: posConfigFor({ register_settings: REGISTER_SETTINGS }) });
  const model = await saleCashier(edge);
  const { view } = screens(model);
  await reviewed(model, edge);
  view.setState({ screen: 'pay' });
  const labels = view.values().saleTiles.map((t) => t.label);
  assert.deepEqual(labels, [
    'КАСПИ QR',
    'НАЛИЧКА',
    'CHOCOFOOD',
    'KASPI ВРУЧНУЮ',
    'СМЕШАННАЯ',
    'МАРКЕТИНГ',
    'ПИТАНИЕ СОТРУДНИКА',
  ]);
  assert.ok(!labels.some((l) => /тест|test/i.test(l)));
  // The same desk without a version: today's tiles, byte for byte.
  const plain = saleEdge({ config: posConfigFor({ register_settings: null }) });
  const today = await saleCashier(plain);
  const other = screens(today);
  await reviewed(today, plain);
  other.view.setState({ screen: 'pay' });
  assert.deepEqual(
    other.view.values().saleTiles.map((t) => t.label),
    [
      'НАЛИЧНЫЕ',
      'KASPI ТЕРМИНАЛ',
      'KASPI ВРУЧНУЮ',
      'СМЕШАННАЯ',
      'CHOCOFOOD',
      'ПИТАНИЕ СОТРУДНИКА',
      'МАРКЕТИНГ',
    ],
  );
});

test('register settings: void with a back-office reason; a hidden one is refused; REASON_UNKNOWN ends the command', async () => {
  const edge = saleEdge({ config: posConfigFor({ register_settings: REGISTER_SETTINGS }) });
  const model = await saleCashier(edge);
  const { ops } = opsScreens(model);
  const id = await soldAndOpened(model, edge);
  await ops.openCard(id);
  await ops.templateValues(legacyShift, 'orders').opsCardVoidPick();
  assert.deepEqual(
    ops.templateValues(legacyShift, 'orders').opsReasons.map((r) => r.label),
    ['Брак', 'Гость передумал'],
  );
  await model.voidSale({ reason_code: 'quality', reason: 'Качество блюда' });
  assert.equal(model.state.error.message, 'REFUND_REASON_REQUIRED', 'not active in the version');
  await model.requestApproval(MANAGER_PIN, 'void', voidSubject(model.state.sale));
  // The edge has a newer version without «Брак»: the definite refusal ends the key.
  edge.edge.opReject = new ApiError('REASON_UNKNOWN', 409);
  const reads = edge.calls.filter((c) => c.path === 'pos/config').length;
  edge.edge.config = posConfigFor({
    register_settings: { ...REGISTER_SETTINGS, version: 4, removal_reasons: [] },
  });
  await model.voidSale({ reason_code: 'defect', reason: 'Брак', fiscal_sale_issued: false });
  assert.equal(model.state.error.message, 'REASON_UNKNOWN');
  assert.equal(
    saleErrorMessage(model.state.error),
    'Эта причина больше не действует - выберите другую',
  );
  assert.equal(model.state.pending, null, 'the command is over');
  assert.equal(lastOp(edge).body.reason_code, 'defect');
  assert.ok(edge.calls.filter((c) => c.path === 'pos/config').length > reads, 'config read again');
  assert.equal(model.state.posConfig.register_settings.version, 4);
  // No active reason left: the void card offers none, so nothing can be sent.
  assert.deepEqual(removalReasons(model.state.posConfig), []);
});

test('register settings: a custom reason code reaches the edge and the journal accepts it', async () => {
  const edge = saleEdge({ config: posConfigFor({ register_settings: REGISTER_SETTINGS }) }),
    storage = memory();
  const model = await saleCashier(edge, storage);
  const id = await soldAndOpened(model, edge);
  await model.requestApproval(MANAGER_PIN, 'void', voidSubject(model.state.sale));
  await model.voidSale({ reason_code: 'defect', reason: 'Брак', fiscal_sale_issued: false });
  assert.equal(model.state.error, null, String(model.state.error));
  assert.equal(lastOp(edge).path, `pos/sales/${id}/void`);
  assert.equal(lastOp(edge).body.reason_code, 'defect');
  assert.equal(model.state.order.state, 'cancelled');
  // A desk journal written with a custom code survives a restart.
  const restored = await saleCashier(edge, storage);
  assert.equal(restored.state.error, null, String(restored.state.error));
});

test('register settings: a typed cash movement sends type_code; an unknown type is refused', async () => {
  const f = fixture(),
    storage = memory();
  f.actor.role = 'shift_manager';
  f.credential.role = 'shift_manager';
  let config = posConfigFor({ register_settings: REGISTER_SETTINGS }),
    reject = null,
    answered = null;
  const moves = [];
  const api = async (path, auth, options = {}) => {
    if (path === 'pos/config') return config;
    if (path === `cash-shifts/${f.shift.shift_id}/movements`) {
      moves.push(globalThis.structuredClone(options));
      if (reject) throw reject;
      const move = {
        id: options.key,
        staff_id: f.actor.staff_id,
        ...options.body,
        created_at: new Date().toISOString(),
        ...(options.body.type_code ? { type_name: 'Подотчёт' } : {}),
      };
      answered = { ...f.shift, cash_movements: [move] };
      return answered;
    }
    return f.api(path, auth, options);
  };
  const model = new PosController(api, memory(), storage, randomUUID);
  await model.login(JSON.stringify(f.credential));
  assert.ok(model.state.shift, String(model.state.error));
  await model.moveCash('out', '5000', 'Ивану', 'unknown_type');
  assert.equal(model.state.error.message, 'CASH_TYPE_UNKNOWN', 'checked before sending');
  await model.moveCash('in', '5000', 'Подотчёт', 'petty_cash');
  assert.equal(model.state.error.message, 'CASH_TYPE_UNKNOWN', 'a type has one direction');
  assert.equal(moves.length, 0);
  let journaled;
  const write = storage.setItem;
  storage.setItem = (k, v) => {
    journaled ??= JSON.parse(v).pending;
    write(k, v);
  };
  await model.moveCash('out', '5000', 'Ивану', 'petty_cash');
  assert.equal(model.state.error, null, String(model.state.error));
  assert.deepEqual(moves[0].body, {
    direction: 'out',
    amount_minor: '5000',
    reason: 'Ивану',
    type_code: 'petty_cash',
  });
  assert.deepEqual(journaled.body, moves[0].body, 'the journal keeps the type');
  assert.equal(model.state.pending, null);
  assert.equal(cashMovementText(parseShift(answered).cash_movements[0]), 'Подотчёт · Ивану');
  // The edge has a newer version without the type: the key ends and the types are read again.
  reject = new ApiError('CASH_TYPE_UNKNOWN', 409);
  config = posConfigFor({
    register_settings: { ...REGISTER_SETTINGS, version: 4, cash_types: [] },
  });
  await model.moveCash('out', '5000', 'Ивану', 'petty_cash');
  assert.equal(model.state.error.message, 'CASH_TYPE_UNKNOWN');
  assert.equal(
    errorMessage(model.state.error),
    'Этот тип внесения или изъятия больше не действует - выберите другой',
  );
  assert.equal(model.state.pending, null);
  assert.equal(model.state.posConfig.register_settings.version, 4);
  assert.deepEqual(cashChoices(model.state.posConfig, 'out'), [
    { label: 'Инкассация' },
    { label: 'Выдача размена' },
  ]);
  // Without a version the movement is today's: three keys, no type.
  reject = null;
  config = posConfigFor({ register_settings: null });
  await model.refreshPosConfig(true);
  await model.moveCash('in', '2000', 'Размен');
  assert.equal(model.state.error, null, String(model.state.error));
  assert.deepEqual(moves.at(-1).body, { direction: 'in', amount_minor: '2000', reason: 'Размен' });
});

test('register settings: printed order tickets and X reports name payments like the screen', async () => {
  const edge = saleEdge({ config: posConfigFor({ register_settings: REGISTER_SETTINGS }) });
  const model = await saleCashier(edge);
  const printer = printerBridge();
  const { ops } = wiredScreens(model, printer);
  await reviewed(model, edge);
  await model.sell({ method: 'cash', tendered_minor: '700000' });
  await ops.printOrder();
  let ticket = printer.calls.at(-1)[1];
  assert.equal(ticket.kind, 'order');
  assert.deepEqual(
    ticket.tenders.map((t) => [t.method, t.label]),
    [['cash', 'Наличка']],
  );
  assert.deepEqual(parseTicket(ticket), ticket);
  model.newDraft();
  await ops.templateValues(legacyShift, 'shift').sayX();
  await ops.templateValues(legacyShift, 'shift').opsReportPrint();
  ticket = printer.calls.at(-1)[1];
  assert.equal(ticket.kind, 'x_report');
  assert.equal(ticket.tenders.find((t) => t.method === 'cash').label, 'Наличка');
  assert.deepEqual(parseTicket(ticket), ticket);
  // Without a name function the builders keep the built-in names.
  assert.equal(
    reportTicket(model.state.shiftReport, 'Касса').tenders.find((t) => t.method === 'cash').label,
    'Наличные',
  );
});

// ---- «Скидки на кассе» (edge 032): the «Скидка» button of the pay screen ---------------------

const ALWAYS = { start_at: null, end_at: null, weekdays: [1, 2, 3, 4, 5, 6, 7], hours: [] };
const posDiscount = (name, patch = {}) => ({
  id: randomUUID(),
  name,
  receipt_name: null,
  kind: 'percent',
  percent_bp: 1000,
  value_minor: null,
  min_order_minor: null,
  partial: false,
  channels: ['hall', 'yandex_eda', 'glovo'],
  schedule: ALWAYS,
  requires_manager_pin: false,
  combinable: true,
  ...patch,
});
/**
 * A paid-mode edge with discounts in pos/config that prices them like the edge (steps 6-8 on one
 * line: a percent rounded up to whole tenge, a fixed or typed amount, capped by the line) and
 * spends a 'discount' approval of exactly the chosen ids and the subtotal.
 */
function discountEdge({ serverTime = new Date().toISOString() } = {}) {
  const D = {
    ten: posDiscount('Десять процентов', { receipt_name: 'Скидка 10%' }),
    pin: posDiscount('Пятьсот с PIN', {
      kind: 'amount',
      percent_bp: null,
      value_minor: '50000',
      requires_manager_pin: true,
    }),
    open: posDiscount('FreedomSR', { kind: 'open_amount', percent_bp: null, combinable: false }),
    later: posDiscount('Новогодняя', {
      schedule: { ...ALWAYS, start_at: new Date(Date.now() + 12 * 3600000).toISOString() },
    }),
    glovo: posDiscount('Только Glovo', { channels: ['glovo'], partial: true }),
  };
  const edge = saleEdge({
    config: posConfigFor({
      server_time: serverTime,
      register_settings: { ...REGISTER_SETTINGS, discounts: Object.values(D) },
    }),
  });
  const plain = edge.api;
  edge.discounts = D;
  edge.quoteBodies = [];
  edge.api = async (path, auth, options = {}) => {
    if (path !== 'checkout/quotes') return plain(path, auth, options);
    edge.quoteBodies.push(globalThis.structuredClone(options.body));
    const { discounts, approval, ...cart } = options.body;
    const q = await plain(path, auth, { ...options, body: cart });
    if (!discounts) return q;
    const byId = new Map(Object.values(D).map((d) => [d.id, d]));
    const chosen = discounts.map((c) => byId.get(c.discount_id));
    if (chosen.length > 1 && chosen.some((d) => !d.combinable))
      throw new ApiError('DISCOUNT_NOT_COMBINABLE', 409);
    if (chosen.some((d) => d.requires_manager_pin)) {
      const issued = approval && edge.edge.approvals.get(approval.approval_id);
      if (!approval) throw new ApiError('APPROVAL_REQUIRED', 409);
      const subject = {
        discount_ids: chosen.map((d) => d.id.toLowerCase()).sort(),
        amount_minor: q.subtotal_minor,
      };
      if (
        !issued ||
        issued.action !== 'discount' ||
        JSON.stringify(issued.subject) !== JSON.stringify(subject) ||
        edge.edge.used.has(approval.approval_id)
      )
        throw new ApiError('APPROVAL_INVALID', 409);
      edge.edge.used.add(approval.approval_id);
    }
    let left = BigInt(q.subtotal_minor) / 100n;
    q.discounts = chosen.map((d, i) => {
      let units =
        d.kind === 'percent'
          ? (BigInt(q.subtotal_minor) * BigInt(d.percent_bp) + 999999n) / 1000000n
          : BigInt(d.kind === 'amount' ? d.value_minor : discounts[i].amount_minor) / 100n;
      if (d.kind === 'open_amount' && units > left)
        throw new ApiError('DISCOUNT_AMOUNT_INVALID', 400);
      if (units > left) units = left;
      left -= units;
      return {
        discount_id: d.id,
        revision: 1,
        name: d.name,
        receipt_name: d.receipt_name,
        kind: d.kind,
        amount_minor: (units * 100n).toString(),
      };
    });
    const off = q.discounts.reduce((sum, d) => sum + BigInt(d.amount_minor), 0n);
    q.lines[0].discount_minor = off.toString();
    q.discount_minor = off.toString();
    q.total_minor = (BigInt(q.subtotal_minor) - off).toString();
    return q;
  };
  return edge;
}

test('discounts: the quote parser keeps a discounted quote whole and refuses a broken one', () => {
  const id = randomUUID();
  const base = {
    quote_id: randomUUID(),
    branch_id: randomUUID(),
    release_id: randomUUID(),
    menu_version: 1,
    service_mode: 'takeaway',
    channel: 'pos',
    lines: [
      {
        product_id: randomUUID(),
        variant_id: randomUUID(),
        name: { ru: 'Пик-обед', kk: 'Пик-обед' },
        quantity: 2,
        unit_price_minor: '250000',
        total_minor: '500000',
        discount_minor: '50000',
      },
    ],
    currency: 'KZT',
    subtotal_minor: '500000',
    discount_minor: '50000',
    total_minor: '450000',
    discounts: [
      {
        discount_id: id,
        revision: 2,
        name: 'Десять процентов',
        receipt_name: null,
        kind: 'percent',
        amount_minor: '50000',
      },
    ],
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 300000).toISOString(),
  };
  const parsed = parseQuote(base);
  assert.equal(parsed.total_minor, '450000');
  assert.equal(parsed.lines[0].discount_minor, '50000');
  assert.deepEqual(parsed.discounts, base.discounts);
  const broken = [
    { ...base, total_minor: '500000' },
    { ...base, discounts: undefined },
    { ...base, discount_minor: '0', total_minor: '500000' },
    { ...base, lines: [{ ...base.lines[0], discount_minor: '40000' }] },
    { ...base, lines: [{ ...base.lines[0], discount_minor: '50050' }] },
    { ...base, discounts: [{ ...base.discounts[0], amount_minor: '40000' }] },
    { ...base, discounts: [{ ...base.discounts[0], kind: 'gift' }] },
    { ...base, discounts: [] },
  ];
  for (const value of broken) assert.throws(() => parseQuote(value), /INVALID_RESPONSE/);
  // A quote without discounts is today's quote, nothing added.
  const { discounts: _d, ...plain } = base;
  void _d;
  const undiscounted = parseQuote({
    ...plain,
    lines: [{ ...base.lines[0], discount_minor: undefined }],
    discount_minor: '0',
    total_minor: '500000',
  });
  assert.ok(!('discounts' in undiscounted) && !('discount_minor' in undiscounted.lines[0]));
});

test('discounts: pos/config lists them only from a schema-2 version; a malformed list is none', () => {
  const list = [
    posDiscount('Десять процентов'),
    posDiscount('FreedomSR', { kind: 'open_amount', percent_bp: null }),
  ];
  const config = parsePosConfig(
    posConfigFor({ register_settings: { ...REGISTER_SETTINGS, discounts: list } }),
  );
  assert.deepEqual(config.register_settings.discounts, list);
  for (const broken of [
    [{ ...list[0], kind: 'amount' }],
    [{ ...list[0], schedule: { ...ALWAYS, hours: [{ from: '13:00', to: '12:00' }] } }],
    [list[0], list[0]],
    'all',
  ]) {
    const parsed = parsePosConfig(
      posConfigFor({ register_settings: { ...REGISTER_SETTINGS, discounts: broken } }),
    );
    assert.equal(parsed.register_settings.version, 3, 'the rest of the version stays');
    assert.ok(!('discounts' in parsed.register_settings));
  }
  assert.ok(
    !(
      'discounts' in
      parsePosConfig(posConfigFor({ register_settings: REGISTER_SETTINGS })).register_settings
    ),
  );
  assert.equal(discountValueLabel(list[0]), '10 %');
  assert.equal(discountValueLabel({ kind: 'percent', percent_bp: 1250 }), '12,5 %');
  assert.equal(discountValueLabel({ kind: 'amount', value_minor: '200000' }), '2 000 ₸');
  assert.equal(discountValueLabel(list[1]), 'сумма кассира');
  // Almaty time (UTC+5): Friday 04.12.2026 12:30 is inside 12:00-13:00 of Friday only.
  const lunch = { ...ALWAYS, weekdays: [5], hours: [{ from: '12:00', to: '13:00' }] };
  assert.equal(discountActiveAt(lunch, new Date('2026-12-04T07:30:00Z')), true);
  assert.equal(discountActiveAt(lunch, new Date('2026-12-04T08:00:00Z')), false);
  assert.equal(discountActiveAt(lunch, new Date('2026-12-05T07:30:00Z')), false);
});

test('discounts: offered by the edge clock and channel; priced by the edge; PIN; a refusal keeps the quote', async () => {
  // The edge clock is 13 h ahead of this desk: the discount from +12 h already applies there.
  const edge = discountEdge({ serverTime: new Date(Date.now() + 13 * 3600000).toISOString() });
  const D = edge.discounts;
  const model = await saleCashier(edge);
  await reviewed(model, edge);
  assert.deepEqual(
    model.discountsOffered().map((d) => d.name),
    [D.ten.name, D.pin.name, D.open.name, D.later.name],
    'not the Glovo one in the hall',
  );
  // A desk whose edge clock is its own does not offer the later one yet.
  const sameClock = discountEdge();
  const other = await saleCashier(sameClock);
  await reviewed(other, sameClock);
  assert.ok(!other.discountsOffered().some((d) => d.name === D.later.name));

  // 10 %: priced again with the choice; the guest hears the new sum (repeat screen).
  await model.applyDiscounts([{ discount_id: D.ten.id }]);
  assert.equal(model.state.error, null, String(model.state.error));
  assert.deepEqual(edge.quoteBodies.at(-1).discounts, [{ discount_id: D.ten.id }]);
  assert.ok(!('approval' in edge.quoteBodies.at(-1)));
  assert.equal(model.state.quote.total_minor, '629100');
  assert.equal(model.state.quote.discounts[0].amount_minor, '69900');
  assert.equal(model.reviewed, false, 'a new sum is repeated to the guest');

  // The PIN discount: nothing is sent without the manager's approval; the quote stays.
  const before = model.state.quote;
  const both = [{ discount_id: D.ten.id }, { discount_id: D.pin.id }];
  assert.equal(model.discountPinNeeded(both), true);
  await model.applyDiscounts(both);
  assert.equal(model.state.error.message, 'APPROVAL_REQUIRED');
  assert.equal(model.state.quote, before, 'the previous quote stays on screen');
  assert.deepEqual(model.state.discounts, [{ discount_id: D.ten.id }]);
  await model.requestApproval(MANAGER_PIN, 'discount', model.discountSubjectFor(both));
  const asked = edge.calls.findLast((c) => c.path === 'staff/approvals');
  assert.deepEqual(asked.body.subject, {
    discount_ids: [D.ten.id, D.pin.id].map((x) => x.toLowerCase()).sort(),
    amount_minor: '699000',
  });
  assert.equal(asked.body.action, 'discount');
  await model.applyDiscounts(both);
  assert.equal(model.state.error, null, String(model.state.error));
  assert.deepEqual(edge.quoteBodies.at(-1).approval, {
    approval_id: [...edge.edge.approvals.keys()].at(-1),
    token: 'c'.repeat(64),
  });
  assert.equal(model.state.quote.total_minor, '579100');
  assert.equal(model.state.approval, null, 'spent by the quote');

  // A refusal of the edge: Russian text, the cart, quote and discounts stay.
  const priced = model.state.quote;
  await model.applyDiscounts([
    { discount_id: D.ten.id },
    { discount_id: D.open.id, amount_minor: '10000' },
  ]);
  assert.equal(saleErrorMessage(model.state.error), 'Эту скидку нельзя сочетать с другими');
  assert.equal(model.state.quote, priced);
  assert.equal(model.state.discounts.length, 2);
  assert.ok(model.state.draft.items.length);

  // Removing them: the next quote carries no discounts at all (as before).
  await model.applyDiscounts([]);
  assert.equal(model.state.error, null, String(model.state.error));
  assert.ok(!('discounts' in edge.quoteBodies.at(-1)));
  assert.equal(model.state.quote.total_minor, '699000');
  // An unknown id is refused before sending.
  const sent = edge.quoteBodies.length;
  await model.applyDiscounts([{ discount_id: randomUUID() }]);
  assert.equal(model.state.error.message, 'DISCOUNT_UNKNOWN');
  assert.equal(edge.quoteBodies.length, sent);

  // The sale of a discounted order pays the net total; a new payment starts without them.
  await model.applyDiscounts([{ discount_id: D.open.id, amount_minor: '99000' }]);
  assert.equal(model.state.quote.total_minor, '600000');
  model.confirmReview();
  await model.sell({ method: 'cash', tendered_minor: '600000' });
  assert.equal(model.state.error, null, String(model.state.error));
  assert.deepEqual(posted(edge).at(-1).tenders, [{ method: 'cash', amount_minor: '600000' }]);
  assert.equal(model.state.sale.total_minor, '600000');
  const ticket = orderTicket(model.state.order, model.state.sale, 'Касса');
  assert.deepEqual(ticket.totals, [
    { label: 'Подытог', amount_minor: '699000' },
    { label: 'Скидка: FreedomSR', amount_minor: '99000', minus: true },
    { label: 'Итого', amount_minor: '600000' },
  ]);
  const rows = ticketRows(parseTicket(ticket));
  assert.ok(rows.some((r) => r.left === 'Скидка: FreedomSR' && r.right === '−990 ₸'));
  model.newDraft();
  await reviewed(model, edge);
  assert.deepEqual(model.state.discounts, []);
  assert.ok(!('discounts' in edge.quoteBodies.at(-1)));
});

test('discounts: the error codes of the edge have Russian cashier texts', () => {
  const texts = {
    DISCOUNT_UNKNOWN: 'Этой скидки больше нет - обновите список скидок',
    DISCOUNT_NOT_APPLICABLE: 'Скидка сейчас не действует для этого заказа',
    DISCOUNT_MIN_ORDER: 'Сумма заказа меньше минимальной для этой скидки',
    DISCOUNT_AMOUNT_INVALID: 'Сумма скидки больше суммы блюд, на которые она действует',
    DISCOUNT_NOT_COMBINABLE: 'Эту скидку нельзя сочетать с другими',
    DISCOUNT_WHOLE_ORDER:
      'Скидки не могут покрыть весь заказ - бесплатный заказ оформите как «Питание персонала» или «Маркетинг»',
  };
  for (const [code, text] of Object.entries(texts)) {
    assert.equal(saleErrorMessage(new ApiError(code, 409)), text);
    assert.ok(!/[\u2013\u2014]/.test(text));
  }
});

test('screens: «Скидка» lists what applies now; open amount, PIN, rows with −X ₸ and struck prices', async () => {
  const edge = discountEdge();
  const D = edge.discounts;
  const model = await saleCashier(edge);
  const { view, said } = screens(model);
  await reviewed(model, edge);
  view.setState({ screen: 'pay' });
  let values = view.values();
  assert.equal(values.isSalePay, true);
  assert.equal(values.saleDiscountShown, true);
  assert.equal(values.saleDiscountButton, true);
  assert.deepEqual(values.saleDiscountRows, []);
  await values.saleDiscountOpen();
  values = view.values();
  assert.equal(values.saleDiscountListOpen, true);
  assert.deepEqual(
    values.saleDiscountItems.map((d) => [d.name, d.value, d.note]),
    [
      ['Десять процентов', '10 %', 'на весь заказ'],
      ['Пятьсот с PIN', '500 ₸', 'на весь заказ · PIN начальника смены'],
      ['FreedomSR', 'сумма кассира', 'на весь заказ · только одна'],
    ],
  );
  // The open amount: the amount entry first, then the new quote.
  await values.saleDiscountItems[2].pick();
  values = view.values();
  assert.equal(values.saleEntryOpen, true);
  assert.equal(values.saleEntryTitle, 'Сумма скидки, ₸');
  await tap(values.saleEntryKeys, ['9', '9', '0']);
  await view.values().saleEntrySave();
  assert.equal(model.state.error, null, String(model.state.error));
  assert.deepEqual(edge.quoteBodies.at(-1).discounts, [
    { discount_id: D.open.id, amount_minor: '99000' },
  ]);
  // The guest hears the new sum: the repeat screen with the struck price and the discount row.
  values = view.values();
  assert.equal(values.isSaleReview, true);
  assert.equal(values.saleReviewTotal, '6 000 ₸');
  assert.deepEqual(
    values.saleReviewLines.map((l) => [l.was, l.total]),
    [['6 990 ₸', '6 000 ₸']],
  );
  assert.deepEqual(
    values.saleDiscountRows.map((r) => [r.label, r.amount]),
    [['Скидка «FreedomSR»', '−990 ₸']],
  );
  await values.saleReviewConfirm();
  values = view.values();
  assert.equal(values.isSalePay, true);
  assert.deepEqual(
    values.saleDiscountRows.map((r) => [r.label, r.amount]),
    [['Скидка «FreedomSR»', '−990 ₸']],
  );
  assert.deepEqual(
    values.salePayLines.map((l) => [l.name, l.was, l.total]),
    [['Комбо на двоих', '6 990 ₸', '6 000 ₸']],
  );
  // ✕ removes it: a new quote without discounts.
  await values.saleDiscountRows[0].remove();
  assert.equal(model.state.quote.total_minor, '699000');
  assert.ok(!('discounts' in edge.quoteBodies.at(-1)));
  await view.values().saleReviewConfirm();

  // The PIN discount opens the manager PIN; a wrong PIN keeps the modal, the right one prices.
  await view.values().saleDiscountOpen();
  await view.values().saleDiscountItems[1].pick();
  values = view.values();
  assert.equal(values.saleApprovalOpen, true);
  assert.equal(values.saleApprovalSub, 'Скидка «Пятьсот с PIN»');
  await tap(values.saleApprovalKeys, ['9', '9', '9', '9']);
  values = view.values();
  assert.equal(values.saleApprovalOpen, true);
  assert.equal(values.saleApprovalError, 'Неверный PIN или нет прав начальника смены');
  await tap(values.saleApprovalKeys, MANAGER_PIN.split(''));
  values = view.values();
  assert.equal(model.state.error, null, String(model.state.error));
  assert.ok(!values.saleApprovalOpen);
  assert.equal(model.state.quote.total_minor, '649000');
  assert.deepEqual(
    values.saleDiscountRows.map((r) => r.amount),
    ['−500 ₸'],
  );
  for (const text of texts(values)) assert.ok(!/[\u2013\u2014]/.test(text), text);
  assert.deepEqual(said, []);
});

test('screens: no «Скидка» without discounts in pos/config; the guest screen shows each discount', async () => {
  const edge = saleEdge();
  const model = await saleCashier(edge);
  const { view } = screens(model);
  await reviewed(model, edge);
  view.setState({ screen: 'pay' });
  const values = view.values();
  assert.equal(values.saleDiscountShown, false);
  assert.equal(values.saleDiscountButton, false);
  // The guest's screen: a discount row per discount and the total after them.
  const view2 = validateCustomerView({
    kind: 'pay',
    mode: 'take',
    total_minor: '600000',
    lines: [{ name: 'Комбо', qty: 1, sum_minor: '699000' }],
    discounts: [{ name: 'FreedomSR', amount_minor: '99000' }],
  });
  assert.deepEqual(view2.discounts, [{ name: 'FreedomSR', amount_minor: '99000' }]);
  for (const bad of [[], [{ name: 'x' }], new Array(6).fill({ name: 'x', amount_minor: '100' })])
    assert.throws(
      () =>
        validateCustomerView({
          kind: 'order',
          total_minor: '1',
          lines: [],
          discounts: bad,
        }),
      /INVALID_CUSTOMER_VIEW/,
    );
  assert.throws(() =>
    validateCustomerView({ kind: 'done', number: '1', total_minor: '1', discounts: [] }),
  );
  // Row helpers of the cart.
  assert.deepEqual(lineSums({ total_minor: '100000' }), { was: false, total: '1 000 ₸' });
  assert.deepEqual(lineSums({ total_minor: '100000', discount_minor: '30000' }), {
    was: '1 000 ₸',
    total: '700 ₸',
  });
  assert.deepEqual(discountRows(null), []);
});
