/**
 * Cloud formations around the place, drawn by Cloud Lab (public/cloudlab, WebGL 2, on a canvas of its own that is
 * never shown). Each formation is a volume some kilometres away; Cloud Lab draws them one after the other, far to
 * near, into a panorama that goes to the sky's `formations` texture, where sky_formations (sky.wgsl) reads it. The
 * panorama holds no colours, only how much of the main light and of the sky's light each cloud returns, so the
 * clouds take the colour of the hour from the sky itself. It is drawn again all the time, one formation per step:
 * the clouds drift with the sky's cloud wind, billow, and turn with the light.
 *
 *
 * What stands in the sky is a weather (WEATHERS below, the Weather setting): each is a recipe that a seeded
 * generator turns into formations with one cloud base, many far and few near, built up on one side of the sky and
 * open on the other. After each panorama Cloud Lab also draws where the formations shade the ground (`shade`),
 * which View hands to every material through Frame (frame_cloud).
 *
 * URL: formations=off|single (single takes cloud, seed, az, dist, lift, scale) or the name of a weather, which then holds
 * against the setting; samples=3 (per formation and round), pace=40 (milliseconds between two formations),
 * drift=0 (still clouds, drawn again only when the light moves), upload=pixels (read back and write, instead of
 * the copy from the canvas).
 */
import { CLOUD_SHADE } from '../Frame.ts';
import type { Sky } from './sky.ts';
import { FORMATIONS_SIZE } from './tables.ts';

/** A formation: `az` degrees from the bearing of the light at the start, then fixed in the world; `dist` km to its centre; `lift` km above the height it was made for. */
export interface Formation { cloud: string; seed: number; az: number; dist: number; lift?: number; density?: number; erosion?: number; /** Size against the family's own (a cumulus is 11 km wide). */ scale?: number }

interface Item { options: Record<string, unknown>; scale: number; camera: { position: number[]; yaw: number; pitch: number; fov: number } }
interface CloudRenderer {
  panoBegin(): void;
  panoAdd(item: Item, options: { samples: number; time: number }): void;
  panoPresent(): void;
  panoRead(): Uint8Array<ArrayBuffer>;
  panoShadow(sun: number[], cells: number, near: number, reach: number): Uint8Array;
  dispose(): void;
}
interface CloudLab {
  createCloudRenderer(canvas: HTMLCanvasElement): Promise<CloudRenderer>;
  clouds: Record<string, unknown>;
}

const RAD = Math.PI / 180;
/** Formations beyond this many km are lost in the haze; one that drifts out comes back in upwind. */
const REACH = 95;
/**
 * Multiples of the sky's cloud wind (18 m/s by default). At their true distances the formations would barely seem to
 * move at that speed, so they are driven harder: the high ones (cirrus, lenticular) at some 36 m/s, a jet stream,
 * the low ones at 14 m/s.
 */
const HIGH_WIND = 2;
const LOW_WIND = 0.8;
const HIGH = new Set(['cirrus', 'lenticular']);
/** Least milliseconds from the start of one panorama to the start of the next. */
const ROUND = 1000;
/** Formations per step of the very first panorama, so the sky fills quickly without holding a frame up. */
const FIRST = 6;
/** Share of the direct light that the thickest cloud takes away; the rest comes through and around it. */
const SHADE_DEPTH = 0.88;

/** Height of the cloud base in km: one condensation level for the heaps and towers, the others above it. */
const ALTITUDE: Record<string, number> = { cumulus: 1.2, cumulonimbus: 1.2, supercell: 1.1, mammatus: 2, lenticular: 3, cirrus: 8 };
/** Height of the base in a family's own model, km. */
const OWN_BASE: Record<string, number> = { cumulus: 0.2, cumulonimbus: 1.4, supercell: 1.2, mammatus: 0.4, lenticular: 0.5, cirrus: 1.5 };
/** The seeds of each family, a fixed pool because Cloud Lab keeps every form it has built (about a megabyte each). */
const SEEDS: Record<string, number[]> = {
  cumulus: [18, 7, 31, 12, 22, 9, 40, 3, 51, 64, 77, 85, 96, 104, 113, 127, 138, 149, 156, 163, 171, 188, 194, 203], cumulonimbus: [18, 4, 27], supercell: [5], mammatus: [3], lenticular: [2], cirrus: [11, 3, 8],
};

/** A group of formations of one family. Bearings are degrees from the light at the start; the weather's front lies at `front`. */
interface Group {
  cloud: string;
  count: number;
  /** Nearest and farthest centre, km. Spread evenly over the ground between, so the far ones are the many. */
  dist: [number, number];
  /** Smallest and largest size against the family's own. Cloud Lab's cumulus is a giant of 11 km: a fair-weather heap is a fifth of it. */
  scale: [number, number];
  /** Bearings: the middle and the half width of the sector. Default: all around, thinned out away from the front. */
  sector?: [number, number];
  density?: number;
  /** Raggedness, Cloud Lab's erosion: its default is 1.38. */
  erosion?: [number, number];
}
export interface Weather { label: string; front: number; groups: Group[] }
export interface WeatherProfile {
  /** Overcast cloud deck thickness 0..1. */
  overcast: number;
  /** Rain intensity 0..1. */
  rain: number;
  /** Average lightning strikes per second. */
  lightningRate: number;
  /** Extra gustiness 0..1 added to the wind. */
  gust: number;
  /** Minimum wind speed (m/s) during this weather so storms whip up the sea. */
  windFloor: number;
  /** Minimum significant swell height (m) during this weather. */
  swellFloor: number;
  /** Dynamic sea roughness factor 0..1 (choppiness, whitecaps, crossing swell, foam, spray). */
  sea: number;
}

export const WEATHER_PROFILES: Record<string, WeatherProfile> = {
  clear: { overcast: 0, rain: 0, lightningRate: 0, gust: 0, windFloor: 0, swellFloor: 0, sea: 0 },
  fair: { overcast: 0, rain: 0, lightningRate: 0, gust: 0, windFloor: 0, swellFloor: 0, sea: 0 },
  towers: { overcast: 0.08, rain: 0, lightningRate: 0, gust: 0.05, windFloor: 4.5, swellFloor: 0, sea: 0.12 },
  squall: { overcast: 0.62, rain: 0.48, lightningRate: 0.06, gust: 0.45, windFloor: 13.0, swellFloor: 0.72, sea: 0.58 },
  storm: { overcast: 0.95, rain: 0.95, lightningRate: 0.16, gust: 0.85, windFloor: 18.5, swellFloor: 0.92, sea: 1.0 },
};

export const WEATHERS: Record<string, Weather> = {
  clear: { label: 'Clear', front: 0, groups: [] },
  // Trade-wind cumulus: a field of small heaps to the horizon, a few that have grown, veils of cirrus far above.
  fair: { label: 'Fair', front: 20, groups: [
    { cloud: 'cumulus', count: 8, dist: [25, 88], scale: [0.35, 0.6] },
    { cloud: 'cumulus', count: 22, dist: [50, 95], scale: [0.2, 0.4], sector: [20, 130] },
    { cloud: 'cumulus', count: 30, dist: [9, 60], scale: [0.11, 0.26], erosion: [1.35, 1.8] },
    // The heaps overhead: these are the ones whose shadows cross the beach.
    { cloud: 'cumulus', count: 16, dist: [1.2, 9], scale: [0.09, 0.2], erosion: [1.4, 1.8] },
    { cloud: 'cirrus', count: 2, dist: [30, 60], scale: [1.4, 1.8], sector: [10, 60] },
  ] },
  // An evening of convection: towers stand along the horizon and spread their anvils, the heaps before them have grown.
  towers: { label: 'Towers', front: 15, groups: [
    { cloud: 'cumulonimbus', count: 5, dist: [68, 94], scale: [0.75, 1.1], sector: [15, 75] },
    { cloud: 'cumulus', count: 10, dist: [18, 85], scale: [0.4, 0.85], erosion: [1.2, 1.6] },
    { cloud: 'cumulus', count: 24, dist: [50, 95], scale: [0.25, 0.5], sector: [15, 120] },
    { cloud: 'cumulus', count: 24, dist: [9, 55], scale: [0.12, 0.28], erosion: [1.3, 1.7] },
    { cloud: 'cumulus', count: 9, dist: [1.5, 9], scale: [0.1, 0.22], erosion: [1.3, 1.7] },
    { cloud: 'cirrus', count: 3, dist: [30, 70], scale: [1.4, 2], sector: [15, 70] },
  ] },
  // A squall line comes in from the front: a storm cell close by, mammatus under its anvil, towers on its flanks,
  // ragged scud racing ahead of it.
  squall: { label: 'Squall', front: 35, groups: [
    { cloud: 'supercell', count: 1, dist: [30, 33], scale: [1.4, 1.5], sector: [35, 4], density: 1.25 },
    { cloud: 'cumulonimbus', count: 5, dist: [40, 85], scale: [0.9, 1.25], sector: [35, 70], density: 1.2 },
    { cloud: 'mammatus', count: 1, dist: [13, 15], scale: [1.1, 1.2], sector: [35, 10] },
    { cloud: 'cumulus', count: 12, dist: [15, 80], scale: [0.4, 0.9], erosion: [1.1, 1.4], density: 1.15 },
    { cloud: 'cumulus', count: 22, dist: [8, 45], scale: [0.11, 0.26], erosion: [1.6, 2], density: 1.2 },
    { cloud: 'cumulus', count: 14, dist: [1.2, 8], scale: [0.1, 0.24], erosion: [1.6, 2], density: 1.2 },
  ] },
  // A full thunderstorm right overhead and wrapping around the horizon: close supercell, ring of cumulonimbus,
  // heavy mammatus belly and dense dark scud rushing low.
  storm: { label: 'Storm', front: 30, groups: [
    { cloud: 'supercell', count: 1, dist: [16, 22], scale: [1.5, 1.7], sector: [30, 8], density: 1.35 },
    { cloud: 'cumulonimbus', count: 7, dist: [26, 72], scale: [1.0, 1.35], density: 1.3 },
    { cloud: 'mammatus', count: 2, dist: [4, 14], scale: [1.2, 1.4], sector: [30, 28], density: 1.25 },
    { cloud: 'cumulus', count: 18, dist: [10, 58], scale: [0.35, 0.85], erosion: [1.1, 1.5], density: 1.3 },
    { cloud: 'cumulus', count: 20, dist: [0.8, 12], scale: [0.14, 0.3], erosion: [1.5, 2], density: 1.3 },
  ] },
};

/** Small seeded generator of numbers 0..1 (mulberry32). */
function random(seed: number): () => number {
  let n = seed >>> 0;
  return () => {
    n = (n + 0x6d2b79f5) >>> 0;
    let v = Math.imul(n ^ (n >>> 15), 1 | n);
    v ^= v + Math.imul(v ^ (v >>> 7), 61 | v);
    return ((v ^ (v >>> 14)) >>> 0) / 4294967296;
  };
}

/** The formations of a weather. The same weather and seed give the same sky. */
export function forecast(weather: Weather, seed = 7): Formation[] {
  const rand = random(seed);
  const out: Formation[] = [];
  for (const g of weather.groups) {
    const seeds = SEEDS[g.cloud] ?? [1];
    for (let i = 0; i < g.count; i++) {
      // Even steps of bearing with some play, so the clouds neither line up nor bunch.
      const u = (i + 0.2 + 0.6 * rand()) / g.count;
      let az: number;
      if (g.sector) az = g.sector[0] + (2 * u - 1) * g.sector[1];
      else {
        // All around, two in three of them within a quarter turn of the front.
        const side = rand() < 0.67 ? 90 : 180;
        az = weather.front + (2 * u - 1) * side;
      }
      const dist = Math.sqrt(g.dist[0] ** 2 + (g.dist[1] ** 2 - g.dist[0] ** 2) * rand());
      const scale = g.scale[0] + (g.scale[1] - g.scale[0]) * rand() ** 1.5;
      // Far clouds sink behind the curve of the Earth, which Cloud Lab's flat world does not have.
      const lift = (ALTITUDE[g.cloud] ?? 1.2) - (OWN_BASE[g.cloud] ?? 0.3) * scale + 0.15 * (rand() - 0.5) - dist * dist / (2 * 6371);
      const f: Formation = { cloud: g.cloud, seed: seeds[Math.floor(rand() * seeds.length)], az, dist, lift, scale };
      if (g.density) f.density = g.density;
      if (g.erosion) f.erosion = g.erosion[0] + (g.erosion[1] - g.erosion[0]) * rand();
      out.push(f);
    }
  }
  return out;
}

interface Placed extends Formation { x: number; z: number }
interface Round { items: Item[]; next: number; time: number; light: number[]; started: number }

export class Formations {
  /** The formations to draw. After a change call `rearrange()`. */
  layout: Formation[] = [];
  /** What it is doing, for the console and for tests. */
  status = 'off';
  /** Panoramas finished so far. */
  rounds = 0;
  /** Share of the light of sun or moon that reaches the ground, eased towards the last map Cloud Lab drew; layout in CLOUD_SHADE. */
  readonly shade = new Float32Array(CLOUD_SHADE.cells ** 2).fill(1);
  /** True when `shade` changed and must be uploaded to Frame uniforms. */
  shadeDirty = true;
  /** False when every cell in `shade` is >= 0.999, letting shaders skip frame_cloud(). */
  shadeActive = false;
  /** The weather in the sky, a key of WEATHERS, or 'single' or 'off' from the URL. */
  weather = 'off';

  private readonly shadeGoal = new Float32Array(CLOUD_SHADE.cells ** 2).fill(1);
  private shadeTime = 0;
  /** A weather from the URL holds against the setting. */
  private readonly fixed: boolean = false;

  private renderer: CloudRenderer | null = null;
  private lab: CloudLab | null = null;
  private readonly canvas: HTMLCanvasElement | null = null;
  private readonly samples: number = 3;
  private readonly pace: number = 40;
  private readonly drifting: boolean = true;
  private copies = true;
  private placed: Placed[] | null = null;
  private round: Round | null = null;
  /** Direction of the light in the panorama the sky has now. */
  private drawn: number[] | null = null;
  private clock = 0;
  private last = 0;
  private busy = false;
  /** The layout changed since the last panorama began. */
  private fresh = true;
  private began = 0;

  constructor(private readonly device: GPUDevice, private readonly sky: Sky) {
    if (typeof document === 'undefined') return;
    const query = new URLSearchParams(location.search);
    const name = query.get('formations');
    if (name === 'off') { this.fixed = true; return; }
    this.fixed = name !== null;
    this.weather = name ?? 'towers';
    this.layout = name === 'single'
      ? [{ cloud: query.get('cloud') ?? 'cumulus', seed: Number(query.get('seed') ?? 18), az: Number(query.get('az') ?? 20), dist: Number(query.get('dist') ?? 16), lift: Number(query.get('lift') ?? 0), scale: Number(query.get('scale') ?? 1) }]
      : forecast(WEATHERS[this.weather] ?? WEATHERS.towers);
    this.samples = Math.max(1, Number(query.get('samples') ?? 3));
    this.pace = Math.max(16, Number(query.get('pace') ?? 40));
    this.drifting = query.get('drift') !== '0';
    this.copies = query.get('upload') !== 'pixels';
    this.canvas = document.createElement('canvas');
    [this.canvas.width, this.canvas.height] = FORMATIONS_SIZE;
    this.status = 'loading Cloud Lab';
    void this.load(this.canvas);
  }

  private async load(canvas: HTMLCanvasElement): Promise<void> {
    try {
      // Cloud Lab stays as its author ships it, as files in public/: it fetches its shaders and its noise volume
      // from beside its own module, which a bundled copy could not.
      const lab = (await import(/* @vite-ignore */ new URL('cloudlab/engine/index.mjs', document.baseURI).href)) as CloudLab;
      this.renderer = await lab.createCloudRenderer(canvas);
      this.lab = lab;
      this.status = 'ready';
    } catch (error) {
      this.fail(error);
    }
  }

  private fail(error: unknown): void {
    this.status = `failed: ${error instanceof Error ? error.message : String(error)}`;
    console.warn('[formations] no cloud formations:', error);
    this.renderer = null;
  }

  /** Another weather (a key of WEATHERS) moves in, unless the URL fixed one. */
  setWeather(name: string): void {
    if (this.fixed || !this.canvas || name === this.weather || !WEATHERS[name]) return;
    this.weather = name;
    this.layout = forecast(WEATHERS[name]);
    this.rearrange();
  }

  /** Takes up a changed `layout`, placed around the light as it stands now. */
  rearrange(): void {
    this.placed = null;
    this.round = null;
    this.fresh = true;
  }

  /** Once per frame: draws the next formation when its time has come. Costs nothing in between. */
  frame(): void {
    const now = performance.now();
    // The shadows glide from one map to the next in about a second.
    const k = 1 - Math.exp(-Math.min(now - this.shadeTime, 500) / 900);
    this.shadeTime = now;
    const { shade, shadeGoal } = this;
    let moved = false;
    let active = false;
    for (let i = 0; i < shade.length; i++) {
      const d = shadeGoal[i] - shade[i];
      if (Math.abs(d) > 1e-4) {
        shade[i] += d * k;
        moved = true;
      } else if (d !== 0) {
        shade[i] = shadeGoal[i];
        moved = true;
      }
      if (shade[i] < 0.999) active = true;
    }
    if (moved) this.shadeDirty = true;
    this.shadeActive = active;
    if (!this.renderer || this.busy) return;
    if (now - this.last < this.pace) return;
    this.last = now;
    try {
      this.step(this.renderer);
    } catch (error) {
      this.fail(error);
    }
  }

  private place(): Placed[] {
    const [x, , z] = this.sky.cloudLight;
    const base = Math.atan2(x, z);
    this.clock = this.sky.params.time;
    return this.layout.filter((f) => this.lab?.clouds[f.cloud]).map((f) => {
      const a = base + f.az * RAD;
      return { ...f, x: f.dist * Math.sin(a), z: f.dist * Math.cos(a) };
    });
  }

  /** Moves the formations by the wind since the last round. Cloud Lab's x and z are the sky's. */
  private advance(placed: Placed[]): void {
    const { time, cloudWind } = this.sky.params;
    const seconds = time - this.clock;
    this.clock = time;
    // A jump of the clock (a reset, a capture) is not wind.
    if (!this.drifting || seconds <= 0 || seconds > 120) return;
    for (const f of placed) {
      const km = (HIGH.has(f.cloud) ? HIGH_WIND : LOW_WIND) * seconds / 1000;
      f.x += cloudWind[0] * km;
      f.z += cloudWind[1] * km;
      const d = Math.hypot(f.x, f.z);
      if (d > REACH) { f.x *= -(REACH - 1) / d; f.z *= -(REACH - 1) / d; }
    }
  }

  /** A panorama of every formation as it stands now, lit from where the sky's cloud light is now. */
  private begin(renderer: CloudRenderer, placed: Placed[]): Round {
    this.advance(placed);
    const light = [...this.sky.cloudLight];
    const bearing = Math.atan2(light[0], light[2]) / RAD;
    const elevation = Math.min(89, Math.max(-35, Math.asin(Math.max(-1, Math.min(1, light[1]))) / RAD));
    const items = placed
      .map((f) => ({
        dist: Math.hypot(f.x, f.z),
        scale: f.scale ?? 1,
        // The probe light: one unit of main light in red, one of sky light in green (public/cloudlab/engine/library.mjs).
        options: {
          cloud: f.cloud, seed: f.seed, lighting: 'probe', bearing, elevation, rays: 0, haze: 0, exposure: 0,
          ...(f.density ? { density: f.density } : {}), ...(f.erosion ? { erosion: f.erosion } : {}),
        },
        // Cloud Lab keeps the formation at its origin, so the eye stands off the other way; and at its own size, so
        // for a formation of another size the eye stands as much nearer or farther as that size asks.
        camera: { position: [-f.x, 0.002 - (f.lift ?? 0), -f.z].map((v) => v / (f.scale ?? 1)), yaw: 0, pitch: 0, fov: 40 },
      }))
      .sort((p, q) => q.dist - p.dist);
    renderer.panoBegin();
    return { items, next: 0, time: this.drifting ? this.sky.params.time : 0, light, started: performance.now() };
  }

  private step(renderer: CloudRenderer): void {
    const placed = (this.placed ??= this.place());
    if (!this.round) {
      if (performance.now() - this.began < ROUND) return;
      // Still clouds, or none at all: a new panorama only for a new layout or when the light has moved.
      if ((!this.drifting || !placed.length) && this.drawn && !this.fresh) {
        const l = this.sky.cloudLight;
        if (!placed.length || this.drawn[0] * l[0] + this.drawn[1] * l[1] + this.drawn[2] * l[2] > Math.cos(0.5 * RAD)) return;
      }
      this.fresh = false;
      this.began = performance.now();
      this.round = this.begin(renderer, placed);
    }
    const round = this.round;
    const count = this.drawn ? 1 : FIRST;
    for (let i = 0; i < count && round.next < round.items.length; i++) renderer.panoAdd(round.items[round.next++], { samples: this.samples, time: round.time });
    if (round.next < round.items.length) return;
    this.round = null;
    this.busy = true;
    // Where the formations stand between the ground and the light that casts the shadows.
    if (round.items.length === 0) {
      this.shadeGoal.fill(1);
    } else {
      const dark = renderer.panoShadow([...this.sky.key.direction], CLOUD_SHADE.cells, CLOUD_SHADE.near, CLOUD_SHADE.reach);
      for (let i = 0; i < dark.length; i++) this.shadeGoal[i] = 1 - SHADE_DEPTH * dark[i] / 255;
    }
    this.shadeDirty = true;
    void this.upload(renderer).then(() => {
      this.drawn = round.light;
      this.rounds++;
      this.sky.formationsChanged();
      this.status = `${round.items.length} formations in ${Math.round(performance.now() - round.started)} ms, ${this.copies ? 'canvas copy' : 'pixel readback'}`;
    }, (error) => this.fail(error)).finally(() => { this.busy = false; });
  }

  private async upload(renderer: CloudRenderer): Promise<void> {
    const { device, canvas } = this;
    const texture = this.sky.formations;
    const size = [texture.width, texture.height];
    if (this.copies && canvas) {
      // Straight from Cloud Lab's canvas to the sky's texture on the graphics card.
      device.pushErrorScope('validation');
      let refused: unknown = null;
      try {
        renderer.panoPresent();
        device.queue.copyExternalImageToTexture({ source: canvas, flipY: true }, { texture, premultipliedAlpha: false }, size);
      } catch (error) {
        refused = error;
      }
      const invalid = await device.popErrorScope();
      refused ??= invalid;
      if (!refused) return;
      this.copies = false;
      console.warn('[formations] the copy from the canvas was refused, reading the pixels back instead:', refused);
    }
    device.queue.writeTexture({ texture }, renderer.panoRead(), { bytesPerRow: size[0] * 4 }, size);
  }

  destroy(): void {
    this.renderer?.dispose();
    this.renderer = null;
  }
}
