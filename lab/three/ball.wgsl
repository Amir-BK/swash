fn lab_ball(world: vec3f, normal: vec3f, local: vec3f, now: vec3f, before: vec3f, px: vec4f) -> LabSurface {
  let f = F.value[0];
  let n = normalize(normal);
  let v = normalize(f.eye - world);
  let sector = u32(floor((atan2(local.z, local.x) / 6.2831853 + 0.5) * 6.0)) % 6u;
  var colours = array<vec3f, 3>(vec3f(0.80, 0.80, 0.76), vec3f(0.62, 0.055, 0.04), vec3f(0.04, 0.17, 0.48));
  var albedo = colours[sector % 3u];
  if (abs(local.y) > 0.94) { albedo = colours[0]; }
  var c = lab_lit(albedo, n, v, 0.32, lab_shadow(world, n, px.xy));
  c += lab_sky(reflect(-v, n)) * lab_fresnel(dot(n, v), 0.04) * 0.6;
  var o: LabSurface;
  o.colour = vec4f(c, 1.0);
  o.motion = lab_motion(now, before);
  return o;
}
