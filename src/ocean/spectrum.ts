/**
 * Wind sea spectrum, the single source of truth for the GPU bake, the filtered
 * shading and the statistics.
 *
 * Wavenumber form of the fetch limited JONSWAP spectrum after Elfouhaily et al.
 * (1997): Pierson-Moskowitz roll-off and JONSWAP peak enhancement for the energetic
 * waves, plus a gravity-capillary range. The level of that range is not taken from the
 * paper but solved for, so that the total mean square slope always equals the one Cox
 * and Munk measured: glitter and horizon then follow the wind speed as they should.
 * Finite depth enters through the dispersion relation and the TMA factor.
 *
 * k is in rad/m. B(k) = k^3 S(k) is the dimensionless curvature spectrum, so
 *   elevation variance = integral of B k^-2 d(ln k)
 *   mean square slope  = integral of B      d(ln k)
 */
import { GRAVITY } from '../app/contracts.ts';

/**
 * A surface film eats waves shorter than about 20 cm. Fitted to the slick sea of Cox and
 * Munk: film = 1 gives their mean square slope within 0.0005 between 3 and 5 m/s.
 */
const K_FILM = 33;

/** Wavenumber of the slowest capillary-gravity wave (1.7 cm) and its phase speed. */
const K_MIN_SPEED = 370;
const C_MIN_SPEED = 0.23;

export interface SeaState {
  /** Wind speed 10 m above the sea in m/s. */
  speed: number;
  /** Distance over which the wind has been blowing in metres. */
  fetch: number;
  /** Water depth in metres for dispersion and depth limited growth. */
  depth: number;
  /** Directional width, 1 as measured at sea, smaller for longer crests. */
  spread: number;
  /**
   * Natural surface film, 0 = clean open sea, 1 = slick. Sheltered coastal water mostly
   * carries one: ripples vanish, faces turn glassy, the sun path gets narrow.
   */
  film: number;
}

/** Angular frequency of a free wave including surface tension and finite depth. */
export function dispersion(k: number, depth: number): number {
  return Math.sqrt(GRAVITY * k * (1 + (k / K_MIN_SPEED) ** 2) * Math.tanh(Math.min(k * depth, 20)));
}

/** Kitaigorodskii depth factor: energy of the equilibrium range relative to deep water. */
export function depthFactor(k: number, depth: number): number {
  const w = Math.sqrt(k * depth * Math.tanh(Math.min(k * depth, 20)));
  if (w >= 2) return 1;
  return w <= 1 ? 0.5 * w * w : 1 - 0.5 * (2 - w) ** 2;
}

/** Mean square slope after Cox and Munk (1954), error about 0.004, for a clean sea or one under a film. */
export function coxMunk(speed: number, slick = false): { total: number; along: number; across: number } {
  return slick
    ? { total: 0.008 + 0.00156 * speed, along: 0.005 + 0.00078 * speed, across: 0.003 + 0.00084 * speed }
    : { total: 0.003 + 0.00512 * speed, along: 0.00316 * speed, across: 0.003 + 0.00192 * speed };
}

/**
 * Fetch in metres that gives a typical coastal sea for a wind speed: a breeze is local and
 * young, strong wind has crossed a lot of water before it arrives.
 */
export function typicalFetch(speed: number): number {
  return Math.min(Math.max(2500 * (speed / 4.5) ** 3.3, 300), 200_000);
}

/** Whitecap cover (fraction of area) after Monahan and O'Muircheartaigh (1980): all foam, and active crests only. */
export function whitecapCover(speed: number): { total: number; active: number } {
  return { total: 3.84e-6 * speed ** 3.41, active: 2.98e-7 * speed ** 4.04 };
}

export interface BandStats {
  /** Elevation variance in m^2. */
  elevation: number;
  /** Slope variance along and across the wind. */
  along: number;
  across: number;
  /** Variance of the horizontal compression (minus the divergence of the displacement). */
  compression: number;
  /** Covariance of elevation and compression in metres: crests are where both are large. */
  peaking: number;
}

export class WindSpectrum {
  /** Wavenumber of the spectral peak. */
  readonly peak: number;
  private readonly inverseAge: number;
  private readonly peakSpeed: number;
  private readonly gamma: number;
  private readonly sigma: number;
  private readonly longLevel: number;
  private readonly friction: number;
  /** Level of the gravity-capillary range. */
  private shortLevel = 0;
  /** Above 1 the equilibrium range fades out earlier towards short waves (light wind). */
  private fade = 1;
  private film = 0;

  constructor(readonly sea: SeaState) {
    const speed = Math.max(sea.speed, 0.5);
    const k0 = GRAVITY / (speed * speed);
    const reach = Math.max(k0 * sea.fetch, 1);
    const age = 0.84 * Math.tanh((reach / 2.2e4) ** 0.4) ** -0.75;
    this.inverseAge = Math.min(Math.max(age, 0.84), 5);
    this.peak = k0 * this.inverseAge ** 2;
    this.peakSpeed = Math.sqrt(GRAVITY / this.peak);
    this.gamma = this.inverseAge < 1 ? 1.7 : 1.7 + 6 * Math.log10(this.inverseAge);
    this.sigma = 0.08 * (1 + 4 / this.inverseAge ** 3);
    this.longLevel = 0.006 * Math.sqrt(this.inverseAge);
    this.friction = speed * Math.sqrt(1e-3 * (0.8 + 0.065 * speed));
    this.calibrate();
  }

  /** Matches the total mean square slope of the clean sea with Cox and Munk, then adds the film. */
  private calibrate(): void {
    this.fitSlopes();
    // Wind above a moderate breeze tears films apart.
    const torn = Math.min(Math.max((this.sea.speed - 4.5) / 4.5, 0), 1);
    this.film = Math.min(Math.max(this.sea.film, 0), 1) ** 2 * (1 - torn * torn * (3 - 2 * torn));
  }

  private fitSlopes(): void {
    const target = coxMunk(this.sea.speed).total;
    const slope = (fade: number, level: number) => {
      this.fade = fade;
      this.shortLevel = level;
      const s = this.integrate(this.peak * 0.4, 5000, 12);
      return s.along + s.across;
    };
    const long = slope(1, 0);
    const perLevel = slope(1, 1) - long;
    // Even a light breeze leaves some ripples.
    const least = 0.0012 * Math.min(1, this.sea.speed / 2);
    const level = (target - long) / perLevel;
    if (level >= least) {
      slope(1, level);
      return;
    }
    let lo = 1;
    let hi = 12;
    for (let i = 0; i < 18; i++) {
      const mid = 0.5 * (lo + hi);
      if (slope(mid, least) > target) lo = mid;
      else hi = mid;
    }
    slope(hi, least);
  }

  private static phaseSpeed(k: number): number {
    return Math.sqrt((GRAVITY / k) * (1 + (k / K_MIN_SPEED) ** 2));
  }

  /** Dimensionless curvature spectrum B(k), all directions together. */
  curvature(k: number): number {
    const ratio = k / this.peak;
    const root = Math.sqrt(ratio);
    const rollOff = Math.exp(-1.25 / (ratio * ratio));
    if (rollOff < 1e-12) return 0;
    const peaked = this.gamma ** Math.exp(-((root - 1) ** 2) / (2 * this.sigma ** 2));
    const c = WindSpectrum.phaseSpeed(k);
    const long = 0.5 * this.longLevel * (this.peakSpeed / c) * Math.exp(-this.fade * (this.inverseAge / Math.sqrt(10)) * Math.max(root - 1, 0));
    const short = 0.5 * this.shortLevel * (C_MIN_SPEED / c) * Math.exp(-0.25 * (k / K_MIN_SPEED - 1) ** 2);
    const damping = 1 + this.film * (k / K_FILM) ** 2;
    return (rollOff * peaked * (long + short) * depthFactor(k, this.sea.depth)) / damping;
  }

  /** Mean of cos(2 phi) over the directional distribution, phi relative to the wind. */
  private alignment(k: number): number {
    const c = WindSpectrum.phaseSpeed(k);
    const delta = Math.tanh(0.173 + 4 * (c / this.peakSpeed) ** 2.5 + 0.13 * (this.friction / C_MIN_SPEED) * (C_MIN_SPEED / c) ** 2.5);
    return 0.5 * delta;
  }

  /**
   * Exponent s of the spreading function cos^2s(phi / 2). Elfouhaily's own form sends
   * half of the energy against the wind, which shows up as standing waves once the
   * surface moves. This one has the same second harmonic, hence the same ratio of
   * along to across wind slopes, but runs downwind.
   */
  spreading(k: number): number {
    const a = this.alignment(k);
    const s = (1 + 3 * a + Math.sqrt((1 + 3 * a) ** 2 + 8 * a * (1 - a))) / (2 * (1 - a));
    return s / Math.max(this.sea.spread, 0.2) ** 2;
  }

  /** Statistics of all waves with k0 <= k < k1, `density` samples per unit of ln k. */
  integrate(k0: number, k1: number, density = 160): BandStats {
    const out = { elevation: 0, along: 0, across: 0, compression: 0, peaking: 0 };
    if (k1 <= k0) return out;
    const n = Math.max(32, Math.ceil(Math.log(k1 / k0) * density));
    const step = Math.log(k1 / k0) / n;
    for (let i = 0; i < n; i++) {
      const k = k0 * Math.exp((i + 0.5) * step);
      const b = this.curvature(k) * step;
      const s = this.spreading(k);
      const a = (s * (s - 1)) / ((s + 1) * (s + 2));
      out.elevation += b / (k * k);
      // Orbits flatten in shallow water, the sideways motion grows by 1 / tanh.
      const stretch = 1 / Math.tanh(Math.min(k * this.sea.depth, 20));
      out.compression += b * stretch * stretch;
      out.peaking += (b * stretch) / k;
      out.along += 0.5 * b * (1 + a);
      out.across += 0.5 * b * (1 - a);
    }
    return out;
  }

  /**
   * Table for the GPU bake: for `count` wavenumbers spaced evenly in ln k, pairs of
   * ln(S(k) / k), the spectral density per unit of wavenumber area before spreading,
   * and the spreading exponent.
   */
  table(k0: number, k1: number, count: number): Float32Array<ArrayBuffer> {
    const out = new Float32Array(count * 2);
    const step = Math.log(k1 / k0) / (count - 1);
    for (let i = 0; i < count; i++) {
      const k = k0 * Math.exp(i * step);
      out[i * 2] = Math.log(Math.max(this.curvature(k), 1e-30)) - 4 * Math.log(k);
      out[i * 2 + 1] = this.spreading(k);
    }
    return out;
  }
}
