// Sea water as a medium: what it absorbs, what it scatters and which light gets into it.
// Plain functions without bindings. The same integral serves the view from above (start at
// depth 0, look down) and from below, so the water has one colour from both sides.
//
// Units: metres, coefficients per metre, light scene linear. Directions are unit vectors;
// `dir` always points away from the eye. Requires WORLD_WGSL (app/contracts.ts) for DOMAIN_SIZE.

const under_PI = 3.14159265359;
const under_IOR = 1.333;
/** How far the medium pass follows the line of sight for shafts and clouds; beyond, the water is even. */
const under_MARCH = 14.0;

struct under_Medium {
  absorb: vec3f,  // per metre
  scatter: vec3f, // per metre
  sun: vec3f,     // towards the sun, as seen from below the surface
  beam: vec3f,    // sunlight just below the surface, on a plane across its rays
  sky: vec3f,     // skylight just below the surface, on a horizontal plane
  bed: vec3f,     // reflectance of the sea bed, lights the water from below
}

struct under_Haze {
  light: vec3f, // radiance scattered into the ray
  keep: vec3f,  // transmittance for whatever lies behind
}

/** Water.surface at xz: x = level of the drawn surface, y = depth of the water, over stones too. */
fn under_water(surf: texture_2d<f32>, smp: sampler, xz: vec2f) -> vec2f {
  return textureSampleLevel(surf, smp, xz / DOMAIN_SIZE + 0.5, 0.0).xy;
}

/** Fresnel reflectance from air into water for the cosine of the angle in air. */
fn under_fresnelDown(cosine: f32) -> f32 {
  let c = clamp(cosine, 0.0, 1.0);
  let g = sqrt(under_IOR * under_IOR - 1.0 + c * c);
  let a = (g - c) / (g + c);
  let b = (c * (g + c) - 1.0) / (c * (g - c) + 1.0);
  return 0.5 * a * a * (1.0 + b * b);
}

/** Fresnel reflectance from water into air for the cosine in water; 1 beyond the critical angle. */
fn under_fresnelUp(cosine: f32) -> f32 {
  let c = clamp(cosine, 0.0, 1.0);
  let out = 1.0 - under_IOR * under_IOR * (1.0 - c * c);
  if (out <= 0.0) { return 1.0; }
  let t = sqrt(out);
  let s = (under_IOR * c - t) / (under_IOR * c + t);
  let p = (c - under_IOR * t) / (c + under_IOR * t);
  return 0.5 * (s * s + p * p);
}

/** Direction towards the sun after refraction at level water. */
fn under_sunBelow(sun: vec3f) -> vec3f {
  let h = sun.xz / under_IOR;
  return vec3f(h.x, sqrt(max(1.0 - dot(h, h), 0.0)), h.y);
}

/**
 * sun: towards the sun in air. sunlight: its illuminance across the rays. skylight:
 * illuminance of a horizontal plane from the sky alone (both just above the surface).
 */
fn under_medium(absorb: vec3f, scatter: vec3f, bed: vec3f, sun: vec3f, sunlight: vec3f, skylight: vec3f) -> under_Medium {
  let below = under_sunBelow(sun);
  // The flux through the surface is conserved, the beam gets wider as it turns downwards.
  let into = max(sun.y, 0.0) * (1.0 - under_fresnelDown(sun.y)) / below.y;
  return under_Medium(absorb, scatter, below, sunlight * into, skylight * 0.934, bed);
}

/** Loss of downwelling light per metre travelled: what scatters forward is not lost. */
fn under_fade(m: under_Medium) -> vec3f { return m.absorb + 0.35 * m.scatter; }

/** Sunlight left at a depth, across its rays. */
fn under_sunAt(m: under_Medium, depth: f32) -> vec3f { return m.beam * exp(-under_fade(m) * (max(depth, 0.0) / m.sun.y)); }

/** Skylight left at a depth, on a horizontal plane. */
fn under_skyAt(m: under_Medium, depth: f32) -> vec3f { return m.sky * exp(-under_fade(m) * (1.25 * max(depth, 0.0))); }

fn under_henyey(cosine: f32, g: f32) -> f32 {
  let d = max(1.0 + g * g - 2.0 * g * cosine, 1e-4);
  return (1.0 - g * g) / (4.0 * under_PI * d * sqrt(d));
}

/**
 * Light scattered out of the sun beam per metre, `cosine` = 1 when looking into the sun.
 * The broad lobe stands for fine particles and repeated scattering and carries the colour of
 * the water. The narrow ones, the glow around the sun, come from larger particles that
 * scatter all colours alike.
 */
fn under_glow(scatter: vec3f, cosine: f32) -> vec3f {
  let grey = (scatter.r + scatter.g + scatter.b) / 3.0;
  return scatter * (0.66 * under_henyey(cosine, 0.22)) + grey * (0.26 * under_henyey(cosine, 0.74) + 0.14 * under_henyey(cosine, 0.93));
}

/** The same for diffuse light from above: water is brightest when looking up. Mean 1 / 4 pi. */
fn under_skyPhase(up: f32) -> f32 {
  let s = 0.5 + 0.5 * up;
  return (0.35 + 1.95 * s * s) / (4.0 * under_PI);
}

/**
 * Extinction per metre of the clouds in the water at one point: x bubbles, y stirred up sand.
 * aeration, turbidity: y and z of Water.foam there; depth below the surface and height above the
 * bed in metres. Both hang only as far from where they belong as the turbulence holds them: a
 * breaker drives bubbles a third of a metre down and stirs sand through the column, but within
 * seconds the bubbles rise back to a thin layer under the surface and the sand falls back to the
 * layer of the ripples, a few centimetres over the bed. The bubbles of the breaker tell how strong
 * the turbulence still is. Spread through the whole column instead, the little that is left in
 * the shallows filled every view that grazes them towards the beach with one flat band.
 */
fn under_clouds(aeration: f32, turbidity: f32, depth: f32, above: f32) -> vec2f {
  let stir = smoothstep(0.05, 0.6, aeration);
  let bubbles = aeration * 5.0 * exp(-max(depth, 0.0) / (0.06 + 0.29 * stir));
  let sand = turbidity * 1.6 * exp(-max(above, 0.0) / (0.04 + 0.28 * stir));
  return vec2f(bubbles, sand);
}

/** Integral of exp(-rate t) over 0..reach, per channel, for rates of either sign. */
fn under_path(rate: vec3f, reach: f32) -> vec3f {
  let x = rate * reach;
  let series = reach * (1.0 - 0.5 * x * (1.0 - x / 3.0));
  return select((1.0 - exp(-x)) / rate, series, abs(x) < vec3f(0.02));
}

/**
 * Light between the eye and a point `reach` metres away, for an eye `depth` metres below
 * the surface. Rays that look up must end at the surface.
 */
fn under_haze(m: under_Medium, dir: vec3f, depth: f32, reach: f32) -> under_Haze {
  let loss = m.absorb + m.scatter;
  let fade = under_fade(m);
  let d = max(depth, 0.0);
  let sunRate = fade / m.sun.y;
  let skyRate = fade * 1.25;
  let sunward = exp(-sunRate * d) * under_path(loss - sunRate * dir.y, reach);
  let diffuse = exp(-skyRate * d) * under_path(loss - skyRate * dir.y, reach);
  let bounce = m.bed * (m.beam * m.sun.y + m.sky) * under_skyPhase(-dir.y);
  let light = m.beam * under_glow(m.scatter, dot(dir, m.sun)) * sunward + m.scatter * (m.sky * under_skyPhase(dir.y) + bounce) * diffuse;
  return under_Haze(light, exp(-loss * reach));
}
