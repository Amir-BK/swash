/**
 * Mouse, pen, touch and wheel, turned into gestures. Which spot belongs to the
 * hands and which one turns the camera is decided by the sink at press time.
 */
import { clamp, smoothstep, VelocityEstimator } from '../motion.ts';
import { canLock, requestLock } from './lock.ts';
import { MotionTrack } from './MotionTrack.ts';

export interface PointerSink {
  /** Does a press at this point reach something, or does it turn the camera? */
  forHands(x: number, y: number): boolean;
  press(x: number, y: number, t: number, touch: boolean): void;
  /** `cancelled`: the gesture turned out to be something else, undo instead of throw. `flick` in pixels per second. */
  release(x: number, y: number, t: number, cancelled: boolean, flick: { x: number; y: number }): void;
  alternate(down: boolean): void;
  /** Turning the camera ended at `t`, possibly with the hand still moving. */
  glide(style: LookStyle, touch: boolean, t: number): void;
  walkTo(x: number, y: number): void;
  menu(x: number, y: number): void;
  /** A finger is holding something, so a second one may look around. */
  readonly carrying: boolean;
  activity(): void;
}

/** `aim`: the view follows the mouse. `grab`: the scene sticks to the pointer and moves with it. */
export type LookStyle = 'aim' | 'grab';

interface LookDrag { style: LookStyle; touch: boolean; button: number; id: number; x: number; y: number; t: number; travel: number; startX: number; startY: number }
interface Finger { x: number; y: number; startX: number; startY: number; t: number }
interface Duo { x: number; y: number; spread: number; last: number; kind: 'open' | 'move' | 'pinch'; fast: boolean }

const CLICK_TRAVEL = 5;
const CLICK_TIME = 300;
const DOUBLE_TIME = 330;
const LONG_PRESS = 460;
/** Captured mouse: a right click that is let go sooner opens the tool menu, one held longer is the second function. */
const SECOND_AFTER = 220;
/** Log distance per wheel notch: a notch covers a fifth of the way. */
const NOTCH = 0.2;

export class Pointers {
  enabled = true;
  /**
   * The mouse as in a game: a click takes it (pointer lock), then it turns the view without a button and the hands work
   * in the middle of the picture. Until it is taken a press does nothing else. Only where the browser can lock it.
   */
  ego = false;
  /** Last pointer position in CSS pixels of the element. */
  x = 0;
  y = 0;
  /** Time of the last pointer movement in milliseconds. */
  moved = -Infinity;
  over = false;
  touching = false;
  locked = false;
  readonly track = new MotionTrack();
  look: LookDrag | null = null;
  /** The primary button or finger is working. */
  working = false;
  /** Log distance towards the point under the pointer; the reader sets it back to 0. */
  zoom = 0;
  /** Sideways two finger scrolling in pixels. */
  pan = 0;
  /** Two fingers on the glass push the visitor around. */
  moveX = 0;
  moveY = 0;
  fast = false;
  width = 1;
  height = 1;

  private readonly path = new VelocityEstimator(0.08);
  /** Position of the element in the window. */
  left = 0;
  top = 0;
  private buttons = 0;
  /** The mouse gesture was cancelled or handed over: nothing counts until all buttons are up. */
  private muted = false;
  private transient = false;
  private lockAsked = false;
  private readonly fingers = new Map<number, Finger>();
  private hand: { id: number; pending: boolean } | null = null;
  private duo: Duo | null = null;
  /** Fingers of a finished gesture have no effect until all of them are lifted. */
  private spent = false;
  private lastClick = { x: 0, y: 0, t: -Infinity };
  /** The right button of a captured mouse is down: since when, and whether it has become the second function. */
  private right: { t: number; second: boolean } | null = null;
  private stroll: { x: number; y: number; t: number } | null = null;
  private readonly sizes: ResizeObserver;

  constructor(
    private readonly el: HTMLElement,
    private readonly sink: PointerSink,
    private readonly timeOf: (e: Event) => number,
    private readonly ctrlHeld: () => boolean,
  ) {
    el.addEventListener('pointerdown', this.onPointer);
    el.addEventListener('pointermove', this.onPointer);
    el.addEventListener('pointerup', this.onPointer);
    el.addEventListener('pointercancel', this.onCancel);
    el.addEventListener('lostpointercapture', this.onLost);
    el.addEventListener('pointerenter', this.onEnter);
    el.addEventListener('pointerleave', this.onLeave);
    el.addEventListener('wheel', this.onWheel, { passive: false });
    for (const type of ['contextmenu', 'dragstart', 'selectstart']) el.addEventListener(type, prevent);
    // Stops autoscroll on the middle button and the old touch gestures of Safari.
    el.addEventListener('mousedown', this.onMouseDown);
    el.addEventListener('touchstart', prevent, { passive: false });
    el.addEventListener('gesturestart', prevent);
    document.addEventListener('pointerlockchange', this.onLock);
    document.addEventListener('pointerlockerror', this.onLockRefused);
    addEventListener('pointermove', this.onAway, { capture: true, passive: true });
    addEventListener('blur', this.cancel);
    addEventListener('resize', this.measure);
    addEventListener('scroll', this.measure, true);
    this.sizes = new ResizeObserver(this.measure);
    this.sizes.observe(el);
    this.measure();
    const s = el.style as CSSStyleDeclaration & { webkitTouchCallout?: string };
    s.touchAction = 'none';
    s.userSelect = 'none';
    s.webkitTouchCallout = 'none';
    s.overscrollBehavior = 'none';
    if (el.tabIndex < 0) el.tabIndex = 0;
    s.outline = 'none';
  }

  dispose(): void {
    const { el } = this;
    this.cancel();
    if (this.locked) document.exitPointerLock?.();
    el.removeEventListener('pointerdown', this.onPointer);
    el.removeEventListener('pointermove', this.onPointer);
    el.removeEventListener('pointerup', this.onPointer);
    el.removeEventListener('pointercancel', this.onCancel);
    el.removeEventListener('lostpointercapture', this.onLost);
    el.removeEventListener('pointerenter', this.onEnter);
    el.removeEventListener('pointerleave', this.onLeave);
    el.removeEventListener('wheel', this.onWheel);
    for (const type of ['contextmenu', 'dragstart', 'selectstart']) el.removeEventListener(type, prevent);
    el.removeEventListener('mousedown', this.onMouseDown);
    el.removeEventListener('touchstart', prevent);
    el.removeEventListener('gesturestart', prevent);
    document.removeEventListener('pointerlockchange', this.onLock);
    document.removeEventListener('pointerlockerror', this.onLockRefused);
    removeEventListener('pointermove', this.onAway, { capture: true });
    removeEventListener('blur', this.cancel);
    removeEventListener('resize', this.measure);
    removeEventListener('scroll', this.measure, true);
    this.sizes.disconnect();
  }

  /** The mouse is captured for good, not only for the length of one drag. */
  get captured(): boolean { return this.locked && !this.transient; }
  get canCapture(): boolean { return canLock(this.el); }
  /** Ego controls in effect: the mouse turns the view once captured, see ego. */
  get playing(): boolean { return this.ego && this.canCapture; }

  capture(transient = false): void {
    if (this.locked) { this.transient &&= transient; return; }
    if (!this.canCapture) return;
    this.transient = transient;
    // Refused, for example just after the visitor gave the mouse back with Escape: the next press asks again.
    void requestLock(this.el);
  }

  uncapture(): void { if (this.locked) document.exitPointerLock?.(); }

  /** Where the hand points: the middle of the picture with a captured mouse, frozen while the right button turns the view. */
  get aimX(): number { return this.captured ? this.width / 2 : this.look?.style === 'aim' ? this.look.startX : this.x; }
  get aimY(): number { return this.captured ? this.height / 2 : this.look?.style === 'aim' ? this.look.startY : this.y; }

  /** Runs the gestures that depend on time alone. `now` in milliseconds. */
  frame(now: number): void {
    const { look, stroll } = this;
    if (look && look.travel < 8 && now - look.t > LONG_PRESS && look.style === 'grab') {
      this.handOver(look.id);
      this.look = null;
      this.sink.menu(look.x, look.y);
    }
    if (stroll && now - stroll.t > DOUBLE_TIME) {
      this.stroll = null;
      this.sink.walkTo(stroll.x, stroll.y);
    }
    if (this.right && !this.right.second && now - this.right.t > SECOND_AFTER) this.second(this.right);
    const { hand } = this;
    if (hand?.pending) {
      const f = this.fingers.get(hand.id);
      if (f && now - f.t > 90) this.startHand(hand, f);
    }
  }

  cancel = (): void => {
    this.letGo(this.x, this.y, this.moved, true);
    this.dropRight();
    this.look = null;
    this.hand = null;
    this.duo = null;
    this.stroll = null;
    this.moveX = this.moveY = 0;
    this.muted = this.buttons !== 0;
    this.spent = this.fingers.size > 0;
    if (this.transient) this.uncapture();
  };

  /**
   * Stops for a while without letting go, for a panel that takes the input: what the hands carry
   * stays in them. A gesture under way ends without effect, and so does a press that is still down.
   */
  pause(): void {
    this.working = false;
    this.path.clear();
    this.dropRight();
    this.look = null;
    this.hand = null;
    this.duo = null;
    this.stroll = null;
    this.moveX = this.moveY = this.zoom = this.pan = 0;
    this.muted = this.buttons !== 0;
    this.spent = this.fingers.size > 0;
    this.track.reset();
    if (this.transient) this.uncapture();
  }

  private readonly measure = (): void => {
    const r = this.el.getBoundingClientRect();
    this.left = r.left;
    this.top = r.top;
    this.width = Math.max(1, r.width);
    this.height = Math.max(1, r.height);
  };

  private readonly onEnter = (e: PointerEvent): void => { if (e.pointerType !== 'touch') { this.over = true; this.place(e); } };
  private readonly onLeave = (e: PointerEvent): void => { if (e.pointerType !== 'touch') this.over = false; };
  private readonly onMouseDown = (e: MouseEvent): void => { if (e.button !== 0) e.preventDefault(); };
  private readonly onCancel = (e: PointerEvent): void => { this.fingers.delete(e.pointerId); this.cancel(); if (!this.fingers.size) this.spent = this.touching = false; };
  private readonly onLost = (e: PointerEvent): void => {
    // Capture also ends when the mouse gets locked or a gesture is handed to the menu.
    if (e.pointerType !== 'touch' && this.buttons && !this.locked && !this.lockAsked && !this.muted) this.cancel();
  };

  private readonly onLock = (): void => {
    this.locked = document.pointerLockElement === this.el;
    this.lockAsked = false;
    this.sink.activity();
    if (!this.locked) {
      this.letGo(this.width / 2, this.height / 2, this.moved, true);
      this.dropRight();
      this.transient = false;
      this.track.reset();
    } else if (this.transient && !this.look) this.uncapture(); // the turn was over before the lock came
    else if (!this.look) this.track.reset();
  };

  /** The browser said no (too soon after the visitor left a lock, or not allowed here): the gesture goes on without, and asks again with the next one. */
  private readonly onLockRefused = (): void => { this.transient = false; };

  private place(e: PointerEvent): void {
    this.x = e.clientX - this.left;
    this.y = e.clientY - this.top;
  }

  /** While a panel has the input, the mouse is followed over the whole page: afterwards the hand knows where it went. */
  private readonly onAway = (e: PointerEvent): void => { if (!this.enabled && e.pointerType !== 'touch' && !this.locked) this.place(e); };

  private readonly onPointer = (e: PointerEvent): void => {
    if (!this.enabled) {
      // A press meanwhile, such as the one that puts a panel away, does nothing else when reading resumes.
      if (e.pointerType !== 'touch') { this.buttons = e.buttons; this.muted = e.buttons !== 0; }
      else if (e.type === 'pointerup') { this.fingers.delete(e.pointerId); if (!this.fingers.size) this.spent = false; }
      return;
    }
    this.touching = e.pointerType === 'touch';
    this.sink.activity();
    if (e.type === 'pointerdown') this.el.focus({ preventScroll: true });
    if (this.touching) this.touch(e);
    else this.mouse(e);
  };

  // --- Mouse and pen --------------------------------------------------------

  private mouse(e: PointerEvent): void {
    if (this.playing && !this.locked) {
      // Not captured yet: a press takes the mouse and does nothing else.
      this.place(e);
      this.buttons = e.buttons;
      if (e.type === 'pointerdown') { this.muted = true; this.capture(); }
      // The click that takes the mouse may be over before the browser has said that it has it.
      else if (!e.buttons) this.muted = false;
      return;
    }
    if (this.muted) {
      this.muted = e.buttons !== 0;
      this.buttons = e.buttons;
      this.place(e);
      return;
    }
    if (e.type === 'pointerdown' && !this.locked) this.holdPointer(e.pointerId);
    if (e.type === 'pointermove') this.travel(e);
    // Pressing a second button only sends a pointermove, so compare the whole button state every time.
    const changed = this.buttons ^ e.buttons;
    this.buttons = e.buttons;
    if (!changed) return;
    const t = this.timeOf(e);
    for (const [bit, button] of [[1, 0], [2, 2], [4, 1]]) if (changed & bit) this.button(button, (e.buttons & bit) !== 0, t, e.pointerId);
  }

  private travel(e: PointerEvent): void {
    const list = e.getCoalescedEvents?.() ?? [];
    const turning = this.look !== null || this.locked;
    let { x, y } = this;
    for (const c of list.length ? list : [e]) {
      const t = this.timeOf(c);
      let dx: number, dy: number;
      if (this.locked) { dx = c.movementX; dy = c.movementY; }
      else {
        const nx = c.clientX - this.left, ny = c.clientY - this.top;
        dx = nx - x; dy = ny - y; x = nx; y = ny;
      }
      if (!dx && !dy) continue;
      this.moved = t;
      if (this.working && !this.locked && this.look?.style !== 'aim') this.path.push(t / 1000, x, y);
      if (turning) this.track.push(t, dx, dy);
      if (this.look) this.look.travel += Math.hypot(dx, dy);
    }
    if (!this.locked) { this.x = x; this.y = y; }
    // Turning with the right button takes the mouse as soon as it really moves: the pointer then stays where
    // the turn began, instead of wandering off unseen (often to the edge of the screen) and pulling the hand
    // after it when the button comes up. A grab with the left button keeps the spot under the visible
    // pointer and takes the mouse only when it runs out of desk. A short right click opens the menu unlocked.
    const aiming = this.look?.style === 'aim' && this.look.travel >= CLICK_TRAVEL;
    if (this.look && !this.locked && !this.lockAsked && (aiming || this.atScreenEdge(e))) {
      this.lockAsked = true;
      this.capture(true);
    }
  }

  private atScreenEdge(e: PointerEvent): boolean {
    const s = screen as Screen & { availLeft?: number; availTop?: number };
    const l = s.availLeft ?? 0, t = s.availTop ?? 0;
    return e.screenX <= l + 1 || e.screenY <= t + 1 || e.screenX >= l + s.availWidth - 2 || e.screenY >= t + s.availHeight - 2;
  }

  private button(button: number, down: boolean, t: number, id: number): void {
    const { sink, aimX: x, aimY: y } = this;
    if (button === 0) {
      if (down) {
        if (this.captured || sink.forHands(x, y)) this.startWork(x, y, t, false);
        else if (!this.look) this.beginLook('grab', false, 0, id, t);
      } else if (this.working) this.letGo(x, y, t, false);
      else if (this.look?.button === 0) this.endLook(t);
      return;
    }
    if (this.captured) { if (button === 2) this.rightButton(down, t); return; }
    if (down) { if (!this.look) this.beginLook('aim', false, button, id, t); }
    else if (this.look?.button === button) this.endLook(t);
  }

  /**
   * Captured mouse: a short click of the right button opens the tool menu (as ever), held down it is the second function
   * of the tool. The menu then waits for the pointer to move towards a tool and for a click.
   */
  private rightButton(down: boolean, t: number): void {
    if (down) {
      this.right = { t, second: false };
      // Pressing the left button with it, or while it is held, makes it a modifier at once.
      if (this.working) this.second(this.right);
      return;
    }
    const right = this.right;
    this.right = null;
    if (!right) return;
    if (right.second) this.sink.alternate(false);
    else if (t - right.t < SECOND_AFTER && !this.working) this.sink.menu(this.aimX, this.aimY);
  }

  private second(right: { second: boolean }): void {
    right.second = true;
    this.sink.alternate(true);
  }

  /** Lets go of the second function, for whatever ends the gesture of the right button. */
  private dropRight(): void {
    if (this.right?.second) this.sink.alternate(false);
    this.right = null;
  }

  private beginLook(style: LookStyle, touch: boolean, button: number, id: number, t: number): void {
    this.track.reset();
    this.path.clear();
    this.look = { style, touch, button, id, x: this.x, y: this.y, startX: this.x, startY: this.y, t, travel: 0 };
  }

  private endLook(t: number): void {
    const look = this.look;
    if (!look) return;
    const still = look.travel < CLICK_TRAVEL * (look.touch ? 2 : 1);
    this.sink.glide(look.style, look.touch, t);
    this.look = null;
    if (look.style === 'aim') this.path.clear();
    if (this.locked && this.transient) this.uncapture();
    else if (!this.locked) this.lockAsked = false;
    if (!still || t - look.t > CLICK_TIME) return;
    if (look.button === 2) { this.sink.menu(look.x, look.y); return; }
    if (look.button !== 0) return;
    const { lastClick } = this;
    const twice = t - lastClick.t < DOUBLE_TIME && Math.hypot(look.x - lastClick.x, look.y - lastClick.y) < 12;
    this.lastClick = twice ? { x: 0, y: 0, t: -Infinity } : { x: look.x, y: look.y, t };
    if (twice && !look.touch) { this.stroll = null; this.capture(); }
    else this.stroll = { x: look.x, y: look.y, t: look.touch ? -Infinity : t };
  }

  private holdPointer(id: number): void { try { this.el.setPointerCapture(id); } catch { /* synthetic pointers cannot be captured */ } }

  /** Lets the element under the pointer receive the rest of the gesture. */
  private handOver(id: number): void {
    if (this.fingers.size) this.spent = true;
    else this.muted = true;
    try { this.el.releasePointerCapture(id); } catch { /* was not captured */ }
  }

  // --- Touch ----------------------------------------------------------------

  private touch(e: PointerEvent): void {
    const t = this.timeOf(e);
    const x = e.clientX - this.left, y = e.clientY - this.top;
    if (e.type === 'pointerdown') {
      this.fingers.set(e.pointerId, { x, y, startX: x, startY: y, t });
      this.holdPointer(e.pointerId);
      this.fingerDown(e.pointerId, x, y, t);
    } else if (e.type === 'pointermove') this.fingerMove(e, t);
    else this.fingerUp(e.pointerId, x, y, t);
  }

  private fingerDown(id: number, x: number, y: number, t: number): void {
    if (this.spent) return;
    const { fingers, sink } = this;
    if (fingers.size === 1) {
      this.x = x; this.y = y; this.moved = t;
      if (sink.forHands(x, y)) this.hand = { id, pending: true };
      else this.beginLook('grab', true, 0, id, t);
      return;
    }
    if (fingers.size > 2) return;
    if (this.hand && this.working && sink.carrying) {
      const held = { x: this.x, y: this.y };
      this.x = x; this.y = y;
      this.beginLook('grab', true, -1, id, t);
      this.x = held.x; this.y = held.y;
      return;
    }
    this.letGo(this.x, this.y, t, true);
    this.hand = null;
    this.look = null;
    this.stroll = null;
    const [a, b] = [...fingers.values()];
    const spread = Math.hypot(a.x - b.x, a.y - b.y);
    this.duo = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, spread, last: spread, kind: 'open', fast: false };
  }

  private fingerMove(e: PointerEvent, t: number): void {
    const f = this.fingers.get(e.pointerId);
    if (!f) return;
    const list = e.getCoalescedEvents?.() ?? [];
    for (const c of list.length ? list : [e]) {
      const nx = c.clientX - this.left, ny = c.clientY - this.top;
      if (this.look?.id === e.pointerId) {
        this.track.push(this.timeOf(c), nx - f.x, ny - f.y);
        this.look.travel += Math.hypot(nx - f.x, ny - f.y);
        this.look.x = nx; this.look.y = ny;
      }
      f.x = nx; f.y = ny;
    }
    if (this.spent) return;
    if (this.duo) { this.moveDuo(this.duo); return; }
    if (this.hand?.id === e.pointerId) {
      if (this.hand.pending && Math.hypot(f.x - f.startX, f.y - f.startY) > 8) this.startHand(this.hand, f);
      for (const c of list.length ? list : [e]) if (this.working) this.path.push(this.timeOf(c) / 1000, c.clientX - this.left, c.clientY - this.top);
      this.x = f.x; this.y = f.y; this.moved = t;
    }
  }

  private fingerUp(id: number, x: number, y: number, t: number): void {
    const f = this.fingers.get(id);
    this.fingers.delete(id);
    if (this.hand?.id === id) {
      if (f && this.hand.pending) this.startHand(this.hand, f);
      this.hand = null;
      this.letGo(x, y, t, false);
    }
    if (this.look?.id === id) this.endLook(t);
    if (this.duo) { this.duo = null; this.moveX = this.moveY = 0; this.fast = false; this.spent = true; }
    if (!this.fingers.size) this.spent = this.touching = false;
  }

  /** Starting late leaves room for a second finger, starting at the first spot keeps strokes complete. */
  private startHand(hand: { pending: boolean }, f: Finger): void {
    hand.pending = false;
    this.startWork(f.startX, f.startY, f.t, true);
  }

  private startWork(x: number, y: number, t: number, touch: boolean): void {
    if (this.right && !this.right.second) this.second(this.right);
    this.stroll = null;
    this.working = true;
    this.path.clear();
    this.path.push(t / 1000, x, y);
    this.sink.press(x, y, t, touch);
  }

  private letGo(x: number, y: number, t: number, cancelled: boolean): void {
    if (!this.working) return;
    this.working = false;
    const flick = { x: 0, y: 0 };
    if (!cancelled && !this.locked) {
      // Whoever pauses before letting go wants to put the thing down.
      const rest = 1 - smoothstep(35, 85, t - this.moved);
      const v = this.path.estimate(t / 1000);
      flick.x = v.x * rest;
      flick.y = v.y * rest;
    }
    this.sink.release(x, y, t, cancelled, flick);
  }

  /** Two fingers: pushed away from where they landed they walk, spread apart they move in. */
  private moveDuo(d: Duo): void {
    const [a, b] = [...this.fingers.values()];
    if (!a || !b) return;
    const dx = (a.x + b.x) / 2 - d.x, dy = (a.y + b.y) / 2 - d.y;
    const way = Math.hypot(dx, dy);
    const spread = Math.max(20, Math.hypot(a.x - b.x, a.y - b.y));
    if (d.kind === 'open') {
      if (Math.abs(Math.log(spread / d.spread)) > 0.12 && way < 26) { d.kind = 'pinch'; d.last = spread; }
      else if (way > 12) d.kind = 'move';
    }
    if (d.kind === 'pinch') {
      this.zoom += clamp(Math.log(spread / d.last), -0.5, 0.5);
      this.x = (a.x + b.x) / 2; this.y = (a.y + b.y) / 2;
      d.last = spread;
    }
    if (d.kind === 'move') {
      const reach = clamp(Math.min(this.width, this.height) * 0.16, 48, 110);
      const amount = clamp((way - 9) / reach, 0, 1);
      d.fast = d.fast ? way > reach * 1.35 : way > reach * 1.7;
      this.moveX = (dx / Math.max(way, 1)) * amount;
      this.moveY = (-dy / Math.max(way, 1)) * amount;
      this.fast = d.fast;
    }
  }

  // --- Wheel ----------------------------------------------------------------

  private readonly onWheel = (e: WheelEvent): void => {
    // Also keeps Ctrl+wheel and the pinch of a trackpad from scaling the page.
    e.preventDefault();
    if (!this.enabled) return;
    this.sink.activity();
    const unit = e.deltaMode === 1 ? 33.3 : e.deltaMode === 2 ? 300 : 1;
    const dy = e.deltaY * unit;
    if (e.ctrlKey && !this.ctrlHeld()) this.zoom -= clamp(dy / 100, -0.6, 0.6);
    else {
      this.zoom -= clamp(dy / 100, -4, 4) * NOTCH;
      this.pan += e.deltaX * unit;
    }
    if (!this.locked && !this.look) { this.x = e.clientX - this.left; this.y = e.clientY - this.top; }
  };
}

function prevent(e: Event): void { e.preventDefault(); }
