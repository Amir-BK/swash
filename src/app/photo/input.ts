/**
 * Mouse, keys and fingers in the photo mode. The controls of the visitor rest meanwhile.
 *
 * W A S D or the arrows fly, E and Q (or C) rise and sink, Shift is faster, J L I K turn.
 * The mouse stays free all the time, as in the photo modes of PC games and in the viewports of 3D editors, so that the
 * camera bar is always in reach: the right button held looks around, with the mouse captured just as long as it is
 * held (src/app/controls/input/lock.ts), so that the view turns as far as the hand goes; left drag pulls the scene along
 * like the controls do; a left click focuses on what is under the pointer. The wheel turns the zoom ring, with Shift the
 * focus ring. One finger looks, a tap focuses, two fingers pinch the zoom and push the camera.
 */
import { Vector3 } from 'three/webgpu';
import { canLock, releaseLock, requestLock } from '../controls/input/lock.ts';
import type { RigInput } from './Rig.ts';

/** Radians per pixel of a right drag at 55 degrees field of view, as in the controls. */
const AIM_SPEED = 0.0021;
const RAD = Math.PI / 180;
/** Pixels that a press may move and still count as a click. */
const CLICK = 5;

export interface InputTarget {
  readonly active: boolean;
  /** Vertical field of view of the canvas in degrees, for turning by drag. */
  readonly fov: number;
  turn(yaw: number, pitch: number): void;
  /** Focus on the point at u, v (0..1 across the canvas). */
  focusAt(u: number, v: number): void;
  /** Multiplies the focal length; > 1 zooms in. */
  zoom(factor: number): void;
  /** Multiplies the focus distance. */
  refocus(factor: number): void;
  sensitivity(): number;
  invertY(): boolean;
}

const MOVES: Record<string, [keyof Omit<RigInput, 'fast'>, number]> = {
  KeyW: ['forward', 1], ArrowUp: ['forward', 1], KeyS: ['forward', -1], ArrowDown: ['forward', -1],
  KeyD: ['right', 1], ArrowRight: ['right', 1], KeyA: ['right', -1], ArrowLeft: ['right', -1],
  KeyE: ['up', 1], PageUp: ['up', 1], KeyQ: ['up', -1], KeyC: ['up', -1], PageDown: ['up', -1],
};
const TURNS: Record<string, [number, number]> = { KeyJ: [1, 0], KeyL: [-1, 0], KeyI: [0, 1], KeyK: [0, -1] };

interface Press { id: number; x: number; y: number; startX: number; startY: number; button: number; moved: boolean; touch: boolean; t: number }

export class PhotoInput {
  /** Extra metres to move this frame, from two fingers. Read and cleared by the mode. */
  readonly push = new Vector3();
  private readonly held = new Set<string>();
  private readonly presses = new Map<number, Press>();
  private pinch = 0;
  /** The right button is held and the mouse captured for it, or asked to be. */
  private looking = false;
  private readonly life = new AbortController();

  constructor(private readonly canvas: HTMLCanvasElement, private readonly target: InputTarget) {
    const { signal } = this.life;
    const on = <K extends keyof HTMLElementEventMap>(type: K, f: (e: HTMLElementEventMap[K]) => void, options: AddEventListenerOptions = {}): void =>
      canvas.addEventListener(type, f, { ...options, signal });
    on('pointerdown', (e) => this.down(e));
    on('pointermove', (e) => this.move(e));
    on('pointerup', (e) => this.up(e, false));
    on('pointercancel', (e) => this.up(e, true));
    on('wheel', (e) => this.wheel(e), { passive: false });
    on('contextmenu', (e) => { if (target.active) e.preventDefault(); });
    addEventListener('keydown', (e) => this.key(e, true), { signal });
    addEventListener('keyup', (e) => this.key(e, false), { signal });
    addEventListener('blur', () => this.held.clear(), { signal });
  }

  /** What the keys ask of the rig now. */
  read(dt: number): RigInput {
    const input: RigInput = { forward: 0, right: 0, up: 0, fast: this.held.has('ShiftLeft') || this.held.has('ShiftRight') };
    for (const code of this.held) {
      const move = MOVES[code];
      if (move) input[move[0]] = Math.max(-1, Math.min(1, input[move[0]] + move[1]));
      const turn = TURNS[code];
      if (turn) {
        // A key turns as fast at any focal length as the picture can be followed: half the field of view a second.
        const rate = 0.5 * this.target.fov * RAD * dt;
        this.target.turn(turn[0] * rate, turn[1] * rate);
      }
    }
    return input;
  }

  /** Lets go of all keys, for example when the mode ends. A mouse captured for looking stays so: the controls take it over. */
  release(): void {
    this.held.clear();
    this.presses.clear();
    this.push.set(0, 0, 0);
    this.looking = false;
  }

  dispose(): void { this.life.abort(); }

  private key(e: KeyboardEvent, down: boolean): void {
    if (!down) { this.held.delete(e.code); return; }
    if (!this.target.active || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]')) return;
    if (!(e.code in MOVES || e.code in TURNS || e.code.startsWith('Shift'))) return;
    this.held.add(e.code);
    if (e.code.startsWith('Arrow') || e.code.startsWith('Page')) e.preventDefault();
  }

  private down(e: PointerEvent): void {
    if (!this.target.active) return;
    const touch = e.pointerType === 'touch';
    if (!touch && e.button !== 0 && e.button !== 2) return;
    this.presses.set(e.pointerId, { id: e.pointerId, x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, button: e.button, moved: false, touch, t: performance.now() });
    if (this.presses.size === 2) this.pinch = this.spread();
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* already gone */ }
    if (!touch && e.button === 2 && canLock(this.canvas)) {
      // Looking around: the mouse is captured while the button is held, so the view turns as far as the hand goes
      // and no pointer stops at the edge of the screen. Refused, the drag below aims all the same.
      this.looking = true;
      void requestLock(this.canvas).then((ok) => { if (ok && !this.looking) releaseLock(); });
    }
  }

  private get locked(): boolean { return document.pointerLockElement === this.canvas; }

  private move(e: PointerEvent): void {
    if (this.locked) {
      // Captured while the right button is held: the camera follows the raw movement of the mouse.
      if (!this.target.active || e.pointerType === 'touch') return;
      const k = AIM_SPEED * this.target.sensitivity() * (Math.tan((this.target.fov * RAD) / 2) / Math.tan(27.5 * RAD));
      this.target.turn(-e.movementX * k, -e.movementY * k * (this.target.invertY() ? -1 : 1));
      return;
    }
    const p = this.presses.get(e.pointerId);
    if (!p || !this.target.active) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    if (!p.moved && Math.hypot(p.x - p.startX, p.y - p.startY) > CLICK) p.moved = true;
    if (!p.moved) return;
    if (this.presses.size >= 2) {
      // Two fingers: the spread zooms, the middle pushes the camera along the view and sideways.
      const spread = this.spread();
      if (this.pinch > 0 && spread > 0) this.target.zoom(spread / this.pinch);
      this.pinch = spread;
      const k = 0.5 * (0.004 / Math.max(1, this.presses.size - 1));
      this.push.x += -dx * k;
      this.push.z += -dy * k;
      return;
    }
    const tan = Math.tan((this.target.fov * RAD) / 2);
    const speed = this.target.sensitivity();
    const flip = this.target.invertY() ? -1 : 1;
    if (p.button === 2) {
      // Aim: the view follows the mouse.
      const k = AIM_SPEED * speed * (tan / Math.tan(27.5 * RAD));
      this.target.turn(-dx * k, -dy * k * flip);
    } else {
      // Grab: the scene sticks to the pointer.
      const k = (speed * 2 * tan) / Math.max(1, this.canvas.clientHeight);
      this.target.turn(dx * k, dy * k * flip);
    }
  }

  private up(e: PointerEvent, cancelled: boolean): void {
    const p = this.presses.get(e.pointerId);
    if (!p) return;
    this.presses.delete(e.pointerId);
    if (p.button === 2 && this.looking) {
      this.looking = false;
      if (this.locked) releaseLock();
    }
    if (this.presses.size < 2) this.pinch = 0;
    if (cancelled || p.moved || p.button !== 0 || !this.target.active || this.presses.size > 0) return;
    if (p.touch && performance.now() - p.t > 600) return;
    const r = this.canvas.getBoundingClientRect();
    this.target.focusAt((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
  }

  private wheel(e: WheelEvent): void {
    if (!this.target.active) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
    const delta = (Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX) * unit;
    // A notch of about a fifth of a stop of zoom; a pinch on a touchpad arrives as a wheel with Ctrl.
    const amount = Math.max(-400, Math.min(400, delta)) * (e.ctrlKey ? 0.01 : 0.0015);
    if (e.shiftKey) this.target.refocus(Math.exp(amount));
    else this.target.zoom(Math.exp(-amount));
  }

  private spread(): number {
    const [a, b] = [...this.presses.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  }
}
