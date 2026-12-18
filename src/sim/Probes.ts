/**
 * Asks the GPU about sand and water and brings the answers back without ever
 * waiting. Questions are collected during a frame, answered by one compute pass
 * after the simulation step and read through a ring of staging buffers; they
 * arrive two or three frames later, in order, together with the questions.
 */
import { DOMAIN, type SandTextures, type Vec3, type WaterTextures } from '../app/contracts.ts';
import { Kernel, type KernelGroup } from '../gpu/kernel.ts';
import type { Profiler } from '../gpu/profiler.ts';
import { UniformStruct } from '../gpu/struct.ts';
import { MAP_STRIDE, POINT_STRIDE, QUERY_STRIDE, RAY_QUERY_STRIDE, RAY_STRIDE, type ProbeAnswers, type ProbePort } from '../physics/Ground.ts';
import code from './probes.wgsl?raw';

export const MAX_POINTS = 1024;
export const MAX_RAYS = 4;
/** Cells of the overview map along one side, and how many frames a full refresh takes. */
const MAP_SIZE = 144;
const MAP_STEP = 8;
const SLOTS = 6;
/** Water shallower than this does not stop a ray, metres. */
const FILM = 0.015;

const ROWS = MAP_SIZE / MAP_STEP;
const RAY_FLOATS = MAX_RAYS * RAY_STRIDE;
const MAP_FLOATS = ROWS * MAP_SIZE * MAP_STRIDE;
const POINT_BASE = RAY_FLOATS + MAP_FLOATS;

export interface ProbeSource {
  water: WaterTextures;
  sand: SandTextures;
  /** See SolidMap. */
  solids: GPUTexture;
}

interface Slot {
  buffer: GPUBuffer;
  state: 'free' | 'flight' | 'ready';
  order: number;
  time: number;
  count: number;
  rays: number;
  mapRow: number;
  queries: Float32Array;
  rayQueries: Float32Array;
}

export class Probes implements ProbePort {
  readonly solidCell: number;
  /** Frames that had to be skipped because every buffer was in flight. */
  skipped = 0;
  /** Tests: answers are handed out only after this many further frames, to imitate a slow machine. */
  holdBack = 0;
  private readonly params: UniformStruct<any>;
  private readonly sampler: GPUSampler;
  private readonly kPoints: Kernel;
  private readonly kMap: Kernel;
  private readonly kRays: Kernel;
  private readonly queries: GPUBuffer;
  private readonly answers: GPUBuffer;
  private readonly slots: Slot[];
  private readonly groups: { textures: GPUTexture[]; points: KernelGroup; map: KernelGroup; rays: KernelGroup }[] = [];
  /** Questions of the frame that is being put together: rays first, then points. */
  private readonly asked = new Float32Array(MAX_RAYS * RAY_QUERY_STRIDE + MAX_POINTS * QUERY_STRIDE);
  private count = 0;
  private rayCount = 0;
  private mapRow = 0;
  private order = 0;
  private waiting: (() => void)[] = [];

  /** `source` is called once per frame, because some textures swap roles every step. */
  constructor(private readonly device: GPUDevice, private readonly source: () => ProbeSource) {
    this.solidCell = DOMAIN / source().solids.width;
    this.params = new UniformStruct(device, 'ProbesParams', {
      domain: 'f32', film: 'f32', points: 'u32', rays: 'u32', rayLimit: 'u32', pointBase: 'u32', mapSize: 'u32', mapStep: 'u32', mapRow: 'u32',
    });
    this.sampler = device.createSampler({ label: 'probes', magFilter: 'linear', minFilter: 'linear' });
    const full = this.params.wgsl + code;
    this.kPoints = new Kernel(device, { label: 'probes.points', code: full, entry: 'probes_points' });
    this.kMap = new Kernel(device, { label: 'probes.map', code: full, entry: 'probes_overview' });
    this.kRays = new Kernel(device, { label: 'probes.rays', code: full, entry: 'probes_rays' });
    this.queries = device.createBuffer({ label: 'probes.queries', size: this.asked.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const size = (POINT_BASE + MAX_POINTS * POINT_STRIDE) * 4;
    this.answers = device.createBuffer({ label: 'probes.answers', size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    this.slots = Array.from({ length: SLOTS }, (_, i) => ({
      buffer: device.createBuffer({ label: `probes.staging.${i}`, size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }),
      state: 'free' as const, order: 0, time: 0, count: 0, rays: 0, mapRow: 0,
      queries: new Float32Array(MAX_POINTS * QUERY_STRIDE), rayQueries: new Float32Array(MAX_RAYS * RAY_QUERY_STRIDE),
    }));
  }

  get room(): number { return MAX_POINTS - this.count; }

  point(x: number, z: number, reach: number, tag: number): boolean {
    if (this.count >= MAX_POINTS) return false;
    const o = MAX_RAYS * RAY_QUERY_STRIDE + this.count++ * QUERY_STRIDE;
    this.asked[o] = x; this.asked[o + 1] = z; this.asked[o + 2] = reach; this.asked[o + 3] = tag;
    return true;
  }

  /** `direction` must have unit length. */
  ray(origin: Vec3, direction: Vec3, maxDistance: number, tag: number): boolean {
    if (this.rayCount >= MAX_RAYS) return false;
    const o = this.rayCount++ * RAY_QUERY_STRIDE;
    this.asked[o] = origin.x; this.asked[o + 1] = origin.y; this.asked[o + 2] = origin.z; this.asked[o + 3] = maxDistance;
    this.asked[o + 4] = direction.x; this.asked[o + 5] = direction.y; this.asked[o + 6] = direction.z; this.asked[o + 7] = tag;
    return true;
  }

  private bind(s: ProbeSource): (typeof this.groups)[number] {
    const textures = [s.water.surface, s.water.flow, s.water.foam, s.sand.height, s.sand.state, s.solids];
    const known = this.groups.find((g) => g.textures.every((t, i) => t === textures[i]));
    if (known) return known;
    const res = {
      P: this.params, surface: textures[0], flow: textures[1], foam: textures[2], sandHeight: textures[3], sandState: textures[4], solids: textures[5],
      linearClamp: this.sampler, queries: this.queries, answers: this.answers,
    };
    const made = { textures, points: this.kPoints.group(res), map: this.kMap.group(res), rays: this.kRays.group(res) };
    // Ping-pong pairs give eight combinations; anything beyond that means textures were replaced.
    if (this.groups.length >= 16) this.groups.length = 0;
    this.groups.push(made);
    return made;
  }

  /**
   * Answers the collected questions with the state of the simulation at this
   * point of the encoder. `time` stamps the answers. Call the returned function
   * after the encoder was submitted; null when all buffers are still in flight.
   */
  encode(encoder: GPUCommandEncoder, time: number, profiler?: Profiler): (() => void) | null {
    const slot = this.slots.find((s) => s.state === 'free');
    const { count, rayCount: rays } = this;
    this.count = 0;
    this.rayCount = 0;
    if (!slot) { this.skipped++; return null; }
    const base = MAX_RAYS * RAY_QUERY_STRIDE;
    this.device.queue.writeBuffer(this.queries, 0, this.asked, 0, base + count * QUERY_STRIDE);
    this.params.set({
      domain: DOMAIN, film: FILM, points: count, rays, rayLimit: MAX_RAYS, pointBase: POINT_BASE / 4, mapSize: MAP_SIZE, mapStep: MAP_STEP, mapRow: this.mapRow,
    }).flush();
    const g = this.bind(this.source());
    const pass = encoder.beginComputePass({ label: 'probes', ...profiler?.pass('probes') });
    if (count) this.kPoints.dispatch(pass, g.points, count);
    if (rays) this.kRays.dispatch(pass, g.rays, rays);
    this.kMap.dispatch(pass, g.map, MAP_SIZE, ROWS);
    pass.end();
    const bytes = (POINT_BASE + count * POINT_STRIDE) * 4;
    encoder.copyBufferToBuffer(this.answers, 0, slot.buffer, 0, bytes);

    slot.state = 'flight';
    slot.order = this.order++;
    slot.time = time;
    slot.count = count;
    slot.rays = rays;
    slot.mapRow = this.mapRow;
    slot.queries.set(this.asked.subarray(base, base + count * QUERY_STRIDE));
    slot.rayQueries.set(this.asked.subarray(0, rays * RAY_QUERY_STRIDE));
    this.mapRow = (this.mapRow + 1) % MAP_STEP;
    return () => {
      slot.buffer.mapAsync(GPUMapMode.READ, 0, bytes).then(() => { slot.state = 'ready'; this.arrived(); }, () => {
        // The device is gone or the page is closing.
        slot.state = 'free';
        this.arrived();
      });
    };
  }

  private arrived(): void {
    const w = this.waiting;
    this.waiting = [];
    for (const f of w) f();
  }

  receive(visit: (answers: ProbeAnswers) => void): void {
    for (;;) {
      let slot: Slot | undefined;
      for (const s of this.slots) if (s.state !== 'free' && (!slot || s.order < slot.order)) slot = s;
      if (!slot || slot.state !== 'ready' || slot.order > this.order - 1 - this.holdBack) return;
      const bytes = (POINT_BASE + slot.count * POINT_STRIDE) * 4;
      const data = new Float32Array(slot.buffer.getMappedRange(0, bytes));
      visit({
        time: slot.time, count: slot.count, queries: slot.queries, points: data.subarray(POINT_BASE),
        rays: slot.rays, rayQueries: slot.rayQueries, rayHits: data.subarray(0, RAY_FLOATS),
        map: data.subarray(RAY_FLOATS, POINT_BASE), mapFirst: slot.mapRow, mapStep: MAP_STEP, mapSize: MAP_SIZE,
      });
      slot.buffer.unmap();
      slot.state = 'free';
    }
  }

  /** Waits until at most `open` frames are unanswered. For start-up and tests, not for the frame loop. */
  async settled(open = 0): Promise<void> {
    while (this.slots.filter((s) => s.state === 'flight').length > open) await new Promise<void>((done) => { this.waiting.push(done); });
  }

  destroy(): void {
    this.queries.destroy();
    this.answers.destroy();
    for (const s of this.slots) s.buffer.destroy();
    this.params.buffer.destroy();
  }
}
