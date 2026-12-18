// Beach grass (Ammophila arenaria, marram) in tussocks on the dunes: rolled grey-green leaves that arch outwards
// and bend in the wind, many of them straw at the tips or dead. Instance a: centre xyz on the sand, seed. b: radius,
// height factor, morph towards the far level (0..1), spare. The vertex index picks leaf, row and edge:
// leaves * (seg + 1) * 2 vertices.

/** Longest leaves, metres: they grow 0.35 to 0.9 m long, tussocks stand up to 1.2 m high with the flower spikes. */
const MARRAM_LENGTH = 0.9;
/** Rolled leaves are 1.5 to 6 mm across. */
const MARRAM_WIDTH = 0.0055;

struct marram_Vertex {
  p: vec3f,
  normal: vec3f,
  across: vec3f,
  t: f32,
  side: f32,
  len: f32,
  width: f32,
  /** 0 green, 1 dead and straw coloured, 2 flower spike. */
  kind: f32,
  ao: f32,
}

/**
 * One vertex of a tussock. `lean`: bend from the field, `time` drives the quiver, `view`: eye and angle of one pixel;
 * in the shadow map (negative w) the texel in metres. `leaves` and `seg`: of this mesh, `counts`: leaves of the near
 * and the far level.
 */
fn marram_point(vid: u32, a: vec4f, b: vec4f, lean: vec2f, time: f32, view: vec4f, leaves: u32, seg: u32, counts: vec2f) -> marram_Vertex {
  let row = (seg + 1u) * 2u;
  let k = vid / row;
  let j = vid % row;
  let t = f32(j / 2u) / f32(seg);
  let side = f32(j % 2u) * 2.0 - 1.0;
  let seed = u32(a.w);
  let ks = life_hash(seed * 31u + k * 0x9e3779b9u);

  // Over the tussock by a low-discrepancy sequence (R2): any first few leaves cover it evenly, out to the rim, which
  // the far level relies on. More of them stand near the middle, a dense core.
  let angle = 6.2831853 * fract(f32(k) * 0.7548776662 + life_unit(seed)) + (life_unit(ks) - 0.5) * 0.3;
  let away = vec2f(cos(angle), sin(angle));
  let rim = pow(fract(f32(k) * 0.5698402910 + 0.5), 0.7) * (0.55 + 0.45 * life_unit(ks + 1u));
  let base = a.xyz + vec3f(away.x * b.x * rim, -0.04, away.y * b.x * rim);
  // About every fifth tussock carries a flower spike: stiff, a little bent, with a pale ear. Leaf 0, so both levels
  // have it.
  let spike = select(0.0, 1.0, k == 0u && life_unit(seed + 3u) < 0.22);
  let dead = select(0.0, 1.0, life_unit(ks + 2u) < 0.22) * (1.0 - spike);
  let len = MARRAM_LENGTH * b.y * mix((0.5 + 0.5 * life_unit(ks + 4u)) * (1.0 - 0.3 * rim), 1.0 + 0.12 * life_unit(seed + 9u), spike);
  // Leaves arch outwards, more so at the rim of the tussock; dead ones flop over.
  let arch = mix(0.12 + 0.55 * rim + 0.25 * life_unit(ks + 5u) + 0.8 * dead, 0.12 + 0.2 * life_unit(ks + 5u), spike);

  // Wind: the rolled leaves are stiff. The tussock leans as a whole with the field, which carries the gusts, each leaf
  // by its own give and the spike less. Only the outer part of a leaf quivers, a little faster than the leaf bends and
  // by a few millimetres, all leaves of a tussock nearly in step: the same eddy reaches them. The quiver grows with the
  // lean in a breeze and levels off in strong wind, where the leaves stream. Dry straw quivers a little more and a
  // little faster. Without wind nothing moves.
  let l = length(lean);
  let give = mix(1.0 + 0.45 * life_unit(ks + 6u), 0.65, spike);
  var pt = life_ribbon(base, away * arch + lean * give, vec2f(-away.y, away.x), len, t);
  let beat = 6.2831853 * (1.5 + 0.7 * life_unit(seed + 21u)) * (1.0 + 0.1 * dead);
  let q = life_quiver(time, beat, 6.2831853 * life_unit(seed + 22u) + 0.9 * (life_unit(ks + 7u) - 0.5));
  let outer = smoothstep(0.45, 1.0, t);
  let wind = lean / max(l, 1e-5);
  // Across the leaf only, so that it does not stretch: a leaf that lies along the wind quivers sideways.
  var shake = vec3f(-wind.y, 0.0, wind.x) * q.x + vec3f(wind.x, 0.0, wind.y) * q.y;
  shake -= pt.tangent * dot(shake, pt.tangent);
  // Like the lean in a light breeze, levelling off towards 0.35: 0.16 at 3.2 m/s (lean 0.18), 0.3 at 9 m/s (0.56).
  let gusty = l * inverseSqrt(1.0 + l * l / 0.1225);
  pt.p += shake * (len * gusty * mix(0.07, 0.09, dead) * (1.0 - spike) * outer * outer);

  // The first leaves widen into the far level while the others narrow away: no popping between levels.
  let many = 1.0 + (counts.x / counts.y - 1.0) * 0.7;
  var share = many;
  if (leaves > u32(counts.y)) { share = select(1.0 - b.z, 1.0 + (many - 1.0) * b.z, f32(k) < counts.y); }
  share = mix(share, 1.0, spike);
  var width = MARRAM_WIDTH * share * mix(1.0, 1.4, spike);
  if (view.w > 0.0) {
    // At least half a pixel on screen, but leaves that narrow into the far level take their least width with them.
    width = life_screen_width(width, 0.5 * view.w * distance(view.xyz, pt.p), min(share, 1.0));
  } else {
    width = life_shadow_width(width, -view.w, life_unit(ks + 13u));
  }
  // The ear of a spike is a spindle, 15 to 20 cm long; leaves taper to a fine point.
  let ear = spike * smoothstep(0.74, 0.8, t) * (1.0 - 0.7 * smoothstep(0.9, 1.0, t));
  width *= mix(1.0 - 0.8 * smoothstep(0.4, 1.0, t), 3.0, ear);

  var o: marram_Vertex;
  o.p = pt.p + pt.across * (0.5 * side * width);
  o.normal = normalize(cross(pt.across, pt.tangent));
  o.across = pt.across;
  o.t = t;
  o.side = side;
  o.len = len;
  o.width = width;
  o.kind = dead + 2.0 * spike;
  o.ao = mix(0.3, 1.0, smoothstep(0.0, 0.55, t)) * mix(0.7, 1.0, rim);
  return o;
}

/** Position only, for the shadow pass: leaves at least `texel` metres wide, so thin ones do not flicker. */
fn marram_position(vid: u32, a: vec4f, b: vec4f, lean: vec2f, time: f32, leaves: u32, seg: u32, counts: vec2f, texel: f32) -> vec3f {
  return marram_point(vid, a, b, lean, time, vec4f(0.0, 0.0, 0.0, -texel), leaves, seg, counts).p;
}

/** Colour of a leaf: grey-green with a waxy bloom, straw at dry tips and on dead leaves, a pale ear on spikes. */
fn marram_leaf(t: f32, side: f32, seed: f32, kind: f32) -> life_Leaf {
  let s = life_hash(u32(seed + 0.5));
  let green = mix(vec3f(0.12, 0.145, 0.105), vec3f(0.16, 0.18, 0.14), life_unit(s));
  let straw = mix(vec3f(0.29, 0.25, 0.16), vec3f(0.37, 0.32, 0.21), life_unit(s + 1u));
  let dryTip = smoothstep(0.7, 1.0, t) * (0.3 + 0.7 * life_unit(s + 2u));
  var albedo = mix(green, straw, max(dryTip, select(0.0, 1.0, kind > 0.5)));
  // The ear of a spike is paler still.
  albedo = mix(albedo, vec3f(0.42, 0.37, 0.26), select(0.0, smoothstep(0.74, 0.8, t), kind > 1.5));
  // Pale, sandy at the foot where the leaves come out of the sand.
  albedo = mix(albedo, vec3f(0.36, 0.30, 0.21), 1.0 - smoothstep(0.0, 0.06, t));
  var o: life_Leaf;
  o.albedo = albedo;
  o.transmit = albedo * select(vec3f(0.42, 0.55, 0.32), vec3f(0.45, 0.4, 0.28), kind > 0.5);
  o.roughness = select(0.45, 0.6, kind > 0.5);
  o.f0 = 0.04;
  return o;
}

// ------------------------------------------------------------------------------------- material entry points

fn marram_main(vid: u32, a: vec4<f32>, b: vec4<f32>, sway: texture_2d<f32>, smp: sampler, clock: vec4<f32>, leaves: u32, seg: u32, counts: vec2<f32>) -> LifeOut {
  let view = vec4f(frame_eye().xyz, 2.0 * frame_view().z / frame_view().y);
  let f = textureSampleLevel(sway, smp, life_uv(a.xz), 0.0);
  let now = marram_point(vid, a, b, f.xy, clock.x, view, leaves, seg, counts);
  let was = marram_point(vid, a, b, f.zw, clock.y, view, leaves, seg, counts);
  var o: LifeOut;
  o.c0 = vec4f(now.p, now.t);
  o.c1 = vec4f(was.p, now.side);
  o.c2 = vec4f(now.normal, now.ao);
  o.c3 = vec4f(f32(u32(a.w) & 0xffffu), now.kind, now.len, now.width);
  o.c4 = vec4f(now.across, 0.0);
  return o;
}

fn marram_fragment(v0: vec4<f32>, v1: vec4<f32>, v2: vec4<f32>, v3: vec4<f32>, v4: vec4<f32>, heights: texture_2d<f32>, surf: texture_2d<f32>, foam: texture_2d<f32>,
    caustics: texture_2d<f32>, shadowMap: texture_depth_2d_array, occlusion: texture_2d<f32>, skyMap: texture_2d<f32>, smp: sampler) -> mat4x4<f32> {
  let p = v0.xyz;
  var s = marram_leaf(v0.w, v1.w, v3.x, v3.y);
  // A rolled leaf is round: the normal turns away towards its edges.
  var n = normalize(v2.xyz);
  n = select(-n, n, dot(n, frame_eye().xyz - p) >= 0.0);
  let edge = clamp(v1.w, -1.0, 1.0) * 0.8;
  s.normal = normalize(n * sqrt(1.0 - edge * edge) + normalize(v4.xyz) * edge);
  s.ao = v2.w;
  let c = life_light(heights, surf, foam, caustics, shadowMap, occlusion, skyMap, smp, s, p);
  return mat4x4f(vec4f(c, 0.0), vec4f(p - v1.xyz, 1.0), vec4f(0.0), vec4f(0.0));
}
