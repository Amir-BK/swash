// The small lights of a place at night (world/camp/Camp.ts): flames, embers and sparks of a campfire, and fireflies.
// Each is a sprite of pure light added onto the picture after the water: it writes no depth and casts no shadow; the
// water mirrors the fire as a light of its own (water.wgsl). The fire's light on what stands around it is fire_light()
// in render/common.wgsl. Requires frame and noise.
//
// A sprite: corner xy -1..1 and its kind in z (CAMP_*); data xyz where it stands (the foot of the fire, the place a
// firefly hovers about), w a seed 0..1.
// frame_mood(): x flames 0..1, y fireflies 0..1. Radiance in the units of the scene (1 = 10^4 cd/m²): the heart of the
// flames about 400 cd/m², the tongues a tenth of that, ten times the sand a metre away; real flames are brighter
// still, but the picture would only show them white. A firefly's lantern about 20 cd/m² at its flash.

const CAMP_FIRE_RADIANCE: f32 = 0.012;
const CAMP_FLY_RADIANCE: f32 = 0.0005;

const CAMP_FLAMES: f32 = 0.0;
const CAMP_EMBERS: f32 = 1.0;
const CAMP_SPARKS: f32 = 2.0;
const CAMP_FLY: f32 = 3.0;

/** Glowing soot from dull red to pale yellow, `heat` 0..1; the radiance climbs steeply with it. */
fn camp_glow(heat: f32) -> vec3f {
  let h = clamp(heat, 0.0, 1.2);
  let c = vec3f(smoothstep(0.0, 0.3, h), 0.78 * smoothstep(0.12, 0.85, h), 0.5 * smoothstep(0.6, 1.15, h));
  return c * (0.08 * h + 2.2 * h * h * h);
}

/** Where a firefly is now: a slow, looping drift about its place, the seed setting its own paths. */
fn camp_fly(home: vec3f, seed: f32, t: f32) -> vec3f {
  let s = seed * 37.0;
  return home + vec3f(0.9 * sin(t * 0.21 + s) + 0.4 * sin(t * 0.53 + 2.0 * s),
                      0.35 * sin(t * 0.37 + 1.7 * s) + 0.15 * sin(t * 0.9 + s),
                      0.9 * cos(t * 0.17 + 1.3 * s) + 0.4 * sin(t * 0.61 + 0.7 * s));
}

/**
 * How much brighter than at night the flames are drawn while the day is still light (mood.w, the radiance of a dim
 * ground in the sky's light): at night they are held at a tenth of their real radiance, or the picture would show
 * them white; in the evening light, with the exposure down, they come closer to it and still read as flames.
 */
fn camp_daylit(ground: f32) -> f32 { return max(1.0, 45.0 * ground); }

fn camp_vertex(corner: vec3f, data: vec4f) -> vec3f {
  let t = frame_eye().w;
  let eye = frame_eye().xyz;
  let mood = frame_mood();
  let kind = corner.z;
  if (kind == CAMP_EMBERS) {
    // Flat on the ash, a little larger than the ring is wide inside.
    let r = 0.5 * step(0.001, mood.x);
    return data.xyz + vec3f(corner.x * r, 0.03, corner.y * r);
  }
  var centre = data.xyz;
  var size = vec2f(0.0);
  var lift = 0.0;
  if (kind == CAMP_FLAMES) {
    size = vec2f(0.42 + 0.08 * mood.x, frame_fireLight().w) * step(0.01, mood.x);
    lift = 0.02;
  } else if (kind == CAMP_SPARKS) {
    size = vec2f(0.9, 3.2) * step(0.01, mood.x);
  } else {
    centre = camp_fly(data.xyz, data.w, t);
    size = vec2f(0.035) * step(0.01, mood.y);
  }
  let towards = eye - centre;
  let flat = normalize(vec3f(towards.x, 0.0, towards.z) + vec3f(1e-5, 0.0, 0.0));
  let right = vec3f(-flat.z, 0.0, flat.x);
  if (kind == CAMP_FLY) {
    let up = normalize(cross(normalize(towards), right));
    return centre + (right * corner.x + up * corner.y) * size.x;
  }
  // Flames and sparks stand up from the fire and lean back a little when seen from above.
  let above = clamp(normalize(towards).y, 0.0, 1.0);
  let back = normalize(vec3f(0.0, 1.0, 0.0) - flat * 0.6 * above);
  return centre + right * (corner.x * size.x) + back * ((corner.y * 0.5 + 0.5) * size.y + lift);
}

/** Heat of the flames at `uv` (x -1..1 across, y 0..1 up): tongues that rise, sway and tear off at the top. */
fn camp_flames(uv: vec2f, seed: f32, t: f32) -> f32 {
  let y = uv.y;
  let rise = t * 1.9;
  let n = fbm2(vec2f(uv.x * 1.8 + seed * 7.0, y * 2.2 - rise), 3);
  let fine = gnoise(vec2f(uv.x * 4.5 - seed * 3.0, y * 5.0 - rise * 1.7));
  let x = uv.x + (0.42 * n + 0.12 * fine) * y;
  // Several tongues side by side, the middle one tallest.
  let tongues = 0.72 + 0.28 * cos(x * 8.0 + 1.3 * n + seed * 4.0);
  let width = 0.62 * pow(max(1.0 - y, 0.0), 0.55) * tongues + 0.03;
  let body = 1.0 - smoothstep(0.25 * width, width, abs(x));
  let reach = 1.0 * tongues * (1.0 - 0.45 * abs(x));
  let top = 1.0 - smoothstep(0.45 * reach, reach, y + 0.2 * fine + 0.16 * n);
  let foot = smoothstep(0.0, 0.12, y);
  return body * top * foot * (1.0 - 0.3 * y);
}

/** The bed of coals: dull red between the logs, bright where the wood breaks open, breathing with the draught. */
fn camp_embers(uv: vec2f, seed: f32, t: f32, strength: f32) -> vec3f {
  let r = length(uv);
  if (r > 1.0) { return vec3f(0.0); }
  let p = uv * 7.0;
  let cell = floor(p);
  let f = p - cell - 0.5;
  let h = hash21(cell + seed * 13.0);
  let lump = 1.0 - smoothstep(0.15, 0.5, length(f + 0.2 * (hash22(cell) - 0.5)));
  let breathe = 0.65 + 0.35 * sin(t * (1.3 + 2.0 * h) + 6.2831 * h);
  let cracks = pow(1.0 - abs(gnoise(uv * 11.0 + vec2f(0.0, t * 0.05))), 8.0);
  let bed = (1.0 - smoothstep(0.25, 0.85, r));
  let heat = bed * (0.18 + 0.55 * lump * h * h * breathe + 0.3 * cracks) * (0.35 + 0.65 * strength);
  return camp_glow(heat * 0.75);
}

/** Sparks: a dozen at a time, each riding the draught up and out until it goes dark. */
fn camp_sparks(uv: vec2f, seed: f32, t: f32) -> vec3f {
  // uv in metres: x across (-0.9..0.9), y up (0..3.2).
  var c = vec3f(0.0);
  for (var i = 0; i < 12; i++) {
    let k = f32(i);
    let life = 1.4 + 1.2 * hash21(vec2f(k, seed * 9.0));
    let clock = t / life + hash21(vec2f(k * 3.1, 7.7));
    let age = fract(clock);
    let id = floor(clock);
    let r = hash22(vec2f(k, id) + seed);
    let speed = 1.2 + 1.3 * r.y;
    let height = 0.25 + age * speed * (1.0 - 0.3 * age);
    let drift = (r.x - 0.5) * 0.35 + 0.25 * sin(age * (5.0 + 4.0 * r.x) + 6.2831 * r.y) * age + 0.35 * age * age;
    let d = (uv - vec2f(drift, height)) / vec2f(0.009, 0.009 + 0.018 * speed * (1.0 - age));
    let glow = exp(-dot(d, d)) * pow(1.0 - age, 1.5) * step(0.25, r.y + 0.3);
    c += camp_glow(0.95 - 0.5 * age) * glow * 8.0;
  }
  return c;
}

fn camp_fragment(corner: vec3f, data: vec4f, sceneDepth: texture_depth_2d, pixel: vec4f) -> mat4x4f {
  // Drawn after the water, onto its depth: the opaque picture's depth hides them behind logs, stones and the visitor.
  if (textureLoad(sceneDepth, scene_texel(pixel.xy), 0) > pixel.z) { discard; }
  let t = frame_eye().w;
  let mood = frame_mood();
  // Interpolated across the sprite, the kind comes out a hair off its whole number (1.9999 for sparks): compared as
  // it was, sparks were drawn as fireflies, a tall green glow over the fire at night.
  let kind = round(corner.z);
  var c = vec3f(0.0);
  if (kind == CAMP_FLAMES) {
    // A fire just lit at sunset is small but already yellow at its heart: the heat follows the fire's strength
    // only partly, its size (camp_vertex) the rest.
    let heat = camp_flames(vec2f(corner.x, corner.y * 0.5 + 0.5), data.w, t) * (0.6 + 0.35 * min(mood.x, 1.0));
    c = camp_glow(heat) * 1.6 * CAMP_FIRE_RADIANCE * camp_daylit(mood.w);
  } else if (kind == CAMP_EMBERS) {
    c = camp_embers(corner.xy, data.w, t, mood.x) * 0.8 * CAMP_FIRE_RADIANCE * camp_daylit(mood.w);
  } else if (kind == CAMP_SPARKS) {
    c = camp_sparks(vec2f(corner.x * 0.9, (corner.y * 0.5 + 0.5) * 3.2), data.w, t) * mood.x * CAMP_FIRE_RADIANCE;
  } else {
    // A firefly: a cold yellow-green point with a soft halo, lighting up for a moment now and then.
    let s = data.w;
    let flash = pow(max(sin(t * (0.9 + 0.8 * s) + 40.0 * s), 0.0), 12.0);
    let r2 = dot(corner.xy, corner.xy);
    let point = exp(-r2 * 30.0) * 4.0 + exp(-r2 * 6.0) * 0.12;
    c = vec3f(0.55, 1.0, 0.18) * point * (0.04 + flash) * mood.y * CAMP_FLY_RADIANCE;
  }
  return mat4x4f(vec4f(c, 0.0), vec4f(0.0), vec4f(0.0), vec4f(0.0));
}
