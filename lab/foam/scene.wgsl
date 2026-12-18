// Lab scene: ray-marched swash (pass 1 writes the hit position), then sand, water and foam (pass 2).
// FIELDS_WGSL, the View struct and the foam library are prepended.

@group(0) @binding(0) var<uniform> V: View;
@group(0) @binding(1) var foamField: texture_2d<f32>;
@group(0) @binding(2) var driftField: texture_2d<f32>;
@group(0) @binding(3) var lace: texture_2d<f32>;
@group(0) @binding(4) var raft: texture_2d<f32>;
@group(0) @binding(5) var dome: texture_2d<f32>;
@group(0) @binding(6) var smp: sampler;
@group(0) @binding(7) var clampSmp: sampler;
@group(0) @binding(8) var hits: texture_2d<f32>;
@group(0) @binding(9) var response: texture_2d<f32>;

fn to_uv(p: vec2f) -> vec2f { return (p - ORIGIN) / SPAN; }

fn stone_at(p: vec2f) -> f32 {
  let q = (p - STONE.xy) / STONE.z;
  let wob = 0.14 * (vnoise(p * 17.0) - 0.5) + 0.06 * (vnoise(p * 48.0) - 0.5);
  let r = length(q) + wob;
  return select(-1.0, bed(STONE.xy) + 0.17 * sqrt(max(1.0 - r * r, 0.0)) * (1.0 + wob), r < 1.0);
}

fn sea_level(p: vec2f) -> f32 { return -0.05 + 0.03 * (vnoise(p * 0.5 + V.time * 0.4) + vnoise(p * 1.3 - V.time * 0.6) * 0.5 - 0.75); }

/** Exact depth instead of the one in the cells, for a smooth waterline. Mirrored along the beach like the fields. */
fn water_depth(p: vec2f) -> f32 {
  let u = (p.x - ORIGIN.x) / (2.0 * SPAN);
  return depth_at(vec2f(ORIGIN.x + SPAN * (1.0 - abs(2.0 * fract(u) - 1.0)), p.y), V.time);
}

struct Ground { y: f32, kind: f32 } // 0 sand, 1 water, 2 stone
fn ground(p: vec2f) -> Ground {
  if (V.chart > 0.0) { return Ground(0.0, 1.0); }
  if (p.y < ORIGIN.y + 0.5) { return Ground(sea_level(p), 1.0); }
  let f = textureSampleLevel(foamField, clampSmp, to_uv(p), 0.0);
  let b = bed(p);
  var g = Ground(b + 0.0015 * (vnoise(p * 60.0) - 0.5), 0.0);
  let h = water_depth(p);
  if (h > 0.0005) {
    let chop = 0.006 * (vnoise(p * 3.0 + V.time * 0.7) + vnoise(p * 7.0 - V.time * 0.9) * 0.4 - 0.7) * smoothstep(0.02, 0.1, h);
    g = Ground(b + h + chop + 0.02 * smoothstep(0.9, 1.8, f.x), 1.0);
  }
  let s = stone_at(p);
  if (s > g.y) { g = Ground(s, 2.0); }
  return g;
}

fn view_ray(p: vec2f) -> vec3f {
  let q = (p / V.size * 2.0 - 1.0) * vec2f(V.size.x / V.size.y, -1.0) * V.tanHalf;
  return normalize(V.forward + V.right * q.x + V.up * q.y);
}

@fragment fn fs_trace(@builtin(position) px: vec4f) -> @location(0) vec4f {
  let rd = view_ray(px.xy);
  if (rd.y > -0.002) { return vec4f(0.0, 0.0, 0.0, -1.0); }
  let top = 0.75;
  var t = max((top - V.eye.y) / rd.y, 0.0);
  let end = min((-1.0 - V.eye.y) / rd.y, 45.0);
  let dt = (end - t) / 220.0;
  var prev = t;
  for (var i = 0; i < 220; i++) {
    let p = V.eye + rd * t;
    if (p.y < ground(p.xz).y) {
      var a = prev; var b = t;
      for (var k = 0; k < 9; k++) {
        let m = 0.5 * (a + b);
        let q = V.eye + rd * m;
        if (q.y < ground(q.xz).y) { b = m; } else { a = m; }
      }
      let q = V.eye + rd * b;
      return vec4f(q, ground(q.xz).kind);
    }
    prev = t;
    t += dt;
  }
  return vec4f(V.eye + rd * ((-0.05 - V.eye.y) / rd.y), 1.0);
}

fn sky_radiance(d: vec3f) -> vec3f {
  let up = clamp(d.y, 0.0, 1.0);
  let base = mix(vec3f(0.62, 0.62, 0.60), vec3f(0.13, 0.25, 0.52), pow(up, 0.45)) * V.skyLevel;
  let s = max(dot(d, V.sun), 0.0);
  return base + vec3f(1.0, 0.75, 0.45) * (0.25 * pow(s, 8.0) + 0.9 * pow(s, 120.0)) * V.skyLevel;
}

fn sun_visible(p: vec3f) -> f32 {
  var lit = 1.0;
  for (var i = 1; i <= 40; i++) {
    let s = f32(i * i) * 0.0011;
    let q = p + V.sun * s;
    lit = min(lit, 0.5 + (q.y - ground(q.xz).y) / (0.02 + s * 0.02) * 0.5);
    if (lit <= 0.0) { return 0.0; }
  }
  return smoothstep(0.0, 1.0, lit);
}

// Same tone curve as src/render/post/final.wgsl (AgX), so colours can be judged.
fn tonemap(c: vec3f) -> vec3f {
  let a = mat3x3f(0.842479062253094, 0.0423282422610123, 0.0423756549057051, 0.0784335999999992, 0.878468636469772, 0.0784336, 0.0792237451477643, 0.0791661274605434, 0.879142973793104);
  let b = mat3x3f(1.19687900512017, -0.0528968517574562, -0.0529716355144438, -0.0980208811401368, 1.15190312990417, -0.0980434501171241, -0.0990297440797205, -0.0989611768448433, 1.15107367264116);
  let x = (clamp(log2(max(a * c * V.exposure, vec3f(1e-10))), vec3f(-12.47393), vec3f(4.026069)) + 12.47393) / 16.5;
  let x2 = x * x; let x4 = x2 * x2;
  var y = 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
  let l = dot(y, vec3f(0.2126, 0.7152, 0.0722));
  y = pow(max(y, vec3f(0.0)), vec3f(1.08));
  y = l + (y - l) * 1.12;
  return clamp(b * y, vec3f(0.0), vec3f(1.0));
}

@fragment fn fs_shade(@builtin(position) px: vec4f) -> @location(0) vec4f {
  let hit = textureLoad(hits, vec2i(px.xy), 0);
  let rd = view_ray(px.xy);
  // Footprint from the local tangent plane, so silhouettes do not smear the mip choice.
  let p = hit.xyz;
  let e = 0.02;
  let gx = ground(p.xz + vec2f(e, 0.0)).y - ground(p.xz - vec2f(e, 0.0)).y;
  let gz = ground(p.xz + vec2f(0.0, e)).y - ground(p.xz - vec2f(0.0, e)).y;
  let n = normalize(vec3f(-gx, 2.0 * e, -gz));
  if (hit.w < 0.0) { return vec4f(tonemap(sky_radiance(rd)), 1.0); }
  let dist = length(p - V.eye);
  let rx = view_ray(px.xy + vec2f(1.0, 0.0)); let ry = view_ray(px.xy + vec2f(0.0, 1.0));
  let cosn = min(dot(rd, n), -0.06);
  let hx = V.eye + rx * (dist * cosn / min(dot(rx, n), -0.05));
  let hy = V.eye + ry * (dist * cosn / min(dot(ry, n), -0.05));
  let dx = hx.xz - p.xz; let dy = hy.xz - p.xz;

  let lit = sun_visible(p + n * 0.004);
  let sunE = V.sunE * lit;
  let skyE = V.skyE;
  let nl = max(dot(n, V.sun), 0.0);
  let fine = smoothstep(0.012, 0.002, length(dx) + length(dy));

  // Sand
  let grain = (vnoise(p.xz * 900.0) - 0.5) * 0.22 * fine + (vnoise(p.xz * 60.0) - 0.5) * 0.06 + (vnoise(p.xz * 5.0) - 0.5) * 0.12;
  var field = textureSampleLevel(foamField, clampSmp, to_uv(p.xz), 0.0);
  field.y = water_depth(p.xz);
  if (V.chart > 0.0) { field = vec4f(0.0, 0.05, 0.0, 0.0); }
  if (p.z < ORIGIN.y + 0.5) { field = vec4f(0.0, 2.0, 0.0, 0.0); }
  let wetLine = smoothstep(3.75, 3.2, p.z + 0.25 * sin(p.x * 0.8) + 0.1 * sin(p.x * 2.1));
  var sand = vec3f(0.58, 0.45, 0.30) * (1.0 + grain);
  let wet = max(wetLine * 0.85, smoothstep(0.0, 0.003, field.y));
  sand = mix(sand, sand * vec3f(0.56, 0.49, 0.45), wet);
  var col = sand * 0.31831 * (sunE * nl + skyE * 0.9);
  if (hit.w > 1.5) {
    let st = vnoise(p.xz * 60.0 + p.y * 40.0) * 0.6 + vnoise(p.xz * 170.0) * 0.4;
    let alb = mix(vec3f(0.10, 0.065, 0.04), vec3f(0.32, 0.22, 0.13), smoothstep(0.35, 0.6, st)) * 0.8;
    col = alb * 0.31831 * (sunE * nl + skyE * 0.8);
  }
  if (hit.w > 0.5 && hit.w < 1.5) {
    // Swash carries sand and air: turbid near the beach, clearer outside.
    let absorb = exp(-field.y * vec3f(7.0, 6.6, 6.6));
    let body = mix(vec3f(0.24, 0.21, 0.18), vec3f(0.05, 0.085, 0.07), smoothstep(0.1, 0.6, field.y));
    col = col * absorb * 0.85 + body * (1.0 - absorb) * 0.31831 * (sunE * nl + skyE);
    let rip = vec2f(vnoise(p.xz * 14.0 + V.time) - 0.5, vnoise(p.xz * 14.0 - V.time + 9.0) - 0.5) * 0.05 / (1.0 + dist * 0.15);
    let nw = normalize(n + vec3f(rip.x, 0.0, rip.y));
    let fr = 0.02 + 0.98 * pow(1.0 - clamp(dot(nw, -rd), 0.0, 1.0), 5.0);
    let r = reflect(rd, nw);
    col = col * (1.0 - fr) + sky_radiance(vec3f(r.x, abs(r.y), r.z)) * fr;
  }

  // Foam
  if (V.foam > 0.5 && hit.w < 1.5 && p.z > ORIGIN.y + 0.5) {
    var i = foam_input(foamField, driftField, clampSmp, to_uv(p.xz), f32(textureDimensions(foamField).x) / SPAN, p.xz, V.weightB);
    i.depth = field.y;
    if (V.chart > 0.0) {
      // Controlled conditions: undisturbed pattern, density either constant or a ramp across the frame.
      i.posA = p.xz + V.offset; i.posB = p.xz + V.offset + vec2f(17.3, -9.1);
      i.jacA = mat2x2f(1.0, 0.0, 0.0, 1.0); i.jacB = i.jacA;
      i.depth = 0.05;
      let ramp = 1.7 * smoothstep(1.15, -0.55, p.x - 0.25 * sin(p.z * 2.0));
      i.density = select(V.chart - 1.0, ramp, V.chart < 1.0);
      i.densitySlope = vec2f(0.0);
    }
    i.dx = dx; i.dy = dy;
    i.sun = V.sun;
    i.view = -rd;
    i.time = V.time;
    let f = foam_surface(lace, raft, dome, response, smp, i);
    var light: FoamLight;
    light.sun = V.sun; light.sunE = sunE; light.skyE = skyE;
    let s = foam_shade(f, n, -rd, light);
    col = col * (1.0 - s.w) + s.xyz;
    if (V.debug == 5.0) { return vec4f(col, f.coverage); }
    if (V.debug == 1.0) { return vec4f(vec3f(f.thickness * 0.5), 1.0); }
    if (V.debug == 2.0) { return vec4f(f.white, f.film, f.pit, 1.0); }
    if (V.debug == 3.0) { return vec4f(vec3f(i.density * 0.5), 1.0); }
    if (V.debug == 6.0) { let a = foam_strain(i.jacA); let b = foam_strain(i.jacB); let w = foam_phase_weight(i.weightB, i.xz, a.ratio, b.ratio); return vec4f(log2(mix(a.big, b.big, w)) / 4.0, log2(mix(a.ratio, b.ratio, w)) / 4.0, w * 0.5, 1.0); }
    if (V.debug == 4.0) { return vec4f(fract(i.posA * 5.0), 0.0, 1.0); }
  }
  return vec4f(tonemap(col), 1.0);
}
