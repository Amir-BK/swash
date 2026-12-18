fn lab_sand(world: vec3f, now: vec3f, before: vec3f, px: vec4f) -> LabSurface {
  let f = F.value[0];
  let toEye = f.eye - world;
  let dist = length(toEye);
  let v = toEye / dist;
  let uv = world.xz / 72.0 + 0.5;
  // Metres per pixel of the final picture: when the resolver upscales, the scene must carry its detail.
  let footprint = max(length(dpdx(world.xz)), length(dpdy(world.xz))) * f.size.x / f.outSize.x;

  // Shape from the height texture, then wind ripples, then single grains.
  let e = 1.0 / 1024.0;
  let dx = textureSampleLevel(sandHeight, sandHeight_sampler, uv + vec2f(e, 0.0), 0.0).x - textureSampleLevel(sandHeight, sandHeight_sampler, uv - vec2f(e, 0.0), 0.0).x;
  let dz = textureSampleLevel(sandHeight, sandHeight_sampler, uv + vec2f(0.0, e), 0.0).x - textureSampleLevel(sandHeight, sandHeight_sampler, uv - vec2f(0.0, e), 0.0).x;
  var slope = vec2f(dx, dz) / (2.0 * e * 72.0);
  let dry = smoothstep(0.02, 0.28, world.y);
  let warp = lab_fbm(world.xz * 0.9) * 5.0;
  let phase = dot(world.xz, vec2f(17.0, 46.0)) + warp * 6.0;
  let rippleGain = dry * lab_detail(footprint, 0.07) * smoothstep(0.30, 0.62, lab_noise(world.xz * 0.35 + 4.0));
  slope += vec2f(0.35, 0.94) * cos(phase + 0.6 * sin(phase)) * 0.16 * rippleGain;
  let lumps = lab_bump(world.xz, 0.035) * 0.22 * lab_detail(footprint, 0.035) + lab_bump(world.xz + 3.3, 0.006) * 0.30 * lab_detail(footprint, 0.006);
  slope += lumps * mix(0.35, 1.0, dry);
  let n = normalize(vec3f(-slope.x, 1.0, -slope.y));

  let patches = lab_fbm(world.xz * 0.5);
  var albedo = mix(vec3f(0.50, 0.375, 0.245), vec3f(0.64, 0.515, 0.36), patches);
  // Grains of 1.3 mm: light quartz, a few dark minerals.
  let grain = lab_hash(floor(world.xz / 0.0013));
  let coarse = lab_hash(floor(world.xz / 0.0031 + 17.0));
  let fine = lab_detail(footprint, 0.0013);
  albedo *= 1.0 + fine * (0.75 * (grain - 0.5) - 0.55 * step(0.955, coarse));
  let wet = 1.0 - dry;
  albedo *= mix(1.0, 0.42, wet);
  let roughness = mix(0.85, 0.34, wet);

  var o: LabSurface;
  o.colour = vec4f(lab_lit(albedo, n, v, roughness, lab_shadow(world, n, px.xy)), 1.0);
  o.motion = lab_motion(now, before);
  return o;
}

// Fades a pattern out once one pixel covers more than about half of its period.
fn lab_detail(footprint: f32, size: f32) -> f32 { return 1.0 - smoothstep(0.45, 1.4, footprint / size); }

// Gradient of value noise, zero mean.
fn lab_bump(p: vec2f, size: f32) -> vec2f {
  let q = p / size;
  let c = lab_noise(q);
  return vec2f(lab_noise(q + vec2f(0.25, 0.0)) - c, lab_noise(q + vec2f(0.0, 0.25)) - c) * 4.0;
}
