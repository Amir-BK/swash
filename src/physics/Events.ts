/** Collects what a frame of physics means for ears and eyes: sounds, pushes on the water, spray. */
import { GRAVITY, type AudioEvent, type AudioEventKind, type SprayBurst, type Vec3 } from '../app/contracts.ts';
import type { Impulse } from '../sim/Water.ts';
import type { Rigid } from './Rigid.ts';
import { MATERIALS, type BodyKind } from './Rigid.ts';
import { clamp, smoothstep } from './math.ts';

/** Something broke through the water surface from above in this frame. */
export interface WaterEntry {
  body: number;
  kind: BodyKind;
  /** On the water surface. */
  position: Vec3;
  /** Of the body relative to the water, m/s. */
  velocity: Vec3;
  /** Mean radius in metres, mass in kg, depth of the water in metres. */
  radius: number;
  mass: number;
  depth: number;
}

export interface Impact extends AudioEvent {
  size: number;
  wetness: number;
  /** m/s along the contact normal. */
  speed: number;
  /** Mass of the lighter body involved, kg. */
  mass: number;
  body: number;
}

/** A ball of sand met sand or another body; SandBalls.ts decides what becomes of it. */
/**
 * A heavy body hit the sand hard enough to throw sand out of its crater: `volume` m³ leave from around its print at
 * (x, z), `radius` the body's mean radius, with velocity (vx, vy, vz). Physics takes it out of the ground there and
 * lets it fly (SandFlight), so that the crater is wider than the stone and the sand lands in front of it.
 */
export interface Crater { body: number; x: number; z: number; radius: number; volume: number; moisture: number; vx: number; vy: number; vz: number }

/**
 * Share of the energy of an impact on sand that throws sand out of the crater, lifting it by about the radius of the
 * body: granular impacts spend most of their energy in friction and compaction, about one per cent on that (Uehara et
 * al., PRL 90, 194301, 2003: the crater grows with the energy to the power 1/4, its volume to 3/4). Below MIN_CRATER m³
 * the spray of grains alone shows it: pebbles, and every throw without god mode, stay as they were.
 */
const EJECTA = 0.01;
const MIN_CRATER = 0.01;

export interface Knock {
  body: number;
  /** What it met: sand, or the kind of the other body. */
  on: BodyKind | 'ground';
  fixed: boolean;
  /** m/s along the contact normal. */
  speed: number;
  at: Vec3;
  /** Unit, from what it met towards the ball. */
  normal: Vec3;
}

/** Slots of Rigid.sounded. */
const SOUND = { sand: 0, solid: 1, water: 2, splash: 3 } as const;
const MAX_IMPULSES = 10;
const MAX_IMPACTS = 24;
const MAX_SPRAYS = 12;

/** 0.1 J is barely audible, 10 J is a dull thud, 1 kJ a boulder falling from a metre. */
export function loudness(joule: number): number {
  return clamp(0.16 + 0.2 * Math.log10(Math.max(joule, 1e-6) / 0.1), 0, 1);
}

export class PhysicsEvents {
  readonly impacts: Impact[] = [];
  readonly impulses: Impulse[] = [];
  readonly sprays: SprayBurst[] = [];
  readonly entries: WaterEntry[] = [];
  /** Balls of sand that landed or hit something in this frame. */
  readonly knocks: Knock[] = [];
  readonly craters: Crater[] = [];
  /**
   * False: stones and wood that enter the water only sound and appear in `entries`; whoever draws
   * splashes makes the drops and water impulses from those (stoneSplash in src/render/spray/splash.ts).
   * Beach balls always splash here, they are too light for a stone's crater.
   */
  stoneSplashes = true;
  /** Pushes that belong to a splash but come later, with the time they are due. */
  private readonly later: { due: number; impulse: Impulse }[] = [];

  /** Start of a frame that reaches until `time`: forgets the last one and releases what is due. */
  begin(time: number): void {
    this.impacts.length = 0;
    this.impulses.length = 0;
    this.sprays.length = 0;
    this.entries.length = 0;
    this.knocks.length = 0;
    this.craters.length = 0;
    for (let i = this.later.length - 1; i >= 0; i--) {
      if (this.later[i].due > time) continue;
      if (this.impulses.length < MAX_IMPULSES) this.impulses.push(this.later[i].impulse);
      this.later.splice(i, 1);
    }
  }

  clear(): void {
    this.later.length = 0;
    this.begin(-Infinity);
  }

  private sound(b: Rigid, slot: number, time: number, gap: number, kind: AudioEventKind, position: Vec3, joule: number, speed: number, wetness: number, mass = b.mass): void {
    const energy = loudness(joule);
    if (energy < 0.06 || time - b.sounded[slot] < gap || this.impacts.length >= MAX_IMPACTS) return;
    b.sounded[slot] = time;
    this.impacts.push({ kind, position, energy, size: 2 * b.shape.meanRadius, wetness: clamp(wetness, 0, 1), speed, mass, body: b.id });
  }

  /** A body came down on sand with `speed` along the normal. */
  hitSand(b: Rigid, time: number, speed: number): void {
    if (b.kind === 'sand') {
      this.knocks.push({ body: b.id, on: 'ground', fixed: true, speed, at: { x: b.p[0], y: b.patch.base, z: b.p[2] }, normal: { x: 0, y: 1, z: 0 } });
      return;
    }
    if (speed < 0.25) return;
    const { p, patch } = b;
    const under = patch.wet > 0.4 ? clamp((patch.surface(p[0], p[2], time) - patch.base) / (2 * b.shape.meanRadius), 0, 1) : 0;
    const joule = 0.5 * b.mass * speed * speed * (1 - 0.7 * under);
    const at = { x: p[0], y: patch.base, z: p[2] };
    const ball = b.kind === 'ball';
    // A ball is loud for its weight: its skin rings. So does the hollow pail, a little.
    this.sound(b, SOUND.sand, time, 0.09, ball ? 'ball' : b.kind === 'pail' ? 'pail' : 'rock-sand', at, ball ? joule * 6 : b.kind === 'pail' ? joule * 3 : joule, speed, patch.moisture);
    if (!ball && b.kind !== 'pail' && speed > 1.2 && under < 0.5 && this.sprays.length < MAX_SPRAYS) {
      const r = b.shape.meanRadius;
      const force = smoothstep(1.2, 6, speed);
      // A boulder throws a curtain of sand where a pebble throws a pinch: the sand thrown grows with the sand the
      // impact pushes aside, its print, so with the size; and it goes the way the body was going, as the sand in
      // front of a ploughing stone does.
      const big = Math.min(4, Math.max(1, r / 0.15));
      const flat = Math.hypot(b.v[0], b.v[2]), lean = flat > 0.3 ? Math.min(0.6, flat / Math.max(speed, 1)) : 0;
      const n = Math.hypot(lean, 1);
      this.sprays.push({
        kind: 'sand', position: at, direction: { x: flat > 0.3 ? (b.v[0] / flat) * lean / n : 0, y: 1 / n, z: flat > 0.3 ? (b.v[2] / flat) * lean / n : 0 },
        speed: 0.35 * speed + 0.3, spread: 0.75,
        count: Math.round(clamp(force * 260 * Math.sqrt(r / 0.1) * big * (1 - 0.55 * patch.moisture), 0, 420 * big)), size: 0.0012 + 0.0016 * patch.moisture, radius: 0.9 * r,
      });
      const volume = Math.min((EJECTA * joule) / (MATERIALS.sand.density * GRAVITY * r), Math.PI * r * r * r);
      if (volume > MIN_CRATER) {
        const up = clamp(0.35 * speed, 1, 5);
        this.craters.push({ body: b.id, x: p[0], z: p[2], radius: r, volume, moisture: patch.moisture, vx: 0.5 * b.v[0], vy: up, vz: 0.5 * b.v[2] });
      }
    }
  }

  /** Two bodies met. `b` is the one that brought the energy. */
  hitSolid(b: Rigid, other: Rigid, time: number, speed: number, at: Vec3, reduced: number, normal?: Vec3): void {
    if (b.kind === 'sand' || other.kind === 'sand') {
      for (const [s, o] of [[b, other], [other, b]] as [Rigid, Rigid][]) {
        if (s.kind !== 'sand') continue;
        // Turned to point from the other body to the ball.
        const n = normal ?? { x: 0, y: 1, z: 0 };
        const side = (s.p[0] - at.x) * n.x + (s.p[1] - at.y) * n.y + (s.p[2] - at.z) * n.z < 0 ? -1 : 1;
        this.knocks.push({ body: s.id, on: o.kind, fixed: o.fixed, speed, at, normal: { x: n.x * side, y: n.y * side, z: n.z * side } });
      }
      return;
    }
    if (speed < 0.12) return;
    const joule = 0.5 * reduced * speed * speed;
    const ball = b.kind === 'ball' || other.kind === 'ball';
    const pail = b.kind === 'pail' || other.kind === 'pail';
    this.sound(b, SOUND.solid, time, 0.07, ball ? 'ball' : pail ? 'pail' : 'rock-rock', at, ball ? joule * 6 : joule * 2, speed, Math.max(b.wetness, b.patch.moisture > 0.8 ? 1 : 0), Math.min(b.mass, other.mass));
  }

  /**
   * The body broke through the surface with `speed` (m/s downwards, relative to the water).
   * Pushes water aside and throws drops, both growing with size and speed.
   */
  enterWater(b: Rigid, time: number, speed: number): void {
    if (speed < 0.5 || time - b.sounded[SOUND.splash] < 0.16) return;
    const { p, v, patch } = b;
    const r = b.shape.meanRadius;
    const level = patch.surface(p[0], p[2], time);
    const depth = Math.max(0.01, patch.deep);
    const at = { x: p[0], y: level, z: p[2] };
    const joule = 0.5 * Math.min(b.mass, WATER_SHARE * r ** 3) * speed * speed;
    const ball = b.kind === 'ball';
    // A shallow film cannot rise into a crown.
    const body = smoothstep(0.01, 0.6 * r + 0.02, depth);
    this.sound(b, SOUND.splash, time, 0.16, ball ? 'ball' : speed > 2.2 || b.mass > 8 ? 'splash' : 'rock-water', at, joule * (0.35 + 0.65 * body), speed, 1);
    b.sounded[SOUND.splash] = time;

    const ux = v[0] - patch.flowX, uy = v[1] - patch.waterRise, uz = v[2] - patch.flowZ;
    this.entries.push({ body: b.id, kind: b.kind, position: at, velocity: { x: ux, y: uy, z: uz }, radius: r, mass: b.mass, depth });
    if (!ball && !this.stoneSplashes) return;

    // A crater opens, closes after a time that only depends on the size, and throws up a
    // hump that sinks back once more. The moving body itself displaces water on top of that.
    const punch = smoothstep(0.5, 4, speed);
    // Light things do not go under, and clean little stones drag no air along.
    const weight = ball ? 0.35 : 1;
    const crater = Math.min(0.75 * r * Math.sqrt(speed / 4), 0.8 * depth) * body * weight;
    const white = clamp((r / 0.12) * (speed / 5), 0, 1) * body * weight;
    const push = 0.22 * body * weight;
    const x = p[0], z = p[2];
    const close = 2.06 * Math.sqrt(r / GRAVITY);
    const wide = Math.max(1.35 * r, 0.085);
    if (this.impulses.length < MAX_IMPULSES) {
      this.impulses.push({ x, z, radius: wide, lift: -crater, radial: clamp(0.32 * speed, 0, 1.8) * body * weight, pushX: push * ux, pushZ: push * uz, foam: (0.1 + 0.3 * white) * punch });
    }
    if (crater > 0.006 && this.later.length < 40) {
      const on = 0.02 + 0.3 * close;
      this.later.push({ due: time + close, impulse: { x: x + ux * on * 0.3, z: z + uz * on * 0.3, radius: Math.max(r, 0.075), lift: 0.7 * crater, radial: -clamp(0.1 * speed, 0.05, 0.5) * body, foam: 0.35 * white } });
      this.later.push({ due: time + close + 2.2 * Math.sqrt(r / GRAVITY), impulse: { x, z, radius: Math.max(1.5 * r, 0.1), lift: -0.3 * crater, radial: 0.2 * body, foam: 0.15 * white } });
    }
    if (this.sprays.length < MAX_SPRAYS) {
      const flat = Math.hypot(v[0], v[2]);
      const lean = clamp(flat / (flat + speed + 1e-6), 0, 0.75);
      const dx = flat > 1e-3 ? (v[0] / flat) * lean : 0, dz = flat > 1e-3 ? (v[2] / flat) * lean : 0;
      const dy = Math.sqrt(Math.max(0.05, 1 - dx * dx - dz * dz));
      // Crown: a ring of drops leaving steeply at a fraction of the impact speed.
      this.sprays.push({
        kind: 'splash', position: at, direction: { x: dx, y: dy, z: dz }, speed: clamp(0.62 * speed, 0.6, 6.5), spread: 0.42,
        count: Math.round((clamp(900 * body * punch * Math.min(1, (r / 0.16) ** 1.4), 0, 1400) + 24) * weight), size: clamp(0.0012 + 0.014 * r, 0.0014, 0.0045), radius: 1.05 * r,
      });
      // Jet: the cavity closes and shoots a few large drops straight up.
      if (!ball && body > 0.8 && depth > 1.4 * r && speed > 2 && this.sprays.length < MAX_SPRAYS) {
        this.sprays.push({
          kind: 'splash', position: at, direction: { x: 0.2 * dx, y: 1, z: 0.2 * dz }, speed: clamp(0.5 * speed, 1, 4.5), spread: 0.08,
          count: Math.round(clamp(160 * punch * (r / 0.12), 8, 260)), size: clamp(0.002 + 0.02 * r, 0.002, 0.007), radius: 0.25 * r,
        });
      }
    }
  }

  /** The body left the water upwards: the hole it leaves closes. */
  leaveWater(b: Rigid, speed: number): void {
    const r = b.shape.meanRadius;
    if (this.impulses.length < MAX_IMPULSES) this.impulses.push({ x: b.p[0], z: b.p[2], radius: 1.2 * r, radial: -0.25 * clamp(speed, 0, 2), foam: 0.25 * smoothstep(0.03, 0.1, r) });
  }

  /** Water runs off a body that came out of the sea: first a gush, then single drops for a few seconds. */
  drip(b: Rigid, dt: number): void {
    if (this.sprays.length >= MAX_SPRAYS) return;
    const r = b.shape.meanRadius, t = b.dry;
    b.owed += b.drenched * (r / 0.1) ** 1.6 * (420 * Math.exp(-t / 0.28) + 46 * Math.exp(-t / 1.5) + 7 * Math.exp(-t / 6)) * dt;
    const count = Math.floor(b.owed);
    if (count < 1) return;
    b.owed -= count;
    const { p, v, speed } = b;
    const moving = speed > 0.02;
    this.sprays.push({
      kind: 'drip', position: { x: p[0], y: p[1], z: p[2] }, direction: moving ? { x: v[0] / speed, y: v[1] / speed, z: v[2] / speed } : { x: 0, y: -1, z: 0 },
      speed: Math.max(speed, 0.02), spread: clamp(1 - t / 0.8, 0, 0.8), count, size: 0.0024, radius: r,
    });
  }

  /** A body that moves through water drags some of it along. */
  stir(b: Rigid, dt: number): void {
    if (this.impulses.length >= MAX_IMPULSES) return;
    const { p, drag, patch } = b;
    const r = Math.max(1.3 * b.shape.meanRadius, 0.1);
    const water = Math.PI * r * r * Math.max(patch.deep, 0.03) * 1025;
    const k = -dt / water;
    const pushX = clamp(drag[0] * k, -0.5, 0.5), pushZ = clamp(drag[2] * k, -0.5, 0.5);
    if (Math.abs(pushX) + Math.abs(pushZ) < 0.004) return;
    const speed = Math.hypot(b.v[0] - patch.flowX, b.v[2] - patch.flowZ);
    this.impulses.push({ x: p[0], z: p[2], radius: r, pushX, pushZ, foam: 0.05 * smoothstep(0.8, 2.5, speed) });
  }
}

/** Mass of water a splashing body sets in motion, per cubed radius. */
const WATER_SHARE = 4200;
