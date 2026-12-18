/**
 * The sea field solver (docs/notes/ocean-scales.md 3.2 and docs/notes/sea-field.md): the
 * linear mild-slope field per swell component, iterated to its steady state on a grid, with breaking
 * loss, an absorbing shore and a sponge. The kernels are in sea.wgsl.
 *
 * Not used by the app yet: the lab (lab/sea) runs it on analytic floors and on the cay's floor.
 */
import { GRAVITY } from '../app/contracts.ts';
import { Kernel, type KernelGroup } from '../gpu/kernel.ts';
import { UniformStruct } from '../gpu/struct.ts';
import { SHELF_DEPTH, type LongWaves } from './longwaves.ts';
import seaCode from './sea.wgsl?raw';

/** One swell component as the field sees it: the incoming plane wave over the far floor. */
export interface SeaComponent {
  omega: number;
  /** Unit travel direction (x, z). */
  dir: [number, number];
  /** Amplitude over the far floor, m. */
  amp: number;
  /** Tests on strips that wrap in z: force this incoming wavenumber along z. */
  kz?: number;
}

export interface SeaGridDesc {
  nx: number;
  nz: number;
  /** Cell size, m. */
  dx: number;
  /** World position of the corner of cell (0, 0). */
  x0: number;
  z0: number;
  wrapX?: boolean;
  wrapZ?: boolean;
}

export interface SeaBreaking {
  /** Highest crest (twice the sum of the amplitudes) over depth at which D = rate. */
  gamma: number;
  /** D at gamma, in units of the angular frequency of the highest component. */
  rate: number;
  /** Steepness of D over the crest height. */
  power: number;
  /** Upper bound of D, 1/s. */
  max: number;
  /** Share of the new value taken per update, and iterations between updates. */
  relax: number;
  every: number;
}

export interface SeaFieldOptions {
  /**
   * Depth of the far floor, where the incoming plane waves are exact. It must be the depth in the
   * sponge band (seaFarDepth), so with a tide SEA_FAR_DEPTH + seaLevel. Left out, setCells takes it
   * from the cells; a given value that differs from the band by more than 1 mm is refused.
   */
  hFar?: number;
  precision?: 'f32' | 'f16';
  /** Shallow-water coefficients (c cg = g h, n = 1), for tests against long-wave solutions. */
  longWave?: boolean;
  /** Cells deeper than -100 m are reflecting walls (tests); the cay itself absorbs. */
  walls?: boolean;
  /** Coefficients never see less water than this, m. */
  hMin?: number;
  /** Pseudo time step over the fastest wave's cell crossing time; the scheme is stable below 0.6. */
  cfl?: number;
  breaking?: Partial<SeaBreaking> | false;
}

/** Calibrated on a 1:30 slope in lab/sea: the highest crests of a set level off at 0.78 h there. */
export const SEA_BREAKING: SeaBreaking = { gamma: 0.78, rate: 0.35, power: 10, max: 50, relax: 0.5, every: 4 };
/**
 * Sponge of the cay's field: sigma = rate t^power, t from 0 to 1 between the radii from and to (m).
 * Reflects 0.05-0.2 % of the outgoing waves in lab/sea.
 */
export const SEA_SPONGE = { from: 200, to: 256, rate: 2.5, power: 2 };
/**
 * The cay as an absorbing beach: mu rises to rate (1/s) as the water gets shallower than depth (m),
 * smoothly, so the beach itself reflects little: 0.1 % on 1:30 with breaking in lab/sea. For linear waves
 * the prototype found 1.5-2 % from 0.5 m and at most 0.24 % from 1 m.
 */
export const SEA_SHORE = { depth: 0.8, rate: 1.0 };

/** Linear dispersion: wavenumber, phase speed, n = cg / c and c cg. */
export function seaDispersion(omega: number, h: number, longWave = false): { k: number; c: number; n: number; ccg: number } {
  if (longWave) {
    const c = Math.sqrt(GRAVITY * h);
    return { k: omega / c, c, n: 1, ccg: GRAVITY * h };
  }
  const deep = (omega * omega) / GRAVITY;
  let k = deep / Math.sqrt(Math.tanh(Math.max(deep * h, 1e-6)));
  for (let i = 0; i < 8; i++) {
    const t = Math.tanh(Math.min(k * h, 20));
    k -= (GRAVITY * k * t - omega * omega) / (GRAVITY * (t + k * h * (1 - t * t)));
  }
  const kh = Math.min(k * h, 20);
  const n = 0.5 + kh / Math.sinh(2 * kh);
  const c = omega / k;
  return { k, c, n, ccg: n * c * c };
}

/** What the fourth-order staggered difference makes of a wavenumber k on cells dx wide. */
export function stencilWavenumber(k: number, dx: number): number {
  return ((27 / 12) * Math.sin((k * dx) / 2) - (1 / 12) * Math.sin((3 * k * dx) / 2)) / dx;
}

/**
 * The incoming wavenumber vector whose stencil wavenumber has length k: the plane wave that the
 * scheme carries unchanged. Along dir, or with a given z component.
 */
export function schemeWavenumber(k: number, dir: [number, number], dx: number, kz?: number): [number, number] {
  if (kz !== undefined) {
    const tz = stencilWavenumber(kz, dx);
    const target = Math.sqrt(Math.max(k * k - tz * tz, 0));
    let kx = target;
    for (let i = 0; i < 30; i++) kx -= (stencilWavenumber(kx, dx) - target) / ((27 / 24) * Math.cos((kx * dx) / 2) - (3 / 24) * Math.cos((3 * kx * dx) / 2));
    return [kx, kz];
  }
  let s = k;
  for (let i = 0; i < 40; i++) {
    const f = (v: number) => stencilWavenumber(v * dir[0], dx) ** 2 + stencilWavenumber(v * dir[1], dx) ** 2 - k * k;
    const e = 1e-7 * s;
    s -= (f(s) * e) / (f(s + e) - f(s));
  }
  return [s * dir[0], s * dir[1]];
}

/**
 * The 12 swell components of LongWaves as incoming waves over the far floor. Their amplitudes are for
 * the shelf; over the far floor a_far = a_shelf sqrt(cg(shelf) / cg(far)), the inverse of shoaling,
 * so the height setting keeps its meaning (note 3.3): the height on the 2.2 m shelf at datum.
 * hFar is the far depth at the current sea level, the field's own (seaFarDepth of its cells). A tide
 * then changes only the shoaling: at -0.5 m the 7.7 s swell arrives about 6 % higher on the shelf in
 * front of the beach, at +0.5 m about 4 % lower (1D; the far amplitude moves by 0.3 %).
 */
export function seaComponents(swell: LongWaves, hFar: number): (SeaComponent & { phase: number })[] {
  return swell.components.map((c) => {
    const shelf = seaDispersion(c[2], SHELF_DEPTH);
    const far = seaDispersion(c[2], hFar);
    return { omega: c[2], dir: [c[6], c[7]] as [number, number], amp: c[4] * Math.sqrt((shelf.n * shelf.c) / (far.n * far.c)), phase: c[3] };
  });
}

/** Cells for the cay's field from a baked floor: depth, sponge, shore loss (see sea.wgsl). */
export function seaCells(floor: Float32Array, n: number, size: number, seaLevel = 0, sponge = SEA_SPONGE, shore = SEA_SHORE): Float32Array {
  const out = new Float32Array(n * n * 4);
  const dx = size / n;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const c = j * n + i;
    const h = seaLevel - floor[c];
    const r = Math.hypot((i + 0.5) * dx - size / 2, (j + 0.5) * dx - size / 2);
    const t = Math.min(Math.max((r - sponge.from) / (sponge.to - sponge.from), 0), 1);
    const u = Math.min(Math.max(h / shore.depth, 0), 1);
    out[c * 4] = h;
    out[c * 4 + 1] = sponge.rate * t ** sponge.power;
    out[c * 4 + 2] = shore.rate * (1 - u * u * (3 - 2 * u));
  }
  return out;
}

/**
 * Depth of the far floor from cells as seaCells makes them: the depth where the sponge acts (land and
 * walls left out). The incoming plane waves must be exact there, so this is the field's h_far:
 * SEA_FAR_DEPTH + seaLevel for the cay. Null without a sponge; throws if the band is not flat within 1 mm.
 */
export function seaFarDepth(cells: Float32Array): number | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (let c = 0; c < cells.length; c += 4) {
    if (!(cells[c + 1] > 0) || !(cells[c] > 0)) continue;
    lo = Math.min(lo, cells[c]);
    hi = Math.max(hi, cells[c]);
  }
  if (!(hi >= lo)) return null;
  if (hi - lo > 1e-3) throw new Error(`sea field: the floor under the sponge is not flat (${lo.toFixed(4)} to ${hi.toFixed(4)} m deep)`);
  return 0.5 * (lo + hi);
}

const WAVE_BYTES = 112;

/** Per component: what the kernels get, in double precision for the lab's references. */
export interface SeaWaveInfo extends SeaComponent {
  k: number;
  kx: number;
  kz: number;
  dt: number;
  bigOmega: number;
  far: { k: number; c: number; n: number; ccg: number };
}

export class SeaField {
  readonly grid: UniformStruct<any>;
  readonly waves: GPUBuffer;
  readonly cells: GPUBuffer;
  readonly zs: GPUBuffer;
  readonly px: GPUBuffer;
  readonly pz: GPUBuffer;
  readonly info: SeaWaveInfo[] = [];
  readonly breaking: SeaBreaking | null;
  readonly bytesPerValue: number;
  /** Depth of the far floor in use, set by setCells. */
  hFar = NaN;
  iterations = 0;
  private readonly kernels: { flux: Kernel; level: Kernel; breaking: Kernel };
  private readonly groups: { flux: KernelGroup; level: KernelGroup; breaking: KernelGroup };
  private cellData: Float32Array;

  constructor(private readonly device: GPUDevice, readonly desc: SeaGridDesc, readonly components: SeaComponent[], readonly options: SeaFieldOptions) {
    const { nx, nz } = desc;
    const count = components.length;
    const f16 = options.precision === 'f16';
    this.bytesPerValue = f16 ? 4 : 8;
    this.breaking = options.breaking === false ? null : { ...SEA_BREAKING, ...(options.breaking ?? {}) };
    this.grid = new UniformStruct(device, 'SeaGrid', {
      dims: 'vec4u', dx: 'f32', hMin: 'f32', gamma: 'f32', breakRate: 'f32', breakPower: 'f32', breakMax: 'f32', breakRelax: 'f32',
    });
    const store = (name: string, binding: number) => /* wgsl */ `
@group(0) @binding(${binding}) var<storage, read_write> ${name}: array<${f16 ? 'u32' : 'vec2f'}>;
fn ${name}_load(i: u32) -> vec2f { return ${f16 ? `unpack2x16float(${name}[i])` : `${name}[i]`}; }
fn ${name}_store(i: u32, v: vec2f) { ${name}[i] = ${f16 ? 'pack2x16float(v)' : 'v'}; }
`;
    const code = `${this.grid.wgsl}
const SEA_G = ${GRAVITY.toFixed(6)};
const SEA_WALLS = ${options.walls ? 'true' : 'false'};
const SEA_LONG = ${options.longWave ? 'true' : 'false'};
${seaCode}
${store('zs', 3)}${store('px', 4)}${store('pz', 5)}`;
    this.kernels = {
      flux: new Kernel(device, { label: 'sea.flux', code, entry: 'flux' }),
      level: new Kernel(device, { label: 'sea.level', code, entry: 'level' }),
      breaking: new Kernel(device, { label: 'sea.breaking', code, entry: 'breaking' }),
    };
    const size = nx * nz * count * this.bytesPerValue;
    const state = (label: string) => device.createBuffer({ label, size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    this.zs = state('sea.z');
    this.px = state('sea.px');
    this.pz = state('sea.pz');
    this.cells = device.createBuffer({ label: 'sea.cells', size: nx * nz * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    this.waves = device.createBuffer({ label: 'sea.waves', size: Math.max(count, 1) * WAVE_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const res = { G: this.grid, waves: this.waves, cells: this.cells, zs: this.zs, px: this.px, pz: this.pz };
    this.groups = { flux: this.kernels.flux.group(res), level: this.kernels.level.group(res), breaking: this.kernels.breaking.group(res) };
    this.cellData = new Float32Array(nx * nz * 4);
    const b = this.breaking;
    const peak = components.reduce((p, c) => (c.amp > p.amp ? c : p), components[0]);
    this.grid.set({
      dims: [nx, nz, count, (desc.wrapX ? 1 : 0) | (desc.wrapZ ? 2 : 0)], dx: desc.dx, hMin: options.hMin ?? 0.3,
      gamma: b?.gamma ?? 1, breakRate: b ? b.rate * peak.omega : 0, breakPower: b?.power ?? 1, breakMax: b?.max ?? 0, breakRelax: b?.relax ?? 1,
    }).flush();
  }

  /**
   * Cells (depth, sponge, shore loss per cell, see sea.wgsl); sets h_far, the time steps and clears the
   * field. Throws if h_far and the depth under the sponge disagree (see SeaFieldOptions.hFar).
   */
  setCells(data: Float32Array): void {
    const { nx, nz, dx, x0, z0 } = this.desc;
    const hMin = this.options.hMin ?? 0.3;
    const longWave = !!this.options.longWave;
    const band = seaFarDepth(data);
    const hFar = this.options.hFar ?? band;
    if (hFar === null) throw new Error('sea field: no sponge to take h_far from, give options.hFar');
    if (band !== null && Math.abs(hFar - band) > 1e-3) throw new Error(`sea field: hFar ${hFar} m is not the depth under the sponge, ${band.toFixed(4)} m (with a tide: SEA_FAR_DEPTH + seaLevel)`);
    this.hFar = hFar;
    this.cellData = new Float32Array(data);
    for (let c = 0; c < nx * nz; c++) this.cellData[c * 4 + 3] = 0;
    let hMax = 0;
    for (let c = 0; c < nx * nz; c++) hMax = Math.max(hMax, data[c * 4]);
    const buf = new ArrayBuffer(Math.max(this.components.length, 1) * WAVE_BYTES);
    const f = new Float32Array(buf);
    const u = new Uint32Array(buf);
    const turns = (radians: number) => {
      const t = radians / (2 * Math.PI);
      return Math.round((t - Math.floor(t)) * 2 ** 32) % 2 ** 32;
    };
    this.info.length = 0;
    this.components.forEach((cp, i) => {
      const far = seaDispersion(cp.omega, hFar, longWave);
      const top = seaDispersion(cp.omega, Math.max(hMax, hMin), longWave);
      const dt = ((this.options.cfl ?? 0.5) * dx) / Math.max(top.c, far.c);
      const W = (2 * Math.sin((cp.omega * dt) / 2)) / dt;
      const [kx, kz] = schemeWavenumber(far.k, cp.dir, dx, cp.kz);
      const o = (i * WAVE_BYTES) / 4;
      f.set([kx, kz, cp.amp, cp.omega], o);
      f.set([dt, W, far.ccg, far.n], o + 4);
      f.set([Math.cos(cp.omega * dt), Math.sin(cp.omega * dt), Math.cos((cp.omega * dt) / 2), Math.sin((cp.omega * dt) / 2)], o + 8);
      f.set([stencilWavenumber(kx, dx), stencilWavenumber(kz, dx), far.ccg / W, 0], o + 12);
      f.set([Math.cos(kx * dx), Math.sin(kx * dx), Math.cos(kz * dx), Math.sin(kz * dx)], o + 16);
      f.set([Math.cos((kx * dx) / 2), Math.sin((kx * dx) / 2), Math.cos((kz * dx) / 2), Math.sin((kz * dx) / 2)], o + 20);
      u.set([turns(kx * (x0 + dx / 2) + kz * (z0 + dx / 2)), turns(kx * dx), turns(kz * dx), 0], o + 24);
      this.info.push({ ...cp, k: far.k, kx, kz, dt, bigOmega: W, far });
    });
    this.device.queue.writeBuffer(this.waves, 0, buf);
    this.reset();
  }

  /** Back to the incoming sea everywhere, no breaking. */
  reset(): void {
    this.device.queue.writeBuffer(this.cells, 0, this.cellData);
    const enc = this.device.createCommandEncoder({ label: 'sea.reset' });
    for (const b of [this.zs, this.px, this.pz]) enc.clearBuffer(b);
    this.device.queue.submit([enc.finish()]);
    this.iterations = 0;
  }

  /** Encodes n iterations in one compute pass. */
  encode(encoder: GPUCommandEncoder, n: number, timestampWrites?: GPUComputePassTimestampWrites): void {
    const { nx, nz } = this.desc;
    const count = this.components.length;
    const pass = encoder.beginComputePass({ label: 'sea', timestampWrites });
    for (let k = 0; k < n; k++) {
      if (this.breaking && this.iterations % this.breaking.every === 0) this.kernels.breaking.dispatch(pass, this.groups.breaking, nx, nz);
      this.kernels.flux.dispatch(pass, this.groups.flux, nx, nz, count);
      this.kernels.level.dispatch(pass, this.groups.level, nx, nz, count);
      this.iterations++;
    }
    pass.end();
  }

  /** Runs n iterations in chunks and waits for the GPU. */
  async run(n: number, chunk = 50): Promise<void> {
    for (let done = 0; done < n; done += chunk) {
      const enc = this.device.createCommandEncoder({ label: 'sea.run' });
      this.encode(enc, Math.min(chunk, n - done));
      this.device.queue.submit([enc.finish()]);
      await this.device.queue.onSubmittedWorkDone();
    }
  }

  private async read(buffer: GPUBuffer, bytes: number): Promise<ArrayBuffer> {
    const staging = this.device.createBuffer({ label: 'sea.read', size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = this.device.createCommandEncoder({ label: 'sea.read' });
    enc.copyBufferToBuffer(buffer, 0, staging, 0, bytes);
    this.device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = staging.getMappedRange().slice(0);
    staging.unmap();
    staging.destroy();
    return out;
  }

  /** The scattered Z of every component (re, im per cell, component after component). */
  async readScattered(): Promise<Float32Array> {
    const { nx, nz } = this.desc;
    const values = nx * nz * this.components.length;
    const raw = await this.read(this.zs, values * this.bytesPerValue);
    if (this.bytesPerValue === 8) return new Float32Array(raw);
    const h = new Uint16Array(raw);
    const out = new Float32Array(values * 2);
    for (let i = 0; i < h.length; i++) out[i] = half(h[i]);
    return out;
  }

  /** Breaking loss D per cell, 1/s. */
  async readBreaking(): Promise<Float32Array> {
    const { nx, nz } = this.desc;
    const all = new Float32Array(await this.read(this.cells, nx * nz * 16));
    const out = new Float32Array(nx * nz);
    for (let c = 0; c < nx * nz; c++) out[c] = all[c * 4 + 3];
    return out;
  }

  /** Incoming Z of component c at the centre of cell (i, j). */
  incoming(c: number, i: number, j: number): [number, number] {
    const w = this.info[c];
    const { dx, x0, z0 } = this.desc;
    const phase = w.kx * (x0 + (i + 0.5) * dx) + w.kz * (z0 + (j + 0.5) * dx);
    return [w.amp * Math.cos(phase), w.amp * Math.sin(phase)];
  }

  /** Total Z of component c at cell (i, j) from a readScattered() result. */
  total(scattered: Float32Array, c: number, i: number, j: number): [number, number] {
    const { nx, nz } = this.desc;
    const q = (c * nx * nz + j * nx + i) * 2;
    const z = this.incoming(c, i, j);
    return [z[0] + scattered[q], z[1] + scattered[q + 1]];
  }

  destroy(): void {
    for (const b of [this.zs, this.px, this.pz, this.cells, this.waves, this.grid.buffer]) b.destroy();
  }
}

function half(v: number): number {
  const s = v & 0x8000 ? -1 : 1;
  const e = (v >> 10) & 0x1f;
  const m = v & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}
