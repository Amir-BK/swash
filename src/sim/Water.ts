/**
 * Shallow water solver. Owns the water textures, knows nothing about rendering.
 * The time step follows the cell size, so quality levels only change `size`.
 */
import { DOMAIN, GRAVITY, SHELF_DEPTH, WORLD_WGSL, type WaterTextures } from '../app/contracts.ts';
import { Kernel, type KernelGroup } from '../gpu/kernel.ts';
import type { Profiler } from '../gpu/profiler.ts';
import { Readback } from '../gpu/readback.ts';
import { UniformStruct } from '../gpu/struct.ts';
import { makeTexture, PingPong } from '../gpu/textures.ts';
import type { LongWaves } from '../ocean/longwaves.ts';
import { SEA_WGSL } from '../ocean/seaSample.ts';
import foamLibrary from '../shaders/foam.wgsl?raw';
import noise from '../shaders/noise.wgsl?raw';
import waterCode from './water.wgsl?raw';
import surfCode from './surf.wgsl?raw';
import { BEACH, type Scene } from '../world/scenes/index.ts';

export const MAX_IMPULSES = 24;
const MAX_STEPS = 20;
/** Frames over which the time step remembers what the sources poured, while the GPU's measure of the deepest water is on its way back. */
const POUR_FRAMES = 16;
/** Cells per step that deep water may cross, FLOW_COURANT_DEEP in water.wgsl; the time step keeps the fastest below it. */
const FLOW_COURANT_DEEP = 0.3;
// The solver and the surface must agree on which gaps are closed to water.
const BED_CONTACT = /* wgsl */ `
fn touches_bed(bottom: f32, bed: f32) -> bool { return bottom <= bed + 0.03; }
`;

/**
 * Seconds between resets of one drift phase; the two phases are half a period apart. Even as a raft
 * (foam_RAFT_FOLLOW in foam.wgsl) the pattern in the backwash is drawn out by about 2 : 1 per second:
 * with 2.4 s under 1 % of the foam in the swash shows more than 5 : 1, with 3.6 s 13 %.
 */
export const DRIFT_PERIOD = 2.4;
/** Levels of `surface`: the mesh far away reads coarser ones, see water_level_at in water.wgsl. */
export const SURFACE_MIPS = 6;

export interface Impulse {
  x: number; z: number; radius: number;
  /** Metres added to the water column in the centre, negative digs a crater. */
  lift?: number;
  /** Velocity added along x and z in m/s. */
  pushX?: number; pushZ?: number;
  /** Velocity away from the centre in m/s. */
  radial?: number;
  foam?: number;
}

/** Most sources per step; more wait for the next one, nothing is dropped. */
export const MAX_SOURCES = 16;
/** Cut-off of a source's footprint in units of its radius squared, see source_weight in water.wgsl. */
const SOURCE_REACH2 = 6;

/**
 * Water that comes into the solver or leaves it at one spot, on wet or dry cells alike: poured from a
 * bucket (volume > 0) or scooped out of the sea or a puddle (volume < 0). Unlike an impulse it changes
 * the amount of water, exactly by `volume`; taking never takes more than is there, see `taken`.
 */
export interface WaterSource {
  x: number; z: number;
  /** Radius of the Gaussian footprint in metres; at least about one cell is used. */
  radius: number;
  /** Cubic metres in this step: added when positive, taken when negative. */
  volume: number;
  /** Velocity of the water that arrives in m/s; it mixes into the flow by mass. */
  vx?: number; vz?: number;
  /**
   * Whose book it goes into: 'pail' (the default, booked in micro litres, see `taken`) or 'orb', the water orb's,
   * booked in coarser units because it moves cubic metres in a frame (see `drawn`).
   */
  book?: 'pail' | 'orb';
}

const PARAMS = {
  dt: 'f32', dx: 'f32', time: 'f32', frameDt: 'f32',
  seaLevel: 'f32', g: 'f32', manning: 'f32', calm: 'f32',
  rim: 'f32', swellGain: 'f32', foamGain: 'f32', foamLife: 'f32',
  driftReset: 'u32', reset: 'u32', driftCycle: 'f32', seep: 'f32',
} as const;

export class Water {
  readonly dx: number;
  readonly state: PingPong;
  readonly foam: PingPong;
  readonly drift: PingPong;
  /** r32float: how wet the stones are that water ran over from above, see damp in surf.wgsl. */
  readonly damp: PingPong;
  /** Drawn surface, rg32float (level, depth) with SURFACE_MIPS levels; fronts have faces here. */
  readonly surface: GPUTexture;
  /** Level and depth of free water after accounting for the space occupied by solids. */
  private readonly freeWater: GPUTexture;
  /** Drawn surface before the fronts get their faces. Only exposed stone carries negative depth. */
  private readonly surfaceBase: GPUTexture;
  /** Per block of cells: highest and lowest level of its steep drops, steepest slope, facing angle. */
  private readonly fronts: GPUTexture;
  /** Per block: where faces go, premultiplied (height, facing, weight), with a memory of a few frames. */
  private readonly zones: PingPong;
  /** Per front block, travelling with the bore: velocity, breaking strength and coverage. */
  readonly rollers: PingPong;
  private readonly frontBlock: number;
  private readonly surfaceLevels: GPUTextureView[] = [];
  /** Surface slope xz, local roller intensity and propagation speed in m/s. */
  readonly slope: GPUTexture;
  readonly flow: GPUTexture;
  readonly load: PingPong;
  /** Per block of about 37 cm: velocity of the foam raft, premultiplied (velocity * wet, wet), see raft in surf.wgsl. */
  private readonly raft: GPUTexture;
  private readonly raftBlock: number;

  seaLevel = 0;
  swellGain = 0;
  foamGain = 1;
  foamLife = 5.5;
  manning = 0.021;
  /** Viscosity against short, jittering waves in m^2/s. */
  calm = 0.01;
  /** Width of the relaxation zone at the edge of the domain in metres. */
  rim = 6;
  /** Simulated seconds, drives the swell. */
  time = 0;
  /** Blend weight of drift phase B. */
  driftMix = 0;
  steps = 0;
  /** Scales the exchange with the ground; 0 holds every drop on the surface, for mass checks. */
  seepGain = 1;
  /** Cubic metres that sources have taken out so far, as the GPU booked them; a few frames late. */
  taken = 0;
  /** Cubic metres that sources have added so far, as the GPU booked them (rounded per cell); a few frames late. */
  added = 0;
  /** Cubic metres of positive sources handed to the GPU so far. */
  poured = 0;
  /** Cubic metres that the water orb's sources (book 'orb') have taken out so far, as the GPU booked them; a few frames late. */
  drawn = 0;
  /** Cubic metres that the water orb's sources have added so far (its floods), as the GPU booked them. */
  flooded = 0;
  /**
   * Metres: the deepest water the time step makes room for, see step(). At least the sea's with its highest swell; more
   * where a flood stands deeper (the GPU measures the deepest cell every frame), and at once where sources pour.
   */
  deepest = 0;
  /** m/s: the fastest flow in deep water that the time step makes room for, as the GPU measured it a frame or a few ago. */
  fastest = 0;

  private readonly params: UniformStruct<any>[] = [];
  private readonly impulses: UniformStruct<any>;
  private readonly queue: Impulse[] = [];
  private readonly sourceUniform: UniformStruct<any>;
  private readonly sources: WaterSource[] = [];
  private readonly ledger: GPUBuffer;
  private readonly ledgerBack: Readback;
  private ledgerMap: (() => void) | null = null;
  private ledgerSeen = -1;
  private readonly ledgerLast = [0, 0, 0, 0];
  /** The deepest water as the GPU last measured it, metres, and the frame it measured. */
  private measured = 0;
  private measuredFrame = -1;
  /** Per frame (ring of POUR_FRAMES): metres the sources of that frame may have raised the water at one spot at most. */
  private readonly pourRise = new Float32Array(POUR_FRAMES);
  private frame = 0;
  private readonly sampler: GPUSampler;
  private readonly k: Record<'prepare' | 'momentum' | 'continuity' | 'foam' | 'raft' | 'damp' | 'compose' | 'spread' | 'faces' | 'reduce', Kernel>;
  private readonly groups = new Map<string, KernelGroup>();
  private driftClock = 0;
  private needsReset = true;

  constructor(
    private readonly device: GPUDevice,
    readonly size: number,
    private readonly swell: LongWaves,
    private readonly sandHeight: () => GPUTexture,
    private readonly solids: GPUTexture,
    /** Exchange with the ground in m/s at any resolution: positive wells up, negative soaks in. */
    private readonly seepage: GPUTexture,
    /** The place: how much of the open sea's swell reaches the rim, scene_shelter(). */
    scene: Scene = BEACH,
  ) {
    this.dx = DOMAIN / size;
    for (let i = 0; i < MAX_STEPS; i++) this.params.push(new UniformStruct(device, 'WaterParams', PARAMS));
    this.impulses = new UniformStruct(device, 'Impulses', { item: `array<vec4f,${MAX_IMPULSES * 2}>`, count: 'u32' });
    this.sourceUniform = new UniformStruct(device, 'Sources', { item: `array<vec4f,${MAX_SOURCES * 2}>`, count: 'u32' });
    this.ledger = device.createBuffer({ label: 'water.ledger', size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    this.ledgerBack = new Readback(device, 32, 'water.ledger.read');

    const w = size;
    this.state = new PingPong(device, { label: 'water.state', width: w, format: 'rgba32float' });
    this.foam = new PingPong(device, { label: 'water.foam', width: w, format: 'rgba16float' });
    this.drift = new PingPong(device, { label: 'water.drift', width: w, format: 'rgba32float' });
    this.damp = new PingPong(device, { label: 'water.damp', width: w, format: 'r32float' });
    this.load = new PingPong(device, { label: 'water.load', width: w, format: 'r32float' });
    this.surface = makeTexture(device, { label: 'water.surface', width: w, format: 'rg32float', mips: SURFACE_MIPS });
    for (let m = 0; m < SURFACE_MIPS; m++) this.surfaceLevels.push(this.surface.createView({ label: `water.surface.${m}`, baseMipLevel: m, mipLevelCount: 1 }));
    this.freeWater = makeTexture(device, { label: 'water.free', width: w, format: 'rg32float' });
    this.surfaceBase = makeTexture(device, { label: 'water.surfaceBase', width: w, format: 'rg32float' });
    // Blocks of 28 to 38 cm: fine enough to follow a front, coarse enough to reach a metre behind it cheaply.
    this.frontBlock = size >= 1536 ? 8 : 4;
    const blocks = Math.ceil(size / this.frontBlock);
    this.fronts = makeTexture(device, { label: 'water.fronts', width: blocks, format: 'rgba16float' });
    this.zones = new PingPong(device, { label: 'water.zones', width: blocks, format: 'rgba16float' });
    this.rollers = new PingPong(device, { label: 'water.rollers', width: blocks, format: 'rgba16float' });
    this.slope = makeTexture(device, { label: 'water.slope', width: w, format: 'rgba16float' });
    this.flow = makeTexture(device, { label: 'water.flow', width: w, format: 'rgba16float' });
    // The foam pattern follows the water smoothed at the scale of these blocks, the same on every quality.
    this.raftBlock = Math.max(2, Math.round(0.375 / this.dx));
    this.raft = makeTexture(device, { label: 'water.raft', width: Math.ceil(size / this.raftBlock), format: 'rgba16float' });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });

    const shared = this.params[0].wgsl + this.impulses.wgsl + BED_CONTACT;
    const head = shared + this.sourceUniform.wgsl + WORLD_WGSL + swell.wgsl + scene.shelter + SEA_WGSL;
    const surfHead = shared + noise;
    const solver = (entry: string) => new Kernel(device, { label: `water.${entry}`, code: head + waterCode, entry });
    const surf = (entry: string, constants?: Record<string, number>) => new Kernel(device, { label: `water.${entry}`, code: surfHead + foamLibrary + surfCode, entry, constants });
    const block = { FRONT_BLOCK: this.frontBlock };
    const raft = { RAFT_BLOCK: this.raftBlock };
    this.k = {
      prepare: solver('prepare'), momentum: solver('momentum'), continuity: solver('continuity'),
      foam: surf('foam', raft), raft: surf('raft', raft), damp: surf('damp'),
      compose: surf('compose', block), spread: surf('spread', block), faces: surf('faces', block), reduce: surf('reduce'),
    };
  }

  get textures(): WaterTextures {
    return { state: this.state.read, surface: this.surface, flow: this.flow, foam: this.foam.read, drift: this.drift.read, damp: this.damp.read };
  }

  /** Back to still water at the current sea level. */
  reset(): void { this.needsReset = true; }

  addImpulse(i: Impulse): void {
    if (this.queue.length < MAX_IMPULSES) this.queue.push(i);
  }

  /** Steps run so far. A source handed in before a step is used by it, see addSource. */
  get stepsRun(): number { return this.frame; }

  /** Pours water in or takes it out at the next step, see WaterSource. */
  addSource(s: WaterSource): void {
    if (Number.isFinite(s.volume) && s.volume !== 0 && Number.isFinite(s.x) && Number.isFinite(s.z)) this.sources.push(s);
  }

  /**
   * Water on the cells whose centres lie in the rectangle: its volume in cubic metres, and the deepest
   * and the shallowest cell in metres. Reads the GPU and waits for it: for tests and mass checks.
   */
  async measure(x0: number, z0: number, x1: number, z1: number): Promise<{ volume: number; deepest: number; shallowest: number }> {
    const { device, size: n, dx } = this;
    const cell = (v: number): number => Math.min(n - 1, Math.max(0, Math.round(v / dx + n / 2 - 0.5)));
    const i0 = cell(Math.min(x0, x1)), i1 = cell(Math.max(x0, x1)), j0 = cell(Math.min(z0, z1)), j1 = cell(Math.max(z0, z1));
    const w = i1 - i0 + 1, h = j1 - j0 + 1;
    const row = Math.ceil((w * 16) / 256) * 256;
    const buffer = device.createBuffer({ label: 'water.measure', size: row * h, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const encoder = device.createCommandEncoder({ label: 'water.measure' });
    encoder.copyTextureToBuffer({ texture: this.state.read, origin: [i0, j0] }, { buffer, bytesPerRow: row }, [w, h]);
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const data = new Float32Array(buffer.getMappedRange());
    let sum = 0, deepest = 0, shallowest = Infinity;
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const d = data[(j * row) / 4 + i * 4];
        sum += d;
        deepest = Math.max(deepest, d);
        shallowest = Math.min(shallowest, d);
      }
    }
    buffer.unmap();
    buffer.destroy();
    return { volume: sum * dx * dx, deepest, shallowest };
  }

  /** Writes this step's sources into their uniform: the centre depth from the exact sum of the cell weights. */
  private packSources(): void {
    const { size: n, dx } = this;
    const count = Math.min(this.sources.length, MAX_SOURCES);
    const items: number[] = [];
    // Where they overlap, all of this frame's sources may come together on one cell: their centre depths summed.
    let rise = 0;
    for (const s of this.sources.splice(0, count)) {
      const r = Math.max(s.radius, 0.8 * dx);
      const reach = Math.sqrt(SOURCE_REACH2) * r;
      const lo = (v: number): number => Math.max(0, Math.floor((v - reach) / dx + n / 2 - 0.5));
      const hi = (v: number): number => Math.min(n - 1, Math.ceil((v + reach) / dx + n / 2 - 0.5));
      let weights = 0;
      // A wide footprint inside the square: the sum of the weights is their integral, to far better than a part in a
      // thousand once the radius spans a few cells. Summed, the orb's footprints of metres would cost a millisecond.
      const inside = Math.max(Math.abs(s.x), Math.abs(s.z)) + reach < 0.5 * n * dx - dx;
      if (inside && r > 3 * dx) weights = (Math.PI * r * r * (1 - (1 + SOURCE_REACH2) * Math.exp(-SOURCE_REACH2))) / (dx * dx);
      else for (let j = lo(s.z); j <= hi(s.z); j++) {
        const pz = (j + 0.5 - 0.5 * n) * dx - s.z;
        for (let i = lo(s.x); i <= hi(s.x); i++) {
          const px = (i + 0.5 - 0.5 * n) * dx - s.x;
          weights += Math.max(Math.exp(-(px * px + pz * pz) / (r * r)) - Math.exp(-SOURCE_REACH2), 0);
        }
      }
      if (weights <= 0) continue;
      const centre = s.volume / (weights * dx * dx);
      if (s.volume > 0) { this.poured += s.volume; rise += centre; }
      items.push(s.x, s.z, r, centre, s.vx ?? 0, s.vz ?? 0, s.book === 'orb' ? 1 : 0, 0);
    }
    this.pourRise[this.frame % POUR_FRAMES] = rise;
    this.sourceUniform.set({ count: items.length / 8, ...(items.length ? { item: items } : {}) }).flush();
  }

  /** Takes in what the GPU booked for the sources, as far as it has come back. */
  private readLedger(): void {
    const back = this.ledgerBack;
    if (!back.latest || back.latestTag === this.ledgerSeen) return;
    this.ledgerSeen = back.latestTag;
    const v = new Uint32Array(back.latest);
    // Micro litres that wrap around: the difference modulo 2^32 is what came in since the last answer.
    const since = (k: number): number => {
      const d = (v[k] - this.ledgerLast[k]) >>> 0;
      this.ledgerLast[k] = v[k];
      return d;
    };
    this.taken += since(0) * 1e-9;
    this.added += since(1) * 1e-9;
    // The orb's book: taken in units of 10 micro litres, added in millilitres (see water.wgsl).
    this.drawn += since(2) * 1e-8;
    this.flooded += since(3) * 1e-6;
    const measure = new Float32Array(back.latest);
    this.measured = Number.isFinite(measure[4]) ? measure[4] : 0;
    this.fastest = Number.isFinite(measure[5]) ? measure[5] : 0;
    this.measuredFrame = back.latestTag;
  }

  /**
   * The deepest water this step has to make room for: the sea's, or what the GPU measured a frame or a few ago, with
   * all that the sources poured since on top of it, this step's included. A flood grows by what is poured into it; what
   * the flow piles up besides comes within a frame or two, and the solver holds out until then (face_gravity in water.wgsl).
   */
  private deepestAhead(): number {
    const sea = SHELF_DEPTH + this.seaLevel + 0.9 * this.swell.swell.height + 0.3;
    // The measured frame's own sources came before its measure; those of the frames after it, up to this one, did not.
    const after = this.measuredFrame < 0 ? POUR_FRAMES - 1 : Math.min(POUR_FRAMES - 1, this.frame - this.measuredFrame - 1);
    let rise = 0;
    for (let f = 0; f <= after; f++) rise += this.pourRise[(this.frame - f + POUR_FRAMES) % POUR_FRAMES];
    return Math.max(sea, 1.08 * this.measured + rise);
  }

  /** Bind groups are cached per kernel and ping-pong parity. */
  private bind(kernel: Kernel, key: string, res: () => Parameters<Kernel['group']>[0]): KernelGroup {
    let g = this.groups.get(key);
    if (!g) this.groups.set(key, (g = kernel.group(res())));
    return g;
  }

  step(encoder: GPUCommandEncoder, frameDt: number, profiler?: Profiler): void {
    const { device, size: n, dx } = this;
    // The copy of the last step's ledger went out with its encoder; now it may be mapped.
    this.ledgerMap?.();
    this.ledgerMap = null;
    this.readLedger();
    this.packSources();
    // Room for the highest crests of the peaked swell at the rim (Courant number below 0.7 at the maximum swell), and
    // for any water that stands deeper: a flood let down on the beach or onto the sea. As engines do, the step follows
    // the fastest wave and the fastest deep flow; there it takes more and shorter steps, past MAX_STEPS time runs slower
    // for a moment. The sea's deep water flows far too slowly to shorten it, the swash is thin.
    const deepest = (this.deepest = this.deepestAhead());
    const dtMax = Math.min((0.62 * dx) / (Math.sqrt(GRAVITY * deepest) + 1.6), (FLOW_COURANT_DEEP * dx) / Math.max(1.1 * this.fastest, 1e-3));
    const steps = Math.min(MAX_STEPS, Math.max(1, Math.ceil(frameDt / dtMax)));
    const dt = Math.min(frameDt / steps, dtMax);
    this.steps = steps;

    this.driftClock += frameDt;
    const half = DRIFT_PERIOD / 2;
    const before = Math.floor((this.driftClock - frameDt) / half);
    const now = Math.floor(this.driftClock / half);
    const driftReset = this.needsReset ? 3 : now !== before ? (now % 2 === 0 ? 1 : 2) : 0;
    // Phase A resets at even half periods; its weight is zero there.
    const phase = (this.driftClock % DRIFT_PERIOD) / DRIFT_PERIOD;
    this.driftMix = Math.abs(1 - 2 * phase);

    for (let s = 0; s < steps; s++) {
      this.params[s].set({
        dt, dx, time: this.time + dt * (s + 1), frameDt, seaLevel: this.seaLevel, g: GRAVITY, manning: this.manning, calm: this.calm,
        rim: this.rim, swellGain: this.swellGain, foamGain: this.foamGain, foamLife: this.foamLife,
        driftReset, driftCycle: Math.floor(now / 2), reset: this.needsReset ? 1 : 0, seep: this.seepGain,
      }).flush();
    }
    // The swell at the end of each substep, with its phases formed on the CPU.
    const swells = Array.from({ length: steps }, (_, s) => this.swell.stage(s, this.time + dt * (s + 1), this.swellGain));
    const items: number[] = [];
    for (const i of this.queue) items.push(i.x, i.z, i.radius, i.lift ?? 0, i.pushX ?? 0, i.pushZ ?? 0, i.radial ?? 0, i.foam ?? 0);
    this.impulses.set({ count: this.queue.length, ...(items.length ? { item: items } : {}) }).flush();
    this.queue.length = 0;

    const { state, foam, drift, damp, load, k } = this;
    const par = (p: PingPong) => (p.flipped ? 1 : 0);
    const sand = this.sandHeight();

    // The deepest water and the fastest deep flow are measured anew in every frame.
    encoder.clearBuffer(this.ledger, 16, 16);
    const pass = encoder.beginComputePass({ label: 'water', ...profiler?.pass('water') });
    k.prepare.dispatch(pass, this.bind(k.prepare, `p${par(state)}${par(load)}${sand.label}`, () => ({
      P: this.params[0], S0: state.read, S1: state.write, sandHeight: sand, solids: this.solids,
      loadIn: load.read, loadOut: load.write, linearClamp: this.sampler, I: this.impulses, seepage: this.seepage,
      Q: this.sourceUniform, ledger: this.ledger,
    })), n, n);
    state.swap();
    load.swap();
    for (let s = 0; s < steps; s++) {
      k.momentum.dispatch(pass, this.bind(k.momentum, `m${s}${par(state)}${par(load)}`, () => ({
        P: this.params[s], S0: state.read, S1: state.write, loadIn: load.read,
      })), n, n);
      state.swap();
      k.continuity.dispatch(pass, this.bind(k.continuity, `c${s}${par(state)}`, () => ({
        P: this.params[s], S0: state.read, S1: state.write, U: swells[s],
      })), n, n);
      state.swap();
    }
    pass.end();
    this.ledgerMap = this.ledgerBack.copy(encoder, this.ledger, this.frame++);

    const post = encoder.beginComputePass({ label: 'surf', ...profiler?.pass('surf') });
    k.damp.dispatch(post, this.bind(k.damp, `d${par(state)}${par(load)}${par(damp)}${sand.label}`, () => ({
      P: this.params[0], S: state.read, damp0: damp.read, damp1: damp.write, sandHeight: sand, linearClamp: this.sampler,
      load: load.read, solids: this.solids, freeOut: this.freeWater,
    })), n, n);
    damp.swap();
    k.compose.dispatch(post, this.bind(k.compose, `o${par(state)}${sand.label}`, () => ({
      P: this.params[0], S: state.read, sandHeight: sand, freeWater: this.freeWater, previous: this.surface,
      baseOut: this.surfaceBase, linearClamp: this.sampler,
      frontOut: this.fronts,
    })), n, n);
    const blocks = this.fronts.width;
    const { zones, rollers } = this;
    k.spread.dispatch(post, this.bind(k.spread, `z${par(zones)}${par(state)}`, () => ({
      P: this.params[0], S: state.read, frontIn: this.fronts, zonePrev: zones.read, zoneOut: zones.write,
      rollerPrev: rollers.read, rollerOut: rollers.write, linearClamp: this.sampler,
    })), blocks, blocks);
    zones.swap();
    rollers.swap();
    // The faces, the slopes and the first mip; the other mips from there.
    k.faces.dispatch(post, this.bind(k.faces, `a${par(zones)}${par(state)}${sand.label}`, () => ({
      P: this.params[0], S: state.read, sandHeight: sand, base: this.surfaceBase, zone: zones.read, roller: rollers.read,
      surfOut: this.surfaceLevels[0], slopeOut: this.slope,
      mipOut: this.surfaceLevels[1], linearClamp: this.sampler,
    })), n, n);
    // Break over the face just reconstructed, before the next step advects the foam away.
    k.foam.dispatch(post, this.bind(k.foam, `f${par(state)}${par(foam)}${par(drift)}${par(rollers)}${sand.label}`, () => ({
      P: this.params[0], S: state.read, foam0: foam.read, foam1: foam.write, drift0: drift.read, drift1: drift.write,
      flowOut: this.flow, linearClamp: this.sampler, I: this.impulses, base: this.surfaceBase, sandHeight: sand, raftIn: this.raft,
      slopeIn: this.slope, roller: rollers.read,
    })), n, n);
    foam.swap();
    drift.swap();
    // The raft velocity from this frame's flow, for the drift of the next one.
    const rafts = this.raft.width;
    k.raft.dispatch(post, this.bind(k.raft, `t${par(state)}`, () => ({ S: state.read, flowIn: this.flow, raftOut: this.raft })), rafts, rafts);
    for (let m = 2; m < SURFACE_MIPS; m++) {
      const side = Math.max(1, n >> m);
      k.reduce.dispatch(post, this.bind(k.reduce, `r${m}`, () => ({ mipIn: this.surfaceLevels[m - 1], mipOut: this.surfaceLevels[m] })), side, side);
    }
    post.end();

    this.time += dt * steps;
    this.needsReset = false;
    void device;
  }
}
