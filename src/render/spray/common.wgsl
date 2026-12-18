// Shared by every spray shader: particle layout, random numbers, light.

const SPRAY_DROP = 0u;    // single water drop
const SPRAY_STRING = 1u;  // ligament: a stretching string of water that pinches into beads
const SPRAY_MIST = 2u;    // cloud of droplets too fine to be seen one by one
const SPRAY_SAND = 3u;    // sand grain or damp crumb
const SPRAY_VEIL = 4u;    // scrap of torn, milky water that falls apart into drops
const SPRAY_HEAP = 5u;    // part of the sand in the hand: a patch of grains on its surface, a grain or a crumb; one frame long
const SPRAY_SHEAF = 6u;   // cloud of grains, part of a handful or scoop of thrown sand, that spreads as it flies
const SPRAY_PI = 3.14159265;

// Mean reflectance of the dry beach, the same as sand_DRY in shaders/sand.wgsl.
const SPRAY_SAND_DRY = vec3f(0.470, 0.367, 0.260);
// Wet sand is darker: about 0.72 of dry when damp and 0.5 when saturated.
fn spray_sand_albedo(moist: f32) -> vec3f { return SPRAY_SAND_DRY * mix(1.0, 0.55, clamp(moist, 0.0, 1.0)); }
// Share of the view a cloud of grains (SPRAY_SHEAF) covers through its middle: its grains cover `cover` m²
// spread over a disc of `radius`, with the profile (1 - d²)² (three times the mean in the middle).
fn spray_sheaf_depth(cover: f32, radius: f32) -> f32 { return 3.0 * cover / (SPRAY_PI * radius * radius); }

// 48 bytes
struct SprayParticle {
  pos: vec3f,
  radius: f32,     // drop, string thickness, half width of a veil, puff size or grain size in metres
  vel: vec3f,
  age: f32,
  axis: u32,       // octahedral unit vector of a string or veil. sheaf: f32, m² that its grains cover
  stretch: u32,    // string, veil: half length in metres and its growth in m/s. mist: optical depth, 1 for dust of sand. sheaf: growth of the radius in m/s, grain radius for the drag. halves
  life: f32,       // seconds until it is gone, whatever happens
  tag: u32,        // 0..2 kind, 3..10 air content (sand: moisture), 11..31 seed
}

fn spray_kind(tag: u32) -> u32 { return tag & 7u; }
fn spray_air(tag: u32) -> f32 { return f32((tag >> 3u) & 255u) / 255.0; }
fn spray_unit(tag: u32) -> f32 { return f32(tag >> 11u) / 2097152.0; }
fn spray_tag(kind: u32, air: f32, seed: f32) -> u32 {
  return kind | (u32(clamp(air, 0.0, 1.0) * 255.0) << 3u) | (u32(clamp(seed, 0.0, 0.999999) * 2097152.0) << 11u);
}

fn spray_pack_axis(n: vec3f) -> u32 {
  let p = n.xz / (abs(n.x) + abs(n.y) + abs(n.z) + 1e-9);
  let folded = (1.0 - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  return pack2x16snorm(select(p, folded, n.y < 0.0));
}
fn spray_unpack_axis(v: u32) -> vec3f {
  let p = unpack2x16snorm(v);
  let y = 1.0 - abs(p.x) - abs(p.y);
  let t = max(-y, 0.0);
  let q = p + select(vec2f(t), vec2f(-t), p >= vec2f(0.0));
  return normalize(vec3f(q.x, y, q.y));
}

// Two random numbers for a cell of the plane and a salt.
fn spray_speck(c: vec2i, salt: u32) -> vec2f {
  var s = (u32(c.x) * 1597334677u) ^ (u32(c.y) * 3812015801u) ^ (salt * 2798796415u);
  s = (s ^ (s >> 15u)) * 2246822519u;
  s = (s ^ (s >> 13u)) * 3266489917u;
  s ^= s >> 16u;
  return vec2f(f32(s & 65535u), f32(s >> 16u)) / 65535.0;
}

// Specks of grains for a cloud of them on screen (sheaves and the sand in the hand). Grains are below a pixel:
// what is seen is how much of each pixel they cover. `q` is in pixels, `cell` the size of a speck's cell,
// `cover` the share of the place that grains cover, `salt` the particle. The cells are turned by `turn`
// (radians) and every speck sits anywhere in its cell, with a size of its own, so neither one cloud nor
// several on top of each other show a lattice. Where grains cover nearly all, the specks run together.
// x: coverage 0..1, y: a random number of the speck for its tone, z: 1 inside the round speck, 0 between specks,
// so tones and facets are given to round grains and never to square cells.
fn spray_specks(q: vec2f, cell: vec2f, turn: f32, salt: u32, cover: f32) -> vec3f {
  let c = cos(turn);
  let s = sin(turn);
  let g = vec2f(c * q.x + s * q.y, c * q.y - s * q.x) / cell;
  let h = spray_speck(vec2i(floor(g)), salt);
  let k = spray_speck(vec2i(floor(g)), salt ^ 0x9e3779b9u);
  let at = fract(g) - 0.5 - (k - 0.5) * 0.7;
  let size = mix(0.26, 0.62, cover) * (0.7 + 0.6 * h.y);
  let inside = smoothstep(size, size - 0.3, length(at));
  let speck = smoothstep(h.x - 0.1, h.x + 0.1, cover) * inside;
  return vec3f(max(speck, smoothstep(0.82, 0.98, cover)), h.y, inside);
}

fn spray_hash(v: f32) -> f32 {
  var q = fract(v * 0.1031);
  q *= q + 33.33;
  return fract(q * (q + q));
}

// --------------------------------------------------------------------------- crown of a splash
// The sheet mesh and the drops torn from it follow the same ballistic parcels, so the film can
// dissolve and leave exactly the drops that were part of it.
// shape: stone radius, first ejection speed, ejection time, number of fingers
// angles: elevation of the first and the last parcel in radians, finger strength, seed
fn spray_finger(phi: f32, count: f32, seed: f32) -> vec2f {
  // Distance to the nearest of `count` jittered spikes and that spike's own strength.
  let t = fract(phi / (2.0 * SPRAY_PI)) * count;
  let cell = floor(t);
  var near = 9.0;
  var gain = 0.0;
  for (var i = -1; i <= 1; i++) {
    let k = (cell + f32(i) + count) % count;
    let at = cell + f32(i) + 0.5 + 0.62 * (spray_hash(k * 7.31 + seed * 91.7) - 0.5);
    let d = abs(t - at);
    if (d < near) { near = d; gain = spray_hash(k * 3.77 + seed * 47.1 + 5.0); }
  }
  return vec2f(near, gain);
}

struct SprayParcel { pos: vec3f, vel: vec3f }
fn spray_crown(phi: f32, e: f32, t: f32, shape: vec4f, angles: vec4f, drift: vec2f) -> SprayParcel {
  let finger = spray_finger(phi, shape.w, angles.w);
  let spike = exp(-finger.x * finger.x * 13.0) * (0.15 + 0.85 * finger.y);
  // No stone hits the water evenly: one side always shoots higher.
  let lop = 0.86 + 0.16 * sin(phi + angles.w * 63.0) + 0.09 * sin(phi * 2.0 + angles.w * 40.0) + 0.07 * sin(phi * 5.0 + angles.w * 71.0);
  // The supply dies down to nothing, so the foot of the sheet never leaves the water.
  let speed = shape.y * (1.0 - 0.97 * pow(e, 0.75)) * lop * (1.0 + angles.z * spike * pow(1.0 - e, 2.2));
  let lift = mix(angles.x, angles.y, sqrt(e)) + 0.09 * sin(phi * 3.0 + angles.w * 23.0) * (1.0 - e);
  let away = vec3f(cos(phi), 0.0, sin(phi));
  let tau = max(t - e * shape.z, 0.0);
  var r: SprayParcel;
  r.vel = away * speed * cos(lift) + vec3f(drift.x, speed * sin(lift), drift.y);
  r.pos = away * shape.x * (1.0 + 0.5 * pow(e, 0.7)) + r.vel * tau - vec3f(0.0, 4.905 * tau * tau, 0.0);
  r.vel.y -= 9.81 * tau;
  return r;
}

// --------------------------------------------------------------------------- the jet that follows
// shape: base radius, first speed, duration, seed. Returns height above the surface and radius.
fn spray_jet_speed(e: f32, first: f32) -> f32 { return first * (1.0 - 0.80 * pow(max(e, 0.0), 0.75)); }
fn spray_jet(e: f32, t: f32, shape: vec4f) -> vec2f {
  let v = spray_jet_speed(e, shape.y);
  let tau = max(t - e * shape.z, 0.0);
  let y = v * tau - 4.905 * tau * tau;
  // Every slice keeps its volume while its neighbours run away from it.
  let slow = -0.60 * shape.y * pow(max(e, 0.02), -0.25);
  let born = v * shape.z;
  let long = max(abs(slow * tau - born + 9.81 * tau * shape.z), 0.15 * born);
  return vec2f(y, shape.x * (0.75 + 0.75 * e) * sqrt(min(born / long, 1.6)));
}

// Axis point relative to the foot, and radius. Surface tension ties the column off into blobs,
// starting at the tip. tilt: sideways speed. feed: 0..1 from spray_feed.
fn spray_column(e: f32, t: f32, shape: vec4f, tilt: vec2f, feed: f32) -> vec4f {
  let j = spray_jet(e, t, vec4f(shape.x, shape.y * sqrt(feed), shape.z, 0.0));
  let tau = max(t - e * shape.z, 0.0);
  let seed = shape.w;
  let base = shape.x;
  let pinch = smoothstep(0.35, 1.4, tau / (6.0 * sqrt(base * base * base * 1.4e4)));
  let bead = 0.5 + 0.5 * sin(j.x / (base * 4.6) * 6.2831853 + seed * 60.0 + 1.5 * sin(j.x / base * 0.7));
  let cap = sqrt(clamp(1.0 - pow(1.0 - e / 0.07, 2.0), 0.0, 1.0));
  let blob = 1.0 + 0.9 * exp(-pow((e - 0.05) / 0.05, 2.0));
  let radius = j.y * mix(1.0, 1.45 * smoothstep(0.14, 0.95, bead), pinch) * select(1.0, cap, e < 0.07) * blob;
  let sway = base * 0.36 * vec2f(sin(j.x / base * 0.48 + seed * 90.0), cos(j.x / base * 0.37 + seed * 70.0)) * smoothstep(0.0, 7.0 * base, j.x);
  return vec4f(tilt.x * tau + sway.x, j.x, tilt.y * tau + sway.y, radius);
}

// What the water can feed, measured around the stone where the crater does not reach.
// x: crown, y: jet; the cavity behind the jet needs more depth.
fn spray_feed(surface: texture_2d<f32>, smp: sampler, xz: vec2f, stone: f32, domain: f32) -> vec2f {
  var depth = 0.0;
  for (var i = 0; i < 4; i++) {
    let a = f32(i) * 1.5707963 + 0.6;
    depth += 0.25 * max(textureSampleLevel(surface, smp, (xz + vec2f(cos(a), sin(a)) * (3.0 * stone + 0.12)) / domain + 0.5, 0.0).y, 0.0);
  }
  return vec2f(smoothstep(0.0, 0.9 * stone + 0.005, depth), smoothstep(0.7 * stone, 4.5 * stone, depth));
}
