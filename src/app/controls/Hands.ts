/** One button for everything: decides what a press means, and says so beforehand through the cursor. */
import { CARRY } from '../../physics/Carry.ts';
import type { InteractionWorld, Vec3 } from '../contracts.ts';
import { Aim, makeTarget, type Target } from './Aim.ts';
import { Bucket } from './Bucket.ts';
import { Grip, type Flick } from './Grip.ts';
import type { Lens } from './Lens.ts';
import { approach, clamp, copy, put, vec } from './motion.ts';
import { Orb } from './Orb.ts';
import { BALL_CLASSES, BALL_GROWTH, SAND_BALL_DENSITY, sandBallsOf } from './sandballs.ts';
import { Strokes } from './Strokes.ts';
import { TOOLS, toolById } from './tools.ts';
import type { ControlEvents, Cursor, CursorKind, Device, ToolId } from './types.ts';

/** A press shorter than this is a click: the stone stays in the hand without holding the button. */
const CLICK_TIME = 260;
/** Holding a stone that way and pressing longer than this builds up a throw. */
const CHARGE_AFTER = 170;
/** Pixels around the pointer within which a stone still counts as hit. */
const TOLERANCE: Record<Device, number> = { mouse: 6, keyboard: 10, touch: 24, gamepad: 34 };
/**
 * The bucket in the hands, held ahead (not with a finger): metres from the eyes to its middle along the line of sight,
 * at first and at least and at most. The wheel moves it in steps of a fifth of the way, like a stone in the hand.
 * Sand, water or a stone nearer than that along the line take it closer, so it floats this far in front of them.
 */
const BUCKET_AHEAD = 1.3;
const BUCKET_NEAR = 0.7;
const BUCKET_FAR = 3.2;
const BUCKET_FRONT = 0.2;
const DOWN: Vec3 = { x: 0, y: -1, z: 0 };

/** A notch of the wheel (or this much of a held size key) changes a handful of damp sand by one size. */
const SIZE_STEP = 0.2;

/** `formed`: the press took up the handful of sand now in the hand, and keeps it growing while held. */
interface Press { t: number; x: number; y: number; touch: boolean; took: boolean; travel: number; formed?: boolean }

/**
 * Tools with a ring on the sand: the wheel sets their size as soon as the ring lies there, as the brush of a paint or
 * sculpting program follows the wheel or [ and ], without a press first. Pointed at the sky, a stone or the distance,
 * the wheel zooms as with every other tool.
 */
export const BRUSHES: ReadonlySet<ToolId> = new Set<ToolId>(['shovel', 'pour', 'stick', 'wall']);

const sandBallMass = (radius: number): number => (SAND_BALL_DENSITY * 4 * Math.PI * radius ** 3) / 3;

export class Hands {
  tool: ToolId = 'hand';
  readonly radii = Object.fromEntries(TOOLS.map((t) => [t.id, t.radius])) as Record<ToolId, number>;
  readonly hover = makeTarget();
  readonly aim: Aim;
  readonly grip: Grip;
  readonly strokes: Strokes;
  readonly bucket: Bucket;
  /** The water orb: drawn up out of the water, held, thrown, see Orb.ts. */
  readonly orb: Orb;
  /** Shovel and heap change places. */
  alternate = false;
  device: Device = 'mouse';
  /** Seconds left of the trembling that answers a grip on something too heavy, or a stone that slipped out of the hands. */
  refused = 0;
  /** 0..1: how hard the hands pull at a dragged stone that does not follow. */
  strain = 0;
  private strained = 0;
  private press: Press | null = null;
  private throwKey = false;
  /** The press took the bucket back: its release does nothing more. */
  private taking = false;
  /** The throw key set the bucket down and is still held. */
  private setting = false;
  private readonly spot = makeTarget();
  /** Metres ahead at which the bucket is held, see BUCKET_AHEAD; where its middle is then, and the spot below it, as a target. */
  bucketAhead = BUCKET_AHEAD;
  private readonly bucketHeld = vec();
  private readonly ahead = makeTarget();
  private readonly ray = vec();
  private readonly balls = new Set<number>();
  /** Where a carried thing rests on the screen while no finger holds it. */
  private restX = 0;
  private restY = 0;
  private settled = true;
  /** A handful of damp sand that grows in the hand while the press that formed it goes on: where its sand comes from, and how large it is by now. */
  private growing: { x: number; z: number; radius: number; handful: boolean } | null = null;
  /** Wheel or size keys gathered towards the next size of a handful of damp sand. */
  private sizing = 0;

  constructor(
    private readonly world: InteractionWorld, private readonly lens: Lens, private readonly events: ControlEvents,
    private readonly visitor: { readonly velocity: Vec3 }, private readonly rumble: (strength: number, ms: number) => void, throwLimit?: (mass: number) => number,
  ) {
    this.aim = new Aim(world);
    this.grip = new Grip(world, throwLimit);
    this.strokes = new Strokes(world, events, rumble);
    this.bucket = new Bucket(world, events, rumble);
    this.orb = new Orb(world, events, rumble);
  }

  get carrying(): boolean { return this.grip.active; }
  /** A handful of sand rests in the hand. */
  get sandBall(): boolean { return this.grip.active && this.grip.palm; }
  get busy(): boolean { return this.press !== null || this.grip.active; }
  get radius(): number { return this.radii[this.tool]; }

  /**
   * Another tool sets the bucket down where it is (Bucket.update); the bucket tool calls it back when it stands
   * within reach. A step through the tools (`take` false, a gamepad's shoulder buttons) leaves it standing.
   */
  setTool(id: ToolId, take = true): void {
    if (id === 'bucket' && !this.grip.active) this.bucket.choose(this.lens.eye, this.aim.reach, take);
    if (id === this.tool) return;
    if (this.strokes.active) { this.strokes.end(); this.press = null; }
    this.tool = id;
    this.events.toolChange?.(id);
  }

  resize(factor: number): void {
    const { min, max } = toolById(this.tool);
    this.radii[this.tool] = clamp(this.radii[this.tool] * factor, min, max);
  }

  /** Would a press here reach something? Otherwise the gesture belongs to the view. */
  reaches(x: number, y: number, touch: boolean): boolean {
    const { grip, lens } = this;
    if (grip.active) {
      if (!touch) return true;
      const at = { x: 0, y: 0 };
      if (!lens.project(grip.point.x, grip.point.y, grip.point.z, at)) return false;
      const size = grip.radius / (lens.radiansPerPixel * Math.max(0.4, this.distanceTo(grip.point)));
      return Math.hypot(at.x - x, at.y - y) < Math.max(64, size * 1.4);
    }
    // With a mouse the right button still looks around, a finger needs the sky for that.
    if (this.tool === 'ball' && !touch) return true;
    const target = this.aim.near(lens, x, y, touch ? TOLERANCE.touch : TOLERANCE.mouse, this.spot);
    // The orb draws from water as far as one points, and an orb in the hands goes wherever it is pointed, even into the sky.
    if (this.tool === 'orb') return this.orb.inHand ? !touch || target.kind !== 'sky' : this.orb.drawable(target, lens.eye);
    if (touch && target.kind !== 'body') {
      const rim = clamp(0.07 * lens.width, 30, 80);
      if (x < rim || x > lens.width - rim) return false;
    }
    return target.kind === 'sand' || target.kind === 'water' || (target.kind === 'body' && target.distance < this.aim.reach);
  }

  /** `t` in milliseconds. */
  down(x: number, y: number, t: number, touch: boolean): void {
    const { grip, aim, lens } = this;
    const press: Press = { t, x, y, touch, took: false, travel: 0 };
    this.press = press;
    if (grip.active) return;
    const target = aim.near(lens, x, y, touch ? TOLERANCE.touch : TOLERANCE[this.device], this.spot);
    // The bucket where it stands: the bucket tool and the bare hand take it back.
    if ((this.tool === 'bucket' || this.tool === 'hand') && this.bucket.over(target, lens.eye, aim.reach)) {
      this.bucket.take();
      this.taking = true;
      this.setTool('bucket');
      this.rumble(0.2, 60);
      return;
    }
    if (this.tool === 'bucket') {
      if (this.bucket.inHand) this.bucket.press(this.bucketSpot(x, y, target), this.alternate, aim.reach);
      else { this.refused = 0.34; this.rumble(0.35, 130); }
      return;
    }
    if (this.tool === 'orb') {
      // No water to draw from there, and nothing in the hands to throw: the hands shake.
      if (!this.orb.press(target, this.alternate, lens.eye)) { this.refused = 0.34; this.rumble(0.35, 130); }
      return;
    }
    const { body } = target;
    const ball = body !== null && this.balls.has(body.body);
    if (body && body.distance < aim.reach && (this.tool !== 'ball' || ball)) {
      press.took = body.grabbable && grip.take(body, lens, x, y, aim.reach, ball);
      if (press.took) this.rumble(clamp(0.18 + body.mass / 120, 0, 0.6), 70);
      else { this.refused = 0.34; this.rumble(0.35, 130); }
      this.settled = true;
      return;
    }
    if (this.tool === 'ball') { press.took = this.conjure(x, y); return; }
    this.strokes.begin(this.tool, target, aim.submerged);
  }

  up(x: number, y: number, t: number, cancelled: boolean, flick: Flick): void {
    const { press, grip, strokes } = this;
    this.press = null;
    if (this.taking) { this.taking = false; return; }
    if (this.bucket.pressed) { this.bucket.release(); return; }
    if (this.orb.pressed) {
      if (cancelled) this.orb.pause();
      else this.orb.release(this.aim.at(this.lens, x, y, this.spot), this.lens.ray(x, y, this.ray));
      return;
    }
    if (strokes.active) { if (cancelled) strokes.drop(); else strokes.end(); return; }
    if (!press || !grip.active) return;
    if (cancelled) { this.growing = null; grip.drop(); return; }
    // A handful just taken stays in the hand, as after a click; it stops growing at the nearest size.
    if (press.formed) { this.stopGrowing(); this.settled = !press.touch; this.restX = x; this.restY = y; return; }
    const held = t - press.t;
    const still = press.travel + Math.hypot(x - press.x, y - press.y) < (press.touch ? 14 : 6);
    // Sand in the hand: a click presses it onto the beach where the pointer is, or pours it out there.
    if (grip.palm && held < CLICK_TIME && still) { this.lay(); return; }
    if (press.took && !grip.ball && held < CLICK_TIME && still) { this.settled = !press.touch; this.restX = x; this.restY = y; return; }
    // A ball wants to fly, a click is enough. A stone in the hand waits for a longer press. A fast hand beats both.
    const powered = grip.ball || (!press.took && grip.charging && held > CHARGE_AFTER + 120);
    const hand = Math.hypot(flick.x, flick.y) * this.lens.radiansPerPixel * this.distanceTo(grip.point) * this.gain;
    if (powered && hand < 0.7 * grip.power) this.thrown(grip.hurl(this.lens, x, y, this.visitor.velocity));
    else this.letGo(x, y, t, flick);
  }

  /**
   * The throw key: hold to build up power, release to throw. With the bucket in the hands it sets the bucket
   * down, gently, at the pointer when that is within reach. Returns false when there is nothing to throw.
   */
  throwing(down: boolean, x: number, y: number): boolean {
    const { grip } = this;
    if (this.tool === 'orb' && !grip.active) {
      // Thrown as the key comes up, where the pointer is then.
      if (down) { this.throwKey = this.orb.inHand; return this.throwKey; }
      if (!this.throwKey) return false;
      this.throwKey = false;
      this.orb.hurl(this.aim.at(this.lens, x, y, this.spot), this.lens.ray(x, y, this.ray));
      return true;
    }
    if (down) {
      if (!grip.active) {
        if (this.tool !== 'bucket' || !this.bucket.inHand) return false;
        const hover = this.bucketSpot(x, y, this.hover);
        const spot = (hover.kind === 'sand' || hover.kind === 'water' || hover.kind === 'body') && hover.distance < this.aim.reach;
        // Nowhere near there would it stand upright: the hands shake, and keep it.
        if (this.bucket.setDown(spot ? hover.point : null, this.lens.eye)) this.setting = true;
        else { this.refused = 0.34; this.rumble(0.35, 130); }
        return true;
      }
      this.throwKey = true;
      return true;
    }
    if (this.setting) { this.setting = false; return true; }
    if (!this.throwKey) return false;
    this.throwKey = false;
    if (grip.active) {
      this.press = null;
      this.thrown(grip.hurl(this.lens, x, y, this.visitor.velocity));
    }
    return true;
  }

  /**
   * Wheel in log distance while something is in the hand, a tool works or the ring of a brush tool lies on the sand
   * (its size). False when the wheel is free to zoom.
   */
  wheel(zoom: number, toolKey: boolean): boolean {
    if (this.sandBall) { this.resizeBall(zoom); return true; }
    if (this.grip.active) { this.grip.push(zoom); return true; }
    if (this.holdsAhead) {
      this.bucketAhead = clamp(this.bucketAhead * Math.exp(zoom), BUCKET_NEAR, BUCKET_FAR);
      return true;
    }
    if (this.tool === 'orb' && this.orb.inHand) {
      // Further ahead or closer; a large orb never comes closer than it fits into the view.
      this.orb.ahead = clamp(Math.max(this.orb.ahead, 1.4) * Math.exp(zoom), 1.4, 30);
      return true;
    }
    if (!this.strokes.active && !toolKey && !this.ringOnSand) return false;
    this.resize(Math.exp(zoom * 0.8));
    return true;
  }

  /** The ring of a brush tool lies on the sand within reach: the wheel sets its size. */
  private get ringOnSand(): boolean {
    const { hover, tool } = this;
    if (!BRUSHES.has(tool) || this.grip.active) return false;
    const bed = hover.kind === 'sand' || (hover.kind === 'water' && hover.depth <= 1);
    return bed && hover.distance < this.aim.reach;
  }

  /** A tap into the distance with the ball tool on a touch screen. */
  toss(x: number, y: number): boolean {
    if (this.tool !== 'ball' || this.grip.active || !this.conjure(x, y)) return false;
    this.grip.charge = 0.35;
    this.thrown(this.grip.hurl(this.lens, x, y, this.visitor.velocity));
    return true;
  }

  /** Lets go of everything without a throw. */
  cancel(): void {
    this.growing = null;
    this.bucket.release();
    this.orb.pause();
    this.strokes.drop();
    this.grip.drop();
    this.press = null;
    this.throwKey = false;
    this.taking = false;
    this.setting = false;
  }

  /** A panel takes over for a while: a stroke or press under way ends without effect, what is carried stays in the hand. */
  pause(): void {
    this.stopGrowing();
    this.bucket.release();
    this.orb.pause();
    this.strokes.drop();
    this.press = null;
    this.throwKey = false;
    this.taking = false;
    this.setting = false;
    this.grip.charging = false;
  }

  /** After the camera has moved. `turn` -1..1 rotates what is carried, `now` in milliseconds. */
  update(dt: number, now: number, x: number, y: number, turn: number): void {
    const { grip, hover, lens, press } = this;
    this.refused = Math.max(0, this.refused - dt);
    if (press) press.travel = Math.max(press.travel, Math.hypot(x - press.x, y - press.y));
    if (grip.active && this.device === 'touch') {
      // Without a finger on it the stone moves to where it neither hides the view nor gets lost.
      const gx = press ? x : this.settled ? this.restX : lens.width / 2;
      const gy = press ? y : this.settled ? this.restY : lens.height * 0.64;
      const k = approach(press ? 26 : 7, dt);
      this.restX += (gx - this.restX) * k;
      this.restY += (gy - this.restY) * k;
      x = this.restX;
      y = this.restY;
    }
    // A handful that has run out leaves the hand empty, without the shake of something that slipped.
    if (grip.palm && sandBallsOf(this.world)?.sandBallState(grip.body) == null) { this.growing = null; grip.drop(); }
    if (grip.palm) sandBallsOf(this.world)?.openHandful(grip.body, this.alternate);
    if (grip.active) this.aim.at(lens, x, y, hover);
    else this.aim.near(lens, x, y, TOLERANCE[this.device], hover);
    const pressing = press !== null && now - press.t > CHARGE_AFTER;
    grip.charging = grip.active && (this.throwKey || (pressing && (grip.ball || !press.took)));
    grip.update(dt, now, lens, x, y, hover, turn);
    if (grip.slipped) {
      // Stuck for too long, for example a heavy stone on dry sand: the hands lose it, and the cursor shakes a little longer than for a refusal.
      grip.slipped = false;
      this.refused = 0.5;
      this.rumble(0.45, 150);
    }
    this.feelStrain(dt);
    this.strokes.update(dt, hover, this.aim.reach, lens, x, y, this.radius, this.alternate);
    // Only a hand that rests on the sand right now takes up a handful, never a press on what it already holds.
    if (press && !press.took && this.strokes.active && this.strokes.gather >= 1) this.gathered(press, x, y);
    if (press?.formed && this.growing) this.grow(dt);
    this.bucket.update(dt, this.bucketSpot(x, y, hover), lens, this.aim.reach, this.tool === 'bucket' && !grip.active, this.holdsAhead ? this.bucketHeld : null);
    this.orb.update(dt, hover, lens, lens.ray(x, y, this.ray), this.tool === 'orb' && !grip.active);
  }

  /** The world tells how hard the hands pull at what does not follow; gamepads feel it as well. */
  private feelStrain(dt: number): void {
    const said = this.grip.active ? (this.world as InteractionWorld & { readonly strain?: number }).strain : 0;
    this.strain = clamp(said ?? 0, 0, 1);
    this.strained -= dt;
    if (this.strain > 0.35 && this.strained <= 0) {
      this.strained = 0.28;
      this.rumble(0.12 + 0.3 * this.strain, 70);
    }
  }

  /** What the cursor has to tell right now. */
  describe(out: Cursor): void {
    const { hover, grip, strokes, tool } = this;
    const { body } = hover;
    out.charge = Math.max(grip.charge, strokes.active ? strokes.gather : 0);
    out.active = strokes.active || grip.active;
    out.radius = this.radius;
    copy(out.normal, hover.normal);
    copy(out.point, hover.bed);
    out.strain = this.strain;
    let kind: CursorKind;
    if (grip.palm) {
      // Sand in the hand: the cursor shows where a click would press it onto the beach, or pour it out.
      const there = (hover.kind === 'sand' || hover.kind === 'water' || hover.kind === 'body') && hover.distance < this.aim.reach;
      kind = there ? (this.growing?.handful || sandBallsOf(this.world)?.isHandful(grip.body) ? 'pour' : 'press') : 'dot';
      copy(out.point, there ? hover.point : grip.point);
      out.radius = grip.radius;
      if (this.growing && !this.growing.handful) out.charge = (this.growing.radius - BALL_CLASSES[0]) / (BALL_CLASSES[BALL_CLASSES.length - 1] - BALL_CLASSES[0]);
    } else if (grip.active) {
      kind = !grip.ball && !this.lifts(grip.mass) ? 'haul' : 'carry';
      copy(out.point, grip.point);
      out.radius = grip.radius;
    } else if (!strokes.active && (tool === 'bucket' || tool === 'hand') && this.bucket.over(hover, this.lens.eye, this.aim.reach)) {
      // The bucket where it stands, within reach: a press takes it.
      kind = 'take';
      this.bucket.centre(out.point);
      out.radius = 0.14;
      out.tilt = 0;
      out.fill = this.bucket.fullness;
    } else if (tool === 'bucket' && !this.bucket.inHand) {
      // The hands are empty: the bucket stands somewhere else, and the cursor points there.
      kind = 'away';
      this.bucket.centre(out.point);
      out.tilt = 0;
      out.fill = this.bucket.fullness;
    } else if (tool === 'bucket') {
      kind = this.bucket.describe(out, this.holdsAhead ? this.ahead : hover, this.aim.reach, this.alternate);
      out.active = this.bucket.pressed;
    } else if (tool === 'orb') {
      kind = this.orb.describe(out, hover, this.lens.eye, this.alternate);
      out.active = this.orb.pressed;
    } else if (strokes.active) {
      kind = strokes.stirring ? 'stir' : this.cue();
      copy(out.point, strokes.tip);
    } else if (hover.kind === 'sky') kind = tool === 'ball' ? 'ball' : 'dot';
    // A stone out of reach is a place to walk to, like the ground beyond reach.
    else if (hover.kind === 'far' || (body && hover.distance >= this.aim.reach)) kind = tool === 'ball' ? 'ball' : 'go';
    else if (body && hover.distance < this.aim.reach && (tool !== 'ball' || this.balls.has(body.body))) {
      // Too heavy to lift: the hands can only drag or roll it, or it does not move at all.
      kind = !body.grabbable ? 'heavy' : this.lifts(body.mass) ? 'grab' : 'drag';
      copy(out.point, body.point);
      out.radius = body.radius;
    } else if (tool === 'ball') kind = 'ball';
    else if (hover.kind === 'water' && hover.depth > (tool === 'hand' ? 0.045 : 1)) {
      kind = tool === 'hand' ? 'stir' : 'dot';
      copy(out.point, hover.point);
    } else kind = this.cue();
    out.kind = kind;
  }

  /** Light enough to lift, or god mode; heavier ones the hands only drag. */
  private lifts(mass: number): boolean { return mass <= CARRY.maxMass || (this.world.god ?? false); }

  private cue(): CursorKind {
    const { tool, alternate } = this;
    if (tool === 'hand') return 'press';
    if (tool === 'stick') return 'groove';
    if (tool === 'wall') return 'wall';
    return (tool === 'pour') !== alternate ? 'pour' : 'dig';
  }

  /** Fingers have a short way on a small screen, and a light ball leaves the hand faster than a stone. */
  private get gain(): number { return (this.device === 'touch' ? 2 : 1) * (this.grip.ball ? 2 : 1); }

  private letGo(x: number, y: number, t: number, flick: Flick): void {
    this.thrown(this.grip.release(t, this.lens, x, y, flick, this.gain, this.visitor.velocity));
  }

  private thrown(speed: number): void {
    this.throwKey = false;
    if (speed > 0) this.rumble(clamp(0.1 + speed / 25, 0, 0.6), 90);
  }

  /**
   * The hand held still on the sand long enough. On damp sand a small handful lies in it and keeps growing
   * while the press goes on (grow); on dry sand it closes on a handful that fills while it presses and
   * runs out between the fingers from the start. Either is held like a stone, under the pointer.
   */
  private gathered(press: Press, x: number, y: number): void {
    const { strokes, grip, lens } = this;
    const balls = sandBallsOf(this.world);
    const { tip } = strokes;
    const at = { x: tip.x, y: tip.y + BALL_CLASSES[0] + 0.05, z: tip.z };
    const body = balls?.formSandBall({ x: tip.x, z: tip.z, radius: BALL_CLASSES[0], position: at, velocity: { x: this.visitor.velocity.x, y: 0, z: this.visitor.velocity.z } }) ?? -1;
    if (!balls || body < 0) { strokes.scatter(); return; }
    const handful = balls.isHandful(body);
    const radius = handful ? balls.sandBallRadius(body) : BALL_CLASSES[0];
    strokes.drop();
    press.took = press.formed = grip.take({ body, point: at, distance: this.distanceTo(at), mass: sandBallMass(radius), radius, grabbable: true }, lens, x, y, this.aim.reach);
    if (!press.took) return;
    grip.cup();
    this.growing = { x: tip.x, z: tip.z, radius, handful };
    this.sizing = 0;
    this.rumble(0.3, 90);
  }

  /** The press goes on: the handful grows by 2.4 cm/s, taking a size more of sand from where it was formed. */
  private grow(dt: number): void {
    const { grip, growing } = this;
    const balls = sandBallsOf(this.world);
    if (!growing || !balls || !grip.palm) { this.growing = null; return; }
    if (growing.handful) {
      if (!balls.fillHandful(grip.body, dt)) this.growing = null;
      return;
    }
    const largest = BALL_CLASSES[BALL_CLASSES.length - 1];
    growing.radius = Math.min(largest, growing.radius + BALL_GROWTH * dt);
    let size = 0;
    while (size + 1 < BALL_CLASSES.length && BALL_CLASSES[size + 1] <= growing.radius + 1e-6) size++;
    if (BALL_CLASSES[size] > grip.radius + 1e-6 && !this.swapBall(size, growing)) {
      // The sand there is used up or under water: it stays as it is.
      growing.radius = grip.radius;
      this.growing = null;
    }
    balls.showSandBall(grip.body, this.growing ? growing.radius : grip.radius);
  }

  /** The press ends: the handful settles on the size nearest to how far it has grown. */
  private stopGrowing(): void {
    const { grip, growing } = this;
    this.growing = null;
    const balls = sandBallsOf(this.world);
    if (!growing || growing.handful || !balls || !grip.palm) return;
    const size = BALL_CLASSES.indexOf(grip.radius);
    const next = BALL_CLASSES[size + 1];
    if (next !== undefined && next - growing.radius < growing.radius - grip.radius) this.swapBall(size + 1, growing);
    balls.showSandBall(grip.body, grip.radius);
  }

  /** The handful in the hand becomes one of class `size`; false when the world refuses. */
  private swapBall(size: number, from: { x: number; z: number } | null): boolean {
    const { grip } = this;
    const balls = sandBallsOf(this.world);
    if (!balls) return false;
    const body = balls.resizeSandBall(grip.body, size, from);
    if (body < 0) return false;
    if (body === grip.body) return true;
    const radius = BALL_CLASSES[size];
    if (!grip.swap(body, radius, sandBallMass(radius))) return false;
    grip.palm = true;
    return true;
  }

  /** Wheel, size keys, D-pad or two fingers: a size up takes damp sand from where the pointer is, a size down lets crumbs fall. */
  private resizeBall(zoom: number): void {
    const { grip, hover } = this;
    if (sandBallsOf(this.world)?.isHandful(grip.body)) {
      // A handful has no sizes: it is as much as the hand holds.
      this.refused = 0.34;
      this.sizing = 0;
      return;
    }
    this.sizing += zoom;
    while (Math.abs(this.sizing) >= SIZE_STEP) {
      const up = this.sizing > 0;
      this.sizing -= up ? SIZE_STEP : -SIZE_STEP;
      const size = BALL_CLASSES.indexOf(grip.radius) + (up ? 1 : -1);
      const from = hover.kind === 'sand' && hover.distance < this.aim.reach ? { x: hover.bed.x, z: hover.bed.z } : null;
      if (size < 0 || size >= BALL_CLASSES.length || !this.swapBall(size, up ? from : null)) {
        // Nothing damp to take from there, or no size beyond: the hand shakes, and the rest of the turn is dropped.
        this.refused = 0.34;
        this.rumble(0.3, 110);
        this.sizing = 0;
        return;
      }
      this.rumble(0.12, 40);
    }
  }

  /** A click with sand in the hand: damp sand is pressed onto the beach where the pointer is, dry sand poured out there. */
  private lay(): void {
    const { grip, hover } = this;
    const balls = sandBallsOf(this.world);
    const there = (hover.kind === 'sand' || hover.kind === 'water' || hover.kind === 'body') && hover.distance < this.aim.reach;
    if (!balls || !there) { this.refused = 0.34; this.rumble(0.35, 130); return; }
    const body = grip.body;
    const onSand = hover.kind !== 'body';
    const point = { x: hover.point.x, y: hover.point.y, z: hover.point.z };
    if (hover.kind === 'water') point.y = hover.bed.y;
    grip.drop();
    balls.placeSandBall(body, point, onSand ? { x: 0, y: 1, z: 0 } : hover.normal, onSand);
    this.rumble(0.15, 50);
  }

  /** A new ball appears in the hand. */
  private conjure(x: number, y: number): boolean {
    const { world, lens, grip } = this;
    const ray = lens.ray(x, y);
    const d = Math.min(1.25, Math.max(0.5, this.aim.at(lens, x, y, this.spot).distance - 0.3));
    const at = put(vec(), lens.eye.x + ray.x * d, lens.eye.y + ray.y * d, lens.eye.z + ray.z * d);
    const body = world.spawnBall(at, { x: this.visitor.velocity.x, y: 0, z: this.visitor.velocity.z });
    this.balls.add(body);
    return grip.take({ body, point: at, distance: d, mass: 0.12, radius: 0.2, grabbable: true }, lens, x, y, this.aim.reach, true);
  }

  /** The bucket is in the hands and held ahead rather than under a finger. */
  get holdsAhead(): boolean { return this.tool === 'bucket' && this.bucket.inHand && !this.grip.active && this.device !== 'touch'; }

  /**
   * What the bucket in the hands is held over. A finger puts it where it touches. Otherwise it floats on the line
   * of sight, bucketAhead metres from the eyes like a stone in the hand (bucketHeld), and acts on what lies below it:
   * it scoops from the water there, pours onto it and is set down on it.
   */
  private bucketSpot(x: number, y: number, pointed: Target): Target {
    if (!this.holdsAhead) return pointed;
    const { lens, world, ahead, bucketHeld } = this;
    const { eye } = lens;
    const ray = lens.ray(x, y, this.ray);
    let d = this.bucketAhead;
    if (pointed.kind === 'sand' || pointed.kind === 'water' || pointed.kind === 'body') d = Math.min(d, Math.max(BUCKET_NEAR, pointed.distance - BUCKET_FRONT));
    put(bucketHeld, eye.x + ray.x * d, eye.y + ray.y * d, eye.z + ray.z * d);
    const px = bucketHeld.x, pz = bucketHeld.z;
    const s = world.sample(px, pz);
    const wet = s.depth > 0.01;
    const top = wet ? s.level : s.sand;
    ahead.kind = wet ? 'water' : 'sand';
    ahead.depth = wet ? s.depth : 0;
    ahead.body = null;
    put(ahead.point, px, top, pz);
    put(ahead.bed, px, s.sand, pz);
    put(ahead.normal, 0, 1, 0);
    // A stone there takes the bucket on top of it, as under the pointer.
    const from = { x: px, y: Math.max(top, eye.y) + 0.5, z: pz };
    const hit = world.pickBody(from, DOWN, from.y - top + 0.02);
    if (hit && hit.point.y > top && hit.body !== world.held) {
      ahead.kind = 'body';
      ahead.body = { ...hit, distance: 0 };
      copy(ahead.point, hit.point);
    }
    ahead.distance = Math.hypot(ahead.point.x - eye.x, ahead.point.y - eye.y, ahead.point.z - eye.z);
    if (ahead.body) ahead.body.distance = ahead.distance;
    return ahead;
  }

  private distanceTo(p: Vec3): number {
    const { eye } = this.lens;
    return Math.hypot(p.x - eye.x, p.y - eye.y, p.z - eye.z);
  }
}

export type { Target };
