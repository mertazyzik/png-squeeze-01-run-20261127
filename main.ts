// png-squeeze: lossless PNG re-encoder for 1280x720 RGBA screenshots.
// One program answers a whole set of 8 in one run:
//   node main.ts   (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR, default /input /output)
//
// Strategy, per image:
//  1. Decode the input PNG to RGBA (own decoder: unfilter + inflate).
//  2. Analyse it: opaque? grey (R==G==B everywhere)? how many distinct colours?
//  3. Try every legal colour form that can hold it exactly:
//       - palette (type 3) when <= 256 distinct RGBA colours, in two orders
//         (by count, by luminance; transparent entries first so tRNS is short)
//       - grey (type 0) / grey+alpha (type 4) when grey; RGB (type 2) / RGBA (type 6)
//         otherwise; with a single fully-transparent value and no other
//         semi-transparent pixel, type 0/2 + tRNS key instead of an alpha channel.
//     A fully transparent pixel's colour is always preserved exactly.
//  4. For each form, try several per-row filter strategies (None, the
//     minimum-sum-of-|signed-byte| adaptive choice, the fewest-distinct-
//     byte-pairs adaptive choice, and brute force: every filter compressed
//     by zlib after the 32 KiB written before it), screen them with zlib
//     level 6, and keep the smallest whole file (IDAT + PLTE/tRNS overhead).
//  5. Compress the winner's filtered data three ways and keep the smallest:
//     zlib level 9 (default strategy), zlib level 9 (filtered strategy),
//     and an optimal-parse DEFLATE of our own (hash-chain longest matches
//     with cheapest-distance-per-length, shortest-path parse, iterated
//     Huffman lengths, dynamic-Huffman blocks) — the optimal parse wins
//     on most images, zlib 9 on the rest.
//  6. Write one IDAT, only IHDR / PLTE / tRNS / IDAT / IEND chunks, bit depth 8,
//     never interlaced. Deterministic: fixed work per image, no clock, no
//     environment, no network, no files outside /input and /output.

import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG decode to RGBA ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIG[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unexpected chunk ' + type);
  }
  const { width, height, colourType } = header;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  if (!channels) throw new Error('bad colour type ' + colourType);
  const stride = width * channels;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('bad IDAT length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= channels ? samples[o + i - channels] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= channels ? samples[o + i - channels] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= channels ? samples[o + i - channels] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= channels ? samples[p + i - channels] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('bad filter ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = (key >= 0 && samples[s] === (key >>> 16) && samples[s + 1] === ((key >>> 8) & 0xff) && samples[s + 2] === (key & 0xff)) ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i];
      rgba[d + 3] = samples[i] === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i] * 3;
      rgba[d] = palette[idx]; rgba[d + 1] = palette[idx + 1]; rgba[d + 2] = palette[idx + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------- PNG write ----------
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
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

// ---------- Filtering ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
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
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Filter `samples` (height rows of width*bpp) by `choice`:
// a fixed type 0..4, 'minsum' or 'pairs' (adaptive per row, lowest type on
// tie), or 'brute': each row, each of the five filters is compressed by zlib
// at level 4 after the 32 KiB of filtered data written before it, and the
// smallest is kept (the reference's brute force; costly but the strongest
// per-row choice). `raw` is the output buffer, allocated when not given.
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (!raw) raw = new Uint8Array(height * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map((t) => {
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
    let type = 0;
    let best = Infinity;
    const before = choice === 'brute' ? raw.subarray(Math.max(0, at - 32768), at) : null;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type].subarray(1), at + 1);
  }
  return raw;
}

// ---------- Image analysis ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  return { opaque, grey, colours: many ? null : counts };
}

// The one fully transparent value the image may key by tRNS (type 0/2)
// instead of an alpha channel: every non-opaque pixel is exactly that value
// at alpha 0, and no opaque pixel has that value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// Palette form: transparent entries first (by alpha), then by count or luminance.
function paletteForm(rgba, counts, order) {
  const entries = [...counts.entries()].map(([word, count]) => ({
    r: (word >>> 24) & 0xff, g: (word >>> 16) & 0xff, b: (word >>> 8) & 0xff, a: word & 0xff,
    word, count,
  }));
  entries.sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return (299 * x.r + 587 * x.g + 114 * x.b) - (299 * y.r + 587 * y.g + 114 * y.b) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
  }
  return { plte, trns, indices };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      // The count-ordered palette is tried unfiltered only (its winner on
      // every practice image); luminance also tries adaptive filters.
      const choices = order === 'count' ? [0] : [0, 'minsum', 'pairs', 'brute'];
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, choices });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, choices: [0, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---------- Encode one image ----------
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function encode(rgba, width, height) {
  const forms = formsOf(rgba);
  let best = null; // {screenBytes, data, form, chunkBytes}
  for (const form of forms) {
    const chunkBytes = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    let formBest = null; // {bytes, data}
    for (const choice of form.choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN).length + chunkBytes;
      if (formBest === null || bytes < formBest.bytes) formBest = { bytes, data };
    }
    if (best === null || formBest.bytes < best.screenBytes) {
      best = { screenBytes: formBest.bytes, data: formBest.data, form, chunkBytes };
    }
  }
  // Final compression of the winner's filtered data, three ways; keep the
  // smallest whole file (IDAT stream + PLTE/tRNS chunk overhead).
  let zlib = deflateSync(best.data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  let bytes = zlib.length + best.chunkBytes;
  const z2 = deflateSync(best.data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED });
  if (z2.length + best.chunkBytes < bytes) { zlib = z2; bytes = z2.length + best.chunkBytes; }
  const zo = deflateOptimal(best.data);
  if (zo.length + best.chunkBytes < bytes) { zlib = zo; bytes = zo.length + best.chunkBytes; }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- Optimal-parse DEFLATE (zopfli-lite, pure JS) ----------
// zopfli-lite v2: optimal-parsing DEFLATE compressor in pure JS.
// RFC 1951. Design: the longest match at every position is found ONCE per
// block (hash chains, window 32 KiB, history from the previous block), then
// two shortest-path (DP) parses use those matches with iterated Huffman
// costs. A symbol the previous parse never used costs 15 bits (finite, so
// the DP always has a complete path, and unused symbols are avoided).
// Deterministic: fixed block size, fixed chain limit, fixed passes, no clock.

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lengthSymbol(len) {
  for (let s = 28; s >= 0; s--) if (len >= LENGTH_BASE[s]) return 257 + s;
  return 257;
}
function distSymbol(dist) {
  for (let s = 29; s >= 0; s--) if (dist >= DIST_BASE[s]) return s;
  return 0;
}

// Huffman lengths from frequencies, max length enforced by halving
// frequencies until the tree fits. Always a valid prefix code.
function huffmanLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  let used = 0;
  for (let i = 0; i < n; i++) if (freqs[i] > 0) used++;
  if (used === 0) return lengths;
  if (used === 1) {
    for (let i = 0; i < n; i++) if (freqs[i] > 0) lengths[i] = 1;
    return lengths;
  }
  let scale = 1;
  for (let attempt = 0; attempt < 24; attempt++) {
    const nodes = [];
    for (let i = 0; i < n; i++) {
      const f = freqs[i] > 0 ? Math.max(1, Math.floor(freqs[i] / scale)) : 0;
      if (f > 0) nodes.push({ f, id: i, left: -1, right: -1 });
    }
    const all = nodes.slice();
    let nextId = n;
    const pool = nodes.slice();
    while (pool.length > 1) {
      pool.sort((a, b) => (a.f - b.f) || (a.id - b.id));
      const a = pool.shift();
      const b = pool.shift();
      const node = { f: a.f + b.f, id: nextId++, left: all.indexOf(a), right: all.indexOf(b) };
      all.push(node);
      pool.push(node);
    }
    const depth = new Uint8Array(n);
    let maxDepth = 0;
    const walk = (idx, d) => {
      const node = all[idx];
      if (node.left === -1) { depth[node.id] = d; if (d > maxDepth) maxDepth = d; return; }
      walk(node.left, d + 1);
      walk(node.right, d + 1);
    };
    walk(all.length - 1, 0);
    if (maxDepth <= maxLen) {
      for (let i = 0; i < n; i++) lengths[i] = depth[i];
      return lengths;
    }
    scale *= 2;
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Uint32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  let code = 0;
  const nextCode = new Uint32Array(16);
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len !== 0) { codes[i] = nextCode[len]; nextCode[len]++; }
  }
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let c = codes[i];
    let r = 0;
    for (let b = 0; b < lengths[i]; b++) { r = (r << 1) | (c & 1); c >>>= 1; }
    rev[i] = r;
  }
  return { codes: rev, lengths };
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
  }
  result() { return new Uint8Array(this.bytes); }
}

// ---- Match finding (once per block) ----
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 256;
const GOOD_MATCH = 128;

function hash3(data, i) {
  return ((((data[i] << 8) ^ (data[i + 1] << 4) ^ data[i + 2]) * 2654435761) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
}

// Fill lenArr/distBound (per position in [start, end)) with the longest
// match and, for each length-symbol bound, the CHEAPEST distance achieving
// that length (zopfli's sublen: a shorter match at a near distance often
// beats the longest match at a far one).
//
// Exact and fast: the chain is walked nearest-first (increasing distance),
// so the first candidate reaching a length sets the cheapest distance for
// it. `maxLen` is the longest length seen so far; a later candidate can
// only matter for lengths above it, so it is skipped unless its byte at
// `maxLen` matches (its length then exceeds `maxLen`, and its exact length
// is computed from 0, which also handles hash collisions). Once a length
// is covered, no later candidate can improve its distance.
function findMatches(data, start, end, lenArr, distBound) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const lo = Math.max(0, start - 32768);
  for (let k = lo; k < start; k++) {
    if (k + 2 < n) {
      const h = hash3(data, k);
      prev[k] = head[h];
      head[h] = k;
    }
  }
  const best = new Int32Array(259);
  for (let i = start; i < end; i++) {
    const at = i - start;
    if (i + 2 >= end) { lenArr[at] = 0; continue; }
    const h = hash3(data, i);
    const maxLen = Math.min(258, end - i);
    let maxLenSeen = 2;
    let cand = head[h];
    let steps = 0;
    const floor = Math.max(0, i - 32768);
    while (cand >= floor && cand >= 0 && steps < MAX_CHAIN && maxLenSeen < maxLen) {
      steps++;
      if (data[cand + maxLenSeen] === data[i + maxLenSeen]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l > maxLenSeen) {
          const d = i - cand;
          for (let x = maxLenSeen + 1; x <= l; x++) best[x] = d;
          maxLenSeen = l;
        }
      }
      cand = prev[cand];
    }
    prev[i] = head[h];
    head[h] = i;
    lenArr[at] = maxLenSeen >= 3 ? maxLenSeen : 0;
    if (maxLenSeen < 3) continue;
    for (let b = 0; b < 29; b++) {
      const l = Math.min(BOUNDS[b][1], maxLenSeen);
      distBound[at * 29 + b] = l >= BOUNDS[b][0] ? best[l] : 0;
    }
  }
}

// ---- DP parse of one block from precomputed matches ----
const BOUNDS = (() => {
  const b = [];
  for (let s = 0; s < 29; s++) b.push([LENGTH_BASE[s], s === 28 ? 258 : LENGTH_BASE[s + 1] - 1]);
  return b;
})();

function parseBlock(data, start, end, lenArr, distBound, litCost, lenCost, distCostFull) {
  const n = end - start;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const prevPos = new Int32Array(n + 1).fill(-1);
  const opLen = new Int32Array(n + 1);
  const opDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const pos = start + i;
    const lc = ci + litCost[data[pos]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc; prevPos[i + 1] = i; opLen[i + 1] = 1; opDist[i + 1] = 0;
    }
    const mlen = lenArr[i];
    if (mlen >= 3) {
      for (let b = 0; b < 29; b++) {
        const lo = BOUNDS[b][0];
        if (lo > mlen) break;
        const l = Math.min(BOUNDS[b][1], mlen);
        const d = distBound[i * 29 + b];
        if (d <= 0) continue;
        const c = ci + lenCost[b] + distCostFull[d];
        if (c < cost[i + l]) {
          cost[i + l] = c; prevPos[i + l] = i; opLen[i + l] = l; opDist[i + l] = d;
        }
      }
    }
  }
  const ops = [];
  let j = n;
  while (j > 0) {
    const p = prevPos[j];
    if (p < 0) return null; // no complete path (should not happen: literals cost <= 15)
    if (opLen[j] === 1) ops.push({ lit: data[start + p] });
    else ops.push({ len: opLen[j], dist: opDist[j] });
    j = p;
  }
  ops.reverse();
  return ops;
}

function freqsOf(ops) {
  const lf = new Float64Array(286);
  const df = new Float64Array(30);
  for (const op of ops) {
    if (op.lit !== undefined) lf[op.lit]++;
    else { lf[lengthSymbol(op.len)]++; df[distSymbol(op.dist)]++; }
  }
  lf[256] = 1;
  return { lf, df };
}
// Bit costs from Huffman lengths; an unused symbol costs 15 bits (finite).
function costsFromFreqs(freqs) {
  const lengths = huffmanLengths(freqs, 15);
  const c = new Float64Array(freqs.length);
  for (let i = 0; i < freqs.length; i++) c[i] = lengths[i] === 0 ? 15 : lengths[i];
  return c;
}

function writeDynamicBlock(bw, ops, last) {
  const { lf, df } = freqsOf(ops);
  const litLen = huffmanLengths(lf, 15);
  const distLen = huffmanLengths(df, 15);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  const cls = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); cls.push({ sym: 18, extra: take - 11, nbits: 7 }); r -= take; }
      if (r >= 3) { cls.push({ sym: 17, extra: r - 3, nbits: 3 }); r = 0; }
      while (r > 0) { cls.push({ sym: 0 }); r--; }
    } else {
      cls.push({ sym: v });
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); cls.push({ sym: 16, extra: take - 3, nbits: 2 }); r -= take; }
      while (r > 0) { cls.push({ sym: v }); r--; }
    }
    i += run;
  }
  const clFreq = new Float64Array(19);
  for (const e of cls) clFreq[e.sym]++;
  const clLen = huffmanLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[ORDER[hclen - 1]] === 0) hclen--;
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  bw.write(last ? 1 : 0, 1);
  bw.write(2, 2);
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.write(clLen[ORDER[k]], 3);
  for (const e of cls) {
    bw.write(clCode.codes[e.sym], clLen[e.sym]);
    if (e.sym === 16) bw.write(e.extra, 2);
    else if (e.sym === 17) bw.write(e.extra, 3);
    else if (e.sym === 18) bw.write(e.extra, 7);
  }
  for (const op of ops) {
    if (op.lit !== undefined) {
      bw.write(litCode.codes[op.lit], litLen[op.lit]);
    } else {
      const sym = lengthSymbol(op.len);
      bw.write(litCode.codes[sym], litLen[sym]);
      if (LENGTH_EXTRA[sym - 257] > 0) bw.write(op.len - LENGTH_BASE[sym - 257], LENGTH_EXTRA[sym - 257]);
      const ds = distSymbol(op.dist);
      bw.write(distCode.codes[ds], distLen[ds]);
      if (DIST_EXTRA[ds] > 0) bw.write(op.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.write(litCode.codes[256], litLen[256]);
}

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const BLOCK = 100000;

// Per-pass cost tables for the DP: lenCost[b] is the bit cost of length
// symbol 257+b (code length + extra bits); distCostFull[d] is the bit cost
// of distance d (code length + extra bits), for d = 1..32768.
function passCosts(litCost, distCost) {
  const lenCost = new Float64Array(29);
  for (let b = 0; b < 29; b++) lenCost[b] = litCost[257 + b] + LENGTH_EXTRA[b];
  const distCostFull = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const ds = distSymbol(d);
    distCostFull[d] = distCost[ds] + DIST_EXTRA[ds];
  }
  return { lenCost, distCostFull };
}

function deflateOptimal(data) {
  const bw = new BitWriter();
  const n = data.length;
  let start = 0;
  while (start < n) {
    const end = Math.min(n, start + BLOCK);
    const m = end - start;
    const lenArr = new Uint16Array(m);
    const distBound = new Int32Array(m * 29);
    findMatches(data, start, end, lenArr, distBound);
    // Pass 1 costs: literal costs from the block's byte frequencies,
    // length symbols 8 bits, distances 5 bits.
    const byteFreq = new Float64Array(286);
    for (let k = start; k < end; k++) byteFreq[data[k]]++;
    byteFreq[256] = 1;
    let litCost = costsFromFreqs(byteFreq);
    for (let s = 257; s <= 285; s++) litCost[s] = 8;
    let distCost = new Float64Array(30).fill(5);
    let pc = passCosts(litCost, distCost);
    let ops = parseBlock(data, start, end, lenArr, distBound, litCost, pc.lenCost, pc.distCostFull);
    // Pass 2 costs: from the first parse's frequencies.
    const { lf, df } = freqsOf(ops);
    litCost = costsFromFreqs(lf);
    distCost = costsFromFreqs(df);
    pc = passCosts(litCost, distCost);
    const ops2 = parseBlock(data, start, end, lenArr, distBound, litCost, pc.lenCost, pc.distCostFull);
    if (ops2 !== null) ops = ops2;
    writeDynamicBlock(bw, ops, end === n);
    start = end;
  }
  bw.align();
  const body = bw.result();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(data);
  out[2 + body.length] = (ad >>> 24) & 0xff;
  out[2 + body.length + 1] = (ad >>> 16) & 0xff;
  out[2 + body.length + 2] = (ad >>> 8) & 0xff;
  out[2 + body.length + 3] = ad & 0xff;
  return out;
}

// ---------- Main: one run over the whole set ----------
for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), encode(image.rgba, image.width, image.height));
}
