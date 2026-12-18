/**
 * Everything between the HDR scene and the canvas, as raw passes. The scene may
 * be rendered below output resolution; the temporal resolve upscales it.
 *
 * With `photo` set the post becomes a camera: depth of field before the resolve (Focus.ts), exposure from
 * aperture, shutter and ISO or a meter that picks the ISO, white balance, natural vignetting, colour
 * fringes and sensor noise, and for a picture the mean of its sub-frames. See docs/notes/photo.md.
 *
 * Passes: post (temporal resolve) -> [overlay, photo trail or sub-frame mean] -> post.after (meter, bloom)
 * -> sharpen (sharpen.wgsl, skipped at 0) -> final (bloom mix, lens, exposure, tone curve).
 */
import type { Matrix4 } from 'three/webgpu';
import { compileModule, Kernel, type KernelGroup } from '../../gpu/kernel.ts';
import type { Profiler } from '../../gpu/profiler.ts';
import { Readback } from '../../gpu/readback.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import { makeTexture, PingPong } from '../../gpu/textures.ts';
import { blurAtInfinity, Focus, nearestFocus } from './Focus.ts';
import finalCode from './final.wgsl?raw';
import postCode from './post.wgsl?raw';
import sharpenCode from './sharpen.wgsl?raw';

const BLOOM_LEVELS = 7;
/** Electrons that fill a pixel of a 24 megapixel full frame sensor at ISO 100, and its read noise. */
const FULL_WELL = 40000;
const READ_NOISE = 2.5;
const SENSOR_PIXELS = 24e6;

export interface PostInputs {
  color: GPUTexture; depthWater: GPUTexture; motion: GPUTexture;
  /** May be larger than the picture: pixel (0, 0) of the picture is texel `sceneOffset` of it. */
  depthScene: GPUTexture; sceneOffset?: [number, number];
}
export interface PostCamera {
  viewProj: Matrix4; prevViewProj: Matrix4; invViewProjJittered: Matrix4; jitter: [number, number];
  /** Clip planes in metres, for the depth of field. */
  near?: number; far?: number;
}

/** What the photo mode asks of the post, in the units of a camera. */
export interface PhotoLook {
  /** Focal length and focus distance in metres. */
  focal: number;
  focus: number;
  fNumber: number;
  /** Seconds. */
  shutter: number;
  iso: number;
  /** The meter picks the ISO, `compensation` stops off its choice; otherwise `iso` holds. */
  autoIso: boolean;
  compensation: number;
  /** White balance: 3 x 3 on linear sRGB, column by column. */
  balance: number[];
  /** 0..1 each. */
  vignette: number;
  aberration: number;
  grain: number;
  /** The picture within the output, normalized x, y, width, height. Outside it the canvas is dimmed. */
  frame: [number, number, number, number];
  /** Rule of thirds over the live picture; never in a saved one. */
  grid: boolean;
  /** Weight of the newest frame in the long exposure preview; 1 shows each frame alone. */
  trail: number;
  /** Starts the preview anew, for example after the camera moved. */
  fresh: boolean;
  /** 0..1, turns the pattern of the depth of field taps. */
  seed: number;
}

/** Sub-frame `index` of `count` of a photo. Only the last one reaches the target. */
export interface PostShot { index: number; count: number }

export class Post {
  /** Exposure compensation in stops. */
  ev = 0;
  bloom = 0.06;
  contrast = 1.18;
  saturation = 1.14;
  /** Contrast adaptive sharpening after the resolve, 0..1; 0 skips the pass. The setting 'sharpen' drives it. */
  sharpen = 0.75;
  grain = 0;
  vignette = 0.04;
  /** Gains on red, green and blue of the picture: the warmth of the place and hour (world/camp). Photos take it too. */
  grade: [number, number, number] = [1, 1, 1];
  /** Share of brightness changes that the eye compensates. */
  adapt = 0.7;
  /** Brightness the picture settles at, in stops. */
  key = -1.25;
  /** The camera of the photo mode, or null for the eye of the visitor. */
  photo: PhotoLook | null = null;
  /** Copies of the exposure state while `photo` is set: log2 of the metered exposure, the exposure used, mean log luminance, ISO. */
  readonly meter: Readback;
  readonly focus: Focus;

  private readonly params: UniformStruct<any>;
  private readonly sampler: GPUSampler;
  private readonly kernels: Record<'resolve' | 'meter' | 'bloomFirst' | 'bloomDown' | 'bloomUp' | 'sharpen', Kernel>;
  private readonly exposure: GPUBuffer;
  private final!: GPURenderPipeline;
  /** Kept in light times the exposure of its frame, see post.wgsl. */
  private history!: PingPong;
  /** The resolved picture in light, what the passes after the resolve read. */
  private picture!: GPUTexture;
  /** The sharpened picture, made on first use and at a photo's size while one is taken (resize() drops it). */
  private sharp: GPUTexture | null = null;
  private down: GPUTexture[] = [];
  private up: GPUTexture[] = [];
  private width = 0;
  private height = 0;
  private levels = BLOOM_LEVELS;
  private reset = true;
  private readonly after: (() => void)[] = [];
  private readonly groups = new Map<string, GPUBindGroup | KernelGroup>();
  private readonly views = new WeakMap<GPUTexture, GPUTextureView>();
  private readonly ids = new WeakMap<object, number>();
  private nextId = 1;

  constructor(private readonly device: GPUDevice, private readonly format: GPUTextureFormat) {
    this.params = new UniformStruct(device, 'PostParams', {
      viewProj: 'mat4x4f', prevViewProj: 'mat4x4f', invViewProjJittered: 'mat4x4f',
      inSize: 'vec2f', outSize: 'vec2f', jitter: 'vec2f', sceneOffset: 'vec2f', reset: 'u32', dt: 'f32',
      exposureHint: 'f32', key: 'f32', ev: 'f32', adapt: 'f32', anchor: 'f32', bloom: 'f32', bloomSpread: 'f32', contrast: 'f32',
      saturation: 'f32', sharpen: 'f32', grain: 'f32', vignette: 'f32', time: 'f32',
      photo: 'u32', exposure: 'u32', n2t: 'f32', iso: 'f32', tanHalf: 'f32', aberration: 'f32', well: 'f32', readNoise: 'f32', grid: 'u32', outside: 'f32',
      frame: 'vec4f', balance0: 'vec4f', balance1: 'vec4f', balance2: 'vec4f',
    });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    const code = this.params.wgsl + postCode;
    const k = (entry: string) => new Kernel(device, { label: `post.${entry}`, code, entry });
    this.kernels = {
      resolve: k('resolve'), meter: k('meter'), bloomFirst: k('bloomFirst'), bloomDown: k('bloomDown'), bloomUp: k('bloomUp'),
      sharpen: new Kernel(device, { label: 'post.sharpen', code: this.params.wgsl + sharpenCode, entry: 'post_cas' }),
    };
    // Four values for the meter's readback, then the exposure the history is kept in (see post.wgsl).
    this.exposure = device.createBuffer({ label: 'exposure', size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    this.meter = new Readback(device, 16, 'exposure.read', 2);
    this.focus = new Focus(device);
    const module = compileModule(device, 'post.final', `${this.params.wgsl}
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u)); return vec4f(p * 2.0 - 1.0, 0.0, 1.0); }
${finalCode}`);
    this.final = device.createRenderPipeline({ label: 'post.final', layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format }] } });
  }

  /** `scale`: the output against the usual picture; a large photo gets wider bloom levels to look the same. */
  resize(width: number, height: number, scale = 1): void {
    const levels = BLOOM_LEVELS + Math.max(0, Math.round(Math.log2(scale)));
    if (width === this.width && height === this.height && levels === this.levels) return;
    this.width = width;
    this.height = height;
    this.levels = levels;
    this.history?.destroy();
    this.picture?.destroy();
    this.sharp?.destroy();
    this.sharp = null;
    for (const t of [...this.down, ...this.up]) t.destroy();
    this.history = new PingPong(this.device, { label: 'post.history', width, height, format: 'rgba16float' });
    this.picture = makeTexture(this.device, { label: 'post.picture', width, height, format: 'rgba16float' });
    this.down = [];
    this.up = [];
    this.groups.clear();
    for (let i = 0; i < levels; i++) {
      const w = Math.max(1, width >> (i + 1));
      const h = Math.max(1, height >> (i + 1));
      this.down.push(makeTexture(this.device, { label: `bloom.down${i}`, width: w, height: h, format: 'rgba16float' }));
      this.up.push(makeTexture(this.device, { label: `bloom.up${i}`, width: w, height: h, format: 'rgba16float' }));
    }
    this.reset = true;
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

  /** Forget the history, for camera cuts. */
  cut(): void { this.reset = true; }

  /**
   * `overlay` draws over the resolved picture before exposure, bloom and the tone curve, and
   * never feeds back into the history: specks and bubbles under water, water on the lens.
   * `shot`: one sub-frame of a photo; each starts without history, and only the last one draws to `target`.
   */
  encode(encoder: GPUCommandEncoder, target: GPUTextureView, inp: PostInputs, cam: PostCamera, dt: number, time: number, profiler?: Profiler,
    overlay?: (encoder: GPUCommandEncoder, image: GPUTexture) => GPUTexture, shot?: PostShot): void {
    const { kernels: k, params: P, sampler: smp, width, height } = this;
    const look = this.photo;
    const sceneOffset = inp.sceneOffset ?? [0, 0];
    let color = inp.color;
    if (look) {
      // The 36 mm of the sensor span the frame; the blur is worked out in pixels of the scene as drawn.
      const across = look.frame[2] * color.width;
      // Both blur formulas, the one at infinity and the one per pixel, with the same distance the lens can reach.
      const focus = Math.max(look.focus, nearestFocus(look.focal));
      color = this.focus.encode(encoder, { color, depthScene: inp.depthScene, depthWater: inp.depthWater, sceneOffset }, {
        blur: blurAtInfinity(look.focal, look.fNumber, focus, across), focus, near: cam.near ?? 0.05, far: cam.far ?? 2e4,
        maxRadius: Math.min(0.045 * across, 200), taps: shot ? 96 : 48, lodBias: shot ? 0.5 + 0.5 * Math.log2(shot.count) : 0.5, seed: look.seed,
      }, profiler);
    }
    const fresh = this.reset || shot !== undefined;
    P.set({
      viewProj: cam.viewProj, prevViewProj: cam.prevViewProj, invViewProjJittered: cam.invViewProjJittered, jitter: cam.jitter,
      inSize: [inp.color.width, inp.color.height], outSize: [width, height], sceneOffset, reset: fresh ? 1 : 0, dt,
      exposureHint: 0.6, key: this.key, ev: look ? (look.autoIso ? look.compensation : 0) : this.ev, adapt: this.adapt, anchor: 0.3, bloom: this.bloom, bloomSpread: 0.66,
      contrast: this.contrast, saturation: this.saturation, sharpen: this.sharpen, grain: look ? look.grain * 0.05 : this.grain,
      vignette: look ? look.vignette : this.vignette, time, ...this.camera(look, shot !== undefined),
    }).flush();

    let pass = encoder.beginComputePass({ label: 'post', ...profiler?.pass('post') });
    k.resolve.dispatch(pass, this.bind('res', [color, inp.depthScene, inp.depthWater, this.history.read, this.history.write, inp.motion, this.picture], () => k.resolve.group({
      P, smp, color, depthScene: inp.depthScene, depthWater: inp.depthWater, history: this.history.read, dst: this.history.write, motion: inp.motion,
      E: this.exposure, picture: this.picture,
    })), width, height);
    pass.end();
    this.history.swap();
    let image = this.picture;
    if (overlay) image = overlay(encoder, image);
    if (look && !shot && look.trail < 0.999) image = this.focus.trail(encoder, image, look.trail, look.fresh || this.reset, profiler);
    if (shot) {
      image = this.focus.accumulate(encoder, image, shot.index, profiler);
      if (shot.index + 1 < shot.count) { this.reset = false; return; }
    }
    pass = encoder.beginComputePass({ label: 'post.after', ...profiler?.pass('post.after') });
    k.meter.dispatch(pass, this.bind('met', [image], () => k.meter.group({ P, smp, color: image, E: this.exposure })), 8, 8);
    let src = image;
    this.down.forEach((dst, i) => {
      const kernel = i === 0 ? k.bloomFirst : k.bloomDown;
      kernel.dispatch(pass, this.bind(`bd${i}`, [src, dst], () => kernel.group({ P, smp, color: src, dst })), dst.width, dst.height);
      src = dst;
    });
    for (let i = this.levels - 2; i >= 0; i--) {
      const coarse = i === this.levels - 2 ? this.down[i + 1] : this.up[i + 1];
      const history = this.down[i];
      const dst = this.up[i];
      k.bloomUp.dispatch(pass, this.bind(`bu${i}`, [coarse, history, dst], () => k.bloomUp.group({ P, smp, color: coarse, history, dst })), dst.width, dst.height);
    }
    pass.end();
    if (look) {
      const done = this.meter.copy(encoder, this.exposure);
      if (done) this.after.push(done);
    }

    // Sharpening at the strength of the setting, a picture included, so that it keeps the look of the live view it
    // was framed in. Reads the exposure that the meter just wrote; the history above stays unsharpened. See sharpen.wgsl.
    let shown = image;
    if (this.sharpen > 0) {
      let sharp = this.sharp;
      if (!sharp || sharp.width !== width || sharp.height !== height) {
        sharp?.destroy();
        this.groups.clear();
        sharp = this.sharp = makeTexture(this.device, { label: 'post.sharp', width, height, format: 'rgba16float' });
      }
      pass = encoder.beginComputePass({ label: 'sharpen', ...profiler?.pass('sharpen') });
      k.sharpen.dispatch(pass, this.bind('cas', [image, sharp], () => k.sharpen.group({ P, post_cas_src: image, post_cas_exposure: this.exposure, post_cas_dst: sharp! })), width, height);
      pass.end();
      shown = sharp;
    }

    const out = encoder.beginRenderPass({ label: 'post.final', ...(profiler?.pass('final') as object), colorAttachments: [{ view: target, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
    out.setPipeline(this.final);
    out.setBindGroup(0, this.bind('fin', [shown, this.up[0]], () => this.device.createBindGroup({
      layout: this.final.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: P.buffer } }, { binding: 1, resource: smp }, { binding: 2, resource: this.viewOf(shown) }, { binding: 3, resource: this.viewOf(this.up[0]) }, { binding: 4, resource: { buffer: this.exposure } }],
    })));
    out.draw(3);
    out.end();
    this.reset = false;
  }

  /** Call after the queue.submit() that carried encode(): starts the readbacks. */
  submitted(): void {
    for (const f of this.after.splice(0)) f();
    this.focus.submitted();
  }

  /** Uniforms of the camera; neutral without one. */
  private camera(look: PhotoLook | null, shot: boolean): Record<string, number | number[]> {
    const [gr, gg, gb] = this.grade;
    if (!look) {
      return { photo: 0, exposure: 0, n2t: 1, iso: 100, tanHalf: 0, aberration: 0, well: 1, readNoise: 0, grid: 0, outside: 1, frame: [0, 0, 1, 1], ...columns([gr, 0, 0, 0, gg, 0, 0, 0, gb]) };
    }
    // The camera's white balance after the grade: column j of the balance times the gain of channel j.
    const balance = look.balance.map((v, i) => v * this.grade[Math.floor(i / 3)]);
    const [, , fw, fh] = look.frame;
    const w = fw * this.width, h = fh * this.height;
    // Pixels of the sensor behind each pixel of the picture: noise is that of the whole sensor, seen at this size.
    const behind = SENSOR_PIXELS / Math.max(1, w * h);
    return {
      photo: 1, exposure: look.autoIso ? 1 : 2, n2t: (look.fNumber * look.fNumber) / look.shutter, iso: look.iso,
      tanHalf: SENSOR_WIDTH_HALF / look.focal,
      // Red and blue drawn larger and smaller about the middle: a corner shift of 2.5 pixels at 1080 lines.
      aberration: (look.aberration * 2.5 * (h / 1080)) / Math.max(1, 0.5 * Math.hypot(w, h)),
      well: FULL_WELL * behind, readNoise: READ_NOISE * READ_NOISE * behind,
      grid: look.grid && !shot ? 1 : 0, outside: shot ? 1 : 0.3, frame: look.frame, ...columns(balance),
    };
  }
}

const SENSOR_WIDTH_HALF = 0.018;

function columns(m: number[]): { balance0: number[]; balance1: number[]; balance2: number[] } {
  return { balance0: [m[0], m[1], m[2], 0], balance1: [m[3], m[4], m[5], 0], balance2: [m[6], m[7], m[8], 0] };
}
