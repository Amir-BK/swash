// Open sea for the ocean lab: displaced polar grid, rough reflection, glitter, water body.
// Prepended by the host: struct View, the ocean library, SEGMENTS.

@group(0) @binding(0) var<uniform> V: View;
@group(0) @binding(1) var oceanMove: texture_2d_array<f32>;
@group(0) @binding(2) var oceanSlope: texture_2d_array<f32>;
@group(0) @binding(3) var oceanSmp: sampler;
@group(0) @binding(4) var skyTable: texture_2d<f32>;
@group(0) @binding(5) var skySmp: sampler;
@group(0) @binding(6) var<storage, read> lights: array<vec4f, 2>;

const LAB_PI = 3.14159265;
const EARTH_RADIUS = 7.4e6; // with standard refraction

fn lab_sky(dir: vec3f) -> vec3f {
  let flat = normalize(V.sun.xz + vec2f(0.0, 1e-6));
  let h = normalize(dir.xz + vec2f(1e-6, 0.0));
  let azimuth = acos(clamp(dot(h, flat), -1.0, 1.0)) / LAB_PI;
  let elevation = sqrt(clamp(asin(clamp(dir.y, 0.0, 1.0)) / (0.5 * LAB_PI), 0.0, 1.0));
  return textureSampleLevel(skyTable, skySmp, vec2f(azimuth, elevation), 0.0).rgb;
}

// ---------------------------------------------------------------------------
// Sky pass
// ---------------------------------------------------------------------------
struct SkyOut { @builtin(position) p: vec4f, @location(0) ray: vec3f }

@vertex fn sky_vs(@builtin(vertex_index) i: u32) -> SkyOut {
  let q = vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0;
  var o: SkyOut;
  o.p = vec4f(q, 0.0, 1.0);
  o.ray = V.forward + V.right * q.x * V.lens.x + V.up * q.y * V.lens.y;
  return o;
}

@fragment fn sky_fs(i: SkyOut) -> @location(0) vec4f {
  let d = normalize(i.ray);
  var c = lab_sky(d);
  let angle = acos(clamp(dot(d, V.sun), -1.0, 1.0));
  // Keep the disc in half float range; bloom does the rest.
  let disc = 1.0 - smoothstep(0.0044, 0.0060, angle);
  c += lights[0].rgb * disc * 400.0;
  return vec4f(c, 1.0);
}

// ---------------------------------------------------------------------------
// Swell stand-in: long waves come from another module in the product
// ---------------------------------------------------------------------------
fn swell_height(xz: vec2f) -> f32 {
  var h = 0.0;
  for (var i = 0; i < 12; i++) {
    let w = V.swell[i];
    h += V.swellAmp[i].x * cos(dot(w.xy, xz) - w.z * V.time + w.w);
  }
  return h;
}

struct Swell { slope: vec2f, variance: vec3f }
fn swell_slope(xz: vec2f, dx: vec2f, dy: vec2f) -> Swell {
  var s = Swell(vec2f(0.0), vec3f(0.0));
  for (var i = 0; i < 12; i++) {
    let w = V.swell[i];
    let a = V.swellAmp[i].x;
    let px = dot(w.xy, dx);
    let py = dot(w.xy, dy);
    let keep = exp(-(px * px + py * py) / 12.0);
    s.slope -= w.xy * a * keep * sin(dot(w.xy, xz) - w.z * V.time + w.w);
    s.variance += 0.5 * a * a * (1.0 - keep * keep) * vec3f(w.x * w.x, w.y * w.y, w.x * w.y);
  }
  return s;
}

// Depth profile of the shelf in front of the beach, shore line at z = V.shore.
fn water_depth(xz: vec2f) -> f32 {
  let s = max(V.shore - xz.y + 1.6 * ocean_noise(xz * 0.045) + 0.5 * ocean_noise(xz * 0.17), 0.05);
  let ramp = 0.1 * s + 0.0052 * max(s - 4.0, 0.0) * max(s - 4.0, 0.0);
  return 3.05 * (1.0 - exp(-ramp / 3.05 * 1.12)) + 9.0 * smoothstep(34.0, 190.0, s);
}

// ---------------------------------------------------------------------------
// Sea pass
// ---------------------------------------------------------------------------
// Stand-in for the foam module: bubbles and holes, cover = share of the area that is white.
fn foam_cover(xz: vec2f, cover: f32, footprint: f32) -> f32 {
  if (cover < 0.004) { return 0.0; }
  var lace = 0.0;
  var p = xz * 1.9 + 0.35 * vec2f(ocean_noise(xz * 2.7), ocean_noise(xz * 2.7 + 19.0));
  var gain = 0.5;
  for (var o = 0; o < 5; o++) {
    // Walls between bubble rafts: ridges of the noise.
    lace += gain * (1.0 - abs(ocean_noise(p)) * 1.9);
    p = mat2x2f(1.62, 1.18, -1.18, 1.62) * p + 7.7;
    gain *= 0.56;
  }
  let level = 1.02 - 1.25 * sqrt(clamp(cover, 0.0, 1.0));
  let sharp = smoothstep(level - 0.06, level + 0.22, lace);
  return clamp(mix(sharp, cover, clamp(footprint * 3.0, 0.0, 1.0)), 0.0, 1.0);
}

struct SeaOut {
  @builtin(position) p: vec4f,
  @location(0) xz: vec2f,
  @location(1) world: vec3f,
}

@vertex fn sea_vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ring: u32) -> SeaOut {
  let side = vi & 1u;
  let step = f32(ring + side);
  let angle = V.yaw + (f32(vi >> 1u) / f32(SEGMENTS) - 0.5) * V.grid.z;
  let r = select(V.grid.x * exp(step * V.grid.y), 0.0, ring + side == 0u);
  let xz = V.eye.xz + r * vec2f(sin(angle), -cos(angle));
  let spacing = max(r * V.grid.y, r * V.grid.z / f32(SEGMENTS));
  let gust = ocean_gusts(xz, V.tail.zw, V.travel, spacing, V.gusts);
  let keep = ocean_attenuation(water_depth(xz), 0.0, V.shelter) * gust;
  let d = ocean_displace(oceanMove, oceanSmp, xz, spacing, keep);
  var world = vec3f(xz.x + d.x, d.y, xz.y + d.z);
  world.y += swell_height(xz) * exp(-pow(spacing / 9.0, 2.0)) - r * r / (2.0 * EARTH_RADIUS);
  var o: SeaOut;
  o.p = V.viewProj * vec4f(world, 1.0);
  o.xz = xz;
  o.world = world;
  return o;
}

fn sand(xz: vec2f) -> vec3f {
  let n = ocean_noise(xz * 0.7) * 0.5 + ocean_noise(xz * 2.3) * 0.3 + ocean_noise(xz * 7.1) * 0.2;
  return vec3f(0.44, 0.345, 0.225) * (1.0 + 0.16 * n);
}

@fragment fn sea_fs(i: SeaOut) -> @location(0) vec4f {
  let dx = dpdx(i.xz);
  let dy = dpdy(i.xz);
  let toEye = V.eye - i.world;
  let distance = length(toEye);
  let view = toEye / distance;
  let footprint = max(length(dx), length(dy));

  let depth = water_depth(i.xz);
  let gust = ocean_gusts(i.xz, V.tail.zw, V.travel, footprint, V.gusts);
  let keep = ocean_attenuation(depth, 0.0, V.shelter) * gust;
  let s = ocean_slope(oceanSlope, oceanSmp, i.xz, dx, dy, keep, V.tail);
  let w = swell_slope(i.xz, dx, dy);
  let slope = s.slope + w.slope;
  let variance = s.variance + w.variance;

  if (V.mode > 0.5 && V.mode < 1.5) { return vec4f(0.5 + slope * 2.0, 0.5, 1.0); }
  if (V.mode > 1.5 && V.mode < 2.5) { return vec4f(sqrt(variance.xy) * 4.0, 0.0, 1.0); }

  let sunLight = lights[0].rgb;
  let skyLight = lights[1].rgb;
  let r = ocean_reflection(view, slope, variance);
  var colour = r.a.w * lab_sky(r.a.xyz) + r.b.w * lab_sky(r.b.xyz);
  colour += V.size.z * sunLight * min(ocean_glitter(view, V.sun, slope, variance), 40.0);

  // Water body: refracted view ray down to the sand, Beer-Lambert both ways.
  let absorb = vec3f(0.48, 0.115, 0.105);
  let back = vec3f(0.0011, 0.0046, 0.0052);
  let inside = refract(-view, r.normal, 1.0 / 1.333);
  let down = max(-inside.y, 0.25);
  let path = depth / down;
  let floorAt = i.xz + inside.xz * path;
  let below = 1.0 - ocean_fresnel(max(V.sun.y, 0.05));
  let sunIn = sunLight * V.sun.y * below;
  let into = sqrt(1.0 - (1.0 - V.sun.y * V.sun.y) / 1.777);
  let daylight = sunIn * exp(-absorb * depth / into) + skyLight * 0.93 * exp(-absorb * depth * 1.2);
  let bed = sand(floorAt) / LAB_PI * daylight * exp(-absorb * path);
  let surfaceLight = sunIn + skyLight * 0.93;
  let deep = back / (absorb + back) * surfaceLight / LAB_PI * 0.9;
  // Thin crests between eye and sun glow.
  let through = pow(max(dot(-view, V.sun), 0.0), 4.0) * clamp(s.height * 4.0 + 0.1, 0.0, 1.0);
  let body = bed + deep * (1.0 - exp(-(absorb + back) * path * 1.6)) + vec3f(0.002, 0.022, 0.016) * sunLight * through * 0.25;
  colour += r.transmitted * body * 0.56;

  let white = foam_cover(i.xz, s.whitecap, footprint);
  let n = ocean_normal(slope);
  colour = mix(colour, vec3f(0.78) * (sunLight * max(dot(n, V.sun), 0.0) + skyLight) / LAB_PI, white);

  // A little air between the eye and the horizon.
  let haze = 1.0 - exp(-distance / 26000.0);
  colour = mix(colour, lab_sky(normalize(vec3f(-view.x, 0.012, -view.z))), haze);
  return vec4f(colour, 1.0);
}

// ---------------------------------------------------------------------------
// Map: straight down, for repetition checks. lens.x = metres across the image.
// ---------------------------------------------------------------------------
@fragment fn map_fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let scale = V.lens.x / V.size.x;
  let xz = V.eye.xz + (p.xy - 0.5 * V.size.xy) * scale;
  let keep = ocean_attenuation(12.0, 0.0, 1.0);
  let s = ocean_slope(oceanSlope, oceanSmp, xz, vec2f(scale, 0.0), vec2f(0.0, scale), keep, V.tail);
  if (V.mode > 5.5) { return vec4f(vec3f(foam_cover(xz, s.whitecap, scale)), 1.0); }
  if (V.mode > 4.5) { return vec4f(vec3f(s.whitecap), 1.0); }
  if (V.mode > 3.5) { return vec4f(vec3f(0.5 + 1.2 * s.height), 1.0); }
  return vec4f(0.5 + s.slope * 2.5, 0.5 + s.whitecap * 0.5, 1.0);
}

// ---------------------------------------------------------------------------
// Cost of the library per pixel: flat sea over the full screen. mode 10 = sky only.
// ---------------------------------------------------------------------------
@fragment fn cost_fs(i: SkyOut) -> @location(0) vec4f {
  var d = normalize(i.ray);
  d.y = -max(abs(d.y), 0.002);
  let xz = V.eye.xz - d.xz * V.eye.y / d.y;
  let dx = dpdx(xz);
  let dy = dpdy(xz);
  if (V.mode > 9.5) { return vec4f(lab_sky(vec3f(d.x, -d.y, d.z)) + (dx + dy).xyx * 1e-9, 1.0); }
  let keep = ocean_attenuation(12.0, 0.0, 1.0) * ocean_gusts(xz, V.tail.zw, V.travel, max(length(dx), length(dy)), V.gusts);
  let s = ocean_slope(oceanSlope, oceanSmp, xz, dx, dy, keep, V.tail);
  let r = ocean_reflection(-d, s.slope, s.variance);
  let sky = r.a.w * lab_sky(r.a.xyz) + r.b.w * lab_sky(r.b.xyz);
  return vec4f(sky + lights[0].rgb * ocean_glitter(-d, V.sun, s.slope, s.variance) + s.whitecap, 1.0);
}
