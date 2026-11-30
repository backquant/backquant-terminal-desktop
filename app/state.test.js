const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readState, writeState } = require('./state');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bq-state-')), 'sub', 'state.json');

test('a missing or broken file reads as empty', () => {
  const file = tmpFile();
  assert.deepEqual(readState(file), {});
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"autostartOff": tr');
  assert.deepEqual(readState(file), {});
  fs.writeFileSync(file, '[1,2]');
  assert.deepEqual(readState(file), {});
});

test('patches merge, and no temporary file is left behind', () => {
  const file = tmpFile();
  assert.equal(writeState(file, { autostartOff: true }), true);
  assert.equal(writeState(file, { skippedVersion: '0.4.0' }), true);
  assert.deepEqual(readState(file), { autostartOff: true, skippedVersion: '0.4.0' });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
});

test('a write that fails keeps the last good file', () => {
  const file = tmpFile();
  writeState(file, { autostartOff: true });
  // A value JSON cannot write (a cycle) fails before anything is renamed into place.
  const cyclic = {};
  cyclic.self = cyclic;
  assert.equal(writeState(file, { bad: cyclic }), false);
  assert.deepEqual(readState(file), { autostartOff: true });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
});
