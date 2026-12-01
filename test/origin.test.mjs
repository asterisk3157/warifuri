// Tests for 元の会話への質問 (原則26): an AI outside asks the conversation that started a task,
// the device that holds the conversation answers it without tools, and the answer reaches the
// AI outside only once the person said OK on the Web screens.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openLedger, LedgerError } from '../src/ledger/ledger.mjs';
import { createServer } from '../src/server/mcp.mjs';
import { ASKS_PER_TASK_DAY } from '../src/ledger/origin.mjs';
import { startsIn, bindStarts } from '../src/client/origin-bind.mjs';
import {
  promptFor, folderRefusal, screen, initProblem, outcome, runRound, serverApi, inspect, quoted, readConfig, OFF_FILE,
  lighten, lightTokens, checkLogin, loginDaysLeft, bindByHand,
} from '../src/client/origin.mjs';
import { decideBrief, loginLine } from '../src/client/brief-hook.mjs';

const H = { actor: 'human' };
const W = { actor: 'cli' };
const WEB = { actor: 'web', device: null };
const MAC = { actor: 'device-key', device: 'mac' };
const SID = '11111111-2222-4333-8444-555555555555';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warifuri-origin-'));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

function clock(start = Date.parse('2026-12-01T03:00:00Z')) {
  let at = start;
  const now = () => new Date((at += 1));
  now.forward = (ms) => { at += ms; };
  return now;
}

const MUSE = { hide: { 仕事: ['people', 'knowledge', 'details'] }, write: ['note', 'prep', 'start', 'release', 'close', 'ask_origin'], write_profiles: ['趣味'] };

function seed(ledger) {
  const work = ledger.createGoal({ title: '仕事のゴール', mode: 'ai_worker', profile: '仕事' }, H);
  const hobby = ledger.createGoal({ title: '趣味のゴール', mode: 'ai_worker', profile: '趣味' }, H);
  const t = (title, fields) => ledger.createTask({ title, mode: 'ai_worker', cloud_ok: true, after: [], ...fields }, H).id;
  const ids = { work: t('仕事の調べもの', { goal_id: work.id }), hobby: t('サイトの置き場を決める', { goal_id: hobby.id }), loose: t('プロフィールなし', {}) };
  ledger.addDevice('mac', W);
  ledger.addDevice('muse', W);
  ledger.setDeviceScope('muse', MUSE, W);
  return ids;
}

// The device starts the task in its conversation, and its stop hook binds the conversation.
function startAndBind(ledger, taskId, sessionId = SID) {
  ledger.start(taskId, { device: 'mac' }, MAC);
  return ledger.origin.bind({ task_id: taskId, session_id: sessionId, cwd: '/home/user/site' }, MAC);
}

test('ledger: a task is bound only to a conversation of the device that started it', () => {
  const ledger = openLedger(':memory:', { now: clock() });
  const ids = seed(ledger);
  assert.throws(() => ledger.origin.bind({ task_id: ids.hobby, session_id: SID }, MAC), /持っていない/);
  assert.equal(startAndBind(ledger, ids.hobby).bound, true);
  assert.equal(ledger.origin.bind({ task_id: ids.hobby, session_id: SID }, MAC).bound, false, 'the same binding again changes nothing');
  assert.throws(() => ledger.origin.bind({ task_id: ids.hobby, session_id: 'not-a-uuid' }, MAC), /UUID/);
  assert.equal(ledger.origin.sessionsOf(ids.hobby)[0].session_id, SID);
  ledger.close();
});

test('ledger: who may ask, and the limits', () => {
  const now = clock();
  const ledger = openLedger(':memory:', { now });
  const ids = seed(ledger);
  const muse = { actor: 'oauth:muse', device: 'muse' };
  assert.throws(() => ledger.origin.ask({ task_id: ids.hobby, question: '置き場は？' }, muse), /始めた会話が分かりません/);
  startAndBind(ledger, ids.hobby);
  ledger.release(ids.hobby, { next: '続き' }, MAC);
  startAndBind(ledger, ids.work, '99999999-2222-4333-8444-555555555555');
  assert.throws(() => ledger.origin.ask({ task_id: ids.work, question: '何を決めた？' }, muse), /仕事 のタスクは、この鍵では聞けません/);
  assert.throws(() => ledger.origin.ask({ task_id: ids.hobby, question: '' }, muse), /質問/);
  assert.throws(() => ledger.origin.ask({ task_id: ids.hobby, question: 'あ'.repeat(1001) }, muse), /1000 文字/);
  const a = ledger.origin.ask({ task_id: ids.hobby, question: '置き場は？' }, muse);
  assert.equal(a.state, 'queued');
  assert.throws(() => ledger.origin.ask({ task_id: ids.hobby, question: 'もう1つ' }, muse), /まだ答えの出ていない質問/);
  // A key without ask_origin may not ask.
  ledger.setDeviceScope('muse', { ...MUSE, write: ['note'] }, W);
  assert.deepEqual(ledger.origin.queue('mac'), [], 'the question is refused when the device looks for it');
  assert.equal(ledger.origin.get(a.id).state, 'refused');
  ledger.setDeviceScope('muse', MUSE, W);
  // Per task and day.
  for (let i = 1; i < ASKS_PER_TASK_DAY; i += 1) {
    const b = ledger.origin.ask({ task_id: ids.hobby, question: `質問 ${i}` }, muse);
    ledger.origin.claim(b.id, MAC);
    ledger.origin.fail(b.id, { kind: 'error' }, MAC);
  }
  assert.throws(() => ledger.origin.ask({ task_id: ids.hobby, question: 'まだ聞く' }, muse), /1日 3 件まで/);
  // The records keep no text of the question.
  assert.ok(!JSON.stringify(ledger.records(a.id)).includes('置き場は'));
  ledger.close();
});

test('ledger: answered → 確認待ち; only the Web screens decide; OK reaches the asker, a return does not', () => {
  const now = clock();
  const ledger = openLedger(':memory:', { now });
  const ids = seed(ledger);
  const muse = { actor: 'oauth:muse', device: 'muse' };
  startAndBind(ledger, ids.hobby);
  const a = ledger.origin.ask({ task_id: ids.hobby, question: '置き場は？' }, muse);
  assert.deepEqual(ledger.origin.queue('mac').map((q) => q.id), [a.id]);
  assert.deepEqual(ledger.origin.queue('other'), []);
  assert.throws(() => ledger.origin.claim(a.id, { actor: 'device-key', device: 'other' }), /ありません/);
  const taken = ledger.origin.claim(a.id, MAC);
  assert.equal(taken.question, '置き場は？');
  assert.equal(taken.session_id, SID);
  const out = ledger.origin.answer(a.id, { answer: 'Cloudflare Pages に置くと決めました。', flags: ['答えの 40% が会話の文と同じです'], hold: true }, MAC);
  assert.equal(ledger.origin.forAsker('muse')[0].state, 'waiting_for_person');
  assert.equal(ledger.origin.forAsker('muse')[0].answer, undefined, 'no answer before the person says OK');
  assert.throws(() => ledger.decideCheck(out.check_id, { decision: 'ok' }, MAC), /Web の確認待ちの画面/);
  const decided = ledger.decideCheck(out.check_id, { decision: 'ok' }, WEB);
  assert.equal(decided.origin.state, 'ok');
  assert.equal(ledger.origin.forAsker('muse')[0].answer, 'Cloudflare Pages に置くと決めました。');
  assert.deepEqual(ledger.origin.forAsker('laptop'), []);
  // A returned answer never goes.
  now.forward(60_000);
  const b = ledger.origin.ask({ task_id: ids.hobby, question: '動画は？' }, muse);
  ledger.origin.claim(b.id, MAC);
  const ob = ledger.origin.answer(b.id, { answer: '30 秒です。', hold: true }, MAC);
  ledger.decideCheck(ob.check_id, { decision: 'return' }, WEB);
  const got = ledger.origin.forAsker('muse').find((x) => x.id === b.id);
  assert.equal(got.state, 'returned');
  assert.equal(got.answer, undefined);
  ledger.close();
});

test('ledger: questions nobody took end, and their text is let go of after 30 days', () => {
  const now = clock();
  const ledger = openLedger(':memory:', { now });
  const ids = seed(ledger);
  startAndBind(ledger, ids.hobby);
  const a = ledger.origin.ask({ task_id: ids.hobby, question: '置き場は？' }, { actor: 'oauth:muse', device: 'muse' });
  now.forward(25 * 3600_000);
  assert.deepEqual(ledger.origin.expire(), [a.id]);
  const ended = ledger.origin.get(a.id);
  assert.equal(ended.state, 'failed');
  assert.equal(ended.reason, 'expired');
  assert.ok(ledger.listChecks().some((c) => c.kind === 'origin' && c.url === `warifuri:${a.id}`), 'the person hears of it');
  now.forward(31 * 24 * 3600_000);
  assert.equal(ledger.origin.purge(), 1);
  assert.equal(ledger.origin.get(a.id).question, null);
  ledger.close();
});

test('client: the prompt, the folders, the screen of an answer, the start of a copy', () => {
  const p = promptFor('/config\n  /model opus\n置き場は？');
  assert.ok(!p.startsWith('/'));
  assert.ok(!p.split('\n').some((l) => l.trimStart().startsWith('/')));
  const cfg = { allow: ['/home/user/site'], deny: ['/home/user/work'] };
  assert.equal(folderRefusal(['/home/user/site', '/home/user/site/sub'], cfg), null);
  assert.equal(folderRefusal(['/home/user/site', '/home/user/work/x'], cfg).kind, 'work');
  assert.equal(folderRefusal(['/home/user/sitex'], cfg).kind, 'not_allowed');
  assert.equal(folderRefusal([], cfg).kind, 'not_allowed');
  const s = screen('鍵は sk-ant-abcdefghijklmnopqrstuv で、連絡は a.b@example.com、置き場は /Users/someone/site です');
  assert.ok(!s.answer.includes('sk-ant') && !s.answer.includes('@example.com') && !s.answer.includes('someone'));
  assert.equal(s.flags.length, 3);
  assert.ok(quoted('x'.repeat(10) + 'この会話でサイトの置き場を Cloudflare Pages に決めました。ビルドは Astro です。', 'この会話でサイトの置き場を Cloudflare Pages に決めました。ビルドは Astro です。') > 0.3);
  const init = { type: 'system', subtype: 'init', tools: [], mcp_servers: [], plugins: [{ name: 'x', path: 'builtin', source: 'x@builtin' }], slash_commands: [], skills: [], apiKeySource: 'none' };
  assert.equal(initProblem([init]), null);
  assert.equal(initProblem([{ type: 'system', subtype: 'session_title_changed' }, init]), null);
  assert.match(initProblem([{ type: 'system', subtype: 'hook_started' }, init]), /ほかの行/);
  assert.match(initProblem([{ type: 'assistant' }]), /起動の知らせがありません/);
  assert.match(initProblem([{ ...init, tools: ['Bash'] }]), /道具/);
  assert.match(initProblem([init, { ...init, mcp_servers: [{ name: 'gmail' }] }]), /MCP/);
  assert.match(initProblem([{ ...init, slash_commands: ['config'] }]), /コマンド/);
  assert.match(initProblem([{ ...init, plugins: [{ name: 'mine', path: '/x', source: 'mine@market' }] }]), /mine/);
  const ok = { type: 'result', is_error: false, result: '決めました', usage: { input_tokens: 2, cache_read_input_tokens: 10, output_tokens: 5 } };
  assert.equal(outcome({ events: [init, ok], stderr: '', timedOut: false }).answer, '決めました');
  assert.equal(outcome({ events: [init, ok], stderr: '', timedOut: true }).kind, 'timeout');
  assert.equal(outcome({ events: [{ ...init, tools: ['Read'] }, ok], stderr: '', timedOut: false }).kind, 'isolation');
  assert.equal(outcome({ events: [init, { type: 'system', subtype: 'hook_started' }, ok], stderr: '', timedOut: false }).kind, 'isolation');
  assert.equal(outcome({ events: [], stderr: 'Invalid API key · Please run /login', timedOut: false, code: 1 }).kind, 'auth');
  assert.equal(outcome({ events: [init, { type: 'result', is_error: true, result: "You've hit your usage limit" }], stderr: '', timedOut: false }).kind, 'quota');
});

test('client: the stop hook finds the starts that went through', async () => {
  const lines = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'mcp__warifuri__start', input: { task_id: 't_1', place: '/x' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: '{"id":"t_1","hold": {"device":"mac"}}' }] }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'mcp__warifuri__start', input: { task_id: 't_2' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', is_error: true, content: 'refused' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c', name: 'mcp__other__start', input: { task_id: 't_3' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c', content: '{"hold": 1}' }] } },
  ].map((l) => JSON.stringify(l));
  assert.deepEqual(startsIn(lines), ['t_1']);
  const file = path.join(tmpRoot, 'stop.jsonl');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200 }; };
  const stateFile = path.join(tmpRoot, 'bind-state.json');
  const payload = { session_id: SID, transcript_path: file, cwd: '/x' };
  const old = async () => ({ ok: false, status: 404 });
  assert.deepEqual(await bindStarts(payload, { url: 'http://s', key: 'k', stateFile, fetchImpl: old, env: {} }), []);
  assert.ok(!fs.existsSync(stateFile), 'a server without the binding leaves the conversation to be read again');
  assert.deepEqual(await bindStarts(payload, { url: 'http://s', key: 'k', stateFile, fetchImpl, env: {} }), ['t_1']);
  assert.deepEqual(sent, [{ task_id: 't_1', session_id: SID, cwd: '/x' }]);
  assert.deepEqual(await bindStarts(payload, { url: 'http://s', key: 'k', stateFile, fetchImpl, env: {} }), [], 'what was read is not read again');
  assert.deepEqual(await bindStarts(payload, { url: 'http://s', key: 'k', stateFile: null, fetchImpl, env: { WARIFURI_ORIGIN_CHILD: '1' } }), [], 'never in a copy');
});

test('end to end: the AI outside asks over MCP, the device answers over /api, the person says OK, for_me gives it', async (t) => {
  const ledger = openLedger(':memory:', { now: (() => { let i = 0; return () => new Date(Date.now() + (i += 1)); })() });
  const ids = seed(ledger);
  const keys = { mac: ledger.issueKey('mac', W).key, muse: ledger.issueKey('muse', W).key };
  const home = path.join(tmpRoot, 'home');
  fs.mkdirSync(home, { recursive: true });
  const server = createServer({ ledger, home, secretary: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = new Client({ name: 'test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    ledger.close();
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${keys.muse}` } } }));
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    return { data: res.isError ? null : res.structuredContent, text: res.content[0]?.text ?? '', error: Boolean(res.isError) };
  };

  // The device's brief names the conversation; its stop hook binds it after start.
  const brief = await fetch(`${base}/api/brief?dir=${encodeURIComponent('/home/user/site')}&session=${SID}&source=startup`, { headers: { authorization: `Bearer ${keys.mac}` } });
  assert.equal(brief.status, 200);
  assert.equal((await call('ask_origin', { task_id: ids.hobby, question: '置き場は？' })).error, true, 'no conversation is known yet');
  ledger.start(ids.hobby, { device: 'mac' }, { actor: 'device-key', device: 'mac' });
  const bound = await fetch(`${base}/api/origin/bind`, { method: 'POST', headers: { authorization: `Bearer ${keys.mac}`, 'content-type': 'application/json' }, body: JSON.stringify({ task_id: ids.hobby, session_id: SID, cwd: '/home/user/site' }) });
  assert.equal(bound.status, 200);
  // A guest key may not use the device's API.
  assert.equal((await fetch(`${base}/api/origin/queue`, { headers: { authorization: `Bearer ${keys.muse}` } })).status, 403);

  const work = await call('ask_origin', { task_id: ids.work, question: '何を決めた？' });
  assert.equal(work.error, true);
  const asked = await call('ask_origin', { task_id: ids.hobby, question: 'サイトの置き場は何に決めましたか' });
  assert.equal(asked.data.state, 'queued');

  // The device: its own settings and a conversation of an allowed folder.
  const projects = path.join(tmpRoot, 'projects');
  fs.mkdirSync(path.join(projects, '-home-user-site'), { recursive: true });
  fs.writeFileSync(path.join(projects, '-home-user-site', `${SID}.jsonl`), [
    { type: 'user', cwd: '/home/user/site', message: { content: 'サイトは Cloudflare Pages に置く' } },
    { type: 'assistant', cwd: '/home/user/site', message: { content: [{ type: 'text', text: '了解' }], usage: { input_tokens: 10, output_tokens: 2 } } },
  ].map((l) => JSON.stringify(l)).join('\n'));
  assert.deepEqual(inspect(path.join(projects, '-home-user-site', `${SID}.jsonl`)).cwds, ['/home/user/site']);
  const mac = path.join(tmpRoot, 'mac');
  fs.mkdirSync(mac, { recursive: true });
  fs.writeFileSync(path.join(mac, 'origin.json'), JSON.stringify({ claude: '/bin/false', allow: ['/home/user/site'], deny: ['/home/user/work'] }));
  const runs = [];
  const fakeRun = async (o) => {
    runs.push(o);
    return {
      timedOut: false, code: 0, stderr: '',
      events: [
        { type: 'system', subtype: 'init', tools: [], mcp_servers: [], plugins: [], slash_commands: [], skills: [], apiKeySource: 'none' },
        { type: 'result', is_error: false, result: 'Cloudflare Pages に置くと決めました。連絡先は x@example.com です。', usage: { input_tokens: 5, output_tokens: 9 } },
      ],
    };
  };
  const api = serverApi({ url: base, key: keys.mac });
  const versions = [];
  const round = await runRound({ home: mac, api, projects, selfTest: async (cfg, v) => { versions.push(v); return null; }, run: fakeRun, version: () => 'v1', loginEnds: () => null });
  assert.equal(round.answered[0].state, 'answered');
  assert.ok(!runs[0].prompt.startsWith('/'));
  assert.ok(runs[0].prompt.includes('サイトの置き場は何に決めましたか'));

  // The guest sees nothing of it before the person's word: not in checks, not in for_me.
  const before = await call('for_me');
  assert.equal(before.data.origin[0].state, 'waiting_for_person');
  assert.equal(before.data.origin[0].answer, undefined);
  assert.ok(!before.data.checks.items.some((c) => c.kind === 'origin'));
  assert.ok(!(await call('checks')).data.checks.some((c) => c.kind === 'origin'));

  const check = ledger.listChecks().find((c) => c.kind === 'origin');
  const shown = ledger.origin.get(ledger.origin.recent()[0].id);
  assert.ok(shown.answer.includes('[メールアドレスを伏せた]'));
  assert.ok(shown.flags.some((f) => f.includes('メールアドレス')));
  ledger.decideCheck(check.id, { decision: 'ok' }, WEB);
  const got = await call('for_me');
  assert.equal(got.data.origin[0].state, 'ok');
  assert.match(got.data.origin[0].answer, /Cloudflare Pages/);

  // Turned off on the device: the next question is refused with why.
  fs.writeFileSync(path.join(mac, OFF_FILE), 'x');
  assert.equal(readConfig(mac).on, false);
  ledger.start(ids.hobby, { device: 'mac' }, { actor: 'device-key', device: 'mac' });
  const again = await call('ask_origin', { task_id: ids.hobby, question: 'もう1つ' });
  assert.equal(again.data.state, 'queued');
  const off = await runRound({ home: mac, api, projects, selfTest: async () => null, run: fakeRun, version: () => 'v1', loginEnds: () => null });
  assert.equal(off.off, true);
  assert.equal(ledger.origin.get(again.data.id).reason, 'off');
  assert.equal(runs.length, 1);
});

test('client: a conversation with a work folder anywhere in it is refused', async () => {
  const ledger = openLedger(':memory:', { now: clock() });
  const ids = seed(ledger);
  startAndBind(ledger, ids.hobby);
  const a = ledger.origin.ask({ task_id: ids.hobby, question: '置き場は？' }, { actor: 'oauth:muse', device: 'muse' });
  const projects = path.join(tmpRoot, 'projects-work');
  fs.mkdirSync(path.join(projects, 'x'), { recursive: true });
  fs.writeFileSync(path.join(projects, 'x', `${SID}.jsonl`), [
    { type: 'user', cwd: '/home/user/site', message: { content: 'a' } },
    { type: 'user', cwd: '/home/user/work/client', message: { content: 'b' } },
  ].map((l) => JSON.stringify(l)).join('\n'));
  const mac = path.join(tmpRoot, 'mac-work');
  fs.mkdirSync(mac, { recursive: true });
  fs.writeFileSync(path.join(mac, 'origin.json'), JSON.stringify({ claude: '/bin/false', allow: ['/home/user'], deny: ['/home/user/work'] }));
  const api = {
    queue: async () => ledger.origin.queue('mac'),
    claim: async (id) => ledger.origin.claim(id, MAC),
    answer: async (id, b) => ledger.origin.answer(id, b, MAC),
    fail: async (id, b) => ledger.origin.fail(id, b, MAC),
  };
  let ran = false;
  await runRound({ home: mac, api, projects, selfTest: async () => null, run: async () => { ran = true; return {}; }, version: () => 'v1', loginEnds: () => null });
  assert.equal(ran, false);
  assert.equal(ledger.origin.get(a.id).state, 'refused');
  assert.equal(ledger.origin.get(a.id).reason, 'work');
  assert.ok(LedgerError);
  ledger.close();
});

test('client: the light copy keeps the words and one line per tool, and the chain of parents', () => {
  const big = 'x'.repeat(50_000);
  const src = [
    { type: 'user', uuid: 'u1', parentUuid: null, sessionId: 'old', cwd: '/a', message: { role: 'user', content: 'サイトは Pages に置く' } },
    { type: 'attachment', uuid: 'a1', parentUuid: 'u1', attachment: { type: 'prompt_snapshot', text: big } },
    { type: 'assistant', uuid: 'r1', parentUuid: 'a1', sessionId: 'old', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: big }] } },
    { type: 'assistant', uuid: 'r2', parentUuid: 'r1', sessionId: 'old', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat .env', description: '設定を読む' } }] } },
    { type: 'user', uuid: 'u2', parentUuid: 'r2', sessionId: 'old', toolUseResult: { stdout: 'TOKEN=ghp_secret' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'TOKEN=ghp_secret' + big }] } },
    { type: 'assistant', uuid: 'r3', parentUuid: 'u2', sessionId: 'old', message: { role: 'assistant', content: [{ type: 'text', text: '決めました' }] } },
    { type: 'file-history-snapshot', snapshot: {} },
  ].map((l) => JSON.stringify(l));
  const out = lighten(src, 'new').map((l) => JSON.parse(l));
  assert.deepEqual(out.map((d) => d.uuid), ['u1', 'r2', 'u2', 'r3']);
  assert.equal(out[1].parentUuid, 'u1', 'the lines left out are skipped in the chain');
  assert.ok(out.every((d) => d.sessionId === 'new'));
  assert.deepEqual(out[1].message.content[0].input, { 用途: 'Bash: 設定を読む' });
  assert.equal(out[2].message.content[0].content, '(省略)');
  assert.ok(!JSON.stringify(out).includes('ghp_secret'), 'no tool output, so no key in it');
  assert.ok(lightTokens(lighten(src, 'new')) < 13000);
  const pasted = lighten([JSON.stringify({ type: 'user', uuid: 'p', parentUuid: null, message: { role: 'user', content: 'y'.repeat(50_000) } })], 'n');
  assert.match(JSON.parse(pasted[0]).message.content, /長い貼り付けのため、残り 48000 文字を省略/);
});

test('client: how long the sign-in lasts, kept on the machine, sent to the server, said in the brief', async () => {
  const home = path.join(tmpRoot, 'login');
  fs.mkdirSync(home, { recursive: true });
  const now = new Date('2026-12-20T00:00:00Z');
  const sent = [];
  const ends = await checkLogin({ home, cfg: { claude: '/bin/false' }, api: { login: async (b) => { sent.push(b); } }, loginEndsOf: () => new Date('2026-12-30T02:00:00Z'), now: () => now });
  assert.equal(ends, '2026-12-30T02:00:00.000Z');
  assert.deepEqual(sent, [{ ends: '2026-12-30T02:00:00.000Z' }]);
  await checkLogin({ home, cfg: { claude: '/bin/false' }, api: { login: async (b) => { sent.push(b); } }, loginEndsOf: () => { throw new Error('asked again'); }, now: () => new Date(now.getTime() + 60_000) });
  assert.equal(sent.length, 1, 'once an hour');
  const left = loginDaysLeft(home, now);
  assert.equal(left.days, 10);
  assert.match(loginLine(left), /あと 10 日\(12\/30 まで\)/);
  assert.equal(loginLine({ days: 20, ends: new Date() }), null);
  const fetchImpl = async () => ({ status: 200, json: async () => ({ place: { id: 'p' }, text: '作業フォルダ: x' }) });
  const out = JSON.parse(await decideBrief({ cwd: '/x', session_id: SID }, { url: 'http://s', key: 'k', login: left }, { fetchImpl, env: {} }));
  assert.match(out.hookSpecificOutput.additionalContext, /作業フォルダ: x\n\nClaude のサインインはあと 10 日/);
  const down = JSON.parse(await decideBrief({ cwd: '/x' }, { url: 'http://s', key: 'k', login: left }, { fetchImpl: async () => { throw new Error('down'); }, env: {} }));
  assert.match(down.hookSpecificOutput.additionalContext, /サインインはあと 10 日/);
});

test('binding by hand: a conversation from before the stop hook, checked on the device and in the ledger', async () => {
  const ledger = openLedger(':memory:', { now: clock() });
  const ids = seed(ledger);
  const OTHER = '33333333-2222-4333-8444-555555555555';
  // The ledger: a task of a profile some key may ask about, not work, not without a profile.
  assert.throws(() => ledger.origin.bindByHand({ task_id: ids.work, session_id: SID }, MAC), /元の会話に聞ける鍵がない/);
  assert.throws(() => ledger.origin.bindByHand({ task_id: ids.loose, session_id: SID }, MAC), /プロフィールの付いていない/);
  const out = ledger.origin.bindByHand({ task_id: ids.hobby, session_id: SID, cwd: '/home/user/site' }, MAC);
  assert.equal(out.bound, true);
  assert.equal(ledger.origin.bindByHand({ task_id: ids.hobby, session_id: SID }, MAC).bound, false);
  assert.throws(() => ledger.origin.bindByHand({ task_id: ids.hobby, session_id: OTHER }, MAC), /force/);
  const replaced = ledger.origin.bindByHand({ task_id: ids.hobby, session_id: OTHER, force: true }, MAC);
  assert.deepEqual(replaced.replaced, [SID]);
  assert.deepEqual(ledger.origin.sessionsOf(ids.hobby).map((b) => b.session_id), [OTHER]);
  assert.ok(ledger.records(ids.hobby).some((r) => r.entity === 'origin' && r.action === 'bind' && r.changes.by_hand));
  // The question goes to the conversation bound by hand.
  const a = ledger.origin.ask({ task_id: ids.hobby, question: '置き場は？' }, { actor: 'oauth:muse', device: 'muse' });
  assert.equal(ledger.origin.claim(a.id, MAC).session_id, OTHER);

  // The device: the conversation must be here, its folders allowed and none denied.
  const projects = path.join(tmpRoot, 'projects-bind');
  fs.mkdirSync(path.join(projects, 'x'), { recursive: true });
  const write = (sid, cwds) => fs.writeFileSync(path.join(projects, 'x', `${sid}.jsonl`), cwds.map((c) => JSON.stringify({ type: 'user', cwd: c, message: { content: 'a' } })).join('\n'));
  write(SID, ['/home/user/site']);
  write(OTHER, ['/home/user/site', '/home/user/work/a']);
  const mac = path.join(tmpRoot, 'mac-bind');
  fs.mkdirSync(mac, { recursive: true });
  const sent = [];
  const api = { bindByHand: async (b) => { sent.push(b); return { bound: true } } };
  assert.match((await bindByHand({ home: mac, api, taskId: ids.hobby, sessionId: SID, projects })).problem, /origin\.json/);
  fs.writeFileSync(path.join(mac, 'origin.json'), JSON.stringify({ claude: '/bin/false', allow: ['/home/user'], deny: ['/home/user/work'] }));
  assert.match((await bindByHand({ home: mac, api, taskId: ids.hobby, sessionId: OTHER, projects })).problem, /仕事のフォルダ/);
  assert.match((await bindByHand({ home: mac, api, taskId: ids.hobby, sessionId: '44444444-2222-4333-8444-555555555555', projects })).problem, /記録が、この機械にありません/);
  assert.deepEqual(await bindByHand({ home: mac, api, taskId: ids.hobby, sessionId: SID, force: true, projects }), { bound: true });
  assert.deepEqual(sent, [{ task_id: ids.hobby, session_id: SID, cwd: '/home/user/site', force: true }]);
  ledger.close();
});

test('ledger: an answer with nothing found in it goes to the asker at once; a key or a mail address still waits', () => {
  const ledger = openLedger(':memory:', { now: clock() });
  const ids = seed(ledger);
  const muse = { actor: 'oauth:muse', device: 'muse' };
  startAndBind(ledger, ids.hobby);
  const a = ledger.origin.ask({ task_id: ids.hobby, question: '置き場は？' }, muse);
  ledger.origin.claim(a.id, MAC);
  const out = ledger.origin.answer(a.id, { answer: 'Cloudflare Pages です。', flags: [], hold: false }, MAC);
  assert.equal(out.state, 'ok');
  assert.ok(!ledger.listChecks().some((c) => c.kind === 'origin'), 'no check for the person');
  const got = ledger.origin.forAsker('muse')[0];
  assert.equal(got.answer, 'Cloudflare Pages です。');
  assert.equal(ledger.origin.get(a.id).decided_by, 'auto');
  assert.ok(ledger.records(a.id).some((r) => r.action === 'answer' && r.changes.auto), 'kept in the records');
  // The device said nothing, but the ledger finds a key: it waits.
  const b = ledger.origin.ask({ task_id: ids.hobby, question: '鍵は？' }, muse);
  ledger.origin.claim(b.id, MAC);
  assert.equal(ledger.origin.answer(b.id, { answer: 'これです ghp_abcdefghijklmnopqrstuvwxyz0123', hold: false }, MAC).state, 'answered');
  assert.ok(ledger.origin.get(b.id).flags.includes('鍵らしい文字列が残っています'));
  ledger.decideCheck(ledger.origin.get(b.id).check_id, { decision: 'return' }, WEB);
  // An old device that sends no hold: any flag holds it.
  const c = ledger.origin.ask({ task_id: ids.hobby, question: 'もう1つ' }, muse);
  ledger.origin.claim(c.id, MAC);
  assert.equal(ledger.origin.answer(c.id, { answer: 'はい', flags: ['何か'] }, MAC).state, 'answered');
  assert.equal(screen('ふつうの答え').hold, false);
  assert.equal(screen('a@example.com に').hold, true);
  assert.equal(screen('/Users/someone/site です').hold, false, 'a shortened home path alone does not hold');
  ledger.close();
});

test('client and ledger: a task made in a conversation is bound to it, as a started one is', () => {
  const T = 't_20261201030000_abcdef';
  const lines = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'mcp__warifuri__create_task', input: { title: '紹介文' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: `{"id":"${T}","title":"紹介文","hold":null}` }] }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'mcp__warifuri__create_task', input: { title: '断られる' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', is_error: true, content: `{"id":"t_20261201030000_zzzzzz","hold":null}` }] } },
  ].map((l) => JSON.stringify(l));
  assert.deepEqual(startsIn(lines), [T]);
  const ledger = openLedger(':memory:', { now: clock() });
  seed(ledger);
  const goal = ledger.board({}).goals?.find?.((g) => g.profile === '趣味');
  const made = ledger.createTask({ title: '紹介文', mode: 'ai_worker', cloud_ok: true, after: [], ...(goal ? { goal_id: goal.id } : {}) }, MAC);
  assert.equal(ledger.origin.bind({ task_id: made.id, session_id: SID }, MAC).bound, true);
  const other = ledger.createTask({ title: '別の機械が作った', mode: 'ai_worker', after: [] }, H);
  assert.throws(() => ledger.origin.bind({ task_id: other.id, session_id: SID }, MAC), /作っても/);
  ledger.close();
});
