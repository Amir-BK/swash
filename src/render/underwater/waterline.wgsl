// The line where the water touches the glass, shared by the medium and the lens pass.
// The including module declares `F: UnderFrame` and `lineTex`, the height of the near plane
// above the water on a coarse grid with one node of border.

const LINE = vec2f(64.0, 36.0);

struct Waterline {
  x: f32,       // distance from the level of the water in pixels, positive in air
  top: f32,     // height of the meniscus in pixels: water pulled up by the glass
  out: vec2f,   // unit vector in the picture, out of the water
  along: f32,   // position along the line in metres
}

/** Cubic B-spline: the grid must not show in the curve. */
fn line_spline(uv: vec2f) -> f32 {
  let p = uv * (LINE - 3.0) + 1.0;
  let i = floor(p);
  let f = p - i;
  let f2 = f * f;
  let f3 = f2 * f;
  let w = array<vec2f, 4>((1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0, (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0, (1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3) / 6.0, f3 / 6.0);
  var sum = 0.0;
  for (var y = 0; y < 4; y++) {
    var row = 0.0;
    for (var x = 0; x < 4; x++) {
      let at = clamp(vec2i(i) + vec2i(x - 1, y - 1), vec2i(0), vec2i(LINE) - 1);
      row += w[x].x * textureLoad(lineTex, at, 0).x;
    }
    sum += w[y].y * row;
  }
  return sum;
}

fn hash11(x: f32) -> f32 { return fract(sin(x * 127.1) * 43758.5453); }
fn noise1(x: f32) -> f32 { let i = floor(x); let f = x - i; return mix(hash11(i), hash11(i + 1.0), f * f * (3.0 - 2.0 * f)); }

/** Pixels per millimetre of meniscus would be about 18; real water climbs up to 3.8 mm. */
fn waterline(uv: vec2f, rows: f32) -> Waterline {
  var o: Waterline;
  let e = 2.0 / rows;
  let v = line_spline(uv);
  let g = vec2f(line_spline(uv + vec2f(e, 0.0)) - v, line_spline(uv + vec2f(0.0, e)) - v) / 2.0;
  let pixel = F.eye.w * length(F.rayDown.xyz) / rows;
  // Looking straight up or down through the surface the whole lens crosses at once.
  o.x = v / max(length(g), 0.15 * pixel);
  o.out = g / max(length(g), 1e-9);
  let near = F.eye.xyz + F.eye.w * (F.rayCorner.xyz + F.rayRight.xyz * uv.x + F.rayDown.xyz * uv.y);
  o.along = dot(near.xz, normalize(F.rayRight.xz + vec2f(1e-5)));
  let t = F.rayDown.w;
  // Ripples run along the edge, 1.3 to 5 cm long and a fraction of a millimetre high.
  let wave = 0.5 + 0.22 * sin(o.along * 251.0 + t * 9.2) + 0.28 * sin(o.along * 139.0 - t * 6.1 + 1.3) + 0.16 * sin(o.along * 487.0 - t * 13.0 + 4.0);
  o.top = F.lineWidth * rows / 1080.0 * (0.55 + 0.9 * max(wave, 0.0) + 0.35 * noise1(o.along * 90.0 + t * 0.7));
  return o;
}
