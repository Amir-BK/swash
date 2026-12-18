/**
 * Frame graph. Raw passes and three.js passes alternate on one queue:
 * caustics, shadows -> opaque scene -> water on a copy of it -> spray -> post -> canvas.
 */
import {
  DepthTexture, FloatType, HalfFloatType, LinearFilter, Matrix4, NoToneMapping, PerspectiveCamera, RenderTarget,
  RGBAFormat, Scene, Vector2, Vector3, WebGPUCoordinateSystem, WebGPURenderer, type Object3D, type Texture,
} from 'three/webgpu';
import { ISLAND_CENTRE } from '../app/contracts.ts';
import type { Quality } from '../app/quality.ts';
import type { Gpu } from '../gpu/device.ts';
import type { Profiler } from '../gpu/profiler.ts';
import { wrapTexture, type PingPong } from '../gpu/textures.ts';
import { FarMap } from './FarMap.ts';
import type { World } from '../sim/World.ts';
import { Caustics } from './Caustics.ts';
import commonCode from './common.wgsl?raw';
import { createFoamTextures } from './foam/foamTextures.ts';
import { Frame } from './Frame.ts';
import { Surfaces, type SurfaceTextures } from './materials/surfaces.ts';
import { Patches } from './Patches.ts';
import { Post } from './post/Post.ts';
import { SandMaps } from './sand/SandMaps.ts';
import { Formations } from './sky/formations.ts';
import { Sky } from './sky/sky.ts';
import { Storm } from './sky/Storm.ts';
import { SkyOcclusion } from './SkyOcclusion.ts';
import { Solids } from './Solids.ts';
import { Spray } from './spray/Spray.ts';
import { SunShadow } from './SunShadow.ts';
import { Underwater } from './underwater/Underwater.ts';
import { split } from './wgsl.ts';

/** Optical properties of the water, shared by the views from above and below. */
export interface WaterLook {
  /** Absorption per metre for red, green, blue. */
  absorption: [number, number, number];
  /** Scattering per metre. */
  scattering: number;
  /** Colour of the scattered light. */
  tint: [number, number, number];
  /** How strongly stirred up sand clouds the water. */
  murk: number;
  caustics: number;
  /** Strength of the sun's path on the water, 1 = physical. A camera shows it far more reserved. */
  glitter: number;
}

/** Texture node value that follows a ping-pong pair. */
interface Swapped { pair: PingPong; a: Texture; b: Texture }

/** Direction of the wind that shaped the dry sand, radians in the xz plane. It stays when the weather changes. */
const PREVAILING = Math.PI / 3;

const halton = (i: number, b: number): number => { let f = 1, r = 0; for (; i > 0; i = Math.floor(i / b)) { f /= b; r += f * (i % b); } return r; };

/** A photo in the making, see src/app/photo/PhotoMode.ts: frames are drawn at this size into `target`, one sub-frame each. */
export interface ViewShot {
  width: number;
  height: number;
  /** In the canvas format; it receives the finished picture with the last sub-frame. */
  target: GPUTexture;
  index: number;
  count: number;
}

export class View {
  readonly renderer: WebGPURenderer;
  readonly scene = new Scene();
  readonly sea = new Scene();
  readonly camera = new PerspectiveCamera(60, 1, 0.05, 20000);
  readonly frame = new Frame();
  readonly caustics: Caustics;
  readonly shadow: SunShadow;
  readonly occlusion: SkyOcclusion;
  readonly post: Post;
  readonly sky: Sky;
  /** Cloud Lab's volumetric clouds around the place. */
  readonly formations: Formations;
  /** Real storms: overcast deck, 3D rain streaks, forked lightning, flash lighting and thunder timing. */
  readonly storm: Storm;
  readonly surfaces: Surfaces;
  /** The ground beyond the square baked at load, and the tops of the plants on it (world/flora writes them). */
  readonly farMap: FarMap;
  readonly solids = new Solids();
  /** Splashes, drops torn from the surf, drips and thrown sand. Stepped by the app after the simulation, drawn here. */
  readonly spray: Spray;
  /** GPU work of other modules after the sun shadow and before the scene, such as the plants. */
  readonly extras: { encode(encoder: GPUCommandEncoder, profiler?: Profiler): void }[] = [];
  /** The view from below the surface, the waterline across the lens and water on the glass. */
  readonly under: Underwater;
  /** Direction and illuminance of the light that casts the shadows, sun or moon. Follows `sky`. */
  readonly sun = new Vector3(0, 1, 0);
  readonly sunLight = new Vector3(5, 4, 3);
  readonly look: WaterLook = { absorption: [0.42, 0.075, 0.055], scattering: 0.06, tint: [0.35, 0.75, 0.72], murk: 1.6, caustics: 1, glitter: 0.25 };
  /** A campfire and the small lights of the night, written by world/camp every frame: frame_fire, frame_fireLight, frame_mood. */
  readonly camp = { fire: [0, 0, 0, 0] as [number, number, number, number], light: [0, 0, 0, 0] as [number, number, number, number], mood: [0, 0, 0, 0] as [number, number, number, number] };
  /** Internal resolution relative to the canvas. */
  scale: number;
  /** Set while the photo mode takes a picture: the frames go there instead of to the canvas. */
  shot: ViewShot | null = null;
  /**
   * The opaque pass, which the water refracts and mirrors, covers a band around the picture: rays
   * that the water bends out of the picture still find the bed they hit. Width of the band below, at
   * the sides and above, in picture heights, for a field of view of 60 degrees or more. Refraction
   * pulls towards the point below the eye, so most of it is needed below; the sides and the top only
   * catch what the waves bend outwards. A narrower lens magnifies the bends as much as the picture:
   * the band grows with it, up to `zoom` times, in steps of a half, so that zooming reallocates the
   * targets only a few times.
   */
  readonly guard = { below: 0.1, side: 0.03, above: 0.015, zoom: 3 };
  /** The step of the zoom that the band is drawn for. */
  private magnified = 1;
  private readonly context: GPUCanvasContext;
  private readonly patches: Patches;
  /** The opaque scene, with the band around the picture. */
  private readonly opaque: RenderTarget;
  /** The picture: the opaque scene within it, then the water on top. */
  private readonly wet: RenderTarget;
  /** The picture inside `opaque`: offset x, y and the size of `opaque`, in pixels. */
  private band: [number, number, number, number] = [0, 0, 1, 1];
  private readonly swapped: Swapped[] = [];
  private readonly prev = new Matrix4();
  private readonly _viewProj = new Matrix4();
  private readonly _jittered = new Matrix4();
  private readonly _invJittered = new Matrix4();
  private readonly _forward = new Vector3();
  private readonly _skyLvl: [number, number, number] = [0, 0, 0];
  private readonly _stormSun: [number, number, number] = [0, 0, 0];
  private index = 0;
  private resolving = false;
  private width = 0;
  private height = 0;

  static async create(gpu: Gpu, canvas: HTMLCanvasElement, world: World, quality: Quality, timing = false): Promise<View> {
    const renderer = new WebGPURenderer({ device: gpu.device, canvas: new OffscreenCanvas(1, 1) as never, antialias: false, reversedDepthBuffer: true, trackTimestamp: timing } as never);
    renderer.toneMapping = NoToneMapping;
    await renderer.init();
    return new View(gpu, renderer, canvas, world, quality);
  }

  private constructor(private readonly gpu: Gpu, renderer: WebGPURenderer, readonly canvas: HTMLCanvasElement, private readonly world: World, quality: Quality) {
    const { device } = gpu;
    this.renderer = renderer;
    this.scale = quality.scale;
    this.context = canvas.getContext('webgpu')!;
    const format = navigator.gpu.getPreferredCanvasFormat();
    this.context.configure({ device, format, alphaMode: 'opaque' });
    this.camera.coordinateSystem = WebGPUCoordinateSystem;
    (this.camera as unknown as { _reversedDepth: boolean })._reversedDepth = true;

    const target = (name: string): RenderTarget => {
      const depthTexture = new DepthTexture(4, 4, FloatType);
      depthTexture.name = `${name}.depth`;
      const rt = new RenderTarget(4, 4, { type: HalfFloatType, format: RGBAFormat, minFilter: LinearFilter, magFilter: LinearFilter, depthTexture, generateMipmaps: false, count: 2 });
      rt.textures[0].name = `${name}.color`;
      rt.textures[1].name = `${name}.motion`;
      return rt;
    };
    this.opaque = target('opaque');
    this.wet = target('wet');
    this.patches = new Patches({ resolution: quality.patch, baseSize: 1.6, baseRange: 5, levels: 14, top: world.scene.top });
    const land = this.patches.createSet(world.scene.reach);
    const water = this.patches.createSet();
    this.caustics = new Caustics(device, quality.caustics, quality.causticGrid, {
      surface: world.water.surface, slope: world.water.slope, sandHeight: world.sand.height.read,
      rippleCode: `@group(0) @binding(8) var oceanSlope: texture_2d_array<f32>;
@group(0) @binding(9) var oceanSmp: sampler;
${world.waves.wgsl}
fn caustic_ripple(xz: vec2f, depth: f32) -> vec2f {
  return ocean_slope_at(oceanSlope, oceanSmp, xz, 1.4 * P.extent / f32(P.grid), ocean_attenuation(depth, 0.0, 1.0));
}`, rippleBindings: { oceanSlope: world.waves.slope, oceanSmp: world.waves.sampler },
    });
    // The waterline on the lens has to agree with the vertex stage of the water mesh near the eye:
    // the smooth surface of the simulation plus the wind waves, shifted sideways where the water is deep.
    this.under = new Underwater(device, { surface: world.water.surface, flow: world.water.flow, foam: world.water.foam, sandHeight: world.sand.height, caustics: this.caustics }, {
      level: {
        code: `@group(0) @binding(24) var oceanMove: texture_2d_array<f32>;
@group(0) @binding(25) var oceanSmp: sampler;
${world.waves.wgsl}
${split(commonCode, 'sample_smooth').fn}
fn under_level(xz: vec2f, water: vec2f) -> f32 {
  let w = sample_smooth(surf, smp, xz / DOMAIN_SIZE + 0.5).xy;
  let keep = ocean_attenuation(w.y, 0.0, 1.0);
  let k = smoothstep(0.35, 1.0, w.y);
  var p = xz;
  for (var i = 0; i < 2; i++) { p = xz - ocean_displace(oceanMove, oceanSmp, p, 0.004, keep).xz * k; }
  return w.x + ocean_displace(oceanMove, oceanSmp, p, 0.004, keep).y;
}`,
        bindings: { oceanMove: world.waves.displacement.createView({ dimension: '2d-array' }) as never, oceanSmp: world.waves.sampler },
      },
    });
    // What bed_plain() in materials/sand.wgsl draws: wet sand.
    this.under.bed = [0.18, 0.125, 0.077];
    this.shadow = new SunShadow(device, quality.shadow, world.pool);
    const shadowMap = wrapTexture(this.shadow.texture);
    this.occlusion = new SkyOcclusion(device, quality.water >= 1024 ? 1024 : 512, world.solids.texture);

    this.sky = new Sky(device, { reflectionSize: quality.water >= 1536 ? 512 : 256 });
    this.formations = new Formations(device, this.sky);
    this.storm = new Storm(device);

    const maps = new SandMaps(device, { size: quality.sand >= 2048 ? 2048 : 1024 });
    const foam = createFoamTextures(device, { size: quality.water >= 1536 ? 2048 : 1024 });
    this.spray = new Spray(device);
    const grain = (x: GPUTexture): Texture => wrapTexture(x, { wrap: 'repeat', anisotropy: 8 });

    const pair = (p: PingPong): Texture => {
      const s: Swapped = { pair: p, a: wrapTexture(p.a), b: wrapTexture(p.b) };
      this.swapped.push(s);
      return p.read === p.a ? s.a : s.b;
    };
    const surface = wrapTexture(world.water.surface);
    const farMap = (this.farMap = new FarMap(device, world.scene));
    const textures: SurfaceTextures = {
      surface, slope: wrapTexture(world.water.slope), flow: wrapTexture(world.water.flow), foam: pair(world.water.foam), drift: pair(world.water.drift), damp: pair(world.water.damp),
      sandHeight: pair(world.sand.height), sandState: pair(world.sand.state), caustics: wrapTexture(this.caustics.texture), shadow: shadowMap, occlusion: wrapTexture(this.occlusion.texture),
      skyView: wrapTexture(this.sky.view), skyMap: wrapTexture(this.sky.reflection), skyData: wrapTexture(this.sky.parameters, { filter: 'nearest' }), cirrus: wrapTexture(this.sky.cirrus, { wrap: 'repeat' }), formations: wrapTexture(this.sky.formations, { wrap: 'repeat' }),
      sandMaps: {
        grainColor: grain(maps.grainColor), grainShape: grain(maps.grainShape), detailColor: grain(maps.detailColor), detailShape: grain(maps.detailShape),
        noiseMap: grain(maps.noise), rippleMap: grain(maps.ripple),
      },
      foamMaps: { lace: grain(foam.lace), raft: grain(foam.raft), dome: grain(foam.dome), response: grain(foam.response) },
      landing: wrapTexture(this.spray.landing.texture),
      sandDetail: wrapTexture(world.sand.detail.texture, { wrap: 'repeat' }),
      farGround: wrapTexture(farMap.ground), farPoint: wrapTexture(farMap.ground, { filter: 'nearest' }), farCanopy: wrapTexture(farMap.canopy, { filter: 'nearest' }),
      scene: this.opaque.texture, sceneDepth: this.opaque.depthTexture!, linear: surface,
      oceanMove: wrapTexture(world.waves.displacement, { wrap: 'repeat' }), oceanSlope: wrapTexture(world.waves.slope, { wrap: 'repeat', anisotropy: 16 }),
    };
    this.surfaces = new Surfaces(this.frame, this.patches, textures, world.waves.wgsl, world.scene);
    this.scene.add(this.surfaces.sand(land.geometry), this.surfaces.sky(), this.solids.group);
    this.sea.add(this.surfaces.water(water.geometry));
    this.post = new Post(device, format);
  }

  /**
   * Compiles the pipelines of everything three.js draws, asynchronously (on Dawn's worker threads, see
   * gpu/kernel.ts), before the first frame. Objects outside the first view count too, and those hidden until
   * they have something to draw (the plants' levels of detail), so that turning around later compiles nothing.
   */
  async compile(): Promise<void> {
    this.resize();
    const culled: Object3D[] = [];
    const hidden: Object3D[] = [];
    for (const root of [this.scene, this.sea]) {
      root.traverse((o) => {
        if (o.frustumCulled) { culled.push(o); o.frustumCulled = false; }
        if (!o.visible) { hidden.push(o); o.visible = true; }
      });
    }
    try {
      this.renderer.setRenderTarget(this.opaque);
      await this.renderer.compileAsync(this.scene, this.camera);
      this.renderer.setRenderTarget(this.wet);
      await this.renderer.compileAsync(this.sea, this.camera);
    } finally {
      this.renderer.setRenderTarget(null);
      for (const o of culled) o.frustumCulled = true;
      for (const o of hidden) o.visible = false;
    }
  }

  private raw(t: Texture): GPUTexture { return (this.renderer.backend as unknown as { get(t: Texture): { texture: GPUTexture } }).get(t).texture; }

  private resize(): void {
    const { shot } = this;
    // A photo is drawn at its own size and at full resolution; sub-frames take the place of the upscaling.
    const w = shot ? shot.width : Math.max(1, this.canvas.width);
    const h = shot ? shot.height : Math.max(1, this.canvas.height);
    const scale = shot ? 1 : this.scale;
    const iw = Math.max(1, Math.round(w * scale));
    const ih = Math.max(1, Math.round(h * scale));
    const { below, side, above, zoom } = this.guard;
    // Magnification against 60 degrees, in steps of a half. A lens that rests near the middle between
    // two steps keeps the one it has.
    const most = Math.max(zoom, 1);
    const want = Math.min(Math.max(Math.tan(Math.PI / 6) / Math.tan((this.camera.fov * Math.PI) / 360), 1), most);
    if (Math.abs(want - this.magnified) > 0.35 || this.magnified > most) this.magnified = Math.min(Math.round(want * 2) / 2, most);
    const k = this.magnified * ih;
    const left = Math.ceil(side * k);
    const top = Math.ceil(above * k);
    const band: [number, number, number, number] = [left, top, iw + 2 * left, ih + top + Math.ceil(below * k)];
    if (w === this.width && h === this.height && iw === this.wet.width && ih === this.wet.height && band.every((v, i) => v === this.band[i])) return;
    this.width = w;
    this.height = h;
    this.band = band;
    this.camera.aspect = w / h;
    this.wet.setSize(iw, ih);
    this.opaque.setSize(band[2], band[3]);
    for (const rt of [this.opaque, this.wet]) this.renderer.initRenderTarget(rt);
    this.post.resize(w, h, shot ? h / Math.max(1, this.canvas.height) : 1);
  }

  /** `dt`: seconds of world time since the last frame, which the surfaces turn into motion. */
  private uniforms(dt: number, jitter: [number, number], viewProj: Matrix4, invViewProj: Matrix4): void {
    const { frame: f, world, camera, shadow, caustics, storm, formations } = this;
    f.set('eye', camera.position, world.time);
    if (formations.shadeDirty) {
      const shade = formations.shade;
      for (let i = 0; i < shade.length; i += 4) f.item('cloud', i >> 2, shade[i], shade[i + 1], shade[i + 2], shade[i + 3]);
      formations.shadeDirty = false;
    }
    f.set('weather', storm.overcast, storm.rain, storm.wetness, formations.shadeActive ? 1 : 0);
    f.set('lightning', storm.boltDir[0], storm.boltDir[1], storm.boltDir[2], storm.flashLux);
    f.set('sun', this.sun, world.water.driftMix);
    f.set('sunLight', this.sunLight, world.water.seaLevel);
    f.set('grid', world.water.size, world.sand.size, 1, this.index);
    f.set('view', this.wet.width, this.wet.height, Math.tan((camera.fov * Math.PI) / 360), camera.aspect);
    f.set('guard', ...this.band);
    f.set('caustic', caustics.centre[0], caustics.centre[1], caustics.shear[0], caustics.shear[1]);
    f.set('caustic2', caustics.extent, this.look.caustics, this.under.state.amount, this.under.state.depth);
    f.set('shadow', shadow.extents[0], shadow.extents[1], (2 * shadow.extents[0]) / shadow.size);
    f.set('water', ...this.look.absorption, this.look.scattering);
    f.set('scatter', ...this.look.tint, this.look.murk);
    f.set('look', this.look.glitter, 0, 0, 0);
    f.set('lens', camera.near, camera.far, dt);
    const mist = storm.rain * 0.0045;
    f.set('haze', this.sky.extinction[0] + mist, this.sky.extinction[1] + mist, this.sky.extinction[2] + mist, world.waves.travel);
    f.set('landing', ...this.spray.landing.window);
    const sw = world.sand.detail.window;
    f.set('sandWindow', sw[0], sw[1], sw[2], sw[3]);
    f.set('underAbsorb', ...this.under.absorption, 0);
    f.set('underScatter', ...this.under.scattering, this.under.murk);
    f.set('underBed', ...this.under.bed, 0);
    f.set('fire', ...this.camp.fire);
    f.set('fireLight', ...this.camp.light);
    f.set('mood', ...this.camp.mood);
    f.set('wind', Math.cos(PREVAILING), Math.sin(PREVAILING), Math.cos(world.swell.swell.direction), Math.sin(world.swell.swell.direction));
    const oc = storm.overcast;
    const dim = 1 - 0.58 * oc;
    const tintR = dim * (1 - 0.12 * oc);
    const tintG = dim * (1 - 0.06 * oc);
    const tintB = dim * (1 + 0.06 * oc);
    const fl = storm.flashLux;
    const flR = fl * 0.76, flG = fl * 0.86, flB = fl * 1.0;
    const [bx, by, bz] = storm.boltDir;
    const a = this.sky.ambient.irradiance;
    for (let i = 0; i < 9; i++) {
      let r = a[i * 4] * tintR;
      let g = a[i * 4 + 1] * tintG;
      let b = a[i * 4 + 2] * tintB;
      if (fl > 0) {
        if (i === 0) { r += flR * 0.35; g += flG * 0.35; b += flB * 0.35; }
        else if (i === 1) { r += flR * 0.55 * by; g += flG * 0.55 * by; b += flB * 0.55 * by; }
        else if (i === 2) { r += flR * 0.55 * bz; g += flG * 0.55 * bz; b += flB * 0.55 * bz; }
        else if (i === 3) { r += flR * 0.55 * bx; g += flG * 0.55 * bx; b += flB * 0.55 * bx; }
      }
      f.item('ambient', i, r, g, b);
    }
    f.set('tail', ...(world.waves.tail as unknown as [number, number, number, number]));
    // The swell for sea_at() in ocean/seaSample.ts, with the phases of this moment.
    const sea = world.swell.pack(world.time, world.water.swellGain);
    f.set('swell', ...ISLAND_CENTRE, ...sea.heading);
    for (let i = 0; i < sea.wave.length / 4; i++) {
      f.item('swellWave', i, sea.wave[4 * i], sea.wave[4 * i + 1], sea.wave[4 * i + 2], sea.wave[4 * i + 3]);
      f.item('swellAmp', i, sea.amp[4 * i], sea.amp[4 * i + 1], sea.amp[4 * i + 2], sea.amp[4 * i + 3]);
    }
    f.matrix('viewProj', viewProj);
    f.matrix('invViewProj', invViewProj);
    f.matrix('shadow0', shadow.matrices[0]);
    f.matrix('shadow1', shadow.matrices[1]);
    void jitter;
  }

  /** Takes over the light of the sky. At the moment of change both lights are below the glow, and at zero. */
  private relight(): void {
    const { direction: d, illuminance: e } = this.sky.key;
    this.sun.set(d[0], Math.max(d[1], 0.015), d[2]).normalize();
    const keep = 1 - this.storm.overcast * 0.92;
    this.sunLight.set(e[0] * keep, e[1] * keep, e[2] * keep);
  }

  /**
   * `dt`: real seconds since the last frame, for the eye's adaptation. `step`: seconds of world time since
   * the last frame, for motion, drops and specks; less than `dt` in slow motion, 0 while time stands still.
   */
  render(dt: number, profiler?: Profiler, step = dt): void {
    this.resize();
    const { shot } = this;
    const { camera, renderer, world, gpu } = this;
    const { device } = gpu;
    const w = this.wet.width;
    const h = this.wet.height;
    const [left, top, bandWidth, bandHeight] = this.band;
    camera.clearViewOffset();
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    const viewProj = this._viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    // The opaque pass sees the band around the picture too: the same pixels, more of them.
    camera.setViewOffset(w, h, -left, -top, bandWidth, bandHeight);
    camera.updateProjectionMatrix();
    this.patches.update(camera, true);
    // The sub-frames of a photo spread over the pixel, as a camera's anti-aliasing would.
    const phase = shot ? shot.index + 1 : (this.index % 16) + 1;
    const jitter: [number, number] = [halton(phase, 2) - 0.5, halton(phase, 3) - 0.5];
    camera.setViewOffset(w, h, jitter[0], jitter[1], w, h);
    camera.updateProjectionMatrix();
    const jittered = this._jittered.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const invJittered = this._invJittered.copy(jittered).invert();
    camera.setViewOffset(w, h, jitter[0] - left, jitter[1] - top, bandWidth, bandHeight);
    camera.updateProjectionMatrix();
    for (const s of this.swapped) {
      const [now, old] = s.pair.read === s.pair.a ? [s.a, s.b] : [s.b, s.a];
      for (const n of this.surfaces.nodes) if (n.value === old) n.value = now;
    }
    this.solids.update(camera, h);

    this.relight();
    const pre = device.createCommandEncoder({ label: 'view.pre' });
    this.formations.frame();
    this.sky.encode(pre, profiler);
    const forward = camera.getWorldDirection(this._forward);
    world.waves.encode(pre, world.time, profiler);
    const causticsActive = this.look.caustics > 0 && (this.sunLight.x + this.sunLight.y + this.sunLight.z) > 0.015 && this.sun.y > 0.005;
    this.caustics.encode(pre, this.sun, { x: camera.position.x + forward.x * 8, z: camera.position.z + forward.z * 8 }, world.time, world.water.seaLevel, profiler, causticsActive);
    this.shadow.encode(pre, this.sun, camera.position, forward, world.sand.height.read, world.sand.detail, profiler);
    for (const x of this.extras) x.encode(pre, profiler);
    this.occlusion.encode(pre, world.sand.height.read, profiler);
    this.under.begin(pre, {
      camera, jitter, width: w, height: h, outWidth: this.width, outHeight: this.height, sceneOffset: [left, top], sun: this.sun, sunLight: this.sunLight,
      skyLight: this.skyLevel(), seaLevel: world.water.seaLevel, time: world.time, dt: step,
    }, profiler);
    device.queue.submit([pre.finish()]);

    this.uniforms(step, jitter, jittered, invJittered);
    renderer.setClearColor(0x000000, 0);
    renderer.autoClear = true;
    renderer.autoClearColor = true;
    renderer.setRenderTarget(this.opaque);
    renderer.render(this.scene, camera);

    // The picture out of the band, and the water drawn onto it for the picture alone.
    const copy = device.createCommandEncoder({ label: 'view.copy' });
    for (const i of [0, 1]) copy.copyTextureToTexture({ texture: this.raw(this.opaque.textures[i]), origin: { x: left, y: top } }, { texture: this.raw(this.wet.textures[i]) }, [w, h]);
    device.queue.submit([copy.finish()]);
    camera.setViewOffset(w, h, jitter[0], jitter[1], w, h);
    camera.updateProjectionMatrix();
    renderer.autoClearColor = false;
    renderer.setRenderTarget(this.wet);
    renderer.render(this.sea, camera);
    renderer.setRenderTarget(null);

    const post = device.createCommandEncoder({ label: 'view.post' });
    // Onto the finished water image, before anything that filters over time.
    if (this.spray.active) this.drawSpray(post, jittered, profiler);
    const depthScene = this.raw(this.opaque.depthTexture!);
    const depthWater = this.raw(this.wet.depthTexture!);
    if (this.storm.active) {
      this._stormSun[0] = this.sunLight.x; this._stormSun[1] = this.sunLight.y; this._stormSun[2] = this.sunLight.z;
      this.storm.draw(post, {
        color: this.raw(this.wet.texture), motion: this.raw(this.wet.textures[1]),
        depthScene, depthWater, sceneOffset: [left, top],
      }, jittered, camera.position, camera.fov, {
        ambient: this.skyLevel(), sunLight: this._stormSun, seaLevel: world.water.seaLevel,
      }, this.under.state.amount, profiler);
    }
    if (this.index === 0) this.prev.copy(viewProj);
    // Water between the lens and what was drawn; returns the input while the camera is dry.
    const color = this.under.encodeMedium(post, { color: this.raw(this.wet.texture), depthScene, depthWater }, profiler);
    const { under } = this;
    const overlay = under.wet || under.lens.wet ? (e: GPUCommandEncoder, image: GPUTexture) => under.encodeOverlay(e, image, { depthScene, depthWater }, profiler) : undefined;
    const target = shot ? shot.target.createView() : this.context.getCurrentTexture().createView();
    this.post.encode(post, target, { color, depthScene, sceneOffset: [left, top], depthWater, motion: this.raw(this.wet.textures[1]) },
      { viewProj, prevViewProj: this.prev, invViewProjJittered: invJittered, jitter, near: camera.near, far: camera.far }, dt, world.time, profiler, overlay,
      shot ? { index: shot.index, count: shot.count } : undefined);
    const done = profiler?.endFrame(post);
    device.queue.submit([post.finish()]);
    done?.();
    this.under.submitted();
    this.post.submitted();
    this.prev.copy(viewProj);
    this.index++;
    if (profiler && !this.resolving) {
      this.resolving = true;
      void renderer.resolveTimestampsAsync('render').then((ms) => { this.resolving = false; if (ms) profiler.note('scene', ms); }, () => { this.resolving = false; });
    }
  }

  /** Irradiance of the sky on level ground, frame_ambient((0, 1, 0)) = c0 + c1 - c6 - c8. */
  private skyLevel(): [number, number, number] {
    const a = this.sky.ambient.irradiance;
    const oc = this.storm.overcast;
    const dim = 1 - 0.58 * oc;
    const out = this._skyLvl;
    out[0] = Math.max(a[0] + a[4] - a[24] - a[32], 0) * dim * (1 - 0.12 * oc);
    out[1] = Math.max(a[1] + a[5] - a[25] - a[33], 0) * dim * (1 - 0.06 * oc);
    out[2] = Math.max(a[2] + a[6] - a[26] - a[34], 0) * dim * (1 + 0.06 * oc);
    return out;
  }

  /** `jittered`: the matrix the targets were drawn with. */
  private drawSpray(encoder: GPUCommandEncoder, jittered: Matrix4, profiler?: Profiler): void {
    const level = this.skyLevel();
    this.spray.draw(encoder, {
      color: this.raw(this.wet.texture), motion: this.raw(this.wet.textures[1]), depthScene: this.raw(this.opaque.depthTexture!), sceneOffset: [this.band[0], this.band[1]],
      depthWater: this.raw(this.wet.depthTexture!),
    }, { viewProj: jittered, position: this.camera.position }, {
      sun: this.sun, illuminance: [this.sunLight.x, this.sunLight.y, this.sunLight.z], ambient: level,
      shadow: { texture: this.shadow.texture, matrices: this.shadow.matrices, extents: this.shadow.extents },
    }, profiler);
  }

  get size(): Vector2 { return new Vector2(this.width, this.height); }

  /** The size the picture is drawn at before the post upscales it to the canvas, as of the last frame. */
  get pixels(): { width: number; height: number } { return { width: this.wet.width, height: this.wet.height }; }
}
