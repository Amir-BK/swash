/**
 * The swell in WGSL, one function for the rim of the shallow water solver (continuity in sim/water.wgsl)
 * and for the open sea that the materials draw (render/materials/water.wgsl): sea_at(), with the cnoidal
 * profile, the wavenumber for a depth and the depth of the open sea. The shelter that land and reefs give
 * is the scene's: scene_shelter() of world/scenes, which every includer adds.
 *
 * Each side hands sea_at() the components through three accessors:
 *   sea_wave(i)    kx, kz, omega and the phase at the moment drawn,
 *   sea_amp(i)     amplitude times the swell gain, velocity factor c / h, direction x and z,
 *   sea_heading()  travel direction of the swell.
 * The solver reads them from the uniform of LongWaves.stage() (LongWaves.wgsl), the materials from Frame
 * slots (render/common.wgsl). LongWaves.pack() fills both and forms the phases in double precision.
 * Requires WORLD_WGSL from app/contracts.ts.
 */
import { GRAVITY } from '../app/contracts.ts';
import { SWELL_COUNT, SWELL_PEAK } from './longwaves.ts';

export const SEA_WGSL = /* wgsl */ `
// Distance from the simulated square, zero inside.
fn square_distance(xz: vec2f) -> f32 {
  return length(max(abs(xz) - vec2f(0.5 * DOMAIN_SIZE), vec2f(0.0)));
}

// Depth of the open sea r metres beyond the simulated square: the shelf, falling to FAR_DEPTH within
// 150 m. At the rim it meets the floor inside (shaders/island.wgsl), which reaches the shelf all round.
fn sea_depth_far(r: f32) -> f32 {
  return SHELF_DEPTH + (FAR_DEPTH - SHELF_DEPTH) * smoothstep(0.0, 150.0, r);
}

// Wavenumber of a wave of angular frequency w in water d deep, from w^2 = g k tanh(k d): two steps of
// Newton's method from the estimate of Fenton and McKee (1990), which is within 1.6 %, leave less than
// 1e-8. wavenumber() in ocean/longwaves.ts solves the same on the CPU.
fn sea_wavenumber(w: f32, d: f32) -> f32 {
  let w2 = w * w;
  let deep = w2 / ${GRAVITY};
  var k = deep / pow(tanh(pow(deep * d, 0.75)), 0.6666667);
  for (var i = 0; i < 2; i++) {
    let t = tanh(k * d);
    k -= (${GRAVITY} * k * t - w2) / (${GRAVITY} * (t + k * d * (1.0 - t * t)));
  }
  return k;
}

// The cnoidal profile, swellShape() in ocean/longwaves.ts: the weights of the six harmonics for a wave of
// crest-to-trough height \`height\` and wavenumber k in water \`depth\` deep, scaled so that crest minus
// trough stays \`height\`. The nome q follows from the Ursell number, capped at SWELL_PEAK.
struct SwellShape { a: vec3f, b: vec3f }
fn swell_shape(height: f32, k: f32, depth: f32) -> SwellShape {
  let L = 6.2831853 / k;
  let ursell = height * L * L / (depth * depth * depth);
  let q = min(mix(ursell / 210.0, exp(-19.7392088 / sqrt(3.0 * max(ursell, 1e-6))), smoothstep(10.0, 40.0, ursell)), ${SWELL_PEAK});
  let q2 = q * q;
  let q3 = q2 * q;
  let q4 = q2 * q2;
  let q5 = q4 * q;
  let q6 = q3 * q3;
  // n q^(n-1) (1 - q^2) / (1 - q^2n), relative to the first harmonic.
  let s = 1.0 - q2;
  let a = vec3f(1.0, 2.0 * q * s / (1.0 - q4), 3.0 * q2 * s / (1.0 - q6));
  let b = vec3f(4.0 * q3 * s / (1.0 - q4 * q4), 5.0 * q4 * s / (1.0 - q5 * q5), 6.0 * q5 * s / (1.0 - q6 * q6));
  let odd = a.x + a.z + b.y;
  return SwellShape(a / odd, b / odd);
}

struct SeaSample {
  height: f32,     // elevation above the still sea level
  slope: vec2f,    // of the elevation along x and z, as far as the footprint keeps it
  lost: f32,       // slope variance lost to the footprint
  velocity: vec2f, // depth-mean velocity along x and z
}

// The sea at xz, seen with a footprint of \`footprint\` metres (0 for the solver). The swell components
// are summed into one wave with a local amplitude and phase, which gets the cnoidal profile: peaked
// crests, flat troughs. Every harmonic fades once the footprint can no longer hold it. The lower waves
// in the lee of the cay are also rounder. Beyond the square the water deepens and the swell is what it
// was before it came onto the shelf: longer, lower and rounder, until little of it shows at the horizon.
// Height and shape follow the depth all round. The crests also draw apart, but only out in front of the
// beach, where the depth changes along z alone and the phase can follow it smoothly (WKB, with the
// wavenumber ratio of the carrying wave for all components). The carrying wave is component 0, the
// groundswell at the peak period (ocean/longwaves.ts), with most of the energy. Inside the square all of
// this is the shelf swell of the solver's rim.
fn sea_at(xz: vec2f, footprint: f32) -> SeaSample {
  let w0 = sea_wave(0);
  var gain = scene_shelter(xz, sea_heading());
  var depth = SHELF_DEPTH;
  var ratio = 1.0;
  var rho = 1.0;
  var stretch = 0.0;
  let r = square_distance(xz);
  if (r > 0.0) {
    // In deeper water the carrying wave's wavenumber falls from k0 to kd, and its height with the
    // group velocity: the energy flux stays, so H goes as cg^-1/2.
    let k0 = sea_wavenumber(w0.z, SHELF_DEPTH);
    depth = sea_depth_far(r);
    let kd = sea_wavenumber(w0.z, depth);
    let n0 = 0.5 + k0 * SHELF_DEPTH / sinh(2.0 * k0 * SHELF_DEPTH);
    let nd = 0.5 + kd * depth / sinh(2.0 * kd * depth);
    gain *= sqrt(kd * n0 / (k0 * nd));
    ratio = kd / k0;
    // In front of the beach z is stretched into a phase coordinate that runs rho times as fast.
    let out = max(-0.5 * DOMAIN_SIZE - xz.y, 0.0);
    if (out > 0.0) {
      let span = min(out, 150.0);
      for (var j = 0; j < 8; j++) {
        stretch += 1.0 - sea_wavenumber(w0.z, sea_depth_far((f32(j) + 0.5) * span / 8.0)) / k0;
      }
      rho = sea_wavenumber(w0.z, sea_depth_far(out)) / k0;
      stretch = stretch * span / 8.0 + (out - span) * (1.0 - rho);
    }
  }
  let p = vec2f(xz.x, xz.y + stretch);

  let f2 = footprint * footprint;
  var z = vec2f(0.0);    // sum of a e^(i phase)
  var zx = vec2f(0.0);   // and its derivatives along x and z
  var zz = vec2f(0.0);
  var lin = vec3f(0.0);  // the plain sum as far as the footprint keeps it: elevation, slope x, slope z
  var lost = 0.0;
  var vel = vec2f(0.0);  // and its velocity
  for (var i = 0; i < ${SWELL_COUNT}; i++) {
    let w = sea_wave(i);
    let a = sea_amp(i);
    let kv = vec2f(w.x, rho * w.y);
    let k2 = dot(kv, kv);
    let keep = exp(-0.5 * k2 * f2);
    let phase = dot(w.xy, p) + w.w;
    let e = a.x * vec2f(cos(phase), sin(phase));
    z += e;
    zx += kv.x * vec2f(-e.y, e.x);
    zz += kv.y * vec2f(-e.y, e.x);
    lin += vec3f(e.x, -e.y * kv) * keep;
    lost += 0.5 * a.x * a.x * k2 * (1.0 - keep * keep);
    vel += (e.x * keep * a.y) * a.zw;
  }
  let A = length(z);
  if (A < 1e-6) { return SeaSample(lin.x * gain, lin.yz * gain, lost * gain * gain, vel * gain); }
  // The shape takes the wavenumber of the solver at the rim, scaled with the depth.
  let shape = swell_shape(2.0 * A * gain, length(w0.xy) * ratio, depth);
  let c = z / A;
  let dA = vec2f(dot(c, zx), dot(c, zz));
  let dPhase = vec2f(c.x * zx.y - c.y * zx.x, c.x * zz.y - c.y * zz.x) / A;
  var weight = array<f32, 5>(shape.a.y, shape.a.z, shape.b.x, shape.b.y, shape.b.z);
  var s = vec4f(lin, lost * shape.a.x) * vec4f(shape.a.x, shape.a.x, shape.a.x, shape.a.x);
  // Harmonic n keeps exp(-n^2 kc^2 f^2 / 2) of itself, kc the drawn wavenumber of the carrying wave.
  let kc = length(vec2f(w0.x, rho * w0.y));
  let e1 = exp(-0.5 * kc * kc * f2);
  let e2 = e1 * e1;
  var keep = e2 * e2;
  var rise = keep * e1;
  var h = vec2f(c.x * c.x - c.y * c.y, 2.0 * c.x * c.y);
  for (var j = 0; j < 5; j++) {
    let n = f32(j + 2);
    let wn = weight[j];
    s += vec4f(A * h.x, dA * h.x - n * A * h.y * dPhase, 0.0) * (wn * keep);
    s.w += 0.5 * (A * wn) * (A * wn) * n * n * kc * kc * (1.0 - keep * keep);
    h = vec2f(h.x * c.x - h.y * c.y, h.y * c.x + h.x * c.y);
    keep *= rise;
    rise *= e2;
  }
  // Bound harmonics travel with the local wave, so their water moves with it: along the gradient of the
  // local phase. Where the components all but cancel, that gradient has no clear direction; there they
  // take the heading of the swell.
  let a0 = sea_amp(0);
  let kd = length(dPhase);
  let along = select(sea_heading(), dPhase / max(kd, 1e-6), kd > 0.5 * kc && kd < 2.0 * kc);
  let v = shape.a.x * vel + (s.x - shape.a.x * lin.x) * a0.y * along;
  return SeaSample(s.x * gain, s.yz * gain, s.w * gain * gain, v * gain);
}
`;
