// The lagoon: a basin of calm, clear water inside a low wooded island, open to the sea only through one
// narrow channel. Seen from the visitor's beach at its south end, looking along -Z: the beach curves away
// forward on the left and runs out into a low spit with palms; on the right a wooded headland of old rock
// reaches into the basin, its foot bare; far ahead, 190 m off, the channel opens between spit and land
// onto the reef, where the swell of the open sea breaks.
//
// All shapes are signed distances, negative in the water: the basin (an ellipse), the channel (a
// capsule) and the open sea (beyond a wavy line far out) are joined, and the headland is cut out of
// them. The ground follows the distance to the shoreline as a real beach does: a foreshore, a berm, low
// dunes, the land of the island rising gently behind; rocky and higher on the east side.
// Requires noise.wgsl and WORLD_WGSL.

const lagoon_BASIN = vec2f(22.0, -72.0);
const lagoon_BASIN_AXES = vec2f(82.0, 86.0);
// The south end of the basin, broad: its beach runs across the whole simulated square, about 18 m in front
// of the square's back edge, so that on the square there is beach and nothing else, and the wood can begin
// where the square ends.
const lagoon_BAY = vec2f(0.0, -32.0);
const lagoon_BAY_AXES = vec2f(84.0, 50.0);
const lagoon_HEAD = vec2f(100.0, -62.0);
const lagoon_HEAD_AXES = vec2f(46.0, 36.0);
// The east side between the headland and the channel: high, rocky ground.
const lagoon_RIDGE = vec2f(78.0, -138.0);
const lagoon_RIDGE_AXES = vec2f(44.0, 56.0);
const lagoon_CHANNEL_A = vec2f(22.0, -140.0);
const lagoon_CHANNEL_B = vec2f(28.0, -236.0);
const lagoon_CHANNEL_WIDTH = 10.0;
// Where the open sea begins, along z.
const lagoon_OCEAN = -190.0;
// Out from the shore of the open sea: the reef flat, and its edge, where the waves break.
const lagoon_REEF_EDGE = 30.0;

fn lagoon_smin(a: f32, b: f32, k: f32) -> f32 {
  let h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

// Signed distance to an ellipse, positive outside: the estimate of island_distance, levelled off deep
// inside, where it jumps.
fn lagoon_ellipse(q: vec2f, axes: vec2f) -> f32 {
  let k0 = length(q / axes);
  let k1 = max(length(q / (axes * axes)), 1e-4);
  let d = k0 * (k0 - 1.0) / k1;
  return -lagoon_smin(-d, 60.0, 12.0);
}

// Metres out from the shore to the edge of the reef here: a reef grows out in spurs and falls back in bights,
// so the surf on it runs in an uneven line, not along a ruler.
fn lagoon_reefEdge(p: vec2f) -> f32 {
  return lagoon_REEF_EDGE + 9.0 * gnoise(vec2f(p.x * 0.012, 4.3)) + 4.0 * gnoise(vec2f(p.x * 0.041, 8.9));
}

fn lagoon_segment(p: vec2f, a: vec2f, b: vec2f) -> vec2f {
  let ab = b - a;
  let t = clamp(dot(p - a, ab) / dot(ab, ab), 0.0, 1.0);
  return vec2f(length(p - a - ab * t), t);
}

// The shapes at p, after the shoreline's own wandering: x = water of the basin and the channel, the
// headland cut out; y = open sea; z = channel alone; w = high, rocky ground (negative on it).
fn lagoon_shapes(p: vec2f) -> vec4f {
  let warp = vec2f(gnoise(p * 0.021 + 3.1), gnoise(p * 0.021 + 41.7)) * 8.0
           + vec2f(gnoise(p * 0.07 + 9.4), gnoise(p * 0.07 + 77.2)) * 2.0;
  let q = p + warp;
  let basin = lagoon_smin(lagoon_ellipse(q - lagoon_BASIN, lagoon_BASIN_AXES), lagoon_ellipse(q - lagoon_BAY, lagoon_BAY_AXES), 18.0);
  let c = lagoon_segment(q, lagoon_CHANNEL_A, lagoon_CHANNEL_B);
  // Out on the reef the pass fans open, as the tide spreads it.
  let channel = c.x - lagoon_CHANNEL_WIDTH * (1.0 + 0.5 * c.y + 1.6 * smoothstep(0.45, 1.0, c.y));
  let head = lagoon_ellipse(q - lagoon_HEAD, lagoon_HEAD_AXES);
  // Basin and channel, then the headland taken out of them: a smooth maximum.
  let open_ = lagoon_smin(basin, channel, 14.0);
  let h = clamp(0.5 + 0.5 * (open_ + head) / 10.0, 0.0, 1.0);
  let water = mix(-head, open_, h) + 10.0 * h * (1.0 - h);
  let ocean = q.y - (lagoon_OCEAN + 12.0 * gnoise(vec2f(q.x * 0.009, 1.7)));
  let high = lagoon_smin(head, lagoon_ellipse(q - lagoon_RIDGE, lagoon_RIDGE_AXES), 20.0);
  return vec4f(water, ocean, channel, high);
}

// Signed metres to the mean shoreline, positive inland.
fn lagoon_shore_of(s: vec4f) -> f32 { return lagoon_smin(s.x, s.y, 24.0); }

fn scene_shore(p: vec2f) -> f32 { return lagoon_shore_of(lagoon_shapes(p)); }

// The ground without the rim of the square: sand, land and the floor of the water.
fn lagoon_ground(p: vec2f, s: vec4f, d: f32) -> f32 {
  var y: f32;
  if (d > 0.0) {
    // Foreshore and a soft berm as on any sand beach, low dunes behind, and the island rising gently.
    let beach = 1.05 * (1.0 - exp(-0.118 * d / 1.05));
    let berm = 0.05 * exp(-pow((d - 6.2) / 1.4, 2.0));
    let dune = smoothstep(4.5, 11.0, d) * (0.42 + 0.34 * gnoise(p * 0.085 + 5.0) + 0.12 * gnoise(p * 0.22 + 11.0));
    let island = smoothstep(22.0, 140.0, d) * (1.6 + 1.3 * gnoise(p * 0.011 + 3.0));
    // The east side is old rock under its trees: it rises steeply from the water, its foot bare.
    let high = smoothstep(6.0, -14.0, s.w);
    let rock = high * (2.4 * (1.0 - exp(-d / 4.0)) + 5.0 * smoothstep(8.0, 60.0, d));
    y = mix(beach + berm, max(beach, rock), high) + dune * (1.0 - 0.7 * high) + island;
  } else {
    let w = -d;
    // A short, gentle shoreface, then the floor of the basin at a little over the shelf depth, the
    // middle a bit deeper, with broad sandy swells.
    var depth = 2.3 * (1.0 - exp(-w / 7.5)) + 1.2 * smoothstep(35.0, 90.0, w);
    depth += 0.35 * gnoise(p * 0.045 + 7.0) * smoothstep(10.0, 40.0, w);
    // The channel is scoured deeper by the tide.
    depth += 3.2 * smoothstep(2.0, -12.0, s.z) * smoothstep(0.0, 12.0, w);
    // Seaward of the bar: the reef flat, shallow, then its edge falls away to the open sea.
    let out = max(-s.y, 0.0);
    let edge = lagoon_reefEdge(p);
    let flat_ = 0.7 * (1.0 - exp(-out / 5.0));
    let open = smoothstep(edge - 4.0, edge + 40.0, out);
    let sea = mix(flat_, FAR_DEPTH + 4.0, open);
    // The pass through the reef shoals as it fans out and is gone where the reef falls away: kept at the depth
    // of the channel all the way, it ran on as a straight dark streak into the open sea.
    let throughReef = max(sea, mix(depth, 2.0, smoothstep(0.0, edge + 6.0, out)) * (1.0 - smoothstep(-6.0, 10.0, s.z)));
    depth = mix(depth, throughReef, smoothstep(-6.0, -30.0, s.y));
    y = -depth + 0.08 * exp(-pow((w - 7.0) / 2.2, 2.0));
  }
  // Broad undulation everywhere, beach cusps near the waterline.
  let near = exp(-abs(d) / 7.0);
  y += 0.05 * near * gnoise(p * 0.42 + 2.2) + 0.02 * gnoise(p * 0.9 + 31.0) * smoothstep(-12.0, 3.0, d);
  // Within 8 m of the rim of the simulated square, on both sides of it, the floor goes to the shelf where
  // there is water: the swell that drives the rim of the solver is made for that depth. Land stays.
  let rim = abs(0.5 * DOMAIN_SIZE - max(abs(p.x), abs(p.y)));
  return mix(y, -SHELF_DEPTH, (1.0 - smoothstep(0.0, 8.0, rim)) * smoothstep(5.0, 8.0, -d));
}

fn scene_height(p: vec2f) -> f32 {
  let s = lagoon_shapes(p);
  return lagoon_ground(p, s, lagoon_shore_of(s));
}

// Metres beyond the simulated square, 0 inside.
fn lagoon_beyond(p: vec2f) -> f32 { return length(max(abs(p) - vec2f(0.5 * DOMAIN_SIZE), vec2f(0.0))); }

// Crowns of trees seen from above: domes on a jittered grid of about 5 m. x = height of the dome
// 0..1, y = a number for the tree.
fn lagoon_crowns(p: vec2f) -> vec2f {
  // The grid turned off the axes: along the straight rim of the square it drew steps.
  let g = mat2x2f(0.825, 0.565, -0.565, 0.825) * p / 5.0;
  let i = floor(g);
  let f = g - i;
  var top = 0.0;
  var id = 0.0;
  for (var j = -1; j <= 1; j++) {
    for (var k = -1; k <= 1; k++) {
      let o = vec2f(f32(j), f32(k));
      let h = hash22(i + o);
      let r = o + 0.15 + 0.7 * h - f;
      let size = 0.5 + 0.35 * hash21(i + o + 7.1);
      let dome = sqrt(max(1.0 - dot(r, r) / (size * size), 0.0));
      if (dome > top) { top = dome; id = hash21(i + o + 3.7); }
    }
  }
  return vec2f(top, id);
}

// Metres into the wood from whichever of its edges is nearer, negative in front of it; y = metres from the
// water at which the wood begins here.
fn lagoon_wood(p: vec2f, s: vec4f, d: f32) -> vec2f {
  // The wood begins 13 to 24 m from the water; on the rocky east side right behind the bare foot, and
  // around the channel, where the land is narrow, palms stand close to the water on both shores.
  let n = gnoise(p * 0.05 + 1.3);
  let high = smoothstep(6.0, -14.0, s.w);
  let narrow = smoothstep(-105.0, -135.0, p.y);
  let line = mix(mix(18.0 + 6.0 * n, 6.0 + 2.5 * n, high), 5.0 + 2.0 * n, narrow);
  // Not on the simulated square, which holds the beach: where the beach is wider than that, the wood
  // begins within a few metres beyond the rim, in bays and tongues.
  let bays = 0.5 + 0.5 * gnoise(p * 0.045 + 8.0) + 0.25 * gnoise(p * 0.13 + 2.0);
  return vec2f(min(d - line, lagoon_beyond(p) - 0.5 - 6.0 * clamp(bays, 0.0, 1.2)), line);
}

// Metres of wood along the shores that are grown as plants (world/flora, placed by lagoon.ts) rather
// than drawn as canopy: the plants stand in a band this deep along the lagoon, the channel and the outer
// shore near it; behind the band and further off the canopy of scene_far takes over.
const lagoon_PLANTED = 34.0;
fn lagoon_planted(p: vec2f, into: f32) -> f32 {
  let near = 1.0 - smoothstep(230.0, 270.0, length((p - vec2f(25.0, -95.0)) * vec2f(1.0, 0.85)));
  // A wide hand-over, the plants thinning out as the canopy rises among them: over a few metres it drew a ring.
  return (1.0 - smoothstep(lagoon_PLANTED - 16.0, lagoon_PLANTED + 4.0, into)) * near;
}

// Beyond the square: x = trees, y = bare rock, z = light in the canopy; w = height of the canopy. Where
// the wood is grown as plants (lagoon_planted) the canopy is theirs and w is 0; behind them and further
// off the canopy is drawn as ground (scene_far), as distant forest often is: low shrubs at the edge of
// the wood, trees growing taller behind them.
fn lagoon_cover(p: vec2f, s: vec4f, d: f32) -> vec4f {
  let high = smoothstep(6.0, -14.0, s.w);
  let wood = lagoon_wood(p, s, d);
  let into = wood.x;
  let line = wood.y;
  let crown = lagoon_crowns(p);
  // The edge of the wood runs from crown to crown, over a few metres: a steeper one, drawn by the coarse
  // mesh far off, came out in steps along the mesh's grid.
  let trees = smoothstep(-4.0, 4.0, into + 2.5 * (crown.x - 0.5));
  let rock = high * smoothstep(0.3, 1.2, d) * (1.0 - smoothstep(line - 3.0, line, d)) * (1.0 - trees);
  // Shrubs at the edge, trees growing taller behind them; the canopy a few metres uneven, crown by crown
  // and in clumps.
  // A low coastal wood, 8 to 14 m: crowns that round off the canopy rather than spikes.
  let tall = mix(2.2 + 1.5 * crown.y, 8.5 + 3.5 * crown.y + 1.5 * gnoise(p * 0.06 + 4.0), smoothstep(2.0, 16.0, into));
  let clumps = 0.5 * gnoise(p * 0.55 + 2.0) + 0.25 * gnoise(p * 1.3 + 6.0);
  let top = tall * (0.84 + 0.16 * crown.x) + clumps;
  // Under the plants the ground lies in their shade, also where the shadow map no longer reaches.
  let planted = lagoon_planted(p, into);
  return vec4f(trees, rock, crown.x * mix(1.0, 0.4, planted * smoothstep(-2.0, 6.0, into)), trees * max(top, 0.0) * (1.0 - planted));
}

// For the plants (world/flora, baked once at load): x = the ground without canopy, y = signed metres to
// the shoreline, z = metres into the wood (negative in front of it), w = 1 where the wood is grown as
// plants, 0 on bare rock and where the canopy is drawn.
fn scene_flora(p: vec2f) -> vec4f {
  let s = lagoon_shapes(p);
  let d = lagoon_shore_of(s);
  let into = lagoon_wood(p, s, d).x;
  let cover = lagoon_cover(p, s, d);
  return vec4f(lagoon_ground(p, s, d), d, into, lagoon_planted(p, into) * (1.0 - smoothstep(0.1, 0.5, cover.y)));
}

const SCENE_COVER = true;
// The highest the land and its trees reach (Scene.top): a mirror ray above it finds nothing.
const SCENE_TOP = 26.0;
fn scene_cover(p: vec2f) -> vec4f {
  let s = lagoon_shapes(p);
  return lagoon_cover(p, s, lagoon_shore_of(s));
}

fn scene_farSplit(p: vec2f) -> vec2f {
  let s = lagoon_shapes(p);
  let d = lagoon_shore_of(s);
  let canopy = lagoon_cover(p, s, d).w;
  return vec2f(lagoon_ground(p, s, d) + canopy, canopy);
}

fn scene_far(p: vec2f) -> f32 { return scene_farSplit(p).x; }

// Where the swell of the open sea breaks: along the edge of the reef, not in the pass. It breaks hard where the
// reef stands up close below and hardly over its saddles, in a band that widens and narrows; the spent white
// water drifts on over the reef flat in thinning patches. One even band drew a ruled line from above.
fn scene_surf(p: vec2f) -> f32 {
  let s = lagoon_shapes(p);
  let out = max(-s.y, 0.0);
  let edge = lagoon_reefEdge(p);
  let strength = clamp(0.7 + 0.5 * gnoise(vec2f(p.x * 0.026, 2.9)) + 0.3 * gnoise(p * 0.09 + 5.0), 0.12, 1.0);
  let width = 5.5 + 5.0 * (0.5 + 0.5 * gnoise(vec2f(p.x * 0.05, 6.1)));
  let band = exp(-pow((out - edge) / width, 2.0));
  let spent = 0.3 * smoothstep(edge + 2.0, edge - 8.0, out) * exp(-max(edge - out, 0.0) / 12.0) * clamp(0.4 + gnoise(p * 0.07 + 3.0), 0.0, 1.0);
  return max(band, spent) * strength * smoothstep(-2.0, 18.0, s.z + 5.0 * gnoise(p * 0.04 + 1.0));
}
