// What a device with a scope (a guest, such as an AI that runs in someone else's cloud) may see
// and write, kept as JSON on its row in devices (devices.scope). A device without a scope is an
// agent or the secretary and works as before.
//
// { profiles, hide, write, write_profiles }:
// - profiles: the profiles it may see, or null for all. Goals, tasks and bookings with no
//   profile are always seen.
// - hide: { <profile>: [what] }, what of that profile it may not see:
//   people (the people and their memos), knowledge (knowledge.md, knowledge/, procedures/, the
//   inbox) and details (of goals and tasks only the title, due date, state and goal are shown;
//   body, next, result, done_when, outcome, records, holds and links are not).
//   It also may not write notes to a profile with anything hidden, nor 下調べ (prep) to a task
//   of a profile whose details are hidden.
// - write: the write tools it may call, out of WRITE_TOOLS. Every other write tool is left out.
// - write_profiles: the profiles whose tasks it may hold, close and write 下調べ to, or null when
//   not set. Set, a task of another profile, or with no profile (it cannot be told from work),
//   is refused. Not set, holding and closing are refused altogether, and 下調べ goes as before
//   (to any profile it sees in full). This is how work is kept out of a guest's hands while it
//   still sees it (原則11): the ledger refuses, not the guest's prompt.
//
// { kind: 'agent', profiles, hide, write_profiles } is the other kind: an agent on the person's
// own machine that edits files there, but is to be kept from some profiles. In write_profiles
// (required) it works as a device without a scope does, with places, holds and the hooks. A
// profile in hide is not seen at all, titles included, and so cannot be hidden in part. While
// anything is hidden, what has no profile is not seen either, since it cannot be told from a
// hidden one. Its write tools are always AGENT_WRITE_TOOLS. With network: true it may also read and
// replace the map of the home network (構成図), which belongs to no profile and so is shown whole.
// A scope with no kind is a guest's, and never has the map.

export const HIDE_ITEMS = ['people', 'knowledge', 'details'];
export const WRITE_TOOLS = ['note', 'ask_secretary', 'prep', 'start', 'release', 'close', 'create_task', 'add_check', 'ask_origin'];
export const GUEST_WRITE = ['note', 'ask_secretary', 'prep'];
export const AGENT_WRITE_TOOLS = [
  'place', 'start', 'release', 'close', 'update', 'defer', 'wait', 'resume', 'reopen', 'create_task',
  'prep', 'rate_prep', 'note', 'add_check', 'ask_secretary',
];

export const isAgentScope = (scope) => scope?.kind === 'agent';
export const isGuestScope = (scope) => Boolean(scope) && !isAgentScope(scope);

const nfc = (s) => s.trim().normalize('NFC');
// Hiding matches loosely (width, case, spaces), so a near spelling of a hidden name is hidden too.
const loose = (s) => s.normalize('NFKC').trim().toLowerCase();
const hiddenFromAgent = (scope, profile) => Object.keys(scope.hide).some((p) => loose(p) === loose(profile));

const isList = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string' && s.trim() !== '');

// The scope in its stored form, or { problems } when it cannot be one.
export function normalizeScope(input) {
  const problems = [];
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { problems: ['範囲は { profiles, hide, write, write_profiles } の形です'] };
  const unknown = Object.keys(input).filter((k) => !['kind', 'profiles', 'hide', 'write', 'write_profiles', 'network'].includes(k));
  if (unknown.length) problems.push(`範囲に知らない項目があります: ${unknown.join(', ')}`);
  const kind = input.kind ?? null;
  if (kind !== null && kind !== 'agent') problems.push(`範囲の種類(kind)は agent だけです(${kind})`);
  const network = input.network ?? false;
  if (typeof network !== 'boolean') problems.push('network は true か false です');
  else if (network && kind !== 'agent') problems.push('構成図(network)を許せるのは、エージェント向けの範囲だけです');
  let profiles = null;
  if (input.profiles !== undefined && input.profiles !== null) {
    if (!isList(input.profiles)) problems.push('profiles はプロフィールの名前の一覧です');
    else profiles = [...new Set(input.profiles.map((s) => s.trim()))];
  }
  const hide = {};
  if (input.hide !== undefined && input.hide !== null) {
    if (typeof input.hide !== 'object' || Array.isArray(input.hide)) problems.push('hide は { プロフィール: [people, knowledge, details] } の形です');
    else {
      for (const [p, items] of Object.entries(input.hide)) {
        if (!isList(items) || items.length === 0) {
          problems.push(`hide の ${p} には、伏せるもの(${HIDE_ITEMS.join(', ')})を1つ以上書きます`);
          continue;
        }
        const bad = items.filter((i) => !HIDE_ITEMS.includes(i));
        if (bad.length) problems.push(`hide の ${p} に知らないものがあります: ${bad.join(', ')}(使えるのは ${HIDE_ITEMS.join(', ')})`);
        hide[p.trim()] = HIDE_ITEMS.filter((i) => items.includes(i));
      }
    }
  }
  let write = [...GUEST_WRITE];
  if (kind !== 'agent' && input.write !== undefined && input.write !== null) {
    if (!Array.isArray(input.write) || !input.write.every((s) => typeof s === 'string')) problems.push('write は書き込みのツールの名前の一覧です');
    else {
      const bad = input.write.filter((w) => !WRITE_TOOLS.includes(w));
      if (bad.length) problems.push(`範囲つきの鍵に許せる書き込みは ${WRITE_TOOLS.join(', ')} だけです(${bad.join(', ')} は許せません)`);
      write = WRITE_TOOLS.filter((w) => input.write.includes(w));
    }
  }
  let writeProfiles = null;
  if (input.write_profiles !== undefined && input.write_profiles !== null) {
    if (!Array.isArray(input.write_profiles) || !input.write_profiles.every((s) => typeof s === 'string' && s.trim() !== '')) {
      problems.push('write_profiles は、書いてよいプロフィールの名前の一覧です');
    } else writeProfiles = [...new Set(input.write_profiles.map((s) => s.trim()))];
  }
  if (kind === 'agent') {
    const agent = {
      kind,
      profiles: profiles && [...new Set(profiles.map(nfc))],
      hide: Object.fromEntries(Object.entries(hide).map(([p, items]) => [nfc(p), items])),
      write: [...AGENT_WRITE_TOOLS],
      write_profiles: [...new Set((writeProfiles ?? []).map(nfc))],
      ...(network === true ? { network } : {}),
    };
    for (const [p, items] of Object.entries(agent.hide)) {
      if (items.length < HIDE_ITEMS.length) problems.push(`エージェント向けの範囲では、伏せたプロフィールは題も見せません。${p} の一部だけを伏せることはできません`);
    }
    if (!agent.write_profiles.length) problems.push('エージェント向けの範囲には、書いてよいプロフィール(write_profiles)が1つ以上要ります');
    const unseen = agent.write_profiles.filter((p) => !seesProfile(agent, p));
    if (unseen.length) problems.push(`見せないプロフィールには書かせられません: ${unseen.join(', ')}`);
    return problems.length ? { problems } : { scope: agent };
  }
  if (problems.length) return { problems };
  return { scope: { profiles, hide, write, write_profiles: writeProfiles } };
}

// The stored text read back, or null for a device with no scope.
export function parseScope(text) {
  if (text === null || text === undefined) return null;
  try {
    const out = normalizeScope(JSON.parse(text));
    // A stored scope that no longer reads hides everything, rather than nothing.
    return out.scope ?? { profiles: [], hide: {}, write: [], write_profiles: null };
  } catch {
    return { profiles: [], hide: {}, write: [], write_profiles: null };
  }
}

// Whether an agent's scope leaves anything out of its sight.
export const hidesAny = (scope) => scope.profiles !== null || Object.keys(scope.hide).length > 0;

// Whether the scope lets the profile be seen at all. A null profile always is by a guest, and by
// an agent only when nothing is hidden from it.
export function seesProfile(scope, profile) {
  if (!isAgentScope(scope)) return guestSees(scope, profile);
  if (typeof profile !== 'string' || profile === '') return !hidesAny(scope);
  return !hiddenFromAgent(scope, profile) && (!scope.profiles || scope.profiles.includes(profile.normalize('NFC')));
}
const guestSees = (scope, profile) => !scope.profiles || profile === null || profile === undefined || scope.profiles.includes(profile);

// Whether `what` of the profile is hidden (also true when the profile is not seen at all).
export const hides = (scope, profile, what) =>
  !seesProfile(scope, profile) || Boolean(profile && (scope.hide[profile] ?? []).includes(what));

// Whether the scope may hold, close and write 下調べ to a task of this profile: a profile named
// in write_profiles that it sees in full. A task with no profile never may, nor anything when
// write_profiles is not set.
export const writesProfile = (scope, profile) =>
  Array.isArray(scope.write_profiles) && typeof profile === 'string' &&
  scope.write_profiles.includes(isAgentScope(scope) ? profile.normalize('NFC') : profile) &&
  seesProfile(scope, profile) && !hides(scope, profile, 'details');
