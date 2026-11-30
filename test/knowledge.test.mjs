// Tests for a profile's knowledge (src/knowledge/profiles.mjs) and the context and note tools,
// and close with learned, through the MCP endpoint: folder names that are safe on every disk,
// names that cannot reach outside the profile, the caps, and where each kind of note goes.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openLedger, LedgerError } from '../src/ledger/ledger.mjs';
import { createServer } from '../src/server/mcp.mjs';
import {
  profileFolder, profileName, profileDir, readContext, writeNote, secretaryConfigured,
  MAX_FILE_BYTES, MAX_LIST, MAX_NOTE_CHARS, RECORD_TEXT_CHARS,
} from '../src/knowledge/profiles.mjs';

const ACTOR = { actor: 'human' };
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warifuri-knowledge-'));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
let n = 0;
const freshHome = () => {
  const home = path.join(tmpRoot, `home-${(n += 1)}`);
  fs.mkdirSync(path.join(home, 'profiles'), { recursive: true });
  return home;
};

test('profileFolder keeps plain and Japanese names, and escapes what a disk would not take', () => {
  const cases = [
    ['hobby', 'hobby'],
    ['研究', '研究'],
    ['サークル 2026', 'サークル 2026'],
    ['a/b', 'a%2Fb'],
    ['a\\b', 'a%5Cb'],
    ['..', '%2E%2E'],
    ['.', '%2E'],
    ['.hidden', '%2Ehidden'],
    ['name.', 'name%2E'],
    [' pad ', '%20pad%20'],
    ['50%', '50%25'],
    ['a:b*c?d"e<f>g|h', 'a%3Ab%2Ac%3Fd%22e%3Cf%3Eg%7Ch'],
    ['tab\there', 'tab%09here'],
    ['CON', '%43ON'],
    ['nul.txt', '%6Eul.txt'],
    ['Com1', '%43om1'],
    ['LPT¹', '%4CPT¹'],
    ['console', 'console'],
  ];
  for (const [name, folder] of cases) {
    assert.equal(profileFolder(name), folder, name);
    assert.equal(profileName(folder), name.normalize('NFC'), folder);
  }
  // A name typed in NFD (as a Mac may give it) gets the same folder as the NFC one.
  assert.equal(profileFolder('ガ'.normalize('NFD')), profileFolder('ガ'));
});

test('profileFolder refuses an empty name and one too long for a folder', () => {
  for (const bad of ['', '   ', undefined, 3]) assert.throws(() => profileFolder(bad), LedgerError);
  assert.equal(profileFolder('あ'.repeat(85)), 'あ'.repeat(85)); // 255 bytes
  assert.throws(() => profileFolder('あ'.repeat(86)), /長すぎます/);
  assert.throws(() => profileFolder('/'.repeat(86)), /長すぎます/);
});

test('profileDir stays directly inside profiles/ whatever the name', () => {
  const home = freshHome();
  const base = path.resolve(home, 'profiles');
  for (const name of ['..', '../..', '../../etc', 'a/../../b', '/abs', 'C:\\x', '..\\..', '%2E%2E']) {
    assert.equal(path.dirname(profileDir(home, name)), base, name);
  }
});

test('readContext reads only files listed in knowledge/ and procedures/', (t) => {
  const home = freshHome();
  const dir = profileDir(home, '研究');
  fs.mkdirSync(path.join(dir, 'knowledge'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'procedures'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'people.md'), '- 指導教員: 山田さん\n');
  fs.writeFileSync(path.join(dir, 'knowledge', '装置.md'.normalize('NFD')), '装置の決まり\n');
  fs.writeFileSync(path.join(dir, 'knowledge', '.hidden.md'), 'no\n');
  fs.mkdirSync(path.join(dir, 'knowledge', 'sub'));
  fs.writeFileSync(path.join(dir, 'procedures', '提出.md'), '1. 出す\n');
  fs.writeFileSync(path.join(home, 'secret.txt'), 'outside\n');
  if (process.platform !== 'win32') fs.symlinkSync(path.join(home, 'secret.txt'), path.join(dir, 'knowledge', 'link.md'));

  const ctx = readContext(home, '研究');
  assert.equal(ctx.exists, true);
  assert.equal(ctx.people_md.text, '- 指導教員: 山田さん\n');
  assert.equal(ctx.knowledge, null);
  assert.equal(ctx.inbox, null);
  fs.writeFileSync(path.join(dir, 'inbox.md'), '- 2026-10-24 気づき (laptop)\n');
  assert.equal(readContext(home, '研究').inbox.text, '- 2026-10-24 気づき (laptop)\n');
  assert.throws(() => readContext(home, '研究', { name: 'inbox.md' }), /ありません/);
  assert.deepEqual(ctx.files, { knowledge: ['knowledge/装置.md'], procedures: ['procedures/提出.md'] });

  assert.equal(readContext(home, '研究', { name: 'knowledge/装置.md' }).text, '装置の決まり\n');
  assert.equal(readContext(home, '研究', { name: 'procedures/提出.md' }).text, '1. 出す\n');
  for (const bad of [
    'people.md', '../people.md', 'knowledge/../people.md', 'knowledge/../../secret.txt', '../../secret.txt',
    '/etc/passwd', 'knowledge', 'knowledge/', 'knowledge/sub', 'knowledge/.hidden.md', 'knowledge/link.md',
    'procedures/提出.md/x', 'other/提出.md', 'knowledge\\..\\people.md',
  ]) {
    assert.throws(() => readContext(home, '研究', { name: bad }), /ありません/, bad);
  }
  // A profile with no folder yet reads as empty.
  const none = readContext(home, 'まだない');
  assert.deepEqual([none.exists, none.people_md, none.knowledge, none.files.knowledge], [false, null, null, []]);
  t.diagnostic('ok');
});

test('readContext caps the text and the listings', () => {
  const home = freshHome();
  const dir = profileDir(home, 'big');
  fs.mkdirSync(path.join(dir, 'procedures'), { recursive: true });
  // Three-byte characters, so the cap falls in the middle of one.
  fs.writeFileSync(path.join(dir, 'knowledge.md'), 'あ'.repeat(MAX_FILE_BYTES));
  fs.writeFileSync(path.join(dir, 'people.md'), 'short\n');
  for (let i = 0; i < MAX_LIST + 5; i += 1) fs.writeFileSync(path.join(dir, 'procedures', `p${String(i).padStart(3, '0')}.md`), '');
  const ctx = readContext(home, 'big');
  assert.equal(ctx.knowledge.truncated, true);
  assert.equal(ctx.knowledge.bytes, MAX_FILE_BYTES * 3);
  assert.ok(Buffer.byteLength(ctx.knowledge.text) <= MAX_FILE_BYTES);
  assert.doesNotMatch(ctx.knowledge.text, /\uFFFD/);
  assert.equal(ctx.people_md.truncated, false);
  assert.equal(ctx.files.procedures.length, MAX_LIST);
  assert.equal(ctx.more.procedures, 5);
});

test('writeNote appends, keeps what is there, and marks each kind', () => {
  const home = freshHome();
  const now = new Date(2026, 9, 24, 12);
  fs.mkdirSync(profileDir(home, 'hobby'));
  fs.writeFileSync(path.join(profileDir(home, 'hobby'), 'knowledge.md'), '# hobby\nno newline');
  writeNote(home, 'hobby', { text: '朝に走る', kind: 'human', now });
  writeNote(home, 'hobby', { text: 'line one\r\nline two', kind: 'agent', from: { device: 'laptop', task: 't1' }, now });
  writeNote(home, 'hobby', { text: 'to sort', kind: 'agent', secretary: true, now });
  const dir = profileDir(home, 'hobby');
  assert.equal(
    fs.readFileSync(path.join(dir, 'knowledge.md'), 'utf8'),
    '# hobby\nno newline\n- 2026-10-24 「本人の言葉」 朝に走る\n- 2026-10-24 「未確認」 line one\n  line two (laptop / t1)\n',
  );
  assert.equal(fs.readFileSync(path.join(dir, 'inbox.md'), 'utf8'), '- 2026-10-24 to sort\n');
  assert.throws(() => writeNote(home, 'hobby', { text: ' ', kind: 'human' }), /空です/);
  assert.throws(() => writeNote(home, 'hobby', { text: 'x'.repeat(MAX_NOTE_CHARS + 1), kind: 'human' }), /4000 文字まで/);
  assert.throws(() => writeNote(home, 'hobby', { text: 'x', kind: 'guess' }), /kind は/);
});

test('writeNote: the secretary\'s sorted notes skip the inbox', () => {
  const home = freshHome();
  const now = new Date(2026, 10, 9, 12);
  writeNote(home, '研究', { text: '発表は15分', kind: 'agent', secretary: true, sorted: true, now });
  const dir = profileDir(home, '研究');
  assert.ok(!fs.existsSync(path.join(dir, 'inbox.md')));
  assert.ok(!fs.existsSync(path.join(dir, 'people.md')));
  assert.equal(fs.readFileSync(path.join(dir, 'knowledge.md'), 'utf8'), '- 2026-11-09 「未確認」 発表は15分\n');
});

test('secretaryConfigured reads plugins.yaml', () => {
  const home = freshHome();
  assert.equal(secretaryConfigured(home), false);
  for (const [text, on] of [
    ['plugins:\n  - secretary\n', true],
    ['secretary:\n  harness: x\n', true],
    ['- name: secretary # nightly\n', true],
    ['plugins:\n  - schedule\n', false],
    ['# - secretary\n', false],
    ['- secretary-notes\n', false],
  ]) {
    fs.writeFileSync(path.join(home, 'plugins.yaml'), text);
    assert.equal(secretaryConfigured(home), on, text);
  }
});

// A server with a data directory, a place of the profile 研究 on the laptop, one with no
// profile, and the laptop's key.
async function start(t, { secretary, home = freshHome(), withHome = true } = {}) {
  const ledger = openLedger(':memory:');
  const lab = ledger.createPlace({ name: 'lab', profile: '研究', paths: [{ device: 'laptop', path: '/home/alex/lab' }] }, ACTOR);
  const loose = ledger.createPlace({ name: 'loose', paths: [{ device: 'laptop', path: '/home/alex/loose' }] }, ACTOR);
  const key = ledger.issueKey('laptop', ACTOR).key;
  const server = createServer({ ledger, ...(withHome ? { home } : {}), ...(secretary === undefined ? {} : { secretary }) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  }));
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    ledger.close();
  });
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    return { res, text: res.content[0].text, data: res.isError ? null : JSON.parse(res.content[0].text) };
  };
  return { ledger, home, call, places: { lab, loose }, dir: profileDir(home, '研究') };
}

test('context by place directory, place id or profile, and one file by name', async (t) => {
  const { call, places, dir } = await start(t);
  fs.mkdirSync(path.join(dir, 'procedures'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'knowledge.md'), '- 締切は金曜\n');
  fs.writeFileSync(path.join(dir, 'procedures', 'release.md'), 'step\n');

  const byDir = (await call('context', { place: '/home/alex/lab/src' })).data;
  assert.equal(byDir.profile, '研究');
  assert.equal(byDir.knowledge.text, '- 締切は金曜\n');
  assert.deepEqual(byDir.files.procedures, ['procedures/release.md']);
  assert.equal((await call('context', { place: places.lab.id })).data.profile, '研究');
  assert.equal((await call('context', { profile: '研究', place: places.loose.id })).data.knowledge.text, '- 締切は金曜\n');
  assert.equal((await call('context', { profile: '研究', name: 'procedures/release.md' })).data.text, 'step\n');

  const refusals = [
    [{ profile: '研究', name: '../knowledge.md' }, /ありません/],
    [{ place: '/elsewhere' }, /どの作業フォルダにも入っていません.*もう一度 context/],
    [{ place: places.loose.id }, /プロフィールが付いていません/],
    [{}, /place か profile/],
  ];
  for (const [args, pattern] of refusals) {
    const { res, text } = await call('context', args);
    assert.equal(res.isError, true, JSON.stringify(args));
    assert.match(text, pattern);
  }
});

test('note: human words go to knowledge.md at once; an agent note is 未確認 without a secretary', async (t) => {
  const { ledger, call, dir } = await start(t);
  const human = (await call('note', { place: '/home/alex/lab', text: '共有フォルダは触らない', kind: 'human' })).data;
  assert.deepEqual([human.profile, human.file, human.mark], ['研究', 'knowledge.md', '本人の言葉']);
  const agent = (await call('note', { profile: '研究', text: 'ビルドは 3 分かかる', kind: 'agent' })).data;
  assert.deepEqual([agent.file, agent.mark], ['knowledge.md', '未確認']);
  const text = fs.readFileSync(path.join(dir, 'knowledge.md'), 'utf8');
  assert.match(text, /^- \d{4}-\d{2}-\d{2} 「本人の言葉」 共有フォルダは触らない \(laptop\)\n- \d{4}-\d{2}-\d{2} 「未確認」 ビルドは 3 分かかる \(laptop\)\n$/);
  assert.equal(fs.existsSync(path.join(dir, 'inbox.md')), false);

  const recs = ledger.records('研究');
  assert.deepEqual(recs.map((r) => [r.entity, r.action, r.actor, r.device, r.changes.kind, r.changes.file]), [
    ['knowledge', 'note', 'device-key', 'laptop', 'human', 'knowledge.md'],
    ['knowledge', 'note', 'device-key', 'laptop', 'agent', 'knowledge.md'],
  ]);
  assert.equal(recs[0].changes.text, '共有フォルダは触らない');
});

test('note: with a secretary, an agent note goes to inbox.md and human words still to knowledge.md', async (t) => {
  const home = freshHome();
  fs.writeFileSync(path.join(home, 'plugins.yaml'), 'plugins:\n  - secretary\n');
  const { call, dir } = await start(t, { home });
  assert.equal((await call('note', { profile: '研究', text: 'a guess', kind: 'agent' })).data.file, 'inbox.md');
  assert.equal((await call('note', { profile: '研究', text: 'said so', kind: 'human' })).data.file, 'knowledge.md');
  assert.match(fs.readFileSync(path.join(dir, 'inbox.md'), 'utf8'), /^- \d{4}-\d{2}-\d{2} a guess \(laptop\)\n$/);

  // About a person: straight to the people, an agent's marked 未確認, even with a secretary.
  const humanNote = await call('note', { profile: '研究', text: '田中先生: 図を先に見る', kind: 'human', people: true });
  assert.deepEqual([humanNote.data.to, humanNote.data.mark, humanNote.data.person], ['people', '本人の言葉', null]);
  const agentNote = await call('note', { profile: '研究', text: '田中先生は朝が早い', kind: 'agent', people: true });
  assert.deepEqual([agentNote.data.to, agentNote.data.mark], ['people', '未確認']);
  assert.equal(fs.existsSync(path.join(dir, 'people.md')), false);

  // The secretary option of createApp wins over plugins.yaml.
  const off = await start(t, { home, secretary: false });
  assert.equal((await off.call('note', { profile: '研究', text: 'another', kind: 'agent' })).data.file, 'knowledge.md');
});

test('note: a long note is recorded by its start, length and hash; past the cap it is refused', async (t) => {
  const { ledger, call } = await start(t);
  const long = 'あ'.repeat(RECORD_TEXT_CHARS + 1);
  assert.equal((await call('note', { profile: 'hobby', text: long, kind: 'human' })).res.isError, undefined);
  const rec = ledger.records('hobby')[0].changes;
  assert.equal(rec.text, undefined);
  assert.equal(rec.chars, RECORD_TEXT_CHARS + 1);
  assert.equal(rec.excerpt.length, 200);
  assert.match(rec.sha256, /^[0-9a-f]{64}$/);

  const { res, text } = await call('note', { profile: 'hobby', text: 'x'.repeat(MAX_NOTE_CHARS + 1), kind: 'human' });
  assert.equal(res.isError, true);
  assert.match(text, /^書けませんでした。\n- 1回に書けるのは 4000 文字まで/);
  assert.equal(ledger.records('hobby').length, 1);
});

test('context and note refuse when the server has no data directory', async (t) => {
  const { call } = await start(t, { withHome: false });
  for (const [name, args] of [['context', { profile: '研究' }], ['note', { profile: '研究', text: 'x', kind: 'human' }]]) {
    const { res, text } = await call(name, args);
    assert.equal(res.isError, true);
    assert.match(text, /プロフィールのフォルダが設定されていません/);
  }
});

test('close with learned writes an agent note to the profile of the task, and keeps the record', async (t) => {
  const { ledger, call, places, dir } = await start(t);
  const task = (await call('create_task', { title: 'Measure', mode: 'ai_worker', place_id: places.lab.id })).data;
  const closed = (await call('close', { id: task.id, state: 'done', result: 'measured', learned: '測定は朝のほうが安定する' })).data;
  assert.equal(closed.state, 'done');
  assert.deepEqual(closed.noted, { profile: '研究', file: 'knowledge.md', mark: '未確認' });
  assert.match(fs.readFileSync(path.join(dir, 'knowledge.md'), 'utf8'), new RegExp(`「未確認」 測定は朝のほうが安定する \\(laptop / ${task.id}\\)\\n$`));
  const closeRec = ledger.records(task.id).at(-1);
  assert.deepEqual(closeRec.changes.learned, { before: null, after: '測定は朝のほうが安定する' });
  assert.equal(ledger.records('研究')[0].changes.task, task.id);

  // A goal's tasks take the goal's profile.
  const goal = (await call('create_goal', { title: 'Paper', mode: 'ai_worker', profile: 'hobby' })).data;
  const inGoal = (await call('create_task', { title: 'Draft', mode: 'ai_worker', goal_id: goal.id, place_id: places.lab.id })).data;
  assert.equal((await call('close', { id: inGoal.id, state: 'done', result: 'ok', learned: 'x' })).data.noted.profile, 'hobby');

  // With no profile, the close still happens and the learned stays in its record only.
  const loose = (await call('create_task', { title: 'Loose', mode: 'ai_worker', place_id: places.loose.id })).data;
  const looseClosed = (await call('close', { id: loose.id, state: 'discarded', reason: 'no need', learned: 'y' })).data;
  assert.equal(looseClosed.state, 'discarded');
  assert.match(looseClosed.noted.skipped, /プロフィールが分からない/);
  assert.equal(ledger.records(loose.id).at(-1).changes.learned.after, 'y');

  // learned_people goes to the people of the profile, apart from learned.
  const meet = (await call('create_task', { title: 'Meet', mode: 'ai_worker', place_id: places.lab.id })).data;
  const met = (await call('close', { id: meet.id, state: 'done', result: 'met', learned: '議事録は当日中に回す', learned_people: '田中先生: 図を先に見る' })).data;
  assert.equal(met.noted_people.length, 1);
  assert.deepEqual([met.noted_people[0].profile, met.noted_people[0].person], ['研究', null]);
  const waiting = ledger.people.list({ profile: '研究' }).unassigned;
  assert.deepEqual(waiting.map((f) => [f.text, f.mark, f.source]), [['田中先生: 図を先に見る', '未確認', `laptop / ${meet.id}`]]);
  assert.equal(fs.existsSync(path.join(dir, 'people.md')), false);

  // Without learned, close answers as before.
  const plain = (await call('create_task', { title: 'Plain', mode: 'ai_worker', place_id: places.lab.id })).data;
  assert.equal('noted' in (await call('close', { id: plain.id, state: 'done', result: 'ok' })).data, false);
});

test('rename_profile moves the folder and every use of the name; delete_profile removes only an empty one', async (t) => {
  const { ledger, home, call, places, dir } = await start(t);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'knowledge.md'), '- 締切は金曜\n');
  const goal = ledger.createGoal({ title: '論文', profile: '研究', mode: 'ai_worker' }, ACTOR);
  ledger.addDevice('muse', ACTOR);
  ledger.setDeviceScope('muse', { profiles: ['研究', '仕事'], hide: { 研究: ['people'] } }, ACTOR);
  ledger.setSettings('week', { slots: JSON.stringify([{ days: 'weekdays', start: '09:00', end: '12:00', place: '研究室', profile: '研究' }]) }, ACTOR);
  ledger.people.create({ name: '田中先生' }, { profile: '研究' }, ACTOR);

  assert.match((await call('rename_profile', { profile: '研究', to: 'ゼミ' })).text, /本人が決めます/);
  assert.match((await call('rename_profile', { profile: 'ない', to: 'ゼミ', by_person: true })).text, /ありません/);
  const out = (await call('rename_profile', { profile: '研究', to: 'ゼミ', by_person: true })).data;
  assert.deepEqual([out.profile, out.before, out.folder], ['ゼミ', '研究', true]);
  assert.deepEqual(out.moved.devices, ['muse']);
  assert.equal(fs.readFileSync(path.join(profileDir(home, 'ゼミ'), 'knowledge.md'), 'utf8'), '- 締切は金曜\n');
  assert.equal(fs.existsSync(dir), false);
  assert.equal(ledger.get(goal.id).profile, 'ゼミ');
  assert.equal(ledger.listPlaces().find((p) => p.id === places.lab.id).profile, 'ゼミ');
  assert.deepEqual(ledger.deviceScope('muse'), { profiles: ['ゼミ', '仕事'], hide: { ゼミ: ['people'] }, write: ledger.deviceScope('muse').write, write_profiles: null });
  assert.equal(JSON.parse(ledger.getSettings('week').slots)[0].profile, 'ゼミ');
  assert.equal(ledger.profileUsage('研究').empty, true);
  assert.equal(ledger.profileUsage('ゼミ').people, 1);
  // The new name must be free: two profiles are not merged.
  fs.mkdirSync(profileDir(home, '仕事'), { recursive: true });
  assert.match((await call('rename_profile', { profile: 'ゼミ', to: '仕事', by_person: true })).text, /もうあります/);

  // A profile with something left is not deleted; what is left is named.
  const left = (await call('delete_profile', { profile: 'ゼミ', by_person: true })).text;
  for (const re of [/まだ中身がある/, /ゴールが 1 件/, /作業フォルダが 1 件/, /人が 1 件/, /週の型の枠が 1 件/, /外の AI の範囲/, /knowledge\.md/]) assert.match(left, re);
  assert.equal(fs.existsSync(profileDir(home, 'ゼミ')), true);
  assert.match((await call('delete_profile', { profile: '仕事' })).text, /本人が決めます/);

  // An empty one (profile.yaml and a blank inbox only) is moved to profiles/.deleted.
  fs.writeFileSync(path.join(profileDir(home, '仕事'), 'profile.yaml'), 'color: "#123456"\n');
  fs.writeFileSync(path.join(profileDir(home, '仕事'), 'inbox.md'), '\n');
  ledger.setDeviceScope('muse', { profiles: ['ゼミ'] }, ACTOR);
  const del = (await call('delete_profile', { profile: '仕事', by_person: true })).data;
  assert.equal(del.profile, '仕事');
  assert.match(del.folder, /^profiles\/\.deleted\/仕事\./);
  assert.equal(fs.existsSync(profileDir(home, '仕事')), false);
  assert.equal(fs.existsSync(path.join(home, del.folder, 'profile.yaml')), true);
  assert.deepEqual((await call('profile')).data.profiles.map((p) => p.profile), ['ゼミ']);
  assert.match((await call('delete_profile', { profile: '仕事', by_person: true })).text, /ありません/);
  assert.deepEqual(ledger.records('仕事').map((r) => r.action), ['delete']);
});
