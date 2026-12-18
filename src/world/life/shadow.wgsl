// Seagrass and marram in the sun's shadow map: depth only, drawn into the cascades after the stones and the sand.
// Requires plants.wgsl and the species files without their material entry points. LifeShadow and LifeList come
// from Life.ts. LifeShadow: viewProj of the cascade; clock: time, significant height of the wind waves, texel of the
// cascade in metres, 1 where the meadow's shade fades out towards the rim of the cascade. LifeList: shape (leaves,
// segments, and the leaves of the near and far level).

@group(0) @binding(0) var<uniform> S: LifeShadow;
@group(1) @binding(0) var<uniform> L: LifeList;
@group(1) @binding(1) var<storage, read> inst: array<vec4f>;
@group(1) @binding(2) var sway: texture_2d<f32>;
@group(1) @binding(3) var smp: sampler;
@group(1) @binding(4) var surf: texture_2d<f32>;
@group(1) @binding(5) var heights: texture_2d<f32>;

@vertex
fn vs_dune(@builtin(vertex_index) vid: u32, @builtin(instance_index) ii: u32) -> @builtin(position) vec4f {
  let a = inst[2u * ii];
  let b = inst[2u * ii + 1u];
  let f = textureSampleLevel(sway, smp, life_uv(a.xz), 0.0);
  let p = marram_position(vid, a, b, f.xy, S.clock.x, u32(L.shape.x), u32(L.shape.y), L.shape.zw, S.clock.z);
  return S.viewProj * vec4f(p, 1.0);
}

/** Every shoot as the one wide strip of the far level: under water the shade of single leaves is lost anyway. */
@vertex
fn vs_grass(@builtin(vertex_index) vid: u32, @builtin(instance_index) ii: u32) -> @builtin(position) vec4f {
  let a = inst[2u * ii];
  var b = inst[2u * ii + 1u];
  // The shade of the meadow fades out towards the rim of the cascade, before the receivers switch to the next one,
  // which has none: no edge follows the eye.
  let c = S.viewProj * vec4f(a.xyz, 1.0);
  b.x *= 1.0 - S.clock.w * smoothstep(0.74, 0.92, max(abs(c.x), abs(c.y)));
  let uv = life_uv(a.xz);
  let f = textureSampleLevel(sway, smp, uv, 0.0);
  let n = vec2i(textureDimensions(surf));
  let level = textureLoad(surf, clamp(vec2i(uv * vec2f(n)), vec2i(0), n - 1), 0).x;
  let p = seagrass_point(vid, a, b, f.xy, S.clock.x, level, S.clock.y, heights, vec4f(0.0, 0.0, 0.0, -S.clock.z), u32(L.shape.x), u32(L.shape.y), L.shape.z).p;
  return S.viewProj * vec4f(p, 1.0);
}
