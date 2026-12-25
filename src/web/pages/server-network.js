// 構成図, a tab of サーバー: the map of the home network as boxes and lines (netmap.js), the details
// of the box picked, and a form for one of them with its lines (or, put away, for the whole map as
// JSON). A phone gets the boxes one under another instead, with the details in place. The map is the
// person's data, read from the ledger; agents change it with the network tool.

import { h, s, hhmm, md, phone, askCard } from '../ui.js';
import { changeOf, draftOf, layoutNetwork, networkStates, notDrawn, stackNetwork } from '../netmap.js';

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
const view = { sel: null, editing: null, placed: false, more: false };
export const networkBusy = () => view.editing !== null;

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

async function send(body, ctx, sel) {
  const e = view.editing;
  e.saving = true;
  e.problems = [];
  ctx.rerender();
  try {
    await ctx.api('/server/network', { method: 'POST', body });
    view.editing = null;
    if (sel !== undefined) view.sel = sel;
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
  } else if (out.change) send({ change: out.change }, ctx, out.id);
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
          h('button', { type: 'button', class: 'wf-btn-line wf-net-danger', text: '削除する', disabled: e.saving, onclick: () => send({ change: { remove_nodes: [e.id] } }, ctx, null) })),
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

function drawing(map, states, ctx) {
  const by = new Map(map.nodes.map((n) => [n.id, n]));
  const out = layoutNetwork(map);
  const pick = (id) => { view.sel = view.sel === id ? null : id; ctx.rerender(); };
  const button = (n, cls, ...children) => h('button', {
    type: 'button', class: [cls, view.sel === n.id && 'wf-net-picked'], 'aria-pressed': String(view.sel === n.id), data: { key: `net-${n.id}` }, onclick: () => pick(n.id),
  }, ...children);
  const touches = (l) => view.sel !== null && (l.from === view.sel || l.to === view.sel);
  const box = h('div', { class: 'wf-net-scroll', data: { scroll: 'network' } },
    h('div', { class: 'wf-net-canvas', style: { width: `${out.width}px`, height: `${out.height}px` } },
      s('svg', { width: out.width, height: out.height, viewBox: `0 0 ${out.width} ${out.height}`, 'aria-hidden': 'true' },
        ...out.lines.map((l) => s('path', { d: l.d, class: `wf-net-line wf-net-${l.kind}${touches(l) ? ' wf-net-on' : ''}` }))),
      ...out.boxes.map((b) => {
        const n = by.get(b.id);
        return h('div', { class: 'wf-net-box', style: { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px` } },
          button(n, 'wf-net-head', h('span', { class: 'wf-net-name' }, dot(states[n.id]), h('b', { class: 'wf-ellipsis', text: n.name })),
            h('span', { class: 'wf-net-sub wf-ellipsis', text: n.address ?? (KINDS[n.kind] === n.name ? '' : KINDS[n.kind]) })),
          ...b.items.map((it) => button(by.get(it.id), 'wf-net-item', dot(states[it.id]), h('span', { class: 'wf-ellipsis', text: by.get(it.id).name }))));
      }),
      ...out.lines.filter((l) => l.label).map((l) => h('span', { class: 'wf-net-label', style: { left: `${l.lx}px`, top: `${l.ly}px` }, text: l.label }))));
  // The internet is in the middle, so a narrow screen starts there.
  if (!view.placed) {
    requestAnimationFrame(() => {
      if (!box.isConnected) return;
      box.scrollLeft = (box.scrollWidth - box.clientWidth) / 2;
      view.placed = true;
    });
  }
  return box;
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

function details(map, states, ctx) {
  const n = map.nodes.find((x) => x.id === view.sel);
  if (!n) return h('aside', { class: 'wf-net-side' }, h('p', { class: 'wf-muted', text: '機器を選ぶと、詳細が表示されます' }));
  return h('aside', { class: 'wf-net-side', 'aria-live': 'polite' }, h('h2', { text: n.name }), ...about(n, map, states, ctx));
}

// The map on a phone: the network, the hosts with what runs on each, and the rest.
const GROUPS = [['network', 'ネットワーク'], ['hosts', 'ホスト'], ['others', 'そのほかの機器']];
function stacked(map, states, ctx) {
  const by = new Map(map.nodes.map((n) => [n.id, n]));
  const out = stackNetwork(map);
  const upText = (up) => up.map((l) => `${by.get(l.id).name}に${l.kind === 'wireless' ? '無線で' : ''}接続${l.label ? ` · ${l.label}` : ''}`).join('、');
  const row = (id, cls, sub) => {
    const n = by.get(id);
    const open = view.sel === id;
    return [
      h('button', { type: 'button', class: [cls, open && 'wf-net-picked'], 'aria-expanded': String(open), data: { key: `net-${id}` }, onclick: () => { view.sel = open ? null : id; ctx.rerender(); } },
        h('span', { class: 'wf-net-name' }, dot(states[id]), h('b', { text: n.name }), KINDS[n.kind] === n.name ? null : h('span', { class: 'wf-net-kind', text: KINDS[n.kind] })),
        sub ? h('span', { class: 'wf-net-sub', text: sub }) : null),
      open ? h('div', { class: 'wf-net-more' }, ...about(n, map, states, ctx)) : null,
    ];
  };
  return h('div', { class: 'wf-net-stack' }, ...GROUPS.filter(([key]) => out[key].length).map(([key, title]) => h('section', { class: 'wf-net-group' },
    h('h2', { text: title }),
    ...out[key].map((b) => h('div', { class: 'wf-net-card' },
      ...row(b.id, 'wf-net-head', [by.get(b.id).address, upText(b.up)].filter(Boolean).join(' · ')),
      b.items.length ? h('div', { class: 'wf-net-guests' }, ...b.items.flatMap((id) => row(id, 'wf-net-item'))) : null)))));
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
  // Seldom wanted, so it is put away; open or not, it stays so when the screen is drawn again.
  const json = h('details', { class: 'wf-net-json', open: view.more, ontoggle: (e) => { view.more = e.currentTarget.open; } }, h('summary', { text: '構成図をまとめて編集' }),
    h('button', { type: 'button', class: 'wf-btn-line wf-btn-small', data: { key: 'net-json-open' }, text: 'JSON で編集', onclick: () => openJson(network, ctx) }));
  if (!network.map?.nodes.length) {
    return h('section', { class: 'wf-surface wf-table' }, h('div', { class: 'wf-empty wf-net-empty' }, h('span', { text: '構成図はまだありません' }), add, askCard(ASK_FIRST)), json);
  }
  const states = networkStates(network.map.nodes, detail);
  const at = network.updated_at ? new Date(network.updated_at) : null;
  return h('section', { class: 'wf-surface wf-net' },
    h('div', { class: 'wf-net-bar' }, h('span', { class: 'wf-muted', text: at ? `${md(at)} ${hhmm(at)} に変更` : '' }), add),
    missing(network.map.nodes, detail),
    phone() ? stacked(network.map, states, ctx) : h('div', { class: 'wf-net-body' }, drawing(network.map, states, ctx), details(network.map, states, ctx)),
    json);
}

