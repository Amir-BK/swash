// Fine relief around the visitor: toes, finger grooves, sharp prints and the
// trails behind pebbles. Requires noise.wgsl, the SandDetail and SandTools
// structs, common.wgsl, shapes.wgsl and sample.wgsl.
//
// The field stores metres to add to the spline surface of the main grid. It
// repeats every window width, so moving the window only touches the strip that
// enters. Tiles of 32 x 32 texels are worked on when something happens in them.
// New values go to a buffer first: all tiles see the same old state.
//
// Bodies near the centre of the window cut the visible surface at their underside.
// The sand they cut away goes to the main grid, which puts it down around them.
// Fixed bodies cut nothing, see sandsim_frozen in common.wgsl.

@group(0) @binding(0) var<uniform> D: SandDetail;
@group(0) @binding(1) var<uniform> O: SandTools;
@group(0) @binding(2) var detailIn: texture_2d<f32>;
@group(0) @binding(3) var detailOut0: texture_storage_2d<r32float, write>;
@group(0) @binding(4) var detailOut1: texture_storage_2d<r32float, write>;
@group(0) @binding(5) var detailOut2: texture_storage_2d<r32float, write>;
@group(0) @binding(6) var detailOut3: texture_storage_2d<r32float, write>;
@group(0) @binding(7) var heightTex: texture_2d<f32>;  // main grid after this step
@group(0) @binding(8) var heightOld: texture_2d<f32>;  // and before
@group(0) @binding(9) var hiddenTex: texture_2d<f32>;  // what tools (r) and sliding (g) did to it, see grid.wgsl
@group(0) @binding(10) var stateTex: texture_2d<f32>;
@group(0) @binding(11) var groundTex: texture_2d<f32>;
@group(0) @binding(12) var originTex: texture_2d<f32>;
@group(0) @binding(13) var waterTex: texture_2d<f32>;
@group(0) @binding(14) var flowTex: texture_2d<f32>;
@group(0) @binding(15) var bodyTex: texture_2d<f32>;   // underside of bodies minus the undisturbed height
@group(0) @binding(16) var smp: sampler;
@group(0) @binding(17) var<storage, read_write> tileState: array<atomic<u32>>;
@group(0) @binding(18) var<storage, read_write> tileMarks: array<atomic<u32>>;
@group(0) @binding(19) var<storage, read_write> jobArgs: array<atomic<u32>, 3>;
@group(0) @binding(20) var<storage, read_write> jobsOut: array<u32>;
@group(0) @binding(21) var<storage, read> jobs: array<u32>;
@group(0) @binding(22) var<storage, read_write> freshOut: array<f32>;
@group(0) @binding(23) var<storage, read> freshIn: array<f32>;
@group(0) @binding(24) var<storage, read> pebbles: array<vec4f>; // position, radius
@group(0) @binding(25) var<storage, read> boulders: array<vec4f>; // the same for bodies that lie still
@group(0) @binding(26) var<storage, read> movers: array<vec4f>;  // centre, reach of bodies that move
@group(0) @binding(27) var<storage, read> feel: array<vec4f>;
@group(0) @binding(28) var<storage, read> moves: array<vec4i>;   // old tile, new tile
@group(0) @binding(29) var<storage, read_write> bank: array<u32>;      // saved tiles, 16 bit per texel
@group(0) @binding(30) var<storage, read_write> bankPages: array<u32>; // tile of the domain -> place in the bank + 1
@group(0) @binding(31) var<storage, read_write> bankOwner: array<vec2f>; // place -> tile + 1 (+ 0.5 = NEW), wiping when it was saved
@group(0) @binding(32) var<storage, read_write> bankHead: atomic<u32>;
@group(0) @binding(33) var<storage, read> tileHidden: array<u32>;             // main tiles with something in hiddenTex
@group(0) @binding(34) var<storage, read_write> tileFlags: array<atomic<u32>>; // wakes main tiles
@group(0) @binding(35) var<storage, read_write> excess: array<atomic<i32>>;    // sand on its way to the main grid
@group(0) @binding(36) var fixedTex: texture_2d<f32>;  // top of fixed bodies below the undisturbed beach, texel for texel like bodyTex

const sandsim_SIDE = 32;
const sandsim_AREA = 1024u;
const sandsim_EDGE = 36;       // tile and a border of two
const sandsim_REGION = 1296u;

// Persistent state of a tile.
const sandsim_CONTENT = 1u; // not flat
const sandsim_LIVE = 2u;    // still sliding
const sandsim_NEW = 4u;     // no body has been fitted into the sand here yet
const sandsim_RUN = 8u;     // worked on in this step
// What a job has to look at.
const sandsim_JOB_NOW = 0x10000u;
const sandsim_JOB_TOOL = 0x20000u;
const sandsim_JOB_WET = 0x40000u;
const sandsim_JOB_STONES = 0x80000u;
const sandsim_JOB_EMBED = 0x100000u; // fit the sand to bodies that were placed, not dropped
const sandsim_JOB_HIDDEN = 0x200000u; // the main grid took something over or left something out

const sandsim_QUANTUM = 2.0e-5; // m per step in the bank: 16 bit reach +-0.655 m, for walls and towers
const sandsim_FLAT = 4.0e-5;    // smaller values are dropped

fn sandsim_slotOf(tile: vec2i) -> u32 { let t = tile & vec2i(D.tiles - 1); return u32(t.y * D.tiles + t.x); }
fn sandsim_origin() -> vec2i { return vec2i(D.originX, D.originZ); }
fn sandsim_tileAt(slot: vec2i) -> vec2i { let o = sandsim_origin(); return o + ((slot - o) & vec2i(D.tiles - 1)); }
fn sandsim_inWindow(tile: vec2i) -> bool { let r = tile - sandsim_origin(); return all(r >= vec2i(0)) && all(r < vec2i(D.tiles)); }
fn sandsim_texelWorld(t: vec2i) -> vec2f { return (vec2f(t) + 0.5) * D.texel; }
fn sandsim_uv(xz: vec2f) -> vec2f { return xz / D.domain + 0.5; }
fn sandsim_bodyUv(xz: vec2f) -> vec2f { return (xz - vec2f(D.centreX, D.centreZ)) / D.mapped + 0.5; }
// Index of a tile within the domain, or -1 outside.
fn sandsim_page(tile: vec2i) -> i32 {
  let t = tile + D.pages / 2;
  return select(-1, t.y * D.pages + t.x, all(t >= vec2i(0)) && all(t < vec2i(D.pages)));
}

// ---------------------------------------------------------------------------
// The window moves: tiles that leave are kept, tiles that return are restored

var<workgroup> wPlace: u32;

@compute @workgroup_size(16, 16)
fn save(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) index: u32) {
  let tile = moves[group.x].xy;
  if (index == 0u) {
    wPlace = 0u;
    let page = sandsim_page(tile);
    let state = atomicLoad(&tileState[sandsim_slotOf(tile)]);
    if (page >= 0 && (state & sandsim_CONTENT) != 0u) {
      let place = atomicAdd(&bankHead, 1u) % u32(D.bankSize);
      let before = u32(bankOwner[place].x);
      if (before > 0u && bankPages[before - 1u] == place + 1u) { bankPages[before - 1u] = 0u; }
      bankPages[page] = place + 1u;
      let centre = (vec2f(tile) + 0.5) * f32(sandsim_SIDE) * D.texel;
      bankOwner[place] = vec2f(f32(page + 1) + select(0.0, 0.5, (state & sandsim_NEW) != 0u), textureSampleLevel(groundTex, smp, sandsim_uv(centre), 0.0).z);
      wPlace = place + 1u;
    }
  }
  let place = workgroupUniformLoad(&wPlace);
  if (place == 0u) { return; }
  let first = (tile & vec2i(D.tiles - 1)) * sandsim_SIDE;
  for (var k = index; k < 512u; k += 256u) {
    let t = first + vec2i(i32(k % 16u) * 2, i32(k / 16u));
    let a = i32(round(clamp(textureLoad(detailIn, t, 0).x / sandsim_QUANTUM, -32767.0, 32767.0)));
    let b = i32(round(clamp(textureLoad(detailIn, t + vec2i(1, 0), 0).x / sandsim_QUANTUM, -32767.0, 32767.0)));
    bank[(place - 1u) * 512u + k] = (u32(a) & 0xffffu) | (u32(b) << 16u);
  }
}

@compute @workgroup_size(16, 16)
fn restore(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) index: u32) {
  let tile = moves[group.x].zw;
  let slot = sandsim_slotOf(tile);
  let page = sandsim_page(tile);
  if (index == 0u) {
    wPlace = 0u;
    if (page >= 0) { wPlace = bankPages[page]; bankPages[page] = 0u; }
    var state = sandsim_NEW;
    if (wPlace != 0u) { state = sandsim_CONTENT | sandsim_LIVE | select(0u, sandsim_NEW, fract(bankOwner[wPlace - 1u].x) > 0.25); }
    atomicStore(&tileState[slot], state);
    jobsOut[group.x] = slot;
  }
  let place = workgroupUniformLoad(&wPlace);
  var keep = 0.0;
  if (place != 0u) {
    // Waves that ran over the tile meanwhile have done their work.
    let centre = (vec2f(tile) + 0.5) * f32(sandsim_SIDE) * D.texel;
    keep = exp(-max(textureSampleLevel(groundTex, smp, sandsim_uv(centre), 0.0).z - bankOwner[place - 1u].y, 0.0));
  }
  for (var k = index; k < 512u; k += 256u) {
    var v = vec2f(0.0);
    if (place != 0u) {
      let w = bank[(place - 1u) * 512u + k];
      v = vec2f(f32(extractBits(bitcast<i32>(w), 0u, 16u)), f32(extractBits(bitcast<i32>(w), 16u, 16u))) * sandsim_QUANTUM * keep;
    }
    let at = group.x * sandsim_AREA + (k / 16u) * 32u + (k % 16u) * 2u;
    freshOut[at] = v.x;
    freshOut[at + 1u] = v.y;
  }
}

// Writes finished tiles into the texture and its mips.
@compute @workgroup_size(16, 16)
fn store(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) index: u32) {
  if (group.x >= u32(D.maxJobs)) { return; }
  let slot = i32(jobs[group.x] & 0xffffu);
  let first = vec2i(slot % D.tiles, slot / D.tiles) * sandsim_SIDE;
  let base = group.x * sandsim_AREA;
  for (var k = index; k < sandsim_AREA; k += 256u) {
    textureStore(detailOut0, first + vec2i(i32(k % 32u), i32(k / 32u)), vec4f(freshIn[base + k], 0.0, 0.0, 0.0));
  }
  for (var level = 1u; level < 4u; level++) {
    let side = 32u >> level;
    if (index >= side * side) { break; }
    let step = 1u << level;
    let t = vec2u(index % side, index / side);
    var sum = 0.0;
    for (var j = 0u; j < step; j++) {
      for (var i = 0u; i < step; i++) { sum += freshIn[base + (t.y * step + j) * 32u + t.x * step + i]; }
    }
    let v = vec4f(sum / f32(step * step), 0.0, 0.0, 0.0);
    let at = (first >> vec2u(level)) + vec2i(t);
    if (level == 1u) { textureStore(detailOut1, at, v); }
    if (level == 2u) { textureStore(detailOut2, at, v); }
    if (level == 3u) { textureStore(detailOut3, at, v); }
  }
}

// ---------------------------------------------------------------------------
// Trails of stones in running water

struct sandsim_Trail {
  at: vec2f,
  dir: vec2f,   // where the water goes
  radius: f32,
  length_: f32, // of the ridge behind the stone
  rate: f32,    // growth, 1/s
}

// What the water does around a stone right now. rate = 0 when nothing happens.
fn sandsim_trailOf(stone: vec4f) -> sandsim_Trail {
  var t = sandsim_Trail(stone.xz, vec2f(0.0, -1.0), stone.w, 0.0, 0.0);
  let uv = sandsim_uv(stone.xz);
  // Around larger stones the undisturbed flow is found a little outside.
  var u = vec2f(0.0);
  var depth = 0.0;
  let e = 1.7 * stone.w / D.domain + 0.02 / D.domain;
  for (var k = 0; k < 4; k++) {
    let o = vec2f(f32(k & 1), f32(k >> 1)) * 2.0 - 1.0;
    let h = textureSampleLevel(waterTex, smp, uv + o * e, 0.0).x;
    u += textureSampleLevel(flowTex, smp, uv + o * e, 0.0).xy * h;
    depth += h;
  }
  u /= max(depth, 1e-5);
  depth *= 0.25;
  let speed = length(u);
  if (speed < 0.08 || depth < 0.0008) { return t; }
  t.dir = u / speed;
  t.length_ = min(12.0 * stone.w, 0.22 + 3.0 * stone.w);
  // Thin sheets on their way down draw the trails, the deep and churning uprush does not.
  let here = sandsim_spline(heightTex, smp, stone.xz, D.domain);
  let down = smoothstep(-0.02, 0.05, -dot(t.dir, here.yz));
  let thin = smoothstep(0.0008, 0.004, depth) * smoothstep(0.10 + 1.5 * stone.w, 0.03 + 0.5 * stone.w, depth);
  let bedded = smoothstep(1.5, 0.9, abs(stone.y - here.x) / stone.w);
  t.rate = 1.5 * thin * smoothstep(0.10, 0.45, speed) * mix(0.08, 1.0, down) * bedded;
  return t;
}

// (relief in metres, weight): a crescent moat in front, a tapering ridge with
// shallow grooves beside it in the lee.
fn sandsim_trailShape(p: vec2f, t: sandsim_Trail) -> vec2f {
  let q = (p - t.at) / t.radius;
  let s = dot(q, t.dir);
  let n = dot(q, vec2f(-t.dir.y, t.dir.x));
  let r = length(q);
  let l = t.length_ / t.radius;
  if (s > l || r > l + 1.0 || (s < 0.0 && r > 3.0)) { return vec2f(0.0); }
  let along = clamp(s / l, 0.0, 1.0);
  let wide = mix(0.82, 0.30, along) ;
  let rise = smoothstep(0.2, 1.3, s) * pow(1.0 - along, 1.25);
  let m = (r - 1.28) / 0.42;
  let front = smoothstep(0.75, -0.35, s / max(r, 0.2));
  let a = n / wide;
  let b = (abs(n) - wide - 0.75) / 0.5;
  let relief = 0.50 * rise * exp(-a * a) - 0.10 * rise * exp(-b * b) - 0.26 * front * exp(-m * m);
  let weight = max(smoothstep(0.0, 0.3, rise) * smoothstep(wide + 1.7, wide + 0.9, abs(n)), front * smoothstep(2.6, 1.7, r));
  return vec2f(relief * t.radius, weight);
}

// Box around everything sandsim_trailShape gives a weight to: the crescent within 2.6 radii of the
// stone, the ridge and its grooves up to 2.52 radii beside the line from the stone to the trail's end.
// (min x, min z, max x, max z)
fn sandsim_trailBox(t: sandsim_Trail) -> vec4f {
  let side = vec2f(-t.dir.y, t.dir.x) * 2.52 * t.radius;
  let end = t.at + t.dir * t.length_;
  let lo = min(t.at - 2.6 * t.radius, min(min(t.at + side, t.at - side), min(end + side, end - side)));
  let hi = max(t.at + 2.6 * t.radius, max(max(t.at + side, t.at - side), max(end + side, end - side)));
  return vec4f(lo, hi);
}

// Marks the tiles that the trail of a stone reaches. All of them are worked on in the same step, as
// long as the water draws the trail: a tile that drew it while its neighbour did not, or did at
// another time, would leave a step along the edge between them.
fn sandsim_announce(stone: vec4f) {
  if (stone.w <= 0.0) { return; }
  let side = f32(sandsim_SIDE) * D.texel;
  let t = sandsim_trailOf(stone);
  if (t.rate < 0.01) { return; }
  let box = sandsim_trailBox(t);
  let a = vec2i(floor(box.xy / side));
  let b = vec2i(floor(box.zw / side));
  for (var j = a.y; j <= b.y; j++) {
    for (var i = a.x; i <= b.x; i++) {
      if (sandsim_inWindow(vec2i(i, j))) { atomicOr(&tileMarks[sandsim_slotOf(vec2i(i, j))], 1u); }
    }
  }
}

@compute @workgroup_size(64)
fn announce(@builtin(global_invocation_id) id: vec3u) {
  if (id.x < D.pebbleCount) { sandsim_announce(pebbles[id.x]); }
  if (id.x < D.boulderCount) { sandsim_announce(boulders[id.x]); }
}

// ---------------------------------------------------------------------------
// Which tiles need work

// Did the main grid leave something for the fine relief near this tile?
fn sandsim_handedOver(centre: vec2f, side: f32) -> bool {
  let span = D.domain / f32(D.mainTiles);
  let reach = 0.5 * side + 2.6 * D.cell + 3.0 * D.texel;
  let a = max(vec2i(floor((centre - reach + 0.5 * D.domain) / span)), vec2i(0));
  let b = min(vec2i(floor((centre + reach + 0.5 * D.domain) / span)), vec2i(D.mainTiles - 1));
  for (var z = a.y; z <= b.y; z++) {
    for (var x = a.x; x <= b.x; x++) {
      if (tileHidden[z * D.mainTiles + x] != 0u) { return true; }
    }
  }
  return false;
}

@compute @workgroup_size(8, 8)
fn pick(@builtin(global_invocation_id) id: vec3u) {
  let s = vec2i(id.xy);
  if (any(s >= vec2i(D.tiles))) { return; }
  let slot = u32(s.y * D.tiles + s.x);
  let tile = sandsim_tileAt(s);
  let stones = atomicExchange(&tileMarks[slot], 0u) != 0u;
  atomicAnd(&tileState[slot], ~sandsim_RUN);
  let state = atomicLoad(&tileState[slot]);
  let content = (state & sandsim_CONTENT) != 0u;
  let side = f32(sandsim_SIDE) * D.texel;
  let centre = (vec2f(tile) + 0.5) * side;
  var job = 0u;
  let mapped = all(abs(centre - vec2f(D.centreX, D.centreZ)) < vec2f(0.5 * D.mapped - side));
  if (mapped && (D.settle != 0u || (state & sandsim_NEW) != 0u)) {
    var near = false;
    for (var k = 0; k < 64 && D.bodies != 0u; k++) {
      let g = textureGather(0, bodyTex, smp, sandsim_bodyUv(centre + ((vec2f(f32(k & 7), f32(k >> 3)) + 0.5) / 8.0 - 0.5) * 1.5 * side));
      near = near || min(min(g.x, g.y), min(g.z, g.w)) < 0.5;
    }
    if (near) { job |= sandsim_JOB_NOW | sandsim_JOB_EMBED; }
    atomicStore(&tileState[slot], state & ~sandsim_NEW);
  }
  for (var k = 0u; k < O.count; k++) {
    if (sandsim_opDistance(k, centre) < O.item[3u * k + 1u].w + 0.7072 * side + 0.02) { job |= sandsim_JOB_NOW | sandsim_JOB_TOOL; }
  }
  for (var k = 0u; k < D.moverCount; k++) {
    let m = movers[k];
    if (distance(m.xz, centre) < m.w + 0.7072 * side && m.y - m.w < textureSampleLevel(heightTex, smp, sandsim_uv(centre), 0.0).x + 0.5) { job |= sandsim_JOB_NOW; }
  }
  if (sandsim_handedOver(centre, side)) { job |= sandsim_JOB_NOW | sandsim_JOB_HIDDEN; }
  for (var k = 0; k < 9; k++) {
    let t = tile + vec2i(k % 3, k / 3) - 1;
    if (sandsim_inWindow(t) && (atomicLoad(&tileState[sandsim_slotOf(t)]) & sandsim_LIVE) != 0u) { job |= sandsim_JOB_NOW; }
  }
  if (content || stones || job != 0u) {
    var depth = 0.0;
    var slid = 0.0;
    for (var k = 0; k < 5; k++) {
      let o = select((vec2f(f32(k & 1), f32((k >> 1) & 1)) - 0.5) * side, vec2f(0.0), k == 4);
      let uv = sandsim_uv(centre + o);
      depth = max(depth, textureSampleLevel(waterTex, smp, uv, 0.0).x);
      slid = max(slid, abs(textureSampleLevel(heightTex, smp, uv, 0.0).x - textureSampleLevel(heightOld, smp, uv, 0.0).x));
    }
    // Every tile of a trail draws it in this step, with the same trail and time, wet or dry.
    if (stones) { job |= sandsim_JOB_STONES | sandsim_JOB_NOW; }
    if (content && slid > 2.0e-4) { job |= sandsim_JOB_NOW; }
    if (depth > 0.0006) {
      job |= sandsim_JOB_WET;
      // Slow work is done every fourth step with four times the time.
      if ((job & sandsim_JOB_NOW) == 0u && ((s.x + 2 * s.y + i32(D.frame)) & 3) != 0) { return; }
    }
  }
  if ((job & (sandsim_JOB_NOW | sandsim_JOB_WET)) == 0u) { return; }
  let place = atomicAdd(&jobArgs[0], 1u);
  if (place < u32(D.maxJobs)) {
    jobsOut[place] = slot | job;
    atomicOr(&tileState[slot], sandsim_RUN);
  }
}

// ---------------------------------------------------------------------------
// One tile

var<workgroup> wSurface: array<array<f32, 1296>, 2>;
var<workgroup> wHold: array<u32, 1296>; // roof 18 bit, steepness 7 bit (127: rigid), rate 7 bit
var<workgroup> wTrail: array<sandsim_Trail, 10>;
var<workgroup> wTrails: atomic<u32>;
var<workgroup> wNotes: atomic<u32>;
// Sand for the main grid, per cell below the tile, in steps of 1 / sandsim_EXCESS
// metres over one texel. Collected here first, so that each cell is touched once.
var<workgroup> wGive: array<atomic<i32>, 100>;
// Which of the tile and its eight neighbours are worked on in this step, bit 3 z + x.
var<workgroup> wRuns: u32;
// Which of them lie in the window, the same bits.
var<workgroup> wOpen: u32;
const sandsim_GIVE = 10;
const sandsim_NOTE_EXCESS = 0x100u;

fn sandsim_packHold(roof: f32, s: sandsim_Strength) -> u32 {
  let r = u32(clamp((roof + 3.0) / 6.0, 0.0, 1.0) * 262143.0);
  let c = select(u32(sqrt(clamp(s.crit / 9.0, 0.0, 1.0)) * 126.0 + 0.5), 127u, s.crit >= sandsim_RIGID);
  return r | (c << 18u) | (u32(clamp(s.rate * 4.0, 0.0, 1.0) * 127.0) << 25u);
}
fn sandsim_unpackHold(v: u32) -> vec3f {
  let r = v & 0x3ffffu;
  let n = (v >> 18u) & 0x7fu;
  let c = f32(n) / 126.0;
  return vec3f(select(f32(r) * (6.0 / 262143.0) - 3.0, 1000.0, r == 0x3ffffu), select(9.0 * c * c, sandsim_RIGID, n == 127u), f32(v >> 25u) * (0.25 / 127.0));
}

// Neighbour of the tile that a place of the region belongs to, as a bit of wRuns.
fn sandsim_regionBit(k: u32) -> u32 {
  let x = i32(k) % sandsim_EDGE;
  let z = i32(k) / sandsim_EDGE;
  let a = select(select(1, 2, x >= sandsim_EDGE - 2), 0, x < 2);
  let b = select(select(1, 2, z >= sandsim_EDGE - 2), 0, z < 2);
  return 1u << u32(3 * b + a);
}

// The same law as on the main grid. Sand only crosses into a neighbour that is
// worked on in the same step, otherwise only one side would book it. Where it
// would cross into one that is not, the tile stays live: next step it runs together
// with its neighbours (see pick). Otherwise a wall steeper than the sand stands could
// stay for good along the edge, while the sand on both sides settles.
fn sandsim_fineSlide(b: u32, i: u32, j: u32, t: u32) -> f32 {
  let ri = sandsim_regionBit(i);
  let rj = sandsim_regionBit(j);
  let blocked = (wRuns & ri) == 0u || (wRuns & rj) == 0u;
  // Only pairs across the tile's own edge matter here; the neighbour judges its own.
  if (blocked && ((ri | rj) & 16u) == 0u) { return 0.0; }
  let hi = wSurface[b][i];
  let hj = wSurface[b][j];
  let a = sandsim_unpackHold(wHold[i]);
  let c = sandsim_unpackHold(wHold[j]);
  let dn = hi - hj;
  let dt = 0.25 * (wSurface[b][i + t] + wSurface[b][j + t] - wSurface[b][i - t] - wSurface[b][j - t]);
  let g = sqrt(dn * dn + dt * dt);
  let down = dn > 0.0;
  let donor = select(c, a, down);
  let crit = donor.y * D.texel;
  if (g <= crit + 4.0e-6) { return 0.0; }
  if (select(hi - a.x, hj - c.x, down) > -1.0e-4) { return 0.0; }
  if (blocked) {
    if (donor.z > 0.0 && ((ri | rj) & wOpen) == (ri | rj)) { atomicOr(&wNotes, sandsim_LIVE); }
    return 0.0;
  }
  return dn * (1.0 - crit / g) * donor.z * D.pace;
}

fn sandsim_cellOf(p: vec2f) -> vec2i { return vec2i(floor((p + 0.5 * D.domain) / D.cell)); }
// Height of a neighbour in the region for the wear of the relief, or `own` where a body covers it.
fn sandsim_open(k: u32, own: f32) -> f32 { return select(own, wSurface[1][k], sandsim_unpackHold(wHold[k]).x > 900.0); }
fn sandsim_giveShare() -> f32 { return D.texel * D.texel / (D.cell * D.cell); }
fn sandsim_excessAt(c: vec2i) -> i32 { let w = c & vec2i(D.excessWide - 1); return w.y * D.excessWide + w.x; }

// Can the main grid take sand from p? It looks for it only near the middle of the
// window, see sandsim_inTransit in grid.wgsl, also after the window has moved on.
fn sandsim_handsBack(p: vec2f) -> bool { return all(abs(p - vec2f(D.centreX, D.centreZ)) <= vec2f(0.5 * D.mapped - 0.3)); }

// Gives sand of one texel back to the main grid: what a body cut away, which the
// main grid brings to the edge of the body, and relief that vanished here.
fn sandsim_handBack(p: vec2f, amount: f32, first: vec2i) {
  if (amount == 0.0 || !sandsim_handsBack(p)) { return; }
  let c = sandsim_cellOf(p);
  let l = c - first;
  if (all(l >= vec2i(0)) && all(l < vec2i(sandsim_GIVE))) {
    atomicAdd(&wGive[l.y * sandsim_GIVE + l.x], i32(round(amount * sandsim_EXCESS)));
  } else {
    atomicAdd(&excess[sandsim_excessAt(c)], i32(round(amount * sandsim_giveShare() * sandsim_EXCESS)));
  }
  atomicOr(&wNotes, sandsim_NOTE_EXCESS);
}

// Places 0..1023 are the texels of the tile, the rest is the border around them.
fn sandsim_regionCell(n: u32) -> vec2i {
  if (n < 1024u) { return vec2i(i32(n % 32u) + 2, i32(n / 32u) + 2); }
  let b = i32(n) - 1024;
  if (b < 72) { return vec2i(b % 36, b / 36); }
  if (b < 144) { return vec2i((b - 72) % 36, 34 + (b - 72) / 36); }
  if (b < 208) { return vec2i((b - 144) % 2, 2 + (b - 144) / 2); }
  return vec2i(34 + (b - 208) % 2, 2 + (b - 208) / 2);
}

fn sandsim_listTrail(stone: vec4f, centre: vec2f, half: f32) {
  let l = min(12.0 * stone.w, 0.22 + 3.0 * stone.w) + 2.0 * stone.w;
  if (stone.w <= 0.0 || any(abs(stone.xz - centre) > vec2f(half + l))) { return; }
  let t = sandsim_trailOf(stone);
  if (t.rate < 0.01) { return; }
  let box = sandsim_trailBox(t);
  if (any(box.xy > centre + half) || any(box.zw < centre - half)) { return; }
  let k = atomicAdd(&wTrails, 1u);
  if (k < 10u) { wTrail[k] = t; }
}

@compute @workgroup_size(16, 16)
fn refine(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) index: u32) {
  if (group.x >= u32(D.maxJobs)) { return; }
  let job = jobs[group.x];
  let slot = job & 0xffffu;
  let tile = sandsim_tileAt(vec2i(i32(slot) % D.tiles, i32(slot) / D.tiles));
  let now = (job & sandsim_JOB_NOW) != 0u;
  let tooled = (job & sandsim_JOB_TOOL) != 0u;
  let embed = (job & sandsim_JOB_EMBED) != 0u;
  let handed = (job & sandsim_JOB_HIDDEN) != 0u;
  let kept = atomicLoad(&tileState[slot]) & sandsim_NEW;
  let time = D.dt * select(4.0, 1.0, now);
  let first = sandsim_cellOf(vec2f(tile * sandsim_SIDE) * D.texel);
  if (index < 100u) { atomicStore(&wGive[index], 0); }
  if (index == 0u) {
    var runs = 0u;
    var open = 0u;
    for (var k = 0; k < 9; k++) {
      let t = tile + vec2i(k % 3, k / 3) - 1;
      if (sandsim_inWindow(t)) { open |= 1u << u32(k); }
      if (k == 4 || (sandsim_inWindow(t) && (atomicLoad(&tileState[sandsim_slotOf(t)]) & sandsim_RUN) != 0u)) { runs |= 1u << u32(k); }
    }
    wRuns = runs;
    wOpen = open;
  }
  var ownBase: array<f32, 4>;  // main grid surface
  var ownFirst: array<f32, 4>; // surface before sliding
  var ownWork: array<vec4f, 4>; // depth, speed, moisture, share wiped
  var ownPerched: array<f32, 4>; // see sandsim_perched

  for (var n = index; n < sandsim_REGION; n += 256u) {
    let r = sandsim_regionCell(n);
    let texel = tile * sandsim_SIDE + r - 2;
    let p = sandsim_texelWorld(texel);
    let uv = sandsim_uv(p);
    let base = sandsim_spline(heightTex, smp, p, D.domain).x;
    var d = 0.0;
    if (sandsim_inWindow(texel >> vec2u(5u))) { d = textureLoad(detailIn, texel & vec2i(D.tiles * sandsim_SIDE - 1), 0).x; }
    let s = textureSampleLevel(stateTex, smp, uv, 0.0);
    if (tooled) {
      var tool = 0.0;
      var wiped = 0.0;
      // The fine surface before the tools of this step: the main grid has taken its share already.
      let before = base - sandsim_spline(hiddenTex, smp, p, D.domain).x + d;
      for (var k = 0u; k < O.count; k++) {
        // The mean over the texel, through sandsim_opCell as in the main grid: sandsim_opDelta
        // called straight from this loop came back as 0 (see shapes.wgsl).
        if (sandsim_opDistance(k, p) <= O.item[3u * k + 1u].w) {
          let change = sandsim_opCell(k, p, D.texel, feel[k], before);
          tool += change;
          // Old marks vanish below a sole or in a fresh hole.
          let kind = sandsim_kind(k);
          if (kind == sandsim_FOOT) { wiped = max(wiped, 0.85 * smoothstep(0.0, 0.5, -change / max(O.item[3u * k + 1u].y, 1e-4))); }
          if (kind == sandsim_DIG || kind == sandsim_POUR || kind == sandsim_MOUND || kind == sandsim_LUMP) { wiped = max(wiped, min(abs(change) / 0.02, 1.0)); }
        }
      }
      // Where the main grid would not take them over, as under a ball that lands far from the visitor,
      // old marks stay below the new ones.
      if (!sandsim_handsBack(p)) { wiped = 0.0; }
      wiped = max(wiped, 1.0 - exp(-7.0 * sandsim_levelling(p)));
      // What vanishes here is not lost: the main grid takes it over, but for what the swash wears
      // away far from the visitor.
      let gone = d * wiped;
      d += tool - gone;
      if (n < sandsim_AREA) { sandsim_handBack(p, gone, first); }
    }
    // The main grid has taken its blurred share of a change, the rest belongs here.
    var hidden = 0.0;
    if (handed) {
      hidden = sandsim_spline(hiddenTex, smp, p, D.domain).x;
      d -= hidden;
    }
    // Texel by texel, also where the five samples of pick found the tile dry: the hold and the
    // wear of the sand may not change at the edge of a tile.
    let depth = textureSampleLevel(waterTex, smp, uv, 0.0).x;
    var roof = 1000.0;
    var frozen = false;
    if (D.bodies != 0u && kept == 0u) {
      let q = sandsim_bodyUv(p);
      if (all(q > vec2f(0.002)) && all(q < vec2f(0.998))) {
        let under = sandsim_underside(bodyTex, smp, q, 0);
        if (under.x > 0.5) {
          let beach = textureSampleLevel(originTex, smp, uv, 0.0).x;
          roof = under.y + beach + sandsim_BEARING;
          let top = sandsim_fixedTop(fixedTex, smp, q);
          if (top > -500.0) {
            // A fixed body, as on the main grid but texel by texel: the sand inside it stays where it
            // is, the sand over it is open, the sand below it may not rise.
            frozen = sandsim_frozen(base + d, roof, top + beach);
            if (frozen) { roof = base + d; } else if (base + d >= top + beach - sandsim_HELD) { roof = 1000.0; }
          } else {
            let over = base + d - roof;
            if (over > 0.0) {
              d -= over;
              if (n < sandsim_AREA && !embed) { sandsim_handBack(p, over, first); }
            } else if (d < 0.0 && !embed && !handed && sandsim_handsBack(p)) {
              // The main grid goes on moving its own share from below the body after the cut here, most of
              // all the heap it pushed up in front of a dragged one: the cut was made against that heap and
              // would go as deep below the body as the heap was high, cell by cell, as ribs across a furrow.
              // The surface keeps to the underside instead; what that takes rides on with the main grid's
              // transit (negative there), out to the sand around the body.
              let sank = sandsim_spline(heightOld, smp, p, D.domain).x - base;
              let lift = min(min(sank, -over), -d);
              if (lift > 0.0) {
                d += lift;
                if (n < sandsim_AREA) { sandsim_handBack(p, -lift, first); }
              }
            }
          }
        }
      }
    }
    let first = base + d;
    let ground = textureSampleLevel(groundTex, smp, uv, 0.0);
    let perched = sandsim_perched(first - ground.x);
    var hold = sandsim_strength(s.x, s.w, first - ground.y, depth, perched);
    // Under a thin sheet of water a print keeps its walls for a few seconds.
    hold.rate *= mix(1.0, 0.2, smoothstep(0.004, 0.025, depth));
    // Frozen sand neither gives nor takes: its roof stops what would come in, this what would go.
    if (frozen) { hold.rate = 0.0; }
    let k = u32(r.y * sandsim_EDGE + r.x);
    wSurface[0][k] = first;
    wSurface[1][k] = first;
    wHold[k] = sandsim_packHold(roof, hold);
    if (n < sandsim_AREA) {
      let i = n / 256u;
      ownBase[i] = base;
      ownFirst[i] = first;
      ownPerched[i] = perched;
      var speed = 0.0;
      if (depth > 0.0006) { speed = length(textureSampleLevel(flowTex, smp, uv, 0.0).xy); }
      ownWork[i] = vec4f(depth, speed, s.x, 0.0);
      ownWork[i].w = textureSampleLevel(hiddenTex, smp, uv, 0.0).y;
    }
  }
  if ((job & sandsim_JOB_STONES) != 0u) {
    let half = 0.5 * f32(sandsim_SIDE) * D.texel;
    let centre = (vec2f(tile) + 0.5) * 2.0 * half;
    for (var i = index; i < D.pebbleCount; i += 256u) { sandsim_listTrail(pebbles[i], centre, half); }
    for (var i = index; i < D.boulderCount; i += 256u) { sandsim_listTrail(boulders[i], centre, half); }
  }
  workgroupBarrier();

  for (var b = 0u; b < 2u; b++) {
    let lo = 1 + i32(b);
    for (var k = index; k < sandsim_REGION; k += 256u) {
      let x = i32(k) % sandsim_EDGE;
      let z = i32(k) / sandsim_EDGE;
      if (x < lo || z < lo || x >= sandsim_EDGE - lo || z >= sandsim_EDGE - lo) { continue; }
      wSurface[1u - b][k] = wSurface[b][k] + sandsim_fineSlide(b, k - 1u, k, 36u) - sandsim_fineSlide(b, k, k + 1u, 36u)
        + sandsim_fineSlide(b, k - 36u, k, 1u) - sandsim_fineSlide(b, k, k + 36u, 1u);
    }
    workgroupBarrier();
  }

  let trails = min(atomicLoad(&wTrails), 10u);
  for (var n = index; n < sandsim_AREA; n += 256u) {
    let r = sandsim_regionCell(n);
    let k = u32(r.y * sandsim_EDGE + r.x);
    let p = sandsim_texelWorld(tile * sandsim_SIDE + r - 2);
    let i = n / 256u;
    let work = ownWork[i];
    let surface = wSurface[0][k];
    if (abs(surface - ownFirst[i]) > 1.5e-5) { atomicOr(&wNotes, sandsim_LIVE); }
    var d = surface - ownBase[i];
    let slid = d;
    // Below a body nothing wears the print away: it would only be cut again, and
    // the sand cut twice would be handed to the main grid twice.
    if (sandsim_unpackHold(wHold[k]).x > 900.0) {
      if (work.x > 0.0008) {
        let wipe = sandsim_wipe(work.y, work.x) * time;
        // Sand under a body is out of the water's reach and no slope to wear towards: the moat beside
        // a stone would otherwise run down into the cut below it, a few centimetres every second.
        let h = wSurface[1][k];
        let bend = sandsim_open(k - 1u, h) + sandsim_open(k + 1u, h) + sandsim_open(k - 36u, h) + sandsim_open(k + 36u, h) - 4.0 * h;
        d += min(1.8 * wipe, 0.2) * bend;
        d *= exp(-0.5 * wipe);
      }
      // Saturated sand closes by itself where ground water wells up through it, not where water soaks
      // down into it high on the beach; and nothing survives a landslide.
      d *= exp(-time * 0.10 * smoothstep(0.93, 1.0, work.z) * (1.0 - ownPerched[i]) - 350.0 * max(work.w - 2.0e-4, 0.0));
      for (var t = 0u; t < trails; t++) {
        let shape = sandsim_trailShape(p, wTrail[t]);
        d = mix(d, shape.x, shape.y * (1.0 - exp(-wTrail[t].rate * time)));
      }
    }
    // Not while the main grid hands over: many small shares add up.
    if (!handed && abs(d) < sandsim_FLAT) { d = 0.0; }
    // Relief that the water wore away or that slid off goes into the main grid.
    sandsim_handBack(p, slid - d, first);
    if (d != 0.0) { atomicOr(&wNotes, sandsim_CONTENT); }
    freshOut[group.x * sandsim_AREA + n] = d;
  }
  workgroupBarrier();
  if (index < 100u) {
    let give = atomicLoad(&wGive[index]);
    let c = first + vec2i(i32(index) % sandsim_GIVE, i32(index) / sandsim_GIVE);
    if (give != 0) { atomicAdd(&excess[sandsim_excessAt(c)], i32(round(f32(give) * sandsim_giveShare()))); }
  }
  if (index == 0u) {
    let notes = atomicLoad(&wNotes);
    atomicStore(&tileState[slot], (notes & (sandsim_CONTENT | sandsim_LIVE)) | kept | sandsim_RUN);
    if ((notes & sandsim_NOTE_EXCESS) != 0u) {
      let side = f32(sandsim_SIDE) * D.texel;
      for (var k = 0; k < 4; k++) {
        let p = (vec2f(tile) + vec2f(f32(k & 1), f32(k >> 1)) * 0.98 + 0.01) * side;
        let t = clamp(vec2i((p / D.domain + 0.5) * f32(D.mainTiles)), vec2i(0), vec2i(D.mainTiles - 1));
        atomicOr(&tileFlags[t.y * D.mainTiles + t.x], 1u);
      }
    }
  }
}
