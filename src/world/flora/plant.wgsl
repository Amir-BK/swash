// The shared part of the plants (Flora.ts): placing a vertex and the wind on it. No bindings and no frame
// globals, so the same code runs in the three.js materials and in the raw shadow pass. See flora.wgsl for the
// layout of vertices, species and instances.

const FLORA_PI = 3.14159265;

fn flora_turn(q: vec4f, v: vec3f) -> vec3f { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }

/**
 * Wind on one vertex, metres in world space, after TreeGen's own (src/wind.js): the plant sways as a whole with
 * the square of its height share, gusts run across the wood with the wind, and every leaf flutters about its
 * stalk with its own phase and stiffness. The crowns swing as well: the further a leaf from the trunk, the more.
 * `wind` = direction xz, force 0..2, `time` seconds.
 */
fn flora_wind(rest: vec3f, foot: vec3f, crown: vec4f, n: vec3f, sway: f32, w: vec4f, height: f32, scale: f32, swing: f32,
    wind: vec4f, time: f32, leaf: f32, seed: f32) -> vec3f {
  let force = wind.z;
  if (force <= 0.0) { return vec3f(0.0); }
  let dir = vec3f(wind.x, 0.0, wind.y);
  let off = seed * 6.2831853 - dot(foot.xz, wind.xy) * 0.09;
  let gust = sin(time * 1.72 + off + dot(rest.xz - foot.xz, vec2f(0.35, 0.22)));
  let h = height * scale;
  let s = force * sway * sway * min(1.0, h * 0.55) * (0.084 + 0.112 * gust + 0.047 * sin(time * 2.45 + (rest.y - foot.y) + off));
  var d = dir * s * scale * 1.6;
  if (leaf > 0.5) {
    // The crown: leaves far out from the middle swing with the gusts, and lift a little, as fronds do.
    let out = clamp(length(rest.xz - crown.xz) / max(crown.w, 0.1), 0.0, 1.4);
    let swingAt = force * swing * out * out * scale * (0.55 + 0.45 * sin(time * 1.31 + off * 1.7 + 0.6 * gust));
    d += (dir * 0.12 + vec3f(0.0, 0.05, 0.0) * gust) * swingAt;
    let phase = 6.2831853 * w.y + off;
    let rate = 8.0 + w.z * 7.0;
    let t = time * rate + phase;
    let tip = w.x * w.x * w.w * force * (0.055 + 0.13 * w.z) * scale;
    let wave = sin(t) + 0.34 * sin(time * rate * 1.71 + 2.71 * phase);
    d += tip * (0.78 + 0.27 * gust) * (n * wave + vec3f(dir.x, 0.35, dir.z) * 0.48 * cos(t));
  }
  return d;
}

struct flora_Vertex {
  /** World position at rest, and with the wind. */
  rest: vec3f,
  p: vec3f,
  normal: vec3f,
  uv: vec2f,
  tint: vec3f,
  /** Crown centre in world space, radius. */
  crown: vec4f,
}

/** One vertex of an instance (see flora.wgsl for the words), with the wind at `time`. */
fn flora_vertex(w0: vec2<u32>, w1: vec2<u32>, w2: vec2<u32>, s0: vec4f, s1: vec4f, s2: vec4f, s3: vec4f,
    a: vec4f, b: vec4f, c: vec4f, wind: vec4f, time: f32, leaf: f32) -> flora_Vertex {
  let xy = unpack2x16snorm(w0.x);
  let zs = unpack2x16snorm(w0.y);
  let local = s0.xyz + vec3f(xy, zs.x) * s1.xyz;
  let scale = a.w;
  var o: flora_Vertex;
  o.rest = a.xyz + flora_turn(b, local * scale);
  o.normal = normalize(flora_turn(b, unpack4x8snorm(w1.x).xyz));
  o.uv = unpack2x16float(w1.y);
  o.tint = unpack4x8unorm(w2.x).rgb * 2.0;
  o.crown = vec4f(a.xyz + flora_turn(b, s2.xyz * scale), s2.w * scale);
  o.p = o.rest + flora_wind(o.rest, a.xyz, o.crown, o.normal, zs.y * 0.5 + 0.5, unpack4x8unorm(w2.y), s0.w, scale, s3.z, wind, time, leaf, c.y);
  return o;
}
