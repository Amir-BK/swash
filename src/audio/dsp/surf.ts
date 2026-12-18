/**
 * Breaking waves, sheet flow and foam for eight world-fixed directions.
 *
 * Each sector is noise in six bands. The band gains follow the energies of
 * breaking, swash, foam and the distant surf, each with its own spectrum, and
 * wander on several time scales at once. On top of that come individually
 * rendered bubbles: the closer the water, the more of its energy is made of
 * separate grains instead of noise.
 */
import { FRAME, SECTOR_COUNT, SECTOR_STRIDE } from '../protocol.ts';
import { BLOCK, INT_TO_UNIT, clamp, dbToGain, flush, followCoef, lowpassCoef, noiseGain, smoothstep } from './math.ts';
import { Random, Wander, WanderBank } from './random.ts';
import { Spatializer, cuesFor, makeCues, shadowGain, toneGain, type Cues, type Pose } from './spatial.ts';
import { RingPool, dampLikeBubble } from './rings.ts';

/**
 * What src/sim/SurfSense.ts delivers for a strong wave at the waterline, per
 * feature. The synth works with values around 1, see docs/notes/audio.md.
 */
const INPUT = { breaking: 3.6, swash: 3.6, foam: 6.5 };
/**
 * Surf all around an island adds up to a steady roar that hides the single wave.
 * Bores further away than this many metres count less and less.
 */
const CLOSE = 4;
/** Values far above 1 are bent down, heavy seas get only a little louder. */
const HEADROOM = 5;
/**
 * Exponent by which the difference between wave and pause is stretched around a
 * slow mean. The steady far field hides part of it; the target is 12 dB
 * between the quiet and the loud tenth.
 */
const CONTRAST = 1.5;
const CONTRAST_SECONDS = 14;
const SETTLE_SECONDS = 0.6;
/** Furthest excursion that is still stretched, natural log of the energy. */
const SWING = 1.4;

const BANDS = 6;
/** Two filter states for each of the eleven lowpasses in `noise`. */
const STATES = 22;
/** Upper corner of each band in Hz, 12 dB per octave. */
const CORNERS = [105, 320, 900, 2400, 6000, 10000];

/**
 * Power per band at unit energy. The shapes are least squares fits to the
 * target spectra (docs/notes/audio.md): BREAKING to the loudest quarter seconds, BED to
 * the far dune, SWASH and FOAM share the quiet moments between two waves.
 */
const BREAKING = [0.44, 0.56, 0.36, 0.085, 0.0044, 0.0008];
/** Loud surf is darker. Exponent of the energy per band, the target slopes. */
const BREAKING_SLOPE = [1.22, 1.2, 1.04, 0.86, 0.76, 0.72];
const SWASH = [0.006, 0.018, 0.04, 0.042, 0.004, 0.001];
const FOAM = [0, 0, 0.0007, 0.006, 0.0012, 0.0005];
/** How much more than the low end each band loses behind sand and dune. */
const SCREENING = [0.9, 1, 1, 1.5, 1.8, 1.9];
const BED = [0.00004, 0.00055, 0.00073, 0.00019, 0.000007, 0.0000015];

/** Random gain per band in dB: slow swell of the texture and fast roughness. */
const WANDER_DB = [2.6, 2.5, 2.3, 2.2, 2.2, 2.2];
const WANDER_TAU = [0.6, 0.5, 0.36, 0.25, 0.17, 0.12];
const ROUGH_DB = [0, 1, 1.5, 2, 2.4, 2.6];
const ROUGH_TAU = [0.05, 0.04, 0.022, 0.013, 0.008, 0.006];
/** Random walks of one sector: two per band, then these four. Droplets and pops come in gusts, not evenly. */
const GUST = 2 * BANDS, FAR = GUST + 1, CLUSTER = GUST + 2, CLUSTER_SLOW = GUST + 3, WALKS = GUST + 4;
const WALK_TAU = [...WANDER_TAU, ...ROUGH_TAU, 0.9, 3.5, 0.1, 0.6];
/** The whole beach breathes together a little, dB. */
const COMMON_DB = 1.5;

/** Power of the separately rendered bubbles at unit energy close by. */
const FOAM_GRAINS = 0.00007;
const BREAKING_GRAINS = 0.0009;
const TRICKLE_GRAINS = 0.00018;
const SPRAY_GRAINS = 0.000008;
/**
 * Peak that a single grain at 4 kHz can approach, lower ones a little more, higher ones less. The
 * random sizes have a long tail, and one lone tick far above the rest reads as a
 * digital click, not as water.
 */
const GRAIN_CEILING = 0.045;

/** Within this many metres water is heard as separate bubbles, beyond it blurs into noise. */
const GRAIN_REACH = 7;
const nearness = (metres: number): number => 1 / (1 + (metres / GRAIN_REACH) ** 2) ** 2;

/**
 * The sensor only reports how far away the bores are. Foam and sheet flow reach
 * up to the waterline, which is never further away than the shore itself.
 */
const FOAM_MARGIN = 1.2;

/** Kinds of separate grains: popping foam, gurgling bore, running trickle, thrown drops. */
const POP = 0, GURGLE = 1, TRICKLE = 2, SPRAY = 3, KINDS = 4;

/** Height of the ear above the water it hears, only used to tilt directions of close sources. */
const EAR_HEIGHT = 1.5;

class Sector {
  readonly index: number;
  readonly azimuth: number;
  /** Weight of the distant surf in this direction, strongest out at sea (-Z). */
  readonly seaward: number;
  /** Smoothed amplitudes (square roots of the energies). */
  breaking = 0; swash = 0; foam = 0; distance = 20;
  /** Distance of foam and sheet flow in metres. */
  reach = 20;
  private breaking1 = 0; private swash1 = 0; private foam1 = 0;
  private slowBreaking = 0;
  /** Peak of the recent run-up, decays while the water drains. */
  private drained = 0;
  /** Backwash running off: high after a run-up while nothing new arrives. */
  trickle = 0;
  /** How much the breaking has just risen. */
  rise = 0;
  surgeEnvelope = 0; surgeTarget = 0; surgeBand = 2; surgeAttack = 0.02; surgeRelease = 0.01;
  /** Offset of the bore from the middle of the sector in radians. */
  lean = 0;
  x = 0; z = 0;

  targetBreaking = 0; targetSwash = 0; targetFoam = 0; targetDistance = 20;

  readonly gains = new Float64Array(BANDS);
  readonly states = new Float64Array(STATES);
  readonly spatial: Spatializer;
  readonly cues: Cues = makeCues();
  /** What is left to wait for the next grain of each kind, as a multiple of the mean interval. */
  readonly until = new Float64Array(KINDS).fill(1);

  constructor(index: number, sampleRate: number) {
    this.index = index;
    this.azimuth = (index * Math.PI) / 4;
    this.seaward = 0.5 - 0.5 * Math.sin(this.azimuth);
    this.spatial = new Spatializer(sampleRate);
  }

  /**
   * Features arrive a few frames late and unevenly. Two cascaded followers turn
   * the steps into a curve without corners, quicker on the way up than down.
   */
  follow(up: number, down: number, slow: number, drain: number): void {
    const b = this.targetBreaking;
    this.breaking1 += (b - this.breaking1) * (b > this.breaking1 ? up : down);
    this.breaking += (this.breaking1 - this.breaking) * (this.breaking1 > this.breaking ? up : down);
    const s = this.targetSwash;
    this.swash1 += (s - this.swash1) * (s > this.swash1 ? up : down);
    this.swash += (this.swash1 - this.swash) * (this.swash1 > this.swash ? up : down);
    this.foam1 += (this.targetFoam - this.foam1) * down;
    this.foam += (this.foam1 - this.foam) * down;
    this.distance += (this.targetDistance - this.distance) * down;
    this.slowBreaking += (this.breaking - this.slowBreaking) * slow;
    this.rise = Math.max(0, this.breaking - this.slowBreaking);
    this.drained = this.swash > this.drained ? this.swash : this.drained + (this.swash - this.drained) * drain;
    this.trickle = clamp(this.drained - 0.75 * this.swash - 0.6 * this.breaking, 0, 1);
  }
}

export class Surf {
  readonly bubbles: RingPool;
  seaState = 0.4;
  shoreDistance = 10;
  gainSurf = 1; gainFoam = 1; gainBed = 1;
  private readonly sectors: Sector[];
  private readonly swing: Wander;
  private readonly walks: WanderBank;
  private readonly rng: Random;
  private readonly rate: number;
  private readonly blockRate: number;
  private readonly density: number;
  private readonly mono = new Float64Array(BLOCK);
  private readonly target = new Float64Array(BANDS);
  private readonly grainCues: Cues = makeCues();
  /** Per kind of grain: how many per second, and the level of a single one. */
  private readonly rates = new Float64Array(KINDS);
  private readonly levels = new Float64Array(KINDS);
  // Shared by all sectors during one block.
  private common = 0;
  private bed = 0;
  /** Gain of what comes from the shore, below 1 behind the dune. */
  private inland = 1;
  /** Natural log of the factor that makes waves stand out and pauses quieter. */
  private lift = 0;
  private readonly corners: Float64Array;
  private readonly up: number; private readonly down: number; private readonly slow: number; private readonly drain: number;
  private readonly shoreFollow: number;
  private shore = 10;
  /** Slow mean of the log energy of all bores, and for how many seconds it has been watched from here. */
  private mean = 0;
  private known = 0;
  private seenJumps = -1;

  constructor(sampleRate: number, rng: Random) {
    this.rate = sampleRate;
    this.blockRate = sampleRate / BLOCK;
    this.density = noiseGain(sampleRate);
    this.rng = rng;
    this.bubbles = new RingPool(sampleRate, 320);
    this.sectors = Array.from({ length: SECTOR_COUNT }, (_, i) => new Sector(i, sampleRate));
    this.swing = new Wander(0.75, this.blockRate);
    this.walks = new WanderBank(WALK_TAU, SECTOR_COUNT, this.blockRate);
    this.up = followCoef(0.042, this.blockRate);
    this.down = followCoef(0.12, this.blockRate);
    this.slow = followCoef(0.9, this.blockRate);
    this.drain = followCoef(2.2, this.blockRate);
    this.shoreFollow = followCoef(0.4, this.blockRate);
    this.corners = Float64Array.from(CORNERS, (hz) => lowpassCoef(hz, sampleRate));
  }

  setFrame(data: Float32Array, at: number): void {
    // The sensor only knows horizontal distances. From high above everything is further away.
    const height = Math.max(0, data[at + FRAME.y] - 2.5) ** 2;
    this.seaState = data[at + FRAME.seaState];
    this.shoreDistance = data[at + FRAME.shoreDistance];
    for (let i = 0; i < SECTOR_COUNT; i++) {
      const s = this.sectors[i];
      const from = at + FRAME.sectors + i * SECTOR_STRIDE;
      // Amplitudes are smoother to follow than energies and match how loudness is heard.
      const flat = data[from + 3] ** 2;
      const distance = Math.sqrt(flat + height);
      const b = ((data[from] / INPUT.breaking) * (20 + flat)) / (20 + flat + height) / (1 + (distance / CLOSE) ** 2);
      const w = data[from + 1] / INPUT.swash / (1 + height / 12);
      const f = data[from + 2] / INPUT.foam / (1 + height / 8);
      s.targetBreaking = Math.sqrt(b / (1 + b / HEADROOM));
      s.targetSwash = Math.sqrt(w / (1 + w / HEADROOM));
      s.targetFoam = Math.sqrt(f / (1 + f / HEADROOM));
      s.targetDistance = distance;
    }
  }

  /** One control tick per block, then audio. Noise goes to `outL`/`outR`, grains into `bubbles`. */
  render(pose: Pose, outL: Float64Array, outR: Float64Array): void {
    this.shore += (this.shoreDistance - this.shore) * this.shoreFollow;
    // Soft sand and the dune crest swallow sound on the way inland, far more than distance alone.
    const ashore = Math.max(0, this.shore - 3) * smoothstep(1.2, 1.9, pose.y);
    this.inland = dbToGain(-24 * (1 - Math.exp(-ashore / 30)));
    const open = 1 / (1 + Math.max(0, this.shore) / 35);
    this.bed = (0.25 + 0.95 * Math.min(1.2, this.seaState)) * this.gainBed * this.gainBed * open * open * Math.sqrt(open);
    this.swing.step(this.rng);
    this.walks.step(this.rng);
    this.common = COMMON_DB * this.swing.value;
    const beyond = Math.max(0, pose.y - 2.5);
    const shore = Math.abs(this.shore) + FOAM_MARGIN;
    const reach = Math.sqrt(shore * shore + beyond * beyond);
    for (let i = 0; i < SECTOR_COUNT; i++) this.sectors[i].follow(this.up, this.down, this.slow, this.drain);
    this.contrast(pose);
    for (let i = 0; i < SECTOR_COUNT; i++) {
      const s = this.sectors[i];
      s.reach = Math.min(s.distance, reach);
      this.aim(i, pose);
      this.shape(s);
      this.grains(s, pose);
      this.noise(s);
      s.spatial.render(this.mono, outL, outR);
    }
  }

  /** Updates `lift` from what the bores do compared to the last quarter of a minute. */
  private contrast(pose: Pose): void {
    let total = 1e-4;
    for (let i = 0; i < SECTOR_COUNT; i++) total += this.sectors[i].breaking * this.sectors[i].breaking;
    const level = Math.log(total);
    if (pose.jumps !== this.seenJumps) { this.seenJumps = pose.jumps; this.known = 0; }
    this.known += 1 / this.blockRate;
    // Let the followers arrive at a new place first, then learn its mean quickly and refine it.
    const learned = this.known - SETTLE_SECONDS;
    if (learned <= 0) { this.mean = level; this.lift = 0; return; }
    // Walking changes the mean itself, it must not be mistaken for a wave.
    const memory = Math.min(0.5 + learned, CONTRAST_SECONDS / (1 + 0.8 * pose.speed));
    this.mean += (level - this.mean) / (memory * this.blockRate);
    this.lift = (CONTRAST - 1) * smoothstep(0, 6, learned) * clamp(level - this.mean, -SWING, SWING);
  }

  /** The bore sits between two sectors most of the time: lean towards the louder neighbour. */
  private aim(index: number, pose: Pose): void {
    const s = this.sectors[index];
    const before = this.sectors[(index + SECTOR_COUNT - 1) % SECTOR_COUNT].breaking ** 2;
    const after = this.sectors[(index + 1) % SECTOR_COUNT].breaking ** 2;
    const lean = (0.32 * (after - before)) / (before + after + s.breaking * s.breaking + 0.01);
    s.lean += (lean - s.lean) * this.down;
    const azimuth = s.azimuth + s.lean;
    s.x = Math.cos(azimuth);
    s.z = Math.sin(azimuth);
    const d = Math.max(s.distance, EAR_HEIGHT);
    const slant = 1 / Math.sqrt(d * d + EAR_HEIGHT * EAR_HEIGHT);
    const { cues } = s;
    cues.x = s.x * d * slant;
    cues.y = -EAR_HEIGHT * slant;
    cues.z = s.z * d * slant;
    cuesFor(pose, cues);
    cues.mid *= dbToGain(-0.02 * d);
    cues.high *= dbToGain(-0.075 * d);
    s.spatial.aim(cues);
  }

  /** Band gains for the current energies. */
  private shape(s: Sector): void {
    const { rng, target, gainSurf, gainFoam, lift } = this;
    const walks = this.walks.values;
    const walk = s.index * WALKS;
    const near = nearness(s.reach);
    const loud = gainSurf * gainSurf;
    const breaking = Math.log(Math.max(s.breaking * s.breaking, 1e-9)) + lift;
    const swash = s.swash * s.swash * loud * Math.exp(0.5 * lift);
    const foam = s.foam * s.foam * (1 - 0.7 * near) * gainFoam * gainFoam;
    const screen = 2 * Math.log(this.inland);
    const far = this.bed * (0.35 + 0.65 * s.seaward) * Math.exp(0.5 * walks[walk + FAR]);

    // Surges: the bore tumbles forward in random pulses of a tenth to half a second.
    if (s.surgeTarget > 0) {
      s.surgeEnvelope += (s.surgeTarget - s.surgeEnvelope) * s.surgeAttack;
      if (s.surgeEnvelope > 0.85 * s.surgeTarget) s.surgeTarget = 0;
    } else {
      s.surgeEnvelope -= s.surgeEnvelope * s.surgeRelease;
      if (rng.next() * this.blockRate < 0.5 + 4 * s.breaking) {
        s.surgeTarget = s.surgeEnvelope + 1.5 + 2.2 * rng.exponential();
        s.surgeBand = rng.range(0.3, 4.2);
        s.surgeAttack = followCoef(rng.range(0.02, 0.07), this.blockRate);
        s.surgeRelease = followCoef(rng.range(0.07, 0.3), this.blockRate);
      }
    }

    const gust = this.common + 1.5 * walks[walk + GUST];
    for (let b = 0; b < BANDS; b++) {
      const rise = b === 0 ? 2.2 * s.rise : b === 1 ? 1.1 * s.rise : 0;
      const close = loud * BREAKING[b] * Math.exp(BREAKING_SLOPE[b] * breaking) * (1 + rise) + swash * SWASH[b] + foam * FOAM[b];
      const power = close * Math.exp(SCREENING[b] * screen) + far * BED[b];
      const offset = b - s.surgeBand;
      const db = gust + WANDER_DB[b] * walks[walk + b] + ROUGH_DB[b] * walks[walk + BANDS + b] + s.surgeEnvelope * Math.exp(-0.5 * offset * offset);
      target[b] = this.density * Math.sqrt(power) * dbToGain(Math.min(db, 10));
    }
  }

  /**
   * Neighbouring bands draw on two independent noises. With a common source they
   * would partly cancel at the crossovers whenever their gains drift apart.
   */
  private noise(s: Sector): void {
    const { mono, target, corners } = this;
    const { gains, states } = s;
    const step = 1 / BLOCK;
    const k0 = corners[0], k1 = corners[1], k2 = corners[2], k3 = corners[3], k4 = corners[4], k5 = corners[5];
    let g0 = gains[0], g2 = gains[2], g4 = gains[4];
    const d0 = (target[0] - g0) * step, d2 = (target[2] - g2) * step, d4 = (target[4] - g4) * step;
    // A fresh seed per block: left alone, this cheap generator repeats itself faintly after 6 s.
    let noise = this.rng.int();
    let a0 = states[0], b0 = states[1], a1 = states[2], b1 = states[3], a2 = states[4], b2 = states[5];
    let a3 = states[6], b3 = states[7], a4 = states[8], b4 = states[9];
    for (let n = 0; n < BLOCK; n++) {
      noise = (Math.imul(noise, 1664525) + 1013904223) | 0;
      const u = noise * INT_TO_UNIT;
      // Cubed noise has rare large peaks. That is what spray sounds like, plain noise is static.
      const w = u * u * u;
      a0 += k0 * (u - a0); b0 += k0 * (a0 - b0);
      a1 += k1 * (u - a1); b1 += k1 * (a1 - b1);
      a2 += k2 * (u - a2); b2 += k2 * (a2 - b2);
      a3 += k3 * (w - a3); b3 += k3 * (a3 - b3);
      a4 += k4 * (w - a4); b4 += k4 * (a4 - b4);
      mono[n] = g0 * b0 + g2 * (b2 - b1) + g4 * (b4 - b3);
      g0 += d0; g2 += d2; g4 += d4;
    }
    states[0] = a0; states[1] = b0; states[2] = a1; states[3] = b1; states[4] = a2; states[5] = b2;
    states[6] = a3; states[7] = b3; states[8] = a4; states[9] = b4;

    let g1 = gains[1], g3 = gains[3], g5 = gains[5];
    const d1 = (target[1] - g1) * step, d3 = (target[3] - g3) * step, d5 = (target[5] - g5) * step;
    noise = this.rng.int();
    a0 = states[10]; b0 = states[11]; a1 = states[12]; b1 = states[13]; a2 = states[14]; b2 = states[15];
    a3 = states[16]; b3 = states[17]; a4 = states[18]; b4 = states[19];
    let a5 = states[20], b5 = states[21];
    for (let n = 0; n < BLOCK; n++) {
      noise = (Math.imul(noise, 1664525) + 1013904223) | 0;
      const u = noise * INT_TO_UNIT;
      const w = u * u * u;
      a0 += k0 * (u - a0); b0 += k0 * (a0 - b0);
      a1 += k1 * (u - a1); b1 += k1 * (a1 - b1);
      a2 += k2 * (w - a2); b2 += k2 * (a2 - b2);
      a3 += k3 * (w - a3); b3 += k3 * (a3 - b3);
      a4 += k4 * (w - a4); b4 += k4 * (a4 - b4);
      a5 += k5 * (w - a5); b5 += k5 * (a5 - b5);
      mono[n] += g1 * (b1 - b0) + g3 * (b3 - b2) + g5 * (b5 - b4);
      g1 += d1; g3 += d3; g5 += d5;
    }
    states[10] = a0; states[11] = b0; states[12] = a1; states[13] = b1; states[14] = a2; states[15] = b2;
    states[16] = a3; states[17] = b3; states[18] = a4; states[19] = b4; states[20] = a5; states[21] = b5;
    for (let i = 0; i < STATES; i++) states[i] = flush(states[i]);
    for (let i = 0; i < BANDS; i++) gains[i] = target[i];
  }

  /** Schedules the separate bubbles of one sector for this block. */
  private grains(s: Sector, pose: Pose): void {
    const near = nearness(s.reach);
    if (near < 0.04) return;
    const { rng, rates, levels } = this;
    const gain = this.gainFoam * this.inland;
    // Bubbles come in gusts and gurgles, not evenly. Both factors average to one.
    const walks = this.walks.values;
    const walk = s.index * WALKS;
    const gusts = Math.min(6, Math.exp(0.85 * walks[walk + CLUSTER] + 0.5 * walks[walk + CLUSTER_SLOW] - 0.486));

    const foam = s.foam * s.foam, breaking = s.breaking * s.breaking, swash = s.swash * s.swash;
    // Close by one hears few loud pops, further away many quiet ones.
    const crowd = 1 + (s.reach / 2.5) ** 2;
    rates[POP] = Math.min(1500, 120 + 900 * foam * crowd) * Math.min(1, foam * 40);
    rates[GURGLE] = breaking > 1e-3 ? 30 + 380 * breaking : 0;
    rates[TRICKLE] = s.trickle > 0.01 ? 10 + 110 * s.trickle : 0;
    rates[SPRAY] = swash > 1e-3 ? 4 + 46 * swash : 0;
    levels[POP] = FOAM_GRAINS * foam * near;
    levels[GURGLE] = BREAKING_GRAINS * breaking * nearness(s.distance);
    levels[TRICKLE] = TRICKLE_GRAINS * s.trickle * near;
    levels[SPRAY] = SPRAY_GRAINS * swash * near;
    for (let kind = 0; kind < KINDS; kind++) {
      const rate = rates[kind];
      if (rate < 1e-3) continue;
      // Effective level of a train of such grains at one per second.
      levels[kind] = gain * Math.sqrt(levels[kind] / rate);
      s.until[kind] -= (rate * gusts) / this.blockRate;
      while (s.until[kind] <= 0) {
        s.until[kind] += rng.exponential();
        this.grain(s, kind, pose);
      }
    }
  }

  private grain(s: Sector, kind: number, pose: Pose): void {
    const { rng, grainCues: cues } = this;
    const ring = this.bubbles.next;
    let level = this.levels[kind];
    let spread = 0.9;
    ring.glide = 0;
    if (kind === POP) {
      ring.hz = clamp(4700 * Math.exp(0.5 * rng.normal()), 1500, 14000);
      dampLikeBubble(ring);
      ring.decay *= 1.5;
      level *= Math.sqrt(4700 / ring.hz);
      spread = 0.8;
    } else if (kind === GURGLE) {
      ring.hz = clamp(900 * Math.exp(0.6 * rng.normal()), 240, 5000);
      dampLikeBubble(ring);
      level *= Math.sqrt(900 / ring.hz);
      spread = 1;
      if (rng.next() < 0.3) ring.glide = rng.range(0.3, 1.8);
    } else if (kind === TRICKLE) {
      ring.hz = clamp(980 * Math.exp(0.52 * rng.normal()), 330, 3600);
      dampLikeBubble(ring);
      ring.glide = rng.range(0.6, 5);
    } else {
      // Thrown drops tick with hardly any pitch.
      ring.hz = rng.range(1800, 8500);
      ring.decay = 0.4 * ring.hz;
      spread = 0.6;
    }
    const { hz } = ring;

    const turn = rng.range(-0.42, 0.42);
    const d = Math.max(0.6, (kind === GURGLE ? s.distance : s.reach) * rng.range(0.6, 1.5));
    const slant = 1 / Math.sqrt(d * d + EAR_HEIGHT * EAR_HEIGHT);
    const x = s.x - s.z * turn;
    const z = s.z + s.x * turn;
    const flat = (d * slant) / Math.sqrt(x * x + z * z);
    cues.x = x * flat;
    cues.y = -EAR_HEIGHT * slant;
    cues.z = z * flat;
    cuesFor(pose, cues);
    // A ring of peak A and decay d carries the energy A^2 / 4d. Log-normal spread, energy preserved.
    const wish = level * Math.sqrt(4 * ring.decay) * Math.exp(spread * rng.normal() - spread * spread);
    // Above 4 kHz the surf itself is thin, so the ceiling falls twice as fast there.
    const excess = (wish * wish * hz * Math.max(1, hz / 4000)) / (GRAIN_CEILING * GRAIN_CEILING * 4000);
    const amp = (wish / Math.sqrt(1 + excess)) * toneGain(cues.mid * dbToGain(-0.02 * d), cues.high * dbToGain(-0.075 * d), hz);
    ring.start = (rng.next() * BLOCK) / this.rate;
    ring.gainL = amp * shadowGain(cues.shadowL, hz);
    ring.gainR = amp * shadowGain(cues.shadowR, hz);
    ring.itd = cues.itd;
    this.bubbles.spawn(false);
  }
}
