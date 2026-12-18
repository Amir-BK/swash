// Plants of the beach, the shared part: hashes, the sand under a point, the margin below the waves and bent ribbons.
// No bindings and no frame globals, so the same code runs in the three.js materials, the raw shadow pass and the
// scatter kernels. Metres, Y up, angles in radians. Life.ts puts `const LIFE_DOMAIN`, the side of the simulated
// square from contracts.ts, in front of it.

const LIFE_PI = 3.14159265;

fn life_uv(xz: vec2f) -> vec2f { return xz / LIFE_DOMAIN + 0.5; }

struct life_Leaf {
  albedo: vec3f,
  /** Diffuse transmittance: what the leaf lets through from the side away from the eye. */
  transmit: vec3f,
  /** Unit, turned towards the eye. */
  normal: vec3f,
  roughness: f32,
  f0: f32,
  /** 0..1, light that reaches into the canopy. */
  ao: f32,
}

/** PCG hash. */
fn life_hash(x: u32) -> u32 {
  let s = x * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}

/** 0..1 from an integer. */
fn life_unit(x: u32) -> f32 { return f32(life_hash(x) >> 8u) / 16777216.0; }

/** Sand height under a point, bilinear between the texel centres (bed_height in sand.wgsl); on open sand within a millimetre of the drawn bed. */
fn life_bed(heights: texture_2d<f32>, xz: vec2f) -> f32 {
  let size = vec2i(textureDimensions(heights));
  let p = life_uv(xz) * vec2f(size) - 0.5;
  let i = vec2i(floor(p));
  let f = p - floor(p);
  let m = size - 1;
  let a = textureLoad(heights, clamp(i, vec2i(0), m), 0).x;
  let b = textureLoad(heights, clamp(i + vec2i(1, 0), vec2i(0), m), 0).x;
  let c = textureLoad(heights, clamp(i + vec2i(0, 1), vec2i(0), m), 0).x;
  let d = textureLoad(heights, clamp(i + vec2i(1, 1), vec2i(0), m), 0).x;
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

/**
 * How far below the simulated water level a leaf has to stay so that the wind waves drawn on top of it do not cut
 * through: about a third of their significant height `waves`, less where the water is too shallow for them.
 */
fn life_margin(waves: f32, depth: f32) -> f32 {
  return clamp(0.35 * waves * (1.0 - exp(-max(depth, 0.0) / 0.08)), 0.012, 0.06);
}

/**
 * A blade bent into a circular arc: point and tangent at `t` (0 base .. 1 tip) of a blade of length `len`
 * whose tip stands `theta` off the vertical. x: along the bend, y: up, zw: unit tangent (along, up).
 */
fn life_arc(t: f32, len: f32, theta: f32) -> vec4f {
  let a = theta * t;
  if (abs(theta) < 1e-3) { return vec4f(0.5 * a * t * len, t * len, a, 1.0); }
  let r = len / theta;
  return vec4f(r * (1.0 - cos(a)), r * sin(a), sin(a), cos(a));
}

struct life_Point {
  p: vec3f,
  /** Unit, along the blade towards the tip. */
  tangent: vec3f,
  /** Unit, across the flat side. */
  across: vec3f,
}

/**
 * Point on the centre line of a ribbon standing at `base` and bent by `bend` (xz: direction of the bend, length:
 * angle of the tip from the vertical). `facing`: unit xz across the flat side while it stands straight. A strongly
 * bent ribbon turns its flat side into the flow, the more so towards the tip, as real blades do.
 */
fn life_ribbon(base: vec3f, bend: vec2f, facing: vec2f, len: f32, t: f32) -> life_Point {
  let theta = min(length(bend), 2.6);
  let dir = select(vec2f(facing.y, -facing.x), bend / max(length(bend), 1e-5), length(bend) > 1e-4);
  let arc = life_arc(t, len, theta);
  var o: life_Point;
  o.p = base + vec3f(dir.x * arc.x, arc.y, dir.y * arc.x);
  o.tangent = vec3f(dir.x * arc.z, arc.w, dir.y * arc.z);
  let side = vec2f(-dir.y, dir.x);
  let perp = side * select(-1.0, 1.0, dot(side, facing) >= 0.0);
  let twist = smoothstep(0.2, 1.1, theta) * sqrt(t);
  let w2 = mix(facing, perp, twist);
  let w = vec3f(w2.x, 0.0, w2.y) / max(length(w2), 1e-5);
  o.across = normalize(w - o.tangent * dot(w, o.tangent) + vec3f(1e-5, 0.0, 0.0));
  return o;
}

/** Two quick oscillations of a leaf on its own, -1..1, for flutter in water. */
fn life_flutter(time: f32, rate: f32, phase: f32) -> vec2f {
  return vec2f(sin(time * rate + phase), sin(time * rate * 1.618 + 2.1 * phase + 1.3));
}

/**
 * Quiver of the outer part of a stiff leaf in wind, about -1..1: x across the wind, y along it, both mostly at the
 * beat, so the tip runs a small loop that wanders a little; nothing runs at twice the beat. Leaves that share `rate`
 * and nearly share `phase` move together.
 */
fn life_quiver(time: f32, rate: f32, phase: f32) -> vec2f {
  let s = time * rate + phase;
  return vec2f(0.65 * sin(s) + 0.35 * sin(1.618 * s + 1.9), 0.5 * sin(s + 0.7));
}

/**
 * Width of a leaf that is drawn at least `least` wide (half a pixel on screen) without popping between the levels of
 * detail: the least width shrinks with the leaf's share of the level (`share`, 0 for a leaf that narrows away), so
 * leaves that are about to go are gone before the switch.
 */
fn life_screen_width(width: f32, least: f32, share: f32) -> f32 {
  return max(width, least * clamp(share, 0.0, 1.0));
}

/**
 * Width of a leaf in the sun's shadow map. A leaf needs a whole texel to cast a steady shade; thinner ones cast it
 * only in their share, picked by `pick` (0..1, fixed per leaf), so the shade is on average as dark as the leaves.
 */
fn life_shadow_width(width: f32, texel: f32, pick: f32) -> f32 {
  if (width >= texel) { return width; }
  return select(0.0, texel, pick * texel < width);
}
