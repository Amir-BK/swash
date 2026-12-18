// Box filtered mip chain for a texture array, four levels per dispatch.
// Second moments are stored next to the slopes, so plain averaging keeps the
// energy: variance = mean of squares - square of mean.

@group(0) @binding(0) var source: texture_2d_array<f32>;
@group(0) @binding(1) var linearClamp: sampler;
@group(0) @binding(2) var level1: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(3) var level2: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(4) var level3: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(5) var level4: texture_storage_2d_array<rgba16float, write>;

var<workgroup> tile: array<vec4f, 64>;

fn average(at: vec2u, step: u32) -> vec4f {
  let i = at.y * 8u + at.x;
  return 0.25 * (tile[i] + tile[i + step] + tile[i + 8u * step] + tile[i + 9u * step]);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_id) at: vec3u) {
  // One bilinear fetch on the shared corner averages 2 x 2 texels.
  let uv = (vec2f(id.xy) * 2.0 + 1.0) / vec2f(textureDimensions(source));
  var v = textureSampleLevel(source, linearClamp, uv, id.z, 0.0);
  textureStore(level1, id.xy, id.z, v);
  let slot = at.y * 8u + at.x;
  tile[slot] = v;
  workgroupBarrier();

  let second = all((at.xy & vec2u(1u)) == vec2u(0u));
  if (second) {
    v = average(at.xy, 1u);
    textureStore(level2, id.xy / 2u, id.z, v);
  }
  workgroupBarrier();
  if (second) { tile[slot] = v; }
  workgroupBarrier();

  let third = all((at.xy & vec2u(3u)) == vec2u(0u));
  if (third) {
    v = average(at.xy, 2u);
    textureStore(level3, id.xy / 4u, id.z, v);
  }
  workgroupBarrier();
  if (third) { tile[slot] = v; }
  workgroupBarrier();

  if (all(at.xy == vec2u(0u))) {
    textureStore(level4, id.xy / 8u, id.z, average(at.xy, 4u));
  }
}
