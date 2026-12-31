// `warifuri mac-screen`: the helper on the person's Mac that opens its screen to their phone.
// It runs all the time and opens nothing by itself. It waits at the warifuri server (a request
// it makes, so the Mac takes none) for the person to press 操作する there. Then, and for half
// an hour at most, it
//   - serves one page and a WebSocket on 127.0.0.1, which pass on to the Mac's own Screen
//     Sharing (127.0.0.1:5900), and
//   - has Tailscale show them inside the tailnet (`tailscale serve`, in the foreground, so that it
//     ends with this process).
// The phone and the Mac talk directly: the picture, the keys and the Mac's password never pass
// through the warifuri server, and nothing of them is written down here.
//
// Who gets in: a request must come through `tailscale serve` as the one Tailscale user of the
// settings (it writes Tailscale-User-Login, and drops one a visitor sends), for the host of the
// settings, and, when the settings name the phone, from its address in the tailnet (tailscale
// writes X-Forwarded-For anew, too); the WebSocket also from this page's own origin (another
// site's page cannot open it).
// Screen Sharing then asks for the Mac's own user and password, every time.
//
// The person stays connected from one ask of an agent to the next: 終わった on the page tells the
// agent, and leaves the screen open. While a phone is connected, the agents' tools are kept off
// the screen (holdFile), whatever the server says.
//
// It does not open on a macOS whose Screen Sharing has a known hole (macosOk).

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { Incoming, lighten } from './mac-lighter.mjs';
import { adminWaiting } from './mac-admin.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(HERE, 'mac-screen');
const VNC_ROOT = path.join(path.dirname(createRequire(import.meta.url).resolve('@novnc/novnc')), '..');
const MAX_MS = 30 * 60_000;
const READY_MS = 15_000;
const RETRY_MS = 10_000;
const HOLD_MS = 2 * 60_000;
// The phone stops the page while the person is in another app. The Mac's page then waits this
// long for it: enough to read what the agent wrote there and come back, and not the whole time.
const AWAY_MS = 10 * 60_000;
const PING_MS = 10_000;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

// The oldest macOS of each major that is taken: Screen Sharing let people in without a password
// before the fixes of August 2026 (CVE-2026-65400), and more was fixed in October 2026.
const OLDEST = { 15: [15, 8, 2], 26: [26, 7, 2], 27: [27, 2, 0] };
export function macosOk(version) {
  const v = String(version).trim().split('.').map(Number);
  if (!v.length || v.some((n) => !Number.isInteger(n))) return false;
  if (v[0] > 27) return true;
  const min = OLDEST[v[0]];
  if (!min) return false;
  for (let i = 0; i < 3; i += 1) if ((v[i] ?? 0) !== min[i]) return (v[i] ?? 0) > min[i];
  return true;
}

const macosVersion = () => execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' });
const tailscaleBin = () => ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'].find((p) => fs.existsSync(p)) ?? 'tailscale';

// 2 when the picture Screen Sharing sends has two pixels for each point of the displays, else 1.
async function scaleOfMac(w) {
  const ask = "ObjC.import('AppKit'); JSON.stringify($.NSScreen.screens.js.map((s) => [s.frame.origin.x, s.frame.size.width]))";
  try {
    const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-l', 'JavaScript', '-e', ask], { timeout: 5000 });
    const all = JSON.parse(stdout);
    const wide = Math.max(...all.map(([x, n]) => x + n)) - Math.min(...all.map(([x]) => x));
    return w / wide >= 1.6 ? 2 : 1;
  } catch {
    return 1;
  }
}

function canConnect(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port, timeout: 2000 });
    const end = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.on('connect', () => end(true)).on('error', () => end(false)).on('timeout', () => end(false));
  });
}

// The page and the WebSocket on 127.0.0.1. url: the address the phone sees. user: the one
// Tailscale user let in, phones: the addresses let in (none: all of that user's). account: the
// Mac's user, written into the login. until(): when it ends (ms). onClose: 操作を返す was pressed.
// onDone: 終わった was. asks(): what waits for the person, for the page: { ask, admin }.
// onPhone(connected, live): whether a phone is connected, and past the Mac's own login.
// scaleOf: how much smaller the picture goes out (mac-lighter.mjs).
export async function openWindow({ url, user, phones = [], account = '', until, vncPort = 5900, backUrl, onClose, onDone = () => {}, asks = () => ({}), onPhone = () => {}, onAway = () => {}, awayMs = AWAY_MS, pingMs = PING_MS, scaleOf = scaleOfMac, log = () => {} }) {
  let light = true; // off once it failed: the next connection takes the picture as it comes
  const own = new URL(url);
  const allowed = (req) =>
    String(req.headers['tailscale-user-login'] ?? '').toLowerCase() === user.toLowerCase() && req.headers.host === own.host
    && (!phones.length || phones.includes(req.headers['x-forwarded-for']));
  const guard = {
    'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' wss://${own.host}; frame-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
  };
  const say = (res, status, text, type = 'text/plain; charset=utf-8') => res.writeHead(status, { ...guard, 'Content-Type': type }).end(text);
  const server = http.createServer((req, res) => {
    if (!allowed(req)) return say(res, 403, 'not allowed');
    const name = String(req.url).split('?')[0];
    if (req.method === 'POST' && name === '/close') {
      if (req.headers.origin !== own.origin) return say(res, 403, 'not allowed');
      say(res, 200, 'closed');
      onClose();
      return undefined;
    }
    if (req.method === 'POST' && (name === '/done' || name === '/live')) {
      if (req.headers.origin !== own.origin) return say(res, 403, 'not allowed');
      if (name === '/done') onDone();
      else if (sockets.clients.size > 0) onPhone(true, true);
      return res.writeHead(204, guard).end();
    }
    // The login form is really sent, so that the phone offers to keep the password; its fields have
    // no names, so that nothing of them is in it. Whatever comes is not read.
    if (req.method === 'POST' && name === '/login') {
      req.resume();
      return res.writeHead(204, guard).end();
    }
    if (req.method !== 'GET') return say(res, 405, 'method not allowed');
    if (name === '/state') return say(res, 200, JSON.stringify({ left_ms: Math.max(0, until() - Date.now()), back: backUrl, account, ...asks() }), 'application/json');
    // The page's own files, and noVNC's scripts. A name holds no `..`.
    const file = name === '/' ? path.join(PAGE, 'index.html')
      : /^\/(page\.(js|css)|hands\.js|touch\.js)$/.test(name) ? path.join(PAGE, name)
        : /^\/novnc\/(core|vendor)(\/[A-Za-z0-9_-]+)*\/[A-Za-z0-9_-]+\.js$/.test(name) ? path.join(VNC_ROOT, name.slice('/novnc'.length)) : null;
    if (!file) return say(res, 404, 'not found');
    return fs.readFile(file, (err, body) => (err ? say(res, 404, 'not found') : res.writeHead(200, { ...guard, 'Content-Type': TYPES[path.extname(file)], ...(name.startsWith('/novnc/') && { 'Cache-Control': 'private, max-age=86400' }) }).end(body)));
  });
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 * 1024 });
  // A page the phone stopped does not say that it is gone: it no longer answers.
  let away = null;
  let shut = false;
  const beat = setInterval(() => {
    for (const ws of sockets.clients) {
      if (ws.quiet) ws.terminate();
      else {
        ws.quiet = true;
        ws.ping();
      }
    }
  }, pingMs);
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (req.url !== '/vnc' || !allowed(req) || req.headers.origin !== own.origin) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      clearTimeout(away);
      onPhone(true, false); // held before anything of the picture passes
      ws.on('pong', () => { ws.quiet = false; });
      ws.on('close', () => {
        if (shut || sockets.clients.size > 0) return;
        onPhone(false, false);
        clearTimeout(away);
        away = setTimeout(onAway, awayMs);
      });
      const vnc = net.connect({ host: '127.0.0.1', port: vncPort });
      const end = () => {
        vnc.destroy();
        ws.close();
      };
      ws.on('close', end).on('error', end);
      vnc.on('close', end).on('error', end);
      vnc.setNoDelay(true);
      if (light) {
        const mac = new Incoming(vnc);
        const phone = new Incoming();
        vnc.on('data', (d) => mac.push(d)).on('close', () => mac.end());
        ws.on('message', (d) => phone.push(d)).on('close', () => phone.end());
        const out = (d) => new Promise((resolve) => { ws.send(d, () => resolve()); });
        lighten({ mac: { in: mac, out: (d) => { vnc.write(d); } }, phone: { in: phone, out }, scaleOf }).then((did) => {
          if (did.error) light = false;
          log(`picture ${did.size || 'none'} 1/${did.scale}${did.whole ? ' as it came' : ''}: ${did.frames} frames, ${(mac.total / 1e6).toFixed(1)} MB from the Mac, ${(did.sent / 1e6).toFixed(1)} MB sent, ${Math.round(did.ms / Math.max(1, did.frames))} ms each, encodings ${JSON.stringify(did.seen)}${did.error ? `, failed: ${did.error}` : ''}`);
          end();
        });
        return;
      }
      ws.on('message', (data) => vnc.write(data));
      // The screen comes faster than a phone may take it: it waits while much is still unsent.
      vnc.on('data', (data) => {
        ws.send(data, () => {
          if (vnc.isPaused() && ws.bufferedAmount < 1024 * 1024) vnc.resume();
        });
        if (ws.bufferedAmount > 4 * 1024 * 1024) vnc.pause();
      });
    });
  });
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    close: () => {
      shut = true;
      clearInterval(beat);
      clearTimeout(away);
      for (const ws of sockets.clients) ws.terminate();
      server.closeAllConnections();
      server.close();
    },
  };
}

// `tailscale serve` in the foreground: resolves to { stop, ended } once it says it is serving.
export function startServe({ bin, httpsPort, port, readyMs = READY_MS }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['serve', `--https=${httpsPort}`, `http://127.0.0.1:${port}`], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    // The app's own `tailscale` is a shell script around the program: the whole group is ended, or
    // the program stays, and holds the port against the next opening.
    const stop = () => {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch { /* Already gone. */ }
    };
    let ready = false;
    const ended = new Promise((done) => {
      child.on('close', done);
    });
    const fail = () => {
      clearTimeout(timer);
      stop();
      if (!ready) reject(new Error('tailscale serve did not start'));
    };
    const timer = setTimeout(fail, readyMs);
    const look = (data) => {
      // It prints the address it serves, or, when HTTPS is off for the tailnet, a page to turn it on.
      if (ready || !/https:\/\/[^\s/]+\.ts\.net/.test(String(data)) || /login\.tailscale\.com/.test(String(data))) return;
      ready = true;
      clearTimeout(timer);
      resolve({ stop, ended });
    };
    child.stdout.on('data', look);
    child.stderr.on('data', look);
    child.on('error', fail);
    child.on('close', fail);
  });
}

// Brings an app of this list, and no other, to the front, so that what the agent left there is
// what the person sees. Best effort: the screen opens without it too.
const FRONT_APPS = { chrome: 'Google Chrome' };
const bringFront = (app) => {
  if (Object.hasOwn(FRONT_APPS, app)) execFileSync('/usr/bin/open', ['-a', FRONT_APPS[app]], { timeout: 5000, stdio: 'ignore' });
};

// The helper itself. holdFile: where it says to the screen hook of this Mac that the person is at
// the screen (src/client/screen-hook.mjs), or null. home: the data directory, where mac-admin
// says what it waits for, or null. settings: { server, key, url, user, phones }. io: what tests replace.
// Resolves when `signal` aborts.
export async function runMacScreen({ server, key, url, user, phones = [], holdFile = null, home = null }, { signal, log = () => {}, io = {} } = {}) {
  const { platform = process.platform, version = macosVersion, bin = tailscaleBin(), vncPort = 5900, fetchImpl = fetch, retryMs = RETRY_MS, maxMs = MAX_MS, front = bringFront } = io;
  const base = server.replace(/\/+$/, '');
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const httpsPort = Number(new URL(url).port || 443);
  let open = null; // { id, window, serve, timer }
  // Written again with each answer of the server and with each try to reach it, and lapses by
  // itself when this helper is gone.
  let hold = false; // the server's word
  let phone = { connected: false, live: false };
  let shown = null; // the ask the page shows: { id, text, auto }
  const setHold = (on) => {
    hold = on;
    if (!holdFile) return;
    if (!on && !phone.connected) {
      fs.rmSync(holdFile, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(holdFile), { recursive: true });
    fs.writeFileSync(`${holdFile}.part`, JSON.stringify({ until: Date.now() + HOLD_MS, live: phone.live }), { mode: 0o600 });
    fs.renameSync(`${holdFile}.part`, holdFile);
  };

  const answer = async (body) => {
    const res = await fetchImpl(`${base}/api/screens/mac`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    return res.json();
  };
  // One after the other, so that the last word is the last one there.
  let telling = Promise.resolve();
  const tell = (body) => {
    telling = telling.then(() => answer(body)).catch((err) => log(err.message));
  };
  const onPhone = (id) => (connected, live) => {
    const was = phone;
    phone = { connected, live };
    setHold(hold);
    if (connected !== was.connected) tell({ id, state: 'open', live: connected });
  };
  // Closes at once, and only then tells the server.
  const close = async (reason) => {
    if (!open) return;
    const was = open;
    open = null;
    clearTimeout(was.timer);
    was.window?.close();
    was.serve?.stop();
    phone = { connected: false, live: false };
    setHold(hold);
    log(`closed (${reason})`);
    await answer({ id: was.id, state: 'closed', reason: reason === 'pressed' ? 'returned' : 'ended' }).catch(() => {});
  };
  const begin = async (id, app) => {
    const refuse = (reason) => {
      log(`not opened: ${reason}`);
      return answer({ id, state: 'closed', reason }).catch(() => {});
    };
    if (platform !== 'darwin' || !macosOk(await version())) return refuse('macos_old');
    if (!(await canConnect(vncPort))) return refuse('sharing_off');
    const mine = { id, window: null, serve: null, timer: null, until: Date.now() + maxMs };
    open = mine;
    try {
      front(app);
    } catch {
      log(`could not bring ${app} to the front`);
    }
    try {
      mine.window = await openWindow({ url, user, phones, account: os.userInfo().username, until: () => mine.until, vncPort, backUrl: `${base}/desk/mac`, onClose: () => close('pressed'), onDone: () => { if (shown) tell({ id, state: 'done', ask: shown.id }); shown = null; }, onPhone: onPhone(id), asks: () => ({ ask: shown && !shown.auto ? shown.text : null, admin: home ? adminWaiting(home) : null }), onAway: () => close('the phone was away'), ...(io.awayMs && { awayMs: io.awayMs }), log, ...(io.scaleOf && { scaleOf: io.scaleOf }) });
      mine.serve = await startServe({ bin, httpsPort, port: mine.window.port });
      const { until } = await answer({ id, state: 'open', live: phone.connected });
      // No longer wanted by the time it was open.
      if (!until) return await close('no longer wanted');
      mine.until = Math.min(mine.until, Date.parse(until));
      mine.timer = setTimeout(() => close('time'), Math.max(0, mine.until - Date.now()));
      mine.serve.ended.then(() => open === mine && close('tailscale serve ended'));
      log('open');
    } catch (err) {
      mine.window?.close();
      mine.serve?.stop();
      if (open === mine) open = null;
      log(err.message);
      return refuse('serve_failed');
    }
    return undefined;
  };

  while (!signal?.aborted) {
    try {
      const res = await fetchImpl(`${base}/api/screens/mac?have=${encodeURIComponent(open?.id ?? '')}&hold=${hold ? 1 : 0}&ask=${encodeURIComponent(shown?.id ?? '')}`, {
        headers, signal: AbortSignal.any([AbortSignal.timeout(40_000), ...(signal ? [signal] : [])]),
      });
      if (!res.ok) throw new Error(`the server answered ${res.status}`);
      const { want, hold: held, front: app, ask = null } = await res.json();
      shown = ask;
      // Held before anything opens, and let go only after it closed, or after 終わった.
      if (held || want) setHold(true);
      if (want !== (open?.id ?? null)) {
        if (open) await close('closed on the Web screen');
        if (want) await begin(want, app);
      }
      setHold(held);
    } catch (err) {
      if (signal?.aborted) break;
      log(err.message);
      setHold(hold);
      // Out of the server's reach, 閉じる cannot be heard; the timer still closes what is open.
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
  await close('stopped');
}
