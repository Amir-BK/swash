// Stand-in sky for the ocean lab: single scattering plus a crude second order,
// baked into a table over (azimuth from the sun, elevation). Not part of the product.
struct SkyParams { sun: vec3f, haze: f32 }

const LAB_PI = 3.14159265;
const EARTH = 6360000.0;
const TOP = 6440000.0;
const RAYLEIGH = vec3f(5.802e-6, 13.558e-6, 33.1e-6);
const OZONE = vec3f(0.65e-6, 1.881e-6, 0.085e-6);
const SUN_TOP = vec3f(13.2, 12.6, 12.0);

@group(0) @binding(0) var<uniform> S: SkyParams;
@group(0) @binding(1) var skyOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<storage, read_write> sunOut: array<vec4f, 2>;

fn shell(p: vec3f, d: vec3f, radius: f32) -> f32 {
  let b = dot(p, d);
  let c = dot(p, p) - radius * radius;
  let h = b * b - c;
  return select(-b + sqrt(max(h, 0.0)), -1.0, h < 0.0);
}

// x: Rayleigh, y: haze, z: ozone density at a point
fn density(p: vec3f) -> vec3f {
  let h = max(length(p) - EARTH, 0.0);
  return vec3f(exp(-h / 8000.0), exp(-h / 1200.0), max(0.0, 1.0 - abs(h - 25000.0) / 15000.0));
}

fn extinction(d: vec3f) -> vec3f {
  return RAYLEIGH * d.x + vec3f(4.4e-6 * S.haze) * d.y + OZONE * d.z;
}

fn transmittance(p: vec3f, dir: vec3f) -> vec3f {
  let ground = dot(p, dir);
  let closest = length(p - ground * dir);
  if (ground < 0.0 && closest < EARTH) { return vec3f(0.0); }
  let len = shell(p, dir, TOP);
  var depth = vec3f(0.0);
  for (var i = 0; i < 24; i++) {
    let a = (f32(i) + 0.5) / 24.0;
    depth += extinction(density(p + dir * len * a * a)) * 2.0 * a;
  }
  return exp(-depth * len / 24.0);
}

fn scatter(dir: vec3f) -> vec3f {
  let eye = vec3f(0.0, EARTH + 20.0, 0.0);
  let len = shell(eye, dir, TOP);
  let mu = dot(dir, S.sun);
  let ray = 3.0 / (16.0 * LAB_PI) * (1.0 + mu * mu);
  let g = 0.76;
  let mie = 3.0 / (8.0 * LAB_PI) * ((1.0 - g * g) * (1.0 + mu * mu)) / ((2.0 + g * g) * pow(1.0 + g * g - 2.0 * g * mu, 1.5));
  var depth = vec3f(0.0);
  var sum = vec3f(0.0);
  for (var i = 0; i < 64; i++) {
    let a = (f32(i) + 0.5) / 64.0;
    let dt = len * 2.0 * a / 64.0;
    let p = eye + dir * len * a * a;
    let d = density(p);
    let e = extinction(d);
    let through = exp(-(depth + 0.5 * e * dt));
    let sun = transmittance(p, S.sun);
    let s = RAYLEIGH * d.x;
    let m = vec3f(4.0e-6 * S.haze) * d.y;
    // Second order: light scattered once already, from all sides.
    let again = (s + m) * (0.35 / (4.0 * LAB_PI)) * (0.35 + 0.65 * smoothstep(-0.1, 0.5, S.sun.y)) * vec3f(0.8, 0.95, 1.1);
    sum += through * dt * (sun * (s * ray + m * mie) + again * 0.6);
    depth += e * dt;
  }
  return sum * SUN_TOP;
}

@compute @workgroup_size(8, 8)
fn bake(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2f(textureDimensions(skyOut));
  let uv = (vec2f(id.xy) + 0.5) / size;
  let azimuth = uv.x * LAB_PI;
  let elevation = uv.y * uv.y * 0.5 * LAB_PI;
  let flat = normalize(vec2f(S.sun.x, S.sun.z) + vec2f(0.0, 1e-6));
  let side = vec2f(-flat.y, flat.x);
  let h = flat * cos(azimuth) + side * sin(azimuth);
  let dir = vec3f(h.x * cos(elevation), sin(elevation), h.y * cos(elevation));
  textureStore(skyOut, id.xy, vec4f(scatter(dir), 1.0));
}

@compute @workgroup_size(1)
fn lights() {
  let eye = vec3f(0.0, EARTH + 2.0, 0.0);
  sunOut[0] = vec4f(SUN_TOP * transmittance(eye, S.sun), 0.0);
  // Irradiance of the sky on a horizontal plane.
  var sum = vec3f(0.0);
  for (var i = 0; i < 12; i++) {
    for (var j = 0; j < 12; j++) {
      let e = (f32(i) + 0.5) / 12.0 * 0.5 * LAB_PI;
      let a = (f32(j) + 0.5) / 12.0 * 2.0 * LAB_PI;
      sum += scatter(vec3f(cos(a) * cos(e), sin(e), sin(a) * cos(e))) * sin(e) * cos(e);
    }
  }
  sunOut[1] = vec4f(sum * (0.5 * LAB_PI / 12.0) * (2.0 * LAB_PI / 12.0), 0.0);
}
