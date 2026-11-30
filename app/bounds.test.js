const test = require('node:test');
const assert = require('node:assert/strict');
const { fitBounds } = require('./bounds');

const laptop = { x: 0, y: 25, width: 1512, height: 920 };
const right = { x: 1512, y: 0, width: 2560, height: 1415 };
const fallback = { width: 1440, height: 900 };

test('the saved place is kept while it is on a screen', () => {
  assert.deepEqual(fitBounds({ x: 1600, y: 40, width: 2000, height: 1200 }, [laptop, right], fallback), { x: 1600, y: 40, width: 2000, height: 1200 });
  assert.deepEqual(fitBounds({ x: 10, y: 30, width: 1400, height: 880 }, [laptop], fallback), { x: 10, y: 30, width: 1400, height: 880 });
});

test('a place on a monitor that is gone opens centred on the main screen, sized to fit it', () => {
  assert.deepEqual(fitBounds({ x: 1600, y: 40, width: 2000, height: 1200 }, [laptop], fallback), { width: 1512, height: 920 });
});

test('a title bar above the top of every screen is not reachable', () => {
  assert.deepEqual(fitBounds({ x: 100, y: -300, width: 1200, height: 800 }, [laptop], fallback), { width: 1200, height: 800 });
});

test('a window mostly off the side but with its title strip reachable stays', () => {
  assert.deepEqual(fitBounds({ x: 1300, y: 100, width: 1200, height: 800 }, [laptop], fallback), { x: 1300, y: 100, width: 1200, height: 800 });
});

test('nothing saved, or junk saved: the default size', () => {
  assert.deepEqual(fitBounds(undefined, [laptop], fallback), { width: 1440, height: 900 });
  assert.deepEqual(fitBounds({ x: 'a', y: null, width: NaN }, [laptop], fallback), { width: 1440, height: 900 });
});
