// Temporal anti-aliasing with upscaling, exposure, bloom and the final image.

// ---------------------------------------------------------------------------
// Temporal resolve
//
// Pre-exposed, as in Unreal (PreExposure) and Frostbite: the scene comes in light (1 = 10^4 cd/m²), and a moonlit
// beach lies near 2^-16 of that, a thousand times below noon. Thresholds in those units hold by day only, and half
// floats lose their precision down there. So the resolve works on light times the exposure of the last frame, which
// is about where the picture will end up on the screen whatever the hour, and keeps its history in those units. The
// picture it hands on is light again.
// ---------------------------------------------------------------------------
@group(0) @binding(0) var<uniform> P: PostParams;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var color: texture_2d<f32>;
@group(0) @binding(3) var depthScene: texture_depth_2d;
@group(0) @binding(4) var depthWater: texture_depth_2d;
@group(0) @binding(5) var history: texture_2d<f32>;
@group(0) @binding(6) var dst: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var motion: texture_2d<f32>;
// The exposure state, see meter(); binding 8, declared below.
@group(0) @binding(9) var picture: texture_storage_2d<rgba16float, write>;

fn luma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }
fn to_ycocg(c: vec3f) -> vec3f { return vec3f(0.25 * c.r + 0.5 * c.g + 0.25 * c.b, 0.5 * c.r - 0.5 * c.b, -0.25 * c.r + 0.5 * c.g - 0.25 * c.b); }
fn from_ycocg(c: vec3f) -> vec3f { let t = c.x - c.z; return vec3f(t + c.y, c.x + c.z, t - c.y); }
// Reversible range compression on exposed values keeps single bright glints from dominating the blend (Karis 2014).
fn squash(c: vec3f) -> vec3f { return c / (1.0 + luma(c)); }
fn unsquash(c: vec3f) -> vec3f { return c / max(1.0 - luma(c), 1e-3); }
// The exposure of the meter to the nearest power of two, or 1 before it has measured. Powers of two scale half floats
// exactly: the history keeps its bits when the exposure changes, and holds still while it eases.
fn pre_exposure(e: f32) -> f32 { return select(1.0, exp2(round(log2(e))), e > 0.0); }

fn catmull_rom(t: texture_2d<f32>, uv: vec2f) -> vec3f {
  let size = vec2f(textureDimensions(t));
  let p = uv * size - 0.5;
  let i = floor(p);
  let f = p - i;
  let w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  let w3 = f * f * (-0.5 + 0.5 * f);
  let w12 = w1 + w2;
  let a = (i - 0.5) / size;
  let b = (i + 0.5 + w2 / w12) / size;
  let c = (i + 2.5) / size;
  // Corners carry almost no weight and are skipped.
  let s0 = textureSampleLevel(t, smp, vec2f(b.x, a.y), 0.0).rgb * w12.x * w0.y;
  let s1 = textureSampleLevel(t, smp, vec2f(a.x, b.y), 0.0).rgb * w0.x * w12.y;
  let s2 = textureSampleLevel(t, smp, vec2f(b.x, b.y), 0.0).rgb * w12.x * w12.y;
  let s3 = textureSampleLevel(t, smp, vec2f(c.x, b.y), 0.0).rgb * w3.x * w12.y;
  let s4 = textureSampleLevel(t, smp, vec2f(b.x, c.y), 0.0).rgb * w12.x * w3.y;
  let w = w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;
  return max((s0 + s1 + s2 + s3 + s4) / w, vec3f(0.0));
}

@compute @workgroup_size(8, 8)
fn resolve(@builtin(global_invocation_id) id: vec3u) {
  if (any(vec2f(id.xy) >= P.outSize)) { return; }
  let uv = (vec2f(id.xy) + 0.5) / P.outSize;
  let q = uv * P.inSize;
  let m = vec2i(P.inSize) - 1;
  // Input pixel i was shot at i + 0.5 + jitter.
  let centre = vec2i(floor(q - P.jitter));
  let ratio = P.outSize.x / P.inSize.x;
  // E[1] is still the exposure the last frame was shown with, E[4] the one the history was kept in.
  let pre = pre_exposure(E[1]);

  var sum = vec3f(0.0);
  var weight = 0.0;
  var best = 0.0;
  var m1 = vec3f(0.0);
  var m2 = vec3f(0.0);
  var lo = vec3f(1e9);
  var hi = vec3f(-1e9);
  var depth = 0.0;
  var at = centre;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let i = clamp(centre + vec2i(x, y), vec2i(0), m);
      let raw = textureLoad(color, i, 0).rgb;
      let c = to_ycocg(squash(clamp(raw * pre, vec3f(0.0), vec3f(6.0e4))));
      let d = (vec2f(i) + 0.5 + P.jitter - q) * ratio;
      let w = exp(-1.9 * dot(d, d));
      sum += c * w;
      weight += w;
      best = max(best, w);
      m1 += c;
      m2 += c * c;
      lo = min(lo, c);
      hi = max(hi, c);
      let z = max(textureLoad(depthScene, i + vec2i(P.sceneOffset), 0), textureLoad(depthWater, i, 0));
      if (z > depth) { depth = z; at = i; }
    }
  }
  let current = sum / max(weight, 1e-4);
  let mean = m1 / 9.0;
  let dev = sqrt(max(m2 / 9.0 - mean * mean, vec3f(0.0)));

  // Motion from the closest surface in the neighbourhood.
  let ndc = ((vec2f(at) + 0.5) / P.inSize * 2.0 - 1.0) * vec2f(1.0, -1.0);
  let wp = P.invViewProjJittered * vec4f(ndc, max(depth, 1e-7), 1.0);
  let world = wp.xyz / wp.w - textureLoad(motion, at, 0).xyz;
  let now = P.viewProj * vec4f(wp.xyz / wp.w, 1.0);
  let was = P.prevViewProj * vec4f(world, 1.0);
  let velocity = (was.xy / was.w - now.xy / now.w) * vec2f(0.5, -0.5);
  let prev = uv + velocity;

  var result = current;
  if (P.reset == 0u && all(prev > vec2f(0.0)) && all(prev < vec2f(1.0)) && was.w > 0.0) {
    // From the exposure it was kept in to this frame's.
    var h = to_ycocg(squash(catmull_rom(history, prev) * (pre / pre_exposure(E[4]))));
    let pixels = length(velocity * P.outSize);
    let gamma = mix(1.35, 0.9, clamp(pixels / 12.0, 0.0, 1.0));
    let a = max(mean - dev * gamma, lo);
    let b = min(mean + dev * gamma, hi);
    // Clip towards the mean instead of clamping per channel to keep the hue.
    let c = 0.5 * (a + b);
    let e = 0.5 * (b - a) + 1e-5;
    let v = h - c;
    let k = max(max(abs(v.x / e.x), abs(v.y / e.y)), abs(v.z / e.z));
    if (k > 1.0) { h = c + v / k; }
    let base = mix(0.055, 0.14, clamp(pixels / 20.0, 0.0, 1.0));
    let alpha = clamp(base * mix(0.35, 1.0, best) * mix(1.0, 1.6, clamp(k - 1.0, 0.0, 1.0)), 0.02, 0.5);
    // Flying drops mark themselves in motion alpha (water writes 1, sand 0, spray adds 8 sqrt(coverage)):
    // the history there shows where they were, not where they are, and would drag trails behind them.
    let fresh = clamp((textureLoad(motion, clamp(centre, vec2i(0), m), 0).a - 1.0) / 7.0, 0.0, 1.0);
    result = mix(h, current, max(alpha, fresh));
  }
  let exposed = max(unsquash(from_ycocg(result)), vec3f(0.0));
  textureStore(dst, id.xy, vec4f(exposed, 1.0));
  textureStore(picture, id.xy, vec4f(exposed / pre, 1.0));
}

// ---------------------------------------------------------------------------
// Exposure: log average over a coarse grid, weighted to the centre, eased over time
// ---------------------------------------------------------------------------
// E: log2 of the metered exposure, the exposure used, mean log2 luminance, ISO, and the exposure that the history
// written in this frame is kept in (the one used before this meter changes it).
@group(0) @binding(8) var<storage, read_write> E: array<f32>;

var<workgroup> meter_acc: array<vec2f, 64>;

@compute @workgroup_size(8, 8)
fn meter(@builtin(local_invocation_id) local: vec3u, @builtin(local_invocation_index) lid: u32) {
  var sum = 0.0;
  var weight = 0.0;
  for (var y = i32(local.y); y < 32; y += 8) {
    for (var x = i32(local.x); x < 56; x += 8) {
      let at = (vec2f(f32(x), f32(y)) + 0.5) / vec2f(56.0, 32.0);
      // Only the frame of the photo counts; without a photo the frame is the whole picture.
      let uv = P.frame.xy + at * P.frame.zw;
      let l = luma(textureSampleLevel(color, smp, uv, 0.0).rgb);
      let d = (at - vec2f(0.5, 0.55)) * vec2f(1.0, 1.15);
      let w = exp(-dot(d, d) * 5.0);
      // A moonlit beach lies near 2^-15.
      sum += clamp(log2(max(l, 1e-7)), -20.0, 5.0) * w;
      weight += w;
    }
  }
  meter_acc[lid] = vec2f(sum, weight);
  workgroupBarrier();
  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if (lid < stride) { meter_acc[lid] += meter_acc[lid + stride]; }
    workgroupBarrier();
  }
  if (lid != 0u) { return; }
  E[4] = E[1];
  let mean = meter_acc[0].x / max(meter_acc[0].y, 1e-6);
  // Follow brightness only partly: dusk should still feel darker than noon.
  let wanted = P.key + P.ev - mean * P.adapt - (1.0 - P.adapt) * P.anchor;
  if (P.reset != 0u || E[0] == 0.0) { E[0] = wanted; }
  let speed = select(1.1, 2.4, wanted < E[0]);
  E[0] = mix(E[0], wanted, 1.0 - exp(-P.dt * speed));
  E[2] = mean;
  if (P.exposure == 0u) {
    E[1] = exp2(E[0]);
    E[3] = 0.0;
    return;
  }
  // A camera: EV100 = log2(N²/t) - log2(S/100), and 1/(1.2 · 2^EV100) per cd/m² on light given in 10^4 cd/m².
  var iso = P.iso;
  var nd = 1.0;
  if (P.exposure == 1u) {
    // The meter's exposure, reached with the ISO that the camera's range allows. Where even ISO 50 lets in
    // too much, a neutral density filter takes the rest, as for a long exposure in daylight.
    let ev = log2(1.0e4 / 1.2) - E[0];
    let want = 100.0 * exp2(log2(P.n2t) - ev);
    iso = clamp(want, 50.0, 12800.0);
    nd = min(want / 50.0, 1.0);
  }
  E[1] = nd * 1.0e4 / (1.2 * exp2(log2(P.n2t) - log2(iso / 100.0)));
  E[3] = iso;
}

// ---------------------------------------------------------------------------
// Bloom: energy conserving blur pyramid
// ---------------------------------------------------------------------------
fn box13(t: texture_2d<f32>, uv: vec2f, px: vec2f, firstPass: bool) -> vec3f {
  let a = textureSampleLevel(t, smp, uv + px * vec2f(-2.0, -2.0), 0.0).rgb;
  let b = textureSampleLevel(t, smp, uv + px * vec2f(0.0, -2.0), 0.0).rgb;
  let c = textureSampleLevel(t, smp, uv + px * vec2f(2.0, -2.0), 0.0).rgb;
  let d = textureSampleLevel(t, smp, uv + px * vec2f(-2.0, 0.0), 0.0).rgb;
  let e = textureSampleLevel(t, smp, uv, 0.0).rgb;
  let f = textureSampleLevel(t, smp, uv + px * vec2f(2.0, 0.0), 0.0).rgb;
  let g = textureSampleLevel(t, smp, uv + px * vec2f(-2.0, 2.0), 0.0).rgb;
  let h = textureSampleLevel(t, smp, uv + px * vec2f(0.0, 2.0), 0.0).rgb;
  let i = textureSampleLevel(t, smp, uv + px * vec2f(2.0, 2.0), 0.0).rgb;
  let j = textureSampleLevel(t, smp, uv + px * vec2f(-1.0, -1.0), 0.0).rgb;
  let k = textureSampleLevel(t, smp, uv + px * vec2f(1.0, -1.0), 0.0).rgb;
  let l = textureSampleLevel(t, smp, uv + px * vec2f(-1.0, 1.0), 0.0).rgb;
  let m = textureSampleLevel(t, smp, uv + px * vec2f(1.0, 1.0), 0.0).rgb;
  if (firstPass) {
    // Average per block by inverse brightness: no flickering blobs from glints.
    let q0 = (j + k + l + m) * 0.25;
    let q1 = (a + b + d + e) * 0.25;
    let q2 = (b + c + e + f) * 0.25;
    let q3 = (d + e + g + h) * 0.25;
    let q4 = (e + f + h + i) * 0.25;
    let s = P.exposureHint;
    let w = vec4f(1.0 / (1.0 + s * luma(q1)), 1.0 / (1.0 + s * luma(q2)), 1.0 / (1.0 + s * luma(q3)), 1.0 / (1.0 + s * luma(q4))) * 0.125;
    let w0 = 0.5 / (1.0 + s * luma(q0));
    return (q0 * w0 + q1 * w.x + q2 * w.y + q3 * w.z + q4 * w.w) / (w0 + w.x + w.y + w.z + w.w);
  }
  return e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
}

@compute @workgroup_size(8, 8)
fn bloomFirst(@builtin(global_invocation_id) id: vec3u) {
  let dim = textureDimensions(dst);
  if (any(id.xy >= dim)) { return; }
  let n = vec2f(dim);
  let px = 1.0 / vec2f(textureDimensions(color));
  textureStore(dst, id.xy, vec4f(min(box13(color, (vec2f(id.xy) + 0.5) / n, px, true), vec3f(4.0e4)), 1.0));
}
@compute @workgroup_size(8, 8)
fn bloomDown(@builtin(global_invocation_id) id: vec3u) {
  let dim = textureDimensions(dst);
  if (any(id.xy >= dim)) { return; }
  let n = vec2f(dim);
  let px = 1.0 / vec2f(textureDimensions(color));
  textureStore(dst, id.xy, vec4f(box13(color, (vec2f(id.xy) + 0.5) / n, px, false), 1.0));
}
// color = coarser level, history = same level from the way down
@compute @workgroup_size(8, 8)
fn bloomUp(@builtin(global_invocation_id) id: vec3u) {
  let dim = textureDimensions(dst);
  if (any(id.xy >= dim)) { return; }
  let n = vec2f(dim);
  let uv = (vec2f(id.xy) + 0.5) / n;
  let px = 1.0 / vec2f(textureDimensions(color));
  var s = textureSampleLevel(color, smp, uv, 0.0).rgb * 4.0;
  s += (textureSampleLevel(color, smp, uv + px * vec2f(-1.0, 0.0), 0.0).rgb + textureSampleLevel(color, smp, uv + px * vec2f(1.0, 0.0), 0.0).rgb
      + textureSampleLevel(color, smp, uv + px * vec2f(0.0, -1.0), 0.0).rgb + textureSampleLevel(color, smp, uv + px * vec2f(0.0, 1.0), 0.0).rgb) * 2.0;
  s += textureSampleLevel(color, smp, uv + px * vec2f(-1.0, -1.0), 0.0).rgb + textureSampleLevel(color, smp, uv + px * vec2f(1.0, -1.0), 0.0).rgb
      + textureSampleLevel(color, smp, uv + px * vec2f(-1.0, 1.0), 0.0).rgb + textureSampleLevel(color, smp, uv + px * vec2f(1.0, 1.0), 0.0).rgb;
  let same = textureLoad(history, id.xy, 0).rgb;
  textureStore(dst, id.xy, vec4f(mix(same, s / 16.0, P.bloomSpread), 1.0));
}
