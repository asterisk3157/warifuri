// Tests for a key with an agent's scope (src/ledger/scope.mjs kind agent, src/server/agent-scope.mjs):
// in its write_profiles it works as a device without a scope; a hidden profile is not seen at
// all, titles included. Each write is tried by the three kinds: no scope, guest and agent.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openLedger } from '../src/ledger/ledger.mjs';
import { createServer } from '../src/server/mcp.mjs';
import { profileDir } from '../src/knowledge/profiles.mjs';
import { normalizeScope, parseScope, seesProfile, writesProfile, HIDE_ITEMS } from '../src/ledger/scope.mjs';
import { requestBody } from '../src/secretary/chat.mjs';
import { decide } from '../src/client/gate.mjs';
import { decideStop } from '../src/client/stop-hook.mjs';
import { writeSettings } from '../src/ledger/settings.mjs';
import { cli } from './cli.mjs';

const ACTOR = { actor: 'human' };
const W = { actor: 'cli' };
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warifuri-agent-scope-'));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
let n = 0;

const AGENT = { kind: 'agent', hide: { 仕事: [...HIDE_ITEMS] }, write_profiles: ['個人開発'] };
const GUEST = {
  hide: { 仕事: [...HIDE_ITEMS] }, write_profiles: ['個人開発'],
  write: ['note', 'ask_secretary', 'prep', 'start', 'release', 'close', 'create_task', 'add_check'],
};
const DAY = { from: '2026-11-16T00:00:00Z', to: '2026-11-17T00:00:00Z' };

async function start(t, { agent = AGENT, chat = null, secretaryDevice = null } = {}) {
  const home = path.join(tmpRoot, `home-${(n += 1)}`);
  for (const p of ['仕事', '個人開発', '研究']) {
    fs.mkdirSync(profileDir(home, p), { recursive: true });
    fs.writeFileSync(path.join(profileDir(home, p), 'knowledge.md'), `- ${p === '仕事' ? 'HUSH-know' : p}\n`);
  }
  let tick = 0;
  const base0 = new Date(2026, 10, 16, 12).getTime();
  const ledger = openLedger(':memory:', { now: () => new Date(base0 + (tick += 1)) });
  const task = (title, more) => ledger.createTask({ title, mode: 'ai_worker', ...more }, ACTOR).id;
  const work = ledger.createGoal({ title: 'HUSH-goal', mode: 'ai_worker', profile: '仕事' }, ACTOR).id;
  const own = ledger.createGoal({ title: '道具を作る', mode: 'ai_worker', profile: '個人開発' }, ACTOR).id;
  const lab = ledger.createGoal({ title: '論文を読む会', mode: 'ai_worker', profile: '研究' }, ACTOR).id;
  const office = ledger.createPlace({ name: 'HUSH-office', profile: '仕事', paths: [{ device: 'laptop', path: '/home/alex/HUSH' }] }, ACTOR).id;
  const app = ledger.createPlace({ name: 'app', profile: '個人開発', paths: [{ device: 'laptop', path: '/home/alex/app' }] }, ACTOR).id;
  const labPlace = ledger.createPlace({ name: 'lab', profile: '研究' }, ACTOR).id;
  const ids = {
    work, own, lab, office, app, labPlace,
    workTask: task('HUSH-task 道具', { goal_id: work }),
    looseWork: task('HUSH-loose 道具', { place_id: office }),
    noProfile: task('HUSH-none 道具'),
    ownTask: task('道具の画面', { goal_id: own }),
    ownLoose: task('道具の直し', { place_id: app }),
    labTask: task('道具の論文', { goal_id: lab }),
    cloudWork: task('HUSH-cloud', { goal_id: work, cloud_ok: true, no_handoff: true }),
  };
  ledger.link(ids.workTask, ids.ownTask, ACTOR);
  ledger.writePrep(ids.workTask, { summary: 'HUSH-prep' }, W);
  const book = (h, more) => ledger.book({ starts_at: `2026-11-16T0${h}:00:00Z`, ends_at: `2026-11-16T0${h}:30:00Z`, ...more }, ACTOR);
  book(1, { kind: 'task', task_id: ids.workTask, note: 'HUSH-note', location: 'HUSH-room' });
  book(2, { kind: 'task', task_id: ids.ownTask, note: '画面から', location: '自宅' });
  const meeting = book(3, { kind: 'fixed', title: 'HUSH-meeting', location: 'HUSH-room', organizer: 'HUSH@example.com' }).booking.id;
  ledger.createHabit({ title: 'HUSH-habit', rule: { days: 'daily', window: '20:00-21:00' }, duration_min: 30 }, ACTOR);
  const friend = ledger.people.create({ name: '架空友人' }, { profile: '個人開発' }, ACTOR);
  ledger.people.update(friend.id, { link: [{ kind: 'task', id: ids.workTask }, { kind: 'task', id: ids.ownTask }, { kind: 'booking', id: meeting }] }, { profile: '個人開発' }, ACTOR);
  ledger.people.create({ name: 'HUSH-boss' }, { profile: '仕事' }, ACTOR);
  ledger.addCheck({ kind: 'pr', title: 'HUSH-check', url: 'https://github.com/HUSH/repo/pull/1', task_id: ids.workTask }, W);
  ledger.addCheck({ kind: 'pr', title: 'HUSH-check2', url: 'https://github.com/HUSH/repo/pull/2' }, W);
  ledger.addCheck({ kind: 'pr', title: '道具の PR', url: 'https://github.com/alex/app/pull/1', task_id: ids.ownTask }, W);
  writeSettings(ledger, { week: { slots: [{ days: 'daily', start: '13:00', end: '18:00', place: 'HUSH-tower', profile: '仕事' }] } }, {}, ACTOR);
  const keys = { laptop: ledger.issueKey('laptop', W).key };
  for (const [name, scope] of [['guest', GUEST], ['dev', agent]]) {
    ledger.addDevice(name, W);
    ledger.setDeviceScope(name, scope, W);
    keys[name] = ledger.issueKey(name, W).key;
  }
  const server = createServer({ ledger, home, secretary: false, chat, secretaryDevice });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    ledger.close();
  });
  const connect = async (name) => {
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${keys[name]}` } } }));
    clients.push(client);
    const call = async (tool, args = {}) => {
      const res = await client.callTool({ name: tool, arguments: args });
      return { ok: !res.isError, data: res.structuredContent, text: res.content[0]?.text ?? '', all: JSON.stringify(res) };
    };
    return { client, call };
  };
  const api = (name, route) => fetch(`${base}/api${route}`, { headers: { Authorization: `Bearer ${keys[name]}` } });
  return { ledger, home, base, keys, connect, api, ids };
}

const quiet = (out, what) => assert.ok(!/HUSH/.test(typeof out === 'string' ? out : out.all), `${what}: ${typeof out === 'string' ? out : out.text}`);

test('agent scope: its form, what it refuses, and that a guest\'s is unchanged', () => {
  const { scope } = normalizeScope(AGENT);
  assert.equal(scope.kind, 'agent');
  assert.deepEqual(parseScope(JSON.stringify(scope)), scope);
  const why = (more) => normalizeScope({ ...AGENT, ...more }).problems.join('\n');
  assert.match(why({ hide: { 仕事: ['details'] } }), /一部だけ/);
  assert.match(why({ write_profiles: [] }), /1つ以上/);
  assert.match(why({ write_profiles: ['仕事'] }), /見せないプロフィール/);
  assert.match(why({ profiles: ['研究'] }), /見せないプロフィール/);
  assert.match(why({ kind: 'other' }), /kind/);
  // A near spelling is hidden too; what has no profile is seen only when nothing is hidden.
  assert.equal(seesProfile(scope, ' 仕事'), false);
  assert.equal(seesProfile(scope, null), false);
  assert.equal(seesProfile(normalizeScope({ kind: 'agent', write_profiles: ['個人開発'] }).scope, null), true);
  assert.deepEqual(['個人開発', '研究', '仕事', null].map((p) => writesProfile(scope, p)), [true, false, false, false]);
  assert.equal('kind' in normalizeScope({}).scope, false);
  // The map is given by name, to an agent alone; a scope stored before it has none.
  assert.equal('network' in scope, false);
  const mapped = normalizeScope({ ...AGENT, network: true }).scope;
  assert.equal(mapped.network, true);
  assert.deepEqual(parseScope(JSON.stringify(mapped)), mapped);
  assert.match(why({ network: 'yes' }), /true か false/);
  assert.match(normalizeScope({ network: true }).problems.join(), /エージェント向けの範囲だけ/);
});

test('agent scope: the tools it has, and those of the whole ledger it has not', async (t) => {
  const { connect } = await start(t);
  const names = (await (await connect('dev')).client.listTools()).tools.map((x) => x.name);
  for (const x of ['place', 'places', 'start', 'release', 'close', 'update', 'defer', 'wait', 'create_task', 'prep', 'note']) assert.ok(names.includes(x), x);
  for (const x of ['settings', 'network', 'profile', 'rename_profile', 'delete_profile', 'merge_people', 'forget_person', 'person', 'autonomy_set', 'reports', 'activity', 'stale', 'timetable', 'book', 'unbook', 'github', 'habit', 'decide_check', 'create_goal']) {
    assert.ok(!names.includes(x), x);
  }
});

test('agent scope: with network it reads and replaces the map, and gains nothing else', async (t) => {
  const plain = await (await connect0(t, AGENT)).client.listTools();
  const { client, call, ledger } = await connect0(t, { ...AGENT, network: true });
  const names = (r) => r.tools.map((x) => x.name);
  assert.deepEqual(names(await client.listTools()).filter((x) => !names(plain).includes(x)), ['network']);
  const map = { nodes: [{ id: 'router', name: 'ルーター', kind: 'router' }], links: [] };
  const empty = await call('network');
  assert.equal(empty.data.map, null);
  const written = await call('network', { map, version: empty.data.version });
  assert.equal(written.ok, true, written.text);
  assert.deepEqual((await call('network')).data.map, map);
  assert.equal((await call('network', { map: null, version: empty.data.version })).ok, false);
  assert.equal(ledger.records('network').at(-1).device, 'dev');
});
const connect0 = async (t, agent) => {
  const { connect, ledger } = await start(t, { agent });
  return { ...(await connect('dev')), ledger };
};

// The same calls by each kind of key: true where it goes through.
test('agent scope: the writes of the three kinds of key', async (t) => {
  for (const [name, want] of [['laptop', true], ['guest', false], ['dev', true]]) {
    const { connect, ids } = await start(t);
    const { call } = await connect(name);
    const is = async (label, expected, tool, args) => {
      const out = await call(tool, args);
      assert.equal(out.ok, expected, `${name} ${label}: ${out.text}`);
      return out.data;
    };
    const dir = `/home/${name}/new`;
    const place = await is('place', want, 'place', { name: 'new', profile: '個人開発', path: dir });
    await is('place by id', want, 'place', { id: ids.app, path: `/home/${name}/app2` });
    await is('start, not cloud_ok', want, 'start', { task_id: ids.ownLoose, place: name === 'guest' ? undefined : dir });
    await is('update', want, 'update', { id: ids.ownTask, next: '続き' });
    await is('release', want, 'release', { task_id: ids.ownLoose, next: '途中まで' });
    await is('wait', want, 'wait', { id: ids.ownLoose, waiting_on: '本人', waiting_for: '返事' });
    await is('resume', want, 'resume', { id: ids.ownLoose });
    await is('defer', want, 'defer', { id: ids.ownLoose, defer_until: '2026-12-01' });
    const made = await is('create_task with no goal', want, 'create_task', { title: '新しい直し', mode: 'ai_worker', place_id: place?.id ?? ids.app });
    if (want) {
      assert.equal(made.unverified, false);
      const held = await is('start the new one', true, 'start', { task_id: made.id, place: dir });
      assert.equal(held.hold.expires_at, null);
      const closed = await is('close', true, 'close', { id: made.id, state: 'done', result: 'できた', learned: '直し方' });
      assert.equal(closed.check, undefined);
      await is('reopen', true, 'reopen', { id: made.id });
    }
    await is('prep', true, 'prep', { task_id: ids.ownTask, summary: '調べた' });
    await is('rate_prep', want, 'rate_prep', { task_id: ids.ownTask, rating: 'useful' });
    await is('note', true, 'note', { profile: '個人開発', text: '覚え書き', kind: 'agent' });
    await is('note by place', want, 'note', { place: ids.app, text: '覚え書き2', kind: 'agent' });
  }
});

test('agent scope: nothing of a hidden profile can be made, moved to or held', async (t) => {
  const { connect, ids, ledger } = await start(t);
  const { call } = await connect('dev');
  await call('place', { id: ids.app, path: '/home/dev/app' });
  const before = JSON.stringify(ledger.board({ includeClosed: true }));
  const refused = {
    start: [{ task_id: ids.workTask, place: '/home/dev/app' }, { task_id: ids.noProfile, place: '/home/dev/app' }, { task_id: ids.labTask, place: '/home/dev/app' }, { task_id: ids.ownTask, place: ids.office }, { task_id: ids.ownTask, place: ids.labPlace }, { task_id: ids.ownTask, place: '/home/dev/none' }],
    create_task: [{ goal_id: ids.work }, { place_id: ids.office }, { goal_id: ids.lab, after: [] }, {}, { goal_id: ids.own, place_id: ids.office, after: [] }, { goal_id: ids.own, after: [ids.workTask] }].map((a) => ({ title: 'x', mode: 'ai_worker', ...a })),
    update: [{ id: ids.workTask, title: 'x' }, { id: ids.ownTask, goal_id: ids.work }, { id: ids.ownTask, goal_id: null }, { id: ids.ownTask, goal_id: ids.lab }, { id: ids.ownLoose, place_id: ids.office }, { id: ids.ownLoose, place_id: null }, { id: ids.own, profile: '仕事' }, { id: ids.own, profile: null }, { id: ids.work, profile: '個人開発' }],
    place: [{ name: 'x', profile: '仕事', path: '/home/dev/x' }, { name: 'x', path: '/home/dev/x' }, { id: ids.office, path: '/home/dev/x' }, { id: ids.app, profile: '仕事' }, { id: ids.app, profile: null }],
    close: [{ id: ids.workTask, state: 'discarded', reason: 'x' }, { id: ids.labTask, state: 'discarded', reason: 'x' }],
    release: [{ task_id: ids.workTask, next: 'x' }],
    defer: [{ id: ids.workTask, defer_until: '2026-12-01' }],
    wait: [{ id: ids.workTask, waiting_on: 'x', waiting_for: 'x' }],
    resume: [{ id: ids.workTask }],
    reopen: [{ id: ids.workTask }],
    prep: [{ task_id: ids.workTask, summary: 'x' }],
    rate_prep: [{ task_id: ids.workTask, rating: 'off' }, { prep_id: 1, rating: 'off' }, { rating: 'off' }],
    note: [{ profile: '仕事', text: 'x', kind: 'agent' }, { place: ids.office, text: 'x', kind: 'agent' }, { profile: '研究', text: 'x', kind: 'agent' }],
    add_check: [{ kind: 'pr', title: 'x', task_id: ids.workTask }, { kind: 'pr', title: 'x', profile: '仕事' }, { kind: 'pr', title: 'x' }],
  };
  for (const [tool, list] of Object.entries(refused)) {
    for (const args of list) {
      const out = await call(tool, args);
      assert.equal(out.ok, false, `${tool} ${JSON.stringify(args)}`);
      quiet(out, tool);
    }
  }
  assert.equal(JSON.stringify(ledger.board({ includeClosed: true })), before);
});

test('agent scope: no title of a hidden profile comes out of any tool', async (t) => {
  const { connect, ids, ledger } = await start(t);
  // A task of its own, held by another device in a hidden place.
  ledger.start(ids.ownTask, { device: 'laptop', placeId: ids.office }, ACTOR);
  const { call } = await connect('dev');
  const calls = [
    ['board'], ['board', { include_closed: true }], ['places'], ['search', { text: 'HUSH' }], ['search', { text: 'HUSH', in: 'knowledge', all_profiles: true }], ['search', { text: '道具', limit: 3 }],
    ['get', { id: ids.own }], ['get', { id: ids.ownTask }], ['flow', { goal_id: ids.own }], ['schedule', DAY], ['free_time', { from: '2026-11-16', to: '2026-11-18' }],
    ['people', { profile: '個人開発' }], ['context', { profile: '個人開発' }], ['prep_candidates', { limit: 100 }], ['workable'],
    ['checks'], ['checks', { state: 'decided' }], ['for_me'], ['for_me', { since: '2026-11-01T00:00:00Z' }],
  ];
  const got = {};
  for (const [tool, args] of calls) {
    const out = await call(tool, args);
    assert.equal(out.ok, true, `${tool}: ${out.text}`);
    // The words searched for are not in the answer either.
    quiet(out, tool);
    got[tool] = out.data;
  }
  const person = await call('people', { profile: '個人開発', id: got.people.people[0].id });
  quiet(person, 'person');
  assert.deepEqual(person.data.links.map((l) => l.id), [ids.ownTask]);
  for (const [tool, args] of [
    ...['work', 'workTask', 'looseWork', 'noProfile', 'office'].map((k) => ['get', { id: ids[k] }]),
    ['flow', { goal_id: ids.work }], ['board', { profile: '仕事' }], ['places', { profile: '仕事' }],
    ['people', { profile: '仕事' }], ['people', { place: ids.office }], ['people'], ['context', { profile: '仕事' }], ['context', { place: ids.office }], ['search', { text: 'x', in: 'knowledge', profile: '仕事' }], ['search', { text: 'x', in: 'knowledge', place: ids.office }], ['search', { text: 'x', in: 'knowledge' }], ['prep_candidates', { profile: '仕事' }],
  ]) {
    const out = await call(tool, args);
    assert.equal(out.ok, false, `${tool} ${JSON.stringify(args)}`);
    quiet(out, tool);
  }
  const board = (await call('board')).data;
  assert.deepEqual(board.hidden, { goals: 1, tasks: 4 });
  assert.deepEqual(board.goals.map((g) => g.id).sort(), [ids.own, ids.lab].sort());
  // Hidden matches do not use up the limit.
  assert.deepEqual(got.search.results.map((r) => r.id).sort(), [ids.ownTask, ids.ownLoose, ids.labTask].sort());
  assert.deepEqual(got.schedule.bookings.map((b) => [b.title, b.note ?? null]), [['(見せていない予定)', null], ['道具の画面', '画面から'], ['(見せていない予定)', null]]);
  assert.deepEqual(got.checks.checks, []);
  assert.deepEqual((await call('checks')).data.by_repo, { 'alex/app': 1 });
  assert.equal(ledger.get(ids.ownTask).hold.place_name, 'HUSH-office');
});

test('agent scope: the start gate, the end-of-work reminder and the brief answer it', async (t) => {
  const { connect, api, base, keys, ids, ledger } = await start(t);
  const { call } = await connect('dev');
  const dir = path.join(tmpRoot, 'vm-app');
  fs.mkdirSync(dir, { recursive: true });
  const conf = { url: base, key: keys.dev };
  const edit = { tool_name: 'Write', tool_input: { file_path: path.join(dir, 'a.txt') }, cwd: dir };
  const stop = { session_id: 's1', cwd: dir };
  assert.equal(await decide(edit, conf), null); // not a place yet
  assert.equal((await call('place', { id: ids.app, path: dir })).ok, true);
  assert.match(await decide(edit, conf), /deny/);
  const brief = async () => (await (await api('dev', `/brief?dir=${encodeURIComponent(dir)}`)).json()).text;
  assert.match(await brief(), /道具の直し/);
  quiet(await brief(), 'brief');
  assert.equal((await call('start', { task_id: ids.ownLoose, place: dir })).ok, true);
  assert.equal(await decide(edit, conf), null);
  assert.match(await decideStop(stop, { ...conf, capture: 'off' }), /道具の直し/);
  // The held task goes to a hidden profile: it is no longer told, and nothing new is held there.
  ledger.update(ids.ownLoose, { goal_id: ids.work, title: 'HUSH-moved' }, ACTOR);
  quiet(await brief(), 'brief of a task moved away');
  const again = await call('start', { task_id: ids.ownTask, place: dir });
  assert.equal(again.ok, false);
  quiet(again, 'start over a hidden hold');
  // The place itself does.
  ledger.updatePlace(ids.app, { name: 'HUSH-app', profile: '仕事' }, ACTOR);
  const held = await (await api('dev', `/held?dir=${encodeURIComponent(dir)}`)).text();
  quiet(held, 'held');
  assert.match(await decide(edit, conf), /deny/);
  assert.equal(await brief(), null);
  // The rest of /api stays shut, and a guest gets none of it.
  assert.equal((await api('dev', '/origin/queue')).status, 403);
  assert.equal((await api('dev', '/secretary')).status, 200);
  assert.equal((await api('guest', `/held?dir=${encodeURIComponent(dir)}`)).status, 403);
});

test('agent scope: the secretary is told what the device may not see', async (t) => {
  const asked = [];
  const chat = { on: true, request: async (fields) => { asked.push(fields); return { request: { id: 'm_1' }, reply: { body: 'はい' } }; } };
  const { connect, ids } = await start(t, { chat, secretaryDevice: 'secretary' });
  const { call } = await connect('dev');
  assert.equal((await call('ask_secretary', { text: '1時間ほしい', task_id: ids.workTask })).ok, false);
  assert.equal((await call('ask_secretary', { text: '1時間ほしい', task_id: ids.ownTask })).ok, true);
  assert.deepEqual(asked, [{ from: 'dev', text: '1時間ほしい', task_id: ids.ownTask, unseen: { hide: ['仕事'], only: null } }]);
  const body = requestBody(asked[0]);
  assert.match(body, /^dev のエージェントからの依頼/);
  assert.match(body, /プロフィール 仕事を見せていません/);
  assert.doesNotMatch(body, /外の AI/);
});

test('agent scope: a renamed profile stays hidden', async (t) => {
  const { connect, ledger } = await start(t);
  ledger.renameProfile('仕事', '会社', ACTOR);
  assert.deepEqual(Object.keys(ledger.deviceScope('dev').hide), ['会社']);
  quiet(await (await connect('dev')).call('board'), 'board after a rename');
});

test('agent scope: key add --agent and key scope --agent', () => {
  const home = path.join(tmpRoot, `cli-${(n += 1)}`);
  fs.mkdirSync(home, { recursive: true });
  const run = (...args) => cli([...args, '--home', home, '--db', path.join(home, 'ledger.sqlite')]);
  const added = run('key', 'add', 'dev', '--agent', '--hide', '仕事', '--write-profiles', '個人開発');
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /agent scope: profiles: all {2}hide: 仕事 {2}write_profiles: 個人開発/);
  assert.match(added.stderr, /check its spelling/);
  assert.match(run('key', 'list').stdout, /\[agent: /);
  assert.match(run('key', 'scope', 'dev', '--guest', '--hide', '仕事').stdout, /write: note,ask_secretary,prep/);
  assert.match(run('key', 'scope', 'dev', '--agent', '--hide', '仕事', '--write-profiles', '個人開発').stdout, /^dev {2}agent {2}profiles: all/);
  assert.match(run('key', 'scope', 'dev', '--agent', '--hide', '仕事', '--write-profiles', '個人開発', '--network').stdout, /write_profiles: 個人開発 {2}network: yes/);
  assert.doesNotMatch(run('key', 'scope', 'dev', '--agent', '--hide', '仕事', '--write-profiles', '個人開発').stdout, /network/);
  for (const args of [['--network'], ['--guest', '--network'], ['--agent'], ['--agent', '--guest', '--write-profiles', 'a'], ['--agent', '--write', 'note', '--write-profiles', 'a'], ['--agent', '--hide', '仕事=people', '--write-profiles', 'a']]) {
    assert.notEqual(run('key', 'scope', 'dev', ...args).status, 0, args.join(' '));
  }
  assert.match(run('key', 'scope', 'dev').stdout, /agent {2}profiles/);
});
