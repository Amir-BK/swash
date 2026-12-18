/**
 * Pool of enveloped, filtered noise layers for impacts, steps and splashes.
 * Every layer plays into the mono bus of an event slot.
 */
import { BLOCK, INT_TO_UNIT, flush } from './math.ts';
import type { Random } from './random.ts';

const CAPACITY = 56;
/** Above this many layers the quietest one is faded out quickly to make room. */
const SOFT_LIMIT = 44;
const STEAL_SECONDS = 0.003;

interface Burst {
  active: boolean;
  slot: number;
  start: number;
  gain: number;
  /** env = p * (1 - q): smooth attack and exponential decay without corners. */
  p: number; q: number; keepP: number; keepQ: number;
  hz: number; hzEnd: number; hzKeep: number; damping: number;
  s1: number; s2: number;
  noise: number;
  grain: number; hold: number; level: number; grainSpan: number;
}

export class BurstPool {
  active = 0;
  private readonly pool: Burst[];
  private readonly rate: number;
  private readonly rng: Random;

  constructor(sampleRate: number, rng: Random) {
    this.rate = sampleRate;
    this.rng = rng;
    this.pool = Array.from({ length: CAPACITY }, () => ({
      active: false, slot: 0, start: 0, gain: 0, p: 0, q: 0, keepP: 0, keepQ: 0,
      hz: 0, hzEnd: 0, hzKeep: 0, damping: 1, s1: 0, s2: 0, noise: 1, grain: 0, hold: 0, level: 0, grainSpan: 32,
    }));
  }

  /**
   * @param level RMS at the top of the envelope
   * @param attack,decay time constants in seconds
   * @param from,to centre of the band in Hz, gliding with the decay
   * @param q resonance of the filter
   * @param grain 0 = smooth noise, 1 = fully broken up into random grains
   * @param grainSeconds mean grain length
   */
  spawn(slot: number, start: number, level: number, attack: number, decay: number, from: number, to: number, q = 0.7, grain = 0, grainSeconds = 0.0008): void {
    if (!(level > 1e-5)) return;
    if (this.active >= SOFT_LIMIT) this.fadeQuietest();
    let b: Burst | null = null;
    for (let i = 0; i < CAPACITY && !b; i++) if (!this.pool[i].active) b = this.pool[i];
    if (!b) return;
    const { rate } = this;
    const top = rate * 0.42;
    const hz = Math.min(from, top);
    const hzEnd = Math.min(to, top);
    // Scale so that `level` is the RMS of the filtered noise whatever the bandwidth is.
    const centre = Math.sqrt(hz * hzEnd);
    const width = (1.57 * centre) / q;
    // The envelope p * (1 - q) peaks below 1 when attack and decay are similar.
    const ratio = attack / decay;
    const peak = Math.pow(ratio / (1 + ratio), ratio) / (1 + ratio);
    b.active = true;
    b.slot = slot;
    b.start = Math.max(0, Math.round(start * rate));
    b.gain = (level * Math.sqrt((1.5 * rate) / Math.max(width, 40))) / peak;
    b.p = 1; b.q = 1;
    b.keepP = Math.exp(-1 / (decay * rate));
    b.keepQ = Math.exp(-1 / (attack * rate));
    b.hz = hz; b.hzEnd = hzEnd;
    b.hzKeep = Math.exp(-BLOCK / (decay * rate));
    b.damping = 1 / q;
    b.s1 = 0; b.s2 = 0;
    b.noise = this.rng.int() | 1;
    b.grain = grain; b.hold = 0; b.level = 1;
    b.grainSpan = Math.max(2, grainSeconds * rate * 2);
    this.active++;
  }

  private fadeQuietest(): void {
    let quietest: Burst | null = null;
    let lowest = Infinity;
    for (let i = 0; i < CAPACITY; i++) {
      const b = this.pool[i];
      if (!b.active || b.start > 0) continue;
      const e = b.p * (1 - b.q) * b.gain;
      if (e < lowest) { lowest = e; quietest = b; }
    }
    if (quietest) quietest.keepP = Math.min(quietest.keepP, Math.exp(-1 / (STEAL_SECONDS * this.rate)));
  }

  /** Adds every layer to the bus of its slot and marks those slots in `touched`. */
  render(buses: readonly Float64Array[], touched: Uint8Array): void {
    if (!this.active) return;
    const nyquistWarp = Math.PI / this.rate;
    for (let i = 0; i < CAPACITY; i++) {
      const b = this.pool[i];
      if (!b.active) continue;
      touched[b.slot] = 1;
      if (b.start >= BLOCK) { b.start -= BLOCK; continue; }
      const out = buses[b.slot];
      // State variable filter (Zavalishin, trapezoidal): stays stable while the corner glides.
      const g = Math.tan(nyquistWarp * b.hz);
      const k = b.damping;
      const a1 = 1 / (1 + g * (g + k));
      const a2 = g * a1;
      const a3 = g * a2;
      const { gain, keepP, keepQ, grain, grainSpan } = b;
      let { p, q, s1, s2, noise, hold, level } = b;
      for (let n = b.start; n < BLOCK; n++) {
        noise = (Math.imul(noise, 1664525) + 1013904223) | 0;
        let x = noise * INT_TO_UNIT;
        if (grain > 0) {
          if (--hold <= 0) {
            // The upper bits of the noise double as a random source here.
            const r = (noise >>> 8) * 5.960464477539063e-8;
            hold = 1 + ((r * 7919) % 1) * grainSpan;
            level = 1 - grain + grain * r * r * r * 2.65;
          }
          x *= level;
        }
        const v3 = x - s2;
        const v1 = a1 * s1 + a2 * v3;
        const v2 = s2 + a2 * s1 + a3 * v3;
        s1 = 2 * v1 - s1;
        s2 = 2 * v2 - s2;
        p *= keepP;
        q *= keepQ;
        out[n] += gain * p * (1 - q) * k * v1;
      }
      b.p = p; b.q = flush(q); b.s1 = flush(s1); b.s2 = flush(s2);
      b.noise = noise; b.hold = hold; b.level = level;
      b.start = 0;
      b.hz = b.hzEnd + (b.hz - b.hzEnd) * b.hzKeep;
      if (p * gain < 2e-6 || p < 1e-5) { b.active = false; this.active--; }
    }
  }
}
