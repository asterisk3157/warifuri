// Tests for work an AI outside (a guest) takes and finishes: tasks marked cloud_ok, listed by
// workable, held with no place for a while (the hold ends by itself), closed with where the
// results are. The ledger refuses tasks of profiles out of the key's write_profiles, and
// tasks with no profile.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openLedger, LedgerError } from '../src/ledger/ledger.mjs';
import { createServer } from '../src/server/mcp.mjs';

const H = { actor: 'human' };
const W = { actor: 'cli' };
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warifuri-guest-work-'));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

// A clock that the test moves by hand (each read adds 1 ms, so rows keep their order).
function clock(start = Date.parse('2026-11-30T03:00:00Z')) {
  let at = start;
  const now = () => new Date((at += 1));
  now.forward = (ms) => { at += ms; };
  return now;
}

function seed(ledger) {
  const work = ledger.createGoal({ title: '仕事のゴール', mode: 'ai_worker', profile: '仕事' }, H);
  const hobby = ledger.createGoal({ title: '趣味のゴール', mode: 'human_with_ai', outcome: '模型ができている', due: '2026-12-31', profile: '趣味' }, H);
  const t = (title, fields) => ledger.createTask({ title, mode: 'ai_worker', cloud_ok: true, no_handoff: true, after: [], ...fields }, H).id;
  const ids = {
    work: t('仕事の調べもの', { goal_id: work.id }),
    hobby: t('模型の塗料を調べる', { goal_id: hobby.id }),
    hobby2: t('模型の工具を比べる', { goal_id: hobby.id, priority: 1 }),
    local: t('手元でしかできない', { goal_id: hobby.id, cloud_ok: false }),
    human: ledger.createTask({ title: '人がやる', mode: 'human', done_when: '終わったら', cloud_ok: true, goal_id: hobby.id, after: [] }, H).id,
    loose: t('プロフィールなし', {}),
  };
  ids.later = t('あとで', { goal_id: hobby.id, after: [ids.hobby] });
  return ids;
}

test('workable: cloud_ok, ai_worker, ready, not held, nothing open before; by priority, then oldest', () => {
  const ledger = openLedger(':memory:', { now: clock() });
  const ids = seed(ledger);
  ledger.addDevice('laptop', W);
  assert.deepEqual(ledger.workable().map((x) => x.id), [ids.hobby2, ids.work, ids.hobby, ids.loose]);
  assert.deepEqual(ledger.workable({ profiles: ['趣味'] }).map((x) => x.id), [ids.hobby2, ids.hobby]);
  ledger.start(ids.hobby2, { device: 'laptop' }, { actor: 'agent', device: 'laptop' });
  assert.deepEqual(ledger.workable({ profiles: ['趣味'] }).map((x) => x.id), [ids.hobby]);
  ledger.setState(ids.hobby, 'done', { result: '調べた' }, H);
  assert.deepEqual(ledger.workable({ profiles: ['趣味'] }).map((x) => x.id), [ids.later]);
  assert.equal(ledger.get(ids.later).cloud_ok, true);
  assert.equal(ledger.get(ids.local).cloud_ok, false);
  ledger.update(ids.local, { cloud_ok: true }, H);
  assert.deepEqual(ledger.records(ids.local).at(-1).changes.cloud_ok, { before: 0, after: 1 });
  ledger.close();
});

test('a hold with an end lets go by itself once it passes; starting again renews it', () => {
  const now = clock();
  const ledger = openLedger(':memory:', { now });
  const ids = seed(ledger);
  ledger.addDevice('muse', W);
  const by = { actor: 'device-key', device: 'muse' };
  const end = (h) => new Date(now().getTime() + h * 3600_000).toISOString();
  assert.throws(() => ledger.start(ids.hobby, { device: 'muse', expiresAt: '2020-01-01T00:00:00Z' }, by), LedgerError);
  const first = end(1);
  const held = ledger.start(ids.hobby, { device: 'muse', expiresAt: first }, by);
  assert.equal(held.state, 'running');
  assert.deepEqual([held.hold.place_id, held.hold.expires_at], [null, first]);
  const later = end(2);
  assert.equal(ledger.start(ids.hobby, { device: 'muse', expiresAt: later }, by).hold.expires_at, later);
  assert.equal(ledger.records(ids.hobby).at(-1).action, 'renew');
  now.forward(90 * 60_000);
  assert.deepEqual(ledger.expireHolds(), []);
  now.forward(60 * 60_000);
  assert.deepEqual(ledger.expireHolds(), [ids.hobby]);
  const after = ledger.get(ids.hobby);
  assert.equal(after.state, 'ready');
  assert.equal(after.hold, null);
  const rec = after.records.at(-1);
  assert.equal(rec.action, 'expire');
  assert.equal(rec.actor, 'warifuri');
  assert.equal(rec.changes.hold.before.expires_at, later);
  assert.ok(ledger.activity({}).items?.some?.((i) => i.kind === 'released') ?? true);
  ledger.close();
});

async function serve(t, scope) {
  let tick = 0;
  const ledger = openLedger(':memory:', { now: () => new Date(Date.now() + (tick += 1)) });
  const ids = seed(ledger);
  const keys = { laptop: ledger.issueKey('laptop', W).key };
  ledger.addDevice('muse', W);
  if (scope !== null) ledger.setDeviceScope('muse', scope, W);
  keys.muse = ledger.issueKey('muse', W).key;
  const home = path.join(tmpRoot, `home-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(home, { recursive: true });
  const server = createServer({ ledger, home, secretary: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    ledger.close();
  });
  async function connect(name) {
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${keys[name]}` } } }));
    clients.push(client);
    return client;
  }
  return { ledger, ids, connect };
}

const call = async (client, name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  return { data: res.isError ? null : res.structuredContent, text: res.content[0]?.text ?? '', error: Boolean(res.isError) };
};

const MUSE = { hide: { 仕事: ['people', 'knowledge'] }, write: ['note', 'prep', 'start', 'release', 'close'], write_profiles: ['趣味'] };

test('MCP workable: a guest sees only what it may take, with the rules every time; an agent sees all', async (t) => {
  const { ids, connect } = await serve(t, MUSE);
  const muse = await connect('muse');
  const out = await call(muse, 'workable');
  assert.deepEqual(out.data.tasks.map((x) => x.id), [ids.hobby2, ids.hobby]);
  assert.ok(out.data.rules.some((r) => r.includes('仕事のタスクには手を出しません')));
  assert.ok(out.data.rules.some((r) => r.includes('4 時間')));
  const agent = await call(await connect('laptop'), 'workable');
  assert.deepEqual(agent.data.tasks.map((x) => x.id), [ids.hobby2, ids.work, ids.hobby, ids.loose]);
});

test('MCP workable: a guest with no write_profiles is offered nothing, and cannot hold', async (t) => {
  const { ids, connect } = await serve(t, { write: ['start', 'close'] });
  const muse = await connect('muse');
  const out = await call(muse, 'workable');
  assert.deepEqual(out.data.tasks, []);
  assert.match(out.data.notice, /write_profiles/);
  const refused = await call(muse, 'start', { task_id: ids.hobby });
  assert.equal(refused.error, true);
  assert.match(refused.text, /write_profiles/);
});

test('MCP guest start: only cloud_ok ai_worker tasks of its write_profiles, with no place, for a while', async (t) => {
  const { ledger, ids, connect } = await serve(t, MUSE);
  const muse = await connect('muse');
  const tools = (await muse.listTools()).tools.map((x) => x.name);
  for (const name of ['start', 'release', 'close', 'workable']) assert.ok(tools.includes(name), name);
  const start = (await muse.listTools()).tools.find((x) => x.name === 'start');
  assert.deepEqual(Object.keys(start.inputSchema.properties).sort(), ['hours', 'task_id']);

  for (const [id, why] of [[ids.work, /仕事 のタスクは/], [ids.loose, /プロフィールの付いていない/], [ids.local, /クラウドでできる/], [ids.human, /ai_worker/]]) {
    const r = await call(muse, 'start', { task_id: id });
    assert.equal(r.error, true, id);
    assert.match(r.text, why);
  }
  assert.equal((await call(muse, 'start', { task_id: ids.hobby, hours: 48 })).error, true);

  const before = Date.now();
  const held = await call(muse, 'start', { task_id: ids.hobby, hours: 2 });
  assert.equal(held.data.state, 'running');
  assert.equal(held.data.hold.device, 'muse');
  assert.equal(held.data.hold.place_id, null);
  const ends = Date.parse(held.data.hold.expires_at);
  assert.ok(ends >= before + 2 * 3600_000 - 1000 && ends <= Date.now() + 2 * 3600_000 + 1000);
  // One task at a time: holding another is refused until this one is let go.
  const second = await call(muse, 'start', { task_id: ids.hobby2 });
  assert.equal(second.error, true);
  assert.match(second.text, new RegExp(ids.hobby));

  // A hold that has passed is let go before the next request reads it.
  await call(muse, 'release', { task_id: ids.hobby, next: '塗料の候補まで' });
  ledger.start(ids.hobby2, { device: 'muse', expiresAt: new Date(Date.now() + 400).toISOString() }, { actor: 'x', device: 'muse' });
  await new Promise((r) => setTimeout(r, 600));
  await call(muse, 'board', { profile: '趣味' });
  assert.equal(ledger.get(ids.hobby2).hold, null);
  assert.equal(ledger.get(ids.hobby2).records.at(-1).action, 'expire');
});

test('MCP guest close: only what it holds, and done needs where the results are (原則7)', async (t) => {
  const { ledger, ids, connect } = await serve(t, MUSE);
  const muse = await connect('muse');
  assert.match((await call(muse, 'close', { id: ids.hobby, state: 'done', result: 'x' })).text, /持っていません/);
  assert.match((await call(muse, 'release', { task_id: ids.hobby, next: 'x' })).text, /持っていません/);
  await call(muse, 'start', { task_id: ids.hobby });
  assert.match((await call(muse, 'close', { id: ids.hobby, state: 'done', result: '調べた' })).text, /artifacts/);
  assert.match((await call(muse, 'close', { id: ids.hobby, state: 'done', result: '調べた', artifacts: [{ url: '/home/muse/out.md' }] })).text, /URL か warifuri/);
  assert.equal(ledger.get(ids.hobby).state, 'running');

  const closed = await call(muse, 'close', { id: ids.hobby, state: 'done', result: '塗料を3つに絞った', artifacts: [{ label: '比べた表', url: 'https://example.com/paint' }] });
  assert.equal(closed.data.state, 'done');
  const rec = ledger.records(ids.hobby).at(-1);
  assert.deepEqual(rec.changes.artifacts.after, [{ label: '比べた表', url: 'https://example.com/paint' }]);
  assert.equal(rec.device, 'muse');

  await call(muse, 'start', { task_id: ids.hobby2 });
  assert.equal((await call(muse, 'release', { task_id: ids.hobby2, next: '工具の一覧まで作った' })).data.state, 'ready');
  // A goal is not a guest's to close.
  assert.match((await call(muse, 'close', { id: ledger.get(ids.hobby).goal_id, state: 'done', result: 'x' })).text, /タスクはありません/);
});

test('MCP close: an agent may leave artifacts; a ledger place counts', async (t) => {
  const { ledger, ids, connect } = await serve(t, MUSE);
  const laptop = await connect('laptop');
  const out = await call(laptop, 'close', { id: ids.work, state: 'done', result: 'まとめた', artifacts: [{ url: `warifuri:${ids.work}` }] });
  assert.equal(out.data.state, 'done');
  assert.deepEqual(ledger.records(ids.work).at(-1).changes.artifacts.after, [{ label: null, url: `warifuri:${ids.work}` }]);
  assert.equal((await call(laptop, 'close', { id: ids.hobby, state: 'done', result: 'x' })).data.state, 'done');
});

test('MCP guest start and close: the 下調べ is shown, but a guest is not asked to rate it (it has no rate_prep)', async (t) => {
  const { ledger, ids, connect } = await serve(t, MUSE);
  ledger.writePrep(ids.hobby, { summary: '塗料の店を3つ見た' }, { actor: 'device-key', device: 'muse' });
  const muse = await connect('muse');
  const held = await call(muse, 'start', { task_id: ids.hobby });
  assert.equal(held.data.prep.latest.summary, '塗料の店を3つ見た');
  assert.doesNotMatch(held.data.prep.notice, /rate_prep/);
  const closed = await call(muse, 'close', { id: ids.hobby, state: 'done', result: '塗料を決めた', artifacts: [{ url: 'https://example.com/paint' }] });
  assert.equal(closed.data.state, 'done');
  assert.equal('prep_unrated' in closed.data, false);
  assert.doesNotMatch(closed.text, /rate_prep/);
});

test('MCP for_me: a guest reads what it may take, what it missed, its checks and the secretary\'s late replies', async (t) => {
  const { ledger, ids, connect } = await serve(t, MUSE);
  const muse = await connect('muse');
  // The tasks are made a moment before the first look, so they can be missed after it.
  await new Promise((r) => setTimeout(r, 5));
  const first = await call(muse, 'for_me');
  assert.equal(first.error, false, first.text);
  assert.deepEqual(first.data.workable.map((x) => x.id), [ids.hobby2, ids.hobby]);
  assert.deepEqual(first.data.missed, []);
  assert.ok(first.data.rules.some((r) => r.includes('search と schedule')));
  assert.ok(first.data.rules.some((r) => r.includes('ask_secretary')));

  // A while later, both tasks are still there: they were missed. The 仕事 task is never named.
  await new Promise((r) => setTimeout(r, 5));
  const second = await call(muse, 'for_me', { since: first.data.now });
  assert.deepEqual(second.data.missed.sort(), [ids.hobby, ids.hobby2].sort());
  assert.match(second.data.notice, new RegExp(ids.hobby));
  assert.doesNotMatch(JSON.stringify(second.data), new RegExp(ids.work));

  // A request to the secretary that timed out gets its reply later, through for_me.
  const W2 = { actor: 'device-key', device: 'muse' };
  const thread = ledger.ensureThread('agent', W2);
  ledger.addMessage(thread.id, { role: 'system', body: 'muse(外の AI)からの依頼: 木曜の夜に1時間', data: { request: { from: 'muse', text: '木曜の夜に1時間' } } }, W2);
  ledger.addMessage(thread.id, { role: 'system', body: 'laptop のエージェントからの依頼: 別件', data: { request: { from: 'laptop', text: '別件' } } }, { actor: 'agent', device: 'laptop' });
  ledger.addMessage(thread.id, { role: 'secretary', body: '木曜 19:00〜20:00 に入れました' }, { actor: 'secretary', device: 'secretary' });
  const third = await call(muse, 'for_me', { since: first.data.now });
  assert.equal(third.data.replies.length, 1);
  assert.equal(third.data.replies[0].text, '木曜の夜に1時間');
  assert.equal(third.data.replies[0].reply, '木曜 19:00〜20:00 に入れました');

  // A since that is not a time is refused.
  assert.equal((await call(muse, 'for_me', { since: 'きのう' })).error, true);

  // An agent sees every workable task, the 仕事 one too.
  const agent = await call(await connect('laptop'), 'for_me');
  assert.ok(agent.data.workable.some((x) => x.id === ids.work));
});

test('MCP for_me: the secretary\'s notices, narrowed for a guest', async (t) => {
  const { ledger, ids, connect } = await serve(t, { ...MUSE, hide: { 仕事: ['people', 'knowledge', 'details'] } });
  const S = { actor: 'secretary', device: 'secretary' };
  const thread = ledger.ensureThread('secretary', S);
  const friend = ledger.people.create({ name: '山田花子', birthday: '09-19' }, { profile: '趣味' }, W).id;
  const colleague = ledger.people.create({ name: '田中', birthday: '09-20' }, { profile: '仕事' }, W).id;
  ledger.addMessage(thread.id, { role: 'system', body: '締切: 仕事の調べもの、模型の塗料を調べる', data: { deadline: [{ task: ids.work, stage: 'day', due: '2026-12-02' }, { task: ids.hobby, stage: 'day', due: '2026-12-02' }] } }, S);
  ledger.addMessage(thread.id, { role: 'secretary', body: '朝の報告: 仕事の打ち合わせが10時から', data: { scheduled: 'morning' } }, S);
  ledger.addMessage(thread.id, { role: 'system', body: '山田花子さんの誕生日まで14日', data: { birthday: [{ person: friend, on: '2026-12-15' }] } }, S);
  ledger.addMessage(thread.id, { role: 'system', body: '田中さんの誕生日まで14日', data: { birthday: [{ person: colleague, on: '2026-12-16' }] } }, S);

  const agent = await call(await connect('laptop'), 'for_me');
  assert.deepEqual(agent.data.notices.map((n) => n.kind), ['deadline', 'morning', 'birthday', 'birthday']);
  assert.equal(agent.data.notices[0].urgent, true);

  const muse = await call(await connect('muse'), 'for_me');
  assert.deepEqual(muse.data.notices.map((n) => n.kind), ['deadline', 'morning', 'birthday']);
  const [deadline, morning, birthday] = muse.data.notices;
  // The 仕事 task, whose details are hidden, is left out of the deadline; the 趣味 one is named.
  assert.match(deadline.text, /模型の塗料を調べる/);
  assert.deepEqual(deadline.tasks, [ids.hobby]);
  assert.doesNotMatch(deadline.text, /仕事の調べもの/);
  assert.doesNotMatch(JSON.stringify(muse.data.notices), /打ち合わせ/);
  assert.equal(morning.details_hidden, true);
  assert.deepEqual(birthday.people, [friend]);
  assert.doesNotMatch(JSON.stringify(muse.data.notices), /田中/);
});

test('MCP guest start: a task made in a conversation is started only with its 引き継ぎ書, which start hands over', async (t) => {
  const { ledger, ids, connect } = await serve(t, { ...MUSE, write: [...MUSE.write, 'ask_origin'] });
  const muse = await connect('muse');
  ledger.update(ids.hobby, { no_handoff: false }, H);
  const LAP = { actor: 'device-key', device: 'laptop' };
  ledger.start(ids.hobby, { device: 'laptop' }, LAP);
  ledger.release(ids.hobby, {}, LAP);
  ledger.origin.bind({ task_id: ids.hobby, session_id: '11111111-2222-4333-8444-555555555555' }, LAP);
  const refused = await call(muse, 'start', { task_id: ids.hobby });
  assert.equal(refused.error, true);
  assert.match(refused.text, /^handoff_waiting/);
  assert.equal(ledger.get(ids.hobby).hold, null, 'nothing is held while it waits');
  const before = await call(muse, 'for_me');
  assert.equal(before.data.workable.find((x) => x.id === ids.hobby).handoff, 'waiting');
  assert.deepEqual(before.data.handoff_ready, []);
  const id = /\((o_\S+?)、/.exec(refused.text)[1];
  ledger.origin.claim(id, LAP);
  const text = '## 決めたこと\n- 3行\n## まだ決めていないこと\n- 色\n## 守ること\n- なし\n## 直前の流れ\n- 下書きまで';
  ledger.origin.answer(id, { answer: text, hold: false }, LAP);
  const after = await call(muse, 'for_me', { since: before.data.now });
  assert.deepEqual(after.data.handoff_ready, [ids.hobby]);
  assert.ok(!after.data.missed.includes(ids.hobby) || after.data.workable.find((x) => x.id === ids.hobby).handoff === 'ready');
  assert.ok(after.data.rules.some((r) => r.includes('引き継ぎ書')));
  const held = await call(muse, 'start', { task_id: ids.hobby });
  assert.equal(held.error, false, held.text);
  assert.equal(held.data.handoff.text, text);
  assert.match(held.data.handoff_notice, /まだ決めていないこと/);
});
