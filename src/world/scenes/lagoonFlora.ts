/**
 * The plants of the lagoon, grown on its ground as it was baked (scene_flora in lagoon.wgsl): a band of wood along
 * every shore, as on a coral island. Coconut palms stand along the beaches and lean out over the sand towards the
 * water; tamanu (Beach Calophyllum) are the big shade trees behind them; sea hibiscus, sea grape and screw pines
 * make the edge of the wood; beach morning glory creeps out over the dunes in front; ferns fill the shade near the
 * visitor. Behind the band the canopy of scene_far takes over.
 *
 * Dart throwing kind by kind, the tall ones first: each kind has the gap it keeps to the others and the part of the
 * ground it likes, in metres into the wood (negative on the sand in front of it) and from the water.
 */
import { DOMAIN } from '../../app/contracts.ts';
import { random } from '../layout.ts';
import type { FloraField, Planting } from './types.ts';

interface Kind {
  kinds: string[];
  /** Metres to the trunk of a neighbour of the same layer, and to any trunk for the ground layer. */
  gap: number;
  layer: 'canopy' | 'ground';
  /** 0..1, how much the kind likes this place: wood = metres into the wood, shore = metres from the water. */
  likes(wood: number, shore: number, x: number, z: number): number;
  scale: [number, number];
  /** Tries per gap squared of ground. */
  tries?: number;
  /** Metres from the rim it may stand inside the simulated square (default 0: not at all). */
  inside?: number;
  /** Radians off the vertical: [at the edge of the wood leaning to the water, inside]. */
  lean?: [number, number];
}

const band = (v: number, a: number, b: number, c: number, d: number): number =>
  Math.min(Math.max((v - a) / Math.max(b - a, 1e-6), 0), 1) * (1 - Math.min(Math.max((v - c) / Math.max(d - c, 1e-6), 0), 1));

/** Smooth patchiness 0..1, a few octaves of sines: clumps of creepers, open and dense parts of the wood. */
const patches = (x: number, z: number, k: number): number =>
  0.5 + 0.25 * Math.sin(x * 0.11 * k + Math.sin(z * 0.07 * k) * 2.1) * Math.sin(z * 0.13 * k + 1.3)
  + 0.25 * Math.sin((x + z) * 0.23 * k + Math.sin(x * 0.19 * k) * 1.7);

/** The visitor starts here (lagoon.ts view): ferns only where they can be seen up close. */
const VISITOR: [number, number] = [-30, 31];

/**
 * Planted by hand, before the darts: the plants beside the visitor's first view. Two palms at the left rim of the
 * square lean out over the beach and the water, so their fronds hang into the top of the picture; ferns at
 * their feet. Lean towards: radians in the xz plane.
 */
const HERO: { kind: string; x: number; z: number; scale: number; yaw: number; lean?: number; towards?: number }[] = [
  { kind: 'palm_a', x: -35.2, z: 21.5, scale: 1.02, yaw: 0.6, lean: 0.46, towards: -1.0 },
  { kind: 'palm_b', x: -35.6, z: 14.6, scale: 0.9, yaw: 2.3, lean: 0.55, towards: -1.32 },
  { kind: 'fern', x: -34.0, z: 23.4, scale: 2.4, yaw: 0.3 },
  { kind: 'fern', x: -35.0, z: 26.0, scale: 2.1, yaw: 2.0 },
  { kind: 'fern', x: -33.2, z: 33.0, scale: 2.5, yaw: 4.1 },
];

/**
 * Groves of palms along the shore, 0.1..1: dense in some stretches, thin in others, where the broadleaf trees come
 * down to the beach. Palms all along every shore stood as one even hedge on the far side of the basin.
 */
const groves = (x: number, z: number): number => Math.min(1, Math.max(0.1, patches(x + 40, z - 25, 0.42) * 2.2 - 0.6));

const KINDS: Kind[] = [
  // Palms first: they lean out of the wood over the sand, and stand alone on it here and there. Young ones among the
  // old, so that the crowns do not stand in one row at one height.
  {
    kinds: ['palm_a', 'palm_b'], gap: 4.2, layer: 'canopy', scale: [0.55, 1.3], inside: 7, lean: [0.42, 0.1], tries: 3,
    likes: (w, s, x, z) => (s < 9 ? 0 : (band(w, -7, -3, 1, 5) * 0.95 + band(w, 1, 5, 14, 24) * 0.1) * groves(x, z)),
  },
  // Tamanu, big round crowns behind the palms, and down at the edge of the wood where the palms leave room.
  {
    kinds: ['tamanu'], gap: 6.6, layer: 'canopy', scale: [0.8, 1.45], tries: 4,
    likes: (w, _s, x, z) => Math.max(band(w, 2, 6, 30, 40) * 0.95, band(w, -3, 0, 6, 10) * (1 - groves(x, z)) * 0.8),
  },
  { kinds: ['hibiscus'], gap: 5, layer: 'canopy', scale: [0.85, 1.35], tries: 3, likes: (w, s) => (s < 8 ? 0 : band(w, -2, 1, 8, 24) * 0.9 + band(w, 8, 12, 24, 32) * 0.3) },
  { kinds: ['seagrape'], gap: 4, layer: 'canopy', scale: [0.7, 1.15], tries: 3, likes: (w, s) => (s < 8 ? 0 : band(w, -5, -2, 4, 9) * 0.85) },
  { kinds: ['pandanus'], gap: 3.4, layer: 'canopy', scale: [0.8, 1.3], tries: 3, likes: (w, s) => (s < 7.5 ? 0 : band(w, -6, -3, 6, 12) * 0.55) },
  // Ground: creeper mats on the sand in front of the wood, ferns in its shade.
  {
    kinds: ['creeper'], gap: 1.7, layer: 'ground', scale: [0.9, 1.5], tries: 2, inside: 4,
    likes: (w, s, x, z) => (s < 6.5 ? 0 : band(w, -10, -6, 0, 2) * Math.max(0, patches(x, z, 1) * 1.6 - 0.45)),
  },
  {
    kinds: ['fern'], gap: 1.5, layer: 'ground', scale: [1.7, 2.6], tries: 2,
    likes: (w, _s, x, z) => band(w, -0.5, 1.5, 12, 18) * (1 - Math.min(1, Math.max(0, (Math.hypot(x - VISITOR[0], z - VISITOR[1]) - 70) / 50))) * 0.75,
  },
];

export function plantLagoon(field: FloraField, centre: [number, number], size: number): Planting[] {
  const r = random(20261217);
  const out: Planting[] = [];
  // Spatial hash of 8 m cells: trunks of either layer.
  const cells = new Map<number, { x: number; z: number; gap: number; layer: Kind['layer'] }[]>();
  const key = (i: number, j: number): number => (i + 4096) * 8192 + (j + 4096);
  const near = (x: number, z: number): { x: number; z: number; gap: number; layer: Kind['layer'] }[] => {
    const i = Math.floor(x / 8);
    const j = Math.floor(z / 8);
    const all = [];
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) all.push(...(cells.get(key(i + a, j + b)) ?? []));
    return all;
  };
  const half = DOMAIN / 2;
  for (const h of HERO) {
    const layer = KINDS.find((k) => k.kinds.includes(h.kind))!;
    out.push({ ...h, y: field.at(h.x, h.z)[0] });
    const c = key(Math.floor(h.x / 8), Math.floor(h.z / 8));
    if (!cells.has(c)) cells.set(c, []);
    cells.get(c)!.push({ x: h.x, z: h.z, gap: layer.gap, layer: layer.layer });
  }
  for (const k of KINDS) {
    const tries = Math.round(((size * size) / (k.gap * k.gap)) * (k.tries ?? 2));
    for (let t = 0; t < tries; t++) {
      const x = centre[0] + (r() - 0.5) * size;
      const z = centre[1] + (r() - 0.5) * size;
      const [ground, shore, wood, grows] = field.at(x, z);
      // Where the canopy rises among them (lagoon_planted) the plants thin out, rather than stopping at a line.
      if (grows < 0.1 || ground < 0.35) continue;
      // Inside the simulated square only near its rim: the beach is for the visitor.
      const rim = half - Math.max(Math.abs(x), Math.abs(z));
      if (rim > -0.5 && rim > (k.inside ?? -1)) continue;
      if (r() > k.likes(wood, shore, x, z) * grows) continue;
      const crowded = near(x, z).some((o) => {
        const gap = o.layer === k.layer ? (o.gap + k.gap) / 2 : 0.9;
        return (o.x - x) ** 2 + (o.z - z) ** 2 < gap * gap;
      });
      if (crowded) continue;
      const kind = k.kinds[Math.floor(r() * k.kinds.length)];
      // Most of middle size, a few small and a few tall.
      const u = r();
      const scale = k.scale[0] + (k.scale[1] - k.scale[0]) * (0.5 + 0.5 * Math.sign(u - 0.5) * Math.abs(2 * u - 1) ** 1.6);
      const p: Planting = { kind, x, y: ground, z, scale, yaw: r() * Math.PI * 2 };
      if (k.lean) {
        // Towards the water: down the distance to the shore.
        const e = 1.5;
        const gx = field.at(x + e, z)[1] - field.at(x - e, z)[1];
        const gz = field.at(x, z + e)[1] - field.at(x, z - e)[1];
        const edge = 1 - Math.min(1, Math.max(0, (wood + 2) / 8));
        p.towards = Math.atan2(-gz, -gx) + (r() - 0.5) * 0.9;
        p.lean = (k.lean[1] + (k.lean[0] - k.lean[1]) * edge) * (0.45 + 0.55 * r());
      }
      out.push(p);
      const c = key(Math.floor(x / 8), Math.floor(z / 8));
      if (!cells.has(c)) cells.set(c, []);
      cells.get(c)!.push({ x, z, gap: k.gap, layer: k.layer });
    }
  }
  return out;
}
