// Tests for ログインの許可 (src/desk/logins.mjs): an errand that asks for a login, the person's
// answer from the Web screens, and the end of the errand. The gate here is a stand-in that
// speaks the real one's lines and takes the signature "good" for a right one.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { openLedger } from '../src/ledger/ledger.mjs';
import { createServer } from '../src/server/mcp.mjs';
import { createDesk } from '../src/desk/desk.mjs';
import { createLogins, gateAddress, loginNotice, askGate } from '../src/desk/logins.mjs';
import { runTask } from '../src/desk/worker.mjs';
import { takeControl, readDesk } from '../src/desk/state.mjs';
import { noticeOf } from '../src/notify/notifier.mjs';

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'warifuri-logins-'));
const until = async (fn, what) => {
  for (let i = 0; i < 300; i += 1) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`did not happen: ${what}`);
};

async function fakeGate(t, { loginMs = 0, reason = null } = {}) {
  const g = { asks: [], inUse: new Set(), log: [], n: 0, expire: () => { g.asks = []; } };
  const answer = async (m) => {
    g.log.push(m);
    if (m.op === 'services') return { ok: true, services: [{ service: 'shop', title: '架空のお店', host: 'shop.example', locked: false, left: g.inUse.has('shop') ? 1800 : null }] };
    if (m.op === 'ask') {
      g.n += 1;
      g.asks = [{ id: `a${g.n}`, service: m.service, title: '架空のお店', host: 'shop.example', why: m.why, challenge: 'Yw', left: 300, rp: 'localhost', cred: 'Y3I' }];
      return { ok: true, id: `a${g.n}` };
    }
    if (m.op === 'pending') return { ok: true, asks: g.asks };
    if (m.op === 'deny' || m.op === 'allow') {
      const a = g.asks.find((x) => x.id === m.id);
      if (!a) return { ok: false, reason: 'no-such-ask' };
      if (m.op === 'allow' && m.sig !== 'good') return { ok: false, reason: 'not-allowed' };
      g.asks = [];
      if (m.op === 'deny') return { ok: true };
      await new Promise((r) => setTimeout(r, loginMs));
      if (reason) return { ok: false, reason };
      g.inUse.add(a.service);
      return { ok: true, service: a.service, left: 1800 };
    }
    if (m.op === 'done') return g.inUse.delete(m.service) ? { ok: true } : { ok: false, reason: 'not-in-use' };
    return { ok: false, reason: 'bad-request' };
  };
  const server = net.createServer((s) => {
    s.on('error', () => {});
    let got = '';
    s.setEncoding('utf8').on('data', async (d) => {
      got += d;
      if (got.endsWith('\n')) s.end(`${JSON.stringify(await answer(JSON.parse(got)))}\n`);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  g.address = { host: '127.0.0.1', port: server.address().port };
  return g;
}
const signed = (id, sig = 'good') => ({ id, cred: 'Y3I', client: 'x', auth: 'x', sig });

// A stand-in for claude that keeps what it was told, and may never end.
function fakeClaude(dir) {
  const script = path.join(dir, 'claude.cjs');
  fs.writeFileSync(script, `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(path.join(dir, 'told.txt'))}, fs.readFileSync(0, 'utf8'));
if (fs.existsSync(${JSON.stringify(path.join(dir, 'slow'))})) setInterval(() => {}, 1000);
else console.log(JSON.stringify({ is_error: false, result: '## 結果\\n会員番号は 1 でした。' }));
`);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, 'claude.cmd'), `@"${process.execPath}" "${script}" %*\r\n`);
    return path.join(dir, 'claude.cmd');
  }
  fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return path.join(dir, 'claude');
}
const io = (dir, logins, extra = {}) => ({
  stateDir: path.join(dir, 'desk'), workDir: path.join(dir, 'work'), trashDir: path.join(dir, 'trash'), claudeBin: fakeClaude(dir),
  settings: { mcp: 'http://localhost:8932/mcp', model: 'sonnet' }, reach: async () => true, pollMs: 20, graceMs: 200, logins, ...extra,
});
const told = (dir) => fs.existsSync(path.join(dir, 'told.txt'));

test('an errand with a login starts after the person allowed it, and the login is put away at its end', async (t) => {
  const g = await fakeGate(t);
  const logins = createLogins({ address: g.address, pollMs: 20 });
  const dir = scratch();
  const asks = [];
  logins.onAsk = (a) => asks.push(a);
  const running = runTask({ task: '会員番号を調べる', login: '架空のお店' }, io(dir, logins));
  await until(() => asks.length, 'the notice');
  assert.deepEqual([asks[0].title, asks[0].why, logins.waiting()], ['架空のお店', '会員番号を調べる', 1]);
  assert.equal((await logins.allow(signed(asks[0].id, 'bad'))).reason, 'not-allowed');
  assert.equal(told(dir), false, 'no worker before the person allowed it');
  assert.equal(g.inUse.size, 0);
  assert.equal((await logins.allow(signed(asks[0].id))).ok, true);
  const done = await running;
  assert.equal(done.result, 'done');
  assert.match(fs.readFileSync(path.join(dir, 'told.txt'), 'utf8'), /ログイン済みのサイト: 架空のお店\(shop\.example\)/);
  assert.equal(g.inUse.size, 0, 'put away');
  assert.equal(logins.waiting(), 0);
  assert.equal((await logins.allow(signed(asks[0].id))).ok, false, 'the same answer does not work twice');
});

test('denied, expired, failed at the site, or no such login: no worker starts, and the report says why', async (t) => {
  for (const [what, opts, act, text] of [
    ['denied', {}, (l, g, id) => l.deny(id), /断りました/],
    ['expired', {}, (l, g) => g.expire(), /期限が切れました/],
    ['failed', { reason: 'wrong-password' }, (l, g, id) => l.allow(signed(id)), /パスワードが違います/],
    ['unknown reason', { reason: '<b>x</b>' }, (l, g, id) => l.allow(signed(id)), /ログインできませんでした/],
  ]) {
    const g = await fakeGate(t, opts);
    const logins = createLogins({ address: g.address, pollMs: 20 });
    const dir = scratch();
    logins.onAsk = ({ id }) => act(logins, g, id);
    const out = await runTask({ task: '調べる', login: 'shop' }, io(dir, logins));
    assert.equal(out.result, 'login-refused', what);
    assert.match(out.message, text, what);
    assert.equal(told(dir), false, what);
    assert.equal((await readDesk({ stateDir: path.join(dir, 'desk') })).holder, 'none', what);
  }
  const g = await fakeGate(t);
  const logins = createLogins({ address: g.address });
  assert.match((await runTask({ task: '調べる', login: 'bank' }, io(scratch(), logins))).message, /登録があるのは、架空のお店/);
  assert.equal(g.n, 0, 'the person is not asked');
  const none = createLogins({ address: g.address, ask: async () => ({ ok: true, services: [] }) });
  assert.equal((await none.use({ service: 'shop', why: 'x' })).text, 'ログインの登録がまだありません');
  assert.equal((await runTask({ task: '調べる', login: 'shop' }, io(scratch(), null))).result, 'bad-task');
  assert.match((await runTask({ task: '調べる', login: 'shop' }, io(scratch(), createLogins({ address: { host: '127.0.0.1', port: 9 } })))).message, /窓口につながりません/);
});

test('the person takes the desk: an ask is taken back, and a login already made is put away', async (t) => {
  const g = await fakeGate(t);
  const logins = createLogins({ address: g.address, pollMs: 20 });
  const dir = scratch();
  const s = { stateDir: path.join(dir, 'desk') };
  logins.onAsk = () => takeControl({ ...s, kill: () => {} });
  const waited = await runTask({ task: '調べる', login: 'shop' }, io(dir, logins));
  assert.deepEqual([waited.result, g.asks.length, told(dir)], ['owner', 0, false]);

  // While the worker works.
  const dir2 = scratch();
  fs.writeFileSync(path.join(dir2, 'slow'), '');
  logins.onAsk = ({ id }) => logins.allow(signed(id));
  const running = runTask({ task: '調べる', login: 'shop' }, io(dir2, logins));
  await until(() => told(dir2), 'the worker');
  assert.equal(g.inUse.size, 1);
  await takeControl({ stateDir: path.join(dir2, 'desk'), kill: () => {} });
  assert.equal((await running).result, 'owner');
  assert.equal(g.inUse.size, 0);

  // Stopped while the gate signs in: what it opened is put away.
  const slow = await fakeGate(t, { loginMs: 150 });
  const l3 = createLogins({ address: slow.address, pollMs: 20 });
  const stop = new AbortController();
  l3.onAsk = ({ id }) => {
    l3.allow(signed(id));
    stop.abort();
  };
  const dir3 = scratch();
  assert.equal((await runTask({ task: '調べる', login: 'shop' }, io(dir3, l3, { signal: stop.signal }))).result, 'stopped');
  assert.deepEqual([slow.inUse.size, slow.log.some((m) => m.op === 'done'), told(dir3)], [0, true, false]);
});

test('a login that takes long: the press is answered, and the page hears the end by asking', async (t) => {
  const g = await fakeGate(t, { loginMs: 120 });
  const logins = createLogins({ address: g.address, pollMs: 20, pressMs: 20 });
  await askGate(g.address, { op: 'ask', service: 'shop', why: 'x' });
  assert.deepEqual(await logins.allow(signed('a1')), { running: true });
  assert.equal((await logins.view('a1')).ended, null);
  const end = await until(async () => (await logins.view('a1')).ended, 'the end');
  assert.deepEqual(end, { id: 'a1', ok: true, text: 'ログインしました' });
});

test('the notice goes to Discord with its link while the ask can be answered, and not after', () => {
  const at = Date.parse('2026-10-12T10:00:00Z');
  const note = loginNotice({ id: 'a1', title: '架空のお店', why: '調べる', left: 300 }, 'https://warifuri.example.org/', at);
  assert.match(note.body, /架空のお店へのログイン.*5分/);
  assert.match(note.body, /https:\/\/warifuri\.example\.org\/logins$/);
  const m = { role: 'system', kind: 'text', ...note };
  assert.deepEqual(noticeOf(m, 'https://x/secretary', { now: at + 1000 }), { text: note.body, mention: true });
  assert.equal(noticeOf(m, null, { now: at + 300_000 }), null);
  assert.deepEqual([gateAddress('127.0.0.1:8446'), gateAddress('192.0.2.1:8446'), gateAddress('127.0.0.1:0')], [{ host: '127.0.0.1', port: 8446 }, null, null]);
});

test('the Web screens: /logins needs the login, an answer comes from its own page, and only known fields go on', async (t) => {
  const g = await fakeGate(t);
  const home = scratch();
  const desk = createDesk({ home, env: { WARIFURI_DESK_GATE: `127.0.0.1:${g.address.port}` }, io: { claudeBin: null } });
  const ledger = openLedger(':memory:');
  const server = createServer({ ledger, home, desk, publicUrl: 'https://warifuri.example.org' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    ledger.close();
  });
  const login = await fetch(`${base}/web/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ token: server.web.issueLogin() }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const post = (at, body, headers = { cookie, Origin: base }) => fetch(`${base}/web/api/logins/${at}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

  assert.equal((await fetch(`${base}/logins`)).status, 401);
  assert.equal((await fetch(`${base}/web/api/logins`)).status, 401);
  assert.equal((await post('allow', signed('a1'), { Origin: base })).status, 401);
  assert.equal((await fetch(`${base}/logins`, { headers: { cookie } })).status, 200);
  assert.equal((await fetch(`${base}/desk`, { headers: { cookie } })).status, 200);
  assert.equal((await (await fetch(`${base}/web/api/screens`, { headers: { cookie } })).json()).logins, 0);

  await askGate(g.address, { op: 'ask', service: 'shop', why: '会員番号を調べる' });
  const view = await (await fetch(`${base}/web/api/logins`, { headers: { cookie } })).json();
  assert.deepEqual([view.available, view.asks[0].why, view.services[0].title], [true, '会員番号を調べる', '架空のお店']);
  assert.equal((await post('allow', signed('a1'), { cookie, Origin: 'https://evil.example' })).status, 403);
  assert.equal((await (await post('allow', { id: 'a1', approved: true })).json()).ok, false);
  assert.equal(g.log.some((m) => m.op === 'allow'), false, 'none of these reached the gate');
  assert.equal((await (await post('allow', { ...signed('a1'), op: 'done', approved: true })).json()).ok, true);
  assert.deepEqual(g.log.find((m) => m.op === 'allow'), { op: 'allow', ...signed('a1') });
});

test('without a gate there is no page of logins', async (t) => {
  const ledger = openLedger(':memory:');
  const server = createServer({ ledger, home: scratch(), publicUrl: 'https://warifuri.example.org' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    ledger.close();
  });
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/logins`)).status, 404);
});
