/**
 * Glue between the game and the AudioEngine: turns what one frame of the app knows
 * into an AudioFrame. The distance to the waterline comes from the island baked into
 * the sand (`world.sand.origin`), so the app needs no terrain on the CPU. Whoever
 * knows better, such as the controls for submersion, passes its own values.
 */
import { DOMAIN, type AudioFrame, type SurfSector, type Vec3 } from '../app/contracts.ts';
import type { AudioEngine } from './engine.ts';

/** Cells per side of the kept copy, 0.28 m over the domain: finer than the ears need. */
const SIZE = 256;
/** The shoreline table: mean height per quarter metre of distance, from far out to the dunes. */
const BIN = 0.25;
const NEAREST = -48;
const FURTHEST = 12;
/** Ears this far below the calm sea count as fully under when nobody says better. */
const UNDER = 0.25;
/** What the engine assumes while nothing is known, a few steps up the beach. */
const UNKNOWN_SHORE = 10;

/** Signed distance to the waterline, read from the rg32float origin texture of the sand. */
export class ShoreMap {
  private readonly distance = new Float32Array(SIZE * SIZE);
  private readonly profile: Float64Array;
  private readonly zero: number;
  private level = 0;
  private shift = 0;

  /**
   * @param origin texels of `world.sand.origin` as `downloadFloats(device, origin, 2)` returns them,
   *   row by row: undisturbed sand height in metres, then distance to the mean shoreline, positive inland
   * @param width texels per side of that texture
   */
  constructor(origin: Float32Array, width: number) {
    if (!(width > 0) || origin.length < width * width * 2) throw new Error(`ShoreMap: expected ${width} x ${width} texels of two floats`);
    const bins = Math.round((FURTHEST - NEAREST) / BIN);
    const sum = new Float64Array(bins);
    const count = new Float64Array(bins);
    for (let j = 0; j < SIZE; j++) {
      const y0 = Math.floor((j * width) / SIZE);
      const y1 = Math.max(y0 + 1, Math.floor(((j + 1) * width) / SIZE));
      for (let i = 0; i < SIZE; i++) {
        const x0 = Math.floor((i * width) / SIZE);
        const x1 = Math.max(x0 + 1, Math.floor(((i + 1) * width) / SIZE));
        let h = 0, d = 0, n = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const k = (y * width + x) * 2;
            h += origin[k];
            d += origin[k + 1];
            n++;
          }
        }
        h /= n;
        d /= n;
        this.distance[j * SIZE + i] = d;
        const b = Math.floor((d - NEAREST) / BIN);
        if (b >= 0 && b < bins && Number.isFinite(h)) { sum[b] += h; count[b]++; }
      }
    }
    this.profile = sum.map((s, b) => (count[b] ? s / count[b] : Number.NaN));
    this.zero = this.crossing(0);
  }

  /** Metres from (x, z) to the waterline of a calm sea at `level`: positive inland, negative over water. */
  at(x: number, z: number, level = 0): number {
    const fx = Math.min(SIZE - 1.001, Math.max(0, (x / DOMAIN + 0.5) * SIZE - 0.5));
    const fz = Math.min(SIZE - 1.001, Math.max(0, (z / DOMAIN + 0.5) * SIZE - 0.5));
    const i = Math.floor(fx), j = Math.floor(fz);
    const u = fx - i, v = fz - j;
    const a = j * SIZE + i;
    const D = this.distance;
    const d = (D[a] * (1 - u) + D[a + 1] * u) * (1 - v) + (D[a + SIZE] * (1 - u) + D[a + SIZE + 1] * u) * v;
    if (level !== this.level) {
      this.level = level;
      // A higher sea moves the waterline up the beach; the baked distance is for the calm sea at 0.
      this.shift = level === 0 ? 0 : this.crossing(level) - this.zero;
    }
    return d - this.shift;
  }

  /** Distance at which the mean profile passes `level`, the crossing closest to the mean shoreline. */
  private crossing(level: number): number {
    const p = this.profile;
    let best = 0;
    let nearest = Infinity;
    for (let b = 0; b + 1 < p.length; b++) {
      const lo = p[b] - level, hi = p[b + 1] - level;
      if (!(lo <= 0 && hi > 0) && !(lo >= 0 && hi < 0)) continue;
      const d = NEAREST + (b + 0.5 + lo / (lo - hi)) * BIN;
      if (Math.abs(d) < nearest) { nearest = Math.abs(d); best = d; }
    }
    return best;
  }
}

/** What the game knows in one frame. Vectors are read at once and never kept. */
export interface Hearing {
  /** Seconds since the last frame. */
  dt: number;
  /** Ear position in metres, the camera. */
  position: Vec3;
  /** Unit view direction. */
  forward: Vec3;
  /** `SurfSense.sectors`, the latest readback. */
  sectors: readonly SurfSector[];
  /** Swell height setting in metres; the surf was calibrated with sea state = swell height. */
  swellHeight: number;
  /** Wind setting, m/s. */
  wind: number;
  /** Rain intensity 0..1. */
  rain?: number;
  /** Height of the calm sea, the tide setting (`world.water.seaLevel`). */
  seaLevel: number;
  /** 0 above water .. 1 ears under, from the controls when they exist; otherwise from the eye height. */
  submersion?: number;
  /** Signed metres to the waterline, positive inland, if the caller knows better than the shore map. */
  shoreDistance?: number;
  /** While true the sound fades out and the audio thread sleeps. */
  paused?: boolean;
  /** Hour and life of the place: daylight 0..1, its animals 0..1 and a campfire, see AudioFrame. */
  daylight?: number;
  fauna?: number;
  fire?: Vec3 & { strength: number };
}

/** Feeds an AudioEngine once per rendered frame. */
export class AudioBridge {
  /** Set once the sand origin has been read back; until then the engine assumes a spot up the beach. */
  shore: ShoreMap | null = null;
  private readonly engine: AudioEngine;
  private readonly frame: AudioFrame;
  private paused = false;

  constructor(engine: AudioEngine) {
    this.engine = engine;
    this.frame = {
      dt: 0, position: { x: 0, y: 1.7, z: 0 }, forward: { x: 0, y: 0, z: -1 }, submersion: 0,
      sectors: [], seaState: 0.4, wind: 3, shoreDistance: UNKNOWN_SHORE,
    };
  }

  update(h: Hearing): void {
    const paused = h.paused === true;
    if (paused !== this.paused) {
      this.paused = paused;
      void (paused ? this.engine.suspend() : this.engine.resume());
    }
    if (paused) return;
    const f = this.frame;
    const { position: p, forward: d } = h;
    f.dt = h.dt;
    f.position.x = p.x; f.position.y = p.y; f.position.z = p.z;
    f.forward.x = d.x; f.forward.y = d.y; f.forward.z = d.z;
    f.sectors = h.sectors as SurfSector[];
    f.seaState = h.swellHeight;
    f.wind = h.wind;
    f.rain = h.rain;
    f.submersion = h.submersion ?? smooth((h.seaLevel - p.y) / UNDER);
    f.shoreDistance = h.shoreDistance ?? this.shore?.at(p.x, p.z, h.seaLevel) ?? UNKNOWN_SHORE;
    f.daylight = h.daylight;
    f.fauna = h.fauna;
    f.fire = h.fire;
    this.engine.update(f);
  }
}

function smooth(t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
}
