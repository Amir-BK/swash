/**
 * Living sand in isolation: real swell and water, round stones of several sizes,
 * a low sun and a ray marched picture.
 *
 * Query: size (sand cells), n (water cells), stones=0, sun (degrees), live=1
 * window.lab: see the object at the end.
 */
import { IcosahedronGeometry, Matrix4, Quaternion, Vector3, Euler } from 'three/webgpu';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { createLab } from '../harness.ts';
import { Profiler } from '../../src/gpu/profiler.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { downloadFloats } from '../../src/gpu/download.ts';
import { LongWaves } from '../../src/ocean/longwaves.ts';
import { BodyPool, type Body } from '../../src/render/BodyPool.ts';
import noiseCode from '../../src/shaders/noise.wgsl?raw';
import sampleCode from '../../src/sim/sand/sample.wgsl?raw';
import { Sand } from '../../src/sim/sand/SandNext.ts';
import { SolidMap } from '../../src/sim/SolidMap.ts';
import { Water } from '../../src/sim/Water.ts';
import viewCode from './view.wgsl?raw';
import { sandChecks } from './checks.ts';

const lab = await createLab();
const { device } = lab;
const q = new URLSearchParams(location.search);
const N = Number(q.get('n') ?? 1536);
const swell = new LongWaves(device);
const pool = new BodyPool(device, 128);
const solids = new SolidMap(device, N, pool);
const sand = new Sand(device, Number(q.get('size') ?? 2048));
const water = new Water(device, N, swell, () => sand.height.read, solids.texture, sand.seepage);
water.swellGain = Number(q.get('swell') ?? 1);
const profiler = new Profiler(device, lab.timestamps);

// ---------------------------------------------------------------------------
// Stones: ellipsoids, so that picture, solid map and physics agree exactly

const sphere = mergeVertices(new IcosahedronGeometry(1, 12).deleteAttribute('normal').deleteAttribute('uv'));
const shape = pool.addShape([sphere], sphere);
interface Stone { body: Body; at: Vector3; turn: Quaternion; axes: Vector3 }
const stones: Stone[] = [];
const heights = await downloadFloats(device, sand.height.read);
const groundAt = (x: number, z: number, map = heights): number => {
  const n = sand.size;
  const u = Math.min(n - 1.001, Math.max(0, (x / 72 + 0.5) * n - 0.5));
  const v = Math.min(n - 1.001, Math.max(0, (z / 72 + 0.5) * n - 0.5));
  const i = Math.floor(u), j = Math.floor(v), f = u - i, g = v - j;
  return (map[j * n + i] * (1 - f) + map[j * n + i + 1] * f) * (1 - g) + (map[(j + 1) * n + i] * (1 - f) + map[(j + 1) * n + i + 1] * f) * g;
};
/** Puts a stone on the beach; `sink` is the buried share of its height. */
function addStone(x: number, z: number, size: number, sink = 0.3, yaw = 0, fixed = false, flat = 0.72): number {
  const axes = new Vector3(0.5 * size, 0.5 * size * flat, 0.42 * size);
  const at = new Vector3(x, groundAt(x, z) + axes.y * (1 - 2 * sink), z);
  const turn = new Quaternion().setFromEuler(new Euler(0.1 * Math.sin(x * 9), yaw, 0.1 * Math.cos(z * 7)));
  const body = pool.addBody(shape, new Matrix4().compose(at, turn, axes), { fixed });
  stones.push({ body, at, turn, axes });
  return stones.length - 1;
}
function placeStone(i: number, at: [number, number, number], turn?: Quaternion): void {
  const s = stones[i];
  s.at.set(...at);
  if (turn) s.turn.copy(turn);
  s.body.matrix.compose(s.at, s.turn, s.axes);
}
if (q.get('stones') !== '0') {
  const list: [number, number, number, number, number][] = [
    [1.5, -2.6, 2.4, 0.36, 0.6], [-2.6, -6.0, 1.45, 0.3, 2.1], [4.4, -5.6, 0.85, 0.3, 5.5], [-1.0, -3.6, 0.55, 0.28, 3.7],
    [-2.3, -2.2, 0.34, 0.25, 1.0], [-3.4, -2.6, 0.22, 0.25, 2.0], [-4.2, -2.0, 0.28, 0.22, 0.3], [-1.6, -2.0, 0.14, 0.25, 0.8],
    [-2.9, -1.7, 0.12, 0.25, 1.9], [-3.7, -1.5, 0.17, 0.25, 2.9], [-5.2, -2.4, 0.42, 0.28, 4.0], [3.6, -2.0, 0.30, 0.25, 0.4],
  ];
  for (const [x, z, size, sink, yaw] of list) addStone(x, z, size, sink, yaw, size > 0.8);
}
/** Pebbles are no bodies, only a list for the sand and the picture. */
const pebbles: { x: number; y: number; z: number; r: number }[] = [];
const pebbleBuffer = device.createBuffer({ label: 'lab.pebbles', size: 256 * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
function layPebbles(map = heights): void {
  const data = new Float32Array(256 * 4);
  pebbles.forEach((p, i) => { p.y = groundAt(p.x, p.z, map) + 0.25 * p.r; data.set([p.x, p.y, p.z, p.r], i * 4); });
  device.queue.writeBuffer(pebbleBuffer, 0, data);
  sand.setPebbles(pebbleBuffer, pebbles.length);
}
if (q.get('pebbles') !== '0') {
  let seed = 7;
  const random = (): number => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let i = 0; i < 64; i++) pebbles.push({ x: -5.5 + 5.6 * random(), y: 0, z: -3.0 + 2.0 * random(), r: 0.006 + 0.018 * random() ** 2 });
  layPebbles();
}
const stoneBuffer = device.createBuffer({ label: 'lab.stones', size: 256 * 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });

// ---------------------------------------------------------------------------
// Picture

const V = new UniformStruct(device, 'View', {
  eye: 'vec3f', tanHalf: 'f32', forward: 'vec3f', mode: 'f32', right: 'vec3f', driftMix: 'f32', up: 'vec3f', stones: 'f32', sun: 'vec3f', range: 'f32', window: 'vec4f', size: 'vec2f',
});
const draw = lab.fullscreen('sandsim', `${V.wgsl}${noiseCode}${sampleCode}${viewCode}`);
const samp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat' });
const camera = { eye: [-4, 1.7, 1.5] as number[], target: [3, -0.2, -5] as number[], fov: 55, mode: 0, range: 0.06 };
const sun = { elevation: Number(q.get('sun') ?? 14), azimuth: Number(q.get('az') ?? 205) };
const PRESETS: Record<string, Partial<typeof camera>> = {
  walk: { eye: [-4, 1.7, 1.5], target: [3, -0.2, -5], fov: 55 },
  wide: { eye: [-3.5, 2.6, 2.6], target: [-2.2, -0.3, -4.0], fov: 60 },
  stones: { eye: [-3.0, 0.95, 0.1], target: [-2.6, 0.0, -2.6], fov: 48 },
  close: { eye: [-2.55, 0.62, -1.0], target: [-2.3, 0.03, -2.15], fov: 42 },
  top: { eye: [0, 26, -2.0], target: [0, 0, -2.01], fov: 55 },
  plan: { eye: [-2.6, 5.2, -2.6], target: [-2.6, 0, -2.61], fov: 50 },
};

function render(): void {
  const eye = new Vector3(...camera.eye as [number, number, number]);
  const forward = new Vector3(...camera.target as [number, number, number]).sub(eye).normalize();
  const right = new Vector3().crossVectors(forward, new Vector3(0, 1, 0)).normalize();
  const up = new Vector3().crossVectors(right, forward);
  const e = (sun.elevation * Math.PI) / 180, a = (sun.azimuth * Math.PI) / 180;
  const inverse = new Float32Array(256 * 16);
  const m = new Matrix4();
  const shown = [...stones.filter((s) => s.body.visible).map((s) => s.body.matrix), ...pebbles.map((p) => new Matrix4().makeScale(p.r, p.r * 0.75, p.r * 0.9).setPosition(p.x, p.y, p.z))];
  shown.forEach((s, i) => inverse.set(m.copy(s).invert().elements, i * 16));
  device.queue.writeBuffer(stoneBuffer, 0, inverse);
  const { detail } = sand;
  V.set({
    eye, forward, right, up, tanHalf: Math.tan((camera.fov * Math.PI) / 360), mode: camera.mode, driftMix: water.driftMix, stones: shown.length, range: camera.range,
    sun: [Math.cos(e) * Math.cos(a), Math.sin(e), Math.cos(e) * Math.sin(a)], window: detail.window, size: [lab.canvas.width, lab.canvas.height],
  }).flush();
  const enc = device.createCommandEncoder();
  draw(enc, lab.context.getCurrentTexture().createView(), {
    U: V, heightTex: sand.height.read, stateTex: sand.state.read, detailTex: detail.texture, groundTex: sand.ground.read, originTex: sand.origin,
    surfTex: water.surface, slopeTex: water.slope, foamTex: water.foam.read, flowTex: water.flow, driftTex: water.drift.read, samp, stones: stoneBuffer,
  });
  device.queue.submit([enc.finish()]);
}

// ---------------------------------------------------------------------------
// Time

/** Called before every step, for tools and moving stones. */
let onStep: ((dt: number, time: number) => void) | null = null;
function step(dt: number): void {
  onStep?.(dt, water.time);
  const enc = device.createCommandEncoder();
  pool.flush();
  solids.encode(enc);
  water.step(enc, dt, profiler);
  sand.step(enc, dt, { water: water.textures, solids: solids.texture, bodies: pool }, profiler);
  const done = profiler.endFrame(enc);
  device.queue.submit([enc.finish()]);
  done?.();
}
async function advance(seconds: number, dt = 1 / 60, drawEvery = 0): Promise<void> {
  const n = Math.round(seconds / dt);
  for (let i = 0; i < n; i++) {
    step(dt);
    if (drawEvery && i % drawEvery === 0) render();
    if (i % 16 === 15) await device.queue.onSubmittedWorkDone();
  }
  await device.queue.onSubmittedWorkDone();
  render();
  await new Promise((r) => requestAnimationFrame(() => r(0)));
}
async function view(name: string | Partial<typeof camera>, mode = 0, range?: number): Promise<void> {
  Object.assign(camera, typeof name === 'string' ? PRESETS[name] : name, { mode });
  if (range) camera.range = range;
  render();
  await device.queue.onSubmittedWorkDone();
  await new Promise((r) => requestAnimationFrame(() => r(0)));
}
/** GPU times in ms over `frames` steps at 60 Hz: minimum and median per label. */
async function timing(frames = 240): Promise<Record<string, { min: number; median: number }>> {
  const seen = new Map<string, number[]>();
  for (let i = 0; i < frames; i++) {
    const p = new Profiler(device, lab.timestamps);
    const enc = device.createCommandEncoder();
    onStep?.(1 / 60, water.time);
    pool.flush();
    solids.encode(enc);
    water.step(enc, 1 / 60, p);
    sand.step(enc, 1 / 60, { water: water.textures, solids: solids.texture, bodies: pool }, p);
    const done = p.endFrame(enc);
    device.queue.submit([enc.finish()]);
    done?.();
    await device.queue.onSubmittedWorkDone();
    await new Promise((r) => setTimeout(r, 0));
    for (const [k, v] of p.ms) { if (!seen.has(k)) seen.set(k, []); seen.get(k)!.push(v); }
  }
  return Object.fromEntries([...seen].map(([k, v]) => { v.sort((a, b) => a - b); return [k, { min: +v[0].toFixed(3), median: +v[v.length >> 1].toFixed(3) }]; }));
}

sand.settle();
await advance(0.1);
const setStep = (fn: typeof onStep): void => { onStep = fn; };
lab.ready({
  advance, view, render, timing, sand, water, pool, stones, addStone, placeStone, sun, camera, groundAt, step, device, pebbles, layPebbles,
  onStep: setStep,
  checks: sandChecks({ device, pool, sand, water, advance, onStep: setStep, addStone, placeStone, stones }),
  read: (tex: GPUTexture, channels = 1) => downloadFloats(device, tex, channels),
  ms: () => Object.fromEntries([...profiler.ms].map(([k, v]) => [k, +v.toFixed(3)])),
});
if (q.get('live')) {
  const tick = (): void => { step(1 / 60); render(); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}
