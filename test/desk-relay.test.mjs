import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Every test works in a scratch directory: nothing here touches the
// real state.
const base = realpathSync(mkdtempSync(join(tmpdir(), 'warifuri-deskrelay-')));

const { answerHeaders, deskConfig, isWindowApi, publicDesk, requestHeaders, roleOf, upstreamPath } = await import('../src/desk/relay.mjs');

test('settings: the desk is set up when the address and both users are there', () => {
  const full = { WARIFURI_DESK_VNC: 'http://127.0.0.1:8445', WARIFURI_DESK_MCP: 'http://localhost:8932/mcp', WARIFURI_DESK_OWNER_AUTH: 'owner:pw:with:colons', WARIFURI_DESK_VIEWER_AUTH: 'viewer:pw' };
  const config = deskConfig(full);
  assert.equal(config.relay, true);
  assert.equal(config.given, true);
  assert.equal(config.vnc.host, '127.0.0.1:8445');
  assert.equal(config.mcp, 'http://localhost:8932/mcp');
  assert.equal(config.ownerAuth, 'owner:pw:with:colons');
  assert.equal(config.viewerAuth, 'viewer:pw');

  assert.deepEqual(deskConfig({}), { vnc: null, mcp: null, gate: null, ownerAuth: null, viewerAuth: null, relay: false, given: false });
  for (const name of ['WARIFURI_DESK_VNC', 'WARIFURI_DESK_OWNER_AUTH', 'WARIFURI_DESK_VIEWER_AUTH']) {
    const partial = deskConfig({ ...full, [name]: '' });
    assert.equal(partial.relay, false, name);
    assert.equal(partial.given, true);
  }
  // The browser tool is the worker's: the window is passed on without it.
  assert.equal(deskConfig({ ...full, WARIFURI_DESK_MCP: undefined }).relay, true);
});

test('settings: the window is on this machine, over http, and a user has a name and a password', () => {
  const full = { WARIFURI_DESK_VNC: 'http://127.0.0.1:8445', WARIFURI_DESK_OWNER_AUTH: 'owner:pw', WARIFURI_DESK_VIEWER_AUTH: 'viewer:pw' };
  for (const vnc of ['http://localhost:8445', 'http://[::1]:8445', 'http://127.0.0.1:8445/', ' http://127.0.0.1:8445 ']) {
    assert.equal(deskConfig({ ...full, WARIFURI_DESK_VNC: vnc }).relay, true, vnc);
  }
  // Anywhere else would be sent the password.
  for (const vnc of ['http://192.0.2.28:8444', 'http://example.com', 'https://127.0.0.1:8445', 'http://user:pw@127.0.0.1:8445', 'http://127.0.0.1:8445/path', 'http://127.0.0.1:8445/?x=1', 'http://127.0.0.1.example.com:8445', '127.0.0.1:8445', 'ftp://127.0.0.1', 'not an address']) {
    const config = deskConfig({ ...full, WARIFURI_DESK_VNC: vnc });
    assert.equal(config.relay, false, vnc);
    assert.equal(config.vnc, null, vnc);
  }
  for (const auth of ['owner', 'owner:', ':pw', '', 'owner:pw\nX-More: 1', 'owner:pw\r']) {
    assert.equal(deskConfig({ ...full, WARIFURI_DESK_OWNER_AUTH: auth }).relay, false, JSON.stringify(auth));
    assert.equal(deskConfig({ ...full, WARIFURI_DESK_VIEWER_AUTH: auth }).relay, false, JSON.stringify(auth));
  }
  assert.equal(deskConfig({ ...full, WARIFURI_DESK_MCP: 'http://192.0.2.28:8931/mcp' }).mcp, null);
});

test('what the page is told names no process and no file', () => {
  const id = 'd_20261012T190000_ab12';
  const state = { holder: 'secretary', task: { id, text: 'errand', started_at: 'a', pid: 4321 }, last: { id, ended_at: 'b', ok: true, report_file: 'state/desk/reports/x.md' }, updated_at: 'c' };
  assert.deepEqual(publicDesk(state), { holder: 'secretary', task: { id, text: 'errand', started_at: 'a' }, last: { id, ended_at: 'b', ok: true }, updated_at: 'c' });
  const nobody = { holder: 'none', task: null, last: null, updated_at: null };
  assert.deepEqual(publicDesk(nobody), nobody);
  for (const none of [null, undefined, 'owner', {}, { holder: 'everybody' }]) assert.deepEqual(publicDesk(none), nobody);
});

test('relay: the controls decide which user a request is passed on as', () => {
  assert.equal(roleOf('owner'), 'owner');
  for (const holder of ['none', 'secretary', undefined, null, 'Owner', '']) assert.equal(roleOf(holder), 'viewer');
});

test('relay: the path the window is asked for', () => {
  assert.equal(upstreamPath('/desk/', '/desk'), '/');
  assert.equal(upstreamPath('/desk/vnc.html?path=desk/websockify&x=1', '/desk'), '/vnc.html?path=desk/websockify&x=1');
  assert.equal(upstreamPath('/desk/app/ui.js', '/desk'), '/app/ui.js');
  assert.equal(upstreamPath('/app/ui.js', ''), '/app/ui.js');
  // What is after the `?` is the window's business.
  assert.equal(upstreamPath('/desk/x?next=../y', '/desk'), '/x?next=../y');
  for (const url of ['/desk', '/desk?x', '/desktop/x', '/other/x', 'desk/x', '/desk/../api/home', '/desk/a/../../b', '/desk/./x', '/desk/%2e%2e/x', '/desk/%2E%2E/x', '/desk/a%2f..%2fb', '/desk/a\\b', '/desk/a%5cb', '/desk/a b', '/desk/a%00b', '/desk/%zz', undefined, null, 7]) {
    assert.equal(upstreamPath(url, '/desk'), null, String(url));
  }
});

test('relay: KasmVNC’s own API is told, however it is spelled', () => {
  for (const path of ['/api', '/api/', '/api/create_user?name=x', '/API/get_screenshot', '/Api/x', '//api/x', '///api', '/%61pi/remove_user', '/a%70i/x', '/%2fapi/x', '/api?x=1', '/%zz']) {
    assert.equal(isWindowApi(path), true, path);
  }
  for (const path of ['/', '/vnc.html', '/websockify', '/app/api/x.js', '/apix', '/api.js', '/dist/api', '/vnc.html?next=/api/x']) {
    assert.equal(isWindowApi(path), false, path);
  }
});

test('relay: of the request, the window sees a short list and the user of the settings', () => {
  const target = new URL('http://127.0.0.1:8445');
  const browser = {
    host: 'warifuri.example.org',
    accept: 'text/html',
    'accept-encoding': 'gzip',
    'accept-language': 'ja',
    'user-agent': 'a browser',
    'if-none-match': '"1"',
    authorization: 'Bearer the-owners-own',
    cookie: 'CF_Authorization=a-token',
    'cf-access-jwt-assertion': 'a-token',
    'cf-access-authenticated-user-email': 'owner@example.com',
    'cf-connecting-ip': '203.0.113.7',
    'x-forwarded-for': '203.0.113.7',
    origin: 'https://warifuri.example.org',
    referer: 'https://warifuri.example.org/',
    'x-warifuri-send': '1',
    'sec-websocket-key': 'a-key',
    'sec-websocket-version': '13',
    'sec-websocket-protocol': 'binary',
    connection: 'keep-alive',
  };
  const plain = requestHeaders(browser, { target, auth: 'viewer:pw' });
  assert.deepEqual(plain, {
    accept: 'text/html',
    'accept-encoding': 'gzip',
    'accept-language': 'ja',
    'user-agent': 'a browser',
    'if-none-match': '"1"',
    host: '127.0.0.1:8445',
    authorization: `Basic ${Buffer.from('viewer:pw').toString('base64')}`,
  });
  const upgrade = requestHeaders(browser, { target, auth: 'owner:pw', upgrade: true });
  assert.deepEqual(upgrade, {
    accept: 'text/html',
    'accept-encoding': 'gzip',
    'accept-language': 'ja',
    'user-agent': 'a browser',
    'if-none-match': '"1"',
    'sec-websocket-key': 'a-key',
    'sec-websocket-version': '13',
    'sec-websocket-protocol': 'binary',
    host: '127.0.0.1:8445',
    authorization: `Basic ${Buffer.from('owner:pw').toString('base64')}`,
    connection: 'Upgrade',
    upgrade: 'websocket',
    origin: 'http://127.0.0.1:8445',
  });
  for (const headers of [plain, upgrade]) {
    assert.doesNotMatch(JSON.stringify(headers), /a-token|the-owners-own|example\.com|203\.0\.113/);
  }
});

test('relay: of the answer, the browser sees no question for a password, no cookie, and may frame it from this site only', () => {
  const target = new URL('http://127.0.0.1:8445');
  const out = answerHeaders(
    {
      'content-type': 'text/html',
      'content-length': '12',
      etag: '"1"',
      'www-authenticate': 'Basic realm="Websockify"',
      'proxy-authenticate': 'Basic',
      'set-cookie': ['k=v'],
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; frame-ancestors 'none'; img-src data:",
      connection: 'keep-alive',
      'transfer-encoding': 'chunked',
      'cross-origin-opener-policy': 'same-origin',
    },
    { target, prefix: '/desk' },
  );
  assert.deepEqual(out, {
    'content-type': 'text/html',
    'content-length': '12',
    etag: '"1"',
    'cross-origin-opener-policy': 'same-origin',
    'x-frame-options': 'SAMEORIGIN',
    'content-security-policy': "default-src 'self'; img-src data:; frame-ancestors 'self'",
  });
  // Without a policy of its own, it gets the one line.
  assert.equal(answerHeaders({}, { target, prefix: '/desk' })['content-security-policy'], "frame-ancestors 'self'");
  assert.equal(answerHeaders({ 'content-security-policy': ['a b', 'FRAME-ANCESTORS *'] }, { target, prefix: '/desk' })['content-security-policy'], "a b; frame-ancestors 'self'");
});

test('relay: where an answer sends the browser next stays below the prefix', () => {
  const target = new URL('http://127.0.0.1:8445');
  const to = (location, prefix = '/desk') => answerHeaders({ location }, { target, prefix }).location;
  assert.equal(to('/vnc.html'), '/desk/vnc.html');
  assert.equal(to('vnc.html?x=1'), 'vnc.html?x=1');
  assert.equal(to('http://127.0.0.1:8445/vnc.html?x=1#y'), '/desk/vnc.html?x=1#y');
  assert.equal(to('/vnc.html', ''), '/vnc.html');
  for (const elsewhere of ['http://example.com/', '//example.com/x', 'https://127.0.0.1:8445/', 'http://127.0.0.1:9999/', 'javascript:alert(1)']) assert.equal(to(elsewhere), undefined, elsewhere);
});
