/**
 * Plain raw renderer for the spray bench: sky, sand, stones and water with the
 * same targets as the app (rgba16float colour and motion, two depth32float).
 */
import { Matrix4, PerspectiveCamera, Vector3, WebGPUCoordinateSystem } from 'three/webgpu';
import { compileModule, toBinding, type Resource } from '../../src/gpu/kernel.ts';
import type { Profiler } from '../../src/gpu/profiler.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { makeTexture } from '../../src/gpu/textures.ts';
import { BodyPool } from '../../src/render/BodyPool.ts';
import { SunShadow } from '../../src/render/SunShadow.ts';
import noiseCode from '../../src/shaders/noise.wgsl?raw';
import type { World } from '../../src/sim/World.ts';
import sceneCode from './scene.wgsl?raw';

const GRID = 620 * 900 * 6;
const COLOR: GPUTextureFormat = 'rgba16float';
const DEPTH: GPUTextureFormat = 'depth32float';

export interface Landing { texture: GPUTexture; window: [number, number, number] }

export class LabScene {
  readonly camera = new PerspectiveCamera(55, 1, 0.05, 20000);
  readonly sun = new Vector3(-0.6, 0.2, -0.77).normalize();
  readonly illuminance: [number, number, number] = [4.8, 3.4, 1.7];
  readonly ambient: [number, number, number] = [0.69, 0.9, 1.25];
  readonly shadow: SunShadow;
  color!: GPUTexture;
  motion!: GPUTexture;
  depthScene!: GPUTexture;
  depthWater!: GPUTexture;
  readonly viewProj = new Matrix4();
  readonly jittered = new Matrix4();
  jitter: [number, number] = [0, 0];
  width = 0;
  height = 0;
  /** Per body: x = water level around it, y = wetness 0..1. */
  readonly wetness = new Float32Array(512 * 4);
  private frame = 0;
  private dry!: GPUTexture;
  private dryMotion!: GPUTexture;
  private readonly params: UniformStruct<any>;
  private readonly sampler: GPUSampler;
  private readonly wetnessBuffer: GPUBuffer;
  private readonly empty: GPUTexture;
  private readonly pipes: Record<'sky' | 'sand' | 'stone' | 'water', { pipeline: GPURenderPipeline; bindings: number[] }>;
  private readonly names: Map<number, string>;

  constructor(private readonly device: GPUDevice, private readonly world: World) {
    this.params = new UniformStruct(device, 'Scene', {
      viewProj: 'mat4x4f', invViewProj: 'mat4x4f', shadow0: 'mat4x4f', shadow1: 'mat4x4f',
      eye: 'vec3f', time: 'f32', sun: 'vec3f', yaw: 'f32', illuminance: 'vec3f', fan: 'f32', ambient: 'vec3f', driftMix: 'f32',
      size: 'vec2f', shadowExtents: 'vec2f', window: 'vec3f', frame: 'f32',
    });
    this.shadow = new SunShadow(device, 3072, world.pool);
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.wetnessBuffer = device.createBuffer({ label: 'lab.wetness', size: this.wetness.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.empty = makeTexture(device, { label: 'lab.noLanding', width: 1, format: 'rgba16float' });
    this.camera.coordinateSystem = WebGPUCoordinateSystem;
    (this.camera as unknown as { _reversedDepth: boolean })._reversedDepth = true;

    const code = this.params.wgsl + noiseCode + SunShadow.wgsl + sceneCode;
    this.names = new Map([...sceneCode.matchAll(/@group\(0\) @binding\((\d+)\) var(?:<[^>]+>)? (\w+)/g)].map((m) => [+m[1], m[2]]));
    const module = compileModule(device, 'lab.scene', code);
    const pipe = (name: string, bindings: number[], depth: boolean, buffers: GPUVertexBufferLayout[] = []) => ({
      bindings,
      pipeline: device.createRenderPipeline({
        label: `lab.${name}`, layout: 'auto',
        vertex: { module, entryPoint: `${name}_vs`, buffers },
        fragment: { module, entryPoint: `${name}_fs`, targets: [{ format: COLOR }, { format: COLOR }] },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format: DEPTH, depthWriteEnabled: depth, depthCompare: 'greater-equal' },
      }),
    });
    this.pipes = {
      sky: pipe('sky', [0], false),
      sand: pipe('sand', [0, 1, 2, 6, 7, 8, 9], true),
      stone: pipe('stone', [0, 8, 12, 13], true, [BodyPool.vertexLayout]),
      water: pipe('water', [0, 1, 2, 3, 4, 5, 8, 9, 10, 11], true),
    };
  }

  resize(width: number, height: number): void {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    for (const t of [this.dry, this.dryMotion, this.color, this.motion, this.depthScene, this.depthWater]) t?.destroy();
    const target = (label: string, format: GPUTextureFormat) => makeTexture(this.device, { label, width, height, format, renderable: true, storage: false });
    this.dry = target('lab.dry', COLOR);
    this.dryMotion = target('lab.dryMotion', COLOR);
    this.color = target('lab.color', COLOR);
    this.motion = target('lab.motion', COLOR);
    this.depthScene = target('lab.depthScene', DEPTH);
    this.depthWater = target('lab.depthWater', DEPTH);
  }

  look(position: [number, number, number], target: [number, number, number], fov = 55): void {
    this.camera.position.set(...position);
    this.camera.fov = fov;
    this.camera.lookAt(new Vector3(...target));
  }

  /**
   * Sun after the former App.setSun formulas. The sky light is calibrated to the look
   * targets (docs/notes/look-targets.md 3.2): at 10 degrees dry sand in shadow keeps 0.18,
   * 0.32 and 0.58 of its lit red, green and blue, and the sky 10 degrees up is 0.4, 1.0 and 2.5
   * times as bright as lit sand. `skyGain` scales the sky light for other tests.
   */
  setSun(elevation: number, azimuth: number, skyGain = 1): void {
    const e = (elevation * Math.PI) / 180;
    const a = (azimuth * Math.PI) / 180;
    this.sun.set(Math.cos(e) * Math.cos(a), Math.sin(e), Math.cos(e) * Math.sin(a));
    const up = Math.max(0.02, Math.sin(e));
    const m = 1 / (up + 0.15 * (Math.max(elevation, 0) + 3.885) ** -1.253);
    const t = (k: number): number => 12 * Math.exp(-k * m) * Math.min(1, Math.max(0, elevation + 1));
    Object.assign(this.illuminance, [t(0.17), t(0.235), t(0.36)]);
    const sky = (0.35 + up) * skyGain;
    Object.assign(this.ambient, [0.34 * sky, 0.53 * sky, 0.78 * sky]);
  }

  /** `jitter` in pixels, as the app offsets its camera for the temporal filter. */
  updateCamera(jitter: [number, number] = [0, 0]): void {
    const { camera, width, height } = this;
    camera.aspect = width / height;
    camera.clearViewOffset();
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    this.viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    camera.setViewOffset(width, height, jitter[0], jitter[1], width, height);
    camera.updateProjectionMatrix();
    this.jittered.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.jitter = jitter;
  }

  encode(encoder: GPUCommandEncoder, landing: Landing | null, profiler?: Profiler): void {
    const { device, world, camera, shadow, width, height } = this;
    const forward = camera.getWorldDirection(new Vector3());
    shadow.encode(encoder, this.sun, camera.position, forward, world.sand.height.read, world.sand.detail, profiler);
    const steep = Math.abs(forward.y) > 0.55;
    device.queue.writeBuffer(this.wetnessBuffer, 0, this.wetness);
    this.params.set({
      viewProj: this.jittered, invViewProj: this.jittered.clone().invert(), shadow0: shadow.matrices[0], shadow1: shadow.matrices[1],
      eye: camera.position, time: world.time, sun: this.sun, yaw: Math.atan2(forward.z, forward.x), fan: steep ? Math.PI : Math.min(Math.PI, ((camera.fov * camera.aspect * Math.PI) / 180) * 0.75),
      illuminance: this.illuminance, ambient: this.ambient, driftMix: world.water.driftMix, size: [width, height], shadowExtents: shadow.extents,
      window: landing?.window ?? [0, 0, 0], frame: this.frame++ % 64,
    }).flush();
    const w = world.water;
    const res: Record<string, Resource> = {
      S: this.params, smp: this.sampler, surf: w.surface, slopes: w.slope, foamTex: w.foam.read, drift: w.drift.read,
      heights: world.sand.height.read, states: world.sand.state.read, shadowMap: shadow.texture, landing: landing?.texture ?? this.empty,
      sceneColor: this.dry, sceneDepth: this.depthScene, M: world.pool.matrices, wetness: this.wetnessBuffer,
    };
    const draw = (pass: GPURenderPassEncoder, name: keyof LabScene['pipes']): void => {
      const { pipeline, bindings } = this.pipes[name];
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: bindings.map((binding) => ({ binding, resource: toBinding(res[this.names.get(binding)!]) })) }));
    };
    const clear = [0, 0, 0, 0];
    const opaque = encoder.beginRenderPass({
      label: 'lab.opaque', ...(profiler?.pass('lab.opaque') as object),
      colorAttachments: [this.dry, this.dryMotion].map((t) => ({ view: t.createView(), loadOp: 'clear' as const, storeOp: 'store' as const, clearValue: clear })),
      depthStencilAttachment: { view: this.depthScene.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
    });
    draw(opaque, 'sky');
    opaque.draw(3);
    draw(opaque, 'sand');
    opaque.draw(GRID);
    draw(opaque, 'stone');
    world.pool.bindGeometry(opaque);
    for (const b of world.pool.bodies) if (b.visible) BodyPool.draw(opaque, b.shape.lods[0], b.slot);
    opaque.end();
    encoder.copyTextureToTexture({ texture: this.dry }, { texture: this.color }, [width, height]);
    encoder.copyTextureToTexture({ texture: this.dryMotion }, { texture: this.motion }, [width, height]);
    const sea = encoder.beginRenderPass({
      label: 'lab.sea', ...(profiler?.pass('lab.sea') as object),
      colorAttachments: [this.color, this.motion].map((t) => ({ view: t.createView(), loadOp: 'load' as const, storeOp: 'store' as const })),
      depthStencilAttachment: { view: this.depthWater.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
    });
    draw(sea, 'water');
    sea.draw(GRID);
    sea.end();
  }
}
