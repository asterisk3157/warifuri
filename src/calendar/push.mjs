// Writes warifuri's own blocks to the person's Google Calendar, in code: the bookings of tasks
// and habits and the ways between places, to the primary calendar only. The calendar watch
// (watch.mjs) runs it before each read, when WARIFURI_GOOGLE_CALENDAR_WRITE is on and no
// secretary is at work here (the secretary writes the calendar itself).
//
// - A booking with no pair, from now to 14 days on, becomes an event, and the event's id goes
//   on the booking (source google-calendar and external_id). The id is made from the booking's,
//   so a run that ended in between finds its event again instead of making a second one.
// - A paired booking that changed here since it was last written: its event follows. When the
//   event's time was changed in the calendar too, the person's change wins and the booking
//   follows it.
// - A booking that is gone while its time is still ahead: its event is deleted (it stays in
//   Google's trash for a month), only when the last line of its description says warifuri made
//   it. Events of the person's own are never changed or deleted.
// - An event the person deleted is not made again; its booking stays.
//
// Fixed bookings are not written: what the person puts in, they or the AI outside put in the
// calendar itself, and it is taken in from there. The week pattern is not written either.
//
//   state.pushed   what was last written, by event id: { booking, title, starts_at, ends_at,
//                  location, note }. Part of the watch's state file

import { createHash } from 'node:crypto';
import { SOURCE, WRITER, WINDOW_DAYS, piecesOf } from './takein.mjs';

export const MARK = 'warifuri で作成';
export const WRITE_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
// How many events are written in one run at most; the rest wait for the next.
export const PER_RUN = 25;
const KINDS = ['task', 'habit', 'travel'];
const FIELDS = ['title', 'starts_at', 'ends_at', 'location', 'note'];
const DAY_MS = 24 * 60 * 60 * 1000;

// Google takes ids of 0-9 and a-v; a hex digest is within them.
export const eventIdFor = (bookingId) => `e${createHash('sha256').update(`warifuri ${bookingId}`).digest('hex').slice(0, 40)}`;

const escape = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const descriptionOf = (note) => (note?.trim() ? `${escape(note.trim())}\n\n${MARK}` : MARK);

const bodyOf = (b, fields = FIELDS) => ({
  ...(fields.includes('title') ? { summary: b.title } : {}),
  ...(fields.includes('starts_at') || fields.includes('ends_at') ? { start: { dateTime: b.starts_at }, end: { dateTime: b.ends_at } } : {}),
  ...(fields.includes('location') ? { location: b.location ?? '' } : {}),
  ...(fields.includes('note') ? { description: descriptionOf(b.note) } : {}),
});

// The login may not write at all: another scope is needed.
export const noScope = (err) => err.status === 403 && /insufficient|scope/i.test(err.reason ?? '');
// Trouble of the whole run, not of one event: no answer, the login, the limits, Google's side.
const stops = (err) => !err.status || err.status === 401 || err.status === 429 || err.status >= 500 || noScope(err) || /ratelimit|quota/i.test(err.reason ?? '');

const kept = (b) => ({ booking: b.id, title: b.title, starts_at: b.starts_at, ends_at: b.ends_at, location: b.location ?? null, note: b.note ?? null });
const gone = (event) => !event || event.status === 'cancelled';
const madeHere = (event) => {
  const lines = String(event.description ?? '').replace(/<br\s*\/?>|<\/p>/gi, '\n').replace(/<[^>]+>/g, '').trim().split('\n');
  return lines.at(-1).trim() === MARK;
};
const timeOf = (event) => {
  const [p] = piecesOf(event);
  return p ? { starts_at: p.starts_at.toISOString(), ends_at: p.ends_at.toISOString() } : null;
};
const sameTime = (a, b) => a.starts_at === b.starts_at && a.ends_at === b.ends_at;

// One run. calendar: the person's own calendar; pushed: state.pushed, changed in place.
// Returns { created, changed, deleted, problems }. Trouble of the whole run (stops) is
// thrown; an event that fails by itself is counted and tried again next time.
export async function writeOut({ ledger, google, calendar, pushed, now = new Date(), writer = WRITER, perRun = PER_RUN }) {
  const n = { created: 0, changed: 0, deleted: 0, problems: 0 };
  let left = perRun;
  const event = async (id) => {
    try {
      return await google.event(calendar.id, id);
    } catch (err) {
      if (err.status === 404 || err.status === 410) return null;
      throw err;
    }
  };
  const attempt = async (work) => {
    if (left <= 0) return;
    left -= 1;
    try {
      await work();
    } catch (err) {
      if (!err.problems && stops(err)) throw err;
      n.problems += 1;
    }
  };
  const until = new Date(now.getFullYear(), now.getMonth(), now.getDate() + WINDOW_DAYS + 1);
  const { bookings } = ledger.schedule({ from: now.toISOString(), to: until.toISOString() });
  for (const b of bookings) {
    if (!KINDS.includes(b.kind)) continue;
    if (!b.source) {
      const id = eventIdFor(b.id);
      // Written once and deleted by the person since: not made again.
      if (pushed[id]?.dropped) continue;
      await attempt(async () => {
        try {
          await google.insert(calendar.id, { id, ...bodyOf(b) });
          n.created += 1;
        } catch (err) {
          if (err.status !== 409) throw err;
          // Made by a run that ended before the pair was put on the booking.
          if (gone(await event(id))) {
            pushed[id] = { ...kept(b), dropped: true };
            return;
          }
        }
        pushed[id] = kept(b);
        ledger.book({ id: b.id, source: SOURCE, external_id: id }, writer);
      });
      continue;
    }
    if (b.source !== SOURCE || !b.external_id) continue;
    const id = b.external_id;
    const last = pushed[id];
    // Written before this ran (by the secretary): what is there now is the start.
    if (!last || last.booking !== b.id) {
      pushed[id] = kept(b);
      continue;
    }
    const fields = FIELDS.filter((k) => (last[k] ?? null) !== (b[k] ?? null));
    if (!fields.length || last.dropped) continue;
    await attempt(async () => {
      const there = await event(id);
      if (gone(there)) {
        pushed[id] = { ...kept(b), dropped: true };
        return;
      }
      const time = timeOf(there);
      if (time && !sameTime(time, b) && !sameTime(time, last)) {
        // Moved in the calendar since: the person's change wins.
        ledger.book({ id: b.id, ...time }, writer);
        pushed[id] = { ...last, ...time };
        return;
      }
      const write = time && sameTime(time, b) ? fields.filter((k) => k !== 'starts_at' && k !== 'ends_at') : fields;
      if (write.length) {
        await google.patch(calendar.id, id, bodyOf(b, write));
        n.changed += 1;
      }
      pushed[id] = kept(b);
    });
  }
  for (const [id, last] of Object.entries(pushed)) {
    const b = ledger.getBooking(last.booking);
    if (b && (b.external_id === id || last.dropped)) {
      // Long past: nothing of it changes any more.
      if (now - new Date(last.ends_at) > 30 * DAY_MS) delete pushed[id];
      continue;
    }
    if (last.dropped || new Date(last.ends_at) <= now) {
      delete pushed[id];
      continue;
    }
    await attempt(async () => {
      const there = await event(id);
      if (!gone(there) && madeHere(there)) {
        try {
          await google.remove(calendar.id, id);
          n.deleted += 1;
        } catch (err) {
          if (err.status !== 404 && err.status !== 410) throw err;
        }
      }
      delete pushed[id];
    });
  }
  return n;
}
