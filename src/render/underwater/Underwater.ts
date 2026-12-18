/**
 * The world below the surface, the moment of crossing it, and the lens.
 *
 *   const under = new Underwater(device, sources, { level });
 *   each frame:
 *     under.begin(encoder, view, profiler);                       // gating, probe, particles, film
 *     color = under.encodeMedium(encoder, { color, depthScene, depthWater }, profiler);   // before the temporal resolve
 *     image = under.encodeOverlay(encoder, image, { depthScene, depthWater }, profiler);  // after it
 *     queue.submit(...); under.submitted();
 *
 * Each call returns its input untouched when there is nothing to do.
 */
import { Matrix4, Vector3, WebGPUCoordinateSystem } from 'three/webgpu';
import type { Profiler } from '../../gpu/profiler.ts';
import { makeTexture } from '../../gpu/textures.ts';
import { createFrame, type UnderFrame } from './frame.ts';
import { Lens } from './Lens.ts';
import { Medium, PLAIN_LEVEL, type MediumTargets } from './Medium.ts';
import { waterOptics, type Rgb, type WaterOptics } from './optics.ts';
import { Particles, type BubbleCloud } from './Particles.ts';
import type { LevelHook, Submersion, UnderwaterSources, UnderwaterView } from './types.ts';

/** Age of the readback in seconds that the gate allows for. */
const LATENCY = 0.06;
/** Fastest the surface is expected to rise in m/s. */
const SURGE = 1.4;
/** A camera faster than this in m/s has been put somewhere else. */
const LEAP = 15;

export interface UnderwaterOptions { level?: LevelHook }

export class Underwater {
  /** Colour of the water, see optics.ts. Assign or edit at any time. */
  optics: WaterOptics = waterOptics();
  /** Mean reflectance of the sea bed, lights the water from below and fills the mirror outside the picture. */
  bed: Rgb = [0.34, 0.27, 0.185];
  /** Strength of the light shafts, 1 = physical. */
  shafts = 1;
  /** Strength of clouds of sand and bubbles from Water.foam, 0 = off. */
  murk = 1;
  /** Height of the meniscus in pixels at 1080 lines. */
  lineWidth = 12;
  /** Strength of the caustics in the shafts, the specks and the mirrored bed; the view's look.caustics. */
  causticGain = 1;

  readonly state: Submersion = { amount: 0, depth: -10, level: 0, water: 0 };
  /** Whether the passes before the temporal resolve run this frame. */
  wet = false;
  /** Bubbles when the camera breaks through the surface. */
  autoBubbles = true;
  /** Drifting specks in the water. */
  motes = true;
  /** Water on the glass after surfacing and from spray. */
  readonly lens: Lens;

  private readonly frame: UnderFrame;
  private readonly medium: Medium;
  private readonly particles: Particles;
  private overlay: GPUTexture | null = null;
  /** Submerged share of the last fresh reading; NaN right after a cut. */
  private wasUnder = Number.NaN;
  /** Frame of the last camera cut: readings taken before it describe another place. */
  private cutAt = 0;
  private cutNext = false;
  /** Slope of the water at the eye, from the last reading. */
  private readonly tilt: [number, number] = [0, 0];
  private readonly lastEye = new Vector3();
  private readonly viewProj = new Matrix4();
  private readonly _invWorld = new Matrix4();
  private readonly _right = new Vector3();
  private readonly _up = new Vector3();
  private readonly _forward = new Vector3();
  private readonly _corner = new Vector3();
  private readonly _eye4 = [0, 0, 0, 0];
  private readonly _corner4 = [0, 0, 0, 0];
  private readonly _right4 = [0, 0, 0, 0];
  private readonly _down4 = [0, 0, 0, 0];
  private readonly _fwd4 = [0, 0, 0, 0];
  private readonly _sun4 = [0, 0, 0, 0];
  private readonly _sunlight4 = [0, 0, 0, 0];
  private readonly _skylight4 = [0, 0, 0, 0];
  private readonly _absorb4 = [0, 0, 0, 0];
  private readonly _scatter4 = [0, 0, 0, 0];
  private readonly _bed4 = [0, 0, 0, 0];
  private readonly _caustic4 = [0, 0, 0, 0];
  private readonly _size2 = [0, 0];
  private readonly _outSize2 = [0, 0];
  private readonly _offset2 = [0, 0];
  private readonly after: (() => void)[] = [];
  private index = 0;
  private view!: UnderwaterView;

  constructor(private readonly device: GPUDevice, private readonly src: UnderwaterSources, options: UnderwaterOptions = {}) {
    this.frame = createFrame(device);
    const level = options.level ?? PLAIN_LEVEL;
    this.medium = new Medium(device, this.frame, src, level);
    this.particles = new Particles(device, this.frame, src, this.medium, level);
    this.lens = new Lens(device, this.frame, this.medium);
  }

  /**
   * The camera was put somewhere else (teleport, preset, editor): readings of the old place and
   * water on the glass are dropped at the next begin(). Moves faster than 15 m/s count as cuts anyway.
   */
  cut(): void {
    this.cutNext = true;
  }

  /** Decides what runs this frame. Call once per frame before the other passes. */
  begin(encoder: GPUCommandEncoder, view: UnderwaterView, profiler?: Profiler): void {
    this.view = view;
    const eye = view.camera.position;
    const moved = eye.distanceTo(this.lastEye);
    const jump = this.index === 0 || this.cutNext || moved > Math.max(0.5, LEAP * Math.max(view.dt, 1 / 60));
    this.cutNext = false;
    if (jump) {
      this.cutAt = this.index;
      this.wasUnder = Number.NaN;
      Object.assign(this.state, { amount: 0, depth: view.seaLevel - eye.y, level: view.seaLevel, water: 0 });
      this.tilt[0] = this.tilt[1] = 0;
    }
    const known = this.read();
    const speed = jump ? 0 : moved / Math.max(view.dt, 1e-3);
    // Distance of the lens corners from the eye, plus how far water and eye can have moved since the last reading.
    const tan = Math.tan((view.camera.fov * Math.PI) / 360);
    const lens = view.camera.near * Math.hypot(1, tan, tan * view.camera.aspect);
    const margin = lens + 0.03 + LATENCY * (speed + SURGE);
    const level = known ? this.state.level : view.seaLevel;
    const above = eye.y - level;
    const near = above < (known ? 0.9 : 1.6) + speed * LATENCY;
    this.wet = known ? above < margin && (this.state.water > 0.01 || above < 0) : near;
    this.upload(view);
    if (near) this.later(this.medium.probe(encoder, this.index, profiler));
    else Object.assign(this.state, { amount: 0, depth: -Math.max(above, 0.2) });
    this.plunge(view, known);
    if (this.wet || this.particles.hasBubbles) this.particles.simulate(encoder, view.dt, this.wet && known && this.state.depth > 0 ? eye : null, profiler);
    if (jump) this.lens.clear();
    // The glass only reacts to readings of this place; the drops follow the waterline on the CPU.
    this.lens.simulate(encoder, view.camera, view.dt, view.time, known ? this.state.amount : 0, known && this.wet && this.state.depth < margin, near, known && near ? (u, v) => this.lineAt(u, v) : null, profiler);
    this.lastEye.copy(eye);
    this.index++;
  }

  /** Water in front of the lens. Call after the water surface has been drawn, before the temporal resolve. */
  encodeMedium(encoder: GPUCommandEncoder, targets: MediumTargets, profiler?: Profiler): GPUTexture {
    return this.wet ? this.medium.encode(encoder, targets, profiler) : targets.color;
  }

  /** Particles, bubbles and the wet lens. Call with the resolved picture, before exposure, bloom and tone curve. */
  encodeOverlay(encoder: GPUCommandEncoder, image: GPUTexture, depths: { depthScene: GPUTexture; depthWater: GPUTexture }, profiler?: Profiler): GPUTexture {
    let out = image;
    if (this.wet && (this.motes || this.particles.hasBubbles)) {
      const { width, height } = image;
      if (this.overlay?.width !== width || this.overlay.height !== height) {
        this.overlay?.destroy();
        this.overlay = makeTexture(this.device, { label: 'under.overlay', width, height, format: 'rgba16float', renderable: true });
      }
      encoder.copyTextureToTexture({ texture: image }, { texture: this.overlay }, [width, height]);
      this.particles.draw(encoder, this.overlay.createView(), image, depths, this.motes, profiler);
      out = this.overlay;
    }
    return this.lens.wet ? this.lens.encode(encoder, out, profiler) : out;
  }

  /** Air in the water: after a dive, a splash, a stone thrown in. Units are metres and m/s. */
  addBubbles(cloud: BubbleCloud): void { this.particles.addBubbles(cloud); }

  /** Spray on the glass, 0 = nothing .. 1 = a wave breaking next to the head. */
  addSpray(amount: number): void { this.lens.addSpray(amount); }

  /** Call after queue.submit() of the encoders above. */
  submitted(): void {
    for (const f of this.after.splice(0)) f();
  }

  /** Same light in the water as from above: pass these to under_medium() in the water material. */
  get absorption(): Rgb { return this.optics.absorption; }
  get scattering(): Rgb { return this.optics.scattering; }

  /** Air that the visitor drags along when the head goes under. */
  private plunge(view: UnderwaterView, known: boolean): void {
    if (!known) return;
    const now = this.state.amount;
    const eye = view.camera.position;
    // NaN after a cut: a camera that is put into the water does not dive.
    if (this.autoBubbles && this.wasUnder < 0.5 && now >= 0.5) {
      const fall = Math.min(Math.max((this.lastEye.y - eye.y) / Math.max(view.dt, 1e-3), 0), 5);
      const ahead = new Vector3(0, 0, -1).applyQuaternion(view.camera.quaternion).setY(0).normalize();
      const force = Math.min(1, 0.15 + fall / 2.5);
      for (const [far, radius, share] of [[0.45, 0.32, 0.5], [0.12, 0.25, 0.3], [0.9, 0.5, 0.2]]) {
        this.addBubbles({
          x: eye.x + ahead.x * far, y: eye.y - 0.12 - 0.2 * force, z: eye.z + ahead.z * far, radius, count: 900 * force * share,
          vx: ahead.x * 0.25, vy: -0.5 - 0.5 * fall, vz: ahead.z * 0.25, spread: 0.35 + 0.5 * force, smallest: 0.00025, largest: 0.003 + 0.005 * force,
        });
      }
    }
    this.wasUnder = now;
  }

  /** Height of a point of the glass above the water in metres, from the last reading. */
  private lineAt(u: number, v: number): number {
    const { camera: cam } = this.view;
    const e = cam.matrixWorld.elements;
    const tan = Math.tan((cam.fov * Math.PI) / 360);
    const a = (u * 2 - 1) * tan * cam.aspect * cam.near;
    const b = (1 - v * 2) * tan * cam.near;
    const dx = e[0] * a + e[4] * b - e[8] * cam.near;
    const dy = e[1] * a + e[5] * b - e[9] * cam.near;
    const dz = e[2] * a + e[6] * b - e[10] * cam.near;
    return cam.position.y + dy - this.state.level - this.tilt[0] * dx - this.tilt[1] * dz;
  }

  private later(f: (() => void) | null): void { if (f) this.after.push(f); }

  /** Takes over the latest reading if it was taken after the last cut. */
  private read(): boolean {
    const { latest, latestTag } = this.medium.readback;
    if (!latest || latestTag < this.cutAt) return false;
    const f = new Float32Array(latest);
    Object.assign(this.state, { level: f[0], depth: f[1], amount: f[2], water: f[5] });
    this.tilt[0] = f[8];
    this.tilt[1] = f[9];
    return true;
  }

  private upload(view: UnderwaterView): void {
    const { camera: cam, width, height } = view;
    const e = cam.matrixWorld.elements;
    const tan = Math.tan((cam.fov * Math.PI) / 360);
    const right = this._right.set(e[0], e[1], e[2]).multiplyScalar(tan * cam.aspect);
    const up = this._up.set(e[4], e[5], e[6]).multiplyScalar(tan);
    const forward = this._forward.set(-e[8], -e[9], -e[10]);
    const corner = this._corner.copy(forward).sub(right).add(up);
    // Unjittered, reversed depth, built here so that the projection state of the camera does not matter.
    const { near, far } = cam;
    const t = near * tan;
    this.viewProj.makePerspective(-t * cam.aspect, t * cam.aspect, t, -t, near, far, WebGPUCoordinateSystem, true);
    this.viewProj.multiply(this._invWorld.copy(cam.matrixWorld).invert());
    const { caustics } = this.src;
    const { absorption, scattering } = this.optics;
    this._eye4[0] = cam.position.x; this._eye4[1] = cam.position.y; this._eye4[2] = cam.position.z; this._eye4[3] = near;
    this._corner4[0] = corner.x; this._corner4[1] = corner.y; this._corner4[2] = corner.z; this._corner4[3] = far;
    this._right4[0] = right.x * 2; this._right4[1] = right.y * 2; this._right4[2] = right.z * 2; this._right4[3] = cam.aspect;
    this._down4[0] = up.x * -2; this._down4[1] = up.y * -2; this._down4[2] = up.z * -2; this._down4[3] = view.time % 3600;
    this._fwd4[0] = forward.x; this._fwd4[1] = forward.y; this._fwd4[2] = forward.z;
    this._sun4[0] = view.sun.x; this._sun4[1] = view.sun.y; this._sun4[2] = view.sun.z;
    this._sunlight4[0] = view.sunLight.x; this._sunlight4[1] = view.sunLight.y; this._sunlight4[2] = view.sunLight.z;
    this._skylight4[0] = view.skyLight[0]; this._skylight4[1] = view.skyLight[1]; this._skylight4[2] = view.skyLight[2];
    this._absorb4[0] = absorption[0]; this._absorb4[1] = absorption[1]; this._absorb4[2] = absorption[2];
    this._scatter4[0] = scattering[0]; this._scatter4[1] = scattering[1]; this._scatter4[2] = scattering[2];
    this._bed4[0] = this.bed[0]; this._bed4[1] = this.bed[1]; this._bed4[2] = this.bed[2];
    this._caustic4[0] = caustics.centre[0]; this._caustic4[1] = caustics.centre[1]; this._caustic4[2] = caustics.shear[0]; this._caustic4[3] = caustics.shear[1];
    this._size2[0] = width; this._size2[1] = height;
    this._outSize2[0] = view.outWidth; this._outSize2[1] = view.outHeight;
    if (view.sceneOffset) { this._offset2[0] = view.sceneOffset[0]; this._offset2[1] = view.sceneOffset[1]; }
    else { this._offset2[0] = 0; this._offset2[1] = 0; }
    this.frame.set({
      viewProj: this.viewProj, eye: this._eye4,
      rayCorner: this._corner4, rayRight: this._right4, rayDown: this._down4,
      forward: this._fwd4,
      sun: this._sun4, sunlight: this._sunlight4, skylight: this._skylight4,
      absorb: this._absorb4, scatter: this._scatter4, bed: this._bed4,
      caustic: this._caustic4, causticExtent: caustics.extent, causticGain: this.causticGain,
      size: this._size2, outSize: this._outSize2, sceneOffset: this._offset2, jitter: view.jitter,
      shafts: this.shafts, murk: this.murk, seaLevel: view.seaLevel, dt: view.dt, index: this.index, lineWidth: this.lineWidth, focus: 2.2, aperture: 0.005,
    }).flush();
  }
}
