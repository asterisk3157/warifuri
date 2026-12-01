// The session brief: a SessionStart hook for Claude Code (and Codex's SessionStart, which
// takes the same shape). When a conversation starts in a place, the agent is handed, as
// additional context, where it is, the task this device holds there, what the profile's
// knowledge has (names only) and who its people are; the text is made by the server
// (src/knowledge/brief.mjs). The agent reads the rest with context and people.
//
// The hook gets the harness's JSON on stdin ({ session_id, cwd, source, ... }) and asks the
// server, with this machine's device key, GET <url>/api/brief?dir=<cwd>&session=<id>  ->  { place, text }.
//
// It never holds a conversation up: no settings, no key, a payload it cannot read, a
// directory outside every place, the server unreachable, slow (2 seconds) or answering
// anything but 200, all print nothing. The key is sent in a header and never printed.

import path from 'node:path';
import { childOfAnswerer } from './origin-bind.mjs';

export const BRIEF_TIMEOUT_MS = 2000;
// A longer text than the server ever sends is cut, so a wrong answer cannot fill the context.
const MAX_CHARS = 4000;

export const briefOutput = (text) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } });

// The output for one payload: the SessionStart JSON text, or null to say nothing.
// settings: { url, key, brief ('off' never says anything) }.
// A line about the Claude Code sign-in, added when few days are left of it (login: { days,
// ends } from the answerer's state file, origin.mjs), so the person signs in again in time.
export const LOGIN_SHOW_DAYS = 14;
export function loginLine(login) {
  if (!login || typeof login.days !== 'number' || login.days > LOGIN_SHOW_DAYS) return null;
  const d = login.ends;
  return `Claude のサインインはあと ${login.days} 日(${d.getMonth() + 1}/${d.getDate()} まで)です。切れる前に claude auth login でサインインし直します。`;
}

export async function decideBrief(payload, { url, key, brief = 'on', login = null }, { fetchImpl = fetch, timeoutMs = BRIEF_TIMEOUT_MS, env = process.env } = {}) {
  if (brief === 'off' || !url || !key) return null;
  if (!payload || typeof payload !== 'object') return null;
  const cwd = typeof payload.cwd === 'string' && path.isAbsolute(payload.cwd) ? payload.cwd : null;
  if (!cwd) return null;
  // The conversation, for 元の会話への質問: its id and how it started (startup, resume, ...).
  // A conversation the device's own answerer opened (origin.mjs) is never named.
  const session = typeof payload.session_id === 'string' && !childOfAnswerer(env) ? payload.session_id : null;
  const query = new URLSearchParams({ dir: cwd });
  if (session) {
    query.set('session', session);
    if (typeof payload.source === 'string') query.set('source', payload.source);
  }
  try {
    const res = await fetchImpl(`${url.replace(/\/+$/, '')}/api/brief?${query}`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = res.status === 200 ? await res.json() : null;
    const text = body && typeof body === 'object' && body.place && typeof body.text === 'string' ? body.text.trim() : '';
    const out = [text, loginLine(login)].filter(Boolean).join('\n\n');
    if (out === '') return null;
    return briefOutput([...out].slice(0, MAX_CHARS).join(''));
  } catch {
    const line = loginLine(login);
    return line ? briefOutput(line) : null;
  }
}
