/**
 * Numeric checks of the sand solver, callable from step scripts as window.lab.checks.*.
 * Every check returns plain numbers: lengths in cm unless named otherwise, volumes in litres,
 * angles in degrees, times in seconds.
 */
import { BoxGeometry, Matrix4 } from 'three/webgpu';
import { DOMAIN } from '../../src/app/contracts.ts';
import type { BodyPool } from '../../src/render/BodyPool.ts';
import { DETAIL_TEXEL } from '../../src/sim/sand/DetailField.ts';
import { bare, digVolume, pourVolume } from '../../src/sim/sand/law.ts';
import type { Sand } from '../../src/sim/sand/SandNext.ts';
import type { Water } from '../../src/sim/Water.ts';

export interface CheckLab {
  device: GPUDevice;
  pool: BodyPool;
  sand: Sand;
  water: Water;
  advance(seconds: number, dt?: number): Promise<void>;
  onStep(fn: ((dt: number, time: number) => void) | null): void;
  addStone(x: number, z: number, size: number, sink?: number): number;
  placeStone(i: number, at: [number, number, number]): void;
  stones: { body: { visible: boolean }; axes: { x: number; y: number; z: number } }[];
}

/** x0, z0, x1, z1 in metres. */
type Box = [number, number, number, number];
const SIDE = 32;
const round = (v: number, d = 1): number => +v.toFixed(d);
const around = (x: number, z: number, r: number): Box => [x - r, z - r, x + r, z + r];

// ---------------------------------------------------------------------------
// Reading back

/** A rectangle of a float texture, all channels; rgba16float is widened. */
async function readRect(device: GPUDevice, texture: GPUTexture, x: number, y: number, w: number, h: number): Promise<Float32Array> {
  const half = texture.format === 'rgba16float';
  const channels = ({ r32float: 1, rg32float: 2, rgba32float: 4, rgba16float: 4 } as Record<string, number>)[texture.format] ?? 1;
  const bytes = channels * (half ? 2 : 4);
  const row = Math.ceil((w * bytes) / 256) * 256;
  const buffer = device.createBuffer({ label: 'checks.read', size: row * h, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const enc = device.createCommandEncoder({ label: 'checks.read' });
  enc.copyTextureToBuffer({ texture, origin: { x, y } }, { buffer, bytesPerRow: row }, [w, h]);
  device.queue.submit([enc.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const out = new Float32Array(w * h * channels);
  const mapped = buffer.getMappedRange();
  if (half) {
    const raw = new Uint16Array(mapped);
    for (let j = 0; j < h; j++) for (let i = 0; i < w * channels; i++) out[j * w * channels + i] = fromHalf(raw[(j * row) / 2 + i]);
  } else {
    const raw = new Float32Array(mapped);
    for (let j = 0; j < h; j++) out.set(raw.subarray((j * row) / 4, (j * row) / 4 + w * channels), j * w * channels);
  }
  buffer.unmap();
  buffer.destroy();
  return out;
}

function fromHalf(h: number): number {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}

/** A rectangle of a texture that wraps around, as the fine relief does. */
async function readTorus(device: GPUDevice, texture: GPUTexture, x0: number, y0: number, w: number, h: number): Promise<Float32Array> {
  const n = texture.width;
  const pieces = (start: number, length: number): [number, number, number][] => {
    const s = ((start % n) + n) % n;
    return s + length <= n ? [[s, 0, length]] : [[s, 0, n - s], [0, n - s, length - (n - s)]];
  };
  const out = new Float32Array(w * h);
  for (const [sy, dy, hy] of pieces(y0, h)) for (const [sx, dx, wx] of pieces(x0, w)) {
    const part = await readRect(device, texture, sx, sy, wx, hy);
    for (let j = 0; j < hy; j++) out.set(part.subarray(j * wx, (j + 1) * wx), (dy + j) * w + dx);
  }
  return out;
}

/** Index of the cell around a coordinate, for a grid of `n` over the domain. */
const cellOf = (x: number, n: number): number => Math.min(n - 1, Math.max(0, Math.floor((x / DOMAIN + 0.5) * n)));

/** The visible sand surface in a box: cubic B-spline of the main grid plus the fine relief, as sample.wgsl draws it. */
export class Surface {
  private constructor(
    readonly size: number,
    private readonly main: Float32Array, private readonly i0: number, private readonly j0: number, private readonly mw: number, private readonly mh: number,
    private readonly fine: Float32Array, private readonly t0x: number, private readonly t0z: number, private readonly tw: number, private readonly th: number,
    private readonly window: Float32Array, private readonly texels: number,
  ) {}

  /** Without a box: the whole main grid and no relief. */
  static async take(lab: CheckLab, box?: Box): Promise<Surface> {
    const { sand, device } = lab;
    const n = sand.size;
    const clampCell = (v: number): number => Math.min(n - 1, Math.max(0, v));
    const [i0, j0, i1, j1] = box
      ? [clampCell(cellOf(box[0], n) - 3), clampCell(cellOf(box[1], n) - 3), clampCell(cellOf(box[2], n) + 3), clampCell(cellOf(box[3], n) + 3)]
      : [0, 0, n - 1, n - 1];
    const main = await readRect(device, sand.height.read, i0, j0, i1 - i0 + 1, j1 - j0 + 1);
    let fine: Float32Array = new Float32Array(0), t0x = 0, t0z = 0, tw = 0, th = 0;
    if (box) {
      t0x = Math.floor(box[0] / DETAIL_TEXEL) - 2;
      t0z = Math.floor(box[1] / DETAIL_TEXEL) - 2;
      tw = Math.ceil(box[2] / DETAIL_TEXEL) + 2 - t0x;
      th = Math.ceil(box[3] / DETAIL_TEXEL) + 2 - t0z;
      fine = await readTorus(device, sand.detail.texture, t0x, t0z, tw, th);
    }
    return new Surface(n, main, i0, j0, i1 - i0 + 1, j1 - j0 + 1, fine, t0x, t0z, tw, th, Float32Array.from(sand.detail.window), sand.detail.texels);
  }

  get cell(): number { return DOMAIN / this.size; }

  /** Main grid value of a cell, clamped to what was read. */
  cellValue(i: number, j: number): number {
    const a = Math.min(this.mw - 1, Math.max(0, i - this.i0)), b = Math.min(this.mh - 1, Math.max(0, j - this.j0));
    return this.main[b * this.mw + a];
  }

  spline(x: number, z: number): number {
    const n = this.size;
    const px = (x / DOMAIN + 0.5) * n - 0.5, pz = (z / DOMAIN + 0.5) * n - 0.5;
    const ix = Math.floor(px), iz = Math.floor(pz);
    const wx = bspline(px - ix), wz = bspline(pz - iz);
    let sum = 0;
    for (let b = 0; b < 4; b++) for (let a = 0; a < 4; a++) sum += wx[a] * wz[b] * this.cellValue(ix - 1 + a, iz - 1 + b);
    return sum;
  }

  /** Fine relief of a texel given by its world index; 0 where the window does not reach or nothing was read. */
  relief(tx: number, tz: number): number {
    const tiles = this.texels / SIDE, side = SIDE * DETAIL_TEXEL;
    const ox = Math.round(this.window[0] / side - tiles / 2), oz = Math.round(this.window[1] / side - tiles / 2);
    const kx = Math.floor(tx / SIDE) - ox, kz = Math.floor(tz / SIDE) - oz;
    if (kx < 0 || kz < 0 || kx >= tiles || kz >= tiles) return 0;
    const a = tx - this.t0x, b = tz - this.t0z;
    if (a < 0 || b < 0 || a >= this.tw || b >= this.th) return 0;
    return this.fine[b * this.tw + a];
  }

  /** Visible height at the centre of a fine texel. */
  at(tx: number, tz: number): number {
    const x = (tx + 0.5) * DETAIL_TEXEL, z = (tz + 0.5) * DETAIL_TEXEL;
    const e = Math.max(Math.abs(x - this.window[0]), Math.abs(z - this.window[1])) / this.window[2];
    const t = Math.min(1, Math.max(0, (e - 0.40) / 0.085));
    return this.spline(x, z) + this.relief(tx, tz) * (1 - t * t * (3 - 2 * t));
  }

  /** Visible height at a point, from the texel around it. */
  height(x: number, z: number): number { return this.at(Math.floor(x / DETAIL_TEXEL), Math.floor(z / DETAIL_TEXEL)); }

  /** Sand above y = 0 in a box, litres: main grid, fine relief and both. */
  volume(box: Box): { main: number; fine: number; total: number } {
    const n = this.size, c = this.cell;
    let main = 0, fine = 0;
    const i0 = Math.ceil((box[0] / DOMAIN + 0.5) * n - 0.5), i1 = Math.floor((box[2] / DOMAIN + 0.5) * n - 0.5);
    const j0 = Math.ceil((box[1] / DOMAIN + 0.5) * n - 0.5), j1 = Math.floor((box[3] / DOMAIN + 0.5) * n - 0.5);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) main += this.cellValue(i, j);
    for (const [tx, tz] of texels(box)) fine += this.relief(tx, tz);
    main *= c * c * 1000;
    fine *= DETAIL_TEXEL * DETAIL_TEXEL * 1000;
    return { main, fine, total: main + fine };
  }
}

function bspline(f: number): number[] {
  const g = 1 - f;
  const w0 = (g * g * g) / 6, w3 = (f * f * f) / 6, w1 = 2 / 3 - 0.5 * f * f * (2 - f);
  return [w0, w1, 1 - w0 - w1 - w3, w3];
}

function* texels(box: Box): Generator<[number, number]> {
  const t0x = Math.ceil(box[0] / DETAIL_TEXEL - 0.5), t1x = Math.floor(box[2] / DETAIL_TEXEL - 0.5);
  const t0z = Math.ceil(box[1] / DETAIL_TEXEL - 0.5), t1z = Math.floor(box[3] / DETAIL_TEXEL - 0.5);
  for (let tz = t0z; tz <= t1z; tz++) for (let tx = t0x; tx <= t1x; tx++) yield [tx, tz];
}

/** One texel of a texture at a point. */
async function probe(device: GPUDevice, texture: GPUTexture, x: number, z: number): Promise<Float32Array> {
  const n = texture.width;
  return readRect(device, texture, cellOf(x, n), cellOf(z, n), 1, 1);
}

/** Darkening of the sand as the material draws it (src/shaders/sand.wgsl): 0 dry, 0.4 damp, 1 saturated or under a film. */
function wetLook(moisture: number, film: number): number {
  const s = (a: number, b: number, v: number): number => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
  const soaked = Math.max(s(0.72, 1, moisture), film);
  return Math.max(0.4 * s(0.1, 0.3, moisture) + 0.6 * soaked, soaked);
}

// ---------------------------------------------------------------------------

export function sandChecks(lab: CheckLab) {
  const { sand, water, device } = lab;

  /** Centres the fine relief on a point, as the app does around the visitor, and waits until it is there. */
  async function look(x: number, z: number): Promise<void> {
    sand.focus(x, z);
    await lab.advance(0.25);
  }

  /** Where the line at `x` first rises `y` above the sea, searched from the sea inland. */
  async function find(y: number, x = -3): Promise<number> {
    const s = await Surface.take(lab, [x - 0.1, -12, x + 0.1, 8]);
    for (let z = -12; z <= 8; z += 0.01) if (s.spline(x, z) > sand.seaLevel + y) return z;
    return 8;
  }

  /** Steepest slopes of the visible surface in a ring, degrees: 90th percentile and maximum, over 1.2 cm. */
  function steepest(s: Surface, x: number, z: number, inner: number, outer: number): { p90: number; max: number } {
    const list: number[] = [];
    const e = DETAIL_TEXEL;
    for (const [tx, tz] of texels(around(x, z, outer))) {
      const r = Math.hypot((tx + 0.5) * e - x, (tz + 0.5) * e - z);
      if (r < inner || r > outer) continue;
      const gx = (s.at(tx + 1, tz) - s.at(tx - 1, tz)) / (2 * e), gz = (s.at(tx, tz + 1) - s.at(tx, tz - 1)) / (2 * e);
      list.push((Math.atan(Math.hypot(gx, gz)) * 180) / Math.PI);
    }
    list.sort((a, b) => a - b);
    return { p90: round(list[Math.floor(list.length * 0.9)] ?? 0), max: round(list[list.length - 1] ?? 0) };
  }

  /**
   * Every tool on dry and damp sand: sand moved and change of the sand volume in a box around
   * it, litres, and the error in percent of what was moved. Pour adds pourVolume as a heap; dig takes
   * digVolume away, and the sand it took is gone.
   */
  async function tools(): Promise<Record<string, unknown>> {
    const keep = water.swellGain;
    water.swellGain = 0;
    const zDry = await find(0.45), zDamp = await find(0.12);
    const pourFrames = 30;
    const cases: [string, number, number, (x: number, z: number, n: number) => void, number][] = [
      ['dig dry', -2.0, zDry, (x, z) => sand.brush({ mode: 'dig', x, z, radius: 0.16, strength: 0.3 }), 30],
      ['dig damp', -1.0, zDamp, (x, z) => sand.brush({ mode: 'dig', x, z, radius: 0.16, strength: 0.3 }), 30],
      ['pour', 0.0, zDry, (x, z) => sand.brush({ mode: 'pour', x, z, radius: 0.2, strength: 0.15 }), pourFrames],
      ['smooth', 0.0, zDry, (x, z) => sand.brush({ mode: 'smooth', x, z, radius: 0.25, strength: 1 }), 30],
      ['groove', 1.0, zDamp, (x, z, n) => sand.brush({ mode: 'groove', x: x + 0.02 * n, z, radius: 0.012, strength: 0.012, dx: 0.02, dz: 0 }), 30],
      ['press', 2.0, zDamp, (x, z) => sand.brush({ mode: 'press', x, z, radius: 0.05, strength: 0.03 }), 1],
      ['foot dry', -3.0, zDry, (x, z) => sand.stamp({ kind: 'foot-left', x, z, angle: 0, size: 0.26, depth: 0.02 }), 1],
      ['foot damp', 3.0, zDamp, (x, z) => sand.stamp({ kind: 'foot-right', x, z, angle: 0, size: 0.26, depth: 0.02 }), 1],
    ];
    const out: Record<string, unknown> = {};
    for (const [name, x, z, apply, frames] of cases) {
      await look(x, z);
      const box = around(x, z, 0.9);
      const first = await Surface.take(lab, box);
      const before = first.volume(box);
      let n = 0;
      lab.onStep(() => { if (n < frames) apply(x, z, n); n++; });
      await lab.advance((frames + 40) / 60);
      lab.onStep(null);
      const last = await Surface.take(lab, box);
      const after = last.volume(box);
      // Half the sum of all height changes: the sand that was moved.
      let moved = 0;
      for (const [tx, tz] of texels(box)) moved += Math.abs(last.at(tx, tz) - first.at(tx, tz));
      moved *= (DETAIL_TEXEL * DETAIL_TEXEL * 1000) / 2;
      const expected = name === 'pour' ? pourVolume(0.15, 0.2, pourFrames / 60) * 1000
        : name.startsWith('dig') ? -digVolume(0.3, 0.16, frames / 60) * 1000 : 0;
      out[name] = {
        moved: round(moved, 3), expected: round(expected, 3), change: round(after.total - before.total, 3),
        error: round((100 * (after.total - before.total - expected)) / Math.max(moved, 1e-6), 2), main: round(after.main - before.main, 3), fine: round(after.fine - before.fine, 3),
      };
    }
    water.swellGain = keep;
    return out;
  }

  /**
   * A stone lowered into the sand, held and lifted: change of the sand volume around it while
   * it is held and after it is gone, also relative to the volume of the print; depth of the
   * print and height of its rim, cm.
   */
  async function body(where = 0.45, size = 0.3, sink = 0.35, x = -1.5): Promise<Record<string, number>> {
    const keep = water.swellGain;
    water.swellGain = 0;
    const z = await find(where, x);
    await look(x, z);
    const box = around(x, z, 1.0);
    const i = lab.addStone(x, z, size, 0);
    const stone = lab.stones[i];
    const top = (await Surface.take(lab, box)).spline(x, z);
    const high = top + stone.axes.y + 0.5;
    lab.placeStone(i, [x, high, z]);
    await lab.advance(0.5);
    const start = await Surface.take(lab, box);
    const before = start.volume(box);
    const low = top + stone.axes.y * (1 - 2 * sink);
    let t = 0;
    lab.onStep((dt) => { t += dt; lab.placeStone(i, [x, high + (low - high) * Math.min(t / 0.5, 1), z]); });
    await lab.advance(1.5);
    const during = (await Surface.take(lab, box)).volume(box);
    let t2 = 0;
    lab.onStep((dt) => { t2 += dt; lab.placeStone(i, [x, low + t2 * 1.0, z]); });
    await lab.advance(1.0);
    lab.onStep(null);
    stone.body.visible = false;
    await lab.advance(0.5);
    const end = await Surface.take(lab, box);
    const after = end.volume(box);
    // The sunk cap of the ellipsoid: relative height 2 * sink.
    const a = stone.axes, c = 1 - 2 * sink;
    const print = Math.PI * a.x * a.y * a.z * (2 / 3 - c + (c * c * c) / 3) * 1000;
    let deepest = 0, rim = 0;
    for (const [tx, tz] of texels(around(x, z, 0.4))) {
      const v = end.at(tx, tz) - start.at(tx, tz);
      deepest = Math.min(deepest, v);
      rim = Math.max(rim, v);
    }
    water.swellGain = keep;
    return {
      printLitres: round(print, 2), heldChange: round(during.total - before.total, 2), afterChange: round(after.total - before.total, 2),
      heldShare: round((during.total - before.total) / print, 3), afterShare: round((after.total - before.total) / print, 3),
      printDepth: round(-deepest * 100, 1), sunkDepth: round(2 * sink * a.y * 100, 1), rimHeight: round(rim * 100, 1),
    };
  }

  /**
   * A slit between lobes of a sunken boulder can leave one open cell surrounded on all four sides
   * by the print. Reproduce that footprint exactly, both on and off the fine map. Read the actual
   * grid: a camera can miss even a metres-high column between two vertices of the distant mesh.
   */
  async function gap() {
    const { pool } = lab;
    const dx = DOMAIN / sand.size;
    const slab = new BoxGeometry();
    const shape = pool.addShape([slab], slab);
    slab.dispose();
    const sites = [-9, 9].map((x) => [cellOf(x, sand.size), cellOf(-28, sand.size)] as const);
    const read = () => Promise.all(sites.map(([i, j]) => readRect(device, sand.height.read, i - 8, j - 8, 17, 17)));
    const centre = 8 * 17 + 8;
    await look(-9, -28);
    const before = await read();
    const sink = 0.18;
    const blocks = sites.flatMap(([i, j], k) => {
      const x = (i + 0.5) * dx - DOMAIN / 2, z = (j + 0.5) * dx - DOMAIN / 2;
      const y = before[k][centre] + 0.5;
      // A 13 by 13 square with the centre cell left out.
      return [[-3.5, 0, 6, 13], [3.5, 0, 6, 13], [0, -3.5, 1, 6], [0, 3.5, 1, 6]].map(([u, v, w, d]) =>
        pool.addBody(shape, new Matrix4().makeScale(w * dx, 1, d * dx).setPosition(x + u * dx, y, z + v * dx)));
    });
    try {
      await lab.advance(1 / 60);
      for (const b of blocks) b.matrix.elements[13] -= sink;
      await lab.advance(1.5);
      const after = await read();
      return after.map((patch, k) => {
        const change = patch.map((h, i) => h - before[k][i]);
        const rise = change[centre];
        const print = -change[centre + 3];
        let rim = 0;
        for (let v = -8; v <= 8; v++) for (let u = -8; u <= 8; u++) {
          if (Math.max(Math.abs(u), Math.abs(v)) > 6) rim = Math.max(rim, change[centre + 17 * v + u]);
        }
        const where = k === 0 ? 'near' : 'far';
        if (!(print > 0 && rim > 0 && Math.abs(rise) < dx)) {
          throw new Error(`${where} gap: rise ${rise} m, print ${print} m, rim ${rim} m`);
        }
        return { where, rise: round(100 * rise, 2), print: round(100 * print, 2), rim: round(100 * rim, 2) };
      });
    } finally {
      for (const b of blocks) pool.remove(b);
    }
  }

  /** Holes dug and piles poured on dry, damp, saturated and submerged sand: their steepest walls after `wait` seconds. */
  async function slopes(wait = 4): Promise<Record<string, unknown>> {
    const keep = water.swellGain;
    water.swellGain = 0;
    // Saturated: just below the still water line, where a film of water keeps the sand soaked.
    const zones: [string, number][] = [['dry', 0.5], ['damp', 0.14], ['saturated', -0.006], ['submerged', -0.3]];
    const spots: { name: string; x: number; z: number; moisture: number }[] = [];
    let x = -7.5;
    for (const [name, y] of zones) {
      const z = await find(y, x);
      spots.push({ name, x, z, moisture: (await probe(device, sand.state.read, x, z))[0] });
      x += 1.7;
    }
    // All four within the middle of the fine relief.
    await look(-5, 0.5 * (spots[0].z + spots[3].z));
    let n = 0;
    lab.onStep(() => {
      if (n++ >= 50) return;
      for (const s of spots) {
        sand.brush({ mode: 'dig', x: s.x, z: s.z, radius: 0.2, strength: 0.4 });
        sand.brush({ mode: 'pour', x: s.x + 0.8, z: s.z, radius: 0.2, strength: 0.5 });
      }
    });
    await lab.advance(50 / 60);
    lab.onStep(null);
    await lab.advance(wait);
    const out: Record<string, unknown> = {};
    for (const p of spots) {
      const s = await Surface.take(lab, [p.x - 0.6, p.z - 0.6, p.x + 1.4, p.z + 0.6]);
      const rim = Math.max(...[0, 1, 2, 3, 4, 5, 6, 7].map((k) => s.height(p.x + 0.3 * Math.cos(k * 0.785), p.z + 0.3 * Math.sin(k * 0.785))));
      out[p.name] = {
        x: p.x, z: round(p.z, 2), moisture: round(p.moisture, 2), holeDepth: round((rim - s.height(p.x, p.z)) * 100, 1), holeWall: steepest(s, p.x, p.z, 0.0, 0.4),
        pileHeight: round((s.height(p.x + 0.8, p.z) - s.height(p.x + 1.3, p.z)) * 100, 1), pileFlank: steepest(s, p.x + 0.8, p.z, 0.0, 0.45),
      };
    }
    water.swellGain = keep;
    return out;
  }

  /**
   * Building with damp sand (docs/notes/sand-in-hand.md), without waves: holes with upright walls
   * and towers cut and set with lumps (Sand.lump), their depth or height (cm) and steepest walls
   * (degrees, 90th percentile) 1 s after and `wait` s after; a loose damp heap patted four times by
   * hand (its packing); and the moisture of the sand 8 cm down where the surface lies 0.25, 0.5 and
   * 0.9 m above the ground water, against the law (src/sim/sand/law.ts).
   */
  async function structures(wait = 30): Promise<Record<string, unknown>> {
    const keep = water.swellGain;
    water.swellGain = 0;
    const lift = async (x: number, z: number): Promise<number> => {
      const s = (await Surface.take(lab, around(x, z, 0.05))).height(x, z);
      return s - (await probe(device, sand.ground.read, x, z))[0];
    };
    const cut = (x: number, z: number, radius: number, depth: number): void =>
      sand.lump({ x, z, radius, volume: -((2 * Math.PI) / 3) * radius * radius * depth, packing: 0 });
    const tower = (x: number, z: number, radius: number, height: number, packing: number, moisture: number): void =>
      sand.lump({ x, z, radius, volume: ((2 * Math.PI) / 3) * radius * radius * height, packing, moisture });
    type Case = { name: string; x: number; z: number; r: number; make: () => void; hole: boolean };
    const out: Record<string, unknown> = {};
    const measure = async (cases: Case[], before: Map<string, number>, label: string): Promise<void> => {
      for (const c of cases) {
        const s = await Surface.take(lab, around(c.x, c.z, c.r + 0.3));
        const ring = Math.max(...[0, 1, 2, 3, 4, 5, 6, 7].map((k) => s.height(c.x + (c.r + 0.15) * Math.cos(k * 0.785), c.z + (c.r + 0.15) * Math.sin(k * 0.785))));
        const size = c.hole ? ring - s.height(c.x, c.z) : s.height(c.x, c.z) - before.get(c.name)!;
        const o = ((out[c.name] ??= { x: c.x, z: round(c.z, 2) }) as Record<string, unknown>);
        o[label] = { [c.hole ? 'depth' : 'height']: round(size * 100), wall: steepest(s, c.x, c.z, 0, c.r + 0.1) };
      }
    };
    const run = async (cases: Case[]): Promise<void> => {
      await look(cases.reduce((a, c) => a + c.x, 0) / cases.length, cases.reduce((a, c) => a + c.z, 0) / cases.length);
      const before = new Map<string, number>();
      for (const c of cases) before.set(c.name, (await Surface.take(lab, around(c.x, c.z, 0.05))).height(c.x, c.z));
      for (const c of cases) ((out[c.name] = { x: c.x, z: round(c.z, 2), aboveTable: round(await lift(c.x, c.z), 2) }));
      for (const c of cases) c.make();
      await lab.advance(1);
      await measure(cases, before, 'after1s');
      await lab.advance(wait - 1);
      await measure(cases, before, `after${wait}s`);
    };
    // Damp grown sand above the reach of the waves, about half a metre over the ground water, where a hole
    // 60 cm deep stays dry; and the dry upper beach.
    const zDamp = await find(0.7, -1), zHigh = await find(1.15, -1);
    await run([
      { name: 'hole 40 cm, damp', x: -4.5, z: zDamp, r: 0.3, make: () => cut(-4.5, zDamp, 0.3, 0.4), hole: true },
      { name: 'hole 60 cm, damp', x: -3.0, z: zDamp, r: 0.35, make: () => cut(-3.0, zDamp, 0.35, 0.6), hole: true },
      { name: 'tower 60 cm, patted', x: -1.5, z: zDamp, r: 0.1, make: () => tower(-1.5, zDamp, 0.1, 0.6, 0.4, 0.3), hole: false },
      { name: 'tower 60 cm, stamped', x: -0.5, z: zDamp, r: 0.1, make: () => tower(-0.5, zDamp, 0.1, 0.6, 1, 0.3), hole: false },
      { name: 'tower 60 cm, grown', x: 0.5, z: zDamp, r: 0.1, make: () => tower(0.5, zDamp, 0.1, 0.6, 0, 0.3), hole: false },
    ]);
    await run([
      { name: 'hole 40 cm, upper beach', x: -2.0, z: zHigh, r: 0.3, make: () => cut(-2.0, zHigh, 0.3, 0.4), hole: true },
      { name: 'tower 40 cm, patted, upper beach', x: -0.5, z: zHigh, r: 0.1, make: () => tower(-0.5, zHigh, 0.1, 0.4, 0.4, 0.3), hole: false },
      { name: 'tower 30 cm of dry sand, upper beach', x: 1.0, z: zHigh, r: 0.1, make: () => tower(1.0, zHigh, 0.1, 0.3, 0.4, 0.02), hole: false },
    ]);

    // Patting: a heap of damp sand poured loosely, then four pats of the hand.
    const zPat = await find(0.3, 3);
    await look(3, zPat);
    let n = 0;
    lab.onStep(() => { if (n++ < 30) sand.brush({ mode: 'pour', x: 3, z: zPat, radius: 0.2, strength: 0.5 }); });
    await lab.advance(1);
    const packing = [(await probe(device, sand.state.read, 3, zPat))[3]];
    for (let pat = 0; pat < 4; pat++) {
      n = 0;
      lab.onStep(() => { if (n++ < 6) sand.brush({ mode: 'press', x: 3, z: zPat, radius: 0.08, strength: 0.006 }); });
      await lab.advance(0.3);
      packing.push((await probe(device, sand.state.read, 3, zPat))[3]);
    }
    lab.onStep(null);
    out['heap patted 4 times'] = { packing: packing.map((v) => round(v, 2)).join(' → ') };

    // Moisture 8 cm down.
    const rows: string[] = [];
    for (const [k, above] of [0.25, 0.5, 0.9].entries()) {
      const x = 4.5 + k;
      let z = await find(above, x);
      // find() counts from the sea; step inland until the surface lies `above` over the ground water.
      for (let i = 0; i < 40 && (await lift(x, z)) < above; i++) z += 0.1;
      const a0 = await lift(x, z);
      await look(x, z);
      cut(x, z, 0.15, 0.08);
      await lab.advance(1);
      const m = (await probe(device, sand.state.read, x, z))[0];
      rows.push(`${round(a0, 2)} m: ${round(m, 2)} (law ${round(bare(a0 - 0.08, a0, 0.08), 2)})`);
    }
    out['moisture 8 cm down, by height of the surface over the ground water'] = rows.join(', ');
    const zTop = await find(1.6, 0);
    out['untouched surface'] = { aboveTable: round(await lift(0, zTop), 2), moisture: round((await probe(device, sand.state.read, 0, zTop))[0], 3) };
    water.swellGain = keep;
    return out;
  }

  /**
   * As deep as a visitor can dig in one place: the spade pressed again and again (4 s on, 1 s off) for `seconds`, with
   * the smallest usual spade and the largest, high on the beach and close to the sea, without waves. Per case the
   * depth below the rim, how far the bottom lies below the ground water, the width at half depth and the slopes of
   * the visible surface around it (degrees: 90th percentile and maximum), cm. docs/notes/sand-in-hand.md, 0g.
   */
  async function pit(seconds = 40): Promise<Record<string, unknown>> {
    const keep = water.swellGain;
    water.swellGain = 0;
    const cases = [
      { name: 'upper beach, spade 0.17 m', x: -6.0, high: 0.9, r: 0.17 },
      { name: 'upper beach, spade 0.5 m', x: -2.5, high: 0.9, r: 0.5 },
      { name: 'near the sea, spade 0.17 m', x: 1.0, high: 0.3, r: 0.17 },
      { name: 'near the sea, spade 0.5 m', x: 4.5, high: 0.3, r: 0.5 },
    ];
    const out: Record<string, unknown> = {};
    for (const c of cases) {
      const z = await find(c.high, c.x);
      await look(c.x, z);
      const reach = 1.2 * c.r + 0.65;
      const box = around(c.x, z, reach + 0.6);
      const rim = (await Surface.take(lab, box)).height(c.x, z);
      let n = 0;
      lab.onStep(() => { if (n++ % 300 < 240) sand.brush({ mode: 'dig', x: c.x, z, radius: c.r, strength: 0.42 }); });
      await lab.advance(seconds);
      lab.onStep(null);
      await lab.advance(5);
      const s = await Surface.take(lab, box);
      let bottom = 1e9;
      for (let dz = -reach; dz <= reach; dz += 0.02) for (let dx = -reach; dx <= reach; dx += 0.02) bottom = Math.min(bottom, s.height(c.x + dx, z + dz));
      const table = (await probe(device, sand.ground.read, c.x, z))[0];
      // Width at half depth, along x.
      const halfway = 0.5 * (rim + bottom);
      let left = 0, right = 0;
      while (left < reach + 0.6 && s.height(c.x - left, z) < halfway) left += 0.01;
      while (right < reach + 0.6 && s.height(c.x + right, z) < halfway) right += 0.01;
      out[c.name] = {
        depth: round((rim - bottom) * 100), belowTable: round((table - bottom) * 100), width: round((left + right) * 100),
        slopes: steepest(s, c.x, z, 0, reach + 0.5),
      };
    }
    water.swellGain = keep;
    return out;
  }

  /** A deep hole near the sea and one high up, without waves: water in them every 5 s against the ground water table, cm. */
  async function hole(seconds = 40): Promise<Record<string, unknown>> {
    const keep = water.swellGain;
    water.swellGain = 0;
    const spots = [{ name: 'near the sea', x: 2.0, z: await find(0.12, 2.0) }, { name: 'high up', x: 3.4, z: await find(0.6, 3.4) }];
    await look(2.7, 0.5 * (spots[0].z + spots[1].z));
    const box = (p: { x: number; z: number }): Box => around(p.x, p.z, 0.5);
    const rims = await Promise.all(spots.map(async (p) => (await Surface.take(lab, box(p))).height(p.x, p.z)));
    let n = 0;
    lab.onStep(() => { if (n++ < 80) for (const s of spots) sand.brush({ mode: 'dig', x: s.x, z: s.z, radius: 0.2, strength: 0.4 }); });
    await lab.advance(80 / 60);
    lab.onStep(null);
    const rows: Record<string, string[]> = {};
    for (let t = 0; t < seconds; t += 5) {
      await lab.advance(5);
      for (const p of spots) {
        const depth = (await probe(device, water.state.read, p.x, p.z))[0];
        const table = (await probe(device, sand.ground.read, p.x, p.z))[0];
        const bottom = (await Surface.take(lab, box(p))).height(p.x, p.z);
        (rows[p.name] ??= []).push(`${round((bottom + depth) * 100)}/${round(depth * 100)}/${round(table * 100)}`);
      }
    }
    water.swellGain = keep;
    const out: Record<string, unknown> = {};
    spots.forEach((p, k) => { out[p.name] = { rim: round(rims[k] * 100), 'level/depth/table every 5 s': rows[p.name].join(' ') }; });
    return out;
  }

  /**
   * Foot prints in the swash: how much of the fresh print is left every half second, as the
   * projection of the change against the beach before onto the fresh print. Changes of the
   * bed that do not look like the print do not count.
   */
  async function washout(seconds = 24, where = 0.05, x = -4.2): Promise<Record<string, unknown>> {
    const z = await find(where, x);
    await look(x, z);
    const box = around(x, z, 0.3);
    const ref = await Surface.take(lab, box);
    const list = [...texels(box)];
    const base = list.map(([tx, tz]) => ref.at(tx, tz));
    sand.stamp({ kind: 'foot-left', x, z: z - 0.08, angle: Math.PI / 2, size: 0.26, depth: 0.018 });
    sand.stamp({ kind: 'foot-right', x: x + 0.13, z: z + 0.1, angle: Math.PI / 2, size: 0.26, depth: 0.018 });
    await lab.advance(0.1);
    const change = (s: Surface): number[] => {
      const d = list.map(([tx, tz], i) => s.at(tx, tz) - base[i]);
      const mean = d.reduce((a, b) => a + b, 0) / d.length;
      return d.map((v) => v - mean);
    };
    const print = change(await Surface.take(lab, box));
    const norm = print.reduce((a, b) => a + b * b, 0);
    const relief = (s: Surface): number => change(s).reduce((a, b, i) => a + b * print[i], 0) / norm;
    const fresh = Math.sqrt(norm / print.length);
    const rows: string[] = [];
    let flow = 0;
    for (let t = 0; t < seconds; t += 0.5) {
      let covered = 0;
      for (let k = 0; k < 5; k++) {
        await lab.advance(0.1);
        if ((await probe(device, water.state.read, x, z))[0] > 0.002) covered += 0.1;
      }
      flow += covered;
      const r = relief(await Surface.take(lab, box));
      rows.push(`${round(t + 0.5)}s ${round(100 * r)}%${covered > 0 ? ' wet' : ''}`);
    }
    return { z: round(z, 2), freshRmsMm: round(fresh * 1000, 2), secondsUnderWater: round(flow), rows: rows.join(', ') };
  }

  /**
   * Swash on the line at `x`: at points every 0.3 m, each time the water leaves, the seconds
   * until the film is gone and until the darkening is back within 5 % of the sand before the
   * water came; also how high the point lies above the sea and above the ground water.
   * The look targets count from the crest, which at the run-up limit is about half a second
   * before the water leaves and 1.2 m below it about two seconds.
   */
  async function wetting(seconds = 40, x = -4.0, z0 = -4, z1 = 4): Promise<Record<string, unknown>> {
    const nw = water.size, ns = sand.size;
    const wi = cellOf(x, nw), wj0 = cellOf(z0, nw), wj1 = cellOf(z1, nw);
    const si = cellOf(x, ns), sj0 = cellOf(z0, ns), sj1 = cellOf(z1, ns);
    const series: { depth: Float32Array; state: Float32Array }[] = [];
    const dt = 0.1;
    for (let t = 0; t < seconds; t += dt) {
      await lab.advance(dt);
      series.push({
        depth: await readRect(device, water.state.read, wi, wj0, 1, wj1 - wj0 + 1),
        state: await readRect(device, sand.state.read, si, sj0, 1, sj1 - sj0 + 1),
      });
    }
    const ground = await readRect(device, sand.ground.read, cellOf(x, sand.ground.read.width), 0, 1, sand.ground.read.height);
    const surface = await Surface.take(lab, [x - 0.1, z0, x + 0.1, z1]);
    const at = (k: number, z: number): { depth: number; moisture: number; film: number } => {
      const w = Math.min(wj1 - wj0, Math.max(0, cellOf(z, nw) - wj0)), s = Math.min(sj1 - sj0, Math.max(0, cellOf(z, ns) - sj0));
      return { depth: series[k].depth[w * 4], moisture: series[k].state[s * 4], film: series[k].state[s * 4 + 1] };
    };
    const wet = (k: number, z: number): boolean => at(k, z).depth > 0.0003;
    const rows: string[] = [];
    for (let z = z0 + 0.3; z < z1; z += 0.3) {
      const films: number[] = [], darks: number[] = [];
      let arrived = -1;
      for (let k = 1; k < series.length; k++) {
        if (wet(k, z) && !wet(k - 1, z)) arrived = k;
        if (wet(k, z) || !wet(k - 1, z) || arrived < 1) continue;
        // The water has just left: watch until it comes back.
        const before = at(arrived - 1, z);
        const look0 = wetLook(before.moisture, before.film);
        let film = NaN, dark = NaN;
        let m = k;
        for (; m < series.length && !wet(m, z); m++) {
          const v = at(m, z);
          if (isNaN(film) && v.film < 0.05) film = (m - k) * dt;
          if (isNaN(dark) && wetLook(v.moisture, v.film) - look0 < 0.05 * (1 - look0)) dark = (m - k) * dt;
        }
        if (m >= series.length && isNaN(dark)) continue;
        films.push(isNaN(film) ? Infinity : film);
        darks.push(isNaN(dark) ? Infinity : dark);
      }
      if (!films.length) continue;
      const height = surface.spline(x, z);
      const table = ground[cellOf(z, sand.ground.read.height) * 4];
      const list = (v: number[]): string => v.map((t) => (t === Infinity ? '>next' : round(t).toString())).join('/');
      rows.push(`z ${round(z, 1)} (${round(height * 100)} cm above the sea, ${round((height - table) * 100)} above the ground water): film ${list(films)} s, dark ${list(darks)} s`);
    }
    return { rows };
  }

  /**
   * Waves for `minutes` with steps of `dt`: change of the beach against the original profile
   * in the zone the water works (-1.2 to +0.4 m), and of the total sand volume.
   */
  async function drift(minutes = 30, dt = 1 / 30, every = 5): Promise<Record<string, unknown>> {
    const n = sand.size;
    const o = sand.origin.width;
    const origin = await readRect(device, sand.origin, 0, 0, o, o);
    const measure = (s: Surface): { mean: number; rms: number; max: number; volume: number } => {
      let sum = 0, sq = 0, max = 0, count = 0, volume = 0;
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const h = s.cellValue(i, j);
        volume += h;
        if ((i | j) & 3) continue;
        const base = origin[(Math.floor((j * o) / n) * o + Math.floor((i * o) / n)) * 2];
        if (base < -1.2 || base > 0.4) continue;
        const d = h - base;
        sum += d; sq += d * d; max = Math.max(max, Math.abs(d)); count++;
      }
      return { mean: sum / count, rms: Math.sqrt(sq / count), max, volume: volume * s.cell * s.cell };
    };
    const start = measure(await Surface.take(lab));
    const begun = performance.now();
    const rows: string[] = [];
    for (let minute = 1; minute <= minutes; minute++) {
      await lab.advance(60, dt);
      if (minute % every && minute !== minutes) continue;
      const m = measure(await Surface.take(lab));
      rows.push(`${minute}min: mean ${round((m.mean - start.mean) * 1000, 2)}mm, rms ${round(m.rms * 1000, 1)}mm, max ${round(m.max * 100, 1)}cm, volume ${round((m.volume - start.volume) * 1000, 1)}l`);
    }
    return { startRmsMm: round(start.rms * 1000, 1), wallSeconds: round((performance.now() - begun) / 1000), rows };
  }

  /** Visible heights (cm) along a line from (x0, z0) to (x1, z1), every `step` metres; also the main grid alone. */
  async function profile(x0: number, z0: number, x1: number, z1: number, step = 0.01): Promise<{ visible: string; main: string }> {
    const s = await Surface.take(lab, [Math.min(x0, x1) - 0.05, Math.min(z0, z1) - 0.05, Math.max(x0, x1) + 0.05, Math.max(z0, z1) + 0.05]);
    const n = Math.round(Math.hypot(x1 - x0, z1 - z0) / step);
    const visible: number[] = [], main: number[] = [];
    for (let i = 0; i <= n; i++) {
      const x = x0 + ((x1 - x0) * i) / n, z = z0 + ((z1 - z0) * i) / n;
      visible.push(round(s.height(x, z) * 100));
      main.push(round(s.spline(x, z) * 100));
    }
    return { visible: visible.join(' '), main: main.join(' ') };
  }

  return { tools, body, gap, slopes, structures, hole, pit, washout, wetting, drift, find, look, profile, take: (box?: Box) => Surface.take(lab, box) };
}
