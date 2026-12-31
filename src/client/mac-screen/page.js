// The Mac's screen on the phone (src/client/mac-screen.mjs serves this page). noVNC draws it and
// sends what is pressed; what the fingers do is in hands.js. The user name and the password go
// to the Mac's Screen Sharing alone. They stay in this page's memory while the screen is open, to
// connect again after the person was in another app, and are written nowhere; keeping the password
// for good is left to the phone's own passwords. What is typed is sent letter by letter, and kept nowhere.

import RFB from '/novnc/core/rfb.js';
import { createHands } from '/hands.js';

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
  hands.live(on);
}

function finish(text) {
  over = true;
  rfb = null;
  kept = sent = null;
  $('password').value = '';
  controls(false);
  $('login').hidden = $('again').hidden = $('ask').hidden = true;
  $('left').textContent = '';
  $('picture').replaceChildren();
  say(text);
  $('close').textContent = back ? 'warifuri に戻る' : '閉じる';
}

function connect() {
  say('接続しています');
  $('again').hidden = true;
  $('picture').replaceChildren();
  hands.layout();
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
    fetch('/live', { method: 'POST' }).catch(() => {});
    if (spot) {
      hands.back(spot);
      spot = null;
    }
    new ResizeObserver(() => hands.look()).observe(canvas()); // the Mac's screen took another size
  });
  // Refused before anything was sent, another try would only go round.
  rfb.addEventListener('securityfailure', () => { refused = tried; });
  rfb.addEventListener('disconnect', async () => {
    if (over || rfb !== mine) return;
    if (live) spot = hands.where();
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
    showAsk(state);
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

// ---- fingers and keyboard ----

const canvas = () => $('picture').querySelector('canvas');
const KEYS = { esc: 0xff1b, tab: 0xff09, left: 0xff51, up: 0xff52, right: 0xff53, down: 0xff54, back: 0xff08, enter: 0xff0d };
// The keysym of a letter: Latin-1 is itself, the rest is Unicode with a mark.
const keysym = (ch) => (ch.codePointAt(0) < 0x100 ? ch.codePointAt(0) : 0x01000000 + ch.codePointAt(0));
const hands = createHands({
  rect: () => canvas()?.getBoundingClientRect() ?? null,
  // noVNC takes a mouse at the picture's own size: a point of the enlarged one is told as if it
  // were not. While a button is down it listens at the window (setCapture).
  mouse(type, at, more, z) {
    const c = canvas()?.getBoundingClientRect();
    if (!c) return;
    const to = type === 'mouseup' || (type === 'mousemove' && more.buttons) ? window : canvas();
    to.dispatchEvent(new (type === 'wheel' ? WheelEvent : MouseEvent)(type, { bubbles: true, cancelable: true, clientX: c.left + (at.x * c.width) / z, clientY: c.top + (at.y * c.height) / z, ...more }));
  },
  key: (name) => rfb?.sendKey(KEYS[name] ?? keysym(name), null),
});

// ---- what an agent waits for ----

// An ask has 終わった, and the screen stays open for the next one. What mac-admin asks shows its
// list, and ends by itself once the password was typed into the Mac's own window.
let asked = '{}'; // what is shown
let hidden = null; // what the person closed
function showAsk({ ask = null, admin = null }) {
  const now = JSON.stringify({ ask, admin });
  if (now === asked) return;
  const was = JSON.parse(asked);
  asked = now;
  if (ask || admin) {
    hidden = null;
    $('what').textContent = admin ? `${admin.title}。Mac に出る画面にパスワードを入力すると、次の操作をまとめて行います` : ask;
  } else if (was.admin) note('Claude に結果を伝えました');
  else if ($('done').hidden === false) hidden = now; // taken back by the agent
  $('list').replaceChildren(...(admin?.lines ?? []).map((line) => Object.assign(document.createElement('li'), { textContent: line })));
  $('done').hidden = !ask || Boolean(admin);
  $('hide').hidden = !$('done').hidden;
  $('ask').hidden = hidden === now;
}
function note(text) {
  $('what').textContent = text;
  $('list').replaceChildren();
  $('done').hidden = true;
  $('hide').hidden = $('ask').hidden = false;
}
$('hide').addEventListener('click', () => {
  hidden = asked;
  $('ask').hidden = true;
});
$('done').addEventListener('click', async () => {
  $('done').disabled = true;
  const res = await fetch('/done', { method: 'POST' }).catch(() => null);
  $('done').disabled = false;
  if (!res?.ok) {
    $('what').textContent = '伝えられませんでした。もう一度押してください';
    return;
  }
  asked = JSON.stringify({ ask: null, admin: null });
  note('Claude に伝えました。画面を使う作業は、操作を返すと始まります');
});
setInterval(async () => {
  if (!live || document.hidden) return;
  const state = await read().catch(() => null);
  if (state && live) showAsk(state);
}, 2000);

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
    spot = hands.where();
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
showAsk(state);
connect();
