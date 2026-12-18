/**
 * The post chain of the application (same shaders) with the hook the underwater module
 * needs: `overlay` runs between the temporal resolve and everything that reads its result.
 */
import type { Matrix4 } from 'three/webgpu';
import { compileModule, Kernel } from '../../src/gpu/kernel.ts';
import type { Profiler } from '../../src/gpu/profiler.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { makeTexture, PingPong } from '../../src/gpu/textures.ts';
import finalCode from '../../src/render/post/final.wgsl?raw';
import postCode from '../../src/render/post/post.wgsl?raw';

const LEVELS = 7;

export interface LabPostInputs { color: GPUTexture; depthScene: GPUTexture; depthWater: GPUTexture }
export interface LabPostCamera { viewProj: Matrix4; prevViewProj: Matrix4; invViewProjJittered: Matrix4; jitter: [number, number] }
export type Overlay = (encoder: GPUCommandEncoder, image: GPUTexture) => GPUTexture;

export class LabPost {
  ev = 0;
  bloom = 0.045;
  /** False shows every frame on its own. */
  temporal = true;
  private readonly params;
  private readonly smp: GPUSampler;
  private readonly kernels: Record<'resolve' | 'meter' | 'bloomFirst' | 'bloomDown' | 'bloomUp', Kernel>;
  private readonly exposure: GPUBuffer;
  private readonly final: GPURenderPipeline;
  private readonly still: GPUTexture;
  private history!: PingPong;
  private down: GPUTexture[] = [];
  private up: GPUTexture[] = [];
  private size: [number, number] = [0, 0];
  private reset = true;

  constructor(private readonly device: GPUDevice, format: GPUTextureFormat) {
    this.params = new UniformStruct(device, 'PostParams', {
      viewProj: 'mat4x4f', prevViewProj: 'mat4x4f', invViewProjJittered: 'mat4x4f',
      inSize: 'vec2f', outSize: 'vec2f', jitter: 'vec2f', sceneOffset: 'vec2f', reset: 'u32', dt: 'f32',
      exposureHint: 'f32', key: 'f32', ev: 'f32', adapt: 'f32', anchor: 'f32', bloom: 'f32', bloomSpread: 'f32', contrast: 'f32',
      saturation: 'f32', sharpen: 'f32', grain: 'f32', vignette: 'f32', time: 'f32',
    });
    this.smp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    const code = this.params.wgsl + postCode;
    const k = (entry: string) => new Kernel(device, { label: `lab.${entry}`, code, entry });
    this.kernels = { resolve: k('resolve'), meter: k('meter'), bloomFirst: k('bloomFirst'), bloomDown: k('bloomDown'), bloomUp: k('bloomUp') };
    this.exposure = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.still = makeTexture(device, { label: 'lab.still', width: 4, format: 'rgba16float' });
    const module = compileModule(device, 'lab.final', `${this.params.wgsl}
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u)); return vec4f(p * 2.0 - 1.0, 0.0, 1.0); }
${finalCode}`);
    this.final = device.createRenderPipeline({ label: 'lab.final', layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format }] } });
  }

  resize(width: number, height: number): void {
    if (this.size[0] === width && this.size[1] === height) return;
    this.size = [width, height];
    this.history?.destroy();
    for (const t of [...this.down, ...this.up]) t.destroy();
    this.history = new PingPong(this.device, { label: 'lab.history', width, height, format: 'rgba16float' });
    const chain = (name: string) => Array.from({ length: LEVELS }, (_, i) => makeTexture(this.device, { label: `lab.${name}${i}`, width: Math.max(1, width >> (i + 1)), height: Math.max(1, height >> (i + 1)), format: 'rgba16float' }));
    this.down = chain('down');
    this.up = chain('up');
    this.reset = true;
  }

  cut(): void { this.reset = true; }

  encode(encoder: GPUCommandEncoder, target: GPUTextureView, inp: LabPostInputs, cam: LabPostCamera, dt: number, time: number, overlay: Overlay, profiler?: Profiler): void {
    const { kernels: k, params: P, smp } = this;
    const [width, height] = this.size;
    P.set({
      viewProj: cam.viewProj, prevViewProj: cam.prevViewProj, invViewProjJittered: cam.invViewProjJittered, jitter: cam.jitter,
      inSize: [inp.color.width, inp.color.height], outSize: [width, height], reset: this.reset ? 1 : 0, dt,
      exposureHint: 0.6, key: -2.35, ev: this.ev, adapt: 0.7, anchor: 0.3, bloom: this.bloom, bloomSpread: 0.72,
      contrast: 1.12, saturation: 1.1, sharpen: 0.9, grain: 0.006, vignette: 0.22, time,
    }).flush();
    if (!this.temporal) P.set({ reset: 1 }).flush();
    const resolve = encoder.beginComputePass({ label: 'resolve', ...profiler?.pass('resolve') });
    k.resolve.dispatch(resolve, k.resolve.group({
      P, smp, color: inp.color, depthScene: inp.depthScene, depthWater: inp.depthWater, history: this.history.read, dst: this.history.write, motion: this.still,
    }), width, height);
    resolve.end();
    this.history.swap();

    const image = overlay(encoder, this.history.read);

    const pass = encoder.beginComputePass({ label: 'bloom', ...profiler?.pass('bloom') });
    k.meter.dispatch(pass, k.meter.group({ P, smp, color: image, E: this.exposure }), 1);
    let src = image;
    this.down.forEach((dst, i) => {
      const kernel = i === 0 ? k.bloomFirst : k.bloomDown;
      kernel.dispatch(pass, kernel.group({ P, smp, color: src, dst }), dst.width, dst.height);
      src = dst;
    });
    for (let i = LEVELS - 2; i >= 0; i--) {
      const coarse = i === LEVELS - 2 ? this.down[i + 1] : this.up[i + 1];
      k.bloomUp.dispatch(pass, k.bloomUp.group({ P, smp, color: coarse, history: this.down[i], dst: this.up[i] }), this.up[i].width, this.up[i].height);
    }
    pass.end();
    const out = encoder.beginRenderPass({ label: 'final', ...(profiler?.pass('final') as object), colorAttachments: [{ view: target, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
    out.setPipeline(this.final);
    out.setBindGroup(0, this.device.createBindGroup({
      layout: this.final.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: P.buffer } }, { binding: 1, resource: smp }, { binding: 2, resource: image.createView() }, { binding: 3, resource: this.up[0].createView() }, { binding: 4, resource: { buffer: this.exposure } }],
    }));
    out.draw(3);
    out.end();
    this.reset = false;
  }
}
