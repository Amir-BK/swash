// Small helpers for the render materials. DOMAIN_SIZE and the other shared numbers come from WORLD_WGSL
// (app/contracts.ts), the swell from ocean/seaSample.ts.
const WATER_IOR = 1.333;

fn domain_uv(xz: vec2f) -> vec2f { return xz / DOMAIN_SIZE + 0.5; }
// 1 inside the simulated square, 0 outside, with a short blend at the rim.
fn domain_mask(xz: vec2f) -> f32 {
  let e = 0.5 * DOMAIN_SIZE - max(abs(xz.x), abs(xz.y));
  return smoothstep(0.1, 3.0, e);
}

fn interleaved_noise(p: vec2f, frame: f32) -> f32 {
  let q = p + 5.588238 * (frame - 64.0 * floor(frame / 64.0));
  return fract(52.9829189 * fract(dot(q, vec2f(0.06711056, 0.00583715))));
}

// B-spline filter in four bilinear taps: smooth to the second derivative,
// which hides the cell structure of simulation textures.
fn sample_smooth(t: texture_2d<f32>, smp: sampler, uv: vec2f) -> vec4f {
  let size = vec2f(textureDimensions(t));
  let p = uv * size - 0.5;
  let i = floor(p);
  let f = p - i;
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = (1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0;
  let w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  let w3 = f3 / 6.0;
  let w2 = 1.0 - w0 - w1 - w3;
  let g0 = w0 + w1;
  let g1 = w2 + w3;
  let a = (i - 0.5 + w1 / g0) / size;
  let b = (i + 1.5 + w3 / g1) / size;
  return (textureSampleLevel(t, smp, vec2f(a.x, a.y), 0.0) * g0.x + textureSampleLevel(t, smp, vec2f(b.x, a.y), 0.0) * g1.x) * g0.y
       + (textureSampleLevel(t, smp, vec2f(a.x, b.y), 0.0) * g0.x + textureSampleLevel(t, smp, vec2f(b.x, b.y), 0.0) * g1.x) * g1.y;
}

fn fresnel_water(cosi: f32) -> f32 {
  let c = clamp(cosi, 0.0, 1.0);
  let g = sqrt(WATER_IOR * WATER_IOR - 1.0 + c * c);
  let a = (g - c) / (g + c);
  let b = (c * (g + c) - 1.0) / (c * (g - c) + 1.0);
  return 0.5 * a * a * (1.0 + b * b);
}

fn ggx(nh: f32, alpha: f32) -> f32 {
  let a2 = alpha * alpha;
  let d = nh * nh * (a2 - 1.0) + 1.0;
  return a2 / (3.14159265 * d * d);
}

fn screen_position(viewProj: mat4x4f, p: vec3f) -> vec3f {
  let c = viewProj * vec4f(p, 1.0);
  return vec3f(c.xy / c.w * vec2f(0.5, -0.5) + 0.5, c.z / c.w);
}
fn world_position(invViewProj: mat4x4f, uv: vec2f, depth: f32) -> vec3f {
  let c = invViewProj * vec4f((uv * 2.0 - 1.0) * vec2f(1.0, -1.0), depth, 1.0);
  return c.xyz / c.w;
}

// Distance along the view axis from a reversed depth value.
fn view_distance(depth: f32, lens: vec4f) -> f32 {
  return lens.x * lens.y / (depth * (lens.y - lens.x) + lens.x);
}

// The opaque pass that the water refracts and mirrors reaches beyond the picture (View.guard).
// Positions in the picture, in pixels or uv, to the texel and uv of its targets.
fn scene_texel(px: vec2f) -> vec2i { return vec2i(px + frame_guard().xy); }
fn scene_uv(uv: vec2f) -> vec2f { let g = frame_guard(); return (uv * frame_view().xy + g.xy) / g.zw; }

// A look-up that the water bends from `here` to `there` (picture uv, `there` may lie outside), kept
// inside the band around the picture. Shifts up to three quarters of the room left to the edge of
// the band stay as they are, longer ones close in on the edge smoothly: nothing folds back. xy: the
// place to look up, in picture uv. z: how far the shift reached, 1 = to the edge of the band. Beyond
// it the closing in turns into a smear, and the caller should show something else.
fn scene_reach(here: vec2f, there: vec2f) -> vec3f {
  let g = frame_guard();
  let size = frame_view().xy;
  let a = here * size;
  let d = there * size - a;
  // One texel stays free for the filter.
  let room = max(select(a + g.xy - 1.0, g.zw - g.xy - a - 1.0, d > vec2f(0.0)), vec2f(1.0));
  let x = abs(d) / room;
  // 0.75 + 0.25 (1 - exp(-(x - 0.75) / 0.25)): same value and slope at the knee, 1 far out.
  let y = select(x, 1.0 - 0.25 * exp(3.0 - 4.0 * x), x > vec2f(0.75));
  return vec3f((a + sign(d) * y * room) / size, max(x.x, x.y));
}

// Reflections of what is on screen and the band around it. Steps grow with distance: fine at the
// contact, coarse far away. Returns colour and confidence.
//
// The picture is one layer thick: where the ray goes behind what it shows, nothing says whether it hit something
// there. Taking every such place within a generous depth for a hit drew whatever stood in front over the ray: crowns
// that a ray passed over, seen from below their tops, stretched down the water. Taking none (a thin layer, as UE and HDRP do) lets the
// sky through the wood, whose trees hide those behind them. So a place behind the picture counts where the ray enters
// a surface of the picture there (where it went behind, within a thin layer), or where the land of the scene says it
// is solid: in the ground or among the trees (bed_solidTop with the far map `farPoint`, read without a filter, the tops
// of the plants `canopy` and the sand `heights`). Behind a stone or a crown out in the open it marches on.
fn screen_reflection(scene: texture_2d<f32>, sceneDepth: texture_depth_2d, farPoint: texture_2d<f32>, canopy: texture_2d<f32>, heights: texture_2d<f32>, smp: sampler, viewProj: mat4x4f, lens: vec4f, view: vec2f, p: vec3f, dir: vec3f, noise: f32, first: f32, reach: f32, ceiling: f32) -> vec4f {
  let g = frame_guard();
  // Clip position along the ray: c0 + t cd.
  let c0 = viewProj * vec4f(p, 1.0);
  let cd = viewProj * vec4f(dir, 0.0);
  // The march grows by at least a quarter each step: from `first` metres it reaches 600 times as far, and at least
  // `reach` metres, in as many steps; it ends at `ceiling`, the height above which nothing stands that it could find.
  var t = first * (1.0 + noise);
  let grow = max(1.28, pow(max(reach / t, 1.0), 1.0 / 26.0));
  var last = 0.0;
  // Whether the last place lay in front of the picture (or before the sky): only then can the ray have entered a surface.
  var front = true;
  for (var i = 0; i < 26; i++) {
    if (p.y + dir.y * t > ceiling) { break; }
    let c = c0 + cd * t;
    if (c.w < lens.x) { break; }
    let at = (c.xy / c.w * vec2f(0.5, -0.5) + 0.5) * view + g.xy;
    if (any(at < vec2f(0.0)) || any(at >= g.zw)) { break; }
    let z = textureLoad(sceneDepth, vec2i(at), 0);
    let gap = c.w - view_distance(z, lens);
    // Too far behind even for the land: what stands there lies far in front of where the ray is.
    if (z > 0.0 && gap > 0.0 && gap <= 0.35 + 0.35 * t) {
      if (front) {
        // Where between the last place and this one the ray went behind the picture.
        var a = last;
        var b = t;
        for (var k = 0; k < 5; k++) {
          let m = 0.5 * (a + b);
          let cm = c0 + cd * m;
          let am = (cm.xy / cm.w * vec2f(0.5, -0.5) + 0.5) * view + g.xy;
          if (cm.w > view_distance(textureLoad(sceneDepth, vec2i(am), 0), lens)) { b = m; } else { a = m; }
        }
        let ch = c0 + cd * b;
        let ah = (ch.xy / ch.w * vec2f(0.5, -0.5) + 0.5) * view + g.xy;
        // A surface it entered lies within the last bit of the march; the edge of something in front of the ray far more.
        let behind = ch.w - view_distance(textureLoad(sceneDepth, vec2i(ah), 0), lens);
        if (behind < 0.1 + 0.02 * ch.w + 2.0 * abs(cd.w) * (b - a)) {
          let e = min(min(ah.x, g.z - ah.x) / view.x, min(ah.y, g.w - ah.y) / view.y);
          return vec4f(textureSampleLevel(scene, smp, ah / g.zw, 0.0).rgb, smoothstep(0.0, 0.06, e));
        }
      }
      let q = p + dir * t;
      if (q.y < bed_solidTop(farPoint, canopy, heights, smp, q.xz)) {
        // Inside the wood or the hill whose front the picture shows here: that front stands in for what is hidden.
        let e = min(min(at.x, g.z - at.x) / view.x, min(at.y, g.w - at.y) / view.y);
        return vec4f(textureSampleLevel(scene, smp, at / g.zw, 0.0).rgb, smoothstep(0.0, 0.06, e));
      }
      front = false;
    } else {
      front = z <= 0.0 || gap <= 0.0;
    }
    last = t;
    t *= grow;
  }
  return vec4f(0.0);
}

// The swell components for sea_at() in ocean/seaSample.ts, from Frame slots that View fills with
// LongWaves.pack(): kx, kz, omega, phase now; amplitude, velocity factor, direction; travel direction.
fn sea_wave(i: i32) -> vec4f { return frame_swellWave(i); }
fn sea_amp(i: i32) -> vec4f { return frame_swellAmp(i); }
fn sea_heading() -> vec2f { return frame_swell().zw; }

// Light of a campfire (frame_fire, frame_fireLight; world/camp) on a surface at p with normal n, as irradiance.
// The flames are a body half a metre across, not a point: the light wraps a little round what faces it, and
// nothing comes closer than their own size. It ends at the reach. Zero where no fire burns.
fn fire_light(p: vec3f, n: vec3f) -> vec3f {
  let I = frame_fireLight();
  if (I.r <= 0.0) { return vec3f(0.0); }
  let f = frame_fire();
  let d = f.xyz - p;
  let r2 = dot(d, d);
  let reach = f.w * f.w;
  if (r2 >= reach) { return vec3f(0.0); }
  let l = d * inverseSqrt(max(r2, 1e-6));
  let facing = max(dot(n, l) * 0.8 + 0.2, 0.0);
  return I.rgb * facing / (r2 + 0.12) * (1.0 - smoothstep(0.35 * reach, reach, r2));
}

// Haze between the eye and a surface: far things fade into the sky at the horizon. The air glows as
// the horizon does at the same angle from the sun: looking down from high up, straight below the sun
// lies the bright aureole at the horizon, while the ray itself is far from the sun. Taking the horizon
// at the ray's own azimuth drew a bright straight beam across the water there.
fn sky_hazed(skyMap: texture_2d<f32>, smp: sampler, c: vec3f, dist: f32, V: vec3f) -> vec3f {
  let through = exp(-frame_haze().rgb * dist);
  let ray = -V;
  let sun = frame_sun().xyz;
  let level = length(sun.xz);
  var horizon = vec2f(ray.x, ray.z);
  if (level > 1e-3) {
    let toward = sun.xz / level;
    let across = vec2f(-toward.y, toward.x);
    let c0 = clamp(dot(ray, sun) / level, -1.0, 1.0);
    horizon = toward * c0 + across * select(-1.0, 1.0, dot(across, ray.xz) >= 0.0) * sqrt(1.0 - c0 * c0);
  }
  return mix(sky_reflection(skyMap, smp, normalize(vec3f(horizon.x, 0.002, horizon.y)), 0.0), c, through);
}
