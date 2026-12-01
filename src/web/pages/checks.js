// 確認待ち: only what the person decides here. Above, the two gates (関所): an answer of a task's
// conversation (or a handoff) held before it goes to an AI outside, and a task an AI outside made
// before it may be started. Below, what an AI outside finished that no conversation was told of.
// The rest is answered in the person's own conversation, which was told of it; the screen only
// says how many. 戻す and 向いていなかった ask for a line, or a reason, before they are sent.
// The screen is not drawn again while that is being written (busy).

import { h, skel, ago, profileChip } from '../ui.js';

const view = {
  back: null, // { id, decision: 'return' | 'unsuited' } while a reason is being written
  note: '', // the line being written
  reason: 'context_local', // why it was not work for the AI outside
  busy: null, // the id of the check whose answer is on its way
  problem: null, // { id, text } when an answer was refused
};
let latest = null;

const load = async (api) => {
  latest = await api('/checks');
  return latest;
};

// The words of the buttons, by kind: [yes, no].
const WORDS = {
  origin: ['外の AI に渡す', '渡さない'],
  outside: ['着手してよい', '破棄する'],
};
const KIND = { closed: '外の AI が終えたタスク', pr: 'PR', deploy: 'サーバーへの反映', draft: '下書き', outside: '外の AI が作ったタスク', origin: '元の会話の答え', other: 'その他' };
// What 戻す does to the task, said under the line.
const BACK = { closed: 'タスクを開き直します', outside: 'タスクを破棄します' };
const UNSUITED = [['context_local', '文脈が手元にしかない'], ['needs_person', '自分で決めることだった'], ['local_tools', '手元の道具が要る'], ['other', 'その他']];
const isWeb = (url) => /^https?:\/\//.test(url ?? '');

async function answer(c, decision, ctx) {
  view.busy = c.id;
  view.problem = null;
  ctx.rerender();
  try {
    const body = { decision };
    if (decision !== 'ok' && view.note.trim()) body.note = view.note.trim();
    if (decision === 'unsuited') body.reason = view.reason;
    latest = await ctx.api(`/checks/${encodeURIComponent(c.id)}`, { method: 'POST', body });
    view.back = null;
    view.note = '';
  } catch (err) {
    view.problem = { id: c.id, text: err.body?.problems?.join(' ') ?? '送れませんでした' };
  }
  view.busy = null;
  ctx.refresh();
}

function backForm(c, ctx) {
  const unsuited = view.back.decision === 'unsuited';
  const input = h('textarea', {
    rows: '2', placeholder: unsuited ? 'ひとこと(なくてもよい)' : '理由(なくてもよい)', 'aria-label': '理由', data: { key: `note-${c.id}` },
    oninput: (e) => { view.note = e.target.value; },
  });
  input.value = view.note;
  requestAnimationFrame(() => input.focus());
  const select = unsuited
    ? h('select', { 'aria-label': '向いていなかった理由', data: { key: `reason-${c.id}` }, onchange: (e) => { view.reason = e.target.value; } },
      ...UNSUITED.map(([v, t]) => {
        const o = h('option', { value: v, text: t });
        if (v === view.reason) o.selected = true;
        return o;
      }))
    : null;
  const no = WORDS[c.kind]?.[1] ?? '戻す';
  return h('div', { class: 'wf-ck-back' },
    select,
    input,
    !unsuited && BACK[c.kind] && c.task ? h('p', { class: 'wf-ck-hint', text: BACK[c.kind] }) : null,
    unsuited ? h('p', { class: 'wf-ck-hint', text: 'タスクを手元に戻し、似たタスクを外の AI が取らないようにします' }) : null,
    h('span', { class: 'wf-ck-acts' },
      h('button', { type: 'button', class: 'wf-btn-primary', text: unsuited ? '送る' : no, disabled: view.busy === c.id, onclick: () => answer(c, view.back.decision, ctx) }),
      h('button', { type: 'button', class: 'wf-btn-line', text: 'キャンセル', onclick: () => { view.back = null; view.note = ''; ctx.rerender(); } })));
}

// The question (or the handoff asked for) and the answer, and what the answering machine noticed.
function originBlock(o) {
  if (o.purged) return h('p', { class: 'wf-ck-hint', text: '保存期間を過ぎたため、本文は削除されました' });
  return h('div', { class: 'wf-ck-origin' },
    // A handoff is asked in the ledger's own fixed words, so only that it was asked is said.
    o.kind === 'handoff'
      ? h('span', { class: 'wf-ck-label', text: `${o.asker} が作業の前に引き継ぎ書を頼みました` })
      : h('span', { class: 'wf-ck-label', text: `${o.asker} の質問` }),
    o.kind === 'handoff' ? null : h('p', { class: 'wf-ck-body', text: o.question ?? '' }),
    o.answer ? h('span', { class: 'wf-ck-label', text: '元の会話の答え' }) : null,
    o.answer ? h('p', { class: 'wf-ck-body wf-ck-answer', text: o.answer }) : null,
    (o.flags ?? []).length ? h('span', { class: 'wf-ck-label', text: '止まった理由' }) : null,
    ...(o.flags ?? []).map((f) => h('p', { class: 'wf-ck-hint', text: f })));
}

function row(c, data, ctx) {
  const busy = view.busy === c.id;
  const writing = view.back?.id === c.id;
  const kind = c.origin?.kind === 'handoff' ? '引き継ぎ書' : (KIND[c.kind] ?? c.kind);
  const meta = [kind, c.device, ago(c.created_at, new Date(data.now))].filter(Boolean).join(' · ');
  const [yes, no] = WORDS[c.kind] ?? ['OK', '戻す'];
  const open = (decision) => () => { view.back = { id: c.id, decision }; view.note = ''; view.problem = null; ctx.rerender(); };
  return h('li', { class: 'wf-ck-row' },
    h('div', { class: 'wf-ck-main' },
      h('span', { class: 'wf-ck-meta' }, profileChip(c.profile, data.colors), h('span', { text: meta })),
      h('span', { class: 'wf-ck-title', text: c.task?.title ?? c.title }),
      c.body && c.kind !== 'outside' ? h('p', { class: 'wf-ck-body', text: c.body }) : null,
      c.origin ? originBlock(c.origin) : null,
      c.assumed?.length ? h('span', { class: 'wf-ck-label', text: '外の AI が自分で決めたこと' }) : null,
      ...(c.assumed ?? []).map((a) => h('p', { class: 'wf-ck-body', text: `・${a}` })),
      c.origin ? null : isWeb(c.url) ? h('a', { class: 'wf-ck-link', href: c.url, target: '_blank', rel: 'noopener noreferrer', text: c.url }) : c.url ? h('span', { class: 'wf-ck-link', text: c.url }) : null,
      view.problem?.id === c.id ? h('p', { class: 'wf-tk-problem', role: 'alert', text: view.problem.text }) : null,
      writing ? backForm(c, ctx) : null),
    writing ? null : h('span', { class: 'wf-ck-acts' },
      h('button', { type: 'button', class: 'wf-btn-primary', text: yes, disabled: busy, data: { key: `ok-${c.id}` }, onclick: () => answer(c, 'ok', ctx) }),
      h('button', { type: 'button', class: 'wf-btn-line', text: no, disabled: busy, data: { key: `back-${c.id}` }, onclick: open('return') }),
      c.kind === 'closed' && c.task ? h('button', { type: 'button', class: 'wf-btn-line', text: '向いていなかった', disabled: busy, data: { key: `unsuited-${c.id}` }, onclick: open('unsuited') }) : null));
}

function section(title, hint, list, data, ctx) {
  if (!list.length) return null;
  return h('section', { class: 'wf-surface' },
    h('div', { class: 'wf-table-head' }, h('h2', { text: `${title} ${list.length}件` })),
    hint ? h('p', { class: 'wf-ck-hint wf-ck-lead', text: hint }) : null,
    h('ul', { class: 'wf-ck-list' }, ...list.map((c) => row(c, data, ctx))));
}

function render(data, ctx) {
  const none = !data.gates.length && !data.untold.length;
  return h('div', { class: 'wf-page-scroll', data: { scroll: 'checks' } },
    ctx.head('確認待ち'), ctx.banner(),
    section('外の AI に渡す前に決めること', '手元の会話からは決められないものです。', data.gates, data, ctx),
    section('手元の会話に届かなかったもの', '元の会話がないか、閉じられていたものです。', data.untold, data, ctx),
    none ? h('section', { class: 'wf-surface' }, h('p', { class: 'wf-empty', text: 'いまここで決めることはありません' })) : null,
    data.elsewhere ? h('p', { class: 'wf-ck-hint wf-ck-elsewhere', text: `ほかの ${data.elsewhere}件は、外の AI が作業した手元の会話で知らせています。その会話で決めます。` }) : null);
}

function skeleton(ctx) {
  return h('div', { class: 'wf-page-scroll' }, ctx.head('確認待ち'), ctx.banner(),
    h('section', { class: 'wf-surface', 'aria-busy': 'true' },
      h('div', { class: 'wf-table-head' }, skel('120px', '18px')),
      h('ul', { class: 'wf-ck-list' }, ...[0, 1].map(() => h('li', { class: 'wf-ck-row' }, skel('60%', '16px'))))));
}

// While a reason is being written or an answer is on its way, the screen is left as it is.
const busy = () => view.back !== null || view.busy !== null;

export default { load, render, skeleton, busy };
