/**
 * Sky, sun, moon and ambient light of the scene.
 *
 *   const sky = new Sky(device);
 *   sky.update({ sunElevation, sunAzimuth, haze, clouds, time });   // per frame, cheap when nothing moved
 *   sky.encode(encoder, profiler);                                  // per frame, empty when nothing moved
 *
 * The CPU evaluates the same atmosphere as the GPU tables, so `sun`, `key` and `ambient` are valid
 * as soon as update() returns. Light is scene linear RGB, 1 unit = 10 klx.
 */
import type { Profiler } from '../../gpu/profiler.ts';
import { AtmosphereModel, projectDome, projectGround, projectSky, seaLevelColumns } from './atmosphere.ts';
import {
  DAYLIGHT_BALANCE, MOON_ILLUMINANCE, SUN_RADIUS, airCoefficients, luminance, solarToRgb,
  type Vec3Tuple, type Vec4Tuple,
} from './constants.ts';
import { DATA_WIDTH, SkyTables } from './tables.ts';

export type { Vec3Tuple } from './constants.ts';

export interface SkyParams {
  /** Radians above the horizon; -6 degrees is deep twilight. */
  sunElevation: number;
  /** Radians in the xz plane, 0 = +X, PI / 2 = +Z. */
  sunAzimuth: number;
  moonElevation: number;
  moonAzimuth: number;
  /** 0 = pure air, 0.2 = the default, very clean air, 0.35 = clean sea air, 0.46 = average clear day, 0.7 = hazy, 1 = dense. */
  haze: number;
  /** Ozone column, 1 = 300 Dobson units. More makes twilight bluer and zenith deeper. */
  ozone: number;
  /** Cover of thin high cirrus, 0..1. */
  clouds: number;
  /** Cover of low fair-weather cumulus, 0..1, as a warm island raises them by day. */
  cumulus: number;
  /** Cloud drift in m/s along x and z. */
  cloudWind: readonly [number, number];
  /** Moonlight as a multiple of the physical 0.25 lux, so nights stay readable. */
  moonlight: number;
  /** Star brightness relative to nature. */
  stars: number;
  /** Diffuse reflectance of the beach; tints the light from below. */
  groundAlbedo: Readonly<Vec3Tuple>;
  /** Gains for red, green and blue. */
  whiteBalance: Readonly<Vec3Tuple>;
  /** Seconds. Moves clouds and lets stars twinkle, changes nothing else. */
  time: number;
}

const RAD = Math.PI / 180;

/** The default light: low sun ahead and to the left, very clean air. */
export const DEFAULT_SKY: Readonly<SkyParams> = {
  sunElevation: 10.3 * RAD,
  sunAzimuth: 232 * RAD,
  moonElevation: -30 * RAD,
  moonAzimuth: 300 * RAD,
  haze: 0.2,
  ozone: 1,
  clouds: 0,
  cumulus: 0,
  cloudWind: [17, 6],
  moonlight: 20,
  stars: 10,
  groundAlbedo: [0.21, 0.18, 0.145],
  whiteBalance: DAYLIGHT_BALANCE,
  time: 0,
};

export interface SkyLight {
  /** Unit vector towards the light. */
  direction: Vec3Tuple;
  /** Illuminance at the ground on a surface facing the light. Fades to zero while the disc sets. */
  illuminance: Vec3Tuple;
}

export interface SkyAmbient {
  /** Radiance coefficients, 9 rgb triples in the order and scale of THREE.SphericalHarmonics3 (LightProbe). */
  readonly sh: Float32Array;
  /**
   * The same light convolved with the cosine lobe, as polynomial in the normal n: irradiance =
   * c0 + c1 n.y + c2 n.z + c3 n.x + c4 n.x n.y + c5 n.y n.z + c6 (3 n.z^2 - 1) + c7 n.x n.z + c8 (n.x^2 - n.y^2).
   * Layout array<vec4f, 9>, the content of `buffer`.
   */
  readonly irradiance: Float32Array<ArrayBuffer>;
  /** Uniform and storage buffer with `irradiance`. */
  readonly buffer: GPUBuffer;
  /** Irradiance of the sky alone on level ground, without sun and moon. */
  horizontal: Vec3Tuple;
}

/** Slots of the data texture, see SKY_SLOT_* in sky.wgsl. */
const SLOT = {
  sunDirection: 0, sunIlluminance: 1, moonDirection: 2, moonIlluminance: 3, spaceSun: 4, spaceMoon: 5, irradiance: 6, extinction: 15,
  ground: 16, cirrus: 17, cirrusLight: 18, cirrusAmbient: 19, cirrusDirection: 20, stars: 21, cumulusLight: 22, cumulus: 23, formations: 24,
  storm: 25, lightning: 26,
} as const;
const SLOTS = 27;
/** Kilometres per repeat and height of the middle of the layer, see SKY_CUMULUS_* in sky.wgsl. */
const CUMULUS_TILES = [26, 9.5];
const CUMULUS_HEIGHT = 1.4;
/** Kilometres per repeat, see SKY_CIRRUS_TILES in sky.wgsl. */
const CIRRUS_TILES = [78, 23];
const CIRRUS_HEIGHT = 9;
/** Frames between two refreshes of the reflection map while clouds drift. */
const CLOUD_INTERVAL = 6;
/** Rough levels filtered per frame while the sky keeps changing. */
const LEVELS_PER_FRAME = 2;

/** Star light and air glow: a bluish floor of about 0.4 lux, so a moonless night keeps its shapes. */
export const NIGHT_GLOW: Vec3Tuple = [0.8e-5, 1.12e-5, 1.95e-5];
/** Mean of the brighter horizon that view_main in luts.wgsl gives to the glow. */
const GLOW_HORIZON = 1.107;

/** Column densities for the transmittance row: entry i stands for elevation 90 deg * (i / 255)^2. */
let elevationColumns: Vec4Tuple[] | null = null;

const AIR_KEYS = new Set<keyof SkyParams>(['haze', 'ozone']);
const QUIET_KEYS = new Set<keyof SkyParams>(['time', 'cloudWind']);

const smoothstep = (a: number, b: number, x: number): number => {
  const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
};
const directionOf = (elevation: number, azimuth: number): Vec3Tuple => [Math.cos(elevation) * Math.cos(azimuth), Math.sin(elevation), Math.cos(elevation) * Math.sin(azimuth)];
const toRgb = (rows: readonly Vec4Tuple[], spectral: readonly number[]): Vec3Tuple =>
  rows.map((row) => Math.max(row[0] * spectral[0] + row[1] * spectral[1] + row[2] * spectral[2] + row[3] * spectral[3], 0)) as Vec3Tuple;
const scaled = (v: readonly number[], k: number): Vec3Tuple => [v[0] * k, v[1] * k, v[2] * k];
const isSame = (a: unknown, b: unknown): boolean => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]));

export class Sky {
  readonly sun: SkyLight = { direction: [0, 1, 0], illuminance: [0, 0, 0] };
  readonly moon: SkyLight = { direction: [0, -1, 0], illuminance: [0, 0, 0] };
  /**
   * The light that casts the shadows: the sun, after sunset the moon. The change happens while both
   * are lost in the glow of the sky, so it never shows.
   */
  readonly key: SkyLight = { direction: [0, 1, 0], illuminance: [0, 0, 0] };
  readonly ambient: SkyAmbient;
  /** Towards the light that the clouds are lit by: the sun until it is some three degrees down, then the moon. */
  cloudLight: Vec3Tuple = [0, 1, 0];
  /** Light lost per metre of sea air, for haze over distance: radiance * exp(-extinction * metres) + horizon * (1 - ...). */
  extinction: Vec3Tuple = [0, 0, 0];

  private readonly current: SkyParams;
  private readonly tables: SkyTables;
  private readonly model = new AtmosphereModel();
  private readonly data = new Float32Array(DATA_WIDTH * 4);
  private readonly shSum = new Float64Array(27);
  private airPending = false;
  private viewPending = false;
  private moonOn = false;
  private sharpPending = false;
  private readonly roughPending: number[] = [];
  /** True until the first encode, and again after a jump: refresh everything within one frame. */
  private atOnce = true;
  private framesSinceClouds = 0;
  /** Cloud formations stand in the sky (formations.ts): they take the place of the low cumulus. */
  private formed = false;
  /** Live storm state for the overcast ceiling and lightning cloud-belly glow. */
  private stormOvercast = 0;
  private stormRain = 0;
  private stormFlash = 0;
  private stormBolt: Vec3Tuple = [0, 0.3, -1];
  private reflectedOvercast = 0;
  private reflectedRain = 0;
  private stormTime = 0;

  constructor(private readonly device: GPUDevice, options: { params?: Partial<SkyParams>; reflectionSize?: 256 | 512 | 1024 } = {}) {
    this.tables = new SkyTables(device, options.reflectionSize ?? 512);
    this.ambient = {
      sh: new Float32Array(27),
      irradiance: new Float32Array(36),
      buffer: device.createBuffer({ label: 'sky.ambient', size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }),
      horizontal: [0, 0, 0],
    };
    this.current = { ...DEFAULT_SKY, ...options.params };
    this.applyAir();
    this.applyLight();
  }

  get params(): Readonly<SkyParams> { return this.current; }

  /** Sky radiance as azimuth and elevation map, rgba16float 1024 x 256. No discs, stars or clouds. */
  get view(): GPUTexture { return this.tables.view; }
  /** Prefiltered radiance for reflections including clouds, octahedral rgba16float, one mip per roughness step. */
  get reflection(): GPUTexture { return this.tables.reflection; }
  /** Parameters and transmittance for the shader library, rgba32float 256 x 2. */
  get parameters(): GPUTexture { return this.tables.data; }
  /** Tiling cloud pattern, rgba8unorm 1024 x 1024 with mips. */
  get cirrus(): GPUTexture { return this.tables.cirrus; }
  /** Panorama of cloud formations, rgba8unorm 8192 x 2048; see sky_formations in sky.wgsl and formations.ts. */
  get formations(): GPUTexture { return this.tables.formations; }
  /** Linear, clamped. For view and reflection. */
  get sampler(): GPUSampler { return this.tables.sampler; }
  /** Linear, repeating. For cirrus. */
  get cirrusSampler(): GPUSampler { return this.tables.cirrusSampler; }

  /** Illuminance of level ground from sun, moon and sky as luminance, 1 = 10 klx. */
  get brightness(): number {
    const { sun, moon, ambient } = this;
    return luminance(ambient.horizontal) + luminance(sun.illuminance) * Math.max(sun.direction[1], 0) + luminance(moon.illuminance) * Math.max(moon.direction[1], 0);
  }

  /**
   * Exposure that suits the light under an AgX curve, 0.62 for the default light. It follows the
   * light only in part, so noon looks brighter than evening and night stays darker than day.
   */
  get exposure(): number {
    const ratio = 1.6 / Math.max(this.brightness, 1e-6);
    return 0.62 * ratio ** (ratio < 1 ? 0.6 : 0.8);
  }

  /**
   * Applies changed parameters. Returns true when the light changed, so callers know when to copy
   * `sun`, `key` and `ambient` into their own uniforms.
   */
  update(change: Partial<SkyParams>): boolean {
    let air = false;
    let light = false;
    let quiet = false;
    const previous = this.sun.direction;
    const before = this.brightness;
    for (const name of Object.keys(change) as (keyof SkyParams)[]) {
      const value = change[name];
      if (value === undefined || isSame(this.current[name], value)) continue;
      // Arrays are copied, so a caller may reuse and change its own.
      (this.current as unknown as Record<string, unknown>)[name] = Array.isArray(value) ? [...value] : value;
      if (QUIET_KEYS.has(name)) quiet = true;
      else if (AIR_KEYS.has(name)) air = true;
      else light = true;
    }
    if (air) this.applyAir();
    if (air || light) {
      this.applyLight();
      const d = this.sun.direction;
      const turned = 1 - (d[0] * previous[0] + d[1] * previous[1] + d[2] * previous[2]);
      const ratio = this.brightness / Math.max(before, 1e-9);
      // A jump, not a slow drift: no frame may mix the old and the new sky.
      if (turned > 1e-3 || ratio > 1.1 || ratio < 0.9) this.atOnce = true;
    } else if (quiet && (this.clouded || this.starlight > 0)) this.applyTime();
    return air || light;
  }

  /** Records the pending GPU work. Returns false when there was none. */
  encode(encoder: GPUCommandEncoder, profiler?: Profiler): boolean {
    const { tables, roughPending } = this;
    if (this.clouded || this.stormOvercast > 0.001) {
      tables.encodeCirrusPattern(encoder, profiler);
      if (this.clouded && ++this.framesSinceClouds >= CLOUD_INTERVAL && !roughPending.length) this.sharpPending = true;
    }
    if (!this.airPending && !this.viewPending && !this.sharpPending && !roughPending.length) return false;
    if (this.airPending) tables.encodeAir(encoder, profiler);
    if (this.viewPending) tables.encodeView(encoder, this.moonOn, profiler);
    this.airPending = this.viewPending = false;

    // A round of rough levels always finishes before the next one starts, otherwise a sky that
    // changes every frame would never reach the last level.
    const sharp = this.sharpPending && (this.atOnce || !roughPending.length);
    if (sharp) {
      this.sharpPending = false;
      this.framesSinceClouds = 0;
      roughPending.length = 0;
      for (let mip = 1; mip < tables.reflectionLevels; mip++) roughPending.push(mip);
    }
    const now = this.atOnce ? roughPending.splice(0) : sharp ? [] : roughPending.splice(0, LEVELS_PER_FRAME);
    tables.encodeReflection(encoder, sharp, now, profiler);
    this.atOnce = false;
    return true;
  }

  /** A new panorama is in `formations`: the shaders may read it, and the reflection map takes it up. */
  formationsChanged(): void {
    this.formed = true;
    this.slot(SLOT.formations, [1, 0, 0]);
    // The cover of the low cumulus, which the formations replace; its light stays, the formations use it.
    this.data[SLOT.cumulusLight * 4 + 3] = 0;
    this.applyTime();
    this.sharpPending = true;
  }

  /** Updates overcast storm deck, rain mist, and live lightning glow in the clouds. */
  setStorm(overcast: number, rain: number, flashGlow: number, boltDir: readonly [number, number, number]): void {
    const o = Math.min(1, Math.max(0, overcast));
    const r = Math.min(1, Math.max(0, rain));
    const f = Math.max(0, flashGlow);
    const t = this.current.time % 3600;
    const changed =
      Math.abs(o - this.stormOvercast) > 1e-4 ||
      Math.abs(r - this.stormRain) > 1e-4 ||
      Math.abs(f - this.stormFlash) > 1e-4 ||
      (o > 0.001 && Math.abs(t - this.stormTime) > 0.01) ||
      Math.abs(boltDir[0] - this.stormBolt[0]) > 1e-4 ||
      Math.abs(boltDir[1] - this.stormBolt[1]) > 1e-4 ||
      Math.abs(boltDir[2] - this.stormBolt[2]) > 1e-4;
    if (!changed) return;
    this.stormOvercast = o;
    this.stormRain = r;
    this.stormFlash = f;
    this.stormTime = t;
    this.stormBolt = [boltDir[0], boltDir[1], boltDir[2]];
    this.slot(SLOT.storm, [o, r, f], t);
    this.slot(SLOT.lightning, this.stormBolt, 1);
    this.device.queue.writeTexture({ texture: this.tables.data, origin: [SLOT.storm, 0] }, this.data.subarray(SLOT.storm * 4, SLOTS * 4), {}, [2, 1]);
    if (Math.abs(o - this.reflectedOvercast) > 0.025 || Math.abs(r - this.reflectedRain) > 0.025) {
      this.reflectedOvercast = o;
      this.reflectedRain = r;
      this.sharpPending = true;
    }
  }

  /** Whether any cloud drifts across the sky. */
  private get clouded(): boolean { return this.current.clouds > 0 || (this.current.cumulus > 0 && !this.formed); }

  /** Irradiance of sky and ground on a surface with the given normal, without sun and moon. */
  irradiance(x: number, y: number, z: number): Vec3Tuple {
    const c = this.ambient.irradiance;
    const weights = [1, y, z, x, x * y, y * z, 3 * z * z - 1, x * z, x * x - y * y];
    return [0, 1, 2].map((q) => Math.max(weights.reduce((sum, w, i) => sum + w * c[i * 4 + q], 0), 0)) as Vec3Tuple;
  }

  destroy(): void {
    this.tables.destroy();
    this.ambient.buffer.destroy();
  }

  private slot(index: number, rgb: ArrayLike<number>, w = 0): void {
    this.data.set(rgb, index * 4);
    this.data[index * 4 + 3] = w;
  }

  private applyAir(): void {
    const { model, current } = this;
    const air = airCoefficients(current.haze, current.ozone);
    model.setAir(air);
    this.tables.setAir(air);

    const rows = solarToRgb([1, 1, 1]);
    const full = toRgb(rows, [1, 1, 1, 1]);
    const row = new Float32Array(DATA_WIDTH * 4);
    elevationColumns ??= Array.from({ length: DATA_WIDTH }, (_, i) => seaLevelColumns(((i / (DATA_WIDTH - 1)) ** 2 * Math.PI) / 2));
    elevationColumns.forEach(([a, b, c, o], i) => {
      const t = toRgb(rows, air.rayleigh.map((ar, l) => Math.exp(-(ar * a + air.marine[l] * b + air.fine[l] * c + air.ozone[l] * o))));
      row.set([t[0] / full[0], t[1] / full[1], t[2] / full[2], 1], i * 4);
    });
    this.device.queue.writeTexture({ texture: this.tables.data, origin: [0, 1] }, row, {}, [DATA_WIDTH, 1]);

    // Extinction over the first kilometre at sea level, seen in daylight.
    const overKilometre = [0, 1, 2, 3].map((l) => Math.exp(-(air.rayleigh[l] + air.marine[l] + air.fine[l])));
    const through = toRgb(rows, overKilometre);
    this.extinction = through.map((t, q) => -Math.log(t / full[q]) / 1000) as Vec3Tuple;
    this.slot(SLOT.extinction, this.extinction);
    this.airPending = true;
  }

  private applyLight(): void {
    const { current: p, model, sun, moon, key, ambient, shSum } = this;
    const rows = solarToRgb(p.whiteBalance);
    const space = toRgb(rows, [1, 1, 1, 1]);
    const night = 1 - smoothstep(-6 * RAD, 0, p.sunElevation);

    sun.direction = directionOf(p.sunElevation, p.sunAzimuth);
    sun.illuminance = toRgb(rows, model.transmittance(p.sunElevation, true));

    moon.direction = directionOf(p.moonElevation, p.moonAzimuth);
    const towardsSun = sun.direction[0] * moon.direction[0] + sun.direction[1] * moon.direction[1] + sun.direction[2] * moon.direction[2];
    const litShare = 0.5 - 0.5 * towardsSun;
    // Boosted moonlight fades in with the night. By day the moon is just a pale disc.
    const moonStrength = (MOON_ILLUMINANCE / luminance(space)) * (0.35 + 0.65 * litShare) * (1 + (p.moonlight - 1) * night);
    const moonRows = rows.map((row) => row.map((v) => v * moonStrength)) as [Vec4Tuple, Vec4Tuple, Vec4Tuple];
    moon.illuminance = toRgb(moonRows, model.transmittance(p.moonElevation, true));
    this.moonOn = p.sunElevation < -0.5 * RAD && p.moonElevation > -6 * RAD;

    const main = luminance(sun.illuminance) >= luminance(moon.illuminance) && p.sunElevation > -2 * RAD ? sun : moon;
    key.direction = main.direction;
    key.illuminance = main.illuminance;

    shSum.fill(0);
    const sky = projectSky(model, p.sunAzimuth, p.sunElevation, rows, shSum);
    if (this.moonOn) projectSky(model, p.moonAzimuth, p.moonElevation, moonRows, shSum).forEach((v, q) => { sky[q] += v; });
    const glow = scaled(NIGHT_GLOW, GLOW_HORIZON);
    projectDome(glow, shSum);
    for (let q = 0; q < 3; q++) sky[q] += glow[q] * Math.PI;
    ambient.horizontal = sky;

    const ground = [0, 1, 2].map((q) =>
      (p.groundAlbedo[q] / Math.PI) * (sky[q] + sun.illuminance[q] * Math.max(sun.direction[1], 0) + moon.illuminance[q] * Math.max(moon.direction[1], 0))) as Vec3Tuple;
    projectGround(ground, shSum);
    ambient.sh.set(shSum);
    this.convolve();

    this.slot(SLOT.sunDirection, sun.direction, SUN_RADIUS);
    this.slot(SLOT.sunIlluminance, sun.illuminance, luminance(sun.illuminance));
    this.slot(SLOT.moonDirection, moon.direction, SUN_RADIUS);
    this.slot(SLOT.moonIlluminance, moon.illuminance, luminance(moon.illuminance));
    this.slot(SLOT.spaceSun, space);
    this.slot(SLOT.spaceMoon, scaled(space, MOON_ILLUMINANCE / luminance(space)), p.moonElevation > -1 * RAD ? 1 : 0);
    for (let i = 0; i < 9; i++) this.slot(SLOT.irradiance + i, ambient.irradiance.subarray(i * 4, i * 4 + 3));
    this.slot(SLOT.ground, ground, 0.5);

    // The sun lights the clouds from below the horizon until it is about three degrees down.
    const sunAbove = toRgb(rows, model.lightAtHeight(CIRRUS_HEIGHT, p.sunElevation));
    const moonAbove = this.moonOn ? toRgb(moonRows, model.lightAtHeight(CIRRUS_HEIGHT, p.moonElevation)) : ([0, 0, 0] as Vec3Tuple);
    const bySun = luminance(sunAbove) >= luminance(moonAbove);
    this.slot(SLOT.cirrusLight, bySun ? sunAbove : moonAbove, p.clouds);
    this.slot(SLOT.cirrusAmbient, sky.map((v, q) => (0.5 * v) / Math.PI + 0.3 * ground[q]));
    this.cloudLight = bySun ? sun.direction : moon.direction;
    this.slot(SLOT.cirrusDirection, this.cloudLight);
    // The low cumulus by the same light, as it reaches down to them: redder at sunset.
    const lowSun = toRgb(rows, model.lightAtHeight(CUMULUS_HEIGHT, p.sunElevation));
    const lowMoon = this.moonOn ? toRgb(moonRows, model.lightAtHeight(CUMULUS_HEIGHT, p.moonElevation)) : ([0, 0, 0] as Vec3Tuple);
    this.slot(SLOT.cumulusLight, bySun ? lowSun : lowMoon, this.formed ? 0 : p.cumulus);

    const light = (direction: Vec3Tuple, on: boolean, r: readonly Vec4Tuple[]) => ({ direction, on, rows: r });
    this.tables.setLights(light(sun.direction, true, rows), light(moon.direction, this.moonOn, moonRows), NIGHT_GLOW);
    this.applyTime();
    this.viewPending = this.sharpPending = true;
  }

  private applyTime(): void {
    const { time, cloudWind } = this.current;
    const km = time / 1000;
    // Each pattern wraps on its own, so the numbers stay small and precise.
    const drift = (x: number, z: number, tile: number): number[] => [x, z].map((v) => { const t = (-v * km) / tile; return t - Math.floor(t); });
    const [x, z] = cloudWind;
    const large = drift(x, z, CIRRUS_TILES[0]);
    // The small pattern is turned by the same angle as in sky_cirrus. It drifts a little slower, so the shapes evolve.
    const small = drift((x * 0.94 + z * 0.34) * 0.85, (z * 0.94 - x * 0.34) * 0.85, CIRRUS_TILES[1]);
    this.slot(SLOT.cirrus, [...large, small[0]], small[1]);
    // Cumulus drift with the wind at their height, slower than the cirrus; the small pattern turned as in sky.wgsl.
    const cl = drift(x * 0.45, z * 0.45, CUMULUS_TILES[0]);
    const cs = drift((x * 0.8 - z * 0.6) * 0.4, (z * 0.8 + x * 0.6) * 0.4, CUMULUS_TILES[1]);
    this.slot(SLOT.cumulus, [...cl, cs[0]], cs[1]);
    this.slot(SLOT.stars, [this.starlight, time % 3600, 0]);
    this.device.queue.writeTexture({ texture: this.tables.data }, this.data, {}, [SLOTS, 1]);
  }

  /** Star brightness, fading in from sunset to the end of civil twilight. */
  private get starlight(): number { return this.current.stars * (1 - smoothstep(-7 * RAD, -1.5 * RAD, this.current.sunElevation)); }

  /** Radiance coefficients times the bands of the cosine lobe and the constants of the basis. */
  private convolve(): void {
    const { sh, irradiance, buffer } = this.ambient;
    const a1 = (2 * Math.PI) / 3;
    const a2 = Math.PI / 4;
    const bands = [Math.PI * 0.282095, a1 * 0.488603, a1 * 0.488603, a1 * 0.488603, a2 * 1.092548, a2 * 1.092548, a2 * 0.315392, a2 * 1.092548, a2 * 0.546274];
    for (let i = 0; i < 9; i++) for (let q = 0; q < 3; q++) irradiance[i * 4 + q] = sh[i * 3 + q] * bands[i];
    this.device.queue.writeBuffer(buffer, 0, irradiance);
  }
}
