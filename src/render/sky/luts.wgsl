// Look-up tables of the atmosphere (after Bruneton 2008/2017 and Hillaire 2020), on four wavelengths.
// Compiled behind generated ATM_* constants (see tables.ts) and src/shaders/sky.wgsl.
// Lengths in kilometres. atmosphere.ts is the CPU twin of this file.

struct AtmAir {            // sea level coefficients per kilometre
  rayleigh: vec4f,
  marine: vec4f,
  fine: vec4f,
  ozone: vec4f,
}

struct AtmLight {
  direction: vec4f,        // xyz towards the light, w = 1 when the light is on
  toRed: vec4f,            // spectral rows including the strength of the light
  toGreen: vec4f,
  toBlue: vec4f,
}

struct AtmRay {
  start: f32,              // height
  cosine: f32,             // of the zenith angle
  length: f32,
  hitsGround: bool,
}

// ------------------------------------------------------------------------------------ medium

// Relative densities of air, sea salt, fine aerosol and ozone.
fn atm_density(h: f32) -> vec4f {
  return vec4f(exp(-h * ATM_INV_HEIGHT), max(0.0, 1.0 - abs(h - ATM_OZONE_CENTRE) / ATM_OZONE_HALF_WIDTH));
}

fn atm_ray(h: f32, cosine: f32) -> AtmRay {
  let r = ATM_GROUND + h;
  let b = r * cosine;
  let ground = b * b - h * (2.0 * ATM_GROUND + h);
  if (cosine < 0.0 && ground >= 0.0) { return AtmRay(h, cosine, -b - sqrt(ground), true); }
  return AtmRay(h, cosine, -b + sqrt(max(b * b + (ATM_TOP - h) * (2.0 * ATM_GROUND + ATM_TOP + h), 0.0)), false);
}

// x: height, y: distance from the planet's centre, at `x` along the ray. Written so that the small
// heights do not drown in the rounding error of the planet's radius.
fn atm_height(ray: AtmRay, x: f32) -> vec2f {
  let r0 = ATM_GROUND + ray.start;
  let q = x * x + 2.0 * r0 * ray.cosine * x;
  let r = sqrt(r0 * r0 + q);
  return vec2f(max((ray.start * (2.0 * ATM_GROUND + ray.start) + q) / (r + ATM_GROUND), 0.0), r);
}

// ------------------------------------------------------------------------------------ optical columns

// Table of column densities to space. Geometry only: haze and ozone enter at look-up time.
fn atm_columns_uv(h: f32, cosine: f32) -> vec2f {
  let r = ATM_GROUND + h;
  let rho = sqrt(h * (2.0 * ATM_GROUND + h));
  let d = -r * cosine + sqrt(max(r * r * cosine * cosine + (ATM_TOP - h) * (2.0 * ATM_GROUND + ATM_TOP + h), 0.0));
  let dMin = ATM_TOP - h;
  let x = sky_saturate((d - dMin) / (rho + ATM_HORIZON - dMin));
  let y = sky_saturate(rho / ATM_HORIZON);
  return (vec2f(x, y) * (ATM_COLUMNS_SIZE - 1.0) + 0.5) / ATM_COLUMNS_SIZE;
}

@group(0) @binding(0) var outColumns: texture_storage_2d<rgba32float, write>;

@compute @workgroup_size(8, 8)
fn columns_main(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2f(id.xy) / (ATM_COLUMNS_SIZE - 1.0);
  let rho = ATM_HORIZON * p.y;
  let h = rho * rho / (sqrt(rho * rho + ATM_GROUND * ATM_GROUND) + ATM_GROUND);
  let dMin = ATM_TOP - h;
  let d = dMin + (rho + ATM_HORIZON - dMin) * p.x;
  let cosine = select(clamp(((ATM_TOP - h) * (2.0 * ATM_GROUND + ATM_TOP + h) - d * d) / (2.0 * (ATM_GROUND + h) * d), -1.0, 1.0), 1.0, d < 1e-4);
  let ray = AtmRay(h, cosine, d, false);
  var sum = vec4f(0.0);
  let steps = 160.0;
  for (var i = 0.5; i < steps; i += 1.0) {
    let t = i / steps;
    sum += atm_density(atm_height(ray, d * t * t).x) * (2.0 * d * t / steps);
  }
  textureStore(outColumns, id.xy, sum);
}

// Transmittance to space, ignoring the planet.
fn atm_to_space(columns: texture_2d<f32>, smp: sampler, air: AtmAir, h: f32, cosine: f32) -> vec4f {
  let c = textureSampleLevel(columns, smp, atm_columns_uv(h, cosine), 0.0);
  return exp(-(air.rayleigh * c.x + air.marine * c.y + air.fine * c.z + air.ozone * c.w));
}

// As above, times the share of the light's disc that clears the planet's edge.
fn atm_light(columns: texture_2d<f32>, smp: sampler, air: AtmAir, h: f32, cosine: f32) -> vec4f {
  let r = ATM_GROUND + h;
  let sinHorizon = ATM_GROUND / r;
  let cosHorizon = -sqrt(h * (2.0 * ATM_GROUND + h)) / r;
  let visible = smoothstep(-sinHorizon * ATM_SUN_RADIUS, sinHorizon * ATM_SUN_RADIUS, cosine - cosHorizon);
  if (visible <= 0.0) { return vec4f(0.0); }
  return atm_to_space(columns, smp, air, h, cosine) * visible;
}

// ------------------------------------------------------------------------------------ bounced light

// Mean radiance of every scattering order above the first, per unit irradiance. Stored as fourth
// roots, because the values fall off exponentially once the light is below the horizon.
fn atm_bounced(bounce: texture_2d<f32>, smp: sampler, h: f32, cosine: f32) -> vec4f {
  let p = vec2f(0.5 + 0.5 * sign(cosine) * sqrt(abs(cosine)), sqrt(sky_saturate(h / ATM_TOP)));
  let root = textureSampleLevel(bounce, smp, (p * (ATM_BOUNCE_SIZE - 1.0) + 0.5) / ATM_BOUNCE_SIZE, 0.0);
  let square = root * root;
  return square * square;
}

@group(0) @binding(0) var<uniform> gAir: AtmAir;
@group(0) @binding(1) var gColumns: texture_2d<f32>;
@group(0) @binding(2) var gSmp: sampler;
@group(0) @binding(3) var outBounce: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn bounce_main(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2f(id.xy) / (ATM_BOUNCE_SIZE - 1.0);
  let u = p.x * 2.0 - 1.0;
  let cosLight = sign(u) * u * u;
  let sinLight = sqrt(max(1.0 - cosLight * cosLight, 0.0));
  let h = clamp(p.y * p.y * ATM_TOP, ATM_EYE, ATM_TOP - 0.01);
  var second = vec4f(0.0);
  var gain = vec4f(0.0);
  let steps = 24;
  // Rays gather next to the horizon, where they cross the most air. Splitting the integral there
  // keeps the jump between ground and space out of both halves.
  let horizon = -sqrt(h * (2.0 * ATM_GROUND + h)) / (ATM_GROUND + h);
  for (var n = 0; n < ATM_NODES_DOWN + ATM_NODES_UP; n++) {
    let span = select(1.0, -1.0, n < ATM_NODES_DOWN) - horizon;
    let cosine = horizon + span * ATM_NODE_X[n] * ATM_NODE_X[n];
    let sine = sqrt(1.0 - cosine * cosine);
    let ray = atm_ray(h, cosine);
    let weight = ATM_NODE_W[n] * ATM_NODE_X[n] * abs(span);
    var tau = vec4f(0.0);
    for (var k = 0; k < steps; k++) {
      let t = (f32(k) + 0.5) / f32(steps);
      let x = ray.length * t * t;
      let dx = 2.0 * ray.length * t / f32(steps);
      let at = atm_height(ray, x);
      let density = atm_density(at.x);
      let extinction = gAir.rayleigh * density.x + gAir.marine * density.y + gAir.fine * density.z + gAir.ozone * density.w;
      let scatter = gAir.rayleigh * density.x + gAir.marine * (density.y * ATM_MARINE_ALBEDO) + gAir.fine * (density.z * ATM_FINE_ALBEDO);
      let emitted = scatter * exp(-tau) * (1.0 - exp(-extinction * dx)) / max(extinction, vec4f(1e-12));
      tau += extinction * dx;
      gain += weight * emitted;
      var lit = vec4f(0.0);
      for (var m = 0; m < ATM_AZIMUTHS; m++) {
        let nu = cosine * cosLight + sine * sinLight * cos(SKY_PI * (f32(m) + 0.5) / f32(ATM_AZIMUTHS));
        lit += atm_light(gColumns, gSmp, gAir, at.x, ((ATM_GROUND + h) * cosLight + x * nu) / at.y);
      }
      second += emitted * lit * (weight / (f32(ATM_AZIMUTHS) * 4.0 * SKY_PI));
    }
    if (ray.hitsGround) {
      var lit = vec4f(0.0);
      for (var m = 0; m < ATM_AZIMUTHS; m++) {
        let nu = cosine * cosLight + sine * sinLight * cos(SKY_PI * (f32(m) + 0.5) / f32(ATM_AZIMUTHS));
        let incidence = ((ATM_GROUND + h) * cosLight + ray.length * nu) / ATM_GROUND;
        lit += atm_light(gColumns, gSmp, gAir, ATM_EYE, incidence) * max(incidence, 0.0);
      }
      second += exp(-tau) * lit * (weight / f32(ATM_AZIMUTHS) * ATM_PLANET_ALBEDO / SKY_PI);
    }
  }
  textureStore(outBounce, id.xy, sqrt(sqrt(second / (1.0 - gain))));
}

// ------------------------------------------------------------------------------------ scattering towards the eye

// One light source, in its own frame: x = azimuth away from the light (0..180 degrees), y = square
// root of elevation. The forward peaks of both aerosols are left out and applied per pixel later,
// so the glow around the sun never shows the resolution of this table.
@group(0) @binding(3) var gBounce: texture_2d<f32>;
@group(0) @binding(4) var<uniform> gLight: AtmLight;
@group(0) @binding(5) var outSmooth: texture_storage_2d<rgba32float, write>;
@group(0) @binding(6) var outMarine: texture_storage_2d<rgba32float, write>;
@group(0) @binding(7) var outFine: texture_storage_2d<rgba32float, write>;

fn atm_rgb(spectral: vec4f, l: AtmLight) -> vec4f {
  return vec4f(dot(spectral, l.toRed), dot(spectral, l.toGreen), dot(spectral, l.toBlue), 0.0);
}

@compute @workgroup_size(8, 8)
fn scatter_main(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2f(id.xy) / (ATM_SCATTER_SIZE - 1.0);
  let azimuth = p.x * SKY_PI;
  let elevation = p.y * p.y * 0.5 * SKY_PI;
  let cosine = sin(elevation);
  let sinLight = gLight.direction.y;
  let nu = cosine * sinLight + cos(elevation) * sqrt(max(1.0 - sinLight * sinLight, 0.0)) * cos(azimuth);
  let ray = AtmRay(ATM_EYE, cosine, atm_ray(ATM_EYE, max(cosine, 0.0)).length, false);
  var through = vec4f(1.0);
  var rayleigh = vec4f(0.0);
  var marine = vec4f(0.0);
  var fine = vec4f(0.0);
  var bounced = vec4f(0.0);
  let steps = 72;
  for (var k = 0; k < steps; k++) {
    let t = (f32(k) + 0.5) / f32(steps);
    let x = ray.length * t * t;
    let dx = 2.0 * ray.length * t / f32(steps);
    let at = atm_height(ray, x);
    let density = atm_density(at.x);
    let sr = gAir.rayleigh * density.x;
    let sm = gAir.marine * (density.y * ATM_MARINE_ALBEDO);
    let sf = gAir.fine * (density.z * ATM_FINE_ALBEDO);
    let extinction = sr + gAir.marine * density.y + gAir.fine * density.z + gAir.ozone * density.w;
    let fade = exp(-extinction * dx);
    let path = through * (1.0 - fade) / max(extinction, vec4f(1e-12));
    let mu = ((ATM_GROUND + ATM_EYE) * sinLight + x * nu) / at.y;
    let lit = path * atm_light(gColumns, gSmp, gAir, at.x, mu);
    rayleigh += sr * lit;
    marine += sm * lit;
    fine += sf * lit;
    bounced += (sr + sm + sf) * path * atm_bounced(gBounce, gSmp, at.x, mu);
    through *= fade;
  }
  textureStore(outSmooth, id.xy, atm_rgb(rayleigh * (3.0 / (16.0 * SKY_PI)) * (1.0 + nu * nu) + bounced, gLight));
  textureStore(outMarine, id.xy, atm_rgb(marine, gLight));
  textureStore(outFine, id.xy, atm_rgb(fine, gLight));
}

// ------------------------------------------------------------------------------------ world space sky map

@group(0) @binding(0) var<uniform> gSun: AtmLight;
@group(0) @binding(1) var<uniform> gMoon: AtmLight;
@group(0) @binding(3) var gSunSmooth: texture_2d<f32>;
@group(0) @binding(4) var gSunMarine: texture_2d<f32>;
@group(0) @binding(5) var gSunFine: texture_2d<f32>;
@group(0) @binding(6) var gMoonSmooth: texture_2d<f32>;
@group(0) @binding(7) var gMoonMarine: texture_2d<f32>;
@group(0) @binding(8) var gMoonFine: texture_2d<f32>;
@group(0) @binding(9) var outView: texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var<uniform> gGlow: vec4f;

fn atm_marine_phase(cosine: f32) -> f32 {
  return ATM_MARINE_WEIGHT.x * sky_lobe(cosine, ATM_MARINE_G.x) + ATM_MARINE_WEIGHT.y * sky_lobe(cosine, ATM_MARINE_G.y) + ATM_MARINE_WEIGHT.z * sky_lobe(cosine, ATM_MARINE_G.z);
}

fn atm_scattered(layerSmooth: texture_2d<f32>, layerMarine: texture_2d<f32>, layerFine: texture_2d<f32>, s: sampler, towards: vec3f, dir: vec3f, t: f32) -> vec3f {
  let a = towards.xz;
  let b = dir.xz;
  // Angle between the horizontal parts; atan2 stays exact near 0 and 180 degrees.
  let azimuth = abs(atan2(a.x * b.y - a.y * b.x, dot(a, b) + 1e-12));
  let uv = (vec2f(azimuth / SKY_PI, t) * (ATM_SCATTER_SIZE - 1.0) + 0.5) / ATM_SCATTER_SIZE;
  let cosine = dot(towards, dir);
  return textureSampleLevel(layerSmooth, s, uv, 0.0).rgb
    + textureSampleLevel(layerMarine, s, uv, 0.0).rgb * atm_marine_phase(cosine)
    + textureSampleLevel(layerFine, s, uv, 0.0).rgb * sky_lobe(cosine, ATM_FINE_G);
}

@compute @workgroup_size(8, 8)
fn view_main(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2f(textureDimensions(outView));
  let dir = sky_view_direction((vec2f(id.xy) + 0.5) / size, size);
  let t = f32(id.y) / (size.y - 1.0);
  var radiance = atm_scattered(gSunSmooth, gSunMarine, gSunFine, gSmp, gSun.direction.xyz, dir, t);
  if (gMoon.direction.w > 0.0) { radiance += atm_scattered(gMoonSmooth, gMoonMarine, gMoonFine, gSmp, gMoon.direction.xyz, dir, t); }
  // Air glow brightens towards the horizon, where the line of sight crosses more of its layer.
  radiance += gGlow.rgb * (1.0 + 1.6 * pow(1.0 - dir.y, 4.0));
  textureStore(outView, id.xy, vec4f(max(radiance, vec3f(0.0)), 1.0));
}

// ------------------------------------------------------------------------------------ reflection map

@group(0) @binding(0) var gView: texture_2d<f32>;
@group(0) @binding(1) var gCirrus: texture_2d<f32>;
@group(0) @binding(3) var gData: texture_2d<f32>;
@group(0) @binding(4) var gCirrusSmp: sampler;
@group(0) @binding(5) var outReflection: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var gFormations: texture_2d<f32>;

// Mip 0: what a perfect mirror sees.
@compute @workgroup_size(8, 8)
fn mirror_main(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2f(textureDimensions(outReflection));
  let dir = sky_octahedral_direction(vec2f(id.xy) / (size - 1.0));
  var radiance: vec3f;
  if (dir.y < 0.0) {
    radiance = sky_ground(gView, gSmp, gData, dir);
  } else {
    radiance = sky_radiance(gView, gSmp, dir);
    if (textureLoad(gData, vec2i(SKY_SLOT_CIRRUS_LIGHT, 0), 0).w > 0.0) {
      // Fibres are thinner than a texel, four samples keep their mirror image smooth.
      var cloud = vec4f(0.0);
      for (var i = 0; i < 4; i++) {
        let offset = vec2f(f32(i & 1) * 0.5 + f32(i >> 1u) * 0.25, f32(i >> 1u) * 0.5 - f32(i & 1) * 0.25) - vec2f(0.375, 0.125);
        let tap = sky_octahedral_direction(clamp((vec2f(id.xy) + offset) / (size - 1.0), vec2f(0.0), vec2f(1.0)));
        cloud += 0.25 * sky_cirrus(gData, gCirrus, gCirrusSmp, vec3f(tap.x, abs(tap.y), tap.z), 4.0 / size.x);
      }
      radiance = radiance * mix(1.0, cloud.a, 0.25) + cloud.rgb;
    }
    if (textureLoad(gData, vec2i(SKY_SLOT_CUMULUS_LIGHT, 0), 0).w > 0.0) {
      let low = sky_cumulus(gData, gCirrus, gCirrusSmp, dir, 4.0 / size.x);
      radiance = radiance * mix(1.0, low.a, 0.85) + low.rgb;
    }
    let deck = sky_storm_deck(gData, gCirrus, gCirrusSmp, dir);
    radiance = radiance * deck.a + deck.rgb;
    let formed = sky_formations(gData, gFormations, gCirrusSmp, dir);
    radiance = radiance * formed.a + formed.rgb;
  }
  textureStore(outReflection, id.xy, vec4f(radiance, 1.0));
}

// Source chain for the filtered importance sampling below: averages weighted by solid angle, because
// the map packs its texels densely around the horizon. The weight travels in the alpha channel.
@group(0) @binding(0) var gFiner: texture_2d<f32>;
@group(0) @binding(1) var outCoarser: texture_storage_2d<rgba16float, write>;

fn atm_average(a: vec4f, b: vec4f, c: vec4f, d: vec4f) -> vec4f {
  let w = a.w + b.w + c.w + d.w;
  return vec4f((a.rgb * a.w + b.rgb * b.w + c.rgb * c.w + d.rgb * d.w) / w, 0.25 * w);
}

fn atm_weighted(p: vec2i) -> vec4f {
  let place = vec2f(p) / (vec2f(textureDimensions(gFiner)) - 1.0);
  return vec4f(textureLoad(gFiner, p, 0).rgb, sky_octahedral_density(sky_octahedral_direction(place)));
}

@compute @workgroup_size(8, 8)
fn weigh_main(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2i(id.xy) * 2;
  textureStore(outCoarser, id.xy, atm_average(atm_weighted(p), atm_weighted(p + vec2i(1, 0)), atm_weighted(p + vec2i(0, 1)), atm_weighted(p + vec2i(1, 1))));
}

@compute @workgroup_size(8, 8)
fn shrink_main(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2i(id.xy) * 2;
  textureStore(outCoarser, id.xy, atm_average(textureLoad(gFiner, p, 0), textureLoad(gFiner, p + vec2i(1, 0), 0), textureLoad(gFiner, p + vec2i(0, 1), 0), textureLoad(gFiner, p + vec2i(1, 1), 0)));
}

struct AtmFilter {
  roughness: f32,
  samples: f32,
}

@group(0) @binding(0) var gChain: texture_2d<f32>;
@group(0) @binding(1) var<uniform> gFilter: AtmFilter;

// GGX prefilter with the usual view = normal = reflection assumption.
@compute @workgroup_size(8, 8)
fn prefilter_main(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2f(textureDimensions(outReflection));
  let normal = sky_octahedral_direction(vec2f(id.xy) / (size - 1.0));
  let helper = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(normal.y) > 0.9);
  let tangent = normalize(cross(helper, normal));
  let bitangent = cross(normal, tangent);
  let alpha = gFilter.roughness * gFilter.roughness;
  let a2 = alpha * alpha;
  let base = vec2f(textureDimensions(gChain));
  // The chain starts at half the size of the sharp level and keeps the layout of its texels.
  let full = 2.0 * base;
  let count = gFilter.samples;
  var sum = vec3f(0.0);
  var total = 0.0;
  for (var i = 0.0; i < count; i += 1.0) {
    // Fibonacci lattice: more even than Hammersley for these small counts.
    let u = (i + 0.5) / count;
    let phi = 2.0 * SKY_PI * fract(i * 0.61803398875);
    let cos2 = (1.0 - u) / (1.0 + (a2 - 1.0) * u);
    let cosH = sqrt(cos2);
    let sinH = sqrt(max(1.0 - cos2, 0.0));
    let half = tangent * (sinH * cos(phi)) + bitangent * (sinH * sin(phi)) + normal * cosH;
    let dir = 2.0 * cosH * half - normal;
    let weight = dot(normal, dir);
    if (weight <= 0.0) { continue; }
    let d = cos2 * (a2 - 1.0) + 1.0;
    let pdf = a2 / (SKY_PI * d * d) * 0.25;
    let sampled = normalize(dir);
    // Level whose texels are as large as the solid angle this sample stands for. Finer levels come
    // one percent closer to the exact integral, but draw rays around a low sun.
    let texel = max(sky_octahedral_density(sampled), 0.5) / (base.x * base.y);
    let lod = max(0.5 * log2(1.0 / (count * pdf * texel)), 0.0);
    let uv = (sky_octahedral(sampled) * (full - 1.0) + 0.5) / full;
    sum += textureSampleLevel(gChain, gSmp, uv, lod).rgb * weight;
    total += weight;
  }
  textureStore(outReflection, id.xy, vec4f(sum / max(total, 1e-6), 1.0));
}

// ------------------------------------------------------------------------------------ cirrus pattern

@group(0) @binding(0) var outPattern: texture_storage_2d<rgba8unorm, write>;

fn atm_cell(p: vec2i, period: vec2i, seed: f32) -> vec2f {
  let q = ((p % period) + period) % period;
  let angle = sky_hash(vec3f(vec2f(q), seed)).x * 2.0 * SKY_PI;
  return vec2f(cos(angle), sin(angle));
}

// Tiling gradient noise in about -1..1.
fn atm_noise(p: vec2f, period: vec2i, seed: f32) -> f32 {
  let i = vec2i(floor(p));
  let f = p - floor(p);
  let w = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  let a = dot(atm_cell(i, period, seed), f);
  let b = dot(atm_cell(i + vec2i(1, 0), period, seed), f - vec2f(1.0, 0.0));
  let c = dot(atm_cell(i + vec2i(0, 1), period, seed), f - vec2f(0.0, 1.0));
  let d = dot(atm_cell(i + vec2i(1, 1), period, seed), f - vec2f(1.0, 1.0));
  return mix(mix(a, b, w.x), mix(c, d, w.x), w.y) * 1.5;
}

fn atm_octaves(p: vec2f, period: vec2i, seed: f32, octaves: i32) -> f32 {
  var sum = 0.0;
  var gain = 0.5;
  var scale = 1;
  for (var i = 0; i < octaves; i++) {
    sum += gain * atm_noise(p * f32(scale), period * scale, seed + f32(i) * 7.0);
    gain *= 0.5;
    scale *= 2;
  }
  return sum;
}

fn atm_fbm(p: vec2f, period: i32, seed: f32, octaves: i32) -> f32 { return atm_octaves(p, vec2i(period), seed, octaves); }
fn atm_tiled(p: vec2f, period: vec2i, seed: f32) -> f32 { return atm_octaves(p, period, seed, 4); }

// Wind at cloud height: along +x, turning gently. Bounded angles keep the fibres free of eddies.
fn atm_wind(p: vec2f) -> vec2f {
  let angle = 0.55 * atm_fbm(p * 2.0, 2, 11.0, 2) + 0.22 * atm_fbm(p * 7.0, 7, 19.0, 2);
  return vec2f(cos(angle), sin(angle));
}

// Distance to the nearest of the jittered points of a tiling grid, in cells.
fn atm_worley(p: vec2f, period: i32, seed: f32) -> f32 {
  let i = vec2i(floor(p));
  let f = p - floor(p);
  var d = 8.0;
  for (var j = -1; j <= 1; j++) {
    for (var k = -1; k <= 1; k++) {
      let c = i + vec2i(j, k);
      let q = ((c % vec2i(period)) + vec2i(period)) % vec2i(period);
      let h = sky_hash(vec3f(vec2f(q), seed)).xy;
      let r = vec2f(f32(j), f32(k)) + 0.15 + 0.7 * h - f;
      d = min(d, dot(r, r));
    }
  }
  return sqrt(d);
}

// Cumulus seen from above: heaps of every size, from a few kilometres down to a few hundred metres, the smaller
// ones bulging out of the larger, gathered in fields with clear sky between. 0..1, highest in the heart of a heap.
fn atm_cumulus(p: vec2f) -> f32 {
  let fields = sky_saturate(0.5 + 1.2 * atm_fbm(p * 3.0, 3, 131.0, 3));
  let cells = 0.34 * (1.0 - atm_worley(p * 5.0, 5, 171.0)) + 0.34 * (1.0 - atm_worley(p * 11.0, 11, 141.0))
            + 0.2 * (1.0 - atm_worley(p * 23.0, 23, 151.0)) + 0.12 * (1.0 - atm_worley(p * 47.0, 47, 161.0));
  // The sum of the octaves keeps to about 0.2..0.85: stretched to 0..1, its peaks raised in the fields.
  return sky_saturate((cells - 0.22) * 1.55 * (0.45 + 0.85 * fields));
}

// Ice crystals fall out of small generating heads and are combed into long fibres by the wind:
// noise smeared along the wind with a sharp head and a long fading tail.
@compute @workgroup_size(8, 8)
fn pattern_main(@builtin(global_invocation_id) id: vec3u) {
  let size = f32(textureDimensions(outPattern).x);
  let start = (vec2f(id.xy) + 0.5) / size;
  // Streaks are long in some places and short in others.
  let reach = 0.16 + 0.16 * sky_saturate(0.5 + atm_fbm(start * 4.0, 4, 23.0, 2));
  var p = start;
  var broad = 0.0;
  var fine = 0.0;
  var broadSum = 0.0;
  var fineSum = 0.0;
  let steps = 64;
  for (var i = 0; i < steps; i++) {
    let s = (f32(i) + 0.5) / f32(steps);
    let wide = exp(-2.2 * s) * smoothstep(0.0, 0.06, s);
    broad += wide * smoothstep(0.02, 0.62, atm_fbm(p * 18.0, 18, 31.0, 3));
    broadSum += wide;
    let thin = exp(-3.6 * s);
    fine += thin * atm_fbm(p * 83.0, 83, 53.0, 2);
    fineSum += thin;
    p -= atm_wind(p) * (reach / f32(steps));
  }
  broad /= broadSum;
  fine /= fineSum;
  // Fields of cloud stretch along the wind as well.
  let q = vec2f(start.x * 2.0, start.y * 4.0);
  let warp = vec2f(atm_tiled(q + 0.3, vec2i(2, 4), 71.0), atm_tiled(q + 0.7, vec2i(2, 4), 83.0));
  let cover = 0.5 + 0.78 * atm_tiled(q + warp * 0.6, vec2i(2, 4), 97.0);
  let haze = 0.5 + 0.6 * atm_tiled(q * 2.0 + warp * 0.8, vec2i(4, 8), 101.0);
  let strands = sky_saturate(broad * (1.9 + 4.2 * fine) + 0.55 * max(fine, 0.0));
  textureStore(outPattern, id.xy, vec4f(strands, sky_saturate(cover), sky_saturate(haze), atm_cumulus(start)));
}

@group(0) @binding(1) var outPatternLevel: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(8, 8)
fn pattern_shrink_main(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2i(id.xy) * 2;
  let sum = textureLoad(gFiner, p, 0) + textureLoad(gFiner, p + vec2i(1, 0), 0) + textureLoad(gFiner, p + vec2i(0, 1), 0) + textureLoad(gFiner, p + vec2i(1, 1), 0);
  textureStore(outPatternLevel, id.xy, sum * 0.25);
}
