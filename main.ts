// png-squeeze rebuild r2: lossless PNG re-encoder.
// Pipeline per image: decode to RGBA, screen every lossless form (palette
// orders, grey/RGB/RGBA, transparent-key forms) against fixed, heuristic
// and brute-force row filters by zlib-6, then re-encode the winner (and a
// close runner-up) with an optimal-parsing DEFLATE (hash-chain matches with
// sublen records, iterated package-merge Huffman costs, exact block
// splitting with per-block re-parsing). Smallest file wins. Deterministic:
// fixed work budgets, no clocks, no randomness.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { Worker, isMainThread, workerData } from 'node:worker_threads';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC32 ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// ---------- decode (colour types 0,2,3,4,6 at bit depth 8) ----------
function decodePng(buf) {
  let pos = 8, w = 0, h = 0, ct = 6, plte = null, trns = null;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; }
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : ct === 4 ? 2 : 1;
  const stride = w * bpp;
  const img = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const ro = y * (stride + 1) + 1, oo = y * stride, po = oo - stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? img[oo + i - bpp] : 0;
      const b = y > 0 ? img[po + i] : 0;
      const c = y > 0 && i >= bpp ? img[po + i - bpp] : 0;
      let p = 0;
      if (f === 1) p = a;
      else if (f === 2) p = b;
      else if (f === 3) p = (a + b) >> 1;
      else if (f === 4) {
        const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      img[oo + i] = (raw[ro + i] + p) & 255;
    }
  }
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    if (ct === 6) { rgba[o] = img[i * 4]; rgba[o + 1] = img[i * 4 + 1]; rgba[o + 2] = img[i * 4 + 2]; rgba[o + 3] = img[i * 4 + 3]; }
    else if (ct === 2) { rgba[o] = img[i * 3]; rgba[o + 1] = img[i * 3 + 1]; rgba[o + 2] = img[i * 3 + 2]; rgba[o + 3] = 255; }
    else if (ct === 4) { rgba[o] = rgba[o + 1] = rgba[o + 2] = img[i * 2]; rgba[o + 3] = img[i * 2 + 1]; }
    else if (ct === 0) { rgba[o] = rgba[o + 1] = rgba[o + 2] = img[i]; rgba[o + 3] = 255; }
    else if (ct === 3) {
      const idx = img[i];
      rgba[o] = plte[idx * 3]; rgba[o + 1] = plte[idx * 3 + 1]; rgba[o + 2] = plte[idx * 3 + 2];
      rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { w, h, rgba };
}

// ---------- filtering ----------
function filterRow(row, prev, bpp, f, out) {
  for (let i = 0; i < row.length; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let p = 0;
    if (f === 1) p = a;
    else if (f === 2) p = b;
    else if (f === 3) p = (a + b) >> 1;
    else if (f === 4) {
      const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
      p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[i] = (row[i] - p) & 255;
  }
}
const ENT_CNT = new Int32Array(256);
function rowEntropy(d) {
  ENT_CNT.fill(0);
  for (let i = 0; i < d.length; i++) ENT_CNT[d[i]]++;
  let e = 0;
  const n = d.length;
  for (let i = 0; i < 256; i++) { const c = ENT_CNT[i]; if (c) e -= c * Math.log2(c / n); }
  return e;
}
function signedSum(d) {
  let s = 0;
  for (let i = 0; i < d.length; i++) s += d[i] < 128 ? d[i] : 256 - d[i];
  return s;
}
const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;
function pairsOf(d) {
  let n = 0;
  const st = ++pairStamp;
  for (let i = 1; i < d.length; i++) {
    const p = (d[i - 1] << 8) | d[i];
    if (PAIR_SEEN[p] !== st) { PAIR_SEEN[p] = st; n++; }
  }
  return n;
}
function filtered(samples, w, h, bpp, choice) {
  const stride = w * bpp;
  const rowLen = stride + 1;
  const out = Buffer.alloc(h * rowLen);
  const trial = Buffer.alloc(rowLen);
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    if (typeof choice === 'number') {
      out[at] = choice;
      filterRow(cur, prev, bpp, choice, out.subarray(at + 1, at + rowLen));
      continue;
    }
    const before = out.subarray(Math.max(0, at - 8192), at);
    let bestF = 0, bestC = Infinity;
    for (let f = 0; f < 5; f++) {
      trial[0] = f;
      filterRow(cur, prev, bpp, f, trial.subarray(1));
      let c;
      if (choice === 'minsum') c = signedSum(trial.subarray(1));
      else if (choice === 'pairs') c = pairsOf(trial.subarray(1));
      else if (choice === 'entropy') c = rowEntropy(trial.subarray(1));
      else c = deflateSync(trial, before.length === 0 ? { level: 1, memLevel: 9 } : { level: 1, memLevel: 9, dictionary: before }).length;
      if (c < bestC) { bestC = c; bestF = f; }
    }
    trial[0] = bestF;
    filterRow(cur, prev, bpp, bestF, trial.subarray(1));
    trial.copy(out, at);
  }
  return out;
}

// Coordinate descent on row filters: start from brute-force choices, then
// flip each row's filter if a windowed deflate (this row + next 3, with the
// stream prefix as dictionary) gets smaller.
function buildPng(w, h, ct, extraChunks, comp) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = ct;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), ...extraChunks, chunk('IDAT', comp), chunk('IEND', Buffer.alloc(0)),
  ]);
}

function analyse(rgba) {
  let opaque = true, grey = true;
  const counts = new Map();
  const first = new Map();
  let many = false;
  for (let d = 0, i = 0; d < rgba.length; d += 4, i++) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (!many) {
      const k = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const c = counts.get(k);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else { counts.set(k, 1); first.set(k, i); }
      } else counts.set(k, c + 1);
    }
  }
  const colours = many ? null : [...counts.entries()].map(([k, count]) => ({
    rgba: [(k >>> 24) & 255, (k >>> 16) & 255, (k >>> 8) & 255, k & 255], word: k, count, first: first.get(k),
  }));
  return { opaque, grey, colours };
}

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
  const out = Buffer.alloc(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const tx = x.rgba[3] === 255 ? 1 : 0;
    const ty = y.rgba[3] === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = Buffer.alloc(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Buffer.from(entries.slice(0, transparent).map(c => c.rgba[3]));
  const n = rgba.length >>> 2;
  const indices = Buffer.alloc(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0);
  }
  return { plte, trns, indices };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ ct: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Buffer.from([0, key]);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Buffer.from([0, (key >>> 16) & 255, 0, (key >>> 8) & 255, 0, key & 255]);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 'brute'] });
  return forms;
}

function extraChunksOf(form) {
  const extra = [];
  if (form.plte !== null) extra.push(chunk('PLTE', form.plte));
  if (form.trns !== null) extra.push(chunk('tRNS', form.trns));
  return extra;
}

function deflateConfig(n, rowLen) {
  if (n <= 1200000) return { chainLimit: 128, iterations: 5, allLengths: false, splitStep: 400, splitRounds: 1, blockRounds: 1, rowLen };
  return { chainLimit: 64, iterations: 3, allLengths: false, splitStep: 600, splitRounds: 1, blockRounds: 1, rowLen };
}

function squeeze(w, h, rgba) {
  const candidates = [];
  for (const form of formsOf(rgba)) {
    const chunks = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    for (const choice of form.filters) {
      const data = filtered(form.samples, w, h, form.bpp, choice);
      const bytes = deflateSync(data, { level: 6, memLevel: 8 }).length + chunks;
      candidates.push({ form, choice, data, bytes });
    }
  }
  candidates.sort((a, b) => a.bytes - b.bytes);
  const best = candidates[0];
  const brute = candidates.find(c => c.choice === 'brute' && c.form.ct !== 3);
  const flip = candidates.find(c => c.choice === 'flip' && c.form.ct !== 3);
  const picked = [flip && flip.bytes <= best.bytes * 1.005 ? flip : brute && brute.bytes <= best.bytes * 1.005 ? brute : best];
  let winner = null;
  for (const c of picked) {
    const cfg = deflateConfig(c.data.length, w * c.form.bpp + 1);
    const first = deflateOptimal(c.data, cfg);
    let png = buildPng(w, h, c.form.ct, extraChunksOf(c.form), first.buf);
    if (!winner || png.length < winner.length) winner = png;
  }
  const fallback = buildPng(w, h, best.form.ct, extraChunksOf(best.form), deflateSync(best.data, { level: 9, memLevel: 9 }));
  return winner.length <= fallback.length ? winner : fallback;
}

// DEFLATE v4: hash-chain matches with sublen buckets, optimal parsing with
// package-merge Huffman costs, exact block splitting, per-block re-parse.
const LENGTH_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LENGTH_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
const CLEN_ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
const SUB_BUCKETS = [3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,19,23,27,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_CANDIDATES = [11,13,15,17,19,23,27,35,43,51,59,67,83,99,115,131,163,195,227,258];

const LEN_SYM = new Uint8Array(259);
for (let l = 3; l <= 258; l++) { let s = 28; while (s > 0 && LENGTH_BASE[s] > l) s--; LEN_SYM[l] = s; }
const DIST_SYM = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) { let s = 29; while (s > 0 && DIST_BASE[s] > d) s--; DIST_SYM[d] = s; }
function lengthSymbol(len) { return LEN_SYM[len]; }
function distSymbol(d) { return DIST_SYM[d]; }

const REC_K = 16;
function findMatches(data, chainLimit, rowLen = 0) {
  const n = data.length;
  const mLen = new Uint16Array(n);
  const mDist = new Uint16Array(n);
  const recLen = new Uint16Array(n * REC_K);
  const recDist = new Uint16Array(n * REC_K);
  const recCount = new Uint8Array(n);
  const HASH_SIZE = 131072, HASH_MASK = HASH_SIZE - 1;
  const head3 = new Int32Array(HASH_SIZE).fill(-1);
  const prev3 = new Int32Array(n).fill(-1);
  const head4 = new Int32Array(HASH_SIZE).fill(-1);
  const prev4 = new Int32Array(n).fill(-1);
  const head6 = new Int32Array(HASH_SIZE).fill(-1);
  const prev6 = new Int32Array(n).fill(-1);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const words = new Uint32Array(n);
  for (let i = 0; i + 3 < n; i++) words[i] = (data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24)) >>> 0;
  const scratchL = new Int32Array(64);
  const scratchD = new Int32Array(64);
  const h6L = new Int32Array(64);
  const h6D = new Int32Array(64);
  const hash3 = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK);
  const hash4 = (i) => ((words[i] * 0x9e3779b1) >>> 15) & HASH_MASK;
  const hash6 = (i) => (((words[i] * 0x9e3779b1) ^ (data[i + 4] << 16) ^ (data[i + 5] << 24)) >>> 15) & HASH_MASK;
  for (let i = 0; i + 2 < n; i++) {
    const maxLen = Math.min(258, n - i);
    const ro = i * REC_K;
    let rc = 0;
    let bestLen = 0, bestDist = 0;
    // nearest trigram (len-3 record)
    let d3 = 0;
    {
      let cand = head3[hash3(i)];
      let steps = 32;
      while (cand >= 0 && steps-- > 0) {
        const dist = i - cand;
        if (dist > 32768) break;
        if (data[cand] === data[i] && data[cand + 1] === data[i + 1] && data[cand + 2] === data[i + 2]) { d3 = dist; break; }
        cand = prev3[cand];
      }
    }
    // row candidates first (vertical matches); a long one shortens the hash walk
    let rowSn = 0;
    let rowBest = 0;
    if (rowLen > 0) {
      const tri = words[i] & 0xffffff;
      for (let dist = rowLen; dist <= 32768 && dist <= i; dist += rowLen) {
        const cand = i - dist;
        if ((words[cand] & 0xffffff) !== tri) continue;
        let len = 3;
        if (maxLen >= 4 && words[cand] === words[i]) {
          len = 4;
          while (len + 4 <= maxLen && words[cand + len] === words[i + len]) len += 4;
        }
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
        scratchL[rowSn] = len; scratchD[rowSn] = dist; rowSn++;
        if (len > rowBest) rowBest = len;
      }
    }
    // hash-4 chain for len>=4 records
    if (i + 3 < n) {
      let cand = head4[hash4(i)];
      let chain = rowBest >= 64 ? Math.min(chainLimit, 32) : rowBest >= 32 ? Math.min(chainLimit, 64) : chainLimit;
      const word = words[i];
      while (cand >= 0 && chain-- > 0) {
        const dist = i - cand;
        if (dist > 32768) break;
        if (bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) {
          let len = 0;
          if (words[cand] === word) {
            len = 4;
            while (len + 4 <= maxLen && words[cand + len] === words[i + len]) len += 4;
            while (len < maxLen && data[cand + len] === data[i + len]) len++;
          }
          if (len > bestLen) {
            bestLen = len; bestDist = dist;
            if (rc < REC_K) { recLen[ro + rc] = len; recDist[ro + rc] = dist; rc++; }
            else { recLen[ro + REC_K - 1] = len; recDist[ro + REC_K - 1] = dist; }
            if (len >= maxLen) break;
            if (len >= 128) chain = Math.min(chain, 16);
          }
        }
        cand = prev4[cand];
      }
    }
    // hash-6 chain: fewer, longer candidates reaching farther back
    let h6n = 0;
    if (i + 5 < n) {
      let cand = head6[hash6(i)];
      let chain = 96;
      const word = words[i];
      const b4 = data[i + 4], b5 = data[i + 5];
      let h6best = 0;
      while (cand >= 0 && chain-- > 0) {
        const dist = i - cand;
        if (dist > 32768) break;
        if ((h6best === 0 || data[cand + h6best] === data[i + h6best]) && words[cand] === word && data[cand + 4] === b4 && data[cand + 5] === b5) {
          let len = 6;
          while (len + 4 <= maxLen && words[cand + len] === words[i + len]) len += 4;
          while (len < maxLen && data[cand + len] === data[i + len]) len++;
          if (len > h6best) {
            h6best = len;
            if (h6n < 64) { h6L[h6n] = len; h6D[h6n] = dist; h6n++; }
            if (len >= maxLen) break;
          }
        }
        cand = prev6[cand];
      }
    }
    if (rowSn > 0) {
      const sn = rowSn;
      if (sn > 0) {
        let p = 0, q = 0;
        const oldRc = rc;
        rc = 0; bestLen = 0; bestDist = 0;
        while (p < oldRc || q < sn) {
          let len, dist;
          if (q >= sn || (p < oldRc && recDist[ro + p] <= scratchD[q])) { len = recLen[ro + p]; dist = recDist[ro + p]; p++; }
          else { len = scratchL[q]; dist = scratchD[q]; q++; }
          if (len > bestLen) {
            bestLen = len; bestDist = dist;
            if (rc < REC_K) { recLen[ro + rc] = len; recDist[ro + rc] = dist; rc++; }
            else { recLen[ro + REC_K - 1] = len; recDist[ro + REC_K - 1] = dist; }
          }
        }
      }
    }
    if (h6n > 0) {
      let p = 0, q = 0;
      const oldRc = rc;
      rc = 0; bestLen = 0; bestDist = 0;
      while (p < oldRc || q < h6n) {
        let len, dist;
        if (q >= h6n || (p < oldRc && recDist[ro + p] <= h6D[q])) { len = recLen[ro + p]; dist = recDist[ro + p]; p++; }
        else { len = h6L[q]; dist = h6D[q]; q++; }
        if (len > bestLen) {
          bestLen = len; bestDist = dist;
          if (rc < REC_K) { recLen[ro + rc] = len; recDist[ro + rc] = dist; rc++; }
          else { recLen[ro + REC_K - 1] = len; recDist[ro + REC_K - 1] = dist; }
        }
      }
    }
    if (d3 > 0 && (rc === 0 || d3 < recDist[ro])) {
      if (rc < REC_K) {
        for (let k = rc; k > 0; k--) { recLen[ro + k] = recLen[ro + k - 1]; recDist[ro + k] = recDist[ro + k - 1]; }
        rc++;
      } else {
        for (let k = REC_K - 1; k > 0; k--) { recLen[ro + k] = recLen[ro + k - 1]; recDist[ro + k] = recDist[ro + k - 1]; }
      }
      recLen[ro] = 3; recDist[ro] = d3;
      if (bestLen < 3) { bestLen = 3; bestDist = d3; }
    }
    mLen[i] = bestLen; mDist[i] = bestDist; recCount[i] = rc;
    const h3 = hash3(i);
    prev3[i] = head3[h3]; head3[h3] = i;
    if (i + 3 < n) { const h4 = hash4(i); prev4[i] = head4[h4]; head4[h4] = i; }
    if (i + 5 < n) { const h6 = hash6(i); prev6[i] = head6[h6]; head6[h6] = i; }
  }
  return { mLen, mDist, recLen, recDist, recCount };
}

// Package-merge with flat typed arrays + radix sort (exact length-limited Huffman).
const HUFF_W = new Int32Array(8192);
const HUFF_SYM = new Int32Array(8192);
const HUFF_A = new Int32Array(8192);
const HUFF_B = new Int32Array(8192);
const HUFF_BUF = new Int32Array(8192);
const HUFF_CNT = new Int32Array(256);
function radixSortByW(ids, len) {
  let src = ids, dst = HUFF_BUF;
  for (let shift = 0; shift < 24; shift += 8) {
    HUFF_CNT.fill(0);
    for (let i = 0; i < len; i++) HUFF_CNT[(HUFF_W[src[i]] >>> shift) & 255]++;
    let sum = 0;
    for (let b = 0; b < 256; b++) { const c = HUFF_CNT[b]; HUFF_CNT[b] = sum; sum += c; }
    for (let i = 0; i < len; i++) { const id = src[i]; dst[HUFF_CNT[(HUFF_W[id] >>> shift) & 255]++] = id; }
    const t = src; src = dst; dst = t;
  }
  if (src !== ids) ids.set(src.subarray(0, len));
  return ids;
}
function huffmanLengths(counts, limit = 15) {
  const n = counts.length;
  const lengths = new Array(n).fill(0);
  let usedCount = 0, onlySym = -1;
  for (let i = 0; i < n; i++) if (counts[i] > 0) { usedCount++; onlySym = i; }
  if (usedCount === 0) return lengths;
  if (usedCount === 1) { lengths[onlySym] = 1; return lengths; }
  let nodeCount = 0;
  const singles = new Int32Array(usedCount);
  let si = 0;
  for (let i = 0; i < n; i++) if (counts[i] > 0) {
    HUFF_W[nodeCount] = counts[i]; HUFF_SYM[nodeCount] = i; HUFF_A[nodeCount] = -1; HUFF_B[nodeCount] = -1;
    singles[si++] = nodeCount++;
  }
  radixSortByW(singles, usedCount);
  let list = new Int32Array(usedCount * 2);
  list.set(singles);
  let listLen = usedCount;
  const merged = new Int32Array(usedCount);
  for (let level = 1; level < limit; level++) {
    let mLen = 0;
    for (let i = 0; i + 1 < listLen; i += 2) {
      const a = list[i], b = list[i + 1];
      HUFF_W[nodeCount] = HUFF_W[a] + HUFF_W[b]; HUFF_SYM[nodeCount] = -1; HUFF_A[nodeCount] = a; HUFF_B[nodeCount] = b;
      merged[mLen++] = nodeCount++;
    }
    list.set(singles); list.set(merged.subarray(0, mLen), usedCount);
    listLen = usedCount + mLen;
    radixSortByW(list, listLen);
  }
  const need = 2 * usedCount - 2;
  const stack = new Int32Array(8192);
  for (let i = 0; i < need; i++) {
    let sp = 0;
    stack[sp++] = list[i];
    while (sp > 0) {
      const id = stack[--sp];
      if (HUFF_SYM[id] >= 0) lengths[HUFF_SYM[id]]++;
      else { stack[sp++] = HUFF_A[id]; stack[sp++] = HUFF_B[id]; }
    }
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const maxBits = Math.max(...lengths, 0);
  const blCount = new Array(maxBits + 1).fill(0);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Array(maxBits + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Array(lengths.length).fill(0);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) codes[i] = nextCode[lengths[i]]++;
  return codes;
}

function parseRange(data, start, end, mLen, mDist, recLen, recDist, recCount, litCosts, distCosts, allLengths = false) {
  const n = end - start;
  const dp = new Int32Array(n + 1);
  const choiceLen = new Uint16Array(n);
  const choiceDist = new Uint16Array(n);
  const lenCost = new Int32Array(259);
  for (let l = 3; l <= 258; l++) { const s = LEN_SYM[l]; lenCost[l] = litCosts[257 + s] + LENGTH_EXTRA[s] * 16; }
  const distSymCost = new Int32Array(30);
  for (let s = 0; s < 30; s++) distSymCost[s] = distCosts[s] + DIST_EXTRA[s] * 16;
  dp[n] = 0;
  for (let ii = n - 1; ii >= 0; ii--) {
    const i = start + ii;
    let best = litCosts[data[i]] + dp[ii + 1];
    let bestLen = 0, bestDist = 0;
    const ml = mLen[i];
    if (ml >= 3) {
      const maxL = Math.min(ml, n - ii);
      const ro = i * REC_K;
      const rc = recCount[i];
      let prevL = 2;
      for (let k = 0; k < rc; k++) {
        const lim = Math.min(recLen[ro + k], maxL);
        const d = recDist[ro + k];
        const dc = distSymCost[DIST_SYM[d]];
        const from = Math.max(3, prevL + 1);
        if (allLengths) {
          for (let l = from; l <= lim; l++) {
            const c = lenCost[l] + dc + dp[ii + l];
            if (c < best) { best = c; bestLen = l; bestDist = d; }
          }
        } else {
          const allTo = Math.min(lim, 28);
          for (let l = from; l <= allTo; l++) {
            const c = lenCost[l] + dc + dp[ii + l];
            if (c < best) { best = c; bestLen = l; bestDist = d; }
          }
          if (lim > 28) {
            for (const l of LEN_CANDIDATES) {
              if (l <= 28 || l <= prevL) continue;
              if (l > lim) break;
              const c = lenCost[l] + dc + dp[ii + l];
              if (c < best) { best = c; bestLen = l; bestDist = d; }
            }
            const c = lenCost[lim] + dc + dp[ii + lim];
            if (c < best) { best = c; bestLen = lim; bestDist = d; }
          }
        }
        prevL = lim;
        if (lim >= maxL) break;
      }
    }
    dp[ii] = best; choiceLen[ii] = bestLen; choiceDist[ii] = bestDist;
  }
  const lit = new Int16Array(n).fill(-1);
  const len = new Uint16Array(n);
  const dist = new Uint16Array(n);
  let sc = 0;
  for (let ii = 0; ii < n;) {
    const l = choiceLen[ii];
    if (l >= 3) { len[sc] = l; dist[sc] = choiceDist[ii]; sc++; ii += l; }
    else { lit[sc] = data[start + ii]; sc++; ii++; }
  }
  return { n: sc, lit, len, dist };
}

function countSymbols(syms) {
  const litCounts = new Array(288).fill(0);
  const distCounts = new Array(30).fill(0);
  for (let i = 0; i < syms.n; i++) {
    if (syms.lit[i] >= 0) litCounts[syms.lit[i]]++;
    else { litCounts[257 + LEN_SYM[syms.len[i]]]++; distCounts[DIST_SYM[syms.dist[i]]]++; }
  }
  litCounts[256] = 1;
  return { litCounts, distCounts };
}
function concatSyms(list) {
  let total = 0;
  for (const s of list) total += s.n;
  const lit = new Int16Array(total).fill(-1);
  const len = new Uint16Array(total);
  const dist = new Uint16Array(total);
  let o = 0;
  for (const s of list) { lit.set(s.lit.subarray(0, s.n), o); len.set(s.len.subarray(0, s.n), o); dist.set(s.dist.subarray(0, s.n), o); o += s.n; }
  return { n: total, lit, len, dist };
}

function costsFromLengths(litLengths, distLengths) {
  return {
    litCosts: litLengths.map(l => (l === 0 ? 24 : l)),
    distCosts: distLengths.map(l => (l === 0 ? 24 : l)),
  };
}

// Float entropy costs scaled x16: smoother than integer Huffman lengths and
// unused symbols cost ~log2(total) instead of a flat 24.
function costsFromCounts(litCounts, distCounts) {
  let lt = 0, dt = 0;
  for (const c of litCounts) lt += c;
  for (const c of distCounts) dt += c;
  const litCosts = litCounts.map(c => Math.round(16 * Math.log2((lt + 288) / (c + 1))));
  const distCosts = distCounts.map(c => Math.round(16 * Math.log2((dt + 30) / (c + 1))));
  return { litCosts, distCosts };
}

function blockHeaderBits(litLengths, distLengths) {
  let hlit = 29; while (hlit > 0 && litLengths[256 + hlit] === 0) hlit--;
  let hdist = 29; while (hdist > 0 && distLengths[hdist] === 0) hdist--;
  const all = litLengths.slice(0, 257 + hlit).concat(distLengths.slice(0, hdist + 1));
  const rle = [];
  for (let i = 0; i < all.length;) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); rle.push({ s: 18, extra: take - 11, bits: 7 }); r -= take; }
      if (r >= 3) { rle.push({ s: 17, extra: r - 3, bits: 3 }); r = 0; }
      while (r-- > 0) rle.push({ s: 0, extra: 0, bits: 0 });
    } else {
      rle.push({ s: v, extra: 0, bits: 0 });
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); rle.push({ s: 16, extra: take - 3, bits: 2 }); r -= take; }
      while (r-- > 0) rle.push({ s: v, extra: 0, bits: 0 });
    }
    i += run;
  }
  const clCounts = new Array(19).fill(0);
  for (const r of rle) clCounts[r.s]++;
  const clLengths = huffmanLengths(clCounts, 7);
  let lastNeeded = 0;
  for (let i = 0; i < 19; i++) if (clLengths[CLEN_ORDER[i]] > 0) lastNeeded = i;
  const hclen = Math.max(0, lastNeeded - 3);
  let bits = 3 + 5 + 5 + 4 + (hclen + 4) * 3;
  for (const r of rle) bits += clLengths[r.s] + r.bits;
  return { bits, hlit, hdist, hclen, rle, clLengths };
}

function blockCostFromCounts(litCounts, distCounts, extraBits) {
  const litLengths = huffmanLengths(litCounts);
  const distLengths = huffmanLengths(distCounts);
  let bits = blockHeaderBits(litLengths, distLengths).bits + litLengths[256] + extraBits;
  for (let i = 0; i < 288; i++) if (litCounts[i] && i !== 256) bits += litCounts[i] * litLengths[i];
  for (let i = 0; i < 30; i++) if (distCounts[i]) bits += distCounts[i] * distLengths[i];
  const fixed = fixedBlockBits(litCounts, distCounts, extraBits);
  if (fixed < bits) bits = fixed;
  return { bits, litLengths, distLengths };
}

function splitBlocks(syms, STEP = 8000) {
  const bounds = [];
  for (let i = 0; i < syms.n; i += STEP) bounds.push(i);
  bounds.push(syms.n);
  const m = bounds.length;
  const litPre = [], distPre = [], extraPre = [0];
  const litC = new Array(288).fill(0), distC = new Array(30).fill(0);
  let bi = 0, extra = 0;
  litPre.push(litC.slice()); distPre.push(distC.slice());
  for (let i = 0; i < syms.n; i++) {
    if (syms.lit[i] >= 0) litC[syms.lit[i]]++;
    else { litC[257 + LEN_SYM[syms.len[i]]]++; distC[DIST_SYM[syms.dist[i]]]++; extra += LENGTH_EXTRA[LEN_SYM[syms.len[i]]] + DIST_EXTRA[DIST_SYM[syms.dist[i]]]; }
    if (i + 1 === bounds[bi + 1]) { bi++; litPre.push(litC.slice()); distPre.push(distC.slice()); extraPre.push(extra); }
  }
  // Entropy-approximate segment cost for the split DP (exact Huffman costs
  // are used again at emit time): bits ~= sum c*log2(total/c) + extra + header.
  const maxCount = syms.n + 1;
  const clog = new Float64Array(maxCount + 1);
  for (let c = 2; c <= maxCount; c++) clog[c] = c * Math.log2(c);
  const segCost = (a, b) => {
    let lt = 1, dt = 0, used = 1;
    let sum = 0;
    for (let i = 0; i < 288; i++) {
      if (i === 256) continue;
      const c = litPre[b][i] - litPre[a][i];
      if (c) { lt += c; sum += clog[c]; used++; }
    }
    let dsum = 0;
    for (let i = 0; i < 30; i++) {
      const c = distPre[b][i] - distPre[a][i];
      if (c) { dt += c; dsum += clog[c]; used++; }
    }
    let bits = lt * Math.log2(lt) - sum + (extraPre[b] - extraPre[a]);
    if (dt > 0) bits += dt * Math.log2(dt) - dsum;
    bits += 120 + 3 * used;
    return bits;
  };
  const dp = new Array(m).fill(Infinity); dp[0] = 0;
  const from = new Array(m).fill(0);
  for (let b = 1; b < m; b++) {
    for (let a = Math.max(0, b - 64); a < b; a++) {
      const c = dp[a] + segCost(a, b);
      if (c < dp[b]) { dp[b] = c; from[b] = a; }
    }
  }
  const blocks = [];
  for (let b = m - 1; b > 0; b = from[b]) blocks.unshift([bounds[from[b]], bounds[b]]);
  return blocks;
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(value, bits) {
    this.acc |= value << this.nbits;
    this.nbits += bits;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 255); this.acc >>= 8; this.nbits -= 8; }
  }
  writeRev(code, bits) {
    let rev = 0;
    for (let i = 0; i < bits; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.write(rev, bits);
  }
  finish() { if (this.nbits > 0) this.bytes.push(this.acc & 255); return Buffer.from(this.bytes); }
}

const FIXED_LIT = Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8));
const FIXED_DIST = new Array(30).fill(5);
function fixedBlockBits(litCounts, distCounts, extraBits) {
  let bits = 3 + 7 + extraBits;
  for (let i = 0; i < 288; i++) if (litCounts[i] && i !== 256) bits += litCounts[i] * FIXED_LIT[i];
  for (let i = 0; i < 30; i++) if (distCounts[i]) bits += distCounts[i] * 5;
  return bits;
}
function emitBlock(bw, syms, isFinal) {
  const { litCounts, distCounts } = countSymbols(syms);
  let extraBits = 0;
  for (let i = 0; i < syms.n; i++) if (syms.lit[i] < 0) extraBits += LENGTH_EXTRA[LEN_SYM[syms.len[i]]] + DIST_EXTRA[DIST_SYM[syms.dist[i]]];
  const dyn = blockCostFromCounts(litCounts, distCounts, extraBits);
  if (fixedBlockBits(litCounts, distCounts, extraBits) < dyn.bits) {
    const litCodes = canonicalCodes(FIXED_LIT);
    const distCodes = canonicalCodes(FIXED_DIST);
    bw.write(isFinal ? 1 : 0, 1);
    bw.write(1, 2);
    for (let i = 0; i < syms.n; i++) {
      if (syms.lit[i] >= 0) bw.writeRev(litCodes[syms.lit[i]], FIXED_LIT[syms.lit[i]]);
      else {
        const ls = LEN_SYM[syms.len[i]], ds = DIST_SYM[syms.dist[i]];
        bw.writeRev(litCodes[257 + ls], FIXED_LIT[257 + ls]);
        if (LENGTH_EXTRA[ls]) bw.write(syms.len[i] - LENGTH_BASE[ls], LENGTH_EXTRA[ls]);
        bw.writeRev(distCodes[ds], 5);
        if (DIST_EXTRA[ds]) bw.write(syms.dist[i] - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    bw.writeRev(litCodes[256], FIXED_LIT[256]);
    return;
  }
  const litLengths = dyn.litLengths;
  const distLengths = dyn.distLengths;
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  const hdr = blockHeaderBits(litLengths, distLengths);
  const clCodes = canonicalCodes(hdr.clLengths);
  bw.write(isFinal ? 1 : 0, 1);
  bw.write(2, 2);
  bw.write(hdr.hlit, 5);
  bw.write(hdr.hdist, 5);
  bw.write(hdr.hclen, 4);
  for (let i = 0; i <= hdr.hclen + 3; i++) bw.write(hdr.clLengths[CLEN_ORDER[i]], 3);
  for (const r of hdr.rle) { bw.writeRev(clCodes[r.s], hdr.clLengths[r.s]); if (r.bits) bw.write(r.extra, r.bits); }
  for (let i = 0; i < syms.n; i++) {
    if (syms.lit[i] >= 0) bw.writeRev(litCodes[syms.lit[i]], litLengths[syms.lit[i]]);
    else {
      const ls = LEN_SYM[syms.len[i]], ds = DIST_SYM[syms.dist[i]];
      bw.writeRev(litCodes[257 + ls], litLengths[257 + ls]);
      if (LENGTH_EXTRA[ls]) bw.write(syms.len[i] - LENGTH_BASE[ls], LENGTH_EXTRA[ls]);
      bw.writeRev(distCodes[ds], distLengths[ds]);
      if (DIST_EXTRA[ds]) bw.write(syms.dist[i] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeRev(litCodes[256], litLengths[256]);
}

function adler32(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length; i++) { a = (a + buf[i]) % 65521; b = (b + a) % 65521; }
  return ((b << 16) | a) >>> 0;
}

function deflateOptimal(data, { chainLimit = 96, iterations = 4, allLengths = false, splitStep = 8000, splitRounds = 1, blockRounds = 2, rowLen = 0 } = {}) {
  const { mLen, mDist, recLen, recDist, recCount } = findMatches(data, chainLimit, rowLen);
  const hist = new Array(288).fill(0);
  for (let i = 0; i < data.length; i++) hist[data[i]]++;
  hist[256] = 1;
  const init = costsFromCounts(hist, new Array(30).fill(1));
  let litCosts = init.litCosts;
  let distCosts = init.distCosts;
  let syms = null;
  let prevBits = Infinity;
  for (let it = 0; it < iterations; it++) {
    syms = parseRange(data, 0, data.length, mLen, mDist, recLen, recDist, recCount, litCosts, distCosts, allLengths);
    const { litCounts, distCounts } = countSymbols(syms);
    const c = costsFromCounts(litCounts, distCounts);
    litCosts = c.litCosts; distCosts = c.distCosts;
    let bits = 0;
    for (let i2 = 0; i2 < 288; i2++) bits += litCounts[i2] * litCosts[i2];
    for (let i2 = 0; i2 < 30; i2++) bits += distCounts[i2] * distCosts[i2];
    if (prevBits - bits < prevBits * 0.0003) break;
    prevBits = bits;
  }
  let blocks = null;
  for (let round = 0; round < splitRounds; round++) {
    const ranges = splitBlocks(syms, splitStep);
    const byteRanges = [];
    {
      let pos = 0;
      const symByte = new Int32Array(syms.n + 1);
      for (let i = 0; i < syms.n; i++) { symByte[i] = pos; pos += syms.lit[i] >= 0 ? 1 : syms.len[i]; }
      symByte[syms.n] = pos;
      for (const [a, b] of ranges) byteRanges.push([symByte[a], symByte[b]]);
    }
    blocks = [];
    for (const [bs, be] of byteRanges) {
      let bsyms = parseRange(data, bs, be, mLen, mDist, recLen, recDist, recCount, litCosts, distCosts, allLengths);
      for (let it = 0; it < blockRounds; it++) {
        const { litCounts, distCounts } = countSymbols(bsyms);
        const c = costsFromCounts(litCounts, distCounts);
        bsyms = parseRange(data, bs, be, mLen, mDist, recLen, recDist, recCount, c.litCosts, c.distCosts, allLengths);
      }
      blocks.push(bsyms);
    }
    syms = concatSyms(blocks);
  }
  const bw = new BitWriter();
  blocks.forEach((b, i) => emitBlock(bw, b, i === blocks.length - 1));
  const body = bw.finish();
  const out = Buffer.alloc(body.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  body.copy(out, 2);
  out.writeUInt32BE(adler32(data), body.length + 2);
  return { buf: out, litCosts };
}

function runOne(id) {
  const { w, h, rgba } = decodePng(readFileSync(join(I, id, 'image.png')));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(w, h, rgba));
}
if (!isMainThread) {
  runOne(workerData.id);
} else {
  const ids = readdirSync(I).sort();
  const NW = Math.min(8, ids.length);
  let next = 0;
  const workers = [];
  for (let k = 0; k < NW; k++) {
    const spawn = () => {
      if (next >= ids.length) return;
      const id = ids[next++];
      const wk = new Worker(new URL(import.meta.url), { workerData: { id } });
      wk.on('exit', (code) => { if (code !== 0) process.exitCode = code; spawn(); });
      wk.on('error', () => { process.exitCode = 1; });
      workers.push(wk);
    };
    spawn();
  }
}
