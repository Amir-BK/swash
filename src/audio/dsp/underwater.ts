/**
 * What changes when the ears go under: the world above is muffled and collapses
 * towards the middle, the body hums, water rushes past while swimming and
 * bubbles climb past the ears.
 */
import { BLOCK, INT_TO_UNIT, TAU, clamp, flush, followCoef, lowpassCoef, mix, noiseGain, smoothstep } from './math.ts';
import { Random, Wander } from './random.ts';
import { RingPool, bubbleDecay, bubbleHz } from './rings.ts';
import type { Pose } from './spatial.ts';

/** Corner of the muffling filter with the ears fully under. */
const DEEP_HZ = 690;
const OPEN_HZ = 17000;
/** Level of the world above when fully under. */
const DEEP_GAIN = 0.39;
const DEEP_WIDTH = 0.2;
/** Sounds that arise under water pass the same filter but keep their level. */
const INSIDE = 1 / DEEP_GAIN;
/** Bubbles close to the ear are brighter than the surf, but their onsets must not tick. */
const BUBBLE_HZ = 2600;

export class Underwater {
  gain = 1;
  target = 0;
  /** Smoothed submersion 0..1. */
  depth = 0;
  readonly rings: RingPool;
  private depth1 = 0;
  private readonly rng: Random;
  private readonly rate: number;
  private readonly density: number;
  private readonly follow: number;
  private g = 4;
  private level = 1;
  private width = 1;
  private blend = 0;
  private bl1 = 0; private bl2 = 0; private br1 = 0; private br2 = 0;
  private readonly kBubble: number;
  private ml1 = 0; private ml2 = 0; private sl1 = 0; private sl2 = 0;
  private h1 = 0; private h2 = 0; private h3 = 0; private h4 = 0; private f1 = 0; private f2 = 0; private fs1 = 0; private fs2 = 0;
  private hum = 0; private flow = 0;
  private readonly drift: Wander;
  private readonly breath: Wander;
  private readonly eddy: Wander;
  private stroke = 0;
  private wait = 1;
  private left = 0;
  private radius = 0.004;
  private side = 0;

  constructor(sampleRate: number, rng: Random) {
    const blockRate = sampleRate / BLOCK;
    this.rate = sampleRate;
    this.density = noiseGain(sampleRate);
    this.rng = rng;
    this.rings = new RingPool(sampleRate, 160);
    this.follow = followCoef(0.018, blockRate);
    this.kBubble = lowpassCoef(BUBBLE_HZ, sampleRate);
    this.drift = new Wander(2.5, blockRate);
    this.breath = new Wander(1.1, blockRate);
    this.eddy = new Wander(0.12, blockRate);
  }

  update(): void {
    this.depth1 += (this.target - this.depth1) * this.follow;
    this.depth += (this.depth1 - this.depth) * this.follow;
    if (this.depth < 1e-5 && this.target === 0) this.depth = this.depth1 = 0;
  }

  /** Muffles the bus in place, then adds the sounds that only exist under water. */
  render(pose: Pose, left: Float64Array, right: Float64Array): void {
    const { depth } = this;
    if (depth === 0 && this.blend === 0 && !this.rings.count) {
      this.ml1 = this.ml2 = this.sl1 = this.sl2 = 0;
      return;
    }
    // Hum and flow pass the same filter as everything else, so nothing bright survives down here.
    this.water(pose, left, right, depth);
    this.muffle(left, right, depth);
    this.streams(pose, depth);
    if (this.rings.render()) {
      const l = this.rings.left, r = this.rings.right;
      const k = this.kBubble;
      let { bl1, bl2, br1, br2 } = this;
      for (let n = 0; n < BLOCK; n++) {
        bl1 += k * (l[n] - bl1); bl2 += k * (bl1 - bl2);
        br1 += k * (r[n] - br1); br2 += k * (br1 - br2);
        left[n] += bl2;
        right[n] += br2;
      }
      this.bl1 = flush(bl1); this.bl2 = flush(bl2); this.br1 = flush(br1); this.br2 = flush(br2);
    }
  }

  private muffle(left: Float64Array, right: Float64Array, depth: number): void {
    const s = smoothstep(0, 1, depth);
    const hz = OPEN_HZ * Math.pow(DEEP_HZ / OPEN_HZ, s);
    const gEnd = Math.tan((Math.PI * Math.min(hz, this.rate * 0.4)) / this.rate);
    const levelEnd = mix(1, DEEP_GAIN, s);
    const widthEnd = mix(1, DEEP_WIDTH, s);
    // Fade to the untouched signal close to the surface, the filter is never quite neutral.
    const blendEnd = smoothstep(0, 0.12, depth);
    const step = 1 / BLOCK;
    let { g, level, width, blend, ml1, ml2, sl1, sl2 } = this;
    const dG = (gEnd - g) * step, dLevel = (levelEnd - level) * step;
    const dWidth = (widthEnd - width) * step, dBlend = (blendEnd - blend) * step;
    const k = 1.3;
    for (let n = 0; n < BLOCK; n++) {
      const a1 = 1 / (1 + g * (g + k));
      const a2 = g * a1;
      const a3 = g * a2;
      const l = left[n], r = right[n];
      const m = 0.5 * (l + r), s0 = 0.5 * (l - r);
      let v3 = m - ml2;
      let v1 = a1 * ml1 + a2 * v3;
      const vm = ml2 + a2 * ml1 + a3 * v3;
      ml1 = 2 * v1 - ml1; ml2 = 2 * vm - ml2;
      v3 = s0 - sl2;
      v1 = a1 * sl1 + a2 * v3;
      const vs = sl2 + a2 * sl1 + a3 * v3;
      sl1 = 2 * v1 - sl1; sl2 = 2 * vs - sl2;
      left[n] = l + blend * (level * (vm + width * vs) - l);
      right[n] = r + blend * (level * (vm - width * vs) - r);
      g += dG; level += dLevel; width += dWidth; blend += dBlend;
    }
    this.g = gEnd; this.level = levelEnd; this.width = widthEnd; this.blend = blendEnd;
    this.ml1 = flush(ml1); this.ml2 = flush(ml2); this.sl1 = flush(sl1); this.sl2 = flush(sl2);
  }

  private water(pose: Pose, left: Float64Array, right: Float64Array, depth: number): void {
    const { rng, rate } = this;
    const under = smoothstep(0.35, 1, depth) * this.gain * this.density;
    // Two broad resonances of chest and skull, drifting a little.
    this.drift.step(rng);
    this.breath.step(rng);
    this.eddy.step(rng);
    const drift = 1 + 0.05 * this.drift.value;
    const breath = 1 + 0.3 * this.breath.value;
    const gA = Math.tan((Math.PI * 112 * drift) / rate);
    const gB = Math.tan((Math.PI * 231 * drift) / rate);
    const kA = 1 / 3.2, kB = 1 / 4;
    const aA1 = 1 / (1 + gA * (gA + kA)), aB1 = 1 / (1 + gB * (gB + kB));
    const humEnd = 0.018 * INSIDE * under * Math.max(0.2, breath);

    // Strokes: the faster the swimmer, the stronger and quicker the pulses.
    const speed = Math.min(pose.speed, 4);
    this.stroke = (this.stroke + ((1.5 + 0.7 * speed) * BLOCK) / rate) % 1;
    const pulse = Math.pow(0.5 + 0.5 * Math.sin(TAU * this.stroke), 1.4);
    const flowEnd = 0.19 * INSIDE * under * Math.pow(speed, 0.8) * (0.1 + 1.05 * pulse) * Math.max(0.2, 1 + 0.25 * this.eddy.value);
    const gF = Math.tan((Math.PI * clamp(230 + 190 * speed * pulse, 200, 900)) / rate);
    const kF = 1.5;
    const aF1 = 1 / (1 + gF * (gF + kF));

    const step = 1 / BLOCK;
    let seed = rng.int(), seedSide = rng.int();
    let { h1, h2, h3, h4, f1, f2, fs1, fs2, hum, flow } = this;
    const dHum = (humEnd - hum) * step, dFlow = (flowEnd - flow) * step;
    for (let n = 0; n < BLOCK; n++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      seedSide = (Math.imul(seedSide, 1664525) + 1013904223) | 0;
      const x = seed * INT_TO_UNIT;
      const y = seedSide * INT_TO_UNIT;
      const e = x * hum + 0.12 * depth * (left[n] + right[n]);
      let v3 = e - h2;
      let v1 = aA1 * (h1 + gA * v3);
      let v2 = h2 + gA * v1;
      h1 = 2 * v1 - h1; h2 = 2 * v2 - h2;
      let out = kA * v1 * 1.5;
      v3 = e - h4;
      v1 = aB1 * (h3 + gB * v3);
      v2 = h4 + gB * v1;
      h3 = 2 * v1 - h3; h4 = 2 * v2 - h4;
      out += kB * v1;
      v3 = x * flow - f2;
      v1 = aF1 * (f1 + gF * v3);
      v2 = f2 + gF * v1;
      f1 = 2 * v1 - f1; f2 = 2 * v2 - f2;
      out += kF * v1;
      v3 = y * flow - fs2;
      v1 = aF1 * (fs1 + gF * v3);
      v2 = fs2 + gF * v1;
      fs1 = 2 * v1 - fs1; fs2 = 2 * v2 - fs2;
      const wide = 0.25 * kF * v1;
      left[n] += out + wide;
      right[n] += out - wide;
      hum += dHum; flow += dFlow;
    }
    this.h1 = flush(h1); this.h2 = flush(h2); this.h3 = flush(h3); this.h4 = flush(h4);
    this.f1 = flush(f1); this.f2 = flush(f2); this.fs1 = flush(fs1); this.fs2 = flush(fs2);
    this.hum = humEnd; this.flow = flowEnd;
  }

  /** Short strings of bubbles that rise past one side of the head. */
  private streams(pose: Pose, depth: number): void {
    const { rng } = this;
    this.wait -= BLOCK / this.rate;
    if (this.wait > 0) return;
    if (depth < 0.3) { this.wait = 0.2; this.left = 0; return; }
    if (this.left <= 0) {
      this.left = 2 + Math.round(5 * rng.next() ** 1.5);
      this.radius = rng.range(0.0024, 0.0075);
      this.side = rng.bipolar();
    }
    const radius = clamp(this.radius * rng.vary(0.28), 0.0012, 0.011);
    const hz = bubbleHz(radius);
    const amp = 0.02 * this.gain * depth * Math.sqrt(radius / 0.004) * rng.range(0.4, 1.2) * (1 + 0.5 * Math.min(pose.speed, 2));
    const pan = 0.35 * clamp(this.side + 0.2 * rng.bipolar(), -1, 1);
    const decay = 1.3 * bubbleDecay(hz);
    const ring = this.rings.next;
    ring.start = (rng.next() * BLOCK) / this.rate;
    ring.hz = hz;
    ring.itd = 1.4e-4 * pan;
    ring.glide = rng.range(1, 3.5);
    ring.decay = decay;
    ring.gainL = amp * (1 - pan);
    ring.gainR = amp * (1 + pan);
    this.rings.spawn(false);
    // The same ring upside down and shorter: together they swell in without a corner.
    ring.decay = decay * 5 + 120;
    ring.gainL = -ring.gainL;
    ring.gainR = -ring.gainR;
    this.rings.spawn(false);
    this.left--;
    this.wait = this.left > 0 ? rng.range(0.035, 0.11) : 0.5 + (4.5 / (1 + 3 * pose.speed)) * rng.exponential();
  }
}
