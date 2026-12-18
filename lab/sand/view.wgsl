// Draws the sand scene. Needs sand.wgsl, noise.wgsl and the View struct.
@group(0) @binding(0) var<uniform> V: View;
@group(0) @binding(1) var sandHeight: texture_2d<f32>;
@group(0) @binding(2) var sandState: texture_2d<f32>;
@group(0) @binding(3) var stampMap: texture_2d<f32>;
@group(0) @binding(4) var linearClamp: sampler;
@group(0) @binding(5) var grainColor: texture_2d<f32>;
@group(0) @binding(6) var grainShape: texture_2d<f32>;
@group(0) @binding(7) var detailColor: texture_2d<f32>;
@group(0) @binding(8) var detailShape: texture_2d<f32>;
@group(0) @binding(9) var noiseMap: texture_2d<f32>;
@group(0) @binding(10) var rippleMap: texture_2d<f32>;
@group(0) @binding(11) var sandSampler: sampler;
@group(0) @binding(12) var<storage, read> stones: array<vec4f>;

fn view_noise(p: vec2f) -> f32 {
  let q = p + 5.588238 * V.frame;
  return fract(52.9829189 * fract(dot(q, vec2f(0.06711056, 0.00583715))));
}

// Clear evening sky: deep blue overhead, pale at the horizon, warm near the sun.
fn view_sky(d: vec3f) -> vec3f {
  let up = max(d.y, 0.0);
  let mu = max(dot(d, V.sun), 0.0);
  let zenith = vec3f(0.062, 0.135, 0.300);
  let horizon = vec3f(0.36, 0.42, 0.50);
  var c = mix(horizon, zenith, pow(up, 0.42));
  c += vec3f(0.50, 0.32, 0.15) * (0.30 * pow(mu, 5.0) + 0.7 * pow(mu, 60.0) + 3.0 * pow(mu, 1500.0));
  return c * V.skyGain;
}
// Irradiance / pi of the same sky, with light from the sunlit beach below.
fn view_ambient(n: vec3f) -> vec3f {
  let side = dot(n.xz, normalize(V.sun.xz));
  let sky = vec3f(0.094, 0.170, 0.315) * (0.5 + 0.5 * n.y) + vec3f(0.060, 0.045, 0.030) * max(side, 0.0);
  let ground = V.sunLight * V.sun.y / sand_PI * vec3f(0.36, 0.25, 0.15) * (0.5 - 0.5 * n.y);
  return (sky + ground) * V.skyGain;
}

struct SandVertex { @builtin(position) clip: vec4f, @location(0) world: vec3f }

// A fan around the viewer whose rings widen with distance.
@vertex fn vsSand(@builtin(vertex_index) vi: u32) -> SandVertex {
  let col = vi % (V.segments + 1u);
  let row = vi / (V.segments + 1u);
  let a = V.yaw + (f32(col) / f32(V.segments) - 0.5) * V.sector;
  let k = log(1.0 + V.far / V.near0);
  let r = V.near0 * (exp(k * f32(row) / f32(V.rings)) - 1.0);
  let xz = V.eye.xz + vec2f(sin(a), cos(a)) * r;
  let y = sand_heightSmooth(sandHeight, linearClamp, xz, V.domain).x;
  var o: SandVertex;
  o.world = vec3f(xz.x, y, xz.y);
  o.clip = V.viewProj * vec4f(o.world, 1.0);
  return o;
}
@fragment fn fsDepth(in: SandVertex) {}

@fragment fn fsSand(in: SandVertex) -> @location(0) vec4f {
  let xz = in.world.xz;
  let dx = dpdx(xz);
  let dy = dpdy(xz);
  let ground = sand_heightSmooth(sandHeight, linearClamp, xz, V.domain);
  let state = sand_stateSmooth(sandState, linearClamp, xz, V.domain);
  let suv = (xz - V.stampCentre) / V.stampSize + 0.5;
  var stamp = vec4f(0.0);
  if (all(suv > vec2f(0.0)) && all(suv < vec2f(1.0))) { stamp = textureSampleGrad(stampMap, sandSampler, suv, dx / V.stampSize, dy / V.stampSize) * V.trails; }
  let v = normalize(V.eye - in.world);

  var P: sand_Point;
  P.xz = xz; P.y = ground.x; P.dx = dx; P.dy = dy;
  P.state = state;
  P.macroSlope = ground.yz;
  P.wind = V.wind;
  P.waves = V.waves;
  P.flavour = sand_rippleFlavour(ground.x, 0.0);
  P.relief = stamp.x;
  P.submerged = smoothstep(0.0, -0.01, ground.x);
  // Light arrives steeper below the surface.
  let sun = select(V.sun, sand_refractedSun(V.sun), ground.x < 0.0);
  P.sun = sun;
  P.eye = v;
  var S = sand_surface(P, grainColor, grainShape, detailColor, detailShape, noiseMap, rippleMap, sandSampler);
  let F = sand_filmAt(noiseMap, sandSampler, xz, dx, dy, state.y * (1.0 - P.submerged), S.height + stamp.x, V.time);
  S = sand_soakMargin(S, F);
  let slope = ground.yz + stamp.yz;
  let n = normalize(vec3f(-slope.x - S.slope.x, 1.0, -slope.y - S.slope.y));

  var shadow = 1.0;
  let jitter = view_noise(in.clip.xy);
  if (V.shadows > 0.5) {
    shadow = sand_sunShadow(sandHeight, linearClamp, xz, ground.x, V.sun, V.domain, 7.0, i32(V.shadowSteps), jitter);
    // Stones and trails live in the stamp map. `shadows` = 2 leaves them out to
    // time sand_sunShadow() alone.
    if (V.shadows < 1.5 && all(suv > vec2f(0.0)) && all(suv < vec2f(1.0))) {
      let dir = normalize(V.sun.xz);
      let climb = V.sun.y / length(V.sun.xz);
      var horizon = -1.0;
      for (var i = 0; i < 12; i++) {
        let t = 0.0025 * pow(1.36, f32(i) + jitter);
        let s = textureSampleLevel(stampMap, sandSampler, suv + dir * t / V.stampSize, 0.0);
        horizon = max(horizon, (max(s.x, s.w) - stamp.x - 0.0006) / t);
      }
      shadow *= 1.0 - smoothstep(climb - 0.03, climb + 0.03, horizon) * V.trails;
    }
  }
  var open = vec4f(1.0, 0.0, 0.0, 0.0);
  if (V.enclosure > 0.5) { open = sand_enclosure(sandHeight, linearClamp, xz, ground.x, V.sun, V.domain, 0.26, jitter); }

  let wall = V.sunLight / sand_PI * sand_DRY * vec3f(0.78, 0.60, 0.44) * open.y;
  let ambient = view_ambient(n);
  let r = reflect(-v, n);
  let blurred = mix(view_ambient(normalize(r + vec3f(0.0, 0.25, 0.0))), view_sky(normalize(vec3f(r.x, max(r.y, 0.02), r.z))), 0.35);
  var c = sand_shade(S, n, v, sun, V.sunLight * shadow, ambient, blurred, open.x);
  c += S.albedo * wall * S.cavity;

  if (F.coverage > 0.0) {
    let fs = ground.yz + stamp.yz * 0.5 + F.slope;
    let fn_ = normalize(vec3f(-fs.x, 1.0, -fs.y));
    let m = reflect(-v, fn_);
    c = sand_shadeFilm(F, c, fn_, v, V.sun, V.sunLight * shadow, view_sky(vec3f(m.x, abs(m.y), m.z)));
  }

  // Ground water stands in the deep holes.
  let pool = V.pool - ground.x;
  if (pool > 0.0 && abs(xz.x) < 1.8 && abs(xz.y) < 1.3) {
    let m = reflect(-v, vec3f(0.0, 1.0, 0.0));
    let f = 0.02 + 0.98 * pow(1.0 - v.y, 5.0);
    let murky = exp(-pool * vec3f(16.0, 22.0, 34.0));
    let edge = smoothstep(0.0, 0.004, pool);
    c = mix(c, c * murky + vec3f(0.035, 0.027, 0.018) * (1.0 - murky) + view_sky(vec3f(m.x, abs(m.y), m.z)) * f, edge);
  }
  // Open sea, crudely: enough to judge ripples on the bed.
  if (V.eye.y < 0.0) {
    let d = length(V.eye - in.world);
    let fog = exp(-d * vec3f(0.42, 0.16, 0.14));
    let down = exp(in.world.y * vec3f(0.55, 0.16, 0.13));
    c = c * fog * down + vec3f(0.05, 0.17, 0.19) * (1.0 - fog);
  } else if (ground.x < 0.0) {
    let f = 0.02 + 0.98 * pow(1.0 - v.y, 5.0);
    let m = reflect(-v, vec3f(0.0, 1.0, 0.0));
    let t = exp(ground.x * 2.2 * vec3f(0.9, 0.40, 0.42));
    c = mix(c, c * t + vec3f(0.03, 0.10, 0.11) * (1.0 - t) + view_sky(m) * f, smoothstep(0.0, -0.012, ground.x));
  }
  if (V.debug > 0.5) {
    var d = vec3f(0.0);
    switch (i32(V.debug)) {
      case 1: { d = S.albedo; }
      case 2: { d = n * 0.5 + 0.5; }
      case 3: { d = vec3f(S.sunlit); }
      case 4: { d = vec3f(S.cavity); }
      case 5: { d = vec3f(S.roughness); }
      case 6: { d = vec3f(shadow); }
      case 7: { d = vec3f(open.x, open.y, 0.0); }
      case 8: { d = vec3f(F.coverage, F.edge, 0.0); }
      case 9: { d = vec3f(0.5 + S.height * 40.0); }
      case 10: { d = state.xyz; }
      // Where the colour measurements may look: under water, ground height + 10 m, wet weight.
      case 12: { d = vec3f(P.submerged, ground.x + 10.0, S.wet); }
      default: { d = vec3f(S.sparkle); }
    }
    return vec4f(d / V.exposure, 2.0);
  }
  return vec4f(c, 1.0);
}

// Cheapest possible fragment stage, the baseline for the timings.
@fragment fn fsFlat(in: SandVertex) -> @location(0) vec4f { return vec4f(in.world * 0.1, 1.0); }

// ---------------------------------------------------------------------------
// Pebbles, only there to judge the trails

struct StoneVertex { @builtin(position) clip: vec4f, @location(0) world: vec3f, @location(1) normal: vec3f, @location(2) @interpolate(flat) id: u32 }

@vertex fn vsStone(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> StoneVertex {
  const N = 24u;
  let quad = vi / 6u;
  var corner = array<vec2u, 6>(vec2u(0, 0), vec2u(1, 0), vec2u(0, 1), vec2u(0, 1), vec2u(1, 0), vec2u(1, 1));
  let g = vec2f(vec2u(quad % N, quad / N) + corner[vi % 6u]) / f32(N);
  let a = g.x * sand_TAU;
  let b = (g.y - 0.5) * sand_PI;
  let s = stones[ii];
  let r = sand_random3(vec2i(i32(ii), 5), 77u);
  var d = vec3f(cos(a) * cos(b), sin(b), sin(a) * cos(b));
  let k = 1.0 + 0.10 * sin(d.x * 4.0 + r.x * 9.0) * cos(d.z * 3.0 + r.y * 9.0) + 0.06 * sin(d.y * 5.0 + d.x * 6.0 + r.z * 9.0);
  let size = vec3f(0.5, 0.36 + 0.12 * r.x, 0.5 * (0.75 + 0.4 * r.y)) * s.z;
  let y = sand_heightSmooth(sandHeight, linearClamp, s.xy, V.domain).x;
  let turn = r.z * 6.0;
  let local = d * k * size;
  let rotated = vec3f(local.x * cos(turn) - local.z * sin(turn), local.y, local.x * sin(turn) + local.z * cos(turn));
  let nl = d / size;
  var o: StoneVertex;
  o.world = vec3f(s.x, y + size.y * 0.35, s.y) + rotated;
  o.normal = normalize(vec3f(nl.x * cos(turn) - nl.z * sin(turn), nl.y, nl.x * sin(turn) + nl.z * cos(turn)));
  o.clip = V.viewProj * vec4f(o.world, 1.0);
  o.id = ii;
  return o;
}
@fragment fn fsStone(in: StoneVertex) -> @location(0) vec4f {
  let r = sand_random3(vec2i(i32(in.id), 5), 78u);
  let n = normalize(in.normal + 0.10 * vec3f(gnoise(in.world.xz * 900.0), 0.0, gnoise(in.world.zy * 900.0)));
  let v = normalize(V.eye - in.world);
  var albedo = mix(vec3f(0.10, 0.095, 0.09), vec3f(0.30, 0.25, 0.19), r.x) * (0.85 + 0.3 * gnoise(in.world.xz * 400.0));
  if (r.y > 0.75) { albedo = vec3f(0.66, 0.62, 0.55); }
  let h = normalize(V.sun + v);
  let nl = max(dot(n, V.sun), 0.0);
  var c = albedo / sand_PI * V.sunLight * nl + albedo * view_ambient(n) + V.sunLight * sand_specular(0.04, 0.35, nl, max(dot(n, v), 0.02), max(dot(n, h), 0.0), max(dot(v, h), 0.0));
  return vec4f(c, 1.0);
}

// ---------------------------------------------------------------------------

@vertex fn vsFull(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fsSky(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let ndc = (p.xy / V.resolution * 2.0 - 1.0) * vec2f(1.0, -1.0);
  let w = V.invViewProj * vec4f(ndc, 0.5, 1.0);
  let d = normalize(w.xyz / w.w - V.eye);
  if (V.eye.y < 0.0) { return vec4f(vec3f(0.05, 0.17, 0.19) * (1.0 + max(d.y, 0.0)), 1.0); }
  return vec4f(view_sky(d), 1.0);
}
