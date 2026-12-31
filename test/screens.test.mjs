// The screens agents work on (デスク): what an agent says, the Mac's screen that only the person
// opens, the way back after a login, the helper on the Mac and its hook.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openLedger } from '../src/ledger/ledger.mjs';
import { createServer } from '../src/server/mcp.mjs';
import { createScreens, WORKING_MS, OPEN_MS } from '../src/desk/screens.mjs';
import { macosOk, openWindow, startServe, runMacScreen } from '../src/client/mac-screen.mjs';
import { decideScreen, isHeld } from '../src/client/screen-hook.mjs';

const W = { actor: 'human', device: 'test' };
const URL_MAC = 'https://mac.example.ts.net:8443';
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'warifuri-screens-'));
const until = async (fn, ms = 4000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('it did not come');
};

test('what an agent says: working lapses, needs_you stays and lasts over a restart, done is recent', () => {
  let clock = 1_000_000;
  const home = scratch();
  const make = () => createScreens({ home, now: () => clock });
  const s = make();
  assert.ok(s.signal({ screen: 'phone', state: 'working' }).problems);
  assert.ok(s.signal({ screen: 'mac', state: 'needs_you', text: ' ' }).problems, 'what to press is needed');
  s.signal({ screen: 'mac', state: 'working', text: '登録を\nする', by: 'laptop' });
  assert.deepEqual([s.use('mac').working, s.use('mac').text, s.use('mac').by], [true, '登録を する', 'laptop']);
  const since = s.use('mac').since;
  clock += 60_000;
  s.signal({ screen: 'mac', state: 'working' });
  assert.deepEqual([s.use('mac').since, s.use('mac').text], [since, '登録を する'], 'the same work goes on');
  clock += WORKING_MS;
  assert.equal(s.use('mac').working, false);
  s.signal({ screen: 'mac', state: 'needs_you', text: 'チェックを入れる' });
  clock += 3600_000;
  assert.equal(make().use('mac').needs_you, true);
  s.signal({ screen: 'mac', state: 'done' });
  assert.deepEqual([s.use('mac').needs_you, s.use('mac').recent, s.use('mac').text], [false, true, null]);
});

test('opening: needs the settings and a Mac that waits, ends with time, and a late word changes nothing', async () => {
  let clock = 1_000_000;
  const none = createScreens();
  assert.deepEqual([none.open().state, none.mac().can_open], ['closed', false]);
  const s = createScreens({ macUrl: URL_MAC, macDevice: 'laptop', now: () => clock, waitMs: 200 });
  assert.equal(s.open().state, 'closed', 'the Mac is away');
  const asked = s.ask(null, false);
  assert.equal(s.open().state, 'asked');
  const { want } = await asked;
  assert.ok(want);
  assert.equal(s.mac().url, null);
  assert.equal(s.answer({ id: 'other', state: 'open' }).until, null);
  assert.ok(s.answer({ id: want, state: 'open', url: 'https://evil.example' }).until);
  assert.deepEqual([s.mac().state, s.mac().url], ['open', URL_MAC], 'the address is the setting, not what the Mac says');
  clock += OPEN_MS;
  assert.deepEqual([s.mac().state, s.mac().why], ['closed', 'time']);
  assert.equal((await s.ask(want, true)).want, null);
  s.open();
  clock += 31_000;
  assert.equal(s.mac().why, 'no_answer');
  assert.ok(Date.parse(s.mac().why_at) > 0);
});

test('an ask: a hook cannot clear it, one at a time, and it ends with 終わった or its own agent', async () => {
  const home = scratch();
  const s = createScreens({ home, macUrl: URL_MAC, macDevice: 'laptop', waitMs: 100 });
  const { ask } = s.tell({ screen: 'mac', state: 'needs_you', text: 'ログインする', by: 'laptop', front: 'chrome' });
  s.signal({ screen: 'mac', state: 'done', by: 'laptop' });
  s.signal({ screen: 'mac', state: 'working', by: 'laptop' });
  assert.deepEqual([s.use('mac').needs_you, s.use('mac').text, s.use('mac').ask], [true, 'ログインする', true]);
  assert.ok(s.tell({ screen: 'mac', state: 'needs_you', text: '別の用' }).problems);
  assert.equal(s.tell({ screen: 'mac', state: 'needs_you', text: 'ログインを押す', ask }).ask, ask);
  assert.equal((await s.waitAsk(ask)).state, 'waiting');
  assert.equal((await createScreens({ home, waitMs: 50 }).waitAsk(ask)).state, 'waiting', 'kept over a restart');
  const waited = s.waitAsk(ask);
  assert.equal(s.finish('mac'), true);
  assert.equal((await waited).state, 'finished');
  assert.equal(s.finish('mac'), false);
  assert.equal((await s.waitAsk('ask_none')).state, 'unknown');
  const second = s.tell({ screen: 'mac', state: 'needs_you', text: 'もう1つ' }).ask;
  assert.equal(s.tell({ screen: 'mac', state: 'done', ask: second }).ask, null);
  assert.equal((await s.waitAsk(second)).state, 'dropped');
});

test('the hold: from the wish to open until 終わった, and its agent cannot take the ask back', async () => {
  const s = createScreens({ macUrl: URL_MAC, macDevice: 'laptop', waitMs: 50 });
  await s.ask(null, false);
  const { ask } = s.tell({ screen: 'mac', state: 'needs_you', text: 'ログインする', front: 'chrome' });
  assert.equal((await s.ask(null, false)).hold, false, 'only asked for');
  s.open();
  const { want, hold, front } = await s.ask(null, false);
  assert.deepEqual([hold, front], [true, 'chrome']);
  s.answer({ id: want, state: 'open' });
  s.close();
  assert.deepEqual(await s.ask(want, true), { want: null, hold: true, front: 'chrome', ask: { id: ask, text: 'ログインする', auto: false } }, 'a password may still stand there');
  assert.ok(s.tell({ screen: 'mac', state: 'done', ask }).problems);
  s.finish('mac');
  assert.equal((await s.ask(null, true)).hold, false);
  // Opened with nothing asked: held while it is open.
  s.open();
  assert.equal((await s.ask(null, false)).hold, true);
  s.close();
  assert.equal((await s.ask(null, true)).hold, false);
});

test('終わった leaves the screen open for the next ask, and what mac-admin asks ends by itself', async () => {
  const s = createScreens({ macUrl: URL_MAC, macDevice: 'laptop', waitMs: 50 });
  await s.ask(null, false);
  const first = s.tell({ screen: 'mac', state: 'needs_you', text: '1つ目' }).ask;
  s.open();
  const { want: id } = await s.ask(null, false);
  s.answer({ id, state: 'open' });
  s.answer({ id, state: 'open', live: true });
  // From the Mac's page, by its helper; not for a wish that is over.
  s.answer({ id: 'other', state: 'done', ask: first });
  s.answer({ id, state: 'done', ask: 'another' });
  const older = createScreens({ macUrl: URL_MAC, macDevice: 'laptop', waitMs: 50 });
  await older.ask(null, false);
  older.tell({ screen: 'mac', state: 'needs_you', text: '1つ目' });
  older.open();
  const at = (await older.ask(null, false)).want;
  older.answer({ id: at, state: 'open' });
  older.finish('mac');
  assert.equal((await older.ask(at, true)).hold, true, 'a helper that does not hold by itself');
  assert.equal((await s.waitAsk(first)).state, 'waiting');
  s.answer({ id, state: 'done', ask: first });
  assert.equal((await s.waitAsk(first)).state, 'finished');
  assert.equal(s.mac().state, 'open');
  assert.equal((await s.ask(id, true)).hold, false, 'held by the helper alone, while a phone is connected');
  // The next one, asked while the phone is there: the agent cannot take it back.
  const second = s.tell({ screen: 'mac', state: 'needs_you', text: '2つ目' }).ask;
  assert.equal((await s.ask(id, false, undefined, '')).ask.text, '2つ目');
  assert.equal((await s.ask(id, false)).hold, true);
  assert.ok(s.tell({ screen: 'mac', state: 'done', ask: second }).problems);
  s.finish('mac');
  // With the phone in another app, an ask holds once it is back.
  s.answer({ id, state: 'open', live: false });
  s.tell({ screen: 'mac', state: 'needs_you', text: '3つ目' });
  assert.equal((await s.ask(id, false)).hold, false);
  s.answer({ id, state: 'open', live: true });
  assert.equal((await s.ask(id, false)).hold, true);
  s.finish('mac');
  // mac-admin: its own word ends it, and only its own.
  const auto = s.tell({ screen: 'mac', state: 'needs_you', text: '管理者の操作', auto: true }).ask;
  s.answer({ id, state: 'done', ask: auto });
  assert.deepEqual([s.use('mac').auto, (await s.waitAsk(auto)).state], [true, 'waiting'], 'not 終わった');
  assert.deepEqual(s.endAuto({ ask: second, done: true }), { ended: false });
  assert.deepEqual(s.endAuto({ ask: auto, done: true }), { ended: true });
  assert.equal((await s.waitAsk(auto)).state, 'finished');
  const given = s.tell({ screen: 'mac', state: 'needs_you', text: '管理者の操作', auto: true }).ask;
  s.finish('mac');
  assert.equal((await s.waitAsk(given)).state, 'dropped', 'やめる');
});

async function start(t, extra = {}) {
  const ledger = openLedger(':memory:');
  const key = ledger.issueKey('laptop', W).key;
  const other = ledger.issueKey('assistant', W).key;
  const server = createServer({ ledger, home: scratch(), publicUrl: 'https://warifuri.example.org', screenMac: { url: URL_MAC, device: 'laptop' }, ...extra });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    ledger.close();
  });
  const login = async (cookie = '') => fetch(`${base}/web/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, cookie }, body: JSON.stringify({ token: server.web.issueLogin() }),
  });
  const cookie = (await login()).headers.getSetCookie()[0].split(';')[0];
  const web = async (at, body, headers = {}) => fetch(`${base}/web/api${at}`, {
    method: body ? 'POST' : 'GET', headers: { cookie, Origin: base, 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body),
  });
  const tool = async (k, args, name = 'screen') => {
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${k}` } } }));
    const out = await client.callTool({ name, arguments: args });
    await client.close();
    return out;
  };
  return { base, key, other, cookie, login, web, tool };
}

test('the screen tool gives the fixed address, and only the login opens the Mac', async (t) => {
  const s = await start(t);
  const said = await s.tool(s.other, { screen: 'mac', state: 'needs_you', text: 'チェックを入れる' });
  assert.equal(said.structuredContent.url, 'https://warifuri.example.org/desk/mac');
  assert.equal((await s.tool(s.other, { screen: 'mac', state: 'needs_you' })).isError, true);
  const seen = await (await s.web('/desk/screens')).json();
  assert.deepEqual(seen.screens.map((x) => [x.id, x.needs_you, x.text, x.by]), [['mac', true, 'チェックを入れる', 'assistant']]);
  assert.equal(seen.linux, null);
  // 終わった is the login's too, and the agent that waits hears of it.
  const { ask } = said.structuredContent;
  const finish = (headers) => fetch(`${s.base}/web/api/desk/finish`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: s.base, ...headers }, body: '{"screen":"mac"}' });
  assert.equal((await finish({ Authorization: `Bearer ${s.other}` })).status, 401);
  assert.equal((await finish({ cookie: s.cookie, Origin: 'https://evil.example' })).status, 403);
  const waited = s.tool(s.other, { ask }, 'screen_wait');
  assert.deepEqual(await (await finish({ cookie: s.cookie })).json(), { finished: true });
  assert.deepEqual((await waited).structuredContent, { state: 'finished' });
  assert.deepEqual(await (await fetch(`${s.base}/api/screens/wait?ask=${ask}`, { headers: { Authorization: `Bearer ${s.key}` } })).json(), { state: 'finished' });
  // A device key opens nothing, and only the Mac's device is told of the wish.
  assert.equal((await fetch(`${s.base}/web/api/desk/mac`, { method: 'POST', headers: { Authorization: `Bearer ${s.key}`, 'Content-Type': 'application/json', Origin: s.base }, body: '{"action":"open"}' })).status, 401);
  assert.equal((await s.web('/desk/mac', { action: 'open' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(`${s.base}/api/screens/mac`, { headers: { Authorization: `Bearer ${s.other}` } })).status, 403);
  assert.equal((await fetch(`${s.base}/api/screens/mac`)).status, 401);
});

test('/desk/mac without a login: back there after the login; a link on another site is opened once more', async (t) => {
  const s = await start(t);
  const get = (at, headers = {}) => fetch(`${s.base}${at}`, { headers, redirect: 'manual' });
  const page = await get('/desk/mac');
  assert.equal(page.status, 401);
  const next = page.headers.getSetCookie()[0].split(';')[0];
  assert.deepEqual(await (await s.login(next)).json(), { next: '/desk/mac' });
  for (const bad of ['https%3A%2F%2Fevil.example', '%2F%2Fevil.example', '%', 'desk%2Fother']) {
    assert.deepEqual(await (await s.login(`${next.split('=')[0]}=${bad}`)).json(), { next: '/calendar' }, bad);
  }
  const linked = await get('/desk/mac', { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(linked.status, 200);
  assert.match(await linked.text(), /url=\/desk\/mac\?again"/);
  assert.equal((await get('/desk/mac?again', { 'Sec-Fetch-Site': 'cross-site' })).status, 401, 'never round and round');
  assert.equal((await get('/desk/mac', { cookie: s.cookie })).status, 200);
  assert.equal((await get('/desk/other', { cookie: s.cookie })).status, 404);
});

test('macosOk: only a macOS whose Screen Sharing is fixed', () => {
  for (const v of ['26.2', '26.6.1', '26.7.1', '15.8.1', '27.1', '14.9', '', 'x']) assert.equal(macosOk(v), false, v);
  for (const v of ['26.7.2', '26.8', '15.8.2', '27.2\n', '28.0']) assert.equal(macosOk(v), true, v);
});

// A stand-in for Screen Sharing: greets, and sends back what it gets.
async function fakeVnc(t) {
  const server = net.createServer((c) => {
    c.write('RFB 003.889\n');
    c.on('data', (d) => c.write(d)).on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return server.address().port;
}
// What `tailscale serve` hands on.
const VIA = { host: 'mac.example.ts.net:8443', 'tailscale-user-login': 'Alex@example.com' };
const ask = (port, at, { method = 'GET', headers = VIA } = {}) => new Promise((resolve, reject) => {
  http.request({ host: '127.0.0.1', port, path: at, method, headers }, (res) => {
    let body = '';
    res.on('data', (d) => { body += d; }).on('end', () => resolve({ status: res.statusCode, body }));
  }).on('error', reject).end();
});
const socket = (port, headers) => new Promise((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/vnc`, { headers });
  ws.once('message', (d) => resolve({ ws, first: String(d) }));
  ws.once('error', () => resolve(null));
});

test('the Mac\'s page: one Tailscale user, this host, and for the screen this origin', async (t) => {
  let closed = 0;
  const w = await openWindow({ url: URL_MAC, user: 'alex@example.com', until: () => Date.now() + 60_000, vncPort: await fakeVnc(t), backUrl: 'https://warifuri.example.org/desk/mac', onClose: () => { closed += 1; } });
  t.after(() => w.close());
  assert.equal((await ask(w.port, '/')).status, 200);
  assert.equal((await ask(w.port, '/novnc/core/rfb.js')).status, 200);
  for (const at of ['/novnc/core/../package.json', '/../mac-screen.mjs', '/novnc/package.json']) assert.equal((await ask(w.port, at)).status, 404, at);
  assert.equal((await ask(w.port, '/', { headers: { host: VIA.host } })).status, 403, 'nobody');
  assert.equal((await ask(w.port, '/', { headers: { ...VIA, 'tailscale-user-login': 'sam@example.com' } })).status, 403);
  assert.equal((await ask(w.port, '/', { headers: { ...VIA, host: 'evil.example' } })).status, 403);
  assert.equal(await socket(w.port, { ...VIA, origin: 'https://evil.example' }), null);
  assert.equal(await socket(w.port, { host: VIA.host, origin: URL_MAC }), null);
  const s = await socket(w.port, { ...VIA, origin: URL_MAC });
  assert.equal(s.first, 'RFB 003.889\n');
  const echo = new Promise((r) => s.ws.once('message', (d) => r(String(d))));
  s.ws.send('RFB 003.003\n');
  assert.equal(await echo, 'RFB 003.003\n');
  // The login form as the phone sends it: taken, and answered with nothing.
  assert.deepEqual(await ask(w.port, '/login', { method: 'POST' }), { status: 204, body: '' });
  assert.equal((await ask(w.port, '/close', { method: 'POST' })).status, 403);
  assert.equal((await ask(w.port, '/close', { method: 'POST', headers: { ...VIA, origin: URL_MAC } })).status, 200);
  assert.equal(closed, 1);
});

test('the Mac\'s page: waits a while for a phone in another app, and then closes', async (t) => {
  let away = 0;
  const w = await openWindow({ url: URL_MAC, user: 'alex@example.com', until: () => Date.now() + 60_000, vncPort: await fakeVnc(t), backUrl: 'https://warifuri.example.org/desk/mac', onClose: () => {}, onAway: () => { away += 1; }, awayMs: 150, pingMs: 40 });
  t.after(() => w.close());
  const later = (ms) => new Promise((r) => setTimeout(r, ms));
  await later(250);
  assert.equal(away, 0, 'not before the phone came');
  const first = await socket(w.port, { ...VIA, origin: URL_MAC });
  await later(300);
  assert.equal(away, 0, 'a page that answers stays');
  first.ws.terminate();
  await later(50);
  const back = await socket(w.port, { ...VIA, origin: URL_MAC });
  await later(300);
  assert.equal(away, 0, 'back in time');
  // Stopped by the phone: the connection is there, and nobody answers.
  back.ws._socket.pause();
  await later(500);
  assert.equal(away, 1);
});

test('the Mac\'s page: named phones, and no other machine of the same user', async (t) => {
  const w = await openWindow({ url: URL_MAC, user: 'alex@example.com', phones: ['100.64.0.7'], account: 'alex', until: () => Date.now() + 60_000, vncPort: await fakeVnc(t), backUrl: 'https://warifuri.example.org/desk/mac', onClose: () => {} });
  t.after(() => w.close());
  const phone = { ...VIA, 'x-forwarded-for': '100.64.0.7' };
  assert.equal((await ask(w.port, '/')).status, 403);
  assert.equal((await ask(w.port, '/', { headers: { ...VIA, 'x-forwarded-for': '100.64.0.8' } })).status, 403);
  assert.equal(await socket(w.port, { ...VIA, origin: URL_MAC }), null);
  assert.equal((await ask(w.port, '/touch.js', { headers: phone })).status, 200);
  assert.equal(JSON.parse((await ask(w.port, '/state', { headers: phone })).body).account, 'alex');
  const s = await socket(w.port, { ...phone, origin: URL_MAC });
  assert.equal(s.first, 'RFB 003.889\n');
  s.ws.terminate();
});

test('tailscale behind a shell script: the program itself ends too', { skip: process.platform === 'win32' }, async () => {
  const dir = scratch();
  const real = path.join(dir, 'real');
  const bin = path.join(dir, 'tailscale');
  fs.writeFileSync(real, `#!/bin/sh\necho $$ > "${dir}/pid"\necho https://my-mac.example.ts.net:8443/\nsleep 20\n`, { mode: 0o755 });
  fs.writeFileSync(bin, `#!/bin/sh\n"${real}" "$@"\n`, { mode: 0o755 });
  const serve = await startServe({ bin, httpsPort: 8443, port: 9 });
  const pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'));
  serve.stop();
  await serve.ended;
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
});

// A stand-in for the tailscale command: says what it serves, and stays.
const fakeTailscale = (dir, says = 'https://mac.example.ts.net:8443') => {
  const file = path.join(dir, 'tailscale');
  fs.writeFileSync(file, `#!/bin/sh\necho "$@" > "${dir}/args"\necho "Available within your tailnet:"\necho "${says}"\nexec sleep 30\n`, { mode: 0o755 });
  return file;
};

test('the helper: opens when the person asks, closes when they are done, and not on an old macOS', { skip: process.platform === 'win32' }, async (t) => {
  const s = await start(t);
  const dir = scratch();
  const stop = new AbortController();
  const logs = [];
  let version = '26.2';
  const fronted = [];
  const holdFile = path.join(dir, 'screen-hold.json');
  const heldNow = () => isHeld(holdFile, Date.now());
  const io = { front: (a) => fronted.push([a, heldNow()]), platform: 'darwin', version: () => version, bin: fakeTailscale(dir), vncPort: await fakeVnc(t), retryMs: 50, maxMs: 60_000 };
  const run = runMacScreen({ server: s.base, key: s.key, url: URL_MAC, user: 'alex@example.com', holdFile }, { signal: stop.signal, log: (l) => logs.push(l), io });
  const mac = async () => (await (await s.web('/desk/screens')).json()).mac;
  await until(async () => (await mac()).here);
  // An old macOS does not open.
  await s.web('/desk/mac', { action: 'open' });
  assert.equal((await until(async () => { const m = await mac(); return m.why && m; })).why, 'macos_old');
  assert.equal(fs.existsSync(path.join(dir, 'args')), false);
  version = '26.7.2';
  await until(async () => (await mac()).here && !heldNow());
  await s.tool(s.other, { screen: 'mac', state: 'needs_you', text: 'ログインする', front: 'chrome' });
  await s.web('/desk/mac', { action: 'open' });
  const open = await until(async () => { const m = await mac(); return m.state === 'open' && m; });
  assert.equal(open.url, URL_MAC);
  const args = fs.readFileSync(path.join(dir, 'args'), 'utf8').trim();
  assert.match(args, /^serve --https=8443 http:\/\/127\.0\.0\.1:\d+$/);
  const port = Number(args.split(':').at(-1));
  assert.equal((await ask(port, '/')).status, 200);
  // 終わって閉じる on the Web screen ends an open picture at once.
  const live = await socket(port, { ...VIA, origin: URL_MAC });
  const ended = new Promise((r) => live.ws.once('close', r));
  await s.web('/desk/mac', { action: 'close' });
  await ended;
  await until(() => logs.some((l) => /^closed/.test(l)));
  await assert.rejects(ask(port, '/'));
  assert.deepEqual(fronted, [['chrome', true]], 'held before anything opens');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(heldNow(), true, 'closed, but not 終わった');
  await s.web('/desk/finish', { screen: 'mac' });
  await until(() => !heldNow());
  // 操作を返す on the Mac's page is told apart from an end by itself.
  fs.rmSync(path.join(dir, 'args'));
  await s.web('/desk/mac', { action: 'open' });
  await until(async () => (await mac()).state === 'open');
  const next = Number(fs.readFileSync(path.join(dir, 'args'), 'utf8').trim().split(':').at(-1));
  await ask(next, '/close', { method: 'POST', headers: { ...VIA, origin: URL_MAC } });
  await until(async () => (await mac()).why === 'returned');
  stop.abort();
  await run;
});

test('the helper: 終わった on its page keeps the screen open, and the hold lasts as long as a phone is there', { skip: process.platform === 'win32' }, async (t) => {
  const s = await start(t);
  const dir = scratch();
  const stop = new AbortController();
  const holdFile = path.join(dir, 'screen-hold.json');
  const heldNow = () => isHeld(holdFile, Date.now());
  const live = () => JSON.parse(fs.readFileSync(holdFile, 'utf8')).live;
  const io = { front: () => {}, platform: 'darwin', version: () => '27.3.1', bin: fakeTailscale(dir), vncPort: await fakeVnc(t), retryMs: 50 };
  const run = runMacScreen({ server: s.base, key: s.key, url: URL_MAC, user: 'alex@example.com', holdFile, home: dir }, { signal: stop.signal, io });
  const mac = async () => (await (await s.web('/desk/screens')).json()).mac;
  await until(async () => (await mac()).here);
  const { ask: id } = (await s.tool(s.key, { screen: 'mac', state: 'needs_you', text: 'ログインする' })).structuredContent;
  await s.web('/desk/mac', { action: 'open' });
  await until(async () => (await mac()).state === 'open');
  const port = Number(fs.readFileSync(path.join(dir, 'args'), 'utf8').trim().split(':').at(-1));
  const post = (at, headers = { ...VIA, origin: URL_MAC }) => ask(port, at, { method: 'POST', headers });
  const page = async () => JSON.parse((await ask(port, '/state')).body);
  assert.ok((await page()).left_ms > 29 * 60_000);
  await until(async () => (await page()).ask === 'ログインする');
  await post('/live');
  assert.equal(live(), false, 'nobody is connected');
  const phone = await socket(port, { ...VIA, origin: URL_MAC });
  assert.equal(live(), false, 'not past the login of the Mac');
  await post('/live');
  assert.equal(live(), true);
  assert.equal((await post('/done', VIA)).status, 403);
  assert.equal((await post('/done')).status, 204);
  assert.deepEqual((await s.tool(s.key, { ask: id }, 'screen_wait')).structuredContent, { state: 'finished' });
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual([(await mac()).state, heldNow(), (await page()).ask], ['open', true, null], 'done, open, and still held');
  phone.ws.terminate();
  await until(() => !heldNow());
  assert.equal((await mac()).state, 'open');
  const back = await socket(port, { ...VIA, origin: URL_MAC });
  assert.equal(heldNow(), true, 'before anything of the picture passes');
  // What mac-admin waits for is on the page, as long as that command runs.
  fs.writeFileSync(path.join(dir, 'mac-admin.json'), JSON.stringify({ pid: process.pid, title: 'アプリを戻す', lines: ['a', 'b'] }));
  assert.deepEqual((await page()).admin, { title: 'アプリを戻す', lines: ['a', 'b'] });
  await post('/close');
  await until(async () => (await mac()).why === 'returned');
  await until(() => !heldNow());
  back.ws.terminate();
  stop.abort();
  await run;
});

test('the helper closes by its own clock, though the server still wants it open', { skip: process.platform === 'win32' }, async (t) => {
  const s = await start(t);
  const stop = new AbortController();
  const logs = [];
  const io = { front: () => {}, platform: 'darwin', version: () => '26.7.2', bin: fakeTailscale(scratch()), vncPort: await fakeVnc(t), retryMs: 50, maxMs: 600 };
  const run = runMacScreen({ server: s.base, key: s.key, url: URL_MAC, user: 'alex@example.com' }, { signal: stop.signal, log: (l) => logs.push(l), io });
  await until(async () => (await (await s.web('/desk/screens')).json()).mac.here);
  await s.web('/desk/mac', { action: 'open' });
  await until(() => logs.includes('closed (time)'));
  assert.equal((await until(async () => { const { mac } = await (await s.web('/desk/screens')).json(); return mac.state === 'closed' && mac; })).url, null);
  stop.abort();
  await run;
});

test('tailscale serve that asks to turn HTTPS on is not taken for one that serves', { skip: process.platform === 'win32' }, async () => {
  await assert.rejects(startServe({ bin: fakeTailscale(scratch(), 'https://login.tailscale.com/f/serve?node=x'), httpsPort: 8443, port: 1, readyMs: 300 }));
});

test('the hook: speaks only for a conversation that used the screen, once a minute, and only on a Mac', async () => {
  const sent = [];
  const settings = { url: 'https://warifuri.example.org', key: 'k', screenFile: path.join(scratch(), 'screen-hook.json') };
  const fetchImpl = async (url, o) => { sent.push(JSON.parse(o.body)); };
  let now = 1_000_000;
  const hook = (event, tool, platform = 'darwin') => decideScreen({ session_id: 's1', hook_event_name: event, tool_name: tool, tool_input: { text: 'secret' } }, settings, { fetchImpl, now, platform });
  await hook('Stop');
  await hook('PostToolUse', 'Edit');
  await hook('PostToolUse', 'mcp__claude-in-chrome__computer', 'linux');
  assert.deepEqual(sent, []);
  await hook('PostToolUse', 'mcp__claude-in-chrome__computer');
  now += 1000;
  await hook('PostToolUse', 'mcp__claude-in-chrome__computer');
  assert.deepEqual(sent, [{ screen: 'mac', state: 'working' }]);
  await hook('Notification');
  await hook('PostToolUse', 'mcp__claude-in-chrome__computer');
  await hook('Stop');
  await hook('Stop');
  assert.deepEqual(sent.slice(1).map((x) => x.state), ['needs_you', 'working', 'done']);
  assert.ok(!JSON.stringify(sent).includes('secret'));
});

const BIN = fileURLToPath(new URL('../bin/warifuri.mjs', import.meta.url));
// The command itself, told that it runs on a Mac.
const AS_MAC = "data:text/javascript,Object.defineProperty(process,'platform',{value:'darwin'})";
function command(args, env) {
  const child = spawn(process.execPath, ['--import', AS_MAC, BIN, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { text: '', code: null, stop: () => child.kill() };
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out.text += d; });
  child.on('close', (code) => { out.code = code; });
  return out;
}

test('warifuri mac-screen starts, and waits at the server', async (t) => {
  const s = await start(t);
  const home = scratch();
  const file = path.join(home, 'device.key');
  fs.writeFileSync(file, s.key, { mode: 0o600 });
  const run = command(['mac-screen'], {
    WARIFURI_HOME: home, WARIFURI_DEVICE_KEY_FILE: file, WARIFURI_SERVER_URL: s.base, WARIFURI_SCREEN_MAC_URL: URL_MAC, WARIFURI_SCREEN_MAC_USER: 'alex@example.com',
  });
  t.after(run.stop);
  await until(async () => run.code !== null || (await (await s.web('/desk/screens')).json()).mac.here, 15_000);
  assert.equal(run.code, null, run.text);
});

test('the hook keeps the tools off the screen while the person is at it, and only then', async () => {
  const holdFile = path.join(scratch(), 'screen-hold.json');
  const hook = (tool, now = Date.now(), command) => decideScreen({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command } }, { holdFile }, { now, platform: 'darwin' });
  const shot = 'mcp__computer-use__screenshot';
  assert.equal(await hook(shot), null);
  fs.writeFileSync(holdFile, JSON.stringify({ until: Date.now() + 60_000 }));
  assert.equal(JSON.parse(await hook(shot)).hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(await hook('mcp__claude-in-chrome__read_page'));
  assert.ok(await hook('mcp__macworkspace__see'));
  assert.equal(await hook('Edit'), null);
  assert.equal(await hook('Bash', Date.now(), 'npm test'), null);
  assert.ok(await hook('Bash', Date.now(), 'cd /tmp && screencapture -x a.png'));
  assert.equal(await hook(shot, Date.now() + 61_000), null, 'it lapses when the helper is gone');
  fs.writeFileSync(holdFile, '{');
  assert.ok(await hook(shot), 'one that cannot be read holds');
});

test('warifuri screen-wait ends when the person presses 終わった', async (t) => {
  const s = await start(t);
  const home = scratch();
  const file = path.join(home, 'device.key');
  fs.writeFileSync(file, s.key, { mode: 0o600 });
  const { ask } = (await s.tool(s.key, { screen: 'mac', state: 'needs_you', text: 'ログインする' })).structuredContent;
  const env = { WARIFURI_HOME: home, WARIFURI_DEVICE_KEY_FILE: file, WARIFURI_SERVER_URL: s.base };
  const run = command(['screen-wait', ask], env);
  t.after(run.stop);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(run.code, null, run.text);
  await s.web('/desk/finish', { screen: 'mac' });
  await until(() => run.code !== null, 15_000);
  assert.deepEqual([run.code, run.text.trim()], [0, 'finished']);
  // With no ask: until the person is no longer at the screen.
  const holdFile = path.join(home, 'screen-hold.json');
  fs.writeFileSync(holdFile, JSON.stringify({ until: Date.now() + 60_000 }));
  const free = command(['screen-wait'], env);
  t.after(free.stop);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(free.code, null, free.text);
  fs.rmSync(holdFile);
  await until(() => free.code !== null, 15_000);
  assert.deepEqual([free.code, free.text.trim()], [0, 'free']);
  const none = command(['screen-wait', 'ask_none'], env);
  await until(() => none.code !== null, 15_000);
  assert.equal(none.code, 1);
});
