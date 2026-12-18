/**
 * Stones, driftwood, beach balls and the visitor in the world of sand and water.
 *
 * Per frame, in this order:
 *   physics.update(dt)                          contacts, forces, transforms, events
 *   world.step(encoder, dt, profiler)           the simulation sees the new transforms
 *   const done = physics.encode(encoder, profiler)
 *   device.queue.submit([encoder.finish()]); done?.()
 */
import { IcosahedronGeometry, Matrix4, SphereGeometry } from 'three/webgpu';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import type { BodyHit, GroundHit, GroundSample, InteractionWorld, Vec3 } from '../app/contracts.ts';
import type { PailBodyPose, PailPlacement, PailWorld } from '../app/controls/pailWorld.ts';
import type { Profiler } from '../gpu/profiler.ts';
import type { Body, Shape } from '../render/BodyPool.ts';
import { Probes } from '../sim/Probes.ts';
import type { World } from '../sim/World.ts';
import { CARRY, throwLimitOf } from './Carry.ts';
import { Engine } from './Engine.ts';
import type { Crater, PhysicsEvents } from './Events.ts';
import { GROUPS } from './groups.ts';
import { sphereShape, type BodyShape } from './hull.ts';
import { quaternionOf } from './math.ts';
import { PAIL_CENTRE, PAIL_GYRATION, PAIL_HULL, pailLow, pailMatrix } from './PailBody.ts';
import { MATERIALS, type BodyKind, type Rigid } from './Rigid.ts';
import type { SandBallState, SandBalls, SandHandful } from './SandBalls.ts';
import RAPIER from '@dimforge/rapier3d-compat';

export type { BodyKind } from './Rigid.ts';
export type { Impact, PhysicsEvents, WaterEntry } from './Events.ts';

/** Six directions around a crater, see throwOut. */
const RING = Array.from({ length: 6 }, (_, k) => [Math.cos((k * Math.PI) / 3), Math.sin((k * Math.PI) / 3)] as const);

export interface BodyOptions {
  kind: BodyKind;
  /** Points whose convex hull is the body, xyz in the frame of `matrix`. */
  points?: ArrayLike<number>;
  /** Or a sphere around the origin of `matrix`, radius in metres. */
  radius?: number;
  /** World transform. Uniform scale is allowed. */
  matrix: Matrix4;
  /** kg. Otherwise volume times `density`, which defaults to the kind: rock 2650, wood 560, shell 1900, ball 3.6. */
  mass?: number;
  density?: number;
  /** Never moves. */
  fixed?: boolean;
  /**
   * A fixed stone of the scene that god mode takes all the same: at the first grip it comes loose where it stands, and
   * the reset fixes it again where it was put first (Engine.loosen, Engine.fasten). Not for the wood of the campfire.
   */
  loosens?: boolean;
  /** May be picked up, if light enough. Defaults to true for loose bodies. */
  grabbable?: boolean;
  /** Centre of mass in the frame of `matrix`, if it is not the centre of the hull. */
  centre?: Vec3;
  /** Principal moments of inertia divided by mass (m2), about the axes of the frame. Defaults to a solid hull. */
  gyration?: Vec3;
  /** Exact triangles for fixed bodies in the frame of `matrix`, so feet and balls meet the visible surface. */
  surface?: { vertices: ArrayLike<number>; indices: ArrayLike<number> };
  /** The instance in the pool that this body drives. Either an existing one … */
  body?: Body;
  /** … or a shape, from which a new instance is made. */
  shape?: Shape;
}

interface Link {
  rigid: Rigid;
  body: Body | null;
  scale: number;
  /** Where the body was put first. */
  start: { position: Vec3; rotation: [number, number, number, number] };
}

export interface BodyState {
  position: Vec3;
  velocity: Vec3;
  spin: Vec3;
  mass: number;
  radius: number;
  asleep: boolean;
  /** Normal force from the sand in newtons. */
  load: number;
  /** How deep the lowest point is below the undisturbed sand, metres. */
  sink: number;
  /** Share of the volume under water, 0..1. */
  submerged: number;
  /** Largest share that was under water since the body last dried, 0 for a dry one, and seconds since it came out. */
  drenched: number;
  dry: number;
}

const BALL_RADIUS = 0.19;
const BALL_MASS = 0.13;
const MAX_BALLS = 8;

export class Physics implements InteractionWorld, PailWorld {
  readonly probes: Probes;
  readonly events: PhysicsEvents;
  /** Called for every body that appears after start-up, so the view can draw it. */
  onSpawn: ((id: number, body: Body, kind: BodyKind) => void) | null = null;
  /** Milliseconds the last update and encode took on the CPU. */
  cpu = 0;
  /** Balls of sand, once the view has given them a look (src/render/sandball). */
  sandBalls: SandBalls | null = null;
  private readonly links: Link[] = [];
  private readonly balls: number[] = [];
  private ballShape: Shape | null = null;
  /** The bucket set down, once it has been. */
  private pail = -1;
  /**
   * Its print in the body pool, made with the world: a shape added later uploads the whole pool again, in the
   * frame that sets the bucket down.
   */
  private readonly pailShape: Shape;
  private readonly pailFrame = new Matrix4();
  private readonly hulls = new Map<ArrayLike<number>, { scale: number; shape: BodyShape }[]>();
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
  private visitorDt = 1 / 60;

  /**
   * God mode (the setting 'god'): the hands lift, carry and throw every loose body, however heavy, each with its own weight, see Carry.godFeel.
   * Turned off while they hold one that is now too heavy even to drag, they let it go.
   */
  get god(): boolean { return this.engine.carry.god; }
  set god(on: boolean) {
    const { carry } = this.engine;
    carry.god = on;
    if (!on && carry.body && carry.body.mass > CARRY.dragMass) this.engine.letGo();
  }

  /** Heaviest body the hands take, kg; beyond CARRY.maxMass only to drag it, without god mode. */
  private get limit(): number { return this.god ? Infinity : CARRY.dragMass; }

  /** Fastest throw in m/s for a body of `mass` kg, with the strength of the moment. */
  throwLimit(mass: number): number { return throwLimitOf(mass, this.god); }

  /** kg of a loose body of kind 'rock' with the convex hull of `points`, scaled uniformly. */
  rockMass(points: ArrayLike<number>, scale: number): number { return this.hullOf(points, scale).volume * MATERIALS.rock.density; }

  static async create(device: GPUDevice, world: World): Promise<Physics> {
    return new Physics(device, world, await Engine.create());
  }

  private constructor(readonly device: GPUDevice, readonly simulation: World, readonly engine: Engine) {
    this.events = engine.events;
    this.probes = new Probes(device, () => ({ water: simulation.water.textures, sand: simulation.sand.textures, solids: simulation.solids.texture }));
    this.pailShape = simulation.pool.addShape([], pailLow());
  }

  // --------------------------------------------------------------------------
  // Bodies
  // --------------------------------------------------------------------------
  /** Returns the number of the body. */
  addBody(o: BodyOptions): number {
    const e = o.matrix.elements;
    const scale = Math.hypot(e[0], e[1], e[2]);
    const k = 1 / scale;
    // Matrix4 is column-major, the solver thinks in rows.
    const rows = [e[0] * k, e[4] * k, e[8] * k, e[1] * k, e[5] * k, e[9] * k, e[2] * k, e[6] * k, e[10] * k];
    const q = quaternionOf(rows);
    let shape: BodyShape;
    if (o.radius !== undefined) shape = sphereShape(o.radius * scale, o.kind === 'ball');
    else if (o.points) shape = this.hullOf(o.points, scale);
    else throw new Error('physics: a body needs points or a radius');
    if (o.centre || o.gyration) shape = reweigh(shape, o, scale);
    const c = shape.com;
    const position = {
      x: e[12] + rows[0] * c.x + rows[1] * c.y + rows[2] * c.z,
      y: e[13] + rows[3] * c.x + rows[4] * c.y + rows[5] * c.z,
      z: e[14] + rows[6] * c.x + rows[7] * c.y + rows[8] * c.z,
    };
    let surface: { vertices: Float32Array; indices: Uint32Array } | undefined;
    if (o.surface && o.fixed) {
      const v = Float32Array.from(o.surface.vertices, (x) => x * scale);
      for (let i = 0; i < v.length; i += 3) { v[i] -= c.x; v[i + 1] -= c.y; v[i + 2] -= c.z; }
      surface = { vertices: v, indices: Uint32Array.from(o.surface.indices) };
    }
    const rigid = this.engine.add({
      kind: o.kind, shape, position, rotation: { x: q[0], y: q[1], z: q[2], w: q[3] }, fixed: o.fixed, grabbable: o.grabbable, surface, loosens: o.loosens,
      mass: o.mass ?? (o.density !== undefined ? o.density * shape.volume : undefined),
    });
    const body = o.body ?? (o.shape ? this.simulation.pool.addBody(o.shape, o.matrix.clone(), { fixed: o.fixed ?? false }) : null);
    this.links[rigid.id] = { rigid, body, scale, start: { position, rotation: q } };
    return rigid.id;
  }

  private hullOf(points: ArrayLike<number>, scale: number): BodyShape {
    let list = this.hulls.get(points);
    if (!list) this.hulls.set(points, (list = []));
    let known = list.find((h) => Math.abs(h.scale - scale) < 1e-6);
    if (!known) list.push((known = { scale, shape: this.engine.hull(points, scale) }));
    return known.shape;
  }

  /** A fixed capsule from `a` to `b` that is no body: a trunk, a log. Drawn by whoever owns it. */
  addObstacle(a: Vec3, b: Vec3, radius: number): void { this.engine.obstacle(a, b, radius); }

  /** Takes a body out of the world for good; its instance becomes invisible. */
  removeBody(id: number): void {
    const l = this.links[id];
    this.engine.disable(l.rigid);
    if (l.body) { l.body.visible = false; if (l.body.fixed) this.simulation.pool.fixedVersion++; }
  }

  /**
   * Takes a body out of the world for good and gives back what it held: its solver body, its number (the next body
   * added may get it) and its instance in the body pool. Whoever draws the instance lets go of it as well.
   */
  destroyBody(id: number): void {
    const l = this.links[id];
    if (!l || l.rigid.removed) return;
    this.engine.remove(l.rigid);
    if (l.body) this.simulation.pool.remove(l.body);
    l.body = null;
  }

  /** The solver's side of a body, for the helpers in this folder. */
  rigidOf(id: number): Rigid { return this.links[id].rigid; }

  /** The hand closes on a handful of sand; returns its body, or -1. */
  formSandBall(o: SandHandful): number { return this.sandBalls?.form(o) ?? -1; }

  /** In the hands or on its way onto the beach; null for a body that is no handful of sand. */
  sandBallState(id: number): SandBallState | null { return this.sandBalls?.state(id) ?? null; }

  /** The body is a handful of dry sand, which runs out of the hand (see SandBalls). */
  isHandful(id: number): boolean { return this.sandBalls?.isHandful(id) ?? false; }

  /** The hand keeps pressing on dry sand: the handful takes more. False when it is full (see SandBalls.fill). */
  fillHandful(id: number, dt: number): boolean { return this.sandBalls?.fill(id, dt) ?? false; }

  /** Opens or closes the hand that holds a handful of dry sand. */
  openHandful(id: number, open: boolean): void { this.sandBalls?.openHand(id, open); }

  /** Radius of the class of a handful of damp sand, m. */
  sandBallRadius(id: number): number { return this.sandBalls?.radiusOf(id) ?? 0; }

  /** A handful of damp sand in the hands changes its class; returns its new body, or -1 (see SandBalls.resize). */
  resizeSandBall(id: number, size: number, from: { x: number; z: number } | null): number { return this.sandBalls?.resize(id, size, from) ?? -1; }

  /** Draws a handful in the hands at another radius while it grows. */
  showSandBall(id: number, radius: number): void { this.sandBalls?.show(id, radius); }

  /** Lays a handful down at a point: damp sand is pressed onto the beach, dry sand poured out (see SandBalls.place). */
  placeSandBall(id: number, point: Vec3, normal: Vec3, onSand: boolean): boolean { return this.sandBalls?.place(id, point, normal, onSand) ?? false; }

  /** Puts a loose body somewhere else; it starts to move with `velocity`. */
  moveBody(id: number, position: Vec3, velocity?: Vec3): void {
    const l = this.links[id];
    this.engine.place(l.rigid, position, undefined, velocity);
    if (l.body) l.body.visible = true;
    this.write(l, 1);
  }

  /**
   * Puts a body that was made from `points` (addBody) at the transform `matrix`, of the scale it was made with, at
   * rest and dry; a body taken out with removeBody comes back with it.
   */
  placeBody(id: number, matrix: Matrix4): void {
    const l = this.links[id];
    const e = matrix.elements, k = 1 / l.scale, c = l.rigid.shape.com;
    const rows = [e[0] * k, e[4] * k, e[8] * k, e[1] * k, e[5] * k, e[9] * k, e[2] * k, e[6] * k, e[10] * k];
    const position = { x: e[12] + rows[0] * c.x + rows[1] * c.y + rows[2] * c.z, y: e[13] + rows[3] * c.x + rows[4] * c.y + rows[5] * c.z, z: e[14] + rows[6] * c.x + rows[7] * c.y + rows[8] * c.z };
    this.engine.place(l.rigid, position, quaternionOf(rows));
    l.rigid.damp = 0;
    l.rigid.drenched = 0;
    if (l.body) l.body.visible = true;
    this.write(l, 1);
  }

  /** Everything back to where it was put first, balls vanish. */
  reset(): void {
    this.release();
    this.sandBalls?.reset();
    for (const l of this.links) {
      // A stone of the scene that god mode set loose goes back to its place and stands fixed there again.
      if (l.rigid.loosens && !l.rigid.fixed && l.rigid.enabled) { this.fasten(l); continue; }
      if (l.rigid.fixed || l.rigid.kind === 'sand') continue;
      if (this.balls.includes(l.rigid.id) || l.rigid.kind === 'pail') { this.removeBody(l.rigid.id); continue; }
      // Taken out of the world (removeBody) stays out.
      if (!l.rigid.enabled) continue;
      this.engine.place(l.rigid, l.start.position, l.start.rotation);
      l.rigid.damp = 0;
      this.write(l, 1);
    }
  }

  /**
   * God mode takes a fixed stone of the scene: it comes loose where it stands. The sand it stood in is cut down to its
   * underside without a rim (SandNext.settle), so that lifting it leaves its print, into which the water runs; the
   * maps of the fixed bodies and of the solids are drawn again without it.
   */
  private loosen(l: Link): boolean {
    if (!this.engine.loosen(l.rigid)) return false;
    if (l.body) { l.body.fixed = false; this.simulation.pool.fixedVersion++; }
    this.simulation.sand.settle();
    this.write(l, 1);
    return true;
  }

  /** Back to where it was put first and fixed there again, see loosen. */
  private fasten(l: Link): void {
    const { rigid } = l;
    this.engine.place(rigid, l.start.position, l.start.rotation);
    this.engine.fasten(rigid);
    rigid.damp = 0;
    rigid.drenched = 0;
    this.write(l, 1);
    if (l.body) { l.body.fixed = true; l.body.rests = true; this.simulation.pool.fixedVersion++; }
    // Its place may hold sand that ran into the print it left: it is cut away again, as when the scene was made.
    this.simulation.sand.settle();
  }

  /**
   * A heavy impact throws sand out of its crater (PhysicsEvents.craters): it is taken out of the ground in a ring
   * around the print, more in front of the body than behind it, and flies on as sand in the air (SandFlight), which
   * lays it down where it comes down. Nothing is made or lost: the crater gets wider than the stone and the sand lies
   * in front of it, as after a boulder hit a beach.
   */
  private throwOut(c: Crater): void {
    const flight = this.sandBalls?.flight;
    if (!flight) return;
    const { sand } = this.simulation;
    const flat = Math.hypot(c.vx, c.vz);
    const fx = flat > 0.05 ? c.vx / flat : 0, fz = flat > 0.05 ? c.vz / flat : 0;
    const ring = 1.15 * c.radius;
    const weights = RING.map(([dx, dz]) => 1 + 0.6 * (dx * fx + dz * fz));
    const total = weights.reduce((a, w) => a + w, 0);
    RING.forEach(([dx, dz], k) => sand.mound({ x: c.x + dx * ring, z: c.z + dz * ring, radius: 0.55 * c.radius, volume: (-c.volume * weights[k]) / total, seed: 1.7 * k }));
    const x = c.x + fx * ring, z = c.z + fz * ring;
    flight.launch({ position: { x, y: this.sample(x, z).sand + 0.1, z }, velocity: { x: c.vx, y: c.vy, z: c.vz }, volume: c.volume, moisture: c.moisture, radius: c.radius, body: c.body, release: 0.12 });
  }

  bodyState(id: number): BodyState {
    const b = this.links[id].rigid;
    const [x, y, z] = b.p;
    return {
      position: { x, y, z }, velocity: { x: b.v[0], y: b.v[1], z: b.v[2] }, spin: { x: b.w[0], y: b.w[1], z: b.w[2] },
      mass: b.mass, radius: b.shape.meanRadius, asleep: b.asleep, load: b.load,
      sink: b.patch.known ? b.patch.free(x, z) - y - b.lowest() : 0, submerged: b.submerged / b.shape.volume, drenched: b.drenched, dry: b.dry,
    };
  }

  get bodyCount(): number { return this.engine.count; }
  /** Bodies that were simulated in the last step. */
  get activeCount(): number { return this.engine.awake; }

  // --------------------------------------------------------------------------
  // Frame
  // --------------------------------------------------------------------------
  /** Before the simulation step. Fills `events` anew and writes the transforms of all moving bodies. */
  update(dt: number): void {
    const t = performance.now();
    this.visitorDt = dt;
    const { engine } = this;
    engine.lookup.seaLevel = this.simulation.water.seaLevel;
    engine.receive(this.probes);
    engine.update(dt);
    for (const c of this.events.craters) this.throwOut(c);
    const a = engine.blend;
    for (const l of this.links) {
      if (!l.body || l.rigid.fixed || !l.rigid.enabled) continue;
      this.write(l, a);
      l.body.rests = l.rigid.settled;
      const { cut, damp } = l.rigid, wet = l.body.wet;
      wet[0] = cut[0]; wet[1] = cut[1]; wet[2] = cut[2]; wet[3] = cut[3]; wet[4] = damp;
    }
    this.sandBalls?.update(dt);
    this.cpu = performance.now() - t;
  }

  /** After the simulation step, into the same encoder. Call the returned function after the submit. */
  encode(encoder: GPUCommandEncoder, profiler?: Profiler): (() => void) | null {
    const t = performance.now();
    this.engine.ask(this.probes);
    const done = this.probes.encode(encoder, this.engine.time, profiler);
    this.cpu += performance.now() - t;
    return done;
  }

  /**
   * Lets loose bodies find their rest before the first picture: runs physics and
   * simulation together and waits for every answer. Needs about 2 ms per step.
   */
  async settle(seconds = 1.2, dt = 1 / 60): Promise<void> {
    for (let t = 0; t < seconds; t += dt) {
      this.update(dt);
      const encoder = this.device.createCommandEncoder({ label: 'settle' });
      this.simulation.step(encoder, dt);
      const done = this.encode(encoder);
      this.device.queue.submit([encoder.finish()]);
      done?.();
      await this.probes.settled(1);
    }
    this.events.clear();
  }

  /** Transform between the last two steps into the pool. */
  private write(l: Link, a: number): void {
    const b = l.rigid;
    if (!l.body) return;
    const { p, q, p0, q0 } = b;
    const x = p0[0] + (p[0] - p0[0]) * a, y = p0[1] + (p[1] - p0[1]) * a, z = p0[2] + (p[2] - p0[2]) * a;
    const s = q0[0] * q[0] + q0[1] * q[1] + q0[2] * q[2] + q0[3] * q[3] < 0 ? -1 : 1;
    let qx = q0[0] * (1 - a) + s * q[0] * a, qy = q0[1] * (1 - a) + s * q[1] * a, qz = q0[2] * (1 - a) + s * q[2] * a, qw = q0[3] * (1 - a) + s * q[3] * a;
    const n = 1 / Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
    qx *= n; qy *= n; qz *= n; qw *= n;
    const m00 = 1 - 2 * (qy * qy + qz * qz), m01 = 2 * (qx * qy - qz * qw), m02 = 2 * (qx * qz + qy * qw);
    const m10 = 2 * (qx * qy + qz * qw), m11 = 1 - 2 * (qx * qx + qz * qz), m12 = 2 * (qy * qz - qx * qw);
    const m20 = 2 * (qx * qz - qy * qw), m21 = 2 * (qy * qz + qx * qw), m22 = 1 - 2 * (qx * qx + qy * qy);
    const c = b.shape.com, k = l.scale, e = l.body.matrix.elements;
    e[0] = m00 * k; e[1] = m10 * k; e[2] = m20 * k; e[3] = 0;
    e[4] = m01 * k; e[5] = m11 * k; e[6] = m21 * k; e[7] = 0;
    e[8] = m02 * k; e[9] = m12 * k; e[10] = m22 * k; e[11] = 0;
    e[12] = x - m00 * c.x - m01 * c.y - m02 * c.z;
    e[13] = y - m10 * c.x - m11 * c.y - m12 * c.z;
    e[14] = z - m20 * c.x - m21 * c.y - m22 * c.z;
    e[15] = 1;
  }

  // --------------------------------------------------------------------------
  // InteractionWorld
  // --------------------------------------------------------------------------
  pickBody(origin: Vec3, direction: Vec3, maxDistance: number): BodyHit | null {
    const { world } = this.engine;
    this.ray.origin = origin;
    this.ray.dir = direction;
    const flat = Math.hypot(direction.x, direction.z);
    if (flat > 1e-3 && !this.engine.carry.body) { const r = this.engine.carry.right; r.x = -direction.z / flat; r.z = direction.x / flat; }
    const held = this.engine.carry.body?.body;
    const hit = world.castRay(this.ray, maxDistance, true, undefined, GROUPS.pick, undefined, held);
    const direct = hit ? this.hitOf(hit.collider.handle, origin, direction, hit.timeOfImpact) : null;
    if (direct?.grabbable) return direct;
    // Pebbles are hard to hit: a pointer is as thick as a fingertip.
    const r = 0.006 + 0.005 * Math.min(maxDistance, direct?.distance ?? maxDistance);
    const near = world.castShape(origin, NO_TURN, direction, new RAPIER.Ball(Math.min(r, 0.05)), 0, direct?.distance ?? maxDistance, false, undefined, GROUPS.pick, undefined, held);
    if (near && near.collider.handle !== hit?.collider.handle) {
      const soft = this.hitOf(near.collider.handle, origin, direction, near.time_of_impact);
      if (soft?.grabbable) { soft.point = { x: near.witness1.x, y: near.witness1.y, z: near.witness1.z }; return soft; }
    }
    return direct;
  }

  /** The first body along a thin ray, without the allowance pickBody makes for a fingertip; for things that fly. */
  castBody(origin: Vec3, direction: Vec3, maxDistance: number, ignore = -1): BodyHit | null {
    this.ray.origin = origin;
    this.ray.dir = direction;
    // Never the carried body, nor `ignore`: a body just let go of is still where it was until the next step.
    const carried = this.engine.carry.body?.body;
    const left = ignore >= 0 ? this.links[ignore]?.rigid : undefined;
    const gone = left && !left.removed ? left.body : undefined;
    const both = carried && gone && carried !== gone ? (c: { parent(): unknown }) => c.parent() !== gone : undefined;
    const hit = this.engine.world.castRay(this.ray, maxDistance, true, undefined, GROUPS.pick, undefined, carried ?? gone, both);
    return hit ? this.hitOf(hit.collider.handle, origin, direction, hit.timeOfImpact) : null;
  }

  private hitOf(handle: number, o: Vec3, d: Vec3, t: number): BodyHit | null {
    const b = this.engine.bodyOf(handle);
    if (!b) return null;
    return {
      // A fixed stone of the scene weighs what it weighs to god mode, which takes it (see loosen).
      body: b.id, point: { x: o.x + d.x * t, y: o.y + d.y * t, z: o.z + d.z * t }, distance: t, mass: b.fixed && !this.takes(b) ? Infinity : b.mass, radius: b.shape.meanRadius,
      // Up to maxMass it is lifted and carried, beyond it only dragged or rolled.
      grabbable: this.takes(b) || (!b.fixed && b.grabbable && b.mass <= this.limit),
    };
  }

  pickGround(origin: Vec3, direction: Vec3, maxDistance: number): GroundHit | null {
    return this.engine.lookup.ground(origin, direction, maxDistance, this.engine.time);
  }

  sample(x: number, z: number): GroundSample { return this.engine.lookup.sample(x, z, this.engine.time); }

  grab(body: number, point: Vec3): boolean {
    const l = this.links[body];
    if (!l || l.rigid.removed) return false;
    if (this.takes(l.rigid) && !this.loosen(l)) return false;
    return this.engine.grab(l.rigid, point, this.limit);
  }

  /** A fixed stone of the scene that god mode takes, setting it loose (see loosen). */
  private takes(b: Rigid): boolean { return this.god && b.fixed && b.loosens && b.enabled; }

  hold(target: Vec3, yaw: number, pitch: number, press = 0): void { this.engine.carry.aim(target, yaw, pitch, press); }

  release(velocity?: Vec3): void {
    const b = this.engine.carry.body;
    if (!b) return;
    // A body that was only dragged keeps what it has; nobody throws it.
    if (b.mass > CARRY.maxMass && !this.god) { this.engine.letGo(); return; }
    const most = this.throwLimit(b.mass);
    const v = velocity ?? { x: b.v[0], y: b.v[1], z: b.v[2] };
    const speed = Math.hypot(v.x, v.y, v.z);
    const k = speed > most ? most / speed : 1;
    if (!Number.isFinite(k * speed)) { this.engine.letGo(); return; }
    // Without a throw the body just keeps what it had.
    this.engine.letGo(velocity || k < 1 ? { x: v.x * k, y: v.y * k, z: v.z * k } : undefined);
  }

  get held(): number | null { return this.engine.carry.body?.id ?? null; }
  /** 0..1: how hard the hands pull at what they hold without it following, see Carry.strain. */
  get strain(): number { return this.engine.carry.body ? this.engine.carry.strain : 0; }

  /** Adds a beach ball, or throws the oldest one again when there are enough. */
  spawnBall(position: Vec3, velocity: Vec3): number {
    const pace = Math.min(1, throwLimitOf(BALL_MASS, false) / Math.max(Math.hypot(velocity.x, velocity.y, velocity.z), 1e-6));
    const v = { x: velocity.x * pace, y: velocity.y * pace, z: velocity.z * pace };
    if (this.balls.length >= MAX_BALLS) {
      const id = this.balls.shift()!;
      this.balls.push(id);
      this.moveBody(id, position, v);
      return id;
    }
    const { pool } = this.simulation;
    this.ballShape ??= pool.addShape(
      [mergeVertices(new SphereGeometry(BALL_RADIUS, 64, 40)), mergeVertices(new SphereGeometry(BALL_RADIUS, 28, 18))],
      mergeVertices(new IcosahedronGeometry(BALL_RADIUS, 3).deleteAttribute('normal').deleteAttribute('uv')),
    );
    const id = this.addBody({ kind: 'ball', radius: BALL_RADIUS, mass: BALL_MASS, matrix: new Matrix4().setPosition(position.x, position.y, position.z), shape: this.ballShape });
    this.balls.push(id);
    const l = this.links[id];
    l.rigid.v.set([v.x, v.y, v.z]);
    l.rigid.w.set([v.z * 1.5, 0, -v.x * 1.5]);
    this.onSpawn?.(id, l.body!, 'ball');
    return id;
  }

  /** The bucket set down, see PailBody.ts. Reuses its one body; returns its number. */
  placePail(p: PailPlacement): number {
    const matrix = pailMatrix(p.bottom, p.axis, p.side, this.pailFrame);
    if (this.pail < 0) {
      this.pail = this.addBody({ kind: 'pail', points: PAIL_HULL, matrix, mass: p.mass, grabbable: false, centre: PAIL_CENTRE, gyration: PAIL_GYRATION, shape: this.pailShape });
      // src/render/Pail.ts draws the pail and its shadow; this instance leaves the print and moves the water.
      this.links[this.pail].body!.castShadow = false;
    }
    const l = this.links[this.pail];
    const e = matrix.elements, c = l.rigid.shape.com;
    const position = {
      x: e[12] + e[0] * c.x + e[4] * c.y + e[8] * c.z,
      y: e[13] + e[1] * c.x + e[5] * c.y + e[9] * c.z,
      z: e[14] + e[2] * c.x + e[6] * c.y + e[10] * c.z,
    };
    this.engine.place(l.rigid, position, quaternionOf([e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]]), p.velocity);
    this.engine.weigh(l.rigid, p.mass);
    // The hands that set it down knock it on the ground themselves (Bucket.stood): its first touch is not heard twice.
    l.rigid.sounded[0] = l.rigid.sounded[1] = this.engine.time + 0.25;
    l.body!.visible = true;
    this.write(l, 1);
    return this.pail;
  }

  /** Where the bucket's body is, as drawn this frame; false when it has left the world. */
  pailPose(id: number, out: PailBodyPose): boolean {
    const l = this.links[id];
    if (!l || l.rigid.kind !== 'pail' || !l.rigid.enabled || !l.body) return false;
    const e = l.body.matrix.elements, v = l.rigid.v;
    const { bottom, axis, side, velocity } = out;
    bottom.x = e[12]; bottom.y = e[13]; bottom.z = e[14];
    axis.x = e[4]; axis.y = e[5]; axis.z = e[6];
    side.x = e[0]; side.y = e[1]; side.z = e[2];
    velocity.x = v[0]; velocity.y = v[1]; velocity.z = v[2];
    return true;
  }

  weighPail(id: number, mass: number): void {
    const l = this.links[id];
    if (l && l.rigid.kind === 'pail' && l.rigid.enabled) this.engine.weigh(l.rigid, mass);
  }

  liftPail(id: number): void {
    if (this.links[id]?.rigid.kind === 'pail') this.removeBody(id);
  }

  /** Use another look for beach balls; call before the first one is spawned. Radius 0.19 m. */
  setBallShape(shape: Shape): void { this.ballShape = shape; }

  /** `from` is the point between the feet. Vertical movement is blocked by rocks only, not by sand. */
  moveVisitor(from: Vec3, displacement: Vec3, radius: number, height: number): Vec3 {
    return this.engine.visitor.move(from, displacement, radius, height, this.visitorDt);
  }

  /** True when the last moveVisitor ended on top of a rock. */
  get onRock(): boolean { return this.engine.visitor.onRock; }

  destroy(): void {
    this.probes.destroy();
    this.engine.world.free();
  }
}

/** Moves the centre of mass and replaces the moments of inertia of a hull. */
function reweigh(s: BodyShape, o: BodyOptions, scale: number): BodyShape {
  const c = o.centre ? { x: o.centre.x * scale, y: o.centre.y * scale, z: o.centre.z * scale } : s.com;
  const d = [s.com.x - c.x, s.com.y - c.y, s.com.z - c.z];
  const vertices = s.vertices.map((v, i) => v + d[i % 3]);
  const position = s.contact.position.map((v, i) => v + d[i % 3]);
  let inertia = s.inertia;
  if (o.gyration) {
    const k = s.volume * scale * scale;
    inertia = new Float64Array([o.gyration.x * k, o.gyration.y * k, o.gyration.z * k, 0, 0, 0]);
  } else {
    // Parallel axes.
    const [x, y, z] = d, m = s.volume;
    inertia = s.inertia.map((v, i) => v + m * [y * y + z * z, x * x + z * z, x * x + y * y, -x * y, -x * z, -y * z][i]);
  }
  let radius = 0;
  for (let i = 0; i < vertices.length; i += 3) radius = Math.max(radius, Math.hypot(vertices[i], vertices[i + 1], vertices[i + 2]));
  return { ...s, vertices, inertia, com: c, radius, contact: { ...s.contact, position } };
}

const NO_TURN = { x: 0, y: 0, z: 0, w: 1 };
