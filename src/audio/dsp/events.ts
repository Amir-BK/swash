/**
 * One-shot sounds: stones, steps, splashes, digging, diving. Each recipe layers
 * noise bursts and rings from the physics of the event (size, energy, moisture)
 * with fresh random detail every time, so no two steps are alike.
 */
import { EVENT, EVENT_KINDS, type SoundKind } from '../protocol.ts';
import { BLOCK, clamp, dbToGain, flush, lowpassCoef, mix, smoothstep } from './math.ts';
import type { Random } from './random.ts';
import { BurstPool } from './bursts.ts';
import { RingPool, bubbleDecay, bubbleHz } from './rings.ts';
import { Spatializer, cuesFor, makeCues, shadowGain, toneGain, type Cues, type Pose } from './spatial.ts';

const SLOTS = 10;
/** Level falls with 1/r beyond this distance in metres. */
const REFERENCE_DISTANCE = 1.5;
const SPEED_OF_SOUND = 343;

/**
 * Loudness per kind at energy 1, set so that typical events peak at their
 * target levels (docs/notes/audio.md). Physics sends a logarithmic loudness as
 * energy, so the level simply follows it.
 */
const TRIM: Record<SoundKind, number> = {
  'rock-water': 0.83, splash: 0.86, 'rock-sand': 0.79, 'rock-rock': 0.95,
  'step-dry': 0.47, 'step-wet': 0.86, 'step-water': 0.8, wade: 1.05,
  dig: 0.9, pour: 1.3, dive: 0.51, surface: 0.66, ball: 0.98,
  scoop: 0.85, gush: 0.75, slosh: 0.6,
  'sand-ball': 0.9, pail: 0.8, pat: 0.8, trickle: 0.7, thunder: 1.4,
};
/** Going under or coming up is heard at most this often, in seconds. */
const CROSSING_GAP = 0.5;
/** Splashing water and shearing sand radiate little above this corner. */
const SOFTEN_HZ = 8500;

class Slot {
  x = 0; y = 0; z = 0;
  /** Blocks left until the slot counts as free. */
  hold = 0;
  age = 0;
  readonly bus = new Float64Array(BLOCK);
  /** State of the softening lowpass. */
  soft = 0;
  readonly spatial: Spatializer;
  readonly cues: Cues = makeCues();
  constructor(sampleRate: number) { this.spatial = new Spatializer(sampleRate); }
}

export class EventField {
  gain = 1;
  /** 0 above water, 1 fully submerged. Bubbles then go to the water bus. */
  submersion = 0;
  readonly rings: RingPool;
  readonly waterRings: RingPool;
  readonly bursts: BurstPool;
  private readonly slots: Slot[];
  private readonly buses: Float64Array[];
  private readonly touched = new Uint8Array(SLOTS);
  private readonly cues: Cues = makeCues();
  private readonly rng: Random;
  private readonly rate: number;
  private readonly kSoft: number;

  /** Number of recent events and the level of the loudest, both fade within a tenth of a second. */
  private crowd = 0;
  private loudest = 0;
  private readonly calm: number;
  private untilLap = 0;
  private below = false;
  /** Seconds since a crossing was heard, and since the view jumped. */
  private sinceCrossing = 10;
  private sinceCut = 10;
  private seenJumps = 0;

  // State of the event that is being built.
  private slot = 0;
  private level = 0;
  private delay = 0;
  private wet = false;
  /** Share of the fine grains that is rendered, less in a crowd. */
  private detail = 1;

  constructor(sampleRate: number, rng: Random, waterRings: RingPool) {
    this.rate = sampleRate;
    this.rng = rng;
    this.kSoft = lowpassCoef(SOFTEN_HZ, sampleRate);
    this.calm = Math.exp(-BLOCK / (0.12 * sampleRate));
    this.rings = new RingPool(sampleRate, 288);
    this.waterRings = waterRings;
    this.bursts = new BurstPool(sampleRate, rng);
    this.slots = Array.from({ length: SLOTS }, () => new Slot(sampleRate));
    this.buses = this.slots.map((s) => s.bus);
  }

  trigger(data: Float32Array, at: number, pose: Pose): void {
    const kind = EVENT_KINDS[data[at + EVENT.kind] | 0];
    if (!kind) return;
    if (kind === 'dive' || kind === 'surface') {
      if (this.sinceCrossing < CROSSING_GAP) return;
      this.sinceCrossing = 0;
    }
    this.start(pose, kind, data[at + EVENT.x], data[at + EVENT.y], data[at + EVENT.z], data[at + EVENT.energy], data[at + EVENT.size], data[at + EVENT.wetness]);
  }

  /**
   * Going under and coming up are played as soon as the ears cross the surface.
   * An app that sends these events itself is welcome to, nothing is heard twice.
   */
  watch(pose: Pose, submersion: number): void {
    const since = this.sinceCrossing;
    this.sinceCrossing += BLOCK / this.rate;
    // A cut into or out of the water is silent. The submersion may lag a few frames behind it.
    this.sinceCut += BLOCK / this.rate;
    if (pose.jumps !== this.seenJumps) { this.seenJumps = pose.jumps; this.sinceCut = 0; }
    const below = submersion > (this.below ? 0.35 : 0.65);
    if (below === this.below) return;
    this.below = below;
    if (since < CROSSING_GAP || this.sinceCut < CROSSING_GAP) return;
    this.sinceCrossing = 0;
    // Waves washing over the head again and again are small matters.
    const energy = clamp(0.36 + 0.2 * pose.speed, 0, 1) * Math.min(1, 0.4 + 0.3 * since);
    this.start(pose, below ? 'dive' : 'surface', pose.x, pose.y, pose.z, energy, 0.4, 1);
  }

  /** Water laps at the ears of somebody floating. `afloat` is 1 with the head just above the surface. */
  lap(pose: Pose, afloat: number): void {
    this.untilLap -= BLOCK / this.rate;
    if (afloat < 0.3) { this.untilLap = Math.max(this.untilLap, 0.2); return; }
    if (this.untilLap > 0) return;
    const { rng } = this;
    this.untilLap = rng.range(0.3, 1.5);
    const side = rng.next() < 0.5 ? -0.3 : 0.3;
    const x = pose.x + side * pose.rightX + 0.15 * pose.forwardX;
    const z = pose.z + side * pose.rightZ + 0.15 * pose.forwardZ;
    if (!this.prepare(pose, x, pose.y - 0.15, z, afloat * rng.range(0.25, 0.7))) return;
    this.noise(0, 0.1, 0.035, 0.07, 480, 760, 0.8, 0.4, 0.004);
    this.noise(0.02, 0.04, 0.04, 0.06, 1500, 1900, 0.7, 0.5, 0.002);
    this.cloud(6, 0.03, 0.1, 0.0018, 0.008, 0.06, 2);
  }

  /** Places the next event. False if it would not be heard. */
  private prepare(pose: Pose, x: number, y: number, z: number, level: number): boolean {
    const dx = x - pose.x, dy = y - pose.y, dz = z - pose.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    this.delay = Math.min(0.25, d / SPEED_OF_SOUND);
    this.level = this.gain * level * attenuation(d);
    if (this.level < 1e-5) return false;
    // A tumbling pile of stones: skip what drowns anyway and spend less detail on the rest.
    if (this.crowd > 6 && this.level < 0.5 * this.loudest) return false;
    this.crowd++;
    this.loudest = Math.max(this.loudest, this.level);
    this.detail = 1 / (1 + 0.2 * (this.crowd - 1));
    const inverse = 1 / Math.max(d, 1e-3);
    const { cues } = this;
    cues.x = dx * inverse; cues.y = dy * inverse; cues.z = dz * inverse;
    cuesFor(pose, cues);
    cues.mid *= dbToGain(-0.04 * d);
    cues.high *= dbToGain(-0.14 * d);
    this.slot = this.claim(x, y, z);
    this.wet = this.submersion > 0.5;
    return true;
  }

  private start(pose: Pose, kind: SoundKind, x: number, y: number, z: number, force: number, size: number, wetness: number): void {
    const energy = clamp(force, 0, 1);
    if (!this.prepare(pose, x, y, z, TRIM[kind] * energy)) return;
    switch (kind) {
      case 'rock-water': this.rockWater(energy, size); break;
      case 'splash': this.splash(energy, size); break;
      case 'rock-sand': this.rockSand(energy, size, wetness); break;
      case 'rock-rock': this.rockRock(energy, size); break;
      case 'step-dry': this.stepDry(energy); break;
      case 'step-wet': this.stepWet(energy, wetness); break;
      case 'step-water': this.stepWater(energy); break;
      case 'wade': this.wade(energy); break;
      case 'dig': this.dig(wetness); break;
      case 'pour': this.pour(wetness); break;
      case 'dive': this.dive(energy); break;
      case 'surface': this.surface(energy); break;
      case 'ball': this.ball(energy, size, wetness); break;
      case 'scoop': this.scoop(energy); break;
      case 'gush': this.gush(energy, wetness); break;
      case 'slosh': this.slosh(energy); break;
      case 'sand-ball': this.sandBall(energy, size, wetness); break;
      case 'pail': this.pail(energy, size, wetness); break;
      case 'pat': this.pat(energy, wetness); break;
      case 'trickle': this.trickle(energy, size, wetness); break;
    }
  }

  /** A free slot, or the sounding one that is closest to the new position. */
  private claim(x: number, y: number, z: number): number {
    let best = 0;
    let nearest = Infinity;
    for (let i = 0; i < SLOTS; i++) {
      const s = this.slots[i];
      if (s.hold <= 0) {
        s.x = x; s.y = y; s.z = z;
        s.soft = 0;
        s.age = 0;
        s.hold = 2;
        return i;
      }
      const d = (s.x - x) ** 2 + (s.y - y) ** 2 + (s.z - z) ** 2;
      if (d < nearest) { nearest = d; best = i; }
    }
    this.slots[best].hold = Math.max(this.slots[best].hold, 2);
    return best;
  }

  /** Renders all layers: noise into `outL`/`outR`, rings into their pools. */
  render(pose: Pose, outL: Float64Array, outR: Float64Array): void {
    const { slots, touched, kSoft } = this;
    this.crowd *= this.calm;
    this.loudest *= this.calm;
    touched.fill(0);
    for (let i = 0; i < SLOTS; i++) if (slots[i].hold > 0) slots[i].bus.fill(0);
    this.bursts.render(this.buses, touched);
    for (let i = 0; i < SLOTS; i++) {
      const s = slots[i];
      // Two extra blocks let the delay line and the filters run empty.
      if (touched[i]) s.hold = 3;
      if (s.hold <= 0) continue;
      s.hold--;
      const dx = s.x - pose.x, dy = s.y - pose.y, dz = s.z - pose.z;
      const d = Math.max(0.05, Math.sqrt(dx * dx + dy * dy + dz * dz));
      const { cues } = s;
      cues.x = dx / d; cues.y = dy / d; cues.z = dz / d;
      cuesFor(pose, cues);
      cues.mid *= dbToGain(-0.04 * d);
      cues.high *= dbToGain(-0.14 * d);
      s.spatial.aim(cues);
      if (s.age++ === 0) s.spatial.snap();
      const bus = s.bus;
      let soft = s.soft;
      for (let n = 0; n < BLOCK; n++) { soft += kSoft * (bus[n] - soft); bus[n] = soft; }
      s.soft = flush(soft);
      s.spatial.render(bus, outL, outR);
    }
  }

  // --- Building blocks ----------------------------------------------------

  private noise(delay: number, level: number, attack: number, decay: number, from: number, to: number, q = 0.7, grain = 0, grainSeconds = 0.0008): void {
    const { rng } = this;
    this.bursts.spawn(this.slot, this.delay + delay, level * this.level * rng.vary(0.12), attack, decay * rng.vary(0.12), from * rng.vary(0.1), to * rng.vary(0.1), q, grain, grainSeconds);
  }

  /** Rings carry their direction from the start, they are short. `scatter` widens the image in seconds of ITD. */
  private ring(delay: number, hz: number, decay: number, amp: number, glide = 0, scatter = 0): void {
    const { cues, rng } = this;
    const tone = (this.level * amp * toneGain(cues.mid, cues.high, hz)) / Math.sqrt(1 + (hz / SOFTEN_HZ) ** 2);
    const pool = this.wet ? this.waterRings : this.rings;
    const { next } = pool;
    next.start = this.delay + delay;
    next.hz = hz;
    next.decay = decay;
    next.glide = glide;
    if (this.wet) {
      // Sound is four times faster in water, so the two ears hardly differ.
      const side = scatter ? rng.bipolar() * 0.3 : 0;
      next.gainL = tone * (1 - side);
      next.gainR = tone * (1 + side);
      next.itd = cues.itd * 0.23;
    } else {
      const itd = clamp(cues.itd + scatter * rng.bipolar(), -7e-4, 7e-4);
      const lean = scatter ? 1 + 600 * (cues.itd - itd) : 1;
      next.gainL = tone * lean * shadowGain(cues.shadowL, hz);
      next.gainR = (tone / Math.max(lean, 0.3)) * shadowGain(cues.shadowR, hz);
      next.itd = itd;
    }
    pool.spawn(true);
  }

  /** An air bubble of the given radius (m). Big ones swell in instead of clicking. */
  private bubble(delay: number, radius: number, amp: number, rise = 0.6): void {
    const hz = bubbleHz(radius);
    const decay = bubbleDecay(hz);
    this.ring(delay, hz, decay, amp, rise);
    if (hz < 900) this.ring(delay, hz, decay * 5 + 120, -amp, rise);
  }

  /** A cloud of small bubbles with exponentially fading density. */
  private cloud(count: number, from: number, spread: number, smallest: number, largest: number, amp: number, rise = 0.8): void {
    const { rng } = this;
    const n = Math.min(90, Math.round(count * this.detail * rng.range(0.8, 1.25)));
    for (let i = 0; i < n; i++) {
      const t = spread * rng.exponential();
      const radius = smallest * Math.pow(largest / smallest, rng.next() ** 1.6);
      this.bubble(from + t, radius, amp * Math.exp(0.6 * Math.min(rng.normal(), 1.6) - t / (2.5 * spread)) * Math.sqrt(radius / smallest) * 0.6, rise * rng.next());
    }
  }

  /** Falling drops: a tiny tick followed by the ring of the bubble it pulls under. */
  private droplets(count: number, from: number, spread: number, amp: number): void {
    const { rng } = this;
    const n = Math.min(70, Math.round(count * this.detail * rng.range(0.8, 1.25)));
    for (let i = 0; i < n; i++) {
      const t = from + spread * Math.sqrt(rng.next()) * rng.exponential() * 0.8;
      const hz = clamp(4200 * Math.exp(0.5 * rng.normal()), 1500, 11000);
      const a = amp * Math.exp(0.7 * Math.min(rng.normal(), 1.4) - (t - from) / (2 * spread));
      this.ring(t, hz, 2.2 * bubbleDecay(hz), a, rng.next() < 0.4 ? rng.range(1, 6) : 0, 1.5e-4);
      if (rng.next() < 0.5) this.ring(t, hz * rng.range(1.6, 2.2), 4500, a * 0.5, 0, 1.5e-4);
    }
  }

  // --- Recipes --------------------------------------------------------------

  private rockWater(energy: number, size: number): void {
    const d = clamp(size, 0.015, 1.3);
    const s = d / 0.15;
    const heavy = clamp(Math.sqrt(s), 0.35, 1.9);
    const loud = heavy ** 0.55;
    // The stone slaps the surface, pushes water aside and throws up a crown.
    this.noise(0, 0.44 * loud, 0.0016, 0.015 * heavy, 3400, 2300, 0.4);
    this.noise(0.001, 0.24 * loud, 0.003, 0.032 * heavy, 1050 / heavy ** 0.4, 680 / heavy ** 0.5, 0.5);
    this.noise(0.003, 0.4 * loud, 0.005 * heavy, 0.06 * heavy, 6800, 4800, 0.5, 0.6, 0.0009);
    this.noise(0.002, 0.1 * loud * heavy, 0.004, 0.045 * heavy, 260 / heavy, 170 / heavy, 0.6);
    this.noise(0.05 * heavy, 0.06 * loud, 0.05 * heavy, 0.15 * heavy, 6000, 5000, 0.45, 0.85, 0.0014);
    const close = this.cavity(energy, d, loud);
    this.cloud(10 + 26 * s * energy, close * 0.5, 0.11 * heavy, 0.0007, 0.0048, 0.034);
    this.droplets(8 + 34 * energy * heavy, 0.1 + 0.07 * heavy, 0.2 * heavy, 0.04);
  }

  /** The hole behind a sinking body closes after a time that grows with the root of its size and rings as one big bubble. */
  private cavity(energy: number, d: number, loud: number): number {
    const { rng } = this;
    const heavy = clamp(Math.sqrt(d / 0.15), 0.35, 1.9);
    const close = (0.05 + 0.075 * Math.sqrt(d / 0.15)) * rng.range(0.85, 1.2) * (0.75 + 0.35 * energy);
    const radius = clamp(0.1 * d, 0.0016, 0.026) * rng.range(0.85, 1.15);
    this.bubble(close, radius, 0.17 * loud, rng.range(1.2, 2.6));
    this.noise(close, 0.05 * loud, 0.008, 0.03 * heavy, 900 / heavy, 500 / heavy, 0.8);
    let t = close;
    for (let i = 0; i < 3; i++) {
      t += rng.range(0.035, 0.1) * heavy;
      this.bubble(t, radius * rng.range(0.35, 0.75), 0.09 * rng.range(0.5, 1) * loud, rng.range(1.5, 4.5));
    }
    return close;
  }

  /** A fast stone, a hand or a limb. Only a forceful one drags a cavity under. */
  private splash(energy: number, size: number): void {
    const plop = smoothstep(0.2, 0.55, energy);
    const heavy = clamp(Math.sqrt(size / 0.15), 0.5, 1.8);
    this.noise(0, 0.3, 0.002, 0.016 * heavy, 2700, 1900, 0.45);
    this.noise(0.002, 0.22 * heavy, 0.005, 0.035 * heavy, 900 / heavy ** 0.5, 620 / heavy ** 0.5, 0.5);
    this.noise(0.004, 0.36, 0.009, 0.06 * heavy, 6200, 4200, 0.5, 0.6);
    this.noise(0.04, 0.05, 0.04, 0.14, 6000, 5000, 0.5, 0.85, 0.0013);
    if (plop > 0) {
      this.cavity(energy, clamp(size, 0.015, 1.3), plop * heavy ** 0.4);
      this.noise(0.002, 0.14 * plop * heavy, 0.004, 0.045 * heavy, 260 / heavy, 170 / heavy, 0.6);
    }
    this.cloud(8 + 18 * energy, 0.02, 0.07, 0.0008, 0.0055, 0.05, 1.5);
    this.droplets(8 + 22 * energy * heavy, 0.07, 0.17, 0.04);
  }

  private rockSand(energy: number, size: number, wetness: number): void {
    const { rng } = this;
    const heavy = clamp(Math.sqrt(size / 0.2), 0.3, 2);
    const loud = heavy ** 0.8;
    const damp = clamp(wetness, 0, 1);
    // Mass coming to rest: a thump without pitch, deeper and longer for big stones.
    const thump = 104 / heavy ** 0.7;
    this.ring(0, thump, 52 / heavy ** 0.4, 0.32 * loud, -2.2);
    this.ring(0, thump * 2.05, 90, 0.2 * loud, -2.5);
    this.noise(0, mix(0.2, 0.28, damp) * loud, mix(0.004, 0.0016, damp), mix(0.018, 0.024, damp) * heavy ** 0.5, mix(330, 470, damp) / heavy ** 0.4, mix(210, 280, damp), 0.5);
    // Dry sand rubs and sprays, damp sand slaps and gives a short suck.
    this.noise(0.001, mix(0.15, 0.18, damp), mix(0.005, 0.0016, damp), mix(0.028, 0.014, damp) * heavy ** 0.3, mix(2600, 1600, damp), mix(1900, 1000, damp), 0.45, 0.6);
    if (damp < 0.7) this.noise(0.01, 0.055 * (1 - damp), 0.02, 0.07 * heavy ** 0.4, 3500, 4000, 0.6, 0.8, 0.0012);
    if (damp > 0.45) {
      this.noise(0.03, 0.06 * damp, 0.02, 0.04, 700, 420, 1.6, 0.5, 0.002);
      for (let i = 0; i < 3; i++) this.bubble(rng.range(0.03, 0.16), rng.range(0.0025, 0.007), 0.05 * damp * energy, rng.range(1, 4));
    }
  }

  private rockRock(energy: number, size: number): void {
    const { rng } = this;
    const d = clamp(size, 0.02, 1.2);
    // Granite rings high and dies fast because it rests on sand. Modes are stretched, never harmonic.
    const base = clamp(1700 * Math.pow(0.12 / d, 0.8), 360, 6800) * rng.vary(0.12);
    const heavy = clamp(Math.sqrt(d / 0.12), 0.45, 2.2);
    const loud = heavy ** 0.1;
    let ratio = 1;
    for (let i = 0; i < 9; i++) {
      const hz = base * ratio * rng.vary(0.03);
      if (hz < 15000) {
        // A hard, fast hit is short and excites the upper modes, a soft one only the lowest.
        const bright = Math.exp(-i * mix(0.7, 0.2, Math.sqrt(energy)));
        this.ring(0.0001 * i, hz, 85 + 0.05 * hz, 0.34 * loud * bright * rng.range(0.55, 1.2));
      }
      ratio *= rng.range(1.22, 1.46);
    }
    this.ring(0, base * 0.42, 190, 0.16 * loud * heavy ** 0.5);
    this.noise(0, 0.26 * Math.sqrt(energy) * loud, 0.0001, 0.0018, 5200, 4600, 0.45);
    this.noise(0, 0.09 * heavy, 0.0008, 0.009, 700 / heavy, 420 / heavy, 0.6);
    // Grit between the faces.
    this.noise(0.004, 0.05, 0.006, 0.022, 4600, 3400, 0.55, 0.95, 0.0016);
  }

  private stepDry(energy: number): void {
    const { rng } = this;
    const push = rng.range(0.06, 0.095);
    for (let i = 0; i < 2; i++) {
      const at = i * push;
      const k = i === 0 ? 1 : rng.range(0.55, 0.95);
      this.noise(at, 0.13 * k, 0.005, 0.02, 380, 260, 0.55);
      this.ring(at + 0.003, rng.range(130, 175), 80, 0.035 * k, -1.5);
      // Grains shearing against each other.
      this.noise(at + 0.003, 0.092 * k, 0.009, 0.028, i ? 2200 : 1300, i ? 2700 : 1700, 0.45, 0.65, 0.0012);
      this.noise(at + 0.006, 0.05 * k, 0.014, 0.035, 4200, 4500, 0.55, 0.8, 0.0013);
    }
    this.noise(push + 0.05, 0.016 * (0.5 + energy), 0.04, 0.07, 3800, 4600, 0.5, 0.9, 0.0018);
  }

  private stepWet(energy: number, wetness: number): void {
    const { rng } = this;
    const push = rng.range(0.048, 0.07);
    for (let i = 0; i < 2; i++) {
      const at = i * push;
      const k = i === 0 ? rng.range(0.75, 1) : 1;
      this.noise(at, 0.07 * k, 0.0025, 0.014, 430, 320, 0.6);
      this.noise(at + 0.001, 0.2 * k, 0.003, 0.017, 1500, 1150, 0.55, 0.4, 0.001);
      this.noise(at + 0.002, 0.085 * k, 0.003, 0.015, 4300, 3400, 0.5, 0.6);
      this.ring(at, rng.range(120, 160), 95, 0.028 * k, -2);
    }
    if (wetness > 0.35) {
      // The foot pulls free: a thin film closes behind it.
      const lift = push + rng.range(0.1, 0.17);
      this.noise(lift, 0.04 * wetness, 0.03, 0.028, 750, 1350, 2, 0.5, 0.0024);
      const n = 2 + Math.round(3 * rng.next() * wetness);
      for (let i = 0; i < n; i++) this.bubble(lift + rng.range(-0.02, 0.07), rng.range(0.0014, 0.0042), 0.035 * wetness * (0.5 + energy), rng.range(3, 9));
    }
  }

  private stepWater(energy: number): void {
    const { rng } = this;
    this.noise(0, 0.22, 0.0028, 0.02, 950, 680, 0.5);
    this.noise(0.002, 0.12, 0.006, 0.028, 560, 430, 0.7);
    this.noise(0.005, 0.15, 0.01, 0.045, 4200, 3000, 0.5, 0.6);
    this.noise(0.05, 0.03, 0.04, 0.1, 5200, 4300, 0.5, 0.85, 0.0013);
    // Second contact when the foot rolls over.
    const roll = rng.range(0.07, 0.12);
    this.noise(roll, 0.09, 0.01, 0.03, 1000, 800, 0.6, 0.5);
    this.cloud(9 + 10 * energy, 0.02, 0.09, 0.0011, 0.0062, 0.07, 2);
    this.droplets(6 + 12 * energy, 0.08, 0.16, 0.026);
  }

  private wade(energy: number): void {
    const { rng } = this;
    // Leg pushing through: slow swell of water with gurgles in its wake.
    this.noise(0, 0.16, 0.05, 0.1, 620, 950, 0.6, 0.35, 0.004);
    this.noise(0.015, 0.1, 0.06, 0.09, 1300, 1700, 0.6, 0.45, 0.002);
    this.noise(0.04, 0.022, 0.07, 0.1, 3400, 3900, 0.6, 0.75, 0.0014);
    const pull = rng.range(0.2, 0.28);
    this.noise(pull, 0.09, 0.045, 0.07, 950, 600, 0.8, 0.4, 0.003);
    this.cloud(14 + 16 * energy, 0.05, 0.12, 0.0016, 0.0085, 0.1, 1.6);
    this.droplets(4 + 9 * energy, 0.14, 0.2, 0.016);
  }

  private dig(wetness: number): void {
    const { rng } = this;
    const damp = clamp(wetness, 0, 1);
    const stroke = rng.range(0.045, 0.07);
    // The hand cuts in and scoops. Dry sand hisses, wet sand is dense and dark.
    this.noise(0, mix(0.045, 0.13, damp), 0.005, 0.024, mix(300, 380, damp), mix(220, 260, damp), 0.6);
    this.noise(0.004, mix(0.16, 0.06, damp), 0.4 * stroke, 0.055, mix(3800, 3200, damp), mix(4600, 2800, damp), 0.6, 0.7, 0.0011);
    this.noise(0.006, mix(0.05, 0.14, damp), 0.6 * stroke, 0.06, mix(1700, 950, damp), mix(2200, 1350, damp), 0.55, mix(0.75, 0.55, damp), mix(0.0013, 0.0022, damp));
    if (damp < 0.6) this.noise(rng.range(0.14, 0.2), 0.03 * (1 - damp), 0.045, 0.1, 4600, 5200, 0.6, 0.9, 0.002);
    else {
      this.noise(rng.range(0.12, 0.17), 0.06 * damp, 0.018, 0.04, 520, 880, 1.8, 0.5, 0.003);
      for (let i = 0; i < 3; i++) this.bubble(rng.range(0.1, 0.24), rng.range(0.0018, 0.005), 0.045 * damp, rng.range(2, 7));
    }
  }

  private pour(wetness: number): void {
    const { rng } = this;
    const damp = clamp(wetness, 0, 1);
    if (damp < 0.75) {
      const dry = 1 - damp;
      this.noise(0, 0.1, 0.06, 0.16, 5600, 6400, 0.55, 0.75, 0.0012);
      this.noise(0, 0.045 * (0.4 + dry), 0.05, 0.14, 1900, 2300, 0.5, 0.6, 0.0016);
      const grains = Math.round(60 * dry * this.detail);
      for (let i = 0; i < grains; i++) {
        const hz = rng.range(3400, 9000);
        this.ring(0.03 + 0.2 * rng.exponential(), hz, 4600, 0.034 * Math.exp(0.6 * rng.normal()), 0, 1e-4);
      }
    }
    // Clumps landing.
    const clumps = Math.round(1 + 5 * damp + rng.next() * 2);
    for (let i = 0; i < clumps; i++) {
      const at = rng.range(0.02, 0.4);
      const k = rng.range(0.4, 1);
      this.noise(at, mix(0.03, 0.13, damp) * k, 0.0025, 0.015, mix(420, 520, damp), 320, 0.5);
      if (damp > 0.4) this.noise(at, 0.085 * damp * k, 0.002, 0.012, 1900, 1400, 0.5, 0.5);
    }
  }

  /**
   * A ball of sand comes down and falls apart: a soft, dull thud without ring, then the crumbs settling.
   * Damp sand slaps and drops in clumps, dry sand hisses as its grains run off.
   */
  private sandBall(energy: number, size: number, wetness: number): void {
    const { rng } = this;
    const heavy = clamp(Math.sqrt(size / 0.15), 0.5, 1.6);
    const damp = clamp(wetness, 0, 1);
    this.ring(0, 150 / heavy ** 0.6, 75, 0.2 * heavy, -2.6);
    this.noise(0, mix(0.15, 0.24, damp) * heavy, 0.002, mix(0.03, 0.02, damp) * heavy ** 0.4, mix(360, 520, damp), 240, 0.5);
    if (damp > 0.3) this.noise(0.001, 0.13 * damp, 0.0012, 0.012, 1500, 900, 0.5, 0.5);
    const clumps = Math.round(2 + 4 * damp + rng.next() * 2);
    for (let i = 0; i < clumps; i++) {
      const k = rng.range(0.3, 0.8) * Math.sqrt(energy);
      this.noise(0.03 + 0.3 * rng.next() * rng.next(), mix(0.035, 0.1, damp) * k, 0.002, 0.012, mix(620, 480, damp), 360, 0.5);
    }
    if (damp < 0.6) {
      const dry = 1 - damp / 0.6;
      this.noise(0.01, 0.07 * dry, 0.03, 0.22, 4200, 5200, 0.55, 0.8, 0.0012);
      const grains = Math.round(30 * dry * this.detail);
      for (let i = 0; i < grains; i++) this.ring(0.02 + 0.25 * rng.exponential(), rng.range(3200, 8000), 4200, 0.03 * Math.exp(0.5 * rng.normal()), 0, 1e-4);
    }
  }

  /**
   * A palm pats sand firm: a short, flat slap with a dull thud under it and no ring of its own. Damp sand
   * gives a fuller, darker clap; dry sand mostly shears and hisses a little.
   */
  private pat(energy: number, wetness: number): void {
    const { rng } = this;
    const damp = clamp(wetness, 0, 1);
    const k = 0.6 + 0.4 * Math.sqrt(energy);
    this.ring(0, rng.range(105, 135), 90, 0.11 * k, -2.2);
    this.noise(0, mix(0.1, 0.2, damp) * k, 0.003, mix(0.018, 0.011, damp), mix(520, 760, damp), 300, 0.5);
    this.noise(0.0008, mix(0.05, 0.13, damp) * k, 0.0025, 0.009, mix(1500, 1250, damp), 900, 0.55, 0.35, 0.0012);
    // Grains shifting under the palm.
    this.noise(0.003, mix(0.06, 0.02, damp) * k, 0.006, 0.03, 3600, 4400, 0.55, 0.8, 0.0012);
    if (damp > 0.5) this.noise(rng.range(0.012, 0.02), 0.035 * damp * k, 0.004, 0.018, 900, 600, 0.6, 0.5, 0.002);
  }

  /**
   * One piece of dry sand running from a hand: a soft hiss with a few clicking grains and the dull patter
   * of the stream landing. The pieces come about 15 a second and are long and soft enough at both ends
   * to merge into one stream. `size` is the height of the fall, m.
   */
  private trickle(energy: number, size: number, wetness: number): void {
    const { rng } = this;
    const dry = 1 - clamp(wetness / 0.3, 0, 1);
    const fall = clamp(Math.sqrt(size / 0.5), 0.3, 1.6);
    const k = Math.sqrt(clamp(energy, 0, 1));
    this.noise(0, 0.05 * k * (0.5 + 0.5 * dry), 0.04, 0.075, 4800 * rng.vary(0.1), 6200, 0.5, 0.7, 0.0011);
    this.noise(0.01, 0.03 * k * fall, 0.045, 0.07, 1500, 1900, 0.5, 0.6, 0.0016);
    this.noise(0.005, 0.025 * k * fall, 0.05, 0.08, 380, 420, 0.5, 0.5, 0.003);
    const grains = Math.round(6 * k * dry * this.detail);
    for (let i = 0; i < grains; i++) this.ring(0.12 * rng.next(), rng.range(3600, 8500), 4800, 0.02 * Math.exp(0.5 * rng.normal()), 0, 1e-4);
  }

  private dive(energy: number): void {
    const { rng } = this;
    const air = !this.wet;
    if (air) {
      this.noise(0, 0.36, 0.002, 0.026, 2300, 1400, 0.45);
      this.noise(0.004, 0.26, 0.012, 0.075, 5200, 3400, 0.5, 0.6);
    }
    this.noise(0, 0.42, 0.006, 0.09, 620, 260, 0.5);
    this.ring(0, 74, 15, 0.26, -0.7);
    this.ring(0, 74, 130, -0.26, -0.7);
    // The plume of air dragged along is heard from inside, so it always goes to the water bus.
    this.wet = true;
    for (let i = 0; i < 5; i++) this.bubble(0.05 + 0.12 * i * rng.range(0.6, 1.3), rng.range(0.006, 0.015), 0.14 * Math.exp(-0.3 * i), rng.range(0.6, 2));
    this.cloud(46 + 34 * energy, 0.03, 0.34, 0.0013, 0.0092, 0.075, 1.4);
  }

  private surface(energy: number): void {
    const { rng } = this;
    this.wet = false;
    // Breaking through, then water running off hair and ears.
    this.noise(0, 0.24, 0.012, 0.07, 620, 1500, 0.5, 0.3, 0.003);
    this.noise(0.006, 0.24, 0.02, 0.11, 2500, 3600, 0.5, 0.5);
    this.noise(0.04, 0.06, 0.06, 0.28, 4800, 5600, 0.55, 0.8, 0.0015);
    this.noise(0.12, 0.035, 0.12, 0.45, 2000, 2700, 0.5, 0.8, 0.003);
    this.bubble(0.015, rng.range(0.007, 0.011), 0.16, 5);
    this.cloud(16 + 16 * energy, 0.03, 0.2, 0.0012, 0.006, 0.06, 2.5);
    this.droplets(38 + 24 * energy, 0.12, 0.55, 0.034);
    this.droplets(10, 0.7, 0.7, 0.02);
  }

  private ball(energy: number, size: number, wetness: number): void {
    const { rng } = this;
    // Thin skin around air: a few low, quickly damped modes plus the slap of the vinyl.
    const base = 150 * Math.pow(0.4 / clamp(size, 0.1, 1), 0.85) * rng.vary(0.04);
    const ratios = BALL_MODES;
    for (let i = 0; i < ratios.length; i++) {
      const hz = base * ratios[i] * rng.vary(0.02);
      this.ring(0, hz, 26 + 0.07 * hz, 0.42 * Math.exp(-i * mix(0.6, 0.3, energy)) * rng.range(0.7, 1.1), -0.25);
    }
    this.noise(0, 0.16, 0.0008, 0.006, 1200, 850, 0.6);
    if (wetness > 0.85) {
      this.noise(0.003, 0.12, 0.006, 0.04, 2600, 1800, 0.5, 0.5);
      this.droplets(8, 0.06, 0.12, 0.025);
    }
  }

  /** The toy pail set down or knocked over: a soft thump into the sand, and the short hollow knock of thin plastic. */
  private pail(energy: number, size: number, wetness: number): void {
    const { rng } = this;
    const damp = clamp(wetness, 0, 1);
    this.ring(0, 120 * rng.vary(0.05), 60, 0.22, -2);
    this.noise(0, mix(0.14, 0.2, damp), 0.002, 0.02, mix(420, 520, damp), 260, 0.5);
    // Thin walls around air: a few close modes, quickly damped by the sand and the hand that set it down.
    const base = 330 * Math.pow(0.24 / clamp(size, 0.1, 0.6), 0.7) * rng.vary(0.04);
    for (let i = 0; i < PAIL_MODES.length; i++) {
      const hz = base * PAIL_MODES[i] * rng.vary(0.02);
      this.ring(0.001, hz, 55 + 0.09 * hz, 0.16 * Math.exp(-0.7 * i) * rng.range(0.7, 1.1) * (0.5 + 0.5 * energy));
    }
    this.noise(0.001, 0.08, 0.0008, 0.008, 2400, 1700, 0.6);
    if (damp > 0.5) this.droplets(3 + 4 * energy, 0.02, 0.15, 0.015 * damp);
  }

  /** The bucket goes under or fills: a hollow slap, water rushing in, big bubbles gulping out of it. */
  private scoop(energy: number): void {
    const { rng } = this;
    this.noise(0, 0.16 * energy, 0.003, 0.03, 900, 600, 0.5);
    this.noise(0.01, 0.1, 0.04, 0.22, 750, 1100, 0.6, 0.4, 0.003);
    this.noise(0.02, 0.04, 0.05, 0.2, 3000, 3600, 0.6, 0.7, 0.0015);
    const glugs = Math.round(2 + 3 * rng.next());
    for (let i = 0; i < glugs; i++) this.bubble(0.04 + 0.26 * rng.next(), rng.range(0.008, 0.016), 0.12 * rng.range(0.6, 1), rng.range(1, 4));
    this.cloud(6 + 10 * energy, 0.03, 0.15, 0.0015, 0.006, 0.05, 1.5);
  }

  /**
   * One short piece of a poured stream where it lands; they follow each other closely enough to sound as one.
   * Into water it rushes and bubbles, on sand it hisses softly, wet sand and puddles add a patter.
   */
  private gush(energy: number, wetness: number): void {
    const { rng } = this;
    const into = smoothstep(0.75, 0.95, wetness);
    const damp = clamp(wetness, 0, 1);
    const piece = rng.range(0.08, 0.12);
    this.noise(0, mix(0.09, 0.14, into), 0.03, piece, mix(1500, 700, into), mix(1900, 950, into), 0.5, 0.45, 0.0025);
    this.noise(0.005, mix(0.07, 0.05, into), 0.025, piece, mix(4200, 3200, into), mix(5200, 3800, into), 0.55, 0.75, 0.0012);
    if (into > 0) {
      this.cloud((6 + 14 * energy) * into, 0, piece, 0.001, 0.0065, 0.07 * into, 1.2);
      this.droplets(3 + 6 * energy, 0.01, piece, 0.02 * into);
    }
    if (into < 1) {
      this.noise(0, 0.05 * (1 - damp) * (1 - into), 0.01, piece, 6000, 7200, 0.6, 0.9, 0.0009);
      this.droplets((2 + 5 * energy) * damp * (1 - into), 0, piece, 0.018);
    }
  }

  /** Water swinging in the bucket, and what spills over the rim. */
  private slosh(energy: number): void {
    const { rng } = this;
    this.noise(0, 0.1, 0.05, 0.16, 480, 820, 0.7, 0.4, 0.004);
    this.noise(0.03, 0.04, 0.05, 0.12, 1700, 2300, 0.6, 0.6, 0.002);
    for (let i = 0; i < 2; i++) this.bubble(0.03 + 0.12 * rng.next(), rng.range(0.004, 0.009), 0.06, rng.range(1, 3));
    this.droplets(3 + 8 * energy, 0.08, 0.2, 0.02);
  }
}

const BALL_MODES = [1, 1.83, 2.61, 3.77, 5.2, 7.1] as const;
const PAIL_MODES = [1, 1.47, 2.09, 2.88] as const;

/** Flat inside the reference distance, 1/r beyond, faded out between 80 and 120 m. */
function attenuation(d: number): number {
  const near = REFERENCE_DISTANCE / Math.max(REFERENCE_DISTANCE, d);
  return near * clamp((120 - d) / 40, 0, 1);
}
