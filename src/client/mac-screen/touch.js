// What fingers on the phone mean for the Mac's screen. No page in it, so that it can be tested
// (test/mac-touch.test.mjs): it takes the points of the fingers and says what they do.
//
//   one finger   tap: press. Move: scroll what is under it. Rest, then move: drag. Rest, then
//                lift: the secondary click.
//   two fingers  spread or pinch: larger or smaller on the phone; move: another part of it.
//
// `on` gets: tap(p), menu(p), scroll(p, dx, dy), drag('start' | 'move' | 'end', p),
// view(center, factor, dx, dy), rest(p). A point is { x, y } in the page.

export const SLOP = 10; // how far a finger may stray and still tap
export const REST_MS = 450;
const TWICE_MS = 400;
const TWICE_NEAR = 30;

export function createTouch(on, { now = Date.now, later = setTimeout, never = clearTimeout } = {}) {
  let mode = 'none'; // none, one, rest, scroll, drag, two, over (until all fingers are up)
  let from = null;
  let last = null;
  let gap = 0;
  let timer = null;
  let tapped = null; // the last tap, for a second one that is meant for the same spot

  const middle = (ps) => ({ x: (ps[0].x + ps[1].x) / 2, y: (ps[0].y + ps[1].y) / 2 });
  const apart = (ps) => Math.max(1, Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y));
  const still = () => {
    never(timer);
    timer = null;
  };
  const two = (points) => {
    still();
    if (mode === 'drag') on.drag('end', last);
    mode = 'two';
    tapped = null; // the same spot of the page is another one of the picture now
    last = middle(points);
    gap = apart(points);
  };

  return {
    start(points) {
      if (points.length === 1 && mode === 'none') {
        mode = 'one';
        from = last = points[0];
        timer = later(() => {
          mode = 'rest';
          on.rest(from);
        }, REST_MS);
      } else if (points.length === 2 && mode !== 'over') two(points);
      else if (points.length > 2) {
        still();
        if (mode === 'drag') on.drag('end', last);
        mode = 'over';
      }
    },
    move(points) {
      if (mode === 'two' && points.length >= 2) {
        const at = middle(points);
        const wide = apart(points);
        on.view(last, wide / gap, at.x - last.x, at.y - last.y);
        last = at;
        gap = wide;
        return;
      }
      const p = points[0];
      if (!p || !from) return;
      const far = Math.hypot(p.x - from.x, p.y - from.y) > SLOP;
      if (mode === 'one' && far) {
        still();
        mode = 'scroll';
        tapped = null;
        last = p;
      } else if (mode === 'scroll') {
        on.scroll(from, p.x - last.x, p.y - last.y);
        last = p;
      } else if (mode === 'rest' && far) {
        mode = 'drag';
        on.drag('start', from);
        on.drag('move', p);
        last = p;
      } else if (mode === 'drag') {
        on.drag('move', p);
        last = p;
      }
    },
    // left: the fingers that are still down.
    end(left) {
      still();
      if (mode === 'one') {
        const again = tapped && now() - tapped.at < TWICE_MS && Math.hypot(from.x - tapped.p.x, from.y - tapped.p.y) < TWICE_NEAR;
        const p = again ? tapped.p : from;
        tapped = { p, at: now() };
        on.tap(p);
      } else if (mode === 'rest') on.menu(from);
      else if (mode === 'drag') on.drag('end', last);
      mode = left.length ? 'over' : 'none';
    },
    // Taken away by the phone (a call, a system gesture): nothing is pressed.
    cancel() {
      still();
      if (mode === 'drag') on.drag('end', last);
      mode = 'none';
    },
  };
}

// The part of the screen in sight: `box` is the window { w, h }, `pic` the picture as it lies in
// it when not enlarged { x, y, w, h }, `v` the view { z, x, y }. Never past an edge, and in the
// middle where the picture is smaller than the window.
export const MAX_ZOOM = 8;
export function keepIn(v, pic, box) {
  const z = Math.min(MAX_ZOOM, Math.max(1, v.z));
  const axis = (at, start, size, room) => {
    const big = size * z;
    if (big <= room) return (room - big) / 2 - start * z;
    return Math.min(0 - start * z, Math.max(room - (start + size) * z, at));
  };
  return { z, x: axis(v.x, pic.x, pic.w, box.w), y: axis(v.y, pic.y, pic.h, box.h) };
}

// Enlarged by `factor` around `center` (in the window), and moved.
export function moved(v, center, factor, dx, dy) {
  const z = Math.min(MAX_ZOOM, Math.max(1, v.z * factor));
  const f = z / v.z;
  return { z, x: center.x - (center.x - v.x) * f + dx, y: center.y - (center.y - v.y) * f + dy };
}
