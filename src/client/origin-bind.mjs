// Binding a task to the conversation that started or made it (元の会話への質問, 原則26), part of the Stop
// hook (`warifuri hook stop`). At the end of each turn, the hook reads what the conversation
// added to its transcript since it last looked, finds warifuri's start that went through
// (mcp__<warifuri>__start, with a tool result that is not an error), and tells the server
// POST <url>/api/origin/bind { task_id, session_id, cwd }. So a task is tied to the very
// conversation that started it, never guessed from the newest conversation of a folder.
//
// Only Claude Code's transcripts are read (lines { type, message: { content } }); Codex's are not
// asked (原則26 leaves Codex's conversations out). How far each conversation was read is kept in
// a small file in the data directory, so a long conversation is not read again from the start.
// A conversation the device's own answerer opened is never bound: it runs with no hooks, and
// says so in its environment besides.

import fs from 'node:fs';
import path from 'node:path';

// Set in the environment of the conversations the answerer opens (origin.mjs).
export const CHILD_ENV = 'WARIFURI_ORIGIN_CHILD';
export const childOfAnswerer = (env = process.env) => Boolean(env?.[CHILD_ENV]);

export const BIND_STATE_FILE = 'origin-bind.json';
// At most this much of a transcript is read at a time.
const READ_MAX = 8 * 1024 * 1024;
const KEEP_MAX = 300;

const START = /^mcp__(.+)__(start|create_task)$/;
// warifuri's start or create_task: 'start', 'create_task' or null.
const startKind = (name) => {
  const m = typeof name === 'string' ? START.exec(name) : null;
  return m && /warifuri/i.test(m[1]) ? m[2] : null;
};

// The task ids of the starts that went through in the lines given.
export function startsIn(lines) {
  const asked = new Map();
  const done = [];
  for (const line of lines) {
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d?.isSidechain === true) continue;
    const content = d?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      const kind = d.type === 'assistant' && c?.type === 'tool_use' ? startKind(c.name) : null;
      if (kind === 'start' && typeof c.input?.task_id === 'string') asked.set(c.id, c.input.task_id);
      // A task made here is bound too, so the conversation that made it for an AI outside is asked.
      if (kind === 'create_task') asked.set(c.id, null);
      if (d.type === 'user' && c?.type === 'tool_result' && asked.has(c.tool_use_id) && c.is_error !== true) {
        const text = Array.isArray(c.content) ? c.content.map((x) => x?.text ?? '').join('') : String(c.content ?? '');
        // warifuri answers a refusal as text too; a start that went through returns the task,
        // and a create_task that went through returns the new task's id.
        const taskId = asked.get(c.tool_use_id);
        if (taskId && text.includes('"hold"')) done.push(taskId);
        if (taskId === null) {
          const m = /"id"\s*:\s*"(t_[0-9]{14}_[a-z0-9]{6})"/.exec(text);
          if (m && text.includes('"hold"')) done.push(m[1]);
        }
      }
    }
  }
  return [...new Set(done)];
}

function readState(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}

// The lines the transcript gained since `from` bytes, and where it now ends. A line cut at the
// end is left for next time.
export function newLines(file, from = 0) {
  const st = fs.statSync(file);
  let start = from > st.size ? 0 : from;
  if (st.size - start > READ_MAX) start = st.size - READ_MAX;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    const last = text.lastIndexOf('\n');
    if (last < 0) return { lines: [], end: start };
    return { lines: text.slice(0, last).split('\n'), end: start + Buffer.byteLength(text.slice(0, last + 1)) };
  } finally {
    fs.closeSync(fd);
  }
}

// Reads the turn's new lines and binds each task started in it. Never throws; returns the task
// ids it bound.
export async function bindStarts(payload, { url, key, stateFile, env = process.env, fetchImpl = fetch, timeoutMs = 2000 }) {
  try {
    if (!url || !key || childOfAnswerer(env)) return [];
    const session = typeof payload?.session_id === 'string' ? payload.session_id : null;
    const file = typeof payload?.transcript_path === 'string' && path.isAbsolute(payload.transcript_path) ? payload.transcript_path : null;
    if (!session || !file || !file.endsWith('.jsonl')) return [];
    const state = stateFile ? readState(stateFile) : {};
    const { lines, end } = newLines(file, Number(state[session]?.at ?? 0));
    const tasks = startsIn(lines);
    const bound = [];
    for (const taskId of tasks) {
      const res = await fetchImpl(`${url.replace(/\/+$/, '')}/api/origin/bind`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ task_id: taskId, session_id: session, cwd: typeof payload.cwd === 'string' ? payload.cwd : null }),
        signal: AbortSignal.timeout(timeoutMs),
      }).catch(() => null);
      // Not reached, or a server that does not know the binding yet (404) or failed: read it
      // again next time. A refusal (400: the device does not hold the task) is final.
      if (!res || res.status === 404 || res.status >= 500) return bound;
      if (res.ok) bound.push(taskId);
    }
    if (stateFile) {
      const kept = Object.entries({ ...state, [session]: { at: end, seen: new Date().toISOString() } })
        .sort((a, b) => String(b[1].seen).localeCompare(String(a[1].seen)))
        .slice(0, KEEP_MAX);
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, `${JSON.stringify(Object.fromEntries(kept))}\n`, { mode: 0o600 });
    }
    return bound;
  } catch {
    return [];
  }
}
