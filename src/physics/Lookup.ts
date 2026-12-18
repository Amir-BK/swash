/**
 * Immediate answers about sand and water for camera, controls and sound.
 * Every question is answered at once from what is known and also sent to the GPU,
 * so whoever asks each frame gets full resolution from the third frame on.
 */
import { DOMAIN, type GroundHit, type GroundSample, type Vec3 } from '../app/contracts.ts';
import { POINT_STRIDE, PROBE, QUERY_STRIDE, RAY_QUERY_STRIDE, RAY_STRIDE, emptySample, type GroundMap, type ProbeAnswers, type ProbePort } from './Ground.ts';
import { clamp } from './math.ts';

/** Tag of points that do not belong to a body. */
export const LOOKUP_TAG = -1;
const MAX_POINTS = 32;
const MAX_RAYS = 4;
/** Two frames of answers are kept, because not everybody asks in every frame. */
const KEPT = MAX_POINTS * 2;
/** Answers farther away than this are no better than the coarse map. */
const NEAR = 0.4;
const REACH = 0.05;
/** Water shallower than this does not stop a ray, the same as in Probes. */
const FILM = 0.015;

interface Seen { time: number; x: number; z: number; data: Float32Array }
interface SeenRay { time: number; query: Float32Array; hit: Float32Array }

export class Lookup {
  seaLevel = 0;
  private readonly wanted = new Float64Array(MAX_POINTS * 2);
  private count = 0;
  private readonly seen: Seen[] = Array.from({ length: KEPT }, () => ({ time: -1e9, x: 0, z: 0, data: new Float32Array(POINT_STRIDE) }));
  private slot = 0;
  private readonly rays: { origin: Vec3; direction: Vec3; far: number }[] = [];
  private readonly seenRays: SeenRay[] = Array.from({ length: MAX_RAYS * 2 }, () => ({ time: -1e9, query: new Float32Array(RAY_QUERY_STRIDE), hit: new Float32Array(RAY_STRIDE) }));
  private raySlot = 0;
  private readonly scratch = emptySample();

  private readonly map: GroundMap;

  constructor(map: GroundMap) { this.map = map; }

  /** Sends the questions of this frame. */
  ask(port: ProbePort): void {
    for (let i = 0; i < this.count; i++) port.point(this.wanted[i * 2], this.wanted[i * 2 + 1], REACH, LOOKUP_TAG);
    this.count = 0;
    for (const r of this.rays) port.ray(r.origin, r.direction, r.far, 0);
    this.rays.length = 0;
  }

  store(a: ProbeAnswers, first: number, count: number): void {
    for (let i = first; i < first + count; i++) {
      const s = this.seen[this.slot];
      this.slot = (this.slot + 1) % KEPT;
      s.time = a.time;
      s.x = a.queries[i * QUERY_STRIDE]; s.z = a.queries[i * QUERY_STRIDE + 1];
      s.data.set(a.points.subarray(i * POINT_STRIDE, (i + 1) * POINT_STRIDE));
    }
  }

  storeRays(a: ProbeAnswers): void {
    for (let i = 0; i < a.rays; i++) {
      const s = this.seenRays[this.raySlot];
      this.raySlot = (this.raySlot + 1) % this.seenRays.length;
      s.time = a.time;
      s.query.set(a.rayQueries.subarray(i * RAY_QUERY_STRIDE, (i + 1) * RAY_QUERY_STRIDE));
      s.hit.set(a.rayHits.subarray(i * RAY_STRIDE, (i + 1) * RAY_STRIDE));
    }
  }

  sample(x: number, z: number, time: number, out: GroundSample = emptySample()): GroundSample {
    this.want(x, z);
    let best: Seen | undefined, score = NEAR * NEAR;
    for (const s of this.seen) {
      const age = time - s.time;
      if (age > 0.6) continue;
      const dx = x - s.x, dz = z - s.z;
      // A fresher answer may lie a little farther away.
      const d = dx * dx + dz * dz + age * age * 0.2;
      if (d < score) { score = d; best = s; }
    }
    if (!best) {
      if (Math.max(Math.abs(x), Math.abs(z)) > DOMAIN / 2) return this.open(out);
      return this.map.sample(x, z, out);
    }
    const D = best.data;
    const dx = x - best.x, dz = z - best.z;
    out.slopeX = D[PROBE.slopeX]; out.slopeZ = D[PROBE.slopeZ];
    out.sand = D[PROBE.sand] + out.slopeX * dx + out.slopeZ * dz;
    const wet = D[PROBE.depth] > 0.0012;
    const level = D[PROBE.level] + D[PROBE.levelSlopeX] * dx + D[PROBE.levelSlopeZ] * dz + D[PROBE.rise] * clamp(time - best.time, 0, 0.1);
    out.depth = wet ? Math.max(0, level - out.sand) : 0;
    out.level = out.depth > 0 ? level : out.sand;
    out.flowX = out.depth > 0 ? D[PROBE.flowX] : 0; out.flowZ = out.depth > 0 ? D[PROBE.flowZ] : 0;
    out.moisture = D[PROBE.moisture]; out.foam = D[PROBE.foam]; out.breaking = D[PROBE.breaking];
    return out;
  }

  /** The sea outside the simulated square. */
  private open(out: GroundSample): GroundSample {
    out.level = this.seaLevel; out.depth = 8; out.sand = this.seaLevel - 8; out.slopeX = out.slopeZ = out.flowX = out.flowZ = 0;
    out.moisture = 1; out.foam = out.breaking = 0;
    return out;
  }

  private want(x: number, z: number): void {
    if (!Number.isFinite(x + z)) return;
    for (let i = 0; i < this.count; i++) if (Math.abs(this.wanted[i * 2] - x) + Math.abs(this.wanted[i * 2 + 1] - z) < 0.01) return;
    if (this.count >= MAX_POINTS) return;
    this.wanted[this.count * 2] = x; this.wanted[this.count * 2 + 1] = z;
    this.count++;
  }

  /** First surface along a ray; `direction` must have unit length. */
  ground(origin: Vec3, direction: Vec3, far: number, time: number): GroundHit | null {
    if (this.rays.length < MAX_RAYS) this.rays.push({ origin: { ...origin }, direction: { ...direction }, far });
    let best: SeenRay | undefined, score = 0.35;
    for (const s of this.seenRays) {
      if (time - s.time > 0.5) continue;
      const q = s.query;
      const turn = Math.hypot(direction.x - q[4], direction.y - q[5], direction.z - q[6]);
      const move = Math.hypot(origin.x - q[0], origin.y - q[1], origin.z - q[2]);
      const d = turn + 0.5 * move + (time - s.time) * 0.3;
      if (d < score) { score = d; best = s; }
    }
    if (best) {
      const h = best.hit;
      const still = score - (time - best.time) * 0.3 < 0.004;
      if (h[0] === 0) { if (still) return null; } else {
        const down = h[5] * direction.x + h[6] * direction.y + h[7] * direction.z;
        const t = (h[5] * (h[2] - origin.x) + h[6] * (h[3] - origin.y) + h[7] * (h[4] - origin.z)) / (Math.abs(down) > 1e-4 ? down : 1e-4);
        const x = origin.x + direction.x * t, y = origin.y + direction.y * t, z = origin.z + direction.z * t;
        const off = Math.hypot(x - h[2], y - h[3], z - h[4]);
        if (Math.abs(down) > 0.015 && t > 0 && t <= far && off < Math.max(0.3, 0.1 * h[1])) {
          return { point: { x, y, z }, normal: { x: h[5], y: h[6], z: h[7] }, kind: h[0] > 1.5 ? 'water' : 'sand', depth: h[8], distance: t };
        }
        if (still && t > far) return null;
      }
    }
    return this.march(origin, direction, far);
  }

  /** Same question on the coarse map, for the first frames after a jump. */
  private march(o: Vec3, d: Vec3, far: number): GroundHit | null {
    if (!this.map.known) return null;
    const g = this.scratch;
    const at = (t: number): GroundSample => {
      const x = o.x + d.x * t, z = o.z + d.z * t;
      return Math.max(Math.abs(x), Math.abs(z)) > DOMAIN / 2 ? this.open(g) : this.map.sample(x, z, g);
    };
    at(0);
    const under = g.depth > FILM && o.y < g.level;
    let t0 = 0;
    for (let i = 0; i < 400 && t0 < far; i++) {
      const height = o.y + d.y * t0;
      // Nothing on the island is higher than three metres.
      if (d.y >= 0 && height > 4) return null;
      const t1 = height > 4 ? Math.min(far, t0 + Math.max(0.2, (height - 4) / -d.y)) : Math.min(far, t0 + 0.2 + 0.01 * t0);
      at(t1);
      const y = o.y + d.y * t1;
      const sand = y < g.sand;
      const water = !sand && g.depth > FILM && (under ? y > g.level : y < g.level);
      if (sand || water) {
        let a = t0, b = t1;
        for (let k = 0; k < 14; k++) {
          const m = (a + b) / 2;
          at(m);
          const ym = o.y + d.y * m;
          if (ym < g.sand || (g.depth > FILM && (under ? ym > g.level : ym < g.level))) b = m; else a = m;
        }
        at(b);
        const hitSand = o.y + d.y * b <= g.sand + 0.002 || g.depth <= FILM;
        const n = hitSand ? 1 / Math.hypot(g.slopeX, 1, g.slopeZ) : 1;
        return {
          point: { x: o.x + d.x * b, y: o.y + d.y * b, z: o.z + d.z * b },
          normal: hitSand ? { x: -g.slopeX * n, y: n, z: -g.slopeZ * n } : { x: 0, y: 1, z: 0 },
          kind: hitSand ? 'sand' : 'water', depth: g.depth, distance: b,
        };
      }
      t0 = t1;
    }
    return null;
  }
}
