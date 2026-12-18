/**
 * Swell in two systems from two storms, the one far, the other nearer. They drive the rim of the shallow
 * water simulation and displace the open sea outside of it, so both agree at the seam.
 *
 * - The groundswell, from far away: swell that has travelled far is narrow in period and direction, its
 *   crests run for hundreds of metres (Goda's s_max 75 and more). One long-crested component at the peak
 *   period stands for it, with most of the energy (`regular`, 90 %). It brings a breaker every period and
 *   keeps a steady rhythm (7.7 +- 0.3 s at one place).
 * - A younger swell from a nearer storm, weaker and a little shorter: a narrow JONSWAP (gamma 7, 0.85 to
 *   1.25 times its own peak) with its peak at 1.15 times the groundswell's frequency, spread in direction
 *   by cos^2s((theta - its mean) / 2) with Mitsuyasu's s(f) and s_max 25 at its peak (Goda: 10 for a wind
 *   sea, 25 for young swell, 75 for old swell). Eleven components of equal energy: equal-energy quantiles
 *   of the spectrum in frequency, stratified quantiles of the spreading in direction, the two paired by a
 *   golden-ratio permutation.
 * - The two cross at 45 degrees, one on each side of the direction setting, which stays their mean
 *   weighted by energy: the groundswell 4.5 degrees more oblique, the younger swell 40.5 degrees the other
 *   way. No component comes in further than 45 degrees off the normal (LIMIT); for the default the younger
 *   swell spans 14 to 45 degrees.
 *
 * Where the younger swell's crests meet the groundswell's, a crest stands about a third higher, where they
 * miss, a third lower. So every crest rises and falls along the beach, about every 40 m, arrives earlier
 * where it is high and breaks there first, and the break runs along it from there. The two periods differ,
 * so the pattern drifts along the beach at about 1 m/s: the next wave breaks first somewhere else, and at
 * one place the waves swell and ebb about every six waves. Because the younger swell is weak, the period
 * at one place stays regular and few waves are small (one in twelve below half the significant height);
 * it is its large angle that staggers the crests.
 *
 * The directions are those of the sea that comes in over the far floor (FAR_DEPTH). Until the sea field
 * refracts them (docs/notes/ocean-scales.md, step 4), the shelf sees them as they are, like the direction
 * setting. The height setting is the significant height on the shelf, four standard deviations of all
 * twelve together.
 *
 * In water this shallow a swell is no sine wave: it is cnoidal, with narrow peaked
 * crests and long flat troughs, and the more so the higher the wave and the shallower
 * the water. That shape is what makes the lines readable from far away, against the
 * low sun the steep faces stand out dark. The components are summed into one wave
 * with a local amplitude and phase, and that wave gets the cnoidal profile that its
 * Ursell number asks for. The rim of the simulation and the open sea evaluate the same
 * WGSL, sea_at() in ocean/seaSample.ts; swellShape() here is its profile on the CPU.
 */
import { GRAVITY, SHELF_DEPTH } from '../app/contracts.ts';
import { UniformStruct } from '../gpu/struct.ts';

/** At home in app/contracts.ts; still exported here for older imports. */
export { SHELF_DEPTH };

export interface Swell {
  /** Significant height on the shelf in front of the beach, m: four times the standard deviation. */
  height: number;
  /** Peak period of the groundswell in seconds. */
  period: number;
  /** Mean travel direction in radians, 0 = towards +X, PI / 2 = towards +Z (onto the beach). */
  direction: number;
  /**
   * Directional spreading of the younger swell: s_max of cos^2s((theta - its mean) / 2) at its peak,
   * smaller to both sides of the peak (Mitsuyasu). 10 wind sea, 25 young swell, 75 old swell.
   */
  spreading: number;
  /** Peak enhancement gamma of the younger swell's JONSWAP spectrum: 3.3 for a wind sea, 7 for swell. */
  peakedness: number;
  /**
   * Share of the energy in the groundswell, 0..1. At 1 one long straight crest after the other. Less gives
   * more of the younger swell: crests that rise and fall more along the beach, but also more small waves
   * at one place and a less regular period (below half the significant height: one wave in twelve at 0.9,
   * one in seven at 0.85, one in six at 0.8).
   */
  regular: number;
  /**
   * Angle between the mean directions of the two systems, radians. The groundswell comes in more
   * obliquely than the direction setting by (1 - regular) of it, the younger swell less obliquely by
   * regular of it, so their crests cross at this angle and the setting stays their mean weighted by
   * energy. 0 = both from the setting.
   */
  crossing: number;
  /**
   * Peak frequency of the younger swell in units of the groundswell's: 1.15, a peak period 13 % shorter.
   * The difference lets the crossing pattern drift along the beach (about 1 m/s). At 1 it would drift
   * slowly, and a place in a lull would stay in it for many waves.
   */
  youngPeak: number;
}

export const SWELL_COUNT = 12;
/** Frequencies of the younger swell, in units of its own peak frequency: the narrow core of its spectrum. */
export const SWELL_BAND: readonly [number, number] = [0.85, 1.25];
/**
 * No component comes in further than this off the normal of the beach, radians: the groundswell is held
 * there, the younger swell's spread narrowed. Swell refracted over a shelf does not run along the beach:
 * from deep water no more than about 25 degrees reach the 2.2 m shelf, from the far floor about 30. The
 * younger swell goes beyond that, for a crossing pattern of about 40 m along the beach; once the sea field
 * refracts the swell (step 4), the limit has to be set again (docs/notes/ocean-scales.md 3.3).
 */
const LIMIT = Math.PI / 4;
/**
 * Within this of the normal (radians) the two systems close up and change sides, so that the sea changes
 * smoothly with the direction setting. Beyond it the groundswell is the more oblique one.
 */
const SIDE_BLEND = 0.05;
/** Harmonics of the cnoidal profile. Six carry the crest up to q = 0.45 within a few per cent. */
export const SWELL_HARMONICS = 6;
/**
 * Highest nome q of the profile: about the shape of the usual wave on the shelf (H 0.3 m, q 0.14).
 * What keeps a real cnoidal wave steady is dispersion, and the solver has none: there peaked crests
 * steepen into fronts all the sooner. Without the cap set waves were more peaked than the usual ones
 * and started to break 1-2 m further out (1D replica of the solver). Also the cap of swell_shape in
 * ocean/seaSample.ts.
 */
export const SWELL_PEAK = 0.15;

/** Linear dispersion, solved with Newton's method from Eckart's estimate. */
export function wavenumber(omega: number, depth: number): number {
  const deep = (omega * omega) / GRAVITY;
  let k = deep / Math.sqrt(Math.tanh(Math.max(deep * depth, 1e-6)));
  for (let i = 0; i < 6; i++) {
    const t = Math.tanh(k * depth);
    const f = GRAVITY * k * t - omega * omega;
    const df = GRAVITY * (t + k * depth * (1 - t * t));
    k -= f / df;
  }
  return k;
}

/**
 * Weights of the cnoidal harmonics for a wave of crest-to-trough height `height`, wavenumber `k`
 * and depth `depth`, scaled so that crest minus trough stays `height`: cn^2 in its Fourier series,
 * harmonic n weighs n q^n / (1 - q^2n), where the nome q follows from the Ursell number
 * U = H L^2 / d^3 = 16/3 m K(m)^2. Small U gives a sine wave, large U lone crests on flat water.
 */
export function swellShape(height: number, k: number, depth: number): number[] {
  const L = (2 * Math.PI) / k;
  const U = (height * L * L) / (depth * depth * depth);
  const t = Math.min(Math.max((U - 10) / 30, 0), 1);
  const blend = t * t * (3 - 2 * t);
  const q = Math.min((U / 210) * (1 - blend) + Math.exp((-2 * Math.PI * Math.PI) / Math.sqrt(3 * Math.max(U, 1e-6))) * blend, SWELL_PEAK);
  // Relative to the first harmonic, so that q = 0 is safe.
  const r: number[] = [];
  for (let n = 1; n <= SWELL_HARMONICS; n++) r.push((n * q ** (n - 1) * (1 - q * q)) / (1 - q ** (2 * n)));
  const odd = r.reduce((s, v, i) => (i % 2 === 0 ? s + v : s), 0);
  return r.map((v) => v / odd);
}

/** JONSWAP spectrum up to a constant, at frequency f in units of the peak frequency, peak enhancement gamma. */
export function jonswap(f: number, gamma: number): number {
  if (f <= 0) return 0;
  const sigma = f <= 1 ? 0.07 : 0.09;
  return f ** -5 * Math.exp(-1.25 * f ** -4) * gamma ** Math.exp(-((f - 1) ** 2) / (2 * sigma * sigma));
}

/** Mitsuyasu's spreading exponent at frequency f (units of the peak frequency): s_max at the peak, less on both sides. */
export function spreadingAt(f: number, sMax: number): number {
  return sMax * (f <= 1 ? f ** 5 : f ** -2.5);
}

/** The angle below which a share u of cos^2s(theta / 2) lies, theta from -PI to PI. */
export function spreadQuantile(s: number, u: number): number {
  const n = 720;
  const density = (i: number) => Math.cos((-Math.PI + (2 * Math.PI * i) / n) / 2) ** (2 * s);
  const cdf = new Float64Array(n + 1);
  for (let i = 1; i <= n; i++) cdf[i] = cdf[i - 1] + 0.5 * (density(i - 1) + density(i));
  const target = u * cdf[n];
  let i = 1;
  while (i < n && cdf[i] < target) i++;
  const t = (target - cdf[i - 1]) / Math.max(cdf[i] - cdf[i - 1], 1e-300);
  return -Math.PI + ((2 * Math.PI) / n) * (i - 1 + t);
}

/** Frequencies that split the JONSWAP between `band` into `count` parts of equal energy, at their middles. */
export function equalEnergyFrequencies(gamma: number, count: number, band: readonly [number, number] = SWELL_BAND): number[] {
  const n = 400;
  const [lo, hi] = band;
  const step = (hi - lo) / n;
  const cdf = new Float64Array(n + 1);
  for (let i = 1; i <= n; i++) cdf[i] = cdf[i - 1] + 0.5 * (jonswap(lo + (i - 1) * step, gamma) + jonswap(lo + i * step, gamma)) * step;
  const out: number[] = [];
  for (let j = 0, i = 1; j < count; j++) {
    const target = ((j + 0.5) / count) * cdf[n];
    while (i < n && cdf[i] < target) i++;
    out.push(lo + step * (i - 1 + (target - cdf[i - 1]) / Math.max(cdf[i] - cdf[i - 1], 1e-300)));
  }
  return out;
}

/** The swell at one moment as the GPU gets it, see LongWaves.pack(). */
export interface SeaState {
  /** Per component kx, kz, omega and the phase at that moment, wrapped to [-PI, PI). */
  wave: number[];
  /** Per component amplitude times the gain, velocity factor c / h, direction x and z. */
  amp: number[];
  /** Travel direction of the swell, x and z. */
  heading: [number, number];
}

const FIELDS = { wave: `array<vec4f,${SWELL_COUNT}>`, amp: `array<vec4f,${SWELL_COUNT}>`, heading: 'vec2f' } as const;

export class LongWaves {
  swell: Swell = { height: 0.42, period: 7.7, direction: Math.PI / 2 - 0.16, spreading: 25, peakedness: 7, regular: 0.9, crossing: Math.PI / 4, youngPeak: 1.15 };
  /**
   * Components as [kx, kz, omega, phase at time 0, amplitude, speed factor, dirX, dirZ]. The first is the
   * groundswell at the peak period, the carrying wave whose wavenumber gives the whole sum its cnoidal
   * profile in sea_at(); the younger swell follows, by rising frequency.
   */
  readonly components: number[][] = [];
  /** One uniform per solver substep: a buffer written during a frame holds the last value for the whole submit. */
  private readonly staged: UniformStruct<typeof FIELDS>[] = [];

  constructor(private readonly device: GPUDevice) {
    this.staged.push(new UniformStruct(device, 'SwellParams', FIELDS));
    this.set(this.swell);
  }

  set(swell: Partial<Swell>): void {
    Object.assign(this.swell, swell);
    const { height, period, direction, spreading, peakedness, regular, crossing, youngPeak } = this.swell;
    const young = SWELL_COUNT - 1;
    const normal = Math.PI / 2;
    const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
    // Directions: the groundswell turned away from the normal, the younger swell the other way, so that
    // the setting stays their mean weighted by energy. Near the normal the two close up and change sides.
    const side = clamp((direction - normal) / SIDE_BLEND, -1, 1);
    const core = normal + clamp(direction + side * (1 - regular) * crossing - normal, -LIMIT, LIMIT);
    const mean = normal + clamp(direction - side * regular * crossing - normal, -LIMIT, LIMIT);
    // The younger swell: frequencies in units of its own peak, and the direction quantile of each, paired by
    // a golden-ratio permutation, so the directions stay balanced around its mean and no frequency is tied
    // to a side. Its spread is narrowed where a component would come in steeper than LIMIT.
    const step = Math.round(young * 0.61803398875);
    const own = equalEnergyFrequencies(peakedness, young);
    const off = own.map((f, j) => spreadQuantile(spreadingAt(f, spreading), (((j * step) % young) + 0.5) / young));
    const m = mean - normal;
    const narrow = clamp(Math.min((LIMIT - m) / Math.max(...off, 1e-9), (LIMIT + m) / Math.max(...off.map((v) => -v), 1e-9)), 0, 1);
    // Frequencies in units of the groundswell's peak, and directions: the groundswell first.
    const waves: [number, number][] = [[1, core], ...own.map((f, j): [number, number] => [f * youngPeak, mean + narrow * off[j]])];
    this.components.length = 0;
    waves.forEach(([f, dir], i) => {
      const omega = (2 * Math.PI * f) / period;
      const k = wavenumber(omega, SHELF_DEPTH);
      const dx = Math.cos(dir);
      const dz = Math.sin(dir);
      // Each carries its share of the variance (height / 4)^2: the groundswell `regular`, the others the rest in equal parts.
      const share = i === 0 ? regular : (1 - regular) / young;
      const amp = (height / 4) * Math.sqrt(2 * share);
      this.components.push([k * dx, k * dz, omega, 2 * Math.PI * ((i * 0.5698402909 + 0.17) % 1), amp, omega / (k * SHELF_DEPTH), dx, dz]);
    });
  }

  /**
   * The swell at `time` with every amplitude times `gain`, for sea_at() in ocean/seaSample.ts. The phases
   * are formed here in double precision: omega times an f32 time on the GPU loses centimetres of crest
   * position within hours.
   */
  pack(time: number, gain = 1): SeaState {
    const wave: number[] = [];
    const amp: number[] = [];
    for (const c of this.components) {
      const phase = c[3] - c[2] * time;
      wave.push(c[0], c[1], c[2], phase - 2 * Math.PI * Math.floor(phase / (2 * Math.PI) + 0.5));
      amp.push(c[4] * gain, c[5], c[6], c[7]);
    }
    const d = this.swell.direction;
    return { wave, amp, heading: [Math.cos(d), Math.sin(d)] };
  }

  /** The uniform for solver substep `step`, filled for `time` and `gain`. Bound as `U`, see wgsl. */
  stage(step: number, time: number, gain: number): UniformStruct<typeof FIELDS> {
    let u = this.staged[step];
    if (!u) this.staged[step] = u = new UniformStruct(this.device, 'SwellParams', FIELDS);
    return u.set(this.pack(time, gain)).flush();
  }

  /**
   * WGSL for the solver: the struct of stage()'s uniform, bound as `U`, and the accessors through which
   * sea_at() in ocean/seaSample.ts reads the components. The materials have their own, on Frame slots.
   */
  get wgsl(): string {
    return /* wgsl */ `${this.staged[0].wgsl}
fn sea_wave(i: i32) -> vec4f { return U.wave[i]; }
fn sea_amp(i: i32) -> vec4f { return U.amp[i]; }
fn sea_heading() -> vec2f { return U.heading; }
`;
  }

  /** sea_at() inside the square on the CPU, without the cay's shelter: the elevation at x, z and `time`. */
  elevation(x: number, z: number, time: number): number {
    let X = 0;
    let Y = 0;
    for (const c of this.components) {
      const p = c[0] * x + c[1] * z - c[2] * time + c[3];
      X += c[4] * Math.cos(p);
      Y += c[4] * Math.sin(p);
    }
    const A = Math.hypot(X, Y);
    if (A < 1e-9) return 0;
    const w = swellShape(2 * A, Math.hypot(this.components[0][0], this.components[0][1]), SHELF_DEPTH);
    const phi = Math.atan2(Y, X);
    return A * w.reduce((s, v, n) => s + v * Math.cos((n + 1) * phi), 0);
  }
}
