/**
 * Numeric checks for the solver against known solutions. Each returns plain
 * numbers so tools/shot.mjs can print them and a regression is easy to spot.
 */
import { DOMAIN, FAR_DEPTH, GRAVITY, ISLAND_AXES, ISLAND_CENTRE, SHELF_DEPTH, WORLD_WGSL } from '../../src/app/contracts.ts';
import { createGpu } from '../../src/gpu/device.ts';
import { compiled, Kernel } from '../../src/gpu/kernel.ts';
import { makeTexture } from '../../src/gpu/textures.ts';
import { LongWaves } from '../../src/ocean/longwaves.ts';
import { SEA_WGSL } from '../../src/ocean/seaSample.ts';
import { BEACH } from '../../src/world/scenes/index.ts';
import commonCode from '../../src/render/common.wgsl?raw';
import opticsCode from '../../src/render/underwater/optics.wgsl?raw';
import islandCode from '../../src/shaders/island.wgsl?raw';
import { Water } from '../../src/sim/Water.ts';

async function bench(device: GPUDevice, n: number, bed: (x: number, z: number) => number, depth: (x: number, z: number, b: number) => number,
  stone?: (x: number, z: number) => number) {
  const dx = DOMAIN / n;
  const sand = makeTexture(device, { label: 'test.sand', width: n, format: 'r32float' });
  const solids = makeTexture(device, { label: 'test.solids', width: n, format: 'rgba32float' });
  const beds = new Float32Array(n * n);
  const bounds = new Float32Array(n * n * 4).map((_, i) => (i % 4 === 3 ? 1000 : -1000));
  const st = new Float32Array(n * n * 4);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x = (i + 0.5) * dx - DOMAIN / 2, z = (j + 0.5) * dx - DOMAIN / 2;
    let b = bed(x, z);
    beds[j * n + i] = b;
    const top = stone?.(x, z) ?? -1000;
    if (top > b) {
      bounds[(j * n + i) * 4] = top;
      bounds[(j * n + i) * 4 + 1] = top;
      bounds[(j * n + i) * 4 + 3] = -1000;
      b = top;
    }
    st[(j * n + i) * 4] = depth(x, z, b);
    st[(j * n + i) * 4 + 3] = b;
  }
  device.queue.writeTexture({ texture: sand }, beds, { bytesPerRow: n * 4 }, [n, n]);
  device.queue.writeTexture({ texture: solids }, bounds, { bytesPerRow: n * 16 }, [n, n]);
  const water = new Water(device, n, new LongWaves(device), () => sand, solids, makeTexture(device, { label: 'test.seepage', width: 1, format: 'r32float' }));
  water.rim = 0;
  water.manning = 0;
  const run = async (dt: number, steps: number) => {
    for (let k = 0; k < steps; k++) { const e = device.createCommandEncoder(); water.step(e, dt); device.queue.submit([e.finish()]); }
    await device.queue.onSubmittedWorkDone();
  };
  const write = () => device.queue.writeTexture({ texture: water.state.read }, st, { bytesPerRow: n * 16 }, [n, n]);
  await compiled(device);
  await run(1e-5, 1); // consumes the reset
  write();
  const read = async (texture = water.state.read) => {
    const bytesPerRow = n * (texture.format === 'r32float' ? 4 : texture.format === 'rg32float' ? 8 : 16);
    const buf = device.createBuffer({ size: n * bytesPerRow, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture }, { buffer: buf, bytesPerRow }, [n, n]);
    device.queue.submit([e.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const data = new Float32Array(buf.getMappedRange().slice(0));
    buf.destroy();
    return data;
  };
  const volume = (s: Float32Array) => { let v = 0; for (let i = 0; i < s.length; i += 4) v += s[i]; return v * dx * dx; };
  return { water, run, read, write, volume, dx, n, start: st, solids, bounds };
}

// Raise a still lake in one frame. It must cover the low ledge immediately, right up
// to the exposed crown. A millimetre of runoff there must not lift the lake to the top.
export async function stoneSurface(device: GPUDevice) {
  const n = 256, level = 0.25;
  const t = await bench(device, n, () => -1, (_x, _z, b) => Math.max(level - b, 0.001),
    (x, z) => Math.abs(z) < 4 && Math.abs(x) < 6 ? (x < 0 ? 0.1 : 0.6) : -1000);
  await t.run(1 / 60, 1);
  const surface = await t.read(t.water.surface);
  let maxLevelError = 0;
  for (let i = 0; i < n * n; i++) {
    if (t.start[i * 4 + 3] < level) maxLevelError = Math.max(maxLevelError, Math.abs(surface[2 * i] - level));
  }
  const ledgeDepth = surface[2 * (n * n / 2 + n / 2 - 5) + 1];

  // Drop the pool below the ledge. The front shaping must not cut a thin
  // overflowing sheet down to the pool level through the rock.
  for (let i = 0; i < t.start.length; i += 4) {
    const b = t.start[i + 3];
    t.start[i] = b < 0 ? 0.4 : Math.max(0.15 - b, 0);
  }
  t.write();
  await t.run(1 / 60, 1);
  const spill = await t.read(t.water.surface);
  let minSheet = Infinity;
  for (let i = 0; i < n * n; i++) {
    const b = t.start[i * 4 + 3];
    if (b > 0 && b < level) minSheet = Math.min(minSheet, spill[2 * i] - b);
  }
  return { maxLevelError, ledgeDepth, minSheet, pass: maxLevelError < 1e-4 && Math.abs(ledgeDepth - 0.15) < 1e-4 && minSheet > 0 };
}

// A shallow recess in the foot is still in contact with the bed. The film on
// top must wet the slab and stay level with the water over the rest of it.
export async function stoneFilm(device: GPUDevice) {
  const n = 256, top = 0.25, film = 0.005;
  const t = await bench(device, n, () => 0, (_x, _z, b) => b > 0 ? film : 0,
    (x, z) => Math.max(Math.abs(x), Math.abs(z)) < 2.5 ? top : -1000);
  t.water.seepGain = 0;
  const centre = n * (n / 2) + n / 2;
  t.bounds[4 * centre + 3] = 0.02;
  device.queue.writeTexture({ texture: t.solids }, t.bounds, { bytesPerRow: n * 16 }, [n, n]);
  await t.run(1 / 60, 1);
  const surface = await t.read(t.water.surface), damp = await t.read(t.water.damp.read);
  const levelError = Math.abs(surface[2 * centre] - (top + film));
  const wetness = damp[centre];
  return { levelError, wetness, pass: levelError < 1e-4 && wetness > 1 };
}

// A submerged block settles the last few centimetres onto flat sand. Its thickness
// is unchanged. The pressure it exerted becomes bed height without making a wave.
export async function stoneContact(device: GPUDevice) {
  const n = 256;
  const t = await bench(device, n, () => -1, (_x, _z, b) => -b,
    (x, z) => Math.abs(x) < 0.6 && Math.abs(z) < 0.6 ? -0.25 : -1000);
  const load = new Float32Array(n * n);
  for (let i = 0; i < load.length; i++) {
    load[i] = t.start[i * 4 + 3] + 1;
    t.start[i * 4 + 3] = -1;
  }
  t.write();
  device.queue.writeTexture({ texture: t.water.load.read }, load, { bytesPerRow: n * 4 }, [n, n]);
  await t.run(1 / 60, 1);
  // A second stone passes half a metre above the water, over the block.
  // Its top and the block's bottom must not become one solid.
  for (let i = 0; i < load.length; i++) {
    if (load[i]) t.bounds.set([1.25, -0.25, -0.5, -1000], i * 4);
  }
  device.queue.writeTexture({ texture: t.solids }, t.bounds, { bytesPerRow: n * 16 }, [n, n]);
  await t.run(1 / 60, 2);
  const s = await t.read();
  let maxSpeed = 0, maxLevelError = 0;
  for (let i = 0; i < s.length; i += 4) {
    maxSpeed = Math.max(maxSpeed, Math.abs(s[i + 1]), Math.abs(s[i + 2]));
    maxLevelError = Math.max(maxLevelError, Math.abs(s[i] + s[i + 3]));
  }
  return { maxSpeed, maxLevelError, pass: maxSpeed < 1e-4 && maxLevelError < 1e-4 };
}

// A moving slab displaces 10 cm of a still pool. Raise it 2 cm each frame
// until it clears the water. Check the footprint and the ring just outside it.
export async function stoneLift(device: GPUDevice) {
  const n = 256, depth = 0.5, draft = 0.1;
  const t = await bench(device, n, () => -depth, () => depth);
  const load = new Float32Array(n * n);
  const footprint: number[] = [], rim: number[] = [];
  for (let j = -3; j < 3; j++) for (let i = -3; i < 3; i++) {
    const k = n * (n / 2 + j) + n / 2 + i;
    if (Math.max(Math.abs(i + 0.5), Math.abs(j + 0.5)) > 2) {
      rim.push(k);
    } else {
      footprint.push(k);
      load[k] = draft;
      t.start[4 * k] = depth - draft;
    }
  }
  t.write();
  device.queue.writeTexture({ texture: t.water.load.read }, load, { bytesPerRow: n * 4 }, [n, n]);
  let footprintError = 0, rimError = 0;
  for (let frame = 0; frame <= 6; frame++) {
    const bottom = frame * 0.02 - draft;
    for (const k of footprint) t.bounds.set([bottom + 0.2, -1000, -bottom, bottom], 4 * k);
    device.queue.writeTexture({ texture: t.solids }, t.bounds, { bytesPerRow: n * 16 }, [n, n]);
    await t.run(1 / 60, 1);
    const [state, pressure, surface] = await Promise.all([t.read(), t.read(t.water.load.read), t.read(t.water.surface)]);
    const error = (k: number) => Math.abs(surface[2 * k] - (state[4 * k] + state[4 * k + 3] + pressure[k]));
    footprintError = Math.max(footprintError, ...footprint.map(error));
    rimError = Math.max(rimError, ...rim.map(error));
  }
  return { footprintError, rimError, pass: footprintError < 0.01 && rimError < 0.01 };
}

// Lift a submerged slab out of a still pool. In the middle of its footprint,
// before waves arrive from the edges, the surface must follow the decaying head.
export async function stoneWake(device: GPUDevice) {
  const n = 256, depth = 0.4, thickness = 0.12;
  const t = await bench(device, n, () => -depth, () => depth);
  const load = new Float32Array(n * n);
  for (let j = n / 2 - 4; j < n / 2 + 4; j++) for (let i = n / 2 - 4; i < n / 2 + 4; i++) {
    const k = j * n + i;
    load[k] = thickness;
    t.start[4 * k] = depth - thickness;
  }
  // The slab has just left the solids map. Water and pressure still describe the previous frame.
  t.write();
  device.queue.writeTexture({ texture: t.water.load.read }, load, { bytesPerRow: n * 4 }, [n, n]);
  await t.run(1 / 60, 1);
  const state = await t.read(), pressure = await t.read(t.water.load.read), surface = await t.read(t.water.surface);
  const k = n * (n / 2) + n / 2;
  const remaining = pressure[k];
  const levelError = Math.abs(surface[2 * k] - (state[4 * k] + state[4 * k + 3] + remaining));
  return { remaining, levelError, pass: remaining > 0 && remaining < thickness && levelError < 1e-4 };
}

// A boulder comes to rest with its foot on the bed and its sides above the
// water. The open space must not close when the body stops moving.
export async function stoneOverhang(device: GPUDevice) {
  const n = 256, bed = -0.12, top = 0.6;
  const t = await bench(device, n, () => bed, (_x, _z, b) => Math.max(-b, 0),
    (x, z) => Math.max(Math.abs(x), Math.abs(z)) < 0.5 ? top : -1000);
  t.water.seepGain = 0;
  const sides: number[] = [];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const k = j * n + i;
    if (Math.max(Math.abs(i + 0.5 - n / 2), Math.abs(j + 0.5 - n / 2)) * t.dx > 1.4) continue;
    if (t.start[4 * k + 3] > 0) continue;
    sides.push(k);
  }
  const place = async (resting: boolean) => {
    for (const k of sides) t.bounds.set([top, resting ? top : -1000, resting ? -1000 : -0.2, 0.2], 4 * k);
    device.queue.writeTexture({ texture: t.solids }, t.bounds, { bytesPerRow: n * 16 }, [n, n]);
    await t.run(1 / 60, 2);
  };
  await place(false);
  await place(true);
  const state = await t.read(), surface = await t.read(t.water.surface);
  let maxSpeed = 0, maxLevelError = 0;
  for (const k of sides) {
    maxSpeed = Math.max(maxSpeed, Math.abs(state[4 * k + 1]), Math.abs(state[4 * k + 2]));
    maxLevelError = Math.max(maxLevelError, Math.abs(state[4 * k + 3] + state[4 * k]), Math.abs(surface[2 * k]));
  }

  // Under the middle of the foot is a closed pocket full of water. Another
  // 15 cm above the stone must be able to leave across the surrounding lip.
  const centre = n * (n / 2) + n / 2, roof = 0.2, gap = roof - bed;
  t.bounds.set([top, top, -1000, roof], 4 * centre);
  device.queue.writeTexture({ texture: t.solids }, t.bounds, { bytesPerRow: n * 16 }, [n, n]);
  t.start.set([gap + 0.15, 0, 0, top - gap], 4 * centre);
  t.write();
  await t.run(1 / 60, 36);
  const drained = await t.read();
  const remaining = drained[4 * centre] - gap;
  const volumeError = Math.abs(t.volume(drained) - t.volume(t.start));
  return { maxSpeed, maxLevelError, remaining, volumeError,
    pass: maxSpeed < 1e-4 && maxLevelError < 1e-4 && Math.abs(remaining) < 0.01 && volumeError < 1e-4 };
}

export async function runTests(n = 1024) {
  const { device } = await createGpu();
  device.addEventListener('uncapturederror', (e) => console.error('[gpu]', (e as GPUUncapturedErrorEvent).error.message));
  const out: Record<string, unknown> = {};
  out.stoneSurface = await stoneSurface(device);
  out.stoneFilm = await stoneFilm(device);
  out.stoneContact = await stoneContact(device);
  out.stoneLift = await stoneLift(device);
  out.stoneWake = await stoneWake(device);
  out.stoneOverhang = await stoneOverhang(device);

  // 1. Lake at rest over rough ground with islands.
  {
    const t = await bench(device, n, (x, z) => -1 + 0.8 * Math.sin(x * 0.9) * Math.cos(z * 0.7) + 0.6 * Math.sin(x * 0.21 + z * 0.3), (_x, _z, b) => Math.max(-0.2 - b, 0));
    await t.run(1 / 60, 600);
    const s = await t.read();
    let v = 0, dev = 0;
    for (let i = 0; i < s.length; i += 4) { v = Math.max(v, Math.abs(s[i + 1]), Math.abs(s[i + 2])); if (s[i] > 0.01) dev = Math.max(dev, Math.abs(s[i] + s[i + 3] + 0.2)); }
    out.lakeAtRest = { maxSpeed: v, maxLevelError: dev, pass: v < 1e-3 && dev < 1e-4 };
  }
  // 2. Dam break on a wet bed (Stoker): shock position and plateau height.
  {
    const hl = 1, hr = 0.2;
    const t = await bench(device, n, () => -2, (x) => (x < 0 ? hl : hr));
    const T = 3;
    await t.run(1 / 120, T * 120);
    const s = await t.read();
    // Solve for the middle state by bisection.
    const cl = Math.sqrt(GRAVITY * hl);
    const f = (hm: number) => { const um = 2 * (cl - Math.sqrt(GRAVITY * hm)); return (hm - hr) * Math.sqrt((GRAVITY / 2) * (1 / hm + 1 / hr)) - um; };
    let a = hr, b = hl; for (let i = 0; i < 80; i++) { const m = (a + b) / 2; if (f(m) > 0) b = m; else a = m; }
    const hm = (a + b) / 2, um = 2 * (cl - Math.sqrt(GRAVITY * hm)), shock = (hm * um) / (hm - hr);
    const row = Math.floor(n / 2) * n;
    let front = 0, err = 0, cnt = 0;
    for (let i = 0; i < n; i++) {
      const x = (i + 0.5) * t.dx - DOMAIN / 2, h = s[(row + i) * 4];
      if (h > (hm + hr) / 2) front = x;
      const xi = x / T;
      const exact = xi < -cl ? hl : xi < um - Math.sqrt(GRAVITY * hm) ? ((2 * cl - xi) / 3) ** 2 / GRAVITY : xi < shock ? hm : hr;
      if (Math.abs(x) < 20) { err += Math.abs(h - exact); cnt++; }
    }
    const plateau = s[(row + Math.floor((0.7 * shock * T + DOMAIN / 2) / t.dx)) * 4];
    out.damBreakWet = { shockExact: +(shock * T).toFixed(3), shockSim: +front.toFixed(3), plateauExact: +hm.toFixed(4), plateauSim: +plateau.toFixed(4), meanError: +(err / cnt).toFixed(4), pass: Math.abs(front - shock * T) < 0.25 && Math.abs(plateau - hm) < 0.02 };
  }
  // 3. Dam break on a dry bed (Ritter): the mean depth error, no negative depth, mass kept.
  {
    const t = await bench(device, n, () => -2, (x) => (x < 0 ? 1 : 0));
    const v0 = t.volume(t.start);
    const T = 2.5;
    await t.run(1 / 120, T * 120);
    const s = await t.read();
    const c = Math.sqrt(GRAVITY), row = Math.floor(n / 2) * n;
    let err = 0, cnt = 0, neg = 0;
    for (let i = 0; i < n; i++) {
      const x = (i + 0.5) * t.dx - DOMAIN / 2, xi = x / T, h = s[(row + i) * 4];
      const exact = xi < -c ? 1 : xi < 2 * c ? (2 * c - xi) ** 2 / (9 * GRAVITY) : 0;
      if (Math.abs(x) < 24) { err += Math.abs(h - exact); cnt++; }
    }
    for (let i = 0; i < s.length; i += 4) if (s[i] < 0) neg++;
    out.damBreakDry = { meanError: +(err / cnt).toFixed(4), negativeCells: neg, massDrift: +((t.volume(s) - v0) / v0).toExponential(2), pass: err / cnt < 0.015 && neg === 0 && Math.abs(t.volume(s) - v0) / v0 < 1e-3 };
  }
  // 4. Solution of Thacker: water swinging in a parabolic bowl, with a moving shoreline.
  {
    const a = 14, h0 = 1, B = 2;
    const omega = Math.sqrt(2 * GRAVITY * h0) / a, period = (2 * Math.PI) / omega;
    const bed = (x: number, z: number) => h0 * ((x * x + z * z) / (a * a) - 1);
    const level = (x: number, _z: number, time: number) => (2 * B * h0 / (a * a)) * (x * Math.cos(omega * time) - (B / 2) * Math.cos(omega * time) ** 2);
    const t = await bench(device, n, bed, (x, z, b) => Math.max(level(x, z, 0) - b, 0));
    const steps = Math.round(period * 60);
    await t.run(period / steps, steps);
    const s = await t.read();
    let err = 0, cnt = 0, vmax = 0;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const x = (i + 0.5) * t.dx - DOMAIN / 2, z = (j + 0.5) * t.dx - DOMAIN / 2, o = (j * n + i) * 4;
      const h = Math.max(level(x, z, 0) - bed(x, z), 0);
      if (h > 0.02) { err += Math.abs(s[o] - h); cnt++; }
      vmax = Math.max(vmax, Math.abs(s[o + 2]));
    }
    out.bowlAfterOnePeriod = { period: +period.toFixed(2), meanError: +(err / cnt).toFixed(4), amplitude: +(2 * B * h0 / a).toFixed(3), crossFlow: +vmax.toFixed(4), pass: err / cnt < 0.03 };
  }
  // 5. One source. The shared numbers live in app/contracts.ts and reach WGSL only through WORLD_WGSL;
  //    the swell profile and sea_at() exist once, in ocean/seaSample.ts, for the rim of the solver and
  //    the open sea alike. On the GPU the solver's side of sea_at() must give the swell that
  //    LongWaves.elevation() gives on the CPU, also after three days, when an f32 time had lost the
  //    crests; and the cay must shelter its lee only.
  {
    const lf = (code: string) => code.replace(/\r\n/g, '\n');
    const world = lf(WORLD_WGSL);
    const scalar = (name: string) => Number(world.match(new RegExp(`const ${name} = ([\\d.]+);`))?.[1]);
    const pair = (name: string) => world.match(new RegExp(`const ${name} = vec2f\\(([\\d.]+), ([\\d.]+)\\);`))?.slice(1).map(Number).join() ?? '';
    const swell = new LongWaves(device);
    const others = lf(commonCode + islandCode + opticsCode + swell.wgsl);
    const source = {
      numbers: scalar('DOMAIN_SIZE') === DOMAIN && scalar('SHELF_DEPTH') === SHELF_DEPTH && scalar('FAR_DEPTH') === FAR_DEPTH
        && pair('ISLAND_CENTRE') === ISLAND_CENTRE.join() && pair('ISLAND_AXES') === ISLAND_AXES.join(),
      profile: lf(SEA_WGSL).split('fn swell_shape(').length === 2 && !/fn swell_shape\(|struct SwellShape|fn swell_at\(/.test(others),
      noCopies: !/const (DOMAIN_SIZE|SWELL_DEPTH|ISLAND_CENTRE|ISLAND_AXES)\b|under_DOMAIN|let shelf = \d|\b72\.0\b/.test(others) && !/\b36\.0\b/.test(lf(islandCode)),
    };
    const time = 3 * 86400 + 0.25;
    const places: [number, number][] = [];
    for (let i = 0; i < 15; i++) places.push([-30 + 4 * i, -34 + 2 * (i % 7)]);
    places.push([1, 30]); // in the lee of the cay
    const probeAt = device.createBuffer({ size: places.length * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(probeAt, 0, new Float32Array(places.flat()));
    const probeOut = device.createBuffer({ size: places.length * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const back = device.createBuffer({ size: probeOut.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const kernel = new Kernel(device, { label: 'test.sea', code: `${WORLD_WGSL}${swell.wgsl}${BEACH.shelter}${SEA_WGSL}
@group(0) @binding(0) var<uniform> U: SwellParams;
@group(0) @binding(1) var<storage, read> probeAt: array<vec2f>;
@group(0) @binding(2) var<storage, read_write> probeOut: array<vec4f>;
@compute @workgroup_size(16)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&probeAt)) { return; }
  let p = probeAt[id.x];
  let s = sea_at(p, 0.0);
  probeOut[id.x] = vec4f(s.height, scene_shelter(p, sea_heading()), s.velocity);
}` });
    const e = device.createCommandEncoder();
    const pass = e.beginComputePass();
    kernel.dispatch(pass, kernel.group({ U: swell.stage(0, time, 1), probeAt, probeOut }), places.length);
    pass.end();
    e.copyBufferToBuffer(probeOut, 0, back, 0, probeOut.size);
    device.queue.submit([e.finish()]);
    await back.mapAsync(GPUMapMode.READ);
    const r = new Float32Array(back.getMappedRange().slice(0));
    back.unmap();
    let error = 0, height = 0, open = 1;
    for (let i = 0; i < places.length - 1; i++) {
      const cpu = swell.elevation(places[i][0], places[i][1], time);
      error = Math.max(error, Math.abs(r[4 * i] - cpu));
      height = Math.max(height, Math.abs(cpu));
      open = Math.min(open, r[4 * i + 1]);
    }
    const lee = r[4 * (places.length - 1) + 1];
    out.oneSource = {
      ...source, rimError: +error.toExponential(2), rimHeight: +height.toFixed(3), shelterOpen: +open.toFixed(4), shelterLee: +lee.toFixed(3),
      pass: Object.values(source).every(Boolean) && error < 1e-5 && height > 0.05 && open > 0.999 && lee < 0.6,
    };
  }
  return out;
}
