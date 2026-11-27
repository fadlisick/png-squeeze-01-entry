// png-squeeze-01: squeeze 1280x720 screenshots into the smallest lossless PNG.
// One program, Node 22, no network, deterministic: the same input bytes always
// produce the same output bytes. Pipeline per image:
//   decode PNG to RGBA -> screen forms (palette / grey / RGB / RGBA, tRNS key)
//   and filters (fixed / minsum / pairs / brute) by zlib level 6 -> the winner's
//   filtered bytes -> custom optimal-parsing deflate, hybrid with zlib level 9
//   (default and filtered strategies), smallest stream wins -> write PNG.
import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- checksums

const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- bit writer

class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitCnt = 0;
  constructor(capacity: number) {
    this.buf = new Uint8Array(Math.max(1024, capacity));
  }
  grow(need: number): void {
    if (this.pos + need <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.pos + need));
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }
  // Write `count` bits of `value`, least significant bit first.
  bits(value: number, count: number): void {
    this.bitBuf |= (value << this.bitCnt) >>> 0;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.grow(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // Write a Huffman code whose bits are already reversed for LSB-first output.
  code(reversed: number, len: number): void {
    this.bits(reversed, len);
  }
  alignByte(): void {
    if (this.bitCnt > 0) {
      this.grow(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  // Copy raw bytes at a byte boundary (stored blocks).
  rawBytes(data: Uint8Array): void {
    this.alignByte();
    this.grow(data.length);
    this.buf.set(data, this.pos);
    this.pos += data.length;
  }
  bytes(): Uint8Array {
    this.alignByte();
    return this.buf.subarray(0, this.pos);
  }
  byteLength(): number {
    return this.pos + (this.bitCnt > 0 ? 1 : 0);
  }
  bitLength(): number {
    return this.pos * 8 + this.bitCnt;
  }
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | ((code >> i) & 1);
  }
  return r;
}

// ---------------------------------------------------------------- PNG codec

const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredict(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8 || PNG_SIG.some((b, i) => bytes[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (at + 12 + len > bytes.length) throw new Error('truncated chunk');
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC in ' + type);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended || idat.length === 0) throw new Error('no IEND or no IDAT');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflated length mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredict(a, b, c);
      }
    } else {
      throw new Error('bad filter type ' + ft);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = (palette as Uint8Array).length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = (palette as Uint8Array)[e * 3];
      rgba[d + 1] = (palette as Uint8Array)[e * 3 + 1];
      rgba[d + 2] = (palette as Uint8Array)[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

function chunkOf(type: string, data: Uint8Array, out: Uint8Array, at: number): number {
  const view = new DataView(out.buffer);
  view.setUint32(at, data.length);
  for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
  out.set(data, at + 8);
  view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
  return at + 12 + data.length;
}

function writePng(width: number, height: number, colourType: number, plte: Uint8Array | null, trns: Uint8Array | null, idat: Uint8Array): Uint8Array {
  let size = 8 + 25 + 12 + idat.length + 12;
  if (plte !== null) size += 12 + plte.length;
  if (trns !== null) size += 12 + trns.length;
  const out = new Uint8Array(size);
  out.set(PNG_SIG, 0);
  let at = 8;
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  at = chunkOf('IHDR', ihdr, out, at);
  if (plte !== null) at = chunkOf('PLTE', plte, out, at);
  if (trns !== null) at = chunkOf('tRNS', trns, out, at);
  at = chunkOf('IDAT', idat, out, at);
  at = chunkOf('IEND', new Uint8Array(0), out, at);
  return out.subarray(0, at);
}

// ---------------------------------------------------------------- forms

interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  word: number;
  count: number;
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: (number | 'minsum' | 'pairs' | 'brute')[];
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [...counts.entries()].map(([word, count]) => ({
    r: word & 0xff,
    g: (word >> 8) & 0xff,
    b: (word >> 16) & 0xff,
    a: (word >>> 24) & 0xff,
    word,
    count,
  }));
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value. -1 when there is none.
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const w = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
    indices[i] = index.get(w) as number;
  }
  return { plte, trns, indices };
}

const FILTERS_PALETTE: (number | 'minsum' | 'pairs' | 'brute')[] = [0];
const FILTERS_PALETTE_LUM: (number | 'minsum' | 'pairs' | 'brute')[] = [0, 'minsum', 'brute'];
const FILTERS_CHANNELS: (number | 'minsum' | 'pairs' | 'brute')[] = [0, 'pairs', 'brute'];

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS_PALETTE],
      ['luminance', FILTERS_PALETTE_LUM],
    ] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS_CHANNELS });
  return forms;
}

// ---------------------------------------------------------------- filters

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: number | 'minsum' | 'pairs' | 'brute'): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else if (choice === 'pairs') {
        stamp++;
        let n = 0;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            n++;
          }
        }
        cost = n;
      } else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- screen

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY };

interface Screened {
  form: Form;
  choice: number | 'minsum' | 'pairs' | 'brute';
  data: Uint8Array;
  zlib: Uint8Array;
  bytes: number;
}

function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function screen(rgba: Uint8Array, width: number, height: number): Screened {
  let best: Screened | null = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, SCREEN_OPTS);
      const bytes = z.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, zlib: new Uint8Array(z.buffer, z.byteOffset, z.length), bytes };
      }
    }
  }
  return best as Screened;
}

// ---------------------------------------------------------------- deflate tables

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM: Int32Array = (() => {
  const t = new Int32Array(259);
  for (let l = 3; l <= 258; l++) {
    let s = 0;
    while (s < 28 && LEN_BASE[s + 1] <= l) s++;
    t[l] = s;
  }
  return t;
})();

const DIST_SYM: Int32Array = (() => {
  const t = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) {
    let s = 0;
    while (s < 29 && DIST_BASE[s + 1] <= d) s++;
    t[d] = s;
  }
  return t;
})();

// Lengths where a length code changes, the only lengths the DP needs to try.
const STEPS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const STEP_LISTS: number[][] = (() => {
  const lists: number[][] = [];
  for (let len = 0; len <= 258; len++) {
    const steps = STEPS.filter((s) => s <= len);
    if (len >= 3 && (steps.length === 0 || steps[steps.length - 1] !== len)) steps.push(len);
    lists.push(steps);
  }
  return lists;
})();

const FIXED_LIT_COST: Int32Array = (() => {
  const t = new Int32Array(288);
  for (let s = 0; s < 288; s++) t[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return t;
})();

const FIXED_LEN_COST: Int32Array = (() => {
  const t = new Int32Array(259);
  for (let l = 3; l <= 258; l++) t[l] = FIXED_LIT_COST[257 + LEN_SYM[l]] + LEN_EXTRA[LEN_SYM[l]];
  return t;
})();

const FIXED_DIST_COST: Int32Array = (() => {
  const t = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) t[d] = 5 + DIST_EXTRA[DIST_SYM[d]];
  return t;
})();

// ---------------------------------------------------------------- Huffman lengths (package-merge, length-limited)

// Length-limited Huffman code lengths by package-merge: lists of packages are
// built level by level, each level merging the previous level's packaged
// pairs with the singletons; a symbol's length is how many of the 2n-2
// smallest packages of the last level contain it. Verified against exhaustive
// optimum on small cases (see /tmp/pmtest.mjs): optimal everywhere tested,
// Kraft sum exactly 1, no length over the limit.
function huffmanLengths(freqs: Int32Array, maxBits: number): Int32Array {
  const m = freqs.length;
  const lens = new Int32Array(m);
  const syms: number[] = [];
  for (let i = 0; i < m; i++) if (freqs[i] > 0) syms.push(i);
  const n = syms.length;
  if (n === 0) return lens;
  if (n === 1) {
    lens[syms[0]] = 1;
    return lens;
  }
  interface Pkg {
    w: number;
    m: number[];
  }
  const singles: Pkg[] = syms.map((s) => ({ w: freqs[s], m: [s] }));
  singles.sort((a, b) => a.w - b.w);
  let prev: Pkg[] = singles;
  for (let lv = 1; lv < maxBits; lv++) {
    const packaged: Pkg[] = [];
    for (let j = 0; j + 1 < prev.length; j += 2) {
      packaged.push({ w: prev[j].w + prev[j + 1].w, m: prev[j].m.concat(prev[j + 1].m) });
    }
    const merged: Pkg[] = [];
    let i = 0;
    let j = 0;
    while (i < packaged.length && j < singles.length) {
      if (packaged[i].w <= singles[j].w) merged.push(packaged[i++]);
      else merged.push(singles[j++]);
    }
    while (i < packaged.length) merged.push(packaged[i++]);
    while (j < singles.length) merged.push(singles[j++]);
    prev = merged;
  }
  const take = Math.min(2 * n - 2, prev.length);
  for (let k = 0; k < take; k++) {
    for (const s of prev[k].m) lens[s]++;
  }
  return lens;
}

function kraftOk(lens: Int32Array, maxBits: number): boolean {
  let sum = 0;
  for (let i = 0; i < lens.length; i++) {
    const l = lens[i];
    if (l > 0) {
      if (l > maxBits) return false;
      sum += 2 ** -l;
    }
  }
  return Math.abs(sum - 1) < 1e-9;
}

function canonicalReversed(lens: Int32Array): Int32Array {
  let maxLen = 0;
  for (let i = 0; i < lens.length; i++) if (lens[i] > maxLen) maxLen = lens[i];
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < lens.length; i++) if (lens[i] > 0) blCount[lens[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const rev = new Int32Array(lens.length);
  for (let s = 0; s < lens.length; s++) {
    const l = lens[s];
    if (l > 0) {
      rev[s] = reverseBits(nextCode[l], l);
      nextCode[l]++;
    }
  }
  return rev;
}

// ---------------------------------------------------------------- match finding

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const CHAIN_LIMIT = 32;
const WINDOW = 32768;

interface Matches {
  bestLen: Int16Array;
  bestDist: Int32Array;
  cheapLen: Int16Array;
  cheapDist: Int32Array;
}

function findMatches(data: Uint8Array): Matches {
  const n = data.length;
  const bestLen = new Int16Array(n);
  const bestDist = new Int32Array(n);
  const cheapLen = new Int16Array(n);
  const cheapDist = new Int32Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const last = n - 2;
  for (let i = 0; i < last; i++) {
    const h = (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & (HASH_SIZE - 1)) >>> 0;
    let p = head[h];
    let limit = CHAIN_LIMIT;
    let bl = 0;
    let bd = 0;
    let cl = 0;
    let cd = 0;
    let cc = Infinity;
    const maxLen = Math.min(258, n - i);
    while (p !== -1 && limit-- > 0) {
      const dist = i - p;
      if (dist > WINDOW) break;
      let len = 0;
      while (len < maxLen && data[p + len] === data[i + len]) len++;
      if (len >= 3) {
        if (len > bl) {
          bl = len;
          bd = dist;
        }
        const c = FIXED_LEN_COST[len] + FIXED_DIST_COST[dist];
        if (c < cc) {
          cc = c;
          cl = len;
          cd = dist;
        }
        if (len >= 128) break;
        if (len >= 32 && limit > 16) limit = 16;
      }
      p = prev[p];
    }
    prev[i] = head[h];
    head[h] = i;
    bestLen[i] = bl;
    bestDist[i] = bd;
    cheapLen[i] = cl;
    cheapDist[i] = cd;
  }
  return { bestLen, bestDist, cheapLen, cheapDist };
}

// ---------------------------------------------------------------- optimal parse (DP)

interface Parse {
  // ops in order: isMatch false -> val is a literal byte; true -> val is a
  // length and dist is the distance.
  isMatch: boolean[];
  val: number[];
  dist: number[];
  litFreq: Int32Array;
  distFreq: Int32Array;
}

function dpParse(data: Uint8Array, litCost: Int32Array, lenCost: Int32Array, distCost: Int32Array, matches: Matches): Parse {
  const n = data.length;
  const cost = new Float64Array(n + 1);
  const backLen = new Int16Array(n + 1);
  const backDist = new Int32Array(n + 1);
  for (let i = 1; i <= n; i++) cost[i] = Infinity;
  cost[0] = 0;
  const { bestLen, bestDist, cheapLen, cheapDist } = matches;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const lit = ci + litCost[data[i]];
    if (lit < cost[i + 1]) {
      cost[i + 1] = lit;
      backLen[i + 1] = 1;
      backDist[i + 1] = 0;
    }
    const bl = bestLen[i];
    if (bl >= 3) {
      const consider = (len: number, dist: number): void => {
        const dc = distCost[dist];
        const steps = STEP_LISTS[len];
        const room = n - i;
        for (let s = 0; s < steps.length; s++) {
          const L = steps[s];
          if (L > room) break;
          const nc = ci + lenCost[L] + dc;
          if (nc < cost[i + L]) {
            cost[i + L] = nc;
            backLen[i + L] = L;
            backDist[i + L] = dist;
          }
        }
      };
      consider(bl, bestDist[i]);
      const cl = cheapLen[i];
      if (cl >= 3) {
        const cd = cheapDist[i];
        if ((cd !== bestDist[i] || cl !== bl) && !(cl <= bl && distCost[cd] >= distCost[bestDist[i]])) {
          consider(cl, cd);
        }
      }
    }
  }
  const isMatch: boolean[] = [];
  const val: number[] = [];
  const dist: number[] = [];
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  let j = n;
  while (j > 0) {
    const L = backLen[j];
    if (L === 1) {
      const b = data[j - 1];
      isMatch.push(false);
      val.push(b);
      dist.push(0);
      litFreq[b]++;
      j -= 1;
    } else {
      const d = backDist[j];
      isMatch.push(true);
      val.push(L);
      dist.push(d);
      litFreq[257 + LEN_SYM[L]]++;
      distFreq[DIST_SYM[d]]++;
      j -= L;
    }
  }
  isMatch.reverse();
  val.reverse();
  dist.reverse();
  litFreq[256]++;
  return { isMatch, val, dist, litFreq, distFreq };
}

// ---------------------------------------------------------------- block encoding

const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const FIXED_LIT_REV: Int32Array = (() => {
  const t = new Int32Array(288);
  for (let s = 0; s < 288; s++) {
    let code: number;
    let len: number;
    if (s < 144) {
      code = 0x30 + s;
      len = 8;
    } else if (s < 256) {
      code = 0x190 + (s - 144);
      len = 9;
    } else if (s < 280) {
      code = s - 256;
      len = 7;
    } else {
      code = 0xc0 + (s - 280);
      len = 8;
    }
    t[s] = reverseBits(code, len);
  }
  return t;
})();

const FIXED_LIT_LEN: Int32Array = (() => {
  const t = new Int32Array(288);
  for (let s = 0; s < 288; s++) t[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return t;
})();

// RLE of a code-length sequence into (symbol, extra value, extra bits) triples.
function rleLengths(all: Int32Array): { sym: number[]; val: number[]; bits: number[]; freq: Int32Array } {
  const sym: number[] = [];
  const val: number[] = [];
  const bits: number[] = [];
  const freq = new Int32Array(19);
  const tok = (s: number, v: number, b: number): void => {
    sym.push(s);
    val.push(v);
    bits.push(b);
    freq[s]++;
  };
  let i = 0;
  while (i < all.length) {
    const len = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === len) run++;
    if (len === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        tok(18, take - 11, 7);
        r -= take;
      }
      if (r >= 3) {
        tok(17, r - 3, 3);
        r = 0;
      }
      while (r > 0) {
        tok(0, 0, 0);
        r--;
      }
    } else {
      tok(len, 0, 0);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        tok(16, take - 3, 2);
        r -= take;
      }
      while (r > 0) {
        tok(len, 0, 0);
        r--;
      }
    }
    i += run;
  }
  return { sym, val, bits, freq };
}

function writeMatch(w: BitWriter, len: number, dist: number, litRev: Int32Array, litLens: Int32Array, distRev: Int32Array, distLens: Int32Array): void {
  const ls = LEN_SYM[len];
  w.code(litRev[257 + ls], litLens[257 + ls]);
  if (LEN_EXTRA[ls] > 0) w.bits(len - LEN_BASE[ls], LEN_EXTRA[ls]);
  const ds = DIST_SYM[dist];
  w.code(distRev[ds], distLens[ds]);
  if (DIST_EXTRA[ds] > 0) w.bits(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
}

function writeFixedMatch(w: BitWriter, len: number, dist: number): void {
  const ls = LEN_SYM[len];
  w.code(FIXED_LIT_REV[257 + ls], FIXED_LIT_LEN[257 + ls]);
  if (LEN_EXTRA[ls] > 0) w.bits(len - LEN_BASE[ls], LEN_EXTRA[ls]);
  const ds = DIST_SYM[dist];
  w.bits(ds, 5);
  if (DIST_EXTRA[ds] > 0) w.bits(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
}

function writeParseDynamic(w: BitWriter, parse: Parse, litRev: Int32Array, litLens: Int32Array, distRev: Int32Array, distLens: Int32Array): void {
  for (let k = 0; k < parse.isMatch.length; k++) {
    if (!parse.isMatch[k]) {
      const b = parse.val[k];
      w.code(litRev[b], litLens[b]);
    } else {
      writeMatch(w, parse.val[k], parse.dist[k], litRev, litLens, distRev, distLens);
    }
  }
  w.code(litRev[256], litLens[256]);
}

function writeParseFixed(w: BitWriter, parse: Parse): void {
  for (let k = 0; k < parse.isMatch.length; k++) {
    if (!parse.isMatch[k]) {
      const b = parse.val[k];
      w.code(FIXED_LIT_REV[b], FIXED_LIT_LEN[b]);
    } else {
      writeFixedMatch(w, parse.val[k], parse.dist[k]);
    }
  }
  w.code(FIXED_LIT_REV[256], FIXED_LIT_LEN[256]);
}

// Encode one deflate block as a dynamic Huffman block. Returns null when the
// header cannot be built validly (caller falls back to a fixed block).
function encodeDynamic(w: BitWriter, parse: Parse, litLens: Int32Array, distLens: Int32Array, isFinal: boolean): boolean {
  let hlit = 257;
  for (let i = 285; i >= 257; i--) {
    if (litLens[i] > 0) {
      hlit = i + 1;
      break;
    }
  }
  let hdist = 1;
  for (let i = 29; i >= 0; i--) {
    if (distLens[i] > 0) {
      hdist = i + 1;
      break;
    }
  }
  const all = new Int32Array(hlit + hdist);
  all.set(litLens.subarray(0, hlit), 0);
  all.set(distLens.subarray(0, hdist), hlit);
  const rle = rleLengths(all);
  const clenLens = huffmanLengths(rle.freq, 7);
  let clenUsed = 0;
  for (let i = 0; i < 19; i++) if (clenLens[i] > 0) clenUsed++;
  if (clenUsed === 1) {
    // A one-symbol code-length code is an incomplete code; give a second
    // symbol length 1 so the code is complete. It is never used.
    for (let i = 0; i < 19; i++) {
      if (clenLens[i] === 0) {
        clenLens[i] = 1;
        break;
      }
    }
  }
  if (!kraftOk(clenLens, 7)) return false;
  const clenRev = canonicalReversed(clenLens);
  let hclen = 4;
  for (let i = 18; i >= 4; i--) {
    if (clenLens[CLEN_ORDER[i]] > 0) {
      hclen = i + 1;
      break;
    }
  }
  const litRev = canonicalReversed(litLens);
  const distRev = canonicalReversed(distLens);
  w.bits(isFinal ? 1 : 0, 1);
  w.bits(2, 2);
  w.bits(hlit - 257, 5);
  w.bits(hdist - 1, 5);
  w.bits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.bits(clenLens[CLEN_ORDER[i]], 3);
  for (let k = 0; k < rle.sym.length; k++) {
    const s = rle.sym[k];
    w.code(clenRev[s], clenLens[s]);
    if (rle.bits[k] > 0) w.bits(rle.val[k], rle.bits[k]);
  }
  writeParseDynamic(w, parse, litRev, litLens, distRev, distLens);
  return true;
}

function encodeFixed(w: BitWriter, parse: Parse, isFinal: boolean): void {
  w.bits(isFinal ? 1 : 0, 1);
  w.bits(1, 2);
  writeParseFixed(w, parse);
}

function encodeStored(w: BitWriter, data: Uint8Array, isFinal: boolean): void {
  const pieces = Math.max(1, Math.ceil(data.length / 65535));
  for (let k = 0; k < pieces; k++) {
    const from = k * 65535;
    const len = Math.min(65535, data.length - from);
    const last = k === pieces - 1;
    w.bits(last && isFinal ? 1 : 0, 1);
    w.bits(0, 2);
    w.alignByte();
    w.grow(4 + len);
    w.buf[w.pos++] = len & 0xff;
    w.buf[w.pos++] = len >>> 8;
    w.buf[w.pos++] = ~len & 0xff;
    w.buf[w.pos++] = (~len >>> 8) & 0xff;
    w.buf.set(data.subarray(from, from + len), w.pos);
    w.pos += len;
  }
}

// One 1MB chunk of filtered data as a single deflate block: two Huffman
// iterations of optimal parsing, then the smallest of dynamic / fixed /
// stored wins. The winning block is written into the shared writer `w`, so
// blocks pack bit-continuously (only a stored block aligns to a byte).
function deflateBlock(data: Uint8Array, isFinal: boolean, w: BitWriter): void {
  const matches = findMatches(data);
  const parse1 = dpParse(data, FIXED_LIT_COST, FIXED_LEN_COST, FIXED_DIST_COST, matches);
  const litLens1 = huffmanLengths(parse1.litFreq, 15);
  const distFreq1 = parse1.distFreq;
  let hasDist = false;
  for (let i = 0; i < 30; i++) if (distFreq1[i] > 0) hasDist = true;
  if (!hasDist) distFreq1[0] = 1;
  const distLens1 = huffmanLengths(distFreq1, 15);
  let useDynamic = kraftOk(litLens1, 15) && kraftOk(distLens1, 15);
  let parse = parse1;
  let litLens = litLens1;
  let distLens = distLens1;
  if (useDynamic) {
    const litCost2 = litLens1;
    const lenCost2 = new Int32Array(259);
    for (let l = 3; l <= 258; l++) lenCost2[l] = litLens1[257 + LEN_SYM[l]] + LEN_EXTRA[LEN_SYM[l]];
    const distCost2 = new Int32Array(32769);
    for (let d = 1; d <= 32768; d++) distCost2[d] = distLens1[DIST_SYM[d]] + DIST_EXTRA[DIST_SYM[d]];
    const parse2 = dpParse(data, litCost2, lenCost2, distCost2, matches);
    const litLens2 = huffmanLengths(parse2.litFreq, 15);
    const distFreq2 = parse2.distFreq;
    let hasDist2 = false;
    for (let i = 0; i < 30; i++) if (distFreq2[i] > 0) hasDist2 = true;
    if (!hasDist2) distFreq2[0] = 1;
    const distLens2 = huffmanLengths(distFreq2, 15);
    if (kraftOk(litLens2, 15) && kraftOk(distLens2, 15)) {
      parse = parse2;
      litLens = litLens2;
      distLens = distLens2;
    } else {
      useDynamic = false;
    }
  }
  // Fixed-block bit length, computed analytically from the parse instead of
  // a second encode pass: header + end-of-block + literal/length/dist costs.
  let fixedBits = 3 + FIXED_LIT_COST[256];
  const lf = parse.litFreq;
  const df = parse.distFreq;
  for (let s = 0; s < 256; s++) if (lf[s]) fixedBits += lf[s] * FIXED_LIT_COST[s];
  for (let s = 0; s < 29; s++) if (lf[257 + s]) fixedBits += lf[257 + s] * (FIXED_LIT_COST[257 + s] + LEN_EXTRA[s]);
  for (let d = 0; d < 30; d++) if (df[d]) fixedBits += df[d] * (5 + DIST_EXTRA[d]);
  const wDyn = new BitWriter(data.length);
  let dynOk = false;
  if (useDynamic) dynOk = encodeDynamic(wDyn, parse, litLens, distLens, isFinal);
  const pieces = Math.max(1, Math.ceil(data.length / 65535));
  const storedBits = data.length * 8 + pieces * 40 + 8;
  if (dynOk && wDyn.bitLength() <= fixedBits && wDyn.bitLength() <= storedBits) {
    encodeDynamic(w, parse, litLens, distLens, isFinal);
    return;
  }
  if (fixedBits <= storedBits) {
    encodeFixed(w, parse, isFinal);
    return;
  }
  encodeStored(w, data, isFinal);
}

const BLOCK = 1048576;

function deflateStream(data: Uint8Array): Uint8Array {
  const w = new BitWriter(data.length);
  const count = Math.max(1, Math.ceil(data.length / BLOCK));
  for (let k = 0; k < count; k++) {
    const chunk = data.subarray(k * BLOCK, Math.min(data.length, (k + 1) * BLOCK));
    deflateBlock(chunk, k === count - 1, w);
  }
  const body = w.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(data);
  const at = 2 + body.length;
  out[at] = (ad >>> 24) & 0xff;
  out[at + 1] = (ad >>> 16) & 0xff;
  out[at + 2] = (ad >>> 8) & 0xff;
  out[at + 3] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------- squeeze one image

function squeeze(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const s = screen(rgba, width, height);
  const dp = deflateStream(s.data);
  const z9 = deflateSync(s.data, { level: 9 });
  let best: Uint8Array = s.zlib;
  for (const cand of [dp, z9]) {
    if (cand.length < best.length) best = cand;
  }
  return writePng(width, height, s.form.colourType, s.form.plte, s.form.trns, best);
}

// ---------------------------------------------------------------- main

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(IN_DIR).sort()) {
  const png = readFileSync(join(IN_DIR, id, 'image.png'));
  const { width, height, rgba } = decodePng(png);
  const out = squeeze(rgba, width, height);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), out);
}
