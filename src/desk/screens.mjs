// The screens an agent works on (デスク): the person's Mac and the Linux work machine. Kept here:
//   - what is going on there: an agent says it began, that the person has something to press, or
//     that it is done (the screen tool, and `warifuri hook screen` on the Mac);
//   - whether the person wants the Mac's screen open. Only the Web screens' login asks for that;
//     the helper on the Mac (src/client/mac-screen.mjs) waits here for it, opens its own page
//     for a while, and says so. The picture and what is typed never pass through this server.
//   - what an agent asked the person to do there (an ask), until the person presses 終わった on
//     the Web screens. The agent waits for that by the ask's id. While the person has the Mac's
//     screen open for an ask, and until 終わった, the Mac is held: the helper there keeps the
//     agents' tools from the screen (src/client/screen-hook.mjs).
//
// The address of the Mac's page is a setting of the server (WARIFURI_SCREEN_MAC_URL), never what
// a device says: the person types the Mac's password there, so nothing with a device key may
// send them to another page.
//
// What is going on and the asks are kept in <home>/desk/screens.json, so a restart does not lose what waits
// for the person. The wish to open is not kept: after a restart everything is closed.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { RECENT_MS } from './state.mjs';

export const SCREENS = { mac: 'Mac', linux: 'Linux' };
export const SIGNALS = ['working', 'needs_you', 'done'];
// The apps the Mac may bring to the front when its screen opens. The Mac has its own list of them.
export const FRONTS = ['chrome'];
export const TEXT_MAX = 100;
// `working` with no word for this long is taken to have ended; what waits for the person stays longer.
export const WORKING_MS = 3 * 60_000;
export const NEEDS_YOU_MS = 12 * 3600_000;
export const OPEN_MS = 10 * 60_000;
// How long the Mac has to answer the wish to open, how long its question waits here, and after
// how long without one it counts as away.
const ANSWER_MS = 30_000;
export const WAIT_MS = 25_000;
const AWAY_MS = 10_000;
// An ask that ended is kept this long, for the agent that comes back to it.
const ASK_KEEP_MS = 24 * 3600_000;
// Why the helper did not open, or closed (returned: 操作を返す was pressed on the Mac's page): the
// page has its own words for each.
export const REASONS = ['macos_old', 'sharing_off', 'serve_failed', 'ended', 'returned'];

// One line of visible characters.
export const lineOf = (v) => (typeof v === 'string' ? [...v.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').trim()].slice(0, TEXT_MAX).join('') : '');

// Until one of `set` is called, but looked at again within a second, since things end with time.
const pause = (set, ms, signalOff) => new Promise((resolve) => {
  const done = () => {
    clearTimeout(timer);
    set.delete(done);
    signalOff?.removeEventListener('abort', done);
    resolve();
  };
  const timer = setTimeout(done, Math.max(1, Math.min(1000, ms)));
  set.add(done);
  signalOff?.addEventListener('abort', done);
});

// home: the data directory, or null (nothing is then kept in a file). macUrl, macDevice: the
// address of the Mac's page and the device whose helper may answer; opening needs both.
export function createScreens({ home = null, macUrl = null, macDevice = null, now = Date.now, waitMs = WAIT_MS } = {}) {
  const file = home ? path.join(home, 'desk', 'screens.json') : null;
  const signals = {};
  let asks = []; // { id, screen, text, by, front, at, state: waiting|finished|dropped, touched }
  if (file) {
    try {
      const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const id of Object.keys(SCREENS)) {
        const s = kept?.[id];
        if (s && SIGNALS.includes(s.state) && Number.isFinite(s.at) && Number.isFinite(s.since)) {
          signals[id] = { state: s.state, text: lineOf(s.text), by: lineOf(s.by), since: s.since, at: s.at };
        }
      }
      if (Array.isArray(kept?.asks)) asks = kept.asks.filter((a) => typeof a?.id === 'string' && Object.hasOwn(SCREENS, a.screen) && Number.isFinite(a.at));
    } catch {
      // No file yet, or one that cannot be read: nothing is going on.
    }
  }
  const save = () => {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.part`, JSON.stringify({ ...signals, asks }), { mode: 0o600 });
      fs.renameSync(`${file}.part`, file);
    } catch {
      // Not kept: it lasts until the server stops.
    }
  };

  // What an agent waits for on a screen, or null. One at a time: the person does one thing there.
  const askOn = (screen) => asks.find((a) => a.screen === screen && a.state === 'waiting' && now() - a.at < NEEDS_YOU_MS) ?? null;

  // A word through the screen tool. With needs_you it is an ask, with an id to wait by; it stays
  // whatever a hook says, until the person presses 終わった or the agent that has the id takes it
  // back. Returns { problems }, or { ok, ask } (the id, or null).
  function tell({ screen, state, text, by, ask: id = null, front = null }) {
    const mine = askOn(screen);
    const line = lineOf(text);
    if (state === 'needs_you' && line && Object.hasOwn(SCREENS, screen)) {
      if (mine && mine.id !== id) return { problems: [`いまは別の操作をユーザーに頼んでいます(${mine.by}: ${mine.text})。終わってから頼みます。自分の頼みを書き直すときは、その ask を渡します`] };
      if (mine) Object.assign(mine, { text: line, front });
      else {
        asks = asks.filter((a) => now() - a.at < ASK_KEEP_MS);
        asks.push({ id: `ask_${randomUUID()}`, screen, text: line, by: lineOf(by), front, at: now(), state: 'waiting', touched: screen === 'mac' && Boolean(wish) });
      }
      save();
      wake();
      return { ok: true, ask: askOn(screen).id };
    }
    if (mine && id === mine.id && state !== 'needs_you') {
      // Taken back under the person's hands, the agent could read what they are typing.
      if (mine.touched) return { problems: ['ユーザーが画面を操作しています。screen_wait で「終わった」を待ちます'] };
      mine.state = 'dropped';
      wakeAsks();
    }
    const out = signal({ screen, state, text, by });
    return out.problems ? out : { ok: true, ask: null };
  }

  // 終わった, from the login of the Web screens only.
  function finish(screen) {
    const mine = askOn(screen);
    if (!mine) return false;
    mine.state = 'finished';
    signals[screen] = { state: 'done', text: '', by: mine.by, since: now(), at: now() };
    save();
    if (screen === 'mac') close();
    wakeAsks();
    return true;
  }

  // Waits for the end of an ask: { state: waiting | finished | dropped | lapsed | unknown }.
  const askers = new Set();
  const wakeAsks = () => {
    for (const w of [...askers]) w();
  };
  async function waitAsk(id, signalOff) {
    const end = Date.now() + waitMs;
    for (;;) {
      const a = asks.find((x) => x.id === id);
      const state = !a ? 'unknown' : a.state === 'waiting' && now() - a.at >= NEEDS_YOU_MS ? 'lapsed' : a.state;
      if (state !== 'waiting' || Date.now() >= end || signalOff?.aborted) return { state };
      await pause(askers, end - Date.now(), signalOff);
    }
  }

  // A hook's word, or the plain ones of the tool. Returns { problems } or { ok: true }.
  function signal({ screen, state, text, by }) {
    const problems = [];
    if (!Object.hasOwn(SCREENS, screen)) problems.push(`screen は ${Object.keys(SCREENS).join(', ')} のどれかです`);
    if (!SIGNALS.includes(state)) problems.push(`state は ${SIGNALS.join(', ')} のどれかです`);
    const line = lineOf(text);
    if (state === 'needs_you' && !line) problems.push('needs_you には、ユーザーが押すものを text に1行で書きます');
    if (problems.length) return { problems };
    const at = now();
    const old = current(screen);
    // The same work goes on: it keeps when it began, and its words when none are given.
    const same = old && old.state !== 'done' && state !== 'done';
    signals[screen] = { state, text: line || (same && old.state === state ? old.text : ''), by: lineOf(by), since: same ? old.since : at, at };
    save();
    return { ok: true };
  }

  function current(id) {
    const s = signals[id];
    if (!s) return null;
    const age = now() - s.at;
    return age < { working: WORKING_MS, needs_you: NEEDS_YOU_MS, done: RECENT_MS }[s.state] ? s : null;
  }

  // What the menu needs: { working, needs_you, recent } with the words, for each screen.
  function use(id) {
    const mine = askOn(id);
    if (mine) return { working: false, needs_you: true, recent: false, text: mine.text, by: mine.by || null, since: new Date(mine.at).toISOString(), ask: true };
    const s = current(id);
    return {
      ask: false, working: s?.state === 'working', needs_you: s?.state === 'needs_you', recent: s?.state === 'done',
      text: s?.text || null, by: s?.by || null, since: s ? new Date(s.since).toISOString() : null,
    };
  }

  // ---- opening the Mac's screen ----

  const canOpen = Boolean(macUrl && macDevice);
  // { id, state: 'asked' | 'open', until }: at `until` it ends by itself. `why`: how the last one ended.
  let wish = null;
  let why = null;
  let whyAt = null; // when that was
  let count = 0;
  let seenAt = -Infinity;
  const waiting = new Set();
  const wake = () => {
    for (const w of [...waiting]) w();
  };
  const expire = () => {
    if (wish && now() >= wish.until) {
      why = wish.state === 'asked' ? 'no_answer' : 'time';
      whyAt = now();
      wish = null;
      wake();
    }
  };
  const macHere = () => waiting.size > 0 || now() - seenAt < AWAY_MS;

  function mac() {
    expire();
    return {
      can_open: canOpen, here: canOpen && macHere(), state: wish?.state ?? 'closed',
      until: wish?.state === 'open' ? new Date(wish.until).toISOString() : null,
      url: wish?.state === 'open' ? macUrl : null, why: wish ? null : why,
      why_at: wish || !why ? null : new Date(whyAt).toISOString(),
    };
  }
  function open() {
    expire();
    if (canOpen && macHere() && !wish) {
      count += 1;
      why = null;
      // The time is in the id, so that one from before a restart is never taken for a new one.
      wish = { id: `${now().toString(36)}-${count}`, state: 'asked', until: now() + ANSWER_MS };
      wake();
    }
    return mac();
  }
  function close() {
    wish = null;
    why = null;
    wake();
    return mac();
  }

  // Whether the agents' tools are to stay off the Mac's screen: from the wish to open it, and
  // after it closed until 終わった, when it was opened for an ask (a password may stand there).
  const held = () => Boolean(wish || askOn('mac')?.touched);

  // The helper's question: `have` is the wish it has open (or null), `hold` whether it holds the
  // tools off. Answered as soon as what is wanted differs, or after a while:
  // { want: id | null, hold, front: the app to bring to the front, or null }.
  async function ask(have, hold, signalOff) {
    seenAt = now();
    const end = Date.now() + waitMs;
    for (;;) {
      expire();
      const want = wish?.id ?? null;
      if (want !== have || held() !== hold || Date.now() >= end || signalOff?.aborted) break;
      await pause(waiting, end - Date.now(), signalOff);
    }
    seenAt = signalOff?.aborted ? -Infinity : now();
    return { want: wish?.id ?? null, hold: held(), front: askOn('mac')?.front ?? null };
  }
  // The helper's word about a wish: open, or closed with a reason. One that is no longer wanted
  // changes nothing. Returns { until } while it is open, for the helper's own clock.
  function answer({ id, state, reason }) {
    expire();
    if (!wish || wish.id !== id) return { until: null };
    if (state === 'open') {
      if (wish.state !== 'open') wish = { ...wish, state: 'open', until: now() + OPEN_MS };
      const mine = askOn('mac');
      if (mine && !mine.touched) {
        mine.touched = true;
        save();
      }
      return { until: new Date(wish.until).toISOString() };
    }
    wish = null;
    why = REASONS.includes(reason) ? reason : 'ended';
    whyAt = now();
    wake();
    return { until: null };
  }

  return { signal, tell, finish, waitAsk, use, mac, open, close, ask, answer, canOpen, macDevice };
}
