import test from 'node:test';
import assert from 'node:assert/strict';
import { missingAssets, withStaging } from './release-check.mjs';

test('a release needs the installers, the blockmap and latest.yml; a signed mac build its zip and latest-mac.yml too', () => {
  assert.deepEqual(missingAssets(['BackQuant-Terminal.dmg', 'BackQuant-Terminal-Setup.exe', 'BackQuant-Terminal-Setup.exe.blockmap', 'latest.yml']), []);
  assert.deepEqual(missingAssets(['BackQuant-Terminal.dmg', 'BackQuant-Terminal-Setup.exe']), ['BackQuant-Terminal-Setup.exe.blockmap', 'latest.yml']);
  assert.deepEqual(
    missingAssets(['BackQuant-Terminal.dmg', 'BackQuant-Terminal-Setup.exe', 'BackQuant-Terminal-Setup.exe.blockmap', 'latest.yml'], { macZip: true }),
    ['BackQuant-Terminal.zip', 'BackQuant-Terminal.zip.blockmap', 'latest-mac.yml'],
  );
});

test('a staged rollout is written once, replacing an earlier one', () => {
  const yml = 'version: 0.4.0\nfiles:\n  - url: BackQuant-Terminal-Setup.exe\npath: BackQuant-Terminal-Setup.exe\n';
  const once = withStaging(yml, 20);
  assert.match(once, /\nstagingPercentage: 20\n$/);
  const again = withStaging(once, 100);
  assert.equal((again.match(/stagingPercentage/g) || []).length, 1);
  assert.match(again, /stagingPercentage: 100\n$/);
  assert.throws(() => withStaging(yml, 0));
  assert.throws(() => withStaging(yml, 101));
  assert.throws(() => withStaging('not: yaml', 10));
});
