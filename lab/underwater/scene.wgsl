// Stand-in picture for the underwater lab: sand with ripples, rocks, the water surface from
// both sides and an analytic sky. Prepended: LabFrame, optics.wgsl, surface.wgsl, the ocean
// and shadow libraries, noise.wgsl.

@group(0) @binding(0) var<uniform> L: LabFrame;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var heights: texture_2d<f32>;
@group(0) @binding(3) var surf: texture_2d<f32>;
@group(0) @binding(4) var slopes: texture_2d<f32>;
@group(0) @binding(5) var foamTex: texture_2d<f32>;
@group(0) @binding(6) var caustics: texture_2d<f32>;
@group(0) @binding(7) var shadowMap: texture_depth_2d_array;
@group(0) @binding(8) var scene: texture_2d<f32>;
@group(0) @binding(9) var sceneDepth: texture_depth_2d;
@group(0) @binding(10) var oceanMove: texture_2d_array<f32>;
@group(0) @binding(11) var oceanSlope: texture_2d_array<f32>;
@group(0) @binding(12) var oceanSmp: sampler;
@group(0) @binding(13) var<storage, read> bodies: array<mat4x4f>;
@group(0) @binding(14) var driftTex: texture_2d<f32>;

fn lab_medium() -> under_Medium { return under_medium(L.absorb.rgb, L.scatter.rgb, L.bed.rgb, L.sun.xyz, L.sunlight.rgb, L.skylight.rgb); }
fn lab_light() -> under_Light { return under_Light(L.caustic.xy, L.caustic.zw, L.causticExtent, L.causticGain); }
fn lab_ray(px: vec2f) -> vec3f { let uv = (px + L.jitter) / L.size; return L.rayCorner.xyz + L.rayRight.xyz * uv.x + L.rayDown.xyz * uv.y; }
fn lab_noise(p: vec2f) -> f32 { let q = p + 5.588238 * f32(L.index % 64u); return fract(52.9829189 * fract(dot(q, vec2f(0.06711056, 0.00583715)))); }
fn lab_depth(view: f32) -> f32 { return L.near * (L.far - view) / (view * (L.far - L.near)); }
fn lab_view(z: f32) -> f32 { return L.near * L.far / (z * (L.far - L.near) + L.near); }
fn lab_uv(xz: vec2f) -> vec2f { return xz / DOMAIN_SIZE + 0.5; }

// Sky without the sun disc: warm haze at the horizon, thin clouds.
fn lab_sky(d: vec3f) -> vec3f {
  let up = clamp(d.y, 0.0, 1.0);
  let g = clamp(dot(d, L.sun.xyz), 0.0, 1.0);
  let low = mix(vec3f(0.72, 0.86, 1.0), vec3f(1.5, 1.22, 0.9), pow(g, 9.0));
  var c = mix(low, vec3f(0.17, 0.35, 0.68), pow(up, 0.5));
  let p = d.xz / (up + 0.16) * 1.4;
  let w = fbm2(p + 0.6 * vec2f(gnoise(p * 1.7), gnoise(p * 1.7 + 9.0)), 5);
  let cloud = smoothstep(0.02, 0.42, w) * smoothstep(0.02, 0.2, up);
  c = mix(c, mix(vec3f(1.05, 1.06, 1.1), vec3f(2.2, 1.8, 1.35), pow(g, 3.0)), 0.72 * cloud);
  c += vec3f(1.0, 0.82, 0.58) * (0.7 * pow(g, 60.0) + 4.0 * pow(g, 900.0));
  return c * L.skyGain;
}

// ---------------------------------------------------------------------------
// Sea bed
// ---------------------------------------------------------------------------
struct Ripple { h: f32, slope: vec2f }

// Wave ripples: sharp crests, wide troughs, with the forks and bends of real ones.
fn lab_ripple(xz: vec2f) -> Ripple {
  let bend = vec2f(gnoise(xz * 0.55), gnoise(xz * 0.55 + 7.0)) * 0.22 + vec2f(gnoise(xz * 2.3 + 3.0), gnoise(xz * 2.3 + 11.0)) * 0.035;
  let q = xz + bend;
  let k = vec2f(0.16, 1.0) * 62.0;
  let phase = dot(q, k);
  let s = sin(phase);
  let amount = (0.35 + 0.65 * smoothstep(-0.5, 0.6, gnoise(xz * 0.35 + 21.0))) * 0.0062;
  // Derivative of exp-shaped crests.
  let e = exp(1.1 * (s - 1.0));
  return Ripple(amount * (e - 0.45) * 2.0, amount * 2.0 * e * 1.1 * cos(phase) * k);
}
// Beyond the simulated square the sand continues from its edge, falling 1:9 out to sea, down to 9 m.
fn lab_bedFar(xz: vec2f) -> f32 {
  let edge = clamp(xz, vec2f(-0.49 * DOMAIN_SIZE), vec2f(0.49 * DOMAIN_SIZE));
  let h = textureSampleLevel(heights, smp, lab_uv(edge), 0.0).x;
  return max(h - max(edge.y - xz.y, 0.0) / 9.0, -9.0);
}
fn lab_inside(xz: vec2f) -> f32 { return smoothstep(0.1, 3.0, 0.5 * DOMAIN_SIZE - max(abs(xz.x), abs(xz.y))); }
fn lab_bed(xz: vec2f) -> f32 {
  return mix(lab_bedFar(xz), textureSampleLevel(heights, smp, lab_uv(xz), 0.0).x, lab_inside(xz));
}
fn lab_bedFine(xz: vec2f) -> f32 {
  let y = lab_bed(xz);
  return y + lab_ripple(xz).h * smoothstep(-0.12, -0.5, y);
}

struct Lit { sun: vec3f, sky: vec3f, dir: vec3f, depth: f32 }
fn lab_lightAt(p: vec3f, n: vec3f, noise: f32) -> Lit {
  let w = under_water(surf, smp, p.xz);
  let level = mix(L.seaLevel, w.x, lab_inside(p.xz));
  let depth = level - p.y;
  let m = lab_medium();
  let vis = shadow_sun(shadowMap, L.shadow0, L.shadow1, L.extents, p, n, noise);
  if (depth < 0.003) {
    return Lit(L.sunlight.rgb * vis, L.skylight.rgb, L.sun.xyz, depth);
  }
  let q = (p.xz - L.caustic.zw * p.y - L.caustic.xy) / L.causticExtent;
  let edge = 1.0 - smoothstep(0.40, 0.49, max(abs(q.x), abs(q.y)));
  let entry = p.xz - L.caustic.zw * p.y;
  let shade = 1.0 - 0.8 * smoothstep(0.35, 1.1, textureSampleLevel(foamTex, smp, lab_uv(entry), 0.0).x);
  let fade = L.causticGain * mix(1.0, 0.35, smoothstep(2.0, 6.0, depth));
  let gain = max(mix(1.0, textureSampleLevel(caustics, smp, q + 0.5, 0.0).x, edge * smoothstep(0.0, 0.1, depth) * fade), 0.0);
  return Lit(under_sunAt(m, depth) * (gain * shade * vis), under_skyAt(m, depth) * mix(1.0, shade, 0.6), m.sun, depth);
}

struct Out { @location(0) color: vec4f, @builtin(frag_depth) depth: f32 }

@vertex fn vsFull(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn fsBed(@builtin(position) px: vec4f) -> Out {
  let r = lab_ray(px.xy);
  let long = length(r);
  let d = r / long;
  let eye = L.eye.xyz;
  var t = L.near * long;
  var last = t;
  var found = false;
  for (var i = 0; i < 110; i++) {
    let p = eye + d * t;
    let gap = p.y - lab_bedFine(p.xz);
    if (gap < 0.0004 * t) { found = true; break; }
    last = t;
    t += max(gap * 0.62 / max(0.22 - d.y, 0.22), 0.0015 * t);
    if (t > 900.0 || (d.y > 0.0 && p.y > 6.0)) { break; }
  }
  if (!found) { return Out(vec4f(lab_sky(d) + lab_disc(d), 1.0), 0.0); }
  var a = last;
  var b = t;
  for (var i = 0; i < 6; i++) {
    let mid = 0.5 * (a + b);
    let p = eye + d * mid;
    if (p.y < lab_bedFine(p.xz)) { b = mid; } else { a = mid; }
  }
  t = 0.5 * (a + b);
  let p = eye + d * t;
  let e = 0.035;
  let slope = vec2f(lab_bed(p.xz + vec2f(e, 0.0)) - lab_bed(p.xz - vec2f(e, 0.0)), lab_bed(p.xz + vec2f(0.0, e)) - lab_bed(p.xz - vec2f(0.0, e))) / (2.0 * e);
  let pixel = t * length(L.rayDown.xyz) / L.size.y;
  let rip = lab_ripple(p.xz);
  let wet = smoothstep(-0.12, -0.5, p.y);
  let keep = exp(-pow(pixel / max(-d.y, 0.05) * 40.0, 2.0));
  // Grain: three sizes that fade as they fall below a pixel.
  var tint = 0.0;
  var bump = vec2f(0.0);
  for (var k = 0; k < 3; k++) {
    let f = array<f32, 3>(190.0, 480.0, 1100.0)[k];
    let g = exp(-pow(pixel * f * 0.9, 2.0)) ;
    if (g < 0.01) { continue; }
    let q = p.xz * f;
    tint += g * gnoise(q) * 0.16;
    bump += g * vec2f(gnoise(q + 31.0), gnoise(q + 57.0)) * 0.16;
  }
  let n = normalize(vec3f(-(slope.x + rip.slope.x * wet * keep + bump.x), 1.0, -(slope.y + rip.slope.y * wet * keep + bump.y)));
  // Lighter crests, darker troughs where fine dark grains and organic matter settle.
  let patchy = 0.5 + 0.5 * gnoise(p.xz * 0.9) + 0.3 * gnoise(p.xz * 3.1);
  var albedo = mix(vec3f(0.335, 0.262, 0.172), vec3f(0.405, 0.325, 0.222), clamp(patchy, 0.0, 1.0));
  albedo *= 1.0 + tint + 26.0 * rip.h * wet * keep;
  let shell = smoothstep(0.80, 0.86, gnoise(p.xz * 21.0)) * exp(-pixel * 300.0);
  albedo = mix(albedo, vec3f(0.62, 0.58, 0.50), 0.6 * shell);
  let light = lab_lightAt(p, vec3f(0.0, 1.0, 0.0), lab_noise(px.xy));
  let c = albedo / under_PI * (light.sun * max(dot(n, light.dir), 0.0) + light.sky * (0.55 + 0.45 * n.y));
  return Out(vec4f(c, 1.0), clamp(lab_depth(t / long), 1e-7, 1.0));
}

fn lab_disc(d: vec3f) -> vec3f {
  let c = 1.0 - dot(d, L.sun.xyz);
  return L.sunlight.rgb * 900.0 * (1.0 - smoothstep(0.7e-5, 1.6e-5, c));
}

// ---------------------------------------------------------------------------
// Rocks
// ---------------------------------------------------------------------------
struct Rock { @builtin(position) pos: vec4f, @location(0) p: vec3f, @location(1) local: vec3f, @location(2) n: vec3f }
@vertex fn vsRock(@location(0) v: vec3f, @location(1) n: vec3f, @builtin(instance_index) i: u32) -> Rock {
  let m = bodies[i];
  let p = (m * vec4f(v, 1.0)).xyz;
  return Rock(L.viewProjJittered * vec4f(p, 1.0), p, v * length(m[0].xyz), normalize((m * vec4f(n, 0.0)).xyz));
}
@fragment fn fsRock(v: Rock) -> @location(0) vec4f {
  let l = v.local;
  let w = pow(abs(v.n), vec3f(4.0));
  let k = w / (w.x + w.y + w.z);
  let fine = k.x * fbm2(l.yz * 34.0, 4) + k.y * fbm2(l.xz * 34.0, 4) + k.z * fbm2(l.xy * 34.0, 4);
  let wide = k.x * fbm2(l.yz * 5.0, 3) + k.y * fbm2(l.xz * 5.0, 3) + k.z * fbm2(l.xy * 5.0, 3);
  let g = vec3f(dpdx(fine), dpdy(fine), 0.0);
  let t = dpdx(v.p);
  let b = dpdy(v.p);
  let bent = (cross(b, v.n) * g.x + cross(v.n, t) * g.y) / max(abs(dot(t, cross(b, v.n))), 1e-9);
  let n = normalize(v.n - 0.006 * bent * sign(dot(t, cross(b, v.n))));
  var albedo = mix(vec3f(0.115, 0.105, 0.095), vec3f(0.27, 0.235, 0.19), clamp(0.5 + 0.9 * wide + 0.6 * fine, 0.0, 1.0));
  // Coralline crust and algae on what stays under water.
  let grown = smoothstep(0.05, -0.35, v.p.y) * smoothstep(0.0, 0.8, v.n.y + wide);
  albedo = mix(albedo, mix(vec3f(0.10, 0.12, 0.045), vec3f(0.20, 0.12, 0.11), clamp(0.5 + fine, 0.0, 1.0)), 0.55 * grown);
  let light = lab_lightAt(v.p, n, lab_noise(v.pos.xy));
  let c = albedo / under_PI * (light.sun * max(dot(n, light.dir), 0.0) + light.sky * (0.5 + 0.5 * n.y) + light.sky * L.bed.rgb * (0.5 - 0.5 * n.y));
  return vec4f(c, 1.0);
}

// ---------------------------------------------------------------------------
// Water surface: a polar mesh around the eye, finest where the lens may cut it
// ---------------------------------------------------------------------------
const SPOKES = 640u;
const RINGS = 900u;
struct Wave { @builtin(position) pos: vec4f, @location(0) p: vec3f, @location(1) flat_xz: vec2f }

fn lab_level(xz: vec2f, spacing: f32) -> vec4f {
  let w = under_water(surf, smp, xz);
  let k = lab_inside(xz);
  let depth = mix(L.seaLevel - lab_bedFar(xz), w.y, k);
  let heave = ocean_displace(oceanMove, oceanSmp, xz, spacing, ocean_attenuation(depth, 0.0, 1.0));
  let shift = heave.xz * smoothstep(0.35, 1.0, depth);
  return vec4f(xz.x + shift.x, mix(L.seaLevel, w.x, k) + heave.y, xz.y + shift.y, depth);
}

@vertex fn vsWater(@builtin(vertex_index) vi: u32) -> Wave {
  let quad = vi / 6u;
  var corner = array<vec2u, 6>(vec2u(0, 0), vec2u(0, 1), vec2u(1, 0), vec2u(1, 0), vec2u(0, 1), vec2u(1, 1));
  let g = vec2u(quad % SPOKES, quad / SPOKES) + corner[vi % 6u];
  let a = -f32(g.x % SPOKES) / f32(SPOKES) * 2.0 * under_PI; // front faces look up
  let r = 0.06 * (exp(f32(g.y) * 0.01065) - 1.0);
  let xz = L.eye.xz + r * vec2f(cos(a), sin(a));
  let w = lab_level(xz, max(0.011 * r, 0.004));
  return Wave(L.viewProjJittered * vec4f(w.xyz, 1.0), w.xyz, xz);
}

@fragment fn fsWater(v: Wave, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let dx = dpdx(v.flat_xz);
  let dy = dpdy(v.flat_xz);
  let xz = v.flat_xz;
  let k = lab_inside(xz);
  let uv = lab_uv(xz);
  let w = under_water(surf, smp, xz);
  let depth = mix(L.seaLevel - lab_bedFar(xz), w.y, k);
  let fm = textureSampleLevel(foamTex, smp, uv, 0.0) * k;
  let waves = ocean_slope(oceanSlope, oceanSmp, xz, dx, dy, ocean_attenuation(depth, clamp(fm.x, 0.0, 1.0), 1.0), L.tail);
  let opaque = textureLoad(sceneDepth, vec2i(v.pos.xy), 0);
  if (opaque > v.pos.z || depth < 0.002) { discard; }
  let slope = textureSampleLevel(slopes, smp, uv, 0.0).xy * k + waves.slope;
  let variance = waves.variance + vec3f(1.0e-5, 1.0e-5, 0.0);
  let eye = L.eye.xyz;
  let toward = v.p - eye;
  let dist = length(toward);
  let dir = toward / dist;
  let m = lab_medium();
  let noise = lab_noise(v.pos.xy);

  // Foam: a simple lacy cover that drifts with the water.
  let drift = textureSampleLevel(driftTex, smp, uv, 0.0);
  let pa = xz - drift.xy;
  let lace = 0.5 + 0.42 * gnoise(pa * 4.6) + 0.26 * gnoise(pa * 11.0 + 3.0) + 0.15 * gnoise(pa * 31.0);
  let density = fm.x;
  let cover = smoothstep(lace - 0.10, lace + 0.12, density * 1.05) * smoothstep(0.0, 0.1, density);

  if (L.debug == 1.0) { return select(vec4f(1.0, 0.0, 0.0, 1.0), vec4f(0.0, 1.0, 0.0, 1.0), front); }
  if (L.debug == 2.0) { return vec4f(sqrt(waves.variance.xy) * 10.0, 0.0, 1.0); }
  if (!front) {
    let fine = under_detail(xz, L.time, slope, variance, max(length(dx), length(dy)), L.tail.zw);
    let rays = under_rays(dir, fine.slope, fine.variance, noise);
    let a = under_mirror(m, heights, caustics, foamTex, scene, sceneDepth, smp, L.viewProj, vec4f(1.0, 1.0, 0.0, 0.0), lab_light(), v.p, rays.bedA.xyz, v.p.y, vec2f(0.0));
    let b = under_mirror(m, heights, caustics, foamTex, scene, sceneDepth, smp, L.viewProj, vec4f(1.0, 1.0, 0.0, 0.0), lab_light(), v.p, rays.bedB.xyz, v.p.y, vec2f(0.0));
    let foam = under_foam(m, cover, density * (0.5 + lace));
    let c = under_surface(dir, L.sun.xyz, L.sunlight.rgb, fine.slope, fine.variance, rays, lab_sky(rays.skyA.xyz), lab_sky(rays.skyB.xyz), a, b, foam);
    return vec4f(c, 1.0);
  }

  // From above: mirrored sky, refracted bed, and the same medium.
  let n = normalize(vec3f(-slope.x, 1.0, -slope.y));
  let cosine = max(-dot(dir, n), 0.02);
  var up = reflect(dir, n);
  up.y = abs(up.y);
  let f = under_fresnelDown(cosine);
  let t = refract(dir, n, 1.0 / under_IOR);
  let hit = under_bedHit(heights, smp, v.p, t, 30.0);
  let px = L.viewProj * vec4f(hit.xyz, 1.0);
  let bent = px.xy / max(px.w, 1e-6) * vec2f(0.5, -0.5) + 0.5;
  // The refracted point may lie off screen: the shift shrinks to nothing towards the edges.
  let edge = smoothstep(0.0, 0.08, min(min(bent.x, 1.0 - bent.x), min(bent.y, 1.0 - bent.y))) * step(0.0, px.w);
  var at = clamp(mix(v.pos.xy / L.size, bent, edge), vec2f(0.001), vec2f(0.999));
  var z = textureLoad(sceneDepth, vec2i(at * L.size), 0);
  if (z > v.pos.z) { at = v.pos.xy / L.size; z = opaque; }
  let r = lab_ray(at * L.size);
  let seen = eye + r * lab_view(max(z, 1e-7));
  let haze = under_haze(m, t, 0.0, min(length(seen - v.p), 60.0));
  let body = textureSampleLevel(scene, smp, at, 0.0).rgb * haze.keep + haze.light;
  let glitter = min(ocean_glitter(-dir, L.sun.xyz, slope, variance), 2.0e3);
  var c = body * (1.0 - f) + lab_sky(up) * f + L.sunlight.rgb * glitter;
  c = mix(c, vec3f(0.86) / under_PI * (L.sunlight.rgb * (0.1 + 0.85 * max(L.sun.y, 0.0)) + L.skylight.rgb), cover);
  return vec4f(c, 1.0);
}
