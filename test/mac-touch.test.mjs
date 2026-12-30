// What fingers on the phone mean for the Mac's screen (src/client/mac-screen/touch.js).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createTouch, keepIn, moved, MAX_ZOOM } from '../src/client/mac-screen/touch.js';

function hand() {
  const said = [];
  let clock = 0;
  let due = null;
  const on = Object.fromEntries(['tap', 'menu', 'scroll', 'drag', 'view', 'rest'].map((n) => [n, (...a) => said.push([n, ...a])]));
  const touch = createTouch(on, { now: () => clock, later: (f) => { due = f; return 1; }, never: () => { due = null; } });
  return { said, touch, wait: (ms) => { clock += ms; }, rest: () => { due?.(); due = null; }, names: () => said.map((s) => s[0]) };
}
const at = (x, y) => ({ x, y });

test('a finger: tap, scroll, and after a rest a drag or the secondary click', () => {
  let h = hand();
  h.touch.start([at(10, 10)]);
  h.touch.move([at(14, 12)]);
  h.touch.end([]);
  assert.deepEqual(h.said, [['tap', at(10, 10)]], 'a small stray is still a tap');
  h = hand();
  h.touch.start([at(10, 10)]);
  h.touch.move([at(10, 40)]);
  h.touch.move([at(10, 70)]);
  h.touch.end([]);
  assert.deepEqual(h.said, [['scroll', at(10, 10), 0, 30]]);
  h = hand();
  h.touch.start([at(10, 10)]);
  h.rest();
  h.touch.end([]);
  assert.deepEqual(h.names(), ['rest', 'menu']);
  h = hand();
  h.touch.start([at(10, 10)]);
  h.rest();
  h.touch.move([at(60, 10)]);
  h.touch.end([]);
  assert.deepEqual(h.said.slice(1), [['drag', 'start', at(10, 10)], ['drag', 'move', at(60, 10)], ['drag', 'end', at(60, 10)]]);
});

test('two fingers move the picture and press nothing, also when one stays', () => {
  const h = hand();
  h.touch.start([at(100, 100)]);
  h.touch.start([at(100, 100), at(200, 100)]);
  h.touch.move([at(50, 100), at(250, 100)]);
  h.touch.end([at(50, 100)]);
  h.touch.move([at(50, 200)]);
  h.touch.end([]);
  assert.deepEqual(h.said, [['view', at(150, 100), 2, 0, 0]]);
});

test('a second tap goes to the spot of the first, but not after the picture moved', () => {
  const h = hand();
  const tap = (p) => { h.touch.start([p]); h.touch.end([]); };
  tap(at(100, 100));
  h.wait(200);
  tap(at(112, 104));
  assert.deepEqual(h.said.at(-1), ['tap', at(100, 100)]);
  h.touch.start([at(0, 0)]);
  h.touch.start([at(0, 0), at(50, 0)]);
  h.touch.end([]);
  h.wait(100);
  tap(at(112, 104));
  assert.deepEqual(h.said.at(-1), ['tap', at(112, 104)]);
});

test('a drag that the phone takes away lets the button go', () => {
  const h = hand();
  h.touch.start([at(10, 10)]);
  h.rest();
  h.touch.move([at(60, 10)]);
  h.touch.cancel();
  assert.deepEqual(h.said.at(-1), ['drag', 'end', at(60, 10)]);
});

test('the view: around the fingers, within its limits, never past an edge', () => {
  const box = { w: 400, h: 600 };
  const pic = { x: 0, y: 170, w: 400, h: 260 };
  const spot = at(300, 300);
  const v = moved({ z: 1, x: 0, y: 0 }, spot, 2, 0, 0);
  assert.deepEqual([(spot.x - v.x) / v.z, (spot.y - v.y) / v.z], [300, 300], 'what is under the fingers stays there');
  assert.equal(moved(v, spot, 100, 0, 0).z, MAX_ZOOM);
  assert.deepEqual(keepIn({ z: 0.5, x: 50, y: 50 }, pic, box), { z: 1, x: 0, y: 0 });
  assert.equal(keepIn({ z: 2, x: 500, y: 0 }, pic, box).x, 0);
  assert.equal(keepIn({ z: 2, x: -5000, y: 0 }, pic, box).x, -400);
  assert.equal(keepIn({ z: 2, x: 0, y: 900 }, pic, box).y, 300 - 300 * 2, 'lower than the window: in the middle');
});
