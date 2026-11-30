const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WalletRelay, createWalletRoutes, checkParams, checkResult, walletOriginAllowed, METHODS, REQUEST_TTL_MS, PAGE_GONE_MS, OPENING_MAX_MS } = require('./wallet');

const ACCOUNT = '0x' + 'ab'.repeat(20);
const SIG = '0x' + '11'.repeat(65);
const TYPED = JSON.stringify({
  types: { EIP712Domain: [{ name: 'name', type: 'string' }], Mail: [{ name: 'body', type: 'string' }] },
  domain: { name: 'Example', chainId: 1 },
  primaryType: 'Mail',
  message: { body: 'hi' },
});

function fakeClock() {
  let t = 1_000_000;
  const timers = new Set();
  return {
    now: () => t,
    setTimer: (fn, ms) => { const h = { fn, at: t + ms }; timers.add(h); return h; },
    clearTimer: (h) => timers.delete(h),
    advance(ms) {
      t += ms;
      for (const h of [...timers]) if (h.at <= t) { timers.delete(h); h.fn(); }
    },
  };
}

function relayWithClock() {
  const clock = fakeClock();
  const opened = [];
  const waiting = [];
  const relay = new WalletRelay({ openPage: (u) => opened.push(u), onWaiting: (m) => waiting.push(m), port: 47999, ...clock });
  return { relay, clock, opened, waiting };
}

const nonceOf = (url) => new URL(url).searchParams.get('s');

test('only the six standard methods, in their standard shapes', () => {
  assert.deepEqual(METHODS, ['eth_requestAccounts', 'eth_chainId', 'wallet_switchEthereumChain', 'wallet_addEthereumChain', 'eth_signTypedData_v4', 'personal_sign']);
  assert.deepEqual(checkParams('eth_requestAccounts', undefined), []);
  assert.equal(checkParams('eth_requestAccounts', [1]), null);
  assert.deepEqual(checkParams('wallet_switchEthereumChain', [{ chainId: '0xa4b1' }]), [{ chainId: '0xa4b1' }]);
  assert.equal(checkParams('wallet_switchEthereumChain', [{ chainId: '42161' }]), null);
  assert.equal(checkParams('wallet_switchEthereumChain', [{ chainId: '0x1', extra: 1 }]), null);
  assert.ok(checkParams('wallet_addEthereumChain', [{ chainId: '0x3bd', chainName: 'X', rpcUrls: ['https://rpc.example'] }]));
  assert.equal(checkParams('wallet_addEthereumChain', [{ chainId: '0x3bd', chainName: 'X', rpcUrls: ['http://rpc.example'] }]), null);
  assert.ok(checkParams('eth_signTypedData_v4', [ACCOUNT, TYPED]));
  assert.equal(checkParams('eth_signTypedData_v4', [ACCOUNT, '{"no":"types"}']), null);
  assert.equal(checkParams('eth_signTypedData_v4', ['me', TYPED]), null);
  assert.ok(checkParams('personal_sign', ['0x6869', ACCOUNT]));
  assert.equal(checkParams('personal_sign', ['hi', ACCOUNT]), null);
  assert.equal(checkParams('eth_signTypedData_v4', [ACCOUNT, 'x'.repeat(70_000)]), null);
});

test('answers are checked against the method', () => {
  assert.deepEqual(checkResult('eth_requestAccounts', [ACCOUNT]), [ACCOUNT]);
  assert.equal(checkResult('eth_requestAccounts', []), undefined);
  assert.equal(checkResult('eth_chainId', '0x1'), '0x1');
  assert.equal(checkResult('eth_chainId', 1), undefined);
  assert.equal(checkResult('wallet_switchEthereumChain', null), null);
  assert.equal(checkResult('eth_signTypedData_v4', SIG), SIG);
  assert.equal(checkResult('personal_sign', '0x12'), undefined);
});

test('a transaction, eth_sign or anything unlisted is refused without opening anything', async () => {
  const { relay, opened } = relayWithClock();
  for (const method of ['eth_sendTransaction', 'eth_sign', 'eth_signTransaction', 'wallet_watchAsset', 'eth_signTypedData', 'eth_accounts']) {
    const out = await relay.request(method, []);
    assert.equal(out.ok, false, method);
    assert.equal(out.error.code, 4200, method);
  }
  assert.equal(opened.length, 0);
});

test('a request opens the page once; the nonce opens it once; the token carries the request and its answer', async () => {
  const { relay, opened } = relayWithClock();
  const answer = relay.request('eth_signTypedData_v4', [ACCOUNT, TYPED]);
  assert.equal(opened.length, 1);
  assert.match(opened[0], /^http:\/\/127\.0\.0\.1:47999\/wallet\?s=[\w-]{32}$/);
  assert.equal(relay.claim('wrong'), null);
  const token = relay.claim(nonceOf(opened[0]));
  assert.ok(token);
  assert.equal(relay.claim(nonceOf(opened[0])), null, 'the nonce is single-use');
  assert.deepEqual(await relay.next('not the token'), { forbidden: true });
  const { request } = await relay.next(token);
  assert.equal(request.method, 'eth_signTypedData_v4');
  assert.deepEqual(request.params, [ACCOUNT, TYPED]);
  assert.equal(request.expiresInMs, REQUEST_TTL_MS);
  assert.equal(relay.answer(token, { id: 'other', result: SIG }), false);
  assert.equal(relay.answer('bad', { id: request.id, result: SIG }), false);
  assert.equal(relay.answer(token, { id: request.id, result: SIG }), true);
  assert.deepEqual(await answer, { ok: true, result: SIG });
  assert.equal(relay.answer(token, { id: request.id, result: SIG }), false, 'an answered request is gone');
});

test('one request at a time: a second while one waits is refused as a wallet does (-32002)', async () => {
  const { relay } = relayWithClock();
  relay.request('eth_requestAccounts', []);
  const second = await relay.request('eth_chainId', []);
  assert.equal(second.error.code, -32002);
});

test('a request not answered within 2 minutes is refused, and the next one can go', async () => {
  const { relay, clock } = relayWithClock();
  const first = relay.request('eth_requestAccounts', []);
  clock.advance(REQUEST_TTL_MS + 1);
  const out = await first;
  assert.equal(out.ok, false);
  assert.match(out.error.message, /within 2 minutes/);
  const again = relay.request('eth_chainId', []);
  assert.ok(again instanceof Promise);
});

test('a wallet refusal comes back with its code; a malformed answer is refused', async () => {
  const { relay, opened } = relayWithClock();
  const first = relay.request('personal_sign', ['0x6869', ACCOUNT]);
  const token = relay.claim(nonceOf(opened[0]));
  const { request } = await relay.next(token);
  relay.answer(token, { id: request.id, error: { code: 4001, message: 'User rejected the request.' } });
  assert.deepEqual(await first, { ok: false, error: { code: 4001, message: 'User rejected the request.' } });

  const second = relay.request('personal_sign', ['0x6869', ACCOUNT]);
  const r2 = (await relay.next(token)).request;
  relay.answer(token, { id: r2.id, result: 'not a signature' });
  const out = await second;
  assert.equal(out.ok, false);
  assert.equal(out.error.code, -32603);
});

test('while the page is open, the next request goes to it (no new page); a page gone quiet is replaced', async () => {
  const { relay, opened, waiting, clock } = relayWithClock();
  const first = relay.request('eth_requestAccounts', []);
  const token = relay.claim(nonceOf(opened[0]));
  const r1 = (await relay.next(token)).request;
  relay.answer(token, { id: r1.id, result: [ACCOUNT] });
  await first;
  relay.request('eth_signTypedData_v4', [ACCOUNT, TYPED]);
  assert.equal(opened.length, 1);
  assert.deepEqual(waiting, ['eth_signTypedData_v4']);
  const r2 = (await relay.next(token)).request;
  relay.answer(token, { id: r2.id, error: { code: 4001, message: 'no' } });
  clock.advance(PAGE_GONE_MS + 1);
  relay.request('eth_requestAccounts', []);
  assert.equal(opened.length, 2);
  assert.notEqual(nonceOf(opened[1]), nonceOf(opened[0]));
  assert.deepEqual(await relay.next(token), { forbidden: true }, 'the old page token is dead');
});

test('a held poll hears a new request, and hears when its request ends', async () => {
  const { relay, opened, clock } = relayWithClock();
  const first = relay.request('eth_requestAccounts', []);
  const token = relay.claim(nonceOf(opened[0]));
  const r1 = (await relay.next(token)).request;
  const held = relay.next(token, r1.id);
  clock.advance(REQUEST_TTL_MS + 1);
  assert.deepEqual(await held, { request: null });
  await first;
  const waitingForNew = relay.next(token, null);
  relay.request('eth_chainId', []);
  const { request } = await waitingForNew;
  assert.equal(request.method, 'eth_chainId');
});

test('only the trading site may use it', () => {
  assert.equal(walletOriginAllowed('https://trade.backquant.com'), true);
  for (const o of ['https://terminal.backquant.com', 'http://trade.backquant.com', 'https://trade.backquant.com.evil.example', 'null', '', undefined]) {
    assert.equal(walletOriginAllowed(o), false, String(o));
  }
});

// ---- Over HTTP, the way main.js serves it ----

const { hostAllowed } = require('./callback');

function serve(relay) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const port = server.address().port;
      if (!hostAllowed(req.headers.host, port)) { res.writeHead(421); return res.end(); }
      const routes = createWalletRoutes({ relay, port });
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      if (!routes(req, res, url)) { res.writeHead(404); res.end(); }
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('over HTTP: the page opens once, carries its token, and is locked down', async (t) => {
  const opened = [];
  const relay = new WalletRelay({ openPage: (u) => opened.push(u) });
  const server = await serve(relay);
  t.after(() => server.close());
  const port = server.address().port;
  relay.port = port;
  const pending = relay.request('personal_sign', ['0x6869', ACCOUNT]);
  const path = new URL(opened[0]).pathname + new URL(opened[0]).search;

  const page = await call(port, path);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /default-src 'none'; script-src 'self'/);
  assert.match(page.headers['content-security-policy'], /connect-src 'self'/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.equal(page.headers['cache-control'], 'no-store');
  const token = /name="bq-wallet-token" content="([\w-]+)"/.exec(page.text)[1];
  assert.match(page.text, /data-state="open"/);
  assert.doesNotMatch(page.text, /<script>/, 'no inline script');

  const again = await call(port, path);
  assert.equal(again.status, 410);
  assert.match(again.text, /data-state="expired"/);
  assert.doesNotMatch(again.text, new RegExp(token));

  // Another site's page gets nothing, even with the token.
  const foreign = await call(port, '/wallet/next', { headers: { Origin: 'https://evil.example', 'x-bq-wallet': token } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.text, '');
  const crossSite = await call(port, '/wallet/next', { headers: { 'Sec-Fetch-Site': 'cross-site', 'x-bq-wallet': token } });
  assert.equal(crossSite.status, 403);
  // Another name for this address (DNS rebinding) gets nothing.
  const rebound = await call(port, '/wallet/next', { headers: { Host: `evil.example:${port}`, 'x-bq-wallet': token } });
  assert.equal(rebound.status, 421);

  const next = await call(port, '/wallet/next', { headers: { 'x-bq-wallet': token, 'Sec-Fetch-Site': 'same-origin' } });
  const { request } = JSON.parse(next.text);
  assert.equal(request.method, 'personal_sign');

  const own = `http://127.0.0.1:${port}`;
  const noOrigin = await call(port, '/wallet/answer', { method: 'POST', headers: { 'x-bq-wallet': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: request.id, result: SIG }) });
  assert.equal(noOrigin.status, 403, 'an answer must come from the page itself');
  const posted = await call(port, '/wallet/answer', { method: 'POST', headers: { Origin: own, 'Sec-Fetch-Site': 'same-origin', 'x-bq-wallet': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: request.id, result: SIG }) });
  assert.equal(posted.status, 200);
  assert.deepEqual(await pending, { ok: true, result: SIG });

  const script = await call(port, '/wallet/relay.js');
  assert.equal(script.status, 200);
  assert.match(script.headers['content-type'], /javascript/);
});

test('a page holding a poll is open, however long the poll is held (no second page while it is there)', async () => {
  const { relay, opened, clock } = relayWithClock();
  const first = relay.request('eth_requestAccounts', []);
  const token = relay.claim(nonceOf(opened[0]));
  const r1 = (await relay.next(token)).request;
  relay.answer(token, { id: r1.id, result: [ACCOUNT] });
  await first;
  const held = relay.next(token, null, 60_000);
  clock.advance(PAGE_GONE_MS + 5_000);
  relay.request('eth_chainId', []);
  assert.equal(opened.length, 1, 'no second page');
  assert.equal((await held).request.method, 'eth_chainId');
});

test('a replaced page hears it is over, and never gets the new page\'s request', async () => {
  const { relay, opened, clock } = relayWithClock();
  const first = relay.request('eth_requestAccounts', []);
  const token = relay.claim(nonceOf(opened[0]));
  const r1 = (await relay.next(token)).request;
  relay.answer(token, { id: r1.id, result: [ACCOUNT] });
  await first;
  // The page stops polling (closed); after PAGE_GONE_MS a request opens a new page.
  clock.advance(PAGE_GONE_MS + 1);
  relay.request('eth_chainId', []);
  assert.equal(opened.length, 2);
  assert.deepEqual(await relay.next(token), { forbidden: true });
});

test('a page still loading is not opened twice; one that never loads is given up after 30 s', async () => {
  const { relay, opened, clock } = relayWithClock();
  const first = relay.request('eth_requestAccounts', []);
  assert.equal(relay.cancel(), true);
  await first;
  clock.advance(OPENING_MAX_MS - 1000);
  const second = relay.request('eth_requestAccounts', []);
  assert.equal(opened.length, 1, 'the page still loading is the one');
  relay.cancel();
  await second;
  clock.advance(2000);
  relay.request('eth_requestAccounts', []);
  assert.equal(opened.length, 2, 'never loaded: a new page, under a new nonce');
  assert.equal(relay.claim(nonceOf(opened[0])), null, 'the abandoned nonce is dead');
});

test('a connect never replaces a signature waiting; only a waiting connect', async () => {
  const { relay } = relayWithClock();
  const signing = relay.request('eth_signTypedData_v4', [ACCOUNT, TYPED]);
  assert.equal((await relay.request('eth_requestAccounts', [])).error.code, -32002);
  assert.equal(relay.view().method, 'eth_signTypedData_v4', 'the signature is untouched');
  relay.cancel();
  await signing;
});

test('a request right after the page closed opens a new page at once (no wait on the dead one)', async () => {
  const { relay, opened } = relayWithClock();
  const first = relay.request('eth_requestAccounts', []);
  const token = relay.claim(nonceOf(opened[0]));
  const r1 = (await relay.next(token)).request;
  relay.answer(token, { id: r1.id, result: [ACCOUNT] });
  await first;
  let drop = null;
  relay.next(token, null, 20_000, (fn) => { drop = fn; });
  drop();
  relay.request('eth_requestAccounts', []);
  assert.equal(opened.length, 2);
});

// ---- Recovery: nobody waits out the 2 minutes ----

test('cancel (the app\'s bar) ends the waiting request at once, as a decline, and frees the slot', async () => {
  const { relay } = relayWithClock();
  const first = relay.request('eth_signTypedData_v4', [ACCOUNT, TYPED]);
  assert.equal(relay.cancel(), true);
  const out = await first;
  assert.equal(out.error.code, 4001);
  assert.equal(relay.status(), null);
  assert.equal(relay.cancel(), false, 'nothing left to cancel');
  const again = relay.request('eth_chainId', []);
  assert.ok(relay.status(), 'a new request goes at once');
  relay.cancel();
  await again;
});

test('open the page again: a NEW nonce for the same request; the old page, nonce and token are dead', async () => {
  const { relay, opened } = relayWithClock();
  const pending = relay.request('personal_sign', ['0x6869', ACCOUNT]);
  const oldToken = relay.claim(nonceOf(opened[0]));
  const r1 = (await relay.next(oldToken)).request;
  assert.equal(relay.reopen(), true);
  assert.equal(opened.length, 2);
  assert.notEqual(nonceOf(opened[1]), nonceOf(opened[0]));
  assert.equal(relay.claim(nonceOf(opened[0])), null, 'the old nonce is dead');
  assert.deepEqual(await relay.next(oldToken), { forbidden: true }, 'the old token is dead');
  assert.equal(relay.answer(oldToken, { id: r1.id, result: SIG }), false, 'the old page cannot answer');
  const newToken = relay.claim(nonceOf(opened[1]));
  const r2 = (await relay.next(newToken)).request;
  assert.equal(r2.id, r1.id, 'the same request');
  relay.answer(newToken, { id: r2.id, result: SIG });
  assert.deepEqual(await pending, { ok: true, result: SIG });
});

test('a new connect replaces a request still waiting (the old ends now, its id dead); other requests do not', async () => {
  const { relay, opened } = relayWithClock();
  const stuck = relay.request('eth_requestAccounts', []);
  const token = relay.claim(nonceOf(opened[0]));
  const r1 = (await relay.next(token)).request;
  // A background request while one waits is refused, the waiting one untouched.
  assert.equal((await relay.request('eth_chainId', [])).error.code, -32002);
  assert.equal(relay.view().id, r1.id);
  // The trader clicks Connect again.
  const fresh = relay.request('eth_requestAccounts', []);
  const old = await stuck;
  assert.equal(old.error.code, 4001);
  assert.match(old.error.message, /Replaced/);
  assert.equal(relay.answer(token, { id: r1.id, result: [ACCOUNT] }), false, 'the replaced id is dead');
  const r2 = (await relay.next(token)).request;
  assert.notEqual(r2.id, r1.id);
  relay.answer(token, { id: r2.id, result: [ACCOUNT] });
  assert.deepEqual(await fresh, { ok: true, result: [ACCOUNT] });
});

test('the page closed (its held connection dropped): the request ends within 5 s, not 2 minutes', async () => {
  const { relay, opened, clock } = relayWithClock();
  const pending = relay.request('eth_signTypedData_v4', [ACCOUNT, TYPED]);
  const token = relay.claim(nonceOf(opened[0]));
  const r1 = (await relay.next(token)).request;
  let drop = null;
  relay.next(token, r1.id, 20_000, (fn) => { drop = fn; });
  assert.equal(relay.status().pageOpen, true);
  drop(); // the browser closed the tab
  clock.advance(PAGE_GONE_MS - 1);
  assert.ok(relay.view(), 'a page coming straight back keeps it');
  clock.advance(2);
  const out = await pending;
  assert.equal(out.error.code, 4001);
  assert.match(out.error.message, /page in your browser was closed/);
  assert.deepEqual(await relay.next(token), { forbidden: true }, 'its token is dead');
  relay.request('eth_requestAccounts', []);
  assert.equal(opened.length, 2, 'the next request opens a new page');
});

test('a page that re-polls straight away is never taken as closed', async () => {
  const { relay, opened, clock } = relayWithClock();
  const pending = relay.request('eth_requestAccounts', []);
  const token = relay.claim(nonceOf(opened[0]));
  const r1 = (await relay.next(token)).request;
  for (let i = 0; i < 5; i += 1) {
    const held = relay.next(token, r1.id, 20_000);
    clock.advance(20_000);
    await held;
  }
  assert.ok(relay.view(), 'still waiting after 100 s of normal polling (inside its 2 minutes)');
  relay.answer(token, { id: r1.id, result: [ACCOUNT] });
  assert.equal((await pending).ok, true);
});

test('the bar hears every change: waiting, page open, ended', async () => {
  const seen = [];
  const clock = fakeClock();
  const opened = [];
  const relay = new WalletRelay({ openPage: (u) => opened.push(u), onStatus: (s) => seen.push(s && { method: s.method, pageOpen: s.pageOpen, opening: s.opening, owner: s.owner }), port: 47999, ...clock });
  const pending = relay.request('eth_requestAccounts', [], 7);
  relay.claim(nonceOf(opened[0]));
  relay.cancel();
  await pending;
  assert.deepEqual(seen, [
    { method: 'eth_requestAccounts', pageOpen: false, opening: true, owner: 7 },
    { method: 'eth_requestAccounts', pageOpen: true, opening: false, owner: 7 },
    null,
  ]);
});

test('over HTTP: closing the held poll ends the request within 5 s', async (t) => {
  const opened = [];
  const relay = new WalletRelay({ openPage: (u) => opened.push(u) });
  const server = await serve(relay);
  t.after(() => server.close());
  const port = server.address().port;
  relay.port = port;
  const pending = relay.request('personal_sign', ['0x6869', ACCOUNT]);
  const pagePath = new URL(opened[0]).pathname + new URL(opened[0]).search;
  const page = await call(port, pagePath);
  const token = /name="bq-wallet-token" content="([\w-]+)"/.exec(page.text)[1];
  const first = JSON.parse((await call(port, '/wallet/next', { headers: { 'x-bq-wallet': token } })).text).request;
  // A held poll, then the tab closes: the connection drops.
  const req = http.request({ host: '127.0.0.1', port, path: `/wallet/next?have=${first.id}`, headers: { Host: `127.0.0.1:${port}`, 'x-bq-wallet': token } });
  req.on('error', () => {});
  req.end();
  await new Promise((r) => setTimeout(r, 200));
  req.destroy();
  const started = Date.now();
  const out = await pending;
  assert.equal(out.error.code, 4001);
  assert.ok(Date.now() - started < PAGE_GONE_MS + 1500, `ended in ${Date.now() - started} ms`);
});
