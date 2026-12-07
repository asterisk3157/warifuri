// The route of a travel booking (移動), read back from its note. The note is written by
// noteOf (src/transit/route.mjs), or in the same form by the secretary:
//
//   新宿 09:02発 → 東京 09:40着(38分、乗り換え1回、IC 1,200円)
//   新宿 09:02発 中央線快速・東京行
//   御茶ノ水 09:15着 09:20発 総武線・千葉行
//   東京 09:40着
//   家から新宿駅まで徒歩5分、東京駅から会社まで徒歩6分
//   Yahoo!乗換案内: https://...
//
// parseRoute gives plain data, or null when the note is not in this form (it is then shown as
// it is). renderRoute builds the DOM with h() (ui.js): every piece goes in as a text node.

const TIME = '(\\d{1,2}:\\d{2})';
const HEAD = new RegExp(`^(.+?) ${TIME}発 → (.+?) ${TIME}着[(（](?:(\\d+)時間)?(?:(\\d+)分)?、乗り換え(\\d+)回(?:、IC ([\\d,]+)円)?[)）]$`);
const BOARD = new RegExp(`^(.+?) (?:${TIME}着 )?${TIME}発 (.+)$`);
const LAST = new RegExp(`^(.+?) ${TIME}着$`);
const LINK = /^(.+?): (https:\/\/\S+)$/;
const WALK_IN_STATION = '同駅内徒歩';

// { from, to, departs, arrives, minutes, transfers, fare, stops: [{ station, arrives, departs,
//   line, walk }], walks: [text], link: { label, url } | null, rest: [text] } | null.
// A stop's line is what is taken from it (none at the last stop); walk: the line is a walk
// inside the station to the next stop.
export function parseRoute(note) {
  const lines = String(note ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const head = HEAD.exec(lines[0] ?? '');
  if (!head || (head[5] === undefined && head[6] === undefined)) return null;
  const stops = [];
  let i = 1;
  for (; i < lines.length; i += 1) {
    const b = BOARD.exec(lines[i]);
    if (!b) break;
    const line = b[4].trim();
    stops.push({ station: b[1], arrives: b[2] ?? null, departs: b[3], line, walk: line === WALK_IN_STATION });
  }
  const last = LAST.exec(lines[i] ?? '');
  if (!stops.length || !last) return null;
  stops.push({ station: last[1], arrives: last[2], departs: null, line: null, walk: false });
  const walks = [];
  const rest = [];
  let link = null;
  for (const l of lines.slice(i + 1)) {
    const m = LINK.exec(l);
    if (m && !link) link = { label: m[1], url: m[2] };
    else if (l.includes('徒歩')) walks.push(...l.split('、'));
    else rest.push(l);
  }
  return {
    from: head[1], departs: head[2], to: head[3], arrives: head[4],
    minutes: Number(head[5] ?? 0) * 60 + Number(head[6] ?? 0), transfers: Number(head[7]), fare: head[8] ?? null,
    stops, walks, link, rest,
  };
}

// The route as a list of stops: the time, the station, and under it the train taken from it.
export function renderRoute(h, r) {
  const took = r.minutes >= 60 ? `${Math.floor(r.minutes / 60)}時間${r.minutes % 60 ? `${r.minutes % 60}分` : ''}` : `${r.minutes}分`;
  const facts = [took, `乗り換え${r.transfers}回`, ...(r.fare ? [`IC ${r.fare}円`] : [])];
  const rows = [];
  r.stops.forEach((s, i) => {
    const first = i === 0;
    const lastStop = i === r.stops.length - 1;
    const time = first ? s.departs : s.arrives;
    rows.push(h('li', { class: ['wf-route-stop', (first || lastStop) && 'wf-route-end'] },
      h('span', { class: 'wf-route-time', text: time }),
      h('span', { class: 'wf-route-station', text: s.station }),
      !first && !lastStop && s.departs !== s.arrives
        ? h('span', { class: 'wf-route-dep', text: `${s.departs}発` })
        : null));
    if (s.line) {
      rows.push(h('li', { class: ['wf-route-ride', s.walk && 'wf-route-walk'] },
        h('span', { class: 'wf-route-time', 'aria-hidden': 'true', text: '↓' }),
        h('span', { class: 'wf-route-line', text: s.walk ? '駅の中を歩く' : s.line })));
    }
  });
  return h('div', { class: 'wf-route' },
    h('p', { class: 'wf-route-facts', text: facts.join(' · ') }),
    h('ol', { class: 'wf-route-stops', 'aria-label': `${r.from}から${r.to}までの経路` }, ...rows),
    ...r.walks.map((w) => h('p', { class: 'wf-route-note', text: w })),
    ...r.rest.map((w) => h('p', { class: 'wf-route-note', text: w })),
    r.link
      ? h('p', { class: 'wf-route-note' }, h('a', { href: r.link.url, target: '_blank', rel: 'noopener noreferrer', text: `${r.link.label}で開く` }))
      : null);
}
