// The layout of the home network's map (構成図), without the DOM, so that it can be tested in
// Node.
//
// Rows come from the lines: what is nearest to the internet is at the top, and a box stands one
// row below the nearest box it is connected to. A tunnel (a VPN and the like) goes over the other
// lines, so it only decides the row of a box nothing else reaches. What runs on a machine is listed inside its
// box; a line to one of them is drawn to the box. Lines run down, across in the gap between two
// rows, and down again; a line that passes a row gets a gap of its own between the boxes there.

export const SIZES = { W: 160, HEAD: 54, ITEM: 26, PAD: 8, GX: 20, LANE: 12, GAP: 26, PASS: 16, EDGE: 12 };

// { boxes: [{ id, x, y, w, h, items: [{ id, y }] }], lines: [{ from, to, kind, label, d, lx, ly }],
//   width, height }: x and y are the top left corner, an item's y is from the top of its box, and
// lx, ly is where the label goes.
export function layoutNetwork({ nodes, links }, sizes = SIZES) {
  const { W, HEAD, ITEM, PAD, GX, LANE, GAP, PASS, EDGE } = sizes;
  const top = nodes.filter((n) => !n.on);
  const boxOf = new Map(nodes.map((n) => [n.id, n.on ?? n.id]));
  const items = new Map(top.map((n) => [n.id, nodes.filter((x) => x.on === n.id)]));
  const ends = links
    .map((l) => ({ ...l, a: boxOf.get(l.from), b: boxOf.get(l.to) }))
    .filter((l) => l.a !== undefined && l.b !== undefined && l.a !== l.b);

  // The rows, breadth first from the internet (or else from the first box). The boxes no line
  // reaches start again below the internet's row, each with what it is connected to.
  const row = new Map();
  const spread = (queue, usable) => {
    while (queue.length) {
      const id = queue.shift();
      for (const l of usable) {
        const other = l.a === id ? l.b : l.b === id ? l.a : null;
        if (other === null || row.has(other)) continue;
        row.set(other, row.get(id) + 1);
        queue.push(other);
      }
    }
  };
  const physical = ends.filter((l) => l.kind !== 'tunnel');
  const roots = top.filter((n) => n.kind === 'internet');
  for (const n of roots.length ? roots : top.slice(0, 1)) row.set(n.id, 0);
  spread([...row.keys()], physical);
  for (;;) {
    const left = top.filter((n) => !row.has(n.id));
    if (!left.length) break;
    const byTunnel = left.find((n) => ends.some((l) => (l.a === n.id && row.has(l.b)) || (l.b === n.id && row.has(l.a))));
    if (byTunnel) {
      const near = ends.flatMap((l) => (l.a === byTunnel.id ? [row.get(l.b)] : l.b === byTunnel.id ? [row.get(l.a)] : [])).filter((r) => r !== undefined);
      row.set(byTunnel.id, Math.min(...near) + 1);
      spread([byTunnel.id], physical);
    } else {
      row.set(left[0].id, 1);
      spread([left[0].id], physical);
    }
  }

  // The cells of each row: the boxes, and a narrow pass for each line that goes on further down.
  const rows = Array.from({ length: Math.max(-1, ...row.values()) + 1 }, () => []);
  const cells = new Map();
  const cell = (key, r, w, h) => {
    const c = { key, r, w, h, near: [] };
    cells.set(key, c);
    rows[r].push(c);
    return c;
  };
  for (const n of top) {
    const list = items.get(n.id);
    cell(n.id, row.get(n.id), W, HEAD + (list.length ? list.length * ITEM + PAD : 0));
  }
  const paths = ends.map((l, i) => {
    const [a, b] = row.get(l.a) <= row.get(l.b) ? [l.a, l.b] : [l.b, l.a];
    const path = [cells.get(a)];
    for (let r = row.get(a) + 1; r < row.get(b); r += 1) path.push(cell(`pass ${i} ${r}`, r, PASS, 0));
    path.push(cells.get(b));
    for (let k = 1; k < path.length; k += 1) {
      path[k].near.push(path[k - 1]);
      path[k - 1].near.push(path[k]);
    }
    return { link: l, path };
  });

  // The order inside a row: by where the cells it is connected to stand, from the top and back.
  const mean = (c, up) => {
    const xs = c.near.filter((o) => (up ? o.r < c.r : o.r > c.r)).map((o) => o.cx);
    return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : c.cx;
  };
  const place = () => {
    const wide = rows.map((cs) => cs.reduce((s, c) => s + c.w, 0) + GX * Math.max(0, cs.length - 1));
    const width = Math.max(0, ...wide);
    rows.forEach((cs, r) => {
      let x = (width - wide[r]) / 2;
      for (const c of cs) {
        c.x = x;
        c.cx = x + c.w / 2;
        x += c.w + GX;
      }
    });
    return width;
  };
  let inner = place();
  for (let round = 0; round < 3; round += 1) {
    for (const up of [true, false, true]) {
      for (const cs of up ? rows : [...rows].reverse()) {
        const at = new Map(cs.map((c) => [c, mean(c, up)]));
        cs.sort((p, q) => at.get(p) - at.get(q));
        inner = place();
      }
    }
  }

  // The gap below each row holds a lane for each box and kind of line that comes down from it, and
  // one for each line between two boxes of the row.
  const lanes = rows.map(() => new Map());
  const lane = (r, key) => {
    if (!lanes[r].has(key)) lanes[r].set(key, lanes[r].size);
    return lanes[r].get(key);
  };
  const drawn = paths.map(({ link, path }, i) => {
    if (path[0].r === path[1].r) return { link, path, across: lane(path[0].r, `across ${i}`) };
    return { link, path, lanes: path.slice(0, -1).map((c) => lane(c.r, `${link.kind ?? 'wired'} ${c.key}`)) };
  });
  const rowTop = [];
  let y = EDGE;
  rows.forEach((cs, r) => {
    rowTop.push(y);
    y += Math.max(...cs.map((c) => c.h)) + (lanes[r].size ? GAP * 2 + LANE * (lanes[r].size - 1) : r < rows.length - 1 ? GAP : 0);
  });
  const height = y + EDGE;
  const rowBottom = (r) => rowTop[r] + Math.max(...rows[r].map((c) => c.h));
  const laneY = (r, n) => rowBottom(r) + GAP / 2 + LANE * n;

  const lines = drawn.map(({ link, path, across, lanes: ls }) => {
    // The lines of one kind leave a box together, each kind beside the others, and so do the
    // lines across a row. From above, only a tunnel comes in beside the middle.
    const side = across !== undefined ? -28 : link.kind === 'tunnel' ? 28 : 0;
    const X = (c) => EDGE + c.cx + (c.w === PASS ? 0 : c === path[0] && link.kind === 'wireless' && !side ? 14 : side);
    const bottom = (c) => (c.w === PASS ? rowTop[c.r] : rowTop[c.r] + c.h);
    let d;
    let label;
    if (across !== undefined) {
      const [p, q] = path;
      const ly = laneY(p.r, across);
      d = `M${X(p)} ${bottom(p)}V${ly}H${X(q)}V${bottom(q)}`;
      label = [(X(p) + X(q)) / 2, ly];
    } else {
      d = `M${X(path[0])} ${bottom(path[0])}`;
      ls.forEach((n, k) => { d += `V${laneY(path[k].r, n)}H${X(path[k + 1])}V${rowTop[path[k + 1].r]}`; });
      const last = path.at(-1);
      label = [X(last), rowTop[last.r] - GAP / 2];
    }
    return { from: link.from, to: link.to, kind: link.kind ?? 'wired', label: link.label ?? null, d, lx: label[0], ly: label[1] };
  });
  const boxes = top.map((n) => {
    const c = cells.get(n.id);
    return { id: n.id, x: EDGE + c.x, y: rowTop[c.r], w: W, h: c.h, items: items.get(n.id).map((it, k) => ({ id: it.id, y: HEAD + k * ITEM })) };
  });
  return { boxes, lines, width: inner + EDGE * 2, height };
}

// The same map for a phone, from the top down without lines: { network, hosts, others }, each a
// list of { id, up: [{ id, kind, label }], items: [id] }. network: the internet and what joins the
// machines; hosts: the machines with something inside, and the servers; others: the rest. Each list
// is in the order of the rows above, and up is what the box is connected to on the way to the
// internet (a tunnel goes over the other lines, so it is left out).
const JOINS = ['internet', 'router', 'switch', 'wifi'];
export function stackNetwork(map) {
  const y = new Map(layoutNetwork(map).boxes.map((b) => [b.id, b.y]));
  const boxOf = new Map(map.nodes.map((n) => [n.id, n.on ?? n.id]));
  const out = { network: [], hosts: [], others: [] };
  for (const n of map.nodes.filter((x) => !x.on).sort((a, b) => y.get(a.id) - y.get(b.id))) {
    const items = map.nodes.filter((x) => x.on === n.id).map((x) => x.id);
    const up = map.links
      .filter((l) => l.kind !== 'tunnel' && (boxOf.get(l.from) === n.id || boxOf.get(l.to) === n.id))
      .map((l) => ({ id: boxOf.get(l.from) === n.id ? l.to : l.from, kind: l.kind ?? 'wired', label: l.label ?? null }))
      .filter((l) => y.get(boxOf.get(l.id)) < y.get(n.id));
    out[items.length || n.kind === 'server' ? 'hosts' : JOINS.includes(n.kind) ? 'network' : 'others'].push({ id: n.id, up, items });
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

// The form of one node (server-network.js): what is typed, and the change that saves it.
//
// A draft is { kind, name, on, address, note, monitor, lines: [{ other, kind, label }] }, each text as
// typed ('' for none); lines are the node's own, whichever end it is.
export function draftOf(map, id) {
  const n = map?.nodes.find((x) => x.id === id);
  const lines = (map?.links ?? []).filter((l) => l.from === id || l.to === id)
    .map((l) => ({ other: l.from === id ? l.to : l.from, kind: l.kind ?? 'wired', label: l.label ?? '' }));
  return { kind: n?.kind ?? 'device', name: n?.name ?? '', on: n?.on ?? '', address: n?.address ?? '', note: n?.note ?? '', monitor: n?.monitor ?? '', lines: n ? lines : [] };
}

// An id for a new node: its name when that can be one, or else its kind, numbered when it is taken.
export function newId(name, kind, nodes) {
  const taken = new Set(nodes.map((n) => n.id));
  const base = name.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 28).replace(/^-+|-+$/g, '') || kind;
  if (!taken.has(base)) return base;
  for (let i = 2; ; i += 1) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

// { change } for the ledger (changeNetwork), with only what differs; change is null when nothing
// does. Or { problems }. id: null for a new node.
export function changeOf(map, id, draft) {
  const before = draftOf(map, id);
  const text = (v) => v.trim();
  const problems = [];
  if (!text(draft.name)) problems.push('名前を入力してください');
  const lines = draft.lines.filter((l) => l.other);
  const key = (l) => `${l.other} ${l.kind}`;
  if (new Set(lines.map(key)).size < lines.length) problems.push('同じ接続先と種類の組み合わせが2つあります');
  if (problems.length) return { problems };
  const self = id ?? newId(draft.name, draft.kind, map?.nodes ?? []);
  const fields = {};
  for (const k of ['kind', 'name', 'on', 'address', 'note', 'monitor']) {
    if (id === null ? text(draft[k]) : text(draft[k]) !== before[k]) fields[k] = text(draft[k]) || null;
  }
  const was = new Map(before.lines.map((l) => [key(l), l]));
  const kept = new Set(lines.map(key));
  const change = {
    remove_links: before.lines.filter((l) => !kept.has(key(l))).map((l) => ({ from: self, to: l.other, kind: l.kind })),
    set_nodes: Object.keys(fields).length ? [{ id: self, ...fields }] : [],
    set_links: lines.filter((l) => was.get(key(l))?.label !== text(l.label)).map((l) => ({ from: self, to: l.other, kind: l.kind, label: text(l.label) || null })),
  };
  const used = Object.fromEntries(Object.entries(change).filter(([, v]) => v.length));
  return { id: self, change: Object.keys(used).length ? used : null };
}
