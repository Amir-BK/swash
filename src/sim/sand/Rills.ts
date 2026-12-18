/**
 * Rills that poured water digs on a sandy slope.
 *
 * On a slope the sheet that leaves the spot where a stream lands does not stay a sheet: it gathers into a few
 * threads, deeper and faster than the film between them. Because the sand a flow carries grows faster than the
 * flow (Govers 1990: with the unit stream power S u), each thread deepens the low ground it follows and draws
 * more water into it (Smith and Bretherton 1972). The water solver's cells are as wide as such a rill, so it
 * cannot form them by itself: the threads are kept here as lines of nodes and cut into the sand as pieces of the
 * `rill` tool (shapes.wgsl), and the fine relief draws them sharp. The water stays in the solver, which runs it
 * down as a sheet, darkens the sand, lets it soak in and follows the rills once they are cut.
 *
 * Where they start. A pour never holds still: as the bucket tips, the stream is thrown farther, and the hands
 * still carry it towards the spot. A stream that sweeps over the sand spreads its water thin and only wets it.
 * So a source follows the stream until enough water has come down there (or the stream comes to rest, fades,
 * or has poured for LATEST), then it anchors: its threads start where the stream lands at that moment, at the
 * lower edge of the hollow it digs. From then on, water that lands uphill of the heads runs down to them as a
 * sheet, the later and the less the farther it has to go; water that lands elsewhere opens a source of its own.
 *
 * Per thread and frame, from its head down to its tip:
 * - Water: a share of the stream, less what soaks in on the way, with the intake of the ground water model
 *   (sandsim_exchange in common.wgsl): 2.6 mm/s into dry sand, 1.1 mm/s into damp sand, over SOAK across.
 * - Flow: Manning in a channel WIDTH wide; depth and speed from discharge and the fall of its bed.
 * - Detachment as in the rill model of WEPP (Nearing et al. 1989): KR (tau - tau_c) (1 - G / Tc), with the bed
 *   shear tau = rho g h S and the critical shear of 0.3 mm sand (Shields 0.05).
 * - Transport capacity Tc after Govers (1990) for sand of 0.25 mm. A load above it settles at the fall velocity
 *   of the grains: first back into the rill, the rest goes on with the water and lies in the fan at its end.
 * - The fall of the bed includes what has been cut: a node that is deeper than the next one runs flat and stops
 *   deepening, the one above it gets steeper. So a rill deepens along its whole length and stays smooth.
 * - What the water still carries where it runs out lies down there as a small fan: the sand is balanced.
 * - A thread that runs into another ends there; its water runs on in the other one, its load goes to that fan.
 * The tip advances with the front of the water in the solver, downhill and with the flow, meandering a little.
 * A later pour whose water runs into the heads of the rills of an earlier one deepens and lengthens them.
 */
import type { GroundSample, SandBrush } from '../../app/contracts.ts';

/** Sand that a piece of the `rill` tool of radius 1 and depth 1 takes out per metre: the integral of (1 - r^2)^2 across. */
export const RILL_SECTION = 16 / 15;
/** The same over a disc of radius 1: the two round ends of a fan together. */
const RILL_ENDS = Math.PI / 3;
/** Resets of the sand, counted by SandNext.reset(): the rills cut before are gone with them. */
export const sandResets = { count: 0 };

/** Length of a piece of a rill between two nodes, m. */
const STEP = 0.025;
/** Width of the channel the water of a thread runs in, and the half width of the cut profile (1 - r^2)^2, m. */
const WIDTH = 0.04;
const RADIUS = 0.02;
/** Width over which a thread loses water into the sand, m: the channel and the wet fringe beside it. */
const SOAK = 0.08;
const MANNING = 0.021;
/**
 * Bed taken out per second and pascal of shear above the critical one, m/(s Pa). Loose sand gives way as fast
 * as the flow can take it up, within its adaptation length q / ws: that gives about 1e-3 here. The farm soils
 * WEPP was measured on hold a hundred times better (1e-5).
 */
const KR = 1e-3;
const TAU_C = 0.25;
const RHO_G = 1000 * 9.81;
/** Fall velocity of 0.3 mm sand in water, m/s, and the pore space of the bed. */
const SETTLE = 0.04;
const PORES = 0.4;
/**
 * The tip runs ahead with the front of the water: at half the speed of the flow that reaches it, as a surge
 * on a bed that drinks, and never ahead of the water in the solver; at most FRONT m/s. The longest rill in nodes.
 */
const FRONT = 1;
const SURGE = 0.5;
const MOST = 48;
/** Less fall than this along the way, and the water spreads instead of running on. */
const FLAT = 0.02;
/** No rills below this fall of the hillside where the stream lands. */
const LEAST_SLOPE = 0.04;
/** Half the width of the stencil that measures the hillside around the spot, m: wider than the hollow the stream digs. */
const SPAN = 0.15;
/**
 * A source follows the stream (smoothed over FOLLOW s) and anchors once GATHER m³ have come down there, once
 * the stream has come to rest after REST m³ (it lands within CALM m of where it landed over the last HOLD s,
 * for SETTLED s), once its flow has fallen to FADE of the most it had, or after LATEST s; never before LOOK s,
 * when the probes have answered. Anchored, it measures the hillside where it stays for FRESH s more. A source
 * that has had no water for IDLE s before it anchored was swept over: dropped.
 */
const FOLLOW = 0.04;
const GATHER = 1.6e-3;
const REST = 4e-4;
const CALM = 0.08;
const HOLD = 0.2;
const SETTLED = 0.15;
const FADE = 0.5;
const LATEST = 0.8;
const LOOK = 0.1;
const FRESH = 0.08;
const IDLE = 0.1;
/** A source that is still looking takes the water that lands within JOIN m of it. */
const JOIN = 0.4;
/**
 * The water that lands uphill of the heads of an anchored source, within ABOVE m, or at most BELOW m below them,
 * runs down to them. Across the fall line it spreads SPREAD m per metre; beyond SIDE_IN m off its own line the
 * rills get less of it, beyond SIDE_OUT none. On the way it runs as a sheet SHEET_WIDE m wide, at the speed
 * that Manning gives it, and soaks into the sand under it.
 */
const ABOVE = 0.7;
const BELOW = 0.25;
const SPREAD = 0.3;
const SIDE_IN = 0.15;
const SIDE_OUT = 0.35;
const SHEET_WIDE = 0.25;
/** Water deeper than this where the stream lands is the sea or a pool: no rills. At the tip it ends the rill, m. */
const DEEP = 0.04;
const POOL = 0.015;
/** The front of the water in the solver: the probes see no film thinner than 1.2 mm, but sand under a film is soaked. */
const FILM = 0.0012;
const SOAKED = 0.85;
/** Water of the stream in m³/s from which on one, two or three threads run. */
const THREADS = [2e-4, 9e-4, 1.8e-3];
/**
 * Share of the stream in each thread: the middle one starts at the lowest point of the rim of the hollow, on
 * the fall line, and draws the most. The rest runs on as a sheet between them.
 */
const SHARES = [0.6, 0.15, 0.15];
/** Where threads start, across the fall line from where the stream lands, m, and how they turn outward, rad. */
const OFFSETS = [0, 0.08, -0.08];
const TURNS = [0, 0.35, -0.35];
/** Rills fed at once over all sources, and sources at once. */
const MOST_THREADS = 3;
const SOURCES = 3;
/** Distance downhill of the landing point where the threads start, inside the hollow the stream digs, m. */
const HEAD = 0.04;
/** Within this length of their head the threads cut through the rim of the hollow, whatever the ground there. */
const START = 0.12;
/**
 * The water of a later pour runs into the head of an old rill that lies at most AGAIN m beside the anchor and
 * from AGAIN m above to AGAIN_DOWN m below it, if the pour comes within REMEMBER seconds.
 */
const AGAIN = 0.15;
const AGAIN_DOWN = 0.4;
const REMEMBER = 600;
/** Threads closer than this run together, m. */
const MERGE = 0.03;
/**
 * Seconds over which the rills follow changes of the stream: the water is held for a moment in the hollow under
 * it, in the sheet on its way down and in the rills themselves, which drain in about their length over the speed
 * of their water (half a metre at 1 to 1.5 m/s).
 */
const LAG = 0.4;
/** Below this the stream has stopped, m³/s. */
const DRY = 2e-5;
/** Runs of pieces handed to the sand per frame, and the most pieces in one run. */
const PER_FRAME = 6;
const RUN = 4;
/** A fan is a low lobe, FAN_HIGH of its radius high and FAN_LONG radii long, within these radii, m. */
const FAN_HIGH = 0.15;
const FAN_LONG = 2;
const FAN_SHAPE = FAN_HIGH * (RILL_SECTION * FAN_LONG + RILL_ENDS);
const FAN_LEAST = 0.04;
const FAN_MOST = 0.2;
/**
 * Rills remembered for later pours. Once their own water has soaked in, for DRAINED s, water over one of them
 * is the sea: the waves fill and rework the rill, and it is forgotten. One is looked at per frame while no
 * stream runs.
 */
const KEEP = 9;
const DRAINED = 5;

interface Node {
  x: number;
  z: number;
  /** The piece from here to the next node: fall of the undisturbed ground along it, m/m. */
  slope: number;
  /** Water that soaks into the sand along it, m/s. */
  thirst: number;
  /** Cross-section taken out so far, m², and the part of it not yet handed to the sand (negative: filled back). */
  cut: number;
  due: number;
}

interface Thread {
  nodes: Node[];
  /** Heading of the tip, unit vector. */
  hx: number;
  hz: number;
  share: number;
  seed: number;
  /** Metres from the head to the tip, and how far the tip has moved past its last node. */
  arc: number;
  ahead: number;
  growing: boolean;
  /** Sand that the water carries to its end, m³, which lies down there as a fan; the farthest node the water has reached, and where it is. */
  fan: number;
  reach: number;
  endX: number;
  endZ: number;
  /** The water left at the end of the thread, m³/s. */
  rest: number;
  /** Next piece to hand to the sand. */
  cursor: number;
  /** Another thread that this one ran into, and the node of it where its water joins. */
  joined: Thread | null;
  joinAt: number;
  /** Sand out of the rill and laid down in fans so far, m³: the same once all is handed over. */
  cut: number;
  laid: number;
  /** World time when its water last ran. */
  used: number;
}

interface Source {
  /** Where the stream lands while the source follows it; once anchored, the spot the heads lie just below. */
  x: number;
  z: number;
  /** Water that reaches the heads, m³/s, smoothed over LAG, and the most of it so far. */
  flow: number;
  peak: number;
  /** Water on its way down to the heads: world time when it arrives, and m³. */
  coming: { at: number; volume: number }[];
  /** What landed in this frame while it follows the stream, m³ and where, and all it gathered so far. */
  landed: number;
  lx: number;
  lz: number;
  gathered: number;
  /** Where the stream landed over the last HOLD seconds. */
  cx: number;
  cz: number;
  /** Seconds since it began, since the stream came to rest, without water, and since it anchored. */
  age: number;
  calm: number;
  idle: number;
  since: number;
  /** It no longer follows the stream; the hillside where it stays is measured; rills run here. */
  anchored: boolean;
  ready: boolean;
  open: boolean;
  /** Gradient of the hillside, and the thirst of the sand there for the sheet that runs down to the heads. */
  gx: number;
  gz: number;
  thirst: number;
  threads: Thread[];
}

/** A rill as measured for tests: positions and lengths in m, depth of the cut profile in m, volumes in m³. */
export interface RillReport {
  head: [number, number];
  tip: [number, number];
  length: number;
  deepest: number;
  cut: number;
  laid: number;
  growing: boolean;
}

/** Water that a falling stream from the bucket brings to the sand, and the rills it digs. */
export class Rills {
  private readonly sources: Source[] = [];
  /** Rills of earlier pours, for a later pour to follow. */
  private readonly kept: Thread[] = [];
  private counter = 0;
  private time = 0;
  private epoch = -1;
  private watched = 0;
  /** The stream that reached the ground in this frame: m³ and where. */
  private landed = 0;
  private lx = 0;
  private lz = 0;

  /**
   * @param sample sand and water at a point, as the controls know them
   * @param brush hands a piece of work to the sand
   */
  constructor(private readonly sample: (x: number, z: number) => GroundSample, private readonly brush: (b: SandBrush) => void) {}

  /** Water of the stream that reached the ground in this frame: `volume` m³ around x, z. */
  land(x: number, z: number, volume: number): void {
    if (!(volume > 0) || !Number.isFinite(x + z)) return;
    this.landed += volume;
    this.lx += x * volume;
    this.lz += z * volume;
  }

  /** Every frame, also while no water lands. */
  update(dt: number): void {
    if (!(dt > 0)) return;
    this.time += dt;
    if (this.epoch !== sandResets.count) {
      // The sand was reset: the rills are gone, and what they still carried with them.
      this.epoch = sandResets.count;
      this.sources.length = 0;
      this.kept.length = 0;
    }
    if (this.landed > 0) this.take(this.lx / this.landed, this.lz / this.landed, this.landed, dt);
    this.landed = this.lx = this.lz = 0;
    for (let i = this.sources.length - 1; i >= 0; i--) {
      const s = this.sources[i];
      s.flow += (this.arrive(s) / dt - s.flow) * (1 - Math.exp(-dt / LAG));
      s.peak = Math.max(s.peak, s.flow);
      s.age += dt;
      if (!s.anchored) {
        this.follow(s, dt);
        // Swept over: the stream went on before enough came down here.
        if (s.idle > IDLE) { this.sources.splice(i, 1); continue; }
      } else if (!s.ready) this.look(s, dt);
      if (s.open && s.flow > THREADS[0]) this.start(s);
      for (const t of s.threads) this.run(t, s.flow, dt, s.threads);
      const ending = s.flow < DRY && s.coming.length === 0;
      this.hand(s, ending);
      if (ending && s.threads.every((t) => t.fan <= 0 && t.nodes.every((n) => n.due === 0))) {
        for (const t of s.threads) this.keep(t);
        this.sources.splice(i, 1);
      }
    }
    if (!this.sources.length && this.kept.length) this.watch();
  }

  /** The rills of the stream that is pouring and of earlier pours, for tests. */
  report(): RillReport[] {
    const all = [...this.sources.flatMap((s) => s.threads), ...this.kept];
    return all.map((t) => {
      const head = t.nodes[0], tip = t.nodes[t.nodes.length - 1];
      return {
        head: [head.x, head.z], tip: [tip.x, tip.z], length: (t.nodes.length - 1) * STEP,
        deepest: Math.max(...t.nodes.map(depth)), cut: t.cut, laid: t.laid, growing: t.growing,
      };
    });
  }

  /**
   * The water that landed in this frame goes to the source whose rills it runs into, or to the one that
   * follows the stream, or it opens a new source.
   */
  private take(x: number, z: number, volume: number, dt: number): void {
    let best: Source | null = null;
    let share = 0, way = 0;
    for (const s of this.sources) {
      if (!s.ready) continue;
      const ex = x - s.x, ez = z - s.z;
      if (!s.open) {
        // No rills here: the water only wets the sand, and it opens no other source nearby.
        if (Math.hypot(ex, ez) < JOIN) { best = s; share = 1; way = 0; break; }
        continue;
      }
      const fall = Math.hypot(s.gx, s.gz);
      const ux = s.gx / fall, uz = s.gz / fall;
      const up = ex * ux + ez * uz;
      const off = Math.abs(ex * uz - ez * ux) - SPREAD * Math.max(up, 0);
      if (up < -BELOW || up > ABOVE || off > SIDE_OUT) continue;
      const k = 1 - smoothstep(SIDE_IN, SIDE_OUT, off);
      if (!best || k > share) { best = s; share = k; way = Math.max(up, 0); }
    }
    if (!best) {
      for (const s of this.sources) if (!s.ready && Math.hypot(x - s.x, z - s.z) < JOIN) { best = s; share = 1; way = 0; break; }
    }
    if (!best) {
      if (this.sources.length >= SOURCES) return;
      best = {
        x, z, flow: 0, peak: 0, coming: [], landed: 0, lx: 0, lz: 0, gathered: 0, cx: x, cz: z, age: 0, calm: 0, idle: 0, since: 0,
        anchored: false, ready: false, open: false, gx: 0, gz: 0, thirst: thirst(0), threads: [],
      };
      this.sources.push(best);
      share = 1;
    }
    if (!best.anchored) {
      best.landed += volume;
      best.lx += x * volume;
      best.lz += z * volume;
      best.gathered += volume;
    }
    // On its way down the sheet loses what soaks into the sand under it.
    const volumeIn = share * Math.max(volume - best.thirst * SHEET_WIDE * way * dt, 0);
    if (!(volumeIn > 0)) return;
    const q = volume / dt / SHEET_WIDE;
    const fall = Math.max(Math.hypot(best.gx, best.gz), FLAT);
    const speed = Math.min(Math.max(q / Math.pow((q * MANNING) / Math.sqrt(fall), 0.6), 0.2), 1.5);
    best.coming.push({ at: this.time + way / speed, volume: volumeIn });
  }

  /** Water whose way down is over reaches the heads in this frame, m³. */
  private arrive(s: Source): number {
    let got = 0;
    for (let k = s.coming.length - 1; k >= 0; k--) {
      if (s.coming[k].at > this.time) continue;
      got += s.coming[k].volume;
      s.coming.splice(k, 1);
    }
    return got;
  }

  /** While it looks for its place, the source goes with the stream. */
  private follow(s: Source, dt: number): void {
    if (s.landed > 0) {
      const x = s.lx / s.landed, z = s.lz / s.landed;
      s.calm = Math.hypot(x - s.cx, z - s.cz) < CALM ? s.calm + dt : 0;
      const k = 1 - Math.exp(-dt / FOLLOW), slow = 1 - Math.exp(-dt / HOLD);
      s.x += (x - s.x) * k;
      s.z += (z - s.z) * k;
      s.cx += (x - s.cx) * slow;
      s.cz += (z - s.cz) * slow;
      s.idle = 0;
    } else s.idle += dt;
    s.landed = s.lx = s.lz = 0;
    // The probes answer a few frames late: the hillside is asked for all along.
    this.hillside(s);
    if (s.age < LOOK) return;
    if (s.gathered >= GATHER || (s.calm >= SETTLED && s.gathered >= REST) || s.flow < FADE * s.peak || s.age >= LATEST) s.anchored = true;
  }

  /** Anchored: the hillside where it stays, once the probes there have answered; and old rills that take the water. */
  private look(s: Source, dt: number): void {
    const c = this.hillside(s);
    s.since += dt;
    if (s.since < FRESH) return;
    s.ready = true;
    const fall = Math.hypot(s.gx, s.gz);
    s.open = c.depth < DEEP && fall >= LEAST_SLOPE;
    s.thirst = thirst(c.moisture);
    if (!s.open) return;
    // Old rills whose heads lie at the spot or below it take the water first, the deepest the most of it.
    const ux = s.gx / fall, uz = s.gz / fall;
    const old = this.kept.filter((t) => {
      const ex = t.nodes[0].x - s.x, ez = t.nodes[0].z - s.z;
      const down = -(ex * ux + ez * uz);
      return down >= -AGAIN && down <= AGAIN_DOWN && Math.abs(ex * uz - ez * ux) <= AGAIN && this.time - t.used <= REMEMBER;
    }).sort((a, b) => b.cut - a.cut).slice(0, SHARES.length);
    let hx = 0, hz = 0;
    for (const t of old) {
      this.kept.splice(this.kept.indexOf(t), 1);
      t.share = SHARES[s.threads.length];
      t.growing = t.nodes.length < MOST;
      t.joined = null;
      s.threads.push(t);
      hx += t.nodes[0].x;
      hz += t.nodes[0].z;
    }
    if (s.threads.length) {
      // The water runs to their heads now: the anchor moves to just above them.
      s.x = hx / s.threads.length + ux * HEAD;
      s.z = hz / s.threads.length + uz * HEAD;
    }
  }

  /** The gradient of the hillside around the source, over a wider stencil than the probes': the stream digs a hollow. */
  private hillside(s: Source): GroundSample {
    const c = this.sample(s.x, s.z);
    const e = this.sample(s.x + SPAN, s.z).sand, w = this.sample(s.x - SPAN, s.z).sand;
    const n = this.sample(s.x, s.z + SPAN).sand, b = this.sample(s.x, s.z - SPAN).sand;
    s.gx = (e - w) / (2 * SPAN);
    s.gz = (n - b) / (2 * SPAN);
    return c;
  }

  /** New threads as the stream grows: one, two, three, as long as not too many are fed at once. */
  private start(s: Source): void {
    let busy = 0;
    for (const o of this.sources) if (o !== s) busy += o.threads.length;
    const want = Math.min(THREADS.filter((q) => s.flow > q).length, MOST_THREADS - busy);
    if (s.threads.length >= want) return;
    const fall = Math.hypot(s.gx, s.gz);
    const dx = -s.gx / fall, dz = -s.gz / fall;
    const g = this.sample(s.x, s.z);
    while (s.threads.length < want) {
      const j = s.threads.length;
      const c = Math.cos(TURNS[j]), n = Math.sin(TURNS[j]);
      const x = s.x + dx * HEAD - dz * OFFSETS[j], z = s.z + dz * HEAD + dx * OFFSETS[j];
      s.threads.push({
        nodes: [{ x, z, slope: fall, thirst: thirst(g.moisture), cut: 0, due: 0 }],
        hx: dx * c - dz * n, hz: dz * c + dx * n, share: SHARES[j], seed: 2.39996 * ++this.counter,
        arc: 0, ahead: 0, growing: true, fan: 0, reach: 0, endX: x, endZ: z, rest: 0, cursor: 0, joined: null, joinAt: 0,
        cut: 0, laid: 0, used: this.time,
      });
    }
  }

  /** Water, cut and load down the thread, then the tip. */
  private run(t: Thread, flow: number, dt: number, all: Thread[]): void {
    const nodes = t.nodes;
    const n = nodes.length;
    let q = t.share * flow;
    let load = 0;
    let reach = n - 1;
    if (q > DRY) t.used = this.time;
    for (let k = 0; k < n - 1; k++) {
      const a = nodes[k];
      // The water of the rills that ran into this one runs on in it.
      for (const o of all) if (o.joined === t && Math.min(o.joinAt, n - 2) === k) q += o.rest;
      q -= a.thirst * SOAK * STEP;
      if (q <= 1e-7) { q = 0; reach = k; break; }
      // The bed falls from this node to the next by the ground and by what has been cut at both.
      const fall = Math.max(a.slope + (depth(nodes[k + 1]) - depth(a)) / STEP, 0.005);
      const h = Math.pow((q * MANNING) / (WIDTH * Math.sqrt(fall)), 0.6);
      const u = q / (WIDTH * h);
      const capacity = (govers(fall * u) * q) / (1 - PORES);
      const tau = RHO_G * h * fall;
      let e: number;
      if (load < capacity) e = KR * Math.max(tau - TAU_C, 0) * WIDTH * STEP * (1 - load / capacity);
      else e = -(load - capacity) * Math.min((STEP * SETTLE * WIDTH) / q, 1);
      load += e;
      let v = e * dt;
      if (v < 0) {
        // Settling sand fills the rill back where it was cut; the rest stays in the water and goes on to the fan.
        const back = Math.min(-v, Math.max(a.cut, 0) * STEP);
        v += back;
        a.cut -= back / STEP;
        a.due -= back / STEP;
        t.cut -= back;
        if (v < 0) t.fan -= v;
      } else {
        a.cut += v / STEP;
        a.due += v / STEP;
        t.cut += v;
      }
    }
    t.rest = q;
    // What is still carried goes on with the water to where it ends, or down the rill this one ran into. The
    // fan lies where the water has run farthest: as the stream dies away its water ends higher up, but the sand
    // it brought down before lies below the tip.
    if (reach >= t.reach) {
      t.reach = reach;
      t.endX = nodes[reach].x;
      t.endZ = nodes[reach].z;
    }
    if (load > 0) (t.joined ?? t).fan += load * dt;
    this.grow(t, dt);
  }

  /** The tip follows the water downhill. */
  private grow(t: Thread, dt: number): void {
    // Without water at the tip there is nothing to follow, and nothing to ask the probes.
    if (!t.growing || t.rest < 2e-6) return;
    const nodes = t.nodes;
    if (nodes.length >= MOST || t.joined) { t.growing = false; return; }
    const tip = nodes[nodes.length - 1];
    const g = this.sample(tip.x, tip.z);
    const near = t.arc < START;
    // A puddle or the sea ends it, but not the hollow under the stream that it starts in.
    if (!near && g.depth > POOL) { t.growing = false; return; }
    // Downhill, and with the water where it runs, meandering a little.
    let dx = -g.slopeX, dz = -g.slopeZ;
    const fall = Math.hypot(dx, dz);
    if (fall > 1e-4) { dx /= fall; dz /= fall; } else { dx = t.hx; dz = t.hz; }
    const f = Math.hypot(g.flowX, g.flowZ);
    if (g.depth > FILM && f > 0.05) { dx += (0.5 * g.flowX) / f; dz += (0.5 * g.flowZ) / f; }
    const turn = 0.2 * (Math.sin(9 * t.arc + t.seed) + 0.5 * Math.sin(23 * t.arc + 1.7 * t.seed));
    const c = Math.cos(turn), s = Math.sin(turn);
    let tx = dx * c - dz * s, tz = dz * c + dx * s;
    const tl = Math.hypot(tx, tz) || 1;
    tx /= tl;
    tz /= tl;
    const along = -(g.slopeX * t.hx + g.slopeZ * t.hz);
    // Flat or uphill the water spreads and stops; the fan lies there.
    if (!near && along < FLAT) { t.growing = false; return; }
    // The tip waits for the front of the water in the solver.
    if (!near && g.depth <= FILM && g.moisture < SOAKED) return;
    // It runs ahead over the ground not yet cut, with the speed of the water that reaches it there.
    const ground = Math.max(near ? Math.max(along, nodes[0].slope) : along, FLAT);
    const h = Math.pow((t.rest * MANNING) / (WIDTH * Math.sqrt(ground)), 0.6);
    const v = Math.min(FRONT, (SURGE * t.rest) / (WIDTH * h));
    const k = Math.min(1, (v * dt) / 0.05);
    let hx = t.hx + (tx - t.hx) * k, hz = t.hz + (tz - t.hz) * k;
    const l = Math.hypot(hx, hz) || 1;
    hx /= l;
    hz /= l;
    t.hx = hx;
    t.hz = hz;
    t.ahead += v * dt;
    while (t.ahead >= STEP && t.growing) {
      t.ahead -= STEP;
      const last = nodes[nodes.length - 1];
      // The piece that ends at the new node starts at the old tip: its fall and its thirst are measured there.
      last.slope = near ? Math.max(along, nodes[0].slope) : along;
      last.thirst = thirst(g.moisture);
      const x = last.x + hx * STEP, z = last.z + hz * STEP;
      nodes.push({ x, z, slope: last.slope, thirst: last.thirst, cut: 0, due: 0 });
      t.arc += STEP;
      const other = this.near(t, x, z);
      if (other) { t.joined = other.thread; t.joinAt = other.at; t.growing = false; }
      if (nodes.length >= MOST) t.growing = false;
    }
  }

  /** Another rill of the same stream close to x, z, and its node there; not one that has run into another. */
  private near(t: Thread, x: number, z: number): { thread: Thread; at: number } | null {
    for (const s of this.sources) {
      if (!s.threads.includes(t)) continue;
      for (const o of s.threads) {
        if (o === t || o.joined) continue;
        for (let k = 0; k < o.nodes.length; k++) {
          const n = o.nodes[k];
          if (Math.abs(n.x - x) < MERGE && Math.abs(n.z - z) < MERGE && Math.hypot(n.x - x, n.z - z) < MERGE) return { thread: o, at: k };
        }
      }
    }
    return null;
  }

  /**
   * Hands what was cut to the sand, a few straight runs of pieces per frame, and the fan once the water at the
   * tip stops. Each run takes out exactly what its pieces lost, each fan lays down exactly what came.
   */
  private hand(s: Source, ending: boolean): void {
    const threads = s.threads;
    if (!threads.length) return;
    let budget = PER_FRAME;
    const each = Math.max(1, Math.ceil(PER_FRAME / threads.length));
    for (const t of threads) {
      const nodes = t.nodes;
      const pieces = nodes.length - 1;
      let given = 0;
      for (let tried = 0; tried < pieces && given < each && budget > 0;) {
        const first = t.cursor % pieces;
        if (nodes[first].due === 0) { t.cursor = first + 1; tried++; continue; }
        // A straight run of pieces that all wait, the same way.
        const sign = Math.sign(nodes[first].due);
        let last = first;
        while (last + 1 < pieces && last + 1 - first < RUN && Math.sign(nodes[last + 1].due) === sign && straight(nodes, first, last + 2)) last++;
        const a = nodes[first], b = nodes[last + 1];
        const chord = Math.hypot(b.x - a.x, b.z - a.z);
        let volume = 0;
        for (let k = first; k <= last; k++) { volume += nodes[k].due * STEP; nodes[k].due = 0; }
        // A fill (negative) is drawn with round ends, see shapes.wgsl.
        const area = RILL_SECTION * RADIUS * chord + (volume < 0 ? RILL_ENDS * RADIUS * RADIUS : 0);
        if (chord > 1e-4) this.brush({ mode: 'rill', x: b.x, z: b.z, dx: b.x - a.x, dz: b.z - a.z, radius: RADIUS, strength: volume / area });
        t.cursor = last + 1;
        tried += last - first + 1;
        given++;
        budget--;
      }
      if (t.fan > 0 && (ending || !t.growing)) {
        // A low lobe that begins at the end of the water and reaches downhill. Its size is that of all the sand
        // it holds so far, so that what comes in later frames spreads it out instead of piling up a lump.
        const r = Math.min(Math.max(Math.cbrt((t.laid + t.fan) / FAN_SHAPE), FAN_LEAST), FAN_MOST);
        const length = FAN_LONG * r;
        const height = t.fan / (RILL_SECTION * r * length + RILL_ENDS * r * r);
        const x0 = t.endX + 0.3 * r * t.hx, z0 = t.endZ + 0.3 * r * t.hz;
        this.brush({ mode: 'rill', x: x0 + length * t.hx, z: z0 + length * t.hz, dx: length * t.hx, dz: length * t.hz, radius: r, strength: -height });
        t.laid += t.fan;
        t.fan = 0;
      }
    }
  }

  /** One kept rill per frame: has the sea come over it? */
  private watch(): void {
    this.watched = (this.watched + 1) % this.kept.length;
    const t = this.kept[this.watched];
    if (this.time - t.used < DRAINED) return;
    const middle = t.nodes[t.nodes.length >> 1];
    if (this.sample(middle.x, middle.z).depth > FILM) this.kept.splice(this.watched, 1);
  }

  private keep(t: Thread): void {
    if (t.nodes.length < 2) return;
    t.growing = false;
    t.joined = null;
    this.kept.push(t);
    if (this.kept.length > KEEP) this.kept.shift();
  }
}

/** Depth of the cut profile at a node, m. */
function depth(n: Node): number { return n.cut / (RILL_SECTION * RADIUS); }

/** Water that soaks into the sand under a thin film, m/s, as sandsim_exchange in common.wgsl reckons it. */
function thirst(moisture: number): number {
  return 0.0026 + (0.0011 - 0.0026) * smoothstep(0.1, 0.8, moisture);
}

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/**
 * Volume of sand per volume of water that a sheet or rill can carry at the unit stream power `power` = S u
 * in m/s, after Govers (1990) for sand of 0.25 mm: 0.0182 (100 S u - 0.4)^0.96, at most 0.3.
 */
function govers(power: number): number {
  return Math.min(0.0182 * Math.pow(Math.max(100 * power - 0.4, 0), 0.96), 0.3);
}

/** Do the nodes between `a` and `b` lie within 3 mm of the chord from a to b? */
function straight(nodes: Node[], a: number, b: number): boolean {
  if (b >= nodes.length) return false;
  const p = nodes[a], q = nodes[b];
  const ex = q.x - p.x, ez = q.z - p.z;
  const l = Math.hypot(ex, ez);
  if (l < 1e-6) return false;
  for (let k = a + 1; k < b; k++) {
    const off = Math.abs((nodes[k].x - p.x) * ez - (nodes[k].z - p.z) * ex) / l;
    if (off > 0.003) return false;
  }
  return true;
}
