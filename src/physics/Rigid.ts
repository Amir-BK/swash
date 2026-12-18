/** State of one body as the solver sees it. */
import type { Collider, RigidBody } from '@dimforge/rapier3d-compat';
import { GroundPatch } from './Ground.ts';
import type { BodyShape } from './hull.ts';
import { invertSym, rotateSym, rotationMatrix } from './math.ts';

/** `sand`: a ball of sand from the shovel or the hand, see SandBalls.ts. `pail`: the bucket set down, see PailBody.ts. */
export type BodyKind = 'rock' | 'ball' | 'wood' | 'shell' | 'sand' | 'pail';

export interface Material {
  /** kg per cubic metre, used when no mass is given. */
  density: number;
  /** Coulomb friction on sand and between bodies. */
  onSand: number;
  onRock: number;
  /** Restitution against other bodies and, at best, on firm sand. */
  bounce: number;
  sandBounce: number;
  /** Rolling resistance as a lever arm relative to the radius. */
  rolling: number;
}

export const MATERIALS: Record<BodyKind, Material> = {
  rock: { density: 2650, onSand: 0.62, onRock: 0.68, bounce: 0.12, sandBounce: 0, rolling: 0.05 },
  ball: { density: 3.6, onSand: 0.55, onRock: 0.5, bounce: 0.74, sandBounce: 0.5, rolling: 0.035 },
  wood: { density: 560, onSand: 0.55, onRock: 0.5, bounce: 0.25, sandBounce: 0, rolling: 0.05 },
  shell: { density: 1900, onSand: 0.6, onRock: 0.45, bounce: 0.2, sandBounce: 0, rolling: 0.08 },
  // Packed damp sand: dead on impact, rolls only reluctantly.
  sand: { density: 1700, onSand: 0.9, onRock: 0.8, bounce: 0.02, sandBounce: 0, rolling: 0.3 },
  // Toy plastic: slides more easily than stone, knocks back a little; its mass is the pail and its water.
  pail: { density: 950, onSand: 0.5, onRock: 0.35, bounce: 0.3, sandBounce: 0, rolling: 0.06 },
};

export class Rigid {
  readonly id: number;
  readonly kind: BodyKind;
  readonly shape: BodyShape;
  readonly material: Material;
  /** kg; changes only through weigh(). */
  mass: number;
  /** Never moves; a fixed body that `loosens` becomes loose in god mode (Engine.loosen) and fixed again on reset. */
  fixed: boolean;
  grabbable: boolean;
  /** A fixed stone of the scene that god mode may take: at the first grip it becomes a loose body where it stands. */
  loosens = false;
  /** Exact surface of the fixed body, kept for when it is fastened again. */
  surface: { vertices: Float32Array; indices: Uint32Array } | undefined;
  body!: RigidBody;
  collider!: Collider;
  enabled = true;
  /** Taken out for good (Engine.remove): its solver body is gone and its number may belong to another body. */
  removed = false;

  /** Centre of mass, attitude, velocities. */
  readonly p = new Float64Array(3);
  readonly q = new Float64Array([0, 0, 0, 1]);
  readonly v = new Float64Array(3);
  readonly w = new Float64Array(3);
  /** Pose one step earlier, for interpolation. */
  readonly p0 = new Float64Array(3);
  readonly q0 = new Float64Array([0, 0, 0, 1]);
  /** Last pose known to be sane. */
  readonly home = new Float64Array(7);
  /** Rotation matrix and inverse inertia in world axes, both follow q. */
  readonly r = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  readonly inverse = new Float64Array(6);
  private readonly inverseLocal = new Float64Array(6);
  private readonly inertiaLocal: Float64Array;
  private readonly inertiaWorld = new Float64Array(6);

  /** Velocity change that contacts with other bodies are expected to cause in the coming step. */
  readonly push = new Float64Array(6);
  readonly pushLast = new Float64Array(6);
  touching = false;
  /** Contacts with other bodies, counted by Rapier's events. */
  pairs = 0;
  /** True while Rapier holds a force for this body. */
  forced = false;

  readonly patch = new GroundPatch();
  /** Priority bookkeeping of the probes. */
  asked = -1e3;
  /** Answers up to this time belong to an earlier place. */
  placed = -1;

  // Sand contact: forces of the last step per contact point, for warm starting.
  readonly normalForce: Float64Array;
  readonly frictionForce: Float64Array;
  readonly rollTorque = new Float64Array(3);
  /** Total normal force in newtons and number of points in contact. */
  load = 0;
  contacts = 0;
  /** Deepest point below the free sand surface. */
  sink = 0;
  /** Approach speed into the sand at the start of the last solve. */
  approach = 0;
  /** Seconds since the body last stood on sand. */
  airborne = 1;
  /** Remembered gaps between contact points and the mapped sand while the body rests. */
  readonly rest: Float64Array;
  restSince = 0;
  restKnown = false;
  readonly restPose = new Float64Array(3);
  restLevel = 0;

  // Water
  submerged = 0;
  wetness = 0;
  readonly lift = new Float64Array(3);
  readonly liftTorque = new Float64Array(3);
  readonly drag = new Float64Array(3);
  readonly dragTorque = new Float64Array(3);
  dragRate = 0;
  spinRate = 0;
  virtualMass = 0;
  afloat = false;
  /** Seconds out of the water, and seconds in it since it was dry. */
  dry = 1;
  soaked = 0;
  /** Water clinging to a body that came out of the sea, 0..1, and drops it still has to shed. */
  drenched = 0;
  owed = 0;
  /**
   * How wet the stone is, as wetting.ts keeps it: a little over 1 while water runs over it, 1 once the film has run
   * off, then down to 0 as it dries. `cut`: the water plane in the frame of the mesh (normal, offset in metres) that
   * wetted it; everything below it is wet. `dipped`: the same plane of the last step in the water.
   */
  damp = 0;
  readonly cut = new Float64Array(4);
  readonly dipped = new Float64Array(4);

  /** Lies on the ground and blocks the water, instead of floating, falling or being carried. */
  settled = false;
  /** Seconds since the opposite of `settled` became true. */
  unsettled = 0;

  // Sleep
  asleep = false;
  calm = 0;
  wakes = 0;
  woken = '';

  /** Push by the visitor: wanted velocity, strongest force, where it acts, how long it lasts. */
  readonly shove = { x: 0, z: 0, force: 0, px: 0, py: 0, pz: 0, time: 0 };
  /** Seconds left in which a released body ignores the person who threw it. */
  thrown = 0;
  /** Time of the last sound per kind of event. */
  readonly sounded = new Float64Array(4).fill(-1);

  constructor(id: number, kind: BodyKind, shape: BodyShape, mass: number, fixed: boolean, grabbable: boolean) {
    this.id = id;
    this.kind = kind;
    this.shape = shape;
    this.material = MATERIALS[kind];
    this.mass = mass;
    this.fixed = fixed;
    this.grabbable = grabbable;
    this.normalForce = new Float64Array(shape.contact.count);
    this.frictionForce = new Float64Array(shape.contact.count * 3);
    this.rest = new Float64Array(shape.contact.count);
    const density = mass / shape.volume;
    this.inertiaLocal = shape.inertia.map((x) => x * density);
    invertSym(this.inverseLocal, this.inertiaLocal);
  }

  /** A body whose load changes, such as a bucket of water: the inertia grows and shrinks with the mass. */
  weigh(mass: number): void {
    const k = mass / this.mass;
    this.mass = mass;
    for (let i = 0; i < 6; i++) this.inertiaLocal[i] *= k;
    invertSym(this.inverseLocal, this.inertiaLocal);
    this.turn();
  }

  /** Inertia tensor in world axes, computed on demand. */
  inertia(): Float64Array {
    if (this.shape.sphere) return this.inertiaLocal;
    rotateSym(this.inertiaWorld, this.r, this.inertiaLocal);
    return this.inertiaWorld;
  }

  /** Call after every change of q. */
  turn(): void {
    rotationMatrix(this.r, this.q[0], this.q[1], this.q[2], this.q[3]);
    if (this.shape.sphere) this.inverse.set(this.inverseLocal);
    else rotateSym(this.inverse, this.r, this.inverseLocal);
  }

  get speed(): number { return Math.hypot(this.v[0], this.v[1], this.v[2]); }
  get spinSpeed(): number { return Math.hypot(this.w[0], this.w[1], this.w[2]); }

  /** Horizontal reach of the body in a direction, from its centre. */
  reach(dx: number, dz: number): number {
    const { shape, r } = this;
    if (shape.sphere) return shape.radius;
    const lx = r[0] * dx + r[6] * dz, ly = r[1] * dx + r[7] * dz, lz = r[2] * dx + r[8] * dz;
    const v = shape.vertices;
    let best = 0;
    for (let i = 0; i < v.length; i += 3) {
      const s = v[i] * lx + v[i + 1] * ly + v[i + 2] * lz;
      if (s > best) best = s;
    }
    return best;
  }

  /** Height of the lowest point relative to the centre. */
  lowest(): number {
    const { shape, r } = this;
    if (shape.sphere) return -shape.radius;
    const v = shape.vertices;
    let low = 0;
    for (let i = 0; i < v.length; i += 3) {
      const y = r[3] * v[i] + r[4] * v[i + 1] + r[5] * v[i + 2];
      if (y < low) low = y;
    }
    return low;
  }

  forget(): void {
    this.normalForce.fill(0);
    this.frictionForce.fill(0);
    this.rollTorque.fill(0);
    this.push.fill(0);
    this.pushLast.fill(0);
    this.restKnown = false;
    this.calm = 0;
  }
}
