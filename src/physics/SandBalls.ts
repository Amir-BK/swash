/**
 * Sand in the hand. The hand takes a handful of sand from the beach, holds it, lays it down, throws it or lets it
 * fall. In the hand it is a body of its own, so the hands can carry and aim it like a stone; what is seen is a loose
 * ball of grains, drawn every frame by the spray ('heap' bursts, SPRAY_HEAP), whose grains keep turning over, damp
 * sand slower and in crumbs; carried, nothing runs out of it. The body itself is never drawn, only its shadow.
 * The moment it leaves the hand it is sand in the air (SandFlight): it fans out and lands where its grains land.
 *
 * - Damp sand (a moisture of 0.08 and more, docs/notes/sand-in-hand.md 3.4) holds together: the handful grows
 *   while the hand keeps pressing and changes its size in twelve classes (BALL_CLASSES): larger takes sand from
 *   the beach, smaller lets crumbs fall; carried, it loses nothing. A click presses it onto the beach where the pointer is, as a firm lump
 *   of the height field (Sand.lump) with the packing of a hand; lumps set on lumps make walls and towers.
 * - Dry sand stays in the closed hand while it is carried; opened (the alternate key) it runs out at 222 g/s
 *   (Beverloo, law.ts): a stream of grains that piles up a cone where it lands. A click pours it all out at the pointer.
 * - Thrown or let fall, both fly as SandFlight's sheaves: dry sand fans out wide, damp sand in crumbs.
 *
 * No sand appears or vanishes: the hollow a handful is taken from (Sand.mound with a negative volume) holds
 * exactly what its lump, its stream or its flight give back.
 *
 * Every handful is a body of the physics with the shape src/render/sandball gives it. Bodies are never removed, so
 * one that is gone waits, disabled and hidden, until a handful of its size is needed again.
 */
import { DOMAIN, type AudioEventKind, type SprayBurst, type Vec3 } from '../app/contracts.ts';
import type { Body, Shape } from '../render/BodyPool.ts';
import { BALL_CLASSES, BALL_MOISTURE, BALL_PACKING, ballClass, HANDFUL, HANDFUL_FILL, outflow } from '../sim/sand/law.ts';
import type { Impact } from './Events.ts';
import { clamp, mix, smoothstep } from './math.ts';
import type { Physics } from './Physics.ts';
import { MATERIALS, type Rigid } from './Rigid.ts';
import { ballHalf, lumpBurst, SandFlight } from './SandFlight.ts';
import { Matrix4 } from 'three/webgpu';

/** A handful taken at (x, z); it starts at `position`, in the hand. */
export interface SandHandful {
  x: number;
  z: number;
  /** Of the handful, m; the hand starts with the smallest class. */
  radius?: number;
  position: Vec3;
  velocity: Vec3;
}

/** What a handful is doing, for the hands: in them, or on its way onto the beach (laid, pressed or poured). */
export type SandBallState = 'held' | 'moving';

/** The view's side: the shape of the bodies, a lumpy ball of radius about 1, never drawn but casting the ball's shadow. */
export interface SandBallLook {
  readonly shape: Shape;
}

/** Handfuls being laid, pressed or poured at once; the one in the hand does not count. */
const MAX_LIVE = 12;
/** Bodies made for handfuls at most. */
export const MAX_SAND_BODIES = 96;
const DENSITY = MATERIALS.sand.density;
/** Sand that one unit of a spray burst's count stands for, m³ (it becomes six grains, see Splashes.puff). */
const GRAIN = 1.2e-5;
/** Not yet a member of AudioEventKind in contracts.ts; src/audio knows it. */
const SOUND: AudioEventKind = 'sand-ball';
const MAX_SPRAYS = 12;
const MAX_IMPACTS = 24;
/**
 * The hollow a handful is taken from is cut the same way, over a few frames. Cut at once, a pit with
 * steep walls slides on the grid of the sand into square steps.
 */
const CUTS: [number, number][] = [[0, 0.3], [0.35, 0.4], [0.7, 0.3]];
/** Seconds a handful glides from the hand to where it is laid. */
const GLIDE = 0.3;
/** Seconds it is pressed down before it is part of the beach. */
const SQUAT = 0.12;
/** Pressed against the side of a stone: a column of 0.95 r rather than the full width. */
const STACKED = 0.95;
/** A handful of dry sand is a body of this class; it holds up to HANDFUL. */
const HANDFUL_CLASS = 4;
/** The stream of a handful leaves a heap this often per second where it lands, of this radius (m). */
const RUN_STAMPS = 15;
const RUN_RADIUS = 0.07;
/** Units of a spray burst (six grains each) per m³ of a stream: about 3000 grains a second at 77 g/s (docs/notes, B1). */
const STREAM_COUNT = 1e7;
/** A handful poured out at the pointer is opened this high above the sand, m. */
const POUR_HEIGHT = 0.14;

const ballVolume = (r: number): number => (4 / 3) * Math.PI * r * r * r;

type State = 'idle' | 'held' | 'placing' | 'setting' | 'pouring';

/** Sand of a stream on its way down, due to land at `due` (engine time). */
interface Falling { x: number; z: number; radius: number; volume: number; moisture: number; due: number }

/** The lump a handful becomes, see Sand.lump. */
interface Lump {
  x: number;
  z: number;
  radius: number;
  /** Height of the curve of its top (Sand.lump rounding). */
  rounding: number;
  /** The ground it is pressed onto, as it was drawn. */
  bottom: number;
}

/** A hollow being cut, see CUTS. */
interface Cut {
  x: number;
  z: number;
  radius: number;
  /** m³ in all, positive. */
  volume: number;
  seed: number;
  t: number;
  span: number;
  given: number;
}

interface Ball {
  readonly id: number;
  readonly rigid: Rigid;
  readonly body: Body;
  readonly radius: number;
  /** moisture, seed (0..40), packing (0..1), radius in metres. */
  readonly data: [number, number, number, number];
  state: State;
  born: number;
  /** m³ at the start, and still in the hand. */
  full: number;
  volume: number;
  moisture: number;
  /** 0..1: 0.6 pressed by hand, 1 patted firm. */
  packing: number;
  /** Seconds since it began to glide, pour or be pressed down. */
  t: number;
  /** Seen at this radius rather than its own, while it grows in the hand. */
  seen: number;
  /** Gliding to its place: from, to. */
  from: Vec3;
  to: Vec3;
  /** Laid onto sand rather than against a body. */
  onSand: boolean;
  lump: Lump;
  /** A handful of dry sand, which runs out of an opened hand. */
  dry: boolean;
  /** The hand is opened: the handful runs out faster. */
  open: boolean;
  /** A handful running: sand on its way to the next heap, seconds to that heap, grains owed to the stream. */
  running: number;
  nextHeap: number;
  grains: number;
  /** Where a handful takes its sand while the hand presses, and how much it has taken but not yet cut. */
  fillX: number;
  fillZ: number;
  taken: number;
}

export class SandBalls {
  /** Sand in the air: what the hand let go of. */
  readonly flight: SandFlight;
  private readonly balls: Ball[] = [];
  private readonly byId = new Map<number, Ball>();
  private readonly sprays: SprayBurst[] = [];
  /** The heaps of grains of this frame, outside the budget of the sprays. */
  private readonly heaps: SprayBurst[] = [];
  private readonly impacts: Impact[] = [];
  private cuts: Cut[] = [];
  private falling: Falling[] = [];
  private readonly matrix = new Matrix4();
  private seed = 0.5;

  constructor(private readonly physics: Physics, private readonly look: SandBallLook) {
    this.flight = new SandFlight(physics);
  }

  /** Handfuls on their way onto the beach right now: gliding, pressed down or poured out. */
  get live(): number { return this.balls.reduce((n, b) => n + (this.counts(b) ? 1 : 0), 0); }

  /**
   * The hand closes on a handful of sand at (x, z). Damp sand holds together; dry sand runs out when the hand opens (gather).
   * Returns its body, or -1 where there is no bare sand.
   */
  form(o: SandHandful): number {
    const s = this.physics.sample(o.x, o.z);
    if (s.depth > 0.01) return -1;
    if (s.moisture < BALL_MOISTURE) return this.gather(o, s.moisture, s.sand);
    const b = this.spawn(o.radius ?? BALL_CLASSES[0], o.position, o.velocity, s.moisture, BALL_PACKING.hand);
    if (!b) return -1;
    // Wide and flat enough that its edge stays below the slope at which dry sand starts to run.
    this.hollow(o.x, o.z, 2.8 * b.radius, b.full, 0.2);
    // A few crumbs fall back, and the fingers are heard in the sand.
    this.sprays.push({ kind: 'sand', position: { x: o.x, y: s.sand + 0.03, z: o.z }, direction: { x: 0, y: 1, z: 0 }, speed: 0.45, spread: 0.85, count: 5, size: 0.0008, radius: 1.2 * b.radius, moisture: s.moisture });
    this.impacts.push({ kind: 'dig', position: { x: o.x, y: s.sand, z: o.z }, energy: 0.3, size: 2 * b.radius, wetness: clamp(s.moisture, 0, 1), speed: 0, mass: 0, body: b.id });
    return b.id;
  }

  /**
   * Dry sand: the hand closes on a first share of a handful, which grows while the hand keeps pressing
   * (fill) and runs out between the fingers from the start.
   */
  private gather(o: SandHandful, moisture: number, sand: number): number {
    const radius = BALL_CLASSES[HANDFUL_CLASS];
    const b = this.spawn(radius, o.position, o.velocity, moisture, 0);
    if (!b) return -1;
    b.dry = true;
    b.volume = ballVolume(BALL_CLASSES[0]);
    b.fillX = o.x;
    b.fillZ = o.z;
    b.taken = 0;
    this.hollow(o.x, o.z, 0.12, b.volume, 0.2);
    this.sprays.push({ kind: 'sand', position: { x: o.x, y: sand + 0.02, z: o.z }, direction: { x: 0, y: 1, z: 0 }, speed: 0.35, spread: 0.9, count: 8, size: 0.0006, radius: 0.08, moisture });
    this.impacts.push({ kind: 'dig', position: { x: o.x, y: sand, z: o.z }, energy: 0.22, size: 0.1, wetness: clamp(moisture, 0, 1), speed: 0, mass: 0, body: b.id });
    return b.id;
  }

  /** The body is a handful of dry sand, which runs out of an opened hand. */
  isHandful(id: number): boolean { return this.byId.get(id)?.dry ?? false; }

  /**
   * The hand keeps pressing on dry sand: the handful takes more from where it was formed, up to HANDFUL.
   * False when it is full or the sand there is gone under water.
   */
  fill(id: number, dt: number): boolean {
    const b = this.byId.get(id);
    if (!b || !b.dry || b.state !== 'held') return false;
    const more = Math.min(HANDFUL_FILL * dt, HANDFUL - b.volume);
    if (more <= 0 || this.physics.sample(b.fillX, b.fillZ).depth > 0.01) { this.cutTaken(b); return false; }
    b.volume += more;
    b.full = Math.max(b.full, b.volume);
    b.taken += more;
    if (b.taken > 0.04e-3) this.cutTaken(b);
    return b.volume < HANDFUL - 1e-9;
  }

  /** A handful of dry sand: the alternate key opens the hand, and it runs out; closed, the hand keeps it. */
  openHand(id: number, open: boolean): void {
    const b = this.byId.get(id);
    if (b?.dry) b.open = open;
  }

  private cutTaken(b: Ball): void {
    if (b.taken <= 0) return;
    this.hollow(b.fillX, b.fillZ, 0.12, b.taken, 0.15);
    b.taken = 0;
  }

  /** What the handful with this body is doing, or null when it is none (or gone). */
  state(id: number): SandBallState | null {
    const b = this.byId.get(id);
    if (!b || b.state === 'idle') return null;
    return b.state === 'held' ? 'held' : 'moving';
  }

  /** Radius of the handful's class with this body, m; 0 when there is none. */
  radiusOf(id: number): number { return this.byId.get(id)?.radius ?? 0; }

  /** Moisture of the handful with this body. */
  moistureOf(id: number): number { return this.byId.get(id)?.moisture ?? 0; }

  /** Draws the handful at `radius` rather than at the radius of its class, while it grows. */
  show(id: number, radius: number): void {
    const b = this.byId.get(id);
    if (b) b.seen = radius;
  }

  /**
   * The damp handful in the hand changes to class `size` (see BALL_CLASSES). Larger takes the sand from the
   * damp sand at `from`, which must be bare and damp; smaller lets the difference fall as crumbs below it.
   * Returns the body of the handful now in the hand, which the hand must take, or -1 when it cannot.
   */
  resize(id: number, size: number, from: { x: number; z: number } | null): number {
    const old = this.byId.get(id);
    if (!old || old.dry || old.state !== 'held') return -1;
    const k = clamp(Math.round(size), 0, BALL_CLASSES.length - 1);
    const radius = BALL_CLASSES[k];
    if (Math.abs(radius - old.radius) < 1e-6) return id;
    const added = ballVolume(radius) - ballVolume(old.radius);
    if (added > 0) {
      if (!from) return -1;
      const s = this.physics.sample(from.x, from.z);
      if (s.depth > 0.01 || s.moisture < BALL_MOISTURE) return -1;
    }
    const r = old.rigid;
    const [x, y, z] = r.p;
    const position = { x, y: y + Math.max(0, radius - old.radius), z };
    const b = this.spawn(radius, position, { x: r.v[0], y: r.v[1], z: r.v[2] }, old.moisture, old.packing, old, r.q);
    if (!b) return -1;
    b.full = ballVolume(radius);
    b.volume = Math.max(0, old.volume + added);
    b.data[1] = old.data[1];
    old.volume = 0;
    this.vanish(old);
    if (added > 0) {
      this.hollow(from!.x, from!.z, 2.8 * radius, added, 0.2);
      const s = this.physics.sample(from!.x, from!.z);
      this.impacts.push({ kind: 'dig', position: { x: from!.x, y: s.sand, z: from!.z }, energy: 0.22, size: 2 * radius, wetness: clamp(s.moisture, 0, 1), speed: 0, mass: 0, body: b.id });
    } else {
      // Crumbs fall from the hand onto the sand below it.
      const ground = this.physics.sample(x, z).sand;
      this.physics.simulation.sand.mound({ x, z, radius: Math.max(0.06, 1.6 * old.radius), volume: -added, moisture: old.moisture, seed: this.random() * 6.28 });
      this.sprays.push({ kind: 'sand', position: { x, y: y - 0.8 * old.radius, z }, direction: { x: 0, y: -1, z: 0 }, speed: 0.4, spread: 0.6, count: Math.round(clamp(-added / GRAIN, 4, 60)), size: 0.0012, radius: 0.7 * old.radius, moisture: old.moisture });
      this.impacts.push({ kind: 'dig', position: { x, y: ground, z }, energy: 0.12, size: radius, wetness: old.moisture, speed: 0, mass: 0, body: b.id });
    }
    return b.id;
  }

  /**
   * Lays the handful that the hand lets go of at `point` on what the pointer meets, whose outward normal is
   * `normal`: damp sand glides there in 0.3 s and is pressed onto the beach as a firm lump, dry sand is poured
   * out over it. `onSand`: the point lies on the sand rather than on a body. False when there is no such handful.
   */
  place(id: number, point: Vec3, normal: Vec3, onSand: boolean): boolean {
    const b = this.byId.get(id);
    if (!b || b.state !== 'held') return false;
    const { engine } = this.physics;
    if (engine.carry.body === b.rigid) engine.letGo();
    if (b.dry) return this.pourAt(b, point);
    const n = Math.hypot(normal.x, normal.y, normal.z) > 0.5 ? normal : { x: 0, y: 1, z: 0 };
    const below = this.half(b);
    const lift = onSand ? below : 1.02 * b.radius;
    const [x, y, z] = b.rigid.p;
    b.from = { x, y, z };
    b.to = { x: point.x + n.x * lift, y: point.y + n.y * lift, z: point.z + n.z * lift };
    // Never below the sand, whatever the pointer met.
    b.to.y = Math.max(b.to.y, this.physics.sample(b.to.x, b.to.z).sand + below);
    b.onSand = onSand || Math.abs(n.y) > 0.5;
    b.state = 'placing';
    b.t = 0;
    engine.disable(b.rigid);
    return true;
  }

  /** At the end of Physics.update: the hand, what it lays down or pours out, and the sand in the air. */
  update(dt: number): void {
    const { events, engine } = this.physics;
    if (this.cuts.length) this.cutting(dt);
    if (this.falling.length) this.landing(engine.time);
    const carried = engine.carry.body;
    for (const b of this.balls) {
      if (b.state === 'idle') continue;
      if (b.state === 'placing') { this.gliding(b, dt); continue; }
      if (b.state === 'pouring') { this.pouring(b, dt); continue; }
      if (b.state === 'setting') { this.squatting(b, dt); continue; }
      const r = b.rigid;
      if (!r.enabled) { b.state = 'idle'; b.body.visible = false; continue; }
      const [x, y, z] = r.p;
      if (Math.abs(x) > DOMAIN / 2 - 0.5 || Math.abs(z) > DOMAIN / 2 - 0.5 || y < -30) { this.vanish(b); continue; }
      // Out of the hand, thrown or let fall: from now on it is sand in the air.
      if (r !== carried) { this.release(b); continue; }
      b.born = engine.time;
      // Carried, the hand keeps all of it; only an opened hand lets dry sand run out (openHand).
      if (b.dry && b.open) {
        const [vx, vy, vz] = r.v;
        this.run(b, dt, x, y - this.half(b), z, vx, vy, vz);
        if ((b.state as State) === 'idle') continue;
      }
      this.shrink(b);
    }
    this.flush();
    // After the hand's own sprays, which have a budget of their own; the sheaves need theirs all.
    this.flight.update(dt, events.sprays, events.impacts);
  }

  /** Everything gone, as after Physics.reset. */
  reset(): void {
    for (const b of this.balls) {
      if (b.rigid.enabled) this.physics.engine.disable(b.rigid);
      b.body.visible = false;
      b.state = 'idle';
    }
    this.sprays.length = this.impacts.length = 0;
    this.cuts = [];
    this.falling = [];
    this.flight.reset();
  }

  /** Takes `volume` (m³) out of the ground at (x, z) over `span` seconds, the first part now. */
  private hollow(x: number, z: number, radius: number, volume: number, span: number): void {
    this.cuts.push({ x, z, radius, volume, seed: this.random() * 6.28, t: 0, span, given: 0 });
    this.cutting(0);
  }

  private cutting(dt: number): void {
    const sand = this.physics.simulation.sand;
    for (const c of this.cuts) {
      c.t += dt;
      while (c.given < CUTS.length && c.t >= CUTS[c.given][0] * c.span) {
        sand.mound({ x: c.x, z: c.z, radius: c.radius, volume: -c.volume * CUTS[c.given][1], seed: c.seed });
        c.given++;
      }
    }
    this.cuts = this.cuts.filter((c) => c.given < CUTS.length);
  }

  // --------------------------------------------------------------------------
  // Life of a handful
  // --------------------------------------------------------------------------
  private counts(b: Ball): boolean {
    return b.state === 'placing' || b.state === 'setting' || b.state === 'pouring';
  }

  /** `keep`: a handful that must not be taken for the new one (the one it replaces), whose `turn` it keeps. */
  private spawn(radius: number, position: Vec3, velocity: Vec3, moisture: number, packing: number, keep?: Ball, turn?: ArrayLike<number>): Ball | null {
    if (!(Math.abs(position.x) < DOMAIN / 2 - 1 && Math.abs(position.z) < DOMAIN / 2 - 1) || !Number.isFinite(position.y + radius)) return null;
    const size = BALL_CLASSES[ballClass(radius)];
    const carried = this.physics.engine.carry.body;
    const live = this.balls.filter((b) => this.counts(b) && b !== keep);
    if (live.length >= MAX_LIVE - 1) this.finish(live.reduce((a, b) => (a.born < b.born ? a : b)));
    let b = this.balls.find((x) => x.state === 'idle' && x.radius === size);
    if (!b && this.balls.length < MAX_SAND_BODIES) b = this.make(size);
    // Out of bodies: the idle one closest in size, or else the oldest one that is not in the hand.
    b ??= this.balls.filter((x) => x.state === 'idle').sort((p, q) => Math.abs(p.radius - size) - Math.abs(q.radius - size))[0];
    if (!b) {
      const old = this.balls.filter((x) => x.rigid !== carried && x !== keep).sort((p, q) => p.born - q.born)[0];
      if (!old) return null;
      this.finish(old);
      b = old;
    }
    const m = clamp(moisture, 0, 1);
    b.state = 'held';
    b.born = this.physics.engine.time;
    b.full = b.volume = ballVolume(b.radius);
    b.t = 0;
    b.dry = b.open = false;
    b.running = b.nextHeap = b.grains = b.taken = 0;
    b.moisture = m;
    b.packing = packing;
    b.seen = b.radius;
    b.data[0] = m;
    b.data[1] = this.random() * 40;
    b.data[2] = packing;
    // A random turn of the body: it is drawn upright (shrink), turned about the vertical by its seed.
    const u = this.random(), v = this.random() * 2 * Math.PI, w = this.random() * 2 * Math.PI;
    const a = Math.sqrt(1 - u), c = Math.sqrt(u);
    this.physics.engine.place(b.rigid, position, turn ?? [a * Math.sin(v), a * Math.cos(v), c * Math.sin(w), c * Math.cos(w)], velocity);
    b.body.visible = true;
    return b;
  }

  private make(radius: number): Ball {
    const { physics, look } = this;
    const matrix = new Matrix4().makeScale(radius, radius, radius);
    const body = physics.simulation.pool.addBody(look.shape, matrix, {});
    body.prints = false;
    body.visible = false;
    const id = physics.addBody({ kind: 'sand', radius: 1, matrix, mass: DENSITY * ballVolume(radius), body, grabbable: true });
    const rigid = physics.rigidOf(id);
    physics.engine.disable(rigid);
    const data: [number, number, number, number] = [0, 0, 0, radius];
    const at = (): Vec3 => ({ x: 0, y: 0, z: 0 });
    const ball: Ball = {
      id, rigid, body, radius, data, state: 'idle', born: 0, full: 0, volume: 0, moisture: 0, packing: 0, t: 0,
      seen: radius, from: at(), to: at(), onSand: true, lump: { x: 0, z: 0, radius: 0, rounding: 0, bottom: 0 },
      dry: false, open: false, running: 0, nextHeap: 0, grains: 0, fillX: 0, fillZ: 0, taken: 0,
    };
    this.balls.push(ball);
    this.byId.set(id, ball);
    return ball;
  }

  /** It left the hand, thrown or let fall: its sand flies on as SandFlight's sheaves, and the body is free again. */
  private release(b: Ball): void {
    this.cutTaken(b);
    const r = b.rigid;
    const [x, y, z] = r.p;
    // What already ran out of the fingers falls on as the stream it is; the rest flies.
    this.dropRunning(b, x, y - this.half(b), z, r.v[0], r.v[2]);
    const size = this.seenSize(b);
    this.flight.launch({
      position: { x, y, z }, velocity: { x: r.v[0], y: r.v[1], z: r.v[2] }, volume: b.volume, moisture: b.moisture, radius: size,
      heap: { seed: b.data[1] / 40 }, body: b.id,
    });
    b.volume = 0;
    this.vanish(b);
  }

  /** Sand of the stream not yet laid on a heap (b.running) lands below (x, y, z), carried along by (vx, vz). */
  private dropRunning(b: Ball, x: number, y: number, z: number, vx: number, vz: number): void {
    if (!(b.running > 0)) return;
    const t = Math.sqrt((2 * Math.max(y - this.physics.sample(x, z).sand, 0)) / 9.81);
    this.falling.push({ x: x + vx * t, z: z + vz * t, radius: RUN_RADIUS, volume: b.running, moisture: b.moisture, due: this.physics.engine.time + t });
    b.running = 0;
  }

  // --------------------------------------------------------------------------
  // A handful of dry sand
  // --------------------------------------------------------------------------
  /**
   * The handful runs out from (x, y, z), the bottom of the hand, which moves with (vx, vy, vz): the sand
   * falls as a thin stream of grains and lands where a grain thrown from there would, piling up a heap
   * every fifteenth of a second. Empty, the handful is gone and the hand with it.
   */
  private run(b: Ball, dt: number, x: number, y: number, z: number, vx: number, vy: number, vz: number): void {
    const lost = Math.min(b.volume, outflow(b.open) * dt);
    b.volume -= lost;
    b.running += lost;
    b.nextHeap -= dt;
    // The stream: grains leave the fingers with the hand's velocity and a slight push down.
    b.grains += lost * STREAM_COUNT;
    const count = Math.floor(b.grains);
    const sx = vx, sy = vy - 0.25, sz = vz;
    if (count > 0) {
      b.grains -= count;
      const speed = Math.max(Math.hypot(sx, sy, sz), 0.05);
      this.sprays.push({ kind: 'sand', position: { x, y, z }, direction: { x: sx / speed, y: sy / speed, z: sz / speed }, speed, spread: 0.03, count, size: 0.0007, radius: 0.004 + 0.004 * Number(b.open), release: Math.max(dt, 1 / 120), moisture: b.moisture });
    }
    const empty = b.volume <= 1e-8;
    if (b.nextHeap <= 0 || empty) {
      b.nextHeap += 1 / RUN_STAMPS;
      if (b.nextHeap < 0) b.nextHeap = 1 / RUN_STAMPS;
      // Where it lands: the fall from the hand to the sand below, refined once for the place it reaches.
      let ground = this.physics.sample(x, z).sand;
      let t = 0;
      for (let i = 0; i < 2; i++) {
        const h = Math.max(y - ground, 0);
        t = (sy + Math.sqrt(sy * sy + 2 * 9.81 * h)) / 9.81;
        ground = this.physics.sample(x + vx * t, z + vz * t).sand;
      }
      const at = { x: x + vx * t, z: z + vz * t };
      if (b.running > 0) this.falling.push({ ...at, radius: RUN_RADIUS, volume: b.running, moisture: b.moisture, due: this.physics.engine.time + t });
      const rate = outflow(b.open);
      const fall = Math.max(y - ground, 0);
      this.impacts.push({ kind: 'trickle', position: { x: at.x, y: ground, z: at.z }, energy: clamp(0.35 + 0.5 * (rate / outflow(true)), 0, 1), size: fall, wetness: b.moisture, speed: 0, mass: 0, body: b.id });
      b.running = 0;
    }
    if (empty) {
      if (this.physics.engine.carry.body === b.rigid) this.physics.engine.letGo();
      this.vanish(b);
    }
  }

  /** The stream reaches the sand: a heap where it lands, and a few grains that roll off the cone it builds. */
  private landing(now: number): void {
    const sand = this.physics.simulation.sand;
    for (const f of this.falling) {
      if (f.due > now) continue;
      sand.mound({ x: f.x, z: f.z, radius: f.radius, volume: f.volume, moisture: f.moisture, seed: this.random() * 6.28 });
      const g = this.physics.sample(f.x, f.z);
      if (g.depth < 0.01 && this.sprays.length < MAX_SPRAYS - 2) {
        const a = this.random() * 2 * Math.PI;
        // Down the flank of the cone, at the 0.1 to 0.7 m/s of a sliding layer of dry sand (docs/notes, 3.1).
        this.sprays.push({ kind: 'sand', position: { x: f.x, y: g.sand + 0.012, z: f.z }, direction: { x: 0.83 * Math.cos(a), y: 0.55, z: 0.83 * Math.sin(a) }, speed: 0.25 + 0.3 * this.random(), spread: 0.45, count: 2, size: 0.0007, radius: 0.02, moisture: f.moisture });
      }
      f.due = Infinity;
    }
    this.falling = this.falling.filter((f) => f.due !== Infinity);
  }

  /** A click with a handful of dry sand: the hand moves over the pointer in 0.3 s, opens and pours it all out there. */
  private pourAt(b: Ball, point: Vec3): boolean {
    this.cutTaken(b);
    const [x, y, z] = b.rigid.p;
    b.from = { x, y, z };
    const ground = Math.max(point.y, this.physics.sample(point.x, point.z).sand);
    b.to = { x: point.x, y: ground + POUR_HEIGHT + this.half(b), z: point.z };
    b.state = 'pouring';
    b.open = true;
    b.t = 0;
    this.physics.engine.disable(b.rigid);
    return true;
  }

  private pouring(b: Ball, dt: number): void {
    b.t += dt;
    const e = smoothstep(0, 1, clamp(b.t / GLIDE, 0, 1));
    const { from, to } = b;
    const x = mix(from.x, to.x, e), y = mix(from.y, to.y, e), z = mix(from.z, to.z, e);
    this.draw(b, x, y, z, this.seenSize(b));
    if (b.t < GLIDE) return;
    this.run(b, dt, x, y - this.half(b), z, 0, 0, 0);
  }

  // --------------------------------------------------------------------------
  // Damp sand pressed onto the beach
  // --------------------------------------------------------------------------
  /** From the hand to its place, then pressed down into the beach. */
  private gliding(b: Ball, dt: number): void {
    b.t += dt;
    const e = smoothstep(0, 1, clamp(b.t / GLIDE, 0, 1));
    const { from, to } = b;
    // A little arc, as a hand sets something down.
    this.draw(b, mix(from.x, to.x, e), mix(from.y, to.y, e) + 0.06 * Math.sin(Math.PI * e) * Math.max(0, from.y - to.y + 0.2), mix(from.z, to.z, e), b.radius);
    if (b.t < GLIDE) return;
    this.impacts.push({ kind: SOUND, position: { x: to.x, y: to.y - b.radius, z: to.z }, energy: 0.12, size: 2 * b.radius, wetness: clamp(b.moisture, 0, 1), speed: 0.4, mass: DENSITY * b.full, body: b.id });
    this.set(b);
  }

  /**
   * Into the beach: the handful is pressed down for a moment and becomes a lump of its packing. The lump fills the
   * ground up to the cap of the pressed sand (see sandsim_lumpLevel), so lumps set against or onto others fill the
   * gaps between them rather than growing through them, and keeps a round top. On the open sand it stands as wide
   * as the handful's class; pressed against a stone a little narrower.
   */
  private set(b: Ball): void {
    const l = b.lump;
    l.x = b.to.x;
    l.z = b.to.z;
    l.radius = (b.onSand ? 1 : STACKED) * b.radius;
    l.rounding = l.radius;
    l.bottom = b.to.y - this.half(b);
    b.state = 'setting';
    b.t = 0;
    this.squatting(b, 0);
  }

  private squatting(b: Ball, dt: number): void {
    b.t += dt;
    const l = b.lump;
    const e = smoothstep(0, 1, clamp(b.t / SQUAT, 0, 1));
    const squash = mix(1, 0.6, e);
    this.draw(b, l.x, l.bottom + this.half(b, b.radius, squash), l.z, b.radius, squash);
    if (b.t < SQUAT) return;
    this.physics.simulation.sand.lump({ x: l.x, z: l.z, radius: l.radius, volume: b.volume, packing: b.packing, moisture: b.moisture, rounding: l.rounding });
    b.volume = 0;
    this.vanish(b);
  }

  /** Comes to its end at once, for a body that is needed elsewhere: whatever it was doing, its sand reaches the beach. */
  private finish(b: Ball): void {
    if (b.state === 'placing') {
      b.t = GLIDE;
      this.gliding(b, 0);
    }
    if (b.state === 'setting') {
      b.t = SQUAT;
      this.squatting(b, 0);
      return;
    }
    if (b.state === 'pouring') {
      this.cutTaken(b);
      this.dropRunning(b, b.to.x, b.to.y, b.to.z, 0, 0);
      if (b.volume > 0) this.physics.simulation.sand.mound({ x: b.to.x, z: b.to.z, radius: 2 * b.radius, volume: b.volume, moisture: b.moisture, seed: this.random() * 6.28 });
      b.volume = 0;
      this.vanish(b);
      return;
    }
    if (b.state === 'held') this.release(b);
  }

  /** Done, or became another handful: nothing to give back. */
  private vanish(b: Ball): void {
    this.physics.engine.disable(b.rigid);
    b.body.visible = false;
    b.state = 'idle';
  }

  /** Radius it is drawn with, m: smaller as it loses sand, larger while it grows in the hand. */
  private seenSize(b: Ball): number {
    return Math.cbrt(Math.max(b.volume, 0.05 * b.full) / Math.max(b.full, 1e-9)) * b.seen;
  }

  /** Damp sand stands steeper in the palm than dry sand at its angle of repose. */
  /** In the hand: the ball as large as the sand in it, upright wherever the body has turned. */
  private shrink(b: Ball): void {
    const e = b.body.matrix.elements;
    const v = b.rigid.v;
    this.draw(b, e[12], e[13], e[14], this.seenSize(b), 1, { x: v[0], y: v[1], z: v[2] });
  }

  /**
   * The handful as a loose ball of grains, its middle at (x, y, z), with the drawn radius `size` (of a ball of its
   * volume): upright, pressed down by `squash` (1 not at all), moving with `velocity`. Its grains for this frame, and
   * the body, whose shadow is the ball's, as wide and as high.
   */
  private draw(b: Ball, x: number, y: number, z: number, size: number, squash = 1, velocity: Vec3 = { x: 0, y: 0, z: 0 }): void {
    const flat = this.flat(b, squash);
    const across = size / Math.cbrt(flat), up = flat * across;
    const c = Math.cos(b.data[1]), s = Math.sin(b.data[1]);
    this.matrix.set(c * across, 0, s * across, x, 0, up, 0, y, -s * across, 0, c * across, z, 0, 0, 0, 1);
    b.body.matrix.copy(this.matrix);
    this.heaps.push(lumpBurst({ x, y, z }, size, flat, velocity, b.moisture, b.data[1] / 40, true));
  }

  /** The ball in the hand (lumpBurst) as high to its width: a little flattened, damp sand rounder; pressed down, flatter. */
  private flat(b: Ball, squash = 1): number {
    return mix(0.9, 0.95, smoothstep(0.08, 0.3, b.moisture)) * squash;
  }

  /** Half the height of the ball in the hand, of the sand of a ball of radius `size`: its lowest point lies that far below its middle. */
  private half(b: Ball, size = b.radius, squash = 1): number {
    return ballHalf(size, this.flat(b, squash));
  }

  private flush(): void {
    const { events } = this.physics;
    const heaps = this.heaps.length;
    for (const h of this.heaps) events.sprays.push(h);
    this.heaps.length = 0;
    for (const s of this.sprays) if (events.sprays.length < MAX_SPRAYS + heaps) events.sprays.push(s);
    for (const i of this.impacts) if (events.impacts.length < MAX_IMPACTS) events.impacts.push(i);
    this.sprays.length = this.impacts.length = 0;
  }

  private random(): number {
    this.seed = (this.seed * 16807 + 0.1234567) % 1;
    const x = Math.sin(this.seed * 12.9898 + 78.233) * 43758.5453;
    return x - Math.floor(x);
  }
}
