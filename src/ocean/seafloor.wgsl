// The sea floor around the cay, out to the flat far floor (docs/notes/ocean-scales.md 3.1 and 3.6).
// Requires noise.wgsl, island.wgsl and a uniform `F: SeaFloorParams` (src/ocean/SeaFloor.ts).
// Heights in metres, sea level 0; xz in world metres.
//
// Inside the simulated square sea_floor is island_height, untouched. Outside it is the cay's own shelf by
// distance from the shoreline: island.wgsl's profile without the forced rim, deepening from the shelf
// to the far depth and flat from F.flatAt metres from the origin on. Near the cay the distance is
// island_distance; farther out it is the distance to the cay's ellipse seen from afar (its support
// function), which keeps the isobaths round where the cheap ellipse distance would bulge them on the
// diagonals. Over F.blend metres outside the square the floor runs from the square's edge to that
// shelf, so there is no step at the edge. Optional: a bar F.barDistance off the shoreline with its
// crest F.barCrest deep and one gap.

// Depth below datum s metres off the shoreline (s >= 0): the same curve as island_height for d < 0,
// up to the shelf, with the low ridge near 8.5 m. Without the deepening and without noise.
fn seafloor_profile(s: f32) -> f32 {
  let s1 = 6.0;
  let s2 = 34.0;
  let ramp = 0.100 * s + 0.0052 * max(s - 4.0, 0.0) * max(s - 4.0, 0.0);
  var depth = 3.05 * (1.0 - exp(-ramp / 3.05 * 1.12));
  if (s > s1) {
    let r1 = 0.100 * s1 + 0.0052 * (s1 - 4.0) * (s1 - 4.0);
    let d1 = 3.05 * (1.0 - exp(-r1 / 3.05 * 1.12));
    let slope = exp(-r1 / 3.05 * 1.12) * 1.12 * (0.100 + 0.0104 * (s1 - 4.0));
    let m = slope * (s2 - s1) / (F.shelf - d1);
    let t = min((s - s1) / (s2 - s1), 1.0);
    depth = d1 + (F.shelf - d1) * (m * t * (1.0 - t) * (1.0 - t) + t * t * (3.0 - 2.0 * t));
  }
  let e = (s - 8.5) / 2.2;
  return depth - 0.10 * exp(-e * e);
}

// Distance from the shoreline, positive seawards, for points off the cay. `d` is island_distance(p).
fn seafloor_distance(p: vec2f, d: f32) -> f32 {
  let near = -d;
  let r = p - F.centre;
  let len = max(length(r), 1e-3);
  let far = len - length(F.axes * (r / len));
  return mix(near, far, smoothstep(F.distNear, F.distFar, near));
}

// Weight of the bar at p, s metres off the shoreline: its cross-section, the arc it covers on the
// seaward side, and the gap.
fn seafloor_bar(p: vec2f, s: f32) -> f32 {
  let x = s - F.barDistance;
  let q = clamp(x / select(F.barLand, F.barSea, x > 0.0), -1.0, 1.0);
  let k = 1.0 - q * q;
  let r = p - F.centre;
  let u = r / max(length(r), 1e-3);
  let arc = smoothstep(F.barArc, F.barArc + 0.4, -u.y);
  let off = abs(r.x * F.gapDir.y - r.y * F.gapDir.x);
  let gap = select(1.0, smoothstep(0.5 * F.gapWidth, 0.5 * F.gapWidth + F.gapEdge, off), dot(r, F.gapDir) > 0.0);
  return k * k * k * arc * gap;
}

// The open sea floor, as if there were no simulated square.
fn seafloor_open(p: vec2f) -> f32 {
  let d = island_distance(p);
  let s = seafloor_distance(p, d);
  // Deepening as in island_height, completed by F.flatAt metres from the origin.
  let t = 1.0 - (1.0 - smoothstep(34.0, 190.0, s)) * (1.0 - smoothstep(F.flatFrom, F.flatAt, length(p)));
  var depth = seafloor_profile(s) + (F.farDepth - F.shelf) * t;
  if (F.bar > 0.5) {
    // The bar lifts the floor towards a level crest: exactly F.barCrest deep at F.barDistance. It never
    // digs: a crest set deeper than the floor there leaves the floor as it is.
    depth = min(depth, mix(depth, F.barCrest, seafloor_bar(p, s)));
  }
  // The broad undulation of island_height near the shore.
  let near = exp(-abs(d) / 7.0);
  return -depth + 0.055 * near * gnoise(p * 0.42 + 2.2) + 0.022 * gnoise(p * 0.9 + 31.0) * smoothstep(-12.0, 3.0, d);
}

fn sea_floor(p: vec2f) -> f32 {
  let outside = length(max(abs(p) - vec2f(F.squareHalf), vec2f(0.0)));
  if (outside <= 0.0) { return island_height(p); }
  let edge = island_height(clamp(p, vec2f(-F.squareHalf), vec2f(F.squareHalf)));
  return mix(edge, seafloor_open(p), smoothstep(0.0, F.blend, outside));
}
