/**
 * The bucket: scoops water out of the sea or a puddle, carries it with a surface that sloshes, pours it
 * out in a falling stream, and stands where it is put down. Nothing is made or lost on the way. The bucket
 * holds what the water solver really gave up (a puddle gives only what it has), and whatever leaves it,
 * poured or spilt, comes down in the solver where and when the stream lands.
 *
 * Press over water to fill it, press and hold anywhere else to tip it: the longer the press, the further it
 * tips and the faster it pours. With the alternate hand (Alt) it pours into the water as well. Another tool, or the throw key,
 * sets it down where it stands upright: not on the flank of a stone, but beside it. The bucket tool chosen
 * again, or a press on it with the bucket tool or the bare hand, takes it back. Set down, it is a body of the
 * world (pailWorld.ts) and keeps its water.
 */
import { Rills } from '../../sim/sand/Rills.ts';
import type { WaterSource } from '../../sim/Water.ts';
import type { GroundSample, InteractionWorld, Vec3 } from '../contracts.ts';
import type { Target } from './Aim.ts';
import type { Lens } from './Lens.ts';
import { approach, clamp, copy, lerp, put, smoothstep, vec } from './motion.ts';
import { PAIL, PAIL_MASS, pailWorldOf, type PailBodyPose, type PailWorld } from './pailWorld.ts';
import type { ControlEvents, Cursor, CursorKind } from './types.ts';

export { PAIL };

const G = 9.81;
/** The water is reckoned in a cylinder of the mean inner radius and the inner depth. */
const R = 0.5 * (PAIL.bottom + PAIL.rim) - PAIL.wall;
const H = PAIL.height - PAIL.wall;
const STRIPS = 32;
const CHORD = Array.from({ length: STRIPS }, (_, i) => {
  const x = -R + ((i + 0.5) * 2 * R) / STRIPS;
  return 2 * Math.sqrt(R * R - x * x) * ((2 * R) / STRIPS);
});

/** Water below the plane y = c + t x inside the pail, x across the axis towards the lowest point of the rim. */
function below(c: number, t: number): number {
  let sum = 0;
  for (let i = 0; i < STRIPS; i++) sum += clamp(c + t * (-R + ((i + 0.5) * 2 * R) / STRIPS), 0, H) * CHORD[i];
  return sum;
}

/** Brim-full, about 6.4 litres. */
export const CAPACITY = below(H, 0);
const AREA = CAPACITY / H;
/** A scoop leaves room below the rim: brim-full, every step would spill. */
const SCOOP_FULL = 0.8;
/** Filled this far of a scoop, the bucket counts as full: over water a press does not dip it in again for what sloshed out. */
const TOPPED = 0.95;
/** Water deeper than this can be scooped; a hand deep, a scoop drawn through it fills the bucket whatever way it lies. */
const SCOOP_DEPTH = 0.025;
const STROKE_DEPTH = 0.1;
/** Cubic metres per second that rush in over a rim well under the surface. */
const INFLOW = 0.02;
/**
 * Radians per second: dipped for a scoop; tipped to pour, fast until the water reaches the lip and then on
 * while the button is held; righted when it is let go; righted in the water after a scoop.
 */
const DIP = 7;
const TIP_LIP = 5;
const TIP = 1.5;
const RIGHT = 9;
const SETTLE = 6;
const TIP_MOST = 2.0;
/** Height of the rim above what lies under a finger while carried there, and while pouring. */
const CARRY = 0.34;
const POUR = 0.52;
/** Held ahead, its bottom stays this far above the sand or the water below it. */
const CLEARANCE = 0.04;
/** Pouring, the rim stays this far short of the spot, so the stream comes down on it. */
const POUR_BACK = 0.24;
/** Where the stream still falls short or wide of the spot, the hands make up for it: 1/s, and at most so many metres. */
const AIM_RATE = 4;
const AIM_MOST = 0.35;
/** The bucket pours forward and to the right, so the visitor sees it tip. */
const POUR_TURN = 0.7;
/** Width of the lip the water runs over: the outflow follows the weir formula. */
const LIP = 0.09;
/** The pail swinging from the handle, and the water's first mode in it: natural frequency and damping. */
const SWING = 11;
const SWING_DAMP = 0.55;
const SLOSH_DAMP = 0.32;
/**
 * The hands follow the pointer: 1/s, and how hard arms push a bucket about, m/s², and how fast, m/s. The
 * swing and the water feel that motion only smoothed and up to FELT m/s², like a bucket carried with
 * care: real arms that move it this briskly would empty it.
 */
const FOLLOW = 24;
const PUSH = 60;
const SPEED = 7;
const FELT = 5;
const FELT_RATE = 25;
/** Set down, it is moved more calmly: m/s, m/s² and 1/s as above. Its handle then falls over by so many radians. */
const LOWER_SPEED = 2;
const LOWER_PUSH = 20;
const LOWER_FOLLOW = 10;
const HANDLE_DOWN = 1.9;
/**
 * What it is set down on is measured under the middle of the bottom and on a ring of FOOT_POINTS under its
 * edge. Support that departs from a plane by more than UNEVEN metres (a round stone, a pebble under one side)
 * or slopes more than STEEP (23 degrees, where it would slide on wet sand) does not hold it upright, and
 * nothing may rise above its bottom within CLEAR of its middle, where the wall flares out; else a spot beside
 * it is looked for, on the visitor's side, in steps of BESIDE metres.
 */
const FOOT = 0.9 * PAIL.bottom;
const CLEAR = PAIL.rim + 0.012;
const FOOT_POINTS = 8;
const UNEVEN = 0.018;
const STEEP = 0.42;
const BESIDE = 0.07;
/** Seconds a bucket brought out by a step through the tools may stay unused before the next step sets it down rather than puts it away. */
const PASSING = 1.2;
/** Steps of the water solver within which a scoop may still be on its way back from the GPU. */
const PENDING = 8;
/**
 * Metres per second that a full stream digs where it comes down on bare sand. Water that has fallen half a
 * metre strikes the bed with a force that the sheet it spreads into no longer has, and a solver that
 * averages over the depth cannot see that blow; so the hollow is dug here, and the water carries the sand on.
 * On a slope the water leaves it downhill and draws it out that way, into the head of a rill.
 */
const SCOUR = 0.03;
/** Chords of the stream's arc that are tested against stones. */
const ARC = 4;
const UP: Vec3 = { x: 0, y: 1, z: 0 };
const DOWN: Vec3 = { x: 0, y: -1, z: 0 };

/** What the bucket looks like right now, for whoever draws it. Vectors are rewritten every frame. */
export interface PailPose {
  visible: boolean;
  /** Centre of the rim. */
  readonly top: Vec3;
  /** Unit vector from the bottom to the rim. */
  readonly axis: Vec3;
  /** Unit vector along the pivot of the handle, square to the axis. */
  readonly side: Vec3;
  /** Unit normal of the water surface in the world. */
  readonly surface: Vec3;
  /** Where the water surface crosses the axis, metres above the inner bottom; may lie outside 0..height when tipped. */
  level: number;
  /** Water in it, cubic metres. */
  water: number;
  /** The rim is under water: what is inside is the sea. */
  submerged: boolean;
  /** Radians the handle has fallen over from upright, towards the side it pours over: 0 in the hands. */
  handle: number;
}

/** Water on its way down: due in the solver at `due`, landing at height `y`, on a stone or not. */
interface Flight { due: number; source: WaterSource; speed: number; y: number; stone: boolean }
type Use = 'scoop' | 'pour' | 'none';
/** Not yet taken out, in the hands, on its way down, or standing (lying, floating) where it was set down. */
export type Where = 'stowed' | 'hand' | 'lowering' | 'ground';

export class Bucket {
  /** Water in the bucket, cubic metres. */
  water = 0;
  /** Tipped towards the lip by so many radians, 0 standing upright. */
  tilt = 0;
  /** The button is down for the bucket, and what the press does. */
  pressed = false;
  mode: Use = 'none';
  where: Where = 'stowed';
  /** Book of the water, cubic metres: received from the solver, handed back as overflow, poured or spilt. */
  got = 0;
  returned = 0;
  poured = 0;
  readonly pose: PailPose = { visible: false, top: vec(), axis: vec(0, 1, 0), side: vec(1, 0, 0), surface: vec(0, 1, 0), level: 0, water: 0, submerged: false, handle: 0 };
  /** The rills that poured water digs downhill of where it lands. */
  readonly rills: Rills;
  private readonly bodies: PailWorld | null;
  /** The body standing in the world, or -1. */
  private body = -1;
  /** Just taken out: it starts where the hands want it. */
  private fresh = false;
  /** Brought out by a step through the tools (a gamepad's shoulder buttons) and not used yet: the next step puts it away again. */
  private passing = false;
  private outAt = 0;
  /** Heights of the support under the bottom, see restAt. */
  private readonly support = new Float64Array(FOOT_POINTS + 1);
  private readonly spot = vec();
  private readonly probe = vec();
  private time = 0;
  /** Centre of the rim as the hands move it. */
  private readonly at = vec();
  /** Horizontal unit vector away from the visitor: the bucket pours over this side. */
  private readonly lip = vec(0, 0, -1);
  private readonly velocity = vec();
  private readonly accel = vec();
  /** The acceleration that the swing and the water feel, see FELT. */
  private readonly felt = vec();
  /** Lean of the axis as the pail swings from the handle, and the slope of the water surface: x, z and their rates. */
  private readonly swing = [0, 0, 0, 0];
  private readonly slosh = [0, 0, 0, 0];
  private scoopTilt = 0;
  /** Let go after a scoop: it is righted in the water before it comes out, or it would pour out again. */
  private settle = false;
  /** Where the rim goes while it is set down, and for how long it has been on its way. */
  private readonly goal = vec();
  private lowering = 0;
  private lowerFor = 0;
  /** Over the spot and slow enough: from here on it only comes down. */
  private gentle = false;
  private readonly found: PailBodyPose = { bottom: vec(), axis: vec(0, 1, 0), side: vec(1, 0, 0), velocity: vec() };
  /** Mass the body was last given, kg. */
  private weighed = 0;
  /** Scoops of the solver's last steps that it has not answered yet. */
  private readonly asked = new Float64Array(PENDING);
  private askedAt = 0;
  /** The solver's step count at the last frame: while it stands still, nothing more is asked of it. */
  private stepsSeen = -1;
  private seen = Number.NaN;
  /** Where and when the stream last dug into the sand, so that a moving stream digs a trench. */
  private readonly scourAt = vec();
  private scourTime = -1;
  private readonly flight: Flight[] = [];
  private immersed = false;
  /** Seconds since the bucket came out of the water; its outside drips for a while. */
  private dripping = 99;
  private nextScoop = 0;
  private nextGush = 0;
  private nextSlosh = 0;
  private landed = 0;
  private landedSince = 0;
  private readonly q = vec();
  private readonly lipPoint = vec();
  /** Pouring: where the stream should come down, and how far the bucket is shifted for that. */
  private readonly pourAt = vec();
  private readonly aimShift = vec();
  private readonly arcFrom = vec();
  private readonly arcDir = vec();

  constructor(private readonly world: InteractionWorld, private readonly events: ControlEvents, private readonly rumble: (strength: number, ms: number) => void) {
    this.bodies = pailWorldOf(world);
    this.rills = new Rills((x, z) => world.sample(x, z), (b) => events.brush?.(b));
  }

  /** Water on its way down to the ground, cubic metres. */
  get inFlight(): number { return this.flight.reduce((sum, f) => sum + f.source.volume, 0); }

  get inHand(): boolean { return this.where === 'hand'; }

  /** 0..1 of brim-full. */
  get fullness(): number { return clamp(this.water / CAPACITY, 0, 1); }

  /** Water that may still come in from scoops the solver has not answered yet. */
  private get pending(): number { return this.asked.reduce((a, b) => a + b, 0); }

  /** The pail and its water, kg. */
  private get mass(): number { return PAIL_MASS + 1000 * this.water; }

  /** `reach`: arm's reach in metres. Enter or a trigger press wherever the pointer is, also on the sky. */
  press(hover: Target, alternate: boolean, reach: number): void {
    if (this.where !== 'hand') return;
    this.pressed = true;
    this.passing = false;
    const near = hover.kind !== 'sky' && hover.kind !== 'far' && hover.distance < reach;
    this.mode = near ? this.wants(hover, alternate) : 'none';
  }

  release(): void {
    if (this.pressed && this.mode === 'scoop') this.settle = true;
    this.pressed = false;
    this.mode = 'none';
  }

  /**
   * The bucket tool was chosen, perhaps again: the bucket comes into the hands, unless it stands out of reach.
   * A step through the tools (`take` false) only brings it out if it was put away, and does not fetch it from
   * where it stands: passing it by moves nothing.
   */
  choose(eye: Vec3, reach: number, take = true): void {
    if (this.where === 'stowed') { this.appear(); this.passing = !take; }
    else if (this.where === 'lowering') this.where = 'hand';
    else if (take && this.where === 'ground' && this.distanceFrom(eye) < reach) this.take();
  }

  /**
   * Puts the bucket down, upright and with its water: at `target`, a point on the sand, the water or a stone,
   * or else right below where it is. Where it would not stand upright, on the flank of a stone or a pebble, it
   * goes beside that spot, on the side of the visitor's `eye`. False, and it stays in the hands, when there is
   * no such spot near `target`; without a target it always goes down.
   */
  setDown(target: Vec3 | null, eye: Vec3): boolean {
    if (this.where !== 'hand') return false;
    const { at, goal, spot } = this;
    let x = target ? target.x : at.x, z = target ? target.z : at.z;
    // The support is looked for from above the bucket and the spot, so no ray starts inside a stone.
    const from = Math.max(at.y - PAIL.height, target?.y ?? -Infinity) + 0.3;
    let bottom = this.restAt(x, z, from);
    if (Number.isNaN(bottom)) {
      if (this.beside(x, z, from, eye, spot)) { x = spot.x; z = spot.z; bottom = spot.y; }
      else if (target) return false;
      // Nowhere better within a hand's reach: down onto whatever is highest below it.
      else bottom = this.restAt(x, z, from, true);
    }
    this.release();
    this.settle = false;
    this.passing = false;
    put(goal, x, bottom + PAIL.height, z);
    this.where = 'lowering';
    this.lowering = 0;
    this.gentle = false;
    this.lowerFor = 1.2 + (Math.hypot(x - at.x, z - at.z) + Math.max(0, at.y - goal.y)) / 3;
    return true;
  }

  /** Back into the hands from where it stands, with what is in it. */
  take(): void {
    if (this.where !== 'ground' && this.where !== 'lowering') return;
    if (this.where === 'ground' && this.body >= 0) this.bodies?.liftPail(this.body);
    this.body = -1;
    this.passing = false;
    // The lean it had becomes the swing of the pail from the handle.
    const a = this.pose.axis;
    const up = Math.max(a.y, 0.4);
    this.swing[0] = clamp(a.x / up, -0.6, 0.6);
    this.swing[1] = clamp(a.z / up, -0.6, 0.6);
    this.swing[2] = this.swing[3] = 0;
    this.tilt = 0;
    this.where = 'hand';
  }

  /** The pointer is on the bucket where it stands, within `reach` of the eye, and nothing hides it. */
  over(hover: Target, eye: Vec3, reach: number): boolean {
    if (this.where !== 'ground' && this.where !== 'lowering') return false;
    if (this.body >= 0 && hover.kind === 'body' && hover.body?.body === this.body) return hover.distance < reach;
    const c = this.centre(this.q);
    const cx = c.x - eye.x, cy = c.y - eye.y, cz = c.z - eye.z;
    const t0 = Math.hypot(cx, cy, cz);
    if (t0 >= reach) return false;
    const p = hover.point;
    let rx = p.x - eye.x, ry = p.y - eye.y, rz = p.z - eye.z;
    const l = Math.hypot(rx, ry, rz);
    if (l < 1e-6) return false;
    rx /= l; ry /= l; rz /= l;
    const t = cx * rx + cy * ry + cz * rz;
    if (t <= 0) return false;
    // Ground or a stone well in front of the bucket hides it.
    if (hover.kind !== 'sky' && hover.distance < t - 0.2) return false;
    const off = Math.hypot(cx - rx * t, cy - ry * t, cz - rz * t);
    return off < 0.15 + 0.004 * t;
  }

  /** Middle of the bucket, wherever it is. */
  centre(out: Vec3): Vec3 {
    const { top, axis } = this.pose;
    const h = 0.5 * PAIL.height;
    return put(out, top.x - axis.x * h, top.y - axis.y * h, top.z - axis.z * h);
  }

  /**
   * `chosen`: the bucket is the tool and the hands are free. Water in the air lands whatever tool is chosen.
   * `held`: where the hands hold the middle of the bucket, floating ahead like a stone in the hand; `hover`
   * is then what lies below it. Without it (a finger) the bucket is carried over `hover`.
   */
  update(dt: number, hover: Target, lens: Lens, reach: number, chosen: boolean, held: Vec3 | null = null): void {
    if (!(dt > 0)) return;
    this.time += dt;
    if (chosen && this.where === 'stowed') this.appear();
    if (this.passing && (this.where !== 'hand' || this.time - this.outAt > PASSING)) this.passing = false;
    // Another tool, or a stone in the hands: the bucket is set down where it is. Brought out only in passing,
    // by a step through the tools, it is put away again.
    if (!chosen && this.where === 'hand') {
      if (this.passing) this.putAway();
      else this.setDown(null, lens.eye);
    }
    if (this.where !== 'hand' && this.pressed) this.release();
    this.receive();
    if (this.where === 'hand') this.place(dt, hover, lens, reach, held);
    else if (this.where === 'lowering') this.lower(dt);
    else if (this.where === 'ground') this.stand(dt);
    if (this.where === 'stowed') {
      this.asked.fill(0);
      this.settle = false;
      this.immersed = false;
    } else {
      this.sway(dt);
      this.fill(dt);
      this.spill(dt);
      this.drip(dt);
      this.weigh();
    }
    this.land(dt);
    this.rills.update(dt);
    const { pose } = this;
    pose.visible = this.where !== 'stowed';
    pose.water = this.water;
    pose.submerged = this.immersed;
    pose.handle += ((this.where === 'ground' ? HANDLE_DOWN : 0) - pose.handle) * approach(this.where === 'ground' ? 7 : 14, dt);
    this.events.pail?.(pose);
  }

  /** What the cursor shows; also sets its point, radius, tilt and fill. */
  describe(out: Cursor, hover: Target, reach: number, alternate: boolean): CursorKind {
    out.tilt = this.tilt;
    out.fill = clamp(this.water / CAPACITY, 0, 1);
    if (hover.kind === 'sky') return 'pail';
    if (hover.kind === 'far' || hover.distance >= reach) return 'go';
    const use = this.pressed ? this.mode : this.wants(hover, alternate);
    copy(out.point, hover.point);
    if (use === 'scoop') {
      out.radius = 0.12;
      if (!this.pressed) out.tilt = 0.5;
      return 'scoop';
    }
    if (use === 'pour') {
      out.radius = 0.06 + 0.06 * out.fill;
      return 'tip';
    }
    return 'pail';
  }

  private wants(hover: Target, alternate: boolean): Use {
    // Over water it scoops; once full it does nothing there, it pours into the water only with the alternate hand.
    if (hover.kind === 'water' && hover.depth > SCOOP_DEPTH && !alternate) return this.water < TOPPED * SCOOP_FULL * CAPACITY ? 'scoop' : 'none';
    return this.water > 1e-5 ? 'pour' : 'none';
  }

  private appear(): void {
    this.where = 'hand';
    this.fresh = true;
    this.passing = false;
    this.outAt = this.time;
    this.tilt = 0;
    this.swing.fill(0);
    this.slosh.fill(0);
    put(this.felt, 0, 0, 0);
  }

  private distanceFrom(eye: Vec3): number {
    const c = this.centre(this.q);
    return Math.hypot(c.x - eye.x, c.y - eye.y, c.z - eye.z);
  }

  /**
   * Where the hands hold the rim: where they hold the bucket (`held`), or above the spot under the finger;
   * dipped into the water below, or tipped to pour there.
   */
  private place(dt: number, hover: Target, lens: Lens, reach: number, held: Vec3 | null): void {
    const { eye } = lens;
    const { world, lip } = this;
    const p = hover.point;
    const ground = (hover.kind === 'sand' || hover.kind === 'water' || hover.kind === 'body') && hover.distance < reach;
    const ax = p.x - eye.x, az = p.z - eye.z;
    const n = Math.hypot(ax, az);
    if (n > 1e-3) {
      const c = Math.cos(POUR_TURN), s = Math.sin(POUR_TURN);
      put(lip, (ax * c - az * s) / n, 0, (az * c + ax * s) / n);
    }
    const use = this.pressed ? this.mode : 'none';
    if (this.settle && (this.pressed || this.tilt <= 0.02)) this.settle = false;
    if (!(this.pressed && this.mode === 'pour')) put(this.aimShift, 0, 0, 0);
    let tx: number, ty: number, tz: number;
    if (this.settle) {
      // Righted where it is, the rim kept just under the surface as long as the water is deep enough.
      const s = world.sample(this.at.x, this.at.z);
      const sin = Math.sin(this.tilt), cos = Math.cos(this.tilt);
      tx = this.at.x;
      ty = Math.max(s.level - 0.02 + PAIL.rim * sin, s.sand + 0.006 + PAIL.height * cos + PAIL.bottom * sin);
      tz = this.at.z;
    } else if (held && !(ground && use !== 'none')) {
      // Floating ahead, as the hands hold it; never in the sand or the water below.
      tx = held.x;
      tz = held.z;
      const s = world.sample(tx, tz);
      ty = Math.max(held.y + 0.5 * PAIL.height, Math.max(s.sand, s.depth > 0 ? s.level : s.sand) + PAIL.height + CLEARANCE);
    } else if (!ground) {
      // Nothing within reach under the pointer: carried in front, low, towards the pointer.
      const d = Math.max(1e-3, Math.hypot(ax, p.y - eye.y, az));
      tx = eye.x + (ax / d) * 1.25;
      ty = eye.y + ((p.y - eye.y) / d) * 1.25 - 0.3;
      tz = eye.z + (az / d) * 1.25;
    } else if (use === 'scoop') {
      const s = world.sample(p.x, p.z);
      const level = s.depth > 0 ? s.level : p.y;
      // Nearly upright and pushed under where it is deep; where it is shallow it lies on its side on the
      // bottom, so that as much of it as possible is below the surface. Its lowest edge stays out of the sand.
      const tip = lerp(1.45, 0.3, smoothstep(0.08, 0.32, level - s.sand));
      const sin = Math.sin(tip), cos = Math.cos(tip);
      this.scoopTilt = tip;
      tx = p.x - lip.x * 0.05;
      ty = Math.max(level - 0.1 + PAIL.rim * sin, s.sand + 0.006 + PAIL.height * cos + PAIL.bottom * sin);
      tz = p.z - lip.z * 0.05;
    } else if (use === 'pour') {
      // Shifted by what the stream fell short or wide of the spot lately, see spill().
      tx = p.x - lip.x * POUR_BACK + this.aimShift.x;
      // Held high, it pours from up there; never lower than POUR above the spot.
      ty = Math.max(p.y + POUR, held ? held.y + 0.5 * PAIL.height : -Infinity);
      tz = p.z - lip.z * POUR_BACK + this.aimShift.z;
      copy(this.pourAt, p);
    } else {
      tx = p.x;
      ty = p.y + CARRY;
      tz = p.z;
    }
    // Never into the face, never into the sand.
    const ex = tx - eye.x, ey = ty - eye.y, ez = tz - eye.z;
    const near = Math.hypot(ex, ey, ez);
    if (near < 0.75) {
      const k = 0.75 / Math.max(near, 1e-3);
      tx = eye.x + ex * k; ty = eye.y + ey * k; tz = eye.z + ez * k;
    }
    // The lowest point is an edge of the bottom or, tipped far, of the rim.
    const sin = Math.sin(this.tilt), cos = Math.cos(this.tilt);
    ty = Math.max(ty, world.sample(tx, tz).sand + 0.006 + Math.max(PAIL.height * cos + PAIL.bottom * sin, PAIL.rim * sin));
    const { at, velocity } = this;
    if (this.fresh) { put(at, tx, ty, tz); put(velocity, 0, 0, 0); }
    const vx = velocity.x, vy = velocity.y, vz = velocity.z;
    this.follow(tx, ty, tz, dt, SPEED, PUSH, FOLLOW);
    if (this.fresh) put(this.accel, 0, 0, 0);
    else this.track(vx, vy, vz, dt);
    this.fresh = false;
    if (use === 'pour') {
      // Tipped quickly until the water reaches the lip, so it pours at once; from there on as the button is held.
      this.tilt = Math.min(TIP_MOST, this.tilt + (this.tilt < lipTilt(this.water) ? TIP_LIP : TIP) * dt);
    } else {
      // Dipped while it scoops, upright otherwise.
      const goal = use === 'scoop' ? this.scoopTilt : 0;
      if (goal > this.tilt) this.tilt = Math.min(goal, this.tilt + DIP * dt);
      else this.tilt = Math.max(goal, this.tilt - (this.settle ? SETTLE : RIGHT) * dt);
    }
    copy(this.pose.top, at);
  }

  /** Set down: carried over the spot, then lowered onto it, righted; there it is handed over to the world. */
  private lower(dt: number): void {
    const { at, goal, velocity, swing } = this;
    this.lowering += dt;
    const flat = Math.hypot(goal.x - at.x, goal.z - at.z);
    const vx = velocity.x, vy = velocity.y, vz = velocity.z;
    // Briskly to a hand's breadth above the spot, from wherever the hands held it; from there slowly down.
    if (!this.gentle) this.gentle = flat < 0.03 && at.y - goal.y < 0.15 && Math.hypot(vx, vz) < 0.5 && Math.abs(vy) < 1;
    if (this.gentle) this.follow(goal.x, goal.y, goal.z, dt, LOWER_SPEED, LOWER_PUSH, LOWER_FOLLOW);
    else this.follow(goal.x, goal.y + 0.12, goal.z, dt, SPEED, PUSH, FOLLOW);
    this.track(vx, vy, vz, dt);
    this.tilt = Math.max(0, this.tilt - RIGHT * dt);
    // The hands hold it still as it comes down.
    const k = approach(10, dt);
    for (let i = 0; i < 4; i++) swing[i] -= swing[i] * k;
    copy(this.pose.top, at);
    const d = Math.hypot(at.x - goal.x, at.y - goal.y, at.z - goal.z);
    if ((d < 0.012 && this.tilt < 0.02) || this.lowering > this.lowerFor) this.stood();
  }

  /** Down: from now on it is a body of the world, or in a world without bodies for it, it simply stands. */
  private stood(): void {
    const { pose, at, velocity } = this;
    const a = pose.axis;
    const bottom = vec(at.x - a.x * PAIL.height, at.y - a.y * PAIL.height, at.z - a.z * PAIL.height);
    const speed = Math.hypot(velocity.x, velocity.y, velocity.z);
    this.where = 'ground';
    this.weighed = this.mass;
    this.body = this.bodies ? this.bodies.placePail({ bottom, axis: { ...a }, side: { ...pose.side }, velocity: { ...velocity }, mass: this.weighed }) : -1;
    // Without a body for it, it simply stands where it was meant to.
    if (this.body < 0) { put(velocity, 0, 0, 0); copy(at, this.goal); copy(pose.top, at); }
    const s = this.world.sample(bottom.x, bottom.z);
    this.events.audio?.({
      kind: 'pail', position: bottom, energy: clamp(0.22 + 0.6 * speed + 0.25 * (this.water / CAPACITY), 0.15, 0.7), size: 2 * PAIL.rim,
      wetness: s.depth > 0.005 ? 1 : clamp(s.moisture, 0, 1),
    });
    this.rumble(0.12, 50);
  }

  /** Standing, lying or floating where it was set down: the body moves it, and the water in it feels that. */
  private stand(dt: number): void {
    const { pose, at, velocity, found } = this;
    if (this.body < 0 || !this.bodies) {
      put(this.accel, 0, 0, 0);
      copy(pose.top, at);
      return;
    }
    if (!this.bodies.pailPose(this.body, found)) { this.putAway(); return; }
    const { bottom, axis, side } = found;
    const vx = velocity.x, vy = velocity.y, vz = velocity.z;
    copy(velocity, found.velocity);
    this.track(vx, vy, vz, dt);
    put(at, bottom.x + axis.x * PAIL.height, bottom.y + axis.y * PAIL.height, bottom.z + axis.z * PAIL.height);
    copy(pose.top, at);
    copy(pose.axis, axis);
    copy(pose.side, side);
    this.tilt = 0;
  }

  /**
   * Out of the hands and out of the world: the world was reset and the body with it, or the bucket was only
   * brought out in passing. What it holds runs out where it was, so the sea has its water back.
   */
  private putAway(): void {
    this.giveBack(this.water);
    this.where = 'stowed';
    this.body = -1;
    this.asked.fill(0);
    this.settle = false;
    this.passing = false;
  }

  /** Water that leaves the bucket without a fall: it runs out into the solver where the bucket is. */
  private giveBack(volume: number, radius = 0.18): void {
    if (!(volume > 0)) return;
    this.water = Math.max(0, this.water - volume);
    this.returned += volume;
    const { top } = this.pose;
    this.events.waterSource?.({ x: top.x, z: top.z, radius, volume });
  }

  /** The body standing in the world weighs what is in it. */
  private weigh(): void {
    if (this.where !== 'ground' || this.body < 0 || !this.bodies) return;
    const m = this.mass;
    if (Math.abs(m - this.weighed) < 0.02 + 0.01 * m) return;
    this.weighed = m;
    this.bodies.weighPail(this.body, m);
  }

  /**
   * Height at which the bottom of the upright bucket comes to rest at (x, z): on the sand, on what a ray from
   * `from` down meets under the middle of the bottom and on a ring under its edge, or, in water deeper than it
   * stands in, just under the surface. NaN where that support would not hold it upright, see UNEVEN; with
   * `anyway`, on whatever is highest there.
   */
  private restAt(x: number, z: number, from: number, anyway = false): number {
    const { world, support: h, probe } = this;
    const s = world.sample(x, z);
    let stone = -Infinity, mean = 0, sx = 0, sz = 0;
    for (let i = 0; i <= FOOT_POINTS; i++) {
      const edge = i < FOOT_POINTS;
      const c = edge ? Math.cos((2 * Math.PI * i) / FOOT_POINTS) : 0, n = edge ? Math.sin((2 * Math.PI * i) / FOOT_POINTS) : 0;
      // The sand as the plane of its slope there, the bodies as they are.
      let y = s.sand + FOOT * (s.slopeX * c + s.slopeZ * n);
      if (from > y) {
        const hit = world.pickBody(put(probe, x + FOOT * c, from, z + FOOT * n), DOWN, from - y);
        if (hit && hit.point.y > y) { y = hit.point.y; stone = Math.max(stone, y); }
      }
      h[i] = y;
      mean += y;
      sx += y * c;
      sz += y * n;
    }
    // The plane that fits the support best: its slope, and how far the support departs from it.
    mean /= FOOT_POINTS + 1;
    sx /= 0.5 * FOOT_POINTS * FOOT;
    sz /= 0.5 * FOOT_POINTS * FOOT;
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i <= FOOT_POINTS; i++) {
      const a = (2 * Math.PI * i) / FOOT_POINTS;
      const d = h[i] - mean - (i < FOOT_POINTS ? FOOT * (sx * Math.cos(a) + sz * Math.sin(a)) : 0);
      lo = Math.min(lo, d);
      hi = Math.max(hi, d);
    }
    // Into the sand as the plane lies under the middle, never into a stone.
    const rest = Math.max(mean + hi, stone) + 0.004;
    const afloat = s.depth > 0.12 ? s.level - 0.1 : -Infinity;
    if (afloat > rest + 0.02) return afloat;
    if (anyway) return Math.max(rest, afloat);
    if (hi - lo > UNEVEN || Math.hypot(sx, sz) > STEEP) return Number.NaN;
    // Beside it nothing may stand up higher than its bottom, or the wall would sit on it.
    for (let i = 0; i < FOOT_POINTS && from > rest; i++) {
      const a = (2 * Math.PI * (i + 0.5)) / FOOT_POINTS;
      const hit = world.pickBody(put(probe, x + CLEAR * Math.cos(a), from, z + CLEAR * Math.sin(a)), DOWN, from - rest);
      if (hit && hit.point.y > rest + 0.01) return Number.NaN;
    }
    return Math.max(rest, afloat);
  }

  /** The nearest spot beside (x, z) on the side of `eye` where the bucket stands upright, its bottom's height in `out.y`; false when there is none within half a metre. */
  private beside(x: number, z: number, from: number, eye: Vec3, out: Vec3): boolean {
    let ux = eye.x - x, uz = eye.z - z;
    const l = Math.hypot(ux, uz);
    if (l > 1e-3) { ux /= l; uz /= l; } else { ux = -this.lip.x; uz = -this.lip.z; }
    for (let step = 1; step <= 8; step++) {
      const d = BESIDE * step;
      for (const turn of [0, 0.7, -0.7]) {
        const c = Math.cos(turn), s = Math.sin(turn);
        const px = x + d * (ux * c - uz * s), pz = z + d * (uz * c + ux * s);
        const y = this.restAt(px, pz, from);
        if (!Number.isNaN(y)) { put(out, px, y, pz); return true; }
      }
    }
    return false;
  }

  /** Towards the target as fast as the bucket can still be stopped there, never pushed harder than arms do. */
  private follow(tx: number, ty: number, tz: number, dt: number, speed: number, push: number, gain: number): void {
    const { at, velocity: v } = this;
    const steps = Math.max(1, Math.ceil(dt / 0.004));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      const dx = tx - at.x, dy = ty - at.y, dz = tz - at.z;
      const d = Math.hypot(dx, dy, dz);
      const k = d > 1e-6 ? Math.min(speed, Math.sqrt(1.6 * push * d), gain * d) / d : 0;
      let ax = 2 * gain * (dx * k - v.x), ay = 2 * gain * (dy * k - v.y), az = 2 * gain * (dz * k - v.z);
      const a = Math.hypot(ax, ay, az);
      if (a > push) { ax *= push / a; ay *= push / a; az *= push / a; }
      v.x += ax * h; v.y += ay * h; v.z += az * h;
      at.x += v.x * h; at.y += v.y * h; at.z += v.z * h;
    }
  }

  private track(vx: number, vy: number, vz: number, dt: number): void {
    const v = this.velocity;
    put(this.accel, (v.x - vx) / dt, (v.y - vy) / dt, (v.z - vz) / dt);
  }

  /** The pail swings from the handle and the water sloshes in it, both driven by the hands, or set down, by the body. */
  private sway(dt: number): void {
    const { swing: s, slosh: q, accel, felt, lip, pose } = this;
    const m = Math.hypot(accel.x, accel.z);
    const soft = m > 1e-6 ? (FELT * Math.tanh(m / FELT)) / m : 1;
    const k = approach(FELT_RATE, dt);
    felt.x += (accel.x * soft - felt.x) * k;
    felt.z += (accel.z * soft - felt.z) * k;
    const hanging = this.where === 'hand' || this.where === 'lowering';
    const steps = Math.max(1, Math.ceil(dt / 0.006));
    const h = dt / steps;
    // The first mode of water in a round vessel, lower when there is little of it.
    const depth = Math.max(this.water / AREA, 0.004);
    const wave = 1.84 / R;
    const w = Math.sqrt(G * wave * Math.tanh(wave * depth));
    for (let i = 0; i < steps; i++) {
      // The bottom lags behind the hand, the axis leans into the push; the surface tilts against it.
      for (let c = 0; c < 2; c++) {
        const a = c === 0 ? felt.x : felt.z;
        if (hanging) {
          s[c + 2] += (-SWING * SWING * (s[c] - a / G) - 2 * SWING_DAMP * SWING * s[c + 2]) * h;
          s[c] += s[c + 2] * h;
        }
        q[c + 2] += (-w * w * (q[c] + a / G) - 2 * SLOSH_DAMP * w * q[c + 2]) * h;
        q[c] = clamp(q[c] + q[c + 2] * h, -1.2, 1.2);
      }
    }
    if (this.settle) {
      // Swung up out of a scoop, the bucket carries its water along: the surface stays square to the axis.
      const t = Math.tan(Math.min(this.tilt, 1.3));
      const f = approach(30, dt);
      q[0] += (-lip.x * t - q[0]) * f;
      q[1] += (-lip.z * t - q[1]) * f;
      q[2] -= q[2] * f;
      q[3] -= q[3] * f;
    }
    if (hanging) {
      const hang = 1 - smoothstep(0.05, 0.5, this.tilt);
      const st = Math.sin(this.tilt), ct = Math.cos(this.tilt);
      const a = pose.axis;
      put(a, lip.x * st + s[0] * hang, ct, lip.z * st + s[1] * hang);
      normalize(a);
      // The handle turns about a line square to the side it pours over.
      const side = pose.side;
      put(side, lip.z, 0, -lip.x);
      const along = side.x * a.x + side.y * a.y + side.z * a.z;
      put(side, side.x - a.x * along, side.y - a.y * along, side.z - a.z * along);
      normalize(side);
    }
    put(pose.surface, -q[0], 1, -q[1]);
    normalize(pose.surface);
    // Swung hard, the water is heard against the walls.
    const swash = Math.hypot(q[2], q[3]);
    if (swash > 1.4 && this.water > 0.0005 && this.time >= this.nextSlosh) {
      this.nextSlosh = this.time + 0.35;
      this.events.audio?.({ kind: 'slosh', position: { ...pose.top }, energy: clamp(0.06 * swash * Math.sqrt(this.water / CAPACITY), 0.08, 0.6), size: 0.2, wetness: 1 });
    }
  }

  /**
   * Scooping: water rushes in over a rim under the surface, as much as the solver has there. Set down, a
   * wave that washes over the rim fills it the same way, up to the surface outside.
   */
  private fill(dt: number): void {
    const { pose, events } = this;
    const { top, axis } = pose;
    // Lowest point of the rim.
    const low = top.y - PAIL.rim * Math.sqrt(Math.max(0, 1 - axis.y * axis.y));
    const s = this.world.sample(top.x, top.z);
    const under = s.depth > 0.01 ? clamp((s.level - low) / 0.03, 0, 1) : 0;
    const was = this.immersed;
    this.immersed = under > 0.2;
    if (this.immersed && !was && this.where === 'hand') this.plunge(s);
    if (!this.immersed && was) this.dripping = 0;
    // The solver takes a scoop at its next step and answers a few steps later. While it stands still, as
    // when the time is held, nothing more is asked, and the scoops still to be answered are kept in mind.
    const steps = events.waterSteps?.();
    const idle = steps !== undefined && steps === this.stepsSeen;
    this.stepsSeen = steps ?? -1;
    let want = 0;
    const scooping = this.where === 'hand' && ((this.pressed && this.mode === 'scoop') || this.settle);
    const flooded = this.where === 'ground';
    if (this.immersed && !idle && (scooping || flooded)) {
      // No higher inside than outside: lying in shallow water it holds only what is below the surface there.
      const tip = Math.tan(Math.acos(clamp(axis.y, 0.05, 1)));
      const bottom = top.y - axis.y * H;
      const still = below((s.level - bottom) / Math.max(axis.y, 0.05), tip);
      // Unless a scoop is drawn through water a hand deep: the stroke drives the water in, however the bucket lies.
      const full = flooded ? Math.min(CAPACITY, still) : SCOOP_FULL * CAPACITY * Math.max(Math.min(1, still / (SCOOP_FULL * CAPACITY)), smoothstep(0.5 * STROKE_DEPTH, STROKE_DEPTH, s.depth));
      const rate = INFLOW * Math.sqrt(Math.max(0, 1 - this.water / Math.max(full, 1e-6))) * under * smoothstep(0.012, 0.07, s.depth);
      want = clamp(rate * dt, 0, Math.max(0, full - this.water - this.pending));
      if (flooded && this.water > full + 1e-6) {
        // Knocked over in the surf, the rim under water: what stands higher inside than outside runs out into the sea.
        const out = Math.min(this.water - full, INFLOW * under * dt);
        this.water -= out;
        this.returned += out;
        events.waterSource?.({ x: top.x, z: top.z, radius: 0.18, volume: out });
      }
      if (want > 1e-8) {
        if (events.waterSource && events.waterTaken) events.waterSource({ x: top.x, z: top.z, radius: 0.18, volume: -want });
        else { this.water += want; this.got += want; want = 0; }
      } else want = 0;
      if (scooping && rate > INFLOW * 0.05 && this.time >= this.nextScoop) {
        this.nextScoop = this.time + 0.3 + 0.1 * Math.random();
        events.audio?.({ kind: 'scoop', position: { x: top.x, y: s.level, z: top.z }, energy: clamp(0.15 + 0.4 * (rate / INFLOW), 0.1, 0.55), size: 0.2, wetness: 1 });
      }
    }
    if (idle) return;
    this.asked[this.askedAt] = want;
    this.askedAt = (this.askedAt + 1) % PENDING;
  }

  /** The water that the solver has really given up since the last frame comes in. */
  private receive(): void {
    const taken = this.events.waterTaken?.();
    if (taken === undefined) return;
    if (Number.isNaN(this.seen)) { this.seen = taken; return; }
    const got = taken - this.seen;
    this.seen = taken;
    if (!(got > 0)) return;
    this.water += got;
    this.got += got;
    // More came in than it holds, or it has been put away since it asked: the rest runs back where the bucket is.
    this.giveBack(this.where === 'stowed' ? this.water : this.water - CAPACITY, 0.12);
  }

  /**
   * Water above the lowest point of the rim runs out over it like over a weir: a lot when the bucket is tipped,
   * a little when it sloshes over. It falls from the lip and lands where its path meets the ground.
   */
  private spill(dt: number): void {
    const { pose, events } = this;
    const { axis: a, surface: n, top } = pose;
    const cos = clamp(a.x * n.x + a.y * n.y + a.z * n.z, -1, 1);
    const rel = Math.acos(cos);
    const t = Math.tan(Math.min(rel, 1.52));
    pose.level = level(this.water, t);
    if (this.water <= 1e-9 || this.immersed) return;
    const keeps = rel >= Math.PI / 2 ? 0 : below(H - R * t, t);
    const excess = this.water - keeps;
    if (excess <= 1e-9) return;
    // Height of the water above the lip, spread over the tipped surface; tipped over, it simply falls out.
    const head = (excess * Math.max(cos, 0.3)) / AREA;
    const flow = Math.min(Math.max(0.6 * LIP * Math.sqrt(G) * head ** 1.5, 5 * this.water * smoothstep(1.3, 2.0, rel)), 0.01);
    const out = Math.min(flow * dt, 0.7 * excess, this.water);
    this.water -= out;
    this.poured += out;
    // It leaves at the lowest point of the rim below the surface, outwards over the lip.
    const m = this.q;
    put(m, n.x - a.x * cos, n.y - a.y * cos, n.z - a.z * cos);
    const ml = Math.hypot(m.x, m.y, m.z);
    if (ml > 1e-4) put(m, -m.x / ml, -m.y / ml, -m.z / ml);
    else copy(m, this.lip);
    const from = put(this.lipPoint, top.x + m.x * PAIL.rim, top.y + m.y * PAIL.rim, top.z + m.z * PAIL.rim);
    let ox = a.x + m.x, oz = a.z + m.z;
    const ol = Math.hypot(ox, oz);
    if (ol > 1e-3) { ox /= ol; oz /= ol; } else { ox = this.lip.x; oz = this.lip.z; }
    // Over the lip at the critical speed, two thirds of the head deep.
    const speed = clamp(Math.sqrt((2 / 3) * G * head), 0.15, 1.2);
    const v = { x: this.velocity.x + ox * speed, y: Math.min(this.velocity.y, 0.5), z: this.velocity.z + oz * speed };
    const landing = vec();
    const fall = this.fall(from, v, landing);
    const stone = fall < 0;
    const wait = Math.abs(fall);
    if (this.where === 'hand' && this.pressed && this.mode === 'pour') this.aim(landing, dt);
    const share = Math.min(1, flow / 0.004);
    this.flight.push({
      due: this.time + wait, speed: Math.hypot(v.x, v.y - G * wait, v.z), y: landing.y, stone,
      // On a stone the stream spreads in a sheet over its top before the water runs off; in sand it makes a hollow.
      source: { x: landing.x, z: landing.z, radius: stone ? 0.11 + 0.05 * share : 0.045 + 0.04 * share, volume: out, vx: 0.6 * v.x, vz: 0.6 * v.z },
    });
    // The stream: strings and drops from the lip, all of them in this frame so the stream follows the bucket.
    const vs = Math.hypot(v.x, v.y, v.z);
    const count = Math.floor(out / 1.2e-6 + Math.random());
    if (count > 0) {
      events.spray?.({
        kind: 'drip', position: { ...from }, direction: { x: v.x / vs, y: v.y / vs, z: v.z / vs }, speed: vs, spread: 0.9,
        count: Math.min(count, 90), size: 0.0036, radius: 0.008 + 0.02 * share, release: 0.004,
      });
    }
    // Spilt over the rim, not poured: a slosh.
    if (!(this.pressed && this.mode === 'pour') && this.time >= this.nextSlosh) {
      this.nextSlosh = this.time + 0.3;
      events.audio?.({ kind: 'slosh', position: { ...top }, energy: clamp(0.25 + out / dt / 0.002, 0.25, 0.8), size: 0.2, wetness: 1 });
    }
  }

  /**
   * Pouring, the hands watch where the stream comes down and move the bucket until it lands on the spot: the
   * throw over the lip changes with the tilt and the fill, and on a stone the spot stands high up its flank.
   */
  private aim(landing: Vec3, dt: number): void {
    const { aimShift: a, pourAt } = this;
    const k = Math.min(1, AIM_RATE * dt);
    a.x += (pourAt.x - landing.x) * k;
    a.z += (pourAt.z - landing.z) * k;
    const l = Math.hypot(a.x, a.z);
    if (l > AIM_MOST) put(a, (a.x * AIM_MOST) / l, 0, (a.z * AIM_MOST) / l);
  }

  /**
   * Seconds until something thrown from `from` with velocity `v` meets the sand, the water or a stone, and
   * where. Negative when it is a stone: the water then lands on it and runs down its flanks in the solver,
   * whose bed there is the stone.
   */
  private fall(from: Vec3, v: Vec3, out: Vec3): number {
    const { world } = this;
    let y = world.sample(from.x, from.z).level;
    let t = 0;
    for (let k = 0; k < 2; k++) {
      const drop = from.y - y;
      if (drop <= 0) { t = 0; break; }
      t = (v.y + Math.sqrt(v.y * v.y + 2 * G * drop)) / G;
      y = world.sample(from.x + v.x * t, from.z + v.z * t).level;
    }
    put(out, from.x + v.x * t, y, from.z + v.z * t);
    // The arc in a few chords, against the bodies: a stone in the way takes the stream. Not the pail itself.
    const p = this.arcFrom, d = this.arcDir;
    let x0 = from.x, y0 = from.y, z0 = from.z, t0 = 0;
    for (let k = 1; k <= ARC && t > 0; k++) {
      const t1 = (t * k) / ARC;
      const x1 = from.x + v.x * t1, y1 = from.y + v.y * t1 - 0.5 * G * t1 * t1, z1 = from.z + v.z * t1;
      const l = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
      if (l > 1e-4) {
        const hit = world.pickBody(put(p, x0, y0, z0), put(d, (x1 - x0) / l, (y1 - y0) / l, (z1 - z0) / l), l);
        if (hit && hit.body !== this.body) {
          copy(out, hit.point);
          return -Math.max(t0 + ((t1 - t0) * hit.distance) / l, 1e-3);
        }
      }
      x0 = x1; y0 = y1; z0 = z1; t0 = t1;
    }
    return t;
  }

  /**
   * Water whose fall is over arrives in the solver: on sand it runs, into water it splashes and foams. Where
   * the stream strikes bare sand it digs a hollow, until the water gathered in it takes the blow.
   */
  private land(dt: number): void {
    let volume = 0, x = 0, z = 0, y = 0, speed = 0, onStone = 0;
    const { flight, events } = this;
    for (let i = 0; i < flight.length;) {
      const f = flight[i];
      if (f.due > this.time) { i++; continue; }
      events.waterSource?.(f.source);
      const w = f.source.volume;
      volume += w;
      x += f.source.x * w;
      y += f.y * w;
      z += f.source.z * w;
      if (f.stone) onStone += w;
      speed = Math.max(speed, f.speed);
      flight.splice(i, 1);
    }
    this.landedSince += dt;
    if (volume <= 0) return;
    x /= volume;
    y /= volume;
    z /= volume;
    this.landed += volume;
    const s = this.world.sample(x, z);
    // On a stone the stream digs nothing: the water runs down to the sand and soaks in around it.
    const stone = onStone > 0.5 * volume;
    const into = !stone && s.depth > 0.015;
    const flow = volume / Math.max(dt, 1 / 240);
    const share = Math.min(1, flow / 0.004);
    if (!stone) {
      this.rills.land(x, z, volume);
      const dig = SCOUR * Math.min(1, flow / 0.003) * smoothstep(1, 3, speed) * (1 - smoothstep(0.004, 0.03, s.depth));
      if (dig > 1e-3) this.scour(x, z, dig, share, s.slopeX, s.slopeZ);
    }
    const at = { x, y: stone ? y + 0.005 : s.level + 0.005, z };
    if (into) {
      events.spray?.({ kind: 'splash', position: at, direction: UP, speed: clamp(0.5 + 0.3 * speed, 0.8, 1.8), spread: 0.65, count: Math.round(2 + 9 * share), size: 0.0022, radius: 0.035 });
      events.waterImpulse?.({ x, z, radius: 0.09, foam: 0.03 * share, radial: 0.04 * share });
    } else if (Math.random() < 0.6) {
      events.spray?.({ kind: 'splash', position: at, direction: UP, speed: 0.7, spread: 0.85, count: 1 + Math.round(2 * share), size: 0.0018, radius: 0.04 });
    }
    if (this.time >= this.nextGush) {
      const rate = this.landed / Math.max(this.landedSince, dt);
      this.nextGush = this.time + 0.06 + 0.03 * Math.random();
      events.audio?.({
        kind: 'gush', position: at, energy: clamp(Math.sqrt(rate / 0.004), 0.12, 1), size: 0.05,
        wetness: into ? 1 : stone ? 0.8 : clamp(s.moisture, 0, 0.8) * (s.depth > 0.002 ? 1 : 0.7),
      });
      this.landed = 0;
      this.landedSince = 0;
    }
  }

  /**
   * The hollow under the stream, `strength` m/s deep in its middle. On a slope (sx, sz: the gradient of the sand)
   * it is drawn out downhill; a stream that moves on draws it into a trench.
   */
  private scour(x: number, z: number, strength: number, share: number, sx: number, sz: number): void {
    const { scourAt } = this;
    const radius = 0.03 + 0.015 * share;
    const slope = Math.hypot(sx, sz);
    const out = slope > 1e-4 ? (1.5 * radius * smoothstep(0.05, 0.3, slope)) / slope : 0;
    const joined = this.time - this.scourTime < 0.1 && Math.hypot(x - scourAt.x, z - scourAt.z) < 0.3;
    const x0 = joined ? scourAt.x : x, z0 = joined ? scourAt.z : z;
    const x1 = x - sx * out, z1 = z - sz * out;
    this.events.brush?.({ mode: 'dig', x: x1, z: z1, radius, strength, dx: x1 - x0, dz: z1 - z0 });
    put(scourAt, x, 0, z);
    this.scourTime = this.time;
  }

  /** The rim goes under: a slap, a little crater, and the first gulp. */
  private plunge(s: GroundSample): void {
    const { top } = this.pose;
    const { events } = this;
    events.waterImpulse?.({ x: top.x, z: top.z, radius: 0.16, radial: 0.35, foam: 0.12 });
    events.spray?.({ kind: 'splash', position: { x: top.x, y: s.level + 0.01, z: top.z }, direction: UP, speed: 1.3, spread: 0.6, count: 22, size: 0.0024, radius: 0.1 });
    events.audio?.({ kind: 'scoop', position: { x: top.x, y: s.level, z: top.z }, energy: 0.6, size: 0.2, wetness: 1 });
    this.nextScoop = this.time + 0.35;
    this.rumble(0.18, 60);
  }

  /** Lifted out, the outside runs off: first a curtain, then a few drops from the bottom rim. */
  private drip(dt: number): void {
    if (this.immersed || this.dripping > 3) return;
    this.dripping += dt;
    const w = this.dripping;
    const count = Math.floor((140 * Math.exp(-w / 0.2) + 18 * Math.exp(-w / 1.1)) * dt + Math.random());
    if (count < 1) return;
    const { top, axis } = this.pose;
    const bottom = { x: top.x - axis.x * PAIL.height, y: top.y - axis.y * PAIL.height, z: top.z - axis.z * PAIL.height };
    this.events.spray?.({ kind: 'drip', position: bottom, direction: DOWN, speed: 0.05, spread: clamp(1 - w / 0.9, 0.1, 0.85), count, size: 0.0025, radius: PAIL.bottom * 0.9 });
  }
}

/** Where a surface of slope `t` across the axis that holds `water` crosses the axis, by bisection. */
function level(water: number, t: number): number {
  let lo = -R * t - 0.01, hi = H + R * t + 0.01;
  for (let i = 0; i < 18; i++) {
    const mid = 0.5 * (lo + hi);
    if (below(mid, t) < water) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/** How far the bucket must be tipped for a level surface holding `water` to reach the lip, radians. */
function lipTilt(water: number): number {
  if (water <= 0) return Math.PI / 2;
  let lo = 0, hi = 1.55;
  for (let i = 0; i < 16; i++) {
    const mid = 0.5 * (lo + hi);
    const t = Math.tan(mid);
    if (below(H - R * t, t) > water) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

function normalize(v: Vec3): Vec3 {
  const l = Math.hypot(v.x, v.y, v.z);
  return l > 1e-9 ? put(v, v.x / l, v.y / l, v.z / l) : put(v, 0, 1, 0);
}
