// The Linux screen on the phone: the page of the Mac's (src/client/mac-screen), with the work
// machine's window (KasmVNC, /web/desk/) in a frame of this origin. The person holds the controls
// while it is open (デスク took them), and gives them back with 操作を返す.
//
// KasmVNC's own page has no fingers for a phone that work like the Mac's, and speaks its own kind
// of VNC. So its page draws, and what hands.js makes of the fingers and the phone's keyboard is
// told to its canvas as a mouse and keys. What is typed is kept nowhere.

import { createHands } from './screen/hands.js';

const $ = (id) => document.getElementById(id);
const say = (text) => { $('say').textContent = text; };
const SRC = '/web/desk/?autoconnect=1&path=web/desk/websockify&resize=scale&idle_disconnect=1440' +
  '&clipboard_up=false&clipboard_down=false&clipboard_seamless=false';
const BACK = '/desk/linux';
const OPEN_MS = 15_000; // how long the window may take to show its screen
const TRY_MS = 20_000; // the phone's line may take a while to come back
const STALE_MS = 10_000; // out of sight for longer, a connection may be dead and not know it

let frame = null;
let opened = 0;
let live = false;
let over = false;
let asked = false; // an agent waits for 終わった
let spot = null; // the part of the screen to come back to
let since = 0; // when the connection was lost, while it is tried again

// ---- the window in the frame ----

const root = () => {
  try {
    return frame?.contentDocument?.documentElement ?? null;
  } catch {
    return null; // Not a page of this origin: an error of the browser.
  }
};
const canvas = () => root()?.querySelector('#noVNC_container canvas') ?? null;
const KEYS = { esc: 'Escape', tab: 'Tab', left: 'ArrowLeft', up: 'ArrowUp', right: 'ArrowRight', down: 'ArrowDown', back: 'Backspace', enter: 'Enter' };

const hands = createHands({
  // The frame is enlarged as a whole: inside it, the canvas keeps its size.
  rect(z) {
    const c = canvas()?.getBoundingClientRect();
    if (!c) return null;
    const f = frame.getBoundingClientRect();
    return { left: f.left + c.left * z, top: f.top + c.top * z, width: c.width * z, height: c.height * z };
  },
  mouse(type, at, more) {
    const to = canvas();
    if (!to) return;
    const c = to.getBoundingClientRect();
    const win = frame.contentWindow;
    // While a button is down KasmVNC listens at the window.
    const held = type === 'mouseup' || (type === 'mousemove' && more.buttons);
    (held ? win : to).dispatchEvent(new win[type === 'wheel' ? 'WheelEvent' : 'MouseEvent'](type, { bubbles: true, cancelable: true, clientX: c.left + at.x * c.width, clientY: c.top + at.y * c.height, ...more }));
  },
  key(name) {
    const win = frame?.contentWindow;
    for (const type of ['keydown', 'keyup']) canvas()?.dispatchEvent(new win.KeyboardEvent(type, { bubbles: true, cancelable: true, key: KEYS[name] ?? name }));
  },
});

function controls(on) {
  live = on;
  hands.live(on);
}

function connect() {
  say('接続しています');
  $('again').hidden = true;
  hands.layout();
  frame = document.createElement('iframe');
  frame.title = 'Linux の画面';
  frame.referrerPolicy = 'no-referrer';
  frame.src = SRC;
  opened = Date.now();
  size = '';
  $('picture').replaceChildren(frame);
}
function drop() {
  if (live) spot = hands.where();
  controls(false);
  frame = null;
  $('picture').replaceChildren();
}

// KasmVNC says how it stands with a class on its page. It is ready once the canvas has the size of
// the machine's screen, which is told a moment later.
let size = '';
setInterval(() => {
  if (over || !frame) return;
  const on = Boolean(root()?.classList.contains('noVNC_connected') && canvas()?.width);
  if (on && !live) {
    const c = canvas().getBoundingClientRect();
    const was = size;
    size = [c.x, c.y, c.width, c.height].join();
    if (size !== was) return;
    // Its own bar of buttons and its messages.
    for (const id of ['noVNC_control_bar_anchor', 'noVNC_keyboard_control']) root().querySelector(`#${id}`)?.style.setProperty('display', 'none', 'important');
    say('');
    since = 0;
    controls(true);
    if (spot) hands.back(spot);
    else hands.look();
    spot = null;
    if (matchMedia('(hover: hover) and (pointer: fine)').matches) canvas().focus();
  } else if (!on && (live || Date.now() - opened > OPEN_MS || root()?.classList.contains('noVNC_disconnected'))) {
    drop();
    const first = !since;
    since ||= Date.now();
    if (document.hidden) return;
    if (first) resume();
    else if (Date.now() - since < TRY_MS) setTimeout(resume, 1000);
    else lost();
  }
}, 200);

// ---- the connection ----

async function api(path, body) {
  const res = await fetch(`/web/api${path}`, {
    signal: AbortSignal.timeout(8000), ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (res.status === 401) location.replace(BACK);
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}
// Whether the person still holds the controls (another page may have given them back).
async function read() {
  const { screens, linux } = await api('/desk/screens');
  asked = Boolean(screens.find((s) => s.id === 'linux')?.ask);
  if (linux?.holder !== 'owner' && !over) finish('操作を返しました');
  return linux;
}

let resuming = false;
async function resume() {
  if (over || frame || resuming) return;
  resuming = true;
  $('again').hidden = true;
  say(since ? 'つなぎ直しています' : '接続しています');
  const linux = await read().catch(() => null);
  resuming = false;
  if (over || frame || document.hidden) return;
  if (linux?.available) connect();
  else {
    since ||= Date.now();
    if (Date.now() - since < TRY_MS) setTimeout(resume, 1000);
    else lost();
  }
}
function lost() {
  say('つながりません');
  $('again').hidden = false;
}
$('again').addEventListener('click', () => {
  since = Date.now();
  resume();
});

let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  document.body.classList.toggle('away', document.hidden);
  if (document.hidden) {
    hiddenAt = Date.now();
    return;
  }
  if (over) return;
  if (since) since = Date.now();
  if (live && Date.now() - hiddenAt > STALE_MS) {
    since = Date.now();
    drop();
  }
  if (!frame) resume();
});
setInterval(() => {
  if (!over && live && !document.hidden) read().catch(() => {});
}, 4000);

// ---- the end ----

function finish(text) {
  over = true;
  drop();
  $('again').hidden = true;
  say(text);
  $('close').textContent = 'warifuri に戻る';
}
$('close').addEventListener('click', async () => {
  if (!over) {
    $('close').disabled = true;
    try {
      // For an agent that waits, it is also 終わった (which gives the controls back).
      if (asked) await api('/desk/finish', { screen: 'linux' });
      else await api('/desk/control', { action: 'return' });
    } catch {
      $('close').disabled = false;
      say('返せませんでした');
      return;
    }
    $('close').disabled = false;
    finish('操作を返しました');
  }
  location.assign(BACK);
});

resume();
