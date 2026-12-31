// warifuri mac-admin: the list the person approves, the one window for the password, and the end
// that the agent hears of by itself. The window and the administrator are stand-ins: no password
// is asked for, and what the script does is done to files of the test, as the user.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { readPlan, promptOf, scriptOf, runMacAdmin, adminWaiting, ADMIN_FILE } from '../src/client/mac-admin.mjs';
import { SCREEN_HOLD_FILE } from '../src/client/screen-hook.mjs';

const skip = process.platform === 'win32';
const until = async (fn, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('it did not come');
};
function house() {
  const user = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'warifuri-admin-test-')));
  const at = (...p) => path.join(user, ...p);
  for (const d of ['.Trash', 'Apps', 'data']) fs.mkdirSync(at(d));
  for (const a of ["It's $(touch x).app", 'New.app', 'Old.app']) {
    fs.mkdirSync(at('.Trash', a));
    fs.writeFileSync(at('.Trash', a, 'in'), a);
  }
  return { user, at, home: at('data') };
}

test('a plan: what is read is what runs, and anything that would hide something is refused', { skip }, () => {
  const { user } = house();
  const one = (op, title = '片付け') => readPlan({ title, do: [op] }, { home: user });
  const ok = readPlan({ title: 'アプリを戻す', do: [{ move: '~/.Trash/New.app', to: '/Applications/New.app' }, { move: '/a/b', to: '/a/c' }, { delete: '~/.Trash/Old.app' }] }, { home: user });
  assert.equal(promptOf(ok), 'アプリを戻す\n\n1. 「New.app」を ~/.Trash から /Applications へ移す\n2. /a/b を /a/c へ移す\n3. 「Old.app」をゴミ箱から完全に消す。元に戻せません');
  for (const bad of [
    { delete: '~/Documents/x' }, { delete: '~/.Trash' }, { delete: '~/.Trash/a/b' }, { delete: '~/.Trash/../x' }, { delete: '~/.Trash/' },
    { move: 'a', to: '/b' }, { move: '/a' }, { move: '/a\nb', to: '/c' }, { move: '/a\u202eb', to: '/c' }, { move: '/a', to: '/b', delete: '~/.Trash/x' },
    { run: ['/bin/sh', '-c', 'x'] }, { run: ['ls'] }, { run: [] }, { run: ['/no/such'] }, { run: [process.execPath, 'x'] }, { run: ['/bin/ls', 'a\nb'] }, null, {},
  ]) assert.ok(one(bad).problems, JSON.stringify(bad));
  assert.equal(one({ run: ['/bin/ls', '-l', 'a b'] }).ops[0].line, "実行する: /bin/ls -l 'a b'");
  assert.ok(one({ delete: '~/.Trash/x' }, '').problems);
  assert.ok(one({ delete: '~/.Trash/x' }, 'a\nb').problems);
  assert.ok(readPlan({ title: 'x', do: [] }).problems);
});

// The server's part, and a window whose person answers with `answer`.
function around(h, answer) {
  const seen = { posts: [], windows: 0, said: [], prompt: null, stopped: 0 };
  let drop = null;
  const fetchImpl = async (url, o) => {
    const at = url.replace('https://w.example/api/screens', '');
    const json = (body) => ({ ok: true, status: 200, json: async () => body });
    if (at.startsWith('/wait')) return new Promise((r) => { drop = () => r(json({ state: 'dropped' })); });
    seen.posts.push([at, JSON.parse(o.body)]);
    return json(at === '/mac/admin' ? { ask: 'ask_1', url: 'https://w.example/desk/mac' } : { ended: true });
  };
  const window = (script, prompt) => {
    seen.windows += 1;
    seen.prompt = prompt;
    let end;
    const ended = new Promise((r) => { end = r; });
    if (answer) answer(script, end);
    return { ended, stop: () => { seen.stopped += 1; end({ code: 1, out: '', err: 'killed' }); } };
  };
  const phone = (live) => fs.writeFileSync(path.join(h.home, SCREEN_HOLD_FILE), JSON.stringify({ until: Date.now() + 60_000, live }));
  const run = (plan, extra = {}) => runMacAdmin(plan, { server: 'https://w.example/', key: 'k', home: h.home, ...extra }, { say: (l) => seen.said.push(l), io: { fetchImpl, window, lookMs: 10, retryMs: 10, userHome: h.user } });
  return { seen, run, phone, drop: () => drop() };
}
// The person gives the password: the script runs (here as the user).
const approve = (script, end) => execFile('/bin/sh', ['-c', script], (err, out, errText) => end({ code: err ? 1 : 0, out: out.replaceAll('\n', '\r'), err: errText }));

test('one password for the whole list, once the phone is connected, and the end is told by itself', { skip }, async () => {
  const h = house();
  const a = around(h, approve);
  const odd = "It's $(touch x).app";
  const done = a.run({ title: '戻す', do: [{ move: `~/.Trash/${odd}`, to: h.at('Apps', odd) }, { move: '~/.Trash/New.app', to: h.at('Apps', 'New.app') }, { delete: '~/.Trash/Old.app' }] });
  await until(() => adminWaiting(h.home));
  assert.equal(adminWaiting(h.home).lines.length, 3);
  a.phone(false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(a.seen.windows, 0, 'not before the phone is past the login');
  a.phone(true);
  assert.equal(await done, true);
  assert.equal(a.seen.windows, 1);
  assert.match(a.seen.prompt, /^戻す\n\n1\. /);
  assert.deepEqual(fs.readdirSync(h.at('Apps')).sort(), [odd, 'New.app']);
  assert.equal(fs.readFileSync(h.at('Apps', odd, 'in'), 'utf8'), odd);
  assert.deepEqual(fs.readdirSync(h.at('.Trash')), []);
  assert.deepEqual(a.seen.posts, [['/mac/admin', { text: '管理者の操作を3件承認する: 戻す' }], ['/mac/admin/end', { ask: 'ask_1', done: true }]]);
  assert.equal(a.seen.said.filter((l) => /済み/.test(l)).length, 3);
  assert.equal(fs.existsSync(path.join(h.home, ADMIN_FILE)), false);
});

test('it stops at the first that fails, and replaces nothing', { skip }, async () => {
  const h = house();
  // Something came to the place while the window was open.
  const a = around(h, (script, end) => { fs.mkdirSync(h.at('Apps', 'New.app')); approve(script, end); });
  assert.equal(await a.run({ title: '戻す', do: [{ move: '~/.Trash/New.app', to: h.at('Apps', 'New.app') }, { delete: '~/.Trash/Old.app' }] }, { atMac: true }), false);
  assert.deepEqual([fs.existsSync(h.at('.Trash', 'New.app')), fs.existsSync(h.at('.Trash', 'Old.app')), fs.readdirSync(h.at('Apps', 'New.app')).length], [true, true, 0]);
  assert.match(a.seen.said.at(-2), /^1\. できませんでした: already there/);
  assert.match(a.seen.said.at(-1), /^2\. 行っていません/);
  assert.deepEqual(a.seen.posts.at(-1), ['/mac/admin/end', { ask: 'ask_1', done: false }]);
});

test('キャンセル and やめる change nothing, and one list waits at a time', { skip }, async () => {
  const h = house();
  const plan = { title: '消す', do: [{ delete: '~/.Trash/Old.app' }] };
  const no = around(h, (script, end) => end({ code: 1, out: '', err: 'execution error: User canceled. (-128)' }));
  assert.equal(await no.run(plan, { atMac: true }), false);
  assert.match(no.seen.said.at(-1), /承認されませんでした/);
  const a = around(h, null);
  const waits = a.run(plan, { atMac: true });
  await until(() => a.seen.windows === 1);
  assert.equal(await around(h, approve).run(plan, { atMac: true }), false, 'another one is refused');
  a.drop();
  assert.equal(await waits, false);
  assert.deepEqual([a.seen.stopped, a.seen.posts.length], [1, 1]);
  assert.match(a.seen.said.at(-1), /やめました/);
  assert.ok(fs.existsSync(h.at('.Trash', 'Old.app')));
  // Not there: nobody is asked.
  const none = around(h, approve);
  assert.equal(await none.run({ title: '消す', do: [{ delete: '~/.Trash/None.app' }] }), false);
  assert.deepEqual(none.seen.posts, []);
});

test('the script is one the shell can read, whatever the names are', { skip }, async () => {
  const h = house();
  const { ops } = readPlan({ title: 'x', do: [{ run: ['/bin/ls', "a'b; touch y", '`id`'] }] }, { home: h.user });
  const out = await new Promise((r) => execFile('/bin/sh', ['-c', scriptOf(ops, h.at('began'))], { cwd: h.user }, (e, o) => r(o)));
  assert.match(out, /^failed 1 /);
  assert.equal(fs.existsSync(h.at('y')), false);
});
