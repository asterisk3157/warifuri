// Tests for デスク beyond its state and relay (desk-state, desk-relay): the worker that does one
// errand (a stand-in for claude, a stand-in for the browser tool), the secretary's desk tool,
// and the Web screens' desk (the state, the controls, the window passed on from a stand-in
// KasmVNC). Nothing here reaches a real claude or a real machine.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openLedger } from '../src/ledger/ledger.mjs';
import { createServer } from '../src/server/mcp.mjs';
import { createDesk } from '../src/desk/desk.mjs';
import { readDesk, takeControl, beginTask, endTask, returnControl, deskUse, RECENT_MS } from '../src/desk/state.mjs';
import { runTask, ALLOWED_TOOLS } from '../src/desk/worker.mjs';

const W = { actor: 'human', device: 'test' };
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'warifuri-desk-'));

// A `claude` that is not one. FAKE_CLAUDE says how it behaves: ok answers with the envelope
// of claude -p --output-format json; slow never answers. It leaves what it was given in SEEN.
// The body is a plain script, and what `claudeBin` points at is the kind of entry each
// platform has: a .cmd shim on Windows, as npm writes for the real claude, and an
// executable file elsewhere. Windows runs neither a shebang nor a file without a suffix.
function fakeClaude(dir, platform = process.platform) {
  const script = path.join(dir, 'claude-body.cjs');
  fs.writeFileSync(script, `
const fs = require('node:fs');
const input = fs.readFileSync(0, 'utf8');
if (process.env.FAKE_CLAUDE_SEEN) {
  const args = process.argv.slice(2);
  const mcp = fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8');
  const env = Object.keys(process.env).filter((k) => k.startsWith('WARIFURI_'));
  fs.writeFileSync(process.env.FAKE_CLAUDE_SEEN, JSON.stringify({ args, cwd: process.cwd(), input, mcp, env, mds: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS }));
}
if ((process.env.FAKE_CLAUDE || 'ok') === 'slow') setInterval(() => {}, 1000);
else console.log(JSON.stringify({ is_error: false, result: '## 結果\\n徒歩6分でした。\\n## 見たページ\\nhttps://www.google.com/maps\\n## つまずいた所\\nなし\\n## 持ち主にしてほしいこと\\nなし', num_turns: 7, total_cost_usd: 0.1, permission_denials: [] }));
`);
  if (platform === 'win32') {
    const cmd = path.join(dir, 'claude.cmd');
    fs.writeFileSync(cmd, `@"${process.execPath}" "${script}" %*\r\n`);
    return cmd;
  }
  const file = path.join(dir, 'claude');
  fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return file;
}

function io(dir, extra = {}) {
  return {
    stateDir: path.join(dir, 'desk'),
    workDir: path.join(dir, 'work'),
    trashDir: path.join(dir, 'trash'),
    claudeBin: fakeClaude(dir),
    settings: { mcp: 'http://localhost:8932/mcp', model: 'sonnet' },
    reach: async () => true,
    pollMs: 30,
    graceMs: 200,
    ...extra,
  };
}

test('worker: one errand runs claude with the browser tools only, and its report is kept', async () => {
  const dir = scratch();
  const seen = path.join(dir, 'seen.json');
  process.env.FAKE_CLAUDE_SEEN = seen;
  process.env.WARIFURI_SECRET_THING = 'x';
  try {
    const done = await runTask({ task: '新宿駅から東京都庁まで\n徒歩何分か調べる' }, io(dir));
    assert.equal(done.result, 'done');
    assert.match(done.report, /徒歩6分/);
    assert.equal(done.summary, '徒歩6分でした。');
    const got = JSON.parse(fs.readFileSync(seen, 'utf8'));
    assert.equal(got.args[got.args.indexOf('--allowedTools') + 1], ALLOWED_TOOLS.join(','));
    assert.ok(got.args.includes('--strict-mcp-config'));
    assert.equal(got.args[got.args.indexOf('--tools') + 1], '');
    assert.deepEqual(JSON.parse(got.mcp), { mcpServers: { playwright: { type: 'http', url: 'http://localhost:8932/mcp' } } });
    assert.match(got.input, /用事:\n新宿駅から東京都庁まで 徒歩何分か調べる\n$/);
    assert.deepEqual(got.env, [], 'warifuri\'s settings are not the worker\'s');
    assert.equal(got.mds, '1');
    const state = await readDesk({ stateDir: path.join(dir, 'desk') });
    assert.equal(state.holder, 'none');
    assert.equal(state.task, null);
    assert.equal(state.last.ok, true);
    assert.equal(state.last.by, 'secretary');
    assert.match(fs.readFileSync(path.join(dir, 'desk', state.last.report_file), 'utf8'), /頼んだ側: 秘書/);
  } finally {
    delete process.env.FAKE_CLAUDE_SEEN;
    delete process.env.WARIFURI_SECRET_THING;
  }
});

test('worker: refused when not set up, out of reach, or the person holds the desk; stopped when the person takes it', async () => {
  const dir = scratch();
  assert.equal((await runTask({ task: 'x' }, io(dir, { settings: {} }))).result, 'not-configured');
  assert.equal((await runTask({ task: 'x' }, io(dir, { claudeBin: null }))).result, 'not-configured');
  assert.equal((await runTask({ task: 'x' }, io(dir, { settings: { mcp: 'http://192.0.2.1:8931/mcp' } }))).result, 'not-configured');
  assert.equal((await runTask({ task: 'x' }, io(dir, { reach: async () => false }))).result, 'unreachable');
  assert.equal((await runTask({ task: ' ' }, io(dir))).result, 'bad-task');

  const stateDir = path.join(dir, 'desk');
  await takeControl({ stateDir });
  assert.equal((await runTask({ task: 'x' }, io(dir))).result, 'refused-owner');

  const dir2 = scratch();
  process.env.FAKE_CLAUDE = 'slow';
  try {
    const running = runTask({ task: 'ゆっくり' }, io(dir2));
    const s2 = { stateDir: path.join(dir2, 'desk') };
    for (let i = 0; i < 100 && (await readDesk(s2)).task === null; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await readDesk(s2)).holder, 'secretary');
    await takeControl(s2);
    const done = await running;
    assert.equal(done.result, 'owner');
    const after = await readDesk(s2);
    assert.equal(after.holder, 'owner', 'the person keeps the controls');
    assert.equal(after.last.ok, false);
  } finally {
    delete process.env.FAKE_CLAUDE;
  }
});

test('createDesk: stop() ends the errands running in this process', async () => {
  const dir = scratch();
  const desk = createDesk({ home: dir, env: { WARIFURI_DESK_MCP: 'http://localhost:8932/mcp' }, io: { claudeBin: fakeClaude(dir), reach: async () => true, pollMs: 30, graceMs: 200 } });
  process.env.FAKE_CLAUDE = 'slow';
  try {
    const running = desk.run({ task: 'ゆっくり', by: 'secretary' });
    for (let i = 0; i < 100 && (await desk.read()).task === null; i += 1) await new Promise((r) => setTimeout(r, 20));
    desk.stop();
    assert.equal((await running).result, 'stopped');
    assert.equal((await desk.read()).holder, 'none');
  } finally {
    delete process.env.FAKE_CLAUDE;
  }
});

test('createDesk: nothing without settings; the tool and the window by what is given', () => {
  const home = scratch();
  assert.equal(createDesk({ home, env: {} }), null);
  const tool = createDesk({ home, env: { WARIFURI_DESK_MCP: 'http://localhost:8932/mcp' }, io: { claudeBin: '/bin/true' } });
  assert.equal(tool.tool, true);
  assert.equal(tool.window, false);
  const both = createDesk({
    home, io: { claudeBin: null },
    env: { WARIFURI_DESK_MCP: 'http://localhost:8932/mcp', WARIFURI_DESK_VNC: 'http://127.0.0.1:8445', WARIFURI_DESK_OWNER_AUTH: 'o:p', WARIFURI_DESK_VIEWER_AUTH: 'v:p' },
  });
  assert.equal(both.tool, false, 'no claude, no errands');
  assert.equal(both.window, true);
});

// The desk tool through the MCP server: the secretary may call it, another device may not.
test('the desk tool: only the secretary, and it returns the worker\'s report', async (t) => {
  const home = scratch();
  const ledger = openLedger(':memory:');
  const secretaryKey = ledger.issueKey('secretary', W).key;
  const otherKey = ledger.issueKey('laptop', W).key;
  const asked = [];
  const desk = {
    tool: true, window: false, relay: null,
    run: async (a) => {
      asked.push(a);
      return { result: 'done', message: '終わりました', id: 'd_1', report: '## 結果\n徒歩6分でした。', summary: '徒歩6分でした。' };
    },
  };
  const server = createServer({ ledger, home, desk, secretaryDevice: 'secretary' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    ledger.close();
  });
  const call = async (key) => {
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    }));
    clients.push(client);
    return client.callTool({ name: 'desk', arguments: { task: '新宿駅から東京都庁まで徒歩何分か', minutes: 3 } });
  };
  const ok = await call(secretaryKey);
  assert.equal(ok.isError, undefined);
  const body = JSON.parse(ok.content[0].text);
  assert.equal(body.result, 'done');
  assert.match(body.report, /徒歩6分/);
  assert.deepEqual(asked.map((a) => [a.task, a.minutes, a.by]), [['新宿駅から東京都庁まで徒歩何分か', 3, 'secretary']]);
  const no = await call(otherKey);
  assert.equal(no.isError, true);
  assert.match(no.content[0].text, /秘書だけ/);
  assert.equal(asked.length, 1);
});

// A stand-in for KasmVNC: Basic auth, a page, and its own API.
async function fakeWindow(t) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ path: req.url, user: Buffer.from(String(req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString().split(':')[0], cookie: req.headers.cookie });
    if (!req.headers.authorization) return res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Websockify"' }).end();
    if (req.url.startsWith('/api/')) return res.writeHead(200).end('kasm api');
    return res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'k=1' }).end('<html>vnc</html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

test('the Web screens: デスク, its state, the controls, and the window passed on as the right user', async (t) => {
  const win = await fakeWindow(t);
  const home = scratch();
  const desk = createDesk({
    home, io: { claudeBin: null },
    env: { WARIFURI_DESK_VNC: win.url, WARIFURI_DESK_OWNER_AUTH: 'owner:pw1', WARIFURI_DESK_VIEWER_AUTH: 'viewer:pw2' },
  });
  const ledger = openLedger(':memory:');
  const server = createServer({ ledger, home, desk, publicUrl: 'https://warifuri.example.org' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    ledger.close();
  });
  const login = await fetch(`${base}/web/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ token: server.web.issueLogin() }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];

  assert.equal((await fetch(`${base}/web/desk/`)).status, 401, 'no login, no window');
  assert.equal((await fetch(`${base}/desk`, { headers: { cookie } })).status, 200);
  assert.equal((await (await fetch(`${base}/web/api/about`, { headers: { cookie } })).json()).desk, true);
  const state = await (await fetch(`${base}/web/api/desk`, { headers: { cookie } })).json();
  assert.deepEqual([state.available, state.holder, state.task], [true, 'none', null]);
  const screens = async (at = '/screens') => (await (await fetch(`${base}/web/api${at}`, { headers: { cookie } })).json()).screens;
  assert.equal((await fetch(`${base}/web/api/screens`)).status, 401);
  assert.deepEqual(await screens(), [{ id: 'linux', name: 'Linux', working: false, ask: false, auto: false, needs_you: false, recent: false, text: null, by: null, since: null }]);

  const page = await fetch(`${base}/web/desk/vnc.html`, { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.equal(await page.text(), '<html>vnc</html>');
  assert.equal(page.headers.get('set-cookie'), null);
  assert.equal(page.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(win.seen.at(-1).user, 'viewer');
  assert.equal(win.seen.at(-1).cookie, undefined, 'the person\'s cookie is not sent on');
  assert.equal((await fetch(`${base}/web/desk/api/get_users`, { headers: { cookie } })).status, 404);
  assert.equal((await fetch(`${base}/web/desk/x`, { headers: { cookie, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);

  const control = (action, origin = base) => fetch(`${base}/web/api/desk/control`, {
    method: 'POST', headers: { cookie, 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ action }),
  });
  assert.equal((await control('take', 'https://evil.example')).status, 403);
  assert.equal((await control('both')).status, 400);
  assert.equal((await (await control('take')).json()).holder, 'owner');
  await fetch(`${base}/web/desk/vnc.html`, { headers: { cookie } });
  assert.equal(win.seen.at(-1).user, 'owner');
  assert.equal((await screens())[0].working, true, 'in use while the person holds it');
  assert.equal((await screens('/about'))[0].working, true);
  const open = await fetch(`${base}/desk/linux/open`, { headers: { cookie } });
  assert.equal(open.status, 200);
  assert.match(open.headers.get('content-security-policy'), /frame-src 'self'/);
  const out = await fetch(`${base}/desk/linux/open`, { redirect: 'manual' });
  assert.deepEqual([out.status, out.headers.get('location')], [302, '/desk/linux'], 'no login: to the page that asks for it');
  for (const name of ['page.css', 'hands.js', 'touch.js']) assert.equal((await fetch(`${base}/web/screen/${name}`)).status, 200, name);
  assert.equal((await fetch(`${base}/web/screen/page.js`)).status, 404);
  assert.equal((await (await control('return')).json()).holder, 'none');
  assert.equal((await screens())[0].working, false);
});

test('the Linux screen has the same parts, in the same order and words, as the Mac\'s, but for what an agent asks there', () => {
  const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replaceAll('\r\n', '\n'); // as git writes them on Windows
  const body = (html) => html.slice(html.indexOf('<body>')).replace(/<form[\s\S]*?<\/iframe>\n/, '').replace(/<section id="ask"[\s\S]*?<\/section>\n/, '').replaceAll('Linux', 'Mac');
  assert.equal(body(read('../src/web/linux.html')), body(read('../src/client/mac-screen/index.html')));
});

test('without the window, デスク is not a page and its API is not there', async (t) => {
  const ledger = openLedger(':memory:');
  const server = createServer({ ledger, home: scratch(), publicUrl: 'https://warifuri.example.org' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    ledger.close();
  });
  const login = await fetch(`${base}/web/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ token: server.web.issueLogin() }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${base}/desk`, { headers: { cookie } })).status, 404);
  assert.equal((await fetch(`${base}/web/api/desk`, { headers: { cookie } })).status, 404);
  assert.equal((await (await fetch(`${base}/web/api/about`, { headers: { cookie } })).json()).desk, false);
  assert.deepEqual(await (await fetch(`${base}/web/api/screens`, { headers: { cookie } })).json(), { screens: [], logins: null });
});

test('deskUse: working during an errand or in the person\'s hands, recent for a while after, neither once the worker is gone', async () => {
  let clock = Date.parse('2026-10-12T10:00:00Z');
  let there = true;
  const io = { stateDir: path.join(scratch(), 'desk'), now: () => clock, alive: () => there, kill: () => {} };
  const use = async () => deskUse(await readDesk(io), io);
  assert.deepEqual(await use(), { working: false, recent: false });
  await beginTask({ id: 'd_1', text: '徒歩の分を調べる', pid: 4242 }, io);
  assert.deepEqual(await use(), { working: true, recent: false });
  there = false;
  assert.deepEqual(await use(), { working: false, recent: false }, 'the server was stopped in the middle');
  await endTask({ id: 'd_1', ok: true }, io);
  assert.deepEqual(await use(), { working: false, recent: true });
  clock += RECENT_MS;
  assert.deepEqual(await use(), { working: false, recent: false });
  await takeControl(io);
  assert.deepEqual(await use(), { working: true, recent: false });
  await returnControl(io);
  assert.deepEqual(await use(), { working: false, recent: false });
});

test('an errand asked with start goes on without whoever asked, and stops when the person takes over', async () => {
  const dir = scratch();
  const io1 = io(dir);
  const desk = createDesk({ home: dir, env: { WARIFURI_DESK_MCP: 'http://localhost:8932/mcp' }, io: { ...io1 } });
  const quick = desk.start({ task: '調べる', by: 'secretary' });
  let out = await desk.wait(quick, 20_000);
  assert.equal(out.result, 'done');
  assert.deepEqual(await desk.wait(quick, 10), out, 'kept for a while');
  assert.equal(await desk.wait('errand_none', 10), null);
  process.env.FAKE_CLAUDE = 'slow';
  try {
    const slow = desk.start({ task: '調べる', by: 'secretary' });
    out = await desk.wait(slow, 300);
    assert.deepEqual([out.result, out.id], ['running', slow]);
    const gone = new AbortController();
    setTimeout(() => gone.abort(), 50);
    assert.equal((await desk.wait(slow, 20_000, gone.signal)).result, 'running', 'whoever waited went away');
    for (let i = 0; i < 100 && !(await desk.read()).task; i += 1) await new Promise((r) => setTimeout(r, 50));
    assert.equal((await desk.wait(desk.start({ task: 'もう1つ', by: 'secretary' }), 5000)).result, 'refused-busy');
    await desk.take();
    assert.equal((await desk.wait(slow, 20_000)).result, 'owner');
  } finally {
    delete process.env.FAKE_CLAUDE;
    desk.stop();
  }
});
