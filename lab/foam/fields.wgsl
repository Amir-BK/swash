// Kinematic stand-in for the water solver: an analytic swash flow on a sloping beach with a
// stone in it. Foam density and both drift phases are really advected through that flow, with
// the same cell size the solver uses, so they carry the same kind of stretching and smearing.

const SPAN: f32 = 18.0;       // metres per edge
const ORIGIN: vec2f = vec2f(-9.0, -11.0);
const STONE: vec3f = vec3f(0.55, 1.15, 0.17); // x, z, radius
const PERIOD: f32 = 9.0;

struct Swash { zeta: f32, speed: f32, rise: f32, film: f32, age: f32 }

/** Waterline and depth scales for one place along the beach. */
fn swash(x: f32, time: f32) -> Swash {
  let shift = 0.16 * sin(x * 0.55 + 0.7) + 0.06 * sin(x * 1.7 + 2.0);
  let cyc = floor(time / PERIOD);
  let t = time - cyc * PERIOD;
  var s: Swash;
  s.age = t;
  let up = 3.0;
  let reach = 3.3 * (1.0 + shift * 0.9) ;
  let start = -2.6;
  if (t < up) {
    let k = t / up;
    s.zeta = start + (reach - start) * (2.0 * k - k * k);
    s.speed = (reach - start) * (2.0 - 2.0 * k) / up;
    s.rise = 1.0 - 0.72 * k;
    s.film = 1.0;
  } else {
    let k = (t - up) / (PERIOD - up);
    s.zeta = reach - (reach - start) * k * k;
    s.speed = -(reach - start) * 2.0 * k / (PERIOD - up);
    s.rise = 0.28 * (1.0 - 0.8 * smoothstep(0.0, 0.7, k));
    s.film = 1.0 - k;
  }
  return s;
}

fn bed(p: vec2f) -> f32 {
  var b = 0.085 * p.y;
  // Scour around the stone.
  let r = length(p - STONE.xy);
  b -= 0.02 * exp(-r * r / 0.12);
  return b;
}

fn depth_at(p: vec2f, time: f32) -> f32 {
  let s = swash(p.x, time);
  let d = s.zeta - p.y;
  if (d <= 0.0) { return 0.0; }
  let lens = (0.115 * s.rise + 0.004) * (1.0 - exp(-d / 0.12)) * (1.0 + 0.10 * d * s.rise);
  let below = -0.085 * p.y - 0.05;
  return lens + 0.5 * (below + sqrt(below * below + 0.004)) * smoothstep(0.0, 1.5, d);
}

fn h1(p: vec2f) -> f32 { let q = fract(vec3f(p.xyx) * 0.1031); let r = q + dot(q, q.yzx + 33.33); return fract((r.x + r.y) * r.z); }
fn vnoise(p: vec2f) -> f32 {
  let c = floor(p); let f = p - c; let w = f * f * (3.0 - 2.0 * f);
  return mix(mix(h1(c), h1(c + vec2f(1.0, 0.0)), w.x), mix(h1(c + vec2f(0.0, 1.0)), h1(c + vec2f(1.0, 1.0)), w.x), w.y);
}

/** Stream function of the eddies. */
fn psi(p: vec2f, time: f32) -> f32 {
  let drift = vec2f(0.1, 0.25) * time;
  return 0.10 * (vnoise(p * 1.4 + drift) - 0.5) + 0.032 * (vnoise(p * 3.3 - drift * 1.7 + 11.0) - 0.5);
}

fn velocity(p: vec2f, time: f32) -> vec2f {
  let s = swash(p.x, time);
  let d = s.zeta - p.y;
  if (d <= -0.05) { return vec2f(0.0); }
  var main = 0.0;
  if (s.speed > 0.0) { main = s.speed * (0.30 + 0.70 * exp(-max(d - 0.6, 0.0) / 2.6)); }
  else { main = s.speed * (0.55 + 0.22 * max(d, 0.0)); }
  // Flow around the stone: potential flow plus a wake with two swinging eddies.
  let q = p - STONE.xy;
  let r2 = max(dot(q, q), 1e-4);
  let a2 = STONE.z * STONE.z;
  var v = vec2f(0.0, main);
  if (r2 < a2) { return vec2f(0.0); }
  let k = a2 / (r2 * r2);
  v = main * vec2f(-2.0 * q.x * q.y * k, 1.0 - (q.y * q.y - q.x * q.x) * k);
  let side = sign(main + 1e-5);
  let down = q.y * side;
  let wake = exp(-pow(q.x / (STONE.z * 1.4 + 0.16 * max(down, 0.0)), 2.0)) * smoothstep(0.0, 0.1, down) * exp(-max(down, 0.0) / 1.3);
  v *= 1.0 - 0.75 * wake;
  let swing = sin(time * 3.1 - down * 4.5);
  v.x += main * 0.42 * wake * swing;
  let e = 0.02;
  let eddy = clamp(abs(main) * 0.9 + 0.25, 0.0, 1.4);
  v += eddy * vec2f(psi(p + vec2f(0.0, e), time) - psi(p - vec2f(0.0, e), time), psi(p - vec2f(e, 0.0), time) - psi(p + vec2f(e, 0.0), time)) / (2.0 * e);
  let h = depth_at(p, time);
  return v * smoothstep(0.0, 0.012, h);
}

struct Step { time: f32, dt: f32, size: f32, resets: u32, clear: f32, careful: f32 }
@group(0) @binding(0) var<uniform> S: Step;
@group(0) @binding(1) var foamIn: texture_2d<f32>;
@group(0) @binding(2) var driftIn: texture_2d<f32>;
@group(0) @binding(3) var foamOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var driftOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(5) var linear: sampler;
@group(0) @binding(6) var water: texture_2d<f32>;
@group(0) @binding(7) var waterOut: texture_storage_2d<rgba32float, write>;

const DRY: f32 = 0.0005;

/** The water smoothed over a few decimetres (sigma 36 cm, as the raft velocity of the solver): the foam pattern follows this. */
fn raft_velocity(p: vec2f, time: f32) -> vec2f {
  var k = array<f32, 5>(1.0, 4.0, 6.0, 4.0, 1.0);
  var sum = vec3f(0.0);
  for (var y = 0; y < 5; y++) {
    for (var x = 0; x < 5; x++) {
      let q = p + vec2f(f32(x - 2), f32(y - 2)) * 0.36;
      let w = k[x] * k[y] * smoothstep(DRY, 0.004, depth_at(q, time)) * step(STONE.z, length(q - STONE.xy));
      sum += vec3f(velocity(q, time), 1.0) * w;
    }
  }
  return select(vec2f(0.0), sum.xy / sum.z, sum.z > 1e-3);
}

/** Depth and velocity per cell, in the layout of the solver's state. */
@compute @workgroup_size(8, 8) fn measure(@builtin(global_invocation_id) id: vec3u) {
  let p = ORIGIN + (vec2f(id.xy) + 0.5) / S.size * SPAN;
  let h = select(depth_at(p, S.time), 0.0, length(p - STONE.xy) < STONE.z);
  textureStore(waterOut, id.xy, vec4f(h, velocity(p, S.time), 0.0));
}

@compute @workgroup_size(8, 8) fn advance(@builtin(global_invocation_id) id: vec3u) {
  let uv = (vec2f(id.xy) + 0.5) / S.size;
  let p = ORIGIN + uv * SPAN;
  let v = velocity(p, S.time);
  let mid = velocity(p - v * S.dt * 0.5, S.time);
  let back = uv - mid * S.dt / SPAN;
  var D = textureSampleLevel(foamIn, linear, back, 0.0).x;
  // The pattern drifts as a raft, as in the solver: with the smoothed water, and it slips where it is
  // still drawn out (foam_RAFT_FOLLOW, foam_drift_relax).
  let stone = length(p - STONE.xy) < STONE.z;
  let follow = foam_RAFT_FOLLOW * max(smoothstep(DRY, 0.004, textureLoad(water, id.xy, 0).x), select(0.0, 1.0, stone));
  let drifting = mix(mid, raft_velocity(p, S.time), follow);
  let upstream = uv - drifting * S.dt / SPAN;
  let reach = foam_drift_reach(S.dt);
  let o = reach / SPAN;
  let c = textureSampleLevel(driftIn, linear, upstream, 0.0);
  let pe = upstream + vec2f(o, 0.0);
  let pw = upstream - vec2f(o, 0.0);
  let ps = upstream + vec2f(0.0, o);
  let pn = upstream - vec2f(0.0, o);
  let de = mix(c, textureSampleLevel(driftIn, linear, pe, 0.0), smoothstep(DRY, 0.004, textureSampleLevel(water, linear, pe, 0.0).x));
  let dw = mix(c, textureSampleLevel(driftIn, linear, pw, 0.0), smoothstep(DRY, 0.004, textureSampleLevel(water, linear, pw, 0.0).x));
  let ds = mix(c, textureSampleLevel(driftIn, linear, ps, 0.0), smoothstep(DRY, 0.004, textureSampleLevel(water, linear, ps, 0.0).x));
  let dn = mix(c, textureSampleLevel(driftIn, linear, pn, 0.0), smoothstep(DRY, 0.004, textureSampleLevel(water, linear, pn, 0.0).x));
  var drift = foam_drift_relax(c, de, dw, ds, dn, reach) + vec4f(drifting, drifting) * S.dt;
  if (S.careful > 0.5 && textureLoad(water, id.xy, 0).x < DRY) {
    drift = foam_drift_beside(driftIn, water, vec2i(id.xy), drift, DRY, stone);
  }
  drift = foam_drift_restart(drift, S.resets);
  if (S.clear > 0.5) { D = 0.0; drift = vec4f(0.0); }

  let s = swash(p.x, S.time);
  let d = s.zeta - p.y;
  let h = depth_at(p, S.time);
  // Sources: breaking front, turbulent zone behind it, wake of the stone.
  let power = clamp(s.speed / 2.4, 0.0, 1.0);
  let front = smoothstep(-0.02, 0.04, d) * (1.0 - smoothstep(0.16 + 0.16 * power, 0.34 + 0.34 * power, d)) * smoothstep(0.02, 0.2, power);
  D = max(D, front * (1.2 + 0.8 * vnoise(p * vec2f(1.1, 2.0) + s.age * 0.2)));
  let wide = smoothstep(0.2, 0.6, d) * (1.0 - smoothstep(1.0, 3.0, d)) * smoothstep(0.25, 0.8, power);
  D += S.dt * 0.30 * wide * vnoise(p * vec2f(0.8, 1.6) + vec2f(3.0, -S.time * 0.4));
  let q = p - STONE.xy;
  let ring = exp(-pow((length(q) - STONE.z * 1.15) / 0.07, 2.0));
  D += S.dt * 3.2 * ring * smoothstep(0.3, 1.2, abs(s.speed)) * step(0.01, h);
  D = min(D, 2.0);
  // Thick foam collapses quickly away from the edge, thin rafts live longer, stranded foam dries.
  let calm = 0.25 + 0.75 * smoothstep(0.35, 1.1, d);
  let rate = 0.13 + 0.85 * smoothstep(0.62, 1.15, D) * calm + 0.05 * (1.0 - smoothstep(0.0, 0.02, h));
  D = max(D - S.dt * (rate * D + 0.010), 0.0);
  if (dot(q, q) < STONE.z * STONE.z * 0.9) { D = 0.0; }
  textureStore(foamOut, id.xy, vec4f(D, h, 0.0, 0.0));
  textureStore(driftOut, id.xy, drift);
}
