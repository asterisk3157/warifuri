// Yahoo!乗換案内 (transit.yahoo.co.jp): the way by train between two stations, for the travel
// bookings (移動). There is no public API: the result page of a search carries the routes as
// data (Next.js's __NEXT_DATA__), and parseYahoo() reads them from it. robots.txt allows the
// result page (/search/result). The search is sent only when the server's WARIFURI_TRANSIT is
// yahoo, a few times a night at most (one per way of the timetable), and its results are kept
// for a while so the same way is not asked again. When the page changes and nothing can be read,
// the way falls back to places.travel, with the link to the search for the person to open.
//
// yahooUrl() and parseYahoo() are pure; searchYahoo() does the fetch.

export const YAHOO_SEARCH = 'https://transit.yahoo.co.jp/search/result';
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const p2 = (n) => String(n).padStart(2, '0');

// The search link: the way from station `from` to `to`, arriving by `at` (by 'arrive') or
// leaving at `at` (by 'depart'), at on the server's clock (local time), as ms. Fastest first,
// IC fares, every kind of train and bus.
export function yahooUrl({ from, to, at, by }) {
  const d = new Date(at);
  const q = new URLSearchParams({
    from, to,
    y: String(d.getFullYear()), m: p2(d.getMonth() + 1), d: p2(d.getDate()),
    hh: p2(d.getHours()), m1: String(Math.floor(d.getMinutes() / 10)), m2: String(d.getMinutes() % 10),
    type: by === 'arrive' ? '4' : '1',
    ticket: 'ic', expkind: '1', ws: '3', s: '0', al: '1', shin: '1', ex: '1', hb: '1', lb: '1', sr: '1',
  });
  return `${YAHOO_SEARCH}?${q}`;
}

// HH:MM on the local day of `base` (ms), as ms.
function onDay(hm, base) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm ?? '').trim());
  if (!m) return null;
  const d = new Date(base);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), Number(m[1]), Number(m[2])).getTime();
}

// The first time at or after `after` that reads HH:MM: the same day, or the next.
function notBefore(hm, after) {
  const t = onDay(hm, after);
  if (t === null) return null;
  return t < after ? t + DAY : t;
}

const minutesOf = (text) => {
  const m = /(?:(\d+)時間)?(?:(\d+)分)?/.exec(String(text ?? ''));
  return m && (m[1] || m[2]) ? Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0) : null;
};

// The routes of a result page, as the search asked them (at, by: see yahooUrl): [{ departs,
// arrives (ms), minutes, transfers, fare (yen, IC) | null, legs: [{ line, from, departs, to,
// arrives }] }], in the page's order. A route not read whole is left out; a page with no data
// gives [].
export function parseYahoo(html, { at, by }) {
  const m = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(String(html ?? ''));
  if (!m) return [];
  let data;
  try {
    data = JSON.parse(m[1]);
  } catch {
    return [];
  }
  const list = data?.props?.pageProps?.naviSearchParam?.featureInfoList;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const f of list) {
    const s = f?.summaryInfo;
    const edges = Array.isArray(f?.edgeInfoList) ? f.edgeInfoList : [];
    if (!s || edges.length < 2) continue;
    // The day of the departure: by 'arrive', the arrival is the last at or before `at` + 12 h;
    // by 'depart', the departure is the first at or after `at` - 12 h.
    let departs;
    if (by === 'arrive') {
      let arrives = onDay(s.arrivalTime, at);
      if (arrives === null) continue;
      if (arrives > at + DAY / 2) arrives -= DAY;
      departs = onDay(s.departureTime, arrives);
      if (departs === null) continue;
      if (departs > arrives) departs -= DAY;
    } else {
      departs = onDay(s.departureTime, at);
      if (departs === null) continue;
      if (departs < at - DAY / 2) departs += DAY;
    }
    // The legs: each edge is a station; the line from it is the edge's railName, the time it
    // leaves is its type 1 or 3, and the next edge's type 2 or 3 is the time it gets there.
    const times = (e, types) => (Array.isArray(e?.timeInfo) ? e.timeInfo : []).find((t) => types.includes(t?.type))?.time ?? null;
    const legs = [];
    let clock = departs;
    let whole = true;
    for (let i = 0; i + 1 < edges.length; i += 1) {
      const leave = notBefore(times(edges[i], [1, 3]), clock);
      if (leave === null) { whole = false; break; }
      const reach = notBefore(times(edges[i + 1], [2, 3]), leave);
      if (reach === null) { whole = false; break; }
      legs.push({
        line: String(edges[i].railName ?? '').trim(),
        from: String(edges[i].stationName ?? edges[i].pointName ?? '').trim(),
        departs: leave,
        to: String(edges[i + 1].stationName ?? edges[i + 1].pointName ?? '').trim(),
        arrives: reach,
      });
      clock = reach;
    }
    if (!whole || legs.length === 0) continue;
    const fare = Number.parseInt(String(s.totalPrice ?? '').replace(/,/g, ''), 10);
    const transfers = Number.parseInt(String(s.transferCount ?? ''), 10);
    out.push({
      departs: legs[0].departs,
      arrives: legs.at(-1).arrives,
      minutes: minutesOf(s.totalTime) ?? Math.round((legs.at(-1).arrives - legs[0].departs) / MIN),
      transfers: Number.isFinite(transfers) ? transfers : Math.max(0, legs.length - 1),
      fare: Number.isFinite(fare) ? fare : null,
      legs,
    });
  }
  return out;
}

// The route to take of those read: by 'arrive', the one that leaves last among those that
// arrive by `at`; by 'depart', the one that arrives first among those that leave at `at` or
// later. null when none does.
export function pickRoute(routes, { at, by }) {
  let best = null;
  for (const r of routes) {
    if (by === 'arrive') {
      if (r.arrives > at) continue;
      if (!best || r.departs > best.departs || (r.departs === best.departs && r.arrives < best.arrives)) best = r;
    } else {
      if (r.departs < at) continue;
      if (!best || r.arrives < best.arrives || (r.arrives === best.arrives && r.departs > best.departs)) best = r;
    }
  }
  return best;
}

export const YAHOO_TIMEOUT_MS = 10_000;
// How long a result is kept, so that the same way is not asked again on the same night.
export const YAHOO_KEEP_MS = 6 * 60 * MIN;

// A search function for src/transit/route.mjs: ({ from, to, at, by }) => { url, route | null }.
// Results are kept for YAHOO_KEEP_MS by the question; a failed fetch is not kept and gives
// route null (the caller falls back to places.travel). fetchImpl and now for tests.
export function createYahooSearch({ fetchImpl = fetch, timeoutMs = YAHOO_TIMEOUT_MS, now = () => Date.now(), log = () => {} } = {}) {
  const kept = new Map();
  return async function searchYahoo(q) {
    const url = yahooUrl(q);
    const hit = kept.get(url);
    if (hit && now() - hit.at < YAHOO_KEEP_MS) return { url, route: hit.route };
    let route = null;
    try {
      const res = await fetchImpl(url, {
        headers: { 'user-agent': 'warifuri (personal timetable)', 'accept-language': 'ja' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      route = pickRoute(parseYahoo(await res.text(), q), q);
      if (!route) log(`transit: Yahoo!乗換案内の結果を読めませんでした(${q.from}→${q.to})`);
    } catch (err) {
      log(`transit: Yahoo!乗換案内を検索できませんでした(${q.from}→${q.to}): ${err.message}`);
      return { url, route: null };
    }
    kept.set(url, { at: now(), route });
    return { url, route };
  };
}
