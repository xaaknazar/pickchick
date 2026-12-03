// «Подключение кассы» (0.6.6): an unlinked cash desk on its own monoblock enters the one-time code
// from the back office. The page only collects the code; main (apps/pos-desktop/lan-pairing.mjs)
// finds the point server, checks it, pairs, saves the settings and reloads into the PIN login.
// «Код из 4 цифр» (owner 03.12.2026): the back office shows 4 digits; main asks the cloud what
// they stand for. The long code of 32 symbols still works, without internet.

/** The code typed so far: digits and a-f (dashes, spaces and case ignored, extra cut off). */
export function pairCodeDigits(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^0-9a-f]/g, '')
    .slice(0, 32);
}
/** 'short' for 4 digits, 'long' for the 32 symbols of the long code, else null. */
export function pairCodeKind(digits) {
  if (digits.length === 4 && /^[0-9]+$/.exec(digits)) return 'short';
  return digits.length === 32 && /^[0-9a-f]+$/.exec(digits) ? 'long' : null;
}
/** 4 digits as they are; the long code grouped as the back office shows it: xxxx-xxxx-... */
export function formatPairCode(digits) {
  if (digits.length <= 4) return digits;
  return (digits.match(/.{1,4}/g) ?? []).join('-');
}
const DIGIT_KEYS = [...'1234567890'];
const LETTER_KEYS = [...'abcdef'];
const WRONG_FORMAT = 'Введите 4 цифры из бэк-офиса (или длинный код из 32 знаков)';
const element = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/**
 * Draws the screen into `root`. `api` is the preload's pickchickPosPairing. `openInstall`, when
 * given, opens «Установка основной кассы» (install-view.js) for the first register of a point,
 * with the 4 digits when the cloud says they are a main register code.
 */
export function showPairing(root, config, api = globalThis.pickchickPosPairing, openInstall) {
  let digits = '',
    busy = false,
    done = false,
    waitUntil = 0,
    timer = null,
    letters = false;
  const screen = element('div', 'pairing');
  screen.setAttribute('data-pos', '1');
  screen.setAttribute('data-screen-label', 'Подключение кассы');
  const logo = element('div', 'pin-logo pairing-logo');
  const image = element('img');
  image.src = '/v2/assets/logo.png';
  image.alt = 'Pick Chick';
  logo.append(image);
  const title = element('div', 'pairing-title', 'Подключение кассы');
  const hint = element(
    'div',
    'pairing-hint',
    'Введите 4 цифры из бэк-офиса: «Устройства», «Добавить кассу»',
  );
  const form = element('form', 'pairing-form');
  form.noValidate = true;
  const input = element('input', 'pairing-code');
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.inputMode = 'numeric';
  input.maxLength = 39;
  input.placeholder = '0000';
  input.setAttribute('aria-label', 'Код подключения');
  const keypad = element('div', 'pairing-keypad');
  const status = element('div', 'pairing-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const submit = element('button', 'pairing-submit', 'Подключить');
  submit.type = 'submit';
  const footer = element(
    'div',
    'pairing-footer',
    'Моноблок и сервер точки должны быть в одной сети' +
      (typeof config?.appVersion === 'string' ? ` · PickChick POS ${config.appVersion}` : ''),
  );
  const keyButton = (label, className, tap) => {
    const key = element('button', 'pairing-key' + (className ? ' ' + className : ''), label);
    key.type = 'button';
    key.addEventListener('click', () => {
      if (busy || done) return;
      tap();
      sync();
      input.focus();
    });
    return key;
  };
  // Digits first, as a PIN pad; the letters a-f of the long code only on request.
  const letterKeys = LETTER_KEYS.map((key) =>
    keyButton(key, 'pairing-key-letter', () => (digits = pairCodeDigits(digits + key))),
  );
  for (const key of DIGIT_KEYS)
    keypad.append(keyButton(key, '', () => (digits = pairCodeDigits(digits + key))));
  keypad.append(
    ...letterKeys,
    keyButton('⌫', 'pairing-key-wide', () => (digits = digits.slice(0, -1))),
    keyButton('Стереть', 'pairing-key-wide', () => (digits = '')),
  );
  const longCode = element(
    'button',
    'pairing-link pairing-long',
    'У меня длинный код из 32 знаков',
  );
  longCode.type = 'button';
  longCode.addEventListener('click', () => {
    if (busy || done) return;
    letters = true;
    sync();
    input.focus();
  });
  const say = (text, tone = '') => {
    status.textContent = text;
    status.className = 'pairing-status' + (tone ? ' pairing-status-' + tone : '');
  };
  function sync() {
    const formatted = formatPairCode(digits);
    if (input.value !== formatted) input.value = formatted;
    const wait = Math.ceil((waitUntil - Date.now()) / 1000);
    input.disabled = busy || done;
    for (const key of keypad.children) key.disabled = busy || done;
    // A letter typed on a keyboard is a long code too.
    if (/[a-f]/.exec(digits)) letters = true;
    for (const key of letterKeys) key.hidden = !letters;
    // Digits only: the same 3-column pad as «Установка основной кассы».
    keypad.classList.toggle('install-keypad', !letters);
    longCode.hidden = letters;
    input.inputMode = letters ? 'text' : 'numeric';
    input.placeholder = letters ? 'xxxx-xxxx-xxxx-xxxx-xxxx-xxxx-xxxx-xxxx' : '0000';
    submit.disabled = busy || done || wait > 0 || !pairCodeKind(digits);
    submit.textContent = busy
      ? 'Подключаем…'
      : done
        ? 'Подключено'
        : wait > 0
          ? `Подключить · ${wait} с`
          : 'Подключить';
  }
  const tick = () => {
    sync();
    if (Date.now() >= waitUntil) {
      clearInterval(timer);
      timer = null;
    }
  };
  input.addEventListener('input', () => {
    digits = pairCodeDigits(input.value);
    sync();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || done || Date.now() < waitUntil) return;
    const kind = pairCodeKind(digits);
    if (!kind) {
      say(WRONG_FORMAT, 'error');
      return;
    }
    if (typeof api?.pair !== 'function') {
      say('Подключение кассы доступно только в программе PickChick POS', 'error');
      return;
    }
    busy = true;
    say(
      kind === 'short'
        ? 'Проверяем код и ищем сервер точки. Это может занять до минуты…'
        : 'Ищем сервер точки в сети. Это может занять до минуты…',
    );
    sync();
    let result;
    try {
      result = await api.pair(formatPairCode(digits));
    } catch {
      result = null;
    }
    busy = false;
    // The digits are a main register code: that screen takes them over.
    if (result?.code === 'POINT_INSTALL' && typeof openInstall === 'function') {
      openInstall(digits);
      return;
    }
    if (result?.code === 'POINT_INSTALL') result = { message: WRONG_FORMAT };
    if (result?.ok === true) {
      done = true;
      const name = typeof result.name === 'string' ? result.name.slice(0, 120) : '';
      say(`Касса подключена${name ? ': ' + name : ''}. Открываем вход по PIN…`, 'ok');
    } else {
      const text =
        typeof result?.message === 'string' && result.message
          ? result.message.slice(0, 300)
          : 'Сервер точки не ответил. Попробуйте ещё раз';
      say(text, 'error');
      // A refused code is spent: the next one is typed from scratch.
      if (result?.code === 'CODE_REJECTED' || result?.code === 'SHORT_INVALID_CODE') digits = '';
      const wait = Number(result?.retryAfter);
      if (Number.isInteger(wait) && wait > 0 && wait <= 3600) {
        waitUntil = Date.now() + wait * 1000;
        timer ??= setInterval(tick, 1000);
      }
    }
    sync();
    if (!done) input.focus();
  });
  form.append(input, keypad, longCode, status, submit);
  screen.append(logo, title, hint, form);
  if (typeof openInstall === 'function') {
    const main = element('button', 'pairing-link', 'Это основная касса точки (сервер)');
    main.type = 'button';
    main.addEventListener('click', () => !busy && !done && openInstall(''));
    screen.append(main);
  }
  screen.append(footer);
  root.replaceChildren(screen);
  sync();
  input.focus();
}
