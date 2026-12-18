/** Output stage: rumble filter, faint early reflections and a look-ahead limiter. */
import { BLOCK, clamp, flush, lowpassCoef } from './math.ts';

const CEILING = 0.94;
/** Peaks above this are bent towards the ceiling instead of being cut. */
const KNEE = 0.5;
const HALF = BLOCK / 2;

/** Second order highpass (trapezoidal state variable form), one per channel. */
class Rumble {
  private s1 = 0; private s2 = 0;
  private readonly a1: number; private readonly a2: number; private readonly a3: number;
  private readonly k = 1.4;
  constructor(hz: number, rate: number) {
    const g = Math.tan((Math.PI * hz) / rate);
    this.a1 = 1 / (1 + g * (g + this.k));
    this.a2 = g * this.a1;
    this.a3 = g * this.a2;
  }
  render(x: Float64Array): void {
    const { a1, a2, a3, k } = this;
    let { s1, s2 } = this;
    for (let n = 0; n < BLOCK; n++) {
      const v3 = x[n] - s2;
      const v1 = a1 * s1 + a2 * v3;
      const v2 = s2 + a2 * s1 + a3 * v3;
      s1 = 2 * v1 - s1;
      s2 = 2 * v2 - s2;
      x[n] -= k * v1 + v2;
    }
    this.s1 = flush(s1); this.s2 = flush(s2);
  }
}

/** Tap times in milliseconds, mutually prime-ish so no pitch builds up. */
const TAPS_L = [8.3, 14.9, 23.7, 34.1, 47.3];
const TAPS_R = [9.7, 13.1, 26.3, 31.7, 51.1];
const TAP_GAINS = [0.5, -0.42, 0.36, 0.3, -0.24];

/** Sparse reflections off rocks and dune. Keeps dry impacts from sounding glued to the ear. */
class Reflections {
  private readonly left: Float64Array;
  private readonly right: Float64Array;
  private readonly mask: number;
  private readonly tapsL: Int32Array;
  private readonly tapsR: Int32Array;
  private at = 0;
  private loL = 0; private loR = 0; private hiL = 0; private hiR = 0;
  private readonly kLow: number;
  private readonly kHigh: number;

  constructor(rate: number) {
    const size = 2 ** Math.ceil(Math.log2(0.056 * rate + BLOCK));
    this.left = new Float64Array(size);
    this.right = new Float64Array(size);
    this.mask = size - 1;
    this.tapsL = Int32Array.from(TAPS_L, (ms) => Math.round((ms * rate) / 1000));
    this.tapsR = Int32Array.from(TAPS_R, (ms) => Math.round((ms * rate) / 1000));
    this.kLow = lowpassCoef(260, rate);
    this.kHigh = lowpassCoef(3400, rate);
  }

  render(l: Float64Array, r: Float64Array, amount: number): void {
    const { left, right, mask, tapsL, tapsR, kLow, kHigh } = this;
    let { at, loL, loR, hiL, hiR } = this;
    const l0 = tapsL[0], l1 = tapsL[1], l2 = tapsL[2], l3 = tapsL[3], l4 = tapsL[4];
    const r0 = tapsR[0], r1 = tapsR[1], r2 = tapsR[2], r3 = tapsR[3], r4 = tapsR[4];
    const g0 = TAP_GAINS[0], g1 = TAP_GAINS[1], g2 = TAP_GAINS[2], g3 = TAP_GAINS[3], g4 = TAP_GAINS[4];
    for (let n = 0; n < BLOCK; n++) {
      left[at] = l[n];
      right[at] = r[n];
      // Every second tap comes from the other side, which spreads the image.
      const a = g0 * left[(at - l0) & mask] + g1 * right[(at - l1) & mask] + g2 * left[(at - l2) & mask] + g3 * right[(at - l3) & mask] + g4 * left[(at - l4) & mask];
      const b = g0 * right[(at - r0) & mask] + g1 * left[(at - r1) & mask] + g2 * right[(at - r2) & mask] + g3 * left[(at - r3) & mask] + g4 * right[(at - r4) & mask];
      hiL += kHigh * (a - hiL); loL += kLow * (hiL - loL);
      hiR += kHigh * (b - hiR); loR += kLow * (hiR - loR);
      l[n] += amount * (hiL - loL);
      r[n] += amount * (hiR - loR);
      at = (at + 1) & mask;
    }
    this.at = at;
    this.loL = flush(loL); this.loR = flush(loR); this.hiL = flush(hiL); this.hiR = flush(hiR);
  }
}

/**
 * Peak limiter working on half blocks. The gain at each half-block edge is the
 * smaller of the two neighbours' needs, so a straight ramp between edges can
 * never let a peak through. Costs half a block of latency.
 */
class Limiter {
  /** Lowest gain since the last `takeLowest`. */
  private lowest = 1;
  private gain = 1;
  private pending = 1;
  private readonly heldL = new Float64Array(HALF);
  private readonly heldR = new Float64Array(HALF);
  private readonly release: number;

  constructor(rate: number) { this.release = 1 - Math.exp(-HALF / (0.22 * rate)); }

  takeLowest(): number {
    const v = this.lowest;
    this.lowest = this.gain;
    return v;
  }

  private static need(l: Float64Array, r: Float64Array, from: number): number {
    let peak = 0;
    for (let n = from; n < from + HALF; n++) {
      const a = l[n] < 0 ? -l[n] : l[n];
      const b = r[n] < 0 ? -r[n] : r[n];
      if (a > peak) peak = a;
      if (b > peak) peak = b;
    }
    if (peak <= KNEE) return 1;
    const room = CEILING - KNEE;
    return (KNEE + room * (1 - Math.exp((KNEE - peak) / room))) / peak;
  }

  /** Writes the limited signal, delayed by HALF samples. */
  render(l: Float64Array, r: Float64Array, outL: Float32Array, outR: Float32Array, offset: number): void {
    const { heldL, heldR } = this;
    for (let part = 0; part < 2; part++) {
      const from = part * HALF;
      const next = Limiter.need(l, r, from);
      // `pending` belongs to the held samples that are played now, `next` to the ones that follow.
      const free = this.gain + (1 - this.gain) * this.release;
      const end = Math.min(this.pending, next, free);
      let g = this.gain;
      const d = (end - g) / HALF;
      for (let n = 0; n < HALF; n++) {
        g += d;
        outL[offset + from + n] = clamp(heldL[n] * g, -0.999, 0.999);
        outR[offset + from + n] = clamp(heldR[n] * g, -0.999, 0.999);
        heldL[n] = l[from + n];
        heldR[n] = r[from + n];
      }
      this.gain = end;
      this.pending = next;
      if (end < this.lowest) this.lowest = end;
    }
  }
}

export class Master {
  private readonly rumbleL: Rumble;
  private readonly rumbleR: Rumble;
  private readonly reflections: Reflections;
  private readonly limiter: Limiter;

  constructor(rate: number) {
    this.rumbleL = new Rumble(27, rate);
    this.rumbleR = new Rumble(27, rate);
    this.reflections = new Reflections(rate);
    this.limiter = new Limiter(rate);
  }

  render(l: Float64Array, r: Float64Array, space: number, outL: Float32Array, outR: Float32Array, offset: number): void {
    this.reflections.render(l, r, space);
    this.rumbleL.render(l);
    this.rumbleR.render(r);
    this.limiter.render(l, r, outL, outR, offset);
  }

  takeLimiter(): number { return this.limiter.takeLowest(); }
}
