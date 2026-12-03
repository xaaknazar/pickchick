/* global require */
// eslint-disable-next-line @typescript-eslint/no-require-imports -- Sandboxed Electron preloads require CommonJS.
const { contextBridge, ipcRenderer } = require('electron');

function call(operation, key, value) {
  if (
    operation !== 'endSession' &&
    (typeof key !== 'string' ||
      key.length > 160 ||
      (operation === 'set' && (typeof value !== 'string' || value.length > 100000)))
  )
    throw new Error('STORAGE_UNAVAILABLE');
  // The synchronous acknowledgement is the controller's save-before-POST
  // barrier. Only this small journal API crosses the isolated context.
  const result = ipcRenderer.sendSync(
    'pickchick-pos:journal-v1',
    operation === 'endSession'
      ? { operation }
      : operation === 'get'
        ? { operation, key }
        : { operation, key, value },
  );
  if (!result || result.ok !== true) throw new Error('STORAGE_UNAVAILABLE');
  return result.value;
}
contextBridge.exposeInMainWorld('pickchickPosJournal', {
  getItem: (key) => call('get', key),
  setItem: (key, value) => {
    call('set', key, value);
  },
  endSession: () => {
    call('endSession');
  },
});

contextBridge.exposeInMainWorld('pickchickPosWindow', {
  isFullscreen: () => ipcRenderer.invoke('pickchick-pos:window-v1', 'state'),
  toggleFullscreen: () => ipcRenderer.invoke('pickchick-pos:window-v1', 'toggle'),
  onChange: (listener) => {
    if (typeof listener !== 'function') throw new TypeError('Expected listener');
    const receive = (_event, value) => {
      if (typeof value === 'boolean') listener(value);
    };
    ipcRenderer.on('pickchick-pos:fullscreen-v1', receive);
    return () => ipcRenderer.removeListener('pickchick-pos:fullscreen-v1', receive);
  },
});

// Tickets and the cash drawer (contracts section 5.8). Only plain JSON crosses: main validates the
// ticket and builds the paper. Each call is one attempt; the answer is
// {state:'sent'|'failed'|'unknown'|'not_configured'|'unsupported', code?}.
contextBridge.exposeInMainWorld('pickchickPosPrinter', {
  print: (ticket) => {
    let json;
    try {
      json = JSON.stringify(ticket);
    } catch {
      json = undefined;
    }
    if (typeof json !== 'string' || json.length > 32000)
      return Promise.resolve({ state: 'failed', code: 'INVALID_TICKET' });
    return ipcRenderer.invoke('pickchick-pos:printer-v1', {
      operation: 'print',
      ticket: JSON.parse(json),
    });
  },
  openDrawer: () => ipcRenderer.invoke('pickchick-pos:printer-v1', { operation: 'drawer' }),
});

// The customer display on the second screen: what the guest may see of the order on the till.
// Main validates the view; with no second screen it is dropped.
contextBridge.exposeInMainWorld('pickchickPosCustomer', {
  show: (view) => {
    let json;
    try {
      json = JSON.stringify(view);
    } catch {
      return;
    }
    if (typeof json === 'string' && json.length <= 32000)
      ipcRenderer.send('pickchick-pos:customer-v1', JSON.parse(json));
  },
});

// «Подключение кассы» of an unlinked desk (0.6.6): only the typed code crosses, as text. Main
// checks it, finds the point server and answers {ok:true, name} or {ok:false, code, message,
// retryAfter?}; then it reloads the page into the PIN login itself.
contextBridge.exposeInMainWorld('pickchickPosPairing', {
  pair: (code) =>
    ipcRenderer.invoke('pickchick-pos:pairing-v1', {
      operation: 'pair',
      code: typeof code === 'string' ? code.slice(0, 64) : '',
    }),
});

// «Установить основную кассу» (owner 02.12.2026, point-install.mjs): its own channel, only the
// typed 4-digit code crosses, as text. Main answers {ok:true, point}, {ok:true, started} or
// {ok:false, code, message}.
// iiko item 4: {desk_ahead_ms: number|null}, this desk's clock minus the cloud's.
contextBridge.exposeInMainWorld('pickchickPosClock', {
  cloudOffset: () => ipcRenderer.invoke('pickchick-pos:clock-v1'),
});

// iiko item 8: «Собрать отчёт для поддержки». collect() -> {ok, name, bytes} or {ok:false, message};
// show() opens the folder with the last report.
contextBridge.exposeInMainWorld('pickchickPosSupport', {
  collect: () => ipcRenderer.invoke('pickchick-pos:support-v1', 'collect'),
  show: () => ipcRenderer.invoke('pickchick-pos:support-v1', 'show'),
});

contextBridge.exposeInMainWorld('pickchickPosInstall', {
  inspect: (code) =>
    ipcRenderer.invoke('pickchick-pos:point-install-v1', {
      operation: 'inspect',
      code: typeof code === 'string' ? code.slice(0, 40) : '',
    }),
  install: (code) =>
    ipcRenderer.invoke('pickchick-pos:point-install-v1', {
      operation: 'install',
      code: typeof code === 'string' ? code.slice(0, 40) : '',
    }),
  // Progress of the started install: {ok:true, resumable, progress:{phase, text}}.
  status: () =>
    ipcRenderer.invoke('pickchick-pos:point-install-v1', { operation: 'status', code: '' }),
  // «Продолжить установку» of an install that stopped after its claim; no code crosses.
  resume: () =>
    ipcRenderer.invoke('pickchick-pos:point-install-v1', { operation: 'resume', code: '' }),
});
