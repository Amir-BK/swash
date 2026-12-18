// Plain stand-in for the beach: enough light and colour to judge spray against,
// nothing of it ships. Requires noise.wgsl, SunShadow.wgsl and the Scene struct.

@group(0) @binding(0) var<uniform> S: Scene;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var surf: texture_2d<f32>;
@group(0) @binding(3) var slopes: texture_2d<f32>;
@group(0) @binding(4) var foamTex: texture_2d<f32>;
@group(0) @binding(5) var drift: texture_2d<f32>;
@group(0) @binding(6) var heights: texture_2d<f32>;
@group(0) @binding(7) var states: texture_2d<f32>;
@group(0) @binding(8) var shadowMap: texture_depth_2d_array;
@group(0) @binding(9) var landing: texture_2d<f32>;
@group(0) @binding(10) var sceneColor: texture_2d<f32>;
@group(0) @binding(11) var sceneDepth: texture_depth_2d;
@group(0) @binding(12) var<storage, read> M: array<mat4x4f>;
@group(0) @binding(13) var<storage, read> wetness: array<vec4f>;

fn lab_uv(xz: vec2f) -> vec2f { return xz / 72.0 + 0.5; }

fn lab_sky(d: vec3f) -> vec3f {
  let up = clamp(d.y, 0.0, 1.0);
  let g = max(dot(d, S.sun), 0.0);
  let horizon = mix(S.ambient * vec3f(0.62, 0.52, 0.40), S.illuminance * 0.14, pow(g, 5.0) * 0.8);
  let zenith = S.ambient * vec3f(0.16, 0.20, 0.25);
  return mix(horizon, zenith, pow(up, 0.45)) + S.illuminance * (pow(g, 60.0) * 0.08 + pow(g, 700.0) * 0.6);
}

struct Out { @location(0) color: vec4f, @location(1) motion: vec4f }

// --------------------------------------------------------------------------- sky
struct SkyV { @builtin(position) pos: vec4f, @location(0) ndc: vec2f }
@vertex fn sky_vs(@builtin(vertex_index) i: u32) -> SkyV {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0;
  return SkyV(vec4f(p, 0.0, 1.0), p);
}
@fragment fn sky_fs(v: SkyV) -> Out {
  let h = S.invViewProj * vec4f(v.ndc, 0.00001, 1.0);
  let d = normalize(h.xyz / h.w - S.eye);
  var c = lab_sky(normalize(vec3f(d.x, max(d.y, 0.0), d.z)));
  let a = acos(clamp(dot(d, S.sun), -1.0, 1.0));
  c += S.illuminance * 400.0 * smoothstep(0.0062, 0.0050, a);
  return Out(vec4f(c, 1.0), vec4f(0.0, 0.0, 0.0, 1.0));
}

// --------------------------------------------------------------------------- polar grid around the viewer
const RINGS = 620u;
const SPOKES = 900u;
fn lab_grid(vi: u32) -> vec2f {
  let q = vi / 6u;
  var corner = array<vec2u, 6>(vec2u(0, 0), vec2u(0, 1), vec2u(1, 0), vec2u(1, 0), vec2u(0, 1), vec2u(1, 1));
  let g = vec2u(q % SPOKES, q / SPOKES) + corner[vi % 6u];
  let a = S.yaw + (f32(g.x) / f32(SPOKES) * 2.0 - 1.0) * S.fan;
  let r = 0.02 * pow(6000.0, f32(g.y) / f32(RINGS));
  return S.eye.xz + vec2f(cos(a), sin(a)) * r;
}
fn lab_bed(xz: vec2f) -> f32 {
  let e = 36.0 - max(abs(xz.x), abs(xz.y));
  return mix(-3.0, textureSampleLevel(heights, smp, lab_uv(xz), 0.0).x, smoothstep(0.1, 3.0, e));
}

struct GroundV { @builtin(position) pos: vec4f, @location(0) p: vec3f }
@vertex fn sand_vs(@builtin(vertex_index) vi: u32) -> GroundV {
  let xz = lab_grid(vi);
  let p = vec3f(xz.x, lab_bed(xz), xz.y);
  return GroundV(S.viewProj * vec4f(p, 1.0), p);
}
fn lab_noise(pixel: vec2f) -> f32 { return fract(52.9829189 * fract(dot(pixel + 5.588238 * S.frame, vec2f(0.06711056, 0.00583715)))); }
fn lab_landing(xz: vec2f) -> vec4f {
  let q = (xz - S.window.xy) / S.window.z + 0.5;
  if (S.window.z <= 0.0 || any(q <= vec2f(0.0)) || any(q >= vec2f(1.0))) { return vec4f(0.0); }
  let l = textureSampleLevel(landing, smp, q, 0.0);
  return vec4f(l.xy / (1.0 + 2.0 * length(l.xy)), l.zw);
}
@fragment fn sand_fs(v: GroundV) -> Out {
  let uv = lab_uv(v.p.xz);
  let e = 1.0 / vec2f(textureDimensions(heights));
  let s = vec2f(textureSampleLevel(heights, smp, uv + vec2f(e.x, 0.0), 0.0).x - textureSampleLevel(heights, smp, uv - vec2f(e.x, 0.0), 0.0).x,
                textureSampleLevel(heights, smp, uv + vec2f(0.0, e.y), 0.0).x - textureSampleLevel(heights, smp, uv - vec2f(0.0, e.y), 0.0).x) / (2.0 * e * 72.0);
  let dist = length(v.p - S.eye);
  let micro = vec2f(gnoise(v.p.xz * 90.0), gnoise(v.p.xz * 90.0 + 31.0)) * 0.10 * exp(-dist * 0.2);
  let n = normalize(vec3f(-s.x + micro.x, 1.0, -s.y + micro.y));
  let state = textureSampleLevel(states, smp, uv, 0.0);
  let land = lab_landing(v.p.xz);
  let tone = 0.5 + 0.5 * gnoise(v.p.xz * 1.7) + 0.25 * gnoise(v.p.xz * 7.0);
  let dry = mix(vec3f(0.50, 0.39, 0.265), vec3f(0.60, 0.48, 0.34), tone) * (1.0 + 0.16 * gnoise(v.p.xz * 260.0) * exp(-dist * 0.3));
  let albedo = mix(dry, dry * dry * vec3f(0.62, 0.56, 0.50), smoothstep(0.1, 0.8, max(state.x, land.w)));
  let vis = shadow_sun(shadowMap, S.shadow0, S.shadow1, S.shadowExtents, v.p, n, lab_noise(v.pos.xy));
  let w = textureSampleLevel(surf, smp, uv, 0.0).xy;
  let depth = max(w.x - v.p.y, 0.0) * smoothstep(0.001, 0.005, w.y);
  let through = exp(-vec3f(0.5, 0.11, 0.09) * depth * 1.6);
  // Crude caustics so shallow water does not look empty.
  let q = v.p.xz * 3.1 + vec2f(S.time * 0.35, -S.time * 0.22);
  let web = pow(1.0 - abs(gnoise(q + 0.7 * gnoise(q * 1.7))), 7.0) * 1.6 + 0.5;
  let c = albedo / 3.14159 * (S.illuminance * vis * max(dot(n, S.sun), 0.0) * mix(1.0, web, smoothstep(0.03, 0.2, depth)) + S.ambient) * through;
  return Out(vec4f(c, 1.0), vec4f(0.0, 0.0, 0.0, 1.0));
}

// --------------------------------------------------------------------------- stones
struct StoneV { @builtin(position) pos: vec4f, @location(0) p: vec3f, @location(1) local: vec3f, @location(2) @interpolate(flat) id: u32 }
@vertex fn stone_vs(@location(0) p: vec3f, @builtin(instance_index) i: u32) -> StoneV {
  let w = M[i] * vec4f(p, 1.0);
  return StoneV(S.viewProj * w, w.xyz, p, i);
}
@fragment fn stone_fs(v: StoneV) -> Out {
  var n = normalize(cross(dpdy(v.p), dpdx(v.p)));
  if (dot(n, S.eye - v.p) < 0.0) { n = -n; }
  let g = 0.5 + 0.5 * gnoise(v.local.xy * 9.0 + v.local.z * 5.0) * 0.8 + 0.25 * gnoise(v.local.yz * 43.0 + v.local.x * 17.0);
  var albedo = mix(vec3f(0.24, 0.19, 0.15), vec3f(0.48, 0.42, 0.35), clamp(g, 0.0, 1.0));
  let w = wetness[v.id];
  let wet = max(smoothstep(0.12, -0.03, v.p.y - w.x - 0.05 * gnoise(v.p.xz * 5.0)), w.y);
  albedo = mix(albedo, albedo * albedo * 1.2, wet);
  let vis = shadow_sun(shadowMap, S.shadow0, S.shadow1, S.shadowExtents, v.p, n, lab_noise(v.pos.xy));
  let V = normalize(S.eye - v.p);
  let H = normalize(V + S.sun);
  let gloss = pow(max(dot(n, H), 0.0), 90.0) * 1.4 * wet;
  let c = albedo / 3.14159 * (S.illuminance * vis * max(dot(n, S.sun), 0.0) + S.ambient * (0.6 + 0.4 * n.y)) + S.illuminance * vis * gloss;
  return Out(vec4f(c, 1.0), vec4f(0.0, 0.0, 0.0, 1.0));
}

// --------------------------------------------------------------------------- water
@vertex fn water_vs(@builtin(vertex_index) vi: u32) -> GroundV {
  let xz = lab_grid(vi);
  let e = 36.0 - max(abs(xz.x), abs(xz.y));
  let s = textureSampleLevel(surf, smp, lab_uv(xz), 0.0).xy;
  let p = vec3f(xz.x, mix(0.0, s.x, smoothstep(0.1, 3.0, e)), xz.y);
  return GroundV(S.viewProj * vec4f(p, 1.0), p);
}
fn lab_lace(p: vec2f) -> f32 { return 0.5 + 0.42 * gnoise(p * 4.6) + 0.26 * gnoise(p * 11.0 + 3.0) + 0.15 * gnoise(p * 31.0); }
@fragment fn water_fs(v: GroundV) -> Out {
  if (textureLoad(sceneDepth, vec2i(v.pos.xy), 0) > v.pos.z) { discard; }
  let uv = lab_uv(v.p.xz);
  let inside = smoothstep(0.1, 3.0, 36.0 - max(abs(v.p.x), abs(v.p.z)));
  let depth = mix(3.0, textureSampleLevel(surf, smp, uv, 0.0).y, inside);
  let cover = smoothstep(0.0015, 0.006, depth);
  if (cover < 0.004) { discard; }
  let dist = length(S.eye - v.p);
  let V = (S.eye - v.p) / dist;
  let w = v.p.xz;
  let land = lab_landing(w);
  let fade = smoothstep(0.05, 0.5, depth) / (1.0 + dist * 0.07);
  var chop = vec2f(0.0);
  for (var i = 0; i < 6; i++) {
    let f = f32(i);
    let dir = vec2f(cos(1.1 + f * 2.3), sin(1.1 + f * 2.3));
    let k = 5.0 * pow(1.55, f);
    chop += dir * cos(dot(w, dir) * k - S.time * sqrt(9.81 * k) + 2.5 * gnoise(w * (0.5 + 0.3 * f) + f * 7.0)) * 0.045;
  }
  let slope = textureSampleLevel(slopes, smp, uv, 0.0).xy * inside + chop * fade + land.xy;
  let N = normalize(vec3f(-slope.x, 1.0, -slope.y));
  let T = refract(-V, N, 1.0 / 1.333);
  let reach = min(depth / max(-T.y, 0.25), 6.0);
  let q = S.viewProj * vec4f(v.p + T * reach, 1.0);
  var ruv = clamp(q.xy / q.w * vec2f(0.5, -0.5) + 0.5, vec2f(0.002), vec2f(0.998));
  if (textureLoad(sceneDepth, vec2i(ruv * S.size), 0) > v.pos.z) { ruv = v.pos.xy / S.size; }
  let bed = textureSampleLevel(sceneColor, smp, ruv, 0.0).rgb;
  let vis = shadow_sun(shadowMap, S.shadow0, S.shadow1, S.shadowExtents, v.p, N, lab_noise(v.pos.xy));
  let path = reach * cover;
  let sigma = vec3f(0.42, 0.075, 0.055) + 0.09;
  var c = bed * exp(-sigma * path);
  c += vec3f(0.35, 0.75, 0.72) * (S.illuminance * vis * 0.05 + S.ambient * 0.075) * (1.0 - exp(-sigma * 1.6 * path)) * 0.5;
  let cosi = max(dot(N, V), 0.02);
  let F = 0.02 + 0.98 * pow(1.0 - cosi, 5.0);
  var R = reflect(-V, N);
  R.y = abs(R.y);
  let H = normalize(V + S.sun);
  let m2 = 0.0016 + 0.00003 * dist;
  let nh = max(dot(N, H), 1e-3);
  let glint = exp((nh * nh - 1.0) / (m2 * nh * nh)) / (3.14159 * m2 * nh * nh * nh * nh) * 0.25 / max(cosi, 0.2);
  c = mix(c, lab_sky(R), F) + S.illuminance * vis * F * min(glint, 400.0);
  let dr = textureSampleLevel(drift, smp, uv, 0.0);
  let pat = mix(lab_lace(w - dr.xy), lab_lace(w - dr.zw), S.driftMix);
  let density = textureSampleLevel(foamTex, smp, uv, 0.0).x * inside + land.z;
  let fo = smoothstep(pat - 0.10, pat + 0.14, density) * smoothstep(0.0, 0.1, density);
  // Foam is stiff: rings hardly show in it.
  let fn1 = normalize(N + vec3f(land.x, 0.0, land.y) * 0.8 + vec3f(gnoise(w * 46.0), 0.0, gnoise(w * 46.0 + 9.0)) * 0.10);
  c = mix(c, vec3f(0.80, 0.81, 0.81) / 3.14159 * (S.illuminance * vis * (max(dot(fn1, S.sun), 0.0) * 0.9 + 0.08) + S.ambient * 0.95), fo);
  let base = textureLoad(sceneColor, vec2i(v.pos.xy), 0).rgb;
  return Out(vec4f(mix(base, c, max(cover, fo * cover)), 1.0), vec4f(0.0, 0.0, 0.0, 1.0));
}
