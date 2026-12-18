// Lighting shared by everything solid that is not sand: stones, shells, wood, the ball.
// Requires frame, common, shadow, caustic, noise and sand libraries.
struct Solid {
  albedo: vec3f,
  normal: vec3f,
  roughness: f32,
  f0: f32,
  occlusion: f32,
}

/** 1 below the line up to which the object got wet, with a ragged edge. `outward`: geometric normal. */
fn solid_wetness(foam: texture_2d<f32>, smp: sampler, p: vec3f, outward: vec3f) -> f32 {
  // Look a little outside of the object, where the water is.
  let line = textureSampleLevel(foam, smp, domain_uv(p.xz + outward.xz * 0.12), 0.0).w;
  let ragged = 0.035 * gnoise(vec2f(p.x + p.z, p.y) * 9.0) + 0.02 * gnoise(vec2f(p.x - p.z, p.y) * 31.0);
  return smoothstep(0.05, -0.03, p.y - line + ragged) * domain_mask(p.xz);
}

fn solid_light(heights: texture_2d<f32>, surf: texture_2d<f32>, foam: texture_2d<f32>, caustics: texture_2d<f32>, shadowMap: texture_depth_2d_array, occlusion: texture_2d<f32>, skyMap: texture_2d<f32>, smp: sampler,
    s: Solid, p: vec3f, outward: vec3f, noise: f32) -> vec3f {
  let sun = frame_sun().xyz;
  let E = frame_sunLight().rgb;
  let V = normalize(frame_eye().xyz - p);
  let N = s.normal;
  let light = water_light(surf, foam, caustics, smp, p);
  let facing = smoothstep(-0.02, 0.12, dot(outward, sun));
  let cloud = frame_cloud(p);
  var vis = 0.0;
  if (facing > 0.0 && cloud > 0.0 && max(E.r, max(E.g, E.b)) > 1e-5) {
    vis = shadow_sun(shadowMap, frame_shadow0(), frame_shadow1(), frame_shadow().xy, p, outward, noise) * facing * cloud;
  }
  let under = smoothstep(0.0, 0.02, light.depth);
  let flat = normalize(vec3f(sun.x, 1.333 * sqrt(max(1.0 - (1.0 - sun.y * sun.y) / 1.777, 0.0)), sun.z));
  let L = normalize(mix(sun, flat, under));
  let nl = max(dot(N, L), 0.0);

  // The beach hides the lower part of the sky and throws warm light back.
  let above = p.y - bed_height(heights, smp, p.xz + outward.xz * 0.1);
  let foot = textureSampleLevel(occlusion, smp, domain_uv(p.xz + outward.xz * 0.1), 0.0).x;
  let open = s.occlusion * mix(0.2 + 0.8 * foot * foot, 1.0, smoothstep(-0.02, 0.45, above));
  let down = 0.5 - 0.5 * N.y;
  let ground = vec3f(0.36, 0.27, 0.18) * (E * max(sun.y, 0.0) * 0.6 + frame_ambient(vec3f(0.0, 1.0, 0.0))) * down * (1.0 - 0.6 * under);
  let ambient = (frame_ambient(N) * (1.0 - 0.5 * down) + ground) * open;
  var c = s.albedo / 3.14159 * (E * light.sun * vis * nl + ambient * light.sky + fire_light(p, N) * s.occlusion * (1.0 - under));

  // Highlights vanish under water, where stone and surroundings have a similar refractive index.
  let f0 = s.f0 * (1.0 - 0.93 * under);
  let H = normalize(V + sun);
  let a = max(s.roughness * s.roughness, 0.003);
  let nv = max(dot(N, V), 0.04);
  let nls = max(dot(N, sun), 0.0);
  let k = 0.5 * a;
  let visibility = 0.25 / ((nls * (1.0 - k) + k) * (nv * (1.0 - k) + k));
  let fh = f0 + (1.0 - f0) * pow(1.0 - max(dot(V, H), 0.0), 5.0) * step(0.0001, f0);
  c += E * light.sun * vis * nls * ggx(max(dot(N, H), 0.0), a) * visibility * fh;
  let R = reflect(-V, N);
  let grazing = pow(1.0 - nv, 5.0) * (1.0 - s.roughness) * (1.0 - s.roughness);
  let sky = sky_reflection(skyMap, smp, normalize(vec3f(R.x, max(R.y, 0.02), R.z)), s.roughness);
  let seen = mix(ground / 3.14159, sky, smoothstep(-0.25, 0.15, R.y));
  c += seen * (f0 + (1.0 - f0) * grazing * (1.0 - under)) * open * mix(1.0, 0.25, under);
  return c;
}
