/** Tools at work on sand and water: one stroke from the press of the button to its release. */
import type { InteractionWorld, Vec3 } from '../contracts.ts';
import type { Target } from './Aim.ts';
import { refractToBed, type Lens } from './Lens.ts';
import { approach, clamp, copy, lerp, put, smoothstep, Spring, vec } from './motion.ts';
import { WALL_HEIGHT, WALL_MOISTURE, WALL_PACKING } from '../../sim/sand/law.ts';
import { GATHER_AFTER, GATHER_TIME, sandBallsOf } from './sandballs.ts';
import type { ControlEvents, ToolId } from './types.ts';

/** Deepest water in which a tool still reaches the bed. */
const ARM = 1.0;
/** Water deeper than this is stirred by a bare hand, below it the hand strokes the sand. */
const WET = 0.045;
/** Seconds that one scoop takes; a mere click is finished to the end. */
const SCOOP = 0.3;
/** A piece of wall rises in pushes: seconds after it was drawn, and share of its sand. */
const RISE: readonly [number, number][] = [[0, 0.4], [0.05, 0.35], [0.1, 0.25]];

export class Strokes {
  active = false;
  /** The button is up, but the spade still completes its scoop. */
  private finishing = false;
  /** Where the tool is, slightly behind the pointer as anything with weight. */
  readonly tip = vec();
  readonly velocity = vec();
  /** The hand is in the water right now. */
  stirring = false;
  /** 0..1: a hand resting on bare sand gathers a handful; Hands makes a ball of it when it is full. */
  gather = 0;
  private stillFor = 0;
  private gatherable = false;
  private readonly x = new Spring();
  private readonly z = new Spring();
  private tool: ToolId = 'hand';
  private below = false;
  private time = 0;
  private nextSound = 0;
  private nextSpray = 0;
  /** Grains of a pour owed to the stream. */
  private streamed = 0;
  private pressed = 0;
  /** Height of the ground as it was before the spade changed it. */
  private ground = 0;
  private readonly ray = vec();
  private readonly spot = vec();
  /** Seconds since the start, for what is under way after a stroke has ended. */
  private clock = 0;
  /** The wall tool: where the wall of this stroke ends so far, pieces still to rise, and when the next pop may be heard. */
  private wall: { x: number; z: number } | null = null;
  private rising: { x: number; z: number; hx: number; hz: number; stretch: number; volume: number; radius: number; height: number; moisture: number; due: number }[] = [];
  private nextPop = 0;

  constructor(private readonly world: InteractionWorld, private readonly events: ControlEvents, private readonly rumble: (strength: number, ms: number) => void) {}

  /** `below`: the visitor's eyes are under water, so the bed is within reach at any depth. */
  begin(tool: ToolId, target: Target, below: boolean): void {
    this.active = true;
    this.finishing = false;
    this.tool = tool;
    this.below = below;
    this.time = this.nextSound = this.nextSpray = this.pressed = 0;
    this.gather = this.stillFor = 0;
    this.wall = null;
    this.gatherable = tool === 'hand' && sandBallsOf(this.world) !== null;
    this.stirring = !below && tool === 'hand' && target.kind === 'water' && target.depth > WET;
    const p = this.stirring ? target.point : target.bed;
    copy(this.tip, p);
    this.x.snap(p.x);
    this.z.snap(p.z);
    this.ground = target.bed.y;
    put(this.velocity, 0, 0, 0);
    if (this.stirring) this.plunge(target);
    else if (tool === 'hand') this.pat(target);
  }

  /** Every press of the hand on sand begins with a pat of the palm, heard as one. */
  private pat(target: Target): void {
    const s = this.world.sample(target.bed.x, target.bed.z);
    if (s.depth > 0.01) { this.scrape(0.1, 0.09, target); return; }
    this.nextSound = 0.2;
    this.events.audio?.({ kind: 'pat', position: { ...target.bed }, energy: 0.45, size: 0.1, wetness: clamp(s.moisture, 0, 1) });
  }

  end(): void {
    if (this.active && this.stirring) {
      this.events.spray?.({ kind: 'drip', position: { x: this.tip.x, y: this.tip.y + 0.05, z: this.tip.z }, direction: { x: 0, y: -1, z: 0 }, speed: 0.3, spread: 0.3, count: 7, size: 0.002, radius: 0.05 });
    }
    this.finishing = this.active && isSpade(this.tool) && this.time < SCOOP;
    this.active = this.stirring = false;
    // What was gathered falls back with the hand, or has become a ball.
    this.gather = this.stillFor = 0;
  }

  /** The handful falls back; holding still gathers it anew. */
  scatter(): void { this.gather = this.stillFor = 0; }

  /** Stops at once, also in the middle of a scoop. */
  drop(): void { this.end(); this.finishing = false; }

  /** The pointer is at (px, py) over `target`. `heap`: the alternate key is held: the shovel heaps up, the pour tool takes away. */
  update(dt: number, target: Target, reach: number, lens: Lens, px: number, py: number, radius: number, heap: boolean): void {
    this.clock += dt;
    this.rise();
    if (!this.active && !this.finishing) return;
    const { tip, velocity, x, z, tool } = this;
    // The last piece of a scoop ends on time at any frame rate.
    const before = this.time;
    this.time += dt;
    const share = this.active ? 1 : clamp((SCOOP - before) / dt, 0, 1);
    if (!this.active && this.time >= SCOOP) this.finishing = false;
    const goal = !this.active ? tip : ((isSpade(tool) || tool === 'wall') && this.anchored(target, reach, lens, px, py, radius)) || this.goal(target, reach, lens.eye);
    // The hand and the stick stay under the pointer, a full shovel follows with a little weight.
    const rate = tool === 'stick' ? 90 : tool === 'hand' ? 60 : 38;
    const oldX = x.value, oldZ = z.value;
    x.step(goal.x, rate, dt);
    z.step(goal.z, rate, dt);
    const dx = x.value - oldX, dz = z.value - oldZ;
    const s = this.world.sample(x.value, z.value);
    const { sand, level, depth, moisture, flowX, flowZ } = s;
    this.stirring = !this.below && tool === 'hand' && depth > (this.stirring ? WET * 0.6 : WET);
    put(tip, x.value, this.stirring ? level : sand, z.value);
    const k = approach(28, dt);
    velocity.x += (dx / dt - velocity.x) * k;
    velocity.z += (dz / dt - velocity.z) * k;
    const speed = Math.hypot(velocity.x, velocity.z);
    const resting = this.gatherable && this.active && !this.stirring && depth < 0.01 && speed < 0.05;
    this.stillFor = resting ? this.stillFor + dt : 0;
    this.gather = resting && this.stillFor > GATHER_AFTER ? Math.min(1, this.gather + dt / GATHER_TIME) : Math.max(0, this.gather - 4 * dt);

    if (this.stirring) { this.stir(dt, depth, level, flowX, flowZ, radius, speed); return; }
    if (depth > ARM && !this.below) return;
    const onset = smoothstep(0, 0.09, this.time);
    const wetness = depth > 0.01 ? 1 : clamp(moisture, 0, 1);
    const brush = { x: x.value, z: z.value, radius, dx, dz };
    const { events } = this;
    if (tool === 'hand') {
      // Resting, the palm sinks in slowly; moving, it smooths what it passes and leaves a shallow trough.
      const resting = 1 - smoothstep(0.06, 0.3, speed);
      this.pressed += (resting - this.pressed) * approach(6, dt);
      events.brush?.({ ...brush, mode: 'press', strength: onset * (0.006 + 0.016 * this.pressed * smoothstep(0, 0.8, this.time)) });
      if (speed > 0.06) events.brush?.({ ...brush, mode: 'smooth', radius: radius * 1.15, strength: 0.85 * (1 - resting) });
      if (speed > 0.15) this.every(0.2, () => this.scrape(0.06 + 0.1 * Math.min(1, speed / 1.5), 0.08, null, wetness));
    } else if (tool === 'stick') {
      events.brush?.({ ...brush, mode: 'groove', strength: onset * Math.min(0.022, 0.9 * radius) });
      if (speed > 0.12) this.every(0.17, () => this.scrape(0.05 + 0.08 * Math.min(1, speed / 1.5), 0.04, null, wetness));
    } else if (tool === 'wall') {
      this.build(radius, moisture, depth);
    } else {
      // The shovel heaps up with the alternate key, the pour tool takes away with it.
      const pour = (tool === 'pour') !== heap;
      // An arm is only so long: holes and heaps of one go end at about a metre.
      const done = 1 - smoothstep(0.45, 1.1, Math.abs(sand - this.ground));
      const strength = 0.42 * onset * done * share;
      // What the spade takes is gone: a hole is left and no heap beside it.
      events.brush?.({ ...brush, mode: pour ? 'pour' : 'dig', strength });
      // Poured sand leaves the spade as a stream of grains, every frame rather than in puffs.
      if (pour && depth < 0.02 && this.active) {
        this.streamed += clamp(1100 * (radius / 0.2), 250, 2200) * onset * done * (1 - 0.6 * wetness) * dt;
        const count = Math.floor(this.streamed);
        if (count > 0) {
          this.streamed -= count;
          events.spray?.({ kind: 'sand', position: { x: tip.x, y: sand + 0.3, z: tip.z }, direction: { x: 0, y: -1, z: 0 }, speed: 0.35, spread: 0.05, count, size: lerp(0.0006, 0.0011, wetness), radius: 0.35 * radius, release: Math.max(dt, 1 / 120) });
        }
      }
      // A scoop every half second, heard and felt.
      this.every(pour ? 0.3 : 0.5, () => {
        const energy = clamp(0.26 + 0.9 * radius + 0.14 * Math.min(1, speed), 0.1, 0.75);
        events.audio?.({ kind: pour ? 'pour' : 'dig', position: { ...tip }, energy, size: radius * 2, wetness });
        this.rumble(0.22 * energy, 60);
        if (depth > 0.02) events.waterImpulse?.({ x: tip.x, z: tip.z, radius: radius * 1.1, lift: pour ? 0.006 : -0.008, radial: 0.16, foam: 0.03 });
      });
    }
  }

  /**
   * The wall tool: wherever the tool has gone a step further, a piece of wall of firm damp sand pops up
   * along the way (Sand.lump, drawn out along the line, so the crown runs on without teeth). Each piece
   * rises in three pushes over a tenth of a second. Its sand fills up to the crown rather than adding to
   * what is there, so a wall drawn over again grows higher and crossings stand as high as one wall on another.
   */
  private build(radius: number, moisture: number, depth: number): void {
    const { tip } = this;
    if (depth > ARM && !this.below) return;
    const height = 2 * WALL_HEIGHT * radius;
    const damp = Math.max(depth > 0.01 ? 1 : moisture, WALL_MOISTURE);
    const last = this.wall;
    if (!last) {
      // The first press: a round piece where the wall begins.
      this.wall = { x: tip.x, z: tip.z };
      this.raise(tip.x, tip.z, 1, 0, 0, ((2 * Math.PI) / 3) * radius * radius * height, radius, height, damp);
      return;
    }
    const step = 0.9 * radius;
    for (let n = 0; n < 8; n++) {
      const dx = tip.x - last.x, dz = tip.z - last.z;
      const d = Math.hypot(dx, dz);
      if (d < step) break;
      const ux = dx / d, uz = dz / d;
      // Centred on the new length and twice as long as wide, reaching over the piece before: only the new
      // length is new sand, and where the pieces meet the crown dips by less than 3 %.
      this.raise(last.x + ux * 0.5 * step, last.z + uz * 0.5 * step, ux, uz, 1, (Math.PI / 2) * radius * height * step, radius, height, damp);
      last.x += ux * step;
      last.z += uz * step;
    }
  }

  /** One piece of wall, raised over three frames, heard and seen as it pops up. */
  private raise(x: number, z: number, hx: number, hz: number, stretch: number, volume: number, radius: number, height: number, moisture: number): void {
    const { events } = this;
    for (const [after, share] of RISE) this.rising.push({ x, z, hx, hz, stretch, volume: volume * share, radius, height, moisture, due: this.clock + after });
    const y = this.world.sample(x, z).sand;
    events.spray?.({ kind: 'sand', position: { x, y: y + 0.4 * height, z }, direction: { x: 0, y: 1, z: 0 }, speed: 0.6, spread: 0.9, count: 6, size: 0.0009, radius: radius, release: 0.06 });
    if (this.clock >= this.nextPop) {
      this.nextPop = this.clock + 0.11;
      events.audio?.({ kind: 'pat', position: { x, y, z }, energy: clamp(0.2 + 1.2 * radius, 0.2, 0.45), size: 2 * radius, wetness: moisture });
      this.rumble(0.12, 30);
    }
  }

  /** Pieces of wall rise when their time comes. */
  private rise(): void {
    if (!this.rising.length) return;
    this.rising = this.rising.filter((r) => {
      if (r.due > this.clock) return true;
      this.events.lump?.({ x: r.x, z: r.z, radius: r.radius, volume: r.volume, packing: WALL_PACKING, moisture: r.moisture, headingX: r.hx, headingZ: r.hz, stretch: r.stretch, rounding: r.height });
      return false;
    });
  }

  /**
   * Spot under the pointer on the ground as it was. Following the real surface,
   * the spade would creep away from the visitor while the hole gets deeper.
   */
  private anchored(target: Target, reach: number, lens: Lens, px: number, py: number, radius: number): Vec3 | null {
    const { ray, spot, world, tip } = this;
    const { eye } = lens;
    lens.ray(px, py, ray);
    if (ray.y > -0.04 || target.kind === 'body' || target.kind === 'far') return null;
    const { level, depth } = world.sample(tip.x, tip.z);
    const water = depth > 0.01 && !this.below && level > this.ground + 0.01 && eye.y > level;
    const way = (eye.y - (water ? level : this.ground)) / -ray.y;
    if (way <= 0 || way > reach * 1.5) return null;
    put(spot, eye.x + ray.x * way, eye.y + ray.y * way, eye.z + ray.z * way);
    if (water) refractToBed(spot, ray, level - this.ground, spot);
    // Moving on, the tool gets to know the ground there.
    // A wall being drawn does not take the wall it has just raised for the ground.
    const moved = Math.hypot(spot.x - tip.x, spot.z - tip.z);
    const there = world.sample(spot.x, spot.z).sand;
    if (this.tool !== 'wall' || there < this.ground + 0.03) this.ground += (there - this.ground) * (1 - Math.exp(-moved / (1.2 * radius + 0.05)));
    return spot;
  }

  /** Beyond arm's reach the tool stays at the end of the arm, in the direction of the pointer. */
  private goal(target: Target, reach: number, eye: Vec3): Vec3 {
    const p = !this.below && this.tool === 'hand' && target.depth > WET ? target.point : target.bed;
    if (target.kind === 'sand' || target.kind === 'water') return p;
    if (target.kind === 'body') return target.point;
    const dx = p.x - eye.x, dz = p.z - eye.z;
    const n = Math.max(1e-3, Math.hypot(dx, dz));
    const k = Math.min(1, reach / n);
    return { x: eye.x + dx * k, y: p.y, z: eye.z + dz * k };
  }

  /** The hand drags the water along: what it adds is the difference to the flow that is there. */
  private stir(dt: number, depth: number, level: number, flowX: number, flowZ: number, radius: number, speed: number): void {
    const { events, tip, velocity } = this;
    const share = approach(11, dt) * smoothstep(0.01, 0.12, depth);
    const limit = Math.min(1, 2.6 / Math.max(speed, 0.01));
    if (speed > 0.04) {
      events.waterImpulse?.({
        x: tip.x, z: tip.z, radius: radius * 1.5, pushX: (velocity.x * limit - flowX) * share, pushZ: (velocity.z * limit - flowZ) * share,
        foam: 0.9 * dt * Math.max(0, speed - 0.5),
      });
    }
    if (speed > 1.1) {
      this.nextSpray -= dt;
      if (this.nextSpray <= 0) {
        this.nextSpray = 0.07;
        events.spray?.({ kind: 'splash', position: { x: tip.x, y: level + 0.02, z: tip.z }, direction: lean(velocity, 0.75), speed: clamp(0.75 * speed, 0.8, 4), spread: 0.35, count: Math.round(clamp(7 * speed, 6, 26)), size: 0.0024, radius: radius * 0.8 });
      }
      this.every(0.24, () => events.audio?.({ kind: 'splash', position: { ...tip }, energy: clamp(0.14 * speed, 0.1, 0.6), size: 0.1, wetness: 1 }));
    } else if (speed > 0.2) this.every(0.42, () => events.audio?.({ kind: 'wade', position: { ...tip }, energy: clamp(0.1 + 0.16 * speed, 0.08, 0.35), size: 0.12, wetness: 1 }));
  }

  /** The hand goes in. */
  private plunge(target: Target): void {
    const { events } = this;
    const { x, y, z } = target.point;
    events.waterImpulse?.({ x, z, radius: 0.14, lift: -0.03 * smoothstep(0.02, 0.2, target.depth), radial: 0.55, foam: 0.16 });
    events.spray?.({ kind: 'splash', position: { x, y: y + 0.01, z }, direction: { x: 0, y: 1, z: 0 }, speed: 1.5, spread: 0.6, count: 26, size: 0.0024, radius: 0.06 });
    events.audio?.({ kind: 'splash', position: { x, y, z }, energy: 0.32, size: 0.12, wetness: 1 });
    this.nextSound = 0.25;
    this.rumble(0.12, 40);
  }

  private scrape(energy: number, size: number, target: Target | null, wetness = 0): void {
    if (target) {
      const s = this.world.sample(target.bed.x, target.bed.z);
      wetness = s.depth > 0.01 ? 1 : clamp(s.moisture, 0, 1);
      this.nextSound = 0.2;
    }
    this.events.audio?.({ kind: 'dig', position: { ...this.tip }, energy, size, wetness });
  }

  private every(seconds: number, act: () => void): void {
    if (this.time < this.nextSound) return;
    this.nextSound = this.time + seconds;
    act();
  }
}

const isSpade = (tool: ToolId): boolean => tool === 'shovel' || tool === 'pour';

/** Upwards and forwards along a movement, unit length. */
function lean(v: Vec3, up: number): Vec3 {
  const s = Math.hypot(v.x, v.z);
  const k = s > 0.05 ? 1 / Math.max(s, 0.6) : 0;
  const n = 1 / Math.hypot(v.x * k, up, v.z * k);
  return { x: v.x * k * n, y: up * n, z: v.z * k * n };
}
