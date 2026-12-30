// デスク, put together for the server: the settings (WARIFURI_DESK_*), the state of
// <home>/desk, the worker the secretary's desk tool runs (worker.mjs) and the window the Web
// screens show (relay.mjs). The parts are in this directory; this file only joins them.
//
// createDesk returns null when none of the desk's settings is given. Otherwise:
//   { tool:   whether errands can be asked (the browser tool's address and claude are there),
//     window: whether the window can be shown (its address and both of its users),
//     relay:  what passes the window on (relay.mjs), or null without the window,
//     run({ task, minutes, by, signal }): one errand, as worker.mjs's runTask,
//     read(), take(), give(): the state, the person taking the controls and giving them back,
//     use(state): whether the machine is in use ({ working, recent }, see deskUse),
//     view(state): what the page is told (no pid, no path),
//     stop(): stops the errands running in this process (when the server stops) }

import path from 'node:path';
import { findOnPath } from '../client/connect.mjs';
import { readDesk, takeControl, returnControl, deskUse } from './state.mjs';
import { runTask } from './worker.mjs';
import { createDeskRelay, deskConfig, publicDesk } from './relay.mjs';

export const DESK_DIR = 'desk';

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
  // The errands running in this process: a worker is a child of the server, and is stopped with it.
  const running = new Set();
  return {
    tool: Boolean(config.mcp && claudeBin),
    window: relay !== null,
    relay,
    stateDir,
    run: async ({ task, minutes, by, signal }) => {
      const stopping = new AbortController();
      const onAbort = () => stopping.abort();
      if (signal?.aborted) stopping.abort();
      signal?.addEventListener('abort', onAbort);
      running.add(stopping);
      try {
        return await runTask({ task, minutes, by }, { ...stateIo, settings: { mcp: config.mcp, model }, claudeBin, signal: stopping.signal });
      } finally {
        running.delete(stopping);
        signal?.removeEventListener('abort', onAbort);
      }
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
}
