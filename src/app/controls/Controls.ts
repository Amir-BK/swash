/**
 * Camera and hands of the visitor. Reads mouse, keyboard, touch and gamepad,
 * moves the camera and tells the world through events what hands and feet do.
 * Call `update` once per frame, before physics and simulation.
 */
import type { PerspectiveCamera } from 'three/webgpu';
import { DOMAIN, type InteractionWorld, type Vec3 } from '../contracts.ts';
import type { Settings } from '../settings.ts';
import type { ActionId } from './bindings.ts';
import { CursorView } from './CursorView.ts';
import { Hands } from './Hands.ts';
import { Pad } from './input/Gamepad.ts';
import { Keyboard } from './input/Keyboard.ts';
import { Pointers, type LookStyle, type PointerSink } from './input/Pointers.ts';
import { Lens } from './Lens.ts';
import { Look } from './Look.ts';
import { clamp, copy, Glide, put, smoothstep, Spring, vec, wrapAngle } from './motion.ts';
import { glideTime, Moves } from './Moves.ts';
import { Steps } from './Steps.ts';
import type { Orb } from './Orb.ts';
import { TOOLS } from './tools.ts';
import type { ControlEvents, ControlOptions, ControlState, Device, SavedView, ToolId } from './types.ts';
import { EYE_HEIGHT, Walker, type MoveInput } from './Walker.ts';

const RAD = Math.PI / 180;
/** Radians per pixel of a captured or right-dragged mouse at 55 degrees field of view. */
const AIM_SPEED = 0.0021;
/** Degrees that a finger covers on the shorter side of the screen. */
const SWIPE = 78;
/** Seconds until an unused cursor fades out. */
const CURSOR_REST = 2.8;
/** Milliseconds: a shorter press on a key is a tap. */
const TAP = 240;
/** Log distance per second while a key changes the radius or the distance. */
const KEY_ZOOM = 1.5;
/** Strongest magnification of the wheel's lens zoom, like binoculars. */
const MAX_MAGNIFY = 8;

export interface ViewMove {
  /** Seconds; 0 cuts. Without it the distance decides. */
  duration?: number;
  /** Lifts the middle of the way by so many metres. */
  bow?: number;
}

interface Goal { x: number; z: number; stuck: number; turning: boolean }

export class Controls {
  readonly state: ControlState = {
    mode: 'walk', position: vec(), velocity: vec(), yaw: 0, pitch: 0, submersion: 0, depthAtFeet: 0, tool: 'hand',
    hover: { kind: 'sky', body: null, grabbable: false, point: vec(), distance: 0 },
    cursor: { visible: false, kind: 'none', x: 0, y: 0, point: vec(), normal: vec(0, 1, 0), radius: 0.08, charge: 0, strain: 0, active: false },
    carrying: null, locked: false, idle: false, device: 'mouse',
  };
  readonly events: ControlEvents;
  /** Seconds without input before the camera starts to drift, 0 turns it off. */
  idleAfter: number;
  /** Left drag and fingers pull the scene along like a panorama (`grab`) or push the view like in a game (`aim`). */
  dragStyle: LookStyle = 'grab';

  private readonly camera: PerspectiveCamera;
  private readonly world: InteractionWorld;
  private readonly settings: Settings;
  private readonly element: HTMLElement;
  private readonly pointers: Pointers;
  private readonly keyboard: Keyboard;
  private readonly pad = new Pad();
  private readonly lens = new Lens();
  private readonly look = new Look();
  private readonly walker: Walker;
  private readonly steps: Steps;
  private readonly hands: Hands;
  private readonly moves = new Moves();
  private readonly view: CursorView | null;
  private readonly calm = matchMedia('(prefers-reduced-motion: reduce)');
  private readonly unsubscribe: () => void;

  private readonly dolly = vec();
  private readonly move: MoveInput = { forward: 0, right: 0, up: 0, pace: 0, dolly: this.dolly, drift: this.moves.drift, carried: 0.6 };
  private readonly delta = { x: 0, y: 0 };
  /** Spot of the screen that a left drag holds on to. */
  private readonly hold = { x: 0, y: 0 };
  private drag: Pointers['look'] = null;
  private readonly a = vec();
  private readonly b = vec();
  private on = true;
  /** A panel has the input for a while; unlike `on` it leaves what the hands carry in them. */
  private resting = false;
  /** Reading stopped since the last frame: the hand stayed where it was and glides back to the pointer. */
  private away = false;
  /** Seconds since the last input of any kind, and since the last one that concerns the cursor. */
  private quiet = 0;
  private cursorRest = 0;
  private lastMoved = -Infinity;
  private toolKeys = 0;
  private crouchAt = 0;
  private tumble: { t: number; moved: number } | null = null;
  private goal: Goal | null = null;
  /** Lens zoom from the wheel, as the log of the magnification: 0 is the plain field of view. */
  private magnify = 0;
  private readonly padYaw = new Glide();
  private readonly padPitch = new Glide();
  private readonly panYaw = new Glide();
  private readonly panPitch = new Glide();
  private readonly fov = new Spring(55);
  private viewFov: number | null = null;
  /** Where the hand points, and how far that is from the real pointer after a drag with the right button. */
  private aimX = 0;
  private aimY = 0;
  private slipX = 0;
  private slipY = 0;
  private wasTurning = false;
  private under = false;
  private sinceCrossing = 1;
  /** The tool menu is open; the second value keeps its last button press away from the world. */
  private choosing = false;
  private chosen = 1;
  private lockedAlternate = false;

  constructor(options: ControlOptions) {
    const { element, camera, world, settings } = options;
    this.element = element;
    this.camera = camera;
    this.world = world;
    this.settings = settings;
    this.events = options.events ?? {};
    this.idleAfter = options.idleAfter ?? 45;
    this.walker = new Walker(world);
    this.steps = new Steps(world, this.events);
    this.hands = new Hands(world, this.lens, this.events, this.walker, (strength, ms) => { if (this.state.device === 'gamepad') this.pad.rumble(strength, ms); }, options.throwLimit);
    const timeOf = options.timeOf ?? ((e: Event): number => e.timeStamp);
    this.keyboard = new Keyboard(options.keyTarget ?? window, element, timeOf, options.keys, () => this.activity('keyboard'),
      // Without a menu Tab keeps its usual meaning, and an open one gets the keys.
      (action) => !this.choosing && (action !== 'menu' || this.events.toolMenu !== undefined) && (action !== 'spawn' || this.events.spawnMenu !== undefined) && (action !== 'undo' || this.events.undoSpawn !== undefined));
    this.pointers = new Pointers(element, this.sink(), timeOf, () => this.keyboard.held('down'));
    this.pointers.ego = options.ego ?? false;
    this.view = options.cursor === false ? null : new CursorView(element, world);
    if (this.view) element.style.cursor = 'none';

    // Start from wherever the camera has been put.
    const { x, y, z, w } = camera.quaternion;
    const yaw = Math.atan2(2 * (x * z + w * y), 1 - 2 * (x * x + y * y));
    this.look.set(yaw, Math.asin(clamp(2 * (w * x - y * z), -1, 1)));
    this.fov.snap(settings.get('fov'));
    this.walker.place(camera.position, 'walk');
    this.steps.reset(yaw);
    const offFov = settings.on('fov', () => { this.viewFov = null; });
    const offCursor = settings.on('cursor', () => { if (this.view) this.view.off = !settings.get('cursor'); }, true);
    this.unsubscribe = () => { offFov(); offCursor(); };
    const { width, height } = this.pointers;
    copy(this.state.position, this.walker.eye);
    this.lens.set(this.walker.eye, yaw, this.look.pitch, this.fov.value, width, height);
    this.aimX = width / 2;
    this.aimY = height / 2;
  }

  dispose(): void {
    this.hands.cancel();
    this.pointers.dispose();
    this.keyboard.dispose();
    this.view?.dispose();
    this.unsubscribe();
    this.element.style.cursor = '';
  }

  /** Off while a film has the stage: nothing is read, the cursor is gone and the hands let go; only the body keeps floating. */
  get enabled(): boolean { return this.on; }
  set enabled(on: boolean) {
    if (on === this.on) return;
    this.on = on;
    this.pointers.enabled = this.keyboard.enabled = this.reading;
    if (on) return;
    this.pointers.cancel();
    this.keyboard.releaseAll();
    this.hands.cancel();
    this.forget();
  }

  /**
   * Resting while a panel such as the settings has the input: nothing is read and the cursor is gone, like
   * `enabled = false`, but a stone in the hand stays there. A press or stroke under way ends without acting.
   */
  get paused(): boolean { return this.resting; }
  set paused(on: boolean) {
    if (on === this.resting) return;
    this.resting = on;
    this.pointers.enabled = this.keyboard.enabled = this.reading;
    if (!on) return;
    this.pointers.pause();
    this.keyboard.releaseAll();
    this.hands.pause();
    this.forget();
  }

  private get reading(): boolean { return this.on && !this.resting; }

  /** What keys and buttons were doing. Their releases come while nothing is read and never arrive. */
  private forget(): void {
    this.goal = null;
    this.tumble = null;
    this.toolKeys = 0;
  }

  /** `take` false: a step through the tools, which passes a bucket that stands somewhere by. */
  setTool(id: ToolId, take = true): void {
    this.hands.setTool(id, take);
    this.state.tool = id;
  }

  /** The water orb of the hands: drawn up, held, thrown and flooding, see Orb.ts. */
  get orb(): Orb { return this.hands.orb; }

  /** Radius of the current tool in metres. */
  get radius(): number { return this.hands.radius; }
  set radius(metres: number) { this.hands.resize(metres / this.hands.radius); }

  /** Captures the mouse. Browsers allow this only during a click or key press. */
  capture(): void { this.pointers.capture(); }

  /** Takes the cursor of the hands off the screen at once, for a picture that stands still (the pause menu). */
  hideCursor(): void {
    this.state.cursor.visible = false;
    this.view?.update(10, this.state.cursor, this.lens, 0);
  }

  /** Ego controls (ControlOptions.ego) where the browser can capture the mouse. */
  get ego(): boolean { return this.pointers.playing; }
  /** The mouse is captured and turns the view. */
  get captured(): boolean { return this.pointers.captured; }

  // --- Views --------------------------------------------------------------------

  saveView(): SavedView {
    const { walker, look } = this;
    const { x, y, z } = walker.eye;
    return { position: [x, y, z], yaw: wrapAngle(look.yaw), pitch: look.pitch, fov: this.fovGoal, mode: walker.mode, stance: walker.base };
  }

  /** Glides to a saved view, or cuts when it is far away or the visitor prefers less motion. */
  applyView(view: SavedView, move: ViewMove = {}): void {
    const { walker, look, moves, state, fov } = this;
    const from = { x: state.position.x, y: state.position.y, z: state.position.z, yaw: look.yaw + moves.offset.yaw, pitch: look.pitch + moves.offset.pitch, fov: fov.value + moves.offset.fov };
    this.halt();
    walker.place({ x: view.position[0], y: view.position[1], z: view.position[2] }, view.mode, view.stance);
    const yaw = from.yaw + wrapAngle(view.yaw - from.yaw);
    look.set(yaw, view.pitch);
    this.steps.reset(yaw);
    this.viewFov = view.fov;
    this.magnify = 0;
    fov.snap(view.fov);
    const { eye } = walker;
    const way = Math.hypot(from.x - eye.x, from.y - eye.y, from.z - eye.z);
    const duration = this.calm.matches ? 0 : (move.duration ?? (way > 45 ? 0 : glideTime(way, Math.hypot(yaw - from.yaw, look.pitch - from.pitch))));
    if (duration <= 0) {
      // A cut is there at once, also for a press that comes before the next frame.
      this.pose();
      this.events.cut?.();
      return;
    }
    moves.begin({ x: from.x - eye.x, y: from.y - eye.y, z: from.z - eye.z, yaw: from.yaw - yaw, pitch: from.pitch - look.pitch, fov: from.fov - view.fov }, duration, move.bow ?? Math.min(2.5, way * 0.06));
  }

  /** The opening: from low above the sand up to eye height. Any input takes over. */
  intro(seconds = 3.6): void {
    this.events.cut?.();
    if (this.calm.matches) return;
    const { yaw } = this.look;
    this.moves.begin({ x: Math.sin(yaw) * 1.5, y: 0.36 - this.walker.stance.value, z: Math.cos(yaw) * 1.5, yaw: 0.2, pitch: 0.05, fov: -5 }, seconds);
  }

  /** Walks to a place by itself until any movement key says otherwise. */
  walkTo(x: number, z: number): void { this.goal = { x, z, stuck: 0, turning: true }; }

  private halt(): void {
    this.hands.cancel();
    this.moves.stop();
    this.goal = null;
  }

  // --- Frame --------------------------------------------------------------------

  /** `dt` in seconds. `now` in milliseconds is only for tests that run on their own clock. */
  update(dt: number, now?: number): ControlState {
    if (!(dt > 0)) return this.state;
    const { pointers, keyboard, pad, look, walker, moves, hands, lens, state } = this;
    const clock = now ?? performance.now();
    this.quiet += dt;
    this.cursorRest += dt;
    this.chosen += dt;
    if (this.reading) {
      pointers.frame(clock);
      keyboard.frame(clock);
      const free = !this.choosing && this.chosen > 0.15;
      pad.poll((action, down) => { if (free || !down) this.act(action, down, clock); });
      if (!free) pad.rest();
      if (pad.active) this.activity('gamepad');
      for (const { action, down, t } of keyboard.edges) this.act(action, down, t);
      this.turn(dt, now ?? (document.timeline?.currentTime as number | null) ?? clock);
    }
    keyboard.edges.length = 0;
    keyboard.busy = hands.carrying;

    const reduced = this.calm.matches;
    state.idle = this.idleAfter > 0 && this.quiet > this.idleAfter;
    if (state.idle && !reduced && !hands.busy && !moves.running) {
      moves.breathe(dt, look.yaw, clamp(hands.hover.distance, 3, 14));
      look.turn(moves.driftYaw * dt, moves.driftPitch * dt);
    } else moves.wake();
    look.update(dt);

    this.steer(dt);
    walker.update(dt, look.yaw, look.pitch, this.move);
    this.steps.update(dt, walker, look.yaw, reduced ? 0 : this.settings.get('sway'));
    moves.update(dt);
    this.fov.step(this.fovGoal, 14, dt);
    this.pose();

    hands.aim.reach = walker.mode === 'fly' ? 14 : 7;
    hands.alternate = keyboard.held('alternate') || pad.held('alternate') || this.lockedAlternate;
    this.point(dt);
    const turning = keyboard.amount('turnLeft') - keyboard.amount('turnRight') + (pad.held('turnLeft') ? 1 : 0) - (pad.held('turnRight') ? 1 : 0);
    hands.update(dt, clock, this.aimX, this.aimY, hands.carrying ? clamp(turning, -1, 1) : 0);

    this.cross(dt);
    this.report();
    if (this.view) {
      this.view.place(pointers.left, pointers.top, pointers.width, pointers.height);
      this.view.update(dt, state.cursor, lens, hands.refused, hands.aim.asked);
    }
    // Presses arrive between frames and belong to the next one, like the physics counts them.
    hands.aim.frame++;
    return state;
  }

  private get fovGoal(): number {
    const plain = this.viewFov ?? this.settings.get('fov');
    return this.magnify ? (2 * Math.atan(Math.tan((plain * RAD) / 2) * Math.exp(-this.magnify))) / RAD : plain;
  }

  private activity(device: Device): void {
    this.quiet = 0;
    this.hands.device = this.state.device = device;
    this.moves.yield();
  }

  private sink(): PointerSink {
    const self = this;
    return {
      get carrying() { return self.hands.carrying; },
      activity() { self.activity(self.pointers.touching ? 'touch' : 'mouse'); },
      // While a menu is open it takes every press, so this one tells that it has gone.
      forHands: (x, y) => { this.choosing = false; return this.hands.reaches(x, y, this.pointers.touching); },
      press: (x, y, t, touch) => { this.goal = null; this.hands.down(x, y, t, touch); },
      release: (x, y, t, cancelled, flick) => this.hands.up(x, y, t, cancelled, flick),
      alternate: (down) => { this.lockedAlternate = down; },
      glide: (style, touch, t) => this.glide(style, touch, t),
      walkTo: (x, y) => this.stroll(x, y),
      menu: (x, y) => this.askMenu(x, y),
    };
  }

  // --- Looking --------------------------------------------------------------------

  /** Radians per pixel, yaw and pitch, for one kind of drag. */
  private gain(style: LookStyle, touch: boolean): [number, number] {
    const { lens, settings } = this;
    const speed = settings.get('sensitivity');
    const flip = settings.get('invertY') ? -1 : 1;
    if (style === 'aim' && !touch) {
      const k = AIM_SPEED * speed * (Math.tan((lens.fov * RAD) / 2) / Math.tan(27.5 * RAD));
      return [-k, -k * flip];
    }
    const k = speed * (touch ? (SWIPE * RAD) / Math.min(lens.width, lens.height) : lens.radiansPerPixel) * (style === 'grab' ? 1 : -1);
    // Close to the zenith the same way across the screen needs more yaw.
    return [k / Math.max(0.45, Math.cos(this.look.pitch)), k * flip];
  }

  private styleOf(drag: LookStyle | undefined): LookStyle { return drag === 'grab' ? this.dragStyle : 'aim'; }

  /** `frame` is the time up to which movements of the mouse are due. */
  private turn(dt: number, frame: number): void {
    const { look, delta, hands, pointers, keyboard, pad, settings } = this;
    const drag = pointers.look;
    if (drag && drag !== this.drag) { this.hold.x = drag.startX; this.hold.y = drag.startY; }
    this.drag = drag;
    if (drag || pointers.locked) {
      look.hold();
      pointers.track.take(frame, delta);
      if (delta.x || delta.y) this.swipe(delta.x, delta.y, this.styleOf(drag?.style), drag?.touch ?? false);
    }
    const speed = settings.get('sensitivity');
    const flip = settings.get('invertY') ? -1 : 1;
    if (pointers.pan) { look.turn(-pointers.pan * 0.0015 * speed, 0); pointers.pan = 0; }
    // A stick feels the same at any field of view.
    const reach = speed * clamp(this.lens.fov / 55, 0.5, 1.3);
    const kx = keyboard.amount('lookRight') - keyboard.amount('lookLeft');
    const ky = keyboard.amount('lookUp') - keyboard.amount('lookDown');
    const yaw = this.padYaw.step(-(pad.lookX * 2.7 + kx * 1.5) * reach, 22, dt);
    const pitch = this.padPitch.step((-pad.lookY * flip * 1.7 + ky * 1.1) * reach, 22, dt);
    if (yaw || pitch) { look.hold(); look.turn(yaw, pitch); }
    this.panAtEdge(dt, hands.carrying && !hands.grip.charging);
    if (this.goal && (drag || yaw || pitch)) this.goal.turning = false;
  }

  private swipe(dx: number, dy: number, style: LookStyle, touch: boolean): void {
    if (this.tumble && this.hands.carrying) {
      this.tumble.moved += Math.hypot(dx, dy);
      this.hands.grip.rotate(dx * 0.009, dy * 0.009);
      return;
    }
    const [yaw, pitch] = this.angles(dx, dy, style, touch);
    this.look.turn(yaw, pitch);
    this.hold.x += dx;
    this.hold.y += dy;
  }

  /** What a movement of the hand by (dx, dy) pixels means for the view. */
  private angles(dx: number, dy: number, style: LookStyle, touch: boolean): [number, number] {
    if (style === 'grab' && !touch) {
      // Not a fixed number of degrees per pixel: the spot that was taken stays under the pointer, also near the edges.
      const { lens, look, hold, a, b, settings } = this;
      const speed = settings.get('sensitivity');
      const [yaw, pitch] = look.pull(lens.local(hold.x, hold.y, a), lens.local(hold.x + dx, hold.y + dy, b));
      return [yaw * speed, pitch * speed * (settings.get('invertY') ? -1 : 1)];
    }
    const [kx, ky] = this.gain(style, touch);
    return [dx * kx, dy * ky];
  }

  /** The button went up at `t`: what is left of the movement counts, then the view may glide a little. */
  private glide(style: LookStyle, touch: boolean, t: number): void {
    const { delta, look } = this;
    const { track } = this.pointers;
    const kind = this.styleOf(style);
    track.rest(delta);
    this.swipe(delta.x, delta.y, kind, touch);
    if (this.calm.matches || this.tumble) return;
    track.speed(t, delta);
    const [x, y] = this.angles(delta.x * 0.01, delta.y * 0.01, kind, touch);
    const yaw = clamp(x * 100, -7, 7), pitch = clamp(y * 100, -4, 4);
    if (Math.hypot(yaw, pitch) > 0.4) look.glide(yaw, pitch, touch ? 0.28 : 0.14);
  }

  /** Carrying something to the edge of the picture turns the view after it. */
  private panAtEdge(dt: number, wanted: boolean): void {
    const { pointers, look } = this;
    let x = 0, y = 0;
    if (wanted && !pointers.locked && !pointers.look && (pointers.over || pointers.working)) {
      const { width: w, height: h } = pointers;
      const m = clamp(0.09 * Math.min(w, h * 1.6), 36, 120);
      x = clamp((pointers.x - w + m) / m, 0, 1) ** 2 - clamp((m - pointers.x) / m, 0, 1) ** 2;
      y = clamp((pointers.y - h + m) / m, 0, 1) ** 2 - clamp((m - pointers.y) / m, 0, 1) ** 2;
      if ((y < 0 && look.pitch > 0.6) || (y > 0 && look.pitch < -1.1)) y = 0;
    }
    const yaw = this.panYaw.step(-1.2 * x, 9, dt);
    const pitch = this.panPitch.step(-0.7 * y, 9, dt);
    if (!yaw && !pitch) return;
    look.turn(yaw, pitch);
    this.hands.grip.ignore(yaw, pitch);
  }

  // --- Walking ----------------------------------------------------------------------

  private steer(dt: number): void {
    const { move, walker, pointers, keyboard, pad } = this;
    const key = (a: ActionId): number => Math.max(keyboard.amount(a), pad.held(a) ? 1 : 0);
    let right = keyboard.amount('right') - keyboard.amount('left') + pad.moveX + pointers.moveX;
    let forward = keyboard.amount('forward') - keyboard.amount('back') + pad.moveY + pointers.moveY;
    const n = Math.max(1, Math.hypot(right, forward));
    right /= n;
    forward /= n;
    // The same keys jump and crouch, surface and dive, rise and sink in flight; nothing in the hand changes that.
    const up = key('up') - key('down');
    move.pace = Math.max(keyboard.amount('fast'), pad.fast || pointers.fast ? 1 : 0);
    if (right || forward || up > 0) this.goal = null;
    if (this.goal) [right, forward] = this.approach(dt, this.goal);
    move.right = right;
    move.forward = forward;
    move.up = clamp(up, -1, 1);
    this.advance(dt);
  }

  private approach(dt: number, goal: Goal): [number, number] {
    const { walker, look, move } = this;
    const dx = goal.x - walker.eye.x, dz = goal.z - walker.eye.z;
    const way = Math.hypot(dx, dz);
    // Stops one step short, so the place itself stays in view.
    const left = way - 1.3;
    goal.stuck = Math.hypot(walker.velocity.x, walker.velocity.z) < 0.2 ? goal.stuck + dt : 0;
    if (left < 0.02 || goal.stuck > 0.9 || walker.mode === 'fly') { this.goal = null; return [0, 0]; }
    if (goal.turning) look.turn(clamp(wrapAngle(Math.atan2(-dx, -dz) - look.yaw) * 1.1, -0.55, 0.55) * dt * smoothstep(0.5, 3, left), 0);
    move.pace = smoothstep(5, 16, left);
    const amount = clamp(left / 0.7, 0.12, 1) / way;
    const sin = Math.sin(look.yaw), cos = Math.cos(look.yaw);
    return [(cos * dx - sin * dz) * amount, -(sin * dx + cos * dz) * amount];
  }

  /** A click far away walks there. With the ball tool a tap throws there instead. */
  private stroll(x: number, y: number): void {
    const { hands } = this;
    if (hands.toss(x, y)) return;
    const target = hands.aim.at(this.lens, x, y, hands.hover);
    const far = target.kind === 'far' || (target.kind === 'body' && target.distance >= hands.aim.reach);
    if (far && this.walker.mode !== 'fly') this.walkTo(target.point.x, target.point.z);
  }

  /**
   * The wheel zooms like a lens (pinch on touch screens, ctrl-wheel on trackpads): every notch magnifies
   * by about a fifth, up to MAX_MAGNIFY, and the view turns slower in step. A stone in the hand, a tool
   * at work or the ring of a brush tool on the sand takes the wheel instead (distance, size; Hands.wheel). Walking toward the pointer is left to the keys and
   * to a click into the distance, so the wheel never moves the visitor.
   */
  private advance(dt: number): void {
    const { hands, dolly, pointers, keyboard, pad } = this;
    const size = keyboard.amount('bigger') - keyboard.amount('smaller') + (pad.held('bigger') ? 1 : 0) - (pad.held('smaller') ? 1 : 0);
    if (size) hands.wheel(size * KEY_ZOOM * dt, true);
    if (pointers.zoom) {
      if (!hands.wheel(pointers.zoom, this.toolKeys > 0)) this.magnify = clamp(this.magnify + pointers.zoom, 0, Math.log(MAX_MAGNIFY));
      pointers.zoom = 0;
    }
    // The walker still takes a dolly; nothing drives it since the wheel became a zoom.
    put(dolly, 0, 0, 0);
  }

  // --- Keys and buttons -----------------------------------------------------------

  private act(action: ActionId, down: boolean, t: number): void {
    const { hands, walker, aimX, aimY } = this;
    switch (action) {
      case 'tool1': case 'tool2': case 'tool3': case 'tool4': case 'tool5': case 'tool6': case 'tool7': case 'tool8':
        this.toolKeys = Math.max(0, this.toolKeys + (down ? 1 : -1));
        if (down) this.setTool(TOOLS[Number(action.slice(4)) - 1].id);
        break;
      case 'nextTool': case 'previousTool': {
        if (!down) break;
        const i = TOOLS.findIndex((tool) => tool.id === hands.tool);
        this.setTool(TOOLS[(i + (action === 'nextTool' ? 1 : TOOLS.length - 1)) % TOOLS.length].id, false);
        break;
      }
      case 'menu': if (down) this.askMenu(aimX, aimY); break;
      case 'spawn': if (down) this.askSpawn(aimX, aimY); break;
      case 'undo': if (down) this.events.undoSpawn?.(); break;
      case 'fly': if (down) this.toggleFly(); break;
      case 'up': if (down) walker.jump(); break;
      case 'down':
        if (down) this.crouchAt = t;
        else if (t - this.crouchAt < TAP && walker.mode === 'walk') walker.toggleCrouch();
        break;
      case 'throw': hands.throwing(down, aimX, aimY); break;
      case 'use':
        this.goal = null;
        if (down) hands.down(aimX, aimY, t, false);
        else hands.up(aimX, aimY, t, false, { x: 0, y: 0 });
        break;
      case 'tumble':
        if (down) this.tumble = { t, moved: 0 };
        else {
          if (this.tumble && hands.carrying && t - this.tumble.t < TAP && this.tumble.moved < 4) hands.grip.tipOver();
          this.tumble = null;
        }
        break;
      default:
    }
  }

  private toggleFly(): void {
    const { walker } = this;
    this.goal = null;
    if (walker.mode !== 'fly' || !walker.outside) { walker.toggleFly(); return; }
    // Far out over the sea there is nothing to stand on: return to the edge of the beach.
    const { eye } = walker;
    const edge = DOMAIN / 2 - 4;
    this.applyView({ ...this.saveView(), position: [clamp(eye.x, -edge, edge), eye.y, clamp(eye.z, -edge, edge)], mode: 'walk', stance: EYE_HEIGHT }, { duration: 2.6 });
  }

  private askMenu(x: number, y: number): void {
    const { events, pointers, state } = this;
    if (!events.toolMenu) return;
    this.choosing = true;
    events.toolMenu({
      x: x + pointers.left, y: y + pointers.top, tools: TOOLS, current: state.tool,
      onPick: (id) => this.setTool(id as ToolId),
      onClose: () => { if (this.choosing) this.chosen = 0; this.choosing = false; },
    });
  }

  /** The spawn menu: like the tool menu it has the keys until it is gone. */
  private askSpawn(x: number, y: number): void {
    const { events, pointers } = this;
    if (!events.spawnMenu) return;
    this.choosing = true;
    events.spawnMenu({
      x: x + pointers.left, y: y + pointers.top, key: this.keyboard.codeOf('spawn') ?? 'KeyB',
      onClose: () => { if (this.choosing) this.chosen = 0; this.choosing = false; },
    });
  }

  // --- Results ------------------------------------------------------------------------

  /** Puts body, step sway and running camera move together. */
  private pose(): void {
    const { state, walker, look, steps, moves, lens, camera, pointers } = this;
    const { offset } = moves;
    const { position: p } = state;
    put(p, walker.eye.x + steps.sway.x + offset.x, walker.eye.y + steps.sway.y + offset.y, walker.eye.z + steps.sway.z + offset.z);
    if (offset.x || offset.y || offset.z) p.y = Math.max(p.y, this.world.sample(p.x, p.z).sand + 0.2);
    const yaw = (state.yaw = look.yaw + offset.yaw);
    const pitch = (state.pitch = look.pitch + offset.pitch);
    const fov = this.fov.value + offset.fov;
    lens.set(p, yaw, pitch, fov, pointers.width, pointers.height);
    camera.position.set(p.x, p.y, p.z);
    const sy = Math.sin(yaw / 2), cy = Math.cos(yaw / 2), sp = Math.sin(pitch / 2), cp = Math.cos(pitch / 2);
    camera.quaternion.set(cy * sp, sy * cp, -sy * sp, cy * cp);
    if (camera.fov !== fov) { camera.fov = fov; camera.updateProjectionMatrix(); }
  }

  /** Where the hand points: under the pointer, or in the middle with a captured mouse or a gamepad. */
  private point(dt: number): void {
    const { pointers } = this;
    // While a panel has the input, the hand and what it holds stay where they are.
    if (!this.reading) { this.away = true; return; }
    const centred = pointers.captured || this.state.device === 'gamepad' || pointers.moved === -Infinity;
    const x = centred ? pointers.width / 2 : pointers.aimX;
    const y = centred ? pointers.height / 2 : pointers.aimY;
    // After a drag or a panel the hand returns to the pointer instead of jumping there.
    const turning = pointers.look?.style === 'aim';
    if ((this.wasTurning && !turning) || this.away) { this.slipX = this.aimX - x; this.slipY = this.aimY - y; }
    this.wasTurning = turning;
    this.away = false;
    const fade = Math.exp(-15 * dt);
    this.slipX = Math.abs(this.slipX) < 0.3 ? 0 : this.slipX * fade;
    this.slipY = Math.abs(this.slipY) < 0.3 ? 0 : this.slipY * fade;
    this.aimX = x + this.slipX;
    this.aimY = y + this.slipY;
  }

  /** Eyes passing through the surface, and jumps into the water. */
  private cross(dt: number): void {
    const { state, events, walker } = this;
    const { x, y, z } = state.position;
    const s = this.world.sample(x, z);
    const position: Vec3 = { x, y: s.level, z };
    state.submersion = s.depth > 0 ? smoothstep(-0.04, 0.05, s.level - y) : 0;
    this.sinceCrossing += dt;
    if (walker.plunged > 1) {
      const energy = clamp(0.2 + walker.plunged * 0.1, 0, 1);
      events.waterImpulse?.({ x, z, radius: 0.4, lift: -0.1 * energy, radial: 1.6 * energy, foam: 0.7 * energy });
      events.spray?.({ kind: 'splash', position, direction: { x: 0, y: 1, z: 0 }, speed: 2 + 2.5 * energy, spread: 0.6, count: Math.round(160 * energy), size: 0.003, radius: 0.35 });
      events.audio?.({ kind: 'splash', position, energy, size: 0.5, wetness: 1 });
    }
    const under = this.under ? state.submersion > 0.35 : state.submersion > 0.65;
    if (under === this.under) return;
    this.under = under;
    // A wave that only just washes over the eyes makes no second entrance.
    if (this.sinceCrossing < 0.5) return;
    this.sinceCrossing = 0;
    const energy = clamp(0.28 + 0.22 * Math.abs(walker.velocity.y), 0, 0.8);
    events.audio?.({ kind: under ? 'dive' : 'surface', position, energy, size: 0.4, wetness: 1 });
    events.waterImpulse?.({ x, z, radius: 0.3, lift: (under ? -0.04 : 0.03) * energy, radial: 0.5 * energy, foam: 0.35 * energy });
    events.spray?.({ kind: under ? 'splash' : 'drip', position, direction: { x: 0, y: under ? 1 : -1, z: 0 }, speed: under ? 1.4 : 0.4, spread: 0.7, count: under ? 36 : 14, size: 0.0025, radius: 0.28 });
  }

  private report(): void {
    const { state, hands, walker, moves, pointers } = this;
    const { hover, cursor } = state;
    const target = hands.hover;
    state.mode = walker.mode;
    copy(state.velocity, walker.velocity);
    state.depthAtFeet = walker.depth;
    state.tool = hands.tool;
    state.carrying = hands.carrying ? hands.grip.body : null;
    state.locked = pointers.captured;
    hover.kind = target.kind;
    hover.body = target.body?.body ?? null;
    hover.grabbable = target.body?.grabbable ?? false;
    hover.distance = target.distance;
    copy(hover.point, target.point);

    hands.describe(cursor);
    cursor.x = this.aimX;
    cursor.y = this.aimY;
    // What is carried may be held somewhere else than under the pointer, for example between two touches.
    if (cursor.kind === 'carry' || cursor.kind === 'haul') this.lens.project(hands.grip.point.x, hands.grip.point.y, hands.grip.point.z, cursor);
    if (pointers.moved !== this.lastMoved || hands.busy || pointers.look || (state.device === 'gamepad' && this.quiet < 1)) {
      this.lastMoved = pointers.moved;
      this.cursorRest = 0;
    }
    // With ego controls the mouse shows the hands only once it is captured: before that a click only takes it.
    const waiting = pointers.playing && !pointers.locked && state.device === 'mouse';
    const present = !waiting && (state.device === 'gamepad' || pointers.captured || (state.device === 'touch' ? hands.busy : pointers.over || hands.busy));
    // A captured mouse keeps its mark in the middle, as the crosshair of a game: it is where the hands work.
    const resting = this.cursorRest >= CURSOR_REST && !(pointers.captured && pointers.playing);
    cursor.visible = this.reading && present && !this.choosing && !moves.running && !resting && pointers.look?.style !== 'grab';
  }
}
