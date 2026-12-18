/**
 * Lab for the sand look: one frozen beach, camera presets, timings.
 *   ?grid=4096   cells of the simulated height field over 72 m (1024, 2048, 4096)
 *   ?maps=2048   size of the baked grain tiles
 * window.lab drives everything, see `api` at the bottom.
 */
import { Matrix4, Vector3 } from 'three/webgpu';
import { compileModule, Kernel, toBinding, type Resource } from '../../src/gpu/kernel.ts';
import { Profiler } from '../../src/gpu/profiler.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { makeTexture } from '../../src/gpu/textures.ts';
import { SandMaps } from '../../src/render/sand/SandMaps.ts';
import noiseCode from '../../src/shaders/noise.wgsl?raw';
import sandCode from '../../src/shaders/sand.wgsl?raw';
import { createLab } from '../harness.ts';
import sceneCode from './scene.wgsl?raw';
import viewCode from './view.wgsl?raw';

const lab = await createLab();
const { device, canvas, context } = lab;
const query = new URLSearchParams(location.search);
const number = (name: string, fallback: number): number => Number(query.get(name) ?? fallback);

const DOMAIN = 72;
const GRID = number('grid', 4096);
const STAMP = { width: 4096, height: 3072, size: [8.192, 6.144] as const, centre: [0, -0.6] as const };
const RINGS = 1300;
const SEGMENTS = 900;

const maps = new SandMaps(device, { size: number('maps', 2048) });
const bakeMs = await maps.ready;

// --- Scene -----------------------------------------------------------------

const height = makeTexture(device, { label: 'lab.height', width: GRID, format: 'r32float' });
const state = makeTexture(device, { label: 'lab.state', width: GRID, format: 'rgba16float' });
const stamp = makeTexture(device, { label: 'lab.stamp', width: STAMP.width, height: STAMP.height, format: 'rgba16float' });

const random = ((s) => () => ((s = Math.imul(s ^ (s >>> 15), 2246822519) ^ Math.imul(s ^ (s >>> 13), 3266489917)) >>> 0) / 4294967296)(1234567);
const stoneList: number[] = [];
const place = (x: number, z: number, w: number): void => { stoneList.push(x, z, w, random()); };
// Stones sit on the foreshore that the backwash crosses.
place(-0.55, -1.02, 0.030); place(0.62, -0.80, 0.022); place(1.55, -1.30, 0.034); place(-1.70, -1.45, 0.026);
place(2.30, -0.72, 0.020); place(0.10, -1.95, 0.028); place(-2.60, -0.95, 0.018); place(1.05, -2.25, 0.024);
for (let i = 0; i < 22; i++) place((random() - 0.5) * 7.4, -0.7 - random() * 2.4, 0.007 + 0.016 * random() ** 2);
const stones = device.createBuffer({ label: 'lab.stones', size: stoneList.length * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
device.queue.writeBuffer(stones, 0, new Float32Array(stoneList));
const STONES = stoneList.length / 4;

const scene = new UniformStruct(device, 'Scene', { stampCentre: 'vec2f', stampSize: 'vec2f', domain: 'f32', gloss: 'f32' });
const sceneSource = scene.wgsl + noiseCode + sandCode + sceneCode;
const kField = new Kernel(device, { label: 'lab.field', code: sceneSource, entry: 'field' });
const kStamp = new Kernel(device, { label: 'lab.stamp', code: sceneSource, entry: 'stamp' });
const params: Record<string, number> = {
  gloss: 1, sunElevation: 14, sunAzimuth: 232, sunGain: 5.6, skyGain: 1, exposure: 0.9, trails: 1, shadows: 1, shadowSteps: 24, enclosure: 1, pool: 0.17, debug: 0, windAzimuth: 70, waveAzimuth: 8, flat: 0, stones: 1, samples: 16, time: 0,
};

function buildScene(): void {
  scene.set({ stampCentre: STAMP.centre, stampSize: STAMP.size, domain: DOMAIN, gloss: params.gloss }).flush();
  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass();
  kField.dispatch(pass, kField.group({ S: scene, heightOut: height, stateOut: state }), GRID, GRID);
  kStamp.dispatch(pass, kStamp.group({ S: scene, stampOut: stamp, stones }), STAMP.width, STAMP.height);
  pass.end();
  device.queue.submit([enc.finish()]);
}
buildScene();

// --- Pipelines -------------------------------------------------------------

const view = new UniformStruct(device, 'View', {
  viewProj: 'mat4x4f', invViewProj: 'mat4x4f', eye: 'vec3f', yaw: 'f32', sun: 'vec3f', frame: 'f32', sunLight: 'vec3f', sector: 'f32',
  resolution: 'vec2f', stampCentre: 'vec2f', stampSize: 'vec2f', wind: 'vec2f', waves: 'vec2f',
  domain: 'f32', near0: 'f32', far: 'f32', segments: 'u32', rings: 'u32', skyGain: 'f32', trails: 'f32', shadows: 'f32', shadowSteps: 'f32', enclosure: 'f32', pool: 'f32', debug: 'f32', exposure: 'f32', time: 'f32',
});
const source = view.wgsl + noiseCode + sandCode + viewCode;
const module = compileModule(device, 'lab.view', source);
const resources: Record<string, Resource> = { V: view, sandHeight: height, sandState: state, stampMap: stamp, linearClamp: device.createSampler({ magFilter: 'linear', minFilter: 'linear' }), ...maps.bindings, stones };
const names = [...source.matchAll(/@group\(0\)\s*@binding\((\d+)\)\s*var(?:<[^>]+>)?\s+(\w+)\s*:\s*([^;]+);/g)].map((m) => ({ binding: +m[1], name: m[2], type: m[3] }));
const bindLayout = device.createBindGroupLayout({
  entries: names.map(({ binding, type }): GPUBindGroupLayoutEntry => {
    const visibility = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    if (type.startsWith('texture')) return { binding, visibility, texture: { sampleType: 'float' } };
    if (type.startsWith('sampler')) return { binding, visibility, sampler: { type: 'filtering' } };
    return { binding, visibility, buffer: { type: type.startsWith('array') ? 'read-only-storage' : 'uniform' } };
  }),
});
const bindGroup = device.createBindGroup({ layout: bindLayout, entries: names.map((n) => ({ binding: n.binding, resource: toBinding(resources[n.name]) })) });
const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindLayout] });
const HDR: GPUTextureFormat = 'rgba16float';
function pipeline(vs: string, fs: string, depth: GPUCompareFunction, write: boolean, color = true): GPURenderPipeline {
  return device.createRenderPipeline({
    label: `${vs}.${fs}`, layout: pipelineLayout,
    vertex: { module, entryPoint: vs },
    fragment: { module, entryPoint: fs, targets: color ? [{ format: HDR }] : [] },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth32float', depthCompare: depth, depthWriteEnabled: write },
  });
}
const pDepth = pipeline('vsSand', 'fsDepth', 'greater', true, false);
const pSand = pipeline('vsSand', 'fsSand', 'equal', false);
const pFlat = pipeline('vsSand', 'fsFlat', 'equal', false);
const pStone = pipeline('vsStone', 'fsStone', 'greater', true);
const pSky = pipeline('vsFull', 'fsSky', 'equal', false);

const indices = new Uint32Array(SEGMENTS * RINGS * 6);
for (let r = 0, o = 0; r < RINGS; r++) {
  for (let s = 0; s < SEGMENTS; s++) {
    const a = r * (SEGMENTS + 1) + s;
    const b = a + SEGMENTS + 1;
    indices[o++] = a; indices[o++] = a + 1; indices[o++] = b; indices[o++] = b; indices[o++] = a + 1; indices[o++] = b + 1;
  }
}
const indexBuffer = device.createBuffer({ size: indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
device.queue.writeBuffer(indexBuffer, 0, indices);

// Accumulates jittered frames: the image a good temporal filter converges to.
const accumulate = lab.fullscreen('accumulate', `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var last: texture_2d<f32>;
@group(0) @binding(2) var<uniform> A: vec4f;
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let q = vec2i(p.xy);
  return mix(textureLoad(last, q, 0), min(textureLoad(src, q, 0), vec4f(60.0)), A.x);
}`, 'rgba32float');
const tonemap = lab.fullscreen('tonemap', `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<uniform> A: vec4f;
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let s = textureLoad(src, vec2i(p.xy), 0);
  let x = s.rgb * A.y;
  var c = clamp(x * (2.51 * x + 0.03) / (x * (2.43 * x + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
  if (s.a > 1.5) { c = clamp(x, vec3f(0.0), vec3f(1.0)); }
  return vec4f(select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, 12.92 * c, c < vec3f(0.0031308)), 1.0);
}`);

// --- Frame -----------------------------------------------------------------

let latest = 0;
let depth!: GPUTexture;
let color!: GPUTexture;
let sums: GPUTexture[] = [];
function resize(width: number, height_: number): void {
  for (const t of [depth, color, ...sums]) t?.destroy();
  canvas.width = width;
  canvas.height = height_;
  const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC;
  depth = device.createTexture({ size: [width, height_], format: 'depth32float', usage });
  color = device.createTexture({ size: [width, height_], format: HDR, usage });
  sums = [0, 1].map(() => device.createTexture({ size: [width, height_], format: 'rgba32float', usage }));
}
resize(canvas.width, canvas.height);

interface Camera { eye: [number, number, number]; target: [number, number, number]; fov: number }
const VIEWS: Record<string, Camera> = {
  standing: { eye: [0.35, 2.02, 3.0], target: [-0.1, 0.28, 0.1], fov: 50 },
  swash: { eye: [0.9, 1.95, 0.9], target: [-0.5, 0.1, -1.9], fov: 50 },
  film: { eye: [1.6, 1.55, -0.2], target: [-0.6, 0.12, -1.9], fov: 45 },
  ripples: { eye: [1.2, 1.9, 2.4], target: [-0.6, 0.35, 4.4], fov: 45 },
  closeup: { eye: [0.35, 0.80, 2.35], target: [0.1, 0.36, 2.62], fov: 45 },
  closeDamp: { eye: [-0.25, 0.64, -0.55], target: [-0.45, 0.22, -0.86], fov: 45 },
  closeFilm: { eye: [0.6, 0.62, -1.75], target: [0.25, 0.12, -2.15], fov: 45 },
  macro: { eye: [0.10, 0.425, 2.66], target: [0.09, 0.365, 2.615], fov: 45 },
  trail: { eye: [-0.35, 0.50, -0.75], target: [-0.55, 0.2, -1.10], fov: 45 },
  line: { eye: [2.4, 1.75, 1.6], target: [1.9, 0.28, -0.1], fov: 45 },
  dune: { eye: [-6.0, 2.6, 4.0], target: [3.0, 0.9, 16.0], fov: 45 },
  dunes: { eye: [0, 2.4, 2.0], target: [6, 0.6, 30.0], fov: 45 },
  top: { eye: [0, 7.4, -0.21], target: [0, 0, -0.2], fov: 48 },
  high: { eye: [0, 22, -2.01], target: [0, 0, -2.0], fov: 48 },
  seabed: { eye: [0.5, -0.25, -11.5], target: [-0.6, -1.0, -14.5], fov: 55 },
  sea: { eye: [0.5, 1.4, -2.5], target: [0.0, -0.5, -7.5], fov: 50 },
};
let camera: Camera = VIEWS.standing;

const halton = (i: number, b: number): number => { let f = 1; let r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; };
const heading = (degrees: number): [number, number] => [Math.sin(degrees * Math.PI / 180), Math.cos(degrees * Math.PI / 180)];

function setView(jitter: [number, number], frame: number): void {
  const eye = new Vector3(...camera.eye);
  const target = new Vector3(...camera.target);
  const forward = target.clone().sub(eye).normalize();
  const up = Math.abs(forward.y) > 0.98 ? new Vector3(0, 0, -1) : new Vector3(0, 1, 0);
  const world = new Matrix4().lookAt(eye, target, up).setPosition(eye);
  // Reversed depth with the far plane at infinity.
  const near = Math.min(0.004, 0.2 * eye.distanceTo(target));
  const f = 1 / Math.tan((camera.fov * Math.PI) / 360);
  const aspect = canvas.width / canvas.height;
  const projection = new Matrix4().set(f / aspect, 0, jitter[0] * 2 / canvas.width, 0, 0, f, jitter[1] * 2 / canvas.height, 0, 0, 0, 0, near, 0, 0, -1, 0);
  const viewProj = projection.multiply(world.clone().invert());
  const steep = forward.y < -0.75 || Math.hypot(forward.x, forward.z) < 0.5;
  const el = (params.sunElevation * Math.PI) / 180;
  const [sx, sz] = heading(params.sunAzimuth);
  const g = params.sunGain;
  view.set({
    viewProj, invViewProj: viewProj.clone().invert(), eye, yaw: Math.atan2(forward.x, forward.z), sun: [sx * Math.cos(el), Math.sin(el), sz * Math.cos(el)], frame,
    sunLight: [g, g * 0.787, g * 0.46], sector: steep ? Math.PI * 2 : Math.min(Math.PI * 2, ((camera.fov * aspect * 1.3 * Math.PI) / 180) / Math.max(0.3, Math.hypot(forward.x, forward.z))),
    resolution: [canvas.width, canvas.height], stampCentre: STAMP.centre, stampSize: STAMP.size, wind: heading(params.windAzimuth), waves: heading(params.waveAzimuth),
    domain: DOMAIN, near0: Math.max(0.02, 0.12 * Math.min(1, eye.distanceTo(target))), far: 160, segments: SEGMENTS, rings: RINGS,
    skyGain: params.skyGain, trails: params.trails, shadows: params.shadows, shadowSteps: params.shadowSteps, enclosure: params.enclosure, pool: params.pool, debug: params.debug, exposure: params.exposure, time: params.time,
  }).flush();
}

const profiler = new Profiler(device, lab.timestamps);
function encodeScene(enc: GPUCommandEncoder): void {
  const depthView = depth.createView();
  const pre = enc.beginRenderPass({ ...profiler.pass('prepass'), colorAttachments: [], depthStencilAttachment: { view: depthView, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } });
  pre.setBindGroup(0, bindGroup);
  pre.setIndexBuffer(indexBuffer, 'uint32');
  pre.setPipeline(pDepth);
  pre.drawIndexed(indices.length);
  pre.end();
  const pass = enc.beginRenderPass({ ...profiler.pass('sand'), colorAttachments: [{ view: color.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }], depthStencilAttachment: { view: depthView, depthLoadOp: 'load', depthStoreOp: 'store' } });
  pass.setBindGroup(0, bindGroup);
  pass.setIndexBuffer(indexBuffer, 'uint32');
  pass.setPipeline(params.flat > 0.5 ? pFlat : pSand);
  pass.drawIndexed(indices.length);
  pass.end();
  const rest = enc.beginRenderPass({ ...profiler.pass('rest'), colorAttachments: [{ view: color.createView(), loadOp: 'load', storeOp: 'store' }], depthStencilAttachment: { view: depthView, depthLoadOp: 'load', depthStoreOp: 'store' } });
  rest.setBindGroup(0, bindGroup);
  if (params.stones > 0.5 && params.debug < 0.5) { rest.setPipeline(pStone); rest.draw(24 * 24 * 6, STONES); }
  rest.setPipeline(pSky);
  rest.draw(3);
  rest.end();
}

const blend = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
async function render(samples = params.samples, first = 0): Promise<void> {
  for (let i = 0; i < samples; i++) {
    const n = first + i;
    const jitter: [number, number] = samples > 1 || first > 0 ? [halton(n + 1, 2) - 0.5, halton(n + 1, 3) - 0.5] : [0, 0];
    setView(jitter, n);
    device.queue.writeBuffer(blend, 0, new Float32Array([1 / (i + 1), params.exposure, 0, 0]));
    const enc = device.createCommandEncoder();
    encodeScene(enc);
    accumulate(enc, sums[i & 1].createView(), { src: color, last: sums[1 - (i & 1)], A: blend });
    latest = i & 1;
    if (i === samples - 1) tonemap(enc, context.getCurrentTexture().createView(), { src: sums[i & 1], A: blend });
    const done = profiler.endFrame(enc);
    device.queue.submit([enc.finish()]);
    done?.();
  }
  await device.queue.onSubmittedWorkDone();
}

/** Smoothed GPU milliseconds of the passes after `frames` frames. */
async function timing(frames = 120): Promise<Record<string, number>> {
  profiler.ms.clear();
  for (let i = 0; i < frames; i++) {
    await render(1);
    await new Promise((r) => setTimeout(r, 1));
  }
  return Object.fromEntries([...profiler.ms].map(([k, v]) => [k, Number(v.toFixed(3))]));
}

const api = {
  params, views: Object.keys(VIEWS), render, timing, maps, bakeMs, device,
  resize: (w: number, h: number) => { resize(w, h); },
  /** Select a preset or set a camera, change parameters, then draw. */
  async show(preset: string | Camera, change: Record<string, number> = {}): Promise<void> {
    camera = typeof preset === 'string' ? VIEWS[preset] : preset;
    Object.assign(params, change);
    if ('gloss' in change) buildScene();
    await render();
  },
  /** A single unfiltered frame with sub-pixel offset number i, to look for flicker. */
  still: (i: number) => render(1, i + 1),
  /** Mean scene linear colour of the last image, optionally of a part of it given as fractions. */
  async mean(box: [number, number, number, number] = [0, 0, 1, 1]): Promise<number[]> {
    return (await api.boxes([box]))[0];
  },
  /** Mean scene linear colour of several parts of the last image, from a single read-back. */
  async boxes(list: [number, number, number, number][]): Promise<number[][]> {
    const { width, height: rows } = canvas;
    const stride = Math.ceil((width * 16) / 256) * 256;
    const buffer = device.createBuffer({ size: stride * rows, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: sums[latest] }, { buffer, bytesPerRow: stride }, [width, rows]);
    device.queue.submit([enc.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const data = new Float32Array(buffer.getMappedRange());
    const out = list.map(([x0, y0, x1, y1]) => {
      const sum = [0, 0, 0];
      let count = 0;
      for (let y = Math.floor(y0 * rows); y < Math.floor(y1 * rows); y++) {
        for (let x = Math.floor(x0 * width); x < Math.floor(x1 * width); x++, count++) {
          const o = y * (stride / 4) + x * 4;
          for (let c = 0; c < 3; c++) sum[c] += data[o + c];
        }
      }
      return sum.map((v) => v / Math.max(count, 1));
    });
    buffer.destroy();
    return out;
  },
  get camera() { return camera; },
  /** Height of the simulated surface at x, z. */
  async ground(x: number, z: number): Promise<number> {
    const at = (v: number): number => Math.min(GRID - 1, Math.max(0, Math.floor((v / DOMAIN + 0.5) * GRID)));
    const buffer = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: height, origin: [at(x), at(z)] }, { buffer, bytesPerRow: 256 }, [1, 1]);
    device.queue.submit([enc.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const y = new Float32Array(buffer.getMappedRange())[0];
    buffer.destroy();
    return y;
  },
};
await render();
console.log(`[log] sand maps ${(maps.bytes / 1048576).toFixed(1)} MB, baked in ${bakeMs.toFixed(0)} ms`);
lab.ready(api);
