/**
 * Runs the controls on a virtual clock: real DOM events with exact time stamps,
 * any frame rate, and the mock world. Nothing depends on the speed of the machine.
 */
import { PerspectiveCamera } from 'three/webgpu';
import { Controls, type ControlOptions, type ControlState, type ToolMenuRequest } from '../../src/app/controls/index.ts';
import type { AudioEvent, InteractionWorld, SandBrush, SandStamp, SprayBurst } from '../../src/app/contracts.ts';
import { Settings, type Values } from '../../src/app/settings.ts';
import type { SandLump } from '../../src/sim/sand/Tools.ts';
import type { Impulse, WaterSource } from '../../src/sim/Water.ts';
import { MockWorld, type MockOptions } from './MockWorld.ts';

export interface Frame { t: number; dt: number; x: number; y: number; z: number; yaw: number; pitch: number; mode: ControlState['mode']; carrying: number | null }
/** Frames per second, or a function that returns the next time step in seconds. */
export type Pace = number | (() => number);

export interface RigOptions extends MockOptions {
  settings?: Partial<Values>;
  controls?: Partial<ControlOptions>;
  width?: number;
  height?: number;
  eye?: [number, number, number];
  /** Degrees: 0 looks towards the sea, positive turns left and up. */
  yaw?: number;
  pitch?: number;
}

const times = new WeakMap<Event, number>();

/** Uneven frames between 4 and 50 ms, the same sequence every time. */
export function uneven(seed = 1): () => number {
  let s = seed;
  return () => { s = (s * 16807) % 2147483647; const r = s / 2147483647; return r < 0.06 ? 0.05 : 0.004 + 0.022 * r; };
}

export class Rig {
  readonly element = document.createElement('div');
  readonly keys = new EventTarget();
  readonly camera = new PerspectiveCamera(55, 16 / 9, 0.05, 100);
  readonly world: MockWorld;
  readonly settings = new Settings(null);
  readonly controls: Controls;
  readonly frames: Frame[] = [];
  readonly brushes: SandBrush[] = [];
  readonly stamps: (SandStamp & { t: number })[] = [];
  /** Pieces of wall rising. */
  readonly lumps: (SandLump & { t: number })[] = [];
  readonly impulses: Impulse[] = [];
  /** Water handed to the solver, or taken from it when negative. */
  readonly sources: WaterSource[] = [];
  readonly sprays: SprayBurst[] = [];
  readonly sounds: (AudioEvent & { t: number })[] = [];
  readonly menus: ToolMenuRequest[] = [];
  cuts = 0;
  /** Milliseconds. */
  now = 1000;
  private readonly plan: { t: number; run: () => void }[] = [];
  private buttons = 0;
  private x = 0;
  private y = 0;
  readonly width: number;
  readonly height: number;

  constructor(o: RigOptions = {}) {
    this.width = o.width ?? 1920;
    this.height = o.height ?? 1080;
    this.element.style.cssText = `position:fixed;left:0;top:0;width:${this.width}px;height:${this.height}px;opacity:0`;
    document.body.append(this.element);
    this.world = new MockWorld(o);
    // Expected numbers refer to this lens, whatever the default of the app is.
    this.settings.apply({ fov: 55, ...o.settings });
    const [x, y, z] = o.eye ?? [0, 1.7 + (o.flat ?? 0), 0];
    this.camera.position.set(x, y, z);
    this.camera.rotation.set(((o.pitch ?? 0) * Math.PI) / 180, ((o.yaw ?? 0) * Math.PI) / 180, 0, 'YXZ');
    this.controls = new Controls({
      element: this.element, camera: this.camera, world: this.world as InteractionWorld, settings: this.settings, keyTarget: this.keys, cursor: false,
      timeOf: (e) => times.get(e) ?? this.now,
      events: {
        brush: (b) => { this.brushes.push(b); this.world.brush(b, this.step); },
        stamp: (s) => this.stamps.push({ ...s, t: this.now }),
        lump: (l) => this.lumps.push({ ...l, t: this.now }),
        waterImpulse: (i) => this.impulses.push(i),
        waterSource: (w) => this.sources.push(w),
        spray: (b) => this.sprays.push(b),
        audio: (e) => this.sounds.push({ ...e, t: this.now }),
        toolMenu: (request) => this.menus.push(request),
        cut: () => { this.cuts++; },
      },
      ...o.controls,
    });
  }
  private step = 1 / 60;

  dispose(): void { this.controls.dispose(); this.element.remove(); }

  get state(): ControlState { return this.controls.state; }
  get last(): Frame { return this.frames[this.frames.length - 1]; }

  /** Schedules something `seconds` from now. */
  at(seconds: number, run: () => void): this {
    this.plan.push({ t: this.now + seconds * 1000, run });
    this.plan.sort((a, b) => a.t - b.t);
    return this;
  }

  run(seconds: number, pace: Pace = 60): this {
    const end = this.now + seconds * 1000;
    while (this.now < end - 1e-6) {
      const dt = Math.min(typeof pace === 'number' ? 1 / pace : pace(), (end - this.now) / 1000);
      const next = this.now + dt * 1000;
      while (this.plan.length && this.plan[0].t <= next + 1e-9) {
        const { t, run } = this.plan.shift()!;
        this.now = t;
        run();
      }
      this.now = next;
      this.step = dt;
      const s = this.controls.update(dt, next);
      this.frames.push({ t: next / 1000, dt, ...s.position, yaw: s.yaw, pitch: s.pitch, mode: s.mode, carrying: s.carrying });
      this.world.step(dt);
    }
    return this;
  }

  // --- Devices -------------------------------------------------------------------

  private send(target: EventTarget, e: Event, t = this.now): void { times.set(e, t); target.dispatchEvent(e); }

  key(code: string, down: boolean, extra: KeyboardEventInit = {}): void {
    this.send(this.keys, new KeyboardEvent(down ? 'keydown' : 'keyup', { code, key: code, bubbles: true, cancelable: true, ...extra }));
  }

  /** Holds a key from `from` to `to`, seconds from now. */
  hold(code: string, from: number, to: number): this { return this.at(from, () => this.key(code, true)).at(to, () => this.key(code, false)); }

  mouse(type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel', x: number, y: number, o: PointerEventInit = {}): void {
    const move = { movementX: x - this.x, movementY: y - this.y };
    this.x = x;
    this.y = y;
    this.send(this.element, new PointerEvent(type, { pointerId: 1, pointerType: 'mouse', clientX: x, clientY: y, buttons: this.buttons, bubbles: true, cancelable: true, ...move, ...o }));
  }

  press(button: 0 | 1 | 2): void {
    const first = this.buttons === 0;
    this.buttons |= [1, 4, 2][button];
    this.mouse(first ? 'pointerdown' : 'pointermove', this.x, this.y, { button });
  }

  lift(button: 0 | 1 | 2): void {
    this.buttons &= ~[1, 4, 2][button];
    this.mouse(this.buttons === 0 ? 'pointerup' : 'pointermove', this.x, this.y, { button });
  }

  /** Moves the mouse along a path given as a function of time, with `rate` events per second. */
  path(from: number, to: number, rate: number, at: (t: number) => [number, number]): this {
    const n = Math.round((to - from) * rate);
    for (let i = 1; i <= n; i++) {
      const t = from + i / rate;
      this.at(t, () => { const [x, y] = at(t - from); this.mouse('pointermove', x, y); });
    }
    return this;
  }

  finger(id: number, type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel', x: number, y: number): void {
    this.send(this.element, new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, buttons: type === 'pointerup' ? 0 : 1, isPrimary: id === 10, bubbles: true, cancelable: true }));
  }

  wheel(deltaY: number, x = this.x, y = this.y, o: WheelEventInit = {}): WheelEvent {
    const e = new WheelEvent('wheel', { deltaY, clientX: x, clientY: y, bubbles: true, cancelable: true, ...o });
    this.send(this.element, e);
    return e;
  }
}
