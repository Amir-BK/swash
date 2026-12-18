// How to read the sand surface. Plain functions without bindings, usable in
// compute, raw pipelines and three.js materials.
//
// height  Sand.height.read, r32float, covers `domain` metres centred on the origin
// detail  Sand.detail.texture, r32float with mips: metres to add to the spline
//         surface of `height`. It repeats every `window.z` metres and is valid
//         around window.xy; the fade is applied here.
// samp    linear filter, linear mip filter, address mode repeat
// window  Sand.detail.window: centre x, centre z, size in metres, texels per side
// pixel   size of a pixel on the sand in metres, selects the mip level
//
// Slopes are (dh/dx, dh/dz); the normal is normalize(vec3f(-slope.x, 1.0, -slope.y)).

// Cubic B-spline through the grid: (height, dh/dx, dh/dz). Four gathers, exact weights.
fn sandsim_spline(height: texture_2d<f32>, samp: sampler, xz: vec2f, domain: f32) -> vec3f {
  let n = vec2f(textureDimensions(height));
  let p = (xz / domain + 0.5) * n - 0.5;
  let i = floor(p);
  let f = p - i;
  let g = 1.0 - f;
  let w0 = g * g * g / 6.0;
  let w3 = f * f * f / 6.0;
  let w1 = 2.0 / 3.0 - 0.5 * f * f * (2.0 - f);
  let w2 = 1.0 - w0 - w1 - w3;
  let d0 = -0.5 * g * g;
  let d3 = 0.5 * f * f;
  let d1 = 1.5 * f * f - 2.0 * f;
  let d2 = -d0 - d1 - d3;
  // A gather returns the texels (0,1) (1,1) (1,0) (0,0) around its position.
  let a = textureGather(0, height, samp, i / n);
  let b = textureGather(0, height, samp, (i + vec2f(2.0, 0.0)) / n);
  let c = textureGather(0, height, samp, (i + vec2f(0.0, 2.0)) / n);
  let d = textureGather(0, height, samp, (i + 2.0) / n);
  let r0 = vec4f(a.w, a.z, b.w, b.z);
  let r1 = vec4f(a.x, a.y, b.x, b.y);
  let r2 = vec4f(c.w, c.z, d.w, d.z);
  let r3 = vec4f(c.x, c.y, d.x, d.y);
  let wx = vec4f(w0.x, w1.x, w2.x, w3.x);
  let dx = vec4f(d0.x, d1.x, d2.x, d3.x);
  let row = vec4f(dot(r0, wx), dot(r1, wx), dot(r2, wx), dot(r3, wx));
  let rowd = vec4f(dot(r0, dx), dot(r1, dx), dot(r2, dx), dot(r3, dx));
  let wy = vec4f(w0.y, w1.y, w2.y, w3.y);
  let dy = vec4f(d0.y, d1.y, d2.y, d3.y);
  return vec3f(dot(row, wy), vec2f(dot(rowd, wy), dot(row, dy)) * n / domain);
}

// Weight of the detail: 1 around the visitor, 0 at the edge of the window.
fn sandsim_fade(xz: vec2f, window: vec4f) -> f32 {
  let e = abs(xz - window.xy) / window.z;
  return 1.0 - smoothstep(0.40, 0.485, max(e.x, e.y));
}

// Fine relief: (offset, dh/dx, dh/dz), faded out at the edge of the window.
fn sandsim_relief(detail: texture_2d<f32>, samp: sampler, xz: vec2f, window: vec4f, pixel: f32) -> vec3f {
  let fade = sandsim_fade(xz, window);
  if (fade <= 0.0) { return vec3f(0.0); }
  let texel = window.z / window.w;
  let lod = clamp(log2(max(pixel, texel) / texel), 0.0, f32(textureNumLevels(detail)) - 1.0);
  let e = 0.5 * texel * exp2(lod);
  // Four taps, half a texel off: the mean is smooth, the differences are the slope.
  let a = textureSampleLevel(detail, samp, (xz + vec2f(-e, -e)) / window.z, lod).x;
  let b = textureSampleLevel(detail, samp, (xz + vec2f(e, -e)) / window.z, lod).x;
  let c = textureSampleLevel(detail, samp, (xz + vec2f(-e, e)) / window.z, lod).x;
  let d = textureSampleLevel(detail, samp, (xz + vec2f(e, e)) / window.z, lod).x;
  return fade * vec3f(0.25 * (a + b + c + d), 0.5 * vec2f(b + d - a - c, c + d - a - b) / (2.0 * e));
}

// Complete surface: (height, dh/dx, dh/dz).
fn sandsim_surface(height: texture_2d<f32>, detail: texture_2d<f32>, samp: sampler, xz: vec2f, domain: f32, window: vec4f, pixel: f32) -> vec3f {
  return sandsim_spline(height, samp, xz, domain) + sandsim_relief(detail, samp, xz, window, pixel);
}
fn sandsim_height(height: texture_2d<f32>, detail: texture_2d<f32>, samp: sampler, xz: vec2f, domain: f32, window: vec4f, pixel: f32) -> f32 {
  return sandsim_surface(height, detail, samp, xz, domain, window, pixel).x;
}
fn sandsim_slope(height: texture_2d<f32>, detail: texture_2d<f32>, samp: sampler, xz: vec2f, domain: f32, window: vec4f, pixel: f32) -> vec2f {
  return sandsim_surface(height, detail, samp, xz, domain, window, pixel).yz;
}

// Height of the B-spline alone in four filtered taps. The filter hardware rounds
// positions to 1/256 cell, good to a tenth of a millimetre.
fn sandsim_splineQuick(height: texture_2d<f32>, samp: sampler, xz: vec2f, domain: f32) -> f32 {
  let n = vec2f(textureDimensions(height));
  let p = (xz / domain + 0.5) * n - 0.5;
  let i = floor(p);
  let f = p - i;
  let g = 1.0 - f;
  let w0 = g * g * g / 6.0;
  let w3 = f * f * f / 6.0;
  let w1 = 2.0 / 3.0 - 0.5 * f * f * (2.0 - f);
  let s0 = w0 + w1;
  let s1 = 1.0 - s0;
  let a = (i - 0.5 + w1 / s0) / n;
  let b = (i + 1.5 + w3 / s1) / n;
  return (textureSampleLevel(height, samp, a, 0.0).x * s0.x + textureSampleLevel(height, samp, vec2f(b.x, a.y), 0.0).x * s1.x) * s0.y
       + (textureSampleLevel(height, samp, vec2f(a.x, b.y), 0.0).x * s0.x + textureSampleLevel(height, samp, b, 0.0).x * s1.x) * s1.y;
}

// Height alone in five taps, for marching towards the sun or along a view ray.
fn sandsim_quick(height: texture_2d<f32>, detail: texture_2d<f32>, samp: sampler, xz: vec2f, domain: f32, window: vec4f, pixel: f32) -> f32 {
  let h = sandsim_splineQuick(height, samp, xz, domain);
  let fade = sandsim_fade(xz, window);
  if (fade <= 0.0) { return h; }
  let texel = window.z / window.w;
  let lod = clamp(log2(max(pixel, texel) / texel), 0.0, f32(textureNumLevels(detail)) - 1.0);
  return h + fade * textureSampleLevel(detail, samp, xz / window.z, lod).x;
}
