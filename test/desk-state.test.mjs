import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Every test works in a scratch directory: nothing here touches the
// real state.
const base = realpathSync(mkdtempSync(join(tmpdir(), 'warifuri-deskstate-')));

const { DESK_FILE, HOLDERS, beginTask, endTask, readDesk, returnControl, takeControl } = await import('../src/desk/state.mjs');

// 2026-10-12 19:00:00 in Tokyo.
const T0 = Date.parse('2026-10-12T10:00:00Z');
const ID = 'd_20261012T190000_ab12';
const NEXT = 'd_20261012T190100_cd34';
const NOBODY = { holder: 'none', task: null, last: null, updated_at: null };

// A state directory of its own, a clock that is moved by hand, and processes that are
// "there" as long as the test says so. Which of them were told to stop is kept.
function desk({ alive = [4321] } = {}) {
  const stateDir = mkdtempSync(join(base, 'state-'));
  const there = new Set(alive);
  const stopped = [];
  const io = {
    stateDir,
    at: T0,
    now: () => io.at,
    alive: (pid) => there.has(pid),
    kill: (pid) => {
      if (!there.has(pid)) throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      stopped.push(pid);
    },
  };
  return { io, stateDir, there, stopped, file: join(stateDir, DESK_FILE), onDisk: () => JSON.parse(readFileSync(join(stateDir, DESK_FILE), 'utf8')) };
}

test('state: without a file nobody holds the controls, and reading writes nothing', async () => {
  const { io, stateDir } = desk();
  assert.deepEqual(HOLDERS, ['none', 'secretary', 'owner']);
  assert.deepEqual(await readDesk(io), NOBODY);
  assert.deepEqual(readdirSync(stateDir), []);
});

test('state: a file that is being read is replaced a moment later, and another failure is told', async () => {
  const { io, stateDir, onDisk } = desk();
  const codes = ['EPERM', 'EACCES', 'EBUSY'];
  io.rename = async (from, to) => {
    const code = codes.shift();
    if (code) throw Object.assign(new Error(code), { code });
    return rename(from, to);
  };
  await takeControl(io);
  assert.equal(codes.length, 0);
  assert.equal(onDisk().holder, 'owner');
  assert.deepEqual(readdirSync(stateDir), [DESK_FILE]);

  io.rename = async () => {
    throw Object.assign(new Error('full'), { code: 'ENOSPC' });
  };
  await assert.rejects(returnControl(io), { code: 'ENOSPC' });
});

test('state: an errand begins and ends, in the shape of the design', async () => {
  const { io, stateDir, onDisk } = desk();
  const begun = await beginTask({ id: ID, text: '天気を調べる', pid: 4321 }, io);
  const started = new Date(T0).toISOString();
  assert.deepEqual(begun, { ok: true, desk: { holder: 'secretary', task: { id: ID, text: '天気を調べる', started_at: started, pid: 4321 }, last: null, updated_at: started } });
  assert.deepEqual(onDisk(), begun.desk);
  assert.deepEqual(await readDesk(io), begun.desk);

  io.at = T0 + 90_000;
  const ended = await endTask({ id: ID, ok: true, report_file: `state/desk/reports/${ID}.md` }, io);
  const at = new Date(T0 + 90_000).toISOString();
  assert.deepEqual(ended, { holder: 'none', task: null, last: { id: ID, ended_at: at, ok: true, report_file: `state/desk/reports/${ID}.md` }, updated_at: at });
  assert.deepEqual(onDisk(), ended);
  // Neither the other name it was written under nor the lock is left behind.
  assert.deepEqual(readdirSync(stateDir), [DESK_FILE]);
});

test('state: without a pid, the errand is this process’s; without a report, there is none', async () => {
  const { io } = desk();
  const begun = await beginTask({ id: ID, text: 'x' }, { ...io, alive: () => true });
  assert.equal(begun.desk.task.pid, process.pid);
  const ended = await endTask({ id: ID, ok: false }, io);
  assert.deepEqual(ended.last, { id: ID, ended_at: new Date(T0).toISOString(), ok: false, report_file: null });
});

test('state: what is not an errand does not begin, and nothing is written', async () => {
  const { io, stateDir } = desk();
  for (const task of [undefined, null, {}, { id: ID }, { id: ID, text: '' }, { id: ID, text: '   ' }, { id: ID, text: 7 }, { text: 'x' }, { id: '../x', text: 'x' }, { id: 'a/b', text: 'x' }, { id: '', text: 'x' }, { id: ID, text: 'x', pid: 0 }, { id: ID, text: 'x', pid: 1 }, { id: ID, text: 'x', pid: '4321' }]) {
    const res = await beginTask(task, io);
    assert.deepEqual(res, { ok: false, reason: 'invalid', desk: NOBODY }, JSON.stringify(task));
  }
  assert.deepEqual(readdirSync(stateDir), []);
});

test('state: one errand at a time', async () => {
  const { io, onDisk } = desk();
  const first = await beginTask({ id: ID, text: 'one', pid: 4321 }, io);
  io.at = T0 + 1000;
  const second = await beginTask({ id: NEXT, text: 'two', pid: 4321 }, io);
  assert.deepEqual(second, { ok: false, reason: 'busy', desk: first.desk });
  assert.deepEqual(onDisk(), first.desk);
  // Ending an errand that is not the one in the state changes nothing.
  assert.deepEqual(await endTask({ id: NEXT, ok: true }, io), first.desk);
  assert.deepEqual(onDisk(), first.desk);
});

test('state: many that begin at once are one', async () => {
  const { io, onDisk, stateDir } = desk();
  const all = await Promise.all(Array.from({ length: 12 }, (_, i) => beginTask({ id: `d_20261012T190000_${String(i).padStart(4, '0')}`, text: `errand ${i}`, pid: 4321 }, io)));
  const begun = all.filter((res) => res.ok);
  assert.equal(begun.length, 1);
  assert.ok(all.filter((res) => !res.ok).every((res) => res.reason === 'busy'));
  assert.equal(onDisk().task.id, begun[0].desk.task.id);
  assert.deepEqual(readdirSync(stateDir), [DESK_FILE]);
});

test('control: the owner takes the controls, and a worker that is running is told to stop', async () => {
  const { io, stopped, onDisk } = desk();
  await beginTask({ id: ID, text: 'errand', pid: 4321 }, io);
  io.at = T0 + 5000;
  const taken = await takeControl(io);
  assert.deepEqual(stopped, [4321]);
  // The errand stays until its entry says it has ended; the owner holds the controls already.
  assert.equal(taken.holder, 'owner');
  assert.equal(taken.task.id, ID);
  assert.equal(taken.updated_at, new Date(T0 + 5000).toISOString());
  assert.deepEqual(onDisk(), taken);

  // The entry writes down what it has: the owner keeps the controls.
  const ended = await endTask({ id: ID, ok: false, report_file: `state/desk/reports/${ID}.md` }, io);
  assert.equal(ended.holder, 'owner');
  assert.equal(ended.task, null);
  assert.equal(ended.last.ok, false);

  // While the owner holds them, no errand begins.
  const refused = await beginTask({ id: NEXT, text: 'another', pid: 4321 }, io);
  assert.deepEqual(refused, { ok: false, reason: 'owner', desk: ended });
  assert.deepEqual(onDisk(), ended);

  // Taken twice is taken once: nothing is written, and nobody is left to be told.
  io.at = T0 + 9000;
  assert.deepEqual(await takeControl(io), ended);
  assert.deepEqual(stopped, [4321]);

  const back = await returnControl(io);
  assert.equal(back.holder, 'none');
  assert.equal((await beginTask({ id: NEXT, text: 'another', pid: 4321 }, io)).ok, true);
});

test('control: giving back what the owner does not hold changes nothing', async () => {
  const { io, there, onDisk, stateDir } = desk();
  assert.deepEqual(await returnControl(io), NOBODY);
  assert.deepEqual(readdirSync(stateDir), []);
  const begun = await beginTask({ id: ID, text: 'errand', pid: 4321 }, io);
  io.at = T0 + 1000;
  // A worker's errand is not ended this way, not even when its process is gone.
  assert.deepEqual(await returnControl(io), begun.desk);
  there.delete(4321);
  assert.deepEqual(await returnControl(io), begun.desk);
  assert.deepEqual(onDisk(), begun.desk);
});

test('state: an errand whose worker is gone is closed, and not as one that went well', async () => {
  const { io, there, stopped, onDisk } = desk({ alive: [4321, 5555] });
  await beginTask({ id: ID, text: 'errand', pid: 4321 }, io);
  there.delete(4321);
  io.at = T0 + 60_000;
  // The next errand begins all the same, and the one before is written down as failed.
  const next = await beginTask({ id: NEXT, text: 'next', pid: 5555 }, io);
  assert.equal(next.ok, true);
  assert.deepEqual(onDisk().last, { id: ID, ended_at: new Date(T0 + 60_000).toISOString(), ok: false, report_file: null });
  assert.equal(onDisk().task.id, NEXT);

  // Taking the controls when the worker is gone: nobody is told to stop, and the errand
  // stays in the state until the owner gives the controls back.
  there.delete(5555);
  const taken = await takeControl(io);
  assert.deepEqual(stopped, []);
  assert.equal(taken.holder, 'owner');
  assert.equal(taken.task.id, NEXT);
  io.at = T0 + 120_000;
  const back = await returnControl(io);
  assert.deepEqual(back, { holder: 'none', task: null, last: { id: NEXT, ended_at: new Date(T0 + 120_000).toISOString(), ok: false, report_file: null }, updated_at: new Date(T0 + 120_000).toISOString() });
});

test('state: a file that cannot be read is nobody at the controls, and is put aside before it is written over', async () => {
  for (const text of ['{ not json', '[]', '"owner"', '{"holder":"everybody"}', '']) {
    const { io, file, stateDir, onDisk } = desk();
    writeFileSync(file, text);
    assert.deepEqual(await readDesk(io), NOBODY, text);
    // Reading leaves it as it is.
    assert.equal(readFileSync(file, 'utf8'), text);
    assert.equal((await takeControl(io)).holder, 'owner');
    assert.equal(onDisk().holder, 'owner');
    const names = readdirSync(stateDir).sort();
    assert.equal(names.length, 2, names.join(' '));
    const aside = names.find((name) => name !== DESK_FILE);
    assert.match(aside, /^desk\.broken-20261012T190000-\d+\.json$/);
    assert.equal(readFileSync(join(stateDir, aside), 'utf8'), text);
  }
});

test('state: what is in the file is read with care', async () => {
  const { io, file } = desk();
  writeFileSync(file, JSON.stringify({ holder: 'owner', task: { id: 'a/b', text: 'no id' }, last: { id: ID, ended_at: 'yesterday', ok: 'yes' }, updated_at: 12, more: 1 }));
  assert.deepEqual(await readDesk(io), { holder: 'owner', task: null, last: null, updated_at: null });
  writeFileSync(file, JSON.stringify({ holder: 'secretary', task: { id: ID, text: 'x'.repeat(5000), started_at: '2026-10-12T10:00:00.000Z', pid: 'x' }, last: { id: ID, ended_at: '2026-10-12T09:00:00.000Z', ok: 1 } }));
  const state = await readDesk(io);
  assert.equal(state.task.pid, null);
  assert.equal(state.task.text.length, 2000);
  assert.equal(state.last.ok, false);
});

test('state: a lock that was left behind is taken away', async () => {
  const { io, stateDir } = desk();
  const lock = join(stateDir, `${DESK_FILE}.lock`);
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  assert.equal((await takeControl(io)).holder, 'owner');
  assert.deepEqual(readdirSync(stateDir), [DESK_FILE]);
});
