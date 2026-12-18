/**
 * The bucket set down. While the visitor holds it, the bucket belongs to the controls (Bucket.ts); set down,
 * it becomes a body of the world if the world can have one (src/physics/Physics.ts can): it stands on the
 * sand and leaves its print, is pushed by the visitor and by waves, floats when it is light enough and tips
 * over when a wave is strong enough. Its water stays with the controls, which weigh the body with it, slosh
 * it with the body's motion and pour out what a tipped bucket loses.
 */
import type { InteractionWorld, Vec3 } from '../contracts.ts';

/** The pail as drawn, outside: radius at the bottom and at the rim, height, wall. */
export const PAIL = { bottom: 0.094, rim: 0.118, height: 0.2, wall: 0.004 } as const;
/** The empty pail, kg: thin toy plastic. */
export const PAIL_MASS = 0.35;

/** Where the body is, as the world tells it. Vectors are rewritten on every call. */
export interface PailBodyPose {
  /** Middle of the bottom, outside. */
  readonly bottom: Vec3;
  /** Unit vector from the bottom to the rim. */
  readonly axis: Vec3;
  /** Unit vector along the pins of the handle, square to the axis. */
  readonly side: Vec3;
  readonly velocity: Vec3;
}

export interface PailPlacement {
  bottom: Vec3;
  axis: Vec3;
  side: Vec3;
  velocity: Vec3;
  /** kg: the pail and the water in it. */
  mass: number;
}

export interface PailWorld {
  /** Puts the pail into the world as a body; returns its number. There is only ever one. */
  placePail(p: PailPlacement): number;
  /** Where the body is now; false once it has left the world, for example after a reset. */
  pailPose(id: number, out: PailBodyPose): boolean;
  /** The water in it changed: kg of the pail and its water. */
  weighPail(id: number, mass: number): void;
  /** Taken back into the hands: the body leaves the world. */
  liftPail(id: number): void;
}

/** The world's bodies for the pail, or null for a world without them: there it simply stands where it was put. */
export function pailWorldOf(world: InteractionWorld): PailWorld | null {
  const w = world as InteractionWorld & Partial<PailWorld>;
  return typeof w.placePail === 'function' && typeof w.pailPose === 'function' && typeof w.weighPail === 'function' && typeof w.liftPail === 'function'
    ? (w as InteractionWorld & PailWorld)
    : null;
}
