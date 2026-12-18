/**
 * Where solid bodies touch the sand: who moves, who lies still, and maps of their
 * undersides. The solids map of the water solver cannot serve here, it closes the
 * gap below resting bodies and is too coarse for a print. Bodies that never move,
 * the boulders, also get maps of their tops: they print nothing, see sandsim_FROZEN.
 */
import { DOMAIN } from '../../app/contracts.ts';
import { compileModule } from '../../gpu/kernel.ts';
import type { Profiler } from '../../gpu/profiler.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import { makeTexture } from '../../gpu/textures.ts';
import { BodyPool, type Body, type ShapeRange } from '../../render/BodyPool.ts';

export const MAX_BOULDERS = 256;
export const MAX_MOVERS = 256;
const MAX_POSES = 2048;
/** Larger bodies leave their wake to the main grid. */
const LARGEST_TRAIL = 0.45;
/** Seconds for which the sand settles around a body after it has moved, or after it was put down by hand. */
const AFTERMATH = 0.8;

/** still: seconds since the last movement, known: seconds since the body came into the fine map */
interface Track { matrix: Float32Array; still: number; known: number; near: boolean; vx: number; vz: number }
interface Draw { range: ShapeRange; pose: number }

const CODE = /* wgsl */ `
struct Raster { centre: vec2f, size: f32, spare: f32 }
@group(0) @binding(0) var<uniform> R: Raster;
@group(0) @binding(1) var<storage, read> poses: array<mat4x4f>;
@group(0) @binding(2) var originTex: texture_2d<f32>;
@group(0) @binding(3) var smp: sampler;
struct V { @builtin(position) pos: vec4f, @location(0) world: vec3f }
@vertex fn vs(@location(0) p: vec3f, @builtin(instance_index) i: u32) -> V {
  let w = (poses[i] * vec4f(p, 1.0)).xyz;
  let q = (w.xz - R.centre) / R.size * 2.0;
  return V(vec4f(q.x, -q.y, 0.5, 1.0), w);
}
// Relative to the undisturbed beach: small numbers keep the precision of 16 bits.
@fragment fn fs(v: V) -> @location(0) vec4f {
  return vec4f(v.world.y - textureSampleLevel(originTex, smp, v.world.xz / ${DOMAIN}.0 + 0.5, 0.0).x);
}
// The same negated: the lowest value is the top.
@fragment fn fsTop(v: V) -> @location(0) vec4f {
  return vec4f(textureSampleLevel(originTex, smp, v.world.xz / ${DOMAIN}.0 + 0.5, 0.0).x - v.world.y);
}`;

/**
 * One square map with a layer for bodies at rest that is redrawn only when one of them changes. A map
 * without a pipeline for bodies in motion is that layer alone.
 */
class UndersideMap {
  readonly texture: GPUTexture;
  private readonly still: GPUTexture;
  private readonly params: UniformStruct<any>;
  private readonly group: GPUBindGroup;
  // Never equal to a real key, so that the first call clears the map even without bodies.
  private key: string | null = null;
  private hadMovers = false;

  constructor(
    private readonly device: GPUDevice, private readonly label: string, private readonly texels: number, format: 'r16float' | 'rg16float',
    private readonly pipelines: { still: GPURenderPipeline; moving?: GPURenderPipeline }, poses: GPUBuffer, origin: GPUTexture, sampler: GPUSampler,
  ) {
    const desc = { width: texels, format, renderable: true, storage: false };
    this.texture = makeTexture(device, { ...desc, label });
    this.still = pipelines.moving ? makeTexture(device, { ...desc, label: `${label}.still` }) : this.texture;
    this.params = new UniformStruct(device, 'Raster', { centre: 'vec2f', size: 'f32', spare: 'f32' });
    this.group = device.createBindGroup({
      layout: pipelines.still.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: this.params.buffer } }, { binding: 1, resource: { buffer: poses } }, { binding: 2, resource: origin.createView() }, { binding: 3, resource: sampler }],
    });
  }

  /** True when `draw` has something to do. `key` names the bodies at rest and the place of the map. */
  stale(key: string, movers: number): boolean { return key !== this.key || movers > 0 || this.hadMovers; }

  draw(encoder: GPUCommandEncoder, pool: BodyPool, centre: [number, number], size: number, key: string, still: Draw[], moving: Draw[], profiler?: Profiler): void {
    if (key !== this.key) {
      this.params.set({ centre, size }).flush();
      this.paint(encoder, pool, this.still, this.pipelines.still, still, true, profiler);
      this.key = key;
    }
    if (!this.pipelines.moving) return;
    encoder.copyTextureToTexture({ texture: this.still }, { texture: this.texture }, [this.texels, this.texels]);
    if (moving.length) this.paint(encoder, pool, this.texture, this.pipelines.moving, moving, false, profiler);
    this.hadMovers = moving.length > 0;
  }

  private paint(encoder: GPUCommandEncoder, pool: BodyPool, target: GPUTexture, pipeline: GPURenderPipeline, draws: Draw[], clear: boolean, profiler?: Profiler): void {
    const pass = encoder.beginRenderPass({
      label: this.label, ...(profiler?.pass('sand.bodies') as object),
      colorAttachments: [{ view: target.createView(), loadOp: clear ? 'clear' : 'load', storeOp: 'store', clearValue: [1000, 1000, 0, 0] }],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.group);
    pool.bindGeometry(pass);
    for (const d of draws) BodyPool.draw(pass, d.range, d.pose);
    pass.end();
  }
}

export class BodyMaps {
  /** vec4f(x, y, z, radius) of smaller bodies that lie still near the visitor. */
  readonly boulders: GPUBuffer;
  boulderCount = 0;
  /** vec4f(x, y, z, reach) of bodies around which the sand has to settle. */
  readonly movers: GPUBuffer;
  /** vec4f(vx, vz, 0, 0) in m/s of the same bodies, in the same order: where the sand they push aside goes. */
  readonly motions: GPUBuffer;
  moverCount = 0;
  /** Anything in the fine map? */
  any = false;
  private readonly nearby: UndersideMap;
  private readonly whole: UndersideMap;
  private readonly fixedNearby: UndersideMap;
  private readonly fixedWhole: UndersideMap;
  private readonly poses: GPUBuffer;
  private readonly poseData = new Float32Array(MAX_POSES * 16);
  private readonly tracks = new WeakMap<Body, Track>();

  constructor(private readonly device: GPUDevice, origin: GPUTexture, fineTexels: number, wideTexels: number) {
    const list = (label: string, count: number, stride: number): GPUBuffer =>
      device.createBuffer({ label, size: count * stride, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.boulders = list('sand.boulders', MAX_BOULDERS, 16);
    this.movers = list('sand.movers', MAX_MOVERS, 16);
    this.motions = list('sand.motions', MAX_MOVERS, 16);
    this.poses = list('sand.poses', MAX_POSES, 64);
    const module = compileModule(device, 'sand.bodies', CODE);
    const layout = device.createBindGroupLayout({
      label: 'sand.bodies',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      ],
    });
    const lowest = { operation: 'min', srcFactor: 'one', dstFactor: 'one' } as const;
    const pipeline = (format: 'r16float' | 'rg16float', writeMask: number, entryPoint = 'fs'): GPURenderPipeline => device.createRenderPipeline({
      label: 'sand.bodies', layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module, entryPoint: 'vs', buffers: [BodyPool.vertexLayout] },
      fragment: { module, entryPoint, targets: [{ format, writeMask, blend: { color: lowest, alpha: lowest } }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    const smp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    const one = pipeline('r16float', GPUColorWrite.RED);
    this.nearby = new UndersideMap(device, 'sand.bodies.near', fineTexels, 'r16float', { still: one, moving: one }, this.poses, origin, smp);
    this.whole = new UndersideMap(device, 'sand.bodies.all', wideTexels, 'rg16float', {
      still: pipeline('rg16float', GPUColorWrite.RED), moving: pipeline('rg16float', GPUColorWrite.GREEN),
    }, this.poses, origin, smp);
    const tops = { still: pipeline('r16float', GPUColorWrite.RED, 'fsTop') };
    this.fixedNearby = new UndersideMap(device, 'sand.bodies.fixedNear', fineTexels, 'r16float', tops, this.poses, origin, smp);
    this.fixedWhole = new UndersideMap(device, 'sand.bodies.fixedAll', wideTexels, 'r16float', tops, this.poses, origin, smp);
  }

  /** r16float around the visitor: underside of all bodies in metres above the undisturbed beach, 1000 where there is none. */
  get fine(): GPUTexture { return this.nearby.texture; }
  /** rg16float, whole domain: the same, r = bodies at rest, g = bodies in motion. */
  get wide(): GPUTexture { return this.whole.texture; }
  /**
   * r16float, texel for texel like `fine`: the top of fixed bodies at rest in metres below the undisturbed beach
   * (the negated height above it), 1000 where there is none. They are in `fine` as well.
   */
  get fixedFine(): GPUTexture { return this.fixedNearby.texture; }
  /** The same texel for texel like `wide`, for its bodies at rest. */
  get fixedWide(): GPUTexture { return this.fixedWhole.texture; }

  /**
   * Call once per step before the sand moves. The fine map covers `size` metres
   * around `centre`. `fresh`: treat every body in it as just put down.
   */
  update(encoder: GPUCommandEncoder, dt: number, pool: BodyPool | undefined, centre: [number, number], size: number, fresh: boolean, profiler?: Profiler): void {
    const half = 0.5 * size;
    const boulders: number[] = [];
    const movers: number[] = [];
    const motions: number[] = [];
    const near = { still: [] as Draw[], moving: [] as Draw[], key: `${centre}` };
    const all = { still: [] as Draw[], moving: [] as Draw[], key: '' };
    const fixedNear = { still: [] as Draw[], key: `${centre}` };
    const fixedAll = { still: [] as Draw[], key: '' };
    let poses = 0;
    const pose = (m: ArrayLike<number>): number => { this.poseData.set(m, poses * 16); return poses++; };
    for (const b of pool?.bodies ?? []) {
      const e = b.matrix.elements;
      const reach = b.shape.radius * Math.max(Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10]));
      let track = this.tracks.get(b);
      if (!track) this.tracks.set(b, (track = { matrix: new Float32Array(e), still: 10, known: 10, near: false, vx: 0, vz: 0 }));
      const from = track.matrix;
      const off = Math.max(Math.abs(e[12] - centre[0]), Math.abs(e[14] - centre[1])) - reach;
      const inside = b.visible && b.prints !== false && off < half;
      let moved = 0;
      for (let i = 0; i < 16; i++) moved = Math.max(moved, Math.abs(e[i] - from[i]));
      // Velocity over the ground of the middle of the body, not of the origin of its mesh: a rock that tips onto its
      // face as it sinks in turns about its middle, and its origin, which may lie far from there, swings to the side
      // as if it slid. A step in which the pose was not updated keeps the last one for a moment.
      if (moved > 2e-5) {
        const k = 1 / Math.max(track.still + dt, 1e-4);
        const [cx, cy, cz] = b.shape.centre;
        const x = e[0] * cx + e[4] * cy + e[8] * cz + e[12], z = e[2] * cx + e[6] * cy + e[10] * cz + e[14];
        const x0 = from[0] * cx + from[4] * cy + from[8] * cz + from[12], z0 = from[2] * cx + from[6] * cy + from[10] * cz + from[14];
        track.vx = (x - x0) * k; track.vz = (z - z0) * k;
      } else if (track.still > 0.1) track.vx = track.vz = 0;
      track.still = moved > 2e-5 ? 0 : track.still + dt;
      track.known = inside && (!track.near || fresh) ? 0 : track.known + dt;
      track.near = inside;
      const moving = track.still < AFTERMATH;
      const onMap = b.visible && b.prints !== false && Math.max(Math.abs(e[12]), Math.abs(e[14])) < 0.5 * DOMAIN + reach;
      if (onMap && poses < MAX_POSES - 8) {
        const low = b.shape.low;
        const sharp = finestAffordable(b);
        if ((moving || track.known < AFTERMATH) && movers.length < MAX_MOVERS * 4) {
          movers.push(e[12], e[13], e[14], reach);
          motions.push(track.vx, track.vz, 0, 0);
        }
        if (moving) {
          // Fast bodies are drawn at several places along their way.
          const way = Math.hypot(e[12] - from[12], e[13] - from[13], e[14] - from[14]);
          const steps = way > 2 ? 1 : Math.max(1, Math.min(6, Math.ceil(way / (0.3 * reach))));
          for (let s = 1; s <= steps; s++) {
            const t = s / steps;
            const at = pose(Array.from(e, (v, i) => from[i] + (v - from[i]) * t));
            all.moving.push({ range: low, pose: at });
            if (inside) near.moving.push({ range: sharp, pose: at });
          }
        } else {
          const at = pose(e);
          all.still.push({ range: low, pose: at });
          all.key += `;${b.serial}`;
          if (inside) {
            near.still.push({ range: sharp, pose: at });
            near.key += `;${b.serial}`;
          }
          if (b.fixed) {
            fixedAll.still.push({ range: low, pose: at });
            fixedAll.key += `;${b.serial}`;
            if (inside) {
              fixedNear.still.push({ range: sharp, pose: at });
              fixedNear.key += `;${b.serial}`;
            }
          }
          const wide = reach * 0.8;
          if (off < size && wide < LARGEST_TRAIL && boulders.length < MAX_BOULDERS * 4) boulders.push(e[12], e[13], e[14], wide);
        }
      }
      from.set(e);
    }
    const { device } = this;
    if (boulders.length) device.queue.writeBuffer(this.boulders, 0, new Float32Array(boulders));
    if (movers.length) {
      device.queue.writeBuffer(this.movers, 0, new Float32Array(movers));
      device.queue.writeBuffer(this.motions, 0, new Float32Array(motions));
    }
    this.boulderCount = boulders.length / 4;
    this.moverCount = movers.length / 4;
    this.any = near.still.length + near.moving.length > 0;
    if (!pool) return;
    const fine = this.nearby.stale(near.key, near.moving.length);
    const wide = this.whole.stale(all.key, all.moving.length);
    const fixedFine = this.fixedNearby.stale(fixedNear.key, 0);
    const fixedWide = this.fixedWhole.stale(fixedAll.key, 0);
    if (!fine && !wide && !fixedFine && !fixedWide) return;
    if (poses) device.queue.writeBuffer(this.poses, 0, this.poseData, 0, poses * 16);
    if (fine) this.nearby.draw(encoder, pool, centre, size, near.key, near.still, near.moving, profiler);
    if (wide) this.whole.draw(encoder, pool, [0, 0], DOMAIN, all.key, all.still, all.moving, profiler);
    if (fixedFine) this.fixedNearby.draw(encoder, pool, centre, size, fixedNear.key, fixedNear.still, [], profiler);
    if (fixedWide) this.fixedWhole.draw(encoder, pool, [0, 0], DOMAIN, fixedAll.key, fixedAll.still, [], profiler);
  }
}

/** The finest mesh that is cheap enough to be drawn every frame. */
function finestAffordable(b: Body): ShapeRange {
  return b.shape.lods.find((l) => l.indexCount <= 24000) ?? b.shape.low;
}
