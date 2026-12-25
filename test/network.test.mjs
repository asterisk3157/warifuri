// 構成図: the map of the home network (src/ledger/network.mjs), its layout and the marks of what
// runs (src/web/netmap.js), and the ways to read and change it: the network tool and the Web
// screen. Every name and address here is made up.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openLedger, LedgerError } from '../src/ledger/ledger.mjs';
import { readNetwork, writeNetwork, changeNetwork, checkNetwork } from '../src/ledger/network.mjs';
import { changeOf, draftOf, layoutNetwork, networkStates, newId, notDrawn, stackNetwork } from '../src/web/netmap.js';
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

test('layout: rows by the distance from the internet, guests inside their machine, nothing overlapping', () => {
  const out = layoutNetwork(HOME);
  const box = Object.fromEntries(out.boxes.map((b) => [b.id, b]));
  assert.deepEqual(Object.keys(box).sort(), ['box-a', 'box-b', 'hub', 'net', 'phone', 'router']);
  assert.ok(box.net.y < box.router.y && box.router.y < box.hub.y && box.hub.y < box['box-a'].y);
  assert.equal(box.hub.y, box['box-b'].y);
  assert.ok(box.phone.y > box['box-a'].y);
  assert.deepEqual(box['box-a'].items.map((i) => i.id), ['photos', 'game']);
  assert.ok(box['box-a'].h > box['box-b'].h);
  for (const a of out.boxes) {
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.w <= out.width && a.y + a.h <= out.height, a.id);
    for (const b of out.boxes) if (a !== b) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${a.id} ${b.id}`);
  }
  assert.equal(out.lines.length, HOME.links.length);
});

// The points of a path of M, V and H.
function points(d) {
  let x = 0;
  let y = 0;
  return [...d.matchAll(/([MVH])([-\d.]+)(?: ([-\d.]+))?/g)].map(([, c, a, b]) => {
    if (c === 'M') [x, y] = [Number(a), Number(b)];
    else if (c === 'V') y = Number(a);
    else x = Number(a);
    return [x, y];
  });
}

test('layout: no line goes through a box, also when it passes rows, stays in one, or loops', () => {
  const ids = ['net', 'a', 'b', 'c', 'd', 'e', 'f'];
  const map = {
    nodes: ids.map((id) => ({ id, name: id, kind: id === 'net' ? 'internet' : 'pc' })),
    links: [['net', 'a'], ['net', 'b'], ['a', 'c'], ['b', 'd'], ['a', 'b'], ['c', 'd'], ['d', 'e'], ['c', 'net', 'tunnel'], ['e', 'net', 'tunnel']]
      .map(([from, to, kind = 'wired']) => ({ from, to, kind })),
  };
  for (const m of [map, HOME]) {
    const out = layoutNetwork(m);
    for (const l of out.lines) {
      const ps = points(l.d);
      for (let i = 1; i < ps.length; i += 1) {
        const [[x1, y1], [x2, y2]] = [ps[i - 1], ps[i]];
        for (const b of out.boxes) {
          const inside = Math.max(x1, x2) > b.x && Math.min(x1, x2) < b.x + b.w && Math.max(y1, y2) > b.y && Math.min(y1, y2) < b.y + b.h;
          assert.ok(!inside, `${l.from}-${l.to} through ${b.id}`);
        }
      }
    }
  }
  // A box nothing reaches is drawn too; with no internet, and with nothing at all, it still holds.
  assert.ok(layoutNetwork(map).boxes.some((b) => b.id === 'f'));
  assert.equal(layoutNetwork({ nodes: map.nodes.slice(1), links: [] }).boxes.length, 6);
  assert.deepEqual(layoutNetwork({ nodes: [], links: [] }).boxes, []);
});

test('on a phone: the network, the hosts with their guests, and the rest, each with the way to the internet', () => {
  const out = stackNetwork({
    nodes: [
      { id: 'pc', name: 'pc', kind: 'pc' }, { id: 'nas', name: 'nas', kind: 'server' }, { id: 'photos', name: 'photos', kind: 'vm', on: 'nas' },
      { id: 'box', name: 'box', kind: 'container', on: 'nas' }, { id: 'air', name: 'air', kind: 'wifi' }, { id: 'router', name: 'router', kind: 'router' },
      { id: 'vpn', name: 'vpn', kind: 'service' }, { id: 'net', name: 'net', kind: 'internet' }, { id: 'desk', name: 'desk', kind: 'pc' }, { id: 'linux', name: 'linux', kind: 'vm', on: 'desk' },
      { id: 'alone', name: 'alone', kind: 'device' },
    ],
    links: [
      { from: 'net', to: 'router', label: '1 Gbps' }, { from: 'router', to: 'nas' }, { from: 'router', to: 'air' }, { from: 'air', to: 'pc', kind: 'wireless' },
      { from: 'box', to: 'vpn', kind: 'tunnel' }, { from: 'router', to: 'desk' },
    ],
  });
  const ids = (list) => list.map((b) => b.id);
  assert.deepEqual(ids(out.network), ['net', 'router', 'air']);
  // A PC with a VM in it is a host too.
  assert.deepEqual(out.hosts.map((b) => [b.id, b.items]), [['nas', ['photos', 'box']], ['desk', ['linux']]]);
  assert.deepEqual(ids(out.others).sort(), ['alone', 'pc', 'vpn']);
  const up = (id) => [...out.network, ...out.hosts, ...out.others].find((b) => b.id === id).up;
  assert.deepEqual(up('net'), []);
  assert.deepEqual(up('router'), [{ id: 'net', kind: 'wired', label: '1 Gbps' }]);
  assert.deepEqual(up('pc'), [{ id: 'air', kind: 'wireless', label: null }]);
  assert.deepEqual([up('nas').map((l) => l.id), up('vpn'), up('alone')], [['router'], [], []]);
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

test('the network tool and the Web screen read and change the same map', async (t) => {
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
  const post = (body, headers = {}) => fetch(`${base}/web/api/server/network`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: JSON.stringify(body) });

  assert.deepEqual(await call(), { map: null, version: 0, updated_at: null });
  const wrote = await call({ map: HOME, version: 0 });
  assert.deepEqual(wrote.map, HOME);
  assert.deepEqual(await web(), wrote);

  // One VM more, without the version and without the rest of the map.
  const added = await call({ change: { set_nodes: [{ id: 'mail', name: 'mail', kind: 'vm', on: 'box-b' }] } });
  assert.deepEqual(added.map, { ...HOME, nodes: [...HOME.nodes, { id: 'mail', name: 'mail', kind: 'vm', on: 'box-b' }] });
  assert.match((await call({ change: { set_nodes: [] }, map: HOME })).refused, /どちらか1つ/);
  wrote.version = added.version;

  const smaller = { nodes: HOME.nodes.slice(0, 2), links: [] };
  assert.equal((await post({ map: smaller, version: wrote.version }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({ version: wrote.version })).status, 400);
  assert.equal((await post({ map: smaller, version: wrote.version })).status, 200);
  assert.equal(ledger.records('network').at(-1).actor, 'web');
  assert.match((await call({ map: HOME, version: wrote.version })).refused, /読み直してから/);
  const late = await post({ map: HOME, version: wrote.version });
  assert.equal(late.status, 400);
  assert.match((await late.json()).problems[0], /読み直してから/);
  assert.deepEqual((await call()).map, smaller);

  // The form of the screen sends only what it changes.
  const formed = await post({ change: { set_nodes: [{ id: 'cam', name: 'cam', kind: 'device' }] } });
  assert.deepEqual((await formed.json()).map.nodes.map((n) => n.id), ['net', 'router', 'cam']);
  assert.equal(ledger.records('network').at(-1).actor, 'web');
  assert.equal((await post({ change: { remove_nodes: ['cam'] } }, { Origin: 'https://evil.example' })).status, 403);
  for (const body of [{ change: { remove_nodes: ['cam'] }, map: null }, { change: null }, { change: { remove_nodes: ['none'] } }]) assert.equal((await post(body)).status, 400, JSON.stringify(body));
  for (const f of ['/web/netmap.js', '/web/pages/server-network.js']) assert.equal((await fetch(`${base}${f}`)).status, 200, f);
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

test('the form: a node opened and saved untouched changes nothing, and only what differs is sent', (t) => {
  const L = fresh(t);
  const map = writeNetwork(L, HOME, { version: 0 }, AGENT).map;
  for (const n of map.nodes) assert.equal(changeOf(map, n.id, draftOf(map, n.id)).change, null, n.id);

  const d = draftOf(map, 'router');
  assert.deepEqual(d.lines.map((l) => l.other), ['net', 'hub', 'box-b']);
  d.address = ' ';
  d.note = ' 居間 ';
  d.lines[0].label = '10 Gbps'; // the line is kept from the router to the net
  d.lines[1].kind = 'wireless'; // another kind is another line, in place of the one there
  d.lines[2].other = 'phone';
  d.lines.push({ other: '', kind: 'wired', label: 'x' }); // not chosen: left out
  const out = changeOf(map, 'router', d);
  assert.deepEqual(out.change.set_nodes, [{ id: 'router', address: null, note: '居間' }]);
  const after = changeNetwork(L, out.change, AGENT).map;
  assert.deepEqual(after.nodes[1], { id: 'router', name: 'ルーター', kind: 'router', note: '居間' });
  assert.deepEqual(after.links, [
    { from: 'router', to: 'net', kind: 'wired', label: '10 Gbps' }, { from: 'hub', to: 'box-a', kind: 'wired' }, { from: 'phone', to: 'photos', kind: 'tunnel', label: 'VPN' },
    { from: 'router', to: 'hub', kind: 'wireless', label: '1 Gbps' }, { from: 'router', to: 'phone', kind: 'wired' },
  ]);
});

test('the form: a new node gets an id of its own, also as the first of the map', (t) => {
  const L = fresh(t);
  const first = changeOf(null, null, { ...draftOf(null, null), name: 'ルーター', kind: 'router' });
  assert.equal(first.id, 'router');
  const { map } = changeNetwork(L, first.change, AGENT);
  const second = changeOf(map, null, { ...draftOf(map, null), name: 'My NAS', kind: 'server', lines: [{ other: 'router', kind: 'wired', label: '' }] });
  assert.deepEqual(changeNetwork(L, second.change, AGENT).map.links, [{ from: 'my-nas', to: 'router', kind: 'wired' }]);
  assert.deepEqual([newId('ルーター', 'router', map.nodes), newId('---', 'vm', []), newId('x'.repeat(50), 'vm', []).length], ['router-2', 'vm', 28]);

  const draft = { ...draftOf(map, null), lines: [{ other: 'router', kind: 'wired', label: '' }, { other: 'router', kind: 'wired', label: 'a' }] };
  assert.equal(changeOf(map, null, draft).problems.length, 2); // no name, and a line twice
  assert.match(changeOf(map, null, { ...draft, name: 'a' }).problems[0], /2つあります/);
});
