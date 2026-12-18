// Light on drops. Radiance in 10 klx per steradian, illuminance in 10 klx.

// Sky above, sand or sea below, as a drop sees it.
fn spray_env(d: vec3f, sun: vec3f, illuminance: vec3f, ambient: vec3f, ground: vec3f) -> vec3f {
  let glow = pow(max(dot(d, sun), 0.0), 8.0);
  let sky = ambient / SPRAY_PI * mix(1.45, 0.72, sqrt(max(d.y, 0.0))) + illuminance * 0.05 * glow;
  return mix(ground, sky, smoothstep(-0.03, 0.05, d.y));
}

// Mean radiance of the surroundings over the whole disc of a drop. A drop turns the world upside
// down: looking down at it, the lower rim still shows the sky. The share is a fit to the integral
// over all refracted and mirrored rays (see optics.ts).
fn spray_env_mean(d: vec3f, sun: vec3f, illuminance: vec3f, ambient: vec3f, ground: vec3f) -> vec3f {
  let y = abs(d.y);
  let share = 0.475 + 0.464 * sign(d.y) * (1.0 - pow(1.0 - y, 2.4));
  let up = normalize(vec3f(d.x, max(d.y, 0.0) + 0.12, d.z));
  return spray_env(up, sun, illuminance, ambient, ground) * share + ground * (0.95 - share);
}

// Radiance of milky, bubble filled water: a diffuse ball that also lets some light through.
fn spray_white(d: vec3f, sun: vec3f, illuminance: vec3f, ambient: vec3f) -> vec3f {
  let c = clamp(-dot(d, sun), -1.0, 1.0);
  let a = acos(c);
  let ball = (2.0 / 3.0) * (sin(a) + (SPRAY_PI - a) * c) / SPRAY_PI;
  return 0.82 / SPRAY_PI * (illuminance * (ball + 0.30) + ambient * 0.90);
}

// Matt sand lit by the sun, the sky above and the beach below. `E` is the sun's illuminance that
// arrives; `wrap` above 0 lets light creep round, as it does in a loose cloud of grains. `rough`
// above 0 is a surface of grains that stick out: each of them sees much of the lit beach below as
// well as the sky, so a heap's shaded side takes on the warm colour of the sand around it.
fn spray_sand_light(albedo: vec3f, n: vec3f, sun: vec3f, E: vec3f, ambient: vec3f, ground: vec3f, wrap: f32, rough: f32) -> vec3f {
  let direct = max((dot(n, sun) + wrap) / (1.0 + wrap), 0.0);
  let up = n.y * (1.0 - rough);
  return albedo / SPRAY_PI * (E * direct + ambient * (0.5 + 0.5 * up)) + albedo * ground * (0.5 - 0.5 * up);
}

// The same for a grain too small to show its shape: the mean over the disc of a matt ball.
// Seen against the sun only a thin lit crescent is left. `d` runs from the eye to the grain.
fn spray_grain_light(albedo: vec3f, d: vec3f, sun: vec3f, E: vec3f, ambient: vec3f, ground: vec3f) -> vec3f {
  let c = clamp(-dot(d, sun), -1.0, 1.0);
  let a = acos(c);
  let ball = (2.0 / 3.0) * (sin(a) + (SPRAY_PI - a) * c) / SPRAY_PI;
  let up = -0.667 * d.y;
  return albedo / SPRAY_PI * (E * ball + ambient * (0.5 + 0.5 * up)) + albedo * ground * (0.5 - 0.5 * up);
}

fn spray_fresnel(c: f32) -> f32 {
  let g = sqrt(0.7769 + c * c);
  let a = (g - c) / (g + c);
  let b = (c * (g + c) - 1.0) / (c * (g - c) + 1.0);
  return 0.5 * a * a * (1.0 + b * b);
}

fn spray_spot(c: f32, width: f32) -> f32 {
  // Normalised lobe around the mirror or refraction direction.
  let w = width * width;
  return exp(-2.0 * (1.0 - min(c, 1.0)) / w) / (SPRAY_PI * w);
}

// Where a ray goes that meets a clear ball or column. `n` faces the viewer, `d` runs from the
// eye to the surface. Both refractions bend the ray towards the axis, which turns the picture
// behind the drop upside down.
struct SprayRays { through: vec3f, mirror: vec3f, enter: f32, f: f32 }
fn spray_rays(d: vec3f, n: vec3f) -> SprayRays {
  let c = clamp(-dot(d, n), 0.02, 1.0);
  let s = sqrt(1.0 - c * c);
  let bend = 2.0 * (asin(s) - asin(s / 1.333));
  let side = (n + c * d) / max(s, 1e-4);
  let f = spray_fresnel(c);
  return SprayRays(cos(bend) * d - sin(bend) * side, d + 2.0 * c * n, (1.0 - f) * (1.0 - f), f);
}

// Picture of the sun in a drop. `pixels` is the radius on screen and decides how sharp it can be.
fn spray_glint(r: SprayRays, pixels: f32, sun: vec3f) -> f32 {
  return r.enter * min(spray_spot(dot(r.through, sun), 0.10 + 0.62 / pixels), 30.0)
       + r.f * min(spray_spot(dot(r.mirror, sun), 0.06 + 1.1 / pixels), 60.0);
}
