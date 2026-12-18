/**
 * The lens of the photo mode: depth of field gathered in screen space, in linear light before the temporal
 * resolve, so that the history smooths the taps and bright points keep their energy. Also the running means
 * of the long exposure preview and of a photo's sub-frames, and the probe that measures the distance under
 * a click. Kernels in focus.wgsl, the method in docs/notes/photo.md.
 */
import { Kernel } from '../../gpu/kernel.ts';
import type { Profiler } from '../../gpu/profiler.ts';
import { Readback } from '../../gpu/readback.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import { makeTexture, PingPong } from '../../gpu/textures.ts';
import focusCode from './focus.wgsl?raw';

const TILE = 16;
/** Levels of the colour pyramid that wide discs read from. */
const LEVELS = 6;
/** Width of a full frame sensor in metres. */
export const SENSOR_WIDTH = 0.036;

/**
 * Nearest distance in focus for a focal length, metres: 10 cm, and never closer than twice the focal
 * length, where the thin lens draws a subject life size on the sensor, as a macro lens does at its limit.
 * The dial, the focus probe and both blur formulas keep to it.
 */
export const nearestFocus = (focal: number): number => Math.max(0.1, 2 * focal);

/**
 * Radius in pixels of the circle of confusion of a point at infinity, thin lens: the diameter on the sensor
 * is A f / (S - f) with the aperture A = f / N, focal length f and focus distance S, all in metres. A point
 * at distance z gets that times (1 - S / z), negative in front of the focus. `width`: pixels across the 36 mm.
 */
export function blurAtInfinity(focal: number, fNumber: number, focus: number, width: number): number {
  const s = Math.max(focus, nearestFocus(focal));
  const diameter = ((focal / fNumber) * focal) / (s - focal);
  return ((0.5 * diameter) / SENSOR_WIDTH) * width;
}

export interface FocusInputs {
  color: GPUTexture;
  depthScene: GPUTexture;
  depthWater: GPUTexture;
  /** Pixel (0, 0) of the picture is texel `sceneOffset` of depthScene. */
  sceneOffset: [number, number];
}

export interface FocusLens {
  /** Radius of the blur at infinity in pixels of `color`, see blurAtInfinity. */
  blur: number;
  /** Metres to the plane in focus. */
  focus: number;
  near: number;
  far: number;
  /** Largest radius in pixels. */
  maxRadius: number;
  /** Most taps per pixel. */
  taps: number;
  /** Read finer levels than the spacing of the taps asks for: a photo adds the taps of all its sub-frames. */
  lodBias: number;
  /** 0..1, turns the pattern of taps from frame to frame. */
  seed: number;
}

type Entry = 'prepare' | 'downsample' | 'dilate' | 'gather' | 'mean' | 'probe';

export class Focus {
  /**
   * Answers of probe(), tagged with the request: distance along the view axis in metres to the nearest
   * surface, its raw depth, and the distance to the opaque scene alone (behind the water surface).
   */
  readonly probes: Readback;
  private readonly params: UniformStruct<any>;
  private readonly sampler: GPUSampler;
  private readonly k: Record<Entry, Kernel>;
  private readonly probeBuffer: GPUBuffer;
  private prep: GPUTexture | null = null;
  private levels: GPUTextureView[] = [];
  private tiles: GPUTexture | null = null;
  private wide: GPUTexture | null = null;
  private out: GPUTexture | null = null;
  private trails: PingPong | null = null;
  private sums: PingPong | null = null;
  private asked: { u: number; v: number; tag: number } | null = null;
  private readonly after: (() => void)[] = [];

  constructor(private readonly device: GPUDevice) {
    this.params = new UniformStruct(device, 'FocusParams', {
      cocScale: 'f32', focus: 'f32', near: 'f32', far: 'f32', maxRadius: 'f32', taps: 'f32', lodBias: 'f32', levels: 'f32',
      seed: 'f32', blend: 'f32', reach: 'f32', spare: 'f32', sceneOffset: 'vec2f', probe: 'vec2f',
    });
    const code = this.params.wgsl + focusCode;
    const kernel = (entry: Entry): Kernel => new Kernel(device, { label: `focus.${entry}`, code, entry });
    this.k = {
      prepare: kernel('prepare'), downsample: kernel('downsample'), dilate: kernel('dilate'), gather: kernel('gather'), mean: kernel('mean'), probe: kernel('probe'),
    };
    this.sampler = device.createSampler({ label: 'focus', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
    this.probeBuffer = device.createBuffer({ label: 'focus.probe', size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    this.probes = new Readback(device, 16, 'focus.probe.read', 2);
  }

  /** Measures what lies under a point of the picture, u and v from 0 to 1 across it. The answer arrives in `probes`. */
  probe(u: number, v: number, tag: number): void { this.asked = { u, v, tag }; }

  /** The blurred picture, at the size of `color`. */
  encode(encoder: GPUCommandEncoder, inp: FocusInputs, lens: FocusLens, profiler?: Profiler): GPUTexture {
    const { width, height } = inp.color;
    this.fit(width, height);
    const { k, params: F } = this;
    const asked = this.asked;
    F.set({
      cocScale: lens.blur, focus: lens.focus, near: lens.near, far: lens.far, maxRadius: lens.maxRadius, taps: lens.taps, lodBias: lens.lodBias,
      levels: this.levels.length - 1, seed: lens.seed, reach: Math.min(Math.ceil(lens.maxRadius / TILE), 12), sceneOffset: inp.sceneOffset,
      ...(asked ? { probe: [Math.min(width - 1, Math.floor(asked.u * width)), Math.min(height - 1, Math.floor(asked.v * height))] } : {}),
    }).flush();
    const depths = { depthScene: inp.depthScene, depthWater: inp.depthWater };
    const pass = encoder.beginComputePass({ label: 'focus', ...profiler?.pass('focus') });
    k.prepare.dispatch(pass, k.prepare.group({ F, color: inp.color, ...depths, prepOut: this.levels[0], tilesOut: this.tiles! }), width, height);
    for (let i = 1; i < this.levels.length; i++) {
      k.downsample.dispatch(pass, k.downsample.group({ mipIn: this.levels[i - 1], mipOut: this.levels[i] }), Math.max(1, width >> i), Math.max(1, height >> i));
    }
    k.dilate.dispatch(pass, k.dilate.group({ F, tilesIn: this.tiles!, wideOut: this.wide! }), this.tiles!.width, this.tiles!.height);
    k.gather.dispatch(pass, k.gather.group({ F, smp: this.sampler, prep: this.prep!, tilesIn: this.wide!, dst: this.out! }), width, height);
    if (asked) k.probe.dispatch(pass, k.probe.group({ F, ...depths, probeOut: this.probeBuffer }), 1);
    pass.end();
    if (asked) {
      const done = this.probes.copy(encoder, this.probeBuffer, asked.tag);
      // All staging buffers busy: ask again with the next frame.
      if (done) { this.after.push(done); this.asked = null; }
    }
    return this.out!;
  }

  /**
   * Running mean over frames, the preview of a long exposure: `blend` is the weight of the new frame. In
   * 32 bit floats: at a weight of a few thousandths half floats would round the change away.
   */
  trail(encoder: GPUCommandEncoder, image: GPUTexture, blend: number, fresh: boolean, profiler?: Profiler): GPUTexture {
    const { width, height } = image;
    if (this.trails?.a.width !== width || this.trails.a.height !== height) {
      this.trails?.destroy();
      this.trails = new PingPong(this.device, { label: 'focus.trail', width, height, format: 'rgba32float' });
      fresh = true;
    }
    return this.blend(encoder, 'trail', image, this.trails, fresh ? 1 : blend, profiler);
  }

  /** Adds sub-frame `index` of a photo to the mean of the ones before. */
  accumulate(encoder: GPUCommandEncoder, image: GPUTexture, index: number, profiler?: Profiler): GPUTexture {
    const { width, height } = image;
    if (this.sums?.a.width !== width || this.sums.a.height !== height) {
      this.sums?.destroy();
      this.sums = new PingPong(this.device, { label: 'focus.sum', width, height, format: 'rgba32float' });
    }
    return this.blend(encoder, 'accumulate', image, this.sums, 1 / (index + 1), profiler);
  }

  private blend(encoder: GPUCommandEncoder, name: 'trail' | 'accumulate', image: GPUTexture, pair: PingPong, blend: number, profiler?: Profiler): GPUTexture {
    const { k, params: F } = this;
    F.set({ blend }).flush();
    const pass = encoder.beginComputePass({ label: `focus.${name}`, ...profiler?.pass(`focus.${name}`) });
    k.mean.dispatch(pass, k.mean.group({ F, color: image, history: pair.read, sum: pair.write }), image.width, image.height);
    pass.end();
    pair.swap();
    return pair.read;
  }

  /** Lets the memory of a photo go once it is saved. */
  release(): void {
    this.sums?.destroy();
    this.sums = null;
  }

  /** Lets all memory go, when the photo mode ends; encode() and trail() make it anew. */
  free(): void {
    this.release();
    this.trails?.destroy();
    this.trails = null;
    for (const t of [this.prep, this.tiles, this.wide, this.out]) t?.destroy();
    this.prep = this.tiles = this.wide = this.out = null;
    this.levels = [];
  }

  /** Call after the queue.submit() that carried encode(). */
  submitted(): void { for (const f of this.after.splice(0)) f(); }

  private fit(width: number, height: number): void {
    if (this.prep?.width === width && this.prep.height === height) return;
    for (const t of [this.prep, this.tiles, this.wide, this.out]) t?.destroy();
    const mips = Math.min(LEVELS, Math.floor(Math.log2(Math.max(1, Math.min(width, height)))) + 1);
    const prep = (this.prep = makeTexture(this.device, { label: 'focus.prep', width, height, format: 'rgba16float', mips }));
    this.levels = Array.from({ length: mips }, (_, i) => prep.createView({ baseMipLevel: i, mipLevelCount: 1 }));
    const tx = Math.ceil(width / TILE), ty = Math.ceil(height / TILE);
    this.tiles = makeTexture(this.device, { label: 'focus.tiles', width: tx, height: ty, format: 'rgba16float' });
    this.wide = makeTexture(this.device, { label: 'focus.wide', width: tx, height: ty, format: 'rgba16float' });
    this.out = makeTexture(this.device, { label: 'focus.out', width, height, format: 'rgba16float' });
  }
}
