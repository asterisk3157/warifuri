// デスク, put together for the server: the settings (WARIFURI_DESK_*), the state of
// <home>/desk, the worker the secretary's desk tool runs (worker.mjs) and the window the Web
// screens show (relay.mjs). The parts are in this directory; this file only joins them.
//
// createDesk returns null when none of the desk's settings is given. Otherwise:
//   { tool:   whether errands can be asked (the browser tool's address and claude are there),
//     window: whether the window can be shown (its address and both of its users),
//     relay:  what passes the window on (relay.mjs), or null without the window,
//     logins: the logins an errand may ask the person for (logins.mjs), or null without its gate,
//     run({ task, minutes, by, login, signal }): one errand, as worker.mjs's runTask,
//     start({ task, minutes, by, login }): the same, but it goes on without whoever asked; returns the
//             id to wait by,
//     wait(id, ms, signal): what run gives once the errand of that id ended, { result: 'running', id }
//             while it goes on, or null when there is none of that id,
//     read(), take(), give(): the state, the person taking the controls and giving them back,
//     use(state): whether the machine is in use ({ working, recent }, see deskUse),
//     view(state): what the page is told (no pid, no path),
//     stop(): stops the errands running in this process (when the server stops) }

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { findOnPath } from '../client/connect.mjs';
import { readDesk, takeControl, returnControl, deskUse } from './state.mjs';
import { runTask, RESULT_TEXT } from './worker.mjs';
import { createLogins } from './logins.mjs';
import { createDeskRelay, deskConfig, publicDesk } from './relay.mjs';

export const DESK_DIR = 'desk';
// How long the end of an errand asked with start is kept for whoever comes for it.
const KEEP_ENDED_MS = 60 * 60_000;

// home: the data directory. env: the settings (cfg.values). log: one line at a time.
// io: what tests replace (claudeBin, reach, now, alive, kill, ...).
export function createDesk({ home, env = process.env, log = () => {}, io = {} }) {
  const config = deskConfig(env);
  if (!config.given || !home) return null;
  const stateDir = path.join(home, DESK_DIR);
  const claudeBin = io.claudeBin !== undefined ? io.claudeBin : findOnPath('claude');
  const model = (env.WARIFURI_DESK_MODEL ?? '').trim() || 'sonnet';
  const stateIo = { ...io, stateDir };
  const relay = config.relay
    ? createDeskRelay({
      target: config.vnc,
      ownerAuth: config.ownerAuth,
      viewerAuth: config.viewerAuth,
      holder: async () => (await readDesk(stateIo)).holder,
      report: (line) => log(line),
    })
    : null;
  const logins = config.gate ? createLogins({ address: config.gate, log, ...io.logins }) : null;
  // The errands running in this process: a worker is a child of the server, and is stopped with it.
  const running = new Set();
  const started = new Map(); // id -> { ended: a promise of what run gives, at: when it ended, or null }
  const desk = {
    tool: Boolean(config.mcp && claudeBin),
    window: relay !== null,
    relay,
    logins,
    stateDir,
    run: async ({ task, minutes, by, login, signal }) => {
      const stopping = new AbortController();
      const onAbort = () => stopping.abort();
      if (signal?.aborted) stopping.abort();
      signal?.addEventListener('abort', onAbort);
      running.add(stopping);
      try {
        return await runTask({ task, minutes, by, login }, { ...stateIo, logins, settings: { mcp: config.mcp, model }, claudeBin, signal: stopping.signal });
      } finally {
        running.delete(stopping);
        signal?.removeEventListener('abort', onAbort);
      }
    },
    start: (errand) => {
      const now = io.now ?? Date.now;
      for (const [id, s] of started) if (s.at !== null && now() - s.at > KEEP_ENDED_MS) started.delete(id);
      const id = `errand_${randomUUID()}`;
      const entry = { at: null };
      entry.ended = desk.run(errand).catch((err) => {
        log(`desk: an errand failed: ${err.message}`);
        return { result: 'failed', message: RESULT_TEXT.failed };
      }).finally(() => {
        entry.at = now();
      });
      started.set(id, entry);
      return id;
    },
    wait: async (id, ms, signal) => {
      const entry = started.get(id);
      if (!entry) return null;
      let timer;
      let onAbort;
      const later = new Promise((resolve) => {
        timer = setTimeout(resolve, ms, null);
        onAbort = () => resolve(null);
        signal?.addEventListener('abort', onAbort);
      });
      const done = await Promise.race([entry.ended, later]);
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      return done ?? { result: 'running', message: '作業役が動いています', id };
    },
    stop: () => {
      for (const s of running) s.abort();
    },
    read: () => readDesk(stateIo),
    take: () => takeControl(stateIo),
    give: () => returnControl(stateIo),
    use: (state) => deskUse(state, stateIo),
    view: publicDesk,
  };
  return desk;
}
