const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { pageHidden, pauseWhenHidden } = require('./visibility');

/** A window as main.js sees it: shown or not, minimised or not, and its page's throttling. */
function fakeWindow({ visible = true, minimized = false } = {}) {
  const win = new EventEmitter();
  win.visible = visible;
  win.minimized = minimized;
  win.destroyed = false;
  win.isVisible = () => win.visible;
  win.isMinimized = () => win.minimized;
  win.isDestroyed = () => win.destroyed;
  const wc = new EventEmitter();
  wc.throttling = [];
  wc.isDestroyed = () => win.destroyed;
  wc.setBackgroundThrottling = (on) => wc.throttling.push(on);
  win.webContents = wc;
  win.set = (patch, event) => {
    Object.assign(win, patch);
    win.emit(event);
  };
  return win;
}
const kinds = (url) => (url === 'about:blank' ? 'popout' : 'app');

test('a page is hidden only when none of its windows is on screen', () => {
  assert.strictEqual(pageHidden([{ visible: true, minimized: false }]), false);
  assert.strictEqual(pageHidden([{ visible: false, minimized: false }]), true);
  assert.strictEqual(pageHidden([{ visible: true, minimized: true }]), true);
  assert.strictEqual(pageHidden([{ visible: false, minimized: false }, { visible: true, minimized: false }]), false);
  assert.strictEqual(pageHidden([]), true);
});

test('hidden to the tray or minimised: throttled; back on screen: unthrottled; each change logged once', () => {
  const win = fakeWindow();
  const log = [];
  pauseWhenHidden(win, { openKind: kinds, log: (e) => log.push(e) });
  assert.deepStrictEqual(win.webContents.throttling, [false]);
  win.set({ visible: false }, 'hide');
  win.set({ visible: true }, 'show');
  win.set({ minimized: true }, 'minimize');
  win.set({ minimized: true }, 'minimize');
  win.set({ minimized: false }, 'restore');
  assert.deepStrictEqual(win.webContents.throttling, [false, true, false, true, false]);
  assert.deepStrictEqual(log, ['page-paused-hidden', 'page-resumed', 'page-paused-hidden', 'page-resumed']);
});

test('a window that starts hidden (open at login, to the tray) starts throttled', () => {
  const win = fakeWindow({ visible: false });
  pauseWhenHidden(win, { openKind: kinds });
  assert.deepStrictEqual(win.webContents.throttling, [true]);
});

test('a pop-out on screen keeps its page drawing while the main window is in the tray', () => {
  const win = fakeWindow();
  pauseWhenHidden(win, { openKind: kinds });
  const pop = fakeWindow();
  win.webContents.emit('did-create-window', pop, { url: 'about:blank' });
  win.set({ visible: false }, 'hide');
  assert.deepStrictEqual(win.webContents.throttling, [false]);
  pop.set({ minimized: true }, 'minimize');
  assert.deepStrictEqual(win.webContents.throttling, [false, true]);
  pop.set({ minimized: false }, 'restore');
  assert.deepStrictEqual(win.webContents.throttling, [false, true, false]);
  pop.destroyed = true;
  pop.emit('closed');
  assert.deepStrictEqual(win.webContents.throttling, [false, true, false, true]);
});

test('an app window (its own page) is not counted as this page\'s pop-out', () => {
  const win = fakeWindow();
  pauseWhenHidden(win, { openKind: kinds });
  win.webContents.emit('did-create-window', fakeWindow(), { url: 'https://terminal.backquant.com/chart' });
  win.set({ visible: false }, 'hide');
  assert.deepStrictEqual(win.webContents.throttling, [false, true]);
});

test('a closed window is left alone', () => {
  const win = fakeWindow();
  const { update } = pauseWhenHidden(win, { openKind: kinds });
  win.destroyed = true;
  win.visible = false;
  update();
  assert.deepStrictEqual(win.webContents.throttling, [false]);
});
