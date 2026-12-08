const test = require('node:test');
const assert = require('node:assert');
const { progressLine, updatedFrom } = require('./updateProgress');
const { compareVersions } = require('./update');

test('download progress reads as percent and megabytes', () => {
  assert.strictEqual(progressLine({ percent: 45.6, transferred: 98 * 1048576, total: 217 * 1048576 }), '45% (98 of 217 MB)');
  assert.strictEqual(progressLine({ transferred: 108.5 * 1048576, total: 217 * 1048576 }), '50% (109 of 217 MB)');
  assert.strictEqual(progressLine({ percent: 100, transferred: 217 * 1048576, total: 217 * 1048576 }), '100% (217 of 217 MB)');
  assert.strictEqual(progressLine({ percent: 140, transferred: 1, total: 2 * 1048576 }), '100% (0 of 2 MB)');
});

test('before the first bytes it says Starting', () => {
  assert.strictEqual(progressLine(null), 'Starting');
  assert.strictEqual(progressLine({ percent: 0, transferred: 0, total: 0 }), 'Starting');
});

test('the first start after an update knows the version it came from', () => {
  assert.strictEqual(updatedFrom('0.4.6', '0.4.7', compareVersions), '0.4.6');
  assert.strictEqual(updatedFrom('0.4.7', '0.4.7', compareVersions), null);
  assert.strictEqual(updatedFrom(undefined, '0.4.7', compareVersions), null);
  assert.strictEqual(updatedFrom('0.4.8', '0.4.7', compareVersions), null);
});
