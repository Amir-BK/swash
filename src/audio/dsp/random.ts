/** Every 4096th part of the normal distribution. Picking one at random costs no arithmetic. */
const QUANTILES = new Float64Array(4096);
{
  const step = 1e-3;
  let x = -5;
  let area = 0;
  for (let i = 0; i < QUANTILES.length; i++) {
    const goal = (i + 0.5) / QUANTILES.length;
    for (; area < goal; x += step) area += step * 0.3989422804014327 * Math.exp(-0.5 * x * x);
    QUANTILES[i] = x;
  }
}

/** Small fast generator (xorshift32). Deterministic per seed, so offline renders are repeatable. */
export class Random {
  private s: number;

  constructor(seed: number) {
    // Scramble so that neighbouring seeds do not start out correlated.
    let h = (seed | 0) + 0x9e3779b9;
    h = Math.imul(h ^ (h >>> 16), 0x21f0aaad);
    h = Math.imul(h ^ (h >>> 15), 0x735a2d97);
    h ^= h >>> 15;
    this.s = h | 0 || 0x1234567;
  }

  /** Signed 32 bit integer, also good as a seed for an inlined noise loop. */
  int(): number {
    let s = this.s;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.s = s;
    return s;
  }

  /** 0..1 */
  next(): number { return (this.int() >>> 0) * 2.3283064365386963e-10; }
  /** -1..1 */
  bipolar(): number { return this.int() * 4.656612873077393e-10; }
  range(lo: number, hi: number): number { return lo + (hi - lo) * this.next(); }
  /** Multiplies by a random factor within +-amount, e.g. vary(0.1) is 0.9..1.1. */
  vary(amount: number): number { return 1 + amount * this.bipolar(); }
  /** Standard normal, reaches out to 3.7 sigma. */
  normal(): number { return QUANTILES[this.int() >>> 20]; }
  /** Exponentially distributed with mean 1. */
  exponential(): number { return -Math.log(1 - this.next() * 0.999999); }
}

/**
 * Mean-reverting random walk (Ornstein Uhlenbeck) with unit variance, one step per
 * control tick. Read `value` afterwards: a returned number would live on the heap.
 */
export class Wander {
  value = 0;
  private readonly keep: number;
  private readonly kick: number;

  constructor(tau: number, rate: number) {
    this.keep = Math.exp(-1 / (tau * rate));
    this.kick = Math.sqrt(1 - this.keep * this.keep);
  }

  step(rng: Random): void {
    this.value = this.value * this.keep + this.kick * rng.normal();
  }
}

/** Many random walks like `Wander`, `copies` times one per time constant, stepped in a single loop. */
export class WanderBank {
  readonly values: Float64Array;
  private readonly keep: Float64Array;
  private readonly kick: Float64Array;

  constructor(taus: readonly number[], copies: number, rate: number) {
    this.values = new Float64Array(taus.length * copies);
    this.keep = this.values.map((_, i) => Math.exp(-1 / (taus[i % taus.length] * rate)));
    this.kick = this.keep.map((k) => Math.sqrt(1 - k * k));
  }

  step(rng: Random): void {
    const { values, keep, kick } = this;
    // The generator of `Random`, kept in a local variable.
    let s = rng.int();
    for (let i = 0; i < values.length; i++) {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      values[i] = values[i] * keep[i] + kick[i] * QUANTILES[s >>> 20];
    }
  }
}
