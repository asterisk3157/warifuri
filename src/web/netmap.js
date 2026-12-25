// The layout of the home network's map (構成図), without the DOM, so that it can be tested in
// Node.
//
// The lines make a tree from the internet down. Where it fits, the tree is drawn wide: a row for
// each step away from the internet, each box over what hangs from it, so no two lines meet. Where
// it does not (a phone, a small window), it is drawn as an indented list of blocks, the line
// running down the left. What runs on a machine stands inside its frame, and a line to one of them
// is drawn to the frame. The lines that are no part of the tree (a loop, a tunnel) are led around
// the boxes (netroute.js).

import { U, elbow, labelAt, router } from './netroute.js';

// Every length is a multiple of U, for the lines to go between.
export const SIZES = { TILE: 112, TALL: 96, BLOCK: 208, HEAD: 48, CELL: 80, PAD: 8, GX: 16, GAP: 56, EDGE: 16, IN: 24 };
const { TILE, TALL, BLOCK, HEAD, CELL, PAD, GX, GAP, EDGE, IN } = SIZES;
const COLS = 4;
// Past this many lines the way around is not looked for, so that a big map is still drawn at once.
const ROUTED = 60;
const snap = (v) => Math.floor(v / U) * U;

// The tree: { trees: [id], kids: Map(id → [{ id, link }]), items: Map(id → [node]), rest: [link] }.
// Breadth first from the internet, over all lines but tunnels; what is not reached so starts a tree
// of its own.
function treeOf({ nodes, links }) {
  const top = nodes.filter((n) => !n.on);
  const boxOf = new Map(nodes.map((n) => [n.id, n.on ?? n.id]));
  const ends = links.map((l) => ({ ...l, kind: l.kind ?? 'wired', a: boxOf.get(l.from), b: boxOf.get(l.to) }))
    .filter((l) => l.a !== undefined && l.b !== undefined && l.a !== l.b);
  const kids = new Map(top.map((n) => [n.id, []]));
  const seen = new Set();
  const inTree = new Set();
  const grow = (roots) => {
    const queue = [...roots];
    for (const id of roots) seen.add(id);
    while (queue.length) {
      const id = queue.shift();
      for (const l of ends) {
        const other = l.a === id ? l.b : l.b === id ? l.a : null;
        if (other === null || seen.has(other) || l.kind === 'tunnel') continue;
        seen.add(other);
        inTree.add(l);
        kids.get(id).push({ id: other, link: l });
        queue.push(other);
      }
    }
  };
  const trees = top.filter((n) => n.kind === 'internet').map((n) => n.id);
  const main = trees.length;
  grow(trees);
  // The rest: what joins others first, so that it stands over them.
  const joins = ['router', 'switch', 'wifi'];
  for (const n of [...top.filter((x) => joins.includes(x.kind)), ...top]) {
    if (seen.has(n.id)) continue;
    trees.push(n.id);
    grow([n.id]);
  }
  return { trees, main, kids, items: new Map(top.map((n) => [n.id, nodes.filter((x) => x.on === n.id)])), rest: ends.filter((l) => !inTree.has(l)) };
}

// A box: a frame of so many columns when something runs on it, or else a tile (icon over name) or a
// row (icon beside name).
function shape(id, list, form, cols, room = BLOCK) {
  if (!list.length) return { id, w: form === 'tile' ? TILE : Math.min(BLOCK, room), h: form === 'tile' ? TALL : HEAD, items: [] };
  const c = Math.max(1, Math.min(cols, list.length));
  return {
    id, w: Math.max(c * CELL + PAD * 2, 176), h: HEAD + Math.ceil(list.length / c) * CELL + PAD,
    items: list.map((n, k) => ({ id: n.id, x: PAD + (k % c) * CELL, y: HEAD + Math.floor(k / c) * CELL })),
  };
}

const lineOf = (link, d, label = null) => ({ from: link.from, to: link.to, kind: link.kind, label: link.label ?? null, d, ...(label ?? {}) });

// The wide tree with frames of at most cols columns: { boxes, lines, width, height }.
function wideOf(tree, cols, avail) {
  const boxes = new Map([...tree.items].map(([id, list]) => [id, shape(id, list, 'tile', cols)]));
  // Wired ones left, wireless ones right, so that their lines need not cross.
  const kidsOf = (id) => [...tree.kids.get(id)].sort((a, b) => Number(a.link.kind === 'wireless') - Number(b.link.kind === 'wireless'));
  const spans = new Map();
  const span = (id) => {
    const below = kidsOf(id);
    const kids = below.reduce((sum, k) => sum + span(k.id), 0) + GX * Math.max(0, below.length - 1);
    spans.set(id, { all: Math.max(kids, boxes.get(id).w), kids });
    return spans.get(id).all;
  };
  const lines = [];
  const place = (root, left, top) => {
    const rows = [];
    const down = (id, x, depth) => {
      const b = boxes.get(id);
      const { all, kids } = spans.get(id);
      b.x = x + snap((all - b.w) / 2);
      (rows[depth] ??= []).push(b);
      let kx = x + snap((all - kids) / 2);
      for (const k of kidsOf(id)) {
        down(k.id, kx, depth + 1);
        kx += spans.get(k.id).all + GX;
      }
    };
    down(root, left, 0);
    let y = top;
    for (const row of rows) {
      const tall = Math.max(...row.map((b) => b.h));
      for (const b of row) {
        b.y = y;
        const x = b.x + b.w / 2;
        const below = kidsOf(b.id);
        const wireless = below.filter((k) => k.link.kind === 'wireless').map((k) => boxes.get(k.id));
        // Each kind leaves the box beside the other and runs across at a height of its own.
        const under = wireless.some((c) => c.x + c.w / 2 < x + U * 2);
        const both = wireless.length > 0 && wireless.length < below.length;
        for (const { id, link } of below) {
          const c = boxes.get(id);
          const cx = c.x + c.w / 2;
          const air = link.kind === 'wireless' && both;
          const px = air ? x + U * 2 : x;
          const across = y + tall + (air === under ? U * 3 : U * 2);
          const to = y + tall + GAP;
          lines.push(lineOf(link, px === cx ? `M${px} ${y + b.h}V${to}` : `M${px} ${y + b.h}V${across}H${cx}V${to}`, { lx: cx, ly: to - U * 2 }));
        }
      }
      y += tall + GAP;
    }
    return y - GAP;
  };
  let width = 0;
  let y = EDGE;
  let x = EDGE;
  let foot = EDGE;
  tree.trees.forEach((id, i) => {
    const w = span(id);
    if (i === tree.main || (x > EDGE && x + w + EDGE > avail)) {
      y = i === 0 ? EDGE : foot + GAP / 2 + U / 2;
      x = EDGE;
    }
    foot = Math.max(foot, place(id, x, y));
    x += w + GX;
    width = Math.max(width, x - GX + EDGE);
  });
  return { form: 'tile', boxes: [...boxes.values()], lines, width, height: foot + EDGE };
}

// The indented list, as wide as there is room.
function rowsOf(tree, avail) {
  const boxes = [];
  const lines = [];
  let y = EDGE;
  const put = (id, x, link) => {
    const room = snap(avail - EDGE - x);
    if (boxes.length) y += link?.label ? U * 3 : U * 2;
    const b = { ...shape(id, tree.items.get(id), 'row', Math.max(1, Math.min(COLS * 2, Math.floor((room - PAD * 2) / CELL))), room), x, y };
    boxes.push(b);
    y += b.h;
    // The wireless ones first: their line runs inside the wired one, and ends before it turns in.
    for (const k of [...tree.kids.get(id)].sort((p, q) => Number(q.link.kind === 'wireless') - Number(p.link.kind === 'wireless'))) {
      const c = put(k.id, x + IN, k.link);
      const down = x + (k.link.kind === 'wireless' ? U * 2 : U);
      lines.push(lineOf(k.link, `M${down} ${b.y + b.h}V${c.y + HEAD / 2}H${c.x}`, { lx: c.x + U / 2, ly: c.y - 10, start: true }));
    }
    return b;
  };
  for (const id of tree.trees) put(id, EDGE, null);
  return { form: 'row', boxes, lines, width: avail, height: y + EDGE };
}

// { form: 'tile' | 'row', boxes: [{ id, x, y, w, h, items: [{ id, x, y }] }],
//   lines: [{ from, to, kind, label, d, lx, ly, start? }], width, height }: an item's place is
// from the corner of its box; lx, ly is the middle of the label, or its left end with start.
// avail: the width there is. phone: the list, whatever fits.
export function layoutNetwork(map, { avail = 960, phone = false } = {}) {
  const room = snap(avail);
  const tree = treeOf(map);
  if (!tree.trees.length) return { form: 'tile', boxes: [], lines: [], width: 0, height: 0 };
  let out = null;
  for (let cols = COLS; !phone && cols >= 2; cols -= 1) {
    out = wideOf(tree, cols, room);
    if (out.width <= room) break;
    out = null;
  }
  out ??= rowsOf(tree, room);
  const box = new Map(out.boxes.map((b) => [b.id, b]));
  const way = router(out.boxes, out.width, out.height);
  const wide = (l) => l.label.length * 7 + 10;
  for (const l of out.lines) {
    way.mark(l.d);
    // And off its label.
    if (l.label) way.mark(`M${l.start ? l.lx : l.lx - wide(l) / 2} ${l.ly}H${l.start ? l.lx + wide(l) : l.lx + wide(l) / 2}`);
  }
  // The short ones first: they have the least choice.
  const long = (l) => Math.abs(box.get(l.a).x - box.get(l.b).x) + Math.abs(box.get(l.a).y - box.get(l.b).y);
  [...tree.rest].sort((p, q) => long(p) - long(q)).forEach((l, i) => {
    const d = (i < ROUTED ? way.route(box.get(l.a), box.get(l.b)) : null) ?? elbow(box.get(l.a), box.get(l.b));
    out.lines.push(lineOf(l, d));
  });
  // Their labels last, when it is known where every line runs.
  const taken = [...out.boxes];
  for (const l of out.lines) if (l.label && l.lx !== undefined) taken.push({ x: l.start ? l.lx : l.lx - wide(l) / 2, y: l.ly - 8, w: wide(l), h: 16 });
  for (const l of out.lines) {
    if (!l.label || l.lx !== undefined) continue;
    const { x, y, start } = labelAt(l.d, wide(l), taken, out.lines.filter((o) => o !== l).map((o) => o.d));
    Object.assign(l, { lx: x, ly: y }, start ? { start } : {});
    taken.push({ x: start ? x : x - wide(l) / 2, y: y - 8, w: wide(l), h: 16 });
  }
  return out;
}

// Whether each node runs, by its monitor name: { id: 'up' | 'down' | 'off' | 'unknown' }, only for the
// nodes that have one. down: it is stopped but should always run (off: it need not). detail: what the monitoring told (src/monitor/detail.mjs), or null. A guest
// is looked for by its name or number, on the machine its box is when that machine has a monitor
// name too; a machine the monitoring lists is up. What is not found is unknown, not down.
export function networkStates(nodes, detail) {
  const by = new Map(nodes.map((n) => [n.id, n]));
  const out = {};
  for (const n of nodes) {
    if (!n.monitor) continue;
    const host = by.get(n.on)?.monitor ?? null;
    const named = (detail?.guests ?? []).filter((g) => g.name === n.monitor || String(g.vmid ?? '') === n.monitor);
    const guest = n.on ? (host ? named.find((g) => g.host === host) : named[0]) : null;
    if (guest) out[n.id] = guest.up ? 'up' : guest.always ? 'down' : 'off';
    else out[n.id] = !n.on && (detail?.machines ?? []).some((m) => m.host === n.monitor) ? 'up' : 'unknown';
  }
  return out;
}

// What the monitoring sees and the map does not have: { machines: [host], guests: [{ host, name }] },
// by name. A guest counts as drawn when a node has its name or number as monitor, on its machine
// (or on one that says no monitor).
export function notDrawn(nodes, detail) {
  const by = new Map(nodes.map((n) => [n.id, n]));
  const drawn = (g) => nodes.some((n) => {
    if (n.monitor === undefined || (n.monitor !== g.name && n.monitor !== String(g.vmid ?? ''))) return false;
    const host = by.get(n.on)?.monitor;
    return host === undefined || host === g.host;
  });
  const name = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return {
    machines: (detail?.machines ?? []).map((m) => m.host).filter((h) => !nodes.some((n) => !n.on && n.monitor === h)).sort(name),
    guests: (detail?.guests ?? []).filter((g) => !drawn(g)).map((g) => ({ host: g.host, name: g.name })).sort((a, b) => name(a.host, b.host) || name(a.name, b.name)),
  };
}
