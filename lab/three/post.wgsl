// Sharpens, adds bloom, maps tones and encodes sRGB: the last pass writes straight into the canvas.
fn post_final(px: vec4f, bloom: vec3f) -> vec4f {
  let p = vec2i(px.xy);
  let last = vec2i(textureDimensions(resolved)) - 1;
  let c = post_tap(p, last);
  let n = post_tap(p + vec2i(0, -1), last);
  let s = post_tap(p + vec2i(0, 1), last);
  let w = post_tap(p + vec2i(-1, 0), last);
  let e = post_tap(p + vec2i(1, 0), last);
  // Contrast adaptive: strong where the neighbourhood leaves headroom, zero where it would clip.
  let low = min(c, min(min(n, s), min(w, e)));
  let high = max(c, max(max(n, s), max(w, e)));
  let room = min(low, 1.0 - high) / max(high, vec3f(1e-3));
  let k = -0.14 * sqrt(clamp(min(room.r, min(room.g, room.b)), 0.0, 1.0));
  let sharp = max((c + k * (n + s + w + e)) / (1.0 + 4.0 * k), vec3f(0.0));
  let hdr = sharp / max(1.0 - sharp, vec3f(1e-3)) + bloom;
  return vec4f(post_srgb(post_tone(hdr * 0.62)), 1.0);
}
// Loads a texel in a bounded space so that sharpening cannot ring around highlights.
fn post_tap(p: vec2i, last: vec2i) -> vec3f {
  let c = textureLoad(resolved, clamp(p, vec2i(0), last), 0).rgb;
  return c / (1.0 + c);
}
// Filmic curve of Hable's shape family fitted by Narkowicz, applied per channel.
fn post_tone(x: vec3f) -> vec3f { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), vec3f(0.0), vec3f(1.0)); }
fn post_srgb(c: vec3f) -> vec3f { return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308)); }
