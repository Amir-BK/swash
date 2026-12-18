/**
 * Plans a splash over time. The GPU only knows single orders ("so many drops, like this,
 * now"); this file turns a stone hitting the water into the sequence that is seen in slow
 * motion: a crown that shoots up and tears, then the cavity closes and a jet rises.
 */
import type { SprayBurst, Vec3 } from '../../app/contracts.ts';
import type { Impulse } from '../../sim/Water.ts';

const G = 9.81;
/** Radius of the rising column relative to the stone. */
const JET_RADIUS = 0.24;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** Must match the constants in sim.wgsl. */
const enum Order { Crown, Jet, Fan, Drip, Sand, Mist, Veil, Sheaf, Heap }

export const ORDER_FLOATS = 28;
export const MAX_ORDERS = 96;
/** Crown films and jets that are drawn as surfaces: 5 vec4 each. */
export const SHEET_FLOATS = 20;
export const MAX_SHEETS = 24;

export interface StoneEntry {
  /** Where the stone meets the surface. */
  position: Vec3;
  /** m/s at that moment. */
  velocity: Vec3;
  /** Mean radius of the stone in metres. */
  radius: number;
  /** Water depth in metres. */
  depth: number;
}

/** An impulse for Water.addImpulse() that is due `delay` seconds after the contact. */
export interface TimedImpulse extends Impulse { delay: number }

export interface StoneSplash { burst: SprayBurst; impulses: TimedImpulse[] }

/** Speed of the crown for an impact speed, m/s. */
const crownSpeed = (impact: number): number => 0.62 * impact + 0.25;
/** Drops that a stone of this radius throws up when its crown leaves with `speed`. */
function crownDrops(radius: number, speed: number): number {
  const impact = Math.max((speed - 0.25) / 0.62, 0.2);
  return clamp(900 * (radius / 0.075) ** (radius < 0.075 ? 1.05 : 1.3) * (impact / 5) ** 1.2, 14, 6000);
}

/** Everything a stone does when it enters the water: drops for Spray, impulses for Water. */
export function stoneSplash(e: StoneEntry): StoneSplash {
  const { position: p, velocity: v, radius: r } = e;
  const side = Math.hypot(v.x, v.z);
  const impact = Math.hypot(v.y, 0.5 * side);
  const speed = crownSpeed(impact);
  const feed = clamp(e.depth / (0.8 * r), 0, 1);
  const tilt = { x: 0.32 * v.x, y: speed, z: 0.32 * v.z };
  const length = Math.hypot(tilt.x, tilt.y, tilt.z);
  // Kept just below the steepness at which the water solver starts to break and foam by itself:
  // twice as much turns a single stone into square metres of white water.
  const crater = Math.min(0.27 * r * Math.sqrt(impact / 4), 0.6 * e.depth);
  const close = collapseTime(r);
  // Small stones plop in cleanly, only heavy or fast ones drag air along.
  const white = clamp((r / 0.12) * (impact / 5) * feed, 0, 1);
  const push = 0.12 * side;
  const dir = side > 1e-3 ? { x: v.x / side, z: v.z / side } : { x: 0, z: 0 };
  return {
    burst: {
      kind: 'splash', position: { ...p }, direction: { x: tilt.x / length, y: tilt.y / length, z: tilt.z / length },
      speed, spread: 0.5, radius: r, count: Math.round(crownDrops(r, speed)), size: 0.0021 * Math.sqrt(r / 0.075),
    },
    impulses: [
      { delay: 0, x: p.x, z: p.z, radius: Math.max(1.35 * r, 0.085), lift: -crater, radial: clamp(0.11 * impact, 0.06, 0.65), pushX: dir.x * push, pushZ: dir.z * push, foam: 0.34 * white },
      { delay: close, x: p.x + v.x * 0.02, z: p.z + v.z * 0.02, radius: Math.max(1.0 * r, 0.075), lift: 0.7 * crater, radial: -clamp(0.04 * impact, 0.02, 0.2), foam: 0.38 * white },
      { delay: close + 2.2 * Math.sqrt(r / G), x: p.x, z: p.z, radius: Math.max(1.6 * r, 0.1), lift: -0.3 * crater, radial: 0.07, foam: 0.2 * white },
    ],
  };
}

/** Seconds until the cavity behind a stone closes; practically independent of its speed. */
export function collapseTime(radius: number): number { return 2.06 * Math.sqrt(radius / G); }

/**
 * Water running off something that was lifted out. Call every frame with the seconds since it
 * left the water; null means that nothing falls in this frame.
 */
export function dripBurst(position: Vec3, velocity: Vec3, radius: number, since: number, dt: number, random = Math.random): SprayBurst | null {
  const area = (radius / 0.1) ** 1.6;
  // First a curtain, then strings from the lowest points, then single drops.
  const rate = area * (1150 * Math.exp(-since / 0.16) + 110 * Math.exp(-since / 0.9) + 9 * Math.exp(-since / 6));
  const count = Math.floor(rate * dt + random());
  if (count < 1) return null;
  const speed = Math.hypot(velocity.x, velocity.y, velocity.z);
  const direction = speed > 0.02 ? { x: velocity.x / speed, y: velocity.y / speed, z: velocity.z / speed } : { x: 0, y: -1, z: 0 };
  return { kind: 'drip', position, direction, speed: Math.max(speed, 0.02), spread: clamp(1 - since / 0.9, 0, 0.85), count, size: 0.0025, radius };
}

/** Emission times 0..1 of the parcels whose age lies between `young` and `old`. */
function windowOf(age: number, duration: number, young: number, old: number): [number, number] | null {
  const from = clamp((age - old) / duration, 0, 1);
  const to = clamp((age - young) / duration, 0, 1);
  return to > from ? [from, to] : null;
}

interface Splash {
  seed: number; age: number; burst: SprayBurst;
  eject: number; fingers: number; low: number; high: number; drift: [number, number];
  sheet: number; jetStart: number; jetTime: number; jetSpeed: number; jetLife: number; tilt: [number, number]; end: number;
  owed: Record<'crown' | 'jet' | 'fine' | 'veil', number>;
}
interface Puff { age: number; time: number; owed: number; burst: SprayBurst; seed: number }

/**
 * Bursts with at least this share of a full crown's drops are objects hitting the water. They get
 * the whole sequence; feet, hands and swimmers ask for far fewer drops and get just those.
 */
const FULL_SPLASH = 0.13;
/** Seconds over which most of a burst leaves. */
const RELEASE = { splash: 0.04, sand: 0.05, drip: 0.15, sheaf: 0 } as const;
/**
 * A sheaf of sand is drawn by clouds of grains (SPRAY_SHEAF) and single grains or crumbs around them: this share
 * of its particles are clouds, dry and damp. Its grains cover the view as sand of this optical grain radius would, m: single
 * grains when dry, crumbs of many grains when damp.
 */
const SHEAF_CLOUDS = [0.3, 0.12] as const;
const OPTICAL_GRAIN = [0.00025, 0.0015] as const;
/** Bulk sand is this share grains. */
const SOLID = 0.6;
/** Of the particles of the sand in the hand this share are single grains or crumbs, dry and damp; the rest are patches of grains. */
const HEAP_GRAINS = [0.3, 0.35] as const;

export class Splashes {
  readonly orders = new Float32Array(MAX_ORDERS * ORDER_FLOATS);
  orderCount = 0;
  /** Particles ordered in this frame. */
  total = 0;
  readonly sheets = new Float32Array(MAX_SHEETS * SHEET_FLOATS);
  sheetCount = 0;
  /** Sheaves of sand ordered in this frame. */
  sheaves = 0;
  /** Replace for reproducible captures. */
  random: () => number = Math.random;
  private active: Splash[] = [];
  private puffs: Puff[] = [];
  /** Sand in the hand, for this frame only. */
  private heaps: SprayBurst[] = [];

  constructor(private readonly limit: number) {}

  get busy(): boolean { return this.active.length > 0 || this.puffs.length > 0; }

  clear(): void { this.active = []; this.puffs = []; this.heaps = []; this.orderCount = 0; this.total = 0; this.sheetCount = 0; this.sheaves = 0; }

  add(b: SprayBurst): void {
    if (b.count <= 0) return;
    if (b.kind === 'heap') { this.heaps.push(b); return; }
    const seed = this.random();
    if (b.kind === 'splash' && b.radius >= 0.004) {
      // A column ordered together with a splash: the sequence has its own, and at the right time.
      const near = (s: Splash): boolean => s.age < 0.2 && Math.hypot(s.burst.position.x - b.position.x, s.burst.position.z - b.position.z) < 2 * s.burst.radius + 0.1;
      if (b.spread < 0.25 && this.active.some(near)) return;
      const full = crownDrops(b.radius, b.speed);
      if (b.spread >= 0.25 && b.count >= FULL_SPLASH * full) { this.start({ ...b, count: Math.max(b.count, full) }, seed); return; }
    }
    this.puffs.push({ age: 0, time: b.release ?? RELEASE[b.kind], owed: 0, burst: b, seed });
  }

  private start(b: SprayBurst, seed: number): void {
    const { radius: r, speed } = b;
    const eject = clamp((4.2 * r) / Math.max(speed, 0.3), 0.04, 0.34);
    const up = Math.max(b.direction.y, 0.2);
    const impact = speed / 0.62;
    const jetTime = 1.5 * Math.sqrt(r / G);
    // Grows with the Froude number of the impact, but slower than the stone.
    const jetSpeed = 1.3 * Math.sqrt(G * r) * Math.max((impact * impact) / (G * r), 1) ** 0.26;
    const jetLife = jetTime + (0.95 * jetSpeed) / G + 0.08;
    const drift: [number, number] = [(b.direction.x / up) * speed * 0.8, (b.direction.z / up) * speed * 0.8];
    this.active.push({
      seed, age: 0, burst: b, eject,
      fingers: Math.round(clamp(8 + 34 * r + 1.5 * speed, 8, 24)),
      low: 0.94 + 0.10 * this.random(), high: 1.30 + 0.06 * this.random(),
      // Torn once it is stretched to about six times the radius, or when gravity pulls it apart.
      drift, sheet: clamp((6 * r) / Math.max(speed, 0.3), 0.045, 0.075 + 0.75 * Math.sqrt(r / G)), jetStart: collapseTime(r), jetTime, jetSpeed, jetLife,
      tilt: [drift[0] * 0.35 + Math.sin(seed * 50) * 0.06 * jetSpeed, drift[1] * 0.35 + Math.cos(seed * 50) * 0.06 * jetSpeed],
      end: collapseTime(r) + jetLife,
      owed: { crown: 0, jet: 0, fine: 0, veil: 0 },
    });
  }

  /** Advances by dt and fills `orders` and `sheets`. */
  collect(dt: number): void {
    this.orderCount = 0;
    this.total = 0;
    this.sheetCount = 0;
    this.sheaves = 0;
    // The sand in the hand first: it is drawn every frame, and nothing else may crowd it out.
    for (const b of this.heaps) this.heap(b, dt);
    this.heaps.length = 0;
    for (const s of this.active) this.splash(s, dt);
    for (const p of this.puffs) this.puff(p, dt);
    this.active = this.active.filter((s) => s.age < Math.max(s.end, s.eject + s.sheet));
    this.puffs = this.puffs.filter((p) => p.age < 6 * p.time);
  }

  private order(count: number, v: number[]): boolean {
    const n = Math.min(Math.floor(count), this.limit - this.total);
    if (n < 1 || this.orderCount >= MAX_ORDERS) return false;
    const o = this.orderCount++ * ORDER_FLOATS;
    this.orders.set(v, o);
    this.orders[o + 12] = this.total;
    this.orders[o + 13] = n;
    this.total += n;
    return true;
  }

  private splash(s: Splash, dt: number): void {
    const { burst: b } = s;
    const { position: p, radius: r } = b;
    const before = s.age;
    s.age += dt;
    const shape = [1.05 * r, b.speed, s.eject, s.fingers];
    const angles = [s.low, s.high, 0.34, s.seed];

    // Drops are torn from the sheet while it ages, the rim first. The window holds the parcels
    // that are old enough to open and young enough to be part of it.
    const torn = windowOf(s.age, s.eject, 0.25 * s.sheet, 0.95 * s.sheet);
    if (torn) {
      s.owed.crown += (b.count * 0.70 * dt) / (s.eject + 0.7 * s.sheet);
      const n = Math.floor(s.owed.crown);
      s.owed.crown -= n;
      this.order(n, [p.x, p.y, p.z, r, 0, 1, 0, torn[1], 1, b.size, 0.28, Order.Crown, 0, 0, s.seed, dt, ...shape, ...angles, ...s.drift, s.age, torn[0]]);
    }
    // Scraps of the film give a big splash its white body.
    const scraps = windowOf(s.age, s.eject, 0.05 * s.sheet, 0.8 * s.sheet);
    if (scraps) {
      s.owed.veil += (b.count * 0.075 * dt) / (s.eject + 0.75 * s.sheet);
      const n = Math.floor(s.owed.veil);
      s.owed.veil -= n;
      this.order(n, [p.x, p.y, p.z, r, 0, 1, 0, scraps[1], 0.16 + 0.5 * Math.sqrt(r / G) * Math.sqrt(b.speed / 3), 0.012 + 0.22 * r, 0.6, Order.Veil, 0, 0, s.seed + 0.13, dt, ...shape, ...angles, ...s.drift, s.age, scraps[0]]);
    }
    const fling = Math.min(dt, Math.max(0, 0.5 * s.eject - before)) / (0.5 * s.eject);
    if (fling > 0) {
      // Fine drops shoot out in the very first moment, flat and fast.
      s.owed.fine += b.count * 0.18 * fling;
      const fine = Math.floor(s.owed.fine);
      s.owed.fine -= fine;
      this.order(fine, [p.x, p.y + 0.2 * r, p.z, r, 0, 1, 0, b.speed * 1.1, 0.66, b.size * 0.45, 0.2, Order.Fan, 0, 0, s.seed + 0.31, dt, 0, 0, r, 0, 0, 0, 0, 0, ...s.drift, s.age, 0]);
      if (before === 0 && b.speed > 1.8 && r > 0.03) {
        const puffs = clamp(Math.round(r * b.speed * 14), 2, 14);
        this.order(puffs, [p.x, p.y + 0.6 * r, p.z, 0.9 * r, 0, 1, 0, b.speed * 0.62, 0.55, 0.45 * r + 0.03, 0, Order.Mist, 0, 0, s.seed + 0.57, dt, 0.08, 0, r, 0, 0, 0, 0, 0, s.drift[0] * 0.5, s.drift[1] * 0.5, s.age, 0]);
      }
    }

    const jetAge = s.age - s.jetStart;
    const column = [JET_RADIUS * r, s.jetSpeed, s.jetTime, s.seed];
    const split = jetAge > 0 ? windowOf(jetAge, s.jetTime, 0.35 * s.jetLife, 0.9 * s.jetLife) : null;
    if (split) {
      s.owed.jet += (b.count * 0.22 * dt) / (0.6 * s.jetLife);
      const n = Math.floor(s.owed.jet);
      s.owed.jet -= n;
      this.order(n, [p.x, p.y - 0.15 * r, p.z, 0, 0, 1, 0, split[1], 0, clamp(0.045 * r + 0.0008, 0.0014, 0.009), 0.12, Order.Jet, 0, 0, s.seed + 0.77, dt, ...column, s.tilt[0], s.tilt[1], 0, 0, r, 0, jetAge, split[0]]);
    }

    if (this.sheetCount < MAX_SHEETS && s.age < s.eject + s.sheet) {
      this.sheets.set([p.x, p.y, p.z, s.sheet, ...shape, ...angles, ...s.drift, s.age, 1, 0, r, 0, 0], this.sheetCount++ * SHEET_FLOATS);
    }
    if (this.sheetCount < MAX_SHEETS && jetAge > 0 && jetAge < s.jetLife) {
      this.sheets.set([p.x, p.y - 0.15 * r, p.z, s.jetLife, ...column, s.tilt[0], s.tilt[1], 0, s.seed, 0, 0, jetAge, 1, 1, r, 0, 0], this.sheetCount++ * SHEET_FLOATS);
    }
  }

  /**
   * The sand in the hand or a damp lump for this frame: patches of grains on the surface of a ball and single
   * grains or crumbs (see ORDER_HEAP in sim.wgsl). They live one frame; the next frame orders them again where
   * the hand is then, from the same seed, so a lump keeps its grains and those in the hand turn over smoothly.
   */
  private heap(b: SprayBurst, dt: number): void {
    const { position: p, direction: d } = b;
    const m = clamp(b.moisture ?? 0, 0, 1);
    const grains = HEAP_GRAINS[0] + (HEAP_GRAINS[1] - HEAP_GRAINS[0]) * clamp((m - 0.05) / 0.2, 0, 1);
    this.order(b.count, [p.x, p.y, p.z, b.radius, d.x, d.y, d.z, b.speed, b.size, m, grains, Order.Heap, 0, 0, b.seed ?? 0, dt, b.held ? 2 : 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  }

  private puff(q: Puff, dt: number): void {
    const { burst: b } = q;
    const { position: p, direction: d, radius: r, speed } = b;
    const before = q.age;
    q.age += dt;
    // Most at the beginning, then less and less. The last call hands out what is left.
    const gone = (age: number): number => (age >= 6 * q.time ? 1 : 1 - Math.exp(-age / q.time));
    q.owed += b.count * (gone(q.age) - gone(before));
    const count = Math.floor(q.owed + 1e-3);
    q.owed -= count;
    const place = [p.x, p.y, p.z, r, d.x, d.y, d.z, speed];
    const tail = (a: number, b2: number): number[] => [0, 0, q.seed, dt, a, b2, 0, 0, 0, 0, 0, 0, 0, 0, q.age, 0];
    if (b.kind === 'drip') this.order(count, [...place, b.spread, b.size, 0, Order.Drip, ...tail(0, 0)]);
    else if (b.kind === 'sand') {
      // A grain of the burst stands for a pinch of sand: six grains, or crumbs where it is damp.
      this.order(Math.min(count * 6, 1200), [...place, b.spread, b.size, b.moisture ?? -1, Order.Sand, ...tail(0, 0)]);
      // Its finest part hangs as a thin haze: a few wisps (mist marked as dust, see sim.wgsl) left
      // behind with a little of the handful's speed, which spread, drift with the wind and settle.
      if (b.dust && before === 0) {
        const wisps = clamp(Math.round(b.count / 50), 1, 4);
        this.order(wisps, [p.x, p.y, p.z, 0.6 * r, d.x, d.y, d.z, 0.12 * speed, 0.95, 0.5 * r + 0.02, 0, Order.Mist, 0, 0, q.seed + 0.41, dt, 0.16, 1, 0, 0, 0, 0, 0, 0, 0, 0, q.age, 0]);
      }
    } else if (b.kind === 'sheaf') {
      // All at once: the clouds and grains of one share of the sand, each cloud standing for an equal part of it.
      if (before > 0) return;
      const m = clamp(b.moisture ?? 0, 0, 1);
      // Damp, fewer clouds and more crumbs.
      const damp = clamp((m - 0.05) / 0.2, 0, 1);
      // Crumbs a damp lump loses are single crumbs only: clouds drawn out along their fall would read as dust.
      const clouds = b.crumbs ? 0 : Math.max(1, Math.round(b.count * (SHEAF_CLOUDS[0] + (SHEAF_CLOUDS[1] - SHEAF_CLOUDS[0]) * damp)));
      const grain = OPTICAL_GRAIN[0] + (OPTICAL_GRAIN[1] - OPTICAL_GRAIN[0]) * clamp((m - 0.04) / 0.2, 0, 1);
      // Projected area of the grains of one cloud: n grains of volume 4/3 π g³ cover π g² each.
      const cover = clouds > 0 ? (0.75 * SOLID * (b.volume ?? 0)) / (grain * clouds) : 0;
      if (this.order(b.count, [...place, b.spread, b.size, m, Order.Sheaf, 0, 0, q.seed, 0, cover, clouds / b.count, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])) this.sheaves++;
    }
    // Every sixth piece is a scrap of torn water, otherwise drops alone look like gravel.
    else this.order(count, [...place, b.spread, b.size, 0.3, Order.Fan, ...tail(0.17, clamp(0.009 + 0.07 * r + 0.003 * speed, 0.01, 0.06))]);
  }
}
