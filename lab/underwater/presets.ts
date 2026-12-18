/** Camera positions; angles in degrees, yaw 0 = out to sea, 90 = along the shore to the right. */
export interface Pose { x: number; y: number; z: number; yaw: number; pitch: number; roll?: number; fov?: number }

export const PRESETS: Record<string, Pose> = {
  /** Half a metre above the sand, looking along it. */
  diver: { x: 0.2, y: -1.36, z: -20.2, yaw: -10, pitch: -8 },
  /** Towards the refracted sun of the default light. */
  up: { x: 0, y: -2.1, z: -24.5, yaw: -55, pitch: 47 },
  /** Straight at the surface, window and mirror in one picture. */
  window: { x: 0, y: -2.1, z: -24.5, yaw: 25, pitch: 38, fov: 75 },
  /** The same spot towards the light, where motes and shafts show. */
  motes: { x: 0.6, y: -1.15, z: -20.4, yaw: -50, pitch: 14 },
  split: { x: 0.4, y: 0, z: -20.2, yaw: -6, pitch: -3 },
  surfacing: { x: 0.4, y: -0.6, z: -20.2, yaw: -24, pitch: 5 },
  shore: { x: 2.2, y: -1.2, z: -18.5, yaw: 160, pitch: 2 },
};

const ease = (a: number, b: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/** Camera moves over time. `level` is the water level at the eye, so that the swimmer floats on the waves. */
export const SEQUENCES: Record<string, (t: number, level: number) => Pose> = {
  /** Comes up from 60 cm below, breaks the surface at about 0.55 s and treads water. */
  surfacing: (t, level) => ({ ...PRESETS.surfacing, y: level - 0.62 + 0.92 * ease(0, 0.9, t) - 0.05 * ease(1.1, 1.9, t), pitch: 12 - 8 * ease(0.3, 1.3, t) }),
  /** The same with the sun at the side. */
  surfacingAside: (t, level) => ({ ...SEQUENCES.surfacing(t, level), yaw: 55 }),
  /** Dives in from above: under water from about 0.4 s on, then levels out near the bed. */
  dive: (t, level) => ({ ...PRESETS.surfacing, x: 0.4 - 0.5 * ease(0, 2, t), z: -20.2 - 0.8 * ease(0, 2, t), y: level + 0.55 - 1.6 * ease(0, 1.3, t), pitch: -6 - 18 * ease(0, 0.6, t) + 20 * ease(0.8, 1.8, t), yaw: -20 }),
};
