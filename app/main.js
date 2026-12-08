// BackQuant Terminal for macOS and Windows: a native window around
// https://terminal.backquant.com, running on Chromium (Electron) for smooth charts on a
// full desk.
//
// Everything the terminal does (data, accounts, billing, the paywall) stays on the
// server. This shell only adds the parts a browser tab would otherwise provide:
//   * external links open in the user's default browser, the terminal stays put
//   * OAuth sign-in (Google, GitHub, Discord) runs in the default browser, where the
//     user is usually already signed in (and Google refuses embedded webviews); the
//     resulting code is handed back to this window over a loopback port
//   * pop-out panels open as real windows, downloads land in ~/Downloads
//   * site notifications become native notifications
//   * closing the window keeps the app running in the menu bar / system tray (and optionally at
//     login) so watch alerts, which arrive over the site's WebSocket, keep coming
//   * a page that crashes is reloaded (crash.js); Windows installs updates itself,
//     macOS gets a notice (update.js)
//   * freezes and crashed processes are logged, with memory every few minutes, and
//     Help > Save Diagnostics writes it all to one file to send us (diag.js)
//   * a page that asks before it closes (work still running in it) is asked about in a dialog
//     (leave.js), where Electron would otherwise silently keep it open
//   * the terminal's own pages opened from it open as app windows (windows.js)
//   * the trader's browser wallet answers the trading site's wallet requests (wallet.js)

const {
  app,
  autoUpdater: nativeUpdater,
  BrowserWindow,
  Menu,
  dialog,
  ipcMain,
  Notification,
  Tray,
  WebContentsView,
  nativeImage,
  powerSaveBlocker,
  screen,
  session,
  shell,
  webContents: allWebContents,
} = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {
  HOME_URL,
  DOCS_URL,
  LOOPBACK_PORT,
  allowedInApp,
  externalAllowed,
  isOAuthAuthorize,
  rewriteRedirect,
} = require('./urls');
const { PendingSignIns, createHandler, hostAllowed, newNonce } = require('./callback');
const { afterCrash } = require('./crash');
const { DiagLog, durationText, summarizeMetrics } = require('./diag');
const { RELEASES_PAGE, compareVersions, fetchLatest, fetchPolicy, newerRelease, plainNotes, policyVerdict } = require('./update');
const { readState: readStateFile, writeState: writeStateFile } = require('./state');
const { fitBounds } = require('./bounds');
const { openKind } = require('./windows');
const { pauseWhenHidden } = require('./visibility');
const { progressLine, updatedFrom } = require('./updateProgress');
const { leaveQuestion } = require('./leave');
const { WalletRelay, createWalletRoutes, walletOriginAllowed } = require('./wallet');
const { barDelayMs, barText } = require('./walletBar');

const APP_NAME = 'BackQuant Terminal';
const IS_WIN = process.platform === 'win32';
// Passed by the login item so a launch at login starts in the menu bar, window hidden.
const HIDDEN_ARG = '--hidden';
const LAUNCH_AGENT = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.backquant.desktop.plist');

app.setName(APP_NAME);
// Windows groups notifications and taskbar entries by this id; it must match the
// installer's shortcut (electron-builder uses build.appId).
if (IS_WIN) app.setAppUserModelId('com.backquant.desktop');

// The log is opened once the app is ready (its folder is the app's own logs folder).
let diag = null;
const logEvent = (event, details) => diag && diag.write(event, details);
// How long a frozen page waits before it offers a reload.
const FREEZE_OFFER_MS = 30_000;
const METRICS_EVERY_MS = 5 * 60 * 1000;

let mainWindow = null;
let tray = null;
let quitting = false;
// Every window has let go (leaveAllWindows): a quit goes ahead without asking.
let quitReady = false;
let quitAsking = null;
let loopbackOk = false;
// Why the main page is being left right now, when the app itself is leaving it: { reason, onCancel }.
let leaving = null;
// The sign-ins waiting for the browser to come back (callback.js).
const pendings = new PendingSignIns();

// ---------------------------------------------------------------------------
// Small persisted state (window bounds, opt-outs)
// ---------------------------------------------------------------------------

function statePath() {
  return path.join(app.getPath('userData'), 'state.json');
}

function readState() {
  return readStateFile(statePath());
}

function writeState(patch) {
  writeStateFile(statePath(), patch);
}

// Help > Use Software Rendering, read at start: the GPU off, for a PC whose graphics driver stalls or freezes the
// charts (a Windows ANGLE/D3D stall is a whole-window freeze). Saved, and applied on the next start.
const SOFTWARE_RENDERING = readState().softwareRendering === true;
if (SOFTWARE_RENDERING) app.disableHardwareAcceleration();
// A hidden page is throttled as a background browser tab is (visibility.js), but never by Chromium's "intensive"
// throttling (after five minutes hidden, timers wake once a minute): the alerts socket's keepalive keeps its pace.
app.commandLine.appendSwitch('disable-features', 'IntensiveWakeUpThrottling');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A URL for the log: origin and path only, never its query or fragment (tokens, codes). */
function forLog(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return '(unparsable url)';
  }
}

function openExternal(url) {
  // Only the web, mail and Telegram go to the system: a page never gets another app's protocol handler run.
  if (!externalAllowed(url)) {
    logEvent('external-refused', { url: forLog(url) });
    return;
  }
  shell.openExternal(url).catch((e) => console.error(`[backquant] could not open ${forLog(url)}:`, e.message));
}

/** Sign-in windows the terminal opens by name (window.open('', 'bq-schwab', ...): Schwab's, dxFeed's): opened blank,
 *  sent to the provider's own site, and reporting back to the terminal by message, so they browse the web in the app
 *  (as in 0.3.6). An unnamed blank window is a link's (Connect Telegram's) and goes to the browser. */
const flowWindows = new WeakSet();

/** A window opened blank for a link (window.open('') in the click, pointed at the link once the server answers: the
 *  terminal's Connect Telegram) whose link went to the browser: closed, not left empty. A pop-out panel's blank page is
 *  drawn into by the terminal, so it is never empty and never closed here. */
function closeIfStillBlank(win) {
  if (win === mainWindow || win.isDestroyed()) return;
  win.webContents
    .executeJavaScript('document.body ? document.body.childElementCount : 0', false)
    .then((n) => {
      if (n === 0 && !win.isDestroyed()) win.close();
    })
    .catch(() => {});
}

function notify(title, body) {
  if (Notification.isSupported()) new Notification({ title, body }).show();
}

function showMain() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// ---------------------------------------------------------------------------
// Loopback receiver for the OAuth sign-in callback
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Open the sign-in's result in the window: the original redirect_to, which finishes
 *  it. `url` is null when that redirect_to was not one the app delivers to. */
function deliverSignIn(url) {
  if (!url) {
    console.error('[backquant] sign-in result not delivered: redirect_to is not a sign-in return page');
    if (mainWindow) mainWindow.loadURL(HOME_URL);
  } else if (mainWindow) {
    mainWindow.loadURL(url);
  }
  showMain();
}

/** The browser said no: say so in the app too, not only in a browser tab. */
function signInFailed(message) {
  console.error(`[backquant] sign-in failed: ${message}`);
  notify('Sign-in failed', message);
  showMain();
}

// ---------------------------------------------------------------------------
// The browser wallet relay (wallet.js), served on the same loopback
// ---------------------------------------------------------------------------

// ---- The "Waiting for your browser wallet" bar: along the bottom of the window that asked, while a request waits,
// with Open the page again and Cancel, so nobody waits out a request's 2 minutes. Its own view, not the page's. ----

const BAR_HEIGHT = 44;
let bar = null; // { view, win, shown }
let barTimer = null;

function layoutBar() {
  if (!bar || bar.win.isDestroyed()) return;
  const [width, height] = bar.win.getContentSize();
  bar.view.setBounds({ x: 0, y: Math.max(0, height - BAR_HEIGHT), width, height: BAR_HEIGHT });
}

/** Take the bar down for good (it moves to another window, or its window closed): nothing of it is left behind. */
function destroyBar() {
  if (!bar) return;
  const old = bar;
  bar = null;
  if (!old.win.isDestroyed()) {
    if (old.shown) old.win.contentView.removeChildView(old.view);
    old.win.removeListener('resize', layoutBar);
  }
  if (!old.view.webContents.isDestroyed()) old.view.webContents.close();
}

function barFor(win) {
  if (bar && bar.win === win && !bar.view.webContents.isDestroyed()) return bar;
  destroyBar();
  const view = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, 'wallet-bar-preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  view.setBackgroundColor('#16161a');
  // The bar's page is the app's own file: it goes nowhere and opens nothing.
  view.webContents.on('will-navigate', (e) => e.preventDefault());
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const ready = view.webContents.loadFile(path.join(__dirname, 'wallet-bar.html')).catch(() => {});
  bar = { view, win, shown: false, ready };
  win.on('resize', layoutBar);
  win.once('closed', () => {
    if (bar && bar.win === win) destroyBar();
  });
  return bar;
}

function showBar(win, status) {
  if (win.isDestroyed()) return;
  const b = barFor(win);
  if (!b.shown) {
    win.contentView.addChildView(b.view);
    b.shown = true;
  }
  layoutBar();
  b.ready.then(() => {
    if (!b.view.webContents.isDestroyed()) b.view.webContents.send('bq-wallet-bar-state', { text: barText(status) });
  });
}

function hideBar() {
  clearTimeout(barTimer);
  if (!bar) return;
  if (bar.shown && !bar.win.isDestroyed()) bar.win.contentView.removeChildView(bar.view);
  bar.shown = false;
}

function onWalletStatus(status) {
  clearTimeout(barTimer);
  if (!status) return hideBar();
  const owner = status.owner != null ? allWebContents.fromId(status.owner) : null;
  const win = owner && !owner.isDestroyed() ? BrowserWindow.fromWebContents(owner) : null;
  if (!win || win.isDestroyed()) return hideBar();
  if (bar && bar.shown && bar.win === win) return showBar(win, status);
  barTimer = setTimeout(() => {
    const now = walletRelay.status();
    if (now) showBar(win, now);
  }, barDelayMs(status));
  return undefined;
}

ipcMain.on('bq-wallet-bar', (event, action) => {
  // Only the bar's own view, never a page.
  if (!bar || event.sender !== bar.view.webContents) return;
  if (action === 'cancel') {
    logEvent('wallet-cancelled-in-app');
    walletRelay.cancel('You cancelled it in BackQuant Terminal.');
  } else if (action === 'reopen') {
    logEvent('wallet-page-reopened');
    walletRelay.reopen();
  }
});

const walletRelay = new WalletRelay({
  onStatus: onWalletStatus,
  openPage: (url) => {
    logEvent('wallet-page-opened');
    openExternal(url);
    notify('Continue in your browser', 'Your browser opened a page for your wallet. Approve the request there.');
  },
  // The app's bar says it (onWalletStatus): no notification for every request.
  onWaiting: (method) => logEvent('wallet-request', { method }),
});

ipcMain.handle('bq-wallet:request', (event, args) => {
  const origin = event.senderFrame?.origin;
  if (!walletOriginAllowed(origin)) return { ok: false, error: { code: 4100, message: 'Not available on this page.' } };
  if (!loopbackOk) {
    return { ok: false, error: { code: 4900, message: `${APP_NAME} could not open its local port, so it cannot reach your browser wallet. Quit the app and open it again.` } };
  }
  const method = typeof args?.method === 'string' ? args.method : '';
  return walletRelay.request(method, args?.params, event.sender.id);
});

function startLoopback() {
  return new Promise((resolve) => {
    const signIn = createHandler({ pendings, onDeliver: deliverSignIn, onFailed: signInFailed });
    const wallet = createWalletRoutes({ relay: walletRelay });
    const server = http.createServer((req, res) => {
      // Addressed to the loopback by its own name only (DNS rebinding gets nothing).
      if (!hostAllowed(req.headers.host)) {
        res.writeHead(421, { 'Cache-Control': 'no-store' });
        return res.end();
      }
      let url;
      try {
        url = new URL(req.url || '/', `http://127.0.0.1:${LOOPBACK_PORT}`);
      } catch {
        res.writeHead(400);
        return res.end();
      }
      if (wallet(req, res, url)) return undefined;
      return signIn(req, res);
    });
    server.once('error', (e) => {
      console.error(`[backquant] port ${LOOPBACK_PORT} unavailable, OAuth sign-in stays in-window:`, e.message);
      resolve(false);
    });
    server.listen(LOOPBACK_PORT, '127.0.0.1', () => resolve(true));
  });
}

// ---------------------------------------------------------------------------
// Open at login, starting hidden in the menu bar / tray.
// macOS: a LaunchAgent (Electron's login-item args are Windows-only).
// Windows: the Run key, through Electron's login-item settings.
// ---------------------------------------------------------------------------

/** Login items record the executable path, so only register one from an installed
 *  copy. A run from the dmg or Downloads (App Translocation) would leave a dead path;
 *  on Windows the installer puts the app in a fixed place. */
function installedInApplications() {
  const exe = app.getPath('exe');
  if (IS_WIN) return !/\\Temp\\/i.test(exe);
  return exe.startsWith('/Applications/') || exe.startsWith(path.join(os.homedir(), 'Applications') + '/');
}

function autostartEnabled() {
  if (IS_WIN) return app.getLoginItemSettings({ args: [HIDDEN_ARG] }).openAtLogin;
  return fs.existsSync(LAUNCH_AGENT);
}

function setLoginItem(on) {
  if (IS_WIN) {
    app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: [HIDDEN_ARG] });
  } else if (on) {
    writeLaunchAgent();
  } else if (fs.existsSync(LAUNCH_AGENT)) {
    fs.unlinkSync(LAUNCH_AGENT);
  }
}

function writeLaunchAgent() {
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.backquant.desktop</string>
  <key>ProgramArguments</key>
  <array><string>${escapeHtml(app.getPath('exe'))}</string><string>${HIDDEN_ARG}</string></array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
`;
  fs.mkdirSync(path.dirname(LAUNCH_AGENT), { recursive: true });
  fs.writeFileSync(LAUNCH_AGENT, plist);
}

/** Open at Login is ON unless the user turned it off. Re-registering on every
 *  launch keeps the login item pointing at the current copy. */
function syncAutostart() {
  if (readState().autostartOff || !installedInApplications()) return autostartEnabled();
  try {
    setLoginItem(true);
  } catch (e) {
    console.error('[backquant] could not register login item:', e);
  }
  return autostartEnabled();
}

function setAutostart(on) {
  writeState({ autostartOff: !on });
  try {
    setLoginItem(on);
  } catch (e) {
    console.error('[backquant] could not change login item:', e);
  }
  rebuildMenus();
}

// ---------------------------------------------------------------------------
// Updates: Windows (and a signed macOS build) install them; an unsigned macOS
// build gets a notice (see update.js)
// ---------------------------------------------------------------------------

const UPDATE_CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
// A dialog is open or an update is downloading: no second check meanwhile.
let updateBusy = false;
let selfUpdater = null;
// A downloaded update the trader chose to install later: it installs when the app quits.
let updateWaiting = null;

/** Whether this build installs its own updates: Windows always; macOS only when the build is signed (Apple's
 *  updater takes only a signed app), which the signed build records in its package.json (electron-builder.config.js). */
function installsUpdates() {
  if (IS_WIN) return true;
  if (process.platform !== 'darwin') return false;
  try {
    return require('../package.json').bqSelfUpdate === true;
  } catch {
    return false;
  }
}

function updater() {
  if (!selfUpdater) {
    selfUpdater = require('electron-updater').autoUpdater;
    // Nothing downloads or installs until the user says Update Now.
    selfUpdater.autoDownload = false;
    selfUpdater.autoInstallOnAppQuit = false;
    // Failures also come back from the calls themselves; this only keeps one from reaching the error box.
    selfUpdater.on('error', (e) => logEvent('update-error', { message: String(e?.message ?? e).slice(0, 300) }));
  }
  return selfUpdater;
}

/** The newer version, or null. Throws when the check itself fails. */
async function latestUpdate() {
  if (installsUpdates()) {
    const result = await updater().checkForUpdates();
    // Not offered to this install (a staged rollout not yet reaching it): nothing to say, and nothing to download.
    if (!result?.isUpdateAvailable) return null;
    const info = result.updateInfo;
    if (!info || compareVersions(info.version, app.getVersion()) <= 0) return null;
    return { version: info.version, url: RELEASES_PAGE, notes: plainNotes(info.releaseNotes) };
  }
  return newerRelease(await fetchLatest(), app.getVersion(), process.platform);
}

// ---------------------------------------------------------------------------
// The update window: what is happening while an update downloads and installs, on top whether or not the terminal
// window is shown (it may sit in the tray), so nobody is left wondering. Closing it hides it; the update goes on.
// ---------------------------------------------------------------------------

let updateWin = null;

function showUpdateWindow(state) {
  if (!updateWin || updateWin.isDestroyed()) {
    updateWin = new BrowserWindow({
      title: `Updating ${APP_NAME}`,
      width: 440,
      height: 158,
      useContentSize: true,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      backgroundColor: '#0b0b0c',
      autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    updateWin.setMenuBarVisibility(false);
    updateWin.loadFile(path.join(__dirname, 'update-window.html'));
    updateWin.once('ready-to-show', () => updateWin && !updateWin.isDestroyed() && updateWin.show());
    updateWin.on('closed', () => { updateWin = null; });
  }
  const win = updateWin;
  const send = () => win.isDestroyed() || win.webContents.executeJavaScript(`window.bqShow(${JSON.stringify(state)})`).catch(() => {});
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', send);
  else send();
}

function closeUpdateWindow() {
  if (updateWin && !updateWin.isDestroyed()) updateWin.close();
  updateWin = null;
}

/** Download the update (checked against the release's sha512, and on a signed build its publisher), then install
 *  it silently and restart, once the terminal page has let go (leaveTerminal). A failure offers the download page. */
async function installUpdate(update) {
  const up = updater();
  const what = `Downloading version ${update.version}`;
  const progress = (p) => {
    mainWindow?.setProgressBar(Math.min(1, Math.max(0, (p.percent || 0) / 100)));
    showUpdateWindow({ what, line: progressLine(p), percent: Number.isFinite(p.percent) ? p.percent : null });
  };
  showUpdateWindow({ what, line: progressLine(null), percent: null });
  logEvent('update-download', { version: update.version });
  up.on('download-progress', progress);
  try {
    await up.downloadUpdate();
  } catch (e) {
    console.error('[backquant] update download failed:', e.message);
    logEvent('update-download-failed', { version: update.version, message: String(e?.message ?? e).slice(0, 300) });
    closeUpdateWindow();
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      message: 'Could not install the update',
      detail: `Download ${APP_NAME} ${update.version} from the release page and run the installer instead.`,
      buttons: ['Open Download Page', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) openExternal(RELEASES_PAGE);
    return;
  } finally {
    up.removeListener('download-progress', progress);
    mainWindow?.setProgressBar(-1);
  }
  await installDownloaded(update.version);
}

/** Install a downloaded update now, unless the terminal page has work running and the trader chooses Later: then
 *  it installs when the app next quits. */
async function installDownloaded(version) {
  const up = updater();
  showUpdateWindow({ what: `Version ${version} is downloaded`, line: 'Closing the terminal to install it', percent: 100 });
  if (!(await leaveAllWindows('update'))) {
    closeUpdateWindow();
    up.autoInstallOnAppQuit = true;
    updateWaiting = version;
    notify(`${APP_NAME} ${version} is ready`, 'It installs the next time you quit the app.');
    rebuildMenus();
    return;
  }
  logEvent('update-install', { version });
  // Every window has let go: the quit the installer makes goes ahead without asking again.
  quitReady = true;
  // Silent install, then start the new version. Should the installer not take over, the terminal comes back.
  showUpdateWindow({
    what: `Installing version ${version}`,
    line: IS_WIN ? `The installer opens, then ${APP_NAME} reopens by itself` : `${APP_NAME} reopens by itself in a few seconds`,
    percent: null,
  });
  setTimeout(async () => {
    if (mainWindow && !mainWindow.isDestroyed() && isStartPage(mainWindow.webContents.getURL())) {
      logEvent('update-install-did-not-start', { version });
      quitReady = false;
      quitting = false;
      closeUpdateWindow();
      mainWindow.loadURL(HOME_URL);
      // Said, never left silent: the trader knows the update did not install and how to get it.
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        message: 'The update did not install',
        detail: `${APP_NAME} is still on ${app.getVersion()}. Quit it (it installs on quit), or download ${version} from the release page.`,
        buttons: ['Open Download Page', 'OK'],
        defaultId: 1,
        cancelId: 1,
      });
      if (response === 0) openExternal(RELEASES_PAGE);
    }
  }, 90_000);
  // Windows: the installer shows its own progress window (one click, no questions), so there is no blank wait while
  // it runs; macOS installs in a few seconds without one. Both start the new version when done.
  up.quitAndInstall(!IS_WIN, true);
}

// ---------------------------------------------------------------------------
// A version withdrawn after release (update.js release policy)
// ---------------------------------------------------------------------------

let policyShown = false;

async function checkPolicy() {
  if (policyShown) return;
  let verdict;
  try {
    verdict = policyVerdict(await fetchPolicy(), app.getVersion());
  } catch (e) {
    logEvent('policy-check-failed', { message: String(e?.message ?? e).slice(0, 200) });
    return;
  }
  if (!verdict || policyShown) return;
  policyShown = true;
  logEvent('version-withdrawn', { version: app.getVersion() });
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    message: `Please update ${APP_NAME}`,
    detail: `Version ${app.getVersion()}: ${verdict.message}`,
    buttons: ['Update', 'Later'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response !== 0) return;
  if (installsUpdates()) {
    try {
      const update = await latestUpdate();
      if (update) return installUpdate(update);
    } catch {
      // Falls through to the download page.
    }
  }
  openExternal(RELEASES_PAGE);
}

async function checkForUpdates({ manual = false } = {}) {
  if (updateBusy) return;
  // Downloaded already, waiting for the trader: asked again only by hand.
  if (updateWaiting) {
    if (manual) {
      updateBusy = true;
      try {
        await installDownloaded(updateWaiting);
      } finally {
        updateBusy = false;
      }
    }
    return;
  }
  updateBusy = true;
  try {
    let update;
    try {
      update = await latestUpdate();
    } catch (e) {
      console.error('[backquant] update check failed:', e.message);
      if (manual) {
        await dialog.showMessageBox({
          type: 'warning',
          message: 'Could not check for updates',
          detail: 'Check your internet connection and try again.',
        });
      }
      return;
    }
    if (!update) {
      if (manual) {
        await dialog.showMessageBox({ type: 'info', message: `You're up to date`, detail: `${APP_NAME} ${app.getVersion()} is the latest version.` });
      }
      return;
    }
    // A skipped version stays quiet until the user checks by hand.
    if (!manual && readState().skippedVersion === update.version) return;
    const notes = update.notes ? `\n\n${update.notes.slice(0, 600)}` : '';
    const { response } = await dialog.showMessageBox({
      type: 'info',
      message: `${APP_NAME} ${update.version} is available`,
      detail:
        `You have ${app.getVersion()}. ` +
        (installsUpdates()
          ? 'Update Now downloads it, installs it and restarts the app, in about a minute.'
          : 'Download the new version, then drag it into Applications to replace this one.') +
        notes,
      buttons: [installsUpdates() ? 'Update Now' : 'Download', 'Later', 'Skip This Version'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) {
      if (installsUpdates()) await installUpdate(update);
      else openExternal(update.url);
    } else if (response === 2) {
      writeState({ skippedVersion: update.version });
    }
  } finally {
    updateBusy = false;
  }
}

// ---------------------------------------------------------------------------
// Menus
// ---------------------------------------------------------------------------

function autostartItem() {
  return {
    label: 'Open at Login',
    type: 'checkbox',
    checked: autostartEnabled(),
    enabled: installedInApplications(),
    click: (item) => setAutostart(item.checked),
  };
}

/** Help > Use Software Rendering: saved, and applied when the app starts again (Chromium decides at start). */
async function setSoftwareRendering(on) {
  writeState({ softwareRendering: on });
  logEvent('software-rendering', { on });
  const { response } = await dialog.showMessageBox({
    type: 'info',
    buttons: ['Restart Now', 'Later'],
    defaultId: 0,
    cancelId: 1,
    message: on ? 'Software rendering is on' : 'Software rendering is off',
    detail: on
      ? `${APP_NAME} draws without the graphics card from its next start. Use it if the charts freeze or the window stops responding.`
      : `${APP_NAME} uses the graphics card again from its next start.`,
  });
  if (response === 0) {
    app.relaunch();
    app.quit();
  }
}

/** Help > Save Diagnostics: the log, the versions, the GPU details and memory now, in one file. */
async function saveDiagnostics() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow ?? undefined, {
    title: 'Save Diagnostics',
    defaultPath: path.join(app.getPath('downloads'), `backquant-diagnostics-${stamp}.txt`),
  });
  if (canceled || !filePath) return;
  let gpuInfo = null;
  try {
    gpuInfo = await app.getGPUInfo('basic');
  } catch {
    // Not available: left out.
  }
  const report = [
    `${APP_NAME} ${app.getVersion()}  Electron ${process.versions.electron}  Chrome ${process.versions.chrome}`,
    `${process.platform} ${os.release()} ${process.arch}, ${Math.round(os.totalmem() / 1024 ** 3)} GB memory, up ${Math.round(process.uptime() / 60)} min`,
    `Page: ${mainWindow && !mainWindow.isDestroyed() ? forLog(mainWindow.webContents.getURL()) : '-'}`,
    `Rendering: ${SOFTWARE_RENDERING ? 'software (Help > Use Software Rendering)' : 'graphics card'}`,
    '',
    'GPU features:',
    JSON.stringify(app.getGPUFeatureStatus(), null, 2),
    '',
    'GPU:',
    JSON.stringify(gpuInfo, null, 2),
    '',
    'Memory and CPU by process type now:',
    JSON.stringify(summarizeMetrics(app.getAppMetrics()), null, 2),
    '',
    'Log:',
    diag ? diag.read() : '(no log)',
  ].join('\n');
  try {
    fs.writeFileSync(filePath, report);
    shell.showItemInFolder(filePath);
  } catch (error) {
    dialog.showErrorBox('Save Diagnostics', `Could not save the file: ${error.message}`);
  }
}

function rebuildMenus() {
  const nav = (fn) => () => mainWindow && fn(mainWindow.webContents);
  const viewMenu = {
    label: 'View',
    submenu: [
      { label: 'Back', accelerator: 'CmdOrCtrl+[', click: nav((wc) => wc.navigationHistory.goBack()) },
      { label: 'Forward', accelerator: 'CmdOrCtrl+]', click: nav((wc) => wc.navigationHistory.goForward()) },
      { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: nav((wc) => wc.reload()) },
      { label: 'Terminal Home', accelerator: 'CmdOrCtrl+Shift+H', click: nav((wc) => wc.loadURL(HOME_URL)) },
      { type: 'separator' },
      {
        label: 'Open This Page in Browser',
        click: nav((wc) => {
          const url = wc.getURL();
          if (/^https?:/.test(url)) openExternal(url);
        }),
      },
      { type: 'separator' },
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  };
  const helpMenu = {
    role: 'help',
    submenu: [
      { label: 'BackQuant Documentation', click: () => openExternal(DOCS_URL) },
      { type: 'separator' },
      { label: 'Use Software Rendering', type: 'checkbox', checked: SOFTWARE_RENDERING, click: (item) => setSoftwareRendering(item.checked) },
      { label: 'Save Diagnostics...', click: () => saveDiagnostics() },
    ],
  };
  // Windows: a plain File menu (the window hides the menu bar; Alt shows it, and the
  // shortcuts work either way). macOS keeps the standard app menu.
  const winTemplate = [
    {
      label: 'File',
      submenu: [
        { label: 'Check for Updates...', click: () => checkForUpdates({ manual: true }) },
        { type: 'separator' },
        autostartItem(),
        { type: 'separator' },
        { label: `Quit ${APP_NAME}`, accelerator: 'Ctrl+Q', click: () => app.quit() },
      ],
    },
    { role: 'editMenu' },
    viewMenu,
    helpMenu,
  ];
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(IS_WIN ? winTemplate : [
      {
        label: APP_NAME,
        submenu: [
          { role: 'about', label: `About ${APP_NAME}` },
          { label: 'Check for Updates...', click: () => checkForUpdates({ manual: true }) },
          { type: 'separator' },
          autostartItem(),
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide', label: `Hide ${APP_NAME}` },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit', label: `Quit ${APP_NAME}` },
        ],
      },
      // The Edit menu is what routes Cmd+C / Cmd+V / Cmd+A into the page on macOS.
      { role: 'editMenu' },
      viewMenu,
      { role: 'windowMenu' },
      helpMenu,
    ]),
  );
  if (tray) {
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: `Open ${APP_NAME}`, click: showMain },
        { label: 'Check for Updates...', click: () => checkForUpdates({ manual: true }) },
        { type: 'separator' },
        autostartItem(),
        { type: 'separator' },
        { label: `Quit ${APP_NAME}`, click: () => app.quit() },
      ]),
    );
  }
}

function buildTray() {
  if (IS_WIN) {
    // Colour icon: Windows has no template images, and the tray can be light or dark.
    tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'tray-win.png')));
    // Windows convention: left click opens the app, right click shows the menu.
    tray.on('click', showMain);
  } else {
    const img = nativeImage.createFromPath(path.join(__dirname, 'trayTemplate.png')).resize({ height: 18 });
    img.setTemplateImage(true);
    tray = new Tray(img);
  }
  tray.setToolTip(APP_NAME);
}

// ---------------------------------------------------------------------------
// Main window
// ---------------------------------------------------------------------------

/** Closing the window hides it; say so once, so nobody thinks the app quit. */
function hintStillRunning() {
  if (readState().closeHintShown) return;
  writeState({ closeHintShown: true });
  notify(
    IS_WIN ? 'Still running in the system tray' : 'Still running in the menu bar',
    IS_WIN
      ? 'BackQuant Terminal keeps running so your alerts arrive. Quit from the tray icon or with Ctrl+Q.'
      : 'BackQuant Terminal keeps running so your alerts arrive. Quit from the menu bar icon or with Cmd+Q.',
  );
}

const WEB_PREFERENCES = {
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  spellcheck: false,
  // Never throttled while on screen (a pop-out on another screen keeps drawing). A page whose windows are all hidden or
  // minimised is throttled like a background tab, its sockets and alerts untouched (visibility.js).
  backgroundThrottling: false,
  // Offers the trading site (and only it) the browser wallet. Sandboxed: no Node in any page or frame.
  preload: path.join(__dirname, 'preload.js'),
  // The trading site's keys form can be framed inside the terminal: the preload runs in frames too.
  nodeIntegrationInSubFrames: true,
};

const START_PAGE = path.join(__dirname, 'index.html');

function isStartPage(url) {
  return typeof url === 'string' && url.startsWith('file:');
}

/** A page that asks before it closes (beforeunload: the terminal does while an algo, a watched stop, a hedger or an
 *  order on its way is running in it). Electron would silently keep the page; the app asks instead. */
function askBeforeLeaving(win) {
  win.webContents.on('will-prevent-unload', (event) => {
    const reason = leaving?.reason ?? 'reload';
    const q = leaveQuestion(reason, APP_NAME);
    logEvent('page-asked-before-leaving', { reason });
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      message: q.message,
      detail: q.detail,
      buttons: q.buttons,
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (choice === 0) {
      // Go ahead: the page's beforeunload is overridden.
      event.preventDefault();
      return;
    }
    logEvent('page-kept', { reason });
    // Kept: whoever was leaving the page (a quit, an update) hears so, and stops.
    leaving?.onCancel?.();
  });
}

/** Close an app window other than the main one, its page asked first (askBeforeLeaving): true once closed, false
 *  when the trader kept it. */
function closeAsking(win, reason) {
  if (win.isDestroyed()) return Promise.resolve(true);
  return new Promise((resolve) => {
    leaving = { reason, onCancel: () => resolve(false) };
    win.once('closed', () => resolve(true));
    win.close();
  }).finally(() => {
    leaving = null;
  });
}

/** Let every window go before the app quits or restarts for an update: the other windows are closed, then the main
 *  window is taken off the terminal, each page asked first if it has work running. False when the trader kept one
 *  (the windows already closed stay closed; the main window keeps the terminal). */
async function leaveAllWindows(reason) {
  for (const win of BrowserWindow.getAllWindows()) {
    // The update window stays: it is what tells the trader the update is under way.
    if (win === mainWindow || win === updateWin || win.isDestroyed()) continue;
    if (!(await closeAsking(win, reason))) return false;
  }
  return leaveTerminal(reason);
}

/** Take the main window off the terminal page (to install an update): true once it has, false when the page has
 *  work running and the trader chose to keep it. */
function leaveTerminal(reason) {
  if (!mainWindow || mainWindow.isDestroyed()) return Promise.resolve(true);
  const wc = mainWindow.webContents;
  if (isStartPage(wc.getURL())) return Promise.resolve(true);
  return new Promise((resolve) => {
    leaving = { reason, onCancel: () => resolve(false) };
    mainWindow.loadFile(START_PAGE, { hash: reason }).then(
      () => resolve(true),
      () => resolve(isStartPage(wc.getURL())),
    );
  }).finally(() => {
    leaving = null;
  });
}

/** Navigation and window rules for a window showing terminal pages (the main window, and the windows it opens):
 *  OAuth sign-in goes to the browser, foreign sites too; window.open follows openKind (windows.js). */
function guardWindow(win) {
  const wc = win.webContents;
  const guard = (e, url) => {
    if (isOAuthAuthorize(url) && loopbackOk) {
      e.preventDefault();
      const nonce = newNonce();
      const { browserUrl, original } = rewriteRedirect(url, nonce);
      pendings.add(nonce, original ?? HOME_URL);
      openExternal(browserUrl);
      return;
    }
    // A named sign-in window follows its provider's pages (https only; never another app's scheme).
    if (flowWindows.has(win) && /^https:/i.test(url)) return;
    if (!allowedInApp(url)) {
      e.preventDefault();
      openExternal(url);
      if (!flowWindows.has(win)) closeIfStillBlank(win);
    }
  };
  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);

  // window.open / target=_blank. Pop-out panels open about:blank and render into it; the terminal's own pages
  // (its keys page, a chart in a new window) open as app windows, with the app's sign-in and storage; every other
  // link goes to the browser.
  wc.setWindowOpenHandler(({ url }) => {
    const kind = openKind(url);
    if (kind === 'popout') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: { backgroundColor: '#0b0b0c', webPreferences: { ...WEB_PREFERENCES } },
      };
    }
    if (kind === 'app') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1200,
          height: 860,
          minWidth: 480,
          minHeight: 400,
          backgroundColor: '#0b0b0c',
          autoHideMenuBar: IS_WIN,
          webPreferences: { ...WEB_PREFERENCES },
        },
      };
    }
    openExternal(url);
    return { action: 'deny' };
  });

  wc.on('did-create-window', (child, details) => {
    if (openKind(details.url) === 'popout' && details.frameName && details.frameName !== '_blank') flowWindows.add(child);
    guardWindow(child);
    askBeforeLeaving(child);
    // An app window (its own terminal page) pauses its page while hidden; a pop-out counts for its opener's page.
    if (openKind(details.url) === 'app') pauseWhenHidden(child, { openKind, log: logEvent });
    if (openKind(details.url) === 'popout') {
      // Pop-out panels are drawn by the page that opened them; once their page process is gone they have nothing
      // left to show.
      child.webContents.on('render-process-gone', (_e, d) => {
        if (d.reason !== 'clean-exit' && !child.isDestroyed()) child.close();
      });
    }
  });
}

function createMainWindow(visible) {
  const saved = readState().bounds;
  const primaryId = screen.getPrimaryDisplay().id;
  const displays = screen.getAllDisplays();
  // The main screen first (fitBounds sizes a window that is moved back to it).
  const areas = [...displays.filter((d) => d.id === primaryId), ...displays.filter((d) => d.id !== primaryId)].map((d) => d.workArea);
  const bounds = fitBounds(saved, areas, { width: 1440, height: 900 });
  if (saved && bounds.x === undefined && saved.x !== undefined) logEvent('window-moved-on-screen', { saved: { x: saved.x, y: saved.y }, screens: areas.length });
  const win = new BrowserWindow({
    title: APP_NAME,
    ...bounds,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor: '#0b0b0c',
    // Windows: no menu bar strip over the terminal (Alt brings it back).
    autoHideMenuBar: IS_WIN,
    // Started hidden (open at login, to the tray): the page loads as a hidden page, throttled and not painting. A
    // window never shown is not one Chromium hides, so the page would otherwise draw every frame unseen.
    paintWhenInitiallyHidden: !!visible,
    webPreferences: { ...WEB_PREFERENCES, backgroundThrottling: !visible },
  });
  if (saved?.maximized) win.maximize();
  win.once('ready-to-show', () => {
    if (visible) win.show();
  });

  const saveBounds = () => {
    if (!win.isDestroyed() && !win.isMinimized() && !win.isFullScreen()) {
      writeState({ bounds: { ...win.getNormalBounds(), maximized: win.isMaximized() } });
    }
  };
  win.on('resized', saveBounds);
  win.on('moved', saveBounds);

  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    saveBounds();
    if (win.isFullScreen()) {
      win.once('leave-full-screen', () => win.hide());
      win.setFullScreen(false);
    } else {
      win.hide();
    }
    hintStillRunning();
  });

  const wc = win.webContents;
  // The GPU setup as it really is once the page has drawn (read at start, before the GPU process runs, it says software).
  wc.once('did-finish-load', () => logEvent('gpu', app.getGPUFeatureStatus()));

  guardWindow(win);
  askBeforeLeaving(win);
  pauseWhenHidden(win, { openKind, log: logEvent });

  // The terminal could not be loaded (the connection dropped during a reload, a DNS blip): the start page, which
  // retries by itself, rather than Chromium's error page with no way back.
  wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
    // -3 is a navigation that was replaced or stopped, not a failure.
    if (!isMainFrame || code === -3 || isStartPage(url) || win.isDestroyed()) return;
    logEvent('page-load-failed', { code, description, url: forLog(url) });
    win.loadFile(START_PAGE, { hash: 'failed' });
  });

  // A page that stops answering (a long script, a stalled GPU): logged with how long, and after
  // FREEZE_OFFER_MS a choice to reload it or keep waiting.
  let frozenAt = null;
  let freezeTimer = null;
  wc.on('unresponsive', () => {
    if (frozenAt) return;
    frozenAt = Date.now();
    logEvent('page-unresponsive', { url: forLog(wc.getURL()) });
    freezeTimer = setTimeout(async () => {
      if (!frozenAt || win.isDestroyed()) return;
      logEvent('page-still-unresponsive', { forMs: Date.now() - frozenAt });
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: ['Reload', 'Keep Waiting'],
        defaultId: 0,
        cancelId: 1,
        message: 'The terminal is not responding',
        detail: `It has not responded for ${durationText(Date.now() - frozenAt)}. Reload it, or keep waiting.`,
      });
      if (response === 0 && frozenAt && !win.isDestroyed()) {
        logEvent('page-reloaded-after-freeze', { forMs: Date.now() - frozenAt });
        wc.forcefullyCrashRenderer();
        wc.reload();
      }
    }, FREEZE_OFFER_MS);
  });
  wc.on('responsive', () => {
    if (!frozenAt) return;
    logEvent('page-responsive', { frozeMs: Date.now() - frozenAt });
    frozenAt = null;
    clearTimeout(freezeTimer);
  });

  // A page process that dies leaves a blank window: reload it (see crash.js).
  let crashes = [];
  wc.on('render-process-gone', (_e, details) => {
    logEvent('page-process-gone', { reason: details.reason, exitCode: details.exitCode });
    frozenAt = null;
    clearTimeout(freezeTimer);
    const out = afterCrash(details.reason, crashes, Date.now());
    crashes = out.recent;
    if (out.action === 'ignore' || win.isDestroyed()) return;
    console.error(`[backquant] page process gone (${details.reason}, exit ${details.exitCode}): ${out.action}`);
    if (out.action === 'reload') {
      wc.reload();
      notify(`${APP_NAME} reloaded`, 'The terminal stopped unexpectedly, so the app reloaded it.');
    } else {
      win.loadFile(START_PAGE, { hash: 'crashed' });
      showMain();
    }
  });

  win.loadFile(START_PAGE);
  return win;
}

// ---------------------------------------------------------------------------
// Session: user agent, permissions, downloads
// ---------------------------------------------------------------------------

function setupSession() {
  const ses = session.defaultSession;

  // Present as plain Chrome (drop the Electron and app-name tokens) plus a product
  // token so server logs can tell desktop sessions apart.
  const ua = ses
    .getUserAgent()
    .replace(/\s?Electron\/\S+/, '')
    .replace(/\s?backquant-terminal-desktop\/\S+/, '')
    .replace(/\s?BackQuant Terminal\/\S+/, '');
  ses.setUserAgent(`${ua} BackQuantDesktop/${app.getVersion()}`);

  const ourOrigin = (url) => {
    try {
      const h = new URL(url).hostname;
      return h === 'backquant.com' || h.endsWith('.backquant.com');
    } catch {
      return false;
    }
  };
  const allowed = new Set(['notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    cb(allowed.has(permission) && ourOrigin(details.requestingUrl || wc.getURL()));
  });
  ses.setPermissionCheckHandler((wc, permission, origin) => allowed.has(permission) && ourOrigin(origin));

  ses.on('will-download', (_e, item) => {
    const dir = app.getPath('downloads');
    const { name, ext } = path.parse(item.getFilename() || 'download');
    let target = path.join(dir, name + ext);
    for (let i = 1; fs.existsSync(target); i++) target = path.join(dir, `${name} (${i})${ext}`);
    item.setSavePath(target);
    item.once('done', (_ev, state) => {
      if (state === 'completed') notify('Download complete', `Saved to Downloads: ${path.basename(target)}`);
      else if (state !== 'cancelled') notify('Download failed', 'The file could not be saved.');
    });
  });
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showMain);

  // Anything that escapes in the main process is logged, not shown as Electron's raw error box.
  process.on('uncaughtException', (e) => {
    console.error('[backquant] uncaught:', e);
    logEvent('main-error', { message: String(e?.message ?? e).slice(0, 300), stack: String(e?.stack ?? '').slice(0, 1200) });
  });
  process.on('unhandledRejection', (e) => {
    console.error('[backquant] unhandled rejection:', e);
    logEvent('main-rejection', { message: String(e?.message ?? e).slice(0, 300) });
  });

  app.whenReady().then(async () => {
    // App Nap would stall the hidden page's timers (WebSocket keepalive and
    // reconnect). The Mac can still sleep; this only keeps the app awake-able.
    powerSaveBlocker.start('prevent-app-suspension');

    diag = new DiagLog(app.getPath('logs'));
    logEvent('app-start', {
      app: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      os: `${process.platform} ${os.release()} ${process.arch}`,
      softwareRendering: SOFTWARE_RENDERING,
    });
    // The first start after an update says so (and the log records from which version), so nobody has to wonder.
    const lastVersion = readState().lastVersion;
    const from = updatedFrom(lastVersion, app.getVersion(), compareVersions);
    if (from) {
      logEvent('updated', { from, to: app.getVersion() });
      notify(`${APP_NAME} updated to ${app.getVersion()}`, `The update from ${from} installed. Everything else is as you left it.`);
    }
    if (lastVersion !== app.getVersion()) writeState({ lastVersion: app.getVersion() });
    // The GPU process, utilities and helpers: a GPU process that dies blanks or freezes the charts.
    app.on('child-process-gone', (_e, details) => logEvent('child-process-gone', details));
    setInterval(() => logEvent('metrics', summarizeMetrics(app.getAppMetrics())), METRICS_EVERY_MS);

    setupSession();
    loopbackOk = await startLoopback();
    syncAutostart();
    buildTray();
    rebuildMenus();

    const startHidden = process.argv.includes(HIDDEN_ARG);
    mainWindow = createMainWindow(!startHidden);

    setTimeout(() => checkPolicy().finally(() => checkForUpdates()), 15_000);
    setInterval(() => checkPolicy().finally(() => checkForUpdates()), UPDATE_CHECK_EVERY_MS);
  });

  // Dock icon clicked while the window is hidden.
  app.on('activate', showMain);
  // A quit (Cmd+Q, the tray, the menu, an update) first lets every window go, each page asked if it has work running:
  // Electron would otherwise close the windows one by one and stop at the first page that holds on, the main window
  // already gone.
  // An update installing (Update Now, or one installing on quit): Electron closes every window FIRST and only then
  // quits (Apple's updater on macOS), and the main window's close hides it to the tray unless the app is quitting, so
  // the windows never closed, the app never quit and the update never installed (0.4.4/0.4.5 on macOS: "Update Now
  // does nothing"). Electron says so here, before the first window closes, whenever the install really starts.
  nativeUpdater.on('before-quit-for-update', () => {
    logEvent('update-quitting', {});
    quitReady = true;
    quitting = true;
  });
  app.on('before-quit', (e) => {
    if (quitReady) {
      quitting = true;
      return;
    }
    e.preventDefault();
    if (quitAsking) return;
    quitAsking = leaveAllWindows('quit')
      .then((ok) => {
        if (!ok) return;
        quitReady = true;
        quitting = true;
        app.quit();
      })
      .finally(() => {
        quitAsking = null;
      });
  });
  // Quitting for real (not kept by a page): a wallet request still waiting is refused, not left to expire.
  app.on('will-quit', () => walletRelay.close(`${APP_NAME} quit before your wallet answered.`));
  // The window only hides, so this fires only on a real quit.
  app.on('window-all-closed', () => app.quit());
}
