// The water surface: refraction, absorption, reflection, foam.
// Requires frame, common, sea (ocean/seaSample.ts), shadow, caustic, sand, ocean and noise libraries.

struct Surface { level: f32, depth: f32, slope: vec2f, roller: vec2f, variance: f32, k: f32, ripple: f32 }

// `ground`: the ground beyond the square at xz, bed_farAt (the vertices read it, see water_ground).
fn surface_at(surf: texture_2d<f32>, slopes: texture_2d<f32>, flow: texture_2d<f32>, smp: sampler, xz: vec2f, footprint: f32, ground: f32) -> Surface {
  let uv = domain_uv(xz);
  let a = sample_smooth(surf, smp, uv).xy;
  let s = sample_smooth(slopes, smp, uv);
  let k = domain_mask(xz);
  // The swell beyond the square, needed only where the simulation does not reach.
  var far = vec4f(0.0);
  if (k < 1.0) { let beyond = sea_at(xz, footprint); far = vec4f(beyond.height, beyond.slope, beyond.lost); }
  let sea = frame_sunLight().w + far.x;
  var r: Surface;
  r.k = k;
  r.level = mix(sea, a.x, k);
  r.depth = a.y;
  if (k < 1.0) { r.depth = mix(sea - ground, a.y, k); }
  r.slope = mix(far.yz, s.xy, k);
  r.roller = s.zw * k;
  r.variance = far.w * (1.0 - k);
  // Short waves ride on the swell. On the face it turns forward the water converges and bunches
  // them up, behind the crest it spreads and smooths them out (hydrodynamic modulation, about 10 %
  // more ripple energy per 0.01 of slope). The rougher faces are much of what lets swell lines read
  // from afar. r.ripple scales the wind ripples, so without wind there is nothing to modulate.
  // Inside the square rising water marks the forward face whichever way a wave runs; outside, the
  // swell runs towards the beach. Fronts steeper than 0.1 are bores: they stay glassy, foam takes over.
  let rising = textureSampleLevel(flow, smp, uv, 0.0).w / sqrt(9.81 * max(a.y, 0.05));
  let forward = mix(-dot(far.yz, frame_swell().zw), rising, k);
  let bore = smoothstep(0.1, 0.2, length(r.slope));
  r.ripple = 1.0 + 5.0 * clamp(forward, -0.1, 0.1) * (1.0 - bore) * smoothstep(0.35, 0.9, r.depth);
  return r;
}

// Everything the foam library wants to know about one place.
fn foam_at(foamTex: texture_2d<f32>, drift: texture_2d<f32>, smp: sampler, xz: vec2f, depth: f32, dx: vec2f, dy: vec2f) -> FoamInput {
  // Outside of the simulated square the pattern moves along with its rim.
  let k = domain_mask(xz);
  var i = foam_input(foamTex, drift, smp, domain_uv(xz), f32(textureDimensions(foamTex).x) / DOMAIN_SIZE, xz, frame_sun().w);
  i.density *= k;
  i.densitySlope *= k;
  // Beyond the square the solver makes no foam. Where the scene has surf out there (scene_surf, a reef far
  // off), the swell breaks at every crest and leaves a band of white water that pulses with it.
  if (k < 1.0) {
    let reef = scene_surf(xz) * (1.0 - k);
    if (reef > 0.001) {
      let a = sea_amp(0).x;
      let crest = smoothstep(-0.4, 0.7, sea_at(xz, 1.0).height / max(2.0 * a, 0.01));
      i.density = max(i.density, reef * smoothstep(0.0, 0.06, a) * (0.6 + 1.0 * crest));
    }
  }
  i.depth = depth;
  i.dx = dx;
  i.dy = dy;
  i.sun = frame_sun().xyz;
  i.view = vec3f(0.0, 1.0, 0.0);
  i.time = frame_eye().w;
  return i;
}

// Height of the foam above the water as far as the mesh can show it. Vertices further apart than
// a cell would catch the edge of a band of foam one by one and draw a comb of teeth along it:
// there the density is averaged over the spacing, and where even that is too coarse for the
// relief, which is only centimetres high, the relief fades out.
fn foam_lift(foamTex: texture_2d<f32>, drift: texture_2d<f32>, lace: texture_2d<f32>, foamSmp: sampler, smp: sampler, xz: vec2f, depth: f32, spacing: f32) -> f32 {
  let cells = spacing * f32(textureDimensions(foamTex).x) / DOMAIN_SIZE;
  let keep = 1.0 - smoothstep(2.0, 4.0, cells);
  if (keep <= 0.0) { return 0.0; }
  var i = foam_at(foamTex, drift, smp, xz, depth, vec2f(spacing, 0.0), vec2f(0.0, spacing));
  if (cells > 1.0) {
    let uv = domain_uv(xz);
    let r = 0.5 * spacing / DOMAIN_SIZE;
    let box = textureSampleLevel(foamTex, smp, uv + vec2f(-r, -r), 0.0).x + textureSampleLevel(foamTex, smp, uv + vec2f(r, -r), 0.0).x
            + textureSampleLevel(foamTex, smp, uv + vec2f(-r, r), 0.0).x + textureSampleLevel(foamTex, smp, uv + vec2f(r, r), 0.0).x;
    i.density = mix(i.density, 0.25 * box * domain_mask(xz), smoothstep(1.0, 2.0, cells));
  }
  // Use the same advected openings for displacement and shading.
  return foam_height(lace, foamSmp, i) * smoothstep(0.1, 0.3, i.density) * keep;
}

// The drawn surface (level, depth) as the mesh can carry it. A step narrower than the distance
// between vertices would be caught by some of them and missed by their neighbours, and the
// triangles across it turn into teeth. Near the eye a cubic B-spline, farther out the mips,
// always at least as wide as the spacing.
fn water_level_at(surf: texture_2d<f32>, smp: sampler, xz: vec2f, spacing: f32) -> vec2f {
  let uv = domain_uv(xz);
  let lod = log2(spacing * f32(textureDimensions(surf).x) / DOMAIN_SIZE);
  let fine = sample_smooth(surf, smp, uv).xy;
  if (lod <= 0.5) { return fine; }
  return mix(fine, textureSampleLevel(surf, smp, uv, lod).xy, smoothstep(0.5, 1.0, lod));
}

// Share of the sun that the water itself lets through to a place on its surface. A front, or the
// shoreward face of a steep swell, throws its shadow over the water ahead: with the sun 10 degrees
// up, 5.6 times as long as the front is high. Marches towards the sun over the drawn surface.
fn water_shade(surf: texture_2d<f32>, smp: sampler, xz: vec2f, level: f32, sun: vec3f) -> f32 {
  let across = length(sun.xz);
  if (across < 1e-3 || sun.y <= 0.0) { return 1.0; }
  let dir = sun.xz / across;
  let rise = sun.y / across;
  let lod = max(log2(0.1 * f32(textureDimensions(surf).x) / DOMAIN_SIZE), 0.0);
  var block = 0.0;
  for (var k = 1; k <= 7; k++) {
    let d = 0.06 * f32(k * k);
    let q = textureSampleLevel(surf, smp, domain_uv(xz + dir * d), lod).x;
    block = max(block, smoothstep(0.0, 0.015 + 0.01 * d, q - level - d * rise));
  }
  return 1.0 - block;
}

fn water_vertex(surf: texture_2d<f32>, heights: texture_2d<f32>, farMap: texture_2d<f32>, foamTex: texture_2d<f32>, drift: texture_2d<f32>, lace: texture_2d<f32>, oceanMove: texture_2d_array<f32>,
    oceanSmp: sampler, foamSmp: sampler, smp: sampler, grid: vec3<f32>, rect: vec4<f32>) -> vec3<f32> {
  let eye = frame_eye().xyz;
  let xz = patch_position(grid.xz, rect, eye);
  let spacing = patch_spacing(grid.xz, rect, eye);
  let s = water_level_at(surf, smp, xz, spacing);
  // On the beach the mesh rides a hair above the sand and carries stranded foam.
  let near = select(s.x, max(s.x, bed_shape(heights, farMap, smp, xz) + 0.0008), s.y < 0.02);
  let k = domain_mask(xz);
  var far = frame_sunLight().w;
  if (k < 1.0) {
    let sea = sea_at(xz, spacing).height;
    far += sea;
    // Surf far out (scene_surf, on a reef): the swell stands up and breaks as a ridge of white water,
    // highest at the crest, which is what shows of it across a lagoon.
    let reef = scene_surf(xz) * (1.0 - k);
    if (reef > 0.001) {
      let a = sea_amp(0).x;
      far += reef * min(4.0 * a, 1.2) * (0.35 + 1.1 * smoothstep(-0.4, 0.7, sea / max(2.0 * a, 0.01)));
    }
  }
  var depth = s.y;
  if (k < 1.0) { depth = mix(far - bed_farAt(farMap, smp, xz), s.y, k); }
  let d = ocean_displace(oceanMove, oceanSmp, xz, spacing, ocean_attenuation(depth, 0.0, 1.0));
  // Sideways motion only where it cannot drag the waterline around.
  let shift = d.xz * smoothstep(0.35, 1.0, depth);
  let lift = foam_lift(foamTex, drift, lace, foamSmp, smp, xz, depth, spacing);
  return vec3f(xz.x + shift.x, mix(far, near, k) + d.y + lift, xz.y + shift.y);
}

// Expanding concentric raindrop ripples across the water surface, pure ALU (no extra textures or samplers).
fn water_rainRipples(xz: vec2f, time: f32, rain: f32) -> vec2f {
  var slope = vec2f(0.0);
  for (var layer = 0; layer < 3; layer++) {
    let fl = f32(layer);
    let scale = 1.7 + fl * 0.65;
    let p = xz * scale + vec2f(fl * 13.7, fl * 7.3);
    let cell = floor(p);
    let h = hash22(cell + vec2f(fl * 31.1, fl * 17.9));
    let period = 0.68 + 0.36 * h.x;
    let t = fract(time / period + h.y);
    let centre = cell + 0.22 + 0.56 * h;
    let d = p - centre;
    let r = length(d);
    let front = t * 0.44;
    let ring = sin((r - front) * 58.0) * exp(-abs(r - front) * 18.0) * (1.0 - t) * smoothstep(0.0, 0.08, t);
    let mask = step(1.0 - (0.35 + 0.65 * rain), fract(h.x * 11.7 + h.y * 5.3 + floor(time / period + h.y) * 0.37));
    slope += d / max(r, 1e-4) * (ring * mask * (0.045 + 0.055 * rain));
  }
  return slope;
}

fn water_fragment(surf: texture_2d<f32>, slopes: texture_2d<f32>, heights: texture_2d<f32>, foamTex: texture_2d<f32>, drift: texture_2d<f32>,
    lace: texture_2d<f32>, raft: texture_2d<f32>, dome: texture_2d<f32>, response: texture_2d<f32>,
    scene: texture_2d<f32>, sceneDepth: texture_depth_2d, flow: texture_2d<f32>, oceanSlope: texture_2d_array<f32>, shadowMap: texture_depth_2d_array, occlusion: texture_2d<f32>, skyMap: texture_2d<f32>,
    caustics: texture_2d<f32>, landing: texture_2d<f32>, farPoint: texture_2d<f32>, canopy: texture_2d<f32>, oceanSmp: sampler, foamSmp: sampler, smp: sampler, p: vec3<f32>, flat_xz: vec2<f32>, far_y: f32, pixel: vec4<f32>, face: f32) -> mat4x4<f32> {
  // Derivatives first, they must not depend on control flow.
  let dx = dpdx(flat_xz);
  let dy = dpdy(flat_xz);
  let opaque = textureLoad(sceneDepth, scene_texel(pixel.xy), 0);
  if (opaque > pixel.z) { discard; }
  let w = flat_xz;
  let footprint = min(max(length(dx), length(dy)), 4.0 * sqrt(max(abs(dx.x * dy.y - dx.y * dy.x), 1e-12)));
  let s = surface_at(surf, slopes, flow, smp, w, footprint, far_y);
  let cover = smoothstep(0.0012, 0.0045, s.depth);
  var fo = foam_at(foamTex, drift, smp, w, s.depth, dx, dy);
  let ground = textureLoad(scene, scene_texel(pixel.xy), 0);
  if (cover < 0.004 && fo.density < 0.004 && ground.a < 0.004) { discard; }

  let view = frame_view();
  let uv = pixel.xy / view.xy;
  let eye = frame_eye().xyz;
  let dist = length(eye - p);
  let V = (eye - p) / dist;
  let noise = interleaved_noise(pixel.xy, frame_grid().w);
  let sun = frame_sun().xyz;
  let E = frame_sunLight().rgb;
  let sky = frame_ambient(vec3f(0.0, 1.0, 0.0));
  // Gusts roughen patches of the sea.
  let gusts = ocean_gusts(w, frame_tail().zw, frame_haze().w, footprint, 0.3);
  let keepWaves = ocean_attenuation(s.depth, clamp(fo.density, 0.0, 1.0), 1.0) * gusts * s.ripple;
  let waves = ocean_slope(oceanSlope, oceanSmp, w, dx, dy, keepWaves, frame_tail());
  // Rings and foam where spray came down. Foam is stiff: rings hardly show in it.
  let land = spray_landing(landing, smp, w, frame_landing().xyz);
  let rain = frame_weather().y;
  var rainSlope = vec2f(0.0);
  if (rain > 0.01 && dist < 22.0 && s.depth > 0.002 && fo.density < 0.85) {
    let rf = smoothstep(22.0, 9.0, dist) * smoothstep(0.002, 0.015, s.depth);
    rainSlope = water_rainRipples(w, frame_eye().w, rain) * rf;
  }
  let slope = s.slope + waves.slope + (land.xy + rainSlope) * (1.0 - 0.8 * clamp(fo.density, 0.0, 1.0));
  let N = normalize(vec3f(-slope.x, 1.0, -slope.y));
  // The water's own shadow takes the sun away, the ground below keeps the light of the sky.
  var shade = 1.0;
  let cloud = frame_cloud(p);
  let litKey = cloud > 0.0 && max(E.r, max(E.g, E.b)) > 1e-5;
  if (litKey && dist < 80.0 && s.k > 0.0) { shade = mix(1.0, water_shade(surf, smp, w, s.level, sun), s.k); }
  var vis = 0.0;
  if (litKey) {
    vis = shadow_sun(shadowMap, frame_shadow0(), frame_shadow1(), frame_shadow().xy, p, N, noise) * shade * cloud;
  }
  let shadeGround = mix(0.37, 1.0, shade);

  // The draining film on the sand already mirrors the sky; here it also gets to see the stones.
  var base = ground.rgb;
  if (ground.a > 0.004 && cover < 0.99 && dist < 40.0) {
    let bed = sand_heightSmooth(heights, smp, w, DOMAIN_SIZE).yz;
    var r = reflect(-V, normalize(vec3f(-bed.x, 1.0, -bed.y)));
    r.y = abs(r.y);
    let seen = screen_reflection(scene, sceneDepth, farPoint, canopy, heights, smp, frame_viewProj(), frame_lens(), view.xy, p, r, noise, 0.03, 0.0, SCENE_TOP);
    base += (seen.rgb - sky_reflection(skyMap, smp, r, 0.0)) * (ground.a * seen.a);
  }

  // Foam first: where it is closed, nothing below it matters.
  fo.density = max(fo.density, waves.whitecap) + land.z;
  fo.view = V;
  let froth = foam_surface(lace, raft, dome, response, foamSmp, fo);
  // The map knows only the ground, which is dark beneath a stone. Foam at its edge still sees half the sky.
  let openSky = mix(1.0, max(textureSampleLevel(occlusion, smp, domain_uv(w), 0.0).x, 0.5), s.k);
  let light = FoamLight(sun, E * vis, sky * openSky);
  let white = foam_shade(froth, N, V, light);

  // Seen from below: Snell's window, the mirrored bed around it, foam as a lit raft
  // (src/render/underwater/surface.wgsl). The water before the lens is added by the underwater pass.
  if (face < 0.0) {
    let m = under_medium(frame_underAbsorb().rgb, frame_underScatter().rgb, frame_underBed().rgb, sun, E, sky);
    let spread = waves.variance + vec3f(s.variance * 0.5 + 6.0e-5, s.variance * 0.5 + 6.0e-5, 0.0);
    let fine = under_detail(w, frame_eye().w, slope, spread, footprint, frame_tail().zw);
    let rays = under_rays(-V, fine.slope, fine.variance, noise);
    let pattern = under_Light(frame_caustic().xy, frame_caustic().zw, frame_caustic2().x, frame_caustic2().y);
    let g = frame_guard();
    let window = vec4f(view.xy / g.zw, g.xy / g.zw);
    // Clouds of sand and bubbles on the mirrored way, as far as the underwater pass leaves them after
    // the way up from the eye: the murky water ahead and its mirror image meet without an edge.
    let murk = vec2f(frame_underScatter().w, max(under_MARCH - dist, 0.0));
    let bedA = under_mirror(m, heights, caustics, foamTex, scene, sceneDepth, smp, frame_viewProj(), window, pattern, p, rays.bedA.xyz, p.y, murk);
    let bedB = under_mirror(m, heights, caustics, foamTex, scene, sceneDepth, smp, frame_viewProj(), window, pattern, p, rays.bedB.xyz, p.y, murk);
    let below = under_surface(-V, sun, E * vis, fine.slope, fine.variance, rays, sky_reflection(skyMap, smp, rays.skyA.xyz, 0.0),
      sky_reflection(skyMap, smp, rays.skyB.xyz, 0.0), bedA, bedB, under_foam(m, white.w, fo.density));
    return mat4x4f(vec4f(below, 1.0), vec4f(0.0, 0.0, 0.0, 1.0), vec4f(0.0), vec4f(0.0));
  }

  var col = vec3f(0.0);
  if (cover > 0.0 && white.w < 0.996) {
    let fm = textureSampleLevel(foamTex, smp, domain_uv(w), 0.0) * vec4f(s.k);
    let variance = waves.variance + vec3f(s.variance * 0.5 + 6.0e-5, s.variance * 0.5 + 6.0e-5, 0.0);
    let mirror = ocean_reflection(V, slope, variance);

    // Refraction: bend the view ray, find where it meets the bed, look that up in the opaque pass.
    // That reaches a band beyond the picture, where the bent rays near its rim end up.
    let T = refract(-V, mirror.normal, 1.0 / WATER_IOR);
    let dive = max(-T.y, 0.25);
    let hit = p + T * (s.depth / dive);
    let under = screen_position(frame_viewProj(), hit).xy;
    let reach = scene_reach(uv, mix(uv, under, smoothstep(0.0, 0.03, s.depth)));
    var ruv = reach.xy;
    // Deep water seen at a slant from close by bends the rays far beyond the band as well.
    let beyond = smoothstep(1.0, 1.5, reach.z);
    var rz = textureLoad(sceneDepth, scene_texel(ruv * view.xy), 0);
    // A stone in front of the water hides the place: look closer to the straight line of sight.
    if (rz > pixel.z) { ruv = mix(uv, ruv, 0.5); rz = textureLoad(sceneDepth, scene_texel(ruv * view.xy), 0); }
    if (rz > pixel.z) { ruv = uv; rz = opaque; }
    let fall = max(p.y - world_position(frame_invViewProj(), ruv, max(rz, 1e-7)).y, 0.0);
    // Far out the picture shows sky or much deeper ground there. A plain sandy bottom stands in, and
    // where the rays left the band, the bed below with its caustics.
    let known = (1.0 - smoothstep(1.4, 2.2, fall / (s.depth + 0.05))) * (1.0 - beyond);
    let path = mix(s.depth, min(fall, 1.5 * s.depth + 0.05), known) / dive * cover;
    var plain = bed_plain(s.depth) * mix(0.4, 1.0, vis);
    if (beyond > 0.0) { plain = mix(plain, bed_lit(surf, foamTex, caustics, smp, vec3f(hit.x, bed_height(heights, smp, hit.xz), hit.z), vis), beyond); }
    let bed = mix(plain, textureSampleLevel(scene, smp, scene_uv(ruv), 0.0).rgb * shadeGround, known);

    let absorb = frame_water().rgb;
    let murk = fm.z * frame_scatter().w;
    let scatter = frame_water().w * vec3f(1.0) + murk * vec3f(0.9, 0.75, 0.55) + fm.y * 0.8;
    let sigma = absorb + scatter;
    let trans = exp(-sigma * path);
    // Single scattering with light that itself fades on the way down.
    let down = absorb * 1.15 + 0.25 * scatter;
    let c = sigma + down * max(-T.y, 0.05) * 1.35;
    let tint = mix(frame_scatter().rgb, vec3f(0.62, 0.5, 0.34), clamp(murk / (murk + 0.2), 0.0, 1.0));
    // The face of a front turned away from the low sun gets no sunlight through itself: it lies in
    // its own blue shade, lit by the sky alone.
    let facing = dot(normalize(vec3f(-s.slope.x, 1.0, -s.slope.y)), sun);
    let source = (E * vis * smoothstep(-0.05, 0.12, facing) * 0.085 * water_beam(sun) + sky * 0.075) * tint;
    let volume = scatter * source * (1.0 - exp(-c * path)) / c;
    let body = bed * trans + volume;

    // Reflection: two directions stand for the spread of facets inside the pixel.
    // What is left of their spread, across the line of sight, blurs the sky like a rough mirror.
    let spread = 0.5 * (variance.x + variance.y) - length(vec2f(0.5 * (variance.x - variance.y), variance.z));
    let blur = sqrt(sqrt(2.0 * max(spread, 0.0)));
    var ra = sky_reflection(skyMap, smp, mirror.a.xyz, blur);
    var rb = sky_reflection(skyMap, smp, mirror.b.xyz, blur);
    // Where land with wood closes the water in (SCENE_COVER, the lagoon), the far shore stands in the mirror right
    // where the sky map would put the bright sky over the horizon: the march starts further out for far water and
    // reaches across the basin, from near water too, up to the height where nothing stands any more (at most 1.5 km).
    // Ended after a fixed 600 times its first step, it ended some 20 m out from near water: the mirrored wood was
    // cut off there, along a ragged edge of dark teeth hanging down the water, where the jitter of the start decided
    // whether it still reached the trees. Only for water that mirrors about as a level surface would: facets the swash
    // tilts far over towards the eye send their rays along the water to the horizon, and whole patches of the shallows
    // took on the colour of the far shore line. They keep to what is near, as before. On the open beach only what is near.
    if (dist < 60.0 || SCENE_COVER) {
      let R = normalize(mirror.a.xyz * mirror.a.w + mirror.b.xyz * mirror.b.w);
      let first = select(0.03, 0.03 + 0.05 * max(dist - 20.0, 0.0), SCENE_COVER);
      let level = smoothstep(0.35, 0.65, R.y / max(V.y, 1e-3));
      let reach = select(0.0, min((SCENE_TOP - p.y) / max(R.y, 0.005), 1500.0) * level, SCENE_COVER);
      let seen = screen_reflection(scene, sceneDepth, farPoint, canopy, heights, smp, frame_viewProj(), frame_lens(), view.xy, p, R, noise, first, reach, SCENE_TOP);
      ra = mix(ra, seen.rgb, seen.a);
      rb = mix(rb, seen.rgb, seen.a);
    }
    let glitter = min(ocean_glitter(V, sun, slope, variance) * frame_look().x, 4.0e3);
    col = body * mirror.transmitted + ra * mirror.a.w + rb * mirror.b.w + E * vis * glitter;
    let bolt = frame_lightning();
    if (bolt.w > 0.0) {
      col += vec3f(0.76, 0.86, 1.0) * (bolt.w * 2.8) * min(ocean_glitterOf(V, bolt.xyz, slope, variance, 0.003) * frame_look().x, 4.0e3);
    }
    // A campfire on the beach (world/camp) glitters on the water as the sun does: its flames are drawn after the
    // water and are not in the picture it mirrors. A body of flames about half a metre across.
    let fire = frame_fireLight();
    if (fire.r > 0.0) {
      let toward = frame_fire().xyz - p;
      let r2 = dot(toward, toward);
      if (r2 < 1600.0) {
        let size = 0.25 * 0.08 / max(r2, 0.25);
        col += fire.rgb / (r2 + 0.12) * min(ocean_glitterOf(V, toward * inverseSqrt(r2), slope, variance, size) * frame_look().x, 4.0e3);
      }
    }
  }
  col = mix(base, col, cover) * (1.0 - white.w) + white.rgb;
  col = sky_hazed(skyMap, smp, col, dist, V);

  // Movement since the last frame for the temporal filter. Only foam drifts with the water,
  // everything else seen here is the resting ground or the sky. Thin lace counts too: its threads
  // and bubbles are what the filter must keep in place. The foam also rides up and down with the
  // surface: rise is the change of the level at a fixed place, the slope adds the climb on the way.
  let v = textureSampleLevel(flow, smp, domain_uv(w), 0.0) * s.k;
  let climb = clamp(v.w + dot(v.xy, s.slope), -0.6, 0.6);
  // On the moving face the crest carries the pattern, even where the current is
  // still seaward. A translating profile has no climb in its own frame.
  let steep = length(s.slope);
  let run = -s.slope * (s.roller.y / max(steep, 0.01));
  let follow = 0.85 * smoothstep(0.0, 0.45, s.roller.x) * smoothstep(0.1, 0.35, steep);
  let velocity = mix(vec3f(v.x, climb, v.y), vec3f(run.x, 0.0, run.y), follow);
  let motion = velocity * frame_lens().z * smoothstep(0.02, 0.2, white.w);

  // At night the plankton of the lagoon glows where the water is stirred (frame_mood().z, world/camp): in the foam of
  // the lapping waves and of the reef, and wherever the visitor wades or something falls in. Points of blue light
  // flare up and fade over a faint glow of the stirred water; far off, where a pixel holds many, only the glow.
  let plankton = frame_mood().z;
  if (plankton > 0.0) {
    let stir = clamp(0.9 * clamp(fo.density, 0.0, 1.5) + 1.5 * land.z + 3.0 * max(length(v.xy) - 0.04, 0.0), 0.0, 2.0) * max(cover, step(0.01, fo.density));
    if (stir > 0.001) {
      let t = frame_eye().w;
      let q = w * 24.0;
      let cell = floor(q);
      let h = hash22(cell);
      let spot = length(fract(q) - 0.2 - 0.6 * h);
      let flare = pow(0.5 + 0.5 * sin(t * (2.0 + 3.0 * h.y) + 40.0 * h.x), 6.0) * step(1.0 - 0.45 * min(stir, 1.0), fract(h.x * 7.3 + h.y));
      let blur = smoothstep(0.3, 1.5, footprint * 24.0);
      let points = mix(exp(-spot * spot * 260.0) * 5.0, 0.06, blur) * flare;
      col += vec3f(0.1, 0.55, 1.0) * plankton * frame_mood().w * stir * (0.04 + 1.6 * points);
    }
  }
  return mat4x4f(vec4f(col, 1.0), vec4f(motion, 1.0), vec4f(0.0), vec4f(0.0));
}
