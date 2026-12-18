/** Mesh stage: mass properties, vertex split, levels of detail, closed low mesh, collision hull, rest poses. */
import { MeshoptSimplifier } from 'meshoptimizer';
import { ConvexHull } from 'three/addons/math/ConvexHull.js';
import { Vector3 } from 'three';

await MeshoptSimplifier.ready;
MeshoptSimplifier.useExperimentalFeatures = true;

/** Volume, centre of mass and inertia tensor about it for density 1, from signed tetrahedra. */
export function massProperties(pos, idx) {
  let volume = 0;
  const first = [0, 0, 0];
  // Second moments xx, yy, zz, xy, xz, yz about the origin.
  const m = [0, 0, 0, 0, 0, 0];
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3;
    const b = idx[t + 1] * 3;
    const c = idx[t + 2] * 3;
    const ax = pos[a], ay = pos[a + 1], az = pos[a + 2];
    const bx = pos[b], by = pos[b + 1], bz = pos[b + 2];
    const cx = pos[c], cy = pos[c + 1], cz = pos[c + 2];
    const det = ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    volume += det / 6;
    const sx = ax + bx + cx, sy = ay + by + cy, sz = az + bz + cz;
    first[0] += (det * sx) / 24;
    first[1] += (det * sy) / 24;
    first[2] += (det * sz) / 24;
    m[0] += (det / 120) * (ax * ax + bx * bx + cx * cx + sx * sx);
    m[1] += (det / 120) * (ay * ay + by * by + cy * cy + sy * sy);
    m[2] += (det / 120) * (az * az + bz * bz + cz * cz + sz * sz);
    m[3] += (det / 120) * (ax * ay + bx * by + cx * cy + sx * sy);
    m[4] += (det / 120) * (ax * az + bx * bz + cx * cz + sx * sz);
    m[5] += (det / 120) * (ay * az + by * bz + cy * cz + sy * sz);
  }
  const com = first.map((v) => v / volume);
  const [x, y, z] = com;
  const xx = m[0] - volume * x * x, yy = m[1] - volume * y * y, zz = m[2] - volume * z * z;
  const xy = m[3] - volume * x * y, xz = m[4] - volume * x * z, yz = m[5] - volume * y * z;
  return { volume, com, inertia: [yy + zz, xx + zz, xx + yy, -xy, -xz, -yz] };
}

/** Principal moments and the rotation (quaternion x, y, z, w) from the principal frame to object space. */
export function principalInertia([ixx, iyy, izz, ixy, ixz, iyz]) {
  // Cyclic Jacobi on a symmetric 3 x 3 matrix.
  const a = [[ixx, ixy, ixz], [ixy, iyy, iyz], [ixz, iyz, izz]];
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 24; sweep++) {
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(a[p][q]) < 1e-18) continue;
      const th = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
      const c = 1 / Math.sqrt(t * t + 1);
      const s = t * c;
      for (let k = 0; k < 3; k++) [a[k][p], a[k][q]] = [c * a[k][p] - s * a[k][q], s * a[k][p] + c * a[k][q]];
      for (let k = 0; k < 3; k++) [a[p][k], a[q][k]] = [c * a[p][k] - s * a[q][k], s * a[p][k] + c * a[q][k]];
      for (let k = 0; k < 3; k++) [v[k][p], v[k][q]] = [c * v[k][p] - s * v[k][q], s * v[k][p] + c * v[k][q]];
    }
  }
  const det = v[0][0] * (v[1][1] * v[2][2] - v[1][2] * v[2][1]) - v[0][1] * (v[1][0] * v[2][2] - v[1][2] * v[2][0]) + v[0][2] * (v[1][0] * v[2][1] - v[1][1] * v[2][0]);
  if (det < 0) for (let k = 0; k < 3; k++) v[k][2] = -v[k][2];
  return { moments: [a[0][0], a[1][1], a[2][2]], rotation: quaternionFromMatrix(v) };
}

function quaternionFromMatrix(m) {
  const t = m[0][0] + m[1][1] + m[2][2];
  let q;
  if (t > 0) {
    const s = Math.sqrt(t + 1) * 2;
    q = [(m[2][1] - m[1][2]) / s, (m[0][2] - m[2][0]) / s, (m[1][0] - m[0][1]) / s, s / 4];
  } else {
    const i = m[0][0] > m[1][1] && m[0][0] > m[2][2] ? 0 : m[1][1] > m[2][2] ? 1 : 2;
    const j = (i + 1) % 3;
    const k = (i + 2) % 3;
    const s = Math.sqrt(1 + m[i][i] - m[j][j] - m[k][k]) * 2;
    q = [0, 0, 0, (m[k][j] - m[j][k]) / s];
    q[i] = s / 4;
    q[j] = (m[j][i] + m[i][j]) / s;
    q[k] = (m[k][i] + m[i][k]) / s;
  }
  return q;
}

/** Edges that do not belong to exactly two triangles with opposite direction. 0 means closed and consistent. */
export function openEdges(idx) {
  const seen = new Map();
  for (let t = 0; t < idx.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = idx[t + k];
      const b = idx[t + ((k + 1) % 3)];
      const key = a < b ? a * 4194304 + b : b * 4194304 + a;
      const e = seen.get(key) ?? [0, 0];
      e[a < b ? 0 : 1]++;
      seen.set(key, e);
    }
  }
  let bad = 0;
  for (const [f, b] of seen.values()) if (f !== 1 || b !== 1) bad++;
  return bad;
}

/** Angle weighted normals of the welded mesh. */
export function smoothNormals(pos, idx) {
  const n = new Float32Array(pos.length);
  const p = (i) => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
  for (let t = 0; t < idx.length; t += 3) {
    const v = [p(idx[t]), p(idx[t + 1]), p(idx[t + 2])];
    const e1 = v[1].map((x, i) => x - v[0][i]);
    const e2 = v[2].map((x, i) => x - v[0][i]);
    const f = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const l = Math.hypot(...f);
    if (l < 1e-18) continue;
    for (let k = 0; k < 3; k++) {
      const a = v[(k + 1) % 3].map((x, i) => x - v[k][i]);
      const b = v[(k + 2) % 3].map((x, i) => x - v[k][i]);
      const cos = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(...a) * Math.hypot(...b) || 1);
      const w = Math.acos(Math.min(1, Math.max(-1, cos))) / l;
      for (let c = 0; c < 3; c++) n[idx[t + k] * 3 + c] += f[c] * w;
    }
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1;
    n[i] /= l;
    n[i + 1] /= l;
    n[i + 2] /= l;
  }
  return n;
}

/** One vertex per position and texture coordinate. */
export function splitAtSeams(pos, idx, uvs) {
  const normals = smoothNormals(pos, idx);
  const map = new Map();
  const out = { position: [], normal: [], uv: [], index: new Uint32Array(idx.length) };
  for (let c = 0; c < idx.length; c++) {
    const i = idx[c];
    const key = `${i}:${Math.round(uvs[c * 2] * 65536)}:${Math.round(uvs[c * 2 + 1] * 65536)}`;
    let v = map.get(key);
    if (v === undefined) {
      v = map.size;
      map.set(key, v);
      out.position.push(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
      out.normal.push(normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]);
      out.uv.push(uvs[c * 2], uvs[c * 2 + 1]);
    }
    out.index[c] = v;
  }
  return { position: new Float32Array(out.position), normal: new Float32Array(out.normal), uv: new Float32Array(out.uv), index: out.index };
}

/** Drops vertices no triangle uses. */
export function compact(mesh, index) {
  const remap = new Int32Array(mesh.position.length / 3).fill(-1);
  let n = 0;
  const idx = new Uint32Array(index.length);
  for (let i = 0; i < index.length; i++) {
    if (remap[index[i]] < 0) remap[index[i]] = n++;
    idx[i] = remap[index[i]];
  }
  const pick = (src, size) => {
    if (!src) return undefined;
    const d = new Float32Array(n * size);
    for (let i = 0; i < remap.length; i++) if (remap[i] >= 0) d.set(src.subarray(i * size, i * size + size), remap[i] * size);
    return d;
  };
  return { position: pick(mesh.position, 3), normal: pick(mesh.normal, 3), uv: pick(mesh.uv, 2), index: idx };
}

/** Coarser version with the same texture layout. `error` is the surface deviation in metres. */
export function simplified(mesh, triangles) {
  const n = mesh.position.length / 3;
  const attr = new Float32Array(n * 5);
  for (let i = 0; i < n; i++) {
    attr.set(mesh.normal.subarray(i * 3, i * 3 + 3), i * 5);
    attr.set(mesh.uv.subarray(i * 2, i * 2 + 2), i * 5 + 3);
  }
  // Normals matter little because shading comes from the object space map, texture stretch matters more.
  const [index, error] = MeshoptSimplifier.simplifyWithAttributes(mesh.index, mesh.position, 3, attr, 5, [0.15, 0.15, 0.15, 0.6, 0.6], null, triangles * 3, 1, []);
  return { ...compact(mesh, index), error: error * MeshoptSimplifier.getScale(mesh.position, 3) };
}

/**
 * Closed mesh on welded positions, ignoring texture seams. Collapsing can pinch two walls of a cleft into one edge,
 * so a few targets are tried until the result is a clean two-manifold.
 */
export function closedLow(pos, idx, triangles) {
  const scale = MeshoptSimplifier.getScale(pos, 3);
  for (let attempt = 0; attempt < 40; attempt++) {
    const target = Math.round(triangles * (1 - 0.0125 * attempt));
    const [index, error] = MeshoptSimplifier.simplify(idx, pos, 3, target * 3, 1, attempt % 2 ? ['Regularize'] : []);
    if (openEdges(index)) continue;
    const mesh = compact({ position: pos }, index);
    return { position: mesh.position, index: mesh.index, error: error * scale };
  }
  throw new Error('no closed low mesh found');
}

// ------------------------------------------------------------------ convex hull

function hullFaces(points) {
  const hull = new ConvexHull().setFromPoints(points);
  return hull.faces.map((f) => ({ n: f.normal.clone(), d: f.constant, v: [f.getEdge(0).head().point, f.getEdge(1).head().point, f.getEdge(2).head().point] }));
}

/**
 * Convex hull with at most `limit` vertices. Starts from the extreme points and keeps adding the hull vertex that
 * sticks out most, so the deviation shrinks as fast as possible.
 */
export function convexHull(pos, limit = 64) {
  const pts = [];
  for (let i = 0; i < pos.length; i += 3) pts.push(new Vector3(pos[i], pos[i + 1], pos[i + 2]));
  const full = [...new Set(hullFaces(pts).flatMap((f) => f.v))];
  const chosen = new Set();
  for (const axis of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 1], [-1, 1, 1], [1, -1, 1], [1, 1, -1]]) {
    const d = new Vector3(...axis);
    const by = (s) => full.reduce((a, b) => (b.dot(d) * s > a.dot(d) * s ? b : a));
    chosen.add(by(1));
    chosen.add(by(-1));
  }
  let gap = Infinity;
  while (true) {
    const faces = hullFaces([...chosen]);
    let far = null;
    gap = 0;
    for (const p of full) {
      if (chosen.has(p)) continue;
      let out = 0;
      for (const f of faces) out = Math.max(out, f.n.dot(p) - f.d);
      if (out > gap) {
        gap = out;
        far = p;
      }
    }
    if (!far || chosen.size >= limit || gap < 1e-5) break;
    chosen.add(far);
  }
  const faces = hullFaces([...chosen]);
  const list = [...new Set(faces.flatMap((f) => f.v))];
  const index = new Uint32Array(faces.flatMap((f) => f.v.map((p) => list.indexOf(p))));
  const position = new Float32Array(list.flatMap((p) => [p.x, p.y, p.z]));
  return { position, index, gap, faces };
}

/**
 * Orientations in which the hull lies still on flat ground: the centre of mass (the origin) projects into the
 * supporting polygon. Sorted by how hard they are to tip over.
 */
export function restPoses(hull, keep = 4) {
  const groups = [];
  for (const f of hull.faces) {
    const g = groups.find((q) => q.n.dot(f.n) > 0.9995);
    if (g) g.v.push(...f.v);
    else groups.push({ n: f.n.clone(), d: f.d, v: [...f.v] });
  }
  const poses = [];
  for (const g of groups) {
    const u = new Vector3(Math.abs(g.n.x) < 0.9 ? 1 : 0, Math.abs(g.n.x) < 0.9 ? 0 : 1, 0).cross(g.n).normalize();
    const w = new Vector3().crossVectors(g.n, u);
    // Polygon around the projected origin, sorted by angle around its centre.
    const p = [...new Set(g.v)].map((q) => [q.dot(u), q.dot(w)]);
    const c = [p.reduce((s, q) => s + q[0], 0) / p.length, p.reduce((s, q) => s + q[1], 0) / p.length];
    p.sort((a, b) => Math.atan2(a[1] - c[1], a[0] - c[0]) - Math.atan2(b[1] - c[1], b[0] - c[0]));
    let margin = Infinity;
    for (let i = 0; i < p.length; i++) {
      const [x0, y0] = p[i];
      const [x1, y1] = p[(i + 1) % p.length];
      const l = Math.hypot(x1 - x0, y1 - y0);
      if (l > 1e-9) margin = Math.min(margin, ((x1 - x0) * -y0 - (y1 - y0) * -x0) / l);
    }
    if (!(margin > 0)) continue;
    // Shortest rotation that turns the face normal straight down.
    const q = [0, 0, 0, 1];
    const dot = -g.n.y;
    if (dot < -0.99999) q.splice(0, 4, 1, 0, 0, 0);
    else {
      const axis = new Vector3().crossVectors(g.n, new Vector3(0, -1, 0));
      const l = Math.hypot(axis.x, axis.y, axis.z, 1 + dot);
      q.splice(0, 4, axis.x / l, axis.y / l, axis.z / l, (1 + dot) / l);
    }
    // Energy needed to roll over the closest edge, relative to the height.
    poses.push({ rotation: q, height: g.d, stability: (Math.hypot(margin, g.d) - g.d) / g.d });
  }
  return poses.sort((a, b) => b.stability - a.stability).slice(0, keep);
}

export function bounds(pos) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i++) {
    min[i % 3] = Math.min(min[i % 3], pos[i]);
    max[i % 3] = Math.max(max[i % 3], pos[i]);
  }
  return { min, max };
}

export function surfaceArea(pos, idx) {
  let sum = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const [a, b, c] = [idx[t] * 3, idx[t + 1] * 3, idx[t + 2] * 3];
    const e1 = [0, 1, 2].map((k) => pos[b + k] - pos[a + k]);
    const e2 = [0, 1, 2].map((k) => pos[c + k] - pos[a + k]);
    sum += Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]) / 2;
  }
  return sum;
}
