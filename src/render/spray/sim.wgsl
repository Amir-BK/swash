// Life of the particles: move, land, emit. Requires common.wgsl and the SprayFrame struct.
// The pool is compacted every frame: survivors and newcomers are appended to the other buffer,
// so nothing is drawn or moved that is not in the air.

struct SprayCounts {
  next: atomic<u32>,    // particles written this frame
  rings: atomic<u32>,   // landings on water since start
  specks: atomic<u32>,  // landings on sand since start
  current: u32,         // particles to read this frame
}
struct SprayLanding { xz: vec2f, time: f32, size: f32 }
// a: position, ring radius   b: direction, speed   c: spread, drop radius, air, kind
// d: first index, count, seed, age span
// crown: e shape, f angles, g drift xz, age, first parcel, b.w last parcel
// jet: e shape, f tilt xz, g stone radius, 0, age, first parcel, b.w last parcel
struct SprayOrder { a: vec4f, b: vec4f, c: vec4f, d: vec4f, e: vec4f, f: vec4f, g: vec4f }

@group(0) @binding(0) var<uniform> F: SprayFrame;
@group(0) @binding(1) var<storage, read> source: array<SprayParticle>;
@group(0) @binding(2) var<storage, read_write> dest: array<SprayParticle>;
@group(0) @binding(3) var<storage, read_write> counts: SprayCounts;
@group(0) @binding(4) var<storage, read_write> args: array<u32>;
@group(0) @binding(5) var<storage, read_write> landings: array<SprayLanding>;
@group(0) @binding(6) var<storage, read> orders: array<SprayOrder>;
@group(0) @binding(7) var smp: sampler;
@group(0) @binding(8) var surface: texture_2d<f32>;
@group(0) @binding(9) var flow: texture_2d<f32>;
@group(0) @binding(10) var solids: texture_2d<f32>;
@group(0) @binding(11) var sand: texture_2d<f32>;
@group(0) @binding(12) var sandState: texture_2d<f32>;
@group(0) @binding(13) var slope: texture_2d<f32>;
@group(0) @binding(14) var rollers: texture_2d<f32>;

const ORDER_CROWN = 0.0;
const ORDER_JET = 1.0;
const ORDER_FAN = 2.0;
const ORDER_DRIP = 3.0;
const ORDER_SAND = 4.0;
const ORDER_MIST = 5.0;
const ORDER_VEIL = 6.0;
const ORDER_SHEAF = 7.0;
const ORDER_HEAP = 8.0;

var<private> spray_state: u32;
fn spray_start(a: u32, b: u32) {
  spray_state = a * 747796405u + b * 2891336453u + F.seed * 277803737u + 1u;
  _ = spray_rand();
  _ = spray_rand();
}
fn spray_rand() -> f32 {
  spray_state = spray_state * 747796405u + 2891336453u;
  let w = ((spray_state >> ((spray_state >> 28u) + 4u)) ^ spray_state) * 277803737u;
  return f32(((w >> 22u) ^ w) >> 8u) / 16777216.0;
}
fn spray_signed() -> f32 { return spray_rand() * 2.0 - 1.0; }
fn spray_gauss() -> f32 { return sqrt(-2.0 * log(1.0 - spray_rand())) * cos(2.0 * SPRAY_PI * spray_rand()); }
fn spray_ball() -> vec3f {
  let y = spray_signed();
  let a = spray_rand() * 2.0 * SPRAY_PI;
  return vec3f(cos(a) * sqrt(1.0 - y * y), y, sin(a) * sqrt(1.0 - y * y)) * pow(spray_rand(), 0.3333);
}
fn spray_uv(p: vec3f) -> vec2f { return p.xz / F.domain + 0.5; }
fn spray_moisture(xz: vec2f) -> f32 { return clamp(textureSampleLevel(sandState, smp, xz / F.domain + 0.5, 0.0).x, 0.0, 1.0); }

fn spray_push(p: SprayParticle) {
  let i = atomicAdd(&counts.next, 1u);
  if (i < F.capacity) { dest[i] = p; }
}
fn spray_new(kind: u32, pos: vec3f, vel: vec3f, radius: f32, air: f32, life: f32) -> SprayParticle {
  return SprayParticle(pos, radius, vel, 0.0, 0u, 0u, life, spray_tag(kind, air, spray_rand()));
}

// --------------------------------------------------------------------------- bookkeeping
@compute @workgroup_size(1)
fn spray_begin() {
  let n = min(atomicLoad(&counts.next), F.capacity);
  counts.current = n;
  atomicStore(&counts.next, 0u);
  args[0] = (n + 63u) / 64u;
  args[1] = 1u;
  args[2] = 1u;
}

@compute @workgroup_size(1)
fn spray_finish() {
  args[4] = 4u;
  args[5] = min(atomicLoad(&counts.next), F.capacity);
  args[6] = 0u;
  args[7] = 0u;
  args[8] = 4u;
  args[9] = min(atomicLoad(&counts.rings), F.ringCapacity);
  args[10] = 0u;
  args[11] = 0u;
  args[12] = 4u;
  args[13] = min(atomicLoad(&counts.specks), F.speckCapacity);
  args[14] = 0u;
  args[15] = 0u;
}

// --------------------------------------------------------------------------- flight
// Rate at which the air takes a ball along, in 1/s: standard drag curve (Schiller and Naumann).
fn spray_drag(speed: f32, radius: f32, density: f32) -> f32 {
  let re = max(2.0 * radius * speed / 1.5e-5, 0.05);
  let cd = max(24.0 / re * (1.0 + 0.15 * pow(re, 0.687)), 0.45);
  return 0.375 * cd * (1.2 / density) * speed / radius;
}

fn spray_land(xz: vec2f, size: f32, onSand: bool) {
  let q = abs(xz - F.window.xy);
  if (max(q.x, q.y) > F.window.z * 0.5) { return; }
  if (onSand) {
    let i = atomicAdd(&counts.specks, 1u) % F.speckCapacity;
    landings[F.ringCapacity + i] = SprayLanding(xz, F.time, size);
  } else {
    let i = atomicAdd(&counts.rings, 1u) % F.ringCapacity;
    landings[i] = SprayLanding(xz, F.time, size);
  }
}

@compute @workgroup_size(64)
fn spray_move(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= counts.current) { return; }
  var p = source[id.x];
  spray_start(id.x, 7u);
  let dt = F.dt;
  p.age += dt;
  if (p.age > p.life) { return; }
  let kind = spray_kind(p.tag);
  let before = p.pos;
  let here = textureSampleLevel(surface, smp, spray_uv(p.pos), 0.0).xy;
  // Sand that is already under water (crumbs of a sinking ball of sand) sinks to the bed instead of
  // being swallowed by the surface.
  let sunk = kind == SPRAY_SAND && here.y > 0.003 && p.pos.y < here.x - 0.002;
  // Wind near the ground is slower; the profile settles within a few metres.
  let wind = F.wind * clamp(0.35 + 0.22 * log(1.0 + max(p.pos.y - here.x, 0.0) * 12.0), 0.35, 1.2);
  let air = vec3f(wind.x, 0.0, wind.y);
  let rel = length(p.vel - air);
  var k: f32;
  if (kind == SPRAY_MIST) {
    // Droplets of some 80 micrometres: they fall at 0.2 m/s and follow every breath.
    k = 14.0;
    p.vel += (air - p.vel) * (1.0 - exp(-k * dt)) * 0.55;
    p.vel.y += (-0.22 - p.vel.y) * (1.0 - exp(-5.0 * dt));
    p.radius += (0.10 + 0.10 * rel) * dt;
  } else if (kind == SPRAY_SAND) {
    if (sunk) {
      // Settling speed of sand in water, a few centimetres per second for a grain; the current takes it along.
      let u = textureSampleLevel(flow, smp, spray_uv(p.pos), 0.0).xy;
      p.vel += (vec3f(u.x, -clamp(200.0 * p.radius, 0.04, 0.3), u.y) - p.vel) * (1.0 - exp(-14.0 * dt));
    } else {
      k = spray_drag(rel, p.radius, 1900.0);
      p.vel = (p.vel + vec3f(k * air.x, -9.81, k * air.z) * dt) / (1.0 + k * dt);
    }
  } else if (kind == SPRAY_VEIL) {
    // Torn water meets far more air than a ball of the same weight.
    k = 0.9 + 0.35 * rel;
    p.vel = (p.vel + vec3f(k * air.x, -9.81, k * air.z) * dt) / (1.0 + k * dt);
    p.radius += 0.05 * rel * dt;
  } else if (kind == SPRAY_SHEAF) {
    // The grains fly together, each with the drag of a grain or crumb; the cloud widens as they part.
    let s = unpack2x16float(p.stretch);
    k = spray_drag(rel, s.y, 1900.0);
    p.vel = (p.vel + vec3f(k * air.x, -9.81, k * air.z) * dt) / (1.0 + k * dt);
    p.radius += s.x * dt;
  } else {
    k = spray_drag(rel, p.radius, 1025.0);
    p.vel = (p.vel + vec3f(k * air.x, -9.81, k * air.z) * dt) / (1.0 + k * dt);
  }
  p.pos += p.vel * dt;

  let uv = spray_uv(p.pos);
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) { spray_push(p); return; }
  let bed = textureSampleLevel(sand, smp, uv, 0.0).x;
  let level = textureSampleLevel(surface, smp, uv, 0.0).xy;
  let wet = level.y > 0.003;
  let floorY = select(bed, max(level.x, bed), wet);
  let rock = textureLoad(solids, vec2i(uv * vec2f(textureDimensions(solids))), 0).xw;

  if (p.pos.y < rock.x - 0.01 && p.pos.y > rock.y && rock.x > floorY + 0.02) {
    if (kind == SPRAY_MIST) { spray_push(p); return; }
    if (kind == SPRAY_VEIL) { p.vel *= 0.8; p.age += dt; spray_push(p); return; }
    // Off a stone: most of it sticks, the rest is thrown back with little energy.
    let size = vec2f(textureDimensions(solids));
    let c = vec2i(uv * size);
    let g = vec2f(textureLoad(solids, c + vec2i(1, 0), 0).x - textureLoad(solids, c - vec2i(1, 0), 0).x,
                  textureLoad(solids, c + vec2i(0, 1), 0).x - textureLoad(solids, c - vec2i(0, 1), 0).x) * size / (2.0 * F.domain);
    let n = normalize(vec3f(-clamp(g.x, -6.0, 6.0), 1.0, -clamp(g.y, -6.0, 6.0)));
    // A cloud of sand stops at the rock; a few of its grains hop off.
    if (kind == SPRAY_SHEAF) { spray_scatter(p, before, n); return; }
    let into = dot(p.vel, n);
    if (into < 0.0) {
      if (spray_rand() < 0.55) { return; }
      p.vel -= n * into * 1.25;
      p.vel *= 0.6;
      p.radius *= 0.7;
    }
    p.pos = before + p.vel * dt;
    spray_push(p);
    return;
  }

  if (kind == SPRAY_MIST) {
    p.pos.y = max(p.pos.y, floorY + 0.3 * p.radius);
    spray_push(p);
    return;
  }
  if (kind == SPRAY_VEIL) {
    // Falls back into the water and is gone with a trace of foam.
    if (p.vel.y < 0.0 && p.pos.y < floorY - 0.3 * p.radius) {
      if (spray_rand() < 0.5) { spray_land(p.pos.xz, clamp(p.radius * 0.10, 0.003, 0.010), !wet); }
      return;
    }
    spray_push(p);
    return;
  }
  if (kind == SPRAY_SHEAF) {
    // Its grains reach the ground: on the beach a few hop on, in the water it is swallowed. What it carried is
    // laid onto the sand by the CPU (SandFlight), where the same share of sand lands.
    if (p.vel.y < 0.0 && p.pos.y < floorY + 0.2 * p.radius) {
      if (wet) {
        if (spray_rand() < 0.3) { spray_land(p.pos.xz, clamp(p.radius * 0.1, 0.004, 0.012), false); }
        return;
      }
      spray_scatter(p, vec3f(p.pos.x, floorY, p.pos.z), vec3f(0.0, 1.0, 0.0));
      return;
    }
    spray_push(p);
    return;
  }
  if (sunk) {
    // On the bed it is part of the beach again.
    if (p.pos.y > bed + p.radius) { spray_push(p); }
    return;
  }
  if (p.vel.y < 0.0 && p.pos.y < floorY) {
    let t = clamp((before.y - floorY) / max(before.y - p.pos.y, 1e-4), 0.0, 1.0);
    let hit = mix(before.xz, p.pos.xz, t);
    if (kind == SPRAY_SAND) {
      if (wet) {
        if (spray_rand() < 0.25) { spray_land(hit, p.radius * 0.8, false); }
        return;
      }
      // Grains hop once on firm ground, then lie still until they blend into the beach.
      if (length(p.vel) < 0.5) {
        p.pos = vec3f(hit.x, floorY + p.radius * 0.3, hit.y);
        p.vel = vec3f(0.0);
        p.life = min(p.life, p.age + 0.5);
      } else {
        p.pos = vec3f(hit.x, floorY + 0.002, hit.y);
        p.vel = vec3f(p.vel.x * 0.35, -p.vel.y * 0.18, p.vel.z * 0.35) + spray_ball() * 0.15 * length(p.vel);
      }
      spray_push(p);
      return;
    }
    let energy = p.radius * clamp(length(p.vel) / 3.0, 0.5, 1.6);
    spray_land(hit, energy, !wet);
    if (kind == SPRAY_STRING) {
      // A string lands as a row of drops.
      let ax = spray_unpack_axis(p.axis) * unpack2x16float(p.stretch).x;
      spray_land(hit + ax.xz * 0.6, energy, !wet);
      spray_land(hit - ax.xz * 0.6, energy, !wet);
    }
    return;
  }
  // Swallowed by a wave from below.
  if (p.pos.y < floorY - 0.12) { return; }
  spray_push(p);
}

// --------------------------------------------------------------------------- thrown sand
// Damp sand comes off in crumbs, dry sand in single grains.
fn spray_grain(pos: vec3f, vel: vec3f, moist: f32) -> SprayParticle {
  // Dry sand has nothing that holds grains together: crumbs only where water does.
  let crumb = spray_rand() < 0.55 * smoothstep(0.04, 0.25, moist);
  let size = select(spray_size(0.0006), mix(0.0018, 0.0062, pow(spray_rand(), 2.0)), crumb);
  return spray_new(SPRAY_SAND, pos, vel, size, moist, 3.0);
}

// A cloud of grains meets the ground or a stone: a few grains hop away along it.
fn spray_scatter(p: SprayParticle, at: vec3f, normal: vec3f) {
  let moist = spray_air(p.tag);
  let speed = length(p.vel);
  let slide = p.vel - normal * dot(p.vel, normal);
  for (var i = 0u; i < 2u; i++) {
    let out = spray_ball();
    let vel = slide * mix(0.15, 0.5, spray_rand()) + (out + normal * 0.9) * speed * mix(0.05, 0.2, spray_rand());
    spray_push(spray_grain(at + out * p.radius * 0.5 + normal * 0.005, vel, moist));
  }
}

// --------------------------------------------------------------------------- events from the CPU
fn spray_size(mean: f32) -> f32 { return mean * clamp(exp(0.55 * spray_gauss() - 0.15), 0.22, 3.6); }

fn spray_string(pos: vec3f, vel: vec3f, axis: vec3f, half: f32, growth: f32, radius: f32, air: f32, life: f32) -> SprayParticle {
  var p = spray_new(SPRAY_STRING, pos, vel, radius, air, life);
  p.axis = spray_pack_axis(normalize(axis));
  p.stretch = pack2x16float(vec2f(half, growth));
  return p;
}

fn spray_scrap(pos: vec3f, vel: vec3f, axis: vec3f, width: f32, half: f32, growth: f32, air: f32, life: f32) {
  var p = spray_new(SPRAY_VEIL, pos, vel, width, air, life);
  p.axis = spray_pack_axis(normalize(axis));
  p.stretch = pack2x16float(vec2f(half, growth));
  spray_push(p);
}

@compute @workgroup_size(64)
fn spray_emit(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= F.orderTotal) { return; }
  var o = orders[0];
  for (var i = 0u; i < F.orderCount; i++) {
    let q = orders[i];
    if (f32(id.x) >= q.d.x) { o = q; } else { break; }
  }
  spray_start(id.x, 91u + u32(o.d.z * 65536.0));
  let kind = o.c.w;
  let radius = o.c.y;
  let late = spray_rand() * o.d.w; // spread over the frame, so fast streams have no gaps

  if (kind == ORDER_CROWN || kind == ORDER_VEIL) {
    // Torn off the sheet where and when it opens: take a parcel of that age.
    let count = o.e.w;
    var phi = spray_rand() * 2.0 * SPRAY_PI;
    if (spray_rand() < 0.62) {
      let k = floor(spray_rand() * count);
      let at = k + 0.5 + 0.62 * (spray_hash(k * 7.31 + o.f.w * 91.7) - 0.5);
      phi = (at + 0.13 * spray_gauss()) / count * 2.0 * SPRAY_PI;
    }
    phi += 2.0 * SPRAY_PI;
    let e = mix(o.g.w, o.b.w, spray_rand());
    let t = o.g.z - late;
    let feed = spray_feed(surface, smp, o.a.xz, o.a.w, F.domain).x;
    if (spray_rand() > feed) { return; }
    let shape = o.e * vec4f(1.0, sqrt(feed), 1.0, 1.0);
    let c = spray_crown(phi, e, t, shape, o.f, o.g.xy);
    if (c.pos.y < 0.0) { return; }
    let size = spray_size(radius);
    let vel = c.vel + spray_ball() * o.e.y * 0.10 * clamp(0.0022 / size, 0.6, 1.8);
    if (kind == ORDER_VEIL) {
      let width = radius * mix(0.6, 1.5, spray_rand());
      spray_scrap(o.a.xyz + c.pos, c.vel + spray_ball() * o.e.y * 0.08, c.vel + spray_ball() * 0.2 * o.e.y, width, width * mix(1.2, 2.4, spray_rand()), 0.18 * length(c.vel), o.c.z, o.c.x * mix(0.6, 1.4, spray_rand()));
      return;
    }
    if (spray_rand() < 0.4) {
      let half = size * mix(3.0, 13.0, spray_rand());
      let axis = c.pos - spray_crown(phi, e + 0.04, t, shape, o.f, o.g.xy).pos + spray_ball() * 0.25 * length(c.vel) * 0.02;
      spray_push(spray_string(o.a.xyz + c.pos, vel, axis + vec3f(0.0, 1e-5, 0.0), half, half / max(t - e * o.e.z, 0.06), size * 0.8, o.c.z, 4.0));
    } else {
      spray_push(spray_new(SPRAY_DROP, o.a.xyz + c.pos, vel, size, o.c.z, 4.0));
    }
    return;
  }

  if (kind == ORDER_JET) {
    let feed = spray_feed(surface, smp, o.a.xz, o.g.x, F.domain).y;
    if (spray_rand() > feed) { return; }
    let e = mix(o.g.w, o.b.w, spray_rand());
    let t = o.g.z - late;
    let c = spray_column(e, t, o.e, o.f.xy, feed);
    if (c.y < 0.02) { return; }
    let up = spray_jet_speed(e, o.e.y * sqrt(feed)) - 9.81 * max(t - e * o.e.z, 0.0);
    let a = spray_rand() * 2.0 * SPRAY_PI;
    let out = vec3f(cos(a), 0.0, sin(a));
    let size = min(spray_size(radius), max(c.w, 0.0015));
    let vel = vec3f(o.f.x, up, o.f.y) + out * 0.07 * o.e.y * spray_rand() + spray_ball() * 0.05 * o.e.y;
    let pos = o.a.xyz + c.xyz + out * max(c.w - size, 0.0) * sqrt(spray_rand());
    if (spray_rand() < 0.45) {
      let half = size * mix(2.5, 6.0, spray_rand());
      spray_push(spray_string(pos, vel, vec3f(0.0, 1.0, 0.0) + spray_ball() * 0.4, half, half * 1.5, size, o.c.z, 4.0));
    } else {
      spray_push(spray_new(SPRAY_DROP, pos, vel, size, o.c.z, 4.0));
    }
    return;
  }

  if (kind == ORDER_DRIP) {
    // Water runs together at a few low points of the stone and falls from there.
    let points = 4.0 + round(o.c.x * 9.0);
    let point = floor(spray_rand() * points);
    let a = (point + 0.3 * spray_hash(point * 1.7)) / points * 2.0 * SPRAY_PI;
    let rr = o.a.w * (0.15 + 0.65 * spray_hash(point * 3.1 + 7.0));
    let pos = o.a.xyz + vec3f(cos(a) * rr, 0.0, sin(a) * rr) + spray_ball() * vec3f(0.006, 0.002, 0.006);
    let vel = o.b.xyz * o.b.w + spray_ball() * 0.05;
    let size = spray_size(radius);
    let fall = vec3f(vel.x, vel.y - 9.81 * late, vel.z);
    let at = pos + vec3f(vel.x * late, vel.y * late - 4.905 * late * late, vel.z * late);
    if (spray_rand() < o.c.x) {
      spray_push(spray_string(at, fall, vec3f(0.0, -1.0, 0.0), size * mix(5.0, 20.0, spray_rand()), 0.30, size * 0.75, o.c.z, 4.0));
    } else {
      spray_push(spray_new(SPRAY_DROP, at, fall, size, o.c.z, 4.0));
    }
    return;
  }

  if (kind == ORDER_HEAP) {
    // Sand in the hand or a damp lump in the air, for one frame: the sand of a ball of radius a.w, its middle at
    // a.xyz, c.x as high as wide, of moisture c.y, moving with b. It is made of what it looks like: patches of
    // grains over its surface and, c.z of them, single grains or crumbs. Each particle draws its place from the
    // seed (d.z) and its number, not from the frame, so a lump keeps its grains. In the hand (e.x 2) it is sand
    // held together, not a body: a loose ball whose grains keep turning over, round the vertical and a little up
    // and down, the dry ones faster, single grains a little outside it.
    let k = u32(f32(id.x) - o.d.x);
    spray_state = k * 747796405u + u32(o.d.z * 65536.0) * 2891336453u + 1u;
    _ = spray_rand();
    _ = spray_rand();
    let R = o.a.w;
    let H = o.c.x;
    let moist = o.c.y;
    let damp = smoothstep(0.05, 0.25, moist);
    let v = o.b.xyz * o.b.w;
    let grain = spray_rand() < o.c.z;
    var a = spray_rand() * 2.0 * SPRAY_PI;
    var up = 2.0 * spray_rand() - 1.0;
    var reach = 1.0;
    if (o.e.x > 1.5) {
      let pace = mix(1.1, 0.3, damp) * mix(0.5, 1.5, spray_rand());
      let phase = spray_rand() * 2.0 * SPRAY_PI;
      a += F.time * pace * select(1.0, 1.6, grain);
      up = clamp(up + 0.15 * sin(F.time * pace * 1.3 + phase), -1.0, 1.0);
      // Its outline loose: patches a little in and out, single grains farther.
      reach = select(mix(0.96, mix(1.08, 1.03, damp), spray_rand()), mix(1.0, mix(1.3, 1.08, damp), pow(spray_rand(), 2.5)), grain);
    }
    let seed = o.d.z * 40.0;
    // The ellipsoid it is about, for its light (drops.wgsl): half its width, and its height to that, below 1.
    let wide = R / pow(H, 1.0 / 3.0);
    let aspect = min(H, 0.95);
    let d = vec3f(cos(a) * sqrt(1.0 - up * up), up, sin(a) * sqrt(1.0 - up * up));
    // Dents only, so it stays within its ellipsoid and is lit as it. They stay where they are while the grains
    // turn through them.
    let bump = 1.0 - 0.09 * (1.0 + sin(2.7 * SPRAY_PI * d.x + seed)) - 0.06 * (1.0 + sin(3.3 * SPRAY_PI * d.y + 2.0 * seed)) - 0.05 * (1.0 + sin(4.1 * SPRAY_PI * d.z + 3.0 * seed));
    // A lump in the air is a broken piece: three planes cut it, so it has edges and flat faces.
    var cut = 1.0;
    if (o.e.x < 1.5) {
      for (var i = 0u; i < 3u; i++) {
        let f = f32(i);
        let face = normalize(vec3f(sin(seed * (1.3 + f) + 2.1 * f), cos(seed * (2.1 + f) + f), sin(seed * (0.7 + 2.0 * f) + 4.0 * f)));
        let depth = 0.5 + 0.3 * fract(seed * (3.7 + f));
        let along = dot(d, face);
        if (along > depth) { cut = min(cut, depth / along); }
      }
    }
    let on = o.a.xyz + vec3f(d.x * wide, d.y * H * wide, d.z * wide) * bump * reach * cut;
    let n = normalize(vec3f(d.x, d.y / H, d.z));
    if (grain) {
      // Dry: single grains, a few loose just above the surface. Damp: crumbs of a few millimetres stuck on it,
      // some clumps up to a centimetre.
      var size = spray_size(0.0006);
      var lift = size + 0.003 * pow(spray_rand(), 3.0);
      if (spray_rand() < 0.85 * damp) {
        size = mix(0.0012, 0.0035, pow(spray_rand(), 1.5));
        if (spray_rand() < 0.1) { size = mix(0.0035, 0.005, spray_rand()); }
        lift = 0.2 * size;
      }
      var p = spray_new(SPRAY_HEAP, on + n * lift, v, size, moist, 0.0);
      p.axis = spray_pack_axis(n);
      p.stretch = pack2x16float(vec2f(0.0, 1.0 + aspect));
      spray_push(p);
      return;
    }
    // A patch of grains, a little into the ball so that its soft edge is the heap's outline.
    // For its light it carries where it lies on the ellipsoid stretched to a ball: the direction from its middle
    // (axis) and the distance in patch radii (age; it is gone next frame all the same), and the ball's radius in
    // patch radii (stretch.x).
    let size = 1.6 * R * mix(0.1, 0.17, spray_rand());
    let at = on - n * 0.3 * size;
    let ball = (at - o.a.xyz) * vec3f(1.0, 1.0 / aspect, 1.0) / size;
    var p = spray_new(SPRAY_HEAP, at, v, size, moist, 0.0);
    p.axis = spray_pack_axis(normalize(ball));
    p.age = length(ball);
    p.stretch = pack2x16float(vec2f(wide / size, aspect));
    spray_push(p);
    return;
  }

  // Fans: a main direction, opened up by `spread`.
  // e: share and width of torn scraps (mist: optical depth), radius of the stone whose splash this is
  if (o.e.z > 0.0 && spray_rand() > spray_feed(surface, smp, o.a.xz, o.e.z, F.domain).x) { return; }
  let spread = o.c.x;
  let tangent = normalize(cross(o.b.xyz, select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(o.b.y) > 0.9)));
  let side = cross(o.b.xyz, tangent);
  let a = spray_rand() * 2.0 * SPRAY_PI;
  let open = spread * 1.45 * sqrt(spray_rand());
  let dir = o.b.xyz * cos(open) + (tangent * cos(a) + side * sin(a)) * sin(open);
  let speed = o.b.w * mix(0.35, 1.15, pow(spray_rand(), 0.8));
  let b = spray_rand() * 2.0 * SPRAY_PI;
  let disc = vec3f(cos(b), 0.0, sin(b)) * sqrt(spray_rand()) * o.a.w;
  var vel = dir * speed + vec3f(o.g.x, 0.0, o.g.y);

  if (kind == ORDER_SHEAF) {
    // A share of a thrown handful or scoop: clouds of grains (e.y of the particles) and single grains or crumbs
    // around them. b: direction and speed of the share; c.x: by how much the speeds of its grains differ,
    // c.y: radius of a grain or crumb for the drag, c.z: moisture; e.x: m² the grains of a cloud cover.
    let moist = o.c.z;
    let jitter = o.c.x * o.b.w;
    let damp = smoothstep(0.05, 0.25, moist);
    let v = o.b.xyz * o.b.w * (1.0 + 1.2 * o.c.x * spray_gauss()) + spray_ball() * (1.5 * jitter + 0.05);
    let pos = o.a.xyz + spray_ball() * o.a.w;
    if (spray_rand() < o.e.y) {
      var p = spray_new(SPRAY_SHEAF, pos, v, o.a.w * mix(0.45, 0.8, spray_rand()), moist, 4.0);
      p.axis = bitcast<u32>(o.e.x);
      // Damp sand holds together and spreads slowly; the faster it flies, the more the air pulls it apart.
      let growth = (0.04 + 0.025 * o.b.w) * (1.0 - 0.75 * smoothstep(0.05, 0.3, moist)) * mix(0.6, 1.4, spray_rand());
      p.stretch = pack2x16float(vec2f(growth, o.c.y));
      spray_push(p);
      return;
    }
    // Grains leave a little looser than the clouds and fill the gaps between them. Damp, they are crumbs and
    // clumps of up to a centimetre that break off and fly apart, faster the harder it was thrown.
    var q = spray_grain(pos, v + spray_ball() * (0.6 * jitter + 0.03 + damp * (0.12 + 0.05 * o.b.w)), moist);
    if (spray_rand() < 0.35 * damp) { q.radius = mix(0.004, 0.011, pow(spray_rand(), 1.5)); }
    spray_push(q);
    return;
  }
  if (kind == ORDER_SAND) {
    let pos = o.a.xyz + disc + vel * late;
    // c.z: moisture of the sand, or below 0 that of the ground it comes from.
    let moist = select(spray_moisture(o.a.xz), o.c.z, o.c.z >= 0.0);
    let crumb = spray_rand() > 0.90 - 0.5 * moist;
    let size = select(spray_size(max(radius, 0.0006)), mix(0.0018, 0.0062, pow(spray_rand(), 2.0)), crumb);
    spray_push(spray_new(SPRAY_SAND, pos, vel, size, moist, 3.0));
    return;
  }
  if (kind == ORDER_MIST) {
    // e.y = 1: dust of dry sand rather than droplets; it hangs about twice as long.
    var p = spray_new(SPRAY_MIST, o.a.xyz + disc + vel * late, vel, radius * mix(0.6, 1.5, spray_rand()), o.c.z, mix(0.5, 1.5, spray_rand()) * (1.0 + o.e.y));
    p.stretch = pack2x16float(vec2f(o.e.x * mix(0.5, 1.3, spray_rand()), o.e.y));
    spray_push(p);
    return;
  }
  if (spray_rand() < o.e.x) {
    let width = o.e.y * mix(0.6, 1.5, spray_rand());
    spray_scrap(o.a.xyz + disc + vel * late, vel * 0.8, vel, width, width * mix(1.2, 2.2, spray_rand()), 0.16 * speed, 0.7, 0.12 + 0.13 * speed * mix(0.6, 1.2, spray_rand()));
    return;
  }
  let size = spray_size(radius);
  if (spray_rand() < 0.35) {
    spray_push(spray_string(o.a.xyz + disc + vel * late, vel, vel, size * mix(3.0, 10.0, spray_rand()), speed * 0.06, size * 0.8, o.c.z, 4.0));
  } else {
    spray_push(spray_new(SPRAY_DROP, o.a.xyz + disc + vel * late, vel, size, o.c.z, 4.0));
  }
}

// --------------------------------------------------------------------------- the surf itself
fn spray_top(xz: vec2f) -> f32 {
  let size = vec2f(textureDimensions(solids));
  return textureLoad(solids, vec2i((xz / F.domain + 0.5) * size), 0).x;
}

fn spray_level(xz: vec2f) -> f32 { return textureSampleLevel(surface, smp, xz / F.domain + 0.5, 0.0).x; }

// Number of events in this cell and frame whose expected value is `rate`.
fn spray_events(rate: f32, most: u32) -> u32 { return min(u32(rate + spray_rand()), most); }

// Water squeezed out at one spot. The parcels leave together, the fast ones thin, the slow ones
// broad, so they grow into a pointed tongue that tears and falls back. They share the
// motion of their base. A stone stands still, a roller carries even the slow parts along.
fn spray_tongue(foot: vec3f, carrier: vec3f, vel: vec3f, width: f32, air: f32) {
  let speed = length(vel);
  let parts = 4u + u32(spray_rand() * 3.0);
  for (var c = 0u; c < parts; c++) {
    let k = (f32(c) + spray_rand()) / f32(parts);
    let v = vel * mix(0.28, 1.0, k) + spray_ball() * 0.05 * speed;
    let w = width * mix(1.0, 0.30, pow(k, 0.8)) * mix(0.8, 1.2, spray_rand());
    let at = foot + spray_ball() * vec3f(0.8, 0.1, 0.8) * width * (1.0 - k);
    spray_scrap(at, carrier + v, v, w, w * mix(1.1, 1.8, spray_rand()), 0.13 * speed, air, 0.13 + 0.14 * length(v) * mix(0.7, 1.15, spray_rand()));
  }
}

// Strands and drops that fly further than the body of water they come from.
fn spray_flicks(foot: vec3f, vel: vec3f, number: u32, size: f32, wide: f32) {
  let speed = length(vel);
  for (var c = 0u; c < number; c++) {
    let v = vel * mix(0.75, 1.3, spray_rand()) + spray_ball() * wide * speed;
    let r = spray_size(size);
    let at = foot + spray_ball() * 0.02 + v * spray_rand() * F.dt;
    if (spray_rand() < 0.4) {
      let half = r * mix(4.0, 12.0, spray_rand());
      spray_push(spray_string(at, v, v, half, half * 6.0, r * 0.9, 0.35, 3.0));
    } else {
      spray_push(spray_new(SPRAY_DROP, at, v, r, mix(0.10, 0.6, spray_rand()), 3.0));
    }
  }
}

// One sample per cell of a grid that is fine around the viewer and coarse far away. Each sample
// stands for its own area, so the expected amount of spray does not depend on the grid.
@compute @workgroup_size(8, 8)
fn spray_surf(@builtin(global_invocation_id) id: vec3u) {
  spray_start(id.x * 4096u + id.y, 13u);
  let n = f32(F.grid);
  let u = (vec2f(id.xy) + vec2f(spray_rand(), spray_rand())) / n * 2.0 - 1.0;
  let au = abs(u);
  let xz = F.eye.xz + sign(u) * (5.0 * au + 43.0 * au * au * au);
  let uv = xz / F.domain + 0.5;
  if (any(uv < vec2f(0.02)) || any(uv > vec2f(0.98))) { return; }
  let f = textureSampleLevel(flow, smp, uv, 0.0);
  let roll = textureSampleLevel(slope, smp, uv, 0.0).zw;
  let speed = length(f.xy);
  // Calm water ends here: no breaking, no strong current.
  if (f.z < 0.05 && speed < 0.5 && roll.x < 0.01) { return; }
  let s = textureSampleLevel(surface, smp, uv, 0.0).xy;
  if (s.y < 0.006) { return; }
  let area = (5.0 + 129.0 * au.x * au.x) * (5.0 + 129.0 * au.y * au.y) * 4.0 / (n * n);
  let dir = f.xy / max(speed, 1e-3);
  let base = vec3f(xz.x, s.x, xz.y);
  let dist = distance(F.eye, base);
  // Far away fewer, larger pieces do.
  let budget = F.gain * area * F.dt / (1.0 + dist * dist / 200.0);
  let coarse = 1.0 + 0.05 * dist;
  // A thin sheet of water cannot feed much.
  let feed = smoothstep(0.006, 0.07, s.y);

  // Is there a stone next to this water, and how far does it stand out of it?
  var push = vec2f(0.0);
  var rise = 0.0;
  for (var i = 0; i < 8; i++) {
    let a = f32(i) * 0.7853982;
    let o = vec2f(cos(a), sin(a));
    let top = spray_top(xz + o * 0.12) - s.x;
    if (top > 0.03) { push += o; rise = max(rise, top); }
  }
  if (dot(push, push) > 0.25) {
    let wall = normalize(push);
    let side = vec2f(-wall.y, wall.x);
    // The size of the obstacle decides what the water can do with it: over a pebble it simply runs
    // on and around, a rock stops it and throws it up its face. Height out of the water a little
    // further in, and width across the flow in steps of 10 cm on both sides.
    rise = max(rise, max(spray_top(xz + wall * 0.24), spray_top(xz + wall * 0.40)) - s.x);
    var across = 0.0;
    for (var j = 1; j <= 3; j++) {
      let d = side * (0.1 * f32(j));
      across += select(0.0, 1.0, max(spray_top(xz + wall * 0.12 + d), spray_top(xz + wall * 0.24 + d)) > s.x + 0.03);
      across += select(0.0, 1.0, max(spray_top(xz + wall * 0.12 - d), spray_top(xz + wall * 0.24 - d)) > s.x + 0.03);
    }
    let face = smoothstep(0.03, 0.30, rise) * smoothstep(0.08, 0.45, 0.06 + 0.1 * across);
    // Highest the thrown water gets: a few centimetres over a pebble, up to three times its height at a rock.
    let reach = 0.03 + mix(1.2, 3.0, face) * rise;
    let cap = sqrt(2.0 * 9.81 * reach);
    // Right at the stone the water has already stopped; what counts is how fast it arrives.
    let ahead = textureSampleLevel(flow, smp, (xz - wall * 0.26) / F.domain + 0.5, 0.0);
    let into = max(max(dot(f.xy, wall), dot(ahead.xy, wall)), 0.0);
    let surge = clamp(max(f.z, ahead.z) + 0.6 * clamp(f.w, 0.0, 1.0), 0.0, 1.3);
    let hit = smoothstep(0.35, 1.5, into) * (0.06 + surge) * feed * mix(0.35, 1.0, face);
    if (hit > 0.004) {
      for (var c = spray_events(budget * 1150.0 * hit, 3u); c > 0u; c--) {
        // Many small tongues, a few that reach twice as high.
        let tall = pow(spray_rand(), 2.2);
        let up = min(into * mix(0.75, 2.2, tall) + 0.2, cap * mix(0.7, 1.0, tall));
        let flat = -wall * into * mix(-0.05, 0.30, spray_rand()) + side * spray_gauss() * 0.22 * up;
        let vel = vec3f(flat.x, up, flat.y);
        // Small stones give flicks only, no sheet of water.
        if (spray_rand() < smoothstep(0.0, 0.3, face)) {
          let width = mix(0.026, 0.070, spray_rand()) * (0.5 + 0.4 * into) * coarse * mix(0.5, 1.0, face);
          spray_tongue(base, vec3f(0.0), vel, width, 0.8);
        }
        spray_flicks(base, vel * mix(0.9, 1.15, face), u32(spray_rand() * mix(3.0, 12.0, tall) * mix(0.3, 1.0, face)), 0.0021 * sqrt(coarse), 0.16);
      }
      if (spray_rand() < budget * 90.0 * hit * max(into - 1.5, 0.0) * face) {
        var m = spray_new(SPRAY_MIST, base + vec3f(0.0, 0.08, 0.0), vec3f(-wall.x * 0.2, 0.9, -wall.y * 0.2) * into, mix(0.06, 0.16, spray_rand()) * coarse, 0.0, mix(0.6, 1.5, spray_rand()));
        m.stretch = pack2x16float(vec2f(0.05 + 0.05 * into, 0.0));
        spray_push(m);
      }
    }
    // Along the flanks the stream is squeezed past the stone and curls up into low wings.
    let past = abs(dot(f.xy, side));
    let graze = smoothstep(0.7, 1.9, past) * feed * 0.6 * mix(0.15, 1.0, face);
    for (var c = spray_events(budget * 900.0 * graze, 2u); c > 0u; c--) {
      let up = min(past * mix(0.22, 0.85, pow(spray_rand(), 1.8)), 0.8 * cap);
      let flat = dir * past * mix(0.55, 1.0, spray_rand()) - wall * past * mix(0.0, 0.35, spray_rand());
      let vel = vec3f(flat.x, up, flat.y);
      if (spray_rand() < smoothstep(0.0, 0.3, face)) {
        spray_tongue(base, vec3f(0.0), vel, mix(0.012, 0.034, spray_rand()) * (0.6 + 0.35 * past) * coarse * mix(0.5, 1.0, face), 0.85);
      }
      spray_flicks(base, vel, u32(spray_rand() * mix(1.5, 3.0, face)), 0.0017 * sqrt(coarse), 0.14);
    }
    return;
  }

  // The turning surface spills in the direction the whole bore is travelling.
  // A local peak has no slope at its top and opposite slopes on its flanks.
  // Launching down those slopes would tear the tongue apart sideways.
  if (roll.x < 0.01) { return; }
  let motion = textureSampleLevel(rollers, smp, uv, 0.0).xy;
  let run = motion / max(length(motion), 0.001);
  let jump = clamp(spray_level(xz - run * 0.24) - spray_level(xz + run * 0.24), 0.0, 1.2);
  let drive = sqrt(9.81 * jump);
  let front = roll.y;
  let carrier = vec3f(run.x, 0.0, run.y) * front;
  let power = roll.x * smoothstep(0.08, 0.85, roll.x) * smoothstep(0.035, 0.22, jump) * feed;
  if (power < 0.003) { return; }
  // The tongues peel off the top of the foam, a centimetre or so above
  // the water. Their bases narrow as the jump runs out on the sand.
  let lip = base + vec3f(0.0, 0.014 * min(roll.x, 1.0), 0.0);
  let width = min(0.055, 0.2 * jump) * coarse;
  for (var c = spray_events(budget * 650.0 * power, 4u); c > 0u; c--) {
    let turn = spray_gauss() * 0.4;
    let d = vec2f(run.x * cos(turn) - run.y * sin(turn), run.x * sin(turn) + run.y * cos(turn));
    // Most of the water falls over the foot in short, low arcs. Only
    // occasional tips are thrown up high enough to clear the crest.
    let up = drive * mix(0.20, 1.05, pow(spray_rand(), 2.5)) + 0.10;
    let kick = vec3f(d.x, 0.0, d.y) * drive * mix(0.25, 0.75, spray_rand()) + vec3f(0.0, up, 0.0);
    spray_tongue(lip, carrier, kick, width * mix(0.4, 1.2, spray_rand()), 0.9);
    spray_flicks(lip, carrier + kick * 1.1, u32(spray_rand() * 4.0), 0.0019 * sqrt(coarse), 0.18);
  }
  let gust = length(F.wind);
  if (spray_rand() < F.gain * 10.0 * power * smoothstep(0.12, 0.5, jump) * (0.4 + 0.3 * max(gust - 3.0, 0.0)) * area * F.dt) {
    var m = spray_new(SPRAY_MIST, base + vec3f(0.0, 0.08, 0.0), vec3f(run.x * front * 0.8, 0.4, run.y * front * 0.8), mix(0.10, 0.28, spray_rand()), 0.0, mix(0.6, 1.8, spray_rand()));
    m.stretch = pack2x16float(vec2f(0.04 + 0.006 * gust, 0.0));
    spray_push(m);
  }
}
