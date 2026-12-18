// The undisturbed beach and the water inside the ground, on a coarse grid.
// Requires noise.wgsl, the scene's terrain (world/scenes), the SandParams struct and common.wgsl.
//
// ground: x = water table, m
//         y = foot of the slopes around: the lowest sand within a metre, m. A bank stands as high as it
//             rises above it, see sandsim_culmann in common.wgsl.
//         z = wiping by running water so far, exponent without unit
//         w = how far the beach lies below its original profile, smooth over a metre or two, m

@group(0) @binding(0) var<uniform> P: SandParams;
@group(0) @binding(1) var originOut: texture_storage_2d<rg32float, write>;
@group(0) @binding(2) var originTex: texture_2d<f32>;
@group(0) @binding(3) var groundIn: texture_2d<f32>;
@group(0) @binding(4) var groundOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(5) var heightIn: texture_2d<f32>;
@group(0) @binding(6) var stateIn: texture_2d<f32>;
@group(0) @binding(7) var waterTex: texture_2d<f32>;
@group(0) @binding(8) var flowTex: texture_2d<f32>;
@group(0) @binding(9) var smp: sampler;
@group(0) @binding(10) var seepOut: texture_storage_2d<r32float, write>;
@group(0) @binding(11) var solidTex: texture_2d<f32>; // a = underside of solids


@compute @workgroup_size(8, 8)
fn bake(@builtin(global_invocation_id) id: vec3u) {
  let p = ((vec2f(id.xy) + 0.5) / vec2f(textureDimensions(originOut)) - 0.5) * P.domain;
  textureStore(originOut, id.xy, vec4f(scene_height(p), scene_shore(p), 0.0, 0.0));
}

@compute @workgroup_size(8, 8)
fn fill(@builtin(global_invocation_id) id: vec3u) {
  let uv = (vec2f(id.xy) + 0.5) / vec2f(textureDimensions(groundOut));
  let o = textureSampleLevel(originTex, smp, uv, 0.0).xy;
  textureStore(groundOut, id.xy, vec4f(min(sandsim_restingTable(P.seaLevel, o.y), max(o.x, P.seaLevel)), o.x, 0.0, 0.0));
}

@compute @workgroup_size(8, 8)
fn soak(@builtin(global_invocation_id) id: vec3u) {
  let n = vec2i(textureDimensions(groundIn));
  let c = vec2i(id.xy);
  let uv = (vec2f(c) + 0.5) / vec2f(n);
  let cell = 1.0 / f32(n.x);
  let old = textureLoad(groundIn, c, 0);
  let l = textureLoad(groundIn, max(c - vec2i(1, 0), vec2i(0)), 0);
  let r = textureLoad(groundIn, min(c + vec2i(1, 0), n - 1), 0);
  let u = textureLoad(groundIn, max(c - vec2i(0, 1), vec2i(0)), 0);
  let d = textureLoad(groundIn, min(c + vec2i(0, 1), n - 1), 0);
  let o = textureSampleLevel(originTex, smp, uv, 0.0).xy;

  var sand = 0.0;
  var wide = 0.0;
  for (var k = 0; k < 4; k++) {
    let e = vec2f(f32(k & 1), f32(k >> 1)) - 0.5;
    sand += 0.25 * textureSampleLevel(heightIn, smp, uv + e * 0.5 * cell, 0.0).x;
    wide += 0.25 * textureSampleLevel(heightIn, smp, uv + e * 2.8 * cell, 0.0).x;
  }
  // The foot of the slopes around: the lowest sand in eight directions out to a metre. A wide foot
  // overrates the height of a bank beside a deep hole, which only makes it lean back a little more.
  var foot = sand;
  var reach = array<f32, 4>(0.1, 0.25, 0.5, 1.0);
  for (var k = 0; k < 32; k++) {
    let a = f32(k & 7) * 0.785398;
    foot = min(foot, textureSampleLevel(heightIn, smp, uv + vec2f(cos(a), sin(a)) * (reach[k >> 3] / P.domain), 0.0).x);
  }
  // The hollow below a stone says nothing about the beach around it.
  let under = sandsim_underside(solidTex, smp, uv, 3);
  let hidden = under.x > 0.1 && under.y < sand + 0.05;
  if (hidden) { sand = old.y; wide = old.y; foot = old.y; }
  let depth = textureSampleLevel(waterTex, smp, uv, 0.0).x;
  let speed = length(textureSampleLevel(flowTex, smp, uv, 0.0).xy);
  let damp = textureSampleLevel(stateIn, smp, uv, 0.0).x;

  var table = old.x;
  let dx = P.domain * cell;
  table += min(0.011 * P.dt / (dx * dx), 0.22) * (l.x + r.x + u.x + d.x - 4.0 * table);
  table += (sandsim_restingTable(P.seaLevel, o.y) - table) * (1.0 - exp(-P.dt / 80.0));
  let level = sand + depth;
  // Damp sand has little room left, a few millimetres of water lift the table by decimetres. Where the
  // beach lies high above its ground water, the sand down to the table is dry: water that stands or runs
  // there, poured out or in a hole, lifts the table only by what soaks in (a third of the sand is pore
  // space), so it keeps soaking in instead of holding the table up to its own level. What soaks in is
  // the water that is there, never more: bare dry sand is thirsty, but without water nothing comes in.
  let high = smoothstep(0.25, 0.45, o.x - sandsim_restingTable(P.seaLevel, o.y));
  let covered = smoothstep(0.0008, 0.004, depth);
  let soaks = min(max(-sandsim_exchange(table, sand, depth, damp), 0.0), depth / max(P.dt, 1e-4));
  let gain = (covered * (0.022 + 0.2 * smoothstep(0.02, 0.2, depth)) * (1.0 - high) + soaks / 0.3 * high) * P.dt;
  if (table < level) { table = min(table + gain, level); }
  table -= max(sandsim_exchange(table, sand, depth, damp), 0.0) * P.dt / 0.4;
  // Ground water cannot stand above the beach. Inside a hole the old surface counts:
  // there the pressure of the surroundings pushes water up.
  table = min(table, max(max(o.x, wide), P.seaLevel) + 0.004 + depth);

  // Recursive blur, about 1.5 m wide.
  let loss = mix(0.25 * (l.w + r.w + u.w + d.w), o.x - sand, select(0.02, 0.0, hidden));
  textureStore(groundOut, c, vec4f(table, foot, old.z + P.dt * sandsim_wipe(speed, depth), loss));
}

// Exchange with the solver, on its own grid.
@compute @workgroup_size(8, 8)
fn seep(@builtin(global_invocation_id) id: vec3u) {
  let uv = (vec2f(id.xy) + 0.5) / vec2f(textureDimensions(seepOut));
  let depth = textureSampleLevel(waterTex, smp, uv, 0.0).x;
  let sand = textureSampleLevel(heightIn, smp, uv, 0.0).x;
  let table = textureSampleLevel(groundIn, smp, uv, 0.0).x;
  let damp = textureSampleLevel(stateIn, smp, uv, 0.0).x;
  // Open water finds its own level.
  let shallow = smoothstep(1.0, 0.5, depth);
  textureStore(seepOut, id.xy, vec4f(shallow * sandsim_exchange(table, sand, depth, damp), 0.0, 0.0, 0.0));
}
