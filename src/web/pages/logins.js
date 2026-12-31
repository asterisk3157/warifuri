// ログイン: the logins an agent may use on the work machine, and the person's answer when an
// errand asks for one (src/desk/logins.mjs). 許可 makes a signature with the passkey on this
// phone or computer, for this one ask; the gate on the work machine checks it. No password is
// ever here.

import { h, skel, askCard } from '../ui.js';

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const b64url = (buf) => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

let latest = null;
let readAt = 0;
let pressing = false; // the passkey's sheet is up, or the answer is on its way
let watching = null; // the ask allowed here whose login still runs
let said = null; // { ok, text }: what became of the last press
let made = null; // the new passkey's words for the gate's settings

async function load(api) {
  latest = await api(`/logins${watching ? `?id=${encodeURIComponent(watching)}` : ''}`);
  readAt = Date.now();
  if (watching && latest.ended) {
    said = latest.ended;
    watching = null;
  }
  return latest;
}

async function sign(ask) {
  const c = await navigator.credentials.get({ publicKey: {
    challenge: bytes(ask.challenge), rpId: ask.rp, allowCredentials: [{ type: 'public-key', id: bytes(ask.cred) }],
    userVerification: 'required', timeout: 60_000,
  } });
  return { id: ask.id, cred: b64url(c.rawId), client: b64url(c.response.clientDataJSON), auth: b64url(c.response.authenticatorData), sig: b64url(c.response.signature) };
}

async function press(ctx, work) {
  pressing = true;
  said = null;
  ctx.rerender();
  try {
    await work();
  } catch (err) {
    said = { ok: false, text: err?.name === 'NotAllowedError' ? '確認を中止しました' : 'つながりませんでした' };
  }
  pressing = false;
  ctx.rerender();
  await ctx.refresh();
}
const allow = (ask, ctx) => press(ctx, async () => {
  const signed = await sign(ask);
  const r = await ctx.api('/logins/allow', { method: 'POST', body: signed });
  if (r.running) watching = ask.id;
  else said = r;
});
const deny = (ask, ctx) => press(ctx, async () => {
  said = await ctx.api('/logins/deny', { method: 'POST', body: { id: ask.id } });
});
const register = (ctx) => press(ctx, async () => {
  const c = await navigator.credentials.create({ publicKey: {
    challenge: crypto.getRandomValues(new Uint8Array(32)), rp: { id: location.hostname, name: 'warifuri' },
    user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'warifuri', displayName: 'warifuri のログインの許可' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  } });
  made = JSON.stringify({ rp: location.hostname, origin: location.origin, cred: b64url(c.rawId), key: b64(c.response.getPublicKey()) });
});

const leftOf = (ask) => Math.max(0, Math.ceil(ask.left - (Date.now() - readAt) / 1000));
const clock = (s) => `${Math.floor(s / 60)}分${String(s % 60).padStart(2, '0')}秒`;
// The time left is written into its place each second; nothing else is drawn again for it.
setInterval(() => {
  const el = document.getElementById('wf-login-left');
  const ask = latest?.asks[0];
  if (el && ask) el.textContent = clock(leftOf(ask));
}, 1000);

function askSection(ask, ctx) {
  return h('section', { class: 'wf-surface wf-login-ask' },
    h('h2', { text: `${ask.title}へのログイン` }),
    h('p', { class: 'wf-login-host', text: ask.host }),
    h('dl', null,
      h('div', null, h('dt', { text: '用事' }), h('dd', { text: ask.why })),
      h('div', null, h('dt', { text: '残り時間' }), h('dd', { id: 'wf-login-left', text: clock(leftOf(ask)) }))),
    h('div', { class: 'wf-login-act' },
      h('button', { type: 'button', class: 'wf-btn-primary', disabled: pressing, data: { key: 'login-allow' }, text: '許可', onclick: () => allow(ask, ctx) }),
      h('button', { type: 'button', class: 'wf-btn-line', disabled: pressing, data: { key: 'login-deny' }, text: '断る', onclick: () => deny(ask, ctx) })));
}

const stateOf = (s) => (s.locked ? 'パスワードの確認が必要' : s.left !== null ? '使用中' : '');

function render(d, ctx) {
  const ask = watching ? null : d.asks[0];
  const note = watching ? 'ログインしています' : said?.text;
  return h('div', { class: 'wf-page-scroll', data: { scroll: 'logins' } },
    ctx.head('ログイン', h('span', { class: 'wf-head-gap' }), h('a', { class: 'wf-btn-line', href: '/desk', text: 'デスク' })), ctx.banner(),
    note ? h('p', { class: 'wf-login-note', role: 'status', text: note }) : null,
    ask ? askSection(ask, ctx) : null,
    d.available
      ? h('section', { class: 'wf-surface wf-login-list' }, h('h2', { text: 'AI が使えるログイン' }),
        d.services.length
          ? h('ul', null, ...d.services.map((s) => h('li', null, h('span', null, h('span', { class: 'wf-login-name', text: s.title }), h('span', { class: 'wf-login-host', text: s.host })), h('span', { class: 'wf-login-state', text: stateOf(s) }))))
          : h('p', { text: '登録はありません' }))
      : h('section', { class: 'wf-surface wf-login-list' }, h('p', { text: 'ログインの窓口につながりません' })),
    made
      ? askCard(`デスクのログインの窓口の設定に、このパスキーを入れてください。\n${made}`)
      : h('div', null, h('button', { type: 'button', class: 'wf-btn-line', disabled: pressing, data: { key: 'login-register' }, text: 'パスキーを登録', onclick: () => register(ctx) })));
}

function skeleton(ctx) {
  return h('div', { class: 'wf-page-scroll' }, ctx.head('ログイン'), ctx.banner(),
    h('section', { class: 'wf-surface wf-login-list', 'aria-busy': 'true' }, skel('180px', '18px'), skel('100%', '44px')));
}

function leave() {
  said = null;
  made = null;
}

// While the passkey's sheet is up, the buttons stay as they are.
export default { load, render, skeleton, leave, busy: () => pressing, refreshMs: () => (watching || latest?.asks.length ? 2000 : 4000) };
