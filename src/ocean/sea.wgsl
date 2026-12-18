// The sea field (docs/notes/ocean-scales.md 3.2): the linear mild-slope equations per swell
// component, stepped in a pseudo time to their steady state. Complex amplitudes: eta = Re{Z e^(-i w t)},
// flux Q = Re{P e^(-i w t)}.
//
//   dZ/dt = i w Z - (1/n) div P              (n = cg / c)
//   dP/dt = i w P - c cg grad Z
//
// Stored is only the scattered part: Z - Zin and P - Pin, with Zin the incoming plane wave over the far
// floor. The kernels work on the total field, so the incoming sea needs no memory and the floor alone
// makes the scattered part. Leapfrog on a staggered grid (Z in cell centres, P on the +x and +z faces
// as water.wgsl), fourth-order differences. In the rotating variables of the steady state one step is
//
//   P' = e^(i w dt) P - dt e^(i w dt/2) c cg grad Z
//   Z' = e^(i w dt) Z - dt e^(i w dt/2) (W^2 / (n w^2)) div P'      W = 2 sin(w dt / 2) / dt
//
// whose fixed point is Berkhoff's mild-slope equation, div(c cg grad Z) + k^2 c cg Z = 0, exactly: the
// factor W^2 / w^2 takes out the time step. The incoming wave uses the wavenumber that the fourth-order
// stencil turns into k exactly (SeaField.ts), so over the far floor it is a solution of the scheme
// itself and makes no scattered part.
//
// Losses act on the total field and on Z and P alike, which keeps their impedance and reflects nothing:
// breaking D (energy per second, half on Z and half on P), the absorbing shore mu. The sponge sigma acts
// on the scattered part only: it lets the incoming sea through and swallows what the cay sends out.
//
// Requires: SeaGrid (uniform G), SeaWave, the constants SEA_G (GRAVITY), SEA_WALLS and SEA_LONG, and the storage access
// zs_load/zs_store, px_load/px_store, pz_load/pz_store (SeaField.ts writes them, f32 or packed f16).
// cells: x = depth (below -100: a wall), y = sponge sigma, z = shore loss mu, w = breaking D, all 1/s.

struct SeaWave {
  a: vec4f,     // incoming wavenumber x, z (the scheme's), amplitude, angular frequency w
  b: vec4f,     // pseudo time step dt, W, c cg and n over the far floor
  c: vec4f,     // e^(i w dt) xy, e^(i w dt / 2) zw
  d: vec4f,     // modified wavenumber x, z (grad of Zin is i times it), c cg far / W, 0
  e: vec4f,     // e^(i kx dx) xy, e^(i kz dx) zw: one cell
  f: vec4f,     // e^(i kx dx / 2) xy, e^(i kz dx / 2) zw: half a cell
  phase: vec4u, // phase of Zin at the centre of cell (0, 0), per cell in x, per cell in z, in 2^-32 turns
}

@group(0) @binding(0) var<uniform> G: SeaGrid;
@group(0) @binding(1) var<storage, read> waves: array<SeaWave>;
@group(0) @binding(2) var<storage, read_write> cells: array<vec4f>;

fn sea_cmul(a: vec2f, b: vec2f) -> vec2f { return vec2f(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x); }
fn sea_conj(a: vec2f) -> vec2f { return vec2f(a.x, -a.y); }
fn sea_i(a: vec2f) -> vec2f { return vec2f(-a.y, a.x); }

// Wavenumber, c cg and n for angular frequency w in water h deep (Newton from Eckart's estimate), or
// the long-wave limit for tests.
fn sea_coefficients(w: f32, h: f32) -> vec3f {
  if (SEA_LONG) { return vec3f(w / sqrt(SEA_G * h), SEA_G * h, 1.0); }
  let deep = w * w / SEA_G;
  var k = deep / sqrt(tanh(max(deep * h, 1e-4)));
  for (var it = 0; it < 4; it++) {
    let t = tanh(min(k * h, 15.0));
    k -= (SEA_G * k * t - w * w) / (SEA_G * (t + k * h * (1.0 - t * t)));
  }
  let kh = min(k * h, 15.0);
  let n = 0.5 + kh / sinh(2.0 * kh);
  let c = w / k;
  return vec3f(k, n * c * c, n);
}

// Incoming wave at the centre of cell (i, j); i, j may lie outside the grid.
fn sea_incoming(w: SeaWave, i: i32, j: i32) -> vec2f {
  let turns = w.phase.x + bitcast<u32>(i) * w.phase.y + bitcast<u32>(j) * w.phase.z;
  let angle = f32(bitcast<i32>(turns)) * 1.4629180792671596e-9;
  return w.a.z * vec2f(cos(angle), sin(angle));
}

// Index of cell (i, j) in a component's slice, -1 outside an unwrapped edge.
fn sea_index(i: i32, j: i32) -> i32 {
  let nx = i32(G.dims.x);
  let nz = i32(G.dims.y);
  var a = i;
  var b = j;
  if ((G.dims.w & 1u) != 0u) { a = ((i % nx) + nx) % nx; } else if (i < 0 || i >= nx) { return -1; }
  if ((G.dims.w & 2u) != 0u) { b = ((j % nz) + nz) % nz; } else if (j < 0 || j >= nz) { return -1; }
  return b * nx + a;
}

// Cell data, clamped at unwrapped edges.
fn sea_cell(i: i32, j: i32) -> vec4f {
  let nx = i32(G.dims.x);
  let nz = i32(G.dims.y);
  var a = clamp(i, 0, nx - 1);
  var b = clamp(j, 0, nz - 1);
  if ((G.dims.w & 1u) != 0u) { a = ((i % nx) + nx) % nx; }
  if ((G.dims.w & 2u) != 0u) { b = ((j % nz) + nz) % nz; }
  return cells[b * nx + a];
}

fn sea_wall(i: i32, j: i32) -> bool { return sea_cell(i, j).x < -100.0; }

// Total Z at cell (i, j) given the incoming wave there.
fn sea_total_z(base: u32, i: i32, j: i32, zin: vec2f) -> vec2f {
  let q = sea_index(i, j);
  if (q < 0) { return zin; }
  return zin + zs_load(base + u32(q));
}
fn sea_total_px(base: u32, i: i32, j: i32, pin: vec2f) -> vec2f {
  let q = sea_index(i, j);
  if (q < 0) { return pin; }
  return pin + px_load(base + u32(q));
}
fn sea_total_pz(base: u32, i: i32, j: i32, pin: vec2f) -> vec2f {
  let q = sea_index(i, j);
  if (q < 0) { return pin; }
  return pin + pz_load(base + u32(q));
}

// New scattered flux through one face from the four totals of its stencil.
fn sea_face(w: SeaWave, old: vec2f, pin: vec2f, tm: vec2f, t0: vec2f, t1: vec2f, t2: vec2f, a: vec4f, b: vec4f) -> vec2f {
  let grad = (1.125 * (t1 - t0) - (t2 - tm) / 24.0) / G.dx;
  let ccg = sea_coefficients(w.a.w, max(0.5 * (a.x + b.x), G.hMin)).y;
  let drive = sea_i(w.b.y * pin) - ccg * grad;
  let next = sea_cmul(w.c.xy, old) + w.b.x * sea_cmul(w.c.zw, drive);
  let loss = exp(-(0.25 * (a.w + b.w) + 0.5 * (a.z + b.z)) * w.b.x);
  let sponge = exp(-0.5 * (a.y + b.y) * w.b.x);
  return sponge * (loss * next - (1.0 - loss) * pin);
}

@compute @workgroup_size(8, 8, 1)
fn flux(@builtin(global_invocation_id) gid: vec3u) {
  let nx = G.dims.x;
  let nz = G.dims.y;
  if (gid.x >= nx || gid.y >= nz) { return; }
  let w = waves[gid.z];
  let base = gid.z * nx * nz;
  let at = base + gid.y * nx + gid.x;
  let i = i32(gid.x);
  let j = i32(gid.y);
  let own = cells[gid.y * nx + gid.x];
  let z0 = sea_incoming(w, i, j);
  let t0 = sea_total_z(base, i, j, z0);
  // +x face
  {
    let other = sea_cell(i + 1, j);
    let pin = w.d.z * w.d.x * sea_cmul(z0, w.f.xy);
    var p = -pin;
    if (!(SEA_WALLS && (own.x < -100.0 || other.x < -100.0))) {
      let s = w.e.xy;
      var tm = sea_total_z(base, i - 1, j, sea_cmul(z0, sea_conj(s)));
      let t1 = sea_total_z(base, i + 1, j, sea_cmul(z0, s));
      var t2 = sea_total_z(base, i + 2, j, sea_cmul(z0, sea_cmul(s, s)));
      if (SEA_WALLS) {
        if (sea_wall(i - 1, j)) { tm = t0; }
        if (sea_wall(i + 2, j)) { t2 = t1; }
      }
      p = sea_face(w, px_load(at), pin, tm, t0, t1, t2, own, other);
    }
    px_store(at, p);
  }
  // +z face
  {
    let other = sea_cell(i, j + 1);
    let pin = w.d.z * w.d.y * sea_cmul(z0, w.f.zw);
    var p = -pin;
    if (!(SEA_WALLS && (own.x < -100.0 || other.x < -100.0))) {
      let s = w.e.zw;
      var tm = sea_total_z(base, i, j - 1, sea_cmul(z0, sea_conj(s)));
      let t1 = sea_total_z(base, i, j + 1, sea_cmul(z0, s));
      var t2 = sea_total_z(base, i, j + 2, sea_cmul(z0, sea_cmul(s, s)));
      if (SEA_WALLS) {
        if (sea_wall(i, j - 1)) { tm = t0; }
        if (sea_wall(i, j + 2)) { t2 = t1; }
      }
      p = sea_face(w, pz_load(at), pin, tm, t0, t1, t2, own, other);
    }
    pz_store(at, p);
  }
}

// Divergence along one axis from the four face totals around the cell; walls mirror the flux.
fn sea_divergence(qm2: vec2f, qm1: vec2f, q0: vec2f, q1: vec2f, wm2: bool, wm1: bool, w1: bool, w2: bool) -> vec2f {
  var a = qm2;
  var b = qm1;
  var c = q0;
  var d = q1;
  if (w1) { c = vec2f(0.0); d = -qm1; } else if (w2) { d = vec2f(0.0); }
  if (wm1) { b = vec2f(0.0); a = -c; } else if (wm2) { a = vec2f(0.0); }
  return (1.125 * (c - b) - (d - a) / 24.0) / G.dx;
}

@compute @workgroup_size(8, 8, 1)
fn level(@builtin(global_invocation_id) gid: vec3u) {
  let nx = G.dims.x;
  let nz = G.dims.y;
  if (gid.x >= nx || gid.y >= nz) { return; }
  let w = waves[gid.z];
  let base = gid.z * nx * nz;
  let at = base + gid.y * nx + gid.x;
  let i = i32(gid.x);
  let j = i32(gid.y);
  let own = cells[gid.y * nx + gid.x];
  let z0 = sea_incoming(w, i, j);
  if (SEA_WALLS && own.x < -100.0) {
    zs_store(at, -z0);
    return;
  }
  // Faces i - 3/2 .. i + 3/2 are the +x faces of cells i - 2 .. i + 1.
  let sx = w.e.xy;
  let fx = w.d.z * w.d.x * sea_cmul(z0, w.f.xy);
  let qx0 = sea_total_px(base, i, j, fx);
  let qxm1 = sea_total_px(base, i - 1, j, sea_cmul(fx, sea_conj(sx)));
  let qxm2 = sea_total_px(base, i - 2, j, sea_cmul(fx, sea_conj(sea_cmul(sx, sx))));
  let qx1 = sea_total_px(base, i + 1, j, sea_cmul(fx, sx));
  let sz = w.e.zw;
  let fz = w.d.z * w.d.y * sea_cmul(z0, w.f.zw);
  let qz0 = sea_total_pz(base, i, j, fz);
  let qzm1 = sea_total_pz(base, i, j - 1, sea_cmul(fz, sea_conj(sz)));
  let qzm2 = sea_total_pz(base, i, j - 2, sea_cmul(fz, sea_conj(sea_cmul(sz, sz))));
  let qz1 = sea_total_pz(base, i, j + 1, sea_cmul(fz, sz));
  var div: vec2f;
  if (SEA_WALLS) {
    div = sea_divergence(qxm2, qxm1, qx0, qx1, sea_wall(i - 2, j), sea_wall(i - 1, j), sea_wall(i + 1, j), sea_wall(i + 2, j))
        + sea_divergence(qzm2, qzm1, qz0, qz1, sea_wall(i, j - 2), sea_wall(i, j - 1), sea_wall(i, j + 1), sea_wall(i, j + 2));
  } else {
    div = (1.125 * (qx0 - qxm1) - (qx1 - qxm2) / 24.0 + 1.125 * (qz0 - qzm1) - (qz1 - qzm2) / 24.0) / G.dx;
  }
  let n = sea_coefficients(w.a.w, max(own.x, G.hMin)).z;
  let drive = sea_i(w.b.y * z0) - (w.b.y * w.b.y / (n * w.a.w * w.a.w)) * div;
  let next = sea_cmul(w.c.xy, zs_load(at)) + w.b.x * sea_cmul(w.c.zw, drive);
  let loss = exp(-(own.z + 0.5 * own.w) * w.b.x);
  let sponge = exp(-own.y * w.b.x);
  zs_store(at, sponge * (loss * next - (1.0 - loss) * z0));
}

// Breaking loss per cell from the highest crests of all components together: twice the sum of their
// amplitudes against the depth. D = rate (H / (gamma h))^power, relaxed towards the new value.
@compute @workgroup_size(8, 8, 1)
fn breaking(@builtin(global_invocation_id) gid: vec3u) {
  let nx = G.dims.x;
  let nz = G.dims.y;
  if (gid.x >= nx || gid.y >= nz) { return; }
  let cell = gid.y * nx + gid.x;
  let own = cells[cell];
  var sum = 0.0;
  for (var c = 0u; c < G.dims.z; c++) {
    let w = waves[c];
    sum += length(sea_incoming(w, i32(gid.x), i32(gid.y)) + zs_load(c * nx * nz + cell));
  }
  let ratio = max(2.0 * sum / (G.gamma * max(own.x, G.hMin)), 1e-6);
  var loss = min(G.breakRate * pow(ratio, G.breakPower), G.breakMax);
  if (own.x <= 0.0) { loss = 0.0; }
  cells[cell] = vec4f(own.xyz, mix(own.w, loss, G.breakRelax));
}
