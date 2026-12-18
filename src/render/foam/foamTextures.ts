/**
 * Start-up bake of the foam look-up textures. Everything is tileable, mip-mapped and
 * independent of the simulation, so it runs once and is shared by every material.
 */
import { Kernel, startup, type Resource } from '../../gpu/kernel.ts';
import type { Profiler } from '../../gpu/profiler.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import { makeTexture } from '../../gpu/textures.ts';
import bakeSource from './foamBake.wgsl?raw';
import librarySource from '../../shaders/foam.wgsl?raw';

/** Functions and constants for the run-time shader. Free of bindings, every name starts with `foam_` or `Foam`. */
export const FOAM_WGSL: string = librarySource;

export interface FoamBakeOptions {
  /** Texels per edge of the small bubble and lace textures. 2048 is meant for high settings, 1024 for low ones. */
  size?: 1024 | 2048;
  salt?: number;
  /** Records the GPU time of each bake stage under `foam.*`. */
  profiler?: Profiler;
}

export interface FoamTextures {
  /** rgba16float: Gaussian rank of the lace field, its gradient per metre, its square. */
  lace: GPUTexture;
  /** rgba8unorm: bubble height, position inside the bubble, pop order. */
  raft: GPUTexture;
  /** rgba16float: offset from the bubble centre in mm, distance to the edge in mm, pop order. */
  dome: GPUTexture;
  /** rgba16float, 64 x 16: average white, film, pit and dim share for a thickness and its spread inside a pixel. */
  response: GPUTexture;
  /** Repeating, trilinear, anisotropic. One sampler serves all foam textures. */
  sampler: GPUSampler;
  bytes: number;
  destroy(): void;
}

/** Tile sizes live in the WGSL library; read them from there so both sides always agree. */
export function foamConst(name: string): number {
  const m = new RegExp(`const\\s+${name}\\s*:\\s*f32\\s*=\\s*([-\\d.e]+)`).exec(librarySource);
  if (!m) throw new Error(`foam.wgsl: constant ${name} not found`);
  return Number(m[1]);
}

const FIELDS = {
  grid: 'u32', size: 'u32', salt: 'u32', tile: 'f32',
  rMin: 'f32', rMax: 'f32', rPow: 'f32', keep: 'f32',
  contact: 'f32', attract: 'f32', reach: 'f32', roam: 'f32',
  cluster: 'f32', clusterFreq: 'f32', smoothing: 'f32', solidOnly: 'f32',
} as const;

type Layer = { [K in keyof typeof FIELDS]: number };

const BINS = 4096;

export function createFoamTextures(device: GPUDevice, options: FoamBakeOptions = {}): FoamTextures {
  const size = options.size ?? 2048;
  const salt = options.salt ?? 1;
  const layers: Record<'raft' | 'dome' | 'lace', Layer> = {
    // Cells of 6.5 mm, bubbles of 3.4 to 8.6 mm (mean 5.3), about 22 000 per square metre, in clusters.
    raft: {
      grid: 120, size, salt, tile: foamConst('foam_RAFT_TILE'),
      rMin: 0.26, rMax: 0.66, rPow: 1.7, keep: 0.95, contact: 0.80, attract: 0.15, reach: 0.4, roam: 1.6,
      cluster: 0, clusterFreq: 8, smoothing: 0, solidOnly: 1,
    },
    // Cells of 2.7 cm, bubbles of 9 to 33 mm, median about 18. Many candidates; the shader shows a subset per tile.
    dome: {
      grid: 52, size: 1024, salt: salt + 1, tile: foamConst('foam_DOME_TILE'),
      rMin: 0.16, rMax: 0.62, rPow: 1.3, keep: 0.9, contact: 1.0, attract: 0.35, reach: 0.5, roam: 1.2,
      cluster: 0.4, clusterFreq: 9, smoothing: 0, solidOnly: 0,
    },
    // Cells of 13 cm, holes of 5 to 38 cm. Groups of holes open together over
    // stretches of about 80 cm, leaving thicker connected rafts between them.
    lace: {
      grid: 48, size, salt: salt + 2, tile: foamConst('foam_LACE_TILE'),
      rMin: 0.20, rMax: 1.45, rPow: 2.2, keep: 1, contact: 0.97, attract: 0.1, reach: 0.3, roam: 1.2,
      cluster: 0.4, clusterFreq: 8, smoothing: 12, solidOnly: 0,
    },
  };

  const code = (P: UniformStruct<typeof FIELDS>, format: string) => librarySource + P.wgsl + bakeSource.replace('OUT_FORMAT', format);
  const kernels = new Map<string, Kernel>();
  const kernel = (P: UniformStruct<typeof FIELDS>, entry: string, format = 'rgba16float') => {
    const key = `${entry}:${format}`;
    let k = kernels.get(key);
    if (!k) kernels.set(key, (k = new Kernel(device, { label: `foam.${key}`, code: code(P, format), entry })));
    return k;
  };

  // One submission per stage: a slow or busy GPU then never works on a single one long enough
  // for the driver to take it for a hang. While the page loads they wait for the compiled pipelines (startup()).
  let pass: GPUComputePassEncoder;
  const stage = (label: string, body: () => void) => startup(device, label, () => {
    const enc = device.createCommandEncoder({ label });
    pass = enc.beginComputePass({ label, ...(options.profiler?.pass(label) ?? {}) });
    body();
    pass.end();
    device.queue.submit([enc.finish()]);
  });
  const trash: { destroy(): void }[] = [];
  const buffer = (label: string, bytes: number) => {
    const b = device.createBuffer({ label, size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    trash.push(b);
    return b;
  };
  const params = (name: keyof typeof layers) => {
    const P = new UniformStruct(device, 'FoamBake', FIELDS).set(layers[name]).flush();
    trash.push(P.buffer);
    return P;
  };
  const run = (k: Kernel, res: Record<string, Resource>, n: number, m = n) => k.dispatch(pass, k.group(res), n, m);

  /** Seeds one disc per cell and lets them push each other into a packing. */
  const pack = (P: UniformStruct<typeof FIELDS>, grid: number, steps: number, separate = false): GPUBuffer => {
    let a = buffer('foam.discs.a', grid * grid * 16);
    let b = buffer('foam.discs.b', grid * grid * 16);
    run(kernel(P, 'seed'), { P, discsOut: a }, grid);
    for (let i = 0; i < steps; i++) {
      run(kernel(P, 'relax'), { P, discsIn: a, discsOut: b }, grid);
      [a, b] = [b, a];
    }
    if (!separate) return a;
    run(kernel(P, 'separate'), { P, discsIn: a, discsOut: b }, grid);
    return b;
  };
  const rank = (P: UniformStruct<typeof FIELDS>, raw: GPUTexture): GPUBuffer => {
    const bins = buffer('foam.bins', BINS * 4);
    const cdf = buffer('foam.cdf', (BINS + 1) * 4);
    run(kernel(P, 'histogram'), { P, raw, bins }, raw.width);
    run(kernel(P, 'cumulate'), { bins, cdfOut: cdf }, 1);
    return cdf;
  };
  const rawTexture = (label: string, n: number) => {
    const t = makeTexture(device, { label, width: n, format: 'rgba32float' });
    trash.push(t);
    return t;
  };
  const mipped = (label: string, n: number, format: GPUTextureFormat) =>
    makeTexture(device, { label, width: n, format, mips: Math.log2(n) + 1 });
  const level = (t: GPUTexture, i: number) => t.createView({ baseMipLevel: i, mipLevelCount: 1 });
  const mips = (P: UniformStruct<typeof FIELDS>, t: GPUTexture) => {
    for (let i = 1; i < t.mipLevelCount; i++) {
      run(kernel(P, 'mip', t.format), { raw: level(t, i - 1), dst: level(t, i) }, Math.max(1, t.width >> i));
    }
  };

  const raftP = params('raft');
  const raft = mipped('foam.raft', size, 'rgba8unorm');
  // Every kernel up front, so that they compile side by side before the first stage runs.
  const entries: [string, string?][] = [
    ['seed'], ['relax'], ['separate'], ['histogram'], ['cumulate'], ['raster_raft'], ['finish_raft', raft.format], ['raster_dome'], ['raster_lace'],
    ['rank_lace'], ['finish_lace'], ['respond'], ['respond_table'], ['mip', 'rgba8unorm'], ['mip', 'rgba16float'],
  ];
  for (const [entry, format] of entries) kernel(raftP, entry, format);
  const raftRaw = rawTexture('foam.raft.raw', size);
  stage('foam.raft', () => {
    run(kernel(raftP, 'raster_raft'), { P: raftP, discsIn: pack(raftP, layers.raft.grid, 24), rawOut: raftRaw }, size);
    run(kernel(raftP, 'finish_raft', raft.format), { raw: raftRaw, cdf: rank(raftP, raftRaw), dst: level(raft, 0) }, size);
    mips(raftP, raft);
  });

  const domeP = params('dome');
  const dome = mipped('foam.dome', layers.dome.size, 'rgba16float');
  stage('foam.dome', () => {
    run(kernel(domeP, 'raster_dome'), { P: domeP, discsIn: pack(domeP, layers.dome.grid, 60, true), dst: level(dome, 0) }, dome.width);
    mips(domeP, dome);
  });

  const laceP = params('lace');
  const lace = mipped('foam.lace', size, 'rgba16float');
  const laceRaw = rawTexture('foam.lace.raw', size);
  const laceRanked = rawTexture('foam.lace.ranked', size);
  stage('foam.lace', () => {
    run(kernel(laceP, 'raster_lace'), { P: laceP, discsIn: pack(laceP, layers.lace.grid, 60), rawOut: laceRaw }, size);
  });
  stage('foam.lace.rank', () => {
    run(kernel(laceP, 'rank_lace'), { P: laceP, raw: laceRaw, cdf: rank(laceP, laceRaw), rawOut: laceRanked }, size);
  });
  stage('foam.lace.finish', () => {
    run(kernel(laceP, 'finish_lace'), { P: laceP, raw: laceRanked, dst: level(lace, 0) }, size);
    mips(laceP, lace);
  });

  const response = makeTexture(device, { label: 'foam.response', width: 64, height: 16, format: 'rgba16float' });
  stage('foam.response', () => {
    const curve = buffer('foam.curve', 64 * 64 * 16);
    run(kernel(raftP, 'respond'), { P: raftP, raw: level(raft, 0), curveOut: curve }, 64);
    run(kernel(raftP, 'respond_table'), { curve, dst: response }, 64, 16);
  });

  startup(device, 'foam.done', () => void device.queue.onSubmittedWorkDone().then(() => trash.forEach((t) => t.destroy())));

  const sampler = device.createSampler({
    label: 'foam', addressModeU: 'repeat', addressModeV: 'repeat',
    magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 8,
  });
  const texelBytes: Partial<Record<GPUTextureFormat, number>> = { rgba8unorm: 4, rgba16float: 8 };
  const bytes = [lace, raft, dome].reduce((s, t) => s + t.width * t.height * (texelBytes[t.format] ?? 8) * 4 / 3, 0);
  return {
    lace, raft, dome, response, sampler, bytes,
    destroy() { for (const t of [lace, raft, dome, response]) t.destroy(); },
  };
}
