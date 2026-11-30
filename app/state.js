// The app's small saved state (window bounds, Open at Login off, a skipped version): one JSON file in the app's
// data folder. Written to a temporary file and renamed into place, so a crash or a power cut mid-write leaves the
// last good file, never a half-written one (which read as {} and turned Open at Login back on).

const fs = require('node:fs');
const path = require('node:path');

function readState(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** Merge `patch` into the saved state. Returns false (and leaves the file as it was) when it cannot be written. */
function writeState(file, patch) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ ...readState(file), ...patch }));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* not there */ }
    console.error('[backquant] could not save state:', e.message);
    return false;
  }
}

module.exports = { readState, writeState };
