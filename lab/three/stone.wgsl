fn lab_stone(world: vec3f, normal: vec3f, local: vec3f, now: vec3f, before: vec3f, px: vec4f) -> LabSurface {
  let f = F.value[0];
  let v = normalize(f.eye - world);
  var n = normalize(normal);
  let w = abs(n) / (abs(n.x) + abs(n.y) + abs(n.z));
  let q = world * 1.0;
  let mottled = lab_fbm(local.yz * 3.0) * w.x + lab_fbm(local.xz * 3.0) * w.y + lab_fbm(local.xy * 3.0) * w.z;
  let speck = lab_noise(local.yz * 70.0) * w.x + lab_noise(local.xz * 70.0) * w.y + lab_noise(local.xy * 70.0) * w.z;
  n = normalize(n + (vec3f(lab_noise(local.yz * 26.0), lab_noise(local.zx * 26.0), lab_noise(local.xy * 26.0)) - 0.5) * 0.30);
  var albedo = mix(vec3f(0.30, 0.27, 0.235), vec3f(0.56, 0.51, 0.45), mottled * 1.1);
  albedo *= 1.0 - 0.55 * smoothstep(0.66, 0.80, speck);
  let wet = smoothstep(0.16, 0.02, q.y);
  albedo *= mix(1.0, 0.45, wet);
  var o: LabSurface;
  o.colour = vec4f(lab_lit(albedo, n, v, mix(0.7, 0.28, wet), lab_shadow(world, normalize(normal), px.xy)), 1.0);
  o.motion = lab_motion(now, before);
  return o;
}
