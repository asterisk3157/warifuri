// Tests for the ways by train (src/transit): the search link of Yahoo!乗換案内, reading the
// routes from a result page, the route chosen, the note for the calendar, the ways the
// timetable puts with them (and its fallback to places.travel), the station of a place in the
// settings, and the timetable tool asking in two passes. The page here is made up in the shape
// of the real one (no page of Yahoo is kept). The server's local time is Asia/Tokyo.

process.env.TZ = 'Asia/Tokyo';

import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openLedger } from '../src/ledger/ledger.mjs';
import { writeSettings } from '../src/ledger/settings.mjs';
import { planTravel } from '../src/ledger/timetable.mjs';
import { createServer } from '../src/server/mcp.mjs';
import { yahooUrl, parseYahoo, pickRoute, createYahooSearch } from '../src/transit/yahoo.mjs';
import { collectWays, searchWays, waysFrom, stationQuery } from '../src/transit/route.mjs';

const AGENT = { actor: 'agent', device: 'laptop' };
const MIN = 60_000;
// 2026-11-03 is a Tuesday.
const at = (h, m = 0, d = 3) => new Date(2026, 10, d, h, m).getTime();
const iso = (h, m = 0, d = 3) => new Date(at(h, m, d)).toISOString();

// A result page with the routes given: [{ dep, arr, total, price, transfers, edges: [[station,
// line, [[time, type], ...]]] }].
function page(routes) {
  const featureInfoList = routes.map((r) => ({
    summaryInfo: { departureTime: r.dep, arrivalTime: r.arr, totalTime: r.total, totalPrice: r.price, transferCount: r.transfers },
    edgeInfoList: r.edges.map(([stationName, railName, times]) => ({ stationName, railName, timeInfo: times.map(([time, type]) => ({ time, type })) })),
  }));
  const data = { props: { pageProps: { naviSearchParam: { featureInfoList } } } };
  return `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></body></html>`;
}

const FAST = {
  dep: '08:12', arr: '09:29', total: '1時間17分', price: '801', transfers: '2',
  edges: [
    ['西船橋', 'ＪＲ総武線・三鷹行', [['08:12', 3]]],
    ['御茶ノ水', 'ＪＲ中央線快速・高尾行', [['08:46', 2], ['08:48', 1]]],
    ['新宿', '京王線特急・京王八王子行', [['08:57', 2], ['09:05', 1]]],
    ['調布', '京王線特急・京王八王子行', [['09:29', 3]]],
  ],
};
const LATER = {
  dep: '08:20', arr: '09:35', total: '1時間15分', price: '801', transfers: '1',
  edges: [['西船橋', 'ＪＲ総武線', [['08:20', 3]]], ['新宿', '京王線', [['09:00', 2], ['09:05', 1]]], ['調布', '京王線', [['09:35', 3]]]],
};

test('the search link asks for the way arriving by, or leaving at, the time on the local clock', () => {
  const url = new URL(yahooUrl({ from: '中野', to: '調布', at: at(9, 25), by: 'arrive' }));
  assert.equal(url.origin + url.pathname, 'https://transit.yahoo.co.jp/search/result');
  const q = Object.fromEntries(url.searchParams);
  assert.deepEqual([q.from, q.to, q.y, q.m, q.d, q.hh, q.m1, q.m2, q.type], ['中野', '調布', '2026', '11', '03', '09', '2', '5', '4']);
  assert.equal(new URL(yahooUrl({ from: 'a', to: 'b', at: at(18, 7), by: 'depart' })).searchParams.get('type'), '1');
});

test('the routes are read from the page, with the legs, the day and the fare', () => {
  const routes = parseYahoo(page([FAST]), { at: at(9, 30), by: 'arrive' });
  assert.equal(routes.length, 1);
  const r = routes[0];
  assert.deepEqual([r.departs, r.arrives, r.minutes, r.transfers, r.fare], [at(8, 12), at(9, 29), 77, 2, 801]);
  assert.deepEqual(r.legs.map((l) => [l.from, l.to, l.line, l.departs, l.arrives]), [
    ['西船橋', '御茶ノ水', 'ＪＲ総武線・三鷹行', at(8, 12), at(8, 46)],
    ['御茶ノ水', '新宿', 'ＪＲ中央線快速・高尾行', at(8, 48), at(8, 57)],
    ['新宿', '調布', '京王線特急・京王八王子行', at(9, 5), at(9, 29)],
  ]);
  // Past midnight: the way home leaving at 23:50 arrives the next day.
  const night = parseYahoo(page([{ dep: '23:50', arr: '00:20', total: '30分', price: '', transfers: '0', edges: [['A', 'x', [['23:50', 3]]], ['B', 'x', [['00:20', 3]]]] }]), { at: at(23, 45), by: 'depart' });
  assert.deepEqual([night[0].departs, night[0].arrives, night[0].fare], [at(23, 50), at(0, 20, 4), null]);
  // A page with no data, or with broken data, gives nothing.
  assert.deepEqual(parseYahoo('<html>メンテナンス中</html>', { at: at(9), by: 'arrive' }), []);
  assert.deepEqual(parseYahoo('<script id="__NEXT_DATA__">{not json</script>', { at: at(9), by: 'arrive' }), []);
});

test('the route taken: the last to leave that arrives in time, or the first to arrive that leaves after', () => {
  const routes = parseYahoo(page([FAST, LATER]), { at: at(9, 30), by: 'arrive' });
  assert.equal(pickRoute(routes, { at: at(9, 30), by: 'arrive' }).departs, at(8, 12)); // LATER arrives 9:35, too late
  assert.equal(pickRoute(routes, { at: at(9, 40), by: 'arrive' }).departs, at(8, 20));
  assert.equal(pickRoute(routes, { at: at(8, 15), by: 'depart' }).departs, at(8, 20));
  assert.equal(pickRoute(routes, { at: at(9), by: 'depart' }), null);
});

const PLACES = {
  places: [
    { name: '家', home: true, station: '西船橋', walk_minutes: 5 },
    { name: '国際会議場', station: '調布', walk_minutes: 10 },
    { name: '大学' },
  ],
  travel: [{ from: '家', to: '国際会議場', minutes: 90 }, { from: '家', to: '大学', minutes: 15 }],
};

test('a way is searched between two places with stations, with the minutes on foot at both ends', () => {
  assert.deepEqual(stationQuery({ from: '家', to: '国際会議場', by: 'arrive', at: at(9, 40) }, PLACES.places), {
    from: '西船橋', to: '調布', by: 'arrive', at: at(9, 30), walkFrom: 5, walkTo: 10,
  });
  assert.equal(stationQuery({ from: '家', to: '大学', by: 'arrive', at: at(9) }, PLACES.places), null);
});

test('the timetable\'s ways take the train found, with the route and the note; with none, places.travel and the link', async () => {
  const bookings = [{ id: 'b1', kind: 'fixed', starts_at: iso(9, 40), ends_at: iso(17), location: '国際会議場 A棟' }];
  const args = { bookings, places: PLACES.places, travel: PLACES.travel, fromMs: at(0), toMs: at(0, 0, 4) };
  const questions = [];
  planTravel({ ...args, ways: collectWays(questions) });
  assert.deepEqual(questions, [
    { from: '家', to: '国際会議場', by: 'arrive', at: at(9, 40) },
    { from: '国際会議場', to: '家', by: 'depart', at: at(17) },
  ]);
  const asked = [];
  const search = async (q) => {
    asked.push(q);
    return q.by === 'arrive'
      ? { url: 'https://example.test/go', route: pickRoute(parseYahoo(page([FAST]), q), q) }
      : { url: 'https://example.test/back', route: null };
  };
  const answers = await searchWays([...questions, questions[0]], PLACES.places, search);
  assert.equal(asked.length, 2, 'each way once');
  const out = planTravel({ ...args, ways: waysFrom(answers) });
  // There: leave home 8:07 (5 minutes to 西船橋 for 8:12), 調布 9:29 + 10 minutes = 9:39.
  assert.deepEqual([out[0].from, out[0].to, out[0].starts_at, out[0].ends_at, out[0].minutes], ['家', '国際会議場', iso(8, 7), iso(9, 40), 93]);
  assert.equal(out[0].route.source, 'yahoo');
  assert.deepEqual(out[0].route.legs.map((l) => l.from), ['西船橋', '御茶ノ水', '新宿']);
  assert.equal(out[0].note, [
    '西船橋 08:12発 → 調布 09:29着(77分、乗り換え2回、IC 801円)',
    '西船橋 08:12発 ＪＲ総武線・三鷹行',
    '御茶ノ水 08:46着 08:48発 ＪＲ中央線快速・高尾行',
    '新宿 08:57着 09:05発 京王線特急・京王八王子行',
    '調布 09:29着',
    '家から西船橋駅まで徒歩5分、調布駅から国際会議場まで徒歩10分',
    'Yahoo!乗換案内: https://example.test/go',
  ].join('\n'));
  // Back: the route could not be read, so the 90 minutes of places.travel, and the link.
  assert.deepEqual([out[1].starts_at, out[1].ends_at, out[1].route], [iso(17), iso(18, 30), undefined]);
  assert.match(out[1].note, /経路を読めなかったので/);
  assert.match(out[1].note, /https:\/\/example\.test\/back$/);
});

test('the Yahoo search keeps a result for a while, and a failed fetch gives no route and is not kept', async () => {
  let calls = 0;
  let fail = false;
  const fetchImpl = async (url) => {
    calls += 1;
    assert.match(String(url), /^https:\/\/transit\.yahoo\.co\.jp\/search\/result\?/);
    if (fail) throw new Error('offline');
    return new Response(page([FAST]), { status: 200 });
  };
  let now = 0;
  const lines = [];
  const search = createYahooSearch({ fetchImpl, now: () => now, log: (l) => lines.push(l) });
  const q = { from: '西船橋', to: '調布', at: at(9, 30), by: 'arrive' };
  assert.equal((await search(q)).route.departs, at(8, 12));
  await search(q);
  assert.equal(calls, 1, 'kept');
  now += 7 * 60 * MIN;
  fail = true;
  assert.equal((await search(q)).route, null);
  assert.match(lines[0], /検索できませんでした/);
  fail = false;
  assert.equal((await search(q)).route.departs, at(8, 12));
  assert.equal(calls, 3);
});

test('a place takes a station and the minutes on foot to it', () => {
  const L = openLedger(':memory:');
  const out = writeSettings(L, { places: PLACES }, {}, AGENT).places;
  assert.deepEqual(out.places[0], { name: '家', home: true, station: '西船橋', walk_minutes: 5 });
  assert.deepEqual(out.places[2], { name: '大学' });
  assert.throws(() => writeSettings(L, { places: { places: [{ name: '家', station: '中野', walk_minutes: 500 }] } }, {}, AGENT), /walk_minutes は 0 から 120/);
  assert.throws(() => writeSettings(L, { places: { places: [{ name: '家', walk_minutes: 3 }] } }, {}, AGENT), /station と一緒に/);
  L.close();
});

test('the timetable tool searches the ways when the server has transit, and not otherwise', async (t) => {
  const ledger = openLedger(':memory:', { now: () => new Date(at(12, 0, 2)) });
  writeSettings(ledger, { places: PLACES }, {}, AGENT);
  ledger.book({ kind: 'fixed', title: '学会', starts_at: iso(9, 40), ends_at: iso(17), location: '国際会議場' }, AGENT);
  const key = ledger.issueKey('laptop', { actor: 'human' }).key;
  const asked = [];
  const transit = async (q) => {
    asked.push(q);
    return { url: 'https://example.test/r', route: q.by === 'arrive' ? pickRoute(parseYahoo(page([FAST]), q), q) : null };
  };
  const servers = [createServer({ ledger, transit }), createServer({ ledger })];
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close();
    for (const s of servers) {
      s.closeAllConnections();
      await new Promise((resolve) => s.close(resolve));
    }
    ledger.close();
  });
  const timetable = async (server) => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    }));
    clients.push(client);
    const res = await client.callTool({ name: 'timetable', arguments: { from: '2026-11-03', to: '2026-11-04' } });
    return JSON.parse(res.content[0].text);
  };
  const withTransit = await timetable(servers[0]);
  assert.equal(asked.length, 2);
  assert.deepEqual(withTransit.travel.map((w) => [w.starts_at, w.ends_at, Boolean(w.route)]), [[iso(8, 7), iso(9, 40), true], [iso(17), iso(18, 30), false]]);
  assert.match(withTransit.travel[0].note, /^西船橋 08:12発/);
  const without = await timetable(servers[1]);
  assert.equal(asked.length, 2, 'no search without transit');
  assert.deepEqual(without.travel.map((w) => [w.starts_at, w.note]), [[iso(8, 10), undefined], [iso(17), undefined]]);
});

test('a location is a place when it starts with the place\'s name, not when the name is only inside it', () => {
  const travel = PLACES.travel;
  const ways = (loc) => planTravel({ bookings: [{ id: 'b', kind: 'fixed', starts_at: iso(10), ends_at: iso(11), location: loc }], places: PLACES.places, travel, fromMs: at(0), toMs: at(0, 0, 4) })
    .map((w) => [w.from, w.to]);
  assert.deepEqual(ways('大学 3号館'), [['家', '大学'], ['大学', '家']]);
  assert.deepEqual(ways('東京大学'), [], 'not 大学: no way written to it');
  assert.deepEqual(ways('ラーメン家'), [], 'not 家');
});
