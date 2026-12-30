// The frame of the Web screens: the sidebar, the card at its foot, the about dialog, and the
// reading every 30 seconds. Each screen (pages/*.js) gives { load(api), skeleton(ctx),
// render(data, ctx), nav?(ctx), busy?(), refreshMs?() (when it wants to be read more often) }.

import { h, icon, machinePicture, soonBadge, hhmm2, ago, phone, PHONE } from './ui.js';
import calendar from './pages/calendar.js';
import tasks from './pages/tasks.js';
import checks from './pages/checks.js';
import server from './pages/server.js';
import secretary from './pages/secretary.js';
import settings from './pages/settings.js';
import knowledge from './pages/knowledge.js';
import camera from './pages/camera.js';
import desk from './pages/desk.js';

const PAGES = { calendar, tasks, checks, server, secretary, knowledge, camera, desk, settings };
const NAME = location.pathname.split('/')[1] || 'calendar';
// The mark of a page opened once more (src/server/web.mjs) is not part of its address.
if (location.search === '?again') history.replaceState(history.state, '', location.pathname + location.hash);
const page = PAGES[NAME] ?? calendar;
const TITLES = { calendar: 'カレンダー', tasks: 'タスク', checks: '確認待ち', server: 'サーバー', secretary: '秘書', knowledge: 'ナレッジ', camera: 'カメラ', desk: 'デスク', settings: '設定' };
const REFRESH_MS = 30_000;
// How often the screens in use are asked about, so that a tab comes soon after work begins.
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

try {
  if (NAME !== 'settings') sessionStorage.setItem('wf.back', `/${NAME}`);
} catch {
  // Storage may be off; 戻る then goes to the calendar.
}
document.title = `warifuri · ${TITLES[NAME] ?? 'カレンダー'}`;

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
  return h('header', { class: 'wf-head' }, h('h1', { text: title }), updated, ...right);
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

// The pages with a tab of their own at the foot of a phone; the rest are under その他 there.
// サーバー takes the place of 秘書 while an AI outside is the secretary. デスク has one
// only while a screen there is in use, and is under その他 the rest of the time.
const isTab = (key) => ['calendar', 'tasks', 'checks', away() ? 'server' : 'secretary'].includes(key)
  || (key === 'desk' && screens().some((s) => s.working || s.needs_you || s.recent));

function navItem(key, label, iconName, badge = 0, badgeWhat = '新しい知らせ') {
  return h('a', { class: ['wf-nav-item', isTab(key) && 'wf-tab'], href: `/${key}`, aria: { current: NAME === key ? 'page' : undefined } }, icon(iconName), h('span', { text: label }),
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
function deskItem() {
  if (!screens().length && NAME !== 'desk') return soonItem('デスク', 'desk');
  const waits = screens().filter((s) => s.needs_you).length;
  const item = navItem('desk', 'デスク', 'desk', waits, '操作待ち');
  if (!waits && screens().some((s) => s.working)) item.append(h('span', { class: 'wf-nav-live', role: 'img', 'aria-label': '作業中' }));
  return item;
}

// The last tab of a phone (phone.css shows it only there): the screens without a tab.
const moreItem = () => h('button', {
  type: 'button', class: 'wf-nav-item wf-tab wf-phone', data: { key: 'nav-more' }, aria: { current: isTab(NAME) ? undefined : 'page', haspopup: 'dialog' },
  onclick: (e) => openMore(e.currentTarget),
}, icon('more'), h('span', { text: 'その他' }));

function renderNav() {
  if (page.nav) {
    nav.className = 'wf-nav-settings';
    // The tabs of a phone are here too; the list of the page is hidden there (phone.css).
    const tabs = [calendarItem(), tasksItem(), checksItem(), serverItem(), secretaryItem(), deskItem()].filter((t) => t?.classList.contains('wf-tab'));
    for (const t of tabs) t.classList.add('wf-phone');
    nav.replaceChildren(...page.nav(ctx()), card(), ...tabs, moreItem());
    return;
  }
  nav.className = '';
  // An item that is not shown is null: left out, so that it is not written as text.
  nav.replaceChildren(...[
    h('div', { class: 'wf-nav-gap' }), calendarItem(), tasksItem(), checksItem(), serverItem(), secretaryItem(),
    navItem('knowledge', 'ナレッジ', 'knowledge'), cameraItem(), deskItem(), settingsItem(), card(), moreItem(),
  ].filter(Boolean));
}

// What a screen gets to draw with.
function ctx() {
  return { about: state.about, offline: state.offline, first: state.first, now: new Date(), head, banner, api, rerender: draw, refresh, openAbout };
}

// Draws the screen again, keeping where each scroll box was and which control had focus.
function draw() {
  const scrolls = [...main.querySelectorAll('[data-scroll]')].map((el) => [el.dataset.scroll, el.scrollTop, el.scrollLeft]);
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
  if (focused) main.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
  if (state.data) state.first = false;
  renderNav();
}

let timer;
async function refresh() {
  clearTimeout(timer);
  try {
    const [about, data] = await Promise.all([api('/about'), page.load(api)]);
    Object.assign(state, { about, data, lastOk: new Date(), offline: false, login: false });
  } catch (err) {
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

// Between two readings of the page, only the screens in use are asked about, and the menu is
// drawn again when they changed. Not while the page is out of sight, nor where the page itself
// is read as often (page.refreshMs).
async function watchScreens() {
  if (document.hidden || state.offline || state.login || !screens().length || page.refreshMs?.()) return;
  try {
    const now = (await api('/screens')).screens;
    if (JSON.stringify(now) === JSON.stringify(screens())) return;
    state.about.screens = now;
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

// その他 on a phone: the screens without a tab, in a sheet from the bottom.
function openMore(opener) {
  const close = () => closeLayer(opener);
  const closeBtn = h('button', { type: 'button', class: 'wf-close', 'aria-label': '閉じる', onclick: close, text: '×' });
  const about = card(() => {
    close();
    openAbout({ type: 'server' }, opener);
  });
  openLayer(h('div', { class: 'wf-dialog wf-more', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wf-more-title', onclick: (e) => e.stopPropagation() },
    h('div', { class: 'wf-more-head' }, h('h2', { id: 'wf-more-title', text: 'その他' }), closeBtn),
    ...[serverItem(), navItem('knowledge', 'ナレッジ', 'knowledge'), cameraItem(), deskItem(), settingsItem()].filter((i) => i && !i.classList.contains('wf-tab')),
    about), closeBtn, close);
}

let layerKeys = null;
function closeLayer(opener) {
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
