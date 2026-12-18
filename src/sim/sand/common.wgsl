// Shared by all sand kernels. Requires noise.wgsl.
//
// state: x = moisture 0..1, y = film 0..1, z = ripple amplitude 0..1, w = packing -1..1: positive is
// looser than the grown beach (1 = poured, dug out or slid down), 0 the grown beach, negative packed
// (-0.15 trodden, -0.4 patted by hand, -0.6 a ball pressed by hand, -1 stamped). The law below and
// docs/notes/sand-in-hand.md say what it does; src/sim/sand/law.ts has the same numbers on the CPU.

// Penetration of a solid that the sand bears without yielding, m. Keeps a body
// that rests on the sand with a little overlap from sinking for ever.
const sandsim_BEARING = 0.003;
// Steps per metre of sand in transit, counted in whole numbers.
const sandsim_EXCESS = 16777216.0;

fn sandsim_loose(w: f32) -> f32 { return max(w, 0.0); }
fn sandsim_pack(w: f32) -> f32 { return max(-w, 0.0); }

// ---------------------------------------------------------------------------
// How steep sand can stand

struct sandsim_Strength {
  crit: f32, // tangent of the steepest stable slope; sandsim_RIGID: the wall does not slide at all
  rate: f32, // share of the excess that slides per iteration, at most 0.2
  soft: f32, // 0..1, undermines the neighbour above
}

// A wall that stands upright: steeper than 87 degrees by the law below. Packed into the strength as a
// mark of its own; wherever strengths are mixed or weakened it first counts as sandsim_STEEP.
const sandsim_RIGID = 64.0;
const sandsim_STEEP = 12.0; // 85.2 degrees
fn sandsim_firm(crit: f32) -> f32 { return min(crit, sandsim_STEEP); }

// Unit weight of damp beach sand, N/m3.
const sandsim_GAMMA = 16900.0;

// Apparent cohesion of sand in Pa. Capillary bridges hold damp sand together: their strength rises
// quickly with the first water and then stays nearly flat (Richefeu et al. 2006, Jindal 2016); dry sand
// has none. Packing raises it, loosening lowers it: 0.3 kPa poured loosely, 1 kPa the grown beach,
// 1.6 kPa patted, 2.5 kPa stamped (Mitarai and Nori 2006; Pakpour et al. 2012). Saturated sand loses it
// where the ground water rises through it; see sandsim_strength.
fn sandsim_bond(moisture: f32) -> f32 { return smoothstep(0.03, 0.20, moisture); }
fn sandsim_cohesion(moisture: f32, w: f32) -> f32 {
  return 1000.0 * sandsim_bond(moisture) * select(mix(1.0, 2.5, min(-w, 1.0)), mix(1.0, 0.3, min(w, 1.0)), w >= 0.0);
}

// Steepest stable angle of a bank `wall` metres high, as its tangent (Culmann's wedge): the height
// that stands at an angle beta is (4c/gamma) sin(beta) cos(phi) / (1 - cos(beta - phi)), solved for
// beta. Without cohesion it is the angle of repose phi; damp grown sand stands upright to 0.45 m,
// patted sand to 0.7 m, stamped sand to 1.1 m, and above that leans back toward phi.
// repose: tan(phi).
fn sandsim_culmann(c: f32, wall: f32, repose: f32) -> f32 {
  if (c <= 1.0) { return repose; }
  let phi = atan(repose);
  let x = max(wall, 0.0) * sandsim_GAMMA / (4.0 * c * cos(phi));
  let a = 1.0 + x * sin(phi);
  let b = x * cos(phi);
  let beta = clamp(3.14159265 - asin(min(x / sqrt(a * a + b * b), 1.0)) - atan2(b, a), phi, 1.5533);
  if (beta >= 1.5184) { return sandsim_RIGID; }
  return tan(beta);
}

// w:       packing, see the top of this file
// wall:    height above the foot of the slopes around, see `soak` in ground.wgsl
// depth:   water above the sand, m
// perched: 0..1, see sandsim_perched
fn sandsim_strength(moisture: f32, w: f32, wall: f32, depth: f32, perched: f32) -> sandsim_Strength {
  let under = smoothstep(0.004, 0.025, depth);
  let soaked = max(smoothstep(0.84, 0.985, moisture), under);
  let loose = sandsim_loose(w);
  // Where ground water seeps out of a face, it lifts the grains and soaked sand runs down to half the
  // angle of repose. High above the ground water the water soaks into the sand and presses the grains
  // together: wet sand there does not run. It also soaks sideways into the walls of a rill or a puddle,
  // which keep part of their hold.
  let wet = mix(0.31, 0.675, perched);
  let repose = mix(0.675, wet, soaked) * (1.0 - 0.10 * loose);
  let c = sandsim_cohesion(moisture, w) * (1.0 - soaked * (1.0 - 0.4 * perched));
  var s: sandsim_Strength;
  s.crit = sandsim_culmann(c, wall, repose);
  s.rate = mix(mix(0.20, 0.07, soaked), 0.016, under);
  s.soft = smoothstep(0.03, 0.14, depth);
  return s;
}

// ---------------------------------------------------------------------------
// Water in the sand

// Mean level of the ground water: waves pump it up behind the waterline. shore: distance inland.
fn sandsim_restingTable(sea: f32, shore: f32) -> f32 {
  return sea + 0.15 * (1.0 - exp(-max(shore, 0.0) / 5.0));
}

// Share of the pores filled with water at a height `above` the ground water table, m: the drying
// branch of the retention curve of a North Sea beach (Hallin et al. 2023, van Genuchten with alpha
// 0.035/cm, n 4.5, m 0.42). Nearly saturated 0.2 m above the table, a third at 0.5 m, 0.12 at 1 m.
fn sandsim_retained(above: f32) -> f32 {
  return 0.0286 + 0.9714 * pow(1.0 + pow(max(3.5 * above, 1.0e-6), 4.5), -0.42);
}

// The damp band that capillary rise holds at the surface, out of reach of the waves: up to about half
// a metre above the ground water, gone at 0.9 m, where the surface dries in the sun (Schmutz and
// Namikas 2018). Where the ground water seeps out it is wetter.
fn sandsim_band(above: f32) -> f32 {
  return min(sandsim_retained(above), mix(0.9, 0.70, smoothstep(0.015, 0.10, above))) * (1.0 - smoothstep(0.45, 0.9, above));
}

// Moisture of the sand that a cut lays bare `dug` metres below the undisturbed surface: below a dry
// skin, which is thicker high on the beach, the retention curve. above: height of the cut over the
// ground water, above0: of the undisturbed surface. Dug 8 cm deep, 0.80 / 0.47 / 0.10 where the
// surface lay 0.25 / 0.5 / 0.9 m above the ground water. The capillary fringe just above the ground
// water is nearly saturated too, but its water hangs in the pores under suction and holds the grains
// together: it counts as damp (0.8). Below the ground water the pores are full under pressure, water
// seeps out of the cut and the sand is soaked (1), as a hole that reaches the ground water shows.
fn sandsim_bare(above: f32, above0: f32, dug: f32) -> f32 {
  let skin = 0.01 + 0.07 * smoothstep(0.3, 1.2, above0);
  return max(min(sandsim_retained(above), 0.8), smoothstep(0.0, -0.05, above)) * smoothstep(skin, skin + 0.03, dug);
}

// Wet sand far above the ground water, 0..1: there water only soaks downward, and the downward
// seepage presses the grains together (Nielsen 1992; Turner and Masselink 1998: infiltration
// stabilises the bed, exfiltration loosens it). It applies to whatever water wets the sand there:
// poured water on the upper beach, and the top of the run-up of high surf (the Surf preset
// reaches about 63 cm above the ground water, where the water also only soaks in). The default
// sea wets the sand to about 35 cm above the ground water and never reaches it. above: height of
// the sand over the ground water table, m.
fn sandsim_perched(above: f32) -> f32 { return smoothstep(0.5, 0.65, above); }

// crit in 16 bits up to 16 (86.4 degrees), 0xffff for a rigid wall.
fn sandsim_packStrength(s: sandsim_Strength) -> u32 {
  let c = select(u32(clamp(s.crit / 16.0, 0.0, 1.0) * 65534.0), 0xffffu, s.crit >= sandsim_RIGID);
  return c | (u32(clamp(s.rate * 4.0, 0.0, 1.0) * 255.0) << 16u) | (u32(clamp(s.soft, 0.0, 1.0) * 255.0) << 24u);
}
fn sandsim_unpackStrength(v: u32) -> sandsim_Strength {
  let c = v & 0xffffu;
  return sandsim_Strength(select(f32(c) * (16.0 / 65534.0), sandsim_RIGID, c == 0xffffu), f32((v >> 16u) & 0xffu) * (0.25 / 255.0), f32(v >> 24u) / 255.0);
}

// ---------------------------------------------------------------------------
// Water at work

// Bed load in m2/s for a current u in water of the given depth: Meyer-Peter and
// Mueller with friction after Manning. The threshold keeps slow water clean, the
// cap is the share of sand a thin sheet can carry.
fn sandsim_bedload(u: vec2f, depth: f32) -> vec2f {
  let speed = length(u);
  if (speed < 0.05 || depth < 0.0006) { return vec2f(0.0); }
  let friction = 0.00433 / pow(max(depth, 0.003), 1.0 / 3.0);
  let shields = friction * speed * speed / 0.00486;
  let excess = max(shields - 0.06, 0.0);
  let rate = 1.67e-4 * excess * sqrt(excess);
  let limit = 0.10 * min(depth, 0.12) * speed;
  return u / speed * rate * limit / (rate + limit + 1e-9) * smoothstep(0.0006, 0.004, depth) * smoothstep(1.15, 0.55, depth);
}

// How fast running water wipes fine relief, 1/s.
fn sandsim_wipe(speed: f32, depth: f32) -> f32 {
  return 0.42 * smoothstep(0.10, 0.85, speed) * smoothstep(0.0008, 0.010, depth);
}

// Water that passes through the surface in m/s: positive wells up, negative
// soaks in. table = ground water level, sand = surface, damp = moisture.
fn sandsim_exchange(table: f32, sand: f32, depth: f32, damp: f32) -> f32 {
  let head = table - (sand + depth);
  if (head > 0.0) { return min(0.05 * head * smoothstep(0.0, 0.02, head), 0.012); }
  let room = smoothstep(0.0, 0.09, sand - table);
  let thirst = mix(0.0026, 0.0011, smoothstep(0.1, 0.8, damp));
  return -thirst * room * mix(0.4, 1.0, smoothstep(0.03, 0.01, depth));
}

// ---------------------------------------------------------------------------
// Rounding for rgba16float

// Slow changes are smaller than one step of a 16 bit float and would vanish.
// Rounding up or down at random keeps them right on average; a value that did
// not change stays exactly as it is. random = 0.5 rounds to the nearest step.
fn sandsim_dither(v: f32, random: f32) -> f32 {
  let a = abs(v);
  if (a < 1.0e-4) { return 0.0; }
  let ulp = exp2(floor(log2(a)) - 10.0);
  return floor(v / ulp + random) * ulp;
}

// ---------------------------------------------------------------------------
// Solids

// Underside of solid bodies above a point: (coverage 0..1, height). Empty texels
// of the map hold +1000 and must not leak into the result. On the rim of a body
// the outermost value counts; a mean would cut notches into the sand beside it.
fn sandsim_underside(map: texture_2d<f32>, s: sampler, uv: vec2f, channel: i32) -> vec2f {
  let size = vec2f(textureDimensions(map));
  let p = uv * size - 0.5;
  let f = fract(p);
  let at = (floor(p) + 1.0) / size;
  var g: vec4f;
  if (channel == 0) { g = textureGather(0, map, s, at); } else { g = textureGather(3, map, s, at); }
  let w = vec4f((1.0 - f.x) * f.y, f.x * f.y, f.x * (1.0 - f.y), (1.0 - f.x) * (1.0 - f.y));
  let there = g < vec4f(500.0);
  if (all(there)) { return vec2f(1.0, dot(w, g)); }
  let h = select(vec4f(-1000.0), g, there);
  return vec2f(dot(w, select(vec4f(0.0), vec4f(1.0), there)), max(max(h.x, h.y), max(h.z, h.w)));
}

// Bodies that never move, the boulders, print nothing. Their top view knows nothing of the foot that
// flares out below the sand, and sand cut down to their underside left slots along them with walls
// that sand cannot hold; the sand of the cells hidden in them, cut or not, pulled the drawn B-spline
// down along their foot. So where a fixed body stands in the sand, the sand there is frozen: out of
// reach of the water and of the slides, it follows the open sand beside it (sandsim_paint in
// grid.wgsl) and the drawn surface runs on smoothly into the stone, which cuts it along its own
// outline. Where the sand lies over a fixed body it is open beach; below its underside it may not rise
// into it. room: underside of the body plus the bearing, top: its top, below -500 where it has none,
// sand: the surface. A body must stand this much above the sand to hold it rather than lie under it.
const sandsim_HELD = 0.005;
fn sandsim_frozen(sand: f32, room: f32, top: f32) -> bool { return sand > room && sand < top - sandsim_HELD; }

// Top of the fixed bodies at a point of a map drawn like the underside map (BodyMaps.fixedFine): the
// highest in the four texels around it that sandsim_underside() looks at, so that wherever that finds
// a fixed body, this does too. Metres above the undisturbed beach, -1000 where there is none.
fn sandsim_fixedTop(map: texture_2d<f32>, s: sampler, uv: vec2f) -> f32 {
  let size = vec2f(textureDimensions(map));
  let g = textureGather(0, map, s, (floor(uv * size - 0.5) + 1.0) / size);
  let v = min(min(g.x, g.y), min(g.z, g.w));
  return select(-1000.0, -v, v < 500.0);
}
