/**
 * Top-down map of every solid object: r = highest, a = lowest point per cell.
 * Max and min come out of one pass through blending, without a depth buffer.
 * The solver reads it to block, squeeze and displace water; the sand solver
 * reads it to keep sand out of objects and to press prints.
 */
import { DOMAIN } from '../app/contracts.ts';
import { compileModule } from '../gpu/kernel.ts';
import type { Profiler } from '../gpu/profiler.ts';
import { makeTexture } from '../gpu/textures.ts';
import { BodyPool } from '../render/BodyPool.ts';

const CODE = /* wgsl */ `
@group(0) @binding(0) var<storage, read> M: array<mat4x4f>;
struct V { @builtin(position) pos: vec4f, @location(0) y: f32 }
@vertex fn vs(@location(0) p: vec3f, @builtin(instance_index) i: u32) -> V {
  let w = (M[i] * vec4f(p, 1.0)).xyz;
  let q = w.xz / ${DOMAIN}.0 * 2.0;
  return V(vec4f(q.x, -q.y, 0.5, 1.0), w.y);
}
// What rests on the ground is a wall down to the sand. Were the gap under its bulging flanks
// left open, water would be squeezed in and out of it all the time.
override RESTS = false;
@fragment fn fs(v: V) -> @location(0) vec4f { return vec4f(v.y, 0.0, 0.0, select(v.y, -1000.0, RESTS)); }`;

export class SolidMap {
  /** rgba16float: r = top, a = bottom. Empty cells hold -1000 and +1000. */
  readonly texture: GPUTexture;
  private readonly textureView: GPUTextureView;
  private readonly fixed: GPUTexture;
  private readonly fixedView: GPUTextureView;
  private readonly pipelines: { free: GPURenderPipeline; rests: GPURenderPipeline };
  private readonly group: GPUBindGroup;
  private fixedVersion = -1;
  private hadMoving = true;

  constructor(private readonly device: GPUDevice, readonly size: number, private readonly pool: BodyPool) {
    const desc = { width: size, format: 'rgba16float' as const, renderable: true };
    this.texture = makeTexture(device, { ...desc, label: 'solids' });
    this.textureView = this.texture.createView();
    this.fixed = makeTexture(device, { ...desc, label: 'solids.fixed' });
    this.fixedView = this.fixed.createView();
    const module = compileModule(device, 'solids', CODE);
    const layout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } }] });
    const pipeline = (rests: boolean): GPURenderPipeline => device.createRenderPipeline({
      label: 'solids', layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module, entryPoint: 'vs', buffers: [BodyPool.vertexLayout] },
      fragment: {
        module, entryPoint: 'fs', constants: { RESTS: rests ? 1 : 0 },
        targets: [{ format: 'rgba16float', blend: { color: { operation: 'max', srcFactor: 'one', dstFactor: 'one' }, alpha: { operation: 'min', srcFactor: 'one', dstFactor: 'one' } } }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    this.pipelines = { free: pipeline(false), rests: pipeline(true) };
    this.group = device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: pool.matrices } }] });
  }

  private draw(encoder: GPUCommandEncoder, view: GPUTextureView, fixed: boolean, clear: boolean, profiler?: Profiler): void {
    const pass = encoder.beginRenderPass({
      label: 'solids', ...(profiler?.pass('solids') as object),
      colorAttachments: [{ view, loadOp: clear ? 'clear' : 'load', storeOp: 'store', clearValue: [-1000, 0, 0, 1000] }],
    });
    pass.setBindGroup(0, this.group);
    this.pool.bindGeometry(pass);
    for (const rests of [true, false]) {
      pass.setPipeline(rests ? this.pipelines.rests : this.pipelines.free);
      for (const b of this.pool.bodies) if (b.fixed === fixed && b.rests === rests && b.visible) BodyPool.draw(pass, b.shape.low, b.slot);
    }
    pass.end();
  }

  encode(encoder: GPUCommandEncoder, profiler?: Profiler): void {
    const moving = this.pool.bodies.some((b) => !b.fixed && b.visible);
    const refresh = this.fixedVersion !== this.pool.fixedVersion;
    if (refresh) {
      this.draw(encoder, this.fixedView, true, true);
      this.fixedVersion = this.pool.fixedVersion;
    }
    if (!moving && !this.hadMoving && !refresh) return;
    encoder.copyTextureToTexture({ texture: this.fixed }, { texture: this.texture }, [this.size, this.size]);
    if (moving) this.draw(encoder, this.textureView, false, false, profiler);
    this.hadMoving = moving;
  }
}
