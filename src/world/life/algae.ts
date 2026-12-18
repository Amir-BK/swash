/**
 * Where seaweed grows on the stones: on the fixed rocks, below a hand above the calm sea, on the patches where the
 * rock shader paints its green film (same noise, see rock.wgsl), in tufts of one or two fronds. Holdfasts sit on faces
 * that look up or sideways, so the fronds can lie on the stone when the water is gone. Done once on the CPU from the
 * placed meshes; the fronds then read water, current, stones and sand at run time, see algae.wgsl.
 */
import { Vector3 } from 'three/webgpu';
import type { Placed } from '../Scenery.ts';

/** Floats per frond: holdfast and seed, outward normal and length, direction down along the stone and kind. */
export const FROND_FLOATS = 12;
/** Straps per frond: the stalk with its two forks of wrack, or the lobes of sea lettuce; see algae.wgsl. */
export const FROND_STRANDS = 3;

export interface AlgaeOptions {
  /** Still-water level, metres. */
  datum: number;
  /** Tufts per square metre of overgrown stone. */
  density: number;
  /** Fronds per tuft; each wrack frond forks twice, see algae.wgsl. */
  fronds: number;
}

/** Mulberry32: the same tufts on every visit. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const fract = (x: number): number => x - Math.floor(x);

/** rock_hash and rock_noise of rock.wgsl in single precision. */
function rockHash(x: number, y: number, z: number): number {
  const f = Math.fround;
  let qx = f(fract(f(x * 0.1031)));
  let qy = f(fract(f(y * 0.1030)));
  let qz = f(fract(f(z * 0.0973)));
  const d = f(f(f(qx * f(qz + 31.32)) + f(qy * f(qy + 31.32))) + f(qz * f(qx + 31.32)));
  qx = f(qx + d); qy = f(qy + d); qz = f(qz + d);
  return f(fract(f(f(qx + qy) * qz)));
}

function rockNoise(x: number, y: number, z: number): number {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = x - ix, fy = y - iy, fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy), uz = fz * fz * (3 - 2 * fz);
  const h = (a: number, b: number, c: number): number => rockHash(ix + a, iy + b, iz + c);
  const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
  const a0 = mix(h(0, 0, 0), h(1, 0, 0), ux), a1 = mix(h(0, 1, 0), h(1, 1, 0), ux);
  const a2 = mix(h(0, 0, 1), h(1, 0, 1), ux), a3 = mix(h(0, 1, 1), h(1, 1, 1), ux);
  const b0 = mix(a0, a1, uy), b1 = mix(a2, a3, uy);
  return mix(b0, b1, uz);
}

const smooth = (a: number, b: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/** Fronds on all fixed stones, FROND_FLOATS per frond. */
export function placeAlgae(rocks: Placed[], o: AlgaeOptions): Float32Array {
  const out: number[] = [];
  const rand = random(4242);
  const a = new Vector3(), b = new Vector3(), c = new Vector3(), n = new Vector3(), e1 = new Vector3(), e2 = new Vector3();
  const la = new Vector3(), lb = new Vector3(), lc = new Vector3();
  const p = new Vector3(), local = new Vector3(), hang = new Vector3(), side = new Vector3();
  for (const r of rocks) {
    const kind = r.placement.kind;
    if (!r.placement.fixed || kind === 'pebble' || kind === 'shell') continue;
    // The second level: within 7 mm of the finest one that is drawn up close, less than the holdfasts stand off, and a
    // quarter of the triangles to walk through.
    const geometry = r.asset.lods[Math.min(1, r.asset.lods.length - 1)];
    const position = geometry.getAttribute('position');
    const index = geometry.getIndex();
    const m = r.body.matrix;
    // Foot of the stone: the sand it was sunk into, as placeScenery did it.
    let low = Infinity, high = -Infinity;
    for (let i = 0; i < position.count; i++) {
      const y = p.fromBufferAttribute(position, i).applyMatrix4(m).y;
      low = Math.min(low, y);
      high = Math.max(high, y);
    }
    const bed = low + (high - low) * (r.placement.sink ?? 0.2);
    // Only where the water stays: as the strength of the rock shader's algae.
    const strength = smooth(0, 1, (0.12 + o.datum - bed) / 0.42);
    if (strength <= 0.02) continue;

    // Triangles in the band that stays wet, weighted by area.
    const count = index ? index.count / 3 : position.count / 3;
    const weights = new Float64Array(count);
    let total = 0;
    for (let t = 0; t < count; t++) {
      const i0 = index ? index.getX(3 * t) : 3 * t, i1 = index ? index.getX(3 * t + 1) : 3 * t + 1, i2 = index ? index.getX(3 * t + 2) : 3 * t + 2;
      a.fromBufferAttribute(position, i0).applyMatrix4(m);
      b.fromBufferAttribute(position, i1).applyMatrix4(m);
      c.fromBufferAttribute(position, i2).applyMatrix4(m);
      n.crossVectors(e1.subVectors(b, a), e2.subVectors(c, a));
      const area = 0.5 * n.length();
      if (area < 1e-7) continue;
      n.normalize();
      const y = (a.y + b.y + c.y) / 3;
      const depth = o.datum - y;
      // Not under the sand, not on the dry top, not under a bulge, where a frond could only hang in the air. The waves
      // keep a band above the calm sea wet enough for wrack, as for the green film of the rock shader. Faces that look
      // up carry most: there the fronds lie on the stone.
      if (y < bed - 0.02 || depth < -0.28 || n.y < -0.1) continue;
      const reach = smooth(-0.3, 0.1, depth) * (1 - 0.6 * smooth(0.6, 1.4, depth));
      weights[t] = area * reach * (0.35 + 0.65 * smooth(-0.1, 0.45, n.y));
      total += weights[t];
    }
    if (total <= 0) continue;
    const tufts = Math.round(total * o.density * strength);
    const cumulative = new Float64Array(count);
    let sum = 0;
    for (let t = 0; t < count; t++) { sum += weights[t]; cumulative[t] = sum; }
    for (let k = 0, tries = 0; k < tufts && tries < tufts * 6; tries++) {
      // A triangle by weight, a point in it.
      const w = rand() * total;
      let lo = 0, hi = count - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cumulative[mid] < w) lo = mid + 1; else hi = mid; }
      const t = lo;
      const i0 = index ? index.getX(3 * t) : 3 * t, i1 = index ? index.getX(3 * t + 1) : 3 * t + 1, i2 = index ? index.getX(3 * t + 2) : 3 * t + 2;
      la.fromBufferAttribute(position, i0);
      lb.fromBufferAttribute(position, i1);
      lc.fromBufferAttribute(position, i2);
      let u = rand(), v = rand();
      if (u + v > 1) { u = 1 - u; v = 1 - v; }
      local.copy(la).addScaledVector(e1.subVectors(lb, la), u).addScaledVector(e2.subVectors(lc, la), v);
      // Where the rock shader paints its patches of growth.
      const q = local.clone().multiplyScalar(r.scale);
      const patches = 0.6 * rockNoise(q.x * 6 + 3.1, q.y * 0.4 * 6 + 3.1, q.z * 6 + 3.1) + 0.4 * 0.5;
      p.copy(local).applyMatrix4(m);
      const depth = o.datum - p.y;
      const reach = smooth(-0.3, 0.15, depth + 0.3 * (patches - 0.5));
      if (patches + 0.16 * reach < 0.47 + 0.1 * rand()) continue;
      k++;
      a.fromBufferAttribute(position, i0).applyMatrix4(m);
      b.fromBufferAttribute(position, i1).applyMatrix4(m);
      c.fromBufferAttribute(position, i2).applyMatrix4(m);
      n.crossVectors(e1.subVectors(b, a), e2.subVectors(c, a)).normalize();
      // Hang down along the stone; on a flat top any way at all.
      hang.set(0, -1, 0).addScaledVector(n, n.y);
      if (hang.lengthSq() < 0.04) hang.set(rand() - 0.5, 0, rand() - 0.5);
      hang.addScaledVector(n, -hang.dot(n)).normalize();
      side.crossVectors(n, hang).normalize();
      // Sea lettuce likes the lower, calmer places; wrack the band the waves wash. The fronds of a tuft fan out.
      const ulva = rand() < 0.18 + 0.27 * smooth(0.15, 0.7, depth) ? 1 : 0;
      const tuft = Math.max(1, Math.round(o.fronds * (0.6 + 0.8 * rand())));
      for (let s = 0; s < tuft; s++) {
        const spread = 0.025 * (rand() - 0.5);
        const x = p.x + side.x * spread, y = p.y + side.y * spread, z = p.z + side.z * spread;
        const length = ulva ? 0.05 + 0.07 * rand() : 0.13 + 0.2 * rand() + 0.08 * smooth(0.1, 0.8, depth);
        const turn = Math.tan(Math.max(-1.2, Math.min(1.2, (s - (tuft - 1) / 2) * 0.8 + 0.5 * (rand() - 0.5))));
        const hx = hang.x + side.x * turn, hy = hang.y + side.y * turn, hz = hang.z + side.z * turn;
        const hl = Math.hypot(hx, hy, hz);
        out.push(x, y, z, Math.floor(rand() * 0xffffff), n.x, n.y, n.z, length, hx / hl, hy / hl, hz / hl, ulva);
      }
    }
  }
  return Float32Array.from(out);
}
