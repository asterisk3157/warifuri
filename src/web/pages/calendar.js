// カレンダー: the bookings of a day or a week, with today's list beside them. On a phone: the
// days of the week in a row over the hours of one day (日), or the week as a list (週), and the
// booking pressed in a sheet from the bottom.

import { h, s, skel, soonBadge, hhmm, mdw, dayStart, addDays, isoLocal, profileColor, tint, phone, WEEKDAYS } from '../ui.js';
import { sendSheet } from '../motion.js';
import { renderRichNote } from '../md.js';
import { parseRoute, renderRoute } from '../route.js';
import { GOOGLE_G } from '../google-mark.js';

const ROW = 52;
// The hours shown: 7:00 to 24:00.
const H0 = 7;
const H1 = 24;
// mode is null until one is pressed: the week, or on a phone the day. pick: the day shown there,
// counted from the first of the week. fresh: the sheet was just opened (it slides in once).
// opener: the data key to give focus back to when it closes.
const view = { mode: null, anchor: null, sel: null, pick: 0, fresh: false, opener: null };
const modeNow = () => view.mode ?? (phone() ? 'day' : 'week');

// anchor is null while the view follows today; the week starts at its day, so today is on the left.
const anchorDay = () => view.anchor ?? dayStart(new Date());
const range = () => ({ from: anchorDay(), days: modeNow() === 'day' && !phone() ? 1 : 7 });

async function load(api) {
  const { from, days } = range();
  const to = addDays(from, days);
  const today = dayStart(new Date());
  const q = (a, b) => `/calendar?from=${encodeURIComponent(isoLocal(a))}&to=${encodeURIComponent(isoLocal(b))}`;
  const inView = today >= from && today < to;
  const [shown, todays] = await Promise.all([api(q(from, to)), inView ? null : api(q(today, addDays(today, 1)))]);
  return { from, days, shown, today: todays ?? shown };
}

const FIXED = '#a7b4c2';
const HABIT = '#e8a19c';
// A booking shorter than this (in pixels of the grid) shows on one line.
const SHORT = 40;

// What a booking is, in words (none for an appointment: its title says it), and its colour.
function category(b, colors) {
  if (b.kind === 'fixed' || b.kind === 'travel') return { label: null, color: FIXED };
  if (b.kind === 'habit') return { label: '習慣', color: HABIT };
  if (b.profile) return { label: b.profile, color: profileColor(b.profile, colors) };
  return { label: 'タスク', color: profileColor(null, colors) };
}

// The Google "G" on a booking that is in the person's Google Calendar.
const gMark = () => s('svg', { class: 'wf-ev-g', viewBox: '0 0 48 48', role: 'img', 'aria-label': 'Google カレンダーにある' },
  ...GOOGLE_G.map(([fill, d]) => s('path', { fill, d })));

const fmt = (d) => hhmm(d);
const span = (b) => `${fmt(new Date(Date.parse(b.starts_at)))}–${fmt(new Date(Date.parse(b.ends_at)))}`;
const withLabel = (c, text) => (c.label ? `${c.label} · ${text}` : text);

// Whether a booking covers the whole local day (an all-day event, or one running through it):
// it goes in the row above the hours, not in the grid.
const coversDay = (b, day) => Date.parse(b.starts_at) <= day.getTime() && Date.parse(b.ends_at) >= addDays(day, 1).getTime();

// Bookings of one day, cut to the day, laid side by side where they overlap.
function dayEvents(bookings, day) {
  const start = day.getTime();
  const end = addDays(day, 1).getTime();
  const evs = bookings
    .filter((b) => !coversDay(b, day))
    .map((b) => ({ b, s: Math.max(start, Date.parse(b.starts_at)), e: Math.min(end, Date.parse(b.ends_at)) }))
    .filter((x) => x.e > x.s)
    .sort((x, y) => x.s - y.s || y.e - x.e);
  let cluster = [];
  let clusterEnd = -Infinity;
  const finish = () => {
    const n = Math.max(1, ...cluster.map((x) => x.col + 1));
    for (const x of cluster) x.n = n;
  };
  for (const x of evs) {
    if (x.s >= clusterEnd && cluster.length) {
      finish();
      cluster = [];
    }
    const used = new Set(cluster.filter((y) => y.e > x.s).map((y) => y.col));
    let col = 0;
    while (used.has(col)) col += 1;
    x.col = col;
    cluster.push(x);
    clusterEnd = Math.max(clusterEnd, x.e);
  }
  if (cluster.length) finish();
  return evs;
}

const hourOf = (ms, day) => (ms - day.getTime()) / 3600000;

// The first hour shown: 7:00, or earlier when a booking starts before it (starts: in hours of its day).
export const firstHour = (starts) => Math.max(0, Math.min(H0, ...starts.map(Math.floor)));

export function rangeLabel(from, days) {
  if (days === 1) return `${from.getFullYear()}年${from.getMonth() + 1}月${from.getDate()}日（${WEEKDAYS[from.getDay()]}）`;
  const last = addDays(from, days - 1);
  const tail = last.getMonth() === from.getMonth() ? `${last.getDate()}日` : `${last.getMonth() + 1}月${last.getDate()}日`;
  return `${from.getFullYear()}年${from.getMonth() + 1}月${from.getDate()}日 ― ${tail}`;
}

function toolbar(ctx, from, days) {
  const move = (n) => {
    view.anchor = addDays(anchorDay(), n * range().days);
    ctx.refresh();
  };
  const pick = (mode) => {
    view.mode = mode;
    ctx.refresh();
  };
  const isWeek = modeNow() === 'week';
  return h('div', { class: 'wf-week-bar' },
    h('button', { type: 'button', class: 'wf-btn wf-btn-sq', 'aria-label': isWeek ? '前の週' : '前の日', data: { key: 'prev' }, onclick: () => move(-1), text: '‹' }),
    h('button', { type: 'button', class: 'wf-btn wf-btn-sq', 'aria-label': isWeek ? '次の週' : '次の日', data: { key: 'next' }, onclick: () => move(1), text: '›' }),
    h('button', { type: 'button', class: 'wf-btn', data: { key: 'today' }, onclick: () => { view.anchor = null; ctx.refresh(); }, text: '今日' }),
    h('span', { class: 'wf-range', text: rangeLabel(from, days) }),
    h('div', { class: 'wf-seg', role: 'group', 'aria-label': '表示の幅' },
      h('button', { type: 'button', 'aria-pressed': String(!isWeek), data: { key: 'mode-day' }, onclick: () => pick('day'), text: '日' }),
      h('button', { type: 'button', 'aria-pressed': String(isWeek), data: { key: 'mode-week' }, onclick: () => pick('week'), text: '週' }),
      h('span', { class: 'wf-seg-soon', 'aria-disabled': 'true', title: '準備中' }, '月', soonBadge())));
}

// The grid of some days: shown is what /web/api/calendar returns. sel and onPick (id or null)
// for the booking picked; bar, what goes above the days; key, the name of its scroll box
// (kept when the screen is drawn again); times, whether a box says its hours under the title.
export function weekGrid({ from, days, shown, now, sel = null, onPick = null, bar = null, key = 'cal', label, times = false }) {
  const today = dayStart(now);
  const colors = shown.profiles;
  const list = Array.from({ length: days }, (_, i) => addDays(from, i));
  const perDay = list.map((d) => dayEvents(shown.bookings, d));
  const allDay = list.map((d) => shown.bookings.filter((b) => coversDay(b, d)));
  const h0 = firstHour(perDay.flatMap((evs, i) => evs.map((x) => hourOf(x.s, list[i]))));
  const h1 = H1;
  const columns = `56px repeat(${days}, minmax(0, 1fr))`;
  const hours = [];
  for (let k = h0; k < h1; k += 1) hours.push(h('span', { class: 'wf-hour', text: `${k}:00` }));
  hours.push(h('span', { class: 'wf-hour wf-hour-end', text: `${h1}:00` }));
  const height = (h1 - h0) * ROW;
  const head = days > 1
    ? h('div', { class: 'wf-grid wf-grid-head', style: { gridTemplateColumns: columns } }, h('span'),
      ...list.map((d) => h('span', { class: ['wf-dayhead', +d === +today && 'wf-today'] }, h('span', { class: 'wf-wd', text: WEEKDAYS[d.getDay()] }), h('span', { class: 'wf-daynum', text: d.getDate() }))))
    : null;
  const allDayRow = allDay.some((x) => x.length)
    ? h('div', { class: 'wf-grid wf-allday', style: { gridTemplateColumns: columns } }, h('span', { class: 'wf-allday-label', text: '終日' }),
      ...allDay.map((bs) => h('div', { class: 'wf-allday-cell' }, ...bs.map((b) => {
        const c = category(b, colors);
        return h('button', { type: 'button', class: ['wf-allday-ev', sel === b.id && 'wf-ev-picked'], title: b.title, style: { background: tint(c.color) }, onclick: onPick ? () => onPick(sel === b.id ? null : b.id) : null }, b.title, b.in_google ? gMark() : null);
      }))))
    : null;
  const cols = list.map((d, i) => {
    const lines = [];
    for (let k = 0; k < h1 - h0; k += 1) lines.push(h('div', { class: 'wf-hline', style: { top: `${k * ROW}px` }, 'aria-hidden': 'true' }));
    const evs = perDay[i].map((x) => {
      const c = category(x.b, colors);
      const top = (hourOf(x.s, d) - h0) * ROW + 2;
      const ht = Math.max(18, ((x.e - x.s) / 3600000) * ROW - 4);
      const past = x.e <= now.getTime();
      const short = ht < SHORT;
      const picked = sel === x.b.id;
      return h('button', {
        type: 'button', class: ['wf-ev', past && 'wf-past', short && 'wf-ev-short', picked && 'wf-ev-picked'], data: { key: `ev-${x.b.id}-${i}` },
        title: `${x.b.title}\n${withLabel(c, span(x.b))}`, 'aria-pressed': String(picked),
        style: { top: `${top}px`, height: `${ht}px`, left: `calc(${(x.col / x.n) * 100}% + 4px)`, width: `calc(${100 / x.n}% - 8px)`, background: tint(c.color) },
        onclick: onPick ? () => onPick(picked ? null : x.b.id) : null,
      }, h('span', { class: 'wf-ev-title', text: x.b.title }), times && !short ? h('span', { class: 'wf-ev-time', text: [span(x.b), x.b.location].filter(Boolean).join(' · ') }) : null, x.b.in_google ? gMark() : null);
    });
    // The week type (where the person is then): a light band behind the bookings.
    const dayEnd = addDays(d, 1).getTime();
    const bands = (shown.week ?? [])
      .map((w) => ({ w, s: Math.max(d.getTime(), Date.parse(w.starts_at)), e: Math.min(dayEnd, Date.parse(w.ends_at)) }))
      .filter((x) => x.e > x.s)
      .map((x) => h('div', {
        class: 'wf-band', 'aria-label': `週の型 ${x.w.place}${x.w.profile ? ` · ${x.w.profile}` : ''}`,
        style: { top: `${(hourOf(x.s, d) - h0) * ROW + 1}px`, height: `${((x.e - x.s) / 3600000) * ROW - 2}px` },
      }, h('span', { text: x.w.profile ? `${x.w.place} · ${x.w.profile}` : x.w.place })));
    const nowH = hourOf(now.getTime(), d);
    const line = +d === +today && nowH >= h0 && nowH <= h1
      ? h('div', { class: 'wf-nowline', style: { top: `${(nowH - h0) * ROW}px` }, 'aria-label': `現在の時刻 ${fmt(now)}` }, h('span'))
      : null;
    return h('div', { class: ['wf-daycol', (d.getDay() === 0 || d.getDay() === 6) && 'wf-weekend'], style: { height: `${height}px` } }, ...lines, ...bands, ...evs, line);
  });
  return h('section', { class: 'wf-week wf-surface', 'aria-label': label ?? (days > 1 ? '週の予定' : '日の予定') },
    bar,
    head,
    allDayRow,
    h('div', { class: 'wf-grid-scroll', data: { scroll: key } },
      h('div', { class: 'wf-grid wf-grid-body', style: { gridTemplateColumns: columns } }, h('div', { class: 'wf-hours' }, ...hours), ...cols)));
}

// The booking picked in the grid, in full, where today's list is: the same rows each time
// (題名, 日時, 場所, メモ, 作成者; a travel booking 題名, 日時, 経路), with a dash where there is nothing; then what it is for,
// when it has a task, goal or habit.
function detailCard(b, ctx, close = () => { view.sel = null; ctx.rerender(); }) {
  const s = new Date(Date.parse(b.starts_at));
  const e = new Date(Date.parse(b.ends_at));
  const allDay = +dayStart(s) === +s && +dayStart(e) === +e;
  const lastDay = addDays(e, -1);
  const short = (d) => `${d.getMonth() + 1}/${d.getDate()}(${WEEKDAYS[d.getDay()]})`;
  const when = allDay
    ? `${short(s)}${+lastDay > +s ? `–${short(lastDay)}` : ''} 終日`
    : `${short(s)} ${fmt(s)}–${fmt(e)}`;
  const value = (v) => (v ? v : h('span', { class: 'wf-muted', text: '—' }));
  // A travel booking shows its route in place of the note, when the note is a route; then the
  // place and the organizer are left out (the secretary makes it, and the route says where to).
  const route = b.kind === 'travel' ? parseRoute(b.note) : null;
  const rows = [
    ['題名', value(b.title)],
    ['日時', value(when)],
    ...(route ? [] : [['場所', value(b.location)]]),
    route ? ['経路', renderRoute(h, route)]
      : ['メモ', b.note ? h('div', { class: 'wf-rich' }, ...renderRichNote(h, b.note)) : value(null)],
    ...(route ? [] : [['作成者', value(b.organizer)]]),
    ...(b.task ? [['タスク', value(b.task.title)]] : []),
    ...(b.goal ? [['ゴール', value(b.goal.title)]] : []),
    ...(b.habit ? [['習慣', value(b.habit.title)]] : []),
  ];
  return h('section', { class: 'wf-today-card wf-surface wf-ev-detail' },
    h('div', { class: 'wf-today-head' }, h('h2', { text: '予定の詳細' }),
      h('button', { type: 'button', class: 'wf-close', 'aria-label': '閉じる', title: '閉じる', data: { key: 'detail-close' }, onclick: () => close(), text: '×' })),
    h('dl', { class: 'wf-detail-list' }, ...rows.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', {}, v)])));
}

function todayCard(data, ctx) {
  const now = ctx.now;
  const today = dayStart(now);
  const colors = data.today.profiles;
  const evs = dayEvents(data.today.bookings, today);
  const rows = data.today.bookings.filter((b) => coversDay(b, today)).map((b) => h('div', { class: 'wf-today-row' },
    h('span', { class: 'wf-today-start', text: '終日' }),
    h('span', { class: 'wf-today-text' }, h('span', { class: 'wf-today-title', text: b.title }))));
  let marked = false;
  const marker = () => h('div', { class: 'wf-today-now', role: 'separator', 'aria-label': '現在の時刻' }, h('b', { text: fmt(now) }), h('i'), h('u'));
  for (const x of evs) {
    const s = Date.parse(x.b.starts_at);
    const e = Date.parse(x.b.ends_at);
    const past = e <= now.getTime();
    const cur = s <= now.getTime() && now.getTime() < e;
    if (!marked && !cur && s > now.getTime()) {
      rows.push(marker());
      marked = true;
    }
    const c = category(x.b, colors);
    rows.push(h('div', { class: ['wf-today-row', past && 'wf-past', cur && 'wf-current'] },
      h('span', { class: 'wf-today-start', text: fmt(new Date(s)) }),
      h('span', { class: 'wf-today-text' }, h('span', { class: 'wf-today-title', text: x.b.title }), h('span', { class: 'wf-today-sub', text: withLabel(c, `${fmt(new Date(s))}〜${fmt(new Date(e))}`) }))));
    if (cur && !marked) {
      rows.push(marker());
      marked = true;
    }
  }
  return h('section', { class: 'wf-today-card wf-surface' },
    h('div', { class: 'wf-today-head' }, h('h2', { text: '今日の予定' }), h('span', { class: 'wf-muted', text: mdw(today) })),
    rows.length ? rows : h('div', { class: 'wf-empty', text: '今日の予定はありません' }));
}

function grid(data, ctx) {
  const { from, days, shown } = data;
  const onPick = (id) => {
    view.sel = id;
    ctx.rerender();
  };
  return weekGrid({ from, days, shown, now: ctx.now, sel: view.sel, onPick, bar: toolbar(ctx, from, days) });
}

const selected = (data) => (view.sel ? [...data.shown.bookings, ...data.today.bookings].find((b) => b.id === view.sel) ?? null : null);

// ---- on a phone ----

// The seven days, to pick one; a dot where there is something.
function weekStrip(data, ctx) {
  const today = dayStart(ctx.now);
  return h('div', { class: 'wf-strip', role: 'group', 'aria-label': '日を選ぶ' }, ...Array.from({ length: 7 }, (_, i) => {
    const d = addDays(data.from, i);
    const some = data.shown.bookings.some((b) => Date.parse(b.starts_at) < addDays(d, 1).getTime() && Date.parse(b.ends_at) > d.getTime());
    return h('button', {
      type: 'button', class: ['wf-strip-day', +d === +today && 'wf-today'], 'aria-pressed': String(view.pick === i), 'aria-label': `${mdw(d)}${some ? '、予定あり' : ''}`, data: { key: `strip-${i}` },
      onclick: () => { view.pick = i; ctx.rerender(); },
    }, h('span', { class: 'wf-wd', text: WEEKDAYS[d.getDay()] }), h('b', { text: d.getDate() }), h('i', { class: some ? 'wf-strip-some' : '', 'aria-hidden': 'true' }));
  }));
}

// The week as a list, a card for each day.
function agenda(data, ctx, onPick) {
  const colors = data.shown.profiles;
  const now = ctx.now.getTime();
  return h('div', { class: 'wf-agenda', data: { scroll: 'agenda' } }, ...Array.from({ length: 7 }, (_, i) => {
    const d = addDays(data.from, i);
    const row = (b, start, end, past) => h('button', { type: 'button', class: ['wf-today-row', 'wf-agenda-row', past && 'wf-past'], data: { key: `ag-${b.id}-${i}` }, onclick: () => onPick(b.id) },
      h('span', { class: 'wf-today-start' }, h('span', { text: start }), end ? h('small', { text: end }) : null),
      h('i', { class: 'wf-agenda-bar', style: { background: category(b, colors).color }, 'aria-hidden': 'true' }),
      h('span', { class: 'wf-today-text' }, h('span', { class: 'wf-today-title', text: b.title }), b.location ? h('span', { class: 'wf-today-sub', text: b.location }) : null));
    const rows = [
      ...data.shown.bookings.filter((b) => coversDay(b, d)).map((b) => row(b, '終日', null, false)),
      ...dayEvents(data.shown.bookings, d).map((x) => row(x.b, fmt(new Date(x.s)), fmt(new Date(x.e)), x.e <= now)),
    ];
    return h('section', { class: 'wf-agenda-day', 'aria-label': mdw(d) },
      h('h2', { text: `${+d === +dayStart(ctx.now) ? '今日 ' : ''}${mdw(d)}` }),
      h('div', { class: 'wf-surface' }, rows.length ? rows : h('div', { class: 'wf-empty', text: '予定はありません' })));
  }));
}

// The first look at today starts a little before now, not at the first hour.
let placed = null;
function startAtNow(grid, day, ctx) {
  const key = +day;
  if (placed === key || +dayStart(ctx.now) !== key) return;
  requestAnimationFrame(() => {
    const line = grid.querySelector('.wf-nowline');
    const box = grid.querySelector('.wf-grid-scroll');
    if (!line || !box?.isConnected) return;
    box.scrollTop = Math.max(0, line.offsetTop - ROW * 2);
    placed = key;
  });
}

function renderPhone(data, ctx) {
  const close = () => {
    const back = view.opener;
    sendSheet();
    view.sel = null;
    ctx.rerender();
    document.querySelector(`[data-key="${CSS.escape(back ?? '')}"]`)?.focus({ preventScroll: true });
  };
  const onPick = (id) => {
    if (id === null) {
      close();
      return;
    }
    view.opener = document.activeElement?.dataset?.key ?? null;
    view.sel = id;
    view.fresh = true;
    ctx.rerender();
    document.querySelector('[data-key="detail-close"]')?.focus({ preventScroll: true });
  };
  const isDay = modeNow() === 'day';
  const day = addDays(data.from, view.pick);
  let body;
  if (isDay) {
    const grid = weekGrid({ from: day, days: 1, shown: data.shown, now: ctx.now, sel: view.sel, onPick, key: `cal-${+day}`, label: `${mdw(day)}の予定`, times: true });
    startAtNow(grid, day, ctx);
    body = [weekStrip(data, ctx), grid];
  } else body = [agenda(data, ctx, onPick)];
  const move = (n) => {
    view.anchor = addDays(anchorDay(), n * 7);
    ctx.refresh();
  };
  const seg = h('div', { class: 'wf-seg', role: 'group', 'aria-label': '表示の幅' }, ...[['day', '日'], ['week', '週']].map(([k, label]) => h('button', {
    type: 'button', 'aria-pressed': String(isDay === (k === 'day')), data: { key: `mode-${k}` }, onclick: () => { view.mode = k; ctx.rerender(); }, text: label,
  })));
  const b = selected(data);
  const fresh = view.fresh;
  view.fresh = false;
  return h('div', { class: 'wf-page-cal wf-cal-phone' }, ctx.head('カレンダー', h('span', { class: 'wf-head-gap' }), seg), ctx.banner(),
    h('div', { class: 'wf-cal-move' },
      h('button', { type: 'button', class: 'wf-btn wf-btn-sq', 'aria-label': '前の週', data: { key: 'prev' }, onclick: () => move(-1), text: '‹' }),
      h('span', { class: 'wf-range', text: isDay ? rangeLabel(day, 1) : rangeLabel(data.from, 7) }),
      h('button', { type: 'button', class: 'wf-btn', data: { key: 'today' }, onclick: () => { view.anchor = null; view.pick = 0; placed = null; ctx.refresh(); }, text: '今日' }),
      h('button', { type: 'button', class: 'wf-btn wf-btn-sq', 'aria-label': '次の週', data: { key: 'next' }, onclick: () => move(1), text: '›' })),
    h('div', { class: ['wf-cal-body', isDay ? 'wf-cal-day' : 'wf-cal-list'] }, ...body),
    b ? [h('div', { class: ['wf-tk-veil', fresh && 'wf-tk-veil-in'], 'aria-hidden': 'true', onclick: close }),
      h('aside', { class: ['wf-sheet', fresh && 'wf-sheet-in'], role: 'dialog', 'aria-modal': 'true', 'aria-label': '予定の詳細', data: { scroll: `sheet-${b.id}` } }, detailCard(b, ctx, close))] : null);
}

function render(data, ctx) {
  if (phone()) return renderPhone(data, ctx);
  return h('div', { class: 'wf-page-cal' }, ctx.head('カレンダー'), ctx.banner(),
    h('div', { class: 'wf-cal-body' }, grid(data, ctx), h('aside', { class: 'wf-aside' }, selected(data) ? detailCard(selected(data), ctx) : todayCard(data, ctx))));
}

function skeleton(ctx) {
  const block = () => h('div', { class: 'wf-today-row' }, skel('44px', '14px'), h('span', { class: 'wf-today-text' }, skel('70%', '14px'), skel('45%', '12px')));
  return h('div', { class: 'wf-page-cal' }, ctx.head('カレンダー'), ctx.banner(),
    h('div', { class: 'wf-cal-body' },
      h('section', { class: 'wf-week wf-surface', 'aria-busy': 'true' }, h('div', { class: 'wf-week-bar' }, skel('34px', '34px'), skel('34px', '34px'), skel('60px', '34px'), skel('200px', '18px')),
        h('div', { style: { padding: '20px', display: 'flex', flexDirection: 'column', gap: '16px' } }, ...[90, 60, 75, 50, 85].map((w) => skel(`${w}%`, '40px')))),
      h('aside', { class: 'wf-aside' }, h('section', { class: 'wf-today-card wf-surface', 'aria-busy': 'true' }, h('div', { class: 'wf-today-head' }, skel('120px', '18px')), block(), block(), block()))));
}

// Left for another screen (app.js): the details are not open on the way back.
const leave = () => { view.sel = null; };

export default { load, render, skeleton, leave };
