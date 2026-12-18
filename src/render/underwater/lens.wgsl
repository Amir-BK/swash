// Water on the glass in front of the camera. Prepended: UnderFrame, LensFrame, waterline.wgsl.
//
// One height field in millimetres on a glass 52 mm high: a film that drains, tears into
// streaks and is gone after about two seconds (simulated), and drops (moved on the CPU,
// rendered as metaballs so that neighbours grow together).
//
// The glass touches the lens, so it is far out of focus: every pixel looks through a spot as
// large as the opening of the lens. Averaging over that spot gives a mean slope, which bends
// the view like a thin prism, a spread of slopes, which blurs it, and the share of the spot
// that is wet. That is all the optics there is, and it is why nothing has a hard edge.

@group(0) @binding(0) var<uniform> F: UnderFrame;
@group(0) @binding(1) var<uniform> G: LensFrame;
@group(0) @binding(2) var smp: sampler;
@group(0) @binding(3) var rep: sampler;
@group(0) @binding(4) var lineTex: texture_2d<f32>;
@group(0) @binding(5) var film: texture_2d<f32>;       // r thickness in mm, g moisture left behind 0..1
@group(0) @binding(6) var noiseTex: texture_2d<f32>;   // two periodic fields of unit variance, about 6 waves across
@group(0) @binding(7) var field: texture_2d<f32>;
@group(0) @binding(8) var<storage, read> drops: array<Drop>;
@group(0) @binding(9) var image: texture_2d<f32>;
@group(0) @binding(10) var blurred: texture_2d<f32>;
@group(0) @binding(11) var dst: texture_storage_2d<rgba16float, write>;

const GLASS = 52.0;   // height of the visible glass in mm
const THICK = 0.55;   // film right after surfacing in mm
const FASTEST = 1.7;  // of the film in picture heights per second
const GLARE = 0.34;   // of the sun in wet glass, times the sunlight

struct Drop {
  at: vec2f,      // picture heights, y down
  radius: f32,    // picture heights
  stretch: f32,   // 1 = round, more = drawn out behind a moving drop
  tail: vec2f,    // unit vector against the movement
  seed: f32,
  full: f32,      // 1 = fresh, less = flat, about to dry up
}

fn hash12(p: vec2f) -> f32 { var q = fract(vec3f(p.xyx) * vec3f(0.1031, 0.1030, 0.0973)); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }

/** Height of a point of the glass above the water in metres. */
fn above_water(uv: vec2f) -> f32 {
  if (G.probed == 0.0) { return 1.0; }
  let n = vec2f(textureDimensions(lineTex));
  return textureSampleLevel(lineTex, smp, (uv * (n - 3.0) + 1.5) / n, 0.0).x;
}

/** Position on the glass turned so that +y is the way down, for streaks and waves. */
fn along_gravity(p: vec2f) -> vec2f { return vec2f(p.x * G.down.y - p.y * G.down.x, dot(p, G.down)); }

// ---------------------------------------------------------------------------
// A tile of smooth noise without the grid lines of lattice noise: random cosines.
// ---------------------------------------------------------------------------
@compute @workgroup_size(8, 8)
fn makeNoise(@builtin(global_invocation_id) id: vec3u) {
  let uv = (vec2f(id.xy) + 0.5) / vec2f(textureDimensions(dst));
  var sum = vec2f(0.0);
  var n = 0.0;
  for (var i = 0; i < 96; i++) {
    let s = f32(i);
    let k = round((vec2f(hash12(vec2f(s, 1.7)), hash12(vec2f(s, 9.1))) * 2.0 - 1.0) * 9.0);
    let r = length(k);
    if (r < 2.5 || r > 9.0) { continue; }
    let a = dot(k, uv) * 6.2831853;
    sum += vec2f(cos(a + 6.2831853 * hash12(vec2f(s, 4.2))), cos(a + 6.2831853 * hash12(vec2f(s, 7.9))));
    n += 1.0;
  }
  textureStore(dst, id.xy, vec4f(sum / sqrt(0.5 * max(n, 1.0)), 0.0, 1.0));
}

// ---------------------------------------------------------------------------
// Film: h_t + (K h^3)_y = 0 in conservative upwind form, K uneven like real glass. Where it
// gets too thin it tears and the remains are drawn into the thicker streaks next to it.
// ---------------------------------------------------------------------------
fn mobility(uv: vec2f) -> f32 {
  let q = along_gravity(uv * vec2f(G.aspect, 1.0));
  let wide = textureSampleLevel(noiseTex, rep, vec2f(q.x * 0.62, q.y * 0.085) + G.salt, 0.0).x;
  let fine = textureSampleLevel(noiseTex, rep, vec2f(q.x * 1.9, q.y * 0.23) - G.salt, 0.0).y;
  return G.drain * exp2(clamp(0.62 * wide + 0.42 * fine, -2.0, 2.0));
}
/** Flow in mm times picture heights per second. */
fn flow(h: f32, k: f32) -> f32 {
  let limit = sqrt(FASTEST / (3.0 * k));
  return select(k * h * h * h, k * limit * limit * limit + FASTEST * (h - limit), h > limit);
}
fn thickness(i: vec2i, n: vec2i) -> f32 {
  if (any(i < vec2i(0)) || any(i >= n)) { return 0.0; }
  return textureLoad(film, i, 0).r;
}
/**
 * Sideways flow through the wall between cell i and the next one, in mm times picture heights
 * per second. The pull follows a gradient over eight cells, otherwise every cell would grow
 * its own streak.
 */
fn sideways(i: vec2i, n: vec2i, tears: f32) -> f32 {
  if (i.x < 0 || i.x >= n.x - 1) { return 0.0; }
  let a = thickness(i, n);
  let b = thickness(i + vec2i(1, 0), n);
  var left = a;
  var right = b;
  for (var k = 1; k < 4; k++) {
    left += thickness(i - vec2i(k, 0), n);
    right += thickness(i + vec2i(k + 1, 0), n);
  }
  let thin = 1.0 - smoothstep(0.6 * tears, 1.15 * tears, 0.125 * (left + right));
  let pull = 0.34 * thin * clamp(1.6 * (right - left) / (left + right + 0.01), -1.0, 1.0);
  return pull * select(b, a, pull > 0.0) + 0.05 * (a - b);
}

@compute @workgroup_size(8, 8)
fn filmStep(@builtin(global_invocation_id) id: vec3u) {
  let n = vec2i(textureDimensions(dst));
  let i = vec2i(id.xy);
  if (any(i >= n)) { return; }
  let uv = (vec2f(i) + 0.5) / vec2f(n);
  if (G.fill > 0.5 || above_water(uv) < 0.0003) { textureStore(dst, i, vec4f(THICK, 1.0, 0.0, 0.0)); return; }
  if (G.fill < -0.5) { textureStore(dst, i, vec4f(0.0)); return; }
  let cell = vec2f(G.aspect, 1.0) / vec2f(n);
  let s = textureLoad(film, i, 0);
  // Neighbours upstream of gravity.
  let up = vec2i(sign(G.down + vec2f(1e-6)));
  let step = 1.0 / vec2f(n);
  let out = flow(s.r, mobility(uv));
  let inX = flow(thickness(i - vec2i(up.x, 0), n), mobility(uv - vec2f(f32(up.x), 0.0) * step));
  let inY = flow(thickness(i - vec2i(0, up.y), n), mobility(uv - vec2f(0.0, f32(up.y)) * step));
  var h = s.r + G.dt * (abs(G.down.x) * (inX - out) / cell.x + abs(G.down.y) * (inY - out) / cell.y);
  let q = along_gravity(uv * vec2f(G.aspect, 1.0));
  let tears = 0.15 * exp2(0.45 * textureSampleLevel(noiseTex, rep, vec2f(q.x * 1.1, q.y * 0.31) + 2.7 * G.salt, 0.0).x);
  h += G.dt / cell.x * (sideways(i - vec2i(1, 0), n, tears) - sideways(i, n, tears));
  // Thin remains dry up.
  h = max(h - G.dt * mix(0.26, 0.05, smoothstep(0.02, 0.14, h)), 0.0);
  let damp = max(s.g - G.dt * (0.40 + 1.1 * s.g) * exp2(0.5 * textureSampleLevel(noiseTex, rep, vec2f(q.x * 1.4, q.y * 0.19) + G.salt * 1.3, 0.0).y), 0.0);
  textureStore(dst, i, vec4f(min(h, 1.2), max(damp, smoothstep(0.0, 0.08, h)), 0.0, 0.0));
}

// ---------------------------------------------------------------------------
// Drops as a field: r = sum of w, g = sum of w times height in mm
// ---------------------------------------------------------------------------
const REACH = 1.6;
struct DropOut { @builtin(position) pos: vec4f, @location(0) d: vec2f, @location(1) glass: vec2f, @location(2) @interpolate(flat) id: u32 }

@vertex fn vsDrop(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> DropOut {
  let d = drops[i];
  let q = array<vec2f, 6>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0), vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0))[v] * 1.3;
  let reach = REACH * d.radius;
  let offset = (q + d.tail * max(dot(q, d.tail), 0.0) * (d.stretch - 1.0)) * reach;
  let p = d.at + offset;
  return DropOut(vec4f(p.x / G.aspect * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0), offset / d.radius, p, i);
}

@fragment fn fsDrop(o: DropOut) -> @location(0) vec4f {
  let d = drops[o.id];
  // The rim sticks to the glass where it is dirty: no outline is round, and it changes while a drop moves.
  let wide = textureSampleLevel(noiseTex, rep, o.glass * 1.5 + d.seed * 0.01, 0.0).xy;
  let fine = textureSampleLevel(noiseTex, rep, o.glass * 5.1, 0.0).xy;
  var e = o.d + wide * 0.11 + fine * 0.04;
  // Behind a moving drop the outline runs out into a narrow tail.
  let back = dot(e, d.tail);
  if (back > 0.0) {
    let side = e - d.tail * back;
    e = d.tail * back / d.stretch + side * (1.0 + 0.55 * (d.stretch - 1.0) * clamp(back / d.stretch, 0.0, 1.0));
  }
  let q = dot(e, e) / (REACH * REACH);
  if (q >= 1.0) { discard; }
  let w = (1.0 - q) * (1.0 - q);
  // Small drops are nearly spherical caps, large ones sag and flatten.
  let rise = 0.30 * d.full * d.radius * GLASS / (1.0 + 0.16 * d.radius * GLASS);
  return vec4f(w, w * rise, 0.0, 0.0);
}

// ---------------------------------------------------------------------------
// Height of all water on the glass: r = height in mm, g = wet share, b = mist, a = roughness
// ---------------------------------------------------------------------------
@compute @workgroup_size(8, 8)
fn height(@builtin(global_invocation_id) id: vec3u) {
  let n = vec2f(textureDimensions(dst));
  if (any(vec2f(id.xy) >= n)) { return; }
  let uv = (vec2f(id.xy) + 0.5) / n;
  let q = along_gravity(uv * vec2f(G.aspect, 1.0));
  let s = textureSampleLevel(film, smp, uv, 0.0) * G.filmy;
  var h = 0.0;
  var wet = 0.0;
  // A thick film is turbulent: ripples too small for this grid blur the view.
  let rough = 0.115 * smoothstep(0.10, 0.50, s.r) + 0.012;
  if (s.r > 0.002) {
    // Waves running down the film, steeper where it is thick.
    let a = textureSampleLevel(noiseTex, rep, vec2f(q.x * 0.95, q.y * 0.36 - G.time * 0.42), 0.0).x;
    let b = textureSampleLevel(noiseTex, rep, vec2f(q.x * 2.3 + 0.4, q.y * 0.95 - G.time * 1.15), 0.0).y;
    h = s.r * (1.0 + 0.40 * a + 0.16 * b);
    wet = smoothstep(0.01, 0.07, s.r);
  }
  let f = textureLoad(field, id.xy, 0).xy;
  if (f.x > 0.3) {
    // Inverts w for a single drop: 1 - (distance / radius)^2, a cap with a contact angle.
    let c = clamp((sqrt(min(f.x, 1.0)) - 0.609375) / 0.390625, 0.0, 1.0);
    h += f.y / f.x * c;
    wet = max(wet, smoothstep(0.0, 0.08, c));
  }
  textureStore(dst, id.xy, vec4f(h, wet, s.g, rough));
}

/** xy = slope, z = its square, all times the wet share w. */
@compute @workgroup_size(8, 8)
fn slopes(@builtin(global_invocation_id) id: vec3u) {
  let n = vec2i(textureDimensions(dst));
  let i = vec2i(id.xy);
  if (any(i >= n)) { return; }
  let mm = GLASS / f32(n.y);
  let m = textureLoad(field, i, 0);
  let l = textureLoad(field, max(i - vec2i(1, 0), vec2i(0)), 0).r;
  let r = textureLoad(field, min(i + vec2i(1, 0), n - 1), 0).r;
  let u = textureLoad(field, max(i - vec2i(0, 1), vec2i(0)), 0).r;
  let d = textureLoad(field, min(i + vec2i(0, 1), n - 1), 0).r;
  let s = vec2f(r - l, d - u) / (2.0 * mm);
  // Droplets too small to be seen scatter the light, in the streaks the film has left.
  let mist = 0.34 * m.b * m.b * (1.0 - m.g);
  let w = m.g + mist;
  textureStore(dst, i, vec4f(s * m.g, (dot(s, s) + 2.0 * m.a * m.a) * m.g + mist * 0.012, w));
}

// ---------------------------------------------------------------------------
// Average over the opening of the lens
// ---------------------------------------------------------------------------
fn spread(id: vec2u, axis: vec2f) -> vec4f {
  let n = vec2f(textureDimensions(dst));
  let uv = (vec2f(id) + 0.5) / n;
  let sigma = G.opening * n.y;
  var sum = textureSampleLevel(field, smp, uv, 0.0);
  var weight = 1.0;
  for (var k = 0; k < 4; k++) {
    // Two texels per look-up.
    let a = f32(k) * 2.0 + 1.0;
    let wa = exp(-0.5 * a * a / (sigma * sigma));
    let wb = exp(-0.5 * (a + 1.0) * (a + 1.0) / (sigma * sigma));
    let w = wa + wb;
    let o = axis * (a + wb / w) / n;
    sum += w * (textureSampleLevel(field, smp, uv + o, 0.0) + textureSampleLevel(field, smp, uv - o, 0.0));
    weight += 2.0 * w;
  }
  return sum / weight;
}
@compute @workgroup_size(8, 8)
fn spreadX(@builtin(global_invocation_id) id: vec3u) { textureStore(dst, id.xy, spread(id.xy, vec2f(1.0, 0.0))); }
@compute @workgroup_size(8, 8)
fn spreadY(@builtin(global_invocation_id) id: vec3u) { textureStore(dst, id.xy, spread(id.xy, vec2f(0.0, 1.0))); }

// ---------------------------------------------------------------------------
// Blurred copies of the picture
// ---------------------------------------------------------------------------
@compute @workgroup_size(8, 8)
fn shrink(@builtin(global_invocation_id) id: vec3u) {
  let n = vec2f(textureDimensions(dst));
  if (any(vec2f(id.xy) >= n)) { return; }
  let uv = (vec2f(id.xy) + 0.5) / n;
  let e = 0.75 / vec2f(textureDimensions(image));
  var sum = vec3f(0.0);
  // The disc of the sun is drawn separately.
  for (var k = 0; k < 4; k++) { sum += min(textureSampleLevel(image, smp, uv + e * (vec2f(f32(k & 1), f32(k >> 1)) * 2.0 - 1.0), 0.0).rgb, vec3f(60.0)); }
  textureStore(dst, id.xy, vec4f(sum * 0.25, 1.0));
}

/** Cubic B-spline in four look-ups: coarse levels must not show their texels. */
fn smooth_level(uv: vec2f, level: f32) -> vec3f {
  let n = vec2f(textureDimensions(blurred, i32(level)));
  let p = uv * n - 0.5;
  let i = floor(p);
  let f = p - i;
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
  let w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  let w3 = f3 / 6.0;
  let g0 = w0 + w1;
  let g1 = 1.0 - g0;
  let a = (i - 0.5 + w1 / g0) / n;
  let b = (i + 1.5 + w3 / g1) / n;
  return (textureSampleLevel(blurred, smp, a, level).rgb * g0.x + textureSampleLevel(blurred, smp, vec2f(b.x, a.y), level).rgb * g1.x) * g0.y
    + (textureSampleLevel(blurred, smp, vec2f(a.x, b.y), level).rgb * g0.x + textureSampleLevel(blurred, smp, b, level).rgb * g1.x) * g1.y;
}

// ---------------------------------------------------------------------------
// Composition
// ---------------------------------------------------------------------------
@compute @workgroup_size(8, 8)
fn lens(@builtin(global_invocation_id) id: vec3u) {
  let size = F.outSize;
  if (any(vec2f(id.xy) >= size)) { return; }
  let uv = (vec2f(id.xy) + 0.5) / size;
  let clear = textureLoad(image, id.xy, 0).rgb;
  let s = textureSampleLevel(field, smp, uv, 0.0);
  var wet = s.w;
  let air = above_water(uv);
  if (wet > 0.003 && air < 0.004) {
    // Below the waterline there is water on both sides of the film: nothing to see. The meniscus
    // is on the same glass, so the film ends above it.
    let l = waterline(uv, size.y);
    wet *= smoothstep(l.top, l.top + 0.013 * size.y, l.x);
  }
  if (wet < 0.003) { textureStore(dst, id.xy, vec4f(clear, 1.0)); return; }

  // Thin prism: the view turns by (n - 1) times the slope towards the thicker side.
  let slope = s.xy / s.w;
  let turn = 0.333 * slope;
  let sigma = 0.333 * sqrt(max(s.z / s.w - dot(slope, slope), 0.0) * 0.5);
  let field_of_view = vec2f(length(F.rayRight.xyz), length(F.rayDown.xyz));
  // Views beyond the picture come back from its mirror image.
  var at = 1.0 - abs(1.0 - abs(uv + turn / field_of_view));
  if (G.probed > 0.0) {
    // The picture below the waterline is not what the film above it shows.
    let there = above_water(at);
    if (there < 0.0016) { at = mix(uv, at, clamp((air - 0.0016) / max(air - there, 1e-5), 0.0, 1.0)); }
  }
  let lod = clamp(log2(2.0 * sigma / field_of_view.y * size.y + 1.0), 0.0, f32(textureNumLevels(blurred)) - 1.01);
  var seen = vec3f(0.0);
  if (lod < 1.0) {
    seen = mix(textureSampleLevel(image, smp, at, 0.0).rgb, smooth_level(at, 0.0), lod);
  } else {
    let l = floor(lod - 1.0);
    seen = mix(smooth_level(at, l), smooth_level(at, l + 1.0), lod - 1.0 - l);
  }
  // Part of the light is reflected at steep slopes.
  seen *= 1.0 - 0.25 * smoothstep(0.1, 0.6, s.z / s.w);

  // The sun, spread over the same range of slopes: wet glass glares where a dry one shows a
  // small disc. Compressed, because far beyond white only the outlines would get harder.
  let dir = normalize(F.rayCorner.xyz + F.rayRight.xyz * (uv.x + turn.x / field_of_view.x) + F.rayDown.xyz * (uv.y + turn.y / field_of_view.y));
  let wide = sigma * sigma + 0.000018;
  let off = 2.0 * (1.0 - dot(dir, F.sun.xyz));
  let glare = exp(-0.5 * off / wide) / (6.2831853 * wide);
  seen += F.sunlight.rgb * (G.sunSeen * (GLARE * (1.0 - exp(-glare / (GLARE * 6.0))) + 0.015 * glare));
  textureStore(dst, id.xy, vec4f(mix(clear, seen, min(wet, 1.0)), 1.0));
}
