/**
 * Feet: prints at a real step length, the sound of every step, legs pushing
 * through water, and the slight sway of a walking head. Everything hangs on the
 * distance covered, so it stays in step at any speed and frame rate.
 */
import type { InteractionWorld, Vec3 } from '../contracts.ts';
import { approach, clamp, put, smoothstep, vec, wrapAngle } from './motion.ts';
import type { ControlEvents } from './types.ts';
import type { Walker } from './Walker.ts';

const FOOT = 0.27;
/** Feet point outwards by this much. */
const TOE_OUT = 0.11;

/** Step length of an adult at a given speed in m/s: 0.72 m at a stroll, 1.5 m at a run. */
export const stepLength = (speed: number): number => clamp(0.72 * (speed / 1.4) ** 0.65, 0.26, 1.65);

export class Steps {
  /** Added to the eye position, never to the rotation, so the horizon stays calm. */
  readonly sway = vec();
  private phase = 0.5;
  /** Foot that comes down next: -1 left, 1 right. */
  private next: -1 | 1 = 1;
  /** Steps counted without interruption, drives the sway. */
  private gait = 1.5;
  private amount = 0;
  private walked = 0;
  private still = 0;
  /** Direction in which the feet stand, and for how long the body has been turned away from it. */
  private facing = 0;
  private turned = 0;
  private yaw = 0;
  /** Seconds until the second foot follows the first one. */
  private follow = 0;
  private stroke = 0;
  private readonly spots = { left: vec(1e3), right: vec(1e3) };

  constructor(private readonly world: InteractionWorld, private readonly events: ControlEvents) {}

  reset(yaw: number): void {
    this.phase = 0.5;
    this.walked = this.still = this.amount = this.stroke = this.turned = this.follow = 0;
    this.facing = this.yaw = yaw;
    put(this.sway, 0, 0, 0);
  }

  update(dt: number, body: Walker, yaw: number, sway: number): void {
    const speed = Math.hypot(body.velocity.x, body.velocity.z);
    const grounded = body.mode === 'walk' && !body.airborne;
    if (body.landed > 1.2) this.land(body, yaw);
    if (grounded && body.strode > 0) this.walk(dt, body, yaw, speed);
    else this.rest(dt, body, yaw, grounded);
    if (body.mode === 'swim') this.swim(dt, body, speed);
    this.swing(dt, body, yaw, grounded ? speed : 0, sway);
    this.yaw = yaw;
  }

  private walk(dt: number, body: Walker, yaw: number, speed: number): void {
    // Wading shortens the stride.
    const stride = stepLength(Math.max(speed, 0.25)) * (1 - 0.25 * smoothstep(0.2, 1, body.depth));
    this.wade(dt, body, this.phase);
    this.phase += body.strode / stride;
    this.gait += body.strode / stride;
    this.walked += body.strode;
    this.still = this.turned = this.follow = 0;
    this.facing = yaw;
    if (this.phase < 1) return;
    this.phase %= 1;
    this.plant(body, yaw, 0.28 * stride, speed, 1);
  }

  /** Standing: the trailing foot closes up, and the feet follow the body after a long turn. */
  private rest(dt: number, body: Walker, yaw: number, grounded: boolean): void {
    this.still += dt;
    if (!grounded) { this.phase = 0.5; this.walked = this.follow = 0; this.facing = yaw; return; }
    if (this.follow > 0) {
      this.follow -= dt;
      if (this.follow <= 0) this.plant(body, this.facing, 0, 0, 0.35);
    } else if (this.walked > 0.3 && this.still > 0.16) {
      this.walked = 0;
      this.phase = 0.5;
      this.plant(body, this.facing, 0, 0, 0.45);
      const other = this.next < 0 ? this.spots.left : this.spots.right;
      if (Math.hypot(other.x - body.eye.x, other.z - body.eye.z) > 0.3) this.follow = 0.26;
    }
    // Looking around alone does not trample the sand; only a view that settles far off moves the feet.
    const settled = Math.abs(yaw - this.yaw) < 0.4 * dt;
    this.turned = settled && Math.abs(wrapAngle(yaw - this.facing)) > 1.75 ? this.turned + dt : 0;
    if (this.turned > 0.5) {
      this.facing = yaw;
      this.turned = 0;
      this.plant(body, yaw, 0, 0, 0.35);
      this.follow = 0.24;
    }
  }

  /** Both feet at once after a jump. */
  private land(body: Walker, yaw: number): void {
    this.plant(body, yaw, 0, 0, 0.8, 1.7);
    this.plant(body, yaw, 0, 0, 0.8, 1.7);
    this.phase = 0.5;
    this.walked = this.follow = 0;
    this.facing = yaw;
  }

  /** One foot comes down `ahead` metres in front of the body. */
  private plant(body: Walker, yaw: number, ahead: number, speed: number, weight: number, press = 1): void {
    const { world, events } = this;
    const foot = this.next;
    this.next = foot === 1 ? -1 : 1;
    // Walking backwards or sideways the feet still point roughly where the visitor looks.
    const facing = Math.atan2(-Math.cos(yaw), -Math.sin(yaw));
    let angle = facing;
    if (speed > 0.1) {
      let off = wrapAngle(Math.atan2(body.headingZ, body.headingX) - facing);
      if (Math.abs(off) > 1.75) off -= Math.sign(off) * Math.PI;
      angle = facing + off * 0.85;
    }
    const run = smoothstep(1.5, 4.5, speed);
    const width = speed > 0.1 ? 0.07 - 0.035 * run : 0.1;
    const path = speed > 0.1 ? Math.atan2(body.headingZ, body.headingX) : angle;
    const side = (speed > 0.1 && Math.abs(wrapAngle(path - angle)) > Math.PI / 2 ? path + Math.PI : path) + (foot * Math.PI) / 2;
    const x = body.eye.x + body.headingX * ahead + Math.cos(side) * width;
    const z = body.eye.z + body.headingZ * ahead + Math.sin(side) * width;
    put(foot < 0 ? this.spots.left : this.spots.right, x, 0, z);
    const s = world.sample(x, z);
    const { depth, moisture, level, sand } = s;
    const y = body.onStone ? Math.max(sand, body.support) : sand;
    const energy = clamp((0.3 + 0.35 * run) * weight * press * (0.45 + 0.55 * smoothstep(0.3, 1.6, body.stance.value)), 0.04, 1);
    const position = { x, y: depth > 0.01 ? Math.max(y, level) : y, z };

    if (!body.onStone && depth < 0.04) {
      events.stamp?.({ kind: foot < 0 ? 'foot-left' : 'foot-right', x, z, angle: wrapAngle(angle + foot * TOE_OUT), size: FOOT, depth: (0.013 + 0.008 * run) * (0.6 + 0.4 * weight) * press });
    }
    if (depth > 0.3) events.audio?.({ kind: 'wade', position, energy: clamp(energy * 0.8 + 0.1 * speed, 0.05, 0.9), size: 0.3, wetness: 1 });
    else if (depth > 0.012) events.audio?.({ kind: 'step-water', position, energy, size: FOOT, wetness: 1 });
    else if (body.onStone) events.audio?.({ kind: 'step-wet', position, energy: energy * 0.45, size: FOOT, wetness: 0.2 });
    else events.audio?.({ kind: moisture > 0.42 ? 'step-wet' : 'step-dry', position, energy, size: FOOT, wetness: clamp(moisture, 0, 1) });

    if (depth > 0.012 && depth < 0.6 && weight > 0.5) this.splash(x, z, depth, level, body, energy);
  }

  private splash(x: number, z: number, depth: number, level: number, body: Walker, energy: number): void {
    const shallow = 1 - smoothstep(0.12, 0.5, depth);
    this.events.waterImpulse?.({ x, z, radius: 0.15, lift: -0.012 * energy * smoothstep(0.02, 0.1, depth), radial: 0.5 * energy, pushX: body.velocity.x * 0.12, pushZ: body.velocity.z * 0.12, foam: 0.1 * energy });
    const count = Math.round(34 * energy * energy * (0.25 + shallow));
    if (count > 2) {
      this.events.spray?.({
        kind: 'splash', position: { x, y: level + 0.01, z }, direction: unit(body.velocity.x * 0.35, 1.1, body.velocity.z * 0.35),
        speed: 0.9 + 1.5 * energy, spread: 0.65, count, size: 0.0022, radius: 0.07,
      });
    }
  }

  /** The swinging leg pushes water ahead of it in every frame. */
  private wade(dt: number, body: Walker, phase: number): void {
    const { depth } = body;
    if (depth < 0.035 || dt <= 0) return;
    const { velocity, headingX, headingZ } = body;
    const speed = Math.hypot(velocity.x, velocity.z);
    if (speed < 0.15) return;
    const side = Math.atan2(headingZ, headingX) + (this.next * Math.PI) / 2;
    const reach = (phase - 0.45) * 0.7;
    const s = this.world.sample(body.eye.x + headingX * reach, body.eye.z + headingZ * reach);
    const share = approach(5.5, dt) * smoothstep(0.02, 0.25, depth);
    this.events.waterImpulse?.({
      x: body.eye.x + headingX * reach + Math.cos(side) * 0.1, z: body.eye.z + headingZ * reach + Math.sin(side) * 0.1,
      radius: 0.16, pushX: (velocity.x * 1.5 - s.flowX) * share, pushZ: (velocity.z * 1.5 - s.flowZ) * share, foam: 0.35 * dt * speed * smoothstep(0.5, 2, speed),
    });
  }

  private swim(dt: number, body: Walker, speed: number): void {
    if (speed < 0.25) { this.stroke = Math.min(this.stroke, 0.5); return; }
    const { eye, velocity, level } = body;
    const share = approach(2.5, dt);
    this.events.waterImpulse?.({ x: eye.x, z: eye.z, radius: 0.34, pushX: velocity.x * 0.7 * share, pushZ: velocity.z * 0.7 * share, foam: 0.12 * dt * speed });
    this.stroke += dt * (0.55 + 0.3 * speed);
    if (this.stroke < 1) return;
    this.stroke = 0;
    this.next = this.next === 1 ? -1 : 1;
    const side = Math.atan2(velocity.z, velocity.x) + (this.next * Math.PI) / 2;
    const x = eye.x + (velocity.x / speed) * 0.45 + Math.cos(side) * 0.35;
    const z = eye.z + (velocity.z / speed) * 0.45 + Math.sin(side) * 0.35;
    const energy = clamp(0.16 + 0.16 * speed, 0, 0.6);
    this.events.waterImpulse?.({ x, z, radius: 0.16, lift: -0.015, radial: 0.35, foam: 0.12 });
    this.events.audio?.({ kind: 'wade', position: { x, y: level, z }, energy, size: 0.3, wetness: 1 });
    if (speed > 1.3) this.events.spray?.({ kind: 'splash', position: { x, y: level + 0.02, z }, direction: unit(velocity.x * 0.3, 1, velocity.z * 0.3), speed: 1.1, spread: 0.7, count: 9, size: 0.0022, radius: 0.08 });
  }

  /** Lowest when the heel strikes, leaning over the standing foot in between. */
  private swing(dt: number, body: Walker, yaw: number, speed: number, sway: number): void {
    const target = speed > 0.05 ? Math.min(1.5, Math.sqrt(speed / 2)) * (1 - 0.8 * smoothstep(0.2, 0.9, body.depth)) : 0;
    this.amount += (target - this.amount) * approach(target > this.amount ? 5 : 8, dt);
    if (this.amount < 1e-3) {
      this.amount = 0;
      this.gait = this.phase + (this.next === 1 ? 1 : 0);
    }
    const step = Math.floor(this.gait);
    const part = this.gait - step;
    const k = this.amount * sway;
    // At the default setting and a walk the head rises and falls by about a centimetre.
    const side = 0.011 * (step % 2 ? -1 : 1) * Math.sin(Math.PI * part) * k;
    put(this.sway, Math.cos(yaw) * side, -0.012 * Math.cos(2 * Math.PI * part) * k, -Math.sin(yaw) * side);
  }
}

function unit(x: number, y: number, z: number): Vec3 {
  const n = 1 / Math.hypot(x, y, z);
  return { x: x * n, y: y * n, z: z * n };
}
