// Tests for 引き継ぎ書 (handoff): before an AI outside starts a task, the ledger asks the task's
// conversation, in its own fixed words, for what was decided there. start is refused (nothing is
// held) until a handoff came for this asker and this version of the task; one without the
// headings waits for the person; one the person returned stops the task for the AI outside.

import test from 'node:test';
import assert from 'node:assert/strict';
import { openLedger } from '../src/ledger/ledger.mjs';
import { HANDOFF_HEADINGS, HANDOFF_PER_TASK_DAY, handoffShaped } from '../src/ledger/origin.mjs';

const H = { actor: 'human' };
const W = { actor: 'cli' };
const WEB = { actor: 'web', device: null };
const MAC = { actor: 'device-key', device: 'mac' };
const MUSE = { actor: 'device-key', device: 'muse' };
const OTHER = { actor: 'device-key', device: 'other' };
const SID = '11111111-2222-4333-8444-555555555555';
const SID2 = '21111111-2222-4333-8444-555555555555';
const SCOPE = { hide: {}, write: ['start', 'release', 'close', 'ask_origin'], write_profiles: ['趣味'] };
const GOOD = HANDOFF_HEADINGS.map((h) => `## ${h}\n- なし`).join('\n');

function setup() {
  let at = Date.parse('2026-12-01T03:00:00Z');
  const now = () => new Date((at += 1));
  now.forward = (ms) => { at += ms; };
  const ledger = openLedger(':memory:', { now });
  for (const d of ['mac', 'muse', 'other']) ledger.addDevice(d, W);
  ledger.setDeviceScope('muse', SCOPE, W);
  ledger.setDeviceScope('other', SCOPE, W);
  const goal = ledger.createGoal({ title: '趣味', mode: 'ai_worker', profile: '趣味' }, H);
  const task = ledger.createTask({ title: '紹介文を書く', mode: 'ai_worker', cloud_ok: true, goal_id: goal.id, after: [] }, H);
  return { ledger, now, task, goal };
}

const bind = (ledger, taskId, sid = SID) => {
  ledger.start(taskId, { device: 'mac' }, MAC);
  ledger.release(taskId, {}, MAC);
  return ledger.origin.bind({ task_id: taskId, session_id: sid, cwd: '/home/user/site' }, MAC);
};
// The answerer on the Mac takes the request and answers it.
const answer = (ledger, id, text) => {
  const taken = ledger.origin.claim(id, MAC);
  assert.equal(taken.kind, 'handoff');
  return ledger.origin.answer(id, { answer: text, hold: false }, MAC);
};

test('handoff: no conversation, no start; the person\'s side may say none is needed', () => {
  const { ledger, task } = setup();
  const gate = ledger.origin.handoffGate(task.id, MUSE);
  assert.equal(gate.ok, false);
  assert.match(gate.text, /^handoff_no_origin/);
  ledger.update(task.id, { no_handoff: true }, H);
  assert.deepEqual(ledger.origin.handoffGate(task.id, MUSE), { ok: true, handoff: null });
  ledger.close();
});

test('handoff: asked once in the ledger\'s words, waited for, then given to the asker that asked', () => {
  const { ledger, task } = setup();
  bind(ledger, task.id);
  const first = ledger.origin.handoffGate(task.id, MUSE);
  assert.equal(first.ok, false);
  assert.match(first.text, /^handoff_waiting/);
  // Asked again before the answer: the same request, not a new one.
  const again = ledger.origin.handoffGate(task.id, MUSE);
  assert.equal(again.id, first.id);
  const q = ledger.origin.get(first.id);
  assert.equal(q.kind, 'handoff');
  assert.equal(q.session_id, SID);
  assert.match(q.question, /紹介文を書く/);
  for (const h of HANDOFF_HEADINGS) assert.ok(q.question.includes(h), h);
  assert.equal(answer(ledger, first.id, GOOD).state, 'ok');
  const ready = ledger.origin.handoffGate(task.id, MUSE);
  assert.equal(ready.ok, true);
  assert.equal(ready.handoff.text, GOOD);
  // Another key does not get this handoff: it asks its own.
  assert.equal(ledger.origin.handoffFor(task.id, 'other').state, 'none');
  ledger.close();
});

test('handoff: a change of the task, or of its conversation, wants a new one', () => {
  const { ledger, task, now } = setup();
  bind(ledger, task.id);
  const r = ledger.origin.handoffGate(task.id, MUSE);
  answer(ledger, r.id, GOOD);
  assert.equal(ledger.origin.handoffFor(task.id, 'muse').state, 'ready');
  ledger.update(task.id, { done_when: '3行で' }, H);
  assert.equal(ledger.origin.handoffFor(task.id, 'muse').state, 'none');
  ledger.update(task.id, { done_when: null }, H);
  assert.equal(ledger.origin.handoffFor(task.id, 'muse').state, 'ready', 'the same words again');
  bind(ledger, task.id, SID2);
  assert.equal(ledger.origin.handoffFor(task.id, 'muse').state, 'none', 'another conversation');
  bind(ledger, task.id, SID);
  // Old handoffs are not used.
  now.forward(4 * 24 * 3600_000);
  assert.equal(ledger.origin.handoffFor(task.id, 'muse').state, 'none');
  ledger.close();
});

test('handoff: one without the headings waits for the person; returned stops the task', () => {
  const { ledger, task } = setup();
  bind(ledger, task.id);
  assert.equal(handoffShaped('答えられません'), false);
  const r = ledger.origin.handoffGate(task.id, MUSE);
  const out = answer(ledger, r.id, '答えられません');
  assert.equal(out.state, 'answered');
  const check = ledger.getCheck(out.check_id);
  assert.match(check.title, /^引き継ぎ書: /);
  assert.ok(ledger.origin.get(r.id).flags.some((f) => /見出し/.test(f)));
  const waiting = ledger.origin.handoffGate(task.id, MUSE);
  assert.equal(waiting.ok, false);
  assert.match(waiting.text, /ユーザーの確認/);
  ledger.decideCheck(out.check_id, { decision: 'return' }, WEB);
  const stopped = ledger.origin.handoffGate(task.id, MUSE);
  assert.match(stopped.text, /^handoff_stopped/);
  ledger.close();
});

test('handoff: a passing failure may be asked again, a few times a day; a question in the way waits', () => {
  const { ledger, task } = setup();
  bind(ledger, task.id);
  const r = ledger.origin.handoffGate(task.id, MUSE);
  ledger.origin.claim(r.id, MAC);
  ledger.origin.fail(r.id, { kind: 'timeout' }, MAC);
  const second = ledger.origin.handoffGate(task.id, MUSE);
  assert.match(second.text, /^handoff_waiting/);
  assert.notEqual(second.id, r.id);
  ledger.origin.claim(second.id, MAC);
  ledger.origin.fail(second.id, { kind: 'timeout' }, MAC);
  assert.equal(HANDOFF_PER_TASK_DAY, 2);
  assert.match(ledger.origin.handoffGate(task.id, MUSE).text, /^handoff_limit/);
  // A question of the AI outside that waits is answered first.
  const { ledger: l2, task: t2 } = setup();
  bind(l2, t2.id);
  l2.origin.ask({ task_id: t2.id, question: '色は？' }, MUSE);
  assert.match(l2.origin.handoffGate(t2.id, MUSE).text, /^handoff_busy/);
  ledger.close();
  l2.close();
});

test('close: what an AI outside decided by itself is kept on its check, a short list', () => {
  const { ledger, task } = setup();
  const c = ledger.addCheck({ kind: 'closed', title: 't', task_id: task.id, assumed: ['3行目の比喩は自分で決めた'] }, MUSE);
  assert.deepEqual(ledger.getCheck(c.id).assumed, ['3行目の比喩は自分で決めた']);
  assert.throws(() => ledger.addCheck({ kind: 'closed', title: 't', task_id: task.id, assumed: ['x'.repeat(201)] }, MUSE), /assumed/);
  assert.equal(ledger.getCheck(ledger.addCheck({ kind: 'closed', title: 't', task_id: task.id }, MUSE).id).assumed, null);
  ledger.close();
});
