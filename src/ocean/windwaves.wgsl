// Wind waves: spectrum bake and inverse FFT.
//
// Each cascade is one periodic tile. Eight real fields are needed per tile and two
// real fields fit into one complex transform, so every texel carries four complex
// numbers (two vec4f) through the FFT:
//   a = (Dx, Dz | h, dDx/dz)      horizontal and vertical displacement
//   b = (dh/dx, dh/dz | dDx/dx, dDz/dz)
// A whole line of the tile is transformed inside one workgroup (Stockham radix-4,
// plus one radix-2 stage for 512), so the complete 2D transform takes two dispatches.
//
// The host prepends: struct OceanFrame and the constants OCEAN_N, OCEAN_LANES
// (= N / 4, one butterfly per invocation), OCEAN_CASCADES, OCEAN_STAGES (radix-4
// stages) and OCEAN_RADIX2 (true when N is not a power of four).

const PI = 3.14159265359;
const TAU = 6.28318530718;

@group(0) @binding(0) var<uniform> F: OceanFrame;
@group(0) @binding(1) var<storage, read_write> spectrumOut: array<vec4f>;
@group(0) @binding(2) var<storage, read> spectrumIn: array<vec4f>;
@group(0) @binding(3) var<storage, read> spectrumTable: array<vec2f>;
@group(0) @binding(4) var<storage, read> twiddle: array<vec2f>;
@group(0) @binding(5) var<storage, read_write> work: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> foam: array<f32>;
@group(0) @binding(7) var displacementOut: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(8) var slopeOut: texture_storage_2d_array<rgba16float, write>;

/** World space wave vector of a texel. Tiles are rotated, the fields are not. */
fn wave_vector(texel: vec2u, cascade: u32) -> vec2f {
  let half = i32(OCEAN_N / 2u);
  let t = vec2i(texel);
  let n = vec2f(select(t, t - vec2i(i32(OCEAN_N)), t >= vec2i(half)));
  let r = F.tile[cascade].xy;
  return vec2f(n.x * r.x - n.y * r.y, n.x * r.y + n.y * r.x);
}

// ---------------------------------------------------------------------------
// Bake: h0(k) and conj(h0(-k)), only when the wind changes
// ---------------------------------------------------------------------------
fn pcg(v: vec3u) -> vec3u {
  var q = v * 1664525u + 1013904223u;
  q.x += q.y * q.z; q.y += q.z * q.x; q.z += q.x * q.y;
  q ^= q >> vec3u(16u);
  q.x += q.y * q.z; q.y += q.z * q.x; q.z += q.x * q.y;
  return q;
}

fn initial_amplitude(texel: vec2u, cascade: u32) -> vec2f {
  let k = wave_vector(texel, cascade);
  let kl = length(k);
  let band = F.tile[cascade].zw;
  if (kl < band.x || kl >= band.y) { return vec2f(0.0); }

  let x = clamp((log(kl) - F.tableStart) * F.tableScale, 0.0, f32(arrayLength(&spectrumTable)) - 1.001);
  let i = u32(x);
  let entry = mix(spectrumTable[i], spectrumTable[i + 1u], fract(x));
  let s = entry.y;

  // cos^2s(phi / 2), normalised with a close fit of Gamma(s + 1) / Gamma(s + 1/2).
  let c = dot(k, vec2f(cos(F.windAngle), sin(F.windAngle))) / kl;
  let half = max(0.5 + 0.5 * c, 1e-6);
  let norm = 0.28209479 * sqrt(s + 0.25 + 1.0 / (32.0 * s + 8.0));
  let density = exp(entry.x + s * log(half)) * norm;

  let cell = dot(F.tile[cascade].xy, F.tile[cascade].xy);
  let u = vec3f(pcg(vec3u(texel, cascade * 7919u + F.seed)) >> vec3u(8u)) / 16777216.0;
  // Mostly fixed amplitudes: statistics stay on target even where a tile holds few waves.
  let rayleigh = mix(1.0, -log(max(u.y, 1e-4)), 0.4);
  let a = sqrt(0.5 * density * cell * rayleigh);
  return a * vec2f(cos(TAU * u.x), sin(TAU * u.x));
}

@compute @workgroup_size(8, 8)
fn bake(@builtin(global_invocation_id) id: vec3u) {
  let mirror = (vec2u(OCEAN_N) - id.xy) % vec2u(OCEAN_N);
  let a = initial_amplitude(id.xy, id.z);
  let b = initial_amplitude(mirror, id.z);
  spectrumOut[(id.z * OCEAN_N + id.y) * OCEAN_N + id.x] = vec4f(a, b.x, -b.y);
}

// ---------------------------------------------------------------------------
// FFT, four complex numbers at a time
// ---------------------------------------------------------------------------
var<workgroup> lineA: array<vec4f, OCEAN_N>;
var<workgroup> lineB: array<vec4f, OCEAN_N>;

struct Quad { a: array<vec4f, 4>, b: array<vec4f, 4> }

fn times_i(v: vec4f) -> vec4f { return vec4f(-v.y, v.x, -v.w, v.z); }
fn spin(v: vec4f, w: vec2f) -> vec4f { return v * w.x + times_i(v) * w.y; }

fn butterfly4(q: ptr<function, Quad>) {
  let a = (*q).a;
  let b = (*q).b;
  let aSum = a[0] + a[2];
  let aDif = a[0] - a[2];
  let aOdd = a[1] + a[3];
  let aTwist = times_i(a[1] - a[3]);
  let bSum = b[0] + b[2];
  let bDif = b[0] - b[2];
  let bOdd = b[1] + b[3];
  let bTwist = times_i(b[1] - b[3]);
  (*q).a = array<vec4f, 4>(aSum + aOdd, aDif + aTwist, aSum - aOdd, aDif - aTwist);
  (*q).b = array<vec4f, 4>(bSum + bOdd, bDif + bTwist, bSum - bOdd, bDif - bTwist);
}

fn load_stage(j: u32, span: u32, q: ptr<function, Quad>) {
  let k = j & (span - 1u);
  let step = k * (OCEAN_N / (span * 4u));
  (*q).a[0] = lineA[j];
  (*q).b[0] = lineB[j];
  for (var r = 1u; r < 4u; r++) {
    let w = twiddle[r * step];
    (*q).a[r] = spin(lineA[j + r * OCEAN_LANES], w);
    (*q).b[r] = spin(lineB[j + r * OCEAN_LANES], w);
  }
  butterfly4(q);
}

fn store_stage(j: u32, span: u32, q: ptr<function, Quad>) {
  let k = j & (span - 1u);
  let base = (j - k) * 4u + k;
  for (var r = 0u; r < 4u; r++) {
    lineA[base + r * span] = (*q).a[r];
    lineB[base + r * span] = (*q).b[r];
  }
}

/**
 * Takes the inputs j + r * LANES in `q`, returns the outputs with the same indices.
 * Stages in between live in workgroup memory.
 */
fn transform_line(j: u32, q: ptr<function, Quad>) {
  butterfly4(q);
  store_stage(j, 1u, q);
  workgroupBarrier();

  const last = select(OCEAN_STAGES - 1u, OCEAN_STAGES, OCEAN_RADIX2);
  var span = 4u;
  for (var stage = 1u; stage < last; stage++) {
    load_stage(j, span, q);
    workgroupBarrier();
    store_stage(j, span, q);
    workgroupBarrier();
    span *= 4u;
  }

  if (OCEAN_RADIX2) {
    let w = twiddle[j];
    let wi = vec2f(-w.y, w.x);
    let a0 = lineA[j];
    let a1 = lineA[j + OCEAN_LANES];
    let a2 = spin(lineA[j + 2u * OCEAN_LANES], w);
    let a3 = spin(lineA[j + 3u * OCEAN_LANES], wi);
    let b0 = lineB[j];
    let b1 = lineB[j + OCEAN_LANES];
    let b2 = spin(lineB[j + 2u * OCEAN_LANES], w);
    let b3 = spin(lineB[j + 3u * OCEAN_LANES], wi);
    (*q).a = array<vec4f, 4>(a0 + a2, a1 + a3, a0 - a2, a1 - a3);
    (*q).b = array<vec4f, 4>(b0 + b2, b1 + b3, b0 - b2, b1 - b3);
  } else {
    load_stage(j, span, q);
  }
}

// ---------------------------------------------------------------------------
// Pass 1: advance every wave to the current time, transform along x
// ---------------------------------------------------------------------------
fn spectral_fields(texel: vec2u, cascade: u32, a: ptr<function, vec4f>, b: ptr<function, vec4f>) {
  let h0 = spectrumIn[(cascade * OCEAN_N + texel.y) * OCEAN_N + texel.x];
  let k = wave_vector(texel, cascade);
  let kl = max(length(k), 1e-4);
  let th = tanh(min(kl * F.depth, 20.0));
  let omega = sqrt(9.81 * kl * (1.0 + kl * kl / 136900.0) * th);
  // Whole numbers of cycles per loop: no precision loss after hours, seamless wrap.
  let cycles = round(omega * F.loopTime / TAU);
  let phase = TAU * fract(cycles * F.turns);
  let c = cos(phase);
  let s = sin(phase);
  // h0(k) exp(-i w t) + conj(h0(-k)) exp(i w t): waves run along +k.
  let h = vec2f((h0.x + h0.z) * c + (h0.y - h0.w) * s, (h0.y + h0.w) * c + (h0.z - h0.x) * s);
  let ih = vec2f(-h.y, h.x);
  let stretch = 1.0 / (kl * th);
  // Packing p + i q for two real fields p and q.
  let shear = -k.x * k.y * stretch;
  *a = vec4f((k.x * ih - k.y * h) * stretch, h + shear * ih);
  *b = vec4f(k.x * ih - k.y * h, -(k.x * k.x * h + k.y * k.y * ih) * stretch);
}

@compute @workgroup_size(OCEAN_LANES)
fn rows(@builtin(local_invocation_index) j: u32, @builtin(workgroup_id) group: vec3u) {
  let row = group.x;
  let cascade = group.y;
  var q: Quad;
  for (var r = 0u; r < 4u; r++) {
    var a: vec4f;
    var b: vec4f;
    spectral_fields(vec2u(j + r * OCEAN_LANES, row), cascade, &a, &b);
    q.a[r] = a;
    q.b[r] = b;
  }
  transform_line(j, &q);
  // Stored transposed, so the second pass reads consecutive memory.
  for (var r = 0u; r < 4u; r++) {
    let at = ((cascade * OCEAN_N + j + r * OCEAN_LANES) * OCEAN_N + row) * 2u;
    work[at] = q.a[r];
    work[at + 1u] = q.b[r];
  }
}

// ---------------------------------------------------------------------------
// Pass 2: transform along z, assemble the textures
// ---------------------------------------------------------------------------
fn assemble(texel: vec2u, cascade: u32, a: vec4f, b: vec4f) {
  let chop = F.choppiness;
  // Deformation of the surface by the horizontal displacement.
  let gx = 1.0 + chop * b.z;
  let gz = 1.0 + chop * b.w;
  let shear = chop * a.w;
  let fold = gx * gz - shear * shear;

  // Gradient with respect to the displaced position, kept finite where the surface folds.
  var slope = vec2f(gz * b.x - shear * b.y, gx * b.y - shear * b.x) / max(fold, 0.3);
  slope /= sqrt(1.0 + dot(slope, slope) * 0.35);

  let at = (cascade * OCEAN_N + texel.y) * OCEAN_N + texel.x;
  // High and compressed at once, in standard deviations.
  let crest = F.crest[cascade];
  let breaking = crest.w * smoothstep(crest.z, crest.z + 0.5, crest.x * a.z - crest.y * (b.z + b.w));
  let cover = max(foam[at] * F.foamDecay, breaking);
  foam[at] = cover;

  textureStore(displacementOut, texel, cascade, vec4f(chop * a.x, a.z, chop * a.y, fold));
  textureStore(slopeOut, texel, cascade, vec4f(slope, slope * slope));
  textureStore(slopeOut, texel, OCEAN_CASCADES + cascade, vec4f(slope.x * slope.y, fold, cover, a.z));
}

@compute @workgroup_size(OCEAN_LANES)
fn columns(@builtin(local_invocation_index) j: u32, @builtin(workgroup_id) group: vec3u) {
  let column = group.x;
  let cascade = group.y;
  var q: Quad;
  for (var r = 0u; r < 4u; r++) {
    let at = ((cascade * OCEAN_N + column) * OCEAN_N + j + r * OCEAN_LANES) * 2u;
    q.a[r] = work[at];
    q.b[r] = work[at + 1u];
  }
  transform_line(j, &q);
  for (var r = 0u; r < 4u; r++) {
    assemble(vec2u(column, j + r * OCEAN_LANES), cascade, q.a[r], q.b[r]);
  }
}
