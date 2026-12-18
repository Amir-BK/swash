// The water surface seen from below. Needs optics.wgsl. Plain functions, no bindings.
// For a fragment of the water mesh that is seen from below (back face), with dir = from the eye
// to the fragment, slope = dh/dx, dh/dz of the drawn surface and variance = covariance of the
// slopes too small for the pixel (xx, zz, xz):
//
//   let m = under_medium(absorb, scatter, bed, sun, sunlight, skylight);
//   let fine = under_detail(xz, time, slope, variance, pixelSize, windDirection);  // optional, close up
//   let rays = under_rays(dir, fine.slope, fine.variance, noise);                   // refraction and mirror
//   let a = mySky(rays.skyA.xyz);                       // sky radiance without the sun disc,
//   let b = mySky(rays.skyB.xyz);                       // from the caller's own sky
//   let c = under_mirror(m, heights, caustics, foam, scene, sceneDepth, smp, viewProj, window, light, p, rays.bedA.xyz, p.y, murk);
//   let d = under_mirror(m, heights, caustics, foam, scene, sceneDepth, smp, viewProj, window, light, p, rays.bedB.xyz, p.y, murk);
//   let foam = under_foam(m, cover, thickness);
//   colour = under_surface(dir, sun, sunlight, fine.slope, fine.variance, rays, a, b, c, d, foam);
//
// The result is the radiance leaving the surface towards the eye. The water between surface and
// eye is added by the fullscreen pass (Underwater.encodeMedium), or by under_haze() where that
// pass does not run.

/** Directions seen at one point of the surface. w = share of the radiance from there. */
struct under_Rays {
  skyA: vec4f,
  skyB: vec4f,
  bedA: vec4f,
  bedB: vec4f,
}

/**
 * Facets seen from below at a slant. Wave slopes are normally distributed; those turned
 * towards the eye cover more of the picture. x: visible area per area of sea, y: mean
 * extra tilt towards the eye, z: spread of the tilt, w: standard deviation of all facets.
 */
fn under_visible(dir: vec3f, slope: vec2f, variance: vec3f) -> vec4f {
  let across = max(length(dir.xz), 1e-4);
  let h = dir.xz / across;
  let sigma = sqrt(max(h.x * h.x * variance.x + h.y * h.y * variance.y + 2.0 * h.x * h.y * variance.z, 1e-9));
  let facing = dir.y - dot(dir.xz, slope);
  let raw = facing / (across * sigma);
  let t = clamp(raw, -2.0, 12.0);
  let density = 0.39894228 * exp(-0.5 * t * t);
  let below = 1.0 / (1.0 + exp(-t * (1.5976 + 0.070566 * t * t)));
  let area = t * below + density;
  let mean = below / area;
  let spread = sqrt(max((t * below + 2.0 * density) / area - mean * mean, 0.0));
  return vec4f(max(across * sigma * area, max(facing, 1e-3)), sigma * (mean + max(t - raw, 0.0) * step(raw, -2.0)), sigma * spread, sigma);
}

struct under_Detail { slope: vec2f, variance: vec3f }

/**
 * Wave maps seen from close by return small waves as mere roughness, which turns the rim of
 * the window into frosted glass. This gives that variance back as ripples of 7 to 25 cm, as
 * far as a pixel can show them, and keeps the rest.
 * pixel: width of a pixel on the surface in metres. wind: direction the waves run to.
 */
fn under_detail(xz: vec2f, time: f32, slope: vec2f, variance: vec3f, pixel: f32, wind: vec2f) -> under_Detail {
  let total = variance.x + variance.y;
  if (pixel > 0.05 || total < 1e-6) { return under_Detail(slope, variance); }
  // Bends that keep the sines from lining up.
  let at = xz + 0.021 * vec2f(sin(dot(xz, vec2f(17.1, 9.3)) + 0.7 * time) + sin(dot(xz, vec2f(-7.7, 23.9)) - 0.9 * time),
    sin(dot(xz, vec2f(-13.3, 14.7)) + 0.8 * time + 2.0) + sin(dot(xz, vec2f(21.1, 5.9)) - 0.6 * time));
  let share = sqrt(2.0 * total / 9.0);
  var add = vec2f(0.0);
  var shown = 0.0;
  var k = 25.0;
  for (var i = 0; i < 9; i++) {
    let fade = k * pixel * 0.55;
    let keep = exp(-fade * fade);
    if (keep < 0.03) { break; }
    // Golden ratio steps spread the directions over 75 degrees to either side of the wind.
    let turn = 1.3 * (2.0 * fract(0.618034 * f32(i) + 0.31) - 1.0);
    let d = wind * cos(turn) + vec2f(-wind.y, wind.x) * sin(turn);
    let speed = sqrt(9.81 * k + 7.3e-5 * k * k * k);
    add += d * (keep * cos(dot(at, d) * k - speed * time + 2.4 * f32(i * i)));
    shown += keep * keep;
    k *= 1.17;
  }
  return under_Detail(slope + add * share, variance * (1.0 - shown / 9.0));
}

struct under_Facet { sky: vec3f, bed: vec3f, mirror: f32 }

fn under_facet(dir: vec3f, slope: vec2f) -> under_Facet {
  let n = normalize(vec3f(-slope.x, 1.0, -slope.y));
  let c = max(dot(dir, n), 0.002);
  var f: under_Facet;
  f.mirror = under_fresnelUp(c);
  let bent = sqrt(max(1.0 - under_IOR * under_IOR * (1.0 - c * c), 0.0));
  // Rays that leave towards a neighbouring wave mostly end up in the sky or the water after all.
  var t = under_IOR * dir + (bent - under_IOR * c) * n;
  t.y = sqrt(t.y * t.y + 0.0006);
  f.sky = normalize(t);
  var r = dir - 2.0 * c * n;
  r.y = -sqrt(r.y * r.y + 0.0002);
  f.bed = normalize(r);
  return f;
}

/**
 * dir: from the eye to the surface. slope: mean dh/dx, dh/dz inside the pixel.
 * variance: covariance of the slopes the mean leaves out, as (xx, zz, xz).
 * noise: 0..1 per pixel and frame, spreads the two facets over the distribution so that
 * the rim of the window converges to its true softness; 0.5 = constant.
 */
fn under_rays(dir: vec3f, slope: vec2f, variance: vec3f, noise: f32) -> under_Rays {
  let seen = under_visible(dir, slope, variance);
  let h = dir.xz / max(length(dir.xz), 1e-4);
  let turn = -vec2f(variance.x * h.x + variance.z * h.y, variance.z * h.x + variance.y * h.y) / (seen.w * seen.w);
  // Quantiles of the normal distribution, one in each half.
  let u = vec2f(0.5 * mix(0.04, 0.96, noise), 0.5 + 0.5 * mix(0.04, 0.96, noise));
  let q = log(u / (1.0 - u)) / 1.65;
  let centre = slope + turn * seen.y;
  let a = under_facet(dir, centre + turn * (seen.z * q.x));
  let b = under_facet(dir, centre + turn * (seen.z * q.y));
  let gain = 0.5 * under_IOR * under_IOR; // radiance is squeezed into the smaller cone
  return under_Rays(
    vec4f(a.sky, gain * (1.0 - a.mirror)), vec4f(b.sky, gain * (1.0 - b.mirror)),
    vec4f(a.bed, 0.5 * a.mirror), vec4f(b.bed, 0.5 * b.mirror));
}

/**
 * Sun through a rough surface: radiance per illuminance across the rays in air.
 * Microfacet transmission after Walter et al. (2007) with Gaussian slopes, widened by the
 * disc of the sun so that calm water shows a finite image of it.
 */
fn under_glitter(dir: vec3f, sun: vec3f, slope: vec2f, variance: vec3f) -> f32 {
  let h = under_IOR * dir - sun;
  let hl = length(h);
  if (h.y < 0.02 || sun.y < -0.02) { return 0.0; }
  let n = h / hl;
  let inWater = dot(dir, n);
  let inAir = dot(sun, n);
  if (inWater <= 0.0 || inAir <= 0.0) { return 0.0; }
  let disc = 5.4e-6 / (h.y * h.y) + 2.0e-5;
  let xx = variance.x + disc;
  let zz = variance.y + disc;
  let xz = variance.z;
  let det = max(xx * zz - xz * xz, 1e-11);
  let d = -h.xz / h.y - slope;
  let q = (zz * d.x * d.x - 2.0 * xz * d.x * d.y + xx * d.y * d.y) / det;
  if (q > 60.0) { return 0.0; }
  let density = exp(-0.5 * q) / (2.0 * under_PI * sqrt(det));
  let seen = under_visible(dir, slope, vec3f(xx, zz, xz)).x;
  let cut = 1.0 - under_fresnelUp(inWater);
  let up = n.y * n.y;
  return smoothstep(-0.02, 0.01, sun.y) * under_IOR * under_IOR * cut * inAir * inWater * density / (up * up * seen * hl * hl);
}

fn under_gap(heights: texture_2d<f32>, smp: sampler, q: vec3f) -> f32 {
  return q.y - textureSampleLevel(heights, smp, q.xz / DOMAIN_SIZE + 0.5, 0.0).x;
}

/** Where a descending ray meets the bed. heights covers the domain, outside the rim height goes on. */
fn under_bedHit(heights: texture_2d<f32>, smp: sampler, p: vec3f, dir: vec3f, farthest: f32) -> vec4f {
  let fall = max(-dir.y, 0.01);
  // Over a level bed the ray would get there. A flat ray over a bed that rises towards the beach
  // meets it much sooner: step out until the ray is below the bed, then close in on the crossing.
  var ga = under_gap(heights, smp, p);
  let reach = min(1.5 * clamp(ga / fall, 0.0, farthest) + 0.5, farthest);
  var a = 0.0;
  var b = -1.0;
  var gb = 0.0;
  for (var i = 1; i <= 6; i++) {
    let t = reach * f32(i) / 6.0;
    let g = under_gap(heights, smp, p + dir * t);
    if (g <= 0.0) { b = t; gb = g; break; }
    a = t;
    ga = g;
  }
  if (b < 0.0) {
    // The bed falls away: on as over a level bed.
    var t = reach;
    for (var i = 0; i < 3; i++) { t = clamp(t + 0.85 * under_gap(heights, smp, p + dir * t) / fall, reach, farthest); }
    return vec4f(p + dir * t, t);
  }
  for (var i = 0; i < 3; i++) {
    let m = 0.5 * (a + b);
    let g = under_gap(heights, smp, p + dir * m);
    if (g <= 0.0) { b = m; gb = g; } else { a = m; ga = g; }
  }
  let t = mix(a, b, clamp(ga / max(ga - gb, 1e-6), 0.0, 1.0));
  return vec4f(p + dir * t, t);
}

/** Where to find the caustic map: Caustics.centre, .shear, .extent and the strength of the pattern. */
struct under_Light { centre: vec2f, shear: vec2f, extent: f32, strength: f32 }

/** Radiance of the sunlit bed at p without the water in front of it. */
fn under_bedLight(m: under_Medium, caustics: texture_2d<f32>, smp: sampler, light: under_Light, p: vec3f, albedo: vec3f, depth: f32, blur: f32) -> vec3f {
  let q = (p.xz - light.shear * p.y - light.centre) / light.extent;
  let edge = 1.0 - smoothstep(0.40, 0.49, max(abs(q.x), abs(q.y)));
  // The mirror image is blurred by the waves: a few taps spread over its footprint.
  let s = blur / light.extent;
  let gain = 0.25 * (textureSampleLevel(caustics, smp, q + 0.5 + vec2f(s, 0.4 * s), 0.0).x + textureSampleLevel(caustics, smp, q + 0.5 + vec2f(-0.4 * s, s), 0.0).x
    + textureSampleLevel(caustics, smp, q + 0.5 - vec2f(s, 0.4 * s), 0.0).x + textureSampleLevel(caustics, smp, q + 0.5 - vec2f(-0.4 * s, s), 0.0).x);
  // Same strength and fading with depth as the sand material of the view.
  let sunny = under_sunAt(m, depth) * (m.sun.y * max(mix(1.0, gain, edge * light.strength * mix(1.0, 0.35, smoothstep(2.0, 6.0, depth))), 0.0));
  return albedo / under_PI * (sunny + under_skyAt(m, depth));
}

/**
 * Clouds along a ray through the water, as the medium pass marches them along the line of sight
 * (medium.wgsl): bubbles under breaking waves near the surface and sand stirred up near the bed,
 * y and z of Water.foam. The ray starts at p, `level - p.y` below the surface and `gap` above the
 * bed, and meets the bed after `reach` metres. murk: x strength (Underwater.murk, 0 = none), y how
 * many metres of the ray count. light: what the clouds send back along the ray, keep: what they let
 * through.
 */
fn under_murk(m: under_Medium, foam: texture_2d<f32>, smp: sampler, p: vec3f, ray: vec3f, level: f32, gap: f32, reach: f32, murk: vec2f) -> under_Haze {
  let far = min(reach, murk.y);
  var light = vec3f(0.0);
  var keep = 1.0;
  if (murk.x <= 0.0 || far <= 0.0) { return under_Haze(light, vec3f(keep)); }
  let loss = m.absorb + m.scatter;
  let fade = under_fade(m);
  let diffuse = (m.beam * m.sun.y + m.sky) / (4.0 * under_PI);
  let size = far / 6.0;
  for (var i = 0; i < 6; i++) {
    let t = (f32(i) + 0.5) * size;
    let q = p + ray * t;
    let d = max(level - q.y, 0.0);
    // The bed comes up to meet the ray.
    let above = max(gap, 0.0) * max(1.0 - t / reach, 0.0);
    let f = textureSampleLevel(foam, smp, q.xz / DOMAIN_SIZE + 0.5, 0.0).yz;
    let fog = murk.x * under_clouds(f.x, f.y, d, above);
    let dense = (fog.x + fog.y) * size;
    if (dense > 1e-4) {
      let left = exp(-dense);
      let tone = (vec3f(1.0) * fog.x + vec3f(0.80, 0.66, 0.46) * fog.y) / (fog.x + fog.y);
      light += keep * (1.0 - left) * exp(-loss * t) * tone * diffuse * exp(-fade * (1.25 * d));
      keep *= left;
    }
  }
  return under_Haze(light, vec3f(keep));
}

/**
 * What a ray reflected down from the surface at p sees: the bed and the water before it.
 * scene, sceneDepth: the opaque scene without any water in front, looked up where the hit lies
 * in it; elsewhere the bed is shaded from the caustic map and m.bed. window maps the uv of
 * viewProj to the uv of those targets, uv * window.xy + window.zw, for targets that reach
 * beyond the picture; (1, 1, 0, 0) when they match it. foam, murk: clouds on the way, see
 * under_murk(); murk = (0, 0) for none. The line of sight sees them in the medium pass up to
 * under_MARCH metres, so the mirror should take what is left of that: max(under_MARCH - distance
 * from the eye to p, 0). Otherwise murky water below the surface ends in a hard edge against its
 * mirror image.
 */
fn under_mirror(m: under_Medium, heights: texture_2d<f32>, caustics: texture_2d<f32>, foam: texture_2d<f32>, scene: texture_2d<f32>, sceneDepth: texture_depth_2d, smp: sampler,
    viewProj: mat4x4f, window: vec4f, light: under_Light, p: vec3f, ray: vec3f, level: f32, murk: vec2f) -> vec3f {
  let hit = under_bedHit(heights, smp, p, ray, 40.0);
  let haze = under_haze(m, ray, max(level - p.y, 0.0), hit.w);
  // As in the medium pass, clouds hide what lies behind them and part of the even haze.
  let cloud = under_murk(m, foam, smp, p, ray, level, under_gap(heights, smp, p), hit.w, murk);
  let keep = haze.keep * cloud.keep;
  let lit = haze.light * mix(1.0, cloud.keep.x, 0.6) + cloud.light;
  if (max(keep.g, keep.b) < 0.004) { return lit; }
  var bed = under_bedLight(m, caustics, smp, light, hit.xyz, m.bed, level - hit.y, 0.012 * hit.w);
  let c = viewProj * vec4f(hit.xyz, 1.0);
  if (c.w > 0.05) {
    let uv = (c.xy / c.w * vec2f(0.5, -0.5) + 0.5) * window.xy + window.zw;
    let rim = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
    if (rim > 0.0) {
      let z = textureLoad(sceneDepth, vec2i(uv * vec2f(textureDimensions(sceneDepth))), 0);
      // Reversed depth: the ratio of depths is the inverse ratio of distances.
      let same = 1.0 - smoothstep(0.02, 0.08, abs(z * c.w / max(c.z, 1e-9) - 1.0));
      bed = mix(bed, textureSampleLevel(scene, smp, uv, 0.0).rgb, same * smoothstep(0.0, 0.08, rim));
    }
  }
  return bed * keep + lit;
}

/** A foam raft from below: radiance and coverage. */
struct under_Foam { light: vec3f, cover: f32 }

/**
 * thickness: optical thickness of the raft, estimated from the simulated foam density.
 * The cover comes from the same lace as seen from above. Foam lets diffuse daylight through and
 * throws the green light from below back down, so it is brighter than the mirrored bed and darker than the sky.
 */
fn under_foam(m: under_Medium, cover: f32, thickness: f32) -> under_Foam {
  let through = 1.0 / (1.0 + 3.2 * max(thickness, 0.0));
  let back = 0.92 * (1.0 - through);
  let above = m.beam * m.sun.y + m.sky;
  let upwelling = above * m.bed * exp(-2.2 * under_fade(m)) + 0.3 * m.scatter * above;
  return under_Foam((above * through + upwelling * back) / under_PI, clamp(cover, 0.0, 1.0));
}

/** Everything together. sunlight: illuminance across the rays in air, including cloud or object shadows. */
fn under_surface(dir: vec3f, sun: vec3f, sunlight: vec3f, slope: vec2f, variance: vec3f, rays: under_Rays,
    skyA: vec3f, skyB: vec3f, bedA: vec3f, bedB: vec3f, foam: under_Foam) -> vec3f {
  let glitter = min(under_glitter(dir, sun, slope, variance), 2.0e3);
  let open = skyA * rays.skyA.w + skyB * rays.skyB.w + bedA * rays.bedA.w + bedB * rays.bedB.w + sunlight * glitter;
  return mix(open, foam.light, foam.cover);
}
