// The frame of the Web screens: the sidebar, the card at its foot, the about dialog, and the
// reading every 30 seconds. Each screen (pages/*.js) gives { load(api), skeleton(ctx),
// render(data, ctx), nav?(ctx), busy?(), refreshMs?() (when it wants to be read more often) }.

import { h, icon, machinePicture, soonBadge, hhmm2, ago, phone, PHONE } from './ui.js';
import { moves, seats, slideMenu, stopScreen, bringScreen, sendDialog } from './motion.js';
import calendar from './pages/calendar.js';
import tasks from './pages/tasks.js';
import checks from './pages/checks.js';
import server from './pages/server.js';
import secretary from './pages/secretary.js';
import settings from './pages/settings.js';
import knowledge from './pages/knowledge.js';
import camera from './pages/camera.js';
import desk from './pages/desk.js';
import logins from './pages/logins.js';

const PAGES = { calendar, tasks, checks, server, secretary, knowledge, camera, desk, logins, settings };
const nameNow = () => location.pathname.split('/')[1] || 'calendar';
let NAME = nameNow();
// The mark of a page opened once more (src/server/web.mjs) is not part of its address.
if (location.search === '?again') history.replaceState(history.state, '', location.pathname + location.hash);
let page = PAGES[NAME] ?? calendar;
const TITLES = { calendar: 'カレンダー', tasks: 'タスク', checks: '確認待ち', server: 'サーバー', secretary: '秘書', knowledge: 'ナレッジ', camera: 'カメラ', desk: 'デスク', logins: 'ログイン', settings: '設定' };
const REFRESH_MS = 30_000;
// How often the screens in use are asked about, so that the mark on デスク comes soon.
const SCREENS_MS = 5_000;

const nav = document.getElementById('wf-nav');
const main = document.getElementById('wf-main');
const layer = document.getElementById('wf-layer');

// What the server wrote into the page (web.mjs), or null: then it comes with the first reading.
function firstAbout() {
  try {
    return JSON.parse(document.getElementById('wf-about').textContent);
  } catch {
    return null;
  }
}
const state = { about: firstAbout(), data: null, lastOk: null, offline: false, login: false, first: true };

function named() {
  try {
    if (NAME !== 'settings') sessionStorage.setItem('wf.back', `/${NAME}`);
  } catch {
    // Storage may be off; 戻る then goes to the calendar.
  }
  document.title = `warifuri · ${TITLES[NAME] ?? 'カレンダー'}`;
}
named();

class HttpError extends Error {
  constructor(status, body) {
    super(`HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

// Reads (or, with a body, writes) /web/api/<path>.
export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/web/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(res.status, json);
  return json;
}

// The header of a screen: its title, when it was read, and the banner when the server is away.
function head(title, ...right) {
  const updated = h('span', { class: 'wf-updated', text: state.lastOk ? `${hhmm2(state.lastOk)} に更新` : '' });
  return h('header', { class: 'wf-head' }, h('span', { class: 'wf-head-name' }, h('h1', { text: title }), updated), ...right);
}

function banner() {
  if (state.login) {
    return h('div', { class: 'wf-banner', role: 'status' }, h('span', { class: 'wf-led-dot', 'aria-hidden': 'true' }),
      'ログインが切れました。warifuri serve が表示したログインの URL を開き直してください。');
  }
  if (!state.offline) return null;
  const when = state.lastOk ? `最後に読んだのは ${hhmm2(state.lastOk)}` : 'まだ読めていません';
  return h('div', { class: 'wf-banner', role: 'status' }, h('span', { class: 'wf-led-dot', 'aria-hidden': 'true' }), `サーバーにつながりません。${when}`);
}

// The card at the foot of the sidebar: where warifuri runs (ローカルホスト or サーバー). It
// opens the dialog of the host machine.
function card(onclick = (e) => openAbout({ type: 'server' }, e.currentTarget)) {
  const a = state.about;
  const label = state.offline ? 'つながっていません' : (a?.label ?? 'ローカルホスト');
  return h('button', { type: 'button', class: ['wf-card', state.offline && 'wf-offline'], title: 'このサーバーについて', onclick },
    h('span', { class: 'wf-card-row wf-card-label' }, h('span', { class: 'wf-led-dot', 'aria-hidden': 'true' }), label));
}

function navItem(key, label, iconName, badge = 0, badgeWhat = '新しい知らせ') {
  return h('a', { class: 'wf-nav-item', href: `/${key}`, aria: { current: NAME === key || (NAME === 'logins' && key === 'desk') ? 'page' : undefined } }, icon(iconName), h('span', { text: label }),
    badge ? h('span', { class: 'wf-nav-badge', 'aria-label': `${badgeWhat} ${badge}件`, text: badge > 99 ? '99+' : String(badge) }) : null);
}

function soonItem(label, iconName) {
  return h('span', { class: 'wf-nav-item wf-disabled', 'aria-disabled': 'true' }, icon(iconName), h('span', { text: label }), soonBadge());
}

const calendarItem = () => navItem('calendar', 'カレンダー', 'calendar');
const tasksItem = () => navItem('tasks', 'タスク', 'tasks');
// While an AI outside is the secretary, the person talks to it there and answers 確認待ち there:
// 確認 shows only while something can be decided on this screen alone, and 秘書 not at all.
const away = () => Boolean(state.about?.secretary_outside);
const checksItem = () => (away() && !state.about.gates_open && NAME !== 'checks' ? null
  : navItem('checks', '確認', 'checks', NAME === 'checks' ? 0 : (away() ? state.about.gates_open : state.about?.checks_open) ?? 0, '確認待ち'));
const secretaryItem = () => (away() ? null : navItem('secretary', '秘書', 'secretary', NAME === 'secretary' ? 0 : state.about?.secretary_unread ?? 0));
const settingsItem = () => h('a', { class: 'wf-nav-item wf-nav-bottom', href: '/settings' }, icon('gear'), h('span', { text: '設定' }));
// Only when cameras are set.
const cameraItem = () => (state.about?.cameras || NAME === 'camera' ? navItem('camera', 'カメラ', 'camera') : null);
const serverItem = () => navItem('server', 'サーバー', 'server');
// The screens agents work on, all on one page: the number of those that wait for the person, or
// a mark while work goes on. With none, デスク is still to come.
const screens = () => state.about?.screens ?? [];
// logins: a number once logins are set (/logins, reached from デスク).
const hasDesk = () => Boolean(screens().length) || state.about?.logins != null || NAME === 'desk';
function deskItem() {
  if (!hasDesk()) return soonItem('デスク', 'desk');
  const waits = screens().filter((s) => s.needs_you).length + (state.about?.logins ?? 0);
  const item = navItem('desk', 'デスク', 'desk', waits, '操作待ち');
  if (!waits && screens().some((s) => s.working)) item.append(h('span', { class: 'wf-nav-live', role: 'img', 'aria-label': '作業中' }));
  return item;
}

// On a phone the menu floats over the screen (phone.css): the tabs in one bar at the foot, デスク
// in a round button beside it, and at the top left the way to 設定, or back from what is under it.
const TABS = ['calendar', 'tasks', 'server', 'secretary', 'desk'];

function topButton() {
  const b = page.back?.(ctx()) ?? (TABS.includes(NAME) && !(NAME === 'secretary' && away()) ? null : { label: '設定に戻る', href: '/settings' });
  if (b?.href) return h('a', { class: 'wf-round wf-round-top', href: b.href, 'aria-label': b.label }, icon('back', 22));
  if (b) return h('button', { type: 'button', class: 'wf-round wf-round-top', data: { key: 'nav-back' }, 'aria-label': b.label, onclick: b.onclick }, icon('back', 22));
  // What waits to be decided is under 設定 on a phone: its number shows here.
  const waits = (away() ? state.about?.gates_open : state.about?.checks_open) ?? 0;
  return h('a', { class: 'wf-round wf-round-top', href: '/settings', 'aria-label': waits ? `設定、確認待ち ${waits}件` : '設定' }, icon('gear', 22),
    waits ? h('span', { class: 'wf-nav-badge', 'aria-hidden': 'true', text: waits > 99 ? '99+' : String(waits) }) : null);
}

function deskButton() {
  if (!hasDesk()) return null;
  const item = deskItem();
  item.className = 'wf-round wf-round-desk';
  return item;
}

// The tab shown has its name beside its icon, on a mark that slides there; the others are icons
// (their names are for screen readers). With none of them shown, the bar keeps its width.
function tabBar() {
  const tabs = [calendarItem(), tasksItem(), secretaryItem(), serverItem()].filter(Boolean);
  const at = tabs.findIndex((t) => t.getAttribute('aria-current'));
  const bar = h('div', { class: ['wf-tabs', at < 0 && 'wf-tabs-none'] }, h('i', { class: 'wf-tabs-mark', 'aria-hidden': 'true' }), ...tabs);
  bar.style.setProperty('--n', tabs.length);
  bar.style.setProperty('--at', Math.max(at, 0));
  return bar;
}

const phoneNav = () => [topButton(), tabBar(), deskButton()];

// What is under 設定 on a phone, besides the settings: the screens without a tab.
const menu = () => [checksItem(), navItem('knowledge', 'ナレッジ', 'knowledge'), cameraItem(),
  h('button', { type: 'button', class: 'wf-nav-item', data: { key: 'nav-about' }, onclick: (e) => openAbout({ type: 'server' }, e.currentTarget) }, icon('server'), h('span', { text: 'このサーバーについて' }))].filter(Boolean);

function wideNav() {
  if (page.nav) return [...page.nav(ctx()), card()];
  return [h('div', { class: 'wf-nav-gap' }), calendarItem(), tasksItem(), checksItem(), serverItem(), secretaryItem(),
    navItem('knowledge', 'ナレッジ', 'knowledge'), cameraItem(), deskItem(), settingsItem(), card()];
}

function renderNav() {
  const small = phone();
  // An item that is not shown is null: left out, so that it is not written as text.
  const items = (small ? phoneNav() : wideNav()).filter(Boolean);
  nav.className = small ? 'wf-nav-phone' : page.nav ? 'wf-nav-settings' : '';
  // Drawn again only when something on it changed: a finger may be on it.
  if (small && items.length === nav.children.length && items.every((el, i) => el.isEqualNode(nav.children[i]))) return;
  const was = small && moves() ? seats(nav) : null;
  nav.replaceChildren(...items);
  if (was) slideMenu(nav, was);
}

// What a screen gets to draw with. A screen left behind (go) can no longer draw or read.
let visit = 0;
function ctx() {
  const mine = visit;
  const here = (fn) => () => (mine === visit ? fn() : undefined);
  return { about: state.about, offline: state.offline, first: state.first, now: new Date(), head, banner, menu, api, rerender: here(draw), refresh: here(refresh), openAbout };
}

// Draws the screen again, keeping where each scroll box was and which control had focus.
const scrollsNow = () => [...main.querySelectorAll('[data-scroll]')].map((el) => [el.dataset.scroll, el.scrollTop, el.scrollLeft]);
function draw(scrolls = scrollsNow()) {
  const focused = document.activeElement?.dataset?.key;
  const c = ctx();
  main.replaceChildren(state.data ? page.render(state.data, c) : page.skeleton(c));
  for (const [key, top, left] of scrolls) {
    const el = main.querySelector(`[data-scroll="${CSS.escape(key)}"]`);
    if (el) {
      el.scrollTop = top;
      el.scrollLeft = left;
    }
  }
  // While the screen moves, a sheet in it would lie under the tabs.
  if (main.querySelector('[aria-modal]')) stopScreen();
  if (focused) main.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
  if (state.data) state.first = false;
  renderNav();
}

let timer;
async function refresh() {
  clearTimeout(timer);
  const mine = visit;
  try {
    const [about, data] = await Promise.all([api('/about'), page.load(api)]);
    built ??= about.build;
    if (mine !== visit) return;
    Object.assign(state, { about, data, lastOk: new Date(), offline: false, login: false });
  } catch (err) {
    if (mine !== visit) return;
    if (err instanceof HttpError && err.status === 401) state.login = true;
    else if (err instanceof HttpError && state.lastOk) {
      // The server answered but refused this read: keep the last screen.
    } else state.offline = true;
  }
  if (page.busy?.()) renderNav();
  else draw();
  clearTimeout(timer); // Two readings may have run at once.
  timer = setTimeout(refresh, page.refreshMs?.() ?? REFRESH_MS);
}

// On a phone, these screens take each other's place without the page being loaded again: a load
// asks for every script once more, which takes most of a second on a mobile line. What was read
// last is drawn at once, then read again. The rest have streams or frames of their own that end
// with their page.
const SWIFT = ['calendar', 'tasks', 'server', 'desk', 'logins', 'settings'];
const kept = new Map();
let built = state.about?.build;
// A lost login, a lost server and new screens on the server all need a real load.
const swift = (name) => SWIFT.includes(name) && SWIFT.includes(NAME) && !state.login && !state.offline && state.about?.build === built;

// Draws the screen of the address in place of the one shown. moving: false for the way back and
// forward, where the browser may show a movement of its own.
function go(moving) {
  const from = NAME;
  if (state.data) kept.set(NAME, { data: state.data, lastOk: state.lastOk, scrolls: scrollsNow() });
  page.leave?.();
  if (layer.childElementCount) closeLayer();
  visit += 1;
  NAME = nameNow();
  page = PAGES[NAME];
  named();
  page.enter?.();
  const had = kept.get(NAME);
  Object.assign(state, { data: had?.data ?? null, lastOk: had?.lastOk ?? null, first: !had });
  shownPath = location.pathname;
  draw(had?.scrolls ?? []);
  if (moving) bringScreen(main, from, NAME);
  else stopScreen();
  refresh();
}

let shownPath = location.pathname;
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[href^="/"]');
  if (!a || !phone() || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || a.target) return;
  const to = new URL(a.href);
  if (!swift(to.pathname.split('/')[1])) return;
  e.preventDefault();
  if (to.pathname === location.pathname) {
    // Its own tab again: back to the top, as in an app.
    for (const el of main.querySelectorAll('[data-scroll]')) el.scrollTop = 0;
    return;
  }
  history.pushState(null, '', to.pathname + to.hash);
  go(true);
});
// Safari shows what is pressed (:active) only on a page that listens for touches.
document.addEventListener('touchstart', () => {}, { passive: true });
window.addEventListener('popstate', () => {
  if (location.pathname === shownPath) return; // Only the part after # (設定).
  if (swift(nameNow())) go(false);
  else location.reload();
});

// Between two readings of the page, only the screens in use are asked about, and the menu is
// drawn again when they changed. Not while the page is out of sight, nor where the page itself
// is read as often (page.refreshMs).
async function watchScreens() {
  if (document.hidden || state.offline || state.login || !hasDesk() || page.refreshMs?.()) return;
  try {
    const { screens: now, logins: asks } = await api('/screens');
    if (JSON.stringify(now) === JSON.stringify(screens()) && asks === state.about.logins) return;
    Object.assign(state.about, { screens: now, logins: asks });
    renderNav();
  } catch {
    // The next reading of the page says what is wrong.
  }
}
setInterval(watchScreens, SCREENS_MS);
// A phone stops the timers of a page out of sight: it is read again as soon as it is back.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});

// The about dialog: of the host machine (chip, memory, OS, 接続先), or of one device
// (its name, 接続先, 最終接続).
function openAbout(what, opener) {
  const a = state.about;
  const where = a ? `${a.label} · ${a.url.replace(/^https?:\/\//, '')}` : '—';
  const close = () => closeLayer(opener);
  const closeBtn = h('button', { type: 'button', class: 'wf-btn-line wf-btn-small', text: '閉じる', onclick: close });
  let body;
  if (what.type === 'device') {
    const d = what.device;
    body = [
      machinePicture('device'),
      h('span', { class: 'wf-dialog-name', id: 'wf-dialog-title', text: d.name }),
      h('dl', { class: 'wf-spec' }, h('dt', { text: '接続先' }), h('dd', { text: where }), h('dt', { text: '最終接続' }), h('dd', { text: ago(d.last_seen_at) })),
      h('span', { class: 'wf-dialog-actions' }, closeBtn),
    ];
  } else {
    const m = a?.machine;
    body = [
      machinePicture(m?.kind),
      h('span', { class: 'wf-dialog-name', id: 'wf-dialog-title', text: 'ホストマシン' }),
      h('dl', { class: 'wf-spec' },
        h('dt', { text: 'チップ' }), h('dd', { text: m ? `${m.chip}${m.cores ? `（${m.cores}コア）` : ''}` : '—' }),
        h('dt', { text: 'メモリ' }), h('dd', { text: m ? `${m.memory_gb} GB` : '—' }),
        h('dt', { text: 'OS' }), h('dd', { text: m?.os ?? '—' }),
        h('dt', { text: '接続先' }), h('dd', { text: where })),
      h('span', { class: 'wf-dialog-actions' }, NAME === 'server' ? null : h('a', { class: 'wf-btn-line', href: '/server', text: 'サーバー画面で見る' }), closeBtn),
    ];
  }
  const dialog = h('div', { class: 'wf-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wf-dialog-title', onclick: (e) => e.stopPropagation() }, ...body);
  openLayer(dialog, closeBtn, close);
}

let layerKeys = null;
function closeLayer(opener) {
  sendDialog(layer);
  layer.replaceChildren();
  document.removeEventListener('keydown', layerKeys, true);
  // The tabs are drawn again on each reading, so the one pressed may be gone.
  (opener?.isConnected ? opener : document.querySelector(`[data-key="${opener?.dataset?.key}"]`))?.focus?.();
}

// A dialog over the page: Escape and a press outside close it, and Tab stays in it.
function openLayer(dialog, focusOn, close) {
  const backdrop = h('div', { class: 'wf-backdrop', onclick: close }, dialog);
  function onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Tab') {
      const items = [...dialog.querySelectorAll('a[href], button:not([disabled])')];
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      } else if (!dialog.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    }
  }
  layer.replaceChildren(backdrop);
  layerKeys = onKey;
  document.addEventListener('keydown', onKey, true);
  focusOn.focus();
}

// A phone's keyboard lies over the page: while it is up, the frame takes the height left above
// it, and the tabs go (phone.css), so that the box being written in stays in view.
const seen = window.visualViewport;
seen?.addEventListener('resize', () => {
  const up = phone() && window.innerHeight - seen.height * seen.scale > 120;
  document.documentElement.classList.toggle('wf-kb', up);
  if (up) document.documentElement.style.setProperty('--seen', `${seen.height}px`);
  else document.documentElement.style.removeProperty('--seen');
  if (up) window.scrollTo(0, 0);
});
// Some screens are laid out differently on a phone.
window.matchMedia?.(PHONE).addEventListener?.('change', () => refresh());

draw();
refresh();
