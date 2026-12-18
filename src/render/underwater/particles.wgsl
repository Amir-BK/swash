// Matter in the water: drifting motes and air bubbles. Both live on the GPU and are drawn as
// camera facing quads after the temporal resolve, which would otherwise erase anything
// that is small and moves. Prepended: UnderFrame, optics.wgsl, level hook, under_State.

@group(0) @binding(0) var<uniform> F: UnderFrame;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var surf: texture_2d<f32>;
@group(0) @binding(3) var heights: texture_2d<f32>;
@group(0) @binding(4) var flowTex: texture_2d<f32>;
@group(0) @binding(5) var foamTex: texture_2d<f32>;
@group(0) @binding(6) var lightTex: texture_2d<f32>;
@group(0) @binding(7) var lineTex: texture_2d<f32>;
@group(0) @binding(8) var<storage, read> S: under_State;
@group(0) @binding(9) var depthScene: texture_depth_2d;
@group(0) @binding(10) var depthWater: texture_depth_2d;
@group(0) @binding(11) var image: texture_2d<f32>;
@group(0) @binding(12) var<storage, read_write> motes: array<vec4f>;      // xyz, radius in m
@group(0) @binding(13) var<storage, read_write> bubbles: array<Bubble>;
@group(0) @binding(14) var<storage, read> motesIn: array<vec4f>;
@group(0) @binding(15) var<storage, read> bubblesIn: array<Bubble>;
@group(0) @binding(16) var<uniform> E: BubbleEvents;

struct Bubble {
  at: vec3f,
  radius: f32,  // m, 0 = free
  velocity: vec3f,
  life: f32,    // seconds left; negative while it sits at the surface
}

const EVENTS = 16;
struct BubbleEvents {
  total: u32, cursor: u32, capacity: u32, count: u32,
  // xyz centre, w radius of the cloud | velocity, w spread in m/s | from, to: first and last index, smallest and largest radius in m
  place: array<vec4f, EVENTS>,
  push: array<vec4f, EVENTS>,
  size: array<vec4f, EVENTS>,
}

fn domain(xz: vec2f) -> vec2f { return xz / DOMAIN_SIZE + 0.5; }
fn rand4(seed: vec2u) -> vec4f {
  var v = vec4u(seed.x, seed.y, seed.x ^ 0x9e3779b9u, seed.y + 0x7f4a7c15u) * 1664525u + 1013904223u;
  v.x += v.y * v.w; v.y += v.z * v.x; v.z += v.x * v.y; v.w += v.y * v.z;
  v ^= v >> vec4u(16u);
  v.x += v.y * v.w; v.y += v.z * v.x; v.z += v.x * v.y; v.w += v.y * v.z;
  return vec4f(v >> vec4u(8u)) * 5.9604645e-8;
}
fn ball(r: vec4f) -> vec3f {
  let y = r.x * 2.0 - 1.0;
  let a = r.y * 6.2831853;
  let s = sqrt(max(1.0 - y * y, 0.0));
  return vec3f(cos(a) * s, y, sin(a) * s) * pow(r.z, 1.0 / 3.0);
}

/** Slow eddies, a few centimetres per second. */
fn eddies(p: vec3f, t: f32) -> vec3f {
  let q = p * 2.1;
  return 0.014 * vec3f(sin(q.y * 1.7 + 0.31 * t) + cos(q.z * 1.3 - 0.23 * t), 0.7 * (sin(q.z * 1.9 + 0.27 * t) + cos(q.x * 1.1 + 0.19 * t)), sin(q.x * 1.5 - 0.29 * t) + cos(q.y * 2.3 + 0.21 * t))
    + 0.006 * vec3f(sin(q.z * 6.1 + t), sin(q.x * 5.3 - 1.1 * t), sin(q.y * 6.7 + 0.9 * t));
}

/** Horizontal flow comes from the simulation, vertical from the rise of the surface above. */
fn current(p: vec3f, water: vec2f) -> vec3f {
  let f = textureSampleLevel(flowTex, smp, domain(p.xz), 0.0);
  let up = clamp(1.0 - (water.x - p.y) / max(water.y, 0.05), 0.0, 1.0);
  return vec3f(f.x, f.w * up, f.y);
}

// ---------------------------------------------------------------------------
// Motes: plankton, sand dust, flakes. Three nested boxes around the eye, so most of them
// are close enough to be seen.
// ---------------------------------------------------------------------------
fn mote_span(i: u32) -> f32 { return array<f32, 4>(1.3, 1.3, 3.4, 8.0)[i & 3u]; }

@compute @workgroup_size(64)
fn moveMotes(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= arrayLength(&motes)) { return; }
  var m = motes[i];
  let span = mote_span(i);
  if (m.w <= 0.0) {
    let r = rand4(vec2u(i, 77u));
    // Many fine specks, few flakes.
    let size = mix(0.00006, 0.00055, pow(r.w, 5.0)) * array<f32, 4>(0.8, 1.0, 1.5, 2.6)[i & 3u];
    m = vec4f(F.eye.xyz + (r.xyz - 0.5) * span, size);
  }
  let water = under_water(surf, smp, m.xyz.xz);
  var v = current(m.xyz, water) + eddies(m.xyz, F.rayDown.w);
  v.y -= 0.0012 + 2.5 * m.w;
  let p = m.xyz + v * min(F.dt, 0.05);
  let rel = (p - F.eye.xyz) / span + 0.5;
  motes[i] = vec4f(F.eye.xyz + (fract(rel) - 0.5) * span, m.w);
}

struct Lens { pos: vec4f, px: f32, dist: f32, sharp: f32 }

/** Projects a small sphere; its image is widened by the blur of the lens and never below a pixel. */
fn project(at: vec3f, radius: f32) -> Lens {
  let c = F.viewProj * vec4f(at, 1.0);
  let z = max(c.w, 0.001);
  let perMetre = F.outSize.y / length(F.rayDown.xyz); // pixels per metre at one metre distance
  let sharp = radius / z * perMetre;
  let blur = 0.5 * F.aperture * abs(1.0 / z - 1.0 / F.focus) * perMetre;
  return Lens(c, sqrt(sharp * sharp + blur * blur + 0.5), z, sharp);
}

fn corner(i: u32) -> vec2f { return array<vec2f, 6>(vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0), vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0))[i]; }

fn medium() -> under_Medium { return under_medium(F.absorb.rgb, F.scatter.rgb, F.bed.rgb, F.sun.xyz, F.sunlight.rgb, F.skylight.rgb); }

struct MoteOut { @builtin(position) pos: vec4f, @location(0) at: vec2f, @location(1) light: vec3f, @location(2) alpha: f32, @location(3) dist: f32, @location(4) soft: f32 }

@vertex fn vsMote(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> MoteOut {
  var o = MoteOut(vec4f(0.0, 0.0, -1.0, 1.0), vec2f(0.0), vec3f(0.0), 0.0, 0.0, 1.0);
  let m = motesIn[i];
  let to = m.xyz - F.eye.xyz;
  if (dot(to, F.forward.xyz) < 0.06 || m.w <= 0.0) { return o; }
  let l = project(m.xyz, m.w);
  if (any(abs(l.pos.xy) > vec2f(1.05 * l.pos.w))) { return o; }
  let water = under_water(surf, smp, m.xz);
  if (m.y > water.x - 0.01 || water.y < 0.02) { return o; }
  let dist = length(to);
  let dir = to / dist;
  let med = medium();
  let depth = water.x - m.y;
  let q = (m.xz - F.caustic.zw * m.y - F.caustic.xy) / F.causticExtent + 0.5;
  let s = textureSampleLevel(lightTex, smp, q, 0.0);
  let gain = mix(s.z, s.x, clamp(depth / max(s.y, 0.3), 0.0, 1.0));
  // Specks scatter mostly forwards: they glitter against the light and fade with the sun behind.
  let c = dot(dir, med.sun);
  let phase = 0.30 + 2.6 * under_henyey(c, 0.45) * under_PI;
  let tone = mix(vec3f(0.86, 0.80, 0.66), vec3f(0.95), fract(f32(i) * 0.37));
  o.light = tone / under_PI * (under_sunAt(med, depth) * (gain * phase) + under_skyAt(med, depth) * 0.8) * exp(-(med.absorb + med.scatter) * dist);
  // Fade at the edge of the box so that nothing pops in.
  let rim = smoothstep(0.5, 0.40, max(max(abs(to.x), abs(to.y)), abs(to.z)) / mote_span(i));
  o.alpha = 0.85 * min(l.sharp * l.sharp / (l.px * l.px), 1.0) * rim * smoothstep(0.06, 0.12, l.dist);
  if (o.alpha < 0.0015) { return o; }
  o.at = corner(v);
  o.dist = l.dist;
  o.soft = clamp(l.px / 14.0, 0.0, 1.0);
  o.pos = vec4f(l.pos.xy + o.at * (l.px * 1.6 + 0.7) * 2.0 / F.outSize * l.pos.w, l.pos.zw);
  return o;
}

fn view_depth(z: f32) -> f32 { let far = F.rayCorner.w; return F.eye.w * far / (z * (far - F.eye.w) + F.eye.w); }

/** 0 where something solid, the surface or the air in front of the lens hides the point. */
fn visible(px: vec2f, dist: f32, thick: f32) -> f32 {
  let uv = px / F.outSize;
  let i = vec2i(uv * F.size);
  let z = max(textureLoad(depthScene, i + vec2i(F.sceneOffset), 0), textureLoad(depthWater, i, 0));
  var v = smoothstep(0.0, thick, view_depth(z) - dist);
  if (S.highest > -0.004) {
    let n = vec2f(textureDimensions(lineTex));
    v *= 1.0 - smoothstep(-0.0006, 0.0004, textureSampleLevel(lineTex, smp, (uv * (n - 3.0) + 1.5) / n, 0.0).x);
  }
  return v;
}

@fragment fn fsMote(o: MoteOut) -> @location(0) vec4f {
  let r = length(o.at) * 1.6;
  // Sharp specks are Gaussian, blurred ones a disc with a soft rim like the opening of a lens.
  let spot = exp(-r * r * 1.3) * 1.3;
  let disc = 1.0 - smoothstep(0.72, 1.12, r);
  let a = o.alpha * mix(spot, disc, o.soft) * visible(o.pos.xy, o.dist, 0.01);
  return vec4f(o.light * a, a * 0.8);
}

// ---------------------------------------------------------------------------
// Bubbles
// ---------------------------------------------------------------------------
@compute @workgroup_size(64)
fn spawnBubbles(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= E.total) { return; }
  var k = 0u;
  for (; k < E.count - 1u; k++) { if (f32(i) < E.size[k].y) { break; } }
  let place = E.place[k];
  let push = E.push[k];
  let size = E.size[k];
  let slot = (E.cursor + i) % E.capacity;
  let a = rand4(vec2u(i + E.cursor * 7u, F.index));
  let b = rand4(vec2u(F.index * 31u + i, E.cursor + 5u));
  var o: Bubble;
  o.at = place.xyz + ball(a) * place.w;
  // Entrained air breaks up into a few large and very many small bubbles.
  o.radius = size.z * pow(size.w / size.z, pow(b.x, 2.6));
  o.velocity = push.xyz + ball(vec4f(b.yzw, 0.0)) * push.w;
  o.life = 3.0 + 9.0 * a.w;
  let water = under_water(surf, smp, o.at.xz);
  if (push.w < 0.0) {
    // Surf: only where breaking waves have mixed air into the water.
    let air = textureSampleLevel(foamTex, smp, domain(o.at.xz), 0.0).y;
    o.velocity = vec3f(0.0);
    o.at.y = water.x - 0.02 - 0.45 * b.y * b.y * min(water.y, 1.0);
    if (b.z > air * 1.6) { return; }
  }
  if (o.at.y > water.x - o.radius || water.y < 0.04) { return; }
  bubbles[slot] = o;
}

@compute @workgroup_size(64)
fn moveBubbles(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&bubbles)) { return; }
  var b = bubbles[id.x];
  if (b.radius <= 0.0) { return; }
  let dt = min(F.dt, 0.05);
  let r = b.radius;
  let w = under_water(surf, smp, b.at.xz);
  let level = under_level(b.at.xz, w);
  if (b.life < 0.0) {
    // At the surface: carried along until the film on top breaks.
    b.at += current(b.at, w) * dt;
    b.at.y = level - 0.35 * r;
    b.life += dt;
    if (b.life >= -0.02) { b.radius = 0.0; }
    bubbles[id.x] = b;
    return;
  }
  // Terminal speed: viscous for tiny ones, about 0.24 m/s from 0.7 to 6 mm, then growing again.
  let rise = max(min(r * 330.0, 0.24), 0.7 * sqrt(9.81 * r) * step(0.004, r));
  let wanted = current(b.at, w) + eddies(b.at, F.rayDown.w) * 1.5 + vec3f(0.0, rise, 0.0);
  b.velocity += (wanted - b.velocity) * (1.0 - exp(-dt / mix(0.035, 0.16, clamp(r / 0.006, 0.0, 1.0))));
  b.at += b.velocity * dt;
  let bed = textureSampleLevel(heights, smp, domain(b.at.xz), 0.0).x;
  b.at.y = max(b.at.y, bed + r);
  b.life -= dt;
  if (b.at.y > level - 0.6 * r) {
    let t = rand4(vec2u(id.x, F.index)).x;
    b.life = -(0.06 + 0.7 * t * t * t);
  } else if (b.life <= 0.0) { b.radius = 0.0; }
  bubbles[id.x] = b;
}

struct BubbleOut { @builtin(position) pos: vec4f, @location(0) at: vec2f, @location(1) @interpolate(flat) id: u32, @location(2) dist: f32, @location(3) blur: f32, @location(4) alpha: f32 }

@vertex fn vsBubble(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> BubbleOut {
  var o = BubbleOut(vec4f(0.0, 0.0, -1.0, 1.0), vec2f(0.0), i, 0.0, 0.0, 0.0);
  let b = bubblesIn[i];
  if (b.radius <= 0.0) { return o; }
  let seed = fract(f32(i) * 0.618034);
  let large = smoothstep(0.0006, 0.002, b.radius);
  // Bubbles above a millimetre rise on a spiral and flatten.
  let turn = F.rayDown.w * (26.0 + 14.0 * seed) + seed * 40.0;
  let sway = 0.9 * b.radius * large * step(0.0, b.life);
  let at = b.at + vec3f(cos(turn), 0.0, sin(turn)) * sway;
  if (dot(at - F.eye.xyz, F.forward.xyz) < 0.055) { return o; }
  let l = project(at, b.radius);
  if (any(abs(l.pos.xy) > vec2f(1.1 * l.pos.w))) { return o; }
  let flatten = large * smoothstep(0.001, 0.005, b.radius) * 0.34;
  let tilt = 0.35 * flatten * 3.0 * sin(turn * 1.0);
  let q = corner(v);
  let shape = vec2f(1.0 + 0.5 * flatten, 1.0 - flatten);
  let s = q * (shape * l.sharp + (l.px - l.sharp) + 1.0);
  let e = vec2f(s.x * cos(tilt) - s.y * sin(tilt), s.x * sin(tilt) + s.y * cos(tilt));
  o.at = q * (1.0 + (l.px - l.sharp + 1.0) / max(l.sharp, 0.05));
  o.dist = l.dist;
  o.blur = (l.px - l.sharp + 0.6) / max(l.sharp, 0.05);
  o.alpha = min(1.0, pow(l.sharp / l.px, 2.0) * 1.6) * smoothstep(0.055, 0.09, l.dist);
  o.pos = vec4f(l.pos.xy + e * 2.0 / F.outSize * l.pos.w, l.pos.zw);
  return o;
}

/**
 * Everything around a bubble, blurred: the bright window above, the water to the sides, the bed
 * below and its mirror image in the surface, all seen through the water in between.
 * depth: of the bubble below the surface, rise: its height above the bed, both in metres.
 */
fn around(d: vec3f, med: under_Medium, depth: f32, rise: f32) -> vec3f {
  let side = under_haze(med, normalize(vec3f(d.x, d.y * 0.2, d.z)), depth, 12.0).light;
  let down = normalize(vec3f(d.x, min(d.y, -0.15), d.z));
  let seen = under_haze(med, down, depth, min(rise / -down.y, 12.0));
  let ground = med.bed / under_PI * (under_sunAt(med, depth + rise) * med.sun.y + under_skyAt(med, depth + rise));
  let below = ground * seen.keep + seen.light;
  let up = under_haze(med, vec3f(0.0, 1.0, 0.0), depth, depth);
  let above = med.sky * 0.62 * up.keep + up.light;
  var c = mix(below, side, smoothstep(-0.55, 0.0, d.y));
  c = mix(c, mix(below, side, 0.4) * 1.1, smoothstep(0.05, 0.4, d.y));
  return mix(c, above, smoothstep(0.60, 0.72, d.y));
}

@fragment fn fsBubble(o: BubbleOut) -> @location(0) vec4f {
  let b = bubblesIn[o.id];
  let rr = dot(o.at, o.at);
  let rho = sqrt(rr);
  let cover = (1.0 - smoothstep(1.0 - 0.5 * o.blur, 1.0 + 0.6 * o.blur, rho)) * o.alpha;
  if (cover < 0.002) { discard; }
  let seen = visible(o.pos.xy, o.dist, 0.004);
  if (seen <= 0.0) { discard; }
  let right = normalize(F.rayRight.xyz);
  let up = -normalize(F.rayDown.xyz);
  let dir = normalize(F.rayCorner.xyz + F.rayRight.xyz * (o.pos.x / F.outSize.x) + F.rayDown.xyz * (o.pos.y / F.outSize.y));
  let p = min(rho, 0.985);
  let e = o.at.x * right + o.at.y * up;
  let side = e / max(rho, 1e-3);
  let n = normalize(side * p - dir * sqrt(1.0 - p * p));
  let med = medium();
  let depth = max(S.level - b.at.y, 0.0);
  let rise = max(b.at.y - (S.level - S.water), 0.05);
  // Total reflection beyond three quarters of the radius: the silver rim.
  let f = under_fresnelUp(sqrt(1.0 - p * p));
  let r = reflect(dir, n);
  var c = around(r, med, depth, rise) * f;
  if (f < 1.0) {
    let turn = 2.0 * (asin(min(p * under_IOR, 1.0)) - asin(p));
    let through = dir * cos(turn) + side * sin(turn);
    let q = F.viewProj * vec4f(through, 0.0);
    let uv = q.xy / max(q.w, 1e-3) * vec2f(0.5, -0.5) + 0.5;
    let rim = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
    let behind = mix(around(through, med, depth, rise), textureSampleLevel(image, smp, clamp(uv, vec2f(0.0), vec2f(1.0)), 0.0).rgb, smoothstep(0.0, 0.1, rim) * step(0.0, q.w));
    c += behind * (1.0 - f);
  }
  // The sun in the film, and its image thrown through the far side.
  let sun = under_sunAt(med, depth);
  c += sun * (pow(max(dot(r, med.sun), 0.0), 420.0) * 14.0 + pow(max(dot(reflect(dir, -n), med.sun), 0.0), 60.0) * 0.25 * (1.0 - f));
  let h = under_haze(med, dir, max(S.depth, 0.0), o.dist);
  c = c * h.keep + h.light;
  let a = cover * seen;
  return vec4f(c * a, a);
}
