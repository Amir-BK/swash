// The undisturbed world: a low sand cay in open water. Requires noise.wgsl and WORLD_WGSL
// (app/contracts.ts: DOMAIN_SIZE, SHELF_DEPTH, FAR_DEPTH, ISLAND_CENTRE, ISLAND_AXES).
// island_distance: signed metres to the mean shoreline, positive inland.

fn island_distance(p: vec2f) -> f32 {
  let warp = vec2f(gnoise(p * 0.055 + 3.1), gnoise(p * 0.055 + 41.7)) * 3.6
           + vec2f(gnoise(p * 0.16 + 9.4), gnoise(p * 0.16 + 77.2)) * 0.9;
  let q = p - ISLAND_CENTRE + warp;
  let k0 = length(q / ISLAND_AXES);
  let k1 = max(length(q / (ISLAND_AXES * ISLAND_AXES)), 1e-4);
  // This estimate of the ellipse distance jumps at the very centre: there it depends on the
  // direction only, between the two semi-axes. A smooth minimum levels it off completely
  // before the smaller semi-axis, otherwise the jump shows as a cross in the dunes.
  let d = -k0 * (k0 - 1.0) / k1;
  let cap = 8.5;
  let soft = 3.0;
  let h = clamp(0.5 + 0.5 * (cap - d) / soft, 0.0, 1.0);
  return mix(cap, d, h) - soft * h * (1.0 - h);
}

fn island_height(p: vec2f) -> f32 {
  let d = island_distance(p);
  var y: f32;
  if (d > 0.0) {
    // Foreshore, a soft berm, then a low dune field in the middle.
    let beach = 1.05 * (1.0 - exp(-0.118 * d / 1.05));
    let dune = smoothstep(4.5, 10.0, d) * (0.62 + 0.5 * gnoise(p * 0.085 + 5.0) + 0.16 * gnoise(p * 0.22 + 11.0));
    let berm = 0.05 * exp(-pow((d - 6.2) / 1.4, 2.0));
    y = beach + dune + berm;
  } else {
    let s = -d;
    // Gentle near the waterline, steeper further out. From 6 m out, 0.6 m deep, the floor levels off
    // gently into the shelf around the cay, reached at the rim of the simulated square: the swell
    // feels the bottom over the whole way in and builds up its crests long before it breaks.
    let shelf = SHELF_DEPTH;
    let s1 = 6.0;
    let s2 = 34.0;
    let ramp = 0.100 * s + 0.0052 * max(s - 4.0, 0.0) * max(s - 4.0, 0.0);
    var depth = 3.05 * (1.0 - exp(-ramp / 3.05 * 1.12));
    if (s > s1) {
      // Same depth and slope at s1 as the curve above, level at s2: a cubic Hermite.
      let r1 = 0.100 * s1 + 0.0052 * (s1 - 4.0) * (s1 - 4.0);
      let d1 = 3.05 * (1.0 - exp(-r1 / 3.05 * 1.12));
      let slope = exp(-r1 / 3.05 * 1.12) * 1.12 * (0.100 + 0.0104 * (s1 - 4.0));
      let m = slope * (s2 - s1) / (shelf - d1);
      let t = min((s - s1) / (s2 - s1), 1.0);
      depth = d1 + (shelf - d1) * (m * t * (1.0 - t) * (1.0 - t) + t * t * (3.0 - 2.0 * t));
    }
    y = -depth + 0.10 * exp(-pow((s - 8.5) / 2.2, 2.0));
    y -= (FAR_DEPTH - SHELF_DEPTH) * smoothstep(34.0, 190.0, s);
    // Over the last 8 m to the rim of the simulated square (DOMAIN_SIZE wide) the floor goes to the
    // shelf on every side: the swell that drives the rim was made for that depth, and the open sea
    // outside starts there (bed_far). The cay's ends come within 13 m of the side rims; nearer than
    // 5 m to the shore, under 0.6 m of water, nothing changes.
    let rim = 0.5 * DOMAIN_SIZE - max(abs(p.x), abs(p.y));
    y = mix(y, -shelf, (1.0 - smoothstep(0.0, 8.0, rim)) * smoothstep(5.0, 8.0, s));
  }
  // Broad undulation everywhere, beach cusps near the waterline.
  let near = exp(-abs(d) / 7.0);
  y += 0.055 * near * gnoise(p * 0.42 + 2.2) + 0.022 * gnoise(p * 0.9 + 31.0) * smoothstep(-12.0, 3.0, d);
  return y;
}
