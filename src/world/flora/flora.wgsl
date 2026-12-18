// Plants of a scene, instanced (Flora.ts): trees, shrubs, creepers and ferns grown with TreeGen Studio and
// scanned by Poly Haven, built by tools/assets/flora.mjs. Requires the libraries of every surface material
// (Surfaces.base: frame, common, noise, shadow and sky), plant.wgsl and impostor.wgsl.
//
// FLORA_VERTEX: six words a vertex, read from a storage buffer by the vertex index:
//   0  x, y of the position, snorm16 over the plant's bounds (species s0 = centre, s1 = half size)
//   1  z, then the sway weight 0..1 of the whole plant (height share) as snorm16
//   2  normal, snorm8 x 3
//   3  uv, float16 x 2
//   4  tint rgb, unorm8, halved (TreeGen's vertex colours reach about 1.9)
//   5  leaf wind, unorm8: weight base to tip, phase, flexibility, span in metres (TreeGen's _WIND)
// Species, four vec4 each: centre xyz + height, half size xyz + map layer, crown centre xyz + radius,
// roughness, transmittance, sway of the crown, radius of the impostor views round the centre (impostor.wgsl).
// Instance: a = foot xyz + scale, b = rotation quaternion, c = species, seed, dither band from..to (LOD fade).

/**
 * The sun's shadow, one bilinear comparison (as life_shadow): leaves need no soft edges. Beyond the cascades
 * `beyond` stands in for it, faded in over the outer part of the far cascade.
 */
fn flora_shadow(map: texture_depth_2d_array, p: vec3f, towards: vec3f, beyond: f32) -> f32 {
  let size = f32(textureDimensions(map).x);
  var q = (frame_shadow0() * vec4f(p + towards * 0.02, 1.0)).xyz;
  if (all(abs(q.xy - 0.5) <= vec2f(0.48))) { return shadow_compare(map, q.xy, 0, size, q.z - 0.01 / 90.0); }
  q = (frame_shadow1() * vec4f(p + towards * 0.06, 1.0)).xyz;
  let edge = max(abs(q.x - 0.5), abs(q.y - 0.5));
  if (edge > 0.495 || q.z > 1.0 || q.z < 0.0) { return beyond; }
  return mix(shadow_compare(map, q.xy, 1, size, q.z - 0.04 / 90.0), beyond, smoothstep(0.38, 0.495, edge));
}

/**
 * How much sun reaches a point of a crown through the crown itself: the side towards the sun is lit, the far side
 * and the inside lie in the crown's own shade. The shadow map holds that near the eye; further off this is all
 * there is, so a far crown is not lit flat.
 */
fn flora_crown(p: vec3f, crown: vec4f, sun: vec3f) -> vec2f {
  let r = (p - crown.xyz) / max(crown.w, 0.1);
  let side = dot(r, sun);
  let depth = length(r);
  // x: sun, y: sky.
  return vec2f(mix(0.18, 1.0, smoothstep(-0.55, 0.45, side + 0.35 * (depth - 0.7))), mix(0.45, 1.0, smoothstep(0.2, 1.0, depth)));
}

struct flora_Look {
  albedo: vec3f,
  transmit: vec3f,
  normal: vec3f,
  roughness: f32,
  /** 0..1 light reaching in from the sky. */
  open: f32,
  /** 0..1 sun reaching through the crown. */
  crown: f32,
  /** 0..1 sun reaching past the neighbours, where the shadow map does not reach: low in a crown less. */
  beyond: f32,
  /** 0..1 light of a campfire reaching through the crown, as `crown` for the sun. */
  fire: f32,
}

/** The crown's own shade for the light of a campfire (frame_fire) at p: 1 where none burns. */
fn flora_fireShade(p: vec3f, crown: vec4f) -> f32 {
  if (frame_fireLight().r <= 0.0) { return 1.0; }
  // The far side and the inside of a crown see nothing of the flames below; its rim facing them does.
  return flora_crown(p, crown, normalize(frame_fire().xyz - crown.xyz)).x;
}

fn flora_light(shadowMap: texture_depth_2d_array, skyMap: texture_2d<f32>, smp: sampler, s: flora_Look, p: vec3f, leaf: bool) -> vec3f {
  let sun = frame_sun().xyz;
  let E = frame_sunLight().rgb;
  let V = normalize(frame_eye().xyz - p);
  let N = s.normal;
  let nl = dot(N, sun);
  let towards = select(-N, N, nl >= 0.0 || !leaf);
  let vis = flora_shadow(shadowMap, p, towards, s.beyond) * smoothstep(-0.03, 0.06, sun.y) * s.crown * frame_cloud(p);
  let direct = E * vis;
  var c = (s.albedo * max(nl, 0.0) + s.transmit * max(-nl, 0.0)) / FLORA_PI * direct;
  // Looking towards the sun through the leaves: they glow, light scattered on through the blade.
  let through = pow(max(dot(-V, sun), 0.0), 6.0) * select(0.0, 1.0, leaf);
  c += s.transmit * direct * through * 0.35;
  // Sky above, the ground below: sand in front of the wood, dark litter under it.
  let down = 0.5 - 0.5 * N.y;
  let floor_ = vec3f(0.2, 0.17, 0.11) * (E * max(sun.y, 0.0) * 0.35 + frame_ambient(vec3f(0.0, 1.0, 0.0)));
  let front = frame_ambient(N) * (1.0 - 0.55 * down) + floor_ * down;
  let back = frame_ambient(-N) * (0.45 + 0.55 * down) + floor_ * (1.0 - down);
  c += (s.albedo * front + s.transmit * select(vec3f(0.0), back, leaf)) / FLORA_PI * s.open;
  // A campfire nearby (world/camp): leaves let its glow through as they do the sun's, but only where the crown
  // itself does not stand between them and the flames (no shadow map for the fire). Through a leaf the light comes
  // out dimmer and greener than it went in: a strong glow there read as a crown lit green from within.
  let fire = fire_light(p, N);
  if (fire.r > 0.0) {
    let lit = fire_light(p, -N);
    let shade = s.fire * s.fire;
    c += (s.albedo * fire + 0.15 * s.transmit * select(vec3f(0.0), lit, leaf)) / FLORA_PI * mix(1.0, s.open, 0.5) * shade;
  }
  // A waxy skin catches the sun and the sky.
  let f0 = 0.04;
  let nv = max(dot(N, V), 0.04);
  let nls = max(nl, 0.0);
  if (nls > 0.0) {
    let H = normalize(V + sun);
    let a = max(s.roughness * s.roughness, 0.003);
    let k = 0.5 * a;
    let visibility = 0.25 / ((nls * (1.0 - k) + k) * (nv * (1.0 - k) + k));
    let fh = f0 + (1.0 - f0) * pow(1.0 - max(dot(V, H), 0.0), 5.0);
    c += direct * nls * ggx(max(dot(N, H), 0.0), a) * visibility * fh;
  }
  let R = reflect(-V, N);
  let grazing = pow(1.0 - nv, 5.0) * (1.0 - s.roughness) * (1.0 - s.roughness);
  let sky = sky_reflection(skyMap, smp, normalize(vec3f(R.x, max(R.y, 0.02), R.z)), s.roughness);
  c += mix(floor_ / FLORA_PI, sky, smoothstep(-0.25, 0.15, R.y)) * (f0 + (1.0 - f0) * grazing) * s.open;
  return sky_hazed(skyMap, smp, c, distance(frame_eye().xyz, p), V);
}

// ------------------------------------------------------------------------------------------------ entry points

fn flora_main(w0: vec2<u32>, w1: vec2<u32>, w2: vec2<u32>, s0: vec4<f32>, s1: vec4<f32>, s2: vec4<f32>, s3: vec4<f32>,
    a: vec4<f32>, b: vec4<f32>, c: vec4<f32>, wind: vec4<f32>, clock: vec4<f32>, leaf: f32) -> FloraOut {
  let now = flora_vertex(w0, w1, w2, s0, s1, s2, s3, a, b, c, wind, clock.x, leaf);
  let was = flora_wind(now.rest, a.xyz, now.crown, now.normal, unpack2x16snorm(w0.y).y * 0.5 + 0.5, unpack4x8unorm(w2.y), s0.w, a.w, s3.z, wind, clock.y, leaf, c.y);
  var o: FloraOut;
  o.c0 = vec4f(now.p, now.uv.x);
  o.c1 = vec4f(now.rest + was, now.uv.y);
  o.c2 = vec4f(now.normal, s1.w);
  o.c3 = vec4f(now.tint, s3.x);
  o.c4 = now.crown;
  o.c5 = vec4f(c.z, c.w, s3.y, 0.0);
  return o;
}

/** Leaves: the cut-out of the map, lit from both sides and through the blade. */
fn flora_leaf_fragment(v0: vec4<f32>, v1: vec4<f32>, v2: vec4<f32>, v3: vec4<f32>, v4: vec4<f32>, v5: vec4<f32>,
    maps: texture_2d_array<f32>, mapSmp: sampler, shadowMap: texture_depth_2d_array, skyMap: texture_2d<f32>, smp: sampler, pixel: vec4<f32>) -> mat4x4<f32> {
  let p = v0.xyz;
  let texel = textureSample(maps, mapSmp, vec2f(v0.w, v1.w), i32(v2.w + 0.5));
  let noise = interleaved_noise(pixel.xy, frame_grid().w);
  if (texel.a < 0.5 || noise < v5.x || noise >= v5.y) { discard; }
  var s: flora_Look;
  s.albedo = texel.rgb * v3.rgb;
  // Thin leaves let through a good part of the light, yellower than they reflect it.
  s.transmit = s.albedo * vec3f(0.9, 1.0, 0.55) * v5.z * 1.4;
  var n = normalize(v2.xyz);
  n = select(-n, n, dot(n, frame_eye().xyz - p) >= 0.0);
  s.normal = n;
  s.roughness = v3.w;
  let crown = flora_crown(p, v4, frame_sun().xyz);
  s.crown = crown.x;
  s.beyond = mix(0.45, 1.0, smoothstep(-0.8, 0.6, (p.y - v4.y) / max(v4.w, 0.1)));
  s.open = crown.y;
  s.fire = flora_fireShade(p, v4);
  let c = flora_light(shadowMap, skyMap, smp, s, p, true);
  return mat4x4f(vec4f(c, 0.0), vec4f(p - v1.xyz, 1.0), vec4f(0.0), vec4f(0.0));
}

/** Bark: albedo and normal map, the normal turned into the surface by the derivatives of uv. */
fn flora_bark_fragment(v0: vec4<f32>, v1: vec4<f32>, v2: vec4<f32>, v3: vec4<f32>, v4: vec4<f32>, v5: vec4<f32>,
    maps: texture_2d_array<f32>, normals: texture_2d_array<f32>, mapSmp: sampler, shadowMap: texture_depth_2d_array, skyMap: texture_2d<f32>, smp: sampler, pixel: vec4<f32>) -> mat4x4<f32> {
  let p = v0.xyz;
  let uv = vec2f(v0.w, v1.w);
  let layer = i32(v2.w + 0.5);
  let albedo = textureSample(maps, mapSmp, uv, layer).rgb;
  let bump = textureSample(normals, mapSmp, uv, layer).xyz * 2.0 - 1.0;
  let dp1 = dpdx(p);
  let dp2 = dpdy(p);
  let duv1 = dpdx(uv);
  let duv2 = dpdy(uv);
  let noise = interleaved_noise(pixel.xy, frame_grid().w);
  if (noise < v5.x || noise >= v5.y) { discard; }
  var n = normalize(v2.xyz);
  // Cotangent frame (Schüler, "Normal mapping without precomputed tangents").
  let dp2perp = cross(dp2, n);
  let dp1perp = cross(n, dp1);
  let t = dp2perp * duv1.x + dp1perp * duv2.x;
  let bt = dp2perp * duv1.y + dp1perp * duv2.y;
  let invmax = inverseSqrt(max(dot(t, t), dot(bt, bt)) + 1e-12);
  let mapped = normalize(t * invmax * bump.x + bt * invmax * bump.y + n * max(bump.z, 0.2));
  var s: flora_Look;
  s.albedo = albedo * v3.rgb;
  s.transmit = vec3f(0.0);
  s.normal = select(n, mapped, all(abs(duv1) + abs(duv2) > vec2f(0.0)));
  s.roughness = 0.85;
  let crown = flora_crown(p, v4, frame_sun().xyz);
  // Inside the crown the trunk is in shade.
  let inside = 1.0 - smoothstep(0.6, 1.0, length(p - v4.xyz) / max(v4.w, 0.1));
  s.crown = mix(1.0, crown.x * 0.6, inside);
  s.beyond = mix(0.4, 1.0, smoothstep(-1.2, 0.4, (p.y - v4.y) / max(v4.w, 0.1)));
  s.open = mix(1.0, 0.55, inside);
  s.fire = mix(1.0, flora_fireShade(p, v4), inside);
  let c = flora_light(shadowMap, skyMap, smp, s, p, false);
  return mat4x4f(vec4f(c, 0.0), vec4f(p - v1.xyz, 1.0), vec4f(0.0), vec4f(0.0));
}

// ------------------------------------------------------------------------------------------------ impostors

/**
 * A far plant as one quad facing the eye (impostor.wgsl). It swings with the whole plant's sway; the view and the
 * three frames round it are the same for all four corners.
 */
fn flora_impostor_main(s0: vec4<f32>, s1: vec4<f32>, s2: vec4<f32>, s3: vec4<f32>, a: vec4<f32>, b: vec4<f32>, c: vec4<f32>,
    wind: vec4<f32>, clock: vec4<f32>, right: vec4<f32>, corner: u32) -> FloraImpostorOut {
  let scale = a.w;
  let radius = s3.w;
  let centre = a.xyz + flora_turn(b, s0.xyz * scale);
  let v = normalize(frame_eye().xyz - centre);
  let local = flora_unturn(b, v);
  let frames = imp_frames(local);
  let p = imp_corner(centre, v, right.xyz, radius * scale, corner);
  let crown = vec4f(a.xyz + flora_turn(b, s2.xyz * scale), s2.w * scale);
  let sway = clamp((p.y - a.y) / max(s0.w * scale, 0.1), 0.0, 1.0);
  let now = flora_wind(p, a.xyz, crown, v, sway, vec4f(0.0), s0.w, scale, s3.z, wind, clock.x, 0.0, c.y);
  let was = flora_wind(p, a.xyz, crown, v, sway, vec4f(0.0), s0.w, scale, s3.z, wind, clock.y, 0.0, c.y);
  var o: FloraImpostorOut;
  o.c0 = vec4f(p + now, c.z);
  o.c1 = vec4f(now - was, c.w);
  o.c2 = vec4f(flora_unturn(b, p - centre) / scale, s1.w);
  o.c3 = vec4f(local, radius);
  o.c4 = vec4f(frames.weights, scale);
  o.c5 = vec4f(vec3f(frames.ids), s3.y);
  o.c6 = b;
  o.c7 = crown;
  o.c8 = vec4f(p, s3.x);
  return o;
}

/**
 * The three frames blended by their weights, each where the view through this point meets it; normal and depth
 * from the frames give the point on the plant, which is then lit as leaves or bark are.
 */
fn flora_impostor_fragment(v0: vec4<f32>, v1: vec4<f32>, v2: vec4<f32>, v3: vec4<f32>, v4: vec4<f32>, v5: vec4<f32>, v6: vec4<f32>, v7: vec4<f32>, v8: vec4<f32>,
    albedoMap: texture_2d_array<f32>, dataMap: texture_2d_array<f32>, leafMap: texture_2d_array<f32>, mapSmp: sampler, shadowMap: texture_depth_2d_array, skyMap: texture_2d<f32>, smp: sampler, pixel: vec4<f32>) -> mat4x4<f32> {
  let layer = i32(v2.w + 0.5);
  let o = v2.xyz;
  let view = normalize(v3.xyz);
  let radius = v3.w;
  let ids = vec3u(v5.xyz + 0.5);
  var colour = vec3f(0.0);
  var cover = 0.0;
  var leafness = 0.0;
  var normal = vec3f(0.0);
  var depth = 0.0;
  var weight = 0.0;
  var share = 0.0;
  for (var k = 0; k < 3; k++) {
    let basis = imp_basis(imp_dir(imp_cell(ids[k])));
    let d = basis[2];
    let toward = max(dot(view, d), 0.2);
    // One step of parallax: the depth this view holds where the quad point falls gives the point on the plant that
    // the eye looks at; that point, seen in this view. Without it the views slide against each other (ghost trunks).
    let first = textureSample(dataMap, mapSmp, imp_atlas(ids[k], imp_local(o, basis, radius)), layer).w;
    let t = (radius * (1.0 - 2.0 * first) - dot(o, d)) / toward;
    let local = imp_local(o + view * t, basis, radius);
    let uv = imp_atlas(ids[k], local);
    let inside = select(0.0, 1.0, all(local >= vec2f(0.0)) && all(local <= vec2f(1.0)));
    let w = v4[k] * inside;
    let a = textureSample(albedoMap, mapSmp, uv, layer);
    let m = textureSample(dataMap, mapSmp, uv, layer);
    colour += a.rgb * w;
    cover += a.a * w;
    leafness += textureSample(leafMap, mapSmp, uv, layer).r * w;
    share += w;
    // Normal and depth above all from the views that cover the point.
    let wc = w * (a.a + 0.02);
    normal += (basis * (m.xyz * 2.0 - 1.0)) * wc;
    depth += (radius * (1.0 - 2.0 * m.w) - dot(o, d)) / toward * wc;
    weight += wc;
  }
  // Coverage as a dithered test that the temporal anti-aliasing resolves (as engines draw far foliage): a far crown
  // keeps the share of sky it lets through at every mip, where a fixed cut turns it into solid clumps.
  let noise = interleaved_noise(pixel.xy, frame_grid().w);
  let grain = interleaved_noise(pixel.yx + vec2f(31.0, 17.0), frame_grid().w + 23.0);
  if (cover <= grain || noise < v0.w || noise >= v1.w) { discard; }
  let q = v6;
  let scale = v4.w;
  let p = v8.xyz + flora_turn(q, view) * (depth / max(weight, 1e-5)) * scale;
  let leaf = leafness / max(share, 1e-5) > 0.5;
  var s: flora_Look;
  s.albedo = colour / max(share, 1e-5);
  // The filtered normal is shorter where the leaves under a texel face different ways: that spread is roughness, else
  // a far crown shines like one smooth leaf in the sun (Toksvig, "Mipmapping normal maps"; specular anti-aliasing).
  let mean = length(normal) / max(weight, 1e-5);
  let spread = clamp((1.0 - mean) / max(mean, 0.05), 0.0, 1.0);
  var n = normalize(flora_turn(q, normal));
  n = select(-n, n, dot(n, frame_eye().xyz - p) >= 0.0);
  s.normal = n;
  let crownAt = v7;
  let crown = flora_crown(p, crownAt, frame_sun().xyz);
  let up = (p.y - crownAt.y) / max(crownAt.w, 0.1);
  if (leaf) {
    s.transmit = s.albedo * vec3f(0.9, 1.0, 0.55) * v5.w * 1.4;
    s.roughness = sqrt(sqrt(pow(v8.w, 4.0) + spread));
    s.crown = crown.x;
    s.beyond = mix(0.45, 1.0, smoothstep(-0.8, 0.6, up));
    s.open = crown.y;
    s.fire = flora_fireShade(p, crownAt);
  } else {
    let inside = 1.0 - smoothstep(0.6, 1.0, length(p - crownAt.xyz) / max(crownAt.w, 0.1));
    s.transmit = vec3f(0.0);
    s.roughness = 0.85;
    s.crown = mix(1.0, crown.x * 0.6, inside);
    s.beyond = mix(0.4, 1.0, smoothstep(-1.2, 0.4, up));
    s.open = mix(1.0, 0.55, inside);
    s.fire = mix(1.0, flora_fireShade(p, crownAt), inside);
  }
  // Lit a little towards the sun: the point comes from 8-bit depths of other views than the shadow's.
  let c = flora_light(shadowMap, skyMap, smp, s, p + frame_sun().xyz * 0.04 * radius * scale, leaf);
  return mat4x4f(vec4f(c, 0.0), vec4f(v1.xyz, 1.0), vec4f(0.0), vec4f(0.0));
}
