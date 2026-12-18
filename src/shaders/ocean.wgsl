// Wind waves for rendering. Plain functions, textures and samplers are parameters.
// WindWaves.wgsl (or oceanLibrary()) prepends the tile layout: ocean_cascades, ocean_tiles.
//
// Conventions: xz are the undisplaced world coordinates in metres (what the mesh had
// before ocean_displace moved it), slopes are dh/dx and dh/dz, covariances are packed
// as (xx, zz, xz). attenuation holds one amplitude factor per cascade, see ocean_attenuation.

const ocean_PI = 3.14159265359;

/** The surface seen through one pixel. */
struct ocean_Surface {
  /** Mean slope over the footprint. */
  slope: vec2f,
  /** Covariance of the slopes the mean leaves out: filtered waves and unresolved ripples. */
  variance: vec3f,
  /** 1 = undisturbed, below 1 = compressed crest, below 0 = overturned. */
  fold: f32,
  /** Whitecap cover 0..1, smooth. Break it up with foam detail before shading. */
  whitecap: f32,
  /** Elevation of the wind waves in metres. */
  height: f32,
}

// ---------------------------------------------------------------------------
// Tiles
// ---------------------------------------------------------------------------

/** World metres to tile coordinates of one cascade. */
fn ocean_tile(cascade: i32) -> mat2x2f {
  let t = ocean_tiles[cascade];
  return mat2x2f(t.x, -t.y, t.y, t.x);
}

/**
 * Repeated tiles show from above, and at eye height they line up into streaks that run to
 * the horizon. Each tile is therefore read with random offsets per cell of a triangle grid
 * and blended so that the variance stays constant, which is exact for a Gaussian field,
 * and wind waves are one. Weights reach zero, so on average two patches are read, not three.
 */
struct ocean_Blend { offset: array<vec2f, 3>, weight: vec3f }

/** Two random numbers in 0..1 per cell: pcg2d by Jarzynski and Olano (cheaper hashes repeat offsets). */
fn ocean_hash(cell: vec2i) -> vec2f {
  var v = bitcast<vec2u>(cell) * 1664525u + 1013904223u;
  v.x += v.y * 1664525u;
  v.y += v.x * 1664525u;
  v ^= v >> vec2u(16u);
  v.x += v.y * 1664525u;
  v.y += v.x * 1664525u;
  v ^= v >> vec2u(16u);
  return vec2f(v >> vec2u(8u)) / 16777216.0;
}

fn ocean_blend(xz: vec2f, cascade: i32) -> ocean_Blend {
  var o = ocean_Blend(array<vec2f, 3>(vec2f(0.0), vec2f(0.0), vec2f(0.0)), vec3f(1.0, 0.0, 0.0));
  // The finest tile is filtered away long before its repetition could show.
  if (cascade == ocean_cascades - 1) { return o; }
  // Cells are a little smaller than the tile and about six of its longest waves wide.
  let p = xz * length(ocean_tiles[cascade].xy) * 1.31;
  let q = vec2f(p.x - 0.57735027 * p.y, 1.15470054 * p.y);
  let base = vec2i(floor(q)) + cascade * vec2i(5209, 8087);
  let f = fract(q);
  let third = 1.0 - f.x - f.y;
  let upper = third < 0.0;
  let w = max(select(vec3f(third, f.y, f.x), vec3f(-third, 1.0 - f.y, 1.0 - f.x), upper) - 0.22, vec3f(0.0));
  if (w.x > 0.0) { o.offset[0] = ocean_hash(base + select(vec2i(0, 0), vec2i(1, 1), upper)); }
  if (w.y > 0.0) { o.offset[1] = ocean_hash(base + select(vec2i(0, 1), vec2i(1, 0), upper)); }
  if (w.z > 0.0) { o.offset[2] = ocean_hash(base + select(vec2i(1, 0), vec2i(0, 1), upper)); }
  o.weight = w / length(w);
  return o;
}

// ---------------------------------------------------------------------------
// Vertex stage and probes
// ---------------------------------------------------------------------------

/**
 * Offset of a surface point: xyz in metres, w = fold.
 * spacing: distance between neighbouring vertices in metres (0 for point probes).
 * Waves the mesh cannot carry are filtered out instead of aliasing.
 */
fn ocean_displace(map: texture_2d_array<f32>, smp: sampler, xz: vec2f, spacing: f32, attenuation: vec4f) -> vec4f {
  var sum = vec4f(0.0, 0.0, 0.0, 1.0);
  for (var c = 0; c < ocean_cascades; c++) {
    let level = log2(max(1.6 * spacing / ocean_tiles[c].z, 1.0));
    if (level > 7.5 || attenuation[c] <= 0.001) { continue; }
    let uv = ocean_tile(c) * xz;
    let o = ocean_blend(xz, c);
    for (var j = 0; j < 3; j++) {
      if (o.weight[j] <= 0.0) { continue; }
      let d = textureSampleLevel(map, smp, uv + o.offset[j], c, level);
      sum += attenuation[c] * o.weight[j] * vec4f(d.xyz, d.w - 1.0);
    }
  }
  return sum;
}

/**
 * Mean slope at a point for compute passes such as caustics, which have no derivatives.
 * Takes the slope array, waves shorter than about two spacings are filtered out.
 */
fn ocean_slope_at(map: texture_2d_array<f32>, smp: sampler, xz: vec2f, spacing: f32, attenuation: vec4f) -> vec2f {
  var sum = vec2f(0.0);
  for (var c = 0; c < ocean_cascades; c++) {
    let level = log2(max(spacing / ocean_tiles[c].z, 1.0));
    if (level > 7.5 || attenuation[c] <= 0.001) { continue; }
    let uv = ocean_tile(c) * xz;
    let o = ocean_blend(xz, c);
    for (var j = 0; j < 3; j++) {
      if (o.weight[j] <= 0.0) { continue; }
      sum += attenuation[c] * o.weight[j] * textureSampleLevel(map, smp, uv + o.offset[j], c, level).xy;
    }
  }
  return sum;
}

/** Height of the water above a fixed world position. Undoes the horizontal displacement. */
fn ocean_elevation(map: texture_2d_array<f32>, smp: sampler, xz: vec2f, attenuation: vec4f) -> f32 {
  var p = xz;
  for (var i = 0; i < 3; i++) { p = xz - ocean_displace(map, smp, p, 0.0, attenuation).xz; }
  return ocean_displace(map, smp, p, 0.0, attenuation).y;
}

// ---------------------------------------------------------------------------
// Fragment stage: slopes
// ---------------------------------------------------------------------------

/**
 * Cubic B-spline in four bilinear reads, for tiles seen closer than their own texels.
 * Plain bilinear slopes turn glints into little rectangles there. What the spline smooths
 * away reappears in the variance, because the squares go through the same filter.
 */
fn ocean_magnified(map: texture_2d_array<f32>, smp: sampler, uv: vec2f, layer: i32) -> vec4f {
  let size = vec2f(textureDimensions(map));
  let p = uv * size - 0.5;
  let i = floor(p);
  let f = p - i;
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
  let w3 = f3 / 6.0;
  let near = (5.0 - 3.0 * f - 3.0 * f2 + 2.0 * f3) / 6.0; // w0 + w1
  let a = (i + 0.5 - w0 / near) / size;
  let b = (i + 1.5 + w3 / (1.0 - near)) / size;
  return mix(
    mix(textureSampleLevel(map, smp, b, layer, 0.0), textureSampleLevel(map, smp, vec2f(a.x, b.y), layer, 0.0), near.x),
    mix(textureSampleLevel(map, smp, vec2f(b.x, a.y), layer, 0.0), textureSampleLevel(map, smp, a, layer, 0.0), near.x), near.y);
}

/**
 * Filtered slopes over a pixel.
 * dx, dy: change of xz per pixel, i.e. dpdx(xz), dpdy(xz).
 * tail: WindWaves.tail, slope variance along and across the wind of ripples smaller than
 *       the finest tile, then the wind direction.
 */
fn ocean_slope(map: texture_2d_array<f32>, smp: sampler, xz: vec2f, dx: vec2f, dy: vec2f, attenuation: vec4f, tail: vec4f) -> ocean_Surface {
  var s = ocean_Surface(vec2f(0.0), vec3f(0.0), 1.0, 0.0, 0.0);
  let footprint = max(length(dx), length(dy));
  // Short waves ride on the long ones: squeezed and steepened on crests, stretched in troughs.
  var squeeze = 1.0;
  for (var c = 0; c < ocean_cascades; c++) {
    if (attenuation[c] <= 0.001) { continue; }
    let tile = ocean_tile(c);
    let uv = tile * xz;
    let gx = tile * dx;
    let gy = tile * dy;
    let o = ocean_blend(xz, c);
    let closeness = 1.0 - smoothstep(0.6, 1.1, footprint / ocean_tiles[c].z);
    var slope = vec2f(0.0);
    var variance = vec3f(0.0);
    var extra = vec3f(0.0);
    for (var j = 0; j < 3; j++) {
      let w = o.weight[j];
      if (w <= 0.0) { continue; }
      let at = uv + o.offset[j];
      var m: vec4f;
      var e: vec4f;
      if (closeness < 1.0) {
        m = textureSampleGrad(map, smp, at, c, gx, gy);
        e = textureSampleGrad(map, smp, at, c + ocean_cascades, gx, gy);
      }
      if (closeness > 0.0) {
        m = mix(m, ocean_magnified(map, smp, at, c), closeness);
        e = mix(e, ocean_magnified(map, smp, at, c + ocean_cascades), closeness);
      }
      slope += w * m.xy;
      variance += w * w * vec3f(max(m.zw - m.xy * m.xy, vec2f(0.0)), e.x - m.x * m.y);
      extra += vec3f(w * (e.y - 1.0), w * w * e.z, w * e.w);
    }
    let gain = attenuation[c] * squeeze;
    s.slope += gain * slope;
    s.variance += gain * gain * variance;
    s.fold += attenuation[c] * extra.x;
    // Whitecaps grow with the third power of the wind, so gusts and lee show in them first.
    s.whitecap += attenuation[c] * attenuation[c] * attenuation[c] * extra.y;
    s.height += attenuation[c] * extra.z;
    squeeze = clamp(1.0 + 1.5 * (1.0 - s.fold), 0.5, 2.0);
  }
  let ripples = attenuation[ocean_cascades - 1] * squeeze;
  let d = tail.zw;
  s.variance += ripples * ripples * vec3f(
    tail.x * d.x * d.x + tail.y * d.y * d.y,
    tail.x * d.y * d.y + tail.y * d.x * d.x,
    (tail.x - tail.y) * d.x * d.y);
  s.whitecap = min(s.whitecap, 1.0);
  return s;
}

fn ocean_normal(slope: vec2f) -> vec3f { return normalize(vec3f(-slope.x, 1.0, -slope.y)); }

// ---------------------------------------------------------------------------
// How much of each cascade survives
// ---------------------------------------------------------------------------

/**
 * Amplitude factor per cascade.
 * depth: water depth in metres; waves longer than the water is deep lose their energy
 *        first, after the finite depth limit of Kitaigorodskii.
 * foam: foam cover 0..1, a blanket that smothers ripples.
 * shelter: 1 = open to the wind, 0 = full lee. Ripples vanish, longer chop runs on.
 */
fn ocean_attenuation(depth: f32, foam: f32, shelter: f32) -> vec4f {
  let k = vec4f(ocean_tiles[0].w, ocean_tiles[1].w, ocean_tiles[2].w, ocean_tiles[3].w);
  let kd = min(k * max(depth, 0.0), vec4f(20.0));
  let w = sqrt(kd * tanh(kd));
  let energy = select(1.0 - 0.5 * (2.0 - w) * (2.0 - w), 0.5 * w * w, w < vec4f(1.0));
  let grown = select(sqrt(energy), vec4f(1.0), w >= vec4f(2.0));
  let blanket = exp(-clamp(foam, 0.0, 1.0) * sqrt(k / 27.0));
  let lee = min(0.75 * pow(k, vec4f(-0.39)), vec4f(1.0));
  // Swash sheets are gone again before the wind can ruffle them: glassy below a hand's depth.
  let settled = 1.0 - exp(-max(depth, 0.0) / 0.08);
  return settled * grown * blanket * mix(lee, vec4f(1.0), clamp(shelter, 0.0, 1.0));
}

fn ocean_noise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = p - i;
  let u = f * f * (3.0 - 2.0 * f);
  let c = vec2i(i);
  let a = mix(ocean_hash(c).x, ocean_hash(c + vec2i(1, 0)).x, u.x);
  let b = mix(ocean_hash(c + vec2i(0, 1)).x, ocean_hash(c + vec2i(1, 1)).x, u.x);
  return 2.0 * mix(a, b, u.y) - 1.0;
}

/**
 * Wind is never even: gusts roughen patches of the sea that drift downwind. Returns an
 * amplitude factor around 1 to multiply with the attenuation.
 * wind: unit vector, WindWaves.tail.zw. travel: metres the pattern has moved, WindWaves.travel.
 * footprint: pixel footprint in metres; patches smaller than that fade out.
 */
fn ocean_gusts(xz: vec2f, wind: vec2f, travel: f32, footprint: f32, strength: f32) -> f32 {
  let p = vec2f(dot(xz, wind) - travel, dot(xz, vec2f(-wind.y, wind.x)));
  let fade = 1.0 / (1.0 + footprint * vec3f(1.0 / 90.0, 1.0 / 32.0, 1.0 / 10.0) * footprint * vec3f(1.0 / 90.0, 1.0 / 32.0, 1.0 / 10.0));
  // Streaky along the wind, frayed by a finer layer that moves a little faster.
  let large = ocean_noise(p * vec2f(0.0071, 0.0163) + 11.3);
  var middle = 0.0;
  if (fade.y > 0.015) { middle = ocean_noise((p - vec2f(0.35 * travel, 0.0)) * vec2f(0.021, 0.047) + 47.9); }
  var small = 0.0;
  if (fade.z > 0.015) { small = ocean_noise((p - vec2f(0.5 * travel, 0.0)) * vec2f(0.071, 0.13) + 3.1); }
  return max(1.0 + strength * dot(vec3f(large, middle, small) * vec3f(0.55, 0.4, 0.22), fade), 0.1);
}

// ---------------------------------------------------------------------------
// Light: reflection of the sky and the sun by a rough sea
// ---------------------------------------------------------------------------

/** Unpolarised Fresnel reflectance from air to water. */
fn ocean_fresnel(cosine: f32) -> f32 {
  let c = clamp(cosine, 0.0, 1.0);
  let g = sqrt(0.7769 + c * c); // n^2 - 1 for n = 1.333
  let a = (g - c) / (g + c);
  let b = (c * (g + c) - 1.0) / (c * (g - c) + 1.0);
  return 0.5 * a * a * (1.0 + b * b);
}

/**
 * Facets seen from `view` are not the average facets: the closer to the horizon, the more
 * only the sides turned towards the eye remain visible. For normally distributed slopes
 * this has a closed form.
 * Returns x: visible area per unit of sea surface, y: mean extra tilt towards the eye,
 * z: spread of the tilt among visible facets, w: standard deviation of all facets.
 */
fn ocean_visible(view: vec3f, slope: vec2f, variance: vec3f) -> vec4f {
  let across = max(length(view.xz), 1e-4);
  let h = view.xz / across;
  let sigma = sqrt(max(h.x * h.x * variance.x + h.y * h.y * variance.y + 2.0 * h.x * h.y * variance.z, 1e-8));
  let facing = view.y - dot(view.xz, slope);
  let raw = facing / (across * sigma);
  let t = clamp(raw, -2.0, 12.0);
  let density = 0.39894228 * exp(-0.5 * t * t);
  // Normal distribution function, logistic fit, good to 1e-4 where it matters here.
  let below = 1.0 / (1.0 + exp(-t * (1.5976 + 0.070566 * t * t)));
  let area = t * below + density;
  let mean = below / area;
  let spread = sqrt(max((t * below + 2.0 * density) / area - mean * mean, 0.0));
  // Beyond the fit only just visible facets are left: keep them facing the eye.
  return vec4f(max(across * sigma * area, facing), sigma * (mean + max(t - raw, 0.0) * step(raw, -2.0)), sigma * spread, sigma);
}

/**
 * Sky light reflected by one pixel of sea, as two directions with weights:
 *   radiance = a.w * sky(a.xyz) + b.w * sky(b.xyz) + transmitted * (light from below)
 * The two directions reproduce mean and spread of the visible facets, so the horizon
 * mirrors the sky well above itself and neither turns into a mirror line nor flickers.
 * The sky must not contain the sun disc, ocean_glitter adds that.
 */
struct ocean_Reflection {
  a: vec4f,
  b: vec4f,
  transmitted: f32,
  /** Mean normal of the visible facets, for refraction. */
  normal: vec3f,
}

fn ocean_mirror(view: vec3f, slope: vec2f) -> vec4f {
  let n = ocean_normal(slope);
  var r = reflect(-view, n);
  var f = ocean_fresnel(dot(view, n));
  // Below the horizon the ray meets the next wave, which sends most of it up again.
  f *= mix(1.0, 0.62, smoothstep(0.0, 0.12, -r.y));
  r.y = sqrt(r.y * r.y + 0.0009);
  return vec4f(normalize(r), f);
}

fn ocean_reflection(view: vec3f, slope: vec2f, variance: vec3f) -> ocean_Reflection {
  let v = normalize(vec3f(view.x, max(view.y, 1e-4), view.z));
  let seen = ocean_visible(v, slope, variance);
  let h = v.xz / max(length(v.xz), 1e-4);
  // Moving towards the eye by d shifts the slope by -(V h) d / sigma^2.
  let shift = -vec2f(variance.x * h.x + variance.z * h.y, variance.z * h.x + variance.y * h.y) / (seen.w * seen.w);
  let centre = slope + shift * seen.y;
  let a = ocean_mirror(v, centre + shift * seen.z);
  let b = ocean_mirror(v, centre - shift * seen.z);
  var out: ocean_Reflection;
  out.a = vec4f(a.xyz, 0.5 * a.w);
  out.b = vec4f(b.xyz, 0.5 * b.w);
  out.transmitted = 1.0 - out.a.w - out.b.w;
  out.normal = ocean_normal(centre);
  return out;
}

/**
 * Sun light reflected towards the eye. Multiply with the sun's illuminance measured
 * perpendicular to its rays to get radiance. `sun` points to the sun.
 * Gaussian facets (Cox and Munk) with masking, so the path stays finite at the horizon;
 * the disc of the sun and the filtered waves widen the lobe, so nothing flickers.
 */
fn ocean_glitter(view: vec3f, sun: vec3f, slope: vec2f, variance: vec3f) -> f32 {
  // The solar disc, 0.27 degrees radius.
  return ocean_glitterOf(view, sun, slope, variance, 5.4e-6);
}

// The same for a light of any size: `disc` is a quarter of its angular radius squared (radians), seen in slope space.
fn ocean_glitterOf(view: vec3f, sun: vec3f, slope: vec2f, variance: vec3f, size: f32) -> f32 {
  let v = normalize(vec3f(view.x, max(view.y, 1e-4), view.z));
  let h = v + sun;
  if (h.y < 0.004 || sun.y < -0.02) { return 0.0; }
  let wanted = -h.xz / h.y;
  let d = wanted - slope;
  let disc = size / (h.y * h.y) + 1e-5;
  let xx = variance.x + disc;
  let zz = variance.y + disc;
  let xz = variance.z;
  let det = max(xx * zz - xz * xz, 1e-10);
  let q = (zz * d.x * d.x - 2.0 * xz * d.x * d.y + xx * d.y * d.y) / det;
  let density = exp(-0.5 * q) / (2.0 * ocean_PI * sqrt(det));
  let hl = length(h);
  let up = h.y / hl;
  let padded = vec3f(xx, zz, xz);
  let seen = ocean_visible(v, slope, padded).x;
  let s = normalize(vec3f(sun.x, max(sun.y, 1e-3), sun.z));
  let lit = clamp((s.y - dot(s.xz, slope)) / ocean_visible(s, slope, padded).x, 0.0, 1.0);
  let horizon = smoothstep(-0.02, 0.01, sun.y);
  return horizon * ocean_fresnel(dot(v, h) / hl) * density * lit / (4.0 * up * up * up * up * max(seen, 0.01));
}
