// What drops leave behind: rings and bubbles on water, wet specks on sand. All living marks are
// drawn anew into a window around the viewer, so nothing has to scroll or fade in place.
// Requires common.wgsl, noise.wgsl and the SprayLandingFrame struct.

struct SprayLanding { xz: vec2f, time: f32, size: f32 }

@group(0) @binding(0) var<uniform> L: SprayLandingFrame;
@group(0) @binding(1) var<storage, read> landings: array<SprayLanding>;

struct SprayMarkV {
  @builtin(position) pos: vec4f,
  @location(0) r: vec2f,                       // metres from the centre
  @location(1) @interpolate(flat) m: vec4f,    // age 0..1, size, seed, ring radius
}

fn spray_mark(vi: u32, e: SprayLanding, reach: f32) -> SprayMarkV {
  let corner = vec2f(f32(vi & 1u), f32(vi >> 1u)) * 2.0 - 1.0;
  let p = (e.xz + corner * reach - L.window.xy) / (0.5 * L.window.z);
  var o: SprayMarkV;
  o.pos = vec4f(p.x, -p.y, 0.5, 1.0);
  o.r = corner * reach;
  return o;
}

fn spray_wavelength(size: f32) -> f32 { return clamp(size * 5.5, 0.012, 0.16); }

@vertex
fn spray_ring_vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> SprayMarkV {
  let e = landings[ii];
  let age = L.time - e.time;
  let wave = spray_wavelength(e.size);
  let life = 0.45 + 5.0 * wave;
  var o: SprayMarkV;
  o.pos = vec4f(2.0, 2.0, 0.0, 1.0);
  if (age < 0.0 || age > life) { return o; }
  // Gravity and surface tension together; nothing on water travels slower than 0.23 m/s.
  let speed = sqrt(1.561 * wave + 4.58e-4 / wave);
  let ring = speed * age + 0.4 * wave;
  o = spray_mark(vi, e, ring + 1.6 * wave);
  o.m = vec4f(age / life, e.size, spray_hash(e.xz.x * 317.0 + e.xz.y * 911.0 + 50.0), ring);
  return o;
}

@fragment
fn spray_ring_fs(v: SprayMarkV) -> @location(0) vec4f {
  let d = length(v.r);
  let wave = spray_wavelength(v.m.y);
  let u = (d - v.m.w) / wave;
  let spread = sqrt(0.5 * wave / max(d, 0.5 * wave));
  let steep = min(0.55 * v.m.y / wave * 6.28, 0.55);
  // Short waves run ahead of the long ones.
  let s = steep * spread * exp(-1.1 * u * u) * cos(6.2831853 * u * (1.0 + 0.16 * u)) * pow(1.0 - v.m.x, 1.5);
  let blob = d / (v.m.y * (2.2 + 2.4 * sqrt(v.m.x)));
  let edge = 1.0 + 0.35 * gnoise(v.r / v.m.y * 0.6 + v.m.z * 40.0);
  let foam = 0.75 * smoothstep(edge, edge * 0.45, blob) * (1.0 - smoothstep(0.25, 1.0, v.m.x));
  return vec4f(v.r / max(d, 1e-4) * s, foam, 0.0);
}

@vertex
fn spray_speck_vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> SprayMarkV {
  let e = landings[L.ringCapacity + ii];
  let age = L.time - e.time;
  let seed = spray_hash(e.xz.x * 431.0 + e.xz.y * 773.0 + 90.0);
  let life = mix(14.0, 40.0, seed) * clamp(e.size / 0.0025, 0.5, 1.6);
  var o: SprayMarkV;
  o.pos = vec4f(2.0, 2.0, 0.0, 1.0);
  if (age < 0.0 || age > life) { return o; }
  o = spray_mark(vi, e, e.size * 5.0);
  o.m = vec4f(age / life, e.size, seed, 0.0);
  return o;
}

@fragment
fn spray_speck_fs(v: SprayMarkV) -> @location(0) vec4f {
  let n = gnoise(v.r / v.m.y * 0.55 + v.m.z * 70.0) + 0.5 * gnoise(v.r / v.m.y * 1.5 - v.m.z * 31.0);
  let d = length(v.r) / (v.m.y * 3.4) * (1.0 + 0.4 * n);
  // Dries from the rim inwards.
  let rim = mix(1.0, 0.35, v.m.x * v.m.x);
  return vec4f(0.0, 0.0, 0.0, 0.9 * smoothstep(rim, rim * 0.72, d) * (1.0 - smoothstep(0.55, 1.0, v.m.x)));
}
