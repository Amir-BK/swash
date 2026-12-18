/**
 * Physical constants of the atmosphere, shared by the CPU model and the GPU look-up tables.
 *
 * Light transport runs on four wavelengths instead of RGB. The quadruple and its conversion
 * matrix were fitted against a 48 wavelength reference over sun elevations from 90 to -6
 * degrees: the RGB error stays near 0.5 % rms, which plain RGB coefficients cannot reach at
 * sunset and in twilight.
 *
 * Lengths inside this module are kilometres.
 */
export type Vec3Tuple = [number, number, number];
export type Vec4Tuple = [number, number, number, number];

export const GROUND_RADIUS = 6371;
export const ATMOSPHERE_HEIGHT = 100;
/** Eye height used for all tables. The walkable world is too small for altitude to matter. */
export const EYE_HEIGHT = 0.002;

export const WAVELENGTHS: Vec4Tuple = [440, 520, 570, 630];
/** Extraterrestrial solar irradiance in W m^-2 nm^-1 (ASTM G173, 10 nm bins). */
export const SOLAR_IRRADIANCE: Vec4Tuple = [1.91198, 1.8685, 1.8345, 1.64654];
/** Spectral radiance (W m^-2 nm^-1 sr^-1) to linear sRGB in units of 10 klx sr^-1, one row per channel. */
export const SPECTRAL_TO_RGB: [Vec4Tuple, Vec4Tuple, Vec4Tuple] = [
  [0.405658, -4.019759, 5.400696, 6.859086],
  [-0.504768, 4.64879, 3.068856, -0.240102],
  [5.872297, 2.476005, -1.87232, 0.109835],
];

/** Vertical optical depth of clean air at sea level pressure (Hansen and Travis 1974). */
export const RAYLEIGH_DEPTH: Vec4Tuple = [0.24276, 0.122303, 0.0840999, 0.0559897];
export const RAYLEIGH_DEPTH_550 = 0.0972;
export const RAYLEIGH_HEIGHT = 8.4;

/** Vertical optical depth of 300 Dobson units of ozone (Chappuis band, Gorshelev et al. 2014). */
export const OZONE_DEPTH: Vec4Tuple = [0.00127525, 0.0172425, 0.037661, 0.0259161];
/** Ozone sits in a tent profile: peak at 25 km, zero 15 km above and below, so its column equals 15 km. */
export const OZONE_CENTRE = 25;
export const OZONE_HALF_WIDTH = 15;

/**
 * Sea salt haze of the marine boundary layer. Phase function: three Henyey-Greenstein lobes
 * fitted to a Lorenz-Mie computation of the OPAC sea salt modes at 80 % humidity.
 */
export const MARINE = {
  height: 1.2,
  angstrom: -0.15,
  albedo: 0.999,
  lobes: { g: [0.824, 0.9607, -0.666] as Vec3Tuple, weight: [0.845, 0.1206, 0.0344] as Vec3Tuple },
};
/** Fine water soluble particles of the free troposphere. They redden the sun on hazy days. */
export const FINE = { height: 2, angstrom: 1.5, albedo: 0.96, g: 0.7 };

/** Diffuse reflectance of the surroundings (open sea) seen by the atmosphere from above. */
export const PLANET_ALBEDO = 0.1;

/** Mean angular radius of the solar disc in radians. The moon is drawn at the same size. */
export const SUN_RADIUS = 0.004654;

/**
 * Camera white balance. It makes extraterrestrial sunlight read as near neutral, the way a
 * daylight balanced camera does, fitted to the look of a clear sky over the sea.
 * Scaled so that the luminance of sunlight is unchanged.
 */
export const DAYLIGHT_BALANCE: Vec3Tuple = [0.8641, 1.0411, 1.0411];

/** Full moon at mean distance: 0.25 lux. Rendered brighter, see SkyParams.moonlight. */
export const MOON_ILLUMINANCE = 0.25e-4;

export const LUMINANCE: Vec3Tuple = [0.2126, 0.7152, 0.0722];

/** Optical depth of both aerosol modes at 550 nm for a total depth, denser haze carries more fine particles. */
export function splitAerosol(opticalDepth: number): { marine: number; fine: number } {
  const fine = (0.28 * opticalDepth * opticalDepth) / (opticalDepth + 0.03);
  return { marine: opticalDepth - fine, fine };
}

/** Haze slider to aerosol optical depth at 550 nm: 0.2 -> 0.008, 0.46 -> 0.1, 0.7 -> 0.34, 1 -> 1. */
export function hazeToOpticalDepth(haze: number): number {
  return Math.max(haze, 0) ** 3;
}

/** Sea level coefficients per kilometre at the four wavelengths. */
export interface AirCoefficients {
  rayleigh: Vec4Tuple;
  marine: Vec4Tuple;
  fine: Vec4Tuple;
  ozone: Vec4Tuple;
  opticalDepth: number;
}

export function airCoefficients(haze: number, ozone: number): AirCoefficients {
  const opticalDepth = hazeToOpticalDepth(haze);
  const { marine, fine } = splitAerosol(opticalDepth);
  const angstrom = (depth: number, height: number, exponent: number): Vec4Tuple =>
    WAVELENGTHS.map((l) => (depth / height) * (l / 550) ** -exponent) as Vec4Tuple;
  return {
    rayleigh: RAYLEIGH_DEPTH.map((t) => t / RAYLEIGH_HEIGHT) as Vec4Tuple,
    marine: angstrom(marine, MARINE.height, MARINE.angstrom),
    fine: angstrom(fine, FINE.height, FINE.angstrom),
    ozone: OZONE_DEPTH.map((t) => (t * ozone) / OZONE_HALF_WIDTH) as Vec4Tuple,
    opticalDepth,
  };
}

/** Rows that turn "radiance per unit solar irradiance" straight into white balanced RGB. */
export function solarToRgb(balance: ArrayLike<number>): [Vec4Tuple, Vec4Tuple, Vec4Tuple] {
  return SPECTRAL_TO_RGB.map((row, c) => row.map((m, l) => m * SOLAR_IRRADIANCE[l] * balance[c])) as [Vec4Tuple, Vec4Tuple, Vec4Tuple];
}

export function luminance(rgb: ArrayLike<number>): number {
  return rgb[0] * LUMINANCE[0] + rgb[1] * LUMINANCE[1] + rgb[2] * LUMINANCE[2];
}

/** Gauss-Legendre nodes and weights on [-1, 1]. */
export function gaussLegendre(n: number): { x: number[]; w: number[] } {
  const x: number[] = [];
  const w: number[] = [];
  for (let i = 0; i < n; i++) {
    let z = Math.cos((Math.PI * (i + 0.75)) / (n + 0.5));
    let derivative = 1;
    for (let k = 0; k < 50; k++) {
      let p0 = 1;
      let p1 = 0;
      for (let j = 0; j < n; j++) [p0, p1] = [((2 * j + 1) * z * p0 - j * p1) / (j + 1), p0];
      derivative = (n * (z * p0 - p1)) / (z * z - 1);
      const step = p0 / derivative;
      z -= step;
      if (Math.abs(step) < 1e-15) break;
    }
    x.push(z);
    w.push(2 / ((1 - z * z) * derivative * derivative));
  }
  return { x, w };
}
