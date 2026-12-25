// 構成図: the map of the home network (src/ledger/network.mjs), its layout and the marks of what
// runs (src/web/netmap.js), and the network tool that reads and changes it; the
// Web screen only reads it. Every name and address here is made up.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openLedger, LedgerError } from '../src/ledger/ledger.mjs';
import { readNetwork, writeNetwork, changeNetwork, checkNetwork } from '../src/ledger/network.mjs';
import { layoutNetwork, networkStates, notDrawn } from '../src/web/netmap.js';
import { elbow, labelAt, pointsOf } from '../src/web/netroute.js';
import { createServer } from '../src/server/mcp.mjs';

const AGENT = { actor: 'device-key', device: 'laptop' };
const HOME = {
  nodes: [
    { id: 'net', name: 'インターネット', kind: 'internet' },
    { id: 'router', name: 'ルーター', kind: 'router', address: '192.0.2.1' },
    { id: 'hub', name: 'スイッチ', kind: 'switch' },
    { id: 'box-a', name: 'box-a', kind: 'server', address: '192.0.2.10', monitor: 'box-a' },
    { id: 'photos', name: 'photos', kind: 'vm', on: 'box-a', monitor: 'photos' },
    { id: 'game', name: 'game', kind: 'container', on: 'box-a', monitor: '105' },
    { id: 'box-b', name: 'box-b', kind: 'server', monitor: 'box-b' },
    { id: 'phone', name: 'スマホ', kind: 'phone' },
  ],
  links: [
    { from: 'router', to: 'net', kind: 'wired' },
    { from: 'router', to: 'hub', kind: 'wired', label: '1 Gbps' },
    { from: 'hub', to: 'box-a', kind: 'wired' },
    { from: 'router', to: 'box-b', kind: 'wired' },
    { from: 'phone', to: 'photos', kind: 'tunnel', label: 'VPN' },
  ],
};

function fresh(t) {
  const L = openLedger(':memory:');
  t.after(() => L.close());
  return L;
}
function problems(fn) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof LedgerError, err.message);
    return err.problems;
  }
  assert.fail('it was not refused');
}

test('the map is kept whole and recorded, and a write that read an older one is refused', (t) => {
  const L = fresh(t);
  assert.deepEqual(readNetwork(L), { map: null, version: 0, updated_at: null });
  const first = writeNetwork(L, HOME, { version: 0 }, AGENT);
  assert.deepEqual(first.map, HOME);
  assert.ok(first.version > 0 && first.updated_at);
  assert.deepEqual(L.records('network').map((r) => [r.entity, r.action, r.device]), [['settings', 'update', 'laptop']]);

  const smaller = { nodes: HOME.nodes.slice(0, 2), links: HOME.links.slice(0, 1) };
  const second = writeNetwork(L, smaller, { version: first.version }, AGENT);
  assert.notEqual(second.version, first.version);
  assert.match(problems(() => writeNetwork(L, HOME, { version: first.version }, AGENT))[0], /読み直してから/);
  assert.match(problems(() => writeNetwork(L, HOME, {}, AGENT))[0], /読み直してから/);
  assert.deepEqual(readNetwork(L).map, smaller);
  // What was there before can be read back.
  assert.deepEqual(JSON.parse(L.records('network').at(-1).changes.map.before), HOME);
  assert.equal(writeNetwork(L, null, { version: second.version }, AGENT).map, null);
});

test('a map that does not hold together is refused with every problem', () => {
  assert.deepEqual(checkNetwork({ nodes: [{ id: 'a', name: ' a ', kind: 'pc', note: null }, { id: 'b', name: 'b', kind: 'pc' }], links: [{ from: 'a', to: 'b' }] }), {
    nodes: [{ id: 'a', name: 'a', kind: 'pc' }, { id: 'b', name: 'b', kind: 'pc' }], links: [{ from: 'a', to: 'b', kind: 'wired' }],
  });
  for (const bad of [null, [], {}, { nodes: {} }, { nodes: [], links: {} }]) assert.equal(problems(() => checkNetwork(bad)).length, 1);
  const found = problems(() => checkNetwork({
    nodes: [
      { id: 'A!', name: 'x', kind: 'pc' }, { id: 'a', name: '', kind: 'toaster' }, { id: 'a', name: 'a', kind: 'pc', ip: '192.0.2.3' },
      { id: 'v', name: 'v', kind: 'vm', on: 'nowhere' }, { id: 'w', name: 'w\nw', kind: 'vm', on: 'v' },
    ],
    links: [{ from: 'a', to: 'zz' }, { from: 'v', to: 'v' }, { from: 'a', to: 'v' }, { from: 'v', to: 'a', kind: 'wired' }],
  })).join('\n');
  for (const part of ['nodes の 1 件目の id', 'name を文字列で', 'kind は internet', 'id a が2回', 'ip は書けません', 'nowhere は、nodes にありません', '改行', 'w の on', 'zz は、nodes にありません', '同じものどうし', '前と同じ線']) {
    assert.ok(found.includes(part), part);
  }
  const many = Array.from({ length: 101 }, (_, i) => ({ id: `n${i}`, name: 'n', kind: 'pc' }));
  assert.match(problems(() => checkNetwork({ nodes: many }))[0], /100 件まで/);
});

const apart = (boxes) => {
  for (const a of boxes) for (const b of boxes) if (a !== b) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${a.id} ${b.id}`);
};
const parts = (l) => pointsOf(l.d).slice(1).map((p, i) => [pointsOf(l.d)[i], p]);
// No line goes through a box; each part of it is level or upright.
const clear = (out) => {
  for (const l of out.lines) {
    for (const [[x1, y1], [x2, y2]] of parts(l)) {
      assert.ok(x1 === x2 || y1 === y2, l.d);
      for (const b of out.boxes) {
        const inside = Math.max(x1, x2) > b.x && Math.min(x1, x2) < b.x + b.w && Math.max(y1, y2) > b.y && Math.min(y1, y2) < b.y + b.h;
        assert.ok(!inside, `${l.from}-${l.to} through ${b.id}`);
      }
    }
  }
};
// Lines meet only when they leave the same box in the same way.
const untangled = (out) => {
  const touch = ([[a, b], [c, d]], [[e, f], [g, h]]) => Math.max(a, c) >= Math.min(e, g) && Math.max(e, g) >= Math.min(a, c) && Math.max(b, d) >= Math.min(f, h) && Math.max(f, h) >= Math.min(b, d);
  for (const [i, l] of out.lines.entries()) {
    for (const m of out.lines.slice(i + 1)) {
      if (String(pointsOf(l.d)[0]) === String(pointsOf(m.d)[0])) continue;
      for (const p of parts(l)) for (const q of parts(m)) assert.ok(!touch(p, q), `${l.d} meets ${m.d}`);
    }
  }
};

test('layout: rows by the distance from the internet, guests inside their machine, nothing overlapping', () => {
  const out = layoutNetwork(HOME);
  const box = Object.fromEntries(out.boxes.map((b) => [b.id, b]));
  assert.equal(out.form, 'tile');
  assert.deepEqual(Object.keys(box).sort(), ['box-a', 'box-b', 'hub', 'net', 'phone', 'router']);
  assert.ok(box.net.y < box.router.y && box.router.y < box.hub.y && box.hub.y < box['box-a'].y);
  assert.equal(box.hub.y, box['box-b'].y);
  // Reached by a tunnel only: below the tree.
  assert.ok(box.phone.y > box['box-a'].y);
  assert.deepEqual(box['box-a'].items.map((i) => i.id), ['photos', 'game']);
  for (const it of box['box-a'].items) assert.ok(it.x >= 0 && it.x + 80 <= box['box-a'].w && it.y + 80 <= box['box-a'].h);
  assert.equal(out.lines.length, HOME.links.length);
  apart(out.boxes);
  clear(out);
});

test('layout: on a phone, or where the tree does not fit, an indented list no wider than the room', () => {
  for (const opts of [{ avail: 340, phone: true }, { avail: 300 }]) {
    const out = layoutNetwork(HOME, opts);
    const box = Object.fromEntries(out.boxes.map((b) => [b.id, b]));
    assert.equal(out.form, 'row');
    assert.ok(out.width <= opts.avail);
    for (const b of out.boxes) assert.ok(b.x >= 0 && b.x + b.w <= out.width && b.y + b.h <= out.height, b.id);
    assert.ok(box.net.x < box.router.x && box.router.x < box.hub.x);
    apart(out.boxes);
    clear(out);
  }
});

// Made-up homes of many shapes, the same ones each time.
function homes(count) {
  let seed = 7;
  const rand = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  return Array.from({ length: count }, () => {
    const nodes = [{ id: 'n0', name: 'n0', kind: 'internet' }];
    const links = [];
    const size = 2 + rand(12);
    for (let i = 1; i < size; i += 1) {
      nodes.push({ id: `n${i}`, name: `n${i}`, kind: 'server' });
      links.push({ from: `n${rand(i)}`, to: `n${i}`, kind: rand(3) ? 'wired' : 'wireless' });
      for (let g = rand(3) ? 0 : rand(10); g > 0; g -= 1) nodes.push({ id: `g${i}-${g}`, name: 'g', kind: 'vm', on: `n${i}` });
    }
    return { nodes, links, more: () => ({ nodes, links: [...links, { from: 'n0', to: `n${size - 1}`, kind: 'tunnel' }, { from: `n${rand(size)}`, to: `n${rand(size)}`, kind: 'wired' }] }) };
  });
}

test('layout: the lines of a tree never meet, in either form, and no line goes through a box', () => {
  for (const home of homes(120)) {
    for (const opts of [{ avail: 4000 }, { avail: 360, phone: true }]) {
      const tree = layoutNetwork(home, opts);
      assert.equal(tree.form, opts.phone ? 'row' : 'tile');
      apart(tree.boxes);
      clear(tree);
      untangled(tree);
      // With a loop and a tunnel on top, led around the boxes.
      const more = layoutNetwork(home.more(), opts);
      apart(more.boxes);
      clear(more);
    }
  }
  assert.deepEqual(layoutNetwork({ nodes: [], links: [] }).boxes, []);
  assert.equal(layoutNetwork({ nodes: HOME.nodes.slice(1), links: [] }).boxes.length, 5);
});

test('elbow and labelAt', () => {
  assert.equal(elbow({ x: 0, y: 0, w: 100, h: 40 }, { x: 200, y: 100, w: 100, h: 40 }), 'M50 40V70H250V100');
  assert.deepEqual([labelAt('M0 0V20H200V30', 64).x, labelAt('M0 0V20H200V30', 64).y], [100, 20]);
  // Off a box that lies on the middle, and beside the line where another runs close by.
  assert.ok(Math.abs(labelAt('M0 0V20H200V30', 40, [{ x: 80, y: 0, w: 40, h: 40 }]).x - 100) > 40);
  assert.deepEqual(labelAt('M100 0V80', 50, [], ['M84 0V80']), { x: 106, y: 40, start: true });
});

test('the marks: a guest by name or number on its machine, a machine that is listed, unknown otherwise', () => {
  const detail = {
    machines: [{ host: 'box-a' }],
    guests: [{ host: 'box-z', name: 'photos', vmid: 101, up: false }, { host: 'box-a', name: 'photos', vmid: 101, up: true }, { host: 'box-a', name: 'game', vmid: 105, up: false, always: false }],
  };
  assert.deepEqual(networkStates(HOME.nodes, detail), { 'box-a': 'up', photos: 'up', game: 'off', 'box-b': 'unknown' });
  detail.guests[2].always = true;
  assert.equal(networkStates(HOME.nodes, detail).game, 'down');
  for (const none of [null, { error: 'x' }]) assert.deepEqual(new Set(Object.values(networkStates(HOME.nodes, none))), new Set(['unknown']));
});

test('the network tool changes the map, and the Web screen shows the same one and cannot change it', async (t) => {
  const ledger = openLedger(':memory:');
  const { key } = ledger.issueKey('laptop', { actor: 'human' });
  const server = createServer({ ledger });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = new Client({ name: 'test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    ledger.close();
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  const call = async (args = {}) => {
    const res = await client.callTool({ name: 'network', arguments: args });
    return res.isError ? { refused: res.content[0].text } : JSON.parse(res.content[0].text);
  };
  const web = async () => (await fetch(`${base}/web/api/server/network`)).json();
  const post = (path, body) => fetch(`${base}/web/api/server/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });

  assert.deepEqual(await call(), { map: null, version: 0, updated_at: null });
  const wrote = await call({ map: HOME, version: 0 });
  assert.deepEqual(wrote.map, HOME);
  assert.deepEqual(await web(), wrote);

  // One VM more, without the version and without the rest of the map.
  const added = await call({ change: { set_nodes: [{ id: 'mail', name: 'mail', kind: 'vm', on: 'box-b' }] } });
  assert.deepEqual(added.map, { ...HOME, nodes: [...HOME.nodes, { id: 'mail', name: 'mail', kind: 'vm', on: 'box-b' }] });
  assert.match((await call({ change: { set_nodes: [] }, map: HOME })).refused, /どちらか1つ/);
  assert.deepEqual(await web(), added);
  assert.match((await call({ map: HOME, version: wrote.version })).refused, /読み直してから/);

  for (const [path, body] of [['network', { map: null, version: added.version }], ['network', { change: { remove_nodes: ['mail'] } }], ['network/places', { view: 'wide', places: null }]]) {
    assert.equal((await post(path, body)).status, 404, path);
  }
  assert.deepEqual(await call(), added);
  for (const f of ['/web/netmap.js', '/web/netroute.js', '/web/net-icons.js', '/web/pages/server-network.js']) assert.equal((await fetch(`${base}${f}`)).status, 200, f);
});

test('change: only what is named changes, and it can make the first map', (t) => {
  const L = fresh(t);
  const first = changeNetwork(L, { set_nodes: [{ id: 'net', name: 'net', kind: 'internet' }, { id: 'r', name: 'r', kind: 'router' }], set_links: [{ from: 'net', to: 'r' }] }, AGENT);
  assert.deepEqual(first.map.links, [{ from: 'net', to: 'r', kind: 'wired' }]);
  writeNetwork(L, HOME, { version: first.version }, AGENT);

  let map = changeNetwork(L, { set_nodes: [{ id: 'router', address: null, note: 'new' }], set_links: [{ from: 'hub', to: 'router', label: '10 Gbps' }] }, AGENT).map;
  assert.deepEqual(map.nodes[1], { id: 'router', name: 'ルーター', kind: 'router', note: 'new' });
  assert.deepEqual(map.nodes.map((n) => n.id), HOME.nodes.map((n) => n.id));
  assert.equal(map.links.length, HOME.links.length);
  assert.equal(map.links[1].label, '10 Gbps');

  // A machine goes with its lines, and only with what runs on it.
  const before = readNetwork(L);
  assert.match(problems(() => changeNetwork(L, { remove_nodes: ['box-a'] }, AGENT))[0], /box-a は、nodes にありません/);
  assert.deepEqual(readNetwork(L), before);
  map = changeNetwork(L, { remove_nodes: ['box-a', 'photos', 'game'] }, AGENT).map;
  assert.deepEqual(map.links.map((l) => [l.from, l.to]), [['router', 'net'], ['router', 'hub'], ['router', 'box-b']]);

  // Another kind of line between the same two is another line.
  changeNetwork(L, { set_links: [{ from: 'router', to: 'box-b', kind: 'tunnel' }] }, AGENT);
  map = changeNetwork(L, { remove_links: [{ from: 'box-b', to: 'router', kind: 'wired' }] }, AGENT).map;
  assert.deepEqual(map.links.filter((l) => l.to === 'box-b').map((l) => l.kind), ['tunnel']);
});

test('change: what does not hold is refused, and nothing is written', (t) => {
  const L = fresh(t);
  writeNetwork(L, HOME, { version: 0 }, AGENT);
  const before = readNetwork(L);
  for (const [change, why] of [
    [null, /の形です/], [{}, /変えるところがありません/], [{ set_nodes: {} }, /配列/], [{ nodes: [] }, /nodes は書けません/], [{ set_links: ['x'] }, /\{ \} の形/],
    [{ remove_nodes: ['zz'] }, /zz は構成図にありません/], [{ remove_links: [{ from: 'net', to: 'phone' }] }, /つなぐ線はありません/],
    [{ set_nodes: [{ id: 'x', kind: 'pc' }] }, /name/], [{ set_nodes: [{ id: 'hub', name: 'a' }, { id: 'hub', name: 'b' }] }, /2回/],
  ]) assert.match(problems(() => changeNetwork(L, change, AGENT)).join(), why);
  assert.deepEqual(readNetwork(L), before);
});

test('not drawn: what the monitoring sees and no node stands for', () => {
  const guest = (host, name, vmid) => ({ host, name, vmid, up: true });
  const detail = {
    machines: [{ host: 'box-c' }, { host: 'box-a' }],
    guests: [guest('box-a', 'web', 110), guest('box-a', 'photos', 101), guest('box-a', 'game', 105), guest('box-b', 'photos', 201)],
  };
  assert.deepEqual(notDrawn(HOME.nodes, detail), { machines: ['box-c'], guests: [{ host: 'box-a', name: 'web' }, { host: 'box-b', name: 'photos' }] });
  assert.deepEqual(notDrawn(HOME.nodes, null), { machines: [], guests: [] });
});
