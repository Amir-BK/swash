/**
 * The life of a place around the ears: a campfire, the insects and frogs of a tropical night, the birds of the day.
 * All synthesised, no samples, as the rest of the sound. Only where the frame asks for it: an open beach (fauna 0,
 * no fire) stays as it was.
 *
 *   fire     a hushed roar of the flames, crackles of bursting wood cells (short clicks, many small, few large),
 *            now and then a pop and a hiss; placed at the fire, louder up close.
 *   night    crickets in six directions all round, each chirping in its own rhythm (pulses of a sine near 4.5 kHz),
 *            a tree cricket's steady trill, tree frogs peeping now and then, over a soft chorus from far away.
 *   day      doves cooing low and slow, small birds twittering, one call at a time from somewhere in the wood.
 *
 * The animals stand in world directions around the visitor, not at places: as on an island in a wood, they are
 * everywhere; out on the water (shore distance negative) they fall back.
 */
import { BLOCK, TAU, clamp, flush, followCoef, lowpassCoef, noiseGain, smoothstep } from './math.ts';
import { Random, Wander } from './random.ts';
import { Spatializer, cuesFor, makeCues, type Cues, type Pose } from './spatial.ts';

/** Overall level of the animals, and of the fire at 1 m. */
const FAUNA_LEVEL = 0.03;
const FIRE_LEVEL = 0.12;

/** A source in a fixed direction around the head, `distance` metres off. */
class Voice {
  readonly cues: Cues = makeCues();
  readonly space: Spatializer;
  readonly mono = new Float64Array(BLOCK);
  azimuth: number;
  elevation: number;
  constructor(rate: number, azimuth: number, elevation = 0.05) {
    this.space = new Spatializer(rate);
    this.azimuth = azimuth;
    this.elevation = elevation;
  }

  aimAt(pose: Pose): void {
    const c = Math.cos(this.elevation);
    this.cues.x = c * Math.cos(this.azimuth);
    this.cues.y = Math.sin(this.elevation);
    this.cues.z = c * Math.sin(this.azimuth);
    cuesFor(pose, this.cues);
    this.space.aim(this.cues);
  }

  /** Spatialises `mono` and adds it to the ears. */
  out(outL: Float64Array, outR: Float64Array): void {
    this.space.render(this.mono, outL, outR);
    this.mono.fill(0);
  }
}

/** A field cricket: chirps of three or four pulses of a pure tone, with a rest between chirps. */
class Cricket {
  private phase = 0;
  private clock: number;
  private readonly pitch: number;
  private readonly pulses: number;
  private readonly period: number;
  private readonly level: number;
  private readonly rate: number;
  constructor(rate: number, rng: Random) {
    this.rate = rate;
    this.pitch = rng.range(3900, 5100);
    this.pulses = rng.next() < 0.5 ? 3 : 4;
    this.period = rng.range(0.42, 0.85);
    this.level = rng.range(0.4, 1);
    this.clock = rng.next() * this.period;
  }

  render(into: Float64Array, gain: number, rng: Random): void {
    const step = 1 / this.rate;
    const w = (TAU * this.pitch) / this.rate;
    const g = gain * this.level;
    for (let n = 0; n < BLOCK; n++) {
      this.clock += step;
      if (this.clock >= this.period) this.clock -= this.period * rng.range(0.96, 1.04);
      // Pulses of 17 ms, 32 ms apart, each a raised cosine.
      const k = this.clock / 0.032;
      const i = Math.floor(k);
      const f = (k - i) * (0.032 / 0.017);
      const env = i < this.pulses && f < 1 ? 0.5 - 0.5 * Math.cos(TAU * f) : 0;
      this.phase += w * (1 + 0.004 * env);
      if (this.phase > TAU) this.phase -= TAU;
      into[n] += g * env * Math.sin(this.phase);
    }
  }
}

/** A tree cricket: a steady trill, a tone near 2.8 kHz switched on and off fifty times a second, swelling slowly. */
class Trill {
  private phase = 0;
  private am = 0;
  private readonly swell: Wander;
  private readonly rate: number;
  private readonly pitch: number;
  constructor(rate: number, pitch: number, blockRate: number) {
    this.rate = rate;
    this.pitch = pitch;
    this.swell = new Wander(4, blockRate);
  }

  render(into: Float64Array, gain: number, rng: Random): void {
    this.swell.step(rng);
    const g = gain * clamp(0.6 + 0.35 * this.swell.value, 0.1, 1.2);
    const w = (TAU * this.pitch) / this.rate;
    const wa = (TAU * 48) / this.rate;
    for (let n = 0; n < BLOCK; n++) {
      this.phase += w; if (this.phase > TAU) this.phase -= TAU;
      this.am += wa; if (this.am > TAU) this.am -= TAU;
      const pulse = Math.max(0, Math.sin(this.am));
      into[n] += g * pulse * pulse * Math.sin(this.phase);
    }
  }
}

/**
 * One call at a time: a frog's peeps by night, a dove's coo or a small bird's twitter by day. Notes are glides of a
 * tone with a soft envelope; between calls it rests for some seconds and then calls from another direction.
 */
class Caller {
  readonly voice: Voice;
  private notes: { start: number; length: number; from: number; to: number; level: number; harmonic: number }[] = [];
  private time = 0;
  private rest: number;
  private phase = 0;
  private distance = 20;
  private readonly rate: number;
  private readonly kind: 'frog' | 'dove' | 'bird';
  constructor(rate: number, kind: 'frog' | 'dove' | 'bird', rng: Random) {
    this.rate = rate;
    this.kind = kind;
    this.voice = new Voice(rate, 0);
    this.rest = rng.range(0.5, 6);
  }

  /** `gain` 0 lets the current call finish and starts no new one. */
  render(pose: Pose, gain: number, rng: Random): boolean {
    const step = BLOCK / this.rate;
    if (!this.notes.length) {
      this.rest -= step;
      if (this.rest > 0 || gain <= 0.001) return false;
      this.compose(rng);
      this.voice.azimuth = rng.range(0, TAU);
      this.voice.elevation = this.kind === 'frog' ? 0.02 : rng.range(0.1, 0.45);
      this.voice.space.snap();
    }
    this.voice.aimAt(pose);
    const level = (gain * (this.kind === 'frog' ? 6 : 11)) / Math.max(this.distance, 3);
    const mono = this.voice.mono;
    const dt = 1 / this.rate;
    let alive = false;
    for (let n = 0; n < BLOCK; n++) {
      const t = this.time + n * dt;
      let x = 0;
      for (const note of this.notes) {
        const u = (t - note.start) / note.length;
        if (u < 0 || u >= 1) continue;
        alive = true;
        const env = Math.sin(Math.PI * Math.min(1, u * 4)) * (u < 0.25 ? 1 : 1 - (u - 0.25) / 0.75) ** 0.7;
        const f = note.from + (note.to - note.from) * u;
        this.phase += (TAU * f) / this.rate;
        x += note.level * env * (Math.sin(this.phase) + note.harmonic * Math.sin(2 * this.phase));
        break;
      }
      mono[n] = x * level;
    }
    this.time += step;
    const end = this.notes.length ? this.notes[this.notes.length - 1].start + this.notes[this.notes.length - 1].length : 0;
    if (this.time > end) {
      this.notes = [];
      this.time = 0;
      this.rest = this.kind === 'dove' ? rng.range(6, 16) : this.kind === 'bird' ? rng.range(2.5, 9) : rng.range(1.5, 7);
    }
    return alive || this.notes.length > 0;
  }

  private compose(rng: Random): void {
    const notes = this.notes;
    if (this.kind === 'dove') {
      // A soft, low "hoo, hoo-hoo-ooo", falling a little at the end.
      this.distance = rng.range(14, 35);
      const base = rng.range(430, 560);
      let t = 0;
      const pattern = [0.35, 0.2, 0.2, 0.55];
      pattern.forEach((length, i) => {
        notes.push({ start: t, length, from: base * (i === 3 ? 1.06 : 1), to: base * (i === 3 ? 0.9 : 0.98), level: 1, harmonic: 0.12 });
        t += length + (i === 0 ? 0.32 : 0.08);
      });
    } else if (this.kind === 'bird') {
      // A small bird: a run of quick notes, each a fast glide up or down.
      this.distance = rng.range(9, 30);
      const count = 4 + Math.floor(rng.next() * 6);
      const high = rng.range(3200, 5600);
      let t = 0;
      for (let i = 0; i < count; i++) {
        const length = rng.range(0.035, 0.09);
        const up = rng.next() < 0.5;
        const f = high * rng.range(0.85, 1.1);
        notes.push({ start: t, length, from: up ? f * 0.75 : f * 1.15, to: up ? f * 1.1 : f * 0.8, level: rng.range(0.4, 0.8), harmonic: 0.05 });
        t += length + rng.range(0.04, 0.11);
      }
    } else {
      // A tree frog: a bout of short rising peeps.
      this.distance = rng.range(10, 30);
      const count = 2 + Math.floor(rng.next() * 5);
      const f = rng.range(2000, 2700);
      let t = 0;
      for (let i = 0; i < count; i++) {
        notes.push({ start: t, length: 0.1, from: f * 0.82, to: f, level: 0.7, harmonic: 0.25 });
        t += rng.range(0.25, 0.4);
      }
    }
  }
}

/** The campfire: roar, crackles, pops and hisses, mono, placed at the fire. */
class Fire {
  readonly voice: Voice;
  private roar1 = 0; private roar2 = 0;
  private crack = 0; private crackLp = 0;
  private hiss = 0; private hissLp = 0;
  private pop = 0; private popPhase = 0; private popPitch = 300;
  private seed: number;
  private readonly breath: Wander;
  private readonly kRoar1: number;
  private readonly kRoar2: number;
  private readonly kCrack: number;
  private readonly kHiss: number;
  private readonly density: number;
  private readonly rate: number;
  constructor(rate: number, rng: Random) {
    this.rate = rate;
    this.voice = new Voice(rate, 0);
    this.seed = rng.int();
    this.breath = new Wander(1.2, rate / BLOCK);
    this.kRoar1 = lowpassCoef(120, rate);
    this.kRoar2 = lowpassCoef(420, rate);
    this.kCrack = lowpassCoef(1800, rate);
    this.kHiss = lowpassCoef(5000, rate);
    this.density = noiseGain(rate);
  }

  render(pose: Pose, x: number, y: number, z: number, strength: number, rng: Random): void {
    const dx = x - pose.x, dy = y - pose.y, dz = z - pose.z;
    const d = Math.max(Math.sqrt(dx * dx + dy * dy + dz * dz), 0.6);
    const v = this.voice;
    v.cues.x = dx / d; v.cues.y = dy / d; v.cues.z = dz / d;
    cuesFor(pose, v.cues);
    v.space.aim(v.cues);
    this.breath.step(rng);
    const level = (FIRE_LEVEL * strength) / d;
    const roar = level * 0.55 * clamp(1 + 0.35 * this.breath.value, 0.3, 1.8) * this.density;
    // Crackles: a few dozen a second at full fire, their sizes spread wide; pops and hisses now and then.
    const perSample = (18 * strength) / this.rate;
    const popChance = (0.35 * strength * BLOCK) / this.rate;
    if (rng.next() < popChance) { this.pop = level * rng.range(0.4, 1); this.popPitch = rng.range(180, 420); }
    if (rng.next() < popChance * 0.5) this.hiss = level * rng.range(0.1, 0.25);
    const crackDecay = Math.exp(-1 / (0.0016 * this.rate));
    const popDecay = Math.exp(-1 / (0.012 * this.rate));
    const hissDecay = Math.exp(-1 / (0.5 * this.rate));
    let { roar1, roar2, crack, crackLp, hiss, hissLp, pop, popPhase, seed } = this;
    const { kRoar1, kRoar2, kCrack, kHiss } = this;
    const mono = v.mono;
    const wPop = (TAU * this.popPitch) / this.rate;
    for (let n = 0; n < BLOCK; n++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      const white = seed * 4.656612873077393e-10;
      roar1 += kRoar1 * (white - roar1);
      roar2 += kRoar2 * (white - roar2);
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      if ((seed >>> 0) / 4294967296 < perSample) {
        const u = rng.next();
        crack += level * 2.2 * u * u * u * (rng.next() < 0.5 ? 1 : -1);
      }
      crack *= crackDecay;
      // A click rings briefly in the wood: bright, with the lowest part taken out.
      crackLp += kCrack * (crack * white - crackLp);
      const click = crack * white - crackLp;
      popPhase += wPop;
      pop *= popDecay;
      hiss *= hissDecay;
      hissLp += kHiss * (white - hissLp);
      mono[n] = roar * (3.2 * roar1 + 0.8 * roar2) + click + pop * Math.sin(popPhase) * 1.5 + hiss * (white - hissLp);
    }
    this.roar1 = flush(roar1); this.roar2 = flush(roar2); this.crack = flush(crack); this.crackLp = flush(crackLp);
    this.hiss = flush(hiss); this.hissLp = flush(hissLp); this.pop = flush(pop); this.popPhase = popPhase % TAU; this.seed = seed;
  }
}

export class Nature {
  gain = 1;
  daylight = 1;
  fauna = 0;
  fireX = 0; fireY = 0; fireZ = 0; fire = 0;
  /** Metres to the waterline, positive inland: out on the water the wood falls back. */
  shore = 10;
  private readonly rng: Random;
  private readonly crickets: { voice: Voice; cricket: Cricket }[] = [];
  private readonly trills: { voice: Voice; trill: Trill }[] = [];
  private readonly callers: Caller[];
  private readonly fireSound: Fire;
  private readonly follow: number;
  private night = 0;
  private day = 0;
  private near = 0;
  private bedL = 0; private bedR = 0; private bed2L = 0; private bed2R = 0;
  private readonly kBed: number;
  private readonly bedSwell: Wander;
  private readonly density: number;

  constructor(rate: number, rng: Random) {
    this.rng = rng;
    const blockRate = rate / BLOCK;
    for (let i = 0; i < 6; i++) this.crickets.push({ voice: new Voice(rate, (i / 6) * TAU + rng.range(-0.3, 0.3), 0.02), cricket: new Cricket(rate, rng) });
    for (const [a, f] of [[0.7, 2750], [3.9, 2950]]) this.trills.push({ voice: new Voice(rate, a, 0.15), trill: new Trill(rate, f, blockRate) });
    this.callers = [new Caller(rate, 'frog', rng), new Caller(rate, 'frog', rng), new Caller(rate, 'dove', rng), new Caller(rate, 'bird', rng), new Caller(rate, 'bird', rng)];
    this.fireSound = new Fire(rate, rng);
    this.follow = followCoef(1.5, blockRate);
    this.kBed = lowpassCoef(5200, rate);
    this.bedSwell = new Wander(6, blockRate);
    this.density = noiseGain(rate);
  }

  /** @param exposure 1 in the open air, 0 under water */
  render(pose: Pose, exposure: number, outL: Float64Array, outR: Float64Array): void {
    const { rng } = this;
    const k = this.follow;
    // The wood is loudest at the back of the beach and fades over the water.
    const near = smoothstep(-45, 4, this.shore);
    this.near += (near - this.near) * k;
    const life = this.fauna * this.gain * exposure * (0.25 + 0.75 * this.near);
    this.night += (smoothstep(0.55, 0.1, this.daylight) - this.night) * k;
    this.day += (smoothstep(0.25, 0.8, this.daylight) - this.day) * k;
    const night = life * this.night;
    const day = life * this.day;

    if (night > 1e-4) {
      for (const c of this.crickets) {
        c.voice.aimAt(pose);
        c.cricket.render(c.voice.mono, FAUNA_LEVEL * 0.55 * night, rng);
        c.voice.out(outL, outR);
      }
      for (const t of this.trills) {
        t.voice.aimAt(pose);
        t.trill.render(t.voice.mono, FAUNA_LEVEL * 0.22 * night, rng);
        t.voice.out(outL, outR);
      }
      // The chorus of the whole island, far off: a hiss around 4 to 5 kHz that breathes slowly.
      this.bedSwell.step(rng);
      const g = FAUNA_LEVEL * 0.35 * night * clamp(1 + 0.3 * this.bedSwell.value, 0.4, 1.6) * this.density;
      let { bedL, bedR, bed2L, bed2R } = this;
      const kb = this.kBed;
      let s1 = rng.int(), s2 = rng.int();
      for (let n = 0; n < BLOCK; n++) {
        s1 = (Math.imul(s1, 1664525) + 1013904223) | 0;
        s2 = (Math.imul(s2, 1664525) + 1013904223) | 0;
        const a = s1 * 4.656612873077393e-10, b = s2 * 4.656612873077393e-10;
        bedL += kb * (a - bedL); bed2L += kb * (bedL - bed2L);
        bedR += kb * (b - bedR); bed2R += kb * (bedR - bed2R);
        // A band: the lowpassed noise minus its own smoother copy.
        outL[n] += g * (bedL - bed2L) * 2.5;
        outR[n] += g * (bedR - bed2R) * 2.5;
      }
      this.bedL = flush(bedL); this.bedR = flush(bedR); this.bed2L = flush(bed2L); this.bed2R = flush(bed2R);
    }
    const callers = this.callers;
    for (const c of callers) {
      const gain = c === callers[0] || c === callers[1] ? night : day * (c === callers[2] ? 1 : 0.7);
      if (c.render(pose, FAUNA_LEVEL * gain, rng)) c.voice.out(outL, outR);
    }
    if (this.fire > 1e-3) {
      this.fireSound.render(pose, this.fireX, this.fireY, this.fireZ, this.fire * this.gain * exposure, rng);
      this.fireSound.voice.out(outL, outR);
    }
  }
}
