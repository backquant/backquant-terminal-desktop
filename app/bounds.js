// Where the main window opens: its saved size and place, unless that place is no longer on any screen (a monitor
// unplugged, a laptop closed, a display rearranged). Then it opens centred on the main screen, sized to fit.

// How much of the window's top strip must be on a screen for it to count as reachable (enough to grab and move it).
const MIN_VISIBLE_W = 120;
const MIN_VISIBLE_H = 40;

function overlap(a, b) {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return { w: Math.max(0, w), h: Math.max(0, h) };
}

/**
 * The bounds to open with. `saved` is { x, y, width, height } (any may be missing); `workAreas` are the attached
 * displays' work areas (the first is the main one); `fallback` is { width, height }. Returns { width, height } and,
 * only when the saved place is still reachable, { x, y }.
 */
function fitBounds(saved, workAreas, fallback) {
  const main = workAreas[0];
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);
  let width = num(saved?.width) ?? fallback.width;
  let height = num(saved?.height) ?? fallback.height;
  const x = num(saved?.x);
  const y = num(saved?.y);
  if (x != null && y != null) {
    const strip = { x, y, width, height: Math.min(height, MIN_VISIBLE_H) };
    const reachable = workAreas.some((area) => {
      const o = overlap(strip, area);
      return o.w >= Math.min(MIN_VISIBLE_W, width) && o.h >= Math.min(MIN_VISIBLE_H, height) && y >= area.y - 1;
    });
    if (reachable) return { x, y, width, height };
  }
  // Not reachable (or never saved): sized to fit the main screen, placed by the system (centred).
  if (main) {
    width = Math.min(width, main.width);
    height = Math.min(height, main.height);
  }
  return { width, height };
}

module.exports = { fitBounds, MIN_VISIBLE_W, MIN_VISIBLE_H };
