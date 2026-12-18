// Seagrass (Zostera marina, eelgrass): shoots of ribbon leaves on the sandy bed, bent by the simulated current.
// Instance a: base xyz on the sand, seed (an integer). b: width factor, height factor, morph towards the single
// strip of the far level (0..1), spare. The vertex index picks leaf, row and edge: leaves * (seg + 1) * 2 vertices.

/** Longest leaf of a typical shoot, metres; shallow eelgrass grows 0.3 to 1 m long. */
const SEAGRASS_LENGTH = 0.46;
/** Leaf width, metres: 2 to 12 mm, the broad form of exposed sandy shores. */
const SEAGRASS_WIDTH = 0.009;
/** Tip angle per unit of the field's lean: a fast current lays the leaves almost flat. */
const SEAGRASS_GIVE = 2.0;

struct seagrass_Vertex {
  p: vec3f,
  normal: vec3f,
  t: f32,
  side: f32,
  len: f32,
  width: f32,
  age: f32,
  ao: f32,
}

/**
 * One vertex of a shoot. `lean`: bend of the canopy from the field, `time` drives the flutter, `level`: water surface
 * above the shoot, `waves`: significant height of the wind waves drawn on it, `heights`: the sand. `view`: eye and
 * angle of one pixel; in the shadow map (negative w) the texel in metres. `leaves` and `seg`: of this mesh, `shoot`:
 * leaves of the near level, which the single strip of the far level stands for.
 */
fn seagrass_point(vid: u32, a: vec4f, b: vec4f, lean: vec2f, time: f32, level: f32, waves: f32, heights: texture_2d<f32>, view: vec4f, leaves: u32, seg: u32, shoot: f32) -> seagrass_Vertex {
  let row = (seg + 1u) * 2u;
  let k = vid / row;
  let j = vid % row;
  let t = f32(j / 2u) / f32(seg);
  let side = f32(j % 2u) * 2.0 - 1.0;
  let seed = u32(a.w);
  let ks = life_hash(seed * 7u + k * 0x9e3779b9u);

  // The leaves of a shoot grow in one plane from a common sheath, fan out to both sides in it and arch over where
  // the water does not hold them up, the long ones more.
  let turn = life_unit(seed) * 6.2831853;
  let plane = vec2f(cos(turn), sin(turn));
  let rank = select(0.58 + 0.32 * life_unit(ks), 1.0, k == 0u);
  let len = SEAGRASS_LENGTH * (0.72 + 0.56 * life_unit(seed + 7u)) * rank * b.y;
  let hand = select(-1.0, 1.0, ((k + seed) & 1u) == 0u) * select(1.0, 0.45, k == 0u);
  let splay = plane * (hand * (0.25 + 0.55 * life_unit(ks + 3u)) * (0.5 + 0.7 * rank)) + vec2f(-plane.y, plane.x) * ((life_unit(ks + 4u) - 0.5) * 0.5);

  // Drag lays the leaves over with the canopy; each one also flutters on its own, more in a fast flow.
  let l = length(lean);
  let give = SEAGRASS_GIVE * (0.85 + 0.3 * life_unit(ks + 6u));
  let wob = life_flutter(time, 6.2831853 * (0.45 + 0.35 * life_unit(ks + 8u)), 6.2831853 * life_unit(ks + 9u));
  let across = select(vec2f(-plane.y, plane.x), vec2f(-lean.y, lean.x) / max(l, 1e-5), l > 1e-3);
  let flutter = across * wob.x * (0.05 + 0.32 * l) + lean * (0.22 * wob.y);
  let bend = splay + lean * give + flutter;
  let pt = life_ribbon(a.xyz, bend, plane, len, t);

  // Leaf 0 widens into the strip of the far level while the others narrow away: no popping between levels.
  let many = 1.0 + (shoot - 1.0) * 0.7;
  var share = many;
  if (leaves > 1u) { share = select(1.0 - b.z, 1.0 + (many - 1.0) * b.z, k == 0u); }
  var width = SEAGRASS_WIDTH * b.x * share;
  if (view.w > 0.0) {
    // Never thinner than about half a pixel, so distant meadows do not shimmer; shoots that are shrinking away and
    // leaves that narrow into the far level take their least width down with them.
    width = life_screen_width(width, 0.55 * view.w * distance(view.xyz, pt.p), min(share, 1.0) * min(b.x, 1.0));
  } else {
    width = life_shadow_width(width, -view.w, life_unit(ks + 13u));
  }
  width *= (0.78 + 0.22 * smoothstep(0.0, 0.1, t)) * (1.0 - 0.55 * smoothstep(0.86, 1.0, t));

  var o: seagrass_Vertex;
  o.p = pt.p + pt.across * (0.5 * side * width);
  // Leaves bent over to the bed lie on the sand where they are, those that reach the surface lie just below it,
  // clear of the wind waves.
  let ground = life_bed(heights, o.p.xz);
  let top = level - life_margin(waves, level - a.y);
  o.p.y = clamp(o.p.y, ground + 0.008, max(top, ground + 0.02));
  o.normal = normalize(cross(pt.across, pt.tangent));
  o.t = t;
  o.side = side;
  o.len = len;
  o.width = width;
  o.age = clamp(0.55 * life_unit(ks + 11u) + select(0.0, 0.45, k >= 2u), 0.0, 1.0);
  // Inside the canopy the light is dimmer, the more leaves stand around.
  o.ao = mix(0.32, 1.0, smoothstep(0.0, 0.85, t));
  return o;
}

/** Colour of a leaf: young green at the sheath, older and browner towards the tip, with specks of epiphytes. */
fn seagrass_leaf(t: f32, side: f32, seed: f32, age: f32, len: f32, width: f32, pixel: f32) -> life_Leaf {
  let s = life_hash(u32(seed + 0.5));
  let tone = life_unit(s);
  let young = mix(vec3f(0.026, 0.05, 0.018), vec3f(0.036, 0.064, 0.022), tone);
  let old = mix(vec3f(0.042, 0.046, 0.02), vec3f(0.052, 0.046, 0.022), life_unit(s + 1u));
  var albedo = mix(young, old, clamp(age * (0.35 + 0.8 * t), 0.0, 1.0));
  // Pale where the sheath held the leaf, dead brown at the tips of old leaves.
  albedo = mix(albedo, vec3f(0.11, 0.12, 0.06), (1.0 - smoothstep(0.0, 0.07, t)) * 0.7);
  albedo = mix(albedo, vec3f(0.085, 0.055, 0.025), smoothstep(0.86, 1.0, t) * age);

  // Epiphytes: chalky crusts and brown tufts, more on old leaves and towards the tip. Spots of 2 to 4 mm on a grid
  // along the leaf; once a pixel covers several of them only their mean tint remains.
  let along = t * len;
  let cell = vec2f(floor(along / 0.006), floor((side * 0.5 + 0.5) * 1.6));
  let h = life_hash(u32(cell.x + 4096.0) * 131u + u32(cell.y) * 7u + s);
  let cover = clamp(age * age * (0.15 + 0.85 * t) * 0.55, 0.0, 0.5);
  let centre = fract(along / 0.006) - 0.5;
  let spot = step(life_unit(h), cover) * smoothstep(0.42, 0.25, abs(centre));
  let resolved = 1.0 - smoothstep(0.3, 1.2, pixel / 0.006);
  let speck = select(vec3f(0.17, 0.15, 0.12), vec3f(0.09, 0.07, 0.035), life_unit(h + 9u) < 0.45);
  albedo = mix(albedo, speck, mix(cover * 0.45, spot * 0.85, resolved));

  var o: life_Leaf;
  o.albedo = albedo;
  o.transmit = albedo * vec3f(0.55, 0.9, 0.45);
  o.roughness = 0.42;
  o.f0 = 0.03;
  return o;
}

// ------------------------------------------------------------------------------------- material entry points
// LifeOut is declared by Life.ts: c0 (position, t), c1 (position one frame ago, side), c2 (normal, ao),
// c3 (seed, kind data, length, width), c4 (across, spare). clock: time now, time one frame ago, significant height of
// the wind waves.

fn seagrass_main(vid: u32, a: vec4<f32>, b: vec4<f32>, sway: texture_2d<f32>, surf: texture_2d<f32>, heights: texture_2d<f32>, smp: sampler, clock: vec4<f32>, leaves: u32, seg: u32, shoot: f32) -> LifeOut {
  let view = vec4f(frame_eye().xyz, 2.0 * frame_view().z / frame_view().y);
  let uv = life_uv(a.xz);
  let f = textureSampleLevel(sway, smp, uv, 0.0);
  let level = textureSampleLevel(surf, smp, uv, 0.0).x;
  let now = seagrass_point(vid, a, b, f.xy, clock.x, level, clock.z, heights, view, leaves, seg, shoot);
  let was = seagrass_point(vid, a, b, f.zw, clock.y, level, clock.z, heights, view, leaves, seg, shoot);
  var o: LifeOut;
  o.c0 = vec4f(now.p, now.t);
  o.c1 = vec4f(was.p, now.side);
  o.c2 = vec4f(now.normal, now.ao);
  o.c3 = vec4f(f32(u32(a.w) & 0xffffu), now.age, now.len, now.width);
  o.c4 = vec4f(0.0);
  return o;
}

fn seagrass_fragment(v0: vec4<f32>, v1: vec4<f32>, v2: vec4<f32>, v3: vec4<f32>, v4: vec4<f32>, heights: texture_2d<f32>, surf: texture_2d<f32>, foam: texture_2d<f32>,
    caustics: texture_2d<f32>, shadowMap: texture_depth_2d_array, occlusion: texture_2d<f32>, skyMap: texture_2d<f32>, smp: sampler) -> mat4x4<f32> {
  let p = v0.xyz;
  let footprint = max(length(dpdx(p)), length(dpdy(p)));
  var s = seagrass_leaf(v0.w, v1.w, v3.x, v3.y, v3.z, v3.w, footprint);
  let n = normalize(v2.xyz);
  s.normal = select(-n, n, dot(n, frame_eye().xyz - p) >= 0.0);
  s.ao = v2.w;
  let c = life_light(heights, surf, foam, caustics, shadowMap, occlusion, skyMap, smp, s, p);
  return mat4x4f(vec4f(c, 0.0), vec4f(p - v1.xyz, 1.0), vec4f(0.0), vec4f(0.0));
}
