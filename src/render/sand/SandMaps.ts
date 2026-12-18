/**
 * Bakes the tiling maps behind shaders/sand.wgsl at start-up. All of them are
 * generated on the GPU, nothing is downloaded or stored.
 *
 *   grainColor   rgba8unorm   rgb mineral tone / 2 (mean 0.5), a height      0.5 m tile
 *   grainShape   rgba8unorm   rg slope, b grain id, a cavity                 0.5 m tile
 *   detailColor  rgba8unorm   rgb clump and coarse grain tone / 2, a height  2.6 m tile
 *   detailShape  rgba8unorm   rg slope, b coarse grain cover, a cavity       2.6 m tile
 *   noise        rgba16float  clouds, film threshold, smooth clouds, streaks
 *   ripple       rgba16float  complex ripple envelope, rg wind, ba waves (no mips)
 *
 * `ready` resolves with the bake time in milliseconds once the maps are done.
 */
import { Kernel, startup } from '../../gpu/kernel.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import { makeTexture } from '../../gpu/textures.ts';
import sandLibrary from '../../shaders/sand.wgsl?raw';
import bakeCode from './bake.wgsl?raw';

export interface SandMapOptions {
  /** Edge length of the grain and detail tiles: 2048 (default) or 1024 for small GPUs. */
  size?: number;
  /** Edge length of the noise tile, default 1024. */
  noiseSize?: number;
}

const RIPPLE_SIZE = 512;
const RIPPLE_GRID = 128;
/** Relaxation steps; wind ripples stop earlier and keep more forks. */
const WIND_STEPS = 420;
const WAVE_STEPS = 1300;
/** Relaxation steps per submission while loading. */
const RELAX_PIECE = 260;

const mipCount = (n: number): number => Math.floor(Math.log2(n)) + 1;
const constant = (name: string): number => {
  const m = new RegExp(`const ${name} = ([\\d.]+);`).exec(sandLibrary);
  if (!m) throw new Error(`sand.wgsl: constant ${name} not found`);
  return Number(m[1]);
};

export class SandMaps {
  readonly grainColor: GPUTexture;
  readonly grainShape: GPUTexture;
  readonly detailColor: GPUTexture;
  readonly detailShape: GPUTexture;
  readonly noise: GPUTexture;
  readonly ripple: GPUTexture;
  /** Repeat, trilinear, anisotropy 8. */
  readonly sampler: GPUSampler;
  /** Resolves with the bake time in milliseconds (submission to completion). */
  readonly ready: Promise<number>;

  constructor(private readonly device: GPUDevice, options: SandMapOptions = {}) {
    const size = options.size ?? 2048;
    const noiseSize = options.noiseSize ?? 1024;
    const tile = (label: string): GPUTexture => makeTexture(device, { label: `sand.${label}`, width: size, format: 'rgba8unorm', mips: mipCount(size) });
    this.grainColor = tile('grainColor');
    this.grainShape = tile('grainShape');
    this.detailColor = tile('detailColor');
    this.detailShape = tile('detailShape');
    this.noise = makeTexture(device, { label: 'sand.noise', width: noiseSize, format: 'rgba16float', mips: mipCount(noiseSize) });
    this.ripple = makeTexture(device, { label: 'sand.ripple', width: RIPPLE_SIZE, format: 'rgba16float' });
    this.sampler = device.createSampler({ label: 'sand', addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 8 });
    const start = performance.now();
    let done: (ms: number) => void = () => undefined;
    this.ready = new Promise((resolve) => { done = resolve; });
    this.bake(done, start);
  }

  /** Resources by the parameter names of sand_surface(), ready for Kernel.group() or lab.fullscreen(). */
  get bindings(): Record<'grainColor' | 'grainShape' | 'detailColor' | 'detailShape' | 'noiseMap' | 'rippleMap', GPUTexture> & { sandSampler: GPUSampler } {
    return {
      grainColor: this.grainColor, grainShape: this.grainShape, detailColor: this.detailColor, detailShape: this.detailShape,
      noiseMap: this.noise, rippleMap: this.ripple, sandSampler: this.sampler,
    };
  }

  private get textures(): GPUTexture[] {
    return [this.grainColor, this.grainShape, this.detailColor, this.detailShape, this.noise, this.ripple];
  }

  /** GPU memory of all maps. */
  get bytes(): number {
    let sum = 0;
    for (const t of this.textures) {
      const texel = t.format === 'rgba16float' ? 8 : 4;
      for (let m = 0; m < t.mipLevelCount; m++) sum += Math.max(1, t.width >> m) * Math.max(1, t.height >> m) * texel;
    }
    return sum;
  }

  destroy(): void {
    for (const t of this.textures) t.destroy();
  }

  /**
   * Bakes the maps in pieces of start-up work (gpu/kernel.ts startup()): while the page loads, each piece is its own
   * short submission after the pipelines are compiled; otherwise they run at once, one after the other.
   */
  private bake(done: (ms: number) => void, start: number): void {
    const { device } = this;
    const layout = { tile: 'f32', heightRange: 'f32', slopeRange: 'f32', toneScale: 'f32', reach: 'f32', count: 'u32', windOn: 'f32' } as const;
    const params = (values: Partial<Record<keyof typeof layout, number>>): UniformStruct<typeof layout> => {
      const u = new UniformStruct(device, 'BakeParams', layout);
      owned.push(u.buffer);
      return u.set(values).flush();
    };
    const owned: (GPUBuffer | GPUTexture)[] = [];
    const code = `${params({}).wgsl}${sandLibrary}\n${bakeCode}`;
    const kernel = (entry: string): Kernel => new Kernel(device, { label: entry, code, entry });
    const mip = (t: GPUTexture, level: number): GPUTextureView => t.createView({ baseMipLevel: level, mipLevelCount: 1 });
    /** One piece of start-up work: its passes in an encoder of their own. */
    const piece = (label: string, encode: (enc: GPUCommandEncoder) => void): void => startup(device, label, () => {
      const enc = device.createCommandEncoder({ label });
      encode(enc);
      device.queue.submit([enc.finish()]);
    });
    const run = (enc: GPUCommandEncoder, k: Kernel, resources: Parameters<Kernel['group']>[0], size: number): void => {
      const pass = enc.beginComputePass({ label: k.label });
      k.dispatch(pass, k.group(resources), size, size);
      pass.end();
    };
    const shrink = (enc: GPUCommandEncoder, k: Kernel, t: GPUTexture, out: 'out8A' | 'outA'): void => {
      for (let m = 1; m < t.mipLevelCount; m++) run(enc, k, { srcA: mip(t, m - 1), [out]: mip(t, m) }, Math.max(1, t.width >> m));
    };

    // Grains and centimetre relief.
    const size = this.grainColor.width;
    const a = makeTexture(device, { label: 'sand.bake.a', width: size, format: 'rgba16float' });
    const b = makeTexture(device, { label: 'sand.bake.b', width: size, format: 'rgba16float' });
    owned.push(a, b);
    const finish = kernel('bake_finish');
    const shrink8 = kernel('bake_shrink8');
    const grainTile = kernel('bake_grainTile');
    const detailTile = kernel('bake_detailTile');
    const grainParams = params({ tile: constant('sand_GRAIN_TILE'), heightRange: constant('sand_GRAIN_HEIGHT'), slopeRange: constant('sand_GRAIN_SLOPE'), toneScale: 0.5, reach: 1 });
    const detailParams = params({ tile: constant('sand_DETAIL_TILE'), heightRange: constant('sand_DETAIL_HEIGHT'), slopeRange: constant('sand_DETAIL_SLOPE'), toneScale: 0.5, reach: 1 });
    piece('sand.bake.grain', (enc) => {
      run(enc, grainTile, { outA: a, outB: b }, size);
      run(enc, finish, { B: grainParams, srcA: a, srcB: b, out8A: mip(this.grainColor, 0), out8B: mip(this.grainShape, 0) }, size);
    });
    piece('sand.bake.detail', (enc) => {
      run(enc, detailTile, { outA: a, outB: b }, size);
      run(enc, finish, { B: detailParams, srcA: a, srcB: b, out8A: mip(this.detailColor, 0), out8B: mip(this.detailShape, 0) }, size);
    });
    piece('sand.bake.mips', (enc) => { for (const t of [this.grainColor, this.grainShape, this.detailColor, this.detailShape]) shrink(enc, shrink8, t, 'out8A'); });

    // Noise, normalised by its own histogram.
    const n = this.noise.width;
    const raw = makeTexture(device, { label: 'sand.bake.noise', width: n, format: 'rgba16float' });
    const bins = device.createBuffer({ label: 'sand.bake.bins', size: 2048 * 4, usage: GPUBufferUsage.STORAGE });
    const stats = device.createBuffer({ label: 'sand.bake.stats', size: 520 * 16, usage: GPUBufferUsage.STORAGE });
    owned.push(raw, bins, stats);
    const shrink16 = kernel('bake_shrink16');
    const noiseTile = kernel('bake_noiseTile');
    const measure = kernel('bake_measure');
    const summarise = kernel('bake_summarise');
    const balance = kernel('bake_balance');
    const countParams = params({ count: n * n });
    piece('sand.bake.noise', (enc) => {
      run(enc, noiseTile, { outA: raw }, n);
      run(enc, measure, { srcA: raw, bins }, n);
      run(enc, summarise, { B: countParams, bins, stats }, 1);
      run(enc, balance, { srcA: raw, stats, outA: mip(this.noise, 0) }, n);
      shrink(enc, shrink16, this.noise, 'outA');
    });

    // Ripple envelope: a long relaxation, in pieces.
    const bytes = RIPPLE_GRID * RIPPLE_GRID * 16;
    const fields = [0, 1].map((i) => device.createBuffer({ label: `sand.bake.field${i}`, size: bytes, usage: GPUBufferUsage.STORAGE }));
    owned.push(...fields);
    const early = params({ count: RIPPLE_GRID, windOn: 1 });
    const late = params({ count: RIPPLE_GRID, windOn: 0 });
    const seed = kernel('bake_rippleSeed');
    const relax = kernel('bake_rippleRelax');
    const pack = kernel('bake_ripplePack');
    const groups = [early, late].map((B) => [0, 1].map((i) => relax.group({ B, field: fields[i], fieldOut: fields[1 - i] })));
    piece('sand.bake.ripple', (enc) => run(enc, seed, { B: early, fieldOut: fields[0] }, RIPPLE_GRID));
    for (let from = 0; from < WAVE_STEPS; from += RELAX_PIECE) {
      piece('sand.bake.ripple', (enc) => {
        const pass = enc.beginComputePass({ label: 'sand.bake.relax' });
        for (let i = from; i < Math.min(from + RELAX_PIECE, WAVE_STEPS); i++) relax.dispatch(pass, groups[i < WIND_STEPS ? 0 : 1][i & 1], RIPPLE_GRID, RIPPLE_GRID);
        pass.end();
      });
    }
    piece('sand.bake.ripple', (enc) => run(enc, pack, { B: early, field: fields[WAVE_STEPS & 1], outA: mip(this.ripple, 0) }, RIPPLE_SIZE));
    startup(device, 'sand.bake.done', () => {
      void device.queue.onSubmittedWorkDone().then(() => {
        for (const o of owned) o.destroy();
        done(performance.now() - start);
      });
    });
  }
}
