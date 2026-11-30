// What a window.open from the terminal becomes. Pop-out panels (about:blank, drawn by the main page) and the
// terminal's own pages open as app windows, sharing the app's sign-in and storage; every other address goes to the
// default browser. Before 0.4.0 only pop-outs stayed in the app: a terminal page opened from the terminal (its keys
// page, a chart in a new window) went to the browser, which keeps its own storage, so whatever was saved there never
// reached the app.

// The hosts whose pages open as app windows. The website and the docs are not among them: they open in the browser.
const APP_WINDOW_HOSTS = new Set(['terminal.backquant.com', 'trade.backquant.com']);

/** 'popout' (about:blank), 'app' (a terminal page, https, no credentials or port) or 'external'. */
function openKind(url) {
  if (!url || url === 'about:blank') return 'popout';
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'external';
  }
  if (u.protocol === 'https:' && APP_WINDOW_HOSTS.has(u.hostname) && !u.port && !u.username && !u.password) return 'app';
  return 'external';
}

module.exports = { APP_WINDOW_HOSTS, openKind };
