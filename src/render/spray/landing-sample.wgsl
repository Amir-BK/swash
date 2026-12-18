// Reads the landing map. window = centre xz and width in metres (Spray.landing.window).
// Returns: water slope xz to add, foam density to add, sand moisture to take as a minimum.
// Foam is stiff, so damp the slope where foam covers the water: slope * (1 - 0.8 * cover).
fn spray_landing(map: texture_2d<f32>, smp: sampler, xz: vec2f, window: vec3f) -> vec4f {
  if (window.z <= 0.0) { return vec4f(0.0); }
  let q = (xz - window.xy) / window.z + 0.5;
  let e = min(min(q.x, 1.0 - q.x), min(q.y, 1.0 - q.y));
  if (e <= 0.0) { return vec4f(0.0); }
  let m = textureSampleLevel(map, smp, q, 0.0) * smoothstep(0.0, 0.05, e);
  // Many rings on top of each other do not get steeper without end.
  return vec4f(m.xy / (1.0 + 2.0 * length(m.xy)), min(m.z, 1.0), m.w);
}
