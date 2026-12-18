/** Drifting motes and air bubbles, see particles.wgsl. */
import { WORLD_WGSL } from '../../app/contracts.ts';
import { compileModule, Kernel, renderPipeline, toBinding, type Resource } from '../../gpu/kernel.ts';
import type { Profiler } from '../../gpu/profiler.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import type { UnderFrame } from './frame.ts';
import type { Medium } from './Medium.ts';
import mediumCode from './medium.wgsl?raw';
import opticsCode from './optics.wgsl?raw';
import particleCode from './particles.wgsl?raw';
import type { LevelHook, UnderwaterSources } from './types.ts';

const MOTES = 16384;
const BUBBLES = 4096;
const EVENTS = 16;
const BINDING = /@group\(0\)\s*@binding\((\d+)\)\s*var(?:<[^>]+>)?\s+(\w+)/g;

export interface BubbleCloud {
  x: number; y: number; z: number;
  /** Radius of the cloud in metres. */
  radius: number;
  count: number;
  /** Initial velocity in m/s; the water stops it within a fraction of a second. */
  vx?: number; vy?: number; vz?: number;
  /** Random part of the velocity in m/s. */
  spread?: number;
  /** Radius of the smallest and largest bubble in metres. */
  smallest?: number; largest?: number;
}

export class Particles {
  private readonly motes: GPUBuffer;
  private readonly bubbles: GPUBuffer;
  private readonly events;
  private readonly kernels: Record<'moveMotes' | 'spawnBubbles' | 'moveBubbles', Kernel>;
  private readonly drawMotes: () => GPURenderPipeline;
  private readonly drawBubbles: () => GPURenderPipeline;
  private readonly smp: GPUSampler;
  private readonly code: string;
  private queue: (BubbleCloud & { surf?: boolean })[] = [];
  private cursor = 0;
  /** Time until the last bubble has gone. */
  private airy = 0;

  constructor(private readonly device: GPUDevice, private readonly frame: UnderFrame, private readonly src: UnderwaterSources, private readonly medium: Medium, private readonly hook: LevelHook) {
    const storage = (label: string, size: number) => device.createBuffer({ label, size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.motes = storage('under.motes', MOTES * 16);
    this.bubbles = storage('under.bubbles', BUBBLES * 32);
    this.events = new UniformStruct(device, 'BubbleEventData', {
      total: 'u32', cursor: 'u32', capacity: 'u32', count: 'u32', place: `array<vec4f,${EVENTS}>`, push: `array<vec4f,${EVENTS}>`, size: `array<vec4f,${EVENTS}>`,
    });
    this.smp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    const state = /struct under_State \{[\s\S]*?\n\}/.exec(mediumCode)![0];
    this.code = `${WORLD_WGSL}${frame.wgsl}${opticsCode}\n${state}\n${hook.code}\n${particleCode}`;
    const k = (entry: string) => new Kernel(device, { label: `under.${entry}`, code: this.code, entry });
    this.kernels = { moveMotes: k('moveMotes'), spawnBubbles: k('spawnBubbles'), moveBubbles: k('moveBubbles') };
    const module = compileModule(device, 'under.particles', this.code);
    const blend: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } };
    const pipeline = (vs: string, fs: string) => renderPipeline(device, {
      label: `under.${fs}`, layout: 'auto', vertex: { module, entryPoint: vs }, fragment: { module, entryPoint: fs, targets: [{ format: 'rgba16float', blend }] }, primitive: { topology: 'triangle-list' },
    });
    this.drawMotes = pipeline('vsMote', 'fsMote');
    this.drawBubbles = pipeline('vsBubble', 'fsBubble');
  }

  /** Bubbles wait here until the next simulate(). */
  addBubbles(cloud: BubbleCloud): void {
    if (this.queue.length < EVENTS - 1) this.queue.push(cloud);
  }

  get hasBubbles(): boolean { return this.airy > 0; }

  private resources(): Record<string, Resource> {
    const { src, medium } = this;
    return {
      F: this.frame, smp: this.smp, surf: src.surface, heights: src.sandHeight.read, flowTex: src.flow, foamTex: src.foam.read, lightTex: medium.light, lineTex: medium.line, S: medium.state,
      motes: this.motes, bubbles: this.bubbles, motesIn: this.motes, bubblesIn: this.bubbles, E: this.events, ...this.hook.bindings,
    };
  }

  /** Advances motes and bubbles. `surf` adds bubbles where waves break around the eye. */
  simulate(encoder: GPUCommandEncoder, dt: number, surf: { x: number; y: number; z: number } | null, profiler?: Profiler): void {
    if (surf && dt > 0) this.queue.push({ ...surf, radius: 3.2, count: 10, smallest: 0.0003, largest: 0.0022, surf: true });
    const pass = encoder.beginComputePass({ label: 'under.particles', ...profiler?.pass('under.particles') });
    const res = this.resources();
    const { kernels: k } = this;
    k.moveMotes.dispatch(pass, k.moveMotes.group(res), MOTES);
    if (this.queue.length) {
      const place = new Float32Array(EVENTS * 4);
      const push = new Float32Array(EVENTS * 4);
      const size = new Float32Array(EVENTS * 4);
      let total = 0;
      this.queue.forEach((c, i) => {
        const count = Math.min(Math.round(c.count), BUBBLES - total);
        place.set([c.x, c.y, c.z, c.radius], i * 4);
        push.set([c.vx ?? 0, c.vy ?? 0, c.vz ?? 0, c.surf ? -1 : c.spread ?? 0.3], i * 4);
        size.set([total, total + count, c.smallest ?? 0.0003, c.largest ?? 0.005], i * 4);
        total += count;
      });
      this.events.set({ total, cursor: this.cursor, capacity: BUBBLES, count: this.queue.length, place, push, size }).flush();
      k.spawnBubbles.dispatch(pass, k.spawnBubbles.group(res), total);
      this.cursor = (this.cursor + total) % BUBBLES;
      this.queue = [];
      this.airy = 12.5;
    }
    if (this.airy > 0) {
      k.moveBubbles.dispatch(pass, k.moveBubbles.group(res), BUBBLES);
      this.airy -= dt;
    }
    pass.end();
  }

  /** Draws over `target`, which must already hold `image`. */
  draw(encoder: GPUCommandEncoder, target: GPUTextureView, image: GPUTexture, depths: { depthScene: GPUTexture; depthWater: GPUTexture }, motes: boolean, profiler?: Profiler): void {
    const res: Record<string, Resource> = { ...this.resources(), image, ...depths };
    const pass = encoder.beginRenderPass({ label: 'under.matter', ...(profiler?.pass('under.matter') as object), colorAttachments: [{ view: target, loadOp: 'load', storeOp: 'store' }] });
    if (motes) {
      const motes = this.drawMotes();
      pass.setPipeline(motes);
      pass.setBindGroup(0, this.group(motes, ['F', 'smp', 'surf', 'lightTex', 'lineTex', 'S', 'depthScene', 'depthWater', 'motesIn'], res));
      pass.draw(6, MOTES);
    }
    if (this.airy > 0) {
      const bubbles = this.drawBubbles();
      pass.setPipeline(bubbles);
      pass.setBindGroup(0, this.group(bubbles, ['F', 'smp', 'lineTex', 'S', 'depthScene', 'depthWater', 'image', 'bubblesIn'], res));
      pass.draw(6, BUBBLES);
    }
    pass.end();
  }

  private group(pipeline: GPURenderPipeline, names: string[], res: Record<string, Resource>): GPUBindGroup {
    const entries = [...this.code.matchAll(BINDING)].filter((m) => names.includes(m[2])).map((m) => ({ binding: +m[1], resource: toBinding(res[m[2]]) }));
    return this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
  }
}
