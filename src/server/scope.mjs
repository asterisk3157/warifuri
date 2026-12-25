// The MCP tools as a device with a scope (src/ledger/scope.mjs) sees them: a guest, such as an
// AI that runs in someone else's cloud. Only the read tools of GUEST_READ_TOOLS and the write
// tools its scope allows are registered; the others are not in its list of tools at all.
// Each registered tool is wrapped: before, the arguments are checked (a guest names a profile,
// never a place, since it has no directories); after, what it may not see is taken out of the
// answer. A goal, task, habit or place of a profile it may not see answers as if it were not
// there. 下調べ (prep) is written, and offered by prep_candidates, only for tasks of a profile it
// sees in full (details not hidden); with write_profiles set, only for tasks of those profiles.
// A guest holds (start), lets go of (release) and closes (close) only tasks of its
// write_profiles marked cloud_ok, with no place and for a while (the hold ends by itself), and
// closes only what it holds. workable shows it only what it may take. It asks a task's
// conversation (ask_origin) only about a task of its write_profiles, and never sees the checks of
// those questions: an answer reaches it in for_me only once the person said OK.

import { seesProfile, hides, writesProfile, isAgentScope, hidesAny } from '../ledger/scope.mjs';

export const GUEST_CHECKS_PER_DAY = 10;
// The kinds a guest adds itself (closed and outside are written by warifuri).
const ADDABLE = ['pr', 'deploy', 'draft', 'other'];

export const GUEST_READ_TOOLS = ['board', 'get', 'search', 'flow', 'schedule', 'free_time', 'timetable', 'people', 'context', 'prep_candidates', 'workable', 'checks', 'for_me'];

// Whether the scope may write 下調べ to (and be offered) a task of this profile. With
// write_profiles set, as writesProfile says; otherwise a profile it sees, with the details not
// hidden, and a task with no profile always may.
export const prepAllowed = (scope, profile) =>
  Array.isArray(scope.write_profiles) ? writesProfile(scope, profile ?? null) : seesProfile(scope, profile) && !hides(scope, profile ?? null, 'details');

// Why the scope may not hold or close the task, or null when it may. verb: 持てません, etc.
function writeRefusal(ledger, scope, taskId, verb) {
  const task = typeof taskId === 'string' ? ledger.get(taskId) : null;
  if (task?.kind !== 'task' || !seesProfile(scope, task.profile ?? null)) return errorResult(`${taskId} というタスクはありません`);
  if (!Array.isArray(scope.write_profiles)) {
    return errorResult(`この鍵では、タスクを${verb}。書いてよいプロフィール(write_profiles)が決まっていません`);
  }
  if (!task.profile) return errorResult(`プロフィールの付いていないタスクは、仕事かどうかが分からないので、この鍵では${verb}`);
  if (!writesProfile(scope, task.profile)) return errorResult(`プロフィール ${task.profile} のタスクは、この鍵では${verb}`);
  return null;
}

// Why the device may not let go of or close the task: it must be the one holding it.
function holdRefusal(ledger, device, taskId) {
  const hold = ledger.get(taskId)?.hold ?? null;
  if (!hold || hold.device !== device) return errorResult(`タスク ${taskId} は、この鍵では持っていません。先に start で持ちます`);
  return null;
}

// What is kept of a goal or task whose profile hides its details.
const TASK_KEEP = ['id', 'kind', 'title', 'state', 'due', 'due_provisional', 'goal_id', 'profile', 'mode', 'created_at', 'updated_at', 'closed_at', 'open_before', 'actionable'];
const GOAL_KEEP = ['id', 'kind', 'title', 'state', 'due', 'due_provisional', 'profile', 'mode', 'created_at', 'updated_at', 'closed_at'];
const HABIT_KEEP = ['id', 'kind', 'title', 'rule', 'duration_min', 'active', 'goal_id', 'created_at', 'updated_at'];
// What is kept of a booking: its title and time. location only when the details are shown.
const BOOKING_KEEP = ['id', 'kind', 'title', 'starts_at', 'ends_at', 'task_id', 'habit_id', 'task', 'habit', 'goal', 'profile'];

const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => k in obj).map((k) => [k, obj[k]]));

export const errorResult = (message) => ({ content: [{ type: 'text', text: message }], isError: true });
const asResult = (value, text = value) => ({ content: [{ type: 'text', text: JSON.stringify(text, null, 2) }], structuredContent: value });

export const notThere = (id) => errorResult(`${id} というゴール・タスク・習慣・作業フォルダはありません`);

// The profile a goal, task, habit or place belongs to, or null (also when there is no such item).
export function profileOf(ledger, id) {
  const item = id ? ledger.get(id) : null;
  if (!item) return null;
  if (item.kind === 'habit') return item.goal_id ? (ledger.get(item.goal_id)?.profile ?? null) : null;
  return item.profile ?? null;
}

const slimTask = (t) => ({ ...pick(t, TASK_KEEP), details_hidden: true });
const slimGoal = (g) => ({
  ...pick(g, GOAL_KEEP),
  ...(Array.isArray(g.tasks) ? { tasks: g.tasks.map(slimTask) } : {}),
  details_hidden: true,
});

// A task as the scope shows it: null when its profile is not seen.
const showTask = (scope, t) => {
  if (!seesProfile(scope, t.profile)) return null;
  return hides(scope, t.profile, 'details') ? slimTask(t) : t;
};

// The guest names a profile it may see; a place is refused, since it has no directories.
function needProfile(scope, { place, profile }, tool, what) {
  if (place !== undefined) return errorResult(`この鍵では place を使えません。${tool} には profile を渡します`);
  if (profile === undefined) return what ? errorResult(`${tool} には profile を渡します`) : null;
  if (!seesProfile(scope, profile)) return errorResult(`プロフィール ${profile} は、この鍵には見せていません`);
  if (what && hides(scope, profile, what)) {
    const words = { people: '人', knowledge: 'ナレッジ' }[what];
    return errorResult(`プロフィール ${profile} の${words}は、この鍵には見せていません`);
  }
  return null;
}

// Why the scope may not write to this profile (a goal's or a check's), or null when it may.
function profileRefusal(scope, profile, verb) {
  if (!Array.isArray(scope.write_profiles)) return errorResult(`この鍵では${verb}。書いてよいプロフィール(write_profiles)が決まっていません`);
  if (!profile) return errorResult(`プロフィールが分からないので、この鍵では${verb}`);
  if (!writesProfile(scope, profile)) return errorResult(`プロフィール ${profile} には、この鍵では${verb}`);
  return null;
}

// A notice of the secretary (for_me) as a guest may see it, or null when it may see none of it.
// A deadline or a close names only the tasks of profiles the guest sees in full (details not
// hidden: the work an AI outside is not to take on), and its text is made
// again from them. A birthday goes only when the guest sees each person's people. The secretary's
// own words (a question, the morning report, a replan, an alert, a failure) may speak of any
// profile, so a guest that has anything hidden gets only that there is one, to read on the screen.
export function guestNotice(ledger, scope, n) {
  if (n.kind === 'deadline' || n.kind === 'auto_closed') {
    const tasks = (n.tasks ?? []).map((id) => ledger.get(id)).filter((t) => t?.kind === 'task' && seesProfile(scope, t.profile ?? null) && !hides(scope, t.profile ?? null, 'details'));
    if (!tasks.length) return null;
    const head = n.kind === 'deadline' ? '締切が近く、まだ終わっていないタスクがあります。' : '秘書が、終わったとみなしてタスクを閉じました。';
    const lines = tasks.map((t) => `- ${t.title}${n.kind === 'deadline' && t.due ? `(締切 ${String(t.due).slice(0, 10)})` : ''}`);
    return { ...n, tasks: tasks.map((t) => t.id), text: [head, ...lines].join('\n') };
  }
  if (n.kind === 'birthday') {
    const seen = (n.people ?? []).every((id) => {
      const profiles = ledger.people.get(id, { all: true })?.profiles ?? [];
      return profiles.length > 0 && profiles.every((p) => seesProfile(scope, p) && !hides(scope, p, 'people'));
    });
    return seen ? n : null;
  }
  const hiding = isAgentScope(scope) ? hidesAny(scope) : Object.values(scope.hide ?? {}).some((items) => items.length);
  if (!hiding) return n;
  const what = { ask: '秘書から質問', morning: '秘書の朝の報告', replan: '秘書が計画を組み直した知らせ', failure: '秘書が動けなかった知らせ', alert: '秘書からの知らせ' }[n.kind] ?? '秘書からの知らせ';
  return { id: n.id, kind: n.kind, at: n.at, urgent: n.urgent, text: `${what}があります。中身は秘書の画面で見てください(伏せたプロフィールの話が入りうるので、ここには載せません)。`, details_hidden: true };
}

// The tasks the person said were not work for an AI outside, as a guest may see them: only of
// its write_profiles.
export const guestUnsuited = (scope, list) => (list ?? []).filter((u) => writesProfile(scope, u.profile ?? null));

const GUARDS = {
  checks: {
    after: (ledger, scope, out) => {
      // A check of a task's conversation (origin) is the person's alone: the answer in it has
      // not been said OK yet, and a question that could not be answered may say why.
      const checks = out.checks
        .filter((c) => c.kind !== 'origin' && seesProfile(scope, c.profile ?? null))
        .map((c) => (hides(scope, c.profile ?? null, 'details') ? { ...pick(c, ['id', 'kind', 'title', 'task_id', 'profile', 'state', 'created_at', 'decided_at']), details_hidden: true } : c));
      return { ...out, checks };
    },
  },
  create_task: {
    before: (ledger, scope, args) => {
      if (args.no_handoff !== undefined) return errorResult('この鍵では、引き継ぎ不要の印(no_handoff)を付けられません');
      if (args.place_id !== undefined) return errorResult('この鍵では place_id を使えません。ゴール(goal_id)の下に作ります');
      if (args.goal_id === undefined) return errorResult('この鍵では、タスクをゴール(goal_id)の下に作ります。プロフィールが分からないタスクは作れません');
      const goal = ledger.get(args.goal_id);
      if (goal?.kind !== 'goal' || !seesProfile(scope, goal.profile ?? null)) return errorResult(`${args.goal_id} というゴールはありません`);
      return profileRefusal(scope, goal.profile, 'タスクを作れません');
    },
  },
  add_check: {
    before: (ledger, scope, args, device) => {
      // A guest's checks are told to the person's conversations; a day's are limited, so it cannot fill them.
      const today = ledger.listChecks().concat(ledger.listChecks({ state: 'decided', limit: 500 }))
        .filter((c) => c.device === device && ADDABLE.includes(c.kind) && Date.parse(c.created_at) > ledger.now().getTime() - 86_400_000).length;
      if (today >= GUEST_CHECKS_PER_DAY) return errorResult(`この鍵で確認待ちに足せるのは、1日 ${GUEST_CHECKS_PER_DAY} 件までです`);
      if (args.task_id !== undefined) return writeRefusal(ledger, scope, args.task_id, '確認待ちに足せません');
      return profileRefusal(scope, args.profile, '確認待ちに足せません');
    },
  },
  workable: {
    after: (ledger, scope, out, args, device) => {
      if (!Array.isArray(scope.write_profiles)) {
        return { ...out, tasks: [], notice: 'この鍵には、書いてよいプロフィール(write_profiles)が決まっていないので、取ってよい仕事はありません' };
      }
      // Where each task's 引き継ぎ書 stands for this key (ready, waiting, stopped, no_origin, ...).
      const tasks = out.tasks.filter((t) => writesProfile(scope, t.profile ?? null))
        .map((t) => ({ ...t, handoff: device ? ledger.origin.handoffFor(t.id, device).state : null }));
      return { ...out, tasks, unsuited: guestUnsuited(scope, out.unsuited) };
    },
  },
  for_me: {
    after: (ledger, scope, out, args, device) => {
      // The tasks, the missed ones and the checks are narrowed as workable and checks narrow
      // them; the notice is made again from what is left, so it names no task the key may not see.
      // A task that waits for its 引き継ぎ書, or cannot have one, is not missed.
      const narrowed = GUARDS.workable.after(ledger, scope, { tasks: out.workable }, {}, device);
      const ids = new Set(narrowed.tasks.filter((t) => ['ready', 'none', 'not_needed', null].includes(t.handoff)).map((t) => t.id));
      const missed = out.missed.filter((id) => ids.has(id));
      const handoffReady = narrowed.tasks.filter((t) => t.handoff === 'ready').map((t) => t.id);
      const checks = GUARDS.checks.after(ledger, scope, { checks: out.checks.items }).checks;
      const notices = (out.notices ?? []).map((n) => guestNotice(ledger, scope, n)).filter(Boolean);
      const { notice: _dropped, ...rest } = out;
      const notice = narrowed.notice ?? (missed.length ? `前回の見回りからある、取ってよいタスクに手が付いていません: ${missed.join(', ')}。取るか、取らない理由を本人に伝えてください` : undefined);
      // The checks' counts are of all profiles; a key that does not see them all gets the count of what it sees.
      return { ...rest, workable: narrowed.tasks, missed, handoff_ready: handoffReady, checks: { open: checks.length, by_repo: {}, items: checks }, notices, unsuited: guestUnsuited(scope, out.unsuited), ...(notice ? { notice } : {}) };
    },
  },
  start: {
    before: (ledger, scope, args, device) => {
      if (args.place !== undefined) return errorResult('この鍵では place を使えません。start には task_id だけを渡します');
      const refused = writeRefusal(ledger, scope, args.task_id, '持てません');
      if (refused) return refused;
      const task = ledger.get(args.task_id);
      if (!task.cloud_ok) return errorResult(`タスク ${args.task_id} には「クラウドでできる」の印がないので、この鍵では持てません`);
      if (task.mode !== 'ai_worker') return errorResult(`タスク ${args.task_id} は AI だけで終わるタスク(mode: ai_worker)ではないので、この鍵では持てません`);
      // What start itself refuses is left to it, so no 引き継ぎ書 is asked for a task the key
      // could not hold anyway (closed, from outside and not looked at, or another one held).
      if (['done', 'discarded'].includes(task.state) || task.unverified) return null;
      const held = ledger.held({ device });
      if (held && held.id !== task.id) return null;
      // 原則26: an AI outside works from the task's 引き継ぎ書, asked for here when there is none.
      const gate = ledger.origin.handoffGate(task.id, { actor: 'device-key', device });
      return gate.ok ? null : errorResult(gate.text);
    },
    after: (ledger, scope, out, args, device) => {
      const h = ledger.origin.handoffFor(out.id, device);
      return {
        ...out,
        handoff: h.state === 'ready' ? { id: h.id, text: h.text, at: h.at } : null,
        handoff_notice: h.state === 'ready'
          ? '引き継ぎ書(handoff.text)を読んでから作業します。「まだ決めていないこと」は自分で決めません。要るなら ask_origin で聞くか、決めずに止めて本人に伝えます。'
          : '引き継ぎ不要のタスクです。本文と完了の条件だけで作業し、自分で決めたことは close の assumed に書きます。',
      };
    },
  },
  ask_origin: {
    before: (ledger, scope, args) => writeRefusal(ledger, scope, args.task_id, '元の会話に聞けません'),
  },
  release: {
    before: (ledger, scope, args, device) =>
      writeRefusal(ledger, scope, args.task_id, '手放せません') ?? holdRefusal(ledger, device, args.task_id),
  },
  close: {
    before: (ledger, scope, args, device) =>
      writeRefusal(ledger, scope, args.id, '閉じられません') ?? holdRefusal(ledger, device, args.id),
  },
  board: {
    before: (ledger, scope, args) => needProfile(scope, args, 'board'),
    after: (ledger, scope, out) => ({
      ...out,
      goals: out.goals
        .filter((g) => seesProfile(scope, g.profile))
        .map((g) => (hides(scope, g.profile, 'details') ? slimGoal(g) : g)),
      unassigned: out.unassigned.map((t) => showTask(scope, t)).filter(Boolean),
    }),
  },
  get: {
    after: (ledger, scope, item, args) => {
      const profile = item.kind === 'habit' ? profileOf(ledger, item.id) : (item.profile ?? null);
      if (!seesProfile(scope, profile)) return notThere(args.id);
      if (!hides(scope, profile, 'details')) return item;
      if (item.kind === 'goal') return slimGoal(item);
      if (item.kind === 'task') return slimTask(item);
      if (item.kind === 'habit') return { ...pick(item, HABIT_KEEP), details_hidden: true };
      return notThere(args.id);
    },
  },
  search: {
    // With all_profiles, the tool itself leaves out the knowledge that is hidden.
    before: (ledger, scope, args) => (args.in === 'knowledge' && args.all_profiles !== true ? needProfile(scope, args, 'search', 'knowledge') : null),
    after: (ledger, scope, out, args) => {
      if (args.in === 'knowledge') return out;
      const results = out.results.filter((r) => seesProfile(scope, profileOf(ledger, r.id)));
      return { value: { results }, text: results };
    },
  },
  flow: {
    before: (ledger, scope, args) => {
      const goal = ledger.get(args.goal_id);
      return goal?.kind === 'goal' && !seesProfile(scope, goal.profile) ? errorResult(`${args.goal_id} というゴールはありません`) : null;
    },
  },
  schedule: {
    after: (ledger, scope, out) => ({
      ...out,
      bookings: out.bookings
        .filter((b) => seesProfile(scope, b.profile))
        .map((b) => ({
          ...pick(b, BOOKING_KEEP),
          ...(hides(scope, b.profile, 'details') ? {} : { location: b.location ?? null }),
        })),
    }),
  },
  timetable: {
    after: (ledger, scope, out) => {
      const seen = (taskId) => !taskId || seesProfile(scope, profileOf(ledger, taskId));
      return {
        ...out,
        blocks: out.blocks.filter((b) => seesProfile(scope, b.profile ?? null) && seen(b.task_id)),
        changes: (out.changes ?? []).filter((c) => seen(c.task_id)),
        left: (out.left ?? []).filter((l) => seen(l.task_id)),
      };
    },
  },
  people: {
    before: (ledger, scope, args) => needProfile(scope, args, 'people', 'people'),
  },
  context: {
    before: (ledger, scope, args) => needProfile(scope, args, 'context', 'knowledge'),
    after: (ledger, scope, out, args) => {
      if (!hides(scope, args.profile, 'people') || !('people' in out)) return out;
      const { people: _people, ...rest } = out;
      return { ...rest, people: null, people_hidden: true };
    },
  },
  prep: {
    before: (ledger, scope, args) => {
      const task = typeof args.task_id === 'string' ? ledger.get(args.task_id) : null;
      if (task?.kind !== 'task' || !seesProfile(scope, task.profile)) return errorResult(`${args.task_id} というタスクはありません`);
      if (!prepAllowed(scope, task.profile)) return errorResult(`プロフィール ${task.profile} のタスクには、この鍵からは下調べを書けません`);
      return null;
    },
  },
  prep_candidates: {
    before: (ledger, scope, args) => needProfile(scope, args, 'prep_candidates'),
    after: (ledger, scope, out) => ({
      ...out,
      candidates: out.candidates.filter((c) => prepAllowed(scope, c.profile)),
      feedback: { ...out.feedback, bad: out.feedback.bad.filter((b) => prepAllowed(scope, b.profile)) },
    }),
  },
  note: {
    before: (ledger, scope, args) => {
      if (args.place !== undefined) return errorResult('この鍵では place を使えません。note には profile を渡します');
      if (args.profile === undefined) return errorResult('note には profile を渡します');
      if (!seesProfile(scope, args.profile) || (scope.hide[args.profile] ?? []).length > 0) {
        return errorResult(`プロフィール ${args.profile} には、この鍵からは書けません`);
      }
      return null;
    },
  },
};

// Stands in for the McpServer while the tools are registered: what registerTool is given for
// a tool out of the scope is dropped, and the rest is registered wrapped.
export const scopedRegistrar = (server, ledger, scope, device = null) =>
  guardedRegistrar(server, ledger, scope, device, [...GUEST_READ_TOOLS, ...scope.write], GUARDS);

// The same with the tools and the guards given (agent-scope.mjs has its own).
export function guardedRegistrar(server, ledger, scope, device, tools, guards) {
  const allowed = new Set(tools);
  return {
    registerTool(name, config, handler) {
      if (!allowed.has(name)) return null;
      const guard = guards[name] ?? {};
      return server.registerTool(name, config, async (args, extra) => {
        const refused = guard.before?.(ledger, scope, args ?? {}, device);
        if (refused) return refused;
        const out = await handler(args, extra);
        if (out?.isError || !guard.after || !out?.structuredContent) return out;
        const shaped = guard.after(ledger, scope, out.structuredContent, args ?? {}, device);
        if (shaped?.isError) return shaped;
        if (shaped && 'value' in shaped && 'text' in shaped) return asResult(shaped.value, shaped.text);
        return asResult(shaped);
      });
    },
  };
}
