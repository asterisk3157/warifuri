// The Mac's screen made light for a phone (src/client/mac-lighter.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { Incoming, lighten, readZrle, writeZrle } from '../src/client/mac-lighter.mjs';

const grey = (v) => v | (v << 8) | (v << 16);
const until = async (f) => {
  for (const end = Date.now() + 4000; Date.now() < end;) {
    if (f()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('not in time');
};

test('ZRLE: what is written is read back, for one, a few and many colours', () => {
  const [w, h] = [150, 70];
  for (const colours of [1, 2, 3, 9, 16, 17, 900]) {
    const px = Uint32Array.from({ length: w * h }, (_, i) => ((i * 7919) % colours) * 4099);
    const back = new Uint32Array(w * h);
    readZrle(writeZrle(px, w, 0, 0, w, h), back, w, 0, 0, w, h);
    assert.deepEqual(back, px, `${colours} colours`);
  }
});

test('ZRLE: the run-length tiles of a server', () => {
  const px = new Uint32Array(20);
  readZrle(Buffer.from([128, 1, 0, 0, 14, 2, 0, 0, 4]), px, 5, 0, 0, 5, 4);
  assert.deepEqual([...px], [...Array(15).fill(1), ...Array(5).fill(2)]);
  readZrle(Buffer.from([130, 9, 0, 0, 8, 0, 0, 0, 129, 18]), px, 5, 0, 0, 5, 4);
  assert.deepEqual([...px], [9, ...Array(19).fill(8)]);
  assert.throws(() => readZrle(Buffer.from([0, 1, 2]), px, 5, 0, 0, 5, 4), /early/);
});

// A Mac of 256x128 with two pixels a point, and a phone, without connections between them.
async function pair(scale = 2, first = {}) {
  const toMac = [];
  const toPhone = [];
  const mac = { in: new Incoming(), out: (b) => { toMac.push(Buffer.from(b)); } };
  const phone = { in: new Incoming(), out: (b) => { toPhone.push(Buffer.from(b)); } };
  const ended = lighten({ mac, phone, scaleOf: () => scale });
  const say = (b) => mac.in.push(Buffer.from(b));
  const press = (b) => phone.in.push(Buffer.from(b));
  say('RFB 003.889\n'); press('RFB 003.008\n');
  say([1, first.type ?? 1]); press([first.type ?? 1]);
  if (first.type) return { say, press, toMac, toPhone, mac, phone, ended };
  say([0, 0, 0, 0]); press([1]);
  const init = Buffer.alloc(27, 'M');
  init.writeUInt16BE(256, 0); init.writeUInt16BE(128, 2); init.writeUInt32BE(3, 20);
  say(init);
  await until(() => toPhone.length === 5);
  assert.deepEqual([toPhone[4].readUInt16BE(0), toPhone[4].readUInt16BE(2)], [256 / scale, 128 / scale]);
  toMac.length = toPhone.length = 0;
  const pack = zlib.createDeflate();
  // One rectangle of one colour, as ZRLE.
  const paint = async (x, y, w, h, c) => {
    const px = new Uint32Array(w * h).fill(c);
    const packed = [];
    const take = (d) => packed.push(d);
    pack.on('data', take);
    await new Promise((r) => { pack.write(writeZrle(px, w, 0, 0, w, h)); pack.flush(zlib.constants.Z_SYNC_FLUSH, r); });
    await new Promise((r) => { setImmediate(r); });
    pack.off('data', take);
    const data = Buffer.concat(packed);
    const b = Buffer.alloc(20);
    b[3] = 1;
    [x, y, w, h].forEach((v, i) => b.writeUInt16BE(v, 4 + 2 * i));
    b.writeUInt32BE(16, 12); b.writeUInt32BE(data.length, 16);
    say(Buffer.concat([b, data]));
  };
  // The phone's side: the rectangles of the next update, unpacked.
  const open = zlib.createInflate();
  const px = new Uint32Array(256 * 128);
  const next = async () => {
    await until(() => toPhone.length);
    const b = toPhone.shift();
    const list = [];
    for (let at = 4, n = b.readUInt16BE(2); n > 0; n -= 1) {
      const [x, y, w, h, e] = [b.readUInt16BE(at), b.readUInt16BE(at + 2), b.readUInt16BE(at + 4), b.readUInt16BE(at + 6), b.readInt32BE(at + 8)];
      at += 12;
      list.push([x, y, w, h, e]);
      if (e !== 16) continue;
      const len = b.readUInt32BE(at);
      const plain = await new Promise((r) => { open.once('data', r); open.write(b.subarray(at + 4, at + 4 + len)); });
      readZrle(plain, px, 256, x, y, w, h);
      at += 4 + len;
    }
    return list;
  };
  const request = (more) => press([3, more ? 1 : 0, 0, 0, 0, 0, 0, 128, 0, 64]);
  return { say, press, paint, next, request, px, toMac, toPhone, mac, phone, ended };
}

test('half the size, and then the tiles that changed', async () => {
  const p = await pair();
  p.request(false);
  await until(() => p.toMac.length);
  assert.deepEqual([...p.toMac.shift()], [3, 0, 0, 0, 0, 0, 1, 0, 0, 128], 'the whole of the Mac');
  await p.paint(0, 0, 256, 128, grey(255));
  assert.deepEqual(await p.next(), [[0, 0, 128, 64, 16]]);
  assert.equal(p.px[0], grey(255), 'white stays white');
  p.request(true);
  await until(() => p.toMac.length);
  p.toMac.length = 0;
  // Painted again as it was: nothing for the phone, and the Mac is asked again.
  await p.paint(0, 0, 256, 128, grey(255));
  await until(() => p.toMac.length);
  assert.equal(p.toMac.shift()[1], 1);
  assert.equal(p.toPhone.length, 0);
  await p.paint(200, 10, 8, 8, 0);
  assert.deepEqual(await p.next(), [[64, 0, 64, 64, 16]]);
  assert.equal(p.px[5 * 256 + 100], 0);
  // Came while the phone did not ask: kept for its next request.
  await p.paint(0, 0, 2, 2, 0);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(p.toPhone.length, 0);
  p.request(true);
  assert.deepEqual(await p.next(), [[0, 0, 64, 64, 16]]);
  p.mac.in.end();
  const did = await p.ended;
  assert.equal(did.error, undefined);
  assert.equal(did.frames, 3);
});

test('the pointer is counted over, keys are not touched, and the wishes are the ones it can read', async () => {
  const p = await pair();
  p.press([5, 1, 0, 100, 0, 50]);
  p.press([4, 1, 0, 0, 0, 0, 0, 97]);
  p.press([2, 0, 0, 1, 0, 0, 0, 7]);
  p.press([0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16, 0, 0, 0]);
  await until(() => p.toMac.length === 4);
  assert.deepEqual([...p.toMac[0]], [5, 1, 0, 200, 0, 100]);
  assert.deepEqual([...p.toMac[1]], [4, 1, 0, 0, 0, 0, 0, 97]);
  assert.deepEqual([0, 1, 2, 3].map((i) => p.toMac[2].readInt32BE(4 + 4 * i)), [16, 6, 0, -223]);
  p.say([2]);
  await until(() => p.toPhone.length);
  assert.deepEqual([...p.toPhone[0]], [2]);
  p.say([99]);
  assert.match((await p.ended).error, /message 99/);
});

test('the Mac\'s screen takes another size', async () => {
  const p = await pair(1);
  p.request(true);
  p.say([0, 0, 0, 1, 0, 0, 0, 0, 0, 100, 0, 80, 0xff, 0xff, 0xff, 0x21]);
  const list = await p.next();
  assert.deepEqual(list[0], [0, 0, 100, 80, -223]);
  await until(() => p.toMac.some((b) => b[0] === 3 && b[1] === 0 && b.readUInt16BE(6) === 100));
});

test('a login it does not know passes through whole', async () => {
  const p = await pair(2, { type: 2 });
  p.say('challenge');
  await until(() => Buffer.concat(p.toPhone).toString('latin1').endsWith('challenge'));
  p.press('answer');
  await until(() => Buffer.concat(p.toMac).toString('latin1').endsWith('answer'));
  p.mac.in.end();
  assert.equal((await p.ended).whole, true);
});
