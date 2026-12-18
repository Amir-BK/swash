// Shared by all lab materials. Reads the globals F (FrameData) and sunShadow (two cascades, reversed depth).
// Light is scene linear, 1 unit = 10 klx.

const lab_SUN: vec3f = vec3f(7.6, 6.1, 4.3);
const lab_PI: f32 = 3.14159265;

// NDC now minus NDC one frame ago, y up: the convention of three's own velocity output.
fn lab_motion(now: vec3f, before: vec3f) -> vec2f { return now.xy / now.z - before.xy / before.z; }

fn lab_hash(p: vec2f) -> f32 {
  var q = fract(vec3f(p.xyx) * vec3f(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

fn lab_noise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(lab_hash(i), lab_hash(i + vec2f(1.0, 0.0)), u.x),
             mix(lab_hash(i + vec2f(0.0, 1.0)), lab_hash(i + vec2f(1.0, 1.0)), u.x), u.y);
}

fn lab_fbm(p: vec2f) -> f32 {
  return 0.5 * lab_noise(p) + 0.25 * lab_noise(p * 2.03 + 7.1) + 0.125 * lab_noise(p * 4.1 + 3.7) + 0.0625 * lab_noise(p * 8.3 + 1.9);
}

fn lab_sky(dir: vec3f) -> vec3f {
  let sun = F.value[0].sun;
  let up = max(dir.y, 0.0);
  let zenith = vec3f(0.16, 0.34, 0.78);
  let horizon = vec3f(0.95, 1.02, 1.08);
  var c = mix(horizon, zenith, pow(up, 0.42));
  let d = max(dot(dir, sun), 0.0);
  c += lab_SUN * (0.030 * pow(d, 6.0) + 0.10 * pow(d, 90.0));
  return mix(c, vec3f(0.50, 0.47, 0.42), smoothstep(0.0, -0.25, dir.y));
}

// Hemispheric fill: sky from above, warm bounce from the sand below.
fn lab_ambient(n: vec3f) -> vec3f {
  return mix(vec3f(0.42, 0.34, 0.25), vec3f(0.95, 1.22, 1.75), 0.5 + 0.5 * n.y);
}

fn lab_cascade(m: mat4x4f, p: vec3f) -> vec3f {
  let q = m * vec4f(p, 1.0);
  return vec3f(q.xy * vec2f(0.5, -0.5) + 0.5, q.z); // orthographic, so w = 1
}

// Percentage closer soft shadows on a reversed depth array: raw reads find the blockers, the comparison
// sampler filters. 1 = lit.
fn lab_shadow(p: vec3f, n: vec3f, px: vec2f) -> f32 {
  let f = F.value[0];
  var layer = 0;
  var metres = 14.0; // width of the cascade, see shadows.ts
  var q = lab_cascade(f.shadow0, p + n * 0.012);
  if (any(abs(q.xy - 0.5) > vec2f(0.49))) {
    layer = 1;
    metres = 80.0;
    q = lab_cascade(f.shadow1, p + n * 0.06);
    if (any(abs(q.xy - 0.5) > vec2f(0.495))) { return 1.0; }
  }
  let size = f32(textureDimensions(sunShadow).x);
  let spin = 6.2831853 * fract(52.9829189 * fract(dot(px + 5.588238 * f32(f.index % 64u), vec2f(0.06711056, 0.00583715))));
  let turn = mat2x2f(cos(spin), sin(spin), -sin(spin), cos(spin));
  let range = 120.0;
  var depth = 0.0;
  var hits = 0.0;
  for (var i = 0; i < 8; i++) {
    let a = f32(i) * 2.3999632;
    let o = turn * vec2f(cos(a), sin(a)) * sqrt((f32(i) + 0.5) / 8.0) * 0.16 / metres;
    let d = textureLoad(sunShadow, vec2i((q.xy + o) * size), layer, 0);
    if (d > q.z + 0.00005) { depth += d; hits += 1.0; }
  }
  if (hits == 0.0) { return 1.0; }
  let gap = (depth / hits - q.z) * range;
  let radius = clamp(gap * 0.011, 1.2 * metres / size, 0.2) / metres;
  var lit = 0.0;
  for (var i = 0; i < 12; i++) {
    let a = f32(i) * 2.3999632;
    let o = turn * vec2f(cos(a), sin(a)) * sqrt((f32(i) + 0.5) / 12.0) * radius;
    lit += textureSampleCompareLevel(sunShadow, sunShadow_sampler, q.xy + o, layer, q.z);
  }
  return lit / 12.0;
}

fn lab_ggx(nh: f32, roughness: f32) -> f32 {
  let a2 = roughness * roughness * roughness * roughness;
  let d = nh * nh * (a2 - 1.0) + 1.0;
  return a2 / (lab_PI * d * d);
}

fn lab_fresnel(cosine: f32, f0: f32) -> f32 { return f0 + (1.0 - f0) * pow(1.0 - clamp(cosine, 0.0, 1.0), 5.0); }

// Outgoing radiance of a rough dielectric under sun and sky.
fn lab_lit(albedo: vec3f, n: vec3f, v: vec3f, roughness: f32, sunVisible: f32) -> vec3f {
  let l = F.value[0].sun;
  let h = normalize(l + v);
  let nl = max(dot(n, l), 0.0);
  let fr = lab_fresnel(dot(h, v), 0.04);
  let spec = lab_ggx(max(dot(n, h), 0.0), roughness) * fr * 0.25;
  return (albedo / lab_PI + spec) * lab_SUN * nl * sunVisible + albedo / lab_PI * lab_ambient(n);
}
