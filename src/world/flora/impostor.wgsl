// Octahedral impostors of the plants (Impostors.ts), as engines draw far trees (Ryan Brucks' ImpostorBaker in Unreal,
// Fortnite): every plant is baked once at load from IMP_N x IMP_N directions over the upper hemisphere, laid out as a
// hemi-octahedron, into one atlas per plant. Far off a plant is one quad facing the eye that blends the three frames
// nearest to the view. No bindings and no frame globals: the bake, the materials and the shadow pass share it.
//
// Atlas, one array layer per plant, frames of IMP_FRAME texels side by side:
//   albedo  rgb albedo times tint, a coverage
//   data    rgb normal in the frame (0..1, z towards the eye), not normalised: filtered over leaves that face different
//           ways it comes out shorter, which the lighting reads as roughness (Toksvig); a depth 0..1 over the
//           frame's sphere (0 nearest to the eye)
//   leaf    1 leaf, 0 bark
// Where a texel is not covered, colour and data are those round it (Impostors.ts fills them).
// A frame looks at the plant's centre (species s0.xyz) orthographically; it holds the sphere of radius s3.w round it.

const IMP_N = 8u;
const IMP_FRAME = 128.0;

/** Upper hemisphere (y >= 0) to 0..1 square, hemi-octahedral. */
fn imp_encode(d: vec3f) -> vec2f {
  let v = d / (abs(d.x) + abs(d.y) + abs(d.z));
  return vec2f(v.x + v.z, v.x - v.z) * 0.5 + 0.5;
}

fn imp_decode(g: vec2f) -> vec3f {
  let e = g * 2.0 - 1.0;
  let o = vec2f(e.x + e.y, e.x - e.y) * 0.5;
  return normalize(vec3f(o.x, max(1.0 - abs(o.x) - abs(o.y), 0.0), o.y));
}

/** The direction of frame (i, j) of the grid: from the plant towards the eye. */
fn imp_dir(f: vec2u) -> vec3f { return imp_decode(vec2f(f) / f32(IMP_N - 1u)); }

/** Right, up and towards the eye of a frame looking along -d. */
fn imp_basis(d: vec3f) -> mat3x3f {
  let up = select(vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, -1.0), d.y > 0.999);
  let r = normalize(cross(up, d));
  return mat3x3f(r, cross(d, r), d);
}

struct imp_Frames {
  /** Grid cells of the three frames, packed as i + j * IMP_N. */
  ids: vec3u,
  weights: vec3f,
}

/** The three frames round a view direction in the plant's own space and their weights (a triangle of the grid). */
fn imp_frames(view: vec3f) -> imp_Frames {
  let g = imp_encode(normalize(vec3f(view.x, max(view.y, 0.0), view.z))) * f32(IMP_N - 1u);
  let f = clamp(floor(g), vec2f(0.0), vec2f(f32(IMP_N - 2u)));
  let t = g - f;
  let c = vec2u(f);
  var o: imp_Frames;
  if (t.x + t.y <= 1.0) {
    o.ids = vec3u(c.x + c.y * IMP_N, c.x + 1u + c.y * IMP_N, c.x + (c.y + 1u) * IMP_N);
    o.weights = vec3f(1.0 - t.x - t.y, t.x, t.y);
  } else {
    o.ids = vec3u(c.x + 1u + (c.y + 1u) * IMP_N, c.x + (c.y + 1u) * IMP_N, c.x + 1u + c.y * IMP_N);
    o.weights = vec3f(t.x + t.y - 1.0, 1.0 - t.x, 1.0 - t.y);
  }
  return o;
}

/** The one frame nearest to a direction (shadows). */
fn imp_nearest(view: vec3f) -> u32 {
  let c = vec2u(round(imp_encode(normalize(vec3f(view.x, max(view.y, 0.0), view.z))) * f32(IMP_N - 1u)));
  return c.x + c.y * IMP_N;
}

fn imp_cell(id: u32) -> vec2u { return vec2u(id % IMP_N, id / IMP_N); }

/** 0..1 within a frame of a point at `o` from the centre (plant space), frame radius `r`. */
fn imp_local(o: vec3f, basis: mat3x3f, r: f32) -> vec2f {
  return vec2f(dot(o, basis[0]), -dot(o, basis[1])) / (2.0 * r) + 0.5;
}

/** Atlas coordinates of a point 0..1 in frame `id`. */
fn imp_atlas(id: u32, local: vec2f) -> vec2f {
  return (vec2f(imp_cell(id)) + clamp(local, vec2f(0.0), vec2f(1.0))) / f32(IMP_N);
}

/**
 * The billboard of an instance: right and up of a quad facing `v` (world), from a hint that is not along it.
 * Returns the corner `k` (0..3) of the quad of half size `half` round `centre`.
 */
fn imp_corner(centre: vec3f, v: vec3f, hint: vec3f, half: f32, k: u32) -> vec3f {
  var r = hint - v * dot(hint, v);
  if (dot(r, r) < 1e-6) { r = cross(select(vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(v.y) > 0.999), v); }
  r = normalize(r);
  let u = cross(v, r);
  let c = vec2f(f32(k & 1u), f32(k >> 1u)) * 2.0 - 1.0;
  return centre + (r * c.x + u * c.y) * half;
}

fn flora_unturn(q: vec4f, v: vec3f) -> vec3f { return flora_turn(vec4f(-q.xyz, q.w), v); }
