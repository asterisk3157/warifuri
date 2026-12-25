// Finding entries in the knowledge files (src/knowledge/search.mjs) and search with in: "knowledge"
// through the MCP endpoint. What a scope keeps out is in scope.test.mjs and agent-scope.test.mjs.
// Every name and text is made up.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openLedger, LedgerError } from '../src/ledger/ledger.mjs';
import { createServer } from '../src/server/mcp.mjs';
import { MAX_FILE_BYTES, profileDir, writeNote } from '../src/knowledge/profiles.mjs';
import { markStale, listEntries } from '../src/knowledge/tidy.mjs';
import { searchKnowledge } from '../src/knowledge/search.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warifuri-ksearch-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;
function homeWith(profiles) {
  const home = path.join(root, `home-${(n += 1)}`);
  for (const [profile, files] of Object.entries(profiles)) {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(profileDir(home, profile), name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
  }
  return home;
}
const HOME = {
  研究: {
    'knowledge.md': '# 提出\n\n- 2026-11-01 「本人の言葉」 提出の手順は前の日に確かめる (laptop)\n- 2026-11-05 「未確認」 提出は ＰＤＦ だけらしい (desk)\n',
    'knowledge/発表.md': '- 2026-11-03 「本人の言葉」 発表の手順\n  図を先に見せる\n',
    'procedures/提出.md': '# 提出の流れ\n\n1. 題を書く\n2. 送る\n',
    'inbox.md': '- 2026-11-09 提出の窓口が変わった (laptop / t_1)\n',
    'people.md': '- 提出の担当の人\n',
  },
  趣味: { 'knowledge.md': '- 2026-11-02 提出とは関係のない模型の話\n' },
};

test('searchKnowledge finds entries by every word, two letters too, whatever the width and case', () => {
  const home = homeWith(HOME);
  const at = (text, opts) => searchKnowledge(home, ['研究'], text, opts);
  assert.deepEqual(at('手順').results.map((r) => [r.file, r.heading, r.date, r.mark]), [
    ['knowledge/発表.md', null, '2026-11-03', '本人の言葉'], ['knowledge.md', '提出', '2026-11-01', '本人の言葉'],
  ]);
  assert.deepEqual(at('pdf 提出').results.map((r) => r.mark), ['未確認']);
  assert.match(at('図を先').results[0].text, /発表の手順\n {2}図を先に見せる/);
  // Guesses, the inbox among them, after the rest; people.md is not read.
  assert.deepEqual(at('提出').results.map((r) => r.file), ['knowledge.md', 'knowledge.md', 'procedures/提出.md', 'inbox.md', 'knowledge.md']);
  assert.equal(at('提出').results[3].mark, '未確認');
  assert.deepEqual([at('提出', { limit: 2 }).results.length, at('提出', { limit: 2 }).more], [2, 3]);
  assert.deepEqual(at('.*'), { results: [], more: 0 });
  assert.deepEqual(searchKnowledge(home, ['まだない'], '提出'), { results: [], more: 0 });
  for (const bad of ['', ' 　 ', undefined]) assert.throws(() => at(bad), LedgerError);
});

test('searchKnowledge: what is no longer true goes last, and text past what context returns is found', () => {
  const home = homeWith({ 研究: { 'knowledge.md': `${'- うめ草\n'.repeat(MAX_FILE_BYTES / 8)}- 2026-11-01 締切は金曜\n` } });
  writeNote(home, '研究', { text: '締切は月曜', kind: 'human', now: new Date(2026, 10, 2) });
  const { id } = listEntries(home, '研究', 'knowledge.md').entries.find((e) => e.text.includes('月曜'));
  markStale(home, '研究', { marks: [{ id, until: '2026-11-03' }] });
  assert.deepEqual(searchKnowledge(home, ['研究'], '締切').results.map((r) => [r.date, r.stale]), [['2026-11-01', false], ['2026-11-02', true]]);
});

test('searchKnowledge does not follow a link out of the profile', (t) => {
  const home = homeWith({ 研究: { 'knowledge/a.md': '- 中\n' }, 趣味: { 'knowledge.md': '- 秘密の中\n' } });
  try {
    fs.symlinkSync(path.join(profileDir(home, '趣味'), 'knowledge.md'), path.join(profileDir(home, '研究'), 'knowledge', 'b.md'));
  } catch {
    t.skip('no links here');
    return;
  }
  assert.deepEqual(searchKnowledge(home, ['研究'], '中').results.map((r) => r.file), ['knowledge/a.md']);
});

test('search with in: knowledge reads the profile of the place, and all of them only when asked', async (t) => {
  const home = homeWith(HOME);
  const ledger = openLedger(':memory:');
  ledger.createPlace({ name: 'lab', profile: '研究', paths: [{ device: 'laptop', path: '/home/alex/lab' }] }, { actor: 'human' });
  const { key } = ledger.issueKey('laptop', { actor: 'human' });
  const server = createServer({ ledger, home, secretary: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = new Client({ name: 'test', version: '0.0.0' });
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    ledger.close();
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  const find = async (args) => {
    const res = await client.callTool({ name: 'search', arguments: { text: '提出', ...args } });
    return res.isError ? res.content[0].text : [...new Set(res.structuredContent.results.map((r) => r.profile))].sort();
  };
  assert.deepEqual(await find({ in: 'knowledge', place: '/home/alex/lab/deep' }), ['研究']);
  assert.deepEqual(await find({ in: 'knowledge', profile: '趣味' }), ['趣味']);
  assert.deepEqual(await find({ in: 'knowledge', all_profiles: true }), ['研究', '趣味']);
  assert.deepEqual(await find({}), []); // titles, as before
  assert.match(await find({ in: 'knowledge' }), /place か profile/);
  assert.match(await find({ in: 'knowledge', profile: '趣味', all_profiles: true }), /どちらか一方/);
  assert.match(await find({ profile: '趣味' }), /in: "knowledge"/);
});
