/** Runs the kinematic swash of fields.wgsl: density, depth, flow and both drift phases. */
import { UniformStruct } from '../../src/gpu/struct.ts';
import { Kernel } from '../../src/gpu/kernel.ts';
import { PingPong, makeTexture } from '../../src/gpu/textures.ts';
import { FOAM_WGSL } from '../../src/render/foam/foamTextures.ts';
import source from './fields.wgsl?raw';

/** Declarations that the scene shader shares with the simulation (everything above the bindings). */
export const FIELDS_WGSL = source.slice(0, source.indexOf('struct Step'));

/** Seconds between two resets of the same drift phase, as in the solver. */
export const DRIFT_PERIOD = 2.4;
const DT = 1 / 60;
const STEP = { time: 'f32', dt: 'f32', size: 'f32', resets: 'u32', clear: 'f32', careful: 'f32' } as const;

export class Fields {
  readonly foam: PingPong;
  readonly drift: PingPong;
  /** Depth and velocity (x, yz). */
  readonly water: GPUTexture;
  time = 0;
  /** Dry cells ahead of the moving edge take over its drift (foam_drift_beside). */
  careful = true;
  private frame = 0;
  private readonly measure: Kernel;
  private readonly kernel: Kernel;
  private readonly S: UniformStruct<typeof STEP>;
  private readonly linear: GPUSampler;

  constructor(private readonly device: GPUDevice, readonly size = 384) {
    this.foam = new PingPong(device, { label: 'lab.foam', width: size, format: 'rgba16float' });
    this.drift = new PingPong(device, { label: 'lab.drift', width: size, format: 'rgba32float' });
    this.water = makeTexture(device, { label: 'lab.water', width: size, format: 'rgba32float' });
    this.S = new UniformStruct(device, 'Step', STEP);
    this.measure = new Kernel(device, { label: 'lab.measure', code: FOAM_WGSL + source, entry: 'measure' });
    this.kernel = new Kernel(device, { label: 'lab.fields', code: FOAM_WGSL + source, entry: 'advance' });
    this.linear = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.reset();
  }

  get weightB(): number {
    const f = (this.time / DRIFT_PERIOD) % 1;
    return Math.abs(1 - 2 * f);
  }

  reset(): void {
    this.time = 0;
    this.frame = 0;
    this.step(true);
  }

  advance(seconds: number): void {
    for (let n = Math.round(seconds / DT); n > 0; n--) this.step(false);
  }

  private step(clear: boolean): void {
    const half = Math.round(DRIFT_PERIOD / 2 / DT);
    if (!clear) { this.frame++; this.time = this.frame * DT; }
    const n = this.frame % (2 * half);
    this.S.set({ time: this.time, dt: DT, size: this.size, resets: n === 0 ? 1 : n === half ? 2 : 0, clear: clear ? 1 : 0, careful: this.careful ? 1 : 0 }).flush();
    const enc = this.device.createCommandEncoder();
    const pass = enc.beginComputePass();
    this.measure.dispatch(pass, this.measure.group({ S: this.S, waterOut: this.water }), this.size, this.size);
    this.kernel.dispatch(pass, this.kernel.group({
      S: this.S, foamIn: this.foam.read, driftIn: this.drift.read, foamOut: this.foam.write, driftOut: this.drift.write, water: this.water, linear: this.linear,
    }), this.size, this.size);
    pass.end();
    this.device.queue.submit([enc.finish()]);
    this.foam.swap();
    this.drift.swap();
  }
}
