// The way between two places by transit, for the travel bookings (移動) of the timetable.
// planTravel() (src/ledger/timetable.mjs) asks each way it puts as { from, to, by, at }: from
// and to the names of two places of places.places, by 'arrive' with `at` the start of the
// booking it leads to, or by 'depart' with `at` the end of the booking it leaves (the way home).
// It is pure, so the timetable tool asks in two passes: the first collects the questions
// (collectWays), the answers are searched (searchWays), and the second pass reads them
// (waysFrom). A way is searched only when both places have a station (places.places station)
// and the stations differ; the minutes on foot (walk_minutes) are added at both ends.

const MIN = 60_000;
const iso = (n) => new Date(n).toISOString();
const p2 = (n) => String(n).padStart(2, '0');
const hm = (n) => {
  const d = new Date(n);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
};

export const wayKey = (q) => `${q.by}\u0000${q.from}\u0000${q.to}\u0000${q.at}`;

// The station search of a way between two places, or null when it is not searched.
export function stationQuery(q, places) {
  const at = (name) => (places ?? []).find((p) => p?.name === name) ?? null;
  const a = at(q.from);
  const b = at(q.to);
  if (!a?.station || !b?.station || a.station === b.station) return null;
  const walkFrom = a.walk_minutes ?? 0;
  const walkTo = b.walk_minutes ?? 0;
  return {
    from: a.station, to: b.station, by: q.by,
    at: q.by === 'arrive' ? q.at - walkTo * MIN : q.at + walkFrom * MIN,
    walkFrom, walkTo,
  };
}

// A ways function for planTravel that answers nothing and keeps the questions in `into`.
export function collectWays(into) {
  return (q) => {
    into.push(q);
    return undefined;
  };
}

// Searches the ways asked (each once) with `search` ({ from, to, at, by } => { url, route });
// one at a time, at most `max`. Returns a Map by wayKey of { minutes?, route?, url, note }.
export async function searchWays(questions, places, search, { max = 20 } = {}) {
  const out = new Map();
  for (const q of questions) {
    const key = wayKey(q);
    if (out.has(key)) continue;
    const s = stationQuery(q, places);
    if (!s) continue;
    if (out.size >= max) break;
    const { url, route } = await search({ from: s.from, to: s.to, at: s.at, by: s.by });
    out.set(key, wayOf(q, s, url, route));
  }
  return out;
}

// A ways function for planTravel that reads the answers of searchWays.
export const waysFrom = (answers) => (q) => answers?.get(wayKey(q));

// The answer for one way: minutes door to door, the route as data, and the note for the
// calendar. With no route, only the link (planTravel keeps the minutes of places.travel).
export function wayOf(q, s, url, route) {
  if (!route) return { url, note: noteOf(q, s, url, null) };
  const start = route.departs - s.walkFrom * MIN;
  const end = route.arrives + s.walkTo * MIN;
  const minutes = Math.ceil((q.by === 'arrive' ? q.at - start : end - q.at) / MIN);
  return {
    minutes: Math.max(minutes, 1),
    url,
    route: {
      source: 'yahoo', url, from: s.from, to: s.to, departs: iso(route.departs), arrives: iso(route.arrives),
      minutes: route.minutes, transfers: route.transfers, fare: route.fare, walk_from: s.walkFrom, walk_to: s.walkTo,
      legs: route.legs.map((l) => ({ line: l.line, from: l.from, departs: iso(l.departs), to: l.to, arrives: iso(l.arrives) })),
    },
    note: noteOf(q, s, url, route),
  };
}

// The note of a travel booking, as the person reads it in the calendar.
export function noteOf(q, s, url, route) {
  const lines = [];
  if (route) {
    const fare = route.fare === null ? '' : `、IC ${route.fare.toLocaleString('ja-JP')}円`;
    lines.push(`${s.from} ${hm(route.departs)}発 → ${s.to} ${hm(route.arrives)}着(${route.minutes}分、乗り換え${route.transfers}回${fare})`);
    route.legs.forEach((l, i) => {
      const prev = route.legs[i - 1];
      const at = prev && prev.to === l.from ? `${hm(prev.arrives)}着 ${hm(l.departs)}発` : `${hm(l.departs)}発`;
      lines.push(`${l.from} ${at} ${l.line}`);
    });
    lines.push(`${route.legs.at(-1).to} ${hm(route.arrives)}着`);
  } else {
    lines.push(`${s.from} → ${s.to}(経路を読めなかったので、時間は設定の移動時間です)`);
  }
  const walk = [];
  if (s.walkFrom) walk.push(`${q.from}から${s.from}駅まで徒歩${s.walkFrom}分`);
  if (s.walkTo) walk.push(`${s.to}駅から${q.to}まで徒歩${s.walkTo}分`);
  if (walk.length) lines.push(walk.join('、'));
  lines.push(`Yahoo!乗換案内: ${url}`);
  return lines.join('\n');
}
