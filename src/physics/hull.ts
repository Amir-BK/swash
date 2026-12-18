/** Convex shapes: mass properties, the points that touch sand, and the part below a water plane. */
import type { Vec3 } from '../app/contracts.ts';

export interface ContactPoints {
  count: number;
  /** xyz relative to the centre of mass. */
  position: Float64Array;
  /** Outward unit normals. */
  normal: Float64Array;
  /** Share of the surface in square metres. */
  area: Float64Array;
}

export interface BodyShape {
  /** Spheres have no triangles and roll analytically. */
  sphere: boolean;
  /** xyz relative to the centre of mass, metres. */
  vertices: Float32Array;
  indices: Uint32Array;
  /** Per triangle: unit normal and area. */
  faces: Float64Array;
  volume: number;
  surface: number;
  /** Centre of mass in the frame of the input points. */
  com: Vec3;
  /** Second moments for density 1 about the centre of mass: xx, yy, zz, xy, xz, yz. */
  inertia: Float64Array;
  /** Distance of the farthest vertex. */
  radius: number;
  /** Radius of the sphere with the same volume. */
  meanRadius: number;
  contact: ContactPoints;
}

/** Largest number of hull vertices that Rapier and the sand contact have to deal with. */
const MAX_VERTICES = 40;
const MAX_CONTACTS = 48;

/** Evenly spread directions (Fibonacci spiral). */
export function directions(count: number): Float64Array {
  const out = new Float64Array(count * 3);
  for (let i = 0; i < count; i++) {
    const y = 1 - (2 * (i + 0.5)) / count;
    const r = Math.sqrt(1 - y * y);
    const a = i * 2.399963229728653;
    out[i * 3] = Math.cos(a) * r; out[i * 3 + 1] = y; out[i * 3 + 2] = Math.sin(a) * r;
  }
  return out;
}

/** Keeps the points that stick out farthest in evenly spread directions. */
export function thin(points: ArrayLike<number>, max = MAX_VERTICES): Float32Array {
  const n = Math.floor(points.length / 3);
  if (n <= max) return Float32Array.from(points as ArrayLike<number>);
  const dirs = directions(max);
  const keep = new Set<number>();
  for (let d = 0; d < dirs.length; d += 3) {
    let best = 0, far = -Infinity;
    for (let i = 0; i < n; i++) {
      const s = points[i * 3] * dirs[d] + points[i * 3 + 1] * dirs[d + 1] + points[i * 3 + 2] * dirs[d + 2];
      if (s > far) { far = s; best = i; }
    }
    keep.add(best);
  }
  const out = new Float32Array(keep.size * 3);
  let o = 0;
  for (const i of keep) for (let k = 0; k < 3; k++) out[o++] = points[i * 3 + k];
  return out;
}

/** Volume, centre and second moments of a closed mesh with density 1. */
export function massOf(v: ArrayLike<number>, idx: ArrayLike<number>): { volume: number; com: [number, number, number]; inertia: Float64Array } {
  // Relative to one vertex so distant meshes lose no precision.
  const ox = v[0], oy = v[1], oz = v[2];
  let vol = 0, cx = 0, cy = 0, cz = 0;
  let xx = 0, yy = 0, zz = 0, xy = 0, xz = 0, yz = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
    const ax = v[a] - ox, ay = v[a + 1] - oy, az = v[a + 2] - oz;
    const bx = v[b] - ox, by = v[b + 1] - oy, bz = v[b + 2] - oz;
    const dx = v[c] - ox, dy = v[c + 1] - oy, dz = v[c + 2] - oz;
    const det = ax * (by * dz - bz * dy) + ay * (bz * dx - bx * dz) + az * (bx * dy - by * dx);
    vol += det / 6;
    cx += (det * (ax + bx + dx)) / 24; cy += (det * (ay + by + dy)) / 24; cz += (det * (az + bz + dz)) / 24;
    const k = det / 120;
    const sum = (p: number, q: number, r: number, s: number, u: number, w: number): number => (p + q + r) * (s + u + w) + p * s + q * u + r * w;
    xx += k * sum(ax, bx, dx, ax, bx, dx); yy += k * sum(ay, by, dy, ay, by, dy); zz += k * sum(az, bz, dz, az, bz, dz);
    xy += k * sum(ax, bx, dx, ay, by, dy); xz += k * sum(ax, bx, dx, az, bz, dz); yz += k * sum(ay, by, dy, az, bz, dz);
  }
  cx /= vol; cy /= vol; cz /= vol;
  xx -= vol * cx * cx; yy -= vol * cy * cy; zz -= vol * cz * cz;
  xy -= vol * cx * cy; xz -= vol * cx * cz; yz -= vol * cy * cz;
  return { volume: vol, com: [cx + ox, cy + oy, cz + oz], inertia: new Float64Array([yy + zz, xx + zz, xx + yy, -xy, -xz, -yz]) };
}

/**
 * Builds the shape from hull vertices and outward triangles. `grow` scales it
 * about its centre, which gives back the volume lost by thinning out vertices.
 */
export function hullShape(vertices: ArrayLike<number>, triangles: ArrayLike<number>, grow = 1): BodyShape {
  const indices = Uint32Array.from(triangles);
  let m = massOf(vertices, indices);
  if (m.volume < 0) {
    for (let t = 0; t < indices.length; t += 3) { const k = indices[t + 1]; indices[t + 1] = indices[t + 2]; indices[t + 2] = k; }
    m = massOf(vertices, indices);
  }
  const n = vertices.length / 3;
  const v = new Float32Array(n * 3);
  let radius = 0;
  for (let i = 0; i < n; i++) {
    const x = (vertices[i * 3] - m.com[0]) * grow, y = (vertices[i * 3 + 1] - m.com[1]) * grow, z = (vertices[i * 3 + 2] - m.com[2]) * grow;
    v[i * 3] = x; v[i * 3 + 1] = y; v[i * 3 + 2] = z;
    radius = Math.max(radius, Math.hypot(x, y, z));
  }
  const volume = m.volume * grow ** 3;
  const meanRadius = Math.cbrt((3 * volume) / (4 * Math.PI));

  const count = indices.length / 3;
  const faces = new Float64Array(count * 4);
  const normal = new Float64Array(n * 3);
  const area = new Float64Array(n);
  const extra: { x: number; y: number; z: number; nx: number; ny: number; nz: number; area: number }[] = [];
  let surface = 0;
  for (let t = 0; t < count; t++) {
    const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
    const ux = v[b] - v[a], uy = v[b + 1] - v[a + 1], uz = v[b + 2] - v[a + 2];
    const wx = v[c] - v[a], wy = v[c + 1] - v[a + 1], wz = v[c + 2] - v[a + 2];
    let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    const l = Math.hypot(nx, ny, nz);
    const s = l / 2;
    nx /= l || 1; ny /= l || 1; nz /= l || 1;
    faces[t * 4] = nx; faces[t * 4 + 1] = ny; faces[t * 4 + 2] = nz; faces[t * 4 + 3] = s;
    surface += s;
    const long = Math.max(Math.hypot(ux, uy, uz), Math.hypot(wx, wy, wz), Math.hypot(wx - ux, wy - uy, wz - uz));
    // Large flat faces carry load in their middle too.
    const middle = long > 0.95 * meanRadius && s > 0.18 * meanRadius * meanRadius;
    if (middle) extra.push({ x: (v[a] + v[b] + v[c]) / 3, y: (v[a + 1] + v[b + 1] + v[c + 1]) / 3, z: (v[a + 2] + v[b + 2] + v[c + 2]) / 3, nx, ny, nz, area: s * 0.5 });
    const share = (middle ? 0.5 : 1) * (s / 3);
    for (const i of [a / 3, b / 3, c / 3]) {
      area[i] += share;
      normal[i * 3] += nx * share; normal[i * 3 + 1] += ny * share; normal[i * 3 + 2] += nz * share;
    }
  }
  extra.sort((p, q) => q.area - p.area);
  extra.length = Math.min(extra.length, MAX_CONTACTS - n);
  const total = n + extra.length;
  const contact: ContactPoints = { count: total, position: new Float64Array(total * 3), normal: new Float64Array(total * 3), area: new Float64Array(total) };
  for (let i = 0; i < n; i++) {
    const l = Math.hypot(normal[i * 3], normal[i * 3 + 1], normal[i * 3 + 2]) || 1;
    for (let k = 0; k < 3; k++) { contact.position[i * 3 + k] = v[i * 3 + k]; contact.normal[i * 3 + k] = normal[i * 3 + k] / l; }
    contact.area[i] = area[i];
  }
  extra.forEach((e, j) => {
    contact.position.set([e.x, e.y, e.z], (n + j) * 3);
    contact.normal.set([e.nx, e.ny, e.nz], (n + j) * 3);
    contact.area[n + j] = e.area;
  });
  return {
    sphere: false, vertices: v, indices, faces, volume, surface, com: { x: m.com[0], y: m.com[1], z: m.com[2] },
    inertia: m.inertia.map((x) => x * grow ** 5), radius, meanRadius, contact,
  };
}

/** `hollow` spheres keep their mass in the skin, like a beach ball. */
export function sphereShape(radius: number, hollow = false): BodyShape {
  const volume = (4 / 3) * Math.PI * radius ** 3;
  const i = volume * radius * radius * (hollow ? 2 / 3 : 2 / 5);
  // World-fixed pattern: the sphere turns underneath it, so rolling stays perfectly smooth.
  const rings = [[0, 1], [38, 6], [72, 8]] as const;
  const list: number[] = [];
  for (const [angle, n] of rings) {
    const a = (angle * Math.PI) / 180;
    for (let k = 0; k < n; k++) {
      const p = (k / n) * 2 * Math.PI;
      list.push(Math.sin(a) * Math.cos(p), -Math.cos(a), Math.sin(a) * Math.sin(p));
    }
  }
  const count = list.length / 3;
  const contact: ContactPoints = { count, position: new Float64Array(list.map((x) => x * radius)), normal: new Float64Array(list), area: new Float64Array(count) };
  const zone = (from: number, to: number, n: number): number => (2 * Math.PI * radius * radius * (Math.cos((from * Math.PI) / 180) - Math.cos((to * Math.PI) / 180))) / n;
  for (let k = 0; k < count; k++) contact.area[k] = k === 0 ? zone(0, 19, 1) : k <= 6 ? zone(19, 55, 6) : zone(55, 90, 8);
  return {
    sphere: true, vertices: new Float32Array(0), indices: new Uint32Array(0), faces: new Float64Array(0), volume, surface: 4 * Math.PI * radius * radius,
    com: { x: 0, y: 0, z: 0 }, inertia: new Float64Array([i, i, i, 0, 0, 0]), radius, meanRadius: radius, contact,
  };
}
