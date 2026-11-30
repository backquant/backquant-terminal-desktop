const test = require('node:test');
const assert = require('node:assert/strict');
const { barDelayMs, barText } = require('./walletBar');

test('the bar says what is waiting, in plain words', () => {
  assert.equal(barText(null), null);
  assert.match(barText({ method: 'eth_requestAccounts', opening: true, pageOpen: false }), /Opening the BackQuant page/);
  assert.match(barText({ method: 'personal_sign', opening: false, pageOpen: true }), /^Waiting for your browser wallet/);
  assert.match(barText({ method: 'personal_sign', opening: false, pageOpen: false }), /not open/);
  for (const s of [{ opening: true }, { pageOpen: true }, { pageOpen: false }]) assert.ok(!/—/.test(barText(s)));
});

test('a quick read of the network never flashes it', () => {
  assert.equal(barDelayMs({ method: 'eth_chainId', pageOpen: true }), 1500);
  assert.equal(barDelayMs({ method: 'eth_requestAccounts', pageOpen: true }), 300);
  assert.equal(barDelayMs({ method: 'eth_chainId', pageOpen: false }), 300);
});
