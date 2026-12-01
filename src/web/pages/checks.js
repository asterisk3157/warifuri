// 確認待ち: what an AI finished and the person has yet to look at, oldest first, each with OK
// and 戻す. 戻す asks for a line why (it may be left empty) before it is sent. Below, the last
// answers, and the questions AIs outside put to tasks' conversations. The screen is not drawn
// again while a reason is being written (busy).

import { h, skel, ago, profileChip } from '../ui.js';

const view = {
  back: null, // the id of the check whose reason is being written
  note: '', // the reason being written
  busy: null, // the id of the check whose answer is on its way
  problem: null, // { id, text } when an answer was refused
};
let latest = null;

const load = async (api) => {
  latest = await api('/checks');
  return latest;
};

const KIND = { closed: 'AI が閉じたタスク', pr: 'PR', deploy: 'サーバーへの反映', draft: '下書き', outside: '外から来たタスク', origin: '元の会話への質問', other: 'その他' };
// What 戻す does to the task, said under the reason.
const BACK = { closed: 'タスクを開き直します', outside: 'タスクを破棄します' };
// A question to a task's conversation and where it stands.
const ORIGIN_STATE = { queued: '回答待ち', running: '回答中', answered: '確認待ち', ok: '渡した', returned: '渡さない', refused: '断った', failed: '失敗' };
const isWeb = (url) => /^https?:\/\//.test(url ?? '');

async function answer(c, decision, ctx) {
  view.busy = c.id;
  view.problem = null;
  ctx.rerender();
  try {
    latest = await ctx.api(`/checks/${encodeURIComponent(c.id)}`, { method: 'POST', body: { decision, ...(decision === 'return' && view.note.trim() ? { note: view.note.trim() } : {}) } });
    view.back = null;
    view.note = '';
  } catch (err) {
    view.problem = { id: c.id, text: err.body?.problems?.join(' ') ?? '送れませんでした' };
  }
  view.busy = null;
  ctx.refresh();
}

function backForm(c, ctx) {
  const input = h('textarea', {
    rows: '2', placeholder: '戻す理由', 'aria-label': '戻す理由', data: { key: `note-${c.id}` },
    oninput: (e) => { view.note = e.target.value; },
  });
  input.value = view.note;
  requestAnimationFrame(() => input.focus());
  return h('div', { class: 'wf-ck-back' },
    input,
    BACK[c.kind] && c.task ? h('p', { class: 'wf-ck-hint', text: BACK[c.kind] }) : null,
    c.origin?.state === 'answered' ? h('p', { class: 'wf-ck-hint', text: `答えを ${c.origin.asker} に渡しません` }) : null,
    h('span', { class: 'wf-ck-acts' },
      h('button', { type: 'button', class: 'wf-btn-primary', text: '戻す', disabled: view.busy === c.id, onclick: () => answer(c, 'return', ctx) }),
      h('button', { type: 'button', class: 'wf-btn-line', text: 'キャンセル', onclick: () => { view.back = null; view.note = ''; ctx.rerender(); } })));
}

// The question and the answer side by side, and what the answering machine noticed in the answer.
function originBlock(o) {
  if (o.purged) return h('p', { class: 'wf-ck-hint', text: '保存期間を過ぎたため、本文は削除されました' });
  return h('div', { class: 'wf-ck-origin' },
    h('span', { class: 'wf-ck-label', text: `${o.asker} の質問` }),
    h('p', { class: 'wf-ck-body', text: o.question ?? '' }),
    o.answer ? h('span', { class: 'wf-ck-label', text: '答え' }) : null,
    o.answer ? h('p', { class: 'wf-ck-body wf-ck-answer', text: o.answer }) : null,
    ...(o.flags ?? []).map((f) => h('p', { class: 'wf-ck-hint', text: f })));
}

function openRow(c, data, ctx) {
  const busy = view.busy === c.id;
  const meta = [KIND[c.kind] ?? c.kind, c.device, ago(c.created_at, new Date(data.now))].filter(Boolean).join(' · ');
  return h('li', { class: 'wf-ck-row' },
    h('div', { class: 'wf-ck-main' },
      h('span', { class: 'wf-ck-meta' }, profileChip(c.profile, data.colors), h('span', { text: meta })),
      h('span', { class: 'wf-ck-title', text: c.title }),
      c.body ? h('p', { class: 'wf-ck-body', text: c.body }) : null,
      c.origin ? originBlock(c.origin) : null,
      c.origin ? null : isWeb(c.url) ? h('a', { class: 'wf-ck-link', href: c.url, target: '_blank', rel: 'noopener noreferrer', text: c.url }) : c.url ? h('span', { class: 'wf-ck-link', text: c.url }) : null,
      view.problem?.id === c.id ? h('p', { class: 'wf-tk-problem', role: 'alert', text: view.problem.text }) : null,
      view.back === c.id ? backForm(c, ctx) : null),
    view.back === c.id ? null : h('span', { class: 'wf-ck-acts' },
      h('button', { type: 'button', class: 'wf-btn-primary', text: 'OK', disabled: busy, data: { key: `ok-${c.id}` }, onclick: () => answer(c, 'ok', ctx) }),
      h('button', { type: 'button', class: 'wf-btn-line', text: '戻す', disabled: busy, data: { key: `back-${c.id}` }, onclick: () => { view.back = c.id; view.note = ''; view.problem = null; ctx.rerender(); } })));
}

function decidedRow(c, data) {
  return h('li', { class: 'wf-ck-row wf-ck-done' },
    h('div', { class: 'wf-ck-main' },
      h('span', { class: 'wf-ck-meta' }, h('span', { text: [KIND[c.kind] ?? c.kind, ago(c.decided_at, new Date(data.now))].join(' · ') })),
      h('span', { class: 'wf-ck-title', text: c.title }),
      c.note ? h('p', { class: 'wf-ck-body', text: c.note }) : null),
    h('span', { class: ['wf-ck-state', c.state === 'ok' ? 'wf-ck-ok' : 'wf-ck-returned'], text: c.state === 'ok' ? 'OK' : '差し戻し' }));
}

// A question as it was asked and what was given back: the answer of one that was passed on
// (by itself when nothing was found in it), so it can be looked at afterwards.
function originRow(o, data) {
  const state = o.state === 'ok' && o.auto ? '自動で渡した' : (ORIGIN_STATE[o.state] ?? o.state);
  const meta = [o.asker, state, ago(o.created_at, new Date(data.now))].join(' · ');
  return h('li', { class: 'wf-ck-row wf-ck-done' },
    h('div', { class: 'wf-ck-main' },
      h('span', { class: 'wf-ck-meta' }, h('span', { text: meta })),
      h('span', { class: 'wf-ck-title', text: o.task_title ?? o.task_id }),
      o.purged ? null : h('p', { class: 'wf-ck-body', text: o.question ?? '' }),
      !o.purged && o.state === 'ok' && o.answer ? h('p', { class: 'wf-ck-body wf-ck-answer', text: o.answer }) : null));
}

// How many days are left of each device's Claude Code sign-in, shown from LOGIN_SHOW_DAYS before.
const LOGIN_SHOW_DAYS = 14;
function loginLines(data) {
  const now = new Date(data.now);
  const soon = (data.logins ?? [])
    .map((l) => ({ ...l, days: Math.max(0, Math.floor((Date.parse(l.ends) - now.getTime()) / 86_400_000)) }))
    .filter((l) => l.days <= LOGIN_SHOW_DAYS);
  if (!soon.length) return null;
  const many = (data.logins ?? []).length > 1;
  return h('section', { class: 'wf-surface wf-ck-login' }, ...soon.map((l) => {
    const d = new Date(l.ends);
    return h('p', { class: ['wf-ck-body', l.days <= 4 ? 'wf-ck-returned' : null], text: `${many ? `${l.device} の ` : ''}Claude のサインインはあと ${l.days} 日(${d.getMonth() + 1}/${d.getDate()} まで)` });
  }));
}

function render(data, ctx) {
  return h('div', { class: 'wf-page-scroll', data: { scroll: 'checks' } },
    ctx.head('確認待ち'), ctx.banner(),
    loginLines(data),
    h('section', { class: 'wf-surface' },
      h('div', { class: 'wf-table-head' }, h('h2', { text: `未確認 ${data.open.length}件` })),
      data.open.length
        ? h('ul', { class: 'wf-ck-list' }, ...data.open.map((c) => openRow(c, data, ctx)))
        : h('p', { class: 'wf-empty', text: '確認待ちはありません' })),
    data.decided.length
      ? h('section', { class: 'wf-surface' },
        h('div', { class: 'wf-table-head' }, h('h2', { text: '確認済み' })),
        h('ul', { class: 'wf-ck-list' }, ...data.decided.map((c) => decidedRow(c, data))))
      : null,
    data.origin?.length
      ? h('section', { class: 'wf-surface' },
        h('div', { class: 'wf-table-head' }, h('h2', { text: '元の会話への質問' })),
        h('ul', { class: 'wf-ck-list' }, ...data.origin.map((o) => originRow(o, data))))
      : null);
}

function skeleton(ctx) {
  return h('div', { class: 'wf-page-scroll' }, ctx.head('確認待ち'), ctx.banner(),
    h('section', { class: 'wf-surface', 'aria-busy': 'true' },
      h('div', { class: 'wf-table-head' }, skel('120px', '18px')),
      h('ul', { class: 'wf-ck-list' }, ...[0, 1, 2].map(() => h('li', { class: 'wf-ck-row' }, skel('60%', '16px'))))));
}

// While a reason is being written or an answer is on its way, the screen is left as it is.
const busy = () => view.back !== null || view.busy !== null;

export default { load, render, skeleton, busy };
