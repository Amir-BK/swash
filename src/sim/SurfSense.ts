/** Reduces the surf to eight directions around the listener for the sound engine. */
import { DOMAIN, type SurfSector, type WaterTextures } from '../app/contracts.ts';
import { Kernel } from '../gpu/kernel.ts';
import { Readback } from '../gpu/readback.ts';
import { UniformStruct } from '../gpu/struct.ts';
import code from './surfsense.wgsl?raw';

const ONE = 1048576;
/** Energy that a knee-high breaker three metres away produces; maps to 1. */
const FULL = { breaking: 0.08, swash: 4, foam: 2.8 };

export class SurfSense {
  readonly sectors: SurfSector[] = Array.from({ length: 8 }, () => ({ breaking: 0, swash: 0, foam: 0, distance: 10 }));
  private readonly params: UniformStruct<any>;
  private readonly sum: GPUBuffer;
  private readonly readback: Readback;
  private readonly kClear: Kernel;
  private readonly kSense: Kernel;
  private seen: unknown;

  constructor(device: GPUDevice) {
    this.params = new UniformStruct(device, 'SenseParams', { listener: 'vec2f', domain: 'f32', stride: 'u32' });
    this.sum = device.createBuffer({ label: 'surf.sense', size: 128, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    this.readback = new Readback(device, 128);
    const full = this.params.wgsl + code;
    this.kClear = new Kernel(device, { label: 'sense.clear', code: full, entry: 'clear' });
    this.kSense = new Kernel(device, { label: 'sense', code: full, entry: 'sense' });
  }

  /** Returns a function to call after the encoder was submitted. */
  encode(encoder: GPUCommandEncoder, water: WaterTextures, listener: { x: number; z: number }): () => void {
    const n = water.state.width;
    const stride = Math.max(1, Math.round(n / 512));
    this.params.set({ listener: [listener.x, listener.z], domain: DOMAIN, stride }).flush();
    const pass = encoder.beginComputePass({ label: 'surf.sense' });
    this.kClear.dispatch(pass, this.kClear.group({ sum: this.sum }), 1);
    const cells = Math.ceil(n / stride);
    this.kSense.dispatch(pass, this.kSense.group({ P: this.params, state: water.state, flow: water.flow, foam: water.foam, sum: this.sum }), cells, cells);
    pass.end();
    const done = this.readback.copy(encoder, this.sum, 0, 128);
    this.collect();
    return () => done?.();
  }

  private collect(): void {
    const raw = this.readback.latest;
    if (!raw || raw === this.seen) return;
    this.seen = raw;
    const u = new Uint32Array(raw);
    this.sectors.forEach((s, i) => {
      const b = u[i * 4] / ONE;
      s.breaking = b / FULL.breaking;
      s.swash = u[i * 4 + 1] / ONE / FULL.swash;
      s.foam = u[i * 4 + 2] / ONE / FULL.foam;
      if (b > 1e-3) s.distance = (u[i * 4 + 3] / ONE / b) * 16;
    });
  }
}
