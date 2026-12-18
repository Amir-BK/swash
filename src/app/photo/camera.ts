/**
 * A camera as numbers: the stops of its dials, the angle of view of a lens on a full frame sensor,
 * exposure from aperture, shutter and sensitivity, and white balance in kelvin. The thin lens blur
 * itself lives with the post, see blurAtInfinity in src/render/post/Focus.ts. Sources in docs/notes/photo.md.
 */

/** Width of a full frame sensor, 36 x 24 mm, in millimetres. */
export const SENSOR_MM = 36;
/** Light of the scene in cd/m² per unit: 1 unit = 10 klx, radiance alike, see src/render/sky/sky.ts. */
export const LUMINANCE_UNIT = 1e4;

export const FOCAL = { min: 14, max: 200 };
/** Stops of the zoom ring, the wheel turns continuously between them. */
export const FOCALS = [14, 16, 18, 20, 24, 28, 35, 40, 50, 60, 70, 85, 100, 120, 135, 150, 180, 200];
/** Focus distances in metres; the last one stands for infinity. Lenses from 50 mm stop further out, see nearestFocus in src/render/post/Focus.ts. */
export const FOCUS = { min: 0.1, infinity: 1000 };
export const DISTANCES = [0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.7, 0.85, 1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 7, 10, 15, 20, 30, 50, 100, 1000];
/** Third stops, as camera dials click. */
export const APERTURES = [1.4, 1.6, 1.8, 2, 2.2, 2.5, 2.8, 3.2, 3.5, 4, 4.5, 5, 5.6, 6.3, 7.1, 8, 9, 10, 11, 13, 14, 16, 18, 20, 22];
export const SHUTTERS = [
  1 / 8000, 1 / 6400, 1 / 5000, 1 / 4000, 1 / 3200, 1 / 2500, 1 / 2000, 1 / 1600, 1 / 1250, 1 / 1000, 1 / 800, 1 / 640, 1 / 500, 1 / 400,
  1 / 320, 1 / 250, 1 / 200, 1 / 160, 1 / 125, 1 / 100, 1 / 80, 1 / 60, 1 / 50, 1 / 40, 1 / 30, 1 / 25, 1 / 20, 1 / 15, 1 / 13, 1 / 10,
  1 / 8, 1 / 6, 1 / 5, 1 / 4, 0.3, 0.4, 0.5, 0.6, 0.8, 1,
];
export const ISOS = [50, 64, 80, 100, 125, 160, 200, 250, 320, 400, 500, 640, 800, 1000, 1250, 1600, 2000, 2500, 3200, 4000, 5000, 6400, 8000, 10000, 12800];
export const COMPENSATIONS = Array.from({ length: 19 }, (_, i) => Math.round((i - 9) * 100 / 3) / 100);
export const KELVIN = { min: 2500, max: 10000, step: 100, daylight: 5600 };
export const KELVINS = Array.from({ length: (KELVIN.max - KELVIN.min) / KELVIN.step + 1 }, (_, i) => KELVIN.min + i * KELVIN.step);

export type AspectId = '3:2' | '4:3' | '16:9' | '1:1' | '2.39:1';
export const ASPECTS: Record<AspectId, number> = { '3:2': 1.5, '4:3': 4 / 3, '16:9': 16 / 9, '1:1': 1, '2.39:1': 2.39 };

/** The settings of the camera, as the dials and the folded details show them. */
export interface PhotoState {
  /** Millimetres. */
  focal: number;
  /** Metres to the plane in focus. */
  focus: number;
  /** f-number. */
  aperture: number;
  /** Seconds. */
  shutter: number;
  iso: number;
  /** The camera picks the sensitivity from its meter; `compensation` shifts what it aims for. */
  autoIso: boolean;
  /** Stops. */
  compensation: number;
  kelvin: number;
  aspect: AspectId;
  grid: boolean;
  /** 0..1 each. */
  vignette: number;
  aberration: number;
  grain: number;
  /** Size of the saved picture against the frame on the screen. */
  size: number;
  /** Long exposures leave trails in the live picture while time runs. */
  preview: boolean;
}
export type PhotoKey = keyof PhotoState;

export const DEFAULTS: PhotoState = {
  focal: 35, focus: 4, aperture: 2.8, shutter: 1 / 250, iso: 100, autoIso: true, compensation: 0, kelvin: KELVIN.daylight,
  aspect: '3:2', grid: false, vignette: 0.35, aberration: 0.25, grain: 0, size: 2, preview: true,
};

export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** Index of the stop nearest to `value`, on a log scale or a linear one. */
export function nearest(stops: readonly number[], value: number, log = true): number {
  const d = (a: number): number => Math.abs(log ? Math.log(a / value) : a - value);
  let best = 0;
  for (let i = 1; i < stops.length; i++) if (d(stops[i]) < d(stops[best])) best = i;
  return best;
}

/** Moves `steps` stops from `value` along a scale; a value between two stops goes to the next one first. */
export function stepAlong(stops: readonly number[], value: number, steps: number, log = true): number {
  const d = (a: number, b: number): number => (log ? Math.log(a / b) : a - b);
  let i = nearest(stops, value, log);
  if (steps > 0 && d(stops[i], value) > 1e-3) steps--;
  if (steps < 0 && d(stops[i], value) < -1e-3) steps++;
  i = clamp(i + steps, 0, stops.length - 1);
  return stops[i];
}

// ---------------------------------------------------------------------------------- angle of view

/** Tangent of half the horizontal angle of view: the 36 mm width of the sensor decides it. */
export const tanHalf = (focal: number): number => SENSOR_MM / 2 / focal;

/** Normalized rectangle of the frame inside a canvas of aspect `canvas`: x, y, width, height. */
export function frameRect(frame: number, canvas: number): [number, number, number, number] {
  if (frame >= canvas) {
    const h = canvas / frame;
    return [0, (1 - h) / 2, 1, h];
  }
  const w = frame / canvas;
  return [(1 - w) / 2, 0, w, 1];
}

/** Vertical field of view in degrees of a canvas of aspect `canvas` whose frame of aspect `frame` sees through a `focal` lens. */
export function canvasFov(focal: number, frame: number, canvas: number): number {
  // The frame fills the canvas in one direction: its width when it is the wider one, its height otherwise.
  return (2 * Math.atan(tanHalf(focal) / Math.min(frame, canvas)) * 180) / Math.PI;
}

/** The focal length that shows what a canvas shows with this vertical field of view. */
export function focalFor(fov: number, frame: number, canvas: number): number {
  return SENSOR_MM / 2 / (Math.tan((fov * Math.PI) / 360) * Math.min(frame, canvas));
}

// ---------------------------------------------------------------------------------- exposure

/** Exposure value at ISO 100: log2(N²/t) - log2(S/100). */
export const ev100 = (aperture: number, shutter: number, iso: number): number => Math.log2((aperture * aperture) / shutter) - Math.log2(iso / 100);

/** The factor on scene light: 1/(1.2 · 2^EV100) per cd/m² (saturation based speed, Lagarde and de Rousiers 2014). */
export const exposure = (ev: number): number => LUMINANCE_UNIT / (1.2 * 2 ** ev);

/** Sub-frames of a picture: enough for smooth edges and bokeh, and one per 1/120 s for long exposures. */
export const subframes = (shutter: number): number => Math.round(clamp(16 + shutter * 112, 16, 128));

// ---------------------------------------------------------------------------------- white balance

/** Chromaticity of a black body, the cubic spline fit of Kim et al. (2002), 1667 to 25000 K. */
export function planckian(kelvin: number): [number, number] {
  const t = clamp(kelvin, 1667, 25000);
  const t1 = 1e3 / t, t2 = t1 * t1, t3 = t2 * t1;
  const x = t <= 4000
    ? -0.2661239 * t3 - 0.2343589 * t2 + 0.8776956 * t1 + 0.179910
    : -3.0258469 * t3 + 2.1070379 * t2 + 0.2226347 * t1 + 0.240390;
  const x2 = x * x, x3 = x2 * x;
  const y = t <= 2222
    ? -1.1063814 * x3 - 1.34811020 * x2 + 2.18555832 * x - 0.20219683
    : t <= 4000
      ? -0.9549476 * x3 - 1.37418593 * x2 + 2.09137015 * x - 0.16748867
      : 3.0817580 * x3 - 5.87338670 * x2 + 3.75112997 * x - 0.37001483;
  return [x, y];
}

type M3 = number[]; // row major
const mul = (a: M3, b: M3): M3 => [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c]));
const apply = (m: M3, v: number[]): number[] => [0, 1, 2].map((r) => m[r * 3] * v[0] + m[r * 3 + 1] * v[1] + m[r * 3 + 2] * v[2]);
function invert(m: M3): M3 {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d].map((v) => v / det);
}
/** Linear sRGB (D65) to CIE XYZ. */
const RGB_XYZ: M3 = [0.4124564, 0.3575761, 0.1804375, 0.2126729, 0.7151522, 0.0721750, 0.0193339, 0.1191920, 0.9503041];
const XYZ_RGB = invert(RGB_XYZ);
/** Bradford cone response (Lam 1985). */
const BRADFORD: M3 = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];
const BRADFORD_INV = invert(BRADFORD);
const whiteXyz = (kelvin: number): number[] => { const [x, y] = planckian(kelvin); return [x / y, 1, (1 - x - y) / y]; };

/**
 * White balance as a camera sets it: light of `kelvin` becomes neutral. The picture of the app is that of a
 * daylight balanced camera (DAYLIGHT_BALANCE in src/render/sky/constants.ts), so the adaptation runs from the
 * white of `kelvin` to that of daylight: 5600 K changes nothing, a lower setting turns the picture bluer as in
 * a camera. Von Kries scaling in Bradford cone space, in linear light. Returns the 3 x 3 matrix on linear
 * sRGB, column by column, as WGSL's mat3x3f takes it.
 */
export function whiteBalance(kelvin: number, daylight = KELVIN.daylight): number[] {
  const from = apply(BRADFORD, whiteXyz(kelvin));
  const to = apply(BRADFORD, whiteXyz(daylight));
  const scale: M3 = [to[0] / from[0], 0, 0, 0, to[1] / from[1], 0, 0, 0, to[2] / from[2]];
  const m = mul(XYZ_RGB, mul(BRADFORD_INV, mul(scale, mul(BRADFORD, RGB_XYZ))));
  // Grey stays as bright as it was: the balance changes the colour, the exposure the brightness.
  const grey = apply(m, [1, 1, 1]);
  const k = 1 / (0.2126 * grey[0] + 0.7152 * grey[1] + 0.0722 * grey[2]);
  return [0, 1, 2].flatMap((c) => [m[c] * k, m[3 + c] * k, m[6 + c] * k]);
}
