// Bloom, exposure and tone curve for the ocean lab.
struct PostParams { exposure: f32, bloom: f32, mode: f32, spare: f32 }

@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var target0: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var wider: texture_2d<f32>;

@compute @workgroup_size(8, 8)
fn down(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2f(textureDimensions(target0));
  if (any(vec2f(id.xy) >= size)) { return; }
  let uv = (vec2f(id.xy) + 0.5) / size;
  let t = 1.0 / vec2f(textureDimensions(source));
  var sum = vec3f(0.0);
  var total = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let c = textureSampleLevel(source, smp, uv + vec2f(f32(x), f32(y)) * t * 1.5, 0.0).rgb;
      let w = (2.0 - abs(f32(x))) * (2.0 - abs(f32(y)));
      sum += c * w;
      total += w;
    }
  }
  textureStore(target0, id.xy, vec4f(sum / total, 1.0));
}

@compute @workgroup_size(8, 8)
fn up(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2f(textureDimensions(target0));
  if (any(vec2f(id.xy) >= size)) { return; }
  let uv = (vec2f(id.xy) + 0.5) / size;
  let t = 1.0 / vec2f(textureDimensions(wider));
  var wide = vec3f(0.0);
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      wide += textureSampleLevel(wider, smp, uv + vec2f(f32(x), f32(y)) * t, 0.0).rgb * (2.0 - abs(f32(x))) * (2.0 - abs(f32(y))) / 16.0;
    }
  }
  let here = textureSampleLevel(source, smp, uv, 0.0).rgb;
  textureStore(target0, id.xy, vec4f(mix(here, wide, 0.62), 1.0));
}
