// Light on thin leaves, for the plant materials. Requires the libraries every surface material has (Surfaces.base:
// frame, common, noise, shadow, caustic, sky and sand with water_light and bed_height), like solid.wgsl, whose
// lighting it follows. Leaves differ from stones in
// three ways: both sides are lit, light shines through them, and a canopy shades its own lower parts.

/** The sun's shadow in one bilinear comparison: thin leaves need no soft edges, and it costs 4 instead of 56 reads. */
fn life_shadow(map: texture_depth_2d_array, p: vec3f, towards: vec3f) -> f32 {
  let size = f32(textureDimensions(map).x);
  var q = (frame_shadow0() * vec4f(p + towards * 0.01, 1.0)).xyz;
  var layer = 0;
  var bias = 0.005 / 90.0;
  if (any(abs(q.xy - 0.5) > vec2f(0.48))) {
    layer = 1;
    bias = 0.02 / 90.0;
    q = (frame_shadow1() * vec4f(p + towards * 0.04, 1.0)).xyz;
    if (any(abs(q.xy - 0.5) > vec2f(0.495)) || q.z > 1.0 || q.z < 0.0) { return 1.0; }
  }
  return shadow_compare(map, q.xy, layer, size, q.z - bias);
}

fn life_light(heights: texture_2d<f32>, surf: texture_2d<f32>, foam: texture_2d<f32>, caustics: texture_2d<f32>, shadowMap: texture_depth_2d_array,
    occlusion: texture_2d<f32>, skyMap: texture_2d<f32>, smp: sampler, s: life_Leaf, p: vec3f) -> vec3f {
  let sun = frame_sun().xyz;
  let E = frame_sunLight().rgb;
  let V = normalize(frame_eye().xyz - p);
  let N = s.normal;
  var light = water_light(surf, foam, caustics, smp, p);
  // Inside the outline of a stone the water map marks the stone (a negative depth) and water_light finds no water.
  // Seaweed below a bulge or on a flank is in the water all the same: below the level of the water around the stone,
  // which the map keeps there. Without caustics, the stone shades it anyway.
  if (light.depth <= 0.0) {
    let here = textureSampleLevel(surf, smp, domain_uv(p.xz), 0.0).xy;
    let depth = here.x - p.y;
    if (here.y < 0.0 && depth > 0.0) {
      let sigma = frame_water().rgb + 0.35 * frame_water().w;
      let shear = frame_caustic().zw;
      light.sun = exp(-sigma * depth * sqrt(1.0 + dot(shear, shear))) * mix(1.0, water_beam(frame_sun().xyz), smoothstep(0.0, 0.004, depth));
      light.sky = exp(-sigma * depth * 1.25) * 0.93;
      light.depth = depth;
    }
  }
  let under = smoothstep(0.0, 0.02, light.depth);
  // Below the surface the light arrives along the refracted ray.
  let flat = normalize(vec3f(sun.x, 1.333 * sqrt(max(1.0 - (1.0 - sun.y * sun.y) / 1.777, 0.0)), sun.z));
  let L = normalize(mix(sun, flat, under));
  let nl = dot(N, L);
  // Look the shadow up from the lit side, so a leaf does not shade itself.
  let vis = life_shadow(shadowMap, p, select(-N, N, nl >= 0.0)) * smoothstep(-0.03, 0.06, sun.y) * frame_cloud(p);
  let direct = E * light.sun * vis;
  var c = (s.albedo * max(nl, 0.0) + s.transmit * max(-nl, 0.0)) / LIFE_PI * direct;

  // Sky above, warm sand below; the beach hides the low sky near the ground, the canopy its own inside.
  let above = p.y - bed_height(heights, smp, p.xz);
  let foot = textureSampleLevel(occlusion, smp, domain_uv(p.xz), 0.0).x;
  let open = s.ao * mix(0.25 + 0.75 * foot, 1.0, smoothstep(0.0, 0.6, above));
  let down = 0.5 - 0.5 * N.y;
  let ground = vec3f(0.36, 0.27, 0.18) * (E * max(sun.y, 0.0) * 0.6 + frame_ambient(vec3f(0.0, 1.0, 0.0))) * (1.0 - 0.6 * under);
  let front = frame_ambient(N) * (1.0 - 0.5 * down) + ground * down;
  let back = frame_ambient(-N) * (0.5 + 0.5 * down) + ground * (1.0 - down);
  c += (s.albedo * front + s.transmit * back) / LIFE_PI * open * light.sky;
  // A campfire nearby (world/camp), on both sides of the blade.
  c += (s.albedo * fire_light(p, N) + s.transmit * fire_light(p, -N)) / LIFE_PI * open * (1.0 - under);

  // A waxy or wet skin. Under water leaf and water have about the same index: the highlight goes.
  let f0 = s.f0 * (1.0 - 0.93 * under);
  let nv = max(dot(N, V), 0.04);
  let nls = max(dot(N, sun), 0.0);
  if (nls > 0.0) {
    let H = normalize(V + sun);
    let a = max(s.roughness * s.roughness, 0.003);
    let k = 0.5 * a;
    let visibility = 0.25 / ((nls * (1.0 - k) + k) * (nv * (1.0 - k) + k));
    // Schlick's rise at grazing angles needs a large step in index: it goes under water as well.
    let fh = f0 + (1.0 - f0) * pow(1.0 - max(dot(V, H), 0.0), 5.0) * (1.0 - under);
    c += E * light.sun * vis * nls * ggx(max(dot(N, H), 0.0), a) * visibility * fh;
  }
  let R = reflect(-V, N);
  let grazing = pow(1.0 - nv, 5.0) * (1.0 - s.roughness) * (1.0 - s.roughness);
  let sky = sky_reflection(skyMap, smp, normalize(vec3f(R.x, max(R.y, 0.02), R.z)), s.roughness);
  let seen = mix(ground / LIFE_PI, sky, smoothstep(-0.25, 0.15, R.y));
  c += seen * (f0 + (1.0 - f0) * grazing * (1.0 - under)) * open * mix(1.0, 0.25, under);
  return c;
}
