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
import { decideScreen } from '../src/client/screen-hook.mjs';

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
  const asked = s.ask(null);
  assert.equal(s.open().state, 'asked');
  const { want } = await asked;
  assert.ok(want);
  assert.equal(s.mac().url, null);
  assert.equal(s.answer({ id: 'other', state: 'open' }).until, null);
  assert.ok(s.answer({ id: want, state: 'open', url: 'https://evil.example' }).until);
  assert.deepEqual([s.mac().state, s.mac().url], ['open', URL_MAC], 'the address is the setting, not what the Mac says');
  clock += OPEN_MS;
  assert.deepEqual([s.mac().state, s.mac().why], ['closed', 'time']);
  assert.equal((await s.ask(want)).want, null);
  s.open();
  clock += 31_000;
  assert.equal(s.mac().why, 'no_answer');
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
  const tool = async (k, args) => {
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${k}` } } }));
    const out = await client.callTool({ name: 'screen', arguments: args });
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
  s.ws.send('tap');
  assert.equal(await echo, 'tap');
  assert.equal((await ask(w.port, '/close', { method: 'POST' })).status, 403);
  assert.equal((await ask(w.port, '/close', { method: 'POST', headers: { ...VIA, origin: URL_MAC } })).status, 200);
  assert.equal(closed, 1);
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
  const io = { platform: 'darwin', version: () => version, bin: fakeTailscale(dir), vncPort: await fakeVnc(t), retryMs: 50, maxMs: 60_000 };
  const run = runMacScreen({ server: s.base, key: s.key, url: URL_MAC, user: 'alex@example.com' }, { signal: stop.signal, log: (l) => logs.push(l), io });
  const mac = async () => (await (await s.web('/desk/screens')).json()).mac;
  await until(async () => (await mac()).here);
  // An old macOS does not open.
  await s.web('/desk/mac', { action: 'open' });
  assert.equal((await until(async () => { const m = await mac(); return m.why && m; })).why, 'macos_old');
  assert.equal(fs.existsSync(path.join(dir, 'args')), false);
  version = '26.7.2';
  await until(async () => (await mac()).here);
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
  stop.abort();
  await run;
});

test('the helper closes by its own clock, though the server still wants it open', { skip: process.platform === 'win32' }, async (t) => {
  const s = await start(t);
  const stop = new AbortController();
  const logs = [];
  const io = { platform: 'darwin', version: () => '26.7.2', bin: fakeTailscale(scratch()), vncPort: await fakeVnc(t), retryMs: 50, maxMs: 600 };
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
