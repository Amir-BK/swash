/**
 * The lagoon: calm, clear water inside a low wooded island, open to the sea only through a narrow channel,
 * the surf breaking on the reef far beyond it. The ground is lagoon.wgsl. The swell setting is the swell of
 * the open sea: the reef lets about a seventh of it into the basin, which laps at the beach in small waves.
 */
import { Quaternion, Vector3 } from 'three/webgpu';
import { random, type Placement } from '../layout.ts';
import { farMapWgsl } from './farMap.ts';
import ground from './lagoon.wgsl?raw';
import { plantLagoon } from './lagoonFlora.ts';
import type { Scene } from './types.ts';

const FLORA_CENTRE: [number, number] = [25, -95];
const FLORA_SIZE = 600;

/** 1024 m around the lagoon, its land and wood baked at load (render/FarMap.ts). */
const FAR_MAP = { centre: [40, -90] as [number, number], size: 1024 };
const terrain = `${ground}\n${farMapWgsl(FAR_MAP)}\n`;

const shelter = /* wgsl */ `
// The reef keeps the open sea out of the basin. Out on the open sea beyond the edge of the reef (30 m off
// its shore, which runs along z = -190, see lagoon.wgsl) the swell is whole; over the reef flat it breaks
// down, and in the basin a seventh of it is left.
fn scene_shelter(xz: vec2f, heading: vec2f) -> f32 {
  let out = -190.0 - xz.y;
  return mix(0.14, 1.0, smoothstep(16.0, 40.0, out));
}
`;

type Ground = (x: number, z: number) => number;

/** The campfire's ring of stones, on the dry upper beach left of the visitor (world/camp draws the fire). */
const CAMP = { x: -25.5, z: 25.6 };
const RING = 0.62;
/** The log to sit on, behind the fire as seen from the water; yaw in radians. */
const BENCH = { x: CAMP.x - 1.1, z: CAMP.z + 1.45, yaw: 0.35 };

/** Where the ground along x = const comes down to `level`, searching from the back of the beach seawards. */
function contour(ground: Ground, x: number, level: number): number | null {
  for (let z = 30; z > -34; z -= 0.1) if (ground(x, z) < level) return z + 0.05;
  return null;
}

/**
 * Stones of the lagoon, laid out on the ground as it came out. Old reef rock comes through the sand here
 * and there, as on coral islands: a low group of dark, rounded boulders at the waterline on the right, half
 * in the water, a few single ones in the clear shallows in front, one at the back of the beach where the
 * trees will stand. Cobbles and pebbles along the waterline, a heavy one to drag beside the visitor.
 */
function layout(ground: Ground): Placement[] {
  const r = random(20261216);
  const out: Placement[] = [];
  const free = (x: number, z: number, size: number): boolean =>
    out.every((b) => Math.hypot(b.x - x, b.z - z) > 0.5 * (b.size + size) * 0.92 + 0.05);
  const at = (x: number, level: number, dz = 0): number | null => { const z = contour(ground, x, level); return z === null ? null : z + dz; };
  const put = (p: Omit<Placement, 'z'>, level: number, dz = 0): void => {
    const z = at(p.x, level, dz);
    if (z !== null && free(p.x, z, p.size)) out.push({ ...p, z } as Placement);
  };
  // The group on the right: the big ones out in the water, smaller ones up the beach.
  put({ kind: 'boulder', asset: 'boulder_turtle', x: 25.5, size: 2.3, yaw: 35, tilt: [-4, 6], sink: 0.5, fixed: true }, -0.35);
  put({ kind: 'boulder', asset: 'boulder_dome', x: 28.8, size: 1.9, yaw: 160, tilt: [5, -3], sink: 0.52, fixed: true }, -0.15);
  put({ kind: 'boulder', asset: 'boulder_black', x: 22.6, size: 1.4, yaw: 280, tilt: [3, 4], sink: 0.48, fixed: true }, -0.55);
  put({ kind: 'rock', asset: 'stone_loaf', x: 27.0, size: 0.75, yaw: 20, tilt: [6, -4], sink: 0.4, fixed: true }, 0.15);
  put({ kind: 'rock', asset: 'stone_block', x: 31.2, size: 0.8, yaw: 210, tilt: [-3, 7], sink: 0.42, fixed: true }, 0.05);
  put({ kind: 'rock', asset: 'stone_peak', x: 20.6, size: 0.5, yaw: 300, tilt: [4, 4], sink: 0.35, fixed: true }, -0.1);
  // Single ones in the clear shallows in front and to the left.
  put({ kind: 'boulder', asset: 'boulder_whale', x: 6.0, size: 1.2, yaw: 75, tilt: [3, -5], sink: 0.55, fixed: true }, -0.55);
  put({ kind: 'rock', asset: 'stone_loaf', x: 9.6, size: 0.6, yaw: 200, tilt: [-5, 3], sink: 0.45, fixed: true }, -0.3);
  put({ kind: 'rock', asset: 'stone_wedge', x: -3.5, size: 0.5, yaw: 120, tilt: [6, 2], sink: 0.45, fixed: true }, -0.45);
  put({ kind: 'boulder', asset: 'boulder_dome', x: -24.0, size: 1.3, yaw: 250, tilt: [-3, 5], sink: 0.5, fixed: true }, -0.4);
  // At the back of the beach, on the left.
  put({ kind: 'boulder', asset: 'boulder_whale', x: -26.0, size: 1.1, yaw: 60, tilt: [4, -3], sink: 0.42, fixed: true }, 0.9, 4);
  // The ring of the campfire: fist-sized stones carried up from the shore, half sunk into the sand.
  // Its own random numbers, so the cobbles below lie where they lay before.
  const q = random(2512);
  for (let i = 0; i < 9; i++) {
    const a = (i / 9) * Math.PI * 2 + 0.3 * (q() - 0.5);
    const d = RING * (0.94 + 0.12 * q());
    out.push({ kind: 'stone', x: CAMP.x + d * Math.cos(a), z: CAMP.z + d * Math.sin(a), size: 0.2 + 0.08 * q(), yaw: 360 * q(), tilt: [15 * (q() - 0.5), 15 * (q() - 0.5)], sink: 0.35, fixed: true });
  }
  // Cobbles and pebbles: most just above and below the calm waterline, densest in front of the visitor.
  for (let i = 0; i < 400 && out.length < 44; i++) {
    const x = -30 + 62 * r();
    if (r() < Math.min(0.8, Math.abs(x + 8) / 30)) continue;
    const t = r();
    const size = t < 0.15 ? 0.16 + 0.12 * r() : t < 0.5 ? 0.08 + 0.07 * r() : 0.035 + 0.04 * r();
    put({ kind: size > 0.085 ? 'stone' : 'pebble', x, size, yaw: 360 * r(), tilt: [20 * (r() - 0.5), 20 * (r() - 0.5)], sink: 0.24 + 0.18 * r() }, 0, 1.8 * (r() + r() - 1));
  }
  // Too heavy to lift, light enough to drag: on the damp sand right of the visitor. Last, so the rest keep their places.
  put({ kind: 'rock', asset: 'stone_peak', x: -11.4, size: 0.573, yaw: 70, tilt: [2, -3], sink: 0.11 }, 0.3);
  out.push(...campWood());
  return out;
}

/** A quaternion that turns the +z axis of a scan (the length of a branch) onto `dir`, rolled about it by `roll`. */
function along(dir: Vector3, roll: number): [number, number, number, number] {
  const q = new Quaternion().setFromUnitVectors(new Vector3(0, 0, 1), dir.clone().normalize()).multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), roll));
  return [q.x, q.y, q.z, q.w];
}

/**
 * The wood of the campfire, scanned (tools/assets/catalogue.mjs): dry branches leaning together over the ash, their
 * upper ends charred in the flames; more of them laid ready on the side away from the water; a bleached log to sit on.
 * The bed of ash and the flames are world/camp's.
 */
function campWood(): Placement[] {
  const r = random(1712);
  const out: Placement[] = [];
  // Two scans: a dry crooked branch (0.75 m, its centre of mass 0.305 m from the foot end) and a stout bleached
  // trunk (1.9 m, 0.875 m), cut to firewood length; both lie along their +z axis.
  const PIECES = [{ asset: 'driftwood', long: 1.9, foot: 0.875 }, { asset: 'branch_crooked', long: 0.75, foot: 0.305 }];
  for (let i = 0; i < 7; i++) {
    const piece = PIECES[i % 2];
    const a = (i / 7) * Math.PI * 2 + 0.3 * (r() - 0.5);
    const length = (piece.asset === 'driftwood' ? 0.6 : 0.7) + 0.1 * r();
    const s = length / piece.long;
    const reach = 0.36 + 0.05 * r();
    const foot = new Vector3(CAMP.x + reach * Math.cos(a), 0, CAMP.z + reach * Math.sin(a));
    const top = new Vector3(CAMP.x + 0.06 * Math.cos(a + 2.4), 0.52 + 0.08 * r(), CAMP.z + 0.06 * Math.sin(a + 2.4));
    const dir = top.clone().sub(foot).normalize();
    const c = foot.clone().addScaledVector(dir, piece.foot * s);
    out.push({ kind: 'wood', asset: piece.asset, x: c.x, z: c.z, size: length, turn: along(dir, Math.PI * 2 * r()), sink: 0.04, char: 0.85 + 0.15 * r(), fixed: true });
  }
  // Ready to burn: side by side on the sand behind the ring.
  for (let i = 0; i < 4; i++) {
    const piece = PIECES[(i + 1) % 2];
    const yaw = BENCH.yaw + 0.25 * (r() - 0.5) + (i === 3 ? 0.9 : 0);
    const dir = new Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    out.push({ kind: 'wood', asset: piece.asset, x: CAMP.x + 1.0 + 0.16 * i, z: CAMP.z + 0.6 - 0.05 * i + (i === 3 ? 0.35 : 0), size: 0.6 + 0.12 * r(), turn: along(dir, Math.PI * 2 * r()), sink: 0.3, fixed: true });
  }
  // The log to sit on: a fallen trunk the sea brought, its stump of a branch dug into the sand.
  out.push({ kind: 'wood', asset: 'driftwood_log', x: BENCH.x, z: BENCH.z, size: 2.2, yaw: (BENCH.yaw * 180) / Math.PI + 180, sink: 0.3, fixed: true });
  return out;
}

export const LAGOON: Scene = {
  id: 'lagoon',
  name: { de: 'Lagune', en: 'Lagoon' },
  blurb: { de: 'Ruhiges, klares Wasser hinter dem Riff', en: 'Calm, clear water behind the reef' },
  terrain,
  shelter,
  layout,
  scans: ['driftwood_log', 'driftwood', 'branch_crooked'],
  // At the back of the beach, behind the campfire, under the palms at the left rim: the sand curves away on the
  // left, the wooded headland stands on the right, the gap to the sea between them, the sun low on the left
  // in the evening.
  view: { eye: [-30, 3.1, 31], target: [12, 0.9, -60] },
  // Land all round, to the horizon; the trees reach about 20 m.
  reach: Infinity,
  top: 26,
  farMap: FAR_MAP,
  distantSurf: 0.35,
  // The band of wood along the shores (lagoon_planted in lagoon.wgsl) lies within about 270 m of (25, -95).
  flora: { centre: FLORA_CENTRE, size: FLORA_SIZE, plant: (field) => plantLagoon(field, FLORA_CENTRE, FLORA_SIZE) },
  // A coral island in the tropics: a high sun at noon, a short dusk; the clock runs three quarters of an hour behind
  // the sun. At half past five the sun stands some 15 degrees high behind the palms on the left, over the bay, and
  // lights the beach across the water: high enough that the sandy bed shows turquoise through the evening water
  // (at 5 degrees the basin turned olive, the far shore and the pale sky in its mirror outweighed the bed). The gold
  // comes from the grade. (From behind the visitor, the wood at the back put the whole beach in shade.)
  sky: { latitude: 14, noon: 12.5, south: 161 },
  mood: {
    // On the dry upper beach just left of the visitor, 0.85 m above the calm sea, with a driftwood log beside it.
    camp: { ...CAMP, bench: BENCH },
    // Along the back of the beach and in front of the wood, around the fire.
    fireflies: { count: 70, box: [-46, 25, 6, 42] },
    plankton: 1,
    fauna: 1,
    // Fair-weather cumulus over the warm island, in banks and fields: their tops catch the evening light.
    cumulus: 0.72,
    // Warm sand and wood: the light a little warmer by day, golden at a low sun.
    grade: { day: [1.04, 1.0, 0.94], low: [1.15, 1.01, 0.82] },
  },
};
