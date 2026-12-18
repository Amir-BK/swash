/**
 * The cursor: a thin ring that lies on the ground and follows its shape, four
 * arcs on a stone, a dot for everything far away. Two small chevrons below the
 * arcs mark a stone that is too heavy to lift but can be pulled along; while the
 * hands strain at it, the arcs clench, tremble and turn warm. Drawn as SVG above
 * the canvas, so it stays sharp at any internal resolution and costs no GPU pass.
 */
import { WALL_HEIGHT } from '../../sim/sand/law.ts';
import type { InteractionWorld, Vec3 } from '../contracts.ts';
import { apparentPoint, type Lens } from './Lens.ts';
import { approach, clamp, distance, put, Spring, vec } from './motion.ts';
import type { Cursor, CursorKind } from './types.ts';

const NS = 'http://www.w3.org/2000/svg';
const POINTS = 36;
/** Places where the ground is asked; the ring between them is interpolated, because answers come from the GPU and are few. */
const SAMPLES = 12;
const CIRCLE = Array.from({ length: POINTS }, (_, i) => [Math.cos((2 * Math.PI * i) / POINTS), Math.sin((2 * Math.PI * i) / POINTS)] as const);
/** Every ring point is tested against stones once in so many frames. */
const CHECK_EVERY = 7;
/** Most stone tests in one frame for the cursor and the hands together; the cursor takes what the hands leave. */
const BUDGET = 18;

type Layer = 'ring' | 'core' | 'arcs' | 'pull' | 'dot' | 'charge' | 'pail' | 'arrow';
const LAYERS: Layer[] = ['ring', 'core', 'arcs', 'pull', 'dot', 'charge', 'pail', 'arrow'];
const ON_GROUND: ReadonlySet<CursorKind> = new Set<CursorKind>(['press', 'stir', 'dig', 'pour', 'groove', 'wall', 'go', 'scoop', 'tip', 'draw', 'hurl']);
/** How strongly each layer shows for each kind of cursor. */
const LOOK: Record<CursorKind, Partial<Record<Layer, number>>> = {
  none: {}, dot: { dot: 1 }, press: { ring: 1 }, stir: { ring: 0.8 }, dig: { ring: 1, core: 0.55 }, pour: { ring: 1, core: 0.55 }, groove: { ring: 1 }, wall: { ring: 1, core: 0.7 },
  grab: { arcs: 1 }, drag: { arcs: 1, pull: 1 }, heavy: { arcs: 0.42 }, carry: { arcs: 0.75 }, haul: { arcs: 0.75, pull: 0.85 },
  ball: { arcs: 0.9, dot: 0.9 }, go: { ring: 0.85, dot: 0.9 },
  scoop: { ring: 0.8, pail: 1 }, tip: { ring: 0.9, pail: 1 }, pail: { dot: 1, pail: 0.8 },
  take: { arcs: 1, pail: 0.9 }, away: { dot: 0.9, pail: 0.45, arrow: 0.9 },
  // The water orb: a ring on the water it draws from; the ring where the one in the hands comes down, and the point aimed at.
  draw: { ring: 0.9 }, hurl: { ring: 0.8, dot: 0.9 },
};
/** A dark line below the light one keeps the cursor readable on foam as well as on wet stone. */
const SHADE = 'rgba(6,22,30,.34)';
const LIGHT = 'rgba(255,255,255,.96)';
/** The light line at full strain: warm, like effort. */
const STRAINED = [255, 172, 104];
const WIDTH: Record<Layer, [number, number]> = { ring: [4.2, 1.5], core: [3.4, 1.1], arcs: [4.4, 1.7], pull: [4.2, 1.6], dot: [7.5, 4], charge: [5.2, 2.5], pail: [3.4, 1.3], arrow: [3.6, 1.4] };

interface Line { group: SVGGElement; paths: SVGPathElement[]; alpha: number; shown: string; d: string; colour: string }

export class CursorView {
  readonly element: SVGSVGElement;
  private readonly lines: Record<Layer, Line>;
  private alpha = 0;
  private readonly radius = new Spring(0.1);
  private readonly bracket = new Spring(18);
  /** Points of the ring and of the core that a stone hides, as found by the last test of each. */
  private readonly hidden = { ring: new Uint8Array(POINTS), core: new Uint8Array(POINTS) };
  private readonly sand = new Float64Array(SAMPLES);
  private readonly level = new Float64Array(SAMPLES);
  private frame = 0;
  private budget = BUDGET;
  private time = 0;
  private readonly screen = { x: 0, y: 0 };
  private readonly p = vec();
  private readonly q = vec();
  private box = '';
  /** Hidden by the visitor's choice (the setting 'cursor'): fades out like a cursor that has nothing to show. */
  off = false;
  /** The shake of the whole cursor as a CSS transform, '' at rest. */
  private moved = '';

  constructor(host: HTMLElement, private readonly world: InteractionWorld) {
    this.element = document.createElementNS(NS, 'svg');
    this.element.setAttribute('aria-hidden', 'true');
    this.element.style.cssText = 'position:fixed;pointer-events:none;overflow:hidden;fill:none;stroke-linecap:round;stroke-linejoin:round';
    this.lines = Object.fromEntries(LAYERS.map((name) => [name, this.line(name)])) as Record<Layer, Line>;
    host.after(this.element);
  }

  dispose(): void { this.element.remove(); }

  /** Position of the canvas in the window. */
  place(left: number, top: number, width: number, height: number): void {
    const box = `${left},${top},${width},${height}`;
    if (box === this.box) return;
    this.box = box;
    Object.assign(this.element.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
  }

  /**
   * `refused` (seconds left) shakes the whole cursor after a grip on something too heavy, or when a stone
   * slipped out of the hands. `asked` is the number of stone tests made for the hands in this frame; tests
   * the budget has no room for wait for a later frame.
   */
  update(dt: number, cursor: Cursor, lens: Lens, refused: number, asked = 0): void {
    this.budget = BUDGET - asked;
    this.time += dt;
    const fresh = this.alpha === 0;
    const visible = cursor.visible && !this.off;
    this.alpha += ((visible ? 1 : 0) - this.alpha) * approach(visible ? 22 : 9, dt);
    if (this.alpha < 0.005 && !visible) this.alpha = 0;
    const look = LOOK[cursor.kind];
    for (const name of LAYERS) {
      const line = this.lines[name];
      const goal = name === 'charge' ? (cursor.charge > 0.01 ? 1 : 0) : (look[name] ?? 0);
      if (fresh) line.alpha = goal;
      // What the hands just lost fades slowly enough to be seen shaking.
      line.alpha += (goal - line.alpha) * approach(goal > line.alpha ? 26 : refused > 0 ? 5 : 16, dt);
      if (line.alpha < 0.01 && goal === 0) line.alpha = 0;
    }
    // The whole cursor shakes, whatever it shows by then: after a slip the pointer is over sand at once.
    const shake = refused > 0 && this.alpha > 0 ? 3.2 * Math.sin(this.time * 58) * Math.min(1, refused * 5) : 0;
    const moved = Math.abs(shake) < 0.05 ? '' : `translate(${num(shake)}px,0)`;
    if (moved !== this.moved) { this.moved = moved; this.element.style.transform = moved; }
    if (this.alpha > 0) {
      if (ON_GROUND.has(cursor.kind)) this.ground(dt, cursor, lens, fresh);
      if (look.arcs) this.arcs(dt, cursor, lens, fresh);
      if (look.dot) this.draw('dot', `M${num(cursor.x)} ${num(cursor.y)}h.01`);
      if (cursor.charge > 0.01) this.draw('charge', arc(cursor.x, cursor.y, 19, -Math.PI / 2, -Math.PI / 2 + cursor.charge * 2 * Math.PI * 0.999));
      if (look.pail) this.draw('pail', pailGlyph(cursor.x, cursor.y, cursor.tilt ?? 0, cursor.fill ?? 0, this.time));
      if (look.arrow) this.draw('arrow', this.towards(cursor, lens));
    }
    for (const name of LAYERS) this.show(this.lines[name]);
  }

  private line(name: Layer): Line {
    const group = document.createElementNS(NS, 'g');
    group.style.display = 'none';
    const paths = [SHADE, LIGHT].map((colour, i) => {
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('stroke', colour);
      path.setAttribute('stroke-width', String(WIDTH[name][i]));
      group.append(path);
      return path;
    });
    this.element.append(group);
    return { group, paths, alpha: 0, shown: '', d: '', colour: LIGHT };
  }

  private show(line: Line): void {
    const a = this.alpha * line.alpha;
    const shown = a < 0.01 ? '' : a.toFixed(2);
    if (shown === line.shown) return;
    line.shown = shown;
    line.group.style.display = shown ? '' : 'none';
    if (shown) line.group.style.opacity = shown;
  }

  private draw(name: Layer, d: string): void {
    const line = this.lines[name];
    if (line.d === d) return;
    line.d = d;
    for (const p of line.paths) p.setAttribute('d', d);
  }

  /** A short arrow from the pointer towards `cursor.point`, on the screen or behind the visitor; nothing when it is right there. */
  private towards(cursor: Cursor, lens: Lens): string {
    const { screen, p } = this;
    const { eye } = lens;
    const at = cursor.point;
    let dx: number, dy: number;
    if (lens.project(at.x, at.y, at.z, screen)) {
      dx = screen.x - cursor.x;
      dy = screen.y - cursor.y;
      if (Math.hypot(dx, dy) < 40) return '';
    } else {
      // Behind the visitor: the point straight opposite lies on the side to turn to.
      put(p, 2 * eye.x - at.x, 2 * eye.y - at.y, 2 * eye.z - at.z);
      if (!lens.project(p.x, p.y, p.z, screen)) return '';
      dx = lens.width / 2 - screen.x;
      dy = lens.height / 2 - screen.y;
    }
    const l = Math.hypot(dx, dy);
    if (l < 1e-3) return '';
    dx /= l;
    dy /= l;
    const x0 = cursor.x + dx * 24, y0 = cursor.y + dy * 24, x1 = cursor.x + dx * 40, y1 = cursor.y + dy * 40;
    const bx = x1 - dx * 6, by = y1 - dy * 6, sx = -dy * 4.5, sy = dx * 4.5;
    return `M${num(x0)} ${num(y0)}L${num(x1)} ${num(y1)}M${num(bx + sx)} ${num(by + sy)}L${num(x1)} ${num(y1)}L${num(bx - sx)} ${num(by - sy)}`;
  }

  /** Turns the light line of a layer from white towards the warm colour of effort, `warm` 0..1. */
  private tint(name: Layer, warm: number): void {
    const line = this.lines[name];
    const k = Math.round(clamp(warm, 0, 1) * 20) / 20;
    const colour = k === 0 ? LIGHT : `rgba(${STRAINED.map((c) => Math.round(255 + (c - 255) * k)).join(',')},.96)`;
    if (colour === line.colour) return;
    line.colour = colour;
    line.paths[1].setAttribute('stroke', colour);
  }

  /** The ring of the tool, and for spade and heap a hint of the bowl or the dome it will leave. */
  private ground(dt: number, cursor: Cursor, lens: Lens, fresh: boolean): void {
    const { kind, point } = cursor;
    const goal = kind === 'go' ? clamp(0.026 * distance(lens.eye, point), 0.2, 1.4) : cursor.radius * (kind === 'stir' ? 1.4 : 1);
    if (fresh) this.radius.snap(goal);
    else this.radius.step(goal, 26, dt);
    const r = this.radius.value * (cursor.active ? 0.94 : 1);
    const { x, z } = point;
    const { world, sand, level } = this;
    for (let i = 0; i < SAMPLES; i++) {
      const [c, k] = CIRCLE[(i * POINTS) / SAMPLES];
      const g = world.sample(x + c * r, z + k * r);
      sand[i] = g.sand;
      level[i] = g.depth > 0 ? g.level : g.sand;
    }
    const centre = world.sample(x, z);
    const floating = kind === 'stir' || kind === 'scoop' || kind === 'draw' || ((kind === 'go' || kind === 'hurl') && centre.depth > 0.05);
    this.frame++;
    this.draw('ring', this.loop(point, lens, r, floating ? level : sand, 0, 1, floating, this.hidden.ring, 1));
    // The small inner circle is tested at every second point; the ones between take the safer answer of their neighbours.
    // The wall: the crown it will have, as high as WALL_HEIGHT says (src/sim/sand/law.ts).
    if (kind === 'dig' || kind === 'pour' || kind === 'wall') this.draw('core', this.loop(point, lens, r * 0.5, sand, centre.sand + (kind === 'dig' ? -0.2 : kind === 'wall' ? 2 * WALL_HEIGHT : 0.26) * r, kind === 'wall' ? 0 : 0.5, false, this.hidden.core, 2));
  }

  /**
   * A circle on sand or water as the visitor sees it, bent by the surface and cut
   * where stones hide it. Heights are those of the ring, mixed with `middle` by `share`.
   * Every `stride`-th point is tested against stones, each once in CHECK_EVERY frames.
   */
  private loop(at: Vec3, lens: Lens, r: number, heights: Float64Array, middle: number, share: number, floating: boolean, hidden: Uint8Array, stride: number): string {
    const { world, p, q, screen, level } = this;
    const { eye } = lens;
    const xs: number[] = [], ys: number[] = [];
    const ahead: boolean[] = [], visible: boolean[] = [];
    for (let i = 0; i < POINTS; i++) {
      put(p, at.x + CIRCLE[i][0] * r, middle * (1 - share) + share * round(heights, (i * SAMPLES) / POINTS), at.z + CIRCLE[i][1] * r);
      const surface = round(level, (i * SAMPLES) / POINTS);
      if (!floating && surface - p.y > 0.004) { apparentPoint(eye, p, surface, q); put(p, q.x, q.y, q.z); }
      if (i % stride === 0 && (i / stride + this.frame) % CHECK_EVERY === 0 && this.budget > 0) {
        this.budget--;
        const d = distance(eye, p);
        const hit = world.pickBody(eye, put(q, (p.x - eye.x) / d, (p.y - eye.y) / d, (p.z - eye.z) / d), d - 0.02);
        hidden[i] = hit && hit.body !== world.held ? 1 : 0;
      }
      ahead.push(lens.project(p.x, p.y, p.z, screen));
      xs.push(screen.x);
      ys.push(screen.y);
    }
    for (let i = 0; i < POINTS; i++) {
      const from = i - (i % stride);
      const covered = from === i ? hidden[i] : hidden[from] | hidden[(from + stride) % POINTS];
      visible.push(ahead[i] && !covered);
    }
    // Quadratic pieces between the middles of the edges round the corners off.
    let d = '';
    let open = false;
    for (let i = 0; i < POINTS; i++) {
      const j = (i + 1) % POINTS, k = (i + 2) % POINTS;
      if (!visible[i] || !visible[j] || !visible[k]) { open = false; continue; }
      if (!open) d += `M${num((xs[i] + xs[j]) / 2)} ${num((ys[i] + ys[j]) / 2)}`;
      open = true;
      d += `Q${num(xs[j])} ${num(ys[j])} ${num((xs[j] + xs[k]) / 2)} ${num((ys[j] + ys[k]) / 2)}`;
    }
    return d;
  }

  /**
   * Four arcs around the spot where the hand would take hold. They close in when it does, and while
   * the hands strain at a stone that does not follow they clench, tremble and turn warm.
   */
  private arcs(dt: number, cursor: Cursor, lens: Lens, fresh: boolean): void {
    const { kind, strain } = cursor;
    const size = cursor.radius / (lens.radiansPerPixel * Math.max(0.3, distance(lens.eye, cursor.point)));
    const goal = kind === 'carry' || kind === 'haul' ? 9 : kind === 'ball' ? 12 : clamp(0.42 * size, 13, 30);
    if (fresh) this.bracket.snap(goal);
    else this.bracket.step(goal, 24, dt);
    const t = this.time;
    const pulse = 0.7 + 0.3 * Math.sin(t * 19);
    const x = cursor.x + 3 * strain * Math.sin(t * 47);
    const y = cursor.y + 1.2 * strain * Math.sin(t * 61);
    const r = this.bracket.value * (1 - 0.38 * strain * pulse);
    const half = kind === 'ball' ? Math.PI / 4 + 1e-3 : 0.46;
    let d = '';
    for (let i = 0; i < 4; i++) {
      const a = Math.PI / 4 + (i * Math.PI) / 2;
      d += arc(x, y, r, a - half, a + half);
    }
    this.draw('arcs', d);
    this.tint('arcs', strain);
    if (kind !== 'drag' && kind !== 'haul') return;
    // Below the arcs, pointing towards the visitor: this one comes along only when pulled. Under strain
    // they stay where they are while the arcs clench, and pull apart.
    const gap = 5 + 7 * strain * pulse;
    const top = y + this.bracket.value + 6;
    this.draw('pull', chevron(x, top) + chevron(x, top + gap));
    this.tint('pull', strain);
  }
}

const num = (v: number): string => v.toFixed(1);

/** The small bucket beside the pointer, in pixels with y up from the middle of its bottom. */
const PAIL_SHAPE = [[-5, 0], [5, 0], [6.5, 14], [-6.5, 14]] as const;
const PAIL_AREA = 0.5 * (10 + 13) * 14;

/**
 * A small bucket below and right of the pointer, where it hides neither the spot nor the bucket in the hands:
 * tipped as far as that one, with its water level and, while it pours, drops falling from its lip.
 */
function pailGlyph(x: number, y: number, tilt: number, fill: number, time: number): string {
  const ox = x + 23, oy = y + 22;
  const c = Math.cos(tilt), s = Math.sin(tilt);
  const at = (px: number, py: number): string => {
    const sy = 7 - py;
    return `${num(ox + px * c - sy * s)} ${num(oy + px * s + sy * c)}`;
  };
  const [a, b, e, f] = PAIL_SHAPE;
  let d = `M${at(f[0], f[1])}L${at(a[0], a[1])}L${at(b[0], b[1])}L${at(e[0], e[1])}M${at(f[0], f[1])}Q${at(0, 23)} ${at(e[0], e[1])}`;
  if (fill > 0.01) {
    // The water stays level on the screen however the bucket is tipped.
    const ux = -s, uy = c;
    const ends: number[] = [];
    let lo = Infinity, hi = -Infinity;
    for (const [px, py] of PAIL_SHAPE) { lo = Math.min(lo, px * ux + py * uy); hi = Math.max(hi, px * ux + py * uy); }
    for (let i = 0; i < 16; i++) {
      const mid = 0.5 * (lo + hi);
      if (waterIn(ux, uy, mid, ends) < fill * PAIL_AREA) lo = mid;
      else hi = mid;
    }
    waterIn(ux, uy, 0.5 * (lo + hi), ends);
    if (ends.length === 4) d += `M${at(ends[0], ends[1])}L${at(ends[2], ends[3])}`;
  }
  if (tilt > 0.6 && fill > 0.003) {
    // Drops from the lower corner of the rim.
    const lx = ox + e[0] * c - (7 - e[1]) * s, ly = oy + e[0] * s + (7 - e[1]) * c;
    for (let k = 0; k < 3; k++) {
      const p = (time * 2.4 + k / 3) % 1;
      if (p < 0.12 || p > 0.94) continue;
      d += `M${num(lx + 3 * p)} ${num(ly + 2 + 13 * p * p)}h.01`;
    }
  }
  return d;
}

/** Area of the glyph's bucket below the line p·u = level; `ends` gets the two ends of that line inside it. */
function waterIn(ux: number, uy: number, level: number, ends: number[]): number {
  const poly: number[] = [];
  ends.length = 0;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = PAIL_SHAPE[i], [bx, by] = PAIL_SHAPE[(i + 1) % 4];
    const da = ax * ux + ay * uy - level, db = bx * ux + by * uy - level;
    if (da <= 0) poly.push(ax, ay);
    if ((da < 0) !== (db < 0)) {
      const k = da / (da - db);
      poly.push(ax + (bx - ax) * k, ay + (by - ay) * k);
      ends.push(ax + (bx - ax) * k, ay + (by - ay) * k);
    }
  }
  let area = 0;
  for (let i = 0; i < poly.length; i += 2) {
    const j = (i + 2) % poly.length;
    area += poly[i] * poly[j + 1] - poly[j] * poly[i + 1];
  }
  return Math.abs(area) / 2;
}

/** Smooth value between the samples of a closed ring (Catmull-Rom). */
function round(v: Float64Array, at: number): number {
  const n = v.length, i = Math.floor(at), t = at - i;
  const b = v[i % n];
  if (t === 0) return b;
  const a = v[(i + n - 1) % n], c = v[(i + 1) % n], d = v[(i + 2) % n];
  return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
}

/** A small V with its tip at the bottom. */
function chevron(x: number, y: number): string {
  return `M${num(x - 5.5)} ${num(y)}L${num(x)} ${num(y + 4.2)}L${num(x + 5.5)} ${num(y)}`;
}

function arc(x: number, y: number, r: number, from: number, to: number): string {
  const large = to - from > Math.PI ? 1 : 0;
  return `M${num(x + Math.cos(from) * r)} ${num(y + Math.sin(from) * r)}A${num(r)} ${num(r)} 0 ${large} 1 ${num(x + Math.cos(to) * r)} ${num(y + Math.sin(to) * r)}`;
}
