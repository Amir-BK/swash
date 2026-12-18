/**
 * Whatever the hand carries: a stone, a beach ball, a ball or a handful of sand. It stays exactly under the
 * pointer, shows the visitor the same face when the view turns, and leaves with the velocity the hand had at
 * the moment of letting go.
 */
import type { BodyHit, InteractionWorld, Vec3 } from '../contracts.ts';
import type { Target } from './Aim.ts';
import type { Lens } from './Lens.ts';
import { clamp, distance, Glide, length, lerp, put, smoothstep, Spring, vec, VelocityEstimator } from './motion.ts';

/** Fastest throw in m/s as in src/physics/Carry.ts: the arm limits light things, the work one can do heavy ones. */
export const throwLimit = (mass: number): number => Math.min(16, Math.sqrt(520 / (mass + 0.9)));
/** A beach ball sails, it is not shot. */
const BALL_LIMIT = 15;
/** Below this the hand was still and means to put the stone down. */
const PLACE = 0.7;
/** Radians per second while a turn key is held. */
const TURN = 1.9;
const QUARTER = Math.PI / 2;
/**
 * Farthest a stone is carried before the wheel says otherwise, eye to stone in metres. A stone is
 * carried in the middle of the picture 1.6 m ahead and 0.2 m above the sand, about 2.1 m from the eyes.
 */
const CARRY = 2.4;
/** A ball or a handful of sand is small: it is held at most this far from the eyes, so that it stays plain to see. */
const CUPPED = 1.1;
/**
 * Pressing into the sand: once the wheel has pushed a stone down onto what stands behind it, further notches press
 * it in, by its mean radius per unit of log distance (a fifth of it per notch), at most DIP_MOST of it deep.
 */
const DIP_PER_LOG = 1;
const DIP_MOST = 0.8;
/** Seconds over which the pointer velocity is turned into a velocity in the world. */
const STEP = 0.004;

export interface Flick { x: number; y: number }

export class Grip {
  active = false;
  body = -1;
  mass = 0;
  radius = 0;
  /** A thrown ball is held by the same hand but answers to other numbers. */
  ball = false;
  /** A ball or a handful of sand: held like a stone, but a click lays it down and the wheel changes its size. */
  palm = false;
  /** Where the grabbed point should be. */
  readonly point = vec();
  /** The world let go while the hand still held on: the stone got stuck and slipped out. Read and reset by the owner. */
  slipped = false;
  /** 0..1 while a throw builds up, and whether it does. */
  charge = 0;
  charging = false;
  private charged = 0;
  private readonly range = new Spring();
  private goal = 2;
  private near = 0.6;
  /**
   * How deep the hand presses the stone into the sand, metres below the sand around it; 0 when it only carries.
   * The wheel sets it once the stone sits on the sand, and the stone stays that deep wherever the hand drags it.
   */
  dip = 0;
  /** What stands behind the stone limits how far it may be pushed. */
  private readonly wall = new Spring(50);
  private readonly offset = vec();
  private lift = 0.1;
  private yaw0 = 0;
  private readonly turn = new Glide();
  private turned = 0;
  private readonly tip = new Spring();
  private tipGoal = 0;
  private readonly swing = new VelocityEstimator(0.08);
  private idleYaw = 0;
  private idlePitch = 0;
  private readonly ray = vec();
  private readonly next = vec();

  constructor(private readonly world: InteractionWorld, private readonly limitOf: (mass: number) => number = throwLimit) {}

  /** Takes a body that the pointer at (px, py) has hit. False when the world refuses. */
  take(hit: BodyHit, lens: Lens, px: number, py: number, reach: number, ball = false): boolean {
    const { world, ray, offset } = this;
    if (!world.grab(hit.body, hit.point)) return false;
    const d = distance(lens.eye, hit.point);
    lens.ray(px, py, ray);
    // Seen through water or picked at its edge, the stone is not exactly on the straight ray.
    put(offset, hit.point.x - lens.eye.x - ray.x * d, hit.point.y - lens.eye.y - ray.y * d, hit.point.z - lens.eye.z - ray.z * d);
    this.active = true;
    this.slipped = false;
    this.body = hit.body;
    this.mass = hit.mass;
    this.radius = hit.radius;
    this.ball = ball;
    this.near = 0.5 + 1.5 * hit.radius;
    // Coming a little closer lifts the stone out of the sand and shows that it is held.
    this.goal = clamp(0.82 * d, this.near, Math.max(this.near, Math.min(CARRY, reach * 0.62)));
    this.range.snap(d);
    this.wall.snap(d + 1);
    this.lift = clamp(hit.point.y - world.sample(hit.point.x, hit.point.z).sand, 0.02, 2 * hit.radius);
    this.yaw0 = lens.yaw;
    this.turn.set(0);
    this.turned = 0;
    this.tip.snap(0);
    this.tipGoal = 0;
    this.swing.clear();
    this.idleYaw = this.idlePitch = 0;
    this.charge = this.charged = 0;
    this.charging = false;
    this.palm = false;
    this.dip = 0;
    put(this.point, hit.point.x, hit.point.y, hit.point.z);
    return true;
  }

  /** The thing in the hand became another body (a ball of sand of another size): the hand holds that one now. */
  swap(body: number, radius: number, mass: number): boolean {
    if (!this.active || !this.world.grab(body, this.point)) return false;
    this.body = body;
    this.radius = radius;
    this.mass = mass;
    this.near = 0.5 + 1.5 * radius;
    this.goal = Math.max(this.goal, this.near);
    return true;
  }

  /** What the hand just took is a ball or a handful of sand: held like a stone, only a little nearer. */
  cup(): void {
    this.palm = true;
    this.goal = Math.min(this.goal, Math.max(this.near, CUPPED));
  }

  /**
   * Log distance from the wheel. A stone that already sits on the sand is pressed into it by what goes beyond,
   * and the wheel the other way lifts it out again before it brings it nearer.
   */
  push(zoom: number): void {
    const wall = Math.max(this.near, this.wall.value);
    if (!this.ball && !this.palm) {
      if (zoom > 0) {
        const want = this.goal * Math.exp(zoom);
        if (want > wall) {
          this.dip = Math.min(this.dip + Math.log(want / Math.max(this.goal, wall)) * DIP_PER_LOG * this.radius, DIP_MOST * this.radius);
          this.goal = Math.min(Math.max(this.goal, wall), 6.5);
          return;
        }
      } else if (this.dip > 0) {
        const out = (-zoom * DIP_PER_LOG * this.radius);
        if (out <= this.dip) { this.dip -= out; return; }
        zoom = -(out - this.dip) / (DIP_PER_LOG * this.radius);
        this.dip = 0;
        this.goal = Math.min(this.goal, wall);
      }
    }
    this.goal = clamp(this.goal * Math.exp(zoom), this.near, 6.5);
  }

  /** One quarter over, away from the visitor. */
  tipOver(): void { this.tipGoal += QUARTER; }

  /** Free rotation by hand: radians around the vertical and around the line from left to right. */
  rotate(yaw: number, pitch: number): void {
    this.turned += yaw;
    this.tipGoal += pitch;
    this.tip.value += pitch;
  }

  /** `turn` is -1..1. `behind` is what the pointer would hit without the stone. `now` in milliseconds. */
  update(dt: number, now: number, lens: Lens, px: number, py: number, behind: Target, turn: number): void {
    if (!this.active) return;
    const { world, ray, offset, point } = this;
    if (world.held !== this.body) { this.free(); this.slipped = true; return; }
    lens.ray(px, py, ray);
    const { eye } = lens;
    const fade = Math.exp(-9 * dt);
    put(offset, offset.x * fade, offset.y * fade, offset.z * fade);

    let wall = 50;
    if (behind.kind === 'body') wall = behind.distance - this.radius * 0.8;
    else if (behind.kind !== 'sky') {
      // Distance at which the hand is still as high above the bed as it was when it took the stone.
      const over = Math.max(0.05, eye.y - behind.bed.y);
      wall = distance(eye, behind.bed) * Math.max(0.2, 1 - this.lift / over);
    }
    this.wall.step(Math.min(wall, 50), wall < this.wall.value ? 30 : 12, dt);
    // Pressed in, the stone stays down on the sand wherever the hand drags it.
    if (this.dip > 0) this.goal = clamp(Math.max(this.goal, this.wall.value), this.near, 6.5);
    this.range.step(this.goal, 13, dt);
    const d = Math.max(0.35, Math.min(this.range.value, this.wall.value));
    put(point, eye.x + ray.x * d + offset.x, eye.y + ray.y * d + offset.y, eye.z + ray.z * d + offset.z);
    const floor = world.sample(point.x, point.z).sand + this.lift * 0.8;
    point.y = Math.max(point.y, floor);

    this.turned += this.turn.step(turn * TURN, 11, dt);
    this.tip.step(this.tipGoal, 13, dt);
    world.hold(point, lens.yaw - this.yaw0 + this.turned, this.tip.value, this.dip);
    this.swing.push(now / 1000, lens.yaw - this.idleYaw, lens.pitch - this.idlePitch);

    // A throw that was not thrown, for example because a panel took over, starts again from nothing.
    this.charged = this.charging ? this.charged + dt : 0;
    // Most of the power comes early, the rest for those who wait.
    const t = clamp((this.charged - 0.12) / 0.95, 0, 1);
    this.charge = this.charging ? 1 - (1 - t) * (1 - t) : 0;
  }

  /** Turns of the view that the hand did not make, such as panning at the edge of the picture. */
  ignore(yaw: number, pitch: number): void { this.idleYaw += yaw; this.idlePitch += pitch; }

  /**
   * Lets go. `flick` is the movement of the pointer in pixels per second, `walk`
   * the velocity of the visitor. Returns the speed of the throw, 0 for putting down.
   */
  release(now: number, lens: Lens, px: number, py: number, flick: Flick, gain: number, walk: Vec3): number {
    const { ray, next, world } = this;
    const d = distance(lens.eye, this.point);
    const spin = this.swing.estimate(now / 1000);
    lens.ray(px, py, ray);
    lens.ray(px + flick.x * STEP, py + flick.y * STEP, next);
    const k = (d * gain) / STEP;
    // A turning view swings the hand along: vertical axis and right axis of the camera, each crossed with the ray.
    const rx = Math.cos(lens.yaw), rz = -Math.sin(lens.yaw);
    const v = vec(
      (next.x - ray.x) * k + (spin.x * ray.z - spin.y * rz * ray.y) * d,
      (next.y - ray.y) * k + spin.y * (rz * ray.x - rx * ray.z) * d,
      (next.z - ray.z) * k + (spin.y * rx * ray.y - spin.x * ray.x) * d,
    );
    if (length(v) < PLACE) {
      this.free();
      world.release();
      return 0;
    }
    // Arms swing forward: an upward flick throws away from the visitor, not just up.
    const ahead = 0.9 * Math.max(0, v.y) + 0.25 * Math.abs(v.x * rx + v.z * rz);
    const flat = Math.max(0.25, Math.hypot(ray.x, ray.z));
    put(v, v.x + (ray.x / flat) * ahead + walk.x, v.y + walk.y * 0.5, v.z + (ray.z / flat) * ahead + walk.z);
    return this.launch(v);
  }

  /** Speed in m/s of a throw with the power that has built up. */
  get power(): number { return this.ball ? lerp(6, 14, this.charge) : lerp(Math.min(3, 0.5 * this.limit), this.limit, this.charge); }

  private get limit(): number { return this.ball ? BALL_LIMIT : this.limitOf(this.mass); }

  /** Throws along the line of sight with that power. */
  hurl(lens: Lens, px: number, py: number, walk: Vec3): number {
    const { ray, power: speed } = this;
    lens.ray(px, py, ray);
    const loft = 0.16 * (1 - smoothstep(0.1, 0.6, Math.abs(ray.y)));
    const n = speed / Math.hypot(ray.x, ray.y + loft, ray.z);
    return this.launch(vec(ray.x * n + walk.x, (ray.y + loft) * n, ray.z * n + walk.z));
  }

  /** Opens the hand without any push. */
  drop(): void {
    if (!this.active) return;
    this.free();
    this.world.release();
  }

  private launch(v: Vec3): number {
    const speed = length(v);
    const k = Math.min(1, this.limit / Math.max(speed, 1e-6));
    this.free();
    this.world.release(put(v, v.x * k, v.y * k, v.z * k));
    return speed * k;
  }

  /** The hand is empty: no throw builds up, and the cursor shows none left over. */
  private free(): void {
    this.active = this.charging = this.palm = false;
    this.charge = this.charged = this.dip = 0;
  }
}
