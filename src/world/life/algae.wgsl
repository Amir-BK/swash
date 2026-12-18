// Seaweed on the stones: bladder wrack (Fucus vesiculosus), olive-brown straps with a midrib that fork in two again
// and again and carry air bladders in pairs, and sea lettuce (Ulva), small, thin, ruffled sheets of light green.
// Fronds float up and stream with the water while it covers them. When the wave draws back they fall onto the stone:
// they lie on it and follow it down, hang where it falls away and come to rest on the sand. They stay wet and glossy
// as long as the stone around them does (the line the water reached lately, foam.w).
// Instance a: holdfast xyz, seed. b: outward normal of the stone, length. c: direction down along the stone, kind
// (0 wrack, 1 sea lettuce). The vertex index picks strand, row and column: ALGAE_STRANDS * (seg + 1) * 3 vertices.
// A wrack frond is a stalk that forks, and one of its arms forks again; a sea lettuce plant has up to three lobes.
// Life.ts puts `const ALGAE_STRANDS` (FROND_STRANDS of algae.ts) in front.
const ALGAE_FUCUS_WIDTH = 0.016;
/** Beyond this many metres from the eye a frond is less than a pixel wide and is not drawn. */
const ALGAE_REACH = 32.0;
const ALGAE_ULVA_WIDTH = 0.03;

struct algae_Vertex {
  p: vec3f,
  normal: vec3f,
  across: vec3f,
  t: f32,
  side: f32,
  width: f32,
  /** Seed and strand, for the fragment: (seed & 0xfff) * 4 + strand. */
  id: u32,
}

/** Everything one strand decides by itself, the same in the vertex and the fragment stage. */
fn algae_strand(id: u32) -> u32 { return life_hash(id * 0x9e3779b9u + 5u); }

/**
 * Top of the solids under a point, from their map (rgba16float, r: top, -1000 where there is none), bilinear. Where a
 * corner has no stone the top falls away there, so the rim of a stone is rounded off.
 */
fn algae_top(solids: texture_2d<f32>, xz: vec2f) -> f32 {
  let size = vec2i(textureDimensions(solids));
  let q = life_uv(xz) * vec2f(size) - 0.5;
  let i = vec2i(floor(q));
  let f = q - floor(q);
  let m = size - 1;
  let h = vec4f(textureLoad(solids, clamp(i, vec2i(0), m), 0).x, textureLoad(solids, clamp(i + vec2i(1, 0), vec2i(0), m), 0).x,
    textureLoad(solids, clamp(i + vec2i(0, 1), vec2i(0), m), 0).x, textureLoad(solids, clamp(i + vec2i(1, 1), vec2i(0), m), 0).x);
  let real = h > vec4f(-100.0);
  if (!any(real)) { return -1000.0; }
  let lowest = min(min(select(1e4, h.x, real.x), select(1e4, h.y, real.y)), min(select(1e4, h.z, real.z), select(1e4, h.w, real.w)));
  let g = select(vec4f(lowest - 0.1), h, real);
  return mix(mix(g.x, g.y, f.x), mix(g.z, g.w, f.x), f.y);
}

/**
 * Sideways turn of a strand at row `r`, as the tangent of the angle: wrack forks at rows `forks.x` and `forks.y` by
 * the angles in `angles`; the lobes of sea lettuce fan out from the holdfast.
 */
fn algae_turn(strand: u32, r: u32, forks: vec2u, angles: vec2f, ulva: bool) -> f32 {
  if (ulva) { return select(select(0.0, 0.75, strand == 1u), -0.75, strand == 2u); }
  let one = select(0.0, 0.5 * angles.x, r >= forks.x);
  let two = select(0.0, 0.5 * angles.y, r >= forks.y);
  if (strand == 0u) { return -one - two; }
  if (strand == 1u) { return one; }
  return -one + two;
}

/**
 * `lean`: the current from the field, `level`: the water beside the stone, `margin`: how far below it a frond stays.
 * The strand is followed from the holdfast row by row: a piece under water floats up and streams with the current,
 * near the surface it lies flat under it; out of the water it falls down along the stone, lies on its top where there
 * is one and on the sand at its foot. So a frond half in the water rises to the surface and the rest of it lies limp.
 */
fn algae_point(vid: u32, a: vec4f, b: vec4f, c: vec4f, lean: vec2f, level: f32, margin: f32, heights: texture_2d<f32>, solids: texture_2d<f32>,
    time: f32, seg: u32) -> algae_Vertex {
  let per = (seg + 1u) * 3u;
  let strand = min(vid / per, ALGAE_STRANDS - 1u);
  let rest = vid % per;
  let row = rest / 3u;
  let col = rest % 3u;
  let t = f32(row) / f32(seg);
  let side = f32(col) - 1.0;
  let seed = u32(a.w);
  let id = ((seed & 0xfffu) << 2u) | strand;
  let hs = algae_strand(id);
  let n = b.xyz;
  let len = b.w;
  let ulva = c.w > 0.5;
  let start = a.xyz + n * 0.006;

  // Wrack: the stalk forks at row f1, its first arm again at f2; a branch lies inside its parent before its fork.
  // Sea lettuce: the second and third lobe are shorter, and the third is often missing.
  let f1 = max(u32(round(f32(seg) * (0.26 + 0.14 * life_unit(seed + 21u)))), 1u);
  let f2 = clamp(u32(round(f32(seg) * (0.54 + 0.16 * life_unit(seed + 22u)))), f1 + 1u, seg - 1u);
  let angles = vec2f(0.45 + 0.35 * life_unit(seed + 23u), 0.4 + 0.35 * life_unit(seed + 24u));
  var own = 0u;
  var grow = 0.8 + 0.3 * life_unit(hs + 1u);
  var present = 1.0;
  if (ulva) {
    grow = select(1.0, 0.6 + 0.35 * life_unit(hs + 1u), strand > 0u);
    present = select(1.0, 0.0, strand == 2u && life_unit(hs + 2u) < 0.35);
  } else {
    own = select(select(0u, f1, strand == 1u), f2, strand == 2u);
    grow = select(grow, 1.0, strand == 0u);
  }

  let piece = len / f32(seg);
  let flatDry = normalize(cross(n, c.xyz) + vec3f(1e-5, 0.0, 0.0));
  // In the water: buoyant, streaming with the current, fluttering more in a fast flow.
  let wob = life_flutter(time, 6.2831853 * (0.5 + 0.4 * life_unit(seed + 1u)), 6.2831853 * life_unit(seed + 2u));
  let shake = 0.14 + 0.4 * length(lean);
  let drift = vec3f(lean.x * 1.9 + n.x * 0.35 + c.x * 0.1 + wob.x * shake, 0.0, lean.y * 1.9 + n.z * 0.35 + c.z * 0.1 + wob.y * shake);
  let buoyancy = select(1.4, 0.6, ulva);
  // Out of it: limp, down along the stone, more and more steeply, in loose curls.
  let droop = select(0.7, 0.35, ulva);
  let freq = 0.5 + 0.6 * life_unit(hs + 3u);
  let phase = life_unit(hs + 4u);
  let curlDry = select(0.4, 0.25, ulva);
  // Fronds that grow on the top of a stone lie on it; the map of solids is coarser than the drawn stone, so they keep
  // the offset found at the holdfast. Fronds on a side face hang from it.
  let top0 = algae_top(solids, start.xz);
  let onTop = abs(start.y - top0) < 0.06;
  let lift = clamp(start.y - top0, -0.03, 0.03) + 0.002;

  var p = start;
  var tangent = c.xyz;
  var across = flatDry;
  var under = 0.0;
  for (var r = 0u; r <= row; r++) {
    let u = (f32(min(r, seg - 1u)) + 0.5) / f32(seg);
    let depth = level - p.y;
    under = smoothstep(-0.01, 0.025, depth);
    let rise = buoyancy * smoothstep(0.005, 0.05, depth - margin);
    let wet = normalize(mix(n, normalize(drift + vec3f(0.0, rise + 1e-3, 0.0)), smoothstep(0.0, 0.3, u)));
    let dry = normalize(c.xyz * (1.0 - droop * u) + vec3f(0.0, -droop * u, 0.0));
    var dir = normalize(mix(dry, wet, under) + vec3f(0.0, -1e-4, 0.0));
    // Flat on the stone when dry, flat side to the flow when afloat.
    let w = cross(dir, vec3f(0.0, 1.0, 0.0));
    let flatWet = select(flatDry, w / max(length(w), 1e-5), length(w) > 1e-3);
    across = mix(flatDry, flatWet * sign(dot(flatWet, flatDry) + 1e-4), under);
    across = normalize(across - dir * dot(across, dir) + vec3f(1e-5, 0.0, 0.0));
    // Forks and curls turn the strap within its own plane.
    let curl = mix(curlDry, 0.2, under) * sin(6.2831853 * (u * freq + phase));
    dir = normalize(dir + across * (algae_turn(strand, r, vec2u(f1, f2), angles, ulva) + curl));
    tangent = dir;
    if (r == row) { break; }

    let stride = piece * select(1.0, grow, r >= own) * select(1.0, mix(0.5, 1.0, under), ulva);
    var q = p + dir * stride;
    // On the stone where it is under the piece, on the sand, and afloat no higher than the margin below the surface;
    // then back to the length of the piece.
    if (onTop) {
      let top = algae_top(solids, q.xz);
      if (q.y < top + lift && q.y > top - 0.06) { q.y = top + lift; }
    }
    q.y = max(q.y, life_bed(heights, q.xz) + 0.004);
    if (under > 0.5) { q.y = min(q.y, max(level - margin, p.y)); }
    let d = q - p;
    let dl = length(d);
    if (dl > 1e-6) { q = p + d * (stride / dl); }
    p = q;
  }

  // Wrack: a strap with a raised midrib that narrows to a stalk at the holdfast, swells into a receptacle at the tip of
  // some strands and ends round; a branch begins at its fork. Sea lettuce: a sheet that widens fast and ruffles its rim.
  let h = life_unit(seed + 3u);
  var width: f32;
  var bulge: f32;
  if (ulva) {
    width = (ALGAE_ULVA_WIDTH * (0.65 + 0.55 * h) * sqrt(smoothstep(0.0, 0.35, t)) * (1.0 - 0.55 * smoothstep(0.65, 1.0, t)) + 0.002) * present;
    bulge = abs(side) * width * 0.4 * sin(t * 23.0 + side * 2.1 + 6.2831853 * life_unit(hs + 5u));
  } else {
    let mine = select(1.0, smoothstep(f32(own), f32(own) + 0.9, f32(row)), own > 0u);
    let swell = select(0.0, 1.0, life_unit(hs + 6u) < 0.5) * smoothstep(0.8, 0.9, t) * (1.0 - smoothstep(0.95, 1.0, t));
    width = ALGAE_FUCUS_WIDTH * (0.8 + 0.4 * h) * mix(0.3, 1.0, smoothstep(0.0, 0.14, t)) * (1.0 - 0.5 * smoothstep(0.9, 1.0, t)) * (1.0 + 0.35 * swell) * mine;
    bulge = (1.0 - abs(side)) * width * 0.06;
  }
  let normal = normalize(cross(across, tangent));
  // Wrack is a little convex across, sea lettuce ruffled: highlights run in lines instead of lighting whole straps.
  var tilt = 0.25 * side;
  if (ulva) { tilt = -0.8 * sign(side) * sin(t * 23.0 + side * 2.1 + 6.2831853 * life_unit(hs + 5u)); }
  var o: algae_Vertex;
  o.p = p + across * (0.5 * side * width) + normal * bulge;
  o.normal = normalize(normal + across * tilt);
  o.across = across;
  o.t = t;
  o.side = side;
  o.width = width;
  o.id = id;
  return o;
}

/** Colour and skin: olive brown or light green, dark and glossy while a film of water runs off. */
fn algae_leaf(t: f32, side: f32, hs: u32, ulva: bool, wet: f32) -> life_Leaf {
  var o: life_Leaf;
  let tone = life_unit(hs);
  if (ulva) {
    // Paler and thinner towards the rim, where more light comes through.
    let rim = smoothstep(0.4, 1.0, abs(side));
    o.albedo = mix(vec3f(0.046, 0.076, 0.03), vec3f(0.058, 0.09, 0.036), tone) * mix(1.0, 1.2, rim);
    o.transmit = o.albedo * mix(vec3f(1.1, 1.4, 0.9), vec3f(1.4, 1.7, 1.1), rim);
    o.roughness = mix(0.6, 0.3, wet);
  } else {
    // Olive brown, darker and older near the stalk; swollen tips (receptacles) are yellowish.
    o.albedo = mix(vec3f(0.03, 0.022, 0.007), vec3f(0.042, 0.031, 0.01), tone) * mix(0.8, 1.1, t);
    let tip = select(0.0, 1.0, life_unit(hs + 6u) < 0.5) * smoothstep(0.8, 0.9, t);
    o.albedo = mix(o.albedo, vec3f(0.06, 0.05, 0.018), tip);
    // The midrib is a little darker.
    o.albedo *= 1.0 - 0.22 * (1.0 - smoothstep(0.06, 0.22, abs(side)));
    o.transmit = o.albedo * vec3f(0.6, 0.5, 0.22);
    // Smooth under its film of water, so the sun glints in spots on the wrinkles instead of lighting whole straps.
    o.roughness = mix(0.65, 0.25, wet);
  }
  // A film of water darkens the colour.
  o.albedo *= 1.0 - 0.2 * wet;
  // A film of water reflects like water.
  o.f0 = mix(0.025, 0.02, wet);
  return o;
}

// ------------------------------------------------------------------------------------- material entry points

/** True if a frond of length `len` at `a` can be in the picture: in the view frustum, and near enough to be seen. */
fn algae_seen(a: vec3f, len: f32) -> bool {
  if (distance(frame_eye().xyz, a) > ALGAE_REACH) { return false; }
  let m = frame_viewProj();
  let w = vec4f(m[0].w, m[1].w, m[2].w, m[3].w);
  for (var k = 0u; k < 4u; k++) {
    let i = k / 2u;
    let plane = w + select(1.0, -1.0, (k & 1u) == 1u) * vec4f(m[0][i], m[1][i], m[2][i], m[3][i]);
    if (dot(plane.xyz, a) + plane.w < -(len + 0.05) * length(plane.xyz)) { return false; }
  }
  return true;
}

fn algae_main(vid: u32, a: vec4<f32>, b: vec4<f32>, c: vec4<f32>, sway: texture_2d<f32>, felt: texture_2d<f32>, surf: texture_2d<f32>, foam: texture_2d<f32>,
    heights: texture_2d<f32>, solids: texture_2d<f32>, smp: sampler, clock: vec4<f32>, seg: u32) -> LifeOut {
  var o: LifeOut;
  // Fronds out of the picture fold into a point before the walk along their strands: nothing is drawn of them.
  if (!algae_seen(a.xyz, b.w)) {
    o.c0 = vec4f(a.xyz, 0.0);
    o.c1 = vec4f(a.xyz, 0.0);
    o.c2 = vec4f(0.0, 1.0, 0.0, 1.0);
    return o;
  }
  // The water beside the stone, where the frond is: current and level there.
  let uv = life_uv(a.xz + b.xz * 0.2);
  let f = textureSampleLevel(sway, smp, uv, 0.0);
  let g = textureSampleLevel(felt, smp, uv, 0.0);
  let s = textureSampleLevel(surf, smp, uv, 0.0).xy;
  // Fronds rise with the level they feel, a little late, but fall at once with the water, and keep a margin below the
  // surface, clear of the wind waves drawn on it.
  let now = min(s.x, g.z);
  let was = min(s.x, g.w);
  let margin = life_margin(clock.z, now - a.y);
  // Buried with its holdfast when the sand comes up.
  var bb = b;
  bb.w *= 1.0 - smoothstep(a.y - 0.01, a.y + 0.03, life_bed(heights, a.xz));
  // Wet as long as the stone around the holdfast is: up to where the water reached lately.
  let line = textureSampleLevel(foam, smp, life_uv(a.xz + b.xz * 0.12), 0.0).w;
  let wet = smoothstep(-0.03, 0.05, line - a.y);
  let v = algae_point(vid, a, bb, c, f.xy, now, margin, heights, solids, clock.x, seg);
  let before = algae_point(vid, a, bb, c, f.zw, was, margin, heights, solids, clock.y, seg).p;
  o.c0 = vec4f(v.p, v.t);
  o.c1 = vec4f(before, v.side);
  o.c2 = vec4f(v.normal, mix(0.55, 1.0, v.t));
  o.c3 = vec4f(f32(v.id), c.w, bb.w, wet);
  o.c4 = vec4f(v.across, v.width);
  return o;
}

fn algae_fragment(v0: vec4<f32>, v1: vec4<f32>, v2: vec4<f32>, v3: vec4<f32>, v4: vec4<f32>, heights: texture_2d<f32>, surf: texture_2d<f32>, foam: texture_2d<f32>,
    caustics: texture_2d<f32>, shadowMap: texture_depth_2d_array, occlusion: texture_2d<f32>, skyMap: texture_2d<f32>, smp: sampler) -> mat4x4<f32> {
  let p = v0.xyz;
  let footprint = max(length(dpdx(p)), length(dpdy(p)));
  let t = v0.w;
  let side = v1.w;
  let id = u32(v3.x + 0.5);
  let ulva = v3.y > 0.5;
  let len = v3.z;
  let width = v4.w;
  let hs = algae_strand(id);
  // Sea lettuce: a ragged rim and a few holes, where a pixel is small against the sheet; farther away it is whole.
  if (ulva && footprint < 0.2 * width) {
    let rag = 0.66 + 0.34 * gnoise(vec2f(t * len * 70.0, f32(id & 255u) * 1.7 + 0.6 * side));
    let hole = gnoise(vec2f(t * len * 60.0, side * width * 60.0) + vec2f(f32(id & 255u) * 0.37, 3.1));
    if (abs(side) > rag || hole > 0.55) { discard; }
  }
  var s = algae_leaf(t, side, hs, ulva, v3.w);
  var n = normalize(v2.xyz);
  n = select(-n, n, dot(n, frame_eye().xyz - p) >= 0.0);
  let across = normalize(v4.xyz);
  let along3 = normalize(cross(n, across));
  let along = t * len;
  // Wrinkles under the film of water break its highlight into glints, where a pixel is small enough to show them.
  let fine = 1.0 - smoothstep(0.002, 0.008, footprint);
  let seed = f32(id & 63u);
  let wrinkle = vec2f(gnoise(vec2f(along * 110.0, side * 1.7 + seed)), gnoise(vec2f(along * 110.0 + 31.0, side * 1.7 - seed)));
  n = normalize(n + (along3 * wrinkle.x + across * wrinkle.y) * 0.35 * fine);
  if (!ulva) {
    // Air bladders in pairs either side of the midrib, at uneven spacing and in uneven sizes, not on the stalk nor near
    // the tips: each cell of 4 cm along the strap holds a pair or not, somewhere in it.
    let cell = 0.04;
    let k = floor(along / cell);
    let h = life_hash(u32(k + 64.0) * 7919u + id * 131u);
    let present = step(life_unit(h), 0.55) * step(0.05, along) * step(along, 0.82 * len);
    let r = width * (0.2 + 0.12 * life_unit(h + 2u));
    let centre = (k + 0.3 + 0.4 * life_unit(h + 1u)) * cell + sign(side) * (life_unit(h + 3u) - 0.5) * 0.6 * r;
    let local = vec2f(along - centre, (abs(side) - 0.5) * 0.5 * width);
    let d = length(local) / max(r, 1e-4);
    let bump = present * (1.0 - smoothstep(0.7, 1.0, d)) * (1.0 - smoothstep(0.3, 1.0, footprint / max(r, 1e-4)));
    n = normalize(n + (along3 * local.x + across * local.y * sign(side)) / max(r, 1e-4) * bump * 0.8);
    s.albedo = mix(s.albedo, s.albedo * vec3f(1.2, 1.05, 0.75), bump);
  }
  s.normal = n;
  s.ao = v2.w;
  let c = life_light(heights, surf, foam, caustics, shadowMap, occlusion, skyMap, smp, s, p);
  return mat4x4f(vec4f(c, 0.0), vec4f(p - v1.xyz, 1.0), vec4f(0.0), vec4f(0.0));
}
