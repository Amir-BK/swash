/**
 * Caustics by projecting the water surface onto the bed. A grid over the water
 * is refracted along the sun and rasterised additively; the brightness is the
 * ratio of surface area to lit area, so light energy is conserved and crossing
 * sheets add up.
 *
 * The map is stored in the plane y = 0, sheared along the mean refracted sun
 * direction: a receiver at P looks up  P.xz - shear * P.y  (see `wgsl`).
 */
import { DOMAIN } from '../app/contracts.ts';
import { compileModule, toBinding, type Resource } from '../gpu/kernel.ts';
import type { Profiler } from '../gpu/profiler.ts';
import { UniformStruct } from '../gpu/struct.ts';
import { makeTexture } from '../gpu/textures.ts';

export interface CausticInputs {
  surface: GPUTexture;
  /** Mean slope of the simulated water. */
  slope: GPUTexture;
  sandHeight: GPUTexture;
  /** WGSL defining  fn caustic_ripple(xz: vec2f, depth: f32) -> vec2f  plus its bindings from @binding(8) on. */
  rippleCode: string;
  rippleBindings: Record<string, Resource>;
}

export class Caustics {
  readonly texture: GPUTexture;
  /** Window in metres around the camera that receives caustics. */
  extent = 26;
  readonly centre: [number, number] = [0, 0];
  /** Horizontal offset per metre of depth along the mean refracted sun ray. */
  readonly shear: [number, number] = [0, 0];
  private readonly params: UniformStruct<any>;
  private readonly pipeline: GPURenderPipeline;
  private readonly group: GPUBindGroup;
  private readonly sampler: GPUSampler;
  private readonly view: GPUTextureView;
  private readonly indices: GPUBuffer;
  private cleared = false;

  constructor(private readonly device: GPUDevice, readonly size: number, readonly grid: number, inputs: CausticInputs) {
    this.texture = makeTexture(device, { label: 'caustics', width: size, format: 'r16float', renderable: true, storage: false });
    this.view = this.texture.createView();
    this.params = new UniformStruct(device, 'CausticParams', {
      sun: 'vec3f', extent: 'f32', centre: 'vec2f', shear: 'vec2f', grid: 'u32', size: 'f32', seaLevel: 'f32', time: 'f32',
    });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    const code = /* wgsl */ `${this.params.wgsl}
@group(0) @binding(0) var<uniform> P: CausticParams;
@group(0) @binding(1) var surf: texture_2d<f32>;
@group(0) @binding(2) var slopeTex: texture_2d<f32>;
@group(0) @binding(3) var sandTex: texture_2d<f32>;
@group(0) @binding(4) var smp: sampler;
${inputs.rippleCode}
struct V { @builtin(position) pos: vec4f, @location(0) src: vec2f, @location(1) keep: f32 }
@vertex fn vs(@builtin(vertex_index) vi: u32) -> V {
  let cols = P.grid + 1u;
  let cell = vec2u(vi % cols, vi / cols);
  let g = vec2f(cell) / f32(P.grid) - 0.5;
  let xz = P.centre + g * P.extent;
  let uv = xz / ${DOMAIN}.0 + 0.5;
  let s = textureSampleLevel(surf, smp, uv, 0.0).xy;
  let slope = textureSampleLevel(slopeTex, smp, uv, 0.0).xy + caustic_ripple(xz, s.y);
  let n = normalize(vec3f(-slope.x, 1.0, -slope.y));
  let t = refract(-P.sun, n, 1.0 / 1.333);
  // Two fixed-point steps find the bed under the refracted ray.
  var depth = max(s.y, 0.0);
  var hit = xz;
  for (var i = 0; i < 2; i++) {
    hit = xz + t.xz / max(-t.y, 0.2) * depth;
    depth = max(s.x - textureSampleLevel(sandTex, smp, hit / ${DOMAIN}.0 + 0.5, 0.0).x, 0.0);
  }
  hit = xz + t.xz / max(-t.y, 0.2) * depth;
  let c = hit - P.shear * (s.x - depth);
  let q = (c - P.centre) / P.extent * 2.0;
  return V(vec4f(q.x, -q.y, 0.5, 1.0), xz, smoothstep(0.0, 0.004, s.y));
}
@fragment fn fs(v: V) -> @location(0) vec4f {
  let a = dpdx(v.src);
  let b = dpdy(v.src);
  let texel = P.extent / P.size;
  let gain = abs(a.x * b.y - a.y * b.x) / (texel * texel);
  return vec4f(min(gain, 24.0), 0.0, 0.0, 1.0);
}`;
    const module = compileModule(device, 'caustics', code);
    this.pipeline = device.createRenderPipeline({
      label: 'caustics', layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: 'r16float', blend: { color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' } } }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    const res: Record<string, Resource> = { P: this.params, surf: inputs.surface, slopeTex: inputs.slope, sandTex: inputs.sandHeight, smp: this.sampler, ...inputs.rippleBindings };
    const entries = [...code.matchAll(/@group\(0\)\s*@binding\((\d+)\)\s*var(?:<[^>]+>)?\s+(\w+)/g)].map((m) => ({ binding: +m[1], resource: toBinding(res[m[2]]) }));
    this.group = device.createBindGroup({ label: 'caustics', layout: this.pipeline.getBindGroupLayout(0), entries });
    const n = this.grid;
    const cols = n + 1;
    const idx = new Uint32Array(n * n * 6);
    for (let y = 0, o = 0; y < n; y++) {
      const row = y * cols;
      for (let x = 0; x < n; x++) {
        const a = row + x;
        idx[o++] = a; idx[o++] = a + cols; idx[o++] = a + 1;
        idx[o++] = a + 1; idx[o++] = a + cols; idx[o++] = a + cols + 1;
      }
    }
    this.indices = device.createBuffer({ label: 'caustics.indices', size: idx.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.indices, 0, idx);
  }

  encode(encoder: GPUCommandEncoder, sun: { x: number; y: number; z: number }, eye: { x: number; z: number }, time: number, seaLevel: number, profiler?: Profiler, active = true): void {
    if (!active) {
      if (!this.cleared) {
        const pass = encoder.beginRenderPass({
          label: 'caustics', ...(profiler?.pass('caustics') as object),
          colorAttachments: [{ view: this.view, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
        });
        pass.end();
        this.cleared = true;
      }
      return;
    }
    this.cleared = false;
    // Snap to texels so the pattern does not crawl when the camera moves.
    const texel = this.extent / this.size;
    const half = Math.max(0, DOMAIN / 2 - this.extent / 2);
    this.centre[0] = Math.round(Math.min(half, Math.max(-half, eye.x)) / texel) * texel;
    this.centre[1] = Math.round(Math.min(half, Math.max(-half, eye.z)) / texel) * texel;
    const eta = 1 / 1.333;
    const sinT = eta * Math.hypot(sun.x, sun.z);
    const cosT = Math.sqrt(1 - sinT * sinT);
    const h = Math.hypot(sun.x, sun.z) || 1;
    // Refracted ray travels away from the sun and down.
    this.shear[0] = (-sun.x / h) * (sinT / -cosT);
    this.shear[1] = (-sun.z / h) * (sinT / -cosT);
    this.params.set({ sun, extent: this.extent, centre: this.centre, shear: this.shear, grid: this.grid, size: this.size, seaLevel, time } as never).flush();
    const pass = encoder.beginRenderPass({
      label: 'caustics', ...(profiler?.pass('caustics') as object),
      colorAttachments: [{ view: this.view, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
    });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.group);
    pass.setIndexBuffer(this.indices, 'uint32');
    pass.drawIndexed(this.grid * this.grid * 6);
    pass.end();
  }

  /** WGSL: caustic_uv(position, shear, centre, extent) -> vec3f(uv, edge fade 0..1). */
  static readonly wgsl = /* wgsl */ `
fn caustic_uv(p: vec3f, shear: vec2f, centre: vec2f, extent: f32) -> vec3f {
  let q = (p.xz - shear * p.y - centre) / extent;
  let e = max(abs(q.x), abs(q.y));
  return vec3f(q + 0.5, 1.0 - smoothstep(0.40, 0.49, e));
}`;
}
