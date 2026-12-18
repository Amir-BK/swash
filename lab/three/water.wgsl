fn lab_water(world: vec3f, now: vec3f, before: vec3f, px: vec4f) -> LabSurface {
  let f = F.value[0];
  let toEye = f.eye - world;
  let dist = length(toEye);
  let v = toEye / dist;

  var slope = textureSample(waves, waves_sampler, world.xz / 23.0, 0).yz + textureSample(waves, waves_sampler, world.xz / 5.3, 1).yz * 1.3;
  let uv = world.xz / 72.0 + 0.5;
  let e = 1.0 / 1024.0;
  let inside = step(max(abs(world.x), abs(world.z)), 35.5);
  slope += inside * vec2f(
    textureSampleLevel(ripples, ripples_sampler, uv + vec2f(e, 0.0), 0.0).x - textureSampleLevel(ripples, ripples_sampler, uv - vec2f(e, 0.0), 0.0).x,
    textureSampleLevel(ripples, ripples_sampler, uv + vec2f(0.0, e), 0.0).x - textureSampleLevel(ripples, ripples_sampler, uv - vec2f(0.0, e), 0.0).x) / (2.0 * e * 72.0);
  let n = normalize(vec3f(-slope.x, 1.0, -slope.y));

  // Refraction: read the picture behind the water, displaced by the surface normal and the depth of water there.
  let here = px.xy * f.invSize;
  let surface = -dot(toEye, f.forward);           // distance along the view axis
  let stretch = dist / surface;
  let straight = textureSampleLevel(snapshotDistance, snapshotDistance_sampler, here, 0.0).x;
  let reach = clamp((straight - surface) * stretch, 0.0, 2.5);
  let offset = (f.viewProj * vec4f(-n.x, 0.0, -n.z, 0.0)).xy * vec2f(0.5, -0.5) * reach * 0.25 / surface;
  var bent = here + offset;
  if (textureSampleLevel(snapshotDistance, snapshotDistance_sampler, bent, 0.0).x < surface) { bent = here; }
  let path = max((textureSampleLevel(snapshotDistance, snapshotDistance_sampler, bent, 0.0).x - surface) * stretch, 0.0);
  let transmittance = exp(-vec3f(0.62, 0.115, 0.085) * path * 1.7);
  let body = vec3f(0.07, 0.36, 0.37) * (0.35 + 0.65 * lab_shadow(world, n, px.xy));
  var c = textureSampleLevel(snapshotColour, snapshotColour_sampler, bent, 0.0).rgb * transmittance + body * (1.0 - transmittance);

  let fresnel = lab_fresnel(dot(n, v), 0.02);
  let r = reflect(-v, n);
  c = mix(c, lab_sky(vec3f(r.x, abs(r.y), r.z)), fresnel);
  let h = normalize(f.sun + v);
  let widen = clamp(0.06 + 0.0025 * dist, 0.06, 0.28);
  c += lab_SUN * min(lab_ggx(max(dot(n, h), 0.0), widen), 60.0) * lab_fresnel(dot(h, v), 0.02) * 0.25 * max(dot(n, f.sun), 0.0);

  // A thin lacy rim where the water runs out.
  let lace = lab_fbm(world.xz * 9.0 + slope * 2.0) + 0.35 * lab_noise(world.xz * 60.0);
  let foam = smoothstep(0.20, 0.02, path) * smoothstep(0.34, 0.72, lace);
  c = mix(c, vec3f(2.6, 2.6, 2.7) * (0.35 + 0.65 * max(f.sun.y, 0.0) * 1.4), foam * 0.85);
  c = mix(textureSampleLevel(snapshotColour, snapshotColour_sampler, here, 0.0).rgb, c, smoothstep(0.0, 0.015, path));

  var o: LabSurface;
  o.colour = vec4f(c, 1.0);
  o.motion = lab_motion(now, before);
  return o;
}
