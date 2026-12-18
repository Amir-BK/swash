/**
 * Pool of damped sinusoids, the atom behind every bubble, droplet, popping foam
 * cell and stone mode. Each ring is one two-pole recursion that is written to both
 * ears with its own gain and delay, so thousands per second stay cheap.
 */
import { BLOCK, TAU, flush } from './math.ts';

/** Room for the interaural delay beyond the end of a block. */
const TAIL = 80;

const F = { y1: 0, y2: 1, c1: 2, c2: 3, gainL: 4, gainR: 5, omega: 6, glide: 7 } as const;
const I = { start: 0, life: 1, lagL: 2, lagR: 3 } as const;
const FS = 8;
const IS = 4;

/** What a new ring is made of. */
export interface Ring {
  /** Seconds from the beginning of the next block. */
  start: number;
  /** Starting frequency in Hz. */
  hz: number;
  /** Amplitude decay in 1/s (T60 = 6.9 / decay). */
  decay: number;
  /** Peak amplitude per ear. */
  gainL: number; gainR: number;
  /** Seconds by which the left ear lags. */
  itd: number;
  /** Relative frequency change per second, 1 = doubles within about 0.7 s. */
  glide: number;
}

export class RingPool {
  /** Fill this in, then call `spawn`. Arguments would put a dozen numbers on the heap for every bubble. */
  readonly next: Ring = { start: 0.5, hz: 0.5, decay: 0.5, gainL: 0.5, gainR: 0.5, itd: 0.5, glide: 0.5 };
  readonly left = new Float64Array(BLOCK + TAIL);
  readonly right = new Float64Array(BLOCK + TAIL);
  count = 0;
  private readonly f: Float64Array;
  private readonly i: Int32Array;
  private readonly capacity: number;
  private readonly rate: number;
  /** Tail of the previous block still has to play out. */
  private ringing = false;

  constructor(sampleRate: number, capacity: number) {
    this.rate = sampleRate;
    this.capacity = capacity;
    this.f = new Float64Array(capacity * FS);
    this.i = new Int32Array(capacity * IS);
  }

  /**
   * Starts the ring described by `next`.
   * @param important replaces the quietest ring when the pool is full
   */
  spawn(important: boolean): void {
    const rate = this.rate;
    const { start, hz, decay, gainL, gainR, itd, glide } = this.next;
    const omega = (TAU * hz) / rate;
    const loudest = Math.max(Math.abs(gainL), Math.abs(gainR));
    if (omega > 2.9 || !(loudest > 2e-6)) return;
    let r = this.count;
    if (r >= this.capacity) {
      if (!important) return;
      r = this.quietest(loudest);
      if (r < 0) return;
    } else this.count++;

    const radius = Math.exp(-decay / rate);
    const f = this.f;
    const a = r * FS;
    // State of r^n * sin(omega n) just before n = 0, so the ring begins at a zero crossing.
    f[a + F.y1] = -Math.sin(omega) / radius;
    f[a + F.y2] = -Math.sin(2 * omega) / (radius * radius);
    f[a + F.c1] = 2 * radius * Math.cos(omega);
    f[a + F.c2] = radius * radius;
    f[a + F.gainL] = gainL;
    f[a + F.gainR] = gainR;
    f[a + F.omega] = omega;
    f[a + F.glide] = glide === 0 ? 1 : Math.exp((glide * BLOCK) / rate);
    const i = this.i;
    const b = r * IS;
    const lag = Math.max(-TAIL, Math.min(TAIL, Math.round(itd * rate)));
    i[b + I.start] = Math.max(0, Math.round(start * rate));
    // Until 96 dB below full scale or 60 dB below its own start, whichever is later.
    i[b + I.life] = Math.ceil((Math.log(Math.max(loudest / 1.6e-5, 1000)) / decay) * rate);
    i[b + I.lagL] = lag > 0 ? lag : 0;
    i[b + I.lagR] = lag < 0 ? -lag : 0;
  }

  /** Index of the quietest sounding ring that is also quieter than `level`, or -1. */
  private quietest(level: number): number {
    const f = this.f;
    let best = -1;
    let lowest = level;
    for (let r = 0; r < this.count; r++) {
      if (this.i[r * IS + I.start] > 0) continue;
      const a = r * FS;
      const e = (Math.abs(f[a + F.y1]) + Math.abs(f[a + F.y2])) * Math.max(Math.abs(f[a + F.gainL]), Math.abs(f[a + F.gainR]));
      if (e < lowest) { lowest = e; best = r; }
    }
    return best;
  }

  private remove(r: number): void {
    const last = --this.count;
    if (r === last) return;
    const { f, i } = this;
    for (let k = 0; k < FS; k++) f[r * FS + k] = f[last * FS + k];
    for (let k = 0; k < IS; k++) i[r * IS + k] = i[last * IS + k];
  }

  /** Fills `left` and `right` (first BLOCK samples are this block). Returns false when all is silent. */
  render(): boolean {
    const { left, right, f, i } = this;
    if (!this.count && !this.ringing) return false;
    left.copyWithin(0, BLOCK, BLOCK + TAIL);
    right.copyWithin(0, BLOCK, BLOCK + TAIL);
    left.fill(0, TAIL);
    right.fill(0, TAIL);
    this.ringing = this.count > 0;

    for (let r = 0; r < this.count; r++) {
      const b = r * IS;
      const start = i[b + I.start];
      if (start >= BLOCK) { i[b + I.start] = start - BLOCK; continue; }
      const life = i[b + I.life];
      const end = Math.min(BLOCK, start + life);
      const a = r * FS;
      const c1 = f[a + F.c1];
      const c2 = f[a + F.c2];
      const gl = f[a + F.gainL];
      const gr = f[a + F.gainR];
      const dl = i[b + I.lagL];
      const dr = i[b + I.lagR];
      let y1 = f[a + F.y1];
      let y2 = f[a + F.y2];
      for (let n = start; n < end; n++) {
        const y = c1 * y1 - c2 * y2;
        y2 = y1;
        y1 = y;
        left[n + dl] += gl * y;
        right[n + dr] += gr * y;
      }
      if (life <= end - start) { this.remove(r--); continue; }
      f[a + F.y1] = flush(y1);
      f[a + F.y2] = flush(y2);
      i[b + I.start] = 0;
      i[b + I.life] = life - (end - start);
      const glide = f[a + F.glide];
      if (glide !== 1) {
        const omega = Math.min(2.9, f[a + F.omega] * glide);
        f[a + F.omega] = omega;
        f[a + F.c1] = 2 * Math.sqrt(c2) * Math.cos(omega);
      }
    }
    return true;
  }
}

/** Minnaert resonance of an air bubble in water, radius in metres. */
export const bubbleHz = (radius: number): number => 3.26 / radius;

/**
 * Amplitude decay of a bubble in 1/s (van den Doel 2005, thermal, viscous and
 * radiation losses) plus a floor, because big bubbles near the surface break up early.
 */
export const bubbleDecay = (hz: number): number => 16 + 0.0399 * hz + 0.001223 * hz * Math.sqrt(hz);

/** Lets `ring` die away like a bubble that sounds at its pitch. */
export function dampLikeBubble(ring: Ring): void {
  // bubbleDecay written out: a double returned from a call that is not inlined lands on the heap.
  const hz = ring.hz;
  ring.decay = 16 + 0.0399 * hz + 0.001223 * hz * Math.sqrt(hz);
}
