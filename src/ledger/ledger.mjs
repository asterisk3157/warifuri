// The ledger: goals, tasks, their order, holds, habits, places, devices and the secretary's
// autonomy levels, reports and the conversation with the secretary (threads and messages), kept in one SQLite file through node:sqlite. Every write is
// checked against rules.mjs, runs in one transaction and appends one row to `records` (who
// changed what, from which device, before/after). A refused write changes nothing and throws
// a LedgerError carrying every problem found.
// replaceFromSnapshot() is the one write that takes rows breaking the rules: it stores them
// with `review` set, and the next write to such a row must pass the rules (which clears it).
// Bookings (予定) give time to a task, a habit or a fixed appointment; they may overlap, and
// unlike tasks they may be deleted (unbook), with the deleted row kept in the record.
// Devices hold the keys for the MCP endpoint; only a hash of each key is stored. OAuth
// clients, codes and tokens (oauth.mjs) also resolve to a device, and are stored as hashes too.
// Nothing is hidden from a reader: whoever may open the ledger sees all of it.

import { DatabaseSync } from 'node:sqlite';
import { randomInt, randomBytes, createHash } from 'node:crypto';
import { migrate } from './schema.mjs';
import { checkEnvelope, prepareSnapshot } from './snapshot.mjs';
import { comparablePath, deepestContaining } from './paths.mjs';
import { renderFlow } from './flow.mjs';
import { oauthStore } from './oauth.mjs';
import { peopleStore } from './people.mjs';
import { originStore } from './origin.mjs';
import { githubStore } from './github.mjs';
import { normalizeScope, parseScope, isGuestScope } from './scope.mjs';
import {
  STATES,
  CLOSED_STATES,
  REPORT_KINDS,
  THREAD_RUNNERS,
  PROPOSAL_ANSWERS,
  ANSWER_MAX,
  charLength,
  HUMAN_TIME_MODES,
  ALL_STATE_FIELDS,
  RELEASING_STATES,
  isValidId,
  isValidDateTime,
  checkActor,
  checkWriterDevice,
  checkGoal,
  checkGoalTakesHumanTask,
  checkTask,
  checkBlock,
  checkHabit,
  habitRuleText,
  readHabitRule,
  checkPlace,
  checkBooking,
  checkReport,
  checkPrep,
  checkMessage,
  checkProposal,
  checkAsk,
  ASK_QUESTIONS_MAX,
  WITHDRAW_REASON_MAX,
  checkReplyOptions,
  REPLY_CALENDAR_DAYS,
  REPLY_CALENDAR_MARKS,
  checkAutonomy,
  checkStateExtra,
  AUTONOMY_KINDS,
  AUTONOMY_OUTCOMES,
  AUTONOMY_STREAK,
  applyState,
} from './rules.mjs';

export class LedgerError extends Error {
  // details: extra fields for the caller, such as heldTaskId when start() is refused.
  constructor(problems, details = {}) {
    super(problems.join(' / '));
    this.name = 'LedgerError';
    this.problems = problems;
    Object.assign(this, details);
  }
}

const GOAL_COLUMNS = [
  'id', 'title', 'outcome', 'due', 'due_provisional', 'state', 'mode', 'human_led', 'profile',
  'waiting_on', 'waiting_for', 'result', 'reason', 'defer_until', 'review', 'created_at', 'updated_at', 'closed_at',
];
const TASK_COLUMNS = [
  'id', 'title', 'body', 'done_when', 'goal_id', 'state', 'mode', 'load', 'estimate_min', 'due', 'due_provisional',
  'place_id', 'waiting_on', 'waiting_for', 'result', 'reason', 'defer_until', 'next', 'delegated', 'review',
  'created_at', 'updated_at', 'closed_at', 'only_at', 'priority', 'prep_wanted_at', 'cloud_ok', 'unverified', 'no_handoff',
];
const HABIT_COLUMNS = ['id', 'title', 'rule', 'duration_min', 'goal_id', 'active', 'created_at', 'updated_at'];
const PLACE_COLUMNS = ['id', 'name', 'profile', 'created_at', 'updated_at'];
const BOOKING_COLUMNS = [
  'id', 'title', 'kind', 'task_id', 'habit_id', 'starts_at', 'ends_at', 'note', 'location', 'organizer', 'source', 'external_id', 'created_at', 'updated_at',
];
// Fields book() takes; id names the booking to change.
const BOOKING_FIELDS = ['id', 'title', 'kind', 'task_id', 'habit_id', 'starts_at', 'ends_at', 'note', 'location', 'organizer', 'source', 'external_id'];

// Fields a caller may change with update(); state and its fields go through setState().
const GOAL_EDITABLE = ['title', 'outcome', 'due', 'due_provisional', 'mode', 'human_led', 'profile'];
const TASK_EDITABLE = [
  'title', 'body', 'done_when', 'due', 'due_provisional', 'mode', 'load', 'goal_id', 'estimate_min', 'place_id',
  'next', 'delegated', 'only_at', 'priority', 'cloud_ok', 'no_handoff',
];
const HABIT_EDITABLE = ['title', 'rule', 'duration_min', 'goal_id', 'active'];
const FLAG_FIELDS = ['due_provisional', 'human_led', 'active', 'delegated', 'cloud_ok', 'unverified', 'no_handoff'];
const REPORT_COLUMNS = ['id', 'kind', 'title', 'body', 'device', 'created_at'];
const CHECK_COLUMNS = ['id', 'kind', 'title', 'body', 'url', 'task_id', 'profile', 'device', 'actor', 'state', 'note', 'decided_at', 'decided_by', 'created_at', 'unsuited', 'assumed'];
// Why a task an AI outside closed was not work for it (decide_check unsuited).
export const UNSUITED_KINDS = ['context_local', 'needs_person', 'local_tools', 'other'];
// At most this many lines of what an AI outside decided by itself, each this long.
export const ASSUMED_MAX = 10;
export const ASSUMED_CHARS = 200;
const UNSUITED_NEXT = {
  context_local: 'Muse に向いていなかった: 文脈が手元にしかない。手元で進める',
  needs_person: 'Muse に向いていなかった: ユーザーの判断が要る。手元で進める',
  local_tools: 'Muse に向いていなかった: 手元の道具が要る。手元で進める',
  other: 'Muse に向いていなかった。手元で進める',
};
export const CHECK_KINDS = ['closed', 'pr', 'deploy', 'draft', 'outside', 'origin', 'other'];
// How many reports one read returns: by default, and at most.
export const REPORTS_DEFAULT = 10;
export const REPORTS_MAX = 50;
const THREAD_COLUMNS = [
  'id', 'kind', 'title', 'runner', 'session_id', 'seen_until', 'parent_id', 'read_until', 'pending_options', 'pending_calendar', 'created_at', 'updated_at',
];
const MESSAGE_COLUMNS = [
  'id', 'thread_id', 'role', 'kind', 'body', 'title', 'autonomy_kind', 'about', 'state', 'answer', 'answered_at',
  'done_at', 'done_note', 'data', 'actor', 'device', 'created_at',
];
const ATTACHMENT_COLUMNS = ['id', 'name', 'type', 'size', 'sha256', 'message_id', 'device', 'created_at'];
// How large a message's data may be, as JSON.
const DATA_MAX = 64 * 1024;
// How many files go with one message.
export const ATTACHMENTS_MAX = 4;
// The secretary's thread and its title.
export const SECRETARY_THREAD = { kind: 'secretary', title: '秘書' };
// The thread of the agents' requests and the secretary's replies to them (one).
export const AGENT_THREAD = { kind: 'agent', title: 'エージェント' };
// How many messages one read returns: by default, and at most.
export const MESSAGES_DEFAULT = 50;
export const MESSAGES_MAX = 200;
const ID_PREFIX = { goal: 'g', task: 't', habit: 'h', place: 'p', booking: 'b', report: 'r', thread: 'c', message: 'm', attachment: 'a', check: 'k' };
const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const DAY_MS = 24 * 60 * 60 * 1000;
// A device's last_seen_at is written at most once in this long.
const SEEN_MS = 60 * 1000;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
// Words that make a task read like something to look into ahead (下調べの候補).
const PREP_WORDS = /調べ|調査|検証|比較|試作|試す|試し|選定|リサーチ|見積|洗い出|PoC|research|investigat|prototype|survey|evaluat|compare/i;
// What the person made of a 下調べ: useful (役に立った), duplicate (二度手間: it was already
// known), off (的外れ: not what was wanted).
export const PREP_RATINGS = ['useful', 'duplicate', 'off'];
const RATING_WORDS = { useful: '役に立った', duplicate: '二度手間', off: '的外れ' };
// How prepCandidates scores a task (下調べの候補の点). Change the weights here.
export const PREP_SCORE = {
  wanted: 100, // someone asked for a 下調べ (prep_wanted), not yet answered by one
  perBlocked: 8, // each open task it holds up
  blockedMax: 5, // counted up to this many
  overdue: 30, // its due date has passed
  duePerDay: 2, // per day nearer than dueDays
  dueDays: 14,
  provisional: 0.5, // a provisional due date counts this much
  humanResearch: 15, // takes the person's time (human, human_with_ai) and reads like research
  humanWithAi: 5, // human_with_ai, whatever its words
  words: 5, // reads like research
  goalPerDay: 0.5, // per day nearer than goalDays, for its goal's due date
  goalDays: 30,
  noPrep: 10, // no 下調べ yet
  badPerNet: 6, // per rating of duplicate or off beyond useful, in its goal or profile
  badMax: 24,
};
// How prepCandidates reads the past: a 下調べ newer than this sends a task last; a write by
// someone (not a guest, not the secretary) newer than this marks it recently_touched; ratings
// newer than this count. And how much of what is known it shows.
export const PREP_RECENT_DAYS = 3;
export const PREP_TOUCHED_DAYS = 2;
export const PREP_RATING_DAYS = 30;
export const PREP_DAILY = 8;
export const PREP_LIMIT = 5;
const KNOWN_BODY = 400;
const KNOWN_RECENT = 5;
const KNOWN_PREPS = 3;
const KNOWN_SUMMARY = 300;
const FEEDBACK_ITEMS = 5;
const blank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

// A task with the profile it belongs to: its goal's if it has a goal, else its place's (原則20).
const TASK_SELECT =
  'SELECT t.*, CASE WHEN t.goal_id IS NOT NULL THEN g.profile ELSE p.profile END AS profile ' +
  'FROM tasks t LEFT JOIN goals g ON g.id = t.goal_id LEFT JOIN places p ON p.id = t.place_id';

// A device's name: 1–64 letters, digits, dots, underscores or hyphens.
const DEVICE_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const hashKey = (key) => createHash('sha256').update(key, 'utf8').digest('hex');

const pad = (n, w = 2) => String(n).padStart(w, '0');

// true/false become 1/0 so SQLite can store them; anything else is left for the rules to refuse.
function normalizeFlags(fields) {
  const out = { ...fields };
  for (const f of FLAG_FIELDS) {
    if (out[f] === true) out[f] = 1;
    else if (out[f] === false) out[f] = 0;
  }
  return out;
}

// Rows as returned to callers: 0/1 flags become booleans, review becomes an array (or null).
function present(row) {
  if (!row) return row;
  const out = { ...row };
  for (const f of FLAG_FIELDS) if (f in out) out[f] = out[f] === 1;
  if ('review' in out) out.review = out.review === null ? null : JSON.parse(out.review);
  return out;
}

// A habit as returned to callers: its rule as an object (as stored text when it cannot be read).
function habitView(row) {
  if (!row) return row;
  const out = present(row);
  out.rule = readHabitRule(row.rule).rule ?? row.rule;
  return out;
}

function diff(before, after, columns) {
  const changes = {};
  for (const c of columns) {
    if (c === 'updated_at' || c === 'created_at') continue;
    const b = before ? (before[c] ?? null) : null;
    const a = after ? (after[c] ?? null) : null;
    if (b !== a) changes[c] = { before: b, after: a };
  }
  return changes;
}

// The kinds of activity(): which records of goals and tasks count as something that moved.
export const ACTIVITY_KINDS = ['created', 'started', 'released', 'waiting', 'deferred', 'resumed', 'done', 'discarded', 'reopened', 'prepped'];
export const ACTIVITY_MAX_DAYS = 31;
export const ACTIVITY_ITEMS_MAX = 50;

export function activityKind(entity, action, changes) {
  if (action === 'create') return 'created';
  if (action === 'reopen') return 'reopened';
  if (entity === 'task' && action === 'start') return 'started';
  if (entity === 'task' && (action === 'release' || action === 'expire')) return 'released';
  if (entity === 'task' && action === 'prep') return 'prepped';
  if (action !== 'state' || !changes.state) return null;
  const { before, after } = changes.state;
  if (after === 'ready') return ['waiting', 'deferred'].includes(before) ? 'resumed' : null;
  if (after === 'running') return entity === 'task' ? 'started' : null;
  return ACTIVITY_KINDS.includes(after) ? after : null;
}

function unknownFields(fields, allowed) {
  return Object.keys(fields)
    .filter((k) => !allowed.includes(k))
    .map((k) => `${k} はここでは書けません`);
}

// Who is writing: { actor, device } from a write's options. device may be left out.
function requireWriter(opts) {
  const p = [...checkActor(opts?.actor), ...checkWriterDevice(opts?.device)];
  if (p.length) throw new LedgerError(p);
  return { actor: opts.actor, device: opts.device ?? null };
}

function checkDeviceName(name) {
  if (typeof name !== 'string' || !DEVICE_NAME.test(name)) {
    throw new LedgerError(['デバイスの名前は、英数字と . _ - の 1〜64 文字です']);
  }
}

export function openLedger(path, options = {}) {
  const now = options.now ?? (() => new Date());
  const db = new DatabaseSync(path);
  let open = true;
  try {
    db.exec('PRAGMA foreign_keys = ON');
    // Deleted rows are overwritten, so a person forgotten does not linger in free pages.
    db.exec('PRAGMA secure_delete = ON');
    if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
    migrate(db);
  } catch (err) {
    // A refused file stays closed; on Windows an open handle would keep it locked.
    db.close();
    throw err;
  }

  const nowIso = () => now().toISOString();

  // A write inside another write joins the outer transaction, so both commit or neither does.
  let depth = 0;
  function transaction(fn) {
    if (depth > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    depth += 1;
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    } finally {
      depth -= 1;
    }
  }

  function record(writer, entity, entityId, action, changes) {
    db.prepare(
      'INSERT INTO records (at, actor, device, entity, entity_id, action, changes) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(nowIso(), writer.actor, writer.device, entity, entityId, action, JSON.stringify(changes));
  }

  function insert(table, columns, row) {
    const cols = columns.filter((c) => row[c] !== undefined);
    db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(
      ...cols.map((c) => (row[c] !== null && typeof row[c] === 'object' ? JSON.stringify(row[c]) : row[c])),
    );
  }

  // An object (a message's data) is stored as JSON.
  const cell = (v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : (v ?? null));
  function updateRow(table, columns, row) {
    const cols = columns.filter((c) => c !== 'id');
    db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(
      ...cols.map((c) => cell(row[c])),
      row.id,
    );
  }

  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const getGoalRow = (id) => one('SELECT * FROM goals WHERE id = ?', id);
  const getTaskRow = (id) => one(`${TASK_SELECT} WHERE t.id = ?`, id);
  const getHabitRow = (id) => one('SELECT * FROM habits WHERE id = ?', id);
  const getPlaceRow = (id) => one('SELECT * FROM places WHERE id = ?', id);
  const getDeviceRow = (name) => one('SELECT * FROM devices WHERE name = ?', name);
  const getHoldRow = (taskId) => one('SELECT * FROM holds WHERE task_id = ?', taskId);
  const getBookingRow = (id) => one('SELECT * FROM bookings WHERE id = ?', id);

  function idTaken(id) {
    return !!one(
      'SELECT 1 FROM goals WHERE id = ? UNION ALL SELECT 1 FROM tasks WHERE id = ? ' +
        'UNION ALL SELECT 1 FROM habits WHERE id = ? UNION ALL SELECT 1 FROM places WHERE id = ? ' +
        'UNION ALL SELECT 1 FROM bookings WHERE id = ? UNION ALL SELECT 1 FROM reports WHERE id = ? ' +
        'UNION ALL SELECT 1 FROM threads WHERE id = ? UNION ALL SELECT 1 FROM messages WHERE id = ? ' +
        'UNION ALL SELECT 1 FROM attachments WHERE id = ? UNION ALL SELECT 1 FROM checks WHERE id = ?',
      id, id, id, id, id, id, id, id, id, id,
    );
  }

  // g_YYYYMMDDHHMMSS_xxxxxx in UTC from the clock, or the caller's id if it fits the pattern.
  function chooseId(kind, supplied, problems) {
    if (supplied !== undefined && supplied !== null) {
      if (!isValidId(supplied)) {
        problems.push(`id ${supplied} は x_YYYYMMDDHHMMSS_xxxxxx の形ではありません`);
        return supplied;
      }
      if (idTaken(supplied)) problems.push(`id ${supplied} はもう使われています`);
      return supplied;
    }
    const d = now();
    const stamp =
      `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
      `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
    for (;;) {
      let rand = '';
      for (let i = 0; i < 6; i += 1) rand += ID_CHARS[randomInt(ID_CHARS.length)];
      const id = `${ID_PREFIX[kind]}_${stamp}_${rand}`;
      if (!idTaken(id)) return id;
    }
  }

  // Splits create() input into the row's own fields and an optional initial state.
  function initialState(fields, problems) {
    const state = fields.state ?? 'ready';
    if (!STATES.includes(state)) return { state, extra: {} };
    const extra = {};
    for (const f of ALL_STATE_FIELDS) if (fields[f] !== undefined) extra[f] = fields[f];
    problems.push(...checkStateExtra(state, extra));
    return { state, extra };
  }

  // A discarded task is work that will not be done, so it does not make its goal take a
  // person's time.
  const goalHasHumanTimeTask = (goalId) =>
    !!one(
      `SELECT 1 FROM tasks WHERE goal_id = ? AND state <> 'discarded' AND mode IN (${HUMAN_TIME_MODES.map(() => '?').join(', ')})`,
      goalId,
      ...HUMAN_TIME_MODES,
    );

  // The rules for a goal or task row about to be written. content: the write sets the
  // task's own fields (create, update), so a human-time task must also find its goal ready
  // to be a human-time goal (原則1). State changes alone do not re-check the goal.
  function validate(kind, row, { content = false } = {}) {
    if (kind === 'goal') return checkGoal(row, { hasHumanTimeTask: goalHasHumanTimeTask(row.id) });
    const goal = row.goal_id ? getGoalRow(row.goal_id) : null;
    const p = checkTask(row, {
      goalExists: row.goal_id ? !!goal : true,
      placeExists: row.place_id ? !!getPlaceRow(row.place_id) : true,
    });
    if (content) p.push(...checkGoalTakesHumanTask(row, goal));
    return p;
  }

  // A task's hold as callers see it, or null.
  function holdView(taskId) {
    const h = one(
      'SELECT h.device, h.place_id, p.name AS place_name, h.since, h.expires_at FROM holds h LEFT JOIN places p ON p.id = h.place_id WHERE h.task_id = ?',
      taskId,
    );
    return h ? { ...h } : null;
  }

  function allHolds() {
    return new Map(
      all('SELECT h.task_id, h.device, h.place_id, p.name AS place_name, h.since, h.expires_at FROM holds h LEFT JOIN places p ON p.id = h.place_id').map(
        ({ task_id, ...h }) => [task_id, h],
      ),
    );
  }

  const taskView = (row, holds) => ({
    ...present(row), prep_wanted: Boolean(row.prep_wanted_at), hold: holds ? (holds.get(row.id) ?? null) : holdView(row.id),
  });

  function createGoal(fields, opts) {
    const w = requireWriter(opts);
    const input = normalizeFlags(fields ?? {});
    const problems = unknownFields(input, ['id', 'state', ...GOAL_EDITABLE, ...ALL_STATE_FIELDS]);
    const id = chooseId('goal', input.id, problems);
    const { state, extra } = initialState(input, problems);
    const t = nowIso();
    let row = {
      id, title: input.title, outcome: input.outcome ?? null, due: input.due ?? null,
      due_provisional: input.due_provisional ?? 0, state: 'ready', mode: input.mode,
      human_led: input.human_led ?? 0, profile: input.profile ?? null, created_at: t, updated_at: t,
    };
    row = applyState(row, state, extra, t);
    problems.push(...checkGoal(row));
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      insert('goals', GOAL_COLUMNS, row);
      record(w, 'goal', id, 'create', diff(null, row, GOAL_COLUMNS));
      return present(getGoalRow(id));
    });
  }

  // after: the tasks that come before this one (原則3), linked in the same transaction.
  function createTask(fields, opts) {
    const w = requireWriter(opts);
    const { after: afterIds, ...rest } = fields ?? {};
    const input = normalizeFlags(rest);
    const problems = unknownFields(input, ['id', 'state', 'unverified', ...TASK_EDITABLE, ...ALL_STATE_FIELDS]);
    const before = afterIds === undefined || afterIds === null ? [] : Array.isArray(afterIds) ? afterIds : [afterIds];
    for (const b of before) {
      if (typeof b !== 'string' || !getTaskRow(b)) problems.push(`先にやるタスク ${b} がありません`);
    }
    const id = chooseId('task', input.id, problems);
    const { state, extra } = initialState(input, problems);
    const t = nowIso();
    let row = {
      id, title: input.title, body: input.body ?? null, done_when: input.done_when ?? null,
      goal_id: input.goal_id ?? null, state: 'ready', mode: input.mode, load: input.load ?? null,
      estimate_min: input.estimate_min ?? null, due: input.due ?? null, due_provisional: input.due_provisional ?? 0,
      place_id: input.place_id ?? null, next: input.next ?? null, delegated: input.delegated ?? 0,
      only_at: input.only_at ?? null, priority: input.priority ?? null, cloud_ok: input.cloud_ok ?? 0,
      unverified: input.unverified ?? 0, no_handoff: input.no_handoff ?? 0,
      created_at: t, updated_at: t,
    };
    row = applyState(row, state, extra, t);
    problems.push(...validate('task', row, { content: true }));
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      insert('tasks', TASK_COLUMNS, row);
      record(w, 'task', id, 'create', diff(null, row, TASK_COLUMNS));
      for (const b of new Set(before)) {
        db.prepare('INSERT INTO blocks (before_id, after_id, created_at) VALUES (?, ?, ?)').run(b, id, t);
        record(w, 'block', `${b}>${id}`, 'link', { before_id: b, after_id: id });
      }
      // 原則19: a task made from text that came from outside waits for the person's look.
      if (row.unverified === 1) addCheck({ kind: 'outside', title: row.title, body: row.body, task_id: id }, w);
      return taskView(getTaskRow(id));
    });
  }

  // Finds a goal or a task by id. Ids may carry any one-letter prefix, so both tables are searched.
  function findItem(id) {
    const goal = getGoalRow(id);
    if (goal) return { kind: 'goal', row: goal, table: 'goals', columns: GOAL_COLUMNS };
    const task = getTaskRow(id);
    if (task) return { kind: 'task', row: task, table: 'tasks', columns: TASK_COLUMNS };
    return null;
  }

  const itemView = (kind, id) => (kind === 'goal' ? present(getGoalRow(id)) : taskView(getTaskRow(id)));

  // Writes a changed goal or task with one record; returns the row unchanged when nothing
  // differs. extra.changes are added to the record; extra.also runs inside the transaction.
  function writeItem(item, next, w, action, extra = {}) {
    const changes = { ...diff(item.row, next, item.columns), ...(extra.changes ?? {}) };
    if (Object.keys(changes).length === 0) return itemView(item.kind, item.row.id);
    next.updated_at = nowIso();
    return transaction(() => {
      updateRow(item.table, item.columns, next);
      extra.also?.();
      record(w, item.kind, next.id, action, changes);
      return itemView(item.kind, next.id);
    });
  }

  function update(id, fields, opts) {
    const w = requireWriter(opts);
    const item = findItem(id);
    if (!item) throw new LedgerError([`${id} というゴールもタスクもありません`]);
    // prep_wanted (a task's 下調べを頼む印): true keeps when it was first asked, false clears it.
    const { prep_wanted: wanted, ...rest } = fields ?? {};
    const input = normalizeFlags(rest);
    const problems = unknownFields(input, item.kind === 'goal' ? GOAL_EDITABLE : TASK_EDITABLE);
    const next = { ...item.row };
    for (const [k, v] of Object.entries(input)) next[k] = v === undefined ? next[k] : v;
    if (wanted !== undefined) {
      if (item.kind !== 'task') problems.push('下調べを頼む印(prep_wanted)は、タスクにだけ付けられます');
      else if (typeof wanted !== 'boolean') problems.push('下調べを頼む印(prep_wanted)は true か false です');
      else next.prep_wanted_at = wanted ? (item.row.prep_wanted_at ?? nowIso()) : null;
    }
    problems.push(...validate(item.kind, next, { content: true }));
    if (problems.length) throw new LedgerError(problems);
    next.review = null; // the row now passes the rules
    return writeItem(item, next, w, 'update');
  }

  const holdChange = (h) => (h ? { device: h.device, place_id: h.place_id } : null);

  // Moves a goal or task to `state`. A task moved to done, discarded, waiting or deferred lets
  // go of its hold, and extra.next may leave a line for whoever picks it up next. On closing,
  // extra.learned (what the work taught) is kept in the record of the close; the MCP close
  // also writes it to the profile's knowledge (as a note from an agent).
  function setState(id, state, extra = {}, opts) {
    const w = requireWriter(opts);
    const item = findItem(id);
    if (!item) throw new LedgerError([`${id} というゴールもタスクもありません`]);
    const { next: nextStep, learned, artifacts, ...fields } = extra ?? {};
    const problems = [];
    if (!STATES.includes(state)) problems.push(`状態は ${STATES.join(', ')} のどれかです`);
    else problems.push(...checkStateExtra(state, fields));
    if (nextStep !== undefined) {
      if (item.kind !== 'task') problems.push('next はタスクにだけ書けます');
      else if (!RELEASING_STATES.includes(state)) problems.push(`next は、手放すとき(${RELEASING_STATES.join(', ')})だけ書けます`);
    }
    if (learned !== undefined) {
      if (!CLOSED_STATES.includes(state)) problems.push(`分かったこと(learned)は、閉じるとき(${CLOSED_STATES.join(', ')})だけ渡せます`);
      else if (typeof learned !== 'string' || learned.trim() === '') problems.push('分かったこと(learned)は空でない文字列です');
    }
    if (artifacts !== undefined) {
      if (!CLOSED_STATES.includes(state)) problems.push(`成果の置き場所(artifacts)は、閉じるとき(${CLOSED_STATES.join(', ')})だけ渡せます`);
      else if (!Array.isArray(artifacts) || !artifacts.every((a) => a && typeof a.url === 'string' && a.url.trim() !== '')) {
        problems.push('成果の置き場所(artifacts)は { label, url } の一覧です');
      }
    }
    if (problems.length) throw new LedgerError(problems);
    const next = applyState(item.row, state, fields, nowIso());
    if (nextStep !== undefined) next.next = nextStep;
    problems.push(...validate(item.kind, next));
    if (problems.length) throw new LedgerError(problems);
    next.review = null; // the row now passes the rules
    const noted = {
      ...(learned !== undefined ? { learned: { before: null, after: learned } } : {}),
      ...(artifacts !== undefined ? { artifacts: { before: null, after: artifacts.map((a) => ({ label: a.label ?? null, url: a.url.trim() })) } } : {}),
    };
    const hold = item.kind === 'task' && RELEASING_STATES.includes(state) ? getHoldRow(id) : null;
    if (!hold) return writeItem(item, next, w, 'state', { changes: noted });
    return writeItem(item, next, w, 'state', {
      changes: { ...noted, hold: { before: holdChange(hold), after: null } },
      also: () => db.prepare('DELETE FROM holds WHERE task_id = ?').run(id),
    });
  }

  // done or discarded back to ready; the result or reason is cleared (原則5: 破棄は元に戻せる).
  function reopen(id, opts) {
    const w = requireWriter(opts);
    const item = findItem(id);
    if (!item) throw new LedgerError([`${id} というゴールもタスクもありません`]);
    if (!CLOSED_STATES.includes(item.row.state)) {
      throw new LedgerError([`${id} は閉じていません(いまは ${item.row.state})。戻せるのは done か discarded だけです`]);
    }
    const next = applyState(item.row, 'ready', {}, nowIso());
    const problems = validate(item.kind, next);
    if (problems.length) throw new LedgerError(problems);
    next.review = null;
    return writeItem(item, next, w, 'reopen');
  }

  // Back to ready from deferred or waiting (reopen is for closed rows).
  function resume(id, opts) {
    const item = findItem(id);
    if (!item) throw new LedgerError([`${id} というゴールもタスクもありません`]);
    if (!['deferred', 'waiting'].includes(item.row.state)) {
      throw new LedgerError([`${id} は先送りでも待ちでもありません(いまは ${item.row.state})。閉じたものを戻すときは reopen です`]);
    }
    return setState(id, 'ready', {}, opts);
  }

  // The tasks before taskId (順序) that are not closed yet.
  function openBefore(taskId) {
    const closed = CLOSED_STATES.map(() => '?').join(', ');
    return all(
      `SELECT p.id FROM blocks b JOIN tasks p ON p.id = b.before_id WHERE b.after_id = ? AND p.state NOT IN (${closed}) ORDER BY p.id`,
      taskId,
      ...CLOSED_STATES,
    ).map((r) => r.id);
  }

  // Is `target` reachable from `start` along before→after edges?
  function reachable(start, target) {
    return !!one(
      'WITH RECURSIVE r(id) AS (SELECT after_id FROM blocks WHERE before_id = ? ' +
        'UNION SELECT b.after_id FROM blocks b JOIN r ON b.before_id = r.id) ' +
        'SELECT 1 FROM r WHERE id = ?',
      start,
      target,
    );
  }

  function link(beforeId, afterId, opts) {
    const w = requireWriter(opts);
    const ctx = {
      beforeIsTask: !!getTaskRow(beforeId),
      afterIsTask: !!getTaskRow(afterId),
    };
    ctx.createsCycle = ctx.beforeIsTask && ctx.afterIsTask && reachable(afterId, beforeId);
    const problems = checkBlock(beforeId, afterId, ctx);
    if (problems.length) throw new LedgerError(problems);
    if (one('SELECT 1 FROM blocks WHERE before_id = ? AND after_id = ?', beforeId, afterId)) {
      return { before_id: beforeId, after_id: afterId };
    }
    return transaction(() => {
      db.prepare('INSERT INTO blocks (before_id, after_id, created_at) VALUES (?, ?, ?)').run(beforeId, afterId, nowIso());
      record(w, 'block', `${beforeId}>${afterId}`, 'link', { before_id: beforeId, after_id: afterId });
      return { before_id: beforeId, after_id: afterId };
    });
  }

  function unlink(beforeId, afterId, opts) {
    const w = requireWriter(opts);
    if (!one('SELECT 1 FROM blocks WHERE before_id = ? AND after_id = ?', beforeId, afterId)) {
      throw new LedgerError([`${beforeId} → ${afterId} の順序はありません`]);
    }
    return transaction(() => {
      db.prepare('DELETE FROM blocks WHERE before_id = ? AND after_id = ?').run(beforeId, afterId);
      record(w, 'block', `${beforeId}>${afterId}`, 'unlink', { before_id: beforeId, after_id: afterId });
      return { before_id: beforeId, after_id: afterId };
    });
  }

  // 着手. The device starts working on the task in a place (placeId may be null: no
  // registered place). A device holds one task per place: holding another there is refused,
  // and the error's heldTaskId names the one it holds. A task held elsewhere moves here, with a
  // 'move' record. A ready task becomes running. expiresAt (an ISO time) makes the hold end by
  // itself then (expireHolds); a guest's hold always has one. Starting again renews it.
  function start(taskId, { device, placeId = null, expiresAt = null } = {}, opts) {
    const w = requireWriter(opts);
    const task = getTaskRow(taskId);
    if (!task) throw new LedgerError([`${taskId} というタスクはありません`]);
    const place = placeId ?? null;
    const problems = [];
    if (CLOSED_STATES.includes(task.state)) problems.push(`タスク ${taskId} は閉じています(${task.state})。着手する前に reopen で戻します`);
    if (task.unverified === 1) problems.push(`タスク ${taskId} は外から来て、まだユーザーが見ていません(外から・未確認)。確認待ちの一覧でユーザーが OK を出すまで着手しません(原則19)`);
    const dev = typeof device === 'string' ? getDeviceRow(device) : null;
    if (!dev) problems.push(`デバイス ${device} がありません。warifuri key add で登録します`);
    else if (dev.revoked_at !== null) problems.push(`デバイス ${device} のシークレットは取り消されています`);
    if (place !== null && !getPlaceRow(place)) problems.push(`作業フォルダ ${place} がありません`);
    if (expiresAt !== null && !(isValidDateTime(expiresAt) && Date.parse(expiresAt) > now().getTime())) {
      problems.push(`持つ期限(expires_at)は、これから先の日時です(${expiresAt})`);
    }
    if (problems.length) throw new LedgerError(problems);

    const here = one("SELECT task_id FROM holds WHERE device = ? AND ifnull(place_id, '') = ?", device, place ?? '');
    if (here && here.task_id !== taskId) {
      throw new LedgerError(
        [`デバイス ${device} のこの作業フォルダでは、もうタスク ${here.task_id} に着手しています。先にそれを手放します(release か、閉じる・待ち・先送り)`],
        { heldTaskId: here.task_id },
      );
    }
    const before = getHoldRow(taskId);
    if (before && before.device === device && before.place_id === place) {
      if (expiresAt === null || before.expires_at === expiresAt) return taskView(task);
      // The same holder starting again renews the hold's end.
      return transaction(() => {
        db.prepare('UPDATE holds SET expires_at = ? WHERE task_id = ?').run(expiresAt, taskId);
        record(w, 'task', taskId, 'renew', { expires_at: { before: before.expires_at, after: expiresAt } });
        return taskView(getTaskRow(taskId));
      });
    }

    const t = nowIso();
    const next = task.state === 'ready' ? applyState(task, 'running', {}, t) : null;
    if (next) {
      problems.push(...validate('task', next));
      if (problems.length) throw new LedgerError(problems);
      next.review = null;
      next.updated_at = t;
    }
    return transaction(() => {
      const changes = next ? diff(task, next, TASK_COLUMNS) : {};
      if (before) {
        db.prepare('UPDATE holds SET device = ?, place_id = ?, since = ?, expires_at = ? WHERE task_id = ?').run(device, place, t, expiresAt, taskId);
        changes.from = holdChange(before);
        changes.to = { device, place_id: place, ...(expiresAt ? { expires_at: expiresAt } : {}) };
      } else {
        db.prepare('INSERT INTO holds (task_id, device, place_id, since, expires_at) VALUES (?, ?, ?, ?, ?)').run(taskId, device, place, t, expiresAt);
        changes.hold = { before: null, after: { device, place_id: place, ...(expiresAt ? { expires_at: expiresAt } : {}) } };
      }
      if (next) updateRow('tasks', TASK_COLUMNS, next);
      record(w, 'task', taskId, before ? 'move' : 'start', changes);
      return taskView(getTaskRow(taskId));
    });
  }

  // Lets go of a held task without closing it (中断). A running task goes back to ready, and
  // `next` (if given) is left for whoever picks it up.
  function release(taskId, { next: nextStep } = {}, opts) {
    const w = requireWriter(opts);
    const task = getTaskRow(taskId);
    if (!task) throw new LedgerError([`${taskId} というタスクはありません`]);
    const hold = getHoldRow(taskId);
    if (!hold) throw new LedgerError([`タスク ${taskId} は、どのデバイスでも作業中ではありません`]);
    let next = { ...task };
    if (task.state === 'running') next = applyState(task, 'ready', {}, nowIso());
    if (nextStep !== undefined) next.next = nextStep;
    const problems = validate('task', next);
    if (problems.length) throw new LedgerError(problems);
    next.review = null;
    const item = { kind: 'task', row: task, table: 'tasks', columns: TASK_COLUMNS };
    return writeItem(item, next, w, 'release', {
      changes: { hold: { before: holdChange(hold), after: null } },
      also: () => db.prepare('DELETE FROM holds WHERE task_id = ?').run(taskId),
    });
  }

  // The task a device holds in a place (placeId null: outside any place), or null.
  function held({ device, placeId = null } = {}) {
    const h = one("SELECT task_id FROM holds WHERE device = ? AND ifnull(place_id, '') = ?", device ?? '', placeId ?? '');
    return h ? taskView(getTaskRow(h.task_id)) : null;
  }

  // 取ってよい仕事: the tasks an AI may take and finish in its own cloud. Marked cloud_ok, mode
  // ai_worker, ready, held by nobody, every task before it closed (actionable). profiles: only
  // those of these profiles (a task with no profile is left out), or null for any. Not scored:
  // in the order the person gave (priority), then by due date, then oldest first.
  function workable({ profiles = null } = {}) {
    const holds = allHolds();
    return all(`${TASK_SELECT} WHERE t.cloud_ok = 1 AND t.unverified = 0 AND t.mode = 'ai_worker' AND t.state = 'ready'`)
      .filter((r) => !holds.has(r.id) && openBefore(r.id).length === 0)
      .filter((r) => profiles === null || (r.profile !== null && profiles.includes(r.profile)))
      .sort((a, b) =>
        (a.priority ?? Infinity) - (b.priority ?? Infinity) ||
        String(a.due ?? '9999').localeCompare(String(b.due ?? '9999')) ||
        a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
      .map((r) => ({ ...taskView(r, holds), actionable: true }));
  }

  // 確認待ち (checks): what an AI finished and the person has yet to look at. kind: closed (a
  // task an AI outside closed), pr, deploy (a change put on a server), draft (such as a mail
  // not sent), outside (a task made from text that came from outside, 原則19), other. title is
  // required; url says where to look; task_id ties it to a task, whose profile it takes
  // (otherwise profile as given).
  const checkView = (r) => {
    if (!r) return null;
    let assumed = null;
    try {
      assumed = r.assumed ? JSON.parse(r.assumed) : null;
    } catch {
      assumed = null;
    }
    return { ...r, assumed };
  };
  function addCheck(fields, opts) {
    const w = requireWriter(opts);
    const input = fields ?? {};
    const problems = unknownFields(input, ['kind', 'title', 'body', 'url', 'task_id', 'profile', 'assumed']);
    // What an AI outside decided by itself (close's assumed): short lines, kept apart from its result.
    const assumed = input.assumed === undefined || input.assumed === null ? null : input.assumed;
    if (assumed !== null && !(Array.isArray(assumed) && assumed.length <= ASSUMED_MAX && assumed.every((a) => typeof a === 'string' && a.trim() !== '' && [...a].length <= ASSUMED_CHARS))) {
      problems.push(`自分で決めたこと(assumed)は、${ASSUMED_CHARS} 文字までの文の一覧で、${ASSUMED_MAX} 件までです`);
    }
    if (!CHECK_KINDS.includes(input.kind)) problems.push(`確認待ちの種類(kind)は ${CHECK_KINDS.join(', ')} のどれかです`);
    if (typeof input.title !== 'string' || input.title.trim() === '') problems.push('確認待ちには題(title)が要ります');
    for (const f of ['body', 'url', 'profile']) {
      if (input[f] !== undefined && input[f] !== null && typeof input[f] !== 'string') problems.push(`${f} は文字列です`);
    }
    const task = input.task_id === undefined || input.task_id === null ? null : getTaskRow(input.task_id);
    if (input.task_id !== undefined && input.task_id !== null && !task) problems.push(`タスク ${input.task_id} がありません`);
    if (problems.length) throw new LedgerError(problems);
    const row = {
      id: chooseId('check', undefined, problems), kind: input.kind, title: input.title.trim(), body: blank(input.body) ? null : input.body.trim(),
      url: blank(input.url) ? null : input.url.trim(), task_id: task?.id ?? null, profile: task ? task.profile : (blank(input.profile) ? null : input.profile),
      device: w.device ?? null, actor: w.actor, state: 'open', created_at: nowIso(),
      assumed: assumed === null ? null : JSON.stringify(assumed.map((a) => a.trim())),
    };
    return transaction(() => {
      insert('checks', CHECK_COLUMNS, row);
      record(w, 'check', row.id, 'create', diff(null, row, CHECK_COLUMNS));
      return getCheck(row.id);
    });
  }

  function getCheck(id) {
    return checkView(one('SELECT * FROM checks WHERE id = ?', id));
  }

  // The checks in a state (open by default), oldest first; with closed ones, newest first.
  function listChecks({ state = 'open', limit = 100 } = {}) {
    if (state === 'open') return all("SELECT * FROM checks WHERE state = 'open' ORDER BY created_at, id").map(checkView);
    return all("SELECT * FROM checks WHERE state <> 'open' ORDER BY decided_at DESC, id DESC LIMIT ?", limit).map(checkView);
  }

  // How many open checks there are, all and by the repository their url points at
  // (github.com/<owner>/<repo>), for the rule on parallel work.
  function checkCounts() {
    const open = listChecks();
    const byRepo = {};
    for (const c of open) {
      const m = /^https:\/\/github\.com\/([^/\s]+\/[^/\s#?]+)/.exec(c.url ?? '');
      if (m) byRepo[m[1]] = (byRepo[m[1]] ?? 0) + 1;
    }
    return { open: open.length, by_repo: byRepo };
  }

  // The person's answer to a check: ok, or return (戻す) with a line why (note). Returning a
  // check of a closed task reopens the task, with the note left as its next step; returning a
  // check of a task from outside discards the task. OK on a task from outside clears its mark.
  // unsuited (Muse に向いていなかった, with reason: one of UNSUITED_KINDS) answers a task an AI
  // outside closed: the check is returned, the task reopened, its cloud_ok mark taken off and its
  // next step set to a fixed line (the note stays on the check: an AI outside reads next).
  function decideCheck(id, { decision, note, reason } = {}, opts) {
    const w = requireWriter(opts);
    const c = getCheck(id);
    const problems = [];
    if (!c) throw new LedgerError([`確認待ち ${id} はありません`]);
    if (c.state !== 'open') problems.push(`確認待ち ${id} はもう答えが出ています(${c.state === 'ok' ? 'OK' : '戻した'})`);
    if (!['ok', 'return', 'unsuited'].includes(decision)) problems.push('答え(decision)は ok か return か unsuited です');
    if (decision === 'unsuited') {
      if (!UNSUITED_KINDS.includes(reason)) problems.push(`向いていなかった理由(reason)は ${UNSUITED_KINDS.join(', ')} のどれかです`);
      if (c.kind !== 'closed' || !c.task_id) problems.push('「向いていなかった」は、外の AI が閉じたタスクの確認待ちにだけ返せます');
    }
    if (note !== undefined && note !== null && typeof note !== 'string') problems.push('note は文字列です');
    // An answer from a task's conversation goes to an AI outside only on the person's own word,
    // given on the Web screens (原則26).
    if (c.kind === 'origin' && w.actor !== 'web') problems.push('元の会話の答えは、ユーザーが Web の確認待ちの画面で決めます');
    // So is the start of a task from outside (原則19): a conversation may only discard it.
    if (c.kind === 'outside' && decision === 'ok' && w.actor !== 'web') problems.push('外から来たタスクに着手してよいかは、ユーザーが Web の確認待ちの画面で決めます(手元からは、戻してタスクを破棄することだけができます)');
    if (problems.length) throw new LedgerError(problems);
    const line = blank(note) ? null : note.trim();
    return transaction(() => {
      const state = decision === 'ok' ? 'ok' : 'returned';
      const t = nowIso();
      db.prepare('UPDATE checks SET state = ?, note = ?, decided_at = ?, decided_by = ? WHERE id = ?').run(state, line, t, w.actor, id);
      record(w, 'check', id, 'decide', { state: { before: 'open', after: state }, ...(line ? { note: { before: null, after: line } } : {}) });
      if (decision === 'unsuited') {
        db.prepare('UPDATE checks SET unsuited = ? WHERE id = ?').run(reason, id);
        record(w, 'check', id, 'unsuited', { unsuited: { before: null, after: reason } });
        const task = getTaskRow(c.task_id);
        if (CLOSED_STATES.includes(task.state)) reopen(task.id, w);
        const after = update(task.id, { cloud_ok: false, next: UNSUITED_NEXT[reason] }, w);
        return { ...getCheck(id), task: { id: after.id, state: after.state, cloud_ok: after.cloud_ok } };
      }
      if (c.kind === 'origin') {
        const asked = origin.decided(c, decision, w);
        return { ...getCheck(id), ...(asked ? { origin: asked } : {}) };
      }
      const task = c.task_id ? getTaskRow(c.task_id) : null;
      let taskOut = null;
      if (task && c.kind === 'outside') {
        if (decision === 'ok' && task.unverified === 1) {
          const item = { kind: 'task', row: task, table: 'tasks', columns: TASK_COLUMNS };
          taskOut = writeItem(item, { ...task, unverified: 0 }, w, 'update');
        } else if (decision === 'return' && !CLOSED_STATES.includes(task.state)) {
          taskOut = setState(task.id, 'discarded', { reason: line ?? '外から来たタスクを、ユーザーが見て取り下げた' }, w);
        }
      } else if (task && decision === 'return' && CLOSED_STATES.includes(task.state)) {
        reopen(task.id, w);
        taskOut = line ? update(task.id, { next: `戻された: ${line}` }, w) : taskView(getTaskRow(task.id));
      }
      return { ...getCheck(id), ...(taskOut ? { task: { id: taskOut.id, state: taskOut.state, unverified: taskOut.unverified } } : {}) };
    });
  }

  // Whether a device is a guest: an AI outside. (An agent with a scope is not one.)
  const isGuest = (device) => Boolean(device && isGuestScope(deviceScope(device)));
  // Whether the task was made by an AI outside: its first record was written by a guest. Unlike
  // unverified, this stays after the person says OK, so its title is never told as if it were
  // the person's words.
  function madeByGuest(taskId) {
    const r = one("SELECT device FROM records WHERE entity = 'task' AND entity_id = ? AND action = 'create' ORDER BY id LIMIT 1", taskId);
    return isGuest(r?.device);
  }

  // What waits in 確認待ち for the person about the tasks of a place, as a conversation there is
  // told of it (the session-start hook; a task is here when its place is, or when the conversation
  // that started it worked here): what an AI outside closed, and the pull requests and
  // drafts it added, each with the check's and task's ids and the task's title (none for a task
  // an AI outside made); no text an AI outside wrote, no address. The answers from tasks'
  // conversations are only counted: they are decided on the Web screens. sessionId: the
  // conversation; a check it was told of already is left out, and the rest is kept as told.
  // keep: only the tasks it lets through (what the device may see).
  function checkNotices({ device, placeId, sessionId = null, limit = 5, keep = () => true }) {
    const open = listChecks().filter((c) => c.task_id && ['closed', 'pr', 'draft', 'origin'].includes(c.kind));
    const here = open.filter((c) => {
      const t = getTaskRow(c.task_id);
      if (!t || !keep(t)) return false;
      if (t.place_id === placeId) return true;
      // A task with no place of its own (or another one) is told where the conversation bound to it worked.
      return all('SELECT cwd FROM task_sessions WHERE task_id = ? AND device = ?', t.id, device).some((b) => b.cwd && placeFor(device, b.cwd)?.id === placeId);
    });
    const told = sessionId ? new Set(all('SELECT check_id FROM check_deliveries WHERE device = ? AND session_id = ?', device, sessionId).map((r) => r.check_id)) : new Set();
    const fresh = here.filter((c) => !told.has(c.id));
    const items = fresh.filter((c) => c.kind !== 'origin' && (c.kind === 'closed' || isGuest(c.device))).map((c) => {
      const t = getTaskRow(c.task_id);
      return { check_id: c.id, kind: c.kind, task_id: t.id, title: madeByGuest(t.id) ? null : t.title, state: t.state, assumed: c.assumed?.length ?? 0 };
    });
    const origin = fresh.filter((c) => c.kind === 'origin');
    const shown = items.slice(0, limit);
    if (sessionId && (shown.length || origin.length)) {
      const t = nowIso();
      transaction(() => {
        for (const c of [...shown, ...origin.map((o) => ({ check_id: o.id }))]) {
          db.prepare('INSERT INTO check_deliveries (check_id, device, session_id, delivered_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').run(c.check_id, device, sessionId, t);
        }
      });
    }
    return { items: shown, more: items.length - shown.length, origin: origin.length };
  }

  // The open checks that some conversation was told of (check_deliveries): those are answered
  // there, in the person's own conversation.
  const deliveredChecks = () => new Set(all("SELECT DISTINCT d.check_id FROM check_deliveries d JOIN checks c ON c.id = d.check_id WHERE c.state = 'open'").map((r) => r.check_id));

  // The latest tasks the person said were not work for an AI outside, newest first: the task's
  // id, title, profile and why. Who sees them is narrowed by the caller (a guest: only its
  // write_profiles).
  function unsuitedExamples({ limit = 5, days = 60 } = {}) {
    const since = new Date(now().getTime() - days * 86_400_000).toISOString();
    return all('SELECT task_id, unsuited, decided_at FROM checks WHERE unsuited IS NOT NULL AND decided_at >= ? ORDER BY decided_at DESC LIMIT ?', since, limit)
      .map((r) => {
        const t = getTaskRow(r.task_id);
        return t ? { task_id: t.id, title: madeByGuest(t.id) ? null : t.title, profile: t.profile ?? null, reason: r.unsuited, at: r.decided_at } : null;
      })
      .filter(Boolean);
  }

  // Lets go of every hold whose end has passed, as release does (a running task goes back to
  // ready), with an 'expire' record written as the server. Returns the ids let go.
  function expireHolds() {
    const due = all('SELECT task_id FROM holds WHERE expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at', nowIso());
    if (!due.length) return [];
    const w = { actor: 'warifuri', device: null };
    return transaction(() => due.map(({ task_id: taskId }) => {
      const task = getTaskRow(taskId);
      const hold = getHoldRow(taskId);
      const next = task.state === 'running' ? applyState(task, 'ready', {}, nowIso()) : { ...task };
      next.updated_at = nowIso();
      const changes = { ...diff(task, next, TASK_COLUMNS), hold: { before: { ...holdChange(hold), expires_at: hold.expires_at }, after: null } };
      delete changes.updated_at;
      db.prepare('DELETE FROM holds WHERE task_id = ?').run(taskId);
      updateRow('tasks', TASK_COLUMNS, next);
      record(w, 'task', taskId, 'expire', changes);
      return taskId;
    }));
  }

  function createHabit(fields, opts) {
    const w = requireWriter(opts);
    const input = normalizeFlags(fields ?? {});
    const problems = unknownFields(input, ['id', ...HABIT_EDITABLE]);
    const id = chooseId('habit', input.id, problems);
    const t = nowIso();
    const row = {
      id, title: input.title, rule: habitRuleText(input.rule), duration_min: input.duration_min,
      goal_id: input.goal_id ?? null, active: input.active ?? 1, created_at: t, updated_at: t,
    };
    problems.push(...checkHabit(row, { goalExists: row.goal_id ? !!getGoalRow(row.goal_id) : true }));
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      insert('habits', HABIT_COLUMNS, row);
      record(w, 'habit', id, 'create', diff(null, row, HABIT_COLUMNS));
      return habitView(getHabitRow(id));
    });
  }

  function writeHabit(id, fields, opts, action) {
    const w = requireWriter(opts);
    const before = getHabitRow(id);
    if (!before) throw new LedgerError([`${id} という習慣はありません`]);
    const input = normalizeFlags(fields ?? {});
    const problems = unknownFields(input, HABIT_EDITABLE);
    const next = { ...before, ...input };
    if ('rule' in input) next.rule = habitRuleText(input.rule);
    problems.push(...checkHabit(next, { goalExists: next.goal_id ? !!getGoalRow(next.goal_id) : true }));
    if (problems.length) throw new LedgerError(problems);
    const changes = diff(before, next, HABIT_COLUMNS);
    if (Object.keys(changes).length === 0) return habitView(before);
    next.updated_at = nowIso();
    return transaction(() => {
      updateRow('habits', HABIT_COLUMNS, next);
      record(w, 'habit', id, action, changes);
      return habitView(getHabitRow(id));
    });
  }

  const updateHabit = (id, fields, opts) => writeHabit(id, fields, opts, 'update');
  // A habit is stopped, not deleted, so its history stays.
  const stopHabit = (id, opts) => writeHabit(id, { active: 0 }, opts, 'stop');

  // The habits that are not stopped, by id.
  const listHabits = () => all('SELECT * FROM habits WHERE active = 1 ORDER BY id').map(habitView);

  const pathsOf = (placeId) =>
    all('SELECT device, path FROM place_paths WHERE place_id = ? ORDER BY device', placeId).map(({ device, path }) => ({ device, path }));

  // Every place with its paths, by profile then name.
  function listPlaces({ profile } = {}) {
    const rows = profile === undefined
      ? all('SELECT id FROM places ORDER BY profile, name')
      : all('SELECT id FROM places WHERE profile = ? ORDER BY name', profile);
    return rows.map((r) => placeWithPaths(r.id));
  }

  // When each place last saw work: the latest change of a task in it, or the place's own
  // change when no task is newer. { [place id]: ISO time }.
  function placeActivity() {
    const out = {};
    for (const r of all('SELECT p.id, p.updated_at, MAX(t.updated_at) AS last FROM places p LEFT JOIN tasks t ON t.place_id = p.id GROUP BY p.id')) {
      out[r.id] = r.last && r.last > r.updated_at ? r.last : r.updated_at;
    }
    return out;
  }

  function placeWithPaths(id) {
    const row = getPlaceRow(id);
    if (!row) return null;
    return { ...row, paths: pathsOf(id) };
  }

  // Problems with paths another place already uses on the same device: two places in one
  // directory would make placeFor() ambiguous.
  function pathConflicts(placeId, paths) {
    const p = [];
    for (const { device, path: dir } of paths) {
      const key = comparablePath(dir) ?? dir;
      for (const other of all('SELECT place_id, path FROM place_paths WHERE device = ? AND place_id <> ?', device, placeId ?? '')) {
        if ((comparablePath(other.path) ?? other.path) === key) {
          p.push(`デバイス ${device} のパス ${dir} は、もう作業フォルダ ${other.place_id} が使っています`);
        }
      }
    }
    return p;
  }

  function createPlace(fields, opts) {
    const w = requireWriter(opts);
    const input = fields ?? {};
    const problems = unknownFields(input, ['id', 'name', 'profile', 'paths']);
    const id = chooseId('place', input.id, problems);
    const t = nowIso();
    const row = { id, name: input.name, profile: input.profile ?? null, created_at: t, updated_at: t };
    const paths = input.paths ?? [];
    if (!Array.isArray(paths)) problems.push('paths は [{device, path}] の並びです');
    else {
      problems.push(...checkPlace({ ...row, paths }));
      if (problems.length === 0) problems.push(...pathConflicts(id, paths));
    }
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      insert('places', PLACE_COLUMNS, row);
      const ins = db.prepare('INSERT INTO place_paths (place_id, device, path) VALUES (?, ?, ?)');
      for (const p of paths) ins.run(id, p.device, p.path);
      const changes = diff(null, row, PLACE_COLUMNS);
      changes.paths = { before: null, after: paths.map((p) => ({ device: p.device, path: p.path })) };
      record(w, 'place', id, 'create', changes);
      return placeWithPaths(id);
    });
  }

  // Changes a place's name or profile, and sets paths per device: { device, path } sets that
  // device's path, { device, path: null } removes it; devices not listed keep theirs.
  function updatePlace(id, fields, opts) {
    const w = requireWriter(opts);
    const before = placeWithPaths(id);
    if (!before) throw new LedgerError([`${id} という作業フォルダはありません`]);
    const input = fields ?? {};
    const problems = unknownFields(input, ['name', 'profile', 'paths']);
    const given = input.paths ?? [];
    const row = { ...getPlaceRow(id) };
    if (input.name !== undefined) row.name = input.name;
    if (input.profile !== undefined) row.profile = input.profile;
    const paths = new Map(before.paths.map((p) => [p.device, p.path]));
    if (!Array.isArray(given)) problems.push('paths は [{device, path}] の並びです');
    else {
      const isRemoval = (i) => i !== null && typeof i === 'object' && typeof i.device === 'string' && i.path === null;
      const removals = given.filter(isRemoval).map((i) => i.device);
      const set = given.filter((i) => !isRemoval(i));
      problems.push(...checkPlace({ ...row, paths: set }));
      const named = [...removals, ...set.map((i) => i?.device)];
      for (const d of new Set(removals)) {
        if (named.filter((x) => x === d).length > 1) problems.push(`デバイス ${d} のパスが2つあります。1つのデバイスにパスは1つです`);
      }
      if (problems.length === 0) {
        problems.push(...pathConflicts(id, set));
        for (const d of removals) paths.delete(d);
        for (const item of set) paths.set(item.device, item.path);
      }
    }
    if (problems.length) throw new LedgerError(problems);
    const after = [...paths].map(([device, path]) => ({ device, path })).sort((a, b) => (a.device < b.device ? -1 : 1));
    const changes = diff(before, row, PLACE_COLUMNS);
    if (JSON.stringify(after) !== JSON.stringify(before.paths)) changes.paths = { before: before.paths, after };
    if (Object.keys(changes).length === 0) return before;
    row.updated_at = nowIso();
    return transaction(() => {
      updateRow('places', PLACE_COLUMNS, row);
      db.prepare('DELETE FROM place_paths WHERE place_id = ?').run(id);
      const ins = db.prepare('INSERT INTO place_paths (place_id, device, path) VALUES (?, ?, ?)');
      for (const p of after) ins.run(id, p.device, p.path);
      record(w, 'place', id, 'update', changes);
      return placeWithPaths(id);
    });
  }

  // Creates a place, or changes the one whose id is given (see updatePlace for paths).
  function upsertPlace(fields, opts) {
    const { id, ...rest } = fields ?? {};
    if (id !== undefined && id !== null && getPlaceRow(id)) return updatePlace(id, rest, opts);
    return createPlace(fields, opts);
  }

  // The path of a place on one device, or null when that device has none.
  function placePath(placeId, device) {
    return one('SELECT path FROM place_paths WHERE place_id = ? AND device = ?', placeId, device)?.path ?? null;
  }

  // The deepest place whose path on `device` is dir or an ancestor of it (原則20), or null.
  function placeFor(device, dir) {
    const best = deepestContaining(all('SELECT place_id, path FROM place_paths WHERE device = ?', device ?? ''), dir);
    return best ? placeWithPaths(best.place_id) : null;
  }

  // Bookings that share some time with [startsAt, endsAt), other than exceptId.
  const overlapping = (startsAt, endsAt, exceptId) =>
    all('SELECT * FROM bookings WHERE starts_at < ? AND ends_at > ? AND id <> ? ORDER BY starts_at, id', endsAt, startsAt, exceptId ?? '').map(
      (r) => ({ ...r }),
    );

  // Creates a booking, or changes the one whose id is given (only the fields given change).
  // kind task needs an existing task_id, habit an existing habit_id, and their title defaults
  // to the task's or habit's; fixed needs a title; travel's defaults to 移動. Times take an offset and are stored in UTC.
  // Overlaps are allowed: the result lists the bookings sharing time with this one.
  // source and external_id say which outside event the booking is (imported from it, or
  // copied to it). Without id, a pair already in the ledger changes that booking instead of
  // making a second one; with id, the pair may be set only if no other booking has it.
  function book(fields, opts) {
    const w = requireWriter(opts);
    const input = fields ?? {};
    const problems = unknownFields(input, BOOKING_FIELDS);
    const { id, ...given } = input;
    const paired = (src, ext) =>
      typeof src === 'string' && typeof ext === 'string' && !blank(ext)
        ? one('SELECT * FROM bookings WHERE source = ? AND external_id = ?', src, ext)
        : undefined;
    let before = blank(id) ? null : getBookingRow(id);
    if (!blank(id) && !before) throw new LedgerError([`${id} という予定はありません`]);
    if (blank(id)) before = paired(given.source, given.external_id) ?? null;
    const next = before
      ? { ...before }
      : {
          id: null, title: null, kind: undefined, task_id: null, habit_id: null, starts_at: undefined, ends_at: undefined,
          note: null, location: null, organizer: null, source: null, external_id: null,
        };
    for (const [k, v] of Object.entries(given)) if (v !== undefined && BOOKING_FIELDS.includes(k)) next[k] = v;
    // A link that does not belong to the kind is dropped, unless the caller gave it.
    if (next.kind !== 'task' && given.task_id === undefined) next.task_id = null;
    if (next.kind !== 'habit' && given.habit_id === undefined) next.habit_id = null;
    const task = next.kind === 'task' && !blank(next.task_id) ? getTaskRow(next.task_id) : null;
    const habit = next.kind === 'habit' && !blank(next.habit_id) ? getHabitRow(next.habit_id) : null;
    const linked = task ?? habit;
    const relinked = !before || next.kind !== before.kind || next.task_id !== before.task_id || next.habit_id !== before.habit_id;
    if (linked && blank(given.title) && (given.title !== undefined || relinked)) next.title = linked.title;
    if (next.kind === 'travel' && blank(next.title)) next.title = '移動';
    const holder = paired(next.source, next.external_id);
    const pairTakenBy = holder && holder.id !== next.id ? holder.id : null;
    problems.push(...checkBooking(next, { taskExists: !!task, habitExists: !!habit, pairTakenBy }));
    if (problems.length) throw new LedgerError(problems);
    next.starts_at = new Date(next.starts_at).toISOString();
    next.ends_at = new Date(next.ends_at).toISOString();
    for (const k of ['task_id', 'habit_id', 'note']) next[k] = next[k] ?? null;
    // An empty pair is no pair, so it never meets the unique index.
    for (const k of ['source', 'external_id']) next[k] = blank(next[k]) ? null : next[k];
    const t = nowIso();
    const view = (row) => ({ booking: { ...row }, overlaps: overlapping(row.starts_at, row.ends_at, row.id) });
    if (before) {
      const changes = diff(before, next, BOOKING_COLUMNS);
      if (Object.keys(changes).length === 0) return view(before);
      next.updated_at = t;
      return transaction(() => {
        updateRow('bookings', BOOKING_COLUMNS, next);
        record(w, 'booking', next.id, 'update', changes);
        return view(getBookingRow(next.id));
      });
    }
    next.id = chooseId('booking', undefined, problems);
    next.created_at = t;
    next.updated_at = t;
    return transaction(() => {
      insert('bookings', BOOKING_COLUMNS, next);
      record(w, 'booking', next.id, 'create', diff(null, next, BOOKING_COLUMNS));
      return view(getBookingRow(next.id));
    });
  }

  // Deletes a booking (the task or habit stays: 原則3). The record keeps the row as it was.
  function unbook(id, opts) {
    const w = requireWriter(opts);
    const before = blank(id) ? null : getBookingRow(id);
    if (!before) throw new LedgerError([`${id} という予定はありません`]);
    return transaction(() => {
      db.prepare('DELETE FROM bookings WHERE id = ?').run(id);
      record(w, 'booking', id, 'delete', diff(before, null, BOOKING_COLUMNS));
      return { ...before };
    });
  }

  // A bound of schedule(): YYYY-MM-DD is that day's midnight on the server's clock (local
  // time), or an ISO datetime with an offset. Returns ms, or null with a problem pushed.
  function parseBound(value, name, problems) {
    const m = typeof value === 'string' ? DATE_ONLY.exec(value) : null;
    if (m) {
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      if (d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3])) return d.getTime();
    } else if (isValidDateTime(value)) {
      return Date.parse(value);
    }
    problems.push(`${name} は YYYY-MM-DD か、時差つきの ISO 日時で書きます`);
    return null;
  }

  // Bookings sharing time with [from, to), by start. from defaults to today's midnight (the
  // server's local day), to to one day after from. Each comes with its task (title, state),
  // habit, goal (the task's or the habit's) and profile: the goal's, else the task's place's.
  function schedule({ from, to } = {}) {
    const problems = [];
    let fromMs;
    if (from === undefined) {
      const d = now();
      fromMs = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    } else fromMs = parseBound(from, 'from', problems);
    let toMs;
    if (to !== undefined) toMs = parseBound(to, 'to', problems);
    else if (fromMs !== null) {
      const d = new Date(fromMs);
      d.setDate(d.getDate() + 1);
      toMs = d.getTime();
    }
    if (!problems.length && toMs <= fromMs) problems.push('to は from より後にします');
    if (problems.length) throw new LedgerError(problems);
    const fromIso = new Date(fromMs).toISOString();
    const toIso = new Date(toMs).toISOString();
    const rows = all(
      'SELECT b.*, t.title AS t_title, t.state AS t_state, h.title AS h_title, g.id AS g_id, g.title AS g_title, ' +
        'COALESCE(g.profile, p.profile) AS profile FROM bookings b ' +
        'LEFT JOIN tasks t ON t.id = b.task_id LEFT JOIN habits h ON h.id = b.habit_id ' +
        'LEFT JOIN goals g ON g.id = COALESCE(t.goal_id, h.goal_id) LEFT JOIN places p ON p.id = t.place_id ' +
        'WHERE b.starts_at < ? AND b.ends_at > ? ORDER BY b.starts_at, b.ends_at, b.id',
      toIso,
      fromIso,
    );
    const bookings = rows.map(({ t_title, t_state, h_title, g_id, g_title, profile, ...b }) => ({
      ...b,
      task: b.task_id ? { id: b.task_id, title: t_title, state: t_state } : null,
      habit: b.habit_id ? { id: b.habit_id, title: h_title } : null,
      goal: g_id ? { id: g_id, title: g_title } : null,
      profile: profile ?? null,
    }));
    return { from: fromIso, to: toIso, bookings };
  }

  // What moved in [from, to), read from the records of goals and tasks (原則12): created,
  // started, let go (with its next line), waiting, deferred, resumed, done (with its result),
  // discarded (with its reason) and reopened. Other records (edits, order, moves between
  // places) are left out. from defaults to yesterday's midnight (the server's local day), to to
  // now (a record written at this very moment counts); at most ACTIVITY_MAX_DAYS days. Returns the counts of every kind, the goals that moved
  // (with how many items) and up to ACTIVITY_ITEMS_MAX items, newest first; more: how many
  // were cut. Titles, goals and profiles are as they are now.
  function activity({ from, to } = {}) {
    const problems = [];
    let fromMs;
    if (from === undefined) {
      const d = now();
      fromMs = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1).getTime();
    } else fromMs = parseBound(from, 'from', problems);
    const toMs = to === undefined ? now().getTime() : parseBound(to, 'to', problems);
    if (!problems.length && toMs <= fromMs) problems.push('to は from より後にします');
    if (!problems.length) {
      const limit = new Date(fromMs);
      limit.setDate(limit.getDate() + ACTIVITY_MAX_DAYS);
      if (toMs > limit.getTime()) problems.push(`一度に読める期間は ${ACTIVITY_MAX_DAYS} 日までです`);
    }
    if (problems.length) throw new LedgerError(problems);
    const fromIso = new Date(fromMs).toISOString();
    const toIso = new Date(toMs).toISOString();
    const rows = all(
      'SELECT r.id AS rid, r.at, r.actor, r.device, r.entity, r.entity_id, r.action, r.changes, ' +
        't.title AS t_title, tg.id AS tg_id, tg.title AS tg_title, COALESCE(tg.profile, p.profile) AS t_profile, ' +
        'g.title AS g_title, g.profile AS g_profile FROM records r ' +
        "LEFT JOIN tasks t ON r.entity = 'task' AND t.id = r.entity_id LEFT JOIN goals tg ON tg.id = t.goal_id " +
        "LEFT JOIN places p ON p.id = t.place_id LEFT JOIN goals g ON r.entity = 'goal' AND g.id = r.entity_id " +
        `WHERE r.entity IN ('goal', 'task') AND r.at >= ? AND r.at ${to === undefined ? '<=' : '<'} ? ORDER BY r.at DESC, r.id DESC`,
      fromIso,
      toIso,
    );
    const counts = Object.fromEntries(ACTIVITY_KINDS.map((k) => [k, 0]));
    const goals = new Map();
    const items = [];
    let more = 0;
    for (const r of rows) {
      const changes = JSON.parse(r.changes);
      const after = (f) => changes[f]?.after ?? null;
      const kind = activityKind(r.entity, r.action, changes);
      if (!kind) continue;
      counts[kind] += 1;
      const isTask = r.entity === 'task';
      const goal = isTask ? (r.tg_id ? { id: r.tg_id, title: r.tg_title } : null) : { id: r.entity_id, title: r.g_title };
      if (goal) {
        const g = goals.get(goal.id) ?? { ...goal, items: 0 };
        g.items += 1;
        goals.set(goal.id, g);
      }
      if (items.length >= ACTIVITY_ITEMS_MAX) {
        more += 1;
        continue;
      }
      const item = { at: r.at, kind, entity: r.entity, id: r.entity_id, title: isTask ? r.t_title : r.g_title };
      item.device = r.device ?? null;
      item.actor = r.actor;
      if (isTask) item.goal = goal;
      item.profile = (isTask ? r.t_profile : r.g_profile) ?? null;
      if (kind === 'done') item.result = after('result');
      if (kind === 'discarded') item.reason = after('reason');
      if (kind === 'waiting') Object.assign(item, { waiting_on: after('waiting_on'), waiting_for: after('waiting_for') });
      if (kind === 'deferred') item.defer_until = after('defer_until');
      if (kind === 'prepped') item.summary = changes.prep?.summary ?? null;
      if (isTask && changes.next) item.next = after('next');
      items.push(item);
    }
    const moved = [...goals.values()].sort((a, b) => b.items - a.items || a.id.localeCompare(b.id));
    return { from: fromIso, to: toIso, counts, goals: moved, items, more };
  }

  function getAutonomy(kind) {
    return one('SELECT * FROM autonomy WHERE kind = ?', kind) ?? null;
  }

  // Stores a kind's level and counters. A new kind starts at 'ask' with zero counts (原則13).
  function setAutonomy(kind, fields, opts) {
    return writeAutonomy(kind, fields, requireWriter(opts));
  }

  // note: values kept in the record beside the changes (who decided, the outcome); with a
  // note, the record is written even when no column changed, so every decision is kept.
  function writeAutonomy(kind, fields, w, note = null) {
    const before = getAutonomy(kind);
    const input = fields ?? {};
    const problems = unknownFields(input, ['level', 'approvals_in_row', 'revokes']);
    const next = {
      kind,
      level: 'ask',
      approvals_in_row: 0,
      revokes: 0,
      ...(before ?? {}),
      ...input,
    };
    problems.push(...checkAutonomy(next));
    if (problems.length) throw new LedgerError(problems);
    const columns = ['kind', 'level', 'approvals_in_row', 'revokes'];
    const changes = { ...diff(before, next, columns), ...(note ?? {}) };
    if (before && Object.keys(changes).length === 0) return before;
    next.updated_at = nowIso();
    return transaction(() => {
      db.prepare(
        'INSERT INTO autonomy (kind, level, approvals_in_row, revokes, updated_at) VALUES (?, ?, ?, ?, ?) ' +
          'ON CONFLICT(kind) DO UPDATE SET level = excluded.level, approvals_in_row = excluded.approvals_in_row, ' +
          'revokes = excluded.revokes, updated_at = excluded.updated_at',
      ).run(kind, next.level, next.approvals_in_row, next.revokes, next.updated_at);
      record(w, 'autonomy', kind, before ? 'update' : 'create', changes);
      return getAutonomy(kind);
    });
  }

  function autonomyKind(kind) {
    const def = AUTONOMY_KINDS.find((k) => k.kind === kind);
    if (!def) throw new LedgerError([`${kind} という動きの種類はありません。種類は ${AUTONOMY_KINDS.map((k) => k.kind).join(', ')} です(原則13)`]);
    return def;
  }

  // One kind as the secretary and the Web screen show it. A kind never written is at ask.
  // by_person: its level was last set by the person's word; at ask, the count does not
  // raise it again (原則13: the person's word wins).
  function autonomyView({ kind, label, stage }) {
    const row = getAutonomy(kind);
    const lastSet = records(kind)
      .filter((r) => r.entity === 'autonomy' && (r.changes.by === 'person' || r.changes.level))
      .at(-1);
    return {
      kind,
      label,
      stage,
      level: row?.level ?? 'ask',
      approvals_in_row: row?.approvals_in_row ?? 0,
      revokes: row?.revokes ?? 0,
      by_person: lastSet?.changes.by === 'person',
      updated_at: row?.updated_at ?? null,
    };
  }

  // Every kind in the fixed list, with the approvals in a row that raise one.
  function listAutonomy() {
    return { streak: AUTONOMY_STREAK, kinds: AUTONOMY_KINDS.map(autonomyView) };
  }

  // The outcome of one proposal of a kind (原則13). approved (as proposed) adds to the run of
  // approvals, and the AUTONOMY_STREAK-th in a row raises ask to act_then_tell; changed and
  // refused end the run; revoked (the person cancelled it after the fact) ends the run and
  // brings act_then_tell back to ask. about: the goal or task it concerned; an approval in a
  // goal the person leads (原則8) is not counted. A kind the person held at ask stays there.
  // count false: the approval is told by an AI outside, which could tell one the person never
  // gave, so it is recorded and not counted: such an AI never widens what it may do.
  // level_changed is 'raised', 'lowered' or null, with announce: the one line to tell the person.
  function recordAutonomyOutcome(kind, outcome, { about, count = true } = {}, opts) {
    const w = requireWriter(opts);
    const def = autonomyKind(kind);
    if (!AUTONOMY_OUTCOMES.includes(outcome)) {
      throw new LedgerError([`結果(outcome)は ${AUTONOMY_OUTCOMES.join(', ')} のどれかです`]);
    }
    let goal = null;
    if (about !== undefined && about !== null) {
      const task = getTaskRow(about);
      goal = task ? (task.goal_id ? getGoalRow(task.goal_id) : null) : getGoalRow(about);
      if (!task && !goal) throw new LedgerError([`${about} というゴールやタスクはありません`]);
    }
    const cur = autonomyView(def);
    let { level, approvals_in_row: streak, revokes } = cur;
    let counted = true;
    let changed = null;
    let reason = null;
    if (outcome === 'approved') {
      if (goal?.human_led) {
        counted = false;
        reason = '人が主導するゴールでの了承なので、回数に数えませんでした(原則8)';
      } else if (!count) {
        counted = false;
        reason = '外の AI が伝えた了承なので、回数に数えませんでした。「やってから知らせる」にするのは、Web の設定の画面です(原則13)';
      } else {
        streak += 1;
        if (level === 'ask' && streak >= AUTONOMY_STREAK) {
          if (cur.by_person) reason = '本人の言葉で「毎回聞いて」にしてある種類なので、了承が続いても上げません';
          else {
            level = 'act_then_tell';
            changed = 'raised';
          }
        }
      }
    } else {
      streak = 0;
      if (outcome === 'revoked') {
        revokes += 1;
        if (level === 'act_then_tell') {
          level = 'ask';
          changed = 'lowered';
        }
      }
    }
    const note = { outcome, counted, ...(about ? { about } : {}) };
    writeAutonomy(kind, { level, approvals_in_row: streak, revokes }, w, note);
    const announce =
      changed === 'raised'
        ? `「${def.label}」は${AUTONOMY_STREAK}回続けてそのまま了承されたので、これからはやってから知らせます`
        : changed === 'lowered'
          ? `「${def.label}」は取り消されたので、これからは聞いてからにします`
          : null;
    return { ...autonomyView(def), outcome, counted, level_changed: changed, announce, reason };
  }

  // Sets a kind's level on the person's explicit word (「これは聞かなくていい」「これは毎回聞いて」),
  // whatever the count; the run of approvals starts again. by_person must be true: the
  // secretary never sets a level on its own. said: the person's words, kept in the record.
  function setAutonomyByPerson(kind, level, { by_person: byPerson, said } = {}, opts) {
    const w = requireWriter(opts);
    const def = autonomyKind(kind);
    if (byPerson !== true) {
      throw new LedgerError([
        '自律度を直接変えるのは、人が明示したときだけです。本人に「これは聞かなくていい」「これは毎回聞いて」と言われたときに、by_person を true にして渡します(原則13)',
      ]);
    }
    if (said !== undefined && typeof said !== 'string') throw new LedgerError(['said は本人の言葉を文字で渡します']);
    const note = { by: 'person', ...(said ? { said } : {}) };
    writeAutonomy(kind, { level, approvals_in_row: 0 }, w, note);
    return autonomyView(def);
  }

  // A note written to a profile's knowledge or inbox (src/knowledge/profiles.mjs writes the
  // file): entity 'knowledge', the profile as its id, and what was written as the changes.
  function recordNote(profile, changes, opts) {
    recordKnowledge(profile, 'note', changes, opts);
  }

  // Records a change to a profile's files (entity 'knowledge', the profile's name as its id):
  // action note, sort (the inbox sorted), split, stale, or defaults (profile.yaml).
  function recordKnowledge(profile, action, changes, opts) {
    const w = requireWriter(opts);
    if (typeof profile !== 'string' || profile === '') throw new LedgerError(['プロフィールの名前がありません']);
    transaction(() => record(w, 'knowledge', profile, action, changes));
  }

  // Stores a report ({ kind, title, body }) from the writer's device. Line ends become \n and
  // the ends of the title and body are trimmed. Reports are only added; the record keeps it too.
  function writeReport(fields, opts) {
    const w = requireWriter(opts);
    const input = fields ?? {};
    const problems = unknownFields(input, ['kind', 'title', 'body']);
    const tidy = (v) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim() : v);
    const row = { kind: input.kind, title: tidy(input.title), body: tidy(input.body), device: w.device };
    problems.push(...checkReport(row));
    if (problems.length) throw new LedgerError(problems);
    row.id = chooseId('report', undefined, problems);
    row.created_at = nowIso();
    return transaction(() => {
      insert('reports', REPORT_COLUMNS, row);
      record(w, 'report', row.id, 'create', diff(null, row, REPORT_COLUMNS));
      return { ...one('SELECT * FROM reports WHERE id = ?', row.id) };
    });
  }

  // 下調べ (prep) as callers see it: artifacts and unknowns as arrays.
  const prepView = (r) => ({
    id: r.id, task_id: r.task_id, device: r.device, actor: r.actor, summary: r.summary,
    artifacts: JSON.parse(r.artifacts), unknowns: JSON.parse(r.unknowns), next: r.next, created_at: r.created_at,
    rating: r.rating ?? null, rating_note: r.rating_note ?? null, rated_by: r.rated_by ?? null, rated_at: r.rated_at ?? null,
  });

  // Writes a 下調べ to an open task: summary (required), artifacts ([{ label, url }]), unknowns
  // (lines) and next (one line). The task itself is not changed: not its state, not its
  // updated_at; closing it stays the person's call (原則7). A closed task is refused.
  function writePrep(taskId, fields, opts) {
    const w = requireWriter(opts);
    const task = typeof taskId === 'string' ? getTaskRow(taskId) : null;
    if (!task) throw new LedgerError([`${taskId} というタスクはありません`]);
    const input = fields ?? {};
    const problems = unknownFields(input, ['summary', 'artifacts', 'unknowns', 'next']);
    if (CLOSED_STATES.includes(task.state)) problems.push(`タスク ${taskId} は閉じています(${task.state})。閉じたタスクには下調べを書けません`);
    const tidy = (v) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim() : v);
    const artifacts = input.artifacts ?? [];
    const unknowns = input.unknowns ?? [];
    const row = {
      task_id: taskId,
      summary: tidy(input.summary),
      artifacts: Array.isArray(artifacts)
        ? artifacts.map((a) => {
          if (!a || typeof a !== 'object' || Array.isArray(a)) return a;
          const { label, url, ...rest } = a;
          return { label: blank(label) ? null : tidy(label), url: tidy(url), ...rest };
        })
        : artifacts,
      unknowns: Array.isArray(unknowns) ? unknowns.map(tidy).filter((u) => u !== '') : unknowns,
      next: blank(input.next) ? null : tidy(input.next),
    };
    problems.push(...checkPrep(row));
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      const t = nowIso();
      const { lastInsertRowid } = db.prepare(
        'INSERT INTO preps (task_id, actor, device, summary, artifacts, unknowns, next, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(taskId, w.actor, w.device, row.summary, JSON.stringify(row.artifacts), JSON.stringify(row.unknowns), row.next, t);
      const prep = prepView(one('SELECT * FROM preps WHERE id = ?', lastInsertRowid));
      const { id, summary, artifacts: a, unknowns: u, next } = prep;
      record(w, 'task', taskId, 'prep', { prep: { id, summary, artifacts: a, unknowns: u, next } });
      return prep;
    });
  }

  // A task's 下調べ, newest first.
  function preps(taskId) {
    return all('SELECT * FROM preps WHERE task_id = ? ORDER BY created_at DESC, id DESC', taskId).map(prepView);
  }

  // Rates a 下調べ (rating: useful, duplicate or off; null takes the rating back). note: why,
  // in 1–2 lines (what could be used, or why not), kept with it. Who rated it is kept too (the
  // device, or the actor for the Web screen). The task is not changed; the rating is in the
  // task's records.
  const prepTask = (prepId) => (Number.isInteger(prepId) ? (one('SELECT task_id FROM preps WHERE id = ?', prepId)?.task_id ?? null) : null);
  function ratePrep(prepId, rating, { note } = {}, opts) {
    const w = requireWriter(opts);
    const row = Number.isInteger(prepId) ? one('SELECT * FROM preps WHERE id = ?', prepId) : null;
    if (!row) throw new LedgerError([`${prepId} という下調べはありません`]);
    const problems = [];
    if (rating !== null && !PREP_RATINGS.includes(rating)) problems.push(`評価(rating)は ${PREP_RATINGS.join(', ')} のどれか、取り消すなら null です`);
    const line = blank(note) ? null : String(note).replace(/\r\n?/g, '\n').trim();
    if (line !== null && (typeof note !== 'string' || line.split('\n').length > 2 || line.length > 300)) problems.push('理由(note)は2行、300文字までです');
    if (rating === null && line !== null) problems.push('取り消すときは理由(note)を書きません');
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      const t = nowIso();
      db.prepare('UPDATE preps SET rating = ?, rating_note = ?, rated_by = ?, rated_at = ? WHERE id = ?').run(
        rating, line, rating === null ? null : (w.device ?? w.actor), rating === null ? null : t, prepId,
      );
      record(w, 'task', row.task_id, 'prep_rating', { prep_id: prepId, rating: { before: row.rating ?? null, after: rating }, ...(line ? { note: line } : {}) });
      return prepView(one('SELECT * FROM preps WHERE id = ?', prepId));
    });
  }

  // How many 下調べ device wrote since local midnight (all devices when none is named).
  function prepsToday(device) {
    const d = now();
    const since = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const rows = device === undefined
      ? all('SELECT created_at FROM preps')
      : all('SELECT created_at FROM preps WHERE device = ?', device);
    return rows.filter((r) => Date.parse(r.created_at) >= since).length;
  }

  // One line of what moved on a task, for known.recent: null for what is not worth saying
  // (made, 下調べ and their ratings, which are shown on their own).
  const FIELD_WORDS = {
    title: '題', body: '説明', done_when: '完了の条件', due: '期限', due_provisional: '期限の仮', mode: 'やる人', load: '重さ',
    goal_id: 'ゴール', estimate_min: '見積もり', place_id: '作業フォルダ', delegated: '任せる印', only_at: '場所', priority: '優先順', cloud_ok: 'クラウドでできる印', no_handoff: '引き継ぎ不要の印',
  };
  function recordLine(r) {
    const c = r.changes ?? {};
    const after = (f) => c[f]?.after ?? null;
    if (r.action === 'start') return '着手した';
    if (r.action === 'release') return after('next') ? `手放した。次: ${after('next')}` : '手放した';
    if (r.action === 'reopen') return '開き直した';
    if (r.action === 'state') {
      const s = after('state');
      if (s === 'waiting') return `待ちにした: ${[after('waiting_on'), after('waiting_for')].filter(Boolean).join(' の ')}`;
      if (s === 'deferred') return `先送りした: ${after('defer_until') ?? ''}`.trim();
      if (s === 'ready') return '再開した';
      if (s === 'done') return `完了: ${after('result') ?? ''}`.trim();
      if (s === 'discarded') return `やめた: ${after('reason') ?? ''}`.trim();
      return s ? `状態を ${s} にした` : null;
    }
    if (r.action === 'update') {
      const parts = [];
      if ('next' in c) parts.push(after('next') ? `次の一手: ${after('next')}` : '次の一手を消した');
      if ('prep_wanted_at' in c) parts.push(after('prep_wanted_at') ? '下調べを頼んだ' : '下調べを頼むのをやめた');
      const rest = Object.keys(c).filter((k) => k !== 'next' && k !== 'prep_wanted_at' && k !== 'review').map((k) => FIELD_WORDS[k] ?? k);
      if (rest.length) parts.push(`${rest.join('、')}を直した`);
      return parts.length ? parts.join('。') : null;
    }
    return null;
  }

  // Whether a record on a task counts as someone working on it (for recently_touched): not
  // made, not a 下調べ or its rating, not the 下調べを頼む印 alone, and not by a device in quiet.
  const touches = (r, quiet) => {
    if (quiet.has(r.device ?? r.actor)) return false;
    if (['create', 'prep', 'prep_rating'].includes(r.action)) return false;
    if (r.action === 'update') return Object.keys(r.changes ?? {}).some((k) => k !== 'prep_wanted_at' && k !== 'review');
    return true;
  };

  // Tasks worth looking into ahead of the person (下調べの候補): open and not yet started by
  // anyone (ready, waiting or deferred, and held by no device), whose mode is ai_worker or
  // human_with_ai, whose title or body reads like something to look into (PREP_WORDS), or that
  // someone asked a 下調べ of (prep_wanted). Each comes with:
  // - known: what is already known, so it is not looked into again (the body's start, next,
  //   done_when, what it waits for, the last lines of its records, its 下調べ, the last move).
  // - score and why: how much it is worth now (PREP_SCORE), and the reasons in short Japanese.
  // Highest score first. Last, whatever their score: a task with a 下調べ in the last
  // recentDays (recent_prep), and one someone worked on in the last touchedDays
  // (recently_touched; a guest's writes, the secretary's (quiet) and the 印 alone do not count),
  // unless a 下調べ was asked of it. keep: a filter (a guest's scope) applied before limit.
  // Also: more (how many were cut), today ({ daily, written: by device since midnight, left }),
  // suggest (how many to look into this time), notice when the day's are done, and feedback (the
  // ratings of the last PREP_RATING_DAYS that keep lets through).
  function prepCandidates({
    profile, recentDays = PREP_RECENT_DAYS, touchedDays = PREP_TOUCHED_DAYS, limit = PREP_LIMIT, keep = () => true,
    device, quiet = [], daily = PREP_DAILY,
  } = {}) {
    const problems = [];
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) problems.push('limit は 1〜100 の整数です');
    if (!(typeof recentDays === 'number' && Number.isFinite(recentDays) && recentDays >= 0)) problems.push('recent_days は0以上の数です');
    if (!(typeof touchedDays === 'number' && Number.isFinite(touchedDays) && touchedDays >= 0)) problems.push('touched_days は0以上の数です');
    if (!Number.isInteger(daily) || daily < 0) problems.push('1日の目安は0以上の整数です');
    if (problems.length) throw new LedgerError(problems);
    const W = PREP_SCORE;
    const d0 = now();
    const nowMs = d0.getTime();
    const todayMs = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate()).getTime();
    // Days from today to a due date (a day, or a moment); null when there is none.
    const daysLeft = (v) => {
      if (!v) return null;
      if (DATE_ONLY.test(v)) {
        const [y, m, d] = v.split('-').map(Number);
        return Math.round((new Date(y, m - 1, d).getTime() - todayMs) / DAY_MS);
      }
      const ms = Date.parse(v);
      return Number.isNaN(ms) ? null : Math.floor((ms - nowMs) / DAY_MS);
    };
    const quietSet = new Set([...quiet.filter(Boolean), ...all('SELECT name FROM devices WHERE scope IS NOT NULL').map((r) => r.name).filter(isGuest)]);
    const closed = CLOSED_STATES.map(() => '?').join(', ');
    const holding = new Map(all(
      `SELECT b.before_id AS id, count(*) AS n FROM blocks b JOIN tasks a ON a.id = b.after_id WHERE a.state NOT IN (${closed}) GROUP BY b.before_id`,
      ...CLOSED_STATES,
    ).map((r) => [r.id, r.n]));
    const last = new Map(all('SELECT task_id, max(created_at) AS at, count(*) AS n FROM preps GROUP BY task_id').map((r) => [r.task_id, r]));
    const goals = new Map();
    const goalOf = (id) => {
      if (!id) return null;
      if (!goals.has(id)) {
        const g = getGoalRow(id);
        goals.set(id, g ? { id: g.id, title: g.title, due: g.due ?? null } : null);
      }
      return goals.get(id);
    };

    // The ratings of the last PREP_RATING_DAYS, with their task; net bad (duplicate or off
    // beyond useful) per goal and per profile.
    const sinceRated = nowMs - PREP_RATING_DAYS * DAY_MS;
    const rated = all('SELECT * FROM preps WHERE rating IS NOT NULL ORDER BY rated_at DESC, id DESC')
      .filter((r) => Date.parse(r.rated_at) >= sinceRated)
      .map((r) => ({ r, t: getTaskRow(r.task_id) }))
      .filter((x) => x.t);
    const net = new Map();
    const bump = (key, n) => net.set(key, (net.get(key) ?? 0) + n);
    for (const { r, t } of rated) {
      const n = r.rating === 'useful' ? -1 : 1;
      if (t.goal_id) bump(`g:${t.goal_id}`, n);
      bump(`p:${t.profile ?? ''}`, n);
    }

    const rows = all(
      `${TASK_SELECT} WHERE t.state IN ('ready', 'waiting', 'deferred') AND t.id NOT IN (SELECT task_id FROM holds) ORDER BY t.created_at, t.id`,
    );
    const out = [];
    for (const t of rows) {
      if (profile !== undefined && (t.profile ?? null) !== profile) continue;
      const words = PREP_WORDS.test(`${t.title}\n${t.body ?? ''}`);
      const byMode = t.mode === 'ai_worker' || t.mode === 'human_with_ai';
      if (!byMode && !words && !t.prep_wanted_at) continue;
      if (!keep(t)) continue;
      const p = last.get(t.id);
      const goal = goalOf(t.goal_id);
      const recs = records(t.id);
      const touched = recs.filter((r) => touches(r, quietSet)).at(-1) ?? null;
      const recentlyTouched = Boolean(touched && nowMs - Date.parse(touched.at) < touchedDays * DAY_MS);
      const wantedOpen = Boolean(t.prep_wanted_at && !(p && Date.parse(p.at) >= Date.parse(t.prep_wanted_at)));

      let score = 0;
      const why = [];
      const add = (n, line) => {
        if (!n) return;
        score += n;
        why.push(line);
      };
      if (wantedOpen) add(W.wanted, '下調べを頼まれている');
      else if (t.prep_wanted_at) why.push('頼まれた下調べはもう書いてある');
      const blocks = holding.get(t.id) ?? 0;
      add(Math.min(blocks, W.blockedMax) * W.perBlocked, `ほかの${blocks}件を待たせている`);
      const left = daysLeft(t.due);
      const rate = t.due_provisional === 1 ? W.provisional : 1;
      if (left !== null && left < 0) add(W.overdue * rate, `期限を${-left}日過ぎている`);
      else if (left !== null && left < W.dueDays) add((W.dueDays - left) * W.duePerDay * rate, left === 0 ? '期限が今日' : `期限まで残り${left}日`);
      const human = t.mode === 'human' || t.mode === 'human_with_ai';
      if (human && words) add(W.humanResearch, '本人が手を動かす前に調べものがありそう');
      else if (words) add(W.words, '題や説明が調べものらしい');
      if (t.mode === 'human_with_ai') add(W.humanWithAi, '本人と AI で進める');
      const gLeft = goal ? daysLeft(goal.due) : null;
      if (gLeft !== null && gLeft < W.goalDays) {
        add(Math.round((W.goalDays - Math.max(gLeft, 0)) * W.goalPerDay), gLeft < 0 ? `ゴールの期限を${-gLeft}日過ぎている` : `ゴールの期限まで残り${gLeft}日`);
      }
      if (!p) add(W.noPrep, 'まだ下調べがない');
      const bad = Math.max(t.goal_id ? (net.get(`g:${t.goal_id}`) ?? 0) : 0, net.get(`p:${t.profile ?? ''}`) ?? 0);
      if (bad > 0) add(-Math.min(bad * W.badPerNet, W.badMax), 'このゴールやプロフィールの下調べに、二度手間や的外れの評価が多い');
      const recentPrep = Boolean(p && nowMs - Date.parse(p.at) < recentDays * DAY_MS);
      if (recentPrep) why.push('最近下調べを書いた');
      if (recentlyTouched) why.push(wantedOpen ? '最近だれかが手を付けたが、頼まれているので前に置く' : '最近だれかが手を付けた');

      const body = t.body ?? null;
      const lines = recs.map((r) => ({ at: r.at, by: r.device ?? r.actor, what: recordLine(r) })).filter((x) => x.what);
      const lastMove = recs.filter((r) => r.action !== 'prep' && r.action !== 'prep_rating').at(-1) ?? null;
      const cut = (v, n) => (v.length > n ? `${v.slice(0, n)}…` : v);
      const known = {
        body: body === null ? null : cut(body, KNOWN_BODY),
        body_cut: body !== null && body.length > KNOWN_BODY,
        next: t.next ?? null,
        done_when: t.done_when ?? null,
        waiting: t.state === 'waiting' ? { on: t.waiting_on ?? null, for: t.waiting_for ?? null } : null,
        defer_until: t.state === 'deferred' ? (t.defer_until ?? null) : null,
        recent: lines.slice(-KNOWN_RECENT).reverse(),
        preps: preps(t.id).slice(0, KNOWN_PREPS).map((x) => ({
          id: x.id, at: x.created_at, by: x.device ?? x.actor, summary: cut(x.summary, KNOWN_SUMMARY), unknowns: x.unknowns, next: x.next,
          rating: x.rating, rating_note: x.rating_note,
        })),
        last_moved: lastMove ? { at: lastMove.at, by: lastMove.device ?? lastMove.actor, what: recordLine(lastMove) ?? (lastMove.action === 'create' ? '作った' : lastMove.action) } : null,
      };
      out.push({
        id: t.id, title: t.title, state: t.state, mode: t.mode, due: t.due, due_provisional: t.due_provisional === 1,
        goal, profile: t.profile ?? null, blocks,
        preps: p?.n ?? 0, last_prep_at: p?.at ?? null, recent_prep: recentPrep,
        recently_touched: recentlyTouched, prep_wanted: Boolean(t.prep_wanted_at),
        score: Math.round(score), why, known,
        demoted: recentPrep || (recentlyTouched && !wantedOpen),
      });
    }
    const dueMs = (v) => (!v ? Infinity : DATE_ONLY.test(v) ? Date.parse(`${v}T00:00:00`) : Date.parse(v));
    out.sort((a, b) => Number(a.demoted) - Number(b.demoted) || b.score - a.score || dueMs(a.due) - dueMs(b.due));
    const candidates = out.slice(0, limit).map(({ demoted: _d, ...c }) => c);

    const written = prepsToday(device);
    const left = Math.max(0, daily - written);
    const seen = rated.filter((x) => (profile === undefined || (x.t.profile ?? null) === profile) && keep(x.t));
    const count = (k) => seen.filter((x) => x.r.rating === k).length;
    const feedback = {
      days: PREP_RATING_DAYS,
      useful: count('useful'), duplicate: count('duplicate'), off: count('off'),
      // Who rated them: a device's name (an agent that used the 下調べ), or web (the person).
      by: Object.fromEntries([...new Set(seen.map((x) => x.r.rated_by))].map((b) => [b, seen.filter((x) => x.r.rated_by === b).length])),
      bad: seen.filter((x) => x.r.rating !== 'useful').slice(0, FEEDBACK_ITEMS).map(({ r, t }) => ({
        prep_id: r.id, task_id: t.id, task_title: t.title, profile: t.profile ?? null, by: r.device ?? r.actor,
        summary: r.summary.length > 120 ? `${r.summary.slice(0, 120)}…` : r.summary,
        rating: r.rating, rating_word: RATING_WORDS[r.rating], note: r.rating_note ?? null, rated_by: r.rated_by, at: r.rated_at,
      })),
    };
    return {
      candidates, more: Math.max(0, out.length - limit),
      suggest: Math.min(left, candidates.length),
      today: { daily, written, left },
      ...(left === 0 ? { notice: `今日の目安の${daily}件に達しました。今日はここまでです` } : {}),
      feedback,
    };
  }

  // Reports, newest first. kind: only that kind. limit: how many (REPORTS_DEFAULT, at most
  // REPORTS_MAX). before: a report's id, or an ISO datetime with offset; only older ones are
  // returned. next_before is the id to pass as before for the next page, or null at the end.
  function listReports({ kind, limit, before } = {}) {
    const problems = [];
    if (kind !== undefined && kind !== null && !REPORT_KINDS.includes(kind)) {
      problems.push(`報告の種類(kind)は ${REPORT_KINDS.join(', ')} のどれかです`);
    }
    const n = limit ?? REPORTS_DEFAULT;
    if (!Number.isInteger(n) || n < 1 || n > REPORTS_MAX) problems.push(`limit は 1〜${REPORTS_MAX} の整数です`);
    // Ties in created_at fall back to the order the rows were added (rowid).
    let after = null;
    if (before !== undefined && before !== null) {
      const ref = typeof before === 'string' ? one('SELECT created_at, rowid AS n FROM reports WHERE id = ?', before) : null;
      if (ref) after = ref;
      else if (isValidDateTime(before)) after = { created_at: new Date(before).toISOString(), n: 0 };
      else if (isValidId(before)) problems.push(`${before} という報告はありません`);
      else problems.push('before には報告の id か、時差つきの ISO 日時を渡します');
    }
    if (problems.length) throw new LedgerError(problems);
    const where = [];
    const args = [];
    if (kind) {
      where.push('kind = ?');
      args.push(kind);
    }
    if (after) {
      where.push('(created_at < ? OR (created_at = ? AND rowid < ?))');
      args.push(after.created_at, after.created_at, after.n);
    }
    const rows = all(
      `SELECT ${REPORT_COLUMNS.join(', ')} FROM reports ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      ...args,
      n + 1,
    ).map((r) => ({ ...r }));
    const more = rows.length > n;
    const reports = rows.slice(0, n);
    return { reports, next_before: more ? reports[reports.length - 1].id : null };
  }

  // 会話. A thread by its kind ('secretary'), or null.
  const threadRow = (kind) => {
    const row = one('SELECT * FROM threads WHERE kind = ?', kind);
    return row ? { ...row } : null;
  };
  const threadById = (id) => {
    const row = one('SELECT * FROM threads WHERE id = ?', id);
    return row ? { ...row } : null;
  };
  // A message with its data read from JSON (null when it has none).
  const messageView = (row) => {
    if (!row) return null;
    let data = null;
    try {
      data = row.data ? JSON.parse(row.data) : null;
    } catch {
      data = null;
    }
    return { ...row, data };
  };
  const messageRow = (id) => messageView(one(`SELECT ${MESSAGE_COLUMNS.join(', ')} FROM messages WHERE id = ?`, id));

  const getMessage = (id) => messageRow(id);

  // The secretary's thread (getThread()), or a thread by its id (getThread('c_…')).
  function getThread(kindOrId = SECRETARY_THREAD.kind) {
    return isValidId(kindOrId) ? threadById(kindOrId) : threadRow(kindOrId);
  }

  // The thread of a kind, made (and recorded) the first time it is needed.
  function ensureThread(kind = SECRETARY_THREAD.kind, opts) {
    const w = requireWriter(opts);
    const spec = [SECRETARY_THREAD, AGENT_THREAD].find((x) => x.kind === kind);
    if (!spec) throw new LedgerError(['ensureThread で作れるのは、秘書との会話とエージェントの欄だけです。スレッドは openThread で作ります']);
    return transaction(() => {
      const found = threadRow(kind);
      if (found) return found;
      const t = nowIso();
      const row = { kind, title: spec.title, runner: 'resume', created_at: t, updated_at: t };
      row.id = chooseId('thread', undefined, []);
      insert('threads', THREAD_COLUMNS, row);
      record(w, 'thread', row.id, 'create', diff(null, row, THREAD_COLUMNS));
      return threadById(row.id);
    });
  }

  // Changes a thread's session_id, seen_until or runner. Switching the runner keeps the
  // messages and the session id, so a later runner picks the conversation up where it was.
  function updateThread(id, fields, opts) {
    const w = requireWriter(opts);
    const before = threadById(id);
    if (!before) throw new LedgerError([`${id} という会話はありません`]);
    const input = fields ?? {};
    const problems = unknownFields(input, ['session_id', 'seen_until', 'runner', 'read_until', 'pending_options', 'pending_calendar']);
    const next = { ...before, ...input };
    if (next.read_until !== null && messageRow(next.read_until)?.thread_id !== id) problems.push(`${next.read_until} はこの会話のメッセージではありません`);
    if (next.pending_options !== null && typeof next.pending_options !== 'string') problems.push('pending_options は JSON の文字列です');
    if (next.pending_calendar !== null && typeof next.pending_calendar !== 'string') problems.push('pending_calendar は JSON の文字列です');
    if (!THREAD_RUNNERS.includes(next.runner)) problems.push(`runner は ${THREAD_RUNNERS.join(', ')} のどれかです`);
    if (next.session_id !== null && (typeof next.session_id !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(next.session_id))) {
      problems.push('session_id は英数字と - で書きます');
    }
    if (next.seen_until !== null && messageRow(next.seen_until)?.thread_id !== id) problems.push(`${next.seen_until} はこの会話のメッセージではありません`);
    if (problems.length) throw new LedgerError(problems);
    const changes = diff(before, next, THREAD_COLUMNS);
    if (Object.keys(changes).length === 0) return before;
    next.updated_at = nowIso();
    return transaction(() => {
      updateRow('threads', THREAD_COLUMNS, next);
      record(w, 'thread', id, 'update', changes);
      return threadById(id);
    });
  }

  const tidyText = (v) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim() : v);

  function insertMessage(row, w) {
    row.id = chooseId('message', undefined, []);
    row.actor = w.actor;
    row.device = w.device;
    row.created_at = nowIso();
    insert('messages', MESSAGE_COLUMNS, row);
    record(w, 'message', row.id, 'create', diff(null, row, MESSAGE_COLUMNS));
    return messageRow(row.id);
  }

  // Adds a message ({ role, body, kind?, data?, attachments? }) to a thread. Line ends become
  // \n and the ends are trimmed. kind: text (the default), trigger (warifuri's call into the
  // conversation at a set time) or digest (what was said in a thread, for the main session).
  // data: an object kept with it as JSON. attachments: ids of files uploaded and not sent yet;
  // they go with this message (the person's only), and a message of files alone may have no
  // words.
  function addMessage(threadId, fields, opts) {
    const w = requireWriter(opts);
    const input = fields ?? {};
    const problems = unknownFields(input, ['role', 'body', 'kind', 'data', 'attachments']);
    if (!threadById(threadId)) problems.push(`${threadId} という会話はありません`);
    const kind = input.kind ?? 'text';
    if (!['text', 'trigger', 'digest'].includes(kind)) problems.push('kind は text、trigger、digest のどれかです');
    if (kind !== 'text' && input.role !== 'system') problems.push(`${kind} は warifuri のお知らせ(system)だけが書けます`);
    const data = input.data === undefined || input.data === null ? {} : input.data;
    if (typeof data !== 'object' || Array.isArray(data)) problems.push('data はオブジェクトで渡します');
    const files = [];
    if (input.attachments !== undefined && input.attachments !== null) {
      if (input.role !== 'user') problems.push('ファイルを添えられるのは本人のメッセージだけです');
      if (!Array.isArray(input.attachments) || input.attachments.length > ATTACHMENTS_MAX) problems.push(`添えるファイルは${ATTACHMENTS_MAX}個までです`);
      else {
        for (const id of input.attachments) {
          const a = typeof id === 'string' ? attachmentRow(id) : null;
          if (!a) problems.push(`${id} という添付はありません`);
          else if (a.message_id) problems.push(`${a.name} はもう送ってあります`);
          else files.push(a);
        }
      }
    }
    let body = tidyText(input.body);
    if (files.length && (typeof body !== 'string' || body === '')) {
      body = files.map((a) => a.name).join('、');
      data.files_only = true;
    }
    if (files.length) data.attachments = files.map((a) => ({ id: a.id, name: a.name, type: a.type, size: a.size }));
    const row = { thread_id: threadId, role: input.role, kind, body, data: Object.keys(data).length ? data : null };
    problems.push(...checkMessage(row));
    if (row.data && JSON.stringify(row.data).length > DATA_MAX) problems.push('data が大きすぎます');
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      const m = insertMessage(row, w);
      for (const a of files) {
        db.prepare('UPDATE attachments SET message_id = ? WHERE id = ?').run(m.id, a.id);
        record(w, 'attachment', a.id, 'send', { message_id: [null, m.id] });
      }
      return m;
    });
  }

  // Changes the data of a message (a reply's steps or buttons), recorded.
  function setMessageData(id, data, opts) {
    const w = requireWriter(opts);
    const before = messageRow(id);
    if (!before) throw new LedgerError([`${id} というメッセージはありません`]);
    if (data !== null && (typeof data !== 'object' || Array.isArray(data) || JSON.stringify(data).length > DATA_MAX)) throw new LedgerError(['data はオブジェクトで、大きすぎないものです']);
    return transaction(() => {
      const next = { ...before, data };
      updateRow('messages', MESSAGE_COLUMNS, next);
      record(w, 'message', id, 'data', { data: [before.data, data] });
      return messageRow(id);
    });
  }

  // スレッド. The thread started from a message of the secretary's conversation: the one there
  // is, or a new one (one per message). Its title is the start of that message.
  function openThread(parentId, opts) {
    const w = requireWriter(opts);
    const main = threadRow(SECRETARY_THREAD.kind);
    const parent = messageRow(parentId);
    if (!parent || !main || parent.thread_id !== main.id || ['trigger', 'digest'].includes(parent.kind) || parent.role === 'system') {
      throw new LedgerError([`${parentId} は、スレッドを始められる秘書との会話の発言ではありません`]);
    }
    return transaction(() => {
      const found = one('SELECT id FROM threads WHERE parent_id = ?', parentId);
      if (found) return threadById(found.id);
      const t = nowIso();
      const title = [...parent.body.replace(/\s+/g, ' ')].slice(0, 40).join('');
      const row = { kind: 'sub', title, runner: 'resume', parent_id: parentId, created_at: t, updated_at: t };
      row.id = chooseId('thread', undefined, []);
      insert('threads', THREAD_COLUMNS, row);
      record(w, 'thread', row.id, 'create', diff(null, row, THREAD_COLUMNS));
      return threadById(row.id);
    });
  }

  // What the person and the secretary said in a thread (not warifuri's notes).
  const SPOKEN = "role IN ('user','secretary') AND kind IN ('text','ask','answer')";

  // Each thread started from a message: { [parent_id]: { id, count, unread } }. count: what
  // was said in it; unread: the secretary's messages after the last one the person saw.
  function threadCounts() {
    const out = {};
    for (const t of all("SELECT id, parent_id, read_until FROM threads WHERE kind = 'sub'")) {
      const count = one(`SELECT count(*) AS n FROM messages WHERE thread_id = ? AND ${SPOKEN}`, t.id).n;
      out[t.parent_id] = { id: t.id, count, unread: unreadIn(t) };
    }
    return out;
  }

  // The secretary's messages and questions after the last message the person saw in a thread.
  function unreadIn(t) {
    const from = t.read_until ? one('SELECT rowid AS n FROM messages WHERE id = ?', t.read_until)?.n ?? 0 : 0;
    return one(`SELECT count(*) AS n FROM messages WHERE thread_id = ? AND role = 'secretary' AND kind IN ('text','ask') AND rowid > ?`, t.id, from).n;
  }
  // How many of those wait in the secretary's conversation (0 when there is none yet).
  function secretaryUnread() {
    const t = one("SELECT id, read_until FROM threads WHERE kind = 'secretary'");
    return t ? unreadIn(t) : 0;
  }

  // The person has seen the thread up to its last message.
  function markThreadRead(threadId, opts) {
    const last = one('SELECT id FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1', threadId);
    if (!threadById(threadId)) throw new LedgerError([`${threadId} という会話はありません`]);
    if (!last) return threadById(threadId);
    return updateThread(threadId, { read_until: last.id }, opts);
  }

  // 返事の候補: the buttons for the reply the secretary is writing in a thread now.
  function setReplyOptions(threadId, options, opts) {
    const checked = checkReplyOptions(options);
    if (checked.problems) throw new LedgerError(checked.problems);
    if (!threadById(threadId)) throw new LedgerError([`${threadId} という会話はありません`]);
    return updateThread(threadId, { pending_options: JSON.stringify(checked.options) }, opts);
  }

  // カレンダー: the days to show under the reply the secretary is writing in a thread now,
  // with the bookings to outline (what was just changed). The window draws them as they are
  // when it is opened.
  function setReplyCalendar(threadId, { from, to, marks = [] } = {}, opts) {
    const problems = [];
    const fromMs = parseBound(from, 'from', problems);
    const toMs = parseBound(to, 'to', problems);
    if (!problems.length && toMs <= fromMs) problems.push('to は from より後にします');
    if (!problems.length && toMs - fromMs > REPLY_CALENDAR_DAYS * 86400000) problems.push(`見せる期間は${REPLY_CALENDAR_DAYS}日までです`);
    if (!Array.isArray(marks) || marks.length > REPLY_CALENDAR_MARKS || marks.some((id) => typeof id !== 'string')) {
      problems.push(`marks は予定の id を${REPLY_CALENDAR_MARKS}個まで並べます`);
    } else {
      for (const id of marks) if (!one('SELECT id FROM bookings WHERE id = ?', id)) problems.push(`${id} という予定はありません`);
    }
    if (!threadById(threadId)) problems.push(`${threadId} という会話はありません`);
    if (problems.length) throw new LedgerError(problems);
    const calendar = { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), marks: [...new Set(marks)] };
    return updateThread(threadId, { pending_calendar: JSON.stringify(calendar) }, opts);
  }

  // 添付. A file the person uploaded, before the message it goes with.
  const attachmentRow = (id) => {
    const row = one(`SELECT ${ATTACHMENT_COLUMNS.join(', ')} FROM attachments WHERE id = ?`, id);
    return row ? { ...row } : null;
  };
  function addAttachment(fields, opts) {
    const w = requireWriter(opts);
    const input = fields ?? {};
    const problems = unknownFields(input, ['name', 'type', 'size', 'sha256']);
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    // eslint-disable-next-line no-control-regex
    if (name === '' || charLength(name) > 200 || /[\u0000-\u001f\u007f/\\]/.test(name)) problems.push('ファイルの名前は200文字までで、/ や制御文字を入れません');
    if (typeof input.type !== 'string' || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(input.type)) problems.push('ファイルの種類(type)が読めません');
    if (!Number.isInteger(input.size) || input.size < 0) problems.push('size は0以上の整数です');
    if (typeof input.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.sha256)) problems.push('sha256 は16進の64文字です');
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      const row = { name, type: input.type.toLowerCase(), size: input.size, sha256: input.sha256, message_id: null, device: w.device, created_at: nowIso() };
      row.id = chooseId('attachment', undefined, []);
      insert('attachments', ATTACHMENT_COLUMNS, row);
      record(w, 'attachment', row.id, 'create', diff(null, row, ATTACHMENT_COLUMNS));
      return attachmentRow(row.id);
    });
  }
  const getAttachment = (id) => attachmentRow(id);

  // The oldest question in a thread still waiting for an answer ({ id }), or undefined.
  const openAsk = (threadId) =>
    one("SELECT id, body, created_at FROM messages WHERE thread_id = ? AND kind = 'ask' AND state = 'open' ORDER BY rowid LIMIT 1", threadId);

  // Why a new ask is refused while one is waiting: which question is still waiting (its id,
  // when it was asked and what it asks), and the two ways on, so the request behind the new
  // ask is not left stopped without a word.
  const waitingProblems = (waiting) => [
    `まだ答えを待っている質問があります(${waiting.id}、${waiting.created_at} に聞いたもの)。この会話で出せる質問は1度に1つです`,
    `待っている質問: ${waiting.body.replace(/\n+/g, ' / ')}`,
    `その質問がもう要らないなら、withdraw_ask で ${waiting.id} を取り下げてから、聞き直します`,
    'まだ要るなら、聞きたいことを1回の ask にまとめ直すか、前の質問の答えを待っていて次の頼みが止まっていることを、本人に返事の本文で伝えます。黙って止めません',
  ];

  // 質問(ask): the secretary's questions in a thread (the secretary's conversation unless
  // thread names another), open until the person answers each one.
  function ask(fields, opts) {
    const w = requireWriter(opts);
    const input = fields ?? {};
    const problems = unknownFields(input, ['thread', 'questions']);
    const checked = checkAsk(input.questions);
    if (checked.problems) problems.push(...checked.problems);
    let threadId = input.thread ?? null;
    if (threadId !== null && !threadById(threadId)) problems.push(`${threadId} という会話はありません`);
    for (const q of checked.questions ?? []) {
      if (q.about && !getTaskRow(q.about) && !getGoalRow(q.about)) problems.push(`${q.about} というゴールやタスクはありません`);
      if (q.proposal) {
        const p = messageRow(q.proposal);
        if (!p || p.kind !== 'proposal') problems.push(`${q.proposal} という案はありません`);
        else if (p.state !== 'open') problems.push(`案 ${q.proposal} には、もう答えがあります`);
      }
    }
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      if (threadId === null) threadId = ensureThread(SECRETARY_THREAD.kind, w).id;
      // One card at a time: the person answers all of it before the next one comes.
      const waiting = openAsk(threadId);
      if (waiting) throw new LedgerError(waitingProblems(waiting));
      const body = checked.questions.map((q) => `【${q.header}】${q.question}`).join('\n');
      const data = { questions: checked.questions, answers: checked.questions.map(() => null) };
      return insertMessage({ thread_id: threadId, role: 'secretary', kind: 'ask', body, state: 'open', data }, w);
    });
  }

  const answerText = (a) => (a.later ? 'あとで' : [a.picked.join('、'), a.other].filter(Boolean).join(' / '));

  // The outcome an answer gives for the autonomy kind of its question (原則13): the first
  // option (the recommended one, as proposed) alone is approved, words of the person's own
  // (その他) are changed, and any other choice is refused.
  const outcomeOf = (q, a) => (a.other ? 'changed' : a.picked.length === 1 && a.picked[0] === q.options[0].label ? 'approved' : 'refused');

  // The person's answer to one question of an ask: { index, picked: [labels], other } or
  // { later: true } (あとで, for the questions not answered yet). Answering a question again
  // changes the answer: when the old one had the secretary act (approved or changed) under an
  // autonomy kind, that is recorded as a revoke first, and one line in the conversation says
  // what changed. In one transaction: the ask, the autonomy outcome (and the proposal the
  // question was about), the person's answer as a message, and the notes. Returns
  // { ask, message, outcome, changed }.
  function answerAsk(id, fields, opts) {
    const w = requireWriter(opts);
    const input = fields ?? {};
    const problems = unknownFields(input, ['index', 'picked', 'other', 'later']);
    const before = messageRow(id);
    if (!before || before.kind !== 'ask') throw new LedgerError([`${id} という質問はありません`]);
    const { questions, answers } = before.data;
    if (before.state === 'withdrawn') throw new LedgerError(['この質問は取り下げました。答えはもう要りません']);
    if (input.later === true) {
      if (before.state === 'answered') problems.push('この質問には、もう全部答えています');
      if (problems.length) throw new LedgerError(problems);
      return transaction(() => {
        const next = { ...before, state: 'later', answered_at: nowIso() };
        updateRow('messages', MESSAGE_COLUMNS, next);
        record(w, 'message', id, 'later', { state: [before.state, 'later'] });
        const message = insertMessage({ thread_id: before.thread_id, role: 'user', kind: 'answer', body: 'あとで', data: { ask: id, later: true, header: questions[answers.findIndex((a) => !a)]?.header ?? null } }, w);
        return { ask: messageRow(id), message, outcome: null, changed: false };
      });
    }
    const index = input.index;
    if (!Number.isInteger(index) || index < 0 || index >= questions.length) throw new LedgerError([`index は0〜${questions.length - 1}の整数です`]);
    const q = questions[index];
    const picked = Array.isArray(input.picked) ? [...new Set(input.picked)] : [];
    if (input.picked !== undefined && !Array.isArray(input.picked)) problems.push('picked は選んだ選択肢の名前の配列です');
    for (const l of picked) if (!q.options.some((o) => o.label === l)) problems.push(`「${l}」という選択肢はありません`);
    if (!q.multiSelect && picked.length > 1) problems.push('この問いで選べるのは1つだけです');
    const other = tidyText(input.other) || null;
    if (input.other !== undefined && input.other !== null && typeof input.other !== 'string') problems.push('その他は文字で書きます');
    else if (other && charLength(other) > ANSWER_MAX) problems.push(`その他は${ANSWER_MAX}文字までです`);
    if (!picked.length && !other) problems.push('選択肢を選ぶか、その他に書きます');
    const old = answers[index];
    if (old && !problems.length && old.other === other && old.picked.join('\n') === picked.join('\n')) problems.push('前と同じ答えです');
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      const t = nowIso();
      const answer = { picked, other, at: t };
      // A proposal withdrawn since it was asked about (withdrawProposal) takes no answer, and
      // the answer is not counted for its autonomy kind.
      const named = q.proposal ? messageRow(q.proposal) : null;
      const proposal = named && named.state !== 'withdrawn' ? named : null;
      const kind = named && !proposal ? null : (q.kind ?? proposal?.autonomy_kind ?? null);
      const about = q.about ?? proposal?.about ?? undefined;
      const notes = [];
      if (old) {
        answer.previous = [...(old.previous ?? []), { picked: old.picked, other: old.other, at: old.at, outcome: old.outcome ?? null }];
        if (kind && ['approved', 'changed'].includes(old.outcome)) recordAutonomyOutcome(kind, 'revoked', { about }, w);
        notes.push(`「${q.header}」の答えを「${answerText(old)}」から「${answerText(answer)}」に変えました。前の答えで行ったことを取り消してから、新しい答えのとおりに行います。`);
      }
      let outcome = null;
      if (kind) {
        answer.outcome = outcomeOf(q, answer);
        outcome = recordAutonomyOutcome(kind, answer.outcome, { about }, w);
        if (outcome.announce) notes.push(outcome.announce);
      }
      if (proposal) {
        // The proposal takes the answer; a changed answer clears its done mark, so that it is
        // carried out again as answered now.
        const pNext = { ...proposal, state: answer.outcome, answer: answerText(answer), answered_at: t, done_at: null, done_note: null };
        updateRow('messages', MESSAGE_COLUMNS, pNext);
        record(w, 'message', proposal.id, 'answer', diff(proposal, pNext, MESSAGE_COLUMNS));
      }
      const nextAnswers = answers.map((a, i) => (i === index ? answer : a));
      const state = nextAnswers.every(Boolean) ? 'answered' : 'open';
      const next = { ...before, state, answered_at: t, data: { questions, answers: nextAnswers } };
      updateRow('messages', MESSAGE_COLUMNS, next);
      record(w, 'message', id, 'answer', { index, answer, state: [before.state, state] });
      const message = insertMessage({
        thread_id: before.thread_id, role: 'user', kind: 'answer', body: answerText(answer),
        data: { ask: id, index, header: q.header, question: q.question, changed: Boolean(old) },
      }, w);
      for (const body of notes) insertMessage({ thread_id: before.thread_id, role: 'system', kind: 'text', body }, w);
      return { ask: messageRow(id), message, outcome, changed: Boolean(old) };
    });
  }

  // 取り下げ: the secretary takes back a question that is no longer needed (open or later):
  // its answer came another way, such as the person telling an agent, or the task being
  // closed. The question is kept, with the reason (data.withdrawn), so the screen and Discord
  // can show it greyed out. Returns the question.
  function withdrawAsk(id, fields, opts) {
    const w = requireWriter(opts);
    const input = fields ?? {};
    const problems = unknownFields(input, ['reason']);
    const before = messageRow(id);
    if (!before || before.kind !== 'ask') throw new LedgerError([`${id} という質問はありません`]);
    if (before.state === 'answered') problems.push('この質問には、もう全部答えがあります');
    if (before.state === 'withdrawn') problems.push('この質問は、もう取り下げています');
    const reason = tidyText(input.reason) || '答えが出たため';
    if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') problems.push('reason は文字で書きます');
    else if (charLength(reason) > WITHDRAW_REASON_MAX) problems.push(`reason は${WITHDRAW_REASON_MAX}文字までです`);
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      const t = nowIso();
      const next = { ...before, state: 'withdrawn', answered_at: t, data: { ...before.data, withdrawn: { reason, at: t } } };
      updateRow('messages', MESSAGE_COLUMNS, next);
      record(w, 'message', id, 'withdraw', { state: [before.state, 'withdrawn'], reason });
      return messageRow(id);
    });
  }

  // Messages of a thread, oldest first: the newest limit (MESSAGES_DEFAULT, at most
  // MESSAGES_MAX), or with after (a message id) every one after it, in the order they came.
  function listMessages(threadId, { limit, after } = {}) {
    if (after !== undefined && after !== null) {
      const ref = one('SELECT rowid AS n FROM messages WHERE id = ? AND thread_id = ?', after, threadId);
      if (!ref) throw new LedgerError([`${after} はこの会話のメッセージではありません`]);
      return all(`SELECT ${MESSAGE_COLUMNS.join(', ')} FROM messages WHERE thread_id = ? AND rowid > ? ORDER BY rowid`, threadId, ref.n).map(messageView);
    }
    const n = limit ?? MESSAGES_DEFAULT;
    if (!Number.isInteger(n) || n < 1 || n > MESSAGES_MAX) throw new LedgerError([`limit は 1〜${MESSAGES_MAX} の整数です`]);
    return all(`SELECT ${MESSAGE_COLUMNS.join(', ')} FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT ?`, threadId, n)
      .map(messageView)
      .reverse();
  }

  // A proposal of the secretary ({ kind, title, body, about? }) in the secretary's thread, open
  // until the person answers it. kind is an autonomy kind; about a goal or task id. data: what
  // warifuri's own code keeps with it (a plan to carry out; src/secretary/outside.mjs).
  function propose(fields, opts, data = null) {
    const w = requireWriter(opts);
    const input = fields ?? {};
    const problems = unknownFields(input, ['kind', 'title', 'body', 'about']);
    const row = {
      role: 'secretary', kind: 'proposal', autonomy_kind: input.kind, title: tidyText(input.title), body: tidyText(input.body),
      about: input.about ?? null, state: 'open', ...(data ? { data } : {}),
    };
    problems.push(...checkProposal(row));
    if (data && JSON.stringify(data).length > DATA_MAX) problems.push('data が大きすぎます');
    if (row.about !== null && !getTaskRow(row.about) && !getGoalRow(row.about)) problems.push(`${row.about} というゴールやタスクはありません`);
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      row.thread_id = ensureThread(SECRETARY_THREAD.kind, w).id;
      return insertMessage(row, w);
    });
  }

  const ANSWER_WORDS = { approved: '了承されました', changed: '直して了承されました', refused: '断られました' };

  // The person's answer to an open proposal: approved, changed (with their words) or refused
  // (words optional). In one transaction: the proposal is marked, the outcome is recorded for
  // its autonomy kind (原則13), and a system message tells the session what was answered.
  // Returns { proposal, outcome, message }.
  // count: as recordAutonomyOutcome takes it.
  function answerProposal(id, { answer, said, count = true } = {}, opts) {
    const w = requireWriter(opts);
    const before = messageRow(id);
    const problems = [];
    if (!before || before.kind !== 'proposal') problems.push(`${id} という案はありません`);
    else if (before.state !== 'open') problems.push('この案には、もう答えています');
    if (!PROPOSAL_ANSWERS.includes(answer)) problems.push(`答えは ${PROPOSAL_ANSWERS.join(', ')} のどれかです`);
    const words = tidyText(said) || null;
    if (said !== undefined && said !== null && typeof said !== 'string') problems.push('本人の言葉は文字で渡します');
    else if (answer === 'changed' && !words) problems.push('直して了承するときは、どう直すかを書きます');
    else if (words && charLength(words) > ANSWER_MAX) problems.push(`本人の言葉は ${ANSWER_MAX} 文字までです`);
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      const next = { ...before, state: answer, answer: words, answered_at: nowIso() };
      updateRow('messages', MESSAGE_COLUMNS, next);
      record(w, 'message', id, 'answer', diff(before, next, MESSAGE_COLUMNS));
      const outcome = recordAutonomyOutcome(before.autonomy_kind, answer, { about: before.about ?? undefined, count }, w);
      const lines = [`案「${before.title}」は${ANSWER_WORDS[answer]}。`];
      if (words) lines.push(`本人の言葉: ${words}`);
      if (outcome.announce) lines.push(outcome.announce);
      const message = insertMessage({ thread_id: before.thread_id, role: 'system', kind: 'text', body: lines.join('\n') }, w);
      return { proposal: messageRow(id), outcome, message };
    });
  }

  // Proposals of the secretary's thread. which: 'to_do' (approved or changed, not carried out
  // yet; the default), 'open' (waiting for the person), or 'recent' (any state). Oldest first
  // for to_do and open, so the earliest is done first; newest first for recent.
  function listProposals({ which = 'to_do', limit } = {}) {
    const n = limit ?? MESSAGES_DEFAULT;
    const problems = [];
    if (!['to_do', 'open', 'recent'].includes(which)) problems.push('which は to_do, open, recent のどれかです');
    if (!Number.isInteger(n) || n < 1 || n > MESSAGES_MAX) problems.push(`limit は 1〜${MESSAGES_MAX} の整数です`);
    if (problems.length) throw new LedgerError(problems);
    const where = {
      to_do: "state IN ('approved','changed') AND done_at IS NULL",
      open: "state = 'open'",
      recent: 'state IS NOT NULL',
    }[which];
    const order = which === 'recent' ? 'DESC' : 'ASC';
    return all(`SELECT ${MESSAGE_COLUMNS.join(', ')} FROM messages WHERE kind = 'proposal' AND ${where} ORDER BY rowid ${order} LIMIT ?`, n).map(messageView);
  }

  // Marks an approved (or changed) proposal as carried out, with a one-line note of what was done.
  function markProposalDone(id, { note } = {}, opts) {
    const w = requireWriter(opts);
    const before = messageRow(id);
    const problems = [];
    if (!before || before.kind !== 'proposal') problems.push(`${id} という案はありません`);
    else if (!['approved', 'changed'].includes(before.state)) problems.push('行ったと印を付けられるのは、了承された案だけです');
    else if (before.done_at) problems.push('この案には、もう行った印が付いています');
    const text = tidyText(note) || null;
    if (note !== undefined && note !== null && typeof note !== 'string') problems.push('note は文字で渡します');
    else if (text && (/[\r\n]/.test(text) || charLength(text) > ANSWER_MAX)) problems.push(`note は1行、${ANSWER_MAX} 文字までです`);
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      const next = { ...before, done_at: nowIso(), done_note: text };
      updateRow('messages', MESSAGE_COLUMNS, next);
      record(w, 'message', id, 'done', diff(before, next, MESSAGE_COLUMNS));
      return messageRow(id);
    });
  }

  // 取り下げ of proposals: the secretary closes proposals that are no longer wanted, such as
  // ones whose day has passed with no answer, without the person answering them. Open ones,
  // and approved (or changed) ones not carried out yet, may be withdrawn. Their state becomes
  // withdrawn, with the reason in data.withdrawn; nothing is recorded for the autonomy kind,
  // so neither an approval nor a refusal is counted. A question (ask) still open or answered
  // あとで whose every question is about a proposal withdrawn now (or before) is withdrawn
  // too, with the same reason. Returns { proposals, asks_withdrawn, asks_left }: asks_left
  // names the open questions that ask about one of them together with something else; they
  // stay, and an answer to them no longer touches the withdrawn proposal.
  function withdrawProposals(ids, fields, opts) {
    const w = requireWriter(opts);
    const input = fields ?? {};
    const problems = unknownFields(input, ['reason']);
    const list = Array.isArray(ids) ? [...new Set(ids)] : [];
    if (!list.length) problems.push('取り下げる案の id を1つ以上渡します');
    if (list.length > MESSAGES_MAX) problems.push(`1度に取り下げられる案は ${MESSAGES_MAX} 件までです`);
    const rows = list.map((id) => messageRow(id));
    rows.forEach((row, i) => {
      const id = list[i];
      if (!row || row.kind !== 'proposal') problems.push(`${id} という案はありません`);
      else if (row.state === 'withdrawn') problems.push(`案 ${id} は、もう取り下げています`);
      else if (row.state === 'refused') problems.push(`案 ${id} は、もう断られています`);
      else if (row.done_at) problems.push(`案 ${id} は、もう行っています`);
    });
    const reason = tidyText(input.reason) || '期限切れ';
    if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') problems.push('reason は文字で書きます');
    else if (charLength(reason) > WITHDRAW_REASON_MAX) problems.push(`reason は${WITHDRAW_REASON_MAX}文字までです`);
    if (problems.length) throw new LedgerError(problems);
    return transaction(() => {
      const t = nowIso();
      for (const before of rows) {
        const next = { ...before, state: 'withdrawn', data: { ...(before.data ?? {}), withdrawn: { reason, at: t, state: before.state } } };
        updateRow('messages', MESSAGE_COLUMNS, next);
        record(w, 'message', before.id, 'withdraw', { state: [before.state, 'withdrawn'], reason });
      }
      const gone = new Set(list);
      const isGone = (pid) => gone.has(pid) || messageRow(pid)?.state === 'withdrawn';
      const asksWithdrawn = [];
      const asksLeft = [];
      for (const r of all(`SELECT ${MESSAGE_COLUMNS.join(', ')} FROM messages WHERE kind = 'ask' AND state IN ('open','later') ORDER BY rowid`)) {
        const a = messageView(r);
        const qs = a.data?.questions ?? [];
        if (!qs.some((q) => q.proposal && gone.has(q.proposal))) continue;
        if (qs.every((q) => q.proposal && isGone(q.proposal))) {
          const next = { ...a, state: 'withdrawn', answered_at: t, data: { ...a.data, withdrawn: { reason, at: t } } };
          updateRow('messages', MESSAGE_COLUMNS, next);
          record(w, 'message', a.id, 'withdraw', { state: [a.state, 'withdrawn'], reason });
          asksWithdrawn.push(a.id);
        } else {
          asksLeft.push(a.id);
        }
      }
      return { proposals: list.map((id) => messageRow(id)), asks_withdrawn: asksWithdrawn, asks_left: asksLeft };
    });
  }

  // Where a profile's name is used in the ledger (compared in NFC): goals, places, the people
  // in it (person_profiles) and their items and memos of it, the devices whose scope names it,
  // and the slots of the week (週の型) that say its work goes there. { goals, places, people,
  // items, memos, devices: [names], week_slots, empty }.
  function profileUsage(name) {
    if (typeof name !== 'string' || name.trim() === '') throw new LedgerError(['プロフィールの名前がありません']);
    const n = name.normalize('NFC');
    const count = (table) => all(`SELECT profile FROM ${table} WHERE profile IS NOT NULL`).filter((r) => r.profile.normalize('NFC') === n).length;
    const devices = all('SELECT name, scope FROM devices WHERE scope IS NOT NULL')
      .filter((r) => scopeNames(parseScope(r.scope)).includes(n))
      .map((r) => r.name);
    const weekSlots = weekSlotsOf().filter((x) => typeof x.profile === 'string' && x.profile.normalize('NFC') === n).length;
    const out = {
      goals: count('goals'), places: count('places'), people: count('person_profiles'), items: count('person_items'),
      memos: count('person_memos'), devices, week_slots: weekSlots,
    };
    out.empty = !out.goals && !out.places && !out.people && !out.items && !out.memos && !devices.length && !weekSlots;
    return out;
  }
  // The profile names a scope names: those it shows and those it hides things of.
  const scopeNames = (scope) => [...(scope?.profiles ?? []), ...Object.keys(scope?.hide ?? {}), ...(scope?.write_profiles ?? [])].map((p) => p.normalize('NFC'));
  const weekSlotsOf = () => {
    const raw = getSettings('week').slots;
    try {
      const slots = raw === undefined ? [] : JSON.parse(raw);
      return Array.isArray(slots) ? slots : [];
    } catch {
      return [];
    }
  };

  // Renames a profile in the ledger (the folder is the caller's): every goal, place, person's
  // membership, item and memo of it, the devices' scopes and the slots of the week. The new
  // name must not be in use. In one transaction, with one record (entity 'knowledge', the
  // new name as its id, action rename) of what moved. Returns profileUsage of the new name.
  function renameProfile(from, to, opts) {
    const w = requireWriter(opts);
    const problems = [];
    for (const [v, label] of [[from, '変える前の名前'], [to, '新しい名前']]) {
      if (typeof v !== 'string' || v.trim() === '') problems.push(`${label}がありません`);
    }
    if (problems.length) throw new LedgerError(problems);
    const a = from.normalize('NFC');
    const b = to.trim().normalize('NFC');
    if (a === b) throw new LedgerError(['前と同じ名前です']);
    if (!profileUsage(b).empty) throw new LedgerError([`プロフィール「${b}」は、もう使われています。2つをまとめることはできません`]);
    return transaction(() => {
      const moved = {};
      for (const table of ['goals', 'places', 'person_profiles', 'person_items', 'person_memos']) {
        const olds = [...new Set(all(`SELECT DISTINCT profile FROM ${table} WHERE profile IS NOT NULL`).map((r) => r.profile).filter((p) => p.normalize('NFC') === a))];
        let n = 0;
        for (const old of olds) n += Number(db.prepare(`UPDATE ${table} SET profile = ? WHERE profile = ?`).run(b, old).changes);
        if (n) moved[table] = n;
      }
      const rename = (p) => (p.normalize('NFC') === a ? b : p);
      for (const r of all('SELECT name, scope FROM devices WHERE scope IS NOT NULL')) {
        const scope = parseScope(r.scope);
        if (!scopeNames(scope).includes(a)) continue;
        const next = {
          ...scope,
          profiles: scope.profiles === null ? null : [...new Set(scope.profiles.map(rename))],
          hide: Object.fromEntries(Object.entries(scope.hide ?? {}).map(([k, v]) => [rename(k), v])),
          write_profiles: Array.isArray(scope.write_profiles) ? [...new Set(scope.write_profiles.map(rename))] : null,
        };
        db.prepare('UPDATE devices SET scope = ? WHERE name = ?').run(JSON.stringify(next), r.name);
        record(w, 'device', r.name, 'scope', { scope: { before: scope, after: next } });
        (moved.devices ??= []).push(r.name);
      }
      const slots = weekSlotsOf();
      if (slots.some((x) => typeof x.profile === 'string' && x.profile.normalize('NFC') === a)) {
        const next = slots.map((x) => (typeof x.profile === 'string' ? { ...x, profile: rename(x.profile) } : x));
        setSettings('week', { slots: JSON.stringify(next) }, w);
        moved.week_slots = slots.filter((x) => typeof x.profile === 'string' && x.profile.normalize('NFC') === a).length;
      }
      record(w, 'knowledge', b, 'rename', { profile: { before: a, after: b }, moved });
      return { ...profileUsage(b), moved };
    });
  }

  // Every order between tasks, as { before_id, after_id }.
  function blocks() {
    return all('SELECT before_id, after_id FROM blocks ORDER BY before_id, after_id').map((r) => ({ ...r }));
  }

  // The person's settings kept in the settings table under one prefix (profile.name and so
  // on), as { name: value }. Keys of the server's own (github_id) have no prefix and are
  // never returned here.
  const SETTINGS_PREFIX = /^[a-z][a-z_]{0,31}$/;
  const SETTINGS_NAME = /^[a-z][a-z_]{0,31}$/;
  function checkPrefix(prefix) {
    if (typeof prefix !== 'string' || !SETTINGS_PREFIX.test(prefix)) throw new LedgerError(['設定の区分の名前は、英小文字と _ です']);
  }
  function getSettings(prefix) {
    checkPrefix(prefix);
    const out = {};
    for (const r of all('SELECT key, value FROM settings WHERE substr(key, 1, ?) = ? ORDER BY key', prefix.length + 1, `${prefix}.`)) out[r.key.slice(prefix.length + 1)] = r.value;
    return out;
  }

  // Writes settings under a prefix: { name: string } sets one, { name: null } removes it.
  // One record (entity 'settings', the prefix as its id, action opts.action or 'update') lists
  // what changed; nothing is written or recorded when nothing changes. The caller checks the values.
  function setSettings(prefix, values, opts) {
    const w = requireWriter(opts);
    checkPrefix(prefix);
    const problems = [];
    for (const [k, v] of Object.entries(values ?? {})) {
      if (!SETTINGS_NAME.test(k)) problems.push(`設定の名前 ${k} は、英小文字と _ で書きます`);
      if (v !== null && typeof v !== 'string') problems.push(`設定 ${k} の値は文字列です`);
    }
    if (problems.length) throw new LedgerError(problems);
    const before = getSettings(prefix);
    const changes = {};
    for (const [k, v] of Object.entries(values)) if ((before[k] ?? null) !== v) changes[k] = { before: before[k] ?? null, after: v };
    if (Object.keys(changes).length === 0) return before;
    const t = nowIso();
    return transaction(() => {
      for (const [k, { after }] of Object.entries(changes)) {
        if (after === null) db.prepare('DELETE FROM settings WHERE key = ?').run(`${prefix}.${k}`);
        else {
          db.prepare(
            'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
          ).run(`${prefix}.${k}`, after, t);
        }
      }
      record(w, 'settings', prefix, opts?.action ?? 'update', changes);
      return getSettings(prefix);
    });
  }

  // The id of the newest record (0 when there is none): a mark to ask bookingChangesSince about.
  const recordMark = () => one('SELECT COALESCE(MAX(id), 0) AS n FROM records').n;

  // The records of one kind of entity after a mark (recordMark), oldest first, with changes read.
  const recordsSince = (mark, entity) =>
    all('SELECT * FROM records WHERE id > ? AND entity = ? ORDER BY id', mark, entity).map((r) => ({ ...r, changes: JSON.parse(r.changes) }));

  // What one device did to bookings after a mark (recordMark): [{ id, change: 'created' |
  // 'moved' | 'deleted', title, starts_at, ends_at }], in the order the bookings were first
  // touched. A booking made and deleted since the mark is left out; a change that is not of
  // the time (the note, say) is not listed.
  function bookingChangesSince(mark, device) {
    const rows = all("SELECT * FROM records WHERE id > ? AND entity = 'booking' AND device = ? ORDER BY id", mark, device)
      .map((r) => ({ ...r, changes: JSON.parse(r.changes) }));
    const out = [];
    for (const id of [...new Set(rows.map((r) => r.entity_id))]) {
      const mine = rows.filter((r) => r.entity_id === id);
      const first = mine[0];
      const last = mine.at(-1);
      const now_ = getBookingRow(id);
      if (last.action === 'delete') {
        if (first.action === 'create') continue;
        const c = last.changes;
        out.push({ id, change: 'deleted', title: c.title?.before ?? '', starts_at: c.starts_at?.before ?? null, ends_at: c.ends_at?.before ?? null });
      } else if (first.action === 'create' && now_) {
        out.push({ id, change: 'created', title: now_.title, starts_at: now_.starts_at, ends_at: now_.ends_at });
      } else if (now_ && mine.some((r) => r.changes.starts_at || r.changes.ends_at)) {
        out.push({ id, change: 'moved', title: now_.title, starts_at: now_.starts_at, ends_at: now_.ends_at });
      }
    }
    return out;
  }

  // The tasks one device closed after a mark (recordMark) and that are still closed: [{ id,
  // title, state, result, reason }], in the order they were closed.
  function closedTasksSince(mark, device) {
    const rows = all("SELECT entity_id, changes FROM records WHERE id > ? AND entity = 'task' AND action = 'state' AND device = ? ORDER BY id", mark, device);
    const out = new Map();
    for (const r of rows) {
      const after = JSON.parse(r.changes).state?.after;
      if (CLOSED_STATES.includes(after)) out.set(r.entity_id, true);
    }
    return [...out.keys()].map((id) => getTaskRow(id)).filter((t) => t && CLOSED_STATES.includes(t.state))
      .map((t) => ({ id: t.id, title: t.title, state: t.state, result: t.result ?? null, reason: t.reason ?? null }));
  }

  function records(entityId) {
    return all('SELECT * FROM records WHERE entity_id = ? ORDER BY id', entityId).map((r) => ({
      ...r,
      changes: JSON.parse(r.changes),
    }));
  }

  // One goal or task (or habit, place) with what surrounds it and its records.
  function get(id) {
    const goal = getGoalRow(id);
    if (goal) {
      const holds = allHolds();
      return {
        kind: 'goal',
        ...present(goal),
        tasks: all(`${TASK_SELECT} WHERE t.goal_id = ? ORDER BY t.created_at, t.id`, id).map((r) => taskView(r, holds)),
        records: records(id),
      };
    }
    const task = getTaskRow(id);
    if (task) {
      return {
        kind: 'task',
        ...taskView(task),
        blocked_by: all('SELECT before_id FROM blocks WHERE after_id = ? ORDER BY before_id', id).map((r) => r.before_id),
        blocks: all('SELECT after_id FROM blocks WHERE before_id = ? ORDER BY after_id', id).map((r) => r.after_id),
        preps: preps(id),
        records: records(id),
      };
    }
    const habit = getHabitRow(id);
    if (habit) return { kind: 'habit', ...habitView(habit), records: records(id) };
    const place = placeWithPaths(id);
    if (place) return { kind: 'place', ...place, records: records(id) };
    return null;
  }

  // Open goals, each with its tasks, and the tasks with no goal; every task with its hold.
  // profile filters goals, and goal-less tasks by their place's profile. dir (with the
  // caller's device) names a working directory: the place it falls in gives the profile,
  // unless profile is given too. Without either, everything is returned. state, mode and
  // review (true: only rows flagged on import) filter goals and tasks alike, and a goal also
  // appears when any of its tasks match. scope says which place and profile were applied.
  function board({ profile, dir, device, state, mode, review = false, includeClosed = false } = {}) {
    const place = dir !== undefined ? placeFor(device, dir) : null;
    const scopeProfile = profile ?? place?.profile ?? undefined;
    const closed = CLOSED_STATES.map(() => '?').join(', ');
    const openOnly = (alias) => (includeClosed ? '' : ` AND ${alias}.state NOT IN (${closed})`);
    const openArgs = includeClosed ? [] : CLOSED_STATES;
    const byProfile = scopeProfile !== undefined ? [scopeProfile] : [];
    const matches = (row) =>
      (state === undefined || row.state === state) &&
      (mode === undefined || row.mode === mode) &&
      (!review || row.review !== null);
    const holds = allHolds();

    const goalRows = all(
      `SELECT g.* FROM goals g WHERE 1 = 1${openOnly('g')}${byProfile.length ? ' AND g.profile = ?' : ''} ` +
        'ORDER BY g.due IS NULL, g.due, g.created_at, g.id',
      ...openArgs,
      ...byProfile,
    );
    const taskStmt = db.prepare(`${TASK_SELECT} WHERE t.goal_id = ?${openOnly('t')} ORDER BY t.created_at, t.id`);
    const goals = [];
    for (const g of goalRows) {
      // 着手可能 first (ready, every task before it closed), keeping the order within each part.
      const tasks = taskStmt
        .all(g.id, ...openArgs)
        .filter(matches)
        .map((r) => {
          const open = openBefore(r.id);
          return { ...taskView(r, holds), open_before: open, actionable: r.state === 'ready' && open.length === 0 };
        })
        .sort((a, b) => Number(b.actionable) - Number(a.actionable));
      if (matches(g) || tasks.length > 0) goals.push({ ...present(g), tasks });
    }
    const loose = all(
      `${TASK_SELECT} WHERE t.goal_id IS NULL${openOnly('t')}${byProfile.length ? ' AND p.profile = ?' : ''} ORDER BY t.created_at, t.id`,
      ...openArgs,
      ...byProfile,
    ).filter(matches);
    return {
      goals,
      unassigned: loose.map((r) => taskView(r, holds)),
      scope: {
        profile: scopeProfile ?? null,
        place: place ? { id: place.id, name: place.name, profile: place.profile } : null,
      },
    };
  }

  // Goals and tasks whose title contains `text` (LIKE; case is ignored for ASCII letters).
  // keep: only the rows it lets through, chosen before limit.
  function search(text, { limit = 20, keep = null } = {}) {
    const pattern = `%${String(text ?? '').replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return all(
      "SELECT 'goal' AS kind, id, title, state, due, review, updated_at FROM goals WHERE title LIKE ? ESCAPE '\\' " +
        "UNION ALL SELECT 'task' AS kind, id, title, state, due, review, updated_at FROM tasks WHERE title LIKE ? ESCAPE '\\' " +
        'ORDER BY updated_at DESC, id LIMIT ?',
      pattern,
      pattern,
      keep ? -1 : limit,
    ).filter((r) => !keep || keep(r)).slice(0, limit).map(present);
  }

  // A goal's flow as Mermaid text (flow.mjs), or null when there is no such goal. Discarded
  // tasks are left out; a task counts as next only when every task before it, in this goal or
  // another, is closed.
  function flow(goalId) {
    const goal = getGoalRow(goalId);
    if (!goal) return null;
    const tasks = all("SELECT * FROM tasks WHERE goal_id = ? AND state <> 'discarded' ORDER BY created_at, id", goalId);
    const ids = new Set(tasks.map((t) => t.id));
    const edges = all(
      'SELECT b.before_id, b.after_id FROM blocks b JOIN tasks t ON t.id = b.after_id WHERE t.goal_id = ? ORDER BY b.before_id, b.after_id',
      goalId,
    ).filter((e) => ids.has(e.before_id) && ids.has(e.after_id));
    const openBefore = new Map(
      all(
        `SELECT b.after_id AS id, count(*) AS n FROM blocks b JOIN tasks a ON a.id = b.after_id JOIN tasks p ON p.id = b.before_id ` +
          `WHERE a.goal_id = ? AND p.state NOT IN (${CLOSED_STATES.map(() => '?').join(', ')}) GROUP BY b.after_id`,
        goalId,
        ...CLOSED_STATES,
      ).map((r) => [r.id, r.n]),
    );
    const holds = new Map([...allHolds()].map(([id, h]) => [id, h.device]));
    return renderFlow(goal, tasks, edges, { holds, openBefore });
  }

  // Candidates for tidying, with reasons; nothing is changed (原則7: closing is someone's
  // call). held: held with no change for heldDays; ready: untouched for readyDays; waiting:
  // no change for waitingDays. now (Date or ISO string) defaults to the ledger's clock.
  function stale({ heldDays = 3, readyDays = 30, waitingDays = 14, now: at } = {}) {
    const problems = [];
    for (const [name, v] of Object.entries({ heldDays, readyDays, waitingDays })) {
      if (!(typeof v === 'number' && Number.isFinite(v) && v >= 0)) problems.push(`${name} は0以上の数です`);
    }
    const nowMs = at === undefined ? now().getTime() : new Date(at).getTime();
    if (Number.isNaN(nowMs)) problems.push('now は日時です');
    if (problems.length) throw new LedgerError(problems);
    const daysSince = (iso) => Math.floor((nowMs - Date.parse(iso)) / DAY_MS);
    // A date alone (YYYY-MM-DD) is a day of the server machine's clock: it starts at its
    // midnight and ends at the next one. A date with a time is that moment.
    const dateOnly = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v);
    const startOf = (v) => (dateOnly(v) ? Date.parse(`${v}T00:00:00`) : Date.parse(v));
    const endOf = (v) => (dateOnly(v) ? Date.parse(`${v}T00:00:00`) + DAY_MS : Date.parse(v));
    const brief = (t) => ({ id: t.id, title: t.title, state: t.state, goal_id: t.goal_id, profile: t.profile });
    const byDays = (a, b) => b.days - a.days || (a.id < b.id ? -1 : 1);

    const heldRows = all(
      `SELECT x.*, h.device, h.place_id AS hold_place_id, h.since FROM (${TASK_SELECT}) x JOIN holds h ON h.task_id = x.id`,
    );
    const heldList = [];
    for (const t of heldRows) {
      const last = t.since > t.updated_at ? t.since : t.updated_at;
      const days = daysSince(last);
      if (days < heldDays) continue;
      heldList.push({
        ...brief(t), device: t.device, place_id: t.hold_place_id, since: t.since, days,
        reason: `${t.device} で作業中のまま、${days}日動きがありません`,
      });
    }
    const untouched = (state, limit, reason) =>
      all(`${TASK_SELECT} WHERE t.state = ?`, state)
        .map((t) => ({ t, days: daysSince(t.updated_at) }))
        .filter(({ days }) => days >= limit)
        .map(({ t, days }) => ({ ...brief(t), updated_at: t.updated_at, days, reason: reason(t, days) }));
    return {
      now: new Date(nowMs).toISOString(),
      held: heldList.sort(byDays),
      ready: untouched('ready', readyDays, (_t, d) => `ready のまま${d}日触られていません`).sort(byDays),
      waiting: untouched('waiting', waitingDays, (t, d) => `${t.waiting_on} の「${t.waiting_for}」を待ったまま、${d}日動きがありません`).sort(byDays),
      // Put off until a day that has come: to look at again (resume, put off again, or drop).
      review: all(`${TASK_SELECT} WHERE t.state = 'deferred' AND t.defer_until IS NOT NULL`)
        .filter((t) => nowMs >= startOf(t.defer_until))
        .map((t) => ({ t, days: Math.floor((nowMs - startOf(t.defer_until)) / DAY_MS) }))
        .map(({ t, days }) => ({ ...brief(t), defer_until: t.defer_until, days, reason: days ? `見直す日(${t.defer_until.slice(0, 10)})を${days}日過ぎています` : '今日が見直す日です' }))
        .sort(byDays),
      // Open tasks past their due date (not a provisional one): to follow up.
      overdue: all(`${TASK_SELECT} WHERE t.state NOT IN ('done', 'discarded') AND t.due IS NOT NULL AND t.due_provisional = 0`)
        .filter((t) => nowMs > endOf(t.due))
        .map((t) => ({ t, days: Math.floor((nowMs - endOf(t.due)) / DAY_MS) + 1 }))
        .map(({ t, days }) => ({ ...brief(t), due: t.due, days, reason: `期日(${t.due.slice(0, 10)})を${days}日過ぎています` }))
        .sort(byDays),
    };
  }

  const deviceView = (r) => ({
    name: r.name,
    has_key: r.key_hash !== null && r.revoked_at === null,
    created_at: r.created_at,
    revoked_at: r.revoked_at,
    last_seen_at: r.last_seen_at,
    scope: parseScope(r.scope),
  });

  // Notes that a device called the server with its key or a login token. Written at most
  // once a minute per device, and not recorded: it is a sign of life, not a change. A busy
  // database is not worth failing a request over, so a failed write is ignored.
  const lastSeen = new Map();
  function markSeen(name) {
    const t = now();
    const ms = t.getTime();
    if (typeof name !== 'string' || ms - (lastSeen.get(name) ?? -Infinity) < SEEN_MS) return false;
    try {
      const out = db
        .prepare('UPDATE devices SET last_seen_at = ? WHERE name = ? AND (last_seen_at IS NULL OR last_seen_at <= ?)')
        .run(t.toISOString(), name, new Date(ms - SEEN_MS).toISOString());
      if (out.changes > 0) {
        lastSeen.set(name, ms);
        return true;
      }
      // Another connection may have written it lately: wait a minute from that time.
      const stored = one('SELECT last_seen_at FROM devices WHERE name = ?', name)?.last_seen_at;
      lastSeen.set(name, stored ? Date.parse(stored) : ms);
      return false;
    } catch {
      return false;
    }
  }

  // Registers a device without a key, or returns the one already there.
  function addDevice(name, opts) {
    const w = requireWriter(opts);
    checkDeviceName(name);
    const before = getDeviceRow(name);
    if (before) return deviceView(before);
    return transaction(() => {
      db.prepare('INSERT INTO devices (name, key_hash, created_at, revoked_at) VALUES (?, NULL, ?, NULL)').run(name, nowIso());
      record(w, 'device', name, 'create', { key: { before: null, after: 'none' } });
      return deviceView(getDeviceRow(name));
    });
  }

  // Issues a device's machine key, creating the device if needed. The key is returned here
  // once and never stored. A device that still has a usable key is refused: revoke it first.
  // Records say a key was issued, never the key or its hash.
  function issueKey(name, opts) {
    const w = requireWriter(opts);
    checkDeviceName(name);
    const before = getDeviceRow(name);
    if (before && before.key_hash !== null && before.revoked_at === null) {
      throw new LedgerError([`デバイス ${name} には使えるシークレットがもうあります。新しくするときは、先に取り消します(key revoke)`]);
    }
    const key = `wf_${randomBytes(32).toString('base64url')}`;
    const t = nowIso();
    return transaction(() => {
      if (before) {
        db.prepare('UPDATE devices SET key_hash = ?, revoked_at = NULL WHERE name = ?').run(hashKey(key), name);
        record(w, 'device', name, 'key', { key: { before: before.revoked_at ? 'revoked' : 'none', after: 'issued' } });
      } else {
        db.prepare('INSERT INTO devices (name, key_hash, created_at, revoked_at) VALUES (?, ?, ?, NULL)').run(name, hashKey(key), t);
        record(w, 'device', name, 'create', { key: { before: null, after: 'issued' } });
      }
      return { name, key };
    });
  }

  // Revokes a device: its key, and every OAuth token and open code bound to it, so its
  // logins end too. A device with only OAuth logins (no key) can be revoked as well. The
  // device stays (its records and places refer to it); a new key may be issued later, which
  // makes it usable again, but the revoked tokens stay revoked.
  function revokeKey(name, opts) {
    const w = requireWriter(opts);
    const before = getDeviceRow(name);
    if (!before) throw new LedgerError([`デバイス ${name} がありません`]);
    if (before.revoked_at !== null) throw new LedgerError([`デバイス ${name} はもう取り消されています`]);
    const t = nowIso();
    return transaction(() => {
      db.prepare('UPDATE devices SET key_hash = NULL, revoked_at = ? WHERE name = ?').run(t, name);
      const tokens = store.revokeDevice(name, t);
      record(w, 'device', name, 'revoke', { key: { before: before.key_hash === null ? 'none' : 'issued', after: 'revoked' }, oauth_tokens: tokens });
      return { name, revoked_at: t, oauth_tokens: tokens };
    });
  }

  // Sets or clears (scope null) what a device may see and write (scope.mjs). The device must
  // exist. The record keeps the scope as it was and as it is: it names profiles, not secrets.
  function setDeviceScope(name, scope, opts) {
    const w = requireWriter(opts);
    const before = getDeviceRow(name);
    if (!before) throw new LedgerError([`デバイス ${name} がありません`]);
    let text = null;
    if (scope !== null) {
      const out = normalizeScope(scope);
      if (out.problems) throw new LedgerError(out.problems);
      text = JSON.stringify(out.scope);
    }
    return transaction(() => {
      db.prepare('UPDATE devices SET scope = ? WHERE name = ?').run(text, name);
      record(w, 'device', name, 'scope', { scope: { before: parseScope(before.scope), after: parseScope(text) } });
      return deviceView(getDeviceRow(name));
    });
  }

  // What the device may see and write, or null for a device with no scope (or no row).
  function deviceScope(name) {
    return parseScope(getDeviceRow(name)?.scope ?? null);
  }

  function listDevices() {
    return all('SELECT * FROM devices ORDER BY name').map(deviceView);
  }

  // The device a key belongs to ({ name }), or null when the key is unknown or revoked.
  function deviceForKey(key) {
    if (typeof key !== 'string' || key === '') return null;
    const row = one('SELECT name FROM devices WHERE key_hash = ? AND revoked_at IS NULL', hashKey(key));
    return row ? { name: row.name } : null;
  }

  // OAuth storage (oauth.mjs). Writes from the command line or the consent page name who
  // wrote them, like every other write.
  const store = oauthStore({ db, one, all, transaction, record, now });
  const people = peopleStore({ db, one, all, transaction, record, now, LedgerError, requireWriter });
  // 元の会話への質問 (origin.mjs).
  const origin = originStore({ one, all, transaction, record, now, LedgerError, requireWriter, getTaskRow, deviceScope, getDeviceRow, addCheck });
  // The copies of GitHub's pull requests and issues (github.mjs).
  const github = githubStore({ db, one, all, transaction, now, LedgerError });
  // revokeDevice runs only inside revokeKey.
  const { revokeDevice: _revokeDevice, ...storeApi } = store;
  const oauth = {
    ...storeApi,
    approve: (id, device, opts) => store.approve(id, device, requireWriter({ ...opts, device })),
    revokeClient: (clientId, opts) => store.revokeClient(clientId, requireWriter(opts)),
  };

  // Replaces goals, tasks, blocks and places with a snapshot (docs/snapshot.md), in one
  // transaction with one record. Habits, devices, autonomy and records stay; bookings stay
  // unless their task is gone (dropped_bookings counts those deleted). A hold stays when
  // its task comes back open (and its place, if any, comes back); others are dropped. Rows that
  // cannot be stored are skipped; rows that break the rules are stored with `review`. A habit
  // whose goal is not in the snapshot loses that link. A bad envelope throws and changes nothing.
  function replaceFromSnapshot(doc, opts) {
    const w = requireWriter(opts);
    const envelope = checkEnvelope(doc);
    if (envelope.length) throw new LedgerError(envelope);
    const t = nowIso();
    return transaction(() => {
      // Habits may point at goals that are deleted and inserted again; check at commit.
      db.exec('PRAGMA defer_foreign_keys = ON');
      const reservedIds = new Set(all('SELECT id FROM habits').map((r) => r.id));
      const snap = prepareSnapshot(doc, { at: t, reservedIds });
      const oldHolds = all('SELECT * FROM holds ORDER BY task_id');
      for (const table of ['holds', 'blocks', 'tasks', 'goals', 'place_paths', 'places']) db.exec(`DELETE FROM ${table}`);
      for (const row of snap.places) insert('places', PLACE_COLUMNS, row);
      const insPath = db.prepare('INSERT INTO place_paths (place_id, device, path) VALUES (?, ?, ?)');
      for (const p of snap.paths) insPath.run(p.place_id, p.device, p.path);
      const stored = (row) => ({ ...row, review: row.review ? JSON.stringify(row.review) : null });
      for (const row of snap.goals) insert('goals', GOAL_COLUMNS, stored(row));
      for (const row of snap.tasks) insert('tasks', TASK_COLUMNS, stored(row));
      const insBlock = db.prepare('INSERT INTO blocks (before_id, after_id, created_at) VALUES (?, ?, ?)');
      for (const b of snap.blocks) insBlock.run(b.before_id, b.after_id, t);
      const detached = all(
        'SELECT id FROM habits WHERE goal_id IS NOT NULL AND goal_id NOT IN (SELECT id FROM goals) ORDER BY id',
      ).map((r) => r.id);
      const detach = db.prepare('UPDATE habits SET goal_id = NULL, updated_at = ? WHERE id = ?');
      for (const id of detached) detach.run(t, id);
      // Bookings of tasks that did not come back go; the record keeps them.
      const droppedBookings = all(
        'SELECT * FROM bookings WHERE task_id IS NOT NULL AND task_id NOT IN (SELECT id FROM tasks) ORDER BY starts_at, id',
      ).map((r) => ({ ...r }));
      const unbookStmt = db.prepare('DELETE FROM bookings WHERE id = ?');
      for (const b of droppedBookings) unbookStmt.run(b.id);
      // 下調べ of tasks that did not come back go too; the task's records keep them.
      const droppedPreps = Number(db.prepare('DELETE FROM preps WHERE task_id NOT IN (SELECT id FROM tasks)').run().changes);

      const openTasks = new Set(snap.tasks.filter((x) => !CLOSED_STATES.includes(x.state)).map((x) => x.id));
      const placeIds = new Set(snap.places.map((x) => x.id));
      const insHold = db.prepare('INSERT INTO holds (task_id, device, place_id, since) VALUES (?, ?, ?, ?)');
      const droppedHolds = [];
      for (const h of oldHolds) {
        if (openTasks.has(h.task_id) && (h.place_id === null || placeIds.has(h.place_id))) {
          insHold.run(h.task_id, h.device, h.place_id, h.since);
        } else {
          droppedHolds.push(h.task_id);
        }
      }

      const counts = { places: snap.places.length, goals: snap.goals.length, tasks: snap.tasks.length, blocks: snap.blocks.length };
      const changes = {
        taken_at: doc.taken_at ?? null,
        counts,
        flagged: snap.flagged.length,
        skipped: snap.skipped.length,
      };
      if (detached.length) changes.detached_habits = detached;
      if (droppedHolds.length) changes.dropped_holds = droppedHolds;
      if (droppedBookings.length) changes.dropped_bookings = droppedBookings;
      if (droppedPreps) changes.dropped_preps = droppedPreps;
      const source = typeof doc.source === 'string' && doc.source.trim() !== '' ? doc.source : 'snapshot';
      record(w, 'import', source, 'replace', changes);
      return {
        counts, flagged: snap.flagged, skipped: snap.skipped, detached_habits: detached, dropped_holds: droppedHolds,
        dropped_bookings: droppedBookings.length,
      };
    });
  }

  return {
    replaceFromSnapshot,
    createGoal,
    createTask,
    openBefore,
    update,
    setState,
    reopen,
    resume,
    link,
    unlink,
    start,
    release,
    held,
    expireHolds,
    workable,
    addCheck,
    getCheck,
    listChecks,
    checkCounts,
    decideCheck,
    checkNotices,
    deliveredChecks,
    unsuitedExamples,
    madeByGuest,
    createHabit,
    updateHabit,
    stopHabit,
    listHabits,
    createPlace,
    updatePlace,
    upsertPlace,
    placePath,
    placeFor,
    listPlaces,
    placeActivity,
    secretaryUnread,
    setAutonomy,
    getAutonomy,
    listAutonomy,
    recordAutonomyOutcome,
    setAutonomyByPerson,
    get,
    board,
    openBefore,
    // The ledger's clock, so tools that read it (timetable) see the same now as the ledger.
    now: () => now(),
    search,
    flow,
    stale,
    records,
    recordMark,
    recordsSince,
    bookingChangesSince,
    closedTasksSince,
    recordNote,
    recordKnowledge,
    writeReport,
    listReports,
    writePrep,
    preps,
    ratePrep,
    prepTask,
    prepsToday,
    prepCandidates,
    getThread,
    ensureThread,
    updateThread,
    openThread,
    threadCounts,
    markThreadRead,
    setReplyOptions,
    setReplyCalendar,
    addMessage,
    setMessageData,
    addAttachment,
    getAttachment,
    ask,
    openAsk,
    answerAsk,
    withdrawAsk,
    getMessage,
    listMessages,
    propose,
    answerProposal,
    listProposals,
    markProposalDone,
    withdrawProposals,
    profileUsage,
    renameProfile,
    blocks,
    getSettings,
    setSettings,
    addDevice,
    issueKey,
    revokeKey,
    listDevices,
    setDeviceScope,
    deviceScope,
    deviceForKey,
    markSeen,
    book,
    unbook,
    // One booking as stored, or null.
    getBooking: (id) => {
      const row = getBookingRow(id);
      return row ? { ...row } : null;
    },
    // The booking that has this pair of source and external_id, or null.
    bookingFor: (source, externalId) => {
      if (blank(source) || blank(externalId)) return null;
      const row = one('SELECT * FROM bookings WHERE source = ? AND external_id = ?', source, externalId);
      return row ? { ...row } : null;
    },
    schedule,
    activity,
    oauth,
    people,
    origin,
    github,
    // A flag of its own: DatabaseSync#isOpen is newer than the Node versions warifuri runs on.
    close: () => {
      if (!open) return;
      open = false;
      db.close();
    },
  };
}
