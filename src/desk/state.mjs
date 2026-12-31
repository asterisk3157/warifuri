// デスク: the work machine (a VM with a desktop and Chrome) that the secretary hands errands to,
// and who holds its controls.
// The state is one file, <home>/desk/desk.json:
//   { holder: 'none' | 'secretary' | 'owner',
//     task:  { id, text, by?, started_at, pid } | null,      the errand a worker is on
//     last:  { id, by?, ended_at, ok, report_file } | null,  what became of the last one
//     updated_at }
// `by` is who asked for the errand (see REQUESTERS).
// Two write it: the Web screens (the person takes the controls and gives them back) and the
// worker (worker.mjs: an errand begins and ends). They may be different processes (a worker
// run by hand), so every change is made under a lock file, and the file is written under
// another name first and then renamed: it is never there half-written.
// A file that cannot be read says "nobody holds the controls". It is not written over as it
// is: it is put aside under another name first.
//
// The rules:
//   - while the person holds the controls, no errand begins;
//   - when the person takes them, a worker that is running is told to stop (SIGTERM, or the
//     stop function the worker registered in this process);
//   - only the person changes who holds them. A worker's errand ends, and that is all.
//
// Every function takes `io` last:
//   { stateDir,    where the file is (required: <home>/desk)
//     now,         the time, in milliseconds
//     alive(pid),  whether a process is there
//     kill(pid) }  tells a process to stop (SIGTERM)
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const DESK_FILE = 'desk.json';
export const HOLDERS = ['none', 'secretary', 'owner'];
// The id of an errand is made by the worker (d_20261012T190000_ab12). It names the
// file of the report and is shown on the page: letters, digits, `_` and `-`, nothing else.
export const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;
// Who asked for an errand: the secretary (its desk tool), or a person who ran it by hand.
export const REQUESTERS = ['secretary', 'hand'];

// As much of an errand's text as is read back (the page shows it in one line).
const MAX_TEXT = 2000;
// How long a change waits for another process to finish its own, and after how long a lock
// that was left behind (its process died in between) is taken away.
const LOCK_WAIT_MS = 3000;
const LOCK_STALE_MS = 10_000;
const LOCK_STEP_MS = 25;
const TOKYO_MS = 9 * 3600_000;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isIso = (value) => typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value));
const isPid = (value) => Number.isInteger(value) && value > 1;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
// `{ by }` when it names one who may ask, and nothing otherwise.
const byOf = (value) => (REQUESTERS.includes(value) ? { by: value } : {});

// One that is there but not ours counts as there.
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function hands(io) {
  const { stateDir, now = Date.now, alive = processAlive, kill = (pid) => process.kill(pid, 'SIGTERM'), rename: move = rename } = io ?? {};
  if (typeof stateDir !== 'string' || stateDir === '') throw new Error('desk: no stateDir');
  return { stateDir, now, alive, kill, rename: move };
}

const empty = () => ({ holder: 'none', task: null, last: null, updated_at: null });

// ---- reading ----

function taskOf(value) {
  if (!isObject(value)) return null;
  const { id, text, by, started_at: startedAt, pid } = value;
  if (typeof id !== 'string' || !TASK_ID.test(id) || typeof text !== 'string' || !isIso(startedAt)) return null;
  return { id, text: text.slice(0, MAX_TEXT), ...byOf(by), started_at: startedAt, pid: isPid(pid) ? pid : null };
}

function lastOf(value) {
  if (!isObject(value)) return null;
  const { id, by, ended_at: endedAt, ok, report_file: reportFile } = value;
  if (typeof id !== 'string' || !TASK_ID.test(id) || !isIso(endedAt)) return null;
  return { id, ...byOf(by), ended_at: endedAt, ok: ok === true, report_file: typeof reportFile === 'string' ? reportFile : null };
}

// The state a text of the file stands for, or null when it stands for none.
function parse(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(value) || !HOLDERS.includes(value.holder)) return null;
  return { holder: value.holder, task: taskOf(value.task), last: lastOf(value.last), updated_at: isIso(value.updated_at) ? value.updated_at : null };
}

// { state, broken }: `broken` when there is a file and it does not say who holds the controls.
async function load(stateDir) {
  let text;
  try {
    text = await readFile(join(stateDir, DESK_FILE), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { state: empty(), broken: false };
    throw err;
  }
  const state = parse(text);
  return state === null ? { state: empty(), broken: true } : { state, broken: false };
}

// The state as it stands: { holder, task, last, updated_at }. A file that is not there, or
// that cannot be read as a state, is "nobody holds the controls, nothing is running".
export async function readDesk(io) {
  return (await load(hands(io).stateDir)).state;
}

// ---- changing ----

// One change at a time, whichever process makes it: the lock is a file that only one can create.
async function locked(stateDir, work) {
  const lock = join(stateDir, `${DESK_FILE}.lock`);
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await (await open(lock, 'wx')).close();
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > LOCK_STALE_MS) await unlink(lock).catch(() => {});
      else if (Date.now() > until) throw Object.assign(new Error('the state of the desk is being changed by another process'), { code: 'ELOCKED' });
      else await sleep(LOCK_STEP_MS);
    }
  }
  try {
    return await work();
  } finally {
    await unlink(lock).catch(() => {});
  }
}

// Puts the new file in the place of the old one. Windows refuses that for the moment in which
// somebody reads the old one (the worker and the Web screens read it often): tried again then.
async function replace(from, to, move) {
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      return await move(from, to);
    } catch (err) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || Date.now() > until) throw err;
      await sleep(LOCK_STEP_MS);
    }
  }
}

// Reads the state, lets `step` say what it becomes, and writes that. `step` gets the state,
// the time as ISO and the hands, and returns the new state, or nothing when nothing changes
// (then nothing is written). Resolves to the state as it now stands.
async function change(io, step) {
  const hand = hands(io);
  await mkdir(hand.stateDir, { recursive: true });
  return locked(hand.stateDir, async () => {
    const file = join(hand.stateDir, DESK_FILE);
    const { state, broken } = await load(hand.stateDir);
    const moment = new Date(hand.now());
    const at = moment.toISOString();
    const next = step(state, at, hand);
    if (next === undefined) return state;
    // What could not be read is kept, in case it is asked what was in it.
    if (broken) {
      const stamp = new Date(moment.getTime() + TOKYO_MS).toISOString().slice(0, 19).replace(/[-:]/g, '');
      await rename(file, join(hand.stateDir, `desk.broken-${stamp}-${process.pid}.json`));
    }
    const written = { holder: next.holder, task: next.task, last: next.last, updated_at: at };
    const part = `${file}.${process.pid}.part`;
    await writeFile(part, `${JSON.stringify(written, null, 2)}\n`);
    await replace(part, file, hand.rename);
    return written;
  });
}

const running = (hand, task) => task !== null && isPid(task.pid) && hand.alive(task.pid);

// How long after an errand its screen still counts as just used: an errand may take seconds,
// and the person comes to see what became of it.
export const RECENT_MS = 3 * 60_000;

// Whether the machine is in use: { working, recent }. `working` while a worker that is there is
// on an errand, or the person holds the controls; `recent` for a while after an errand. An
// errand whose process is gone (the server was stopped in the middle) is not work.
export function deskUse(state, io) {
  const hand = hands(io);
  const working = state.holder === 'owner' || running(hand, state.task);
  const since = state.last === null ? Infinity : hand.now() - Date.parse(state.last.ended_at);
  return { working, recent: !working && since < RECENT_MS };
}

// An errand whose worker is gone without having said so has ended, and not well.
function closed(hand, state, at) {
  if (state.task === null || running(hand, state.task)) return state;
  return { ...state, task: null, last: { id: state.task.id, ...byOf(state.task.by), ended_at: at, ok: false, report_file: null } };
}

// An errand begins: the secretary holds the controls from now on, and the errand is in the state.
// task: { id, text, by, pid = process.pid }
//   id:   made by the caller (see TASK_ID).
//   text: what the worker is asked to do (shown on the page).
//   by:   who asked (one of REQUESTERS). May be left out; then none is kept.
//   pid:  the process that is told to stop when the owner takes the controls.
// Resolves to { ok: true, desk }, or to { ok: false, reason, desk } and nothing was written:
//   'owner' the owner holds the controls, 'busy' another errand is running,
//   'invalid' this is not an errand (no text, or an id, a `by` or a pid that is none).
// `desk` is the state as it now stands. An errand from before whose process is gone is
// closed first (`last` with ok: false).
export async function beginTask(task, io) {
  let refused = null;
  const desk = await change(io, (state, at, hand) => {
    const { id, text, by, pid = process.pid } = isObject(task) ? task : {};
    if (typeof id !== 'string' || !TASK_ID.test(id) || typeof text !== 'string' || text.trim() === '' || !isPid(pid)) refused = 'invalid';
    else if (by !== undefined && !REQUESTERS.includes(by)) refused = 'invalid';
    else if (state.holder === 'owner') refused = 'owner';
    else if (running(hand, state.task)) refused = 'busy';
    if (refused !== null) return undefined;
    return { ...closed(hand, state, at), holder: 'secretary', task: { id, text, ...byOf(by), started_at: at, pid } };
  });
  return refused === null ? { ok: true, desk } : { ok: false, reason: refused, desk };
}

// The errand has ended: it is taken out of the state and written down as the last one. The
// secretary lets go of the controls; when the owner has taken them in the meantime, the
// owner keeps them.
// result: { id, ok, report_file = null }
//   id:          the errand that ended. When it is not the one in the state, nothing changes.
//   ok:          whether it ended well.
//   report_file: where its report is, as a path below the desk's directory (reports/<id>.md).
// Resolves to the state.
export function endTask(result, io) {
  return change(io, (state, at) => {
    const { id, ok, report_file: reportFile = null } = isObject(result) ? result : {};
    if (state.task === null || state.task.id !== id) return undefined;
    return {
      holder: state.holder === 'secretary' ? 'none' : state.holder,
      task: null,
      last: { id, ...byOf(state.task.by), ended_at: at, ok: ok === true, report_file: typeof reportFile === 'string' && reportFile !== '' ? reportFile : null },
    };
  });
}

// The owner takes the controls. A worker that is running in another process is told to stop
// (SIGTERM); one in this process sees the state within a few seconds (worker.mjs looks at it
// while it works). Either writes down what it has and calls endTask, and until then the
// errand stays in the state.
// Resolves to the state.
export async function takeControl(io) {
  let stop = null;
  const desk = await change(io, (state, at, hand) => {
    if (running(hand, state.task) && state.task.pid !== process.pid) stop = () => hand.kill(state.task.pid);
    return state.holder === 'owner' ? undefined : { ...state, holder: 'owner' };
  });
  // Told to stop only once the state says who holds the desk: the entry reads the state
  // to tell why it was stopped (the owner took over, or somebody said stop).
  try {
    stop?.();
  } catch {
    // Gone in this instant, or not ours to stop: the entry sees the state as well.
  }
  return desk;
}

// The owner gives the controls back: nobody holds them then, and an errand whose process is
// gone is closed. When the owner does not hold them, nothing changes (a worker's errand is
// not ended this way).
// Resolves to the state.
export function returnControl(io) {
  return change(io, (state, at, hand) => (state.holder === 'owner' ? { ...closed(hand, state, at), holder: 'none' } : undefined));
}
