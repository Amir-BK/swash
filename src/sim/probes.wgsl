// Answers questions from the CPU about sand and water: single points, rays, and
// a coarse map of the whole domain that is refreshed a few rows per frame.
// Layout of `answers` (vec4f): rays (4 each), map (2 per cell), points (4 each).
// Requires the ProbesParams struct.

@group(0) @binding(0) var<uniform> P: ProbesParams;
@group(0) @binding(1) var surface: texture_2d<f32>;   // level, depth
@group(0) @binding(2) var flow: texture_2d<f32>;      // velocity xz, breaking, rise
@group(0) @binding(3) var foam: texture_2d<f32>;
@group(0) @binding(4) var sandHeight: texture_2d<f32>;
@group(0) @binding(5) var sandState: texture_2d<f32>; // moisture, film, ripple, packing (see src/sim/sand/common.wgsl)
@group(0) @binding(6) var solids: texture_2d<f32>;    // top, -, -, bottom
@group(0) @binding(7) var linearClamp: sampler;
@group(0) @binding(8) var<storage, read> queries: array<vec4f>;
@group(0) @binding(9) var<storage, read_write> answers: array<vec4f>;

fn probes_uv(p: vec2f) -> vec2f { return p / P.domain + 0.5; }
fn probes_sand(p: vec2f) -> f32 { return textureSampleLevel(sandHeight, linearClamp, probes_uv(p), 0.0).x; }
fn probes_water(p: vec2f) -> vec2f { return textureSampleLevel(surface, linearClamp, probes_uv(p), 0.0).xy; }

@compute @workgroup_size(64)
fn probes_points(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= P.points) { return; }
  let q = queries[P.rayLimit * 2u + id.x];
  let p = q.xy;
  let uv = probes_uv(p);
  let ex = vec2f(max(q.z, 0.01), 0.0);
  let ey = ex.yx;
  let water = probes_water(p);
  let f = textureSampleLevel(flow, linearClamp, uv, 0.0);
  let s = textureSampleLevel(sandState, linearClamp, uv, 0.0);
  let size = vec2f(textureDimensions(solids));
  let solid = textureLoad(solids, vec2i(clamp(uv * size, vec2f(0.0), size - 1.0)), 0).xw;

  let o = P.pointBase + id.x * 4u;
  answers[o] = vec4f(water.x, max(water.y, 0.0), f.xy);
  answers[o + 1u] = vec4f(
    probes_sand(p),
    (probes_sand(p + ex) - probes_sand(p - ex)) / (2.0 * ex.x),
    (probes_sand(p + ey) - probes_sand(p - ey)) / (2.0 * ex.x),
    s.x);
  // Water cells are coarser than sand cells; measure their slope over at least two of them.
  let w = vec2f(max(ex.x, 1.5 * P.domain / f32(textureDimensions(surface).x)), 0.0);
  answers[o + 2u] = vec4f(
    textureSampleLevel(foam, linearClamp, uv, 0.0).x, f.z,
    (probes_water(p + w).x - probes_water(p - w).x) / (2.0 * w.x),
    (probes_water(p + w.yx).x - probes_water(p - w.yx).x) / (2.0 * w.x));
  // Looseness 0..1; packed sand (negative w) counts as the grown beach.
  answers[o + 3u] = vec4f(f.w, max(s.w, 0.0), solid);
}

@compute @workgroup_size(8, 8)
fn probes_overview(@builtin(global_invocation_id) id: vec3u) {
  let row = P.mapRow + id.y * P.mapStep;
  if (id.x >= P.mapSize || row >= P.mapSize) { return; }
  let uv = (vec2f(vec2u(id.x, row)) + 0.5) / f32(P.mapSize);
  let p = (uv - 0.5) * P.domain;
  let water = probes_water(p);
  let f = textureSampleLevel(flow, linearClamp, uv, 0.0);
  let o = P.rayLimit * 4u + (id.y * P.mapSize + id.x) * 2u;
  answers[o] = vec4f(water.x, max(water.y, 0.0), probes_sand(p), textureSampleLevel(sandState, linearClamp, uv, 0.0).x);
  answers[o + 1u] = vec4f(f.xy, textureSampleLevel(foam, linearClamp, uv, 0.0).x, f.z);
}

struct ProbesHeights { sand: f32, level: f32, depth: f32 }

fn probes_heights(p: vec2f) -> ProbesHeights {
  let w = probes_water(p);
  return ProbesHeights(probes_sand(p), w.x, w.y);
}

// 0 in the open, 1 below sand, 2 on the other side of the water surface than the eye.
fn probes_side(pos: vec3f, under: bool) -> f32 {
  let h = probes_heights(pos.xz);
  if (pos.y <= h.sand) { return 1.0; }
  if (h.depth > P.film && (pos.y < h.level) != under) { return 2.0; }
  return 0.0;
}

@compute @workgroup_size(1)
fn probes_rays(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= P.rays) { return; }
  let a = queries[id.x * 2u];
  let b = queries[id.x * 2u + 1u];
  let eye = a.xyz;
  let d = b.xyz;
  let far = a.w;
  let start = probes_heights(eye.xz);
  let under = start.depth > P.film && eye.y < start.level;
  let o = id.x * 4u;

  var t = 0.0;
  var last = 0.0;
  var kind = 0.0;
  for (var i = 0; i < 360; i++) {
    let pos = eye + d * t;
    kind = probes_side(pos, under);
    if (kind > 0.5 || t >= far) { break; }
    let h = probes_heights(pos.xz);
    // Far above everything a ray may hurry, near a surface it has to look closely.
    var room = pos.y - max(h.sand, h.level);
    if (under) { room = min(h.level - pos.y, pos.y - h.sand); }
    if (d.y > 0.0 && pos.y > 6.0) { break; }
    last = t;
    t = min(far, t + clamp(0.45 * room, 0.012 + 0.0035 * t, 2.5));
  }
  if (kind < 0.5) {
    answers[o] = vec4f(0.0, far, 0.0, 0.0);
    answers[o + 1u] = vec4f(0.0);
    answers[o + 2u] = vec4f(0.0);
    answers[o + 3u] = vec4f(0.0);
    return;
  }
  for (var i = 0; i < 12; i++) {
    let m = 0.5 * (last + t);
    let k = probes_side(eye + d * m, under);
    if (k > 0.5) { t = m; kind = k; } else { last = m; }
  }
  let pos = eye + d * t;
  let h = probes_heights(pos.xz);
  // Gradient over a distance that grows with the footprint of a pointer.
  let e = vec2f(0.03 + 0.004 * t, 0.0);
  var grad: vec2f;
  if (kind > 1.5) {
    let w = vec2f(max(e.x, 1.5 * P.domain / f32(textureDimensions(surface).x)), 0.0);
    grad = vec2f(probes_water(pos.xz + w).x - probes_water(pos.xz - w).x, probes_water(pos.xz + w.yx).x - probes_water(pos.xz - w.yx).x) / (2.0 * w.x);
  } else {
    grad = vec2f(probes_sand(pos.xz + e) - probes_sand(pos.xz - e), probes_sand(pos.xz + e.yx) - probes_sand(pos.xz - e.yx)) / (2.0 * e.x);
  }
  let n = normalize(vec3f(-grad.x, 1.0, -grad.y));
  answers[o] = vec4f(kind, t, pos.xy);
  answers[o + 1u] = vec4f(pos.z, n);
  answers[o + 2u] = vec4f(max(h.depth, 0.0), h.sand, h.level, select(0.0, 1.0, under));
  answers[o + 3u] = vec4f(0.0);
}
