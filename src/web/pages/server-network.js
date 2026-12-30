// 構成図, a tab of サーバー: the map of the home network as blocks with icons and the lines between
// them (netmap.js), and the details of the block picked (beside it; on a phone in a sheet from the
// bottom). It is only shown here: the map is the person's data, read from the ledger, and agents
// change it with the network tool.

import { h, s, hhmm, md, phone, askCard } from '../ui.js';
import { sendSheet } from '../motion.js';
import { layoutNetwork, networkStates, notDrawn } from '../netmap.js';
import { netIcon } from '../net-icons.js';

const KINDS = {
  internet: 'インターネット', router: 'ルーター', switch: 'スイッチ', wifi: 'Wi-Fi', server: 'サーバー', vm: 'VM', container: 'コンテナ',
  pc: 'PC', phone: 'スマホ・タブレット', device: '機器', service: 'サービス',
};
const LINKS = { wired: '有線', wireless: '無線', tunnel: 'VPN・トンネル' };
const STATES = { up: '稼働中', down: '止まっています', off: '停止', unknown: '監視に出ていません' };

// width: the room for the drawing, once it was measured. fresh: the sheet was just opened; opener:
// the data key to give focus back to when it closes.
const view = { sel: null, width: null, fresh: false, opener: null };

const dot = (state) => (state ? h('span', { class: ['wf-devdot', state === 'up' && 'wf-fresh', state === 'down' && 'wf-devdot-bad'], title: STATES[state], 'aria-hidden': 'true' }) : null);

// The room for the drawing is known only once it is on the page: a guess first, then the real one.
let ctxNow = null;
let watching = false;
const room = () => view.width ?? (phone() ? window.innerWidth - 34 : window.innerWidth - 300);
function measure() {
  const el = document.querySelector('.wf-net-scroll');
  // A little wider is let be, so that a scroll bar that comes and goes does not draw it again and again.
  if (!el || (el.clientWidth >= room() && el.clientWidth < room() + 24)) return;
  view.width = el.clientWidth;
  ctxNow.rerender();
}

const viewKey = () => (phone() ? 'narrow' : 'wide');

function pick(id, ctx) {
  const same = view.sel === id;
  view.opener = `net-${id}`;
  view.sel = same ? null : id;
  view.fresh = !same;
  ctx.rerender();
  if (!same && phone()) document.querySelector('[data-key="net-close"]')?.focus({ preventScroll: true });
}
function unpick(ctx) {
  if (phone()) sendSheet();
  view.sel = null;
  ctx.rerender();
  document.querySelector(`[data-key="${CSS.escape(view.opener ?? '')}"]`)?.focus({ preventScroll: true });
}

const KIND_CLASS = (n) => `wf-net-k-${n.kind}`;

function drawing(map, states, ctx) {
  const by = new Map(map.nodes.map((n) => [n.id, n]));
  const out = layoutNetwork(map, { avail: room(), phone: phone() });
  const touches = (l) => view.sel !== null && (l.from === view.sel || l.to === view.sel);
  const paths = out.lines.map((l) => ({
    path: s('path', { d: l.d, class: `wf-net-line wf-net-${l.kind}${touches(l) ? ' wf-net-on' : ''}` }),
    label: l.label ? h('span', { class: ['wf-net-label', l.start && 'wf-net-label-start'], style: { left: `${l.lx}px`, top: `${l.ly}px` }, text: l.label }) : null,
  }));
  const says = (n) => [n.name, KINDS[n.kind] === n.name ? null : KINDS[n.kind], states[n.id] ? STATES[states[n.id]] : null].filter(Boolean).join('、');
  const block = (n, cls, style, ...children) => h('button', {
    type: 'button', 'aria-pressed': String(view.sel === n.id), 'aria-label': says(n), data: { key: `net-${n.id}` }, onclick: () => pick(n.id, ctx),
    class: [cls, KIND_CLASS(n), view.sel === n.id && 'wf-net-picked', states[n.id] === 'off' && 'wf-net-off'], title: n.name, style,
  }, h('span', { class: 'wf-net-icon' }, netIcon(n.kind), dot(states[n.id])), ...children);
  const words = (n) => h('span', { class: 'wf-net-words' }, h('b', { text: n.name }), n.address ? h('small', { text: n.address }) : null);
  const canvas = h('div', { class: 'wf-net-canvas', style: { width: `${out.width}px`, height: `${out.height}px` } },
    s('svg', { width: out.width, height: out.height, viewBox: `0 0 ${out.width} ${out.height}`, 'aria-hidden': 'true' }, ...paths.map((p) => p.path)),
    ...out.boxes.map((b) => {
      const n = by.get(b.id);
      const form = b.items.length ? 'frame' : out.form;
      return h('div', {
        class: ['wf-net-box', `wf-net-${form}`, KIND_CLASS(n)], style: { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px` },
      }, block(n, 'wf-net-head', null, words(n)),
      ...b.items.map((it) => block(by.get(it.id), 'wf-net-item', { left: `${it.x}px`, top: `${it.y}px` }, h('b', { text: by.get(it.id).name }))));
    }),
    ...paths.map((p) => p.label));
  const kinds = Object.keys(LINKS).filter((k) => out.lines.some((l) => l.kind === k));
  ctxNow = ctx;
  requestAnimationFrame(measure);
  if (!watching) {
    watching = true;
    window.addEventListener('resize', measure);
  }
  return h('div', { class: 'wf-net-body' },
    h('div', { class: 'wf-net-scroll', data: { scroll: `network-${viewKey()}` } }, canvas),
    card(map, states, ctx, out, canvas),
    kinds.length > 1 ? h('div', { class: 'wf-net-legend' }, ...kinds.map((k) => h('span', {},
      s('svg', { width: 28, height: 8, viewBox: '0 0 28 8', 'aria-hidden': 'true' }, s('path', { d: 'M1 4H27', class: `wf-net-line wf-net-${k}` })), LINKS[k]))) : null);
}

// Left for another screen (app.js): no block is picked on the way back.
export const closeNetwork = () => { view.sel = null; };

// The details of the block picked: beside it, where it does not hide it, or in a sheet on a phone.
function card(map, states, ctx, out, canvas) {
  const n = map.nodes.find((x) => x.id === view.sel);
  if (!n) return null;
  const head = h('div', { class: 'wf-today-head' }, h('h2', { text: n.name }),
    h('button', { type: 'button', class: 'wf-close', 'aria-label': '閉じる', title: '閉じる', data: { key: 'net-close' }, onclick: () => unpick(ctx), text: '×' }));
  if (phone()) {
    const fresh = view.fresh;
    view.fresh = false;
    return [h('div', { class: ['wf-tk-veil', fresh && 'wf-tk-veil-in'], 'aria-hidden': 'true', onclick: () => unpick(ctx) }),
      h('aside', { class: ['wf-sheet', 'wf-net-card', fresh && 'wf-sheet-in'], role: 'dialog', 'aria-modal': 'true', 'aria-label': `${n.name}の詳細`, data: { scroll: `net-${n.id}` } }, head, ...about(n, map, states))];
  }
  const b = out.boxes.find((x) => x.id === (n.on ?? n.id));
  const wide = 260;
  const x = b.x + b.w + 12 + wide <= out.width ? b.x + b.w + 12 : b.x - 12 - wide >= 0 ? b.x - 12 - wide : out.width - wide;
  canvas.append(h('aside', { class: 'wf-net-card wf-net-float', 'aria-live': 'polite', 'aria-label': `${n.name}の詳細`, style: { left: `${Math.max(0, x)}px`, top: `${Math.max(8, Math.min(b.y, out.height - 300))}px`, width: `${wide}px` } }, head, ...about(n, map, states)));
  return null;
}

// The facts of a node, and what it is connected to.
function about(n, map, states) {
  const name = (id) => map.nodes.find((x) => x.id === id)?.name ?? id;
  const facts = [
    ['種類', KINDS[n.kind]], n.on ? ['動いている機械', name(n.on)] : null, n.address ? ['アドレス', n.address] : null,
    states[n.id] ? ['状態', STATES[states[n.id]]] : null, n.note ? ['メモ', n.note] : null,
  ].filter(Boolean);
  const lines = map.links.filter((l) => l.from === n.id || l.to === n.id);
  return [
    h('dl', { class: 'wf-net-facts' }, ...facts.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])),
    lines.length ? h('h3', { text: '接続先' }) : null,
    lines.length ? h('ul', { class: 'wf-net-links' }, ...lines.map((l) => h('li', {},
      h('b', { text: name(l.from === n.id ? l.to : l.from) }), h('span', { class: 'wf-muted', text: [LINKS[l.kind], l.label].filter(Boolean).join(' · ') })))) : null,
  ];
}

const ASK_FIRST = '自宅のネットワークの構成図を、warifuri の network で作ってください。実物か記録で確かめたものだけを書き、分からないところは聞いてください。';

// What the monitoring sees and the map lacks, and the words that ask an agent to add it.
function missing(nodes, detail) {
  const { machines, guests } = notDrawn(nodes, detail);
  if (!machines.length && !guests.length) return null;
  const names = [...machines, ...guests.map((g) => `${g.name}（${g.host}）`)].join('、');
  return h('div', { class: 'wf-net-new' }, h('p', {}, h('b', { text: '構成図にない機器' }), ` ${machines.length + guests.length}件`),
    askCard(`warifuri の構成図に、次の機器を network の change で足してください。役割とつなぎ方は、実物か記録で確かめてください: ${names}`));
}

// The tab. network: { map, version, updated_at }; detail: what the monitoring told, or null.
export function networkTab(network, detail, ctx) {
  const { map } = network;
  if (!map?.nodes.length) {
    return h('section', { class: 'wf-surface wf-table' }, h('div', { class: 'wf-empty wf-net-empty' }, h('span', { text: '構成図はまだありません' }), askCard(ASK_FIRST)));
  }
  const at = network.updated_at ? new Date(network.updated_at) : null;
  return h('section', { class: 'wf-surface wf-net' },
    at ? h('div', { class: 'wf-net-bar wf-muted', text: `${md(at)} ${hhmm(at)} に変更` }) : null,
    missing(map.nodes, detail),
    drawing(map, networkStates(map.nodes, detail), ctx));
}
