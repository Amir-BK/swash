// Shallow water on a staggered grid after Stelling & Duinmeijer (2003):
// momentum conserving upwind advection, upwinded face depth, explicit pressure.
// Handles bores, run-up and drying without special cases.
//
// state: x = depth h, y = velocity through the +x face, z = velocity through the +z face,
//        w = effective bed (sand plus immersed rock thickness, or the top of a grounded foot)
// Requires WORLD_WGSL (app/contracts.ts), LongWaves.wgsl and SEA_WGSL (ocean/seaSample.ts).

const DRY = 0.0004;
// Metres per second that a film or a puddle on a stone dries up: a film that is too thin to run off is gone
// within seconds, a puddle in a hollow of the stone within a minute or two.
const STONE_DRYING = 0.00005;
// Courant number of the gravity waves above which the momentum step lets them run slower than they should: the
// forward-backward scheme on this grid holds up to 1/sqrt(2). The time step (Water.ts) keeps every wave below 0.62 of a
// cell; only water deeper than the step was made for meets this, for the frame or two until the step has followed.
const WAVE_COURANT = 0.66;
// Cells per step that the flow may cross at most: in thin water as much as the swash needs, in deep water less. Deep
// water running at the old limit of 0.45, as a flood of a large water orb does, piled its fronts up into walls one cell
// wide and 10 to 30 m high; at 0.3 they stay smooth. The time step follows the fastest deep water (Water.ts), so that
// this limit only holds for the frame or two until it has.
const FLOW_COURANT_THIN = 0.45;
const FLOW_COURANT_DEEP = 0.3;
fn deep_share(h: f32) -> f32 { return smoothstep(0.6, 1.5, h); }

fn load_state(t: texture_2d<f32>, i: vec2i) -> vec4f {
  return textureLoad(t, clamp(i, vec2i(0), vec2i(textureDimensions(t)) - 1), 0);
}

// Depth that can actually pass a face, taken from the upstream side.
fn face_depth(a: vec4f, b: vec4f, vel: f32) -> f32 {
  let bed = max(a.w, b.w);
  let za = a.x + a.w;
  let zb = b.x + b.w;
  let up = select(select(max(za, zb), zb, vel < 0.0), za, vel > 0.0);
  return max(up - bed, 0.0);
}

// Gravity on the face between two cells: the true one, except where the water there is so deep that its waves would
// cross more than WAVE_COURANT of a cell in a step. There they run as fast as the step allows instead of blowing up.
fn face_gravity(a: vec4f, b: vec4f, k: f32) -> f32 {
  let h = max(max(a.x + a.w, b.x + b.w) - max(a.w, b.w), 1e-4);
  return min(P.g, WAVE_COURANT * WAVE_COURANT / (k * k * h));
}

// Neither a NaN nor an infinity: whatever number the hardware gives, these have all bits of the exponent set.
fn finite(x: f32) -> bool { return (bitcast<u32>(x) & 0x7f800000u) != 0x7f800000u; }

fn cell_position(i: vec2i, dx: f32, n: f32) -> vec2f {
  return (vec2f(i) + 0.5 - 0.5 * n) * dx;
}

// ---------------------------------------------------------------------------
// Once per frame: new bed, objects pressing on the water, user impulses
// ---------------------------------------------------------------------------
@group(0) @binding(0) var<uniform> P: WaterParams;
@group(0) @binding(1) var S0: texture_2d<f32>;
@group(0) @binding(2) var S1: texture_storage_2d<rgba32float, write>;
@group(0) @binding(3) var sandHeight: texture_2d<f32>;
@group(0) @binding(4) var solids: texture_2d<f32>;
@group(0) @binding(5) var loadOut: texture_storage_2d<r32float, write>;
@group(0) @binding(6) var linearClamp: sampler;
@group(0) @binding(7) var<uniform> I: Impulses;
@group(0) @binding(8) var loadIn: texture_2d<f32>;
@group(0) @binding(9) var<uniform> U: SwellParams;
@group(0) @binding(10) var seepage: texture_2d<f32>; // m/s, positive = ground water rising out of the sand
@group(0) @binding(11) var<uniform> Q: Sources;
// Cumulative books that wrap around: 0 taken and 1 added by the bucket's sources in micro litres; 2 taken by the water
// orb's in units of 10 micro litres and 3 added in millilitres. The orb moves cubic metres in a frame, within which a
// book in micro litres would wrap (at 4.3 m³); a whole millilitre per cell would cut off most of a gentle draw where
// the cells are small (0.8 mm of depth on 3.5 cm cells). Ten micro litres wrap at 43 m³, far above a frame's draw.
// 4: the deepest water of this frame in metres and 5: the fastest flow in deep water (deep_share) in m/s, as the bits
// of an f32 (they sort like the numbers when positive); cleared every frame, the time step follows them (Water.ts).
// 6 and 7 unused.
@group(0) @binding(12) var<storage, read_write> ledger: array<atomic<u32>, 8>;
var<workgroup> deepestHere: atomic<u32>;
var<workgroup> fastestHere: atomic<u32>;

// Weight of a cell in a source, zero at the edge of its footprint. Water.ts sums the same weights.
fn source_weight(r2: f32) -> f32 { return max(exp(-r2) - 0.0024787522, 0.0); }

fn sand_at(i: vec2i, n: vec2f) -> f32 {
  return textureSampleLevel(sandHeight, linearClamp, (vec2f(i) + 0.5) / n, 0.0).x;
}

@compute @workgroup_size(8, 8)
fn prepare(@builtin(global_invocation_id) gid: vec3u, @builtin(local_invocation_index) li: u32) {
  let i = vec2i(gid.xy);
  let n = vec2f(textureDimensions(S0));
  var s = textureLoad(S0, i, 0);
  let sand = sand_at(i, n);
  let solid = textureLoad(solids, i, 0); // top, resting top, negated moving bottom, bottom
  let oldPress = textureLoad(loadIn, i, 0).x;
  let previous = s.w + oldPress;

  // Contact belongs to a column, not to the whole rigid body. Closing the
  // space under an overhang when the body came to rest lifted all the water
  // there up the flank. Only the immersed thickness displaces water in a
  // gap. Include it in the bed so face_depth sees the same head as gravity:
  // excess water in a pocket can spill over the lip and drain.
  let level = select(previous + s.x, P.seaLevel, P.reset != 0u);
  var bed = sand;
  var press = 0.0;
  if (solid.y > sand + 0.01) {
    if (touches_bed(solid.w, sand)) {
      bed = solid.y;
    } else {
      bed += max(min(solid.y, level) - solid.w, 0.0);
    }
  }
  if (solid.x > max(solid.y, sand) + 0.01) {
    let bottom = -solid.z;
    if (touches_bed(bottom, bed)) {
      bed = solid.x;
    } else if (s.x > DRY || oldPress > 0.0 || P.reset != 0u) {
      // Floating, falling or carried: the submerged part lifts the pressure head.
      press = clamp(min(solid.x, level) - max(bottom, solid.y), 0.0, 3.0);
    }
  }
  // A column has only one bed. Where an immersed overhang raises it,
  // use stone drying even over sand so seepage cannot feed the sheet above.
  let stone = bed > sand;
  if (P.reset != 0u) {
    s = vec4f(max(P.seaLevel - bed - press, 0.0), 0.0, 0.0, bed);
  } else {
    let rate = 5.0 * P.frameDt;
    if ((stone && s.x > DRY) || press > 0.0 || oldPress > 0.0) {
      // The same solid displaces water first as a pressure load, then as raised bed.
      // Transfer the head already there on contact. Starting the bed at the sand
      // again would open a hole the height of the boulder, then fill it a second time.
      let change = bed + press - previous;
      var head = bed + press;
      if (abs(change) > DRY) {
        // A depth-averaged column cannot follow every edge that crosses a cell in
        // one frame. Spread changes (also the trailing edge) over the time a gravity
        // wave takes to cross one water depth, h / sqrt(g h). Leave water mass alone.
        let depth = max(s.x + previous - sand, P.dx);
        let follow = 1.0 - exp(-P.frameDt * sqrt(P.g / depth));
        head = previous + clamp(follow * change, -rate, rate);
      }
      if (stone) { bed = max(sand, min(bed, head)); }
      press = max(0.0, head - bed);
    } else {
      bed = clamp(bed, s.w - 20.0 * rate, s.w + rate);
    }
    s.w = bed;
  }

  // Water on a stone does not reach the sand below it: it runs off, and what is left in a thin film or a
  // hollow of the stone dries up, without the ground water that wells up through the sand around it.
  if (stone) {
    s.x = max(s.x - STONE_DRYING * P.frameDt * P.seep * (1.0 - smoothstep(0.005, 0.01, s.x)), 0.0);
  } else {
    s.x = max(s.x + textureSampleLevel(seepage, linearClamp, (vec2f(i) + 0.5) / n, 0.0).x * P.frameDt * P.seep, 0.0);
  }

  let p = cell_position(i, P.dx, n.x);
  for (var k = 0u; k < I.count; k++) {
    let a = I.item[k * 2u];      // x, z, radius, lift
    let b = I.item[k * 2u + 1u]; // push x, push z, radial push, foam
    let d = p - a.xy;
    let r2 = dot(d, d) / max(a.z * a.z, 1e-4);
    if (r2 < 6.0 && s.x > 0.002) {
      let w = exp(-r2);
      s.x = max(s.x + a.w * w * min(1.0, s.x / 0.05), 0.0);
      let push = (b.xy + normalize(d + 1e-5) * b.z * sqrt(r2)) * w;
      s.y += push.x;
      s.z += push.y;
    }
  }

  // Sources pour water onto any cell, dry or wet, or take it away, never more than is there.
  // The centre depth comes with the exact sum of the weights, so the volume is met.
  let area = P.dx * P.dx;
  for (var k = 0u; k < Q.count; k++) {
    let a = Q.item[k * 2u];      // x, z, radius, metres in the centre (negative takes)
    let b = Q.item[k * 2u + 1u]; // velocity of the water that arrives, x and z; the book it is written in
    let d = p - a.xy;
    let w = source_weight(dot(d, d) / max(a.z * a.z, 1e-6));
    if (w <= 0.0) { continue; }
    let orb = b.z > 0.5;
    let book = select(0u, 2u, orb);
    let want = a.w * w;
    let unit = area * select(1.0e9, select(1.0e8, 1.0e6, want > 0.0), orb);
    if (want > 0.0) {
      // What arrives brings its momentum along.
      let share = want / max(s.x + want, 1e-6);
      s.y = mix(s.y, b.x, share);
      s.z = mix(s.z, b.y, share);
      s.x += want;
      atomicAdd(&ledger[book + 1u], u32(round(want * unit)));
    } else {
      // Booked in whole units and taken exactly as booked.
      let took = u32(floor(min(-want, s.x) * unit));
      s.x = max(s.x - f32(took) / unit, 0.0);
      atomicAdd(&ledger[book], took);
    }
  }
  // A cell whose numbers broke, however it came to that, is still water again rather than the seed of a blow-up.
  if (!(finite(s.x) && finite(s.y) && finite(s.z))) { s = vec4f(max(P.seaLevel - s.w, 0.0), 0.0, 0.0, s.w); }
  textureStore(S1, i, s);
  textureStore(loadOut, i, vec4f(press, 0.0, 0.0, 0.0));

  // The deepest water and the fastest deep flow, per workgroup first and then once into the book.
  let fast = max(abs(s.y), abs(s.z)) * deep_share(s.x);
  atomicMax(&deepestHere, select(0u, bitcast<u32>(s.x), s.x > 0.0));
  atomicMax(&fastestHere, select(0u, bitcast<u32>(fast), fast > 0.0));
  workgroupBarrier();
  if (li == 0u) {
    atomicMax(&ledger[4], atomicLoad(&deepestHere));
    atomicMax(&ledger[5], atomicLoad(&fastestHere));
  }
}

// ---------------------------------------------------------------------------
// Momentum
// ---------------------------------------------------------------------------
@compute @workgroup_size(8, 8)
fn momentum(@builtin(global_invocation_id) gid: vec3u) {
  let i = vec2i(gid.xy);
  let C = load_state(S0, i);
  let E = load_state(S0, i + vec2i(1, 0));
  let W = load_state(S0, i + vec2i(-1, 0));
  let S = load_state(S0, i + vec2i(0, 1));
  let N = load_state(S0, i + vec2i(0, -1));

  if (C.x + E.x + S.x < DRY) {
    textureStore(S1, i, vec4f(C.x, 0.0, 0.0, C.w));
    return;
  }

  let EE = load_state(S0, i + vec2i(2, 0));
  let SS = load_state(S0, i + vec2i(0, 2));
  let SE = load_state(S0, i + vec2i(1, 1));
  let NE = load_state(S0, i + vec2i(1, -1));
  let SW = load_state(S0, i + vec2i(-1, 1));

  let k = P.dt / P.dx;
  let headC = C.x + C.w + textureLoad(loadIn, i, 0).x;

  // Volume fluxes through the faces around both velocity points.
  let qxW = face_depth(W, C, W.y) * W.y;
  let hE = face_depth(C, E, C.y);
  let qxC = hE * C.y;
  let qxE = face_depth(E, EE, E.y) * E.y;
  let qzN = face_depth(N, C, N.z) * N.z;
  let hS = face_depth(C, S, C.z);
  let qzC = hS * C.z;
  let qzS = face_depth(S, SS, S.z) * S.z;
  let qzE = face_depth(E, SE, E.z) * E.z;
  let qzNE = face_depth(NE, E, NE.z) * NE.z;
  let qxS = face_depth(S, SE, S.y) * S.y;
  let qxSW = face_depth(SW, S, SW.y) * SW.y;

  // Shallow water theory lets short waves run as fast as long ones, up to four times too fast,
  // and nothing here would ever stop them: the surface jitters. A viscosity that acts on
  // converging flow alone takes them out. Swell, bores and currents do not notice it.
  let calm = min(P.calm, 0.07 * P.dx * P.dx / P.dt) * P.dt / (P.dx * P.dx);
  let outC = qxC - qxW + qzC - qzN;
  let outE = qxE - qxC + qzE - qzNE;
  let outS = qxS - qxSW + qzS - qzC;

  var u = 0.0;
  if (hE > DRY) {
    let hm = max(0.5 * (C.x + E.x), 0.5 * hE);
    let a = 0.5 * (qxW + qxC);
    let b = 0.5 * (qxC + qxE);
    let c = 0.5 * (qzN + qzNE);
    let d = 0.5 * (qzC + qzE);
    let adv = max(a, 0.0) * (C.y - W.y) + min(b, 0.0) * (E.y - C.y)
            + max(c, 0.0) * (C.y - N.y) + min(d, 0.0) * (S.y - C.y);
    let headE = E.x + E.w + load_state(loadIn, i + vec2i(1, 0)).x;
    u = C.y - k * adv / max(hm, 0.004) - face_gravity(C, E, k) * k * (headE - headC) + calm * smoothstep(0.015, 0.12, min(C.x, E.x)) * (outE - outC) / max(hm, 0.004);
    let vm = 0.25 * (C.z + E.z + N.z + NE.z);
    let speed = sqrt(u * u + vm * vm);
    let hf = max(hm, 0.002);
    u /= 1.0 + P.dt * (P.g * P.manning * P.manning * speed / pow(hf, 4.0 / 3.0) + 3.0e-6 / (hf * hf));
    let cap = min(mix(FLOW_COURANT_THIN, FLOW_COURANT_DEEP, deep_share(hf)) / k, 3.2 * sqrt(P.g * (hf + 0.02)));
    u = clamp(u, -cap, cap);
  }
  var v = 0.0;
  if (hS > DRY) {
    let hm = max(0.5 * (C.x + S.x), 0.5 * hS);
    let a = 0.5 * (qzN + qzC);
    let b = 0.5 * (qzC + qzS);
    let c = 0.5 * (qxW + qxSW);
    let d = 0.5 * (qxC + qxS);
    let adv = max(a, 0.0) * (C.z - N.z) + min(b, 0.0) * (S.z - C.z)
            + max(c, 0.0) * (C.z - W.z) + min(d, 0.0) * (E.z - C.z);
    let headS = S.x + S.w + load_state(loadIn, i + vec2i(0, 1)).x;
    v = C.z - k * adv / max(hm, 0.004) - face_gravity(C, S, k) * k * (headS - headC) + calm * smoothstep(0.015, 0.12, min(C.x, S.x)) * (outS - outC) / max(hm, 0.004);
    let um = 0.25 * (C.y + S.y + W.y + SW.y);
    let speed = sqrt(v * v + um * um);
    let hf = max(hm, 0.002);
    v /= 1.0 + P.dt * (P.g * P.manning * P.manning * speed / pow(hf, 4.0 / 3.0) + 3.0e-6 / (hf * hf));
    let cap = min(mix(FLOW_COURANT_THIN, FLOW_COURANT_DEEP, deep_share(hf)) / k, 3.2 * sqrt(P.g * (hf + 0.02)));
    v = clamp(v, -cap, cap);
  }
  let edge = vec2i(textureDimensions(S0)) - 1;
  if (i.x >= edge.x) { u = 0.0; }
  if (i.y >= edge.y) { v = 0.0; }
  textureStore(S1, i, vec4f(C.x, u, v, C.w));
}

// ---------------------------------------------------------------------------
// Continuity, swell forcing at the rim
// ---------------------------------------------------------------------------
@compute @workgroup_size(8, 8)
fn continuity(@builtin(global_invocation_id) gid: vec3u) {
  let i = vec2i(gid.xy);
  let n = vec2i(textureDimensions(S0));
  let C = load_state(S0, i);
  let E = load_state(S0, i + vec2i(1, 0));
  let S = load_state(S0, i + vec2i(0, 1));
  var W = load_state(S0, i + vec2i(-1, 0));
  var N = load_state(S0, i + vec2i(0, -1));
  if (i.x == 0) { W.y = 0.0; }
  if (i.y == 0) { N.z = 0.0; }

  let out = face_depth(C, E, C.y) * C.y - face_depth(W, C, W.y) * W.y
          + face_depth(C, S, C.z) * C.z - face_depth(N, C, N.z) * N.z;
  var s = C;
  s.x = max(C.x - P.dt / P.dx * out, 0.0);

  // Relaxation zone: the rim follows the swell, the same as the open sea outside, and swallows
  // outgoing waves. Only where it is sea: where a beach runs across the rim (the lagoon's), forcing the
  // sea's level onto the sand laid a sheet of water along the rim.
  let p = cell_position(i, P.dx, f32(n.x));
  let e = 0.5 * P.dx * f32(n.x) - max(abs(p.x), abs(p.y));
  if (e < P.rim) {
    let q = 1.0 - e / P.rim;
    let f = (1.0 - exp(-P.dt * 14.0 * q * q)) * smoothstep(0.1, 0.6, P.seaLevel - C.w);
    let w = sea_at(p, 0.0);
    s.x = mix(s.x, max(P.seaLevel + w.height - s.w, 0.0), f);
    s.y = mix(s.y, w.velocity.x, f);
    s.z = mix(s.z, w.velocity.y, f);
  }
  textureStore(S1, i, s);
}
