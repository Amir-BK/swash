/**
 * A beach made of formulas that stands in for the GPU: sand on the same grid as
 * the real one, pressed by bodies, water from a function, answers two frames late.
 */
import { DOMAIN, type Vec3 } from '../../src/app/contracts.ts';
import type { Engine } from '../../src/physics/Engine.ts';
import { MAP_STRIDE, POINT_STRIDE, QUERY_STRIDE, RAY_QUERY_STRIDE, RAY_STRIDE, type ProbeAnswers, type ProbePort } from '../../src/physics/Ground.ts';

export interface BeachOptions {
  height?: (x: number, z: number) => number;
  water?: (x: number, z: number, t: number) => { level: number; fx: number; fz: number; rise: number };
  moisture?: number;
  looseness?: number;
  /** Frames between question and answer. */
  delay?: number;
  /** Cells of the sand grid along one side. */
  size?: number;
  /** Cell of the map of solids that presses the sand. */
  solidCell?: number;
  press?: boolean;
}

const MAP = 72;

export class SyntheticBeach implements ProbePort {
  readonly n: number;
  readonly cell: number;
  readonly sand: Float32Array;
  readonly solidCell: number;
  moisture: number;
  looseness: number;
  water: BeachOptions['water'];
  press: boolean;
  time = 0;
  private readonly delay: number;
  private queries: number[] = [];
  private rays: number[] = [];
  private readonly flight: ProbeAnswers[] = [];
  private mapRow = 0;

  constructor(o: BeachOptions = {}) {
    this.n = o.size ?? 2048;
    this.cell = DOMAIN / this.n;
    this.solidCell = o.solidCell ?? DOMAIN / 1536;
    this.sand = new Float32Array(this.n * this.n);
    this.moisture = o.moisture ?? 0.5;
    this.looseness = o.looseness ?? 0;
    this.water = o.water;
    this.delay = o.delay ?? 2;
    this.press = o.press ?? true;
    const h = o.height ?? (() => 0);
    for (let j = 0; j < this.n; j++) for (let i = 0; i < this.n; i++) this.sand[j * this.n + i] = h(this.at(i), this.at(j));
  }

  at(i: number): number { return ((i + 0.5) / this.n - 0.5) * DOMAIN; }

  height(x: number, z: number): number {
    const n = this.n;
    const fx = Math.min(n - 1.001, Math.max(0, (x / DOMAIN + 0.5) * n - 0.5)), fz = Math.min(n - 1.001, Math.max(0, (z / DOMAIN + 0.5) * n - 0.5));
    const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j, S = this.sand;
    return (S[j * n + i] * (1 - u) + S[j * n + i + 1] * u) * (1 - v) + (S[(j + 1) * n + i] * (1 - u) + S[(j + 1) * n + i + 1] * u) * v;
  }

  /** Changes the sand with a function of position inside a box. */
  shape(x0: number, z0: number, x1: number, z1: number, f: (x: number, z: number, h: number) => number): void {
    const a = (v: number): number => Math.min(this.n - 1, Math.max(0, Math.floor((v / DOMAIN + 0.5) * this.n)));
    for (let j = a(z0); j <= a(z1); j++) for (let i = a(x0); i <= a(x1); i++) this.sand[j * this.n + i] = f(this.at(i), this.at(j), this.sand[j * this.n + i]);
  }

  get room(): number { return 1024 - this.queries.length / QUERY_STRIDE; }
  point(x: number, z: number, reach: number, tag: number): boolean {
    if (this.room <= 0) return false;
    this.queries.push(x, z, reach, tag);
    return true;
  }
  ray(o: Vec3, d: Vec3, far: number): boolean { this.rays.push(o.x, o.y, o.z, far, d.x, d.y, d.z, 0); return true; }

  /** Lowest point of a body above each cell of the solids raster, like the low resolution map on the GPU. */
  private stamp(e: Engine): void {
    const c = this.solidCell;
    for (const b of e.bodies) {
      if (!b.enabled || b.fixed) continue;
      const R = b.shape.radius;
      if (b.p[1] - R > this.height(b.p[0], b.p[2]) + 0.6) continue;
      const i0 = Math.floor((b.p[0] - R) / c), i1 = Math.ceil((b.p[0] + R) / c), j0 = Math.floor((b.p[2] - R) / c), j1 = Math.ceil((b.p[2] + R) / c);
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const x = (i + 0.5) * c, z = (j + 0.5) * c;
          const y = bottom(b, x, z);
          if (!Number.isFinite(y)) continue;
          this.shape(x - c / 2, z - c / 2, x + c / 2 - 1e-6, z + c / 2 - 1e-6, (px, pz, h) => (Math.abs(px - x) <= c / 2 && Math.abs(pz - z) <= c / 2 ? Math.min(h, y) : h));
        }
      }
    }
  }

  /** The GPU part of a frame: sand reacts to bodies, questions are answered. */
  frame(e: Engine): void {
    this.time = e.time;
    if (this.press) this.stamp(e);
    const count = this.queries.length / QUERY_STRIDE;
    const queries = new Float32Array(this.queries);
    const points = new Float32Array(count * POINT_STRIDE);
    for (let i = 0; i < count; i++) this.answer(points, i * POINT_STRIDE, queries[i * 4], queries[i * 4 + 1], queries[i * 4 + 2]);
    const rays = this.rays.length / RAY_QUERY_STRIDE;
    const rayQueries = new Float32Array(this.rays);
    const rayHits = new Float32Array(rays * RAY_STRIDE);
    for (let i = 0; i < rays; i++) this.trace(rayQueries.subarray(i * 8), rayHits.subarray(i * RAY_STRIDE));
    const step = 8, rows = MAP / step;
    const map = new Float32Array(rows * MAP * MAP_STRIDE);
    const p = new Float32Array(POINT_STRIDE);
    for (let r = 0; r < rows; r++) {
      for (let i = 0; i < MAP; i++) {
        this.answer(p, 0, ((i + 0.5) / MAP - 0.5) * DOMAIN, ((this.mapRow + r * step + 0.5) / MAP - 0.5) * DOMAIN, 0.3);
        map.set([p[0], p[1], p[4], p[7], p[2], p[3], p[8], p[9]], (r * MAP + i) * MAP_STRIDE);
      }
    }
    this.flight.push({ time: e.time, count, queries, points, rays, rayQueries, rayHits, map, mapFirst: this.mapRow, mapStep: step, mapSize: MAP });
    this.mapRow = (this.mapRow + 1) % step;
    this.queries = [];
    this.rays = [];
  }

  private trace(q: Float32Array, out: Float32Array): void {
    let last = 0;
    for (let t = 0; t < q[3]; t += 0.02) {
      const x = q[0] + q[4] * t, y = q[1] + q[5] * t, z = q[2] + q[6] * t;
      const h = this.height(x, z);
      const level = this.water ? this.water(x, z, this.time).level : -1e3;
      if (y < h || (level > h && y < level)) {
        const e = 0.03;
        const sand = y < h;
        const sx = sand ? (this.height(x + e, z) - this.height(x - e, z)) / (2 * e) : 0, sz = sand ? (this.height(x, z + e) - this.height(x, z - e)) / (2 * e) : 0;
        const n = 1 / Math.hypot(sx, 1, sz);
        out.set([sand ? 1 : 2, t, x, y, z, -sx * n, n, -sz * n, Math.max(0, level - h)]);
        return;
      }
      last = t;
    }
    void last;
  }

  private answer(out: Float32Array, o: number, x: number, z: number, reach: number): void {
    const h = this.height(x, z);
    const w = this.water?.(x, z, this.time);
    const depth = w ? Math.max(0, w.level - h) : 0;
    const e = 0.05;
    out[o] = depth > 0 ? w!.level : h; out[o + 1] = depth; out[o + 2] = depth > 0 ? w!.fx : 0; out[o + 3] = depth > 0 ? w!.fz : 0;
    out[o + 4] = h;
    out[o + 5] = (this.height(x + reach, z) - this.height(x - reach, z)) / (2 * reach);
    out[o + 6] = (this.height(x, z + reach) - this.height(x, z - reach)) / (2 * reach);
    out[o + 7] = depth > 0 ? 1 : this.moisture;
    out[o + 8] = 0; out[o + 9] = 0;
    out[o + 10] = depth > 0 ? (this.water!(x + e, z, this.time).level - this.water!(x - e, z, this.time).level) / (2 * e) : 0;
    out[o + 11] = depth > 0 ? (this.water!(x, z + e, this.time).level - this.water!(x, z - e, this.time).level) / (2 * e) : 0;
    out[o + 12] = depth > 0 ? w!.rise : 0; out[o + 13] = this.looseness; out[o + 14] = -1000; out[o + 15] = 1000;
  }

  receive(visit: (a: ProbeAnswers) => void): void {
    while (this.flight.length > this.delay) visit(this.flight.shift()!);
  }
}

/** Underside of a convex body at a place, +-Infinity where the vertical line misses it. */
export function bottom(b: Engine['bodies'][number], x: number, z: number): number {
  const { p, r: R, shape } = b;
  const dx = x - p[0], dz = z - p[2];
  if (shape.sphere) {
    const d = shape.radius ** 2 - dx * dx - dz * dz;
    return d > 0 ? p[1] - Math.sqrt(d) : Infinity;
  }
  const F = shape.faces, V = shape.vertices, T = shape.indices;
  let low = -Infinity, high = Infinity;
  for (let t = 0; t < F.length / 4; t++) {
    const nx = R[0] * F[t * 4] + R[1] * F[t * 4 + 1] + R[2] * F[t * 4 + 2];
    const ny = R[3] * F[t * 4] + R[4] * F[t * 4 + 1] + R[5] * F[t * 4 + 2];
    const nz = R[6] * F[t * 4] + R[7] * F[t * 4 + 1] + R[8] * F[t * 4 + 2];
    const a = T[t * 3] * 3;
    const d = F[t * 4] * V[a] + F[t * 4 + 1] * V[a + 1] + F[t * 4 + 2] * V[a + 2] - nx * dx - nz * dz;
    if (Math.abs(ny) < 1e-6) { if (d < 0) return Infinity; continue; }
    if (ny < 0) low = Math.max(low, d / ny); else high = Math.min(high, d / ny);
  }
  return low <= high ? p[1] + low : Infinity;
}

/** Points of a rounded stone about the origin, `r` is the mean radius. */
export function stonePoints(r: number, seed: number, squash = 0.7, count = 180): Float32Array {
  let s = seed >>> 0;
  const random = (): number => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const a = 1 + 0.25 * random(), c = 1 - 0.15 * random();
  const k = r / Math.cbrt(a * squash * c);
  const waves = Array.from({ length: 6 }, (_, i) => ({ x: (random() - 0.5) * (2 + i), y: (random() - 0.5) * (2 + i), z: (random() - 0.5) * (2 + i), p: 6.28 * random(), a: 0.1 / (1 + 0.5 * i) }));
  const out = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const y = 1 - (2 * (i + 0.5)) / count, q = Math.sqrt(1 - y * y), f = i * 2.399963;
    const x = Math.cos(f) * q, z = Math.sin(f) * q;
    let d = 1;
    for (const w of waves) d += w.a * Math.sin(w.x * x + w.y * y + w.z * z + w.p);
    out[i * 3] = x * d * a * k; out[i * 3 + 1] = y * d * squash * k; out[i * 3 + 2] = z * d * c * k;
  }
  return out;
}

/** One picture: physics first, then the beach, as App does it. */
export function tick(e: Engine, beach: SyntheticBeach, dt = 1 / 60): void {
  e.receive(beach);
  e.update(dt);
  e.ask(beach);
  beach.frame(e);
}
