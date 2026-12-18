/**
 * The law of damp sand on the CPU, with the same numbers as src/sim/sand/common.wgsl: how firm sand is,
 * how steep it stands and how damp the beach is below its surface. For the physics of hand-made balls
 * and for checks; docs/notes/sand-in-hand.md gives the sources.
 *
 * Packing w, -1..1: positive looser than the grown beach (1 poured), 0 grown, negative packed
 * (-0.4 patted, -0.6 a ball pressed by hand, -1 stamped).
 */

/** Unit weight of damp beach sand, N/m³. */
export const GAMMA = 16900;
/** tan of the angle of repose of dry sand (34°). */
export const REPOSE = 0.675;
/** Steeper than this (radians, 87°) a wall stands upright and does not slide at all. */
export const UPRIGHT = 1.5184;

const smoothstep = (a: number, b: number, v: number): number => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Capillary bridges, 0..1: rise quickly with the first water, then stay nearly flat. */
export const bond = (moisture: number): number => smoothstep(0.03, 0.2, moisture);

/** Apparent cohesion in Pa of sand that is neither saturated nor under water. */
export function cohesion(moisture: number, w: number): number {
  const f = w >= 0 ? 1 + (0.3 - 1) * Math.min(w, 1) : 1 + (2.5 - 1) * Math.min(-w, 1);
  return 1000 * bond(moisture) * f;
}

/** Steepest stable angle in radians of a bank `wall` metres high (Culmann), between the angle of repose and 89°. */
export function culmann(c: number, wall: number, repose = REPOSE): number {
  const phi = Math.atan(repose);
  if (c <= 1) return phi;
  const x = (Math.max(wall, 0) * GAMMA) / (4 * c * Math.cos(phi));
  const a = 1 + x * Math.sin(phi), b = x * Math.cos(phi);
  return Math.min(Math.max(Math.PI - Math.asin(Math.min(x / Math.hypot(a, b), 1)) - Math.atan2(b, a), phi), 1.5533);
}

/** Highest wall in metres that stands upright (87°) with cohesion c. */
export function upright(c: number, repose = REPOSE): number {
  let lo = 0, hi = 5;
  for (let i = 0; i < 40; i++) { const m = 0.5 * (lo + hi); if (culmann(c, m, repose) >= UPRIGHT) lo = m; else hi = m; }
  return lo;
}

/** Share of the pores filled with water at a height `above` the ground water, m (Hallin et al. 2023, drying branch). */
export const retained = (above: number): number => 0.0286 + 0.9714 * (1 + (3.5 * Math.max(above, 0)) ** 4.5) ** -0.42;

/** Moisture of the surface out of reach of the waves at a height `above` the ground water. */
export const band = (above: number): number =>
  Math.min(retained(above), 0.9 + (0.7 - 0.9) * smoothstep(0.015, 0.1, above)) * (1 - smoothstep(0.45, 0.9, above));

/**
 * Moisture of the sand a cut lays bare `dug` m below the undisturbed surface; above: of the cut, above0: of the surface, over the ground water.
 * Damp (at most 0.8) above the ground water, where its water is held under suction; soaked (1) below it.
 */
export function bare(above: number, above0: number, dug: number): number {
  const skin = 0.01 + 0.07 * smoothstep(0.3, 1.2, above0);
  return Math.max(Math.min(retained(above), 0.8), smoothstep(0, -0.05, above)) * smoothstep(skin, skin + 0.03, dug);
}

// ----------------------------------------------------------------------------
// Tools: the spade and the wall (docs/notes/sand-in-hand.md, 0e)
// ----------------------------------------------------------------------------

/**
 * Sand the spade takes per second, m³, for SandBrush.strength `strength` (m/s) and a spade of radius r:
 * as much as the old hole profile took at that depth rate in its middle, 1.5 r² per m/s. Times dt for one step.
 */
export const DIG_AREA = 1.5;
export const digVolume = (strength: number, radius: number, dt: number): number => strength * DIG_AREA * radius * radius * dt;

/**
 * Sand poured per second, m³, for SandBrush.strength `strength` (m/s) and a tool of radius r: π r² / 3 per m/s, as much
 * as the old peaked profile laid down. It runs down into a heap (sandsim_pourLevel in grid.wgsl). Times dt for one step.
 */
export const POUR_AREA = Math.PI / 3;
export const pourVolume = (strength: number, radius: number, dt: number): number => strength * POUR_AREA * radius * radius * dt;

/**
 * Steepest flank of a heap of poured sand, as the tangent of its angle: grains that land on it roll down until they
 * rest. Dry loose sand rests at 31° (the angle of repose of the slide, 0.675 less a tenth for loose sand), damp sand at
 * 42° (capillary bridges: Nowak et al. 2005, the maximum angle of stability of wet piles), soaked sand at half of that.
 * The same as sandsim_pourSlope in shapes.wgsl.
 */
export const pourSlope = (moisture: number): number => (0.6 + (0.9 - 0.6) * bond(moisture)) * (1 - 0.5 * smoothstep(0.84, 0.985, moisture));

/** The wall tool: its height as a share of its thickness (twice the tool radius), and the packing of its sand. */
export const WALL_HEIGHT = 1.5;
export const WALL_PACKING = 0.6;
/** Its sand is building sand: at least this damp, wherever it is drawn. */
export const WALL_MOISTURE = 0.3;

// ----------------------------------------------------------------------------
// Balls of sand (docs/notes/sand-in-hand.md, 3.4)
// ----------------------------------------------------------------------------

/** Below this moisture the hand gets no ball, only a handful that runs. */
export const BALL_MOISTURE = 0.08;
/** Radii of the twelve classes of a ball, m: 2.5 to 12 cm, each 1.153 times the one before. */
export const BALL_CLASSES: readonly number[] = Array.from({ length: 12 }, (_, i) => 0.025 * (0.12 / 0.025) ** (i / 11));
/** Growth of a ball while the hand keeps pressing, m/s. */
export const BALL_GROWTH = 0.024;
/** Packing of a ball: thrown by the shovel, pressed by hand, patted firm (see state.w). */
export const BALL_PACKING = { shovel: 0.2, hand: 0.6, patted: 1 } as const;

/** Class whose radius is closest to `radius`. */
export function ballClass(radius: number): number {
  let best = 0;
  for (let i = 1; i < BALL_CLASSES.length; i++) if (Math.abs(BALL_CLASSES[i] - radius) < Math.abs(BALL_CLASSES[best] - radius)) best = i;
  return best;
}

/** How well a ball of this moisture holds together, 0..1: dry sand runs, saturated sand slumps. */
export const ballHold = (moisture: number): number => bond(moisture) * (1 - 0.45 * smoothstep(0.85, 1, moisture));

/** Speed in m/s above which a ball bursts on stone (Braysh et al. 2024): loose 1.5, by hand 2.6, patted 3.4. */
export const rockSpeed = (moisture: number, packing: number): number => 0.8 + ballHold(moisture) * (0.7 + (2.6 - 0.7) * packing);

// ----------------------------------------------------------------------------
// A handful of dry sand (docs/notes/sand-in-hand.md, 3.1 and 5.3)
// ----------------------------------------------------------------------------

/** Bulk density of dry beach sand, kg/m³. */
export const BULK_DENSITY = 1500;
/** Most a hand holds of dry sand, m³ (0.3 l). */
export const HANDFUL = 0.3e-3;
/** The gap between the fingers, m: a closed hand and one opened with the alternate key. */
export const GAP_CLOSED = 0.016;
export const GAP_OPEN = 0.024;

/**
 * Flow of dry sand through an opening of width `gap` m, kg/s (Beverloo; Mankoc et al. 2007):
 * C ρb √g (D − k d)^2.5 with C 0.58, k 2.9 and grains of 0.3 mm. 77 g/s through 16 mm, 222 g/s through 24 mm.
 */
export const beverloo = (gap: number): number => 0.58 * BULK_DENSITY * Math.sqrt(9.81) * Math.max(gap - 2.9 * 0.0003, 0) ** 2.5;

/** Volume flow out of a hand, m³/s. */
export const outflow = (open: boolean): number => beverloo(open ? GAP_OPEN : GAP_CLOSED) / BULK_DENSITY;

/** A hand pressing on dry sand fills at this rate, m³/s: about as fast as a ball grows, a full handful in 0.7 s. */
export const HANDFUL_FILL = 0.45e-3;

/** Share of a thrown handful that leaves as dust on the way, at most, and how fast (per second). */
export const DUST_SHARE = 0.9;
export const DUST_RATE = 6;

/** On sand: slower than this a ball stays whole and lies where it landed. */
export const LIE_SPEED = 0.9;
/** On sand: faster than this a ball falls apart into a heap; between, it flattens into a lump. */
export const splashSpeed = (moisture: number, packing: number): number => 1.5 * rockSpeed(moisture, packing);
