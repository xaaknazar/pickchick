import { requestPinCredential } from './pin-login.js';
import { showPairing } from './pairing-view.js';
import { showInstall } from './install-view.js';
import { photoFor } from './photos.js';
import { ReferenceView } from './reference-view.js';
import { SaleView } from './sale-view.js';
import { OpsView, openingCashTenge, paidDayStats, receiptRow } from './ops-view.js';
import { almatyToday, openRangeDialog, rangeLabel, stepRange } from './day-range.js';
import {
  PAID_TEXTS,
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
} from './mode-texts.js';
import { TemplateView } from './template-engine.js';
import { model, pinLogin } from './runtime.js';
import {
  money,
  lineKey,
  linePrice,
  categoryLabels,
  sortedItems,
  itemStopView,
  optionStopped,
  optionChangeAllowed,
  defaultSelections,
  stopReasonText,
  cashChoices,
  cashMovementBody,
  cashMovementText,
} from '../types.js';
import { transport, errorMessage } from '../api.js';
import { kitchenLabel, menuChangeText, orderNumber } from '../order-view.js';
import { connectionLabel } from '../model.js';
const root = document.getElementById('app');
let config, template;
try {
  const response = await fetch('/config.json');
  if (!response.ok) throw Error('CONFIG_UNAVAILABLE');
  config = await response.json();
  const page = await fetch('/v2/template.html');
  if (!page.ok) throw Error('TEMPLATE_UNAVAILABLE');
  template = await page.text();
} catch {
  root.textContent = 'Не удалось открыть кассу. Проверьте установку программы и перезапустите её.';
  root.className = 'startup-error';
  throw Error('POS_STARTUP_UNAVAILABLE');
}
// A desk on its own monoblock without a terminal yet links to its point by a back-office code
// first (0.6.6). Main reloads the page into the PIN login once it is linked, so the till below
// never starts on this page.
if (config.pairing === true) {
  // «Установить основную кассу» (owner 02.12.2026): only where main offers it.
  const install =
    typeof globalThis.pickchickPosInstall?.inspect === 'function'
      ? (code = '') => showInstall(root, config, pair, undefined, code)
      : undefined;
  const pair = () => showPairing(root, config, undefined, install);
  pair();
  await new Promise(() => {});
}
const renderer = new TemplateView(template, root);
const reference = new ReferenceView(() => schedule());
const time = (value) =>
  new Date(value ?? Date.now()).toLocaleTimeString('ru-RU', {
    timeZone: 'Asia/Almaty',
    hour: '2-digit',
    minute: '2-digit',
  });
const date = (value) =>
  new Date(value ?? Date.now()).toLocaleDateString('ru-RU', {
    timeZone: 'Asia/Almaty',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
let lastRender = '',
  successTimer = null,
  wizardDrinks = {},
  scheduled = false,
  signing = false,
  starting = true,
  modifier = null,
  chosen = [],
  portions = 1,
  previousKey = null,
  lastDeleted = null,
  lastOrder = null,
  // A typed discrepancy reason; without one the close sends closeReasonText of the shift.
  closeReason = null,
  commentPurpose = 'order',
  errorShown = '',
  menuNoticeShown = 0,
  // Days of the «Заказы» screen (day-range.js); null is today and stays today after midnight.
  dayRange = null,
  // The days last asked of GET pos/branch-orders, so a render asks once per choice.
  branchAsked = '';
// 4 by default; 6 once the operator re-enrolled every PIN of the branch (6.5).
const pinLength = config.pinLength === 6 ? 6 : 4;
reference.setState({ pinLength });
const blocked = () => model.state.busy || model.state.pending || model.state.storageBlocked;
function schedule() {
  if (!scheduled) {
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      draw();
    });
  }
}
const say = (text) => reference.say(text);
// Per-desk display hint for the lock screen, which has no session to ask pos/config with.
const deskStorage = {
  getItem: (key) => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
  removeItem: (key) => localStorage.removeItem(key),
};
let deskPaid = storedDeskPaid(deskStorage),
  // The desk number of the edge's last pos_sale answer (CR client-5 §3.2); shown only with it.
  deskNo = storedDeskNumber(deskStorage);
// Test-mode texts stay as they are without payments; a desk that sells says the truth (CR
// client-5), also while its session waits for the first pos/config answer (review 07.11 R1).
const sells = () => deskSells(model, deskPaid);
const unavailable = () => say(unavailableText(sells()));
const safe =
  (fn) =>
  async (...args) => {
    if (blocked()) return;
    try {
      await fn(...args);
    } catch (e) {
      say(e.message);
    }
    schedule();
  };
// Paid mode screens (cutover 19.11); they render nothing unless the edge sells (pos_sale).
const sale = new SaleView(model, {
  onChange: schedule,
  guard: safe,
  say,
  pinLength,
  next: nextOrder,
  // Declared below; called only after a sale is paid or its ticket is asked for.
  onSold: (paid) => ops.sold(paid),
  printOrder: () => ops.donePrint(),
});
// Paid mode, part B: order card (void, refund), Webkassa tab, X/Z and the sales close wizard.
const ops = new OpsView(model, sale, {
  onChange: schedule,
  guard: safe,
  say,
  setTab: (tab) => reference.setState({ tab }),
  pinCredential: (pin) => requestPinCredential(pin, config.terminalId),
  logoutCredential: (credential) =>
    transport('staff/logout', credential, { method: 'POST' }).catch(() => {}),
  endSession: () => lock(),
  printer: globalThis.pickchickPosPrinter,
  terminalLabel: config.branchLabel ?? 'Локальная точка',
});
function details(change) {
  const d = model.state.draft;
  if (d)
    model.replaceDraft({
      ...d,
      details: { display_name: '', kitchen_comment: '', ...d.details, ...change },
    });
}
function item(id) {
  return model.state.menu?.items.find((i) => i.variant_id === id);
}
function selectionsText(product, selections) {
  return selections
    .map((s) => {
      const g = product.modifier_groups?.find((g) => g.id === s.group_id),
        o = g?.options.find((o) => o.id === s.option_id);
      return (s.quantity > 1 ? `${s.quantity} × ` : '') + (o?.name.ru ?? '');
    })
    .join(' · ');
}
function total() {
  let sum = 0n;
  for (const l of model.state.draft?.items ?? []) {
    try {
      sum += linePrice(item(l.variant_id), l.modifiers) * BigInt(l.quantity);
    } catch {
      return null;
    }
  }
  return sum;
}
function openModifier(product, line) {
  modifier = product;
  // A stopped default (its own stop or its product's) is not preselected.
  chosen = line?.modifiers?.map((s) => ({ ...s })) ?? defaultSelections(product, model.state.stops);
  portions = line?.quantity ?? 1;
  previousKey = line ? lineKey(line) : null;
  reference.setState({
    mod: {
      name: product.name.ru,
      price: Number(product.price_minor) / 100,
      combo: true,
      comp: 'Настройте состав',
    },
    wiz: null,
  });
}
/** Select the line model.configure just wrote: it always puts that line last. */
function selectLast() {
  const last = model.state.error ? null : model.state.draft?.items.at(-1);
  if (last) reference.setState({ sel: lineKey(last) });
}
function openWizard(product) {
  modifier = product;
  chosen = [];
  wizardDrinks = {};
  portions = 1;
  previousKey = null;
  reference.setState({ mod: null, wiz: { name: product.name.ru }, wizStep: 1 });
}
function changeOption(group, option, count) {
  const existing = chosen.find((s) => s.group_id === group.id && s.option_id === option.id);
  const current = existing?.quantity ?? (existing ? 1 : 0);
  // Its own stop or the stop of the product it stands for (combo drink or sauce) blocks adding
  // it; reducing or removing it stays possible, so a multi-choice group never gets stuck.
  if (!optionChangeAllowed(option, model.state.stops, current, count)) return;
  if (group.max_selected === 1) {
    chosen = chosen.filter((s) => s.group_id !== group.id);
    if (count) chosen.push({ group_id: group.id, option_id: option.id, quantity: 1 });
  } else {
    const n = chosen
      .filter((s) => s.group_id === group.id)
      .reduce((n, s) => n + (s.quantity ?? 1), 0);
    if (count < 0 || count > (option.max_quantity ?? 1) || n - current + count > group.max_selected)
      return;
    chosen = chosen.filter((s) => s !== existing);
    if (count) chosen.push({ group_id: group.id, option_id: option.id, quantity: count });
  }
  schedule();
}
function optionValues(group) {
  return (group?.options ?? []).map((o) => {
    const n = chosen.find((s) => s.group_id === group.id && s.option_id === o.id)?.quantity ?? 0,
      out = optionStopped(o, model.state.stops);
    return {
      multi: group.max_selected > 1,
      label: o.name.ru,
      name: o.name.ru,
      note: o.price_minor === '0' ? '' : '+ ' + money(o.price_minor),
      qty: n,
      priceLabel: money(o.price_minor),
      bg: n ? 'var(--blue)' : '#fff',
      fg: n ? '#fff' : 'var(--n900)',
      border: n ? 'var(--blue)' : 'var(--n300)',
      opacity: out ? 0.4 : 1,
      deco: out ? 'line-through' : 'none',
      pick: () => changeOption(group, o, group.max_selected === 1 ? 1 : n + 1),
      inc: () => changeOption(group, o, n + 1),
      dec: () => changeOption(group, o, n - 1),
    };
  });
}
async function enterPin(pin, close = false) {
  if (signing || blocked()) return;
  signing = true;
  try {
    if (close) {
      // Verify the manager in an isolated login request first; do not replace the cashier on failure.
      const credential = await requestPinCredential(pin, config.terminalId);
      if (credential.role !== 'shift_manager') {
        await transport('staff/logout', credential, { method: 'POST' });
        throw Error('Нужен PIN начальника смены');
      }
      const shiftId = model.state.shift?.shift_id,
        closing = model.state.shift;
      await model.login(JSON.stringify(credential));
      await model.closeShift(
        shiftId,
        String(reference.state.counted * 100),
        closeReason ?? closeReasonText(closing),
      );
      if (model.state.error) throw Error(errorMessage(model.state.error));
      reference.setState({ closeOpen: false, screen: 'lock', pin: '', closePin: '' });
      model.logout();
      say(shiftClosedText(closing));
    } else {
      await pinLogin(pin, config.terminalId);
      if (!model.state.draft && !model.state.pending) model.newDraft();
      // «Явки с кассы» (edge 036): this person's personal shift; an edge without it says 404 and
      // nothing below changes.
      await model.readPersonalShift();
      const personal = model.personal;
      if (!model.state.shift && model.state.actor?.role !== 'shift_manager') {
        if (personal.known) {
          // No cash shift on this desk: the person (a cook, a runner) only marks attendance.
          reference.setState({ pin: '', pinErr: '', screen: 'lock', personalAsk: 'alone' });
          return;
        }
        model.logout();
        throw Error('Смена не открыта - нужен PIN начальника смены');
      }
      reference.setState({
        pin: '',
        pinErr: '',
        screen: model.state.shift ? 'work' : 'openshift',
        tab: 'order',
        // Offered once after the sign-in: «Начать смену» or «Позже».
        personalAsk: personal.known && !personal.shift ? 'offer' : null,
        ...(model.state.shift ? {} : openingCash()),
      });
    }
  } catch (e) {
    reference.setState({ pin: '', closePin: '', pinErr: e.message });
    say(e.message);
  } finally {
    signing = false;
    schedule();
  }
}
/**
 * «Сумма в кассе на начало» (edge 033): the cash this desk left at the close of its last shift,
 * from pos/config; the shift manager may change it before opening. An edge without the key, or a
 * desk that never closed a shift, keeps the amount as before.
 */
function openingCash() {
  const tenge = openingCashTenge(model.state.posConfig);
  return tenge === null ? {} : { openCash: tenge };
}
function pinKeys(field, close = false) {
  return reference.keys(
    (d) => {
      if (signing || blocked()) return;
      const value = (reference.state[field] + d).slice(0, pinLength);
      reference.setState({ [field]: value, pinErr: '' });
      if (value.length === pinLength) void enterPin(value, close);
    },
    (all) => reference.setState({ [field]: all ? '' : reference.state[field].slice(0, -1) }),
    !close,
  );
}
async function submit() {
  if (blocked() || !model.hasConfirmedOpenShift) return;
  await model.calculate();
  if (model.state.error) {
    say(errorMessage(model.state.error));
    return;
  }
  if (model.state.ordering?.pos_service_mode !== 'unpaid_service') {
    say(kitchenOffText(model.state.ordering));
    return;
  }
  await model.create(true);
  if (!model.state.order && model.state.error?.code === 'MENU_CHANGED') {
    // The edge rejected the quote because a new menu became active. Nothing was created:
    // recalculate once and let the cashier confirm the new total.
    await model.calculate();
    say(
      model.state.error
        ? errorMessage(model.state.error)
        : 'Меню обновлено: сумма пересчитана. Проверьте заказ и подтвердите ещё раз.',
    );
    return;
  }
  if (model.state.order) {
    lastOrder = model.state.order;
    reference.setState({ screen: 'success', doneLeft: 8, done: {}, mod: null });
    clearInterval(successTimer);
    successTimer = setInterval(() => {
      if (reference.state.screen !== 'success') {
        clearInterval(successTimer);
        return;
      }
      const left = reference.state.doneLeft - 1;
      reference.setState({ doneLeft: left });
      if (left <= 0) nextOrder();
    }, 1000);
  } else if (model.state.error) say(errorMessage(model.state.error));
}
function nextOrder() {
  if (blocked()) return;
  clearInterval(successTimer);
  model.newDraft();
  sale.reset();
  ops.reset();
  lastOrder = null;
  reference.setState({
    screen: 'work',
    tab: 'order',
    sel: null,
    guest: null,
    board: '',
    comment: '',
    done: null,
  });
}
function lock() {
  if (blocked()) return;
  model.logout();
  sale.reset();
  ops.reset();
  globalThis.pickchickPosJournal?.endSession();
  reference.setState({
    screen: 'lock',
    pin: '',
    user: null,
    personalAsk: null,
    personalListOpen: false,
  });
}
/**
 * «Явки с кассы» (edge 036): the personal shift of the signed-in person, not the cash shift.
 * `personalAsk`: 'offer' after a sign-in without an open personal shift (one tap, or «Позже»),
 * 'end' to confirm «Закончить смену», 'alone' for a person signed in without a cash shift on this
 * desk (a cook, a runner): they only start or end their shift and the desk locks again.
 */
function personalAction(fn) {
  return async () => {
    if (signing || blocked()) return;
    signing = true;
    try {
      await fn();
    } catch (e) {
      say(errorMessage(e));
    } finally {
      signing = false;
      schedule();
    }
  };
}
function personalDone(text) {
  const alone = reference.state.personalAsk === 'alone';
  reference.setState({ personalAsk: null });
  if (alone) lock();
  say(text);
}
const startPersonal = personalAction(async () => {
  const shift = await model.startPersonalShift();
  if (shift) personalDone(`Смена начата в ${time(shift.opened_at)}`);
});
const endPersonal = personalAction(async () => {
  const closed = await model.endPersonalShift();
  personalDone(closed ? `Смена закончена в ${time(closed.closed_at)}` : 'Личная смена уже закрыта');
});
function personalLater() {
  if (reference.state.personalAsk === 'alone') lock();
  else reference.setState({ personalAsk: null });
}
function personalValues(m, s) {
  const personal = model.personal,
    shift = personal.shift,
    ask = s.personalAsk,
    ending = ask === 'end' || (ask === 'alone' && shift);
  const name = m.actor?.name ?? '';
  const open = personal.open ?? [];
  return {
    personalAsk: Boolean(ask && m.actor && personal.known),
    personalTitle: ending ? 'Закончить личную смену?' : 'Начать личную смену?',
    personalSub: ending
      ? `${name} · смена открыта в ${shift ? time(shift.opened_at) : '-'}`
      : ask === 'alone'
        ? `${name} · отметка прихода в табель, без кассовой смены`
        : `${name} · отметка прихода в табель`,
    personalPrimaryLabel: ending ? 'Закончить смену' : 'Начать смену',
    personalPrimaryBg: ending ? 'var(--red)' : 'var(--orange)',
    personalPrimary: ending ? endPersonal : startPersonal,
    personalSecondaryLabel: ending ? 'Назад' : 'Позже',
    personalSecondary: personalLater,
    // The shift tab: «Начать смену» or «Закончить смену» with the time it was opened.
    personalKnown: personal.known && Boolean(m.actor),
    personalLine: personal.known
      ? shift
        ? `личная смена с ${time(shift.opened_at)}`
        : 'личная смена не начата'
      : `личная смена с ${m.shift ? time(m.shift.opened_at) : '-'}`,
    personalBtnLabel: shift ? 'Закончить смену' : 'Начать смену',
    personalBtnNote: shift ? `открыта в ${time(shift.opened_at)}` : 'отметка прихода в табель',
    personalBtnColor: shift ? 'var(--red)' : 'var(--blue)',
    personalBtn: shift ? () => reference.setState({ personalAsk: 'end' }) : startPersonal,
    // «Открытые смены» of the shift manager, with «Закрыть» per person.
    canListPersonal: personal.known && m.actor?.role === 'shift_manager',
    openPersonalList: personalAction(async () => {
      await model.readOpenPersonalShifts();
      reference.setState({ personalListOpen: true });
    }),
    closePersonalList: () => reference.setState({ personalListOpen: false }),
    personalListOpen: Boolean(s.personalListOpen && m.actor),
    personalListEmpty: !open.length,
    personalRows: open.map((row) => ({
      name: row.name,
      note: `${row.role === 'shift_manager' ? 'Начальник смены' : 'Кассир'} · с ${time(row.opened_at)}`,
      close: personalAction(async () => {
        await model.closeOtherPersonalShift(row.personal_shift_id);
        say(`Смена закрыта: ${row.name}`);
      }),
    })),
  };
}
function collectProducts(labels) {
  const groups = { combo: [], duo: [], party: [], dops: [], drinks: [] };
  const menu = model.state.menu;
  for (const p of menu ? sortedItems(menu) : []) {
    const label = labels.get(p.category_id) ?? '',
      key = /двои/i.test(label)
        ? 'duo'
        : /компани/i.test(label)
          ? 'party'
          : /напит/i.test(label)
            ? 'drinks'
            : /комбо/i.test(label)
              ? 'combo'
              : 'dops';
    groups[key].push({
      id: (key === 'drinks' ? 'n' : 'd') + p.variant_id,
      variant: p.variant_id,
      name: p.name.ru,
      price: Number(p.price_minor) / 100,
      img: photoFor(p),
      combo: ['combo', 'duo'].includes(key),
      party: key === 'party',
      product: p,
    });
  }
  reference.COMBOS = groups.combo;
  reference.DUO = groups.duo;
  reference.PARTY = groups.party;
  reference.DOPS = groups.dops.concat(groups.drinks);
  return groups;
}
function menuChanged(change) {
  menuNoticeShown = change.id;
  // An open composition dialog keeps working on the new price list or closes if the
  // position was withdrawn; selections are validated again before they reach the draft.
  if (modifier) {
    const fresh = item(modifier.variant_id);
    if (fresh) modifier = fresh;
    else {
      modifier = null;
      reference.setState({ mod: null, wiz: null });
    }
  }
  say(menuChangeText(change));
}
// The guest's screen of a dual-screen monoblock (customer-display.mjs): only what the guest may
// see, sent when it changes. Without a second screen main drops it.
let customerSent = '';
const GUEST_METHODS = ['cash', 'kaspi_terminal', 'kaspi_manual', 'chocofood', 'mixed'];
function guestView() {
  const m = model.state,
    s = reference.state,
    ss = sale.state;
  if (!m.actor || !['work', 'pay', 'success'].includes(s.screen)) return { kind: 'idle' };
  if (ss.screen === 'done' && m.sale?.display_number)
    return { kind: 'done', number: String(m.sale.display_number), total_minor: m.sale.total_minor };
  if (s.screen === 'success' && lastOrder)
    return {
      kind: 'done',
      number: String(orderNumber(lastOrder)),
      total_minor: lastOrder.snapshot.total_minor,
    };
  const mode = m.draft?.service_mode === 'dine_in' ? 'dine' : 'take';
  const q = model.state.quote;
  if (sale.on && (ss.screen === 'review' || ss.screen === 'pay') && q) {
    const view = {
      kind: ss.screen === 'pay' ? 'pay' : 'order',
      mode,
      total_minor: q.total_minor,
      lines: q.lines.slice(0, 60).map((l) => ({
        name: l.name.ru.slice(0, 80),
        qty: l.quantity,
        sum_minor: l.total_minor,
        mods: (l.modifiers ?? [])
          .map((x) => ((x.quantity ?? 1) > 1 ? x.quantity + ' × ' : '') + x.name.ru)
          .join(' · ')
          .slice(0, 200),
      })),
    };
    // «Скидки на кассе» (edge 032): the guest sees each discount and the total after them.
    if (q.discounts?.length)
      view.discounts = q.discounts.map((d) => ({
        name: (d.receipt_name ?? d.name).slice(0, 80),
        amount_minor: d.amount_minor,
      }));
    if (view.kind === 'pay' && ss.method) {
      view.method = GUEST_METHODS.includes(ss.method) ? ss.method : 'other';
      if (ss.method === 'cash' && ss.cash) {
        const tendered = BigInt(ss.cash) * 100n,
          change = tendered - BigInt(q.total_minor);
        view.tendered_minor = tendered.toString();
        if (change >= 0n) view.change_minor = change.toString();
      }
    }
    return view;
  }
  if (!s.cart?.length) return { kind: 'idle' };
  const sum = total();
  return {
    kind: 'order',
    mode,
    total_minor: (sum ?? 0n).toString(),
    lines: s.cart.slice(0, 60).map((l) => ({
      name: String(l.name).slice(0, 80),
      qty: l.qty,
      sum_minor: (() => {
        try {
          return (linePrice(item(l.line.variant_id), l.line.modifiers) * BigInt(l.qty)).toString();
        } catch {
          return '0';
        }
      })(),
      mods: String(l.mods ?? '').slice(0, 200),
    })),
  };
}
function showGuest() {
  const bridge = globalThis.pickchickPosCustomer;
  if (!bridge) return;
  let view;
  try {
    view = guestView();
  } catch {
    view = { kind: 'idle' };
  }
  const key = JSON.stringify(view);
  if (key === customerSent) return;
  customerSent = key;
  bridge.show(view);
}
function draw() {
  // Before reading the view state: the notice replaces reference.state.
  const change = model.state.menuChange;
  if (change && change.id !== menuNoticeShown) menuChanged(change);
  const m = model.state,
    s = reference.state,
    labels = categoryLabels(m.menu, config.categories),
    groups = collectProducts(labels);
  s.clock = time();
  s.ready = Boolean(m.menu);
  s.shiftOpen = Boolean(m.shift);
  s.drawer = Number(m.shift?.expected_cash_minor ?? 0) / 100;
  s.cart = (m.draft?.items ?? []).map((l) => {
    const p = item(l.variant_id);
    let unit = 0;
    try {
      unit = Number(linePrice(p, l.modifiers)) / 100;
    } catch {
      /* Missing or invalid selections disable confirmation below. */
    }
    return {
      key: lineKey(l),
      id: 'd' + l.variant_id,
      name: p?.name.ru ?? 'Позиция недоступна',
      qty: l.quantity,
      price: unit,
      extra: 0,
      mods: selectionsText(p ?? {}, l.modifiers ?? []),
      line: l,
    };
  });
  // −, + and × act on the selected line. A line just added is selected (model.configure puts
  // it last); when the selected line is gone, the last line is, so the buttons never do nothing.
  if (!s.cart.some((l) => l.key === s.sel)) s.sel = s.cart.at(-1)?.key ?? null;
  s.mode = m.draft?.service_mode === 'dine_in' ? 'dine' : 'take';
  s.comment = m.draft?.details?.kitchen_comment ?? '';
  if (!s.guestOpen) s.board = m.draft?.details?.display_name ?? '';
  s.shiftAt = m.shift ? time(m.shift.opened_at) : '';
  s.stops = Object.fromEntries(
    [...m.stops].filter(([, v]) => v.stopped).map(([id]) => ['d' + id, true]),
  );
  s.held = model.heldDrafts;
  s.offline = false;
  s.queued = 0;
  s.user = m.actor
    ? {
        name: m.actor.name ?? (m.actor.role === 'shift_manager' ? 'Начальник смены' : 'Кассир'),
        short: m.actor.name?.split(' ')[0] ?? m.actor.staff_id.slice(0, 8),
        role: m.actor.role === 'shift_manager' ? 'Начальник смены' : 'Кассир',
        boss: m.actor.role === 'shift_manager',
      }
    : null;
  if (!m.actor && s.screen !== 'lock') s.screen = 'lock';
  // The Webkassa tab exists only while the edge sells (pos_sale).
  if (s.tab === 'fiscal' && !model.saleMode) s.tab = 'order';
  const v = reference.renderVals();
  v.interactionBusy = Boolean(m.busy || m.pending || m.storageBlocked);
  // The designer module supplies appearance and local view transitions only.
  // All business handlers below use the durable model or explicitly report unavailable integration.
  for (const key of [
    'toggleGoods',
    'toggleOffline',
    'addGift',
    'togglePromo',
    'toggleRush',
    'createGuest',
    'findGuest',
    'acceptDelivery',
    'acceptAllDelivery',
    'rejectDelivery',
    'sayReprint',
    'sayDrawer',
    'sayX',
    'sayRetry',
    'askOtp',
    'confirmPay',
    'sayCashIn',
    'sayCashOut',
  ])
    v[key] = unavailable;
  // Desk number and app line (CR client-5): the session's pos/config once it is read, GET
  // ordering while that read is still missing (review 07.11 R1), and before both (the lock
  // screen, the first moment after a PIN) the edge's last answer to this desk, so a desk that
  // sells never flashes "Касса 1". Its number: the session's pos/config pos_sale, else
  // the number of the desk's last pos_sale answer (none after any other answer).
  deskPaid = rememberDeskMode(deskStorage, m, deskPaid);
  deskNo = rememberDeskNumber(deskStorage, m, deskNo);
  const paid = sells();
  Object.assign(v, deskTexts(paid, config.appVersion, deskPaid ? deskNo : null));
  // Red: no connection to the cashier server; yellow: no internet, the cashier keeps working.
  // Yellow as well: the stop-list on screen is not being refreshed.
  // Red as well: an operation of this desk's Kaspi terminal that nobody finishes (P0-4).
  const connection = connectionLabel({
    ...m,
    stopsStale: model.stopsStale,
    terminalRecovery: model.terminalRecovery,
  });
  Object.assign(v, {
    branchLabel: config.branchLabel ?? 'Локальная точка',
    dateLabel: date(),
    dayDateLabel: rangeLabel(daysShown()),
    dayPrevious: () => changeDay(-1),
    dayNext: () => changeDay(1),
    // 23.11: a day, a period or a month in the calendar; never days after today.
    dayPick: () => openRangeDialog(daysShown(), almatyToday(), pickDays),
    // The arrow fades once the days shown reach today.
    dayNextFg: daysShown().to < almatyToday() ? 'var(--n600)' : 'var(--n300)',
    pinKeys: pinKeys('pin'),
    closePinKeys: pinKeys('closePin', true),
    pinError: signing ? 'Проверяем PIN...' : s.pinErr,
    staffHint: 'Личный PIN выдаёт управляющий. Проверка на локальном сервере.',
    connLabel: connection.label,
    connDot: { ok: 'var(--green)', warn: '#F0C240', down: 'var(--red)' }[connection.tone],
    kkmLine: 'Оплата и фискальный чек не подключены',
    kkmDot: '#F0C240',
    kkmBg: '#FFF3C4',
    orderNoLabel: 'новый',
    // The header names the open tab (20.11 review: it said «Заказ новый» on every tab).
    headerTitle: HEADER_TITLES[s.tab] ?? HEADER_TITLES.order,
    openShift: safe(async () => {
      if (m.actor?.role !== 'shift_manager') {
        say('Открывает начальник смены');
        return;
      }
      await model.openShift(String(Math.round(s.openCash * 100)));
      if (model.state.shift) {
        reference.setState({ screen: 'work', tab: 'order' });
        say(shiftOpenedText(model.state.shift));
      }
    }),
    lock,
    sayChangeCashier: lock,
    restoreHeld: safe(() => {
      model.restoreDraft();
      say('Отложенный заказ восстановлен');
    }),
    modeOpts: v.modeOpts.map((o, i) => ({
      ...o,
      pick: safe(() => model.mode(i ? 'dine_in' : 'takeaway')),
    })),
    decSel: safe(() => {
      const l = s.cart.find((l) => l.key === s.sel);
      if (l) model.quantity(l.key, l.qty - 1);
    }),
    incSel: safe(() => {
      const l = s.cart.find((l) => l.key === s.sel);
      if (l) model.quantity(l.key, l.qty + 1);
    }),
    delSel: safe(() => {
      const l = s.cart.find((l) => l.key === s.sel);
      if (l) {
        lastDeleted = l.line;
        model.quantity(l.key, 0);
        say('Позиция удалена');
        reference.setState({ toastUndo: true });
      }
    }),
    undo: safe(() => {
      if (lastDeleted) {
        model.configure(lastDeleted.variant_id, lastDeleted.modifiers ?? [], lastDeleted.quantity);
        lastDeleted = null;
        reference.setState({ toastUndo: null });
      }
    }),
    clearGuest: () => details({ display_name: '' }),
    guestDone: () => {
      details({ display_name: s.board.trim().slice(0, 14) });
      reference.setState({ guestOpen: false, guest: null });
    },
    findGuest: () => say(findGuestText(sells())),
    hasPromo: false,
    discountLabel: '0',
    giftAvail: false,
    earnLabel: '0',
    guestLevel: 'Имя для табло',
    guestChiki: '-',
    guestIdleText:
      'Поиск аккаунтов и начисление Чики пока не подключены. Можно указать имя для табло.',
    openComment: () => {
      commentPurpose = 'order';
      reference.setState({ commentOpen: true, draft: s.comment });
    },
    closeComment: () => {
      reference.setState({
        commentOpen: false,
        ...(commentPurpose === 'discrepancy' ? { closeOpen: true } : {}),
      });
    },
    commentSave: () => {
      if (commentPurpose === 'discrepancy') {
        if (!s.draft.trim()) {
          say('Укажите причину расхождения');
          return;
        }
        closeReason = s.draft.trim();
        reference.setState({ commentOpen: false, closeOpen: true, closeStep: 3 });
      } else {
        details({ kitchen_comment: s.draft.trim().slice(0, 60) });
        reference.setState({ commentOpen: false });
        say('Комментарий сохранён в заказе');
      }
    },
    commentTitle:
      commentPurpose === 'discrepancy' ? 'Причина расхождения' : 'Комментарий для кухни',
    commentCta: commentPurpose === 'discrepancy' ? 'Сохранить причину' : 'Сохранить в заказ',
    commentSub:
      commentPurpose === 'discrepancy'
        ? 'Причина расхождения останется в отчёте смены.'
        : 'Просьба гостя будет видна на локальной кухне вместе с заказом.',
    totalLabel: total() === null ? '-' : money(total().toString()),
    subtotalLabel: total() === null ? '-' : money(total().toString()),
    payBtnLabel: blocked()
      ? 'Проверяем запрос...'
      : !s.cart.length
        ? 'ПЕРЕДАТЬ НА КУХНЮ'
        : 'НА КУХНЮ · ' + (total() === null ? '-' : money(total().toString())),
    toPay: safe(async () => {
      if (!s.cart.length) return;
      if (!model.hasConfirmedOpenShift) {
        say('Сначала откройте смену');
        return;
      }
      await model.calculate();
      if (model.state.error) {
        say(errorMessage(model.state.error));
        return;
      }
      reference.setState({ screen: 'pay', pay: null });
    }),
    payTiles: v.payTiles.map((o) => ({ ...o, pick: unavailable, opacity: 0.45 })),
    payCtaLabel: 'ПЕРЕДАТЬ БЕЗ ОПЛАТЫ',
    payCtaBg: 'var(--orange)',
    payCtaFg: '#fff',
    confirmPay: safe(submit),
    doneNo: lastOrder ? orderNumber(lastOrder) : '',
    doneGuest: lastOrder?.snapshot.details?.display_name || '-',
    doneMode: lastOrder?.snapshot.service_mode === 'dine_in' ? 'В ЗАЛЕ' : 'С СОБОЙ',
    doneMethod: 'Без оплаты',
    doneSum: lastOrder ? money(lastOrder.snapshot.total_minor) : '0 ₸',
    doneNote: 'Заказ сохранён на локальном сервере и передан на кухню. Чек не создавался.',
    nextOrder,
    shiftOrders: m.shift?.order_count ?? 0,
    shiftRevenue: '0 ₸',
    shiftPays: [
      {
        name: 'Заказы без оплаты',
        sum: money(m.shift?.unpaid_total_minor ?? '0'),
        color: 'var(--blue)',
      },
    ],
    drawerLabel: money(m.shift?.expected_cash_minor ?? '0'),
    cashLog: m.shift
      ? [
          ...(m.shift.cash_movements ?? [])
            .slice()
            .reverse()
            .map((v) => ({
              time: time(v.created_at),
              what: cashMovementText(v),
              sum: (v.direction === 'in' ? '+' : '-') + money(v.amount_minor),
              fg: v.direction === 'in' ? 'var(--green)' : 'var(--red)',
            })),
          {
            time: time(m.shift.opened_at),
            what: 'Начальный остаток',
            sum: money(m.shift.opening_cash_minor),
            fg: 'var(--green)',
          },
        ]
      : [],
    sayCashIn: () => cashDialog('in'),
    sayCashOut: () => cashDialog('out'),
    shiftAtLabel: m.shift ? time(m.shift.opened_at) : '-',
    sayTotals: () =>
      say(
        `${m.shift?.order_count ?? 0} заказов · без оплаты ${money(m.shift?.unpaid_total_minor ?? '0')}`,
      ),
    startClose: () => {
      if (m.actor?.role !== 'shift_manager') {
        say('Закрывает начальник смены');
        return;
      }
      reference.setState({ closeOpen: true, closeStep: 1, counted: 0, closePin: '' });
    },
    queueLine: 'Без оплаты. Фискальные чеки не создавались.',
    closeCtaLabel: s.closeStep < 5 ? 'Дальше' : 'Введите PIN начальника смены',
    closeNext: () => {
      if (
        s.closeStep === 2 &&
        BigInt(s.counted) * 100n !== BigInt(m.shift?.expected_cash_minor ?? '0')
      ) {
        showReason();
        return;
      }
      if (s.closeStep < 5) reference.setState({ closeStep: s.closeStep + 1 });
    },
    diffLabel: (() => {
      const delta = BigInt(s.counted) * 100n - BigInt(m.shift?.expected_cash_minor ?? '0');
      return delta === 0n
        ? 'Расхождения нет'
        : 'Расхождение ' +
            (delta < 0n ? '-' : '+') +
            money((delta < 0n ? -delta : delta).toString()) +
            ' - добавьте комментарий';
    })(),
    collectLabel: '0 ₸',
    carryLabel: money(String(s.counted * 100)),
    shiftByLabel: 'управляющим',
    syncLabel: 'Локальный сервер · внешние каналы ещё не подключены',
  });
  Object.assign(v, personalValues(m, s));
  Object.assign(v, sale.templateValues(v));
  // The edge sells but this session has no pos/config yet (review 07.11 R1): asked again at the
  // next refresh; until then nothing is passed without payment and nothing says "test".
  if (model.awaitingSale)
    Object.assign(v, awaitingValues(v, { busy: blocked(), empty: !s.cart.length, say }));
  v.tiles = (groups[s.cat] ?? []).map((p) => {
    // Own stop (unknown counts as out), or the combo rule: a stopped fixed component or a
    // required choice with nothing left (fields present only in menus for the new cashier).
    const stop = m.stops.get(p.variant),
      combo = itemStopView(m.menu, p.product, m.stops),
      out = stop?.stopped !== false || !combo.available;
    return {
      name: p.name,
      price: money(p.product.price_minor),
      img: p.img,
      noImg: !p.img,
      slot: p.id,
      tag: p.name === 'Pick Combo' ? 'ХИТ' : p.name === 'Solo Combo' ? 'НОВИНКА' : false,
      out,
      opacity: 1,
      canStop: false,
      tap: safe(() => {
        if (out) {
          say(stopReasonText(combo) || 'Позиция в стоп-листе или доступность ещё не подтверждена');
          return;
        }
        if (p.party) openWizard(p.product);
        else if (p.product.modifier_groups?.length) openModifier(p.product);
        else {
          model.configure(p.variant, [], 1);
          selectLast();
        }
      }),
    };
  });
  v.navItems = v.navItems.map((o, i) => ({
    ...o,
    go: safe(() => {
      if (i === 0 && model.state.order) model.newDraft();
      o.go();
    }),
  }));
  v.langOpts = v.langOpts.map((o) => ({ ...o, pick: unavailable }));
  v.lines = v.lines.map((line, i) => ({
    ...line,
    select: () => {
      const row = s.cart[i];
      if (s.sel === row.key && item(row.line.variant_id)?.modifier_groups?.length)
        openModifier(item(row.line.variant_id), row.line);
      else reference.setState({ sel: row.key });
    },
    warn: (() => {
      const row = s.cart[i].line,
        product = item(row.variant_id);
      if (m.stops.get(row.variant_id)?.stopped) return true;
      if (!product || !m.menu) return false;
      const view = itemStopView(m.menu, product, m.stops);
      return (
        !view.available || (row.modifiers ?? []).some((x) => view.stoppedOptions.has(x.option_id))
      );
    })(),
  }));
  if (modifier) {
    const gs = modifier.modifier_groups ?? [],
      // «Добавить напитки» on the finger sets is a paid add-on list, not the combo's drink choice.
      drink = gs.find((g) => /напит/i.test(g.name.ru) && !/добав/i.test(g.name.ru)),
      sauce = gs.find((g) => /соус.*выбор|соусы/i.test(g.name.ru)),
      size = gs.find((g) => /объ[её]м|размер/i.test(g.name.ru)),
      extra = gs.find((g) => /добав/i.test(g.name.ru));
    let price = null;
    try {
      price = linePrice(modifier, chosen) * BigInt(portions);
    } catch {
      /* Missing or invalid selections disable confirmation below. */
    }
    Object.assign(v, {
      modOpen: Boolean(s.mod),
      modName: modifier.name.ru,
      modComp: gs
        .filter((g) => g.min_selected)
        .map(
          (g) =>
            `${g.name.ru}: ${chosen.filter((s) => s.group_id === g.id).reduce((n, s) => n + s.quantity, 0)} / ${g.min_selected}`,
        )
        .join(' · '),
      modBase: money(modifier.price_minor),
      modIsCombo: Boolean(drink || sauce),
      modHasSizes: Boolean(size),
      modHasDrink: Boolean(drink),
      drinkOpts: optionValues(drink),
      sauceOpts: optionValues(sauce),
      sizeOpts: optionValues(size),
      addonRows: optionValues(extra),
      modQty: portions,
      modIncQty: () => {
        if (portions < 99) portions++;
        schedule();
      },
      modDecQty: () => {
        if (portions > 1) portions--;
        schedule();
      },
      modCtaLabel:
        price === null ? 'Выберите обязательный состав' : 'В заказ · ' + money(price.toString()),
      modCtaBg: price === null ? 'var(--n300)' : 'var(--orange)',
      modCtaFg: price === null ? 'var(--n600)' : '#fff',
      modConfirm: safe(() => {
        if (price === null) return;
        model.configure(modifier.variant_id, chosen, portions, previousKey ?? undefined);
        if (!model.state.error) {
          selectLast();
          modifier = null;
          reference.setState({ mod: null });
        }
      }),
    });
  }
  if (modifier && s.wiz) {
    const sauce = modifier.modifier_groups?.find((g) => /соус/i.test(g.name.ru));
    const count = chosen
        .filter((o) => o.group_id === sauce?.id)
        .reduce((sum, o) => sum + o.quantity, 0),
      need = sauce?.min_selected ?? 0;
    let price = null;
    try {
      price =
        linePrice(modifier, chosen) +
        groups.drinks.reduce(
          (sum, p) => sum + BigInt(p.product.price_minor) * BigInt(wizardDrinks[p.variant] ?? 0),
          0n,
        );
    } catch {
      /* Missing or invalid selections disable confirmation below. */
    }
    const drinkCount = Object.values(wizardDrinks).reduce((sum, n) => sum + n, 0);
    const add = () => {
      if (price === null) return;
      const d = model.state.draft;
      if (!d) return;
      const additions = [
        { variant_id: modifier.variant_id, quantity: 1, modifiers: chosen.map((v) => ({ ...v })) },
        ...groups.drinks
          .filter((p) => wizardDrinks[p.variant])
          .map((p) => ({
            variant_id: p.variant,
            quantity: wizardDrinks[p.variant],
            modifiers: [],
          })),
      ];
      model.replaceDraft({
        ...d,
        items: [...d.items, ...additions].reduce((all, line) => {
          const found = all.find((l) => lineKey(l) === lineKey(line));
          if (found) found.quantity += line.quantity;
          else all.push({ ...line });
          return all;
        }, []),
      });
      if (!model.state.error) {
        reference.state.sel = lineKey(additions[0]);
        modifier = null;
        reference.setState({ wiz: null });
      }
    };
    Object.assign(v, {
      wizOpen: true,
      wizName: modifier.name.ru,
      wizComp: 'Состав и цены из локального меню',
      wizCountLabel: s.wizStep === 1 ? `Выбрано ${count} / ${need}` : `Напитков: ${drinkCount}`,
      wizCountFg: count === need ? 'var(--green)' : 'var(--orange)',
      wizHint: s.wizStep === 1 ? 'соусов в сете' : 'Необязательно - до 20 напитков',
      wizSteps: [1, 2].map((step) => ({
        label: step === 1 ? 'Шаг 1 · Соусы' : 'Шаг 2 · Напитки',
        bg: s.wizStep === step ? '#fff' : 'transparent',
        fg: s.wizStep === step ? 'var(--blue)' : 'var(--n600)',
        pick: () => {
          if (step === 1 || count === need) reference.setState({ wizStep: step });
        },
      })),
      wizFillPick: () => {
        if (!sauce) return;
        const o = sauce.options.find((o) => o.default_quantity && !optionStopped(o, m.stops));
        if (!o) {
          say('Соус по умолчанию недоступен');
          return;
        }
        chosen = chosen.filter((v) => v.group_id !== sauce.id);
        changeOption(sauce, o, need);
      },
      wizRows:
        s.wizStep === 1
          ? optionValues(sauce)
          : groups.drinks.map((p) => ({
              name: p.name + ' · ' + money(p.product.price_minor),
              qty: wizardDrinks[p.variant] ?? 0,
              opacity: m.stops.get(p.variant)?.stopped ? 0.4 : 1,
              deco: m.stops.get(p.variant)?.stopped ? 'line-through' : 'none',
              inc: () => {
                if (drinkCount < 20 && !m.stops.get(p.variant)?.stopped) {
                  wizardDrinks[p.variant] = (wizardDrinks[p.variant] ?? 0) + 1;
                  schedule();
                }
              },
              dec: () => {
                wizardDrinks[p.variant] = Math.max(0, (wizardDrinks[p.variant] ?? 0) - 1);
                schedule();
              },
            })),
      wizCtaLabel:
        s.wizStep === 1
          ? count === need
            ? 'Дальше'
            : `Выберите ещё ${need - count}`
          : 'В заказ · ' + (price === null ? '-' : money(price.toString())),
      wizCtaBg: count === need ? 'var(--orange)' : 'var(--n300)',
      wizCtaFg: count === need ? '#fff' : 'var(--n600)',
      wizNext: safe(() => {
        if (s.wizStep === 1) {
          if (count === need) reference.setState({ wizStep: 2 });
        } else add();
      }),
    });
  }
  const rows = dayOrders();
  const deskRow = (o) => ({
    no: orderNumber(o),
    time: time(o.created_at),
    // No row is called a test; "Без оплаты" says what an unpaid row is.
    // An aggregator order entered at the desk is labelled by its channel, not «КАССА».
    channel: dayChannel(o).label,
    chBg: dayChannel(o).color,
    guest: o.snapshot.details?.display_name || '-',
    items: o.snapshot.lines.map((l) => l.name.ru + ' ×' + l.quantity).join(', '),
    sum: money(o.snapshot.total_minor),
    pay: o.execution_mode === 'pos_sale' ? 'Оплачен' : 'Без оплаты',
    status: kitchenLabel(o),
    // Ready for pickup must jump out of the list: solid green, white text.
    stBg: o.fulfillment_state === 'ready' ? '#12833F' : 'var(--n100)',
    stFg: o.fulfillment_state === 'ready' ? '#fff' : 'var(--n900)',
    // Paid mode: the Webkassa state of the sale receipt (CR client-5), "-" until it is read;
    // an unpaid row and today's cashier "без чека".
    ...(paid
      ? receiptRow(o, m.saleReceipts[o.order_id])
      : { fiscal: 'var(--n300)', fiscalLabel: 'без чека' }),
    rowBg: '#fff',
    canRefund: false,
    // A paid order opens the card with void, refund and its Webkassa receipts.
    open: safe(() =>
      model.saleMode && o.execution_mode === 'pos_sale'
        ? ops.openCard(o.order_id)
        : orderDialog(o.order_id),
    ),
    // «Чек»: a paid order opens its card with the Webkassa number entry of a receipt still to
    // punch, or prints «Чек заказа (не фискальный)» (ops-view.js printReceipt); while pos/config
    // is still awaited it asks to wait.
    reprint: !paid
      ? unavailable
      : o.execution_mode !== 'pos_sale'
        ? () => say(PAID_TEXTS.unpaidReceipt)
        : model.saleMode
          ? safe(() => ops.printReceipt(o.order_id))
          : () => say(PAID_TEXTS.kitchenWait),
    note: o.snapshot.details?.kitchen_comment ?? '',
    hasNote: Boolean(o.snapshot.details?.kitchen_comment),
    canEditNote: false,
    canSwapMode: false,
    modeLabel: o.snapshot.service_mode === 'dine_in' ? 'В ЗАЛЕ' : 'С СОБОЙ',
    modeFg: 'var(--blue)',
  });
  v.dayRows = rows.map(deskRow);
  v.dayStats = [
    ['ВСЕ ЗАКАЗЫ', rows],
    ['ЗАЛ И НАВЫНОС', rows],
    ['ДОСТАВКА', []],
  ].map(([label, list]) => ({
    label,
    note: 'Без оплаты',
    color: 'var(--blue)',
    orders: String(list.length),
    revenue: money(list.reduce((n, o) => n + BigInt(o.snapshot.total_minor), 0n).toString()),
    avg: list.length
      ? money(
          (
            list.reduce((n, o) => n + BigInt(o.snapshot.total_minor), 0n) / BigInt(list.length)
          ).toString(),
        )
      : '-',
    share: 'Сумма заказов без оплаты',
  }));
  v.dayTotal = ordersCount(rows.length) + ' · последние 100';
  v.dayEmpty = rows.length === 0;
  v.fiscalLegend = [];
  if (paid) {
    // Paid orders: hall and delivery apart, cancelled orders bring no money. Order sums, not
    // takings: the cards say so, takings are in the X report.
    v.dayStats = paidDayStats(rows);
  }
  // 23.11 owner: every order of the branch, whatever its channel, once the cashier server
  // answers GET pos/branch-orders for the days shown; a desk order keeps its card and receipt.
  if (s.tab === 'orders') readBranch();
  const branch = branchShown();
  if (branch) {
    const desk = new Map(m.orders.map((o) => [o.order_id, o]));
    const listed = branch.orders.filter(
      (b) => s.dayFilter === 'all' || BRANCH_CHANNELS[b.channel].filter === s.dayFilter,
    );
    v.dayRows = listed.map((b) =>
      desk.has(b.order_id) ? deskRow(desk.get(b.order_id)) : branchRow(b, paid),
    );
    v.dayStats = branchDayStats(listed);
    v.dayTotal = ordersCount(listed.length) + (branch.truncated ? ' · первые 2000' : '');
    v.dayEmpty = listed.length === 0;
  }
  v.dayFilters = dayFilterChips(
    Boolean(branch) || !m.branchOrdersMissing,
    // Wolt (edge 034): the chip once this point lists the channel, even while it is switched off.
    Boolean(m.posConfig?.channels.some((c) => c.code === 'wolt')),
  );
  const stopRows = (m.menu?.items ?? [])
    .flatMap((p) => [
      p,
      ...(p.modifier_groups ?? []).flatMap((g) =>
        g.options.map((o) => ({
          variant_id: o.id,
          name: o.name,
          category_id: p.category_id,
          stopCategory: g.name.ru + ' · ' + p.name.ru,
        })),
      ),
    ])
    .map((p) => {
      const stop = m.stops.get(p.variant_id),
        on = Boolean(stop?.stopped);
      return {
        name: p.name.ru,
        cat: p.stopCategory ?? labels.get(p.category_id) ?? 'Блюдо',
        on,
        fg: on ? 'var(--red)' : 'var(--n900)',
        available: on ? 'false' : 'true',
        availabilityLabel: on ? 'В стоп-листе' : 'Доступно к заказу',
        trackBg: on ? 'var(--red)' : 'var(--green)',
        knob: on ? 'flex-start' : 'flex-end',
        bg: on ? 'rgba(196,48,43,.06)' : '#fff',
        border: on ? 'var(--red)' : 'var(--n300)',
        track: on ? 'var(--red)' : '#CFD5DF',
        left: on ? '30px' : '4px',
        toggle: safe(() => {
          if (on) void model.setStop(p.variant_id, false, 'Снят кассиром');
          else reference.setState({ stopAsk: { id: p.variant_id, name: p.name.ru } });
        }),
        variant: p.variant_id,
      };
    });
  v.stopItems = stopRows.filter((p) => !/напит/i.test(p.cat));
  v.stopDrinks = stopRows.filter((p) => /напит/i.test(p.cat));
  v.stopActive = stopRows
    .filter((p) => p.on)
    .map((p) => ({
      name: p.name,
      meta: 'Локальный стоп',
      channels: [{ label: 'КАССА', bg: 'var(--blue)' }],
      lift: safe(() => model.setStop(p.variant, false, 'Снят кассиром')),
    }));
  v.stopCount = v.stopActive.length;
  // Paid mode: everything of part B, on top of the values above (navItems, shift tab).
  Object.assign(v, ops.templateValues(v, s.tab));
  v.noStops = !v.stopCount;
  v.stopDurations = [
    ['shift', 'До конца смены'],
    ['hour', 'На 1 час'],
    ['manual', 'Пока не сниму'],
  ].map(([duration, label]) => ({
    label,
    pick: safe(async () => {
      if (!s.stopAsk) return;
      await model.setStop(s.stopAsk.id, true, 'Поставлен кассиром', duration);
      reference.setState({ stopAsk: null });
      if (!model.state.error) say('Позиция остановлена на локальном сервере');
    }),
  }));
  const visual = JSON.stringify({
    v,
    busy: m.busy,
    starting,
    signing,
    pending: m.pending,
    actor: m.actor?.session_id,
    shift: m.shift?.shift_id,
    release: m.menu?.release_id,
    draft: m.draft,
    error: String(m.error ?? ''),
  });
  showGuest();
  if (visual === lastRender) return;
  lastRender = visual;
  renderer.render(v);
  // Operation recovery, fullscreen and local status.
  const fullscreen = document.createElement('button');
  fullscreen.className = 'fullscreen-toggle';
  fullscreen.textContent = '⛶';
  fullscreen.title = 'Переключить полноэкранный режим';
  fullscreen.setAttribute('aria-label', 'Полный экран');
  fullscreen.onclick = () => {
    const b = globalThis.pickchickPosWindow;
    if (b) void b.toggleFullscreen();
    else if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen();
  };
  root.querySelector('.topbar')?.append(fullscreen);
  // The journal names every request before it is sent, so m.pending is set for the whole
  // flight of an ordinary request (a stop-list toggle too). Only once nothing is in flight
  // is the result really unknown (23.11: the panel flashed on every stop-list tap). While the
  // desk starts it stays on screen, disabled, until startup can check it.
  if (m.pending && (starting || !m.busy)) {
    const box = document.createElement('div');
    box.className = 'recovery';
    const text = document.createElement('span');
    text.textContent = 'Результат запроса неизвестен. Новая отправка заблокирована.';
    const button = document.createElement('button');
    button.textContent = 'Проверить результат';
    button.disabled = starting || m.busy || signing;
    button.onclick = async () => {
      if (starting || model.state.busy || signing) return;
      const wasCreate = model.state.pending?.kind === 'create',
        wasSale = model.state.pending?.kind === 'sale';
      await model.recover();
      if (wasCreate && model.state.order && !model.state.pending) {
        lastOrder = model.state.order;
        reference.setState({ screen: 'success', done: {}, doneLeft: 8 });
      }
      // A recovered paid order shows its number, pickup place and Webkassa field.
      if (wasSale && model.state.sale && !model.state.pending) sale.done();
    };
    box.append(text, button);
    root.append(box);
  }
  if (m.error && errorShown !== String(m.error)) {
    errorShown = String(m.error);
    say(model.saleMode ? sale.errorText(m.error) : errorMessage(m.error));
  } else if (!m.error) errorShown = '';
  if (m.busy || signing) {
    root.setAttribute('aria-busy', 'true');
  } else root.removeAttribute('aria-busy');
}
const HEADER_TITLES = Object.freeze({
  order: 'Новый заказ',
  orders: 'Заказы',
  stops: 'Стоп-лист',
  shift: 'Смена и касса',
  fiscal: 'Чеки Webkassa',
});
/**
 * Channel of a desk order for the «ЗАКАЗЫ» list and its filter chips: GET orders lists only the
 * orders entered at the desks, so «Касса» (hall and takeaway) or the aggregator named in the quote.
 */
const DAY_CHANNELS = Object.freeze({
  yandex_eda: { filter: 'ya', label: 'ЯНДЕКС', color: '#8A6D00' },
  glovo: { filter: 'glovo', label: 'GLOVO', color: '#007A63' },
  wolt: { filter: 'wolt', label: 'WOLT', color: '#0078A0' },
});
/** «1 заказ», «2 заказа», «5 заказов» (it said «1 заказов»). */
function ordersCount(n) {
  const ten = n % 10,
    hundred = n % 100;
  const word =
    ten === 1 && hundred !== 11
      ? 'заказ'
      : ten >= 2 && ten <= 4 && (hundred < 12 || hundred > 14)
        ? 'заказа'
        : 'заказов';
  return n + ' ' + word;
}
function dayChannel(o) {
  return (
    DAY_CHANNELS[o.snapshot?.sales_channel] ?? {
      filter: 'pos',
      label: 'КАССА',
      color: 'var(--blue)',
    }
  );
}
/**
 * Every channel of GET pos/branch-orders (23.11 owner: «видеть все заказы»): the desk (hall,
 * takeaway and the aggregators entered at the desk), the app and the kiosk.
 */
const BRANCH_CHANNELS = Object.freeze({
  pos: { filter: 'pos', label: 'КАССА', color: 'var(--blue)' },
  // The channel column is 132 px: «ПРИЛОЖЕНИЕ» was cut to «ПРИЛОЖ…».
  mobile: { filter: 'app', label: 'ПРИЛОЖ.', color: '#6A3FB5' },
  kiosk: { filter: 'kiosk', label: 'КИОСК', color: '#B4530A' },
  yandex_eda: DAY_CHANNELS.yandex_eda,
  glovo: DAY_CHANNELS.glovo,
  wolt: DAY_CHANNELS.wolt,
});
const BRANCH_STATES = Object.freeze({
  accepted: 'На кухне',
  in_production: 'Готовится',
  ready: 'Готов к выдаче',
  handed_over: 'Выдан',
  cancel_requested: 'Ожидает отмены',
  cancelled: 'Отменён',
});
/**
 * The chips over the list; the app and kiosk ones once the server lists the whole branch, Wolt
 * once the point has the channel.
 */
function dayFilterChips(branch, wolt = false) {
  const s = reference.state;
  return [
    ['all', 'Все'],
    ['pos', 'Касса'],
    ...(branch
      ? [
          ['app', 'Приложение'],
          ['kiosk', 'Киоск'],
        ]
      : []),
    ['ya', 'Яндекс Еда'],
    ['glovo', 'Glovo'],
    ...(wolt ? [['wolt', 'Wolt']] : []),
  ].map(([key, label]) => ({
    label,
    bg: s.dayFilter === key ? 'var(--blue)' : '#fff',
    fg: s.dayFilter === key ? '#fff' : 'var(--n900)',
    pick: () => reference.setState({ dayFilter: key }),
  }));
}
/** The days shown: today unless the cashier chose a day, a period or a month. */
function daysShown() {
  const today = almatyToday();
  return dayRange && dayRange.from <= today ? dayRange : { mode: 'day', from: today, to: today };
}
/** GET pos/branch-orders of the days shown; null until it answers (the desk list meanwhile). */
function branchShown() {
  const b = model.state.branchOrders,
    d = daysShown();
  return b && b.from === d.from && b.to === d.to ? b : null;
}
/** Asks the cashier server for the days shown; `again` for the 3 s refresh. */
function readBranch(again = false) {
  const d = daysShown(),
    key = d.from + '/' + d.to;
  if (!again && branchAsked === key) return;
  branchAsked = key;
  if (model.state.actor && !model.state.branchOrdersMissing)
    void model.refreshBranchOrders(d.from, d.to).then(() => schedule());
}
/** A row of an order the desk did not enter (app, kiosk) or no longer lists: read-only. */
function branchRow(b, paid) {
  const ch = BRANCH_CHANNELS[b.channel];
  return {
    no: b.number ?? b.order_id.slice(0, 8),
    time: time(b.created_at),
    channel: ch.label,
    chBg: ch.color,
    guest: b.display_name || '-',
    items: b.lines.map((l) => l.title + ' ×' + l.quantity).join(', '),
    sum: money(b.total_minor),
    pay: b.paid ? 'Оплачен' : 'Без оплаты',
    status: BRANCH_STATES[b.state] ?? '-',
    stBg: b.state === 'ready' ? '#12833F' : 'var(--n100)',
    stFg: b.state === 'ready' ? '#fff' : 'var(--n900)',
    fiscal: 'var(--n300)',
    fiscalLabel: b.desk ? (paid ? '-' : 'без чека') : 'онлайн',
    rowBg: '#fff',
    canRefund: false,
    // A desk order of an earlier day opens as the desk's own; the others show what they hold.
    open: safe(() =>
      b.desk
        ? model.saleMode && b.paid
          ? ops.openCard(b.order_id)
          : orderDialog(b.order_id)
        : branchDialog(b),
    ),
    reprint: !b.desk
      ? () => say('Чек заказа из приложения и киоска выдаёт приложение')
      : !paid
        ? unavailable
        : !b.paid
          ? () => say(PAID_TEXTS.unpaidReceipt)
          : model.saleMode
            ? safe(() => ops.printReceipt(b.order_id))
            : () => say(PAID_TEXTS.kitchenWait),
    note: '',
    hasNote: false,
    canEditNote: false,
    canSwapMode: false,
    modeLabel: b.service_mode === 'dine_in' ? 'В ЗАЛЕ' : 'С СОБОЙ',
    modeFg: 'var(--blue)',
  };
}
/** Order sums of the listed branch orders; cancelled orders bring no money. */
function branchDayStats(orders) {
  const live = orders.filter((o) => o.state !== 'cancelled' && o.state !== 'cancel_requested');
  const stat = (label, list) => {
    const sum = list.reduce((n, o) => n + BigInt(o.total_minor), 0n);
    return {
      label,
      note: 'Сумма заказов',
      color: 'var(--blue)',
      orders: String(list.length),
      revenue: money(sum.toString()),
      avg: list.length ? money((sum / BigInt(list.length)).toString()) : '-',
      share: 'Без отменённых заказов',
    };
  };
  const delivery = (o) =>
    o.channel === 'yandex_eda' || o.channel === 'glovo' || o.channel === 'wolt';
  return [
    stat('ВСЕ ЗАКАЗЫ', live),
    stat(
      'КАССА, ПРИЛОЖЕНИЕ, КИОСК',
      live.filter((o) => !delivery(o)),
    ),
    stat('ДОСТАВКА', live.filter(delivery)),
  ];
}
function branchDialog(b) {
  const dialog = document.createElement('dialog');
  dialog.className = 'order-dialog';
  const title = document.createElement('h2');
  title.textContent = 'Заказ № ' + (b.number ?? b.order_id.slice(0, 8));
  const state = document.createElement('p');
  state.textContent = [
    BRANCH_CHANNELS[b.channel].label,
    BRANCH_STATES[b.state] ?? '-',
    b.paid ? 'оплачен' : 'без оплаты',
    b.service_mode === 'dine_in' ? 'в зале' : 'с собой',
  ].join(' · ');
  state.dataset.testid = 'order-status';
  const list = document.createElement('div');
  for (const line of b.lines) {
    const row = document.createElement('p');
    row.textContent = line.title + ' × ' + line.quantity;
    list.append(row);
  }
  const total = document.createElement('p');
  total.textContent =
    'Сумма: ' + money(b.total_minor) + (b.display_name ? ' · ' + b.display_name : '');
  const actions = document.createElement('div');
  actions.className = 'cash-actions';
  const close = document.createElement('button');
  close.textContent = 'Закрыть';
  close.onclick = () => dialog.close();
  actions.append(close);
  dialog.append(title, state, list, total, actions);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}
/** Desk orders of the days shown (this desk's; a shift manager's are the branch's). */
function dayOrders() {
  const s = reference.state,
    d = daysShown();
  return model.state.orders.filter((o) => {
    const day = new Date(o.created_at).toLocaleDateString('en-CA', { timeZone: 'Asia/Almaty' });
    return (
      (s.dayFilter === 'all' || dayChannel(o).filter === s.dayFilter) &&
      day >= d.from &&
      day <= d.to
    );
  });
}
function changeDay(direction) {
  // Orders exist only up to today: «›» on today does nothing (23.11 owner).
  const next = stepRange(daysShown(), direction, almatyToday());
  if (next) pickDays(next);
}
function pickDays(range) {
  const today = almatyToday();
  dayRange = range.mode === 'day' && range.from === today ? null : range;
  readBranch();
  schedule();
}
function showReason() {
  commentPurpose = 'discrepancy';
  reference.setState({ commentOpen: true, draft: '', closeOpen: false });
}
async function orderDialog(id) {
  await model.openOrder(id);
  if (model.state.error) {
    say(errorMessage(model.state.error));
    return;
  }
  const o = model.state.order;
  if (!o) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'order-dialog';
  const title = document.createElement('h2');
  title.textContent = 'Заказ № ' + orderNumber(o);
  const state = document.createElement('p');
  state.textContent =
    kitchenLabel(o) + (o.execution_mode === 'pos_sale' ? ' · оплачен' : ' · без оплаты');
  state.dataset.testid = 'order-status';
  const list = document.createElement('div');
  for (const line of o.snapshot.lines) {
    const row = document.createElement('p');
    row.textContent = line.name.ru + ' × ' + line.quantity + ' · ' + money(line.total_minor);
    if (line.modifiers?.length) {
      const mods = document.createElement('small');
      mods.textContent = line.modifiers
        .map((v) => (v.quantity > 1 ? v.quantity + ' × ' : '') + v.name.ru)
        .join(' · ');
      row.append(mods);
    }
    list.append(row);
  }
  const note = document.createElement('p');
  note.textContent = [o.snapshot.details?.display_name, o.snapshot.details?.kitchen_comment]
    .filter(Boolean)
    .join(' · ');
  const actions = document.createElement('div');
  actions.className = 'cash-actions';
  const close = document.createElement('button');
  close.textContent = 'Закрыть';
  close.onclick = () => dialog.close();
  actions.append(close);
  if (o.state === 'awaiting_payment' && ['blocked', 'accepted'].includes(o.fulfillment_state)) {
    const cancel = document.createElement('button');
    cancel.textContent = 'Отменить заказ';
    cancel.onclick = () => {
      actions.replaceChildren(close);
      const hint = document.createElement('p');
      hint.textContent =
        'Подтвердите причину отмены. Кухня получит отмену, если приготовление ещё не началось.';
      list.append(hint);
      for (const reason of ['Гость отказался', 'Ошибка кассира', 'Нет ингредиентов']) {
        const b = document.createElement('button');
        b.textContent = reason;
        b.onclick = async () => {
          if (blocked()) return;
          b.disabled = true;
          await model.cancel(reason);
          dialog.close();
          if (!model.state.error) say('Заказ отменён');
        };
        actions.append(b);
      }
    };
    actions.append(cancel);
  }
  dialog.append(title, state, list, note, actions);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}
function cashDialog(direction) {
  if (model.state.actor?.role !== 'shift_manager') {
    say('Внесение и изъятие выполняет начальник смены');
    return;
  }
  const dialog = document.createElement('dialog');
  dialog.className = 'cash-dialog';
  let amount = '';
  const title = document.createElement('h2');
  title.textContent = direction === 'in' ? 'Внесение в ящик' : 'Изъятие из ящика';
  const output = document.createElement('output');
  output.textContent = '0 ₸';
  const reasons = document.createElement('div');
  reasons.className = 'cash-reasons';
  // Back-office cash types of this direction (edge 031), else today's two presets.
  const choices = cashChoices(model.state.posConfig, direction);
  let choice = choices[0];
  for (const value of choices) {
    const b = document.createElement('button');
    b.textContent = value.label;
    b.onclick = () => {
      choice = value;
      for (const item of reasons.children) item.classList.toggle('selected', item === b);
    };
    if (value === choice) b.className = 'selected';
    reasons.append(b);
  }
  // A typed movement may carry a comment (it becomes the reason text); presets need none.
  const comment = document.createElement('input');
  comment.className = 'cash-comment';
  comment.maxLength = 300;
  comment.placeholder = 'Комментарий (необязательно)';
  const typed = choices.some((value) => value.type_code);
  const keys = document.createElement('div');
  keys.className = 'cash-keys';
  for (const key of ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫']) {
    const b = document.createElement('button');
    b.textContent = key;
    b.onclick = () => {
      amount =
        key === 'C'
          ? ''
          : key === '⌫'
            ? amount.slice(0, -1)
            : amount.length < 7
              ? amount + key
              : amount;
      output.textContent = money((BigInt(amount || 0) * 100n).toString());
    };
    keys.append(b);
  }
  const actions = document.createElement('div');
  actions.className = 'cash-actions';
  const cancel = document.createElement('button');
  cancel.textContent = 'Отмена';
  cancel.onclick = () => dialog.close();
  const submit = document.createElement('button');
  submit.textContent = 'Сохранить';
  submit.onclick = async () => {
    if (blocked() || BigInt(amount || 0) <= 0n) return;
    submit.disabled = true;
    const body = cashMovementBody(
      direction,
      (BigInt(amount) * 100n).toString(),
      choice,
      typed ? comment.value : '',
    );
    await model.moveCash(direction, body.amount_minor, body.reason, body.type_code);
    dialog.close();
    if (!model.state.error) say('Движение сохранено в журнале смены');
  };
  actions.append(cancel, submit);
  dialog.append(title, output, reasons, ...(typed ? [comment] : []), keys, actions);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}
model.subscribe(schedule);
schedule();
await model.boot();
if (model.state.actor) {
  await model.refreshStops();
  if (!model.state.draft && !model.state.pending) model.newDraft();
}
if (model.state.actor)
  reference.setState({
    screen: model.state.shift ? 'work' : 'openshift',
    ...(model.state.shift ? {} : openingCash()),
  });
starting = false;
schedule();
setInterval(() => {
  for (const e of root.querySelectorAll('[data-clock]')) e.textContent = time();
  if (reference.state.clock !== time()) schedule();
  // Kaspi Smart POS of this desk (ADR-0017): one poll a second while the terminal decides.
  if (model.state.actor && model.terminalHold) void sale.tick();
  // A restart found the amount this cashier sent to the terminal (P0-4): back to its pay screen.
  const held = model.state.terminal;
  if (
    held &&
    (model.terminalHold || held.state === 'lost') &&
    model.state.quote?.quote_id === held.quote_id &&
    !sale.state.screen
  )
    sale.setState({ screen: 'pay', method: 'kaspi_terminal' });
}, 1000);
// One poll cycle at a time: a request may wait up to 12 s while the tick comes every 3 s, so
// without this a slow edge collects overlapping cycles. A cycle that never settles is given up
// after a minute.
let pollStartedAt = null;
setInterval(() => {
  if (!model.state.actor || blocked() || document.hidden) return;
  if (pollStartedAt !== null && Date.now() - pollStartedAt < 60000) return;
  const started = (pollStartedAt = Date.now());
  // The stop poll keeps its failure to itself: it never replaces the error of an action.
  void Promise.all([model.refreshOperations(), model.refreshStops(true)])
    .then(async () => {
      if (blocked()) return;
      // Paid mode only (no request otherwise): Webkassa states of the rows on screen.
      if (reference.state.tab === 'orders') {
        readBranch(true);
        await model.refreshSaleReceipts(dayOrders().map((o) => o.order_id));
      }
      if (!blocked()) await model.syncMenu();
      // Kiosk receipts on this desk's printer (Webkassa points only; 404 otherwise).
      if (model.saleMode && !blocked()) await ops.kioskTick();
    })
    .finally(() => {
      if (pollStartedAt === started) pollStartedAt = null;
    });
}, 3000);
// Physical keyboards are supplementary; the on-screen keypad remains primary.
document.addEventListener('keydown', (event) => {
  if (reference.state.screen !== 'lock' || event.target.matches('input,textarea')) return;
  if (/^\d$/.test(event.key)) {
    const keys = pinKeys('pin');
    keys.find((k) => k.label === event.key)?.tap();
  } else if (event.key === 'Backspace')
    reference.setState({ pin: reference.state.pin.slice(0, -1) });
});
