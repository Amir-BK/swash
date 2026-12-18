/**
 * Where everything lies when the visitor arrives. Composed for the opening view from (-4, 1.7, 1.5) towards
 * (3, -0.2, -5), with the sun low on the left:
 *   - right of the centre, on the upper beach, a group of pale granite boulders, the swash reaching their feet;
 *   - beyond it a line of boulders that recedes along the shore to the east;
 *   - in the centre the open swash with one rock in it, and further out two rocks that the waves break on;
 *   - on the left darker rocks that always stand in the water;
 *   - stones of all sizes along the waterline, densest near the boulders and in front of the visitor;
 *   - just out of the picture on the right, one heavy stone to drag.
 * Light granite lies up the beach, darker stone in the water. Large stones sit deep in the sand.
 */
export interface Placement {
  /** Size class; the library picks a scan unless `asset` names one. Wood is always named. */
  kind: 'boulder' | 'rock' | 'stone' | 'pebble' | 'shell' | 'wood';
  asset?: string;
  x: number;
  z: number;
  /** Longest dimension in metres. */
  size: number;
  yaw?: number;
  /** Tilt in degrees around x and z. */
  tilt?: [number, number];
  /** Full turn as a quaternion (x, y, z, w), in place of yaw and tilt: wood leaning into a fire. */
  turn?: [number, number, number, number];
  /** Wood only: 0..1, how far it has burnt at its +z end (rock_solid in world/rocks/rockMaterial.ts). */
  char?: number;
  /** Share of the height that is buried, 0..1. */
  sink?: number;
  /** Never moves. Everything else belongs to the physics. */
  fixed?: boolean;
}

const BIG: Placement[] = [
  // The group right of the centre: a beige dome, a pale whale behind it, a darker boulder where the water comes.
  { kind: 'boulder', asset: 'boulder_dome', x: 2.9, z: -1.3, size: 2.8, yaw: 205, tilt: [3, -4], sink: 0.42, fixed: true },
  { kind: 'boulder', asset: 'boulder_whale', x: 6.0, z: -0.6, size: 2.6, yaw: 110, tilt: [-4, 3], sink: 0.44, fixed: true },
  { kind: 'boulder', asset: 'boulder_skull', x: 2.0, z: -3.1, size: 1.35, yaw: 30, tilt: [6, 4], sink: 0.36, fixed: true },
  { kind: 'rock', asset: 'stone_loaf', x: 4.4, z: -3.0, size: 0.75, yaw: 300, tilt: [5, -6], sink: 0.3, fixed: true },
  { kind: 'rock', asset: 'stone_block', x: 1.3, z: -0.4, size: 0.5, yaw: 80, tilt: [-7, 5], sink: 0.3, fixed: true },
  // One rock in the open swash.
  { kind: 'rock', asset: 'stone_peak', x: -0.6, z: -3.4, size: 0.55, yaw: 150, tilt: [8, -5], sink: 0.28, fixed: true },
  // Further out, where the waves break.
  { kind: 'boulder', asset: 'boulder_black', x: 4.6, z: -9.6, size: 1.9, yaw: 60, tilt: [-5, 7], sink: 0.3, fixed: true },
  { kind: 'boulder', asset: 'boulder_split', x: 7.2, z: -8.2, size: 2.6, yaw: 340, tilt: [4, 3], sink: 0.3, fixed: true },
  // Left: rocks that always stand in the water.
  { kind: 'boulder', asset: 'boulder_turtle', x: -1.6, z: -7.2, size: 2.0, yaw: 120, tilt: [-5, 8], sink: 0.3, fixed: true },
  { kind: 'boulder', asset: 'boulder_slab', x: -2.6, z: -11.0, size: 2.8, yaw: 250, tilt: [6, 3], sink: 0.2, fixed: true },
  // Along the shore to the east.
  { kind: 'boulder', asset: 'boulder_skull', x: 9.6, z: -0.6, size: 1.6, yaw: 200, tilt: [-8, 2], sink: 0.38, fixed: true },
  { kind: 'boulder', asset: 'boulder_split', x: 12.7, z: 0.6, size: 2.3, yaw: 80, tilt: [3, 8], sink: 0.42, fixed: true },
  { kind: 'boulder', asset: 'boulder_turtle', x: 16.4, z: 2.3, size: 1.6, yaw: 15, tilt: [7, -3], sink: 0.36, fixed: true },
  { kind: 'boulder', asset: 'boulder_whale', x: 19.4, z: 4.4, size: 2.6, yaw: 280, tilt: [-3, 5], sink: 0.45, fixed: true },
  // West, for the walk the other way.
  { kind: 'boulder', asset: 'boulder_slab', x: -10.4, z: -8.6, size: 2.6, yaw: 160, tilt: [5, 5], sink: 0.22, fixed: true },
  { kind: 'boulder', asset: 'boulder_black', x: -12.4, z: -5.2, size: 1.7, yaw: 20, tilt: [-4, -7], sink: 0.3, fixed: true },
  { kind: 'boulder', asset: 'boulder_dome', x: -12.2, z: 3.4, size: 3.0, yaw: 330, tilt: [4, 2], sink: 0.45, fixed: true },
  { kind: 'boulder', asset: 'boulder_skull', x: -9.4, z: 2.4, size: 1.4, yaw: 240, tilt: [-6, 6], sink: 0.38, fixed: true },
  { kind: 'rock', asset: 'stone_wedge', x: -7.6, z: -2.6, size: 0.65, yaw: 45, tilt: [6, -8], sink: 0.3, fixed: true },
];

/** A few stones placed by hand in front of the visitor, on the wet sand and in the swash. */
const NEAR: Placement[] = [
  { kind: 'stone', x: -1.6, z: -0.4, size: 0.24, yaw: 40, tilt: [8, -6], sink: 0.3 },
  { kind: 'stone', x: 0.3, z: -0.1, size: 0.3, yaw: 200, tilt: [-5, 4], sink: 0.32 },
  { kind: 'stone', x: -0.7, z: -1.8, size: 0.16, yaw: 300, sink: 0.3 },
  { kind: 'stone', x: -2.6, z: -1.6, size: 0.12, yaw: 90, sink: 0.3 },
  { kind: 'pebble', x: -1.1, z: -0.9, size: 0.06, yaw: 10, sink: 0.25 },
  { kind: 'pebble', x: -2.0, z: -0.2, size: 0.05, yaw: 140, sink: 0.25 },
];

/** Deterministic random numbers, so every visitor finds the same beach. */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Elevation 0 of the initial beach, roughly: the beach is a low headland that bends back at both ends. */
const shore = (x: number): number => -2.8 + 0.022 * (x - 3) ** 2;

/** Loose stones: in groups at the feet of the boulders, single ones along the waterline, fewer the farther they are. */
function loose(): Placement[] {
  const r = random(20261215);
  const out: Placement[] = [];
  const free = (x: number, z: number, size: number): boolean =>
    [...BIG, ...NEAR, ...out].every((b) => Math.hypot(b.x - x, b.z - z) > 0.5 * (b.size + size) * 0.92 + 0.04);
  const add = (p: Placement): void => { if (free(p.x, p.z, p.size)) out.push(p); };
  // Most are small: stones of 0.2..0.34 m are rare, pebbles are many.
  const size = (): number => { const t = r(); return t < 0.12 ? 0.2 + 0.14 * r() : t < 0.45 ? 0.09 + 0.1 * r() : 0.035 + 0.05 * r(); };
  const stone = (x: number, z: number, s: number): Placement =>
    ({ kind: s > 0.085 ? 'stone' : 'pebble', x, z, size: s, yaw: 360 * r(), tilt: [20 * (r() - 0.5), 20 * (r() - 0.5)], sink: 0.22 + 0.2 * r() });
  for (let i = 0; i < 400 && out.length < 44; i++) {
    const x = -15 + 32 * r();
    // Densest in front of the visitor, thinning out along the beach.
    if (r() < Math.min(0.85, Math.abs(x - 1.5) / 15)) continue;
    // Across the beach from knee deep water up to where the swash ends, most near the calm waterline.
    const z = shore(x) + 2.4 * (r() + r() - 1) + 0.6;
    add(stone(x, z, size()));
  }
  // Groups at the feet of the boulders on the beach and in the swash, mostly on the side of the sea.
  for (const b of BIG.filter((p) => p.kind === 'boulder' && p.z > shore(p.x) - 1.5)) {
    const n = b.size > 2 ? 5 : 3;
    for (let i = 0; i < n; i++) {
      const a = Math.PI * (1.15 + 0.7 * r() + (r() < 0.3 ? 1 : 0));
      const d = 0.5 * b.size * (0.95 + 0.55 * r());
      add(stone(b.x + Math.cos(a) * d, b.z + Math.sin(a) * d, 0.06 + 0.24 * r() * r()));
    }
  }
  return out;
}

/**
 * A pale stone of 85 kg on the damp sand where the highest waves end, two metres to the right of the visitor
 * and just outside the opening view: too heavy to lift, light enough to drag. A metre and a half further up
 * the beach the sand is dry, and there it gets stuck. Last in the list, so every stone before it keeps its place.
 */
const HEAVY: Placement[] = [
  { kind: 'rock', asset: 'stone_peak', x: -2.0, z: 2.45, size: 0.573, yaw: 125, tilt: [2, -3], sink: 0.11 },
];

export const LAYOUT: Placement[] = [...BIG, ...NEAR, ...loose(), ...HEAVY];
