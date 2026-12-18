// Hand tools and feet as functions of position. Requires the SandTools struct.
//
// Every tool moves sand from one place to another: the integral of its height
// change over the plane is zero, except for `pour` and `rill`. The constants come
// from the closed integrals of the profiles. Main grid and detail field evaluate
// the same functions, so both show the same hole.
//
// O.item[3k]     stroke: start xz, end xz. foot: position, cos and sin of the heading
// O.item[3k + 1] radius (foot: length), amount in metres, kind, reach
// O.item[3k + 2] 1 = first frame of a stroke, seed, mirror (-1 left foot, 1 right foot), unused
//
// dig:   [start xz, end xz] [radius, volume in m³ this step, 0, reach] [first, seed, unused]. The spade cuts
//        the ground down to a bowl (sandsim_bowl) around the stroke, so deep that `volume` comes out; `touch`
//        finds the level of its bottom (feel.w, sandsim_digLevel in grid.wgsl). Its walls stand as steep as
//        the sand they lay bare can stand (feel.z above the ground water, whose level is feel.y), so a hole
//        that gets deeper also gets wider, as a real one does. The spade takes only sand within its reach:
//        where the bowl would leave a wall standing at the edge of its reach, it takes less. What it takes is gone.
// pour:  [start xz, end xz] [radius, volume in m³ this step, 1, reach] [first, seed, unused]. The sand runs down
//        until it rests: the ground fills up to a heap (sandsim_pile) whose flanks stand at the angle of repose
//        and whose top is round over the width of the stream; `touch` finds the level of its top so that exactly
//        `volume` goes in (feel.w, sandsim_pourLevel in grid.wgsl). Poured onto a heap the sand spreads over its
//        flanks, poured into a hole it fills the hole first, as real sand does.
//
// mound: [x, z, heading x, heading z] [radius, height (negative: hollow), 6, reach] [1, seed, moisture or -1, stretch]
// rill:  [start xz, end xz] [radius, depth (negative: fan), 7, reach] [unused]. A piece of a rill takes out
//        depth * (16/15 radius * length); the rills (src/sim/sand/Rills.ts) lay the same down as a fan.
// lump:  [x, z, heading x, heading z] [radius, height, 8, reach] [1 + packing, rounding, moisture or -1, stretch].
//        A firm lump of damp sand set onto the beach, as a ball pressed into place: the cap of half an
//        ellipsoid of volume 2/3 pi radius^2 height (1 + stretch), drawn out by `stretch` along the heading,
//        with the packing of its sand (0..1, see state.w in common.wgsl). It fills the ground up to that
//        cap rather than adding it on top, as a ball pressed against others fills the gaps between them
//        and does not grow through them; `touch` lifts the cap until exactly its volume goes in (feel.w,
//        the level of its top). The cap is half an ellipsoid of the radius and `rounding` high (the
//        radius: the round top of a ball). A negative height cuts the shape out, a hole with upright walls
//        at its rim.

const sandsim_DIG = 0u;
const sandsim_POUR = 1u;
const sandsim_SMOOTH = 2u;
const sandsim_PRESS = 3u;
const sandsim_GROOVE = 4u;
const sandsim_FOOT = 5u;
const sandsim_MOUND = 6u;
const sandsim_RILL = 7u;
const sandsim_LUMP = 8u;

fn sandsim_kind(k: u32) -> u32 { return u32(O.item[3u * k + 1u].z); }

// Distance from p to the stroke, foot prints count as points.
fn sandsim_opDistance(k: u32, p: vec2f) -> f32 {
  let a = O.item[3u * k];
  let kind = sandsim_kind(k);
  if (kind == sandsim_FOOT || kind == sandsim_MOUND || kind == sandsim_LUMP) { return distance(p, a.xy); }
  return sandsim_segment(p, a.xy, a.zw);
}

fn sandsim_segment(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  let ab = b - a;
  let t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-8), 0.0, 1.0);
  return distance(p, a + ab * t);
}

// The bowl a spade leaves, as height above its bottom at distance d from the stroke, for a spade of
// radius r: a floor of about 0.55 r, slightly dished, then walls with a rounded foot. The outline wobbles a
// little with the angle (`wobble`, about 1), so a hole is not a turned cone.
// The walls stand as steep as the sand that they lay bare can stand, sandsim_strength in common.wgsl, at most
// DIG_SLOPE (63 degrees): `slope` is that of the damp sand above the ground water, where capillary bridges
// hold it together. Below the ground water the sand is saturated, the water seeps out of the cut and it
// runs at half the angle of repose (DIG_SOAKED, 17 degrees): a spade digs no shaft into it, the walls flow
// in as fast as it digs. sunk: how far the bottom lies below the ground water, m.
// sandsim_bowlRise is written out where it is used in loops (sandsim_digLevel), see the note at sandsim_opDelta.
const sandsim_DIG_SLOPE = 2.0;
const sandsim_DIG_SOAKED = 0.3;
const sandsim_DIG_FLOOR = 0.55;
const sandsim_DIG_FOOT = 0.25;
fn sandsim_bowlRun(d: f32, r: f32, wobble: f32) -> f32 {
  let x = d * wobble - sandsim_DIG_FLOOR * r;
  let e = sandsim_DIG_FOOT * r;
  let base = 0.5 * (-sandsim_DIG_FLOOR * r + sqrt(sandsim_DIG_FLOOR * sandsim_DIG_FLOOR * r * r + e * e));
  return 0.5 * (x + sqrt(x * x + e * e)) - base;
}
// Height of the wall above the bottom after a run `run` beyond the floor: soaked up to the ground water, damp above it.
fn sandsim_bowlRise(run: f32, slope: f32, sunk: f32) -> f32 {
  let wet = min(sandsim_DIG_SOAKED, slope);
  return select(slope * run, max(wet * run, sunk + slope * (run - sunk / wet)), sunk > 0.0);
}
fn sandsim_bowl(d: f32, r: f32, wobble: f32, slope: f32, sunk: f32) -> f32 {
  let dish = min(d, r);
  return sandsim_bowlRise(sandsim_bowlRun(d, r, wobble), slope, sunk) + 0.12 * dish * dish / r;
}
fn sandsim_digWobble(q: vec2f, seed: f32) -> f32 {
  let turn = atan2(q.y, select(q.x, 1.0, dot(q, q) < 1e-12));
  return 1.0 + 0.05 * sin(3.0 * turn + seed) + 0.03 * sin(7.0 * turn + 2.3 * seed);
}

// The heap poured sand builds, as depth below its top at distance d from the stream, for a tool of radius r:
// flanks at `slope` (sandsim_pourSlope), the top round over the width of the stream, a hyperboloid that has no
// point. Like the bowl, its outline wobbles a little with the angle (sandsim_digWobble). The top is the level
// that `touch` finds. A heap laid down in one go and then left to slide (as a peaked profile at a fixed rate)
// keeps a spike wherever the sand lands faster than it can slide or is damp enough to stand: this one rests
// where every grain would.
const sandsim_POUR_ROUND = 0.6;
fn sandsim_pourSlope(moisture: f32) -> f32 {
  // As pourSlope in src/sim/sand/law.ts: dry 31 degrees, just below the slide's repose of loose sand, damp 42.
  return mix(0.6, 0.9, sandsim_bond(moisture)) * (1.0 - 0.5 * smoothstep(0.84, 0.985, moisture));
}
fn sandsim_pile(d: f32, r: f32, slope: f32) -> f32 {
  let e = sandsim_POUR_ROUND * r;
  return slope * (sqrt(d * d + e * e) - e);
}

// Rounded dent of depth 1 with shoulders. The sand of a stroke goes to its two
// sides, that of a single dent all around; the gains make both come out even.
const sandsim_BESIDE = 21.3333;
const sandsim_AROUND = 4.0580;
fn sandsim_dent(x: f32, gain: f32) -> f32 {
  if (x < 1.0) { let c = 1.0 - x * x; return -c * c; }
  let t = min((x - 1.0) / 1.5, 1.0);
  let s = 1.0 - t;
  return gain * t * t * s * s * s;
}

fn sandsim_ellipse(p: vec2f, c: vec2f, r: vec2f, turn: f32) -> f32 {
  let k = cos(turn);
  let s = sin(turn);
  let d = p - c;
  let q = vec2f(k * d.x + s * d.y, -s * d.x + k * d.y) / r;
  let a = length(q);
  return a * (a - 1.0) / (length(q / r) + 1e-5);
}
fn sandsim_blend(a: f32, b: f32, k: f32) -> f32 {
  let h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

// Bare foot of length 1 and depth 1: x points to the toes, y to the inner side.
// toes: 0..1, how clearly they show.
fn sandsim_foot(p: vec2f, toes: f32) -> f32 {
  let heel = sandsim_ellipse(p, vec2f(-0.36, 0.004), vec2f(0.135, 0.108), 0.0);
  let ball = sandsim_ellipse(p, vec2f(0.145, 0.012), vec2f(0.108, 0.178), -0.26);
  let arch = sandsim_ellipse(p, vec2f(-0.08, -0.070), vec2f(0.26, 0.058), -0.05);
  let sole = sandsim_blend(sandsim_blend(heel, arch, 0.06), ball, 0.07);
  let h = p - vec2f(-0.36, 0.0);
  let b = p - vec2f(0.16, 0.02);
  let load = max(exp(-dot(h, h) / 0.035), 0.9 * exp(-(b.x * b.x / 0.02 + b.y * b.y / 0.06)));
  var deep = smoothstep(0.0, 0.055, -sole) * (0.46 + 0.54 * load);
  var edge = sole;
  let t1 = sandsim_ellipse(p, vec2f(0.395, 0.100), vec2f(0.066, 0.049), -0.10);
  let t2 = sandsim_ellipse(p, vec2f(0.420, 0.026), vec2f(0.042, 0.031), -0.05);
  let t3 = sandsim_ellipse(p, vec2f(0.398, -0.036), vec2f(0.038, 0.029), 0.05);
  let t4 = sandsim_ellipse(p, vec2f(0.356, -0.089), vec2f(0.035, 0.028), 0.15);
  let t5 = sandsim_ellipse(p, vec2f(0.300, -0.136), vec2f(0.032, 0.027), 0.28);
  let press = vec4f(0.92, 0.74, 0.68, 0.62) * smoothstep(vec4f(0.0), vec4f(0.024), -vec4f(t1, t2, t3, t4));
  let tips = max(max(max(press.x, press.y), max(press.z, press.w)), 0.58 * smoothstep(0.0, 0.024, -t5));
  deep = max(deep, tips * toes);
  edge = min(edge, min(min(min(t1, t2), min(t3, t4)), t5));
  let t = clamp(edge / 0.15, 0.0, 1.0);
  let s = 1.0 - t;
  return -deep + mix(9.442, 10.687, toes) * t * t * s * s * s;
}

// Heap of a sand ball that came apart, or the hollow a handful was taken from:
// height 1 in the middle, flat on top, a wobbly outline of radius 1, stretched
// by `stretch` along the heading. Its volume is
// (1 + stretch) * pi/3 * (1 + K/4) * (1 + (0.12^2 + 0.07^2) / 2), see Tools.ts.
const sandsim_MOUND_K = 1.5;
fn sandsim_mound(d: vec2f, heading: vec2f, seed: f32, stretch: f32) -> f32 {
  let along = select(vec2f(1.0, 0.0), heading, dot(heading, heading) > 0.25);
  let q = vec2f(dot(d, along) / (1.0 + stretch), dot(d, vec2f(-along.y, along.x)));
  let turn = atan2(q.y, select(q.x, 1.0, dot(q, q) < 1e-12));
  let u = length(q) / (1.0 + 0.12 * sin(3.0 * turn + seed) + 0.07 * sin(5.0 * turn + 2.1 * seed));
  let v = min(u * u, 1.0);
  return (1.0 - v) * (1.0 - v) * (1.0 + sandsim_MOUND_K * v);
}

// Height change by operation k at p in metres. feel: what the tool meets at its
// centre, see `feel` in grid.wgsl: moisture, looseness, gain, toes (a lump: the level of its top; a spade:
// moisture, ground water level, slope of the walls, level of the bottom).
// h: the height of the ground at p before the tools of this step.
// Call it through sandsim_opCell. Called straight from a loop over the operations,
// Chrome's D3D12 shader path (December 2026) returned 0 for every kind, so the fine
// relief took away what the main grid had got and nothing a tool did was drawn.
// lab/sandsim/steps/relief.mjs checks the drawn result and whether the fault is still there.
fn sandsim_opDelta(k: u32, p: vec2f, feel: vec4f, h: f32) -> f32 {
  let a = O.item[3u * k];
  let b = O.item[3u * k + 1u];
  let c = O.item[3u * k + 2u];
  let kind = u32(b.z);
  var change = 0.0;
  if (kind == sandsim_FOOT) {
    let d = p - a.xy;
    let q = vec2f(dot(d, a.zw), dot(d, vec2f(a.w, -a.z)) * c.z) / b.x;
    change = sandsim_foot(q, feel.w);
  } else if (kind == sandsim_MOUND) {
    change = sandsim_mound((p - a.xy) / b.x, a.zw, c.y, c.w);
  } else if (kind == sandsim_LUMP) {
    // A ball that landed fast is flattened and drawn out along its way.
    let along = select(vec2f(1.0, 0.0), a.zw, dot(a.zw, a.zw) > 0.25);
    let e = (p - a.xy) / b.x;
    let d = vec2f(dot(e, along) / (1.0 + c.w), dot(e, vec2f(-along.y, along.x)));
    let cap = 1.0 - dot(d, d);
    if (b.y > 0.0) { return select(0.0, max(feel.w + c.y * (sqrt(max(cap, 0.0)) - 1.0) - h, 0.0), cap > 0.0); }
    change = sqrt(max(cap, 0.0));
  } else if (kind == sandsim_PRESS || kind == sandsim_GROOVE) {
    // Only the ground that the tool newly covers in this frame is pressed, so
    // the depth of a stroke does not depend on the frame rate.
    let r0 = distance(p, a.xy) / b.x;
    let r1 = sandsim_segment(p, a.xy, a.zw) / b.x;
    change = sandsim_dent(r1, sandsim_BESIDE) - sandsim_dent(r0, sandsim_BESIDE) + c.x * sandsim_dent(r0, sandsim_AROUND);
  } else if (kind == sandsim_DIG) {
    // Down to the bowl whose bottom touch found (feel.w), within reach; nothing where the ground lies lower.
    // feel.z: the slope of its damp walls, feel.y: the ground water level.
    let d = sandsim_segment(p, a.xy, a.zw);
    if (d > b.w) { return 0.0; }
    let bowl = sandsim_bowl(d, b.x, sandsim_digWobble(p - 0.5 * (a.xy + a.zw), c.y), feel.z, feel.y - feel.w);
    return -max(h - (feel.w + bowl), 0.0);
  } else if (kind == sandsim_POUR) {
    // Up to the heap whose top touch found (feel.w), within reach; nothing where the ground lies higher.
    let d = sandsim_segment(p, a.xy, a.zw);
    if (d > b.w) { return 0.0; }
    let pile = sandsim_pile(d * sandsim_digWobble(p - 0.5 * (a.xy + a.zw), c.y), b.x, sandsim_pourSlope(feel.x));
    return max(feel.w - pile - h, 0.0);
  } else if (kind == sandsim_RILL) {
    // A piece of a rill: (1 - r^2)^2 across, cut off square at its two ends, so that the next piece of
    // the same rill goes on from there without overlap. A fan (negative depth) has round ends.
    let way = a.zw - a.xy;
    let t = dot(p - a.xy, way) / max(dot(way, way), 1e-10);
    let fan = b.y < 0.0;
    let r = select(distance(p, a.xy + way * t), sandsim_segment(p, a.xy, a.zw), fan) / b.x;
    let w = max(1.0 - r * r, 0.0);
    change = -w * w * select(0.0, 1.0, fan || (t >= 0.0 && t < 1.0));
  }
  return b.y * feel.z * change;
}

// Mean of opDelta over a square, for grids coarser than the tool.
fn sandsim_opCell(k: u32, p: vec2f, side: f32, feel: vec4f, h: f32) -> f32 {
  let b = O.item[3u * k + 1u];
  // Feet, heaps and lumps have more detail than their size says.
  let finest = select(select(b.x, b.x * 0.3, b.z == 6.0 || b.z == 8.0), b.x * 0.06, b.z == 5.0);
  let n = clamp(i32(ceil(2.5 * side / finest)), 1, 5);
  var sum = 0.0;
  for (var i = 0; i < n * n; i++) {
    sum += sandsim_opDelta(k, p + ((vec2f(f32(i % n), f32(i / n)) + 0.5) / f32(n) - 0.5) * side, feel, h);
  }
  return sum / f32(n * n);
}

// Share of levelling by the smoothing tool in this frame at p, 0..1.
fn sandsim_levelling(p: vec2f) -> f32 {
  var e = 0.0;
  for (var k = 0u; k < O.count; k++) {
    if (sandsim_kind(k) != sandsim_SMOOTH) { continue; }
    let b = O.item[3u * k + 1u];
    let x = sandsim_opDistance(k, p) / b.x;
    if (x < 1.0) { let c = 1.0 - x * x; e = max(e, b.y * c * c); }
  }
  return e;
}
