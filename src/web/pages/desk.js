// デスク: the screens agents work on (src/desk/screens.mjs). /desk shows them all, and /desk/mac and
// /desk/linux one of them, whether anything goes on there or not.
//
// Mac is a card: what goes on, and a button. Its picture is never here: pressed, the Mac is asked
// to open its own page for a while (src/client/mac-screen.mjs), and the browser goes there.
//
// Linux is the screen of the work machine the secretary hands browser errands to, and who holds
// its controls. The screen itself is /web/desk/ (KasmVNC, passed on by this server)
// in a frame. While the secretary or nobody holds the controls the frame only shows; the person
// takes them with 引き継ぐ (an errand that is running stops) and gives them back with 秘書に返す.
// The server closes the open connection of the window when who holds the controls changes, so
// the frame is loaded again then.
//
// The frame is made once and kept: the page is drawn every few seconds, and a frame put back
// in the page would connect again.
//
// On a phone, 大きく表示 lays the screen over everything (on its side when the phone is upright),
// with the buttons below or beside it. Only classes change, so the frame stays connected.

import { h, skel, hhmm2 } from '../ui.js';

const only = () => location.pathname.split('/')[2] ?? null;
const title = () => ({ mac: 'Mac', linux: 'Linux' }[only()] ?? 'デスク');

const SRC = '/web/desk/?autoconnect=1&path=web/desk/websockify&resize=scale&idle_disconnect=1440' +
  '&clipboard_up=false&clipboard_down=false&clipboard_seamless=false';
const EVERY_MS = 4000;

let frame = null;
let frameFor = null; // who held the controls when the frame was loaded
let busyPress = false;
let pressError = '';
let large = false; // 大きく表示, on a phone (phone.css)

function view(holder) {
  if (!frame) {
    frame = h('iframe', { title: 'デスクの画面', referrerpolicy: 'no-referrer', allow: 'clipboard-read; clipboard-write' });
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
    if (latest.mac.why === 'returned' && latest.screens.some((s) => s.id === 'mac' && s.ask)) {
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

// What to do there, and 終わった when an agent waits to go on.
let askError = false;
function askStrip(s, ctx) {
  if (!s.needs_you) return null;
  const done = s.ask ? h('button', {
    type: 'button', class: 'wf-btn-line', data: { key: `finish-${s.id}` }, text: '終わった',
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

function saidLines(s, now) {
  const out = [h('p', { class: 'wf-desk-who', text: s.needs_you ? '操作待ち' : s.working ? '作業中' : '待機中' })];
  const what = [s.by, s.needs_you ? null : s.text, s.since ? minutesAgo(s.since, now) : null].filter(Boolean).join(' · ');
  if (what && inUse(s)) out.push(h('p', { class: 'wf-desk-line' }, h('span', { text: what })));
  return out;
}

// ---- Mac ----

let going = false; // 開く was pressed on this page, and the Mac has not answered yet
let macError = '';
const WHY = {
  no_answer: 'Mac から返事がありませんでした',
  time: '時間が来たので閉じました',
  ended: '閉じました',
  returned: '操作を返しました',
  macos_old: 'macOS が古いため開けません。Mac を更新してください',
  sharing_off: 'Mac の画面共有がオフです',
  serve_failed: 'Mac の Tailscale で開けませんでした',
};

function fillMac(el, s, mac, ctx) {
  const key = JSON.stringify([askError, s, mac, going, macError, Math.floor(Date.now() / 20000)]);
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  const press = async (action) => {
    going = action === 'open';
    macError = '';
    try {
      // Given back here: for an agent that waits, it is also 終わった (which closes the screen).
      if (action === 'close' && mac.state === 'open' && s.ask) await ctx.api('/desk/finish', { method: 'POST', body: { screen: 'mac' } });
      else await ctx.api('/desk/mac', { method: 'POST', body: { action } });
    } catch {
      going = false;
      macError = action === 'open' ? '開けませんでした' : '返せませんでした';
    }
    await ctx.refresh();
  };
  const button = (label, onclick, { primary = true, disabled = false } = {}) =>
    h('button', { type: 'button', class: primary ? 'wf-btn-primary' : 'wf-btn-line', disabled, data: { key: `mac-${label}` }, text: label, onclick });
  let acts = [];
  let hint = macError || (mac.why ? WHY[mac.why] ?? '' : '');
  if (mac.state === 'open') {
    acts = [h('a', { class: 'wf-btn-primary', href: mac.url, rel: 'noreferrer', text: '操作に戻る', onclick: () => away.set(true) }), button('操作を返す', () => press('close'), { primary: false })];
    hint = `あと${Math.max(1, Math.ceil((new Date(mac.until) - Date.now()) / 60000))}分で閉じます`;
  } else if (mac.state === 'asked') {
    acts = [button('開いています', null, { disabled: true }), button('やめる', () => press('close'), { primary: false })];
  } else if (!mac.can_open) hint = '画面を開く設定がまだありません';
  else {
    acts = [button('Mac を操作する', () => press('open'), { disabled: !mac.here })];
    if (!mac.here) hint = 'Mac につながりません。スリープ中か、ネットワークが切れています';
  }
  el.replaceChildren(...[
    askStrip(s, ctx),
    h('div', { class: 'wf-desk-info' },
      h('div', { class: 'wf-desk-status' }, only() ? null : h('h2', { text: s.name }), ...saidLines(s, new Date())),
      h('div', { class: 'wf-desk-act' }, ...acts, h('p', { class: 'wf-desk-hint', role: macError ? 'alert' : undefined, text: hint }))),
  ].filter(Boolean));
}

// ---- Linux ----

const minutesAgo = (iso, now) => {
  const m = Math.max(0, Math.round((now - new Date(iso)) / 60000));
  return m < 1 ? 'いま' : m < 60 ? `${m}分前` : `${Math.floor(m / 60)}時間${m % 60 ? `${m % 60}分` : ''}前`;
};

function statusLines(d, now) {
  const who = d.holder === 'owner' ? 'ユーザーが操作中' : d.holder === 'secretary' ? '秘書が操作中' : '待機中';
  const out = [h('p', { class: 'wf-desk-who', text: who })];
  if (d.task) out.push(h('p', { class: 'wf-desk-line' }, h('span', { class: 'wf-desk-label', text: '秘書の用事' }), h('span', { text: `${d.task.text} · ${minutesAgo(d.task.started_at, now)}から` })));
  else if (d.last) out.push(h('p', { class: 'wf-desk-line' }, h('span', { class: 'wf-desk-label', text: '前の用事' }), h('span', { text: `${hhmm2(new Date(d.last.ended_at))} ${d.last.ok ? '成功' : '失敗'}` })));
  return out;
}

// The side of the screen: who holds the controls, the errand, and the button. Filled again
// in place on each reading, so that the frame is not put back in the page.
function fillInfo(info, d, ctx, s) {
  // Made again only when something on it changed, so that the button keeps its focus.
  const key = JSON.stringify([askError, s, d.available, d.holder, d.task, d.last, busyPress, pressError, large, Math.floor(Date.now() / 60000)]);
  if (info.dataset.key === key) return;
  info.dataset.key = key;
  const owner = d.holder === 'owner';
  const button = h('button', {
    type: 'button', class: owner ? 'wf-btn-line' : 'wf-btn-primary', disabled: busyPress || !d.available,
    text: owner ? '秘書に返す' : '引き継ぐ',
  });
  const hint = h('p', { class: 'wf-desk-hint' });
  const say = (text, alert = false) => {
    hint.textContent = text;
    if (alert) hint.setAttribute('role', 'alert');
    else hint.removeAttribute('role');
  };
  say(pressError || (owner ? 'マウスとキーボードで操作できます' : d.holder === 'secretary' ? '引き継ぐと、秘書の用事は止まります' : ''), Boolean(pressError));
  button.onclick = async () => {
    busyPress = true;
    pressError = '';
    button.disabled = true;
    try {
      await ctx.api('/desk/control', { method: 'POST', body: { action: owner ? 'return' : 'take' } });
    } catch {
      pressError = owner ? '秘書に返せませんでした' : '引き継げませんでした';
    }
    busyPress = false;
    await ctx.refresh();
  };
  const size = d.available || large ? h('button', {
    type: 'button', class: 'wf-btn-line wf-desk-size', data: { key: 'desk-size' }, text: large ? '閉じる' : '大きく表示',
    onclick: () => {
      large = !large;
      info.parentElement.classList.toggle('wf-desk-large', large);
      fillInfo(info, d, ctx, s);
      info.querySelector('.wf-desk-size')?.focus();
    },
  }) : null;
  // What the desk itself knows (an errand, who holds it), or else what an agent said.
  const lines = d.holder === 'none' && !d.task && inUse(s) ? saidLines(s, new Date()) : statusLines(d, new Date());
  info.replaceChildren(...[askStrip(s, ctx)].filter(Boolean), h('div', { class: 'wf-desk-status' }, only() ? null : h('h2', { text: s.name }), ...lines), h('div', { class: 'wf-desk-act' }, button, size, hint));
}

let latest = null;
let shown = null; // { sig, parts: [{ id, el }], ctx } of what is on the page
const sig = (d) => JSON.stringify([shownScreens(d).map((s) => s.id), d.linux && [d.linux.available, d.linux.holder]]);

function linuxCard(d, s, ctx) {
  const info = h('div', { class: 'wf-desk-info' });
  if (!d) {
    // An agent works there, but its window is not set: only what it said.
    info.append(...[askStrip(s, ctx), h('div', { class: 'wf-desk-status' }, only() ? null : h('h2', { text: s.name }), ...saidLines(s, new Date()))].filter(Boolean));
    return { el: h('section', { class: 'wf-surface wf-desk wf-desk-card' }, info), info: null };
  }
  const box = h('div', { class: 'wf-desk-view' });
  if (!d.available) {
    frame = null;
    frameFor = null;
    box.append(h('p', { class: 'wf-desk-off', text: 'デスクにつながりません' }));
  } else {
    box.append(view(d.holder));
  }
  fillInfo(info, d, ctx, s);
  return { el: h('section', { class: ['wf-surface wf-desk', large && 'wf-desk-large'] }, box, info), info };
}

function render(d, ctx) {
  const parts = shownScreens(d).map((s) => {
    if (s.id === 'linux') return { id: s.id, ...linuxCard(d.linux, s, ctx) };
    const el = h('section', { class: 'wf-surface wf-desk wf-desk-card' });
    fillMac(el, s, d.mac, ctx);
    return { id: s.id, el, info: el };
  });
  shown = { sig: sig(d), parts, ctx };
  return h('div', { class: 'wf-page-scroll', data: { scroll: 'desk' } }, ctx.head(title()), ctx.banner(), ...parts.map((p) => p.el));
}

function skeleton(ctx) {
  return h('div', { class: 'wf-page-scroll' }, ctx.head(title()), ctx.banner(),
    h('section', { class: 'wf-surface wf-desk', 'aria-busy': 'true' },
      only() === 'mac' ? null : h('div', { class: 'wf-desk-view' }, skel('100%', '100%', { borderRadius: '0' })),
      h('div', { class: 'wf-desk-info' }, skel('180px', '18px'))));
}

// While the same screens are here and the frame stays as it is (the same holder, still
// reachable), the page is not drawn again: only the cards' words and buttons are filled anew.
// A frame moved in the page would connect again.
function busy() {
  if (!shown || !latest || sig(latest) !== shown.sig || shown.parts.some((p) => !p.el.isConnected || !p.info)) return false;
  for (const p of shown.parts) {
    const s = shownScreens(latest).find((x) => x.id === p.id);
    if (p.id === 'linux') fillInfo(p.info, latest.linux, shown.ctx, s);
    else fillMac(p.el, s, latest.mac, shown.ctx);
  }
  return true;
}

// Left for another screen (app.js): what was pressed there is over.
function leave() {
  large = false;
  going = false;
  pressError = '';
}

export default { load, render, skeleton, busy, leave, refreshMs: () => (latest?.mac.state === 'asked' ? 1000 : EVERY_MS) };
