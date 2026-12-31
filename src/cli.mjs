// The warifuri command. Thin: it reads arguments and files, calls the ledger, prints.
// bin/warifuri.mjs loads this module once it has quieted the SQLite warning.
//
//   warifuri init
//   warifuri config
//   warifuri import <snapshot.json> [--actor <name>]
//   warifuri key add <device> [--guest] [--profiles <a,b>] [--hide <profile>[=people,knowledge,details]]...
//                             [--write <note,ask_secretary,prep,start,release,close>]
//                             [--write-profiles <a,b>]   (a guest: a key with a scope)
//   warifuri key add <device> --agent --write-profiles <a,b> [--hide <profile>]... [--profiles <a,b>]
//                             (an agent on the person's own machine, kept from some profiles)
//   warifuri key scope <device> [the same flags | --clear]       (show or change a device's scope)
//   warifuri key list
//   warifuri key revoke <device>     (also ends the device's GitHub logins)
//   warifuri backup --dir <dir> [--keep 7]
//   warifuri oauth clients
//   warifuri oauth revoke <client_id>
//   warifuri serve [--host 127.0.0.1] [--port 8787]
//                  [--public-url <url>] [--github-user <login>] [--trust-proxy <value>]
//   warifuri connect [--url <server url>] [--device <name>] [--harness claude|codex|all]
//                    [--no-hook] [--no-skills] [--force] [--dry-run]
//   warifuri hook gate               (the start gate; a PreToolUse hook, JSON on stdin)
//   warifuri hook stop               (the end-of-work reminder; a Stop hook, JSON on stdin)
//   warifuri hook brief              (the session brief; a SessionStart hook, JSON on stdin)
//   warifuri hook news               (what an AI outside did, not told yet; a UserPromptSubmit hook)
//   warifuri hook calendar [claude|codex]  (stops calendar writes while the secretary runs, and
//                                    every calendar tool of a harness on the gcp route)
//   warifuri hook tools <tool> ...   (the secretary's: stops all but the reads of the tools given)
//   warifuri secretary enable|disable
//   warifuri secretary outside <device>
//   warifuri secretary run <nightly|morning|inbox|weekly>
//   warifuri google login            (lets warifuri read Google Calendar by itself)
//   warifuri --version               (also -v; the version of this package)
//
// Every command takes --home <dir> (the data directory) and --db <ledger.sqlite>. The flags
// override the settings of src/config.mjs, which come from the environment, then from
// warifuri.env and secrets.env in the data directory. serve turns on the GitHub login when
// the public URL, the GitHub user, WARIFURI_GITHUB_CLIENT_ID and WARIFURI_GITHUB_CLIENT_SECRET
// are all set. Otherwise only device keys work.
//
// Exit codes: 0 done (even when rows were flagged or skipped), 1 the snapshot or the ledger
// could not be read, the snapshot's envelope is wrong, the ledger refused or the backup
// failed, 2 the command line or the settings are wrong.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openLedger, LedgerError } from './ledger/ledger.mjs';
import { normalizeScope, isAgentScope, HIDE_ITEMS } from './ledger/scope.mjs';
import { createServer } from './server/mcp.mjs';
import { oauthConfig, cleanClientName } from './server/oauth.mjs';
import { backupLedger } from './ledger/backup.mjs';
import { loadConfig, flagOptions, describeConfig, initHome } from './config.mjs';
import { PROFILES_DIR } from './knowledge/profiles.mjs';
import { connect, redact } from './client/connect.mjs';
import { decide, readKey } from './client/gate.mjs';
import { decideCalendar } from './client/calendar-hook.mjs';
import { decideStop, STATE_FILE as STOP_STATE_FILE } from './client/stop-hook.mjs';
import { BIND_STATE_FILE } from './client/origin-bind.mjs';
import * as origin from './client/origin.mjs';
import { decideBrief, decideNews } from './client/brief-hook.mjs';
import { decideScreen, isHeld, SCREEN_STATE_FILE, SCREEN_HOLD_FILE } from './client/screen-hook.mjs';
import { decideTools } from './secretary/tool-hook.mjs';
import * as secretary from './secretary/secretary.mjs';
import { createScheduler } from './secretary/scheduler.mjs';
import { createReplanWatch } from './secretary/replan.mjs';
import { createChat, writeTrigger, TRIGGERS } from './secretary/chat.mjs';
import { createDiscord } from './notify/discord.mjs';
import { createNotifier } from './notify/notifier.mjs';
import { createDeadlineWatch } from './secretary/deadlines.mjs';
import { createBirthdayWatch, parseProfiles } from './secretary/birthdays.mjs';
import { createGateway } from './notify/gateway.mjs';
import { createDiscordChat } from './notify/discord-chat.mjs';
import { createThreadMap } from './notify/discord-threads.mjs';
import { parseAliases } from './monitor/detail.mjs';
import { parseCameras } from './server/cameras.mjs';
import { calendarSvg, svgToPng } from './calendar/image.mjs';
import { profileColors } from './server/web.mjs';
import { JOBS, CHAT_JOBS, showWhen } from './secretary/schedule.mjs';
import { createOutside } from './secretary/outside.mjs';
import { createGoogle, googleConfig } from './calendar/google.mjs';
import { createCalendarWatch, NOTIFY_PATH } from './calendar/watch.mjs';
import { login as googleLogin } from './calendar/login.mjs';
import { createYahooSearch } from './transit/yahoo.mjs';
import { createDesk } from './desk/desk.mjs';
import { loginNotice } from './desk/logins.mjs';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const USAGE = [
  'usage: warifuri init',
  '       warifuri config',
  '       warifuri import <snapshot.json> [--actor <name>]',
  '       warifuri key add <device> [--guest] [--profiles <a,b>] [--hide <profile>[=people,knowledge,details]]',
  '                                 [--write <note,ask_secretary,prep>]',
  '       warifuri key add <device> --agent --write-profiles <a,b> [--hide <profile>] [--profiles <a,b>] [--network]',
  '       warifuri key scope <device> [--guest ... | --agent ... | --clear]',
  '       warifuri key list',
  '       warifuri key revoke <device>',
  '       warifuri backup --dir <dir> [--keep 7]',
  '       warifuri oauth clients',
  '       warifuri oauth revoke <client_id>',
  '       warifuri serve [--host 127.0.0.1] [--port 8787]',
  '                      [--public-url <url>] [--github-user <login>] [--trust-proxy <value>]',
  '       warifuri connect [--url <server url>] [--device <name>] [--harness claude|codex|all]',
  '                        [--no-hook] [--no-skills] [--force] [--dry-run]',
  '       warifuri hook gate',
  '       warifuri hook stop',
  '       warifuri hook brief',
  '       warifuri hook news',
  '       warifuri hook calendar [claude|codex]',
  '       warifuri hook screen',
  '       warifuri mac-screen',
  '       warifuri mac-admin <plan.json> [--now]',
  '       warifuri screen-wait [<ask>]',
  '       warifuri origin run|check|status|on|off|plist',
  '       warifuri origin bind <task id> <conversation id> [--force]',
  '       warifuri secretary enable|disable',
  '       warifuri secretary outside <device>',
  '       warifuri secretary run <nightly|morning|inbox|weekly>',
  '       warifuri google login',
  '       warifuri --version',
  '',
  'Every command also takes --home <dir> (the data directory, or WARIFURI_HOME; ~/.warifuri',
  'when neither is given) and --db <ledger.sqlite> (or WARIFURI_DB; ledger.sqlite in the',
  'data directory). init writes warifuri.env and secrets.env there and makes an empty',
  'profiles/, and config shows every setting and where it came from. Flags win over the',
  'environment, which wins over the files.',
  '',
  'key revoke also ends every GitHub login of that device.',
  'key add --guest makes a key for an AI outside (such as one in another cloud): it sees the',
  'board, schedule, search and the people and knowledge of the profiles not hidden, and may',
  'write only note, ask_secretary and prep. --hide 仕事 hides that profile\'s people, knowledge and',
  'task details (or only those named after =); --profiles lists the only profiles it sees;',
  '--write lists the writes it may make (none: --write ""; start, release and close may be',
  'added). --write-profiles lists the profiles whose tasks it may hold, close and write prep',
  'to; leave work out of it. key scope shows or changes it.',
  'key add --agent makes a key for an agent that edits files on your own machine but is to be',
  'kept from some profiles. In --write-profiles (required) it works as a key with no scope does:',
  'places, start, close, update, tasks with no goal, and the hooks. A profile given with --hide',
  'is not shown at all, titles included; neither is anything with no profile. It cannot change',
  'settings or profiles, nor merge or forget people. --network lets it read and change the map of',
  'the home network too, which is shown whole, whatever is hidden.',
  '',
  'serve listens on 127.0.0.1 unless --host says otherwise. Listening beyond this machine',
  'is your choice; the GitHub login and the device keys are then the only guard, so put',
  'HTTPS in front. The GitHub login needs the public URL (WARIFURI_PUBLIC_URL), the GitHub',
  'user (WARIFURI_GITHUB_USER), WARIFURI_GITHUB_CLIENT_ID and WARIFURI_GITHUB_CLIENT_SECRET.',
  'WARIFURI_GITHUB_ID fixes the GitHub user by number; without it, the number is pinned at',
  'the first login. Apps are sent back only to localhost, or over https to claude.ai,',
  'claude.com and the hosts in WARIFURI_REDIRECT_HOSTS (comma-separated).',
  'Behind a tunnel or reverse proxy on this machine, give --trust-proxy loopback (or',
  'WARIFURI_TRUST_PROXY), so the rate limits count each caller and not the tunnel.',
  '',
  'connect sets up this machine to use a server (--url, or WARIFURI_SERVER_URL; a server on',
  'this machine when neither is given): it registers the MCP server in Claude Code and Codex,',
  'puts the device key in WARIFURI_DEVICE_KEY_FILE (issued here when the ledger is on this',
  'machine), wires the start gate, stop, brief and calendar hooks and copies the skills. --dry-run',
  'only shows the plan. hook gate is the start gate: it reads the harness JSON on stdin and',
  'stops an edit in a place where this device holds no task. hook stop reminds an agent',
  'ending its turn, once per conversation, to close or release the task it still holds.',
  'hook brief hands an agent, when a conversation starts in a place, the task it holds there,',
  'the contents of the profile\'s knowledge by name and its people, one line each.',
  'origin answers, on this machine, the questions AIs outside put to the conversation that',
  'started a task (docs/integrations.md). Its own settings are origin.json in the data',
  'directory. run does one round (launchd runs it every minute: plist prints the job), check',
  'checks that Claude Code runs without tools, MCP servers and hooks, status shows the',
  'settings and the last check, off stops answering and on starts again. bind ties a task to',
  'a conversation that started it before the stop hook could (--force replaces one already tied).',
  'hook calendar stops a write to a calendar through the agent\'s own MCP while the',
  'secretary runs. All of them let the call through whenever they cannot ask.',
  '',
  'secretary enable, on the server machine, gives the secretary (claude -p, logged in by you)',
  'its key and MCP config and turns its schedule on (WARIFURI_SECRETARY=on); serve then wakes',
  'it at the set times. disable turns it off and revokes its key. run starts one job now.',
  'outside gives the role to an AI outside that already connects as <device> (WARIFURI_SECRETARY=',
  'outside): serve starts no claude and does only the work that needs no AI. enable takes it back.',
  '',
  'google login, on the server machine, lets warifuri read your Google Calendar with your own',
  'OAuth client (WARIFURI_GOOGLE_CLIENT_ID and WARIFURI_GOOGLE_CLIENT_SECRET): it prints a URL',
  'to open and writes the token to secrets.env. serve then takes calendar changes in by itself.',
].join('\n');

const MAC_ADMIN_HELP = [
  'usage: warifuri mac-admin <plan.json> [--now]',
  '',
  'Does what needs the administrator of this Mac, with one password for the whole list. Run it in',
  'the background: it ends when the person has answered, and says what came of each line. The',
  'window for the password comes up when they have the Mac on their phone (デスク); with --now, at',
  'once, for a person at the Mac. Put everything into one plan, after the person agreed to all of it.',
  '',
  '{ "title": "アプリを戻す", "do": [',
  '  { "move": "~/.Trash/Name.app", "to": "/Applications/Name.app" },',
  '  { "delete": "~/.Trash/Other.app" },',
  '  { "run": ["/usr/sbin/tool", "argument"] }',
  '] }',
  '',
  'move never replaces what is there. delete takes what lies directly in the Trash, for good.',
  'run takes a program of the system, no shell or script. They run in order and stop at the first',
  'that fails. Never write a password into the plan.',
].join('\n');

function usage(message) {
  if (message) process.stderr.write(`warifuri: ${message}\n`);
  process.stderr.write(`${USAGE}\n`);
  return 2;
}

// The settings for a command, or the exit code when they are wrong.
function settingsFor(command, values) {
  const cfg = loadConfig({ flags: values, command });
  if (cfg.problems.length === 0) return cfg;
  for (const p of cfg.problems) process.stderr.write(`warifuri: ${p}\n`);
  return 2;
}

// Opens the ledger of the settings. The data directory is made when the ledger is in it by default.
function openConfiguredLedger(cfg) {
  if (cfg.entries.find((e) => e.setting.name === 'WARIFURI_DB').source === 'default') {
    fs.mkdirSync(cfg.home, { recursive: true, mode: 0o700 });
  }
  return openLedger(cfg.values.WARIFURI_DB);
}

function warn(cfg) {
  for (const w of cfg.warnings) process.stderr.write(`warifuri: warning: ${w}\n`);
}

// warifuri init: the data directory with a commented warifuri.env, an empty secrets.env and
// an empty profiles/. A file that is already there is left as it is.
function runInit(args) {
  let parsed;
  try {
    parsed = parseArgs({ args, options: flagOptions('init') });
  } catch (err) {
    return usage(err.message);
  }
  const { home } = loadConfig({ flags: parsed.values, command: 'init' });
  try {
    for (const { file, created } of initHome(home)) {
      process.stdout.write(created ? `wrote ${file}\n` : `kept ${file} (already there)\n`);
    }
    // The profiles' folder, empty: a profile's folder is made by its first note, or by hand.
    const profiles = path.join(home, PROFILES_DIR);
    const made = !fs.existsSync(profiles);
    fs.mkdirSync(profiles, { recursive: true, mode: 0o700 });
    process.stdout.write(made ? `made ${profiles}\n` : `kept ${profiles} (already there)\n`);
    return 0;
  } catch (err) {
    return fail(err, 'init failed');
  }
}

// warifuri config: every setting's value and where it came from, secrets masked.
function runConfig(args) {
  let parsed;
  try {
    parsed = parseArgs({ args, options: flagOptions('config') });
  } catch (err) {
    return usage(err.message);
  }
  const cfg = loadConfig({ flags: parsed.values, command: 'config' });
  const out = [describeConfig(cfg), ''];
  const oauth = oauthConfig({ env: cfg.values });
  if (oauth.config) out.push('GitHub login: on');
  else if (oauth.missing) out.push(`GitHub login: off (missing ${oauth.missing.join(', ')})`);
  else out.push(`GitHub login: off (${oauth.problems.join('; ')})`);
  for (const w of cfg.warnings) out.push(`warning: ${w}`);
  for (const p of cfg.problems) out.push(`problem: ${p}`);
  process.stdout.write(`${out.join('\n')}\n`);
  return cfg.problems.length || oauth.problems ? 2 : 0;
}

function runImport(args) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { ...flagOptions('import'), actor: { type: 'string', default: 'import' } },
    });
  } catch (err) {
    return usage(err.message);
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1) return usage('give exactly one snapshot file');
  if (values.actor.trim() === '') return usage('--actor must not be empty');
  const cfg = settingsFor('import', values);
  if (cfg === 2) return 2;

  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(positionals[0], 'utf8'));
  } catch (err) {
    process.stderr.write(`warifuri: cannot read ${positionals[0]}: ${err.message}\n`);
    return 1;
  }

  let ledger;
  try {
    ledger = openConfiguredLedger(cfg);
    const res = ledger.replaceFromSnapshot(doc, { actor: values.actor });
    const c = res.counts;
    const out = [
      `imported: ${c.places} places, ${c.goals} goals, ${c.tasks} tasks, ${c.blocks} blocks`,
      `flagged for review: ${res.flagged.length}`,
      `skipped: ${res.skipped.length}`,
      ...res.skipped.map((s) => `  ${s.kind} ${s.id}: ${s.problems.join(' / ')}`),
    ];
    if (res.detached_habits.length) out.push(`habits whose goal is gone (link removed): ${res.detached_habits.join(', ')}`);
    if (res.dropped_bookings) out.push(`bookings whose task is gone (deleted): ${res.dropped_bookings}`);
    process.stdout.write(`${out.join('\n')}\n`);
    return 0;
  } catch (err) {
    const detail = err instanceof LedgerError ? err.problems.join('\n  ') : err.message;
    process.stderr.write(`warifuri: nothing was imported:\n  ${detail}\n`);
    return 1;
  } finally {
    ledger?.close();
  }
}

function fail(err, what) {
  const detail = err instanceof LedgerError ? err.problems.join('\n  ') : err.message;
  process.stderr.write(`warifuri: ${what}:\n  ${detail}\n`);
  return 1;
}

// The scope the flags of key add or key scope give (src/ledger/scope.mjs), or undefined when
// none is given. --guest alone is the guest's defaults: every profile, nothing hidden, writes
// note, ask_secretary and prep. Throws a usage message when a flag cannot be read.
function scopeFromFlags(values) {
  if (values.agent) {
    if (values.guest) throw new Error('--agent and --guest do not go together');
    if (values.write !== undefined) throw new Error('--agent takes no --write: its writes are fixed');
  } else if (values.network) throw new Error('--network goes with --agent alone');
  const named = values.agent || values.guest || values.profiles !== undefined || values.hide !== undefined || values.write !== undefined || values['write-profiles'] !== undefined;
  if (!named) return undefined;
  const list = (v) => v.split(',').map((x) => x.trim()).filter(Boolean);
  const hide = {};
  for (const h of values.hide ?? []) {
    const [profile, items] = h.includes('=') ? [h.slice(0, h.indexOf('=')), h.slice(h.indexOf('=') + 1)] : [h, ''];
    if (!profile.trim()) throw new Error(`--hide takes <profile> or <profile>=people,knowledge,details (${h})`);
    hide[profile.trim()] = items ? list(items) : [...HIDE_ITEMS];
  }
  return {
    kind: values.agent ? 'agent' : undefined,
    network: values.network,
    profiles: values.profiles === undefined ? null : list(values.profiles),
    hide,
    write: values.write === undefined ? undefined : list(values.write),
    write_profiles: values['write-profiles'] === undefined ? undefined : list(values['write-profiles']),
  };
}

// A name misspelt in an agent's scope would show what was meant to be hidden, so a profile the
// ledger does not know is said.
function warnUnknownProfiles(ledger, scope) {
  if (!isAgentScope(scope)) return;
  for (const p of new Set([...Object.keys(scope.hide), ...scope.write_profiles, ...(scope.profiles ?? [])])) {
    const { goals, places, people } = ledger.profileUsage(p);
    if (!goals && !places && !people) process.stderr.write(`warifuri: warning: no goal, place or person has the profile ${p}; check its spelling\n`);
  }
}

const defined = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

// One line of a scope, for key list and key scope.
function scopeLine(scope) {
  if (!scope) return 'no scope (an agent or the secretary: sees and writes everything)';
  if (isAgentScope(scope)) {
    return [
      `profiles: ${scope.profiles ? scope.profiles.join(',') : 'all'}`,
      `hide: ${Object.keys(scope.hide).join(',') || 'nothing'}`,
      `write_profiles: ${scope.write_profiles.join(',')}`,
      ...(scope.network ? ['network: yes'] : []),
    ].join('  ');
  }
  const hidden = Object.entries(scope.hide).map(([p, items]) => `${p}=${items.join(',')}`);
  return [
    `profiles: ${scope.profiles ? scope.profiles.join(',') || '(none)' : 'all'}`,
    `hide: ${hidden.length ? hidden.join(' ') : 'nothing'}`,
    `write: ${scope.write.length ? scope.write.join(',') : 'nothing'}`,
    `write_profiles: ${scope.write_profiles ? scope.write_profiles.join(',') || '(none)' : 'not set'}`,
  ].join('  ');
}

// warifuri key add|scope|list|revoke. add creates the device when it is new. The actor in the
// records is the person at this command line.
function runKey(args) {
  const [sub, ...rest] = args;
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        ...flagOptions('key'),
        guest: { type: 'boolean' },
        agent: { type: 'boolean' },
        network: { type: 'boolean' },
        profiles: { type: 'string' },
        hide: { type: 'string', multiple: true },
        write: { type: 'string' },
        'write-profiles': { type: 'string' },
        clear: { type: 'boolean' },
      },
    });
  } catch (err) {
    return usage(err.message);
  }
  const { values, positionals } = parsed;
  if (!['add', 'scope', 'list', 'revoke'].includes(sub)) return usage('key takes add, scope, list or revoke');
  if (sub === 'list' && positionals.length !== 0) return usage('key list takes no name');
  if (sub !== 'list' && positionals.length !== 1) return usage(`key ${sub} takes one device name`);
  let scope;
  try {
    scope = scopeFromFlags(values);
  } catch (err) {
    return usage(err.message);
  }
  if (scope !== undefined && !['add', 'scope'].includes(sub)) return usage(`key ${sub} takes no scope flags`);
  if (values.clear && (sub !== 'scope' || scope !== undefined)) return usage('--clear goes with key scope alone');
  const cfg = settingsFor('key', values);
  if (cfg === 2) return 2;

  let ledger;
  try {
    ledger = openConfiguredLedger(cfg);
    const name = positionals[0];
    if (sub === 'add') {
      // The scope is set before the key is issued, so the key never works without it; a bad
      // flag is refused before the device is made.
      if (scope !== undefined) {
        const checked = normalizeScope(defined(scope));
        if (checked.problems) throw new LedgerError(checked.problems);
        if (ledger.listDevices().some((d) => d.name === name && d.has_key)) {
          throw new LedgerError([`デバイス ${name} には使えるシークレットがもうあります。範囲だけを変えるときは key scope を使います`]);
        }
        ledger.addDevice(name, { actor: 'cli' });
        ledger.setDeviceScope(name, defined(scope), { actor: 'cli' });
      }
      const { key } = ledger.issueKey(name, { actor: 'cli' });
      const now = ledger.deviceScope(name);
      process.stdout.write(`key for ${name}:\n${key}\nThis key will not be shown again. Keep it in that device's settings.\n`);
      warnUnknownProfiles(ledger, now);
      if (now) process.stdout.write(`${isAgentScope(now) ? 'agent scope' : 'scope'}: ${scopeLine(now)}\n`);
    } else if (sub === 'scope') {
      if (values.clear) ledger.setDeviceScope(name, null, { actor: 'cli' });
      else if (scope !== undefined) ledger.setDeviceScope(name, defined(scope), { actor: 'cli' });
      else if (!ledger.listDevices().some((d) => d.name === name)) throw new LedgerError([`デバイス ${name} がありません`]);
      if (scope !== undefined) warnUnknownProfiles(ledger, ledger.deviceScope(name));
      process.stdout.write(`${name}  ${isAgentScope(ledger.deviceScope(name)) ? 'agent  ' : ''}${scopeLine(ledger.deviceScope(name))}\n`);
    } else if (sub === 'revoke') {
      const out = ledger.revokeKey(name, { actor: 'cli' });
      const logins = out.oauth_tokens ? ` (and ${out.oauth_tokens} GitHub login token${out.oauth_tokens === 1 ? '' : 's'})` : '';
      process.stdout.write(`revoked: ${name}${logins}\n`);
    } else {
      const rows = ledger.listDevices();
      if (rows.length === 0) process.stdout.write('no devices\n');
      for (const d of rows) {
        const state = d.has_key ? 'key in use' : d.revoked_at ? `revoked ${d.revoked_at}` : 'no key';
        const seen = d.last_seen_at ? `  seen ${d.last_seen_at}` : '';
        const scoped = d.scope ? `  [${isAgentScope(d.scope) ? 'agent' : 'guest'}: ${scopeLine(d.scope)}]` : '';
        process.stdout.write(`${d.name}  added ${d.created_at}${seen}  (${state})${scoped}\n`);
      }
    }
    return 0;
  } catch (err) {
    return fail(err, `key ${sub} failed`);
  } finally {
    ledger?.close();
  }
}

// warifuri oauth clients|revoke. revoke ends every token of a client; the client stays
// registered and has to ask the person again.
function runOAuth(args) {
  const [sub, ...rest] = args;
  let parsed;
  try {
    parsed = parseArgs({ args: rest, allowPositionals: true, options: flagOptions('oauth') });
  } catch (err) {
    return usage(err.message);
  }
  const { values, positionals } = parsed;
  if (!['clients', 'revoke'].includes(sub)) return usage('oauth takes clients or revoke');
  if (sub === 'clients' && positionals.length !== 0) return usage('oauth clients takes no argument');
  if (sub === 'revoke' && positionals.length !== 1) return usage('oauth revoke takes one client id');
  const cfg = settingsFor('oauth', values);
  if (cfg === 2) return 2;

  let ledger;
  try {
    ledger = openConfiguredLedger(cfg);
    if (sub === 'revoke') {
      const out = ledger.oauth.revokeClient(positionals[0], { actor: 'cli' });
      if (!out) {
        process.stderr.write(`warifuri: no OAuth client ${positionals[0]}\n`);
        return 1;
      }
      process.stdout.write(`revoked ${out.revoked} token${out.revoked === 1 ? '' : 's'} of ${out.client_id}\n`);
    } else {
      const pinned = ledger.oauth.githubId();
      process.stdout.write(pinned ? `GitHub user id ${pinned.id} (pinned ${pinned.updated_at})\n` : 'GitHub user id not pinned yet (WARIFURI_GITHUB_ID, or the first login)\n');
      const rows = ledger.oauth.listClients();
      if (rows.length === 0) process.stdout.write('no OAuth clients\n');
      for (const c of rows) {
        const devices = c.devices.length ? `in use by ${c.devices.join(', ')}` : 'no live tokens';
        // The name is the client's own words; nothing in it may move the terminal.
        const name = c.client_name ? cleanClientName(c.client_name) ?? '(no name)' : '(no name)';
        process.stdout.write(`${c.client_id}  ${name}  registered ${c.created_at}  (${devices})\n`);
      }
    }
    return 0;
  } catch (err) {
    return fail(err, `oauth ${sub} failed`);
  } finally {
    ledger?.close();
  }
}

// warifuri backup: a dated copy of the ledger in dir; only the newest --keep copies stay.
function runBackup(args) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: { ...flagOptions('backup'), dir: { type: 'string' }, keep: { type: 'string', default: '7' } },
    });
  } catch (err) {
    return usage(err.message);
  }
  const { values } = parsed;
  if (!values.dir) return usage('--dir is required');
  const keep = Number(values.keep);
  if (!Number.isInteger(keep) || keep < 1) return usage('--keep must be a whole number of 1 or more');
  const cfg = settingsFor('backup', values);
  if (cfg === 2) return 2;
  try {
    const { file, removed } = backupLedger(cfg.values.WARIFURI_DB, values.dir, { keep });
    const out = [`backup: ${file}`];
    if (removed.length) out.push(`removed ${removed.length} older backup${removed.length === 1 ? '' : 's'}`);
    process.stdout.write(`${out.join('\n')}\n`);
    return 0;
  } catch (err) {
    return fail(err, 'backup failed');
  }
}

// warifuri serve: keeps running until SIGINT or SIGTERM, so it returns no exit code itself.
function runServe(args) {
  let parsed;
  try {
    parsed = parseArgs({ args, options: flagOptions('serve') });
  } catch (err) {
    return usage(err.message);
  }
  const cfg = settingsFor('serve', parsed.values);
  if (cfg === 2) return 2;
  warn(cfg);
  const { values } = cfg;
  const oauth = oauthConfig({ env: values });
  if (oauth.problems) return usage(oauth.problems.join('; '));

  let ledger;
  try {
    ledger = openConfiguredLedger(cfg);
  } catch (err) {
    return fail(err, `cannot open ${values.WARIFURI_DB}`);
  }
  // The conversation on the 秘書 screen, when the secretary is on (the same check as its clock).
  const chat = createChat(ledger, cfg, { log: (line) => process.stdout.write(`warifuri: ${line}\n`) });
  // The secretary's role, when an AI outside holds it: the work that needs no AI is done here.
  const transit = values.WARIFURI_TRANSIT === 'yahoo' ? createYahooSearch({ log: (line) => process.stdout.write(`warifuri: ${line}\n`) }) : null;
  const role = secretary.outsideRole(cfg, ledger);
  if (role?.problem) process.stderr.write(`warifuri: secretary off: ${role.problem}\n`);
  const outside = role?.device ? createOutside({ ledger, device: role.device, transit, log: (line) => process.stdout.write(`warifuri: ${line}\n`) }) : null;
  const watch = startCalendarWatch(cfg, chat, ledger, outside);
  // デスク: the secretary's errands in the work machine's browser, and its window on the Web screens.
  const desk = createDesk({ home: cfg.home, env: values, log: (line) => process.stdout.write(`warifuri: ${line}\n`) });
  let server;
  try {
    server = createServer({
      ledger, home: cfg.home, oauth: oauth.config, trustProxy: values.WARIFURI_TRUST_PROXY,
      host: values.WARIFURI_HOST, publicUrl: values.WARIFURI_PUBLIC_URL ?? null, chat,
      // Only the secretary's device may use the secretary's tools; nobody while it is off.
      secretaryDevice: outside ? outside.device : values.WARIFURI_SECRETARY !== 'outside' && secretary.readSecretaryKey(cfg.home) ? secretary.deviceOf(values) : null,
      outside,
      // The secretary that rests here while the role is outside is still the server's own.
      serverDevices: [...(values.WARIFURI_SERVER_DEVICES ?? '').split(',').map((s) => s.trim()).filter(Boolean), ...(outside ? [secretary.deviceOf(values)] : [])],
      monitor: values.WARIFURI_MONITOR_URL ? { url: values.WARIFURI_MONITOR_URL, aliases: parseAliases(values.WARIFURI_MONITOR_ALIASES), step: Number(values.WARIFURI_MONITOR_STEP) } : null,
      githubWebhookSecret: values.WARIFURI_GITHUB_WEBHOOK_SECRET ?? null,
      calendarWatch: watch,
      operatorContact: values.WARIFURI_OPERATOR_CONTACT ?? null,
      cameras: parseCameras(values.WARIFURI_CAMERAS).cameras,
      cameraAuth: values.WARIFURI_CAMERA_AUTH ?? null,
      prepDaily: Number(values.WARIFURI_PREP_DAILY),
      transit,
      // デスク: the secretary's errands in the work machine's browser, and its window on the Web screens.
      desk,
      screenMac: { url: values.WARIFURI_SCREEN_MAC_URL ?? null, device: values.WARIFURI_SCREEN_MAC_DEVICE ?? null },
    });
  } catch (err) {
    chat.stop();
    ledger.close();
    return usage(`WARIFURI_TRUST_PROXY (--trust-proxy): ${err.message}`);
  }
  server.on('error', (err) => {
    chat.stop();
    process.stderr.write(`warifuri: cannot listen: ${err.message}\n`);
    ledger.close();
    process.exitCode = 1;
  });
  const sched = outside ? startOutside(cfg, outside, ledger) : startSecretary(cfg, chat, ledger);
  // An errand that waits for the person to allow a login: said in the conversation, and sent at once.
  if (desk?.logins) {
    desk.logins.onAsk = (ask) => {
      const note = loginNotice(ask, values.WARIFURI_PUBLIC_URL ?? null);
      (outside ?? chat).notice(note.body, note.data);
      sched?.send?.();
    };
  }
  server.listen(Number(values.WARIFURI_PORT), values.WARIFURI_HOST, () => {
    const addr = server.address();
    const host = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address;
    process.stdout.write(`warifuri: serving http://${host}:${addr.port}/mcp\n`);
    if (oauth.config) {
      process.stdout.write(`warifuri: GitHub login on for ${oauth.config.githubUser}${oauth.config.githubId ? ` (id ${oauth.config.githubId})` : ''}, at ${oauth.config.publicUrl}/mcp\n`);
    } else {
      process.stdout.write(`warifuri: GitHub login off (missing ${oauth.missing.join(', ')}); only device keys work\n`);
    }
    const base = (values.WARIFURI_PUBLIC_URL ?? `http://${host}:${addr.port}`).replace(/\/$/, '');
    if (values.WARIFURI_GITHUB_WEBHOOK_SECRET) process.stdout.write(`warifuri: GitHub webhook on at ${base}/api/github/webhook\n`);
    if (server.web.mode === 'open') {
      process.stdout.write(`warifuri: web screens at ${base}/calendar (open from this machine, no login)\n`);
    } else {
      process.stdout.write(`warifuri: web screens at ${base}/calendar; log in once with this URL (single use, 15 minutes):\n`);
      process.stdout.write(`warifuri:   ${base}/web/login#token=${server.web.issueLogin()}\n`);
    }
    if (desk) process.stdout.write(`warifuri: desk: errands ${desk.tool ? 'on' : 'off (no WARIFURI_DESK_MCP, or no claude)'}, window ${desk.window ? 'on' : 'off'}, logins ${desk.logins ? 'on' : 'off'}\n`);
    // Messages sent before a restart and not answered yet get their reply now.
    chat.kickAll();
    watch?.start();
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    watch?.stop();
    sched?.stop();
    chat.stop();
    desk?.stop();
    server.close(() => {
      ledger.close();
      process.stdout.write('warifuri: stopped\n');
    });
    server.closeAllConnections();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return undefined;
}

// The calendar watch in serve (src/calendar/watch.mjs), when the person gave warifuri their
// Google OAuth client and logged in (warifuri google login): { start, stop, notify } or null.
// What changed in the calendar is said in the secretary's conversation; a login Google no
// longer takes is said there once.
function startCalendarWatch(cfg, chat, ledger, outside = null) {
  const { values } = cfg;
  const google = googleConfig(values);
  const log = (line) => process.stdout.write(`warifuri: ${line}\n`);
  if (!google) {
    if (values.WARIFURI_GOOGLE_CLIENT_ID) log('calendar: not watching Google Calendar: run warifuri google login');
    return null;
  }
  let pushAddress = null;
  if (values.WARIFURI_GOOGLE_CALENDAR_PUSH === 'on') {
    if (/^https:\/\//.test(values.WARIFURI_PUBLIC_URL ?? '')) pushAddress = `${values.WARIFURI_PUBLIC_URL.replace(/\/$/, '')}${NOTIFY_PATH}`;
    else log('calendar: no push: WARIFURI_GOOGLE_CALENDAR_PUSH needs an https WARIFURI_PUBLIC_URL; polling only');
  }
  const pollMin = Number(values.WARIFURI_GOOGLE_CALENDAR_POLL ?? '1');
  // warifuri's own blocks go to the calendar from here only when no secretary writes them.
  const writes = values.WARIFURI_GOOGLE_CALENDAR_WRITE === 'on' && values.WARIFURI_SECRETARY !== 'on';
  if (values.WARIFURI_GOOGLE_CALENDAR_WRITE === 'on' && !writes) log('calendar: WARIFURI_GOOGLE_CALENDAR_WRITE is not used while the secretary is on: the secretary writes the calendar');
  let failed = false;
  const watch = createCalendarWatch({
    ledger, google: createGoogle(google), home: cfg.home, pollMs: pollMin * 60_000, pushAddress, log,
    write: () => writes && ledger.listAutonomy().kinds.find((k) => k.kind === 'write_calendar')?.level === 'act_then_tell',
    onWriteProblem: () => chat.failure({ reason: 'google', text: 'Google カレンダーに書く許可がありません。サーバーで warifuri google login をやり直してください。' }),
    onChanges: (changes) => (outside ? outside.calendarChanged(changes) : chat.calendarChanged(changes, { wake: values.WARIFURI_GOOGLE_CALENDAR_WAKE === 'on' })),
    onOk: () => {
      failed = false;
    },
    onProblem: (err) => {
      if (failed || !(chat.on || outside) || !['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(err.reason)) return;
      failed = true;
      chat.failure({ reason: 'google', text: 'Google カレンダーを読めませんでした。サーバーで warifuri google login をやり直してください。' });
    },
  });
  log(`calendar: watching Google Calendar every ${pollMin} min${pushAddress ? ', with push' : ''}`);
  return watch;
}

// The clock of the work that needs no AI, while an AI outside is the secretary (src/secretary/
// outside.mjs): the deadlines, the birthdays, and at WARIFURI_SECRETARY_NIGHTLY the blocks of
// the next day. The notes go to Discord too when it is set. { stop }.
function startOutside(cfg, outside, ledger) {
  const { values } = cfg;
  const log = (line) => process.stdout.write(`warifuri: ${line}\n`);
  const schedule = secretary.scheduleFrom(values);
  const night = schedule.night.error ? null : schedule.night;
  const dir = secretary.paths(cfg.home).dir;
  secretary.ownerOnlyDir(dir, process.platform);
  const discord = createDiscord({ token: values.WARIFURI_DISCORD_TOKEN, channel: values.WARIFURI_DISCORD_CHANNEL, user: values.WARIFURI_DISCORD_USER });
  const notifier = createNotifier({ ledger, discord, file: path.join(dir, 'discord.json'), publicUrl: null, night: schedule.night, log });
  const watches = [
    createDeadlineWatch({ ledger, tell: outside.notice, file: path.join(dir, 'deadlines.json'), night, log }),
    createBirthdayWatch({
      ledger, tell: outside.notice, file: path.join(dir, 'birthdays.json'),
      days: Number(values.WARIFURI_BIRTHDAY_NOTICE_DAYS ?? 14), profiles: parseProfiles(values.WARIFURI_BIRTHDAY_NOTICE_PROFILES), night, log,
    }),
  ];
  const off = { off: true };
  const scheduler = createScheduler({
    jobs: { nightly: schedule.jobs.nightly, morning: off, inbox: off, weekly: off, sync: off },
    log,
    run: async () => {
      await outside.planNight();
      return { code: 0 };
    },
    onTick: () => {
      for (const w of watches) {
        try {
          w.tick();
        } catch (err) {
          log(`secretary: check failed: ${err.message}`);
        }
      }
      notifier.tick().catch((err) => log(`discord: ${err.message}`));
    },
  });
  scheduler.start();
  log(`secretary: the role is held outside by device ${outside.device}; no claude is started here. Blocks of the next day: ${showWhen(schedule.jobs.nightly)}`);
  return { stop: () => scheduler.stop(), send: () => notifier.tick().catch((err) => log(`discord: ${err.message}`)) };
}

// The secretary's clock in serve, when WARIFURI_SECRETARY is on: { stop } or null. Only one
// line per run start and end is printed; claude's output goes to its log file. The morning
// and the weekly check are not runs of their own: they are calls into the conversation
// (chat.trigger), answered by the secretary of the conversation. Each check also looks for
// calls written by `warifuri secretary run morning` (or weekly) from another process, and for
// tasks whose due date or estimate changed (replan.mjs: one call to plan again).
function startSecretary(cfg, chat, ledger) {
  if (cfg.values.WARIFURI_SECRETARY !== 'on') return null;
  const ready = secretary.readyToSchedule(cfg);
  if (ready.problem) {
    process.stderr.write(`warifuri: secretary off: ${ready.problem}\n`);
    return null;
  }
  const abort = new AbortController();
  const log = (line) => process.stdout.write(`warifuri: ${line}\n`);
  // A run that failed is said in the conversation, once until a run goes well again.
  let failed = null;
  const runJob = async (job) => {
    // The tasks the run closes without asking (their grounds were clear) are told in one note.
    const mark = ledger.recordMark();
    const out = await secretary.runJob(job, cfg, { signal: abort.signal, scheduled: true });
    if (abort.signal.aborted || out?.busy || out?.skipped) return out;
    try {
      chat.tellClosed(job, mark);
    } catch (err) {
      log(`secretary: the note of closed tasks was not written: ${err.message}`);
    }
    const f = secretary.failureOf(out, out?.logFile ? secretary.logTail(out.logFile) : '');
    if (!f) failed = null;
    else if (f.reason !== failed) {
      failed = f.reason;
      chat.failure({ reason: f.reason, text: `${secretary.JOB_TITLES[job]}に失敗しました。${f.text}` });
    }
    return out;
  };
  const discord = createDiscord({ token: cfg.values.WARIFURI_DISCORD_TOKEN, channel: cfg.values.WARIFURI_DISCORD_CHANNEL, user: cfg.values.WARIFURI_DISCORD_USER });
  const talking = cfg.values.WARIFURI_DISCORD_CHAT === 'on' && Boolean(discord?.user);
  // Which Discord thread is which thread of the conversation (opened with スレッドで話す).
  const threads = talking ? createThreadMap(path.join(secretary.paths(cfg.home).dir, 'discord-threads.json')) : null;
  const notifier = createNotifier({
    ledger, discord, file: path.join(secretary.paths(cfg.home).dir, 'discord.json'), publicUrl: cfg.values.WARIFURI_PUBLIC_URL ?? null,
    night: ready.schedule.night, log, mirror: talking, threads,
    picture: (m) => svgToPng(calendarSvg(ledger, m.data.calendar, { colorsOf: (names) => profileColors(cfg.home, names) })),
  });
  if (discord) log('discord: the secretary\'s questions, the morning report and failures go to Discord');
  // Talking in Discord: what the person writes there goes to the secretary, and each reply is
  // sent as soon as it is written.
  let gateway = null;
  let unsubscribe = null;
  if (discord && cfg.values.WARIFURI_DISCORD_CHAT === 'on') {
    if (!discord.user) {
      log('discord: not listening: WARIFURI_DISCORD_USER is not set');
    } else {
      const talk = createDiscordChat({ chat, ledger, discord, threads, log });
      gateway = createGateway({ token: cfg.values.WARIFURI_DISCORD_TOKEN, onEvent: talk.onEvent, log });
      gateway?.start();
      unsubscribe = chat.subscribe((e) => {
        if (e.type === 'done') notifier.tick().catch((err) => log(`discord: ${err.message}`));
      });
    }
  }
  // Tasks with a due date that came or changed: one call to plan again, once things are quiet.
  const replan = createReplanWatch({
    ledger, night: ready.schedule.night, ignoreDevice: secretary.deviceOf(cfg.values), log,
    trigger: (tasks) => chat.trigger('replan', { tasks }),
  });
  // Tasks due soon and not done are told without waking the AI (src/secretary/deadlines.mjs).
  const deadlines = createDeadlineWatch({
    ledger, tell: (body, data) => chat.notice(body, data), file: path.join(secretary.paths(cfg.home).dir, 'deadlines.json'),
    night: ready.schedule.night.error ? null : ready.schedule.night, log,
  });
  // Friends' birthdays near, with what they like and the presents before (src/secretary/birthdays.mjs).
  const birthdays = createBirthdayWatch({
    ledger, tell: (body, data) => chat.notice(body, data), file: path.join(secretary.paths(cfg.home).dir, 'birthdays.json'),
    days: Number(cfg.values.WARIFURI_BIRTHDAY_NOTICE_DAYS ?? 14), profiles: parseProfiles(cfg.values.WARIFURI_BIRTHDAY_NOTICE_PROFILES),
    night: ready.schedule.night.error ? null : ready.schedule.night, log,
  });
  const scheduler = createScheduler({
    jobs: ready.schedule.jobs,
    log,
    run: (job) => (CHAT_JOBS.includes(job) ? chat.trigger(job) : runJob(job)),
    onTick: () => {
      try {
        if (chat.on) deadlines.tick();
      } catch (err) {
        log(`deadlines: check failed: ${err.message}`);
      }
      try {
        if (chat.on) birthdays.tick();
      } catch (err) {
        log(`birthdays: check failed: ${err.message}`);
      }
      chat.kick();
      replan.tick();
      notifier.tick().catch((err) => log(`discord: ${err.message}`));
    },
  });
  scheduler.start();
  log(`secretary on: ${secretary.describeSchedule(ready.schedule)}; logs in ${secretary.paths(cfg.home).logs}`);
  return {
    send: () => notifier.tick().catch((err) => log(`discord: ${err.message}`)),
    stop() {
      scheduler.stop();
      gateway?.stop();
      unsubscribe?.();
      abort.abort();
    },
  };
}

// warifuri google login: see src/calendar/login.mjs.
async function runGoogle(args) {
  const [sub, ...rest] = args;
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: flagOptions('google') });
  } catch (err) {
    return usage(err.message);
  }
  if (sub !== 'login') return usage('google takes login');
  const cfg = settingsFor('google', parsed.values);
  if (cfg === 2) return 2;
  warn(cfg);
  const out = await googleLogin(cfg, { out: (line) => process.stdout.write(`${line}\n`), input: process.stdin });
  // stdin would keep the command open.
  process.stdin.pause();
  if (out.problem) {
    process.stderr.write(`warifuri: google login failed: ${redact(out.problem)}\n`);
    return 1;
  }
  process.stdout.write(`google: logged in; the token is in ${out.file} (readable only by you). Restart warifuri serve, so that it watches the calendar.\n`);
  return 0;
}

// warifuri secretary enable|disable|outside <device>|run <job>: see src/secretary/secretary.mjs.
async function runSecretary(args) {
  const [sub, ...rest] = args;
  let parsed;
  try {
    parsed = parseArgs({ args: rest, allowPositionals: true, options: flagOptions('secretary') });
  } catch (err) {
    return usage(err.message);
  }
  const { values, positionals } = parsed;
  if (!['enable', 'disable', 'outside', 'run'].includes(sub)) return usage('secretary takes enable, disable, outside or run');
  if (sub === 'outside' && positionals.length !== 1) return usage('secretary outside takes one device name');
  if (sub === 'run' && (positionals.length !== 1 || !JOBS.includes(positionals[0]))) return usage(`secretary run takes one job: ${JOBS.join(', ')}`);
  if (['enable', 'disable'].includes(sub) && positionals.length !== 0) return usage(`secretary ${sub} takes no argument`);
  const cfg = settingsFor('secretary', values);
  if (cfg === 2) return 2;
  warn(cfg);
  if (sub === 'run' && CHAT_JOBS.includes(positionals[0])) {
    // The morning and the weekly check go into the conversation: warifuri serve answers them
    // at its next check.
    const job = positionals[0];
    let ledger;
    try {
      ledger = openConfiguredLedger(cfg);
      writeTrigger(ledger, job, { actor: 'cli', device: null });
    } catch (err) {
      return fail(err, 'cannot write to the ledger');
    } finally {
      ledger?.close();
    }
    process.stdout.write(`secretary: sent ${TRIGGERS[job]} into the conversation; warifuri serve answers it within a minute\n`);
    return 0;
  }
  if (sub === 'run') {
    const job = positionals[0];
    process.stdout.write(`secretary: ${job} started\n`);
    const out = await secretary.runJob(job, cfg);
    if (out.busy) {
      process.stderr.write('warifuri: another secretary run is still going; try again when it ends\n');
      return 1;
    }
    if (out.error) {
      process.stderr.write(`warifuri: secretary ${job} did not start: ${redact(out.error)}\n`);
      return 1;
    }
    const how = out.timedOut ? 'stopped: it ran past the time limit' : `finished (exit ${out.code ?? out.signal})`;
    process.stdout.write(`secretary: ${job} ${how}; output in ${out.logFile}\n`);
    return out.code === 0 && !out.timedOut ? 0 : 1;
  }
  let out;
  try {
    if (sub === 'outside') out = secretary.giveOutside(cfg, positionals[0]);
    else out = sub === 'enable' ? secretary.enable(cfg) : secretary.disable(cfg);
  } catch (err) {
    return fail(err, `secretary ${sub} failed`);
  }
  if (out.lines.length) process.stdout.write(`${out.lines.map(redact).join('\n')}\n`);
  for (const p of out.problems) process.stderr.write(`warifuri: ${redact(p)}\n`);
  return out.problems.length ? 1 : 0;
}

// warifuri connect: see src/client/connect.mjs.
function runConnect(args) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: {
        ...flagOptions('connect'),
        device: { type: 'string' },
        harness: { type: 'string', default: 'all' },
        'no-hook': { type: 'boolean', default: false },
        'no-skills': { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
      },
    });
  } catch (err) {
    return usage(err.message);
  }
  const { values } = parsed;
  if (!['claude', 'codex', 'all'].includes(values.harness)) return usage('--harness takes claude, codex or all');
  if (values.device !== undefined && !/^[A-Za-z0-9._-]{1,64}$/.test(values.device)) {
    return usage('--device takes letters, digits and . _ - (1 to 64)');
  }
  const cfg = settingsFor('connect', values);
  if (cfg === 2) return 2;
  warn(cfg);
  const homeIsDefault = cfg.entries.find((e) => e.setting.name === 'WARIFURI_HOME').source === 'default';
  let out;
  try {
    out = connect(
      cfg,
      { device: values.device, harness: values.harness, hook: !values['no-hook'], skills: !values['no-skills'], force: values.force, dryRun: values['dry-run'] },
      { homeIsDefault },
    );
  } catch (err) {
    process.stderr.write(`warifuri: connect failed: ${redact(err.message)}\n`);
    return 1;
  }
  if (out.lines.length) process.stdout.write(`${out.lines.map(redact).join('\n')}\n`);
  for (const p of out.problems) process.stderr.write(`warifuri: ${redact(p)}\n`);
  return out.problems.length ? 1 : 0;
}

// warifuri hook gate: the start gate; warifuri hook calendar: the calendar hook. Each always
// exits 0; a refusal is the JSON it prints. Anything it cannot read or reach lets the call through.
async function runHook(args) {
  if (args[0] === 'tools') {
    let out = null;
    try {
      out = decideTools(JSON.parse(fs.readFileSync(0, 'utf8')), args.slice(1));
    } catch {
      out = null;
    }
    await new Promise((resolve) => (out ? process.stdout.write(`${out}\n`, resolve) : resolve()));
    process.exit(0);
  }
  const which = args[0] === 'calendar' ? decideCalendar : args[0] === 'stop' ? decideStop : args[0] === 'brief' ? decideBrief : args[0] === 'news' ? decideNews : args[0] === 'screen' ? decideScreen : decide;
  // hook calendar names the harness it runs in (claude or codex), for its calendar route.
  const harness = args[0] === 'calendar' && ['claude', 'codex'].includes(args[1]) ? args[1] : null;
  const rest = args.slice(harness ? 2 : 1);
  let output = null;
  try {
    const { values } = parseArgs({ args: rest, options: flagOptions('hook') });
    const cfg = loadConfig({ flags: values, command: 'hook' });
    let payload = null;
    try {
      payload = JSON.parse(fs.readFileSync(0, 'utf8'));
    } catch {
      payload = null;
    }
    if (payload && cfg.problems.length === 0) {
      const v = cfg.values;
      const setting = harness ? `WARIFURI_CALENDAR_${harness.toUpperCase()}` : null;
      output = await which(payload, {
        url: v.WARIFURI_SERVER_URL, key: readKey(v.WARIFURI_DEVICE_KEY_FILE), gate: v.WARIFURI_GATE,
        ...(setting ? { route: v[setting], setting } : {}),
        ...(args[0] === 'brief' ? { brief: v.WARIFURI_BRIEF, login: origin.loginDaysLeft(cfg.home) } : {}),
        ...(args[0] === 'screen' ? { screenFile: path.join(cfg.home, SCREEN_STATE_FILE), holdFile: path.join(cfg.home, SCREEN_HOLD_FILE) } : {}),
        ...(args[0] === 'news' ? { brief: v.WARIFURI_BRIEF } : {}),
        ...(args[0] === 'stop' ? { stop: v.WARIFURI_STOP, capture: v.WARIFURI_CAPTURE, stateFile: path.join(cfg.home, STOP_STATE_FILE), bindStateFile: path.join(cfg.home, BIND_STATE_FILE) } : {}),
      });
    }
  } catch {
    output = null;
  }
  // Exit at once: an open connection to the server must not keep the hook waiting.
  await new Promise((resolve) => (output ? process.stdout.write(`${output}\n`, resolve) : resolve()));
  process.exit(0);
}

// warifuri mac-screen: the helper that opens this Mac's screen to the person's phone when they
// ask for it on the Web screens (src/client/mac-screen.mjs). Runs until it is stopped.
async function runMac(args) {
  const { values } = parseArgs({ args, options: flagOptions('mac-screen') });
  const cfg = loadConfig({ flags: values, command: 'mac-screen' });
  if (cfg.problems.length) return usage(cfg.problems.join('; '));
  const v = cfg.values;
  const key = readKey(v.WARIFURI_DEVICE_KEY_FILE);
  const missing = ['WARIFURI_SERVER_URL', 'WARIFURI_SCREEN_MAC_URL', 'WARIFURI_SCREEN_MAC_USER'].filter((n) => !v[n]);
  if (!key) missing.push('WARIFURI_DEVICE_KEY_FILE');
  if (missing.length) return usage(`mac-screen needs ${missing.join(', ')}`);
  if (process.platform !== 'darwin') return usage('mac-screen runs on a Mac only');
  // Loaded only here: nothing else needs its packages.
  const { runMacScreen } = await import('./client/mac-screen.mjs');
  const stopping = new AbortController();
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => stopping.abort());
  await runMacScreen(
    { server: v.WARIFURI_SERVER_URL, key, url: v.WARIFURI_SCREEN_MAC_URL, user: v.WARIFURI_SCREEN_MAC_USER, phones: (v.WARIFURI_SCREEN_MAC_PHONE ?? '').split(',').map((a) => a.trim()).filter(Boolean), holdFile: path.join(cfg.home, SCREEN_HOLD_FILE), home: cfg.home },
    { signal: stopping.signal, log: (line) => process.stdout.write(`${new Date().toISOString()} warifuri mac-screen: ${line}\n`) },
  );
  return 0;
}

// warifuri mac-admin <plan.json>: what needs this Mac's administrator, with one password for the
// whole list (src/client/mac-admin.mjs). 0 when all of it was done. --now: the person is at the
// Mac, so its window comes up at once.
async function runAdmin(args) {
  const { values, positionals } = parseArgs({ args, options: { ...flagOptions('mac-admin'), now: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }, allowPositionals: true });
  if (values.help) {
    process.stdout.write(`${MAC_ADMIN_HELP}\n`);
    return 0;
  }
  const { now: atMac = false, ...flags } = values;
  const cfg = loadConfig({ flags, command: 'mac-admin' });
  if (cfg.problems.length) return usage(cfg.problems.join('; '));
  if (positionals.length !== 1) return usage('mac-admin takes one plan');
  const server = cfg.values.WARIFURI_SERVER_URL;
  const key = readKey(cfg.values.WARIFURI_DEVICE_KEY_FILE);
  if (!server || !key) return usage('mac-admin needs WARIFURI_SERVER_URL and WARIFURI_DEVICE_KEY_FILE');
  if (process.platform !== 'darwin') return usage('mac-admin runs on a Mac only');
  let plan;
  try {
    plan = JSON.parse(fs.readFileSync(positionals[0], 'utf8'));
  } catch (err) {
    return usage(`mac-admin cannot read ${positionals[0]}: ${err.message}`);
  }
  const { runMacAdmin } = await import('./client/mac-admin.mjs');
  const stopping = new AbortController();
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => stopping.abort());
  const done = await runMacAdmin(plan, { server, key, home: cfg.home, atMac }, { signal: stopping.signal, say: (line) => process.stdout.write(`${line}\n`) });
  return done ? 0 : 1;
}

// warifuri screen-wait <ask>: ends when the person presses 終わった for that ask of the screen
// tool (0), or when nobody will any more (1). With no ask: ends when the person is no longer at
// this Mac's screen. Run in the background, its end wakes the agent.
async function runScreenWait(args) {
  const { values, positionals } = parseArgs({ args, options: flagOptions('screen-wait'), allowPositionals: true });
  const cfg = loadConfig({ flags: values, command: 'screen-wait' });
  if (cfg.problems.length) return usage(cfg.problems.join('; '));
  if (positionals.length > 1) return usage('screen-wait takes one ask, or none');
  if (!positionals.length) {
    while (isHeld(path.join(cfg.home, SCREEN_HOLD_FILE), Date.now())) await new Promise((resolve) => setTimeout(resolve, 1000));
    process.stdout.write('free\n');
    return 0;
  }
  const url = cfg.values.WARIFURI_SERVER_URL;
  const key = readKey(cfg.values.WARIFURI_DEVICE_KEY_FILE);
  if (!url || !key) return usage('screen-wait needs WARIFURI_SERVER_URL and WARIFURI_DEVICE_KEY_FILE');
  for (;;) {
    let state = null;
    try {
      const res = await fetch(`${url.replace(/\/+$/, '')}/api/screens/wait?ask=${encodeURIComponent(positionals[0])}`, {
        headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(40_000),
      });
      if ([401, 403, 404].includes(res.status)) return usage(`the server answered ${res.status}`);
      if (res.ok) ({ state } = await res.json());
    } catch {
      // Out of reach for now: asked again.
    }
    if (state && state !== 'waiting') {
      process.stdout.write(`${state}\n`);
      return state === 'finished' ? 0 : 1;
    }
    if (!state) await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

// warifuri origin: the answerer of 元の会話への質問 on this machine (src/client/origin.mjs).
async function runOrigin(args) {
  const [sub, ...rest] = args;
  const { values, positionals } = parseArgs({ args: rest, options: { ...flagOptions('origin'), force: { type: 'boolean' } }, allowPositionals: true });
  const cfg = loadConfig({ flags: values, command: 'origin' });
  const home = cfg.home;
  const say = (line) => process.stdout.write(`${line}\n`);
  const conf = origin.readConfig(home);
  if (sub === 'off') {
    fs.writeFileSync(path.join(home, origin.OFF_FILE), `${new Date().toISOString()}\n`, { mode: 0o600 });
    say('元の会話への質問に答えるのを止めました');
    return 0;
  }
  if (sub === 'on') {
    fs.rmSync(path.join(home, origin.OFF_FILE), { force: true });
    say(conf.missing ? `${path.join(home, origin.CONFIG_FILE)} がないので、まだ答えません` : '元の会話への質問に答えます');
    return 0;
  }
  if (sub === 'status') {
    let state = {};
    try { state = JSON.parse(fs.readFileSync(path.join(home, origin.STATE_FILE), 'utf8')); } catch { /* none yet */ }
    say(JSON.stringify({ config: path.join(home, origin.CONFIG_FILE), ...conf, state }, null, 2));
    return 0;
  }
  if (sub === 'plist') {
    const label = 'local.warifuri.origin';
    const log = path.join(home, 'origin.log');
    const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    say([
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      `  <key>Label</key><string>${label}</string>`,
      '  <key>ProgramArguments</key><array>',
      ...[process.execPath, fileURLToPath(new URL('../bin/warifuri.mjs', import.meta.url)), 'origin', 'run', '--home', home].map((a) => `    <string>${esc(a)}</string>`),
      '  </array>',
      '  <key>StartInterval</key><integer>60</integer>',
      '  <key>RunAtLoad</key><true/>',
      `  <key>StandardOutPath</key><string>${esc(log)}</string>`,
      `  <key>StandardErrorPath</key><string>${esc(log)}</string>`,
      '</dict></plist>',
    ].join('\n'));
    return 0;
  }
  if (sub === 'check') {
    if (!conf.claude) {
      say(`${path.join(home, origin.CONFIG_FILE)} に claude(Claude Code の絶対パス)を書きます`);
      return 1;
    }
    const version = origin.claudeVersion(conf.claude);
    const problem = await origin.selfTest(conf, { home });
    if (problem) {
      say(`確かめに失敗しました(Claude Code ${version}): ${problem}`);
      return 1;
    }
    say(`確かめが通りました(Claude Code ${version})`);
    return 0;
  }
  if (sub === 'bind') {
    // warifuri origin bind <task id> <conversation id> [--force]
    const [taskId, sessionId] = positionals;
    const v = cfg.values;
    const key = readKey(v.WARIFURI_DEVICE_KEY_FILE);
    if (!taskId || !sessionId) return usage('origin bind takes <task id> <conversation id> [--force]');
    if (!v.WARIFURI_SERVER_URL || !key) {
      process.stderr.write('warifuri: origin bind: サーバーの URL かデバイスの鍵がありません(warifuri connect)\n');
      return 1;
    }
    try {
      const out = await origin.bindByHand({ home, api: origin.serverApi({ url: v.WARIFURI_SERVER_URL, key }), taskId, sessionId, force: values.force === true });
      if (out.problem) {
        process.stderr.write(`warifuri: origin bind: ${out.problem}\n`);
        return 1;
      }
      say(out.bound ? `タスク ${taskId} を会話 ${sessionId} に結びました${out.replaced ? `(前の会話 ${out.replaced.join(', ')} と置き換え)` : ''}` : `タスク ${taskId} は、もうこの会話に結ばれています`);
      return 0;
    } catch (err) {
      process.stderr.write(`warifuri: origin bind: ${err.message}\n`);
      return 1;
    }
  }
  if (sub === 'run') {
    if (cfg.problems.length) {
      process.stderr.write(`warifuri: origin run: ${cfg.problems.join(' / ')}\n`);
      return 1;
    }
    const v = cfg.values;
    const key = readKey(v.WARIFURI_DEVICE_KEY_FILE);
    if (!v.WARIFURI_SERVER_URL || !key) {
      process.stderr.write('warifuri: origin run: サーバーの URL かデバイスの鍵がありません(warifuri connect)\n');
      return 1;
    }
    const api = origin.serverApi({ url: v.WARIFURI_SERVER_URL, key });
    const stamp = () => new Date().toISOString();
    try {
      const out = await origin.runRound({ home, api, selfTest: (c) => origin.selfTest(c, { home }), log: (l) => say(`${stamp()} ${l}`) });
      if (out.asked) say(`${stamp()} ${JSON.stringify(out)}`);
      return 0;
    } catch (err) {
      process.stderr.write(`${stamp()} warifuri: origin run: ${err.message}\n`);
      return 1;
    }
  }
  return usage('origin takes run, check, status, on, off, plist or bind');
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command === 'init') return runInit(rest);
  if (command === 'config') return runConfig(rest);
  if (command === 'import') return runImport(rest);
  if (command === 'key') return runKey(rest);
  if (command === 'oauth') return runOAuth(rest);
  if (command === 'backup') return runBackup(rest);
  if (command === 'serve') return runServe(rest);
  if (command === 'connect') return runConnect(rest);
  if (command === 'secretary') {
    runSecretary(rest).then((code) => {
      process.exitCode = code;
    });
    return undefined;
  }
  if (command === 'google') {
    runGoogle(rest).then((code) => {
      process.exitCode = code;
    });
    return undefined;
  }
  if (command === 'origin') {
    runOrigin(rest).then((code) => {
      process.exitCode = code;
    });
    return undefined;
  }
  if (command === 'hook') {
    if (!['gate', 'stop', 'brief', 'news', 'calendar', 'tools', 'screen'].includes(rest[0])) return usage('hook takes gate, stop, brief, news, calendar, tools or screen');
    runHook(rest);
    return undefined;
  }
  if (command === 'mac-screen' || command === 'screen-wait' || command === 'mac-admin') {
    (command === 'mac-screen' ? runMac(rest) : command === 'mac-admin' ? runAdmin(rest) : runScreenWait(rest)).then((code) => {
      process.exitCode = code;
    });
    return undefined;
  }
  if (command === '--version' || command === '-v') {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (command === '--help' || command === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (command === undefined) return usage();
  return usage(`unknown command: ${command}`);
}

const code = main(process.argv.slice(2));
if (code !== undefined) process.exitCode = code;
