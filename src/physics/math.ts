/** Small numeric helpers. Everything writes into caller owned arrays, nothing allocates per frame. */
import type { Vec3 } from '../app/contracts.ts';

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
export const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
export const smoothstep = (a: number, b: number, v: number): number => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
export const vec = (x = 0, y = 0, z = 0): Vec3 => ({ x, y, z });
export const finite = (...v: number[]): boolean => v.every(Number.isFinite);

/** Symmetric 3x3 matrices are stored as xx, yy, zz, xy, xz, yz. */
export type Sym = Float64Array;

/** Row-major rotation matrix of a unit quaternion. */
export function rotationMatrix(m: Float64Array, x: number, y: number, z: number, w: number): void {
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  m[0] = 1 - yy - zz; m[1] = xy - wz; m[2] = xz + wy;
  m[3] = xy + wz; m[4] = 1 - xx - zz; m[5] = yz - wx;
  m[6] = xz - wy; m[7] = yz + wx; m[8] = 1 - xx - yy;
}

/** Quaternion of a row-major rotation matrix. */
export function quaternionOf(m: ArrayLike<number>): [number, number, number, number] {
  const t = m[0] + m[4] + m[8];
  let q: [number, number, number, number];
  if (t > 0) {
    const s = 0.5 / Math.sqrt(t + 1);
    q = [(m[7] - m[5]) * s, (m[2] - m[6]) * s, (m[3] - m[1]) * s, 0.25 / s];
  } else if (m[0] > m[4] && m[0] > m[8]) {
    const s = 2 * Math.sqrt(1 + m[0] - m[4] - m[8]);
    q = [0.25 * s, (m[1] + m[3]) / s, (m[2] + m[6]) / s, (m[7] - m[5]) / s];
  } else if (m[4] > m[8]) {
    const s = 2 * Math.sqrt(1 + m[4] - m[0] - m[8]);
    q = [(m[1] + m[3]) / s, 0.25 * s, (m[5] + m[7]) / s, (m[2] - m[6]) / s];
  } else {
    const s = 2 * Math.sqrt(1 + m[8] - m[0] - m[4]);
    q = [(m[2] + m[6]) / s, (m[5] + m[7]) / s, 0.25 * s, (m[3] - m[1]) / s];
  }
  const n = 1 / Math.hypot(...q);
  return [q[0] * n, q[1] * n, q[2] * n, q[3] * n];
}

/** a * b */
export function quatMultiply(a: ArrayLike<number>, b: ArrayLike<number>): [number, number, number, number] {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

export function quatAxisAngle(x: number, y: number, z: number, angle: number): [number, number, number, number] {
  const s = Math.sin(angle / 2);
  return [x * s, y * s, z * s, Math.cos(angle / 2)];
}

/** Turns q by the angular velocity w over dt, exactly, and renormalises. */
export function spin(q: Float64Array, wx: number, wy: number, wz: number, dt: number): void {
  const w = Math.sqrt(wx * wx + wy * wy + wz * wz);
  const half = 0.5 * w * dt;
  const s = w > 1e-9 ? Math.sin(half) / w : 0.5 * dt;
  const ax = wx * s, ay = wy * s, az = wz * s, aw = Math.cos(half);
  const x = q[0], y = q[1], z = q[2], k = q[3];
  const nx = aw * x + ax * k + ay * z - az * y;
  const ny = aw * y - ax * z + ay * k + az * x;
  const nz = aw * z + ax * y - ay * x + az * k;
  const nw = aw * k - ax * x - ay * y - az * z;
  const n = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz + nw * nw);
  q[0] = nx * n; q[1] = ny * n; q[2] = nz * n; q[3] = nw * n;
}

/** Angular velocity that turns a into b within dt. */
export function spinBetween(out: Float64Array, a: ArrayLike<number>, b: ArrayLike<number>, dt: number): void {
  let x = -b[3] * a[0] + b[0] * a[3] - b[1] * a[2] + b[2] * a[1];
  let y = -b[3] * a[1] + b[0] * a[2] + b[1] * a[3] - b[2] * a[0];
  let z = -b[3] * a[2] - b[0] * a[1] + b[1] * a[0] + b[2] * a[3];
  let w = b[3] * a[3] + b[0] * a[0] + b[1] * a[1] + b[2] * a[2];
  if (w < 0) { x = -x; y = -y; z = -z; w = -w; }
  const s = Math.sqrt(x * x + y * y + z * z);
  const k = s > 1e-9 ? (2 * Math.atan2(s, w)) / (s * dt) : 2 / dt;
  out[0] = x * k; out[1] = y * k; out[2] = z * k;
}

export function invertSym(out: Sym, a: Sym): void {
  const [xx, yy, zz, xy, xz, yz] = a;
  const c0 = yy * zz - yz * yz;
  const c1 = xz * yz - xy * zz;
  const c2 = xy * yz - xz * yy;
  const d = 1 / (xx * c0 + xy * c1 + xz * c2);
  out[0] = c0 * d; out[1] = (xx * zz - xz * xz) * d; out[2] = (xx * yy - xy * xy) * d;
  out[3] = c1 * d; out[4] = c2 * d; out[5] = (xy * xz - xx * yz) * d;
}

/** out = R * a * transpose(R) */
export function rotateSym(out: Sym, r: Float64Array, a: Sym): void {
  const xx = a[0], yy = a[1], zz = a[2], xy = a[3], xz = a[4], yz = a[5];
  const m00 = r[0] * xx + r[1] * xy + r[2] * xz, m01 = r[0] * xy + r[1] * yy + r[2] * yz, m02 = r[0] * xz + r[1] * yz + r[2] * zz;
  const m10 = r[3] * xx + r[4] * xy + r[5] * xz, m11 = r[3] * xy + r[4] * yy + r[5] * yz, m12 = r[3] * xz + r[4] * yz + r[5] * zz;
  const m20 = r[6] * xx + r[7] * xy + r[8] * xz, m21 = r[6] * xy + r[7] * yy + r[8] * yz, m22 = r[6] * xz + r[7] * yz + r[8] * zz;
  out[0] = m00 * r[0] + m01 * r[1] + m02 * r[2];
  out[1] = m10 * r[3] + m11 * r[4] + m12 * r[5];
  out[2] = m20 * r[6] + m21 * r[7] + m22 * r[8];
  out[3] = m00 * r[3] + m01 * r[4] + m02 * r[5];
  out[4] = m00 * r[6] + m01 * r[7] + m02 * r[8];
  out[5] = m10 * r[6] + m11 * r[7] + m12 * r[8];
}

/** Principal moments and axes of a symmetric matrix (cyclic Jacobi). Columns of `axes` are the axes, row-major. */
export function principalAxes(a: ArrayLike<number>): { moments: [number, number, number]; axes: Float64Array } {
  const m = [[a[0], a[3], a[4]], [a[3], a[1], a[5]], [a[4], a[5], a[2]]];
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const scale = Math.abs(a[0]) + Math.abs(a[1]) + Math.abs(a[2]) + 1e-300;
  for (let sweep = 0; sweep < 24; sweep++) {
    if (Math.abs(m[0][1]) + Math.abs(m[0][2]) + Math.abs(m[1][2]) < 1e-13 * scale) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]] as const) {
      if (Math.abs(m[p][q]) < 1e-300) continue;
      const theta = (m[q][q] - m[p][p]) / (2 * m[p][q]);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1);
      const s = t * c;
      for (let k = 0; k < 3; k++) { const kp = m[k][p], kq = m[k][q]; m[k][p] = c * kp - s * kq; m[k][q] = s * kp + c * kq; }
      for (let k = 0; k < 3; k++) { const pk = m[p][k], qk = m[q][k]; m[p][k] = c * pk - s * qk; m[q][k] = s * pk + c * qk; }
      for (let k = 0; k < 3; k++) { const kp = v[k][p], kq = v[k][q]; v[k][p] = c * kp - s * kq; v[k][q] = s * kp + c * kq; }
    }
  }
  const axes = new Float64Array([v[0][0], v[0][1], v[0][2], v[1][0], v[1][1], v[1][2], v[2][0], v[2][1], v[2][2]]);
  const det = axes[0] * (axes[4] * axes[8] - axes[5] * axes[7]) - axes[1] * (axes[3] * axes[8] - axes[5] * axes[6]) + axes[2] * (axes[3] * axes[7] - axes[4] * axes[6]);
  if (det < 0) { axes[2] = -axes[2]; axes[5] = -axes[5]; axes[8] = -axes[8]; }
  return { moments: [m[0][0], m[1][1], m[2][2]], axes };
}
