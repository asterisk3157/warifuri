// The Mac's screen on the phone (src/client/mac-screen.mjs serves this page). noVNC draws it and
// sends what is pressed; what the fingers mean is in touch.js. The user name and the password go
// to the Mac's Screen Sharing alone, and the password is dropped here as soon as it is handed
// over; keeping it is left to the phone's own passwords. What is typed is sent letter by letter, and kept nowhere.

import RFB from '/novnc/core/rfb.js';
import { createTouch, keepIn, moved } from '/touch.js';

const $ = (id) => document.getElementById(id);
const say = (text) => { $('say').textContent = text; };
let back = null;
let end = 0;
let rfb = null;
let live = false; // the Mac's screen is on the page
let over = false;
let tried = false; // a user name and a password were sent
let refused = false;

function controls(on) {
  live = on;
  $('zoom').disabled = $('keys').disabled = !on;
  if (!on) typed.blur();
}

function finish(text) {
  over = true;
  rfb = null;
  controls(false);
  $('login').hidden = $('again').hidden = true;
  $('left').textContent = '';
  $('picture').replaceChildren();
  say(text);
  $('close').textContent = back ? 'warifuri に戻る' : '閉じる';
}

function connect() {
  say('接続しています');
  $('again').hidden = true;
  $('picture').replaceChildren();
  layout();
  const mine = new RFB($('picture'), `wss://${location.host}/vnc`, { shared: true });
  rfb = mine;
  rfb.scaleViewport = true;
  rfb.focusOnClick = false;
  rfb.background = '#111418';
  rfb.addEventListener('credentialsrequired', () => {
    say('');
    $('login').hidden = false;
    ($('user').value ? $('password') : $('user')).focus();
  });
  rfb.addEventListener('connect', () => {
    say('');
    refused = false;
    controls(true);
  });
  // Refused before anything was sent, another try would only go round.
  rfb.addEventListener('securityfailure', () => { refused = tried; });
  rfb.addEventListener('disconnect', async () => {
    if (over || rfb !== mine) return;
    controls(false);
    $('login').hidden = true;
    const again = refused;
    refused = tried = false;
    if (again) {
      connect();
      $('login').querySelector('h1').textContent = 'ログインできませんでした';
      return;
    }
    // Cut off, as when the phone went to another app: the Mac may still be there.
    const state = await read().catch(() => null);
    if (over || rfb !== mine) return;
    if (!state) return finish('接続が切れました');
    say('接続が切れました');
    $('again').hidden = false;
  });
}
$('again').addEventListener('click', connect);

// The form goes on to be sent (without its fields, which have no names): it is what makes the
// phone offer to keep the password. So the field is emptied only after that.
$('login').addEventListener('submit', () => {
  tried = true;
  rfb?.sendCredentials({ username: $('user').value, password: $('password').value });
  $('password').blur();
  say('接続しています');
  setTimeout(() => {
    $('login').hidden = true;
    $('password').value = '';
  }, 0);
});

// ---- what is in sight ----

const box = $('screen');
const picture = $('picture');
let view = { z: 1, x: 0, y: 0 };
let wide = 0;

const canvas = () => picture.querySelector('canvas');
// The picture as it lies in #screen when not enlarged.
function pic() {
  const c = canvas()?.getBoundingClientRect();
  const p = picture.getBoundingClientRect();
  if (!c || !c.width) return { x: 0, y: 0, w: box.clientWidth, h: box.clientHeight };
  return { x: (c.left - p.left) / view.z, y: (c.top - p.top) / view.z, w: c.width / view.z, h: c.height / view.z };
}
function look(next) {
  view = keepIn(next, pic(), { w: box.clientWidth, h: box.clientHeight });
  picture.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.z})`;
  $('zoom').setAttribute('aria-pressed', String(view.z > 1.01));
}
// noVNC fits the Mac's screen into #picture. That stays as it is while the keyboard comes and
// goes, and is made anew when the phone is turned.
function layout() {
  const other = !typing() && view.z === 1 && picture.offsetHeight !== box.clientHeight;
  if (box.clientWidth !== wide || other || !live) {
    wide = box.clientWidth;
    view = { z: 1, x: 0, y: 0 };
    picture.style.transform = 'none';
    picture.style.width = `${wide}px`;
    picture.style.height = `${box.clientHeight}px`;
    requestAnimationFrame(() => requestAnimationFrame(() => look(view)));
    return;
  }
  look(view);
  if (pressed && document.body.classList.contains('typing')) show(pressed);
}
new ResizeObserver(layout).observe(box);

// 拡大: as high as the window, around what was pressed last.
$('zoom').addEventListener('click', () => {
  const p = pic();
  if (view.z > 1.01) return look({ z: 1, x: 0, y: 0 });
  look({ ...view, z: Math.max(2, box.clientHeight / p.h) });
  return show(pressed ?? { x: 0.5, y: 0.5 });
});

// Brings a point of the Mac's screen (0 to 1 each way) to the middle, as far as the edges allow.
function show(at) {
  const p = pic();
  look({ z: view.z, x: box.clientWidth / 2 - (p.x + at.x * p.w) * view.z, y: box.clientHeight / 2 - (p.y + at.y * p.h) * view.z });
}

// ---- fingers ----

let pressed = null; // where on the Mac's screen the last press was

// noVNC takes a mouse at the picture's own size: a point of the enlarged one is told as if it
// were not. Null beside the picture.
function place(p, edge = false) {
  const c = canvas()?.getBoundingClientRect();
  if (!c?.width) return null;
  let x = (p.x - c.left) / c.width;
  let y = (p.y - c.top) / c.height;
  if (!edge && (x < 0 || y < 0 || x > 1 || y > 1)) return null;
  x = Math.min(0.9999, Math.max(0, x));
  y = Math.min(0.9999, Math.max(0, y));
  return { x, y, clientX: c.left + (x * c.width) / view.z, clientY: c.top + (y * c.height) / view.z };
}
const mouse = (type, at, more, to = canvas()) => to?.dispatchEvent(new (type === 'wheel' ? WheelEvent : MouseEvent)(type, { bubbles: true, cancelable: true, clientX: at.clientX, clientY: at.clientY, ...more }));
function press(p, buttons) {
  const at = place(p);
  if (!at) return;
  pressed = { x: at.x, y: at.y };
  mark(p, 'on');
  mouse('mousemove', at, { buttons: 0 });
  mouse('mousedown', at, { buttons });
  // While a button is down noVNC listens at the window (setCapture).
  mouse('mouseup', at, { buttons: 0 }, window);
}
function mark(p, how) {
  const spot = $('spot');
  const b = box.getBoundingClientRect();
  spot.style.left = `${p.x - b.left}px`;
  spot.style.top = `${p.y - b.top}px`;
  spot.className = '';
  void spot.offsetWidth; // so that the same mark starts again
  spot.className = how;
}

let dragging = false;
const touch = createTouch({
  tap: (p) => press(p, 1),
  menu: (p) => press(p, 2),
  rest: (p) => mark(p, 'rest'),
  scroll: (p, dx, dy) => {
    const at = place(p);
    if (at) mouse('wheel', at, { deltaX: -dx, deltaY: -dy });
  },
  drag: (what, p) => {
    const at = place(p, true);
    if (!at) return;
    if (what === 'start') {
      dragging = Boolean(place(p));
      if (dragging) mouse('mousedown', at, { buttons: 1 });
    } else if (dragging) mouse(what === 'move' ? 'mousemove' : 'mouseup', at, { buttons: what === 'move' ? 1 : 0 }, window);
    if (what === 'end') {
      dragging = false;
      $('spot').className = '';
    } else mark(p, 'rest');
  },
  view: (center, factor, dx, dy) => {
    const b = box.getBoundingClientRect();
    look(moved(view, { x: center.x - b.left, y: center.y - b.top }, factor, dx, dy));
  },
});
// Taken before noVNC, which would send a pinch on to the Mac.
const points = (e) => [...e.touches].map((t) => ({ x: t.clientX, y: t.clientY }));
for (const [name, does] of Object.entries({
  touchstart: (e) => touch.start(points(e)), touchmove: (e) => touch.move(points(e)), touchend: (e) => touch.end(points(e)), touchcancel: () => touch.cancel(),
})) {
  box.addEventListener(name, (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (live) does(e);
  }, { capture: true, passive: false });
}
// Safari's own pinch, which would enlarge the whole page.
for (const name of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(name, (e) => e.preventDefault(), { passive: false });

// ---- キーボード ----

// What the phone's keyboard writes into a hidden field, sent letter by letter. Words made from
// kana go once they are chosen.
const typed = $('typed');
const KEYS = { esc: 0xff1b, tab: 0xff09, left: 0xff51, up: 0xff52, right: 0xff53, down: 0xff54, back: 0xff08, enter: 0xff0d };
// The keysym of a letter: Latin-1 is itself, the rest is Unicode with a mark.
const keysym = (ch) => (ch === '\n' ? KEYS.enter : ch.codePointAt(0) < 0x100 ? ch.codePointAt(0) : 0x01000000 + ch.codePointAt(0));
const send = (text) => {
  for (const ch of text) rfb?.sendKey(keysym(ch), null);
};
// One letter stands in the field, so that the phone has something to delete.
const reset = () => { typed.value = ' '; };
const typing = () => document.activeElement === typed;
$('keys').addEventListener('click', () => {
  if (typing()) return typed.blur();
  reset();
  return typed.focus({ preventScroll: true });
});
// The buttons leave the keyboard up.
for (const b of [$('keys'), ...$('extra').children]) b.addEventListener('mousedown', (e) => e.preventDefault());
for (const b of $('extra').children) b.addEventListener('click', () => rfb?.sendKey(KEYS[b.dataset.key], null));
for (const name of ['focus', 'blur']) {
  typed.addEventListener(name, () => {
    const on = name === 'focus';
    typed.value = on ? ' ' : '';
    $('extra').hidden = !on;
    $('keys').setAttribute('aria-pressed', String(on));
    document.body.classList.toggle('typing', on);
  });
}
typed.addEventListener('input', (e) => {
  if (e.isComposing) return;
  if (e.inputType?.startsWith('delete')) rfb?.sendKey(KEYS.back, null);
  else send(typed.value.slice(1));
  reset();
});
typed.addEventListener('compositionend', () => {
  send(typed.value.slice(1));
  reset();
});
// The phone's keyboard lies over the page: the page is as high as what is left.
const seen = window.visualViewport;
const fit = () => {
  const covered = window.innerHeight - seen.height > 80;
  document.body.style.height = covered ? `${seen.height}px` : '';
  document.body.style.top = covered ? `${seen.offsetTop}px` : '';
};
seen?.addEventListener('resize', fit);
seen?.addEventListener('scroll', fit);

// ---- the end ----

document.addEventListener('visibilitychange', () => document.body.classList.toggle('away', document.hidden));

$('close').addEventListener('click', async () => {
  if (!over) {
    const was = rfb;
    finish('操作を返しました');
    was?.disconnect();
    await fetch('/close', { method: 'POST' }).catch(() => {});
  }
  if (back) location.assign(back);
});

setInterval(() => {
  if (over || !end) return;
  const s = Math.max(0, Math.round((end - Date.now()) / 1000));
  $('left').textContent = `あと ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  if (s === 0) {
    const was = rfb;
    finish('時間が来たので閉じました');
    was?.disconnect();
  }
}, 500);

async function read() {
  const res = await fetch('/state', { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}
const state = await read();
back = state.back;
end = Date.now() + state.left_ms;
$('user').value = state.account ?? '';
connect();
