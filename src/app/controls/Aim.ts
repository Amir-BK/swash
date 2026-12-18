/** What lies under a pixel: sky, ground within or beyond reach, or a body, also one seen through the water. */
import type { BodyHit, InteractionWorld, Vec3 } from '../contracts.ts';
import { copy, distance, put, vec } from './motion.ts';
import { refractToBed, type Lens } from './Lens.ts';
import type { HoverKind } from './types.ts';

const FAR = 60;
const UP: Vec3 = { x: 0, y: 1, z: 0 };

export interface Target {
  kind: HoverKind;
  /** Surface that was hit: sand, water or body. */
  readonly point: Vec3;
  readonly normal: Vec3;
  distance: number;
  /** Sand below the water as it appears at this pixel; equals `point` on dry land. */
  readonly bed: Vec3;
  depth: number;
  body: BodyHit | null;
}

export const makeTarget = (): Target => ({ kind: 'sky', point: vec(), normal: vec(0, 1, 0), distance: FAR, bed: vec(), depth: 0, body: null });

function copyTarget(out: Target, from: Target): Target {
  out.kind = from.kind;
  out.distance = from.distance;
  out.depth = from.depth;
  out.body = from.body;
  copy(out.point, from.point);
  copy(out.normal, from.normal);
  copy(out.bed, from.bed);
  return out;
}

export class Aim {
  /** Arm's reach in metres. Generous, because nobody can step closer with a mouse as easily as with legs. */
  reach = 7;
  /** The eyes were under water at the last look. */
  submerged = false;
  private readonly ray = vec();
  private readonly bent = vec();
  /** Counts the frames; the owner advances it at the end of each, so answers can be shared within one. */
  frame = 0;
  /**
   * The latest answer of `near`. A press asks for its pixel twice before the frame (may the hand
   * start here, and what does it take), the hover once more after the camera has moved: the second
   * question costs nothing, the third only the straight ray when the feelers had found nothing.
   */
  private readonly memo = makeTarget();
  private readonly memoKey = { frame: -1, version: -1, x: NaN, y: NaN, tolerance: -1, reach: 0, held: null as number | null, submerged: false, empty: false };
  private count = 0;
  private countedIn = -1;

  constructor(private readonly world: InteractionWorld) {}

  /** Bodies asked for in this frame; the cursor spends what is left of the budget. */
  get asked(): number { return this.countedIn === this.frame ? this.count : 0; }

  private pick(origin: Vec3, direction: Vec3, most: number): BodyHit | null {
    if (this.countedIn !== this.frame) { this.countedIn = this.frame; this.count = 0; }
    this.count++;
    return this.world.pickBody(origin, direction, most);
  }

  /** Like `at`, but a stone within `tolerance` pixels counts as hit: fingers are wide and pebbles small. */
  near(lens: Lens, px: number, py: number, tolerance: number, out: Target): Target {
    const key = this.memoKey;
    const { held } = this.world;
    const same = key.frame === this.frame && key.x === px && key.y === py && key.tolerance === tolerance && key.reach === this.reach && key.held === held;
    if (same && key.version === lens.version) {
      this.submerged = key.submerged;
      return copyTarget(out, this.memo);
    }
    this.at(lens, px, py, out);
    // Within one frame the camera moves by a hair: feelers that found nothing need not look again.
    let empty = false;
    if (!out.body && tolerance > 0) {
      if (same && key.empty) empty = true;
      else empty = !this.feel(lens, px, py, tolerance, out);
    }
    Object.assign(key, { frame: this.frame, version: lens.version, x: px, y: py, tolerance, reach: this.reach, held, submerged: this.submerged, empty });
    copyTarget(this.memo, out);
    return out;
  }

  /** Feelers around the pixel for a grabbable body that the ray itself missed. True when one was found. */
  private feel(lens: Lens, px: number, py: number, tolerance: number, out: Target): boolean {
    const { eye } = lens;
    const { bent } = this;
    // Two rings of feelers for a finger, one for a mouse.
    const n = tolerance > 12 ? 12 : 6;
    for (let i = 0; i < n; i++) {
      const r = tolerance * (i < 6 ? 0.55 : 1);
      const a = (i * Math.PI) / 3 + (i < 6 ? 0 : Math.PI / 6);
      lens.ray(px + Math.cos(a) * r, py + Math.sin(a) * r, bent);
      const hit = this.visible(this.pick(eye, bent, Math.min(out.distance + 0.3, this.reach)));
      if (!hit?.grabbable || hit.distance > this.reach) continue;
      out.kind = 'body';
      out.body = hit;
      out.distance = hit.distance;
      copy(out.point, hit.point);
      return true;
    }
    return false;
  }

  at(lens: Lens, px: number, py: number, out: Target): Target {
    const { world, ray, bent } = this;
    const { eye } = lens;
    lens.ray(px, py, ray);
    out.body = null;
    out.depth = 0;
    out.kind = 'sky';
    copy(out.normal, UP);

    const here = world.sample(eye.x, eye.z);
    this.submerged = here.depth > 0 && eye.y < here.level;
    const hit = world.pickGround(eye, ray, FAR);
    // A diver sees the surface from below, which is no place for a hand.
    const ground = hit && this.submerged && hit.kind === 'water' ? null : hit;
    const limit = ground ? ground.distance + 0.04 : FAR;
    let body = this.visible(this.pick(eye, ray, Math.min(limit, this.reach + 4)));
    if (ground) {
      copy(out.point, ground.point);
      copy(out.normal, ground.normal);
      copy(out.bed, ground.point);
      out.distance = ground.distance;
      out.depth = ground.depth;
      out.kind = ground.kind;
      if (ground.kind === 'water') {
        refractToBed(ground.point, ray, ground.depth, out.bed);
        out.bed.y = world.sample(out.bed.x, out.bed.z).sand;
        if (!body) {
          // The renderer shows at this pixel what the straight line to the bent spot on the bed runs into.
          const way = distance(eye, out.bed);
          put(bent, (out.bed.x - eye.x) / way, (out.bed.y - eye.y) / way, (out.bed.z - eye.z) / way);
          body = this.visible(this.pick(eye, bent, Math.min(way + 0.03, this.reach + 4)));
        }
      }
      if (out.distance > this.reach) out.kind = 'far';
    } else {
      out.distance = FAR;
      put(out.point, eye.x + ray.x * FAR, eye.y + ray.y * FAR, eye.z + ray.z * FAR);
      copy(out.bed, out.point);
    }
    if (body) {
      out.kind = 'body';
      out.body = body;
      out.distance = body.distance;
      copy(out.point, body.point);
    }
    return out;
  }

  /** The body in the hand never hides what lies behind it. */
  private visible(hit: BodyHit | null): BodyHit | null { return hit && hit.body !== this.world.held ? hit : null; }
}
