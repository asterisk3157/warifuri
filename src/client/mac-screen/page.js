// The Mac's screen on the phone (src/client/mac-screen.mjs serves this page). noVNC draws it and
// sends what is pressed; what the fingers mean is in touch.js. The user name and the password go
// to the Mac's Screen Sharing alone. They stay in this page's memory while the screen is open, to
// connect again after the person was in another app, and are written nowhere; keeping the password
// for good is left to the phone's own passwords. What is typed is sent letter by letter, and kept nowhere.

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
let kept = null; // { username, password } the Mac took, until the page or the screen is closed
let sent = null; // the ones it has not answered yet
let spot = null; // { z, at, pressed }: the part of the screen to come back to
let since = 0; // when the connection was lost, while it is tried again
const TRY_MS = 20_000; // the phone's line may take a while to come back

function controls(on) {
  live = on;
  $('zoom').disabled = $('keys').disabled = !on;
  if (!on) typed.blur();
}

function finish(text) {
  over = true;
  rfb = null;
  kept = sent = null;
  $('password').value = '';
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
    if (kept) {
      tried = true;
      mine.sendCredentials(kept);
      return;
    }
    say('');
    $('login').hidden = false;
    ($('user').value ? $('password') : $('user')).focus();
  });
  rfb.addEventListener('connect', () => {
    say('');
    refused = false;
    since = 0;
    kept = sent ?? kept;
    sent = null;
    controls(true);
    if (spot) {
      const was = spot;
      spot = null;
      pressed = was.pressed;
      // noVNC first fits the picture into the page, and measures it as it is drawn: enlarged by
      // then, it would come out enlarged twice.
      frames(6, () => {
        if (rfb !== mine || !live) return;
        look({ ...view, z: was.z });
        if (was.z > 1) show(was.at);
      });
    }
    new ResizeObserver(() => look(view)).observe(canvas()); // the Mac's screen took another size
  });
  // Refused before anything was sent, another try would only go round.
  rfb.addEventListener('securityfailure', () => { refused = tried; });
  rfb.addEventListener('disconnect', async () => {
    if (over || rfb !== mine) return;
    if (live) spot = { ...middle, pressed };
    controls(false);
    $('login').hidden = true;
    const again = refused;
    refused = tried = false;
    sent = null;
    if (again) {
      kept = null;
      connect();
      $('login').querySelector('h1').textContent = 'ログインできませんでした';
      return;
    }
    // Cut off, as when the phone went to another app, which stops this page: tried again by
    // itself, once the page is in sight. The Mac waits a while (AWAY_MS in mac-screen.mjs).
    rfb = null;
    const first = !since;
    since ||= Date.now();
    if (document.hidden) return;
    if (first) resume();
    else if (Date.now() - since < TRY_MS) setTimeout(resume, 1000);
    else lost();
  });
}
$('again').addEventListener('click', () => {
  since = Date.now();
  resume();
});

let resuming = false;
async function resume() {
  if (over || rfb || resuming) return;
  resuming = true;
  $('again').hidden = true;
  say('つなぎ直しています');
  const state = await read().catch(() => null);
  resuming = false;
  if (over || rfb || document.hidden) return;
  if (state) {
    end = Date.now() + state.left_ms;
    connect();
  } else if (Date.now() - since < TRY_MS) setTimeout(resume, 1000);
  else lost();
}
// The Mac closed it, or cannot be reached.
function lost() {
  say('つながりません。Mac の画面が閉じたときは、warifuri から開き直してください');
  $('again').hidden = false;
}

// The form goes on to be sent (without its fields, which have no names): it is what makes the
// phone offer to keep the password. So the field is emptied only after that.
$('login').addEventListener('submit', () => {
  tried = true;
  sent = { username: $('user').value, password: $('password').value };
  rfb?.sendCredentials(sent);
  $('password').blur();
  say('接続しています');
  setTimeout(() => {
    $('login').hidden = true;
    $('password').value = '';
  }, 0);
});

// ---- what is in sight ----

const frames = (n, then) => { if (n) requestAnimationFrame(() => frames(n - 1, then)); else then(); };

const box = $('screen');
const picture = $('picture');
let view = { z: 1, x: 0, y: 0 };
let wide = 0;
let middle = { z: 1, at: { x: 0.5, y: 0.5 } }; // what is in the middle; the picture is gone by the time a cut is told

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
  if (!live || !canvas()) return;
  const p = pic();
  middle = { z: view.z, at: { x: ((box.clientWidth / 2 - view.x) / view.z - p.x) / p.w, y: ((box.clientHeight / 2 - view.y) / view.z - p.y) / p.h } };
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

// Out of sight for long, a connection may be dead and not know it: it is made anew.
const STALE_MS = 10_000;
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  document.body.classList.toggle('away', document.hidden);
  if (document.hidden) {
    hiddenAt = Date.now();
    return;
  }
  if (over) return;
  if (since) since = Date.now();
  if (rfb && live && Date.now() - hiddenAt > STALE_MS) {
    since = Date.now();
    const was = rfb;
    spot = { ...middle, pressed };
    controls(false);
    rfb = null;
    was.disconnect();
  }
  if (!rfb && since) resume();
});
window.addEventListener('pagehide', () => { kept = sent = null; });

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
