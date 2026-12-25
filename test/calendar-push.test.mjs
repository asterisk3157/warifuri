// Tests for writing warifuri's own blocks to Google Calendar (src/calendar/push.mjs) inside
// the calendar watch: what is written, changed and deleted, that the person's change in the
// calendar wins, and that nothing of theirs is touched. Google is never called: a small
// calendar in memory stands in for it.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openLedger } from '../src/ledger/ledger.mjs';
import { createGoogle, GoogleError, TOKEN_URL } from '../src/calendar/google.mjs';
import { createCalendarWatch, stateFile } from '../src/calendar/watch.mjs';
import { eventIdFor, descriptionOf, WRITE_SCOPE } from '../src/calendar/push.mjs';
import { loginRequest } from '../src/calendar/login.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'warifuri-calpush-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const HUMAN = { actor: 'human' };
const NOW = new Date(2026, 10, 10, 12, 0, 0);
const ME = 'me@example.com';
const at = (day, hour) => new Date(2026, 10, day, hour).toISOString();

function fakeGoogle() {
  const events = new Map();
  let version = 1;
  const g = {
    events_: events, wrote: [], refuse: null,
    touch: () => (version += 1),
    async calendars() {
      return [{ id: ME, primary: true, accessRole: 'owner' }];
    },
    async changed(_, token) {
      return { changed: Boolean(token) && token !== `v${version}`, syncToken: `v${version}` };
    },
    async events() {
      return [...events.values()].filter((e) => e.status !== 'cancelled');
    },
    async event(_, id) {
      if (!events.has(id)) throw new GoogleError('404', { status: 404 });
      return events.get(id);
    },
    async insert(_, body) {
      if (g.refuse) throw g.refuse;
      if (events.has(body.id)) throw new GoogleError('409', { status: 409, reason: 'duplicate' });
      events.set(body.id, { status: 'confirmed', created: NOW.toISOString(), ...body });
      g.wrote.push(['insert', body.summary]);
      version += 1;
      return { id: body.id };
    },
    async patch(_, id, body) {
      Object.assign(events.get(id), body);
      g.wrote.push(['patch', id, Object.keys(body).sort().join()]);
      version += 1;
    },
    async remove(_, id) {
      events.get(id).status = 'cancelled';
      g.wrote.push(['remove', id]);
      version += 1;
    },
  };
  return g;
}

function world(t, { on = true } = {}) {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const clock = { now: new Date(NOW) };
  const ledger = openLedger(':memory:', { now: () => new Date(clock.now) });
  t.after(() => ledger.close());
  const google = fakeGoogle();
  const said = [];
  const refused = [];
  const lines = [];
  const w = { home, ledger, google, clock, said, refused, lines, on };
  const make = () => createCalendarWatch({
    ledger, google, home, now: () => new Date(clock.now), log: (l) => lines.push(l), onChanges: (c) => said.push(...c),
    write: () => w.on, onWriteProblem: (e) => refused.push(e),
  });
  let watch = make();
  w.tick = () => {
    clock.now = new Date(clock.now.getTime() + 60_000);
    return watch.tick();
  };
  w.restart = () => (watch = make());
  w.task = ledger.createTask({ title: 'Read a paper', done_when: 'done', mode: 'human' }, HUMAN);
  w.block = (day, hour, extra = {}) => ledger.book({ kind: 'task', task_id: w.task.id, starts_at: at(day, hour), ends_at: at(day, hour + 1), ...extra }, HUMAN).booking;
  return w;
}

test('a block is written once, with its pair on the booking, and comes back as no copy', async (t) => {
  const w = world(t);
  const b = w.block(11, 9, { note: 'Chapter 2 <draft>' });
  w.ledger.book({ kind: 'fixed', title: 'Dinner', starts_at: at(11, 19), ends_at: at(11, 20) }, HUMAN);
  w.block(9, 9); // past
  w.block(29, 9); // more than 14 days on
  await w.tick();
  await w.tick();
  await w.tick();
  assert.deepEqual(w.google.wrote, [['insert', 'Read a paper']]);
  const event = w.google.events_.get(eventIdFor(b.id));
  assert.deepEqual(event.start, { dateTime: b.starts_at });
  assert.equal(event.description, 'Chapter 2 &lt;draft&gt;\n\nwarifuri で作成');
  const after = w.ledger.getBooking(b.id);
  assert.deepEqual([after.source, after.external_id], ['google-calendar', event.id]);
  assert.equal(w.ledger.schedule({ from: at(11, 0), to: at(12, 0) }).bookings.length, 2);
  assert.deepEqual(w.said, []);
});

test('a block moved here moves its event; one moved in the calendar wins', async (t) => {
  const w = world(t);
  const b = w.block(11, 9);
  await w.tick();
  const id = eventIdFor(b.id);
  w.ledger.book({ id: b.id, starts_at: at(11, 14), ends_at: at(11, 15) }, HUMAN);
  await w.tick();
  assert.deepEqual(w.google.wrote.at(-1), ['patch', id, 'end,start']);
  assert.equal(w.google.events_.get(id).start.dateTime, at(11, 14));

  // Only in the calendar: the booking follows, and nothing is written back.
  const n = w.google.wrote.length;
  Object.assign(w.google.events_.get(id), { start: { dateTime: at(12, 10) }, end: { dateTime: at(12, 11) } });
  w.google.touch();
  await w.tick();
  await w.tick();
  assert.equal(w.ledger.getBooking(b.id).starts_at, at(12, 10));
  assert.equal(w.google.wrote.length, n);
  assert.deepEqual(w.said.map((c) => c.change), ['moved']);

  // In both at once: the person's change in the calendar wins.
  Object.assign(w.google.events_.get(id), { start: { dateTime: at(13, 8) }, end: { dateTime: at(13, 9) } });
  w.google.touch();
  w.ledger.book({ id: b.id, starts_at: at(13, 16), ends_at: at(13, 17) }, HUMAN);
  await w.tick();
  await w.tick();
  assert.equal(w.ledger.getBooking(b.id).starts_at, at(13, 8));
  assert.equal(w.google.wrote.length, n);
});

test('a block that is gone takes its event with it; an event that is not marked stays', async (t) => {
  const w = world(t);
  const b = w.block(11, 9);
  const c = w.block(11, 11);
  const past = w.block(10, 13);
  await w.tick();
  // The person made one of them their own: the mark is gone.
  w.google.events_.get(eventIdFor(c.id)).description = 'My own notes';
  w.clock.now = new Date(2026, 10, 10, 18);
  for (const x of [b, c, past]) w.ledger.unbook(x.id, HUMAN);
  await w.tick();
  assert.deepEqual(w.google.wrote.filter((x) => x[0] === 'remove'), [['remove', eventIdFor(b.id)]]);
  assert.equal(w.google.events_.get(eventIdFor(c.id)).status, 'confirmed');
  assert.equal(w.google.events_.get(eventIdFor(past.id)).status, 'confirmed');
});

test('an event the person deleted is not made again', async (t) => {
  const w = world(t);
  const b = w.block(11, 9);
  await w.tick();
  w.google.events_.get(eventIdFor(b.id)).status = 'cancelled';
  w.google.touch();
  await w.tick();
  w.ledger.book({ id: b.id, starts_at: at(11, 14), ends_at: at(11, 15) }, HUMAN);
  await w.tick();
  await w.tick();
  assert.equal(w.google.wrote.length, 1);
  assert.ok(w.ledger.getBooking(b.id));
});

test('a run that ended before the pair was kept finds its event again', async (t) => {
  const w = world(t);
  const b = w.block(11, 9);
  await w.google.insert(ME, { id: eventIdFor(b.id), summary: 'Read a paper', description: descriptionOf(null), start: { dateTime: b.starts_at }, end: { dateTime: b.ends_at } });
  await w.tick();
  assert.equal(w.google.wrote.length, 1);
  assert.equal(w.ledger.getBooking(b.id).external_id, eventIdFor(b.id));
  const state = JSON.parse(fs.readFileSync(stateFile(w.home), 'utf8'));
  assert.deepEqual(Object.keys(state.pushed), [eventIdFor(b.id)]);
});

test('blocks the secretary wrote before are taken as they are, and followed from then on', async (t) => {
  const w = world(t);
  const b = w.block(11, 9, { source: 'google-calendar', external_id: 'old1' });
  w.google.events_.set('old1', { id: 'old1', status: 'confirmed', summary: 'Read a paper', description: '<p>memo</p>warifuri で作成', created: at(1, 0), start: { dateTime: at(11, 9) }, end: { dateTime: at(11, 10) } });
  await w.tick();
  assert.deepEqual(w.google.wrote, []);
  w.ledger.unbook(b.id, HUMAN);
  await w.tick();
  assert.deepEqual(w.google.wrote, [['remove', 'old1']]);
});

test('nothing is written while it is off; a login that may only read is said once and reading goes on', async (t) => {
  const w = world(t, { on: false });
  w.block(11, 9);
  await w.tick();
  assert.deepEqual(w.google.wrote, []);
  w.on = true;
  w.google.refuse = new GoogleError('Google Calendar answered 403 (insufficientPermissions)', { status: 403, reason: 'insufficientPermissions' });
  w.google.events_.set('x', { id: 'x', status: 'confirmed', summary: 'Dentist', created: at(1, 0), start: { dateTime: at(12, 9) }, end: { dateTime: at(12, 10) } });
  w.google.touch();
  await w.tick();
  await w.tick();
  assert.equal(w.refused.length, 1);
  assert.equal(w.ledger.bookingFor('google-calendar', 'x').title, 'Dentist');
  // Another login, after a restart.
  w.google.refuse = null;
  w.restart();
  await w.tick();
  assert.deepEqual(w.google.wrote, [['insert', 'Read a paper']]);
});

test('the client: no invitation is sent, and the login asks to write only when writing is on', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    if (url === TOKEN_URL) return { ok: true, status: 200, json: async () => ({ access_token: 'a', expires_in: 3600 }) };
    calls.push([init.method, new URL(url)]);
    return { ok: true, status: init.method === 'DELETE' ? 204 : 200, json: async () => ({ id: 'e1' }) };
  };
  const g = createGoogle({ clientId: 'i', clientSecret: 's', refreshToken: 'r', fetch });
  await g.insert(ME, { id: 'e1' });
  await g.patch(ME, 'e1', { summary: 'x' });
  await g.remove(ME, 'e1');
  assert.deepEqual(calls.map(([m, u]) => [m, u.pathname.split('/calendars/')[1], u.searchParams.get('sendUpdates')]), [
    ['POST', 'me%40example.com/events', 'none'], ['PATCH', 'me%40example.com/events/e1', 'none'], ['DELETE', 'me%40example.com/events/e1', 'none'],
  ]);
  const scope = (write) => new URL(loginRequest({ clientId: 'i', redirectUri: 'http://127.0.0.1:1', write }).url).searchParams.get('scope').split(' ');
  assert.equal(scope(false).length, 1);
  assert.ok(scope(true).includes(WRITE_SCOPE));
  assert.match(eventIdFor('b_1'), /^[0-9a-v]{5,}$/);
});
