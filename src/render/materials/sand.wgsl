// Beach and sea bed. Requires frame, common, shadow and caustic libraries.
struct Bed { height: f32, slope: vec2f, state: vec4f }

fn bed_far(xz: vec2f) -> f32 {
  // Outside the simulated square the ground is the scene's as drawn (world/scenes): the shelf falling away
  // around the cay, or the land and the floor around a lagoon. It meets the floor inside at the rim.
  return scene_far(xz);
}

// The far map of a scene that has one (SCENE_MAP, render/FarMap.ts): scene_far and scene_cover baked once at
// load, as engines keep terrain in height and splat maps. `far` = (height, canopy, trees - rock, light in
// the canopy). Outside the map, or without one, the ground is evaluated as drawn.
fn bed_mapUv(xz: vec2f) -> vec2f { return (xz - SCENE_MAP.xy) / SCENE_MAP.z + 0.5; }
fn bed_mapped(xz: vec2f) -> bool {
  let uv = bed_mapUv(xz);
  return SCENE_MAP.w > 0.0 && all(uv > vec2f(0.001)) && all(uv < vec2f(0.999));
}
fn bed_farSplitAt(far: texture_2d<f32>, smp: sampler, xz: vec2f) -> vec2f {
  if (bed_mapped(xz)) { return textureSampleLevel(far, smp, bed_mapUv(xz), 0.0).xy; }
  return scene_farSplit(xz);
}
fn bed_farAt(far: texture_2d<f32>, smp: sampler, xz: vec2f) -> f32 { return bed_farSplitAt(far, smp, xz).x; }
fn bed_coverAt(far: texture_2d<f32>, smp: sampler, xz: vec2f) -> vec4f {
  if (bed_mapped(xz)) {
    let a = textureSampleLevel(far, smp, bed_mapUv(xz), 0.0);
    return vec4f(max(a.z, 0.0), max(-a.z, 0.0), a.w, a.y);
  }
  return scene_cover(xz);
}

// How high the land stands solid at xz, its wood included: a mirror ray that went behind what the picture shows
// (common.wgsl screen_reflection) and is lower than this has run into the hidden part of a hill or a wood. The far map
// read without a filter (`farPoint`: the fragment stage has no sampler left for it) gives the ground with the drawn
// canopy, `canopy` the domes of the plants' crowns (render/FarMap.ts). Under and between the crowns, wherever the map
// says trees, the shrubs and trunks of the wood stand BED_UNDERWOOD high (sea hibiscus and sea grape 5 m, screw pine
// 3 m): a ray down there finds no way through to the sky. Beyond a map that covers a wood nothing is known, and all of
// it counts as solid, as the march always took it.
const BED_UNDERWOOD = 5.0;
fn bed_solidTop(farPoint: texture_2d<f32>, canopy: texture_2d<f32>, heights: texture_2d<f32>, smp: sampler, xz: vec2f) -> f32 {
  var top = 1.0e9;
  if (bed_mapped(xz)) {
    let uv = bed_mapUv(xz);
    let n = vec2i(textureDimensions(farPoint));
    let m = vec2i(textureDimensions(canopy));
    let a = textureLoad(farPoint, clamp(vec2i(uv * vec2f(n)), vec2i(0), n - 1), 0);
    top = max(max(a.x, a.x - a.y + max(a.z, 0.0) * BED_UNDERWOOD), textureLoad(canopy, clamp(vec2i(uv * vec2f(m)), vec2i(0), m - 1), 0).x);
  } else if (!SCENE_COVER) {
    top = scene_far(xz);
  }
  // The sand of the simulated square, as it lies now.
  let k = domain_mask(xz);
  if (k > 0.0) { top = mix(top, textureSampleLevel(heights, smp, domain_uv(xz), 0.0).x, k); }
  return top;
}

// Height of the ground beyond the square, its slope over `e` metres, and the highest canopy among the
// points read (w): ground whose slope reaches into the edge of a wood is drawn as that edge, not as sand
// tilted up towards the light, which drew a bright seam along the wood.
fn bed_farShape(far: texture_2d<f32>, smp: sampler, xz: vec2f, e: f32) -> vec4f {
  let c = bed_farSplitAt(far, smp, xz);
  let x = bed_farSplitAt(far, smp, xz + vec2f(e, 0.0));
  let z = bed_farSplitAt(far, smp, xz + vec2f(0.0, e));
  return vec4f(c.x, vec2f(x.x - c.x, z.x - c.x) / e, max(c.y, max(x.y, z.y)));
}

// Beyond the square nothing is simulated: the sand there is wet below the reach of the waves and dry
// above, as the sand inside starts out (sandsim init).
fn bed_farState(xz: vec2f, y: f32) -> vec4f {
  let sea = frame_sunLight().w;
  let edge = y - sea + 0.05 * gnoise(xz * 0.9 + 4.0) + 0.02 * gnoise(xz * 3.1);
  let below = smoothstep(0.02, -0.02, y - sea);
  return vec4f(max(0.74 * smoothstep(0.42, 0.20, edge), below), below, max(smoothstep(0.05, 0.3, edge), 0.85 * smoothstep(0.35, 1.0, sea - y)), 0.0);
}

// What grows or stands bare beyond the square, scene_cover(): a canopy of leaves seen from afar, or rock.
// Stand-ins until the plants come, kept plain: dark, rough, varied in tone from crown to crown.
// `lifted`: metres the drawn point stands above the ground under the canopy. A triangle across the edge of
// the wood reaches from the ground up into the leaves: all of it that stands in the air is leaves too.
fn bed_dress(S0: sand_Surface, xz: vec2f, cover: vec4f, slope: vec2f, lifted: f32, edge: f32) -> sand_Surface {
  var S = S0;
  let n1 = gnoise(xz * 0.31 + 2.0);
  let n2 = gnoise(xz * 0.045 + 9.0);
  // Leaves, darker and bluer deep in the wood and on its steep faces, where light comes only from within. A
  // little darker than the crowns of the real trees in front, which hold shade between them seen from above.
  let leaf = mix(vec3f(0.028, 0.048, 0.019), vec3f(0.058, 0.077, 0.029), clamp(0.5 + 0.6 * n1, 0.0, 1.0)) * (0.85 + 0.3 * n2);
  let rock = vec3f(0.150, 0.138, 0.118) * (0.75 + 0.35 * gnoise(xz * 0.9 + 5.0)) * mix(0.7, 1.0, clamp(0.5 + n2, 0.0, 1.0));
  // Even a low edge of the wood is all leaves: the canopy rises within a few metres.
  // A sand-coloured skirt under the first crowns, lit on its slope, drew a white seam along the wood.
  let trees = max(max(smoothstep(0.0, 0.2, cover.x), smoothstep(0.04, 0.4, lifted)), smoothstep(0.3, 1.5, edge));
  let any_ = max(trees, cover.y);
  S.albedo = mix(S.albedo, mix(rock, leaf, trees), any_);
  S.roughness = mix(S.roughness, 0.9, any_);
  // Leaves and weathered rock scatter little light forward: without this the sand's sheen lit them like
  // dunes against a low sun.
  S.specular = mix(S.specular, 0.004, any_);
  S.sunlit = mix(S.sunlit, 0.5 + 0.5 * cover.z, trees);
  S.sigma = mix(S.sigma, 0.5, any_);
  S.sparkle *= 1.0 - any_;
  S.slope = mix(S.slope, 0.45 * vec2f(gnoise(xz * 1.9), gnoise(xz * 1.9 + 13.0)), trees);
  let steep = smoothstep(0.6, 2.5, length(slope));
  S.cavity = mix(S.cavity, (0.3 + 0.7 * cover.z) * (0.8 + 0.2 * clamp(0.5 + n1, 0.0, 1.0)) * mix(1.0, 0.45, steep), trees);
  S.wet = mix(S.wet, 0.0, any_);
  return S;
}

fn bed_height(heights: texture_2d<f32>, smp: sampler, xz: vec2f) -> f32 {
  let y = textureSampleLevel(heights, smp, domain_uv(xz), 0.0).x;
  let k = domain_mask(xz);
  // Inside, the ground beyond is not wanted: a scene's may be costly to evaluate.
  if (k >= 1.0) { return y; }
  return mix(bed_far(xz), y, k);
}

// bed_height with the far map, for the surfaces that reach far beyond the square.
fn bed_heightAt(heights: texture_2d<f32>, far: texture_2d<f32>, smp: sampler, xz: vec2f) -> f32 {
  let y = textureSampleLevel(heights, smp, domain_uv(xz), 0.0).x;
  let k = domain_mask(xz);
  if (k >= 1.0) { return y; }
  return mix(bed_farAt(far, smp, xz), y, k);
}

// The drawn sand: the main grid as the cubic B-spline that sand_fragment shades (sandsim_spline). Read
// bilinearly instead, a wall one cell wide stood upright in the mesh while the shading laid its lower part
// down flat, with the foot of the B-spline a cell further out: the wall's foot was lit and shadowed as
// ground, in teeth one cell apart. Elsewhere the two differ by about a millimetre.
fn bed_shape(heights: texture_2d<f32>, far: texture_2d<f32>, smp: sampler, xz: vec2f) -> f32 {
  let k = domain_mask(xz);
  if (k <= 0.0) { return bed_farAt(far, smp, xz); }
  let y = sandsim_splineQuick(heights, smp, xz, DOMAIN_SIZE);
  if (k >= 1.0) { return y; }
  return mix(bed_farAt(far, smp, xz), y, k);
}

// The fine relief around the visitor (Sand.detail, see src/sim/sand/sample.wgsl) as far as a mesh with
// vertices `spacing` metres apart can carry it: prints and rims get their depth, the 6 mm parts are left
// to the normal. `smp` repeats and filters between mips.
fn bed_relief(detail: texture_2d<f32>, smp: sampler, xz: vec2f, spacing: f32) -> f32 {
  let window = frame_sandWindow();
  let fade = sandsim_fade(xz, window) * domain_mask(xz);
  if (fade <= 0.0) { return 0.0; }
  let texel = window.z / window.w;
  let lod = clamp(log2(max(spacing, texel) / texel), 0.0, f32(textureNumLevels(detail)) - 1.0);
  return fade * textureSampleLevel(detail, smp, xz / window.z, lod).x;
}

// Height of the drawn sand for the marches below: the main grid as a B-spline plus the fine relief, as
// sand_fragment shades it. Relief finer than `pixel` metres is left out. `smp` clamps, `detailSmp`
// repeats. Five taps.
fn bed_drawn(heights: texture_2d<f32>, detail: texture_2d<f32>, smp: sampler, detailSmp: sampler, xz: vec2f, pixel: f32) -> f32 {
  return sandsim_splineQuick(heights, smp, xz, DOMAIN_SIZE) + bed_relief(detail, detailSmp, xz, pixel);
}

// The same with the main grid read bilinearly: two taps. The two differ by about a millimetre where the
// sand is curved, in a hole or on a heap, and along the cells of the grid, which shows as a lattice of
// light and shade only within a few cells of the shaded point; at the walls of towers by centimetres.
fn bed_drawnLinear(heights: texture_2d<f32>, detail: texture_2d<f32>, smp: sampler, detailSmp: sampler, xz: vec2f, pixel: f32) -> f32 {
  return textureSampleLevel(heights, smp, domain_uv(xz), 0.0).x + bed_relief(detail, detailSmp, xz, pixel);
}

// Steps of the sun march that read the B-spline, up to about 0.2 m from the shaded point at quality
// high; farther ones read bed_drawnLinear. That moves the ends of long shadows by a pixel at most and
// saves a third of what the B-spline all the way costs (0.05 of 0.15 ms at 1280x720, December 2026).
const bed_SPLINE_STEPS = 7;

// sand_sunShadow (shaders/sand.wgsl) over the drawn sand instead of the bilinear main grid alone: a
// hole, heap or print casts the shadow of the shape that is drawn, and none where nothing is drawn.
fn bed_sunShadow(heights: texture_2d<f32>, detail: texture_2d<f32>, smp: sampler, detailSmp: sampler, xz: vec2f, y: f32, sun: vec3f, reach: f32, steps: i32, jitter: f32, pixel: f32) -> f32 {
  let flat_ = length(sun.xz);
  if (flat_ < 1e-3) { return 1.0; }
  if (sun.y <= 0.0) { return 0.0; }
  let dir = sun.xz / flat_;
  let climb = sun.y / flat_;
  let first = 0.75 * DOMAIN_SIZE / f32(textureDimensions(heights).x);
  let growth = pow(max(reach / first, 1.0), 1.0 / f32(steps));
  var t = first * mix(1.0, growth, jitter);
  var horizon = -10.0;
  let soft = 0.0105 * (1.0 + climb * climb);
  for (var i = 0; i < steps; i++) {
    let q = xz + dir * t;
    let fine = max(pixel, 0.1 * t);
    var h = 0.0;
    if (i < bed_SPLINE_STEPS) { h = bed_drawn(heights, detail, smp, detailSmp, q, fine); }
    else { h = bed_drawnLinear(heights, detail, smp, detailSmp, q, fine); }
    horizon = max(horizon, (h - y - 0.0012) / t);
    if (horizon > climb + soft) { return 0.0; }
    t *= growth;
  }
  return 1.0 - smoothstep(climb - soft, climb + soft, horizon);
}

// sand_enclosure (shaders/sand.wgsl) over the drawn sand: (sky visibility, light from sunlit walls,
// mean open direction xz). Openness changes slowly with the heights, so the bilinear main grid serves.
fn bed_enclosure(heights: texture_2d<f32>, detail: texture_2d<f32>, smp: sampler, detailSmp: sampler, xz: vec2f, y: f32, sun: vec3f, radius: f32, jitter: f32, pixel: f32) -> vec4f {
  let flat_ = max(length(sun.xz), 1e-4);
  let toSun = sun.xz / flat_;
  var open = 0.0;
  var bounce = 0.0;
  var bent = vec2f(0.0);
  for (var i = 0; i < 8; i++) {
    let a = (f32(i) + jitter) * (sand_TAU / 8.0);
    let d = vec2f(cos(a), sin(a));
    let near_ = radius * 0.30;
    let h0 = bed_drawnLinear(heights, detail, smp, detailSmp, xz + d * near_, max(pixel, 0.1 * near_)) - y;
    let h1 = bed_drawnLinear(heights, detail, smp, detailSmp, xz + d * radius, max(pixel, 0.1 * radius)) - y;
    let s = max(max(h0 / near_, h1 / radius), 0.0);
    let blocked = s * s / (1.0 + s * s);
    open += 1.0 - blocked;
    bent += d * (1.0 - blocked);
    let facing = max(-dot(d, toSun), 0.0);
    bounce += blocked * facing * (flat_ * min(s, 1.5) / sqrt(1.0 + s * s) + sun.y);
  }
  return vec4f(open / 8.0, bounce / 4.0, bent / 8.0);
}

fn bed_at(heights: texture_2d<f32>, states: texture_2d<f32>, smp: sampler, xz: vec2f) -> Bed {
  let size = vec2f(textureDimensions(heights));
  let uv = domain_uv(xz);
  let e = 0.75 / size;
  let c = sample_smooth(heights, smp, uv).x;
  let dx = sample_smooth(heights, smp, uv + vec2f(e.x, 0.0)).x - sample_smooth(heights, smp, uv - vec2f(e.x, 0.0)).x;
  let dz = sample_smooth(heights, smp, uv + vec2f(0.0, e.y)).x - sample_smooth(heights, smp, uv - vec2f(0.0, e.y)).x;
  let k = domain_mask(xz);
  var b: Bed;
  b.height = mix(bed_far(xz), c, k);
  b.slope = vec2f(dx, dz) / (2.0 * e * DOMAIN_SIZE) * k;
  b.state = textureSampleLevel(states, smp, uv, 0.0);
  return b;
}

// Share of the sun's illuminance, measured across its rays, that arrives below the surface.
// Refraction turns a low sun steeply down and spreads its light over a wider beam.
fn water_beam(sun: vec3f) -> f32 {
  return (1.0 - fresnel_water(sun.y)) * max(sun.y, 0.0) / sqrt(max(1.0 - (1.0 - sun.y * sun.y) / (WATER_IOR * WATER_IOR), 0.05));
}

// Radiance of an average sandy bottom, for places that the picture does not show.
fn bed_plain(depth: f32) -> vec3f {
  let sun = frame_sun().xyz;
  let shear = frame_caustic().zw;
  let sigma = frame_water().rgb + 0.35 * frame_water().w;
  let direct = frame_sunLight().rgb * max(sun.y, 0.0) * (1.0 - fresnel_water(sun.y)) * exp(-sigma * depth * sqrt(1.0 + dot(shear, shear)));
  let sky = frame_ambient(vec3f(0.0, 1.0, 0.0)) * 0.93 * exp(-sigma * depth * 1.25);
  return vec3f(0.180, 0.125, 0.077) / 3.14159265 * (direct + sky);
}

// The same bottom at a point q on the bed, lit as water_light() lights the sand there: with its
// caustics and the shade of the foam above. For views into the water that leave the picture.
fn bed_lit(surf: texture_2d<f32>, foam: texture_2d<f32>, caustics: texture_2d<f32>, smp: sampler, q: vec3f, vis: f32) -> vec3f {
  let l = water_light(surf, foam, caustics, smp, q);
  let below = sand_refractedSun(frame_sun().xyz);
  return vec3f(0.180, 0.125, 0.077) / 3.14159265 * (frame_sunLight().rgb * l.sun * (below.y * vis) + frame_ambient(vec3f(0.0, 1.0, 0.0)) * l.sky);
}

// Sunlight and skylight that reach a point below the water surface. Standing water, even the few
// millimetres that the water mesh leaves to the film of the sand, mirrors a share of the low sun at
// its surface, the glint of the film; that share never reaches what lies below. Without this, a sheet
// thinning to a few millimetres lit the sand with the full sun and showed as a lighter, more orange
// patch amid the water around it. The film left on drained sand keeps the full sun.
struct WaterLight { sun: vec3f, sky: vec3f, depth: f32 }
fn water_light(surf: texture_2d<f32>, foam: texture_2d<f32>, caustics: texture_2d<f32>, smp: sampler, p: vec3f) -> WaterLight {
  let c = frame_caustic();
  let c2 = frame_caustic2();
  let here = sample_smooth(surf, smp, domain_uv(p.xz)).xy;
  let k = domain_mask(p.xz);
  let sun = frame_sun().xyz;
  let level = mix(frame_sunLight().w, here.x, k);
  let mirrored = fresnel_water(max(sun.y, 0.0)) * smoothstep(0.0005, 0.0015, here.y) * (1.0 - smoothstep(0.0, 0.003, p.y - level)) * k;
  var w = WaterLight(vec3f(1.0 - mirrored), vec3f(1.0), 0.0);
  let depth = max(level - p.y, 0.0) * mix(1.0, smoothstep(0.0005, 0.004, here.y), k);
  if (depth <= 0.0) { return w; }
  // Where the refracted sun ray entered the water.
  let entry = p.xz - c.zw * p.y;
  let path = depth * sqrt(1.0 + dot(c.zw, c.zw));
  let sigma = frame_water().rgb + 0.35 * frame_water().w * vec3f(1.0);
  let q = caustic_uv(p, c.zw, c.xy, c2.x);
  let raw = textureSampleLevel(caustics, smp, q.xy, 0.0).x;
  let gain = mix(1.0, raw, q.z * c2.y * smoothstep(0.0, 0.08, depth) * mix(1.0, 0.35, smoothstep(2.0, 6.0, depth)));
  let f = textureSampleLevel(foam, smp, domain_uv(entry), 0.0);
  let shade = 1.0 - 0.8 * smoothstep(0.35, 1.1, f.x) * k;
  w.sun = exp(-sigma * path) * gain * shade * mix(1.0 - mirrored, water_beam(sun), smoothstep(0.0, 0.004, depth));
  w.sky = exp(-sigma * depth * 1.25) * 0.93 * mix(1.0, shade, 0.6);
  w.depth = depth;
  return w;
}

// Where on the surface (B-spline plus relief, bed_drawn) a point `p` of a drawn triangle lies at its own
// height. `uphill`: the direction in which the drawn triangle rises; the place lies that way when p is
// above the surface there (`miss` > 0), the other way when below, within 6 cm, more than a triangle is
// wide where it matters. Bisection, then the secant within the last step.
fn bed_onSurface(heights: texture_2d<f32>, detail: texture_2d<f32>, smp: sampler, detailSmp: sampler, p: vec3f, uphill: vec2f, miss: f32, pixel: f32) -> vec2f {
  let s = sign(miss);
  let way = uphill * s;
  // g(t) = s * (surface - p.y) along the way: below zero at the start, zero where the place is.
  var a = 0.0;
  var b = 0.06;
  var ga = -abs(miss);
  var gb = s * (bed_drawn(heights, detail, smp, detailSmp, p.xz + way * b, pixel) - p.y);
  if (gb < 0.0) { return p.xz + way * b; }
  for (var i = 0; i < 5; i++) {
    let m = 0.5 * (a + b);
    let gm = s * (bed_drawn(heights, detail, smp, detailSmp, p.xz + way * m, pixel) - p.y);
    if (gm < 0.0) { a = m; ga = gm; } else { b = m; gb = gm; }
  }
  return p.xz + way * mix(a, b, clamp(-ga / max(gb - ga, 1e-6), 0.0, 1.0));
}

fn sand_fragment(heights: texture_2d<f32>, states: texture_2d<f32>, detail: texture_2d<f32>, surf: texture_2d<f32>, foam: texture_2d<f32>,
    caustics: texture_2d<f32>, shadowMap: texture_depth_2d_array, occlusion: texture_2d<f32>, skyMap: texture_2d<f32>, landing: texture_2d<f32>,
    grainColor: texture_2d<f32>, grainShape: texture_2d<f32>, detailColor: texture_2d<f32>, detailShape: texture_2d<f32>, noiseMap: texture_2d<f32>, rippleMap: texture_2d<f32>,
    far: texture_2d<f32>, smp: sampler, sandSmp: sampler, detailSmp: sampler, p: vec3<f32>, pixel: vec4<f32>) -> mat4x4<f32> {
  let dx = dpdx(p.xz);
  let dy = dpdy(p.xz);
  // Slope of the drawn triangle.
  let across = cross(dpdx(p), dpdy(p));
  let chord = -across.xz / select(across.y, 1e-9, abs(across.y) < 1e-9);
  let toEye = frame_eye().xyz - p;
  let dist = length(toEye);
  let v = toEye / dist;
  let noise = interleaved_noise(pixel.xy, frame_grid().w);
  let inside = domain_mask(p.xz);
  // The simulated surface: the main grid as a B-spline plus the fine relief around the visitor, the two
  // halves of sandsim_surface. The relief alone also decides where water lingers.
  let footprint = min(max(length(dx), length(dy)), 4.0 * sqrt(max(abs(dx.x * dy.y - dx.y * dy.x), 1e-12)));
  var fine = sandsim_relief(detail, detailSmp, p.xz, frame_sandWindow(), footprint) * inside;
  var shape = sandsim_spline(heights, smp, p.xz, DOMAIN_SIZE) + fine;
  // The mesh meets the surface only at its vertices, 2.5 cm and more apart. Across the foot of a wall a
  // triangle is a chord whose lower part hangs over the ground in front: shaded at its own place, it was
  // lit, shadowed, rippled and coloured as that ground, in teeth as wide as the triangles. It
  // stands for the wall at its own height, so it is shaded there; only where the surface straight below
  // or above is nearer, the point stays where it is (the last centimetre at the foot, else light slivers).
  let miss = p.y - shape.x;
  var at = p.xz;
  if (inside > 0.0 && abs(miss) > 0.0005 && dot(chord, chord) > 0.36) {
    let side = bed_onSurface(heights, detail, smp, detailSmp, p, normalize(chord), miss, footprint);
    if (length(side - p.xz) < abs(miss)) {
      at = side;
      fine = sandsim_relief(detail, detailSmp, at, frame_sandWindow(), footprint) * inside;
      shape = sandsim_spline(heights, smp, at, DOMAIN_SIZE) + fine;
    }
  }
  let q = vec3f(at.x, p.y, at.y);
  var macroSlope = shape.yz * inside;
  var state = sand_stateSmooth(states, smp, q.xz, DOMAIN_SIZE);
  var ground = vec4f(0.0);
  if (inside < 1.0) {
    // Over a step that grows smoothly with the distance: one taken from the triangle's size on screen jumps
    // from triangle to triangle and draws their edges into the light.
    ground = bed_farShape(far, smp, q.xz, clamp(0.03 * dist, 0.25, 6.0));
    macroSlope = mix(ground.yz, macroSlope, inside);
    // Beyond, the sand is wet and dry by its height, as it starts out inside. Not the state at the rim
    // carried outwards: where a beach crosses the rim, the shoreline lies elsewhere a few metres on, and
    // the rim's wet sand drew a straight sheet of water across the dry beach there.
    state = mix(bed_farState(q.xz, p.y), state, inside);
  }
  // Drops that came down leave wet specks; rain wets exposed sand and adds a thin gloss film.
  state.x = max(state.x, spray_landing(landing, smp, q.xz, frame_landing().xyz).w);
  let wetRain = frame_weather().z;
  if (wetRain > 0.0) {
    state.x = max(state.x, wetRain * 0.88);
    state.y = max(state.y, wetRain * 0.32);
  }
  // Wave ripples below, wind ripples above. The face of the beach between them is washed smooth,
  // so the two patterns never meet.
  let border = frame_sunLight().w + 0.03 * gnoise(q.xz * 0.9) + 0.012 * gnoise(q.xz * 3.7);
  state.z *= smoothstep(0.06, 0.17, abs(p.y - border - 0.06));
  let light = water_light(surf, foam, caustics, smp, q);
  let submerged = smoothstep(0.0, 0.004, light.depth);

  var P: sand_Point;
  P.xz = q.xz;
  P.y = p.y;
  P.dx = dx;
  P.dy = dy;
  P.state = state;
  P.macroSlope = macroSlope;
  P.wind = frame_wind().xy;
  P.waves = frame_wind().zw;
  P.flavour = sand_rippleFlavour(p.y, border);
  P.submerged = submerged;
  P.relief = fine.x;
  // Light arrives steeper below the surface.
  let sun = frame_sun().xyz;
  P.sun = normalize(mix(sun, sand_refractedSun(sun), submerged));
  P.eye = v;
  var S = sand_surface(P, grainColor, grainShape, detailColor, detailShape, noiseMap, rippleMap, sandSmp);
  // The film pattern drifts slowly while the water drains.
  let F = sand_filmAt(noiseMap, sandSmp, q.xz, dx, dy, state.y * (1.0 - submerged), S.height + fine.x, frame_eye().w);
  S = sand_soakMargin(S, F);
  var cover = vec4f(0.0);
  if (inside < 1.0) { cover = bed_coverAt(far, smp, q.xz); }
  // Only in a scene with a canopy (SCENE_COVER): elsewhere the coarse mesh lies a little off the ground too.
  let lifted = select(0.0, (p.y - (ground.x - cover.w)) * (1.0 - inside) * (1.0 - submerged), SCENE_COVER);
  cover = vec4f(cover.xy * (1.0 - inside), cover.zw);
  let edge = select(0.0, ground.w * (1.0 - inside) * (1.0 - submerged), SCENE_COVER);
  if (lifted > 0.04 || edge > 0.3 || max(cover.x, cover.y) > 0.0) { S = bed_dress(S, q.xz, cover, macroSlope, lifted, edge); }
  let smoothNormal = normalize(vec3f(-macroSlope.x, 1.0, -macroSlope.y));
  let n = normalize(vec3f(-macroSlope.x - S.slope.x, 1.0, -macroSlope.y - S.slope.y));

  let E0 = frame_sunLight().rgb;
  let cloud = frame_cloud(q);
  var vis = 0.0;
  if (cloud > 0.0 && max(E0.r, max(E0.g, E0.b)) > 1e-5) {
    vis = shadow_sun(shadowMap, frame_shadow0(), frame_shadow1(), frame_shadow().xy, q, smoothNormal, noise) * cloud;
  }
  var open = mix(1.0, sample_smooth(occlusion, smp, domain_uv(q.xz)).x, inside);
  var glow = 0.0;
  if (dist < 45.0 && inside > 0.0) {
    // Near the eye the sand shades itself as it is drawn, B-spline plus fine relief, which `shape` is.
    // Farther out the bilinear main grid is enough and cheaper.
    if (vis > 0.0) {
      if (dist < 25.0) { vis *= bed_sunShadow(heights, detail, smp, detailSmp, q.xz, shape.x, P.sun, 2.0, 14, noise, footprint); }
      else { vis *= sand_sunShadow(heights, smp, q.xz, shape.x, P.sun, DOMAIN_SIZE, 2.0, 14, noise); }
    }
    if (dist < 25.0) {
      // Light from sunlit walls keeps holes and prints warm instead of black.
      let walls = bed_enclosure(heights, detail, smp, detailSmp, q.xz, shape.x, P.sun, 0.26, noise, footprint);
      open = min(open, walls.x);
      glow = walls.y;
    }
  }
  let E = frame_sunLight().rgb * light.sun;
  let sky = frame_ambient(n) / 3.14159265 * light.sky;
  let r = reflect(-v, n);
  let blurred = sky_reflection(skyMap, smp, normalize(vec3f(r.x, max(r.y, 0.02), r.z)), S.roughness);
  var c = sand_shade(S, n, v, P.sun, E * vis, sky, blurred, open);
  c += S.albedo * S.cavity * glow * E / 3.14159265 * sand_DRY * vec3f(0.78, 0.60, 0.44);
  // A campfire nearby, see world/camp.
  c += S.albedo * fire_light(q, n) * (S.cavity / 3.14159265) * (1.0 - submerged);

  // Alpha tells the water pass how strongly the film mirrors, so it can add stones to the reflection.
  var mirrored = 0.0;
  if (F.coverage > 0.0) {
    let s = macroSlope + F.slope;
    let skin = normalize(vec3f(-s.x, 1.0, -s.y));
    let m = reflect(-v, skin);
    c = sand_shadeFilm(F, c, skin, v, sun, E * vis, sky_reflection(skyMap, smp, normalize(vec3f(m.x, abs(m.y), m.z)), 0.0));
    mirrored = F.coverage * fresnel_water(dot(skin, v));
  }
  // Land far off fades into the sky; under water the water does that itself.
  // Seen from far off the sand inside the square hazes too: else the rim drew a line from above.
  let hazed = max(1.0 - inside, smoothstep(30.0, 60.0, dist)) * (1.0 - submerged);
  if (hazed > 0.0) { c = mix(c, sky_hazed(skyMap, smp, c, dist, v), hazed); }
  return mat4x4f(vec4f(c, mirrored), vec4f(0.0), vec4f(0.0), vec4f(0.0));
}
