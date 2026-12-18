struct PostParams { exposure: f32, bloom: f32, mode: f32, spare: f32 }
@group(0) @binding(0) var<uniform> P: PostParams;
@group(0) @binding(1) var hdr: texture_2d<f32>;
@group(0) @binding(2) var glow: texture_2d<f32>;
@group(0) @binding(3) var smp: sampler;

// AgX (Troy Sobotka), polynomial fit by Benjamin Wrensch, with a little more punch.
fn agx(v: vec3f) -> vec3f {
  let inset = mat3x3f(0.842479062253094, 0.0423282422610123, 0.0423756549057051,
    0.0784335999999992, 0.878468636469772, 0.0784336,
    0.0792237451477643, 0.0791661274605434, 0.879142973793104);
  let outset = mat3x3f(1.19687900512017, -0.0528968517574562, -0.0529716355144438,
    -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
    -0.0990297440797205, -0.0989611768448433, 1.15107367264116);
  var c = inset * max(v, vec3f(1e-8));
  c = clamp((log2(c) + 12.47393) / 16.5, vec3f(0.0), vec3f(1.0));
  let x2 = c * c;
  let x4 = x2 * x2;
  c = 15.5 * x4 * x2 - 40.14 * x4 * c + 31.96 * x4 - 6.868 * x2 * c + 0.4298 * x2 + 0.1191 * c - 0.00232;
  let l = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  c = l + (pow(max(c, vec3f(0.0)), vec3f(1.12)) - l) * 1.22;
  return clamp(outset * c, vec3f(0.0), vec3f(1.0));
}

@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let size = vec2f(textureDimensions(hdr));
  let base = textureLoad(hdr, vec2i(p.xy), 0).rgb;
  if (P.mode > 0.5) { return vec4f(base, 1.0); }
  let bloom = textureSampleLevel(glow, smp, p.xy / size, 0.0).rgb;
  let c = agx(mix(base, bloom, P.bloom) * P.exposure);
  let noise = fract(52.9829189 * fract(dot(p.xy, vec2f(0.06711056, 0.00583715)))) - 0.5;
  return vec4f(c + noise / 255.0, 1.0);
}
