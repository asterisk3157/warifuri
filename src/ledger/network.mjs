// The map of the person's home network (構成図 of the server screen): the machines and network
// devices with what runs on them, and the lines between them. It is data of the person, kept in
// the ledger's settings table (section 'network', one JSON value) and never in the code. It is
// replaced whole; each change is recorded as entity 'settings', so what was there before can be
// read back from the records.
//
//   { nodes: [{ id, name, kind, on?, address?, note?, monitor? }],
//     links: [{ from, to, kind?, label? }] }
//
// on: the id of the machine a VM or a container runs on (drawn inside its box). monitor: the
// name the monitoring calls it by, for the mark of whether it is running (netmap.js).
//
// version is the id of the record of the last change (0: never written). A write says which
// version it read, so that of two writers the later one is told instead of wiping the other's.

import { LedgerError } from './ledger.mjs';

const SECTION = 'network';
export const NODE_KINDS = ['internet', 'router', 'switch', 'wifi', 'server', 'vm', 'container', 'pc', 'phone', 'device', 'service'];
export const LINK_KINDS = ['wired', 'wireless', 'tunnel'];
export const NODES_MAX = 100;
export const LINKS_MAX = 200;
export const NAME_MAX = 40;
export const ADDRESS_MAX = 60;
export const NOTE_MAX = 200;
export const LABEL_MAX = 30;

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function unknownKeys(value, allowed, label, problems) {
  const unknown = Object.keys(value).filter((k) => !allowed.includes(k));
  if (unknown.length) problems.push(`${label}に ${unknown.join('、')} は書けません(書けるのは ${allowed.join('、')})`);
}

// A one-line text up to max characters, trimmed; left out when it is not given.
function line(from, key, max, label, problems, { required = false } = {}) {
  const value = from[key];
  if ((value === undefined || value === null) && !required) return {};
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') problems.push(`${label}の ${key} を文字列で書きます`);
  else if ([...text].length > max) problems.push(`${label}の ${key} は ${max} 文字までです`);
  else if (CONTROL.test(text)) problems.push(`${label}の ${key} には改行や制御文字を入れられません`);
  else return { [key]: text };
  return {};
}

function oneOf(from, key, allowed, label, problems) {
  if (allowed.includes(from[key])) return { [key]: from[key] };
  problems.push(`${label}の ${key} は ${allowed.join('、')} のどれかです`);
  return {};
}

// The map as it is kept, or a LedgerError with every problem of it.
export function checkNetwork(value) {
  if (!isObject(value) || !Array.isArray(value.nodes) || !Array.isArray(value.links ?? [])) {
    throw new LedgerError(['構成図は { "nodes": [...], "links": [...] } の形です']);
  }
  const problems = [];
  unknownKeys(value, ['nodes', 'links'], '構成図', problems);
  if (value.nodes.length > NODES_MAX) problems.push(`nodes は ${NODES_MAX} 件までです`);
  if ((value.links ?? []).length > LINKS_MAX) problems.push(`links は ${LINKS_MAX} 件までです`);
  if (problems.length) throw new LedgerError(problems);

  const byId = new Map();
  const nodes = value.nodes.map((n, i) => {
    const label = `nodes の ${i + 1} 件目`;
    if (!isObject(n)) {
      problems.push(`${label}は { id, name, kind } の形です`);
      return null;
    }
    unknownKeys(n, ['id', 'name', 'kind', 'on', 'address', 'note', 'monitor'], label, problems);
    if (typeof n.id !== 'string' || !ID.test(n.id)) problems.push(`${label}の id は、英小文字、数字、ハイフンで 32 文字までです`);
    else if (byId.has(n.id)) problems.push(`id ${n.id} が2回あります`);
    else byId.set(n.id, n);
    return {
      id: n.id, ...line(n, 'name', NAME_MAX, label, problems, { required: true }), ...oneOf(n, 'kind', NODE_KINDS, label, problems),
      ...(n.on === undefined || n.on === null ? {} : { on: n.on }),
      ...line(n, 'address', ADDRESS_MAX, label, problems), ...line(n, 'note', NOTE_MAX, label, problems), ...line(n, 'monitor', NAME_MAX, label, problems),
    };
  });
  for (const n of nodes) {
    if (!n || n.on === undefined) continue;
    const host = byId.get(n.on);
    if (!host) problems.push(`${n.id} の on にある ${n.on} は、nodes にありません`);
    else if (n.on === n.id || (host.on !== undefined && host.on !== null)) problems.push(`${n.id} の on には、ほかの機械の上にない機械を書きます`);
  }
  const seen = new Set();
  const links = (value.links ?? []).map((l, i) => {
    const label = `links の ${i + 1} 件目`;
    if (!isObject(l)) {
      problems.push(`${label}は { from, to } の形です`);
      return null;
    }
    unknownKeys(l, ['from', 'to', 'kind', 'label'], label, problems);
    for (const end of ['from', 'to']) if (!byId.has(l[end])) problems.push(`${label}の ${end} にある ${l[end]} は、nodes にありません`);
    if (l.from === l.to) problems.push(`${label}は、同じものどうしをつないでいます`);
    const kind = l.kind ?? 'wired';
    const pair = JSON.stringify([[l.from, l.to].map(String).sort(), kind]);
    if (seen.has(pair)) problems.push(`${label}は、前と同じ線です`);
    seen.add(pair);
    return { from: l.from, to: l.to, ...oneOf({ kind }, 'kind', LINK_KINDS, label, problems), ...line(l, 'label', LABEL_MAX, label, problems) };
  });
  if (problems.length) throw new LedgerError(problems);
  return { nodes, links };
}

// { map: { nodes, links } | null, version, updated_at }.
export function readNetwork(ledger) {
  const raw = ledger.getSettings(SECTION).map;
  const last = ledger.records(SECTION).filter((r) => r.entity === 'settings').reduce((a, r) => (a === null || r.id > a.id ? r : a), null);
  return { map: raw === undefined ? null : JSON.parse(raw), version: last?.id ?? 0, updated_at: last?.at ?? null };
}

// Replaces the map (null removes it). version: the one that was read before the change.
export function writeNetwork(ledger, map, { version } = {}, writer) {
  const checked = map === null ? null : checkNetwork(map);
  const now = readNetwork(ledger);
  if (version !== now.version) {
    throw new LedgerError([`構成図は、読んだあとに変わっています。読み直してから書きます(いまの version は ${now.version})`]);
  }
  ledger.setSettings(SECTION, { map: checked === null ? null : JSON.stringify(checked) }, writer);
  return readNetwork(ledger);
}
