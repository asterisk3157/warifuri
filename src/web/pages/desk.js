// デスク: the screen of the work machine the secretary hands browser errands to (src/desk), and
// who holds its controls. The screen itself is /web/desk/ (KasmVNC, passed on by this server)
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

async function load(api) {
  latest = await api('/desk');
  return latest;
}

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
function fillInfo(info, d, ctx) {
  // Made again only when something on it changed, so that the button keeps its focus.
  const key = JSON.stringify([d.available, d.holder, d.task, d.last, busyPress, pressError, large, Math.floor(Date.now() / 60000)]);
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
      fillInfo(info, d, ctx);
      info.querySelector('.wf-desk-size')?.focus();
    },
  }) : null;
  info.replaceChildren(h('div', { class: 'wf-desk-status' }, ...statusLines(d, new Date())), h('div', { class: 'wf-desk-act' }, button, size, hint));
}

let latest = null;
let shown = null; // { available, holder, info, ctx } of what is on the page
const sig = (d) => `${d.available}/${d.holder}`;

function render(d, ctx) {
  const box = h('div', { class: 'wf-desk-view' });
  if (!d.available) {
    frame = null;
    frameFor = null;
    box.append(h('p', { class: 'wf-desk-off', text: 'デスクにつながりません' }));
  } else {
    box.append(view(d.holder));
  }
  const info = h('div', { class: 'wf-desk-info' });
  fillInfo(info, d, ctx);
  shown = { sig: sig(d), info, ctx };
  return h('div', { class: 'wf-page-scroll', data: { scroll: 'desk' } }, ctx.head('デスク'), ctx.banner(),
    h('section', { class: ['wf-surface wf-desk', large && 'wf-desk-large'] }, box, info));
}

function skeleton(ctx) {
  return h('div', { class: 'wf-page-scroll' }, ctx.head('デスク'), ctx.banner(),
    h('section', { class: 'wf-surface wf-desk', 'aria-busy': 'true' },
      h('div', { class: 'wf-desk-view' }, skel('100%', '100%', { borderRadius: '0' })),
      h('div', { class: 'wf-desk-info' }, skel('180px', '18px'))));
}

// While the frame stays as it is (the same holder, still reachable), the page is not drawn
// again: only the side is filled anew. A frame moved in the page would connect again.
function busy() {
  if (!shown || !latest || !shown.info.isConnected || sig(latest) !== shown.sig) return false;
  fillInfo(shown.info, latest, shown.ctx);
  return true;
}

export default { load, render, skeleton, busy, refreshMs: () => EVERY_MS };
