/**
 * Holding a body in mid-air with an arm of limited strength: a critically damped
 * spring that gets softer with mass, so a pebble sticks to the pointer while a
 * forty kilo stone follows with delay and sways. Forces stay physical, therefore
 * a held stone still presses into sand, leans against rocks and displaces water.
 */
import { GRAVITY, type Vec3 } from '../app/contracts.ts';
import type { Rigid } from './Rigid.ts';
import { clamp, quatAxisAngle, quatMultiply, smoothstep, spinBetween } from './math.ts';

export const CARRY = {
  /** Heavier bodies cannot be lifted, kg; they can still be dragged or rolled. */
  maxMass: 80,
  /**
   * Heavier bodies cannot be taken at all, kg. About the most that `dragPull` still drags or rolls
   * over damp sand. Dry sand holds twice as hard (see frictionOf), so there the limit is about half
   * of that: a heavier stone gets stuck and the hands slip off after a while.
   */
  dragMass: 150,
  /** Horizontal pull and highest lift on a body too heavy to carry, N. */
  dragPull: 650,
  dragLift: 700,
  /** Strongest pull in newtons. */
  strength: 1100,
  /**
   * Downward push, N, of someone who leans on a stone to press it into the sand on purpose (the wheel, see
   * Grip.dip): most of the weight of a kneeling adult. Without that, only a light push of the hand. Even so, firm
   * damp sand takes a resting stone only a little deeper; dragged, the sand gives way and it carves to that depth.
   */
  lean: 600,
  /** Let go when the body hangs back this far (metres) for `patience` seconds. */
  reach: 1.4,
  patience: 0.6,
};

/**
 * God mode (the setting 'god'): arms without limit of strength, but a rock stays a rock. Every loose body can be
 * lifted, carried and thrown, and it answers the hand with its own weight: up to CARRY.maxMass as it does anyone's,
 * beyond that as a load of godFeel(mass) would, slower and swaying more the heavier it is. Through a small power of
 * the mass, so that a boulder of fifteen tonnes still follows the hand within a second (as a load of about 250 kg
 * would) and the hands can place it. It leaves the hand slower too: godThrow.
 *
 * Without this, every body followed as one of 12 kg and left as fast as one of 4 kg, whatever it
 * weighed: a boulder swung, flew and tumbled like a pebble.
 */
export const GOD_HEAVY = 0.22;
/** Mass in kg whose arm (armFrequency, armDamping) a body of `mass` kg has in god mode. */
export const godFeel = (mass: number): number => (mass <= CARRY.maxMass ? mass : CARRY.maxMass * (mass / CARRY.maxMass) ** GOD_HEAVY);
/** A body as light as this one leaves a god's hand as fast as a stone can (throwLimit); heavier ones slower, see godThrow. */
export const GOD_THROW = 4;
/** Fastest throw in god mode, m/s: 10 m/s up to CARRY.maxMass, about 7.5 m/s for a tonne, 5.5 m/s for fifteen. */
export const godThrow = (mass: number): number => throwLimit(Math.min(mass, GOD_THROW)) * (Math.max(mass, CARRY.maxMass) / CARRY.maxMass) ** (-GOD_HEAVY / 2);
/** Fastest throw in m/s, with or without god mode. */
export const throwLimitOf = (mass: number, god: boolean): number => (god ? godThrow(mass) : throwLimit(mass));

/** Natural frequency of the arm in Hz for a load. */
export const armFrequency = (mass: number): number => 4.6 / (1 + mass / 13) ** 0.6;
/** Damping ratio: light things stop dead, heavy ones overshoot a little. */
export const armDamping = (mass: number): number => 1 - 0.3 * clamp(mass / 45, 0, 1);
/** Fastest throw in m/s: limited by the arm for light things, by the work one can do for heavy ones. */
export const throwLimit = (mass: number): number => Math.min(16, Math.sqrt((2 * 260) / (mass + 0.9)));

const error = new Float64Array(3);

export class Carry {
  body: Rigid | null = null;
  /** No limit of strength, see GOD_FEEL. */
  god = false;
  /** Grabbed point in body axes. */
  private readonly grip = new Float64Array(3);
  private readonly attitude: [number, number, number, number] = [0, 0, 0, 1];
  private readonly target = new Float64Array(3);
  private readonly targetVelocity = new Float64Array(3);
  private readonly fresh = new Float64Array(3);
  private yaw = 0;
  private pitch = 0;
  private hung = 0;
  /**
   * 0..1: how hard the hands pull at a body that does not follow, smoothed over a few tenths of a second.
   * A heavy stone on dry sand shows it before it slips out of the hands.
   */
  strain = 0;
  /**
   * How deep the hands mean to press the body into the sand, metres below the undisturbed surface; 0 when
   * they only carry it. Pressing on purpose puts the weight of the body behind the arms.
   */
  press = 0;
  /**
   * Level of the undisturbed sand under the body while it is pressed in, followed smoothly: the probes answer
   * in bursts and the walls the body heaps up move through their ring, so the raw estimate jumps by millimetres
   * from frame to frame. Followed raw, the body would stutter through the sand and leave ribs.
   */
  private ground = NaN;
  private hasTarget = false;
  private updated = false;
  /** Horizontal unit vector to the right of the person who carries, axis for pitch. */
  readonly right: Vec3 = { x: 1, y: 0, z: 0 };

  /** `point` in world space. */
  take(b: Rigid, point: Vec3): void {
    const { r, p, q } = b;
    const x = point.x - p[0], y = point.y - p[1], z = point.z - p[2];
    const far = Math.max(1, Math.hypot(x, y, z) / Math.max(b.shape.radius, 1e-3));
    const s = 1 / far;
    this.grip[0] = (r[0] * x + r[3] * y + r[6] * z) * s;
    this.grip[1] = (r[1] * x + r[4] * y + r[7] * z) * s;
    this.grip[2] = (r[2] * x + r[5] * y + r[8] * z) * s;
    for (let k = 0; k < 4; k++) this.attitude[k] = q[k];
    this.body = b;
    this.yaw = this.pitch = this.hung = this.strain = this.press = 0;
    this.ground = NaN;
    this.target[0] = point.x; this.target[1] = point.y; this.target[2] = point.z;
    this.targetVelocity.fill(0);
    this.hasTarget = false;
  }

  /** Where the grabbed point should go; angles count from the moment of grabbing. */
  aim(target: Vec3, yaw: number, pitch: number, press = 0): void {
    this.fresh[0] = target.x; this.fresh[1] = target.y; this.fresh[2] = target.z;
    this.yaw = yaw; this.pitch = pitch;
    this.press = Math.max(0, press);
    this.updated = true;
  }

  /** Once per frame before the sub-steps. */
  beginFrame(dt: number): void {
    if (!this.updated || dt <= 0) { this.targetVelocity.fill(0); return; }
    this.updated = false;
    for (let k = 0; k < 3; k++) {
      const speed = this.hasTarget ? (this.fresh[k] - this.target[k]) / dt : 0;
      // Pointer input is jerky; a little smoothing avoids kicks.
      this.targetVelocity[k] = this.targetVelocity[k] * 0.35 + clamp(speed, -14, 14) * 0.65;
      this.target[k] = this.fresh[k];
    }
    this.hasTarget = true;
  }

  release(): Rigid | null {
    const b = this.body;
    this.body = null;
    this.strain = this.press = 0;
    this.ground = NaN;
    return b;
  }

  /** Moves the strain towards `goal` over a step of length h; close to slipping counts fully. */
  private strained(goal: number, h: number): void {
    const want = Math.max(goal, this.hung / CARRY.patience);
    this.strain += (clamp(want, 0, 1) - this.strain) * (1 - Math.exp(-h / 0.18));
  }

  /**
   * Adds force and torque for a step of length h. `left` is the time until the end
   * of the frame: the target is where the grip should be then.
   * Returns false when the body got stuck and slipped out of the hands.
   */
  pull(b: Rigid, h: number, left: number, force: Float64Array, torque: Float64Array): boolean {
    if (b.mass > CARRY.maxMass && !this.god) return this.drag(b, h, left, force, torque);
    const m = b.mass + b.virtualMass;
    // In god mode the arm has the spring of a lighter load (godFeel) and forces as large as it takes.
    const feel = this.god ? godFeel(b.mass) : b.mass;
    const { p, v, w, q, r, inverse: I } = b;

    // Attitude first: the wanted centre depends on it.
    const up = quatAxisAngle(0, 1, 0, this.yaw);
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    const ax = this.right.x * cy + this.right.z * sy, az = -this.right.x * sy + this.right.z * cy;
    const want = quatMultiply(quatMultiply(quatAxisAngle(ax, 0, az, this.pitch), up), this.attitude);
    spinBetween(error, q, want, 1);
    const turn = 2 * Math.PI * (3.6 / Math.sqrt(1 + feel / 16));
    const den = 1 / (1 + 2 * 0.85 * turn * h + turn * turn * h * h);
    // Moment of inertia along the correction, good enough for compact bodies.
    const inertia = 3 / (I[0] + I[1] + I[2]);
    let tx = (inertia * ((w[0] + h * turn * turn * error[0]) * den - w[0])) / h;
    let ty = (inertia * ((w[1] + h * turn * turn * error[1]) * den - w[1])) / h;
    let tz = (inertia * ((w[2] + h * turn * turn * error[2]) * den - w[2])) / h;
    const tl = Math.hypot(tx, ty, tz);
    const tmax = this.god ? Infinity : 14 + 2.2 * b.mass;
    if (tl > tmax) { const s = tmax / tl; tx *= s; ty *= s; tz *= s; }

    // The centre has to be where the grip, seen from the present attitude, meets the target.
    const gx = r[0] * this.grip[0] + r[1] * this.grip[1] + r[2] * this.grip[2];
    const gy = r[3] * this.grip[0] + r[4] * this.grip[1] + r[5] * this.grip[2];
    const gz = r[6] * this.grip[0] + r[7] * this.grip[1] + r[8] * this.grip[2];
    const T = this.target, V = this.targetVelocity;
    const e = [T[0] - V[0] * left - gx - p[0], T[1] - V[1] * left - gy - p[1], T[2] - V[2] * left - gz - p[2]];
    // Pressed in on purpose, the depth counts from the sand as it lies around the body, not from its own print.
    const leaning = b.patch.known ? clamp(this.press / 0.02, 0, 1) : 0;
    if (leaning > 0) {
      const level = b.patch.free(p[0], p[2]);
      if (Number.isNaN(this.ground)) this.ground = level;
      // Along the slope at once, towards the estimate slowly.
      else this.ground += (b.patch.baseX * v[0] + b.patch.baseZ * v[2]) * h + (level - this.ground) * (1 - Math.exp(-h / 0.3));
      e[1] = Math.min(e[1], this.ground - this.press - p[1] - b.lowest());
    } else this.ground = NaN;
    const far = Math.hypot(e[0], e[1], e[2]);
    this.hung = far > CARRY.reach ? this.hung + h : 0;
    // A stone that lags far behind the hand is stuck somewhere.
    this.strained((far - 0.35) / (CARRY.reach - 0.35), h);

    const f = 2 * Math.PI * armFrequency(feel);
    const d = 2 * armDamping(feel) * f;
    const k = 1 / (1 + d * h + f * f * h * h);
    // Far away targets pull no harder than near ones, otherwise the body whips through.
    const reel = far > 0.9 ? 0.9 / far : 1;
    let fx = (m * ((v[0] + h * (f * f * (e[0] * reel + V[0] * h) + d * V[0])) * k - v[0])) / h;
    let fy = (m * ((v[1] + h * (f * f * (e[1] * reel + V[1] * h) + d * V[1])) * k - v[1])) / h;
    let fz = (m * ((v[2] + h * (f * f * (e[2] * reel + V[2] * h) + d * V[2])) * k - v[2])) / h;
    // Inertia of the load tilts it against the movement before the hands correct that.
    const sway = 0.22;
    tx += sway * (gy * fz - gz * fy); ty += sway * (gz * fx - gx * fz); tz += sway * (gx * fy - gy * fx);

    // The arm also carries the weight and works against buoyancy and drag.
    fx -= b.lift[0] + b.drag[0] * 0.7; fz -= b.lift[2] + b.drag[2] * 0.7;
    fy += b.mass * GRAVITY - b.lift[1];
    // Pressing something into the ground is harder than lifting it, unless one leans on it on purpose: then
    // the arms let the weight work and push as hard as it takes until the body is as deep as they mean.
    // A pebble takes a finger, not a body's weight: the push grows with the area that the sand has to give way
    // under, and stops while the body already sinks fast, so that a light one does not shoot through.
    const lean = leaning * CARRY.lean * Math.min(1, (b.shape.meanRadius / 0.1) ** 2);
    if (lean > 0 && e[1] < 0) fy -= smoothstep(0, 0.015, -e[1]) * (1 - smoothstep(0.15, 0.4, -v[1])) * (b.mass * GRAVITY + lean);
    const press = 60 + 0.6 * b.mass * GRAVITY + lean;
    if (b.load > 0 && fy < -press) fy = -press;
    const strength = this.god ? Infinity : Math.min(CARRY.strength, 170 + 75 * b.mass) + lean;
    const total = Math.hypot(fx, fy, fz);
    if (total > strength) { const s = strength / total; fx *= s; fy *= s; fz *= s; }
    force[0] += fx; force[1] += fy; force[2] += fz;
    torque[0] += tx; torque[1] += ty; torque[2] += tz;
    // A god's hands do not slip: a boulder that lags behind a quick turn is brought along, not dropped.
    return this.god || this.hung < CARRY.patience;
  }

  /**
   * A body too heavy to lift: the hands pull at the grip with the strength of a person leaning
   * back and raise that side at most a little. Whether it slides, rolls or stays is up to the
   * sand and its shape; nothing holds its attitude.
   */
  private drag(b: Rigid, h: number, left: number, force: Float64Array, torque: Float64Array): boolean {
    const { p, v, w, r } = b;
    const gx = r[0] * this.grip[0] + r[1] * this.grip[1] + r[2] * this.grip[2];
    const gy = r[3] * this.grip[0] + r[4] * this.grip[1] + r[5] * this.grip[2];
    const gz = r[6] * this.grip[0] + r[7] * this.grip[1] + r[8] * this.grip[2];
    const T = this.target, V = this.targetVelocity;
    const ex = T[0] - V[0] * left - gx - p[0], ey = T[1] - V[1] * left - gy - p[1], ez = T[2] - V[2] * left - gz - p[2];
    this.hung = Math.hypot(ex, ey, ez) > CARRY.reach ? this.hung + h : 0;
    // Velocity of the grip itself.
    const ux = v[0] + w[1] * gz - w[2] * gy, uy = v[1] + w[2] * gx - w[0] * gz, uz = v[2] + w[0] * gy - w[1] * gx;
    // Stiff enough to start a body that gives way, damped so that it does not jerk.
    const k = 2500, c = 900;
    let fx = k * ex + c * (V[0] - ux), fz = k * ez + c * (V[2] - uz);
    const fy = clamp(k * ey + c * (V[1] - uy), -0.3 * CARRY.dragPull, Math.min(CARRY.dragLift, 0.45 * b.mass * GRAVITY));
    const most = CARRY.dragPull, side = Math.hypot(fx, fz);
    if (side > most) { fx *= most / side; fz *= most / side; }
    force[0] += fx; force[1] += fy; force[2] += fz;
    torque[0] += gy * fz - gz * fy; torque[1] += gz * fx - gx * fz; torque[2] += gx * fy - gy * fx;
    // Pulling with most of the strength while the grip hardly moves: the stone is stuck.
    const pulling = clamp((side / most - 0.55) / 0.4, 0, 1);
    const moving = clamp((Math.hypot(ux, uz) - 0.06) / 0.2, 0, 1);
    this.strained(pulling * (1 - moving), h);
    return this.hung < CARRY.patience;
  }
}
