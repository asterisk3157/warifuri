// The secretary's work that needs no AI, for when an AI outside holds the secretary's role
// (WARIFURI_SECRETARY=outside; docs/architecture.md 「外の AI に秘書の役を渡す」). warifuri cannot
// wake an AI outside, so what must not wait for it is done here, in code:
//
// - 毎晩の枠入れ (planNight): the draft of the next day (timetable) is put in the schedule.
//   How far it goes is the person's autonomy (原則13): new blocks go in when plan_timetable is
//   act_then_tell; a block that moves or goes, only when reschedule_block is. The rest is left
//   as one proposal per kind for that day, with the blocks in data.plan, so that the code can
//   carry it out once the person said yes (carryOut). A block of a goal the person leads is
//   always a proposal (原則8). The proposals of an earlier night with no answer are withdrawn
//   first, so they never pile up. What the AI made on the person's words does not move.
// - エージェントからの予定の頼み (settle): a time the person set is booked when it is free; with
//   no time, the first free time that fits. What code cannot decide is not queued (nobody
//   waits there): the agent is told to ask the person and come back with a time.
// - カレンダーの変更 (calendarChanged): one note when an event landed on a block.
//
// Every note is a system message in the secretary's conversation, which the AI outside reads
// in for_me (notices). now comes from the ledger; nothing here starts a process.

import { LedgerError, AGENT_THREAD, SECRETARY_THREAD } from '../ledger/ledger.mjs';
import { charLength } from '../ledger/rules.mjs';
import { readSettings, weekBands } from '../ledger/settings.mjs';
import { freeTimeFor, bookingPlaceProblems } from '../ledger/freetime.mjs';
import { timetableFor, DEFAULT_ESTIMATE_MIN } from '../ledger/timetable.mjs';
import { collectWays, searchWays, waysFrom } from '../transit/route.mjs';
import { brokenBy, requestBody, REQUEST_MAX } from './chat.mjs';

// The device the code writes as: not the AI's, so that what each did can be told apart.
export const PLANNER = { actor: 'secretary-plan', device: 'secretary-plan' };
// How many days ahead a request with no by is looked for, and at most.
export const SETTLE_DAYS = 7;
export const SETTLE_MAX_DAYS = 31;

// Words of a request to move or take away a booking there is, not to put one in.
const CHANGE = /動か|ずら|移し|移動し|変更|早め|遅らせ|延ば|消し|削除|取り消|キャンセル|取りやめ/;

const MIN = 60_000;
const DAYS = '日月火水木金土';
const ms = (v) => new Date(v).getTime();
const pad = (n) => String(n).padStart(2, '0');
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dayWords = (d) => `${d.getMonth() + 1}/${d.getDate()}(${DAYS[d.getDay()]})`;
export const span = (s, e) => `${dayWords(new Date(s))} ${hm(new Date(s))}〜${hm(new Date(e))}`;
const dateOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

// The bookings that share time with [s, e), but for the ones named and for travel.
function clashes(ledger, s, e, except = []) {
  return ledger.schedule({ from: new Date(s).toISOString(), to: new Date(e).toISOString() }).bookings
    .filter((b) => b.kind !== 'travel' && !except.includes(b.id) && ms(b.starts_at) < ms(e) && ms(b.ends_at) > ms(s));
}

// A block or a way of the draft, as a plan keeps it: only what booking it needs.
function itemOf(b) {
  const kind = b.kind ?? 'travel';
  return Object.fromEntries(Object.entries({
    kind, booking_id: b.booking_id, task_id: b.task_id, habit_id: b.habit_id, title: b.title, starts_at: b.starts_at, ends_at: b.ends_at, note: b.note,
  }).filter(([, v]) => v !== undefined && v !== null));
}
const itemLine = (i) => `${i.title}: ${span(i.starts_at, i.ends_at)}`;

// Books the items of a plan and takes away its unbook, as far as they still hold: an item in
// the past, on top of another booking, or whose booking is gone is left. { done, left }: items
// (and { ...booking, gone: true } for one taken away). except: bookings about to go, not
// counted as in the way.
export function carryOut(ledger, { items = [], unbook = [] }, writer = PLANNER) {
  const done = [];
  const left = [];
  const now = ledger.now().getTime();
  for (const u of unbook) {
    const b = ledger.getBooking(u.booking_id);
    // Moved since, or gone: the plan no longer speaks of it.
    if (!b || b.starts_at !== u.starts_at || b.ends_at !== u.ends_at) continue;
    ledger.unbook(b.id, writer);
    done.push({ ...u, gone: true });
  }
  // The bookings to be moved by this plan are not in each other's way.
  const moving = items.map((i) => i.booking_id).filter(Boolean);
  for (const i of items) {
    const fields = Object.fromEntries(Object.entries({
      id: i.booking_id, kind: i.kind, task_id: i.task_id, habit_id: i.habit_id, title: i.kind === 'travel' ? i.title : undefined,
      starts_at: i.starts_at, ends_at: i.ends_at, note: i.note, ...(i.booking_id ? {} : { organizer: '秘書' }),
    }).filter(([, v]) => v !== undefined));
    const task = i.task_id ? ledger.get(i.task_id) : null;
    const over = task && ['done', 'discarded'].includes(task.state);
    const bad = ms(i.starts_at) < now || over || (i.booking_id && !ledger.getBooking(i.booking_id))
      || (i.kind !== 'travel' && clashes(ledger, i.starts_at, i.ends_at, moving).length > 0)
      || bookingPlaceProblems(ledger, fields).length > 0;
    if (bad) {
      left.push(i);
      continue;
    }
    try {
      ledger.book(fields, writer);
      done.push(i);
    } catch (err) {
      if (!(err instanceof LedgerError)) throw err;
      left.push(i);
    }
  }
  return { done, left };
}

const doneLine = (i) => `- ${i.gone ? `${itemLine(i)} を外した` : i.booking_id ? `${itemLine(i)} へ動かした` : itemLine(i)}`;
const askLine = (i) => `- ${i.gone ? `${itemLine(i)} を外す` : i.booking_id ? `${itemLine(i)} へ動かす` : `${itemLine(i)} を入れる`}`;

// 希望の時間帯 as hours of the day: [from, to), or null when the words say none of them.
export function preferHours(text) {
  if (typeof text !== 'string') return null;
  if (/午前|朝/.test(text)) return [0, 12];
  if (/午後|昼/.test(text)) return [12, 18];
  if (/夜|夕/.test(text)) return [17, 24];
  return null;
}

// ledger: the open ledger. device: the AI outside that holds the role. transit: the search of
// the ways by train, or null. log: one line per night.
export function createOutside({ ledger, device, transit = null, log = () => {} }) {
  const level = (kind) => ledger.listAutonomy().kinds.find((k) => k.kind === kind)?.level ?? 'ask';
  const acts = (kind) => level(kind) === 'act_then_tell';

  // A note of warifuri's own in the secretary's conversation.
  function notice(body, data) {
    const thread = ledger.ensureThread(SECRETARY_THREAD.kind, PLANNER);
    return ledger.addMessage(thread.id, { role: 'system', body, data }, PLANNER);
  }

  async function draftOf(from, to) {
    const args = { from, to, replan: true, keepOf: [device] };
    if (!transit) return timetableFor(ledger, args);
    const questions = [];
    timetableFor(ledger, { ...args, ways: collectWays(questions) });
    const answers = await searchWays(questions, readSettings(ledger).places.places, transit);
    return timetableFor(ledger, { ...args, ways: waysFrom(answers) });
  }

  // One proposal with its plan, unless the person already answered the same one.
  function proposePlan(kind, date, plan, title, why) {
    const lines = [...plan.unbook.map((u) => ({ ...u, gone: true })), ...plan.items].map(askLine);
    if (!lines.length) return null;
    const key = JSON.stringify(plan);
    const same = ledger.listProposals({ which: 'recent' }).some((p) => p.autonomy_kind === kind && p.state !== 'withdrawn' && p.data?.plan?.date === date && JSON.stringify({ items: p.data.plan.items, unbook: p.data.plan.unbook }) === key);
    if (same) return null;
    return ledger.propose({ kind, title, body: [why, ...lines, 'おすすめ: このとおりにします。'].join('\n') }, PLANNER, { plan: { date, ...plan } });
  }

  return {
    device,
    notice,

    // The blocks of the next day. { date, done, proposals } (done: items put, moved or taken away).
    async planNight() {
      const now = ledger.now();
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2);
      const date = dateOf(start);
      const old = ledger.listProposals({ which: 'open' }).filter((p) => p.data?.plan);
      if (old.length) ledger.withdrawProposals(old.map((p) => p.id), { reason: '次の夜の案に替えた' }, PLANNER);

      const draft = await draftOf(start.toISOString(), end.toISOString());
      const all = [...draft.blocks, ...draft.travel];
      const led = (b) => Boolean(b.human_led);
      const fresh = all.filter((b) => !b.booking_id);
      const moved = all.filter((b) => b.booking_id);
      const shift = acts('reschedule_block');
      const put = acts('plan_timetable') ? fresh.filter((b) => !led(b)) : [];
      const out = carryOut(ledger, {
        unbook: shift ? draft.unbook : [],
        items: [...(shift ? moved.filter((b) => !led(b)) : []), ...put].map(itemOf),
      });
      // What did not go in, since a booking to be moved is still in the way, goes with that move.
      const blocked = out.left.filter((i) => !i.booking_id);
      const proposals = [
        proposePlan('plan_timetable', date, { items: fresh.filter((b) => !put.includes(b)).map(itemOf), unbook: [] },
          `${dayWords(start)} の枠を入れる`, `${dayWords(start)} の空いた時間に、次の枠を入れる案です。`),
        proposePlan('reschedule_block', date, {
          items: [...moved.filter((b) => !shift || led(b)).map(itemOf), ...(shift ? [] : blocked)], unbook: shift ? [] : draft.unbook,
        }, `${dayWords(start)} の枠を組み直す`, `${dayWords(start)} の枠が、ほかの予定と重なったか、要らなくなりました。`),
      ].filter(Boolean);
      const late = draft.left.filter((l) => l.misses_due).map((l) => `- ${l.title}(締切 ${String(l.due).slice(0, 10)}、あと${l.left_min}分)`);
      const body = [
        ...(out.done.length ? [`${dayWords(start)} の予定に入れました。`, ...out.done.map(doneLine)] : []),
        ...(late.length ? ['締切までに時間を取れないタスクがあります。', ...late] : []),
      ].join('\n');
      if (body) notice(body, { plan: { date } });
      log(`secretary: plan of ${date}: ${out.done.length} booked, ${proposals.length} proposal${proposals.length === 1 ? '' : 's'}`);
      return { date, done: out.done, proposals };
    },

    // An agent's request (ask_secretary): { settled, reply, request }. fields as chat.request takes them.
    settle(fields, writer) {
      const text = typeof fields.text === 'string' ? fields.text.trim() : '';
      if (!text) throw new LedgerError(['頼むことを text に書きます']);
      if (charLength(text) > REQUEST_MAX) throw new LedgerError([`頼むことは${REQUEST_MAX}字までです`]);
      const request = Object.fromEntries(Object.entries({ ...fields, text }).filter(([, v]) => v !== undefined && v !== null && v !== ''));
      const thread = ledger.ensureThread(AGENT_THREAD.kind, writer);
      const row = ledger.addMessage(thread.id, { role: 'system', body: requestBody(request), data: { request } }, writer);
      const answer = (settled, reply) => {
        ledger.addMessage(thread.id, { role: 'secretary', body: reply }, PLANNER);
        return { settled, reply, request: row };
      };
      const ask = (why) => answer(false, `${why}。いつにするかを、いまの会話でユーザーに聞き、決まった日時を starts_at と ends_at に入れて、もう一度頼んでください。`);

      // Moving or taking away a booking is not read out of a sentence: booking here would leave two.
      if (CHANGE.test(text)) return answer(false, `予定を動かす、消すことは、ここではできません。予定はそのままです。${device} に頼むように、いまの会話でユーザーに伝えてください。`);
      const task = request.task_id ? ledger.get(request.task_id) : null;
      if (request.task_id && task?.kind !== 'task') throw new LedgerError([`${request.task_id} というタスクはありません`]);
      if (task && ['done', 'discarded'].includes(task.state)) return answer(false, 'このタスクは、もう閉じています。');
      if (task?.mode === 'ai_worker') return answer(true, 'AI だけで進められるタスクなので、予定は取りません。いま始めてください。');
      if (!task) return ask('どのタスクの時間かが分からないので、予定を入れていません');

      const book = (s, e) => {
        const slot = { kind: 'task', task_id: task.id, starts_at: new Date(s).toISOString(), ends_at: new Date(e).toISOString() };
        const away = bookingPlaceProblems(ledger, slot);
        if (away.length) return ask('このタスクは家でしかできませんが、その時間は家にいない予定です');
        ledger.book({ ...slot, organizer: '秘書' }, PLANNER);
        notice(`${request.from ?? 'エージェント'} の頼みで、予定を入れました。\n- ${task.title}: ${span(s, e)}`, { plan: { date: dateOf(new Date(s)), from: request.from ?? null } });
        return answer(true, `「${task.title}」を ${span(s, e)} に入れました。`);
      };

      const now = ledger.now().getTime();
      if (request.starts_at || request.ends_at) {
        const s = ms(request.starts_at ?? NaN);
        const e = request.ends_at ? ms(request.ends_at) : s + (request.minutes ?? NaN) * MIN;
        if (Number.isNaN(s) || Number.isNaN(e) || e <= s) throw new LedgerError(['starts_at と ends_at(か minutes)を、時差つきの日時で渡します']);
        if (s < now) return ask('その時刻は、もう過ぎています');
        // What is there is not named: the agent may not be allowed to see it.
        if (clashes(ledger, s, e).length) return ask('その時間には、ほかの予定があります');
        return book(s, e);
      }
      // No time given: warifuri picks one only for what the person left to it.
      if (!acts('plan_timetable')) return ask('空いた時間に入れることは、まだ任されていません');
      const goal = task.goal_id ? ledger.get(task.goal_id) : null;
      if (goal?.human_led) return ask('ユーザーが主導するゴールのタスクです');
      const minutes = request.minutes ?? task.estimate_min ?? DEFAULT_ESTIMATE_MIN;
      const due = request.by ?? task.due ?? null;
      const m = DATE_ONLY.exec(due ?? '');
      const limit = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1).getTime() : due ? ms(due) : now + SETTLE_DAYS * 24 * 60 * MIN;
      if (Number.isNaN(limit)) throw new LedgerError(['by は YYYY-MM-DD か、時差つきの日時です']);
      const until = Math.min(limit, now + (SETTLE_MAX_DAYS - 1) * 24 * 60 * MIN);
      if (until <= now) return ask('期限が、もう過ぎています');
      const hours = preferHours(request.prefer);
      if (request.prefer && !hours) return ask('希望の時間帯が読み取れませんでした');
      const settings = readSettings(ledger);
      const bands = weekBands(settings.week.slots, now, until).filter((b) => b.profile && b.profile !== task.profile);
      const { days } = freeTimeFor(ledger, { from: new Date(now).toISOString(), to: new Date(until).toISOString(), only_at: task.only_at ?? null });
      const first = new Date(now);
      first.setMinutes(first.getMinutes() < 30 ? 30 : 60, 0, 0);
      for (const f of days.flatMap((d) => d.free)) {
        let s = Math.max(ms(f.starts_at), first.getTime());
        let e = ms(f.ends_at);
        if (hours) {
          const d = new Date(s);
          s = Math.max(s, new Date(d.getFullYear(), d.getMonth(), d.getDate(), hours[0]).getTime());
          e = Math.min(e, new Date(d.getFullYear(), d.getMonth(), d.getDate(), hours[1]).getTime());
        }
        // Not in the time of the week that is another profile's.
        for (const b of bands) if (ms(b.starts_at) < s + minutes * MIN && ms(b.ends_at) > s) s = Math.max(s, ms(b.ends_at));
        if (e - s >= minutes * MIN) return book(s, s + minutes * MIN);
      }
      return ask(`${dayWords(new Date(until - 1))} までに、${minutes}分続けて取れる空きがありません`);
    },

    // The person said yes to a proposal with a plan: { done, left } , with one note of what was done.
    carry(proposal) {
      const plan = proposal.data?.plan;
      if (!plan || proposal.state !== 'approved') return null;
      const out = carryOut(ledger, plan);
      const note = `${out.done.length}件を行った${out.left.length ? `(${out.left.length}件は、時間が過ぎたか、ほかの予定と重なったので行っていない)` : ''}`;
      ledger.markProposalDone(proposal.id, { note }, PLANNER);
      return { ...out, note };
    },

    // The changes the calendar watch took in: a note when one landed on a block.
    calendarChanged(changes) {
      const broke = brokenBy(ledger, changes ?? []);
      if (!broke.length) return null;
      const names = [...new Set(changes.filter((c) => ['created', 'moved'].includes(c.change)).map((c) => `「${c.title}」(${span(c.starts_at, c.ends_at)})`))];
      return notice(`カレンダーの予定が、作業の枠と重なりました。\n- 入った予定: ${names.slice(0, 5).join('、')}\n- 重なった枠: ${broke.slice(0, 5).map((b) => b.title).join('、')}`, { clash: broke.map((b) => b.id) });
    },
  };
}
