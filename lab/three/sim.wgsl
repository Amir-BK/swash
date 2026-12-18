// Stand-ins for the real solvers: a beach, two tiling wave layers and a rippling surface that bodies disturb.
const sim_DOMAIN: f32 = 72.0;
const sim_TILES: array<f32, 2> = array<f32, 2>(23.0, 5.3);

fn sim_hash(n: f32) -> f32 { return fract(sin(n * 127.1) * 43758.5453); }
fn sim_hash2(p: vec2f) -> f32 { return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453); }
fn sim_noise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(sim_hash2(i), sim_hash2(i + vec2f(1.0, 0.0)), u.x), mix(sim_hash2(i + vec2f(0.0, 1.0)), sim_hash2(i + vec2f(1.0)), u.x), u.y);
}
