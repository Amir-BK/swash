/**
 * Contact between a body and sand, solved on the level of velocities.
 *
 * Sand is plastic. Each surface point below the undisturbed surface can carry at
 * most a certain force: proportional to the volume it has displaced (resistive
 * force theory of granular media), plus cohesion of damp sand, plus the inertia of
 * the grains that have to get out of the way. Below that limit the point does not
 * move at all; beyond it the sand yields and the body sinks until it can carry the
 * load. Only velocities are corrected, never positions, therefore nothing is ever
 * pushed back out and a body at rest does not creep.
 */
import type { Rigid } from './Rigid.ts';
import { clamp, smoothstep } from './math.ts';

const MAX = 64;
/** Bulk density of wet sand, kg per cubic metre. */
const SAND_DENSITY = 1750;

// Workspace of one solve: arm, contact frame, effective masses, impulses.
const arm = new Float64Array(MAX * 3);
const axes = new Float64Array(MAX * 9);
/** Angular response to a unit impulse along each axis. */
const turn = new Float64Array(MAX * 9);
const effective = new Float64Array(MAX * 3);
const impulse = new Float64Array(MAX * 3);
const limit = new Float64Array(MAX);
const goal = new Float64Array(MAX);
const which = new Int32Array(MAX);

export interface SandLaw {
  /** Force per displaced volume, N/m3. */
  stiffness: number;
  /** Pa */
  cohesion: number;
  /** Pa per m/s */
  viscosity: number;
  /** Bearing per metre of the width of the footprint, Pa/m, see WIDTH_BEARING. */
  width: number;
}

/** Strength of sand as a function of moisture and looseness, both 0..1. Damp is firmest, flooded and stirred is soup. */
export function sandLaw(moisture: number, looseness: number, out: SandLaw): SandLaw {
  const damp = smoothstep(0.1, 0.45, moisture);
  const flooded = smoothstep(0.85, 1, moisture);
  const firm = 1 - 0.7 * clamp(looseness, 0, 1);
  out.stiffness = (1.0e6 + 1.8e6 * damp - 1.4e6 * flooded) * firm;
  out.cohesion = (300 + 2700 * damp - 2500 * flooded) * firm;
  out.viscosity = 3000 + 12000 * damp - 5000 * flooded;
  // Flooded sand weighs only its weight under water on the wedge: 10 instead of 17 kN/m3.
  out.width = WIDTH_BEARING * firm * (1 - 0.42 * flooded);
  return out;
}

/**
 * Bearing of sand per metre of the width of the footprint, Pa/m: Terzaghi's width term 0.5 gamma B N_gamma s_gamma,
 * with the unit weight of sand (17 kN/m3), N_gamma = 35 for the angle of friction of beach sand (33 degrees, Vesic)
 * and the shape factor of a round footing, 0.6. A wider footprint has to shear a bigger wedge of sand aside before it
 * sinks. The stiffness above (force per displaced volume, the resistive force theory of granular media) was fitted to
 * stones of the hand (drop, furrow in lab/physics/headless.ts), whose footprints are at most CALIBRATED wide: it holds
 * their share of this term already, and only what a wider footprint adds is added. Without it a boulder laid down on
 * dry sand sank by a fifth of its radius, 17 cm for one of 4.7 t and 25 cm for one of 16 t, and pushed hundreds of
 * litres of sand up beside it, where Terzaghi's bearing capacity gives 5 to 8 cm. Loose sand fails by punching rather
 * than by a full wedge (Terzaghi's local shear) and bears about a third, as it does with depth (`firm` in sandLaw).
 */
const WIDTH_BEARING = 0.5 * SAND_DENSITY * 9.81 * 35 * 0.6;
/** Width of the footprints the stiffness was fitted to, m: a stone of 25 kg pressed 3 cm deep. */
const CALIBRATED = 0.25;

const LAW: SandLaw = { stiffness: 1e6, cohesion: 300, viscosity: 3000, width: WIDTH_BEARING };

/** Thickness of the top layer of flooded sand that a strong current keeps moving, metres. */
const SHEET = 0.012;
/** How fast a body at rest sinks into that layer, m/s: it digs itself in within a wave or two. */
const CREEP = 0.005;
/** A body that slides through that layer ploughs into it: sinking speed per sliding speed. */
const PLOUGH = 0.15;
/** The deepest a body digs itself in, relative to the height of its centre over its lowest point. */
const BURY = 0.6;

/**
 * How deep the current keeps the sand moving around a body, metres. A pebble in the swash
 * sinks into that layer until it rests on firm sand, as real ones do, and then holds better.
 */
export function sheetOf(b: Rigid): number {
  const { patch } = b;
  // Driftwood and balls float before they could dig in.
  if ((b.kind !== 'rock' && b.kind !== 'shell') || patch.wet < 0.25) return 0;
  const speed = Math.hypot(patch.flowX, patch.flowZ);
  const flow = smoothstep(0.85, 1, patch.moisture) * smoothstep(0.25, 0.6, patch.wet) * smoothstep(0.45, 1.2, speed);
  return flow > 0 ? flow * Math.min(SHEET, BURY * -b.lowest()) : 0;
}

/** How much more dry sand holds a body that slides over it than damp sand does: twice as much. */
const DRY_PLOUGH = 1;

/**
 * Sliding friction on sand. Dry sand heaps up in front of a body that slides over it, so pulling a sledge
 * over dry sand takes about twice the force that damp sand needs (Fall et al., PRL 112, 175502, 2014).
 * A heavy stone that the hands drag over damp sand therefore gets stuck where the sand dries. A ball rolls
 * instead and keeps its own value.
 */
export function frictionOf(b: Rigid): number {
  const { onSand } = b.material;
  return b.kind === 'ball' ? onSand : onSand * (1 + DRY_PLOUGH * (1 - smoothstep(0.08, 0.4, b.patch.moisture)));
}

/** Rolling resistance as a lever arm relative to the radius: little on firm wet sand, a lot on dry ripples. */
export function rollingOf(b: Rigid): number {
  const dry = 1 - smoothstep(0.08, 0.4, b.patch.moisture);
  return b.material.rolling * (1 + (b.kind === 'ball' ? 4.5 : 2.5) * dry);
}

/**
 * Changes v and w of the body so that it respects the sand during the next `h` seconds.
 * Returns the sum of normal impulses in newton seconds.
 */
export function solveSand(b: Rigid, inverseMass: number, h: number, iterations: number): number {
  const { shape, patch, p, v, w, r: R, inverse: I, material } = b;
  const points = shape.contact;
  const { position: C, normal: N, area: A } = points;
  const mean = shape.meanRadius;
  const ball = b.kind === 'ball';
  const ceiling = patch.top + 0.02;
  sandLaw(patch.moisture, patch.looseness, LAW);
  const sheet = sheetOf(b);
  const friction = frictionOf(b);

  let n = 0;
  let sink = 0;
  let fastest = 0;
  for (let i = 0; i < points.count; i++) {
    const c = i * 3;
    let rx = C[c], ry = C[c + 1], rz = C[c + 2];
    let nx = N[c], ny = N[c + 1], nz = N[c + 2];
    if (!shape.sphere) {
      const lx = rx, ly = ry, lz = rz;
      ry = R[3] * lx + R[4] * ly + R[5] * lz;
      if (p[1] + ry > ceiling) { b.normalForce[i] = 0; continue; }
      rx = R[0] * lx + R[1] * ly + R[2] * lz;
      rz = R[6] * lx + R[7] * ly + R[8] * lz;
      const mx = nx, my = ny, mz = nz;
      nx = R[0] * mx + R[1] * my + R[2] * mz;
      ny = R[3] * mx + R[4] * my + R[5] * mz;
      nz = R[6] * mx + R[7] * my + R[8] * mz;
    } else if (p[1] + ry > ceiling) { b.normalForce[i] = 0; continue; }

    const x = p[0] + rx, y = p[1] + ry, z = p[2] + rz;
    const mapped = patch.at(x, z);
    const free = patch.free(x, z);
    let vx = v[0] + w[1] * rz - w[2] * ry;
    let vy = v[1] + w[2] * rx - w[0] * rz;
    let vz = v[2] + w[0] * ry - w[1] * rx;
    const deep = Math.max(mapped, free) - y - 0.5 * h * vy;
    if (deep <= 0) { b.normalForce[i] = 0; continue; }

    // Is there still sand right below the point? The map is coarse compared with a stone,
    // so steep flanks get more tolerance, and a body at rest remembers its own gaps.
    const down = -ny;
    let hold: number;
    if (b.restKnown) {
      hold = 1 - smoothstep(0.004, 0.012, y - mapped - b.rest[i]);
    } else {
      const flank = Math.min(Math.sqrt(Math.max(0, 1 - ny * ny)) / Math.max(down, 0.3), 2);
      const slack = clamp(0.06 * mean, 0.004, 0.015) + 0.02 * flank;
      hold = 1 - smoothstep(slack, 2 * slack, y - mapped);
    }
    if (hold <= 0.001) { b.normalForce[i] = 0; continue; }

    // The sand pushes along its own normal at first touch and more and more along the body's when buried.
    const printed = smoothstep(0.004, 0.02, free - mapped);
    const sx = patch.gx + (patch.baseX - patch.gx) * printed;
    const sz = patch.gz + (patch.baseZ - patch.gz) * printed;
    const gn = 1 / Math.sqrt(1 + sx * sx + sz * sz);
    const k = 0.5 * smoothstep(0, 0.35 * mean, deep);
    let dx = -sx * gn * (1 - k) - nx * k;
    let dy = gn * (1 - k) - ny * k;
    let dz = -sz * gn * (1 - k) - nz * k;
    const dn = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
    dx *= dn; dy *= dn; dz *= dn;
    const facing = -(dx * nx + dy * ny + dz * nz);
    if (facing < 0.08) { b.normalForce[i] = 0; continue; }
    if (shape.sphere) {
      // A sphere is touched where its own normal meets the push of the sand. The push then runs
      // through the centre, so on a slope only friction turns it and the ball rolls instead of
      // being held by a lever that a real sphere does not have.
      rx = -mean * dx; ry = -mean * dy; rz = -mean * dz;
      vx = v[0] + w[1] * rz - w[2] * ry;
      vy = v[1] + w[2] * rx - w[0] * rz;
      vz = v[2] + w[0] * ry - w[1] * rx;
    }

    const into = -(vx * dx + vy * dy + vz * dz);
    let carry: number;
    if (ball) {
      carry = 1e5;
    } else {
      const bearing = A[i] * facing * (0.25 + 0.75 * down * Math.abs(down) * (down > 0 ? 1 : 0));
      const knee = bearing / (2 * Math.PI * mean);
      const volume = deep < knee ? Math.PI * mean * deep * deep : bearing * (deep - 0.5 * knee);
      const footprint = Math.min(bearing, 2 * Math.PI * mean * deep);
      // Width of the footprint of the whole body: the chord of its mean sphere at the depth it has sunk to.
      const sunk = Math.min(Math.max(b.sink, deep), mean);
      const width = 2 * Math.sqrt(sunk * (2 * mean - sunk));
      carry = LAW.stiffness * volume + (LAW.cohesion + LAW.width * Math.max(width - CALIBRATED, 0)) * footprint;
      // Sand at rest holds more than sand that is already flowing.
      carry *= 1 + 0.35 * (1 - smoothstep(0.002, 0.02, into));
      // No viscosity at creeping speed: sand either holds or gives way.
      if (into > 0) carry += (LAW.viscosity * Math.max(0, into - 0.02) + SAND_DENSITY * into * into) * footprint;
    }
    carry *= hold;

    if (deep > sink) sink = deep;
    if (into > fastest) fastest = into;
    const bounce = material.sandBounce * (0.45 + 0.55 * smoothstep(0.1, 0.5, patch.moisture)) * (1 - 0.5 * patch.looseness);

    // Contact frame and effective masses.
    let ax: number, ay: number, az: number;
    if (Math.abs(dx) < 0.7) { ax = 0; ay = dz; az = -dy; } else { ax = -dz; ay = 0; az = dx; }
    const an = 1 / Math.sqrt(ax * ax + ay * ay + az * az);
    ax *= an; ay *= an; az *= an;
    const bx = dy * az - dz * ay, by = dz * ax - dx * az, bz = dx * ay - dy * ax;
    const j = n * 9;
    axes[j] = dx; axes[j + 1] = dy; axes[j + 2] = dz;
    axes[j + 3] = ax; axes[j + 4] = ay; axes[j + 5] = az;
    axes[j + 6] = bx; axes[j + 7] = by; axes[j + 8] = bz;
    arm[n * 3] = rx; arm[n * 3 + 1] = ry; arm[n * 3 + 2] = rz;
    for (let e = 0; e < 3; e++) {
      const ex = axes[j + e * 3], ey = axes[j + e * 3 + 1], ez = axes[j + e * 3 + 2];
      const tx = ry * ez - rz * ey, ty = rz * ex - rx * ez, tz = rx * ey - ry * ex;
      const ux = I[0] * tx + I[3] * ty + I[4] * tz;
      const uy = I[3] * tx + I[1] * ty + I[5] * tz;
      const uz = I[4] * tx + I[5] * ty + I[2] * tz;
      turn[j + e * 3] = ux; turn[j + e * 3 + 1] = uy; turn[j + e * 3 + 2] = uz;
      effective[n * 3 + e] = 1 / (inverseMass + tx * ux + ty * uy + tz * uz);
    }
    which[n] = i;
    limit[n] = carry * h;
    goal[n] = bounce > 0 && into > 0.35 ? bounce * into : 0;
    // Sand that the current keeps moving gives way below the body until it reaches firm sand,
    // slowly at rest and faster while the body slides through it.
    if (deep < sheet && down > 0) {
      const along = vx * dx + vy * dy + vz * dz;
      const slide = Math.sqrt(Math.max(0, vx * vx + vy * vy + vz * vz - along * along));
      goal[n] -= (CREEP + PLOUGH * slide) * down * down * (1 - smoothstep(0.6 * sheet, sheet, deep));
    }
    // A ball lies on the sand, not in it: what late samples let slip is given back gently.
    if (ball && deep > 0.003) goal[n] = Math.max(goal[n], Math.min(0.25, 8 * (deep - 0.003)));

    // Warm start with the forces of the last step.
    const f = c;
    const fx = b.frictionForce[f], fy = b.frictionForce[f + 1], fz = b.frictionForce[f + 2];
    const j0 = Math.min(b.normalForce[i] * h, limit[n]);
    const rub = friction * j0;
    let j1 = (fx * ax + fy * ay + fz * az) * h, j2 = (fx * bx + fy * by + fz * bz) * h;
    const l = Math.sqrt(j1 * j1 + j2 * j2);
    if (l > rub) { const s = l > 0 ? rub / l : 0; j1 *= s; j2 *= s; }
    impulse[n * 3] = j0; impulse[n * 3 + 1] = j1; impulse[n * 3 + 2] = j2;
    if (j0 > 0) {
      v[0] += (dx * j0 + ax * j1 + bx * j2) * inverseMass;
      v[1] += (dy * j0 + ay * j1 + by * j2) * inverseMass;
      v[2] += (dz * j0 + az * j1 + bz * j2) * inverseMass;
      w[0] += turn[j] * j0 + turn[j + 3] * j1 + turn[j + 6] * j2;
      w[1] += turn[j + 1] * j0 + turn[j + 4] * j1 + turn[j + 7] * j2;
      w[2] += turn[j + 2] * j0 + turn[j + 5] * j1 + turn[j + 8] * j2;
    }
    n++;
  }

  b.contacts = n;
  b.sink = sink;
  b.approach = fastest;
  if (!n) { b.load = 0; b.rollTorque.fill(0); return 0; }

  let v0 = v[0], v1 = v[1], v2 = v[2], w0 = w[0], w1 = w[1], w2 = w[2];

  // Rolling and spinning friction: the sand dents under the load. Part of the iteration,
  // because taking away spin afterwards would leave a creeping body behind.
  const lever = rollingOf(b) * mean;
  const inertia = 3 / (I[0] + I[1] + I[2]);
  const { rollTorque } = b;
  let r0 = rollTorque[0] * h, r1 = rollTorque[1] * h, r2 = rollTorque[2] * h;
  w0 += I[0] * r0 + I[3] * r1 + I[4] * r2; w1 += I[3] * r0 + I[1] * r1 + I[5] * r2; w2 += I[4] * r0 + I[5] * r1 + I[2] * r2;

  for (let it = 0; it < iterations; it++) {
    let sum = 0;
    for (let m = 0; m < n; m++) sum += impulse[m * 3];
    let q0 = r0 - inertia * w0, q1 = r1 - inertia * w1, q2 = r2 - inertia * w2;
    const q = Math.sqrt(q0 * q0 + q1 * q1 + q2 * q2), strongest = lever * sum;
    if (q > strongest) { const k = strongest / q; q0 *= k; q1 *= k; q2 *= k; }
    const e0 = q0 - r0, e1 = q1 - r1, e2 = q2 - r2;
    r0 = q0; r1 = q1; r2 = q2;
    w0 += I[0] * e0 + I[3] * e1 + I[4] * e2; w1 += I[3] * e0 + I[1] * e1 + I[5] * e2; w2 += I[4] * e0 + I[5] * e1 + I[2] * e2;
    for (let m = 0; m < n; m++) {
      const a = m * 3, j = m * 9;
      const rx = arm[a], ry = arm[a + 1], rz = arm[a + 2];
      // Friction first, limited by the normal impulse known so far.
      let ux = v0 + w1 * rz - w2 * ry, uy = v1 + w2 * rx - w0 * rz, uz = v2 + w0 * ry - w1 * rx;
      const o1 = impulse[a + 1], o2 = impulse[a + 2];
      let j1 = o1 - effective[a + 1] * (ux * axes[j + 3] + uy * axes[j + 4] + uz * axes[j + 5]);
      let j2 = o2 - effective[a + 2] * (ux * axes[j + 6] + uy * axes[j + 7] + uz * axes[j + 8]);
      const most = friction * impulse[a];
      const l = Math.sqrt(j1 * j1 + j2 * j2);
      if (l > most) { const s = most / l; j1 *= s; j2 *= s; }
      impulse[a + 1] = j1; impulse[a + 2] = j2;
      const d1 = j1 - o1, d2 = j2 - o2;
      v0 += (axes[j + 3] * d1 + axes[j + 6] * d2) * inverseMass;
      v1 += (axes[j + 4] * d1 + axes[j + 7] * d2) * inverseMass;
      v2 += (axes[j + 5] * d1 + axes[j + 8] * d2) * inverseMass;
      w0 += turn[j + 3] * d1 + turn[j + 6] * d2;
      w1 += turn[j + 4] * d1 + turn[j + 7] * d2;
      w2 += turn[j + 5] * d1 + turn[j + 8] * d2;

      ux = v0 + w1 * rz - w2 * ry; uy = v1 + w2 * rx - w0 * rz; uz = v2 + w0 * ry - w1 * rx;
      const o0 = impulse[a];
      const j0 = clamp(o0 + effective[a] * (goal[m] - (ux * axes[j] + uy * axes[j + 1] + uz * axes[j + 2])), 0, limit[m]);
      impulse[a] = j0;
      const d0 = j0 - o0;
      v0 += axes[j] * d0 * inverseMass; v1 += axes[j + 1] * d0 * inverseMass; v2 += axes[j + 2] * d0 * inverseMass;
      w0 += turn[j] * d0; w1 += turn[j + 1] * d0; w2 += turn[j + 2] * d0;
    }
  }

  let total = 0;
  for (let m = 0; m < n; m++) {
    const i = which[m], a = m * 3, j = m * 9;
    total += impulse[a];
    b.normalForce[i] = impulse[a] / h;
    for (let k = 0; k < 3; k++) b.frictionForce[i * 3 + k] = (axes[j + 3 + k] * impulse[a + 1] + axes[j + 6 + k] * impulse[a + 2]) / h;
  }
  b.load = total / h;

  rollTorque[0] = r0 / h; rollTorque[1] = r1 / h; rollTorque[2] = r2 / h;
  v[0] = v0; v[1] = v1; v[2] = v2; w[0] = w0; w[1] = w1; w[2] = w2;
  return total;
}
