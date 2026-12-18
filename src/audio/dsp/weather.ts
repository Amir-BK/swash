/**
 * Storm weather audio: broadband stereo rain sheet with fine droplet patter, muffled underwater rain,
 * and a pool of spatialized thunder voices (sharp near crack + multi-stage turbulent low-end roll).
 * Zero allocations in render().
 */
import { BLOCK, INT_TO_UNIT, clamp, flush, followCoef, lowpassCoef, noiseGain } from './math.ts';
import { Random, Wander } from './random.ts';
import { Spatializer, cuesFor, makeCues, type Cues, type Pose } from './spatial.ts';

const THUNDER_VOICES = 3;

class ThunderVoice {
  active = false;
  age = 0;
  duration = 5;
  energy = 0;
  distance = 800;
  x = 0; y = 0; z = 0;
  crackDecay = 0.999;
  crackLevel = 0;
  rumbleLp = 0;
  rumbleLp2 = 0;
  rumbleLp3 = 0;
  crackLp = 0;
  kRumble = 0.01;
  kCrack = 0.3;
  seed = 1;
  echoCount = 3;
  echo0 = 0.5; echo1 = 1.6; echo2 = 2.9;
  echoAmp0 = 0.7; echoAmp1 = 0.5; echoAmp2 = 0.32;
  readonly cues: Cues = makeCues();
  readonly space: Spatializer;
  readonly mono = new Float64Array(BLOCK);

  constructor(private readonly rate: number) {
    this.space = new Spatializer(rate);
  }

  start(pose: Pose, x: number, y: number, z: number, energy: number, distance: number, rng: Random): void {
    this.active = true;
    this.age = 0;
    this.x = x; this.y = y; this.z = z;
    this.energy = clamp(energy, 0.15, 1.5);
    this.distance = Math.max(150, distance);
    const far = clamp((this.distance - 200) / 1900, 0, 1);
    this.duration = 3.4 + 4.2 * far + rng.range(0, 1.4);
    this.crackLevel = far < 0.35 ? (1 - far / 0.35) * 0.95 : 0;
    this.crackDecay = Math.exp(-1 / ((0.032 + 0.055 * (1 - far)) * this.rate));
    // Distant thunder loses high frequencies and turns into a deep rolling boom.
    this.kRumble = lowpassCoef(68 + 115 * (1 - far), this.rate);
    this.kCrack = lowpassCoef(900 + 2400 * (1 - far), this.rate);
    this.rumbleLp = this.rumbleLp2 = this.rumbleLp3 = this.crackLp = 0;
    this.seed = rng.int() | 1;
    this.echo0 = rng.range(0.35, 0.75);
    this.echo1 = this.echo0 + rng.range(0.65, 1.35);
    this.echo2 = this.echo1 + rng.range(0.85, 1.75);
    this.echoAmp0 = rng.range(0.55, 0.95);
    this.echoAmp1 = rng.range(0.35, 0.7);
    this.echoAmp2 = rng.range(0.2, 0.45);
    this.aim(pose);
    this.space.snap();
  }

  private aim(pose: Pose): void {
    const dx = this.x - pose.x;
    const dy = this.y - pose.y;
    const dz = this.z - pose.z;
    const d = Math.max(Math.hypot(dx, dy, dz), 1);
    this.cues.x = dx / d; this.cues.y = dy / d; this.cues.z = dz / d;
    cuesFor(pose, this.cues);
    this.space.aim(this.cues);
  }

  render(pose: Pose, exposure: number, outL: Float64Array, outR: Float64Array): void {
    if (!this.active) return;
    this.aim(pose);
    const dt = 1 / this.rate;
    const { kRumble, kCrack } = this;
    const mono = this.mono;
    let { rumbleLp, rumbleLp2, rumbleLp3, crackLp, crackLevel, seed, age } = this;
    const dur = this.duration;
    const gain = this.energy * 0.42 * (0.28 + 0.72 * exposure);

    for (let n = 0; n < BLOCK; n++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      const white = INT_TO_UNIT * seed;
      rumbleLp += kRumble * (white - rumbleLp);
      rumbleLp2 += kRumble * 0.72 * (rumbleLp - rumbleLp2);
      rumbleLp3 += kRumble * 0.45 * (rumbleLp2 - rumbleLp3);
      crackLp += kCrack * (white - crackLp);

      // Primary boom + rolling cloud-echo swells.
      const attack = Math.min(1, age / 0.045);
      const tail = Math.exp(-age / (dur * 0.42));
      const d0 = age - this.echo0;
      const d1 = age - this.echo1;
      const d2 = age - this.echo2;
      const e0 = d0 > 0 ? this.echoAmp0 * Math.exp(-d0 * 1.45) * Math.min(1, d0 / 0.14) : 0;
      const e1 = d1 > 0 ? this.echoAmp1 * Math.exp(-d1 * 1.15) * Math.min(1, d1 / 0.22) : 0;
      const e2 = d2 > 0 ? this.echoAmp2 * Math.exp(-d2 * 0.9) * Math.min(1, d2 / 0.3) : 0;
      const mod = 0.72 + 0.28 * Math.sin(age * 5.7) * Math.cos(age * 2.3 + 0.9);
      const env = (attack * tail * 0.85 + e0 + e1 + e2) * mod;

      const rumble = (rumbleLp2 * 2.4 + rumbleLp3 * 4.8) * env;
      const crack = crackLp * crackLevel * 0.85;
      crackLevel *= this.crackDecay;
      mono[n] = (rumble + crack) * gain;
      age += dt;
    }

    this.age = age;
    this.rumbleLp = flush(rumbleLp);
    this.rumbleLp2 = flush(rumbleLp2);
    this.rumbleLp3 = flush(rumbleLp3);
    this.crackLp = flush(crackLp);
    this.crackLevel = flush(crackLevel);
    this.seed = seed;
    this.space.render(mono, outL, outR);
    if (age >= dur) this.active = false;
  }
}

export class WeatherAudio {
  gain = 1;
  /** Rain intensity 0..1. */
  rain = 0;
  private level = 0;
  private readonly rng: Random;
  private readonly rate: number;
  private readonly density: number;
  private readonly follow: number;
  private readonly kSheetL: number;
  private readonly kSheetR: number;
  private readonly kLow: number;
  private readonly kTick: number;
  private readonly kSub: number;
  private readonly swell: Wander;
  private readonly voices: ThunderVoice[];
  private nextVoice = 0;
  private sL = 0; private sR = 0;
  private hL = 0; private hR = 0;
  private tL = 0; private tR = 0;
  private subL = 0; private subR = 0;

  constructor(sampleRate: number, rng: Random) {
    this.rate = sampleRate;
    this.rng = rng;
    this.density = noiseGain(sampleRate);
    const blockRate = sampleRate / BLOCK;
    this.follow = followCoef(0.9, blockRate);
    this.swell = new Wander(2.8, blockRate);
    this.kSheetL = lowpassCoef(2200, sampleRate);
    this.kSheetR = lowpassCoef(2450, sampleRate);
    this.kLow = lowpassCoef(340, sampleRate);
    this.kTick = lowpassCoef(5800, sampleRate);
    this.kSub = lowpassCoef(480, sampleRate);
    this.voices = Array.from({ length: THUNDER_VOICES }, () => new ThunderVoice(sampleRate));
  }

  triggerThunder(pose: Pose, x: number, y: number, z: number, energy: number, distance: number): void {
    const v = this.voices[this.nextVoice++ % THUNDER_VOICES];
    v.start(pose, x, y, z, energy, distance, this.rng);
  }

  get activeVoices(): number {
    let n = 0;
    for (let i = 0; i < this.voices.length; i++) if (this.voices[i].active) n++;
    return n;
  }

  render(pose: Pose, submersion: number, outL: Float64Array, outR: Float64Array): void {
    const { rng } = this;
    this.level += (this.rain - this.level) * this.follow;
    const exposure = 1 - submersion;
    const rainAmt = this.level * this.gain;

    if (rainAmt > 0.001) {
      this.swell.step(rng);
      const pulse = clamp(1 + 0.22 * this.swell.value, 0.55, 1.45);
      const sheetGain = 0.022 * rainAmt * pulse * this.density * exposure;
      const tickChance = (95 * rainAmt) / this.rate;
      const tickGain = 0.018 * Math.sqrt(rainAmt) * exposure;
      const subGain = 0.012 * rainAmt * pulse * this.density * submersion;
      const { kSheetL, kSheetR, kLow, kTick, kSub } = this;
      let { sL, sR, hL, hR, tL, tR, subL, subR } = this;
      let seedL = rng.int() | 1;
      let seedR = rng.int() | 1;

      for (let n = 0; n < BLOCK; n++) {
        seedL = (Math.imul(seedL, 1664525) + 1013904223) | 0;
        seedR = (Math.imul(seedR, 1664525) + 1013904223) | 0;
        const nl = INT_TO_UNIT * seedL;
        const nr = INT_TO_UNIT * seedR;
        // Band-limited rain sheet hiss (brighter than wind, gentler below 340 Hz).
        sL += kSheetL * (nl - sL);
        sR += kSheetR * (nr - sR);
        hL += kLow * (sL - hL);
        hR += kLow * (sR - hR);
        const sheetL = (sL - hL) * 1.4;
        const sheetR = (sR - hR) * 1.4;

        // Fine random droplet patter.
        let pL = 0;
        let pR = 0;
        if (((seedL >>> 8) / 16777216) < tickChance) pL = nl * tickGain * 3.5;
        if (((seedR >>> 8) / 16777216) < tickChance) pR = nr * tickGain * 3.5;
        tL += kTick * (pL - tL);
        tR += kTick * (pR - tR);

        // Muffled rain patter on the surface when submerged.
        subL += kSub * (nl - subL);
        subR += kSub * (nr - subR);

        outL[n] += sheetL * sheetGain + (pL - tL * 0.45) + subL * subGain;
        outR[n] += sheetR * sheetGain + (pR - tR * 0.45) + subR * subGain;
      }
      this.sL = flush(sL); this.sR = flush(sR);
      this.hL = flush(hL); this.hR = flush(hR);
      this.tL = flush(tL); this.tR = flush(tR);
      this.subL = flush(subL); this.subR = flush(subR);
    }

    for (let i = 0; i < this.voices.length; i++) {
      this.voices[i].render(pose, exposure, outL, outR);
    }
  }
}
