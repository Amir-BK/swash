/** Ties simulation, rendering, input, sound and UI together and runs the loop. */
import { Euler, IcosahedronGeometry, Matrix4, Quaternion, SphereGeometry, Vector3, type BufferGeometry } from 'three/webgpu';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { AudioBridge, ShoreMap } from '../audio/bridge.ts';
import type { AudioEngine } from '../audio/engine.ts';
import { createGpu, type Gpu } from '../gpu/device.ts';
import { holdStartup, reportLateCompiles } from '../gpu/kernel.ts';
import { downloadFloats } from '../gpu/download.ts';
import { Profiler } from '../gpu/profiler.ts';
import type { WaterEntry } from '../physics/Events.ts';
import { Physics } from '../physics/Physics.ts';
import { OrbLook } from '../render/Orb.ts';
import { Pail } from '../render/Pail.ts';
import { sandBalls } from '../render/sandball/SandBallLook.ts';
import { SolidSet } from '../render/Solids.ts';
import { dripBurst, stoneSplash } from '../render/spray/splash.ts';
import { waterOptics, type WaterTint } from '../render/underwater/optics.ts';
import { View } from '../render/View.ts';
import { SurfSense } from '../sim/SurfSense.ts';
import type { Impulse } from '../sim/Water.ts';
import { World } from '../sim/World.ts';
import { Camp } from '../world/camp/Camp.ts';
import { Flora } from '../world/flora/Flora.ts';
import { Life } from '../world/life/Life.ts';
import { placeScenery, type Placed, type SolidAsset } from '../world/Scenery.ts';
import { rockAssets } from '../world/rocks/assets.ts';
import { RockLibrary } from '../world/rocks/RockLibrary.ts';
import { BEACH, type Scene } from '../world/scenes/index.ts';
import { standinStones } from '../world/standin.ts';
import { measureGpu, pickQuality } from './benchmark.ts';
import { PhotoMode } from './photo/PhotoMode.ts';
import { DOMAIN, type Vec3 } from './contracts.ts';
import { Controls, INPUT_MAP, type ControlEvents, type Mode, type SavedView } from './controls/index.ts';
import { EYE_HEIGHT, LOWEST } from './controls/Walker.ts';
import { QUALITY, type QualityName } from './quality.ts';
import { FramePacer } from './pacer.ts';
import { ResolutionGovernor } from './resolution.ts';
import { Settings, type SettingKey } from './settings.ts';
import { Spawner, type SpawnItem } from './spawn.ts';
import { moonAt, sunAt } from './sun.ts';

export interface AppOptions {
  settings?: Settings;
  /** Overrides the setting, for tests. */
  quality?: QualityName;
  profile?: boolean;
  /** The place to build, see world/scenes. Default the beach. */
  scene?: Scene;
  onProgress?: (fraction: number, stage: LoadStage) => void;
}
export type LoadStage = 'gpu' | 'world' | 'shaders' | 'waves';

export interface DriveOptions {
  /** Hooks of the interface: the tool ring and the spawn menu. */
  events?: Pick<ControlEvents, 'toolMenu' | 'toolChange' | 'spawnMenu' | 'undoSpawn'>;
  /** Hold the camera at the current view until the first real input, see App.pin(). */
  pinned?: boolean;
  /** Draw the cursor of the hands. Default true. */
  cursor?: boolean;
  /** Ego controls: a click captures the mouse, which then looks around. See ControlOptions.ego. */
  ego?: boolean;
}

const WATERS: Record<string, { absorption: [number, number, number]; tint: [number, number, number] }> = {
  lagoon: { absorption: [0.60, 0.10, 0.145], tint: [0.30, 0.74, 0.70] },
  atlantic: { absorption: [0.45, 0.10, 0.075], tint: [0.30, 0.58, 0.66] },
  emerald: { absorption: [0.46, 0.075, 0.115], tint: [0.36, 0.80, 0.58] },
};
const CHOICE_KEY = 'swash.quality.v1';
/** Seconds simulated behind the loading screen. */
const WARM_UP = 24;
/** Milliseconds the warm-up may take at most; an RTX 5090 needs about one second for all of it. */
const WARM_UP_BUDGET = 6000;
/** Profiler passes that move the world; every other pass draws the picture. */
const SIMULATION_PASSES = new Set(['water', 'surf', 'sand', 'sand.detail', 'sand.bodies', 'solids', 'probes', 'spray.sim', 'spray.landing', 'ocean', 'life']);
const BALL_RADIUS = 0.19;
/**
 * Metres between the camera's ground point and the middle of the fine sand relief at which the photo mode
 * moves the relief while time stands still. The window moves by tiles of 19 cm and keeps 2.5 tiles of slack
 * (DetailField.follow), so once there it lies within 56 cm: a wider margin cannot make it step forever.
 */
const RELIEF_SLACK = 0.75;
/**
 * The test hooks (App.debug) may run on a machine that is in use for other work: they draw at most TEST_FPS frames a
 * second and keep the graphics card busy at most TEST_DUTY of the time, measured per frame or batch of steps.
 * The world takes the same steps as without the rests; they only spread out in wall time.
 */
const TEST_FPS = 30;
const TEST_DUTY = 0.25;
/** Steps of 1/60 s that debug.advance() simulates between two rests. */
const TEST_BATCH = 30;

export class App {
  readonly settings: Settings;
  readonly governor = new ResolutionGovernor();
  /** Lets frames through at the target frame rate, see start(). */
  readonly pacer = new FramePacer();
  readonly surf: SurfSense;
  /** The camera with lens, aperture and shutter, and the time that stands still for it; see src/app/photo. */
  readonly photoMode: PhotoMode;
  paused = false;
  /** Called at the start of every frame with the time step. */
  onFrame: ((dt: number) => void) | null = null;
  /** The visitor's eyes and hands, once drive() was called. */
  controls: Controls | null = null;
  /** True while something else has the input, the settings or the start screen: the controls rest. */
  lock: (() => boolean) | null = null;
  /** Smoothed milliseconds of main thread work per frame, and frames drawn so far. */
  frameCpu = 0;
  frames = 0;
  private frozen = false;
  /** The pause menu is up: see rest(). Frames still to draw while resting. */
  private resting = false;
  private redraws = 0;
  private last = 0;
  private readonly profiler: Profiler | undefined;
  /** Wind 10 m above the ground along x and z, m/s, including active storm sea floors and gusts. */
  private readonly wind: [number, number] = [0, 0];
  private effectiveWind = 3.2;
  private effectiveSwell = 0.42;
  private lastWind = -1;
  private lastWindAngle = NaN;
  private lastSwell = -1;
  private lastPeriod = -1;
  private lastSwellAngle = NaN;
  private lastSea = -1;
  private readonly forward = new Vector3();
  /** Water impulses of splashes that are due later, at world time `due`. */
  private readonly later: { due: number; impulse: Impulse }[] = [];
  private dropped = 0;
  /** The plants of the scene, if it has any. */
  flora: Flora | null = null;
  /** The campfire and the lights and animals of the night, if the scene has a mood. */
  camp: Camp | null = null;
  /** The bucket of the hands; made while loading, so that its pipelines are compiled with the others. */
  private pail: Pail | null = null;
  /** The water orbs of the hands, made while loading for the same reason. */
  private orbs: OrbLook | null = null;
  /** Sound, once hear() was called; it stays silent until a gesture unlocks it. */
  private audio: AudioEngine | null = null;
  private ears: AudioBridge | null = null;
  /** The camera stays where it was put and the controls wait, until real input arrives (`woken`). See pin(). */
  private pinned = false;
  private woken = false;
  /** Hours of the time lapse not yet handed to the settings. */
  private lapse = 0;
  /** The controls draw their own cursor in place of the system's. */
  private drawnCursor = false;
  private systemCursor = false;

  static async create(canvas: HTMLCanvasElement, options: AppOptions = {}): Promise<App> {
    const progress = options.onProgress ?? (() => undefined);
    const settings = options.settings ?? new Settings();
    progress(0.02, 'gpu');
    const gpu = await createGpu();
    const { device } = gpu;
    device.addEventListener('uncapturederror', (e) => console.error('[gpu]', (e as GPUUncapturedErrorEvent).error.message));
    // A device lost while loading ends the loading with that reason, instead of building on a dead device.
    let lost: GPUDeviceLostInfo | null = null;
    void device.lost.then((info) => { lost = info; });
    const alive = (): void => { if (lost) throw new Error('device-lost', { cause: lost.message }); };
    // The bakes of the constructors wait until their pipelines are compiled and then run one by one (gpu/kernel.ts).
    const hold = holdStartup(device);
    const name = options.quality ?? (settings.get('quality') === 'auto' ? await autoQuality(gpu, canvas) : (settings.get('quality') as QualityName));
    const quality = QUALITY[name];
    alive();
    progress(0.15, 'world');
    const scene = options.scene ?? BEACH;
    const world = new World(device, quality, scene);
    const view = await View.create(gpu, canvas, world, quality, true);
    // The stones load while the pipelines compile.
    const loading = stones(view, scene.scans ?? [], (f) => progress(0.15 + 0.4 * f, 'world'));
    await hold.settle();
    alive();
    const assets = await loading;
    const placed = await placeScenery(world, view, assets, scene.layout);
    // Seagrass and marram follow the water, the sand and the wind every frame. The seaweed on the fixed stones
    // (`{ rocks: placed }` as the fourth argument) waits until it looks less artificial.
    const life = new Life(view, world, quality.life);
    view.scene.add(life.group);
    view.extras.push(life);
    // Trees, shrubs and ferns of a scene that has them (the lagoon), placed on its ground.
    const flora = await Flora.create(view, world, quality.flora);
    if (flora) {
      view.scene.add(flora.group);
      view.extras.push(flora);
    }
    // The campfire, its wood and the small lights of the night, where the scene has a mood.
    const camp = await Camp.create(view, world);
    const physics = await Physics.create(device, world);
    for (const p of placed) {
      const fixed = p.placement.fixed ?? false;
      // Fixed rocks keep their exact surface, so feet and balls meet what is drawn. God mode takes them all the same,
      // every stone and boulder; the wood of the campfire and the bench stays where it lies.
      const loosens = fixed && p.placement.kind !== 'wood';
      physics.addBody({ kind: p.placement.kind === 'shell' ? 'shell' : 'rock', points: p.asset.hull, matrix: p.body.matrix, body: p.body, fixed, loosens, surface: fixed ? surfaceOf(p.asset.low) : undefined });
    }
    // Trunks by the beach and the campfire's wood stop the visitor and what is thrown.
    for (const t of [...(flora?.trunks() ?? []), ...(camp?.obstacles ?? [])]) physics.addObstacle(t.a, t.b, t.radius);
    // Stones splash through stoneSplash() below, which gives drops and water impulses together. Balls still splash in the physics.
    physics.events.stoneSplashes = false;
    // Everything the hands can bring into the world later exists now, so that view.compile() below compiles it:
    // the beach ball, the balls of sand and the bucket. Made at the first use instead, each one compiled its
    // pipelines synchronously in that frame (the bucket stopped the picture for 0.2 to 0.5 s).
    beachBalls(view, world, physics);
    sandBalls(view, physics);
    const pail = new Pail(view, device);
    const orbs = new OrbLook(view);
    // The stones of the spawn menu: their shapes and the sets that draw them (src/app/spawn.ts).
    const spawner = Spawner.prepare(world, view, physics, assets, placed);
    progress(0.6, 'shaders');
    const app = new App(gpu, view, world, physics, placed, spawner, canvas, settings, name, options);
    app.flora = flora;
    app.camp = camp;
    app.pail = pail;
    app.orbs = orbs;
    // Every pipeline compiled on the side before the first frame: the materials of three.js and what the parts
    // above asked for since.
    await Promise.all([view.compile(), hold.release()]);
    alive();
    app.world.advance(0.1);
    app.view.render(1 / 60);
    await device.queue.onSubmittedWorkDone();
    alive();
    progress(0.8, 'waves');
    // The edits of the sand run a kernel of their own (sand.touch) that a world nobody has touched never dispatches,
    // and its first dispatch costs the GPU about a frame. An edit outside the domain runs it once, here,
    // and changes nothing: the first footprint or ball of sand of the visitor then costs no more than any other.
    world.sand.mound({ x: 0, z: -DOMAIN, radius: 0.05, volume: 0 });
    // Long enough for the first waves to cross the bay, so the beach is alive in the first picture. A slow graphics
    // card stops earlier rather than keep the visitor waiting: the waves then come in while they look.
    const warming = performance.now();
    for (let i = 0; i < WARM_UP / 2 && performance.now() - warming < WARM_UP_BUDGET; i++) {
      app.world.advance(2);
      await device.queue.onSubmittedWorkDone();
      alive();
      progress(0.8 + (0.2 * (i + 1)) / (WARM_UP / 2), 'waves');
    }
    // world.advance() runs no physics: the loose stones still lie where they were put and find their rest now.
    await physics.settle(1.2);
    // Loaded: a pipeline still compiled synchronously from here on is a hitch in play, and is named in the console.
    reportLateCompiles(device);
    return app;
  }

  /** `scenery`: the stones as placed, with the instances that draw them; `spawner`: the stones of the spawn menu. */
  private constructor(readonly gpu: Gpu, readonly view: View, readonly world: World, readonly physics: Physics, readonly scenery: Placed[],
    private readonly spawner: Spawner, readonly canvas: HTMLCanvasElement, settings: Settings, readonly quality: QualityName, options: AppOptions) {
    this.settings = settings;
    this.surf = new SurfSense(gpu.device);
    this.profiler = gpu.timestamps || options.profile ? new Profiler(gpu.device, gpu.timestamps) : undefined;
    // The adaptive resolution judges raw GPU times per frame: one inflated frame stays one sample.
    if (this.profiler && gpu.timestamps) this.profiler.onFrame = (ms) => this.governor.measure(ms);
    view.camera.position.set(...world.scene.view.eye);
    view.camera.lookAt(...world.scene.view.target);
    this.fit();
    addEventListener('resize', () => this.fit());
    // Low cumulus where the place raises them (Scene.mood.cumulus).
    view.sky.update({ cumulus: world.scene.mood?.cumulus ?? 0 });
    settings.on('*', (key) => this.apply(key), true);
    view.storm.snap();
    this.syncStormSea(true);
    this.photoMode = new PhotoMode({
      view, canvas, settings, device: gpu.device, quality, ground: (x, z) => physics.sample(x, z),
      simulate: (seconds) => this.simulate(seconds), settle: () => physics.probes.settled(2), relief: () => this.relief(),
    });
  }

  private fit(): void {
    const dpr = Math.min(devicePixelRatio, 2);
    this.canvas.width = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    this.canvas.height = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    // A new size clears the canvas: a resting picture has to be drawn again.
    this.redraw();
  }

  private apply(key: SettingKey): void {
    const { settings: s, view, world } = this;
    switch (key) {
      case 'time': { const p = sunAt(s.get('time')); const m = moonAt(s.get('time')); this.setSun(p.elevation, p.azimuth, m.elevation, m.azimuth); break; }
      case 'haze': view.sky.update({ haze: s.get('haze') }); break;
      case 'clouds': view.sky.update({ clouds: s.get('clouds') }); break;
      case 'weather': {
        const w = s.get('weather');
        view.formations.setWeather(w);
        view.storm.setWeather(w);
        this.syncStormSea(true);
        break;
      }
      case 'exposure': view.post.ev = s.get('exposure'); break;
      case 'swellHeight': case 'swellPeriod': case 'swellAngle':
      case 'wind': case 'windAngle':
      case 'foam':
        this.syncStormSea(true);
        break;
      case 'tide': world.water.seaLevel = world.sand.seaLevel = s.get('tide'); break;
      case 'clarity':
        view.look.scattering = 0.30 * Math.pow(1 - s.get('clarity'), 1.4) + 0.012;
        view.under.optics = waterOptics(s.get('tint') as WaterTint, s.get('clarity'));
        break;
      case 'tint':
        Object.assign(view.look, WATERS[s.get('tint')] ?? WATERS.lagoon);
        view.under.optics = waterOptics(s.get('tint') as WaterTint, s.get('clarity'));
        break;
      case 'god': this.physics.god = s.get('god'); break;
      case 'caustics': view.look.caustics = view.under.causticGain = s.get('caustics'); break;
      case 'volume': this.audio?.setVolume(s.get('volume')); break;
      case 'sound': this.audio?.setMuted(!s.get('sound')); break;
      // While the controls drive the camera they ease to the new field of view themselves.
      case 'fov': if (!this.driving) view.camera.fov = s.get('fov'); break;
      case 'bloom': view.post.bloom = 0.06 * s.get('bloom'); break;
      case 'sharpen': view.post.sharpen = s.get('sharpen'); break;
      case 'fpsTarget': this.governor.target = this.pacer.target = s.get('fpsTarget') === 'display' ? 0 : Number(s.get('fpsTarget')); break;
      case 'resolution': case 'dynamicResolution':
        this.governor.enabled = s.get('dynamicResolution');
        view.scale = QUALITY[this.quality].scale * s.get('resolution') * this.governor.factor;
        break;
      // timelapse runs in update(); sensitivity, invertY and sway are read by the controls every frame;
      // quality is chosen while loading; stats is shown by the interface.
      default:
    }
  }

  /**
   * Lets the beach be heard through `audio`: the surf around the camera, the wind, the water at the
   * ears and the knocks and splashes of the physics. main.ts creates the engine and unlocks it on
   * the first gesture; until then nothing plays. The engine itself goes quiet while the tab is hidden.
   */
  hear(audio: AudioEngine): void {
    this.audio = audio;
    const ears = (this.ears = new AudioBridge(audio));
    const origin = this.world.sand.origin;
    // Height and distance to the mean shoreline, for how far the ears are from the water.
    void downloadFloats(this.gpu.device, origin, 2).then((texels) => { ears.shore = new ShoreMap(texels, origin.width); });
    this.apply('volume');
    this.apply('sound');
  }

  /**
   * Gives the camera to the visitor: walking, swimming, looking, the hands and their tools. The visitor
   * starts exactly in the current picture.
   */
  drive(options: DriveOptions = {}): Controls {
    if (this.controls) return this.controls;
    const { world, view, physics, canvas, settings } = this;
    this.drawnCursor = options.cursor !== false;
    const pail = this.pail ?? new Pail(view, this.gpu.device);
    this.pail = pail;
    const orbs = this.orbs ?? new OrbLook(view);
    this.orbs = orbs;
    this.controls = new Controls({
      element: canvas, camera: view.camera, world: physics, settings, throwLimit: (mass) => physics.throwLimit(mass), cursor: this.drawnCursor, ego: options.ego,
      events: {
        undoSpawn: () => { this.undoSpawn(); },
        ...options.events,
        brush: (b) => world.sand.brush(b),
        stamp: (s) => world.sand.stamp(s),
        lump: (l) => world.sand.lump(l),
        waterImpulse: (i) => world.water.addImpulse(i),
        spray: (b) => view.spray.burst(b),
        audio: (e) => this.audio?.trigger(e),
        cut: () => { view.post.cut(); view.under.cut(); },
        waterSource: (s) => world.water.addSource(s),
        waterTaken: () => world.water.taken,
        waterSteps: () => world.water.stepsRun,
        pail: (p) => pail.show(p),
        waterDrawn: () => world.water.drawn,
        orbs: (poses) => orbs.show(poses, world.time),
      },
    });
    this.pin(true);
    this.pinned = options.pinned ?? false;
    // Real input lets a held camera go: a key of the controls, a press, the wheel, or the mouse moving over the picture.
    const bound = new Set(INPUT_MAP.flatMap((entry) => entry.keys));
    const wake = (): void => { if (this.pinned) this.woken = true; };
    canvas.addEventListener('pointerdown', wake);
    canvas.addEventListener('wheel', wake, { passive: true });
    canvas.addEventListener('pointermove', (e) => { if (e.movementX || e.movementY) wake(); });
    addEventListener('keydown', (e) => { if (!e.repeat && bound.has(e.code)) wake(); });
    return this.controls;
  }

  /** The controls move the camera in this frame. */
  get driving(): boolean { return this.controls !== null && !this.pinned; }

  /**
   * Holds the camera exactly where it is, for debug.look and captures: the controls stand still at that
   * spot (on foot, swimming, diving or in flight, whatever fits there) and take over from it with the
   * first real input. `false` hands the camera to the controls at once.
   */
  pin(on = true): void {
    const { controls } = this;
    this.woken = false;
    this.pinned = on;
    if (!controls || !on) return;
    const camera = this.view.camera;
    const position = camera.position.clone(), quaternion = camera.quaternion.clone(), fov = camera.fov;
    controls.applyView(this.standpoint(), { duration: 0 });
    // The controls put the eyes over the averaged ground, a few millimetres off; the picture stays as it was set.
    camera.position.copy(position);
    camera.quaternion.copy(quaternion);
    camera.fov = fov;
  }

  /** The camera as a place for the visitor: on foot within eye height of the ground, a diver under water, else in flight. */
  private standpoint(): SavedView {
    const camera = this.view.camera;
    const { x, y, z } = camera.position;
    // Same angles as the controls count them: yaw 0 looks towards -Z, pitch up is positive.
    const e = new Euler().setFromQuaternion(camera.quaternion, 'YXZ');
    const g = this.physics.sample(x, z);
    const over = y - g.sand;
    let mode: Mode = 'fly';
    if (g.depth > 0 && y < g.level - 0.05) mode = 'dive';
    else if (over >= LOWEST && over <= EYE_HEIGHT + 0.05 && g.depth < 1.1) mode = 'walk';
    return { position: [x, y, z], yaw: e.y, pitch: e.x, fov: camera.fov, mode, stance: Math.min(EYE_HEIGHT, Math.max(LOWEST, over)) };
  }

  /** What the spawn menu offers: stones from a pebble to a boulder, with their weight. */
  get spawns(): SpawnItem[] { return this.spawner.items; }

  /**
   * Drops a stone of the spawn menu (src/app/spawn.ts) in front of the camera: where the view meets the ground when
   * that is near, otherwise a little ahead. Returns its body number, -1 for an unknown kind.
   */
  spawn(id: string): number {
    const camera = this.view.camera;
    return this.spawner.spawn(id, camera.position, camera.getWorldDirection(this.forward));
  }

  /** Takes the stone spawned last away again; false when there is none. */
  undoSpawn(): boolean { return this.spawner.undo(); }

  /** Spawned stones that are still there. */
  get spawned(): number { return this.spawner.count; }

  /** Sand, stones and balls back to the beginning, spawned stones gone; the sea keeps running and the visitor stays. */
  reset(): void {
    this.controls?.orb.clear();
    this.spawner.clear();
    this.physics.reset();
    // Also lets the stones lie down again without pushing up a rim.
    this.world.sand.reset();
    this.view.spray.clear();
    this.later.length = 0;
  }

  /** The picture as shown, as PNG, without the interface. In the photo mode the camera takes it. */
  photo(): Promise<Blob | null> {
    if (this.photoMode.active) return this.photoMode.capture();
    // Drawn once more and read in the same task, whatever the browser keeps of the last frame.
    this.view.render(1e-4);
    return new Promise((done) => this.canvas.toBlob(done, 'image/png'));
  }

  /** Degrees above the horizon, and angle in the xz plane (0 = +X, 90 = +Z). */
  setSun(elevation: number, azimuth: number, moonElevation = -30, moonAzimuth = 300): void {
    const rad = Math.PI / 180;
    this.view.sky.update({ sunElevation: elevation * rad, sunAzimuth: azimuth * rad, moonElevation: moonElevation * rad, moonAzimuth: moonAzimuth * rad });
  }

  /**
   * Runs the loop. The browser calls it at every refresh of the display; the pacer (pacer.ts) lets a frame through
   * only when the target frame rate allows one, so a 240 Hz display draws 60 frames a second when 60 are set. The
   * refreshes in between, at which nothing was drawn, tell the adaptive resolution what the display can show.
   * While the app rests (rest()), nothing is simulated or drawn, except a frame that redraw() asks for.
   */
  start(): void {
    let skipped = false, call = -Infinity;
    const tick = (now: number): void => {
      requestAnimationFrame(tick);
      if (skipped) this.governor.refreshed(now - call);
      skipped = false;
      call = now;
      if (this.resting) {
        this.last = now;
        this.pacer.reset();
        if (this.redraws > 0 && !this.photoMode.busy) { this.redraws--; this.view.render(1e-4); }
        return;
      }
      // While a photo is taken it draws its own frames.
      if (this.frozen || this.photoMode.busy) { this.last = now; return; }
      if (!this.pacer.due(now)) { skipped = true; return; }
      const interval = now - this.last;
      this.last = now;
      if (interval <= 0) return;
      // After a hitch or a hidden tab the world simply continues where it was.
      const cpu = this.update(Math.min(0.05, interval / 1000));
      if (this.governor.update(interval, cpu)) this.apply('resolution');
    };
    requestAnimationFrame((now) => { this.last = now; requestAnimationFrame(tick); });
  }

  /**
   * Rests, for the pause menu: the world stands still, nothing is drawn and the sound fades out; the picture on
   * the screen stays as it was, without the cursor of the hands. With `false` it goes on where it stopped.
   */
  rest(on: boolean): void {
    if (on === this.resting) return;
    if (on) {
      // The controls see that something else has the input, and the cursor of the hands leaves at once.
      this.move(0);
      this.controls?.hideCursor();
      this.resting = true;
      void this.audio?.suspend();
    } else {
      this.resting = false;
      this.redraws = 0;
      if (!this.paused) void this.audio?.resume();
    }
  }

  get rests(): boolean { return this.resting; }

  /** Draws the frozen picture again while resting, for example after the window changed its size. */
  redraw(): void { if (this.resting) this.redraws = Math.max(this.redraws, 2); }

  /** Smoothed GPU milliseconds per frame, if the device can measure it. */
  get gpuTime(): number | undefined {
    const ms = this.profiler?.ms;
    if (!ms?.size) return undefined;
    let sum = 0;
    for (const v of ms.values()) sum += v;
    return sum;
  }

  /** Raw per-pass GPU timings in ms, if timestamp queries are available. */
  get passTimes(): ReadonlyMap<string, number> | undefined { return this.profiler?.ms; }

  /** The GPU time split into the simulation (SIMULATION_PASSES) and the picture (all other passes), smoothed ms. */
  get gpuSplit(): { simulation: number; picture: number } | undefined {
    const ms = this.profiler?.ms;
    if (!ms?.size) return undefined;
    let simulation = 0, picture = 0;
    for (const [label, v] of ms) {
      if (SIMULATION_PASSES.has(label)) simulation += v;
      else picture += v;
    }
    return { simulation, picture };
  }

  /** One frame: the visitor, the world and the picture. Returns the main thread's milliseconds for it. */
  private update(dt: number): number {
    const t = performance.now();
    this.onFrame?.(dt);
    // The visitor first: the physics has to know what the hands do in this frame.
    this.move(dt);
    // The photo mode keeps its own time: standing still, slow, or one frame at a time.
    const step = this.photoMode.active ? this.photoMode.update(dt) : dt;
    if (!this.paused && step > 0) {
      this.passTime(step);
      this.simulate(step);
    } else if (this.photoMode.active) this.relief();
    this.view.sky.update({ time: this.world.time });
    const storm = this.view.storm;
    const fwd = this.view.camera.getWorldDirection(this.forward);
    storm.update(step, this.view.camera.position, this.wind, this.view.sky.brightness, (t) => {
      this.audio?.trigger({ kind: 'thunder', position: t.position, energy: t.energy, size: t.distance });
    }, fwd);
    this.syncStormSea();
    this.view.sky.setStorm(storm.overcast, storm.rain, storm.flashSkyGlow, storm.boltDir);
    this.lightCamp(step);
    this.listen(dt, step);
    this.view.render(dt, this.profiler, step);
    this.frames++;
    const cpu = performance.now() - t;
    this.frameCpu += (cpu - this.frameCpu) * 0.05;
    return cpu;
  }

  private move(dt: number): void {
    const { controls } = this;
    if (!controls) return;
    const locked = (this.lock?.() ?? false) || this.photoMode.active;
    if (locked !== controls.paused) controls.paused = locked;
    // A panel only pauses the hands: a stone in them stays there. The interface needs the system's cursor meanwhile,
    // and so does a mouse that ego controls have not captured yet: it shows where a click will take it. With the drawn
    // cursor turned off (the setting 'cursor') a free mouse keeps the system's, so it is never lost; a captured one has none.
    const shown = locked || (controls.ego && !controls.captured) || !this.settings.get('cursor');
    if (this.drawnCursor && shown !== this.systemCursor) {
      this.systemCursor = shown;
      this.canvas.style.cursor = shown ? '' : 'none';
    }
    if (this.pinned) {
      if (!this.woken) return;
      this.pinned = this.woken = false;
    }
    controls.update(dt);
  }

  /** Keeps wind, swell, foam, spray, and physics wind coupled to active storm conditions. */
  private syncStormSea(force = false): void {
    const { settings: s, view, world } = this;
    const storm = this.view.storm;
    const sea = storm.sea;
    const baseWind = Math.max(s.get('wind'), storm.windFloor);
    const waveWind = Math.max(0.5, baseWind);
    const windSpeed = Math.max(0.5, baseWind * (1 + 0.25 * storm.gust));
    const windAngle = (s.get('windAngle') * Math.PI) / 180;
    const swellHeight = Math.max(s.get('swellHeight'), storm.swellFloor);
    const swellPeriod = s.get('swellPeriod');
    const swellAngle = Math.PI / 2 + (s.get('swellAngle') * Math.PI) / 180;

    this.effectiveWind = windSpeed;
    this.effectiveSwell = swellHeight;
    // Where the air goes, as for the waves: (cos a, sin a).
    this.wind[0] = this.physics.engine.wind.x = windSpeed * Math.cos(windAngle);
    this.wind[1] = this.physics.engine.wind.z = windSpeed * Math.sin(windAngle);

    world.water.foamGain = s.get('foam') * (1 + 0.45 * sea);
    view.spray.surfGain = 1 + 0.65 * sea;

    if (force || Math.abs(waveWind - this.lastWind) > 0.25 || Math.abs(sea - this.lastSea) > 0.02 || windAngle !== this.lastWindAngle) {
      this.lastWind = waveWind;
      this.lastWindAngle = windAngle;
      world.waves.setWind({
        speed: waveWind,
        direction: windAngle,
        choppiness: 1 + 0.48 * sea,
        whitecaps: 1 + 0.9 * sea,
        film: Math.max(0, 0.8 * (1 - sea)),
        spread: 0.75 + 0.25 * sea,
      });
    }
    if (force || Math.abs(swellHeight - this.lastSwell) > 0.012 || Math.abs(sea - this.lastSea) > 0.02 || swellPeriod !== this.lastPeriod || swellAngle !== this.lastSwellAngle) {
      this.lastSwell = swellHeight;
      this.lastPeriod = swellPeriod;
      this.lastSwellAngle = swellAngle;
      world.swell.set({
        height: swellHeight,
        period: swellPeriod,
        direction: swellAngle,
        regular: 0.9 - 0.18 * sea,
        spreading: 25 - 14 * sea,
        peakedness: 7 - 3 * sea,
      });
    }
    this.lastSea = sea;
  }

  /** The time lapse moves the time of day: the settings carry it, so sun, panel and glass follow. */
  private passTime(dt: number): void {
    const rate = this.settings.get('timelapse');
    if (rate <= 0) { this.lapse = 0; return; }
    this.lapse += (rate / 60) * dt;
    // Fine enough for a smooth sun, and the settings are not written at every frame of a slow lapse.
    if (this.lapse < 0.002) return;
    this.settings.set('time', (this.settings.get('time') + this.lapse) % 24);
    this.lapse = 0;
  }

  /** The fire, the lights of the night and the warmth of the picture for the hour; `step` seconds of world time. */
  private lightCamp(step: number): void {
    const { camp, view } = this;
    if (!camp) return;
    const e = view.sky.params.sunElevation;
    camp.update(step, e);
    view.post.grade = camp.grade(e);
  }

  /** Once per frame after the camera has moved. `world`: seconds of world time in this frame. */
  private listen(dt: number, world = dt): void {
    const { ears, view } = this;
    const { camera, under } = view;
    // Spray of a wave breaking next to the head lands on the lens: a few bursts a second.
    if (!this.paused && world > 0 && under.state.depth > -0.8 && under.state.depth < 0.05) {
      let close = 0;
      for (const s of this.surf.sectors) if (s.distance < 4) close = Math.max(close, s.breaking);
      if (Math.random() < Math.min(1, 3 * close) * 4 * world) under.addSpray(Math.min(1, close));
    }
    const storm = this.view.storm;
    // Raindrops hitting the glass when above water (looking up catches more drops).
    if (!this.paused && world > 0 && storm.rain > 0.05 && under.state.depth < -0.05) {
      const fwd = camera.getWorldDirection(this.forward);
      const tilt = 0.65 + 0.55 * Math.max(0, fwd.y);
      if (Math.random() < Math.min(1, storm.rain * tilt * 3.5 * world)) under.addSpray(Math.min(0.65, storm.rain * 0.45));
    }
    if (!ears) return;
    const camp = this.camp?.sound;
    ears.update({
      daylight: camp?.daylight, fauna: camp?.fauna, fire: camp?.fire,
      dt, position: camera.position, forward: camera.getWorldDirection(this.forward), sectors: this.surf.sectors,
      // The distant surf is as loud as the sea is high, and as near as the scene has it.
      swellHeight: this.effectiveSwell * this.world.scene.distantSurf,
      wind: this.effectiveWind,
      rain: storm.rain,
      seaLevel: this.world.water.seaLevel,
      // The visitor's own head when the controls drive, the same measure that makes them dive and surface.
      // A held camera and the photo camera hear from 0.25 m below the surface as the water view measures it, waves included.
      submersion: this.driving && !this.photoMode.active ? this.controls!.state.submersion : smooth(under.state.depth / 0.25),
      paused: this.paused || world === 0,
    });
  }

  /** Air that a body drags into the water, seen when the camera is under water close by. */
  private bubbles(e: WaterEntry): void {
    const { under, camera } = this.view;
    const { position: p, velocity: v, radius: r } = e;
    if (!under.wet || e.depth < 0.15 || Math.hypot(p.x - camera.position.x, p.z - camera.position.z) > 12) return;
    const speed = Math.min(Math.hypot(v.x, v.y, v.z), 6);
    under.addBubbles({
      x: p.x, y: p.y - 0.5 * r, z: p.z, radius: Math.max(0.06, 1.2 * r), count: Math.round(Math.min(600, 60 + 900 * r * speed)),
      vx: 0.3 * v.x, vy: -Math.min(Math.abs(v.y), 4) * 0.4, vz: 0.3 * v.z, spread: 0.3,
    });
  }

  /** Water running off the stone in the hand, from its underside, for as long as it drips. */
  private drip(dt: number): void {
    const id = this.driving ? this.controls!.state.carrying : null;
    if (id === null) return;
    const b = this.physics.bodyState(id);
    if (b.drenched <= 0 || b.submerged > 0.02 || b.dry > 8) return;
    const { position: p, radius: r } = b;
    // A stone that was only half in the water has less to lose: the same law over a smaller wet area.
    const burst = dripBurst({ x: p.x, y: p.y - 0.6 * r, z: p.z }, b.velocity, r * Math.min(1, b.drenched) ** 0.625, b.dry, dt);
    if (burst) this.view.spray.burst(burst);
  }

  /** Physics, then water, sand and spray in one encoder, as src/physics/Physics.ts describes. */
  private simulate(dt: number): void {
    const { physics, world, view, profiler } = this;
    const { device } = this.gpu;
    const { spray } = view;
    physics.update(dt);
    const events = physics.events;
    for (const i of events.impulses) world.water.addImpulse(i);
    for (const b of events.sprays) spray.burst(b);
    for (const e of events.entries) {
      this.bubbles(e);
      // Balls make their own small splash in the physics.
      if (e.kind === 'ball') continue;
      const s = stoneSplash(e);
      spray.burst(s.burst);
      for (const i of s.impulses) this.later.push({ due: world.time + i.delay, impulse: i });
    }
    this.drip(dt);
    // Knocks on sand and stone and the splashes of stones: their sound comes from the physics even though
    // the drops come from stoneSplash() above. The engine drops them while nothing is audible.
    if (this.audio) for (const e of events.impacts) this.audio.trigger(e);
    const end = world.time + dt;
    for (let i = this.later.length - 1; i >= 0; i--) {
      if (this.later[i].due > end) continue;
      world.water.addImpulse(this.later[i].impulse);
      this.later.splice(i, 1);
    }

    const camera = view.camera;
    camera.getWorldDirection(this.forward);
    // The fine sand relief follows the eye: where the hands are, when that is close, otherwise the feet.
    const s = this.driving && !this.photoMode.active ? this.controls!.state : null;
    if (s) {
      const near = s.hover.kind !== 'sky' && s.hover.distance < 6;
      world.sand.focus(near ? s.hover.point.x : s.position.x, near ? s.hover.point.z : s.position.z);
    } else {
      // A held camera: the ground under the view centre when it is close, otherwise below the camera.
      const ground = physics.pickGround(camera.position, this.forward, 4);
      world.sand.focus(ground ? ground.point.x : camera.position.x, ground ? ground.point.z : camera.position.z);
    }
    const enc = device.createCommandEncoder({ label: 'sim' });
    world.step(enc, dt, profiler);
    const done = physics.encode(enc, profiler);
    const after = spray.step(enc, dt, {
      water: world.water, sandHeight: world.sand.height.read, sandState: world.sand.state.read, solids: world.solids.texture,
      time: world.time, wind: this.wind, eye: camera.position, forward: camera.getWorldDirection(this.forward),
    }, profiler);
    const listen = this.surf.encode(enc, world.water.textures, camera.position);
    device.queue.submit([enc.finish()]);
    listen();
    done?.();
    after();
  }

  /**
   * The fine relief of the sand follows the camera of the photo mode also while time stands still: a step
   * of the sand that lasts no time moves its window and changes nothing else, since all its rates scale with
   * the step. Aimed as simulate() aims it for a held camera. One step per call; false once the window is there.
   */
  private relief(): boolean {
    const { world, physics, view } = this;
    const camera = view.camera;
    const ground = physics.pickGround(camera.position, camera.getWorldDirection(this.forward), 4);
    const x = ground ? ground.point.x : camera.position.x;
    const z = ground ? ground.point.z : camera.position.z;
    world.sand.focus(x, z);
    const w = world.sand.detail.window;
    if (Math.max(Math.abs(x - w[0]), Math.abs(z - w[1])) < RELIEF_SLACK) return false;
    const encoder = this.gpu.device.createCommandEncoder({ label: 'sand.relief' });
    world.pool.flush();
    world.sand.step(encoder, 0, { water: world.water.textures, solids: world.solids.texture, bodies: world.pool }, this.profiler);
    this.gpu.device.queue.submit([encoder.finish()]);
    return true;
  }

  /** Test hook: a new loose stone, `size` metres along its longest side, that looks like one of the beach. */
  private drop(at: Vec3, size: number, velocity?: Vec3): number {
    const loose = this.scenery.filter((p) => !p.placement.fixed && p.placement.kind !== 'shell');
    const misfit = (p: Placed): number => Math.abs(Math.log(p.placement.size / size));
    const like = loose.reduce((a, b) => (misfit(b) < misfit(a) ? b : a));
    const scale = size / like.asset.size;
    const n = this.dropped++;
    const turn = new Quaternion().setFromEuler(new Euler(0.4 + 0.7 * n, 2.3 * n, 0.3));
    const matrix = new Matrix4().compose(new Vector3(at.x, at.y, at.z), turn, new Vector3(scale, scale, scale));
    const body = this.world.pool.addBody(like.shape, matrix);
    like.set.add(body, [(0.37 * n) % 1, scale, size, 0]);
    const id = this.physics.addBody({ kind: 'rock', points: like.asset.hull, matrix, body });
    if (velocity && (velocity.x || velocity.y || velocity.z)) this.physics.moveBody(id, this.physics.bodyState(id).position, velocity);
    return id;
  }

  /**
   * Waits after a frame or a batch of steps that began at `since` (performance.now()): until the GPU has done it,
   * then so long that the frames come at most every `interval` ms and the card works at most TEST_DUTY of the time.
   */
  private async breathe(since: number, interval: number): Promise<void> {
    await this.gpu.device.queue.onSubmittedWorkDone();
    const busy = performance.now() - since;
    const wait = Math.max(interval - busy, busy * (1 / TEST_DUTY - 1));
    if (wait > 0) await new Promise((done) => setTimeout(done, wait));
  }

  /**
   * Test access, see tools/shot.mjs. Under automation (navigator.webdriver) the page shows the bare
   * scene: no interface unless the address asks for it with ?ui, and the camera held at the start view
   * until real input or pin(false). look() holds it at the given view in the same way.
   *
   * Captures may share the machine with other work: advance() and play() are throttled (TEST_FPS frames a
   * second at most, the GPU busy TEST_DUTY of the time at most) and simulate exactly the same steps as
   * unthrottled, they just take longer in wall time. Both freeze the page's own loop: afterwards nothing moves or
   * draws until the next call, freeze(false) or a photo. For a picture: advance(s, 1) to fast-forward (it also lights
   * the campfire), look(), advance(0.02, 1), photo(). play() only where the visitor's frame matters (the physics
   * of thrown and carried things, spray, the lens under water), and briefly: every second of it is 60 drawn frames.
   */
  get debug(): Record<string, unknown> {
    const app = this;
    const device = app.gpu.device;
    return {
      app,
      /** The visitor's controls, null with ?still. */
      get controls() { return app.controls; },
      freeze: (on = true) => { app.frozen = on; },
      /**
       * Runs the simulation without drawing, in steps of 1/60 s and batches with rests between them; then the
       * sky's clock and the campfire follow the jump, and `frames` frames of the frozen world are drawn. The
       * plants take the state of the moment after the jump (Life.encode). Returns the world time.
       */
      advance: async (seconds: number, frames = 24) => {
        app.frozen = true;
        const batch = TEST_BATCH / 60;
        for (let left = seconds; left > 1e-6; left -= batch) {
          const since = performance.now();
          app.world.advance(Math.min(left, batch));
          await app.breathe(since, 0);
        }
        app.view.sky.update({ time: app.world.time });
        app.lightCamp(seconds);
        for (let i = 0; i < frames; i++) {
          const since = performance.now();
          app.view.render(1e-4, app.profiler);
          await app.breathe(since, 1000 / TEST_FPS);
        }
        await device.queue.onSubmittedWorkDone();
        return app.world.time;
      },
      /**
       * Runs simulation and drawing together, frame by frame as a visitor sees it: `seconds` of world time in
       * steps of `dt`, each one drawn. Throttled to TEST_FPS frames a second of wall time. Returns the world time.
       */
      play: async (seconds: number, dt = 1 / 60) => {
        app.frozen = true;
        for (let t = 0; t < seconds; t += dt) {
          const since = performance.now();
          app.update(dt);
          // As in a running page the GPU stays at most a few frames behind, and its answers reach the physics.
          await app.physics.probes.settled(2);
          await app.breathe(since, 1000 / TEST_FPS);
        }
        await device.queue.onSubmittedWorkDone();
        return app.world.time;
      },
      /** Drops a loose stone, `size` m along its longest side, at x, y, z; optional velocity. Returns its body number. */
      drop: (x: number, y: number, z: number, size = 0.25, vx = 0, vy = 0, vz = 0) => app.drop({ x, y, z }, size, { x: vx, y: vy, z: vz }),
      /** A stone of the spawn menu in front of the camera, see spawn(); spawns() lists the kinds. Returns its body number. */
      spawn: (id: string) => app.spawn(id),
      spawns: () => app.spawns,
      undoSpawn: () => app.undoSpawn(),
      /** Position, velocity, sinking and rest of a body, see Physics.bodyState. */
      body: (id: number) => app.physics.bodyState(id),
      /** Puts the camera there and holds it, see pin(). */
      look: (p: [number, number, number], t: [number, number, number], fov = 60) => {
        app.view.camera.position.set(...p);
        app.view.camera.fov = fov;
        app.view.camera.lookAt(new Vector3(...t));
        app.pin(true);
        app.view.post.cut();
        app.view.under.cut();
        app.photoMode.sync();
      },
      /** true holds the camera where it is, false lets the controls move it from there. */
      pin: (on = true) => app.pin(on),
      reset: () => app.reset(),
      photo: () => app.photo(),
      sun: (e: number, a: number) => app.setSun(e, a),
      set: (values: Record<string, never>) => app.settings.apply(values),
      strike: (azimuthDeg?: number, distanceM?: number) =>
        app.view.storm.strike(
          app.view.camera.position,
          azimuthDeg,
          distanceM,
          app.view.camera.getWorldDirection(app.forward),
          azimuthDeg === undefined,
        ),
      storm: app.view.storm,
      stats: () => ({
        scene: app.world.scene.id, quality: app.quality, scale: app.view.scale, gpu: app.gpuTime, time: app.world.time, steps: app.world.water.steps,
        ms: Object.fromEntries([...(app.profiler?.ms ?? [])].map(([k, v]) => [k, +v.toFixed(3)])),
        // cpu: ms of the last physics update and encode; latency: age of the GPU answers it works with, s.
        physics: { bodies: app.physics.bodyCount, awake: app.physics.activeCount, cpu: +app.physics.cpu.toFixed(3), latency: +app.physics.engine.latency.toFixed(3) },
        spray: { alive: app.view.spray.alive },
        // Sand in the air: shares of handfuls let go of, and their m³.
        sand: app.physics.sandBalls && { flying: app.physics.sandBalls.flight.flying, volume: app.physics.sandBalls.flight.volume },
        flora: app.flora?.stats(),
        under: { ...app.view.under.state, wet: app.view.under.wet, lens: app.view.under.lens.wet },
        audio: app.audio?.state ?? 'none',
        // The picture: internal size and how the adaptive resolution stands; sharpen 0..1.
        picture: {
          ...app.view.pixels, scale: +app.view.scale.toFixed(4), sharpen: app.view.post.sharpen, split: app.gpuSplit,
          governor: { on: app.governor.enabled, factor: app.governor.factor, target: app.governor.target, budget: +app.governor.budget.toFixed(3), display: +app.governor.refresh.toFixed(3), load: +app.governor.load.toFixed(3) },
        },
        visitor: app.controls && {
          driving: app.driving, mode: app.controls.state.mode, tool: app.controls.state.tool, carrying: app.controls.state.carrying,
          enabled: app.controls.enabled, paused: app.controls.paused, submersion: +app.controls.state.submersion.toFixed(3),
        },
        cpu: +app.frameCpu.toFixed(3),
      }),
    };
  }
}

function smooth(t: number): number {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
}

/** Triangles of a mesh, for the exact collision surface of a fixed rock. */
function surfaceOf(g: BufferGeometry): { vertices: ArrayLike<number>; indices: ArrayLike<number> } {
  const vertices = g.getAttribute('position').array;
  const index = g.getIndex();
  return { vertices, indices: index ? index.array : Uint32Array.from({ length: vertices.length / 3 }, (_, i) => i) };
}

/**
 * Beach balls as the ball tool makes them: a skin of six coloured gores with white caps, the shape for
 * the physics, and the instances that draw every ball the physics spawns.
 */
function beachBalls(view: View, world: World, physics: Physics): void {
  const skin = view.surfaces.solid({
    name: 'app_ball', params: '', args: {}, call: '',
    code: `fn app_ball(local: vec3f, p: vec3f, n: vec3f, data: vec4f, wet: f32, pixel: vec4f) -> Solid {
  let gore = u32(floor(fract(atan2(local.z, local.x) / 6.2831853 + 1.0) * 6.0)) % 6u;
  var colour = vec3f(0.78, 0.76, 0.70);
  if (gore == 0u) { colour = vec3f(0.62, 0.05, 0.04); }
  if (gore == 2u) { colour = vec3f(0.06, 0.16, 0.52); }
  if (gore == 4u) { colour = vec3f(0.75, 0.52, 0.06); }
  colour = mix(colour, vec3f(0.78, 0.76, 0.70), step(0.93, abs(local.y) / ${BALL_RADIUS.toFixed(2)}));
  return Solid(colour, n, mix(0.34, 0.12, wet), 0.04, 1.0);
}`,
  });
  const sphere = (w: number, h: number): SphereGeometry => new SphereGeometry(BALL_RADIUS, w, h);
  const lods = [mergeVertices(sphere(64, 40)), mergeVertices(sphere(28, 18))];
  physics.setBallShape(world.pool.addShape(lods, mergeVertices(new IcosahedronGeometry(BALL_RADIUS, 3).deleteAttribute('normal').deleteAttribute('uv'))));
  const balls = view.solids.add(new SolidSet(lods, skin, BALL_RADIUS, 16));
  physics.onSpawn = (_, body) => balls.add(body, [0, 1, 2 * BALL_RADIUS, 0]);
}

/** Scanned stones; the procedural stand-ins only if the files cannot be loaded. */
async function stones(view: View, scans: string[], onProgress: (fraction: number) => void): Promise<SolidAsset[]> {
  try {
    // Shells and wood only where the place names them (Scene.scans).
    const only = RockLibrary.ids.filter((id) => !/^(shell_|driftwood|branch_)/.test(id) || scans.includes(id));
    return rockAssets(await RockLibrary.load(view.renderer, { only: [...only, 'pebbles'], onProgress }), view.surfaces);
  } catch (e) {
    console.warn('[rocks] using stand-in stones:', e);
    return standinStones(view.surfaces);
  }
}

/** Measured once per graphics card and remembered, so the level does not change from visit to visit. */
async function autoQuality(gpu: Gpu, canvas: HTMLCanvasElement): Promise<QualityName> {
  const i = gpu.info;
  const card = [i.vendor, i.architecture, i.device, i.description].join('|');
  try {
    const saved = JSON.parse(localStorage.getItem(CHOICE_KEY) ?? 'null') as { card: string; name: QualityName } | null;
    if (saved && saved.card === card && saved.name in QUALITY) return saved.name;
  } catch { /* measure again */ }
  const dpr = Math.min(devicePixelRatio, 2);
  const software = /swiftshader|llvmpipe|basic render/i.test(card);
  const name = pickQuality(await measureGpu(gpu.device), canvas.clientWidth * canvas.clientHeight * dpr * dpr, software);
  try { localStorage.setItem(CHOICE_KEY, JSON.stringify({ card, name })); } catch { /* private mode */ }
  return name;
}
