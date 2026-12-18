/**
 * BC7 block encoder with rate distortion optimisation for a following LZ stage (zstd inside KTX2).
 *
 * Uses the modes that matter for this data: 6 (one line, 16 steps), 5 (one line plus an independent channel)
 * and 1 (two partitions, opaque only). With `lambda` > 0 a block may repeat the bytes of an earlier block, or
 * only its index or endpoint half, if the added error is worth the bytes saved.
 */

const W2 = [0, 21, 43, 64];
const W3 = [0, 9, 18, 27, 37, 46, 55, 64];
const W4 = [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64];

/** Position on the line in 1/64 steps to the nearest index. */
const nearest = (w) => Uint8Array.from({ length: 65 }, (_, t) => w.reduce((best, v, i) => (Math.abs(v - t) < Math.abs(w[best] - t) ? i : best), 0));
const N2 = nearest(W2);
const N3 = nearest(W3);
const N4 = nearest(W4);

/** Two subset partitions of the format, bit i set: pixel i belongs to subset 1. */
const PARTITIONS = [
  0xcccc, 0x8888, 0xeeee, 0xecc8, 0xc880, 0xfeec, 0xfec8, 0xec80, 0xc800, 0xffec, 0xfe80, 0xe800, 0xffe8, 0xff00, 0xfff0, 0xf000,
  0xf710, 0x008e, 0x7100, 0x08ce, 0x008c, 0x7310, 0x3100, 0x8cce, 0x088c, 0x3110, 0x6666, 0x366c, 0x17e8, 0x0ff0, 0x718e, 0x399c,
  0xaaaa, 0xf0f0, 0x5a5a, 0x33cc, 0x3c3c, 0x55aa, 0x9696, 0xa55a, 0x73ce, 0x13c8, 0x324c, 0x3bdc, 0x6996, 0xc33c, 0x9966, 0x0660,
  0x0272, 0x04e4, 0x4e40, 0x2720, 0xc936, 0x936c, 0x39c6, 0x639c, 0x9336, 0x9cc6, 0x817e, 0xe718, 0xccf0, 0x0fcc, 0x7744, 0xee22,
];
/** Pixel of subset 1 whose top index bit is implied to be zero. */
const ANCHORS = [
  15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 2, 8, 2, 2, 8, 8, 15, 2, 8, 2, 2, 8, 8, 2, 2,
  15, 15, 6, 8, 2, 8, 15, 15, 2, 8, 2, 2, 2, 15, 15, 6, 6, 2, 6, 8, 15, 15, 2, 2, 15, 15, 15, 15, 15, 2, 2, 15,
];

const CH3 = [0, 1, 2];
const CH4 = [0, 1, 2, 3];
/** Source channel behind each colour slot of mode 5 for every rotation. */
const COLOUR5 = [[0, 1, 2], [3, 1, 2], [0, 3, 2], [0, 1, 3]];
const HISTORY = 192;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

class BitWriter {
  constructor() {
    this.words = new Uint32Array(4);
    this.bytes = new Uint8Array(this.words.buffer);
    this.pos = 0;
  }

  reset() {
    this.words.fill(0);
    this.pos = 0;
  }

  put(value, bits) {
    const w = this.pos >> 5;
    const s = this.pos & 31;
    this.words[w] |= value << s;
    if (s + bits > 32) this.words[w + 1] |= value >>> (32 - s);
    this.pos += bits;
  }
}

/** Reference decoder for the modes above. Writes 16 RGBA pixels. */
export function decodeBlock(src, at, out, outAt = 0) {
  const words = [0, 1, 2, 3].map((i) => (src[at + i * 4] | (src[at + i * 4 + 1] << 8) | (src[at + i * 4 + 2] << 16) | (src[at + i * 4 + 3] << 24)) >>> 0);
  let pos = 0;
  const get = (bits) => {
    let v = words[pos >> 5] >>> (pos & 31);
    if ((pos & 31) + bits > 32) v |= words[(pos >> 5) + 1] << (32 - (pos & 31));
    pos += bits;
    return v & ((1 << bits) - 1);
  };
  let mode = 0;
  while (mode < 8 && !get(1)) mode++;
  const lerp = (a, b, w) => ((64 - w) * a + w * b + 32) >> 6;
  if (mode === 6) {
    const e = Array.from({ length: 8 }, () => get(7));
    const p0 = get(1);
    const p1 = get(1);
    for (let i = 0; i < 16; i++) {
      const w = W4[get(i ? 4 : 3)];
      for (let c = 0; c < 4; c++) out[outAt + i * 4 + c] = lerp((e[c * 2] << 1) | p0, (e[c * 2 + 1] << 1) | p1, w);
    }
  } else if (mode === 5) {
    const rot = get(2);
    const e = Array.from({ length: 6 }, () => get(7)).map((q) => (q << 1) | (q >> 6));
    const a0 = get(8);
    const a1 = get(8);
    const ci = Array.from({ length: 16 }, (_, i) => get(i ? 2 : 1));
    for (let i = 0; i < 16; i++) {
      const wa = W2[get(i ? 2 : 1)];
      const w = W2[ci[i]];
      const px = [lerp(e[0], e[1], w), lerp(e[2], e[3], w), lerp(e[4], e[5], w), lerp(a0, a1, wa)];
      if (rot) [px[3], px[rot - 1]] = [px[rot - 1], px[3]];
      out.set(px, outAt + i * 4);
    }
  } else if (mode === 1) {
    const part = get(6);
    const e = Array.from({ length: 12 }, () => get(6));
    const p = [get(1), get(1)];
    const full = (q, s) => {
      const v = (q << 1) | p[s];
      return (v << 1) | (v >> 6);
    };
    for (let i = 0; i < 16; i++) {
      const s = (PARTITIONS[part] >> i) & 1;
      const w = W3[get(i === 0 || (s && i === ANCHORS[part]) ? 2 : 3)];
      for (let c = 0; c < 3; c++) out[outAt + i * 4 + c] = lerp(full(e[c * 4 + s * 2], s), full(e[c * 4 + s * 2 + 1], s), w);
      out[outAt + i * 4 + 3] = 255;
    }
  } else throw new Error(`mode ${mode} is not produced by this encoder`);
}

const newSlot = () => ({
  bytes: new Uint8Array(16),
  pixels: new Uint8Array(64),
  mode: -1,
  rot: 0,
  part: 0,
  q0: new Int32Array(8),
  q1: new Int32Array(8),
  p0: 0,
  p1: 0,
  idx: new Uint8Array(16),
  idxS: new Uint8Array(16),
  // Index weights as 0..1 with their sums, for refitting endpoints to a borrowed index pattern.
  w: new Float64Array(16),
  wS: new Float64Array(16),
  a: 0, b: 0, c: 0, aS: 0, bS: 0, cS: 0,
  err: Infinity,
  offset: 0,
  matched: 0,
});

export class Bc7Encoder {
  /**
   * @param {{ weights?: number[], lambda?: number, smoothGuard?: number }} options
   * weights: importance per channel; 0 for alpha marks the image as opaque.
   * lambda: squared error (8 bit units, summed over the block) accepted per byte saved.
   * smoothGuard: extra weight of errors in calm blocks, where the eye catches block edges.
   */
  constructor({ weights = [1, 1, 1, 1], lambda = 0, smoothGuard = 4 } = {}) {
    this.W = Float64Array.from(weights);
    this.opaque = weights[3] === 0;
    this.lambda = lambda;
    this.smoothGuard = smoothGuard;
    this.src = new Float64Array(64);
    this.bits = new BitWriter();
    this.cand = newSlot();
    this.best = newSlot();
    this.hist = [];
    this.stats = { blocks: 0, full: 0, index: 0, endpoint: 0, modes: [0, 0, 0, 0, 0, 0, 0] };
    this.cov = new Float64Array(16);
    this.axis = new Float64Array(4);
    this.tmpAxis = new Float64Array(4);
    this.e0 = new Float64Array(4);
    this.e1 = new Float64Array(4);
    this.scratch = new Uint8Array(64);
    this.moments = new Float64Array(160);
  }

  // ---------------------------------------------------------------- fitting

  /** Principal axis of the pixels in `mask`; fills e0/e1 with the extent of the pixels on it. */
  fitLine(chans, mask) {
    const { src, W, cov, axis, tmpAxis, e0, e1 } = this;
    const n = chans.length;
    let count = 0;
    const mean = [0, 0, 0, 0];
    for (let i = 0; i < 16; i++) {
      if (!((mask >> i) & 1)) continue;
      count++;
      for (let k = 0; k < n; k++) mean[k] += src[i * 4 + chans[k]];
    }
    for (let k = 0; k < n; k++) mean[k] /= count;
    cov.fill(0);
    for (let i = 0; i < 16; i++) {
      if (!((mask >> i) & 1)) continue;
      for (let j = 0; j < n; j++) {
        const dj = (src[i * 4 + chans[j]] - mean[j]) * W[chans[j]];
        for (let k = j; k < n; k++) cov[j * 4 + k] += dj * (src[i * 4 + chans[k]] - mean[k]);
      }
    }
    let big = 0;
    for (let j = 0; j < n; j++) {
      for (let k = 0; k < j; k++) cov[j * 4 + k] = cov[k * 4 + j];
      if (cov[j * 5] > cov[big * 5]) big = j;
    }
    for (let k = 0; k < n; k++) axis[k] = cov[big * 4 + k];
    for (let it = 0; it < 6; it++) {
      let m = 0;
      for (let j = 0; j < n; j++) {
        let s = 0;
        for (let k = 0; k < n; k++) s += cov[j * 4 + k] * axis[k];
        tmpAxis[j] = s;
        m = Math.max(m, Math.abs(s));
      }
      if (m < 1e-12) break;
      for (let j = 0; j < n; j++) axis[j] = tmpAxis[j] / m;
    }
    let len = 0;
    for (let k = 0; k < n; k++) len += axis[k] * axis[k] * W[chans[k]];
    let lo = 0;
    let hi = 0;
    if (len > 1e-12) {
      lo = Infinity;
      hi = -Infinity;
      for (let i = 0; i < 16; i++) {
        if (!((mask >> i) & 1)) continue;
        let t = 0;
        for (let k = 0; k < n; k++) t += (src[i * 4 + chans[k]] - mean[k]) * axis[k] * W[chans[k]];
        t /= len;
        if (t < lo) lo = t;
        if (t > hi) hi = t;
      }
    }
    for (let k = 0; k < n; k++) {
      e0[chans[k]] = clamp(mean[k] + lo * axis[k], 0, 255);
      e1[chans[k]] = clamp(mean[k] + hi * axis[k], 0, 255);
    }
  }

  /** Least squares endpoints for given index weights (0..1). Returns false if the system is singular. */
  refit(chans, w, mask) {
    const { src, e0, e1 } = this;
    let a = 0;
    let b = 0;
    let c = 0;
    for (let i = 0; i < 16; i++) {
      if (!((mask >> i) & 1)) continue;
      const u = 1 - w[i];
      a += u * u;
      b += u * w[i];
      c += w[i] * w[i];
    }
    const det = a * c - b * b;
    if (det < 1e-6) return false;
    for (const ch of chans) {
      let x0 = 0;
      let x1 = 0;
      for (let i = 0; i < 16; i++) {
        if (!((mask >> i) & 1)) continue;
        const v = src[i * 4 + ch];
        x0 += (1 - w[i]) * v;
        x1 += w[i] * v;
      }
      e0[ch] = clamp((c * x0 - b * x1) / det, 0, 255);
      e1[ch] = clamp((a * x1 - b * x0) / det, 0, 255);
    }
    return true;
  }

  refitOrMean(chans, w) {
    if (this.refit(chans, w, 0xffff)) return;
    for (const c of chans) {
      let m = 0;
      for (let i = 0; i < 16; i++) m += this.src[i * 4 + c];
      this.e0[c] = this.e1[c] = m / 16;
    }
  }

  /** Indices by projection on the line v0..v1; returns the weighted squared error. */
  assign(chans, v0, v1, steps, table, idx, w, mask) {
    const { src, W } = this;
    const n = chans.length;
    let dd = 0;
    const d = [0, 0, 0, 0];
    for (let k = 0; k < n; k++) {
      d[k] = v1[k] - v0[k];
      dd += d[k] * d[k] * W[chans[k]];
    }
    const inv = dd > 0 ? 64 / dd : 0;
    let err = 0;
    for (let i = 0; i < 16; i++) {
      if (!((mask >> i) & 1)) continue;
      let t = 0;
      for (let k = 0; k < n; k++) t += (src[i * 4 + chans[k]] - v0[k]) * d[k] * W[chans[k]];
      t = Math.round(t * inv);
      const q = table[t < 0 ? 0 : t > 64 ? 64 : t];
      idx[i] = q;
      const wi = steps[q];
      w[i] = wi / 64;
      for (let k = 0; k < n; k++) {
        const e = (((64 - wi) * v0[k] + wi * v1[k] + 32) >> 6) - src[i * 4 + chans[k]];
        err += e * e * W[chans[k]];
      }
    }
    return err;
  }

  // ---------------------------------------------------------------- mode 6

  quantise6(s) {
    const { W, e0, e1, opaque } = this;
    for (let side = 0; side < 2; side++) {
      const e = side ? e1 : e0;
      const q = side ? s.q1 : s.q0;
      let bestP = 0;
      let bestErr = Infinity;
      for (let p = 0; p < 2; p++) {
        let err = 0;
        for (let c = 0; c < 4; c++) {
          if (!W[c]) continue;
          const v = (clamp(Math.round((e[c] - p) / 2), 0, 127) << 1) | p;
          err += (v - e[c]) * (v - e[c]) * W[c];
        }
        if (err < bestErr) {
          bestErr = err;
          bestP = p;
        }
      }
      for (let c = 0; c < 4; c++) q[c] = opaque && c === 3 ? 127 : clamp(Math.round((e[c] - bestP) / 2), 0, 127);
      if (side) s.p1 = bestP;
      else s.p0 = bestP;
    }
  }

  error6(s) {
    const v0 = [(s.q0[0] << 1) | s.p0, (s.q0[1] << 1) | s.p0, (s.q0[2] << 1) | s.p0, (s.q0[3] << 1) | s.p0];
    const v1 = [(s.q1[0] << 1) | s.p1, (s.q1[1] << 1) | s.p1, (s.q1[2] << 1) | s.p1, (s.q1[3] << 1) | s.p1];
    return this.assign(this.opaque ? CH3 : CH4, v0, v1, W4, N4, s.idx, s.w, 0xffff);
  }

  tryMode6() {
    const chans = this.opaque ? CH3 : CH4;
    this.fitLine(chans, 0xffff);
    let kept = Infinity;
    for (let round = 0; round < 3; round++) {
      const s = this.cand;
      s.mode = 6;
      s.rot = 0;
      this.quantise6(s);
      s.err = this.error6(s);
      if (s.err >= kept - 1e-9) break;
      kept = s.err;
      const ok = this.refit(chans, s.w, 0xffff);
      this.offer(0);
      if (!ok) break;
    }
  }

  // ---------------------------------------------------------------- mode 5

  quantise5(s) {
    const { e0, e1, opaque } = this;
    for (let k = 0; k < 3; k++) {
      const c = COLOUR5[s.rot][k];
      if (opaque && c === 3) {
        s.q0[k] = s.q1[k] = 127;
        continue;
      }
      s.q0[k] = clamp(Math.round((e0[c] * 127) / 255), 0, 127);
      s.q1[k] = clamp(Math.round((e1[c] * 127) / 255), 0, 127);
    }
    const scalar = s.rot ? s.rot - 1 : 3;
    s.q0[3] = Math.round(e0[scalar]);
    s.q1[3] = Math.round(e1[scalar]);
  }

  error5(s) {
    const ids = COLOUR5[s.rot];
    const chans = [];
    const v0 = [];
    const v1 = [];
    for (let k = 0; k < 3; k++) {
      if (!this.W[ids[k]]) continue;
      chans.push(ids[k]);
      v0.push((s.q0[k] << 1) | (s.q0[k] >> 6));
      v1.push((s.q1[k] << 1) | (s.q1[k] >> 6));
    }
    const scalar = s.rot ? s.rot - 1 : 3;
    return this.assign(chans, v0, v1, W2, N2, s.idx, s.w, 0xffff) + this.assign([scalar], [s.q0[3]], [s.q1[3]], W2, N2, s.idxS, s.wS, 0xffff);
  }

  tryMode5(rot) {
    const scalar = rot ? rot - 1 : 3;
    const chans = COLOUR5[rot].filter((c) => this.W[c]);
    this.fitLine(chans, 0xffff);
    this.fitLine([scalar], 0xffff);
    let kept = Infinity;
    for (let round = 0; round < 3; round++) {
      const s = this.cand;
      s.mode = 5;
      s.rot = rot;
      this.quantise5(s);
      s.err = this.error5(s);
      if (s.err >= kept - 1e-9) break;
      kept = s.err;
      const a = this.refit(chans, s.w, 0xffff);
      const b = this.refit([scalar], s.wS, 0xffff);
      this.offer(0);
      if (!a && !b) break;
    }
  }

  // ---------------------------------------------------------------- mode 1

  /** Estimates for all partitions how far their pixels lie off two lines; returns the two best and the estimate. */
  rankPartitions() {
    const { src, W, moments: m } = this;
    const all = new Float64Array(10);
    const sr = Math.sqrt(W[0]);
    const sg = Math.sqrt(W[1]);
    const sb = Math.sqrt(W[2]);
    for (let i = 0; i < 16; i++) {
      const r = src[i * 4] * sr;
      const g = src[i * 4 + 1] * sg;
      const b = src[i * 4 + 2] * sb;
      const o = i * 10;
      m[o] = 1;
      m[o + 1] = r;
      m[o + 2] = g;
      m[o + 3] = b;
      m[o + 4] = r * r;
      m[o + 5] = r * g;
      m[o + 6] = r * b;
      m[o + 7] = g * g;
      m[o + 8] = g * b;
      m[o + 9] = b * b;
      for (let k = 0; k < 10; k++) all[k] += m[o + k];
    }
    const one = new Float64Array(10);
    const two = new Float64Array(10);
    let b1 = -1;
    let b2 = -1;
    let e1 = Infinity;
    let e2 = Infinity;
    for (let p = 0; p < 64; p++) {
      one.fill(0);
      const bits = PARTITIONS[p];
      for (let i = 0; i < 16; i++) {
        if ((bits >> i) & 1) for (let k = 0; k < 10; k++) one[k] += m[i * 10 + k];
      }
      for (let k = 0; k < 10; k++) two[k] = all[k] - one[k];
      const e = offLine(one) + offLine(two);
      if (e < e1) {
        e2 = e1;
        b2 = b1;
        e1 = e;
        b1 = p;
      } else if (e < e2) {
        e2 = e;
        b2 = p;
      }
    }
    return [b1, b2, e1];
  }

  tryMode1(part) {
    const s = this.cand;
    const { e0, e1 } = this;
    let total = 0;
    s.mode = 1;
    s.part = part;
    s.rot = 0;
    const tmpIdx = s.idxS;
    const tmpW = s.wS;
    for (let sub = 0; sub < 2; sub++) {
      const mask = sub ? PARTITIONS[part] : ~PARTITIONS[part] & 0xffff;
      this.fitLine(CH3, mask);
      let kept = Infinity;
      for (let round = 0; round < 3; round++) {
        let roundErr = Infinity;
        const w = new Float64Array(16);
        for (let p = 0; p < 2; p++) {
          const a = [0, 0, 0];
          const b = [0, 0, 0];
          const v0 = [0, 0, 0];
          const v1 = [0, 0, 0];
          for (let c = 0; c < 3; c++) {
            a[c] = clamp(Math.round(((e0[c] * 127) / 255 - p) / 2), 0, 63);
            b[c] = clamp(Math.round(((e1[c] * 127) / 255 - p) / 2), 0, 63);
            const x = (a[c] << 1) | p;
            const y = (b[c] << 1) | p;
            v0[c] = (x << 1) | (x >> 6);
            v1[c] = (y << 1) | (y >> 6);
          }
          const err = this.assign(CH3, v0, v1, W3, N3, tmpIdx, tmpW, mask);
          if (err < roundErr) {
            roundErr = err;
            w.set(tmpW);
          }
          if (err >= kept - 1e-9) continue;
          kept = err;
          if (sub) s.p1 = p;
          else s.p0 = p;
          for (let c = 0; c < 3; c++) {
            s.q0[sub * 3 + c] = a[c];
            s.q1[sub * 3 + c] = b[c];
          }
          for (let i = 0; i < 16; i++) if ((mask >> i) & 1) s.idx[i] = tmpIdx[i];
        }
        if (!this.refit(CH3, w, mask)) break;
      }
      total += kept;
    }
    s.err = total;
    this.offer(0);
  }

  // ---------------------------------------------------------------- packing

  /** Writes the bytes of a slot. Indices are mirrored where the implied anchor bit asks for it. */
  pack(s) {
    const { bits } = this;
    bits.reset();
    if (s.mode === 6) {
      const flip = s.idx[0] > 7;
      const a = flip ? s.q1 : s.q0;
      const b = flip ? s.q0 : s.q1;
      bits.put(64, 7);
      for (let c = 0; c < 4; c++) {
        bits.put(a[c], 7);
        bits.put(b[c], 7);
      }
      bits.put(flip ? s.p1 : s.p0, 1);
      bits.put(flip ? s.p0 : s.p1, 1);
      for (let i = 0; i < 16; i++) bits.put(flip ? 15 - s.idx[i] : s.idx[i], i ? 4 : 3);
    } else if (s.mode === 5) {
      const flip = s.idx[0] > 1;
      const flipS = s.idxS[0] > 1;
      bits.put(32, 6);
      bits.put(s.rot, 2);
      for (let c = 0; c < 3; c++) {
        bits.put(flip ? s.q1[c] : s.q0[c], 7);
        bits.put(flip ? s.q0[c] : s.q1[c], 7);
      }
      bits.put(flipS ? s.q1[3] : s.q0[3], 8);
      bits.put(flipS ? s.q0[3] : s.q1[3], 8);
      for (let i = 0; i < 16; i++) bits.put(flip ? 3 - s.idx[i] : s.idx[i], i ? 2 : 1);
      for (let i = 0; i < 16; i++) bits.put(flipS ? 3 - s.idxS[i] : s.idxS[i], i ? 2 : 1);
    } else {
      const part = PARTITIONS[s.part];
      const anchor = ANCHORS[s.part];
      const flip = [s.idx[0] > 3, s.idx[anchor] > 3];
      bits.put(2, 2);
      bits.put(s.part, 6);
      for (let c = 0; c < 3; c++) {
        for (let sub = 0; sub < 2; sub++) {
          bits.put(flip[sub] ? s.q1[sub * 3 + c] : s.q0[sub * 3 + c], 6);
          bits.put(flip[sub] ? s.q0[sub * 3 + c] : s.q1[sub * 3 + c], 6);
        }
      }
      bits.put(s.p0, 1);
      bits.put(s.p1, 1);
      for (let i = 0; i < 16; i++) {
        const sub = (part >> i) & 1;
        bits.put(flip[sub] ? 7 - s.idx[i] : s.idx[i], i === 0 || (sub && i === anchor) ? 2 : 3);
      }
    }
    s.bytes.set(bits.bytes);
  }

  /** Price of a match at this distance in bytes; zstd keeps the last three offsets cheap. */
  matchCost(offset) {
    const r = this.recent;
    return offset === r[0] ? 0.9 : offset === r[1] || offset === r[2] ? 1.4 : 2.9;
  }

  /** Compares the candidate with the best block so far. `saved`: bytes that are covered by a match. */
  offer(saved, offset = 0) {
    const s = this.cand;
    const cost = s.err * this.guard + this.lambda * (16 - saved + (saved ? this.matchCost(offset) : 0));
    if (cost >= this.bestCost) return false;
    this.bestCost = cost;
    s.offset = offset;
    s.matched = saved;
    this.cand = this.best;
    this.best = s;
    return true;
  }

  // ---------------------------------------------------------------- rate distortion search

  searchHistory(from) {
    const { src, W, lambda, guard, hist, row, keep } = this;
    let full = null;
    let fullCost = this.bestCost;
    let fullErr = 0;
    let fullOffset = 0;
    let pattern = null;
    let patternCost = this.bestCost;
    let patternOffset = 0;
    const total = [0, 0, 0, 0];
    let energy = 0;
    for (let i = 0; i < 64; i++) {
      total[i & 3] += src[i];
      energy += src[i] * src[i] * W[i & 3];
    }
    for (let n = 1; n < HISTORY; n++) {
      // Recent blocks, plus the neighbourhood in the previous block row.
      const back = n <= HISTORY - 16 ? n : row + (n - (HISTORY - 16)) - 8;
      if (back < 1 || back > from || back >= keep) continue;
      const h = hist[(from - back) % keep];
      const offset = back * 16;
      const match = this.matchCost(offset);

      let err = 0;
      const room = (fullCost - lambda * match) / guard;
      for (let i = 0; i < 64 && err < room; i += 8) {
        for (let k = 0; k < 8; k++) {
          const d = h.pixels[i + k] - src[i + k];
          err += d * d * W[(i + k) & 3];
        }
      }
      if (err * guard + lambda * match < fullCost) {
        fullCost = err * guard + lambda * match;
        full = h;
        fullOffset = offset;
        fullErr = err;
      }

      if (h.mode === 1) continue;
      // Its index pattern with endpoints fitted to this block: the error follows from the moments.
      let e = energy;
      for (let c = 0; c < 4; c++) {
        if (!W[c]) continue;
        const own = h.mode === 5 && c === (h.rot ? h.rot - 1 : 3);
        const w = own ? h.wS : h.w;
        const a = own ? h.aS : h.a;
        const b = own ? h.bS : h.b;
        const g = own ? h.cS : h.c;
        const det = a * g - b * b;
        if (det < 1e-6) {
          e -= ((total[c] * total[c]) / 16) * W[c];
          continue;
        }
        let x1 = 0;
        for (let i = 0; i < 16; i++) x1 += w[i] * src[i * 4 + c];
        const x0 = total[c] - x1;
        e -= ((g * x0 * x0 - 2 * b * x0 * x1 + a * x1 * x1) / det) * W[c];
      }
      // Rounding the endpoints adds a little on top.
      const cost = (Math.max(e, 0) + 8) * guard + lambda * (8 + match);
      if (cost < patternCost) {
        patternCost = cost;
        pattern = h;
        patternOffset = offset;
      }
    }

    if (pattern) {
      const s = this.cand;
      s.mode = pattern.mode;
      s.rot = pattern.rot;
      s.idx.set(pattern.idx);
      this.refitOrMean(s.mode === 6 ? (this.opaque ? CH3 : CH4) : COLOUR5[s.rot].filter((c) => W[c]), pattern.w);
      if (s.mode === 5) {
        s.idxS.set(pattern.idxS);
        this.refitOrMean([s.rot ? s.rot - 1 : 3], pattern.wS);
        this.quantise5(s);
      } else this.quantise6(s);
      this.pack(s);
      s.err = this.measure(s.bytes);
      let saved = 0;
      while (saved < 16 && s.bytes[15 - saved] === pattern.bytes[15 - saved]) saved++;
      if (this.offer(saved, patternOffset)) this.kind = 'index';
    }

    // Endpoints of a recent block with new indices.
    const near = Math.min(from, 48);
    for (let back = 1; back <= near; back++) {
      const floor = lambda * (8 + this.matchCost(back * 16));
      if (floor >= this.bestCost) continue;
      const h = hist[(from - back) % keep];
      if (h.mode === 1) continue;
      const s = this.cand;
      s.mode = h.mode;
      s.rot = h.rot;
      s.p0 = h.p0;
      s.p1 = h.p1;
      for (let c = 0; c < 4; c++) {
        s.q0[c] = h.q0[c];
        s.q1[c] = h.q1[c];
      }
      s.err = s.mode === 6 ? this.error6(s) : this.error5(s);
      if (s.err * guard + floor >= this.bestCost) continue;
      this.pack(s);
      let saved = 0;
      while (saved < 16 && s.bytes[saved] === h.bytes[saved]) saved++;
      if (saved >= 4 && this.offer(saved, back * 16)) this.kind = 'endpoint';
    }

    if (full && fullCost < this.bestCost) {
      const s = this.best;
      s.mode = full.mode;
      s.rot = full.rot;
      s.part = full.part;
      s.p0 = full.p0;
      s.p1 = full.p1;
      s.q0.set(full.q0);
      s.q1.set(full.q1);
      s.idx.set(full.idx);
      s.idxS.set(full.idxS);
      s.err = fullErr;
      s.offset = fullOffset;
      s.matched = 16;
      this.bestCost = fullCost;
      this.kind = 'full';
    }
  }

  measure(bytes) {
    const px = this.scratch;
    decodeBlock(bytes, 0, px);
    let err = 0;
    for (let i = 0; i < 64; i++) err += (px[i] - this.src[i]) ** 2 * this.W[i & 3];
    return err;
  }

  // ---------------------------------------------------------------- image

  /** @param {Float32Array | Uint8Array} rgba values 0..255. Returns the blocks in raster order. */
  encode(rgba, width, height) {
    const bw = Math.max(1, Math.ceil(width / 4));
    const bh = Math.max(1, Math.ceil(height / 4));
    const out = new Uint8Array(bw * bh * 16);
    const { src, W } = this;
    this.row = bw;
    // The ring has to reach back into the previous block row.
    this.keep = Math.max(HISTORY, bw + 10);
    while (this.hist.length < this.keep) this.hist.push(newSlot());
    this.recent = [0, 0, 0];
    this.error = 0;
    for (let by = 0; by < bh; by++) {
      for (let bx = 0; bx < bw; bx++) {
        for (let y = 0; y < 4; y++) {
          const sy = Math.min(by * 4 + y, height - 1);
          for (let x = 0; x < 4; x++) {
            const at = (sy * width + Math.min(bx * 4 + x, width - 1)) * 4;
            for (let c = 0; c < 4; c++) src[(y * 4 + x) * 4 + c] = rgba[at + c];
          }
        }
        let spread = 0;
        for (let c = 0; c < 4; c++) {
          if (!W[c]) continue;
          let m = 0;
          let q = 0;
          for (let i = 0; i < 16; i++) {
            m += src[i * 4 + c];
            q += src[i * 4 + c] ** 2;
          }
          spread = Math.max(spread, q / 16 - (m / 16) ** 2);
        }
        const calm = 1 - Math.min(Math.sqrt(Math.max(spread, 0)) / 9, 1);
        this.guard = 1 + this.smoothGuard * calm * calm;
        this.bestCost = Infinity;
        this.kind = 'new';

        this.tryMode6();
        if (this.opaque) {
          for (let rot = 1; rot <= 3; rot++) this.tryMode5(rot);
          if (this.best.err > 24) {
            const [p, q, floor] = this.rankPartitions();
            if (floor < this.best.err) {
              this.tryMode1(p);
              if (q >= 0) this.tryMode1(q);
            }
          }
        } else this.tryMode5(0);

        const from = by * bw + bx;
        if (this.lambda > 0 && from > 0) this.searchHistory(from);

        const s = this.best;
        this.pack(s);
        out.set(s.bytes, from * 16);
        /** Weighted squared error summed over all blocks. */
        this.error += s.err;
        if (s.matched && s.offset !== this.recent[0]) this.recent = [s.offset, this.recent[0], this.recent[1]];
        this.stats.blocks++;
        if (this.kind !== 'new') this.stats[this.kind]++;
        this.stats.modes[s.mode]++;

        this.settle(s);
        const slot = from % this.keep;
        this.best = this.hist[slot];
        this.hist[slot] = s;
      }
    }
    return out;
  }

  /** Brings the winner into the form it has in the file (anchor flips done) and caches its sums. */
  settle(s) {
    decodeBlock(s.bytes, 0, s.pixels);
    if (s.mode === 1) return;
    const top = s.mode === 6 ? 15 : 3;
    const steps = s.mode === 6 ? W4 : W2;
    if (s.idx[0] > top >> 1) {
      for (let i = 0; i < 16; i++) s.idx[i] = top - s.idx[i];
      for (let c = 0; c < (s.mode === 6 ? 4 : 3); c++) [s.q0[c], s.q1[c]] = [s.q1[c], s.q0[c]];
      if (s.mode === 6) [s.p0, s.p1] = [s.p1, s.p0];
    }
    if (s.mode === 5 && s.idxS[0] > 1) {
      for (let i = 0; i < 16; i++) s.idxS[i] = 3 - s.idxS[i];
      [s.q0[3], s.q1[3]] = [s.q1[3], s.q0[3]];
    }
    s.a = s.b = s.c = s.aS = s.bS = s.cS = 0;
    for (let i = 0; i < 16; i++) {
      const w = steps[s.idx[i]] / 64;
      s.w[i] = w;
      s.a += (1 - w) * (1 - w);
      s.b += w * (1 - w);
      s.c += w * w;
      if (s.mode !== 5) continue;
      const v = W2[s.idxS[i]] / 64;
      s.wS[i] = v;
      s.aS += (1 - v) * (1 - v);
      s.bS += v * (1 - v);
      s.cS += v * v;
    }
  }
}

/** Squared distance of a point set to its best line, from its moments. */
function offLine(m) {
  const n = m[0];
  if (n < 2) return 0;
  const xx = m[4] - (m[1] * m[1]) / n;
  const xy = m[5] - (m[1] * m[2]) / n;
  const xz = m[6] - (m[1] * m[3]) / n;
  const yy = m[7] - (m[2] * m[2]) / n;
  const yz = m[8] - (m[2] * m[3]) / n;
  const zz = m[9] - (m[3] * m[3]) / n;
  // Largest eigenvalue of the symmetric 3 x 3 matrix.
  const q = (xx + yy + zz) / 3;
  const p2 = (xx - q) ** 2 + (yy - q) ** 2 + (zz - q) ** 2 + 2 * (xy * xy + xz * xz + yz * yz);
  if (p2 < 1e-12) return 2 * q;
  const p = Math.sqrt(p2 / 6);
  const a = (xx - q) / p;
  const b = (yy - q) / p;
  const c = (zz - q) / p;
  const d = xy / p;
  const e = xz / p;
  const f = yz / p;
  const r = clamp((a * (b * c - f * f) - d * (d * c - f * e) + e * (d * f - b * e)) / 2, -1, 1);
  return Math.max(0, 2 * q - 2 * p * Math.cos(Math.acos(r) / 3));
}

/** Whole image through the reference decoder, RGBA 8 bit. */
export function decodeImage(blocks, width, height) {
  const bw = Math.max(1, Math.ceil(width / 4));
  const out = new Uint8Array(width * height * 4);
  const px = new Uint8Array(64);
  for (let b = 0; b < blocks.length / 16; b++) {
    decodeBlock(blocks, b * 16, px);
    const x0 = (b % bw) * 4;
    const y0 = Math.floor(b / bw) * 4;
    for (let i = 0; i < 16; i++) {
      const x = x0 + (i & 3);
      const y = y0 + (i >> 2);
      if (x < width && y < height) out.set(px.subarray(i * 4, i * 4 + 4), (y * width + x) * 4);
    }
  }
  return out;
}
