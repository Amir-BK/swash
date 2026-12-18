/** Draws the stand-in scene with raw passes: opaque scene, copy, water surface. */
import { Matrix4, type PerspectiveCamera, type Vector3 } from 'three/webgpu';
import { WORLD_WGSL } from '../../src/app/contracts.ts';
import { compileModule, toBinding, type Resource } from '../../src/gpu/kernel.ts';
import type { Profiler } from '../../src/gpu/profiler.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { makeTexture } from '../../src/gpu/textures.ts';
import { Caustics } from '../../src/render/Caustics.ts';
import { SunShadow } from '../../src/render/SunShadow.ts';
import opticsCode from '../../src/render/underwater/optics.wgsl?raw';
import surfaceCode from '../../src/render/underwater/surface.wgsl?raw';
import type { WaterOptics } from '../../src/render/underwater/optics.ts';
import noiseCode from '../../src/shaders/noise.wgsl?raw';
import type { World } from '../../src/sim/World.ts';
import { rockGeometry } from './rocks.ts';
import sceneCode from './scene.wgsl?raw';

export interface RockPlace { x: number; z: number; size: number; seed: number; turn: number; sink: number }

export interface SceneLight { sun: Vector3; sunLight: Vector3; skyLight: [number, number, number]; skyGain: number }

const BINDING = /@group\(0\)\s*@binding\((\d+)\)\s*var(?:<[^>]+>)?\s+(\w+)/g;

export class LabScene {
  readonly caustics: Caustics;
  /** Strength of the caustics on the bed, as Underwater.causticGain. */
  causticGain = 1;
  readonly shadow: SunShadow;
  color!: GPUTexture;
  wet!: GPUTexture;
  depth!: GPUTexture;
  wetDepth!: GPUTexture;
  private readonly params;
  private readonly smp: GPUSampler;
  private readonly bed: GPURenderPipeline;
  private readonly rock: GPURenderPipeline;
  private readonly water: GPURenderPipeline;
  private readonly meshes: { buffer: GPUBuffer; count: number; slot: number }[] = [];
  private readonly code: string;
  /** 1 = side of the water surface, 2 = depth of the mirror hit. */
  debug = 0;

  constructor(private readonly device: GPUDevice, private readonly world: World, rocks: RockPlace[], height: (x: number, z: number) => number) {
    this.params = new UniformStruct(device, 'LabFrame', {
      viewProj: 'mat4x4f', viewProjJittered: 'mat4x4f', shadow0: 'mat4x4f', shadow1: 'mat4x4f',
      eye: 'vec4f', rayCorner: 'vec4f', rayRight: 'vec4f', rayDown: 'vec4f', sun: 'vec4f', sunlight: 'vec4f', skylight: 'vec4f',
      absorb: 'vec4f', scatter: 'vec4f', bed: 'vec4f', caustic: 'vec4f', tail: 'vec4f',
      size: 'vec2f', jitter: 'vec2f', extents: 'vec2f', near: 'f32', far: 'f32', causticExtent: 'f32', seaLevel: 'f32', time: 'f32', skyGain: 'f32', index: 'u32', debug: 'f32', causticGain: 'f32',
    });
    this.smp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.caustics = new Caustics(device, 2048, 768, {
      surface: world.water.surface, slope: world.water.slope, sandHeight: world.sand.height.read,
      rippleCode: `@group(0) @binding(8) var oceanSlope: texture_2d_array<f32>;
@group(0) @binding(9) var oceanSmp: sampler;
${world.waves.wgsl}
fn caustic_ripple(xz: vec2f, depth: f32) -> vec2f { return ocean_slope_at(oceanSlope, oceanSmp, xz, P.extent / f32(P.grid), ocean_attenuation(depth, 0.0, 1.0)); }`,
      rippleBindings: { oceanSlope: world.waves.slope, oceanSmp: world.waves.sampler },
    });
    for (const r of rocks) {
      const fine = rockGeometry(r.seed, 48);
      const low = rockGeometry(r.seed, 12);
      const shape = world.pool.addShape([fine, low], low);
      const m = new Matrix4().makeRotationY(r.turn).scale({ x: r.size, y: r.size, z: r.size } as never);
      m.setPosition(r.x, height(r.x, r.z) + r.size * (0.74 - r.sink), r.z);
      const body = world.pool.addBody(shape, m, { fixed: true });
      const p = fine.getAttribute('position');
      const n = fine.getAttribute('normal');
      const data = new Float32Array(p.count * 6);
      for (let i = 0; i < p.count; i++) data.set([p.getX(i), p.getY(i), p.getZ(i), n.getX(i), n.getY(i), n.getZ(i)], i * 6);
      const buffer = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(buffer, 0, data);
      this.meshes.push({ buffer, count: p.count, slot: body.slot });
    }
    this.shadow = new SunShadow(device, 4096, world.pool);
    this.code = `${WORLD_WGSL}${this.params.wgsl}${opticsCode}${surfaceCode}${noiseCode}${world.waves.wgsl}${SunShadow.wgsl}${sceneCode}`;
    const module = compileModule(device, 'lab.scene', this.code);
    const depthStencil: GPUDepthStencilState = { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' };
    const targets: GPUColorTargetState[] = [{ format: 'rgba16float' }];
    const make = (vs: string, fs: string, depthStencil: GPUDepthStencilState, buffers: GPUVertexBufferLayout[] = [], cullMode: GPUCullMode = 'none') => device.createRenderPipeline({
      label: `lab.${fs}`, layout: 'auto', vertex: { module, entryPoint: vs, buffers }, fragment: { module, entryPoint: fs, targets }, primitive: { topology: 'triangle-list', cullMode }, depthStencil,
    });
    this.bed = make('vsFull', 'fsBed', { ...depthStencil, depthCompare: 'always' });
    this.rock = make('vsRock', 'fsRock', depthStencil, [{ arrayStride: 24, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' }] }]);
    this.water = make('vsWater', 'fsWater', depthStencil);
  }

  resize(width: number, height: number): void {
    if (this.color?.width === width && this.color.height === height) return;
    for (const t of [this.color, this.wet, this.depth, this.wetDepth]) t?.destroy();
    const target = (label: string) => makeTexture(this.device, { label, width, height, format: 'rgba16float', renderable: true });
    const depth = (label: string) => makeTexture(this.device, { label, width, height, format: 'depth32float', renderable: true, storage: false });
    this.color = target('lab.color');
    this.wet = target('lab.wet');
    this.depth = depth('lab.depth');
    this.wetDepth = depth('lab.wetDepth');
  }

  private group(pipeline: GPURenderPipeline, entries: string[], res: Record<string, Resource>): GPUBindGroup {
    const all = [...this.code.matchAll(BINDING)].map((m) => ({ binding: +m[1], name: m[2] })).filter((b) => entries.includes(b.name));
    return this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: all.map((b) => ({ binding: b.binding, resource: toBinding(res[b.name]) })) });
  }

  /** Colour of the water pass before anything else happens to it, at a relative position. */
  async peek(u: number, v: number): Promise<number[]> {
    const buf = this.device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = this.device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: this.wet, origin: [Math.floor(u * this.wet.width), Math.floor(v * this.wet.height)] }, { buffer: buf, bytesPerRow: 256 }, [1, 1]);
    this.device.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const h = new Uint16Array(buf.getMappedRange().slice(0));
    buf.destroy();
    const half = (x: number) => { const e = (x >> 10) & 31; const m = x & 1023; const s = x & 0x8000 ? -1 : 1; return e === 0 ? s * m * 2 ** -24 : s * (1 + m / 1024) * 2 ** (e - 15); };
    return [0, 1, 2].map((i) => +half(h[i]).toPrecision(4));
  }

  render(encoder: GPUCommandEncoder, camera: PerspectiveCamera, jitter: [number, number], viewProj: Matrix4, jittered: Matrix4, light: SceneLight, optics: WaterOptics, bed: [number, number, number], index: number, profiler?: Profiler): void {
    const { world, device } = this;
    const { width, height } = this.color;
    const e = camera.matrixWorld.elements;
    const tan = Math.tan((camera.fov * Math.PI) / 360);
    const right = [e[0], e[1], e[2]].map((v) => v * tan * camera.aspect);
    const up = [e[4], e[5], e[6]].map((v) => v * tan);
    const corner = [0, 1, 2].map((i) => -e[8 + i] - right[i] + up[i]);
    world.waves.encode(encoder, world.time, profiler);
    const ahead = { x: camera.position.x - e[8] * 8, z: camera.position.z - e[10] * 8 };
    this.caustics.encode(encoder, light.sun, ahead, world.time, world.water.seaLevel, profiler);
    const forward = { x: -e[8], y: -e[9], z: -e[10] } as Vector3;
    this.shadow.encode(encoder, light.sun, camera.position, forward, world.sand.height.read, world.sand.detail, profiler);
    this.params.set({
      viewProj, viewProjJittered: jittered, shadow0: this.shadow.matrices[0], shadow1: this.shadow.matrices[1], extents: this.shadow.extents,
      eye: [...camera.position.toArray(), 0], rayCorner: [...corner, 0], rayRight: [...right.map((v) => v * 2), 0], rayDown: [...up.map((v) => v * -2), 0],
      sun: [...light.sun.toArray(), 0], sunlight: [...light.sunLight.toArray(), 0], skylight: [...light.skyLight, 0],
      absorb: [...optics.absorption, 0], scatter: [...optics.scattering, 0], bed: [...bed, 0],
      caustic: [...this.caustics.centre, ...this.caustics.shear], causticExtent: this.caustics.extent, tail: world.waves.tail,
      size: [width, height], jitter, near: camera.near, far: camera.far, seaLevel: world.water.seaLevel, time: world.time, skyGain: light.skyGain, index, debug: this.debug, causticGain: this.causticGain,
    } as never).flush();
    const res: Record<string, Resource> = {
      L: this.params, smp: this.smp, heights: world.sand.height.read, surf: world.water.surface, slopes: world.water.slope, foamTex: world.water.foam.read, driftTex: world.water.drift.read,
      caustics: this.caustics.texture, shadowMap: this.shadow.texture.createView({ dimension: '2d-array' }) as never, scene: this.color, sceneDepth: this.depth,
      oceanMove: world.waves.displacement.createView({ dimension: '2d-array' }) as never, oceanSlope: world.waves.slope.createView({ dimension: '2d-array' }) as never, oceanSmp: world.waves.sampler, bodies: world.pool.matrices,
    };
    const opaque = encoder.beginRenderPass({
      label: 'lab.opaque', ...(profiler?.pass('lab.opaque') as object),
      colorAttachments: [{ view: this.color.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
      depthStencilAttachment: { view: this.depth.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
    });
    const lit = ['L', 'smp', 'surf', 'foamTex', 'caustics', 'shadowMap'];
    opaque.setPipeline(this.bed);
    opaque.setBindGroup(0, this.group(this.bed, [...lit, 'heights'], res));
    opaque.draw(3);
    opaque.setPipeline(this.rock);
    opaque.setBindGroup(0, this.group(this.rock, [...lit, 'bodies'], res));
    for (const m of this.meshes) { opaque.setVertexBuffer(0, m.buffer); opaque.draw(m.count, 1, 0, m.slot); }
    opaque.end();

    encoder.copyTextureToTexture({ texture: this.color }, { texture: this.wet }, [width, height]);
    const water = encoder.beginRenderPass({
      label: 'lab.water', ...(profiler?.pass('lab.water') as object),
      colorAttachments: [{ view: this.wet.createView(), loadOp: 'load', storeOp: 'store' }],
      depthStencilAttachment: { view: this.wetDepth.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
    });
    water.setPipeline(this.water);
    water.setBindGroup(0, this.group(this.water, ['L', 'smp', 'heights', 'surf', 'slopes', 'foamTex', 'driftTex', 'caustics', 'scene', 'sceneDepth', 'oceanMove', 'oceanSlope', 'oceanSmp'], res));
    water.draw(640 * 900 * 6);
    water.end();
    void device;
  }
}
