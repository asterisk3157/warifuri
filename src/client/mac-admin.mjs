// `warifuri mac-admin <plan.json>`: what needs the Mac's administrator, all of it with one
// password. An agent writes what is to be done, this command makes the list from that itself (so
// that what the person reads is what runs), and macOS asks for the password once, in its own
// window, with the list in it. The password goes to macOS alone: neither this command nor the
// agent sees it, and nothing here reads the screen.
//
// The window comes up when the person has the Mac's screen on their phone (or at once, with
// --now, for a person at the Mac), so it does not wait for hours and run out. When they have
// answered, the command ends: run in the background, that is what tells the agent, and the
// person presses nothing more. The card of デスク goes away by itself, too.
//
// A plan: { "title": "…", "do": [
//   { "move": "/from", "to": "/new/path" },       never over something that is there
//   { "delete": "~/.Trash/Name.app" },            only what lies directly in the Trash
//   { "run": ["/usr/bin/tool", "argument"] } ] }  a program of the system, no shell or script
// They run in order, and stop at the first that fails.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { SCREEN_HOLD_FILE } from './screen-hook.mjs';

export const ADMIN_FILE = 'mac-admin.json';
const MOST = 20;
const LINE_MAX = 300;
const TITLE_MAX = 60;
const LOOK_MS = 500;
// They would run what the list cannot show, or what may be changed after it was read.
const SHELLS = /^(sh|bash|zsh|dash|ksh|csh|tcsh|env|sudo|su|xargs|osascript|perl|python[\d.]*|ruby|node|php|tclsh|expect|swift|awk|open)$/;
const HIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

const there = (p) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch (err) {
    return err.code !== 'ENOENT' && err.code !== 'ENOTDIR';
  }
};
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;

// Returns { title, ops: [{ line, sh, ready }] }, or { problems }. ready(): whether it can still be done.
export function readPlan(plan, { home = os.homedir() } = {}) {
  const problems = [];
  const title = typeof plan?.title === 'string' ? plan.title.trim() : '';
  if (!title || HIDDEN.test(title) || [...title].length > TITLE_MAX) problems.push(`title に、何のための操作かを1行、${TITLE_MAX}文字までで書きます`);
  const list = Array.isArray(plan?.do) ? plan.do : [];
  if (!list.length || list.length > MOST) problems.push(`do に、操作を1件から${MOST}件まで書きます`);
  const trash = path.posix.join(home, '.Trash');
  const short = (p) => (p === home || p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p);
  const ops = [];
  for (const [i, op] of list.entries()) {
    const wrong = (why) => problems.push(`${i + 1}件目: ${why}`);
    const at = (v) => {
      const p = typeof v === 'string' ? v.replace(/^~(?=\/)/, () => home) : '';
      if (!p.startsWith('/') || p === '/' || p.endsWith('/') || path.posix.normalize(p) !== p || HIDDEN.test(p)) return null;
      return p;
    };
    const keys = op && typeof op === 'object' ? Object.keys(op).sort().join() : '';
    let made;
    if (keys === 'move,to') {
      const [from, to] = [at(op.move), at(op.to)];
      if (!from || !to) { wrong('move と to は、/ か ~/ で始まる、省略のないパスにします'); continue; }
      const name = path.posix.basename(from);
      const same = path.posix.basename(to) === name;
      made = {
        line: same ? `「${name}」を ${short(path.posix.dirname(from))} から ${short(path.posix.dirname(to))} へ移す` : `${short(from)} を ${short(to)} へ移す`,
        sh: `{ [ ! -e ${quote(to)} ] && [ ! -L ${quote(to)} ] || { echo "already there" >&2; false; }; } && /bin/mv -n -- ${quote(from)} ${quote(to)} && [ -e ${quote(to)} ] && [ ! -e ${quote(from)} ]`,
        ready: () => (!there(from) ? `${short(from)} がありません` : there(to) ? `${short(to)} がすでにあります` : !there(path.posix.dirname(to)) ? `${short(path.posix.dirname(to))} がありません` : null),
      };
    } else if (keys === 'delete') {
      const p = at(op.delete);
      if (!p || path.posix.dirname(p) !== trash) { wrong('delete は、~/.Trash の中のものを1つずつ指定します'); continue; }
      made = {
        line: `「${path.posix.basename(p)}」をゴミ箱から完全に消す。元に戻せません`,
        sh: `/bin/rm -rf -- ${quote(p)} && [ ! -e ${quote(p)} ]`,
        ready: () => (there(p) ? null : `${short(p)} がありません`),
      };
    } else if (keys === 'run') {
      const argv = Array.isArray(op.run) ? op.run : [];
      if (!argv.length || argv.some((a) => typeof a !== 'string' || HIDDEN.test(a)) || !at(argv[0])) { wrong('run は、プログラムのパスと引数の配列にします'); continue; }
      let real = null;
      try {
        real = fs.realpathSync(argv[0]);
        const s = fs.statSync(real);
        if (!s.isFile() || s.uid !== 0 || (s.mode & 0o022)) real = null;
      } catch { /* Not there. */ }
      if (!real || [argv[0], real].some((p) => SHELLS.test(path.posix.basename(p)))) { wrong('run に使えるのは、管理者が持つプログラムです。シェルやスクリプトは使えません'); continue; }
      const words = argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : quote(a))).join(' ');
      made = { line: `実行する: ${words}`, sh: argv.map(quote).join(' '), ready: () => null };
    } else {
      wrong('{ move, to }、{ delete }、{ run } のどれかにします');
      continue;
    }
    if (made.line.length > LINE_MAX) wrong('長すぎて、一覧に出せません');
    else ops.push(made);
  }
  return problems.length ? { problems } : { title, ops };
}

// What the administrator's shell runs. It first makes the directory `began`, so that it is known
// whether the password was given; then it says `ok n`, or `failed n why` and stops.
export const scriptOf = (ops, began) => [
  `/bin/mkdir ${quote(began)} || exit 1`,
  ...ops.map(({ sh }, i) => `if why=$( { ${sh}; } 2>&1 >/dev/null ); then echo "ok ${i + 1}"; else echo "failed ${i + 1} $(printf %s "$why" | /usr/bin/tr '\\r\\n' '  ' | /usr/bin/cut -c1-200)"; exit 0; fi`),
].join('\n');
export const promptOf = ({ title, ops }) => `${title}\n\n${ops.map((o, i) => `${i + 1}. ${o.line}`).join('\n')}`;

// macOS's own window: { ended, stop }, ended: { code, out, err }.
function askPassword(script, prompt) {
  const child = spawn('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges', '-e', 'end run', script, prompt], { stdio: ['ignore', 'pipe', 'pipe'] });
  const text = { out: '', err: '' };
  child.stdout.on('data', (d) => { text.out += d; });
  child.stderr.on('data', (d) => { text.err += d; });
  return {
    stop: () => child.kill(),
    ended: new Promise((resolve) => {
      child.on('error', (err) => resolve({ code: 1, out: '', err: err.message }));
      child.on('close', (code) => resolve({ code, ...text }));
    }),
  };
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};
// What waits for the administrator on this Mac, for the page on the phone: { title, lines }, or null.
export function adminWaiting(home) {
  const kept = readJson(path.join(home, ADMIN_FILE));
  return kept && Number.isInteger(kept.pid) && alive(kept.pid) && Array.isArray(kept.lines) ? { title: String(kept.title), lines: kept.lines.map(String) } : null;
}
// The person has the Mac's screen on their phone, past its login (written by mac-screen.mjs).
const onPhone = (home) => {
  const hold = readJson(path.join(home, SCREEN_HOLD_FILE));
  return hold?.live === true && hold.until > Date.now();
};

// home: the data directory. say: a line for the agent. Resolves to true when all of it was done.
export async function runMacAdmin(plan, { server, key, home, atMac = false }, { say = () => {}, signal, io = {} } = {}) {
  const { fetchImpl = fetch, window = askPassword, lookMs = LOOK_MS, retryMs = 5000, userHome = os.homedir() } = io;
  const read = readPlan(plan, { home: userHome });
  const problems = read.problems ?? read.ops.map((o, i) => (o.ready() ? `${i + 1}件目: ${o.ready()}` : null)).filter(Boolean);
  if (problems.length) {
    problems.forEach(say);
    return false;
  }
  const { title, ops } = read;
  const lines = ops.map((o) => o.line);
  if (adminWaiting(home)) {
    say('別の管理者の操作が、ユーザーの入力を待っています。終わってから頼みます');
    return false;
  }
  const base = server.replace(/\/+$/, '');
  const call = async (at, body) => {
    const res = await fetchImpl(`${base}/api/screens${at}`, {
      method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(40_000),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.problems?.[0] ?? `サーバーの返事が ${res.status} でした`);
    return out;
  };
  let asked;
  try {
    asked = await call('/mac/admin', { text: `管理者の操作を${ops.length}件承認する: ${title}` });
  } catch (err) {
    say(`頼めませんでした: ${err.message}`);
    return false;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warifuri-admin-'));
  const began = path.join(dir, 'began');
  const file = path.join(home, ADMIN_FILE);
  fs.writeFileSync(`${file}.part`, JSON.stringify({ pid: process.pid, title, lines }), { mode: 0o600 });
  fs.renameSync(`${file}.part`, file);
  say(`${title}`);
  lines.forEach((l, i) => say(`${i + 1}. ${l}`));
  say(atMac ? 'Mac にパスワードの画面を出しました' : `${asked.url} を開いて Mac につなぐと、パスワードの画面が出ます`);

  // やめる on the card, or this command stopped.
  let over = false;
  let gone = null;
  const watch = (async () => {
    while (!over && !gone) {
      try {
        const { state } = await call(`/wait?ask=${encodeURIComponent(asked.ask)}`);
        if (state !== 'waiting') gone = state;
      } catch {
        await new Promise((r) => setTimeout(r, retryMs));
      }
    }
  })();
  watch.catch(() => {});
  const stopped = () => gone || signal?.aborted;
  let open = null;
  let ended = null;
  let late = null;
  while (!ended && !late) {
    if (stopped() && !fs.existsSync(began)) {
      open?.stop();
      break;
    }
    if (!open && (atMac || onPhone(home))) {
      // Hours may have gone by since the list was made.
      late = ops.map((o) => o.ready()).find(Boolean) ?? null;
      if (late) break;
      open = window(scriptOf(ops, began), promptOf(read));
      open.ended.then((e) => { ended = e; });
    }
    await new Promise((r) => setTimeout(r, lookMs));
  }
  over = true;
  // Given up just as the password went in: what the window's end says counts.
  if (open && !ended) await Promise.race([open.ended, new Promise((r) => setTimeout(r, 3000))]);
  const started = fs.existsSync(began);

  const results = new Map();
  for (const l of (ended?.out ?? '').split(/[\r\n]+/)) {
    const m = /^(ok|failed) (\d+) ?(.*)$/.exec(l);
    if (m) results.set(Number(m[2]), m[1] === 'ok' ? '済み' : `できませんでした${m[3].trim() ? `: ${m[3].trim()}` : ''}`);
  }
  const all = ops.every((_, i) => results.get(i + 1) === '済み');
  if (late) say(`始めませんでした: ${late}`);
  else if (!started && stopped()) say(gone ? 'ユーザーがやめました。何も変えていません' : '止めました。何も変えていません');
  else if (!results.size) say(started ? '途中で止まりました。どこまで済んだかを、実物で確かめてください' : `承認されませんでした。何も変えていません${/-128/.test(ended.err) ? '' : `: ${ended.err.trim().slice(0, 200)}`}`);
  else lines.forEach((l, i) => say(`${i + 1}. ${results.get(i + 1) ?? '行っていません'}: ${l}`));

  fs.rmSync(file, { force: true });
  fs.rmSync(dir, { recursive: true, force: true });
  for (let i = 0; i < 3 && !gone; i += 1) {
    try {
      await call('/mac/admin/end', { ask: asked.ask, done: all });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, retryMs));
    }
  }
  return all;
}
