/**
 * A small beach made of formulas that stands in for physics and simulation:
 * a height field that can be dug, waves as a function of time, spheres and boxes
 * with simple gravity. The rules for the visitor are those of src/physics.
 */
import { DOMAIN, GRAVITY, type BodyHit, type GroundHit, type GroundSample, type InteractionWorld, type SandBrush, type SandStamp, type Vec3 } from '../../src/app/contracts.ts';
import type { PailBodyPose, PailPlacement } from '../../src/app/controls/pailWorld.ts';

const CELLS = 900;
const CELL = DOMAIN / CELLS;
/** Heaviest body that can be lifted, heaviest that can still be dragged, and the mass below which things do not stop a visitor, kg. */
const MAX_LIFT = 80;
const MAX_DRAG = 150;
const LIGHT = 3;
/** Like src/physics/Carry.ts: a dragged body that hangs back this far for that long slips out of the hands. */
const REACH = 1.4;
const PATIENCE = 0.6;
const AUTOSTEP = 0.38;
const CLIMB = Math.cos((52 * Math.PI) / 180);

export interface MockBody {
  id: number;
  kind: 'sphere' | 'box' | 'ball';
  /** Half edge lengths; a sphere has three equal ones. */
  half: Vec3;
  radius: number;
  mass: number;
  fixed: boolean;
  p: Vec3;
  v: Vec3;
  /** Rotation about the vertical and about the line from left to right. */
  yaw: number;
  pitch: number;
  /** Too heavy to lift and stuck where it lies, like a big stone on dry sand: dragging it only strains the hands. */
  stuck?: boolean;
}

export interface MockOptions {
  /** Flat sand at this height instead of the island, for measurements. */
  flat?: number;
  waves?: boolean;
  bodies?: boolean;
  /** A body for the bucket set down, as src/physics has one (see pailWorld.ts): here it stands still where it is put. */
  pail?: boolean;
}

const clamp = (v: number, a: number, b: number): number => Math.min(b, Math.max(a, v));
const smooth = (a: number, b: number, v: number): number => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

function hash(x: number, z: number): number { const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453; return s - Math.floor(s); }
function noise(x: number, z: number): number {
  const i = Math.floor(x), j = Math.floor(z), u = x - i, v = z - j;
  const a = u * u * (3 - 2 * u), b = v * v * (3 - 2 * v);
  return 2 * ((hash(i, j) * (1 - a) + hash(i + 1, j) * a) * (1 - b) + (hash(i, j + 1) * (1 - a) + hash(i + 1, j + 1) * a) * b) - 1;
}

/** Roughly the sand cay of shaders/island.wgsl. */
function island(x: number, z: number): number {
  const qx = x - 1 + noise(x * 0.055 + 3.1, z * 0.055 + 3.1) * 2.4, qz = z - 9.5 + noise(x * 0.055 + 41.7, z * 0.055 + 41.7) * 2.4;
  const k0 = Math.hypot(qx / 21.5, qz / 12.5), k1 = Math.max(1e-4, Math.hypot(qx / 462, qz / 156));
  const d = Math.min(10.5, (-k0 * (k0 - 1)) / k1);
  let y: number;
  if (d > 0) y = 1.05 * (1 - Math.exp((-0.118 * d) / 1.05)) + smooth(4.5, 13, d) * 0.62 + 0.05 * Math.exp(-(((d - 6.2) / 1.4) ** 2));
  else {
    const s = -d;
    const ramp = 0.1 * s + 0.0052 * Math.max(s - 4, 0) ** 2;
    y = -3.05 * (1 - Math.exp((-ramp / 3.05) * 1.12)) + 0.1 * Math.exp(-(((s - 8.5) / 2.2) ** 2));
  }
  return y + 0.04 * noise(x * 0.42 + 2.2, z * 0.42) * Math.exp(-Math.abs(d) / 7) + 0.012 * noise(x * 0.9 + 31, z * 0.9);
}

/** The undisturbed island on the grid, worked out once. */
let untouched: Float32Array | null = null;
function rest(): Float32Array {
  if (untouched) return untouched;
  const n = CELLS + 1;
  untouched = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) untouched[j * n + i] = island(i * CELL - DOMAIN / 2, j * CELL - DOMAIN / 2);
  return untouched;
}

export class MockWorld implements InteractionWorld {
  readonly cells = CELLS;
  readonly sand = new Float32Array((CELLS + 1) * (CELLS + 1));
  readonly bodies: MockBody[] = [];
  readonly prints: SandStamp[] = [];
  time = 0;
  held: number | null = null;
  /** How deep the hand last meant to press the held body into the sand, see InteractionWorld.hold. */
  press = 0;
  /** Sand cells that changed since the renderer looked, as rows [first, last]. */
  dirty: [number, number] | null = null;
  /**
   * Most questions of one frame. The real physics answers 32 different points and 4 rays per
   * frame at full resolution; points closer together than a centimetre count once.
   */
  readonly most = { points: 0, rays: 0, picks: 0, moves: 0 };
  private readonly asked = { points: [] as [number, number][], rays: 0, picks: 0, moves: 0 };
  waves: boolean;
  private target: Vec3 | null = null;
  private readonly pull: Vec3 = { x: 0, y: 0, z: 0 };
  private aimed: Vec3 | null = null;
  private grip: Vec3 = { x: 0, y: 0, z: 0 };
  private turn = { yaw: 0, pitch: 0, yaw0: 0, pitch0: 0 };
  /** 0..1: how hard the hands pull at what does not follow, as Physics.strain tells it. */
  strain = 0;
  private hung = 0;

  constructor(readonly options: MockOptions = {}) {
    this.waves = options.waves ?? true;
    if (options.flat !== undefined) this.sand.fill(options.flat);
    else this.sand.set(rest());
    if (options.pail) this.standPail();
    if (options.bodies === false) return;
    this.add('sphere', 0.11, -2.2, -1.2);
    this.add('sphere', 0.045, -2.9, -0.7);
    this.add('sphere', 0.06, -1.5, -0.4);
    this.add('sphere', 0.15, -0.4, -2.2);
    this.add('sphere', 0.13, 0.9, -4.4);
    this.add('box', { x: 0.17, y: 0.1, z: 0.12 }, -3.4, -2.0, { yaw: 0.5 });
    this.add('box', { x: 0.1, y: 0.07, z: 0.13 }, -0.9, -1.0, { yaw: 1.2 });
    this.add('sphere', 0.4, 1.6, -0.6);
    this.add('sphere', 0.95, 4.2, -3.4, { fixed: true, sink: 0.35 });
    this.add('sphere', 1.35, 7.4, -5.2, { fixed: true, sink: 0.45 });
    this.add('box', { x: 0.8, y: 0.17, z: 0.6 }, -6.2, -0.4, { fixed: true, sink: 0, yaw: 0.3 });
    this.add('box', { x: 0.7, y: 0.5, z: 0.7 }, -8.6, 1.4, { fixed: true, sink: 0, yaw: 0.1 });
    this.add('box', { x: 0.7, y: 0.17, z: 0.5 }, -8.4, 0.2, { fixed: true, sink: 0, yaw: 0.1 });
  }

  add(kind: MockBody['kind'], size: number | Vec3, x: number, z: number, o: { fixed?: boolean; sink?: number; yaw?: number; y?: number } = {}): MockBody {
    const half = typeof size === 'number' ? { x: size, y: size, z: size } : size;
    const volume = kind === 'box' ? 8 * half.x * half.y * half.z : (4 / 3) * Math.PI * half.x ** 3;
    const b: MockBody = {
      id: this.bodies.length, kind, half, radius: kind === 'box' ? Math.hypot(half.x, half.y, half.z) : half.x, mass: kind === 'ball' ? 0.12 : volume * 2650,
      fixed: o.fixed ?? false, p: { x, y: 0, z }, v: { x: 0, y: 0, z: 0 }, yaw: o.yaw ?? 0, pitch: 0,
    };
    b.p.y = o.y ?? this.height(x, z) + half.y - (o.sink ?? 0.3) * half.y;
    this.bodies.push(b);
    return b;
  }

  /** Like a reset of the app: the body of the bucket leaves the world. */
  resetPail: () => void = () => {};

  private standPail(): void {
    let placed: PailPlacement | null = null;
    const pail = {
      placePail: (p: PailPlacement): number => { placed = { ...p, bottom: { ...p.bottom }, axis: { ...p.axis }, side: { ...p.side } }; return 1000; },
      pailPose: (_id: number, out: PailBodyPose): boolean => {
        if (!placed) return false;
        Object.assign(out.bottom, placed.bottom);
        Object.assign(out.axis, placed.axis);
        Object.assign(out.side, placed.side);
        Object.assign(out.velocity, { x: 0, y: 0, z: 0 });
        return true;
      },
      weighPail: (): void => {},
      liftPail: (): void => { placed = null; },
    };
    Object.assign(this, pail);
    this.resetPail = () => { placed = null; };
  }

  // --- Ground -----------------------------------------------------------------

  height(x: number, z: number): number {
    const n = CELLS + 1;
    const fx = clamp((x + DOMAIN / 2) / CELL, 0, CELLS - 0.001), fz = clamp((z + DOMAIN / 2) / CELL, 0, CELLS - 0.001);
    const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j, S = this.sand;
    return (S[j * n + i] * (1 - u) + S[j * n + i + 1] * u) * (1 - v) + (S[(j + 1) * n + i] * (1 - u) + S[(j + 1) * n + i + 1] * u) * v;
  }

  /** Surface of the sea, see `seaNode` in scene.ts for the same formula on the GPU. */
  sea(x: number, z: number, t = this.time): number {
    if (!this.waves) return 0;
    return 0.11 * Math.sin(0.62 * z + 0.06 * x - 0.97 * t) + 0.035 * Math.sin(1.7 * z - 0.9 * x - 2.1 * t) + 0.02 * Math.sin(2.9 * x + 1.1 * z + 2.6 * t);
  }

  sample(x: number, z: number): GroundSample {
    const { points } = this.asked;
    if (!points.some(([a, b]) => Math.abs(a - x) + Math.abs(b - z) < 0.01)) points.push([x, z]);
    return this.ground(x, z);
  }

  private ground(x: number, z: number): GroundSample {
    const e = 0.06;
    const sand = this.height(x, z), sea = this.sea(x, z);
    const depth = Math.max(0, sea - sand);
    const wave = this.waves ? 0.11 * Math.sin(0.62 * z + 0.06 * x - 0.97 * this.time) : 0;
    return {
      level: depth > 0 ? sea : sand, depth, flowX: 0, flowZ: depth > 0 ? wave * Math.sqrt(GRAVITY / Math.max(0.2, depth)) : 0, sand,
      slopeX: (this.height(x + e, z) - this.height(x - e, z)) / (2 * e), slopeZ: (this.height(x, z + e) - this.height(x, z - e)) / (2 * e),
      moisture: clamp(1.05 - smooth(0.05, 0.55, sand), 0.08, 1), foam: 0, breaking: 0,
    };
  }

  pickGround(o: Vec3, d: Vec3, far: number): GroundHit | null {
    this.asked.rays++;
    const at = (t: number): [number, number] => {
      const x = o.x + d.x * t, z = o.z + d.z * t;
      const inside = Math.max(Math.abs(x), Math.abs(z)) < DOMAIN / 2;
      return [inside ? this.height(x, z) : -8, this.sea(x, z)];
    };
    const [s0, w0] = at(0);
    const under = w0 > s0 && o.y < w0;
    const hits = (t: number): 0 | 1 | 2 => {
      const y = o.y + d.y * t;
      const [s, w] = at(t);
      if (y < s) return 1;
      return w > s && (under ? y > w : y < w) ? 2 : 0;
    };
    let a = 0;
    for (let t = 0.05; t < far; t += 0.05 + 0.012 * t) {
      if (!hits(t)) { a = t; continue; }
      let b = t;
      for (let i = 0; i < 16; i++) { const m = (a + b) / 2; if (hits(m)) b = m; else a = m; }
      const kind = hits(b) === 2 ? 'water' : 'sand';
      const x = o.x + d.x * b, z = o.z + d.z * b;
      const s = this.ground(x, z);
      const n = kind === 'sand' ? 1 / Math.hypot(s.slopeX, 1, s.slopeZ) : 1;
      return { point: { x, y: o.y + d.y * b, z }, normal: kind === 'sand' ? { x: -s.slopeX * n, y: n, z: -s.slopeZ * n } : { x: 0, y: 1, z: 0 }, kind, depth: s.depth, distance: b };
    }
    return null;
  }

  brush(b: SandBrush, dt: number): void {
    const n = CELLS + 1;
    const r = Math.max(b.radius, CELL * 1.1);
    const steps = Math.max(1, Math.ceil(Math.hypot(b.dx ?? 0, b.dz ?? 0) / (r * 0.4)));
    for (let k = 0; k < steps; k++) {
      const cx = b.x - (b.dx ?? 0) * (k / steps), cz = b.z - (b.dz ?? 0) * (k / steps);
      const i0 = Math.floor((cx - r + DOMAIN / 2) / CELL), j0 = Math.floor((cz - r + DOMAIN / 2) / CELL), m = Math.ceil((2 * r) / CELL) + 1;
      for (let j = Math.max(0, j0); j <= Math.min(CELLS, j0 + m); j++) for (let i = Math.max(0, i0); i <= Math.min(CELLS, i0 + m); i++) {
        const x = i * CELL - DOMAIN / 2, z = j * CELL - DOMAIN / 2;
        const w = 1 - smooth(0.25, 1, Math.hypot(x - cx, z - cz) / r);
        if (w <= 0) continue;
        const c = j * n + i;
        if (b.mode === 'dig') this.sand[c] -= (b.strength * w * dt) / steps;
        else if (b.mode === 'pour') this.sand[c] += (b.strength * w * dt) / steps;
        else if (b.mode !== 'smooth') {
          const floor = (this.options.flat ?? rest()[c]) - b.strength * w;
          this.sand[c] = Math.min(this.sand[c], Math.max(floor, this.sand[c] - 0.5 * dt * w));
        }
      }
      this.dirty = this.dirty ? [Math.min(this.dirty[0], j0), Math.max(this.dirty[1], j0 + m)] : [j0, j0 + m];
    }
  }

  // --- Bodies -------------------------------------------------------------------

  pickBody(o: Vec3, d: Vec3, far: number): BodyHit | null {
    this.asked.picks++;
    let best: BodyHit | null = null;
    for (const b of this.bodies) {
      const cx = b.p.x - o.x, cy = b.p.y - o.y, cz = b.p.z - o.z;
      const along = cx * d.x + cy * d.y + cz * d.z;
      const miss = cx * cx + cy * cy + cz * cz - along * along;
      if (miss > b.radius * b.radius || along + b.radius < 0 || along - b.radius > (best?.distance ?? far)) continue;
      let t: number;
      if (b.kind !== 'box') t = along - Math.sqrt(b.radius * b.radius - miss);
      else t = this.box(b, o, d);
      if (!(t > 0) || t > (best?.distance ?? far)) continue;
      best = { body: b.id, point: { x: o.x + d.x * t, y: o.y + d.y * t, z: o.z + d.z * t }, distance: t, mass: b.mass, radius: b.radius, grabbable: !b.fixed && b.mass <= MAX_DRAG };
    }
    return best;
  }

  /** Slab test in the axes of a box that is turned about the vertical. */
  private box(b: MockBody, o: Vec3, d: Vec3): number {
    const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
    const x = o.x - b.p.x, y = o.y - b.p.y, z = o.z - b.p.z;
    const p = [c * x - s * z, y, s * x + c * z], q = [c * d.x - s * d.z, d.y, s * d.x + c * d.z], h = [b.half.x, b.half.y, b.half.z];
    let near = -Infinity, far = Infinity;
    for (let k = 0; k < 3; k++) {
      if (Math.abs(q[k]) < 1e-9) { if (Math.abs(p[k]) > h[k]) return NaN; continue; }
      const t1 = (-h[k] - p[k]) / q[k], t2 = (h[k] - p[k]) / q[k];
      near = Math.max(near, Math.min(t1, t2));
      far = Math.min(far, Math.max(t1, t2));
    }
    return near <= far ? near : NaN;
  }

  grab(id: number, point: Vec3): boolean {
    const b = this.bodies[id];
    if (!b || b.fixed || b.mass > MAX_DRAG) return false;
    this.held = id;
    this.strain = this.hung = 0;
    this.grip = { x: point.x - b.p.x, y: point.y - b.p.y, z: point.z - b.p.z };
    this.turn = { yaw: 0, pitch: 0, yaw0: b.yaw, pitch0: b.pitch };
    this.target = this.aimed = null;
    return true;
  }

  hold(target: Vec3, yaw: number, pitch: number, press = 0): void {
    this.target = { ...target };
    this.press = press;
    this.turn.yaw = yaw;
    this.turn.pitch = pitch;
  }

  release(velocity?: Vec3): void {
    const b = this.held === null ? null : this.bodies[this.held];
    this.held = null;
    this.strain = 0;
    if (b && velocity) b.v = { ...velocity };
    this.thrown = velocity ? { ...velocity } : null;
  }
  /** Velocity of the latest release, null after putting something down. */
  thrown: Vec3 | null = null;

  spawnBall(position: Vec3, velocity: Vec3): number {
    const b = this.add('ball', 0.2, position.x, position.z, { y: position.y });
    b.v = { ...velocity };
    return b.id;
  }

  /** `from` lies between the feet. Horizontal slide, step up to 0.38 m, stand on stones. */
  moveVisitor(from: Vec3, d: Vec3, radius: number, height: number): Vec3 {
    this.asked.moves++;
    const at = { x: from.x + d.x, y: from.y + d.y, z: from.z + d.z };
    for (let pass = 0; pass < 3; pass++) {
      for (const b of this.bodies) {
        if (b.id === this.held || b.mass < LIGHT) continue;
        if (Math.hypot(at.x - b.p.x, at.z - b.p.z) > b.radius + radius) continue;
        if (at.y > b.p.y + b.half.y + 0.02 || at.y + height < b.p.y - b.half.y) continue;
        this.resolve(b, at, from, radius, height);
      }
    }
    return { x: at.x - from.x, y: at.y - from.y, z: at.z - from.z };
  }

  private resolve(b: MockBody, at: Vec3, from: Vec3, radius: number, height: number): void {
    // Closest point of the body to the axis of the capsule, at the height of its lower ball.
    const low = at.y + radius, high = Math.max(low, at.y + height - radius);
    const y = clamp(b.p.y, low, high);
    let nx: number, ny: number, nz: number, gap: number;
    if (b.kind === 'box') {
      const c = Math.cos(b.yaw), s = Math.sin(b.yaw);
      const x = at.x - b.p.x, z = at.z - b.p.z;
      const lx = c * x - s * z, lz = s * x + c * z;
      const qx = clamp(lx, -b.half.x, b.half.x), qz = clamp(lz, -b.half.z, b.half.z), qy = clamp(y - b.p.y, -b.half.y, b.half.y);
      const ex = lx - qx, ez = lz - qz, ey = y - b.p.y - qy;
      const l = Math.hypot(ex, ey, ez);
      if (l < 1e-6) { nx = 0; ny = 1; nz = 0; gap = -(b.half.y - (at.y - b.p.y)); }
      else { nx = (c * ex + s * ez) / l; ny = ey / l; nz = (-s * ex + c * ez) / l; gap = l - radius; }
    } else {
      const x = at.x - b.p.x, z = at.z - b.p.z, h = y - b.p.y;
      const l = Math.max(1e-6, Math.hypot(x, h, z));
      nx = x / l; ny = h / l; nz = z / l; gap = l - radius - b.radius;
    }
    if (gap >= 0) return;
    if (ny > CLIMB) { at.y -= gap / Math.max(ny, 0.3); return; }
    const top = b.p.y + (b.kind === 'box' ? b.half.y : Math.sqrt(Math.max(0, b.radius ** 2 - Math.min(b.radius, Math.max(0, Math.hypot(at.x - b.p.x, at.z - b.p.z) - radius * 0.6)) ** 2)));
    if (top - Math.max(from.y, at.y) <= AUTOSTEP && top > at.y) { at.y = top; return; }
    const flat = Math.max(0.2, Math.hypot(nx, nz));
    at.x -= (gap * nx) / flat;
    at.z -= (gap * nz) / flat;
  }

  // --- Time -----------------------------------------------------------------------

  step(dt: number): void {
    const { asked, most } = this;
    most.points = Math.max(most.points, asked.points.length);
    for (const k of ['rays', 'picks', 'moves'] as const) { most[k] = Math.max(most[k], asked[k]); asked[k] = 0; }
    asked.points.length = 0;
    // The arm knows how fast the hand moves, like the real physics.
    for (const a of ['x', 'y', 'z'] as const) this.pull[a] = this.target && this.aimed ? (this.target[a] - this.aimed[a]) / dt : 0;
    this.aimed = this.target && { ...this.target };
    this.left = dt;
    const n = Math.max(1, Math.ceil(dt * 120));
    for (let i = 0; i < n; i++) this.integrate(dt / n);
  }

  private left = 0;

  private integrate(h: number): void {
    this.time += h;
    this.left -= h;
    for (const b of this.bodies) {
      if (b.fixed) continue;
      if (b.id === this.held && this.target) { this.carry(b, h); continue; }
      b.v.y -= GRAVITY * h;
      const sea = this.sea(b.p.x, b.p.z), sand = this.height(b.p.x, b.p.z);
      const wet = sea > sand ? clamp((sea - (b.p.y - b.half.y)) / (2 * b.half.y), 0, 1) : 0;
      if (wet > 0) {
        b.v.y += (GRAVITY * wet * (b.kind === 'ball' ? 6 : 0.38)) * h;
        const drag = Math.exp(-wet * (b.kind === 'ball' ? 4 : 1.6) * h);
        b.v.x *= drag; b.v.y *= drag; b.v.z *= drag;
      }
      b.p.x += b.v.x * h; b.p.y += b.v.y * h; b.p.z += b.v.z * h;
      const rest = this.height(b.p.x, b.p.z) + b.half.y * (b.kind === 'ball' ? 1 : 0.72);
      if (b.p.y < rest) {
        b.p.y = rest;
        if (b.v.y < 0) b.v.y *= b.kind === 'ball' ? -0.55 : 0;
        const grip = Math.exp(-(b.kind === 'ball' ? 0.8 : 9) * h);
        b.v.x *= grip; b.v.z *= grip;
      }
      for (const o of this.bodies) {
        if (o === b || (o.id === this.held)) continue;
        const dx = b.p.x - o.p.x, dy = b.p.y - o.p.y, dz = b.p.z - o.p.z;
        const reach = Math.min(b.radius, b.half.y * 1.3) + (o.kind === 'box' ? Math.min(o.half.x, o.half.y, o.half.z) : o.radius);
        const l = Math.hypot(dx, dy, dz);
        if (l >= reach || l < 1e-6) continue;
        const k = (reach - l) / l;
        b.p.x += dx * k; b.p.y += dy * k; b.p.z += dz * k;
        const into = (b.v.x * dx + b.v.y * dy + b.v.z * dz) / l;
        if (into < 0) { b.v.x -= (into * dx) / l; b.v.y -= (into * dy) / l; b.v.z -= (into * dz) / l; }
      }
      if (Math.hypot(b.v.x, b.v.y, b.v.z) < 0.02 && b.p.y <= rest + 1e-4) b.v = { x: 0, y: 0, z: 0 };
    }
  }

  /** Critically damped, like the arm of the real physics with a light load. */
  private carry(b: MockBody, h: number): void {
    const { target, turn } = this;
    if (!target) return;
    if (b.mass > MAX_LIFT) { this.drag(b, h, target); return; }
    const w = 28 / (1 + b.mass / 13) ** 0.6;
    const k = 1 / (1 + 2 * w * h + w * w * h * h);
    for (const a of ['x', 'y', 'z'] as const) {
      const e = target[a] - this.pull[a] * this.left - this.grip[a] - b.p[a];
      b.v[a] = (b.v[a] + h * (w * w * e + 2 * w * this.pull[a])) * k;
      b.p[a] += b.v[a] * h;
    }
    const spin = 1 - Math.exp(-18 * h);
    // The grabbed point turns with the body.
    const before = b.yaw;
    b.yaw += (turn.yaw0 + turn.yaw - b.yaw) * spin;
    b.pitch += (turn.pitch0 + turn.pitch - b.pitch) * spin;
    const c = Math.cos(b.yaw - before), s = Math.sin(b.yaw - before);
    this.grip = { x: c * this.grip.x + s * this.grip.z, y: this.grip.y, z: -s * this.grip.x + c * this.grip.z };
    const floor = this.height(b.p.x, b.p.z) + b.half.y * 0.72;
    if (b.p.y < floor) { b.p.y = floor; b.v.y = Math.max(0, b.v.y); }
  }

  /** Too heavy to lift: it slides after the hand along the ground, slowly, or not at all when stuck. */
  private drag(b: MockBody, h: number, target: Vec3): void {
    const ex = target.x - this.grip.x - b.p.x, ez = target.z - this.grip.z - b.p.z;
    const far = Math.hypot(ex, target.y - this.grip.y - b.p.y, ez);
    this.hung = far > REACH ? this.hung + h : 0;
    const want = b.stuck ? clamp((far - 0.35) / (REACH - 0.35), 0, 1) : 0;
    this.strain += (Math.max(want, this.hung / PATIENCE) - this.strain) * (1 - Math.exp(-h / 0.18));
    if (!b.stuck) {
      const k = 1 - Math.exp(-4 * h);
      b.p.x += ex * k;
      b.p.z += ez * k;
      b.p.y = this.height(b.p.x, b.p.z) + b.half.y * 0.72;
    }
    if (this.hung >= PATIENCE) this.release();
  }
}
