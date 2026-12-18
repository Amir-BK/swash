// Contrast adaptive sharpening of the resolved picture: the amplitude of AMD FidelityFX CAS (Lottes 2019) drives a
// plain unsharp mask, and a clamp to the range of the 3 x 3 neighbourhood keeps it from ringing.
// See docs/notes/sharpening.md.
//
// Where it runs, and why there (Post.ts dispatches it):
//   - after the temporal resolve, into a texture of its own: the history keeps the unsharpened picture, or the
//     resolve would sharpen what it sharpened the frame before, frame after frame;
//   - after the meter and the bloom, which keep reading the unsharpened picture, so that it works with the very
//     exposure that the final pass applies;
//   - on display-like values, not on light: a glint is a thousand times brighter than the water beside it, and any
//     sharpening of linear HDR values rings around it. Here every luminance x = l · exposure is squashed to
//     sqrt(x / (1 + x)), 0..1, which follows the AgX curve of final.wgsl closely (x = 0.18 gives 0.39 against
//     0.44, x = 1 gives 0.71 against 0.75, x = 4 gives 0.89 against 0.93). Foam, glitter and glints are sharpened
//     by their local contrast like everything else, without rims or halos; only what lies near the top of the
//     range, the sun disc and the cores of the brightest glints, has no amplitude left and keeps its values;
//   - on luminance only: the colour keeps its chromaticity and takes the new luminance, so no coloured fringes;
//   - before the final pass rather than inside it, so that 0 skips it entirely and the profiler times it alone.
//
// Per pixel, with the 3 x 3 neighbourhood     a b c
//                                             d e f
//                                             g h i
//   1. amplitude, as in CAS: sqrt(min(m, 1 - M) / M) with soft extremes m, M (the mean of those of the cross and of
//      the whole 3 x 3): full on low contrast mid tones such as sand, less across strong edges, none where the
//      neighbourhood reaches black or the top of the range;
//   2. an unsharp mask on the cross: e moves away from the mean of b d f h by gain = 2.5 · s · amplitude. That is
//      not CAS's weighting, which gives the cross a negative lobe w = amplitude / lerp(8, 5, s) and normalises, a
//      gain of 4w / (1 - 4w): this gain is about twice CAS's at middle amplitudes (along edges) and lower at full
//      amplitude (flat areas), and the clamp in 3. does more of the work;
//   3. a clamp to the range of the 3 x 3 against ringing and halos, simpler than RCAS, which solves for the largest
//      lobe that keeps the result in range. A pixel at the foot of an edge is level with some of its neighbours and
//      gets no rim. By design a pixel that stands out from all eight neighbours (a grain, a speck: 2 to 3 % of the
//      pixels) may stand out further, by s · POST_CAS_LEAD times as much as it does already; a lead of 0 would hold
//      every pixel within the range of its neighbourhood.
@group(0) @binding(0) var<uniform> P: PostParams;
@group(0) @binding(1) var post_cas_src: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> post_cas_exposure: array<f32>;
@group(0) @binding(3) var post_cas_dst: texture_storage_2d<rgba16float, write>;

// The slider runs 0..1; at 1 the unsharp mask gains 2.5 times the local difference and a peak may grow by all of its lead.
const POST_CAS_GAIN = 2.5;
const POST_CAS_LEAD = 1.0;

fn post_cas_luma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }

// Exposed luminance to a display-like 0..1.
fn post_cas_squash(x: f32) -> f32 { let v = max(x, 0.0); return sqrt(v / (1.0 + v)); }

fn post_cas_tap(p: vec2i, m: vec2i, k: f32) -> f32 {
  return post_cas_squash(post_cas_luma(textureLoad(post_cas_src, clamp(p, vec2i(0), m), 0).rgb) * k);
}

var<workgroup> cas_luma: array<f32, 100>;

@compute @workgroup_size(8, 8)
fn post_cas(@builtin(global_invocation_id) id: vec3u, @builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) local: vec3u, @builtin(local_invocation_index) lid: u32) {
  let size = vec2i(textureDimensions(post_cas_src));
  let m = size - 1;
  let k = post_cas_exposure[1];
  let baseTile = vec2i(wid.xy * 8u) - 1;
  for (var n = lid; n < 100u; n += 64u) {
    let q = clamp(baseTile + vec2i(i32(n % 10u), i32(n / 10u)), vec2i(0), m);
    cas_luma[n] = post_cas_squash(post_cas_luma(textureLoad(post_cas_src, q, 0).rgb) * k);
  }
  workgroupBarrier();

  let p = vec2i(id.xy);
  if (any(p >= size)) { return; }
  let centre = textureLoad(post_cas_src, p, 0);
  let xe = post_cas_luma(centre.rgb) * k;
  // Black, or no exposure yet: nothing to sharpen.
  if (!(xe > 1e-6)) { textureStore(post_cas_dst, id.xy, centre); return; }

  let ci = (local.y + 1u) * 10u + (local.x + 1u);
  let e = cas_luma[ci];
  let b = cas_luma[ci - 10u];
  let d = cas_luma[ci - 1u];
  let f = cas_luma[ci + 1u];
  let h = cas_luma[ci + 10u];
  let a = cas_luma[ci - 11u];
  let c = cas_luma[ci - 9u];
  let g = cas_luma[ci + 9u];
  let i = cas_luma[ci + 11u];

  // Extremes of the eight neighbours, of the cross and of the whole 3 x 3 (both with the centre).
  let crossLow = min(min(b, d), min(f, h));
  let crossHigh = max(max(b, d), max(f, h));
  let ringLow = min(crossLow, min(min(a, c), min(g, i)));
  let ringHigh = max(crossHigh, max(max(a, c), max(g, i)));
  let low = min(ringLow, e);
  let high = max(ringHigh, e);

  // 1. Amplitude.
  let softLow = 0.5 * (min(crossLow, e) + low);
  let softHigh = 0.5 * (max(crossHigh, e) + high);
  let amp = sqrt(clamp(min(softLow, 1.0 - softHigh) / max(softHigh, 1e-5), 0.0, 1.0));
  // 2. Unsharp mask on the cross.
  var t = e + P.sharpen * POST_CAS_GAIN * amp * (e - 0.25 * (b + d + f + h));
  // 3. Limiter.
  let lead = P.sharpen * POST_CAS_LEAD;
  t = clamp(t, low - lead * max(ringLow - e, 0.0), high + lead * max(e - ringHigh, 0.0));
  t = clamp(t, 0.0, 0.999);

  // Back to light. 1 - t² is taken as 1 / (1 + xe) - (t - e)(t + e), exact for t = e even for a bright glint,
  // where 1 - t² itself would lose every digit.
  let rest = 1.0 / (1.0 + xe) - (t - e) * (t + e);
  let x = t * t / max(rest, 1e-7);
  textureStore(post_cas_dst, id.xy, vec4f(centre.rgb * (x / xe), centre.a));
}
