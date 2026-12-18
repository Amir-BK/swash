/**
 * Everything that flies: splashes, drops torn from breakers, mist, drips and thrown sand.
 *
 * The particles live on the GPU. Every frame the survivors and the newcomers are written into
 * a second buffer, so moving and drawing cost what is really in the air and nothing when it is
 * empty. Two sources feed them: bursts ordered by the CPU, and the water simulation itself
 * (breaking crests, water slammed against stones). What lands leaves marks in `landing`.
 */
import { Matrix4, Vector3 } from 'three/webgpu';
import { DOMAIN, type SprayBurst, type Vec3 } from '../../app/contracts.ts';
import { compileModule, Kernel, renderPipeline, toBinding, type KernelGroup, type Resource } from '../../gpu/kernel.ts';
import type { Profiler } from '../../gpu/profiler.ts';
import { Readback } from '../../gpu/readback.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import { makeTexture } from '../../gpu/textures.ts';
import noiseCode from '../../shaders/noise.wgsl?raw';
import commonCode from './common.wgsl?raw';
import dropsCode from './drops.wgsl?raw';
import landingCode from './landing.wgsl?raw';
import landingSampleCode from './landing-sample.wgsl?raw';
import lightCode from './light.wgsl?raw';
import { phaseTexture } from './optics.ts';
import simCode from './sim.wgsl?raw';
import { veilTexture } from './veil.ts';
import { MAX_SHEETS, MAX_ORDERS, ORDER_FLOATS, SHEET_FLOATS, Splashes } from './splash.ts';

type Rgb = readonly [number, number, number];

export interface SprayInputs {
  /** World.water: surface rg32float, flow and slope (including the roller) rgba16float. */
  water: { surface: GPUTexture; flow: GPUTexture; slope: GPUTexture };
  /** World.sand.height.read */
  sandHeight: GPUTexture;
  /** World.sand.state.read: moisture in r decides how thrown sand looks and holds together. Dry when absent. */
  sandState?: GPUTexture;
  /** World.solids.texture */
  solids: GPUTexture;
  /** World.time in seconds. */
  time: number;
  /** Wind 10 m above the ground along x and z in m/s. */
  wind: readonly [number, number];
  /** The viewer: more and finer spray close by, and the landing map follows. */
  eye: Vec3;
  forward: Vec3;
}

export interface SprayTargets {
  /** rgba16float, is blended onto. */
  color: GPUTexture;
  /** rgba16float, only alpha is touched: plus 8 where drops hide the history. Optional. */
  motion?: GPUTexture;
  /** depth32float, reversed. depthScene may be larger than the picture: pixel (0, 0) is texel `sceneOffset` of it. */
  depthScene: GPUTexture;
  sceneOffset?: [number, number];
  depthWater: GPUTexture;
}

export interface SprayCamera {
  /** The matrix the targets were drawn with, jitter included. */
  viewProj: Matrix4;
  position: Vec3;
}

export interface SprayLight {
  /** Unit vector towards the sun. */
  sun: Vec3;
  /** Illuminance of the sun in 10 klx. */
  illuminance: Rgb;
  /** Irradiance of the sky on level ground in 10 klx. */
  ambient: Rgb;
  /** Mean radiance of beach and water around the drops; estimated from the light when absent. */
  ground?: Rgb;
  shadow?: { texture: GPUTexture; matrices: readonly Matrix4[]; extents: readonly [number, number] };
}

export interface SprayOptions {
  /** Most particles in the air at once, 48 bytes each and twice. */
  capacity?: number;
  /** Pixels and metres of the landing map. */
  landingSize?: number;
  landingExtent?: number;
  timing?: boolean;
}

const COLOR: GPUTextureFormat = 'rgba16float';
/** Share of the sunlight the clouds of sand let through. */
const SHADE: GPUTextureFormat = 'r8unorm';
const RINGS = 3072;
const SPECKS = 5120;
const GRID = 256;
/** 160 x 14 quads for a crown, the same number reads as 28 x 80 for a jet. */
const SHEET_VERTICES = 160 * 14 * 6;
/** Frames that a counter needs at most to travel back to the CPU. */
const LATENCY = 8;
/** Seconds after the last sheaf of sand that its clouds may still throw shadows (they live 4 s, few fly longer than 3). */
const SHEAF_LIFE = 3;
type DrawName = 'drop' | 'sheet' | 'shade' | 'shadow';

export class Spray {
  readonly capacity: number;
  /** Ring slope xz, foam, wetness in a window around the viewer. */
  readonly landing: { texture: GPUTexture; window: [number, number, number] };
  /** Sampling function for the landing map, see landing-sample.wgsl. */
  static readonly landingWgsl: string = landingSampleCode;
  /** Scales the spray that the surf makes on its own, 0 turns it off. */
  surfGain = 1;
  /** Seconds that the virtual shutter stays open, sets the length of the streaks. */
  shutter = 1 / 110;

  private readonly splashes: Splashes;
  private readonly frame: UniformStruct<any>;
  private readonly view: UniformStruct<any>;
  private readonly land: UniformStruct<any>;
  private readonly pool: [GPUBuffer, GPUBuffer];
  private readonly counts: GPUBuffer;
  private readonly args: GPUBuffer;
  private readonly landings: GPUBuffer;
  private readonly orders: GPUBuffer;
  private readonly sheets: GPUBuffer;
  private readonly readback: Readback;
  private readonly sampler: GPUSampler;
  private readonly tiling: GPUSampler;
  private readonly phase: GPUTexture;
  private readonly veil: GPUTexture;
  private readonly noShadow: GPUTexture;
  private readonly dryState: GPUTexture;
  /** Half size copy of the scene for refraction. */
  private background: GPUTexture | null = null;
  private backgroundView: GPUTextureView | null = null;
  /** How much sunlight the clouds of sand let through, per pixel, gathered before it is taken from the scene once. */
  private shadeMap: GPUTexture | null = null;
  private shadeView: GPUTextureView | null = null;
  private readonly landingView: GPUTextureView;
  private readonly _eye = new Vector3();
  private readonly _forward = new Vector3();
  private readonly _right = new Vector3();
  private readonly _up = new Vector3();
  private readonly _depth = new Vector3();
  private readonly _views = new WeakMap<GPUTexture, GPUTextureView>();
  private readonly copyPipeline: () => GPURenderPipeline;
  private surface: GPUTexture | null = null;
  private sandHeight: GPUTexture | null = null;
  private readonly inverse = new Matrix4();
  /** World time of the last step and of the last sheaf of sand that was thrown. */
  private clock = 0;
  private lastSheaf = -99;
  private readonly kernels: Record<'begin' | 'move' | 'emit' | 'surf' | 'finish', Kernel>;
  private readonly marks: Record<'ring' | 'speck', () => GPURenderPipeline>;
  private readonly draws = new Map<string, () => GPURenderPipeline>();
  private readonly groups = new Map<string, GPUBindGroup | KernelGroup>();
  private readonly ids = new WeakMap<object, number>();
  private nextId = 1;
  private index = 0;
  private flip = 0;
  private lastOrder = -99;
  private lastLanding = -99;
  private landed = -1;
  private landingDrawn = -99;
  private readonly lastEye = new Vector3(NaN, 0, 0);
  private readonly eyeVelocity = new Vector3();

  constructor(private readonly device: GPUDevice, options: SprayOptions = {}) {
    this.capacity = options.capacity ?? 49152;
    this.splashes = new Splashes(Math.min(12000, this.capacity >> 1));
    const size = options.landingSize ?? 2048;
    this.landing = {
      texture: makeTexture(device, { label: 'spray.landing', width: size, format: COLOR, renderable: true, storage: false }),
      window: [0, 0, options.landingExtent ?? 9],
    };
    this.landingView = this.landing.texture.createView();
    const { STORAGE, COPY_SRC, COPY_DST, INDIRECT } = GPUBufferUsage;
    const buffer = (label: string, bytes: number, usage: number): GPUBuffer => device.createBuffer({ label: `spray.${label}`, size: bytes, usage });
    this.pool = [buffer('a', this.capacity * 48, STORAGE | COPY_SRC), buffer('b', this.capacity * 48, STORAGE | COPY_SRC)];
    this.counts = buffer('counts', 16, STORAGE | COPY_SRC | COPY_DST);
    this.args = buffer('args', 64, STORAGE | INDIRECT | COPY_SRC);
    this.landings = buffer('landings', (RINGS + SPECKS) * 16, STORAGE);
    this.orders = buffer('orders', MAX_ORDERS * ORDER_FLOATS * 4, STORAGE | COPY_DST);
    this.sheets = buffer('sheets', MAX_SHEETS * SHEET_FLOATS * 4, STORAGE | COPY_DST);
    this.readback = new Readback(device, 16, 'spray.counts', 5);
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.tiling = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat' });
    this.phase = phaseTexture(device);
    this.veil = veilTexture(device);
    this.noShadow = device.createTexture({ label: 'spray.noShadow', size: [1, 1, 2], format: 'depth32float', usage: GPUTextureUsage.TEXTURE_BINDING });
    this.dryState = makeTexture(device, { label: 'spray.dryState', width: 1, format: 'rgba16float', storage: false });

    this.frame = new UniformStruct(device, 'SprayFrame', {
      eye: 'vec3f', dt: 'f32', window: 'vec3f', time: 'f32', wind: 'vec2f', domain: 'f32', gain: 'f32',
      capacity: 'u32', ringCapacity: 'u32', speckCapacity: 'u32', seed: 'u32', orderCount: 'u32', orderTotal: 'u32', grid: 'u32',
    });
    this.view = new UniformStruct(device, 'SprayView', {
      viewProj: 'mat4x4f', invViewProj: 'mat4x4f', shadow0: 'mat4x4f', shadow1: 'mat4x4f', eye: 'vec3f', focal: 'f32', sun: 'vec3f', shutter: 'f32',
      illuminance: 'vec3f', reactive: 'f32', ambient: 'vec3f', time: 'f32', ground: 'vec3f', right: 'vec3f', up: 'vec3f', eyeVelocity: 'vec3f',
      lens: 'vec2f', size: 'vec2f', shadowExtents: 'vec2f', sceneOffset: 'vec2f', domain: 'f32',
    });
    this.land = new UniformStruct(device, 'SprayLandingFrame', { window: 'vec3f', time: 'f32', ringCapacity: 'u32' });

    const sim = this.frame.wgsl + commonCode + simCode;
    const kernel = (entry: string): Kernel => new Kernel(device, { label: `spray.${entry}`, code: sim, entry: `spray_${entry}` });
    this.kernels = { begin: kernel('begin'), move: kernel('move'), emit: kernel('emit'), surf: kernel('surf'), finish: kernel('finish') };

    const module = compileModule(device, 'spray.landing', this.land.wgsl + noiseCode + commonCode + landingCode);
    const mark = (name: string): (() => GPURenderPipeline) => renderPipeline(device, {
      label: `spray.${name}`, layout: 'auto', vertex: { module, entryPoint: `spray_${name}_vs` }, primitive: { topology: 'triangle-strip' },
      fragment: { module, entryPoint: `spray_${name}_fs`, targets: [{ format: COLOR, blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { operation: 'max', srcFactor: 'one', dstFactor: 'one' } } }] },
    });
    this.marks = { ring: mark('ring'), speck: mark('speck') };
    const draw = this.drawModule();
    this.copyPipeline = renderPipeline(device, { label: 'spray.copy', layout: 'auto', vertex: { module: draw, entryPoint: 'spray_copy_vs' }, fragment: { module: draw, entryPoint: 'spray_copy_fs', targets: [{ format: COLOR }] } });
    // All of them now, so that they compile on the side while the page loads (gpu/kernel.ts).
    for (const motion of [true, false]) for (const name of ['drop', 'sheet', 'shade', 'shadow'] as const) this.later(name, motion);
  }

  /** Particles in the air, about two frames old. */
  get alive(): number {
    const l = this.readback.latest;
    return l ? Math.min(new Uint32Array(l)[0], this.capacity) : 0;
  }

  /** True while there is something to draw. */
  get active(): boolean { return this.alive > 0 || this.splashes.busy || this.index - this.lastOrder < LATENCY; }

  burst(b: SprayBurst): void { this.splashes.add(b); }

  /** Removes everything, for resets and camera cuts in time. */
  clear(): void {
    this.splashes.clear();
    this.device.queue.writeBuffer(this.counts, 0, new Uint32Array(4));
  }

  /** Makes captures repeatable. */
  setRandom(random: () => number): void { this.splashes.random = random; }

  private drawModule(): GPUShaderModule {
    return compileModule(this.device, 'spray.draw', this.view.wgsl + noiseCode + commonCode + lightCode + dropsCode);
  }

  private pipeline(name: DrawName, motion: boolean): GPURenderPipeline { return this.later(name, motion)(); }

  private later(name: DrawName, motion: boolean): () => GPURenderPipeline {
    // The shade map has no motion target.
    if (name === 'shade') motion = false;
    const key = `${name}${motion}`;
    let p = this.draws.get(key);
    if (p) return p;
    const module = this.drawModule();
    const rgb = GPUColorWrite.RED | GPUColorWrite.GREEN | GPUColorWrite.BLUE;
    const keepAlpha: GPUBlendComponent = { srcFactor: 'zero', dstFactor: 'one' };
    // The clouds' shadows multiply what light they let through into the shade map; the shadow multiplies the scene
    // once with it; everything else is premultiplied colour over it.
    const multiply: GPUBlendComponent = { srcFactor: 'dst', dstFactor: 'zero' };
    const targets: GPUColorTargetState[] = [name === 'shade'
      ? { format: SHADE, writeMask: GPUColorWrite.RED, blend: { color: multiply, alpha: keepAlpha } }
      : name === 'shadow'
        ? { format: COLOR, writeMask: rgb, blend: { color: multiply, alpha: keepAlpha } }
        : { format: COLOR, writeMask: rgb, blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: keepAlpha } }];
    if (motion && name !== 'shade') {
      targets.push(name === 'shadow' ? { format: COLOR, writeMask: 0 }
        : { format: COLOR, writeMask: GPUColorWrite.ALPHA, blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } } });
    }
    p = renderPipeline(this.device, {
      label: `spray.${name}`, layout: 'auto', vertex: { module, entryPoint: `spray_${name}_vs` },
      fragment: { module, entryPoint: `spray_${name}_fs`, targets },
      primitive: { topology: name === 'sheet' ? 'triangle-list' : 'triangle-strip' },
    });
    this.draws.set(key, p);
    return p;
  }

  private id(o: object): number {
    let i = this.ids.get(o);
    if (!i) this.ids.set(o, (i = this.nextId++));
    return i;
  }

  /** Bind groups are kept per combination of resources; a resize simply makes new ones. */
  private bind<T extends GPUBindGroup | KernelGroup>(name: string, resources: readonly Resource[], make: () => T): T {
    const key = name + resources.map((r) => this.id(r)).join('.');
    let g = this.groups.get(key) as T | undefined;
    if (!g) {
      if (this.groups.size > 96) this.groups.clear();
      this.groups.set(key, (g = make()));
    }
    return g;
  }

  /**
   * Moves and emits. Call once per simulated frame after World.step() in the same encoder,
   * then call the returned function after queue.submit().
   */
  step(encoder: GPUCommandEncoder, dt: number, inputs: SprayInputs, profiler?: Profiler): () => void {
    const { device, splashes, kernels: k, frame: F, capacity, landing } = this;
    if (dt <= 0) return () => undefined;
    const step = Math.min(dt, 0.05);
    const { eye, forward } = inputs;
    if (!Number.isNaN(this.lastEye.x)) {
      this.eyeVelocity.set(eye.x, eye.y, eye.z).sub(this.lastEye).divideScalar(dt);
      if (this.eyeVelocity.length() > 15) this.eyeVelocity.set(0, 0, 0);
    }
    this.lastEye.set(eye.x, eye.y, eye.z);

    splashes.collect(step);
    if (splashes.total > 0) {
      device.queue.writeBuffer(this.orders, 0, splashes.orders, 0, splashes.orderCount * ORDER_FLOATS);
      this.lastOrder = this.index;
    }
    this.clock = inputs.time;
    if (splashes.sheaves > 0) this.lastSheaf = inputs.time;
    if (splashes.sheetCount > 0) device.queue.writeBuffer(this.sheets, 0, splashes.sheets, 0, splashes.sheetCount * SHEET_FLOATS);

    const [, , extent] = landing.window;
    const texel = extent / landing.texture.width;
    const flat = Math.hypot(forward.x, forward.z) || 1;
    const ahead = extent * 0.27;
    const window: [number, number, number] = [
      Math.round((eye.x + (forward.x / flat) * ahead) / texel / 32) * texel * 32,
      Math.round((eye.z + (forward.z / flat) * ahead) / texel / 32) * texel * 32, extent,
    ];
    const moved = window[0] !== landing.window[0] || window[1] !== landing.window[1];
    landing.window = window;

    F.set({
      eye, dt: step, window, time: inputs.time, wind: inputs.wind as unknown as number[], domain: DOMAIN, gain: this.surfGain,
      capacity, ringCapacity: RINGS, speckCapacity: SPECKS, seed: (this.index * 7919) >>> 0, orderCount: splashes.orderCount, orderTotal: splashes.total, grid: GRID,
    }).flush();

    const source = this.pool[this.flip];
    const dest = this.pool[1 - this.flip];
    const { surface, flow, slope } = inputs.water;
    this.surface = surface;
    this.sandHeight = inputs.sandHeight;
    const sandState = inputs.sandState ?? this.dryState;
    const all: Record<string, Resource> = {
      F, source, dest, counts: this.counts, args: this.args, landings: this.landings, orders: this.orders, smp: this.sampler,
      surface, flow, slope, solids: inputs.solids, sand: inputs.sandHeight, sandState,
    };
    const key = [source, surface, flow, slope, inputs.solids, inputs.sandHeight, sandState];
    const group = (name: keyof Spray['kernels']): KernelGroup => this.bind(name, key, () => k[name].group(all));
    const busy = this.active;

    const pass = encoder.beginComputePass({ label: 'spray.sim', ...profiler?.pass('spray.sim') });
    k.begin.dispatch(pass, group('begin'), 1);
    if (busy) {
      pass.setPipeline(k.move.pipeline);
      pass.setBindGroup(0, group('move').value);
      pass.dispatchWorkgroupsIndirect(this.args, 0);
    }
    if (splashes.total > 0) k.emit.dispatch(pass, group('emit'), splashes.total);
    if (this.surfGain > 0) k.surf.dispatch(pass, group('surf'), GRID, GRID);
    k.finish.dispatch(pass, group('finish'), 1);
    pass.end();
    this.flip = 1 - this.flip;

    this.drawLanding(encoder, inputs.time, moved, profiler);
    const read = this.readback.copy(encoder, this.counts, this.index);
    this.index++;
    return () => read?.();
  }

  private drawLanding(encoder: GPUCommandEncoder, time: number, moved: boolean, profiler?: Profiler): void {
    const l = this.readback.latest;
    if (l) {
      const n = new Uint32Array(l);
      const landed = n[1] + n[2];
      if (landed !== this.landed) { this.landed = landed; this.lastLanding = time; }
    }
    const since = time - this.lastLanding;
    // Rings need every frame; afterwards only the specks dry, slowly.
    const due = since < 1.6 || (since < 66 && (moved || time - this.landingDrawn > 0.4));
    if (!due) return;
    this.landingDrawn = time;
    this.land.set({ window: this.landing.window, time, ringCapacity: RINGS }).flush();
    const pass = encoder.beginRenderPass({
      label: 'spray.landing', ...(profiler?.pass('spray.landing') as object),
      colorAttachments: [{ view: this.landingView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
    });
    for (const [name, offset] of [['ring', 32], ['speck', 48]] as const) {
      const pipeline = this.marks[name]();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, this.bind(name, [], () => this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: this.land.buffer } }, { binding: 1, resource: { buffer: this.landings } }],
      })));
      pass.drawIndirect(this.args, offset);
    }
    pass.end();
  }

  private viewOf(t: GPUTexture): GPUTextureView {
    let v = this._views.get(t);
    if (!v) this._views.set(t, (v = t.createView()));
    return v;
  }

  /** Draws onto the finished water image, before anything that filters over time. */
  draw(encoder: GPUCommandEncoder, targets: SprayTargets, camera: SprayCamera, light: SprayLight, profiler?: Profiler): void {
    if (!this.active || !this.surface || !this.sandHeight) return;
    const { view: V, surface, sandHeight } = this;
    const m = camera.viewProj.elements;
    const eye = this._eye.set(camera.position.x, camera.position.y, camera.position.z);
    const forward = this._forward.set(m[3], m[7], m[11]).normalize();
    const right = this._right.set(m[0], m[4], m[8]);
    right.addScaledVector(forward, -right.dot(forward));
    const up = this._up.set(m[1], m[5], m[9]);
    up.addScaledVector(forward, -up.dot(forward));
    const depth = this._depth.set(m[2], m[6], m[10]);
    const size = [targets.color.width, targets.color.height];
    const { sun, illuminance: E, ambient: A, shadow } = light;
    const ground = light.ground ?? ([0.30, 0.265, 0.205].map((albedo, i) => (albedo * (E[i] * Math.max(sun.y, 0) + A[i])) / Math.PI) as unknown as Rgb);
    V.set({
      viewProj: camera.viewProj, invViewProj: this.inverse.copy(camera.viewProj).invert(), eye, focal: up.length() * size[1] * 0.5, sun, shutter: this.shutter, illuminance: E, reactive: 8, ambient: A, ground,
      right: right.normalize(), up: up.normalize(), eyeVelocity: this.eyeVelocity, lens: [depth.dot(forward), depth.dot(eye) + m[14]], size,
      domain: DOMAIN, sceneOffset: targets.sceneOffset ?? [0, 0], shadowExtents: shadow ? shadow.extents : [0, 0], ...(shadow ? { shadow0: shadow.matrices[0], shadow1: shadow.matrices[1] } : {}),
    }).flush();

    const background = this.copyScene(encoder, targets.color, profiler);
    const particles = this.pool[this.flip];
    const shadowMap = shadow?.texture ?? this.noShadow;
    const common: Record<number, Resource> = {
      0: V, 1: particles, 2: this.phase, 3: this.sampler, 4: shadowMap, 5: targets.depthScene, 6: targets.depthWater, 7: this.sheets, 8: background, 9: surface, 10: this.veil, 11: this.tiling, 12: sandHeight,
    };
    const shading = this.clock - this.lastSheaf < SHEAF_LIFE;
    const shadeMap = shading ? this.shades(targets.color) : null;
    if (shadeMap) common[13] = shadeMap;
    const key = [particles, shadowMap, targets.depthScene, targets.depthWater, background, surface, sandHeight, ...(shadeMap ? [shadeMap] : [])];
    if (shadeMap) {
      // The clouds' shadows first, into their own map: there they may overlap without getting darker than shade.
      const shade = this.pipeline('shade', false);
      const pass = encoder.beginRenderPass({
        label: 'spray.shade', ...(profiler?.pass('spray.shade') as object),
        colorAttachments: [{ view: this.shadeView!, loadOp: 'clear', clearValue: { r: 1, g: 1, b: 1, a: 1 }, storeOp: 'store' }],
      });
      pass.setPipeline(shade);
      pass.setBindGroup(0, this.bind('shade', key, () => this.device.createBindGroup({
        layout: shade.getBindGroupLayout(0),
        entries: [0, 1, 3, 4, 5, 6, 9, 12].map((binding) => ({ binding, resource: shadowMap === common[binding] ? shadowMap.createView({ dimension: '2d-array' }) : toBinding(common[binding]) })),
      })));
      pass.drawIndirect(this.args, 16);
      pass.end();
    }
    const pass = encoder.beginRenderPass({
      label: 'spray.draw', ...(profiler?.pass('spray.draw') as object),
      colorAttachments: [targets.color, ...(targets.motion ? [targets.motion] : [])].map((t) => ({ view: this.viewOf(t), loadOp: 'load' as const, storeOp: 'store' as const })),
    });
    const use = (name: DrawName, bindings: number[]): void => {
      const pipeline = this.pipeline(name, !!targets.motion);
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, this.bind(`${name}${!!targets.motion}`, key, () => this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: bindings.map((binding) => ({ binding, resource: shadowMap === common[binding] ? shadowMap.createView({ dimension: '2d-array' }) : toBinding(common[binding]) })),
      })));
    };
    if (shadeMap) {
      use('shadow', [0, 13]);
      pass.draw(3);
    }
    if (this.splashes.sheetCount > 0) {
      use('sheet', [0, 3, 4, 5, 6, 7, 8, 9]);
      pass.draw(SHEET_VERTICES, this.splashes.sheetCount);
    }
    use('drop', [0, 1, 2, 3, 4, 5, 6, 8, 9, 10, 11]);
    pass.drawIndirect(this.args, 16);
    pass.end();
  }

  /** The shade map as large as the picture. */
  private shades(color: GPUTexture): GPUTexture {
    let t = this.shadeMap;
    if (!t || t.width !== color.width || t.height !== color.height) {
      t?.destroy();
      this.shadeMap = t = makeTexture(this.device, { label: 'spray.shadeMap', width: color.width, height: color.height, format: SHADE, renderable: true, storage: false });
      this.shadeView = t.createView();
    }
    return t;
  }

  /** Drops and films show the scene behind them; they cannot read the target they draw to. */
  private copyScene(encoder: GPUCommandEncoder, color: GPUTexture, profiler?: Profiler): GPUTexture {
    const width = Math.max(1, color.width >> 1);
    const height = Math.max(1, color.height >> 1);
    let b = this.background;
    if (!b || b.width !== width || b.height !== height) {
      b?.destroy();
      this.background = b = makeTexture(this.device, { label: 'spray.background', width, height, format: COLOR, renderable: true, storage: false });
      this.backgroundView = b.createView();
    }
    const pass = encoder.beginRenderPass({ label: 'spray.copy', ...(profiler?.pass('spray.copy') as object), colorAttachments: [{ view: this.backgroundView!, loadOp: 'clear', storeOp: 'store' }] });
    const copy = this.copyPipeline();
    pass.setPipeline(copy);
    pass.setBindGroup(0, this.bind('copy', [color], () => this.device.createBindGroup({ layout: copy.getBindGroupLayout(0), entries: [{ binding: 0, resource: this.viewOf(color) }, { binding: 1, resource: this.sampler }] })));
    pass.draw(3);
    pass.end();
    return b;
  }

  destroy(): void {
    this.background?.destroy();
    this.shadeMap?.destroy();
    for (const b of [...this.pool, this.counts, this.args, this.landings, this.orders, this.sheets]) b.destroy();
    for (const t of [this.landing.texture, this.phase, this.veil, this.noShadow, this.dryState]) t.destroy();
  }
}
