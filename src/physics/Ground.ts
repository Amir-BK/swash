/**
 * What the CPU knows about sand and water. Both live on the GPU; answers to
 * point queries arrive two or three frames late. Every body keeps the last
 * answers around it and extrapolates with value plus gradient.
 */
import { DOMAIN, type GroundSample, type Vec3 } from '../app/contracts.ts';
import { clamp, smoothstep } from './math.ts';

/** Order of the numbers in one point answer. */
export const PROBE = {
  level: 0, depth: 1, flowX: 2, flowZ: 3,
  sand: 4, slopeX: 5, slopeZ: 6, moisture: 7,
  foam: 8, breaking: 9, levelSlopeX: 10, levelSlopeZ: 11,
  rise: 12, looseness: 13, solidTop: 14, solidBottom: 15,
} as const;
/** Floats per point answer, per ray answer and per cell of the overview map. */
export const POINT_STRIDE = 16;
export const RAY_STRIDE = 16;
export const MAP_STRIDE = 8;
export const QUERY_STRIDE = 4;
/** Floats per ray query: origin, longest distance, direction, tag. */
export const RAY_QUERY_STRIDE = 8;

/** One frame of answers. The arrays are only valid during the callback. */
export interface ProbeAnswers {
  /** The `time` that was passed when the questions were asked: the state they describe. */
  time: number;
  count: number;
  /** x, z, gradient reach, tag for every point. */
  queries: Float32Array;
  /** POINT_STRIDE floats per point, see PROBE. */
  points: Float32Array;
  rays: number;
  /** RAY_QUERY_STRIDE floats per ray. */
  rayQueries: Float32Array;
  /** hit (1 sand, 2 water, 0 none), distance, x, y, z, normal xyz, water depth there, slope of the other surface .. see probes.wgsl */
  rayHits: Float32Array;
  /** Rows first, first + step, ... of the overview map. */
  map: Float32Array;
  mapFirst: number;
  mapStep: number;
  mapSize: number;
}

/** The link to the GPU as the solver sees it; implemented by sim/Probes.ts and by the headless tests. */
export interface ProbePort {
  /** Edge length of one cell of the map of solids in metres. */
  readonly solidCell: number;
  /** Points that still fit into this frame. */
  readonly room: number;
  /** Asks for the ground at a point. `reach` is the distance over which gradients are measured. */
  point(x: number, z: number, reach: number, tag: number): boolean;
  ray(origin: Vec3, direction: Vec3, maxDistance: number, tag: number): boolean;
  /** Visits all frames of answers that arrived since the last call, oldest first. */
  receive(visit: (answers: ProbeAnswers) => void): void;
}

export const RING = 8;
/** Ring plus contact samples per body. */
export const PATCH = 24;

const CLEAR = 0.0025;

/** The surroundings of one body. */
export class GroundPatch {
  count = 0;
  /** World time of the state that is stored here, -1 before the first answer. */
  time = -1;
  /** Counts answers, so users notice new ones. */
  version = 0;
  readonly x = new Float64Array(PATCH);
  readonly z = new Float64Array(PATCH);
  readonly sand = new Float64Array(PATCH);
  readonly sx = new Float64Array(PATCH);
  readonly sz = new Float64Array(PATCH);
  readonly depth = new Float64Array(PATCH);
  readonly level = new Float64Array(PATCH);
  readonly rise = new Float64Array(PATCH);
  readonly u = new Float64Array(PATCH);
  readonly w = new Float64Array(PATCH);
  /** 1 where the sample sees open ground, 0 under another solid. */
  readonly open = new Float64Array(PATCH);
  private readonly rest = new Float64Array(RING);

  /** Centre of the ring. */
  cx = 0;
  cz = 0;
  /** Undisturbed sand around the body: height at the centre and gradient. */
  base = 0;
  baseX = 0;
  baseZ = 0;
  /** Highest sand in reach. */
  top = -1e3;
  moisture = 0;
  looseness = 0;
  /** Share of the surroundings that is under water, 0..1. */
  wet = 0;
  /** Water plane at the centre, its gradient and how fast it rises. */
  water = -1e3;
  waterX = 0;
  waterZ = 0;
  waterRise = 0;
  /** Greatest depth around the body. */
  deep = 0;
  flowX = 0;
  flowZ = 0;
  breaking = 0;
  foam = 0;

  /** Results of at(). */
  h = 0;
  gx = 0;
  gz = 0;

  get known(): boolean { return this.time >= 0; }

  /** Stored answers that derive() has not looked at yet. */
  stale = false;

  /**
   * Stores `count` consecutive answers: the first RING ones surround the body, the rest lie below it.
   * With `defer` the caller runs derive() itself, once for several frames of answers that arrive together.
   */
  store(a: ProbeAnswers, first: number, count: number, defer = false): void {
    const n = Math.min(count, PATCH);
    let moisture = 0, looseness = 0, breaking = 0, foam = 0;
    this.top = -1e3;
    this.deep = 0;
    for (let k = 0; k < n; k++) {
      const q = (first + k) * QUERY_STRIDE;
      const p = (first + k) * POINT_STRIDE;
      const d = a.points;
      this.x[k] = a.queries[q];
      this.z[k] = a.queries[q + 1];
      const sand = d[p + PROBE.sand];
      this.sand[k] = sand;
      this.sx[k] = clamp(d[p + PROBE.slopeX], -1.6, 1.6);
      this.sz[k] = clamp(d[p + PROBE.slopeZ], -1.6, 1.6);
      this.depth[k] = Math.max(0, d[p + PROBE.depth]);
      this.level[k] = d[p + PROBE.level];
      this.rise[k] = clamp(d[p + PROBE.rise], -2, 2);
      this.u[k] = d[p + PROBE.flowX];
      this.w[k] = d[p + PROBE.flowZ];
      const covered = d[p + PROBE.solidTop] > sand + 0.012 && d[p + PROBE.solidBottom] < sand + 0.02;
      this.open[k] = k < RING && covered ? 0 : 1;
      if (sand > this.top) this.top = sand;
      if (k < RING) {
        moisture += d[p + PROBE.moisture]; looseness += d[p + PROBE.looseness];
        breaking = Math.max(breaking, d[p + PROBE.breaking]); foam += d[p + PROBE.foam];
      }
    }
    this.count = n;
    this.time = a.time;
    this.version++;
    this.moisture = moisture / RING;
    this.looseness = looseness / RING;
    this.breaking = breaking;
    this.foam = foam / RING;
    if (defer) this.stale = true;
    else this.derive();
  }

  /** Fills the patch from the coarse map, for bodies that appear out of nowhere. */
  guess(map: GroundMap, x: number, z: number, radius: number, time: number): void {
    const g = map.sample(x, z, SCRATCH);
    for (let k = 0; k < RING; k++) {
      const a = (k / RING) * 2 * Math.PI;
      this.x[k] = x + Math.cos(a) * radius;
      this.z[k] = z + Math.sin(a) * radius;
      this.sand[k] = g.sand + g.slopeX * Math.cos(a) * radius + g.slopeZ * Math.sin(a) * radius;
      this.sx[k] = g.slopeX; this.sz[k] = g.slopeZ;
      this.depth[k] = g.depth; this.level[k] = g.level; this.rise[k] = 0;
      this.u[k] = g.flowX; this.w[k] = g.flowZ; this.open[k] = 1;
    }
    this.count = RING;
    this.time = time;
    this.version++;
    this.top = g.sand + Math.hypot(g.slopeX, g.slopeZ) * radius;
    this.moisture = g.moisture;
    this.looseness = 0;
    this.breaking = g.breaking;
    this.foam = g.foam;
    this.derive();
  }

  /** Centre, undisturbed sand, water plane and current from the stored answers. */
  derive(): void {
    this.stale = false;
    let cx = 0, cz = 0;
    for (let k = 0; k < RING; k++) { cx += this.x[k]; cz += this.z[k]; }
    this.cx = cx /= RING; this.cz = cz /= RING;

    fitPlane(this.x, this.z, this.sand, this.open, cx, cz, 1.2);
    this.base = PLANE[0]; this.baseX = PLANE[1]; this.baseZ = PLANE[2];
    for (let k = 0; k < RING; k++) this.rest[k] = this.sand[k] - (PLANE[0] + PLANE[1] * (this.x[k] - cx) + PLANE[2] * (this.z[k] - cz));

    let wet = 0, rise = 0, fx = 0, fz = 0, fw = 0, deep = 0;
    for (let k = 0; k < RING; k++) {
      const w = smoothstep(0.0015, 0.008, this.depth[k]) * (0.15 + 0.85 * this.open[k]);
      WEIGHT[k] = w;
      wet += w; rise += w * this.rise[k];
      const f = w * (0.2 + Math.hypot(this.u[k], this.w[k]));
      fx += f * this.u[k]; fz += f * this.w[k]; fw += f;
      deep = Math.max(deep, this.depth[k]);
    }
    this.wet = wet / RING;
    this.deep = deep;
    if (wet > 0.02) {
      fitPlane(this.x, this.z, this.level, WEIGHT, cx, cz, 0.6);
      this.water = PLANE[0]; this.waterX = PLANE[1]; this.waterZ = PLANE[2];
      this.waterRise = rise / wet;
      this.flowX = fx / fw; this.flowZ = fz / fw;
    } else {
      this.water = -1e3; this.waterX = this.waterZ = this.waterRise = this.flowX = this.flowZ = 0;
    }
  }

  /** Sand height below a point, with its gradient in gx and gz. */
  at(x: number, z: number): number {
    const { x: X, z: Z, sand: S, sx: SX, sz: SZ } = this;
    let sw = 0, sh = 0, gx = 0, gz = 0;
    for (let k = 0; k < this.count; k++) {
      const dx = x - X[k], dz = z - Z[k];
      const d = dx * dx + dz * dz + 6e-5;
      const w = 1 / (d * d);
      sw += w;
      sh += w * (S[k] + SX[k] * dx + SZ[k] * dz);
      gx += w * SX[k]; gz += w * SZ[k];
    }
    const n = 1 / sw;
    this.gx = gx * n; this.gz = gz * n;
    return (this.h = sh * n);
  }

  /** Height the sand would have here without the body: continues the surroundings inwards. */
  free(x: number, z: number): number {
    const { x: X, z: Z, rest, open } = this;
    let sw = 1e-6, sr = 0;
    for (let k = 0; k < RING; k++) {
      const dx = x - X[k], dz = z - Z[k];
      const d = dx * dx + dz * dz + CLEAR;
      const w = open[k] / (d * d);
      sw += w; sr += w * rest[k];
    }
    return this.base + this.baseX * (x - this.cx) + this.baseZ * (z - this.cz) + sr / sw;
  }

  /** Water surface above a point, carried forward to `time`. */
  surface(x: number, z: number, time: number): number {
    return this.water + this.waterX * (x - this.cx) + this.waterZ * (z - this.cz) + this.waterRise * clamp(time - this.time, 0, 0.12);
  }
}

const PLANE = new Float64Array(3);
const WEIGHT = new Float64Array(PATCH);

/** Weighted least squares plane through the ring, value at (cx, cz) and gradient limited to `steep`. */
function fitPlane(x: Float64Array, z: Float64Array, y: Float64Array, w: Float64Array, cx: number, cz: number, steep: number): void {
  let s = 1e-9, sx = 0, sz = 0, sy = 0;
  for (let k = 0; k < RING; k++) { s += w[k]; sx += w[k] * (x[k] - cx); sz += w[k] * (z[k] - cz); sy += w[k] * y[k]; }
  if (s < 1e-3) {
    // Everything is covered: the lowest sample is the best guess.
    let low = Infinity;
    for (let k = 0; k < RING; k++) low = Math.min(low, y[k]);
    PLANE[0] = low; PLANE[1] = 0; PLANE[2] = 0;
    return;
  }
  const mx = sx / s, mz = sz / s, my = sy / s;
  let xx = 1e-9, zz = 1e-9, xz = 0, xy = 0, zy = 0;
  for (let k = 0; k < RING; k++) {
    const dx = x[k] - cx - mx, dz = z[k] - cz - mz, dy = y[k] - my;
    xx += w[k] * dx * dx; zz += w[k] * dz * dz; xz += w[k] * dx * dz; xy += w[k] * dx * dy; zy += w[k] * dz * dy;
  }
  // A little regularisation: samples on one line say nothing about the direction across.
  const r = 0.02 * (xx + zz);
  xx += r; zz += r;
  const det = xx * zz - xz * xz;
  let a = (xy * zz - zy * xz) / det;
  let b = (zy * xx - xy * xz) / det;
  const g = Math.hypot(a, b);
  if (g > steep) { a *= steep / g; b *= steep / g; }
  PLANE[0] = my - a * mx - b * mz; PLANE[1] = a; PLANE[2] = b;
}

export const emptySample = (): GroundSample => ({ level: 0, depth: 0, flowX: 0, flowZ: 0, sand: 0, slopeX: 0, slopeZ: 0, moisture: 0, foam: 0, breaking: 0 });
const SCRATCH = emptySample();

/** The whole domain at half a metre, refreshed row by row. Answers questions about places nobody asked for before. */
export class GroundMap {
  data = new Float32Array(0);
  size = 0;
  private rows = 0;
  private seen = new Uint8Array(0);

  get known(): boolean { return this.size > 0 && this.rows === this.size; }

  store(a: ProbeAnswers): void {
    if (!a.mapSize) return;
    if (a.mapSize !== this.size) {
      this.size = a.mapSize;
      this.data = new Float32Array(this.size * this.size * MAP_STRIDE);
      this.seen = new Uint8Array(this.size);
      this.rows = 0;
    }
    const width = this.size * MAP_STRIDE;
    for (let r = a.mapFirst, o = 0; r < this.size; r += a.mapStep, o += width) {
      this.data.set(a.map.subarray(o, o + width), r * width);
      if (!this.seen[r]) { this.seen[r] = 1; this.rows++; }
    }
  }

  /** Bilinear. Cells: level, depth, sand, moisture, flow x, flow z, foam, breaking. */
  sample(x: number, z: number, out: GroundSample): GroundSample {
    const n = this.size;
    if (!n) return out;
    const fx = clamp((x / DOMAIN + 0.5) * n - 0.5, 0, n - 1.001);
    const fz = clamp((z / DOMAIN + 0.5) * n - 0.5, 0, n - 1.001);
    const i = Math.floor(fx), j = Math.floor(fz);
    const u = fx - i, v = fz - j;
    const a = (j * n + i) * MAP_STRIDE, b = a + MAP_STRIDE, c = a + n * MAP_STRIDE, d = c + MAP_STRIDE;
    const D = this.data;
    const at = (k: number): number => (D[a + k] * (1 - u) + D[b + k] * u) * (1 - v) + (D[c + k] * (1 - u) + D[d + k] * u) * v;
    const cell = DOMAIN / n;
    out.sand = at(2);
    out.slopeX = ((D[b + 2] - D[a + 2]) * (1 - v) + (D[d + 2] - D[c + 2]) * v) / cell;
    out.slopeZ = ((D[c + 2] - D[a + 2]) * (1 - u) + (D[d + 2] - D[b + 2]) * u) / cell;
    // The level only means something where there is water.
    let wet = 0, level = 0;
    if (D[a + 1] > 0.002) { const w = (1 - u) * (1 - v); wet += w; level += w * D[a]; }
    if (D[b + 1] > 0.002) { const w = u * (1 - v); wet += w; level += w * D[b]; }
    if (D[c + 1] > 0.002) { const w = (1 - u) * v; wet += w; level += w * D[c]; }
    if (D[d + 1] > 0.002) { const w = u * v; wet += w; level += w * D[d]; }
    if (wet > 0.001) level /= wet;
    out.depth = wet > 0.001 ? Math.max(0, level - out.sand) : 0;
    out.level = out.depth > 0 ? level : out.sand;
    out.moisture = at(3);
    out.flowX = out.depth > 0 ? at(4) : 0;
    out.flowZ = out.depth > 0 ? at(5) : 0;
    out.foam = at(6);
    out.breaking = at(7);
    return out;
  }
}
