/**
 * The rigid body world. Rapier solves stone against stone and finds contacts;
 * gravity, sand, water, the carrying arm and the visitor's push are integrated
 * here, because sand and water only exist as samples from the GPU.
 *
 * Free of WebGPU and three.js, so it also runs headless (lab/physics/headless.ts).
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { DOMAIN, GRAVITY, type Vec3 } from '../app/contracts.ts';
import { Carry } from './Carry.ts';
import { PhysicsEvents } from './Events.ts';
import { GroundMap, PATCH, QUERY_STRIDE, RING, type ProbeAnswers, type ProbePort } from './Ground.ts';
import { GROUPS, LIGHT_MASS } from './groups.ts';
import { hullShape, massOf, thin, type BodyShape } from './hull.ts';
import { Lookup } from './Lookup.ts';
import { clamp, mix, principalAxes, quaternionOf, spin, spinBetween } from './math.ts';
import { Rigid, type BodyKind } from './Rigid.ts';
import { rollingOf, solveSand } from './sandContact.ts';
import { Visitor } from './Visitor.ts';
import { wetting } from './wetting.ts';
import { AIR_DRAG, feelAir, feelWater, WATER_DENSITY } from './waterForces.ts';

/** Length of one solver step in seconds. */
export const STEP = 1 / 120;
const MAX_STEPS = 8;
/** Below this speed (m/s, also of the skin when turning) a body counts as calm. */
const CALM_SPEED = 0.004;
const CALM_TIME = 0.4;
/** Bodies further out than this are drawn back, and never get beyond the hard limit. */
const SOFT_EDGE = DOMAIN / 2 - 5;
const HARD_EDGE = DOMAIN / 2 - 0.6;
/** Wind at the height of a ball compared with ten metres above it. */
const NEAR_GROUND = 0.55;
/** Radius in metres up to which a thrown stone tumbles at 0.5 rad/s per m/s; bigger ones turn as slowly at their rim. */
const TUMBLE_RADIUS = 0.12;

export interface RigidDesc {
  kind: BodyKind;
  shape: BodyShape;
  /** Centre of mass and attitude in the world. */
  position: Vec3;
  rotation?: { x: number; y: number; z: number; w: number };
  mass?: number;
  fixed?: boolean;
  grabbable?: boolean;
  /** Exact surface of a fixed body relative to its centre, instead of the convex hull. */
  surface?: { vertices: Float32Array; indices: Uint32Array };
  /** A fixed body that god mode may set loose, see Engine.loosen. */
  loosens?: boolean;
}

const X = 0, Y = 1, Z = 2;

export class Engine {
  readonly bodies: Rigid[] = [];
  readonly events = new PhysicsEvents();
  readonly carry = new Carry();
  readonly map = new GroundMap();
  readonly lookup = new Lookup(this.map);
  readonly world: RAPIER.World;
  readonly visitor: Visitor;
  /** Wind at ten metres in m/s, pointing where it blows to. Near the ground it is weaker and comes in gusts. */
  readonly wind = { x: 0, z: 0 };
  private readonly air = { x: 0, z: 0 };
  /** Seconds of simulated time, the same clock the probes are stamped with. */
  time = 0;
  /** Smoothed age of answers when they arrive, seconds. */
  latency = 0.04;
  /** Bodies that were simulated in the last step. */
  awake = 0;
  private spare = 0;
  private frame = 1 / 60;
  private readonly queue = new RAPIER.EventQueue(true);
  private readonly owners = new Map<number, Rigid>();
  /** Numbers of bodies taken out for good (remove), for the next ones. */
  private readonly unused: number[] = [];
  /** Colliders that belong to no body: trunks and the like (obstacle). */
  private readonly obstacles = new Set<number>();
  private readonly t3 = { x: 0, y: 0, z: 0 };
  private readonly t4 = { x: 0, y: 0, z: 0, w: 1 };
  private readonly out3 = { x: 0, y: 0, z: 0 };
  private readonly force = new Float64Array(3);
  private readonly torque = new Float64Array(3);
  private readonly turnRate = new Float64Array(3);
  /** Velocities handed to Rapier in the current step, six numbers per body. */
  private given = new Float64Array(64 * 6);
  /** Velocities of the current body before the step. */
  private readonly start = new Float64Array(6);
  private readonly order: Rigid[] = [];
  private readonly heights = new Float64Array(64);
  private readonly picked = new Int32Array(PATCH);

  static async create(): Promise<Engine> {
    await RAPIER.init();
    return new Engine();
  }

  private constructor() {
    this.world = new RAPIER.World({ x: 0, y: 0, z: 0 });
    this.world.timestep = STEP;
    // Typical size of things in metres; scales Rapier's tolerances.
    this.world.lengthUnit = 0.25;
    this.visitor = new Visitor(RAPIER, this.world, (c) => this.owners.get(c.handle));
  }

  /** Convex hull of arbitrary points, scaled, thinned to what the solver can afford. */
  hull(points: ArrayLike<number>, scale = 1): BodyShape {
    const scaled = Float32Array.from(points as ArrayLike<number>, (v) => v * scale);
    const full = this.convex(scaled);
    const few = thin(full.vertices);
    if (few.length === full.vertices.length) return hullShape(full.vertices, full.indices);
    const lean = this.convex(few);
    const a = Math.abs(massOf(full.vertices, full.indices).volume), b = Math.abs(massOf(lean.vertices, lean.indices).volume);
    // Half the lost volume is given back by growing the hull, so corners do not stick out of the visible stone.
    return hullShape(lean.vertices, lean.indices, 0.5 + 0.5 * Math.cbrt(a / b));
  }

  private convex(points: Float32Array): { vertices: Float32Array; indices: Uint32Array } {
    const desc = RAPIER.ColliderDesc.convexHull(points);
    if (!desc) throw new Error('physics: these points have no convex hull');
    const c = this.world.createCollider(desc);
    const vertices = c.vertices().slice(), indices = c.indices()!.slice();
    this.world.removeCollider(c, false);
    return { vertices, indices };
  }

  add(d: RigidDesc): Rigid {
    const fixed = d.fixed ?? false;
    const density = { rock: 2650, ball: 3.6, wood: 560, shell: 1900, sand: 1700, pail: 950 }[d.kind];
    const mass = d.mass ?? d.shape.volume * density;
    // The number of a body taken out for good (remove) is given to the next one.
    const b = new Rigid(this.unused.pop() ?? this.bodies.length, d.kind, d.shape, mass, fixed, d.grabbable ?? !fixed);
    const r = d.rotation ?? { x: 0, y: 0, z: 0, w: 1 };
    b.p.set([d.position.x, d.position.y, d.position.z]);
    b.q.set([r.x, r.y, r.z, r.w]);
    b.turn();
    b.p0.set(b.p); b.q0.set(b.q);
    this.remember(b);
    b.surface = fixed ? d.surface : undefined;
    b.loosens = fixed && (d.loosens ?? false);
    this.build(b);
    // Answers to questions asked for an earlier body of this number are not about this one.
    b.placed = this.time;
    this.bodies[b.id] = b;
    if (this.given.length < this.bodies.length * 6) { const g = new Float64Array(this.given.length * 2); g.set(this.given); this.given = g; }
    if (!fixed && this.map.known) b.patch.guess(this.map, b.p[X], b.p[Z], b.shape.radius + 0.06, this.time);
    return b;
  }

  /** The solver's body and collider of `b` as it is now: fixed with its exact surface, or loose with its convex hull. */
  private build(b: Rigid): void {
    const R = RAPIER;
    const { shape: s, mass, fixed } = b;
    const body = fixed ? R.RigidBodyDesc.fixed() : R.RigidBodyDesc.dynamic().setCanSleep(false).setCcdEnabled(true);
    body.setTranslation(b.p[X], b.p[Y], b.p[Z]).setRotation({ x: b.q[0], y: b.q[1], z: b.q[2], w: b.q[3] });
    if (!fixed) {
      const { moments, axes } = principalAxes(s.inertia);
      const k = mass / s.volume;
      const q = quaternionOf(axes);
      body.setAdditionalMassProperties(mass, { x: 0, y: 0, z: 0 }, { x: moments[0] * k, y: moments[1] * k, z: moments[2] * k }, { x: q[0], y: q[1], z: q[2], w: q[3] });
    }
    b.body = this.world.createRigidBody(body);
    let shape: RAPIER.ColliderDesc | null;
    if (s.sphere) shape = R.ColliderDesc.ball(s.radius);
    else if (fixed && b.surface) shape = R.ColliderDesc.trimesh(b.surface.vertices, b.surface.indices, R.TriMeshFlags.FIX_INTERNAL_EDGES);
    else shape = R.ColliderDesc.convexMesh(s.vertices, s.indices) ?? R.ColliderDesc.convexHull(s.vertices);
    if (!shape) throw new Error('physics: degenerate shape');
    shape.setDensity(0).setFriction(b.material.onRock).setRestitution(b.material.bounce);
    if (b.kind === 'ball') shape.setRestitutionCombineRule(R.CoefficientCombineRule.Max);
    if (!fixed) shape.setActiveEvents(R.ActiveEvents.COLLISION_EVENTS);
    shape.setCollisionGroups(this.groupOf(b));
    b.collider = this.world.createCollider(shape, b.body);
    this.owners.set(b.collider.handle, b);
  }

  /** Takes the solver's body of `b` out, to build it anew. */
  private unbuild(b: Rigid): void {
    if (this.carry.body === b) this.carry.release();
    this.owners.delete(b.collider.handle);
    this.world.removeRigidBody(b.body);
  }

  /**
   * God mode takes a fixed stone of the scene (Rigid.loosens): from now on it is a loose body where it stands, at rest,
   * with its convex hull, like any stone the hands can take. False for a body that cannot be set loose.
   */
  loosen(b: Rigid): boolean {
    if (!b.fixed || !b.loosens || !b.enabled) return false;
    this.unbuild(b);
    b.fixed = false;
    b.grabbable = true;
    b.v.fill(0); b.w.fill(0);
    b.p0.set(b.p); b.q0.set(b.q);
    b.forget();
    b.airborne = 0;
    b.patch.time = -1;
    this.build(b);
    if (this.map.known) b.patch.guess(this.map, b.p[X], b.p[Z], b.shape.radius + 0.06, this.time);
    this.wake(b, 'loosened');
    return true;
  }

  /** A stone that god mode set loose becomes fixed again where it is now, with its exact surface (the reset of the beach). */
  fasten(b: Rigid): void {
    if (b.fixed || !b.surface) return;
    this.unbuild(b);
    b.fixed = true;
    b.grabbable = false;
    b.v.fill(0); b.w.fill(0);
    b.p0.set(b.p); b.q0.set(b.q);
    b.forget();
    b.asleep = false;
    this.build(b);
  }

  bodyOf(collider: number): Rigid | undefined { return this.owners.get(collider); }

  /**
   * A fixed capsule from `a` to `b` that is nobody's body, such as a trunk: it stops the visitor, balls and stones,
   * which make no sound on it and may fall asleep against it.
   */
  obstacle(a: Vec3, b: Vec3, radius: number): void {
    const R = RAPIER;
    const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
    const length = Math.hypot(dx, dy, dz);
    if (!(length > 1e-3)) return;
    // The rotation that turns +Y, the capsule's axis, onto a -> b.
    const ux = dx / length, uy = dy / length, uz = dz / length;
    const w = 1 + uy;
    const n = Math.hypot(uz, ux, w);
    const rotation = w > 1e-6 ? { x: uz / n, y: 0, z: -ux / n, w: w / n } : { x: 1, y: 0, z: 0, w: 0 };
    const body = this.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(a.x + dx / 2, a.y + dy / 2, a.z + dz / 2).setRotation(rotation));
    const c = this.world.createCollider(R.ColliderDesc.capsule(length / 2, radius).setCollisionGroups(GROUPS.fixed).setFriction(0.6).setRestitution(0.2), body);
    this.obstacles.add(c.handle);
  }

  /** A bucket is pushed aside by the visitor's foot however much water it holds, see GROUPS.pail. */
  private groupOf(b: Rigid): number {
    if (b.fixed) return GROUPS.fixed;
    if (b.kind === 'pail') return GROUPS.pail;
    return b.mass < LIGHT_MASS || b.kind === 'sand' ? GROUPS.light : GROUPS.heavy;
  }

  /** The load of a body changed (the water in a bucket): new mass, inertia in proportion. */
  weigh(b: Rigid, mass: number): void {
    if (b.fixed || !(mass > 0) || Math.abs(mass - b.mass) < 1e-6 * b.mass) return;
    b.weigh(mass);
    const { moments, axes } = principalAxes(b.shape.inertia);
    const k = mass / b.shape.volume;
    const q = quaternionOf(axes);
    b.body.setAdditionalMassProperties(mass, { x: 0, y: 0, z: 0 }, { x: moments[0] * k, y: moments[1] * k, z: moments[2] * k }, { x: q[0], y: q[1], z: q[2], w: q[3] }, true);
    this.wake(b, 'load');
  }

  /** Takes a body out of the world; its number stays reserved. */
  disable(b: Rigid): void {
    if (b.removed) return;
    if (this.carry.body === b) this.carry.release();
    b.enabled = false;
    b.body.setEnabled(false);
  }

  /**
   * Takes a body out of the world for good: its solver body and collider are freed, and its number goes to the next
   * body that is added. Whoever still holds the number must let go of it.
   */
  remove(b: Rigid): void {
    if (b.removed) return;
    this.unbuild(b);
    b.enabled = false;
    b.removed = true;
    this.unused.push(b.id);
  }

  /** Bodies in the solver, without those taken out for good. */
  get count(): number { return this.bodies.length - this.unused.length; }

  /** Puts a body somewhere else, at rest unless velocities are given. */
  place(b: Rigid, position: Vec3, rotation?: ArrayLike<number>, velocity?: Vec3): void {
    if (b.removed) return;
    b.enabled = true;
    b.body.setEnabled(true);
    b.p.set([position.x, position.y, position.z]);
    if (rotation) b.q.set([rotation[0], rotation[1], rotation[2], rotation[3]]);
    b.turn();
    b.p0.set(b.p); b.q0.set(b.q);
    b.v.set(velocity ? [velocity.x, velocity.y, velocity.z] : [0, 0, 0]);
    b.w.fill(0);
    b.forget();
    b.submerged = 0;
    b.airborne = 1;
    b.dry = 1;
    b.soaked = 0;
    b.patch.time = -1;
    b.placed = this.time;
    if (this.map.known) b.patch.guess(this.map, b.p[X], b.p[Z], b.shape.radius + 0.06, this.time);
    this.sync(b);
    this.wake(b);
  }

  private sync(b: Rigid): void {
    b.body.setTranslation({ x: b.p[X], y: b.p[Y], z: b.p[Z] }, false);
    b.body.setRotation({ x: b.q[0], y: b.q[1], z: b.q[2], w: b.q[3] }, false);
    b.body.setLinvel({ x: b.v[X], y: b.v[Y], z: b.v[Z] }, false);
    b.body.setAngvel({ x: b.w[X], y: b.w[Y], z: b.w[Z] }, false);
  }

  private remember(b: Rigid): void { b.home.set(b.p, 0); b.home.set(b.q, 3); }

  /** `why` ends up in Rigid.woken, which makes restless bodies easy to explain. */
  wake(b: Rigid, why = 'asked'): void {
    if (b.fixed) return;
    if (b.asleep) { b.asleep = false; b.wakes++; b.woken = why; }
    b.calm = 0;
    b.body.wakeUp();
  }

  /**
   * Damp sand sticks where it was set down: the body keeps only its fall, no slide and no roll, so a
   * ball of sand laid onto another one stays on top. Asleep it stays as it is.
   */
  stick(b: Rigid): void {
    if (b.fixed || !b.enabled || b.asleep) return;
    b.v[X] = 0; b.v[Z] = 0; b.v[Y] = Math.min(b.v[Y], 0);
    b.w.fill(0);
    b.body.setLinvel({ x: 0, y: b.v[Y], z: 0 }, false);
    b.body.setAngvel(ZERO, false);
  }

  /** Puts a body to sleep at once, wherever it is, until something hits it. */
  rest(b: Rigid): void {
    if (b.fixed || !b.enabled || this.carry.body === b) return;
    b.calm = CALM_TIME;
    b.restKnown = false;
    b.asleep = true;
    b.v.fill(0); b.w.fill(0);
    b.p0.set(b.p); b.q0.set(b.q);
    b.push.fill(0); b.pushLast.fill(0);
    b.restSince = this.time;
    if (b.forced) { b.body.resetForces(false); b.body.resetTorques(false); b.forced = false; }
    b.body.setLinvel(ZERO, false); b.body.setAngvel(ZERO, false);
    b.body.sleep();
  }

  // --------------------------------------------------------------------------
  // Carrying
  // --------------------------------------------------------------------------
  grab(b: Rigid, point: Vec3, limit: number): boolean {
    if (b.fixed || !b.enabled || !b.grabbable || b.mass > limit) return false;
    if (this.carry.body) this.letGo();
    this.carry.take(b, point);
    b.collider.setCollisionGroups(GROUPS.held);
    b.restKnown = false;
    this.wake(b);
    return true;
  }

  letGo(velocity?: Vec3): Rigid | null {
    const b = this.carry.release();
    if (!b) return null;
    b.thrown = 0.5;
    if (velocity) {
      b.v.set([velocity.x, velocity.y, velocity.z]);
      // Thrown things tumble forwards; a big one no faster at its rim than a stone of a hand's width: the hand turns
      // a boulder over slowly, it does not twirl it like a pebble.
      const s = 0.5 * Math.min(1, TUMBLE_RADIUS / b.shape.meanRadius);
      b.w[X] += velocity.z * s; b.w[Z] -= velocity.x * s;
      b.push.fill(0); b.pushLast.fill(0);
    }
    this.wake(b);
    return b;
  }

  // --------------------------------------------------------------------------
  // Time
  // --------------------------------------------------------------------------
  /** Advances by whole sub-steps; the remainder is bridged by interpolation, see blend. */
  update(dt: number): void {
    this.events.begin(this.time + dt);
    this.frame = mix(this.frame, dt, 0.1);
    this.spare += dt;
    let n = Math.floor(this.spare / STEP + 1e-6);
    if (n > MAX_STEPS) { n = MAX_STEPS; this.spare = n * STEP; }
    this.spare = Math.max(0, this.spare - n * STEP);
    const end = this.time + dt;
    this.carry.beginFrame(dt);
    for (let i = 0; i < n; i++) {
      this.visitor.advance((i + 1) / n);
      this.step(end - (n - 1 - i) * STEP - this.spare, (n - 1 - i) * STEP);
    }
    if (n) this.visitor.endFrame();
    this.time = end;
    if (n) {
      for (const b of this.bodies) {
        if (!b.enabled || b.fixed) continue;
        // Slow changes only: a wall that comes and goes would make waves of its own.
        const lies = b.asleep || (this.carry.body !== b && (b.airborne < 0.05 || b.pairs > 0) && !b.afloat && b.speed < (b.settled ? 0.6 : 0.3));
        b.unsettled = lies === b.settled ? 0 : b.unsettled + dt;
        if (b.unsettled > (lies ? 0.12 : 0.03)) { b.settled = lies; b.unsettled = 0; }
        wetting(b, dt);
        // Sleepers are not stepped; whatever damaged one must not reach the renderer.
        if (b.asleep) { if (!this.sane(b)) this.rescue(b); continue; }
        const part = b.submerged / b.shape.volume;
        if (part > 0.15) this.events.stir(b, dt);
        if (part > b.drenched) { b.drenched = part; b.owed = 0; } else if (b.drenched > 0 && part < 0.02) {
          // A body in the hand drips through the visitor's controls, which know where the hand holds it.
          if (b.dry > 8) b.drenched = 0; else if (b.contacts === 0 && this.carry.body !== b) this.events.drip(b, dt);
        }
      }
    }
  }

  /** How far rendering is between the last two steps, 0..1. */
  get blend(): number { return clamp(this.spare / STEP, 0, 1); }

  private step(now: number, left: number): void {
    this.awake = 0;
    for (const b of this.bodies) {
      if (b.fixed || !b.enabled) continue;
      if (b.asleep) {
        // Rapier wakes bodies that get hit.
        if (b.body.isSleeping()) { if (b.p0[X] !== b.p[X] || b.p0[Y] !== b.p[Y] || b.p0[Z] !== b.p[Z]) { b.p0.set(b.p); b.q0.set(b.q); } continue; }
        this.wake(b, 'hit');
      }
      this.awake++;
      this.integrate(b, now, left);
    }
    this.world.step(this.queue);
    for (const b of this.bodies) if (!b.fixed && b.enabled && !b.asleep) this.absorb(b, now);
    this.queue.drainCollisionEvents((h1, h2, started) => this.collide(h1, h2, started, now));
    for (const b of this.bodies) if (b.calm > CALM_TIME && !b.asleep && b.enabled) this.trySleep(b, now);
  }

  /** All forces except contact with other bodies; leaves the mean velocity of the step with Rapier. */
  private integrate(b: Rigid, now: number, left: number): void {
    const { p, q, v, w, patch, shape, mass } = b;
    const dt = STEP;
    b.p0.set(p); b.q0.set(q);
    const o = b.id * 6, given = this.given;
    this.start.set(v, 0); this.start.set(w, 3);
    if (!patch.known) {
      // Nothing is known about the ground here yet: wait in place.
      v.fill(0); w.fill(0);
      given.fill(0, o, o + 6);
      b.body.setLinvel(ZERO, true); b.body.setAngvel(ZERO, true);
      return;
    }
    // Faster than its own samples: fall back to the coarse map.
    if (Math.hypot(p[X] - patch.cx, p[Z] - patch.cz) > shape.radius + 0.35 && this.map.known) patch.guess(this.map, p[X], p[Z], shape.radius + 0.06, now);

    // Water
    const before = b.submerged;
    feelWater(b, now);
    const part = b.submerged / shape.volume;
    const held = this.carry.body === b;
    if (part > 0.05) {
      if (b.dry > 0.1) {
        const plunge = -v[Y] + 0.3 * Math.hypot(v[X], v[Z]);
        if (v[Y] < -0.2) this.events.enterWater(b, now, plunge);
      }
      b.dry = 0;
      b.soaked += dt;
    } else {
      if (part < 0.02 && b.soaked > 0.25 && b.dry === 0 && v[Y] > 0.3) this.events.leaveWater(b, v[Y]);
      b.dry += dt;
      if (b.dry > 0.1) b.soaked = 0;
    }
    if (b.submerged > before) {
      // Water that has to get out of the way takes part of the momentum.
      const share = WATER_DENSITY * (b.submerged - before);
      const k = share / (mass + 0.5 * WATER_DENSITY * before + share);
      v[X] += (patch.flowX - v[X]) * k; v[Y] += (patch.waterRise - v[Y]) * k; v[Z] += (patch.flowZ - v[Z]) * k;
    }

    const total = mass + b.virtualMass;
    const im = 1 / total;
    const F = this.force, T = this.torque, I = b.inverse;
    const soft = 1 / (1 + b.dragRate * dt), softTurn = 1 / (1 + b.spinRate * dt);
    F[X] = b.lift[X] + b.drag[X] * soft;
    F[Y] = b.lift[Y] + b.drag[Y] * soft - mass * GRAVITY;
    F[Z] = b.lift[Z] + b.drag[Z] * soft;
    T[X] = b.liftTorque[X] + b.dragTorque[X] * softTurn;
    T[Y] = b.liftTorque[Y] + b.dragTorque[Y] * softTurn;
    T[Z] = b.liftTorque[Z] + b.dragTorque[Z] * softTurn;
    if (part > 0) { const s = 1 / (1 + 1.2 * part * dt); w[X] *= s; w[Y] *= s; w[Z] *= s; }

    if (held && !this.carry.pull(b, dt, left, F, T)) this.letGo();
    else if (b.thrown > 0 && !held && (b.thrown -= dt) <= 0) b.collider.setCollisionGroups(this.groupOf(b));
    if (b.shove.time > 0) this.applyShove(b, total, F, T);
    this.keepInside(b, total, F);

    // Short steps near the sand, so that fast bodies feel every centimetre of it.
    const speed = Math.hypot(v[X], v[Y], v[Z]) + b.spinSpeed * shape.meanRadius;
    const near = p[Y] + b.lowest() - patch.top < 0.04 + 1.5 * speed * dt;
    const n = near ? clamp(Math.ceil((speed * dt) / (0.12 * shape.meanRadius + 0.005)), 1, 8) : 1;
    const h = dt / n;
    const { push } = b;
    b.contacts = near ? b.contacts : 0;
    if (!near) b.load = 0;
    this.breeze(p[X], p[Z], now);
    for (let s = 0; s < n; s++) {
      feelAir(b, this.air, h);
      v[X] += F[X] * im * h + push[0] / n;
      v[Y] += F[Y] * im * h + push[1] / n;
      v[Z] += F[Z] * im * h + push[2] / n;
      w[X] += (I[0] * T[X] + I[3] * T[Y] + I[4] * T[Z]) * h + push[3] / n;
      w[Y] += (I[3] * T[X] + I[1] * T[Y] + I[5] * T[Z]) * h + push[4] / n;
      w[Z] += (I[4] * T[X] + I[5] * T[Y] + I[2] * T[Z]) * h + push[5] / n;
      if (near) {
        solveSand(b, im, h, n > 2 ? 5 : 8);
        if (b.contacts) {
          if (b.airborne > 0.06) this.events.hitSand(b, now, b.approach);
          b.airborne = 0;
        } else b.airborne += h;
      } else b.airborne += h;
      p[X] += v[X] * h; p[Y] += v[Y] * h; p[Z] += v[Z] * h;
      spin(q, w[X], w[Y], w[Z], h);
      if (n > 1 || s === n - 1) b.turn();
    }
    b.afloat = part > 0.01 && b.contacts === 0;
    if (b.pairs > 0) {
      // Rolling friction between stones, which Rapier does not know.
      const turning = b.spinSpeed;
      const loss = (b.material.rolling * shape.meanRadius * mass * Math.hypot(push[0], push[1], push[2]) * (I[0] + I[1] + I[2])) / 3;
      const keep = turning > 1e-9 ? Math.max(0, 1 - loss / turning) : 1;
      w[X] *= keep; w[Y] *= keep; w[Z] *= keep;
    }

    // Rapier gets the mean velocity, minus what it is expected to add itself.
    const k = 1 / dt;
    if (n === 1) { this.turnRate.set(w); } else spinBetween(this.turnRate, b.q0, q, dt);
    given[o] = (p[X] - b.p0[X]) * k - push[0]; given[o + 1] = (p[Y] - b.p0[Y]) * k - push[1]; given[o + 2] = (p[Z] - b.p0[Z]) * k - push[2];
    given[o + 3] = this.turnRate[0] - push[3]; given[o + 4] = this.turnRate[1] - push[4]; given[o + 5] = this.turnRate[2] - push[5];
    this.handOver(b, o);
  }

  /**
   * Tells Rapier the velocity the body would reach without touching others. In contact
   * the change has to arrive as a force, spread over Rapier's own sub-steps like
   * gravity: its warm starting relies on that, and piles only stand with it.
   */
  private handOver(b: Rigid, o: number): void {
    const { given, start } = this;
    const t = this.t3;
    const body = b.body;
    const dx = given[o] - start[0], dy = given[o + 1] - start[1], dz = given[o + 2] - start[2];
    const smooth = b.pairs > 0 && Math.abs(dx) + Math.abs(dy) + Math.abs(dz) < 1;
    if (b.forced) { body.resetForces(false); body.resetTorques(false); b.forced = false; }
    const s = smooth ? start : given, q = smooth ? 0 : o;
    t.x = s[q]; t.y = s[q + 1]; t.z = s[q + 2];
    body.setLinvel(t, true);
    t.x = s[q + 3]; t.y = s[q + 4]; t.z = s[q + 5];
    body.setAngvel(t, true);
    if (!smooth) return;
    const k = b.mass / STEP;
    t.x = dx * k; t.y = dy * k; t.z = dz * k;
    body.addForce(t, true);
    const ax = (given[o + 3] - start[3]) / STEP, ay = (given[o + 4] - start[4]) / STEP, az = (given[o + 5] - start[5]) / STEP;
    const I = b.inertia();
    t.x = I[0] * ax + I[3] * ay + I[4] * az; t.y = I[3] * ax + I[1] * ay + I[5] * az; t.z = I[4] * ax + I[5] * ay + I[2] * az;
    body.addTorque(t, true);
    b.forced = true;
  }

  /** Wind at knee height, with gusts that travel along. Result in `air`. */
  private breeze(x: number, z: number, now: number): void {
    const { wind, air } = this;
    const speed = Math.hypot(wind.x, wind.z);
    if (speed < 0.05) { air.x = air.z = 0; return; }
    const t = now - (x * wind.x + z * wind.z) / (speed * Math.max(speed, 2));
    const gust = NEAR_GROUND * (1 + 0.24 * Math.sin(0.83 * t + 0.3) + 0.16 * Math.sin(2.17 * t + 1.7) + 0.1 * Math.sin(4.9 * t + 0.6));
    const veer = 0.18 * Math.sin(0.53 * t) + 0.09 * Math.sin(1.7 * t + 2);
    air.x = gust * (wind.x - wind.z * veer);
    air.z = gust * (wind.z + wind.x * veer);
  }

  private applyShove(b: Rigid, total: number, F: Float64Array, T: Float64Array): void {
    const s = b.shove;
    s.time -= STEP;
    const { p, v, w } = b;
    const l = Math.hypot(s.x, s.z);
    if (l < 1e-4) return;
    const dx = s.x / l, dz = s.z / l;
    const rx = s.px - p[X], ry = s.py - p[Y], rz = s.pz - p[Z];
    const speed = (v[X] + w[Y] * rz - w[Z] * ry) * dx + (v[Z] + w[X] * ry - w[Y] * rx) * dz;
    const f = clamp(((l - speed) * total * 0.25) / STEP, 0, s.force);
    const fx = f * dx, fz = f * dz;
    F[X] += fx; F[Z] += fz;
    T[X] += ry * fz; T[Y] += rz * fx - rx * fz; T[Z] -= ry * fx;
  }

  /** Nothing may leave the simulated square: floating things are nudged back, the rest is stopped. */
  private keepInside(b: Rigid, total: number, F: Float64Array): void {
    for (const k of [X, Z]) {
      const a = b.p[k], out = Math.abs(a) - SOFT_EDGE;
      if (out <= 0) continue;
      const side = Math.sign(a);
      F[k] -= side * total * Math.min(1.6, 0.45 * out) * (b.submerged > 0 || b.contacts === 0 ? 1 : 0);
      if (Math.abs(a) > HARD_EDGE) { b.p[k] = side * HARD_EDGE; if (b.v[k] * side > 0) b.v[k] = 0; }
    }
  }

  /** Reads back what contacts with other bodies did. */
  private absorb(b: Rigid, now: number): void {
    const { p, q, v, w, push, pushLast, shape } = b;
    const o = b.id * 6, given = this.given;
    const t = b.body.translation(this.t3);
    p[X] = t.x; p[Y] = t.y; p[Z] = t.z;
    const r = b.body.rotation(this.t4);
    q[0] = r.x; q[1] = r.y; q[2] = r.z; q[3] = r.w;
    b.turn();
    if (b.pairs > 0) {
      const l = b.body.linvel(this.out3);
      DELTA[0] = l.x - given[o]; DELTA[1] = l.y - given[o + 1]; DELTA[2] = l.z - given[o + 2];
      const a = b.body.angvel(this.out3);
      DELTA[3] = a.x - given[o + 3]; DELTA[4] = a.y - given[o + 4]; DELTA[5] = a.z - given[o + 5];
      for (let k = 0; k < 6; k++) {
        const d = DELTA[k];
        if (k < 3) v[k] += d - push[k]; else w[k - 3] += d - push[k];
        // Steady loads repeat from step to step, impacts do not: only the repeating part is anticipated.
        const last = pushLast[k];
        push[k] = d * last > 0 ? (Math.abs(d) < Math.abs(last) ? d : last) : 0;
        pushLast[k] = d;
      }
      b.touching = true;
    } else if (b.touching) {
      for (let k = 0; k < 3; k++) { v[k] -= push[k]; w[k] -= push[3 + k]; }
      push.fill(0); pushLast.fill(0);
      b.touching = false;
    }

    const size = shape.meanRadius;
    if (!this.sane(b)) { this.rescue(b); return; }
    const still = Math.abs(v[X]) + Math.abs(v[Y]) + Math.abs(v[Z]) < CALM_SPEED && (Math.abs(w[X]) + Math.abs(w[Y]) + Math.abs(w[Z])) * size < CALM_SPEED;
    if (still && (b.contacts > 0 || b.pairs > 0) && this.carry.body !== b && b.shove.time <= 0) {
      if (b.calm === 0) b.restSince = now;
      b.calm += STEP;
    } else b.calm = 0;
    if (b.restKnown && Math.hypot(p[X] - b.restPose[X], p[Y] - b.restPose[Y], p[Z] - b.restPose[Z]) > 0.004) b.restKnown = false;
    if (b.calm > 0.3) this.remember(b);
  }

  /** Positions and speeds a body can really have; anything else is a numerical accident. */
  private sane(b: Rigid): boolean {
    const { p, q, v, w } = b;
    return Math.abs(p[X]) < 1e3 && Math.abs(p[Z]) < 1e3 && p[Y] > -30 && p[Y] < 200 && Math.abs(v[X]) + Math.abs(v[Y]) + Math.abs(v[Z]) < 400 && Number.isFinite(q[0] + q[1] + q[2] + q[3] + w[0] + w[1] + w[2]);
  }

  private rescue(b: Rigid): void {
    console.warn(`physics: body ${b.id} was lost, put back`);
    if (this.carry.body === b) this.letGo();
    const h = b.home;
    this.place(b, { x: clamp(h[0], -HARD_EDGE, HARD_EDGE), y: h[1] + 0.05, z: clamp(h[2], -HARD_EDGE, HARD_EDGE) }, [h[3], h[4], h[5], h[6]]);
  }

  private collide(h1: number, h2: number, started: boolean, now: number): void {
    const a = this.owners.get(h1), b = this.owners.get(h2);
    const n = started ? 1 : -1;
    if (a) a.pairs = Math.max(0, a.pairs + n);
    if (b) b.pairs = Math.max(0, b.pairs + n);
    if (!started || !a || !b) return;
    let nx = 0, ny = 0, nz = 0, px = 0, py = 0, pz = 0, points = 0;
    this.world.contactPair(a.collider, b.collider, (m) => {
      const k = m.numSolverContacts();
      const d = m.normal();
      nx = d.x; ny = d.y; nz = d.z;
      for (let i = 0; i < k; i++) { const c = m.solverContactPoint(i); if (c) { px += c.x; py += c.y; pz += c.z; points++; } }
    });
    if (points) { px /= points; py /= points; pz /= points; } else { px = (a.p[X] + b.p[X]) / 2; py = (a.p[Y] + b.p[Y]) / 2; pz = (a.p[Z] + b.p[Z]) / 2; }
    const speed = Math.abs(this.speedAt(a, px, py, pz, nx, ny, nz) - this.speedAt(b, px, py, pz, nx, ny, nz));
    const heavy = a.fixed ? b : b.fixed ? a : a.mass * a.speed ** 2 > b.mass * b.speed ** 2 ? a : b;
    const other = heavy === a ? b : a;
    const reduced = 1 / ((a.fixed ? 0 : 1 / a.mass) + (b.fixed ? 0 : 1 / b.mass));
    this.events.hitSolid(heavy, other, now, speed, { x: px, y: py, z: pz }, reduced, { x: nx, y: ny, z: nz });
  }

  /** Speed of a surface point along n before contacts were solved. */
  private speedAt(b: Rigid, x: number, y: number, z: number, nx: number, ny: number, nz: number): number {
    if (b.fixed || b.asleep) return 0;
    const g = this.given, o = b.id * 6;
    const rx = x - b.p0[X], ry = y - b.p0[Y], rz = z - b.p0[Z];
    return (g[o] + g[o + 4] * rz - g[o + 5] * ry) * nx + (g[o + 1] + g[o + 5] * rx - g[o + 3] * rz) * ny + (g[o + 2] + g[o + 3] * ry - g[o + 4] * rx) * nz;
  }

  // --------------------------------------------------------------------------
  // Sleep
  // --------------------------------------------------------------------------
  /** A body may sleep once everything it touches is calm too. */
  private trySleep(b: Rigid, now: number): void {
    let ready = true;
    if (b.pairs > 0) {
      this.world.contactPairsWith(b.collider, (c) => {
        if (this.obstacles.has(c.handle)) return;
        const o = this.owners.get(c.handle);
        if (!o || (!o.fixed && !o.asleep && o.calm < 0.5 * CALM_TIME)) ready = false;
      });
    }
    if (!ready || !b.patch.known) return;
    b.asleep = true;
    b.v.fill(0); b.w.fill(0);
    b.p0.set(b.p); b.q0.set(b.q);
    b.push.fill(0); b.pushLast.fill(0);
    if (!b.restKnown) b.restSince = now;
    if (b.forced) { b.body.resetForces(false); b.body.resetTorques(false); b.forced = false; }
    b.body.setLinvel(ZERO, false); b.body.setAngvel(ZERO, false);
    b.body.sleep();
  }

  /** Remembers how the mapped sand sits under a resting body. */
  private learnRest(b: Rigid): void {
    const { shape, r: R, p, patch, rest } = b;
    const C = shape.contact.position;
    const limit = 2 * (clamp(0.06 * shape.meanRadius, 0.004, 0.015) + 0.03);
    for (let i = 0; i < shape.contact.count; i++) {
      const c = i * 3;
      const s = shape.sphere;
      const rx = s ? C[c] : R[0] * C[c] + R[1] * C[c + 1] + R[2] * C[c + 2];
      const ry = s ? C[c + 1] : R[3] * C[c] + R[4] * C[c + 1] + R[5] * C[c + 2];
      const rz = s ? C[c + 2] : R[6] * C[c] + R[7] * C[c + 1] + R[8] * C[c + 2];
      const gap = p[Y] + ry - patch.at(p[X] + rx, p[Z] + rz);
      // Points that hover over a hollow do not count as supported later on.
      rest[i] = b.normalForce[i] > 0 || gap < limit ? Math.max(gap, 0) : -1;
    }
    b.restPose.set(p);
    b.restLevel = patch.free(p[X], p[Z]);
    b.restKnown = true;
  }

  /** New facts about the ground around a sleeping body: does it still rest safely? */
  private checkSleeper(b: Rigid): void {
    const { shape, patch, p, r: R, mass } = b;
    if (!b.restKnown) {
      if (patch.time > b.restSince + 0.04) this.learnRest(b);
      return;
    }
    const C = shape.contact.position;
    let lost = 0, total = 0;
    for (let i = 0; i < shape.contact.count; i++) {
      const f = b.normalForce[i];
      if (f <= 0) continue;
      total += f;
      const c = i * 3, s = shape.sphere;
      const rx = s ? C[c] : R[0] * C[c] + R[1] * C[c + 1] + R[2] * C[c + 2];
      const ry = s ? C[c + 1] : R[3] * C[c] + R[4] * C[c + 1] + R[5] * C[c + 2];
      const rz = s ? C[c + 2] : R[6] * C[c] + R[7] * C[c + 1] + R[8] * C[c + 2];
      if (p[Y] + ry - patch.at(p[X] + rx, p[Z] + rz) - b.rest[i] > 0.006) lost += f;
    }
    const support = total > 0 && lost > 0.2 * total;
    if (support || b.restLevel - patch.free(p[X], p[Z]) > 0.012 + 0.06 * shape.meanRadius) {
      // What was remembered is outdated; look again once the body has found its new rest.
      b.restKnown = false;
      this.wake(b, support ? 'support' : 'sand');
      return;
    }
    if (b.kind === 'ball') {
      this.breeze(p[X], p[Z], this.time);
      const { air } = this;
      const u = Math.hypot(air.x, air.z);
      const blow = AIR_DRAG * shape.radius ** 2 * u;
      // The slope helps or hinders; what is left has to overcome rolling friction.
      const px = blow * air.x - mass * GRAVITY * patch.baseX, pz = blow * air.z - mass * GRAVITY * patch.baseZ;
      if (Math.hypot(px, pz) > 1.1 * mass * GRAVITY * rollingOf(b)) { this.wake(b, 'wind'); return; }
    }
    if (patch.wet > 0.02) {
      feelWater(b, this.time);
      const pull = Math.hypot(b.drag[X] + b.lift[X], b.drag[Z] + b.lift[Z]);
      // Sand around the foot of an embedded stone helps friction to hold it.
      const grip = b.material.onSand * Math.max(0, mass * GRAVITY - b.lift[Y] - b.drag[Y]) * Math.min(4, 1 + (3 * Math.max(0, b.sink)) / shape.meanRadius);
      if (pull > 0.5 * grip) this.wake(b, 'water');
    } else b.submerged = 0;
  }

  // --------------------------------------------------------------------------
  // The link to the GPU
  // --------------------------------------------------------------------------
  receive(port: ProbePort): void {
    const fresh = this.fresh;
    fresh.length = 0;
    port.receive((a) => {
      this.latency = mix(this.latency, clamp(this.time - a.time, 0, 0.15), 0.08);
      this.map.store(a);
      this.lookup.storeRays(a);
      for (let i = 0; i < a.count;) {
        const tag = a.queries[i * QUERY_STRIDE + 3];
        let n = 1;
        while (i + n < a.count && a.queries[(i + n) * QUERY_STRIDE + 3] === tag) n++;
        if (tag < 0) this.lookup.store(a, i, n);
        else this.learn(this.bodies[tag], a, i, n);
        i += n;
      }
    });
    // Answers often arrive two or three frames at once and only the newest counts:
    // what follows from them is worked out once per body, not once per frame of answers.
    for (const b of fresh) this.understand(b);
  }
  private readonly fresh: Rigid[] = [];

  private learn(b: Rigid, a: ProbeAnswers, first: number, count: number): void {
    // Answers to questions from before the body was moved by hand are worthless.
    if (!b.enabled || a.time <= b.placed || count < RING) return;
    if (!b.patch.stale) this.fresh.push(b);
    b.patch.store(a, first, count, true);
  }

  private understand(b: Rigid): void {
    b.patch.derive();
    if (b.asleep) this.checkSleeper(b);
    else if (!b.restKnown && b.calm > 0.2 && b.patch.time > b.restSince + 0.04) this.learnRest(b);
  }

  /** Writes the questions of this frame, most urgent first. */
  ask(port: ProbePort): void {
    this.lookup.ask(port);
    const order = this.order;
    order.length = 0;
    let sleepers = 0;
    const rank = this.rank;
    for (const b of this.bodies) {
      if (b.fixed || !b.enabled) continue;
      if (b.asleep) sleepers++;
      rank[b.id] = this.urgency(b);
      order.push(b);
    }
    // Longest waiting first; sleepers are content with an eighth of the attention.
    order.sort((p, q) => rank[q.id] - rank[p.id]);
    let resting = Math.ceil(sleepers / 8);
    for (const b of order) {
      if (port.room < PATCH) break;
      if (b.asleep && b.restKnown && resting-- <= 0) continue;
      this.askBody(b, port);
    }
    this.serial++;
  }
  private serial = 0;
  private readonly rank: number[] = [];

  private urgency(b: Rigid): number {
    const age = this.serial - b.asked;
    return (this.carry.body === b ? 1e6 : b.asleep && b.restKnown ? 0 : 1e3) + age * (1 + b.speed);
  }

  private askBody(b: Rigid, port: ProbePort): void {
    b.asked = this.serial;
    const { p, v, shape, r: R } = b;
    // Ask where the body will be when the answer is used.
    const lead = b.asleep ? 0 : this.latency + 0.5 * this.frame;
    const cx = p[X] + v[X] * lead, cz = p[Z] + v[Z] * lead;
    const margin = Math.max(0.05, 1.25 * port.solidCell);
    const reach = Math.max(0.03, 0.25 * shape.meanRadius);
    for (let k = 0; k < RING; k++) {
      const c = RING_DIR[k * 2], s = RING_DIR[k * 2 + 1];
      const d = b.reach(c, s) + margin;
      port.point(cx + c * d, cz + s * d, reach, b.id);
    }
    if (shape.sphere) {
      port.point(cx, cz, reach, b.id);
      for (let k = 0; k < 6; k++) {
        const a = k * 1.0471975512;
        port.point(cx + Math.cos(a) * 0.35 * shape.radius, cz + Math.sin(a) * 0.35 * shape.radius, reach, b.id);
        port.point(cx + Math.cos(a + 0.52) * 0.75 * shape.radius, cz + Math.sin(a + 0.52) * 0.75 * shape.radius, reach, b.id);
      }
      return;
    }
    // The lowest surface points.
    const C = shape.contact.position, n = shape.contact.count;
    const want = Math.min(PATCH - RING, n);
    const { heights, picked } = this;
    let got = 0;
    for (let i = 0; i < n; i++) {
      const c = i * 3;
      const y = R[3] * C[c] + R[4] * C[c + 1] + R[5] * C[c + 2];
      if (got === want && y >= heights[got - 1]) continue;
      let k = got < want ? got++ : got - 1;
      while (k > 0 && heights[k - 1] > y) { heights[k] = heights[k - 1]; picked[k] = picked[k - 1]; k--; }
      heights[k] = y; picked[k] = i;
    }
    for (let k = 0; k < got; k++) {
      const c = picked[k] * 3;
      port.point(cx + R[0] * C[c] + R[1] * C[c + 1] + R[2] * C[c + 2], cz + R[6] * C[c] + R[7] * C[c + 1] + R[8] * C[c + 2], reach, b.id);
    }
  }

}

const ZERO = { x: 0, y: 0, z: 0 };
const DELTA = new Float64Array(6);
const RING_DIR = new Float64Array(RING * 2);
for (let k = 0; k < RING; k++) { RING_DIR[k * 2] = Math.cos((k / RING) * 2 * Math.PI); RING_DIR[k * 2 + 1] = Math.sin((k / RING) * 2 * Math.PI); }
