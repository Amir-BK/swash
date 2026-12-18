/**
 * The photo mode: time stands still or runs slowly, the camera floats freely, and the picture comes from
 * a camera with a lens, an aperture, a shutter and a sensor. P or the camera button enter and leave it, as does
 * Escape; Enter or the shutter button take the picture. The mouse is free meanwhile, see input.ts. A picture is the mean of many sub-frames: the world moves
 * on by the shutter time between the first and the last, and each lies a little elsewhere on the pixel
 * and sees the aperture through other taps. Method and sources: docs/notes/photo.md.
 */
import { Vector3 } from 'three/webgpu';
import { nearestFocus } from '../../render/post/Focus.ts';
import type { PhotoLook } from '../../render/post/Post.ts';
import type { View } from '../../render/View.ts';
import type { QualityName } from '../quality.ts';
import type { Settings } from '../settings.ts';
import {
  APERTURES, ASPECTS, canvasFov, clamp, COMPENSATIONS, DEFAULTS, DISTANCES, FOCAL, FOCALS, FOCUS, focalFor, frameRect, ISOS, KELVIN, KELVINS,
  SHUTTERS, stepAlong, subframes, whiteBalance, type PhotoKey, type PhotoState,
} from './camera.ts';
import { releaseLock } from '../controls/input/lock.ts';
import { PhotoInput } from './input.ts';
import { Rig, type RigGround } from './Rig.ts';

const STORE = 'swash.photo.v1';
/** World seconds per real second while time runs: normal, a quarter, a tenth. */
export const RATES = [1, 0.25, 0.1];
/** One step of "one frame forward", world seconds. */
export const FRAME = 1 / 60;
/**
 * Most pixels of a saved picture by quality level: for a moment a picture takes about 80 bytes a pixel on
 * the GPU, a gigabyte at 12 megapixels. Its largest side also stays within the largest texture of the device.
 */
const MOST_PIXELS: Record<QualityName, number> = { low: 4e6, medium: 8e6, high: 12e6, ultra: 12e6 };
const BAND = 1.36;
/**
 * Near plane of the camera in metres while the photo mode is on. The lens may sit 3 cm above the sand
 * (Rig.CLEARANCE); the corners of a near plane at 5 mm lie within 1.5 cm of the lens even at 14 mm, so
 * the sand below the picture is not cut away. Reversed float depth keeps the precision.
 */
const NEAR = 0.005;
/** A focus probe closer than `probe` metres, with the lens within `lens` metres of the water surface, found the surface at the lens. */
const WATERLINE = { probe: 0.15, lens: 0.05 };

export interface PhotoHost {
  readonly view: View;
  readonly canvas: HTMLCanvasElement;
  readonly device: GPUDevice;
  readonly settings: Settings;
  readonly quality: QualityName;
  ground: RigGround;
  /** Moves the world on by `seconds`: physics, water, sand and spray. */
  simulate(seconds: number): void;
  /** Lets the GPU catch up with the answers the physics waits for. */
  settle(): Promise<void>;
  /** Moves the fine relief of the sand one step towards the camera without moving time; false once it is there. */
  relief(): boolean;
}

/** What the camera measures, for the display. */
export interface PhotoReadout {
  /** The ISO in use: the one set, or the one the meter picked. */
  iso: number;
  /** Stops of light against what the meter asks for, positive is brighter. */
  meter: number;
  /** log2 of the exposure the meter asks for, see post.wgsl. */
  metered: number;
}

export type PhotoEvent = 'state' | 'mode' | 'time' | 'readout' | 'progress' | 'focus';

/** The steps of each dial. */
export const DIALS = {
  focal: FOCALS, focus: DISTANCES, aperture: APERTURES, shutter: SHUTTERS, iso: ISOS, compensation: COMPENSATIONS, kelvin: KELVINS,
} as const;
export type DialKey = keyof typeof DIALS;

export class PhotoMode {
  readonly state: PhotoState;
  readonly readout: PhotoReadout = { iso: 100, meter: 0, metered: 0 };
  active = false;
  /** A picture is being taken: nothing else moves meanwhile. */
  busy = false;
  /** 0..1 while busy. */
  progress = 0;
  /** Time runs, at `rate`. */
  running = false;
  rate = 1;
  /** Where the last focus was asked for, 0..1 across the canvas. */
  focusPoint: { u: number; v: number } | null = null;
  private readonly rig = new Rig();
  private readonly input: PhotoInput;
  private readonly listeners = new Set<(event: PhotoEvent) => void>();
  private pending = 0;
  private asked: number | null = null;
  private tag = 0;
  private balance: { kelvin: number; matrix: number[] } = { kelvin: -1, matrix: [] };
  private readonly last = { position: new Vector3(), yaw: 0, pitch: 0, focal: 0, focus: 0, aperture: 0, aspect: '', width: 0, height: 0 };
  private bubbles = true;
  /** What the eye of the visitor had, for leave(): its near plane and the time its spray streaks show. */
  private eye = { near: 0.05, streaks: 1 / 110 };
  private saved = 0;

  constructor(private readonly host: PhotoHost) {
    this.state = { ...DEFAULTS, ...load() };
    this.state.focus = clamp(this.state.focus, nearestFocus(this.state.focal / 1000), FOCUS.infinity);
    const mode = this;
    this.input = new PhotoInput(host.canvas, {
      get active() { return mode.active && !mode.busy; },
      get fov() { return host.view.camera.fov; },
      turn: (yaw, pitch) => this.rig.turn(yaw, pitch),
      focusAt: (u, v) => this.focusAt(u, v),
      zoom: (f) => this.set('focal', this.state.focal * f),
      refocus: (f) => this.set('focus', this.state.focus * f),
      sensitivity: () => host.settings.get('sensitivity'),
      invertY: () => host.settings.get('invertY'),
    });
  }

  on(listener: (event: PhotoEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ------------------------------------------------------------------ settings

  set<K extends PhotoKey>(key: K, value: PhotoState[K]): void {
    const s = this.state;
    let v: unknown = value;
    switch (key) {
      case 'focal': v = clamp(value as number, FOCAL.min, FOCAL.max); break;
      // The ring stops where the lens can focus no closer: the longer the lens, the further away.
      case 'focus': v = clamp(value as number, nearestFocus(s.focal / 1000), FOCUS.infinity); break;
      case 'aperture': v = clamp(value as number, APERTURES[0], APERTURES[APERTURES.length - 1]); break;
      case 'shutter': v = clamp(value as number, SHUTTERS[0], SHUTTERS[SHUTTERS.length - 1]); break;
      case 'iso': v = clamp(value as number, ISOS[0], ISOS[ISOS.length - 1]); break;
      case 'compensation': v = clamp(value as number, -3, 3); break;
      case 'kelvin': v = clamp(Math.round(value as number), KELVIN.min, KELVIN.max); break;
      case 'vignette': case 'aberration': case 'grain': v = clamp(value as number, 0, 1); break;
      case 'size': v = clamp(Math.round(value as number), 1, 3); break;
      case 'aspect': if (!((value as string) in ASPECTS)) return; break;
      default:
    }
    if (s[key] === v) return;
    s[key] = v as PhotoState[K];
    if (key === 'focal') s.focus = Math.max(s.focus, nearestFocus(s.focal / 1000));
    this.store();
    this.emit('state');
  }

  /** Turns a dial by whole stops; the ISO dial has "auto" below its lowest stop. */
  turnDial(key: DialKey, steps: number): void {
    const s = this.state;
    if (key === 'iso') {
      if (s.autoIso) {
        if (steps > 0) { this.set('autoIso', false); this.set('iso', stepAlong(ISOS, this.readout.iso, steps - 1)); }
        return;
      }
      if (steps < 0 && s.iso <= ISOS[0]) { this.set('autoIso', true); return; }
    }
    if (key === 'compensation' && !s.autoIso) return;
    const stops = DIALS[key] as readonly number[];
    this.set(key, stepAlong(stops, s[key] as number, steps, key !== 'compensation' && key !== 'kelvin'));
  }

  // ------------------------------------------------------------------ mode and time

  enter(): void {
    if (this.active) return;
    const { view, canvas } = this.host;
    this.active = true;
    this.running = false;
    this.rate = 1;
    this.pending = 0;
    this.rig.from(view.camera);
    // The picture does not jump: the lens that shows what the eye saw.
    const s = this.state;
    s.focal = clamp(Math.round(focalFor(view.camera.fov, ASPECTS[s.aspect], canvas.width / Math.max(1, canvas.height))), FOCAL.min, FOCAL.max);
    s.focus = Math.max(s.focus, nearestFocus(s.focal / 1000));
    this.bubbles = view.under.autoBubbles;
    // Air pulled under by the visitor's head does not belong to a camera that is put into the water.
    view.under.autoBubbles = false;
    this.eye = { near: view.camera.near, streaks: view.spray.shutter };
    view.camera.near = NEAR;
    this.focusAt(0.5, 0.5);
    // The mouse is free in the photo mode, so that the bar is in reach: the right button held looks around (input.ts).
    releaseLock();
    this.emit('mode');
    this.emit('state');
    this.emit('time');
  }

  leave(): void {
    if (!this.active || this.busy) return;
    const { view, canvas } = this.host;
    this.active = false;
    this.running = false;
    this.input.release();
    view.post.photo = null;
    view.post.focus.free();
    view.under.autoBubbles = this.bubbles;
    view.camera.near = this.eye.near;
    view.spray.shutter = this.eye.streaks;
    // The controls draw their own cursor or leave the system's; the crosshair goes either way.
    canvas.style.cursor = '';
    view.post.cut();
    view.under.cut();
    this.emit('mode');
  }

  toggle(): void { if (this.active) this.leave(); else this.enter(); }

  /** Pause and play. */
  toggleTime(): void {
    this.running = !this.running;
    this.emit('time');
  }

  /** Runs time at `rate` world seconds per second. */
  play(rate: number): void {
    this.rate = rate;
    this.running = true;
    this.emit('time');
  }

  /** The next slower rate, back to normal after the slowest. */
  slower(): void { this.play(RATES[(RATES.indexOf(this.rate) + 1) % RATES.length]); }

  /** Stops time and moves it on by one frame. */
  step(): void {
    this.running = false;
    this.pending += FRAME;
    this.emit('time');
  }

  /** Focuses on what lies under u, v (0..1 across the canvas): the answer of the GPU comes a frame or two later. */
  focusAt(u: number, v: number): void {
    this.focusPoint = { u, v };
    this.asked = ++this.tag;
    this.host.view.post.focus.probe(clamp(u, 0, 1), clamp(v, 0, 1), this.asked);
  }

  /** True while the answer to focusAt() is on its way. */
  get focusing(): boolean { return this.asked !== null; }

  /** The camera was put elsewhere from outside, by a test for example. */
  sync(): void {
    if (this.active) this.rig.from(this.host.view.camera);
  }

  /**
   * Once per frame while active, after the controls moved: moves the camera and returns the world seconds
   * of this frame, 0 while time stands still.
   */
  update(dt: number): number {
    if (this.busy) return 0;
    const { view, canvas } = this.host;
    const { rig, input } = this;
    const push = input.push;
    if (push.lengthSq() > 0) {
      // Fingers push in metres on the screen; turn them into the ground plane of the view.
      const scale = rig.speed(this.host.ground) / 2.2;
      const cy = Math.cos(rig.yaw), sy = Math.sin(rig.yaw);
      push.set((push.x * cy - push.z * sy) * scale, 0, (-push.x * sy - push.z * cy) * scale);
    }
    rig.update(dt, input.read(dt), this.host.ground, push);
    push.set(0, 0, 0);
    rig.to(view.camera);
    const s = this.state;
    view.camera.fov = canvasFov(s.focal, ASPECTS[s.aspect], canvas.width / Math.max(1, canvas.height));
    if (canvas.style.cursor !== 'crosshair') canvas.style.cursor = 'crosshair';
    this.answer();
    this.measure();

    let step = this.running ? dt * this.rate : 0;
    if (this.pending > 0) { step += this.pending; this.pending = 0; }
    const moved = this.moved();
    // The preview of a long exposure: frames fade over the shutter time while time runs.
    const trail = s.preview && step > 0 && s.shutter >= 1 / 60 ? 1 - Math.exp(-step / s.shutter) : 1;
    // Drops streak over the open shutter as in the picture; while the preview adds up frames, over this frame's time.
    view.spray.shutter = trail < 1 ? Math.min(s.shutter, step) : s.shutter;
    view.post.photo = this.look(false, trail, moved);
    return step;
  }

  /** The camera as the post needs it. */
  look(shot: boolean, trail = 1, fresh = false): PhotoLook {
    const s = this.state;
    const { canvas } = this.host;
    if (this.balance.kelvin !== s.kelvin) this.balance = { kelvin: s.kelvin, matrix: whiteBalance(s.kelvin) };
    return {
      focal: s.focal / 1000, focus: s.focus, fNumber: s.aperture, shutter: s.shutter, iso: s.iso, autoIso: s.autoIso, compensation: s.compensation,
      balance: this.balance.matrix, vignette: s.vignette, aberration: s.aberration, grain: s.grain,
      frame: shot ? [0, 0, 1, 1] : frameRect(ASPECTS[s.aspect], canvas.width / Math.max(1, canvas.height)),
      grid: s.grid && !shot, trail, fresh, seed: Math.random(),
    };
  }

  /** Width and height of a saved picture in pixels. */
  shotSize(): [number, number] {
    const { canvas, device } = this.host;
    const aspect = ASPECTS[this.state.aspect];
    const [, , fw, fh] = frameRect(aspect, canvas.width / Math.max(1, canvas.height));
    let w = fw * canvas.width * this.state.size;
    let h = fh * canvas.height * this.state.size;
    const most = device.limits.maxTextureDimension2D;
    const k = Math.min(1, Math.sqrt(MOST_PIXELS[this.host.quality] / (w * h)), most / (w + 0.2 * h), most / (BAND * h));
    w = Math.max(16, Math.floor(w * k));
    h = Math.max(16, Math.floor(h * k));
    return [w, h];
  }

  /**
   * Takes the picture: the mean of sub-frames over the shutter time, at the size of shotSize(), as PNG.
   * The world moves on by the shutter time, also when time stands still: the shutter is open that long.
   */
  async capture(): Promise<Blob | null> {
    if (!this.active || this.busy) return null;
    const { view, device } = this.host;
    const s = this.state;
    const [width, height] = this.shotSize();
    const format = navigator.gpu.getPreferredCanvasFormat();
    const target = device.createTexture({ label: 'photo', size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const count = subframes(s.shutter);
    const dt = s.shutter / count;
    const camera = view.camera;
    const fov = camera.fov;
    this.busy = true;
    this.progress = 0;
    this.emit('progress');
    try {
      // The fine relief of the sand reaches the camera before the shutter opens, not in the middle of the exposure.
      for (let i = 0; i < 32 && this.host.relief(); i++) { /* one step of its window each */ }
      // A focus that was just asked for comes first: a few more frames of the live view until its answer is in.
      for (let i = 0; i < 40 && this.asked !== null; i++) {
        view.post.photo = this.look(false);
        view.render(1 / 60, undefined, 0);
        await device.queue.onSubmittedWorkDone();
        await new Promise((done) => setTimeout(done, 0));
        this.answer();
      }
      const aspect = ASPECTS[s.aspect];
      camera.fov = canvasFov(s.focal, aspect, aspect);
      const look = this.look(true);
      // Each sub-frame draws the flight of the drops in its own share of the open shutter; together they make the streak.
      view.spray.shutter = s.shutter / count;
      for (let i = 0; i < count; i++) {
        this.host.simulate(dt);
        view.post.photo = { ...look, seed: (i + Math.random()) / count };
        view.shot = { width, height, target, index: i, count };
        view.render(dt, undefined, dt);
        await this.host.settle();
        // The page stays responsive and the queue short.
        if (i % 4 === 3 || i === count - 1) {
          await device.queue.onSubmittedWorkDone();
          this.progress = (i + 1) / count;
          this.emit('progress');
        }
      }
      return await encode(device, target, width, height, format);
    } finally {
      view.shot = null;
      camera.fov = fov;
      view.spray.shutter = s.shutter;
      target.destroy();
      view.post.focus.release();
      view.post.cut();
      this.busy = false;
      this.progress = 0;
      this.emit('progress');
    }
  }

  dispose(): void { this.input.dispose(); }

  // ------------------------------------------------------------------ inside

  private emit(event: PhotoEvent): void { for (const f of this.listeners) f(event); }

  private answer(): void {
    const probes = this.host.view.post.focus.probes;
    if (this.asked === null || probes.latestTag !== this.asked || !probes.latest) return;
    this.asked = null;
    const [nearest, , opaque] = new Float32Array(probes.latest);
    // With the lens at the surface, half under water or just below or above it, the probe finds the surface
    // grazing past the lens itself: what is meant lies beyond it.
    const { amount, depth } = this.host.view.under.state;
    const atSurface = (amount > 0 && amount < 1) || Math.abs(depth) < WATERLINE.lens;
    const distance = atSurface && nearest < WATERLINE.probe ? opaque : nearest;
    // The sky and the far sea focus at infinity; set() keeps the nearest distance the lens reaches.
    this.set('focus', Number.isFinite(distance) ? Math.min(distance, FOCUS.infinity) : FOCUS.infinity);
    this.emit('focus');
  }

  private measure(): void {
    const meter = this.host.view.post.meter.latest;
    if (!meter) return;
    const e = new Float32Array(meter);
    const iso = e[3] > 0 ? e[3] : this.state.iso;
    // log2 of the exposure used against what the meter would use.
    const off = e[1] > 0 ? Math.log2(e[1]) - e[0] : 0;
    const now = performance.now();
    if (Math.abs(iso - this.readout.iso) < 0.5 && Math.abs(off - this.readout.meter) < 0.05 && Math.abs(e[0] - this.readout.metered) < 0.05) return;
    // The display follows the meter a few times a second.
    if (now - this.saved < 120) return;
    this.saved = now;
    this.readout.iso = iso;
    this.readout.meter = off;
    this.readout.metered = e[0];
    this.emit('readout');
  }

  /** Stops of neutral density that auto ISO puts on where ISO 50 is still too bright; 0 otherwise. */
  get filter(): number {
    const s = this.state;
    if (!s.autoIso) return 0;
    const ev = Math.log2(1e4 / 1.2) - this.readout.metered;
    const want = 100 * 2 ** (Math.log2((s.aperture * s.aperture) / s.shutter) - ev);
    return Math.max(0, Math.log2(50 / want));
  }

  /** True when the view, the lens or the framing changed since the last frame: the preview of a long exposure starts again. */
  private moved(): boolean {
    const { rig, last, state: s } = this;
    const { width, height } = this.host.canvas;
    const changed = rig.position.distanceToSquared(last.position) > 1e-8 || rig.yaw !== last.yaw || rig.pitch !== last.pitch
      || s.focal !== last.focal || s.focus !== last.focus || s.aperture !== last.aperture || s.aspect !== last.aspect
      || width !== last.width || height !== last.height;
    last.position.copy(rig.position);
    Object.assign(last, { yaw: rig.yaw, pitch: rig.pitch, focal: s.focal, focus: s.focus, aperture: s.aperture, aspect: s.aspect, width, height });
    return changed;
  }

  private store(): void {
    try { localStorage.setItem(STORE, JSON.stringify(this.state)); } catch { /* private mode */ }
  }
}

function load(): Partial<PhotoState> {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) ?? 'null') as Partial<PhotoState> | null;
    if (!saved || typeof saved !== 'object') return {};
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(saved)) if (key in DEFAULTS && typeof value === typeof DEFAULTS[key as PhotoKey]) out[key] = value;
    if (typeof out.aspect === 'string' && !(out.aspect in ASPECTS)) delete out.aspect;
    return out as Partial<PhotoState>;
  } catch {
    return {};
  }
}

/** The finished picture out of the GPU, as PNG. */
async function encode(device: GPUDevice, texture: GPUTexture, width: number, height: number, format: GPUTextureFormat): Promise<Blob> {
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const buffer = device.createBuffer({ label: 'photo.read', size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const encoder = device.createCommandEncoder({ label: 'photo.read' });
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, height]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const src = new Uint8Array(buffer.getMappedRange());
  const pixels = new Uint8ClampedArray(width * height * 4);
  const swap = format.startsWith('bgra');
  for (let y = 0; y < height; y++) {
    const row = y * bytesPerRow;
    const out = y * width * 4;
    if (!swap) { pixels.set(src.subarray(row, row + width * 4), out); continue; }
    for (let x = 0; x < width * 4; x += 4) {
      pixels[out + x] = src[row + x + 2];
      pixels[out + x + 1] = src[row + x + 1];
      pixels[out + x + 2] = src[row + x];
      pixels[out + x + 3] = 255;
    }
  }
  buffer.unmap();
  buffer.destroy();
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d')!.putImageData(new ImageData(pixels, width, height), 0, 0);
  return canvas.convertToBlob({ type: 'image/png' });
}
