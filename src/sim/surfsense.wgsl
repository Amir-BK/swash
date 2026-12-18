// What the surf around the listener is doing, summed into eight directions.
// Feeds the sound engine; fixed point atomics, read back asynchronously.
@group(0) @binding(0) var<uniform> P: SenseParams;
@group(0) @binding(1) var state: texture_2d<f32>;
@group(0) @binding(2) var flow: texture_2d<f32>;
@group(0) @binding(3) var foam: texture_2d<f32>;
@group(0) @binding(4) var<storage, read_write> sum: array<atomic<u32>, 32>;

const ONE = 1048576.0;

fn add(sector: u32, slot: u32, v: f32) {
  let q = u32(max(v, 0.0) * ONE);
  if (q > 0u) { atomicAdd(&sum[sector * 4u + slot], q); }
}

@compute @workgroup_size(1)
fn clear() { for (var i = 0u; i < 32u; i++) { atomicStore(&sum[i], 0u); } }

@compute @workgroup_size(8, 8)
fn sense(@builtin(global_invocation_id) id: vec3u) {
  let n = textureDimensions(state).x;
  let i = id.xy * P.stride + P.stride / 2u;
  if (any(i >= vec2u(n))) { return; }
  let s = textureLoad(state, i, 0);
  if (s.x < 0.001) { return; }
  let v = textureLoad(flow, i, 0);
  let f = textureLoad(foam, i, 0).x;
  let dx = P.domain / f32(n);
  let area = dx * dx * f32(P.stride * P.stride);
  let d = ((vec2f(i) + 0.5) / f32(n) - 0.5) * P.domain - P.listener;
  let r = length(d);
  let speed = length(v.xy);

  let breaking = v.z * min(s.x, 0.6) * (0.35 + speed) * area / (1.0 + r * r / 20.0);
  let swash = smoothstep(0.25, 1.3, speed) * smoothstep(0.12, 0.015, s.x) * area / (1.0 + r * r / 12.0);
  let fizz = min(f, 1.5) * area / (1.0 + r * r / 8.0);

  // Share each cell between the two nearest directions so nothing jumps.
  let a = (atan2(d.y, d.x) / 6.2831853 + 1.0) * 8.0;
  let k = floor(a);
  let w = a - k;
  for (var j = 0u; j < 2u; j++) {
    let sector = (u32(k) + j) % 8u;
    let g = select(1.0 - w, w, j == 1u);
    add(sector, 0u, breaking * g);
    add(sector, 1u, swash * g);
    add(sector, 2u, fizz * g);
    add(sector, 3u, breaking * g * min(r, 60.0) / 16.0);
  }
}
