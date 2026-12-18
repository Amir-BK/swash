// Draws everything that flies as camera facing quads, 4 vertices per particle.
// Requires common.wgsl, light.wgsl, noise.wgsl and the SprayView struct.

@group(0) @binding(0) var<uniform> V: SprayView;
@group(0) @binding(1) var<storage, read> particles: array<SprayParticle>;
@group(0) @binding(2) var phase: texture_2d<f32>;
@group(0) @binding(3) var smp: sampler;
@group(0) @binding(4) var shadowMap: texture_depth_2d_array;
@group(0) @binding(5) var depthScene: texture_depth_2d;
@group(0) @binding(6) var depthWater: texture_depth_2d;
@group(0) @binding(7) var<storage, read> sheets: array<SpraySheet>;
@group(0) @binding(8) var background: texture_2d<f32>;
@group(0) @binding(9) var surface: texture_2d<f32>;
@group(0) @binding(10) var veil: texture_2d<f32>;
@group(0) @binding(11) var tiling: sampler;
@group(0) @binding(12) var sandHeight: texture_2d<f32>;

// a: centre, lifetime   e, f: shape and angles of spray_crown or shape of spray_jet
// g: drift xz, age, strength   k: 0 crown / 1 jet, stone radius
struct SpraySheet { a: vec4f, e: vec4f, f: vec4f, g: vec4f, k: vec4f }

struct SprayOut { @location(0) color: vec4f, @location(1) motion: vec4f }

// Smallest radius in pixels that is drawn; thinner things keep the size and lose opacity.
const SPRAY_MIN_PX = 0.62;

struct SprayDropV {
  @builtin(position) pos: vec4f,
  @location(0) q: vec2f,                        // pixels along and across the streak
  @location(1) @interpolate(flat) shape: vec4f, // radius, streak half length, string half length, sideways blur in pixels
  @location(2) @interpolate(flat) axis: vec3f,  // world direction of q.x
  @location(3) @interpolate(flat) dir: vec3f,   // eye to particle
  @location(4) @interpolate(flat) mean: vec4f,  // radiance of an unresolved clear drop, sun visibility
  @location(5) @interpolate(flat) white: vec4f, // radiance of milky water, its share
  @location(6) @interpolate(flat) misc: vec4f,  // opacity, distance, softness, seed
  @location(7) @interpolate(flat) kind: vec4u,  // kind, beads, 0, 0
  @location(8) @interpolate(flat) tear: f32,    // string: 0 = unbroken thread, 1 = beads
}

fn spray_visibility(p: vec3f) -> f32 {
  if (V.shadowExtents.x <= 0.0) { return 1.0; }
  let size = f32(textureDimensions(shadowMap).x);
  var layer = 0;
  var q = (V.shadow0 * vec4f(p, 1.0)).xyz;
  if (any(abs(q.xy - 0.5) > vec2f(0.49))) {
    layer = 1;
    q = (V.shadow1 * vec4f(p, 1.0)).xyz;
    if (any(abs(q.xy - 0.5) > vec2f(0.495)) || q.z > 1.0 || q.z < 0.0) { return 1.0; }
  }
  return select(1.0, 0.0, textureLoad(shadowMap, vec2i(q.xy * size), layer, 0) < q.z - 0.0003);
}

// Shadow of the waves themselves: a lump that leaps ahead of a bore stays in the shade of its face.
fn spray_behind_wave(p: vec3f) -> f32 {
  var open = 1.0;
  var t = 0.07;
  let flat = length(V.sun.xz);
  for (var i = 0; i < 5; i++) {
    let q = p + V.sun / max(flat, 0.2) * t;
    let level = textureSampleLevel(surface, smp, q.xz / V.domain + 0.5, 0.0).x;
    open = min(open, 1.0 - smoothstep(-0.005, 0.025, level - q.y));
    t *= 1.75;
  }
  return open;
}
fn spray_sunlit(p: vec3f) -> f32 {
  let v = spray_visibility(p);
  if (v <= 0.0) { return 0.0; }
  return v * spray_behind_wave(p);
}

fn spray_phase(d: vec3f) -> vec3f {
  return textureSampleLevel(phase, smp, vec2f(acos(clamp(dot(d, V.sun), -1.0, 1.0)) / SPRAY_PI, 0.5), 0.0).rgb;
}

// What lies in direction d as seen from p: the picture of the scene where it is on screen,
// plain sky and ground elsewhere.
fn spray_look(p: vec3f, d: vec3f) -> vec3f {
  let plain = spray_env(d, V.sun, V.illuminance, V.ambient, V.ground);
  let reach = clamp(max(p.y, 0.1) / max(-d.y, 0.04), 0.3, 8.0);
  let c = V.viewProj * vec4f(p + d * reach, 1.0);
  if (c.w < 0.1) { return plain; }
  let uv = c.xy / c.w * vec2f(0.5, -0.5) + 0.5;
  let e = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  if (e <= 0.0) { return plain; }
  return mix(plain, min(textureSampleLevel(background, smp, uv, 0.0).rgb, V.illuminance * 0.6 + 1.0), smoothstep(0.0, 0.08, e));
}

// Minerals of the beach, see shaders/sand.wgsl; crumbs are many grains and have the mean colour. `air` holds
// the moisture of the sand they came from.
fn spray_mineral(seed: f32, air: f32, radius: f32) -> vec3f {
  var tone = vec3f(0.600, 0.525, 0.415);
  if (seed > 0.45) { tone = vec3f(0.500, 0.375, 0.240); }
  if (seed > 0.72) { tone = vec3f(0.455, 0.270, 0.125); }
  if (seed > 0.86) { tone = vec3f(0.215, 0.170, 0.135); }
  return mix(tone * mix(1.0, 0.55, air), spray_sand_albedo(max(air, 0.3)) * (0.8 + 0.4 * seed), smoothstep(0.0012, 0.0022, radius));
}

fn spray_hidden() -> SprayDropV {
  var o: SprayDropV;
  o.pos = vec4f(2.0, 2.0, 0.0, 1.0);
  return o;
}

@vertex
fn spray_drop_vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> SprayDropV {
  let p = particles[ii];
  let clip = V.viewProj * vec4f(p.pos, 1.0);
  if (clip.w < 0.08) { return spray_hidden(); }
  let kind = spray_kind(p.tag);
  let toPixels = V.size * vec2f(0.5, -0.5) / clip.w;
  let ndc = clip.xy / clip.w;
  let px = V.focal / clip.w;
  let seed = spray_unit(p.tag);
  var radius = p.radius * px;

  // Where half an exposure of flight takes it on screen.
  let cv = V.viewProj * vec4f(p.vel - V.eyeVelocity, 0.0);
  var blur = (cv.xy - ndc * cv.w) * toPixels * (0.5 * V.shutter);
  blur *= min(1.0, 40.0 / max(length(blur), 1e-3));
  var along = vec2f(1.0, 0.0);
  var string = 0.0;
  var tear = 1.0;
  var beads = 1u;
  var sideways = 0.0;
  var streak = length(blur);
  if (kind == SPRAY_STRING) {
    let s = unpack2x16float(p.stretch);
    let half = min(s.x + s.y * p.age, 3.0 * s.x);
    let ca = V.viewProj * vec4f(spray_unpack_axis(p.axis), 0.0);
    let a = (ca.xy - ndc * ca.w) * toPixels;
    let len = length(a);
    along = select(vec2f(1.0, 0.0), a / len, len > 1e-3);
    string = len * half;
    streak = abs(dot(blur, along));
    sideways = abs(dot(blur, vec2f(-along.y, along.x)));
    // Surface tension needs longer to cut a thick thread (Rayleigh and Plateau).
    let cut = min(2.4 * sqrt(p.radius * p.radius * p.radius * 1.4e4) * (0.6 + 0.8 * seed), 0.09);
    tear = smoothstep(0.3, 1.0, p.age / max(cut, 1e-3));
    // Until then it only gets thinner while it stretches.
    radius *= mix(sqrt(s.x / half), 1.35, tear);
    beads = clamp(u32(round(s.x / p.radius * 0.36 + seed * 2.0 - 0.5)), 2u, 6u);
  } else if (kind == SPRAY_SHEAF) {
    // Its grains differ in speed by a fifth or so: the cloud draws out along its way as it flies, up to
    // half a metre each side, and the exposure drags it further.
    let way = (cv.xy - ndc * cv.w) * toPixels;
    let spread = way * min(0.1 * p.age, 0.45 / max(length(p.vel - V.eyeVelocity), 0.1));
    let drawn = blur + spread;
    streak = length(drawn);
    if (streak > 0.05) { along = drawn / streak; }
  } else if (kind == SPRAY_HEAP) {
    // Sand in the hand, or a falling lump: only the blur of its motion draws it out, at most by half a patch, or
    // the patches of a lump would show as streaks of their own light.
    if (streak > 0.05) { along = blur / streak; }
    streak = min(streak, 0.5 * radius);
  } else if (kind >= SPRAY_VEIL) {
    let s = unpack2x16float(p.stretch);
    let ca = V.viewProj * vec4f(spray_unpack_axis(p.axis), 0.0);
    let a = (ca.xy - ndc * ca.w) * toPixels;
    let len = length(a);
    along = select(vec2f(0.0, -1.0), a / len, len > 1e-3);
    // Seen end on it is still as long as it is wide.
    string = max(len * (s.x + s.y * p.age), radius);
    streak = abs(dot(blur, along));
  } else if (kind == SPRAY_MIST) {
    streak = 0.0;
  } else if (streak > 0.05) {
    along = blur / streak;
    // A damp crumb is a small lump of grains: like the lump it falls from it is drawn out by at most its own
    // radius, or crumbs falling past smear into a translucent veil. Dry grains keep their streaks.
    if (kind == SPRAY_SAND) { streak = mix(streak, min(streak, radius), smoothstep(0.05, 0.25, spray_air(p.tag))); }
  }

  let dir = normalize(p.pos - V.eye);
  var opacity = 1.0;
  // Nothing may flash across the whole picture.
  opacity *= smoothstep(0.12, 0.45, clip.w - p.radius);
  if (kind < SPRAY_MIST) { opacity *= smoothstep(90.0, 45.0, radius); }
  if (kind == SPRAY_SAND) { opacity *= smoothstep(p.life, p.life - 0.35, p.age); }
  if (kind == SPRAY_SHEAF) { opacity *= smoothstep(p.life, p.life - 0.3, p.age); }
  if (kind == SPRAY_VEIL) {
    // A torn sheet emerges from the water over several frames and rejoins it on
    // landing. The sprite corners can still stick out when its centre is submerged.
    let level = textureSampleLevel(surface, smp, p.pos.xz / V.domain + 0.5, 0.0).x;
    opacity *= smoothstep(0.0, 0.045, p.age) * smoothstep(-0.3, 0.8, (p.pos.y - level) / p.radius);
  }
  var heapFlag = 0u;
  var heapNormal = vec3f(0.0, 1.0, 0.0);
  if (kind == SPRAY_HEAP) {
    // 0: a patch of grains, 1: a grain or crumb. Its fraction: the height of the ball's ellipsoid to its width.
    heapFlag = u32(floor(unpack2x16float(p.stretch).y));
    // A grain's axis is the normal of the surface it lies on; a patch's where it lies on the ellipsoid stretched
    // to a ball (see ORDER_HEAP), whose normal stretched back is the surface's.
    heapNormal = spray_unpack_axis(p.axis);
    if ((heapFlag & 1u) == 0u) { heapNormal = normalize(heapNormal * vec3f(1.0, 1.0 / fract(unpack2x16float(p.stretch).y), 1.0)); }
    // The pool is drawn unsorted, so what lies on the far side of the ball is left out rather than drawn
    // over its near side.
    opacity *= smoothstep(-0.45, -0.1, -dot(heapNormal, dir));
  }
  if (opacity <= 0.001) { return spray_hidden(); }

  let drawn = max(radius, SPRAY_MIN_PX);
  var reach = vec2f(string + streak + drawn + 1.0, drawn + sideways + 1.0);
  if (kind == SPRAY_MIST) { reach = vec2f(radius); }
  if (kind == SPRAY_VEIL) { reach = vec2f(string + streak, radius); }
  let corner = vec2f(f32(vi & 1u), f32(vi >> 1u)) * 2.0 - 1.0;
  let q = corner * reach;
  let offset = along * q.x + vec2f(-along.y, along.x) * q.y;

  var o: SprayDropV;
  o.pos = vec4f(ndc + offset / (V.size * vec2f(0.5, -0.5)), 0.5, 1.0);
  o.q = q;
  o.shape = vec4f(radius, streak, string, sideways);
  let world = V.right * along.x - V.up * along.y;
  o.axis = normalize(world - dir * dot(world, dir));
  o.dir = dir;
  // The sand in the hand throws its shadow through the body the hand carries (SandBalls), whose shape is
  // about the heap's: the sun is looked for a little beyond it, so the heap does not shade itself.
  let sunlit = spray_sunlit(p.pos + select(vec3f(0.0), V.sun * 0.3, kind == SPRAY_HEAP));
  let E = V.illuminance * sunlit;
  let air = spray_air(p.tag);
  if (kind == SPRAY_MIST) {
    let depth = unpack2x16float(p.stretch).x;
    // Spreading thins the cloud; it fades in and out.
    let fade = smoothstep(0.0, 0.12, p.age) * smoothstep(p.life, p.life * 0.45, p.age);
    // Dust of dry sand (second half of stretch) scatters like the droplets, but its minerals take the
    // blue out: a pale haze of the colour of the beach.
    let tint = mix(vec3f(1.0), SPRAY_SAND_DRY * 2.0, unpack2x16float(p.stretch).y);
    o.mean = vec4f((E * (spray_phase(dir) + 0.02) + V.ambient * 0.20) * tint, sunlit);
    opacity *= depth * fade;
  } else if (kind == SPRAY_VEIL) {
    // x: how far it has fallen apart, y: pattern level that matches the size on screen
    o.mean = vec4f(E * spray_phase(dir), sunlit);
    o.white = vec4f(spray_white(dir, V.sun, E, V.ambient), air);
    tear = p.age / p.life;
    o.shape.w = max(log2(0.19 * 512.0 / max(radius, 1.0)), 0.0);
  } else if (kind == SPRAY_SAND) {
    o.mean = vec4f(spray_mineral(seed, air, p.radius), sunlit);
  } else if (kind == SPRAY_HEAP) {
    // Its surface's normal (a patch: where it lies on the ball, in patch radii), and how damp it is; the half width
    // of the heap's ellipsoid in patch radii (tear) and its height to that (shape.z).
    let n = select(spray_unpack_axis(p.axis) * p.age, heapNormal, (heapFlag & 1u) == 1u);
    o.mean = vec4f(select(spray_sand_albedo(air), mix(spray_sand_albedo(air), spray_mineral(seed, air, p.radius), 0.3), (heapFlag & 1u) == 1u), sunlit);
    o.white = vec4f(n, smoothstep(0.05, 0.25, air));
    tear = unpack2x16float(p.stretch).x;
    beads = heapFlag;
    o.shape.w = max(log2(0.22 * 512.0 / max(radius, 1.0)), 0.0);
    o.shape.z = fract(unpack2x16float(p.stretch).y);
  } else if (kind == SPRAY_SHEAF) {
    o.mean = vec4f(spray_sand_albedo(air), sunlit);
    // Optical depth through its middle.
    tear = spray_sheaf_depth(bitcast<f32>(p.axis), p.radius);
    // x: how damp it is, for crumbs in place of single grains.
    o.white = vec4f(smoothstep(0.05, 0.25, air), 0.0, 0.0, 0.0);
    o.shape.w = max(log2(0.22 * 512.0 / max(radius, 1.0)), 0.0);
  } else {
    // The surroundings of the drop on screen are what most of its disc shows.
    let uv = clamp(ndc * vec2f(0.5, -0.5) + 0.5, vec2f(0.01), vec2f(0.99));
    let near = min(textureSampleLevel(background, smp, uv, 0.0).rgb, V.illuminance * 0.3 + 1.0);
    // Big drops wobble, so each one flashes now and then instead of shining evenly.
    let beat = sin(p.age * mix(40.0, 90.0, seed) + seed * 251.0);
    let twinkle = 0.45 + 2.6 * pow(max(beat, 0.0), 6.0);
    o.mean = vec4f(E * (spray_phase(dir) + 0.018) * twinkle + spray_env_mean(dir, V.sun, V.illuminance, V.ambient, mix(V.ground, near, 0.7)), sunlit);
    o.white = vec4f(spray_white(dir, V.sun, E, V.ambient), air);
  }
  o.misc = vec4f(opacity, clip.w, select(max(p.radius * 3.0, 0.012), p.radius * 0.8, kind >= SPRAY_MIST && kind != SPRAY_SAND), seed);
  o.kind = vec4u(kind, beads, 0u, 0u);
  o.tear = tear;
  return o;
}

// Share of a one pixel wide column that a disc covers while it travels along x:
// the disc is cut into rows, each row is a moving segment.
fn spray_cover(x: f32, y: f32, radius: f32, streak: f32) -> f32 {
  let s = max(streak, 0.5);
  var sum = 0.0;
  for (var i = -1; i <= 1; i++) {
    let v = y + f32(i) * 0.333;
    let c = sqrt(max(radius * radius - v * v, 0.0));
    sum += max(min(x + c, s) - max(x - c, -s), 0.0);
  }
  return min(sum / (6.0 * s), 1.0);
}

fn spray_scene_distance(px: vec2i) -> f32 {
  let z = max(textureLoad(depthScene, px + vec2i(V.sceneOffset), 0), textureLoad(depthWater, px, 0));
  return V.lens.y / max(z - V.lens.x, 1e-7);
}

@fragment
fn spray_drop_fs(v: SprayDropV) -> SprayOut {
  let gap = spray_scene_distance(vec2i(v.pos.xy)) - v.misc.y;
  let open = clamp(gap / v.misc.z + 0.5, 0.0, 1.0);
  if (open <= 0.0) { discard; }
  let radius = v.shape.x;
  let seed = v.misc.w;
  var color: vec3f;
  var alpha: f32;
  var fresh = 1.0;

  if (v.kind.x == SPRAY_MIST) {
    let r = v.q / radius;
    let d = dot(r, r);
    if (d >= 1.0) { discard; }
    let turn = vec2f(fract(seed * 7.0), fract(seed * 31.0));
    let spin = mat2x2f(cos(seed * 44.0), sin(seed * 44.0), -sin(seed * 44.0), cos(seed * 44.0));
    let wisp = textureSampleLevel(veil, tiling, spin * r * 0.13 + turn, max(log2(0.13 * 512.0 / radius), 0.0)).r;
    let tau = v.misc.x * exp(-2.6 * d) * (1.0 - d) * clamp(wisp * 3.2 - 0.75, 0.0, 1.8);
    alpha = (1.0 - exp(-tau)) * open;
    color = v.mean.rgb;
    fresh = 0.35;
  } else if (v.kind.x == SPRAY_VEIL) {
    let r = v.q / vec2f(v.shape.z + v.shape.y, radius);
    let ends = 1.0 - dot(r, r);
    if (ends <= 0.0) { discard; }
    // The pattern is stretched together with the water.
    let ratio = clamp(v.shape.z / radius, 1.0, 3.0);
    let uv = vec2f(r.x * 0.15 * ratio, r.y * 0.19) + vec2f(fract(seed * 13.0), fract(seed * 47.0));
    let t = textureSampleLevel(veil, tiling, uv, v.shape.w);
    let tx = textureSampleLevel(veil, tiling, uv + vec2f(0.008, 0.0), v.shape.w);
    let ty = textureSampleLevel(veil, tiling, uv + vec2f(0.0, 0.008), v.shape.w);
    let body = ends * 0.80 + (t.r - 0.5) * 1.25 + (t.g - 0.5) * 0.65 + (t.a - 0.5) * 0.35;
    let wear = v.tear * 1.25 - 0.02;
    let soft = 0.13 + 0.05 * v.shape.w;
    let film = smoothstep(wear, wear + 2.0 * soft, body);
    // Where the film is gone, drops remain for a while.
    let loose = smoothstep(wear - 0.55, wear - 0.05, body) * smoothstep(0.1, 0.35, v.tear);
    let gone = mix(0.30, 1.02, v.tear);
    let beads = smoothstep(gone, gone + 0.12 + 0.1 * v.shape.w, t.b) * loose;
    // Freshly torn water is still clear; it turns white as it fills with air.
    let thick = clamp((body - wear) * 1.5, 0.0, 1.0);
    let froth = clamp(v.white.w * (0.25 + 2.2 * v.tear) + 0.55 * thick - 0.12, 0.08, 1.0);
    let cover = max(film * mix(0.42, 0.95, max(froth, thick * 0.6)), beads * 0.85);
    alpha = cover * v.misc.x * open * smoothstep(1.0, 0.85, v.tear) * smoothstep(0.0, 0.25, ends);
    let h = t.r + t.g * 0.35 + t.a * 0.3;
    let grad = vec2f(tx.r + tx.g * 0.35 + tx.a * 0.3 - h, ty.r + ty.g * 0.35 + ty.a * 0.3 - h) / 0.008;
    let side = cross(v.dir, v.axis);
    let n = normalize(-v.dir - (v.axis * grad.x + side * grad.y) * 0.13 + (v.axis * r.x + side * r.y) * 0.6);
    let lit = dot(n, V.sun);
    let thin = 1.0 - film * 0.7;
    let E = V.illuminance * v.mean.w;
    // Milky lumps: lit from the front, glowing at thin places against the sun, with wet glints.
    let dent = clamp(0.80 + (t.r - 0.5) * 1.1 + (t.g - 0.5) * 0.4, 0.4, 1.15);
    let milk = 0.86 / SPRAY_PI * (E * (max(lit, 0.0) * 0.95 * dent + 0.20 + 0.16 * thin) + V.ambient * (0.60 + 0.35 * n.y) * (0.4 + 0.6 * dent)) + v.mean.rgb * 0.30 * thin;
    let f = spray_fresnel(clamp(-dot(v.dir, n), 0.05, 1.0));
    let mirror = reflect(v.dir, n);
    let gloss = E * f * min(spray_spot(dot(mirror, V.sun), 0.16), 12.0) + f * spray_env(mirror, V.sun, V.illuminance, V.ambient, V.ground);
    let clear = v.mean.rgb * 0.8 + spray_look(V.eye + v.dir * v.misc.y, normalize(v.dir - (v.axis * grad.x + side * grad.y) * 0.05)) * 0.92;
    color = mix(clear, milk, max(froth, beads * (1.0 - film) * 0.6)) + gloss;
  } else if (v.kind.x == SPRAY_SHEAF) {
    // A cloud of grains. Its grains are far below a pixel: what the eye sees of them is how much of each pixel
    // they cover. So the cloud is drawn as specks of about two pixels, each there with the chance that grains
    // cover its place (1 - exp(-optical depth)), larger where they are dense. Thin, it is single specks; dense,
    // the specks run together but leave gaps, as a real spray of sand does. Clumps of the pattern gather the
    // grains into streamers with gaps between them, and the depth thins out over the whole radius, so no
    // cloud has a rim and overlapping clouds show no edge. Along a long blur the specks are drawn out with it.
    let span = radius + v.shape.y;
    let crumbs = v.white.x;
    let offset = vec2f(fract(seed * 13.0), fract(seed * 47.0));
    let t = textureSampleLevel(veil, tiling, v.q / radius * 0.22 + offset, v.shape.w);
    let fray = textureSampleLevel(veil, tiling, v.q / radius * 0.5 + offset.yx, v.shape.w).a;
    let r = vec2f(v.q.x - clamp(v.q.x, -v.shape.y, v.shape.y), v.q.y) / radius;
    let d2 = dot(r, r) * (0.7 + 0.5 * t.r + 0.8 * (fray - 0.5));
    if (d2 >= 1.0) { discard; }
    let clump = mix(0.15 + 1.7 * smoothstep(0.35, 0.75, t.r), 0.05 + 2.4 * smoothstep(0.45, 0.8, t.r), crumbs);
    // 2.4 keeps the grains it holds (spray_sheaf_depth is for (1 - d²)²).
    let depth = v.tear * 2.4 * exp(-6.0 * d2) * (1.0 - d2) * radius / span * clump;
    let cover = 1.0 - exp(-depth);
    // Damp grains stick together into crumbs: fewer, larger specks with more room between them.
    let cell = vec2f(clamp(1.0 + 0.6 * v.shape.y / max(radius, 1.0), 1.0, 2.0), 1.0) * mix(1.8, 3.6, crumbs);
    // Drawn out along a blur the specks keep its direction; otherwise every cloud turns its cells its own way.
    let turn = seed * 6.2831853 * (1.0 - smoothstep(1.0, 1.5, cell.x / cell.y));
    let h = spray_specks(v.q, cell, turn, u32(seed * 65535.0), cover);
    alpha = h.x * v.misc.x * open;
    if (alpha < 0.004) { discard; }
    // Lit as what they are, matt grains, each speck a little lighter or darker. Against the sun the thin parts
    // glow at the grains' edges (diffraction).
    let E = V.illuminance * v.mean.w;
    let tone = mix(1.0, 0.72 + 0.56 * h.y, h.z);
    let glow = E * v.mean.rgb * 0.12 * pow(max(dot(v.dir, V.sun), 0.0), 6.0) * (1.0 - cover);
    color = spray_grain_light(v.mean.rgb * tone, v.dir, V.sun, E, V.ambient, V.ground) + glow;
  } else if (v.kind.x == SPRAY_HEAP) {
    // Sand in the hand or a damp lump, lit by the surface of its ball rather than as a cloud. white.xyz: a grain's
    // normal, a patch's place on the ball's ellipsoid stretched to a ball.
    let n = v.white.xyz;
    let damp = v.white.w;
    let E = V.illuminance * v.mean.w;
    let side = cross(v.dir, v.axis);
    // How much of the sky it sees: its top all of it, its underside less, and the sand below it. In the shade,
    // where the sky alone lights it, that gives the ball its form against sand of its own colour.
    let sky = mix(0.7, 1.0, smoothstep(-0.6, 0.8, n.y));
    var ambient = V.ambient * sky;
    // The sand below lights its underside; in the shade that sand is in the shade as well, lit by the sky alone.
    let ground = mix(SPRAY_SAND_DRY * V.ambient / SPRAY_PI, V.ground, v.mean.w);
    if ((v.kind.y & 1u) == 1u) {
      // A grain or a crumb on it, as SPRAY_SAND; unresolved it takes the light of the surface it lies on.
      let drawn = max(radius, SPRAY_MIN_PX);
      let a = atan2(v.q.y, v.q.x);
      let rough = 1.0 + 0.22 * sin(a * 3.0 + seed * 40.0) + 0.12 * sin(a * 5.0 + seed * 90.0);
      alpha = spray_cover(v.q.x, v.q.y, drawn * rough, v.shape.y) * min(1.0, radius * radius / (drawn * drawn)) * v.misc.x * open;
      let r = clamp(v.q / drawn, vec2f(-0.7), vec2f(0.7));
      let ball = normalize(v.axis * (r.x + 0.4 * sin(seed * 71.0)) + side * (r.y + 0.4 * cos(seed * 53.0)) - v.dir * sqrt(max(1.0 - dot(r, r), 0.05)));
      let seen = spray_sand_light(v.mean.rgb, normalize(ball + 0.5 * n), V.sun, E, ambient, ground, 0.0, 0.0);
      let plain = spray_sand_light(v.mean.rgb, n, V.sun, E, ambient, ground, 0.15, 0.3);
      color = mix(plain, seen, smoothstep(0.8, 2.5, radius));
    } else {
      // A patch of its surface: specks of grains as in a sheaf, dense in its middle and thinning out to its
      // edge, so patches run into each other and the ball's outline is loose grains. Each speck is a grain or
      // crumb turned a little its own way: the surface is grainy and a little lumpy.
      let offset = vec2f(fract(seed * 13.0), fract(seed * 47.0));
      let t = textureSampleLevel(veil, tiling, v.q / radius * 0.22 + offset, v.shape.w);
      let r = vec2f(v.q.x - clamp(v.q.x, -v.shape.y, v.shape.y), v.q.y) / radius;
      let d2 = dot(r, r) * (0.75 + 0.5 * t.r);
      if (d2 >= 1.0) { discard; }
      let depth = 24.0 * exp(-4.0 * d2) * (1.0 - d2) * (0.5 + 1.0 * t.r);
      let cover = 1.0 - exp(-depth);
      let h = spray_specks(v.q, vec2f(mix(1.8, 2.6, damp)), seed * 6.2831853, u32(seed * 65535.0), cover);
      alpha = h.x * v.misc.x * open;
      if (alpha < 0.004) { discard; }
      let jag = (vec3f(fract(h.y * 7.31), fract(h.y * 3.17), fract(h.y * 5.73)) - 0.5) * h.z;
      // Each patch must light a pixel as its neighbours do, or it shows as a plate. The ball is about an
      // ellipsoid, v.tear patch radii wide and v.shape.z as high: every patch takes its normal where the view meets
      // it. Stretched to a ball of radius k, the pixel lies at n plus its place on the patch.
      let k = v.tear;
      let a = vec3f(1.0, 1.0 / v.shape.z, 1.0);
      let d = normalize(v.dir * a);
      let l = n + (v.axis * r.x + side * r.y) * a;
      let across = l - d * dot(l, d);
      let s2 = dot(across, across) / (k * k);
      let ball = select(across / sqrt(max(dot(across, across), 1e-8)), (across - d * sqrt(max(k * k - dot(across, across), 0.0))) / k, s2 < 1.0);
      let surface = normalize(ball * a);
      let skyward = mix(0.7, 1.0, smoothstep(-0.6, 0.8, surface.y));
      ambient = V.ambient * skyward;
      // Every grain its own tone, also where they lie packed and in the shade, the gaps between them a little
      // darker; the light wraps a little round the grains, so the edge of the shade is soft, not a staircase of
      // single grains.
      // A few grains dark, a few pale, some warmer, some greyer: sand is a mix of minerals.
      let pick = fract(h.y * 37.0);
      let grain = select(select(0.78 + 0.5 * h.y, 1.4, pick > 0.93), 0.55, pick < 0.07);
      let hue = mix(vec3f(0.94, 0.98, 1.04), vec3f(1.06, 0.99, 0.9), fract(h.y * 13.0));
      let tone = mix(vec3f(0.88), grain * hue, h.z);
      let lump = normalize(surface + (0.08 + 0.1 * damp) * jag);
      // Its top sees the sky as the sand around does: little of the roughness term the loose grains take.
      color = spray_sand_light(v.mean.rgb * tone, lump, V.sun, E, ambient, ground, 0.35, 0.1);
    }
  } else if (v.kind.x == SPRAY_SAND) {
    let drawn = max(radius, SPRAY_MIN_PX);
    // Broken outline instead of a circle.
    let a = atan2(v.q.y, v.q.x);
    let rough = 1.0 + 0.22 * sin(a * 3.0 + seed * 40.0) + 0.12 * sin(a * 5.0 + seed * 90.0);
    alpha = spray_cover(v.q.x, v.q.y, drawn * rough, v.shape.y) * min(1.0, radius * radius / (drawn * drawn)) * v.misc.x * open;
    let r = clamp(v.q / drawn, vec2f(-0.7), vec2f(0.7));
    let side = cross(v.dir, v.axis);
    let n = normalize(v.axis * (r.x + 0.4 * sin(seed * 71.0)) + side * (r.y + 0.4 * cos(seed * 53.0)) - v.dir * sqrt(max(1.0 - dot(r, r), 0.05)));
    let E = V.illuminance * v.mean.w;
    let seen = spray_sand_light(v.mean.rgb, n, V.sun, E, V.ambient, V.ground, 0.0, 0.0);
    let unresolved = spray_grain_light(v.mean.rgb, v.dir, V.sun, E, V.ambient, V.ground);
    color = mix(unresolved, seen, smoothstep(0.8, 2.5, radius));
  } else {
    // A row of beads; a single drop is a row of one. Before it tears, a thread joins them.
    let drawn = max(radius, SPRAY_MIN_PX);
    let wide = drawn + v.shape.w;
    let keep = min(1.0, radius * radius / (drawn * drawn)) * drawn / wide;
    let n = v.kind.y;
    var best = 0.0;
    var local = vec2f(0.0);
    var sum = 0.0;
    for (var i = 0u; i < n; i++) {
      let h = spray_hash(f32(i) * 17.3 + seed * 613.0);
      var at = 0.0;
      var size = 1.0;
      if (n > 1u) {
        at = ((f32(i) + 0.5 + 0.5 * (h - 0.5)) / f32(n) * 2.0 - 1.0) * v.shape.z;
        size = mix(0.45, 1.0, fract(h * 7.7));
      }
      let c = spray_cover(v.q.x - at, v.q.y, wide * size, v.shape.y);
      sum += c;
      if (c > best) { best = c; local = vec2f(v.q.x - at - clamp(v.q.x - at, -v.shape.y, v.shape.y), v.q.y) / (wide * size); }
    }
    var cover = min(sum, 1.0);
    if (v.tear < 1.0) {
      let taper = 1.0 - smoothstep(0.55, 1.0, abs(v.q.x) / max(v.shape.z, 0.5));
      let neck = wide * (0.55 + 0.25 * sin(v.q.x / max(wide, 0.5) * 1.1 + seed * 30.0)) * taper * (1.0 - v.tear);
      let thread = clamp(neck - abs(v.q.y) + 0.5, 0.0, min(1.0, 2.0 * neck)) * step(abs(v.q.x), v.shape.z + 0.5);
      if (thread > cover) { cover = thread; local = vec2f(0.0, v.q.y / max(neck, 0.5)); }
    }
    alpha = cover * keep * v.misc.x * open;
    color = v.mean.rgb;
    let resolved = smoothstep(1.1, 2.6, radius);
    if (resolved > 0.0) {
      let l = local * min(1.0, 0.985 / max(length(local), 1e-3));
      let side = cross(v.dir, v.axis);
      let nrm = normalize(v.axis * l.x + side * l.y - v.dir * sqrt(1.0 - dot(l, l)));
      let rays = spray_rays(v.dir, nrm);
      let at = V.eye + v.dir * v.misc.y;
      let glass = rays.enter * spray_look(at, rays.through) + rays.f * spray_look(at, rays.mirror) + V.illuminance * v.mean.w * spray_glint(rays, radius, V.sun);
      color = mix(color, glass, resolved);
    }
    color = mix(color, v.white.rgb, v.white.w);
  }
  if (alpha < 0.0015) { discard; }
  return SprayOut(vec4f(color * alpha, alpha), vec4f(0.0, 0.0, 0.0, V.reactive * fresh * sqrt(alpha)));
}

// --------------------------------------------------------------------------- shadows of thrown sand
// A dense cloud of thrown sand throws a shadow, long and blue under a low sun. Each cloud multiplies the share of
// the sunlight it lets through into the shade map; then, before the spray itself, the shadow takes the sun's share
// that is missing from the scene once. However many clouds lie over one another, the sky's light stays.
struct SprayShadeV {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) centre: vec4f, // xyz, radius
  @location(1) @interpolate(flat) dense: f32,
}

@vertex
fn spray_shade_vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> SprayShadeV {
  var o: SprayShadeV;
  o.pos = vec4f(2.0, 2.0, 0.0, 1.0);
  let p = particles[ii];
  if (spray_kind(p.tag) != SPRAY_SHEAF || V.sun.y < 0.03) { return o; }
  o.centre = vec4f(p.pos, p.radius);
  // As much of the sun as its grains take away; spread thin it hardly casts a shadow.
  o.dense = (1.0 - exp(-0.5 * spray_sheaf_depth(bitcast<f32>(p.axis), p.radius))) * smoothstep(p.life, p.life - 0.3, p.age);
  if (o.dense < 0.01) { return o; }
  // Footprint on the ground below: an ellipse along the sun, as long as the sun is low.
  let uv = p.pos.xz / V.domain + 0.5;
  let water = textureSampleLevel(surface, smp, uv, 0.0).xy;
  let bed = textureSampleLevel(sandHeight, smp, uv, 0.0).x;
  let ground = select(bed, max(water.x, bed), water.y > 0.003);
  let sun = V.sun / max(V.sun.y, 0.08) * vec3f(1.0, 0.0, 1.0);
  let at = vec3f(p.pos.x, ground, p.pos.z) - sun * (p.pos.y - ground);
  let way = select(vec3f(1.0, 0.0, 0.0), normalize(sun), dot(sun, sun) > 1e-6);
  let across = vec3f(-way.z, 0.0, way.x);
  let r = o.centre.w * 1.4 + 0.05;
  let reach = length(sun) * r + r + 0.3 * abs(p.pos.y - ground);
  let corner = vec2f(f32(vi & 1u), f32(vi >> 1u)) * 2.0 - 1.0;
  let c = V.viewProj * vec4f(at + way * corner.x * reach + across * corner.y * r, 1.0);
  // Close to the viewer the footprint may reach behind the camera: then cover the whole picture.
  var near = false;
  for (var i = 0u; i < 4u; i++) {
    let k = vec2f(f32(i & 1u), f32(i >> 1u)) * 2.0 - 1.0;
    near = near || (V.viewProj * vec4f(at + way * k.x * reach + across * k.y * r, 1.0)).w < 0.05;
  }
  o.pos = select(vec4f(c.xy, 0.5 * c.w, c.w), vec4f(corner, 0.5, 1.0), near);
  return o;
}

@fragment
fn spray_shade_fs(v: SprayShadeV) -> @location(0) vec4f {
  let px = vec2i(v.pos.xy);
  let zs = textureLoad(depthScene, px + vec2i(V.sceneOffset), 0);
  let zw = textureLoad(depthWater, px, 0);
  let z = max(zs, zw);
  if (z <= 0.0) { discard; }
  let ndc = (v.pos.xy / V.size * 2.0 - 1.0) * vec2f(1.0, -1.0);
  let h = V.invViewProj * vec4f(ndc, z, 1.0);
  let x = h.xyz / h.w;
  let toward = v.centre.xyz - x;
  let t = dot(toward, V.sun);
  // Ground that the swollen cloud reaches into lies in it, also on its sunny side.
  let miss = select(length(toward), length(toward - V.sun * t), t > 0.0) / v.centre.w;
  // Water lets light in from all sides and mirrors the sky: its shadow is weaker.
  let shade = v.dense * (1.0 - smoothstep(0.5, 1.0, miss)) * select(1.0, 0.5, zw > zs);
  if (shade < 0.004) { discard; }
  let lit = spray_visibility(x);
  if (lit <= 0.0) { discard; }
  return vec4f(1.0 - shade * lit, 0.0, 0.0, 1.0);
}

@group(0) @binding(13) var shadeMap: texture_2d<f32>;

@vertex fn spray_shadow_vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn spray_shadow_fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let through = textureLoad(shadeMap, vec2i(pos.xy), 0).r;
  if (through > 0.998) { discard; }
  // Level ground: what is left in the full shadow is the sky's share of the light.
  let E = V.illuminance * V.sun.y;
  return vec4f(mix(V.ambient / (E + V.ambient + 1e-4), vec3f(1.0), through), 1.0);
}

// --------------------------------------------------------------------------- films and columns
// Crown and jet while they are still one body of water. Both are ballistic closed forms that the
// drops share, so the surface can dissolve and the drops inside it carry on.
const SPRAY_SPOKES = 160u;
const SPRAY_ROWS = 14u;
const SPRAY_SIDES = 28u;
const SPRAY_RINGS = 80u;

struct SpraySheetV {
  @builtin(position) pos: vec4f,
  @location(0) p: vec3f,
  @location(1) across: vec3f,                   // surface tangents
  @location(2) along: vec3f,
  @location(3) skin: vec4f,                     // angle, emission time, age of the parcel, distance
  @location(4) @interpolate(flat) id: u32,
}

@vertex
fn spray_sheet_vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> SpraySheetV {
  let s = sheets[ii];
  let quad = vi / 6u;
  var corner = array<vec2u, 6>(vec2u(0, 0), vec2u(1, 0), vec2u(0, 1), vec2u(0, 1), vec2u(1, 0), vec2u(1, 1));
  var o: SpraySheetV;
  o.id = ii;
  let born = min(s.g.z / s.e.z, 1.0);
  var at: vec3f;
  if (s.k.x > 0.5) {
    let feed = spray_feed(surface, smp, s.a.xz, s.k.y, V.domain).y;
    let g = vec2u(quad % SPRAY_SIDES, quad / SPRAY_SIDES) + corner[vi % 6u];
    let phi = f32(g.x) / f32(SPRAY_SIDES) * 2.0 * SPRAY_PI;
    let u = f32(g.y) / f32(SPRAY_RINGS);
    let e = u * u * (1.6 - 0.6 * u) * born;
    let c = spray_column(e, s.g.z, s.e, s.f.xy, feed);
    let next = spray_column(min(e + 0.01, 1.0), s.g.z, s.e, s.f.xy, feed);
    let out = vec3f(cos(phi), 0.0, sin(phi));
    at = c.xyz + out * c.w * select(0.0, 1.0, feed > 0.02);
    o.across = vec3f(-out.z, 0.0, out.x);
    o.along = normalize(c.xyz - next.xyz + out * (c.w - next.w) + vec3f(0.0, 1e-5, 0.0));
    o.skin = vec4f(phi, e, s.g.z - e * s.e.z, 0.0);
  } else {
    let g = vec2u(quad % SPRAY_SPOKES, quad / SPRAY_SPOKES) + corner[vi % 6u];
    let phi = f32(g.x) / f32(SPRAY_SPOKES) * 2.0 * SPRAY_PI + 2.0 * SPRAY_PI;
    let e = f32(g.y) / f32(SPRAY_ROWS) * born;
    let feed = spray_feed(surface, smp, s.a.xz, s.k.y, V.domain).x;
    if (feed < 0.04) { o.pos = vec4f(2.0, 2.0, 0.0, 1.0); return o; }
    let shape = s.e * vec4f(1.0, sqrt(feed), 1.0, 1.0);
    let c = spray_crown(phi, e, s.g.z, shape, s.f, s.g.xy);
    at = c.pos;
    o.across = normalize(spray_crown(phi + 0.02, e, s.g.z, shape, s.f, s.g.xy).pos - c.pos + vec3f(1e-6, 0.0, 0.0));
    o.along = normalize(c.pos - spray_crown(phi, e + 0.03, s.g.z, shape, s.f, s.g.xy).pos + vec3f(0.0, 1e-6, 0.0));
    o.skin = vec4f(phi, e, s.g.z - e * s.e.z, 0.0);
  }
  o.p = s.a.xyz + at;
  o.pos = V.viewProj * vec4f(o.p, 1.0);
  o.skin.w = o.pos.w;
  return o;
}

// Two octaves of ripples that run along the direction of flow.
fn spray_ripple(q: vec2f) -> f32 { return 0.6 * gnoise(q) + 0.4 * gnoise(q * vec2f(2.3, 2.1) + 19.0); }

@fragment
fn spray_sheet_fs(v: SpraySheetV) -> SprayOut {
  let s = sheets[v.id];
  let gap = spray_scene_distance(vec2i(v.pos.xy)) - v.skin.w;
  let open = clamp(gap / 0.02 + 0.5, 0.0, 1.0) * smoothstep(0.1, 0.4, v.skin.w) * s.g.w;
  let d = normalize(v.p - V.eye);
  let across = normalize(v.across);
  let along = normalize(v.along);
  var n = normalize(cross(across, along) + 1e-9);
  if (dot(n, d) > 0.0) { n = -n; }
  let E = V.illuminance * spray_visibility(v.p);
  let seed = s.f.w;
  var col: vec3f;
  var alpha: f32;

  if (s.k.x > 0.5) {
    let q = vec2f(v.skin.x * 1.6, (v.p.y - s.a.y) / s.e.x * 0.55 + seed * 80.0);
    let r0 = spray_ripple(q);
    let wave = vec2f(spray_ripple(q + vec2f(0.12, 0.0)) - r0, spray_ripple(q + vec2f(0.0, 0.12)) - r0) / 0.12;
    n = normalize(n - (across * wave.x + along * wave.y) * 0.34);
    let rays = spray_rays(d, n);
    col = rays.enter * spray_look(v.p, rays.through) + rays.f * spray_look(v.p, rays.mirror) + E * spray_glint(rays, 9.0, V.sun);
    let old = v.skin.z / s.a.w;
    let milk = clamp(0.12 + 0.5 * r0 + 0.35 * smoothstep(0.15, 0.0, v.skin.y) + 0.3 * old, 0.04, 0.75);
    col = mix(col, spray_white(d, V.sun, E, V.ambient), milk);
    alpha = open * smoothstep(old * 1.5 - 0.75, old * 1.5 - 0.35, 0.5 + 0.6 * r0) * smoothstep(1.0, 0.85, s.g.z / s.a.w);
  } else {
    // Streaks run with the flow, towards the rim. The film tears from there; what hangs
    // together longest are the ribs that feed the fingers.
    let finger = spray_finger(v.skin.x, s.e.w, seed);
    let rib = exp(-finger.x * finger.x * 16.0) * (0.3 + 0.7 * finger.y);
    let q = vec2f(v.skin.x * s.e.w * 0.62, v.skin.y * 4.2 + seed * 50.0);
    let r0 = spray_ripple(q);
    let wave = vec2f(spray_ripple(q + vec2f(0.1, 0.0)) - r0, spray_ripple(q + vec2f(0.0, 0.1)) - r0) / 0.1;
    n = normalize(n - (across * wave.x * 0.62 + along * wave.y * 0.22) + across * 0.3 * sin(finger.x * 5.0) * rib);
    if (dot(n, d) > -0.02) { n = normalize(n - d * (dot(n, d) + 0.02)); }
    let c = clamp(-dot(n, d), 0.02, 1.0);
    let f = min(spray_fresnel(c) * 1.9, 1.0);
    let mirror = d + 2.0 * c * n;
    // A film of uneven thickness is a weak prism.
    let through = normalize(d + (across * wave.x + along * wave.y * 0.5) * 0.16);
    let old = v.skin.z / s.a.w;
    let torn = old * 1.45 - 0.52 * rib - 0.30;
    let film = smoothstep(torn - 0.06, torn + 0.10, 0.42 + 0.62 * r0);
    let edge = 1.0 - smoothstep(0.10, 0.42, 0.42 + 0.62 * r0 - torn);
    let rim = smoothstep(0.09, 0.0, v.skin.y);
    let milk = clamp(0.05 + 0.45 * edge + 0.30 * rib + 0.4 * rim + 0.35 * max(r0, 0.0), 0.0, 0.85);
    col = (1.0 - f) * spray_look(v.p, through) + f * spray_look(v.p, mirror)
        + E * (f * min(spray_spot(dot(mirror, V.sun), 0.13), 16.0) + 0.30 * min(spray_spot(dot(through, V.sun), 0.35), 3.0));
    col = mix(col, spray_white(d, V.sun, E, V.ambient), milk);
    alpha = film * open * mix(0.62, 0.95, max(milk, f)) * smoothstep(1.0, 0.8, old) * smoothstep(0.0, 0.16 * s.e.x, v.p.y - s.a.y);
  }
  if (alpha < 0.003) { discard; }
  return SprayOut(vec4f(col * alpha, alpha), vec4f(0.0, 0.0, 0.0, V.reactive * sqrt(alpha)));
}

// --------------------------------------------------------------------------- half size copy of the scene
@group(0) @binding(0) var full: texture_2d<f32>;
@group(0) @binding(1) var fullSmp: sampler;
@vertex fn spray_copy_vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn spray_copy_fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  return textureSampleLevel(full, fullSmp, pos.xy * 2.0 / vec2f(textureDimensions(full)), 0.0);
}
