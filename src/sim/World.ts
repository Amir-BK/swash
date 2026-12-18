/** The simulated place: swell, water, sand and solid bodies, stepped in one encoder. `scene` gives its ground. */
import type { Quality } from '../app/quality.ts';
import type { Profiler } from '../gpu/profiler.ts';
import { LongWaves } from '../ocean/longwaves.ts';
import { WindWaves } from '../ocean/WindWaves.ts';
import { BodyPool } from '../render/BodyPool.ts';
import { BEACH, type Scene } from '../world/scenes/index.ts';
import { Sand } from './Sand.ts';
import { SolidMap } from './SolidMap.ts';
import { Water } from './Water.ts';

export class World {
  readonly swell: LongWaves;
  /** Short waves on top of the simulation; transformed once per drawn frame by the view. */
  readonly waves: WindWaves;
  readonly pool: BodyPool;
  readonly solids: SolidMap;
  readonly sand: Sand;
  readonly water: Water;
  /** Seconds over which the swell grows after a reset. */
  ramp = 6;

  constructor(readonly device: GPUDevice, quality: Quality, readonly scene: Scene = BEACH) {
    this.swell = new LongWaves(device);
    this.waves = new WindWaves(device, { size: quality.fft, cascades: 3 });
    this.pool = new BodyPool(device);
    this.solids = new SolidMap(device, quality.water, this.pool);
    this.sand = new Sand(device, quality.sand, undefined, scene);
    this.water = new Water(device, quality.water, this.swell, () => this.sand.height.read, this.solids.texture, this.sand.seepage, scene);
  }

  get time(): number { return this.water.time; }

  step(encoder: GPUCommandEncoder, dt: number, profiler?: Profiler): void {
    this.water.swellGain = Math.min(1, this.water.swellGain + dt / this.ramp);
    this.pool.flush();
    this.solids.encode(encoder, profiler);
    this.water.step(encoder, dt, profiler);
    // With the bodies the sand gets their prints, rims and tracks; without them solids only deflect the water.
    this.sand.step(encoder, dt, { water: this.water.textures, solids: this.solids.texture, bodies: this.pool }, profiler);
  }

  /** Runs the simulation without drawing, for start-up and tests. */
  advance(seconds: number, dt = 1 / 60): void {
    for (let left = seconds; left > 1e-6; left -= dt) {
      const enc = this.device.createCommandEncoder({ label: 'advance' });
      this.step(enc, Math.min(dt, left));
      this.device.queue.submit([enc.finish()]);
    }
  }
}
