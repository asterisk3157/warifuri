// Tests for the timetable draft (src/ledger/timetable.mjs) and the timetable tool: which tasks
// are drafted, the order by due date, the bands of the week type, block lengths, one block a
// task a day, the daily cap, and the period's limit. The server's local time is Asia/Tokyo.

process.env.TZ = 'Asia/Tokyo';

import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ESTIMATE_MIN, URGENT_DAYS, planTimetable, timetableFor } from '../src/ledger/timetable.mjs';
import { LIMIT_DEFAULTS, writeSettings } from '../src/ledger/settings.mjs';
import { openLedger } from '../src/ledger/ledger.mjs';
import { AUTONOMY_KINDS } from '../src/ledger/rules.mjs';

const ACTOR = { actor: 'human' };
const at = (hm, date = '2026-11-02') => `${date}T${hm}:00+09:00`;
const utc = (hm, date = '2026-11-02') => new Date(at(hm, date)).toISOString();
const task = (id, minutes, extra = {}) => ({ task_id: id, title: id, goal: null, profile: null, due: null, human_led: false, remaining_min: minutes, ...extra });
const oneDay = (free, extra = {}) => [{ date: '2026-11-02', budget_min: 480, free: free.map(([s, e]) => ({ starts_at: at(s), ends_at: at(e) })), habits_to_place: [], booked_task_ids: [], ...extra }];
const spans = (blocks) => blocks.map((b) => [b.task_id ?? b.habit_id, b.starts_at, b.ends_at]);

test('blocks follow the order given, one per task a day, from block_min to block_max minutes', () => {
  const { blocks, left } = planTimetable({
    days: oneDay([['09:00', '17:00']]),
    tasks: [task('a', 300), task('b', 20), task('c', 90)],
    limits: LIMIT_DEFAULTS,
  });
  assert.deepEqual(spans(blocks), [
    ['a', utc('09:00'), utc('11:00')], // cut at block_max_minutes
    ['b', utc('11:00'), utc('11:30')], // raised to block_min_minutes
    ['c', utc('11:30'), utc('13:00')],
  ]);
  assert.deepEqual(left, []);
});

test('a band with a profile takes only that profile and is filled first; the rest takes any', () => {
  const { blocks } = planTimetable({
    days: oneDay([['09:00', '18:00']]),
    bands: [{ starts_at: at('13:00'), ends_at: at('18:00'), profile: 'research' }],
    tasks: [task('club', 60, { profile: 'club' }), task('paper', 120, { profile: 'research' })],
    limits: LIMIT_DEFAULTS,
  });
  assert.deepEqual(spans(blocks), [['club', utc('09:00'), utc('10:00')], ['paper', utc('13:00'), utc('15:00')]]);
});

test('the daily cap, the tasks already booked that day, and short pieces leave tasks out', () => {
  const { blocks, left } = planTimetable({
    days: oneDay([['09:00', '09:20'], ['10:00', '17:00']], { budget_min: 90, booked_task_ids: ['b'] }),
    tasks: [task('a', 60), task('b', 60), task('c', 60)],
    limits: LIMIT_DEFAULTS,
  });
  // 09:00-09:20 is shorter than block_min_minutes; the last 30 minutes of the cap go to c.
  assert.deepEqual(spans(blocks), [['a', utc('10:00'), utc('11:00')], ['c', utc('11:00'), utc('11:30')]]);
  assert.deepEqual(left.map((l) => [l.task_id, l.left_min, l.reason]), [['b', 60, '空きに入らなかった']]);
});

test('habits to place come as habit blocks', () => {
  const { blocks } = planTimetable({
    days: oneDay([], { habits_to_place: [{ habit_id: 'h1', title: 'Walk', duration_min: 30, starts_at: utc('09:00'), ends_at: utc('09:30') }, { habit_id: 'h2', title: 'Run', duration_min: 30, starts_at: null, ends_at: null }] }),
    tasks: [],
    limits: LIMIT_DEFAULTS,
  });
  assert.deepEqual(blocks, [{ kind: 'habit', habit_id: 'h1', title: 'Walk', starts_at: utc('09:00'), ends_at: utc('09:30'), minutes: 30 }]);
});

function ledgerWithTasks() {
  // Now: Sunday 2026-11-01 22:00 in Tokyo; tomorrow is Monday 2026-11-02.
  const L = openLedger(':memory:', { now: () => new Date(at('22:00', '2026-11-01')) });
  const human = { mode: 'human', done_when: 'done' };
  const late = L.createGoal({ title: 'Late goal', mode: 'human', outcome: 'o', due: '2026-12-20' }, ACTOR);
  const soon = L.createGoal({ title: 'Soon goal', mode: 'human', outcome: 'o', due: '2026-11-10', profile: 'research', human_led: true }, ACTOR);
  const lateTask = L.createTask({ title: 'Late work', ...human, estimate_min: 60, goal_id: late.id }, ACTOR);
  const first = L.createTask({ title: 'First step', ...human, estimate_min: 240, goal_id: soon.id, after: [] }, ACTOR);
  const second = L.createTask({ title: 'Second step', ...human, estimate_min: 60, goal_id: soon.id, after: [first.id] }, ACTOR);
  const ai = L.createTask({ title: 'AI work', mode: 'ai_worker', estimate_min: 60 }, ACTOR);
  const guess = L.createTask({ title: 'No estimate', ...human }, ACTOR);
  const booked = L.createTask({ title: 'Booked already', ...human, estimate_min: 60 }, ACTOR);
  L.book({ kind: 'task', task_id: booked.id, starts_at: at('10:00', '2026-11-05'), ends_at: at('11:00', '2026-11-05') }, ACTOR);
  // An hour of First step is booked on Wednesday: three hours are left.
  L.book({ kind: 'task', task_id: first.id, starts_at: at('10:00', '2026-11-04'), ends_at: at('11:00', '2026-11-04') }, ACTOR);
  return { L, ids: { lateTask: lateTask.id, first: first.id, second: second.id, ai: ai.id, guess: guess.id, booked: booked.id } };
}

test('on the ledger: tomorrow by default, drafted tasks by due date, a lab band, and what is left', () => {
  const { L, ids } = ledgerWithTasks();
  writeSettings(L, { week: { slots: [{ days: ['月'], start: '13:00', end: '18:00', place: '研究室', profile: 'research' }] } }, {}, ACTOR);
  L.book({ kind: 'fixed', title: 'Class', starts_at: at('09:00'), ends_at: at('10:30') }, ACTOR);
  const out = timetableFor(L);
  assert.equal(out.from, utc('00:00'));
  assert.equal(out.to, utc('00:00', '2026-11-03'));
  assert.deepEqual(spans(out.blocks), [
    [ids.lateTask, utc('10:30'), utc('11:30')],
    [ids.guess, utc('11:30'), utc('13:00')],
    [ids.first, utc('13:00'), utc('15:00')],
  ]);
  const first = out.blocks.find((b) => b.task_id === ids.first);
  assert.equal(first.due, '2026-11-10');
  assert.equal(first.human_led, true);
  assert.equal(first.profile, 'research');
  assert.equal(first.goal.title, 'Soon goal');
  assert.equal(first.estimated, undefined);
  assert.equal(out.blocks.find((b) => b.task_id === ids.guess).estimated, true);
  // Second step waits for First step; AI work takes no person's time; Booked already is booked.
  const named = [...out.blocks.map((b) => b.task_id), ...out.left.map((l) => l.task_id)];
  for (const id of [ids.second, ids.ai, ids.booked]) assert.equal(named.includes(id), false);
  assert.deepEqual(out.left, []);
  L.close();
});

test('on the ledger: a task with no estimate gets a 120-minute block marked estimated', () => {
  const L = openLedger(':memory:', { now: () => new Date(at('22:00', '2026-11-01')) });
  const human = { mode: 'human', done_when: 'done' };
  const full = L.createTask({ title: 'No estimate', ...human, priority: 1 }, ACTOR);
  const partly = L.createTask({ title: 'Partly booked', ...human, priority: 2 }, ACTOR);
  L.book({ kind: 'task', task_id: partly.id, starts_at: at('10:00', '2026-11-04'), ends_at: at('10:30', '2026-11-04') }, ACTOR);
  const out = timetableFor(L);
  assert.equal(DEFAULT_ESTIMATE_MIN, 120);
  assert.deepEqual(spans(out.blocks), [
    [full.id, utc('09:00'), utc('11:00')],
    [partly.id, utc('11:00'), utc('12:30')],
  ]);
  assert.deepEqual(out.blocks.map((b) => [b.minutes, b.estimated]), [
    [120, true],
    [90, true],
  ]);
  assert.deepEqual(out.left, []);
  L.close();
});

test('on the ledger: the cap counts the bookings of the day, and more than 7 days is refused in Japanese', () => {
  const { L, ids } = ledgerWithTasks();
  writeSettings(L, { limits: { day_max_hours: 1.5 } }, { byPerson: true }, ACTOR);
  const out = timetableFor(L, { from: '2026-11-02' });
  assert.deepEqual(spans(out.blocks), [[ids.first, utc('09:00'), utc('10:30')]]);
  assert.deepEqual(out.left.map((l) => l.task_id), [ids.lateTask, ids.guess]);
  assert.throws(() => timetableFor(L, { from: '2026-11-02', to: '2026-11-10' }), /7 日まで/);
  L.close();
});

test('plan_timetable is a kind of the secretary at stage 2', () => {
  assert.deepEqual(AUTONOMY_KINDS.find((k) => k.kind === 'plan_timetable'), { kind: 'plan_timetable', label: '時間割を組む', stage: 2 });
});

test('on the ledger: urgent tasks (within URGENT_DAYS or overdue) come before non-urgent ones, after explicit priority', () => {
  assert.equal(URGENT_DAYS, 3);
  // Now: Sunday 2026-11-01 22:00 in Tokyo; urgent cutoff is 2026-11-04 22:00.
  const L = openLedger(':memory:', { now: () => new Date(at('22:00', '2026-11-01')) });
  writeSettings(L, { priorities: { profiles: [['仕事', '研究'], '就活'] } }, {}, ACTOR);
  const human = { mode: 'human', done_when: 'done', estimate_min: 60 };
  const goal = (title, profile) => L.createGoal({ title, mode: 'human', outcome: 'o', due: '2026-12-31', profile }, ACTOR);
  const gWork = goal('Work goal', '仕事');
  const gJob = goal('Job goal', '就活');
  const gClub = goal('Club goal', 'サークル');
  const notUrgentWork = L.createTask({ title: 'Not urgent work', ...human, goal_id: gWork.id, due: '2026-11-04T22:01:00+09:00', after: [] }, ACTOR);
  const atBoundary = L.createTask({ title: 'Due in 3 days', ...human, goal_id: gJob.id, due: '2026-11-04T22:00:00+09:00', after: [] }, ACTOR);
  const overdue = L.createTask({ title: 'Overdue club', ...human, goal_id: gClub.id, due: '2026-10-31', after: [] }, ACTOR);
  const urgentWork = L.createTask({ title: 'Urgent work', ...human, goal_id: gWork.id, due: '2026-11-04T21:00:00+09:00', after: [] }, ACTOR);
  const p1 = L.createTask({ title: 'Person first', ...human, priority: 1 }, ACTOR);
  const out = timetableFor(L);
  assert.deepEqual(
    out.blocks.map((b) => b.task_id),
    [p1.id, urgentWork.id, atBoundary.id, overdue.id, notUrgentWork.id],
  );
  L.close();
});

test('on the ledger: priorities.profiles ranks profiles with ties broken by due date, unlisted and missing after', () => {
  const L = openLedger(':memory:', { now: () => new Date(at('22:00', '2026-11-01')) });
  writeSettings(L, { priorities: { profiles: [['仕事', '研究'], '就活'] } }, {}, ACTOR);
  const human = { mode: 'human', done_when: 'done', estimate_min: 60 };
  const goal = (title, profile) => L.createGoal({ title, mode: 'human', outcome: 'o', due: '2026-12-31', profile }, ACTOR);
  const gWork = goal('Work goal', '仕事');
  const gResearch = goal('Research goal', '研究');
  const gJob = goal('Job goal', '就活');
  const gClub = goal('Club goal', 'サークル');
  const noProfile = L.createTask({ title: 'No profile', ...human, due: '2026-11-10' }, ACTOR);
  const unlisted = L.createTask({ title: 'Unlisted club', ...human, goal_id: gClub.id, due: '2026-11-12', after: [] }, ACTOR);
  const jobHunt = L.createTask({ title: 'Job hunt', ...human, goal_id: gJob.id, due: '2026-11-11', after: [] }, ACTOR);
  const workLater = L.createTask({ title: 'Work later', ...human, goal_id: gWork.id, due: '2026-11-25', after: [] }, ACTOR);
  const researchSooner = L.createTask({ title: 'Research sooner', ...human, goal_id: gResearch.id, due: '2026-11-20', after: [] }, ACTOR);
  const out = timetableFor(L);
  assert.deepEqual(
    out.blocks.map((b) => b.task_id),
    [researchSooner.id, workLater.id, jobHunt.id, noProfile.id, unlisted.id],
  );
  L.close();
});

test('a fill task takes the free time of the weekdays in more than one block a day, up to the cap, and none on Saturday', () => {
  const days = [
    { date: '2026-11-02', budget_min: 300, free: [{ starts_at: at('09:00'), ends_at: at('17:00') }], habits_to_place: [], booked_task_ids: ['r'] },
    { date: '2026-11-07', budget_min: 480, free: [{ starts_at: at('09:00', '2026-11-07'), ends_at: at('17:00', '2026-11-07') }], habits_to_place: [], booked_task_ids: [] },
  ];
  const { blocks, left } = planTimetable({ days, tasks: [task('r', Infinity, { fill: true })], limits: LIMIT_DEFAULTS });
  assert.deepEqual(spans(blocks), [
    ['r', utc('09:00'), utc('11:00')],
    ['r', utc('11:00'), utc('13:00')],
    ['r', utc('13:00'), utc('14:00')], // the cap of 300 minutes
  ]);
  assert.ok(blocks.every((b) => b.fill === true && b.estimated === undefined));
  assert.deepEqual(left, []);
});

test('on the ledger: with fill_task set, only that task is drafted; the work an agent booked stays in a replan', () => {
  // Now: Sunday 2026-11-01 22:00 in Tokyo; the draft is Monday.
  const L = openLedger(':memory:', { now: () => new Date(at('22:00', '2026-11-01')) });
  const human = { mode: 'human', done_when: 'done', estimate_min: 60 };
  const goal = (title, profile) => L.createGoal({ title, mode: 'human', outcome: 'o', due: '2026-12-31', profile }, ACTOR);
  const research = L.createTask({ title: '研究', mode: 'human', done_when: '続く', goal_id: goal('Research', '研究').id }, ACTOR);
  const work = L.createTask({ title: 'Work', ...human, goal_id: goal('Work goal', '仕事').id, after: [] }, ACTOR);
  L.createTask({ title: 'Club', ...human, goal_id: goal('Club goal', 'サークル').id, after: [] }, ACTOR);
  writeSettings(L, { priorities: { fill_task: research.id, agent_book_profiles: ['仕事'] } }, {}, ACTOR);
  const booked = L.book({ kind: 'task', task_id: work.id, starts_at: at('09:00'), ends_at: at('11:00') }, ACTOR);
  const out = timetableFor(L, { replan: true });
  assert.ok(out.blocks.length > 1);
  assert.ok(out.blocks.every((b) => b.task_id === research.id && b.fill === true && b.title === '研究'));
  // The work booking is neither moved nor taken away, and the blocks of 研究 keep clear of it.
  assert.deepEqual(out.unbook, []);
  assert.ok(out.changes.every((c) => c.task_id === research.id));
  assert.ok(out.blocks.every((b) => b.ends_at <= booked.booking.starts_at || b.starts_at >= booked.booking.ends_at));
  assert.deepEqual(out.left, []);
  L.close();
});
