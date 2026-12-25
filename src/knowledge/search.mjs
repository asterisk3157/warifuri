// Finding entries in the profiles' knowledge files (原則18, 20, 22). The files stay the only copy:
// each search reads them, so nothing has to be kept in step with them.

import path from 'node:path';
import { LedgerError } from '../ledger/ledger.mjs';
import { FOLDERS, MARK_HUMAN, MARK_UNCONFIRMED, listFolder, profileDir, readCapped } from './profiles.mjs';
import { MARK_STALE, MAX_TIDY_BYTES, parseEntries } from './tidy.mjs';

const INBOX = 'inbox.md';
const HEAD = new RegExp(`^[-*] (?:(\\d{4}-\\d{2}-\\d{2}) )?(?:「(${MARK_HUMAN}|${MARK_UNCONFIRMED})」)?`, 'u');
const loose = (s) => s.normalize('NFKC').toLowerCase();

// The files of a profile that are searched: [{ name, file }]. People are not here (people finds them).
function filesOf(home, profile) {
  const dir = profileDir(home, profile);
  const inFolder = (folder) => {
    const { names, onDisk } = listFolder(path.join(dir, folder));
    return names.map((n) => ({ name: `${folder}/${n}`, file: path.join(dir, folder, onDisk.get(n)) }));
  };
  return [{ name: 'knowledge.md', file: path.join(dir, 'knowledge.md') }, ...FOLDERS.flatMap(inFolder), { name: INBOX, file: path.join(dir, INBOX) }];
}

// The entries that hold every word of text, in any order; width and case do not matter:
// { results: [{ profile, file, heading, date, mark, stale, text }], more (found past limit) }.
// mark: 本人の言葉, 未確認 (everything in the inbox too) or null. What is no longer true goes last,
// guesses before it, and the newest first within each.
export function searchKnowledge(home, profiles, text, { limit = 20 } = {}) {
  const words = loose(String(text ?? '')).split(/\s+/u).filter(Boolean);
  if (!words.length) throw new LedgerError(['探す言葉(text)がありません']);
  const found = [];
  for (const profile of profiles) {
    for (const { name, file } of filesOf(home, profile)) {
      const read = readCapped(file, MAX_TIDY_BYTES);
      if (!read) continue;
      let heading = null;
      for (const e of parseEntries(read.text).entries) {
        if (e.kind === 'heading') heading = e.text.replace(/^#+\s*/, '');
        const body = loose(e.text);
        if (!words.every((w) => body.includes(w))) continue;
        const [, date = null, mark = null] = (e.kind === 'item' && HEAD.exec(e.text)) || [];
        found.push({
          profile, file: name, heading: e.kind === 'heading' ? null : heading, date,
          mark: name === INBOX ? MARK_UNCONFIRMED : mark,
          stale: new RegExp(`^\\s+「${MARK_STALE}」`, 'mu').test(e.text),
          text: e.text,
        });
      }
    }
  }
  const rank = (r) => (r.stale ? 2 : r.mark === MARK_UNCONFIRMED ? 1 : 0);
  found.sort((a, b) => rank(a) - rank(b) || (b.date ?? '').localeCompare(a.date ?? ''));
  return { results: found.slice(0, limit), more: Math.max(0, found.length - limit) };
}
