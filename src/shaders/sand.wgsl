// The look of beach sand, from single grains to a whole shore.
//
// Plain functions only: no bindings, no implicit derivatives. Every function
// works in compute, in raw pipelines and inside three.js materials.
//
// Units: metres, Y up, scene linear colour. "Slope" is always (dh/dx, dh/dz),
// the matching normal is normalize(vec3f(-slope.x, 1.0, -slope.y)).
// The maps come from SandMaps.ts; the sampler must repeat and filter linearly
// across mips (anisotropy 8 recommended).

const sand_PI = 3.14159265;
const sand_TAU = 6.28318531;

// World size of one repeat of each map.
const sand_GRAIN_TILE = 0.5;
const sand_DETAIL_TILE = 2.6;
// Encoding of the grain and detail maps.
const sand_GRAIN_HEIGHT = 0.0024;
const sand_GRAIN_SLOPE = 1.6;
const sand_DETAIL_HEIGHT = 0.006;
const sand_DETAIL_SLOPE = 0.5;
// The ripple map holds an envelope that covers this many wavelengths.
const sand_RIPPLE_WAVES = 48.0;
const sand_RIPPLE_STEP = 0.08726646; // 5 degrees between neighbouring domains
// Ripple wavelength, m. Targets: wind ripples 5 to 9 cm, sea
// bed ripples 28 +- 4 cm with long straight crests.
const sand_WIND_WAVELENGTH = 0.080;
const sand_WAVE_WAVELENGTH = 0.28;
// Crest to trough at full amplitude, m, and how far the crests lean downwind
// (0 = symmetric, 1 = overturning). Height over wavelength sets the contrast,
// which was matched to the targets: lee lines of wind ripples, 1.5 to 1.8
// between the flanks of bed ripples.
const sand_WIND_HEIGHT = 0.0023;
const sand_WAVE_HEIGHT = 0.019;
const sand_WIND_LEAN = 0.74;
const sand_WAVE_LEAN = 0.55;
// Speed at which the pattern of the film changes, m/s. Slow enough to hide in the
// retreat of the rims, fast enough to look new after one wave.
const sand_FILM_CREEP = 0.02;

// Mean reflectance of the dry beach.
const sand_DRY = vec3f(0.470, 0.367, 0.260);
// Mean reflectance of sand_grains(), used to normalise the maps.
const sand_PALETTE_MEAN = vec3f(0.402, 0.3175, 0.225);

// ---------------------------------------------------------------------------
// Random numbers (integer, identical on every GPU)

fn sand_random3(cell: vec2i, seed: u32) -> vec3f {
  var q = vec3u(bitcast<vec2u>(cell), seed) * 1664525u + 1013904223u;
  q.x += q.y * q.z; q.y += q.z * q.x; q.z += q.x * q.y;
  q ^= q >> vec3u(16u);
  q.x += q.y * q.z; q.y += q.z * q.x; q.z += q.x * q.y;
  return vec3f(q >> vec3u(8u)) * 5.9604645e-8;
}

// ---------------------------------------------------------------------------
// Single grains. The grain map is baked from sand_grains(), and the same
// function takes over when the camera is closer than the map resolves.

struct sand_Grains {
  height: f32,   // m
  slope: vec2f,
  albedo: vec3f, // reflectance of the mineral
  id: f32,       // random value of the grain, 0..1
  dome: f32,     // 1 on top of the grain, 0 at its rim
}

// Reflectance of common beach minerals. `dark` is the share of rock fragments
// and heavy minerals: small in the fine sand, large among the coarse grains,
// which show up as dark specks from standing height.
fn sand_mineral(u: f32, v: f32, dark: f32) -> vec3f {
  var c: vec3f;
  if (u < dark) {
    c = mix(vec3f(0.245, 0.165, 0.105), vec3f(0.185, 0.180, 0.170), fract(v * 13.0)); // rock fragments
    if (u < dark * 0.34) { c = vec3f(0.060, 0.048, 0.040); }                          // magnetite, hornblende
  } else {
    let w = (u - dark) / (1.0 - dark);
    c = vec3f(0.600, 0.525, 0.415);                     // milky quartz
    if (w > 0.35) { c = vec3f(0.500, 0.375, 0.240); }   // feldspar
    if (w > 0.78) { c = vec3f(0.455, 0.270, 0.125); }   // iron stained quartz
    if (w > 0.95) { c = vec3f(0.760, 0.700, 0.600); }   // shell
    if (w > 0.991) { c = vec3f(0.300, 0.105, 0.075); }  // garnet
  }
  return c * (0.80 + 0.40 * v);
}

// One layer of jittered ellipsoids with slightly angular outlines.
//   cells         grid cells along one tile
//   block         cells to visit per axis: 2 for radii up to 0.42, 3 up to 0.8
//   radius, sink  smallest and largest value in units of the cell size
fn sand_grainLayer(p: vec2f, tile: f32, cells: i32, block: i32, seed: u32, fill: f32, radius: vec2f, sink: vec2f, dark: f32, g: ptr<function, sand_Grains>) {
  let size = tile / f32(cells);
  let q = p / size;
  let base = vec2i(floor(q - 0.5 * f32(block - 1)));
  let far = radius.y * radius.y * 1.42;
  for (var k = 0; k < block * block; k++) {
    let cell = base + vec2i(k % block, k / block);
    // The half keeps the division away from whole numbers, where rounding would
    // pick the wrong side and cut the grains along the border of the tile.
    let wrapped = cell - cells * vec2i(floor((vec2f(cell) + 0.5) / f32(cells)));
    let a = sand_random3(wrapped, seed);
    let d = q - (vec2f(cell) + 0.08 + 0.84 * a.xy);
    if (a.z > fill * 1.75 || dot(d, d) > far) { continue; }
    let b = sand_random3(wrapped, seed + 101u);
    let r = mix(radius.x, radius.y, b.y * b.y);
    if (dot(d, d) > r * r * 1.42) { continue; }
    // Sparse layers gather in clusters.
    if (fill < 0.6 && a.z > fill * (0.25 + 1.5 * sand_random3(wrapped / 7, seed + 303u).x)) { continue; }
    let axis = vec2f(cos(b.x * sand_TAU), sin(b.x * sand_TAU));
    let stretch = vec2f(1.0, mix(0.62, 0.98, fract(a.z * 37.0)));
    let l = vec2f(dot(d, axis), dot(d, vec2f(-axis.y, axis.x))) / (r * stretch);
    let n = length(l);
    let c = l.x / max(n, 1e-4);
    let c2 = c * c;
    // Third and fifth harmonics turn the ellipse into a worn polygon.
    let lobes = 1.0 + 0.10 * c * (4.0 * c2 - 3.0) + 0.06 * c * (16.0 * c2 * c2 - 20.0 * c2 + 5.0);
    let e = n * n * lobes * lobes;
    if (e >= 0.995) { continue; }
    let dome = sqrt(1.0 - e);
    let rz = 0.72 * r * size;
    let h = rz * dome + mix(sink.x, sink.y, b.z) * size;
    if (h <= (*g).height) { continue; }
    let s = -l / stretch * (rz / (r * size)) / max(dome, 0.18);
    let id = sand_random3(wrapped, seed + 202u);
    (*g).height = h;
    (*g).slope = axis * s.x + vec2f(-axis.y, axis.x) * s.y;
    (*g).albedo = sand_mineral(id.x, id.y, dark);
    (*g).id = id.z;
    (*g).dome = dome;
  }
}

// The fine sand: grains of 0.2 to 1.1 mm without gaps.
fn sand_grains(p: vec2f) -> sand_Grains {
  var g = sand_Grains(-0.00022, vec2f(0.0), vec3f(0.10, 0.07, 0.045), 0.5, 0.0);
  sand_grainLayer(p, sand_GRAIN_TILE, 1180, 3, 11u, 1.0, vec2f(0.50, 0.74), vec2f(-0.55, -0.05), 0.15, &g);
  sand_grainLayer(p, sand_GRAIN_TILE, 460, 2, 23u, 0.66, vec2f(0.26, 0.42), vec2f(-0.18, 0.02), 0.15, &g);
  sand_grainLayer(p, sand_GRAIN_TILE, 190, 2, 37u, 0.20, vec2f(0.20, 0.40), vec2f(-0.14, -0.04), 0.35, &g);
  return g;
}

// Scattered grains of 1 to 5 mm. They lie on the fine sand: height 0 and
// dome 0 mean that there is none.
fn sand_coarseGrains(p: vec2f) -> sand_Grains {
  var g = sand_Grains(0.0, vec2f(0.0), sand_PALETTE_MEAN, 0.5, 0.0);
  sand_grainLayer(p, sand_DETAIL_TILE, 616, 2, 53u, 0.44, vec2f(0.13, 0.32), vec2f(-0.10, 0.02), 0.50, &g);
  sand_grainLayer(p, sand_DETAIL_TILE, 294, 2, 59u, 0.46, vec2f(0.10, 0.23), vec2f(-0.06, 0.0), 0.78, &g);
  sand_grainLayer(p, sand_DETAIL_TILE, 126, 2, 67u, 0.16, vec2f(0.05, 0.13), vec2f(-0.04, 0.0), 0.60, &g);
  return g;
}

// Frosted, slightly pitted skin of a grain: (slope, tone). Only worth its cost
// when a pixel is smaller than a twentieth of a millimetre.
fn sand_frost(p: vec2f, pixel: f32) -> vec3f {
  var v = vec3f(0.0);
  var f = 14000.0;
  for (var i = 0; i < 3; i++) {
    let keep = smoothstep(0.6, 0.2, pixel * f);
    if (keep > 0.0) {
      let q = p * f + vec2f(7.7, 3.1) * f32(i);
      let c = floor(q);
      let t = q - c;
      let u = t * t * (3.0 - 2.0 * t);
      let du = 6.0 * t * (1.0 - t);
      let k = vec2i(c);
      let a = sand_random3(k, 1401u).x;
      let b = sand_random3(k + vec2i(1, 0), 1401u).x;
      let d = sand_random3(k + vec2i(0, 1), 1401u).x;
      let e = sand_random3(k + vec2i(1, 1), 1401u).x;
      let m = a - b - d + e;
      v += keep * vec3f(du * (vec2f(b - a, d - a) + m * u.yx), a + (b - a) * u.x + (d - a) * u.y + m * u.x * u.y - 0.5);
    }
    f *= 2.7;
  }
  return v;
}

// ---------------------------------------------------------------------------
// Smooth reconstruction of simulation grids

// Cubic B-spline of a single channel texture from four gathers.
// Returns (value, d/dx, d/dz) with x and z in metres; the texture covers
// `domain` metres centred on the origin. Continuous normals, no cell facets.
fn sand_heightSmooth(heightTex: texture_2d<f32>, samp: sampler, xz: vec2f, domain: f32) -> vec3f {
  let size = vec2f(textureDimensions(heightTex));
  let p = (xz / domain + 0.5) * size - 0.5;
  let i = floor(p);
  let f = p - i;
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
  let w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  let w2 = (1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3) / 6.0;
  let w3 = f3 / 6.0;
  let d0 = -0.5 * (1.0 - 2.0 * f + f2);
  let d1 = 0.5 * (3.0 * f2 - 4.0 * f);
  let d2 = 0.5 * (1.0 + 2.0 * f - 3.0 * f2);
  let d3 = 0.5 * f2;
  // Gather order is (0,1) (1,1) (1,0) (0,0).
  let a = textureGather(0, heightTex, samp, i / size);
  let b = textureGather(0, heightTex, samp, (i + vec2f(2.0, 0.0)) / size);
  let c = textureGather(0, heightTex, samp, (i + vec2f(0.0, 2.0)) / size);
  let d = textureGather(0, heightTex, samp, (i + vec2f(2.0, 2.0)) / size);
  let wx = vec4f(w0.x, w1.x, w2.x, w3.x);
  let dx = vec4f(d0.x, d1.x, d2.x, d3.x);
  let wy = vec4f(w0.y, w1.y, w2.y, w3.y);
  let dy = vec4f(d0.y, d1.y, d2.y, d3.y);
  let r0 = vec4f(a.w, a.z, b.w, b.z);
  let r1 = vec4f(a.x, a.y, b.x, b.y);
  let r2 = vec4f(c.w, c.z, d.w, d.z);
  let r3 = vec4f(c.x, c.y, d.x, d.y);
  let rows = vec4f(dot(r0, wx), dot(r1, wx), dot(r2, wx), dot(r3, wx));
  let grad = vec4f(dot(r0, dx), dot(r1, dx), dot(r2, dx), dot(r3, dx));
  return vec3f(dot(rows, wy), dot(grad, wy) * size.x / domain, dot(rows, dy) * size.y / domain);
}

// The same filter for a four channel texture, from four bilinear taps.
fn sand_stateSmooth(stateTex: texture_2d<f32>, samp: sampler, xz: vec2f, domain: f32) -> vec4f {
  let size = vec2f(textureDimensions(stateTex));
  let p = (xz / domain + 0.5) * size - 0.5;
  let i = floor(p);
  let f = p - i;
  let f2 = f * f;
  let f3 = f2 * f;
  let w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  let w3 = f3 / 6.0;
  let g0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0 + w1;
  let g1 = 1.0 - g0;
  let a = (i - 0.5 + w1 / g0) / size;
  let b = (i + 1.5 + w3 / g1) / size;
  return g0.y * (g0.x * textureSampleLevel(stateTex, samp, a, 0.0) + g1.x * textureSampleLevel(stateTex, samp, vec2f(b.x, a.y), 0.0))
       + g1.y * (g0.x * textureSampleLevel(stateTex, samp, vec2f(a.x, b.y), 0.0) + g1.x * textureSampleLevel(stateTex, samp, b, 0.0));
}

// ---------------------------------------------------------------------------
// Ripples

struct sand_Phasor {
  phase: f32,    // ripple phase, 0 on the crests
  envelope: f32, // 0 bare .. 1 fully developed
  k: vec2f,      // local wave vector, rad per metre
}

struct sand_Ripple {
  height: f32,  // m, zero mean
  slope: vec2f,
  sunlit: f32,  // self shadowing, 1 = sun reaches the point
  crest: f32,   // 0 trough, 1 crest, 0.5 where there are no ripples
  lost: f32,    // slope variance that is too small for the pixel
}

// One domain of parallel crests travelling along angle index * sand_RIPPLE_STEP.
fn sand_rippleDomain(map: texture_2d<f32>, samp: sampler, xz: vec2f, index: f32, wavelength: f32, flavour: f32, weight: f32, envelope: ptr<function, f32>, wave: ptr<function, vec2f>, gx: ptr<function, vec2f>, gz: ptr<function, vec2f>) {
  let id = i32(index + 512.0);
  let r = sand_random3(vec2i(id, i32(flavour)), 71u);
  let angle = index * sand_RIPPLE_STEP;
  let e = vec2f(cos(angle), sin(angle));
  let t = vec2f(-e.y, e.x);
  let lambda = wavelength * (0.96 + 0.08 * r.z);
  let scale = 1.0 / (sand_RIPPLE_WAVES * lambda);
  let uv = vec2f(dot(xz, e), dot(xz, t)) * scale + r.xy;
  let texel = 1.0 / f32(textureDimensions(map).x);
  let s0 = textureSampleLevel(map, samp, uv, 0.0);
  let s1 = textureSampleLevel(map, samp, uv + vec2f(texel, 0.0), 0.0);
  let s2 = textureSampleLevel(map, samp, uv + vec2f(0.0, texel), 0.0);
  let a = mix(s0.xy, s0.zw, flavour);
  let au = (mix(s1.xy, s1.zw, flavour) - a) / texel * scale;
  let av = (mix(s2.xy, s2.zw, flavour) - a) / texel * scale;
  let k = sand_TAU / lambda;
  let phase = k * dot(xz, e);
  let c = vec2f(cos(phase), sin(phase));
  // d/ds of (A exp(i phase)) = (A' + i k A) exp(i phase)
  let de = au + vec2f(-a.y, a.x) * k;
  let pe = vec2f(de.x * c.x - de.y * c.y, de.x * c.y + de.y * c.x);
  let pt = vec2f(av.x * c.x - av.y * c.y, av.x * c.y + av.y * c.x);
  *envelope += weight * length(a);
  *wave += weight * vec2f(a.x * c.x - a.y * c.y, a.x * c.y + a.y * c.x);
  *gx += weight * (pe * e.x + pt * t.x);
  *gz += weight * (pe * e.y + pt * t.y);
}

// Ripple phase around xz. `dir` is the direction of transport (wind) or of wave
// travel; it may change slowly over the beach. Directions are served by domains
// 5 degrees apart whose phasors are blended, which leaves the dislocations and
// forks that real ripple fields show where they turn.
fn sand_ripplePhasor(map: texture_2d<f32>, samp: sampler, xz: vec2f, dir: vec2f, wander: f32, wavelength: f32, flavour: f32) -> sand_Phasor {
  let s = (atan2(dir.y, dir.x) + wander) / sand_RIPPLE_STEP;
  let i = floor(s);
  let w = smoothstep(0.30, 0.70, s - i);
  var envelope = 0.0;
  var wave = vec2f(0.0);
  var gx = vec2f(0.0);
  var gz = vec2f(0.0);
  // Both directions at the seam of atan2 must meet the same domain.
  let turn = round(sand_TAU / sand_RIPPLE_STEP);
  if (w < 0.999) { sand_rippleDomain(map, samp, xz, i - turn * floor(i / turn), wavelength, flavour, 1.0 - w, &envelope, &wave, &gx, &gz); }
  if (w > 0.001) { sand_rippleDomain(map, samp, xz, i + 1.0 - turn * floor((i + 1.0) / turn), wavelength, flavour, w, &envelope, &wave, &gx, &gz); }
  let m = max(dot(wave, wave), 1e-4);
  // Where two domains meet out of step their sum vanishes: a dislocation. Only
  // its core is flat, the crests around it keep their height.
  let core = smoothstep(0.0, 0.45, sqrt(m) / max(envelope, 1e-3));
  // Between the lanes of wind ripples the map holds exactly zero: there is no phasor, and no ripple to
  // draw. atan2(0, 0) has no value of its own either; fast math (Metal) answers NaN, which turned every
  // such patch of dry sand black. The phase is not needed there, the amplitude is zero.
  let phase = atan2(wave.y, select(wave.x, 1.0, dot(wave, wave) < 1e-12));
  return sand_Phasor(phase, smoothstep(0.04, 0.90, envelope) * core, vec2f(wave.x * gx.y - wave.y * gx.x, wave.x * gz.y - wave.y * gz.x) / m);
}

// Profile: (height -0.5..0.5, d height / d phase). Phase grows downwind. Wind
// ripples have a long stoss and a steep lee side. Wave ripples near the shore are
// rounder and lean less; their short side draws the narrow dark lines on the bed.
// `sharp` fades the overtones first when the pixel gets coarse.
fn sand_rippleProfile(phase: f32, sharp: f32, flavour: f32) -> vec2f {
  let a = -mix(sand_WIND_LEAN, sand_WAVE_LEAN, flavour) * sharp;
  let q = phase + a * cos(phase);
  return vec2f(0.5 * cos(q), -0.5 * sin(q) * (1.0 - a * sin(phase)));
}

// Complete ripple relief.
//   strength  0..1, amplitude from the simulation times any patch mask
//   flavour   0 wind ripples (steep lee), 1 wave ripples (rounder, lean less)
//   dx, dy    change of xz per pixel
fn sand_ripples(map: texture_2d<f32>, samp: sampler, xz: vec2f, dx: vec2f, dy: vec2f, dir: vec2f, wander: f32, strength: f32, flavour: f32, sun: vec3f) -> sand_Ripple {
  var r = sand_Ripple(0.0, vec2f(0.0), 1.0, 0.5, 0.0);
  if (strength < 0.004) { return r; }
  let wavelength = mix(sand_WIND_WAVELENGTH, sand_WAVE_WAVELENGTH, flavour);
  let p = sand_ripplePhasor(map, samp, xz, dir, wander, wavelength, flavour);
  // Gaussian pixel filter of the carrier; harmonics vanish with higher powers.
  let kx = dot(p.k, dx);
  let ky = dot(p.k, dy);
  let keep = exp(-0.11 * (kx * kx + ky * ky));
  let full = strength * p.envelope * mix(sand_WIND_HEIGHT, sand_WAVE_HEIGHT, flavour);
  let amp = full * keep;
  let sharp = keep * keep * keep * smoothstep(0.1, 0.7, strength);
  let phase = p.phase;
  let h = sand_rippleProfile(phase, sharp, flavour);
  r.height = amp * h.x;
  r.slope = amp * h.y * p.k;
  r.crest = 0.5 + h.x * keep * strength * p.envelope;
  let k2 = dot(p.k, p.k);
  r.lost = 0.16 * full * full * (1.0 - keep * keep) * k2;
  // Walk along the profile towards the sun.
  let flat_ = max(length(sun.xz), 1e-4);
  let climb = max(sun.y, 0.0) / flat_;
  let rate = dot(p.k, sun.xz) / flat_; // phase per metre
  let toward = sign(rate);
  let perPhase = 1.0 / max(abs(rate), 1e-3);
  var horizon = -1.0;
  for (var i = 0; i < 5; i++) {
    let f = (f32(i) + 1.0) / 5.0;
    let d = 2.9 * f * (0.35 + 0.65 * f);
    let q = sand_rippleProfile(phase + toward * d, sharp, flavour);
    horizon = max(horizon, amp * (q.x - h.x) / (d * perPhase));
  }
  r.sunlit = 1.0 - smoothstep(climb - 0.085, climb + 0.055, horizon);
  return r;
}

// Direction to the sun as seen from below the (flat) sea surface.
fn sand_refractedSun(sun: vec3f) -> vec3f {
  let h = sun.xz / 1.333;
  return vec3f(h.x, sqrt(max(1.0 - dot(h, h), 0.0)), h.y);
}

// What lies at height y (m): 0 is the beach with its wind ripples, above 0.5 the
// sea bed with wave ripples. The value climbs on to 1 in deeper water, where the
// sand is well sorted and hardly any coarse grains lie on it. It depends on the
// place only, never on the passing water, so nothing pops when a wave runs over.
fn sand_rippleFlavour(y: f32, seaLevel: f32) -> f32 {
  let depth = seaLevel + 0.06 - y;
  return select(0.0, 0.51 + 0.49 * smoothstep(0.0, 0.7, depth), depth > 0.0);
}

// ---------------------------------------------------------------------------
// Water film

struct sand_Film {
  coverage: f32,  // 0 drained, 1 mirror
  slope: vec2f,   // slope of the water skin, add to the macro slope
  depth: f32,     // m, below a millimetre or two
  edge: f32,      // 1 on the rim of a patch
  margin: f32,    // 1 on the soaked sand right outside of a patch
}

// The draining mirror. `gloss` is the film channel of the sand state; as it
// falls the skin tears into patches with crisp rims which shrink and vanish.
// `relief` is the detail height in metres: water stays longest in the lows.
fn sand_film(noiseMap: texture_2d<f32>, samp: sampler, xz: vec2f, dx: vec2f, dy: vec2f, gloss: f32, relief: f32) -> sand_Film {
  return sand_filmAt(noiseMap, samp, xz, dx, dy, gloss, relief, 0.0);
}

// The same with a pattern that changes slowly over `time` (s, simulated). Without
// it every wave leaves exactly the same patches behind in the same place.
fn sand_filmAt(noiseMap: texture_2d<f32>, samp: sampler, xz: vec2f, dx: vec2f, dy: vec2f, gloss: f32, relief: f32, time: f32) -> sand_Film {
  var f = sand_Film(0.0, vec2f(0.0), 0.0, 0.0, 0.0);
  if (gloss < 0.003) { return f; }
  let pixel = max(length(dx), length(dy));
  let e = max(pixel, 0.006);
  let c = sand_filmNoise(noiseMap, samp, xz, dx, dy, time);
  let cx = sand_filmNoise(noiseMap, samp, xz + vec2f(e, 0.0), dx, dy, time);
  let cz = sand_filmNoise(noiseMap, samp, xz + vec2f(0.0, e), dx, dy, time);
  let grad = vec2f(cx - c, cz - c) / e;
  let steep = max(length(grad), 0.25);
  let level = gloss * 1.10 - 0.05 - c - clamp(relief * 26.0, -0.30, 0.30);
  // Distance to the rim in metres, positive under water.
  let d = level / steep;
  let soft = 0.0012 + 0.55 * pixel;
  f.coverage = smoothstep(-soft, soft, d);
  let inside = max(d, 0.0);
  let depth = 0.0011 * smoothstep(0.0, 0.5, gloss) + 0.0005;
  let width = 0.0048;
  f.depth = depth * (1.0 - exp(-inside / width)) * f.coverage;
  // Coarse pixels see the rim and the flat skin together.
  let rim = exp(-inside / width);
  f.slope = -grad / steep * (depth / width) * rim * f.coverage * min(1.0, width / max(pixel, 1e-5));
  f.edge = rim * f.coverage;
  f.margin = exp(min(d, 0.0) / max(0.0075, 0.6 * pixel)) * min(1.0, 0.0075 / max(pixel, 1e-5)) * smoothstep(0.0, 0.1, gloss);
  return f;
}

// Tear-up threshold 0..1, evenly distributed so that coverage follows gloss.
// The sum of two turned samples never repeats; the last line is the exact
// cumulative distribution of that sum. Both samples creep against each other, so
// the patches change their shape but do not travel.
fn sand_filmNoise(noiseMap: texture_2d<f32>, samp: sampler, xz: vec2f, dx: vec2f, dy: vec2f, time: f32) -> f32 {
  let m = mat2x2f(0.8, 0.6, -0.6, 0.8) * (1.0 / 1.67);
  // After 2004 m of creep both samples have moved by whole tiles, so wrapping
  // there is seamless and keeps the precision for any time.
  let s = sand_FILM_CREEP * time;
  let creep = vec2f(0.6, 0.8) * (s - 2004.0 * floor(s / 2004.0));
  let a = textureSampleGrad(noiseMap, samp, (xz + creep) / 2.4, dx / 2.4, dy / 2.4).y;
  let b = textureSampleGrad(noiseMap, samp, m * (xz - creep) + 0.37, m * dx, m * dy).y;
  let t = 0.5 * (a + b);
  return select(1.0 - 2.0 * (1.0 - t) * (1.0 - t), 2.0 * t * t, t < 0.5);
}

// ---------------------------------------------------------------------------
// Trails of pebbles and shells in the backwash

// Relief around one stone lying in running water.
//   rel     position relative to the stone, m
//   flow    unit direction the water ran
//   length_ extent of the tail behind the stone, m
//   width   diameter of the stone across the flow, m
//   depth   height of the sand tail in the lee of the stone, m. A negative depth
//           turns the tail into a fading groove between two ridges. The horseshoe
//           moat is there in both cases.
// Targets: tails 4 to 6 stone diameters long (7 to 12 cm),
// 1.2 to 2.6 cm wide, 2 to 3 mm high (depth about 0.15 x width), all parallel to
// the backwash, about 5 per square metre.
// Returns (height, dh/dx, dh/dz). Zero outside of
// |across| < 2.2 width and -1.6 width < along < length_ + 1.5 width.
fn sand_trail(rel: vec2f, flow: vec2f, length_: f32, width: f32, depth: f32) -> vec3f {
  let side = vec2f(-flow.y, flow.x);
  let e = 0.02 * width;
  let p = vec2f(dot(rel, flow), dot(rel, side)) / width;
  let len = length_ / width;
  let h = sand_trailHeight(p, len, depth);
  let hx = sand_trailHeight(p + vec2f(e / width, 0.0), len, depth);
  let hy = sand_trailHeight(p + vec2f(0.0, e / width), len, depth);
  let g = vec2f(hx - h, hy - h) / e;
  return vec3f(h, flow * g.x + side * g.y);
}

// p.x downstream, p.y across, both in stone diameters.
fn sand_trailHeight(p: vec2f, len: f32, depth: f32) -> f32 {
  if (abs(p.y) > 2.4 || p.x < -1.8 || p.x > len + 1.8) { return 0.0; }
  let d = abs(depth);
  let y = abs(p.y);
  let behind = max(p.x, 0.0);
  let front = min(p.x, 0.0);
  let taper = clamp(1.0 - behind / len, 0.0, 1.0);
  // Horseshoe moat around the front that runs out along both flanks.
  let r = length(vec2f(front * 1.06, y));
  let spread = 0.24 + 0.06 * behind;
  let moat = exp(-pow((r - 0.68 - 0.05 * behind) / spread, 2.0)) * (0.45 * exp(-behind * 0.9) + 0.16 * taper);
  let levee = exp(-pow((r - 1.24 - 0.05 * behind) / 0.34, 2.0)) * 0.12 * taper * exp(-behind * 0.5);
  // Tail: as wide as the stone, steep sided at first, melting into the beach.
  let halfWidth = 0.20 + 0.36 * sqrt(taper);
  let start = smoothstep(-0.30, 0.30, p.x);
  let fade = taper * (0.45 + 0.55 * taper) * start;
  let ridge = exp(-pow(y / halfWidth, 2.3)) * fade;
  let banks = exp(-pow((y - halfWidth * 1.75) / (0.22 + 0.04 * behind), 2.0)) * fade;
  let tail = select(0.75 * banks - 0.90 * ridge, 1.15 * ridge, depth > 0.0);
  return d * (tail - moat + levee);
}

// ---------------------------------------------------------------------------
// Shell fragments of 3 to 12 mm, a few per square metre. Placed on an endless
// world grid, so they never repeat.

struct sand_Shell { cover: f32, height: f32, slope: vec2f, albedo: vec3f }

fn sand_shell(xz: vec2f, pixel: f32) -> sand_Shell {
  var s = sand_Shell(0.0, 0.0, vec2f(0.0), vec3f(0.0));
  if (pixel > 0.012) { return s; }
  const CELL = 0.21;
  let q = xz / CELL;
  let cell = vec2i(floor(q));
  let a = sand_random3(cell, 1501u);
  if (a.z > 0.46) { return s; }
  let b = sand_random3(cell, 1502u);
  let c = sand_random3(cell, 1503u);
  let d = (q - vec2f(cell) - 0.1 - 0.8 * a.xy) * CELL;
  let r = mix(0.0015, 0.0058, b.y * b.y);
  if (dot(d, d) > (r + 2.0 * pixel) * (r + 2.0 * pixel)) { return s; }
  let axis = vec2f(cos(b.x * sand_TAU), sin(b.x * sand_TAU));
  var l = vec2f(dot(d, axis), dot(d, vec2f(-axis.y, axis.x))) / (r * vec2f(1.0, mix(0.35, 0.85, b.z)));
  // Broken edge: one side is cut straight.
  let cut = l.x - mix(0.25, 0.9, c.x) + 0.25 * l.y * (c.y - 0.5);
  let n = length(l);
  let edge = max((n - 1.0) * r * 0.6, cut * r);
  s.cover = clamp(0.5 - edge / max(pixel, 1e-5), 0.0, 1.0) * min(1.0, r / pixel);
  let dome = sqrt(max(1.0 - n * n, 0.0));
  s.height = r * (0.10 + 0.28 * dome);
  let grooves = 0.10 * sin(atan2(l.y, l.x + 1.4) * 46.0) * smoothstep(0.0006, 0.0001, pixel);
  s.slope = (axis * -l.x + vec2f(-axis.y, axis.x) * (-l.y)) * 0.28 / max(dome, 0.45) + vec2f(-axis.y, axis.x) * grooves;
  let tint = mix(vec3f(0.74, 0.68, 0.58), mix(vec3f(0.62, 0.42, 0.33), vec3f(0.42, 0.42, 0.44), step(0.5, c.y)), smoothstep(0.55, 0.9, c.z));
  s.albedo = tint * (0.92 + 0.16 * sin(n * 9.0 + c.z * 20.0));
  return s;
}

// ---------------------------------------------------------------------------
// The surface

struct sand_Point {
  xz: vec2f,
  y: f32,           // height of the point, m: steep walls are textured from the side
  dx: vec2f,        // dpdx(xz), dpdy(xz)
  dy: vec2f,
  state: vec4f,     // moisture, film, ripple strength, packing (positive loose, negative packed). Moisture: below 0.1
                    // dry, 0.3 to 0.72 damp, 1 saturated (just drained)
  macroSlope: vec2f, // slope of the simulated surface, tilts the small shadows
  wind: vec2f,      // unit direction the wind blows to, the same everywhere
  waves: vec2f,     // unit direction the waves run to
  flavour: f32,     // sand_rippleFlavour(): 0 beach, above 0.5 sea bed
  submerged: f32,   // 1 below the water surface: no film, no gloss
  relief: f32,      // height of stamps such as trails, m: ridges drain first
  sun: vec3f,       // unit vector to the sun
  eye: vec3f,       // unit vector to the camera
}

struct sand_Surface {
  albedo: vec3f,    // diffuse reflectance
  height: f32,      // detail above the simulated surface, m (without relief)
  slope: vec2f,     // slope of that detail, add to the macro slope
  roughness: f32,   // perceptual, GGX alpha = roughness^2
  specular: f32,    // reflectance at normal incidence
  sigma: f32,       // diffuse roughness of sand_diffuse, 0..1
  cavity: f32,      // sky visibility of the detail, 0..1
  sunlit: f32,      // self shadowing of the detail, 0..1
  sparkle: f32,     // glints, multiply with the sun illuminance
  wet: f32,         // 0 dry, 0.4 damp, 1 saturated or under film/water
}

// Water in the pores lowers the contrast in refraction, so light travels further
// between two scattering events and more of it is absorbed: the albedo of one
// scattering event w becomes w^k. `path` is k: 1 dry, 1.8 damp, 3.5 saturated.
// Dark and blue channels lose most, so wet sand turns dark and orange (targets:
// damp 0.72 and saturated 0.50 of dry, red to blue up by 1.3
// and 2). Reflectance and single scattering albedo are related after Hapke.
fn sand_moistAlbedo(dry: vec3f, path: f32) -> vec3f {
  let g = (1.0 - dry) / (1.0 + dry);
  let w = pow(max(1.0 - g * g, vec3f(1e-6)), vec3f(path));
  let h = sqrt(1.0 - w);
  return (1.0 - h) / (1.0 + h);
}

// Saturated sand.
fn sand_wetAlbedo(dry: vec3f) -> vec3f {
  return sand_moistAlbedo(dry, 3.5);
}

// Glints: a few grains per cell act as tiny mirrors. Cells live in the world
// on power of two levels, so glints stay in place and cross-fade with distance.
fn sand_sparkle(xz: vec2f, pixel: f32, half_: vec3f) -> f32 {
  let level = log2(max(pixel * 1.6, 0.0007) / 0.0007);
  let lo = floor(level);
  var sum = 0.0;
  for (var i = 0; i < 2; i++) {
    let l = lo + f32(i);
    let size = 0.0007 * exp2(l);
    let q = xz / size;
    let c = floor(q);
    let r = sand_random3(vec2i(c), 900u + u32(l));
    let t = sand_random3(vec2i(c), 950u + u32(l));
    let d = length(q - c - 0.3 - 0.4 * t.xy);
    // Facet normals scatter widely; only those near the half vector light up.
    let n = normalize(vec3f((r.xy - 0.5) * 1.9, 1.0));
    let hit = smoothstep(0.9955, 0.9995, dot(n.xzy, half_));
    sum += hit * step(0.55, r.z) * smoothstep(0.42, 0.12, d) * mix(1.0 - (level - lo), level - lo, f32(i)) * exp2(-0.9 * l);
  }
  return sum;
}

// Steep walls: a tiling map seen from the side, along x (first column) and along z (second), so its
// grains are not drawn out down the wall as they are when it is projected from above.
// ydx, ydy: screen derivatives of the height.
fn sand_side(map: texture_2d<f32>, samp: sampler, xz: vec2f, y: f32, dx: vec2f, dy: vec2f, ydx: f32, ydy: f32, tile: f32, offset: vec2f) -> mat2x4f {
  let a = textureSampleGrad(map, samp, (vec2f(xz.y, y) + offset) / tile, vec2f(dx.y, ydx) / tile, vec2f(dy.y, ydy) / tile);
  let b = textureSampleGrad(map, samp, (vec2f(xz.x, y) + offset) / tile, vec2f(dx.x, ydx) / tile, vec2f(dy.x, ydy) / tile);
  return mat2x4f(a, b);
}

// Blends the two side views with weights w (sum 1) without washing out their contrast around 0.5.
fn sand_sideBlend(m: mat2x4f, w: vec2f) -> vec4f {
  return 0.5 + (m[0] * w.x + m[1] * w.y - 0.5) / sqrt(dot(w, w));
}

// Prints of a palm that patted the sand firm: shallow, overlapping, each a little turned. Returns the
// height (m, negative into the sand) and its slope. Cells of 8 cm, one print in each; the deepest wins,
// so prints overlap with a soft edge as on a patted castle.
fn sand_pats(xz: vec2f) -> vec3f {
  let cell = 0.08;
  let q = xz / cell;
  let c = floor(q);
  var best = vec3f(0.0);
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let id = c + vec2f(f32(i), f32(j));
      let r = sand_random3(vec2i(id), 1777u);
      let centre = (id + 0.2 + 0.6 * r.xy) * cell;
      let a = 6.2831853 * r.z;
      let along = vec2f(cos(a), sin(a));
      let d = xz - centre;
      // A palm 10 by 8 cm.
      let u = vec2f(dot(d, along) / 0.05, dot(d, vec2f(-along.y, along.x)) / 0.04);
      let k = dot(u, u);
      if (k >= 1.0) { continue; }
      let depth = 0.0007 * (0.6 + 0.4 * r.x);
      let e = 1.0 - k;
      let h = -depth * e * e;
      if (h < best.x) {
        // d(h)/d(xz) through u.
        let dk = 2.0 * (along * u.x / 0.05 + vec2f(-along.y, along.x) * u.y / 0.04);
        best = vec3f(h, 2.0 * depth * e * dk);
      }
    }
  }
  return best;
}

// Short march through a tiling height map towards the sun.
fn sand_tileShadow(map: texture_2d<f32>, samp: sampler, uv: vec2f, h: f32, dir: vec2f, climb: f32, reach: f32, range: f32, lod: f32, tile: f32) -> f32 {
  var horizon = -1.0;
  for (var i = 1; i <= 4; i++) {
    let f = f32(i) / 4.0;
    let t = reach * f * f;
    let s = (textureSampleLevel(map, samp, uv + dir * (t / tile), lod + f).w - 0.5) * 2.0 * range;
    horizon = max(horizon, (s - h) / t);
  }
  return 1.0 - smoothstep(climb - 0.10, climb + 0.10, horizon);
}

// Where patch `number` of the beach starts to read the detail map.
fn sand_patchOffset(number: i32) -> vec2f {
  return sand_random3(vec2i(number, 17), 1601u).xy * sand_DETAIL_TILE;
}

fn sand_surface(P: sand_Point, grainColor: texture_2d<f32>, grainShape: texture_2d<f32>, detailColor: texture_2d<f32>, detailShape: texture_2d<f32>, noiseMap: texture_2d<f32>, rippleMap: texture_2d<f32>, samp: sampler) -> sand_Surface {
  var S: sand_Surface;
  let pixel = max(length(P.dx), length(P.dy));
  // Small shadows are traced relative to the slope of the ground.
  let sun = vec3f(P.sun.x, max(P.sun.y - dot(P.macroSlope, P.sun.xz), 0.0), P.sun.z);
  let flat_ = max(length(sun.xz), 1e-4);
  let toSun = sun.xz / flat_;
  let climb = sun.y / flat_;
  let bed = step(0.5, P.flavour);
  let sorted = clamp(P.flavour * 2.0 - 1.0, 0.0, 1.0);

  // Broad variation: cloudy tone, wind lanes, where ripples survive.
  let n0 = textureSampleGrad(noiseMap, samp, P.xz / 12.7, P.dx / 12.7, P.dy / 12.7);
  let lane = mat2x2f(P.wind.x, -P.wind.y, P.wind.y, P.wind.x) * (1.0 / 3.1);
  let n1 = textureSampleGrad(noiseMap, samp, lane * P.xz, lane * P.dx, lane * P.dy);
  let n2 = textureSampleGrad(noiseMap, samp, P.xz.yx / 0.87 + 0.5 * n0.z, P.dx.yx / 0.87, P.dy.yx / 0.87);

  // Moisture comes in steps, as on a real beach. Capillarity draws the
  // front between dry and damp (moisture 0.1 to 0.3): uneven on every scale and
  // fairly narrow. Above 0.72 the pores fill up towards saturation.
  let film = clamp(P.state.y, 0.0, 1.0) * (1.0 - P.submerged);
  let uneven = 0.10 * n1.x + 0.06 * n2.x;
  // From about 35 degrees on, the grains are seen from the side as well; from 56 degrees only from there.
  let side = smoothstep(0.7, 1.5, length(P.macroSlope));
  // Ridges of the relief drain first and its lows stay damp, on level sand. On a wall the relief is the
  // centimetres by which a tower or a wall stands sharper than the main grid, no ridge and no low: there
  // it darkened the foot as wet and lightened the top as dry.
  let drain = clamp(P.relief * 14.0, -0.12, 0.12) * (1.0 - side);
  let m = clamp(P.state.x + (uneven - drain) * smoothstep(0.02, 0.25, P.state.x) * (1.0 - P.state.x * 0.6), 0.0, 1.0);
  let damp = smoothstep(0.10, 0.30, m);
  let soaked = max(smoothstep(0.72, 1.0, m), max(film, P.submerged));
  // 0 dry, 0.4 damp, 1 saturated.
  let wet = max(0.4 * damp + 0.6 * soaked, soaked);
  let fringe = damp * (1.0 - damp) * 4.0;
  let loose = clamp(P.state.w, 0.0, 1.0);
  // Patted, pressed or stamped sand: smooth, without ripples, with fewer glints and the prints of the palm.
  let packed = smoothstep(0.05, 0.35, -P.state.w);
  S.wet = wet;

  // Ripples come in patches, and no crest is equally high along its length.
  let patchy = mix(smoothstep(-0.75, 0.35, n0.x + 0.3 * n1.z) * (0.90 + 0.40 * n2.x), smoothstep(-1.6, -0.4, n0.x), bed);
  let strength = clamp(P.state.z, 0.0, 1.0) * clamp(patchy, 0.0, 1.1) * (1.0 - 0.85 * loose) * (1.0 - 0.8 * film) * (1.0 - packed) * (1.0 - side);
  let wander = mix(0.30, 0.08, bed) * n0.z;
  let ripple = sand_ripples(rippleMap, samp, P.xz, P.dx, P.dy, select(P.wind, P.waves, bed > 0.5), wander, strength, bed, sun);

  // Relief of a few millimetres. Water smooths it, digging breaks it up.
  // Patches of about a metre read the map at offsets of their own and melt into
  // each other, so the same spot never comes back.
  let place = 4.0 * n0.z;
  let number = i32(floor(place));
  let turn = smoothstep(0.35, 0.65, fract(place));
  let own = P.xz + sand_patchOffset(select(number, number + 1, turn > 0.5));
  let ud = own / sand_DETAIL_TILE;
  let ddx = P.dx / sand_DETAIL_TILE;
  let ddy = P.dy / sand_DETAIL_TILE;
  var dc = textureSampleGrad(detailColor, samp, ud, ddx, ddy);
  var ds = textureSampleGrad(detailShape, samp, ud, ddx, ddy);
  let traced = dc.w;
  let other = 0.5 - abs(turn - 0.5);
  if (other > 0.01) {
    let un = (P.xz + sand_patchOffset(select(number + 1, number, turn > 0.5))) / sand_DETAIL_TILE;
    let c2 = textureSampleGrad(detailColor, samp, un, ddx, ddy);
    let s2 = textureSampleGrad(detailShape, samp, un, ddx, ddy);
    // A plain blend of two patterns would look washed out.
    let gain = 1.0 / sqrt(other * other + (1.0 - other) * (1.0 - other));
    dc = 0.5 + (mix(dc, c2, other) - 0.5) * gain;
    ds = vec4f(0.5 + (mix(ds.xy, s2.xy, other) - 0.5) * gain, mix(ds.zw, s2.zw, other));
  }
  // Steep walls: the detail and the grains from the side, blended into what is seen from above.
  let normal0 = normalize(vec3f(-P.macroSlope.x, 1.0, -P.macroSlope.y));
  let sideW = (normal0.xz * normal0.xz) / max(dot(normal0.xz, normal0.xz), 1e-6);
  var sideDetail = mat2x4f(vec4f(0.5), vec4f(0.5));
  var sideDetailShape = sideDetail;
  var sideGrain = sideDetail;
  var sideGrainShape = sideDetail;
  if (side > 0.0) {
    let ydx = dot(P.macroSlope, P.dx);
    let ydy = dot(P.macroSlope, P.dy);
    let offset = sand_patchOffset(number);
    sideDetail = sand_side(detailColor, samp, P.xz, P.y, P.dx, P.dy, ydx, ydy, sand_DETAIL_TILE, offset);
    sideDetailShape = sand_side(detailShape, samp, P.xz, P.y, P.dx, P.dy, ydx, ydy, sand_DETAIL_TILE, offset);
    sideGrain = sand_side(grainColor, samp, P.xz, P.y, P.dx, P.dy, ydx, ydy, sand_GRAIN_TILE, vec2f(0.0));
    sideGrainShape = sand_side(grainShape, samp, P.xz, P.y, 1.4 * P.dx, 1.4 * P.dy, 1.4 * ydx, 1.4 * ydy, sand_GRAIN_TILE, vec2f(0.0));
    dc = mix(dc, sand_sideBlend(sideDetail, sideW), side);
    ds = vec4f(ds.xy, mix(ds.zw, sand_sideBlend(sideDetailShape, sideW).zw, side));
  }
  let fine = (mix(0.62, 0.30, wet) * (1.0 - 0.45 * soaked) + 0.9 * loose) * mix(1.0, 0.45, packed);
  let detailSlope = (ds.xy * 2.0 - 1.0) * sand_DETAIL_SLOPE;
  let detailHeight = (dc.w * 2.0 - 1.0) * sand_DETAIL_HEIGHT;

  // Fine grains.
  let ug = P.xz / sand_GRAIN_TILE;
  let gc = textureSampleGrad(grainColor, samp, ug, P.dx / sand_GRAIN_TILE, P.dy / sand_GRAIN_TILE);
  // Slopes are read a little softer than colour: a grain the size of a pixel
  // flips between lit and unlit, which would sparkle under camera motion.
  let gs = textureSampleGrad(grainShape, samp, ug, 1.4 * P.dx / sand_GRAIN_TILE, 1.4 * P.dy / sand_GRAIN_TILE);
  var tone = gc.xyz * 2.0;
  var grainSlope = (gs.xy * 2.0 - 1.0) * sand_GRAIN_SLOPE;
  var grainHeight = (gc.w * 2.0 - 1.0) * sand_GRAIN_HEIGHT;
  var gloss = gs.z;
  var cavity = gs.w;
  if (side > 0.0) {
    let wc = sand_sideBlend(sideGrain, sideW);
    let wsh = sand_sideBlend(sideGrainShape, sideW);
    tone = mix(tone, wc.xyz * 2.0, side);
    grainHeight = mix(grainHeight, (wc.w * 2.0 - 1.0) * sand_GRAIN_HEIGHT, side);
    gloss = mix(gloss, wsh.z, side);
    cavity = mix(cavity, wsh.w, side);
  }
  // Single grains close up are drawn from above only; on walls they would be drawn out.
  let macro_ = smoothstep(0.00022, 0.00008, pixel) * (1.0 - side);
  if (macro_ > 0.0) {
    let g = sand_grains(P.xz);
    tone = mix(tone, g.albedo / sand_PALETTE_MEAN, macro_);
    grainSlope = mix(grainSlope, g.slope, macro_);
    grainHeight = mix(grainHeight, g.height, macro_);
    gloss = mix(gloss, g.id, macro_);
    cavity = mix(cavity, 0.55 + 0.45 * smoothstep(0.0, 0.7, g.dome), macro_);
  }

  // Coarse grains: part of the detail map from afar, real shapes close up.
  // Sorted sand has only a few of them left.
  let sifted = 0.85 * sorted;
  var clump = dc.xyz * 2.0;
  var lying = 0.0;
  let near_ = smoothstep(0.0013, 0.0007, pixel);
  if (max(near_, sifted) > 0.0) {
    let soft = textureSampleGrad(detailColor, samp, ud, ddx * 4.0 + vec2f(0.0015, 0.0), ddy * 4.0 + vec2f(0.0, 0.0015)).xyz * 2.0;
    clump = mix(clump, soft, max(near_, sifted * ds.z));
  }
  if (near_ > 0.0 && side < 1.0) {
    let c = sand_coarseGrains(own);
    let cover = smoothstep(0.0, 0.22 + pixel * 300.0, c.dome) * step(sifted, c.id) * smoothstep(0.5, 0.4, other) * (1.0 - side);
    tone = mix(tone, c.albedo / sand_PALETTE_MEAN, cover * near_);
    grainSlope = mix(grainSlope, c.slope, cover * near_);
    grainHeight = mix(grainHeight, c.height, cover * near_);
    gloss = mix(gloss, c.id, cover * near_);
    cavity = mix(cavity, 0.6 + 0.4 * smoothstep(0.1, 0.8, c.dome), cover * near_);
    lying = cover * near_;
  }
  let shell = sand_shell(P.xz, pixel);
  if (shell.cover > 0.0) {
    tone = mix(tone, shell.albedo / sand_PALETTE_MEAN, shell.cover);
    clump = mix(clump, vec3f(1.0), shell.cover);
    grainSlope = mix(grainSlope, shell.slope, shell.cover);
    grainHeight = mix(grainHeight, shell.height, shell.cover);
    gloss = mix(gloss, 1.0, shell.cover);
    cavity = mix(cavity, 1.0, shell.cover);
    lying = max(lying, shell.cover);
  }
  // Light grains let the sun through; their shaded side never goes dark.
  let clear_ = smoothstep(1.1, 1.6, tone.y) * macro_;
  grainSlope *= 1.0 - 0.30 * clear_;
  if (pixel < 0.00005) {
    let frost = sand_frost(P.xz, pixel);
    grainSlope += 0.13 * frost.xy * (1.0 - 0.6 * wet);
    tone *= 1.0 + 0.22 * frost.z;
  }
  let grainRelief = mix(1.0, 0.62, wet) * (1.0 - 0.75 * film);

  S.height = ripple.height + detailHeight * fine + grainHeight * grainRelief;
  S.slope = ripple.slope + (detailSlope * fine + grainSlope * grainRelief) * (1.0 - side);
  if (side > 0.0) {
    // The slopes of the side views tilt the normal of the wall within the wall; turned back into a
    // slope of the height field that gives exactly that normal.
    let sa = ((sideDetailShape[0].xy * 2.0 - 1.0) * sand_DETAIL_SLOPE * fine + (sideGrainShape[0].xy * 2.0 - 1.0) * sand_GRAIN_SLOPE * grainRelief);
    let sb = ((sideDetailShape[1].xy * 2.0 - 1.0) * sand_DETAIL_SLOPE * fine + (sideGrainShape[1].xy * 2.0 - 1.0) * sand_GRAIN_SLOPE * grainRelief);
    var bend = -(sideW.x * vec3f(0.0, sa.y, sa.x) + sideW.y * vec3f(sb.x, sb.y, 0.0)) / sqrt(dot(sideW, sideW));
    bend -= normal0 * dot(bend, normal0);
    let tilted = normalize(normal0 + bend);
    let gradient = -tilted.xz / max(tilted.y, 0.05);
    S.slope += (gradient - P.macroSlope) * side;
  }
  if (packed > 0.0 && pixel < 0.01) {
    let pats = sand_pats(P.xz) * packed * smoothstep(0.01, 0.003, pixel) * (1.0 - side);
    S.height += pats.x;
    S.slope += pats.yz;
  }

  // Occlusion and self shadowing.
  S.cavity = mix(1.0, cavity, mix(1.0, 0.75, wet)) * mix(1.0, ds.w, min(fine, 1.0)) * mix(1.0, 0.72 + 0.56 * ripple.crest, 0.6);
  var micro = 1.0;
  let close = smoothstep(0.0016, 0.0006, pixel);
  if (close > 0.0) {
    let lod = log2(max(pixel / sand_GRAIN_TILE * f32(textureDimensions(grainColor).x), 1.0));
    micro = mix(1.0, sand_tileShadow(grainColor, samp, ug, (gc.w * 2.0 - 1.0) * sand_GRAIN_HEIGHT, toSun, climb / max(grainRelief, 0.05), 0.0030, sand_GRAIN_HEIGHT, lod, sand_GRAIN_TILE), close * (1.0 - lying));
  }
  let mid = smoothstep(0.009, 0.003, pixel);
  if (mid > 0.0) {
    let lod = log2(max(pixel / sand_DETAIL_TILE * f32(textureDimensions(detailColor).x), 1.0));
    micro *= mix(1.0, sand_tileShadow(detailColor, samp, ud, (traced * 2.0 - 1.0) * sand_DETAIL_HEIGHT, toSun, climb / max(fine, 0.05), 0.016, sand_DETAIL_HEIGHT, lod, sand_DETAIL_TILE), mid);
  }
  S.sunlit = ripple.sunlit * mix(micro, 1.0, 0.35 * clear_);

  // Colour: cloudy, about four percent per octave like the clumps in the map.
  let cloud = 0.085 * n1.x + 0.085 * n2.x + 0.115 * n1.w + 0.060 * n0.x;
  let hue = 0.5 * (n1.z + n2.z);
  let blot = vec3f(1.0 + 0.90 * cloud + 0.014 * hue, 1.0 + cloud, 1.0 + 1.16 * cloud - 0.026 * hue);
  var dry = sand_DRY * max(blot, vec3f(0.4)) * clump * mix(vec3f(1.0), vec3f(1.12, 1.12, 1.10), loose);
  dry *= 0.94 + 0.12 * ripple.crest;
  // Relief that is resolved loses light to its own tiny shadows, clear grains win
  // some back. This keeps the mean brightness the same at every distance.
  dry *= mix(1.0 + 0.055 * smoothstep(0.0008, 0.0003, pixel), 0.935, macro_);
  // Moisture darkens the bulk as sand_moistAlbedo() says. Single grains keep their
  // own contrast, because light scattered between many grains sets the brightness:
  // so wet sand keeps its mean at every distance and does not shimmer more than
  // dry sand. Shells and coarse grains lying on top only get a wet skin.
  let path = 1.0 + 0.8 * damp + 1.7 * soaked;
  let grain = max(tone, vec3f(0.0));
  let bulk = clamp(dry, vec3f(0.002), vec3f(0.95));
  var darkening = sand_moistAlbedo(bulk, path) / bulk;
  if (lying > 0.0) {
    let lone = clamp(dry * grain, vec3f(0.002), vec3f(0.95));
    darkening = mix(darkening, sand_moistAlbedo(lone, mix(1.0, path, 0.4)) / lone, lying);
  }
  S.albedo = min(dry * grain * darkening, vec3f(0.95)) * (1.0 - 0.10 * fringe);

  // Gloss: water between the grains evens out the surface. Drained saturated
  // sand ends at GGX alpha 0.30.
  // Once single grains are resolved, the roughness is that of their own skin.
  let resolved = smoothstep(0.0005, 0.00008, pixel);
  let base = mix(mix(0.92, 0.62, wet) - 0.07 * soaked, mix(0.72, 0.26, wet), resolved) + 0.10 * (gloss - 0.5) * wet;
  let alpha = base * base;
  S.roughness = clamp(sqrt(sqrt(alpha * alpha + 2.0 * ripple.lost)), 0.05, 1.0);
  S.specular = mix(mix(0.012, 0.026, resolved), 0.030, wet) * (1.0 - P.submerged);
  S.sigma = clamp(mix(0.30, 0.18, wet) + 0.6 * sqrt(ripple.lost) + 0.10 * loose, 0.0, 1.0);
  S.sparkle = sand_sparkle(P.xz, pixel, normalize(P.sun + P.eye)) * (1.0 - wet) * 1.3 * mix(1.0, 0.25, packed);
  return S;
}

// ---------------------------------------------------------------------------
// Light

// Energy preserving Oren-Nayar (Portsmouth et al. 2025). Returns BRDF * cos.
// Rough sand sends light back towards the sun and keeps its brightness down to
// low sun angles; the multiple scattering term adds the warm inner glow.
fn sand_diffuse(albedo: vec3f, sigma: f32, nl: f32, nv: f32, lv: f32) -> vec3f {
  if (nl <= 0.0) { return vec3f(0.0); }
  let v = max(nv, 1e-3);
  let s = lv - nl * v;
  let t = select(s, s / max(nl, v), s > 0.0);
  let a = 1.0 / (1.0 + 0.2877934 * sigma);
  let single = albedo / sand_PI * a * (1.0 + sigma * t);
  let ev = sand_diffuseAlbedo(v, sigma, a);
  let el = sand_diffuseAlbedo(nl, sigma, a);
  let avg = a * (1.0 + 0.0724882 * sigma);
  let multi = albedo * albedo / sand_PI * avg / (1.0 - albedo * (1.0 - avg)) * max(1e-6, 1.0 - ev) * max(1e-6, 1.0 - el) / max(1e-6, 1.0 - avg);
  return (single + multi) * nl;
}
fn sand_diffuseAlbedo(mu: f32, r: f32, a: f32) -> f32 {
  let c = 1.0 - mu;
  let g = c * (0.0571085289 + c * (0.491881867 + c * (-0.332181442 + c * 0.0714429953)));
  return a * (1.0 + r * g);
}

// Reflectance at grazing angles. Without any contrast in refraction, as for sand
// below the water surface, it has to vanish together with the one at normal view.
fn sand_grazing(f0: f32) -> f32 { return min(100.0 * f0, 1.0); }

// GGX with height correlated visibility. Returns BRDF * cos.
fn sand_specular(f0: f32, roughness: f32, nl: f32, nv: f32, nh: f32, vh: f32) -> f32 {
  if (nl <= 0.0) { return 0.0; }
  let a = roughness * roughness;
  let a2 = a * a;
  let d = nh * nh * (a2 - 1.0) + 1.0;
  let v = max(nv, 1e-3);
  let vis = 0.5 / (nl * sqrt(v * v * (1.0 - a2) + a2) + v * sqrt(nl * nl * (1.0 - a2) + a2));
  let c = 1.0 - vh;
  let c2 = c * c;
  let f = f0 + (sand_grazing(f0) - f0) * c2 * c2 * c;
  return a2 / (sand_PI * d * d) * vis * f * nl;
}

// Ambient occlusion with coloured interreflection (Jimenez et al. 2016):
// pits in bright sand do not go grey, they go warm.
fn sand_multibounce(visibility: f32, albedo: vec3f) -> vec3f {
  let a = 2.0404 * albedo - 0.3324;
  let b = -4.7951 * albedo + 0.6417;
  let c = 2.7552 * albedo + 0.6903;
  let v = vec3f(visibility);
  return max(v, ((v * a + b) * v + c) * v);
}

// Complete shading of sand without film.
//   n            shading normal (macro + detail slope)
//   sunLight     illuminance on a plane facing the sun times every shadow term
//   skyLight     irradiance of the sky on n divided by pi (radiance units)
//   skyMirror    sky radiance around the mirror direction, blurred
//   visibility   large scale sky visibility, 1 in the open
fn sand_shade(S: sand_Surface, n: vec3f, v: vec3f, l: vec3f, sunLight: vec3f, skyLight: vec3f, skyMirror: vec3f, visibility: f32) -> vec3f {
  let h = normalize(l + v);
  let nl = dot(n, l);
  let nv = max(dot(n, v), 0.02);
  let nh = clamp(dot(n, h), 0.0, 1.0);
  let vh = clamp(dot(v, h), 0.0, 1.0);
  let sun = sunLight * S.sunlit;
  var c = sun * (sand_diffuse(S.albedo, S.sigma, nl, nv, dot(l, v)) + sand_specular(S.specular, S.roughness, nl, nv, nh, vh));
  c += sun * S.sparkle * max(nl, 0.0);
  let open = S.cavity * visibility;
  c += S.albedo * skyLight * sand_multibounce(open, S.albedo);
  let g = 1.0 - nv;
  let g2 = g * g;
  let edge = min(max(1.0 - S.roughness, S.specular), sand_grazing(S.specular));
  let f = S.specular + (edge - S.specular) * g2 * g2 * g;
  c += skyMirror * f * open * S.wet;
  return c;
}

// Sand next to the film is brim-full of water and much smoother, which draws the
// bright outline around patches near the sun. Call it before sand_shade().
fn sand_soakMargin(S: sand_Surface, F: sand_Film) -> sand_Surface {
  var s = S;
  s.roughness = mix(S.roughness, 0.30, F.margin);
  // Below the film the sand has no surface against air, hence no gloss.
  s.specular = mix(S.specular, 0.030, F.margin) * (1.0 - F.coverage);
  return s;
}

// Lays the water film over shaded sand.
//   base      result of sand_shade for the wet sand below
//   n         normal of the water skin (macro slope + film slope)
//   mirror    radiance from the mirror direction, sharp
fn sand_shadeFilm(F: sand_Film, base: vec3f, n: vec3f, v: vec3f, l: vec3f, sunLight: vec3f, mirror: vec3f) -> vec3f {
  let h = normalize(l + v);
  let nv = clamp(dot(n, v), 0.02, 1.0);
  let g = 1.0 - nv;
  let g2 = g * g;
  let f = 0.02 + 0.98 * g2 * g2 * g;
  let glint = sand_specular(0.02, 0.12, dot(n, l), nv, clamp(dot(n, h), 0.0, 1.0), clamp(dot(v, h), 0.0, 1.0));
  return mix(base, base * (1.0 - f) * 0.80 + mirror * f + sunLight * glint, F.coverage);
}

// ---------------------------------------------------------------------------
// Shadows and openness of the simulated height field

// Soft sun shadow. Follows the ray over the height field and compares the
// highest horizon with the disc of the sun.
//   y       height of the shaded point, m
//   domain  edge length covered by the texture, centred on the origin, m
//   reach   longest distance to look for occluders, m
//   steps   16 to 32
//   jitter  0..1, per pixel and frame noise hides the stepping
// Returns 1 in full sun.
fn sand_sunShadow(heightTex: texture_2d<f32>, samp: sampler, xz: vec2f, y: f32, sun: vec3f, domain: f32, reach: f32, steps: i32, jitter: f32) -> f32 {
  let flat_ = length(sun.xz);
  if (flat_ < 1e-3) { return 1.0; }
  if (sun.y <= 0.0) { return 0.0; }
  let dir = sun.xz / flat_;
  let climb = sun.y / flat_;
  let cell = domain / f32(textureDimensions(heightTex).x);
  let first = cell * 0.75;
  let growth = pow(max(reach / first, 1.0), 1.0 / f32(steps));
  var t = first * mix(1.0, growth, jitter);
  var horizon = -10.0;
  // Width of the penumbra as a slope: half the sun's disc plus haze.
  let soft = 0.0105 * (1.0 + climb * climb);
  for (var i = 0; i < steps; i++) {
    let h = textureSampleLevel(heightTex, samp, (xz + dir * t) / domain + 0.5, 0.0).x;
    horizon = max(horizon, (h - y - 0.0012) / t);
    if (horizon > climb + soft) { return 0.0; }
    t *= growth;
  }
  return 1.0 - smoothstep(climb - soft, climb + soft, horizon);
}

// How open the surroundings are, from sixteen heights around the point.
// Returns (sky visibility 0..1, light from sunlit walls 0..1, mean open direction xz).
// Multiply the second value with albedo * sun illuminance / pi to get the warm
// light inside holes and footprints.
fn sand_enclosure(heightTex: texture_2d<f32>, samp: sampler, xz: vec2f, y: f32, sun: vec3f, domain: f32, radius: f32, jitter: f32) -> vec4f {
  let flat_ = max(length(sun.xz), 1e-4);
  let toSun = sun.xz / flat_;
  var open = 0.0;
  var bounce = 0.0;
  var bent = vec2f(0.0);
  for (var i = 0; i < 8; i++) {
    let a = (f32(i) + jitter) * (sand_TAU / 8.0);
    let d = vec2f(cos(a), sin(a));
    let near_ = radius * 0.30;
    let h0 = textureSampleLevel(heightTex, samp, (xz + d * near_) / domain + 0.5, 0.0).x - y;
    let h1 = textureSampleLevel(heightTex, samp, (xz + d * radius) / domain + 0.5, 0.0).x - y;
    let s = max(max(h0 / near_, h1 / radius), 0.0);
    // Cosine weighted share of the half circle above the horizon.
    let blocked = s * s / (1.0 + s * s);
    open += 1.0 - blocked;
    bent += d * (1.0 - blocked);
    // A wall opposite the sun is lit; its light reaches us through the same angle.
    let facing = max(-dot(d, toSun), 0.0);
    bounce += blocked * facing * (flat_ * min(s, 1.5) / sqrt(1.0 + s * s) + sun.y);
  }
  return vec4f(open / 8.0, bounce / 4.0, bent / 8.0);
}
