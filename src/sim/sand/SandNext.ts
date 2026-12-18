/** Sand surface, its moisture and the water below it. */
import { DOMAIN, WORLD_WGSL, type SandBrush, type SandStamp, type SandTextures, type WaterTextures } from '../../app/contracts.ts';
import type { Profiler } from '../../gpu/profiler.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import { makeTexture, PingPong } from '../../gpu/textures.ts';
import noiseCode from '../../shaders/noise.wgsl?raw';
import type { BodyPool } from '../../render/BodyPool.ts';
import { BEACH, type Scene } from '../../world/scenes/index.ts';
import { startup } from '../../gpu/kernel.ts';
import { BoundKernel } from './BindCache.ts';
import { BodyMaps } from './BodyMaps.ts';
import commonCode from './common.wgsl?raw';
import { DetailField } from './DetailField.ts';
import gridCode from './grid.wgsl?raw';
import groundCode from './ground.wgsl?raw';
import shapesCode from './shapes.wgsl?raw';
import { sandResets } from './Rills.ts';
import { MAX_OPS, Tools, type SandLump, type SandMound } from './Tools.ts';

export interface SandInputs {
  water: WaterTextures;
  /** See SolidMap: r = top, a = bottom of solid bodies. */
  solids: GPUTexture;
  /** The bodies themselves. Without them solids only deflect the water and leave no prints. */
  bodies?: BodyPool;
}

const TILE = 16;
const GROUND = 512;
const SEEP = 1024;
/** Sand in transit is kept for a quarter of the domain around the visitor, in a toroidal grid whose side is a power of two. */
const transitSide = (size: number): number => 2 ** Math.floor(Math.log2(size / 4));

export class Sand {
  readonly height: PingPong;
  readonly state: PingPong;
  /** rgba32float, 512 cells: water table, mean sand height, wiping so far, loss against the original profile. */
  readonly ground: PingPong;
  /** rg32float, 1024 cells: undisturbed height, distance to the mean shoreline (positive inland). */
  readonly origin: GPUTexture;
  /** r32float, m/s of water entering (+) or leaving (-) the surface; read by the water solver. */
  readonly seepage: GPUTexture;
  /** Fine relief around the visitor. */
  readonly detail: DetailField;
  seaLevel = 0;
  filmTime = 6;
  /** Scales the sand moved by running water. */
  transport = 1;
  /** Strength of the vortex that digs around solids. */
  scour = 1;
  /** How strongly moving grains level the bed, relative to the bed load; wears prints away under running water. */
  levelling = 0.3;
  /** Seconds of running water after which single marks have returned to the original profile. */
  recovery = 900;

  private readonly params: UniformStruct<any>;
  private readonly tools: Tools;
  private readonly sampler: GPUSampler;
  private readonly k: Record<'init' | 'touch' | 'scan' | 'list' | 'evolve' | 'bake' | 'fill' | 'soak' | 'seep', BoundKernel>;
  private readonly bodies: BodyMaps;
  private readonly hidden: GPUTexture;
  private readonly tileHidden: GPUBuffer;
  private readonly excess: [GPUBuffer, GPUBuffer];
  private readonly tileFlags: GPUBuffer;
  private readonly tileNeeds: GPUBuffer;
  private readonly tileList: GPUBuffer;
  private readonly tileArgs: GPUBuffer;
  private readonly argsStart: GPUBuffer;
  private readonly feel: GPUBuffer;
  private frame = 0;
  private wake = true;
  private settling = true;

  /**
   * @param size cells along each side of the domain, a multiple of 16; 1024, 2048 or 4096 in the app.
   * @param detailTexels texels along each side of the fine relief, which always has the same texel size.
   * @param scene the place: its ground is the sand at the start and the profile the beach returns to.
   */
  constructor(private readonly device: GPUDevice, readonly size: number, detailTexels = size > 1024 ? 4096 : 2048, scene: Scene = BEACH) {
    if (size % TILE !== 0 || size < 256) throw new Error(`Sand: size ${size} must be a multiple of ${TILE} and at least 256`);
    this.params = new UniformStruct(device, 'SandParams', {
      domain: 'f32', size: 'f32', dx: 'f32', dt: 'f32', seaLevel: 'f32', filmTime: 'f32', transport: 'f32', levelling: 'f32',
      scour: 'f32', recovery: 'f32', pace: 'f32', reach: 'f32', wake: 'f32', frame: 'u32', wakeAll: 'u32',
      mapX: 'f32', mapZ: 'f32', mapHalf: 'f32', bodies: 'u32', moverCount: 'u32', excessWide: 'i32', settle: 'u32',
    });
    this.tools = new Tools(device);
    this.height = new PingPong(device, { label: 'sand.height', width: size, format: 'r32float' });
    this.state = new PingPong(device, { label: 'sand.state', width: size, format: 'rgba16float' });
    this.ground = new PingPong(device, { label: 'sand.ground', width: GROUND, format: 'rgba32float' });
    this.origin = makeTexture(device, { label: 'sand.origin', width: 1024, format: 'rg32float' });
    this.seepage = makeTexture(device, { label: 'sand.seepage', width: SEEP, format: 'r32float' });
    this.hidden = makeTexture(device, { label: 'sand.hidden', width: size, format: 'rg32float' });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.detail = new DetailField(device, this.tools, detailTexels);
    this.bodies = new BodyMaps(device, this.origin, detailTexels / 2, Math.min(size, 2048));

    const tiles = (size / TILE) ** 2;
    const storage = (label: string, bytes: number, extra = 0): GPUBuffer =>
      device.createBuffer({ label, size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | extra });
    this.tileFlags = storage('sand.tileFlags', tiles * 4);
    this.tileNeeds = storage('sand.tileNeeds', tiles * 4);
    this.tileHidden = storage('sand.tileHidden', tiles * 4);
    const excessBytes = transitSide(size) ** 2 * 4;
    this.excess = [storage('sand.excess0', excessBytes), storage('sand.excess1', excessBytes)];
    this.tileList = storage('sand.tileList', tiles * 4);
    this.tileArgs = storage('sand.tileArgs', 12, GPUBufferUsage.INDIRECT);
    this.argsStart = storage('sand.argsStart', 12);
    this.feel = storage('sand.feel', MAX_OPS * 16);
    device.queue.writeBuffer(this.argsStart, 0, new Uint32Array([0, 1, 1]));

    const head = this.params.wgsl + this.tools.uniform.wgsl + noiseCode + WORLD_WGSL + scene.terrain + commonCode;
    const grid = (entry: string): BoundKernel => new BoundKernel(device, `sand.${entry}`, head + shapesCode + gridCode, entry);
    const ground = (entry: string): BoundKernel => new BoundKernel(device, `sand.${entry}`, head + groundCode, entry);
    this.k = {
      init: grid('init'), touch: grid('touch'), scan: grid('scan'), list: grid('list'), evolve: grid('evolve'),
      bake: ground('bake'), fill: ground('fill'), soak: ground('soak'), seep: ground('seep'),
    };
    // The first reset waits for the compiled pipelines while the page loads, see startup().
    startup(device, 'sand.reset', () => this.reset());
  }

  get textures(): SandTextures { return { height: this.height.read, state: this.state.read }; }

  /** Works the sand with a round tool. Call once per frame while the tool is in use. */
  brush(b: SandBrush): void { this.tools.brush(b); }

  /** Presses a bare foot into the sand. */
  stamp(s: SandStamp): void { this.tools.stamp(s); }

  /** Heap of a ball of sand that came apart, or the hollow a handful left. */
  mound(m: SandMound): void { this.tools.mound(m); }

  /** A firm lump of damp sand, as a ball of sand set into the beach. */
  lump(l: SandLump): void { this.tools.lump(l); }

  /** Where fine detail is wanted: the spot on the ground the visitor looks at from close by, or his feet. */
  focus(x: number, z: number): void { this.detail.follow(x, z); }

  /** Small stones and shells that are not in the body pool: a storage buffer of vec4f(x, y, z, radius) in metres. */
  setPebbles(buffer: GPUBuffer | null, count: number): void { this.detail.setPebbles(buffer, count); }

  /** Takes the sand out of all solids without piling it up around them. For objects that are placed, not dropped. */
  settle(): void { this.settling = true; this.wake = true; }

  /** Back to the untouched beach. */
  reset(): void {
    const { k, params: P, sampler: smp } = this;
    // The rills that poured water cut are gone with it.
    sandResets.count++;
    this.setParams(0, false);
    this.tools.clear();
    const enc = this.device.createCommandEncoder({ label: 'sand.reset' });
    for (const b of [this.tileFlags, this.tileHidden, ...this.excess]) enc.clearBuffer(b);
    const pass = enc.beginComputePass({ label: 'sand.reset' });
    k.bake.run(pass, { P, originOut: this.origin }, this.origin.width, this.origin.height);
    // Tiles that never wake must look the same in both textures.
    for (let i = 0; i < 2; i++) {
      k.init.run(pass, { P, heightOut: this.height.write, stateOut: this.state.write }, this.size, this.size);
      k.fill.run(pass, { P, originTex: this.origin, smp, groundOut: this.ground.write }, GROUND, GROUND);
      this.height.swap();
      this.state.swap();
      this.ground.swap();
    }
    pass.end();
    this.detail.reset(enc);
    this.device.queue.submit([enc.finish()]);
    this.wake = true;
    this.settling = true;
  }

  private setParams(dt: number, bodies: boolean, settle = false): void {
    const dx = DOMAIN / this.size;
    this.params.set({
      domain: DOMAIN, size: this.size, dx, dt, seaLevel: this.seaLevel, filmTime: this.filmTime, transport: this.transport, levelling: this.levelling,
      scour: this.scour, recovery: this.recovery, pace: Math.min(dt * 60, 1.2), reach: Math.min(0.28, 12 * dx), wake: Math.min(0.9, 26 * dx),
      frame: this.frame, wakeAll: this.wake ? 1 : 0,
      mapX: this.detail.window[0], mapZ: this.detail.window[1], mapHalf: 0.5 * this.detail.mapped - 0.3, bodies: bodies ? 1 : 0, moverCount: this.bodies.moverCount,
      excessWide: transitSide(this.size), settle: settle ? 1 : 0,
    }).flush();
  }

  /** One step of the sand after the water has moved. At most one step per encoder. */
  step(encoder: GPUCommandEncoder, dt: number, inputs: SandInputs, profiler?: Profiler): void {
    const { k, params: P, sampler: smp, height, state, ground } = this;
    const O = this.tools.uniform;
    const waterTex = inputs.water.state;
    const flowTex = inputs.water.flow;
    const solidTex = inputs.solids;
    const originTex = this.origin;
    const ops = this.tools.flush(dt);
    this.frame++;
    const { detail, bodies } = this;
    const settle = this.settling;
    this.settling = false;
    detail.scroll();
    bodies.update(encoder, dt, inputs.bodies, [detail.window[0], detail.window[1]], detail.mapped, settle, profiler);
    this.setParams(dt, !!inputs.bodies, settle);
    this.wake = false;

    const excessIn = this.excess[this.frame & 1];
    const excessOut = this.excess[1 - (this.frame & 1)];
    encoder.clearBuffer(excessOut);
    encoder.copyBufferToBuffer(this.argsStart, 0, this.tileArgs, 0, 12);
    const { tileFlags, tileHidden } = this;
    const { movers, motions } = bodies;
    const pass = encoder.beginComputePass({ label: 'sand', ...profiler?.pass('sand') });
    k.soak.run(pass, {
      P, originTex, groundIn: ground.read, groundOut: ground.write, heightIn: height.read, stateIn: state.read, waterTex, flowTex, solidTex, smp,
    }, GROUND, GROUND);
    ground.swap();
    if (ops) k.touch.run(pass, { P, O, heightIn: height.read, stateIn: state.read, originTex, groundTex: ground.read, smp, feelOut: this.feel }, MAX_OPS);
    const tiles = this.size / TILE;
    k.scan.run(pass, { P, O, heightIn: height.read, waterTex, solidTex, smp, movers, tileFlags, tileNeeds: this.tileNeeds }, tiles, tiles);
    k.list.run(pass, { P, tileNeeds: this.tileNeeds, tileArgs: this.tileArgs, tileList: this.tileList }, tiles, tiles);
    k.evolve.runIndirect(pass, {
      P, O, heightIn: height.read, heightOut: height.write, stateIn: state.read, stateOut: state.write, hiddenOut: this.hidden,
      waterTex, flowTex, solidTex, groundTex: ground.read, originTex, underTex: bodies.wide, fixedTex: bodies.fixedWide, smp,
      tileFlags, tileHidden, tiles: this.tileList, feel: this.feel, movers, motions, excessIn, excessOut,
    }, this.tileArgs);
    height.swap();
    state.swap();
    k.seep.run(pass, { P, heightIn: height.read, stateIn: state.read, groundIn: ground.read, waterTex, smp, seepOut: this.seepage }, SEEP, SEEP);
    pass.end();
    detail.encode(encoder, dt, {
      height: height.read, heightBefore: height.write, hidden: this.hidden, state: state.read, ground: ground.read, origin: originTex,
      water: waterTex, flow: flowTex, feel: this.feel, tileHidden, tileFlags, excess: excessOut, excessWide: transitSide(this.size), bodies, settle,
    }, profiler);
  }
}
