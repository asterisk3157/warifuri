// The screen hook on the person's Mac: tells the server when an agent works on the Mac's screen
// (`warifuri hook screen`; PostToolUse, Notification, Stop and SessionEnd of Claude Code). Only
// that it does: no tool input, no page, no words of the conversation.
//
// A tool that moves the browser or the screen says `working`, at most once a minute for a
// conversation. Its Notification (it waits for the person) says `needs_you`, and its Stop or
// SessionEnd says `done`; both only for a conversation that used the screen, kept in a small
// file. Whatever fails there, it says nothing and lets the agent go on.
//
// Before such a tool runs (PreToolUse) it is refused while the person is at the screen: the
// helper (src/client/mac-screen.mjs) keeps a small file for that time, so no picture is taken and
// no page is read while they type a password. It holds for the tools of SCREEN_MATCHER in Claude
// Code on this Mac, for shell commands that take the screen or press on it (SHELL), and for
// nothing else.

import fs from 'node:fs';
import path from 'node:path';
import { TIMEOUT_MS, denyOutput } from './gate.mjs';

export const SCREEN_HOLD_FILE = 'screen-hold.json';
export const SCREEN_STATE_FILE = 'screen-hook.json';
export const SCREEN_MATCHER = 'mcp__(claude-in-chrome|computer-use|macworkspace)__.*';
const TOOL = new RegExp(`^${SCREEN_MATCHER}$`);
// Best effort: a script that does it by another name is not seen.
const SHELL = /(^|[^\w-])(screencapture|osascript|cliclick)([^\w-]|$)/;
const atScreen = (payload) => TOOL.test(String(payload.tool_name)) || (payload.tool_name === 'Bash' && SHELL.test(String(payload.tool_input?.command)));
const EVERY_MS = 60_000;
const KEEP_MS = 24 * 3600_000;

// What to say for one payload, given what is kept ({ <session>: { at, state } }), or null.
export function screenWord(payload, kept, now) {
  const session = payload?.session_id;
  if (typeof session !== 'string' || session === '') return null;
  const last = Object.hasOwn(kept, session) ? kept[session] : null;
  switch (payload.hook_event_name) {
    case 'PostToolUse':
      if (!TOOL.test(String(payload.tool_name))) return null;
      return last?.state === 'working' && now - last.at < EVERY_MS ? null : { state: 'working' };
    case 'Notification':
      return last ? { state: 'needs_you', text: 'Claude の確認に答えてください' } : null;
    case 'Stop':
    case 'SessionEnd':
      return last ? { state: 'done' } : null;
    default:
      return null;
  }
}

const HELD =
  'ユーザーが Mac の画面を操作しています。パスワードを打っていることがあるので、終わるまで画面を撮ったり、読んだり、操作したりしません。' +
  '画面の要らない作業は続けられます。画面が要るときは、warifuri screen-wait を引数なしで裏で動かし、画面が空くのを待ってから続けてください。' +
  'パスワードの入力を頼むときは、裏で動かす warifuri mac-admin を使います。';

export function isHeld(file, now) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).until > now;
  } catch (err) {
    // No file: nobody is there. One that cannot be read says that somebody may be.
    return err.code !== 'ENOENT';
  }
}

export async function decideScreen(payload, { url, key, screenFile, holdFile }, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS, now = Date.now(), platform = process.platform } = {}) {
  if (platform !== 'darwin') return null;
  if (payload?.hook_event_name === 'PreToolUse') return holdFile && atScreen(payload) && isHeld(holdFile, now) ? denyOutput(HELD) : null;
  if (!url || !key || !screenFile) return null;
  let kept = {};
  try {
    kept = Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(screenFile, 'utf8'))).filter(([, v]) => now - v?.at < KEEP_MS));
  } catch {
    // None kept yet.
  }
  const word = screenWord(payload, kept, now);
  if (!word) return null;
  if (word.state === 'done') delete kept[payload.session_id];
  else kept[payload.session_id] = { at: now, state: word.state };
  try {
    fs.mkdirSync(path.dirname(screenFile), { recursive: true });
    fs.writeFileSync(screenFile, JSON.stringify(kept), { mode: 0o600 });
    await fetchImpl(`${url.replace(/\/+$/, '')}/api/screens/signal`, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ screen: 'mac', ...word }), signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    // Not told: the card stays as it is, and lapses by itself.
  }
  return null;
}
