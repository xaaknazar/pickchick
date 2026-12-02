// «Подключение кассы» (0.6.6): an unlinked cash desk on its own monoblock enters the one-time code
// from the back office. The page only collects the code; main (apps/pos-desktop/lan-pairing.mjs)
// finds the point server, checks it, pairs, saves the settings and reloads into the PIN login.

/** The 32 hex characters typed so far (dashes, spaces and case ignored, extra cut off). */
export function pairCodeDigits(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^0-9a-f]/g, '')
    .slice(0, 32);
}
/** Grouped as the back office shows it: xxxx-xxxx-... */
export function formatPairCode(digits) {
  return (digits.match(/.{1,4}/g) ?? []).join('-');
}
const KEYS = [...'0123456789abcdef'];
const WRONG_FORMAT = 'Проверьте код: 32 знака, цифры и латинские буквы от a до f';
const element = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/**
 * Draws the screen into `root`. `api` is the preload's pickchickPosPairing. `openInstall`, when
 * given, opens «Установка основной кассы» (install-view.js) for the first register of a point.
 */
export function showPairing(root, config, api = globalThis.pickchickPosPairing, openInstall) {
  let digits = '',
    busy = false,
    done = false,
    waitUntil = 0,
    timer = null;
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
    'Введите одноразовый код из бэк-офиса (раздел «Устройства»)',
  );
  const form = element('form', 'pairing-form');
  form.noValidate = true;
  const input = element('input', 'pairing-code');
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.inputMode = 'text';
  input.maxLength = 39;
  input.placeholder = 'xxxx-xxxx-xxxx-xxxx-xxxx-xxxx-xxxx-xxxx';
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
  for (const key of KEYS)
    keypad.append(keyButton(key, '', () => (digits = pairCodeDigits(digits + key))));
  keypad.append(
    keyButton('⌫', 'pairing-key-wide', () => (digits = digits.slice(0, -1))),
    keyButton('Стереть', 'pairing-key-wide', () => (digits = '')),
  );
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
    submit.disabled = busy || done || wait > 0 || digits.length !== 32;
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
    if (digits.length !== 32) {
      say(WRONG_FORMAT, 'error');
      return;
    }
    if (typeof api?.pair !== 'function') {
      say('Подключение кассы доступно только в программе PickChick POS', 'error');
      return;
    }
    busy = true;
    say('Ищем сервер точки в сети. Это может занять до минуты…');
    sync();
    let result;
    try {
      result = await api.pair(formatPairCode(digits));
    } catch {
      result = null;
    }
    busy = false;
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
      if (result?.code === 'CODE_REJECTED') digits = '';
      const wait = Number(result?.retryAfter);
      if (Number.isInteger(wait) && wait > 0 && wait <= 3600) {
        waitUntil = Date.now() + wait * 1000;
        timer ??= setInterval(tick, 1000);
      }
    }
    sync();
    if (!done) input.focus();
  });
  form.append(input, keypad, status, submit);
  screen.append(logo, title, hint, form);
  if (typeof openInstall === 'function') {
    const main = element('button', 'pairing-link', 'Это основная касса точки (сервер)');
    main.type = 'button';
    main.addEventListener('click', () => !busy && !done && openInstall());
    screen.append(main);
  }
  screen.append(footer);
  root.replaceChildren(screen);
  sync();
  input.focus();
}
