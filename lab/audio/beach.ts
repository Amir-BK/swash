/**
 * A beach without any simulation: irregular wave sets run up a straight shore
 * (waterline z = 0, sea towards -Z) and are reduced to the same eight sectors, in
 * the same units, that src/sim/SurfSense.ts reads back from the GPU, including a
 * few frames of latency and jitter.
 */
import type { AudioEvent, AudioFrame, SurfSector, Vec3 } from '../../src/app/contracts.ts';
import { Random } from '../../src/audio/dsp/random.ts';

const STRIPS = 36;
const SPACING = 2;
const EAR = 1.7;

interface Wave { time: number; height: number; skew: number; phase: number; phase2: number }

export class SyntheticBeach {
  readonly seaState: number;
  private readonly rng: Random;
  private readonly waves: Wave[] = [];
  private horizon = -12;

  constructor(seed: number, seaState = 0.42) {
    this.rng = new Random(seed);
    this.seaState = seaState;
  }

  private extend(time: number): void {
    const { rng } = this;
    while (this.horizon < time + 4) {
      // Mean interval 7 s with a spread of 1.9 s, peak heights scatter by 4.3 dB, as on a real beach.
      this.horizon += Math.max(2.6, 7 + 1.9 * rng.normal());
      this.waves.push({
        time: this.horizon,
        height: Math.min(1.55, Math.max(0.2, Math.exp(0.5 * rng.normal() - 0.3))) * (0.65 + 0.8 * this.seaState),
        skew: 0.045 * rng.normal(),
        phase: rng.range(0, 6.3),
        phase2: rng.range(0, 6.3),
      });
    }
    while (this.waves.length && this.waves[0].time < time - 30) this.waves.shift();
  }

  /** Features as seen from `ear` at `time`. */
  sectors(time: number, ear: Vec3): SurfSector[] {
    this.extend(time);
    const breaking = new Float64Array(8), swash = new Float64Array(8), foam = new Float64Array(8), distance = new Float64Array(8);
    const add = (x: number, z: number, b: number, s: number, f: number): void => {
      const dx = x - ear.x, dz = z - ear.z;
      const r2 = dx * dx + dz * dz;
      let a = (Math.atan2(dz, dx) / (Math.PI / 4) + 16) % 8;
      const i = Math.floor(a) % 8;
      a -= Math.floor(a);
      // The weights of surfsense.wgsl.
      b /= 1 + r2 / 20;
      s /= 1 + r2 / 12;
      f /= 1 + r2 / 8;
      for (let j = 0; j < 2; j++) {
        const k = (i + j) % 8;
        const share = j ? a : 1 - a;
        breaking[k] += b * share;
        swash[k] += s * share;
        foam[k] += f * share;
        distance[k] += b * share * Math.sqrt(r2);
      }
    };
    for (const wave of this.waves) {
      for (let j = 0; j < STRIPS; j++) {
        const x = (j - (STRIPS - 1) / 2) * SPACING;
        const start = wave.time + wave.skew * x + 0.45 * Math.sin(x * 0.13 + wave.phase) + 0.25 * Math.sin(x * 0.31 + wave.phase2);
        const h = wave.height * (0.8 + 0.28 * Math.sin(x * 0.09 + wave.phase2) + 0.14 * Math.sin(x * 0.43 + wave.phase));
        const t = time - start;
        if (t < 0 || h < 0.05) continue;
        const breakAt = -(2.5 + 6.5 * h);
        const speed = 2 + 1.1 * Math.sqrt(h);
        const arrive = -breakAt / speed;
        const rise = 1 - Math.exp(-t / 0.55);
        const bore = h * h * rise * (0.3 + 0.7 * Math.exp(-t / 1.9)) * (t < arrive ? 1 : Math.exp(-(t - arrive) / 0.5));
        const z = Math.min(0, breakAt + speed * t);
        const foamy = Math.min(1, h * 1.2) * rise * Math.exp(-Math.max(0, t - arrive) / 3);
        add(x, z, 9.5 * bore, 0, 0.7 * foamy);
        add(x, z - 1.5, 2.5 * bore, 0, 0.7 * foamy);
        // Run-up and backwash as a ballistic parabola.
        const u = (t - arrive) / (2.6 + 2.8 * h);
        if (u > 0 && u < 1) {
          const reach = 4.2 * h;
          add(x, 4 * reach * u * (1 - u), 0, 1.7 * Math.min(1.2, h * 1.3) * (1 - 2 * u) ** 2 * (u < 0.5 ? 1 : 0.8), 0.7 * foamy);
        }
      }
    }
    // Small breakers that never rest: around rocks, over the bar and along the far side of the island.
    for (let j = 0; j < STRIPS; j++) {
      const x = (j - (STRIPS - 1) / 2) * SPACING;
      const b = (0.15 + 0.65 * this.seaState) * (1 + 0.35 * Math.sin(time * 0.23 + j * 1.7) + 0.2 * Math.sin(time * 0.71 + j * 2.9));
      add(x, -9, 1.3 * b, 0, 0.6);
      add(0.8 * x, 30, 0.7 * b, 0.08, 0.25);
      add(x, -1.2, 0, 0.1, 0.5);
    }
    return Array.from({ length: 8 }, (_, i) => ({
      breaking: breaking[i], swash: swash[i], foam: foam[i], distance: breaking[i] > 1e-3 ? distance[i] / breaking[i] : 10,
    }));
  }
}

export interface Timeline { seconds: number; frames: { time: number; frame: AudioFrame }[]; events: { time: number; event: AudioEvent }[] }

interface Shot { position: Vec3; yaw: number; pitch?: number; submersion?: number; shore?: number }

export interface SceneOptions { seed?: number; seaState?: number; wind?: number; calm?: boolean }

type Script = (time: number) => Shot;

/** Runs a camera script against the beach at 60 Hz. `yaw` in degrees, 0 = looking out to sea, positive to the right. */
export function record(seconds: number, script: Script, events: Timeline['events'] = [], options: SceneOptions = {}): Timeline {
  const { seed = 1, seaState = 0.42, wind = 3, calm = false } = options;
  const beach = new SyntheticBeach(seed, seaState);
  const rng = new Random(seed ^ 0x5bd1);
  const frames: Timeline['frames'] = [];
  const silent = (): SurfSector[] => Array.from({ length: 8 }, () => ({ breaking: 0, swash: 0, foam: 0, distance: 30 }));
  let sectors = silent();
  for (let k = 0; k <= seconds * 60; k++) {
    const time = k / 60;
    const shot = script(time);
    // Readbacks are two or three frames old and now and then one is missing.
    if (!calm && rng.next() > 0.08) sectors = beach.sectors(time - (rng.next() < 0.5 ? 2 : 3) / 60, shot.position);
    const yaw = ((shot.yaw - 90) * Math.PI) / 180;
    const pitch = ((shot.pitch ?? -8) * Math.PI) / 180;
    frames.push({
      time: Math.max(0, time + 0.003 * rng.bipolar()),
      frame: {
        dt: 1 / 60,
        position: { ...shot.position },
        forward: { x: Math.cos(yaw) * Math.cos(pitch), y: Math.sin(pitch), z: Math.sin(yaw) * Math.cos(pitch) },
        submersion: shot.submersion ?? 0,
        sectors, seaState: calm ? 0 : seaState, wind,
        // Positive on land, negative out on the water.
        shoreDistance: shot.shore ?? shot.position.z,
      },
    });
  }
  return { seconds, frames, events };
}

const stand = (z: number, y = EAR): Shot => ({ position: { x: 0, y, z }, yaw: 0 });

/** Kinds, sizes and moistures of the showcase. Every entry plays at the distance and energy it has in a game. */
export const SHOWCASE: { name: string; at: Vec3; event: Omit<AudioEvent, 'position'> }[] = [
  { name: 'pebble into water', at: { x: 0.8, y: 0, z: -2.4 }, event: { kind: 'rock-water', energy: 0.25, size: 0.06 } },
  { name: 'stone into water', at: { x: -0.6, y: 0, z: -2.6 }, event: { kind: 'splash', energy: 0.57, size: 0.12 } },
  { name: 'boulder into water', at: { x: 0.6, y: 0, z: -2.8 }, event: { kind: 'splash', energy: 0.8, size: 0.32 } },
  { name: 'hand into water', at: { x: 0.3, y: 0, z: -1.2 }, event: { kind: 'splash', energy: 0.32, size: 0.12 } },
  { name: 'stone on dry sand', at: { x: 0.5, y: 0, z: -2 }, event: { kind: 'rock-sand', energy: 0.76, size: 0.2, wetness: 0.05 } },
  { name: 'stone on damp sand', at: { x: -0.5, y: 0, z: -2 }, event: { kind: 'rock-sand', energy: 0.76, size: 0.2, wetness: 0.6 } },
  { name: 'stone on soaked sand', at: { x: 0.5, y: 0, z: -2 }, event: { kind: 'rock-sand', energy: 0.76, size: 0.2, wetness: 0.98 } },
  { name: 'pebble on sand', at: { x: -0.5, y: 0, z: -1.6 }, event: { kind: 'rock-sand', energy: 0.45, size: 0.06, wetness: 0.2 } },
  { name: 'pebbles clack', at: { x: 0.4, y: 0.2, z: -1.6 }, event: { kind: 'rock-rock', energy: 0.4, size: 0.06 } },
  { name: 'boulders knock', at: { x: -0.8, y: 0.3, z: -2.2 }, event: { kind: 'rock-rock', energy: 0.75, size: 0.4 } },
  { name: 'step on dry sand', at: { x: 0.12, y: 0, z: -0.2 }, event: { kind: 'step-dry', energy: 0.3, size: 0.27, wetness: 0.1 } },
  { name: 'step on wet sand', at: { x: -0.12, y: 0, z: -0.2 }, event: { kind: 'step-wet', energy: 0.3, size: 0.27, wetness: 0.8 } },
  { name: 'step in the shallows', at: { x: 0.12, y: 0, z: -0.2 }, event: { kind: 'step-water', energy: 0.3, size: 0.27, wetness: 1 } },
  { name: 'wading', at: { x: 0, y: 0.5, z: -0.3 }, event: { kind: 'wade', energy: 0.34, size: 0.3, wetness: 1 } },
  { name: 'digging dry', at: { x: 0.2, y: 0, z: -1.1 }, event: { kind: 'dig', energy: 0.5, size: 0.4, wetness: 0.1 } },
  { name: 'digging wet', at: { x: 0.2, y: 0, z: -1.1 }, event: { kind: 'dig', energy: 0.5, size: 0.4, wetness: 0.9 } },
  { name: 'hand on sand', at: { x: 0.2, y: 0, z: -0.8 }, event: { kind: 'dig', energy: 0.12, size: 0.08, wetness: 0.2 } },
  { name: 'pouring dry', at: { x: -0.2, y: 0, z: -1.1 }, event: { kind: 'pour', energy: 0.5, size: 0.4, wetness: 0.1 } },
  { name: 'pouring wet', at: { x: -0.2, y: 0, z: -1.1 }, event: { kind: 'pour', energy: 0.5, size: 0.4, wetness: 0.9 } },
  { name: 'going under', at: { x: 0, y: 1.7, z: 0 }, event: { kind: 'dive', energy: 0.5 } },
  { name: 'coming up', at: { x: 0, y: 1.7, z: 0 }, event: { kind: 'surface', energy: 0.5 } },
  { name: 'ball on sand', at: { x: 0.5, y: 0.2, z: -1.8 }, event: { kind: 'ball', energy: 0.5, size: 0.4, wetness: 0.1 } },
  { name: 'ball on water', at: { x: 0.5, y: 0.2, z: -1.8 }, event: { kind: 'ball', energy: 0.45, size: 0.4, wetness: 1 } },
  { name: 'pat on damp sand', at: { x: 0.2, y: 0, z: -0.8 }, event: { kind: 'pat', energy: 0.45, size: 0.1, wetness: 0.5 } },
  { name: 'pat on dry sand', at: { x: 0.2, y: 0, z: -0.8 }, event: { kind: 'pat', energy: 0.45, size: 0.1, wetness: 0.02 } },
  { name: 'sand trickling', at: { x: 0.25, y: 0, z: -0.7 }, event: { kind: 'trickle', energy: 0.6, size: 0.8, wetness: 0.02 } },
];
export const SHOWCASE_SPACING = 2.5;

function walk(seconds: number, kind: AudioEvent['kind'], path: Script, energy = 0.45, interval = 0.56, wetness?: number): Timeline['events'] {
  const events: Timeline['events'] = [];
  const rng = new Random(99);
  let side = 1;
  for (let t = 0.4; t < seconds; t += interval * rng.vary(0.06)) {
    const p = path(t).position;
    events.push({ time: t, event: { kind, energy: energy * rng.vary(0.2), wetness, position: { x: p.x + 0.11 * side, y: p.y - EAR, z: p.z } } });
    side = -side;
  }
  return events;
}

/** Dives at 4 s, swims, surfaces at 14 s, dips once more. */
const diveScript: Script = (t) => {
  const under = t > 4 && t < 14 ? 1 : t > 17 && t < 18.2 ? 1 : 0;
  const edge = (at: number, dir: 1 | -1): number => Math.min(1, Math.max(0, 0.5 + (dir * (t - at)) / 0.16));
  const s = t < 9 ? edge(4, 1) : t < 15.5 ? edge(14, -1) : t < 17.6 ? edge(17, 1) : edge(18.2, -1);
  const z = -6 - 0.8 * Math.max(0, Math.min(t, 12) - 4.5);
  return { position: { x: 0, y: under ? -0.6 : 0.15, z }, yaw: 0, submersion: s };
};

export const SCENES = {
  /** Standing where the water just reaches the feet, looking around a little. */
  waterline: (seconds = 120, o: SceneOptions = {}) => record(seconds, (t) => ({ ...stand(1.4), yaw: 22 * Math.sin(t * 0.21) }), [], { wind: 2.5, ...o }),
  /** On top of the dune, about as far from the water as the island allows. */
  dune: (seconds = 90, o: SceneOptions = {}) => record(seconds, (t) => ({ ...stand(10.5, EAR + 1.3), yaw: 25 * Math.sin(t * 0.17) }), [], { wind: 3, ...o }),
  /** Thirty metres above the beach, looking down. */
  flight: (seconds = 40, o: SceneOptions = {}) => record(seconds, (t) => ({ position: { x: 0.4 * t, y: 1.7 + 30 * Math.min(1, t / 10), z: 2 }, yaw: 60, pitch: -50 }), [], { wind: 4.5, ...o }),
  underwater: (seconds = 60, o: SceneOptions = {}) => record(seconds, (t) => {
    // Ten seconds of rest, ten seconds of swimming.
    const swim = (t % 20) < 10 ? 0 : 1;
    const gone = Math.floor(t / 20) * 10 + Math.max(0, (t % 20) - 10);
    return { position: { x: 0.1 * swim, y: -1.1, z: -8 - 0.9 * (gone % 12) }, yaw: 10 * Math.sin(t * 0.3), submersion: 1 };
  }, [], o),
  dive: (seconds = 24, o: SceneOptions = {}) => record(seconds, diveScript, [
    { time: 4, event: { kind: 'dive', energy: 0.7, position: { x: 0, y: 0, z: -6.2 } } },
    { time: 14, event: { kind: 'surface', energy: 0.7, position: { x: 0, y: 0, z: -12.2 } } },
    { time: 17, event: { kind: 'dive', energy: 0.4, position: { x: 0, y: 0, z: -12.2 } } },
    { time: 18.2, event: { kind: 'surface', energy: 0.4, position: { x: 0, y: 0, z: -12.2 } } },
  ], o),
  /** Swimming out at 1.2 m/s: eight seconds with the head above water, eight below, and so on. Going under is left to the engine. */
  swim: (seconds = 32, o: SceneOptions = {}) => {
    const path: Script = (t) => {
      const phase = t % 16;
      const s = Math.min(1, Math.max(0, phase < 12 ? (phase - 8) / 0.15 : (15.9 - phase) / 0.1));
      return { position: { x: 0, y: 0.2 - 0.9 * s, z: -5 - 1.2 * Math.abs(((t + 8) % 16) - 8) }, yaw: 0, submersion: s };
    };
    const strokes: Timeline['events'] = [];
    let side = 1;
    // The rate and energy that src/app/controls/Steps.ts uses at this speed.
    for (let t = 0.6; t < seconds; t += 1 / (0.55 + 0.3 * 1.2)) {
      const { position, submersion } = path(t);
      side = -side;
      if (!submersion) strokes.push({ time: t, event: { kind: 'wade', energy: 0.35, size: 0.3, wetness: 1, position: { x: position.x + 0.35 * side, y: 0, z: position.z - 0.45 } } });
    }
    return record(seconds, path, strokes, o);
  },
  /** Two full turns on the spot, then one fast one. */
  turn: (seconds = 40, o: SceneOptions = {}) => record(seconds, (t) => ({ ...stand(1.4), yaw: t < 32 ? (t / 16) * 360 : ((t - 32) / 0.6) * 360 }), [], { wind: 3, ...o }),
  /** All events one after the other with the surf switched off. */
  showcase: (seconds = SHOWCASE.length * SHOWCASE_SPACING + 1, o: SceneOptions = {}) => record(seconds, () => stand(0),
    SHOWCASE.map((s, i) => ({ time: 0.5 + i * SHOWCASE_SPACING, event: { ...s.event, position: s.at } })), { calm: true, wind: 0, ...o }),
  /** Walking up the dune, along the wet edge and through shallow water. */
  walk: (seconds = 30, o: SceneOptions = {}) => {
    const path: Script = (t) => ({ position: { x: 1.3 * (t % 10), y: EAR, z: t < 10 ? 14 : t < 20 ? 1.5 : -0.6 }, yaw: 90 });
    return record(seconds, path, [
      ...walk(10, 'step-dry', path),
      ...walk(10, 'step-wet', (t) => path(t + 10), 0.45, 0.56, 0.8).map((e) => ({ ...e, time: e.time + 10 })),
      ...walk(10, 'step-water', (t) => path(t + 20), 0.5).map((e) => ({ ...e, time: e.time + 20 })),
    ], o);
  },
} satisfies Record<string, (seconds?: number, options?: SceneOptions) => Timeline>;
export type SceneName = keyof typeof SCENES;
