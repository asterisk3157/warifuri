// 元の会話への質問 (原則26): an AI outside asks the conversation that started a task, and the
// device that holds that conversation answers it, without tools, on the person's machine.
//
// - sessions: the conversations an agent started on a device (the session-start hook).
// - task_sessions: the conversation that started a task. The device's stop hook reads the
//   conversation's own record of a successful start and binds it; it is never guessed from the
//   newest conversation of a folder.
// - origin_asks: one question and what came of it. queued → running (the device took it) →
//   ok at once when nothing was found in the answer (decided by 'auto'), or answered (waits in
//   確認待ち, when the device or the ledger found a key, a mail address, a cut or a long quote)
//   → ok / returned (the person's word). A question the device
//   would not answer is refused; one it could not answer (sign-in, usage, time) is failed.
//   Both end in 確認待ち too, so the person hears of it. Only an ok answer is given to the asker.
//
// Who may ask is checked again whenever the question moves (taken, answered, decided): the
// asker's key may have lost the right meanwhile. The question and the answer are kept on their
// row only (records name their length, never their text), and are let go of PURGE_DAYS after
// the question ended.
//
// `ctx` is what openLedger shares with this module.

import { createHash, randomInt } from 'node:crypto';
import { writesProfile } from './scope.mjs';

export const QUESTION_MAX = 1000;
export const ANSWER_MAX = 4000;
// How many questions one asker may put in a day, and to one task in a day.
export const ASKS_PER_DAY = 10;
export const ASKS_PER_TASK_DAY = 3;
// A question no device took in this long ends (the machine slept); one taken and not answered
// in this long ends too (the device stopped).
export const QUEUED_HOURS = 24;
export const RUNNING_MINUTES = 30;
export const PURGE_DAYS = 30;
// A start the device's stop hook may still bind, this long after.
export const BIND_HOURS = 48;

// 引き継ぎ書 (handoff): before an AI outside starts a task, the ledger asks the task's
// conversation for what was decided there, in fixed words of its own (never the AI's). A
// handoff is used only by the asker it was made for, while the task still says what it said
// and the same conversation is bound, and for HANDOFF_FRESH_HOURS after it came. At most
// HANDOFF_PER_TASK_DAY requests a day for a task.
export const HANDOFF_FRESH_HOURS = 72;
export const HANDOFF_PER_TASK_DAY = 2;
// The headings a handoff is written under; an answer without them is held for the person.
export const HANDOFF_HEADINGS = ['決めたこと', 'まだ決めていないこと', '守ること', '直前の流れ'];
// Why a handoff did not come, and whether a new request may be put (a passing failure).
const PASSING_FAILS = ['auth', 'quota', 'timeout', 'error', 'expired', 'stalled'];

export function handoffQuestion(task) {
  return [
    `タスク「${task.title}」(${task.id})を、外の AI に任せます。外の AI はこの会話を読めません。`,
    'この会話で決めたことのうち、このタスクに関係するものだけを、次の4つの見出しで短く書いてください。',
    ...HANDOFF_HEADINGS.map((h, i) => `${i + 1}. ${h}${h === 'まだ決めていないこと' ? '(外の AI が勝手に決めてはいけない点)' : ''}`),
    '関係する話がこの会話にない見出しには「なし」と書きます。',
  ].join('\n');
}

// Whether a handoff answer is written under the headings.
export const handoffShaped = (text) => HANDOFF_HEADINGS.every((h) => String(text ?? '').includes(h));

// What the task says, and which conversation it is bound to, as a short fingerprint.
export function taskVersion(task, sessionId) {
  const said = [task.title, task.body ?? null, task.done_when ?? null, task.goal_id ?? null, task.mode, sessionId ?? null];
  return createHash('sha256').update(JSON.stringify(said)).digest('hex').slice(0, 16);
}

// Why a device would not answer (refused) or could not (failed), as the person and the asker
// read it. The detail the device sends goes to the person only.
export const REFUSE_KINDS = {
  off: '答える機械で、質問を受けるのが止まっています',
  not_allowed: '答える機械で、この会話のフォルダは答えてよい一覧にありません',
  work: '会話に仕事のフォルダが入っているので、答えません',
  too_long: '会話が長すぎて、答えられません',
  no_session: '答える機械に、この会話の記録がありません',
  revoked: '質問した鍵に、もう質問する権限がありません',
};
export const FAIL_KINDS = {
  auth: '答える機械のサインインが切れています',
  quota: '答える機械の利用枠が足りません',
  timeout: '時間内に答えが出ませんでした',
  isolation: '道具を持たない形で起動できなかったので、答えを捨てました',
  error: '答える途中で失敗しました',
  expired: '答える機械が1日のあいだ質問を取りに来ませんでした',
  stalled: '答える機械が途中で止まりました',
};

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const pad = (n) => String(n).padStart(2, '0');
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isSessionId = (v) => typeof v === 'string' && SESSION_ID.test(v);

// What the ledger itself looks for in an answer before it goes out without the person: the
// shapes of keys and mail addresses (the device masks them first; this is the second look).
const KEY_SHAPES = [
  /sk-(?:ant-)?[A-Za-z0-9_-]{16,}/, /gh[pousr]_[A-Za-z0-9]{20,}/, /github_pat_[A-Za-z0-9_]{20,}/, /xox[abposr]-[A-Za-z0-9-]{10,}/,
  /AKIA[0-9A-Z]{16}/, /AIza[0-9A-Za-z_-]{30,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];
export function ledgerFlags(text) {
  const out = [];
  if (KEY_SHAPES.some((re) => re.test(text))) out.push('鍵らしい文字列が残っています');
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text)) out.push('メールアドレスが残っています');
  return out;
}

export function originStore({ one, all, transaction, record, now, LedgerError, requireWriter, getTaskRow, deviceScope, getDeviceRow, addCheck }) {
  const iso = () => now().toISOString();
  const ago = (ms) => new Date(now().getTime() - ms).toISOString();
  const run = (sql, ...args) => one(`${sql} RETURNING 1`, ...args);

  function newId() {
    const d = now();
    const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
    for (;;) {
      let rand = '';
      for (let i = 0; i < 6; i += 1) rand += ID_CHARS[randomInt(ID_CHARS.length)];
      const id = `o_${stamp}_${rand}`;
      if (!one('SELECT 1 FROM origin_asks WHERE id = ?', id)) return id;
    }
  }

  const askRow = (id) => one('SELECT * FROM origin_asks WHERE id = ?', id) ?? null;
  const view = (r) => (r ? { ...r, flags: r.flags ? JSON.parse(r.flags) : [], usage: r.usage ? JSON.parse(r.usage) : null } : null);

  // A conversation an agent started on the device (the session-start hook). The same one again
  // (resumed) is kept as it was first seen.
  function recordSession({ device, session_id: sessionId, cwd = null, source = null }) {
    if (typeof device !== 'string' || !isSessionId(sessionId)) return false;
    const c = typeof cwd === 'string' && cwd.startsWith('/') ? cwd.slice(0, 1000) : null;
    const s = typeof source === 'string' ? source.slice(0, 20) : null;
    one('INSERT INTO sessions (device, session_id, cwd, source, started_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING 1', device, sessionId, c, s, iso());
    return true;
  }

  // Binds the conversation that started the task on this device, as the device's stop hook read
  // it from the conversation. The device must hold the task, or have started or made it lately.
  function bind({ task_id: taskId, session_id: sessionId, cwd = null }, opts) {
    const w = requireWriter(opts);
    if (!w.device) throw new LedgerError(['会話を結びつけるのは、デバイスの鍵だけです']);
    const problems = [];
    if (!isSessionId(sessionId)) problems.push('session_id は会話の id(UUID)です');
    const task = typeof taskId === 'string' ? getTaskRow(taskId) : null;
    if (!task) problems.push(`タスク ${taskId} がありません`);
    if (problems.length) throw new LedgerError(problems);
    const holds = one('SELECT 1 FROM holds WHERE task_id = ? AND device = ?', taskId, w.device);
    const started = one(
      "SELECT 1 FROM records WHERE entity = 'task' AND entity_id = ? AND device = ? AND action IN ('start', 'move', 'create') AND at >= ?",
      taskId, w.device, ago(BIND_HOURS * 3600_000),
    );
    if (!holds && !started) throw new LedgerError([`デバイス ${w.device} は、タスク ${taskId} を持っていないか、最近は持っても作ってもいません`]);
    const c = typeof cwd === 'string' && cwd.startsWith('/') ? cwd.slice(0, 1000) : null;
    return transaction(() => {
      const added = one(
        'INSERT INTO task_sessions (task_id, device, session_id, cwd, bound_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING 1',
        taskId, w.device, sessionId, c, iso(),
      );
      if (added) record(w, 'origin', taskId, 'bind', { session_id: { before: null, after: sessionId } });
      return { task_id: taskId, device: w.device, session_id: sessionId, bound: Boolean(added) };
    });
  }

  // Binds by hand a conversation that started a task before the stop hook bound them (the
  // person names both, on the device that holds the conversation; the device has already checked
  // its folders). The task must be of a profile an AI outside may ask about: a profile in the
  // write_profiles of a key with ask_origin. A task already bound keeps its conversation unless
  // force replaces it.
  function bindByHand({ task_id: taskId, session_id: sessionId, cwd = null, force = false }, opts) {
    const w = requireWriter(opts);
    if (!w.device) throw new LedgerError(['会話を結びつけるのは、デバイスの鍵だけです']);
    const problems = [];
    if (!isSessionId(sessionId)) problems.push('session_id は会話の id(UUID)です');
    const task = typeof taskId === 'string' ? getTaskRow(taskId) : null;
    if (!task) problems.push(`タスク ${taskId} がありません`);
    else if (task.state === 'discarded') problems.push(`タスク ${taskId} は破棄されています`);
    else if (!task.profile) problems.push('プロフィールの付いていないタスクは、仕事かどうかが分からないので、結べません');
    else {
      const askers = all('SELECT name FROM devices WHERE revoked_at IS NULL').map((r) => deviceScope(r.name)).filter((sc) => sc && sc.write.includes('ask_origin'));
      if (!askers.some((sc) => writesProfile(sc, task.profile))) problems.push(`プロフィール ${task.profile} のタスクは、元の会話に聞ける鍵がないので、結べません`);
    }
    if (problems.length) throw new LedgerError(problems);
    const before = sessionsOf(taskId);
    if (before.some((b) => b.device === w.device && b.session_id === sessionId)) return { task_id: taskId, device: w.device, session_id: sessionId, bound: false };
    if (before.length && !force) {
      throw new LedgerError([`タスク ${taskId} は、もう会話 ${before[0].session_id} と結ばれています。置き換えるときは force を付けます`]);
    }
    const c = typeof cwd === 'string' && cwd.startsWith('/') ? cwd.slice(0, 1000) : null;
    return transaction(() => {
      if (before.length) all('DELETE FROM task_sessions WHERE task_id = ? RETURNING 1', taskId);
      one('INSERT INTO task_sessions (task_id, device, session_id, cwd, bound_at) VALUES (?, ?, ?, ?, ?) RETURNING 1', taskId, w.device, sessionId, c, iso());
      record(w, 'origin', taskId, 'bind', { session_id: { before: before[0]?.session_id ?? null, after: sessionId }, by_hand: { before: null, after: true } });
      return { task_id: taskId, device: w.device, session_id: sessionId, bound: true, ...(before.length ? { replaced: before.map((b) => b.session_id) } : {}) };
    });
  }

  // The conversations bound to a task, newest first.
  const sessionsOf = (taskId) => all('SELECT * FROM task_sessions WHERE task_id = ? ORDER BY bound_at DESC, session_id', taskId);

  // Why the asker may not ask about the task now, or null. Asked again whenever the question moves.
  function refusal(asker, task) {
    if (!task) return 'タスクがありません';
    if (task.state === 'discarded') return 'タスクは破棄されています';
    const dev = getDeviceRow(asker);
    if (!dev || dev.revoked_at !== null) return `デバイス ${asker} はもうありません`;
    const scope = deviceScope(asker);
    if (!scope) return null;
    if (!scope.write.includes('ask_origin')) return 'この鍵には、元の会話に聞く権限(ask_origin)がありません';
    if (!task.profile) return 'プロフィールの付いていないタスクは、仕事かどうかが分からないので、聞けません';
    if (!writesProfile(scope, task.profile)) return `プロフィール ${task.profile} のタスクは、この鍵では聞けません`;
    return null;
  }

  // Where the handoff of the task for the asker stands:
  //   { state: 'ready', id, text, at }     a handoff to work from
  //   { state: 'not_needed' }              the person's side said the task needs none
  //   { state: 'no_origin' }               no conversation is bound to the task (yet)
  //   { state: 'waiting', id, for }        asked; for: 'device' (the answerer) or 'person' (held)
  //   { state: 'stopped', id, why }        it will not come for this version of the task
  //   { state: 'none' }                    none asked for this version of the task yet
  function handoffFor(taskId, asker) {
    const task = getTaskRow(taskId);
    if (!task) return { state: 'none' };
    if (task.no_handoff === 1) return { state: 'not_needed' };
    const bound = sessionsOf(taskId)[0];
    if (!bound) return { state: 'no_origin' };
    const version = taskVersion(task, bound.session_id);
    const last = one("SELECT * FROM origin_asks WHERE task_id = ? AND asker = ? AND kind = 'handoff' ORDER BY created_at DESC, id DESC LIMIT 1", taskId, asker);
    if (!last || last.task_version !== version) return { state: 'none' };
    if (last.state === 'queued' || last.state === 'running') return { state: 'waiting', id: last.id, for: 'device' };
    if (last.state === 'answered') return { state: 'waiting', id: last.id, for: 'person' };
    if (last.state === 'ok') {
      if (last.answer === null || last.answered_at < ago(HANDOFF_FRESH_HOURS * 3600_000)) return { state: 'none' };
      return { state: 'ready', id: last.id, text: last.answer, at: last.answered_at };
    }
    if (last.state === 'failed' && PASSING_FAILS.includes(last.reason)) return { state: 'none', after_fail: last.reason };
    const why = last.state === 'returned' ? 'ユーザーが、この引き継ぎ書を渡さないと決めました'
      : (last.state === 'refused' ? REFUSE_KINDS : FAIL_KINDS)[last.reason] ?? FAIL_KINDS.error;
    return { state: 'stopped', id: last.id, why };
  }

  // Asks the task's conversation for a handoff, for the asker (the ledger writes the request).
  // The caller has checked that the asker may hold the task otherwise.
  function requestHandoff(taskId, opts) {
    const w = requireWriter(opts);
    const task = getTaskRow(taskId);
    const why = refusal(w.device, task);
    if (why) throw new LedgerError([why]);
    const bound = sessionsOf(taskId)[0];
    if (!bound) throw new LedgerError([`タスク ${taskId} を始めた会話が分かりません`]);
    const open = one("SELECT id, kind FROM origin_asks WHERE task_id = ? AND state IN ('queued','running','answered')", taskId);
    if (open) return { id: open.id, created: false, kind: open.kind };
    const day = ago(24 * 3600_000);
    if (one("SELECT COUNT(*) AS n FROM origin_asks WHERE task_id = ? AND kind = 'handoff' AND created_at >= ?", taskId, day).n >= HANDOFF_PER_TASK_DAY) {
      throw new LedgerError([`1つのタスクの引き継ぎ書は、1日 ${HANDOFF_PER_TASK_DAY} 件までです`]);
    }
    if (one('SELECT COUNT(*) AS n FROM origin_asks WHERE asker = ? AND created_at >= ?', w.device, day).n >= ASKS_PER_DAY) {
      throw new LedgerError([`元の会話への質問と引き継ぎ書は、合わせて1日 ${ASKS_PER_DAY} 件までです`]);
    }
    const id = newId();
    const q = handoffQuestion(task);
    return transaction(() => {
      one(
        "INSERT INTO origin_asks (id, task_id, device, session_id, asker, actor, question, state, created_at, kind, task_version) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, 'handoff', ?) RETURNING 1",
        id, taskId, bound.device, bound.session_id, w.device, w.actor, q, iso(), taskVersion(task, bound.session_id),
      );
      record(w, 'origin', id, 'handoff', { task_id: { before: null, after: taskId }, device: { before: null, after: bound.device } });
      return { id, created: true, kind: 'handoff' };
    });
  }

  // Whether the asker may start the task now, as far as the handoff goes: { ok, handoff } or
  // { ok: false, state, text }. Asks for a handoff when none is there for this version.
  function handoffGate(taskId, opts) {
    const w = requireWriter(opts);
    let h = handoffFor(taskId, w.device);
    if (h.state === 'ready') return { ok: true, handoff: { id: h.id, text: h.text, at: h.at } };
    if (h.state === 'not_needed') return { ok: true, handoff: null };
    if (h.state === 'no_origin') {
      return { ok: false, state: 'no_origin', text: `handoff_no_origin: タスク ${taskId} を始めた会話がまだ分かりません。引き継ぎ書が取れないので、取らずに残します(手元で会話と結ばれるか、引き継ぎ不要の印が付けば取れます)` };
    }
    if (h.state === 'stopped') return { ok: false, state: 'stopped', text: `handoff_stopped: タスク ${taskId} の引き継ぎ書を受け取れませんでした(${h.why})。取らずに残します` };
    if (h.state === 'none') {
      let made;
      try {
        made = requestHandoff(taskId, w);
      } catch (err) {
        if (err instanceof LedgerError) return { ok: false, state: 'limit', text: `handoff_limit: ${err.problems.join(' ')}。取らずに残します` };
        throw err;
      }
      if (made.kind !== 'handoff') return { ok: false, state: 'busy', text: `handoff_busy: タスク ${taskId} には答えを待っている質問 ${made.id} があります。答えが出てから、もう一度 start します` };
      h = { state: 'waiting', id: made.id, for: 'device' };
    }
    const where = h.for === 'person' ? 'ユーザーの確認を待っています' : '元の会話の答えを待っています';
    return { ok: false, state: 'waiting', id: h.id, text: `handoff_waiting: タスク ${taskId} の引き継ぎ書を頼みました(${h.id}、${where})。持たずに次へ進み、for_me の handoff_ready に出てから、もう一度 start します` };
  }

  // An AI outside (or an agent) puts a question to the conversation that started the task.
  function ask({ task_id: taskId, question }, opts) {
    const w = requireWriter(opts);
    if (!w.device) throw new LedgerError(['質問を置くのは、デバイスの鍵だけです']);
    const problems = [];
    const q = typeof question === 'string' ? question.normalize('NFC').trim() : '';
    if (q === '') problems.push('質問(question)が要ります');
    if ([...q].length > QUESTION_MAX) problems.push(`質問は ${QUESTION_MAX} 文字までです`);
    const task = typeof taskId === 'string' ? getTaskRow(taskId) : null;
    const why = refusal(w.device, task);
    if (why) problems.push(task ? why : `タスク ${taskId} がありません`);
    if (problems.length) throw new LedgerError(problems);
    const bound = sessionsOf(taskId)[0];
    if (!bound) throw new LedgerError([`タスク ${taskId} を始めた会話が分かりません。手元のエージェントが start した会話だけに聞けます`]);
    const open = one("SELECT id FROM origin_asks WHERE task_id = ? AND state IN ('queued','running','answered')", taskId);
    if (open) throw new LedgerError([`タスク ${taskId} には、まだ答えの出ていない質問 ${open.id} があります。for_me で答えを待ちます`]);
    const day = ago(24 * 3600_000);
    if (one('SELECT COUNT(*) AS n FROM origin_asks WHERE asker = ? AND created_at >= ?', w.device, day).n >= ASKS_PER_DAY) {
      throw new LedgerError([`元の会話への質問は、1日 ${ASKS_PER_DAY} 件までです`]);
    }
    if (one("SELECT COUNT(*) AS n FROM origin_asks WHERE task_id = ? AND kind = 'question' AND created_at >= ?", taskId, day).n >= ASKS_PER_TASK_DAY) {
      throw new LedgerError([`1つのタスクに聞けるのは、1日 ${ASKS_PER_TASK_DAY} 件までです`]);
    }
    const row = {
      id: newId(), task_id: taskId, device: bound.device, session_id: bound.session_id, asker: w.device, actor: w.actor,
      question: q, state: 'queued', created_at: iso(),
    };
    return transaction(() => {
      one(
        'INSERT INTO origin_asks (id, task_id, device, session_id, asker, actor, question, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING 1',
        row.id, row.task_id, row.device, row.session_id, row.asker, row.actor, row.question, row.state, row.created_at,
      );
      record(w, 'origin', row.id, 'ask', { task_id: { before: null, after: taskId }, device: { before: null, after: row.device }, question_chars: { before: null, after: [...q].length } });
      return { id: row.id, task_id: taskId, state: 'queued' };
    });
  }

  const SERVER = { actor: 'warifuri', device: null };
  const taskTitle = (taskId) => getTaskRow(taskId)?.title ?? taskId;

  // Ends a question the device would not or could not answer, and tells the person in 確認待ち.
  function end(a, state, kind, detail, w) {
    const words = (state === 'refused' ? REFUSE_KINDS : FAIL_KINDS)[kind] ?? FAIL_KINDS.error;
    const t = iso();
    const check = addCheck({
      kind: 'origin', title: `元の会話に聞けませんでした: ${taskTitle(a.task_id)}`, task_id: a.task_id, url: `warifuri:${a.id}`,
      body: [words, typeof detail === 'string' && detail.trim() ? detail.trim().slice(0, 300) : null].filter(Boolean).join('\n'),
    }, w);
    run('UPDATE origin_asks SET state = ?, reason = ?, check_id = ?, decided_at = ?, decided_by = ? WHERE id = ?', state, kind, check.id, t, w.actor, a.id);
    record(w, 'origin', a.id, state === 'refused' ? 'refuse' : 'fail', { state: { before: a.state, after: state }, reason: { before: null, after: kind } });
  }

  // Questions no device took for a day, or that a device took and did not answer, end failed.
  function expire() {
    const old = all(
      "SELECT * FROM origin_asks WHERE (state = 'queued' AND created_at < ?) OR (state = 'running' AND claimed_at < ?) ORDER BY created_at",
      ago(QUEUED_HOURS * 3600_000), ago(RUNNING_MINUTES * 60_000),
    );
    if (!old.length) return [];
    return transaction(() => old.map((a) => {
      end(a, 'failed', a.state === 'queued' ? 'expired' : 'stalled', null, SERVER);
      return a.id;
    }));
  }

  // The text of questions that ended PURGE_DAYS ago is let go of.
  function purge() {
    const cut = ago(PURGE_DAYS * 24 * 3600_000);
    const due = all(
      "SELECT id FROM origin_asks WHERE purged_at IS NULL AND state IN ('ok','returned','refused','failed') AND COALESCE(decided_at, answered_at, created_at) < ?",
      cut,
    );
    if (!due.length) return 0;
    transaction(() => {
      for (const { id } of due) {
        run('UPDATE origin_asks SET question = NULL, answer = NULL, flags = NULL, purged_at = ? WHERE id = ?', iso(), id);
        record(SERVER, 'origin', id, 'purge', {});
      }
    });
    return due.length;
  }

  // What waits for the device: its queued questions, each checked again. A question whose
  // asker lost the right is refused here, before the device sees it.
  function queue(device) {
    expire();
    const rows = all("SELECT * FROM origin_asks WHERE state = 'queued' AND device = ? ORDER BY created_at, id", device);
    const out = [];
    for (const a of rows) {
      const why = refusal(a.asker, getTaskRow(a.task_id));
      if (why) {
        transaction(() => end(a, 'refused', 'revoked', why, SERVER));
        continue;
      }
      out.push({ id: a.id, task_id: a.task_id, session_id: a.session_id, created_at: a.created_at });
    }
    return out;
  }

  function mine(id, device, state) {
    const a = askRow(id);
    if (!a || a.device !== device) throw new LedgerError([`質問 ${id} はありません`]);
    if (a.state !== state) throw new LedgerError([`質問 ${id} は ${a.state} です`]);
    return a;
  }

  // The device takes a question to answer: the question, the conversation, the task.
  function claim(id, opts) {
    const w = requireWriter(opts);
    const a = mine(id, w.device, 'queued');
    const task = getTaskRow(a.task_id);
    const why = refusal(a.asker, task);
    return transaction(() => {
      if (why) {
        end(a, 'refused', 'revoked', why, w);
        return { id, state: 'refused' };
      }
      run("UPDATE origin_asks SET state = 'running', claimed_at = ? WHERE id = ?", iso(), id);
      record(w, 'origin', id, 'claim', { state: { before: 'queued', after: 'running' } });
      return { id, state: 'running', kind: a.kind, task_id: a.task_id, task_title: task.title, profile: task.profile, session_id: a.session_id, question: a.question };
    });
  }

  // The device's answer, checked on the device already; it waits in 確認待ち for the person.
  // An answer the device found nothing in (hold false) and the ledger finds no key or mail
  // address in goes to the asker at once (ok, decided by 'auto'); the rest waits in 確認待ち.
  function answer(id, { answer: text, flags = [], usage = null, hold } = {}, opts) {
    const w = requireWriter(opts);
    const a = mine(id, w.device, 'running');
    const problems = [];
    const t = typeof text === 'string' ? text.normalize('NFC').trim() : '';
    if (t === '') problems.push('答え(answer)が要ります');
    if ([...t].length > ANSWER_MAX) problems.push(`答えは ${ANSWER_MAX} 文字までです`);
    if (!Array.isArray(flags) || !flags.every((f) => typeof f === 'string' && f.length <= 200)) problems.push('flags は短い文字列の一覧です');
    if (problems.length) throw new LedgerError(problems);
    const why = refusal(a.asker, getTaskRow(a.task_id));
    return transaction(() => {
      if (why) {
        end(a, 'refused', 'revoked', why, w);
        return { id, state: 'refused' };
      }
      const u = usage && typeof usage === 'object' ? JSON.stringify(usage).slice(0, 1000) : null;
      const found = ledgerFlags(t);
      if (a.kind === 'handoff' && !handoffShaped(t)) found.push(`引き継ぎ書の見出し(${HANDOFF_HEADINGS.join('、')})がそろっていません`);
      const held = (typeof hold === 'boolean' ? hold : flags.length > 0) || found.length > 0;
      const allFlags = [...flags, ...found].slice(0, 20);
      if (!held) {
        const at = iso();
        run("UPDATE origin_asks SET state = 'ok', answer = ?, flags = ?, usage = ?, answered_at = ?, decided_at = ?, decided_by = 'auto' WHERE id = ?", t, JSON.stringify(allFlags), u, at, at, id);
        record(w, 'origin', id, 'answer', { state: { before: 'running', after: 'ok' }, answer_chars: { before: null, after: [...t].length }, auto: { before: null, after: true } });
        return { id, state: 'ok' };
      }
      const check = addCheck({ kind: 'origin', title: `${a.kind === 'handoff' ? '引き継ぎ書' : '元の会話の答え'}: ${taskTitle(a.task_id)}`, task_id: a.task_id, url: `warifuri:${id}` }, w);
      flags = allFlags;
      run("UPDATE origin_asks SET state = 'answered', answer = ?, flags = ?, usage = ?, check_id = ?, answered_at = ? WHERE id = ?", t, JSON.stringify(flags.slice(0, 20)), u, check.id, iso(), id);
      record(w, 'origin', id, 'answer', { state: { before: 'running', after: 'answered' }, answer_chars: { before: null, after: [...t].length }, flags: { before: null, after: flags.length } });
      return { id, state: 'answered', check_id: check.id };
    });
  }

  // The device would not answer (refused) or could not (failed).
  function fail(id, { kind, detail } = {}, opts) {
    const w = requireWriter(opts);
    const a = mine(id, w.device, 'running');
    const state = kind in REFUSE_KINDS ? 'refused' : kind in FAIL_KINDS ? 'failed' : null;
    if (!state) throw new LedgerError([`理由(kind)は ${[...Object.keys(REFUSE_KINDS), ...Object.keys(FAIL_KINDS)].join(', ')} のどれかです`]);
    transaction(() => end(a, state, kind, detail, w));
    return { id, state };
  }

  // The person's word on a check of kind origin (decideCheck calls it inside its transaction).
  // Only the person decides: the Web screens write as 'web'. An answer said OK goes to the asker
  // once the asker may still ask; a question that ended without an answer only gets read.
  function decided(check, decision, w) {
    const m = /^warifuri:(o_\S+)$/.exec(check.url ?? '');
    const a = m ? askRow(m[1]) : null;
    if (!a || a.state !== 'answered') return null;
    let state = decision === 'ok' ? 'ok' : 'returned';
    let reason = null;
    if (state === 'ok') {
      const why = refusal(a.asker, getTaskRow(a.task_id));
      if (why) {
        state = 'refused';
        reason = 'revoked';
      }
    }
    run('UPDATE origin_asks SET state = ?, reason = COALESCE(?, reason), decided_at = ?, decided_by = ? WHERE id = ?', state, reason, iso(), w.actor, a.id);
    record(w, 'origin', a.id, 'decide', { state: { before: 'answered', after: state } });
    return { id: a.id, state };
  }

  // What the asker gets back: its questions that moved since `from` (or in the last 7 days).
  // An answer is in only once the person said OK; a question waiting for the person says so.
  function forAsker(asker, from = null) {
    const since = from ?? ago(7 * 24 * 3600_000);
    return all(
      'SELECT * FROM origin_asks WHERE asker = ? AND MAX(created_at, COALESCE(answered_at, created_at), COALESCE(decided_at, created_at)) >= ? ORDER BY created_at DESC LIMIT 50',
      asker, since,
    ).map((a) => ({
      id: a.id,
      kind: a.kind,
      task_id: a.task_id,
      state: a.state === 'answered' ? 'waiting_for_person' : a.state,
      question: a.question,
      ...(a.state === 'ok' ? { answer: a.answer } : {}),
      ...(a.state === 'returned' ? { note: 'ユーザーがこの答えを渡さないと決めました。答えの中身が決まらなかったという意味ではありません。聞き方を変えて聞き直すか、ユーザーに直接聞きます' } : {}),
      ...(a.state === 'refused' || a.state === 'failed' ? { note: (a.state === 'refused' ? REFUSE_KINDS : FAIL_KINDS)[a.reason] ?? FAIL_KINDS.error } : {}),
      created_at: a.created_at,
      decided_at: a.decided_at,
    }));
  }

  // The questions for the person's screens, newest first: the whole of each.
  const recent = (limit = 50) => all('SELECT * FROM origin_asks ORDER BY created_at DESC, id DESC LIMIT ?', limit).map(view);

  return { recordSession, bind, bindByHand, sessionsOf, handoffFor, requestHandoff, handoffGate, ask, queue, claim, answer, fail, decided, expire, purge, forAsker, get: (id) => view(askRow(id)), recent };
}
