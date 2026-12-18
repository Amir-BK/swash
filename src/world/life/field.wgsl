// How far plants lean, over the whole simulated square: one damped spring per cell, driven by the simulated
// current where there is water and by the wind with drifting gusts where it is dry. Leaves read it in their
// vertex shader, so a whole meadow moves together and lags behind the flow as real blades do.
// Requires noise.wgsl, the ocean library of the wind waves (ocean_gusts) and the struct FieldParams that Life.ts
// generates: size (cells per side), dt, reset (1: start at rest in the current state, no swing-in), mip (of the
// water surface with about the resolution of this field), wind (xy unit direction the air moves to, z mean speed in
// m/s, w metres the sea's gust pattern has drifted, WindWaves.travel), drift (metres the marram's gust patches have
// run downwind: the mean wind speed integrated over time).
//
// sway: xy lean now, zw lean one rendered frame ago. Lean is the tip angle in units of a typical blade's give:
//       length 1 lays a seagrass blade over by about 100 degrees, a marram leaf by about 70.
// motion: xy rate of the lean, z water level as the fronds feel it (rises fast, falls a little slower),
//       w that level one rendered frame ago.

@group(0) @binding(0) var<uniform> F: FieldParams;
@group(0) @binding(1) var flow: texture_2d<f32>;
@group(0) @binding(2) var surf: texture_2d<f32>;
@group(0) @binding(3) var swayIn: texture_2d<f32>;
@group(0) @binding(4) var motionIn: texture_2d<f32>;
@group(0) @binding(5) var swayOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var motionOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var linearClamp: sampler;

/**
 * Factor around 1 on the mean wind. The gusts that roughen the sea, as the water material draws them (ocean_gusts with
 * the same wind and drift), so cat's paws on the water and gusts in the grass go together; stronger here. On top,
 * patches about 4.5 m long and 4 m wide, a few tussocks, that run downwind at the speed of the wind (`drift`, kept
 * by Life.ts, not the sea's slower drift), like the waves that run over a field of grain (honami): neighbours lean
 * one after another, every one to three seconds in a moderate breeze. No finer streaks: they shook every tussock on
 * its own about once a second.
 */
fn field_gust(xz: vec2f) -> f32 {
  let w = F.wind.xy;
  let along = dot(xz, w);
  let across = dot(xz, vec2f(-w.y, w.x));
  let patches = gnoise(vec2f(along - F.drift, across) * vec2f(0.22, 0.24) + vec2f(4.7, 9.2));
  return max(ocean_gusts(xz, w, F.wind.w, 0.0, 1.3) + 0.4 * patches, 0.1);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let n = u32(F.size);
  if (gid.x >= n || gid.y >= n) { return; }
  let i = vec2i(gid.xy);
  let uv = (vec2f(gid.xy) + 0.5) / F.size;
  let xz = (uv - 0.5) * LIFE_DOMAIN;

  let level = i32(F.mip);
  let dims = vec2i(textureDimensions(surf, level));
  let s = textureLoad(surf, clamp(vec2i(uv * vec2f(dims)), vec2i(0), dims - 1), level).xy;
  let depth = max(s.y, 0.0);
  let wet = smoothstep(0.015, 0.08, depth);

  // In water: a flexible blade gives way to the drag and turns its flat side into the flow, so its lean grows
  // fast at first and then saturates (Luhar and Nepf 2011). Half way at 0.12 m/s: eelgrass is soft, a wave
  // whose water travels further than the leaves are long lays them over at every surge.
  let u = textureSampleLevel(flow, linearClamp, uv, 0.0).xy;
  let speed = length(u);
  let water = u / (speed + 0.12);

  // In air: drag on the stiff rolled leaves of marram grows with the square of the wind; half way at 8 m/s.
  let gust = field_gust(xz);
  let v = F.wind.z * gust;
  let air = F.wind.xy * (v * v / (v * v + 64.0));

  // A broken input (not a number, or absurd) must not stick in the spring for good: such cells rest instead.
  var goal = mix(air, water, wet);
  goal = select(vec2f(0.0), goal, all(abs(goal) < vec2f(4.0)));
  // Seagrass in waves sways at about half a hertz and is well damped. Marram's leaves, 0.4 to 0.9 m long, bend at
  // about 0.5 to 1 Hz, and the air damps a leaf in wind strongly: a tussock follows a gust with a little lag and comes
  // back with a small rebound, it does not ring.
  let omega = mix(6.2831853 * 0.8, 6.2831853 * 0.6, wet);
  let zeta = mix(0.45, 0.8, wet);

  let was = textureLoad(swayIn, i, 0);
  let m = textureLoad(motionIn, i, 0);
  var lean = was.xy;
  var rate = m.xy;
  var felt = m.z;
  let fresh = F.reset > 0.5 || !all(abs(lean) < vec2f(8.0)) || !all(abs(rate) < vec2f(400.0)) || !(abs(felt - s.x) < 50.0);
  if (fresh) {
    lean = goal;
    rate = vec2f(0.0);
    felt = s.x;
  } else if (F.dt > 0.0) {
    // Semi-implicit Euler in two steps: stable for the stiffest spring at the longest frame.
    let h = 0.5 * F.dt;
    for (var k = 0; k < 2; k++) {
      rate += h * (omega * omega * (goal - lean) - 2.0 * zeta * omega * rate);
      lean += h * rate;
    }
    let tau = select(0.16, 0.06, s.x > felt);
    felt += (s.x - felt) * (1.0 - exp(-F.dt / tau));
  }
  let before = select(was.xy, lean, fresh);
  let feltBefore = select(m.z, felt, fresh);
  textureStore(swayOut, i, vec4f(lean, before));
  textureStore(motionOut, i, vec4f(rate, felt, feltBefore));
}
