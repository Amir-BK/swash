/**
 * Shared contracts between modules. Units are metres, seconds, radians.
 * World: Y up, sea level at y = 0, simulated domain is a DOMAIN x DOMAIN square
 * centred on the origin, open sea towards -Z. uv = xz / DOMAIN + 0.5.
 * Light: scene linear, 1 unit = 10 klx, so a zenith sun is roughly 10.
 */
export const DOMAIN = 72;
export const GRAVITY = 9.81;
/**
 * Depth of the shelf around the cay in metres. The floor inside reaches it all along the rim of the
 * simulated square, the swell that drives the rim is made for it, and the open sea starts there.
 */
export const SHELF_DEPTH = 2.2;
/** Depth of the open sea in metres, where the shelf has fallen away (sea_depth_far, shaders/island.wgsl). */
export const FAR_DEPTH = 11.2;
/** Centre and semi-axes of the cay's ellipse in metres, see shaders/island.wgsl. */
export const ISLAND_CENTRE: readonly [number, number] = [1, 9.5];
export const ISLAND_AXES: readonly [number, number] = [21.5, 12.5];

const wgslFloat = (v: number): string => (Number.isInteger(v) ? v.toFixed(1) : String(v));
/** The numbers above for WGSL, their only source there. Each program that needs them includes this once. */
export const WORLD_WGSL = /* wgsl */ `
// The shared numbers of app/contracts.ts.
const DOMAIN_SIZE = ${wgslFloat(DOMAIN)};
const SHELF_DEPTH = ${wgslFloat(SHELF_DEPTH)};
const FAR_DEPTH = ${wgslFloat(FAR_DEPTH)};
const ISLAND_CENTRE = vec2f(${ISLAND_CENTRE.map(wgslFloat).join(', ')});
const ISLAND_AXES = vec2f(${ISLAND_AXES.map(wgslFloat).join(', ')});
`;

export interface Vec3 { x: number; y: number; z: number }

/** Output of the water solver, all textures N x N covering the domain. */
export interface WaterTextures {
  /** rgba32float: h (depth), u on the +x face, v on the +z face, b (effective bed). */
  state: GPUTexture;
  /** rg32float: smoothed surface elevation, smoothed depth (may be < 0 just outside the waterline). */
  surface: GPUTexture;
  /** rgba16float: velocity x, velocity z (cell centred), breaking 0..1, d(surface)/dt. */
  flow: GPUTexture;
  /** rgba16float: foam density (bulk amount up to 2, independent of coverage), aeration, turbidity, elevation up to which solids are wet. */
  foam: GPUTexture;
  /** rgba32float: drift of material coordinates since the last reset, phase A xz and phase B xz, in metres. */
  drift: GPUTexture;
  /** r32float: stones that water ran over from above, 1 + up to 0.08 while it runs, down to 0 as they dry. */
  damp: GPUTexture;
}

/** Output of the sand solver, all textures M x M covering the domain. */
export interface SandTextures {
  /** r32float: sand surface elevation without rocks. */
  height: GPUTexture;
  /** rgba16float: moisture 0..1, film gloss 0..1, ripple amplitude 0..1, packing -1..1 (positive loose, negative packed, see src/sim/sand/common.wgsl). */
  state: GPUTexture;
}

/** One 45 degree sector around the listener; sector i points to azimuth i * 45 deg (0 = +X, 90 = +Z). */
export interface SurfSector {
  /** Energy of breaking bores, distance weighted, about 0..1 (can exceed 1 in heavy surf). */
  breaking: number;
  /** Thin sheet flow: run-up and backwash. */
  swash: number;
  /** Foam cover, drives fizz. */
  foam: number;
  /** Energy weighted mean distance in metres. */
  distance: number;
}

export interface AudioFrame {
  dt: number;
  position: Vec3;
  forward: Vec3;
  /** 0 above water, 1 ears fully submerged. */
  submersion: number;
  sectors: SurfSector[];
  /** 0 calm .. 1 rough. */
  seaState: number;
  /** m/s */
  wind: number;
  /** 0 dry .. 1 heavy rain. */
  rain?: number;
  /** Horizontal distance to the waterline in metres. */
  shoreDistance: number;
  /** 1 in full day, 0 at night; decides which animals are heard. Default day. */
  daylight?: number;
  /** Animals of the place, 0 none (the open beach) .. 1 a wood close by (Scene.mood.fauna). Default 0. */
  fauna?: number;
  /** A campfire: where, and how strongly it burns 0..1. Default none. */
  fire?: Vec3 & { strength: number };
}

export type AudioEventKind =
  | 'rock-sand' | 'rock-rock' | 'rock-water' | 'splash' | 'wade'
  | 'step-dry' | 'step-wet' | 'step-water' | 'dig' | 'pour' | 'dive' | 'surface' | 'ball'
  | 'scoop' | 'gush' | 'slosh' | 'sand-ball' | 'pail'
  // A palm patting sand firm, and dry sand running from a hand (one piece of the stream, about 15 a second).
  | 'pat' | 'trickle' | 'thunder';

export interface AudioEvent {
  kind: AudioEventKind;
  position: Vec3;
  /** 0..1 loudness from the physics. */
  energy: number;
  /** Characteristic size in metres. */
  size?: number;
  /** Sand moisture 0..1 at the contact. */
  wetness?: number;
}

/** State of the beach at one point, read back from the GPU and therefore about two frames old. */
export interface GroundSample {
  /** Water surface elevation; equals the sand height where it is dry. */
  level: number;
  /** Water depth in metres, 0 on dry land. */
  depth: number;
  /** Depth averaged flow in m/s. */
  flowX: number;
  flowZ: number;
  /** Sand elevation and its gradient. */
  sand: number;
  slopeX: number;
  slopeZ: number;
  /** 0 dry .. 1 saturated. */
  moisture: number;
  /** 0 none, 1 closed cover, up to 2. */
  foam: number;
  /** 0..1 */
  breaking: number;
}

export interface BodyHit { body: number; point: Vec3; distance: number; mass: number; radius: number; grabbable: boolean }
export interface GroundHit { point: Vec3; normal: Vec3; kind: 'sand' | 'water'; depth: number; distance: number }

/** What camera and controls need from the physical world. Implemented by src/physics/Physics.ts. */
export interface InteractionWorld {
  /** Nearest rigid body along a ray. */
  pickBody(origin: Vec3, direction: Vec3, maxDistance: number): BodyHit | null;
  /** Ray against sand and water. Answers immediately from the latest readback, corrected for the current ray. */
  pickGround(origin: Vec3, direction: Vec3, maxDistance: number): GroundHit | null;
  /** Sand and water below a point, immediately, from the latest readback. */
  sample(x: number, z: number): GroundSample;
  /** Start carrying a body at the given world point. False when it is too heavy or fixed. */
  grab(body: number, point: Vec3): boolean;
  /**
   * Every frame while carrying: where the grabbed point should go, and extra rotation in radians. `press`: how
   * deep the hand means to press the body into the sand, metres below the sand around it (0 or left out: it carries).
   */
  hold(target: Vec3, yaw: number, pitch: number, press?: number): void;
  /** Let go, optionally with a throw velocity in m/s. */
  release(velocity?: Vec3): void;
  readonly held: number | null;
  /** God mode: the hands lift every body they may take, however heavy (the setting 'god'). */
  readonly god?: boolean;
  /** Add a beach ball. */
  spawnBall(position: Vec3, velocity: Vec3): number;
  /**
   * Moves the visitor as an upright capsule and resolves collisions with bodies.
   * Returns the allowed displacement.
   */
  moveVisitor(from: Vec3, displacement: Vec3, radius: number, height: number): Vec3;
}

/** One frame of work on the sand with a round tool. */
export interface SandBrush {
  mode: 'dig' | 'pour' | 'smooth' | 'press' | 'groove' | 'rill';
  x: number;
  z: number;
  radius: number;
  /**
   * dig: takes digVolume(strength, radius) m³/s (src/sim/sand/law.ts) down to a bowl that widens as it deepens; the
   * sand is gone. pour: adds pourVolume(strength, radius) m³/s, which runs down into a heap at the angle of repose.
   * smooth: 0..1 per second. press and groove: depth in metres. rill: depth in metres cut along the stroke, negative lays it down.
   */
  strength: number;
  /** Movement of the tool since the last frame in metres, so fast strokes leave no gaps. */
  dx?: number;
  dz?: number;
}

/** A single print pressed into the sand. */
export interface SandStamp {
  kind: 'foot-left' | 'foot-right';
  x: number;
  z: number;
  /** Heading in radians, 0 = towards +X, PI / 2 = towards +Z. */
  angle: number;
  /** Length of the foot in metres. */
  size: number;
  /** Pressure depth in metres on firm damp sand; the simulation adapts it to moisture. */
  depth: number;
}

/**
 * Drops thrown into the air. `sheaf`: a share of a handful or a scoop of sand that flies as one, a cloud of
 * grains that spreads as it goes (see SandFlight in src/physics); `spread` is then the share by which the
 * speeds of its grains differ, `radius` the size of the cloud as it leaves, `size` the radius of its grains
 * or crumbs, `volume` the sand it carries and `moisture` how damp that is. `heap`: the sand in the hand for
 * this one frame, a heap of grains (see SandBalls): `position` the middle of its foot, `radius` the radius of
 * the foot, `size` its height, `direction` and `speed` how it moves, `count` its particles, `seed` which heap.
 */
export interface SprayBurst {
  kind: 'splash' | 'drip' | 'sand' | 'sheaf' | 'heap';
  position: Vec3;
  /** Main direction, unit length. */
  direction: Vec3;
  /** m/s */
  speed: number;
  /** 0 = jet, 1 = half sphere. */
  spread: number;
  count: number;
  /** Typical drop radius in metres. */
  size: number;
  /** Radius of the emitting ring or disc in metres. */
  radius: number;
  /** Seconds over which most of a small burst leaves; each kind has its own when not given. */
  release?: number;
  /** Sand: dry sand torn apart in the air (a thrown handful). Its finest part hangs as a thin haze that drifts and settles. */
  dust?: boolean;
  /** Sheaf: m³ of sand in it; its grains cover as much of the view as this much sand would. */
  volume?: number;
  /** Sand and sheaf: moisture of the sand, 0..1; without it a sand burst takes the moisture of the ground below. */
  moisture?: number;
  /** Heap: 0..1, the same for the same handful every frame, so its grains stay where they are. */
  seed?: number;
  /** Heap: the sand in the hand, whose grains keep turning over, rather than a damp lump in the air. */
  held?: boolean;
  /** Sheaf: crumbs a damp lump loses on the way, seen as crumbs rather than clouds. */
  crumbs?: boolean;
}
