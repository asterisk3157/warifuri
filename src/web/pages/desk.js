// デスク: the screens agents work on (src/desk/screens.mjs). /desk shows them all, and /desk/mac and
// /desk/linux one of them, whether anything goes on there or not.
//
// Both are the same card: the screen, what goes on, how it ended last time, and 操作する, which
// opens the screen over the whole page with the same buttons and the same fingers.
//   Mac    Its picture is never here. The Mac is asked to open its own page for a while
//          (src/client/mac-screen.mjs), and the browser goes there.
//   Linux  The screen of the work machine the secretary hands browser errands to: /web/desk/
//          (KasmVNC, passed on by this server) in a frame that only shows. 操作する takes the
//          controls (an errand that is running stops) and goes to /desk/linux/open (linux.js).
// Left without 操作を返す, a screen stays open: the card then has the way back, and 操作を返す.
//
// The server closes the open connection of the window when who holds the controls changes, so
// the frame is loaded again then. It is made once and kept: the page is drawn every few seconds,
// and a frame put back in the page would connect again.

import { h, skel, hhmm2 } from '../ui.js';

const only = () => location.pathname.split('/')[2] ?? null;
const title = () => ({ mac: 'Mac', linux: 'Linux' }[only()] ?? 'デスク');

const SRC = '/web/desk/?autoconnect=1&path=web/desk/websockify&resize=scale&idle_disconnect=1440' +
  '&clipboard_up=false&clipboard_down=false&clipboard_seamless=false';
const EVERY_MS = 4000;

let frame = null;
let frameFor = null; // who held the controls when the frame was loaded

function view(holder) {
  if (!frame) {
    frame = h('iframe', { title: 'Linux の画面', referrerpolicy: 'no-referrer', tabindex: '-1', inert: true });
  }
  if (frameFor !== holder) {
    frameFor = holder;
    frame.src = SRC;
  }
  return frame;
}

// This tab went to the Mac's page. Kept in the tab, so that no link from elsewhere can say 終わった.
const AWAY = 'warifuri-mac-away';
const away = {
  get: () => { try { return sessionStorage.getItem(AWAY) === '1'; } catch { return false; } },
  set: (on) => { try { if (on) sessionStorage.setItem(AWAY, '1'); else sessionStorage.removeItem(AWAY); } catch { /* Then 終わった is pressed by hand. */ } },
};

async function load(api) {
  latest = await api('/desk/screens');
  // Back from the Mac's page: 操作を返す there also says 終わった to the agent that waits.
  if (away.get() && latest.mac.state === 'closed') {
    away.set(false);
    if (latest.mac.why === 'returned' && latest.screens.some((s) => s.id === 'mac' && s.ask && !s.auto)) {
      await api('/desk/finish', { method: 'POST', body: { screen: 'mac' } }).then(async () => { latest = await api('/desk/screens'); }, () => { askError = true; });
    }
  }
  // Pressed here, and now open: on to the Mac's page.
  if (going && latest.mac.state !== 'asked') {
    going = false;
    if (latest.mac.url) {
      away.set(true);
      location.assign(latest.mac.url);
    }
  }
  return latest;
}

// ---- what an agent said about a screen ----

const inUse = (s) => s.working || s.needs_you || s.recent;
// The screens on this page: the one of the path, or all, those in use first.
function shownScreens(d) {
  const known = (id) => d.screens.find((s) => s.id === id) ?? { id, name: { mac: 'Mac', linux: 'Linux' }[id] };
  if (only()) return [known(only())];
  return [...d.screens].sort((a, b) => (b.needs_you ? 2 : inUse(b) ? 1 : 0) - (a.needs_you ? 2 : inUse(a) ? 1 : 0));
}

// What to do there, and 終わった when an agent waits to go on. The list of mac-admin ends by itself
// with the password: it can be given up.
let askError = false;
function askStrip(s, ctx) {
  if (!s.needs_you) return null;
  const done = s.ask ? h('button', {
    type: 'button', class: 'wf-btn-line', data: { key: `finish-${s.id}` }, text: s.auto ? 'やめる' : '終わった',
    onclick: async (e) => {
      e.currentTarget.disabled = true;
      askError = false;
      try {
        await ctx.api('/desk/finish', { method: 'POST', body: { screen: s.id } });
      } catch {
        askError = true;
      }
      await ctx.refresh();
    },
  }) : null;
  return h('div', { class: 'wf-desk-ask' }, h('p', null, h('span', { text: s.text }), askError && s.ask ? h('span', { class: 'wf-desk-ask-error', role: 'alert', text: '知らせられませんでした' }) : null), done);
}

const minutesAgo = (iso, now) => {
  const m = Math.max(0, Math.round((now - new Date(iso)) / 60000));
  return m < 1 ? 'いま' : m < 60 ? `${m}分前` : `${Math.floor(m / 60)}時間${m % 60 ? `${m % 60}分` : ''}前`;
};
const row = (label, text) => h('p', { class: 'wf-desk-line' }, label ? h('span', { class: 'wf-desk-label', text: label }) : null, h('span', { text }));

// ---- the card, the same for both ----

let going = false; // 操作する was pressed for the Mac on this page, and it has not answered yet
let pressing = null; // the screen whose button was just pressed
const errors = {}; // what a press failed with, by screen

// What an agent said, unless the screen has words of its own.
const saidState = (s) => (s.needs_you ? '操作待ち' : s.working ? '作業中' : '待機中');
function saidLine(s) {
  const what = [s.by, s.needs_you ? null : s.text, s.since ? minutesAgo(s.since, new Date()) : null].filter(Boolean).join(' · ');
  return what && inUse(s) ? row(null, what) : null;
}

const WHY = {
  no_answer: 'Mac から返事がありませんでした',
  macos_old: 'macOS が古いため開けません。Mac を更新してください',
  sharing_off: 'Mac の画面共有がオフです',
  serve_failed: 'Mac の Tailscale で開けませんでした',
};
const ENDED = { time: '時間が来たので閉じました', ended: '閉じました', returned: '操作を返しました' };

// Each screen in the card's terms: { state, lines, off: what stands in place of the picture, set,
// ready, open: the address to go back to, opening, hint }.
function macNow(s, mac) {
  const open = mac.state === 'open';
  const last = ENDED[mac.why] ? row('前回', `${hhmm2(new Date(mac.why_at))} ${ENDED[mac.why]}`) : null;
  return {
    state: open ? 'ユーザーが操作中' : saidState(s),
    lines: [saidLine(s) ?? last],
    off: !mac.can_open ? '画面を開く設定がまだありません' : open ? '画面は開いています' : mac.here ? '操作を始めると、画面が開きます' : 'Mac につながりません',
    set: mac.can_open, ready: mac.here, open: open ? mac.url : null, opening: mac.state === 'asked',
    hint: open ? `あと${Math.max(1, Math.ceil((new Date(mac.until) - Date.now()) / 60000))}分で閉じます`
      : mac.can_open && !mac.here ? 'スリープ中か、ネットワークが切れています' : WHY[mac.why] ?? '',
  };
}
function linuxNow(s, d) {
  if (!d) return { state: saidState(s), lines: [saidLine(s)], off: '画面を開く設定がまだありません', set: false };
  const owner = d.holder === 'owner';
  const last = d.last ? row('前回', `${hhmm2(new Date(d.last.ended_at))} 秘書の用事が${d.last.ok ? '成功' : '失敗'}`) : null;
  return {
    state: owner ? 'ユーザーが操作中' : d.holder === 'secretary' ? '秘書が操作中' : saidState(s),
    lines: [d.task ? row('秘書の用事', `${d.task.text} · ${minutesAgo(d.task.started_at, new Date()).replace('いま', 'たった今')}から`) : saidLine(s) ?? last],
    off: d.available ? null : 'Linux につながりません',
    set: true, ready: d.available, open: owner && d.available ? '/desk/linux/open' : null, held: owner,
    hint: d.holder === 'secretary' ? '操作を始めると、秘書の用事は止まります' : '',
  };
}
const nowOf = (s, d) => (s.id === 'mac' ? macNow(s, d.mac) : linuxNow(s, d.linux));

async function press(s, action, ctx) {
  pressing = s.id;
  delete errors[s.id];
  going = s.id === 'mac' && action === 'open';
  try {
    // Given back here: for an agent that waits, it is also 終わった (on Linux that gives back, too).
    const finish = action === 'close' && s.ask && !s.auto;
    if (finish) await ctx.api('/desk/finish', { method: 'POST', body: { screen: s.id } });
    if (action === 'cancel' || s.id === 'mac') await ctx.api('/desk/mac', { method: 'POST', body: { action: action === 'open' ? 'open' : 'close' } });
    else if (!finish) await ctx.api('/desk/control', { method: 'POST', body: { action: action === 'open' ? 'take' : 'return' } });
    if (s.id === 'linux' && action === 'open') location.assign('/desk/linux/open');
  } catch {
    going = false;
    errors[s.id] = action === 'open' ? '開けませんでした' : '返せませんでした';
  }
  pressing = null;
  await ctx.refresh();
}

function buttons(s, n, ctx) {
  const button = (label, action, primary, disabled = false) =>
    h('button', { type: 'button', class: primary ? 'wf-btn-primary' : 'wf-btn-line', disabled: disabled || pressing === s.id, data: { key: `${s.id}-${label}` }, text: label, onclick: action && (() => press(s, action, ctx)) });
  if (!n.set) return [];
  if (n.opening) return [button('開いています', null, true, true), button('やめる', 'cancel', false)];
  if (n.open) return [h('a', { class: 'wf-btn-primary', href: n.open, rel: 'noreferrer', text: '操作に戻る', onclick: (e) => {
      if (s.id === 'mac') return away.set(true);
      // A page of its own, which app.js would take for a tab.
      e.preventDefault();
      return location.assign(n.open);
    },
  }), button('操作を返す', 'close', false)];
  if (n.held) return [button('操作を返す', 'close', false)];
  return [button('操作する', 'open', true, !n.ready)];
}

// The words and buttons of a card, made again only when something on them changed, so that a
// button keeps its focus. The frame of Linux stays as it is.
function fill(part, s, d, ctx) {
  const key = JSON.stringify([s, s.id === 'mac' ? d.mac : d.linux, going, pressing, errors[s.id], askError, Math.floor(Date.now() / 20000)]);
  if (part.info.dataset.key === key) return;
  part.info.dataset.key = key;
  const n = nowOf(s, d);
  if (n.off) part.box.replaceChildren(h('p', { class: 'wf-desk-off', text: n.off }));
  part.info.replaceChildren(...[
    askStrip(s, ctx),
    h('div', { class: 'wf-desk-status' }, h('div', { class: 'wf-desk-name' }, h('h2', { text: s.name }), h('p', { class: 'wf-desk-who', text: n.state })), ...n.lines),
    h('div', { class: 'wf-desk-act' }, ...buttons(s, n, ctx), h('p', { class: 'wf-desk-hint', role: errors[s.id] ? 'alert' : undefined, text: errors[s.id] ?? n.hint ?? '' })),
  ].filter(Boolean));
}

let latest = null;
let shown = null; // { sig, parts: [{ id, el, box, info }], ctx } of what is on the page
const sig = (d) => JSON.stringify([shownScreens(d).map((s) => s.id), d.linux && [d.linux.available, d.linux.holder], d.logins == null]);

// The way to the logins, with a mark while one waits for the person.
function markLogins(link, waiting) {
  link.className = waiting ? 'wf-btn-primary' : 'wf-btn-line';
  link.textContent = waiting ? 'ログインの許可' : 'ログイン';
}

function render(d, ctx) {
  const parts = shownScreens(d).map((s) => {
    const box = h('div', { class: 'wf-desk-view' });
    const info = h('div', { class: 'wf-desk-info' });
    if (s.id === 'linux') {
      if (d.linux?.available) box.append(view(d.linux.holder));
      else frame = frameFor = null;
    }
    const part = { id: s.id, box, info, el: h('section', { class: 'wf-surface wf-desk' }, box, info) };
    fill(part, s, d, ctx);
    return part;
  });
  const link = d.logins === null || d.logins === undefined ? null : h('a', { href: '/logins' });
  if (link) markLogins(link, d.logins);
  shown = { sig: sig(d), parts, ctx, link };
  return h('div', { class: 'wf-page-scroll', data: { scroll: 'desk' } }, ctx.head(title(), ...(link ? [h('span', { class: 'wf-head-gap' }), link] : [])), ctx.banner(), ...parts.map((p) => p.el));
}

function skeleton(ctx) {
  return h('div', { class: 'wf-page-scroll' }, ctx.head(title()), ctx.banner(),
    h('section', { class: 'wf-surface wf-desk', 'aria-busy': 'true' },
      h('div', { class: 'wf-desk-view' }, skel('100%', '100%', { borderRadius: '0' })),
      h('div', { class: 'wf-desk-info' }, skel('180px', '18px'))));
}

// While the same screens are here and the frame stays as it is (the same holder, still
// reachable), the page is not drawn again: only the cards' words and buttons are filled anew.
// A frame moved in the page would connect again.
function busy() {
  if (!shown || !latest || sig(latest) !== shown.sig || shown.parts.some((p) => !p.el.isConnected)) return false;
  if (shown.link) markLogins(shown.link, latest.logins);
  for (const p of shown.parts) fill(p, shownScreens(latest).find((x) => x.id === p.id), latest, shown.ctx);
  return true;
}

// Left for another screen (app.js): what was pressed there is over.
function leave() {
  going = false;
  for (const id of Object.keys(errors)) delete errors[id];
}

export default { load, render, skeleton, busy, leave, refreshMs: () => (latest?.mac.state === 'asked' ? 1000 : EVERY_MS) };
