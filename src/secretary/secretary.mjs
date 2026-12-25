// The secretary plug-in: Claude Code headless (`claude -p`, unmodified, logged in by the
// person on the server machine) woken by `warifuri serve` at set times. warifuri never reads
// or carries that login.
//
//   <home>/secretary/mcp.json        the MCP config claude is given: this server, with the
//                                    device key of `secretary`. Owner-only (600), never printed
//   <home>/secretary/run.lock        the pid of the run going on, so serve and
//                                    `warifuri secretary run` never run two at once
//   <home>/secretary/logs/<job>.log  claude's output of the last run (<job>/<when>.log before it)
//   <home>/secretary/chat/           the working directory of the conversation (chat.mjs), so
//                                    that claude finds its sessions there again after a restart
//   <home>/secretary/mcp-<thread>.json  the same config for a thread started from a message,
//                                    with a header naming the thread (so that ask and
//                                    reply_options land there). Owner-only
//   <home>/secretary/uploads/<id>    the files the person sent with a message. Owner-only
//
// claude may use only warifuri's tools: --allowedTools names the server, the built-in tools
// (shell, files, web) are disallowed, and --strict-mcp-config leaves out the person's other
// MCP servers unless WARIFURI_SECRETARY_CALENDAR_TOOLS names a calendar to allow. The
// account's claude.ai connectors are turned off (ENABLE_CLAUDEAI_MCP_SERVERS=false) unless
// WARIFURI_SECRETARY_CONNECTORS is on. WARIFURI_SECRETARY_TOOLS gives more outside tools, each
// with a scope (read, own, write; a calendar of WARIFURI_SECRETARY_CALENDAR_TOOLS is own); a
// tool given to read has its other tools stopped by a PreToolUse hook (warifuri hook tools)
// in <home>/secretary/settings.json, which claude takes with --settings. That file also sets
// ENABLE_CLAUDEAI_MCP_SERVERS, because the env of the person's own Claude Code settings
// wins over the process environment. The key is only in mcp.json: never on the command line,
// in the environment or in a log.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { openLedger } from '../ledger/ledger.mjs';
import { initHome, decodeText } from '../config.mjs';
import { secretaryConfigured } from '../knowledge/profiles.mjs';
import { findOnPath, setEnvLine, PACKAGE_ROOT, SERVER_NAME, BIN } from '../client/connect.mjs';
import { googleConfig } from '../calendar/google.mjs';
import { JOBS, CHAT_JOBS, parseWhen, parseNight, inNight, localIso, showWhen } from './schedule.mjs';

export const DEVICE = 'secretary';
// The device the secretary writes as: WARIFURI_SECRETARY_DEVICE, or DEVICE.
export const deviceOf = (values) => values?.WARIFURI_SECRETARY_DEVICE || DEVICE;
export const DIR = 'secretary';
export const INSTRUCTIONS_DIR = path.join(PACKAGE_ROOT, 'harness', 'secretary');
// Claude Code names an MCP server's tools mcp__<server>__<tool>; the bare mcp__<server> rule
// allows all of them (the same as mcp__warifuri__*, and understood by older versions too).
export const ALLOWED = `mcp__${SERVER_NAME}`;
// Built-in tools of Claude Code that are refused outright, so the secretary cannot run
// commands, read or write files, or go to the web. Names unknown to a version are ignored.
export const DISALLOWED = [
  'Bash', 'BashOutput', 'KillShell', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'NotebookRead', 'Read', 'Glob',
  'Grep', 'LS', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'TodoWrite', 'Skill', 'SlashCommand',
];
// What claude says when its login is gone: the person has to log in again on the machine.
export const LOGIN_EXPIRED = /Failed to authenticate|OAuth session expired|Please run \/login|Invalid API key|Not logged in/i;
// What the person is told when claude did not start.
export const START_TEXT = '秘書を起動できませんでした。サーバーで warifuri secretary enable を実行してください。';
const LOGIN_TEXT = 'サーバーの Claude のログインが切れています。サーバーで claude を起動し、/login でログインし直してください。';

// Why a run failed, for the person: { reason, text }, or null when it did not fail (or did
// not run). out: what runJob or a turn of the conversation resolved to; said: what claude
// wrote at the end (its log or its result).
export function failureOf(out, said = '') {
  if (!out || out.busy || out.skipped) return null;
  if (out.error) return { reason: 'start', text: START_TEXT };
  if (LOGIN_EXPIRED.test(said)) return { reason: 'login', text: `秘書を起動できませんでした。${LOGIN_TEXT}` };
  if (out.timedOut) return { reason: 'timeout', text: '時間内に終わりませんでした。' };
  if (out.code !== 0 && out.code !== undefined) return { reason: 'exit', text: `途中で止まりました。ログは ${out.logFile ?? 'サーバー'} にあります。` };
  return null;
}

// The end of a log file, where claude says why it stopped.
export function logTail(file, bytes = 4096) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(bytes, size));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export const JOB_TITLES = { nightly: '毎晩の見張りと組み直し', morning: '朝の報告', inbox: '受信箱の整理', weekly: '週の完了確認', sync: 'カレンダーの同期' };

export const paths = (home) => {
  const dir = path.join(home, DIR);
  return {
    dir, mcp: path.join(dir, 'mcp.json'), lock: path.join(dir, 'run.lock'), logs: path.join(dir, 'logs'), chat: path.join(dir, 'chat'),
    uploads: path.join(dir, 'uploads'), threadMcp: (id) => path.join(dir, `mcp-${id}.json`), settings: path.join(dir, 'settings.json'),
  };
};

export const ownerOnlyDir = (dir, platform) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') fs.chmodSync(dir, 0o700);
};

// The URL claude reaches this server at: on this machine, so the loopback address unless
// serve listens on one address only.
export function serverUrl(values) {
  const host = values.WARIFURI_HOST ?? '127.0.0.1';
  const local = ['0.0.0.0', '::', ''].includes(host) ? '127.0.0.1' : host;
  return `http://${local.includes(':') ? `[${local}]` : local}:${values.WARIFURI_PORT ?? '8787'}/mcp`;
}

// The outside tools of WARIFURI_SECRETARY_TOOLS and WARIFURI_SECRETARY_CALENDAR_TOOLS (scope
// own): [{ name, scope }], one per name (the first wins).
export function toolsFrom(values) {
  const out = [];
  const add = (name, scope) => {
    if (name && !out.some((t) => t.name === name)) out.push({ name, scope });
  };
  for (const item of (values.WARIFURI_SECRETARY_TOOLS ?? '').split(',')) {
    const [name, scope] = item.trim().split('=');
    add(name, scope);
  }
  for (const name of (values.WARIFURI_SECRETARY_CALENDAR_TOOLS ?? '').split(',')) add(name.trim(), 'own');
  return out;
}

// The schedule from the settings: { jobs, night, timeoutMs, calendarTools, tools, connectors }.
export function scheduleFrom(values) {
  const jobs = {
    nightly: parseWhen(values.WARIFURI_SECRETARY_NIGHTLY ?? '23:00'),
    morning: parseWhen(values.WARIFURI_SECRETARY_MORNING ?? '07:00'),
    inbox: parseWhen(values.WARIFURI_SECRETARY_INBOX ?? 'sun 23:00'),
    weekly: parseWhen(values.WARIFURI_SECRETARY_WEEKLY ?? 'sun 10:00'),
  };
  const night = parseNight(values.WARIFURI_SECRETARY_NIGHT ?? '23:00-07:00');
  const calendarTools = (values.WARIFURI_SECRETARY_CALENDAR_TOOLS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  // The calendar sync runs only when a calendar is given to the secretary.
  const tools = toolsFrom(values);
  jobs.sync = tools.some((t) => /calendar/i.test(t.name)) ? parseWhen(values.WARIFURI_SECRETARY_SYNC ?? 'every 60m') : { off: true };
  return {
    jobs,
    night,
    timeoutMs: Number(values.WARIFURI_SECRETARY_TIMEOUT ?? '20') * 60_000,
    calendarTools,
    tools,
    connectors: values.WARIFURI_SECRETARY_CONNECTORS === 'on',
    // warifuri reads Google Calendar by itself (the calendar watch), so the secretary need not.
    watch: Boolean(googleConfig(values)),
  };
}

export const describeSchedule = (s) =>
  `${JOBS.map((j) => `${j} ${showWhen(s.jobs[j])}`).join(', ')} (night ${fmtNight(s.night)})`;
export const fmtNight = (n) => {
  const t = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return `${t(n.start)}-${t(n.end)}`;
};

// The key in mcp.json, or null.
export function readSecretaryKey(home) {
  try {
    const json = JSON.parse(decodeText(fs.readFileSync(paths(home).mcp)).text);
    const auth = json?.mcpServers?.[SERVER_NAME]?.headers?.Authorization ?? '';
    const m = /^Bearer (wf_[A-Za-z0-9_-]+)$/.exec(auth);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

// The header that tells the server which thread a run of the secretary is in.
export const THREAD_HEADER = 'X-Warifuri-Thread';

// Writes mcp.json (owner-only) for this server and key; with thread, mcp-<thread>.json, whose
// requests also name that thread.
export function writeMcpConfig(home, { url, key, platform = process.platform, thread = null }) {
  const p = paths(home);
  ownerOnlyDir(p.dir, platform);
  const headers = { Authorization: `Bearer ${key}`, ...(thread ? { [THREAD_HEADER]: thread } : {}) };
  const json = { mcpServers: { [SERVER_NAME]: { type: 'http', url, headers } } };
  const text = `${JSON.stringify(json, null, 2)}\n`;
  const file = thread ? p.threadMcp(thread) : p.mcp;
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  if (platform !== 'win32') fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return file;
}

function setSetting(cfg, name, value) {
  const file = cfg.files.settings;
  if (!fs.existsSync(file)) initHome(cfg.home);
  const text = decodeText(fs.readFileSync(file)).text;
  const next = setEnvLine(text, name, value);
  if (next !== text) fs.writeFileSync(file, next);
  return file;
}

// `warifuri secretary enable`: { lines, problems }. Nothing is written when claude is missing.
export function enable(cfg, ctx = {}) {
  const env = ctx.env ?? process.env;
  const platform = ctx.platform ?? process.platform;
  const lines = [];
  const claude = findOnPath('claude', env, platform);
  if (!claude) {
    return {
      lines,
      problems: [
        'claude (Claude Code) is not on PATH on this machine, so the secretary cannot run here. Install Claude Code on the server machine, log in once, and run warifuri secretary enable again. Nothing was scheduled.',
      ],
    };
  }
  const values = cfg.values;
  const name = deviceOf(values);
  const url = serverUrl(values);
  let key = readSecretaryKey(cfg.home);
  let ledger;
  try {
    fs.mkdirSync(cfg.home, { recursive: true, mode: 0o700 });
    ledger = openLedger(values.WARIFURI_DB);
    if (key && ledger.deviceForKey(key)?.name === name) {
      lines.push(`kept the key of device ${name}`);
    } else {
      // A device of that name with a live key that is not ours may be in use elsewhere (another
      // secretary, a machine): never revoke it from here.
      const device = ledger.listDevices().find((d) => d.name === name);
      if (device?.has_key && device.revoked_at === null) {
        return {
          lines,
          problems: [
            `デバイス ${name} には、もう使えるシークレットがあります。ほかで使っているかもしれないので、取り消しません。` +
              `秘書には別の名前を WARIFURI_SECRETARY_DEVICE に書くか、使っていないと確かめてから warifuri key revoke ${name} で取り消してください`,
          ],
        };
      }
      key = ledger.issueKey(name, { actor: 'cli' }).key;
      lines.push(`issued a key for device ${name}`);
    }
  } catch (err) {
    return { lines, problems: [`cannot issue the secretary's key: ${err.problems ? err.problems.join('; ') : err.message}`] };
  } finally {
    ledger?.close();
  }
  const file = writeMcpConfig(cfg.home, { url, key, platform });
  lines.push(`wrote the secretary's MCP config to ${file} (readable only by you; it holds the key)`);
  lines.push(`wrote WARIFURI_SECRETARY=on in ${setSetting(cfg, 'WARIFURI_SECRETARY', 'on')}`);
  const plugins = setSecretaryPlugin(cfg.home, true);
  if (plugins) lines.push(`wrote the secretary in ${plugins}, so agents' notes go to the inbox`);
  if (env.WARIFURI_SECRETARY && env.WARIFURI_SECRETARY !== 'on') lines.push(`note: WARIFURI_SECRETARY=${env.WARIFURI_SECRETARY} in the environment wins over the file`);
  lines.push(`schedule: ${describeSchedule(scheduleFrom(values))}`);
  lines.push(
    '',
    'Do these yourself on this machine:',
    `  1. Log in to Claude Code once: run ${claude} and log in. The secretary runs as you; warifuri never reads that login.`,
    '  2. Restart warifuri serve, so that it starts the schedule.',
    '  3. To try a job now, with warifuri serve running: warifuri secretary run morning',
  );
  return { lines, problems: [] };
}

// The secretary's line in <home>/plugins.yaml, which turns agents' notes to the inbox (原則22):
// added by enable, taken out by disable. Other lines stay. Returns the file when it changed.
const SECRETARY_LINE = /^\s*(-\s*)?(name:\s*)?["']?secretary["']?\s*:?\s*(#.*)?$/;
export function setSecretaryPlugin(home, on) {
  const file = path.join(home, 'plugins.yaml');
  let text = '';
  try {
    text = decodeText(fs.readFileSync(file)).text;
  } catch {
    text = '';
  }
  if (on === secretaryConfigured(home)) return null;
  const next = on
    ? `${text}${text && !text.endsWith('\n') ? '\n' : ''}${text ? '' : '# 入れるプラグイン\n'}- secretary\n`
    : text.split('\n').filter((l) => !SECRETARY_LINE.test(l)).join('\n');
  fs.writeFileSync(file, next);
  return file;
}

// The role held by an AI outside (WARIFURI_SECRETARY=outside): { device }, { problem } when the
// device cannot hold it, or null in any other mode. The device must be there already, be live
// (a key or a GitHub login) and have no scope: the secretary decides over every profile, so a
// device some of them are kept from cannot be it.
export function outsideRole(cfg, ledger) {
  if (cfg.values.WARIFURI_SECRETARY !== 'outside') return null;
  const name = cfg.values.WARIFURI_SECRETARY_OUTSIDE_DEVICE;
  if (!name) return { problem: 'WARIFURI_SECRETARY_OUTSIDE_DEVICE is not set' };
  const device = ledger.listDevices().find((d) => d.name === name);
  if (!device) return { problem: `there is no device ${name}; connect the AI outside first` };
  if (device.revoked_at !== null) return { problem: `device ${name} is revoked` };
  if (ledger.deviceScope(name)) return { problem: `device ${name} has a scope, so it cannot hold the secretary's role` };
  return { device: name };
}

// `warifuri secretary outside <device>`: gives the role to an AI outside. The secretary's own key,
// its settings and its conversation stay as they are, so that `secretary enable` takes the role
// back. Nothing is written when the device cannot hold it.
export function giveOutside(cfg, device) {
  let ledger;
  try {
    ledger = openLedger(cfg.values.WARIFURI_DB);
    const role = outsideRole({ values: { ...cfg.values, WARIFURI_SECRETARY: 'outside', WARIFURI_SECRETARY_OUTSIDE_DEVICE: device } }, ledger);
    if (role.problem) return { lines: [], problems: [`${role.problem}. Nothing was changed.`] };
  } catch (err) {
    return { lines: [], problems: [err.message] };
  } finally {
    ledger?.close();
  }
  const lines = [
    `wrote WARIFURI_SECRETARY_OUTSIDE_DEVICE=${device} in ${setSetting(cfg, 'WARIFURI_SECRETARY_OUTSIDE_DEVICE', device)}`,
    `wrote WARIFURI_SECRETARY=outside in ${setSetting(cfg, 'WARIFURI_SECRETARY', 'outside')}`,
  ];
  // Agents' notes keep going to the inbox: the one with the role sorts them.
  const plugins = setSecretaryPlugin(cfg.home, true);
  if (plugins) lines.push(`wrote the secretary in ${plugins}, so agents' notes go to the inbox`);
  lines.push('The key of the secretary here was not touched. Restart warifuri serve. To take the role back: warifuri secretary enable');
  return { lines, problems: [] };
}

// `warifuri secretary disable`: the schedule off, and the secretary's key revoked.
export function disable(cfg) {
  const lines = [`wrote WARIFURI_SECRETARY=off in ${setSetting(cfg, 'WARIFURI_SECRETARY', 'off')}`];
  const plugins = setSecretaryPlugin(cfg.home, false);
  if (plugins) lines.push(`took the secretary out of ${plugins}; agents' notes go straight to the knowledge again`);
  if (fs.existsSync(cfg.values.WARIFURI_DB)) {
    let ledger;
    try {
      ledger = openLedger(cfg.values.WARIFURI_DB);
      const name = deviceOf(cfg.values);
      const device = ledger.listDevices().find((d) => d.name === name);
      if (device?.has_key) {
        ledger.revokeKey(name, { actor: 'cli' });
        lines.push(`revoked the key of device ${name}; warifuri secretary enable issues a new one`);
      }
    } finally {
      ledger?.close();
    }
  }
  lines.push('Restart warifuri serve, so that it stops the schedule.');
  return { lines, problems: [] };
}

// The language of every word the person sees. The tools' descriptions and answers are in
// English (they are shared with the agents), and a long prompt puts the rule of chat.md far
// from where claude starts writing, so after a tool call or a bare answer to a question claude
// slipped into English. The rule goes into the system prompt of every run
// (--append-system-prompt) and at both ends of every prompt.
export const LANGUAGE_RULE =
  '返事はいつも日本語で書きます。ツールの説明、ツールの答え、資料が英語でも、本人に見える言葉(途中の様子、返事、質問、返事の候補、報告、案)は日本語にします。本人が別の言葉を使うように頼んだときだけ、その言葉にします。';
export const languageLines = () => ['', '# 返事の言葉', '', LANGUAGE_RULE];

// The lines that open every prompt: the language, the work, the time, the night and the calendar.
export function factLines(title, name, { now, schedule }) {
  const calendar = schedule.calendarTools.length
    ? `カレンダーの MCP として ${schedule.calendarTools.map((t) => `\`${t}\``).join('、')} を使えます。`
    : schedule.connectors
      ? 'claude.ai のコネクタが有効です。カレンダーのコネクタがあれば、カレンダーとして使えます。'
      : 'カレンダーの MCP はつながっていません。カレンダーの手順は飛ばします。';
  const scopes = { read: '読むだけ', own: '読む、warifuri が作ったものだけ書く', write: '読む、書く(外に出すときは毎回本人に聞く)' };
  const tools = (schedule.tools ?? []).map((t) => `\`${t.name}\`(${scopes[t.scope]})`);
  return [
    '# この実行について',
    '',
    `- ${LANGUAGE_RULE}`,
    `- 仕事: ${title}(\`${name}\`)`,
    `- いまの日時: ${localIso(now)}(サーバーの機械の時刻)`,
    `- 夜の時間帯: ${fmtNight(schedule.night).replace('-', '〜')}`,
    `- ${calendar}`,
    ...(schedule.watch
      ? ['- カレンダーの予定は、warifuri が Google カレンダーから自分で取り込んでいます(変更は数分以内に入ります)。手引きの中の、カレンダーを読んで写し(固定の予定)を入れる、直す、消す手順は飛ばし、予定は `schedule` で読みます。カレンダーに書く手順と、本人に頼まれた予定を直す手順は、手引きのとおりに行います。']
      : []),
    ...(tools.length ? [`- 使える外の道具: ${tools.join('、')}。この範囲の外のことはしません。`] : []),
    ...(tools.length || schedule.connectors
      ? ['- 外の道具は、起きた直後はまだ読み込み中で、ツールの一覧に出ていないことがあります。見えないときは ToolSearch で探してから使い、探しても見つからないときだけ、つながっていないとみなします。']
      : []),
  ];
}

export const readInstructions = (name, instructionsDir = INSTRUCTIONS_DIR) => fs.readFileSync(path.join(instructionsDir, name), 'utf8').trim();

// The prompt: the facts of this run, the common rules, the job's instructions.
export function buildPrompt(job, { now = new Date(), schedule, instructionsDir = INSTRUCTIONS_DIR } = {}) {
  const head = factLines(JOB_TITLES[job], job, { now, schedule }).join('\n');
  return `${head}\n\n${readInstructions('common.md', instructionsDir)}\n\n${readInstructions(`${job}.md`, instructionsDir)}\n${languageLines().join('\n')}\n`;
}

// The command line of one run. The key is not in it: claude reads it from mcp.json.
// settingsFile: the file of writeClaudeSettings, or null.
export function claudeArgs({ mcpFile, schedule, settingsFile = null }) {
  const tools = schedule.tools ?? schedule.calendarTools.map((name) => ({ name, scope: 'own' }));
  const allowed = [ALLOWED, ...tools.map((t) => t.name)];
  return [
    '-p',
    '--mcp-config', mcpFile,
    ...(tools.length ? [] : ['--strict-mcp-config']),
    '--allowedTools', allowed.join(','),
    '--disallowedTools', DISALLOWED.join(','),
    '--append-system-prompt', LANGUAGE_RULE,
    ...(settingsFile ? ['--settings', settingsFile] : []),
  ];
}

// The Claude Code settings of a run, when it needs any: the connectors' switch (the env of
// the person's own settings would win over the process environment) and the hook that keeps
// the tools given to read to their reads. Owner-only. Returns the file, or null when nothing
// is to be set (a file left from before is then not given to claude).
export function writeClaudeSettings(home, schedule, { platform = process.platform, node = process.execPath, bin = BIN } = {}) {
  const p = paths(home);
  const reads = (schedule.tools ?? []).filter((t) => t.scope === 'read').map((t) => t.name);
  if (!schedule.connectors && !reads.length) return null;
  const json = { env: { ENABLE_CLAUDEAI_MCP_SERVERS: schedule.connectors ? 'true' : 'false' } };
  if (reads.length) {
    const command = [`"${node}"`, `"${bin}"`, 'hook', 'tools', ...reads].join(' ');
    json.hooks = { PreToolUse: [{ matcher: 'mcp__.*', hooks: [{ type: 'command', command, timeout: 10 }] }] };
  }
  ownerOnlyDir(p.dir, platform);
  const tmp = `${p.settings}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(json, null, 2)}\n`, { mode: 0o600 });
  if (platform !== 'win32') fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, p.settings);
  return p.settings;
}

// The environment of claude: the server's, without warifuri's own settings and secrets, and
// with the claude.ai connectors off unless the person turned them on.
export function claudeEnv(env, schedule) {
  const out = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('WARIFURI_')));
  if (!schedule.connectors) out.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
  return out;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Takes the run lock; false when a live process holds it.
function lock(file) {
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const pid = Number(fs.readFileSync(file, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) return false;
      fs.unlinkSync(file);
    }
  }
  return false;
}

// How many runs before the last one are kept, for each job.
export const LOG_KEEP = 30;

// The log file of this run. The runs before it are kept as <job>/<when it ended>.log, the
// last LOG_KEEP of them, so a reply from yesterday can still be looked into.
export function openLog(dir, job, platform) {
  ownerOnlyDir(dir, platform);
  const file = path.join(dir, `${job}.log`);
  if (fs.existsSync(file)) {
    const old = path.join(dir, job);
    ownerOnlyDir(old, platform);
    const at = fs.statSync(file).mtime.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    fs.renameSync(file, path.join(old, `${at}.log`));
    const kept = fs.readdirSync(old).filter((n) => n.endsWith('.log')).sort();
    for (const n of kept.slice(0, Math.max(0, kept.length - LOG_KEEP))) fs.unlinkSync(path.join(old, n));
  }
  const fd = fs.openSync(file, 'w', 0o600);
  if (platform !== 'win32') fs.chmodSync(file, 0o600);
  return { file, fd };
}

// Starts claude. A .cmd or .bat on Windows (npm's shim) needs the shell, with quoted arguments.
export function defaultSpawn(file, args, options) {
  if (options.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    const q = (a) => `"${String(a).replace(/"/g, '""')}"`;
    return spawn(q(file), args.map(q), { ...options, shell: true });
  }
  return spawn(file, args, options);
}

export function kill(child, platform) {
  if (platform === 'win32' && child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  else child.kill('SIGTERM');
}

// Runs one job: resolves to { code, signal, timedOut, logFile } or { busy } or { error }.
// ctx: { env, platform, now, spawn, signal, timeoutMs, instructionsDir } (tests stand in here).
export async function runJob(job, cfg, ctx = {}) {
  if (!JOBS.includes(job)) return { error: `no job ${job} (${JOBS.join(', ')})` };
  // The morning and the weekly check are calls into the conversation (chat.mjs), not runs of their own.
  if (CHAT_JOBS.includes(job)) return { error: `${job} runs in the conversation; warifuri serve sends it there` };
  const env = ctx.env ?? process.env;
  const platform = ctx.platform ?? process.platform;
  const schedule = scheduleFrom(cfg.values);
  // The sync is quiet work, but each run is a run of claude: not in the night when the clock
  // starts it (warifuri secretary run sync still runs it).
  if (job === 'sync' && ctx.scheduled && !schedule.night.error && inNight(schedule.night, (ctx.now ?? (() => new Date()))())) {
    return { skipped: 'it is the night' };
  }
  const claude = findOnPath('claude', env, platform);
  if (!claude) return { error: 'claude (Claude Code) is not on PATH' };
  const key = readSecretaryKey(cfg.home);
  if (!key) return { error: 'no secretary config; run warifuri secretary enable' };
  const p = paths(cfg.home);
  // The port or host may have changed since enable.
  writeMcpConfig(cfg.home, { url: serverUrl(cfg.values), key, platform });
  if (!lock(p.lock)) return { busy: true };
  let log;
  try {
    const prompt = buildPrompt(job, { now: (ctx.now ?? (() => new Date()))(), schedule, instructionsDir: ctx.instructionsDir });
    log = openLog(p.logs, job, platform);
    const settingsFile = writeClaudeSettings(cfg.home, schedule, { platform });
    const child = (ctx.spawn ?? defaultSpawn)(claude, claudeArgs({ mcpFile: p.mcp, schedule, settingsFile }), {
      env: claudeEnv(env, schedule),
      stdio: ['pipe', log.fd, log.fd],
      platform,
      windowsHide: true,
    });
    return await new Promise((resolve) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        kill(child, platform);
      }, ctx.timeoutMs ?? schedule.timeoutMs);
      const onAbort = () => kill(child, platform);
      ctx.signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ error: `cannot start claude: ${err.message}`, logFile: log.file });
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        ctx.signal?.removeEventListener('abort', onAbort);
        resolve({ code, signal, timedOut, logFile: log.file });
      });
      child.stdin?.on('error', () => {});
      child.stdin?.end(prompt);
    });
  } finally {
    if (log) fs.closeSync(log.fd);
    try {
      fs.unlinkSync(p.lock);
    } catch {
      // already gone
    }
  }
}

// Whether serve can start the schedule: { schedule } or { problem }.
export function readyToSchedule(cfg, ctx = {}) {
  const env = ctx.env ?? process.env;
  const platform = ctx.platform ?? process.platform;
  if (!findOnPath('claude', env, platform)) return { problem: 'claude (Claude Code) is not on PATH, so nothing is scheduled' };
  if (!readSecretaryKey(cfg.home)) return { problem: 'no secretary config; run warifuri secretary enable' };
  return { schedule: scheduleFrom(cfg.values) };
}
