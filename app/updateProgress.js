// What the update window and the after-update notice say: plain numbers, no guesswork.

const MB = 1024 * 1024;

/** "45% (98 of 217 MB)" from electron-updater's download-progress; "Starting" before the first bytes. */
function progressLine(p) {
  if (!p || !Number.isFinite(p.total) || p.total <= 0) return 'Starting';
  const pct = Math.max(0, Math.min(100, Math.floor(Number.isFinite(p.percent) ? p.percent : (100 * (p.transferred || 0)) / p.total)));
  return `${pct}% (${Math.round((p.transferred || 0) / MB)} of ${Math.round(p.total / MB)} MB)`;
}

/** The version this app was updated from, when this start is the first since an update; else null. */
function updatedFrom(lastVersion, currentVersion, compareVersions) {
  if (!lastVersion || lastVersion === currentVersion) return null;
  return compareVersions(currentVersion, lastVersion) > 0 ? lastVersion : null;
}

module.exports = { progressLine, updatedFrom };
