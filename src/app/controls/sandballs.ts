/** Sand in the hand from the hands' side: the physics makes it, a world without it (the lab's mock) does not. */
import type { SandBallState, SandHandful } from '../../physics/SandBalls.ts';
import { BALL_CLASSES, BALL_GROWTH } from '../../sim/sand/law.ts';
import type { InteractionWorld, Vec3 } from '../contracts.ts';

export interface SandBallWorld {
  /** A handful of sand: damp it holds together, dry it runs out of the hand; its body, or -1 (water). */
  formSandBall(o: SandHandful): number;
  /** The body is a handful of dry sand, which runs out of the hand rather than holding together. */
  isHandful(body: number): boolean;
  /** The hand keeps pressing on dry sand: the handful takes more; false when it is full. */
  fillHandful(body: number, dt: number): boolean;
  /** The alternate key opens the hand holding a handful: it runs out faster. */
  openHandful(body: number, open: boolean): void;
  sandBallState(body: number): SandBallState | null;
  sandBallRadius(body: number): number;
  /** A damp handful changes to class `size`; its new body, or -1 when it cannot (see SandBalls.resize). */
  resizeSandBall(body: number, size: number, from: { x: number; z: number } | null): number;
  showSandBall(body: number, radius: number): void;
  /** A click: damp sand is pressed onto the beach at `point`, dry sand poured out over it. */
  placeSandBall(body: number, point: Vec3, normal: Vec3, onSand: boolean): boolean;
}

export function sandBallsOf(world: InteractionWorld): SandBallWorld | null {
  const w = world as InteractionWorld & Partial<SandBallWorld>;
  return typeof w.formSandBall === 'function' && typeof w.placeSandBall === 'function' ? (w as InteractionWorld & SandBallWorld) : null;
}

/** Packed damp sand, kg per m³, as MATERIALS.sand in src/physics/Rigid.ts. */
export const SAND_BALL_DENSITY = 1700;

/** Seconds the hand rests on the sand before a handful lies in it, and seconds it takes to close. */
export const GATHER_AFTER = 0.35;
export const GATHER_TIME = 0.05;

/** The twelve sizes of a damp handful, its growth while the hand keeps pressing, see src/sim/sand/law.ts. */
export { BALL_CLASSES, BALL_GROWTH };

