/**
 * CPU twin of the GPU atmosphere (luts.wgsl): same constants, same equations, coarser quadrature.
 * It gives the scene its sun colour and ambient light in the very frame a parameter changes,
 * without waiting for a GPU readback. lab/sky checks both against each other.
 */
import {
  ATMOSPHERE_HEIGHT, EYE_HEIGHT, FINE, GROUND_RADIUS, MARINE, OZONE_CENTRE, OZONE_HALF_WIDTH, PLANET_ALBEDO, RAYLEIGH_HEIGHT, SUN_RADIUS,
  gaussLegendre, type AirCoefficients, type Vec3Tuple, type Vec4Tuple,
} from './constants.ts';

const RG = GROUND_RADIUS;
const HA = ATMOSPHERE_HEIGHT;
/** Distance from sea level to the top of the atmosphere along a horizontal ray. */
const HORIZON_DISTANCE = Math.sqrt(HA * (2 * RG + HA));

const COLUMN_W = 96;
const COLUMN_H = 32;
const BOUNCE_W = 25;
const BOUNCE_H = 8;

/** Gauss-Legendre rules on 0..1 for the elevation of the bounce rays. */
const unitNodes = (n: number): { x: number[]; w: number[] } => {
  const { x, w } = gaussLegendre(n);
  return { x: x.map((v) => (v + 1) / 2), w: w.map((v) => v / 2) };
};
const bounceNodes = { down: unitNodes(3), up: unitNodes(5) };

const heightAlong = (h0: number, r0: number, q: number, r: number): number => Math.max((h0 * (2 * RG + h0) + q) / (r + RG), 0);

/**
 * Column densities from a point to space, in kilometres of sea level air: (molecules, sea salt,
 * fine aerosol, ozone). They depend on geometry only, so one table serves every haze and ozone setting.
 */
function buildColumns(): Float32Array {
  const out = new Float32Array(COLUMN_W * COLUMN_H * 4);
  const steps = 64;
  for (let j = 0; j < COLUMN_H; j++) {
    const rho = (HORIZON_DISTANCE * j) / (COLUMN_H - 1);
    const r0 = Math.sqrt(rho * rho + RG * RG);
    const h0 = (rho * rho) / (r0 + RG);
    const dMin = HA - h0;
    const dMax = rho + HORIZON_DISTANCE;
    for (let i = 0; i < COLUMN_W; i++) {
      const d = dMin + ((dMax - dMin) * i) / (COLUMN_W - 1);
      const mu = d < 1e-6 ? 1 : Math.min(Math.max(((HA - h0) * (2 * RG + HA + h0) - d * d) / (2 * r0 * d), -1), 1);
      let a = 0;
      let b = 0;
      let c = 0;
      let o = 0;
      for (let k = 0; k < steps; k++) {
        const t = (k + 0.5) / steps;
        const x = d * t * t;
        const dx = (2 * d * t) / steps;
        const q = x * x + 2 * r0 * mu * x;
        const h = heightAlong(h0, r0, q, Math.sqrt(r0 * r0 + q));
        a += Math.exp(-h / RAYLEIGH_HEIGHT) * dx;
        b += Math.exp(-h / MARINE.height) * dx;
        c += Math.exp(-h / FINE.height) * dx;
        o += Math.max(0, 1 - Math.abs(h - OZONE_CENTRE) / OZONE_HALF_WIDTH) * dx;
      }
      out.set([a, b, c, o], (j * COLUMN_W + i) * 4);
    }
  }
  return out;
}

let sharedColumns: Float32Array | null = null;

/** Scattered light along one view ray per unit solar irradiance, split by phase function. */
export interface RayScattering {
  /** Single scattering by molecules, without its phase function. */
  rayleigh: Float64Array;
  /** Single scattering by sea salt, without its phase function. */
  marine: Float64Array;
  /** Single scattering by fine aerosol, without its phase function. */
  fine: Float64Array;
  /** All higher orders, isotropic. */
  bounced: Float64Array;
}

export class AtmosphereModel {
  private readonly columns = (sharedColumns ??= buildColumns());
  /** Transmittance to space for the current air, same layout as `columns`. */
  private readonly clear = new Float32Array(COLUMN_W * COLUMN_H * 4);
  /** Fourth roots: in twilight the values fall exponentially, which plain linear interpolation misses. */
  private readonly bounce = new Float32Array(BOUNCE_W * BOUNCE_H * 4);
  private air!: AirCoefficients;
  private readonly light = new Float64Array(4);
  private readonly mean = new Float64Array(4);
  readonly ray: RayScattering = {
    rayleigh: new Float64Array(4), marine: new Float64Array(4), fine: new Float64Array(4), bounced: new Float64Array(4),
  };

  setAir(air: AirCoefficients): void {
    this.air = air;
    const { columns, clear } = this;
    for (let i = 0; i < clear.length; i += 4) {
      for (let l = 0; l < 4; l++) {
        clear[i + l] = Math.exp(-(air.rayleigh[l] * columns[i] + air.marine[l] * columns[i + 1] + air.fine[l] * columns[i + 2] + air.ozone[l] * columns[i + 3]));
      }
    }
    this.buildBounce();
  }

  /** Transmittance from height h to space towards a direction with cosine mu, ignoring the planet. */
  private toSpace(h: number, mu: number, scale: number, out: Float64Array): void {
    const { clear } = this;
    const rho = Math.sqrt(h * (2 * RG + h));
    const r = RG + h;
    const d = -r * mu + Math.sqrt(Math.max(r * r * mu * mu + (HA - h) * (2 * RG + HA + h), 0));
    const dMin = HA - h;
    const x = Math.min(Math.max((d - dMin) / (rho + HORIZON_DISTANCE - dMin), 0), 1) * (COLUMN_W - 1);
    const y = Math.min(rho / HORIZON_DISTANCE, 1) * (COLUMN_H - 1);
    const i = Math.min(x | 0, COLUMN_W - 2);
    const j = Math.min(y | 0, COLUMN_H - 2);
    const fx = x - i;
    const fy = y - j;
    const a = (j * COLUMN_W + i) * 4;
    const b = a + COLUMN_W * 4;
    const w00 = scale * (1 - fx) * (1 - fy);
    const w10 = scale * fx * (1 - fy);
    const w01 = scale * (1 - fx) * fy;
    const w11 = scale * fx * fy;
    out[0] = clear[a] * w00 + clear[a + 4] * w10 + clear[b] * w01 + clear[b + 4] * w11;
    out[1] = clear[a + 1] * w00 + clear[a + 5] * w10 + clear[b + 1] * w01 + clear[b + 5] * w11;
    out[2] = clear[a + 2] * w00 + clear[a + 6] * w10 + clear[b + 2] * w01 + clear[b + 6] * w11;
    out[3] = clear[a + 3] * w00 + clear[a + 7] * w10 + clear[b + 3] * w01 + clear[b + 7] * w11;
  }

  /** As above, times the part of the solar disc that clears the planet's edge. */
  private lightAt(h: number, mu: number, out: Float64Array): number {
    const r = RG + h;
    const sinHorizon = RG / r;
    const cosHorizon = -Math.sqrt(h * (2 * RG + h)) / r;
    const t = Math.min(Math.max((mu - cosHorizon) / (2 * sinHorizon * SUN_RADIUS) + 0.5, 0), 1);
    const visible = t * t * (3 - 2 * t);
    if (visible <= 0) {
      out.fill(0);
      return 0;
    }
    this.toSpace(h, mu, visible, out);
    return visible;
  }

  private bouncedAt(h: number, mu: number, out: Float64Array): void {
    const { bounce } = this;
    const m = Math.min(Math.max(mu, -1), 1);
    const x = (0.5 + 0.5 * Math.sign(m) * Math.sqrt(Math.abs(m))) * (BOUNCE_W - 1);
    const y = Math.sqrt(Math.min(Math.max(h / HA, 0), 1)) * (BOUNCE_H - 1);
    const i = Math.min(x | 0, BOUNCE_W - 2);
    const j = Math.min(y | 0, BOUNCE_H - 2);
    const fx = x - i;
    const fy = y - j;
    const a = (j * BOUNCE_W + i) * 4;
    const b = a + BOUNCE_W * 4;
    for (let l = 0; l < 4; l++) {
      const root = (bounce[a + l] * (1 - fx) + bounce[a + 4 + l] * fx) * (1 - fy) + (bounce[b + l] * (1 - fx) + bounce[b + 4 + l] * fx) * fy;
      const square = root * root;
      out[l] = square * square;
    }
  }

  /** Mean radiance of all scattering orders above the first (Hillaire 2020), by height and sun angle. */
  private buildBounce(): void {
    const { air, bounce, light } = this;
    const { down, up } = bounceNodes;
    const azimuths = 3;
    const steps = 12;
    const fineScatter = air.fine.map((v) => v * FINE.albedo);
    const marineScatter = air.marine.map((v) => v * MARINE.albedo);
    const second = new Float64Array(BOUNCE_W * 4);
    const gain = new Float64Array(4);
    const tau = new Float64Array(4);
    const weight = new Float64Array(4);
    for (let j = 0; j < BOUNCE_H; j++) {
      const h0 = Math.min(Math.max((j / (BOUNCE_H - 1)) ** 2 * HA, EYE_HEIGHT), HA - 0.01);
      const r0 = RG + h0;
      second.fill(0);
      gain.fill(0);
      // Rays gather next to the horizon, where they cross the most air. Splitting the integral there
      // keeps the jump between ground and space out of both halves.
      const horizon = -Math.sqrt(h0 * (2 * RG + h0)) / r0;
      for (let n = 0; n < down.x.length + up.x.length; n++) {
        const below = n < down.x.length;
        const v = below ? down.x[n] : up.x[n - down.x.length];
        const span = below ? -1 - horizon : 1 - horizon;
        const c = horizon + span * v * v;
        const s = Math.sqrt(1 - c * c);
        const wn = (below ? down.w[n] : up.w[n - down.x.length]) * v * Math.abs(span);
        const toGround = r0 * r0 * c * c - h0 * (2 * RG + h0);
        const hitsGround = below && toGround >= 0;
        const d = hitsGround ? -r0 * c - Math.sqrt(toGround) : -r0 * c + Math.sqrt(r0 * r0 * c * c + (HA - h0) * (2 * RG + HA + h0));
        tau.fill(0);
        for (let k = 0; k <= steps; k++) {
          const atGround = k === steps;
          if (atGround && !hitsGround) break;
          const t = (k + 0.5) / steps;
          const x = atGround ? d : d * t * t;
          const dx = (2 * d * t) / steps;
          const q = x * x + 2 * r0 * c * x;
          const r = Math.sqrt(r0 * r0 + q);
          const h = atGround ? EYE_HEIGHT : heightAlong(h0, r0, q, r);
          if (atGround) {
            for (let l = 0; l < 4; l++) weight[l] = (wn / azimuths) * Math.exp(-tau[l]) * (PLANET_ALBEDO / Math.PI);
          } else {
            const dr = Math.exp(-h / RAYLEIGH_HEIGHT);
            const dm = Math.exp(-h / MARINE.height);
            const df = Math.exp(-h / FINE.height);
            const dO = Math.max(0, 1 - Math.abs(h - OZONE_CENTRE) / OZONE_HALF_WIDTH);
            for (let l = 0; l < 4; l++) {
              const extinction = air.rayleigh[l] * dr + air.marine[l] * dm + air.fine[l] * df + air.ozone[l] * dO;
              const scatter = air.rayleigh[l] * dr + marineScatter[l] * dm + fineScatter[l] * df;
              const through = Math.exp(-extinction * dx);
              const emitted = scatter * Math.exp(-tau[l]) * (extinction > 1e-12 ? (1 - through) / extinction : dx);
              tau[l] += extinction * dx;
              gain[l] += wn * emitted;
              weight[l] = (wn / azimuths) * emitted / (4 * Math.PI);
            }
          }
          for (let i = 0; i < BOUNCE_W; i++) {
            const u = (i / (BOUNCE_W - 1)) * 2 - 1;
            const cs = Math.sign(u) * u * u;
            const ss = Math.sqrt(Math.max(1 - cs * cs, 0));
            for (let m = 0; m < azimuths; m++) {
              const nu = c * cs + s * ss * Math.cos((Math.PI * (m + 0.5)) / azimuths);
              const mu = (r0 * cs + x * nu) / r;
              if (this.lightAt(h, mu, light) <= 0) continue;
              const lambert = atGround ? Math.max(mu, 0) : 1;
              for (let l = 0; l < 4; l++) second[i * 4 + l] += weight[l] * light[l] * lambert;
            }
          }
        }
      }
      for (let i = 0; i < BOUNCE_W; i++) for (let l = 0; l < 4; l++) bounce[(j * BOUNCE_W + i) * 4 + l] = Math.sqrt(Math.sqrt(second[i * 4 + l] / (1 - gain[l])));
    }
  }

  /** Scattering towards an eye at sea level. Result in `this.ray`. Angles in radians, azimuth relative to the light. */
  trace(elevation: number, azimuth: number, lightElevation: number, steps = 20): RayScattering {
    const { air, light, mean, ray } = this;
    const { rayleigh, marine, fine, bounced } = ray;
    rayleigh.fill(0);
    marine.fill(0);
    fine.fill(0);
    bounced.fill(0);
    const h0 = EYE_HEIGHT;
    const r0 = RG + h0;
    const c = Math.sin(elevation);
    const ls = Math.sin(lightElevation);
    const nu = c * ls + Math.cos(elevation) * Math.cos(lightElevation) * Math.cos(azimuth);
    const d = -r0 * c + Math.sqrt(r0 * r0 * c * c + (HA - h0) * (2 * RG + HA + h0));
    let t0 = 1;
    let t1 = 1;
    let t2 = 1;
    let t3 = 1;
    for (let k = 0; k < steps; k++) {
      const t = (k + 0.5) / steps;
      const x = d * t * t;
      const dx = (2 * d * t) / steps;
      const q = x * x + 2 * r0 * c * x;
      const r = Math.sqrt(r0 * r0 + q);
      const h = heightAlong(h0, r0, q, r);
      const mu = (r0 * ls + x * nu) / r;
      const dr = Math.exp(-h / RAYLEIGH_HEIGHT);
      const dm = Math.exp(-h / MARINE.height);
      const df = Math.exp(-h / FINE.height);
      const dO = Math.max(0, 1 - Math.abs(h - OZONE_CENTRE) / OZONE_HALF_WIDTH);
      this.lightAt(h, mu, light);
      this.bouncedAt(h, mu, mean);
      for (let l = 0; l < 4; l++) {
        const sr = air.rayleigh[l] * dr;
        const sm = air.marine[l] * dm * MARINE.albedo;
        const sf = air.fine[l] * df * FINE.albedo;
        const extinction = sr + air.marine[l] * dm + air.fine[l] * df + air.ozone[l] * dO;
        const through = Math.exp(-extinction * dx);
        const before = l === 0 ? t0 : l === 1 ? t1 : l === 2 ? t2 : t3;
        const path = before * (extinction > 1e-12 ? (1 - through) / extinction : dx);
        rayleigh[l] += sr * path * light[l];
        marine[l] += sm * path * light[l];
        fine[l] += sf * path * light[l];
        bounced[l] += (sr + sm + sf) * path * mean[l];
        if (l === 0) t0 *= through;
        else if (l === 1) t1 *= through;
        else if (l === 2) t2 *= through;
        else t3 *= through;
      }
    }
    return ray;
  }

  /** Share of the light that reaches a point at height `h` (km), including the setting of the solar disc. */
  lightAtHeight(h: number, elevation: number): Vec4Tuple {
    this.lightAt(h, Math.sin(elevation), this.light);
    return [...this.light] as Vec4Tuple;
  }

  /** Transmittance from sea level to space, integrated directly. `disc` includes the setting of the solar disc. */
  transmittance(elevation: number, disc: boolean): Vec4Tuple {
    const { air } = this;
    let visible = 1;
    if (disc) {
      const h0 = EYE_HEIGHT;
      const t = Math.min(Math.max((Math.sin(elevation) + Math.sqrt(h0 * (2 * RG + h0)) / (RG + h0)) / (2 * SUN_RADIUS) + 0.5, 0), 1);
      visible = t * t * (3 - 2 * t);
      if (visible <= 0) return [0, 0, 0, 0];
    }
    const [a, b, c, o] = seaLevelColumns(elevation);
    return air.rayleigh.map((ar, l) => visible * Math.exp(-(ar * a + air.marine[l] * b + air.fine[l] * c + air.ozone[l] * o))) as Vec4Tuple;
  }
}

/** Column densities from the eye to space, see buildColumns. Depends on geometry only. */
export function seaLevelColumns(elevation: number, steps = 96): Vec4Tuple {
  const h0 = EYE_HEIGHT;
  const r0 = RG + h0;
  const mu = Math.max(Math.sin(elevation), -Math.sqrt(h0 * (2 * RG + h0)) / r0);
  const d = -r0 * mu + Math.sqrt(r0 * r0 * mu * mu + (HA - h0) * (2 * RG + HA + h0));
  const sum: Vec4Tuple = [0, 0, 0, 0];
  for (let k = 0; k < steps; k++) {
    const t = (k + 0.5) / steps;
    const x = d * t * t;
    const dx = (2 * d * t) / steps;
    const q = x * x + 2 * r0 * mu * x;
    const h = heightAlong(h0, r0, q, Math.sqrt(r0 * r0 + q));
    sum[0] += Math.exp(-h / RAYLEIGH_HEIGHT) * dx;
    sum[1] += Math.exp(-h / MARINE.height) * dx;
    sum[2] += Math.exp(-h / FINE.height) * dx;
    sum[3] += Math.max(0, 1 - Math.abs(h - OZONE_CENTRE) / OZONE_HALF_WIDTH) * dx;
  }
  return sum;
}

const henyeyGreenstein = (c: number, g: number): number => (1 - g * g) / (4 * Math.PI * Math.max(1 + g * g - 2 * g * c, 1e-9) ** 1.5);
export const phaseRayleigh = (c: number): number => (3 / (16 * Math.PI)) * (1 + c * c);
export const phaseMarine = (c: number): number => MARINE.lobes.g.reduce((sum, g, i) => sum + MARINE.lobes.weight[i] * henyeyGreenstein(c, g), 0);
export const phaseFine = (c: number): number => henyeyGreenstein(c, FINE.g);

/** Real spherical harmonics up to band 2, in the order and normalisation of THREE.SphericalHarmonics3. */
export function shBasis(x: number, y: number, z: number, out: Float64Array): void {
  out[0] = 0.282095;
  out[1] = 0.488603 * y;
  out[2] = 0.488603 * z;
  out[3] = 0.488603 * x;
  out[4] = 1.092548 * x * y;
  out[5] = 1.092548 * y * z;
  out[6] = 0.315392 * (3 * z * z - 1);
  out[7] = 1.092548 * x * z;
  out[8] = 0.546274 * (x * x - y * y);
}

/** Quadrature over the visible hemisphere, see projectSky. */
const fewNodes = unitNodes(4);
const manyNodes = unitNodes(7);
const aroundLight = unitNodes(10);
const basis = new Float64Array(9);

/**
 * Adds the sky lit by one light source to radiance SH coefficients (9 rgb triples) and returns the
 * illuminance of a horizontal surface. `toRgb` already contains the strength of the light.
 */
export function projectSky(model: AtmosphereModel, azimuth: number, elevation: number, toRgb: readonly Vec4Tuple[], sh: Float64Array): Vec3Tuple {
  const horizontal: Vec3Tuple = [0, 0, 0];
  const lightSin = Math.sin(elevation);
  const lightCos = Math.cos(elevation);
  // Haze throws a narrow glow around the light. The elevation integral is split at the light, and
  // the nodes gather there, at the horizon and in the azimuth of the light.
  const split = elevation > 0.02 ? elevation : 0;
  const lower = split > 0.8 ? manyNodes : fewNodes;
  const upper = split > 0.8 ? fewNodes : manyNodes;
  const first = split > 0 ? 0 : lower.x.length;
  for (let i = first; i < lower.x.length + upper.x.length; i++) {
    const below = i < lower.x.length;
    const u = below ? lower.x[i] : upper.x[i - lower.x.length];
    const e = below ? split * u * u * (3 - 2 * u) : split + (Math.PI / 2 - split) * u * u;
    const slope = below ? split * 6 * u * (1 - u) : (Math.PI / 2 - split) * 2 * u;
    const sinE = Math.sin(e);
    const cosE = Math.cos(e);
    const we = (below ? lower.w[i] : upper.w[i - lower.x.length]) * slope * cosE;
    for (let k = 0; k < aroundLight.x.length; k++) {
      const v = aroundLight.x[k];
      const a = Math.PI * v * v;
      const solid = we * aroundLight.w[k] * 2 * Math.PI * v;
      const ray = model.trace(e, a, elevation);
      const c = sinE * lightSin + cosE * lightCos * Math.cos(a);
      const pr = phaseRayleigh(c);
      const pm = phaseMarine(c);
      const pf = phaseFine(c);
      const rgb: Vec3Tuple = [0, 0, 0];
      for (let l = 0; l < 4; l++) {
        const value = ray.rayleigh[l] * pr + ray.marine[l] * pm + ray.fine[l] * pf + ray.bounced[l];
        for (let q = 0; q < 3; q++) rgb[q] += value * toRgb[q][l];
      }
      for (let q = 0; q < 3; q++) horizontal[q] += 2 * solid * sinE * rgb[q];
      // The sky is mirror symmetric about the plane through the light.
      for (const side of [a, -a]) {
        shBasis(cosE * Math.cos(azimuth + side), sinE, cosE * Math.sin(azimuth + side), basis);
        for (let n = 0; n < 9; n++) for (let q = 0; q < 3; q++) sh[n * 3 + q] += rgb[q] * basis[n] * solid;
      }
    }
  }
  return horizontal;
}

/** Adds a uniform lower hemisphere (light returned by sand and sea). */
export function projectGround(radiance: ArrayLike<number>, sh: Float64Array): void {
  for (let q = 0; q < 3; q++) {
    sh[q] += radiance[q] * 0.282095 * 2 * Math.PI;
    sh[3 + q] -= radiance[q] * 0.488603 * Math.PI;
  }
}

/** Adds a uniform upper hemisphere (star light and air glow). */
export function projectDome(radiance: ArrayLike<number>, sh: Float64Array): void {
  for (let q = 0; q < 3; q++) {
    sh[q] += radiance[q] * 0.282095 * 2 * Math.PI;
    sh[3 + q] += radiance[q] * 0.488603 * Math.PI;
  }
}
