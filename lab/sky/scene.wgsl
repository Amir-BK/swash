// Test scene for the sky: calm water, three probe spheres, everything ray traced per pixel.
// Compiled behind the LabView struct and src/shaders/sky.wgsl.
@group(0) @binding(0) var<uniform> V: LabView;
@group(0) @binding(1) var view: texture_2d<f32>;
@group(0) @binding(2) var reflection: texture_2d<f32>;
@group(0) @binding(3) var data: texture_2d<f32>;
@group(0) @binding(4) var cirrus: texture_2d<f32>;
@group(0) @binding(5) var smp: sampler;
@group(0) @binding(6) var cirrusSmp: sampler;
@group(0) @binding(7) var<uniform> ambient: array<vec4f, 9>;

struct Hit { t: f32, normal: vec3f, id: i32 }

fn sphere(origin: vec3f, dir: vec3f, centre: vec3f, radius: f32) -> f32 {
  let o = origin - centre;
  let b = dot(o, dir);
  let d = b * b - dot(o, o) + radius * radius;
  if (d < 0.0) { return -1.0; }
  return -b - sqrt(d);
}

fn centre_of(i: i32) -> vec3f { return V.probes.xyz + V.right.xyz * (f32(i) - 1.0) * V.probes.w * 2.35; }

fn trace(origin: vec3f, dir: vec3f) -> Hit {
  var hit = Hit(1e9, vec3f(0.0), -1);
  if (dir.y < 0.0) { hit = Hit(-origin.y / dir.y, vec3f(0.0, 1.0, 0.0), 3); }
  if (V.probes.w > 0.0) {
    for (var i = 0; i < 3; i++) {
      let t = sphere(origin, dir, centre_of(i), V.probes.w);
      if (t > 1e-3 && t < hit.t) { hit = Hit(t, normalize(origin + dir * t - centre_of(i)), i); }
    }
  }
  return hit;
}

fn fresnel(c: f32, ior: f32) -> f32 {
  let g = sqrt(ior * ior - 1.0 + c * c);
  let a = (g - c) / (g + c);
  let b = (c * (g + c) - 1.0) / (c * (g - c) + 1.0);
  return 0.5 * a * a * (1.0 + b * b);
}

// Sun or moon on a rough surface: GGX with the height correlated Smith term.
fn highlight(n: vec3f, v: vec3f, l: vec3f, f0: vec3f, roughness: f32, light: vec3f) -> vec3f {
  let h = normalize(v + l);
  let nl = max(dot(n, l), 0.0);
  let nv = max(dot(n, v), 1e-4);
  let a2 = pow(max(roughness, 0.045), 4.0);
  let nh = max(dot(n, h), 0.0);
  let d = nh * nh * (a2 - 1.0) + 1.0;
  let D = a2 / (SKY_PI * d * d);
  let G = 0.5 / (nl * sqrt(nv * nv * (1.0 - a2) + a2) + nv * sqrt(nl * nl * (1.0 - a2) + a2));
  return light * nl * D * G * (f0 + (1.0 - f0) * pow(1.0 - max(dot(v, h), 0.0), 5.0));
}

fn lights(n: vec3f) -> vec3f {
  return sky_sun_illuminance(data) * max(dot(n, sky_sun_direction(data)), 0.0) + sky_moon_illuminance(data) * max(dot(n, sky_moon_direction(data)), 0.0);
}

fn background(dir: vec3f, pixelAngle: f32) -> vec3f {
  return sky_background(view, cirrus, data, smp, cirrusSmp, dir, pixelAngle) + sky_sun(cirrus, data, cirrusSmp, dir, pixelAngle);
}

// Calm sea: mirror image of the sky, a little light from below, haze over distance.
fn sea(p: vec3f, dir: vec3f, t: f32) -> vec3f {
  let n = vec3f(0.0, 1.0, 0.0);
  let f = fresnel(max(-dir.y, 0.0), 1.333);
  let mirrored = reflect(dir, n);
  let up = sky_irradiance(n, data) + lights(n);
  var c = vec3f(0.014, 0.052, 0.058) * up / SKY_PI * (1.0 - f);
  if (V.roughness > 0.0) {
    c += f * sky_reflection(reflection, smp, mirrored, V.roughness);
    c += highlight(n, -dir, sky_sun_direction(data), vec3f(0.02), V.roughness, sky_sun_illuminance(data));
    c += highlight(n, -dir, sky_moon_direction(data), vec3f(0.02), V.roughness, sky_moon_illuminance(data));
  } else {
    var seen = sky_reflection(reflection, smp, mirrored, 0.0) + sky_sun(cirrus, data, cirrusSmp, mirrored, V.pixelAngle);
    let hit = trace(p, mirrored);
    if (hit.id >= 0 && hit.id < 3) { seen = probe(p + mirrored * hit.t, mirrored, hit, false); }
    c += f * seen;
  }
  return sky_aerial_apply(view, smp, data, c, t, dir);
}

// White diffuse, rough metal, mirror.
fn probe(p: vec3f, dir: vec3f, hit: Hit, deep: bool) -> vec3f {
  let n = hit.normal;
  if (hit.id == 0) {
    var direct = lights(n);
    let towards = trace(p + n * 1e-3, sky_sun_direction(data));
    if (towards.id >= 0 && towards.id < 3) { direct = sky_moon_illuminance(data) * max(dot(n, sky_moon_direction(data)), 0.0); }
    return 0.8 / SKY_PI * (direct + sky_irradiance_sh(n, ambient));
  }
  let mirrored = reflect(dir, n);
  let metal = vec3f(0.95, 0.93, 0.90);
  // Looking down, the mirror shows the sea of this scene instead of the stand-in of the reflection map.
  if (hit.id == 2 && mirrored.y < 0.0) {
    let up = vec3f(0.0, 1.0, 0.0);
    let f = fresnel(-mirrored.y, 1.333);
    let body = vec3f(0.014, 0.052, 0.058) * (sky_irradiance(up, data) + lights(up)) / SKY_PI;
    return metal * mix(body, sky_reflection(reflection, smp, reflect(mirrored, up), 0.0), f);
  }
  if (hit.id == 1) {
    let w = sky_specular_weight(metal, 0.2, dot(n, -dir));
    return w * sky_reflection(reflection, smp, mirrored, 0.2)
      + highlight(n, -dir, sky_sun_direction(data), metal, 0.2, sky_sun_illuminance(data))
      + highlight(n, -dir, sky_moon_direction(data), metal, 0.2, sky_moon_illuminance(data));
  }
  return metal * (sky_reflection(reflection, smp, mirrored, 0.0) + sky_sun(cirrus, data, cirrusSmp, mirrored, V.pixelAngle * 2.0));
}

fn radiance(pixel: vec2f) -> vec3f {
  let ndc = (pixel * V.invSize * 2.0 - 1.0) * vec2f(V.tanHalf * V.aspect, -V.tanHalf);
  let dir = normalize(V.forward.xyz + V.right.xyz * ndc.x + V.up.xyz * ndc.y);
  if (V.mirrorOnly > 0.0) { return sky_reflection(reflection, smp, dir, V.roughness); }
  let eye = vec3f(0.0, V.eyeHeight, 0.0);
  let hit = trace(eye, dir);
  if (hit.id < 0) { return background(dir, V.pixelAngle); }
  let p = eye + dir * hit.t;
  if (hit.id == 3) { return sea(p, dir, hit.t); }
  return probe(p, dir, hit, true);
}

@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  // Four samples keep sphere rims and the horizon clean.
  var sum = vec3f(0.0);
  for (var i = 0; i < 4; i++) {
    let o = vec2f(f32(i & 1) * 0.5 + f32(i >> 1u) * 0.25, f32(i >> 1u) * 0.5 + f32(i & 1) * -0.25) - vec2f(0.375, 0.125);
    sum += radiance(p.xy - V.origin + o);
  }
  return vec4f(sum * 0.25, 1.0);
}
