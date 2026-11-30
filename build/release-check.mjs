// Release safety. A release is made as a draft (the release workflow), its files attached by the build jobs, then
// checked here before anyone publishes it:
//
//   node build/release-check.mjs check <tag> [--mac-zip]   the draft has every file the apps need, or it fails
//   node build/release-check.mjs stage <file> <percent>    write a staged rollout into latest.yml / latest-mac.yml
//
// Without latest.yml a release is invisible to the Windows app (it reads that file to update); a signed macOS build
// reads latest-mac.yml and its zip the same way.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const BASE_ASSETS = ['BackQuant-Terminal.dmg', 'BackQuant-Terminal-Setup.exe', 'BackQuant-Terminal-Setup.exe.blockmap', 'latest.yml'];
export const MAC_UPDATE_ASSETS = ['BackQuant-Terminal.zip', 'BackQuant-Terminal.zip.blockmap', 'latest-mac.yml'];

/** The files a release must carry, and which of them are missing from `names`. */
export function missingAssets(names, { macZip = false } = {}) {
  const have = new Set(names);
  const need = macZip ? [...BASE_ASSETS, ...MAC_UPDATE_ASSETS] : BASE_ASSETS;
  return need.filter((n) => !have.has(n));
}

/**
 * An update file with its staged rollout set to `percent` (1 to 100): electron-updater offers the update to that
 * share of installs (each install draws once, so raising it later reaches more of them).
 */
export function withStaging(yml, percent) {
  const n = Number(percent);
  if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error(`staging percent must be 1 to 100, not ${percent}`);
  const lines = String(yml).replace(/\s+$/, '').split('\n').filter((l) => !/^stagingPercentage:/.test(l));
  if (!lines.some((l) => /^version:/.test(l))) throw new Error('not an update file: no version line');
  return `${lines.join('\n')}\nstagingPercentage: ${n}\n`;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'check') {
    const tag = rest.find((a) => !a.startsWith('--'));
    if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('usage: check vX.Y.Z [--mac-zip]');
    const out = JSON.parse(execFileSync('gh', ['release', 'view', tag, '--json', 'assets,isDraft'], { encoding: 'utf8' }));
    const missing = missingAssets(out.assets.map((a) => a.name), { macZip: rest.includes('--mac-zip') });
    const empty = out.assets.filter((a) => !a.size).map((a) => a.name);
    if (missing.length || empty.length) {
      console.error(`${tag}: missing ${missing.join(', ') || '-'}; empty ${empty.join(', ') || '-'}`);
      process.exit(1);
    }
    console.log(`${tag}: every file is there${out.isDraft ? ' (still a draft: publish it when ready)' : ''}`);
    return;
  }
  if (cmd === 'stage') {
    const [file, percent] = rest;
    fs.writeFileSync(file, withStaging(fs.readFileSync(file, 'utf8'), percent));
    console.log(`${file}: stagingPercentage ${percent}`);
    return;
  }
  throw new Error('usage: check <tag> [--mac-zip] | stage <file> <percent>');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
