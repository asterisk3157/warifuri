// Lines around boxes, for the map of the home network (netmap.js): each line leaves one box, turns
// only at right angles, keeps off every box, and keeps off the lines drawn before it as far as it
// can. No DOM, so that it can be tested in Node. Everything stands on a grid of U pixels.

export const U = 8;

// What a line pays, in steps of the grid: a turn, a step along another line, crossing one.
const TURN = 3;
const ALONG = 40;
const ACROSS = 10;
const HORIZONTAL = 1;
const VERTICAL = 2;

function heap() {
  const items = [];
  const swap = (i, j) => { [items[i], items[j]] = [items[j], items[i]]; };
  return {
    get size() { return items.length; },
    push(cost, value) {
      items.push([cost, value]);
      for (let i = items.length - 1; i > 0;) {
        const up = (i - 1) >> 1;
        if (items[up][0] <= items[i][0]) break;
        swap(i, up);
        i = up;
      }
    },
    pop() {
      const top = items[0];
      const last = items.pop();
      if (items.length) {
        items[0] = last;
        for (let i = 0; ;) {
          let least = i;
          for (const k of [2 * i + 1, 2 * i + 2]) if (k < items.length && items[k][0] < items[least][0]) least = k;
          if (least === i) break;
          swap(i, least);
          i = least;
        }
      }
      return top;
    },
  };
}

// The points of a path of M, V and H.
export function pointsOf(d) {
  let x = 0;
  let y = 0;
  return [...d.matchAll(/([MVH])([-\d.]+)(?: ([-\d.]+))?/g)].map(([, c, a, b]) => {
    if (c === 'M') [x, y] = [Number(a), Number(b)];
    else if (c === 'V') y = Number(a);
    else x = Number(a);
    return [x, y];
  });
}

const pathOf = (points) => points.map(([x, y], i) => (i === 0 ? `M${x} ${y}` : x === points[i - 1][0] ? `V${y}` : `H${x}`)).join('');

// The plainest line between two boxes, whatever stands between them: while a box is being moved,
// and when there is no way around.
export function elbow(a, b) {
  const [p, q] = a.y <= b.y ? [a, b] : [b, a];
  const px = p.x + p.w / 2;
  const qx = q.x + q.w / 2;
  if (q.y >= p.y + p.h) return `M${px} ${p.y + p.h}V${(p.y + p.h + q.y) / 2}H${qx}V${q.y}`;
  const [l, r] = p.x <= q.x ? [p, q] : [q, p];
  return `M${l.x + l.w} ${l.y + l.h / 2}H${(l.x + l.w + r.x) / 2}V${r.y + r.h / 2}H${r.x}`;
}

// Where a label goes on a line: { x, y } its middle, or its left end with start. On the line or
// beside it, at the place that covers the fewest boxes, other lines and labels; among those the
// nearest to the middle of a long part. taken: [{ x, y, w, h }], lines: the paths of the others.
export function labelAt(d, width, taken = [], lines = []) {
  const HIGH = 16;
  const parts = (path) => pointsOf(path).flatMap(([x, y], i, ps) => (i === 0 ? []
    : [{ x: Math.min(x, ps[i - 1][0]), y: Math.min(y, ps[i - 1][1]), w: Math.abs(x - ps[i - 1][0]), h: Math.abs(y - ps[i - 1][1]) }]));
  const others = lines.flatMap(parts);
  const own = parts(d);
  const over = (r, list) => list.filter((o) => r.x < o.x + o.w + 1 && o.x < r.x + r.w + 1 && r.y < o.y + o.h + 1 && o.y < r.y + r.h + 1).length;
  let best = null;
  for (const p of own) {
    const level = p.h === 0;
    const long = p.w + p.h;
    for (const k of [long / 2, ...Array.from({ length: Math.floor(long / U) + 1 }, (_, i) => i * U)]) {
      const x = level ? p.x + k : p.x;
      const y = level ? p.y : p.y + k;
      const off = Math.abs(k - long / 2) / 100 - Math.min(long, 400) / 400;
      const at = [{ x, y, left: x - width / 2, cost: long < (level ? width : HIGH) ? 4 : 0 }];
      if (!level) at.push({ x: x + 6, y, left: x + 6, start: true, cost: 6 }, { x: x - 6 - width, y, left: x - 6 - width, start: true, cost: 7 });
      for (const { left, cost, ...spot } of at) {
        const r = { x: left, y: y - HIGH / 2, w: width, h: HIGH };
        const score = cost + off + 100 * over(r, taken) + 40 * over(r, others) + (left < 0 ? 100 : 0) + (spot.start ? 10 * over(r, own) : 0);
        if (!best || score < best.score) best = { score, spot };
      }
    }
  }
  return best?.spot ?? { x: 0, y: 0 };
}

// A router over the boxes. mark(d): a line drawn elsewhere, to keep off. route(a, b): the path
// between two of the boxes, or null when there is none.
export function router(boxes, width, height) {
  const W = Math.floor(width / U) + 1;
  const H = Math.floor(height / U) + 1;
  const blocked = new Uint8Array(W * H);
  const used = new Uint8Array(W * H);
  for (const b of boxes) {
    for (let y = Math.max(0, b.y / U); y <= Math.min(H - 1, (b.y + b.h) / U); y += 1) {
      for (let x = Math.max(0, b.x / U); x <= Math.min(W - 1, (b.x + b.w) / U); x += 1) blocked[y * W + x] = 1;
    }
  }
  const mark = (d) => {
    const ps = pointsOf(d).map(([x, y]) => [Math.round(x / U), Math.round(y / U)]);
    for (let i = 1; i < ps.length; i += 1) {
      const [[x1, y1], [x2, y2]] = [ps[i - 1], ps[i]];
      const way = y1 === y2 ? HORIZONTAL : VERTICAL;
      for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y += 1) {
        for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x += 1) if (x >= 0 && y >= 0 && x < W && y < H) used[y * W + x] |= way;
      }
    }
  };

  // The places next to a box where a line can leave it, the middle of a side first:
  // [{ at, way, cost, x, y }], x and y being where it touches the box.
  const ports = (b) => {
    const out = [];
    const add = (x, y, gx, gy, way, off) => {
      if (gx < 0 || gy < 0 || gx >= W || gy >= H || blocked[gy * W + gx]) return;
      out.push({ at: gy * W + gx, way, cost: off / 2 + (used[gy * W + gx] ? ALONG : 0), x, y });
    };
    for (let x = b.x / U + 1; x < (b.x + b.w) / U; x += 1) {
      const off = Math.abs(x * U - b.x - b.w / 2) / U;
      add(x * U, b.y, x, b.y / U - 1, VERTICAL, off);
      add(x * U, b.y + b.h, x, (b.y + b.h) / U + 1, VERTICAL, off);
    }
    for (let y = b.y / U + 1; y < (b.y + b.h) / U; y += 1) {
      const off = Math.abs(y * U - b.y - b.h / 2) / U;
      add(b.x, y * U, b.x / U - 1, y, HORIZONTAL, off);
      add(b.x + b.w, y * U, (b.x + b.w) / U + 1, y, HORIZONTAL, off);
    }
    return out;
  };

  function route(a, b) {
    const starts = ports(a);
    const ends = new Map();
    for (const p of ports(b)) if (!ends.has(p.at) || ends.get(p.at).cost > p.cost) ends.set(p.at, p);
    const far = (at) => {
      const x = (at % W) * U;
      const y = Math.floor(at / W) * U;
      return (Math.max(b.x - x, 0, x - b.x - b.w) + Math.max(b.y - y, 0, y - b.y - b.h)) / U;
    };
    // A state is a place and the way it was reached; END is past every one of them.
    const END = W * H * 2;
    const cost = new Float64Array(END + 1).fill(Infinity);
    const from = new Int32Array(END + 1).fill(-1);
    const first = new Map();
    const open = heap();
    const reach = (state, c, prev, guess) => {
      if (c >= cost[state]) return false;
      cost[state] = c;
      from[state] = prev;
      open.push(c + guess, state);
      return true;
    };
    for (const p of starts) {
      const state = p.at * 2 + (p.way === VERTICAL ? 1 : 0);
      if (reach(state, p.cost, -1, far(p.at))) first.set(state, p);
    }
    const done = new Uint8Array(END + 1);
    while (open.size) {
      const [, state] = open.pop();
      if (state === END) break;
      if (done[state]) continue;
      done[state] = 1;
      const at = state >> 1;
      const way = state & 1 ? VERTICAL : HORIZONTAL;
      const end = ends.get(at);
      if (end) reach(END, cost[state] + end.cost + (end.way === way ? 0 : TURN), state, 0);
      const x = at % W;
      for (const [step, next, ok] of [[1, HORIZONTAL, x < W - 1], [-1, HORIZONTAL, x > 0], [W, VERTICAL, at + W < W * H], [-W, VERTICAL, at >= W]]) {
        const to = at + step;
        if (!ok || blocked[to]) continue;
        const c = cost[state] + 1 + (next === way ? 0 : TURN) + (used[to] & next ? ALONG : used[to] ? ACROSS : 0);
        reach(to * 2 + (next === VERTICAL ? 1 : 0), c, state, far(to));
      }
    }
    if (from[END] < 0) return null;
    const states = [];
    for (let st = from[END]; st >= 0; st = from[st]) states.push(st);
    states.reverse();
    const start = first.get(states[0]);
    const end = ends.get(states.at(-1) >> 1);
    const all = [[start.x, start.y], ...states.map((st) => [((st >> 1) % W) * U, Math.floor((st >> 1) / W) * U]), [end.x, end.y]];
    // Only the corners.
    const points = all.filter((p, i) => i === 0 || i === all.length - 1
      || !((all[i - 1][0] === p[0] && p[0] === all[i + 1][0]) || (all[i - 1][1] === p[1] && p[1] === all[i + 1][1])));
    const d = pathOf(points);
    mark(d);
    return d;
  }
  return { mark, route };
}
