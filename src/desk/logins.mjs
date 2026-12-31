// ログインの許可: an errand that needs a login on the work machine. A gate on that machine holds
// the logins. It signs in only after the person allowed that one errand with a passkey (Face ID
// on a phone), and it checks the signature itself. This file only carries: the ask from the
// errand to the gate, the person's answer from the Web screens (/logins) to the gate, and the
// end of the errand. It never sees a password, and nothing here can stand in for the signature,
// so a wrong word from here, or from any agent, opens nothing.
//
// The gate takes one line of JSON on a connection and answers with one:
//   { op: 'services' }            -> { ok, services: [{ service, title, host, locked, left }] }
//   { op: 'ask', service, why }   -> { ok, id }
//   { op: 'pending' }             -> { ok, asks: [{ id, service, title, host, why, challenge, left, rp, cred }] }
//   { op: 'allow', id, cred, client, auth, sig }  signs in, then { ok, service, left }
//   { op: 'deny', id }, { op: 'done', service }   -> { ok }
// or { ok: false, reason }.

import net from 'node:net';

const REPLY_MAX = 64 * 1024;
const QUICK_MS = 10_000;
const LOGIN_MS = 140_000; // the gate signs in within this
const PRESS_MS = 20_000; // how long a press waits for the login before the page asks again by itself
const POLL_MS = 3000;
const ENDED_MAX = 20;
const FIELD_MAX = 6000;
const WHY_MAX = 200;

// Why a login did not happen, as the page and the report say it.
export const REASON_TEXT = {
  denied: 'ユーザーが断りました',
  expired: '許可がないまま、期限が切れました',
  stopped: '許可の前に止まりました',
  'no-gate': 'ログインの窓口につながりません',
  'no-such-ask': '期限が切れたか、処理が済んだ依頼です',
  'not-allowed': '確認できませんでした',
  'unknown-service': '登録のないサービスです',
  'vault-closed': '保管庫が閉じています',
  busy: 'ほかのログインが許可を待っています',
  resting: '断られた直後なので、少し時間を置いてください',
  'in-use': '同じサイトのログインを、まだ使っています',
  locked: '保管庫のパスワードが違ったため、止めてあります',
  'wrong-password': '保管庫のパスワードが違います',
  'no-item': '保管庫にログインがありません',
  offline: '保管庫のサーバーにつながりません',
  'desk-unreachable': 'デスクの Chrome につながりません',
  moved: '登録と違うアドレスに移されたので、止めました',
  'form-not-found': 'ログインの欄が見つかりません',
  'no-success-page': 'ログインのあとの画面を確かめられませんでした',
  'cookie-not-enough': 'このサイトは、デスクで直接ログインしてください',
};
const textOf = (reason) => REASON_TEXT[reason] ?? 'ログインできませんでした';
const failed = (reason) => ({ ok: false, reason, text: textOf(reason) });

// 127.0.0.1:8446 -> { host, port }, or null. The gate is reached on this machine only.
export function gateAddress(value) {
  const m = /^(127\.0\.0\.1|localhost):(\d{1,5})$/.exec(String(value ?? '').trim());
  const port = m ? Number(m[2]) : 0;
  return port > 0 && port < 65536 ? { host: '127.0.0.1', port } : null;
}

// One question to the gate. Never throws: a gate that is away, or answers nonsense, is no-gate.
export function askGate(address, message, ms = QUICK_MS) {
  return new Promise((resolve) => {
    let got = '';
    let timer;
    const socket = net.connect(address);
    const end = (answer) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    timer = setTimeout(end, ms, failed('no-gate'));
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify(message)}\n`));
    socket.on('data', (d) => {
      got += d;
      if (got.length > REPLY_MAX) end(failed('no-gate'));
    });
    socket.on('error', () => end(failed('no-gate')));
    socket.on('close', () => {
      try {
        const answer = JSON.parse(got);
        end(answer?.ok === true ? answer : failed(typeof answer?.reason === 'string' ? answer.reason : 'no-gate'));
      } catch {
        end(failed('no-gate'));
      }
    });
  });
}

// The words of an ask in the secretary's conversation (and on Discord), with the way to answer it.
export function loginNotice({ id, title, why, left }, publicUrl = null, now = Date.now()) {
  const page = `${(publicUrl ?? '').replace(/\/+$/, '')}/logins`;
  return {
    body: `${title}へのログインが、許可を待っています。${Math.max(1, Math.round(left / 60))}分で締め切ります。\n用事: ${why}\n${page}`,
    data: { desk_login: { id, until: now + left * 1000 } },
  };
}

// address: { host, port } of the gate. onAsk({ id, title, host, why, left }): called when an
// errand waits for the person (cli.mjs sends the notice); it may be set later.
export function createLogins({ address, log = () => {}, pollMs = POLL_MS, pressMs = PRESS_MS, ask = askGate }) {
  const gate = (message, ms) => ask(address, message, ms);
  const waiting = new Map(); // id -> the ask of an errand of this process
  const signing = new Map(); // id -> the promise of the gate's answer to 許可
  const ended = new Map(); // id -> { ok, reason?, text }
  const askers = new Set();
  const wake = () => {
    for (const w of [...askers]) w();
  };
  const settle = (id, answer) => {
    ended.set(id, answer);
    for (const k of [...ended.keys()].slice(0, Math.max(0, ended.size - ENDED_MAX))) ended.delete(k);
    wake();
  };
  const pause = (ms) => new Promise((resolve) => {
    const go = () => {
      clearTimeout(timer);
      askers.delete(go);
      resolve();
    };
    const timer = setTimeout(go, ms);
    askers.add(go);
  });

  const logins = {
    onAsk: null,
    // How many errands of this server wait for the person: for the mark on デスク.
    waiting: () => [...waiting.keys()].filter((id) => !ended.has(id) && !signing.has(id)).length,

    // What /logins draws. id: the ask the page pressed for, whose end it wants to know.
    async view(id = null) {
      const [services, pending] = await Promise.all([gate({ op: 'services' }), gate({ op: 'pending' })]);
      return {
        available: services.ok && pending.ok,
        services: services.ok ? services.services : [],
        asks: pending.ok ? pending.asks : [],
        ended: id && ended.has(id) ? { id, ok: ended.get(id).ok, text: ended.get(id).text } : null,
      };
    },

    // The person's answer. The signature is passed on as it came, and only these fields.
    // Returns { ok, text }, or { running: true } when the login takes longer than a press waits.
    async allow(body) {
      const m = { op: 'allow' };
      for (const k of ['id', 'cred', 'client', 'auth', 'sig']) {
        if (typeof body?.[k] !== 'string' || !body[k] || body[k].length > FIELD_MAX) return failed('not-allowed');
        m[k] = body[k];
      }
      if (!signing.has(m.id)) {
        signing.set(m.id, gate(m, LOGIN_MS).then((r) => {
          const answer = r.ok ? { ok: true, text: 'ログインしました' } : failed(r.reason);
          signing.delete(m.id);
          // A signature that did not fit leaves the ask as it is: it may be tried again. One
          // that comes after the end changes nothing either.
          if (answer.reason !== 'not-allowed' && !ended.has(m.id)) settle(m.id, answer);
          return answer;
        }));
      }
      let timer;
      const later = new Promise((resolve) => {
        timer = setTimeout(resolve, pressMs, { running: true });
      });
      const answer = await Promise.race([signing.get(m.id), later]);
      clearTimeout(timer);
      return answer;
    },
    async deny(id) {
      if (typeof id !== 'string' || !id || id.length > 100) return failed('no-such-ask');
      const r = await gate({ op: 'deny', id });
      if (!r.ok) return failed(r.reason);
      settle(id, failed('denied'));
      return { ok: true, text: '断りました' };
    },

    // For an errand: asks for the login of a service (its name or its title) and waits until the
    // person answered and the gate signed in. stopped(): whether the errand is no longer wanted.
    // Returns { ok: true, service, title, host } or { ok: false, reason, text }.
    async use({ service, why, stopped = async () => false }) {
      const list = await gate({ op: 'services' });
      if (!list.ok) return failed(list.reason);
      const known = list.services.find((s) => s.service === service) ?? list.services.find((s) => s.title === service);
      if (!known) return { ...failed('unknown-service'), text: list.services.length ? `${textOf('unknown-service')}。登録があるのは、${list.services.map((s) => s.title).join('、')}です` : 'ログインの登録がまだありません' };
      const asked = await gate({ op: 'ask', service: known.service, why: [...why].slice(0, WHY_MAX).join('') });
      if (!asked.ok) return failed(asked.reason);
      const { id } = asked;
      waiting.set(id, known);
      try {
        let away = 0;
        for (let first = true; ; first = false) {
          // The end of a login that is under way comes first: signed in, it has to be put away.
          if (signing.has(id)) await signing.get(id);
          if (ended.has(id)) {
            const end = ended.get(id);
            if (!end.ok) return end;
            if (await stopped()) {
              await logins.done(known.service);
              return failed('stopped');
            }
            return { ok: true, service: known.service, title: known.title, host: known.host };
          }
          if (await stopped()) {
            const r = await gate({ op: 'deny', id });
            // Allowed at the same moment: go round once more for its end.
            if (!r.ok && (signing.has(id) || ended.has(id))) continue;
            settle(id, failed('stopped'));
            return failed('stopped');
          }
          const now = await gate({ op: 'pending' });
          if (signing.has(id) || ended.has(id)) continue;
          away = now.ok ? 0 : away + 1;
          const here = now.ok ? now.asks.find((a) => a.id === id) : null;
          if ((now.ok && !here) || away > 5) {
            settle(id, failed(now.ok ? 'expired' : 'no-gate'));
            return failed(now.ok ? 'expired' : 'no-gate');
          }
          if (first && here) {
            try {
              logins.onAsk?.({ id, title: here.title, host: here.host, why: here.why, left: here.left });
            } catch (err) {
              log(`desk: the notice of a login was not sent: ${err.message}`);
            }
          }
          await pause(pollMs);
        }
      } finally {
        waiting.delete(id);
      }
    },

    // The errand ended: the gate signs the site out of the work machine's Chrome. When this does
    // not reach it, the gate does so by itself once its time is up.
    async done(service) {
      for (let i = 0; i < 3; i += 1) {
        const r = await gate({ op: 'done', service });
        if (r.ok || r.reason === 'not-in-use') return true;
        await pause(Math.min(pollMs, 1000));
      }
      log('desk: the gate did not hear that an errand ended; it signs out by itself when its time is up');
      return false;
    },
  };
  return logins;
}
