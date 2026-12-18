/**
 * Lab for the wind waves: open sea up to the horizon with a stand-in sky.
 *
 *   /lab/ocean/?size=256&cascades=3&live
 *
 * window.lab drives everything (see `api` at the end): presets, camera, sun, time,
 * statistics read back from the GPU and GPU timings. The scripts in steps/ use it:
 *   views.mjs       standard cameras
 *   statistics.mjs  wave height, slopes and whitecaps against theory
 *   library.mjs     light functions against brute force integration
 *   slopes.mjs      slopes of the library against the displaced surface
 *   cost.mjs        GPU and CPU times
 *   sequence.mjs    consecutive frames for flicker analysis
 */
import { createLab } from '../harness.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { Kernel, compileModule } from '../../src/gpu/kernel.ts';
import { makeTexture } from '../../src/gpu/textures.ts';
import { WindWaves, type Wind } from '../../src/ocean/WindWaves.ts';
import { coxMunk } from '../../src/ocean/spectrum.ts';
import skyCode from './sky.wgsl?raw';
import seaCode from './sea.wgsl?raw';
import postCode from './post.wgsl?raw';
import compositeCode from './composite.wgsl?raw';

const query = new URLSearchParams(location.search);
const SEGMENTS = 1536;
const RINGS = 1500;
const SAMPLES = 4;
const HDR: GPUTextureFormat = 'rgba16float';

const lab = await createLab();
const { device, canvas } = lab;
const width = canvas.width;
const height = canvas.height;

const waves = new WindWaves(device, {
  size: query.get('size') === '512' ? 512 : 256,
  cascades: query.get('cascades') === '4' ? 4 : 3,
  seed: Number(query.get('seed') ?? 1),
});

// Everything else follows from the speed, as in the app.
const WINDS: Record<string, Partial<Wind>> = {
  calm: { speed: 1.5 }, light: { speed: 4.5 }, moderate: { speed: 7 }, fresh: { speed: 10.5 }, strong: { speed: 14 },
};

// --- sky -------------------------------------------------------------------
const skyParams = new UniformStruct(device, 'SkyParamsHost', { sun: 'vec3f', haze: 'f32' });
const skyTable = makeTexture(device, { label: 'lab.sky', width: 256, height: 128, format: HDR });
const lights = device.createBuffer({ label: 'lab.lights', size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
const skyBake = new Kernel(device, { label: 'lab.sky', code: skyCode, entry: 'bake' });
const skyLights = new Kernel(device, { label: 'lab.lights', code: skyCode, entry: 'lights' });

// --- sea -------------------------------------------------------------------
const view = new UniformStruct(device, 'View', {
  viewProj: 'mat4x4f',
  eye: 'vec3f', time: 'f32',
  sun: 'vec3f', travel: 'f32',
  forward: 'vec3f', yaw: 'f32',
  right: 'vec3f', mode: 'f32',
  up: 'vec3f', shore: 'f32',
  lens: 'vec4f', grid: 'vec4f', size: 'vec4f', tail: 'vec4f',
  gusts: 'f32', shelter: 'f32',
  swell: 'array<vec4f,12>', swellAmp: 'array<vec4f,12>',
});
const seaModule = compileModule(device, 'lab.sea', `const SEGMENTS = ${SEGMENTS}u;\n${view.wgsl}${waves.wgsl}${seaCode}`);
const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
const seaLayout = device.createBindGroupLayout({
  entries: [
    { binding: 0, visibility: both, buffer: { type: 'uniform' } },
    { binding: 1, visibility: both, texture: { viewDimension: '2d-array' } },
    { binding: 2, visibility: both, texture: { viewDimension: '2d-array' } },
    { binding: 3, visibility: both, sampler: {} },
    { binding: 4, visibility: both, texture: {} },
    { binding: 5, visibility: both, sampler: {} },
    { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
  ],
});
const linear = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
const seaGroup = device.createBindGroup({
  layout: seaLayout,
  entries: [
    { binding: 0, resource: { buffer: view.buffer } },
    { binding: 1, resource: waves.displacement.createView() },
    { binding: 2, resource: waves.slope.createView() },
    { binding: 3, resource: waves.sampler },
    { binding: 4, resource: skyTable.createView() },
    { binding: 5, resource: linear },
    { binding: 6, resource: { buffer: lights } },
  ],
});
const layout = device.createPipelineLayout({ bindGroupLayouts: [seaLayout] });
const depthStencil = (compare: GPUCompareFunction, write: boolean): GPUDepthStencilState => ({ format: 'depth32float', depthCompare: compare, depthWriteEnabled: write });
const skyPipe = device.createRenderPipeline({
  label: 'lab.sky', layout, vertex: { module: seaModule, entryPoint: 'sky_vs' },
  fragment: { module: seaModule, entryPoint: 'sky_fs', targets: [{ format: HDR }] },
  depthStencil: depthStencil('always', false), multisample: { count: SAMPLES },
});
const seaPipe = device.createRenderPipeline({
  label: 'lab.sea', layout, vertex: { module: seaModule, entryPoint: 'sea_vs' },
  fragment: { module: seaModule, entryPoint: 'sea_fs', targets: [{ format: HDR }] },
  primitive: { topology: 'triangle-strip', cullMode: 'none' },
  depthStencil: depthStencil('greater', true), multisample: { count: SAMPLES },
});
const mapPipe = device.createRenderPipeline({
  label: 'lab.map', layout, vertex: { module: seaModule, entryPoint: 'sky_vs' },
  fragment: { module: seaModule, entryPoint: 'map_fs', targets: [{ format: lab.format }] },
});

const costPipe = device.createRenderPipeline({
  label: 'lab.cost', layout, vertex: { module: seaModule, entryPoint: 'sky_vs' },
  fragment: { module: seaModule, entryPoint: 'cost_fs', targets: [{ format: HDR }] },
});

const target = (label: string, format: GPUTextureFormat, sampleCount: number) =>
  device.createTexture({ label, size: [width, height], format, sampleCount, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
const colourMs = target('lab.colour.ms', HDR, SAMPLES);
const depthMs = target('lab.depth', 'depth32float', SAMPLES);
const colour = target('lab.colour', HDR, 1);

// --- bloom -----------------------------------------------------------------
const LEVELS = 7;
const half = (n: number, l: number) => Math.max(1, Math.ceil(n / 2 ** (l + 1)));
const downTex = Array.from({ length: LEVELS }, (_, l) => makeTexture(device, { label: `lab.down${l}`, width: half(width, l), height: half(height, l), format: HDR }));
const upTex = Array.from({ length: LEVELS - 1 }, (_, l) => makeTexture(device, { label: `lab.up${l}`, width: half(width, l), height: half(height, l), format: HDR }));
const down = new Kernel(device, { label: 'lab.bloom.down', code: postCode, entry: 'down' });
const up = new Kernel(device, { label: 'lab.bloom.up', code: postCode, entry: 'up' });
const post = new UniformStruct(device, 'PostHost', { exposure: 'f32', bloom: 'f32', mode: 'f32', spare: 'f32' });
const composite = lab.fullscreen('lab.composite', compositeCode);

// --- state -----------------------------------------------------------------
/** `glint` scales the sun path: 1 is physical. */
const state = {
  time: 40,
  eye: [0, 1.7, 0] as [number, number, number], yaw: 0, pitch: -0.1, fov: 62,
  sunElevation: 14, sunAzimuth: 0, haze: 1.6,
  exposure: 0.86, bloom: 0.05, gusts: 0.3, shelter: 1, glint: 1, mode: 0, shore: 6,
  swellHeight: 0.22, swellPeriod: 5.6, mapWidth: 250,
};
let sunDirty = true;

function setSwell(): void {
  const wave: number[] = [];
  const amp: number[] = [];
  const weights = Array.from({ length: 12 }, (_, i) => {
    const f = 0.74 + 0.62 * ((i + 0.5) / 12);
    return Math.exp(-((f - 1) ** 2) / (2 * (f < 1 ? 0.09 : 0.15) ** 2)) + 0.06;
  });
  const norm = Math.sqrt(weights.reduce((s, w) => s + w * w, 0) / 2);
  for (let i = 0; i < 12; i++) {
    const f = 0.74 + 0.62 * ((i + 0.5) / 12);
    const omega = (2 * Math.PI * f) / state.swellPeriod;
    let k = (omega * omega) / 9.81;
    for (let n = 0; n < 30; n++) k = (omega * omega) / (9.81 * Math.tanh(k * 3));
    const a = Math.PI / 2 - 0.16 + (((i * 0.75487766625 + 0.31) % 1) - 0.5) * 0.6;
    wave.push(k * Math.cos(a), k * Math.sin(a), omega, 2 * Math.PI * ((i * 0.5698402909 + 0.17) % 1));
    amp.push((state.swellHeight / 4) * (weights[i] / norm), 0, 0, 0);
  }
  view.set({ swell: wave, swellAmp: amp });
}
setSwell();

const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function updateView(): void {
  const { eye, yaw, pitch, fov } = state;
  const rad = Math.PI / 180;
  const e = state.sunElevation * rad;
  const a = state.sunAzimuth * rad;
  const sun = [Math.sin(a) * Math.cos(e), Math.sin(e), -Math.cos(a) * Math.cos(e)];
  const forward = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
  const right = [Math.cos(yaw), 0, Math.sin(yaw)];
  const upward = cross(right, forward);
  const ty = Math.tan((fov * rad) / 2);
  const tx = (ty * width) / height;
  const near = 0.05;
  const [r, u, f] = [right, upward, forward];
  const m = [
    r[0] / tx, u[0] / ty, 0, f[0],
    r[1] / tx, u[1] / ty, 0, f[1],
    r[2] / tx, u[2] / ty, 0, f[2],
    -dot(r, eye) / tx, -dot(u, eye) / ty, near, -dot(f, eye),
  ];
  // Rings grow geometrically out to a bit beyond the horizon.
  const first = Math.max(0.06, 0.1 * eye[1]);
  const reach = 1.6 * Math.sqrt(2 * 7.4e6 * Math.max(eye[1], 0.5));
  const steep = pitch - (fov * rad) / 2 < -1.15;
  const window = steep ? 2 * Math.PI : Math.min(2 * Math.PI, 2 * Math.atan(tx / Math.max(0.2, Math.cos(Math.abs(pitch) + (fov * rad) / 2))) + 0.25);
  view.set({
    viewProj: m, eye, time: state.time, sun, travel: waves.travel, forward, yaw, right, mode: state.mode, up: upward,
    shore: state.shore, lens: [state.mode > 2.5 ? state.mapWidth : tx, ty, 0, 0], grid: [first, Math.log(reach / first) / RINGS, window, 0],
    size: [width, height, state.glint, 0], tail: waves.tail, gusts: state.gusts, shelter: state.shelter,
  }).flush();
  if (sunDirty) skyParams.set({ sun, haze: state.haze }).flush();
  post.set({ exposure: state.exposure, bloom: state.bloom, mode: state.mode }).flush();
}

const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

function drawSea(enc: GPUCommandEncoder): void {
  const pass = enc.beginRenderPass({
    label: 'lab.sea',
    colorAttachments: [{ view: colourMs.createView(), resolveTarget: colour.createView(), loadOp: 'clear', storeOp: 'discard', clearValue: [0, 0, 0, 1] }],
    depthStencilAttachment: { view: depthMs.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'discard' },
  });
  pass.setBindGroup(0, seaGroup);
  pass.setPipeline(skyPipe);
  pass.draw(3);
  pass.setPipeline(seaPipe);
  pass.draw((SEGMENTS + 1) * 2, RINGS);
  pass.end();
}

function drawBloom(enc: GPUCommandEncoder): void {
  const pass = enc.beginComputePass({ label: 'lab.bloom' });
  for (let l = 0; l < LEVELS; l++) {
    down.dispatch(pass, down.group({ source: l ? downTex[l - 1] : colour, smp: linear, target0: downTex[l] }), downTex[l].width, downTex[l].height);
  }
  for (let l = LEVELS - 2; l >= 0; l--) {
    up.dispatch(pass, up.group({ source: downTex[l], wider: l === LEVELS - 2 ? downTex[l + 1] : upTex[l + 1], smp: linear, target0: upTex[l] }), upTex[l].width, upTex[l].height);
  }
  pass.end();
}

/** Renders the current state and resolves once the picture is on the canvas. */
async function render(): Promise<void> {
  updateView();
  const enc = device.createCommandEncoder();
  if (sunDirty) {
    const pass = enc.beginComputePass();
    skyBake.dispatch(pass, skyBake.group({ S: skyParams, skyOut: skyTable }), 256, 128);
    skyLights.dispatch(pass, skyLights.group({ S: skyParams, sunOut: lights }), 1);
    pass.end();
    sunDirty = false;
  }
  waves.encode(enc, state.time);
  const screen = lab.context.getCurrentTexture().createView();
  if (state.mode > 2.5) {
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: screen, loadOp: 'clear', storeOp: 'store' }] });
    pass.setPipeline(mapPipe);
    pass.setBindGroup(0, seaGroup);
    pass.draw(3);
    pass.end();
  } else {
    drawSea(enc);
    drawBloom(enc);
    composite(enc, screen, { P: post, hdr: colour, glow: upTex[0], smp: linear });
  }
  device.queue.submit([enc.finish()]);
  await device.queue.onSubmittedWorkDone();
  await frame();
}

/** Runs the waves without drawing, so that foam has a history. */
async function advance(seconds: number, fps = 30): Promise<void> {
  const steps = Math.round(seconds * fps);
  for (let i = 0; i < steps; i++) {
    state.time += 1 / fps;
    const enc = device.createCommandEncoder();
    waves.encode(enc, state.time);
    device.queue.submit([enc.finish()]);
    if (i % 30 === 29) await device.queue.onSubmittedWorkDone();
  }
}

/** Reads a whole mip 0 layer stack back, four half floats per texel. */
async function readLayers(tex: GPUTexture): Promise<Float32Array> {
  const n = tex.width;
  const bytes = n * n * 8 * tex.depthOrArrayLayers;
  const buf = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: n * 8, rowsPerImage: n }, [n, n, tex.depthOrArrayLayers]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const Half = (globalThis as any).Float16Array as { new (b: ArrayBuffer): ArrayLike<number> };
  const out = Float32Array.from(new Half(buf.getMappedRange()));
  buf.destroy();
  return out;
}

/** Statistics of the textures as they are, averaged over `frames` moments in time. */
async function stats(frames = 8, gap = 1.7) {
  const C = waves.cascades;
  const texels = waves.size ** 2;
  const sum = Array.from({ length: C }, () => ({ height: 0, along: 0, across: 0, fold: 0, foam: 0, breaking: 0, area: 0, third: 0 }));
  const dir = [Math.cos(waves.wind.direction), Math.sin(waves.wind.direction)];
  for (let f = 0; f < frames; f++) {
    await advance(gap);
    const move = await readLayers(waves.displacement);
    const slope = await readLayers(waves.slope);
    for (let c = 0; c < C; c++) {
      const s = sum[c];
      for (let i = 0; i < texels; i++) {
        const m = (c * texels + i) * 4;
        const e = ((c + C) * texels + i) * 4;
        const fold = move[m + 3];
        // Weighted with the area a texel covers after the horizontal displacement.
        const area = Math.max(fold, 0);
        const along = slope[m] * dir[0] + slope[m + 1] * dir[1];
        const across = -slope[m] * dir[1] + slope[m + 1] * dir[0];
        s.height += move[m + 1] ** 2 * area;
        s.third += move[m + 1] ** 3 * area;
        s.along += along * along * area;
        s.across += across * across * area;
        s.fold += (fold - 1) ** 2;
        s.foam += slope[e + 2];
        s.breaking += fold < 0 ? 1 : 0;
        s.area += area;
      }
    }
  }
  const total = { height: 0, along: 0, across: 0, foam: 0 };
  const bands = sum.map((s, c) => {
    const b = waves.stats.bands[c];
    const out = {
      patch: b.patch, wavelengths: [+b.longest.toFixed(3), +b.shortest.toFixed(4)],
      Hs: 4 * Math.sqrt(s.height / s.area), HsExpected: 4 * Math.sqrt(b.elevation),
      mss: (s.along + s.across) / s.area, mssExpected: b.along + b.across,
      foldDeviation: Math.sqrt(s.fold / (texels * frames)), foam: s.foam / (texels * frames), overturned: s.breaking / (texels * frames),
    };
    total.height += s.height / s.area;
    total.along += s.along / s.area;
    total.across += s.across / s.area;
    total.foam += s.foam / (texels * frames);
    return out;
  });
  const { tail } = waves.stats;
  const cm = coxMunk(waves.wind.speed);
  return {
    wind: { ...waves.wind }, peakWavelength: waves.stats.peakWavelength,
    Hs: 4 * Math.sqrt(total.height), HsExpected: waves.stats.significantHeight,
    mss: total.along + total.across + tail.along + tail.across, mssSpectrum: waves.stats.slopeAlong + waves.stats.slopeAcross, mssCoxMunk: cm.total, mssSlick: coxMunk(waves.wind.speed, true).total,
    along: total.along + tail.along, alongCoxMunk: cm.along, across: total.across + tail.across, acrossCoxMunk: cm.across,
    tail: tail.along + tail.across, whitecaps: total.foam, whitecapsExpected: waves.stats.whitecaps, bands,
  };
}

/** Runs `record` once per frame between two timestamps and returns sorted milliseconds. */
async function measure(frames: number, record: (enc: GPUCommandEncoder, writes: GPUComputePassTimestampWrites) => void): Promise<number[]> {
  const set = device.createQuerySet({ type: 'timestamp', count: 2 });
  const resolve = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size: 16 * frames, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  for (let i = 0; i < frames; i++) {
    const enc = device.createCommandEncoder();
    record(enc, { querySet: set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 });
    enc.resolveQuerySet(set, 0, 2, resolve, 0);
    enc.copyBufferToBuffer(resolve, 0, read, i * 16, 16);
    device.queue.submit([enc.finish()]);
    if (i % 8 === 7) await device.queue.onSubmittedWorkDone();
  }
  await read.mapAsync(GPUMapMode.READ);
  const t = new BigUint64Array(read.getMappedRange());
  const ms = Array.from({ length: frames }, (_, i) => Number(t[i * 2 + 1] - t[i * 2]) / 1e6).sort((a, b) => a - b);
  read.destroy();
  return ms;
}
const summary = (ms: number[]) => ({ median: ms[ms.length >> 1], fastest: ms[0], p95: ms[Math.floor(ms.length * 0.95)] });

/** GPU time in milliseconds of the complete encode(), one submit per frame. */
async function timing(frames = 240) {
  const ms = await measure(frames, (enc, writes) => {
    state.time += 1 / 60;
    waves.encode(enc, state.time, { pass: () => ({ timestampWrites: writes }) } as never);
  });
  return { size: waves.size, cascades: waves.cascades, ...summary(ms) };
}

/** GPU time of the fragment functions over a full screen of sea, with and without the library. */
async function shading(frames = 120) {
  const run = async (mode: number) => {
    state.mode = mode;
    updateView();
    return summary(await measure(frames, (enc, writes) => {
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: colour.createView(), loadOp: 'clear', storeOp: 'store' }], timestampWrites: writes });
      pass.setPipeline(costPipe);
      pass.setBindGroup(0, seaGroup);
      pass.draw(3);
      pass.end();
    }));
  };
  const library = await run(0);
  const empty = await run(10);
  state.mode = 0;
  return { width, height, library, empty };
}

/** CPU time of setWind() in milliseconds. */
function windCost(calls = 200) {
  const start = performance.now();
  for (let i = 0; i < calls; i++) waves.setWind({ speed: 3 + (8 * i) / calls });
  return (performance.now() - start) / calls;
}

const api = {
  state, waves, WINDS, render, advance, stats, timing, shading, windCost,
  wind(name: string | Partial<Wind>) { waves.setWind(typeof name === 'string' ? WINDS[name] : name); },
  set(values: Partial<typeof state>) {
    Object.assign(state, values);
    if ('sunElevation' in values || 'sunAzimuth' in values || 'haze' in values) sunDirty = true;
    if ('swellHeight' in values || 'swellPeriod' in values) setSwell();
  },
  async lights() {
    const buf = device.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder();
    enc.copyBufferToBuffer(lights, 0, buf, 0, 32);
    device.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    return Array.from(new Float32Array(buf.getMappedRange()));
  },
};

api.wind(query.get('wind') ?? 'light');
await render();

if (query.has('live')) {
  // Drag to look, wheel for the height of the eye, 1..5 for the wind.
  const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);
  canvas.addEventListener('pointermove', (e) => {
    if (!e.buttons) return;
    state.yaw -= e.movementX * 0.002;
    state.pitch = clamp(state.pitch + e.movementY * 0.002, -1.4, 1.2);
  });
  addEventListener('wheel', (e) => { state.eye[1] = clamp(state.eye[1] * Math.exp(e.deltaY * 0.001), 0.3, 80); });
  addEventListener('keydown', (e) => {
    const name = Object.keys(WINDS)[Number(e.key) - 1];
    if (name) api.wind(name);
  });
  let last = performance.now();
  const tick = async () => {
    const now = performance.now();
    state.time += Math.min((now - last) / 1000, 0.1);
    last = now;
    await render();
    void tick();
  };
  void tick();
}
lab.ready(api);
