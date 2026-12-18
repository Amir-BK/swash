/** What a solid brings to the surface on entry. The solver handles its displaced volume. */
import { GRAVITY, type SprayBurst } from '../app/contracts.ts';
import type { Impulse } from '../sim/Water.ts';
import type { WaterEntry } from './Events.ts';
import { clamp } from './math.ts';

type Entry = Pick<WaterEntry, 'position' | 'velocity' | 'radius' | 'depth'>;

/** Seconds until the cavity behind a stone closes, for the jet of spray. */
export function collapseTime(radius: number): number { return 2.06 * Math.sqrt(radius / GRAVITY); }

/** Drops that a stone of this radius throws up when its crown leaves with `speed`. */
export function crownDrops(radius: number, speed: number): number {
  const impact = Math.max((speed - 0.25) / 0.62, 0.2);
  return clamp(900 * (radius / 0.075) ** (radius < 0.075 ? 1.05 : 1.3) * (impact / 5) ** 1.2, 14, 6000);
}

export function stoneSplash(e: Entry): { burst: SprayBurst; impulse: Impulse; impact: number; white: number } {
  const { position: p, velocity: v, radius: r } = e;
  const impact = Math.hypot(v.y, 0.5 * Math.hypot(v.x, v.z));
  const speed = 0.62 * impact + 0.25;
  const tilt = { x: 0.32 * v.x, y: speed, z: 0.32 * v.z };
  const length = Math.hypot(tilt.x, tilt.y, tilt.z);
  const feed = clamp(e.depth / (0.8 * r), 0, 1);
  const white = clamp((r / 0.12) * (impact / 5) * feed, 0, 1);
  return {
    impact, white,
    burst: {
      kind: 'splash', position: { ...p }, direction: { x: tilt.x / length, y: tilt.y / length, z: tilt.z / length },
      speed, spread: 0.5, radius: r, count: Math.round(crownDrops(r, speed)), size: 0.0021 * Math.sqrt(r / 0.075),
    },
    // One outward push. Water flows back under gravity. Digging and refilling a
    // crater here as well would change the volume and launch fresh waves behind it.
    impulse: {
      x: p.x, z: p.z, radius: Math.max(1.35 * r, 0.085), radial: clamp(0.11 * impact, 0.06, 0.65),
      pushX: 0.12 * v.x, pushZ: 0.12 * v.z, foam: 0.34 * white,
    },
  };
}
