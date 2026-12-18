/**
 * Camera moves that nobody steers: the opening, glides between saved views and
 * the slow drift of an idle beach. A move is only an offset that melts away on
 * top of the visitor's real position, so any input takes over at once and
 * without a jump.
 */
import { clamp, ease, lerp, put, Spring, vec, wrapAngle } from './motion.ts';

export interface Pose { x: number; y: number; z: number; yaw: number; pitch: number; fov: number }

type Axis = 'x' | 'y' | 'z' | 'yaw' | 'pitch' | 'fov';
const AXES: Axis[] = ['x', 'y', 'z', 'yaw', 'pitch', 'fov'];

export class Moves {
  /** What the running move adds to the visitor's own view. */
  readonly offset: Pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, fov: 0 };
  /** A move follows its own curve, until somebody touches the controls. */
  running = false;
  /** Velocity and turn rate of the idle drift. */
  readonly drift = vec();
  driftYaw = 0;
  driftPitch = 0;
  private from: Pose | null = null;
  private time = 0;
  private duration = 1;
  private bow = 0;
  private readonly rest = Object.fromEntries(AXES.map((a) => [a, new Spring()])) as Record<Axis, Spring>;
  private settling = false;
  private idle = 0;
  private side = 1;

  /** Starts `from` as an offset to where the visitor is now. `bow` lifts the middle of the way by so many metres. */
  begin(from: Pose, duration: number, bow = 0): void {
    this.from = { ...from, yaw: wrapAngle(from.yaw) };
    this.time = 0;
    this.duration = Math.max(0.05, duration);
    this.bow = bow;
    this.running = true;
    this.settling = false;
    Object.assign(this.offset, this.from);
  }

  /** Any input: the rest of the way shrinks smoothly from the current speed. */
  yield(): void {
    if (!this.running) return;
    this.running = false;
    this.settling = true;
  }

  stop(): void {
    this.running = this.settling = false;
    for (const a of AXES) { this.offset[a] = 0; this.rest[a].snap(0); }
  }

  update(dt: number): void {
    const { offset, rest, from } = this;
    if (this.running && from) {
      this.time += dt;
      const t = clamp(this.time / this.duration, 0, 1);
      const left = 1 - ease(t);
      for (const a of AXES) {
        const v = from[a] * left + (a === 'y' ? this.bow * 16 * (t * (1 - t)) ** 2 : 0);
        // The springs follow along, so they know the speed when the move is interrupted.
        rest[a].velocity = dt > 0 ? (v - offset[a]) / dt : 0;
        rest[a].value = offset[a] = v;
      }
      if (t >= 1) this.stop();
    } else if (this.settling) {
      let left = 0;
      for (const a of AXES) { offset[a] = rest[a].step(0, 4.2, dt); left = Math.max(left, Math.abs(offset[a]), Math.abs(rest[a].velocity)); }
      if (left < 1e-4) this.stop();
    }
  }

  /** Orbits slowly around a spot some metres ahead: about 0.5 m to each side in three quarters of a minute. */
  breathe(dt: number, yaw: number, ahead: number): void {
    this.idle += dt;
    const t = this.idle;
    const onset = ease(t / 9);
    const w = (2 * Math.PI) / 52;
    const reach = clamp(0.06 * ahead, 0.2, 0.6);
    const speed = onset * reach * w * Math.cos(w * t) * this.side;
    put(this.drift, Math.cos(yaw) * speed, 0, -Math.sin(yaw) * speed);
    this.driftYaw = (speed / Math.max(3, ahead)) * 0.85;
    this.driftPitch = onset * 0.009 * ((2 * Math.PI) / 37) * Math.cos(((2 * Math.PI) / 37) * t);
  }

  wake(): void {
    if (this.idle === 0) return;
    this.idle = 0;
    this.side = -this.side;
    this.driftYaw = this.driftPitch = 0;
    put(this.drift, 0, 0, 0);
  }
}

/** Seconds a glide between two views should take. */
export const glideTime = (metres: number, radians: number): number => clamp(lerp(0.7, 1.1, clamp(radians / 2, 0, 1)) + 0.32 * Math.sqrt(metres), 0.7, 3.6);
