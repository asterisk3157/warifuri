// Makes the Mac's screen light enough for a phone. Screen Sharing sends every pixel of a Retina
// display without loss, and takes no wish for less. This stands between it and the phone's
// noVNC, on the Mac: it takes the picture at full size, halves a Retina one (which leaves the
// size its text is made for), keeps 5 bits of each colour, and sends the 64-pixel tiles that
// changed.
//
// The login passes through unread. After it, keys and the clipboard pass through as they are;
// only the place of the pointer is counted over. Nothing is written down but sizes and times.
// A login or a pixel format that is not known here passes through whole, as without this.

import zlib from 'node:zlib';

const TILE = 64;
const HIGH = 32 * 1024 * 1024;
const NONE = 0xffffffff; // no colour: not sent yet
const RAW = 0, ZLIB = 6, ZRLE = 16, DESKTOP_SIZE = -223;
// 32 bits a pixel, red first: what noVNC asks for.
const FORMAT = Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16]);

// What came in on a connection, taken by the number of bytes.
export class Incoming {
  #chunks = [];
  #size = 0;
  #want = null;
  #over = false;
  constructor(source = null) {
    this.source = source; // paused while much is unread
    this.total = 0;
  }
  push(chunk) {
    this.#chunks.push(chunk);
    this.#size += chunk.length;
    this.total += chunk.length;
    if (this.#size > HIGH && !(this.#want?.n > this.#size)) this.source?.pause();
    this.#serve();
  }
  end() {
    this.#over = true;
    this.#serve();
  }
  #serve() {
    const w = this.#want;
    if (!w) return;
    if (this.#size >= w.n && this.#size > 0) {
      this.#want = null;
      w.resolve(this.#cut(w.any ? this.#size : w.n));
    } else if (this.#over) {
      this.#want = null;
      w.reject(new Error('gone'));
    } else if (this.source?.isPaused?.()) this.source.resume();
  }
  #cut(n) {
    const all = this.#chunks.length === 1 ? this.#chunks[0] : Buffer.concat(this.#chunks);
    this.#size -= n;
    this.#chunks = this.#size ? [all.subarray(n)] : [];
    if (this.#size <= HIGH && this.source?.isPaused?.()) this.source.resume();
    return all.subarray(0, n);
  }
  take(n, any = false) {
    if (n === 0) return Promise.resolve(Buffer.alloc(0));
    return new Promise((resolve, reject) => {
      this.#want = { n, any, resolve, reject };
      this.#serve();
    });
  }
  some() { return this.take(1, true); }
}

// One zlib stream for the whole connection, as RFB has it.
function stream(z) {
  let out = [];
  let fail = null;
  z.on('data', (d) => out.push(d)).on('error', (err) => { fail = err; });
  return async (data) => {
    await new Promise((resolve, reject) => {
      z.once('error', reject);
      z.write(data, () => z.flush(zlib.constants.Z_SYNC_FLUSH, () => {
        z.off('error', reject);
        setImmediate(resolve);
      }));
    });
    if (fail) throw fail;
    const all = out.length === 1 ? out[0] : Buffer.concat(out);
    out = [];
    return all;
  };
}

// A rectangle of ZRLE, unpacked, into `px` (one number a pixel) that is `stride` wide.
export function readZrle(b, px, stride, x0, y0, w, h) {
  let at = 0;
  const colour = () => {
    const c = b[at] | (b[at + 1] << 8) | (b[at + 2] << 16);
    at += 3;
    return c;
  };
  const length = () => {
    let n = 1;
    let v;
    do {
      v = b[at++];
      n += v;
    } while (v === 255);
    return n;
  };
  for (let ty = y0; ty < y0 + h; ty += TILE) {
    const bottom = Math.min(ty + TILE, y0 + h);
    for (let tx = x0; tx < x0 + w; tx += TILE) {
      const right = Math.min(tx + TILE, x0 + w);
      const kind = b[at++];
      if (kind === 0) {
        for (let y = ty; y < bottom; y += 1) for (let i = y * stride + tx, e = y * stride + right; i < e; i += 1) px[i] = colour();
      } else if (kind === 1) {
        const c = colour();
        for (let y = ty; y < bottom; y += 1) px.fill(c, y * stride + tx, y * stride + right);
      } else if (kind <= 16) {
        const colours = Array.from({ length: kind }, colour);
        const bits = kind === 2 ? 1 : kind <= 4 ? 2 : 4;
        for (let y = ty; y < bottom; y += 1) {
          let left = 0;
          let v = 0;
          for (let i = y * stride + tx, e = y * stride + right; i < e; i += 1) {
            if (!left) {
              v = b[at++];
              left = 8;
            }
            left -= bits;
            px[i] = colours[(v >> left) & ((1 << bits) - 1)];
          }
        }
      } else if (kind === 128 || kind >= 130) {
        const colours = kind === 128 ? null : Array.from({ length: kind - 128 }, colour);
        let x = tx;
        let y = ty;
        while (y < bottom) {
          let c;
          let n = 1;
          if (colours) {
            const v = b[at++];
            c = colours[v & 127];
            if (v & 128) n = length();
          } else {
            c = colour();
            n = length();
          }
          while (n > 0 && y < bottom) {
            const some = Math.min(n, right - x);
            px.fill(c, y * stride + x, y * stride + x + some);
            n -= some;
            x += some;
            if (x === right) {
              x = tx;
              y += 1;
            }
          }
        }
      } else throw new Error(`ZRLE tile ${kind}`);
      if (at > b.length) throw new Error('ZRLE ended early');
    }
  }
}

// The same rectangle packed for ZRLE: tiles of one colour, of up to 16, or of plain pixels.
export function writeZrle(px, stride, x0, y0, w, h) {
  const out = Buffer.allocUnsafe(w * h * 3 + Math.ceil(w / TILE) * Math.ceil(h / TILE) * 64);
  let at = 0;
  const colour = (c) => {
    out[at++] = c & 255;
    out[at++] = (c >> 8) & 255;
    out[at++] = (c >> 16) & 255;
  };
  for (let ty = y0; ty < y0 + h; ty += TILE) {
    const bottom = Math.min(ty + TILE, y0 + h);
    for (let tx = x0; tx < x0 + w; tx += TILE) {
      const right = Math.min(tx + TILE, x0 + w);
      const colours = [];
      let last = -1;
      count: for (let y = ty; y < bottom; y += 1) {
        for (let i = y * stride + tx, e = y * stride + right; i < e; i += 1) {
          if (px[i] === last) continue;
          last = px[i];
          if (colours.includes(last)) continue;
          if (colours.length === 16) {
            colours.length = 0;
            break count;
          }
          colours.push(last);
        }
      }
      out[at++] = colours.length;
      if (!colours.length) {
        for (let y = ty; y < bottom; y += 1) for (let i = y * stride + tx, e = y * stride + right; i < e; i += 1) colour(px[i]);
        continue;
      }
      for (const c of colours) colour(c);
      if (colours.length === 1) continue;
      const bits = colours.length === 2 ? 1 : colours.length <= 4 ? 2 : 4;
      for (let y = ty; y < bottom; y += 1) {
        let v = 0;
        let left = 8;
        for (let i = y * stride + tx, e = y * stride + right; i < e; i += 1) {
          left -= bits;
          v |= colours.indexOf(px[i]) << left;
          if (!left) {
            out[at++] = v;
            v = 0;
            left = 8;
          }
        }
        if (left < 8) out[at++] = v;
      }
    }
  }
  return out.subarray(0, at);
}

const rect = (x, y, w, h, encoding) => {
  const b = Buffer.alloc(12);
  b.writeUInt16BE(x, 0);
  b.writeUInt16BE(y, 2);
  b.writeUInt16BE(w, 4);
  b.writeUInt16BE(h, 6);
  b.writeInt32BE(encoding, 8);
  return b;
};
const ask = (w, h, more) => {
  const b = Buffer.alloc(10);
  b[0] = 3;
  b[1] = more ? 1 : 0;
  b.writeUInt16BE(w, 6);
  b.writeUInt16BE(h, 8);
  return b;
};

// mac, phone: { in: Incoming, out(buffer) } (out may return a promise). scaleOf(w, h): 2 for a
// Retina picture, 1 to leave the size. Runs until a side is gone, and then says what it moved.
export async function lighten({ mac, phone, scaleOf }) {
  const done = { frames: 0, ms: 0, size: '', scale: 1, seen: {}, whole: false, sent: 0 };
  const toPhone = (b) => {
    done.sent += b.length;
    return phone.out(b);
  };
  const over = async (from, to, n) => {
    const b = await from.in.take(n);
    await (to === phone ? toPhone(b) : to.out(b));
    return b;
  };
  const whole = async () => {
    done.whole = true;
    const pass = async (from, to) => {
      for (;;) await to(await from.in.some());
    };
    await Promise.race([pass(mac, toPhone), pass(phone, mac.out)]);
  };
  const run = async () => {
    await over(mac, phone, 12);
    if ((await over(phone, mac, 12)).toString() !== 'RFB 003.008\n') return whole();
    const [types] = await over(mac, phone, 1);
    if (!types) return whole();
    await over(mac, phone, types);
    const [type] = await over(phone, mac, 1);
    if (type === 30) {
      const n = (await over(mac, phone, 4)).readUInt16BE(2);
      await over(mac, phone, 2 * n);
      await over(phone, mac, 128 + n);
    } else if (type !== 1) return whole();
    if ((await over(mac, phone, 4)).readUInt32BE(0)) return whole();
    await over(phone, mac, 1);
    const init = Buffer.from(await mac.in.take(24));
    const name = await mac.in.take(init.readUInt32BE(20));

    let w, h, sw, sh, scale, full, bytes, small, cols, rows, changed;
    const size = async (width, height) => {
      [w, h] = [width, height];
      scale = await scaleOf(w, h);
      sw = Math.ceil(w / scale);
      sh = Math.ceil(h / scale);
      full = new Uint32Array(w * h);
      bytes = Buffer.from(full.buffer);
      small = new Uint32Array(sw * sh);
      cols = Math.ceil(sw / TILE);
      rows = Math.ceil(sh / TILE);
      changed = new Uint8Array(cols * rows);
      small.fill(NONE);
      done.size = `${w}x${h}`;
      done.scale = scale;
    };
    await size(init.readUInt16BE(0), init.readUInt16BE(2));
    init.writeUInt16BE(sw, 0);
    init.writeUInt16BE(sh, 2);
    await toPhone(Buffer.concat([init, name]));

    const inflateZlib = stream(zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH }));
    const inflateZrle = stream(zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH }));
    const deflate = stream(zlib.createDeflate({ level: 5, memLevel: 9 }));
    let wanted = false;
    let resized = false;
    let turn = Promise.resolve();

    // Into the small picture, noting the tiles that are not as the phone has them.
    const shrink = (x0, y0, x1, y1) => {
      for (let y = Math.floor(y0 / scale); y < Math.ceil(y1 / scale); y += 1) {
        const row = Math.floor(y / TILE) * cols;
        const a = y * scale * w;
        const b = scale === 2 && y * 2 + 1 < h ? a + w : a;
        for (let x = Math.floor(x0 / scale), i = y * sw + x; x < Math.ceil(x1 / scale); x += 1, i += 1) {
          let c;
          if (scale === 2) {
            const l = x * 2;
            const r = l + 1 < w ? l + 1 : l;
            c = ((full[a + l] & 0xfcfcfc) >>> 2) + ((full[a + r] & 0xfcfcfc) >>> 2) + ((full[b + l] & 0xfcfcfc) >>> 2) + ((full[b + r] & 0xfcfcfc) >>> 2);
          } else c = full[a + x];
          c = (c & 0xf8f8f8) | ((c >>> 5) & 0x070707);
          if (c !== small[i]) {
            small[i] = c;
            changed[row + Math.floor(x / TILE)] = 1;
          }
        }
      }
    };
    // Tiles side by side, and equal runs under each other, go as one rectangle.
    const areas = () => {
      const all = [];
      for (let r = 0; r < rows; r += 1) {
        for (let c = 0; c < cols; c += 1) {
          if (!changed[r * cols + c]) continue;
          const from = c;
          while (c < cols && changed[r * cols + c]) c += 1;
          const above = all.find((a) => a.c === from && a.n === c - from && a.r + a.rows === r);
          if (above) above.rows += 1;
          else all.push({ c: from, n: c - from, r, rows: 1 });
        }
      }
      changed.fill(0);
      return all.map((a) => {
        const x = a.c * TILE;
        const y = a.r * TILE;
        return { x, y, w: Math.min(a.n * TILE, sw - x), h: Math.min(a.rows * TILE, sh - y) };
      });
    };
    const send = () => {
      turn = turn.then(async () => {
        if (!wanted || !(resized || changed.includes(1))) return;
        wanted = false;
        const began = performance.now();
        const list = areas().map((a) => ({ ...a, plain: writeZrle(small, sw, a.x, a.y, a.w, a.h) }));
        const parts = resized ? [rect(0, 0, sw, sh, DESKTOP_SIZE)] : [];
        resized = false;
        const head = Buffer.alloc(4);
        head.writeUInt16BE(parts.length + list.length, 2);
        for (const a of list) {
          const packed = await deflate(a.plain);
          const n = Buffer.alloc(4);
          n.writeUInt32BE(packed.length);
          parts.push(rect(a.x, a.y, a.w, a.h, ZRLE), n, packed);
        }
        done.frames += 1;
        done.ms += performance.now() - began;
        await toPhone(Buffer.concat([head, ...parts]));
      });
      return turn;
    };

    const fromMac = async () => {
      for (;;) {
        const [what] = await mac.in.take(1);
        if (what === 0) {
          const count = (await mac.in.take(3)).readUInt16BE(1);
          for (let i = 0; i < count; i += 1) {
            const b = await mac.in.take(12);
            const [x, y, rw, rh, enc] = [b.readUInt16BE(0), b.readUInt16BE(2), b.readUInt16BE(4), b.readUInt16BE(6), b.readInt32BE(8)];
            done.seen[enc] = (done.seen[enc] ?? 0) + 1;
            if (enc === DESKTOP_SIZE) {
              await turn;
              await size(rw, rh);
              resized = true;
              mac.out(ask(w, h, false));
              continue;
            }
            if (x + rw > w || y + rh > h) throw new Error('a rectangle outside the screen');
            if (enc === ZRLE) {
              const data = await mac.in.take((await mac.in.take(4)).readUInt32BE(0));
              readZrle(await inflateZrle(data), full, w, x, y, rw, rh);
            } else if (enc === RAW || enc === ZLIB) {
              const data = enc === RAW ? await mac.in.take(rw * rh * 4) : await inflateZlib(await mac.in.take((await mac.in.take(4)).readUInt32BE(0)));
              if (data.length !== rw * rh * 4) throw new Error('zlib ended early');
              for (let k = 0; k < rh; k += 1) data.copy(bytes, ((y + k) * w + x) * 4, k * rw * 4, (k + 1) * rw * 4);
            } else throw new Error(`encoding ${enc}`);
            shrink(x, y, x + rw, y + rh);
          }
          if (wanted && !resized && !changed.includes(1)) mac.out(ask(w, h, true));
          else await send();
        } else if (what === 1) {
          const b = await mac.in.take(5);
          await toPhone(Buffer.concat([Buffer.from([1]), b, await mac.in.take(6 * b.readUInt16BE(3))]));
        } else if (what === 2) await toPhone(Buffer.from([2]));
        else if (what === 3) {
          const b = await mac.in.take(7);
          const text = await mac.in.take(b.readUInt32BE(3));
          turn = turn.then(() => toPhone(Buffer.concat([Buffer.from([3]), b, text])));
          await turn;
        } else throw new Error(`message ${what}`);
      }
    };
    const fromPhone = async () => {
      for (;;) {
        const what = await phone.in.take(1);
        const pass = async (n) => mac.out(Buffer.concat([what, await phone.in.take(n)]));
        if (what[0] === 0) {
          const b = await phone.in.take(19);
          if (!b.subarray(3, 16).equals(FORMAT)) throw new Error('another pixel format');
          mac.out(Buffer.concat([what, b]));
        } else if (what[0] === 2) {
          await phone.in.take(4 * (await phone.in.take(3)).readUInt16BE(1));
          const b = Buffer.alloc(4 + 4 * 4);
          b[0] = 2;
          b.writeUInt16BE(4, 2);
          [ZRLE, ZLIB, RAW, DESKTOP_SIZE].forEach((e, i) => b.writeInt32BE(e, 4 + 4 * i));
          mac.out(b);
        } else if (what[0] === 3) {
          const [more] = await phone.in.take(9);
          if (!more) small.fill(NONE);
          const waits = more && (resized || changed.includes(1));
          wanted = true;
          if (waits) await send();
          else mac.out(ask(w, h, more));
        } else if (what[0] === 4) await pass(7);
        else if (what[0] === 5) {
          const b = Buffer.from(await phone.in.take(5));
          b.writeUInt16BE(Math.min(w - 1, b.readUInt16BE(1) * scale), 1);
          b.writeUInt16BE(Math.min(h - 1, b.readUInt16BE(3) * scale), 3);
          mac.out(Buffer.concat([what, b]));
        } else if (what[0] === 6) {
          const b = await phone.in.take(7);
          mac.out(Buffer.concat([what, b, await phone.in.take(b.readUInt32BE(3))]));
        } else throw new Error(`message ${what[0]} of the phone`);
      }
    };
    return Promise.race([fromMac(), fromPhone()]);
  };
  try {
    await run();
  } catch (err) {
    if (err.message !== 'gone') done.error = err.message;
  }
  return done;
}
