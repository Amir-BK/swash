// Stand-in for the simulation: one frozen beach with everything the sand look
// has to cope with. Needs noise.wgsl, sand.wgsl and the Scene struct.
@group(0) @binding(0) var<uniform> S: Scene;
@group(0) @binding(1) var heightOut: texture_storage_2d<r32float, write>;
@group(0) @binding(2) var stateOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var stampOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var<storage, read> stones: array<vec4f>; // x, z, width, seed

const WATER_LINE = -4.0;

fn scene_beach(p: vec2f) -> f32 {
  let z = p.y - WATER_LINE;
  var y: f32;
  if (z < 0.0) { y = -2.6 * (1.0 - exp(z * 0.085 / 2.6)); }
  else {
    y = 0.58 * (1.0 - exp(-0.075 * z / 0.58));
    let inland = smoothstep(7.5, 16.0, z);
    y += inland * (0.34 + 0.50 * gnoise(p * vec2f(0.10, 0.13) + 5.0) + 0.17 * gnoise(p * 0.29 + 11.0));
  }
  y += 0.013 * gnoise(p * 0.55 + 2.2) + 0.006 * gnoise(p * 1.5 + 31.0);
  return y;
}

fn capsule(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  let h = clamp(dot(p - a, b - a) / dot(b - a, b - a), 0.0, 1.0);
  return length(p - a - (b - a) * h);
}

// Hole: x height change, y loosened sand, z moisture laid bare.
fn scene_hole(d: f32, radius: f32, depth: f32, p: vec2f) -> vec3f {
  let w = d + 0.012 * gnoise(p * 9.0) + 0.006 * gnoise(p * 21.0);
  let wall = 1.0 - smoothstep(radius * 0.60, radius + 0.015, w);
  let rim = exp(-pow((w - radius * 1.0 - 0.060) / 0.062, 2.0));
  let spread = exp(-pow(max(w - radius, 0.0) / 0.13, 2.0));
  return vec3f(-depth * wall + (0.013 + 0.010 * gnoise(p * 5.0 + 3.0)) * rim * step(0.0, depth), max(rim, 0.6 * spread), wall);
}

fn scene_foot(p: vec2f, c: vec2f, dir: vec2f, left: f32) -> vec3f {
  let r = p - c;
  let q = vec2f(dot(r, dir), dot(r, vec2f(-dir.y, dir.x)) * left);
  // Ball, arch and heel as three overlapping ovals.
  let ball = length((q - vec2f(0.075, 0.004)) / vec2f(0.068, 0.047));
  let heel = length((q - vec2f(-0.090, 0.0)) / vec2f(0.043, 0.034));
  let arch = length((q - vec2f(-0.01, 0.015)) / vec2f(0.085, 0.026));
  let toes = length((q - vec2f(0.140, -0.006 - 0.1 * (q.y))) / vec2f(0.024, 0.044));
  let d = min(min(ball, heel), min(arch * 1.15, toes * 1.02));
  let inside = 1.0 - smoothstep(0.72, 1.08, d);
  let deep = 0.030 * (1.0 - 0.35 * smoothstep(1.0, 0.0, arch));
  let rim = exp(-pow((d - 1.28) / 0.22, 2.0));
  return vec3f(-deep * inside + 0.009 * rim, 0.55 * rim + 0.25 * inside, inside);
}

struct SceneSample { y: f32, state: vec4f }

fn scene_at(p: vec2f) -> SceneSample {
  var y = scene_beach(p);
  var loose = 0.0;
  var bare = 0.0;
  var cut = 0.0;
  // Dug holes in the middle of the patch.
  let h1 = scene_hole(capsule(p, vec2f(-1.15, 0.10), vec2f(-0.15, -0.32)), 0.19, 0.17, p);
  let h2 = scene_hole(length(p - vec2f(0.42, 0.30)), 0.13, 0.13, p);
  let h3 = scene_hole(length((p - vec2f(0.05, 0.62)) * vec2f(0.8, 1.1)), 0.12, 0.06, p);
  let h4 = scene_hole(length(p - vec2f(0.92, 0.92)), 0.11, 0.10, p);
  let h5 = scene_hole(length((p - vec2f(-0.75, 0.92)) * vec2f(1.0, 0.75)), 0.12, 0.07, p);
  for (var i = 0; i < 5; i++) {
    let h = array<vec3f, 5>(h1, h2, h3, h4, h5)[i];
    cut = min(cut, h.x);
    y += max(h.x, 0.0);
    loose = max(loose, h.y);
    bare = max(bare, h.z);
  }
  // A line of footprints across the dry sand, and one across the wet sand.
  for (var i = 0; i < 9; i++) {
    let s = select(-1.0, 1.0, (i & 1) == 0);
    let dir = normalize(vec2f(0.93, 0.36 + 0.05 * f32(i % 3)));
    let c = vec2f(-2.6 + 0.62 * f32(i), 1.55 + 0.23 * f32(i)) + vec2f(-dir.y, dir.x) * 0.10 * s;
    let f = scene_foot(p, c, dir, s);
    y += f.x;
    loose = max(loose, f.y);
    let dir2 = normalize(vec2f(0.97, -0.22));
    let c2 = vec2f(1.1 + 0.60 * f32(i), -0.9 - 0.12 * f32(i)) + vec2f(-dir2.y, dir2.x) * 0.09 * s;
    y += scene_foot(p, c2, dir2, s).x * 0.65;
  }
  // Shallow dents from sitting and playing.
  for (var i = 0; i < 7; i++) {
    let r = sand_random3(vec2i(i, 7), 4242u);
    let c = vec2f(mix(-3.5, 3.5, r.x), mix(0.6, 3.2, r.y));
    y -= 0.022 * exp(-pow(length((p - c) * vec2f(1.0, 1.4)) / mix(0.08, 0.17, r.z), 2.0));
  }
  y += cut;

  // Water reached up to this scalloped line a while ago, and to the second one just now.
  let x = p.x;
  let line = 0.15 + 0.30 * sin(x * 0.9 + 0.7) + 0.16 * gnoise(vec2f(x * 1.1, 3.0)) + 0.10 * gnoise(vec2f(x * 3.3, 9.0)) + 0.025 * gnoise(vec2f(x * 14.0, 5.0));
  let line2 = -1.35 + 0.35 * sin(x * 0.7 + 2.0) + 0.22 * gnoise(vec2f(x * 1.3, 13.0)) + 0.05 * gnoise(vec2f(x * 5.0, 19.0));
  // Film and moisture drain everywhere at the same pace, so both follow the time
  // since the tongue of the last wave left this spot: least near its upper end.
  let fresh = clamp((line2 - p.y) / (line2 - WATER_LINE) + 0.10 * gnoise(p * 0.7 + 40.0), 0.0, 1.0);
  var m = mix(0.05, 0.52, 1.0 - smoothstep(line - 0.035, line + 0.035, p.y));
  m = max(m, (0.74 + 0.24 * fresh) * (1.0 - smoothstep(line2 - 0.05, line2 + 0.10, p.y)));
  m = mix(m, 0.04, smoothstep(1.2, 2.4, p.y) * 0.9);
  m = max(m, bare * smoothstep(0.02, -0.08, cut) * 0.80);
  m *= 1.0 - 0.75 * loose * smoothstep(-0.02, 0.0, cut);
  m = max(m, smoothstep(0.05, -0.02, y));
  let film = clamp((0.16 + 0.95 * fresh) * S.gloss * smoothstep(line2 + 0.03, line2 - 0.10, p.y), 0.0, 1.0);
  var ripple = smoothstep(line + 0.25, line + 1.1, p.y) * (1.0 - smoothstep(0.0, 0.35, bare)) * (1.0 - clamp(loose * 1.4, 0.0, 1.0));
  ripple = max(ripple, smoothstep(-0.03, -0.14, y));
  return SceneSample(y, vec4f(clamp(m, 0.0, 1.0), film, ripple, clamp(loose, 0.0, 1.0)));
}

@compute @workgroup_size(8, 8)
fn field(@builtin(global_invocation_id) id: vec3u) {
  let n = vec2f(textureDimensions(heightOut));
  let p = ((vec2f(id.xy) + 0.5) / n - 0.5) * S.domain;
  let s = scene_at(p);
  textureStore(heightOut, id.xy, vec4f(s.y, 0.0, 0.0, 0.0));
  textureStore(stateOut, id.xy, s.state);
}

// Trails at two millimetres: x height, yz slope, w top of the stones.
@compute @workgroup_size(8, 8)
fn stamp(@builtin(global_invocation_id) id: vec3u) {
  let n = vec2f(textureDimensions(stampOut));
  let p = S.stampCentre + ((vec2f(id.xy) + 0.5) / n - 0.5) * S.stampSize;
  var v = vec4f(0.0);
  for (var i = 0u; i < arrayLength(&stones); i++) {
    let s = stones[i];
    let rel = p - s.xy;
    if (dot(rel, rel) > 0.3) { continue; }
    let r = sand_random3(vec2i(i32(i), 3), 99u);
    let a = 0.10 + 0.22 * (r.x - 0.5);
    let flow = vec2f(sin(a), -cos(a));
    v += vec4f(sand_trail(rel, flow, s.z * mix(4.0, 6.5, r.y), s.z, s.z * 0.15), 0.0);
    let d = length(rel) / (0.5 * s.z);
    if (d < 1.0) { v.w = max(v.w, 0.46 * s.z * sqrt(1.0 - d * d)); }
  }
  textureStore(stampOut, id.xy, v);
}
