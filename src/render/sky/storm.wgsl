// Volumetric 3D rain streaks and procedural forked lightning bolts.
// Drawn onto the wet HDR target before underwater medium and temporal resolve.
// Reversed depth buffer: max(depthScene, depthWater) > pos.z means occluded.

struct StormSeg {
  p0: vec4f, // xyz start in world space, w width in metres
  p1: vec4f, // xyz end in world space, w brightness multiplier
}

@group(0) @binding(0) var<uniform> P: StormParams;
@group(0) @binding(1) var depthScene: texture_depth_2d;
@group(0) @binding(2) var depthWater: texture_depth_2d;
@group(0) @binding(3) var<storage, read> segs: array<StormSeg>;

struct BoltOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) energy: f32,
  @location(2) dist: f32,
}

@vertex fn bolt_vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> BoltOut {
  let s = segs[ii];
  let a = s.p0.xyz;
  let b = s.p1.xyz;
  let mid = 0.5 * (a + b);
  let toEye = normalize(P.eye - mid);
  let dir = b - a;
  let segLen = max(length(dir), 0.01);
  let axis = dir / segLen;
  var side = cross(axis, toEye);
  let sl = length(side);
  if (sl < 1e-4) { side = vec3f(1.0, 0.0, 0.0); } else { side /= sl; }

  let dist = length(P.eye - mid);
  // Keep even distant bolts at least ~1.5 pixels wide so they never break up or alias out.
  let minWorld = max(dist * P.pixelAngle * 4.5, 0.35);
  let halfW = max(s.p0.w, minWorld);
  let ext = halfW * 0.45;

  // 2 triangles (6 vertices) forming a quad along the segment.
  var corners = array<vec2f, 6>(
    vec2f(-1.0, 0.0), vec2f(1.0, 0.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, 0.0), vec2f(1.0, 1.0)
  );
  let c = corners[vi];
  let along = mix(a - axis * ext, b + axis * ext, c.y);
  let world = along + side * (c.x * halfW);
  let clip = P.viewProj * vec4f(world, 1.0);
  return BoltOut(clip, c, s.p1.w * P.boltIntensity, dist);
}

struct StormFragOut {
  @location(0) color: vec4f,
  @location(1) motion: vec4f,
}

@fragment fn bolt_fs(v: BoltOut) -> StormFragOut {
  let px = vec2i(v.pos.xy);
  let occl = max(
    textureLoad(depthScene, px + vec2i(P.sceneOffset), 0),
    textureLoad(depthWater, px, 0)
  );
  if (occl > v.pos.z) { discard; }

  let x = abs(v.uv.x);
  // Blazing white-violet plasma core + broad soft electric-blue corona.
  let core = exp(-x * x * 46.0);
  let inner = exp(-x * x * 8.5);
  let halo = exp(-x * x * 2.1) * (1.0 - smoothstep(0.65, 1.0, x));
  let haze = exp(-v.dist * 0.00038);
  let col = (vec3f(1.0, 0.99, 1.0) * core * 2.4 + vec3f(0.68, 0.80, 1.0) * inner * 0.85 + vec3f(0.32, 0.48, 1.0) * halo * 0.35) * v.energy * haze;
  let alpha = clamp(core + halo * 0.4, 0.0, 1.0);
  return StormFragOut(vec4f(col, 0.0), vec4f(0.0, 0.0, 0.0, alpha * 4.0));
}

// ---------------------------------------------------------------------------
// Volumetric GPU rain streaks wrapping around the camera
// ---------------------------------------------------------------------------

fn storm_hash3(u: u32) -> vec3f {
  var x = u * 747796405u + 2891336453u;
  var y = (u ^ (u >> 11u)) * 277803737u + 1442695041u;
  var z = (u * 1664525u + 1013904223u) ^ (x >> 13u);
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  y = ((y >> ((y >> 28u) + 4u)) ^ y) * 277803737u;
  z = ((z >> ((z >> 28u) + 4u)) ^ z) * 277803737u;
  x ^= x >> 22u;
  y ^= y >> 22u;
  z ^= z >> 22u;
  return vec3f(vec3u(x, y, z) >> vec3u(8u)) / 16777216.0;
}

struct RainOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) alpha: f32,
  @location(2) glint: f32,
}

@vertex fn rain_vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> RainOut {
  let h = storm_hash3(ii + 1337u);
  let h2 = storm_hash3(ii * 17u + 9187u);
  let far = h2.z > 0.72;
  let boxSize = select(vec3f(30.0, 18.0, 30.0), vec3f(68.0, 28.0, 68.0), far);

  // Wind-slanted fall velocity.
  let fall = 9.2 + 3.2 * h2.x;
  let windVel = vec3f(P.wind.x * 1.15, -fall, P.wind.y * 1.15);
  let speed = length(windVel);
  let dir = windVel / speed;

  // Wrap deterministically inside the camera-centred box so rain never stops when moving.
  let worldSeed = h * boxSize + windVel * P.time;
  let rel = fract((worldSeed - P.eye) / boxSize + 0.5) - 0.5;
  let p = P.eye + rel * boxSize;

  // Never draw drops below sea level (they have already hit the ocean).
  let dist = length(p - P.eye);
  let above = smoothstep(-0.15, 0.25, p.y - P.seaLevel);
  if (above <= 0.001 || dist < 0.45) {
    return RainOut(vec4f(2.0, 2.0, 0.0, 1.0), vec2f(0.0), 0.0, 0.0);
  }

  // Camera-facing ribbon along the rain streak direction.
  let toEye = (P.eye - p) / dist;
  var side = cross(dir, toEye);
  let sl = length(side);
  if (sl < 1e-4) { side = vec3f(1.0, 0.0, 0.0); } else { side /= sl; }

  let streakLen = (0.28 + 0.22 * h2.y) * (speed / 10.0) * select(1.0, 1.35, far);
  let halfW = max(select(0.0055, 0.011, far) * (0.7 + 0.6 * h2.x), dist * P.pixelAngle * 0.65);

  var corners = array<vec2f, 6>(
    vec2f(-1.0, 0.0), vec2f(1.0, 0.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, 0.0), vec2f(1.0, 1.0)
  );
  let c = corners[vi];
  let world = p + dir * ((c.y - 0.5) * streakLen) + side * (c.x * halfW);
  let clip = P.viewProj * vec4f(world, 1.0);

  let nearFade = smoothstep(0.45, 1.8, dist);
  let farFade = 1.0 - smoothstep(boxSize.x * 0.30, boxSize.x * 0.49, dist);
  let alpha = nearFade * farFade * above * select(0.28, 0.16, far) * (0.45 + 0.55 * P.rain);
  let glint = 0.6 + 0.8 * h2.x;
  return RainOut(clip, c, alpha, glint);
}

@fragment fn rain_fs(v: RainOut) -> StormFragOut {
  if (v.alpha <= 0.002) { discard; }
  let px = vec2i(v.pos.xy);
  let occl = max(
    textureLoad(depthScene, px + vec2i(P.sceneOffset), 0),
    textureLoad(depthWater, px, 0)
  );
  if (occl > v.pos.z) { discard; }

  let across = 1.0 - abs(v.uv.x);
  let along = smoothstep(0.0, 0.25, v.uv.y) * (1.0 - smoothstep(0.75, 1.0, v.uv.y));
  let a = v.alpha * across * across * along;
  if (a <= 0.001) { discard; }
  let light = P.rainColor * v.glint;
  return StormFragOut(vec4f(light * a, a), vec4f(0.0, 0.0, 0.0, a * 2.5));
}
