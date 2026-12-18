/**
 * Wire format between the main thread and the audio worklet. Frames and events
 * travel as small Float32Arrays, so nothing has to be parsed on the audio thread.
 */
import type { AudioEvent, AudioEventKind, AudioFrame } from '../app/contracts.ts';

export const PROCESSOR_NAME = 'swash-synth';

export const SECTOR_COUNT = 8;
export const SECTOR_STRIDE = 4;

/** Offsets into a packed AudioFrame. Sector i starts at `sectors + i * SECTOR_STRIDE`. */
export const FRAME = {
  x: 0, y: 1, z: 2,
  forwardX: 3, forwardY: 4, forwardZ: 5,
  submersion: 6, seaState: 7, wind: 8, shoreDistance: 9, dt: 10,
  daylight: 11, fauna: 12, fireX: 13, fireY: 14, fireZ: 15, fire: 16,
  rain: 17,
  sectors: 20,
} as const;
export const FRAME_SIZE = FRAME.sectors + SECTOR_COUNT * SECTOR_STRIDE;

/** Offsets into a packed AudioEvent. */
export const EVENT = { kind: 0, x: 1, y: 2, z: 3, energy: 4, size: 5, wetness: 6 } as const;
export const EVENT_SIZE = 8;

/** What the synth can play: the events of contracts.ts, and the toy pail set down, which contracts.ts does not list yet. */
export type SoundKind = AudioEventKind;

/** Index into this list is the event id on the wire. */
export const EVENT_KINDS = [
  'rock-sand', 'rock-rock', 'rock-water', 'splash', 'wade',
  'step-dry', 'step-wet', 'step-water', 'dig', 'pour', 'dive', 'surface', 'ball',
  'scoop', 'gush', 'slosh', 'sand-ball', 'pail', 'pat', 'trickle', 'thunder',
] as const satisfies readonly SoundKind[];

/** Linear gains per layer, 1 = calibrated to the targets. */
export interface AudioMix {
  /** Breaking waves and sheet flow. */
  surf: number;
  /** Popping foam, bubbles and trickling backwash. */
  foam: number;
  /** Distant surf all around. */
  bed: number;
  wind: number;
  /** Everything that only exists under water. */
  underwater: number;
  /** Steps, stones, splashes. */
  events: number;
}

export const MIX_KEYS = ['surf', 'foam', 'bed', 'wind', 'underwater', 'events'] as const satisfies readonly (keyof AudioMix)[];
export const DEFAULT_MIX: Readonly<AudioMix> = { surf: 1, foam: 1, bed: 1, wind: 1, underwater: 1, events: 1 };

/** A recorded timeline for offline rendering: packed frames and events with their times in seconds. */
export interface AudioScore {
  frameTimes: Float64Array;
  frames: Float32Array;
  eventTimes: Float64Array;
  events: Float32Array;
}

/** Frames and events are told apart by their length, everything else is an object. */
export type WorkletMessage = Float32Array | { mix: Partial<AudioMix> } | { meter: boolean };

export interface SynthOptions {
  seed?: number;
  mix?: Partial<AudioMix>;
  /** Played back from time zero instead of live messages. */
  score?: AudioScore;
}

/** Sent back by the worklet about ten times a second while metering is on. */
export interface AudioMeter {
  /** RMS of the left and right channel since the last report, linear. */
  left: number;
  right: number;
  peak: number;
  /** Lowest limiter gain since the last report, 1 = idle. */
  limiter: number;
  /** Sounding bubbles and event layers. */
  rings: number;
  bursts: number;
}

const finite = (value: number | undefined, fallback: number, lo: number, hi: number): number => {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return value < lo ? lo : value > hi ? hi : value;
};

/** Write a frame into `out` (FRAME_SIZE floats). Bad values from a GPU readback never reach the synth. */
export function packFrame(frame: AudioFrame, out: Float32Array): void {
  const { position: p, forward: f } = frame;
  out[FRAME.x] = finite(p.x, 0, -1e4, 1e4);
  out[FRAME.y] = finite(p.y, 1.7, -1e4, 1e4);
  out[FRAME.z] = finite(p.z, 0, -1e4, 1e4);
  out[FRAME.forwardX] = finite(f.x, 0, -1, 1);
  out[FRAME.forwardY] = finite(f.y, 0, -1, 1);
  out[FRAME.forwardZ] = finite(f.z, -1, -1, 1);
  out[FRAME.submersion] = finite(frame.submersion, 0, 0, 1);
  out[FRAME.seaState] = finite(frame.seaState, 0.4, 0, 1.5);
  out[FRAME.wind] = finite(frame.wind, 3, 0, 40);
  // Signed values are welcome: negative means out over the water.
  out[FRAME.shoreDistance] = finite(frame.shoreDistance, 10, -1e3, 1e3);
  out[FRAME.dt] = finite(frame.dt, 1 / 60, 0, 1);
  out[FRAME.daylight] = finite(frame.daylight, 1, 0, 1);
  out[FRAME.fauna] = finite(frame.fauna, 0, 0, 1);
  out[FRAME.fireX] = finite(frame.fire?.x, 0, -1e4, 1e4);
  out[FRAME.fireY] = finite(frame.fire?.y, 0, -1e4, 1e4);
  out[FRAME.fireZ] = finite(frame.fire?.z, 0, -1e4, 1e4);
  out[FRAME.fire] = finite(frame.fire?.strength, 0, 0, 1);
  out[FRAME.rain] = finite(frame.rain, 0, 0, 1);
  for (let i = 0; i < SECTOR_COUNT; i++) {
    const s = frame.sectors[i];
    const at = FRAME.sectors + i * SECTOR_STRIDE;
    out[at] = finite(s?.breaking, 0, 0, 4);
    out[at + 1] = finite(s?.swash, 0, 0, 4);
    out[at + 2] = finite(s?.foam, 0, 0, 4);
    out[at + 3] = finite(s?.distance, 20, 0.3, 500);
  }
}

/** Typical object size in metres per kind, used when the event carries none. */
const DEFAULT_SIZE: Record<SoundKind, number> = {
  'rock-sand': 0.2, 'rock-rock': 0.15, 'rock-water': 0.15, 'splash': 0.15, 'wade': 0.3,
  'step-dry': 0.28, 'step-wet': 0.28, 'step-water': 0.28, 'dig': 0.2, 'pour': 0.2, 'dive': 0.5, 'surface': 0.4, 'ball': 0.4,
  'scoop': 0.2, 'gush': 0.05, 'slosh': 0.2,
  'sand-ball': 0.15, 'pail': 0.24, 'pat': 0.1, 'trickle': 0.02, 'thunder': 1,
};
const DEFAULT_WETNESS: Partial<Record<SoundKind, number>> = { 'step-wet': 0.8, 'step-water': 1, 'rock-water': 1, 'splash': 1, 'wade': 1, 'dive': 1, 'surface': 1, 'scoop': 1, 'slosh': 1 };

/** Returns false for unknown kinds, which are then dropped. */
export function packEvent(event: AudioEvent, out: Float32Array): boolean {
  const kind = EVENT_KINDS.indexOf(event.kind);
  if (kind < 0) return false;
  out[EVENT.kind] = kind;
  out[EVENT.x] = finite(event.position.x, 0, -1e4, 1e4);
  out[EVENT.y] = finite(event.position.y, 0, -1e4, 1e4);
  out[EVENT.z] = finite(event.position.z, 0, -1e4, 1e4);
  out[EVENT.energy] = finite(event.energy, 0.5, 0, 1);
  out[EVENT.size] = finite(event.size, DEFAULT_SIZE[event.kind], 0.005, event.kind === 'thunder' ? 4000 : 3);
  out[EVENT.wetness] = finite(event.wetness, DEFAULT_WETNESS[event.kind] ?? 0, 0, 1);
  return true;
}
