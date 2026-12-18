/**
 * Cloud formations around the place, drawn by Cloud Lab (public/cloudlab, WebGL 2, on a canvas of its own that is
 * never shown). Each formation is a volume some kilometres away; Cloud Lab draws them one after the other, far to
 * near, into a panorama that goes to the sky's `formations` texture, where sky_formations (sky.wgsl) reads it. The
 * panorama holds no colours, only how much of the main light and of the sky's light each cloud returns, so the
 * clouds take the colour of the hour from the sky itself. It is drawn again all the time, one formation per step:
 * the clouds drift with the sky's cloud wind, billow, and turn with the light.
 *
 * URL: formations=towers|single|off (single takes cloud, seed, az, dist, lift), samples=3 (per formation and
 * round), pace=70 (milliseconds between two formations), drift=0 (still clouds, drawn again only when the light
 * moves), upload=pixels (read back and write, instead of the copy from the canvas).
 */
import type { Sky } from './sky.ts';
import { FORMATIONS_SIZE } from './tables.ts';

/** A formation: `az` degrees from the bearing of the light at the start, then fixed in the world; `dist` km to its centre; `lift` km above the height it was made for. */
export interface Formation { cloud: string; seed: number; az: number; dist: number; lift?: number; density?: number; erosion?: number }

interface Item { options: Record<string, unknown>; camera: { position: number[]; yaw: number; pitch: number; fov: number } }
interface CloudRenderer {
  panoBegin(): void;
  panoAdd(item: Item, options: { samples: number; time: number }): void;
  panoPresent(): void;
  panoRead(): Uint8Array<ArrayBuffer>;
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
 * move at that speed, so they are driven harder: the high ones (lifted 5 km or more) at some 36 m/s, a jet stream,
 * the low ones at 14 m/s.
 */
const HIGH_WIND = 2;
const LOW_WIND = 0.8;

const LAYOUTS: Record<string, Formation[]> = {
  // Composed around the evening sun of the beach: towers in the glow, fair-weather heaps nearer, cirrus overhead.
  towers: [
    { cloud: 'cumulonimbus', seed: 18, az: -16, dist: 60, lift: 0.8 },
    { cloud: 'cumulonimbus', seed: 4, az: 44, dist: 85, lift: 0.8 },
    { cloud: 'cumulus', seed: 18, az: -60, dist: 15, lift: 1.2 },
    { cloud: 'cumulus', seed: 7, az: -3, dist: 40, lift: 1.0 },
    { cloud: 'cumulus', seed: 31, az: -40, dist: 48, lift: 1.0 },
    { cloud: 'cumulus', seed: 12, az: 20, dist: 30, lift: 1.1 },
    { cloud: 'cirrus', seed: 11, az: -32, dist: 22, lift: 6 },
    { cloud: 'cirrus', seed: 3, az: 32, dist: 28, lift: 7 },
    { cloud: 'lenticular', seed: 2, az: -98, dist: 20, lift: 2.5 },
    { cloud: 'cumulus', seed: 22, az: 100, dist: 23, lift: 1.2 },
    { cloud: 'cumulus', seed: 9, az: -135, dist: 19, lift: 1.2 },
    { cloud: 'supercell', seed: 5, az: 172, dist: 46, lift: 0.6 },
  ],
};

interface Placed extends Formation { x: number; z: number }
interface Round { items: Item[]; next: number; time: number; light: number[]; started: number }

export class Formations {
  /** The formations to draw. After a change call `rearrange()`. */
  layout: Formation[] = [];
  /** What it is doing, for the console and for tests. */
  status = 'off';
  /** Panoramas finished so far. */
  rounds = 0;

  private renderer: CloudRenderer | null = null;
  private lab: CloudLab | null = null;
  private readonly canvas: HTMLCanvasElement | null = null;
  private readonly samples: number = 3;
  private readonly pace: number = 70;
  private readonly drifting: boolean = true;
  private copies = true;
  private placed: Placed[] | null = null;
  private round: Round | null = null;
  /** Direction of the light in the panorama the sky has now. */
  private drawn: number[] | null = null;
  private clock = 0;
  private last = 0;
  private busy = false;

  constructor(private readonly device: GPUDevice, private readonly sky: Sky) {
    if (typeof document === 'undefined') return;
    const query = new URLSearchParams(location.search);
    const name = query.get('formations') ?? 'towers';
    if (name === 'off') return;
    this.layout = name === 'single'
      ? [{ cloud: query.get('cloud') ?? 'cumulus', seed: Number(query.get('seed') ?? 18), az: Number(query.get('az') ?? 20), dist: Number(query.get('dist') ?? 16), lift: Number(query.get('lift') ?? 0) }]
      : structuredClone(LAYOUTS[name] ?? LAYOUTS.towers);
    this.samples = Math.max(1, Number(query.get('samples') ?? 3));
    this.pace = Math.max(16, Number(query.get('pace') ?? 70));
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

  /** Takes up a changed `layout`, placed around the light as it stands now. */
  rearrange(): void {
    this.placed = null;
    this.round = null;
    this.drawn = null;
  }

  /** Once per frame: draws the next formation when its time has come. Costs nothing in between. */
  frame(): void {
    if (!this.renderer || this.busy) return;
    const now = performance.now();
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
      const km = ((f.lift ?? 0) >= 5 ? HIGH_WIND : LOW_WIND) * seconds / 1000;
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
        // The probe light: one unit of main light in red, one of sky light in green (public/cloudlab/engine/library.mjs).
        options: {
          cloud: f.cloud, seed: f.seed, lighting: 'probe', bearing, elevation, rays: 0, haze: 0, exposure: 0,
          ...(f.density ? { density: f.density } : {}), ...(f.erosion ? { erosion: f.erosion } : {}),
        },
        // Cloud Lab keeps the formation at its origin, so the eye stands off the other way.
        camera: { position: [-f.x, 0.002 - (f.lift ?? 0), -f.z], yaw: 0, pitch: 0, fov: 40 },
      }))
      .sort((p, q) => q.dist - p.dist);
    renderer.panoBegin();
    return { items, next: 0, time: this.drifting ? this.sky.params.time : 0, light, started: performance.now() };
  }

  private step(renderer: CloudRenderer): void {
    const placed = (this.placed ??= this.place());
    if (!this.round) {
      if (!this.drifting && this.drawn) {
        const l = this.sky.cloudLight;
        if (this.drawn[0] * l[0] + this.drawn[1] * l[1] + this.drawn[2] * l[2] > Math.cos(0.5 * RAD)) return;
      }
      this.round = this.begin(renderer, placed);
    }
    const round = this.round;
    // The first panorama is drawn in one go, so the sky is not empty for long.
    const count = this.drawn ? 1 : round.items.length;
    for (let i = 0; i < count && round.next < round.items.length; i++) renderer.panoAdd(round.items[round.next++], { samples: this.samples, time: round.time });
    if (round.next < round.items.length) return;
    this.round = null;
    this.busy = true;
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
