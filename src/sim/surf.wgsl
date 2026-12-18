// Once per frame after the solver: breaking, foam, drifting material
// coordinates and the surface that gets rendered.
//
// The drawn surface takes four steps. compose smooths the solver's level lightly and hangs a
// membrane inside exposed stones. The solver captures a bore as a step one or two cells wide, a wall of
// glass: compose also notes the steep drops per block of cells, spread finds the fronts among them
// and marks where their faces go, and faces cuts the high side of each front back into a face whose
// width follows its height. On breaking waves a turbulent roller travels with the jump. faces
// writes its local intensity alongside the slopes, and the first mip, reduce the mips the mesh
// needs far away. foam then sheds foam from that roller into the current.
// None of the faces feed back into the solver, which never reads the drawn surface.

@group(0) @binding(0) var<uniform> P: WaterParams;
@group(0) @binding(1) var S: texture_2d<f32>;
@group(0) @binding(2) var foam0: texture_2d<f32>;
@group(0) @binding(3) var foam1: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var drift0: texture_2d<f32>;
@group(0) @binding(5) var drift1: texture_storage_2d<rgba32float, write>;
@group(0) @binding(6) var flowOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var linearClamp: sampler;
@group(0) @binding(8) var<uniform> I: Impulses;
@group(0) @binding(9) var sandHeight: texture_2d<f32>;
@group(0) @binding(10) var load: texture_2d<f32>;
@group(0) @binding(11) var surfOut: texture_storage_2d<rg32float, write>;
@group(0) @binding(12) var slopeIn: texture_2d<f32>;
@group(0) @binding(13) var slopeOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(14) var surfOld: texture_2d<f32>;
@group(0) @binding(15) var baseOut: texture_storage_2d<rg32float, write>;
@group(0) @binding(16) var base: texture_2d<f32>;
@group(0) @binding(17) var frontOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(18) var frontIn: texture_2d<f32>;
@group(0) @binding(19) var zoneOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(20) var zone: texture_2d<f32>;
@group(0) @binding(21) var mipIn: texture_2d<f32>;
@group(0) @binding(22) var mipOut: texture_storage_2d<rg32float, write>;
@group(0) @binding(23) var zonePrev: texture_2d<f32>;
@group(0) @binding(24) var raftIn: texture_2d<f32>;
@group(0) @binding(25) var raftOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(26) var flowIn: texture_2d<f32>;
@group(0) @binding(27) var damp0: texture_2d<f32>;
@group(0) @binding(28) var damp1: texture_storage_2d<r32float, write>;
@group(0) @binding(29) var rollerPrev: texture_2d<f32>;
@group(0) @binding(30) var rollerOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(31) var roller: texture_2d<f32>;

const DRY = 0.0004;
const STONE_FILM = 0.004;
// Cells per block of the raft velocity; set per quality so that a block is about 37 cm.
override RAFT_BLOCK: u32 = 8u;

fn at(i: vec2i) -> vec4f { return textureLoad(S, clamp(i, vec2i(0), vec2i(textureDimensions(S)) - 1), 0); }

fn face_depth(a: vec4f, b: vec4f, vel: f32) -> f32 {
  let bed = max(a.w, b.w);
  let za = a.x + a.w;
  let zb = b.x + b.w;
  let up = select(select(max(za, zb), zb, vel < 0.0), za, vel > 0.0);
  return max(up - bed, 0.0);
}

// Catmull-Rom in nine bilinear taps keeps foam crisp while it travels.
fn sample_sharp(t: texture_2d<f32>, uv: vec2f, size: vec2f) -> vec4f {
  let p = uv * size - 0.5;
  let i = floor(p);
  let f = p - i;
  let w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  let w3 = f * f * (-0.5 + 0.5 * f);
  let w12 = w1 + w2;
  let a = (i - 0.5) / size;
  let b = (i + 0.5 + w2 / w12) / size;
  let c = (i + 2.5) / size;
  var r = textureSampleLevel(t, linearClamp, vec2f(a.x, a.y), 0.0) * w0.x * w0.y;
  r += textureSampleLevel(t, linearClamp, vec2f(b.x, a.y), 0.0) * w12.x * w0.y;
  r += textureSampleLevel(t, linearClamp, vec2f(c.x, a.y), 0.0) * w3.x * w0.y;
  r += textureSampleLevel(t, linearClamp, vec2f(a.x, b.y), 0.0) * w0.x * w12.y;
  r += textureSampleLevel(t, linearClamp, vec2f(b.x, b.y), 0.0) * w12.x * w12.y;
  r += textureSampleLevel(t, linearClamp, vec2f(c.x, b.y), 0.0) * w3.x * w12.y;
  r += textureSampleLevel(t, linearClamp, vec2f(a.x, c.y), 0.0) * w0.x * w3.y;
  r += textureSampleLevel(t, linearClamp, vec2f(b.x, c.y), 0.0) * w12.x * w3.y;
  r += textureSampleLevel(t, linearClamp, vec2f(c.x, c.y), 0.0) * w3.x * w3.y;
  return r;
}

var<workgroup> foam_line: array<f32, 100>; // 10 x 10 tile of foam0.w

@compute @workgroup_size(8, 8)
fn foam(@builtin(global_invocation_id) gid: vec3u, @builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) local: vec3u, @builtin(local_invocation_index) lid: u32) {
  let i = vec2i(gid.xy);
  let size = vec2f(textureDimensions(S));
  let edge = vec2i(size) - 1;
  let baseLine = vec2i(wid.xy * 8u) - 1;
  for (var k = lid; k < 100u; k += 64u) {
    let q = clamp(baseLine + vec2i(i32(k % 10u), i32(k / 10u)), vec2i(0), edge);
    foam_line[k] = textureLoad(foam0, q, 0).w;
  }
  workgroupBarrier();
  let C = at(i);
  let E = at(i + vec2i(1, 0));
  let W = at(i + vec2i(-1, 0));
  let So = at(i + vec2i(0, 1));
  let No = at(i + vec2i(0, -1));
  let uv = (vec2f(i) + 0.5) / size;
  let dt = P.frameDt;

  let vel = 0.5 * vec2f(W.y + C.y, No.z + C.z);
  let h = C.x;
  let speed = length(vel);

  // Rate of rise of the surface compared with the local wave speed tells bores from swell.
  let rise = -(face_depth(C, E, C.y) * C.y - face_depth(W, C, W.y) * W.y
             + face_depth(C, So, C.z) * C.z - face_depth(No, C, No.z) * No.z) / P.dx;
  let celerity = sqrt(P.g * max(h, 0.03));
  let z = C.x + C.w;
  // Surface slope between wet cells only, so dry banks do not count as steep water.
  let zx = select(z, E.x + E.w, E.x > DRY) - select(z, W.x + W.w, W.x > DRY);
  let zz = select(z, So.x + So.w, So.x > DRY) - select(z, No.x + No.w, No.x > DRY);
  let steep = length(vec2f(zx, zz)) / (2.0 * P.dx);
  let breaking = smoothstep(0.10, 0.36, rise / celerity) * smoothstep(0.10, 0.34, steep) * smoothstep(0.004, 0.03, h);
  // Water thrown against something solid: only the velocity into the wall counts,
  // so a stone resting in a gentle current stays clean.
  let into = max(max(W.y, 0.0) * smoothstep(0.02, 0.10, E.w - z), max(-C.y, 0.0) * smoothstep(0.02, 0.10, W.w - z))
           + max(max(No.z, 0.0) * smoothstep(0.02, 0.10, So.w - z), max(-C.z, 0.0) * smoothstep(0.02, 0.10, No.w - z));
  let slam = smoothstep(0.45, 1.6, into) * smoothstep(0.01, 0.05, h);
  // The advancing wet edge.
  let dryNear = f32(E.x < DRY) + f32(W.x < DRY) + f32(So.x < DRY) + f32(No.x < DRY);
  let tip = select(0.0, smoothstep(0.25, 0.9, speed), dryNear > 0.5 && h > DRY && rise > 0.0);

  let surface = vel * (1.0 + 0.12 * breaking);
  let back = uv - surface * dt / (P.dx * size);
  var f = max(sample_sharp(foam0, back, size), vec4f(0.0));

  // Floating foam gathers where the flow converges.
  let div = (C.y - W.y + C.z - No.z) / P.dx;
  f.x *= 1.0 - clamp(div * dt, -0.10, 0.10) * smoothstep(0.0, 0.01, h);

  // The solver jump is only a few cells wide. On a bore, entrain air across the turning
  // face instead. Replenish towards the local capacity in about 50 ms, independent of cell
  // size and even when water keeps pace with the bore. Once shed, the foam just drifts
  // and decays. Weak ripples and the swash still make foam directly where the water rises.
  let face = textureLoad(slopeIn, i, 0).zw;
  var direct = breaking;
  var carry = vec2f(0.0);
  var follow = 0.0;
  if (face.y > 0.0 && h > DRY) {
    let roll = front_roller(uv);
    carry = roll.xy;
    direct *= 1.0 - smoothstep(0.0, 0.65, roll.z) * smoothstep(0.005, 0.06, h);
    let capacity = vec2f(1.1 * P.foamGain, 0.6) * face.x;
    let fill = max(capacity - f.xy, vec2f(0.0)) * (1.0 - exp(-dt / 0.05));
    f.x += fill.x;
    f.y += fill.y;
    follow = 0.85 * smoothstep(0.0, 0.45, face.x);
  }
  f.x += (direct * P.foamGain * 9.0 + slam * 2.2 + tip * 1.6) * dt;
  f.y += (direct * 5.0 + slam * 1.5) * dt;
  // Sand is stirred up where fast water meets a shallow bed.
  f.z += smoothstep(0.35, 1.5, speed) * smoothstep(0.6, 0.03, h) * smoothstep(DRY, 0.01, h) * 1.1 * dt;

  let p = (vec2f(i) + 0.5 - 0.5 * size) * P.dx;
  for (var k = 0u; k < I.count; k++) {
    let a = I.item[k * 2u];
    let b = I.item[k * 2u + 1u];
    let d = p - a.xy;
    let r2 = dot(d, d) / max(a.z * a.z, 1e-4);
    if (r2 < 6.0 && h > 0.002) { let w = exp(-r2); f.x += b.w * w; f.y += b.w * w * 0.7; }
  }

  // Thick foam collapses within a second or two, the lace it leaves behind lasts for several
  // waves. Residue on sand pops sooner than foam that floats.
  let pace = 5.5 / P.foamLife * mix(2.2, 1.0, smoothstep(0.0, 0.05, h));
  f.x = min(f.x, 2.0);
  f.x = f.x * exp(-dt * pace * (0.11 + 0.45 * f.x)) - 0.012 * dt;
  f.y = min(f.y, 1.5) * exp(-dt / 1.6);
  f.z = min(f.z, 1.0) * exp(-dt / mix(1.2, 5.0, smoothstep(0.02, 0.5, h)));
  f = max(f, vec4f(0.0));

  // w: how high solid things around here got wet. The surface plus the height to which
  // moving water climbs a wall; dries slowly from the top, spreads sideways, and is not
  // carried by the flow. Inside solids everything continues what is around them, so foam
  // and wetness reach the contact line.
  let ground = textureSampleLevel(sandHeight, linearClamp, uv, 0.0).x;
  let raw = textureLoad(base, i, 0).xy;
  let solid = raw.y < 0.0;
  let centre = (local.y + 1u) * 10u + (local.x + 1u);
  let line = (foam_line[centre - 11u] + foam_line[centre - 10u] + foam_line[centre - 9u]
            + foam_line[centre - 1u]  + foam_line[centre]       + foam_line[centre + 1u]
            + foam_line[centre + 9u]  + foam_line[centre + 10u] + foam_line[centre + 11u]) / 9.0;
  if (solid) {
    var around = vec4f(0.0);
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        let q = textureLoad(foam0, clamp(i + vec2i(x, y), vec2i(0), edge), 0);
        around += vec4f(q.xyz, 1.0) * select(0.02, 1.0, at(i + vec2i(x, y)).x > DRY);
      }
    }
    f = vec4f(around.xyz / around.w, line);
  } else {
    // Surface before the faces: the water climbs as high as the solver has it.
    let climb = min(speed * speed / (2.0 * P.g) * 2.0 + 0.35 * slam + 0.15 * breaking, 0.7);
    f.w = max(mix(foam_line[centre], line, 0.2) - 0.004 * dt, ground);
    if (raw.y > 0.004) { f.w = max(f.w, raw.x + climb); }
  }
  if (P.reset != 0u) { f.w = ground; }
  textureStore(foam1, i, f);
  textureStore(flowOut, i, vec4f(vel, max(breaking, 0.8 * slam), rise));

  // The pattern moves as a raft: with the water smoothed over a few decimetres, see foam_RAFT_FOLLOW.
  // Dry sand keeps its pattern, so foam stranded there stays as it lies. Stones and dry spots amid the
  // water go along with it, or their stale drift would draw the lace at their rim out into threads.
  let rf = front_smooth(raftIn, (vec2f(i) + 0.5) / (f32(RAFT_BLOCK) * vec2f(textureDimensions(raftIn))));
  let along = max(max(smoothstep(DRY, 0.004, h), f32(solid)), smoothstep(0.5, 0.9, rf.z)) * smoothstep(0.02, 0.1, rf.z);
  let raftVel = mix(surface, rf.xy / max(rf.z, 1e-3), foam_RAFT_FOLLOW * along);
  let drifting = mix(raftVel, carry, follow);
  let upstream = uv - drifting * dt / (P.dx * size);
  // Where the pattern is still drawn out, it slips (foam_drift_relax). Neighbours without water hold a
  // stale drift and stand in with the cell itself.
  let reach = foam_drift_reach(dt);
  let o = reach / (P.dx * size);
  let c = textureSampleLevel(drift0, linearClamp, upstream, 0.0);
  let pe = upstream + vec2f(o.x, 0.0);
  let pw = upstream - vec2f(o.x, 0.0);
  let ps = upstream + vec2f(0.0, o.y);
  let pn = upstream - vec2f(0.0, o.y);
  let de = mix(c, textureSampleLevel(drift0, linearClamp, pe, 0.0), smoothstep(DRY, 0.004, textureSampleLevel(S, linearClamp, pe, 0.0).x));
  let dw = mix(c, textureSampleLevel(drift0, linearClamp, pw, 0.0), smoothstep(DRY, 0.004, textureSampleLevel(S, linearClamp, pw, 0.0).x));
  let ds = mix(c, textureSampleLevel(drift0, linearClamp, ps, 0.0), smoothstep(DRY, 0.004, textureSampleLevel(S, linearClamp, ps, 0.0).x));
  let dn = mix(c, textureSampleLevel(drift0, linearClamp, pn, 0.0), smoothstep(DRY, 0.004, textureSampleLevel(S, linearClamp, pn, 0.0).x));
  let d = foam_drift_relax(c, de, dw, ds, dn, reach) + vec4f(drifting, drifting) * dt;
  // Every run starts on another piece of the pattern. Residue on the sand keeps its holes.
  textureStore(drift1, i, foam_drift_reset(d, P.driftReset, P.driftCycle, h < DRY && !solid && P.reset == 0u));
}

var<workgroup> raft_sums: array<vec3f, 100>;  // this workgroup's 8 x 8 blocks and one around

// Velocity of the foam raft per block of RAFT_BLOCK cells: the mean of the water's, weighted by how wet
// each cell is, then blurred over the blocks around. The drift in foam samples it as a cubic B-spline,
// which makes a smoothing over about 36 cm. Premultiplied (velocity * wet, wet), so blurring and
// sampling stay unbiased next to dry sand. Runs after foam on this frame's flow; foam reads it next frame.
@compute @workgroup_size(8, 8)
fn raft(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) local: vec3u, @builtin(local_invocation_index) lid: u32) {
  let cells = vec2i(textureDimensions(S));
  let blocks = vec2i(textureDimensions(raftOut));
  let side = i32(RAFT_BLOCK);
  let corner = vec2i(wid.xy * 8u) - 1;
  for (var k = lid; k < 100u; k += 64u) {
    let b = corner + vec2i(i32(k % 10u), i32(k / 10u));
    var sum = vec3f(0.0);
    if (all(b >= vec2i(0)) && all(b < blocks)) {
      for (var y = 0; y < side; y++) {
        for (var x = 0; x < side; x++) {
          let c = b * side + vec2i(x, y);
          if (any(c >= cells)) { continue; }
          let f = textureLoad(flowIn, c, 0);
          sum += vec3f(f.xy * (1.0 + 0.12 * f.z), 1.0) * smoothstep(DRY, 0.004, textureLoad(S, c, 0).x);
        }
      }
    }
    raft_sums[k] = sum / f32(side * side);
  }
  workgroupBarrier();
  let b = vec2i(wid.xy * 8u + local.xy);
  if (any(b >= blocks)) { return; }
  let m = (local.y + 1u) * 10u + local.x + 1u;
  let r = 0.25 * raft_sums[m] + 0.125 * (raft_sums[m - 1u] + raft_sums[m + 1u] + raft_sums[m - 10u] + raft_sums[m + 10u])
        + 0.0625 * (raft_sums[m - 11u] + raft_sums[m - 9u] + raft_sums[m + 9u] + raft_sums[m + 11u]);
  textureStore(raftOut, b, vec4f(r, 0.0));
}

// The solver raises the bed to the top of a grounded stone. A wave over that bed is
// still open water, including its level, breaking front and foam. Only an exposed
// part of the stone interrupts it. Leave a draining film to the wet rock material.
fn on_stone(s: vec4f, j: vec2i, size: vec2f) -> bool {
  return s.w > textureSampleLevel(sandHeight, linearClamp, (vec2f(j) + 0.5) / size, 0.0).x + 0.015;
}

fn exposed_stone(s: vec4f, j: vec2i, size: vec2f) -> bool {
  return s.x < STONE_FILM && on_stone(s, j, size);
}

var<workgroup> comp_s: array<vec4f, 100>;
var<workgroup> comp_sand: array<f32, 100>;
var<workgroup> comp_load: array<f32, 100>;

// Wet cells are lightly smoothed, dry cells next to water extend it into steep banks.
// Inside exposed stone a membrane continues the water at the contact line. It relaxes
// a little each frame and carries negative depth (-1 - depth) to stop the front there.
fn compose_cell(i: vec2i, local: vec2u, size: vec2f) -> vec2f {
  let edge = vec2i(size) - 1;
  let ci = (local.y + 1u) * 10u + (local.x + 1u);
  let C = comp_s[ci];
  let sandC = comp_sand[ci];
  let solid = C.x < STONE_FILM && C.w > sandC + 0.015;

  if (C.x > DRY && !solid) {
    var z = 0.0;
    var h = 0.0;
    var w = 0.0;
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        let ni = u32(i32(ci) + y * 10 + x);
        let s = comp_s[ni];
        let exposed = s.x < STONE_FILM && s.w > comp_sand[ni] + 0.015;
        if (s.x > DRY && !exposed) {
          let k = f32((2 - abs(x)) * (2 - abs(y)));
          z += k * (s.x + s.w + comp_load[ni]);
          h += k * s.x;
          w += k;
        }
      }
    }
    // At a ledge the neighbouring water can be much deeper and lower. Smooth
    // the level, but measure the sheet from the actual lip of the stone.
    if (C.w > sandC + 0.015) {
      let sheet = max(z / w - C.w, STONE_FILM);
      return vec2f(C.w + sheet, sheet);
    }
    return vec2f(z / w, h / w);
  }

  var ring = array<vec2i, 8>(vec2i(1, 0), vec2i(-1, 0), vec2i(0, 1), vec2i(0, -1), vec2i(1, 1), vec2i(-1, 1), vec2i(1, -1), vec2i(-1, -1));
  var ringOff = array<i32, 8>(1, -1, 10, -10, 11, 9, -9, -11);
  var z = 0.0;
  var h = 0.0;
  var w = 0.0;
  if (solid) {
    for (var k = 0; k < 8; k++) {
      let near = clamp(i + ring[k], vec2i(0), edge);
      let old = textureLoad(surfOld, near, 0).xy;
      let ni = u32(i32(ci) + ringOff[k]);
      let s = comp_s[ni];
      let isStone = s.w > comp_sand[ni] + 0.015;
      // Dry sand beside the stone does not pull the water down.
      let share = select(1.0, 0.12, s.x <= DRY && !isStone) * select(0.7, 1.0, k < 4);
      z += share * old.x;
      h += share * old.y;
      w += share;
    }
    return vec2f(z / w, -1.0 - h / w);
  }

  for (var k = 0; k < 8; k++) {
    let ni = u32(i32(ci) + ringOff[k]);
    let s = comp_s[ni];
    let exposed = s.x < STONE_FILM && s.w > comp_sand[ni] + 0.015;
    if (s.x > 0.002 && !exposed) {
      z += s.x + s.w;
      h += s.x;
      w += 1.0;
    }
  }
  if (w <= 0.5) {
    for (var k = 0; k < 8; k++) {
      let j = i + ring[k] * 2;
      let s = at(j);
      if (s.x > 0.002 && !exposed_stone(s, j, size)) {
        z += s.x + s.w;
        h += s.x;
        w += 1.0;
      }
    }
  }
  if (w < 0.5) { return vec2f(sandC, 0.0); }
  z /= w;
  h /= w;
  let bank = smoothstep(0.0, 0.03, sandC - z);
  return vec2f(mix(sandC, z, bank), h * bank);
}

// ---------------------------------------------------------------------------
// Stones that water ran over
// ---------------------------------------------------------------------------

// Water poured onto a stone, or a wave that washes over it, runs down its top and flanks in the solver,
// whose bed there is the stone. Seen from above, that wets the stone wherever the water went, from the
// top down, which a line up to which the water climbed (foam.w) cannot say. The stone keeps it in one
// number per cell: 1 + DAMP_FILM while water runs, down to 0 as it dries (rock_wet_poured in
// world/rocks/rock.wgsl). Sand cells next to a stone carry its value, so that the stone's rim, which may
// lie in them, reads it unthinned. Down a steep flank the water runs as a film a fraction of a millimetre
// thin, and not in every cell: whatever runs counts, and a stone cell between wet ones gets wet with them,
// a little less, so the flank shows no stripes along the rows of cells.
const DAMP_WET = 0.0001;
const DAMP_FILM = 0.08;
const DAMP_SPREAD = 0.45;
// The film runs off in DAMP_FILM_TIME seconds, the soak then goes in DAMP_DRY, about as long as the band the
// surf leaves (foam.w sinks 0.004 m/s) needs to fall from the top of a waist-high stone, and as the sand beside
// it needs when a bucket wetted it (100 to 450 s, more high up the beach). The pace slows as the pores empty, the same law as a stone
// carries it out of the sea (physics/wetting.ts: there for a hand-sized stone, here for the big ones).
const DAMP_FILM_TIME = 7.0;
const DAMP_DRY = 300.0;

fn damp_dry(v: f32, dt: f32) -> f32 {
  if (v > 1.0) { return max(1.0, v - dt * DAMP_FILM / DAMP_FILM_TIME); }
  return max(0.0, v - dt * (0.45 + 0.55 * v) * 1.45 / DAMP_DRY);
}

var<workgroup> damp_tile: array<f32, 100>; // -1.0 when not stone, else damp0 value

@compute @workgroup_size(8, 8)
fn damp(@builtin(global_invocation_id) gid: vec3u, @builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) local: vec3u, @builtin(local_invocation_index) lid: u32) {
  let i = vec2i(gid.xy);
  if (P.reset != 0u) {
    textureStore(damp1, i, vec4f(0.0));
    return;
  }
  let size = vec2f(textureDimensions(S));
  let edge = vec2i(size) - 1;
  let baseTile = vec2i(wid.xy * 8u) - 1;
  for (var k = lid; k < 100u; k += 64u) {
    let q = clamp(baseTile + vec2i(i32(k % 10u), i32(k / 10u)), vec2i(0), edge);
    let s = textureLoad(S, q, 0);
    if (on_stone(s, q, size)) {
      damp_tile[k] = textureLoad(damp0, q, 0).x;
    } else {
      damp_tile[k] = -1.0;
    }
  }
  workgroupBarrier();
  let ci = (local.y + 1u) * 10u + (local.x + 1u);
  let c = damp_tile[ci];
  var v = 0.0;
  if (c >= 0.0) {
    v = damp_dry(c, P.frameDt);
    let depth = at(i).x;
    if (depth > DAMP_WET) { v = max(v, 1.0 + DAMP_FILM * smoothstep(DAMP_WET, 0.002, depth)); }
    let e = damp_tile[ci + 1u];
    let w = damp_tile[ci - 1u];
    let s = damp_tile[ci + 10u];
    let n = damp_tile[ci - 10u];
    if (e >= 0.0) { v = max(v, e - DAMP_SPREAD); }
    if (w >= 0.0) { v = max(v, w - DAMP_SPREAD); }
    if (s >= 0.0) { v = max(v, s - DAMP_SPREAD); }
    if (n >= 0.0) { v = max(v, n - DAMP_SPREAD); }
  } else {
    v = max(v, damp_tile[ci - 11u]);
    v = max(v, damp_tile[ci - 10u]);
    v = max(v, damp_tile[ci - 9u]);
    v = max(v, damp_tile[ci - 1u]);
    v = max(v, damp_tile[ci + 1u]);
    v = max(v, damp_tile[ci + 9u]);
    v = max(v, damp_tile[ci + 10u]);
    v = max(v, damp_tile[ci + 11u]);
  }
  textureStore(damp1, i, vec4f(v, 0.0, 0.0, 0.0));
}

// ---------------------------------------------------------------------------
// Faces of fronts
// ---------------------------------------------------------------------------

// Cells per block of the front map; 4 or 8, set per quality so that a block is 28 to 38 cm.
override FRONT_BLOCK: u32 = 8u;
const FRONT_WET = 0.004;
// The widest face in metres.
const FRONT_REACH = 1.1;
// Blocks around a block that spread looks at; enough for FRONT_REACH plus the soft edge on any quality.
const FRONT_SPREAD = 5;
// Most taps along a face; beyond that they move further apart than 1.2 cells.
const FRONT_TAPS = 20;
// The lip in the swash stays short. Over water the roller spreads back from the toe, to a
// mean face angle of about 20 degrees in developed surf.
fn front_width(height: f32, strength: f32) -> f32 {
  return clamp(mix(1.5, 2.7, strength) * height + 0.05, 2.5 * P.dx, FRONT_REACH);
}

// Share of the height reached at t = distance behind the toe / width: a short concave foot,
// steepest a quarter of the way up, then rounding off into the crest. Integral of 20 t (1 - t)^3.
fn front_profile(t: f32) -> f32 {
  let s = clamp(t, 0.0, 1.0);
  return s * s * (10.0 + s * (-20.0 + s * (15.0 - 4.0 * s)));
}

// Only drops at least this steep count; swell and the rings of a thrown pebble stay far below.
const FRONT_SLOPE = 0.2;
// Levels go into atomics as the bits of a positive float, which sort like the floats themselves.
const FRONT_LIFT = 64.0;

var<workgroup> front_cells: array<vec2f, 64>;
var<workgroup> front_high: array<atomic<u32>, 4>;
var<workgroup> front_low: array<atomic<u32>, 4>;
var<workgroup> front_steep: array<atomic<u32>, 4>;
var<workgroup> front_dir: array<atomic<i32>, 8>;

struct FrontSum { high: f32, low: f32, steep: f32, dir: vec2f }

// Two neighbouring cells (level, depth) along an axis. Only a steep drop from water counts: dry
// sand rising out of still water is no front, and exposed rocks (negative depth) never are.
fn front_pair(s: ptr<function, FrontSum>, a: vec2f, b: vec2f, axis: vec2f, dx: f32) {
  if (min(a.y, b.y) < 0.0) { return; }
  let d = b.x - a.x;
  let top = select(a, b, d > 0.0);
  if (top.y < FRONT_WET || abs(d) < FRONT_SLOPE * dx) { return; }
  (*s).high = max((*s).high, top.x);
  (*s).low = min((*s).low, min(a.x, b.x));
  (*s).steep = max((*s).steep, abs(d) / dx);
  (*s).dir += axis * d * abs(d);
}

// A cell of the next workgroup as compose would see it, roughly: unsmoothed, but enough to see a
// step between the two.
fn compose_guess(j: vec2i, size: vec2f) -> vec2f {
  let s = at(j);
  if (exposed_stone(s, j, size)) { return vec2f(s.w, -1.0); }
  if (s.x <= DRY) { return vec2f(s.w, 0.0); }
  return vec2f(s.x + s.w + textureLoad(load, j, 0).x, s.x);
}

// The surface before the faces, plus per block of cells the steep drops of water in it: highest
// and lowest level involved, steepest slope, and the angle of the direction towards the low side.
@compute @workgroup_size(8, 8)
fn compose(@builtin(global_invocation_id) gid: vec3u, @builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) local: vec3u, @builtin(local_invocation_index) lid: u32) {
  let i = vec2i(gid.xy);
  let size = vec2f(textureDimensions(S));
  let last = vec2i(size) - 1;
  let baseTile = vec2i(wid.xy * 8u) - 1;
  for (var k = lid; k < 100u; k += 64u) {
    let q = clamp(baseTile + vec2i(i32(k % 10u), i32(k / 10u)), vec2i(0), last);
    comp_s[k] = textureLoad(S, q, 0);
    comp_sand[k] = textureSampleLevel(sandHeight, linearClamp, (vec2f(q) + 0.5) / size, 0.0).x;
    comp_load[k] = textureLoad(load, q, 0).x;
  }
  if (lid < 4u) {
    atomicStore(&front_high[lid], 0u);
    atomicStore(&front_low[lid], 0xffffffffu);
    atomicStore(&front_steep[lid], 0u);
    atomicStore(&front_dir[2u * lid], 0);
    atomicStore(&front_dir[2u * lid + 1u], 0);
  }
  workgroupBarrier();
  let c = compose_cell(i, local.xy, size);
  textureStore(baseOut, i, vec4f(c, 0.0, 0.0));

  front_cells[lid] = c;
  workgroupBarrier();
  // Every cell pairs with its neighbours in +x and +z; beyond the workgroup with a rough guess.
  var s = FrontSum(-1e4, 1e4, 0.0, vec2f(0.0));
  if (i.x < last.x) {
    var r: vec2f;
    if (local.x < 7u) { r = front_cells[lid + 1u]; } else { r = compose_guess(i + vec2i(1, 0), size); }
    front_pair(&s, c, r, vec2f(1.0, 0.0), P.dx);
  }
  if (i.y < last.y) {
    var r: vec2f;
    if (local.y < 7u) { r = front_cells[lid + 8u]; } else { r = compose_guess(i + vec2i(0, 1), size); }
    front_pair(&s, c, r, vec2f(0.0, 1.0), P.dx);
  }
  let block = local.xy / FRONT_BLOCK;
  let slot = block.x + 2u * block.y;
  if (s.steep > 0.0) {
    atomicMax(&front_high[slot], bitcast<u32>(s.high + FRONT_LIFT));
    atomicMin(&front_low[slot], bitcast<u32>(max(s.low + FRONT_LIFT, 0.0)));
    atomicMax(&front_steep[slot], bitcast<u32>(s.steep));
    atomicAdd(&front_dir[2u * slot], i32(round(s.dir.x * 1e6)));
    atomicAdd(&front_dir[2u * slot + 1u], i32(round(s.dir.y * 1e6)));
  }
  workgroupBarrier();
  if (all(local.xy % FRONT_BLOCK == vec2u(0u))) {
    let steep = bitcast<f32>(atomicLoad(&front_steep[slot]));
    let dir = vec2f(f32(atomicLoad(&front_dir[2u * slot])), f32(atomicLoad(&front_dir[2u * slot + 1u])));
    var t = vec4f(-1e4, 1e4, 0.0, 0.0);
    if (steep > 0.0) {
      t = vec4f(bitcast<f32>(atomicLoad(&front_high[slot])) - FRONT_LIFT, bitcast<f32>(atomicLoad(&front_low[slot])) - FRONT_LIFT,
                steep, select(0.0, atan2(-dir.y, -dir.x), dot(dir, dir) > 0.0));
    }
    textureStore(frontOut, gid.xy / FRONT_BLOCK, t);
  }
}

var<workgroup> front_raw: array<vec4f, 400>;    // 20 x 20 blocks: what spread covers, plus one around
var<workgroup> front_found: array<vec4f, 324>;  // 18 x 18: height, direction and speed
var<workgroup> front_strength: array<f32, 324>;
var<workgroup> front_seen: atomic<u32>;

// Sample on opposite sides of the jump, out of the one or two cells where the solver
// resolves it. Shallow-water jump speed relative to the high water, plus its current.
// Only flow converging over wet ground can sustain a roller. No white wall on a bank,
// across a stone, on a retreating step or at the edge running up the sand.
fn front_motion(b: vec2i, dir: vec2f, height: f32) -> vec2f {
  let size = vec2f(textureDimensions(S));
  let centre = (vec2f(b) + 0.5) * f32(FRONT_BLOCK);
  let offset = dir * f32(FRONT_BLOCK);
  let high = textureSampleLevel(S, linearClamp, (centre - offset) / size, 0.0);
  let low = textureSampleLevel(S, linearClamp, (centre + offset) / size, 0.0);
  let jump = min(height, max(high.x + high.w - low.x - low.w, 0.0));
  let h = max(high.x, 0.01);
  let ahead = max(h - jump, 0.0);
  let speed = dot(high.yz, dir) + sqrt(0.5 * P.g * ahead * (h + ahead) / h);
  let strength = smoothstep(0.05, 0.20, jump) * smoothstep(0.01, 0.07, low.x)
               * smoothstep(0.12, 0.55, dot(high.yz - low.yz, dir)) * smoothstep(0.15, 0.7, speed);
  return vec2f(clamp(speed, 0.0, 6.0), strength);
}

// Finds the fronts, then carries every one back over the width of its face and a little forward.
// Output is premultiplied by the weight w, so that interpolating between blocks and frames stays
// unbiased: (height * w, direction * w, w).
@compute @workgroup_size(8, 8)
fn spread(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) local: vec3u, @builtin(local_invocation_index) lid: u32) {
  let blocks = vec2i(textureDimensions(zoneOut));
  let corner = vec2i(wid.xy * 8u) - FRONT_SPREAD - 1;
  if (lid == 0u) { atomicStore(&front_seen, 0u); }
  for (var k = i32(lid); k < 400; k += 64) {
    let q = corner + vec2i(k % 20, k / 20);
    let inside = all(q >= vec2i(0)) && all(q < blocks);
    front_raw[k] = select(vec4f(-1e4, 1e4, 0.0, 0.0), textureLoad(frontIn, clamp(q, vec2i(0), blocks - 1), 0), inside);
  }
  workgroupBarrier();
  // A front lies in a block where the water is steep. Its height is the drop from the block or the
  // one behind it to the block or the one ahead, so a step across a border is measured whole.
  for (var k = i32(lid); k < 324; k += 64) {
    let x = k % 18 + 1;
    let y = k / 18 + 1;
    let c = front_raw[y * 20 + x];
    let dir = vec2f(cos(c.w), sin(c.w));
    let toward = vec2i(round(dir * 1.2));
    let behind = front_raw[(y - toward.y) * 20 + x - toward.x];
    let ahead = front_raw[(y + toward.y) * 20 + x + toward.x];
    // Swell and the rings of a thrown pebble are far below these slopes.
    let height = smoothstep(0.35, 0.9, c.z) * max(max(c.x, behind.x) - min(c.y, ahead.y) - 0.015, 0.0);
    var motion = vec2f(0.0);
    if (height > 0.05) { motion = front_motion(corner + vec2i(x, y), dir, height); }
    front_found[k] = vec4f(height, dir, motion.x);
    front_strength[k] = motion.y;
    if (height > 0.004) { atomicOr(&front_seen, 1u); }
  }
  workgroupBarrier();
  let b = vec2i(wid.xy * 8u + local.xy);
  let seen = atomicLoad(&front_seen);
  if (any(b >= blocks)) { return; }
  let fresh = select(1.0 - exp(-P.frameDt / 0.048), 1.0, P.reset != 0u);
  if (seen == 0u) {
    textureStore(zoneOut, b, textureLoad(zonePrev, b, 0) * (1.0 - fresh));
    textureStore(rollerOut, b, vec4f(0.0));
    return;
  }
  let span = P.dx * f32(FRONT_BLOCK);
  let reach = min(i32(ceil(FRONT_REACH / span + 1.75)), FRONT_SPREAD);
  var coverage = 0.0;
  var sum = vec4f(0.0);
  var moving = vec3f(0.0);
  for (var y = -reach; y <= reach; y++) {
    for (var x = -reach; x <= reach; x++) {
      let j = (i32(local.y) + FRONT_SPREAD + y) * 18 + i32(local.x) + FRONT_SPREAD + x;
      let f = front_found[j];
      if (f.x < 0.004) { continue; }
      // From the front's block to this one: behind it up to the width of its face, ahead only
      // to the next block, so the toe itself lies well inside.
      let r = -vec2f(f32(x), f32(y)) * span;
      let strength = front_strength[j];
      let width = front_width(f.x, strength);
      let w = (1.0 - smoothstep(width + 0.75 * span, width + 1.75 * span, length(r)))
            * (1.0 - smoothstep(0.75 * span, 1.75 * span, dot(r, f.yz)));
      // Favour strong nearby drops without letting one tall block set the height and
      // direction of an entire stretch of crest, then lose it to another in one frame.
      let weight = w * f.x * f.x / (1.0 + dot(r, r) / (span * span));
      coverage = max(coverage, w);
      sum += vec4f(f.xyz, 1.0) * weight;
      moving += vec3f(f.yz * f.w, strength) * weight;
    }
  }
  let inv = 1.0 / max(sum.w, 1e-8);
  let next = moving * inv;
  // Follow the bore, even against the backwash. The shape only needs a few frames of
  // memory, the entrained air builds and drains over a fraction of a turnover.
  let uv = (vec2f(b) + 0.5 - next.xy * next.z * (P.frameDt / span)) / vec2f(blocks);
  let before = textureSampleLevel(zonePrev, linearClamp, uv, 0.0);
  let prior = textureSampleLevel(rollerPrev, linearClamp, uv, 0.0);
  let charge = select(1.0 - exp(-P.frameDt / 0.12), 1.0, P.reset != 0u);
  textureStore(zoneOut, b, mix(before, sum * (coverage * inv), fresh));
  textureStore(rollerOut, b, mix(prior, vec4f(next, 1.0) * coverage, charge));
}

// Cubic B-spline in four bilinear taps, smooth to the second derivative.
fn front_smooth(t: texture_2d<f32>, uv: vec2f) -> vec4f {
  let size = vec2f(textureDimensions(t));
  let p = uv * size - 0.5;
  let i = floor(p);
  let f = p - i;
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = (1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0;
  let w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  let w3 = f3 / 6.0;
  let w2 = 1.0 - w0 - w1 - w3;
  let g0 = w0 + w1;
  let g1 = w2 + w3;
  let a = (i - 0.5 + w1 / g0) / size;
  let c = (i + 1.5 + w3 / g1) / size;
  return (textureSampleLevel(t, linearClamp, vec2f(a.x, a.y), 0.0) * g0.x + textureSampleLevel(t, linearClamp, vec2f(c.x, a.y), 0.0) * g1.x) * g0.y
       + (textureSampleLevel(t, linearClamp, vec2f(a.x, c.y), 0.0) * g0.x + textureSampleLevel(t, linearClamp, vec2f(c.x, c.y), 0.0) * g1.x) * g1.y;
}

// Coverage tapers the roller's strength at its edges, but not its velocity.
fn front_roller(uv: vec2f) -> vec3f {
  let r = front_smooth(roller, uv);
  return vec3f(r.xy / max(r.w, 0.01), r.z);
}

// Unresolved eddies travel with the roller for part of a second. Trace to the middle of
// two overlapping turnover intervals. Each pattern is replaced only at zero weight,
// so the coordinates stay local even when the front turns or the simulation runs for hours.
fn front_eddy(p: vec2f, velocity: vec2f, time: f32, scale: f32, period: f32) -> f32 {
  let t = time / period;
  let a = fract(t) - 0.5;
  let b = fract(t + 0.5) - 0.5;
  let w = smoothstep(0.0, 0.5, abs(a));
  let travel = velocity * period;
  let u = (p - a * travel) * scale + 31.0 * fract(floor(t) * 0.618034);
  let v = (p - b * travel) * scale + 47.0 * fract(floor(t + 0.5) * 0.414214) + 71.0;
  return mix(gnoise(u), gnoise(v), w) * inverseSqrt(w * w + (1.0 - w) * (1.0 - w));
}

// One cell of the drawn surface. Near a front every cell looks ahead, towards the low side, over
// the width of the face: the share of that stretch that is still high water is how far up the face
// it stands. Return level and depth, roller intensity and propagation speed.
fn front_face(i: vec2i, size: vec2f) -> vec4f {
  let c = textureLoad(base, i, 0).xy;
  if (c.y < 0.0) { return vec4f(c.x, -1.0 - c.y, 0.0, 0.0); }
  let uv = (vec2f(i) + 0.5) / size;
  let zn = front_smooth(zone, uv);
  if (zn.w < 0.01) { return vec4f(c, 0.0, 0.0); }
  let height = zn.x / zn.w;
  let facing = zn.yz / zn.w;
  // Where fronts facing different ways meet, the direction is unsure: leave the surface alone.
  let sure = smoothstep(0.35, 0.7, length(facing)) * smoothstep(0.004, 0.02, height);
  let dir = facing / max(length(facing), 1e-6);
  let roll = front_roller(uv);
  let strength = roll.z * sure * smoothstep(0.005, 0.06, c.y);
  var boil = 0.0;
  if (strength > 0.005) {
    let p = (vec2f(i) + 0.5 - 0.5 * size) * P.dx;
    let time = P.time - P.dt + P.frameDt;
    boil = clamp(1.2 * front_eddy(p, roll.xy, time, 1.6, 1.2)
               + 0.7 * front_eddy(p, roll.xy, time, 4.2, 0.65), -1.0, 1.0);
  }
  let width = clamp(front_width(height, strength) * (1.0 - 0.32 * strength * boil), 2.5 * P.dx, FRONT_REACH);
  // Taps a fixed distance apart, the last one covering what is left of the width: a face that
  // grows a little gets a little more, never a whole tap at once.
  let gap = max(1.2 * P.dx, width / f32(FRONT_TAPS));
  let taps = min(i32(ceil(width / gap)), FRONT_TAPS);
  var sum = vec2f(0.0);
  var body = 0.0;
  var overturn = 0.0;
  var done = 0.0;
  var held = c;
  for (var k = 0; k < taps; k++) {
    let near = f32(k) * gap;
    let far = min(near + gap, width);
    let q = textureSampleLevel(base, linearClamp, uv + dir * (0.5 * (near + far) / (P.dx * size.x)), 0.0).xy;
    // Through a stone the level in front of it holds. Stones carry depth -1 - depth, so the filtered
    // depth tells how much of the tap lies in one, and the hold fades in at its rim instead of
    // switching from one frame to the next.
    let next = mix(vec2f(q.x, max(q.y, 0.0)), held, clamp(-q.y, 0.0, 1.0));
    // Each drop carries a bell-shaped roller from toe to crest. Air is drawn in on
    // its forward side, before the water rises to the crest. Flat water gives zero.
    let t = near / width;
    let bell = (held.x - next.x) * (16.0 * t * t * (1.0 - t) * (1.0 - t));
    body += bell;
    overturn += bell * 2.0 * (1.0 - t);
    held = next;
    let reached = mix(front_profile(far / width), smoothstep(0.0, width, far), 0.35 * strength);
    sum += (reached - done) * held;
    done = reached;
  }
  // Cut back the high side with a soft start. Only the aerated body can bulge above
  // it, where the same turnover feeds fresh foam and throws off spray.
  // A sheet spilling off a rock falls even as the water deepens. Only the
  // drop in water depth is available to shape a bore over that ledge. Keep
  // the full fall above for the air entrained where the sheet hits the pool.
  let stone = on_stone(at(i), i, size);
  let fall = c.x - sum.x;
  let drop = select(fall, min(fall, c.y - sum.y), stone);
  let cut = select(0.0, select(drop - 0.005, drop * drop / 0.02, drop < 0.01), drop > 0.0) * zn.w * sure;
  let core = strength * clamp(body / max(height, 0.05), 0.0, 1.0);
  let lift = core * min(height, 0.45) * (0.13 + 0.32 * boil);
  let intensity = strength * clamp(overturn / max(height, 0.05), 0.0, 1.0) * (1.0 + 0.8 * boil);
  let shift = select(lift - cut, max(lift - cut, STONE_FILM - c.y), stone);
  return vec4f(c.x + shift, max(c.y + shift, 0.0), intensity, select(0.0, length(roll.xy), strength > 0.005));
}

// Level of a coarser texel: it follows the wet part, so beaches do not pull the water up along
// the shore. Depth is a plain mean.
fn front_coarse(a: vec2f, b: vec2f, c: vec2f, d: vec2f) -> vec2f {
  let w = vec4f(select(0.02, 1.0, a.y > 0.002), select(0.02, 1.0, b.y > 0.002), select(0.02, 1.0, c.y > 0.002), select(0.02, 1.0, d.y > 0.002));
  return vec2f(dot(w, vec4f(a.x, b.x, c.x, d.x)) / (w.x + w.y + w.z + w.w), 0.25 * (a.y + b.y + c.y + d.y));
}

var<workgroup> front_final: array<vec4f, 100>;  // this workgroup's 8 x 8 cells and one around

// The drawn surface with its faces, its slopes and its first mip in one go: a workgroup computes
// its cells and a ring around them, so the slopes need no second pass.
@compute @workgroup_size(8, 8)
fn faces(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) local: vec3u, @builtin(local_invocation_index) lid: u32) {
  let size = vec2f(textureDimensions(base));
  let last = vec2i(size) - 1;
  let corner = vec2i(wid.xy * 8u) - 1;
  for (var k = lid; k < 100u; k += 64u) {
    front_final[k] = front_face(clamp(corner + vec2i(i32(k % 10u), i32(k / 10u)), vec2i(0), last), size);
  }
  workgroupBarrier();
  let i = vec2i(wid.xy * 8u + local.xy);
  let centre = (local.y + 1u) * 10u + local.x + 1u;
  textureStore(surfOut, i, front_final[centre]);
  var z: array<f32, 9>;
  for (var y = 0u; y < 3u; y++) {
    for (var x = 0u; x < 3u; x++) { z[y * 3u + x] = front_final[centre + y * 10u + x - 11u].x; }
  }
  let k = 1.0 / (8.0 * P.dx);
  let sx = (z[2] + 2.0 * z[5] + z[8] - z[0] - 2.0 * z[3] - z[6]) * k;
  let sz = (z[6] + 2.0 * z[7] + z[8] - z[0] - 2.0 * z[1] - z[2]) * k;
  textureStore(slopeOut, i, vec4f(sx, sz, front_final[centre].zw));
  if ((local.x & 1u) == 0u && (local.y & 1u) == 0u) {
    textureStore(mipOut, i / 2, vec4f(front_coarse(front_final[centre].xy, front_final[centre + 1u].xy, front_final[centre + 10u].xy, front_final[centre + 11u].xy), 0.0, 0.0));
  }
}

// Further mips of the drawn surface for the mesh far away.
@compute @workgroup_size(8, 8)
fn reduce(@builtin(global_invocation_id) gid: vec3u) {
  let o = vec2i(gid.xy);
  if (any(o >= vec2i(textureDimensions(mipOut)))) { return; }
  let p = o * 2;
  textureStore(mipOut, o, vec4f(front_coarse(textureLoad(mipIn, p, 0).xy, textureLoad(mipIn, p + vec2i(1, 0), 0).xy,
    textureLoad(mipIn, p + vec2i(0, 1), 0).xy, textureLoad(mipIn, p + vec2i(1, 1), 0).xy), 0.0, 0.0));
}
