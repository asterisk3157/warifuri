// Tests for an AI outside holding the secretary's role (WARIFURI_SECRETARY=outside): who may
// write what, the blocks of the next day and the agents' requests done in code
// (src/secretary/outside.mjs), the person's answers told by that AI, and the Web screens. No
// claude is started. The server's local time is Asia/Tokyo.

process.env.TZ = 'Asia/Tokyo';

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openLedger } from '../src/ledger/ledger.mjs';
import { writeSettings } from '../src/ledger/settings.mjs';
import { loadConfig } from '../src/config.mjs';
import { createServer } from '../src/server/mcp.mjs';
import { noticeOf } from '../src/notify/notifier.mjs';
import { createOutside, carryOut, preferHours, PLANNER } from '../src/secretary/outside.mjs';
import { outsideRole, giveOutside } from '../src/secretary/secretary.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'warifuri-outside-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const HUMAN = { actor: 'human' };
const AI = { actor: 'oauth:ai', device: 'ai' };
const LAPTOP = { actor: 'device-key', device: 'laptop' };
// Monday 2026-11-02, 23:00; the next day is Tuesday the 3rd.
const NOW = '2026-11-02T23:00:00+09:00';
const at = (hm, day = 3) => new Date(`2026-11-0${day}T${hm}:00+09:00`).toISOString();

function setUp({ now = NOW, trust = [] } = {}) {
  const ledger = openLedger(':memory:', { now: () => new Date(now) });
  for (const kind of trust) ledger.setAutonomyByPerson(kind, 'act_then_tell', { by_person: true }, HUMAN);
  const outside = createOutside({ ledger, device: 'ai' });
  const day = (n = 3) => ledger.schedule({ from: at('00:00', n), to: at('00:00', n + 1) }).bookings;
  const notes = () => {
    const t = ledger.getThread('secretary');
    return t ? ledger.listMessages(t.id).filter((m) => m.role === 'system' && (m.data?.plan || m.data?.clash)) : [];
  };
  return { ledger, outside, day, notes };
}
const times = (b) => [b.starts_at, b.ends_at];

test('the next day is booked when it is left to warifuri, once, and told in one note', async () => {
  const { ledger, outside, day, notes } = setUp({ trust: ['plan_timetable'] });
  const task = ledger.createTask({ title: 'Read a paper', done_when: 'done', mode: 'human', estimate_min: 120 }, HUMAN);
  const out = await outside.planNight();
  assert.deepEqual([out.date, out.done.length, out.proposals.length], ['2026-11-03', 1, 0]);
  const [b] = day();
  assert.deepEqual([b.task_id, ...times(b), b.organizer], [task.id, at('09:00'), at('11:00'), '秘書']);
  assert.equal(notes().length, 1);
  assert.match(notes()[0].body, /11\/3\(火\) の予定に入れました。\n- Read a paper: 11\/3\(火\) 09:00〜11:00/);
  assert.equal(noticeOf(notes()[0], null).mention, false);
  // The same night again (a restart) puts nothing twice and says nothing.
  assert.deepEqual((await outside.planNight()).done, []);
  assert.deepEqual([day().length, notes().length], [1, 1]);
});

test('while it is not left to warifuri, one proposal a night; the yes carries it out', async () => {
  const { ledger, outside, day, notes } = setUp();
  ledger.createTask({ title: 'Read a paper', done_when: 'done', mode: 'human', estimate_min: 60 }, HUMAN);
  const first = await outside.planNight();
  assert.deepEqual([first.done.length, first.proposals.map((p) => p.autonomy_kind)], [0, ['plan_timetable']]);
  assert.deepEqual([day().length, notes().length], [0, 0]);
  const again = await outside.planNight();
  assert.equal(ledger.getMessage(first.proposals[0].id).state, 'withdrawn');
  const open = ledger.listProposals({ which: 'open' });
  assert.deepEqual(open.map((p) => p.id), again.proposals.map((p) => p.id));
  const { proposal } = ledger.answerProposal(open[0].id, { answer: 'approved', said: 'それで', count: false }, AI);
  assert.equal(outside.carry(proposal).done.length, 1);
  assert.deepEqual(times(day()[0]), [at('09:00'), at('10:00')]);
  assert.ok(ledger.getMessage(open[0].id).done_at);
});

test('a plan the person refused is not proposed again for that day', async () => {
  const { ledger, outside } = setUp();
  ledger.createTask({ title: 'Read a paper', done_when: 'done', mode: 'human', estimate_min: 60 }, HUMAN);
  const { proposals: [p] } = await outside.planNight();
  ledger.answerProposal(p.id, { answer: 'refused' }, HUMAN);
  assert.deepEqual((await outside.planNight()).proposals, []);
});

test('a block an event landed on is proposed to move, and stays until the yes', async () => {
  const { ledger, outside, day } = setUp({ trust: ['plan_timetable'] });
  const task = ledger.createTask({ title: 'Read a paper', done_when: 'done', mode: 'human', estimate_min: 60 }, HUMAN);
  const { booking } = ledger.book({ kind: 'task', task_id: task.id, starts_at: at('09:00'), ends_at: at('10:00') }, PLANNER);
  ledger.book({ kind: 'fixed', title: 'Meeting', starts_at: at('09:00'), ends_at: at('10:30') }, HUMAN);
  const out = await outside.planNight();
  assert.deepEqual([out.done.length, out.proposals.map((p) => p.autonomy_kind)], [0, ['reschedule_block']]);
  assert.match(out.proposals[0].body, /Read a paper: 11\/3\(火\) 10:30〜11:30 へ動かす/);
  assert.deepEqual(times(ledger.getBooking(booking.id)), [at('09:00'), at('10:00')]);
  const { proposal } = ledger.answerProposal(out.proposals[0].id, { answer: 'approved', said: 'うん' }, AI);
  outside.carry(proposal);
  assert.deepEqual(times(ledger.getBooking(booking.id)), [at('10:30'), at('11:30')]);
  assert.equal(day().length, 2);
});

test('with both left to warifuri the block moves at once; one the AI put on the person\'s words does not', async () => {
  const { ledger, outside } = setUp({ trust: ['plan_timetable', 'reschedule_block'] });
  const a = ledger.createTask({ title: 'A', done_when: 'done', mode: 'human', estimate_min: 60 }, HUMAN);
  const b = ledger.createTask({ title: 'B', done_when: 'done', mode: 'human', estimate_min: 60 }, HUMAN);
  const mine = ledger.book({ kind: 'task', task_id: a.id, starts_at: at('09:00'), ends_at: at('10:00') }, PLANNER).booking;
  const theirs = ledger.book({ kind: 'task', task_id: b.id, starts_at: at('09:30'), ends_at: at('10:30') }, AI).booking;
  ledger.book({ kind: 'fixed', title: 'Meeting', starts_at: at('09:00'), ends_at: at('11:00') }, HUMAN);
  await outside.planNight();
  assert.deepEqual(times(ledger.getBooking(mine.id)), [at('11:00'), at('12:00')]);
  assert.deepEqual(times(ledger.getBooking(theirs.id)), [at('09:30'), at('10:30')]);
});

test('a block of a goal the person leads is always a proposal', async () => {
  const { ledger, outside, day } = setUp({ trust: ['plan_timetable'] });
  const goal = ledger.createGoal({ title: 'Paper', outcome: 'Sent', due: '2026-11-30', mode: 'human', human_led: true }, HUMAN);
  ledger.createTask({ title: 'Write', done_when: 'done', goal_id: goal.id, mode: 'human', estimate_min: 60 }, HUMAN);
  const out = await outside.planNight();
  assert.deepEqual([day().length, out.proposals.map((p) => p.autonomy_kind)], [0, ['plan_timetable']]);
});

test('carryOut leaves what no longer holds: the past, a clash, a closed task, a booking gone', () => {
  const { ledger } = setUp();
  const t = ledger.createTask({ title: 'A', done_when: 'done', mode: 'human' }, HUMAN);
  const closed = ledger.createTask({ title: 'B', done_when: 'done', mode: 'human' }, HUMAN);
  ledger.setState(closed.id, 'done', { result: 'x' }, HUMAN);
  ledger.book({ kind: 'fixed', title: 'Meeting', starts_at: at('09:00'), ends_at: at('10:00') }, HUMAN);
  const item = (task, s, e, more = {}) => ({ kind: 'task', task_id: task.id, title: task.title, starts_at: s, ends_at: e, ...more });
  const out = carryOut(ledger, { items: [
    item(t, at('09:00', 2), at('10:00', 2)), item(t, at('09:30'), at('10:30')), item(closed, at('11:00'), at('12:00')),
    item(t, at('13:00'), at('14:00'), { booking_id: 'b_gone' }), item(t, at('15:00'), at('16:00')),
  ] });
  assert.deepEqual([out.left.length, out.done.map((i) => i.starts_at)], [4, [at('15:00')]]);
});

test('settle: a time the person set, the first free time, and what only the person can say', () => {
  const { ledger, outside, day, notes } = setUp({ now: '2026-11-03T08:10:00+09:00', trust: ['plan_timetable'] });
  const task = ledger.createTask({ title: 'Slides', done_when: 'done', mode: 'human', estimate_min: 90 }, HUMAN);
  const ask = (f) => outside.settle({ from: 'laptop', text: '時間がほしい', ...f }, LAPTOP);
  const set = ask({ task_id: task.id, starts_at: at('09:00'), ends_at: at('10:00') });
  assert.deepEqual([set.settled, set.reply], [true, '「Slides」を 11/3(火) 09:00〜10:00 に入れました。']);
  const taken = ask({ task_id: task.id, starts_at: at('09:30'), ends_at: at('10:30') });
  assert.equal(taken.settled, false);
  // What is in the way is not named to the agent.
  assert.match(taken.reply, /ほかの予定があります。.*starts_at と ends_at/);
  const first = ask({ task_id: task.id, prefer: '午後', by: '2026-11-04' });
  assert.match(first.reply, /11\/3\(火\) 12:00〜13:30/);
  assert.equal(day().length, 2);
  assert.equal(notes().length, 2);
  assert.match(ask({}).reply, /どのタスク/);
  // A request to move or take away is never booked beside what is there.
  assert.match(ask({ text: '9時の枠を15時に動かして', task_id: task.id, starts_at: at('15:00'), minutes: 60 }).reply, /予定はそのまま.*|ai に頼む/);
  assert.equal(day().length, 2);
  assert.match(ask({ task_id: task.id, prefer: 'いい感じに' }).reply, /読み取れません/);
  assert.match(ask({ task_id: task.id, minutes: 900, by: '2026-11-04' }).reply, /空きがありません/);
  const worker = ledger.createTask({ title: 'Build', done_when: 'built', mode: 'ai_worker' }, HUMAN);
  assert.deepEqual([ask({ task_id: worker.id }).settled, day().length], [true, 2]);
  assert.throws(() => ask({ task_id: 't_none' }), /ありません/);
});

test('settle: with no time given, nothing is picked until the person left it to warifuri', () => {
  const { ledger, outside } = setUp({ now: '2026-11-03T08:10:00+09:00' });
  const task = ledger.createTask({ title: 'Slides', done_when: 'done', mode: 'human' }, HUMAN);
  assert.match(outside.settle({ text: 'x', task_id: task.id }, LAPTOP).reply, /まだ任されていません/);
});

test('settle keeps out of the time of the week that is another profile\'s', () => {
  const { ledger, outside, day } = setUp({ now: '2026-11-03T08:10:00+09:00', trust: ['plan_timetable'] });
  writeSettings(ledger, { places: { places: [{ name: 'Lab' }] }, week: { slots: [{ days: ['火'], start: '09:00', end: '15:00', place: 'Lab', profile: 'research' }] } }, {}, HUMAN);
  const task = ledger.createTask({ title: 'Slides', done_when: 'done', mode: 'human', estimate_min: 60 }, HUMAN);
  outside.settle({ text: 'x', task_id: task.id }, LAPTOP);
  assert.deepEqual(times(day()[0]), [at('15:00'), at('16:00')]);
});

test('the hours a preference names', () => {
  assert.deepEqual(['午前がよい', '昼すぎ', '夜', 'mornings'].map(preferHours), [[0, 12], [12, 18], [17, 24], null]);
});

test('an event of the calendar on top of a block is told once, by name', () => {
  const { ledger, outside, notes } = setUp();
  const task = ledger.createTask({ title: 'Slides', done_when: 'done', mode: 'human' }, HUMAN);
  ledger.book({ kind: 'task', task_id: task.id, starts_at: at('09:00'), ends_at: at('10:00') }, PLANNER);
  const { booking: e } = ledger.book({ kind: 'fixed', title: 'Meeting', starts_at: at('09:30'), ends_at: at('10:30') }, HUMAN);
  outside.calendarChanged([{ id: e.id, change: 'created', title: 'Meeting', starts_at: e.starts_at, ends_at: e.ends_at }]);
  assert.match(notes()[0].body, /Meeting.*\n- 重なった枠: Slides/);
  assert.equal(noticeOf(notes()[0], null).mention, true);
  assert.equal(outside.calendarChanged([{ id: e.id, change: 'deleted', title: 'Meeting', starts_at: null, ends_at: null }]), null);
});

// ---------- the role

test('the role: a device that is there, live and with no scope; the settings are written and nothing is revoked', () => {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const cfgOf = () => loadConfig({ flags: { home }, env: {}, command: 'secretary' });
  const cfg = cfgOf();
  const ledger = openLedger(cfg.values.WARIFURI_DB);
  for (const name of ['ai', 'guest', 'secretary']) ledger.issueKey(name, { actor: 'cli' });
  ledger.setDeviceScope('guest', { hide: {}, write_profiles: [] }, { actor: 'cli' });
  assert.equal(outsideRole(cfg, ledger), null);
  assert.match(giveOutside(cfg, 'nobody').problems[0], /no device nobody.*Nothing was changed/);
  assert.match(giveOutside(cfg, 'guest').problems[0], /has a scope/);
  assert.equal(cfgOf().values.WARIFURI_SECRETARY, 'off');
  assert.deepEqual(giveOutside(cfg, 'ai').problems, []);
  const next = cfgOf();
  assert.deepEqual([next.values.WARIFURI_SECRETARY, next.values.WARIFURI_SECRETARY_OUTSIDE_DEVICE], ['outside', 'ai']);
  assert.deepEqual(outsideRole(next, ledger), { device: 'ai' });
  // Agents' notes still go to the inbox, and the secretary that rests keeps its key.
  assert.match(fs.readFileSync(path.join(home, 'plugins.yaml'), 'utf8'), /secretary/);
  assert.ok(ledger.listDevices().find((d) => d.name === 'secretary').has_key);
  ledger.close();
});

async function served(t, extra = {}) {
  const { ledger, outside } = setUp();
  const keys = Object.fromEntries(['ai', 'laptop'].map((n) => [n, ledger.issueKey(n, { actor: 'cli' }).key]));
  const home = fs.mkdtempSync(path.join(tmp, 'served-'));
  const server = createServer({ ledger, home, secretaryDevice: 'ai', outside, chat: { on: false, status: () => ({ on: false, replying: false, waiting: 0 }) }, ...extra });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    ledger.close();
  });
  const client = async (name) => {
    const c = new Client({ name: 'test', version: '0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${keys[name]}` } } }));
    t.after(() => c.close());
    return { c, call: async (tool, args = {}) => {
      const out = await c.callTool({ name: tool, arguments: args });
      return out.isError ? { error: out.content[0].text } : out.structuredContent;
    } };
  };
  const web = async (p, body) => {
    const res = await fetch(`${base}/web/api${p}`, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  return { ledger, outside, keys, base, client, web };
}

test('over MCP: the AI outside books and answers; others ask, and are settled at once', async (t) => {
  const { ledger, client, keys, base } = await served(t);
  const ai = await client('ai');
  const laptop = await client('laptop');
  const tools = (await ai.c.listTools()).tools.map((x) => x.name);
  assert.ok(tools.includes('answer_proposal') && tools.includes('sort_inbox'));
  for (const gone of ['ask', 'reply_options', 'show_calendar']) assert.ok(!tools.includes(gone), gone);
  const board = await laptop.call('board');
  assert.deepEqual([board.secretary, board.secretary_device], ['on', 'ai']);
  assert.deepEqual(await (await fetch(`${base}/api/secretary`, { headers: { Authorization: `Bearer ${keys.laptop}` } })).json(), { secretary: 'on' });

  const task = ledger.createTask({ title: 'Slides', done_when: 'done', mode: 'human' }, HUMAN);
  const slot = { kind: 'task', task_id: task.id, starts_at: at('09:00'), ends_at: at('10:00') };
  assert.match((await laptop.call('book', slot)).error, /ask_secretary/);
  assert.equal((await laptop.call('ask_secretary', { text: '時間がほしい', ...slot, kind: undefined })).status, 'answered');
  assert.equal((await laptop.call('ask_secretary', { text: 'もう1回', task_id: task.id })).status, 'not_settled');
  assert.equal((await ai.call('book', { ...slot, starts_at: at('11:00'), ends_at: at('12:00') })).booking.task_id, task.id);
  // One voice: the notices are the secretary's to tell.
  assert.deepEqual((await ai.call('for_me', { since: '2026-11-01T00:00:00Z' })).notices.map((n) => n.kind), ['plan']);
  assert.deepEqual((await laptop.call('for_me', { since: '2026-11-01T00:00:00Z' })).notices, []);
  assert.match((await laptop.call('answer_proposal', { id: 'm_x', answer: 'approved', said: 'x', by_person: true })).error, /ai\)だけが使える/);
});

test('over MCP: the AI outside records the person\'s answers but never widens what it may do', async (t) => {
  const { ledger, client, web } = await served(t);
  const ai = await client('ai');
  for (let i = 0; i < 4; i++) {
    const p = await ai.call('propose', { kind: 'close_forgotten', title: `案${i}`, body: 'b' });
    assert.match((await ai.call('answer_proposal', { id: p.id, answer: 'approved', said: 'うん' })).error, /by_person/);
    assert.equal((await ai.call('answer_proposal', { id: p.id, answer: 'approved', said: 'うん', by_person: true })).proposal.state, 'approved');
    await ai.call('autonomy_outcome', { kind: 'close_forgotten', outcome: 'approved' });
  }
  const kind = () => ledger.listAutonomy().kinds.find((k) => k.kind === 'close_forgotten');
  assert.deepEqual([kind().level, kind().approvals_in_row], ['ask', 0]);
  assert.match((await ai.call('autonomy_set', { kind: 'close_forgotten', level: 'act_then_tell', by_person: true })).error, /Web の設定の画面/);
  // The person does it on the screen; the AI may take it back.
  assert.equal((await web('/autonomy/close_forgotten', { level: 'act_then_tell' })).json.level, 'act_then_tell');
  assert.equal((await web('/autonomy/close_forgotten', { level: 'x' })).status, 400);
  assert.equal((await ai.call('autonomy_set', { kind: 'close_forgotten', level: 'ask', by_person: true })).level, 'ask');
});

test('the two gates stay on the Web screen; every other check is told by the AI outside', async (t) => {
  const { ledger, client, web } = await served(t);
  const ai = await client('ai');
  assert.deepEqual([(await web('/about')).json.secretary_outside, (await web('/about')).json.gates_open], ['ai', 0]);
  const check = ledger.addCheck({ kind: 'pr', title: 'A pull request', url: 'https://example.com/1' }, LAPTOP);
  let out = (await web('/checks')).json;
  assert.deepEqual([out.outside, out.gates.length, out.untold.length, out.elsewhere], ['ai', 0, 0, 1]);
  assert.equal((await web('/about')).json.gates_open, 0);
  assert.equal((await ai.call('decide_check', { id: check.id, decision: 'ok' })).state, 'ok');
  out = (await web('/settings')).json;
  assert.equal(out.autonomy.outside, 'ai');
  // The AI outside is still among the devices on the screen.
  assert.ok(out.devices.some((d) => d.name === 'ai'));
});

test('over MCP: the AI outside hands the desk an errand, and comes back for one that takes long', async (t) => {
  // The parts of createDesk the tool uses; the worker itself is tested in desk.test.mjs.
  const asked = [];
  let end = null;
  const desk = {
    tool: true, window: false, relay: null, read: async () => ({ holder: 'none', task: null, last: null }), use: () => ({ working: false, recent: false }),
    start: (e) => asked.push(e) && 'errand_1',
    wait: async (id) => (id === 'errand_1' ? end ?? { result: 'running', message: '作業役が動いています', id } : null),
  };
  const { client } = await served(t, { desk });
  const ai = await client('ai');
  const said = await ai.call('desk', { task: '図書館の開館時間を調べる', minutes: 10 });
  assert.deepEqual(said, { result: 'running', message: '作業役が動いています', errand: 'errand_1' });
  assert.deepEqual(asked, [{ task: '図書館の開館時間を調べる', minutes: 10, by: 'secretary' }]);
  end = { result: 'done', message: '終わりました', id: 'd_1', report: '9時から', summary: '9時から' };
  assert.deepEqual(await ai.call('desk', { errand: 'errand_1' }), { result: 'done', message: '終わりました', id: 'd_1', report: '9時から', summary: '9時から' });
  assert.equal(asked.length, 1, 'coming back starts nothing');
  assert.ok((await ai.call('desk', { errand: 'errand_2' })).error);
  assert.ok((await ai.call('desk', {})).error);
  assert.ok((await ai.call('desk', { task: 'x', errand: 'errand_1' })).error);
  assert.ok((await (await client('laptop')).call('desk', { task: 'x' })).error, 'the secretary\'s only');
  assert.equal(asked.length, 1);
});

test('the page says from the start who the secretary is, so that the menu does not change under the finger', async (t) => {
  const { base } = await served(t);
  const page = await (await fetch(`${base}/tasks`)).text();
  const first = JSON.parse(page.match(/<script type="application\/json" id="wf-about">(.*?)<\/script>/s)[1]);
  const read = await (await fetch(`${base}/web/api/about`)).json();
  assert.equal(first.secretary_outside, 'ai');
  assert.deepEqual({ ...first, now: null }, { ...read, now: null });
  // Behind the login only: not for a visitor from elsewhere, nor in the public file.
  const outside = await fetch(`${base}/tasks`, { headers: { 'X-Forwarded-For': '203.0.113.9' } });
  assert.equal(outside.status, 401);
  assert.doesNotMatch(await outside.text(), /wf-about/);
  assert.doesNotMatch(await (await fetch(`${base}/web/app.html`)).text(), /wf-about/);
});

test('what the page carries cannot end its script element', async (t) => {
  const { outside } = setUp();
  const { base } = await served(t, { outside: { ...outside, device: '</script><b>x' } });
  const page = await (await fetch(`${base}/tasks`)).text();
  assert.doesNotMatch(page, /<b>x/);
  assert.equal(JSON.parse(page.match(/id="wf-about">(.*?)<\/script>/s)[1]).secretary_outside, '</script><b>x');
});
