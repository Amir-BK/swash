// Lab picture: ray marched sand with detail, water, foam and round stones under a low sun.
// Requires noise.wgsl, sand/sample.wgsl and the View struct.

@group(0) @binding(0) var<uniform> U: View;
@group(0) @binding(1) var heightTex: texture_2d<f32>;
@group(0) @binding(2) var stateTex: texture_2d<f32>;
@group(0) @binding(3) var detailTex: texture_2d<f32>;
@group(0) @binding(4) var groundTex: texture_2d<f32>;
@group(0) @binding(5) var originTex: texture_2d<f32>;
@group(0) @binding(6) var surfTex: texture_2d<f32>;
@group(0) @binding(7) var slopeTex: texture_2d<f32>;
@group(0) @binding(8) var foamTex: texture_2d<f32>;
@group(0) @binding(9) var flowTex: texture_2d<f32>;
@group(0) @binding(10) var driftTex: texture_2d<f32>;
@group(0) @binding(11) var samp: sampler;
@group(0) @binding(12) var<storage, read> stones: array<mat4x4f>; // world to unit sphere

const DOMAIN = 72.0;

fn ground_quick(xz: vec2f, pixel: f32) -> f32 {
  let outside = max(max(abs(xz.x), abs(xz.y)) - 35.5, 0.0);
  return select(sandsim_quick(heightTex, detailTex, samp, xz, DOMAIN, U.window, pixel), -4.0, outside > 0.0);
}
fn water_quick(xz: vec2f) -> vec2f {
  if (max(abs(xz.x), abs(xz.y)) > 35.5) { return vec2f(0.0, 4.0); }
  return textureSampleLevel(surfTex, samp, xz / DOMAIN + 0.5, 0.0).xy;
}

fn sky(d: vec3f) -> vec3f {
  let up = max(d.y, 0.0);
  let s = max(dot(d, U.sun), 0.0);
  return mix(vec3f(0.78, 0.84, 0.92), vec3f(0.24, 0.42, 0.78), pow(up, 0.5)) * 0.9 + vec3f(1.0, 0.72, 0.42) * (0.35 * pow(s, 8.0) + 24.0 * pow(s, 1400.0));
}

// Nearest stone along a ray: (distance, index) or distance -1.
fn hit_stones(o: vec3f, d: vec3f) -> vec2f {
  var best = vec2f(1e9, -1.0);
  for (var i = 0u; i < u32(U.stones); i++) {
    let m = stones[i];
    let p = (m * vec4f(o, 1.0)).xyz;
    let v = (m * vec4f(d, 0.0)).xyz;
    let a = dot(v, v);
    let b = dot(p, v);
    let c = dot(p, p) - 1.0;
    let q = b * b - a * c;
    if (q <= 0.0) { continue; }
    let t = (-b - sqrt(q)) / a;
    if (t > 1e-4 && t < best.x) { best = vec2f(t, f32(i)); }
  }
  return best;
}

fn sunlight(p: vec3f, pixel: f32) -> f32 {
  if (hit_stones(p, U.sun).y >= 0.0) { return 0.0; }
  var lit = 1.0;
  var t = max(0.004, pixel);
  for (var i = 0; i < 56; i++) {
    let q = p + U.sun * t;
    let gap = q.y - ground_quick(q.xz, t * 0.08);
    lit = min(lit, 0.5 + 0.5 * gap / (0.006 * t + 0.0004));
    if (lit <= 0.0 || q.y > 2.2) { break; }
    t += max(0.004, t * 0.09);
  }
  return smoothstep(0.0, 1.0, clamp(lit, 0.0, 1.0));
}

fn ramp(v: f32) -> vec3f { // blue below, white zero, red above
  let a = clamp(abs(v), 0.0, 1.0);
  return mix(vec3f(0.92), select(vec3f(0.05, 0.20, 0.75), vec3f(0.80, 0.10, 0.05), v > 0.0), sqrt(a));
}

@fragment fn fs(@builtin(position) frag: vec4f) -> @location(0) vec4f {
  let s = (frag.xy / U.size * 2.0 - 1.0) * vec2f(U.size.x / U.size.y, -1.0) * U.tanHalf;
  let d = normalize(U.forward + U.right * s.x + U.up * s.y);
  let o = U.eye;
  let angle = 2.0 * U.tanHalf / U.size.y;
  let showWater = U.mode == 0.0;

  // March over the higher of sand and water.
  var t = 0.02;
  var hit = false;
  var last = t;
  for (var i = 0; i < 260; i++) {
    let p = o + d * t;
    var h = ground_quick(p.xz, t * angle);
    if (showWater) {
      let w = water_quick(p.xz);
      if (w.y > 0.0) { h = max(h, w.x); }
    }
    let gap = p.y - h;
    if (gap < 0.0) {
      var a = last;
      var b = t;
      for (var k = 0; k < 8; k++) {
        let m = 0.5 * (a + b);
        let q = o + d * m;
        var hm = ground_quick(q.xz, m * angle);
        if (showWater) {
          let w = water_quick(q.xz);
          if (w.y > 0.0) { hm = max(hm, w.x); }
        }
        if (q.y < hm) { b = m; } else { a = m; }
      }
      t = 0.5 * (a + b);
      hit = true;
      break;
    }
    last = t;
    t += max(gap * 0.42, max(0.0015, t * 0.0035));
    if (t > 120.0) { break; }
  }
  let stone = hit_stones(o, d);
  let exposure = 0.50;
  let sunColor = vec3f(6.4, 4.6, 2.7);
  if (stone.y >= 0.0 && (!hit || stone.x < t)) {
    let p = o + d * stone.x;
    let m = stones[u32(stone.y)];
    let l = (m * vec4f(p, 1.0)).xyz;
    let n = normalize((vec4f(l, 0.0) * m).xyz);
    let tone = 0.12 + 0.06 * gnoise(l.xy * 4.0 + l.z * 3.0);
    let lit = max(dot(n, U.sun), 0.0) * sunlight(p + n * 0.004, stone.x * angle);
    let c = tone * vec3f(1.0, 0.93, 0.85) * (sunColor * lit + vec3f(0.55, 0.75, 1.1) * (0.6 + 0.4 * n.y));
    return vec4f(pow(clamp(c * exposure, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2)), 1.0);
  }
  if (!hit) { return vec4f(pow(clamp(sky(d) * exposure, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2)), 1.0); }

  let p = o + d * t;
  let uv = p.xz / DOMAIN + 0.5;
  let pixel = t * angle / max(-d.y, 0.15);
  let f = sandsim_surface(heightTex, detailTex, samp, p.xz, DOMAIN, U.window, pixel);
  let st = textureSampleLevel(stateTex, samp, uv, 0.0);
  let g = textureSampleLevel(groundTex, samp, uv, 0.0);
  let og = textureSampleLevel(originTex, samp, uv, 0.0);
  let wet = water_quick(p.xz);
  var slope = f.yz;

  // Stand-in for the ripples that the renderer adds.
  let across = p.xz * mat2x2f(0.94, 0.34, -0.34, 0.94);
  let phase = across.x * 52.0 + 2.4 * gnoise(p.xz * 1.7) + 0.9 * gnoise(p.xz * 5.0);
  slope += vec2f(0.94, 0.34) * cos(phase) * 0.16 * max(st.z, 0.0) * smoothstep(0.06, 0.02, pixel);

  let n = normalize(vec3f(-slope.x, 1.0, -slope.y));
  let sand = vec3f(p.x, f.x, p.z);
  let lit = sunlight(sand + n * (0.0015 + pixel * 0.5), pixel);
  let hollow = clamp(1.0 - 2.2 * max(g.y - f.x, 0.0) / 0.3, 0.25, 1.0);
  let grain = 1.0 + 0.10 * (hash21(floor(p.xz * 900.0)) - 0.5) * smoothstep(0.004, 0.001, pixel) + 0.06 * gnoise(p.xz * 60.0) * smoothstep(0.02, 0.005, pixel);
  let damp = smoothstep(0.02, 0.75, st.x);
  var albedo = mix(vec3f(0.50, 0.375, 0.245), vec3f(0.215, 0.130, 0.068), damp) * grain;
  if (U.mode == 1.0) { albedo = vec3f(0.42); }
  var c = albedo * (sunColor * max(dot(n, U.sun), 0.0) * lit + vec3f(0.55, 0.75, 1.1) * hollow * (0.55 + 0.45 * n.y));
  if (U.mode == 0.0) {
    let film = smoothstep(0.35, 0.6, st.y + 0.25 * gnoise(p.xz * 2.3) + 0.15 * gnoise(p.xz * 7.0));
    let fr = 0.02 + 0.98 * pow(1.0 - max(dot(-d, n), 0.0), 5.0);
    c = mix(c, sky(reflect(d, n)), film * fr);
    if (wet.y > 0.0008 && wet.x > f.x) {
      let sl = textureSampleLevel(slopeTex, samp, uv, 0.0).xy;
      let wn = normalize(vec3f(-sl.x, 1.0, -sl.y));
      let path = wet.y * (1.0 + 1.0 / max(-d.y, 0.25));
      let through = exp(-path * vec3f(0.95, 0.30, 0.34));
      var w = c * through + (1.0 - through) * vec3f(0.10, 0.34, 0.36) * 1.6;
      let fw = 0.02 + 0.98 * pow(1.0 - max(dot(-d, wn), 0.0), 5.0);
      w = mix(w, sky(reflect(d, wn)), fw);
      let fo = textureSampleLevel(foamTex, samp, uv, 0.0).x;
      let dr = textureSampleLevel(driftTex, samp, uv, 0.0);
      let q0 = p.xz - dr.xy;
      let q1 = p.xz - dr.zw;
      let lace = mix(0.5 + 0.5 * gnoise(q0 * 7.0) + 0.25 * gnoise(q0 * 21.0), 0.5 + 0.5 * gnoise(q1 * 7.0) + 0.25 * gnoise(q1 * 21.0), U.driftMix);
      let foam = smoothstep(lace - 0.12, lace + 0.12, fo);
      w = mix(w, 0.8 * (sunColor * max(U.sun.y, 0.0) * 1.6 * (0.3 + 0.7 * lit) + vec3f(0.6, 0.8, 1.1)) * 0.75, foam * 0.92);
      c = mix(c, w, smoothstep(0.0006, 0.003, wet.y));
    }
  }
  if (U.mode == 2.0) { c = ramp((f.x - og.x) / U.range) * (0.35 + 1.1 * max(dot(n, U.sun), 0.0) / max(U.sun.y, 0.05) * 0.5) * 1.6; }
  if (U.mode == 3.0) { c = vec3f(st.x, st.x * 0.8, 1.0 - st.x) * 1.5; }
  if (U.mode == 4.0) { c = vec3f(st.y) * 1.6; }
  if (U.mode == 5.0) { c = vec3f(st.w, st.z, 0.1) * 1.6; }
  if (U.mode == 6.0) { c = ramp((g.x - f.x) / 0.3) * 1.6; }
  if (U.mode == 7.0) { c = ramp((f.x - sandsim_spline(heightTex, samp, p.xz, DOMAIN).x) / 0.02) * 1.6; }
  if (U.mode == 8.0) { let v = textureSampleLevel(flowTex, samp, uv, 0.0); c = vec3f(0.5 + 0.4 * v.x, 0.5 + 0.4 * v.y, 0.5) * 1.6; }
  c *= exposure;
  c = c * (1.0 + c * 0.12) / (1.0 + 0.55 * c);
  return vec4f(pow(clamp(c * 1.35, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2)), 1.0);
}
