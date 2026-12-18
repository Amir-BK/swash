// Final image on the canvas: bloom, lens, tone curve, dither. The sharpening runs before, in sharpen.wgsl.
// In the photo mode also white balance, natural vignetting, colour fringes, sensor noise and the frame.
@group(0) @binding(0) var<uniform> P: PostParams;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var image: texture_2d<f32>;
@group(0) @binding(3) var bloom: texture_2d<f32>;
@group(0) @binding(4) var<storage, read> E: array<f32>;

fn luma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }
fn hash(p: vec2f) -> f32 { var q = fract(vec3f(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }

// PCG3D (Jarzynski and Olano 2020): independent random numbers per pixel and frame.
fn pcg3(seed: vec3u) -> vec3u {
  var v = seed * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> vec3u(16u);
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
fn gauss2(u: vec2f) -> vec2f {
  let r = sqrt(-2.0 * log(max(u.x, 1e-7)));
  return r * vec2f(cos(6.2831853 * u.y), sin(6.2831853 * u.y));
}

// AgX after Troy Sobotka, polynomial fit of the sigmoid by Benjamin Wrensch.
fn agx_curve(x: vec3f) -> vec3f {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
fn agx(c: vec3f) -> vec3f {
  let a = mat3x3f(0.842479062253094, 0.0423282422610123, 0.0423756549057051, 0.0784335999999992, 0.878468636469772, 0.0784336, 0.0792237451477643, 0.0791661274605434, 0.879142973793104);
  let b = mat3x3f(1.19687900512017, -0.0528968517574562, -0.0529716355144438, -0.0980208811401368, 1.15190312990417, -0.0980434501171241, -0.0990297440797205, -0.0989611768448433, 1.15107367264116);
  let v = clamp(log2(max(a * c, vec3f(1e-10))), vec3f(-12.47393), vec3f(4.026069));
  var y = agx_curve((v + 12.47393) / 16.5);
  // Look: a little more contrast and colour than the neutral rendition.
  let l = luma(y);
  y = pow(max(y, vec3f(0.0)), vec3f(P.contrast));
  y = l + (y - l) * P.saturation;
  return max(b * y, vec3f(0.0)); // display encoded
}

fn tap(uv: vec2f) -> vec3f { return textureSampleLevel(image, smp, uv, 0.0).rgb; }

// Photon shot noise and read noise of the sensor (Poisson-Gaussian, Foi et al. 2008). `c` is the exposed
// signal, 1 = a full pixel; P.well electrons fill a pixel of the picture at ISO 100, fewer at higher ISO.
fn sensor(c: vec3f, pos: vec2f, iso: f32) -> vec3f {
  let full = P.well * 100.0 / iso;
  let sigma = sqrt(max(c, vec3f(0.0)) * full + P.readNoise) / full;
  let h = pcg3(vec3u(vec2u(pos), u32(fract(P.time * 0.37) * 4096.0) + 7u));
  let g = pcg3(h ^ vec3u(0x9e3779b9u));
  let u = vec4f(vec2f(h.xy), vec2f(g.xy)) / 4294967296.0;
  let a = gauss2(u.xy);
  let b = gauss2(u.zw);
  // Demosaicing ties the channels together: part of the noise is common to all three.
  let n = 0.6 * vec3f(a.x) + 0.8 * vec3f(a.y, b.x, b.y);
  return c + sigma * n;
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let size = P.outSize;
  let uv = pos.xy / size;
  var c = tap(uv);
  let photo = P.photo != 0u;
  if (photo && P.aberration != 0.0) {
    // Lateral chromatic aberration: the red image a little larger, the blue one smaller, about the middle of the
    // frame. Red is read nearer the middle, so a point of the scene shows in red further out, and blue the other way.
    let middle = P.frame.xy + 0.5 * P.frame.zw;
    let d = uv - middle;
    c = vec3f(tap(middle + d * (1.0 - P.aberration)).r, c.g, tap(middle + d * (1.0 + P.aberration)).b);
  }
  // `image` comes sharpened from sharpen.wgsl unless the setting is 0 or this is a photo.
  let k = E[1];
  let b = textureSampleLevel(bloom, smp, uv, 0.0).rgb;
  c = mix(c, b, P.bloom);

  // Position in the frame, -0.5..0.5 across.
  let f = (uv - P.frame.xy) / P.frame.zw - 0.5;
  // The camera's white balance in the photo mode, the grade of the place (Post.grade) always.
  c = max(mat3x3f(P.balance0.xyz, P.balance1.xyz, P.balance2.xyz) * c, vec3f(0.0));
  if (photo) {
    // Natural vignetting, cos^4 of the angle off the axis; the 36 mm of the sensor span the width of the frame.
    let aspect = P.frame.z * size.x / (P.frame.w * size.y);
    let tangent = vec2f(f.x, f.y / aspect) * 2.0 * P.tanHalf;
    let cos2 = 1.0 / (1.0 + dot(tangent, tangent));
    c *= mix(1.0, cos2 * cos2, P.vignette);
  } else {
    let q = (uv - 0.5) * vec2f(size.x / size.y, 1.0);
    c *= 1.0 - P.vignette * smoothstep(0.35, 1.15, length(q));
  }
  c *= k;
  if (photo && E[3] > 0.0) { c = sensor(c, pos.xy, E[3]); }

  var o = agx(c);
  let n = hash(pos.xy + fract(P.time) * 91.7) + hash(pos.yx * 1.7 + 13.1 + fract(P.time) * 47.3) - 1.0;
  o += n * (0.5 / 255.0 + P.grain * (1.0 - 0.6 * luma(o)));
  if (photo) {
    let inside = all(abs(f) <= vec2f(0.5));
    if (!inside) { o *= P.outside; }
    else if (P.grid != 0u) {
      // Thirds, one pixel wide, light with a faint dark edge so that they read on sand and on sky.
      let span = P.frame.zw * size;
      let third = min(abs(f + 1.0 / 6.0), abs(f - 1.0 / 6.0)) * span;
      let line = max(1.0 - smoothstep(0.5, 1.1, third.x), 1.0 - smoothstep(0.5, 1.1, third.y));
      let edge = max(1.0 - smoothstep(1.1, 2.2, third.x), 1.0 - smoothstep(1.1, 2.2, third.y));
      o = mix(o, vec3f(0.0), 0.16 * max(edge - line, 0.0));
      o = mix(o, vec3f(1.0), 0.42 * line);
    }
  }
  return vec4f(clamp(o, vec3f(0.0), vec3f(1.0)), 1.0);
}
