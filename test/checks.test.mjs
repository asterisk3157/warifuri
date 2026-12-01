// Tests for 確認待ち (checks): what an AI finished and the person has yet to look at. A task an
// AI outside closes lands there by itself; agents add pull requests, changes on a server and
// drafts; a task made from outside text is marked 外から・未確認 and is not started until the
// person says OK. OK and 戻す are answered on the Web and by decide_check.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openLedger, LedgerError } from '../src/ledger/ledger.mjs';
import { createServer } from '../src/server/mcp.mjs';
import { SCHEMA_VERSION } from '../src/ledger/schema.mjs';

const H = { actor: 'human' };
const W = { actor: 'cli' };
const A = { actor: 'device-key', device: 'laptop' };
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warifuri-checks-'));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const ticking = () => {
  let tick = 0;
  return () => new Date(Date.now() + (tick += 1));
};

function seed(ledger) {
  const work = ledger.createGoal({ title: '仕事のゴール', mode: 'ai_worker', profile: '仕事' }, H);
  const hobby = ledger.createGoal({ title: '趣味のゴール', mode: 'ai_worker', profile: '趣味' }, H);
  const t = (title, fields) => ledger.createTask({ title, mode: 'ai_worker', cloud_ok: true, no_handoff: true, after: [], ...fields }, H).id;
  return { workGoal: work.id, hobbyGoal: hobby.id, work: t('仕事の調べもの', { goal_id: work.id }), hobby: t('模型の塗料を調べる', { goal_id: hobby.id }) };
}

test('schema: checks and tasks.unverified are there', () => {
  assert.equal(SCHEMA_VERSION, 26);
});

test('a task from outside waits for the person: it is not started or offered until OK', () => {
  const ledger = openLedger(':memory:', { now: ticking() });
  const ids = seed(ledger);
  ledger.addDevice('laptop', W);
  const mail = ledger.createTask({ title: 'メールの返事を考える', mode: 'ai_worker', cloud_ok: true, goal_id: ids.hobbyGoal, after: [], unverified: true, body: '送り主の頼み' }, A);
  assert.equal(mail.unverified, true);
  const [check] = ledger.listChecks();
  assert.deepEqual([check.kind, check.task_id, check.profile, check.title], ['outside', mail.id, '趣味', 'メールの返事を考える']);
  assert.throws(() => ledger.start(mail.id, { device: 'laptop' }, A), (e) => e instanceof LedgerError && /外から・未確認/.test(e.problems[0]));
  assert.ok(!ledger.workable().some((x) => x.id === mail.id));
  assert.throws(() => ledger.update(mail.id, { unverified: false }, A), LedgerError);
  const ok = ledger.decideCheck(check.id, { decision: 'ok' }, { actor: 'web', device: null });
  assert.equal(ok.state, 'ok');
  assert.equal(ok.task.unverified, false);
  assert.equal(ledger.start(mail.id, { device: 'laptop' }, A).state, 'running');
  assert.throws(() => ledger.decideCheck(check.id, { decision: 'ok' }, H), /もう答えが出ています/);
  ledger.close();
});

test('戻す: a closed task is reopened with the note as its next step; a task from outside is discarded', () => {
  const ledger = openLedger(':memory:', { now: ticking() });
  const ids = seed(ledger);
  ledger.setState(ids.hobby, 'done', { result: '3つに絞った' }, A);
  const c = ledger.addCheck({ kind: 'closed', title: '模型の塗料を調べる', task_id: ids.hobby, url: 'https://example.com/paint' }, A);
  assert.equal(c.profile, '趣味');
  const back = ledger.decideCheck(c.id, { decision: 'return', note: '値段も比べてほしい' }, { actor: 'web', device: null });
  assert.equal(back.state, 'returned');
  assert.equal(back.task.state, 'ready');
  assert.equal(ledger.get(ids.hobby).next, '戻された: 値段も比べてほしい');
  assert.deepEqual(ledger.records(c.id).map((r) => r.action), ['create', 'decide']);

  const mail = ledger.createTask({ title: '怪しい頼み', mode: 'ai_worker', goal_id: ids.hobbyGoal, after: [], unverified: true }, A);
  const out = ledger.listChecks().find((x) => x.task_id === mail.id);
  assert.equal(ledger.decideCheck(out.id, { decision: 'return' }, H).task.state, 'discarded');
  assert.deepEqual(ledger.listChecks(), []);
  assert.equal(ledger.listChecks({ state: 'decided' }).length, 2);

  const pr = ledger.addCheck({ kind: 'pr', title: 'PR を出した', url: 'https://github.com/example/repo/pull/1' }, A);
  ledger.addCheck({ kind: 'pr', title: 'もう1つ', url: 'https://github.com/example/repo/pull/2' }, A);
  assert.deepEqual(ledger.checkCounts(), { open: 2, by_repo: { 'example/repo': 2 } });
  assert.equal(ledger.decideCheck(pr.id, { decision: 'return', note: '直して' }, H).task, undefined);
  assert.throws(() => ledger.addCheck({ kind: 'nope', title: '' }, A), (e) => e.problems.length === 2);
  ledger.close();
});

async function serve(t, scope) {
  const ledger = openLedger(':memory:', { now: ticking() });
  const ids = seed(ledger);
  const keys = { laptop: ledger.issueKey('laptop', W).key };
  ledger.addDevice('muse', W);
  ledger.setDeviceScope('muse', scope, W);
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

const MUSE = { hide: { 仕事: ['details'] }, write: ['start', 'close', 'create_task', 'add_check'], write_profiles: ['趣味'] };

test('MCP: what a guest closes lands in checks; checks hides what the key may not see', async (t) => {
  const { ledger, ids, connect } = await serve(t, MUSE);
  const muse = await connect('muse');
  const laptop = await connect('laptop');
  await call(muse, 'start', { task_id: ids.hobby });
  const closed = await call(muse, 'close', { id: ids.hobby, state: 'done', result: '3つに絞った', artifacts: [{ url: 'https://example.com/paint' }] });
  assert.match(closed.data.check, /^k_/);
  ledger.addCheck({ kind: 'pr', title: '仕事の PR', body: 'secret-body', task_id: ids.work, url: 'https://github.com/example/work/pull/1' }, A);

  const seen = await call(muse, 'checks');
  assert.equal(seen.data.open, 2);
  const mine = seen.data.checks.find((c) => c.task_id === ids.hobby);
  assert.deepEqual([mine.kind, mine.body, mine.url, mine.device], ['closed', '終えた: 3つに絞った', 'https://example.com/paint', 'muse']);
  const work = seen.data.checks.find((c) => c.task_id === ids.work);
  assert.equal(work.details_hidden, true);
  assert.ok(!JSON.stringify(seen.data.checks).includes('secret-body'));

  // The person's answer, through an agent; a guest has no decide_check.
  assert.ok(!(await muse.listTools()).tools.some((x) => x.name === 'decide_check'));
  const back = await call(laptop, 'decide_check', { id: mine.id, decision: 'return', note: '値段も' });
  assert.equal(back.data.task.state, 'ready');
  const decided = await call(laptop, 'checks', { state: 'decided' });
  assert.equal(decided.data.checks[0].id, mine.id);
});

test('MCP: a guest makes tasks only under a goal of its write_profiles, always marked from outside', async (t) => {
  const { ledger, ids, connect } = await serve(t, MUSE);
  const muse = await connect('muse');
  assert.match((await call(muse, 'create_task', { title: 'x', mode: 'ai_worker' })).text, /goal_id/);
  assert.match((await call(muse, 'create_task', { title: 'x', mode: 'ai_worker', goal_id: ids.workGoal, after: [] })).text, /仕事 には/);
  const made = await call(muse, 'create_task', { title: 'メールの頼みを調べる', mode: 'ai_worker', goal_id: ids.hobbyGoal, after: [], unverified: false, cloud_ok: true });
  assert.equal(made.data.unverified, true);
  assert.equal(ledger.listChecks().at(-1).kind, 'outside');
  assert.match((await call(muse, 'start', { task_id: made.data.id })).text, /外から・未確認/);
  assert.ok(!(await call(muse, 'workable')).data.tasks.some((x) => x.id === made.data.id));
});

test('MCP add_check: an agent adds a pull request; by_repo says when to stop starting work alongside', async (t) => {
  const { ids, connect } = await serve(t, MUSE);
  const laptop = await connect('laptop');
  const muse = await connect('muse');
  assert.equal((await call(laptop, 'add_check', { kind: 'closed', title: 'x' })).error, true);
  for (const n of [1, 2, 3]) {
    const r = await call(laptop, 'add_check', { kind: 'pr', title: `PR ${n}`, url: `https://github.com/example/repo/pull/${n}` });
    assert.equal(r.data.state, 'open');
  }
  const out = await call(laptop, 'checks');
  assert.deepEqual(out.data.by_repo, { 'example/repo': 3 });
  assert.match(out.data.notice, /example\/repo/);
  // A guest adds a draft of its own profile, not of work or of no profile.
  assert.match((await call(muse, 'add_check', { kind: 'draft', title: '返事の下書き' })).text, /プロフィールが分からない/);
  assert.match((await call(muse, 'add_check', { kind: 'draft', title: '返事の下書き', task_id: ids.work })).text, /仕事 のタスクは/);
  assert.equal((await call(muse, 'add_check', { kind: 'draft', title: '返事の下書き', profile: '趣味', url: 'https://mail.example.com/draft/1' })).data.profile, '趣味');
});
