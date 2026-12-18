// Where plants stand, chosen afresh every frame from the live sand and the still-water datum, so meadows and dunes
// follow the beach when waves or the wind reshape it. Requires plants.wgsl, noise.wgsl and the struct ScatterParams
// that Life.ts generates:
//   eye: xyz eye. planes: side planes of the view frustum, xyz inward normal, w offset. sun: xyz unit direction to
//   the sun. grass: x candidates per tile, y tile size in metres, z still-water datum, w tiles per side.
//   lod: x radius of full density, y radius where thinning turns from 1/d to 1/d^2, z near level until, w morph band.
//   reach: x seagrass range, y marram range, z marram near level until, w marram morph band.
//   dune: x marram cell in metres, y cells per side. caps: seagrass near, seagrass far, marram near, marram far.
//   clearing: xy middle and z radius of the trodden sand around a campfire, where nothing grows (z 0: none).
//
// Seagrass: 2 m tiles, a fixed low-discrepancy set of candidate shoots per tile. Near the eye all candidates that
// the meadow allows stand; farther away only the first share of each tile's list, the rest shrink away over a
// band, and the survivors widen a little to keep the cover. Near shoots get all leaves, far ones a single strip.
// Marram: up to three tussock candidates per cell of a grid on the dunes. Where the cover is dense all three stand
// and the tussocks merge into a clump, where it is thin one or none: clumps with bare sand between them.
// Both keep plants just outside the picture whose shadows fall into it.

@group(0) @binding(0) var<uniform> P: ScatterParams;
@group(0) @binding(1) var heights: texture_2d<f32>;
@group(0) @binding(2) var solids: texture_2d<f32>;
@group(0) @binding(3) var<storage, read_write> counts: array<atomic<u32>, 4>;
@group(0) @binding(4) var<storage, read_write> grassNear: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> grassFar: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> duneNear: array<vec4f>;
@group(0) @binding(7) var<storage, read_write> duneFar: array<vec4f>;
@group(0) @binding(8) var<storage, read_write> args: array<u32>;
@group(0) @binding(9) var origin: texture_2d<f32>; // x: the undisturbed beach, see Sand.origin

fn scatter_bed(xz: vec2f) -> f32 { return life_bed(heights, xz); }

/**
 * 1 where the sand the plants root in is still there, 0 where it has been dug away: a plant grows on the beach as
 * the waves and the wind shape it, not at the bottom of a hole, where its sand and its roots went with the spade.
 * Seagrass would otherwise sprout in a pit dug deeper than the sea bed it takes it for, and its leaves, which lie
 * on the sand, would climb the walls.
 */
fn scatter_rooted(xz: vec2f, bed: f32) -> f32 { return smoothstep(0.3, 0.12, life_bed(origin, xz) - bed); }

/** True where a stone covers the sand. */
fn scatter_stone(xz: vec2f, bed: f32) -> bool {
  let size = vec2i(textureDimensions(solids));
  let i = clamp(vec2i(life_uv(xz) * vec2f(size)), vec2i(0), size - 1);
  return textureLoad(solids, i, 0).x > bed + 0.02;
}

/** True where neither the point nor four points around it at distance `r` lie under a stone. */
fn scatter_clear(xz: vec2f, bed: f32, r: f32, turn: f32) -> bool {
  if (scatter_stone(xz, bed)) { return false; }
  if (length(xz - P.clearing.xy) < P.clearing.z + r) { return false; }
  for (var k = 0; k < 4; k++) {
    let a = turn + f32(k) * 1.5707963;
    if (scatter_stone(xz + r * vec2f(cos(a), sin(a)), bed)) { return false; }
  }
  return true;
}

fn scatter_visible(c: vec3f, r: f32) -> bool {
  for (var k = 0; k < 4; k++) {
    if (dot(P.planes[k].xyz, c) + P.planes[k].w < -r) { return false; }
  }
  return true;
}

/**
 * Where the shadow of a point `height` metres above the ground falls, relative to its foot: away from the sun, at
 * most `cap` metres. Under water the refracted sun comes in steeper.
 */
fn scatter_shade(height: f32, water: bool, cap: f32) -> vec2f {
  let s = P.sun.xyz;
  let across = length(s.xz);
  var side = across;
  var up = max(s.y, 0.05);
  if (water) { side = across / 1.333; up = sqrt(max(1.0 - side * side, 0.0)); }
  return -s.xz / max(across, 1e-4) * min(height * side / max(up, 0.05), cap);
}

/** Share of the candidates that stand at distance d. */
fn scatter_keep(d: f32) -> f32 {
  let d0 = P.lod.x;
  let d1 = P.lod.y;
  if (d < d0) { return 1.0; }
  if (d < d1) { return d0 / d; }
  return d0 * d1 / (d * d);
}

/** Per tile: shoots for the near and the far list, reserved in one step per list for the whole workgroup. */
var<workgroup> tileCount: array<atomic<u32>, 2>;
var<workgroup> tileBase: array<u32, 2>;

@compute @workgroup_size(64)
fn scatter_grass(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_index) lid: u32) {
  let tiles = u32(P.grass.w);
  let size = P.grass.y;
  let tile = wid.x;
  let corner = vec2f(f32(tile % tiles), f32(tile / tiles)) * size - 0.5 * f32(tiles) * size;
  let centre = corner + 0.5 * size;
  // Whole tiles out of range or out of view first, around the sand in the middle of the tile: the shoots stand on
  // it, their shadows reach a little further.
  let far = length(centre - P.eye.xz) - 0.75 * size;
  if (far > P.reach.x) { return; }
  // Read from the sand, so no early return: the barriers below stay in uniform control flow.
  let seen = scatter_visible(vec3f(centre.x, scatter_bed(centre) + 0.3, centre.y), 0.75 * size + 2.4);

  let n = u32(P.grass.x);
  // The candidates are ranked: past the share kept at the tile's nearest point none of them stands.
  let limit = select(0u, min(n, u32(ceil(scatter_keep(max(far, 0.0)) * f32(n)))), seen);
  let base = life_hash(tile * 7919u + 101u);
  let shift = vec2f(life_unit(base), life_unit(base + 1u));
  let near = P.lod.z;
  let shade = scatter_shade(0.5, true, 1.2);
  // Each invocation keeps its shoots (at most 8, Life.ts allows 512 candidates) until the tile has its places.
  var found: array<vec4f, 16>;
  var nearBits = 0u;
  var m = 0u;
  for (var i = lid; i < limit; i += 64u) {
    let q = fract(shift + f32(i) * vec2f(0.7548776662, 0.5698402910));
    let xz = corner + q * size;
    if (any(abs(xz) > vec2f(0.5 * LIFE_DOMAIN - 0.4))) { continue; }
    let bed = scatter_bed(xz);
    let p = vec3f(xz.x, bed, xz.y);
    let d = distance(p, P.eye.xyz);
    let keep = scatter_keep(d) * (1.0 - smoothstep(P.reach.x - 6.0, P.reach.x, d));
    let rank = (f32(i) + 0.5) / f32(n);
    if (rank >= keep) { continue; }

    // Meadows grow from about 0.8 m below the calm sea outwards, in patches with bare sand between them;
    // deeper down the patches merge.
    let depth = P.grass.z - bed;
    let deep = smoothstep(0.62, 0.95, depth);
    let noise = 0.62 * gnoise(xz * 0.115 + vec2f(7.1, 2.9)) + 0.38 * gnoise(xz * 0.41 + vec2f(2.3, 8.4));
    let meadow = deep * smoothstep(-0.12, 0.16, noise + 0.22 * smoothstep(1.0, 2.2, depth) - 0.06) * scatter_rooted(xz, bed);
    let seed = life_hash(tile * 4099u + i * 31u + 7u) & 0xffffffu;
    let threshold = life_unit(seed + 3u) * 0.85;
    if (meadow <= threshold) { continue; }
    // In the picture, or its shadow is.
    if (!scatter_visible(p + vec3f(0.0, 0.3, 0.0), 1.1) && !scatter_visible(p + vec3f(shade.x, 0.0, shade.y), 0.8)) { continue; }
    // Not out of a stone, nor so close to one that the leaves would grow into it.
    if (!scatter_clear(xz, bed, 0.22, life_unit(seed + 4u) * 6.2831853)) { continue; }

    // Shoots at the rim of a patch and those about to be dropped shrink, so nothing pops.
    let grow = clamp((meadow - threshold) / 0.15, 0.0, 1.0);
    let fade = clamp((keep - rank) / (0.3 * keep), 0.0, 1.0);
    // Fewer shoots far away, each wider by as much: the meadow keeps its cover and its colour from afar.
    let widen = 1.0 / max(keep, 0.08);
    let tall = mix(0.8, 1.25, smoothstep(0.9, 2.2, depth)) * mix(0.45, 1.0, grow) * mix(0.6, 1.0, fade);
    if (m < 8u) {
      found[2u * m] = vec4f(p, f32(seed));
      found[2u * m + 1u] = vec4f(widen * fade * grow, tall, select(1.0, smoothstep(near - P.lod.w, near, d), d < near), 0.0);
      nearBits |= select(0u, 1u << m, d < near);
      m++;
    }
  }

  let mNear = countOneBits(nearBits);
  let offNear = atomicAdd(&tileCount[0], mNear);
  let offFar = atomicAdd(&tileCount[1], m - mNear);
  workgroupBarrier();
  if (lid == 0u) {
    tileBase[0] = atomicAdd(&counts[0], atomicLoad(&tileCount[0]));
    tileBase[1] = atomicAdd(&counts[1], atomicLoad(&tileCount[1]));
  }
  workgroupBarrier();
  var kn = tileBase[0] + offNear;
  var kf = tileBase[1] + offFar;
  for (var j = 0u; j < m; j++) {
    if ((nearBits & (1u << j)) != 0u) {
      if (kn < P.caps.x) { grassNear[2u * kn] = found[2u * j]; grassNear[2u * kn + 1u] = found[2u * j + 1u]; }
      kn++;
    } else {
      if (kf < P.caps.y) { grassFar[2u * kf] = found[2u * j]; grassFar[2u * kf + 1u] = found[2u * j + 1u]; }
      kf++;
    }
  }
}

@compute @workgroup_size(64)
fn scatter_dune(@builtin(global_invocation_id) gid: vec3u) {
  let cells = u32(P.dune.y);
  if (gid.x >= cells * cells) { return; }
  let cell = P.dune.x;
  let corner = vec2f(f32(gid.x % cells), f32(gid.x / cells)) * cell - 0.5 * f32(cells) * cell;
  let near = P.reach.z;
  for (var k = 0u; k < 3u; k++) {
    let seed = life_hash(gid.x * 2654435761u + k * 0x9e3779b9u + 17u) & 0xffffffu;
    let xz = corner + (0.06 + 0.88 * vec2f(life_unit(seed + 1u), life_unit(seed + 2u))) * cell;
    if (any(abs(xz) > vec2f(0.5 * LIFE_DOMAIN - 1.0))) { continue; }
    let bed = scatter_bed(xz);
    let p = vec3f(xz.x, bed, xz.y);
    let d = distance(p, P.eye.xyz);
    if (d > P.reach.y) { continue; }

    // Marram binds the dunes above the reach of the swash, in clumps with bare sand between them. The k-th candidate
    // of a cell stands where the cover passes its third: dense clumps get all three, thin cover one, bare sand none.
    let rise = bed - P.grass.z;
    let high = smoothstep(0.62, 0.95, rise);
    let noise = 0.65 * gnoise(xz * 0.23 + vec2f(3.7, 1.2)) + 0.35 * gnoise(xz * 0.71 + vec2f(8.1, 4.4));
    let cover = high * smoothstep(-0.28, 0.22, noise + 0.3 * smoothstep(0.95, 1.4, rise)) * scatter_rooted(xz, bed);
    let threshold = (f32(k) + life_unit(seed + 3u)) / 3.0;
    if (cover <= threshold) { continue; }

    // Wider where the clump is dense; taller on the crest.
    let grow = clamp((cover - threshold) / 0.2, 0.0, 1.0);
    var radius = mix(0.15, 0.44, grow) * (0.75 + 0.5 * life_unit(seed + 4u)) * mix(0.85, 1.15, cover);
    let tall = mix(0.6, 1.0, grow) * (0.85 + 0.3 * life_unit(seed + 5u)) * mix(0.85, 1.1, smoothstep(0.9, 1.4, rise));
    // In the picture, or the long shadow of a low sun is.
    let shade = scatter_shade(0.9 * tall, false, 6.0);
    let mid = p + vec3f(0.5 * shade.x, 0.4, 0.5 * shade.y);
    if (!scatter_visible(p + vec3f(0.0, 0.5, 0.0), radius + 1.0) && !scatter_visible(mid, 0.5 * length(shade) + 0.8)) { continue; }
    let e = 0.35;
    let slope = length(vec2f(scatter_bed(xz + vec2f(e, 0.0)) - scatter_bed(xz - vec2f(e, 0.0)), scatter_bed(xz + vec2f(0.0, e)) - scatter_bed(xz - vec2f(0.0, e)))) / (2.0 * e);
    if (slope > 0.75) { continue; }
    // Next to a stone the tussock stays small, so no leaf grows out of the rock.
    let turn = life_unit(seed + 6u) * 6.2831853;
    if (!scatter_clear(xz, bed, radius, turn)) {
      radius *= 0.5;
      if (!scatter_clear(xz, bed, radius, turn)) { continue; }
    }

    let a = vec4f(p, f32(seed));
    if (d < near) {
      let i = atomicAdd(&counts[2], 1u);
      if (i < P.caps.z) {
        duneNear[2u * i] = a;
        duneNear[2u * i + 1u] = vec4f(radius, tall, smoothstep(near - P.reach.w, near, d), 0.0);
      }
    } else {
      let i = atomicAdd(&counts[3], 1u);
      if (i < P.caps.w) {
        duneFar[2u * i] = a;
        duneFar[2u * i + 1u] = vec4f(radius, tall, 1.0, 0.0);
      }
    }
  }
}

/** Instance counts into the indirect draws: 4 lists of indexed draws, 5 words each, then the same 4 lists again
 * for the shadow pass, which draws them with fewer segments. */
@compute @workgroup_size(4)
fn scatter_finish(@builtin(local_invocation_index) k: u32) {
  var cap = array<u32, 4>(P.caps.x, P.caps.y, P.caps.z, P.caps.w);
  let n = min(atomicLoad(&counts[k]), cap[k]);
  args[k * 5u + 1u] = n;
  args[(k + 4u) * 5u + 1u] = n;
}
