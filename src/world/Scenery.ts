/** Puts the stones of the layout onto the beach: raw shapes, visible instances and, through a callback, rigid bodies. */
import { Matrix4, Quaternion, Vector3, Euler, type BufferGeometry, type NodeMaterial } from 'three/webgpu';
import { DOMAIN } from '../app/contracts.ts';
import { downloadFloats } from '../gpu/download.ts';
import type { Body, Shape } from '../render/BodyPool.ts';
import { SolidSet } from '../render/Solids.ts';
import type { View } from '../render/View.ts';
import type { World } from '../sim/World.ts';
import { LAYOUT, random, type Placement } from './layout.ts';

export interface SolidAsset {
  id: string;
  kinds: Placement['kind'][];
  /** Finest first, in the units of the asset. */
  lods: BufferGeometry[];
  /** Coarse closed mesh for the maps of solids. */
  low: BufferGeometry;
  /** Points of the convex hull, xyz. */
  hull: Float32Array;
  /** Longest dimension in the units of the asset. */
  size: number;
  /** Range of scales at which the surface detail still looks right. */
  scales?: [number, number];
  material: NodeMaterial;
}

/** `set` draws the instances of the asset; more bodies of the same scan can be added to it. */
export interface Placed { body: Body; asset: SolidAsset; shape: Shape; scale: number; placement: Placement; set: SolidSet }

/**
 * Strength of algae on a stone, iData.w: they only grow where the water stays, so on stones whose foot lies below
 * the calm sea (elevation 0), not on those the swash only reaches now and then. Pebbles roll too much for any.
 */
function algae(p: Placement, bed: number): number {
  if (p.kind === 'pebble' || p.kind === 'shell' || p.kind === 'wood') return 0;
  const t = Math.min(1, Math.max(0, (0.12 - bed) / 0.42));
  return t * t * (3 - 2 * t);
}

/** Where the stones lie: fixed, or worked out on the undisturbed ground (metres above datum at x, z). */
export type Layout = Placement[] | ((ground: (x: number, z: number) => number) => Placement[]);

export async function placeScenery(world: World, view: View, assets: SolidAsset[], layout: Layout = LAYOUT): Promise<Placed[]> {
  const { device, pool } = world;
  const n = world.sand.size;
  const heights = await downloadFloats(device, world.sand.height.read);
  const ground = (x: number, z: number): number => {
    const i = Math.min(n - 1, Math.max(0, Math.floor((x / DOMAIN + 0.5) * n)));
    const j = Math.min(n - 1, Math.max(0, Math.floor((z / DOMAIN + 0.5) * n)));
    return heights[j * n + i];
  };
  const list = typeof layout === 'function' ? layout(ground) : layout;
  const shapes = new Map<string, { shape: Shape; set: SolidSet }>();
  const pick = random(7);
  const placed: Placed[] = [];
  for (const p of list) {
    // A named scan if it is loaded, otherwise any of the size class (the stand-ins have other names).
    const named = p.asset ? assets.filter((a) => a.id === p.asset) : [];
    const kind = named.length ? named : assets.filter((a) => a.kinds.includes(p.kind));
    if (!kind.length) continue;
    // A scan blown up or shrunk too far shows grains of the wrong size: prefer shapes that fit.
    const stretch = (a: SolidAsset): number => { const s = p.size / a.size; const [lo, hi] = a.scales ?? [0, Infinity]; return s < lo ? lo / s : s > hi ? s / hi : 1; };
    const best = Math.min(...kind.map(stretch));
    const fitting = kind.filter((a) => stretch(a) <= best * 1.0001);
    const asset = fitting[Math.floor(pick() * fitting.length)];
    let known = shapes.get(asset.id);
    if (!known) {
      const shape = pool.addShape(asset.lods, asset.low);
      known = { shape, set: view.solids.add(new SolidSet(asset.lods, asset.material, shape.radius, 96)) };
      shapes.set(asset.id, known);
    }
    const scale = p.size / asset.size;
    const turn = p.turn ? new Quaternion(...p.turn).normalize()
      : new Quaternion().setFromEuler(new Euler(((p.tilt?.[0] ?? 0) * Math.PI) / 180, ((p.yaw ?? 0) * Math.PI) / 180, ((p.tilt?.[1] ?? 0) * Math.PI) / 180, 'YXZ'));
    // Lower the stone until the wanted share of its height is below the sand. On a slope the lowest sand under the
    // foot counts, so that no gap opens on the side towards the sea.
    const points: Vector3[] = [];
    let low = Infinity;
    let high = -Infinity;
    for (let i = 0; i < asset.hull.length; i += 3) {
      const v = new Vector3(asset.hull[i], asset.hull[i + 1], asset.hull[i + 2]).applyQuaternion(turn).multiplyScalar(scale);
      points.push(v);
      low = Math.min(low, v.y);
      high = Math.max(high, v.y);
    }
    const sink = p.sink ?? 0.2;
    const cut = low + (high - low) * sink;
    let bed = ground(p.x, p.z);
    for (const v of points) if (v.y <= cut) bed = Math.min(bed, ground(p.x + v.x, p.z + v.z));
    const y = bed - low - (high - low) * sink;
    const matrix = new Matrix4().compose(new Vector3(p.x, y, p.z), turn, new Vector3(scale, scale, scale));
    const body = pool.addBody(known.shape, matrix, { fixed: p.fixed ?? false });
    // iData.w: algae on stones, or, negative, how far a piece of wood has burnt (rock_solid).
    known.set.add(body, [pick(), scale, p.size, p.char ? -p.char : algae(p, bed)]);
    placed.push({ body, asset, shape: known.shape, scale, placement: p, set: known.set });
  }
  // Laid out, not dropped: the next sand step takes the sand out of the stones without pushing up a rim.
  world.sand.settle();
  return placed;
}
