/** Pictures of the lab page. */
import type { Rock, RockLibrary, SizeClass } from '../../src/world/rocks/RockLibrary.ts';
import type { Put, Stage } from './stage.ts';

export interface ViewOptions extends Put { id?: string; sizeClass?: SizeClass; distance?: number; height?: number }
export interface Shot { eye: [number, number, number]; target: [number, number, number]; fov?: number }
type View = (library: RockLibrary, stage: Stage, o: ViewOptions) => Shot;

/** Places a row centred on x = 0 with gaps that fit the sizes. */
function row(stage: Stage, rocks: readonly Rock[], z: number, put: (r: Rock, i: number) => Put, gap = 0.22): number {
  const widths = rocks.map((r, i) => Math.max(r.dimensions[0], r.dimensions[2]) * (put(r, i).scale ?? 1) * (1 + gap));
  let x = -widths.reduce((a, b) => a + b, 0) / 2;
  const total = -2 * x;
  rocks.forEach((r, i) => {
    stage.put(r, { ...put(r, i), x: x + widths[i] / 2, z });
    x += widths[i];
  });
  return total;
}

const seeded = (i: number): number => (i * 0.381966 + 0.21) % 1;
const natural = (r: Rock): Put => (r.sizeClass === 'large' ? { sink: 0.14 } : r.sizeClass === 'medium' ? { sink: 0.1 } : { pose: 0, sink: r.sizeClass === 'shell' ? 0.03 : 0.08 });

export const VIEWS: Record<string, View> = {
  /** Everything, each stone at its natural size. */
  overview(library, stage) {
    row(stage, library.byClass('large'), -8.5, (r, i) => ({ ...natural(r), yaw: i * 47, seed: seeded(i), label: r.id }), 0.1);
    row(stage, [...library.byClass('medium'), ...library.byClass('wood')], -3.4, (r, i) => ({ ...natural(r), yaw: 30 + i * 70, seed: seeded(i + 9), label: r.id }), 0.5);
    row(stage, library.byClass('small'), -1.75, (r, i) => ({ ...natural(r), yaw: i * 50, seed: seeded(i + 17), label: r.id }), 0.45);
    row(stage, library.byClass('shell'), -0.95, (r, i) => ({ ...natural(r), yaw: i * 40, label: r.id }), 1.4);
    row(stage, library.pebbles, -0.72, (r, i) => ({ ...natural(r), yaw: i * 40, seed: seeded(i) }), 0.5);
    return { eye: [0, 1.75, 1.6], target: [0, 0.35, -4.5], fov: 62 };
  },
  /** One size class, dry in front, wet behind. */
  class(library, stage, o) {
    const rocks = library.byClass(o.sizeClass ?? 'large');
    const big = Math.max(...rocks.map((r) => r.size));
    const put = (wet: number) => (r: Rock, i: number): Put => ({ ...natural(r), yaw: i * 47 + (o.yaw ?? 0), seed: seeded(i), wet, label: wet ? undefined : r.id });
    const width = row(stage, rocks, 0, put(0));
    row(stage, rocks, -1.25 * big, put(o.wet ?? 2));
    const d = width * 0.62 * (o.distance ?? 1);
    return { eye: [0, d * (o.height ?? 0.42), d * 0.92], target: [0, big * 0.08, -0.5 * big], fov: 50 };
  },
  /** One stone dry next to the same stone wet. */
  close(library, stage, o) {
    const r = library.get(o.id ?? library.rocks[0].id);
    const s = r.size * (o.scale ?? 1);
    const base: Put = { ...natural(r), ...o };
    stage.put(r, { ...base, x: -0.56 * s, wet: 0 });
    stage.put(r, { ...base, x: 0.56 * s, wet: o.wet ?? 2 });
    const d = s * (o.distance ?? 1.25);
    return { eye: [0, s * (o.height ?? 0.55), d], target: [0, s * 0.22, 0], fov: 60 };
  },
  /** One stone alone. */
  single(library, stage, o) {
    const r = library.get(o.id ?? library.rocks[0].id);
    const s = r.size * (o.scale ?? 1);
    stage.put(r, { ...natural(r), ...o });
    const d = s * (o.distance ?? 1.1);
    return { eye: [0, s * (o.height ?? 0.5), d], target: [0, s * 0.25, 0], fov: 60 };
  },
  /** Four sides, two of them upside down. */
  turned(library, stage, o) {
    const r = library.get(o.id ?? library.rocks[0].id);
    const s = r.size;
    [[0, 0], [90, 0], [180, 0], [270, 0]].forEach((tilt, i) => stage.put(r, { ...o, tilt: tilt as [number, number], yaw: i * 90, sink: 0.03, x: (i - 1.5) * s * 1.1 }));
    return { eye: [0, s * 1.1, s * 2.9], target: [0, s * 0.3, 0], fov: 55 };
  },
  /** All levels of detail, shaded and as wires. */
  lods(library, stage, o) {
    const r = library.get(o.id ?? library.rocks[0].id);
    const s = r.size;
    const n = r.lods.length;
    r.lods.forEach((g, i) => {
      const x = (i - (n - 1) / 2) * s * 1.15;
      stage.put(r, { ...natural(r), ...o, lod: i, x, z: 0, label: `LOD ${i}: ${g.getIndex()!.count / 3} triangles` });
      stage.put(r, { ...natural(r), ...o, lod: i, x, z: -1.2 * s, mode: 'wire' });
    });
    return { eye: [0, s * 1.5, s * 2.4], target: [0, s * 0.15, -0.5 * s], fov: 55 };
  },
  /** Collision hulls around the stones, closed low meshes behind. */
  hulls(library, stage, o) {
    const rocks = library.byClass(o.sizeClass ?? 'large');
    const big = Math.max(...rocks.map((r) => r.size));
    const width = row(stage, rocks, 0, (r) => ({ ...natural(r), mode: 'hull', label: `${r.id}\n${r.hull.length / 3} points` }));
    row(stage, rocks, -1.2 * big, (r) => ({ ...natural(r), mode: 'low' }));
    const d = width * 0.62;
    return { eye: [0, d * 0.45, d * 0.92], target: [0, big * 0.05, -0.5 * big], fov: 50 };
  },
  /** Half under water, with growth. */
  sea(library, stage, o) {
    const r = library.get(o.id ?? library.rocks[0].id);
    const s = r.size * (o.scale ?? 1);
    const h = r.dimensions[1] * (o.scale ?? 1);
    stage.put(r, { ...natural(r), sink: 0.14, ...o, algae: o.algae ?? 1, water: h * 0.45, wet: o.wet ?? 0.68 });
    const d = s * (o.distance ?? 1.1);
    return { eye: [0, s * (o.height ?? 0.45), d], target: [0, s * 0.22, 0], fov: 60 };
  },
  /** Pebbles and shells scattered like on a beach. */
  scatter(library, stage, o) {
    const pool = [...library.pebbles, ...library.byClass('shell')];
    for (let i = 0; i < 130; i++) {
      const a = i * 2.399963, d = 0.045 * Math.sqrt(i + 0.6) * (1 + 0.35 * Math.sin(i * 7.1));
      const r = pool[i % 11 === 5 ? 16 + (Math.floor(i / 11) % library.byClass('shell').length) : i % 16];
      stage.put(r, { x: Math.cos(a) * d * 1.5, z: Math.sin(a) * d, yaw: i * 97, pose: i % 2, sink: 0.12, seed: seeded(i), wet: o.wet ?? 0, scale: r.id === 'shell_lambis' ? 0.6 : 0.8 + 0.5 * seeded(i * 3) });
    }
    return { eye: [0, 0.42, 0.62], target: [0, 0, 0.03], fov: 55 };
  },
};
