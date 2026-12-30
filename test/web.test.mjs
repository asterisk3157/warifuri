// The Web screens (src/server/web.mjs): who may look (open on this machine, else a one-time
// login and a session cookie), the shapes of the read endpoints, the writes (the profile, and
// on 秘書 a message and the answer of a proposal), and that no key, token or hash ever leaves.
// The layout of the flowchart (src/web/flow.js) is checked here too.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { openLedger, LedgerError } from '../src/ledger/ledger.mjs';
import { createServer } from '../src/server/mcp.mjs';
import { checkProfile, isLoopbackHost } from '../src/server/web.mjs';
import { layoutFlow } from '../src/web/flow.js';

const ACTOR = { actor: 'human' };

// A ledger with a goal and ordered tasks, a goal-less task, places, devices (one revoked),
// held tasks, a booking, a report from the secretary, an OAuth app with live tokens, and a
// backup in home/backups.
async function start(t, options = {}) {
  let tick = 0;
  const ledger = openLedger(':memory:', { now: () => new Date(Date.now() + (tick += 1)) });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-web-'));
  fs.mkdirSync(path.join(home, 'backups'));
  fs.writeFileSync(path.join(home, 'backups', 'ledger-20261024-010203.sqlite'), '');
  fs.mkdirSync(path.join(home, 'profiles', 'hobby'), { recursive: true });
  fs.writeFileSync(path.join(home, 'profiles', 'hobby', 'profile.yaml'), 'color: "#123abc"\n');
  const goal = ledger.createGoal({ title: 'Thesis', mode: 'ai_worker', outcome: 'a draft', profile: 'research', due: '2026-12-01', due_provisional: true }, ACTOR);
  const a = ledger.createTask({ title: 'Read', mode: 'ai_worker', goal_id: goal.id }, ACTOR);
  const b = ledger.createTask({ title: 'Write', mode: 'ai_worker', goal_id: goal.id }, ACTOR);
  const c = ledger.createTask({ title: 'Gone', mode: 'ai_worker', goal_id: goal.id }, ACTOR);
  ledger.setState(c.id, 'discarded', { reason: 'no' }, ACTOR);
  ledger.link(a.id, b.id, ACTOR);
  const loose = ledger.createTask({ title: '<img src=x onerror=alert(1)>', mode: 'ai_worker' }, ACTOR);
  const hobby = ledger.createGoal({ title: 'Garden', mode: 'ai_worker', profile: 'hobby' }, ACTOR);
  ledger.createTask({ title: 'Weed', mode: 'ai_worker', goal_id: hobby.id }, ACTOR);
  const p1 = ledger.createPlace({ name: 'thesis', profile: 'research', paths: [{ device: 'laptop', path: '/home/alex/thesis' }] }, ACTOR);
  const p2 = ledger.createPlace({ name: 'misc', paths: [{ device: 'laptop', path: '/home/alex/misc' }] }, ACTOR);
  const laptop = ledger.issueKey('laptop', ACTOR);
  const desk = ledger.issueKey('desk', ACTOR);
  ledger.issueKey('lost', ACTOR);
  ledger.revokeKey('lost', ACTOR);
  ledger.start(a.id, { device: 'laptop', placeId: p1.id }, { actor: 'agent', device: 'laptop' });
  ledger.start(loose.id, { device: 'laptop', placeId: p2.id }, { actor: 'agent', device: 'laptop' });
  ledger.book({ kind: 'task', task_id: a.id, starts_at: '2026-10-25T09:00:00+09:00', ends_at: '2026-10-25T10:00:00+09:00' }, ACTOR);
  ledger.writeReport({ kind: 'nightly', title: '<b>Night</b>', body: '- on track\n- <script>x</script>' }, { actor: 'device-key', device: 'desk' });
  // An app that logged in with GitHub and chose the desk.
  const client = ledger.oauth.registerClient({ client_name: 'Test Agent', redirect_uris: ['http://localhost:9/cb'] });
  const pending = ledger.oauth.createPending({ clientId: client.client_id, redirectUri: 'http://localhost:9/cb', codeChallenge: 'c', scopes: [] });
  ledger.oauth.setPendingLogin(pending.id, 'alex');
  const { code } = ledger.oauth.approve(pending.id, 'desk', ACTOR);
  const { tokens } = ledger.oauth.exchangeCode(client.client_id, code, 'http://localhost:9/cb');

  const server = createServer({ ledger, home, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    ledger.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const secrets = [laptop.key, desk.key, ...Object.values(tokens).filter((v) => typeof v === 'string' && v.startsWith('wf'))];
  return { base, server, ledger, home, secrets, ids: { goal: goal.id, a: a.id, b: b.id, c: c.id, loose: loose.id } };
}

const get = (base, p, headers = {}) => fetch(`${base}${p}`, { headers, redirect: 'manual' });
// The login page posts the token it read after the #.
const login = (base, token, headers = {}) =>
  fetch(`${base}/web/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: JSON.stringify({ token }) });

// fetch sets Host itself; node:http sends the Host we give. Resolves to the status.
const rawStatus = (base, p, headers) =>
  new Promise((resolve, reject) => {
    http.get(`${base}${p}`, { headers }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });

test('isLoopbackHost and checkProfile', () => {
  for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]', '127.1.2.3']) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ['0.0.0.0', '192.168.1.2', 'example.org', '', undefined]) assert.equal(isLoopbackHost(h), false, String(h));
  assert.deepEqual(checkProfile({ name: ' Alex ', bio: 'a\r\nb', color: '#8FD3B2' }).values, { name: 'Alex', bio: 'a\nb', color: '#8fd3b2' });
  assert.ok(checkProfile({ name: 'x'.repeat(41), color: '#8cc4ea' }).problems);
  assert.equal(checkProfile({ name: '字'.repeat(40), color: '#8cc4ea' }).values.name.length, 40);
  assert.ok(checkProfile({ name: 'a', bio: 'b'.repeat(401), color: '#8cc4ea' }).problems);
  assert.ok(checkProfile({ name: 'a\nb', color: '#8cc4ea' }).problems);
  assert.ok(checkProfile({ name: '', color: '#8cc4ea' }).problems);
  assert.ok(checkProfile({ name: 'a', color: '#ff0000' }).problems);
  assert.ok(checkProfile({ name: 'a', color: '#8cc4ea', admin: true }).problems);
  assert.ok(checkProfile([]).problems);
});

test('open on this machine: pages and endpoints answer without a login', async (t) => {
  const { base, server } = await start(t);
  assert.equal(server.web.mode, 'open');
  const root = await get(base, '/');
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/calendar');
  for (const p of ['/calendar', '/tasks', '/server', '/secretary', '/settings']) {
    const res = await get(base, p);
    assert.equal(res.status, 200, p);
    assert.match(res.headers.get('content-type'), /text\/html/);
    assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    assert.match(await res.text(), /\/web\/app\.js/);
  }
  for (const p of ['/web/app.js', '/web/app.css', '/web/phone.css', '/web/ui.js', '/web/motion.js', '/web/flow.js', '/web/pages/tasks.js', '/web/pages/secretary.js']) {
    assert.equal((await get(base, p)).status, 200, p);
  }
  assert.equal((await get(base, '/web/api/nothing')).status, 404);
  assert.equal((await get(base, '/health')).status, 200);
});

test('open mode still refuses a forwarded request or a foreign Host (DNS rebinding)', async (t) => {
  const { base } = await start(t);
  assert.equal(await rawStatus(base, '/web/api/about', { Host: 'evil.example' }), 401);
  assert.equal(await rawStatus(base, '/web/api/about', { 'X-Forwarded-For': '203.0.113.9' }), 401);
  assert.equal(await rawStatus(base, '/calendar', { Host: 'evil.example:80' }), 401);
  assert.equal(await rawStatus(base, '/web/api/about', { Host: 'localhost:1234' }), 200);
});

test('endpoint shapes', async (t) => {
  const { base, ids } = await start(t);
  const about = await (await get(base, '/web/api/about')).json();
  // A page open since before an update sees another mark, and loads itself again.
  assert.match(about.build, /^[0-9a-f]{12}$/);
  assert.equal(about.mode, 'open');
  assert.equal(about.label, 'ローカルホスト');
  assert.match(about.mcp_url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  for (const k of ['name', 'kind', 'chip', 'memory_gb', 'os']) assert.ok(k in about.machine, k);

  const tasks = await (await get(base, '/web/api/tasks')).json();
  const thesis = tasks.goals.find((g) => g.id === ids.goal);
  assert.equal(thesis.outcome, 'a draft');
  assert.equal(thesis.due_provisional, true);
  assert.deepEqual(thesis.tasks.map((x) => x.title), ['Read', 'Write']);
  const write = thesis.tasks.find((x) => x.id === ids.b);
  assert.deepEqual(write.after, [ids.a]);
  assert.deepEqual(write.open_before, [{ id: ids.a, title: 'Read' }]);
  assert.equal(write.blocked, true);
  const read = thesis.tasks.find((x) => x.id === ids.a);
  assert.equal(read.hold.device, 'laptop');
  assert.equal(read.hold.place_name, 'thesis');
  assert.deepEqual([read.device, write.device], [{ name: 'laptop', now: true }, null]);
  // 記録の要点: newest first, who did it.
  assert.deepEqual(read.log.map((l) => [l.kind, l.by]), [['started', 'laptop'], ['created', 'human']]);
  assert.equal(read.priority, null);
  assert.equal(tasks.unassigned[0].id, ids.loose);
  assert.equal(tasks.profiles.research, '#c9ced6');
  assert.equal(tasks.profiles.hobby, '#123abc');

  const cal = await (await get(base, `/web/api/calendar?from=${encodeURIComponent('2026-10-25T00:00:00+09:00')}&to=${encodeURIComponent('2026-10-26T00:00:00+09:00')}`)).json();
  assert.equal(cal.bookings.length, 1);
  assert.equal(cal.bookings[0].task.title, 'Read');
  assert.equal(cal.bookings[0].profile, 'research');
  assert.equal((await get(base, '/web/api/calendar?from=nope')).status, 400);
  assert.equal((await get(base, '/web/api/calendar?from=2026-01-01&to=2026-06-01')).status, 400);

  const srv = await (await get(base, '/web/api/server')).json();
  assert.equal(srv.version, JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version);
  assert.equal(typeof srv.uptime_s, 'number');
  assert.match(srv.last_backup_at, /^\d{4}-/);
  assert.deepEqual(srv.devices.map((d) => d.name), ['desk', 'laptop']);
  const laptop = srv.devices.find((d) => d.name === 'laptop');
  assert.deepEqual(laptop.holds.map((h) => [h.title, h.place_name, h.path]).sort(), [
    ['<img src=x onerror=alert(1)>', 'misc', '/home/alex/misc'],
    ['Read', 'thesis', '/home/alex/thesis'],
  ]);
  assert.equal(srv.devices.find((d) => d.name === 'desk').github_login, true);

  const st = await (await get(base, '/web/api/settings')).json();
  assert.deepEqual(st.devices.map((d) => [d.name, d.secret, d.github_login]), [['desk', 'on', true], ['laptop', 'on', false], ['lost', 'revoked', false]]);
  assert.deepEqual(st.apps.map((a) => [a.client_name, a.device]), [['Test Agent', 'desk']]);
  assert.match(st.apps[0].last_token_at, /^\d{4}-/);
  assert.deepEqual(st.places.map((p) => p.name).sort(), ['misc', 'thesis']);
  // The secretary's autonomy, to look at: every kind, at ask until approvals raise it.
  assert.equal(st.autonomy.secretary, false);
  assert.equal(st.autonomy.streak, 3);
  assert.ok(st.autonomy.kinds.length > 0);
  assert.ok(st.autonomy.kinds.every((k) => k.level === 'ask' && k.approvals_in_row === 0 && [2, 3].includes(k.stage) && typeof k.label === 'string'));

  const profile = await (await get(base, '/web/api/profile')).json();
  assert.deepEqual(profile, { name: null, bio: '', color: '#8cc4ea', github: null });

  // The window is the conversation only: the report stays in the ledger.
  const sec = await (await get(base, '/web/api/secretary')).json();
  assert.match(sec.now, /^\d{4}-/);
  assert.deepEqual([sec.items, sec.threads, sec.thread], [[], {}, null]);
});

test('秘書: a calendar under a reply is a picture drawn from the bookings as they are now, the changed ones outlined', async (t) => {
  const { base, ledger } = await start(t);
  const S = { actor: 'device-key', device: 'secretary' };
  const { booking: b } = ledger.book({ kind: 'fixed', title: '定例会', starts_at: '2026-11-13T18:00:00+09:00', ends_at: '2026-11-13T21:00:00+09:00' }, S);
  const thread = ledger.ensureThread('secretary', { actor: 'web' });
  ledger.addMessage(thread.id, { role: 'secretary', body: '直しました。', data: { calendar: { from: '2026-11-11T15:00:00.000Z', to: '2026-11-18T15:00:00.000Z', marks: [b.id] } } }, S);
  // Booked after the reply: shown too, since the calendar is read when the window asks.
  ledger.book({ kind: 'fixed', title: 'ゼミ', starts_at: '2026-11-16T10:00:00+09:00', ends_at: '2026-11-16T12:00:00+09:00' }, S);
  const [msg] = (await (await get(base, '/web/api/secretary')).json()).items;
  assert.deepEqual(msg.calendar, { image: `/web/api/secretary/calendar/${msg.id}`, from: '2026-11-11T15:00:00.000Z', to: '2026-11-18T15:00:00.000Z' });
  const res = await get(base, msg.calendar.image);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^image\/svg\+xml/);
  assert.match(res.headers.get('content-security-policy'), /sandbox/);
  const svg = await res.text();
  assert.match(svg, /定例会/);
  assert.match(svg, /ゼミ/);
  assert.match(svg, /今回の変更/);
  assert.match(svg, /stroke="#E91E63"/);
  assert.equal((await get(base, '/web/api/secretary/calendar/m_none')).status, 404);
});

test('秘書: the conversation only, oldest first, with questions; reports, proposals and warifuri\'s calls stay out', async (t) => {
  const { base, ledger } = await start(t);
  const S = { actor: 'device-key', device: 'secretary' };
  ledger.writeReport({ kind: 'morning', title: 'R', body: 'b' }, S);
  const thread = ledger.ensureThread('secretary', { actor: 'web' });
  ledger.addMessage(thread.id, { role: 'system', kind: 'trigger', body: '朝の時間です', data: { job: 'morning' } }, S);
  const m = ledger.addMessage(thread.id, { role: 'secretary', body: '<b>おはようございます</b>', data: { steps: [{ kind: 'read', label: '予定を読みました' }], options: ['置いて'], scheduled: 'morning', secret: 'x' } }, S);
  ledger.addMessage(thread.id, { role: 'system', kind: 'digest', body: 'スレッドで…' }, S);
  ledger.propose({ kind: 'close_forgotten', title: '閉じる', body: '記録から' }, S);
  const a = ledger.ask({ questions: [{ header: 'タスク整理', question: 'どうしますか？', options: [{ label: '残す', description: 'd' }, { label: '閉じる' }], kind: 'close_forgotten' }] }, S);
  ledger.openThread(m.id, { actor: 'web' });
  const out = await (await get(base, '/web/api/secretary')).json();
  assert.deepEqual(out.secretary, { on: false, replying: false });
  assert.deepEqual(out.items.map((x) => [x.type, x.role ?? x.state]), [['message', 'secretary'], ['ask', 'open']]);
  const [msg, ask] = out.items;
  assert.deepEqual(Object.keys(msg).sort(), ['answer', 'body', 'calendar', 'created_at', 'files', 'files_only', 'id', 'kind', 'notice', 'options', 'request', 'role', 'scheduled', 'steps', 'type']);
  assert.equal(msg.body, '<b>おはようございます</b>', 'returned as the text it is; the page builds the DOM');
  assert.equal(msg.calendar, null);
  assert.deepEqual([msg.steps, msg.options, msg.scheduled], [[{ kind: 'read', label: '予定を読みました' }], ['置いて'], 'morning']);
  assert.deepEqual(ask, {
    type: 'ask', id: a.id, state: 'open', created_at: a.created_at, answers: [null],
    questions: [{ header: 'タスク整理', question: 'どうしますか？', multiSelect: false, options: [{ label: '残す', description: 'd' }, { label: '閉じる', description: '' }] }],
  });
  assert.equal(out.thread, thread.id);
  assert.equal(out.threads[m.id].count, 0);
  assert.ok(!JSON.stringify(out).includes('close_forgotten'), 'the autonomy kind of a question is the secretary\'s business');
  // A withdrawn question stays, with why.
  ledger.withdrawAsk(a.id, {}, S);
  const gone = (await (await get(base, '/web/api/secretary')).json()).items.find((x) => x.id === a.id);
  assert.deepEqual([gone.state, gone.withdrawn.reason], ['withdrawn', '答えが出たため']);

  const bare = openLedger(':memory:');
  const server = createServer({ ledger: bare });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    bare.close();
  });
  const empty = await (await get(`http://127.0.0.1:${server.address().port}`, '/web/api/secretary')).json();
  assert.deepEqual(empty.items, []);
});

// A chat that stores the message as the real one does, and counts the sends.
function stubChat(ledger, on = true) {
  const sent = [];
  return {
    sent,
    on,
    send(text, writer) {
      sent.push({ text, writer });
      return ledger.addMessage(ledger.ensureThread('secretary', writer).id, { role: 'user', body: text }, writer);
    },
    status: () => ({ on, replying: on && sent.length > 0, waiting: 0 }),
  };
}

test('秘書: エージェントの欄 holds the requests and their replies, apart from the conversation', async (t) => {
  const { base, ledger } = await start(t);
  const S = { actor: 'device-key', device: 'secretary' };
  assert.deepEqual(await (await get(base, '/web/api/secretary/agent')).json().then((o) => [o.thread, o.items]), [null, []], 'nothing yet');
  const main = ledger.ensureThread('secretary', { actor: 'web' });
  const agent = ledger.ensureThread('agent', S);
  ledger.addMessage(agent.id, { role: 'system', body: 'x のエージェントからの依頼: 2時間', data: { request: { from: 'x', text: '2時間', minutes: 120 } } }, { actor: 'device-key', device: 'laptop' });
  ledger.addMessage(agent.id, { role: 'secretary', body: '水曜の午前に入れました' }, S);
  ledger.addMessage(main.id, { role: 'system', body: '予定を入れました: 11/11 10:00〜12:00 資料', data: { agent_notice: { booking: 'b_x', change: 'created', thread: agent.id } } }, S);
  const out = await (await get(base, '/web/api/secretary/agent')).json();
  assert.equal(out.thread, agent.id);
  assert.deepEqual(out.items.map((x) => [x.role, x.request?.from ?? null, x.body]), [['system', 'x', 'x のエージェントからの依頼: 2時間'], ['secretary', null, '水曜の午前に入れました']]);
  assert.equal(out.items[0].request.minutes, 120);
  // The conversation shows only the one line, which points at the agents' pane; no request, no reply.
  const talk = await (await get(base, '/web/api/secretary')).json();
  assert.deepEqual(talk.items.map((x) => [x.role, x.notice, x.request]), [['system', { thread: agent.id }, null]]);
  assert.equal(talk.items[0].body, '予定を入れました: 11/11 10:00〜12:00 資料');
});

test('秘書: a message goes to the chat, JSON from this origin only, and not while the secretary is off', async (t) => {
  let chat;
  const { base, ledger } = await start(t, { chat: { on: true, send: (...a) => chat.send(...a), status: () => chat.status() } });
  chat = stubChat(ledger);
  const post = (body, headers = {}) =>
    fetch(`${base}/web/api/secretary/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  assert.equal((await post({ text: 'hi' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({ text: 'hi' }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await post('text=hi', { 'Content-Type': 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await post({ text: 1 })).status, 400);
  assert.equal((await post({ text: 'hi', to: 'x' })).status, 400);
  assert.equal(chat.sent.length, 0);
  // The ledger's rules answer for the text itself, in Japanese.
  const blank = await post({ text: '  ' });
  assert.equal(blank.status, 400);
  assert.match((await blank.json()).problems.join(' '), /本文/);
  // 4000 characters of Japanese is more than the 8 KB a profile may send.
  const long = await post({ text: 'あ'.repeat(4000) });
  assert.equal(long.status, 202);
  const ok = await post({ text: 'おはよう' }, { 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(ok.status, 202);
  const out = await ok.json();
  assert.match(out.id, /^m_/);
  assert.equal(out.items.at(-1).body, 'おはよう');
  assert.deepEqual(out.secretary, { on: true, replying: true });
  assert.deepEqual(chat.sent.at(-1).writer, { actor: 'web', device: null });
  assert.equal(ledger.records(out.id)[0].entity, 'message');
});

test('秘書: sending is refused while the secretary is off', async (t) => {
  const { base, ledger } = await start(t);
  const res = await fetch(`${base}/web/api/secretary/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ text: 'hi' }) });
  assert.equal(res.status, 409);
  assert.match((await res.json()).problems[0], /止まっている/);
  assert.equal(ledger.getThread(), null);
});

test('秘書: answering a proposal marks it, records autonomy_outcome and tells the session, once', async (t) => {
  const { base, ledger } = await start(t);
  const S = { actor: 'device-key', device: 'secretary' };
  const p = ledger.propose({ kind: 'reschedule_block', title: '予定を明日へ', body: 'b' }, S);
  const answer = (id, body, headers = {}) =>
    fetch(`${base}/web/api/secretary/proposals/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: JSON.stringify(body) });
  assert.equal((await answer(p.id, { answer: 'approved' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await answer(p.id, { answer: 'revoked' })).status, 400);
  assert.equal((await answer(p.id, { answer: 'approved', by: 'x' })).status, 400);
  assert.equal((await answer('m_20261025000000_nothin', { answer: 'approved' })).status, 404);
  const empty = await answer(p.id, { answer: 'changed', text: ' ' });
  assert.equal(empty.status, 400);
  assert.match((await empty.json()).problems[0], /どう直すか/);
  assert.equal(ledger.getMessage(p.id).state, 'open');

  const res = await answer(p.id, { answer: 'changed', text: '明後日にして' });
  assert.equal(res.status, 200);
  const out = await res.json();
  const item = ledger.getMessage(p.id);
  assert.deepEqual([item.state, item.answer], ['changed', '明後日にして']);
  assert.match(out.items.at(-1).body, /直して了承されました。\n本人の言葉: 明後日にして/);
  assert.equal(out.items.at(-1).role, 'system');
  const rec = ledger.records('reschedule_block').at(-1);
  assert.deepEqual([rec.entity, rec.actor, rec.changes.outcome], ['autonomy', 'web', 'changed']);
  assert.equal((await answer(p.id, { answer: 'approved' })).status, 400);
  assert.deepEqual(ledger.listProposals().map((x) => x.id), [p.id]);
});

test('the profile: JSON from this origin only, checked, kept in settings and recorded', async (t) => {
  const { base, ledger } = await start(t);
  const post = (body, headers = {}) =>
    fetch(`${base}/web/api/profile`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  assert.equal((await post({ name: 'Alex', color: '#8cc4ea' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(`${base}/web/api/profile`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await post({ name: 'Alex', color: '#8cc4ea' }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await post('name=Alex', { 'Content-Type': 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await post('{not json')).status, 400);
  const bad = await post({ name: '', color: 'red' });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).problems.length, 2);
  assert.equal(ledger.records('profile').length, 0);

  const ok = await post({ name: 'Alex', bio: 'Mornings are best.', color: '#a9a3ec' }, { 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { name: 'Alex', bio: 'Mornings are best.', color: '#a9a3ec', github: null });
  assert.deepEqual(ledger.getSettings('profile'), { bio: 'Mornings are best.', color: '#a9a3ec', name: 'Alex' });
  const recs = ledger.records('profile');
  assert.equal(recs.length, 1);
  assert.equal(recs[0].entity, 'settings');
  assert.equal(recs[0].actor, 'web');
  assert.deepEqual(recs[0].changes.name, { before: null, after: 'Alex' });
  // The same values again change nothing and record nothing.
  assert.equal((await post({ name: 'Alex', bio: 'Mornings are best.', color: '#a9a3ec' })).status, 200);
  assert.equal(ledger.records('profile').length, 1);
  assert.equal((await (await get(base, '/web/api/profile')).json()).name, 'Alex');
});

test('beyond this machine: a one-time login URL gives an HttpOnly, SameSite=Strict session', async (t) => {
  const { base, server, secrets } = await start(t, { host: '0.0.0.0' });
  assert.equal(server.web.mode, 'login');
  assert.equal((await get(base, '/calendar')).status, 401);
  assert.equal((await get(base, '/web/api/tasks')).status, 401);
  assert.equal((await get(base, '/secretary')).status, 401);
  assert.equal((await get(base, '/web/api/secretary')).status, 401);
  // Static code is not data; it is served to anyone.
  const js = await get(base, '/web/app.js');
  assert.equal(js.status, 200);
  assert.equal(js.headers.get('cache-control'), 'private, no-cache', 'no cache in front may keep it');
  // Keys and tokens are not taken, as a cookie or a bearer.
  for (const s of secrets) {
    assert.equal((await get(base, '/web/api/tasks', { Cookie: `warifuri_web=${s}` })).status, 401);
    assert.equal((await get(base, '/web/api/tasks', { Authorization: `Bearer ${s}` })).status, 401);
  }
  // The page itself takes no token; it reads the one after the # and posts it.
  const page = await get(base, '/web/login');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.match(await page.text(), /src="\/web\/login\.js"/);
  assert.equal((await get(base, '/web/login.js')).status, 200);
  assert.equal((await login(base, 'wrong')).status, 403);

  const token = server.web.issueLogin();
  assert.equal((await get(base, `/web/login?token=${token}`)).headers.get('set-cookie'), null);
  assert.equal((await login(base, token, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await login(base, token, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const ok = await login(base, token, { 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get('set-cookie');
  assert.match(cookie, /^warifuri_web=[A-Za-z0-9_-]{43};/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Path=\//);
  assert.doesNotMatch(cookie, /Secure/);
  assert.deepEqual(await ok.json(), { next: '/calendar' });
  // Single use.
  assert.equal((await login(base, token)).status, 403);

  const session = cookie.split(';')[0];
  assert.equal((await get(base, '/calendar', { Cookie: session })).status, 200);
  assert.equal((await get(base, '/web/api/tasks', { Cookie: session })).status, 200);
  assert.equal((await get(base, '/web/api/secretary', { Cookie: session })).status, 200);
  assert.equal((await get(base, '/web/api/tasks', { Cookie: 'warifuri_web=forged' })).status, 401);
  assert.equal((await get(base, '/web/api/secretary', { Cookie: 'warifuri_web=forged' })).status, 401);
});

test('with an https public URL the cookie is __Host- and Secure, and the label is サーバー', async (t) => {
  const { base, server } = await start(t, { publicUrl: 'https://wf.example.org' });
  assert.equal(server.web.mode, 'login');
  const res = await login(base, server.web.issueLogin());
  const cookie = res.headers.get('set-cookie');
  assert.match(cookie, /^__Host-warifuri_web=/);
  assert.match(cookie, /Secure/);
  const about = await (await get(base, '/web/api/about', { Cookie: cookie.split(';')[0] })).json();
  assert.equal(about.label, 'サーバー');
  assert.equal(about.mcp_url, 'https://wf.example.org/mcp');
});

test('login tokens expire after 15 minutes', async (t) => {
  const { createWeb } = await import('../src/server/web.mjs');
  let clock = 1_000_000;
  const ledger = openLedger(':memory:');
  t.after(() => ledger.close());
  const web = createWeb({ ledger, host: '0.0.0.0', now: () => clock });
  const express = (await import('express')).default;
  const app = express();
  app.use(web.router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = web.issueLogin();
  clock += 15 * 60 * 1000 + 1;
  assert.equal((await login(base, token)).status, 403);
  const fresh = web.issueLogin();
  clock += 60 * 1000;
  assert.equal((await login(base, fresh)).status, 200);
});

test('no key, token or hash leaves any endpoint', async (t) => {
  const { base, server, secrets } = await start(t, { host: '0.0.0.0' });
  const cookie = (await login(base, server.web.issueLogin())).headers.get('set-cookie').split(';')[0];
  const sid = cookie.split('=')[1];
  assert.ok(secrets.length >= 4, 'two keys and the access and refresh tokens');
  const forbidden = [...secrets, ...secrets.map((s) => createHash('sha256').update(s).digest('hex')), sid];
  for (const p of ['about', 'tasks', 'server', 'secretary', 'settings', 'profile', 'calendar']) {
    const text = await (await get(base, `/web/api/${p}`, { Cookie: cookie })).text();
    for (const s of forbidden) assert.equal(text.includes(s), false, `${p} leaks ${s.slice(0, 6)}`);
    assert.doesNotMatch(text, /key_hash|wf[arc]?_[A-Za-z0-9_-]{20}/, p);
  }
});

test('flow layout: columns by order depth, relays through gaps, and loops do not hang', () => {
  const lay = layoutFlow([
    { id: 'a', after: [] },
    { id: 'b', after: ['a'] },
    { id: 'c', after: ['b'] },
    { id: 'd', after: ['a', 'c'] },
  ]);
  assert.equal(lay.nodes.a.x, 0);
  assert.equal(lay.nodes.b.x, 182);
  assert.equal(lay.nodes.d.x, 3 * 182);
  assert.equal(lay.edges.length, 4);
  // a → d spans two columns: it gets relay points, so its path has straight runs (L).
  assert.match(lay.edges.find((e) => e.from === 'a' && e.to === 'd').d, /L/);
  assert.equal(lay.width, 4 * 182 - 32);

  const loop = layoutFlow([{ id: 'x', after: ['y'] }, { id: 'y', after: ['x'] }, { id: 'z', after: ['z', 'missing'] }]);
  assert.equal(Object.keys(loop.nodes).length, 3);
  assert.ok(Number.isFinite(loop.width) && Number.isFinite(loop.height));
  assert.deepEqual(layoutFlow([]), { nodes: {}, edges: [], width: 0, height: 0 });
});

test('schema 5: settings changes are records; the server keys stay out of getSettings', () => {
  const ledger = openLedger(':memory:');
  ledger.oauth.pinGithubId(42, 'alex');
  assert.deepEqual(ledger.getSettings('profile'), {});
  ledger.setSettings('profile', { name: 'A' }, ACTOR);
  ledger.setSettings('profile', { name: null }, ACTOR);
  assert.deepEqual(ledger.getSettings('profile'), {});
  assert.deepEqual(ledger.records('profile').map((r) => r.changes.name.after), ['A', null]);
  assert.throws(() => ledger.setSettings('Profile', { name: 'x' }, ACTOR), /英小文字/);
  assert.throws(() => ledger.setSettings('profile', { name: 1 }, ACTOR), /文字列/);
  assert.equal(ledger.oauth.githubId().id, '42');
  ledger.close();
});

test('a session outlives a restart of the server: it is kept, as a hash, in the data directory', async (t) => {
  const { createWeb, SESSIONS_FILE } = await import('../src/server/web.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-web-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ledger = openLedger(':memory:');
  t.after(() => ledger.close());
  const express = (await import('express')).default;
  const serve = async () => {
    const web = createWeb({ ledger, home, host: '0.0.0.0' });
    const app = express();
    app.use(web.router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    return { web, server, base: `http://127.0.0.1:${server.address().port}` };
  };
  const first = await serve();
  const cookie = (await login(first.base, first.web.issueLogin())).headers.get('set-cookie').split(';')[0];
  await new Promise((r) => first.server.close(r));
  const kept = fs.readFileSync(path.join(home, SESSIONS_FILE), 'utf8');
  assert.equal(kept.includes(cookie.split('=')[1]), false, 'only the hash is kept');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, SESSIONS_FILE)).mode & 0o777, 0o600);

  const second = await serve();
  t.after(() => new Promise((r) => second.server.close(r)));
  assert.equal((await get(second.base, '/calendar', { Cookie: cookie })).status, 200);
  assert.equal((await get(second.base, '/calendar', { Cookie: 'warifuri_web=forged' })).status, 401);
});

test('devices: the secretary and the server machine\'s programs are kept apart; places carry when they last saw work', async (t) => {
  const { base, ledger } = await start(t, { secretaryDevice: 'laptop', serverDevices: ['lost'] });
  const srv = await (await get(base, '/web/api/server')).json();
  assert.deepEqual(srv.devices.map((d) => d.name), ['desk']);
  const st = await (await get(base, '/web/api/settings')).json();
  assert.deepEqual(st.devices.map((d) => [d.name, d.role]), [['desk', 'device'], ['laptop', 'secretary'], ['lost', 'server']]);
  assert.ok(st.places.every((p) => /^\d{4}-/.test(p.last_active_at)));
  const thesis = st.places.find((p) => p.name === 'thesis');
  assert.ok(thesis.last_active_at >= ledger.listPlaces().find((p) => p.name === 'thesis').updated_at);
});

test('settings: 自身について shows the settings scheduling reads, with the unset ones and the profiles', async (t) => {
  const { base, ledger, home } = await start(t);
  let st = await (await get(base, '/web/api/settings')).json();
  assert.deepEqual(st.life.life, { rules: [] });
  assert.deepEqual(st.life.limits, { day_max_hours: 8, block_min_minutes: 30, block_max_minutes: 120, earliest: '09:00', latest: '21:00' });
  assert.deepEqual(st.life.onboarding, { state: null });
  assert.deepEqual(st.life.defaults.limits.sort(), ['block_max_minutes', 'block_min_minutes', 'day_max_hours', 'earliest', 'latest']);
  assert.deepEqual(st.life.profiles, [{ name: 'hobby', human_led: false }, { name: 'research', human_led: false }]);
  assert.equal(st.profiles.hobby, '#123abc');

  fs.writeFileSync(path.join(home, 'profiles', 'hobby', 'profile.yaml'), 'color: "#123abc"\nhuman_led: true\n');
  ledger.setSettings('life', { rules: JSON.stringify(['平日は 0:00 から 7:00 まで寝る']) }, ACTOR);
  ledger.setSettings('limits', { earliest: JSON.stringify('08:00') }, { ...ACTOR, action: 'decide' });
  ledger.setSettings('week', { slots: JSON.stringify([{ days: ['月'], start: '13:00', end: '18:00', place: '研究室', profile: 'research' }]) }, ACTOR);
  st = await (await get(base, '/web/api/settings')).json();
  assert.deepEqual(st.life.life.rules, ['平日は 0:00 から 7:00 まで寝る']);
  assert.equal(st.life.limits.earliest, '08:00');
  assert.ok(!st.life.defaults.limits.includes('earliest'));
  assert.equal(st.life.week.slots[0].place, '研究室');
  assert.deepEqual(st.life.profiles.find((x) => x.name === 'hobby'), { name: 'hobby', human_led: true });
  assert.ok(!('calendar' in st.life), 'the events not taken in stay with the secretary');
});

test('logging in again from the same app on the same device ends the older login', () => {
  const ledger = openLedger(':memory:');
  ledger.issueKey('desk', ACTOR);
  ledger.issueKey('laptop', ACTOR);
  const login = (name, device) => {
    const client = ledger.oauth.registerClient({ client_name: name, redirect_uris: ['http://localhost:9/cb'] });
    const pending = ledger.oauth.createPending({ clientId: client.client_id, redirectUri: 'http://localhost:9/cb', codeChallenge: 'c', scopes: [] });
    ledger.oauth.setPendingLogin(pending.id, 'alex');
    const { code } = ledger.oauth.approve(pending.id, device, ACTOR);
    return { id: client.client_id, ...ledger.oauth.exchangeCode(client.client_id, code, 'http://localhost:9/cb').tokens };
  };
  const first = login('Codex', 'desk');
  const other = login('Codex', 'laptop');
  const elsewhere = login('Claude Code', 'desk');
  const again = login('Codex', 'desk');
  const live = ledger.oauth.tokenActivity().filter((a) => a.live).map((a) => a.client_id).sort();
  assert.deepEqual(live, [other.id, elsewhere.id, again.id].sort());
  assert.ok(!live.includes(first.id));
  assert.ok(ledger.records(first.id).some((r) => r.action === 'replaced'));
  ledger.close();
});

test('the badge on 秘書: what the secretary said since the person last saw the conversation', async (t) => {
  const { base, ledger } = await start(t);
  const about = async () => (await (await get(base, '/web/api/about')).json()).secretary_unread;
  assert.equal(await about(), 0);
  const main = ledger.ensureThread('secretary', { actor: 'web', device: null });
  ledger.addMessage(main.id, { role: 'user', body: 'おはよう' }, { actor: 'web', device: null });
  ledger.addMessage(main.id, { role: 'secretary', body: 'おはようございます' }, { actor: 'secretary-chat', device: 'desk' });
  ledger.ask({ questions: [{ header: '期日', question: '延ばしますか？', options: [{ label: '延ばす' }, { label: 'そのまま' }] }] }, { actor: 'device-key', device: 'desk' });
  assert.equal(await about(), 2);
  const res = await fetch(`${base}/web/api/secretary/read`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: '{}' });
  assert.deepEqual(await res.json(), { unread: 0 });
  assert.equal(await about(), 0);
});

test('ナレッジ: the profiles with their counts, one profile\'s files, and a file split out of them, read only', async (t) => {
  const { base, home, ledger } = await start(t);
  fs.writeFileSync(path.join(home, 'profiles', 'hobby', 'knowledge.md'), '- 2026-10-27 「本人の言葉」 苗は朝に水をやる (laptop)\n');
  const person = ledger.people.create({ name: '田中さん', role: '園芸部の部長', items: { 好きなもの: 'トマト' }, add_memos: [{ text: '朝に来る', mark: '未確認' }] }, { profile: 'hobby' }, { actor: 'human' });
  ledger.people.learn({ profile: 'hobby', text: '鈴木さん: 新しく来た' }, { actor: 'human' });
  ledger.people.create({ name: '別の領域の人' }, { profile: 'research' }, { actor: 'human' });
  fs.mkdirSync(path.join(home, 'profiles', 'hobby', 'procedures'));
  fs.writeFileSync(path.join(home, 'profiles', 'hobby', 'procedures', '植え替え.md'), '# 植え替え\n\n1. 鉢を用意する\n');
  const list = await (await get(base, '/web/api/knowledge')).json();
  assert.ok(list.profiles.some((p) => p.name === 'research'));
  const hobby = list.profiles.find((p) => p.name === 'hobby');
  assert.deepEqual([hobby.people, hobby.knowledge, hobby.inbox, hobby.files], [1, 1, 0, 1]);
  assert.equal(list.colors.hobby, '#123abc');
  const one = await (await get(base, '/web/api/knowledge/hobby')).json();
  assert.equal(one.profile, 'hobby');
  assert.match(one.knowledge.text, /苗は朝に水をやる/);
  assert.deepEqual(one.files.procedures, ['procedures/植え替え.md']);
  // People come from the ledger, in full, with only this profile's items and memos.
  assert.deepEqual(one.people.people.map((p) => [p.id, p.role, p.items, p.memos.map((f) => f.text)]), [[person.id, '園芸部の部長', [{ label: '好きなもの', value: 'トマト' }], ['朝に来る']]]);
  assert.deepEqual(one.people.unassigned.map((f) => f.text), ['鈴木さん: 新しく来た']);
  assert.equal(one.people_md, null);
  const file = await (await get(base, `/web/api/knowledge/hobby?name=${encodeURIComponent('procedures/植え替え.md')}`)).json();
  assert.match(file.text, /鉢を用意する/);
  assert.equal((await get(base, '/web/api/knowledge/nobody')).status, 404);
  assert.equal((await get(base, `/web/api/knowledge/hobby?name=${encodeURIComponent('../profile.yaml')}`)).status, 404);
});

test('秘書のナレッジ: the rules, places, week and people are read together and changed on the spot', async (t) => {
  const { base, ledger } = await start(t);
  const post = (p, body, headers = {}, method = 'POST') =>
    fetch(`${base}/web/api${p}`, { method, headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const read = async () => (await get(base, '/web/api/rules')).json();

  const first = await read();
  assert.deepEqual(first.life, { rules: [] });
  assert.deepEqual(first.week, { slots: [] });
  assert.deepEqual(first.people.people, []);
  assert.ok(first.profiles.includes('research'));

  // From this origin only, JSON only, and only the three sections.
  assert.equal((await post('/rules/settings', { life: { rules: ['a'] } }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/rules/settings', 'x', { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post('/rules/settings', {})).status, 400);
  assert.equal((await post('/rules/settings', { limits: { day_max_hours: 3 } })).status, 400);
  assert.equal((await post('/rules/settings', { onboarding: { state: 'done' } })).status, 400);

  // The GitHub owners to take in are read and changed here too.
  assert.deepEqual(first.github, { owners: [], others: 'skip' });
  const gh = await post('/rules/settings', { github: { owners: [{ name: 'example-org', read: true }], others: 'skip' } });
  assert.equal(gh.status, 200);
  assert.deepEqual((await gh.json()).github, { owners: [{ name: 'example-org', read: true }], others: 'skip' });
  assert.equal((await post('/rules/settings', { github: { owners: [{ name: 'a b', read: true }] } })).status, 400);

  // Rules, places and a week slot, in one write; the written values come back.
  const ok = await post('/rules/settings', {
    life: { rules: ['平日は 0:00 から 7:00 まで寝る'] },
    places: { places: [{ name: 'Lab', note: 'near the station' }, { name: 'Home' }], travel: [{ from: 'Lab', to: 'Home', minutes: 30 }] },
    week: { slots: [{ days: ['月', '木'], start: '09:00', end: '17:00', place: 'Lab', profile: 'research' }] },
  });
  assert.equal(ok.status, 200);
  const after = await ok.json();
  assert.deepEqual(after.life.rules, ['平日は 0:00 から 7:00 まで寝る']);
  assert.deepEqual(after.places.places.map((p) => p.name), ['Lab', 'Home']);
  assert.deepEqual(after.week.slots[0].days, ['月', '木']);
  assert.equal(ledger.records('week').at(-1)?.actor, 'web');

  // A problem is listed and nothing of it is written.
  const bad = await post('/rules/settings', { life: { rules: [''] }, week: { slots: [{ days: 'daily', start: '10:00', end: '09:00', place: 'Lab' }] } });
  assert.equal(bad.status, 400);
  assert.ok((await bad.json()).problems.length >= 2);
  assert.deepEqual((await read()).life.rules, ['平日は 0:00 から 7:00 まで寝る']);

  // People: add, a twin is refused, change, forget.
  assert.equal((await post('/people', { name: '', profile: 'research' })).status, 400);
  assert.equal((await post('/people', { name: 'Sam', profile: 'research', color: 'red' })).status, 400);
  const added = await post('/people', { name: 'Sam', profile: 'research', affiliation: 'Lab A' });
  assert.equal(added.status, 201);
  const people = (await added.json()).people.people;
  assert.equal(people.length, 1);
  assert.equal(people[0].affiliation, 'Lab A');
  assert.deepEqual(people[0].profiles, ['research']);
  assert.equal((await post('/people', { name: 'Sam', profile: 'research' })).status, 400);
  const id = people[0].id;
  assert.equal((await post(`/people/${id}`, { profiles: ['x'] })).status, 400);
  const changed = await (await post(`/people/${id}`, { name: 'Sam B', role: 'advisor', affiliation: null, aliases: ['S'] })).json();
  assert.equal(changed.people.people[0].name, 'Sam B');
  assert.equal(changed.people.people[0].affiliation, null);
  assert.deepEqual(changed.people.people[0].aliases, ['S']);
  assert.equal((await post('/people/n_nobody', { name: 'x' })).status, 400);
  assert.equal((await post(`/people/${id}`, {}, { Origin: 'https://evil.example' }, 'DELETE')).status, 403);
  const gone = await post(`/people/${id}`, {}, {}, 'DELETE');
  assert.equal(gone.status, 200);
  assert.deepEqual((await gone.json()).people.people, []);
  assert.equal((await post(`/people/${id}`, {}, {}, 'DELETE')).status, 400);
});


test('人を直すと教える: a value changed on the screen replaces a guess; tell wakes the secretary once and says what it wrote', async (t) => {
  const told = [];
  let answer = () => ({ text: '担当に「装置の予約」を足しました。' });
  const chat = { on: true, status: () => ({ on: true, replying: false, waiting: 0 }), tell: async (text, opts) => { told.push([text, opts.person]); return answer(); } };
  const { base, ledger } = await start(t, { chat });
  const post = (p, body, headers = {}) =>
    fetch(`${base}/web/api${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: JSON.stringify(body) });
  const p = ledger.people.create({ name: '春野さん', role: '先輩', items: { 好きなもの: '紅茶' }, add_memos: [{ text: '火曜はいないらしい', mark: '未確認' }], profiles: ['research'], profile: 'research', unverified: true }, { all: true }, ACTOR);
  const read = async () => (await (await get(base, '/web/api/rules')).json()).people.people.find((x) => x.id === p.id);
  const first = await read();
  assert.deepEqual([first.unverified, first.items[0].unverified, first.memos[0].mark], [['role'], true, '未確認']);

  assert.equal((await post(`/people/${p.id}/edit`, { field: 'role', value: '部長' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(`/people/${p.id}/edit`, { field: 'role', value: '部長', extra: 1 })).status, 400);
  assert.equal((await post(`/people/${p.id}/edit`, { field: 'role' })).status, 400);
  const ok = await post(`/people/${p.id}/edit`, { field: 'role', value: '部長' });
  assert.equal(ok.status, 200);
  const changed = (await ok.json()).people.people.find((x) => x.id === p.id);
  assert.deepEqual([changed.role, changed.unverified], ['部長', []]);
  assert.equal((await post(`/people/${p.id}/edit`, { item: { label: '好きなもの', profile: 'research' }, value: '' })).status, 200);
  assert.equal((await post(`/people/${p.id}/edit`, { memo: first.memos[0].id, value: '火曜は授業' })).status, 200);
  assert.equal((await post(`/people/${p.id}/edit`, { field: 'name', value: '' })).status, 400);
  const after = await read();
  assert.deepEqual([after.items, after.memos[0].text, after.memos[0].mark], [[], '火曜は授業', '本人の言葉']);
  assert.equal(ledger.records(p.id).filter((r) => r.action === 'edit').every((r) => r.actor === 'web'), true);
  assert.equal((await post(`/people/${p.id}/confirm`, { field: 'role', ok: true })).status, 404);

  // tell: the words go to the secretary; what it said comes back with the people.
  assert.equal((await post('/people/tell', { text: 1 })).status, 400);
  assert.equal((await post('/people/tell', { text: 'x', person: 3 })).status, 400);
  assert.equal((await post('/people/tell', { text: 'x', who: 'a' })).status, 400);
  const res = await post('/people/tell', { text: '装置の予約も担当している', person: p.id });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.said, '担当に「装置の予約」を足しました。');
  assert.ok(Array.isArray(body.people.people));
  assert.equal((await post('/people/tell', { text: '春野さんは先輩、冬木さんは会計' })).status, 200);
  assert.deepEqual(told, [['装置の予約も担当している', p.id], ['春野さんは先輩、冬木さんは会計', null]]);
  answer = () => {
    throw new LedgerError(['時間内に登録が終わりませんでした。もう一度送ってください']);
  };
  const late = await post('/people/tell', { text: 'x' });
  assert.equal(late.status, 400);
  assert.match((await late.json()).problems[0], /時間内/);
});

test('教える with the secretary off: refused with words to show', async (t) => {
  const { base, ledger } = await start(t);
  const p = ledger.people.create({ name: '冬木さん', profiles: ['research'] }, { all: true }, ACTOR);
  const res = await fetch(`${base}/web/api/people/tell`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ text: '冬木さんは会計をしている', person: p.id }) });
  assert.equal(res.status, 409);
  assert.deepEqual((await res.json()).problems, ['秘書が停止しているため、登録できません']);
  assert.equal((await (await get(base, '/web/api/rules')).json()).secretary, false);
});

test('/about and /privacy: no login, the page guard, and the operator contact', async (t) => {
  const { base } = await start(t, { host: '0.0.0.0', operatorContact: 'operator@example.com' });
  for (const p of ['/about', '/privacy']) {
    const res = await get(base, p);
    assert.equal(res.status, 200, p);
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.match(res.headers.get('content-type'), /text\/html/);
  }
  assert.match(await (await get(base, '/about')).text(), /https:\/\/github\.com\/asterisk3157\/warifuri/);
  const privacy = await (await get(base, '/privacy')).text();
  assert.match(privacy, /href="mailto:operator@example\.com"/);
  assert.match(privacy, /運営者本人の Google アカウント/);
  // The other pages still need a login.
  assert.equal((await get(base, '/calendar')).status, 401);
});

test('/privacy without a contact names the operator, and a contact is escaped', async (t) => {
  const { base } = await start(t, { host: '0.0.0.0' });
  assert.match(await (await get(base, '/privacy')).text(), /<p>このサーバーの運営者<\/p>/);
  const { privacyHtml } = await import('../src/server/web.mjs');
  assert.match(privacyHtml('https://example.com/contact'), /<a href="https:\/\/example\.com\/contact">/);
  assert.doesNotMatch(privacyHtml('<script>x</script>'), /<script>/);
});

test('tasks endpoint: 記録の要点 carries the line that came with a release, a wait and a close', async (t) => {
  const { base, ledger, ids } = await start(t);
  ledger.release(ids.a, { next: '2章から' }, { actor: 'agent', device: 'laptop' });
  ledger.setState(ids.a, 'waiting', { waiting_on: 'Robin', waiting_for: '図の確認' }, ACTOR);
  ledger.setState(ids.a, 'done', { result: '読み終えた' }, ACTOR);
  const tasks = await (await get(base, '/web/api/tasks')).json();
  const read = tasks.goals.find((g) => g.id === ids.goal).tasks.find((x) => x.id === ids.a);
  assert.deepEqual(read.log.slice(0, 3).map((l) => [l.kind, l.note]), [['done', '読み終えた'], ['waiting', '図の確認'], ['released', '2章から']]);
  // Nobody holds it any more: the device that started it last.
  assert.deepEqual(read.device, { name: 'laptop', now: false });
});

test('確認待ち: the open checks with their tasks, OK and 戻す, and the count on the menu', async (t) => {
  const { base, ledger, ids } = await start(t);
  ledger.setState(ids.b, 'done', { result: 'wrote it' }, { actor: 'device-key', device: 'desk' });
  const closed = ledger.addCheck({ kind: 'closed', title: 'Write', task_id: ids.b, url: 'https://example.com/draft' }, { actor: 'device-key', device: 'desk' });
  const pr = ledger.addCheck({ kind: 'pr', title: '<b>PR</b>', url: 'https://github.com/example/repo/pull/1' }, { actor: 'device-key', device: 'laptop' });
  assert.equal((await (await get(base, '/web/api/about')).json()).checks_open, 2);
  const list = await (await get(base, '/web/api/checks')).json();
  // No conversation was told of them yet: they are here.
  assert.deepEqual(list.untold.map((c) => c.id), [closed.id, pr.id]);
  assert.deepEqual(list.gates, []);
  assert.equal(list.elsewhere, 0);
  assert.deepEqual(list.untold[0].task, { id: ids.b, title: 'Write', state: 'done', unverified: false });
  assert.equal(list.untold[0].profile, 'research');
  assert.equal((await get(base, '/checks')).status, 200);

  const post = (id, body) => fetch(`${base}/web/api/checks/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });
  assert.equal((await post(pr.id, { decision: 'maybe' })).status, 400);
  assert.equal((await post('k_20261130000000_aaaaaa', { decision: 'ok' })).status, 404);
  const back = await (await post(closed.id, { decision: 'return', note: 'add a summary' })).json();
  assert.equal(ledger.get(ids.b).state, 'ready');
  assert.equal(ledger.get(ids.b).next, '戻された: add a summary');
  assert.deepEqual(back.untold.map((c) => c.id), [pr.id]);
  assert.deepEqual([ledger.getCheck(closed.id).state, ledger.getCheck(closed.id).decided_by], ['returned', 'web']);
  assert.equal((await post(pr.id, { decision: 'ok' })).status, 200);
  assert.equal((await post(pr.id, { decision: 'ok' })).status, 400);
  assert.equal((await (await get(base, '/web/api/about')).json()).checks_open, 0);
});

test('確認待ち: the gates are always here; what a conversation was told of is left to it, and counted', async (t) => {
  const { base, ledger, ids } = await start(t);
  const DESK = { actor: 'device-key', device: 'desk' };
  ledger.setState(ids.b, 'done', { result: 'wrote it' }, DESK);
  const told = ledger.addCheck({ kind: 'closed', title: 'Write', task_id: ids.b }, DESK);
  // A conversation in the task's place is told of it.
  const place = ledger.listPlaces().find((p) => p.name === 'thesis');
  ledger.update(ids.b, { place_id: place.id }, { actor: 'human' });
  assert.equal(ledger.checkNotices({ device: 'laptop', placeId: place.id, sessionId: '11111111-2222-4333-8444-555555555555' }).items.length, 1);
  const gate = ledger.addCheck({ kind: 'outside', title: 'From mail', task_id: ids.a }, DESK);
  const list = await (await get(base, '/web/api/checks')).json();
  assert.deepEqual(list.gates.map((c) => c.id), [gate.id]);
  assert.deepEqual(list.untold, []);
  assert.equal(list.elsewhere, 1);
  const post = (id, body) => fetch(`${base}/web/api/checks/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });
  assert.equal((await post(told.id, { decision: 'unsuited', reason: 'nope' })).status, 400);
  assert.equal((await post(told.id, { decision: 'unsuited', reason: 'context_local' })).status, 200);
  assert.equal(ledger.getCheck(told.id).unsuited, 'context_local');
});
