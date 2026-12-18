/**
 * Fine sand relief around the visitor: a height offset of about 6 mm per texel
 * in a window that follows the view and wraps around at its edges. Tiles that
 * leave the window are kept in a bank on the GPU and come back unchanged, apart
 * from what the waves did to them meanwhile.
 */
import { DOMAIN } from '../../app/contracts.ts';
import type { Profiler } from '../../gpu/profiler.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import { makeTexture } from '../../gpu/textures.ts';
import noiseCode from '../../shaders/noise.wgsl?raw';
import { BoundKernel } from './BindCache.ts';
import type { BodyMaps } from './BodyMaps.ts';
import commonCode from './common.wgsl?raw';
import detailCode from './detail.wgsl?raw';
import sampleCode from './sample.wgsl?raw';
import shapesCode from './shapes.wgsl?raw';
import type { Tools } from './Tools.ts';

/** Metres per texel; 32 of them make a tile, 384 tiles the simulated domain. */
export const DETAIL_TEXEL = DOMAIN / 12288;
const SIDE = 32;
const PAGES = 384;
const MIPS = 4;
/** Tiles worked on per step. */
const MAX_JOBS = 4096;
/** Tiles the bank holds, 2 kB each. */
const BANK = 8192;

export interface DetailInputs {
  height: GPUTexture;
  heightBefore: GPUTexture;
  /** What the fine surface has to take out again of the change of the main grid. */
  hidden: GPUTexture;
  state: GPUTexture;
  ground: GPUTexture;
  origin: GPUTexture;
  water: GPUTexture;
  flow: GPUTexture;
  feel: GPUBuffer;
  /** Per tile of the main grid: did anything go into `hidden`? */
  tileHidden: GPUBuffer;
  tileFlags: GPUBuffer;
  /** Sand cut out by bodies or erased from the fine relief, for the main grid to put down. */
  excess: GPUBuffer;
  /** Side of the toroidal grid of `excess` in cells of the main grid, a power of two. */
  excessWide: number;
  bodies: BodyMaps;
  /** Bodies were placed: fit the sand to them without a rim. */
  settle: boolean;
}

export class DetailField {
  /** r32float with mips, metres to add to the spline surface of the main grid. Repeats every `size` metres. */
  readonly texture: GPUTexture;
  /** For sandsim_relief and friends: centre x, centre z, size in metres, texels per side. */
  readonly window: Float32Array<ArrayBuffer>;
  readonly size: number;
  readonly texels: number;
  /** Edge length of the area around the centre in which bodies cut exact prints, metres. */
  readonly mapped: number;

  private readonly tiles: number;
  private origin: [number, number];
  private target: [number, number] = [0, -2];
  private moved = 0;
  private readonly params: UniformStruct<any>;
  private readonly sampler: GPUSampler;
  private readonly k: Record<'save' | 'restore' | 'store' | 'announce' | 'pick' | 'refine', BoundKernel>;
  private readonly tileState: GPUBuffer;
  private readonly tileMarks: GPUBuffer;
  private readonly jobs: GPUBuffer;
  private readonly jobArgs: GPUBuffer;
  private readonly argsStart: GPUBuffer;
  private readonly fresh: GPUBuffer;
  private readonly moves: GPUBuffer;
  private readonly bank: GPUBuffer;
  private readonly bankPages: GPUBuffer;
  private readonly bankOwner: GPUBuffer;
  private readonly bankHead: GPUBuffer;
  private readonly noPebbles: GPUBuffer;
  private pebbles: GPUBuffer | null = null;
  private pebbleCount = 0;
  private frame = 0;

  constructor(private readonly device: GPUDevice, private readonly tools: Tools, texels = 4096) {
    this.texels = texels;
    this.tiles = texels / SIDE;
    this.size = texels * DETAIL_TEXEL;
    this.mapped = 0.5 * this.size;
    this.window = new Float32Array([0, 0, this.size, texels]);
    this.origin = this.wanted();
    this.texture = makeTexture(device, { label: 'sand.detail', width: texels, format: 'r32float', mips: MIPS });
    this.params = new UniformStruct(device, 'SandDetail', {
      domain: 'f32', texel: 'f32', cell: 'f32', dt: 'f32', pace: 'f32', centreX: 'f32', centreZ: 'f32', mapped: 'f32',
      originX: 'i32', originZ: 'i32', tiles: 'i32', pages: 'i32', maxJobs: 'i32', bankSize: 'i32', frame: 'u32', bodies: 'u32',
      pebbleCount: 'u32', boulderCount: 'u32', moverCount: 'u32', settle: 'u32', mainTiles: 'i32', excessWide: 'i32',
    });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });

    const storage = (label: string, bytes: number, extra = 0): GPUBuffer =>
      device.createBuffer({ label, size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | extra });
    const count = this.tiles * this.tiles;
    this.tileState = storage('sand.detail.state', count * 4);
    this.tileMarks = storage('sand.detail.marks', count * 4);
    this.jobs = storage('sand.detail.jobs', MAX_JOBS * 4);
    this.jobArgs = storage('sand.detail.args', 12, GPUBufferUsage.INDIRECT);
    this.argsStart = storage('sand.detail.argsStart', 12);
    device.queue.writeBuffer(this.argsStart, 0, new Uint32Array([0, 1, 1]));
    this.fresh = storage('sand.detail.fresh', MAX_JOBS * SIDE * SIDE * 4);
    this.moves = storage('sand.detail.moves', MAX_JOBS * 16);
    this.bank = storage('sand.bank', BANK * SIDE * SIDE * 2);
    this.bankPages = storage('sand.bank.pages', PAGES * PAGES * 4);
    this.bankOwner = storage('sand.bank.owner', BANK * 8);
    this.bankHead = storage('sand.bank.head', 4);
    this.noPebbles = storage('sand.noPebbles', 16);

    const code = this.params.wgsl + tools.uniform.wgsl + noiseCode + commonCode + shapesCode + sampleCode + detailCode;
    const kernel = (entry: string): BoundKernel => new BoundKernel(device, `sand.detail.${entry}`, code, entry);
    this.k = { save: kernel('save'), restore: kernel('restore'), store: kernel('store'), announce: kernel('announce'), pick: kernel('pick'), refine: kernel('refine') };
  }

  private wanted(): [number, number] {
    const side = SIDE * DETAIL_TEXEL;
    return [Math.round(this.target[0] / side) - this.tiles / 2, Math.round(this.target[1] / side) - this.tiles / 2];
  }

  /** Where detail is wanted, usually below or a little ahead of the camera. */
  follow(x: number, z: number): void {
    // Some slack keeps the window from twitching back and forth.
    const side = SIDE * DETAIL_TEXEL;
    if (Math.max(Math.abs(x - this.target[0]), Math.abs(z - this.target[1])) > 2.5 * side) this.target = [x, z];
  }

  /** Small stones that are not part of the body pool: vec4f(x, y, z, radius) each. */
  setPebbles(buffer: GPUBuffer | null, count: number): void {
    this.pebbles = buffer;
    this.pebbleCount = buffer ? count : 0;
  }

  reset(encoder: GPUCommandEncoder): void {
    for (const b of [this.tileState, this.tileMarks, this.bankPages, this.bankOwner, this.bankHead]) encoder.clearBuffer(b);
    const zero = new Float32Array(this.texels * 64);
    for (let m = 0; m < MIPS; m++) {
      const n = this.texels >> m;
      for (let y = 0; y < n; y += 64) this.device.queue.writeTexture({ texture: this.texture, mipLevel: m, origin: [0, y] }, zero, { bytesPerRow: n * 4 }, [n, Math.min(64, n - y)]);
    }
    // Nothing has a history now, so the window may jump.
    this.origin = this.wanted();
    this.fresher = true;
  }
  private fresher = true;

  /** Moves the window towards its target. Call once per step before anything reads `window`. */
  scroll(): void {
    const [wx, wz] = this.wanted();
    const [ox, oz] = this.origin;
    // At most what fits into one step and leaves the mapped middle inside the old window;
    // a jump across the island takes a few steps.
    const limit = Math.min(Math.floor(MAX_JOBS / this.tiles / 2), this.tiles / 8);
    const nx = ox + Math.max(-limit, Math.min(limit, wx - ox));
    const nz = oz + Math.max(-limit, Math.min(limit, wz - oz));
    const n = this.tiles;
    this.moved = 0;
    if (nx !== ox || nz !== oz) {
      const list: number[] = [];
      const place = (slot: number, origin: number): number => origin + (((slot - origin) % n) + n) % n;
      for (let sz = 0; sz < n; sz++) {
        const z0 = place(sz, oz), z1 = place(sz, nz);
        for (let sx = 0; sx < n; sx++) {
          const x0 = place(sx, ox), x1 = place(sx, nx);
          if (x0 !== x1 || z0 !== z1) list.push(x0, z0, x1, z1);
        }
      }
      this.device.queue.writeBuffer(this.moves, 0, new Int32Array(list));
      this.origin = [nx, nz];
      this.moved = list.length / 4;
    }
    const side = SIDE * DETAIL_TEXEL;
    this.window[0] = (this.origin[0] + n / 2) * side;
    this.window[1] = (this.origin[1] + n / 2) * side;
  }

  /** Second half of a step, after the main grid has moved. */
  encode(encoder: GPUCommandEncoder, dt: number, r: DetailInputs, profiler?: Profiler): void {
    const { k, params: D, sampler: smp, tileState, jobs, moved } = this;
    const { bodies } = r;
    const O = this.tools.uniform;
    D.set({
      domain: DOMAIN, texel: DETAIL_TEXEL, cell: DOMAIN / r.height.width, dt, pace: Math.min(dt * 60, 1.2),
      centreX: this.window[0], centreZ: this.window[1], mapped: this.mapped, originX: this.origin[0], originZ: this.origin[1], tiles: this.tiles, pages: PAGES,
      maxJobs: MAX_JOBS, bankSize: BANK, frame: this.frame++, bodies: bodies.any ? 1 : 0, pebbleCount: this.pebbleCount, boulderCount: bodies.boulderCount, moverCount: bodies.moverCount,
      // After a reset every tile is as good as new.
      settle: r.settle || this.fresher ? 1 : 0, mainTiles: r.height.width / 16, excessWide: r.excessWide,
    }).flush();
    this.fresher = false;

    encoder.copyBufferToBuffer(this.argsStart, 0, this.jobArgs, 0, 12);
    const pass = encoder.beginComputePass({ label: 'sand.detail', ...profiler?.pass('sand.detail') });
    const detailOut = Object.fromEntries([0, 1, 2, 3].map((m) => [`detailOut${m}`, this.mip(m)]));
    const store = { D, jobs, freshIn: this.fresh, ...detailOut };
    const { moves, bank, bankPages, bankOwner, bankHead } = this;
    if (moved) {
      k.save.run(pass, { D, moves, tileState, bank, bankPages, bankOwner, bankHead, detailIn: this.texture, groundTex: r.ground, smp }, moved * 16, 16);
      k.restore.run(pass, { D, moves, tileState, bank, bankPages, bankOwner, jobsOut: jobs, freshOut: this.fresh, groundTex: r.ground, smp }, moved * 16, 16);
      k.store.run(pass, store, moved * 16, 16);
    }
    const around = { D, O, heightTex: r.height, heightOld: r.heightBefore, waterTex: r.water, flowTex: r.flow, smp, tileState };
    const stones = { pebbles: this.pebbles ?? this.noPebbles, boulders: bodies.boulders };
    const count = Math.max(this.pebbleCount, bodies.boulderCount);
    if (count) k.announce.run(pass, { ...around, ...stones, tileMarks: this.tileMarks }, count);
    k.pick.run(pass, { ...around, tileMarks: this.tileMarks, movers: bodies.movers, tileHidden: r.tileHidden, jobArgs: this.jobArgs, jobsOut: jobs, bodyTex: bodies.fine }, this.tiles, this.tiles);
    k.refine.runIndirect(pass, {
      ...around, ...stones, jobs, freshOut: this.fresh, feel: r.feel, excess: r.excess, tileFlags: r.tileFlags,
      detailIn: this.texture, hiddenTex: r.hidden, stateTex: r.state, groundTex: r.ground, originTex: r.origin, bodyTex: bodies.fine, fixedTex: bodies.fixedFine,
    }, this.jobArgs);
    k.store.runIndirect(pass, store, this.jobArgs);
    pass.end();
  }

  private readonly mipViews: GPUTextureView[] = [];
  private mip(level: number): GPUTextureView {
    return (this.mipViews[level] ??= this.texture.createView({ baseMipLevel: level, mipLevelCount: 1 }));
  }
}
