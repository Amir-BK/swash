/** Queue of hand tools and foot prints, handed to the GPU once per step. */
import type { SandBrush, SandStamp } from '../../app/contracts.ts';
import { UniformStruct } from '../../gpu/struct.ts';
import { digVolume, pourVolume } from './law.ts';

/** Operations per step; more wait for the next one. */
export const MAX_OPS = 16;

const KIND = { dig: 0, pour: 1, smooth: 2, press: 3, groove: 4, 'foot-left': 5, 'foot-right': 5, rill: 7 } as const;
/** Radius of influence in units of the tool radius, or of the foot length. */
const REACH = { dig: 1, pour: 1, smooth: 1, press: 2.5, groove: 2.5, 'foot-left': 0.68, 'foot-right': 0.68, rill: 1 } as const;

/** Heap of sand where a ball came apart, or with a negative volume the hollow a handful was taken from. */
export interface SandMound {
  x: number;
  z: number;
  /** m, before the stretch. */
  radius: number;
  /** m³; exactly what the ground gains or loses. */
  volume: number;
  /** Direction the heap is drawn out along, need not be normalised. */
  headingX?: number;
  headingZ?: number;
  /** Extra length along the heading, 0.5 = half again as long. */
  stretch?: number;
  /** Moisture of the heap, 0..1; without it the ground keeps its own. */
  moisture?: number;
  seed?: number;
}

/**
 * A firm lump of damp sand set onto the beach, as a ball of sand pressed into place: half an ellipsoid
 * that stands on its own, with the packing of its sand. Walls and towers are lumps set on lumps.
 */
export interface SandLump {
  x: number;
  z: number;
  /** m, at the base. */
  radius: number;
  /** m³; exactly what the ground gains. Its height is 1.5 V / (π r²). Negative: the same shape is cut out. */
  volume: number;
  /** 0..1: 0 the grown beach, 0.4 patted, 0.6 a ball pressed by hand, 1 stamped (see state.w in common.wgsl). */
  packing: number;
  /** Moisture of its sand, 0..1; without it the ground keeps its own. */
  moisture?: number;
  /** Direction a flattened lump is drawn out along, need not be normalised. */
  headingX?: number;
  headingZ?: number;
  /** Extra length along the heading, 0.5 = half again as long; the volume stays. */
  stretch?: number;
  /**
   * How high the curve of its top is, m: the top is half an ellipsoid of the lump's radius and this
   * height, filled up until the volume is in (equal to the radius: the round top of a ball). Without it,
   * the height the volume gives on flat ground.
   */
  rounding?: number;
}

/** Volume of sandsim_mound with radius 1, height 1 and no stretch, see shapes.wgsl. */
const MOUND_K = 1.5;
const MOUND_UNIT = (Math.PI / 3) * (1 + MOUND_K / 4) * (1 + (0.12 * 0.12 + 0.07 * 0.07) / 2);

interface Op {
  /** Strength per second is turned into an amount when the step length is known. */
  perSecond: boolean;
  data: number[];
}

export class Tools {
  readonly uniform: UniformStruct<{ item: `array<vec4f,${number}>`; count: 'u32' }>;
  count = 0;
  private queue: Op[] = [];
  private readonly strokes = new Map<SandBrush['mode'], { x: number; z: number; seed: number; frame: number }>();
  private frame = 0;

  constructor(device: GPUDevice) {
    this.uniform = new UniformStruct(device, 'SandTools', { item: `array<vec4f,${MAX_OPS * 3}>` as `array<vec4f,${number}>`, count: 'u32' });
  }

  brush(b: SandBrush): void {
    if (!(b.radius > 0) || !Number.isFinite(b.x + b.z + b.strength)) return;
    const x0 = b.x - (b.dx ?? 0);
    const z0 = b.z - (b.dz ?? 0);
    const last = this.strokes.get(b.mode);
    const slack = 0.02 + 0.5 * b.radius;
    // The pieces of rills are placed exactly where they belong, several in one frame.
    const follows = b.mode !== 'rill' && !!last && this.frame - last.frame <= 1 && Math.hypot(last.x - x0, last.z - z0) < slack;
    const seed = follows ? last.seed : (Math.abs(Math.sin(b.x * 12.9898 + b.z * 78.233 + this.frame) * 43758.5453) % 1) * 6.2832;
    // Start exactly where the last piece ended, so rounding leaves no gaps.
    const [sx, sz] = follows ? [last.x, last.z] : [x0, z0];
    this.strokes.set(b.mode, { x: b.x, z: b.z, seed, frame: this.frame });
    // The spade takes a volume: strength m/s over DIG_AREA r², see digVolume. Its hole may widen to about
    // 0.6 m beyond the spade at an arm's depth (shapes.wgsl, sandsim_bowl). Poured sand is a volume as well
    // (pourVolume); it runs down into a heap that may spread about 0.8 m beyond the stream (sandsim_pile).
    const dig = b.mode === 'dig', pour = b.mode === 'pour';
    const amount = dig ? digVolume(b.strength, b.radius, 1) : pour ? pourVolume(b.strength, b.radius, 1) : b.strength;
    const reach = dig ? 1.2 * b.radius + 0.65 : pour ? 1.2 * b.radius + 0.8 : REACH[b.mode] * b.radius;
    this.queue.push({
      perSecond: dig || pour || b.mode === 'smooth',
      data: [sx, sz, b.x, b.z, b.radius, amount, KIND[b.mode], reach, follows ? 0 : 1, seed, 0, 0],
    });
  }

  stamp(s: SandStamp): void {
    if (!(s.size > 0) || !Number.isFinite(s.x + s.z + s.angle + s.depth)) return;
    this.queue.push({
      perSecond: false,
      data: [s.x, s.z, Math.cos(s.angle), Math.sin(s.angle), s.size, s.depth, KIND[s.kind], REACH[s.kind] * s.size, 1, 0, s.kind === 'foot-left' ? -1 : 1, 0],
    });
  }

  mound(m: SandMound): void {
    if (!(m.radius > 0) || !Number.isFinite(m.x + m.z + m.volume)) return;
    const stretch = Math.max(m.stretch ?? 0, 0);
    const hx = m.headingX ?? 1, hz = m.headingZ ?? 0;
    const n = Math.hypot(hx, hz);
    const height = m.volume / (MOUND_UNIT * m.radius * m.radius * (1 + stretch));
    const seed = m.seed ?? Math.random() * 6.2832;
    this.queue.push({
      perSecond: false,
      data: [m.x, m.z, n > 1e-6 ? hx / n : 1, n > 1e-6 ? hz / n : 0, m.radius, height, 6, 1.2 * m.radius * (1 + stretch), 1, seed, m.moisture ?? -1, stretch],
    });
  }

  lump(l: SandLump): void {
    if (!(l.radius > 0) || !l.volume || !Number.isFinite(l.x + l.z + l.volume + l.packing)) return;
    const stretch = Math.max(l.stretch ?? 0, 0);
    const hx = l.headingX ?? 1, hz = l.headingZ ?? 0;
    const n = Math.hypot(hx, hz);
    const height = (1.5 * l.volume) / (Math.PI * l.radius * l.radius * (1 + stretch));
    const packing = Math.min(1, Math.max(0, l.packing));
    this.queue.push({
      perSecond: false,
      data: [l.x, l.z, n > 1e-6 ? hx / n : 1, n > 1e-6 ? hz / n : 0, l.radius, height, 8, 1.05 * l.radius * (1 + stretch), 1 + packing, l.rounding ?? Math.abs(height), l.moisture ?? -1, stretch],
    });
  }

  clear(): void { this.queue.length = 0; this.strokes.clear(); }

  /** Uploads what fits into this step and returns the number of operations. */
  flush(dt: number): number {
    this.frame++;
    const now = this.queue.splice(0, MAX_OPS);
    const item = new Float32Array(MAX_OPS * 12);
    now.forEach((op, i) => {
      item.set(op.data, i * 12);
      if (op.perSecond) item[i * 12 + 5] *= dt;
    });
    if (now.length || this.count) this.uniform.set({ item, count: now.length }).flush();
    this.count = now.length;
    return now.length;
  }
}
