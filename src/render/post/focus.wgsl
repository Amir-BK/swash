// Depth of field by gathering, the long exposure preview and the photo's mean of sub-frames.
// Method and sources: docs/notes/photo.md.

@group(0) @binding(0) var<uniform> F: FocusParams;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var color: texture_2d<f32>;
@group(0) @binding(3) var depthScene: texture_depth_2d;
@group(0) @binding(4) var depthWater: texture_depth_2d;
@group(0) @binding(5) var prepOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var tilesOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var mipIn: texture_2d<f32>;
@group(0) @binding(8) var mipOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var tilesIn: texture_2d<f32>;
@group(0) @binding(10) var wideOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(11) var prep: texture_2d<f32>;
@group(0) @binding(12) var dst: texture_storage_2d<rgba16float, write>;
@group(0) @binding(13) var history: texture_2d<f32>;
@group(0) @binding(14) var sum: texture_storage_2d<rgba32float, write>;
@group(0) @binding(15) var<storage, read_write> probeOut: array<f32>;

const PI = 3.14159265;
const GOLDEN = 2.39996323;
const TILE = 16u;

// Reversed depth: 1 at the near plane, 0 at the far plane.
fn view_depth(d: f32) -> f32 { return F.near * F.far / (d * (F.far - F.near) + F.near); }

// Signed radius of the circle of confusion in pixels, negative in front of the focus: the thin lens.
fn coc(z: f32) -> f32 { return clamp(F.cocScale * (1.0 - F.focus / max(z, 1e-4)), -F.maxRadius, F.maxRadius); }

// The nearest surface at a pixel of the picture: the opaque scene (with its band) or the water on it.
fn depth_at(i: vec2i) -> f32 {
  let p = clamp(i, vec2i(0), vec2i(textureDimensions(depthWater)) - 1);
  return max(textureLoad(depthScene, p + vec2i(F.sceneOffset), 0), textureLoad(depthWater, p, 0));
}

// Interleaved gradient noise (Jimenez 2014): turns the pattern of taps from pixel to pixel.
fn ign(p: vec2f) -> f32 { return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715)))); }

// ---------------------------------------------------------------------------
// Colour and blur radius per pixel; per tile of 16 x 16 the largest radius in front of the focus
// ---------------------------------------------------------------------------
var<workgroup> tileNear: atomic<u32>;
var<workgroup> tileAll: atomic<u32>;

@compute @workgroup_size(16, 16)
fn prepare(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) li: u32, @builtin(workgroup_id) wg: vec3u) {
  if (li == 0u) {
    atomicStore(&tileNear, 0u);
    atomicStore(&tileAll, 0u);
  }
  workgroupBarrier();
  let size = textureDimensions(color);
  if (all(id.xy < size)) {
    let c = coc(view_depth(depth_at(vec2i(id.xy))));
    let rgb = clamp(textureLoad(color, id.xy, 0).rgb, vec3f(0.0), vec3f(6.0e4));
    textureStore(prepOut, id.xy, vec4f(rgb, c));
    // Positive floats order like their bits.
    atomicMax(&tileNear, bitcast<u32>(max(-c, 0.0)));
    atomicMax(&tileAll, bitcast<u32>(abs(c)));
  }
  workgroupBarrier();
  if (li == 0u) {
    textureStore(tilesOut, wg.xy, vec4f(bitcast<f32>(atomicLoad(&tileNear)), bitcast<f32>(atomicLoad(&tileAll)), 0.0, 1.0));
  }
}

// Half size levels for the wide taps: each tap of a large disc reads the light of its share of the disc,
// so that a glint between two taps is not lost.
@compute @workgroup_size(8, 8)
fn downsample(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(mipOut);
  if (any(id.xy >= size)) { return; }
  let last = vec2i(textureDimensions(mipIn)) - 1;
  let p = vec2i(id.xy) * 2;
  let a = textureLoad(mipIn, min(p, last), 0);
  let b = textureLoad(mipIn, min(p + vec2i(1, 0), last), 0);
  let c = textureLoad(mipIn, min(p + vec2i(0, 1), last), 0);
  let d = textureLoad(mipIn, min(p + vec2i(1, 1), last), 0);
  textureStore(mipOut, id.xy, (a + b + c + d) * 0.25);
}

// The blur in front of the focus spreads over its neighbours: each tile learns the largest near radius that reaches it.
@compute @workgroup_size(8, 8)
fn dilate(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2i(textureDimensions(tilesIn));
  let t = vec2i(id.xy);
  if (any(t >= size)) { return; }
  let k = i32(F.reach);
  var near = 0.0;
  for (var y = -k; y <= k; y++) {
    for (var x = -k; x <= k; x++) {
      let u = t + vec2i(x, y);
      if (any(u < vec2i(0)) || any(u >= size)) { continue; }
      let r = textureLoad(tilesIn, u, 0).r;
      // Pixels between the two tiles: the blur of u reaches t only when it is wider.
      let gap = f32(TILE) * length(max(abs(vec2f(f32(x), f32(y))) - 1.0, vec2f(0.0)));
      if (r > gap) { near = max(near, r); }
    }
  }
  textureStore(wideOut, t, vec4f(near, textureLoad(tilesIn, t, 0).g, 0.0, 1.0));
}

// ---------------------------------------------------------------------------
// Gather. Every tap is a point of the scene whose blur disc may cover this pixel (scatter as gather).
// Taps in front of the pixel count with their own disc and lie over it with the share of the aperture
// they cover, so near blur spreads over a sharp background without a halo. Taps at the same depth or
// behind count only within the pixel's own disc, so a sharp foreground never bleeds into a blurred
// background behind it. Each disc spreads its light evenly: bright points become round bokeh.
// ---------------------------------------------------------------------------
@compute @workgroup_size(8, 8)
fn gather(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(dst);
  if (any(id.xy >= size)) { return; }
  let centre = textureLoad(prep, id.xy, 0);
  let cp = centre.a;
  let rp = abs(cp);
  let reach = textureLoad(tilesIn, id.xy / TILE, 0).r;
  let R = min(max(rp, reach), F.maxRadius);
  if (R < 0.5) {
    textureStore(dst, id.xy, vec4f(centre.rgb, 1.0));
    return;
  }
  let n = clamp(ceil(R * R * 0.45), 8.0, F.taps);
  // Pixels per tap, over pi; the taps of a wide disc read coarser levels that hold their share of light.
  let area = R * R / n;
  let lod = clamp(log2(R * sqrt(PI / n)) - F.lodBias, 0.0, F.levels);
  let inv = 1.0 / vec2f(size);
  let p = vec2f(id.xy) + 0.5;
  let spin = (F.seed + ign(p)) * 6.2831853;
  let own = 1.0 / max(rp * rp, 0.25);
  // The pixel itself covers one pixel, every tap pi * area.
  var back = centre.rgb * own / PI;
  var backW = own / PI;
  var front = vec3f(0.0);
  var frontW = 0.0;
  let margin = max(1.0, 0.12 * rp);
  for (var i = 0.0; i < n; i += 1.0) {
    let r = R * sqrt((i + 0.5) / n);
    let a = i * GOLDEN + spin;
    let s = textureSampleLevel(prep, smp, (p + vec2f(cos(a), sin(a)) * r) * inv, lod);
    let rs = abs(s.a);
    let ahead = clamp((cp - s.a) / margin - 0.5, 0.0, 1.0);
    let wf = ahead * clamp(rs - r + 0.5, 0.0, 1.0) / max(rs * rs, 0.25);
    let wb = (1.0 - ahead) * clamp(rp - r + 0.5, 0.0, 1.0) * own * area;
    front += s.rgb * wf;
    frontW += wf;
    back += s.rgb * wb;
    backW += wb;
  }
  let cover = clamp(frontW * area, 0.0, 1.0);
  let result = mix(back / backW, front / max(frontW, 1e-12), cover);
  textureStore(dst, id.xy, vec4f(result, 1.0));
}

// ---------------------------------------------------------------------------
// Running mean in 32 bit floats: the live preview of a long exposure, and the sub-frames of a photo
// ---------------------------------------------------------------------------
@compute @workgroup_size(8, 8)
fn mean(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(sum))) { return; }
  let now = textureLoad(color, id.xy, 0).rgb;
  let was = textureLoad(history, id.xy, 0).rgb;
  textureStore(sum, id.xy, vec4f(mix(was, now, F.blend), 1.0));
}

// Distance along the view axis to what lies under a pixel, for focusing by click: to the nearest surface,
// and to the opaque scene alone, for a lens that the water surface itself crosses.
@compute @workgroup_size(1)
fn probe() {
  let p = clamp(vec2i(F.probe), vec2i(0), vec2i(textureDimensions(depthWater)) - 1);
  let d = depth_at(p);
  probeOut[0] = view_depth(d);
  probeOut[1] = d;
  probeOut[2] = view_depth(textureLoad(depthScene, p + vec2i(F.sceneOffset), 0));
}
