// The browser wallet relay. Browser-extension wallets (MetaMask, Rabby, Phantom...) live in the trader's browser
// and cannot be loaded into this app. So the app offers its own terminal pages one wallet, "Your browser wallet"
// (preload.js), and carries each request made of it to a page this app serves on its loopback, opened in the
// trader's browser, where their own wallet answers it. The answer comes back the same way.
//
// It is only a relay for standard wallet requests (EIP-1193): it decides nothing about what is signed. Whatever
// asks (the terminal page) builds and checks its requests and the signatures that come back, as it does with an
// extension in a browser.
//
// Guards:
//   * only the app's own terminal pages can ask (main.js checks the asking frame's origin);
//   * only these methods, with their standard shapes: connect, the network, switching or adding a network, a
//     typed-data signature, a personal_sign. No transaction, no eth_sign, nothing else;
//   * one request at a time, each answered within REQUEST_TTL_MS or refused;
//   * the page's address carries a 192-bit nonce that opens it once; the page then holds a token of its own,
//     required on every call;
//   * the loopback answers only to its own name (Host), refuses any other Origin, and its page runs under a strict
//     Content-Security-Policy (only its own script, talks only to the loopback).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { LOOPBACK_PORT } = require('./urls');

const METHODS = Object.freeze([
  'eth_requestAccounts',
  'eth_chainId',
  'wallet_switchEthereumChain',
  'wallet_addEthereumChain',
  'eth_signTypedData_v4',
  'personal_sign',
]);
// Answered by the page without the trader (the wallet does not ask either).
const SILENT = new Set(['eth_chainId']);
// What a new connect may replace: another connect, or a read of the network (never a signature or a network switch).
const REPLACEABLE = new Set(['eth_requestAccounts', 'eth_chainId']);

const REQUEST_TTL_MS = 2 * 60 * 1000;
// A page opened in the browser that never loaded (closed while loading, the browser never came up) is given up after
// this long: the next request opens a new one.
const OPENING_MAX_MS = 30 * 1000;
// A page whose held poll (its heartbeat: it always keeps one open) has not come back for this long is taken as
// closed: a request waiting on it ends, and the next one opens a new page.
const PAGE_GONE_MS = 5 * 1000;
// How long the page's poll is held open when nothing is waiting.
const POLL_HOLD_MS = 20 * 1000;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_ANSWER_BYTES = 16 * 1024;

const WALLET_PATH = '/wallet';
const NEXT_PATH = '/wallet/next';
const ANSWER_PATH = '/wallet/answer';
const SCRIPT_PATH = '/wallet/relay.js';
const STYLE_PATH = '/wallet/relay.css';
const TOKEN_HEADER = 'x-bq-wallet';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX = /^0x[0-9a-fA-F]*$/;
const CHAIN_ID = /^0x[0-9a-fA-F]{1,16}$/;

function newSecret() {
  return crypto.randomBytes(24).toString('base64url');
}

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function refusal(code, message) {
  return { ok: false, error: { code, message } };
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * A request's params as the wallet will get them (a JSON copy), or null when they are not that method's standard
 * shape.
 */
function checkParams(method, params) {
  let text;
  try {
    text = JSON.stringify(params ?? []);
  } catch {
    return null;
  }
  if (text.length > MAX_REQUEST_BYTES) return null;
  const p = JSON.parse(text);
  if (!Array.isArray(p)) return null;
  switch (method) {
    case 'eth_requestAccounts':
    case 'eth_chainId':
      return p.length === 0 ? p : null;
    case 'wallet_switchEthereumChain':
      return p.length === 1 && isPlainObject(p[0]) && CHAIN_ID.test(p[0].chainId) && Object.keys(p[0]).length === 1 ? p : null;
    case 'wallet_addEthereumChain': {
      const c = p[0];
      if (p.length !== 1 || !isPlainObject(c) || !CHAIN_ID.test(c.chainId) || typeof c.chainName !== 'string') return null;
      if (!Array.isArray(c.rpcUrls) || c.rpcUrls.length === 0 || !c.rpcUrls.every((u) => typeof u === 'string' && /^https:\/\//.test(u))) return null;
      return p;
    }
    case 'eth_signTypedData_v4': {
      if (p.length !== 2 || typeof p[0] !== 'string' || !ADDRESS.test(p[0]) || typeof p[1] !== 'string') return null;
      let data;
      try {
        data = JSON.parse(p[1]);
      } catch {
        return null;
      }
      if (!isPlainObject(data) || !isPlainObject(data.types) || !isPlainObject(data.domain) || typeof data.primaryType !== 'string' || !isPlainObject(data.message)) return null;
      return p;
    }
    case 'personal_sign':
      return p.length === 2 && typeof p[0] === 'string' && HEX.test(p[0]) && typeof p[1] === 'string' && ADDRESS.test(p[1]) ? p : null;
    default:
      return null;
  }
}

/** A wallet's answer to `method`, as the asking page gets it, or undefined when it is not a standard answer. */
function checkResult(method, result) {
  switch (method) {
    case 'eth_requestAccounts':
      return Array.isArray(result) && result.length > 0 && result.length <= 50 && result.every((a) => typeof a === 'string' && ADDRESS.test(a)) ? result : undefined;
    case 'eth_chainId':
      return typeof result === 'string' && CHAIN_ID.test(result) ? result : undefined;
    case 'wallet_switchEthereumChain':
    case 'wallet_addEthereumChain':
      return result === null || result === undefined ? null : undefined;
    case 'eth_signTypedData_v4':
    case 'personal_sign':
      // 65 bytes for an ordinary account; a contract wallet's signature can be longer.
      return typeof result === 'string' && HEX.test(result) && result.length >= 132 && result.length <= 8192 ? result : undefined;
    default:
      return undefined;
  }
}

/** A wallet's refusal, kept to its code and words. */
function checkError(error) {
  if (!isPlainObject(error)) return null;
  const code = Number.isSafeInteger(error.code) ? error.code : -32603;
  const message = typeof error.message === 'string' && error.message.trim() ? error.message.trim().slice(0, 300) : 'Your browser wallet refused the request.';
  return { code, message };
}

class WalletRelay {
  /**
   * `openPage(url)` opens the relay page in the trader's browser; `onWaiting(method)` is told when a request waits
   * on a page that is already open (to point the trader at the browser); `onStatus(status)` hears every change of
   * what is waiting (the app's "Waiting for your browser wallet" bar).
   */
  constructor({ openPage, onWaiting = () => {}, onStatus = () => {}, port = LOOPBACK_PORT, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    this.openPage = openPage;
    this.onWaiting = onWaiting;
    this.onStatus = onStatus;
    this.port = port;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.session = null; // { nonce, token, lastSeen }
    this.pending = null; // { id, method, params, expiresAt, settle, timer, owner }
    this.waiters = new Set(); // held polls of the current page: (outcome) => void
    this.goneTimer = null;
  }

  pageUrl(nonce) {
    return `http://127.0.0.1:${this.port}${WALLET_PATH}?s=${encodeURIComponent(nonce)}`;
  }

  /** The page is there: a poll of it is held now (its heartbeat: the page always keeps one open), or it was heard
   *  from within PAGE_GONE_MS. */
  pageOpen() {
    if (!this.session?.token) return false;
    return this.waiters.size > 0 || this.now() - this.session.lastSeen < PAGE_GONE_MS;
  }

  /** What is waiting, for the app's bar: null when nothing is. */
  status() {
    const p = this.pending;
    if (!p) return null;
    return { method: p.method, owner: p.owner, pageOpen: this.pageOpen(), opening: !!this.session && !this.session.token };
  }

  emit() {
    try {
      this.onStatus(this.status());
    } catch {
      // The bar never stops the relay.
    }
  }

  /** A new page replaces the old one: the old page's held polls are told it is over (it shows "closed"), and its
   *  nonce and token are dead. */
  replaceSession() {
    this.disarmGone();
    for (const w of this.waiters) w({ forbidden: true });
    this.waiters.clear();
    this.session = { nonce: newSecret(), token: null, lastSeen: 0, openedAt: this.now() };
  }

  /** A page opened and still loading (not yet claimed), for at most OPENING_MAX_MS. */
  pageOpening() {
    return !!this.session && !this.session.token && this.now() - this.session.openedAt < OPENING_MAX_MS;
  }

  /**
   * Carry one request to the browser. Resolves { ok: true, result } or { ok: false, error: { code, message } }.
   * `owner` names who asked (the app's window), for the bar. A connect (eth_requestAccounts, the trader's own click)
   * replaces a CONNECT still waiting, which ends at once; anything else while a request waits (a connect while a
   * signature waits, too) is refused as a wallet does (-32002), so nothing knocks out an approval in progress. A
   * stuck signature has its own ways out: Cancel (the app's bar or the page), another wallet, the page closed.
   */
  request(method, rawParams, owner = null) {
    if (!METHODS.includes(method)) return Promise.resolve(refusal(4200, 'This request is not available through your browser wallet.'));
    const params = checkParams(method, rawParams);
    if (!params) return Promise.resolve(refusal(-32602, 'The request is not in the standard form.'));
    if (this.pending) {
      if (method !== 'eth_requestAccounts' || !REPLACEABLE.has(this.pending.method)) {
        return Promise.resolve(refusal(-32002, 'Your browser wallet already has a request open. Finish or cancel it, then try again.'));
      }
      this.settle(refusal(4001, 'Replaced by a new connect from BackQuant Terminal.'), { quiet: true });
    }
    return new Promise((resolve) => {
      const id = newSecret();
      const timer = this.setTimer(() => {
        if (this.pending?.id === id) this.settle(refusal(4001, 'No answer from your browser wallet within 2 minutes. Try again, and approve it in your browser.'));
      }, REQUEST_TTL_MS);
      this.pending = { id, method, params, expiresAt: this.now() + REQUEST_TTL_MS, settle: resolve, timer, owner };
      if (this.pageOpen()) {
        if (!SILENT.has(method)) this.onWaiting(method);
        this.wake();
      } else if (!this.pageOpening()) {
        // No page open (never opened, or closed): a new one, under a new nonce. A page still opening (not yet
        // claimed) is not opened twice.
        this.replaceSession();
        this.openPage(this.pageUrl(this.session.nonce));
      }
      this.emit();
    });
  }

  settle(outcome, { quiet = false } = {}) {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    this.clearTimer(p.timer);
    p.settle(outcome);
    // A page holding a poll on it hears that it ended.
    this.wake();
    if (!quiet) this.emit();
  }

  /** The trader cancelled the waiting request (the app's bar): it ends now, as a decline. */
  cancel(message = 'You cancelled the request.') {
    if (!this.pending) return false;
    this.settle(refusal(4001, message));
    return true;
  }

  /** Open the page again for the request waiting (the trader closed it, or it never came up): a new page under a
   *  NEW nonce; the old page, its nonce and its token are dead. */
  reopen() {
    if (!this.pending) return false;
    this.replaceSession();
    this.openPage(this.pageUrl(this.session.nonce));
    this.emit();
    return true;
  }

  /** What the page is shown of the waiting request (all of it: the page shows the trader what is asked). */
  view() {
    const p = this.pending;
    if (!p) return null;
    return { id: p.id, method: p.method, params: p.params, expiresInMs: Math.max(0, p.expiresAt - this.now()) };
  }

  wake() {
    const v = this.view();
    for (const w of this.waiters) w({ request: v });
    this.waiters.clear();
  }

  /** The page opened with `nonce`: its token, once. A nonce that is not the live one, or already used, gets null. */
  claim(nonce) {
    const s = this.session;
    if (!s || s.token || !sameSecret(s.nonce, nonce)) return null;
    s.token = newSecret();
    s.lastSeen = this.now();
    this.emit();
    return s.token;
  }

  tokenValid(token) {
    return !!this.session?.token && sameSecret(this.session.token, token);
  }

  disarmGone() {
    if (this.goneTimer) this.clearTimer(this.goneTimer);
    this.goneTimer = null;
  }

  /** No poll held: unless one comes back within PAGE_GONE_MS, the page is gone (closed, navigated away). */
  armGone() {
    this.disarmGone();
    const session = this.session;
    this.goneTimer = this.setTimer(() => {
      this.goneTimer = null;
      if (this.session !== session || this.waiters.size > 0 || !this.session) return;
      this.pageGone();
    }, PAGE_GONE_MS);
  }

  /** The page is gone: its token is dead, and a request waiting on it ends now (the trader closed the page). */
  pageGone() {
    this.session = null;
    if (this.pending) this.settle(refusal(4001, 'The wallet page in your browser was closed. Connect again when you are ready.'));
    else this.emit();
  }

  /**
   * The page asks for the request waiting: at once when it differs from the one the page has (`have`, its id),
   * else when that changes (a new one, or it ended), or after `holdMs` as it is. `bindDrop(fn)` is given the way
   * to let go of a held poll whose connection closed (the page went away).
   */
  next(token, have = null, holdMs = POLL_HOLD_MS, bindDrop = () => {}) {
    if (!this.tokenValid(token)) return Promise.resolve({ forbidden: true });
    this.session.lastSeen = this.now();
    this.disarmGone();
    const v = this.view();
    const same = v ? typeof have === 'string' && sameSecret(v.id, have) : !have;
    if (!same) {
      this.armGone();
      return Promise.resolve({ request: v });
    }
    const session = this.session;
    return new Promise((resolve) => {
      const done = (outcome) => {
        this.clearTimer(timer);
        const held = this.waiters.delete(done);
        if (!held && outcome.dropped) return;
        if (!outcome.forbidden && this.session === session) {
          // Answered: the page is there (it polls again at once). Dropped: it is not, from now (a request that comes
          // meanwhile opens a new page rather than waiting on this one).
          this.session.lastSeen = outcome.dropped ? 0 : this.now();
          if (this.waiters.size === 0) this.armGone();
        }
        resolve(outcome);
      };
      const timer = this.setTimer(() => done({ request: this.view() }), holdMs);
      this.waiters.add(done);
      bindDrop(() => done({ dropped: true }));
    });
  }

  /** The page's answer to request `id`: a result or an error. False when it answers nothing waiting. */
  answer(token, body) {
    if (!this.tokenValid(token) || !isPlainObject(body)) return false;
    const p = this.pending;
    if (!p || !sameSecret(p.id, body.id)) return false;
    this.session.lastSeen = this.now();
    if ('error' in body) {
      const error = checkError(body.error);
      if (!error) return false;
      this.settle({ ok: false, error });
      return true;
    }
    const result = checkResult(p.method, body.result);
    if (result === undefined) {
      this.settle(refusal(-32603, 'Your browser wallet gave an answer that is not in the standard form.'));
      return true;
    }
    this.settle({ ok: true, result });
    return true;
  }

  /** The app is closing, or the relay cannot run: the waiting request is refused. */
  close(message = 'BackQuant Terminal stopped the request.') {
    this.disarmGone();
    this.settle(refusal(4900, message));
    for (const w of this.waiters) w({ forbidden: true });
    this.waiters.clear();
    this.session = null;
  }
}

// ---------------------------------------------------------------------------
// The loopback routes
// ---------------------------------------------------------------------------

const ASSETS_DIR = path.join(__dirname, 'wallet-page');
const read = (name) => fs.readFileSync(path.join(ASSETS_DIR, name), 'utf8');
let assets = null;
function pageAssets() {
  if (!assets) assets = { html: read('relay.html'), js: read('relay.js'), css: read('relay.css') };
  return assets;
}

const WALLET_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  // Wallet extensions put their provider into the page themselves; their own scripts are allowed to load for the
  // ones that still add it as a script element.
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self' chrome-extension: moz-extension: safari-web-extension:; style-src 'self'; " +
    "img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function htmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function readJson(req, limit) {
  return new Promise((resolve) => {
    let size = 0;
    const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        resolve(null);
        req.destroy();
      } else parts.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

/**
 * The relay's loopback routes. Returns a handler `(req, res) => boolean` that serves /wallet* requests (after the
 * caller's Host check) and returns false for anything else.
 */
function createWalletRoutes({ relay, port = LOOPBACK_PORT }) {
  const own = `http://127.0.0.1:${port}`;
  const send = (res, status, type, body, extra = {}) => {
    res.writeHead(status, { ...WALLET_HEADERS, 'Content-Type': type, ...extra });
    res.end(body);
  };
  const json = (res, status, value) => send(res, status, 'application/json', JSON.stringify(value));
  const expired = (res) => {
    const { html } = pageAssets();
    send(res, 410, 'text/html; charset=utf-8', html.replace('__TOKEN__', '').replace('__STATE__', 'expired'));
  };

  return (req, res, url) => {
    if (url.pathname !== WALLET_PATH && !url.pathname.startsWith(`${WALLET_PATH}/`)) return false;
    // Another site's page never gets an answer here, not even an error it could read.
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== own) {
      res.writeHead(403, WALLET_HEADERS);
      res.end();
      return true;
    }
    const site = req.headers['sec-fetch-site'];
    const fromItself = site === undefined || site === 'same-origin';

    if (req.method === 'GET' && url.pathname === WALLET_PATH) {
      const token = relay.claim(url.searchParams.get('s'));
      if (!token) {
        expired(res);
        return true;
      }
      const { html } = pageAssets();
      send(res, 200, 'text/html; charset=utf-8', html.replace('__TOKEN__', htmlEscape(token)).replace('__STATE__', 'open'));
      return true;
    }
    if (req.method === 'GET' && url.pathname === SCRIPT_PATH) {
      send(res, 200, 'text/javascript; charset=utf-8', pageAssets().js);
      return true;
    }
    if (req.method === 'GET' && url.pathname === STYLE_PATH) {
      send(res, 200, 'text/css; charset=utf-8', pageAssets().css);
      return true;
    }
    if (req.method === 'GET' && url.pathname === NEXT_PATH) {
      if (!fromItself) return json(res, 403, { error: 'not allowed' }), true;
      relay
        .next(req.headers[TOKEN_HEADER], url.searchParams.get('have'), undefined, (drop) => {
          // The page's connection closed while held (the tab closed, the page left): it is gone, not waiting.
          res.on('close', () => {
            if (!res.writableEnded) drop();
          });
        })
        .then((out) => {
          if (out.dropped || res.writableEnded || res.destroyed) return undefined;
          if (out.forbidden) return json(res, 403, { error: 'expired' });
          return json(res, 200, { request: out.request });
        });
      return true;
    }
    if (req.method === 'POST' && url.pathname === ANSWER_PATH) {
      if (origin !== own || !fromItself) return json(res, 403, { error: 'not allowed' }), true;
      readJson(req, MAX_ANSWER_BYTES).then((body) => {
        const taken = relay.answer(req.headers[TOKEN_HEADER], body);
        json(res, taken ? 200 : 409, { taken });
      });
      return true;
    }
    json(res, 404, { error: 'not found' });
    return true;
  };
}

/** Whether a frame at `origin` may use the relay: the app's own trading pages only. */
function walletOriginAllowed(origin) {
  return origin === 'https://trade.backquant.com';
}

module.exports = {
  ANSWER_PATH,
  METHODS,
  NEXT_PATH,
  OPENING_MAX_MS,
  REQUEST_TTL_MS,
  PAGE_GONE_MS,
  TOKEN_HEADER,
  WALLET_HEADERS,
  WALLET_PATH,
  WalletRelay,
  checkParams,
  checkResult,
  createWalletRoutes,
  walletOriginAllowed,
};
