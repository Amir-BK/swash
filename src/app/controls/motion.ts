/**
 * Motion primitives. Every filter is integrated in closed form, so a movement
 * looks and ends the same at 30, 60 or 144 frames per second.
 */
import type { Vec3 } from '../contracts.ts';

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const smoothstep = (a: number, b: number, v: number): number => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
/** Share of the way an exponential filter covers within `dt`. */
export const approach = (rate: number, dt: number): number => 1 - Math.exp(-rate * dt);
export const wrapAngle = (a: number): number => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));
/** Minimum jerk curve: starts and ends with neither speed nor acceleration. */
export const ease = (t: number): number => { const x = clamp(t, 0, 1); return x * x * x * (x * (6 * x - 15) + 10); };

export const vec = (x = 0, y = 0, z = 0): Vec3 => ({ x, y, z });
export const copy = (out: Vec3, v: Vec3): Vec3 => { out.x = v.x; out.y = v.y; out.z = v.z; return out; };
export const put = (out: Vec3, x: number, y: number, z: number): Vec3 => { out.x = x; out.y = y; out.z = z; return out; };
export const length = (v: Vec3): number => Math.hypot(v.x, v.y, v.z);
export const distance = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
export const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z;
export const along = (origin: Vec3, direction: Vec3, d: number): Vec3 =>
  vec(origin.x + direction.x * d, origin.y + direction.y * d, origin.z + direction.z * d);

/** Critically damped spring: reaches its target as fast as possible without swinging past it. */
export class Spring {
  velocity = 0;
  constructor(public value = 0) {}

  step(target: number, rate: number, dt: number): number {
    const e = Math.exp(-rate * dt);
    const a = this.value - target;
    const b = this.velocity + rate * a;
    const k = a + b * dt;
    this.value = target + k * e;
    this.velocity = (b - rate * k) * e;
    return this.value;
  }

  snap(value: number): void { this.value = value; this.velocity = 0; }
}

/** A speed that follows its target like a critically damped spring and returns the exact distance covered. */
export class Glide {
  speed = 0;
  private push = 0;

  step(target: number, rate: number, dt: number): number {
    const e = Math.exp(-rate * dt);
    const a = this.speed - target;
    const b = this.push + rate * a;
    const k = a + b * dt;
    this.speed = target + k * e;
    this.push = (b - rate * k) * e;
    // Below two millimetres per second the picture has to stand still, not creep.
    if (target === 0 && Math.abs(this.speed) < 2e-3 && Math.abs(this.push) < 4e-2) { this.speed = 0; this.push = 0; }
    return target * dt + (a * (1 - e)) / rate + (b * (1 - e * (1 + rate * dt))) / (rate * rate);
  }

  set(speed: number): void { this.speed = speed; this.push = 0; }
}

/**
 * Velocity over the last moments as the median of all pairwise slopes. One
 * early, late or stray sample, as they come with every release of a button,
 * cannot spoil the result.
 */
export class VelocityEstimator {
  private readonly samples: { t: number; x: number; y: number; z: number }[] = [];

  constructor(readonly window = 0.08) {}

  /** `t` in seconds. */
  push(t: number, x: number, y: number, z = 0): void {
    const { samples } = this;
    const last = samples[samples.length - 1];
    if (last && t <= last.t + 1e-4) { last.x = x; last.y = y; last.z = z; return; }
    samples.push({ t, x, y, z });
    while (samples.length > 2 && samples[0].t < t - 0.25) samples.shift();
  }

  clear(): void { this.samples.length = 0; }

  estimate(now: number, out: Vec3 = vec()): Vec3 {
    const from = now - this.window - 1e-6;
    const { samples } = this;
    let first = samples.length;
    while (first > 0 && samples[first - 1].t >= from) first--;
    // At low frame rates two samples span the window better than one.
    if (samples.length - first < 3 && first > 0 && samples[first - 1].t > now - 2 * this.window) first--;
    const s = samples.slice(first);
    if (s.length < 2) return put(out, 0, 0, 0);
    const xs: number[] = [], ys: number[] = [], zs: number[] = [];
    const gap = Math.min(0.02, (s[s.length - 1].t - s[0].t) * 0.4);
    for (let i = 0; i < s.length; i++) for (let j = i + 1; j < s.length; j++) {
      const dt = s[j].t - s[i].t;
      if (dt < gap) continue;
      xs.push((s[j].x - s[i].x) / dt);
      ys.push((s[j].y - s[i].y) / dt);
      zs.push((s[j].z - s[i].z) / dt);
    }
    return put(out, median(xs), median(ys), median(zs));
  }
}

function median(values: number[]): number {
  if (!values.length) return 0;
  values.sort((a, b) => a - b);
  const m = values.length >> 1;
  return values.length % 2 ? values[m] : (values[m - 1] + values[m]) / 2;
}
