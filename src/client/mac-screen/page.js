// The Mac's screen on the phone (src/client/mac-screen.mjs serves this page). noVNC draws it and
// sends the taps. The user name and the password go to the Mac's Screen Sharing alone, and are
// dropped here as soon as they are handed over.

import RFB from '/novnc/core/rfb.js';

const $ = (id) => document.getElementById(id);
const say = (text) => { $('say').textContent = text; };
let back = null;
let end = 0;
let rfb = null;
let over = false;
let tried = false; // a user name and a password were sent
let refused = false;

function finish(text) {
  over = true;
  rfb = null;
  $('login').hidden = true;
  $('zoom').disabled = $('keys').disabled = true;
  $('left').textContent = '';
  $('screen').replaceChildren();
  say(text);
  $('close').textContent = back ? 'warifuri に戻る' : '閉じる';
}

function connect() {
  say('接続しています');
  rfb = new RFB($('screen'), `wss://${location.host}/vnc`, { shared: true });
  rfb.scaleViewport = true;
  rfb.showDotCursor = true;
  rfb.background = '#111418';
  rfb.addEventListener('credentialsrequired', () => {
    say('');
    $('login').hidden = false;
    ($('user').value ? $('password') : $('user')).focus();
  });
  rfb.addEventListener('connect', () => {
    say('');
    refused = false;
    $('zoom').disabled = $('keys').disabled = false;
  });
  // Refused before anything was sent, another try would only go round.
  rfb.addEventListener('securityfailure', () => { refused = tried; });
  rfb.addEventListener('disconnect', () => {
    if (over) return;
    if (refused) {
      refused = tried = false;
      connect();
      $('login').querySelector('h1').textContent = 'ログインできませんでした';
      return;
    }
    finish('接続が切れました');
  });
}

$('login').addEventListener('submit', (e) => {
  e.preventDefault();
  tried = true;
  rfb?.sendCredentials({ username: $('user').value, password: $('password').value });
  $('password').value = '';
  $('login').hidden = true;
  say('接続しています');
});

// 拡大: the screen at its own size, moved with a finger; a tap still presses.
$('zoom').addEventListener('click', () => {
  const on = $('zoom').getAttribute('aria-pressed') !== 'true';
  $('zoom').setAttribute('aria-pressed', String(on));
  rfb.scaleViewport = !on;
  rfb.clipViewport = on;
  rfb.dragViewport = on;
});

// キーボード: what the phone's keyboard writes into a hidden field, sent letter by letter. Words
// made from kana go once they are chosen.
const typed = $('typed');
const RETURN = 0xff0d;
const BACKSPACE = 0xff08;
// The keysym of a letter: Latin-1 is itself, the rest is Unicode with a mark.
const keysym = (ch) => (ch === '\n' ? RETURN : ch.codePointAt(0) < 0x100 ? ch.codePointAt(0) : 0x01000000 + ch.codePointAt(0));
const send = (text) => {
  for (const ch of text) rfb?.sendKey(keysym(ch), null);
};
// One letter stands in the field, so that the phone has something to delete.
const reset = () => { typed.value = ' '; };
$('keys').addEventListener('click', () => {
  reset();
  typed.focus();
});
typed.addEventListener('input', (e) => {
  if (e.isComposing) return;
  if (e.inputType?.startsWith('delete')) rfb?.sendKey(BACKSPACE, null);
  else send(typed.value.slice(1));
  reset();
});
typed.addEventListener('compositionend', () => {
  send(typed.value.slice(1));
  reset();
});

$('close').addEventListener('click', async () => {
  if (!over) {
    const was = rfb;
    finish('閉じました');
    was?.disconnect();
    await fetch('/close', { method: 'POST' }).catch(() => {});
  }
  if (back) location.assign(back);
});

setInterval(() => {
  if (over || !end) return;
  const s = Math.max(0, Math.round((end - Date.now()) / 1000));
  $('left').textContent = `あと ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  if (s === 0) finish('時間が来たので閉じました');
}, 500);

const state = await fetch('/state').then((r) => r.json());
back = state.back;
end = Date.now() + state.left_ms;
connect();
