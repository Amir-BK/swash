/**
 * Sand in the air. A handful that leaves the hand, thrown or let fall, does not fly as one body: it fans out.
 * Games and film do this with particles over a height field (From Dust, the mud of Spintires, Niagara and
 * render-target sand): what flies is particles, what lies is the field, and every particle that lands gives the
 * field back what it carried. Here the handful is cut into shares (sheaves) that leave the hand with slightly
 * different speeds and directions, over the moment the hand opens:
 *
 * - On the CPU every share is a point with its volume of sand, moved with gravity, the wind and the drag of its
 *   grains or crumbs. Where it meets the sand it lays exactly that volume there (Sand.mound), drawn out along its
 *   way; in the water it sinks to the bed, against a stone it slides down to its foot.
 * - On the GPU every share is a sheaf (SprayBurst 'sheaf', SPRAY_SHEAF in src/render/spray): clouds of grains that
 *   leave on the same path and widen as they go, and single grains and crumbs around them. Dense the clouds are
 *   closed, spread thin they show their single grains, as a thrown handful does.
 *
 * Dry sand fans out wide and spreads fast; damp sand holds together, fans out less and leaves in crumbs. Damp sand
 * let fall without a throw leaves the hand as one clod that breaks at once into 4–10 small uneven lumps
 * (lumpBurst); on the way down they drift apart, split again and shed crumbs that take their sand with them, and
 * they burst where they land. Nothing is lost on the way: what the hand let go of is what the beach gets back.
 */
import { DOMAIN, type SprayBurst, type Vec3 } from '../app/contracts.ts';
import { ballHold } from '../sim/sand/law.ts';
import { loudness, type Impact } from './Events.ts';
import { clamp, mix, smoothstep } from './math.ts';
import type { Physics } from './Physics.ts';
import { MATERIALS } from './Rigid.ts';

/** What the hand lets go of. */
export interface SandLaunch {
  /** Middle of the handful, and its velocity as it leaves. */
  position: Vec3;
  velocity: Vec3;
  /** m³ */
  volume: number;
  moisture: number;
  /** Size of the handful, m. */
  radius: number;
  /** Seconds over which the hand opens and the sand leaves it; by default a quick throw, or a third of a second for a drop: it runs out as a stream. */
  release?: number;
  /** The ball it was in the hand (see lumpBurst): which one. */
  heap?: { seed: number };
  /** The body it was in the hand, which its sand leaves from and must not hit. */
  body?: number;
}

interface Parcel {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  volume: number;
  moisture: number;
  /** Radius of its grains or crumbs for the drag, m; the radius of its clouds, m, and how fast they widen. */
  grain: number;
  spread: number;
  growth: number;
  /** Seconds until it leaves the hand. */
  wait: number;
  /** Fanned out by this share in speed, for its sheaf. */
  jitter: number;
  /** In the water, sinking to the bed. */
  sinking: boolean;
  flight: Flight;
  /** The lump of the clod it falls in, or null. */
  lump: Lump | null;
}

/**
 * One lump a damp clod comes apart into: its look, the half of its height, crumbs owed (only seen), seconds to the
 * next share it loses or the next split, whether it has landed.
 */
interface Lump { seed: number; flat: number; half: number; crumbs: number; next: number; landed: boolean }

/** One handful: for its sound. */
interface Flight { mass: number; landed: boolean; heard: number; body: number }

const G = 9.81;
const DENSITY = MATERIALS.sand.density;
/** m³ of sand per share; a handful of 0.3 l makes the most shares. */
const SHARE = 1.2e-5;
const MIN_SHARES = 6;
const MAX_SHARES = 20;
/** The same for a damp clod let fall: smaller, so its lumps can lose them as crumbs. */
const CLOD_SHARE = 8e-6;
const MAX_CLOD_SHARES = 48;
/**
 * Sand an impact throws out of its crater (Physics, PhysicsEvents.craters) comes by the bucket, not by the handful:
 * a launch of more than this many m³ flies in up to MAX_BURST_SHARES shares whose clouds start wide, and every share
 * lies down no higher than FLAT_MOUND.
 */
const BURST = 0.004;
const MAX_BURST_SHARES = 40;
const FLAT_MOUND = 0.04;
/** Volume of a mound of radius 1 and height 1 (MOUND_UNIT in src/sim/sand/Tools.ts). */
const MOUND_VOLUME = 1.45;
/** Shares in the air at once; beyond that the oldest lands at once below where it is. */
const MAX_PARCELS = 160;
/** Particles of the sheaf of one share, dry and damp: clouds and grains or crumbs (splash.ts makes a share of them clouds). */
const SHEAF_COUNT = [40, 64] as const;
/** Seconds between two landing sounds of one handful. */
const PATTER = 0.07;
/** Rate in 1/s at which the air takes a grain of radius r along, as spray_drag in src/render/spray/sim.wgsl. */
export function grainDrag(speed: number, radius: number, density = 1900): number {
  const re = Math.max((2 * radius * speed) / 1.5e-5, 0.05);
  const cd = Math.max((24 / re) * (1 + 0.15 * re ** 0.687), 0.45);
  return (0.375 * cd * (1.2 / density) * speed) / radius;
}

/**
 * The sand in the hand, and a damp lump in the air, is drawn as a ball of grains (SPRAY_HEAP): uneven, `flat` times
 * as high as wide. Its particles grow with its surface, this many for a ball of 4.4 cm.
 */
const BALL_PARTICLES = 1500;

/** Half the height of such a ball of the sand of a ball of radius `size`: it is size / flat^⅓ wide. */
export const ballHalf = (size: number, flat: number): number => size * Math.cbrt(flat * flat);

/**
 * A ball of grains of the sand of a ball of radius `size`, its middle at `centre`, `flat` times as high as wide,
 * moving with `velocity`. `seed` 0..1 keeps its grains in place from frame to frame; `held`, in the hand, they keep
 * turning over: sand held together, not a body. For one frame: order it again every frame.
 */
export function lumpBurst(centre: Vec3, size: number, flat: number, velocity: Vec3, moisture: number, seed: number, held = false): SprayBurst {
  const speed = Math.hypot(velocity.x, velocity.y, velocity.z);
  return {
    kind: 'heap', held, position: centre,
    direction: speed > 1e-4 ? { x: velocity.x / speed, y: velocity.y / speed, z: velocity.z / speed } : { x: 0, y: 1, z: 0 },
    speed, spread: 0, count: Math.round(clamp(BALL_PARTICLES * (size / 0.044) ** 2, 250, 3000)), size: flat, radius: size,
    moisture, seed,
  };
}
/** m³ of a lump a damp clod breaks into first, about; and how many at most and at least. */
const LUMP_VOLUME = 3.5e-5;
const LUMPS = [4, 10] as const;
/** Seconds between two losses of a falling lump: a share it sheds as crumbs, or a split in two. */
const CRUMBLE = [0.05, 0.12] as const;
/** Fine crumbs a falling lump is seen to lose per second, besides (no sand of their own). */
const CRUMBS = 30;

/** Radius of the grains or crumbs a share flies as, for the drag: dry it flies as a loose crowd of grains, damp as crumbs. */
const flightGrain = (hold: number): number => mix(0.0012, 0.004, hold);
/** How fast the clouds of a share widen, m/s, as the sheaf in sim.wgsl does on average. */
const growthOf = (speed: number, moisture: number): number => (0.04 + 0.025 * speed) * (1 - 0.75 * smoothstep(0.05, 0.3, moisture));

export class SandFlight {
  private parcels: Parcel[] = [];
  private seed = 0.37;

  constructor(private readonly physics: Physics) {}

  /** Shares in the air or about to leave the hand. */
  get flying(): number { return this.parcels.length; }

  /** m³ of sand in the air. */
  get volume(): number { return this.parcels.reduce((v, p) => v + p.volume, 0); }

  /**
   * The hand lets go of a handful: it fans out into shares. Thrown fast they spread sideways into a fan and
   * along the way into a stream; let fall they run out of the opening hand for a moment and spread around.
   */
  launch(o: SandLaunch): void {
    if (!(o.volume > 0) || !Number.isFinite(o.position.x + o.position.y + o.position.z)) return;
    const { position: p, velocity: v } = o;
    const m = clamp(o.moisture, 0, 1);
    const hold = ballHold(m);
    const speed = Math.hypot(v.x, v.y, v.z);
    const thrown = smoothstep(0.6, 3, speed);
    // Dry sand runs out of the opening hand for a while, a stream; damp sand sticks together and leaves it at
    // once. Damp and let fall, it is one clod as it leaves, which breaks into small uneven lumps at once; they
    // drift apart, split again and lose crumbs all the way down (see update): each lump a few shares flying
    // together, the crumbs shares of their own. Such a clod is cut into smaller shares.
    const clod = o.heap && hold > 0.5 && thrown < 0.3 && o.release === undefined ? o.heap : null;
    const burst = o.volume > BURST;
    const n = clod ? clamp(Math.round(o.volume / CLOD_SHARE), MIN_SHARES, MAX_CLOD_SHARES) : clamp(Math.round(o.volume / SHARE), MIN_SHARES, burst ? MAX_BURST_SHARES : MAX_SHARES);
    // Along the throw, across it on the level, and up from both.
    const flat = Math.hypot(v.x, v.z);
    const a = this.random() * 2 * Math.PI;
    const fx = flat > 0.05 ? v.x / flat : Math.cos(a), fz = flat > 0.05 ? v.z / flat : Math.sin(a);
    const sx = -fz, sz = fx;
    // Half the opening of the fan, rad; how much the speeds differ; a push all around from the opening fingers, m/s.
    const fan = mix(0.5, 0.25, hold) * thrown;
    const slower = mix(0.45, 0.25, hold) * thrown;
    const around = mix(0.32, 0.1, hold) * (1 - thrown) + 0.04;
    const release = clod ? 0 : o.release ?? mix(mix(0.35, 0.02, hold), 0.1, thrown);
    const flight: Flight = { mass: DENSITY * o.volume, landed: false, heard: -1, body: o.body ?? -1 };
    const grain = flightGrain(hold);
    const lumps = clod ? this.lumps(o, n, clod.seed) : null;
    for (let i = 0; i < n; i++) {
      // Stratified, so that the fan is filled evenly and no two shares fly the same way.
      const u = (i + this.random()) / n;
      const turn = (2 * u - 1) * fan;
      const c = Math.cos(turn), s = Math.sin(turn);
      const k = 1 - slower * this.random();
      const lift = this.gauss() * mix(0.1, 0.06, hold) * thrown * speed;
      // The velocity turned about the vertical by `turn` and slowed by k.
      const hx = v.x * c - v.z * s, hz = v.x * s + v.z * c;
      const r = Math.sqrt(this.random()) * around, b = this.random() * 2 * Math.PI;
      let vx = hx * k + Math.cos(b) * r, vz = hz * k + Math.sin(b) * r, vy = v.y * k + lift;
      // Anywhere in the handful, a little to the side it leaves to.
      const off = 0.5 * o.radius;
      const side = (2 * u - 1) * off;
      let x = p.x + sx * side + (this.random() - 0.5) * off, y = p.y + (this.random() - 0.5) * off, z = p.z + sz * side + (this.random() - 0.5) * off;
      const lump = lumps ? lumps.of[i] : null;
      if (lump) {
        // Where its lump is in the clod, and how it drifts off.
        ({ x, y, z } = { x: p.x + lump.at.x, y: p.y + lump.at.y, z: p.z + lump.at.z });
        ({ vx, vy, vz } = { vx: v.x + lump.drift.x, vy: v.y + lump.drift.y, vz: v.z + lump.drift.z });
      }
      this.parcels.push({
        x, y, z, vx, vy, vz, volume: o.volume / n, moisture: m, grain, spread: clamp(0.35 * o.radius, 0.015, burst ? 0.25 : 0.04),
        growth: growthOf(Math.hypot(vx, vy, vz), m), wait: release * this.random(), jitter: mix(0.06, 0.025, hold), sinking: false, flight,
        lump: lump?.lump ?? null,
      });
    }
    while (this.parcels.length > MAX_PARCELS) this.land(this.parcels.shift()!, true, [], []);
  }

  /** Moves what flies by dt; what lands is laid onto the sand, and the sheaves and sounds go to `sprays` and `impacts`. */
  update(dt: number, sprays: SprayBurst[], impacts: Impact[]): void {
    if (!this.parcels.length || !(dt > 0)) return;
    const { physics } = this;
    const wind = physics.engine.wind;
    const keep: Parcel[] = [];
    const lumps = new Map<Lump, Parcel[]>();
    for (const p of this.parcels) {
      if (p.wait > 0) {
        p.wait -= dt;
        if (p.wait > 0) { keep.push(p); continue; }
        this.sheaf(p, sprays);
      }
      const ground = physics.sample(p.x, p.z);
      const { x, y, z } = p;
      if (p.sinking) {
        // Settling grains, a few centimetres a second, carried along by the current.
        const k = 1 - Math.exp(-10 * dt);
        p.vx += (ground.flowX - p.vx) * k;
        p.vz += (ground.flowZ - p.vz) * k;
        p.vy += (-0.12 - p.vy) * k;
      } else {
        // The wind near the ground is slower, as in sim.wgsl.
        const w = clamp(0.35 + 0.22 * Math.log(1 + Math.max(y - ground.level, 0) * 12), 0.35, 1.2);
        const ax = wind.x * w, az = wind.z * w;
        const k = grainDrag(Math.hypot(p.vx - ax, p.vy, p.vz - az), p.grain);
        p.vx = (p.vx + k * ax * dt) / (1 + k * dt);
        p.vy = (p.vy - G * dt) / (1 + k * dt);
        p.vz = (p.vz + k * az * dt) / (1 + k * dt);
        p.spread += p.growth * dt;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      if (Math.abs(p.x) > DOMAIN / 2 - 0.5 || Math.abs(p.z) > DOMAIN / 2 - 0.5) { this.land(p, true, sprays, impacts); continue; }
      // A stone in the way: the share runs down it to its foot.
      if (!p.sinking) {
        const dx = p.x - x, dy = p.y - y, dz = p.z - z;
        const d = Math.hypot(dx, dy, dz);
        const hit = d > 1e-5 ? physics.castBody({ x, y, z }, { x: dx / d, y: dy / d, z: dz / d }, d, p.flight.body) : null;
        if (hit) {
          const foot = this.footOf(hit.point.x, hit.point.z, p.vx, p.vz);
          p.x = foot.x;
          p.z = foot.z;
          this.land(p, false, sprays, impacts);
          continue;
        }
      }
      const here = physics.sample(p.x, p.z);
      if (!p.sinking && here.depth > 0.003 && p.y < here.level) {
        // Into the water: it slows at once and sinks; its sheaf is swallowed by the surface (sim.wgsl).
        p.sinking = true;
        p.moisture = 1;
        p.vx *= 0.3; p.vz *= 0.3; p.vy = Math.max(p.vy * 0.2, -0.3);
        // What can be seen of it now: grains sinking to the bed (sim.wgsl lets sand under water settle).
        sprays.push({ kind: 'sand', position: { x: p.x, y: here.level - 0.01, z: p.z }, direction: { x: 0, y: -1, z: 0 }, speed: 0.2, spread: 0.6, count: 4, size: 0.0007, radius: p.spread, moisture: 1 });
      }
      // A lump lands when its underside does.
      if (p.y - (p.lump?.half ?? 0) <= here.sand) { this.land(p, false, sprays, impacts); continue; }
      keep.push(p);
      if (p.lump && !p.sinking) {
        const shares = lumps.get(p.lump);
        if (shares) shares.push(p); else lumps.set(p.lump, [p]);
      }
    }
    this.parcels = keep;
    // The lumps in the air, where their shares are. On the way they fall apart: every few hundredths of a second a
    // lump sheds a share as crumbs, which fly on as a sheaf of their own and take their sand with them, or splits
    // in two, which drift apart. What reaches the beach is a few small lumps in a spray of crumbs.
    for (const [l, shares] of lumps) {
      l.next -= dt;
      if (l.next <= 0 && shares.length > 1) {
        l.next = mix(CRUMBLE[0], CRUMBLE[1], this.random());
        if (shares.length >= 4 && this.random() < 0.35) {
          const other = this.split(l, shares);
          this.drawLump(other, shares.filter((p) => p.lump === other), dt, sprays);
          this.drawLump(l, shares.filter((p) => p.lump === l), dt, sprays);
          continue;
        }
        this.shed(shares.pop()!, shares[0], sprays);
      }
      this.drawLump(l, shares, dt, sprays);
    }
  }

  /** Everything gone, as after a reset of the sand. */
  reset(): void { this.parcels = []; }

  /** The sheaf the GPU draws for this share, as it leaves the hand. */
  private sheaf(p: Parcel, sprays: SprayBurst[], crumbs = false): void {
    const speed = Math.hypot(p.vx, p.vy, p.vz);
    const d = speed > 1e-3 ? { x: p.vx / speed, y: p.vy / speed, z: p.vz / speed } : { x: 0, y: -1, z: 0 };
    sprays.push({
      kind: 'sheaf', position: { x: p.x, y: p.y, z: p.z }, direction: d, speed, spread: p.jitter, count: Math.round(mix(SHEAF_COUNT[0], SHEAF_COUNT[1], smoothstep(0.05, 0.25, p.moisture))),
      size: p.grain, radius: p.spread, volume: p.volume, moisture: p.moisture, crumbs,
    });
  }

  /**
   * The share comes down: its sand is laid where it is, as wide as its clouds have spread and drawn out along its
   * way. `now`: it has to land at once, below where it is (out of room, or leaving the beach), without a sound.
   */
  private land(p: Parcel, now: boolean, sprays: SprayBurst[], impacts: Impact[]): void {
    const { physics } = this;
    if (p.wait > 0) this.sheaf(p, sprays);
    const x = clamp(p.x, -DOMAIN / 2 + 0.5, DOMAIN / 2 - 0.5), z = clamp(p.z, -DOMAIN / 2 + 0.5, DOMAIN / 2 - 0.5);
    const run = Math.hypot(p.vx, p.vz);
    physics.simulation.sand.mound({
      x, z, radius: Math.max(clamp(1.3 * p.spread, 0.05, 0.3), Math.sqrt(p.volume / (MOUND_VOLUME * FLAT_MOUND))), volume: p.volume, moisture: p.moisture,
      headingX: run > 0.05 ? p.vx : 1, headingZ: run > 0.05 ? p.vz : 0, stretch: clamp(0.06 * run, 0, 0.6), seed: this.random() * 6.28,
    });
    if (now) return;
    const f = p.flight;
    const t = physics.engine.time;
    if (t - f.heard < PATTER) return;
    f.heard = t;
    const ground = physics.sample(x, z).sand;
    const speed = Math.hypot(p.vx, p.vy, p.vz);
    // The first share to land is heard as the handful coming down; the others patter after it.
    const first = !f.landed;
    f.landed = true;
    if (p.lump && !p.lump.landed && !p.sinking) {
      // The lump bursts: crumbs jump out of it.
      p.lump.landed = true;
      sprays.push({ kind: 'sand', position: { x, y: ground + 0.01, z }, direction: { x: 0, y: 1, z: 0 }, speed: clamp(0.25 * speed, 0.3, 1.2), spread: 0.85, count: 10, size: 0.002, radius: 0.03, moisture: p.moisture });
    }
    const energy = first ? loudness(0.5 * f.mass * speed * speed) : clamp(0.2 + 0.25 * loudness(0.5 * DENSITY * p.volume * speed * speed), 0, 0.5);
    impacts.push({
      kind: first && p.moisture >= 0.08 ? 'sand-ball' : 'trickle', position: { x, y: ground, z }, energy,
      size: first ? 2 * clamp(p.spread, 0.03, 0.12) : Math.max(p.y - ground, 0.05), wetness: p.moisture, speed, mass: first ? f.mass : DENSITY * p.volume, body: -1,
    });
  }

  /** A lump for this frame, where its shares are and as large as their sand; on the way it loses fine crumbs, only seen. */
  private drawLump(l: Lump, shares: Parcel[], dt: number, sprays: SprayBurst[]): void {
    let v = 0;
    const at = { x: 0, y: 0, z: 0 }, u = { x: 0, y: 0, z: 0 };
    for (const p of shares) {
      v += p.volume;
      at.x += p.x * p.volume; at.y += p.y * p.volume; at.z += p.z * p.volume;
      u.x += p.vx * p.volume; u.y += p.vy * p.volume; u.z += p.vz * p.volume;
    }
    if (!(v > 0)) return;
    for (const c of ['x', 'y', 'z'] as const) { at[c] /= v; u[c] /= v; }
    const m = shares[0].moisture;
    const size = Math.cbrt((3 * v) / (4 * Math.PI));
    l.half = ballHalf(size, l.flat);
    sprays.push(lumpBurst(at, size, l.flat, u, m, l.seed));
    l.crumbs += CRUMBS * dt * (size / 0.025) ** 2;
    if (l.crumbs < 1) return;
    const count = Math.floor(l.crumbs);
    l.crumbs -= count;
    const speed = Math.hypot(u.x, u.y, u.z);
    sprays.push({
      kind: 'sand', position: at, direction: speed > 1e-3 ? { x: u.x / speed, y: u.y / speed, z: u.z / speed } : { x: 0, y: -1, z: 0 },
      speed, spread: 0.12, count, size: 0.0018, radius: 0.8 * size, moisture: m,
    });
  }

  /** A share leaves its lump as crumbs: pushed out of it a little, a sheaf of its own from now on. */
  private shed(p: Parcel, middle: Vec3, sprays: SprayBurst[]): void {
    p.lump = null;
    const a = this.random() * 2 * Math.PI, up = this.random() - 0.5;
    const push = mix(0.15, 0.4, this.random());
    const dx = Math.cos(a), dz = Math.sin(a);
    p.x = middle.x + dx * 0.02; p.y = middle.y + up * 0.02; p.z = middle.z + dz * 0.02;
    p.vx += dx * push; p.vy += up * push; p.vz += dz * push;
    p.spread = 0.012;
    p.growth = growthOf(Math.hypot(p.vx, p.vy, p.vz), p.moisture);
    this.sheaf(p, sprays, true);
  }

  /** A lump breaks in two of about the same size, which drift apart; the new one is returned. */
  private split(l: Lump, shares: Parcel[]): Lump {
    const middle = { x: shares[0].x, y: shares[0].y, z: shares[0].z };
    const half = Math.floor(shares.length / 2);
    const flat = mix(0.45, 1, this.random());
    const other: Lump = { seed: (l.seed + 0.381) % 1, flat, half: l.half, crumbs: 0, next: mix(CRUMBLE[0], CRUMBLE[1], this.random()), landed: false };
    const a = this.random() * 2 * Math.PI, push = mix(0.1, 0.25, this.random());
    const dx = Math.cos(a), dz = Math.sin(a);
    for (let i = 0; i < shares.length; i++) {
      const p = shares[i];
      const s = i < half ? 1 : -1;
      if (i < half) p.lump = other;
      p.x = middle.x + s * dx * 0.01; p.y = middle.y; p.z = middle.z + s * dz * 0.01;
      p.vx += s * dx * push; p.vz += s * dz * push;
    }
    return other;
  }

  /**
   * The lumps a damp clod of `n` shares breaks into first: 4–10 of different size, each with where it starts in the
   * clod and how it drifts off (a few tenths of a metre a second, so they part within a fall of a decimetre);
   * `of[i]` is the lump of share i.
   */
  private lumps(o: SandLaunch, n: number, seed: number): { of: { lump: Lump; at: Vec3; drift: Vec3 }[] } {
    const count = Math.min(clamp(Math.round(o.volume / LUMP_VOLUME), LUMPS[0], LUMPS[1]), n);
    const weight = Array.from({ length: count }, () => 0.3 + this.random());
    const total = weight.reduce((s, w) => s + w, 0);
    const shares = weight.map(() => 1);
    for (let i = count; i < n; i++) {
      let u = this.random() * total, c = 0;
      while (c < count - 1 && u > weight[c]) { u -= weight[c]; c++; }
      shares[c]++;
    }
    const of: { lump: Lump; at: Vec3; drift: Vec3 }[] = [];
    for (let c = 0; c < count; c++) {
      const size = Math.cbrt((3 * shares[c] * o.volume) / (4 * Math.PI * n));
      const flat = mix(0.45, 1, this.random());
      const lump: Lump = { seed: (seed + 0.618 * (c + 1)) % 1, flat, half: ballHalf(size, flat), crumbs: 0, next: mix(CRUMBLE[0], CRUMBLE[1], this.random()), landed: false };
      const a = this.random() * 2 * Math.PI, out = mix(0.12, 0.35, this.random());
      const at = { x: Math.cos(a) * 0.4 * o.radius, y: (this.random() - 0.5) * 0.5 * o.radius, z: Math.sin(a) * 0.4 * o.radius };
      const drift = { x: Math.cos(a) * out, y: this.gauss() * 0.06, z: Math.sin(a) * out };
      for (let i = 0; i < shares[c]; i++) of.push({ lump, at, drift });
    }
    return { of };
  }

  /** First place from (x, z) onwards along (dx, dz) where no body lies on the sand. */
  private footOf(x: number, z: number, dx: number, dz: number): { x: number; z: number } {
    const n = Math.hypot(dx, dz);
    const ux = n > 1e-3 ? dx / n : 1, uz = n > 1e-3 ? dz / n : 0;
    for (let i = 0; i <= 14; i++) {
      const px = x + ux * 0.1 * i, pz = z + uz * 0.1 * i;
      const ground = this.physics.sample(px, pz).sand;
      if (!this.physics.castBody({ x: px, y: ground + 3, z: pz }, { x: 0, y: -1, z: 0 }, 2.98)) return { x: px, z: pz };
    }
    return { x: x + ux * 1.5, z: z + uz * 1.5 };
  }

  private random(): number {
    this.seed = (this.seed * 16807 + 0.1234567) % 1;
    const x = Math.sin(this.seed * 12.9898 + 78.233) * 43758.5453;
    return x - Math.floor(x);
  }

  private gauss(): number {
    return Math.sqrt(-2 * Math.log(1 - this.random() * 0.999)) * Math.cos(2 * Math.PI * this.random());
  }
}
