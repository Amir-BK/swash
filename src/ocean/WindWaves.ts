/**
 * Wind waves shorter than the swell: an inverse FFT over a few periodic tiles of
 * non-commensurate size, each responsible for its own band of wavenumbers.
 *
 *   const waves = new WindWaves(device, { size: 256, cascades: 3 });
 *   waves.setWind({ speed: 5, direction: Math.PI / 2 });
 *   waves.encode(encoder, seconds);
 *
 * Textures (rgba16float arrays, repeat, full mip chain, world space components):
 *   displacement  layer c       x, y, z offset in metres, fold (1 = undisturbed, < 0 = overturned)
 *   slope         layer c       dh/dx, dh/dz, (dh/dx)^2, (dh/dz)^2
 *                 layer C + c   dh/dx * dh/dz, fold, whitecap cover, height
 *
 * `waves.wgsl` is the matching shader library (src/shaders/ocean.wgsl plus the tile layout).
 */
import { Kernel, type KernelGroup } from '../gpu/kernel.ts';
import type { Profiler } from '../gpu/profiler.ts';
import { UniformStruct } from '../gpu/struct.ts';
import { makeTexture } from '../gpu/textures.ts';
import { typicalFetch, WindSpectrum, whitecapCover, type BandStats } from './spectrum.ts';
import fftCode from './windwaves.wgsl?raw';
import mipCode from './mips.wgsl?raw';
import libraryCode from '../shaders/ocean.wgsl?raw';

export interface WindWavesOptions {
  /** Tile resolution. */
  size?: 256 | 512;
  cascades?: 3 | 4;
  /** Longest wavelength in metres; everything above belongs to the swell. */
  cutoff?: number;
  seed?: number;
}

export interface Wind {
  /** Mean wind 10 m above the sea in m/s. */
  speed: number;
  /** Direction the wind blows towards in radians, 0 = +X, PI / 2 = +Z (onto the beach). */
  direction: number;
  /** Distance to the upwind shore in metres, limits how long the waves can grow. 0 = typical for the speed. */
  fetch: number;
  /** Directional width, 1 as measured at sea, about 0.5 for long crested chop. */
  spread: number;
  /** Surface film, 0 = clean open sea, 1 = slick: no ripples, glassy faces, narrow sun path. Tears between 4.5 and 9 m/s. */
  film: number;
  /** Horizontal displacement, 0 = sine waves, 1 = physical, more = exaggerated crests. */
  choppiness: number;
  /** Water depth in metres assumed for the whole tile. */
  depth: number;
  /** Multiplier for the whitecap cover that belongs to the wind speed. */
  whitecaps: number;
}

export interface WindWavesStats {
  peakWavelength: number;
  /** Four standard deviations of the elevation, only waves shorter than the cut-off. */
  significantHeight: number;
  /** Mean square slopes along and across the wind, including ripples too small for the tiles. */
  slopeAlong: number;
  slopeAcross: number;
  /** Expected whitecap cover as a fraction of the area. */
  whitecaps: number;
  bands: (BandStats & { patch: number; longest: number; shortest: number })[];
  tail: BandStats;
}

/** Tile edges in metres. Ratios are deliberately odd so that the tiles never line up. */
const PATCHES: Record<3 | 4, readonly number[]> = {
  3: [61.7, 10.13, 1.637],
  4: [61.7, 17.93, 5.231, 1.517],
};
/** Rotation of each tile in radians, keeps the tile grids away from the axes and from each other. */
const TURNS = [0.37, -0.61, 1.12, -1.43];
/** Pixels per wavelength at the short end of the last cascade. */
const FINEST = 3;
/** Every wave fits a whole number of cycles into this many seconds. */
const LOOP_SECONDS = 1024;
const TABLE_SIZE = 1024;
const MIPS = 9;
/** Speed of the gust pattern on the water relative to the mean wind. */
const GUST_DRIFT = 0.6;
/** Decay of the foam a breaking crest leaves behind, in seconds (3.85 s in salt water, Monahan). */
const FOAM_LIFE = 3.85;
/**
 * Fraction of the wanted foam cover that has to be breaking at any moment; the rest
 * is foam left behind. Calibrated by reading back the cover, see lab/ocean/steps/statistics.mjs.
 */
const ACTIVE_SHARE = 0.12;

/** Value below which a standard normal variable falls with probability p (Acklam, tails only). */
function lowerQuantile(p: number): number {
  const q = Math.sqrt(-2 * Math.log(Math.min(Math.max(p, 1e-12), 0.5)));
  return -(q - (2.515517 + 0.802853 * q + 0.010328 * q * q) / (1 + 1.432788 * q + 0.189269 * q * q + 0.001308 * q ** 3));
}

interface Band { patch: number; turn: number; from: number; to: number }

function layoutBands(size: number, cascades: 3 | 4, cutoff: number): Band[] {
  const patches = PATCHES[cascades];
  let from = (2 * Math.PI) / cutoff;
  return patches.map((patch, i) => {
    const next = patches[i + 1];
    // Split where both neighbours do equally well: enough pixels per wave here, enough waves per tile there.
    const pixels = next ? Math.sqrt(size / (2.6 * (patch / next))) : FINEST;
    const to = (2 * Math.PI * size) / (pixels * patch);
    const band = { patch, turn: TURNS[i], from, to };
    from = to;
    return band;
  });
}

/** Tile layout as WGSL constants followed by the library itself. */
export function oceanLibrary(size: 256 | 512 = 256, cascades: 3 | 4 = 3, cutoff = 8): string {
  const bands = layoutBands(size, cascades, cutoff);
  const num = (x: number) => x.toPrecision(9);
  const tiles = bands.map((b) => `vec4f(${num(Math.cos(b.turn) / b.patch)}, ${num(Math.sin(b.turn) / b.patch)}, ${num(b.patch / size)}, ${num(Math.sqrt(b.from * b.to))})`);
  while (tiles.length < 4) tiles.push(tiles[tiles.length - 1]);
  return /* wgsl */ `const ocean_cascades: i32 = ${cascades};
// cos / patch, sin / patch, texel size in metres, typical wavenumber of the band
const ocean_tiles = array<vec4f, 4>(
  ${tiles.join(',\n  ')},
);
${libraryCode}`;
}

export class WindWaves {
  readonly size: 256 | 512;
  readonly cascades: 3 | 4;
  readonly displacement: GPUTexture;
  readonly slope: GPUTexture;
  /** Repeat, trilinear, 16x anisotropic. Use it for both textures. */
  readonly sampler: GPUSampler;
  readonly wind: Wind = { speed: 4.5, direction: Math.PI / 2 - 0.3, fetch: 0, spread: 0.75, film: 0.8, choppiness: 1, depth: 12, whitecaps: 1 };
  /** Expected statistics for the current wind, from the spectrum. */
  stats!: WindWavesStats;
  /**
   * Slope variance of ripples too small for the tiles (along and across the wind)
   * and the wind direction. Pass it to ocean_slope().
   */
  readonly tail = new Float32Array(4);
  /** Metres the gusts have drifted downwind so far. Pass it to ocean_gusts(). */
  travel = 0;
  readonly cutoff: number;

  private readonly bands: Band[];
  private readonly frame: UniformStruct<any>;
  private readonly table: GPUBuffer;
  private readonly buffers: GPUBuffer[];
  private readonly bake: [Kernel, KernelGroup];
  private readonly rows: [Kernel, KernelGroup];
  private readonly columns: [Kernel, KernelGroup];
  private readonly mips: { kernel: Kernel; group: KernelGroup; size: number; layers: number }[] = [];
  private dirty = true;
  private lastTime = Number.NaN;

  constructor(private readonly device: GPUDevice, options: WindWavesOptions = {}) {
    const size = (this.size = options.size ?? 256);
    const cascades = (this.cascades = options.cascades ?? 3);
    this.cutoff = options.cutoff ?? 8;
    this.bands = layoutBands(size, cascades, this.cutoff);

    this.displacement = makeTexture(device, { label: 'ocean.displacement', width: size, layers: cascades, format: 'rgba16float', mips: MIPS });
    this.slope = makeTexture(device, { label: 'ocean.slope', width: size, layers: cascades * 2, format: 'rgba16float', mips: MIPS });
    this.sampler = device.createSampler({
      label: 'ocean', addressModeU: 'repeat', addressModeV: 'repeat',
      magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 16,
    });

    this.frame = new UniformStruct(device, 'OceanFrame', {
      tile: 'array<vec4f,4>', crest: 'array<vec4f,4>',
      turns: 'f32', loopTime: 'f32', choppiness: 'f32', foamDecay: 'f32',
      depth: 'f32', tableStart: 'f32', tableScale: 'f32', windAngle: 'f32', seed: 'u32',
    });
    this.frame.set({ loopTime: LOOP_SECONDS, seed: options.seed ?? 1 });

    const texels = size * size * cascades;
    const storage = (label: string, bytes: number) => device.createBuffer({ label: `ocean.${label}`, size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    const spectrum = storage('spectrum', texels * 16);
    const work = storage('work', texels * 32);
    const foam = storage('foam', texels * 4);
    const twiddle = storage('twiddle', size * 8);
    this.table = storage('table', TABLE_SIZE * 8);
    this.buffers = [spectrum, work, foam, twiddle, this.table];

    const turns = new Float32Array(size * 2);
    for (let i = 0; i < size; i++) {
      turns[i * 2] = Math.cos((2 * Math.PI * i) / size);
      turns[i * 2 + 1] = Math.sin((2 * Math.PI * i) / size);
    }
    device.queue.writeBuffer(twiddle, 0, turns);

    const stages = Math.floor(Math.log2(size) / 2);
    const code = `const OCEAN_N = ${size}u;\nconst OCEAN_LANES = ${size / 4}u;\nconst OCEAN_CASCADES = ${cascades}u;\nconst OCEAN_STAGES = ${stages}u;\nconst OCEAN_RADIX2 = ${4 ** stages !== size};\n${this.frame.wgsl}${fftCode}`;
    const mip0 = (t: GPUTexture) => t.createView({ dimension: '2d-array', baseMipLevel: 0, mipLevelCount: 1 });
    const resources = {
      F: this.frame, spectrumOut: spectrum, spectrumIn: spectrum, spectrumTable: this.table, twiddle, work, foam,
      displacementOut: mip0(this.displacement), slopeOut: mip0(this.slope),
    };
    const make = (entry: string): [Kernel, KernelGroup] => {
      const kernel = new Kernel(device, { label: `ocean.${entry}`, code, entry });
      return [kernel, kernel.group(resources)];
    };
    this.bake = make('bake');
    this.rows = make('rows');
    this.columns = make('columns');

    const down = new Kernel(device, { label: 'ocean.mips', code: mipCode });
    const linearClamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    for (const base of [0, 4]) {
      for (const t of [this.displacement, this.slope]) {
        const level = (i: number) => t.createView({ dimension: '2d-array', baseMipLevel: base + i, mipLevelCount: 1 });
        this.mips.push({
          kernel: down, size: size >> (base + 1), layers: t.depthOrArrayLayers,
          group: down.group({ source: level(0), linearClamp, level1: level(1), level2: level(2), level3: level(3), level4: level(4) }),
        });
      }
    }
    this.setWind({});
  }

  /** Shader library matching the tile layout of this instance. */
  get wgsl(): string { return oceanLibrary(this.size, this.cascades, this.cutoff); }

  /**
   * Cheap enough to call every frame while a slider moves: wave phases stay, only the
   * amplitudes change. Takes effect with the next encode().
   */
  setWind(wind: Partial<Wind>): void {
    Object.assign(this.wind, wind);
    const { speed, direction, choppiness, depth, whitecaps } = this.wind;
    const spectrum = new WindSpectrum({ ...this.wind, fetch: this.wind.fetch || typicalFetch(speed) });
    const { bands } = this;
    const first = bands[0].from;
    const last = bands[bands.length - 1].to;

    this.device.queue.writeBuffer(this.table, 0, spectrum.table(first, last, TABLE_SIZE));

    const perBand = bands.map((b) => ({ ...spectrum.integrate(b.from, b.to), patch: b.patch, longest: (2 * Math.PI) / b.from, shortest: (2 * Math.PI) / b.to }));
    const tail = spectrum.integrate(last, 6000);
    const sum = (f: (b: BandStats) => number) => perBand.reduce((s, b) => s + f(b), 0);
    // Monahan's law never quite reaches zero, but a lone whitecap in a breeze looks like a mistake.
    const onset = Math.min(Math.max((speed - 5) / 3, 0), 1);
    const cover = whitecapCover(speed).total * whitecaps * onset * onset * (3 - 2 * onset);
    this.stats = {
      peakWavelength: (2 * Math.PI) / spectrum.peak,
      significantHeight: 4 * Math.sqrt(sum((b) => b.elevation)),
      slopeAlong: sum((b) => b.along) + tail.along,
      slopeAcross: sum((b) => b.across) + tail.across,
      whitecaps: cover,
      bands: perBand,
      tail,
    };
    this.tail.set([tail.along, tail.across, Math.cos(direction), Math.sin(direction)]);

    // A crest breaks where it is both high and compressed. Elevation and compression are
    // normally distributed with known variances, so the threshold can be placed where the
    // wanted share of the surface exceeds it. Only the largest tile has waves that entrain air.
    const crest = perBand.flatMap((b, i) => {
      if (i > 0 || cover <= 0) return [0, 0, 1000, 0];
      const height = Math.sqrt(b.elevation);
      const squeeze = Math.sqrt(b.compression);
      const both = Math.sqrt(2 + (2 * b.peaking) / (height * squeeze));
      return [1 / (height * both), 1 / (squeeze * both), -lowerQuantile(cover * ACTIVE_SHARE), 1];
    });
    while (crest.length < 16) crest.push(0);

    this.frame.set({
      tile: bands.concat(bands).slice(0, 4).flatMap((b) => [(2 * Math.PI * Math.cos(b.turn)) / b.patch, (2 * Math.PI * Math.sin(b.turn)) / b.patch, b.from, b.to]),
      crest, choppiness, depth, windAngle: direction,
      tableStart: Math.log(first), tableScale: (TABLE_SIZE - 1) / Math.log(last / first),
    });
    this.dirty = true;
  }

  /**
   * Records the transforms and the mip chains for `time` (seconds, any origin). Call
   * once per submission: the parameters go through queue.writeBuffer.
   */
  encode(encoder: GPUCommandEncoder, time: number, profiler?: Profiler): void {
    const { size, cascades } = this;
    const dt = Number.isFinite(this.lastTime) ? Math.min(Math.max(time - this.lastTime, 0), 0.1) : 0;
    this.lastTime = time;
    this.travel += GUST_DRIFT * this.wind.speed * dt;
    const loops = time / LOOP_SECONDS;
    this.frame.set({ turns: loops - Math.floor(loops), foamDecay: Math.exp(-dt / FOAM_LIFE) }).flush();

    const pass = encoder.beginComputePass({ label: 'ocean', ...profiler?.pass('ocean') });
    if (this.dirty) {
      this.bake[0].dispatch(pass, this.bake[1], size, size, cascades);
      this.dirty = false;
    }
    // One workgroup per line, so the counts below are workgroups.
    this.rows[0].dispatch(pass, this.rows[1], size, cascades);
    this.columns[0].dispatch(pass, this.columns[1], size, cascades);
    for (const m of this.mips) m.kernel.dispatch(pass, m.group, m.size, m.size, m.layers);
    pass.end();
  }

  destroy(): void {
    this.displacement.destroy();
    this.slope.destroy();
    for (const b of this.buffers) b.destroy();
    this.frame.buffer.destroy();
  }
}
