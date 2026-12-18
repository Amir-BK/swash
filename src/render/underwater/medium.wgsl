// Fullscreen water: where the lens is submerged, what the water does to the picture,
// shafts of light and the waterline. Prepended: UnderFrame, optics.wgsl, waterline.wgsl and the level hook
//   fn under_level(xz: vec2f, water: vec2f) -> f32
// which turns a sample of Water.surface into the height of the drawn surface.

struct under_State {
  level: f32,      // water level above or below the eye
  depth: f32,      // of the eye below the level, negative in air
  share: f32,      // part of the picture that looks through water
  highest: f32,    // height of the highest and lowest point of the lens above the water
  lowest: f32,
  water: f32,      // water depth at the eye
  rise: f32,       // vertical speed of the water at the eye
  foam: f32,
  tilt: vec2f,     // slope of the water at the eye
  spare: vec2f,
}

@group(0) @binding(0) var<uniform> F: UnderFrame;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var surf: texture_2d<f32>;
@group(0) @binding(3) var caustics: texture_2d<f32>;
@group(0) @binding(4) var foamTex: texture_2d<f32>;
@group(0) @binding(5) var heights: texture_2d<f32>;
@group(0) @binding(6) var color: texture_2d<f32>;
@group(0) @binding(7) var depthScene: texture_depth_2d;
@group(0) @binding(8) var depthWater: texture_depth_2d;
@group(0) @binding(9) var lineTex: texture_2d<f32>;
@group(0) @binding(10) var shaftTex: texture_2d<f32>;
@group(0) @binding(11) var reachTex: texture_2d<f32>;
@group(0) @binding(12) var lightTex: texture_2d<f32>;
@group(0) @binding(13) var lightSmp: sampler;
@group(0) @binding(14) var<storage, read> S: under_State;
@group(0) @binding(15) var lineOut: texture_storage_2d<r32float, write>;
@group(0) @binding(16) var lightOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(17) var shaftOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(18) var reachOut: texture_storage_2d<r32float, write>;
@group(0) @binding(19) var dst: texture_storage_2d<rgba16float, write>;
@group(0) @binding(20) var<storage, read_write> stateOut: under_State;
@group(0) @binding(21) var flowTex: texture_2d<f32>;
@group(0) @binding(22) var finer: texture_2d<f32>;

const STEPS = 14;
const FARTHEST = under_MARCH;

fn domain(xz: vec2f) -> vec2f { return xz / DOMAIN_SIZE + 0.5; }
fn ray(uv: vec2f) -> vec3f { return F.rayCorner.xyz + F.rayRight.xyz * uv.x + F.rayDown.xyz * uv.y; }
fn view_depth(z: f32) -> f32 { let far = F.rayCorner.w; return F.eye.w * far / (z * (far - F.eye.w) + F.eye.w); }
fn noise_at(p: vec2f) -> f32 {
  let q = p + 5.588238 * f32(F.index % 64u);
  return fract(52.9829189 * fract(dot(q, vec2f(0.06711056, 0.00583715))));
}
fn medium() -> under_Medium { return under_medium(F.absorb.rgb, F.scatter.rgb, F.bed.rgb, F.sun.xyz, F.sunlight.rgb, F.skylight.rgb); }

fn water_level(xz: vec2f) -> vec2f {
  let w = under_water(surf, smp, xz);
  return vec2f(under_level(xz, w), w.y);
}

// ---------------------------------------------------------------------------
// Height of the near plane above the water on a coarse grid. The near plane is only a few
// centimetres wide, so this resolves every wave there is.
// ---------------------------------------------------------------------------
@compute @workgroup_size(8, 8)
fn line(@builtin(global_invocation_id) id: vec3u) {
  if (any(vec2f(id.xy) >= LINE)) { return; }
  // One node outside the picture on every side for the filter.
  let uv = (vec2f(id.xy) - 1.0) / (LINE - 3.0);
  let p = F.eye.xyz + ray(uv) * F.eye.w;
  let w = water_level(p.xz);
  // Dry land: the level is the sand, which is nothing to dive into.
  textureStore(lineOut, id.xy, vec4f(p.y - w.x + 0.05 * (1.0 - smoothstep(0.002, 0.02, w.y)), 0.0, 0.0, 0.0));
}

@compute @workgroup_size(1)
fn measure() {
  var under = 0.0;
  var lo = 1e9;
  var hi = -1e9;
  for (var y = 1; y < i32(LINE.y) - 1; y++) {
    for (var x = 1; x < i32(LINE.x) - 1; x++) {
      let v = textureLoad(lineTex, vec2i(x, y), 0).x;
      lo = min(lo, v);
      hi = max(hi, v);
      under += clamp(0.5 - v / 0.002, 0.0, 1.0);
    }
  }
  let e = F.eye.xyz;
  let w = water_level(e.xz);
  let d = 0.02;
  var s: under_State;
  s.level = w.x;
  s.water = w.y;
  s.depth = select(-1.0, w.x - e.y, w.y > 0.003);
  s.share = under / ((LINE.x - 2.0) * (LINE.y - 2.0));
  s.lowest = lo;
  s.highest = hi;
  s.rise = textureSampleLevel(flowTex, smp, domain(e.xz), 0.0).w;
  s.foam = textureSampleLevel(foamTex, smp, domain(e.xz), 0.0).x;
  s.tilt = (vec2f(water_level(e.xz + vec2f(d, 0.0)).x, water_level(e.xz + vec2f(0.0, d)).x) - w.x) / d;
  stateOut = s;
}

// ---------------------------------------------------------------------------
// Light map: caustics and foam shade in the plane y = 0, sheared along the sun
//   r = light relative to calm water, g = length of the water column, b = foam shade
// ---------------------------------------------------------------------------
@compute @workgroup_size(8, 8)
fn lightMap(@builtin(global_invocation_id) id: vec3u) {
  let q = (vec2f(id.xy) + 0.5) / vec2f(textureDimensions(lightOut));
  let at = F.caustic.xy + (q - 0.5) * F.causticExtent;
  var y = -1.0;
  for (var i = 0; i < 3; i++) { y = textureSampleLevel(heights, smp, domain(at + F.caustic.zw * y), 0.0).x; }
  let column = max(under_water(surf, smp, at).x - y, 0.0);
  let wet = smoothstep(0.02, 0.15, column);
  let shade = 1.0 - 0.8 * smoothstep(0.35, 1.1, textureSampleLevel(foamTex, smp, domain(at), 0.0).x);
  // Strength and fading with depth as in the sand material of the view, so shafts and bed agree.
  let raw = textureSampleLevel(caustics, smp, q, 0.0).x;
  let gain = max(mix(1.0, raw, F.causticGain * mix(1.0, 0.35, smoothstep(2.0, 6.0, column))), 0.0);
  textureStore(lightOut, id.xy, vec4f(mix(1.0, gain * shade, wet), column, shade, 1.0));
}
@compute @workgroup_size(8, 8)
fn lightMip(@builtin(global_invocation_id) id: vec3u) {
  let q = (vec2f(id.xy) + 0.5) / vec2f(textureDimensions(lightOut));
  textureStore(lightOut, id.xy, textureSampleLevel(finer, smp, q, 0.0));
}

// ---------------------------------------------------------------------------
// Shafts. The even part of the haze has a closed form (under_haze), so only the deviation
// of the light from its mean is marched: no noise where the water is calm, and no loss of
// energy. A step reads the map with a footprint as long as the step, so it returns the
// average over the step and not a lucky sample.
// Output: rgb = light to add (may be negative), a = transmittance of murky water.
// ---------------------------------------------------------------------------
@compute @workgroup_size(8, 8)
fn march(@builtin(global_invocation_id) id: vec3u) {
  let half = vec2u((F.size + 1.0) * 0.5);
  if (any(id.xy >= half)) { return; }
  // Alternate nearest and farthest of the four pixels so that both sides of an edge are known.
  let corner = vec2i(id.xy * 2u);
  let last = vec2i(F.size) - 1;
  var z = select(0.0, 1.0, ((id.x + id.y) & 1u) == 1u);
  let nearest = ((id.x + id.y) & 1u) == 0u;
  for (var k = 0; k < 4; k++) {
    let i = min(corner + vec2i(k & 1, k >> 1), last);
    let d = max(textureLoad(depthScene, i + vec2i(F.sceneOffset), 0), textureLoad(depthWater, i, 0));
    z = select(min(z, d), max(z, d), nearest);
  }
  let uv = (vec2f(corner) + 1.0 + F.jitter) / F.size;
  let r = ray(uv);
  let long = length(r);
  let dir = r / long;
  let reach = min(view_depth(z) * long, FARTHEST);
  textureStore(reachOut, id.xy, vec4f(reach, 0.0, 0.0, 0.0));
  if (S.lowest > 0.0 || S.depth < -0.05) { textureStore(shaftOut, id.xy, vec4f(0.0, 0.0, 0.0, 1.0)); return; }

  let m = medium();
  let fade = under_fade(m);
  let loss = m.absorb + m.scatter;
  let depth = max(S.depth, 0.0);
  let rate = loss - fade / m.sun.y * dir.y;
  let source = under_glow(m.scatter, dot(dir, m.sun)) * m.beam * exp(-fade * (depth / m.sun.y)) * F.shafts;
  let diffuse = (m.beam * m.sun.y + m.sky) / (4.0 * under_PI);

  // How far the look-up moves in the light map per metre of view ray.
  let drift = (dir.xz - F.caustic.zw * dir.y) / F.causticExtent;
  let speed = max(length(drift), 1e-5);
  let across = vec2f(-drift.y, drift.x) / speed;
  let texel = 1.0 / f32(textureDimensions(lightTex).x);

  let offset = noise_at(vec2f(id.xy)) - 0.5;
  const BEND = 1.7;
  let scale = reach / (exp(BEND) - 1.0);
  var light = vec3f(0.0);
  var cloud = vec3f(0.0);
  var keep = 1.0;
  var a = 0.0;
  for (var i = 0; i < STEPS; i++) {
    let b = scale * (exp(BEND * f32(i + 1) / f32(STEPS)) - 1.0);
    let size = b - a;
    let t = 0.5 * (a + b) + offset * 0.7 * size;
    a = b;
    let p = F.eye.xyz + dir * t;
    let d = max(S.level - p.y, 0.0);
    let q = (p.xz - F.caustic.zw * p.y - F.caustic.xy) / F.causticExtent + 0.5;
    let edge = 1.0 - smoothstep(0.40, 0.49, max(abs(q.x - 0.5), abs(q.y - 0.5)));
    let along = speed * size;
    let s = textureSampleGrad(lightTex, lightSmp, q, drift * size, across * max(along * 0.08, texel)).xyz;
    // Bundles of rays sharpen on their way down; at the surface there is no pattern yet.
    let sharp = clamp(d / max(s.y, 0.3), 0.0, 1.0);
    let dt = exp(-rate * t) * size;
    light += dt * keep * (mix(s.z, s.x, sharp) - 1.0) * edge;
    if (F.murk > 0.0) {
      // Bubbles under breaking waves stay near the surface, stirred up sand near the bed.
      // The height above the bed from the height map of the whole domain: the light map only
      // covers the window around the camera, and beyond its rim the clouds would jump.
      let f = textureSampleLevel(foamTex, smp, domain(p.xz), 0.0).yz;
      let bed = textureSampleLevel(heights, smp, domain(p.xz), 0.0).x;
      let fog = F.murk * under_clouds(f.x, f.y, d, p.y - bed);
      let dense = (fog.x + fog.y) * size;
      if (dense > 1e-4) {
        let left = exp(-dense);
        let tone = (vec3f(1.0) * fog.x + vec3f(0.80, 0.66, 0.46) * fog.y) / (fog.x + fog.y);
        cloud += keep * (1.0 - left) * exp(-loss * t) * tone * diffuse * exp(-fade * (1.25 * d));
        keep *= left;
      }
    }
  }
  textureStore(shaftOut, id.xy, vec4f(light * source + cloud, keep));
}

// ---------------------------------------------------------------------------
// Composition
// ---------------------------------------------------------------------------
struct Haze { light: vec3f, keep: vec3f }

// Light in the water between the lens and what the pixel shows.
fn haze_at(pixel: vec2f, at: vec2i, m: under_Medium) -> Haze {
  let uv = (pixel + F.jitter) / F.size;
  let r = ray(uv);
  let long = length(r);
  let dir = r / long;
  let z = max(textureLoad(depthScene, at + vec2i(F.sceneOffset), 0), textureLoad(depthWater, at, 0));
  var reach = select(view_depth(z) * long, 400.0, z <= 0.0);
  let depth = max(S.depth, 0.0);
  // Above the horizon the water ends at the surface even where none was drawn.
  if (dir.y > 0.0) { reach = min(reach, (depth + 0.3) / dir.y); }
  let h = under_haze(m, dir, depth, reach);

  // Shafts at half resolution: weigh the four nearest by how well their distance fits.
  let q = pixel * 0.5 - 0.5;
  let i = vec2i(floor(q));
  let f = q - floor(q);
  let last = vec2i(textureDimensions(shaftTex)) - 1;
  let near = min(reach, FARTHEST);
  var sum = vec4f(0.0);
  var weight = 0.0;
  for (var k = 0; k < 4; k++) {
    let o = vec2i(k & 1, k >> 1);
    let j = clamp(i + o, vec2i(0), last);
    let g = mix(1.0 - f, f, vec2f(o));
    let w = (g.x * g.y + 0.02) / (0.02 + abs(textureLoad(reachTex, j, 0).x - near) / near);
    sum += w * textureLoad(shaftTex, j, 0);
    weight += w;
  }
  sum /= weight;
  return Haze(max(h.light * mix(1.0, sum.a, 0.6) + sum.rgb, vec3f(0.0)), h.keep * sum.a);
}

@compute @workgroup_size(8, 8)
fn compose(@builtin(global_invocation_id) id: vec3u) {
  if (any(vec2f(id.xy) >= F.size)) { return; }
  let at = vec2i(id.xy);
  let pixel = vec2f(id.xy) + 0.5;
  let here = textureLoad(color, at, 0).rgb;
  let m = medium();
  if (S.highest < -0.004) {
    let h = haze_at(pixel, at, m);
    textureStore(dst, id.xy, vec4f(here * h.keep + h.light, 1.0));
    return;
  }
  if (S.lowest > 0.008) { textureStore(dst, id.xy, vec4f(here, 1.0)); return; }

  // The lens cuts the surface.
  let l = waterline((pixel + F.jitter) / F.size, F.size.y);
  let unit = F.size.y / 1080.0;
  if (l.x > l.top + 2.0 * unit) { textureStore(dst, id.xy, vec4f(here, 1.0)); return; }
  // The band begins a little below the level: the drawn surface is a mesh and may differ by a
  // fraction of a millimetre, which is several pixels here.
  let x = l.x + F.lineWidth * 0.8 * unit;
  let top = l.top + F.lineWidth * 0.8 * unit;
  if (x < 0.0) {
    // The surface seen from below darkens towards the edge, where it curves up.
    let edge = smoothstep(-0.9 * top - 4.0 * unit, 0.0, x);
    let h = haze_at(pixel, at, m);
    textureStore(dst, id.xy, vec4f((here * h.keep + h.light) * mix(1.0, 0.42, edge * edge), 1.0));
    return;
  }

  // The meniscus: water pulled up the glass, steepest at its upper rim. It works as a strong
  // prism that folds the picture below the line over itself. Several look-ups across the line,
  // because up to seven pixels end up in one.
  let s = clamp(x / top, 0.0, 1.0);
  let reach = 1.5 * unit + x + top * 1.5 * s * s * s;
  let wide = 1.0 + 4.5 * s * s;
  var seen = vec3f(0.0);
  for (var k = 0; k < 5; k++) {
    let look = clamp(pixel - l.out * (x + reach + (f32(k) - 2.0) * 0.45 * wide), vec2f(0.5), F.size - 0.5);
    seen += textureSampleLevel(color, smp, look / F.size, 0.0).rgb * 0.2;
  }
  let middle = clamp(pixel - l.out * (x + reach), vec2f(0.5), F.size - 0.5);
  let h = haze_at(middle, vec2i(middle), m);
  // Dark where the curved water sends the view to the underside of the surface.
  var c = (seen * h.keep + h.light) * mix(0.42, 0.26, smoothstep(0.0, 0.5, s)) * (1.0 + 1.2 * smoothstep(0.55, 1.0, s));
  // The rim catches the sky and, against the light, the sun.
  let over = clamp(pixel + l.out * (l.top - l.x + 10.0 * unit), vec2f(0.5), F.size - 0.5);
  let sky = min(textureSampleLevel(color, smp, over / F.size, 0.0).rgb, vec3f(6.0));
  let rim = exp(-pow((l.x - l.top + 0.8 * unit) / (1.1 * unit + 0.4), 2.0)) * (0.35 + 0.65 * noise1(l.along * 170.0 + F.rayDown.w * 1.3));
  let facing = max(dot(normalize(ray(pixel / F.size)), F.sun.xyz), 0.0);
  c = mix(c, here, smoothstep(-0.8, 0.8, l.x - l.top)) + rim * (0.70 * sky + 0.08 * m.sky + 0.10 * pow(facing, 12.0) * F.sunlight.rgb);
  textureStore(dst, id.xy, vec4f(c, 1.0));
}
