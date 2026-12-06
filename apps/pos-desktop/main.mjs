import {
  app,
  BrowserWindow,
  Menu,
  protocol,
  screen,
  session,
  dialog,
  ipcMain,
  net,
  shell,
} from 'electron';
import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { clearInterval, setInterval } from 'node:timers';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CUSTOMER_URL,
  createCustomerHandler,
  isAllowedCustomerURL,
  pickCustomerDisplay,
  validateCustomerView,
} from './customer-display.mjs';
import { createJournalStore, journalsSettled } from './journal.mjs';
import { linkDesk, PAIRING_MESSAGES, PairingError, readLanKey } from './lan-pairing.mjs';
import {
  checkInternet,
  cloudClockOffset,
  claimPairingCode,
  cloudOrigin,
  codeKind,
  inspectPoint,
  SHORT_CODE_MESSAGES,
  POINT_INSTALL_MESSAGES,
  normalizeInstallCode,
  PointInstallError,
} from './point-install.mjs';
import { createPointInstall, downloadText, POINT_KIT_STEPS } from './point-kit.mjs';
import { createPrinter } from './printer.mjs';
import { createSupportReport, SUPPORT_MESSAGES } from './support-report.mjs';
import {
  APP_URL,
  createProtocolHandler,
  desktopAppVersion,
  desktopClientVersion,
  isAllowedRendererURL,
  validateConfig,
} from './protocol.mjs';
import { watchRenderer } from './renderer-recovery.mjs';
import { createUpdater, readFeed, validateFeed } from './updater.mjs';

// This origin and profile are part of the existing POS journal's storage identity.
// They must not depend on the app version, installation path, or a random port.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'pickchick-pos',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);
app.enableSandbox();
app.setName('PickChick POS');
const testDataDir = !app.isPackaged ? process.env.PICKCHICK_POS_TEST_USER_DATA : undefined;
if (testDataDir && !isAbsolute(testDataDir))
  throw new Error('Test profile must be an absolute path');
app.setPath('userData', testDataDir || join(app.getPath('appData'), 'PickChickPOS'));
app.setAppUserModelId('kz.pickchick.pos');
const ownsInstance = app.requestSingleInstanceLock();
let window;
let fullscreenChange;
// The guest's screen of a dual-screen monoblock and the last view the till sent to it.
let customer = null;
let customerView = { kind: 'idle' };
// Hidden print windows of the Windows driver (contracts section 5.8); closed with the app.
const sheets = new Set();
/**
 * Prints one ticket's HTML (built by printer.mjs from typed JSON) on the Windows queue
 * `deviceName` from a hidden window without scripts, images or network. 'sent': the spooler took
 * the job; 'failed': it was not printed. No answer is decided by the caller (unknown).
 */
async function printHtml(printSession, { html, deviceName, heightMicrons }) {
  const sheet = new BrowserWindow({
    show: false,
    width: 320,
    height: 640,
    webPreferences: {
      session: printSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false,
      images: false,
      webgl: false,
      webSecurity: true,
      spellcheck: false,
      devTools: false,
    },
  });
  sheets.add(sheet);
  const close = () => {
    clearTimeout(reap);
    sheets.delete(sheet);
    if (!sheet.isDestroyed()) sheet.destroy();
  };
  // A job the spooler never answers still frees its window.
  const reap = setTimeout(close, 120000);
  try {
    await sheet.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    const printers = await sheet.webContents.getPrintersAsync();
    if (!printers.some((printer) => printer.name === deviceName)) {
      close();
      return 'failed';
    }
  } catch {
    close();
    return 'failed';
  }
  return new Promise((resolve) => {
    try {
      sheet.webContents.print(
        {
          silent: true,
          deviceName,
          printBackground: false,
          color: false,
          copies: 1,
          margins: { marginType: 'none' },
          pageSize: { width: 80000, height: heightMicrons },
        },
        (success) => {
          close();
          resolve(success ? 'sent' : 'failed');
        },
      );
    } catch {
      close();
      resolve('failed');
    }
  });
}
// What stands in the window title: the build and the address the point server knows this
// device by (docs/operations/lan-clients.md), so that nobody has to look it up in Windows.
function windowTitle() {
  const addresses = Object.values(networkInterfaces())
    .flat()
    .filter(
      (entry) =>
        entry?.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.'),
    )
    .map((entry) => entry.address)
    .slice(0, 2);
  return (
    `PickChick POS ${app.getVersion()} · ` +
    (addresses.length ? `адрес моноблока ${addresses.join(', ')}` : 'нет сети')
  );
}
function toggleFullscreen() {
  if (fullscreenChange) return fullscreenChange;
  const target = !window.isFullScreen();
  const event = target ? 'enter-full-screen' : 'leave-full-screen';
  fullscreenChange = new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timeout);
      resolve(window.isFullScreen());
    };
    const timeout = setTimeout(() => {
      window.removeListener(event, done);
      reject(new Error('WINDOW_CONTROL_UNAVAILABLE'));
    }, 10000);
    window.once(event, done);
    window.setFullScreen(target);
  }).finally(() => {
    fullscreenChange = null;
  });
  return fullscreenChange;
}
function sendCustomerView() {
  if (customer && !customer.isDestroyed() && !customer.webContents.isLoading())
    customer.webContents.send('pickchick-pos-customer:view-v1', customerView);
}
/**
 * Opens the customer window full screen on the second display, moves it when displays change
 * and closes it when the second display is gone. Never takes focus from the till.
 */
function placeCustomerWindow(customerSession, config) {
  const target = pickCustomerDisplay(screen.getAllDisplays(), screen.getPrimaryDisplay(), config);
  if (!target) {
    if (customer && !customer.isDestroyed()) customer.destroy();
    customer = null;
    return;
  }
  if (customer && !customer.isDestroyed()) {
    const now = customer.getBounds(),
      want = target.bounds;
    if (
      now.x === want.x &&
      now.y === want.y &&
      now.width === want.width &&
      now.height === want.height
    )
      return;
    customer.setFullScreen(false);
    customer.setBounds(target.bounds);
    customer.setFullScreen(true);
    return;
  }
  customer = new BrowserWindow({
    ...target.bounds,
    title: 'PickChick',
    backgroundColor: '#0047bb',
    show: false,
    frame: false,
    focusable: false,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    closable: true,
    fullscreenable: true,
    autoHideMenuBar: true,
    webPreferences: {
      session: customerSession,
      preload: fileURLToPath(new URL('./customer-preload.cjs', import.meta.url)),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      experimentalFeatures: false,
      navigateOnDragDrop: false,
      devTools: !app.isPackaged,
    },
  });
  const opened = customer;
  opened.once('ready-to-show', () => {
    opened.setBounds(target.bounds);
    opened.showInactive();
    opened.setFullScreen(true);
  });
  opened.on('page-title-updated', (event) => event.preventDefault());
  opened.on('closed', () => {
    if (customer === opened) customer = null;
  });
  // A crashed customer page comes back on its own; the till never waits for it.
  opened.webContents.on('render-process-gone', () => {
    if (!opened.isDestroyed()) void opened.loadURL(CUSTOMER_URL).catch(() => {});
  });
  void opened.loadURL(CUSTOMER_URL).catch(() => {});
}
if (!ownsInstance) app.quit();
else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.show();
    window?.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.on('will-frame-navigate', (event) => event.preventDefault());
    contents.on('will-redirect', (event) => event.preventDefault());
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });
  app
    .whenReady()
    .then(async () => {
      const profile = app.getPath('userData');
      await mkdir(profile, { recursive: true });
      const configPath = join(profile, 'config.json');
      let config = {};
      try {
        if ((await stat(configPath)).size > 64000) throw new Error('INVALID_POS_CONFIG');
        config = JSON.parse(await readFile(configPath, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      config = validateConfig(config);
      // A desk linked by code (0.6.6) proves itself with its own key; without it, it cannot start.
      let lanKey = config.lanKey ? await readLanKey(profile) : undefined;
      if (config.lanKey && !lanKey) throw new Error('INVALID_POS_CONFIG');
      // No terminal yet: an unlinked monoblock shows «Подключение кассы» instead of the PIN login.
      let pairing = config.terminalId === undefined;
      const journal = createJournalStore({ directory: join(profile, 'journal-v1') });
      // Self-update (docs/operations/desktop-updates.md): the installed Windows build with a
      // feed only. Nothing here may stop the desk from opening.
      let updater = null;
      try {
        const feed =
          app.isPackaged && process.platform === 'win32' && !process.env.PORTABLE_EXECUTABLE_FILE
            ? readFeed({
                packagedPath: fileURLToPath(new URL('./update-feed.json', import.meta.url)),
                overridePath: join(profile, 'update.json'),
              })
            : null;
        if (feed)
          updater = createUpdater({
            app: 'pos',
            currentVersion: app.getVersion(),
            feed,
            directory: join(profile, 'updates'),
            fetchImpl: (url, init) => net.fetch(url, init),
            spawnImpl: spawn,
            quit: () => app.quit(),
            // Never under a signed-in cashier and never over an unanswered command.
            canApply: () => !journal.hasSession() && journalsSettled(join(profile, 'journal-v1')),
          });
        // An installer verified during the previous run goes in before the desk opens.
        if (updater && (await updater.apply())) return;
      } catch {
        updater = null;
      }
      // Tickets and the drawer (contracts section 5.8): typed JSON in, paper built here.
      const printSession = session.fromPartition('pickchick-pos-print-v1');
      printSession.setPermissionRequestHandler((_contents, _permission, callback) =>
        callback(false),
      );
      printSession.setPermissionCheckHandler(() => false);
      printSession.webRequest.onBeforeRequest((details, callback) =>
        callback({ cancel: !details.url.startsWith('data:text/html;charset=utf-8,') }),
      );
      const printer = createPrinter({
        printer: config.printer,
        printHtml: (job) => printHtml(printSession, job),
      });
      ipcMain.handle('pickchick-pos:printer-v1', (event, message) => {
        if (
          !window ||
          window.isDestroyed() ||
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          event.senderFrame.url !== APP_URL
        )
          throw new Error('PRINTER_UNAVAILABLE');
        return printer.handle(message);
      });
      ipcMain.handle('pickchick-pos:window-v1', (event, operation) => {
        if (
          !window ||
          window.isDestroyed() ||
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          event.senderFrame.url !== APP_URL ||
          !['state', 'toggle'].includes(operation)
        )
          throw new Error('WINDOW_CONTROL_UNAVAILABLE');
        if (operation === 'toggle') return toggleFullscreen();
        return window.isFullScreen();
      });
      ipcMain.on('pickchick-pos:journal-v1', (event, message) => {
        try {
          if (
            !window ||
            event.sender !== window.webContents ||
            event.senderFrame !== window.webContents.mainFrame ||
            event.senderFrame.url !== APP_URL ||
            !message ||
            typeof message !== 'object' ||
            Array.isArray(message)
          )
            throw new Error('STORAGE_UNAVAILABLE');
          const keys = Object.keys(message);
          if (message.operation === 'endSession' && keys.length === 1) {
            journal.setSession(null);
            event.returnValue = { ok: true, value: null };
          } else if (message.operation === 'get' && keys.length === 2 && keys.includes('key'))
            event.returnValue = { ok: true, value: journal.getItem(message.key) };
          else if (
            message.operation === 'set' &&
            keys.length === 3 &&
            keys.includes('key') &&
            keys.includes('value')
          ) {
            journal.setItem(message.key, message.value);
            event.returnValue = { ok: true, value: null };
          } else throw new Error('STORAGE_UNAVAILABLE');
        } catch {
          event.returnValue = { ok: false };
        }
      });
      const isolatedSession = session.fromPartition('persist:pos-v1');
      isolatedSession.setPermissionRequestHandler((_contents, _permission, callback) =>
        callback(false),
      );
      isolatedSession.setPermissionCheckHandler(() => false);
      isolatedSession.setDevicePermissionHandler(() => false);
      isolatedSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
      isolatedSession.on('will-download', (event) => event.preventDefault());
      isolatedSession.webRequest.onBeforeRequest((details, callback) =>
        callback({ cancel: !isAllowedRendererURL(details.url) }),
      );
      const protocolHandler = () =>
        createProtocolHandler({
          assetDir: new URL('./renderer/', import.meta.url),
          config,
          lanKey,
          pairing,
          onSession: (value, sessionId) => journal.setSession(value, sessionId),
          // Which build this desk runs, for pos-sales-setup status (CR pos-2 section 1.1).
          clientVersion: desktopClientVersion(app.getVersion()),
          // Shown on the lock screen of a desk that sells (CR client-5).
          appVersion: desktopAppVersion(app.getVersion()),
        });
      // Replaced once, when «Подключение кассы» links this desk to its point.
      let handler = protocolHandler();
      isolatedSession.protocol.handle('pickchick-pos', (request) => handler(request));
      // «Подключение кассы» (lan-pairing.mjs): the renderer sends only the typed code; main finds
      // the server, checks its proof, pairs, writes config.json and reloads into the PIN login.
      let linking = false;
      let retryUntil = 0;
      const openLinked = (linked) => {
        config = linked.config;
        lanKey = linked.lanKey;
        pairing = false;
        handler = protocolHandler();
        // The renderer shows the success, then the desk opens its PIN login.
        setTimeout(() => {
          if (window && !window.isDestroyed()) void window.loadURL(APP_URL).catch(() => {});
        }, 1500);
      };
      ipcMain.handle('pickchick-pos:pairing-v1', async (event, message) => {
        if (
          !window ||
          window.isDestroyed() ||
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          event.senderFrame.url !== APP_URL
        )
          throw new Error('PAIRING_UNAVAILABLE');
        const refuse = (code, retryAfter) => ({
          ok: false,
          code,
          message: PAIRING_MESSAGES[code],
          ...(retryAfter ? { retryAfter } : {}),
        });
        if (!pairing) return refuse('LINKED');
        if (
          !message ||
          typeof message !== 'object' ||
          Array.isArray(message) ||
          Object.keys(message).length !== 2 ||
          message.operation !== 'pair' ||
          typeof message.code !== 'string' ||
          message.code.length > 64
        )
          return refuse('INVALID_CODE');
        if (linking) return refuse('BUSY');
        // The edge counts code attempts per minute: no new search before its wait is over.
        const wait = Math.ceil((retryUntil - Date.now()) / 1000);
        if (wait > 0) return refuse('RATE_LIMITED', wait);
        linking = true;
        try {
          let code = message.code;
          // «Код из 4 цифр» (owner 03.12.2026): the cloud says what the digits stand for; the
          // point's network only ever sees the long code (point-install.mjs claimPairingCode).
          if (codeKind(code) === 'short') {
            let origin = null;
            try {
              origin = cloudOrigin(
                JSON.parse(
                  await readFile(
                    fileURLToPath(new URL('./update-feed.json', import.meta.url)),
                    'utf8',
                  ),
                ).feed,
              );
            } catch {
              origin = null;
            }
            const cloudRefuse = (reason) => ({
              ok: false,
              code: 'SHORT_' + reason,
              message: SHORT_CODE_MESSAGES[reason] ?? SHORT_CODE_MESSAGES.UNAVAILABLE,
            });
            if (!origin) return cloudRefuse('UNAVAILABLE');
            let claimed;
            try {
              claimed = await claimPairingCode({
                fetch: (url, init) => net.fetch(url, init),
                origin,
                code,
              });
            } catch (error) {
              return cloudRefuse(error instanceof PointInstallError ? error.code : 'UNAVAILABLE');
            }
            // The digits install the main register: the renderer opens that screen with them.
            if (claimed.kind === 'point_install') return { ok: false, code: 'POINT_INSTALL' };
            code = claimed.code;
          }
          const linked = await linkDesk({
            profile,
            configPath,
            code,
            validate: validateConfig,
          });
          openLinked(linked);
          return { ok: true, name: linked.name };
        } catch (error) {
          if (!(error instanceof PairingError)) return refuse('SERVER_ERROR');
          if (error.retryAfter) retryUntil = Date.now() + error.retryAfter * 1000;
          return refuse(error.code, error.retryAfter);
        } finally {
          linking = false;
        }
      });
      // «Установить основную кассу» (point-install.mjs): own channel, only while unlinked. The
      // cloud is the one this build updates from; the code is never logged.
      let inspecting = false;
      const installFeed = await readFile(
        fileURLToPath(new URL('./update-feed.json', import.meta.url)),
        'utf8',
      )
        .then(
          (text) => validateFeed(JSON.parse(text).feed),
          () => null,
        )
        .catch(() => null);
      const installOrigin = installFeed ? cloudOrigin(installFeed) : null;
      // One Windows permission prompt for an elevated Windows PowerShell (point install, report).
      const elevatePowerShell = (args) =>
        new Promise((resolve) => {
          const child = spawn(
            join(
              process.env.SystemRoot ?? 'C:\\Windows',
              'System32',
              'WindowsPowerShell',
              'v1.0',
              'powershell.exe',
            ),
            args,
            { windowsHide: true, stdio: 'ignore' },
          );
          child.once('error', () => resolve(1));
          child.once('exit', (code) => resolve(code ?? 1));
        });
      const pointInstall =
        installFeed && installOrigin && process.platform === 'win32'
          ? createPointInstall({
              fetch: (url, init) => net.fetch(url, init),
              // The kit of this very build (electron-builder extraResources, windows-pos.yml).
              kitDirectory: join(process.resourcesPath, 'point-kit'),
              origin: installOrigin,
              staging: join(profile, 'point-kit'),
              whoami: () =>
                new Promise((resolve, reject) =>
                  execFile(
                    join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'),
                    ['/user', '/fo', 'csv', '/nh'],
                    { windowsHide: true, timeout: 10_000 },
                    (error, stdout) => (error ? reject(error) : resolve(stdout)),
                  ),
                ),
              elevate: elevatePowerShell,
              // This desk on its own server: over 127.0.0.1, whatever address the router gives.
              link: async (code) => {
                if (!pairing) return;
                const linked = await linkDesk({
                  profile,
                  configPath,
                  code,
                  validate: validateConfig,
                  hosts: ['127.0.0.1'],
                });
                openLinked(linked);
              },
            })
          : null;
      // iiko item 4 (03.12.2026): this desk's clock against the cloud's, measured at most every
      // 10 minutes; the header adds the server's offset from the desk and warns past a minute.
      let clockAt = -Infinity,
        clockOffset = null,
        clockReading = null;
      ipcMain.handle('pickchick-pos:clock-v1', async (event) => {
        if (
          !window ||
          window.isDestroyed() ||
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          event.senderFrame.url !== APP_URL
        )
          throw new Error('CLOCK_UNAVAILABLE');
        if (Date.now() - clockAt < 600000) return { desk_ahead_ms: clockOffset };
        clockReading ??= (async () => {
          let origin;
          try {
            origin = cloudOrigin(
              JSON.parse(
                await readFile(
                  fileURLToPath(new URL('./update-feed.json', import.meta.url)),
                  'utf8',
                ),
              ).feed,
            );
          } catch {
            origin = null;
          }
          const offset = origin
            ? await cloudClockOffset({ fetch: (url, init) => net.fetch(url, init), origin })
            : null;
          // No answer (no internet) is asked again in a minute, not in ten.
          clockAt = offset === null ? Date.now() - 540000 : Date.now();
          clockOffset = offset;
        })().finally(() => {
          clockReading = null;
        });
        await clockReading;
        return { desk_ahead_ms: clockOffset };
      });
      // «Собрать отчёт для поддержки» (iiko item 8): a zip on this user's desktop.
      const supportReport =
        process.platform === 'win32'
          ? createSupportReport({
              desktop: app.getPath('desktop'),
              staging: join(profile, 'support'),
              version: app.getVersion(),
              elevate: elevatePowerShell,
              readText: (path) => readFile(path, 'utf8'),
              remove: (path) => rm(path, { force: true }),
              makeDirectory: (path) => mkdir(path, { recursive: true }),
            })
          : null;
      let supportFile = null;
      ipcMain.handle('pickchick-pos:support-v1', async (event, operation) => {
        if (
          !window ||
          window.isDestroyed() ||
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          event.senderFrame.url !== APP_URL ||
          !['collect', 'show'].includes(operation)
        )
          throw new Error('SUPPORT_UNAVAILABLE');
        if (!supportReport)
          return { ok: false, code: 'NOT_READY', message: SUPPORT_MESSAGES.NOT_READY };
        if (operation === 'show') {
          if (supportFile) shell.showItemInFolder(supportFile);
          return { ok: Boolean(supportFile) };
        }
        const answer = await supportReport.collect();
        if (!answer.ok) return answer;
        supportFile = answer.file;
        return { ok: true, name: basename(answer.file), bytes: answer.bytes };
      });
      ipcMain.handle('pickchick-pos:point-install-v1', async (event, message) => {
        if (
          !window ||
          window.isDestroyed() ||
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          event.senderFrame.url !== APP_URL
        )
          throw new Error('POINT_INSTALL_UNAVAILABLE');
        const refuse = (code) => ({
          ok: false,
          code,
          message: POINT_INSTALL_MESSAGES[code] ?? POINT_INSTALL_MESSAGES.UNAVAILABLE,
        });
        if (!pairing) return refuse('UNAVAILABLE');
        if (
          !message ||
          typeof message !== 'object' ||
          Array.isArray(message) ||
          Object.keys(message).length !== 2 ||
          !['inspect', 'install', 'status', 'resume'].includes(message.operation) ||
          typeof message.code !== 'string' ||
          message.code.length > 40
        )
          return refuse('INVALID_REQUEST');
        if (message.operation === 'status') {
          const progress = pointInstall ? pointInstall.status() : { phase: 'idle' };
          // An install of this kit stopped after its claim: «Продолжить установку», no code.
          const resumable =
            pointInstall && ['idle', 'failed'].includes(progress.phase)
              ? await pointInstall.resumable()
              : false;
          return {
            ok: true,
            resumable,
            progress: {
              phase: progress.phase,
              text:
                progress.phase === 'failed'
                  ? progress.message
                  : progress.phase === 'download'
                    ? downloadText(progress)
                    : (POINT_KIT_STEPS[progress.phase] ?? ''),
            },
          };
        }
        if (message.operation === 'resume') {
          if (!pointInstall || message.code !== '') return refuse('NOT_READY');
          if (!(await pointInstall.resumable())) return refuse('UNAVAILABLE');
          return pointInstall.resume() ? { ok: true, started: true } : refuse('UNAVAILABLE');
        }
        if (message.operation === 'install' && !pointInstall) return refuse('NOT_READY');
        if (inspecting) return refuse('UNAVAILABLE');
        inspecting = true;
        try {
          let origin = null;
          try {
            origin = cloudOrigin(
              JSON.parse(
                await readFile(
                  fileURLToPath(new URL('./update-feed.json', import.meta.url)),
                  'utf8',
                ),
              ).feed,
            );
          } catch {
            origin = null;
          }
          if (!origin) return refuse('UNAVAILABLE');
          const fetchImpl = (url, init) => net.fetch(url, init);
          if (!(await checkInternet({ fetch: fetchImpl, origin }))) return refuse('OFFLINE');
          const point = await inspectPoint({ fetch: fetchImpl, origin, code: message.code });
          if (message.operation === 'inspect') return { ok: true, point };
          // Install: the code still opens a point without a server; the bootstrap claims it.
          if (point.server) return refuse('HAS_SERVER');
          if (!pointInstall.start(normalizeInstallCode(message.code), point.branch.id))
            return refuse('UNAVAILABLE');
          return { ok: true, started: true };
        } catch (error) {
          return refuse(error instanceof PointInstallError ? error.code : 'UNAVAILABLE');
        } finally {
          inspecting = false;
        }
      });
      // Customer display (second screen): own session, fixed assets only, no edge.
      const customerSession = session.fromPartition('pickchick-pos-customer-v1');
      customerSession.setPermissionRequestHandler((_contents, _permission, callback) =>
        callback(false),
      );
      customerSession.setPermissionCheckHandler(() => false);
      customerSession.setDevicePermissionHandler(() => false);
      customerSession.on('will-download', (event) => event.preventDefault());
      customerSession.webRequest.onBeforeRequest((details, callback) =>
        callback({ cancel: !isAllowedCustomerURL(details.url) }),
      );
      customerSession.protocol.handle(
        'pickchick-pos',
        createCustomerHandler({ assetDir: new URL('./renderer/', import.meta.url) }),
      );
      ipcMain.on('pickchick-pos:customer-v1', (event, message) => {
        if (
          !window ||
          window.isDestroyed() ||
          event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          event.senderFrame.url !== APP_URL
        )
          return;
        try {
          customerView = validateCustomerView(message);
        } catch {
          customerView = { kind: 'idle' };
        }
        sendCustomerView();
      });
      ipcMain.on('pickchick-pos-customer:ready-v1', (event) => {
        if (customer && !customer.isDestroyed() && event.sender === customer.webContents)
          customer.webContents.send('pickchick-pos-customer:view-v1', customerView);
      });
      Menu.setApplicationMenu(null);
      window = new BrowserWindow({
        width: 1366,
        height: 900,
        minWidth: 1024,
        minHeight: 600,
        title: windowTitle(),
        backgroundColor: '#0b1d42',
        show: false,
        autoHideMenuBar: true,
        fullscreenable: true,
        fullscreen: process.platform === 'win32',
        webPreferences: {
          session: isolatedSession,
          preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          nodeIntegrationInWorker: false,
          nodeIntegrationInSubFrames: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
          webviewTag: false,
          experimentalFeatures: false,
          navigateOnDragDrop: false,
          devTools: !app.isPackaged,
        },
      });
      window.once('ready-to-show', () => {
        if (process.platform !== 'win32' && !window.isFullScreen()) window.maximize();
        window.show();
        // Apply after showing as well: older Windows may defer the initial window state.
        if (process.platform === 'win32') window.setFullScreen(true);
      });
      for (const event of ['enter-full-screen', 'leave-full-screen']) {
        window.on(event, () => {
          window.webContents.send('pickchick-pos:fullscreen-v1', window.isFullScreen());
        });
      }
      window.webContents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && input.key === 'F11' && !input.isAutoRepeat) {
          event.preventDefault();
          void toggleFullscreen().catch(() => {});
        }
      });
      // The page does not rename the window; the address follows the network.
      window.on('page-title-updated', (event) => event.preventDefault());
      const retitle = setInterval(() => window.setTitle(windowTitle()), 30000);
      window.on('closed', () => clearInterval(retitle));
      window.webContents.on('did-navigate', () => journal.setSession(null));
      // A crashed or hung page: the journal session is revoked, then the till loads again.
      watchRenderer({ window, url: APP_URL, onGone: () => journal.setSession(null) });
      window.on('close', () => isolatedSession.flushStorageData());
      window.on('closed', () => {
        if (customer && !customer.isDestroyed()) customer.destroy();
        for (const sheet of sheets) if (!sheet.isDestroyed()) sheet.destroy();
        sheets.clear();
      });
      await window.loadURL(APP_URL);
      try {
        placeCustomerWindow(customerSession, config);
        for (const change of ['display-added', 'display-removed', 'display-metrics-changed'])
          screen.on(change, () => placeCustomerWindow(customerSession, config));
      } catch {
        // The till works without the guest's screen.
      }
      updater?.start();
    })
    .catch(() => {
      // Never put credentials or arbitrary configuration contents in the error dialog.
      dialog.showErrorBox(
        'PickChick POS',
        'Не удалось открыть локальную кассу. Проверьте установку и config.json в профиле PickChickPOS. Локальный журнал не удалён.',
      );
      app.quit();
    });
}
