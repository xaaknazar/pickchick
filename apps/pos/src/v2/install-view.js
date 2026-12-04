// «Установить основную кассу» (owner 02.12.2026): the first register of a point becomes its
// server. Opened from «Подключение кассы» by «Это основная касса точки». The page only collects
// the 4-digit code from the back office and shows what the cloud says about the point; main
// (apps/pos-desktop/point-install.mjs) talks to the cloud and, later, runs the server installer.

/** The code is 4 digits (owner 03.12.2026: «4 цифры»). */
export const INSTALL_ALPHABET = '1234567890';
/** The 4 digits typed so far (other symbols dropped). */
export function installCodeSymbols(text) {
  return [...String(text ?? '')]
    .filter((c) => INSTALL_ALPHABET.includes(c))
    .join('')
    .slice(0, 4);
}
/** As the back office shows it: 4 digits. */
export const formatInstallCode = (symbols) => symbols;

const element = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const UNAVAILABLE = 'Облако PickChick сейчас не отвечает. Повторите через несколько минут.';

/**
 * Draws the screen into `root`. `api` is the preload's pickchickPosInstall; `back` returns to
 * «Подключение кассы» (a desk code). `initial`: 4 digits typed there that the cloud named a main
 * register code; they are checked at once.
 */
export function showInstall(
  root,
  config,
  back,
  api = globalThis.pickchickPosInstall,
  initial = '',
) {
  let symbols = installCodeSymbols(initial),
    busy = false,
    installing = false,
    point = null;
  const screen = element('div', 'pairing install');
  screen.setAttribute('data-pos', '1');
  screen.setAttribute('data-screen-label', 'Установка основной кассы');
  const logo = element('div', 'pin-logo pairing-logo');
  const image = element('img');
  image.src = '/v2/assets/logo.png';
  image.alt = 'Pick Chick';
  logo.append(image);
  const title = element('div', 'pairing-title', 'Установка основной кассы');
  const hint = element(
    'div',
    'pairing-hint',
    'Основная касса - первая касса точки, её сервер. Введите код из бэк-офиса: «Устройства», «Установить основную кассу».',
  );
  const form = element('form', 'pairing-form');
  form.noValidate = true;
  const input = element('input', 'pairing-code install-code');
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.maxLength = 4;
  input.inputMode = 'numeric';
  input.placeholder = '0000';
  input.setAttribute('aria-label', 'Код основной кассы');
  const keypad = element('div', 'pairing-keypad install-keypad');
  const status = element('div', 'pairing-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const submit = element('button', 'pairing-submit', 'Проверить код');
  submit.type = 'submit';
  const result = element('section', 'install-point');
  result.hidden = true;
  // An install that stopped after the cloud took its code goes on without a code (03.12.2026).
  const resumeBox = element('section', 'install-point install-resume');
  resumeBox.hidden = true;
  const other = element('button', 'pairing-link', 'Это вторая касса: ввести код «Добавить кассу»');
  other.type = 'button';
  other.addEventListener('click', () => !busy && back());
  const footer = element(
    'div',
    'pairing-footer',
    'Нужен интернет' +
      (typeof config?.appVersion === 'string' ? ` · PickChick POS ${config.appVersion}` : ''),
  );
  const say = (text, tone = '') => {
    status.textContent = text;
    status.className = 'pairing-status' + (tone ? ' pairing-status-' + tone : '');
  };
  const key = (label, className, tap) => {
    const button = element('button', 'pairing-key' + (className ? ' ' + className : ''), label);
    button.type = 'button';
    button.addEventListener('click', () => {
      if (busy) return;
      tap();
      point = null;
      sync();
      input.focus();
    });
    return button;
  };
  for (const c of INSTALL_ALPHABET)
    keypad.append(key(c, '', () => (symbols = installCodeSymbols(symbols + c))));
  keypad.append(
    key('⌫', 'pairing-key-wide', () => (symbols = symbols.slice(0, -1))),
    key('Стереть', 'pairing-key-wide', () => (symbols = '')),
  );
  function showPoint() {
    result.replaceChildren();
    result.hidden = !point;
    if (!point) return;
    result.append(element('div', 'install-point-name', point.branch.name));
    const list = element('ul', 'install-registers');
    list.append(
      element(
        'li',
        '',
        point.server ? 'Основная касса: уже установлена' : 'Основная касса: ещё нет',
      ),
    );
    for (const r of point.registers)
      list.append(element('li', '', r.name + (r.status === 'active' ? '' : ' (ждёт подключения)')));
    result.append(list);
    const again = element('button', 'pairing-link install-again', 'Ввести другой код');
    again.type = 'button';
    again.addEventListener('click', () => {
      if (busy) return;
      symbols = '';
      point = null;
      say('');
      sync();
      input.focus();
    });
    if (point.server) {
      result.append(
        element(
          'p',
          'install-note',
          'У этой точки основная касса уже есть. Для этого компьютера получите в бэк-офисе код «Добавить кассу».',
        ),
        again,
      );
      return;
    }
    const install = element(
      'button',
      'pairing-submit install-go',
      'Сделать этот компьютер сервером точки',
    );
    install.type = 'button';
    install.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      sync();
      say('Готовим установку сервера. Windows попросит разрешение - нажмите «Да».');
      let answer;
      try {
        answer = await api.install(formatInstallCode(symbols));
      } catch {
        answer = null;
      }
      if (answer?.ok === true && answer.started === true) {
        // The install runs in main; the screen follows it until the desk opens its PIN login.
        // While the server installs, the point stays on screen without its buttons.
        installing = true;
        sync();
        await follow();
        return;
      }
      busy = false;
      say(
        typeof answer?.message === 'string' && answer.message
          ? answer.message.slice(0, 300)
          : UNAVAILABLE,
        'error',
      );
      sync();
    });
    if (!installing) result.append(install, again);
  }
  async function follow() {
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      let answer;
      try {
        answer = await api.status();
      } catch {
        answer = null;
      }
      const progress = answer?.ok === true ? answer.progress : null;
      const text = typeof progress?.text === 'string' ? progress.text.slice(0, 300) : '';
      if (progress?.phase === 'failed') {
        busy = false;
        installing = false;
        say(text || UNAVAILABLE, 'error');
        sync();
        await offerResume();
        return;
      }
      if (progress?.phase === 'linked') {
        say(text, 'ok');
        return;
      }
      if (text) say(text);
    }
  }
  async function offerResume() {
    if (typeof api?.status !== 'function' || typeof api?.resume !== 'function') return;
    let answer;
    try {
      answer = await api.status();
    } catch {
      return;
    }
    resumeBox.hidden = !(answer?.ok === true && answer.resumable === true) || installing;
    if (resumeBox.hidden) return;
    const go = element('button', 'pairing-submit install-go', 'Продолжить установку');
    go.type = 'button';
    go.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      sync();
      say('Продолжаем установку. Windows попросит разрешение - нажмите «Да».');
      let started;
      try {
        started = await api.resume();
      } catch {
        started = null;
      }
      if (started?.ok === true && started.started === true) {
        resumeBox.hidden = true;
        installing = true;
        sync();
        await follow();
        return;
      }
      busy = false;
      say(
        typeof started?.message === 'string' && started.message
          ? started.message.slice(0, 300)
          : UNAVAILABLE,
        'error',
      );
      sync();
    });
    resumeBox.replaceChildren(
      element('div', 'install-point-name', 'Установка сервера остановилась'),
      element(
        'p',
        'install-note',
        'Код из бэк-офиса уже принят. Продолжите установку с того же места, новый код не нужен.',
      ),
      go,
    );
  }
  function sync() {
    const formatted = formatInstallCode(symbols);
    if (input.value !== formatted) input.value = formatted;
    input.disabled = busy;
    for (const k of keypad.children) k.disabled = busy;
    // The point is found: the keypad steps aside so the answer fits a 768-pixel screen.
    keypad.hidden = Boolean(point);
    submit.disabled = busy || symbols.length !== 4;
    submit.textContent = busy && !point ? 'Проверяем…' : 'Проверить код';
    submit.hidden = Boolean(point);
    other.disabled = busy;
    showPoint();
  }
  input.addEventListener('input', () => {
    symbols = installCodeSymbols(input.value);
    point = null;
    sync();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || symbols.length !== 4) {
      if (symbols.length !== 4) say('Код - 4 цифры из бэк-офиса', 'error');
      return;
    }
    if (typeof api?.inspect !== 'function') {
      say('Установка доступна только в программе PickChick POS', 'error');
      return;
    }
    busy = true;
    say('Проверяем интернет и код…');
    sync();
    let answer;
    try {
      answer = await api.inspect(formatInstallCode(symbols));
    } catch {
      answer = null;
    }
    busy = false;
    if (answer?.ok === true && answer.point) {
      point = answer.point;
      say(point.server ? '' : 'Проверьте точку и нажмите кнопку ниже.', 'ok');
    } else
      say(
        typeof answer?.message === 'string' && answer.message
          ? answer.message.slice(0, 300)
          : UNAVAILABLE,
        'error',
      );
    sync();
  });
  form.append(input, keypad, status, submit, result);
  screen.append(logo, title, hint, resumeBox, form, other, footer);
  root.replaceChildren(screen);
  sync();
  input.focus();
  void offerResume();
  if (symbols.length === 4) form.requestSubmit();
}
