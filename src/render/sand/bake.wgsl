// Start-up baking of the sand maps. Compiled together with shaders/sand.wgsl and
// the BakeParams struct. Everything tiles; nothing here runs per frame.
@group(0) @binding(0) var<uniform> B: BakeParams;
@group(0) @binding(1) var srcA: texture_2d<f32>;
@group(0) @binding(2) var srcB: texture_2d<f32>;
@group(0) @binding(3) var outA: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var outB: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var out8A: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(6) var out8B: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(7) var<storage, read_write> bins: array<atomic<u32>, 2048>;
@group(0) @binding(8) var<storage, read_write> stats: array<vec4f, 520>;
@group(0) @binding(9) var<storage, read> field: array<vec4f>;
@group(0) @binding(10) var<storage, read_write> fieldOut: array<vec4f>;

// ---------------------------------------------------------------------------
// Tiling gradient noise: (value, d/du, d/dv), uv 0..1 covers the tile.

fn bake_gradient(corner: vec2i, seed: u32) -> vec2f {
  let a = sand_random3(corner, seed).x * sand_TAU;
  return vec2f(cos(a), sin(a));
}

// Quintic blend of four corner gradients, f is the position in the cell.
fn bake_blend(f: vec2f, ga: vec2f, gb: vec2f, gc: vec2f, gd: vec2f) -> vec3f {
  let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  let du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  let va = dot(ga, f);
  let vb = dot(gb, f - vec2f(1.0, 0.0));
  let vc = dot(gc, f - vec2f(0.0, 1.0));
  let vd = dot(gd, f - vec2f(1.0, 1.0));
  let v = va + u.x * (vb - va) + u.y * (vc - va) + u.x * u.y * (va - vb - vc + vd);
  let d = ga + u.x * (gb - ga) + u.y * (gc - ga) + u.x * u.y * (ga - gb - gc + gd)
        + du * (u.yx * (va - vb - vc + vd) + vec2f(vb, vc) - va);
  return vec3f(v, d);
}

// Noise on a turned square lattice with `cells` cells along the tile. The lattice
// is turned by a whole vector m, so it still closes at the border of the tile.
// Octaves at different angles do not line up into the woven look that sums of
// straight lattices have.
fn bake_noise(uv: vec2f, cells: f32, angle: f32, seed: u32) -> vec3f {
  let m = vec2i(round(cells * vec2f(cos(angle), sin(angle))));
  let k = vec2f(m);
  let p = vec2f(k.x * uv.x + k.y * uv.y, k.x * uv.y - k.y * uv.x);
  let i = floor(p);
  let c = vec2i(i);
  let n = dot(m, m);
  var g: array<vec2f, 4>;
  for (var j = 0; j < 4; j++) {
    // Corners one tile apart are the same corner.
    let q = c + vec2i(j & 1, j >> 1u);
    let t = vec2i(m.x * q.x - m.y * q.y, m.y * q.x + m.x * q.y) % n;
    g[j] = bake_gradient((t + n) % n, seed);
  }
  let r = bake_blend(p - i, g[0], g[1], g[2], g[3]);
  return vec3f(r.x, k.x * r.y - k.y * r.z, k.y * r.y + k.x * r.z);
}

// The same on a straight lattice with different cell counts along u and v.
fn bake_stretched(uv: vec2f, cells: vec2i, seed: u32) -> f32 {
  let p = uv * vec2f(cells);
  let i = floor(p);
  let c = vec2i(i);
  var g: array<vec2f, 4>;
  for (var j = 0; j < 4; j++) { g[j] = bake_gradient(((c + vec2i(j & 1, j >> 1u)) % cells + cells) % cells, seed); }
  return bake_blend(p - i, g[0], g[1], g[2], g[3]).x;
}

// ---------------------------------------------------------------------------
// Grain tile: mineral tone and height in A, slope, grain id and dome in B.

@compute @workgroup_size(8, 8)
fn bake_grainTile(@builtin(global_invocation_id) id: vec3u) {
  let n = f32(textureDimensions(outA).x);
  var a = vec4f(0.0);
  var b = vec4f(0.0);
  for (var k = 0; k < 9; k++) {
    let o = (vec2f(f32(k % 3), f32(k / 3)) + 0.5) / 3.0;
    let g = sand_grains((vec2f(id.xy) + o) / n * sand_GRAIN_TILE);
    a += vec4f(g.albedo / sand_PALETTE_MEAN, g.height);
    b += vec4f(clamp(g.slope, vec2f(-2.0), vec2f(2.0)), g.id, g.dome);
  }
  textureStore(outA, id.xy, a / 9.0);
  textureStore(outB, id.xy, b / 9.0);
}

// ---------------------------------------------------------------------------
// Detail tile: centimetre relief plus coarse grains that stay visible from
// standing height. The slopes describe the relief only, because the coarse
// grains are drawn analytically as soon as they cover more than a pixel.

struct bake_Relief { h: f32, s: vec2f }

fn bake_octave(uv: vec2f, cells: f32, seed: u32, steep: f32, billow: f32, r: ptr<function, bake_Relief>) {
  let n = bake_noise(uv, cells, f32(seed) * 2.4, seed);
  let amp = steep * sand_DETAIL_TILE / cells / 0.7;
  // Billowing turns the noise into shallow pits between soft heaps.
  let soft = sqrt(n.x * n.x + 0.01);
  let v = mix(n.x, 0.25 - soft, billow);
  let g = mix(n.yz, -n.yz * n.x / soft, billow);
  (*r).h += amp * v;
  (*r).s += amp * g / sand_DETAIL_TILE;
}

fn bake_relief(uv: vec2f) -> bake_Relief {
  var r = bake_Relief(0.0, vec2f(0.0));
  bake_octave(uv, 23.0, 301u, 0.020, 0.0, &r);
  bake_octave(uv + 0.31, 47.0, 302u, 0.026, 0.35, &r);
  bake_octave(uv + 0.67, 97.0, 303u, 0.034, 0.55, &r);
  bake_octave(uv + 0.13, 191.0, 304u, 0.040, 0.50, &r);
  bake_octave(uv + 0.83, 389.0, 305u, 0.042, 0.30, &r);
  bake_octave(uv + 0.47, 769.0, 306u, 0.038, 0.0, &r);
  return r;
}

// Tone of the sand matrix from 3 to 120 mm: equal contrast in every octave,
// darker sand being browner, 4 to 6 % per octave.
fn bake_clumps(uv: vec2f) -> vec3f {
  var t = 0.0;
  var hue = 0.0;
  var cells = 25.0;
  let strength = array<f32, 6>(0.15, 0.17, 0.22, 0.26, 0.25, 0.18);
  for (var i = 0; i < 6; i++) {
    t += bake_noise(uv, cells, 0.5 + 2.4 * f32(i), 401u + u32(i)).x * strength[i];
    hue += bake_noise(uv, cells * 1.16, 1.7 + 2.4 * f32(i), 431u + u32(i)).x;
    cells *= 2.0;
  }
  let l = 1.0 + t;
  return vec3f(l - 0.10 * t + 0.012 * hue, l, l + 0.16 * t - 0.022 * hue);
}

@compute @workgroup_size(8, 8)
fn bake_detailTile(@builtin(global_invocation_id) id: vec3u) {
  let n = f32(textureDimensions(outA).x);
  var a = vec4f(0.0);
  var b = vec4f(0.0);
  for (var k = 0; k < 9; k++) {
    let o = (vec2f(f32(k % 3), f32(k / 3)) + 0.5) / 3.0;
    let uv = (vec2f(id.xy) + o) / n;
    let r = bake_relief(uv);
    let c = sand_coarseGrains(uv * sand_DETAIL_TILE);
    let clump = bake_clumps(uv);
    let cover = smoothstep(0.0, 0.25, c.dome);
    a += vec4f(mix(clump, c.albedo / sand_PALETTE_MEAN, cover), r.h + c.height * cover);
    b += vec4f(r.s, cover, 0.0);
  }
  textureStore(outA, id.xy, a / 9.0);
  textureStore(outB, id.xy, b / 9.0);
}

// ---------------------------------------------------------------------------
// Occlusion from the height channel, then packing to eight bits with dither so
// that quantisation never shows as steps.

fn bake_height(p: vec2i) -> f32 {
  let n = vec2i(textureDimensions(srcA));
  return textureLoad(srcA, (p + n) % n, 0).w;
}

@compute @workgroup_size(8, 8)
fn bake_finish(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2i(id.xy);
  let a = textureLoad(srcA, p, 0);
  let b = textureLoad(srcB, p, 0);
  let texel = B.tile / f32(textureDimensions(srcA).x);
  var open = 0.0;
  for (var k = 0; k < 12; k++) {
    let ang = (f32(k) + 0.5) * sand_TAU / 12.0;
    let d = vec2f(cos(ang), sin(ang));
    var s = 0.0;
    for (var j = 0; j < 4; j++) {
      let r = B.reach * f32(1 << u32(j));
      s = max(s, (bake_height(p + vec2i(round(d * r))) - a.w) / (r * texel));
    }
    open += 1.0 / (1.0 + s * s);
  }
  let noise = sand_random3(p, 777u) - 0.5;
  let noise2 = sand_random3(p, 778u) - 0.5;
  let colour = vec4f(a.xyz * B.toneScale, a.w / B.heightRange * 0.5 + 0.5);
  let shape = vec4f(b.xy / B.slopeRange * 0.5 + 0.5, b.z, open / 12.0);
  textureStore(out8A, p, colour + vec4f(noise, noise2.x) / 255.0);
  textureStore(out8B, p, shape + vec4f(noise2.yz, noise.x, noise.y) / 255.0);
}

@compute @workgroup_size(8, 8)
fn bake_shrink8(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2i(id.xy) * 2;
  let v = textureLoad(srcA, p, 0) + textureLoad(srcA, p + vec2i(1, 0), 0) + textureLoad(srcA, p + vec2i(0, 1), 0) + textureLoad(srcA, p + vec2i(1, 1), 0);
  let dither = sand_random3(p, 779u) - 0.5;
  textureStore(out8A, id.xy, 0.25 * v + vec4f(dither, dither.y) * (0.7 / 255.0));
}

@compute @workgroup_size(8, 8)
fn bake_shrink16(@builtin(global_invocation_id) id: vec3u) {
  let p = vec2i(id.xy) * 2;
  let v = textureLoad(srcA, p, 0) + textureLoad(srcA, p + vec2i(1, 0), 0) + textureLoad(srcA, p + vec2i(0, 1), 0) + textureLoad(srcA, p + vec2i(1, 1), 0);
  textureStore(outA, id.xy, 0.25 * v);
}

// ---------------------------------------------------------------------------
// Noise tile: x clouds, y film threshold (evenly distributed 0..1), z smooth
// clouds, w streaks. x, z and w have zero mean and a deviation of one half.

fn bake_fbm(uv: vec2f, cells: f32, seed: u32, octaves: i32, gain: f32) -> f32 {
  var v = 0.0;
  var a = 1.0;
  var q = cells;
  for (var i = 0; i < octaves; i++) {
    v += a * bake_noise(uv, q, f32(seed) + 2.4 * f32(i), seed + u32(i) * 13u).x;
    a *= gain;
    q *= 2.0;
  }
  return v;
}
fn bake_lanes(uv: vec2f, cells: vec2i, seed: u32, octaves: i32, gain: f32) -> f32 {
  var v = 0.0;
  var a = 1.0;
  var q = cells;
  for (var i = 0; i < octaves; i++) {
    v += a * bake_stretched(uv, q, seed + u32(i) * 13u);
    a *= gain;
    q *= 2;
  }
  return v;
}

@compute @workgroup_size(8, 8)
fn bake_noiseTile(@builtin(global_invocation_id) id: vec3u) {
  let uv = (vec2f(id.xy) + 0.5) / f32(textureDimensions(outA).x);
  let w = vec2f(bake_fbm(uv, 4.0, 511u, 3, 0.5), bake_fbm(uv, 4.0, 541u, 3, 0.5));
  let clouds = bake_fbm(uv + 0.035 * w, 4.2, 601u, 7, 0.60);
  let w2 = vec2f(bake_fbm(uv, 7.0, 571u, 2, 0.5), bake_fbm(uv, 7.0, 591u, 2, 0.5));
  // Few octaves: surface tension keeps the outlines of the film round.
  let film = bake_fbm(uv + 0.030 * w2, 5.0, 701u, 4, 0.43);
  let smooth_ = bake_fbm(uv, 3.2, 801u, 4, 0.5);
  let streaks = bake_lanes(uv + vec2f(0.05, 0.012) * w, vec2i(3, 13), 901u, 6, 0.62);
  textureStore(outA, id.xy, vec4f(clouds, film, smooth_, streaks));
}

const bake_BINS = 512.0;
fn bake_bin(v: vec4f) -> vec4u { return vec4u(clamp((v * 0.35 + 0.5) * bake_BINS, vec4f(0.0), vec4f(bake_BINS - 1.0))); }

@compute @workgroup_size(8, 8)
fn bake_measure(@builtin(global_invocation_id) id: vec3u) {
  let b = bake_bin(textureLoad(srcA, id.xy, 0));
  atomicAdd(&bins[b.x], 1u);
  atomicAdd(&bins[512u + b.y], 1u);
  atomicAdd(&bins[1024u + b.z], 1u);
  atomicAdd(&bins[1536u + b.w], 1u);
}

@compute @workgroup_size(1)
fn bake_summarise() {
  let total = f32(B.count);
  var mean = vec4f(0.0);
  var square = vec4f(0.0);
  var run = 0.0;
  for (var i = 0u; i < 512u; i++) {
    let c = vec4f(f32(atomicLoad(&bins[i])), f32(atomicLoad(&bins[512u + i])), f32(atomicLoad(&bins[1024u + i])), f32(atomicLoad(&bins[1536u + i]))) / total;
    let v = ((f32(i) + 0.5) / bake_BINS - 0.5) / 0.35;
    mean += c * v;
    square += c * v * v;
    stats[4u + i] = vec4f(run, 0.0, 0.0, 0.0);
    run += c.y;
  }
  stats[516] = vec4f(1.0);
  stats[0] = mean;
  stats[1] = sqrt(max(square - mean * mean, vec4f(1e-8)));
}

@compute @workgroup_size(8, 8)
fn bake_balance(@builtin(global_invocation_id) id: vec3u) {
  let v = textureLoad(srcA, id.xy, 0);
  let n = (v - stats[0]) / stats[1] * 0.5;
  let x = clamp((v.y * 0.35 + 0.5) * bake_BINS, 0.0, bake_BINS - 0.001);
  let i = u32(x);
  textureStore(outA, id.xy, vec4f(n.x, mix(stats[4u + i].x, stats[5u + i].x, fract(x)), n.z, n.w));
}

// ---------------------------------------------------------------------------
// Ripple envelope. A complex amplitude per flavour relaxes under the real
// Ginzburg-Landau equation: stripes order themselves, and the dislocations that
// are left over become the forks and crest ends of a natural ripple field.

fn bake_at(p: vec2i) -> vec4f {
  let n = i32(B.count);
  let q = (p + n) % n;
  return field[q.y * n + q.x];
}

@compute @workgroup_size(8, 8)
fn bake_rippleSeed(@builtin(global_invocation_id) id: vec3u) {
  let n = B.count;
  if (any(id.xy >= vec2u(n))) { return; }
  let a = sand_random3(vec2i(id.xy), 1201u);
  let b = sand_random3(vec2i(id.xy), 1202u);
  fieldOut[id.y * n + id.x] = vec4f(a.xy - 0.5, b.xy - 0.5) * 0.4;
}

@compute @workgroup_size(8, 8)
fn bake_rippleRelax(@builtin(global_invocation_id) id: vec3u) {
  let n = B.count;
  if (any(id.xy >= vec2u(n))) { return; }
  let p = vec2i(id.xy);
  let c = bake_at(p);
  let uu = bake_at(p + vec2i(1, 0)) + bake_at(p - vec2i(1, 0)) - 2.0 * c;
  let vv = bake_at(p + vec2i(0, 1)) + bake_at(p - vec2i(0, 1)) - 2.0 * c;
  let m = vec4f(vec2f(dot(c.xy, c.xy)), vec2f(dot(c.zw, c.zw)));
  let d = c - m * c + vec4f(1.6, 1.6, 2.0, 2.0) * uu + vec4f(3.4, 3.4, 5.0, 5.0) * vv;
  fieldOut[id.y * n + id.x] = c + d * 0.045 * vec4f(vec2f(B.windOn), vec2f(1.0));
}

@compute @workgroup_size(8, 8)
fn bake_ripplePack(@builtin(global_invocation_id) id: vec3u) {
  let uv = (vec2f(id.xy) + 0.5) / f32(textureDimensions(outA).x);
  // Cubic upsampling keeps crests smooth.
  let p = uv * f32(B.count) - 0.5;
  let i = floor(p);
  let f = p - i;
  let f2 = f * f;
  let f3 = f2 * f;
  var wx = array<f32, 4>((1.0 - 3.0 * f.x + 3.0 * f2.x - f3.x) / 6.0, (4.0 - 6.0 * f2.x + 3.0 * f3.x) / 6.0, (1.0 + 3.0 * f.x + 3.0 * f2.x - 3.0 * f3.x) / 6.0, f3.x / 6.0);
  var wy = array<f32, 4>((1.0 - 3.0 * f.y + 3.0 * f2.y - f3.y) / 6.0, (4.0 - 6.0 * f2.y + 3.0 * f3.y) / 6.0, (1.0 + 3.0 * f.y + 3.0 * f2.y - 3.0 * f3.y) / 6.0, f3.y / 6.0);
  var a = vec4f(0.0);
  for (var y = 0; y < 4; y++) {
    for (var x = 0; x < 4; x++) { a += wx[x] * wy[y] * bake_at(vec2i(i) + vec2i(x, y) - 1); }
  }
  // Crests meander: the phase is pushed back and forth, mostly as a function of
  // the position along the crest so that the spacing stays even.
  let windBend = 13.0 * bake_stretched(uv, vec2i(2, 5), 1301u) + 4.2 * bake_stretched(uv, vec2i(5, 12), 1302u) + 1.3 * bake_stretched(uv, vec2i(13, 29), 1303u);
  let waveBend = 5.0 * bake_stretched(uv, vec2i(2, 4), 1311u) + 1.2 * bake_stretched(uv, vec2i(6, 11), 1312u) + 0.5 * bake_stretched(uv, vec2i(15, 27), 1313u);
  // Wind ripples stand in lanes: many crests deep, few wavelengths wide.
  let lane = 1.5 * bake_stretched(uv, vec2i(3, 5), 1321u) + 0.9 * bake_stretched(uv, vec2i(6, 11), 1322u) + 0.35 * bake_stretched(uv, vec2i(12, 25), 1323u);
  let strong = smoothstep(-0.34, 0.50, lane);
  let r = vec2f(cos(windBend), sin(windBend)) * strong;
  let s = vec2f(cos(waveBend), sin(waveBend)) * (0.80 + 0.45 * bake_stretched(uv, vec2i(5, 8), 1331u));
  textureStore(outA, id.xy, vec4f(a.x * r.x - a.y * r.y, a.x * r.y + a.y * r.x, a.z * s.x - a.w * s.y, a.z * s.y + a.w * s.x));
}
