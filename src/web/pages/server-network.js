// 構成図, a tab of サーバー: the map of the home network as blocks with icons and the lines between
// them (netmap.js), the details of the block picked (beside it; on a phone in a sheet from the
// bottom), a mode to move the blocks by hand, and a form for one of them with its lines (or, put
// away, for the whole map as JSON). The map is the person's data, read from the ledger; agents
// change it with the network tool.

import { h, s, hhmm, md, phone, askCard } from '../ui.js';
import { changeOf, draftOf, layoutNetwork, networkStates, notDrawn, placesOf, settle } from '../netmap.js';
import { U, elbow } from '../netroute.js';
import { netIcon } from '../net-icons.js';

const KINDS = {
  internet: 'インターネット', router: 'ルーター', switch: 'スイッチ', wifi: 'Wi-Fi', server: 'サーバー', vm: 'VM', container: 'コンテナ',
  pc: 'PC', phone: 'スマホ・タブレット', device: '機器', service: 'サービス',
};
const LINKS = { wired: '有線', wireless: '無線', tunnel: 'VPN・トンネル' };
const STATES = { up: '稼働中', down: '止まっています', off: '停止', unknown: '監視に出ていません' };

// What the form starts from when there is no map: a made-up home, on addresses kept for documents.
const SAMPLE = {
  nodes: [
    { id: 'internet', name: 'インターネット', kind: 'internet' },
    { id: 'router', name: 'ルーター', kind: 'router', address: '192.0.2.1' },
    { id: 'nas', name: 'nas', kind: 'server', address: '192.0.2.10', note: '写真とバックアップ' },
    { id: 'photos', name: 'photos', kind: 'vm', on: 'nas' },
    { id: 'laptop', name: 'ノートPC', kind: 'pc' },
  ],
  links: [
    { from: 'internet', to: 'router' },
    { from: 'router', to: 'nas', label: '1 Gbps' },
    { from: 'router', to: 'laptop', kind: 'wireless' },
  ],
};

// Where a VM or the like can run, and how long each text may be (src/ledger/network.mjs).
const RUNS_ON = ['vm', 'container', 'service'];
const MAX = { name: 40, address: 60, note: 200, monitor: 40, label: 30 };

// editing: null, { json } (the whole map) or { id, draft } (one node; id null for a new one).
// moving: null, or { places, saving, problem } while the blocks are being moved (places as they are
// kept, null for automatic). width: the room for the drawing, once it was measured. fresh: the sheet
// was just opened; opener: the data key to give focus back to when it closes.
const view = { sel: null, editing: null, moving: null, more: false, width: null, fresh: false, opener: null };
export const networkBusy = () => view.editing !== null || view.moving !== null;

const pretty = (map) => {
  const rows = (list) => (list.length ? `[\n${list.map((x) => `    ${JSON.stringify(x)}`).join(',\n')}\n  ]` : '[]');
  return `{\n  "nodes": ${rows(map.nodes)},\n  "links": ${rows(map.links)}\n}`;
};

function openJson(network, ctx) {
  view.editing = { json: true, text: pretty(network.map ?? SAMPLE), version: network.version, problems: [], saving: false };
  ctx.rerender();
}

function openNode(map, id, ctx) {
  view.editing = { id, map: map ?? { nodes: [], links: [] }, draft: draftOf(map, id), problems: [], saving: false, removing: false };
  ctx.rerender();
}

const close = (ctx) => { view.editing = null; ctx.rerender(); };

async function send(body, ctx) {
  const e = view.editing;
  e.saving = true;
  e.problems = [];
  ctx.rerender();
  try {
    await ctx.api('/server/network', { method: 'POST', body });
    view.editing = null;
    // The details would cover what is next to it, and what is changed next.
    view.sel = null;
    await ctx.refresh();
  } catch (err) {
    e.saving = false;
    e.problems = err.body?.problems ?? ['保存できませんでした'];
    ctx.rerender();
  }
}

async function saveNode(ctx) {
  const e = view.editing;
  if (e.id === null) {
    // An agent may have added one since the form was opened: the new id must not be that one's.
    e.saving = true;
    e.map = await ctx.api('/server/network').then((r) => r.map ?? e.map, () => e.map);
    e.saving = false;
  }
  const out = changeOf(e.map, e.id, e.draft);
  if (out.problems) {
    e.problems = out.problems;
    ctx.rerender();
  } else if (out.change) send({ change: out.change }, ctx);
  else close(ctx);
}

function saveJson(ctx) {
  const e = view.editing;
  let map;
  try {
    map = JSON.parse(e.text);
  } catch (err) {
    e.problems = [`JSON として読めません: ${err.message}`];
    ctx.rerender();
    return;
  }
  send({ map, version: e.version }, ctx);
}

const problemList = (e) => (e.problems.length ? h('ul', { class: 'wf-net-problems', role: 'alert' }, ...e.problems.map((p) => h('li', { text: p }))) : null);
const actions = (e, ctx, save) => h('div', { class: 'wf-net-actions' },
  h('button', { type: 'button', class: 'wf-btn-line', text: 'キャンセル', disabled: e.saving, onclick: () => close(ctx) }),
  h('button', { type: 'button', class: 'wf-btn-primary', text: '保存', disabled: e.saving, onclick: () => save(ctx) }));

const choice = (key, value, options, onchange, attrs = {}) => h('select', { ...attrs, data: { key }, onchange: (ev) => onchange(ev.currentTarget.value) },
  ...options.map(([v, text]) => h('option', { value: v, selected: v === value, text })));

// One node: what it is, and what it is connected to.
function nodeForm(ctx) {
  const e = view.editing;
  const d = e.draft;
  const others = e.map.nodes.filter((n) => n.id !== e.id);
  const guests = e.map.nodes.filter((n) => n.on && n.on === e.id);
  const redraw = (set) => (v) => { set(v); ctx.rerender(); };
  const text = (k, label) => h('label', { class: 'wf-field' }, h('span', { text: label }),
    h('input', { type: 'text', maxlength: String(MAX[k]), autocomplete: 'off', data: { key: `net-f-${k}` }, value: d[k], oninput: (ev) => { d[k] = ev.currentTarget.value; } }));
  const pick = (key, label, value, options, set) => h('label', { class: 'wf-field' }, h('span', { text: label }), choice(key, value, options, set));
  const hosts = others.filter((n) => !n.on);
  const line = (l, i) => h('div', { class: 'wf-net-fline' },
    pick(`net-l-to-${i}`, '接続先', l.other, [['', '(選択なし)'], ...others.map((n) => [n.id, n.name])], (v) => { l.other = v; }),
    pick(`net-l-kind-${i}`, 'つなぎ方', l.kind, Object.entries(LINKS), (v) => { l.kind = v; }),
    h('label', { class: 'wf-field' }, h('span', { text: '速さなどのメモ' }), h('input', { type: 'text', maxlength: String(MAX.label), autocomplete: 'off', data: { key: `net-l-label-${i}` }, value: l.label, oninput: (ev) => { l.label = ev.currentTarget.value; } })),
    h('button', { type: 'button', class: 'wf-btn-line wf-btn-small', data: { key: `net-l-del-${i}` }, 'aria-label': `接続先${i + 1}を外す`, text: '外す', onclick: () => { d.lines.splice(i, 1); ctx.rerender(); } }));
  const remove = e.id === null ? null : h('div', { class: 'wf-net-remove' },
    guests.length ? h('p', { class: 'wf-muted', text: `${guests.map((g) => g.name).join('、')} が動いているため、この機器は削除できません` })
      : e.removing ? [
        h('p', { text: `${e.map.nodes.find((n) => n.id === e.id).name} と、つながる線を構成図から削除しますか？` }),
        h('div', { class: 'wf-net-actions' },
          h('button', { type: 'button', class: 'wf-btn-line', text: '削除しない', disabled: e.saving, onclick: () => { e.removing = false; ctx.rerender(); } }),
          h('button', { type: 'button', class: 'wf-btn-line wf-net-danger', text: '削除する', disabled: e.saving, onclick: () => send({ change: { remove_nodes: [e.id] } }, ctx) })),
      ] : h('button', { type: 'button', class: 'wf-btn-line wf-net-danger', data: { key: 'net-remove' }, text: '構成図から削除', disabled: e.saving, onclick: () => { e.removing = true; ctx.rerender(); } }));
  return h('section', { class: 'wf-surface wf-net-form' },
    h('h2', { text: e.id === null ? '機器を追加' : '機器を編集' }),
    text('name', '名前'),
    pick('net-f-kind', '種類', d.kind, Object.entries(KINDS), redraw((v) => { d.kind = v; if (!RUNS_ON.includes(v)) d.on = ''; })),
    RUNS_ON.includes(d.kind) || d.on ? pick('net-f-on', '動いている機械', d.on, [['', '(選択なし)'], ...hosts.map((n) => [n.id, n.name])], (v) => { d.on = v; }) : null,
    text('address', 'アドレス'), text('note', 'メモ'), text('monitor', '監視での名前か番号'),
    h('h3', { text: '接続先' }),
    ...d.lines.map(line),
    others.length ? h('button', { type: 'button', class: 'wf-btn-line wf-net-addline', data: { key: 'net-l-add' }, text: '接続先を追加', onclick: () => { d.lines.push({ other: '', kind: 'wired', label: '' }); ctx.rerender(); } })
      : h('p', { class: 'wf-muted', text: '接続先にできる機器はまだありません' }),
    problemList(e), actions(e, ctx, saveNode), remove);
}

function jsonForm(ctx) {
  const e = view.editing;
  return h('section', { class: 'wf-surface wf-net-form' },
    h('label', { class: 'wf-field' }, h('span', { text: '構成図の JSON' }),
      h('textarea', { rows: '22', spellcheck: 'false', data: { key: 'net-json', scroll: 'net-json' }, oninput: (ev) => { e.text = ev.currentTarget.value; }, text: e.text })),
    problemList(e), actions(e, ctx, saveJson));
}

const dot = (state) => (state ? h('span', { class: ['wf-devdot', state === 'up' && 'wf-fresh', state === 'down' && 'wf-devdot-bad'], title: STATES[state], 'aria-hidden': 'true' }) : null);

// The room for the drawing is known only once it is on the page: a guess first, then the real one.
let ctxNow = null;
let watching = false;
const room = () => view.width ?? (phone() ? window.innerWidth - 34 : window.innerWidth - 300);
function measure() {
  const el = document.querySelector('.wf-net-scroll');
  // A little wider is let be, so that a scroll bar that comes and goes does not draw it again and again.
  if (!el || view.moving || (el.clientWidth >= room() && el.clientWidth < room() + 24)) return;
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
  view.sel = null;
  ctx.rerender();
  document.querySelector(`[data-key="${CSS.escape(view.opener ?? '')}"]`)?.focus({ preventScroll: true });
}

// Moving a block, by pointer or with the arrow keys. While it moves only its own lines follow, by
// the plainest way; when it is let go it settles where there is room and all lines are led anew.
function movable(el, b, out, paths, ctx) {
  const others = out.boxes.filter((o) => o !== b);
  const put = (x, y) => {
    const places = placesOf(out);
    places.at[b.id] = [x, y, b.cols];
    view.moving.places = places;
    ctx.rerender();
  };
  const byId = new Map(out.boxes.map((o) => [o.id, o]));
  let from = null;
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    from = { x: e.clientX, y: e.clientY, bx: b.x, by: b.y, canvas: el.parentElement };
    from.left = from.canvas.getBoundingClientRect().left;
    from.top = from.canvas.getBoundingClientRect().top;
    el.setPointerCapture(e.pointerId);
    el.classList.add('wf-net-held');
  });
  el.addEventListener('pointermove', (e) => {
    if (!from) return;
    const now = from.canvas.getBoundingClientRect();
    // What was scrolled since counts as moved too.
    b.x = Math.max(0, Math.min(out.width - b.w, from.bx + e.clientX - from.x + from.left - now.left));
    b.y = Math.max(0, from.by + e.clientY - from.y + from.top - now.top);
    el.style.left = `${b.x}px`;
    el.style.top = `${b.y}px`;
    for (const { l, path, label } of paths) {
      if (l.a !== b.id && l.b !== b.id) continue;
      path.setAttribute('d', elbow(byId.get(l.a), byId.get(l.b)));
      if (label) label.style.visibility = 'hidden';
    }
    const edge = 60;
    const step = e.clientY < edge * 2 ? -12 : e.clientY > window.innerHeight - edge * 2 ? 12 : 0;
    if (step) el.closest('.wf-page-scroll')?.scrollBy(0, step);
  });
  const drop = (keep) => {
    if (!from) return;
    const { bx, by } = from;
    from = null;
    if (!keep || (Math.abs(b.x - bx) < U / 2 && Math.abs(b.y - by) < U / 2)) {
      b.x = bx;
      b.y = by;
      ctx.rerender();
      return;
    }
    const to = settle(b, others, out.width);
    put(to.x, to.y);
  };
  el.addEventListener('pointerup', () => drop(true));
  el.addEventListener('pointercancel', () => drop(false));
  el.addEventListener('keydown', (e) => {
    const way = { ArrowLeft: [-U, 0], ArrowRight: [U, 0], ArrowUp: [0, -U], ArrowDown: [0, U] }[e.key];
    if (!way) return;
    e.preventDefault();
    // On to the next place that is free that way.
    for (let k = 1; k <= 200; k += 1) {
      const x = b.x + way[0] * k;
      const y = b.y + way[1] * k;
      if (x < U || y < U || x + b.w > out.width - U) return;
      const at = settle({ ...b, x, y }, others, out.width);
      if (at.x === x && at.y === y) {
        put(x, y);
        return;
      }
    }
  });
}

const KIND_CLASS = (n) => `wf-net-k-${n.kind}`;

function drawing(network, states, ctx) {
  const { map } = network;
  const by = new Map(map.nodes.map((n) => [n.id, n]));
  const boxOf = (id) => by.get(id).on ?? id;
  const moving = view.moving !== null;
  const saved = moving ? view.moving.places : network.places?.[viewKey()] ?? null;
  const out = layoutNetwork(map, { avail: room(), phone: phone(), saved });
  const touches = (l) => view.sel !== null && (l.from === view.sel || l.to === view.sel);
  const paths = out.lines.map((l) => ({
    l: { ...l, a: boxOf(l.from), b: boxOf(l.to) },
    path: s('path', { d: l.d, class: `wf-net-line wf-net-${l.kind}${touches(l) ? ' wf-net-on' : ''}` }),
    label: l.label ? h('span', { class: ['wf-net-label', l.start && 'wf-net-label-start'], style: { left: `${l.lx}px`, top: `${l.ly}px` }, text: l.label }) : null,
  }));
  const says = (n) => [n.name, KINDS[n.kind] === n.name ? null : KINDS[n.kind], states[n.id] ? STATES[states[n.id]] : null].filter(Boolean).join('、');
  const block = (n, cls, style, ...children) => h(moving ? 'div' : 'button', {
    ...(moving ? {} : { type: 'button', 'aria-pressed': String(view.sel === n.id), 'aria-label': says(n), data: { key: `net-${n.id}` }, onclick: () => pick(n.id, ctx) }),
    class: [cls, KIND_CLASS(n), !moving && view.sel === n.id && 'wf-net-picked', states[n.id] === 'off' && 'wf-net-off'], title: n.name, style,
  }, h('span', { class: 'wf-net-icon' }, netIcon(n.kind), dot(states[n.id])), ...children);
  const words = (n) => h('span', { class: 'wf-net-words' }, h('b', { text: n.name }), n.address ? h('small', { text: n.address }) : null);
  const canvas = h('div', { class: ['wf-net-canvas', moving && 'wf-net-moving'], style: { width: `${out.width}px`, height: `${out.height}px` } },
    s('svg', { width: out.width, height: out.height, viewBox: `0 0 ${out.width} ${out.height}`, 'aria-hidden': 'true' }, ...paths.map((p) => p.path)),
    ...out.boxes.map((b) => {
      const n = by.get(b.id);
      const form = b.items.length ? 'frame' : out.form;
      const el = h('div', {
        class: ['wf-net-box', `wf-net-${form}`, KIND_CLASS(n)], style: { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px` },
        ...(moving ? { tabindex: '0', role: 'group', 'aria-label': `${n.name}。矢印キーで動かせます`, data: { key: `move-${n.id}` } } : {}),
      }, block(n, 'wf-net-head', null, words(n)),
      ...b.items.map((it) => block(by.get(it.id), 'wf-net-item', { left: `${it.x}px`, top: `${it.y}px` }, h('b', { text: by.get(it.id).name }))));
      if (moving) movable(el, b, out, paths, ctx);
      return el;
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
    moving ? null : card(map, states, ctx, out, canvas),
    kinds.length > 1 ? h('div', { class: 'wf-net-legend' }, ...kinds.map((k) => h('span', {},
      s('svg', { width: 28, height: 8, viewBox: '0 0 28 8', 'aria-hidden': 'true' }, s('path', { d: 'M1 4H27', class: `wf-net-line wf-net-${k}` })), LINKS[k]))) : null);
}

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
      h('aside', { class: ['wf-sheet', 'wf-net-card', fresh && 'wf-sheet-in'], role: 'dialog', 'aria-modal': 'true', 'aria-label': `${n.name}の詳細`, data: { scroll: `net-${n.id}` } }, head, ...about(n, map, states, ctx))];
  }
  const b = out.boxes.find((x) => x.id === (n.on ?? n.id));
  const wide = 260;
  const x = b.x + b.w + 12 + wide <= out.width ? b.x + b.w + 12 : b.x - 12 - wide >= 0 ? b.x - 12 - wide : out.width - wide;
  canvas.append(h('aside', { class: 'wf-net-card wf-net-float', 'aria-live': 'polite', 'aria-label': `${n.name}の詳細`, style: { left: `${Math.max(0, x)}px`, top: `${Math.max(8, Math.min(b.y, out.height - 300))}px`, width: `${wide}px` } }, head, ...about(n, map, states, ctx)));
  return null;
}

async function savePlaces(ctx) {
  const m = view.moving;
  m.saving = true;
  m.problem = null;
  ctx.rerender();
  try {
    await ctx.api('/server/network/places', { method: 'POST', body: { view: viewKey(), places: m.places } });
    await ctx.refresh();
    view.moving = null;
  } catch (err) {
    m.saving = false;
    m.problem = err.body?.problems?.join(' ') ?? '保存できませんでした';
  }
  ctx.rerender();
}

// The bar over the drawing while blocks are moved.
function movingBar(ctx) {
  const m = view.moving;
  return h('div', { class: 'wf-net-bar wf-net-movebar' },
    h('span', { text: 'ブロックを動かして、好きな場所に置けます' }),
    h('div', { class: 'wf-net-actions' },
      h('button', { type: 'button', class: 'wf-btn-line wf-btn-small', disabled: m.saving || m.places === null, data: { key: 'net-auto' }, onclick: () => { m.places = null; ctx.rerender(); }, text: '自動配置に戻す' }),
      h('button', { type: 'button', class: 'wf-btn-line wf-btn-small', disabled: m.saving, data: { key: 'net-move-cancel' }, onclick: () => { view.moving = null; ctx.rerender(); }, text: 'キャンセル' }),
      h('button', { type: 'button', class: 'wf-btn-primary wf-btn-small', disabled: m.saving, data: { key: 'net-move-save' }, onclick: () => savePlaces(ctx), text: '保存' })),
    m.problem ? h('p', { class: 'wf-tk-problem', role: 'alert', text: m.problem }) : null);
}

// The facts of a node, what it is connected to, and the way to its form.
function about(n, map, states, ctx) {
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
    h('button', { type: 'button', class: 'wf-btn-line wf-btn-small wf-net-edit', data: { key: `net-edit-${n.id}` }, 'aria-label': `${n.name}を編集`, text: '編集', onclick: () => openNode(map, n.id, ctx) }),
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
  if (view.editing) return view.editing.json ? jsonForm(ctx) : nodeForm(ctx);
  const add = h('button', { type: 'button', class: 'wf-btn-line wf-btn-small', data: { key: 'net-add' }, text: '機器を追加', onclick: () => openNode(network.map, null, ctx) });
  const move = h('button', { type: 'button', class: 'wf-btn-line wf-btn-small', data: { key: 'net-move' }, text: '配置を変更', onclick: () => { view.sel = null; view.moving = { places: network.places?.[viewKey()] ?? null, saving: false, problem: null }; ctx.rerender(); } });
  // Seldom wanted, so it is put away; open or not, it stays so when the screen is drawn again.
  const json = h('details', { class: 'wf-net-json', open: view.more, ontoggle: (e) => { view.more = e.currentTarget.open; } }, h('summary', { text: '構成図をまとめて編集' }),
    h('button', { type: 'button', class: 'wf-btn-line wf-btn-small', data: { key: 'net-json-open' }, text: 'JSON で編集', onclick: () => openJson(network, ctx) }));
  if (!network.map?.nodes.length) {
    return h('section', { class: 'wf-surface wf-table' }, h('div', { class: 'wf-empty wf-net-empty' }, h('span', { text: '構成図はまだありません' }), add, askCard(ASK_FIRST)), json);
  }
  const states = networkStates(network.map.nodes, detail);
  const at = network.updated_at ? new Date(network.updated_at) : null;
  return h('section', { class: 'wf-surface wf-net' },
    view.moving ? movingBar(ctx) : h('div', { class: 'wf-net-bar' }, h('span', { class: 'wf-muted', text: at ? `${md(at)} ${hhmm(at)} に変更` : '' }), h('div', { class: 'wf-net-actions' }, move, add)),
    view.moving ? null : missing(network.map.nodes, detail),
    drawing(network, states, ctx),
    view.moving ? null : json);
}

