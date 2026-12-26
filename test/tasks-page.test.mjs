// The タスク screen's helper that cuts a long あるべき姿 to its first sentence.

import test from 'node:test';
import assert from 'node:assert/strict';
import { lead, progress, orderGoals, splitChart, listOrder, narrow, groupTasks } from '../src/web/pages/tasks.js';

test('lead: the first sentence, up to a line break, at most 80 characters, and the rest', () => {
  assert.deepEqual(lead('予稿を出している。経緯: 打ち合わせで決めた。'), { head: '予稿を出している。', rest: '経緯: 打ち合わせで決めた。' });
  assert.deepEqual(lead('一行目\n\n二行目。'), { head: '一行目', rest: '二行目。' });
  assert.deepEqual(lead('短い'), { head: '短い', rest: '' });
  const long = 'あ'.repeat(100);
  assert.deepEqual(lead(long), { head: `${'あ'.repeat(80)}…`, rest: 'あ'.repeat(20) });
  assert.deepEqual(lead(null), { head: '', rest: '' });
});

test('progress: done out of all, and finished only when every task is done', () => {
  assert.deepEqual(progress([{ state: 'done' }, { state: 'ready' }]), { done: 1, total: 2, pct: 50, finished: false });
  assert.equal(progress([{ state: 'done' }]).finished, true);
  assert.equal(progress([]).finished, false);
});

test('orderGoals: soonest due first, no due after, finished last, and goals the filter misses after the rest', () => {
  const g = (id, due, states = ['ready']) => ({ id, due, tasks: states.map((state) => ({ state })) });
  const goals = [g('none', null), g('late', '2026-12-20'), g('done', '2026-11-16', ['done']), g('soon', '2026-11-20')];
  assert.deepEqual(orderGoals(goals).map((x) => x.id), ['soon', 'late', 'none', 'done']);
  const hits = (x) => (x.id === 'late' ? 1 : 0);
  assert.deepEqual(orderGoals(goals, hits).map((x) => x.id), ['late', 'soon', 'none', 'done']);
});

test('splitChart: tasks joined by an order go to the chart, the rest side by side, open ones first', () => {
  const tasks = [
    { id: 'a', state: 'done', after: [] },
    { id: 'b', state: 'ready', after: ['a'] },
    { id: 'c', state: 'done', after: [] },
    { id: 'd', state: 'ready', after: ['elsewhere'] },
    { id: 'e', state: 'waiting', after: [] },
  ];
  const { linked, alone } = splitChart(tasks);
  assert.deepEqual(linked.map((t) => t.id), ['b', 'a']);
  assert.deepEqual(alone.map((t) => t.id), ['d', 'e', 'c']);
});

test('listOrder: on a phone, the open tasks in the order they are done, then those on their own, the done ones last', () => {
  const tasks = [
    { id: 'c', state: 'ready', after: ['b'] },
    { id: 'alone', state: 'waiting', after: [] },
    { id: 'b', state: 'running', after: ['a'] },
    { id: 'a', state: 'done', after: [] },
  ];
  assert.deepEqual(listOrder(tasks).map((t) => t.id), ['b', 'c', 'alone', 'a']);
  assert.deepEqual(listOrder([]), []);
});

const task = (id, state, device = null, more = {}) => ({ id, state, device: device && { name: device, now: false }, after: [], ...more });
const DATA = {
  goals: [
    { id: 'app', profile: '趣味', tasks: [task('a1', 'done', 'desk'), task('a2', 'ready', 'laptop', { due: '2026-12-20' })] },
    { id: 'old', profile: '趣味', tasks: [task('o1', 'done', 'laptop')] },
    { id: 'new', profile: null, tasks: [] },
  ],
  unassigned: [task('u1', 'waiting', null, { profile: '研究', due: '2026-12-10' }), task('u2', 'done', 'desk', { profile: '研究' })],
};
const ids = (x) => [x.goals.map((g) => [g.id, g.shown.map((t) => t.id)]), x.unassigned.map((t) => t.id)];

test('narrow: closed tasks and goals with nothing open left are hidden until asked for; one profile, one device, one state', () => {
  assert.deepEqual(ids(narrow(DATA)), [[['app', ['a2']], ['new', []]], ['u1']]);
  assert.deepEqual(ids(narrow(DATA, { done: true })), [[['app', ['a1', 'a2']], ['old', ['o1']], ['new', []]], ['u1', 'u2']]);
  assert.deepEqual(ids(narrow(DATA, { profile: '研究' })), [[], ['u1']]);
  assert.deepEqual(ids(narrow(DATA, { profile: '' })), [[['new', []]], []]);
  assert.deepEqual(ids(narrow(DATA, { device: 'laptop' })), [[['app', ['a2']]], []]);
  assert.deepEqual(ids(narrow(DATA, { device: '' })), [[], ['u1']]);
  assert.deepEqual(ids(narrow(DATA, { state: 'waiting' })), [[], ['u1']]);
  assert.deepEqual(ids(narrow(DATA, { state: 'done' })), [[], []]);
  assert.deepEqual(ids(narrow(DATA, { state: 'done', device: 'desk', done: true })), [[['app', ['a1']]], ['u2']]);
  // Ready with an open task before it is 順番待ち, not 着手可能.
  const next = { goals: [], unassigned: [task('n1', 'ready'), task('n2', 'ready', null, { blocked: true })] };
  assert.deepEqual([ids(narrow(next, { state: 'ready' })), ids(narrow(next, { state: 'blocked' }))], [[[], ['n1']], [[], ['n2']]]);
  // The goal keeps all its tasks, so its progress stays the same.
  assert.equal(progress(narrow(DATA).goals[0].tasks).done, 1);
});

test('groupTasks: by due, profile or device, soonest due first, closed ones last, none at the end', () => {
  const all = narrow(DATA, { done: true });
  const items = [...all.goals.flatMap((g) => g.shown.map((t) => ({ t, g }))), ...all.unassigned.map((t) => ({ t, g: null }))];
  const by = (k) => groupTasks(items, k).map((x) => [x.key, x.tasks.map((t) => t.id)]);
  assert.deepEqual(by('due'), [['', ['u1', 'a2', 'a1', 'o1', 'u2']]]);
  assert.deepEqual(by('profile'), [['研究', ['u1', 'u2']], ['趣味', ['a2', 'a1', 'o1']]]);
  assert.deepEqual(by('device'), [['desk', ['a1', 'u2']], ['laptop', ['a2', 'o1']], ['', ['u1']]]);
});
