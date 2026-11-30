const test = require('node:test');
const assert = require('node:assert');
const { compareVersions, newerRelease, fetchLatest, RELEASES_PAGE } = require('./update');

test('compares dotted versions numerically', () => {
  assert.strictEqual(compareVersions('0.3.10', '0.3.9'), 1);
  assert.strictEqual(compareVersions('v0.4.0', '0.3.9'), 1);
  assert.strictEqual(compareVersions('0.3.0', '0.3.0'), 0);
  assert.strictEqual(compareVersions('0.3', '0.3.1'), -1);
});

test('offers only a newer, published release, preferring the dmg', () => {
  const rel = {
    tag_name: 'v0.4.0',
    html_url: 'https://github.com/backquant/backquant-terminal-desktop/releases/tag/v0.4.0',
    body: 'Faster charts',
    assets: [
      { name: 'BackQuant-Terminal-0.4.0-universal.dmg.blockmap', browser_download_url: 'x.blockmap' },
      { name: 'BackQuant-Terminal-0.4.0-universal.dmg', browser_download_url: 'x.dmg' },
    ],
  };
  assert.deepStrictEqual(newerRelease(rel, '0.3.0'), { version: '0.4.0', url: 'x.dmg', notes: 'Faster charts' });
  assert.strictEqual(newerRelease(rel, '0.4.0'), null);
  assert.strictEqual(newerRelease({ ...rel, draft: true }, '0.3.0'), null);
  assert.strictEqual(newerRelease({ ...rel, prerelease: true }, '0.3.0'), null);
  assert.strictEqual(newerRelease({ ...rel, assets: [], html_url: undefined }, '0.3.0').url, RELEASES_PAGE);
  assert.strictEqual(newerRelease(null, '0.3.0'), null);
});

test('Windows gets the .exe installer, macOS the .dmg', () => {
  const rel = {
    tag_name: 'v0.4.0',
    html_url: 'page',
    assets: [
      { name: 'BackQuant-Terminal.dmg', browser_download_url: 'mac.dmg' },
      { name: 'BackQuant-Terminal-Setup.exe', browser_download_url: 'win.exe' },
      { name: 'BackQuant-Terminal-Setup.exe.blockmap', browser_download_url: 'win.blockmap' },
    ],
  };
  assert.strictEqual(newerRelease(rel, '0.3.0', 'win32').url, 'win.exe');
  assert.strictEqual(newerRelease(rel, '0.3.0', 'darwin').url, 'mac.dmg');
  assert.strictEqual(newerRelease({ ...rel, assets: [rel.assets[0]] }, '0.3.0', 'win32').url, 'page');
});

test('a failed check throws instead of reporting up to date', async () => {
  await assert.rejects(fetchLatest(async () => ({ ok: false, status: 404 })), /HTTP 404/);
});

test('release notes become plain text', () => {
  const { plainNotes } = require('./update');
  assert.strictEqual(
    plainNotes('<h2>New</h2><ul><li>Reloads after a crash</li><li>Updates &amp; restarts</li></ul><p>a &lt;b&gt;</p>'),
    'New\n- Reloads after a crash\n- Updates & restarts\na <b>',
  );
  assert.strictEqual(plainNotes([{ version: '0.3.5', note: '<p>One</p>' }, { version: '0.3.4', note: 'Two' }]), 'One\n\nTwo');
  assert.strictEqual(plainNotes(null), '');
  assert.strictEqual(plainNotes('**Plain** markdown'), '**Plain** markdown');
});

const { policyVerdict } = require('./update');

test('release policy: a listed version or one below the minimum is withdrawn', () => {
  assert.equal(policyVerdict({ blocked: [], minimum: '0.0.0' }, '0.4.0'), null);
  assert.ok(policyVerdict({ blocked: ['0.4.0'] }, '0.4.0'));
  assert.ok(policyVerdict({ blocked: ['v0.4.0'] }, '0.4.0'));
  assert.ok(policyVerdict({ minimum: '0.4.1' }, '0.4.0'));
  assert.equal(policyVerdict({ minimum: '0.4.0' }, '0.4.0'), null);
  assert.equal(policyVerdict({ blocked: ['0.4.0'], message: 'Install 0.4.1: it fixes sign-in.' }, '0.4.0').message, 'Install 0.4.1: it fixes sign-in.');
});

test('release policy: missing or malformed withdraws nothing', () => {
  for (const p of [null, undefined, 'x', [], { blocked: 'all' }, { minimum: 'latest' }, { minimum: 5 }]) assert.equal(policyVerdict(p, '0.4.0'), null, JSON.stringify(p));
});
