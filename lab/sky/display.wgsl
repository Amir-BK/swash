// Lab only: exposure, glare of the lens and the AgX curve of three.js.
@group(0) @binding(0) var image: texture_2d<f32>;
@group(0) @binding(1) var glare: texture_2d<f32>;
@group(0) @binding(2) var smp: sampler;
@group(0) @binding(3) var<uniform> D: LabDisplay;

fn agx(c: vec3f) -> vec3f {
  let wide = max(vec3f(dot(c, vec3f(0.6274, 0.3293, 0.0433)), dot(c, vec3f(0.0691, 0.9195, 0.0113)), dot(c, vec3f(0.0164, 0.0880, 0.8956))), vec3f(0.0));
  let inset = mat3x3f(0.856627153315983, 0.137318972929847, 0.11189821299995, 0.0951212405381588, 0.761241990602591, 0.0767994186031903, 0.0482516061458583, 0.101439036467562, 0.811302368396859);
  let outset = mat3x3f(1.1271005818144368, -0.1413297634984383, -0.14132976349843826, -0.11060664309660323, 1.157823702216272, -0.11060664309660294, -0.016493938717834573, -0.016493938717834257, 1.2519364065950405);
  let x = clamp((log2(max(inset * wide, vec3f(1e-10))) + 12.47393) / 16.499999, vec3f(0.0), vec3f(1.0));
  let x2 = x * x;
  let x4 = x2 * x2;
  var v = 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
  let l = dot(v, vec3f(0.2126, 0.7152, 0.0722));
  v = l + (v - l) * D.saturation;
  v = pow(max(outset * v, vec3f(0.0)), vec3f(2.2));
  let back = vec3f(dot(v, vec3f(1.6605, -0.5876, -0.0728)), dot(v, vec3f(-0.1246, 1.1329, -0.0083)), dot(v, vec3f(-0.0182, -0.1006, 1.1187)));
  let s = clamp(back, vec3f(0.0), vec3f(1.0));
  return select(1.055 * pow(s, vec3f(1.0 / 2.4)) - 0.055, 12.92 * s, s <= vec3f(0.0031308));
}

fn hash(p: vec2f) -> f32 { var q = fract(vec3f(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }

@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let uv = p.xy / vec2f(textureDimensions(image));
  var c = textureLoad(image, vec2i(p.xy), 0).rgb;
  c = mix(c, textureSampleLevel(glare, smp, uv, 0.0).rgb, D.glare);
  var exposure = D.exposure;
  if (D.columns > 0.0) { exposure = D.panelExposure[i32(uv.x * D.columns) + i32(uv.y * D.rows) * i32(D.columns)].x; }
  if (D.raw > 0.0) { return vec4f(c * D.raw, 1.0); }
  let o = agx(c * exposure);
  return vec4f(o + (hash(p.xy) + hash(p.yx + 17.3) - 1.0) / 255.0, 1.0);
}
