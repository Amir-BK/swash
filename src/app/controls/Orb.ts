/**
 * The water orb (tool 8): a ball of water drawn up out of the sea or a pool, as far as the eye reaches. Pressed over
 * water it rises above the spot and grows while the press lasts, by what the water solver really gives up there, as
 * the bucket's scoops do: slowly at first, then faster, up to LARGEST metres in radius. Let go, it floats ahead of the
 * visitor. A press anywhere but on water, a press with the alternate hand, or the throw key throws it where the pointer is, in an
 * arc that comes down right there; into the sky it simply flies on. Where it strikes it bursts: all its water comes
 * down in a moment and floods the place, then runs back to the sea. Another tool lets it fall where it floats.
 *
 * Nothing is made or lost on the way. What is drawn is booked on the orb's own account of the solver (WaterSource.book
 * 'orb', in coarser units, since it moves cubic metres in a frame), the orb holds exactly that, and every cubic metre
 * of it comes back with the flood.
 *
 * Games that let a player lift water have it the same way: From Dust's hand draws a sphere of as much matter as the
 * ground under the cursor gives, carries it and lets it go where it is wanted, and the water then finds its own way.
 */
import type { Impulse, WaterSource } from '../../sim/Water.ts';
import { collapseTime, stoneSplash } from '../../physics/splash.ts';
import type { GroundSample, InteractionWorld, Vec3 } from '../contracts.ts';
import type { Target } from './Aim.ts';
import type { Lens } from './Lens.ts';
import { approach, clamp, copy, distance, put, vec } from './motion.ts';
import type { ControlEvents, Cursor, CursorKind } from './types.ts';

const G = 9.81;
/** Radius in metres at which an orb starts to grow at its own pace, and the largest one. */
export const SMALLEST = 0.1;
export const LARGEST = 4;
const volumeOf = (r: number): number => (4 / 3) * Math.PI * r ** 3;
const radiusOf = (v: number): number => Math.cbrt((3 * Math.max(v, 0)) / (4 * Math.PI));
const MOST = volumeOf(LARGEST);
/**
 * Metres per second by which the radius grows while it draws, for its radius: a hand of water in the first second,
 * a metre after five, the largest after about eleven. As much water as that needs is asked of the solver, and what
 * did not come is asked again: it comes as far as the sea flows back into the dip. Over shallow water the orb grows
 * more slowly, over a wet film hardly at all; the size it aims at stays a little ahead of the size it has.
 */
const grow = (r: number): number => 0.1 + 0.16 * r;
/** Cubic metres per second it takes at most, whatever its size: well within what the solver's book can count in a frame. */
const MOST_RATE = 60;
/** Water deeper than this can be drawn from, metres; and so far from the eye at most. */
const DRAW_DEPTH = 0.03;
const DRAW_REACH = 45;
/**
 * Radius of the patch of water it draws from: the drawn sea sinks there in a wide dip, and flows back in. Twice the
 * orb's radius: a patch as wide as the orb ran dry in its middle faster than the sea flowed back, and a large orb
 * got only a third of what it asked for.
 */
const footprint = (r: number): number => Math.max(0.3, 2 * r);
/** Hovering over the water it draws from, its bottom stays this far above the surface, and more for larger ones. */
const lift = (r: number): number => 0.2 + 0.15 * r;
/** Held, it floats at least so far ahead of the eyes, and further for larger ones, below the pointer. */
const AHEAD = 1.4;
const ahead = (r: number): number => 0.9 + 2.6 * r;
const AHEAD_MOST = 30;
/** The hands move it as a heavy thing: 1/s, at most m/s² and m/s. */
const FOLLOW = 7;
const PUSH = 45;
const SPEED = 26;
/** Its surface swings like a drop's: 1/s for a radius of a metre, and the damping. */
const SWING = 7;
const SWING_DAMP = 0.22;
/** A thrown one bursts when its centre comes this share of its radius above the ground or the water. */
const STRIKE = 0.55;
/** It bursts in this many seconds for its radius, and the water leaves it at this many m/s outwards at most. */
const burstTime = (r: number): number => 0.08 + 0.07 * r;
const SPREAD_MOST = 6.5;
/** Seconds that a thrown one may fly before it is let go of, as far as the square of the solver reaches. */
const FLIGHT_MOST = 12;
/** Steps of the water solver within which water it asked for may still be on its way back from the GPU; what has not come by then is asked again. */
const PENDING = 8;
/** The size it aims at runs ahead of the size it has by at most this share and so many metres. */
const AHEAD_SHARE = 1.2;
const AHEAD_BY = 0.15;
/** Orbs that are drawn at once: the one in the hands and the latest in the air. */
export const MAX_ORBS = 4;
const UP: Vec3 = { x: 0, y: 1, z: 0 };

/** What one orb looks like right now, for whoever draws it. Rewritten every frame. */
export interface OrbPose {
  visible: boolean;
  readonly centre: Vec3;
  /** Of the sphere that holds its water. */
  radius: number;
  /** It is drawn out along this unit axis by 1 + `stretch` and thinner across, keeping its volume. */
  readonly axis: Vec3;
  stretch: number;
  /** 0..1: how hard its surface churns: fed while it draws, hit while it flies. */
  churn: number;
  /** Metres its centre moved since the last frame, for the filters that follow the picture over time. */
  readonly moved: Vec3;
}

interface Ball {
  readonly centre: Vec3;
  readonly velocity: Vec3;
  /** Cubic metres. */
  water: number;
  /** Lean of the surface as it swings, and its rate. */
  readonly swing: Vec3;
  readonly swingRate: Vec3;
  churn: number;
  age: number;
  /** Radius it grows towards while it draws. */
  aim: number;
  /** Where the centre was at the last frame. */
  readonly last: Vec3;
}

/** A burst that lets its water down over a few frames, out of the middle and outwards on all sides. */
interface Flood { x: number; z: number; radius: number; left: number; rate: number; vx: number; vz: number; out: number; turn: number }

type Use = 'draw' | 'throw' | 'none';

const ball = (at: Vec3): Ball => ({ centre: { ...at }, velocity: vec(), water: 0, swing: vec(), swingRate: vec(), churn: 0, age: 0, aim: SMALLEST, last: { ...at } });

export class Orb {
  /** The button is down for the orb, and what the press does. */
  pressed = false;
  mode: Use = 'none';
  /** Metres ahead of the eyes at which a small orb is held; the wheel changes it. Larger ones float further. */
  ahead = AHEAD;
  /** Book of the water, cubic metres: asked of the solver, received from it, and let down again as floods. */
  wanted = 0;
  got = 0;
  flooded = 0;
  readonly poses: OrbPose[] = Array.from({ length: MAX_ORBS }, () => ({ visible: false, centre: vec(), radius: 0, axis: vec(0, 1, 0), stretch: 0, churn: 0, moved: vec() }));
  private hand: Ball | null = null;
  private readonly flights: Ball[] = [];
  private readonly floods: Flood[] = [];
  private readonly later: { due: number; impulse: Impulse }[] = [];
  /** Where it draws from: the water under the pointer, and whether there is water there now. */
  private readonly spot = vec();
  private drawing = false;
  private time = 0;
  /** Asks of the last steps that the solver has not answered yet, oldest first: cubic metres still to come, and steps since. */
  private readonly asks: { left: number; steps: number }[] = [];
  private stepsSeen = -1;
  private seen = Number.NaN;
  private nextSound = 0;
  private readonly up = vec();
  private readonly q = vec();
  private readonly target = vec();
  private readonly probe = vec();

  constructor(private readonly world: InteractionWorld, private readonly events: ControlEvents, private readonly rumble: (strength: number, ms: number) => void) {}

  /** An orb is in the hands: the throw key throws it. */
  get inHand(): boolean { return this.hand !== null; }

  /** Cubic metres in the hands, and in the air or flooding the ground. */
  get water(): number { return this.hand?.water ?? 0; }
  get radius(): number { return radiusOf(this.water); }
  get inFlight(): number { return this.flights.reduce((sum, b) => sum + b.water, 0) + this.floods.reduce((sum, f) => sum + f.left, 0); }

  /** Water that may still come in from what the solver has not answered yet. */
  private get pending(): number { return this.asks.reduce((sum, a) => sum + a.left, 0); }

  /**
   * Water under `hover` deep enough to draw from, within DRAW_REACH of the eye: its surface point in `out`.
   * Ground beyond arm's reach counts too: the orb is drawn from as far as one can point.
   */
  drawable(hover: Target, eye: Vec3, out: Vec3 = this.q): boolean {
    if (hover.kind === 'sky' || hover.kind === 'body') return false;
    const p = hover.point;
    if (distance(p, eye) > DRAW_REACH) return false;
    const s = this.world.sample(p.x, p.z);
    if (!(s.depth > DRAW_DEPTH)) return false;
    put(out, p.x, s.level, p.z);
    return true;
  }

  /** A press of the button with the orb tool. False when it does nothing there: no water to draw, nothing to throw. */
  press(hover: Target, alternate: boolean, eye: Vec3): boolean {
    this.pressed = true;
    if (!alternate && this.drawable(hover, eye, this.spot)) this.mode = 'draw';
    else this.mode = this.hand ? 'throw' : 'none';
    this.drawing = this.mode === 'draw';
    return this.mode !== 'none';
  }

  /** The button comes up: a press that was meant to throw throws now, where the pointer is. */
  release(hover: Target, ray: Vec3): void {
    const throwing = this.pressed && this.mode === 'throw';
    this.pressed = false;
    this.mode = 'none';
    this.drawing = false;
    if (throwing) this.hurl(hover, ray);
  }

  /** A panel takes over: the drawing stops, the orb stays in the hands. */
  pause(): void {
    this.pressed = false;
    this.mode = 'none';
    this.drawing = false;
  }

  /** Throws the orb in the hands where `hover` is: in an arc that comes down there, or along `ray` into the sky. */
  hurl(hover: Target, ray: Vec3): boolean {
    const b = this.hand;
    if (!b) return false;
    this.hand = null;
    this.pause();
    const r = radiusOf(b.water);
    const c = b.centre, v = b.velocity;
    if (hover.kind !== 'sky') {
      // The centre comes down where it bursts, STRIKE of its radius above the spot; the flight is longer the further it goes.
      const p = hover.point;
      const dx = p.x - c.x, dy = p.y + STRIKE * r - c.y, dz = p.z - c.z;
      const t = clamp(0.4 + 0.075 * Math.hypot(dx, dz) + 0.1 * r + 0.04 * Math.max(0, dy), 0.4, 2.8);
      put(v, dx / t, dy / t + 0.5 * G * t, dz / t);
    } else {
      const speed = 17 + 2 * r;
      put(v, ray.x * speed, ray.y * speed + 2.5, ray.z * speed);
    }
    b.age = 0;
    b.churn = Math.max(b.churn, 0.35);
    this.flights.push(b);
    this.events.audio?.({ kind: 'slosh', position: { ...c }, energy: clamp(0.35 + 0.15 * r, 0.3, 0.9), size: 2 * r, wetness: 1 });
    this.rumble(clamp(0.2 + 0.1 * r, 0, 0.7), 90);
    return true;
  }

  /** Lets the orb in the hands fall where it floats. */
  drop(): void {
    const b = this.hand;
    if (!b) return;
    this.hand = null;
    this.pause();
    b.age = 0;
    this.flights.push(b);
  }

  /** All water in the hands and in the air back where it came from, at once: the world was reset. */
  clear(): void {
    this.hand = null;
    this.flights.length = 0;
    this.floods.length = 0;
    this.later.length = 0;
    this.asks.length = 0;
    this.pause();
  }

  /**
   * `chosen`: the orb is the tool and the hands are free; otherwise an orb in the hands falls. `ray`: the line of sight
   * through the pointer. Orbs in the air and floods go on whatever is chosen.
   */
  update(dt: number, hover: Target, lens: Lens, ray: Vec3, chosen: boolean): void {
    if (!(dt > 0)) return;
    this.time += dt;
    if (!chosen && this.hand) this.drop();
    this.receive();
    if (this.pressed && this.mode === 'draw') {
      // The spot follows the pointer over the water; over sand it stays where the water was.
      this.drawing = this.drawable(hover, lens.eye, this.spot);
      this.draw(dt);
    } else this.note(0);
    if (this.hand) this.steer(dt, lens, ray);
    for (let i = this.flights.length - 1; i >= 0; i--) if (this.fly(this.flights[i], dt)) this.flights.splice(i, 1);
    this.flood(dt);
    for (let i = this.later.length - 1; i >= 0; i--) {
      if (this.later[i].due > this.time) continue;
      this.events.waterImpulse?.(this.later[i].impulse);
      this.later.splice(i, 1);
    }
    this.show();
  }

  /** What the cursor shows with the orb tool; also sets its point, radius and charge (the size of the orb in the hands). */
  describe(out: Cursor, hover: Target, eye: Vec3, alternate: boolean): CursorKind {
    const r = this.radius;
    out.charge = this.hand ? clamp(r / LARGEST, 0.02, 1) : 0;
    const drawing = this.pressed && this.mode === 'draw';
    if (drawing || (!this.pressed && !alternate && this.drawable(hover, eye, this.q))) {
      const at = drawing ? this.spot : this.q;
      copy(out.point, at);
      // Far out, wide enough to be seen.
      out.radius = Math.max(footprint(Math.max(r, SMALLEST)), 0.02 * distance(at, eye));
      return 'draw';
    }
    if (!this.hand || hover.kind === 'sky') return 'dot';
    copy(out.point, hover.point);
    out.radius = Math.max(1.05 * Math.max(r, SMALLEST), 0.02 * distance(hover.point, eye));
    return 'hurl';
  }

  /** The water that the solver has really given up since the last frame comes in: to the orb in the hands, or the one just thrown. */
  private receive(): void {
    const drawn = this.events.waterDrawn?.();
    if (drawn === undefined) return;
    if (Number.isNaN(this.seen)) { this.seen = drawn; return; }
    const got = drawn - this.seen;
    this.seen = drawn;
    if (!(got > 0)) return;
    this.got += got;
    // It answers the oldest asks first.
    let rest = got;
    while (rest > 0 && this.asks.length) {
      const a = this.asks[0];
      const take = Math.min(rest, a.left);
      a.left -= take;
      rest -= take;
      if (a.left <= 1e-12) this.asks.shift();
    }
    const to = this.hand ?? this.flights[this.flights.length - 1];
    if (to) to.water += got;
    else this.let(this.spot.x, this.spot.z, 0.3, got);
  }

  /** Writes down what was asked of the solver in this step, so that it is not asked twice while the answer is on its way. */
  private note(volume: number): void {
    const steps = this.events.waterSteps?.();
    // While the solver stands still, nothing is asked of it and the asks still to be answered are kept in mind.
    if (steps !== undefined && steps === this.stepsSeen) return;
    this.stepsSeen = steps ?? -1;
    // What has not come within PENDING steps will not come: the solver took less where there was less.
    for (const a of this.asks) a.steps++;
    while (this.asks.length && this.asks[0].steps > PENDING) this.asks.shift();
    if (volume > 0) this.asks.push({ left: volume, steps: 0 });
  }

  /** Drawing: water comes up out of the spot into the orb above it, as fast as it grows. */
  private draw(dt: number): void {
    const { events, spot } = this;
    if (!this.hand) this.hand = ball({ x: spot.x, y: spot.y + lift(SMALLEST), z: spot.z });
    const b = this.hand;
    const now = radiusOf(b.water);
    const r = Math.max(now, SMALLEST);
    const steps = events.waterSteps?.();
    const idle = steps !== undefined && steps === this.stepsSeen;
    let want = 0;
    if (this.drawing && !idle) {
      b.aim = Math.min(Math.max(b.aim, r) + grow(Math.max(b.aim, r)) * dt, AHEAD_SHARE * now + AHEAD_BY, LARGEST);
      const still = b.water + this.pending;
      want = clamp(volumeOf(b.aim) - still, 0, Math.min(MOST_RATE * dt, MOST - still));
      if (want > 1e-8) {
        this.wanted += want;
        if (events.waterSource && events.waterDrawn) events.waterSource({ x: spot.x, z: spot.z, radius: footprint(r), volume: -want, book: 'orb' });
        // A world without a solver for it simply gives what is asked.
        else { b.water += want; this.got += want; want = 0; }
      } else want = 0;
    }
    this.note(want);
    if (!this.drawing || idle) return;
    b.churn = Math.min(1, b.churn + 4 * dt);
    // The water rises out of the dip in strings and drops that fly up into the orb, and the sea is stirred where it goes.
    const above = Math.max(0.05, b.centre.y - radiusOf(b.water) - spot.y);
    const speed = Math.sqrt(2 * G * (above + 0.1));
    const count = Math.floor(clamp(40 * r, 6, 90) * dt * 60 * (0.5 + Math.random()));
    events.spray?.({
      kind: 'drip', position: { x: spot.x, y: spot.y + 0.01, z: spot.z }, direction: UP, speed, spread: 0.12,
      count, size: clamp(0.003 + 0.002 * r, 0.003, 0.009), radius: clamp(0.4 * r, 0.04, 1.2), release: 0.02,
    });
    if (Math.random() < 6 * dt) {
      events.spray?.({ kind: 'splash', position: { x: spot.x, y: spot.y + 0.01, z: spot.z }, direction: UP, speed: 0.8 + 0.4 * r, spread: 0.5, count: Math.round(clamp(20 * r, 4, 60)), size: 0.0025, radius: footprint(r) * 0.6 });
    }
    events.waterImpulse?.({ x: spot.x, z: spot.z, radius: footprint(r), radial: -0.06, foam: clamp(0.03 + 0.03 * r, 0, 0.14) });
    if (this.time >= this.nextSound) {
      this.nextSound = this.time + 0.18 + 0.1 * Math.random();
      events.audio?.({ kind: 'scoop', position: { ...spot }, energy: clamp(0.25 + 0.15 * r, 0.2, 0.8), size: clamp(r, 0.1, 2), wetness: 1 });
    }
  }

  /**
   * In the hands: over the spot while it draws, else ahead of the eyes just below the pointer, so that the place it
   * would go stays in view. Never in the sand, the water or the visitor's face. The hands move it like something heavy.
   */
  private steer(dt: number, lens: Lens, ray: Vec3): void {
    const b = this.hand!;
    const { eye } = lens;
    const r = Math.max(radiusOf(b.water), 0.02);
    const t = this.target;
    if (this.pressed && this.mode === 'draw') {
      put(t, this.spot.x, this.spot.y + r + lift(r), this.spot.z);
    } else {
      const d = clamp(Math.max(this.ahead, ahead(r)), AHEAD, AHEAD_MOST);
      const up = lens.rotate(0, 1, 0, this.up);
      const below = 1.1 * r + 0.12;
      put(t, eye.x + ray.x * d - up.x * below, eye.y + ray.y * d - up.y * below, eye.z + ray.z * d - up.z * below);
    }
    const s = this.world.sample(t.x, t.z);
    t.y = Math.max(t.y, Math.max(s.sand, s.depth > 0 ? s.level : s.sand) + r + 0.05);
    // Out of the visitor's face.
    const room = r + 0.6;
    const ex = t.x - eye.x, ey = t.y - eye.y, ez = t.z - eye.z;
    const e = Math.hypot(ex, ey, ez);
    if (e < room) {
      const k = room / Math.max(e, 1e-3);
      put(t, eye.x + ex * k, eye.y + ey * k, eye.z + ez * k);
    }
    const { centre: c, velocity: v } = b;
    const vx = v.x, vy = v.y, vz = v.z;
    const gain = FOLLOW / (1 + 0.3 * r);
    const steps = Math.max(1, Math.ceil(dt / 0.005));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      const dx = t.x - c.x, dy = t.y - c.y, dz = t.z - c.z;
      const dd = Math.hypot(dx, dy, dz);
      const k = dd > 1e-6 ? Math.min(SPEED, Math.sqrt(1.6 * PUSH * dd), gain * dd) / dd : 0;
      let ax = 2 * gain * (dx * k - v.x), ay = 2 * gain * (dy * k - v.y), az = 2 * gain * (dz * k - v.z);
      const a = Math.hypot(ax, ay, az);
      if (a > PUSH) { ax *= PUSH / a; ay *= PUSH / a; az *= PUSH / a; }
      v.x += ax * h; v.y += ay * h; v.z += az * h;
      c.x += v.x * h; c.y += v.y * h; c.z += v.z * h;
    }
    this.sway(b, dt, (v.x - vx) / dt, (v.y - vy) / dt, (v.z - vz) / dt);
    if (!this.drawing) b.churn = Math.max(0, b.churn - 0.8 * dt);
  }

  /** The surface swings as the orb is pushed about: it leans against the push and wobbles back, slower for larger orbs. */
  private sway(b: Ball, dt: number, ax: number, ay: number, az: number): void {
    const r = Math.max(radiusOf(b.water), 0.05);
    const w = SWING / Math.sqrt(0.4 + r);
    const s = b.swing, q = b.swingRate;
    const steps = Math.max(1, Math.ceil(dt / 0.006));
    const h = dt / steps;
    const k = 0.012;
    const goal = [clamp(-ax * k, -0.3, 0.3), clamp(-ay * k, -0.3, 0.3), clamp(-az * k, -0.3, 0.3)];
    for (let i = 0; i < steps; i++) {
      q.x += (-w * w * (s.x - goal[0]) - 2 * SWING_DAMP * w * q.x) * h;
      q.y += (-w * w * (s.y - goal[1]) - 2 * SWING_DAMP * w * q.y) * h;
      q.z += (-w * w * (s.z - goal[2]) - 2 * SWING_DAMP * w * q.z) * h;
      s.x += q.x * h; s.y += q.y * h; s.z += q.z * h;
    }
    const m = Math.hypot(s.x, s.y, s.z);
    if (m > 0.35) { s.x *= 0.35 / m; s.y *= 0.35 / m; s.z *= 0.35 / m; }
  }

  /** One frame of flight. True once it is over: it burst, or left the square. */
  private fly(b: Ball, dt: number): boolean {
    const { world } = this;
    b.age += dt;
    const c = b.centre, v = b.velocity;
    const r = Math.max(radiusOf(b.water), 0.02);
    const steps = Math.max(1, Math.ceil(dt / 0.004));
    const h = dt / steps;
    const from = this.probe;
    for (let i = 0; i < steps; i++) {
      copy(from, c);
      v.y -= G * h;
      c.x += v.x * h; c.y += v.y * h; c.z += v.z * h;
      const s = world.sample(c.x, c.z);
      const top = s.depth > 0.005 ? s.level : s.sand;
      if (c.y - STRIKE * r <= top) { this.burst(b, top, s); return true; }
      // A stone in the way takes it.
      const step = distance(from, c);
      if (step > 1e-5) {
        const d = { x: (c.x - from.x) / step, y: (c.y - from.y) / step, z: (c.z - from.z) / step };
        const hit = world.pickBody(from, d, step + STRIKE * r);
        if (hit && hit.body !== world.held) { put(c, hit.point.x - d.x * STRIKE * r, hit.point.y - d.y * STRIKE * r, hit.point.z - d.z * STRIKE * r); this.burst(b, hit.point.y, world.sample(c.x, c.z)); return true; }
      }
    }
    // Stretched a little along its path, and it sheds drops behind.
    const speed = Math.hypot(v.x, v.y, v.z);
    b.churn = Math.max(0, b.churn - 0.5 * dt);
    const k = approach(10, dt);
    const stretch = Math.min(0.18, speed / 90);
    if (speed > 0.1) {
      b.swing.x += (v.x / speed * stretch - b.swing.x) * k;
      b.swing.y += (v.y / speed * stretch - b.swing.y) * k;
      b.swing.z += (v.z / speed * stretch - b.swing.z) * k;
    }
    const count = Math.floor(clamp(8 * r, 1, 30) * dt * 60 * Math.random());
    if (count > 0 && speed > 0.5) {
      this.events.spray?.({
        kind: 'drip', position: { x: c.x - (v.x / speed) * r, y: c.y - (v.y / speed) * r, z: c.z - (v.z / speed) * r },
        direction: { x: v.x / speed, y: v.y / speed, z: v.z / speed }, speed: 0.85 * speed, spread: 0.25, count, size: 0.0035, radius: 0.6 * r,
      });
    }
    // Out of the square, or too long in the air: it falls into the open sea, where the solver does not reach.
    const half = 36 + 30;
    return b.age > FLIGHT_MOST || Math.abs(c.x) > half || Math.abs(c.z) > half || c.y < -30;
  }

  /** It strikes the ground, the water or a stone at height `y`: a splash, a slap, and its water comes down as a flood. */
  private burst(b: Ball, y: number, s: GroundSample): void {
    const { events } = this;
    const r = Math.max(radiusOf(b.water), 0.02);
    const c = b.centre, v = b.velocity;
    const impact = Math.hypot(v.x, v.y, v.z);
    const at = { x: c.x, y: y + 0.01, z: c.z };
    if (s.depth > 0.25 * r) {
      // The orb bursts on contact. It has no solid in the solver to displace the water.
      const { burst, impulse, impact: speed, white } = stoneSplash({ position: at, velocity: v, radius: r, depth: s.depth });
      events.spray?.(burst);
      const crater = Math.min(0.27 * r * Math.sqrt(speed / 4), 0.6 * s.depth);
      const close = this.time + collapseTime(r);
      events.waterImpulse?.({ ...impulse, lift: -crater });
      this.later.push({ due: close, impulse: {
        x: c.x + v.x * 0.02, z: c.z + v.z * 0.02, radius: Math.max(r, 0.075),
        lift: 0.7 * crater, radial: -clamp(0.04 * speed, 0.02, 0.2), foam: 0.38 * white,
      } });
      this.later.push({ due: close + 2.2 * Math.sqrt(r / G), impulse: {
        x: c.x, z: c.z, radius: Math.max(1.6 * r, 0.1), lift: -0.3 * crater, radial: 0.07, foam: 0.2 * white,
      } });
    } else {
      // On the beach it bursts into a sheet that runs out on all sides, and throws drops up at its edge.
      events.spray?.({
        kind: 'splash', position: at, direction: UP, speed: clamp(1.2 + 0.25 * impact + 0.5 * Math.sqrt(r), 1, 7), spread: 0.95,
        count: Math.round(clamp(500 * r ** 1.3 * (0.5 + impact / 10), 30, 5000)), size: clamp(0.0025 * Math.sqrt(r / 0.1), 0.0025, 0.007), radius: 0.9 * r,
      });
    }
    const R = 1.05 * r;
    const time = burstTime(r);
    this.floods.push({
      x: c.x, z: c.z, radius: R, left: b.water, rate: b.water / time, vx: 0.5 * v.x, vz: 0.5 * v.z,
      out: clamp(0.6 * Math.sqrt(G * r) + 0.15 * Math.abs(v.y), 0.5, SPREAD_MOST), turn: Math.random() * Math.PI,
    });
    events.audio?.({ kind: 'splash', position: at, energy: clamp(0.45 + 0.12 * r + 0.02 * impact, 0.3, 1), size: 2 * r, wetness: 1 });
    if (r > 0.3) events.audio?.({ kind: 'gush', position: at, energy: clamp(0.4 + 0.15 * r, 0.3, 1), size: r, wetness: 1 });
    this.rumble(clamp(0.25 + 0.12 * r, 0, 1), clamp(80 + 60 * r, 80, 400));
  }

  /** The floods let their water down: a share out of the middle, the rest in a ring that runs outwards. */
  private flood(dt: number): void {
    for (let i = this.floods.length - 1; i >= 0; i--) {
      const f = this.floods[i];
      const out = Math.min(f.left, f.rate * dt);
      f.left -= out;
      this.flooded += out;
      this.let(f.x, f.z, 0.55 * f.radius, 0.4 * out, f.vx, f.vz);
      for (let k = 0; k < 6; k++) {
        const a = f.turn + (k * Math.PI) / 3;
        const cx = Math.cos(a), cz = Math.sin(a);
        this.let(f.x + cx * 0.7 * f.radius, f.z + cz * 0.7 * f.radius, 0.45 * f.radius, 0.1 * out, f.vx + cx * f.out, f.vz + cz * f.out);
      }
      if (f.left <= 1e-9) this.floods.splice(i, 1);
    }
  }

  /** Water into the solver on the orb's book. */
  private let(x: number, z: number, radius: number, volume: number, vx = 0, vz = 0): void {
    if (!(volume > 0)) return;
    const source: WaterSource = { x, z, radius: Math.max(radius, 0.05), volume, vx, vz, book: 'orb' };
    this.events.waterSource?.(source);
  }

  /** Hands the poses to whoever draws them: the orb in the hands first, then the latest in the air. */
  private show(): void {
    const balls: Ball[] = [];
    if (this.hand) balls.push(this.hand);
    for (let i = this.flights.length - 1; i >= 0 && balls.length < MAX_ORBS; i--) balls.push(this.flights[i]);
    for (let i = 0; i < MAX_ORBS; i++) {
      const pose = this.poses[i];
      const b = balls[i];
      const r = b ? radiusOf(b.water) : 0;
      pose.visible = b !== undefined && r > 0.03;
      if (!b) continue;
      if (!pose.visible) { copy(b.last, b.centre); continue; }
      put(pose.moved, b.centre.x - b.last.x, b.centre.y - b.last.y, b.centre.z - b.last.z);
      // A pose handed over from another orb must not seem to jump.
      if (distance(pose.centre, b.last) > 1e-6) put(pose.moved, 0, 0, 0);
      copy(pose.centre, b.centre);
      copy(b.last, b.centre);
      pose.radius = r;
      const m = Math.hypot(b.swing.x, b.swing.y, b.swing.z);
      if (m > 1e-4) put(pose.axis, b.swing.x / m, b.swing.y / m, b.swing.z / m);
      pose.stretch = m;
      pose.churn = b.churn;
    }
    this.events.orbs?.(this.poses);
  }
}

