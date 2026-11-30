// The relay page (served by the BackQuant desktop app on 127.0.0.1, opened in the trader's browser): it takes the
// app's wallet requests one at a time, shows what each asks in plain words, passes it to the wallet the trader
// chooses here, and hands the wallet's answer back. It sends nothing anywhere but to the app on this computer.
(function () {
  'use strict';

  var meta = document.querySelector('meta[name="bq-wallet-token"]');
  var token = meta ? meta.getAttribute('content') : '';
  // The address opened this page once; it is no use again, and it stays out of the history.
  history.replaceState(null, '', '/wallet');

  var SECTIONS = ['expired', 'wallets', 'nowallet', 'request', 'idle', 'closed'];
  function $(id) { return document.getElementById(id); }
  function show(id) { SECTIONS.forEach(function (s) { $(s).hidden = s !== id; }); }

  if (document.body.getAttribute('data-state') !== 'open' || !token) { show('expired'); return; }

  var wallets = [];
  var chosen = null;
  var current = null;   // the request on screen
  var countdown = null;
  var gone = false;
  // Each ask of a wallet; a newer one (another wallet chosen, a cancel) makes an older one's late answer void.
  var gen = 0;

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // ---- The wallets in this browser (EIP-6963, else a lone window.ethereum) ----

  function isProvider(p) { return !!p && typeof p.request === 'function'; }

  function discover() {
    return new Promise(function (resolve) {
      var found = [];
      var ids = {};
      function onAnnounce(event) {
        var d = event.detail || {};
        var info = d.info || {};
        if (!isProvider(d.provider) || typeof info.uuid !== 'string' || ids[info.uuid]) return;
        ids[info.uuid] = true;
        found.push({
          name: typeof info.name === 'string' ? info.name.slice(0, 40) : 'Wallet',
          icon: typeof info.icon === 'string' && /^data:image\/(svg\+xml|png|webp|jpeg)[;,]/.test(info.icon) && info.icon.length < 200000 ? info.icon : null,
          provider: d.provider,
        });
      }
      window.addEventListener('eip6963:announceProvider', onAnnounce);
      window.dispatchEvent(new Event('eip6963:requestProvider'));
      setTimeout(function () {
        window.removeEventListener('eip6963:announceProvider', onAnnounce);
        if (!found.length && isProvider(window.ethereum)) found.push({ name: 'Browser wallet', icon: null, provider: window.ethereum });
        resolve(found);
      }, 700);
    });
  }

  // The wallet to ask: the one chosen already, the only one, or the trader's pick. `again`: they asked to choose
  // again, so the list shows even for one. Resolves 'cancel' when they cancel from the list.
  function chooseWallet(again) {
    if (chosen && !again) return Promise.resolve(chosen);
    if (wallets.length === 1 && !again) { chosen = wallets[0]; return Promise.resolve(chosen); }
    if (!wallets.length) return Promise.resolve(null);
    return new Promise(function (resolve) {
      $('wallets-note').textContent = wallets.length === 1 ? 'The one wallet found in this browser:' : 'The wallets in this browser:';
      $('wallets-cancel').onclick = function () { resolve('cancel'); };
      var list = $('wallet-list');
      list.textContent = '';
      wallets.forEach(function (w) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'wallet';
        if (w.icon) { var img = document.createElement('img'); img.src = w.icon; img.alt = ''; b.appendChild(img); }
        var span = document.createElement('span');
        span.textContent = w.name;
        b.appendChild(span);
        b.addEventListener('click', function () { chosen = w; resolve(w); });
        list.appendChild(b);
      });
      show('wallets');
    });
  }

  // ---- What a request asks, in plain words, from its own data ----

  function chainNumber(hex) {
    try { return typeof BigInt === 'function' ? BigInt(hex).toString() : String(parseInt(hex, 16)); } catch (e) { return String(hex); }
  }

  function flatten(value, prefix, out, depth) {
    if (out.length >= 80) return;
    if (value !== null && typeof value === 'object' && depth < 5) {
      var keys = Object.keys(value);
      if (!keys.length) out.push([prefix, Array.isArray(value) ? '(none)' : '{}']);
      keys.forEach(function (k) { flatten(value[k], prefix ? prefix + '.' + k : k, out, depth + 1); });
      return;
    }
    out.push([prefix, typeof value === 'object' ? JSON.stringify(value) : String(value)]);
  }

  function decodeText(hex) {
    var clean = String(hex).replace(/^0x/, '');
    if (clean.length % 2) return null;
    var bytes = new Uint8Array(clean.length / 2);
    for (var i = 0; i < bytes.length; i++) bytes[i] = parseInt(clean.substr(i * 2, 2), 16);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (e) { return null; }
  }

  function describe(req) {
    var p = req.params || [];
    switch (req.method) {
      case 'eth_requestAccounts':
        return { title: 'Connect', what: 'The app asks to connect to your wallet. Choose the account to use in your wallet.', fields: [] };
      case 'eth_chainId':
        return { title: 'Reading the network', what: 'The app reads which network your wallet is on.', fields: [] };
      case 'wallet_switchEthereumChain':
        return { title: 'Switch network', what: 'The app asks your wallet to switch network.', fields: [['Network id', chainNumber(p[0].chainId)]] };
      case 'wallet_addEthereumChain': {
        var c = p[0];
        var f = [['Name', c.chainName], ['Network id', chainNumber(c.chainId)], ['RPC', (c.rpcUrls || []).join(', ')]];
        if (c.nativeCurrency && c.nativeCurrency.symbol) f.push(['Currency', String(c.nativeCurrency.symbol)]);
        return { title: 'Add a network', what: 'The app asks your wallet to add this network.', fields: f };
      }
      case 'eth_signTypedData_v4': {
        var data = JSON.parse(p[1]);
        var d = data.domain || {};
        var fields = [['Account', p[0]]];
        if (d.name != null) fields.push(['Domain', String(d.name)]);
        if (d.version != null) fields.push(['Version', String(d.version)]);
        if (d.chainId != null) fields.push(['Network id', typeof d.chainId === 'string' && /^0x/.test(d.chainId) ? chainNumber(d.chainId) : String(d.chainId)]);
        if (d.verifyingContract != null) fields.push(['Contract', String(d.verifyingContract)]);
        fields.push(['Type', String(data.primaryType)]);
        var msg = [];
        flatten(data.message, '', msg, 0);
        if (msg.length >= 80) msg.push(['...', 'More fields than shown here: your wallet shows all of them.']);
        return { title: 'Sign typed data', what: 'The app asks your wallet to sign this message (' + String(data.primaryType) + (d.name != null ? ', for ' + String(d.name) : '') + ').', fields: fields.concat(msg) };
      }
      case 'personal_sign': {
        var text = decodeText(p[0]);
        return { title: 'Sign a message', what: 'The app asks your wallet to sign this message.', fields: [['Account', p[1]], ['Message', text != null ? text : p[0]]] };
      }
      default:
        return { title: 'Request', what: '', fields: [] };
    }
  }

  function render(req, wallet) {
    var d = describe(req);
    $('req-wallet').textContent = 'Wallet: ' + wallet.name;
    $('req-title').textContent = d.title;
    $('req-what').textContent = d.what;
    var dl = $('req-fields');
    dl.textContent = '';
    d.fields.forEach(function (f) {
      var dt = document.createElement('dt'); dt.textContent = f[0];
      var dd = document.createElement('dd'); dd.textContent = f[1];
      dl.appendChild(dt); dl.appendChild(dd);
    });
    var ends = Date.now() + req.expiresInMs;
    clearInterval(countdown);
    var tick = function () {
      var s = Math.max(0, Math.round((ends - Date.now()) / 1000));
      $('req-expiry').textContent = s > 0 ? 'Expires in ' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') : 'Expired';
    };
    tick();
    countdown = setInterval(tick, 1000);
    $('approve').disabled = false;
    $('other').disabled = false;
    $('decline').disabled = false;
    show('request');
  }

  // ---- Talking to the app ----

  // Resolves true when the app took the answer.
  function post(body, keepalive) {
    return fetch('/wallet/answer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-BQ-Wallet': token },
      body: JSON.stringify(body),
      keepalive: !!keepalive,
      cache: 'no-store',
    }).then(function (r) { return r.ok; }, function () { return false; });
  }

  function errorOf(failure) {
    var code = failure && typeof failure.code === 'number' ? failure.code : -32603;
    var message = failure && typeof failure.message === 'string' ? failure.message : 'Your wallet refused the request.';
    return { code: code, message: message.slice(0, 300) };
  }

  function finish(req, body) {
    // A late answer for a request that has ended in the app must not cover the one now on screen.
    var onScreen = !current || current.id === req.id;
    if (onScreen) {
      clearInterval(countdown);
      current = null;
    }
    body.id = req.id;
    return post(body).then(function (taken) {
      if (!onScreen) return;
      $('idle-title').textContent = taken ? 'Done' : 'This request had already ended';
      $('idle-text').textContent = taken
        ? 'Go back to BackQuant Terminal. Keep this page open: the next request appears here.'
        : 'It ended in the app (it expired, or the app asked again on a new page). Go back to BackQuant Terminal and try again there.';
      show('idle');
    });
  }

  function ask(req, wallet) {
    var g = ++gen;
    return wallet.provider.request({ method: req.method, params: req.params }).then(
      function (result) { return g === gen ? finish(req, { result: result === undefined ? null : result }) : undefined; },
      function (failure) { return g === gen ? finish(req, { error: errorOf(failure) }) : undefined; }
    );
  }

  // Cancel: the request ends now, in the app too (a decline), whatever the wallet does later.
  function cancelRequest(req) {
    gen++;
    $('approve').disabled = true;
    $('other').disabled = true;
    $('decline').disabled = true;
    return finish(req, { error: { code: 4001, message: 'You cancelled it in your browser.' } });
  }

  // Another wallet for the same request: wallets found again (one may have just been unlocked or installed), the
  // trader picks, and the request is shown for that one. An answer from the wallet left behind is ignored.
  function useDifferentWallet(req) {
    gen++;
    chosen = null;
    $('idle-title').textContent = 'Looking for wallets';
    $('idle-text').textContent = 'Finding the wallets in this browser.';
    show('idle');
    return discover().then(function (found) {
      wallets = found;
      if (current && current.id === req.id) return handle(req, true);
      return undefined;
    });
  }

  function handle(req, again) {
    // A new request on screen: whatever the wallet answers for an older one is void.
    if (!current || current.id !== req.id) gen++;
    current = req;
    return chooseWallet(again).then(function (wallet) {
      if (!current || current.id !== req.id) return undefined;
      if (wallet === 'cancel') return cancelRequest(req);
      if (!wallet) {
        show('nowallet');
        return finish(req, { error: { code: 4900, message: 'No browser wallet was found in your default browser.' } }).then(function () { show('nowallet'); });
      }
      if (req.method === 'eth_chainId') return ask(req, wallet);
      render(req, wallet);
      $('approve').onclick = function () {
        $('approve').disabled = true;
        $('req-what').textContent = 'Approve or reject it in ' + wallet.name + '. Picked the wrong wallet, or closed it? Use a different wallet, or Cancel.';
        ask(req, wallet);
      };
      $('other').onclick = function () { useDifferentWallet(req); };
      $('decline').onclick = function () { cancelRequest(req); };
      return undefined;
    });
  }

  function poll() {
    var url = '/wallet/next' + (current ? '?have=' + encodeURIComponent(current.id) : '');
    return fetch(url, { headers: { 'X-BQ-Wallet': token }, cache: 'no-store' });
  }

  function loop(failures) {
    if (gone) return;
    poll().then(function (r) {
      if (r.status === 403) { gone = true; clearInterval(countdown); show('closed'); return undefined; }
      return r.json().then(function (j) {
        var req = j.request;
        if (req && (!current || current.id !== req.id)) {
          handle(req);
        } else if (!req && current) {
          // Answered or expired at the app's end.
          current = null;
          clearInterval(countdown);
          $('idle-title').textContent = 'Waiting for the app';
          $('idle-text').textContent = 'The last request ended in the app. New requests appear here.';
          show('idle');
        } else if (!req && !current && $('request').hidden && $('wallets').hidden && $('nowallet').hidden) {
          show('idle');
        }
        loop(0);
      });
    }).catch(function () {
      if (failures >= 5) { gone = true; show('closed'); return; }
      sleep(2000).then(function () { loop(failures + 1); });
    });
  }

  // Closing the page with a request on screen declines it at once (rather than after its expiry).
  window.addEventListener('pagehide', function () {
    if (current) post({ id: current.id, error: { code: 4001, message: 'You closed the wallet page in your browser.' } }, true);
  });

  show('idle');
  discover().then(function (found) { wallets = found; loop(0); });
})();
