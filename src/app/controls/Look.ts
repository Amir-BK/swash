/**
 * Where the visitor looks. The view follows the hand with a critically damped
 * spring whose stiffness grows with the distance left to go: slow pans lose the
 * steps of the mouse, fast ones arrive within a fraction of a frame. It can
 * neither overshoot nor drift, and it glides only after the hand let go.
 */
import type { Vec3 } from '../contracts.ts';
import { clamp, wrapAngle } from './motion.ts';

const MAX_PITCH = (86 * Math.PI) / 180;
/** Stiffness at rest in 1/s, and how much every radian of lag adds to it. */
const CALM = 90;
const EAGER = 12500;

export class Look {
  yaw = 0;
  pitch = 0;
  /** Where the hand wants the view to be; `yaw` and `pitch` follow. */
  goalYaw = 0;
  goalPitch = 0;
  private yawSpeed = 0;
  private pitchSpeed = 0;
  private coastYaw = 0;
  private coastPitch = 0;
  private coastTime = 0.15;

  set(yaw: number, pitch: number): void {
    this.yaw = this.goalYaw = yaw;
    this.pitch = this.goalPitch = clamp(pitch, -MAX_PITCH, MAX_PITCH);
    this.stop();
  }

  turn(yaw: number, pitch: number): void {
    this.goalYaw += yaw;
    this.goalPitch = clamp(this.goalPitch + pitch, -MAX_PITCH, MAX_PITCH);
  }

  /**
   * Turns so that what was seen in direction `from` (camera axes) is then seen in
   * direction `to`, keeping the horizon level. Returns the angles instead of applying them.
   */
  pull(from: Vec3, to: Vec3): [number, number] {
    const sin = Math.sin(this.goalPitch), cos = Math.cos(this.goalPitch);
    const up = from.y * cos - from.z * sin;
    const back = from.y * sin + from.z * cos;
    const a = Math.hypot(to.y, to.z);
    const pitch = Math.asin(clamp(up / a, -1, 1)) - Math.atan2(to.y, -to.z);
    const after = to.y * Math.sin(pitch) + to.z * Math.cos(pitch);
    return [wrapAngle(Math.atan2(-from.x, -back) - Math.atan2(-to.x, -after)), pitch - this.goalPitch];
  }

  /** Let go in motion: radians per second, and the time constant of the glide in seconds. */
  glide(yaw: number, pitch: number, time: number): void {
    this.coastYaw = yaw;
    this.coastPitch = pitch;
    this.coastTime = time;
  }

  /** The hand is back, the glide ends where the view is now. */
  hold(): void { this.coastYaw = this.coastPitch = 0; }

  /** Stands still from this instant. */
  stop(): void {
    this.hold();
    this.goalYaw = this.yaw;
    this.goalPitch = this.pitch;
    this.yawSpeed = this.pitchSpeed = 0;
  }

  get moving(): boolean { return this.yawSpeed !== 0 || this.pitchSpeed !== 0 || this.coastYaw !== 0 || this.coastPitch !== 0; }

  update(dt: number): void {
    if (this.coastYaw || this.coastPitch) {
      const e = Math.exp(-dt / this.coastTime);
      this.turn(this.coastYaw * this.coastTime * (1 - e), this.coastPitch * this.coastTime * (1 - e));
      this.coastYaw *= e;
      this.coastPitch *= e;
      if (Math.hypot(this.coastYaw, this.coastPitch) < 0.004) this.hold();
    }
    const dy = this.yaw - this.goalYaw;
    const dp = this.pitch - this.goalPitch;
    const away = Math.hypot(dy, dp);
    if (away < 1e-6 && Math.hypot(this.yawSpeed, this.pitchSpeed) < 1e-5) {
      this.yaw = this.goalYaw;
      this.pitch = this.goalPitch;
      this.yawSpeed = this.pitchSpeed = 0;
      return;
    }
    // A spring swings over when it arrives faster than rate * distance, so the rate never drops below that.
    const arriving = away > 1e-9 ? -(this.yawSpeed * dy + this.pitchSpeed * dp) / (away * away) : 0;
    const rate = Math.min(2000, Math.max(CALM + EAGER * away, arriving));
    const e = Math.exp(-rate * dt);
    const by = this.yawSpeed + rate * dy;
    const bp = this.pitchSpeed + rate * dp;
    const ky = dy + by * dt;
    const kp = dp + bp * dt;
    this.yaw = this.goalYaw + ky * e;
    this.pitch = clamp(this.goalPitch + kp * e, -MAX_PITCH, MAX_PITCH);
    this.yawSpeed = (by - rate * ky) * e;
    this.pitchSpeed = (bp - rate * kp) * e;
  }
}
