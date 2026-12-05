// A hidden terminal costs nothing to draw. The app keeps every page unthrottled while it is on screen
// (backgroundThrottling: false, so a pop-out on another screen keeps drawing), which also told the page it was on screen
// when the window sat in the tray or the taskbar: it went on drawing the whole terminal, every frame (measured on
// Electron 45: 289 animation frames in 2 s, hidden, as many as shown). Now a page whose windows are all hidden or
// minimised (its own and the pop-outs it draws into) is throttled as a background browser tab is: the page reads
// hidden, stops its animation frames and pauses its own drawing, and its timers run at most once a second. Its
// sockets are untouched, so alerts keep arriving (main.js turns off Chromium's "intensive" throttling, which would
// slow a hidden page's timers to once a minute after five minutes).

/** Whether a page should be throttled: none of the windows it draws into is on screen. */
function pageHidden(windows) {
  return !windows.some((w) => w.visible && !w.minimized);
}

/**
 * Throttles `win`'s page while it and every pop-out its page draws into are hidden or minimised, and lifts it as soon
 * as one is back on screen. `openKind(url)` says which new windows are pop-outs (drawn by this page); `log(event,
 * details)` records each change.
 */
function pauseWhenHidden(win, { openKind, log = () => {} }) {
  const wc = win.webContents;
  const drawn = new Set([win]);
  let paused = null;
  const update = () => {
    if (win.isDestroyed() || wc.isDestroyed()) return;
    const live = [...drawn].filter((w) => !w.isDestroyed());
    const hide = pageHidden(live.map((w) => ({ visible: w.isVisible(), minimized: w.isMinimized() })));
    if (hide === paused) return;
    const first = paused === null;
    paused = hide;
    wc.setBackgroundThrottling(hide);
    if (!first) log(hide ? 'page-paused-hidden' : 'page-resumed', { windows: live.length });
  };
  const follow = (w) => {
    for (const event of ['show', 'hide', 'minimize', 'restore']) w.on(event, update);
  };
  follow(win);
  // A reload or a new page while hidden: the state set again on the page that loaded.
  wc.on('did-finish-load', () => {
    if (paused !== null && !wc.isDestroyed()) wc.setBackgroundThrottling(paused);
  });
  wc.on('did-create-window', (child, details) => {
    if (openKind(details.url) !== 'popout') return;
    drawn.add(child);
    follow(child);
    child.on('closed', () => {
      drawn.delete(child);
      update();
    });
    update();
  });
  update();
  return { update, paused: () => paused };
}

module.exports = { pageHidden, pauseWhenHidden };
