/** Water on the lens: film, running drops and mist. See lens.wgsl. */
import type { PerspectiveCamera } from 'three/webgpu';
import { compileModule, Kernel, toBinding, type KernelGroup, type Resource } from '../../gpu/kernel.ts';
import type { Profiler } from '../../gpu/profiler.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import { makeTexture, PingPong } from '../../gpu/textures.ts';
import { DropField } from './drops.ts';
import type { UnderFrame } from './frame.ts';
import lensCode from './lens.wgsl?raw';
import type { Medium } from './Medium.ts';
import waterlineCode from './waterline.wgsl?raw';

const FILM: [number, number] = [384, 128];
/** Rows of the height field; the glass is too blurred to need more at any resolution. */
const ROWS = 540;
const MIPS = 7;
const DROP_BYTES = 32;
/** Seconds after which the film and the mist are gone. */
const FILM_LIFE = 3;
/** Fastest film in picture heights per second, see lens.wgsl. */
const FASTEST = 1.7;

type Entry = 'makeNoise' | 'filmStep' | 'height' | 'slopes' | 'spreadX' | 'spreadY' | 'shrink' | 'lens';

export class Lens {
  readonly drops = new DropField();
  /** Seconds since any part of the lens was under water. */
  age = 1e3;
  /** 0..1: part of the sunlight that reaches the camera. Set it to 0 when the sun is hidden or below the horizon. */
  sunSeen = 1;
  private readonly params;
  private readonly film: PingPong;
  private readonly noise: GPUTexture;
  private readonly kernels: Record<Entry, Kernel>;
  private readonly splat: GPURenderPipeline;
  private readonly smp: GPUSampler;
  private readonly rep: GPUSampler;
  private readonly dropBuffer: GPUBuffer;
  private field: PingPong | null = null;
  private blurred: GPUTexture | null = null;
  private levels: GPUTextureView[] = [];
  private out: GPUTexture | null = null;
  private running = false;
  private noisy = false;
  private readonly groups = new Map<string, GPUBindGroup | KernelGroup>();
  private readonly views = new WeakMap<GPUTexture, GPUTextureView>();
  private readonly ids = new WeakMap<object, number>();
  private nextId = 1;

  constructor(private readonly device: GPUDevice, private readonly frame: UnderFrame, private readonly medium: Medium) {
    this.params = new UniformStruct(device, 'LensFrame', {
      down: 'vec2f', salt: 'vec2f', aspect: 'f32', dt: 'f32', time: 'f32', fill: 'f32', drain: 'f32', opening: 'f32', probed: 'f32', sunSeen: 'f32', filmy: 'f32',
    });
    const code = `${frame.wgsl}${this.params.wgsl}${waterlineCode}\n${lensCode}`;
    const k = (entry: Entry) => new Kernel(device, { label: `under.${entry}`, code, entry });
    this.kernels = { makeNoise: k('makeNoise'), filmStep: k('filmStep'), height: k('height'), slopes: k('slopes'), spreadX: k('spreadX'), spreadY: k('spreadY'), shrink: k('shrink'), lens: k('lens') };
    this.film = new PingPong(device, { label: 'under.film', width: FILM[0], height: FILM[1], format: 'rgba16float' });
    this.noise = makeTexture(device, { label: 'under.noise', width: 256, format: 'rgba16float' });
    this.smp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
    this.rep = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat' });
    this.dropBuffer = device.createBuffer({ label: 'under.drops', size: this.drops.capacity * DROP_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const module = compileModule(device, 'under.drops', code);
    const add: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } };
    this.splat = device.createRenderPipeline({
      label: 'under.drops', layout: 'auto', vertex: { module, entryPoint: 'vsDrop' }, fragment: { module, entryPoint: 'fsDrop', targets: [{ format: 'rgba16float', blend: add }] }, primitive: { topology: 'triangle-list' },
    });
  }

  /** Any water on the glass? Nothing runs otherwise. */
  get wet(): boolean { return this.running && (this.age < FILM_LIFE || this.drops.count > 0); }

  /** Spray hitting the camera, 0..1. */
  addSpray(amount: number): void {
    if (amount <= 0) return;
    this.running = true;
    this.drops.spray(amount);
  }

  /** Removes all water at once, for camera cuts. */
  clear(): void {
    this.drops.clear();
    this.age = 1e3;
    this.running = false;
  }

  /**
   * amount: submerged part of the picture from the last reading. crossing: the surface is
   * within reach of the lens. probed: the waterline on the glass was measured this frame (GPU).
   * line: height of a point of the glass above the water in metres from the last reading (CPU),
   * null while there is none.
   */
  simulate(encoder: GPUCommandEncoder, camera: PerspectiveCamera, dt: number, time: number, amount: number, crossing: boolean, probed: boolean, line: ((x: number, y: number) => number) | null, profiler?: Profiler): void {
    const start = crossing && !this.running;
    if (crossing) this.running = true;
    if (amount > 0) this.age = 0;
    else this.age += dt;
    // Deep under water the film has no optical effect.
    if (amount >= 1 && !crossing) { this.running = false; this.drops.clear(); return; }
    if (!this.wet) { this.running = false; return; }

    // Gravity in the plane of the glass, y down.
    const e = camera.matrixWorld.elements;
    const gx = -e[1];
    const gy = e[5];
    const size = Math.max(Math.hypot(gx, gy), 1e-3);
    this.drops.step(dt, camera.aspect, [gx, gy], line, amount);
    const steps = this.age < FILM_LIFE ? Math.min(8, Math.ceil((FASTEST * dt * FILM[1]) / 0.85)) : 0;
    this.params.set({
      down: [gx / size, gy / size], salt: this.drops.salt, aspect: camera.aspect, dt: Math.min(dt / Math.max(steps, 1), 0.85 / (FASTEST * FILM[1])), time: time % 600,
      fill: start ? (amount >= 0.5 ? 1 : -1) : 0, drain: 13 * Math.min(1, size), opening: 0.0085, probed: probed ? 1 : 0, sunSeen: this.sunSeen, filmy: Math.min(1, Math.max(0, (FILM_LIFE - this.age) / 0.8)),
    }).flush();
    if (!steps && this.noisy) return;

    const pass = encoder.beginComputePass({ label: 'under.film', ...profiler?.pass('under.film') });
    if (!this.noisy) {
      this.noisy = true;
      this.kernels.makeNoise.dispatch(pass, this.kernels.makeNoise.group({ dst: this.noise }), this.noise.width, this.noise.height);
    }
    for (let i = 0; i < steps; i++) {
      const film = this.film.read;
      const dst = this.film.write;
      const g = this.bind('filmStep', [film, dst], () => this.kernels.filmStep.group({ G: this.params, smp: this.smp, rep: this.rep, lineTex: this.medium.line, noiseTex: this.noise, film, dst }));
      this.kernels.filmStep.dispatch(pass, g, ...FILM);
      this.film.swap();
    }
    pass.end();
  }

  private idOf(o: object): number {
    let i = this.ids.get(o);
    if (!i) this.ids.set(o, (i = this.nextId++));
    return i;
  }

  private viewOf(t: GPUTexture): GPUTextureView {
    let v = this.views.get(t);
    if (!v) this.views.set(t, (v = t.createView()));
    return v;
  }

  private bind<T extends GPUBindGroup | KernelGroup>(name: string, list: readonly object[], make: () => T): T {
    let key = name;
    for (let i = 0; i < list.length; i++) key += '.' + this.idOf(list[i]);
    let g = this.groups.get(key) as T | undefined;
    if (!g) {
      if (this.groups.size > 128) this.groups.clear();
      this.groups.set(key, (g = make()));
    }
    return g;
  }

  private fit(width: number, height: number): void {
    if (this.out?.width === width && this.out.height === height) return;
    this.release();
    this.out = makeTexture(this.device, { label: 'under.lens', width, height, format: 'rgba16float' });
    this.blurred = makeTexture(this.device, { label: 'under.blurred', width: Math.max(1, width >> 1), height: Math.max(1, height >> 1), format: 'rgba16float', mips: MIPS });
    this.levels = Array.from({ length: MIPS }, (_, i) => this.blurred!.createView({ baseMipLevel: i, mipLevelCount: 1 }));
    this.field = new PingPong(this.device, { label: 'under.field', width: Math.round((ROWS * width) / height), height: ROWS, format: 'rgba16float', renderable: true });
  }

  release(): void {
    this.out?.destroy();
    this.blurred?.destroy();
    this.field?.destroy();
    this.out = this.blurred = this.field = null;
    this.groups.clear();
  }

  /** Returns the picture seen through the wet glass. */
  encode(encoder: GPUCommandEncoder, image: GPUTexture, profiler?: Profiler): GPUTexture {
    this.fit(image.width, image.height);
    const { device, drops, kernels: k, smp, rep } = this;
    const field = this.field!;
    const blurred = this.blurred!;
    const count = drops.write(device, this.dropBuffer);
    const splat = encoder.beginRenderPass({ label: 'under.drops', ...(profiler?.pass('under.drops') as object), colorAttachments: [{ view: this.viewOf(field.write), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
    if (count > 0) {
      const at = (binding: number, r: Resource) => ({ binding, resource: toBinding(r) });
      splat.setPipeline(this.splat);
      splat.setBindGroup(0, this.bind('splat', [this.noise], () => device.createBindGroup({ layout: this.splat.getBindGroupLayout(0), entries: [at(1, this.params), at(3, rep), at(6, this.noise), at(8, this.dropBuffer)] })));
      splat.draw(6, count);
    }
    splat.end();
    field.swap();

    const pass = encoder.beginComputePass({ label: 'under.lens', ...profiler?.pass('under.lens') });
    const { width, height } = field.read;
    for (const name of ['height', 'slopes', 'spreadX', 'spreadY'] as const) {
      const film = this.film.read;
      const fRead = field.read;
      const fWrite = field.write;
      k[name].dispatch(pass, this.bind(name, [film, fRead, fWrite], () => k[name].group({ G: this.params, smp, rep, film, noiseTex: this.noise, field: fRead, dst: fWrite })), width, height);
      field.swap();
    }
    for (let i = 0; i < MIPS; i++) {
      const src = i === 0 ? image : this.levels[i - 1];
      const dst = this.levels[i];
      k.shrink.dispatch(pass, this.bind(`sh${i}`, [src, dst], () => k.shrink.group({ smp, image: src, dst })), Math.max(1, blurred.width >> i), Math.max(1, blurred.height >> i));
    }
    const fRead = field.read;
    k.lens.dispatch(pass, this.bind('lens', [fRead, image, blurred, this.out!], () => k.lens.group({ F: this.frame, G: this.params, smp, lineTex: this.medium.line, field: fRead, image, blurred, dst: this.out! })), image.width, image.height);
    pass.end();
    return this.out!;
  }
}
