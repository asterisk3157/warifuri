// Passes the window of the work machine (KasmVNC, reached over an ssh forward on this
// machine) on to the owner's browser: plain requests and the WebSocket the picture and the
// input travel over.
// Also here, because only the web view needs them: the settings by which the window is
// reached (deskConfig), and what the page is told of the state (publicDesk). The state
// itself, who holds the controls, is state.mjs.
// Who may ask is not decided here: src/server/web.mjs lets only requests with the Web screens'
// login get this far, and a WebSocket only from a page of this server.
//
// What is decided here:
//   - which KasmVNC user a request is passed on as: the one that may write while the owner
//     holds the controls, the one that may only look at any other time. The owner never
//     types that password, and never sees it;
//   - what of the request reaches the window: a short list of headers. Not the owner's
//     Authorization, not the cookies, not what Cloudflare Access adds, not where it came from;
//   - what of the answer reaches the browser: no WWW-Authenticate (the browser would open
//     its own password window), no cookie, and it may be framed by this site only;
//   - a WebSocket that was opened while one held the controls is closed when another does:
//     one opened to look must not go on as one that may write, nor the other way round. The
//     page connects again.
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { gateAddress } from './logins.mjs';
import { HOLDERS } from './state.mjs';

const ANSWER_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 1500;
// How long "it can be reached" is believed, and how often the open WebSockets are compared
// with who holds the controls (the state may be changed by another process).
const PROBE_TTL_MS = 3000;
const WATCH_MS = 2000;

// The request headers the window gets to see, besides the ones made here.
const PASSED = ['accept', 'accept-encoding', 'accept-language', 'user-agent', 'cache-control', 'pragma', 'if-modified-since', 'if-none-match', 'range', 'if-range'];
const PASSED_UPGRADE = ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions'];
// The answer headers the browser does not get to see. The first three are the point; the
// rest belong to one connection and are made anew by whoever sends the answer on.
const DROPPED = ['www-authenticate', 'proxy-authenticate', 'set-cookie', 'connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
// Of the answer to an upgrade, only what the handshake is made of.
const HANDSHAKE = ['sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions'];

// ---- the settings ----

const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]'];

// An address on this machine, over http, or null. The window is reached through an ssh
// forward that ends here: an address anywhere else would be sent the password.
function localUrl(value, { bare }) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' || !LOOPBACK.includes(url.hostname) || url.username !== '' || url.password !== '') return null;
  if (bare && (url.pathname !== '/' || url.search !== '' || url.hash !== '')) return null;
  return url;
}

// `user:password` as it is written in the file, or null.
function authOf(value) {
  if (typeof value !== 'string') return null;
  const at = value.indexOf(':');
  if (at < 1 || at === value.length - 1 || /[\u0000-\u001F\u007F]/.test(value)) return null;
  return value;
}

// The settings of the desk (src/config.mjs):
//   WARIFURI_DESK_VNC          where the window (KasmVNC) is reached, http://127.0.0.1:8445
//   WARIFURI_DESK_MCP          where the browser tool is reached, http://localhost:8932/mcp
//   WARIFURI_DESK_OWNER_AUTH   user:password of the KasmVNC user that may write
//   WARIFURI_DESK_VIEWER_AUTH  user:password of the one that may only look
//   WARIFURI_DESK_GATE         where the gate of the logins is reached, 127.0.0.1:8446
// Returns { vnc, mcp, gate, ownerAuth, viewerAuth, relay, given }: `vnc` a URL or null, `mcp` the
// address as text or null. `relay`: everything the web view needs to pass the window on is
// there (the address and both users). `given`: at least one of them was set at all.
// The two passwords are in what is returned: it is not to be logged or sent.
export function deskConfig(env = process.env) {
  const names = ['WARIFURI_DESK_VNC', 'WARIFURI_DESK_MCP', 'WARIFURI_DESK_OWNER_AUTH', 'WARIFURI_DESK_VIEWER_AUTH', 'WARIFURI_DESK_GATE'];
  const vnc = localUrl(env.WARIFURI_DESK_VNC, { bare: true });
  const mcp = localUrl(env.WARIFURI_DESK_MCP, { bare: false });
  const ownerAuth = authOf(env.WARIFURI_DESK_OWNER_AUTH);
  const viewerAuth = authOf(env.WARIFURI_DESK_VIEWER_AUTH);
  return {
    vnc,
    mcp: mcp === null ? null : mcp.href,
    gate: gateAddress(env.WARIFURI_DESK_GATE),
    ownerAuth,
    viewerAuth,
    relay: vnc !== null && ownerAuth !== null && viewerAuth !== null,
    given: names.some((name) => typeof env[name] === 'string' && env[name].trim() !== ''),
  };
}

// ---- what the page is told ----

// The state (state.mjs, readDesk) without what is not the page's business: no pid and
// no path of a file.
export function publicDesk(state) {
  const { holder, task, last, updated_at: updatedAt } = state !== null && typeof state === 'object' ? state : {};
  return {
    holder: HOLDERS.includes(holder) ? holder : 'none',
    task: task ? { id: task.id, text: task.text, started_at: task.started_at } : null,
    last: last ? { id: last.id, ended_at: last.ended_at, ok: last.ok === true } : null,
    updated_at: updatedAt ?? null,
  };
}

// ---- passing on ----

// Which KasmVNC user a holder of the controls is passed on as.
export const roleOf = (holder) => (holder === 'owner' ? 'owner' : 'viewer');

// The path the window is asked for, for a path below `prefix` (/desk): the prefix taken
// off, what is after the `?` kept. Null for anything that is not below it, and for a path
// that climbs (`..`, in any spelling) or holds what a path does not.
export function upstreamPath(url, prefix) {
  if (typeof url !== 'string' || !url.startsWith(`${prefix}/`)) return null;
  const path = url.slice(prefix.length);
  const [name] = path.split('?');
  let plain;
  try {
    plain = decodeURIComponent(name);
  } catch {
    return null;
  }
  if (/[\u0000- \u007F\\]/.test(plain) || plain.split('/').some((part) => part === '..' || part === '.')) return null;
  return path;
}

// Whether a path (as upstreamPath gives it) is one of KasmVNC's own API (/api/...: making
// and removing its users, handing out control, screenshots). The page of the window needs
// none of it, and the user who may write is allowed all of it: it is not passed on.
// However it is spelled: in capitals, with a letter written as %xx, behind more than one slash.
export function isWindowApi(path) {
  let name;
  try {
    name = decodeURIComponent(String(path).split('?')[0]);
  } catch {
    return true;
  }
  return /^\/+api(\/|$)/i.test(name);
}

// The headers of the request as the window gets it.
// headers: of the browser's request, as Node gives them (names in lower case).
// target:  the URL of the window; auth: `user:password` of the KasmVNC user;
// upgrade: true for the handshake of a WebSocket.
export function requestHeaders(headers, { target, auth, upgrade = false }) {
  const out = {};
  for (const name of upgrade ? [...PASSED, ...PASSED_UPGRADE] : PASSED) {
    if (typeof headers?.[name] === 'string') out[name] = headers[name];
  }
  out.host = target.host;
  out.authorization = `Basic ${Buffer.from(auth, 'utf8').toString('base64')}`;
  if (upgrade) {
    out.connection = 'Upgrade';
    out.upgrade = 'websocket';
    // As if the window's own page had asked: where the request really came from was
    // checked before, and is nothing the window needs to know.
    out.origin = target.origin;
  }
  return out;
}

// `frame-ancestors 'self'` in place of whatever a policy said about being framed.
function framedBySelf(policy) {
  const kept = String(policy).split(';').map((part) => part.trim()).filter((part) => part !== '' && !/^frame-ancestors(\s|$)/i.test(part));
  return [...kept, "frame-ancestors 'self'"].join('; ');
}

// Where an answer sends the browser next, as an address below `prefix`. Null for an
// address anywhere else.
function locationBelow(location, { target, prefix }) {
  if (typeof location !== 'string' || location === '') return null;
  if (location.startsWith('/') && !location.startsWith('//')) return `${prefix}${location}`;
  if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(location)) {
    try {
      const url = new URL(location, target);
      return url.origin === target.origin ? `${prefix}${url.pathname}${url.search}${url.hash}` : null;
    } catch {
      return null;
    }
  }
  return location;
}

// The headers of the window's answer as the browser gets them.
// prefix: what the browser has in front of the window's paths (/desk), or '' when the
//         request was not made below it.
export function answerHeaders(headers, { target, prefix }) {
  const out = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (DROPPED.includes(name) || name === 'x-frame-options' || name === 'content-security-policy' || name === 'location') continue;
    out[name] = value;
  }
  // The page shows the window in a frame, and nobody else may.
  out['x-frame-options'] = 'SAMEORIGIN';
  const policy = headers?.['content-security-policy'];
  out['content-security-policy'] = framedBySelf(Array.isArray(policy) ? policy.join('; ') : (policy ?? ''));
  const location = locationBelow(headers?.location, { target, prefix });
  if (location !== null) out.location = location;
  return out;
}

const refusal = (status, reason) => `HTTP/1.1 ${status} ${status === 502 ? 'Bad Gateway' : 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\nX-Warifuri-Desk: ${reason}\r\n\r\n`;

// target:     the URL of the window (deskConfig().vnc).
// ownerAuth, viewerAuth: `user:password` of the two KasmVNC users.
// holder:     async, who holds the controls right now ('none', 'secretary' or 'owner').
// report:     told in a few words why something was not passed on (for a log; never a
//             header, an address or a password).
// Returns { http, upgrade, reachable, sync, close }.
export function createDeskRelay({ target, ownerAuth, viewerAuth, holder, report = () => {} }) {
  const port = Number(target.port || 80);
  const host = target.hostname.replace(/^\[|\]$/g, '');
  const authFor = (role) => (role === 'owner' ? ownerAuth : viewerAuth);
  // The WebSockets that are open: { role, close }.
  const open = new Set();
  let watch = null;
  let probe = { until: 0, promise: null };

  const role = async () => roleOf(await holder());
  const fail = (res, status, reason) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    return res.end(JSON.stringify({ error: "Couldn't open the desk.", reason }));
  };

  // One plain request. path: what the window is asked for (with what is after the `?`);
  // prefix: see answerHeaders. Resolves when the answer has been sent on, never rejects.
  function http(req, res, path, { prefix = '' } = {}) {
    return new Promise((done) => {
      // Once: what comes after the answer was sent on, or after the browser left, is nothing to tell.
      let ended = false;
      const end = (status, reason) => {
        if (ended) return;
        ended = true;
        if (status !== undefined) {
          report(`desk: ${reason}`);
          fail(res, status, reason);
        }
        done();
      };
      role().then((as) => {
        let up;
        try {
          up = httpRequest({ host, port, method: 'GET', path, headers: requestHeaders(req.headers, { target, auth: authFor(as) }), agent: false, timeout: ANSWER_TIMEOUT_MS });
        } catch {
          return end(400, 'path');
        }
        up.on('timeout', () => up.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
        up.on('error', (err) => end(502, err?.code === 'ETIMEDOUT' ? 'timeout' : 'unreachable'));
        up.on('response', (answer) => {
          // The window did not take the password of the settings. Its question for one is
          // not passed on: the browser would ask the owner.
          if (answer.statusCode === 401 || answer.statusCode === 407) {
            answer.resume();
            return end(502, 'auth');
          }
          res.writeHead(answer.statusCode, answerHeaders(answer.headers, { target, prefix }));
          answer.pipe(res);
          answer.on('error', () => res.destroy());
          res.on('close', () => {
            answer.destroy();
            end();
          });
          return undefined;
        });
        res.on('close', () => {
          end();
          up.destroy();
        });
        return up.end();
      }, () => end(500, 'state'));
    });
  }

  // Closes the WebSockets that were opened as another user than the one of right now.
  async function sync() {
    if (open.size === 0) return;
    let now;
    try {
      now = await role();
    } catch {
      // Who holds the controls cannot be told: nothing stays open on a guess.
      now = null;
    }
    for (const relay of [...open]) if (relay.role !== now) relay.close();
  }

  function watching() {
    if (open.size > 0 && watch === null) {
      watch = setInterval(() => sync().catch(() => {}), WATCH_MS);
      watch.unref();
    } else if (open.size === 0 && watch !== null) {
      clearInterval(watch);
      watch = null;
    }
  }

  // The handshake of a WebSocket: asked of the window as it came, and when the window
  // agrees, the two sockets are joined. Nothing of what travels over them is read here.
  // Resolves to the status the browser got (101 when it is open), never rejects.
  function upgrade(req, socket, head, path) {
    return new Promise((done) => {
      let ended = false;
      const end = (status, reason) => {
        if (ended) return;
        ended = true;
        if (reason !== undefined) {
          report(`desk: upgrade: ${reason}`);
          if (!socket.destroyed) socket.end(refusal(status, reason));
        }
        done(status);
      };
      socket.on('error', () => socket.destroy());
      role().then((as) => {
        let up;
        try {
          up = httpRequest({ host, port, method: 'GET', path, headers: requestHeaders(req.headers, { target, auth: authFor(as), upgrade: true }), agent: false, timeout: ANSWER_TIMEOUT_MS });
        } catch {
          return end(400, 'path');
        }
        up.on('timeout', () => up.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
        up.on('error', (err) => end(502, err?.code === 'ETIMEDOUT' ? 'timeout' : 'unreachable'));
        up.on('response', (answer) => {
          answer.resume();
          end(502, answer.statusCode === 401 || answer.statusCode === 407 ? 'auth' : 'refused');
        });
        up.on('upgrade', (answer, far, farHead) => {
          far.setTimeout(0);
          if (socket.destroyed) {
            far.destroy();
            return end(499);
          }
          const lines = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade'];
          for (const name of HANDSHAKE) if (typeof answer.headers[name] === 'string') lines.push(`${name}: ${answer.headers[name]}`);
          socket.write(`${lines.join('\r\n')}\r\n\r\n`);
          if (farHead?.length) socket.write(farHead);
          if (head?.length) far.write(head);
          const relay = {
            role: as,
            close() {
              socket.destroy();
              far.destroy();
            },
          };
          const gone = () => {
            relay.close();
            if (open.delete(relay)) watching();
          };
          far.on('error', gone);
          far.on('close', gone);
          socket.on('close', gone);
          socket.setTimeout(0);
          socket.setNoDelay(true);
          far.setNoDelay(true);
          // When one side has said all it had to say, the other gets the rest of it and is
          // hung up on as well: neither is left waiting for a side that is gone.
          far.pipe(socket, { end: false });
          socket.pipe(far, { end: false });
          far.on('end', () => socket.end());
          socket.on('end', () => far.end());
          far.on('finish', gone);
          socket.on('finish', gone);
          open.add(relay);
          watching();
          // Who holds the controls may have changed while the window was being asked.
          sync().catch(() => {});
          return end(101);
        });
        socket.on('close', () => {
          end(499);
          up.destroy();
        });
        return up.end();
      }, () => end(500, 'state'));
    });
  }

  // Whether the window's port takes a connection at all (the ssh forward is up). Nothing
  // is sent to it. Asked at most every few seconds, however often the page asks.
  function reachable() {
    const now = Date.now();
    if (probe.promise !== null && probe.until > now) return probe.promise;
    const promise = new Promise((done) => {
      const tried = connect({ host, port });
      const answer = (yes) => {
        tried.destroy();
        done(yes);
      };
      tried.setTimeout(PROBE_TIMEOUT_MS, () => answer(false));
      tried.on('connect', () => answer(true));
      tried.on('error', () => answer(false));
    });
    probe = { until: now + PROBE_TTL_MS, promise };
    return promise;
  }

  // Closes every WebSocket (when the server stops).
  function close() {
    for (const relay of [...open]) relay.close();
  }

  return { http, upgrade, reachable, sync, close, get open() { return open.size; } };
}
