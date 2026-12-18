/**
 * What water does to a body: buoyancy of the part that is really below the
 * surface, the pull of the sloping wave, pressure drag on every face that looks
 * into the current, added mass, and the blow of hitting the surface.
 */
import { GRAVITY } from '../app/contracts.ts';
import type { Rigid } from './Rigid.ts';
import { clamp, smoothstep } from './math.ts';

export const WATER_DENSITY = 1025;
const AIR_DENSITY = 1.2;
/** Half density times drag coefficient times pi: force = AIR_DRAG * radius^2 * speed^2. */
export const AIR_DRAG = 0.5 * AIR_DENSITY * 0.47 * Math.PI;
/** Pressure coefficients of faces looking into the current and away from it. */
const FRONT = 1.1;
const BACK = 0.35;
/** Friction coefficient of a wet skin, waves and turbulence of a ball included. */
const SKIN = 0.012;
/**
 * Roughness length of the sand bed, metres. The current slows down towards the bed like
 * ln(1 + height / ROUGH): a pebble on the sand feels much less of it than the mean over the depth.
 */
const ROUGH = 0.0006;

/** Share of the mean current at `height` above the bed in water `depth` deep, 0..1. */
export function nearBed(height: number, depth: number): number {
  if (height <= 0) return 0;
  const log = Math.max(Math.log(1 + Math.max(depth, 0.005) / ROUGH) - 1, 1);
  return Math.min(1, Math.log(1 + height / ROUGH) / log);
}

const cut = new Float64Array(12);

/**
 * Evaluates everything for the current pose into the body. `time` is the moment
 * the forces are needed for. Returns the submerged volume.
 */
export function feelWater(b: Rigid, time: number): number {
  const { patch, p, v, w, r: R, shape } = b;
  b.lift.fill(0); b.liftTorque.fill(0); b.drag.fill(0); b.dragTorque.fill(0);
  b.dragRate = b.spinRate = b.virtualMass = 0;
  b.wetness = 0;
  if (patch.wet < 0.02) return (b.submerged = 0);

  // Water plane in the frame of the body: n.x < d is below the surface.
  const level = patch.surface(p[0], p[2], time);
  const gx = patch.waterX, gz = patch.waterZ;
  const gn = 1 / Math.sqrt(1 + gx * gx + gz * gz);
  const height = (level - p[1]) * gn;
  if (height < -shape.radius) return (b.submerged = 0);
  const wx = -gx * gn, wy = gn, wz = -gz * gn;
  const wet = smoothstep(0.05, 0.5, patch.wet);
  b.wetness = wet;

  // Water moves up and down with the surface, fully so at the top of the column.
  const bed = patch.base;
  const share = clamp((p[1] - bed) / Math.max(level - bed, 0.05), 0, 1);
  const fx = patch.flowX, fy = patch.waterRise * share, fz = patch.flowZ;

  let volume = 0, cx = 0, cy = 0, cz = 0;
  let dx = 0, dy = 0, dz = 0, tx = 0, ty = 0, tz = 0;
  if (shape.sphere) {
    const r = shape.radius;
    const s = clamp(r + height, 0, 2 * r);
    volume = (Math.PI * s * s * (3 * r - s)) / 3;
    if (volume <= 0) return (b.submerged = 0);
    // Centroid of the cap below the plane, measured from the centre.
    const down = (Math.PI * s * s * (2 * r - s) ** 2) / 4 / volume;
    cx = -wx * down; cy = -wy * down; cz = -wz * down;
    const ux = fx - v[0], uy = fy - v[1], uz = fz - v[2];
    const u = Math.sqrt(ux * ux + uy * uy + uz * uz);
    // Wet part of the silhouette seen from the side.
    const area = r * r * Math.acos(clamp(1 - s / r, -1, 1)) - (r - s) * Math.sqrt(Math.max(0, s * (2 * r - s)));
    const k = 0.5 * WATER_DENSITY * 0.55 * area * u;
    dx = k * ux; dy = k * uy; dz = k * uz;
    // Friction of the skin at the bottom of the wet cap: brakes a spinning ball,
    // pushes it along like a wheel, and lets the current set it rolling.
    const lever = r - 0.25 * s;
    const bx = -wx * lever, by = -wy * lever, bz = -wz * lever;
    const sx = ux - (w[1] * bz - w[2] * by), sy = uy - (w[2] * bx - w[0] * bz), sz = uz - (w[0] * by - w[1] * bx);
    const rub = 0.5 * WATER_DENSITY * SKIN * 2 * Math.PI * r * s * Math.sqrt(sx * sx + sy * sy + sz * sz);
    const qx = rub * sx, qy = rub * sy, qz = rub * sz;
    dx += qx; dy += qy; dz += qz;
    tx = by * qz - bz * qy; ty = bz * qx - bx * qz; tz = bx * qy - by * qx;
    // Spinning on the spot: friction of a disc with the radius of the cap.
    const cap = Math.max(0, s * (2 * r - s));
    const pivot = w[0] * wx + w[1] * wy + w[2] * wz;
    const brake = pivot * (0.63 * WATER_DENSITY * SKIN * cap * cap * Math.sqrt(cap) * Math.abs(pivot) + 0.4 * WATER_DENSITY * Math.sqrt(1.2e-6) * cap * cap * Math.sqrt(Math.abs(pivot)));
    tx -= brake * wx; ty -= brake * wy; tz -= brake * wz;
  } else {
    const V = shape.vertices, T = shape.indices, F = shape.faces;
    // Everything in body axes, turned back at the end.
    const nx = R[0] * wx + R[3] * wy + R[6] * wz, ny = R[1] * wx + R[4] * wy + R[7] * wz, nz = R[2] * wx + R[5] * wy + R[8] * wz;
    // The same plane as the mesh sees it (its origin lies at the centre of mass minus shape.com), for the wet look.
    b.dipped[0] = nx; b.dipped[1] = ny; b.dipped[2] = nz;
    b.dipped[3] = height + shape.com.x * nx + shape.com.y * ny + shape.com.z * nz;
    // The current and the body's own motion apart: near the bed the current is slower, the body is not.
    const cx0 = R[0] * fx + R[3] * fy + R[6] * fz, cy0 = R[1] * fx + R[4] * fy + R[7] * fz, cz0 = R[2] * fx + R[5] * fy + R[8] * fz;
    const vx0 = R[0] * v[0] + R[3] * v[1] + R[6] * v[2], vy0 = R[1] * v[0] + R[4] * v[1] + R[7] * v[2], vz0 = R[2] * v[0] + R[5] * v[1] + R[8] * v[2];
    const ox = R[0] * w[0] + R[3] * w[1] + R[6] * w[2], oy = R[1] * w[0] + R[4] * w[1] + R[7] * w[2], oz = R[2] * w[0] + R[5] * w[1] + R[8] * w[2];
    // Height above the undisturbed sand of a point in body axes: h0 + m . k. Below it the sand shields the body.
    const bX = patch.baseX, bZ = patch.baseZ;
    const h0 = p[1] - bed - bX * (p[0] - patch.cx) - bZ * (p[2] - patch.cz);
    const upX = R[3] - bX * R[0] - bZ * R[6], upY = R[4] - bX * R[1] - bZ * R[7], upZ = R[5] - bX * R[2] - bZ * R[8];
    const log = Math.max(Math.log(1 + Math.max(level - bed, 0.005) / ROUGH) - 1, 1);
    const full = ROUGH * Math.expm1(log);
    // Apex on the plane: the lid of the cut body then adds no volume.
    const qx = nx * height, qy = ny * height, qz = nz * height;
    let lx = 0, ly = 0, lz = 0, mx = 0, my = 0, mz = 0, sx = 0, sy = 0, sz = 0;
    for (let t = 0; t < T.length; t += 3) {
      const a = T[t] * 3, e = T[t + 1] * 3, c = T[t + 2] * 3;
      const da = V[a] * nx + V[a + 1] * ny + V[a + 2] * nz - height;
      const db = V[e] * nx + V[e + 1] * ny + V[e + 2] * nz - height;
      const dc = V[c] * nx + V[c + 1] * ny + V[c + 2] * nz - height;
      const below = (da < 0 ? 1 : 0) + (db < 0 ? 1 : 0) + (dc < 0 ? 1 : 0);
      if (below === 0) continue;
      let corners = 0;
      if (below === 3) {
        for (let k = 0; k < 3; k++) { cut[k] = V[a + k]; cut[3 + k] = V[e + k]; cut[6 + k] = V[c + k]; }
        corners = 3;
      } else {
        corners = clipCorner(V, a, e, da, db, corners);
        corners = clipCorner(V, e, c, db, dc, corners);
        corners = clipCorner(V, c, a, dc, da, corners);
      }
      const f = (t / 3) * 4;
      const fnx = F[f], fny = F[f + 1], fnz = F[f + 2];
      for (let k = 2; k < corners; k++) {
        const i = (k - 1) * 3, j = k * 3;
        const ax = cut[0], ay = cut[1], az = cut[2];
        const bx = cut[i], by = cut[i + 1], bz = cut[i + 2];
        const gx1 = cut[j], gy1 = cut[j + 1], gz1 = cut[j + 2];
        const px = ax - qx, py = ay - qy, pz = az - qz;
        const rx = bx - qx, ry = by - qy, rz = bz - qz;
        const kx = gx1 - qx, ky = gy1 - qy, kz = gz1 - qz;
        const det = (px * (ry * kz - rz * ky) + py * (rz * kx - rx * kz) + pz * (rx * ky - ry * kx)) / 6;
        volume += det;
        sx += det * (ax + bx + gx1 + qx); sy += det * (ay + by + gy1 + qy); sz += det * (az + bz + gz1 + qz);

        // Pressure of the relative current on this wet piece, if it is not in the sand.
        const mx1 = (ax + bx + gx1) / 3, my1 = (ay + by + gy1) / 3, mz1 = (az + bz + gz1) / 3;
        const above = h0 + mx1 * upX + my1 * upY + mz1 * upZ;
        if (above <= 0) continue;
        const near = above >= full ? 1 : Math.log(1 + above / ROUGH) / log;
        const vx = near * cx0 - vx0 - (oy * mz1 - oz * my1), vy = near * cy0 - vy0 - (oz * mx1 - ox * mz1), vz = near * cz0 - vz0 - (ox * my1 - oy * mx1);
        const un = vx * fnx + vy * fny + vz * fnz;
        const e1x = bx - ax, e1y = by - ay, e1z = bz - az, e2x = gx1 - ax, e2y = gy1 - ay, e2z = gz1 - az;
        const area = 0.5 * Math.sqrt((e1y * e2z - e1z * e2y) ** 2 + (e1z * e2x - e1x * e2z) ** 2 + (e1x * e2y - e1y * e2x) ** 2);
        const pressure = 0.5 * WATER_DENSITY * area * un * Math.abs(un) * (un < 0 ? FRONT : BACK);
        const skin = 0.5 * WATER_DENSITY * 0.02 * area * Math.sqrt(vx * vx + vy * vy + vz * vz);
        const hx = fnx * pressure + vx * skin, hy = fny * pressure + vy * skin, hz = fnz * pressure + vz * skin;
        lx += hx; ly += hy; lz += hz;
        mx += my1 * hz - mz1 * hy; my += mz1 * hx - mx1 * hz; mz += mx1 * hy - my1 * hx;
      }
    }
    if (volume <= 1e-12) return (b.submerged = 0);
    const s = 1 / (4 * volume);
    sx *= s; sy *= s; sz *= s;
    cx = R[0] * sx + R[1] * sy + R[2] * sz; cy = R[3] * sx + R[4] * sy + R[5] * sz; cz = R[6] * sx + R[7] * sy + R[8] * sz;
    dx = R[0] * lx + R[1] * ly + R[2] * lz; dy = R[3] * lx + R[4] * ly + R[5] * lz; dz = R[6] * lx + R[7] * ly + R[8] * lz;
    tx = R[0] * mx + R[1] * my + R[2] * mz; ty = R[3] * mx + R[4] * my + R[5] * mz; tz = R[6] * mx + R[7] * my + R[8] * mz;
  }

  volume = Math.min(volume, shape.volume) * wet;
  const part = volume / shape.volume;
  const g = WATER_DENSITY * GRAVITY * volume;
  // Sideways the body also feels the pressure field that accelerates the water itself.
  b.lift[0] = -1.5 * gx * g; b.lift[1] = g; b.lift[2] = -1.5 * gz * g;
  b.liftTorque[0] = cy * b.lift[2] - cz * b.lift[1];
  b.liftTorque[1] = cz * b.lift[0] - cx * b.lift[2];
  b.liftTorque[2] = cx * b.lift[1] - cy * b.lift[0];
  b.virtualMass = 0.5 * WATER_DENSITY * volume;

  // The current where the body is: at its centre, but not lower than half its size above the bed.
  const mean = shape.meanRadius;
  const near = nearBed(Math.max(p[1] - bed, 0.5 * mean), level - bed);
  const ux = near * fx - v[0], uy = near * fy - v[1], uz = near * fz - v[2];
  const across = ux * ux + uz * uz;
  // Fast water over a stone on the bed sucks at the part of it that stands out of the sand.
  if (p[1] - mean < bed + 0.5 * mean) dy += 0.5 * WATER_DENSITY * 0.22 * Math.PI * mean * mean * part * clamp((p[1] + mean - bed) / (2 * mean), 0, 1) * across;
  const u = Math.sqrt(across + uy * uy);
  b.drag[0] = dx * wet; b.drag[1] = dy * wet; b.drag[2] = dz * wet;
  b.dragTorque[0] = tx * wet; b.dragTorque[1] = ty * wet; b.dragTorque[2] = tz * wet;
  const total = b.mass + b.virtualMass;
  const force = Math.hypot(b.drag[0], b.drag[1], b.drag[2]);
  // Derivative of quadratic drag with respect to speed, per mass. Keeps the explicit force from overshooting.
  b.dragRate = u > 1e-4 ? (2 * force) / (u * total) : 0;
  const torque = Math.hypot(b.dragTorque[0], b.dragTorque[1], b.dragTorque[2]);
  const inertia = 3 / (b.inverse[0] + b.inverse[1] + b.inverse[2]);
  b.spinRate = (2 * torque * shape.meanRadius) / (inertia * Math.max(u, b.spinSpeed * shape.meanRadius, 0.05)) + 1.2 * part;

  // Bodies at the surface lose their bobbing to the waves they make.
  const edge = 4 * part * (1 - part);
  if (edge > 0.001) {
    const spring = WATER_DENSITY * GRAVITY * Math.PI * shape.meanRadius ** 2 * edge;
    const damping = 2 * (b.kind === 'ball' ? 0.3 : 0.22) * Math.sqrt(spring * total);
    b.drag[1] += damping * uy;
    b.dragRate = Math.max(b.dragRate, damping / total);
  }
  return (b.submerged = volume);
}

/** Adds the corner a and, when the edge a-b crosses the surface, the crossing. */
function clipCorner(V: Float32Array, a: number, b: number, da: number, db: number, n: number): number {
  if (da < 0) { const o = n * 3; cut[o] = V[a]; cut[o + 1] = V[a + 1]; cut[o + 2] = V[a + 2]; n++; }
  if (da < 0 !== db < 0) {
    const t = da / (da - db), o = n * 3;
    cut[o] = V[a] + (V[b] - V[a]) * t; cut[o + 1] = V[a + 1] + (V[b + 1] - V[a + 1]) * t; cut[o + 2] = V[a + 2] + (V[b + 2] - V[a + 2]) * t;
    n++;
  }
  return n;
}

/** Drag in air: negligible for stones, everything for a beach ball. */
export function feelAir(b: Rigid, wind: { x: number; z: number }, h: number): void {
  const { v, shape } = b;
  const ux = wind.x - v[0], uy = -v[1], uz = wind.z - v[2];
  const u = Math.sqrt(ux * ux + uy * uy + uz * uz);
  const bare = 1 - b.submerged / shape.volume;
  const rate = (AIR_DRAG * shape.meanRadius ** 2 * u * bare) / (b.mass + b.virtualMass);
  const k = (rate * h) / (1 + rate * h);
  v[0] += ux * k; v[1] += uy * k; v[2] += uz * k;
  const s = 1 / (1 + 0.25 * rate * h);
  b.w[0] *= s; b.w[1] *= s; b.w[2] *= s;
}
