// Hashes and gradient noise shared by simulation and rendering.
fn hash21(p: vec2f) -> f32 {
  var q = fract(vec3f(p.xyx) * vec3f(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
fn hash22(p: vec2f) -> vec2f {
  var q = fract(vec3f(p.xyx) * vec3f(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.xx + q.yz) * q.zy);
}
fn noise_grad(i: vec2f) -> vec2f {
  let a = hash21(i) * 6.2831853;
  return vec2f(cos(a), sin(a));
}
// Gradient noise, roughly -1..1
fn gnoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = p - i;
  let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  let a = dot(noise_grad(i), f);
  let b = dot(noise_grad(i + vec2f(1.0, 0.0)), f - vec2f(1.0, 0.0));
  let c = dot(noise_grad(i + vec2f(0.0, 1.0)), f - vec2f(0.0, 1.0));
  let d = dot(noise_grad(i + vec2f(1.0, 1.0)), f - vec2f(1.0, 1.0));
  return 1.5 * mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
fn fbm2(p0: vec2f, octaves: i32) -> f32 {
  var p = p0;
  var a = 0.5;
  var s = 0.0;
  for (var i = 0; i < octaves; i++) {
    s += a * gnoise(p);
    p = mat2x2f(1.6, 1.2, -1.2, 1.6) * p + 17.3;
    a *= 0.5;
  }
  return s;
}
