// Once per frame after the solver: breaking, foam, drifting material
// coordinates and the surface that gets rendered.
//
// Along with wetting the stones, damp finds the free surface above or below them.
// compose smooths it lightly and extends it inside exposed stones at the contact line.
// The solver captures a bore as a step one or two cells wide, a wall of
// glass: compose also notes the steep drops per block of cells, spread finds the fronts among them
// and marks where their faces go, and faces redistributes the jump over a face whose width
// follows its height. On breaking waves a turbulent roller travels with the jump. faces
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
@group(0) @binding(14) var freeWater: texture_2d<f32>;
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
@group(0) @binding(32) var solids: texture_2d<f32>;
@group(0) @binding(33) var freeOut: texture_storage_2d<rg32float, write>;
@group(0) @binding(34) var previous: texture_2d<f32>;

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

@compute @workgroup_size(8, 8)
fn foam(@builtin(global_invocation_id) gid: vec3u) {
  let i = vec2i(gid.xy);
  let size = vec2f(textureDimensions(S));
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
    follow = 0.85 * smoothstep(0.0, 0.45, face.x);
    // The top of the roller runs over the returning current. Take the foam it
    // brings from the same upstream point as its pattern. The suspended sand
    // and bubbles underneath still follow the depth-averaged flow.
    let origin = uv - carry * dt / (P.dx * size);
    f.x = mix(f.x, textureSampleLevel(foam0, linearClamp, origin, 0.0).x, follow);
    direct *= 1.0 - smoothstep(0.0, 0.65, roll.z) * smoothstep(0.005, 0.06, h);
    let capacity = vec2f(1.1 * P.foamGain, 0.6) * face.x;
    let fill = max(capacity - f.xy, vec2f(0.0)) * (1.0 - exp(-dt / 0.05));
    f.x += fill.x;
    f.y += fill.y;
  }
  // Only free-floating foam gathers where the underlying flow converges.
  let div = (C.y - W.y + C.z - No.z) / P.dx;
  f.x *= 1.0 - (1.0 - follow) * clamp(div * dt, -0.10, 0.10) * smoothstep(0.0, 0.01, h);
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
  var around = vec4f(0.0);
  var line = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let q = textureLoad(foam0, clamp(i + vec2i(x, y), vec2i(0), vec2i(size) - 1), 0);
      around += vec4f(q.xyz, 1.0) * select(0.02, 1.0, at(i + vec2i(x, y)).x > DRY);
      line += q.w / 9.0;
    }
  }
  if (solid) {
    f = vec4f(around.xyz / around.w, line);
  } else {
    // Surface before the faces: the water climbs as high as the solver has it.
    let climb = min(speed * speed / (2.0 * P.g) * 2.0 + 0.35 * slam + 0.15 * breaking, 0.7);
    f.w = max(mix(textureLoad(foam0, i, 0).w, line, 0.2) - 0.004 * dt, ground);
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

// Like prepare, treat the bed raised by an immersed overhang as stone
// for wetting and the lip of the sheet, even with sand underneath.
fn on_stone(s: vec4f, j: vec2i, size: vec2f) -> bool {
  return s.w > textureSampleLevel(sandHeight, linearClamp, (vec2f(j) + 0.5) / size, 0.0).x + 0.015;
}

// The pressure head includes the displacement of moving and overhanging solids.
// It can lie inside solid rock, especially while the bed rises after contact.
// Where rock raises the bed, find water below the underside or above the top.
// Return the level, depth (negative inside a solid) and any runoff
// wetting the rock from above, even a film too thin to draw as a sheet.
fn free_column(i: vec2i, s: vec4f, sand: f32, raised: bool) -> vec3f {
  let pressure = textureLoad(load, i, 0).x;
  let level = s.w + s.x + pressure;
  // Over an unraised bed, follow the solver head through the whole lift.
  // The water volume alone would put the surface at the old underside.
  if (!raised) { return vec3f(level, s.x, 0.0); }
  let rock = textureLoad(solids, i, 0);
  // An empty column has inverted bounds. After a body leaves, its pressure
  // still decays over several frames and remains part of the free surface.
  if (rock.w > rock.x) { return vec3f(level, s.x, 0.0); }
  // At contact the water sits on the stone even if the film is thinner
  // than the gap that prepare closed beneath it.
  if (pressure == 0.0 && !touches_bed(rock.w, sand) && sand + s.x < rock.w) {
    return vec3f(sand + s.x, s.x, 0.0);
  }
  // A second stone passing overhead does not obscure the water on a ledge.
  let top = select(rock.y, rock.x, -rock.z <= level);
  let depth = min(s.x, level - top);
  return vec3f(level, select(-1.0, depth, depth >= STONE_FILM), max(depth, 0.0));
}

// Wet cells are lightly smoothed, dry cells next to water extend it into steep banks.
// Extend the current water into exposed rock for the mesh and the slope filter.
// Negative depth (-1 - depth) stops the breaking front at that contact line.
fn compose_cell(i: vec2i, size: vec2f) -> vec2f {
  let edge = vec2i(size) - 1;
  let C = textureLoad(freeWater, i, 0).xy;

  if (C.y > DRY) {
    var z = 0.0;
    var h = 0.0;
    var w = 0.0;
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        let j = clamp(i + vec2i(x, y), vec2i(0), edge);
        let s = textureLoad(freeWater, j, 0).xy;
        // A sheet spilling from above this column is not part of its surface.
        if (s.y > DRY && s.x - s.y <= C.x) {
          let k = f32((2 - abs(x)) * (2 - abs(y)));
          z += k * s.x;
          h += k * s.y;
          w += k;
        }
      }
    }
    // At a ledge the neighbouring water can be much deeper and lower. Smooth
    // the level, but measure the sheet from the actual lip of the stone.
    if (on_stone(at(i), i, size)) {
      let lip = C.x - C.y;
      let sheet = max(z / w - lip, STONE_FILM);
      return vec2f(lip + sheet, sheet);
    }
    return vec2f(z / w, h / w);
  }

  var ring = array<vec2i, 8>(vec2i(1, 0), vec2i(-1, 0), vec2i(0, 1), vec2i(0, -1), vec2i(1, 1), vec2i(-1, 1), vec2i(1, -1), vec2i(-1, -1));
  var z = 0.0;
  var h = 0.0;
  var w = 0.0;
  let solid = C.y < 0.0;
  for (var r = 1; r <= 2; r++) {
    for (var k = 0; k < 8; k++) {
      let j = clamp(i + ring[k] * r, vec2i(0), edge);
      let s = textureLoad(freeWater, j, 0).xy;
      if (s.y > 0.002 || (solid && s.y >= 0.0)) {
        let share = select(1.0, 0.12, s.y <= DRY);
        z += share * s.x;
        h += share * s.y;
        w += share;
      }
    }
    if (w > 0.0) { break; }
  }
  if (solid && w == 0.0) {
    // Beyond the contact line, relax the hidden interior as before. Only
    // these cells, out of the mesh filter's reach, need the previous frame.
    for (var k = 0; k < 8; k++) {
      let near = clamp(i + ring[k], vec2i(0), edge);
      let old = textureLoad(previous, near, 0).xy;
      z += old.x;
      h += old.y;
    }
    return vec2f(z / 8.0, -1.0 - h / 8.0);
  }
  let sand = textureSampleLevel(sandHeight, linearClamp, (vec2f(i) + 0.5) / size, 0.0).x;
  if (w == 0.0) { return vec2f(sand, 0.0); }
  z /= w;
  h /= w;
  if (solid) { return vec2f(z, -1.0 - h); }
  let bank = smoothstep(0.0, 0.03, sand - z);
  return vec2f(mix(sand, z, bank), h * bank);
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

@compute @workgroup_size(8, 8)
fn damp(@builtin(global_invocation_id) gid: vec3u) {
  let i = vec2i(gid.xy);
  let size = vec2f(textureDimensions(S));
  let edge = vec2i(size) - 1;
  let C = at(i);
  let sand = textureSampleLevel(sandHeight, linearClamp, (vec2f(i) + 0.5) / size, 0.0).x;
  let raised = C.w > sand + 0.015;
  let column = free_column(i, C, sand, raised);
  textureStore(freeOut, i, vec4f(column.xy, 0.0, 0.0));
  var v = 0.0;
  if (P.reset == 0u) {
    if (raised) {
      v = damp_dry(textureLoad(damp0, i, 0).x, P.frameDt);
      if (column.z > DAMP_WET) { v = max(v, 1.0 + DAMP_FILM * smoothstep(DAMP_WET, 0.002, column.z)); }
      var ring = array<vec2i, 4>(vec2i(1, 0), vec2i(-1, 0), vec2i(0, 1), vec2i(0, -1));
      for (var k = 0; k < 4; k++) {
        let j = clamp(i + ring[k], vec2i(0), edge);
        if (on_stone(at(j), j, size)) { v = max(v, textureLoad(damp0, j, 0).x - DAMP_SPREAD); }
      }
    } else {
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          let j = clamp(i + vec2i(x, y), vec2i(0), edge);
          if (on_stone(at(j), j, size)) { v = max(v, textureLoad(damp0, j, 0).x); }
        }
      }
    }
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
// The lip in the swash stays short. Over water the roller spreads to a mean face
// angle of about 20 degrees in developed surf.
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

// The surface before the faces, plus per block of cells the steep drops of water in it: highest
// and lowest level involved, steepest slope, and the angle of the direction towards the low side.
@compute @workgroup_size(8, 8)
fn compose(@builtin(global_invocation_id) gid: vec3u, @builtin(local_invocation_id) local: vec3u, @builtin(local_invocation_index) lid: u32) {
  let i = vec2i(gid.xy);
  let size = vec2f(textureDimensions(S));
  let c = compose_cell(i, size);
  textureStore(baseOut, i, vec4f(c, 0.0, 0.0));

  if (lid < 4u) {
    atomicStore(&front_high[lid], 0u);
    atomicStore(&front_low[lid], 0xffffffffu);
    atomicStore(&front_steep[lid], 0u);
    atomicStore(&front_dir[2u * lid], 0);
    atomicStore(&front_dir[2u * lid + 1u], 0);
  }
  front_cells[lid] = c;
  workgroupBarrier();
  // Every cell pairs with its neighbours in +x and +z. Across workgroups use the unsmoothed level.
  var s = FrontSum(-1e4, 1e4, 0.0, vec2f(0.0));
  let last = vec2i(size) - 1;
  if (i.x < last.x) {
    var r: vec2f;
    if (local.x < 7u) { r = front_cells[lid + 1u]; } else { r = textureLoad(freeWater, i + vec2i(1, 0), 0).xy; }
    front_pair(&s, c, r, vec2f(1.0, 0.0), P.dx);
  }
  if (i.y < last.y) {
    var r: vec2f;
    if (local.y < 7u) { r = front_cells[lid + 8u]; } else { r = textureLoad(freeWater, i + vec2i(0, 1), 0).xy; }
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
  // A shallow but fast backwash still feeds the collision. Count its
  // velocity head, limited by the supply of water left above the bed.
  let backwash = max(-dot(low.yz, dir), 0.0);
  let feed = low.x + min(2.0 * low.x, backwash * backwash / (2.0 * P.g));
  let strength = smoothstep(0.05, 0.20, jump) * smoothstep(0.01, 0.07, feed)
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

// Unresolved eddies travel with the same turnover as the clusters of fresh foam.
fn front_eddy(p: vec2f, velocity: vec2f, time: f32, scale: f32, period: f32) -> f32 {
  let turn = foam_turn(p, velocity, time, scale, period);
  return dot(turn.weights, vec2f(gnoise(turn.a), gnoise(turn.b)));
}

// One cell of the drawn surface. The share of a stretch along the direction of
// travel that is still high water gives the height on the face. The roller spills
// some of that water forward. Return level, depth, intensity and propagation speed.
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
  let stone = on_stone(at(i), i, size);
  let width = front_width(height, strength);
  // The aerated front reaches past the solver jump into the oncoming
  // water. Keep the one-sided profile on dry sand and over stone ledges.
  let lead = select(width * 0.16 * strength, 0.0, stone);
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
    let distance = 0.5 * (near + far) - lead;
    let q = textureSampleLevel(base, linearClamp, uv + dir * (distance / (P.dx * size.x)), 0.0).xy;
    // Through a stone the level in front of it holds. Stones carry depth -1 - depth, so the filtered
    // depth tells how much of the tap lies in one, and the hold fades in at its rim instead of
    // switching from one frame to the next.
    let next = mix(vec2f(q.x, max(q.y, 0.0)), held, clamp(-q.y, 0.0, 1.0));
    // Each drop carries a roller. The turn is fullest a third of the way
    // up the face. Its leading slope catches air first. Flat water gives zero.
    let t = near / width;
    let bell = (held.x - next.x) * (6.75 * t * (1.0 - t) * (1.0 - t));
    body += bell;
    overturn += bell * 1.4 * (1.0 - t);
    held = next;
    let reached = mix(front_profile(far / width), smoothstep(0.0, width, far), 0.68 * strength);
    sum += (reached - done) * held;
    done = reached;
  }
  // Cut back the high side with a soft start. On the low side only the
  // leading part of a moving roller can raise the surface.
  // A sheet spilling off a rock falls even as the water deepens. Only the
  // drop in water depth is available to shape a bore over that ledge. Keep
  // the full fall above for the air entrained where the sheet hits the pool.
  let fall = c.x - sum.x;
  let drop = select(fall, min(fall, c.y - sum.y), stone);
  let cut = select(0.0, select(drop - 0.005, drop * drop / 0.02, drop < 0.01), drop > 0.0) * zn.w * sure;
  let core = strength * clamp(body / max(height, 0.05), 0.0, 1.0);
  var surge = 0.0;
  var chop = 0.0;
  if (core > 0.001) {
    let p = (vec2f(i) + 0.5 - 0.5 * size) * P.dx;
    let time = P.time - P.dt + P.frameDt;
    // The first moment of the drops gives the position of the jump.
    // Sample the large surge there so the whole face bulges together.
    // Only the shorter folds race down the slope and overtake the foot.
    let centre = clamp(1.0 - overturn / (1.4 * body), 0.0, 1.0);
    let jump = p + dir * (centre * width - lead);
    surge = front_eddy(jump, roll.xy, time, 1.8, 0.95);
    chop = front_eddy(p, roll.xy * foam_TURN_SPEED, time, 5.5, foam_TURN_PERIOD);
  }
  let spill = min(max(-fall, 0.0), core * height) * strength * smoothstep(0.0, 0.08, lead / width);
  let lift = spill + core * min(height, 0.45) * (0.13 + 0.20 * surge + 0.09 * chop);
  let intensity = strength * clamp(overturn / max(height, 0.05), 0.0, 1.0) * max(1.0 + 0.55 * surge + 0.62 * chop, 0.0);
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
