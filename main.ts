import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error("bad png signature");
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idat = [];
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") {
      palette = Buffer.from(data);
    } else if (type === "tRNS") {
      trns = Buffer.from(data);
    } else if (type === "IDAT") {
      idat.push(Buffer.from(data));
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error("unsupported png layout");
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (!channels) throw new Error("unsupported color type");
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const rowBytes = width * channels;
  const stride = rowBytes + 1;
  if (raw.length < stride * height) throw new Error("short image data");
  const src = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * stride];
    const rowIn = y * stride + 1;
    const rowOut = y * rowBytes;
    const prevOut = rowOut - rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const left = x >= channels ? src[rowOut + x - channels] : 0;
      const up = y > 0 ? src[prevOut + x] : 0;
      const upLeft = y > 0 && x >= channels ? src[prevOut + x - channels] : 0;
      let v = raw[rowIn + x];
      if (filter === 1) v = (v + left) & 255;
      else if (filter === 2) v = (v + up) & 255;
      else if (filter === 3) v = (v + ((left + up) >> 1)) & 255;
      else if (filter === 4) v = (v + paeth(left, up, upLeft)) & 255;
      else if (filter !== 0) throw new Error("bad filter");
      src[rowOut + x] = v;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  const trnsGrey = colorType === 0 && trns && trns.length >= 2 ? trns.readUInt16BE(0) : -1;
  const trnsRgb = colorType === 2 && trns && trns.length >= 6 ? [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)] : null;
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    if (colorType === 6) {
      rgba[p] = src[i * 4]; rgba[p + 1] = src[i * 4 + 1]; rgba[p + 2] = src[i * 4 + 2]; rgba[p + 3] = src[i * 4 + 3];
    } else if (colorType === 2) {
      const r = src[i * 3], g = src[i * 3 + 1], b = src[i * 3 + 2];
      rgba[p] = r; rgba[p + 1] = g; rgba[p + 2] = b;
      rgba[p + 3] = trnsRgb && r === trnsRgb[0] && g === trnsRgb[1] && b === trnsRgb[2] ? 0 : 255;
    } else if (colorType === 0) {
      const g = src[i];
      rgba[p] = g; rgba[p + 1] = g; rgba[p + 2] = g; rgba[p + 3] = g === trnsGrey ? 0 : 255;
    } else if (colorType === 4) {
      const g = src[i * 2];
      rgba[p] = g; rgba[p + 1] = g; rgba[p + 2] = g; rgba[p + 3] = src[i * 2 + 1];
    } else {
      const idx = src[i];
      rgba[p] = palette[idx * 3]; rgba[p + 1] = palette[idx * 3 + 1]; rgba[p + 2] = palette[idx * 3 + 2];
      rgba[p + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

function analyze(rgba, width, height) {
  const colors = new Map();
  let allGrey = true;
  let allOpaque = true;
  let alphaOnly01 = true;
  const transparentRgb = new Set();
  const opaqueRgb = new Set();
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2], a = rgba[p + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) allOpaque = false;
    if (a !== 0 && a !== 255) alphaOnly01 = false;
    const rgb = (r << 16) | (g << 8) | b;
    if (a === 0) transparentRgb.add(rgb);
    if (a === 255) opaqueRgb.add(rgb);
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    const rec = colors.get(key);
    if (rec) rec.count++;
    else colors.set(key, { key, r, g, b, a, count: 1, first: i });
  }
  let singleTransparentRgb = -1;
  if (alphaOnly01 && transparentRgb.size === 1) {
    const only = [...transparentRgb][0];
    if (!opaqueRgb.has(only)) singleTransparentRgb = only;
  }
  return { colors, allGrey, allOpaque, singleTransparentRgb };
}

function paletteOrders(colorList) {
  const orders = [];
  const byFreq = [...colorList].sort((x, y) => y.count - x.count || x.first - y.first);
  orders.push(byFreq);
  const rest = new Map(colorList.map((c) => [c.key, c]));
  const greedy = [];
  let cur = byFreq[0];
  greedy.push(cur);
  rest.delete(cur.key);
  while (rest.size) {
    let best = null;
    let bestScore = Infinity;
    for (const c of rest.values()) {
      const dr = c.r - cur.r, dg = c.g - cur.g, db = c.b - cur.b, da = c.a - cur.a;
      const score = dr * dr * 3 + dg * dg * 4 + db * db * 2 + da * da * 2;
      if (score < bestScore || (score === bestScore && best && c.first < best.first)) { best = c; bestScore = score; }
    }
    greedy.push(best);
    rest.delete(best.key);
    cur = best;
  }
  orders.push(greedy);
  const byFirst = [...colorList].sort((x, y) => x.first - y.first);
  orders.push(byFirst);
  const luma = (c) => c.r * 299 + c.g * 587 + c.b * 114;
  orders.push([...colorList].sort((x, y) => luma(x) - luma(y) || x.a - y.a || x.first - y.first));
  orders.push([...colorList].sort((x, y) => (x.a < 255 ? 0 : 1) - (y.a < 255 ? 0 : 1) || x.a - y.a || y.count - x.count || x.first - y.first));
  orders.push([...colorList].sort((x, y) => (x.a < 255 ? 0 : 1) - (y.a < 255 ? 0 : 1) || luma(x) - luma(y) || x.first - y.first));
  const seen = new Set();
  return orders.filter((order) => {
    const sig = order.map((c) => c.key).join(",");
    if (seen.has(sig)) return false;
    seen.add(sig);
    return true;
  });
}

function buildCandidates(img) {
  const { width, height, rgba } = img;
  const info = analyze(rgba, width, height);
  const candidates = [];
  const n = width * height;
  if (info.colors.size <= 256) {
    const colorList = [...info.colors.values()];
    for (const order of paletteOrders(colorList)) {
      const indexOf = new Map(order.map((c, i) => [c.key, i]));
      const data = new Uint8Array(n);
      for (let i = 0, p = 0; i < n; i++, p += 4) {
        data[i] = indexOf.get(((rgba[p] << 24) | (rgba[p + 1] << 16) | (rgba[p + 2] << 8) | rgba[p + 3]) >>> 0);
      }
      const plte = Buffer.alloc(order.length * 3);
      let lastAlpha = -1;
      order.forEach((c, i) => {
        plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
        if (c.a < 255) lastAlpha = i;
      });
      let trns = null;
      if (lastAlpha >= 0) {
        trns = Buffer.alloc(lastAlpha + 1);
        order.forEach((c, i) => { if (i <= lastAlpha) trns[i] = c.a; });
      }
      candidates.push({ colorType: 3, bpp: 1, data, plte, trns });
    }
  }
  if (info.allGrey && info.allOpaque) {
    const data = new Uint8Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) data[i] = rgba[p];
    candidates.push({ colorType: 0, bpp: 1, data, plte: null, trns: null });
  } else if (info.allGrey) {
    const data = new Uint8Array(n * 2);
    for (let i = 0, p = 0; i < n; i++, p += 4) { data[i * 2] = rgba[p]; data[i * 2 + 1] = rgba[p + 3]; }
    candidates.push({ colorType: 4, bpp: 2, data, plte: null, trns: null });
  } else if (info.allOpaque) {
    const data = new Uint8Array(n * 3);
    for (let i = 0, p = 0; i < n; i++, p += 4) { data[i * 3] = rgba[p]; data[i * 3 + 1] = rgba[p + 1]; data[i * 3 + 2] = rgba[p + 2]; }
    candidates.push({ colorType: 2, bpp: 3, data, plte: null, trns: null });
  } else {
    if (info.singleTransparentRgb >= 0) {
      const data = new Uint8Array(n * 3);
      for (let i = 0, p = 0; i < n; i++, p += 4) { data[i * 3] = rgba[p]; data[i * 3 + 1] = rgba[p + 1]; data[i * 3 + 2] = rgba[p + 2]; }
      const t = info.singleTransparentRgb;
      const trns = Buffer.alloc(6);
      trns.writeUInt16BE((t >> 16) & 255, 0); trns.writeUInt16BE((t >> 8) & 255, 2); trns.writeUInt16BE(t & 255, 4);
      candidates.push({ colorType: 2, bpp: 3, data, plte: null, trns });
    }
    candidates.push({ colorType: 6, bpp: 4, data: rgba, plte: null, trns: null });
  }
  return candidates;
}

function filterRow(data, rowStart, prevStart, rowBytes, bpp, filter, out, outStart) {
  if (filter === 0) {
    for (let x = 0; x < rowBytes; x++) out[outStart + x] = data[rowStart + x];
    return;
  }
  if (filter === 1) {
    for (let x = 0; x < rowBytes; x++) {
      const left = x >= bpp ? data[rowStart + x - bpp] : 0;
      out[outStart + x] = (data[rowStart + x] - left) & 255;
    }
    return;
  }
  if (filter === 2) {
    if (prevStart < 0) {
      for (let x = 0; x < rowBytes; x++) out[outStart + x] = data[rowStart + x];
    } else {
      for (let x = 0; x < rowBytes; x++) out[outStart + x] = (data[rowStart + x] - data[prevStart + x]) & 255;
    }
    return;
  }
  if (filter === 3) {
    for (let x = 0; x < rowBytes; x++) {
      const left = x >= bpp ? data[rowStart + x - bpp] : 0;
      const up = prevStart >= 0 ? data[prevStart + x] : 0;
      out[outStart + x] = (data[rowStart + x] - ((left + up) >> 1)) & 255;
    }
    return;
  }
  for (let x = 0; x < rowBytes; x++) {
    const left = x >= bpp ? data[rowStart + x - bpp] : 0;
    const up = prevStart >= 0 ? data[prevStart + x] : 0;
    const upLeft = prevStart >= 0 && x >= bpp ? data[prevStart + x - bpp] : 0;
    const p = left + up - upLeft;
    const pa = p >= left ? p - left : left - p;
    const pb = p >= up ? p - up : up - p;
    const pc = p >= upLeft ? p - upLeft : upLeft - p;
    const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
    out[outStart + x] = (data[rowStart + x] - pred) & 255;
  }
}

function rowScore(out, start, rowBytes, mode) {
  if (mode === "entropy") {
    const hist = rowScore.hist || (rowScore.hist = new Uint32Array(256));
    hist.fill(0);
    for (let x = 0; x < rowBytes; x++) hist[out[start + x]]++;
    let score = 0;
    for (let i = 0; i < 256; i++) if (hist[i]) score -= hist[i] * Math.log2(hist[i]);
    return score;
  }
  let score = 0;
  if (mode === "zeros") {
    let zeros = 0;
    for (let x = 0; x < rowBytes; x++) {
      const v = out[start + x];
      if (v === 0) zeros++;
      score += v < 128 ? v : 256 - v;
    }
    return score - zeros * 64;
  }
  if (mode === "sum") {
    for (let x = 0; x < rowBytes; x++) score += out[start + x];
    return score;
  }
  for (let x = 0; x < rowBytes; x++) {
    const v = out[start + x];
    score += v < 128 ? v : 256 - v;
  }
  return score;
}

function makeFiltered(candidate, width, height, strategy) {
  const rowBytes = width * candidate.bpp;
  const out = Buffer.alloc((rowBytes + 1) * height);
  const scratch = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    const prevStart = y > 0 ? rowStart - rowBytes : -1;
    const outStart = y * (rowBytes + 1);
    let filter = strategy.fixed;
    if (filter === undefined) {
      let bestScore = Infinity;
      filter = 4;
      for (let f = 0; f <= 4; f++) {
        filterRow(candidate.data, rowStart, prevStart, rowBytes, candidate.bpp, f, scratch, 0);
        const score = rowScore(scratch, 0, rowBytes, strategy.mode);
        if (score < bestScore) { bestScore = score; filter = f; }
      }
    }
    out[outStart] = filter;
    filterRow(candidate.data, rowStart, prevStart, rowBytes, candidate.bpp, filter, out, outStart + 1);
  }
  return out;
}

function bandStream(candidate, width, y0, y1, strategy) {
  const rowBytes = width * candidate.bpp;
  const out = Buffer.alloc((rowBytes + 1) * (y1 - y0));
  const scratch = new Uint8Array(rowBytes);
  for (let y = y0; y < y1; y++) {
    const rowStart = y * rowBytes;
    const prevStart = y > 0 ? rowStart - rowBytes : -1;
    const outStart = (y - y0) * (rowBytes + 1);
    let filter = strategy.fixed;
    if (filter === undefined) {
      let bestScore = Infinity;
      filter = 4;
      for (let f = 0; f <= 4; f++) {
        filterRow(candidate.data, rowStart, prevStart, rowBytes, candidate.bpp, f, scratch, 0);
        const score = rowScore(scratch, 0, rowBytes, strategy.mode);
        if (score < bestScore) {
          bestScore = score;
          filter = f;
        }
      }
    }
    out[outStart] = filter;
    filterRow(candidate.data, rowStart, prevStart, rowBytes, candidate.bpp, filter, out, outStart + 1);
  }
  return out;
}

function makeFilteredBand(candidate, width, height) {
  const band = 32;
  const rowBytes = width * candidate.bpp;
  const out = Buffer.alloc((rowBytes + 1) * height);
  const strategies = [{ fixed: 0 }, { fixed: 1 }, { fixed: 2 }, { fixed: 4 }, { mode: "msad" }, { mode: "entropy" }, { mode: "zeros" }];
  for (let y0 = 0; y0 < height; y0 += band) {
    const y1 = Math.min(height, y0 + band);
    const outStart = y0 * (rowBytes + 1);
    const dict = out.subarray(Math.max(0, outStart - 32768), outStart);
    let best = null;
    let bestSize = Infinity;
    for (const strategy of strategies) {
      const bs = bandStream(candidate, width, y0, y1, strategy);
      const size = zlib.deflateSync(bs, { level: 6, memLevel: 9, dictionary: dict }).length;
      if (size < bestSize) {
        bestSize = size;
        best = bs;
      }
    }
    out.set(best, outStart);
  }
  return out;
}

function encodePng(img, candidate, compressed) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8;
  ihdr[9] = candidate.colorType;
  const parts = [SIGNATURE, chunk("IHDR", ihdr)];
  if (candidate.plte) parts.push(chunk("PLTE", candidate.plte));
  if (candidate.trns) parts.push(chunk("tRNS", candidate.trns));
  parts.push(chunk("IDAT", compressed));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function overhead(candidate) {
  let n = 8 + 25 + 12 + 12;
  if (candidate.plte) n += 12 + candidate.plte.length;
  if (candidate.trns) n += 12 + candidate.trns.length;
  return n;
}

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE = new Int32Array(259);
const LEN_EXTRA_VAL = new Int32Array(259);
const LEN_EXTRA_BITS = new Int32Array(259);
for (let len = 3; len <= 258; len++) {
  let idx = 28;
  if (len < 258) {
    idx = 0;
    while (idx < 27 && LEN_BASE[idx + 1] <= len) idx++;
  }
  LEN_CODE[len] = 257 + idx;
  LEN_EXTRA_BITS[len] = LEN_EXTRA[idx];
  LEN_EXTRA_VAL[len] = len - LEN_BASE[idx];
}
const DIST_CODE = new Int32Array(32769);
const DIST_EXTRA_VAL = new Int32Array(32769);
const DIST_EXTRA_BITS = new Int32Array(32769);
for (let d = 1; d <= 32768; d++) {
  let idx = 0;
  while (idx < 29 && DIST_BASE[idx + 1] <= d) idx++;
  DIST_CODE[d] = idx;
  DIST_EXTRA_BITS[d] = DIST_EXTRA[idx];
  DIST_EXTRA_VAL[d] = d - DIST_BASE[idx];
}

function limitedLengthsPackage(freq, maxLen) {
  const lengths = new Array(freq.length).fill(0);
  const leaves = [];
  for (let i = 0; i < freq.length; i++) if (freq[i] > 0) leaves.push({ w: freq[i], s: [i] });
  if (!leaves.length) return lengths;
  if (leaves.length === 1) {
    lengths[leaves[0].s[0]] = 1;
    return lengths;
  }
  leaves.sort((a, b) => a.w - b.w || a.s[0] - b.s[0]);
  let list = leaves;
  for (let iter = 0; iter < maxLen - 1; iter++) {
    const packaged = [];
    for (let j = 0; j + 1 < list.length; j += 2) packaged.push({ w: list[j].w + list[j + 1].w, s: list[j].s.concat(list[j + 1].s) });
    const merged = [];
    let a = 0;
    let b = 0;
    while (a < leaves.length || b < packaged.length) {
      if (b >= packaged.length || (a < leaves.length && leaves[a].w <= packaged[b].w)) merged.push(leaves[a++]);
      else merged.push(packaged[b++]);
    }
    list = merged;
  }
  const take = Math.min(list.length, 2 * leaves.length - 2);
  for (let i = 0; i < take; i++) for (const s of list[i].s) lengths[s]++;
  return lengths;
}

function limitedLengths(freq, maxLen) {
  const lengths = new Array(freq.length).fill(0);
  const leaves = [];
  for (let i = 0; i < freq.length; i++) if (freq[i] > 0) leaves.push(i);
  if (!leaves.length) return lengths;
  if (leaves.length === 1) { lengths[leaves[0]] = 1; return lengths; }
  const weights = freq.slice();
  const parent = new Int32Array(freq.length + leaves.length).fill(-1);
  const heap = leaves.slice();
  const less = (a, b) => weights[a] < weights[b] || (weights[a] === weights[b] && a < b);
  const siftDown = (start) => {
    let i = start;
    for (;;) {
      let child = i * 2 + 1;
      if (child >= heap.length) break;
      if (child + 1 < heap.length && less(heap[child + 1], heap[child])) child++;
      if (!less(heap[child], heap[i])) break;
      const t = heap[i]; heap[i] = heap[child]; heap[child] = t;
      i = child;
    }
  };
  const siftUp = (start) => {
    let i = start;
    while (i > 0) {
      const par = (i - 1) >> 1;
      if (!less(heap[i], heap[par])) break;
      const t = heap[i]; heap[i] = heap[par]; heap[par] = t;
      i = par;
    }
  };
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) siftDown(i);
  const popMin = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) { heap[0] = last; siftDown(0); }
    return top;
  };
  let nextNode = freq.length;
  while (heap.length > 1) {
    const a = popMin();
    const b = popMin();
    weights[nextNode] = weights[a] + weights[b];
    parent[a] = nextNode;
    parent[b] = nextNode;
    heap.push(nextNode);
    siftUp(heap.length - 1);
    nextNode++;
  }
  let maxDepth = 0;
  for (const leaf of leaves) {
    let depth = 0;
    let node = leaf;
    while (parent[node] >= 0) { depth++; node = parent[node]; }
    lengths[leaf] = depth;
    if (depth > maxDepth) maxDepth = depth;
  }
  if (maxDepth <= maxLen) return lengths;
  return limitedLengthsPackage(freq, maxLen);
}

function canonicalCodes(lengths) {
  let max = 0;
  for (const l of lengths) if (l > max) max = l;
  const blCount = new Array(max + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const next = new Array(max + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= max; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    next[bits] = code;
  }
  const codes = new Array(lengths.length).fill(0);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) codes[i] = next[lengths[i]]++;
  return codes;
}

class BitWriter {
  constructor(capacity = 1024) {
    this.bytes = new Uint8Array(capacity);
    this.pos = 0;
    this.bitbuf = 0;
    this.bitlen = 0;
  }
  ensure(extra) {
    if (this.pos + extra <= this.bytes.length) return;
    let cap = this.bytes.length * 2;
    while (cap < this.pos + extra) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.bytes.subarray(0, this.pos));
    this.bytes = next;
  }
  writeBits(value, len) {
    this.bitbuf |= value << this.bitlen;
    this.bitlen += len;
    while (this.bitlen >= 8) {
      this.ensure(1);
      this.bytes[this.pos++] = this.bitbuf & 255;
      this.bitbuf >>>= 8;
      this.bitlen -= 8;
    }
  }
  writeRev(rev, len) {
    this.writeBits(rev, len);
  }
  writeCode(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.writeBits(rev, len);
  }
  finish() {
    if (this.bitlen > 0) {
      this.ensure(1);
      this.bytes[this.pos++] = this.bitbuf & 255;
    }
    return Buffer.from(this.bytes.subarray(0, this.pos));
  }
}

function revCodes(codes, lengths) {
  const rev = new Array(codes.length).fill(0);
  for (let s = 0; s < codes.length; s++) {
    const len = lengths[s];
    if (!len) continue;
    let r = 0;
    const code = codes[s];
    for (let i = 0; i < len; i++) r = (r << 1) | ((code >> i) & 1);
    rev[s] = r;
  }
  return rev;
}

function rleLengths(seq) {
  const out = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        out.push({ sym: 18, extra: take - 11, bits: 7 });
        r -= take;
      }
      if (r >= 3) {
        out.push({ sym: 17, extra: r - 3, bits: 3 });
        r = 0;
      }
      while (r-- > 0) out.push({ sym: 0, extra: 0, bits: 0 });
    } else {
      out.push({ sym: v, extra: 0, bits: 0 });
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        out.push({ sym: 16, extra: take - 3, bits: 2 });
        r -= take;
      }
      while (r-- > 0) out.push({ sym: v, extra: 0, bits: 0 });
    }
    i += run;
  }
  return out;
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function findMatches(data, stride = 0) {
  const n = data.length;
  const pairLens = [new Uint16Array(n), new Uint16Array(n), new Uint16Array(n), new Uint16Array(n), new Uint16Array(n)];
  const pairDists = [new Uint16Array(n), new Uint16Array(n), new Uint16Array(n), new Uint16Array(n), new Uint16Array(n)];
  if (n < 4) return { pairLens, pairDists };
  const hashSize = 1 << 20;
  const head = new Int32Array(hashSize).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const head3 = new Int32Array(1 << 18).fill(-1);
  const prev3 = new Int32Array(n).fill(-1);
  const smallStride = stride > 0 && stride <= 1281;
  for (let i = 0; i + 3 < n; i++) {
    const maxPossible = Math.min(258, n - i);
    let bestLen = 0;
    let bestDist = 0;
    let slotLen0 = 0; let slotLen1 = 0; let slotLen2 = 0; let slotLen3 = 0; let slotLen4 = 0;
    let slotDist0 = 0; let slotDist1 = 0; let slotDist2 = 0; let slotDist3 = 0; let slotDist4 = 0;
    const x = (data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24)) >>> 0;
    const h = (Math.imul(x, 2654435761) >>> 12) & (hashSize - 1);
    let cand = head[h];
    let chain = 0;
    while (cand >= 0) {
      const dist = i - cand;
      if (dist > 32768) break;
      if (data[cand] === data[i] && data[cand + 1] === data[i + 1] && data[cand + 2] === data[i + 2] && data[cand + 3] === data[i + 3] && !(bestLen > 0 && dist >= bestDist && data[cand + bestLen] !== data[i + bestLen])) {
        let len = 4;
        while (len + 4 <= maxPossible && data[cand + len] === data[i + len] && data[cand + len + 1] === data[i + len + 1] && data[cand + len + 2] === data[i + len + 2] && data[cand + len + 3] === data[i + len + 3]) len += 4;
        while (len < maxPossible && data[cand + len] === data[i + len]) len++;
        if (len >= 3) {
          if (len > slotLen0 || (len === slotLen0 && dist < slotDist0)) { slotLen0 = len; slotDist0 = dist; }
          if (slotLen1 === 0 || dist < slotDist1 || (dist === slotDist1 && len > slotLen1)) { slotLen1 = len; slotDist1 = dist; }
          if (dist <= 512 && (len > slotLen2 || (len === slotLen2 && dist < slotDist2))) { slotLen2 = len; slotDist2 = dist; }
          if (dist <= 4096 && (len > slotLen3 || (len === slotLen3 && dist < slotDist3))) { slotLen3 = len; slotDist3 = dist; }
          if (stride > 0 && dist === stride && len > slotLen4) { slotLen4 = len; slotDist4 = dist; }
          if (len > bestLen || (len === bestLen && dist < bestDist)) { bestLen = len; bestDist = dist; }
        }
      }
      if (bestLen >= maxPossible) break;
      chain++;
      if (bestLen >= 64 && chain > 64) break;
      if (bestLen >= 32 && chain > 128) break;
      if (bestLen >= 16 && chain > (smallStride ? 512 : 128)) break;
      if (chain > (smallStride ? 2048 : 512)) break;
      cand = prev[cand];
    }
    if (bestLen < 16) {
      const x3 = (data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2];
      const h3 = (Math.imul(x3, 2654435761) >>> 14) & ((1 << 18) - 1);
      let cand3 = head3[h3];
      let chain3 = 0;
      while (cand3 >= 0 && chain3 < 16) {
        const dist = i - cand3;
        if (dist > 32768) break;
        if (data[cand3] === data[i] && data[cand3 + 1] === data[i + 1] && data[cand3 + 2] === data[i + 2]) {
          if (!(bestLen > 0 && dist >= bestDist && data[cand3 + bestLen] !== data[i + bestLen])) {
            let len = 3;
            while (len < maxPossible && data[cand3 + len] === data[i + len]) len++;
            if (len >= 3) {
          if (len > slotLen0 || (len === slotLen0 && dist < slotDist0)) { slotLen0 = len; slotDist0 = dist; }
          if (slotLen1 === 0 || dist < slotDist1 || (dist === slotDist1 && len > slotLen1)) { slotLen1 = len; slotDist1 = dist; }
          if (dist <= 512 && (len > slotLen2 || (len === slotLen2 && dist < slotDist2))) { slotLen2 = len; slotDist2 = dist; }
          if (dist <= 4096 && (len > slotLen3 || (len === slotLen3 && dist < slotDist3))) { slotLen3 = len; slotDist3 = dist; }
          if (stride > 0 && dist === stride && len > slotLen4) { slotLen4 = len; slotDist4 = dist; }
          if (len > bestLen || (len === bestLen && dist < bestDist)) { bestLen = len; bestDist = dist; }
        }
          }
        }
        cand3 = prev3[cand3];
        chain3++;
      }
    }
    if (stride > 0 && bestLen < maxPossible) {
      const rowLimit = Math.min(smallStride ? 12 : 2, Math.floor(32768 / stride));
      for (let k = 1; k <= rowLimit; k++) {
        const rowCand = i - k * stride;
        if (rowCand < 0) break;
        const dist = i - rowCand;
        if (!(bestLen > 0 && dist >= bestDist && data[rowCand + bestLen] !== data[i + bestLen])) {
          let len = 0;
          while (len + 4 <= maxPossible && data[rowCand + len] === data[i + len] && data[rowCand + len + 1] === data[i + len + 1] && data[rowCand + len + 2] === data[i + len + 2] && data[rowCand + len + 3] === data[i + len + 3]) len += 4;
          while (len < maxPossible && data[rowCand + len] === data[i + len]) len++;
          if (len >= 3) {
          if (len > slotLen0 || (len === slotLen0 && dist < slotDist0)) { slotLen0 = len; slotDist0 = dist; }
          if (slotLen1 === 0 || dist < slotDist1 || (dist === slotDist1 && len > slotLen1)) { slotLen1 = len; slotDist1 = dist; }
          if (dist <= 512 && (len > slotLen2 || (len === slotLen2 && dist < slotDist2))) { slotLen2 = len; slotDist2 = dist; }
          if (dist <= 4096 && (len > slotLen3 || (len === slotLen3 && dist < slotDist3))) { slotLen3 = len; slotDist3 = dist; }
          if (stride > 0 && dist === stride && len > slotLen4) { slotLen4 = len; slotDist4 = dist; }
          if (len > bestLen || (len === bestLen && dist < bestDist)) { bestLen = len; bestDist = dist; }
        }
        }
        if (bestLen >= maxPossible) break;
      }
    }
    if (slotLen0 >= 3) { pairLens[0][i] = slotLen0; pairDists[0][i] = slotDist0; }
    if (slotLen1 >= 3) { pairLens[1][i] = slotLen1; pairDists[1][i] = slotDist1; }
    if (slotLen2 >= 3) { pairLens[2][i] = slotLen2; pairDists[2][i] = slotDist2; }
    if (slotLen3 >= 3) { pairLens[3][i] = slotLen3; pairDists[3][i] = slotDist3; }
    if (slotLen4 >= 3) { pairLens[4][i] = slotLen4; pairDists[4][i] = slotDist4; }
    prev[i] = head[h];
    head[h] = i;
    const x3 = (data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2];
    const h3 = (Math.imul(x3, 2654435761) >>> 14) & ((1 << 18) - 1);
    prev3[i] = head3[h3];
    head3[h3] = i;
  }
  return { pairLens, pairDists };
}

function greedyChoices(data, matches) {
  const n = data.length;
  const choiceLen = new Uint16Array(n);
  const choiceDist = new Uint16Array(n);
  let i = 0;
  while (i < n) {
    const len = matches.pairLens[0][i];
    if (len >= 3 && !(i + 1 < n && matches.pairLens[0][i + 1] > len + 1)) {
      choiceLen[i] = len;
      choiceDist[i] = matches.pairDists[0][i];
      i += len;
    } else {
      i++;
    }
  }
  return { choiceLen, choiceDist };
}

function countFreq(data, choices, start = 0, end = data.length) {
  const lit = new Array(288).fill(0);
  const dist = new Array(32).fill(0);
  let i = start;
  while (i < end) {
    const len = choices.choiceLen[i];
    if (len >= 3) {
      lit[LEN_CODE[len]]++;
      dist[DIST_CODE[choices.choiceDist[i]]]++;
      i += len;
    } else {
      lit[data[i]]++;
      i++;
    }
  }
  lit[256]++;
  return { lit, dist };
}

const LEN_CANDIDATES = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 36, 40, 48, 58, 72, 92, 114, 144, 180, 226, 258];

function optimalChoicesBlock(data, matches, litLengths, distLengths, start, end, choiceLen, choiceDist) {
  const size = end - start;
  const cost = new Int32Array(size + 1);
  const litCost = new Int32Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLengths[s] || 15;
  const lenCost = new Int32Array(259);
  for (let len = 3; len <= 258; len++) lenCost[len] = litCost[LEN_CODE[len]] + LEN_EXTRA_BITS[len];
  const distCodeCost = new Int32Array(32);
  for (let c = 0; c < 32; c++) distCodeCost[c] = distLengths[c] || 15;
  const pairLens = matches.pairLens;
  const pairDists = matches.pairDists;
  for (let i = end - 1; i >= start; i--) {
    const at = i - start;
    let best = litCost[data[i]] + cost[at + 1];
    let bl = 0;
    let bd = 0;
    let seenDistA = 0;
    let seenDistB = 0;
    let seenDistC = 0;
    let seenDistD = 0;
    for (let pair = 0; pair < pairLens.length; pair++) {
      const maxLen = Math.min(pairLens[pair][i], end - i);
      if (maxLen < 3) continue;
      const d = pairDists[pair][i];
      if (d === seenDistA || d === seenDistB || d === seenDistC || d === seenDistD) continue;
      if (!seenDistA) seenDistA = d; else if (!seenDistB) seenDistB = d; else if (!seenDistC) seenDistC = d; else seenDistD = d;
      const dc = distCodeCost[DIST_CODE[d]] + DIST_EXTRA_BITS[d];
      let sawMax = false;
      for (const len of LEN_CANDIDATES) {
        if (len > maxLen) break;
        if (len === maxLen) sawMax = true;
        const c = lenCost[len] + dc + cost[at + len];
        if (c < best) {
          best = c;
          bl = len;
          bd = d;
        }
      }
      if (!sawMax) {
        const c = lenCost[maxLen] + dc + cost[at + maxLen];
        if (c < best) {
          best = c;
          bl = maxLen;
          bd = d;
        }
      }
    }
    cost[at] = best;
    choiceLen[i] = bl;
    choiceDist[i] = bd;
  }
}

function encodeDeflate(data, choices, blockSize) {
  const n = data.length;
  const boundaries = [0];
  let pos = 0;
  let next = blockSize;
  while (pos < n) {
    pos += choices.choiceLen[pos] >= 3 ? choices.choiceLen[pos] : 1;
    if (pos >= next && pos < n) {
      boundaries.push(pos);
      next = pos + blockSize;
    }
  }
  boundaries.push(n);
  const writer = new BitWriter(n + (n >> 1) + 1024);
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  for (let bi = 0; bi + 1 < boundaries.length; bi++) {
    const start = boundaries[bi];
    const end = boundaries[bi + 1];
    const freq = countFreq(data, choices, start, end);
    let distUsed = 0;
    let distFirst = -1;
    for (let d = 0; d < 32; d++) if (freq.dist[d] > 0) { distUsed++; if (distFirst < 0) distFirst = d; }
    if (distUsed === 0) {
      freq.dist[0] = 1;
      freq.dist[1] = 1;
    } else if (distUsed === 1) {
      freq.dist[distFirst === 0 ? 1 : 0] = 1;
    }
    const litLengths = limitedLengths(freq.lit, 15);
    const distLengths = limitedLengths(freq.dist, 15);
    let hlit = 257;
    for (let s = 287; s >= 257; s--) if (litLengths[s] > 0) { hlit = s + 1; break; }
    let hdist = 1;
    for (let s = 31; s >= 0; s--) if (distLengths[s] > 0) { hdist = s + 1; break; }
    const seq = litLengths.slice(0, hlit).concat(distLengths.slice(0, hdist));
    const rle = rleLengths(seq);
    const clFreq = new Array(19).fill(0);
    for (const r of rle) clFreq[r.sym]++;
    let clUsed = 0;
    let clFirst = -1;
    for (let s = 0; s < 19; s++) if (clFreq[s] > 0) { clUsed++; if (clFirst < 0) clFirst = s; }
    if (clUsed === 1) clFreq[clFirst === 0 ? 18 : 0] = 1;
    const clLengths = limitedLengths(clFreq, 7);
    let hclen = 4;
    for (let i = order.length - 1; i >= 0; i--) if (clLengths[order[i]] > 0) { hclen = Math.max(4, i + 1); break; }
    const fixedLit = new Array(288);
    for (let s = 0; s < 288; s++) fixedLit[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
    let dynBits = 3 + 5 + 5 + 4 + 3 * hclen;
    for (const r of rle) dynBits += clLengths[r.sym] + r.bits;
    let fixedBits = 3;
    for (let i = start; i < end;) {
      const len = choices.choiceLen[i];
      if (len >= 3) {
        const d = choices.choiceDist[i];
        dynBits += litLengths[LEN_CODE[len]] + LEN_EXTRA_BITS[len] + distLengths[DIST_CODE[d]] + DIST_EXTRA_BITS[d];
        fixedBits += fixedLit[LEN_CODE[len]] + LEN_EXTRA_BITS[len] + 5 + DIST_EXTRA_BITS[d];
        i += len;
      } else {
        dynBits += litLengths[data[i]];
        fixedBits += fixedLit[data[i]];
        i++;
      }
    }
    dynBits += litLengths[256];
    fixedBits += fixedLit[256];
    if (fixedBits < dynBits) {
      const fixedLitCodes = canonicalCodes(fixedLit);
      const fixedLitRev = revCodes(fixedLitCodes, fixedLit);
      const fixedDistLengths = new Array(32).fill(5);
      const fixedDistCodes = canonicalCodes(fixedDistLengths);
      const fixedDistRev = revCodes(fixedDistCodes, fixedDistLengths);
      writer.writeBits(bi + 2 === boundaries.length ? 1 : 0, 1);
      writer.writeBits(1, 2);
      let i = start;
      while (i < end) {
        const len = choices.choiceLen[i];
        if (len >= 3) {
          const lc = LEN_CODE[len];
          writer.writeRev(fixedLitRev[lc], fixedLit[lc]);
          if (LEN_EXTRA_BITS[len]) writer.writeBits(LEN_EXTRA_VAL[len], LEN_EXTRA_BITS[len]);
          const d = choices.choiceDist[i];
          const dc = DIST_CODE[d];
          writer.writeRev(fixedDistRev[dc], 5);
          if (DIST_EXTRA_BITS[d]) writer.writeBits(DIST_EXTRA_VAL[d], DIST_EXTRA_BITS[d]);
          i += len;
        } else {
          const b = data[i];
          writer.writeRev(fixedLitRev[b], fixedLit[b]);
          i++;
        }
      }
      writer.writeRev(fixedLitRev[256], fixedLit[256]);
      continue;
    }
    writer.writeBits(bi + 2 === boundaries.length ? 1 : 0, 1);
    writer.writeBits(2, 2);
    writer.writeBits(hlit - 257, 5);
    writer.writeBits(hdist - 1, 5);
    writer.writeBits(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) writer.writeBits(clLengths[order[i]], 3);
    const clCodes = canonicalCodes(clLengths);
    const clRev = revCodes(clCodes, clLengths);
    for (const r of rle) {
      writer.writeRev(clRev[r.sym], clLengths[r.sym]);
      if (r.bits) writer.writeBits(r.extra, r.bits);
    }
    const litCodes = canonicalCodes(litLengths);
    const distCodes = canonicalCodes(distLengths);
    const litRev = revCodes(litCodes, litLengths);
    const distRev = revCodes(distCodes, distLengths);
    let i = start;
    while (i < end) {
      const len = choices.choiceLen[i];
      if (len >= 3) {
        const lc = LEN_CODE[len];
        writer.writeRev(litRev[lc], litLengths[lc]);
        if (LEN_EXTRA_BITS[len]) writer.writeBits(LEN_EXTRA_VAL[len], LEN_EXTRA_BITS[len]);
        const d = choices.choiceDist[i];
        const dc = DIST_CODE[d];
        writer.writeRev(distRev[dc], distLengths[dc]);
        if (DIST_EXTRA_BITS[d]) writer.writeBits(DIST_EXTRA_VAL[d], DIST_EXTRA_BITS[d]);
        i += len;
      } else {
        const b = data[i];
        writer.writeRev(litRev[b], litLengths[b]);
        i++;
      }
    }
    writer.writeRev(litRev[256], litLengths[256]);
  }
  const body = writer.finish();
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(adler32(data), 0);
  return Buffer.concat([Buffer.from([0x78, 0xda]), body, tail]);
}

function customDeflate(data, stride = 0) {
  const matches = findMatches(data, stride);
  const choices = greedyChoices(data, matches);
  const blockSize = 128 * 1024;
  const globalFreq = countFreq(data, choices);
  let litLengths = limitedLengths(globalFreq.lit, 15);
  let distLengths = limitedLengths(globalFreq.dist, 15);
  for (let start = 0; start < data.length; start += blockSize) {
    const end = Math.min(data.length, start + blockSize);
    optimalChoicesBlock(data, matches, litLengths, distLengths, start, end, choices.choiceLen, choices.choiceDist);
    for (let iter = 0; iter < (data.length > 2000000 ? 1 : 2); iter++) {
      const freq = countFreq(data, choices, start, end);
      litLengths = limitedLengths(freq.lit, 15);
      distLengths = limitedLengths(freq.dist, 15);
      optimalChoicesBlock(data, matches, litLengths, distLengths, start, end, choices.choiceLen, choices.choiceDist);
    }
  }
  let best = null;
  for (const bs of [64 * 1024, blockSize, blockSize * 2]) {
    const encoded = encodeDeflate(data, choices, bs);
    if (!best || encoded.length < best.length) best = encoded;
  }
  return best;
}

function compressBest(img) {
  const candidates = buildCandidates(img);
  const quickOpts = { level: 6, memLevel: 9, strategy: zlib.constants.Z_DEFAULT_STRATEGY };
  const bestZlib = (filtered) => zlib.deflateSync(filtered, { level: 9, memLevel: 9, strategy: zlib.constants.Z_DEFAULT_STRATEGY });
  let candList = candidates;
  const palettes = candidates.filter((c) => c.colorType === 3);
  if (palettes.length > 1) {
    const scored = palettes.map((pal) => {
      let size = Infinity;
      for (const strategy of [{ mode: "entropy" }]) {
        const f = makeFiltered(pal, img.width, img.height, strategy);
        size = Math.min(size, overhead(pal) + zlib.deflateSync(f, quickOpts).length);
      }
      return { pal, size };
    }).sort((a, b) => a.size - b.size);
    const keep = new Set(scored.slice(0, 1).map((x) => x.pal));
    candList = candidates.filter((c) => c.colorType !== 3 || keep.has(c));
  }
  const trials = [];
  for (const candidate of candList) {
    const oh = overhead(candidate);
    const filteredList = [];
    if (candidate.bpp > 1) {
      filteredList.push(makeFilteredBand(candidate, img.width, img.height));
    } else {
      const ranked = [];
      for (const strategy of [{ fixed: 0 }, { fixed: 2 }, { mode: "entropy" }]) {
        const filtered = makeFiltered(candidate, img.width, img.height, strategy);
        ranked.push({ filtered, quick: zlib.deflateSync(filtered, quickOpts).length });
      }
      ranked.sort((a, b) => a.quick - b.quick);
      filteredList.push(makeFilteredBand(candidate, img.width, img.height));
      filteredList.push(ranked[0].filtered);
    }
    for (const filtered of filteredList) {
      const compressed = bestZlib(filtered);
      trials.push({ candidate, filtered, compressed, total: oh + compressed.length });
    }
  }
  trials.sort((a, b) => a.total - b.total);
  let best = trials[0];
  const customTrials = trials.slice(0, 1);
  if (trials[0].candidate.bpp === 1 && trials[0].candidate.colorType === 3) {
    const grey = trials.find((t) => t.candidate.colorType === 0);
    if (grey) customTrials.push(grey);
    else if (trials[1] && trials[1].candidate === trials[0].candidate) customTrials.push(trials[1]);
  }
  for (const trial of customTrials) {
    const compressed = customDeflate(trial.filtered, img.width * trial.candidate.bpp + 1);
    const total = overhead(trial.candidate) + compressed.length;
    if (total < best.total) best = { candidate: trial.candidate, filtered: trial.filtered, compressed, total };
  }
  return encodePng(img, best.candidate, best.compressed);
}

function listInstances(inputDir) {
  const entries = fs.readdirSync(inputDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const ids = entries.filter((id) => fs.existsSync(path.join(inputDir, id, "image.png")));
  if (ids.length) return ids;
  if (fs.existsSync(path.join(inputDir, "image.png"))) return ["."];
  return [];
}

const inputDir = process.env.MAKEFUN_INPUT_DIR || "/input";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
for (const id of listInstances(inputDir)) {
  const inputPath = id === "." ? path.join(inputDir, "image.png") : path.join(inputDir, id, "image.png");
  const outputPath = id === "." ? path.join(outputDir, "image.png") : path.join(outputDir, id, "image.png");
  const img = decodePng(fs.readFileSync(inputPath));
  const png = compressBest(img);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, png);
}
