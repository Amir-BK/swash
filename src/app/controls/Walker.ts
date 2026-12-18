/**
 * The visitor's body: walks, wades, floats, dives and flies. Height is one
 * spring in every medium, so a wave lifts the feet off the ground and sets them
 * down again without any visible switch.
 */
import { DOMAIN, GRAVITY, type InteractionWorld, type Vec3 } from '../contracts.ts';
import { approach, clamp, copy, Glide, lerp, put, smoothstep, Spring, vec } from './motion.ts';
import type { Mode } from './types.ts';

export const EYE_HEIGHT = 1.7;
export const LOWEST = 0.25;
/** Eyes of a visitor who squats down. */
export const CROUCHED = 0.9;
/** Eyes of a swimmer above the water, and the lowest part of his body below the eyes. */
const FLOAT = 0.21;
const SWIMMER = 0.7;
const RADIUS = 0.28;
const FOREHEAD = 0.12;
/** The ground may drop this far within one frame before the visitor falls. */
const STEP_DOWN = 0.36;

/** On foot in m/s: an unhurried walk on sand and a run (1.2 to 1.5 and 4 to 4.5). */
export const WALK = 1.5, RUN = 4.5;
const SWIM = 1.15, SWIM_FAST = 2.1;
const DIVE = 1.35, DIVE_FAST = 2.7;
const FLY = 6, FLY_FAST = 18;

/** The domain is left gently: the last metres feel like walking against a current. */
const SOFT = DOMAIN / 2 - 6, HARD = DOMAIN / 2 - 2.5;
const FLY_SOFT = 130, FLY_HARD = 170, CEILING_SOFT = 45, CEILING_HARD = 65;

export interface MoveInput {
  /** -1..1, at most unit length together. */
  forward: number;
  right: number;
  /** -1..1: rise and dive. */
  up: number;
  /** 0 walking .. 1 running. */
  pace: number;
  /** Metres the wheel asks for in this frame. */
  dolly: Vec3;
  /** Slow drift of the idle camera in m/s, leaves no footprints. */
  drift: Vec3;
  /** 0..1, how much the water carries a swimmer along. */
  carried: number;
}

export class Walker {
  /** Eye without step sway. */
  readonly eye = vec(0, EYE_HEIGHT, 0);
  readonly velocity = vec();
  mode: Mode = 'walk';
  /** Height of the eyes over the ground, and the height they return to. */
  readonly stance = new Spring(EYE_HEIGHT);
  base = EYE_HEIGHT;
  /** Ground under the feet: sand, or the top of a stone. */
  support = 0;
  onStone = false;
  /** Water over that ground, and its surface. */
  depth = 0;
  level = 0;
  /** Metres walked on the ground in this frame, and the way they went. */
  strode = 0;
  headingX = 0;
  headingZ = -1;
  /** Speed of an impact with the ground or the water in this frame, 0 otherwise. */
  landed = 0;
  plunged = 0;
  airborne = false;

  private readonly x = new Glide();
  private readonly y = new Glide();
  private readonly z = new Glide();
  private readonly vertical = new Spring(EYE_HEIGHT);
  /** A stone that lifts a diver or a drone does so over a few frames. */
  private readonly bump = new Spring();
  /** Wading drag and the name of the mode follow the mean depth, not every ripple. */
  private drag = 0;
  private mean = 0;
  /** 0 standing .. 1 carried by the water. */
  private lift = 0;
  /** Coming down from a flight, softly instead of falling. */
  private landing = false;
  /** The wheel has brought the eyes down; walking on raises them again. */
  private lowered = false;
  private sinking = false;
  /** Knees after a landing: 1 soft .. 0 normal. */
  private give = 0;
  private flowX = 0;
  private flowZ = 0;
  private slopeX = 0;
  private slopeZ = 0;
  /** Sand right below the eyes, and the highest sand around the feet. */
  private bed = 0;
  private rim = 0;
  private readonly from = vec();
  private readonly way = vec();

  constructor(private readonly world: InteractionWorld) {}

  /** Puts the visitor somewhere without any motion left over. */
  place(eye: Vec3, mode: Mode, stance = EYE_HEIGHT): void {
    copy(this.eye, eye);
    this.mode = mode;
    this.base = clamp(stance, LOWEST, EYE_HEIGHT);
    this.lowered = this.base < EYE_HEIGHT - 0.02;
    this.stance.snap(this.base);
    this.halt();
    this.bump.snap(0);
    this.airborne = this.landing = this.onStone = false;
    this.support = this.sand(eye.x, eye.z);
    const top = Math.max(eye.y, this.support + 0.5);
    const hit = this.world.pickBody({ x: eye.x, y: top, z: eye.z }, { x: 0, y: -1, z: 0 }, top - this.support);
    if (hit && hit.mass > 3 && hit.body !== this.world.held) { this.support = Math.max(this.support, top - hit.distance); this.onStone = true; }
    this.probe();
    this.mean = this.drag = this.depth;
    if (mode === 'walk' || mode === 'swim') {
      this.mode = this.depth > 1.3 ? 'swim' : 'walk';
      this.eye.y = this.resting();
    }
    this.vertical.snap(this.eye.y);
  }

  halt(): void {
    this.x.set(0); this.y.set(0); this.z.set(0);
    this.vertical.velocity = 0;
    put(this.velocity, 0, 0, 0);
  }

  /** Short press on the crouch key: stay down, or stand up again. */
  toggleCrouch(): void {
    this.base = this.base < EYE_HEIGHT - 0.05 ? EYE_HEIGHT : CROUCHED;
    this.lowered = false;
  }

  jump(): void {
    if (this.mode !== 'walk' || this.airborne || this.landing) return;
    if (this.base < EYE_HEIGHT - 0.05) { this.base = EYE_HEIGHT; this.lowered = false; return; }
    if (this.drag > 0.9) return;
    this.airborne = true;
    this.vertical.velocity = 2.5 * (1 - 0.5 * smoothstep(0.1, 0.9, this.drag));
  }

  toggleFly(): void {
    if (this.mode === 'fly') {
      this.mode = this.depth > 1.3 ? 'swim' : 'walk';
      this.landing = true;
      this.airborne = false;
      this.base = EYE_HEIGHT;
      this.lowered = false;
      this.stance.snap(EYE_HEIGHT);
      this.vertical.value = this.eye.y;
      this.vertical.velocity = clamp(this.y.speed, -4, 4);
      return;
    }
    // A short hop upwards tells that the feet have left the ground.
    this.y.set(this.mode === 'dive' ? this.y.speed : Math.max(this.vertical.velocity, 2.6));
    this.mode = 'fly';
    this.airborne = this.landing = false;
  }

  /** Whether a landing would put the visitor beyond the simulated beach. */
  get outside(): boolean { return Math.max(Math.abs(this.eye.x), Math.abs(this.eye.z)) > HARD; }

  update(dt: number, yaw: number, pitch: number, input: MoveInput): void {
    const { x, y, z } = this.eye;
    this.strode = this.landed = this.plunged = 0;
    this.probe();
    this.drag += (this.depth - this.drag) * approach(5, dt);
    this.mean += (this.depth - this.mean) * approach(1.2, dt);
    if (this.mode === 'fly') this.fly(dt, yaw, pitch, input);
    else if (this.mode === 'dive') this.dive(dt, yaw, pitch, input);
    else this.upright(dt, yaw, pitch, input);
    put(this.velocity, (this.eye.x - x) / dt, (this.eye.y - y) / dt, (this.eye.z - z) / dt);
  }

  // --- On foot and at the surface -------------------------------------------

  private upright(dt: number, yaw: number, pitch: number, input: MoveInput): void {
    const { eye, vertical, stance } = this;
    if (this.mode === 'walk' && this.mean > 1.3) this.mode = 'swim';
    else if (this.mode === 'swim' && this.mean < 1.12) this.mode = 'walk';
    const afloat = this.lift > 0.5;
    const wet = smoothstep(0.2, 1.3, this.drag);

    // Height over the ground: crouching, standing, or what the wheel left behind.
    const { forward, right } = input;
    const steep = Math.max(0, forward) * smoothstep(0.45, 0.95, -pitch);
    this.sinking = input.up < -0.1 || (afloat && steep > 0.3);
    if (this.sinking && !this.airborne) stance.step(LOWEST, 3.8, dt);
    else stance.step(this.base, 7, dt);

    const low = lerp(0.3, 1, smoothstep(LOWEST, 1.5, stance.value));
    const walk = (lerp(WALK, RUN, input.pace) * low * this.slope(yaw, forward, right)) / Math.sqrt(1 + 5 * Math.max(0, this.drag) ** 1.3);
    const top = lerp(walk, lerp(SWIM, SWIM_FAST, input.pace), this.lift) * (forward < 0 ? 0.85 : 1);
    const sin = Math.sin(yaw), cos = Math.cos(yaw);
    // Starting and stopping share one rate, so a short tap goes equally far at any frame rate.
    const rate = this.airborne ? 2 : lerp(15, 4, wet);
    const { dolly, drift } = input;
    let dx = this.x.step((-sin * forward + cos * right * 0.93) * top, rate, dt) + dolly.x;
    let dz = this.z.step((-cos * forward - sin * right * 0.93) * top, rate, dt) + dolly.z;
    const own = Math.hypot(dx, dz);
    dx += (this.flowX * input.carried * this.lift + drift.x) * dt;
    dz += (this.flowZ * input.carried * this.lift + drift.z) * dt;

    const flying = this.airborne || this.landing;
    const gone = flying ? this.sail(dx, dz, dt) : this.stride(dx, dz, dt, afloat);
    if (gone > 1e-6 && own > 1e-5) {
      const n = Math.hypot(dx, dz);
      this.headingX = dx / n;
      this.headingZ = dz / n;
      if (!afloat && !flying) this.strode = Math.min(gone, own);
      // Whoever walks off after a close look stands up on the way.
      if (this.lowered && !this.sinking) {
        this.base = Math.min(EYE_HEIGHT, this.base + Math.max(0, own - Math.hypot(dolly.x, dolly.z)) * 0.8);
        if (this.base > EYE_HEIGHT - 0.02) this.lowered = false;
      }
    }
    if (dolly.y && !flying) this.reach(dolly.y, afloat);

    if (!flying) {
      this.give *= Math.exp(-2.4 * dt);
      const height = vertical.step(this.resting(), lerp(lerp(11, 7, this.give), 7, this.lift), dt);
      vertical.value = eye.y = Math.max(height, this.bed + 0.17, this.rim + 0.07);
    }
    if (this.sinking && this.drag > 0.7 && (afloat || eye.y < this.level - 0.02)) this.submerge();
  }

  /** Where the eyes settle: over the feet, or over the water once it carries the body. */
  private resting(): number {
    const stand = this.support + this.stance.value;
    const carried = this.sinking ? 0 : smoothstep(0.95, 1.2, this.depth);
    const over = this.level + FLOAT - stand;
    this.lift = carried * smoothstep(-0.05, 0.1, over);
    return stand + carried * 0.5 * (over + Math.hypot(over, 0.07));
  }

  /** On the ground or swimming. Stones hold the feet, lift them or send the visitor around. Returns the distance covered. */
  private stride(dx: number, dz: number, dt: number, afloat: boolean): number {
    const { eye, from, way } = this;
    dx = bounded(eye.x, dx, SOFT, HARD, dt);
    dz = bounded(eye.z, dz, SOFT, HARD, dt);
    const feet = afloat ? Math.max(eye.y - SWIMMER, this.support) : this.support;
    // The capsule follows the sand; a stone in between stops it and becomes the ground.
    const dy = afloat ? 0 : clamp(this.sand(eye.x + dx, eye.z + dz) - feet, -STEP_DOWN, STEP_DOWN);
    const moved = this.world.moveVisitor(put(from, eye.x, feet, eye.z), put(way, dx, dy, dz), RADIUS, Math.max(2 * RADIUS + 0.06, eye.y + FOREHEAD - feet));
    this.yieldTo(dx - moved.x, dz - moved.z);
    eye.x += moved.x;
    eye.z += moved.z;
    const reached = feet + moved.y;
    const sand = this.sand(eye.x, eye.z);
    this.onStone = moved.y > dy + 0.002 && reached > sand + 0.03;
    this.support = this.onStone ? reached : sand;
    // Nothing within reach of the foot: that was an edge, unless a stone kept the visitor from getting there.
    const free = Math.abs(moved.x - dx) + Math.abs(moved.z - dz) < 1e-3;
    if (!afloat && free && !this.onStone && reached > sand + 0.06 && this.depth < 0.95) { this.airborne = true; this.support = sand; }
    return Math.hypot(moved.x, moved.z);
  }

  /** In the air: a jump, a fall from an edge, or the descent after a flight. */
  private sail(dx: number, dz: number, dt: number): number {
    const { eye, from, way, vertical } = this;
    dx = bounded(eye.x, dx, SOFT, HARD, dt);
    dz = bounded(eye.z, dz, SOFT, HARD, dt);
    const before = vertical.value;
    const target = this.resting();
    let speed = vertical.velocity;
    if (this.landing) vertical.step(Math.max(target, before - clamp(0.35 * (before - target), 4, 16)), 2.7, dt);
    else {
      speed = Math.max(vertical.velocity - GRAVITY * dt, -22);
      vertical.value += (vertical.velocity + speed) * 0.5 * dt;
      vertical.velocity = speed;
    }
    const dy = vertical.value - before;
    const feet = before - this.stance.value;
    const moved = this.world.moveVisitor(put(from, eye.x, feet, eye.z), put(way, dx, dy, dz), RADIUS, this.stance.value + FOREHEAD);
    this.yieldTo(dx - moved.x, dz - moved.z);
    eye.x += moved.x;
    eye.z += moved.z;
    const reached = feet + moved.y;
    const sand = this.sand(eye.x, eye.z);
    const covered = Math.hypot(moved.x, moved.z);
    this.onStone = dy < 0 && moved.y > dy + 0.002 && reached > sand + 0.03;
    this.support = this.onStone ? reached : sand;
    if (dy > 0 && moved.y < dy - 0.002) vertical.velocity = 0;
    if (this.landing) {
      if (this.onStone || (Math.abs(vertical.value - target) < 0.06 && Math.abs(vertical.velocity) < 0.3)) this.landing = false;
      eye.y = vertical.value;
      return covered;
    }
    const water = this.depth > 0.95 && vertical.value < this.level + FLOAT;
    if ((this.onStone || water || reached <= sand) && speed <= 0) {
      this.airborne = false;
      if (water) this.plunged = -speed;
      else this.landed = -speed;
      // The knees give way and take the speed over the next moments.
      this.give = 1;
    }
    eye.y = vertical.value = Math.max(vertical.value, this.bed + 0.17);
    return covered;
  }

  /** The wheel brings the eyes down to what they look at, and back up. */
  private reach(dy: number, afloat: boolean): void {
    if (afloat) { if (dy < 0) this.submerge(); return; }
    const before = this.stance.value;
    this.stance.value = clamp(before + dy, LOWEST, EYE_HEIGHT);
    this.base = clamp(this.base + dy, LOWEST, EYE_HEIGHT);
    this.lowered = this.base < EYE_HEIGHT - 0.02;
    this.vertical.value += this.stance.value - before;
  }

  // --- Under water ------------------------------------------------------------

  private submerge(): void {
    this.mode = 'dive';
    this.airborne = this.landing = this.lowered = false;
    this.y.set(Math.min(this.vertical.velocity, 0));
    this.base = EYE_HEIGHT;
  }

  private dive(dt: number, yaw: number, pitch: number, input: MoveInput): void {
    const { eye } = this;
    const top = lerp(DIVE, DIVE_FAST, input.pace);
    const { forward, right, up, dolly, drift, carried } = input;
    const sin = Math.sin(yaw), cos = Math.cos(yaw), flat = Math.cos(pitch);
    const downwards = up < -0.1 || (forward > 0.1 && Math.sin(pitch) < -0.3);
    const rate = 3.6;
    // Lungs full of air: weightless in the deep, drawn up close to the surface.
    const buoyancy = downwards ? 0 : 0.3 * (1 - smoothstep(0.1, 0.45, this.level - eye.y));
    const dx = this.x.step((-sin * flat * forward + cos * right * 0.9) * top, rate, dt) + dolly.x + (this.flowX * carried * 0.6 + drift.x) * dt;
    const dz = this.z.step((-cos * flat * forward - sin * right * 0.9) * top, rate, dt) + dolly.z + (this.flowZ * carried * 0.6 + drift.z) * dt;
    const dy = this.y.step((Math.sin(pitch) * forward + up * 0.9) * top + buoyancy, rate, dt) + dolly.y;
    this.glideThrough(dx, dy, dz, dt, 0.24, SOFT, HARD);

    this.support = this.sand(eye.x, eye.z);
    const surfacing = eye.y > this.level - 0.07 && !downwards && this.y.speed > -0.05;
    if (!surfacing && this.depth > 0.55) return;
    const height = clamp(eye.y - this.support, LOWEST, EYE_HEIGHT);
    this.mode = this.mean > 1.2 ? 'swim' : 'walk';
    this.stance.snap(height);
    // Drifting into the shallows the diver keeps low until he walks or stands up.
    this.base = surfacing ? EYE_HEIGHT : height;
    this.lowered = !surfacing;
    this.lift = surfacing ? 1 : 0;
  }

  // --- In the air ---------------------------------------------------------------

  private fly(dt: number, yaw: number, pitch: number, input: MoveInput): void {
    const { eye } = this;
    const { forward, right, up, dolly, drift } = input;
    // Close to the ground a drone flies slowly, high up it covers distance.
    const over = Math.abs(eye.y - Math.max(this.bed, this.level));
    const top = lerp(FLY, FLY_FAST, input.pace) * lerp(0.32, 1, smoothstep(0.3, 5, over));
    const sin = Math.sin(yaw), cos = Math.cos(yaw), flat = Math.cos(pitch);
    const rate = 4.2;
    const dx = this.x.step((-sin * flat * forward + cos * right) * top, rate, dt) + dolly.x + drift.x * dt;
    const dz = this.z.step((-cos * flat * forward - sin * right) * top, rate, dt) + dolly.z + drift.z * dt;
    let dy = this.y.step((Math.sin(pitch) * forward + up * 0.8) * top, rate, dt) + dolly.y + drift.y * dt;
    if (dy > 0) dy *= 1 - smoothstep(CEILING_SOFT, CEILING_HARD, eye.y);
    this.glideThrough(dx, dy, dz, dt, 0.3, FLY_SOFT, FLY_HARD);
    this.support = this.bed;
  }

  /** Free movement in three dimensions with a soft floor, used by divers and drones. */
  private glideThrough(dx: number, dy: number, dz: number, dt: number, clearance: number, soft: number, hard: number): void {
    const { eye, from, way, bump } = this;
    dx = bounded(eye.x, dx, soft, hard, dt);
    dz = bounded(eye.z, dz, soft, hard, dt);
    // The body is where the eye would be without the smoothing.
    let y = eye.y + bump.value;
    const moved = this.world.moveVisitor(put(from, eye.x, y - RADIUS - 0.03, eye.z), put(way, dx, dy, dz), RADIUS, 2 * RADIUS + 0.06);
    this.yieldTo(dx - moved.x, dz - moved.z);
    const lifted = moved.y - dy;
    if (Math.abs(lifted) > 1e-4 && lifted * this.y.speed < 0) this.y.set(this.y.speed * 0.5);
    if (lifted > 0.01) bump.value += lifted;
    eye.x += moved.x;
    eye.z += moved.z;
    let rise = moved.y;
    const gap = y - this.floor(eye.x, eye.z) - clearance;
    if (gap < 0) { rise = Math.max(rise, -gap * approach(12, dt)); if (this.y.speed < 0) this.y.set(0); }
    else if (rise < 0) rise = Math.max(rise, -gap * approach(8, dt));
    y = Math.max(y + rise, this.rim + 0.12);
    bump.step(0, 11, dt);
    this.vertical.value = eye.y = Math.max(y - bump.value, this.rim + 0.12);
    this.vertical.velocity = this.y.speed;
  }

  // --- Shared -------------------------------------------------------------------

  /** Water and slope where the visitor is. */
  private probe(): void {
    const s = this.world.sample(this.eye.x, this.eye.z);
    this.level = s.depth > 0 ? s.level : Math.min(s.level, s.sand);
    this.depth = Math.max(0, s.depth > 0 ? s.level - Math.max(s.sand, this.onStone ? this.support : -Infinity) : 0);
    this.flowX = s.flowX;
    this.flowZ = s.flowZ;
    this.slopeX = s.slopeX;
    this.slopeZ = s.slopeZ;
    this.bed = s.sand;
  }

  /** Uphill costs a little, downhill helps a little. */
  private slope(yaw: number, forward: number, right: number): number {
    const n = Math.hypot(forward, right);
    if (n < 0.01 || this.onStone) return 1;
    const sin = Math.sin(yaw), cos = Math.cos(yaw);
    const x = (-sin * forward + cos * right) / n, z = (-cos * forward - sin * right) / n;
    return clamp(1 - 0.8 * (this.slopeX * x + this.slopeZ * z), 0.55, 1.1);
  }

  /** Takes the speed out of the direction in which something was in the way. */
  private yieldTo(bx: number, bz: number): void {
    const n = Math.hypot(bx, bz);
    if (n < 1e-5) return;
    const into = (this.x.speed * bx + this.z.speed * bz) / n;
    if (into <= 0) return;
    this.x.set(this.x.speed - (into * bx) / n);
    this.z.set(this.z.speed - (into * bz) / n);
  }

  /** Sand as the feet feel it: averaged over a footprint, so ripples and prints do not shake the view. */
  private sand(x: number, z: number): number {
    const { world } = this;
    const centre = world.sample(x, z).sand;
    let sum = 0.4 * centre, rim = centre;
    for (const [rx, rz] of SOLE) {
      const s = world.sample(x + rx, z + rz).sand;
      sum += 0.15 * s;
      rim = Math.max(rim, s);
    }
    this.bed = centre;
    this.rim = rim;
    return sum;
  }

  /** Highest sand around a point, so neither bumps nor the walls of a hole cut into the picture. */
  private floor(x: number, z: number): number {
    this.sand(x, z);
    return this.rim;
  }
}

const SOLE = [[0.2, 0], [-0.2, 0], [0, 0.2], [0, -0.2]] as const;

/** Slows outward movement to a stop between `soft` and `hard` and leads back whoever is beyond. */
function bounded(p: number, d: number, soft: number, hard: number, dt: number): number {
  const out = Math.sign(p), a = Math.abs(p);
  if (a <= soft) return d;
  if (a > hard) return (d * p > 0 ? 0 : d) - out * Math.min((a - hard) * approach(2, dt), 4 * dt);
  return d * p > 0 ? d * (1 - smoothstep(soft, hard, a)) : d;
}
