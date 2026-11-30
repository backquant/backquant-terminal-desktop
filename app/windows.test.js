const test = require('node:test');
const assert = require('node:assert/strict');
const { openKind } = require('./windows');

test('pop-out panels stay in the app', () => {
  assert.equal(openKind(''), 'popout');
  assert.equal(openKind('about:blank'), 'popout');
  assert.equal(openKind(undefined), 'popout');
});

test('terminal pages open as app windows', () => {
  assert.equal(openKind('https://trade.backquant.com/keys?intent=add&from=terminal'), 'app');
  assert.equal(openKind('https://trade.backquant.com/link'), 'app');
  assert.equal(openKind('https://terminal.backquant.com/pro?cmd=GEX'), 'app');
  assert.equal(openKind('https://terminal.backquant.com/chart?symbol=BTC'), 'app');
});

test('everything else goes to the browser', () => {
  for (const url of [
    'https://backquant.com/pricing',
    'https://www.backquant.com/documentation',
    'http://terminal.backquant.com/pro',
    'https://terminal.backquant.com:8443/pro',
    'https://user:pw@terminal.backquant.com/pro',
    'https://terminal.backquant.com.evil.example/pro',
    'https://evil.example/?u=https://terminal.backquant.com',
    'https://twitter.com/intent/tweet?text=x',
    'javascript:alert(1)',
    'not a url',
  ]) assert.equal(openKind(url), 'external', url);
});
