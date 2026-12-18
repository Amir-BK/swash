// Look of stones, shells and driftwood: maps plus position become albedo, normal and roughness.
//
// Plain functions without bindings, textures and samplers are parameters. Metres, Y up, linear colour.
// rock_look() takes screen derivatives, so call it from uniform control flow in a fragment shader.
//
// Maps, see RockLibrary.ts:
//   albedo   rgb colour of the scan; a: field of the baked flecks, no longer drawn (see rock_grains)
//   normal   OBJECT SPACE normal, rgb * 2 - 1. There are no tangents; rotate it like the mesh.
//   surface  occlusion, roughness, height (0.5 undisturbed, less in hollows), weathered crust
//   detail   tileable, shared by all: rg normal, b brightness (0.5 = 1), a height
//
// Nothing here is projected along an axis except the shared crystal detail, which blends the two best of three
// projections. Mineral grains, wet edges, algae and dust are solid noise in object space: they neither stretch nor
// seam, and they stay on a stone that moves.

/** Edge length of one tile of the detail map in metres, DETAIL_TILE in tools/assets/lib/detail.mjs. */
const rock_TILE = 0.32;

/** The shaded point. */
struct rock_Point {
  uv: vec2f,
  /** Object space, metres at scale 1. */
  local: vec3f,
  world: vec3f,
  /** Unit normal of the mesh in world space, without maps. */
  normal: vec3f,
  /** Object to world, rotation only. */
  turn: mat3x3f,
  /** Uniform scale of the instance. Grain keeps its natural size whatever the scale is. */
  scale: f32,
  /** 0..1, different for every instance. */
  seed: f32,
  /** Strength of the crystalline grain: 1 for stone, near 0 for shells and wood. */
  grain: f32,
  /** Size of a pixel relative to the picture that is rendered: 1, or less if it is upscaled afterwards. */
  footprint: f32,
  /** Factor on the colour of the scan, from the calibration in rockMaterial.ts. */
  tint: vec3f,
  /** Mineral grains: mean cover of dark and pale ones, grain size in metres, clustering 0..1. */
  grains: vec4f,
}

/** What surrounds the point. */
struct rock_Place {
  /** 0 dry .. 1 soaked, e.g. from rock_wet_band(). */
  wet: f32,
  /** 0..1 closed film of water that is still running off. */
  film: f32,
  /** Elevation of the sand next to the point. */
  ground: f32,
  /** 0..1, sand that sticks to the stone near the ground. */
  dust: f32,
  /** Albedo of that sand, dry. */
  sand: vec3f,
  /** 0 dry .. 1 wet sand next to the stone. */
  damp: f32,
  /** 0..1, for stones that always sit in the water. */
  algae: f32,
  /** Elevation of the calm water surface. */
  waterline: f32,
}

struct rock_Look {
  albedo: vec3f,
  /** World space, unit length. */
  normal: vec3f,
  /** Perceptual roughness, alpha = roughness squared. */
  roughness: f32,
  /** Reflectance at normal incidence. */
  f0: f32,
  /** Share of the sky that is visible, for ambient light. */
  occlusion: f32,
  /** Closed water film, 0..1. */
  film: f32,
  /** 0.5 undisturbed surface, less in hollows. */
  height: f32,
}

// ---------------------------------------------------------------------------------------------------------------- noise

fn rock_hash(p: vec3f) -> f32 {
  var q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  q += dot(q, q.zyx + 31.32);
  return fract((q.x + q.y) * q.z);
}

/** Smooth value noise, 0..1, mean 0.5. */
fn rock_noise(p: vec3f) -> f32 {
  let i = floor(p);
  let f = p - i;
  let u = f * f * (3.0 - 2.0 * f);
  let a = mix(vec4f(rock_hash(i), rock_hash(i + vec3f(0.0, 1.0, 0.0)), rock_hash(i + vec3f(0.0, 0.0, 1.0)), rock_hash(i + vec3f(0.0, 1.0, 1.0))),
              vec4f(rock_hash(i + vec3f(1.0, 0.0, 0.0)), rock_hash(i + vec3f(1.0, 1.0, 0.0)), rock_hash(i + vec3f(1.0, 0.0, 1.0)), rock_hash(i + vec3f(1.0, 1.0, 1.0))), u.x);
  let b = mix(a.xz, a.yw, u.y);
  return mix(b.x, b.y, u.z);
}

/** Orthonormal; turns the lattice of the value noise away from the axes of the stone. Use as `p * rock_TURN`. */
const rock_TURN = mat3x3f(0.0, 0.8, 0.6, -0.8, 0.36, -0.48, -0.6, -0.48, 0.64);

/** Three octaves of rotated value noise: 0..1, mean 0.5, sigma 0.119. The fine octaves make edges ragged like crystals. */
fn rock_speckle(q: vec3f) -> f32 {
  let a = q * rock_TURN;
  let b = (a * 2.31 + 7.1) * rock_TURN;
  let c = (b * 2.22 + 3.7) * rock_TURN;
  return 0.55 * rock_noise(a) + 0.3 * rock_noise(b) + 0.15 * rock_noise(c);
}

/** 1 while noise of `frequency` (per metre) is resolved by pixels of `pixel` metres, 0 once it would alias. */
fn rock_resolved(pixel: f32, frequency: f32) -> f32 {
  return 1.0 - smoothstep(0.15, 0.5, pixel * frequency);
}

/** Level of rock_speckle() that a share `cover` of the surface lies above. Fitted for 0.01..0.3, cover within 10 %. */
fn rock_speckle_level(cover: f32) -> f32 {
  return 0.3589 + 0.1913 * sqrt(-log(clamp(cover, 1e-4, 0.6)));
}

// -------------------------------------------------------------------------------------------------------------- pieces

/**
 * Cover of dark (x) and pale (y) mineral grains, the salt and pepper of granite. `p`: metres on the stone (object
 * space times scale), `grains` as in rock_Point, `pixel`: size of a pixel on the surface in metres.
 * Grains are cut from solid noise with an edge one pixel wide. Once a grain covers less than a pixel the result
 * fades to the mean cover, so far stones keep their tone and nothing sparkles.
 */
fn rock_grains(p: vec3f, grains: vec4f, pixel: f32, seed: f32) -> vec2f {
  // Grains gather in loose clusters a hand wide, as biotite does.
  let cluster = rock_noise(p * rock_TURN * 6.0 + seed * 31.7);
  let spread = clamp(1.0 + (cluster - 0.5) * 4.0 * grains.w, 0.25, 2.0);
  let share = clamp(grains.xy * spread, vec2f(0.0), vec2f(0.6));
  let f = rock_speckle(p / max(grains.z, 1e-3) + seed * 17.3);
  let w = max(length(vec2f(dpdx(f), dpdy(f))), 1e-4) * 0.75;
  let dark = smoothstep(rock_speckle_level(share.x) - w, rock_speckle_level(share.x) + w, f);
  // Pale grains come from the other tail of the same field, so the two never overlap.
  let pale = 1.0 - smoothstep(1.0 - rock_speckle_level(share.y) - w, 1.0 - rock_speckle_level(share.y) + w, f);
  let fade = smoothstep(0.15, 0.6, pixel / max(grains.z, 1e-3));
  return mix(vec2f(dark, pale), share, fade) * step(vec2f(1e-4), grains.xy);
}

/**
 * Wetness of a stone around which water rose up to `line` (elevation). `water`: level of the water next to it and
 * how deep it is there; `p`: metres on the stone, so the ragged edge stays put when the stone moves.
 * Returns how soaked the surface is (x) and how much of a closed film of water lies on it (y). The line sinks as the
 * stone dries, so the top of the band dries first, in blotches; the film is thickest right above the water and
 * thins out higher up, where only a trace of sheen is left (the line sinks slowly, as slowly as the stone dries, so a
 * film that stayed all along it would never run off).
 */
fn rock_wet_band(y: f32, line: f32, water: vec2f, p: vec3f) -> vec2f {
  // Finer noise steps back with distance, so the edge does not flicker.
  let pixel = max(length(dpdx(p)), length(dpdy(p)));
  let ragged = 0.05 * (rock_noise(p * 7.0) - 0.5) + 0.025 * (rock_noise(p * 23.0 + 5.0) - 0.5) * rock_resolved(pixel, 23.0);
  let below = line - y + ragged;
  let blotch = mix(0.5, rock_noise(p * 13.0 + 11.0), rock_resolved(pixel, 13.0));
  let soak = smoothstep(-0.004, 0.035, below) * mix(1.0, smoothstep(0.25, 0.6, blotch), 1.0 - smoothstep(0.03, 0.14, below));
  let present = smoothstep(0.001, 0.01, water.y);
  let near = 1.0 - smoothstep(0.0, mix(0.06, 0.3, present), y - water.x - 0.04 * (blotch - 0.5));
  let film = soak * max(near * mix(0.5, 1.0, present), 0.12 * smoothstep(0.0, 0.08, below));
  return vec2f(soak, film);
}

/**
 * Wetness of a stone that water ran over from above: poured on it from the bucket, or a wave that washed over it.
 * `damp`: 1 + up to 0.08 while the water runs, then down to 0 as the stone dries (damp in src/sim/surf.wgsl);
 * `p`: metres on the stone. Returns soak (x) and film (y) like rock_wet_band(). The film drains within seconds, the
 * stone stays dark and then dries in blotches over about five minutes, the first lighter spots after some 20 s;
 * rock_look() keeps the hollows wet longest.
 */
fn rock_wet_poured(damp: f32, p: vec3f) -> vec2f {
  let pixel = max(length(dpdx(p)), length(dpdy(p)));
  let blotch = mix(0.5, 0.7 * rock_noise(p * 11.0 + 23.0) + 0.3 * mix(0.5, rock_noise(p * 37.0 + 2.0), rock_resolved(pixel, 37.0)), rock_resolved(pixel, 11.0));
  // Where a blotch dries, spread over 0..1: the first ones after some 20 s, the last after 250 s.
  let early = clamp((blotch - 0.5) * 2.2 + 0.5, 0.0, 1.0);
  let soak = smoothstep(0.0, 0.1, damp - 0.12 - 0.8 * early);
  let film = soak * smoothstep(1.0, 1.06, damp + 0.02 * (blotch - 0.5));
  return vec2f(soak, film);
}

/**
 * Wetness of a stone that took its water along (physics/wetting.ts): thrown or carried out of the sea, or left by it.
 * `plane`: the water plane in metres on the stone (normal, offset), everything below it was in the water, with a
 * ragged edge; `damp`: 1 + a little while water runs over it, 1 once the film has run off, then down to 0 as it dries
 * (a stone of a hand's size needs about four minutes, about as long as the sand beside it). It dries in patches that
 * fade over half a minute, not along a line, whichever way the stone is turned; rock_look() keeps the hollows wet
 * longest. Returns soak (x) and film (y) like rock_wet_band().
 */
fn rock_wet_carried(plane: vec4f, damp: f32, p: vec3f) -> vec2f {
  if (damp <= 0.0) { return vec2f(0.0); }
  let pixel = max(length(dpdx(p)), length(dpdy(p)));
  let blotch = mix(0.5, 0.7 * rock_noise(p * 9.0 + 41.0) + 0.3 * mix(0.5, rock_noise(p * 29.0 + 8.0), rock_resolved(pixel, 29.0)), rock_resolved(pixel, 9.0));
  let ragged = 0.04 * (rock_noise(p * 6.0 + 13.0) - 0.5) + 0.02 * (rock_noise(p * 19.0 + 2.0) - 0.5) * rock_resolved(pixel, 19.0);
  let inside = smoothstep(-0.004, 0.03, plane.w - dot(p, plane.xyz) + ragged);
  // Where a patch dries, spread over the span of the drying: the first lighten after some seconds, the last at the end.
  let early = clamp((blotch - 0.5) * 2.2 + 0.5, 0.0, 1.0);
  let soak = smoothstep(0.0, 0.15, damp - 0.03 - 0.82 * early);
  let film = soak * smoothstep(1.0, 1.06, damp + 0.02 * (blotch - 0.5));
  return vec2f(soak, film) * inside;
}

/**
 * Albedo of soaked stone. Light that the water film reflects back inside gets absorbed a second time (Lekner and
 * Dorsey 1988), which deepens the colour; and water in the pores scatters less than the air it replaces, which
 * darkens porous stone far more than the film alone (Lagarde 2013, "Water drop 3b": down to a fifth for very porous
 * materials). Wet granite comes out a third to half as bright as dry. `porous`: 0 fresh, dense stone .. 1 weathered crust.
 */
fn rock_soaked(albedo: vec3f, amount: f32, porous: f32) -> vec3f {
  let inside = 0.52 * amount;
  let film = albedo * (1.0 - inside) / (1.0 - inside * albedo);
  return film * mix(1.0, mix(0.62, 0.5, porous), amount);
}

/** Factor on the colour so that repeated stones are not twins. */
fn rock_tone(seed: f32) -> vec3f {
  let brightness = fract(seed * 7.13 + 0.17) - 0.5;
  let warmth = fract(seed * 13.7 + 0.61) - 0.5;
  return (1.0 + 0.16 * brightness) * vec3f(1.0 + 0.06 * warmth, 1.0, 1.0 - 0.08 * warmth);
}

struct rock_Grain {
  /** Offset of the unit normal in object space. */
  slope: vec3f,
  /** 0..1, mean 0.5 */
  tone: f32,
  /** 0..1 */
  height: f32,
  /** 0 fully resolved .. 1 averaged away */
  lost: f32,
}

/** Close-up structure from the two best of the three axis aligned projections. `p` in tiles. */
fn rock_grain(detailMap: texture_2d<f32>, smp: sampler, p: vec3f, n: vec3f, dx: vec3f, dy: vec3f) -> rock_Grain {
  let a = abs(n);
  // Axis order: best projection first, worst last.
  var major = 2;
  if (a.x > a.y && a.x > a.z) { major = 0; } else if (a.y > a.z) { major = 1; }
  var minor = 2;
  if (a.x < a.y && a.x < a.z) { minor = 0; } else if (a.y < a.z) { minor = 1; }
  if (minor == major) { minor = (major + 1) % 3; }
  let median = 3 - major - minor;
  let u1 = (major + 1) % 3;
  let v1 = (major + 2) % 3;
  let u2 = (median + 1) % 3;
  let v2 = (median + 2) % 3;
  let s1 = textureSampleGrad(detailMap, smp, vec2f(p[u1], p[v1]), vec2f(dx[u1], dx[v1]), vec2f(dy[u1], dy[v1]));
  let s2 = textureSampleGrad(detailMap, smp, vec2f(p[u2], p[v2]) + 0.37, vec2f(dx[u2], dx[v2]), vec2f(dy[u2], dy[v2]));
  // Weights fall to zero where the second and third axis swap places.
  var w = clamp((vec2f(a[major], a[median]) - 0.5773) / 0.4227, vec2f(0.0), vec2f(1.0));
  w = w * w + vec2f(1e-4, 0.0);
  w /= w.x + w.y;
  let t1 = s1.xy * 2.0 - 1.0;
  let t2 = s2.xy * 2.0 - 1.0;
  var slope = vec3f(0.0);
  slope[u1] += t1.x * w.x;
  slope[v1] += t1.y * w.x;
  slope[u2] += t2.x * w.y;
  slope[v2] += t2.y * w.y;
  var g: rock_Grain;
  g.slope = slope;
  g.tone = dot(vec2f(s1.z, s2.z), w);
  g.height = dot(vec2f(s1.w, s2.w), w);
  let texel = sqrt(length(dx) * length(dy)) * f32(textureDimensions(detailMap).x);
  g.lost = clamp(log2(max(texel, 1.0)) * 0.2, 0.0, 1.0);
  return g;
}

// ---------------------------------------------------------------------------------------------------------------- look

fn rock_look(albedoMap: texture_2d<f32>, normalMap: texture_2d<f32>, surfaceMap: texture_2d<f32>, detailMap: texture_2d<f32>,
    mapSmp: sampler, detailSmp: sampler, P: rock_Point, L: rock_Place) -> rock_Look {
  let ux = dpdx(P.uv) * P.footprint;
  let uy = dpdy(P.uv) * P.footprint;
  let base = textureSampleGrad(albedoMap, mapSmp, P.uv, ux, uy);
  let packed = textureSampleGrad(normalMap, mapSmp, P.uv, ux, uy).xyz * 2.0 - 1.0;
  let surface = textureSampleGrad(surfaceMap, mapSmp, P.uv, ux, uy);
  let n = normalize(packed);
  let crust = surface.a;

  // Real metres on the stone; the shift gives every instance its own cutout of the grain.
  let p = P.local * P.scale;
  let px = dpdx(p) * P.footprint;
  let py = dpdy(p) * P.footprint;
  let tiles = P.scale / rock_TILE;
  let g = rock_grain(detailMap, detailSmp, P.local * tiles + P.seed * vec3f(17.3, 9.1, 23.7), n,
    dpdx(P.local) * tiles * P.footprint, dpdy(P.local) * tiles * P.footprint);

  // Minerals: crystals of the detail map, then dark and pale grains cut from solid noise.
  let pixel = max(length(px), length(py));
  let grains = rock_grains(p, P.grains, pixel, P.seed);
  var albedo = base.rgb * P.tint * mix(1.0, 2.0 * g.tone, 0.7 * P.grain);
  let pepper = albedo * vec3f(0.1, 0.095, 0.09) + vec3f(0.006, 0.0055, 0.005);
  albedo = mix(albedo, pepper * (0.75 + 0.5 * g.tone), grains.x * 0.94);
  albedo = mix(albedo, max(albedo * 1.35, vec3f(0.46, 0.44, 0.40)) * (0.85 + 0.3 * g.tone), grains.y * 0.9);
  albedo *= rock_tone(P.seed);
  // Mica is smoother than the rest and catches the light.
  var roughness = surface.g + (0.16 * (g.tone - 0.5) + 0.12 * (0.5 - g.height)) * P.grain - 0.16 * grains.x;
  var occlusion = surface.r * mix(1.0, 0.72 + 0.56 * g.height, P.grain * mix(0.35, 0.8, crust));

  // Algae: below the waterline, hanging down in streaks, thickest in hollows and near the bed.
  var growth = 0.0;
  let depth = L.waterline - P.world.y;
  if (L.algae > 0.0 && depth > -0.3) {
    let q = vec3f(p.x, p.y * 0.4, p.z);
    let patches = 0.6 * rock_noise(q * 6.0 + 3.1) + 0.4 * mix(0.5, rock_noise(q * 21.0 + 9.7), rock_resolved(pixel, 21.0));
    // Waves keep a band above the calm water wet enough for growth.
    let reach = smoothstep(-0.3, 0.15, depth + 0.3 * (patches - 0.5));
    growth = L.algae * reach * smoothstep(0.47, 0.64, patches + 0.16 * reach + 1.1 * (0.5 - surface.b) + 0.22 * (g.height - 0.45));
    let film = L.algae * reach * 0.55;
    albedo *= mix(vec3f(1.0), vec3f(0.74, 0.78, 0.55), film);
    let green = mix(vec3f(0.035, 0.048, 0.012), vec3f(0.19, 0.25, 0.05), clamp(g.height * 0.9 + 0.5 * (patches - 0.35), 0.0, 1.0));
    albedo = mix(albedo, green, 0.92 * growth);
    roughness = mix(roughness, 0.92, growth);
    occlusion *= 1.0 - 0.25 * growth;
  }

  // Sand: a thin rim where the stone leaves the ground, and what lies on low, flat or hollow places.
  var dust = 0.0;
  let above = P.world.y - L.ground;
  if (L.dust > 0.0 && above < 0.3) {
    let coarse = mix(0.5, rock_noise(p * 13.0 + 1.7), rock_resolved(pixel, 13.0));
    let rim = smoothstep(0.02, 0.0, above - 0.05 * coarse * coarse);
    let up = (P.turn * n).y;
    let lying = smoothstep(0.35, 0.9, up + 1.2 * (0.5 - surface.b)) * smoothstep(0.24, 0.03, above + 0.16 * (coarse - 0.5));
    let amount = L.dust * max(rim, 0.75 * lying * (1.0 - 0.7 * L.wet));
    // Grains fill the hollows first.
    dust = smoothstep(0.35, 0.6, amount + 0.35 * (0.5 - g.height) * step(0.01, amount));
    albedo = mix(albedo, L.sand * mix(1.0, 0.5, L.damp) * (0.55 + 0.9 * g.tone), dust);
    roughness = mix(roughness, 0.95, dust);
    occlusion = mix(occlusion, max(occlusion, 0.8), dust);
  }

  // Water. The stone darkens before the film closes, and hollows stay wet longest.
  let w = clamp(L.wet + 1.6 * L.wet * (1.0 - L.wet) * ((0.5 - surface.b) * 1.5 + 0.8 * (0.45 - g.height) * P.grain), 0.0, 1.0);
  let soak = smoothstep(0.05, 0.5, w);
  let film = clamp(L.film * (1.0 + 0.6 * (0.5 - surface.b)), 0.0, 1.0) * (1.0 - 0.75 * dust);
  // Algae hold their colour when wet; bare stone soaks up the water and darkens.
  albedo = rock_soaked(albedo, soak * mix(0.85, 1.0, crust) * (1.0 - 0.6 * growth), crust);
  // Soaked but drained stone is a little smoother; a running film is a mirror broken by the crystals below it.
  roughness = mix(roughness, roughness * 0.82, soak);
  roughness = mix(roughness, mix(0.16, 0.3, crust) + 0.14 * growth + 0.1 * (g.tone - 0.5), smoothstep(0.15, 0.8, film));

  // Bumps of single crystals. A film fills them, worn stone has hardly any.
  let bump = mix(P.grain * mix(0.45, 1.15, crust), 1.3, max(0.7 * growth, dust)) * (1.0 - 0.68 * film);
  let shaped = normalize(n + (g.slope - n * dot(g.slope, n)) * bump);
  // Slopes that a pixel can no longer show widen the highlight instead.
  let alpha = roughness * roughness;
  let lostSlope = 0.05 * g.lost * bump * bump;
  roughness = sqrt(sqrt(min(alpha * alpha + lostSlope, 1.0)));

  var look: rock_Look;
  look.albedo = clamp(albedo, vec3f(0.0), vec3f(0.95));
  look.normal = normalize(P.turn * shaped);
  look.roughness = clamp(roughness, 0.06, 1.0);
  look.f0 = mix(0.04, 0.026, film);
  look.occlusion = clamp(occlusion, 0.0, 1.0);
  look.film = film;
  look.height = surface.b;
  return look;
}
