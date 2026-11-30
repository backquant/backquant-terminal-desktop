const test = require('node:test');
const assert = require('node:assert/strict');
const { leaveQuestion } = require('./leave');

test('each reason asks in its own words, the go-ahead first', () => {
  assert.deepEqual(leaveQuestion('quit').buttons, ['Quit Anyway', 'Cancel']);
  assert.deepEqual(leaveQuestion('update').buttons, ['Install and Restart', 'Later']);
  assert.deepEqual(leaveQuestion('reload').buttons, ['Leave Anyway', 'Cancel']);
  assert.deepEqual(leaveQuestion(null).buttons, ['Leave Anyway', 'Cancel']);
  assert.match(leaveQuestion('quit').detail, /Quitting stops it/);
  assert.match(leaveQuestion('update').detail, /next time you quit/);
});

test('no em dashes in what the trader reads', () => {
  for (const r of ['quit', 'update', 'reload']) {
    const q = leaveQuestion(r);
    assert.ok(!/—/.test(q.message + q.detail + q.buttons.join('')), r);
  }
});
