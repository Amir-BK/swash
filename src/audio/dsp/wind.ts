/**
 * Wind at the ears: pressure noise of the turbulence around the head plus a soft
 * breath. The breeze blows in from the open sea (-Z), so it changes with heading.
 */
import { BLOCK, INT_TO_UNIT, clamp, flush, followCoef, lowpassCoef, noiseGain } from './math.ts';
import { Random, Wander } from './random.ts';
import type { Pose } from './spatial.ts';

/** Level at 1 m/s. Pressure grows with the square of the speed. */
const SCALE = 0.00052;

export class Wind {
  gain = 1;
  /** Mean speed in m/s. */
  speed = 3;
  private mean = 3;
  private readonly swell: Wander;
  private readonly gust: Wander;
  private readonly buffetL: Wander;
  private readonly buffetR: Wander;
  private readonly rng: Random;
  private readonly rate: number;
  private readonly density: number;
  private readonly follow: number;
  private readonly k1: number; private readonly k2: number;
  private l1 = 0; private l2 = 0; private r1 = 0; private r2 = 0;
  private bl1 = 0; private bl2 = 0; private br1 = 0; private br2 = 0;
  private lowL = 0; private lowR = 0; private highL = 0; private highR = 0;

  constructor(sampleRate: number, rng: Random) {
    const blockRate = sampleRate / BLOCK;
    this.rate = sampleRate;
    this.density = noiseGain(sampleRate);
    this.rng = rng;
    this.swell = new Wander(3.2, blockRate);
    this.gust = new Wander(0.6, blockRate);
    this.buffetL = new Wander(0.07, blockRate);
    this.buffetR = new Wander(0.07, blockRate);
    this.follow = followCoef(0.8, blockRate);
    this.k1 = lowpassCoef(55, sampleRate);
    this.k2 = lowpassCoef(170, sampleRate);
  }

  /** @param exposure 1 in the open air, 0 under water */
  render(pose: Pose, exposure: number, outL: Float64Array, outR: Float64Array): void {
    const { rng } = this;
    // It blows harder higher up, and flying or running makes its own wind.
    const speed = Math.sqrt(this.speed * this.speed + 0.36 * pose.speed * pose.speed) * (1 + 0.12 * Math.log1p(Math.max(0, pose.y - 2.5)));
    this.mean += (speed - this.mean) * this.follow;
    this.swell.step(rng);
    this.gust.step(rng);
    this.buffetL.step(rng);
    this.buffetR.step(rng);
    const base = this.mean * (1 + 0.26 * this.swell.value + 0.17 * this.gust.value);
    const left = Math.max(0, base * (1 + 0.12 * this.buffetL.value));
    const right = Math.max(0, base * (1 + 0.12 * this.buffetR.value));
    const level = SCALE * this.density * this.gain * exposure;

    // Facing the wind loads both ears, from the side the windward ear hisses and the other one rumbles.
    const front = -pose.forwardZ;
    const side = -pose.rightZ;
    const lowL = level * left * left * (0.78 + 0.2 * front - 0.06 * side);
    const lowR = level * right * right * (0.78 + 0.2 * front + 0.06 * side);
    const highL = level * left * left * clamp(0.55 + 0.2 * front - 0.42 * side, 0.08, 1.2);
    const highR = level * right * right * clamp(0.55 + 0.2 * front + 0.42 * side, 0.08, 1.2);

    const step = 1 / BLOCK;
    let { lowL: aL, lowR: aR, highL: hL, highR: hR } = this;
    const dAL = (lowL - aL) * step, dAR = (lowR - aR) * step;
    const dHL = (highL - hL) * step, dHR = (highR - hR) * step;
    // The breath climbs in pitch with the gust.
    const kL = lowpassCoef(clamp(130 * left, 240, 1500), this.rate);
    const kR = lowpassCoef(clamp(130 * right, 240, 1500), this.rate);
    const { k1, k2 } = this;
    // Fresh seeds per block, this cheap generator repeats itself faintly after 6 s.
    let seedL = rng.int(), seedR = rng.int(), seedC = rng.int();
    let { l1, l2, r1, r2, bl1, bl2, br1, br2 } = this;
    for (let n = 0; n < BLOCK; n++) {
      seedL = (Math.imul(seedL, 1664525) + 1013904223) | 0;
      seedR = (Math.imul(seedR, 1664525) + 1013904223) | 0;
      seedC = (Math.imul(seedC, 1664525) + 1013904223) | 0;
      const c = 0.6 * INT_TO_UNIT * seedC;
      const nl = INT_TO_UNIT * seedL;
      const nr = INT_TO_UNIT * seedR;
      l1 += k1 * (nl + c - l1); l2 += k2 * (l1 - l2);
      r1 += k1 * (nr + c - r1); r2 += k2 * (r1 - r2);
      bl1 += kL * (nl - bl1); bl2 += k2 * (bl1 - bl2);
      br1 += kR * (nr - br1); br2 += k2 * (br1 - br2);
      outL[n] += 5 * aL * l2 + hL * (bl1 - bl2);
      outR[n] += 5 * aR * r2 + hR * (br1 - br2);
      aL += dAL; aR += dAR; hL += dHL; hR += dHR;
    }
    this.lowL = lowL; this.lowR = lowR; this.highL = highL; this.highR = highR;
    this.l1 = flush(l1); this.l2 = flush(l2); this.r1 = flush(r1); this.r2 = flush(r2);
    this.bl1 = flush(bl1); this.bl2 = flush(bl2); this.br1 = flush(br1); this.br2 = flush(br2);
  }
}
