// Temporal anti-aliasing and upscaling. Texel i of the scene was sampled at pixel position i + 0.5 + F.jitter.
// rgb = colour, a = weight of all samples that went into it so far.
fn taa_resolve(px: vec4f, sharpness: f32, memoryStill: f32, memoryMoving: f32, boxStill: f32, boxMoving: f32, compression: f32, doubt: f32) -> vec4f {
  let f = F.value[0];
  let uv = px.xy / f.outSize;
  let here = uv * f.size;
  let scale = f.outSize / f.size;
  let nearestTexel = vec2i(floor(here - f.jitter));
  let last = vec2i(f.size) - 1;

  // Current samples around the output pixel, weighted by distance, plus the statistics of their colours.
  var colour = vec3f(0.0);
  var weight = 0.0;
  var m1 = vec3f(0.0);
  var m2 = vec3f(0.0);
  var closest = -1.0;
  var edge = nearestTexel;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let i = clamp(nearestTexel + vec2i(x, y), vec2i(0), last);
      let c = taa_pack(textureLoad(sceneColour, i, 0).rgb, compression);
      let d = (vec2f(i) + 0.5 + f.jitter - here) * scale;
      let w = exp(-sharpness * dot(d, d));
      colour += c * w;
      weight += w;
      m1 += c;
      m2 += c * c;
      let z = textureLoad(sceneDepth, i, 0); // reversed: larger is closer
      if (z > closest) { closest = z; edge = i; }
    }
  }

  // Motion of the closest surface nearby, so that silhouettes drag their anti-aliased rim along.
  let motion = textureLoad(sceneMotion, edge, 0).xy * vec2f(0.5, -0.5);
  let before = uv - motion;
  let moving = clamp(length(motion * f.outSize) * 2.0, 0.0, 1.0);
  if (f.index == 0u || any(before <= vec2f(0.0)) || any(before >= vec2f(1.0))) {
    return vec4f(taa_unpack(colour / max(weight, 1e-4), compression), weight);
  }

  // History, pulled into the range of colours that the current frame shows here.
  let past = taa_history(before, f.outSize);
  var old = taa_pack(past.rgb, compression);
  let mean = m1 / 9.0;
  let box = sqrt(max(m2 / 9.0 - mean * mean, vec3f(0.0))) * mix(boxStill, boxMoving, moving) + 1e-4;
  let q = abs(old - mean) / box;
  let outside = max(q.x, max(q.y, q.z));
  if (outside > 1.0) { old = mean + (old - mean) / outside; }

  // Weighted mean of all samples so far. The cap turns it into an exponential one after a while.
  let kept = min(past.a, mix(memoryStill, memoryMoving, moving) * 0.8) / mix(1.0, max(outside, 1.0), doubt);
  let total = kept + weight;
  return vec4f(taa_unpack((old * kept + colour) / total, compression), total);
}

// YCoCg of a colour compressed by its own luma: highlights neither dominate the average nor flicker.
fn taa_pack(rgb: vec3f, k: f32) -> vec3f {
  let c = min(max(rgb, vec3f(0.0)), vec3f(500.0));
  let y = dot(c, vec3f(0.25, 0.5, 0.25));
  return vec3f(y, 0.5 * (c.r - c.b), 0.5 * c.g - 0.25 * (c.r + c.b)) / (1.0 + k * y);
}
fn taa_unpack(v: vec3f, k: f32) -> vec3f {
  let c = v / max(1.0 - k * v.x, 1e-3);
  let t = c.x - c.z;
  return max(vec3f(t + c.y, c.x + c.z, t - c.y), vec3f(0.0));
}

// Catmull-Rom in five bilinear taps: repeated resampling stays sharp.
fn taa_history(uv: vec2f, size: vec2f) -> vec4f {
  let p = uv * size;
  let c = floor(p - 0.5) + 0.5;
  let f = p - c;
  let w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  let w3 = f * f * (-0.5 + 0.5 * f);
  let w12 = w1 + w2;
  let a = (c - 1.0) / size;
  let b = (c + w2 / w12) / size;
  let d = (c + 2.0) / size;
  let centre = taa_tap(b);
  var sum = centre * w12.x * w12.y;
  sum += taa_tap(vec2f(a.x, b.y)) * w0.x * w12.y;
  sum += taa_tap(vec2f(d.x, b.y)) * w3.x * w12.y;
  sum += taa_tap(vec2f(b.x, a.y)) * w12.x * w0.y;
  sum += taa_tap(vec2f(b.x, d.y)) * w12.x * w3.y;
  let total = w12.x * w12.y + (w0.x + w3.x) * w12.y + w12.x * (w0.y + w3.y);
  return vec4f(max(sum.rgb / total, vec3f(0.0)), centre.a);
}
fn taa_tap(uv: vec2f) -> vec4f { return textureSampleLevel(taaHistory, taaHistory_sampler, uv, 0.0); }
