// The Web screens: カレンダー, タスク, サーバー, 秘書 and 設定, for the person to read the ledger in a
// browser. The pages are static files in src/web/ (no build step), fed by read-only JSON under
// /web/api/. The writes are the person's profile (name, bio, colour), kept in the settings
// table, and the conversation with the secretary on 秘書: a message (with files), an answer to
// a question, a thread started from a message and read. Each is recorded. The secretary's
// reply being written comes as Server-Sent Events from /web/api/secretary/stream: only its
// words and the kinds of its steps, never what the tools were given or returned.
//
// Who may look:
// - Open: when the server listens only on this machine (a loopback host), no public URL is
//   set and no proxy is trusted, a request from this machine needs no login. "From this
//   machine" means a loopback socket, no forwarding headers, and a Host header naming
//   localhost, 127.0.0.1 or [::1] (so a page elsewhere cannot rebind its name to us).
// - Login: otherwise, a browser needs a session cookie. `warifuri serve` prints a one-time
//   login URL at startup (a random token, single use, 15 minutes). The token rides after the
//   # so that it never reaches a proxy or a server log: the page posts it back, and that sets an
//   HttpOnly, SameSite=Strict cookie (Secure over https). When the GitHub login is on, the
//   login page offers it too, for the one person allowed (oauth.mjs). A session lasts 30 days
//   and is kept (as a hash) in the data directory, so a restart of the server does not end it.
// - Public: /about (what warifuri is) and /privacy (the privacy policy) need no login: Google's
//   OAuth consent screen links to them. They are static pages, with the same guard.
// Device keys and OAuth tokens are never taken here, as cookies or otherwise. No response
// carries a key, a token or a hash of one.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { CLOSED_STATES } from '../ledger/rules.mjs';
import { LedgerError, SECRETARY_THREAD, AGENT_THREAD, ATTACHMENTS_MAX, activityKind, PREP_RATINGS } from '../ledger/ledger.mjs';
import { PROPOSAL_ANSWERS, MESSAGE_MAX, ANSWER_MAX, AUTONOMY_KINDS, AUTONOMY_LEVELS } from '../ledger/rules.mjs';
import { paths as secretaryPaths } from '../secretary/secretary.mjs';
import { listBackups } from '../ledger/backup.mjs';
import { calendarSvg } from '../calendar/image.mjs';
import { readSettings, writeSettings, weekBands } from '../ledger/settings.mjs';
import { readNetwork } from '../ledger/network.mjs';
import { fetchDetail } from '../monitor/detail.mjs';
import { localMachine, secretaryJobs } from '../monitor/local.mjs';
import { profileDir, profileName, readContext, readProfileDefaults, profileFolders, PROFILES_DIR } from '../knowledge/profiles.mjs';
import { rateLimit } from './limit.mjs';
import { cleanClientName } from './oauth.mjs';
import { createCameraRelay, cameraView } from './camera-relay.mjs';
import { upstreamPath, isWindowApi } from '../desk/relay.mjs';
import { createScreens, SCREENS } from '../desk/screens.mjs';

// Pictures a sent message shows in its bubble; other files show only their name.
// How long the numbers of the home lab's monitoring are kept before asking again.
const HOMELAB_TTL_MS = 2_000;
const PREVIEW_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ASSETS_DIR = path.join(HERE, '..', 'web');
const PACKAGE = path.join(HERE, '..', '..', 'package.json');

// The open checks decided on the Web screens only (関所): an answer of a task's conversation before
// it goes to an AI outside, and a task from outside before it may be started.
const GATES = ['origin', 'outside'];
export const PAGES = ['calendar', 'tasks', 'checks', 'server', 'secretary', 'knowledge', 'settings'];
export const LOGIN_MS = 15 * 60 * 1000;
export const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
// The file in the data directory that keeps the Web screens' sessions across restarts.
export const SESSIONS_FILE = 'web-sessions.json';
const MAX_LOGINS = 10;
const MAX_SESSIONS = 100;
const RECENT_DONE_MS = 7 * 24 * 60 * 60 * 1000;
// How many lines of 記録の要点 each task carries to the Web screen.
export const TASK_LOG_MAX = 8;
const MAX_RANGE_MS = 42 * 24 * 60 * 60 * 1000;
// How many messages of the conversation (and of a thread) the 秘書 screen shows.
const SECRETARY_MESSAGES = 150;
// A file sent with a message, at most; and how often the event stream says it is alive.
export const UPLOAD_MAX = 5 * 1024 * 1024;
const PING_MS = 25_000;

// The profile's colours to choose from, and its limits.
export const PROFILE_COLORS = ['#8cc4ea', '#8fd3b2', '#a9a3ec', '#e7a9d8', '#f1c47e', '#c9ced6'];
export const NAME_MAX = 40;
export const BIO_MAX = 400;

// Colours of the profiles' dots when profile.yaml gives none: a few common names, and a
// neutral one for the rest. A profile picks its own with `color: "#rrggbb"` in profile.yaml.
const DEFAULT_PROFILE_COLORS = { 研究: '#a9a3ec', サークル: '#8fd3b2', 就活: '#f1c47e', 個人開発: '#e7a9d8' };
export const NEUTRAL_COLOR = '#c9ced6';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const FORWARD_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip'];

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const random = () => randomBytes(32).toString('base64url');

// Is this host one that only this machine can reach?
export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  const h = host.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(h) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

const loopbackAddress = (a) => typeof a === 'string' && (a === '::1' || /^(::ffff:)?127\./.test(a));

// The host name of a Host header, without the port.
function hostName(header) {
  if (typeof header !== 'string' || header === '') return '';
  if (header.startsWith('[')) return header.slice(0, header.indexOf(']') + 1);
  return header.replace(/:\d+$/, '');
}

const readVersion = () => {
  try {
    return JSON.parse(fs.readFileSync(PACKAGE, 'utf8')).version ?? null;
  } catch {
    return null;
  }
};

// The OS of the server's machine, as people call it: macOS 26 rather than Darwin 25.
function osName() {
  const release = os.release();
  if (process.platform === 'darwin') {
    const major = Number(release.split('.')[0]);
    return major >= 25 ? `macOS ${major + 1}` : major >= 20 ? `macOS ${major - 9}` : `macOS (Darwin ${release})`;
  }
  if (process.platform === 'linux') {
    try {
      const m = /^PRETTY_NAME="?([^"\n]*)"?$/m.exec(fs.readFileSync('/etc/os-release', 'utf8'));
      if (m) return m[1];
    } catch {
      // Not every Linux has /etc/os-release.
    }
    return `Linux ${release}`;
  }
  if (typeof os.version === 'function' && os.version()) return os.version();
  return `${os.type()} ${release}`;
}

// The server's machine, for the dialog the bottom-left card opens.
export function machineInfo() {
  const cpus = os.cpus();
  const kind = { darwin: 'mac', win32: 'windows', linux: 'linux' }[process.platform] ?? 'other';
  return {
    name: os.hostname(),
    kind,
    chip: cpus[0]?.model?.trim() || os.arch(),
    cores: cpus.length,
    memory_gb: Math.round(os.totalmem() / 1024 ** 3),
    os: osName(),
  };
}

// The colour of each profile named: profile.yaml's `color`, a default, or the neutral one.
export function profileColors(home, names) {
  const out = {};
  for (const name of names) {
    if (typeof name !== 'string' || name === '' || name in out) continue;
    let color;
    if (home) {
      try {
        const text = fs.readFileSync(path.join(profileDir(home, name), 'profile.yaml'), 'utf8');
        color = /^color:\s*["']?(#[0-9a-fA-F]{6})["']?\s*(#.*)?$/m.exec(text)?.[1]?.toLowerCase();
      } catch {
        // No profile.yaml, or a name that cannot be a folder: use the default.
      }
    }
    out[name] = color ?? DEFAULT_PROFILE_COLORS[name] ?? NEUTRAL_COLOR;
  }
  return out;
}

// The newest backup in <home>/backups (warifuri backup --dir), as an ISO time, or null.
function lastBackup(home) {
  if (!home) return null;
  const dir = path.join(home, 'backups');
  try {
    const [newest] = listBackups(dir);
    return newest ? fs.statSync(path.join(dir, newest)).mtime.toISOString() : null;
  } catch {
    return null;
  }
}

// Checks a profile write: { values } or { problems }.
export function checkProfile(body) {
  const problems = [];
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { problems: ['送る形は JSON のオブジェクトです'] };
  const unknown = Object.keys(body).filter((k) => !['name', 'bio', 'color'].includes(k));
  if (unknown.length) problems.push(`${unknown.join('、')} は書けません`);
  const name = typeof body.name === 'string' ? body.name.trim() : null;
  if (name === null || name === '') problems.push('名前を書きます');
  else if ([...name].length > NAME_MAX) problems.push(`名前は ${NAME_MAX} 文字までです`);
  // eslint-disable-next-line no-control-regex
  else if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(name)) problems.push('名前には改行や制御文字を入れられません');
  const bio = body.bio === undefined || body.bio === null ? '' : typeof body.bio === 'string' ? body.bio.replace(/\r\n?/g, '\n').trim() : null;
  if (bio === null) problems.push('自己紹介は文字列です');
  else if ([...bio].length > BIO_MAX) problems.push(`自己紹介は ${BIO_MAX} 文字までです`);
  // eslint-disable-next-line no-control-regex
  else if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(bio)) problems.push('自己紹介には制御文字を入れられません');
  const color = typeof body.color === 'string' ? body.color.toLowerCase() : null;
  if (!PROFILE_COLORS.includes(color)) problems.push(`色は ${PROFILE_COLORS.join('、')} のどれかです`);
  if (problems.length) return { problems };
  return { values: { name, bio, color } };
}

// Sessions and one-time login tokens. Only hashes are kept. With file, the sessions are also
// kept there (hash and expiry, readable by the owner only), so that a restart of the server
// does not log the browser out; login tokens stay in memory.
function sessionStore(now, file = null) {
  const logins = new Map();
  const sessions = new Map();
  if (file) {
    try {
      for (const [k, exp] of Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))) {
        if (/^[0-9a-f]{64}$/.test(k) && Number.isFinite(exp)) sessions.set(k, exp);
      }
    } catch {
      // No file yet, or one that cannot be read: start with no sessions.
    }
  }
  const save = () => {
    if (!file) return;
    try {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      // The data directory cannot be written: the sessions last until the server stops.
    }
  };
  const sweep = (map) => {
    const t = now();
    for (const [k, exp] of map) if (exp <= t) map.delete(k);
  };
  const cap = (map, max) => {
    while (map.size > max) map.delete(map.keys().next().value);
  };
  return {
    issueLogin() {
      sweep(logins);
      const token = random();
      logins.set(sha256(token), now() + LOGIN_MS);
      cap(logins, MAX_LOGINS);
      return token;
    },
    // Uses a login token up: true once, while it has not expired.
    takeLogin(token) {
      if (typeof token !== 'string' || token === '' || token.length > 200) return false;
      const key = sha256(token);
      const exp = logins.get(key);
      logins.delete(key);
      return exp !== undefined && exp > now();
    },
    newSession() {
      sweep(sessions);
      const id = random();
      sessions.set(sha256(id), now() + SESSION_MS);
      cap(sessions, MAX_SESSIONS);
      save();
      return id;
    },
    validSession(id) {
      if (typeof id !== 'string' || id === '' || id.length > 200) return false;
      const exp = sessions.get(sha256(id));
      return exp !== undefined && exp > now();
    },
  };
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

// The pages' policy. With cameras, the pages may also frame this origin: カメラ shows the
// relayed live views (camera-relay.mjs), which come from here.
export function pageCsp(frames = false) {
  return "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; " +
    `font-src 'self'; ${frames ? "frame-src 'self'; " : ''}base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
}
const PAGE_CSP = pageCsp();

function guard(res, csp = PAGE_CSP) {
  res.set({
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
  });
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// A small page of its own (login done, login needed), with the app's stylesheet.
function notice(res, status, title, text, link) {
  guard(res);
  const cls = link?.button ? ' class="wf-button"' : '';
  const a = link ? `<p><a href="${escapeHtml(link.href)}"${cls}>${escapeHtml(link.text)}</a></p>` : '';
  const refresh = link?.refresh ? `<meta http-equiv="refresh" content="0;url=${escapeHtml(link.href)}">` : '';
  res
    .status(status)
    .type('html')
    .send(
      `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${refresh}` +
        `<title>warifuri · ${escapeHtml(title)}</title><link rel="stylesheet" href="/web/app.css"><script src="/web/theme.js"></script></head>` +
        `<body class="wf-notice"><main><h1>${escapeHtml(title)}</h1>${text ? `<p>${escapeHtml(text)}</p>` : ''}${a}</main></body></html>`,
    );
}

export const REPOSITORY_URL = 'https://github.com/asterisk3157/warifuri';
// A mark of the files of the screens, another one after an update.
function buildOf(dir) {
  const hash = createHash('sha256');
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  for (const f of files.map((x) => path.join(x.parentPath, x.name)).sort()) hash.update(f).update(fs.readFileSync(f));
  return hash.digest('hex').slice(0, 12);
}

// The page of the Mac's screen, whose parts the Linux screen uses too.
const SCREEN_DIR = fileURLToPath(new URL('../client/mac-screen/', import.meta.url));
export const PUBLIC_PAGES = ['/about', '/privacy'];
// Where the work machine's window (デスク) is passed on.
export const DESK_PREFIX = '/web/desk';

// How the operator is reached on /privacy: a link for a URL or a mail address, else the text.
function contactHtml(contact) {
  const c = typeof contact === 'string' ? contact.trim() : '';
  if (!c) return 'このサーバーの運営者';
  if (/^https?:\/\//i.test(c)) return `<a href="${escapeHtml(c)}">${escapeHtml(c)}</a>`;
  if (/^[^\s@]+@[^\s@]+$/.test(c)) return `<a href="mailto:${escapeHtml(c)}">${escapeHtml(c)}</a>`;
  return escapeHtml(c);
}

// The pages anyone may read. body: HTML written here (only the contact comes from settings).
function publicPage(res, title, body) {
  guard(res);
  res
    .type('html')
    .send(
      '<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
        `<title>warifuri · ${escapeHtml(title)}</title><link rel="stylesheet" href="/web/app.css"><script src="/web/theme.js"></script></head>` +
        `<body class="wf-notice wf-doc"><main>${body}</main></body></html>`,
    );
}

export function aboutHtml() {
  return '<h1>warifuri</h1>' +
    '<p>warifuri は、AI エージェントと働く人のための、タスクと予定の秘書です。タスクと目標を1つの台帳にまとめ、Google カレンダーの予定と空いている時間から、作業の時間割を組みます。</p>' +
    '<p>warifuri は、使う人が自分のサーバーに置いて動かします。このサーバーも、運営者が自分で使うために動かしているものです。</p>' +
    `<p><a href="${REPOSITORY_URL}">GitHub のリポジトリ</a></p>` +
    '<p><a href="/privacy">プライバシーポリシー</a></p>';
}

export function privacyHtml(contact) {
  return '<h1>プライバシーポリシー</h1>' +
    '<p>このサーバーの warifuri は、運営者が自分だけで使うために、自分のサーバーで動かしています。ほかの人に向けたサービスではありません。</p>' +
    '<p>Google の OAuth クライアントは運営者本人のもので、運営者本人の Google アカウントのカレンダーを読むためだけに使います。ほかの人のアカウントでのログインには使いません。</p>' +
    '<h2>Google カレンダーから読むもの</h2>' +
    '<ul><li>読むのは、Google カレンダーの予定だけです。Google に求める許可も、カレンダーを読む許可だけです。</li>' +
    '<li>読んだ予定は、時間割を組むために、このサーバーのデータベースに写しを持ちます。</li></ul>' +
    '<h2>データの扱い</h2>' +
    '<ul><li>読んだ予定を、第三者に渡しません。</li>' +
    '<li>Google の許可のトークンは、このサーバーの <code>secrets.env</code> に置き、外に出しません。</li></ul>' +
    '<h2>許可の取り消し</h2>' +
    '<ul><li>Google アカウントの「サードパーティのアクセス」から warifuri を外すと、以後カレンダーを読めなくなります。</li>' +
    '<li>サーバーの <code>secrets.env</code> から <code>WARIFURI_GOOGLE_REFRESH_TOKEN</code> の行を消すと、サーバーもトークンを持たなくなります。</li></ul>' +
    '<h2>問い合わせ先</h2>' +
    `<p>${contactHtml(contact)}</p>` +
    '<p><a href="/about">warifuri について</a></p>';
}

// The router of the Web screens. ledger: the open ledger. home: the data directory (profile
// colours, backups), or null. host: the address the server listens on. publicUrl: the
// public URL, or null. trustProxy: express's trust proxy value, when one is set. githubUser:
// the GitHub login of the person, when the GitHub login is on. limit: the rate limit per
// address. githubLogin: whether the login page offers GitHub (the router of oauth.mjs then
// calls finishLogin). operatorContact: how to reach the operator, for /privacy, or null. cameras: the cameras (cameras.mjs) for カメラ, or none. cameraAuth: their login (user:password), or null. chat: the conversation runner (src/secretary/chat.mjs), or null when the
// secretary is off. outside: the secretary's work in code, when an AI outside holds the role, or null. now: the clock (ms). Returns { router, mode, issueLogin, finishLogin, upgrade, closeUpgrades }
// (upgrade: the server's 'upgrade' listener, for the cameras' WebSockets).
export function createWeb({
  ledger,
  home = null,
  host = '127.0.0.1',
  publicUrl = null,
  trustProxy,
  githubUser = null,
  githubLogin = false,
  operatorContact = null,
  chat = null,
  secretaryDevice = null,
  outside = null,
  serverDevices = [],
  monitor = null,
  cameras = [],
  cameraAuth = null,
  desk = null,
  screens = createScreens(),
  limit = { max: 600, windowMs: 60_000 },
  now = Date.now,
  startedAt = now(),
  assetsDir = ASSETS_DIR,
}) {
  // The devices of the server machine itself (the secretary, other programs there): not shown
  // among the machines that use the server.
  const hidden = new Set([secretaryDevice, ...serverDevices].filter(Boolean));
  const roleOf = (name) => (name === secretaryDevice ? 'secretary' : serverDevices.includes(name) ? 'server' : 'device');
  const mode = isLoopbackHost(host) && !publicUrl && trustProxy === undefined ? 'open' : 'login';
  const secure = typeof publicUrl === 'string' && publicUrl.startsWith('https://');
  const cookieName = secure ? '__Host-warifuri_web' : 'warifuri_web';
  const store = sessionStore(now, home ? path.join(home, SESSIONS_FILE) : null);
  const version = readVersion();
  const publicOrigin = publicUrl ? new URL(publicUrl).origin : null;

  // A request from this machine, in the open mode: loopback socket, nothing forwarded, and a
  // Host that names this machine.
  const fromThisMachine = (req) =>
    loopbackAddress(req.socket.remoteAddress) &&
    FORWARD_HEADERS.every((h) => req.headers[h] === undefined) &&
    isLoopbackHost(hostName(req.headers.host));

  const allowed = (req) => (mode === 'open' && fromThisMachine(req)) || store.validSession(readCookie(req, cookieName));

  const origin = (req) => publicOrigin ?? `${req.protocol}://${req.get('host')}`;

  const router = express.Router();
  const limited = rateLimit(limit);
  router.use('/web', limited);

  // A write from a browser: JSON from this origin only. A form from elsewhere cannot send
  // application/json, and a script elsewhere is stopped by the Origin check.
  const fromOwnPage = (req) => {
    const site = req.headers['sec-fetch-site'];
    const from = req.headers.origin;
    const own = new Set([origin(req), `${req.protocol}://${req.get('host')}`]);
    return !((site !== undefined && site !== 'same-origin') || typeof from !== 'string' || !own.has(from));
  };
  // A file from a browser: from this origin only, as raw bytes.
  const sameOriginUpload = (req, res, next) => {
    if (!fromOwnPage(req)) {
      res.status(403).json({ error: 'cross-origin request refused' });
      return;
    }
    next();
  };
  const sameOrigin = (req, res, next) => {
    if (!fromOwnPage(req)) {
      res.status(403).json({ error: 'cross-origin request refused' });
      return;
    }
    if (!req.is('application/json')) {
      res.status(415).json({ error: 'send application/json' });
      return;
    }
    next();
  };
  const smallJson = express.json({ limit: '8kb', strict: true });
  // A message may be MESSAGE_MAX characters of three bytes each.
  const messageJson = express.json({ limit: '32kb', strict: true });
  // The settings of the 秘書 of the knowledge screen: up to 50 rules of 200 characters, and the places and the week.
  const rulesJson = express.json({ limit: '96kb', strict: true });

  // The one-time login. The page reads the token after the #, posts it here and goes on to the
  // calendar, so that the next request is same-site and the Strict cookie goes.
  router.get('/web/login', (req, res) => {
    guard(res);
    res
      .type('html')
      .send(
        '<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
          '<title>warifuri · ログイン</title><link rel="stylesheet" href="/web/app.css"><script src="/web/theme.js"></script><script src="/web/login.js" defer></script></head>' +
          '<body class="wf-notice"><main><h1 id="title">ログインしています</h1><p id="text">少し待ってください。</p>' +
          '<noscript><p>ログインには JavaScript が要ります。</p></noscript></main></body></html>',
      );
  });
  router.post('/web/login', sameOrigin, smallJson, (req, res) => {
    if (!store.takeLogin(typeof req.body?.token === 'string' ? req.body.token : '')) {
      guard(res);
      res.status(403).json({ error: 'login refused' });
      return;
    }
    const id = store.newSession();
    guard(res);
    res.cookie(cookieName, id, { httpOnly: true, sameSite: 'strict', secure, path: '/', maxAge: SESSION_MS });
    res.json({ next: takeNext(req, res) });
  });

  router.get('/', limited, (req, res) => res.redirect(302, '/calendar'));

  // The pages for Google's consent screen: no login, no device key.
  router.get('/about', limited, (req, res) => publicPage(res, 'warifuri について', aboutHtml()));
  router.get('/privacy', limited, (req, res) => publicPage(res, 'プライバシーポリシー', privacyHtml(operatorContact)));

  // Pages: the same shell for each; the script reads the path. カメラ is there only when cameras
  // are set. Every page then may frame this origin, since moving between the tabs does not load
  // a new page: a page opened at カレンダー keeps its policy when the person opens カメラ.
  // デスク likewise, only when its window is set (src/desk), and it frames this origin too.
  const deskWindow = Boolean(desk?.window);
  const cameraCsp = pageCsp(cameras.length > 0 || deskWindow);
  // デスク also shows the screens agents work on (src/desk/screens.mjs): it is there when a window
  // or the Mac's page is set, or once an agent said it works on one.
  const deskScreens = async () => {
    const linux = deskWindow ? desk.use(await desk.read().catch(() => ({ holder: 'none', task: null, last: null }))) : null;
    return Object.entries(SCREENS).flatMap(([id, name]) => {
      const said = screens.use(id);
      const set = id === 'linux' ? deskWindow : screens.canOpen;
      if (!set && !said.working && !said.needs_you && !said.recent) return [];
      const working = said.working || Boolean(id === 'linux' && linux?.working);
      return [{ id, name, ...said, working, recent: !working && !said.needs_you && (said.recent || Boolean(id === 'linux' && linux?.recent)) }];
    });
  };
  const deskPages = ['desk', ...Object.keys(SCREENS).map((id) => `desk/${id}`)];
  // Where a login goes on to: the page that asked for it, kept in a short cookie. Only the pages
  // served here are ever written there or taken from it.
  const pageNames = [...PAGES, ...(cameras.length ? ['camera'] : []), ...(desk?.logins ? ['logins'] : []), ...deskPages];
  const nextCookie = `${cookieName}_next`;
  const nextOptions = { httpOnly: true, sameSite: 'lax', secure, path: '/' };
  const takeNext = (req, res) => {
    const kept = req ? readCookie(req, nextCookie) : '';
    if (kept) res.clearCookie(nextCookie, nextOptions);
    return `/${pageNames.find((p) => encodeURIComponent(p) === kept) ?? 'calendar'}`;
  };
  for (const p of pageNames) {
    router.get(`/${p}`, limited, async (req, res, next) => {
      if (deskPages.includes(p) && !deskWindow && !desk?.logins && !(await deskScreens()).length) return next();
      if (!allowed(req)) {
        // A link on another site: the browser leaves the Strict cookie out, though the person may
        // be logged in. Opened once more (and only once) from a page of our own, it goes along.
        if (req.headers['sec-fetch-site'] === 'cross-site' && !('again' in req.query)) {
          notice(res, 200, '開いています', '', { href: `/${p}?again`, text: '開く', refresh: true });
          return;
        }
        res.cookie(nextCookie, p, { ...nextOptions, maxAge: LOGIN_MS });
        if (githubLogin) notice(res, 401, 'warifuri へようこそ', '', { href: '/web/login/github', text: 'GitHub でログイン', button: true });
        else notice(res, 401, 'warifuri へようこそ', 'warifuri serve が起動したときに表示した、ログインの URL を開いてください。');
        return;
      }
      guard(res, cameraCsp);
      // What /about says goes along, so that the menu is right from the first drawing on (which
      // items there are depends on it). Only here, behind the login; /web/app.html has none.
      const html = fs.readFileSync(path.join(assetsDir, 'app.html'), 'utf8');
      const about = await aboutOf(req).catch(() => null);
      const data = about ? `<script type="application/json" id="wf-about">${JSON.stringify(about).replace(/</g, '\\u003c')}</script>\n` : '';
      res.type('html').send(html.replace('</head>', () => `${data}</head>`));
    });
  }

  // The Linux screen while the person works it: the Mac's page (src/client/mac-screen) with this
  // server's window in it. Its parts are the Mac's own files, public like the rest of /web.
  if (desk?.relay) {
    router.get('/desk/linux/open', limited, (req, res) => {
      if (!allowed(req)) return res.redirect('/desk/linux');
      guard(res, cameraCsp);
      return res.type('html').send(fs.readFileSync(path.join(assetsDir, 'linux.html'), 'utf8'));
    });
  }
  for (const name of ['page.css', 'hands.js', 'touch.js']) {
    router.get(`/web/screen/${name}`, (req, res) => {
      res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-cache' });
      res.sendFile(name, { root: SCREEN_DIR, cacheControl: false });
    });
  }

  // The cameras' live views, relayed (camera-relay.mjs), with the login.
  const relay = createCameraRelay({ cameras, auth: cameraAuth, allowed, publicOrigin });
  if (cameras.length) router.use('/web/camera', relay.handle);

  // デスクの画面: what is below /web/desk/ is asked of the work machine's window (KasmVNC) with
  // the prefix taken off (src/desk/relay.mjs), with the login, as the user that may write only
  // while the person holds the controls. Its own API (/api/...) is not passed on. A request
  // another site made the browser send is not passed on either (Sec-Fetch-Site).
  const ownSite = (req, typed) => {
    const site = req.headers['sec-fetch-site'];
    return site === undefined || site === 'same-origin' || (typed && site === 'none');
  };
  const deskRefuse = (res, status, error) => {
    guard(res);
    res.status(status).json({ error });
  };
  if (desk?.relay) {
    router.use(DESK_PREFIX, (req, res) => {
      if (!allowed(req)) return deskRefuse(res, 401, 'login required');
      if (req.method !== 'GET' && req.method !== 'HEAD') return deskRefuse(res, 405, 'method not allowed');
      if (!ownSite(req, true)) return deskRefuse(res, 403, 'cross-site request refused');
      const raw = req.originalUrl;
      // The window's page asks for its files by relative paths: those need the slash.
      if (raw === DESK_PREFIX || raw.startsWith(`${DESK_PREFIX}?`)) {
        res.set('Cache-Control', 'no-store').redirect(308, `${DESK_PREFIX}/${raw.slice(DESK_PREFIX.length)}`);
        return undefined;
      }
      const up = upstreamPath(raw, DESK_PREFIX);
      if (up === null) return deskRefuse(res, 400, 'bad path');
      if (isWindowApi(up)) return deskRefuse(res, 404, 'not found');
      return desk.relay.http(req, res, up, { prefix: DESK_PREFIX });
    });
  }
  // The WebSocket of the window: below /web/desk/, with the login, from a page of this server.
  const deskUpgrade = (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const deny = (status, words) => socket.end(`HTTP/1.1 ${status} ${words}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    const up = upstreamPath(String(req.url), DESK_PREFIX);
    if (up === null || isWindowApi(up) || req.method !== 'GET' || String(req.headers.upgrade).toLowerCase() !== 'websocket') return deny(404, 'Not Found');
    if (!allowed(req)) return deny(401, 'Unauthorized');
    const from = req.headers.origin;
    const host = req.headers.host;
    const own = typeof from === 'string' && (from === publicOrigin || (typeof host === 'string' && (from === `http://${host}` || from === `https://${host}`)));
    if (!own) return deny(403, 'Forbidden');
    return desk.relay.upgrade(req, socket, head, up);
  };
  const upgrade = (req, socket, head) => {
    if (desk?.relay && String(req.url).startsWith(`${DESK_PREFIX}/`)) return deskUpgrade(req, socket, head);
    return relay.upgrade(req, socket, head);
  };

  // The scripts and stylesheet: public code, served to anyone.
  router.use(
    '/web',
    (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      // private: a cache in front (Cloudflare) that keeps the file would also tell the browser to
      // use its own copy for hours, and a phone would show the old screens after an update.
      res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-cache' });
      return next();
    },
    express.static(assetsDir, { index: false, dotfiles: 'ignore', redirect: false }),
  );

  const api = express.Router();
  api.use((req, res, next) => {
    guard(res);
    if (!allowed(req)) {
      res.status(401).json({ error: 'login required' });
      return;
    }
    next();
  });

  const nowIso = () => new Date(now()).toISOString();
  const serverLabel = publicUrl ? 'サーバー' : 'ローカルホスト';
  const mcpUrl = (req) => `${origin(req)}/mcp`;

  // The machines whose screen can be opened here or is worked on, and whether each is in use: a
  // phone gives デスク a tab only then.
  // Read every few seconds by an open page, so it is only this.
  api.get('/screens', async (req, res, next) => {
    try {
      return res.json({ screens: await deskScreens(), logins: loginsWaiting() });
    } catch (err) {
      return next(err);
    }
  });

  const loginsWaiting = () => (desk?.logins ? desk.logins.waiting() : null);
  const build = buildOf(assetsDir);
  const aboutOf = async (req) => ({
    // Which screens these are: a page open since before an update loads itself again (app.js).
    build,
    now: nowIso(), mode, place: publicUrl ? 'server' : 'local', label: serverLabel, url: origin(req), mcp_url: mcpUrl(req), machine: machineInfo(),
    // For the badge on 秘書: what the secretary said or asked that the person has not seen.
    secretary_unread: ledger.secretaryUnread(),
    // For the badge on 確認: what an AI finished and the person has not looked at.
    checks_open: ledger.checkCounts().open,
    // The AI outside that is the secretary, or null: the screens then send the person to it, and
    // 確認 is in the menu only while something there can be decided nowhere else.
    secretary_outside: outside?.device ?? null,
    gates_open: ledger.listChecks().filter((c) => GATES.includes(c.kind)).length,
    // Whether カメラ is in the menu.
    cameras: cameras.length > 0,
    // Whether デスク is in the menu (its window is set).
    desk: deskWindow,
    // How many errands wait for a login to be allowed, or null: no logins are set.
    logins: loginsWaiting(),
    screens: await deskScreens(),
  });
  api.get('/about', async (req, res) => res.json(await aboutOf(req)));

  // デスク as its page draws it: each screen, and with the Mac whether its picture can be opened
  // and is open (its address only then), with Linux who holds the controls (or null: no window).
  api.get('/desk/screens', async (req, res, next) => {
    try {
      const [list, linux] = await Promise.all([deskScreens(), desk?.relay ? desk.read().then(deskAnswer) : null]);
      return res.json({ screens: list, mac: screens.mac(), linux, logins: loginsWaiting() });
    } catch (err) {
      return next(err);
    }
  });
  // The person's wish to see the Mac, from this login only: open for a while, or closed.
  api.post('/desk/mac', sameOrigin, smallJson, (req, res) => {
    const action = req.body?.action;
    if (action !== 'open' && action !== 'close') return res.status(400).json({ error: 'action must be open or close' });
    return res.json(action === 'open' ? screens.open() : screens.close());
  });
  // 終わった: the person did what an agent asked for on a screen; the agent that waits hears of it.
  // On Linux the controls the person took go back first, so that it can go on at once.
  api.post('/desk/finish', sameOrigin, smallJson, async (req, res, next) => {
    const screen = req.body?.screen;
    if (!Object.hasOwn(SCREENS, screen ?? '')) return res.status(400).json({ error: 'screen must be mac or linux' });
    try {
      if (screen === 'linux' && desk?.relay && (await desk.read()).holder === 'owner') {
        await desk.give();
        await desk.relay.sync();
      }
      return res.json({ finished: screens.finish(screen) });
    } catch (err) {
      return next(err);
    }
  });

  // デスク: who holds the work machine's controls (none, secretary, owner), the errand a worker
  // is on, how the last one ended, and whether the window can be reached at all.
  const deskAnswer = async (state) => {
    const available = await desk.relay.reachable();
    return { available, ...(available ? {} : { reason: 'unreachable' }), ...desk.view(state) };
  };
  api.get('/desk', async (req, res, next) => {
    if (!desk?.relay) return res.status(404).json({ error: 'no desk' });
    try {
      return res.json(await deskAnswer(await desk.read()));
    } catch (err) {
      return next(err);
    }
  });
  // The person takes the controls ({ action: 'take' }: a worker that is running stops) or gives
  // them back ('return'). A window that is open was opened as the user of before: it is closed,
  // and the page opens it again.
  api.post('/desk/control', sameOrigin, smallJson, async (req, res, next) => {
    if (!desk?.relay) return res.status(404).json({ error: 'no desk' });
    const action = req.body?.action;
    if (action !== 'take' && action !== 'return') return res.status(400).json({ error: 'action must be take or return' });
    try {
      const state = await (action === 'take' ? desk.take() : desk.give());
      await desk.relay.sync();
      return res.json(await deskAnswer(state));
    } catch (err) {
      return next(err);
    }
  });

  // ログイン: what the errands may sign in to, and the person's answer to one that asks. The
  // answer is a signature of their passkey, which the gate on the work machine checks (logins.mjs).
  if (desk?.logins) {
    api.get('/logins', async (req, res, next) => {
      try {
        return res.json(await desk.logins.view(typeof req.query.id === 'string' ? req.query.id : null));
      } catch (err) {
        return next(err);
      }
    });
    api.post('/logins/allow', sameOrigin, smallJson, (req, res, next) => desk.logins.allow(req.body).then((r) => res.json(r), next));
    api.post('/logins/deny', sameOrigin, smallJson, (req, res, next) => desk.logins.deny(req.body?.id).then((r) => res.json(r), next));
  }

  // カメラ: each camera's name and the address of its relayed live view on this server.
  api.get('/cameras', (req, res) => {
    if (!cameras.length) {
      res.status(404).json({ error: 'no cameras' });
      return;
    }
    res.json({ cameras: cameras.map((c, n) => ({ name: c.name, stream: cameraView(n, c) })) });
  });

  // ナレッジ: the profiles (those with a folder, those named by places and goals, and those with
  // people), and for one profile its people (from the ledger, each in full with that profile's
  // items and facts), knowledge, inbox, the old people.md while it is there, and the names in
  // knowledge/ and procedures/, or one of those files with ?name=. It only reads; changes go
  // through the agents' tools.
  const profileNames = () => {
    const names = new Set();
    if (home) {
      try {
        for (const d of fs.readdirSync(path.join(home, PROFILES_DIR), { withFileTypes: true })) if (d.isDirectory() && !d.name.startsWith('.')) names.add(profileName(d.name));
      } catch {
        // No profiles folder yet.
      }
    }
    for (const p of ledger.listPlaces()) if (p.profile) names.add(p.profile);
    for (const p of Object.keys(ledger.people.counts())) names.add(p);
    return [...names].sort();
  };
  const lines = (f) => (f?.text ? f.text.split('\n').filter((l) => l.trim().startsWith('- ')).length : 0);
  api.get('/knowledge', (req, res) => {
    const peopleCounts = ledger.people.counts();
    const profiles = profileNames().map((name) => {
      let c = null;
      try {
        c = home ? readContext(home, name) : null;
      } catch {
        c = null;
      }
      return {
        name, people: peopleCounts[name] ?? 0, knowledge: lines(c?.knowledge), inbox: lines(c?.inbox),
        files: (c?.files?.knowledge?.length ?? 0) + (c?.files?.procedures?.length ?? 0),
        topics: c?.files?.knowledge?.length ?? 0, procedures: c?.files?.procedures?.length ?? 0,
      };
    });
    res.json({ now: nowIso(), profiles, colors: profileColors(home, profiles.map((p) => p.name)) });
  });
  api.get('/knowledge/:profile', (req, res) => {
    if (!home) return res.status(404).json({ error: 'no profiles folder' });
    const name = req.params.profile;
    if (!profileNames().includes(name)) return res.status(404).json({ error: 'not found' });
    try {
      if (typeof req.query.name === 'string') return res.json(readContext(home, name, { name: req.query.name }));
      const c = readContext(home, name);
      const scope = { profile: name };
      const listed = ledger.people.list(scope);
      const people = { people: listed.people.map((p) => ledger.people.get(p.id, scope)), more: listed.more, unassigned: listed.unassigned };
      return res.json({ profile: name, people, people_md: c.people_md, knowledge: c.knowledge, inbox: c.inbox, files: c.files, more: c.more });
    } catch (err) {
      if (err instanceof LedgerError) return res.status(404).json({ error: 'not found', problems: err.problems });
      throw err;
    }
  });

  const bookingOut = (b) => ({
    id: b.id, title: b.title, kind: b.kind, starts_at: b.starts_at, ends_at: b.ends_at, note: b.note, location: b.location ?? null, organizer: b.organizer ?? null,
    task: b.task, habit: b.habit, goal: b.goal, profile: b.profile,
    // In the person's Google Calendar: taken in from it, or written out to it.
    in_google: typeof b.source === 'string' && b.source.startsWith('google-calendar'),
  });

  api.get('/calendar', (req, res) => {
    const from = typeof req.query.from === 'string' ? req.query.from : undefined;
    const to = typeof req.query.to === 'string' ? req.query.to : undefined;
    let out;
    try {
      out = ledger.schedule({ from, to });
    } catch (err) {
      if (err instanceof LedgerError) return res.status(400).json({ error: 'bad range', problems: err.problems });
      throw err;
    }
    if (Date.parse(out.to) - Date.parse(out.from) > MAX_RANGE_MS) return res.status(400).json({ error: 'bad range', problems: ['期間は42日までです'] });
    const bookings = out.bookings.map(bookingOut);
    const week = weekBands(readSettings(ledger).week.slots, Date.parse(out.from), Date.parse(out.to));
    const names = [...bookings.map((b) => b.profile), ...week.map((w) => w.profile)];
    return res.json({ now: nowIso(), from: out.from, to: out.to, bookings, week, profiles: profileColors(home, names) });
  });

  // The open tasks with their holds, and for each task the ones before it.
  function openWork() {
    const board = ledger.board({ includeClosed: true });
    const closed = (s) => CLOSED_STATES.includes(s);
    const all = new Map();
    for (const g of board.goals) for (const t of g.tasks) all.set(t.id, t);
    for (const t of board.unassigned) all.set(t.id, t);
    const before = new Map();
    for (const e of ledger.blocks()) {
      if (!before.has(e.after_id)) before.set(e.after_id, []);
      before.get(e.after_id).push(e.before_id);
    }
    return { board, all, before, closed };
  }

  // 記録の要点: what moved on a task (made, started, let go, waited, closed, 下調べ...), newest
  // first, at most TASK_LOG_MAX; who did it, and the line that came with it (next, result,
  // reason, what it waits for). A 下調べ's own words are in preps.
  const taskLog = (id) => {
    const out = [];
    for (const r of ledger.records(id)) {
      const kind = activityKind('task', r.action, r.changes);
      if (!kind) continue;
      const after = (f) => r.changes[f]?.after ?? null;
      const note = kind === 'released' ? after('next') : kind === 'done' ? after('result') : kind === 'discarded' ? after('reason')
        : kind === 'waiting' ? after('waiting_for') : null;
      out.push({ kind, at: r.at, by: r.device ?? r.actor, note });
    }
    return out.reverse().slice(0, TASK_LOG_MAX);
  };

  // Where a task is worked on: the device that holds it now, or else the last one that started it
  // (now: false); null when nobody has started it, or on the server's own (hidden) devices.
  const taskDevice = (t) => {
    const name = t.hold?.device
      ?? ledger.records(t.id).filter((r) => activityKind('task', r.action, r.changes) === 'started').at(-1)?.device ?? null;
    return name === null || hidden.has(name) ? null : { name, now: Boolean(t.hold) };
  };

  const taskOut = (t, { all, before, closed }, inList) => {
    const prev = before.get(t.id) ?? [];
    // Tasks before this one that are still open, in this goal or another (順番待ち).
    const open = prev.map((id) => all.get(id) ?? ledger.get(id)).filter((x) => x && !closed(x.state));
    return {
      id: t.id, title: t.title, state: t.state, mode: t.mode, due: t.due, due_provisional: t.due_provisional,
      next: t.next, waiting_on: t.waiting_on, waiting_for: t.waiting_for, defer_until: t.defer_until,
      closed_at: t.closed_at, goal_id: t.goal_id, body: t.body ?? null, done_when: t.done_when ?? null, result: t.result ?? null,
      hold: t.hold ? { device: t.hold.device, place_id: t.hold.place_id, place_name: t.hold.place_name, since: t.hold.since } : null,
      device: taskDevice(t),
      after: prev.filter((id) => inList.has(id)),
      open_before: open.map((x) => ({ id: x.id, title: x.title })),
      blocked: t.state === 'ready' && open.length > 0,
      // 下調べ, newest first (who wrote it, when, the summary, artifacts and what is unknown).
      // rating: what someone made of it (useful, duplicate, off), and who (rated_by).
      preps: ledger.preps(t.id).map(({ id, device, actor, summary, artifacts, unknowns, next, created_at, rating, rated_by }) => ({ id, by: device ?? actor, summary, artifacts, unknowns, next, created_at, rating, rated_by })),
      prep_wanted: Boolean(t.prep_wanted_at),
      priority: t.priority ?? null,
      log: taskLog(t.id),
    };
  };

  api.get('/tasks', (req, res) => {
    const work = openWork();
    const t0 = now();
    const goals = work.board.goals
      .filter((g) => !work.closed(g.state))
      .map((g) => {
        const tasks = g.tasks.filter((t) => t.state !== 'discarded');
        const ids = new Set(tasks.map((t) => t.id));
        return {
          id: g.id, title: g.title, outcome: g.outcome, due: g.due, due_provisional: g.due_provisional, state: g.state,
          mode: g.mode, profile: g.profile, tasks: tasks.map((t) => taskOut(t, work, ids)),
        };
      });
    const loose = work.board.unassigned.filter(
      (t) => !work.closed(t.state) || (t.state === 'done' && t.closed_at && t0 - Date.parse(t.closed_at) <= RECENT_DONE_MS),
    );
    const looseIds = new Set(loose.map((t) => t.id));
    const unassigned = loose.map((t) => ({ ...taskOut(t, work, looseIds), profile: t.profile ?? null }));
    const names = [...goals.map((g) => g.profile), ...unassigned.map((t) => t.profile)];
    res.json({ now: nowIso(), goals, unassigned, profiles: profileColors(home, names) });
  });

  // Each device that is not revoked, with the tasks it holds (one per place) and the
  // directory of that place on the device.
  function devicesWithHolds() {
    const { all } = openWork();
    const paths = new Map(ledger.listPlaces().map((p) => [p.id, p]));
    const loggedIn = new Set(ledger.oauth.tokenActivity().filter((a) => a.live).map((a) => a.device));
    return ledger
      .listDevices()
      .filter((d) => d.revoked_at === null && !hidden.has(d.name))
      .map((d) => ({
        name: d.name,
        created_at: d.created_at,
        last_seen_at: d.last_seen_at,
        has_key: d.has_key,
        github_login: loggedIn.has(d.name),
        holds: [...all.values()]
          .filter((t) => t.hold?.device === d.name)
          .map((t) => {
            const place = t.hold.place_id ? paths.get(t.hold.place_id) : null;
            return {
              task_id: t.id, title: t.title, profile: t.profile ?? place?.profile ?? null,
              place_name: place?.name ?? null, path: place?.paths.find((p) => p.device === d.name)?.path ?? null, since: t.hold.since,
            };
          }),
      }));
  }

  // The home lab as the server screen shows it (src/monitor/detail.mjs): the last minute, asked
  // at most every HOMELAB_TTL_MS, whoever looks, and never twice at once.
  let detail = null;
  let detailAt = 0;
  let detailAsk = null;
  api.get('/server/monitor', async (req, res) => {
    if (!monitor?.url) return res.json({ configured: false });
    if (!detail || now() - detailAt > HOMELAB_TTL_MS) {
      detailAsk ??= fetchDetail(monitor.url, { aliases: monitor.aliases ?? {}, step: monitor.step ?? null, now })
        .then((d) => { detail = d; detailAt = now(); })
        .finally(() => { detailAsk = null; });
      await detailAsk;
    }
    return res.json({ configured: true, detail });
  });

  // 構成図: the map of the home network (src/ledger/network.mjs), read only: agents change it with
  // the network tool.
  api.get('/server/network', (req, res) => res.json(readNetwork(ledger)));

  api.get('/server', async (req, res) => {
    const devices = devicesWithHolds();
    const names = devices.flatMap((d) => d.holds.map((h) => h.profile));
    res.json({
      now: nowIso(), version, started_at: new Date(startedAt).toISOString(), uptime_s: Math.max(0, Math.floor((now() - startedAt) / 1000)),
      mcp_url: mcpUrl(req), label: serverLabel, last_backup_at: lastBackup(home), devices, profiles: profileColors(home, names),
      here: localMachine(home), jobs: home && secretaryDevice ? secretaryJobs(home) : [], monitor: Boolean(monitor?.url),
    });
  });

  // 秘書: the conversation, oldest first (the newest at the bottom). The person's and the
  // secretary's messages with what goes with them (the steps of the work, the reply buttons,
  // the scheduled mark, the names of the files), warifuri's notes, and the secretary's
  // questions. Reports and proposals stay in the ledger: the secretary talks about them.
  const messageOut = (m) => {
    if (m.kind === 'ask') {
      return {
        type: 'ask', id: m.id, state: m.state, created_at: m.created_at,
        questions: (m.data?.questions ?? []).map((q) => ({ header: q.header, question: q.question, multiSelect: q.multiSelect, options: q.options.map((o) => ({ label: o.label, description: o.description })) })),
        answers: (m.data?.answers ?? []).map((a) => (a ? { picked: a.picked, other: a.other, at: a.at } : null)),
        ...(m.state === 'withdrawn' ? { withdrawn: { reason: m.data?.withdrawn?.reason ?? null, at: m.data?.withdrawn?.at ?? null } } : {}),
      };
    }
    const d = m.data ?? {};
    return {
      type: 'message', id: m.id, role: m.role, kind: m.kind, body: m.body, created_at: m.created_at,
      steps: (d.steps ?? []).map((x) => ({ kind: x.kind, label: x.label })),
      options: d.options ?? [],
      // The calendar under a reply (show_calendar), as a picture drawn when it is opened.
      calendar: d.calendar ? { image: `/web/api/secretary/calendar/${encodeURIComponent(m.id)}`, from: d.calendar.from, to: d.calendar.to } : null,
      scheduled: d.scheduled ?? null,
      files: (d.attachments ?? []).map((a) => ({
        name: a.name, type: a.type, size: a.size,
        preview: PREVIEW_TYPES.includes(a.type) ? `/web/api/secretary/files/${encodeURIComponent(a.id)}` : null,
      })),
      files_only: d.files_only === true,
      // An agent's request (ask_secretary): who asked and the conditions, shown as a card.
      request: m.role === 'system' && d.request ? {
        from: d.request.from ?? null, text: d.request.text ?? '', minutes: d.request.minutes ?? null, by: d.request.by ?? null,
        prefer: d.request.prefer ?? null, starts_at: d.request.starts_at ?? null, ends_at: d.request.ends_at ?? null,
      } : null,
      // The line that says an agent's request changed the calendar; it opens the agents' pane.
      notice: m.role === 'system' && d.agent_notice ? { thread: d.agent_notice.thread ?? null } : null,
      answer: m.kind === 'answer' ? { ask: d.ask ?? null, index: d.index ?? null, header: d.header ?? null, later: d.later === true, changed: d.changed === true } : null,
    };
  };
  // What the window shows of a thread: not warifuri's calls, the digests or the old proposals.
  const shown = (m) => !['trigger', 'digest', 'proposal'].includes(m.kind);
  const secretaryOut = () => {
    const thread = ledger.getThread(SECRETARY_THREAD.kind);
    const messages = thread ? ledger.listMessages(thread.id, { limit: SECRETARY_MESSAGES }) : [];
    const status = chat ? chat.status() : { on: false, replying: false, waiting: 0 };
    return {
      now: nowIso(), secretary: { on: status.on, replying: status.replying, ...(outside ? { outside: outside.device } : {}) }, thread: thread?.id ?? null,
      items: messages.filter(shown).map(messageOut), threads: ledger.threadCounts(),
    };
  };
  const threadOut = (t) => {
    const parent = ledger.getMessage(t.parent_id);
    return {
      now: nowIso(), secretary: { on: Boolean(chat?.on), replying: Boolean(chat?.replying(t.id)) },
      thread: { id: t.id, title: t.title, parent_id: t.parent_id }, parent: parent ? messageOut(parent) : null,
      items: ledger.listMessages(t.id, { limit: SECRETARY_MESSAGES }).filter(shown).map(messageOut),
    };
  };
  const subThread = (id) => {
    const t = typeof id === 'string' ? ledger.getThread(id) : null;
    return t?.kind === 'sub' ? t : null;
  };
  const refused = (res, err) => {
    if (err instanceof LedgerError) return res.status(400).json({ error: 'refused', problems: err.problems });
    throw err;
  };
  const exact = (body, keys) => body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).every((k) => keys.includes(k));

  api.get('/secretary', (req, res) => res.json(secretaryOut()));

  // 確認待ち: what only the person decides, and what reached no conversation.
  // A question to a task's conversation (origin), as the person reads it: who asked, what, and
  // the answer with what the answering machine noticed in it (flags).
  const askOut = (a) => (a ? {
    id: a.id, kind: a.kind, task_id: a.task_id, asker: a.asker, device: a.device, state: a.state, reason: a.reason, question: a.question, answer: a.answer,
    flags: a.flags, purged: Boolean(a.purged_at), created_at: a.created_at, answered_at: a.answered_at, decided_at: a.decided_at, auto: a.decided_by === 'auto',
    task_title: ledger.get(a.task_id)?.title ?? null,
  } : null);
  const checkOut = (c) => {
    const task = c.task_id ? ledger.get(c.task_id) : null;
    const m = c.kind === 'origin' ? /^warifuri:(o_\S+)$/.exec(c.url ?? '') : null;
    return {
      ...c, task: task ? { id: task.id, title: task.title, state: task.state, unverified: Boolean(task.unverified) } : null,
      ...(m ? { origin: askOut(ledger.origin.get(m[1])) } : {}),
    };
  };
  // When each device's Claude Code sign-in ends, as its answerer last said (warifuri origin).
  const loginsOut = () => Object.values(ledger.getSettings('origin'))
    .map((v) => { try { return JSON.parse(v); } catch { return null; } })
    .filter((v) => v && typeof v.device === 'string' && !Number.isNaN(Date.parse(v.ends)));
  // What only the person decides here (関所): an answer of a task's conversation held before it
  // goes to an AI outside, and a task from outside before it may be started. The rest of the open
  // checks are answered in the conversation that was told of them; here are only those no
  // conversation was told of, and how many are left to the conversations (elsewhere).
  const checksOut = () => {
    const told = ledger.deliveredChecks();
    const open = ledger.listChecks();
    const gates = open.filter((c) => GATES.includes(c.kind));
    // An AI outside that is the secretary tells the person of every other one.
    const untold = outside ? [] : open.filter((c) => !GATES.includes(c.kind) && !told.has(c.id));
    return { now: nowIso(), outside: outside?.device ?? null, gates: gates.map(checkOut), untold: untold.map(checkOut), elsewhere: open.length - gates.length - untold.length };
  };
  const withColors = (out) => ({ ...out, colors: profileColors(home, [...new Set([...out.gates, ...out.untold].map((c) => c.profile).filter(Boolean))]) });
  api.get('/checks', (req, res) => res.json(withColors(checksOut())));
  // The person's answer: { decision: ok | return | unsuited, note?, reason? (unsuited) }.
  api.post('/checks/:id', sameOrigin, smallJson, (req, res) => {
    const b = req.body;
    if (!exact(b, ['decision', 'note', 'reason']) || !['ok', 'return', 'unsuited'].includes(b.decision) || (b.note !== undefined && typeof b.note !== 'string') || (b.reason !== undefined && typeof b.reason !== 'string')) {
      res.status(400).json({ error: 'refused', problems: ['送る形は { "decision": "ok" か "return" か "unsuited", "note": "…", "reason": "…" } です'] });
      return;
    }
    if (!ledger.getCheck(req.params.id)) {
      res.status(404).json({ error: 'not found', problems: [`確認待ち ${req.params.id} はありません`] });
      return;
    }
    try {
      ledger.decideCheck(req.params.id, { decision: b.decision, note: b.note, reason: b.reason }, { actor: 'web', device: null });
      res.json(withColors(checksOut()));
    } catch (err) {
      refused(res, err);
    }
  });

  // エージェントの欄: the agents' requests and the secretary's replies to them.
  api.get('/secretary/agent', (req, res) => {
    const thread = ledger.getThread(AGENT_THREAD.kind);
    res.json({
      now: nowIso(), secretary: { on: Boolean(chat?.on), replying: Boolean(thread && chat?.replying(thread.id)) }, thread: thread?.id ?? null,
      items: thread ? ledger.listMessages(thread.id, { limit: SECRETARY_MESSAGES }).filter(shown).map(messageOut) : [],
    });
  });

  // A message to the secretary: { text, attachments?, thread? }. The reply comes later: the
  // event stream shows it being written, and the screen reads it again.
  api.post('/secretary/messages', sameOrigin, messageJson, (req, res) => {
    const body = req.body;
    const files = body?.attachments;
    if (!exact(body, ['text', 'attachments', 'thread']) || typeof body.text !== 'string'
      || (files !== undefined && (!Array.isArray(files) || files.length > ATTACHMENTS_MAX || files.some((f) => typeof f !== 'string')))
      || (body.thread !== undefined && typeof body.thread !== 'string')) {
      res.status(400).json({ error: 'refused', problems: [`送る形は { "text": "…", "attachments": ["a_…"], "thread": "c_…" } です(${MESSAGE_MAX} 文字まで、ファイルは${ATTACHMENTS_MAX}個まで)`] });
      return;
    }
    if (!chat?.on) {
      res.status(409).json({ error: 'secretary off', problems: ['秘書が止まっているので、送れません'] });
      return;
    }
    if (body.thread !== undefined && !subThread(body.thread)) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    try {
      const m = chat.send(body.text, { actor: 'web', device: null }, { thread: body.thread, attachments: files });
      res.status(202).json({ id: m.id, ...(body.thread ? threadOut(subThread(body.thread)) : secretaryOut()) });
    } catch (err) {
      refused(res, err);
    }
  });

  // The person's answer to a question of the secretary: { index, picked: [labels], other } or
  // { later: true }. Answering a question again changes the answer. It works with the
  // secretary off too; the secretary takes it on its next turn.
  api.post('/secretary/asks/:id', sameOrigin, smallJson, (req, res) => {
    const body = req.body;
    const ok = exact(body, ['index', 'picked', 'other', 'later'])
      && (body.later === undefined || body.later === true)
      && (body.index === undefined || Number.isInteger(body.index))
      && (body.picked === undefined || (Array.isArray(body.picked) && body.picked.every((x) => typeof x === 'string')))
      && (body.other === undefined || typeof body.other === 'string');
    if (!ok) {
      res.status(400).json({ error: 'refused', problems: [`送る形は { "index": 0, "picked": ["…"], "other": "…" } か { "later": true } です(その他は ${ANSWER_MAX} 文字まで)`] });
      return;
    }
    const target = ledger.getMessage(req.params.id);
    if (!target || target.kind !== 'ask') {
      res.status(404).json({ error: 'not found' });
      return;
    }
    try {
      const writer = { actor: 'web', device: null };
      const out = chat ? chat.answer(target.id, body, writer) : ledger.answerAsk(target.id, body, writer);
      const t = ledger.getThread(target.thread_id);
      res.json({ id: out.message.id, ...(t.kind === 'sub' ? threadOut(t) : secretaryOut()) });
    } catch (err) {
      refused(res, err);
    }
  });

  // A thread from a message: { parent }. The one there is, or a new one.
  api.post('/secretary/threads', sameOrigin, smallJson, (req, res) => {
    if (!exact(req.body, ['parent']) || typeof req.body.parent !== 'string') {
      res.status(400).json({ error: 'refused', problems: ['送る形は { "parent": "m_…" } です'] });
      return;
    }
    try {
      const t = ledger.openThread(req.body.parent, { actor: 'web', device: null });
      res.json(threadOut(t));
    } catch (err) {
      refused(res, err);
    }
  });

  api.get('/secretary/threads/:id', (req, res) => {
    const t = subThread(req.params.id);
    if (!t) return res.status(404).json({ error: 'not found' });
    return res.json(threadOut(t));
  });

  // The person has seen the secretary's conversation (the 秘書 screen was open).
  api.post('/secretary/read', sameOrigin, smallJson, (req, res) => {
    const main = ledger.getThread();
    if (main) ledger.markThreadRead(main.id, { actor: 'web', device: null });
    return res.json({ unread: ledger.secretaryUnread() });
  });

  // The person has read the thread (it was open on the screen).
  api.post('/secretary/threads/:id/read', sameOrigin, smallJson, (req, res) => {
    const t = subThread(req.params.id);
    if (!t) return res.status(404).json({ error: 'not found' });
    ledger.markThreadRead(t.id, { actor: 'web', device: null });
    return res.json({ threads: ledger.threadCounts() });
  });

  // A file for a message: the bytes as the body, its type as Content-Type and its name in
  // X-File-Name (URI-encoded), from this origin only, at most UPLOAD_MAX. It is kept owner-only
  // under the data directory and goes with the next message that names it.
  const rawBody = express.raw({ type: () => true, limit: UPLOAD_MAX });
  api.post('/secretary/uploads', sameOriginUpload, rawBody, (req, res) => {
    if (!home) {
      res.status(409).json({ error: 'no data directory', problems: ['このサーバーには、ファイルを置くデータのフォルダがありません'] });
      return;
    }
    let name = '';
    try {
      name = decodeURIComponent(String(req.headers['x-file-name'] ?? '')).normalize('NFC');
    } catch {
      name = '';
    }
    const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (bytes.length === 0) {
      res.status(400).json({ error: 'refused', problems: ['空のファイルは送れません'] });
      return;
    }
    let a;
    try {
      a = ledger.addAttachment({ name, type, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }, { actor: 'web', device: null });
    } catch (err) {
      refused(res, err);
      return;
    }
    const dir = secretaryPaths(home).uploads;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
    const tmp = path.join(dir, `${a.id}.part`);
    fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, path.join(dir, a.id));
    res.status(201).json({ id: a.id, name: a.name, type: a.type, size: a.size });
  });

  // The secretary's replies as they are written, as Server-Sent Events: 'hello' with the
  // replies being written now, then 'live' ({ thread, phase, text, steps, scheduled }) and
  // 'done' ({ thread, message }). A comment every PING_MS keeps the connection open.
  // A picture sent with a message, for its bubble: only pictures, only ones that went with a
  // message, read from the owner-only folder, never as anything the browser could run.
  // The picture of the calendar under a secretary's reply: its days with the bookings as they
  // are now, the changed ones outlined. SVG, drawn by the server; no script runs in it.
  api.get('/secretary/calendar/:id', (req, res) => {
    const m = /^[A-Za-z0-9_-]+$/.test(req.params.id) ? ledger.getMessage(req.params.id) : null;
    const c = m?.data?.calendar;
    if (!c) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    let svg;
    try {
      svg = calendarSvg(ledger, { from: c.from, to: c.to, marks: Array.isArray(c.marks) ? c.marks : [] }, { colorsOf: (names) => profileColors(home, names), now: new Date(now()) });
    } catch (err) {
      if (err instanceof LedgerError) return res.status(404).json({ error: 'not found' });
      throw err;
    }
    res.set({ 'Content-Type': 'image/svg+xml; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", 'Cache-Control': 'no-store' });
    return res.send(svg);
  });

  api.get('/secretary/files/:id', (req, res) => {
    const a = home ? ledger.getAttachment(req.params.id) : null;
    const file = a ? path.join(secretaryPaths(home).uploads, a.id) : null;
    if (!a || !a.message_id || !PREVIEW_TYPES.includes(a.type) || !/^[A-Za-z0-9_-]+$/.test(a.id) || !fs.existsSync(file)) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.set({
      'Content-Type': a.type,
      'Content-Disposition': 'inline',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, max-age=86400',
    });
    res.send(fs.readFileSync(file));
  });

  api.get('/secretary/stream', (req, res) => {
    res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
    res.flushHeaders();
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const liveOut = (e) => ({ thread: e.thread, phase: e.phase, text: e.text, steps: (e.steps ?? []).map((x) => ({ kind: x.kind, label: x.label })), scheduled: e.scheduled ?? null });
    send('hello', { on: Boolean(chat?.on), live: chat ? chat.live().map(liveOut) : [] });
    const off = chat?.subscribe((e) => {
      if (e.type === 'live') send('live', liveOut(e));
      else if (e.type === 'done') send('done', { thread: e.thread, message: e.message ?? null });
    });
    const ping = setInterval(() => res.write(': ping\n\n'), PING_MS);
    ping.unref?.();
    req.on('close', () => {
      off?.();
      clearInterval(ping);
    });
  });

  // The person's answer to an open proposal: { answer: approved | changed | refused, text }.
  // It works with the secretary off too; the secretary carries it out on its next run.
  api.post('/secretary/proposals/:id', sameOrigin, smallJson, (req, res) => {
    const body = req.body;
    const ok = body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).every((k) => ['answer', 'text'].includes(k));
    if (!ok || !PROPOSAL_ANSWERS.includes(body.answer) || (body.text !== undefined && typeof body.text !== 'string')) {
      res.status(400).json({ error: 'refused', problems: [`送る形は { "answer": "${PROPOSAL_ANSWERS.join('|')}", "text": "…" } です(${ANSWER_MAX} 文字まで)`] });
      return;
    }
    const target = ledger.getMessage(req.params.id);
    if (!target || target.kind !== 'proposal') {
      res.status(404).json({ error: 'not found' });
      return;
    }
    try {
      const out = ledger.answerProposal(target.id, { answer: body.answer, said: body.text }, { actor: 'web', device: null });
      res.json({ announce: out.outcome.announce, ...secretaryOut() });
    } catch (err) {
      if (err instanceof LedgerError) return res.status(400).json({ error: 'refused', problems: err.problems });
      throw err;
    }
    return undefined;
  });

  // The 秘書 of the knowledge screen: the life rules, the places, the week's slots, the GitHub owners to take in and the
  // people of every profile (each as get reads it), to read in one go and to change on the spot. The settings go through writeSettings
  // (limits are not here: they are the person's to decide with the secretary); a place keeps
  // any field it has beyond name and note as it was read.
  const rulesOut = () => {
    const { life, places, week, github } = readSettings(ledger);
    const list = ledger.people.list({ all: true });
    return {
      now: nowIso(),
      life: { rules: life.rules },
      places: { places: places.places, travel: places.travel },
      week: { slots: week.slots },
      github: { owners: github.owners, others: github.others },
      profiles: profileNames(),
      people: { count: list.count, more: list.more, people: list.people.map((p) => ledger.people.get(p.id, { all: true })), unassigned: list.unassigned },
      secretary: Boolean(chat?.on), ...(outside ? { outside: outside.device } : {}),
    };
  };
  const WEB = { actor: 'web', device: null };
  api.get('/rules', (req, res) => res.json(rulesOut()));

  // 下調べを頼む印 on a task: { wanted: true | false }.
  api.post('/tasks/:id/prep-wanted', sameOrigin, smallJson, (req, res) => {
    if (!exact(req.body, ['wanted']) || typeof req.body.wanted !== 'boolean') {
      res.status(400).json({ error: 'refused', problems: ['送る形は { "wanted": true か false } です'] });
      return;
    }
    if (ledger.get(req.params.id)?.kind !== 'task') {
      res.status(404).json({ error: 'not found', problems: [`${req.params.id} というタスクはありません`] });
      return;
    }
    try {
      const t = ledger.update(req.params.id, { prep_wanted: req.body.wanted }, WEB);
      res.json({ id: t.id, prep_wanted: t.prep_wanted });
    } catch (err) {
      refused(res, err);
    }
  });
  // How far a kind of the secretary's work is left to it: { level: ask | act_then_tell }. Only while
  // an AI outside is the secretary: it may not widen this itself, so the person does it here.
  api.post('/autonomy/:kind', sameOrigin, smallJson, (req, res) => {
    if (!outside) {
      res.status(409).json({ error: 'refused', problems: ['任せ方は、秘書との会話で変えます'] });
      return;
    }
    if (!exact(req.body, ['level']) || !AUTONOMY_LEVELS.includes(req.body.level)) {
      res.status(400).json({ error: 'refused', problems: ['送る形は { "level": "ask" か "act_then_tell" } です'] });
      return;
    }
    try {
      res.json(ledger.setAutonomyByPerson(req.params.kind, req.body.level, { by_person: true }, WEB));
    } catch (err) {
      refused(res, err);
    }
  });
  // A 下調べ rated by the person: { rating: useful | duplicate | off | null (taken back) }.
  api.post('/preps/:id/rating', sameOrigin, smallJson, (req, res) => {
    const id = /^\d+$/.test(req.params.id) ? Number(req.params.id) : null;
    if (!exact(req.body, ['rating']) || !(req.body.rating === null || PREP_RATINGS.includes(req.body.rating))) {
      res.status(400).json({ error: 'refused', problems: [`送る形は { "rating": ${PREP_RATINGS.join(', ')} か null } です`] });
      return;
    }
    try {
      const p = ledger.ratePrep(id, req.body.rating, {}, WEB);
      res.json({ id: p.id, rating: p.rating, rated_by: p.rated_by });
    } catch (err) {
      refused(res, err);
    }
  });

  // { life?, places?, week?, github? }, each as writeSettings takes it.
  api.post('/rules/settings', sameOrigin, rulesJson, (req, res) => {
    if (!exact(req.body, ['life', 'places', 'week', 'github']) || Object.keys(req.body).length === 0) {
      res.status(400).json({ error: 'refused', problems: ['送る形は { "life": {…}, "places": {…}, "week": {…}, "github": {…} } のうち1つ以上です'] });
      return;
    }
    try {
      writeSettings(ledger, req.body, {}, WEB);
      res.json(rulesOut());
    } catch (err) {
      refused(res, err);
    }
  });

  // A person: { name, profile, affiliation?, role?, aliases? } to add; the same fields (but the
  // profile) to change; and forgetting for good. Memos and items are the agents' to write.
  const PERSON_KEYS = ['name', 'affiliation', 'role', 'aliases'];
  api.post('/people', sameOrigin, smallJson, (req, res) => {
    if (!exact(req.body, [...PERSON_KEYS, 'profile']) || typeof req.body.profile !== 'string') {
      res.status(400).json({ error: 'refused', problems: ['送る形は { "name": "…", "profile": "…", "affiliation": "…", "role": "…" } です'] });
      return;
    }
    const { profile, ...fields } = req.body;
    try {
      ledger.people.create({ ...fields, profiles: [profile] }, { all: true }, WEB);
      res.status(201).json(rulesOut());
    } catch (err) {
      refused(res, err);
    }
  });
  // A value changed on the screen: { field } (a fixed column, or profiles), { item: { label,
  // profile } } or { memo: id }, and value. It is written as the person's words (a guess loses
  // its mark); an empty value removes it.
  api.post('/people/:id/edit', sameOrigin, smallJson, (req, res) => {
    if (!exact(req.body, ['field', 'item', 'memo', 'value']) || typeof req.body?.value !== 'string') {
      res.status(400).json({ error: 'refused', problems: ['送る形は { "field" か "item" か "memo", "value": "…" } です'] });
      return;
    }
    try {
      ledger.people.edit(req.params.id, req.body, { all: true }, WEB);
      res.json(rulesOut());
    } catch (err) {
      refused(res, err);
    }
  });
  // 人について教える: { text, person? }: what the person says about people, one or many
  // (person: the id of the one opened on the screen). The secretary is woken once, outside the
  // conversation, finds each by name and writes it as checked values; said is what it changed,
  // in its words.
  api.post('/people/tell', sameOrigin, smallJson, async (req, res) => {
    const { text, person } = req.body ?? {};
    if (!exact(req.body, ['text', 'person']) || typeof text !== 'string' || (person !== undefined && person !== null && typeof person !== 'string')) {
      res.status(400).json({ error: 'refused', problems: ['送る形は { "text": "…", "person": "開いている人の id" } です'] });
      return;
    }
    if (!chat?.on || typeof chat.tell !== 'function') {
      res.status(409).json({ error: 'secretary off', problems: ['秘書が停止しているため、登録できません'] });
      return;
    }
    try {
      const out = await chat.tell(text, { person: person ?? null });
      res.json({ said: out.text, ...rulesOut() });
    } catch (err) {
      refused(res, err);
    }
  });
  api.post('/people/:id', sameOrigin, smallJson, (req, res) => {
    if (!exact(req.body, PERSON_KEYS)) {
      res.status(400).json({ error: 'refused', problems: ['直せるのは name、affiliation、role、aliases です'] });
      return;
    }
    try {
      ledger.people.update(req.params.id, req.body, { all: true }, WEB);
      res.json(rulesOut());
    } catch (err) {
      refused(res, err);
    }
  });
  api.delete('/people/:id', sameOrigin, smallJson, (req, res) => {
    try {
      ledger.people.forget({ person: req.params.id }, { all: true }, WEB);
      res.json(rulesOut());
    } catch (err) {
      refused(res, err);
    }
  });

  api.get('/settings', (req, res) => {
    const activity = ledger.oauth.tokenActivity();
    const loggedIn = new Set(activity.filter((a) => a.live).map((a) => a.device));
    const names = new Map(ledger.oauth.listClients().map((c) => [c.client_id, cleanClientName(c.client_name) ?? null]));
    const lastActive = ledger.placeActivity();
    const places = ledger.listPlaces().map((p) => ({ id: p.id, name: p.name, profile: p.profile, paths: p.paths, last_active_at: lastActive[p.id] ?? null }));
    const devices = ledger.listDevices().map((d) => ({
      name: d.name,
      role: roleOf(d.name),
      secret: d.has_key ? 'on' : d.revoked_at ? 'revoked' : 'none',
      github_login: loggedIn.has(d.name),
      created_at: d.created_at,
      revoked_at: d.revoked_at,
    }));
    const apps = activity
      .filter((a) => a.live && !hidden.has(a.device))
      .map((a) => ({ client_id: a.client_id, client_name: names.get(a.client_id) ?? null, device: a.device, last_token_at: a.last_at }))
      .sort((a, b) => (a.last_token_at < b.last_token_at ? 1 : -1));
    // The secretary's autonomy, to look at only: it changes in the conversation with the secretary.
    const autonomy = { secretary: Boolean(chat?.on), outside: outside?.device ?? null, ...ledger.listAutonomy() };
    // The person's settings that scheduling reads, to look at only: they change in the conversation with the secretary.
    const { life, places: where, limits, week, onboarding, priorities, defaults } = readSettings(ledger);
    // The profiles (生活の分け方) with whether their goals are led by the person, from their folders and places.
    const profileNames = [...new Set([...(home ? profileFolders(home) : []), ...places.map((p) => p.profile?.normalize('NFC')).filter(Boolean)])].sort();
    const kinds = profileNames.map((name) => ({ name, human_led: home ? readProfileDefaults(home, name).human_led === true : false }));
    const lifeView = {
      life, places: where, limits, week, priorities, onboarding, profiles: kinds,
      defaults: { life: defaults.life, places: defaults.places, limits: defaults.limits, week: defaults.week, priorities: defaults.priorities },
    };
    const weekProfiles = week.slots.map((x) => x.profile).filter(Boolean);
    const priorityProfiles = priorities.profiles.flat();
    res.json({ now: nowIso(), places, devices, apps, autonomy, life: lifeView, profiles: profileColors(home, [...profileNames, ...weekProfiles, ...priorityProfiles]), logins: loginsOut() });
  });

  const profileOut = () => {
    const s = ledger.getSettings('profile');
    return { name: s.name ?? null, bio: s.bio ?? '', color: PROFILE_COLORS.includes(s.color) ? s.color : PROFILE_COLORS[0], github: githubUser };
  };

  api.get('/profile', (req, res) => res.json(profileOut()));

  // The person's profile.
  api.post('/profile', sameOrigin, smallJson, (req, res) => {
    const checked = checkProfile(req.body);
    if (checked.problems) {
      res.status(400).json({ error: 'refused', problems: checked.problems });
      return;
    }
    ledger.setSettings('profile', checked.values, { actor: 'web', device: null });
    res.json(profileOut());
  });

  api.use((req, res) => res.status(404).json({ error: 'not found' }));
  // A body that is not JSON, or too long, is the caller's mistake; nothing else is echoed.
  api.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
      res.status(err.status).json({ error: err.type === 'entity.too.large' ? 'too large' : 'bad json' });
      return;
    }
    next(err);
  });
  router.use('/web/api', api);

  // Starts a session after the GitHub login, and moves on (takeNext) with a page of its
  // own, so that the next request is same-site and the Strict cookie goes.
  const finishLogin = (res, req = null) => {
    const next = takeNext(req, res);
    res.cookie(cookieName, store.newSession(), { httpOnly: true, sameSite: 'strict', secure, path: '/', maxAge: SESSION_MS });
    notice(res, 200, 'ログインしました', '', { href: next, text: '開く', refresh: true });
  };

  const closeUpgrades = () => {
    relay.close();
    desk?.relay?.close();
  };
  return { router, mode, issueLogin: () => store.issueLogin(), finishLogin, upgrade, closeUpgrades };
}
