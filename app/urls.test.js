const test = require('node:test');
const assert = require('node:assert');
const { allowedInApp, isOAuthAuthorize, rewriteRedirect, LOOPBACK_CALLBACK } = require('./urls');

test('oauth authorize is detected and rewritten', () => {
  const u =
    'https://auth.backquant.com/auth/v1/authorize?provider=google' +
    '&redirect_to=https%3A%2F%2Fterminal.backquant.com%2Fauth%2Fredirect' +
    '&code_challenge=abc&code_challenge_method=s256';
  assert.ok(isOAuthAuthorize(u));
  const { browserUrl, original } = rewriteRedirect(u, 'N0NCE_abc-123');
  assert.strictEqual(original, 'https://terminal.backquant.com/auth/redirect');
  const q = new URL(browserUrl).searchParams;
  assert.strictEqual(q.get('redirect_to'), `${LOOPBACK_CALLBACK}?s=N0NCE_abc-123`);
  assert.strictEqual(q.get('code_challenge'), 'abc');
  assert.strictEqual(q.get('provider'), 'google');
});

test('every provider goes through the browser', () => {
  for (const p of ['google', 'github', 'discord']) {
    assert.ok(isOAuthAuthorize(`https://auth.backquant.com/auth/v1/authorize?provider=${p}`), p);
  }
  assert.ok(!isOAuthAuthorize('https://auth.backquant.com/auth/v1/token?grant_type=pkce'));
  // Only our auth host, over https: another host's authorize path is not rewritten.
  assert.ok(!isOAuthAuthorize('https://evil.example/auth/v1/authorize?provider=google'));
  assert.ok(!isOAuthAuthorize('http://auth.backquant.com/auth/v1/authorize?provider=google'));
  assert.ok(!isOAuthAuthorize('https://auth.backquant.com.evil.example/auth/v1/authorize?provider=google'));
});

test('in-app hosts', () => {
  for (const ok of [
    'https://terminal.backquant.com/pro',
    'https://backquant.com/checkout',
    'https://www.backquant.com/pricing',
    'https://checkout.stripe.com/x',
    'https://billing.stripe.com/p/session',
    'https://github.com/login/oauth/authorize',
    'https://discord.com/oauth2/authorize',
    'https://nowpayments.io/payment',
    'file:///Applications/x/index.html',
    'about:blank',
  ]) {
    assert.ok(allowedInApp(ok), ok);
  }
  for (const ext of [
    'https://x.com/intent/tweet',
    'https://notbackquant.com/',
    'https://backquant.com.evil.io/',
    'https://accounts.google.com/o/oauth2/v2/auth',
  ]) {
    assert.ok(!allowedInApp(ext), ext);
  }
});

const { externalAllowed } = require('./urls');

test('a link of another app never runs: only the web, mail and Telegram go to the system', () => {
  for (const url of ['https://t.me/BackQuantBot?start=x', 'http://example.com', 'mailto:support@example.com', 'tg://resolve?domain=BackQuantBot']) {
    assert.equal(externalAllowed(url), true, url);
  }
  for (const url of ['ms-msdt:/id PCWDiagnostic', 'search-ms:query=x', 'file:///etc/passwd', 'javascript:alert(1)', 'vscode://x', 'not a url']) {
    assert.equal(externalAllowed(url), false, url);
  }
});

test('the terminal window is never replaced by a tg:// or another app\'s link; its own blank and start pages stay', () => {
  assert.equal(allowedInApp('tg://resolve?domain=BackQuantBot'), false);
  assert.equal(allowedInApp('mailto:support@example.com'), false);
  assert.equal(allowedInApp('ms-msdt:/id x'), false);
  for (const url of ['about:blank', 'blob:https://terminal.backquant.com/1234', 'file:///Applications/x/index.html']) {
    assert.equal(allowedInApp(url), true, url);
  }
  assert.equal(allowedInApp('https://t.me/BackQuantBot'), false);
});
