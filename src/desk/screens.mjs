// The screens an agent works on (デスク): the person's Mac and the Linux work machine. Kept here:
//   - what is going on there: an agent says it began, that the person has something to press, or
//     that it is done (the screen tool, and `warifuri hook screen` on the Mac);
//   - whether the person wants the Mac's screen open. Only the Web screens' login asks for that;
//     the helper on the Mac (src/client/mac-screen.mjs) waits here for it, opens its own page
//     for a while, and says so. The picture and what is typed never pass through this server.
//
// The address of the Mac's page is a setting of the server (WARIFURI_SCREEN_MAC_URL), never what
// a device says: the person types the Mac's password there, so nothing with a device key may
// send them to another page.
//
// What is going on is kept in <home>/desk/screens.json, so a restart does not lose what waits
// for the person. The wish to open is not kept: after a restart everything is closed.

import fs from 'node:fs';
import path from 'node:path';
import { RECENT_MS } from './state.mjs';

export const SCREENS = { mac: 'Mac', linux: 'Linux' };
export const SIGNALS = ['working', 'needs_you', 'done'];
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
// Why the helper did not open, or closed: the page has its own words for each.
export const REASONS = ['macos_old', 'sharing_off', 'serve_failed', 'ended'];

// One line of visible characters.
export const lineOf = (v) => (typeof v === 'string' ? [...v.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').trim()].slice(0, TEXT_MAX).join('') : '');

// home: the data directory, or null (nothing is then kept in a file). macUrl, macDevice: the
// address of the Mac's page and the device whose helper may answer; opening needs both.
export function createScreens({ home = null, macUrl = null, macDevice = null, now = Date.now, waitMs = WAIT_MS } = {}) {
  const file = home ? path.join(home, 'desk', 'screens.json') : null;
  const signals = {};
  if (file) {
    try {
      const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const id of Object.keys(SCREENS)) {
        const s = kept?.[id];
        if (s && SIGNALS.includes(s.state) && Number.isFinite(s.at) && Number.isFinite(s.since)) {
          signals[id] = { state: s.state, text: lineOf(s.text), by: lineOf(s.by), since: s.since, at: s.at };
        }
      }
    } catch {
      // No file yet, or one that cannot be read: nothing is going on.
    }
  }
  const save = () => {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.part`, JSON.stringify(signals), { mode: 0o600 });
      fs.renameSync(`${file}.part`, file);
    } catch {
      // Not kept: it lasts until the server stops.
    }
  };

  // An agent's word. Returns { problems } or { ok: true }.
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
    const s = current(id);
    return {
      working: s?.state === 'working', needs_you: s?.state === 'needs_you', recent: s?.state === 'done',
      text: s?.text || null, by: s?.by || null, since: s ? new Date(s.since).toISOString() : null,
    };
  }

  // ---- opening the Mac's screen ----

  const canOpen = Boolean(macUrl && macDevice);
  // { id, state: 'asked' | 'open', until }: at `until` it ends by itself. `why`: how the last one ended.
  let wish = null;
  let why = null;
  let count = 0;
  let seenAt = -Infinity;
  const waiting = new Set();
  const wake = () => {
    for (const w of [...waiting]) w();
  };
  const expire = () => {
    if (wish && now() >= wish.until) {
      why = wish.state === 'asked' ? 'no_answer' : 'time';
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

  // The helper's question: `have` is the wish it has open (or null). Answered as soon as what is
  // wanted differs, or after a while: { want: id | null }.
  async function ask(have, signalOff) {
    seenAt = now();
    const end = Date.now() + waitMs;
    for (;;) {
      expire();
      const want = wish?.id ?? null;
      if (want !== have || Date.now() >= end || signalOff?.aborted) break;
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          waiting.delete(done);
          signalOff?.removeEventListener('abort', done);
          resolve();
        };
        // Looked at again now and then, since a wish also ends with time.
        const timer = setTimeout(done, Math.max(1, Math.min(1000, end - Date.now())));
        waiting.add(done);
        signalOff?.addEventListener('abort', done);
      });
    }
    seenAt = signalOff?.aborted ? -Infinity : now();
    return { want: wish?.id ?? null };
  }
  // The helper's word about a wish: open, or closed with a reason. One that is no longer wanted
  // changes nothing. Returns { until } while it is open, for the helper's own clock.
  function answer({ id, state, reason }) {
    expire();
    if (!wish || wish.id !== id) return { until: null };
    if (state === 'open') {
      if (wish.state !== 'open') wish = { ...wish, state: 'open', until: now() + OPEN_MS };
      return { until: new Date(wish.until).toISOString() };
    }
    wish = null;
    why = REASONS.includes(reason) ? reason : 'ended';
    wake();
    return { until: null };
  }

  return { signal, use, mac, open, close, ask, answer, canOpen, macDevice };
}
