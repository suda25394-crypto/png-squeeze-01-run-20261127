// Squeeze 1280x720 screenshots into the smallest lossless PNG.
//
// The house baseline writes every screenshot as RGBA, every row filtered
// by Paeth, deflated at level 9. It leaves three things on the table, and
// this entry takes all three:
//
//  1. Colour-type reduction. A screenshot with at most 256 distinct
//     colours goes out as a palette image (1 byte a pixel, PLTE + tRNS
//     for the alphas); a grey one as grey (1 byte) or grey+alpha
//     (2 bytes); an opaque one as RGB (3 bytes). Only the rest stays RGBA.
//     The themes rotate flat / rich / transparent / grey, so most of a
//     set benefits.
//  2. Per-row filter choice. Each row takes the filter (None, Sub, Up,
//     Average, Paeth) whose filtered bytes have the least sum of absolute
//     values read as signed bytes, the lower type on a tie. A row
//     identical to the one above it takes Up at once, without trying
//     the others.
//  3. Deflate choice. The filtered bytes are compressed at level 9
//     twice, with the default strategy and with the filtered strategy,
//     and the smaller stream wins.
//
// Everything is written here, from scratch, on Node's built-ins only:
// the PNG decoder (stored and filtered rows, all five filters), the
// encoder (chunks, CRC-32), the colour analysis and the filter search.
// No network, no clock, no randomness: two runs write identical bytes.

import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

// ---------------------------------------------------------------- CRC-32

const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// Absolute value of a byte read as signed (-128..127), by table.
const ABS = new Uint8Array(256);
for (let i = 0; i < 256; i++) ABS[i] = i < 128 ? i : 256 - i;

// ---------------------------------------------------------------- PNG out

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG in

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode a stored/filtered PNG file into RGBA (4 bytes a pixel). */
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const stride = width * channels;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= channels ? samples[o + i - channels] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= channels ? samples[o + i - channels] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= channels ? samples[o + i - channels] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= channels ? samples[p + i - channels] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  // Expand to RGBA.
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
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s]; rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = palette[e];
      rgba[d + 1] = palette[e + 1];
      rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- encode

/**
 * Encode one RGBA image. Returns the PNG bytes.
 * Representation, in order of preference: palette (<=256 colours),
 * grey / grey+alpha, RGB (opaque), RGBA.
 */
function encode(rgba, width, height) {
  const n = width * height;
  // Analyse: distinct colours (capped at 257), grey, opaque.
  const seen = new Map();
  let grey = true;
  let opaque = true;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (seen.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      if (!seen.has(key)) seen.set(key, seen.size);
    }
  }
  let colourType;
  let bpp;
  let samples;
  let palette = null;
  let trns = null;
  if (seen.size <= 256) {
    // Palette: one byte a pixel. The entries are sorted by colour
    // value, not first-seen order: neighbouring colours then get
    // neighbouring indices, so the row filters see small differences
    // instead of noise. (First-seen order costs i004, a grey image
    // with 232 colours, nearly half its score: grey 100 and grey 101
    // can sit at opposite ends of the palette.)
    colourType = 3;
    bpp = 1;
    samples = new Uint8Array(n);
    const order = [...seen.keys()].sort((x, y) => (x >>> 0) - (y >>> 0));
    const remap = new Uint8Array(seen.size);
    palette = new Uint8Array(seen.size * 3);
    const alphas = new Uint8Array(seen.size);
    for (let ni = 0; ni < order.length; ni++) {
      const key = order[ni];
      remap[seen.get(key)] = ni;
      palette[ni * 3] = (key >>> 24) & 0xff;
      palette[ni * 3 + 1] = (key >>> 16) & 0xff;
      palette[ni * 3 + 2] = (key >>> 8) & 0xff;
      alphas[ni] = key & 0xff;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      samples[i] = remap[seen.get(key)];
    }
    // tRNS: alphas up to the last non-opaque entry (trailing 255s drop).
    let last = -1;
    for (let i = 0; i < alphas.length; i++) if (alphas[i] !== 255) last = i;
    if (last >= 0) trns = alphas.subarray(0, last + 1);
  } else if (grey) {
    if (opaque) {
      colourType = 0;
      bpp = 1;
      samples = new Uint8Array(n);
      for (let i = 0, d = 0; i < n; i++, d += 4) samples[i] = rgba[d];
    } else {
      colourType = 4;
      bpp = 2;
      samples = new Uint8Array(n * 2);
      for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) {
        samples[s] = rgba[d];
        samples[s + 1] = rgba[d + 3];
      }
    }
  } else if (opaque) {
    colourType = 2;
    bpp = 3;
    samples = new Uint8Array(n * 3);
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      samples[s] = rgba[d];
      samples[s + 1] = rgba[d + 1];
      samples[s + 2] = rgba[d + 2];
    }
  } else {
    colourType = 6;
    bpp = 4;
    samples = rgba;
  }

  // Filter each row by the minimum signed-sum heuristic, one pass
  // computing all five filters and their sums.
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const outAt = y * (stride + 1);
    if (prev !== null) {
      // A row identical to the one above it filters to all zeros
      // under Up; take it without trying the others.
      let same = true;
      for (let i = 0; i < stride; i++) {
        if (cur[i] !== prev[i]) { same = false; break; }
      }
      if (same) {
        raw[outAt] = 2;
        raw.fill(0, outAt + 1, outAt + 1 + stride);
        continue;
      }
    }
    const t0 = trial[0];
    const t1 = trial[1];
    const t2 = trial[2];
    const t3 = trial[3];
    const t4 = trial[4];
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    let s4 = 0;
    for (let i = 0; i < stride; i++) {
      const v = cur[i];
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      const upLeft = prev === null || i < bpp ? 0 : prev[i - bpp];
      const f0 = v;
      const f1 = (v - left) & 0xff;
      const f2 = (v - up) & 0xff;
      const f3 = (v - ((left + up) >> 1)) & 0xff;
      const f4 = (v - paeth(left, up, upLeft)) & 0xff;
      t0[i] = f0; s0 += ABS[f0];
      t1[i] = f1; s1 += ABS[f1];
      t2[i] = f2; s2 += ABS[f2];
      t3[i] = f3; s3 += ABS[f3];
      t4[i] = f4; s4 += ABS[f4];
    }
    let type = 0;
    let best = s0;
    if (s1 < best) { best = s1; type = 1; }
    if (s2 < best) { best = s2; type = 2; }
    if (s3 < best) { best = s3; type = 3; }
    if (s4 < best) { best = s4; type = 4; }
    raw[outAt] = type;
    raw.set(trial[type], outAt + 1);
  }

  // Deflate at level 9 under two strategies; keep the smaller stream.
  // (memLevel 9 was tried: identical bytes, double the time.)
  const c0 = deflateSync(raw, { level: 9, strategy: 0 });
  const c1 = deflateSync(raw, { level: 9, strategy: 1 });
  const compressed = c1.length < c0.length ? c1 : c0;

  const chunks = [['IHDR', ihdrOf(width, height, colourType)]];
  if (palette !== null) chunks.push(['PLTE', palette]);
  if (trns !== null) chunks.push(['tRNS', new Uint8Array(trns)]);
  chunks.push(['IDAT', new Uint8Array(compressed)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- driver

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (width !== WIDTH || height !== HEIGHT) throw new Error(`${id}: ${width}x${height}, not ${WIDTH}x${HEIGHT}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(rgba, width, height));
}
