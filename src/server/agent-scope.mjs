// The MCP tools and the hooks' answers for an agent with a scope (src/ledger/scope.mjs, kind
// agent): it runs on the person's own machine and edits files there, but some profiles are kept
// from it. In its write_profiles it works as a device without a scope does: it registers places,
// holds tasks in them (no cloud_ok, no end to the hold), makes tasks with no goal, and the start
// gate and the end-of-work reminder answer it.
//
// What it may not see is not there, titles included: goals, tasks, places, people, knowledge,
// checks. While anything is hidden, what has no profile is left out too. The board says only
// how many it left out; search says nothing, since a count would answer guesses at a title. In
// the schedule the time of an unseen booking stays, without its title, so the day is not taken
// for free. Tools that speak of the whole ledger (settings, profiles, keys, reports, activity,
// stale, the timetable, merging or forgetting people) are not registered; the map of the home
// network is, when the scope has network: true.

import { seesProfile, writesProfile, hidesAny, AGENT_WRITE_TOOLS } from '../ledger/scope.mjs';
import { comparablePath } from '../ledger/paths.mjs';
import { guardedRegistrar, errorResult, notThere, profileOf, guestNotice, guestUnsuited, prepAllowed } from './scope.mjs';

export const AGENT_READ_TOOLS = [
  'board', 'get', 'search', 'flow', 'places', 'schedule', 'free_time', 'people', 'context', 'prep_candidates', 'workable', 'checks', 'for_me',
];

// What the hooks of an agent ask of /api. The rest stays refused, as for a guest.
export const AGENT_API = new Set(['GET /held', 'GET /brief', 'GET /news', 'GET /secretary', 'POST /origin/bind']);

const HIDDEN_BOOKING = '(見せていない予定)';
const HIDDEN_HABIT = '(見せていない習慣)';

const sees = (scope, x) => seesProfile(scope, x?.profile ?? null);

// The answer of /api/held. In a place it may not see it holds nothing, so the gate stops edits
// there; the place is not named.
export function agentHeld(scope, { place, task }) {
  const shown = task && sees(scope, task) ? task : null;
  if (!place) return { task: shown, place: null };
  if (!sees(scope, place)) return { task: null, place: { id: place.id, name: '(見せていない作業フォルダ)', profile: null } };
  return { task: shown, place: { id: place.id, name: place.name, profile: place.profile } };
}

// What the secretary is told a device may not see, or undefined when there is nothing.
export const agentUnseen = (scope) => (scope && hidesAny(scope) ? { hide: Object.keys(scope.hide), only: scope.profiles } : undefined);

// Why the scope may not write to this profile, or null when it may.
function profileRefusal(scope, profile) {
  if (writesProfile(scope, profile ?? null)) return null;
  if (!profile) return errorResult('プロフィールが分からないので、この鍵では書けません');
  return errorResult(sees(scope, { profile }) ? `プロフィール ${profile} は、この鍵では読むだけです` : `プロフィール ${profile} は、この鍵には見せていません`);
}

// The same for a goal, task or place by id. What it may not see answers as if it were not there.
function itemRefusal(ledger, scope, id, kinds, what) {
  const item = typeof id === 'string' ? ledger.get(id) : null;
  if (!item || !kinds.includes(item.kind) || !sees(scope, item)) return errorResult(`${id} という${what}はありません`);
  return profileRefusal(scope, item.profile);
}
const taskRefusal = (ledger, scope, id) => itemRefusal(ledger, scope, id, ['task'], 'タスク');
const goalRefusal = (ledger, scope, id) => itemRefusal(ledger, scope, id, ['goal'], 'ゴール');
const placeRefusal = (ledger, scope, id) => itemRefusal(ledger, scope, id, ['place'], '作業フォルダ');
const workRefusal = (ledger, scope, id) => itemRefusal(ledger, scope, id, ['goal', 'task'], 'ゴールやタスク');

// The place an id or a directory on the device names, or null (the tool itself then says why).
function placeOf(ledger, device, value) {
  const item = ledger.get(value);
  if (item?.kind === 'place') return item;
  return comparablePath(value) === null ? null : ledger.placeFor(device, value);
}

// The profile a call names, by profile or by place. { profile }, { refused } or, when the tool
// itself is to refuse it (no such place, a place with no profile), {}.
function namedProfile(ledger, scope, { place, profile }, device) {
  if (profile !== undefined) {
    return sees(scope, { profile }) ? { profile } : { refused: errorResult(`プロフィール ${profile} は、この鍵には見せていません`) };
  }
  if (place === undefined) return {};
  const found = placeOf(ledger, device, place);
  if (!found) return {};
  if (!sees(scope, found)) return { refused: errorResult('この作業フォルダは、この鍵には見せていません') };
  return { profile: found.profile ?? undefined };
}
const readNamed = (ledger, scope, args, device) => namedProfile(ledger, scope, args, device).refused ?? null;

// The name of a place it may not see is taken out of the holds, wherever they are in an answer.
function withoutPlaceNames(ledger, scope, value) {
  if (Array.isArray(value)) return value.map((v) => withoutPlaceNames(ledger, scope, v));
  if (value === null || typeof value !== 'object') return value;
  const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutPlaceNames(ledger, scope, v)]));
  if (typeof out.place_name === 'string' && out.place_id && !sees(scope, ledger.get(out.place_id))) out.place_name = null;
  return out;
}

const goalShown = (scope, g) => ({ ...g, ...(Array.isArray(g.tasks) ? { tasks: g.tasks.filter((t) => sees(scope, t)) } : {}) });

// A check is shown when the profile it was made with and its task's profile now both are. The
// checks of a task's conversation (origin) are the person's alone.
function shownChecks(ledger, scope, list) {
  return list.filter((c) => c.kind !== 'origin' && sees(scope, c) && (!c.task_id || sees(scope, ledger.get(c.task_id))));
}

function countChecks(list) {
  const byRepo = {};
  for (const c of list) {
    const m = /^https:\/\/github\.com\/([^/\s]+\/[^/\s#?]+)/.exec(c.url ?? '');
    if (m) byRepo[m[1]] = (byRepo[m[1]] ?? 0) + 1;
  }
  return { open: list.length, by_repo: byRepo };
}

const bookingSeen = (ledger, scope, b) => sees(scope, b) && (!b.task_id || seesProfile(scope, profileOf(ledger, b.task_id)));

const byTask = { before: (ledger, scope, args) => taskRefusal(ledger, scope, args.task_id) };
const byId = { before: (ledger, scope, args) => workRefusal(ledger, scope, args.id) };

const GUARDS = {
  board: {
    before: readNamed,
    after: (ledger, scope, out) => {
      const goals = out.goals.filter((g) => sees(scope, g)).map((g) => goalShown(scope, g));
      const unassigned = out.unassigned.filter((t) => sees(scope, t));
      const count = (gs, ts) => gs.reduce((n, g) => n + g.tasks.length, ts.length);
      const hidden = { goals: out.goals.length - goals.length, tasks: count(out.goals, out.unassigned) - count(goals, unassigned) };
      return { ...out, goals, unassigned, ...(hidesAny(scope) ? { hidden } : {}) };
    },
  },
  get: {
    after: (ledger, scope, item, args) => {
      if (!seesProfile(scope, item.kind === 'habit' ? profileOf(ledger, item.id) : (item.profile ?? null))) return notThere(args.id);
      return item.kind === 'goal' ? goalShown(scope, item) : item;
    },
  },
  // search is narrowed in the tool itself, before its limit; whose knowledge it reads, here.
  search: { before: (ledger, scope, args, device) => (args.in === 'knowledge' && args.all_profiles !== true ? readNamed(ledger, scope, args, device) : null) },
  flow: { before: (ledger, scope, args) => (sees(scope, ledger.get(args.goal_id)) ? null : errorResult(`${args.goal_id} というゴールはありません`)) },
  places: {
    before: readNamed,
    after: (ledger, scope, out) => ({ places: out.places.filter((p) => sees(scope, p)) }),
  },
  schedule: {
    after: (ledger, scope, out) => ({
      ...out,
      bookings: out.bookings.map((b) => (bookingSeen(ledger, scope, b) ? b : { title: HIDDEN_BOOKING, starts_at: b.starts_at, ends_at: b.ends_at, hidden: true })),
      ...(out.week ? { week: out.week.filter((w) => sees(scope, w)) } : {}),
    }),
  },
  free_time: {
    after: (ledger, scope, out) => {
      if (!hidesAny(scope)) return out;
      return {
        ...out,
        days: out.days.map((d) => ({
          ...d,
          habits_to_place: d.habits_to_place.map((h) => (seesProfile(scope, profileOf(ledger, h.habit_id)) ? h : { ...h, habit_id: null, title: HIDDEN_HABIT })),
          // Where the person is may come from an unseen booking's location.
          free: d.free.map(({ place: _place, ...f }) => f),
        })),
      };
    },
  },
  people: {
    before: readNamed,
    after: (ledger, scope, out) => {
      if (!Array.isArray(out.links)) return out;
      const seen = (l) => (l.kind === 'booking' ? bookingProfileSeen(ledger, scope, l.id) : sees(scope, ledger.get(l.id)));
      return { ...out, links: out.links.filter(seen) };
    },
  },
  context: { before: readNamed },
  prep_candidates: {
    before: readNamed,
    after: (ledger, scope, out) => ({
      ...out,
      candidates: out.candidates.filter((c) => prepAllowed(scope, c.profile)),
      feedback: { ...out.feedback, bad: out.feedback.bad.filter((b) => prepAllowed(scope, b.profile)) },
    }),
  },
  workable: {
    after: (ledger, scope, out) => ({
      ...out, tasks: out.tasks.filter((t) => writesProfile(scope, t.profile ?? null)), unsuited: guestUnsuited(scope, out.unsuited),
    }),
  },
  checks: {
    after: (ledger, scope, out) => {
      const { notice: _notice, ...rest } = out;
      const counts = countChecks(shownChecks(ledger, scope, ledger.listChecks()));
      const full = Object.entries(counts.by_repo).filter(([, n]) => n >= out.parallel_max).map(([r]) => r);
      return {
        ...rest, ...counts,
        ...(full.length ? { notice: `確認待ちが ${out.parallel_max} 件以上あるリポジトリでは、新しい並行作業を始めません: ${full.join(', ')}` } : {}),
        checks: shownChecks(ledger, scope, out.checks),
      };
    },
  },
  for_me: {
    after: (ledger, scope, out) => {
      const { notice: _notice, ...rest } = out;
      const workable = out.workable.filter((t) => writesProfile(scope, t.profile ?? null));
      const missed = out.missed.filter((id) => workable.some((t) => t.id === id));
      const items = shownChecks(ledger, scope, out.checks.items);
      return {
        ...rest, workable, missed,
        ...(missed.length ? { notice: `前回の見回りからある、取ってよいタスクに手が付いていません: ${missed.join(', ')}。取るか、取らない理由を本人に伝えてください` } : {}),
        checks: { ...countChecks(items), items },
        notices: out.notices.map((n) => guestNotice(ledger, scope, n)).filter(Boolean),
        unsuited: guestUnsuited(scope, out.unsuited),
      };
    },
  },

  place: {
    before: (ledger, scope, args) => {
      if (args.id !== undefined) {
        const refused = placeRefusal(ledger, scope, args.id);
        if (refused) return refused;
      } else if (!args.profile) {
        return errorResult(`この鍵では、作業フォルダに profile を付けて登録します(書けるのは ${scope.write_profiles.join('、')})`);
      }
      return args.profile === undefined ? null : profileRefusal(scope, args.profile);
    },
  },
  start: {
    before: (ledger, scope, args, device) => {
      const refused = taskRefusal(ledger, scope, args.task_id);
      if (refused) return refused;
      const place = placeOf(ledger, device, args.place);
      if (!place) return null;
      if (!sees(scope, place)) return errorResult('この作業フォルダは、この鍵には見せていません');
      const wrong = profileRefusal(scope, place.profile);
      if (wrong) return wrong;
      const held = ledger.held({ device, placeId: place.id });
      return held && !sees(scope, held) ? errorResult('この作業フォルダでは、この鍵に見せていないタスクを持ったままです。ユーザーに、別のデバイスから手放してもらってください') : null;
    },
  },
  release: byTask,
  prep: byTask,
  rate_prep: {
    before: (ledger, scope, args) => {
      if (args.task_id !== undefined) return taskRefusal(ledger, scope, args.task_id);
      if (args.prep_id === undefined) return null;
      return taskRefusal(ledger, scope, ledger.prepTask(args.prep_id)) ? errorResult(`書ける下調べに ${args.prep_id} はありません`) : null;
    },
  },
  close: byId,
  defer: byId,
  wait: byId,
  resume: byId,
  reopen: byId,
  create_task: {
    before: (ledger, scope, args) => {
      if (args.goal_id === undefined && args.place_id === undefined) {
        return errorResult('この鍵では、ゴールのないタスクに place_id(作業フォルダの id。places で分かります)を渡します。どちらもないと、どのプロフィールのタスクか分かりません');
      }
      const refused = (args.goal_id === undefined ? null : goalRefusal(ledger, scope, args.goal_id))
        ?? (args.place_id === undefined ? null : placeRefusal(ledger, scope, args.place_id));
      if (refused) return refused;
      const unseen = (args.after ?? []).find((id) => !sees(scope, ledger.get(id)));
      return unseen === undefined ? null : errorResult(`先にやるタスク ${unseen} がありません`);
    },
  },
  update: {
    before: (ledger, scope, args) => {
      const refused = workRefusal(ledger, scope, args.id)
        ?? (args.goal_id ? goalRefusal(ledger, scope, args.goal_id) : null)
        ?? (args.place_id ? placeRefusal(ledger, scope, args.place_id) : null);
      if (refused) return refused;
      // Where it would belong after the change must still be a profile it may write.
      const item = ledger.get(args.id);
      if (item.kind === 'goal') return args.profile === undefined ? null : profileRefusal(scope, args.profile);
      const goal = args.goal_id === undefined ? item.goal_id : args.goal_id;
      const place = args.place_id === undefined ? item.place_id : args.place_id;
      return profileRefusal(scope, ledger.get(goal ?? place ?? '')?.profile);
    },
  },
  note: {
    before: (ledger, scope, args, device) => {
      const { refused, profile } = namedProfile(ledger, scope, args, device);
      return refused ?? (profile === undefined ? null : profileRefusal(scope, profile));
    },
  },
  add_check: {
    before: (ledger, scope, args) => (args.task_id !== undefined ? taskRefusal(ledger, scope, args.task_id) : profileRefusal(scope, args.profile)),
  },
  ask_secretary: { before: (ledger, scope, args) => (args.task_id === undefined ? null : taskRefusal(ledger, scope, args.task_id)) },
};

function bookingProfileSeen(ledger, scope, id) {
  const b = ledger.getBooking(id);
  return Boolean(b) && seesProfile(scope, profileOf(ledger, b.task_id ?? b.habit_id));
}

// Every tool's answer also passes withoutPlaceNames, but for the two that name no place and
// answer in their own form (a list, a chart).
const PLAIN = new Set(['search', 'flow']);
const guards = Object.fromEntries([...AGENT_READ_TOOLS, ...AGENT_WRITE_TOOLS].map((name) => {
  const g = GUARDS[name] ?? {};
  if (PLAIN.has(name)) return [name, g];
  return [name, {
    before: g.before,
    after: (ledger, scope, out, args, device) => {
      const shaped = g.after ? g.after(ledger, scope, out, args, device) : out;
      return shaped?.isError ? shaped : withoutPlaceNames(ledger, scope, shaped);
    },
  }];
}));

export const agentRegistrar = (server, ledger, scope, device) =>
  guardedRegistrar(server, ledger, scope, device, [...AGENT_READ_TOOLS, ...AGENT_WRITE_TOOLS, ...(scope.network ? ['network'] : [])], guards);
