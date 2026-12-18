/**
 * The spawn menu's stones (key B): six sizes from a pebble to a boulder, each one scan at one size, so that the menu
 * can say what each weighs. Everything they need is made while loading (Spawner.prepare, before View.compile): the
 * shapes in the body pool and the sets that draw them. Spawning then only adds an instance and a rigid body, and
 * compiles nothing.
 *
 * A stone plops down in front of the visitor, where the view meets the ground when that is near, otherwise a little
 * ahead; heavier ones a little further away. At most MAX_SPAWNED stay: the next one takes the place of the oldest.
 * undo() (key Z, or the last entry of the menu) takes the last one away again; resetting the beach takes them all.
 * A stone taken away is gone for good: its rigid body, its slot in the body pool and its instance are given back, so
 * spawning and taking away can go on for as long as one plays.
 */
import { Euler, Matrix4, Quaternion, Vector3 } from 'three/webgpu';
import type { Body, Shape } from '../render/BodyPool.ts';
import { SolidSet } from '../render/Solids.ts';
import type { View } from '../render/View.ts';
import type { Physics } from '../physics/Physics.ts';
import { CARRY } from '../physics/Carry.ts';
import type { World } from '../sim/World.ts';
import type { Placement } from '../world/layout.ts';
import type { Placed, SolidAsset } from '../world/Scenery.ts';
import type { Vec3 } from './contracts.ts';
import type { Text } from './settings.ts';

export interface SpawnKind {
  id: string;
  label: Text;
  /** The scan it is made of; when that is not loaded (the stand-in stones), any of `kind`. */
  asset: string;
  kind: Placement['kind'];
  /** Longest side, metres. */
  size: number;
  /** Icon of the ring: SVG markup on the 32 unit grid of the tools (src/ui/icons.ts). */
  icon: string;
}

/**
 * A stone standing on the ground line: width and height in units of the 32 grid, and a lean of its top. Its body is
 * tinted, so that even the smallest one reads as a stone and not as a line.
 */
const outline = (w: number, h: number, lean = 0): string => {
  const l = 16 - w / 2, r = 16 + w / 2, b = 25.6, t = b - h;
  return `<svg viewBox="0 0 32 32"><path style="fill: currentColor; fill-opacity: 0.24" d="M${l} ${b}C${l} ${(b - h * 0.62).toFixed(2)} ${(16 - w * 0.3 + lean).toFixed(2)} ${t} ${(16 + lean).toFixed(2)} ${t}`
    + `S${r} ${(b - h * 0.55).toFixed(2)} ${r} ${b}Z"/><path d="M3.6 27.6h24.8"/></svg>`;
};

export const SPAWNS: readonly SpawnKind[] = [
  { id: 'pebble', label: { de: 'Kiesel', en: 'Pebble' }, asset: 'cobble_ochre', kind: 'stone', size: 0.09, icon: outline(9.4, 6, 0.4) },
  { id: 'cobble', label: { de: 'Handstein', en: 'Cobble' }, asset: 'cobble_egg', kind: 'stone', size: 0.17, icon: outline(12.4, 8, -0.6) },
  { id: 'stone', label: { de: 'Stein', en: 'Stone' }, asset: 'cobble_rose', kind: 'stone', size: 0.3, icon: outline(15.2, 10, 1) },
  { id: 'rock', label: { de: 'Brocken', en: 'Rock' }, asset: 'stone_peak', kind: 'rock', size: 0.5, icon: outline(18, 12.4, -1.4) },
  { id: 'bigRock', label: { de: 'Großer Brocken', en: 'Big rock' }, asset: 'stone_loaf', kind: 'rock', size: 0.9, icon: outline(21.6, 14.6, 1.2) },
  { id: 'boulder', label: { de: 'Findling', en: 'Boulder' }, asset: 'boulder_skull', kind: 'boulder', size: 1.3, icon: outline(24.8, 19, -1) },
];

/**
 * Spawned stones that stay at once; the next one takes the place of the oldest. Set from what they cost, measured in
 * docs/notes/spawned-stones.md: lying still they cost next to nothing, moving (landing, or rolled by the swash) they
 * cost the solver, and 100 of them still fit a frame on a mid-range computer.
 */
export const MAX_SPAWNED = 100;

export interface SpawnItem {
  id: string;
  label: Text;
  /** kg, as the physics weighs it. */
  mass: number;
  icon: string;
  /** Liftable without god mode; heavier ones the hands can only drag, or not move at all. */
  liftable: boolean;
}

interface Ready { kind: SpawnKind; asset: SolidAsset; shape: Shape; set: SolidSet; scale: number; mass: number; low: number }
interface Made { id: number; body: Body; ready: Ready }

const UP = new Vector3(0, 1, 0);

export class Spawner {
  private readonly made: Made[] = [];
  /** Stones spawned so far, for their turn and their look. */
  private serial = 0;

  private constructor(private readonly world: World, private readonly physics: Physics, private readonly ready: Map<string, Ready>) {}

  /**
   * While loading, before View.compile(): finds the scan of every kind, its shape in the pool (the scenery's where it
   * placed that scan), a set that draws it with room for MAX_SPAWNED, and weighs it. The sets are the spawner's own:
   * those of the scenery are as big as the scenery needs.
   */
  static prepare(world: World, view: View, physics: Physics, assets: readonly SolidAsset[], placed: readonly Placed[]): Spawner {
    const ready = new Map<string, Ready>();
    const shapes = new Map<string, Shape>();
    const sets = new Map<string, SolidSet>();
    for (const p of placed) if (!shapes.has(p.asset.id)) shapes.set(p.asset.id, p.shape);
    for (const kind of SPAWNS) {
      const asset = assets.find((a) => a.id === kind.asset) ?? assets.find((a) => a.kinds.includes(kind.kind)) ?? assets[0];
      if (!asset) continue;
      let shape = shapes.get(asset.id);
      if (!shape) shapes.set(asset.id, (shape = world.pool.addShape(asset.lods, asset.low)));
      let set = sets.get(asset.id);
      if (!set) sets.set(asset.id, (set = view.solids.add(new SolidSet(asset.lods, asset.material, shape.radius, MAX_SPAWNED))));
      const scale = kind.size / asset.size;
      // Lowest point of the hull below its origin, for a stone that stands upright: how high it has to start.
      let low = 0;
      for (let i = 1; i < asset.hull.length; i += 3) low = Math.min(low, asset.hull[i] * scale);
      ready.set(kind.id, { kind, asset, shape, set, scale, mass: physics.rockMass(asset.hull, scale), low });
    }
    return new Spawner(world, physics, ready);
  }

  /** What the menu offers, in the order of SPAWNS. */
  get items(): SpawnItem[] {
    return [...this.ready.values()].map(({ kind, mass }) => ({ id: kind.id, label: kind.label, mass, icon: kind.icon, liftable: mass <= CARRY.maxMass }));
  }

  /** The stones spawned so far that are still there, oldest first: their body numbers. */
  get bodies(): number[] { return this.made.map((m) => m.id); }

  /**
   * Drops a stone of kind `id` in front of the eye that looks along `forward`. Returns its body number, or -1 for an
   * unknown kind, or when the body pool is full.
   */
  spawn(id: string, eye: Vec3, forward: Vec3): number {
    const ready = this.ready.get(id);
    if (!ready) return -1;
    const { physics, world } = this;
    const { kind, scale, low } = ready;
    const flat = Math.hypot(forward.x, forward.z);
    const fx = flat > 1e-3 ? forward.x / flat : 0, fz = flat > 1e-3 ? forward.z / flat : -1;
    // Clear of the visitor's feet, yet within reach of the hands; a big stone further away than a small one.
    const near = 0.75 + 0.7 * kind.size, far = 2.4 + 1.2 * kind.size;
    const ground = physics.pickGround(eye, forward, far * 3);
    const along = ground ? Math.hypot(ground.point.x - eye.x, ground.point.z - eye.z) : far;
    const d = Math.min(far, Math.max(near, along));
    const x = eye.x + fx * d, z = eye.z + fz * d;
    // On the sand, or on what lies there already, and from a little height, so that it plops down.
    const g = physics.sample(x, z);
    let floor = g.sand;
    const top = physics.castBody({ x, y: Math.max(eye.y, floor + 3 + kind.size), z }, { x: 0, y: -1, z: 0 }, 6 + kind.size);
    if (top) floor = Math.max(floor, top.point.y);
    const y = floor - low + 0.12 + 0.1 * kind.size;
    const n = this.serial++;
    const turn = new Quaternion().setFromAxisAngle(UP, 2.4 * n + Math.atan2(fx, fz));
    turn.multiply(new Quaternion().setFromEuler(new Euler(0.12 * Math.sin(n), 0, 0.1 * Math.cos(1.7 * n))));
    const matrix = new Matrix4().compose(new Vector3(x, y, z), turn, new Vector3(scale, scale, scale));
    // The oldest goes when there are enough, never the one in the hands.
    if (this.made.length >= MAX_SPAWNED) {
      const i = this.made.findIndex((m) => m.id !== physics.held);
      if (i >= 0) this.retire(i);
    }
    if (world.pool.full || ready.set.full) return -1;
    const body = world.pool.addBody(ready.shape, matrix);
    ready.set.add(body, [(0.37 * n) % 1, scale, kind.size, 0]);
    const stone = { id: physics.addBody({ kind: 'rock', points: ready.asset.hull, matrix, body }), body, ready };
    this.made.push(stone);
    return stone.id;
  }

  /** Takes a spawned stone out of the world for good (from the hands as well) and gives back all it held. */
  private retire(i: number): void {
    const [stone] = this.made.splice(i, 1);
    stone.ready.set.remove(stone.body);
    this.physics.destroyBody(stone.id);
  }

  /** Takes the stone spawned last away again (from the hands as well); false when there is none. */
  undo(): boolean {
    if (!this.made.length) return false;
    this.retire(this.made.length - 1);
    return true;
  }

  /** Spawned stones that are still there. */
  get count(): number { return this.made.length; }

  /** Takes every spawned stone away, as the reset of the beach does. */
  clear(): void {
    while (this.made.length) this.retire(0);
  }
}
