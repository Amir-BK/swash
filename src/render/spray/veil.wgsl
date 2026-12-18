// Tiling pattern for torn water, made once: r = broad lumps, g = threads along x,
// b = drops as cones (threshold them and they shrink), a = fine ripples. All centred on 0.5.

@group(0) @binding(0) var veilOut: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(1) var veilIn: texture_2d<f32>;

fn veil_hash(i: vec2i, period: vec2i, salt: i32) -> vec2f {
  let w = ((i % period) + period) % period;
  var s = (u32(w.x) * 1597334677u) ^ (u32(w.y) * 3812015801u) ^ (u32(salt) * 2798796415u);
  s = (s ^ (s >> 15u)) * 2246822519u;
  s = (s ^ (s >> 13u)) * 3266489917u;
  s ^= s >> 16u;
  return vec2f(f32(s & 65535u), f32(s >> 16u)) / 65535.0;
}
fn veil_noise(p: vec2f, period: vec2i, salt: i32) -> f32 {
  let i = vec2i(floor(p));
  let f = p - floor(p);
  let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  var n: array<f32, 4>;
  for (var k = 0; k < 4; k++) {
    let o = vec2i(k & 1, k >> 1);
    let a = veil_hash(i + o, period, salt).x * 6.2831853;
    n[k] = dot(vec2f(cos(a), sin(a)), f - vec2f(o));
  }
  return 1.5 * mix(mix(n[0], n[1], u.x), mix(n[2], n[3], u.x), u.y);
}
fn veil_sum(uv: vec2f, period: vec2i, octaves: i32, salt: i32) -> f32 {
  var q = period;
  var a = 0.56;
  var s = 0.0;
  for (var k = 0; k < octaves; k++) {
    s += a * veil_noise(uv * vec2f(q), q, salt + k * 17);
    q *= 2;
    a *= 0.55;
  }
  return s;
}
fn veil_drops(uv: vec2f, period: vec2i, salt: i32) -> f32 {
  let p = uv * vec2f(period);
  let i = vec2i(floor(p));
  var best = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let c = i + vec2i(x, y);
      let h = veil_hash(c, period, salt);
      let size = mix(0.16, 0.62, pow(veil_hash(c, period, salt + 5).x, 2.5));
      best = max(best, (1.0 - length(p - vec2f(c) - h) / size) * mix(0.55, 1.0, veil_hash(c, period, salt + 9).y));
    }
  }
  return best;
}

@compute @workgroup_size(8, 8)
fn veil_make(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2f(textureDimensions(veilOut));
  if (any(vec2f(id.xy) >= size)) { return; }
  let uv = (vec2f(id.xy) + 0.5) / size;
  let warp = vec2f(veil_sum(uv, vec2i(5, 5), 2, 3), veil_sum(uv, vec2i(5, 5), 2, 41)) * 0.05;
  let lumps = veil_sum(uv + warp, vec2i(6, 8), 4, 71);
  // Threads: ridges of a noise that is stretched along the flow.
  let a = 1.0 - abs(veil_sum(uv + warp * 1.4, vec2i(5, 20), 3, 113)) * 2.6;
  let b = 1.0 - abs(veil_sum(uv - warp, vec2i(9, 34), 2, 157)) * 2.6;
  let drops = max(veil_drops(uv, vec2i(16, 16), 201), max(veil_drops(uv, vec2i(27, 27), 233) * 0.9, veil_drops(uv, vec2i(44, 44), 277) * 0.75));
  let fine = veil_sum(uv + warp * 0.6, vec2i(20, 28), 3, 311);
  textureStore(veilOut, id.xy, vec4f(0.5 + 0.62 * lumps, 0.5 + 0.5 * (0.62 * a + 0.38 * b - 0.35), max(drops, 0.0), 0.5 + 0.55 * fine));
}

@compute @workgroup_size(8, 8)
fn veil_shrink(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(veilOut))) { return; }
  let p = vec2i(id.xy) * 2;
  let s = textureLoad(veilIn, p, 0) + textureLoad(veilIn, p + vec2i(1, 0), 0) + textureLoad(veilIn, p + vec2i(0, 1), 0) + textureLoad(veilIn, p + vec2i(1, 1), 0);
  textureStore(veilOut, id.xy, s * 0.25);
}
