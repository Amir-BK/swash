/**
 * Underwater bench on the real simulation.
 *
 *   ?view=diver|up|split|surfacing &sun=elevation,azimuth &tint= &clarity= &wind= &swell= &size of the window
 *
 * window.lab: preset(name), set({ x, y, z, yaw, pitch }), run(seconds), timing(frames), start(sequence) then play(seconds),
 * box(u, v, n) for the colour after the water, reach(u, v) for the distance to the sand
 * Angles in degrees; yaw 0 looks out to sea (-Z), 90 to the right (+X).
 */
import { Matrix4, PerspectiveCamera, Vector3, WebGPUCoordinateSystem } from 'three/webgpu';
import { createLab } from '../harness.ts';
import { QUALITY } from '../../src/app/quality.ts';
import { waterOptics, type WaterTint } from '../../src/render/underwater/optics.ts';
import { Underwater } from '../../src/render/underwater/Underwater.ts';
import { World } from '../../src/sim/World.ts';
import { LabPost } from './post.ts';
import { PRESETS, SEQUENCES, type Pose } from './presets.ts';
import { LabScene, type RockPlace, type SceneLight } from './scene.ts';
import { SampleProfiler } from './timing.ts';

const lab = await createLab();
const { device, canvas, context } = lab;
const q = new URLSearchParams(location.search);
const num = (key: string, or: number): number => (q.has(key) ? Number(q.get(key)) : or);

const world = new World(device, { ...QUALITY.high });
world.swell.set({ height: num('swell', 0.34) });
world.waves.setWind({ speed: num('wind', 4.5) });

/** Approximate bed level without a readback, good enough to set rocks down. */
const bedAt = await sampleBed();
const ROCKS: RockPlace[] = [
  { x: -2.6, z: -22.4, size: 0.72, seed: 3, turn: 0.4, sink: 0.22 }, { x: -1.5, z: -23.4, size: 0.42, seed: 5, turn: 1.9, sink: 0.18 },
  { x: 2.9, z: -21.2, size: 0.34, seed: 8, turn: 2.7, sink: 0.2 }, { x: 3.4, z: -24.6, size: 0.95, seed: 11, turn: 5.1, sink: 0.3 },
  { x: -5.4, z: -20.2, size: 1.05, seed: 17, turn: 3.3, sink: 0.3 }, { x: 0.9, z: -21.9, size: 0.16, seed: 21, turn: 0.9, sink: 0.15 },
  { x: 1.25, z: -22.2, size: 0.10, seed: 23, turn: 4.4, sink: 0.12 }, { x: -0.7, z: -22.6, size: 0.12, seed: 27, turn: 2.2, sink: 0.2 },
];
const scene = new LabScene(device, world, ROCKS, bedAt);
const profiler = new SampleProfiler(device);
const post = new LabPost(device, lab.format);
post.ev = num('ev', 0.5);
const under = new Underwater(device, {
  surface: world.water.surface, flow: world.water.flow, foam: world.water.foam, sandHeight: world.sand.height, caustics: scene.caustics,
}, {
  level: {
    code: `@group(0) @binding(24) var oceanMove: texture_2d_array<f32>;
@group(0) @binding(25) var oceanSmp: sampler;
${world.waves.wgsl}
fn under_level(xz: vec2f, water: vec2f) -> f32 {
  let keep = ocean_attenuation(water.y, 0.0, 1.0);
  let k = smoothstep(0.35, 1.0, water.y);
  var p = xz;
  for (var i = 0; i < 2; i++) { p = xz - ocean_displace(oceanMove, oceanSmp, p, 0.004, keep).xz * k; }
  return water.x + ocean_displace(oceanMove, oceanSmp, p, 0.004, keep).y;
}`,
    bindings: { oceanMove: world.waves.displacement.createView({ dimension: '2d-array' }) as never, oceanSmp: world.waves.sampler },
  },
});
under.optics = waterOptics((q.get('tint') ?? 'lagoon') as WaterTint, num('clarity', 0.7));

const camera = new PerspectiveCamera(num('fov', 60), canvas.width / canvas.height, 0.05, 20000);
camera.coordinateSystem = WebGPUCoordinateSystem;
(camera as unknown as { _reversedDepth: boolean })._reversedDepth = true;

const light: SceneLight = { sun: new Vector3(), sunLight: new Vector3(), skyLight: [0, 0, 0], skyGain: 1 };
function setSun(elevation: number, azimuth: number): void {
  const e = (elevation * Math.PI) / 180;
  const a = (azimuth * Math.PI) / 180;
  light.sun.set(Math.cos(e) * Math.cos(a), Math.sin(e), Math.cos(e) * Math.sin(a));
  const up = Math.max(0.02, Math.sin(e));
  const m = 1 / (up + 0.15 * (elevation + 3.885) ** -1.253);
  light.sunLight.set(12 * Math.exp(-0.17 * m), 12 * Math.exp(-0.235 * m), 12 * Math.exp(-0.36 * m));
  const sky = 0.35 + up;
  light.skyGain = sky;
  light.skyLight = [1.15 * sky, 1.5 * sky, 2.1 * sky];
}
const [sunE, sunA] = (q.get('sun') ?? '32,235').split(',').map(Number);
setSun(sunE, sunA);

const halton = (i: number, b: number): number => { let f = 1, r = 0; for (; i > 0; i = Math.floor(i / b)) { f /= b; r += f * (i % b); } return r; };
const pose: Pose = { ...PRESETS.diver };
const prev = new Matrix4();
let index = 0;
let measuring = false;
/** Output of the water pass in the last frame: linear, before the temporal resolve. */
let shown: GPUTexture | null = null;

function applyPose(): void {
  camera.position.set(pose.x, pose.y, pose.z);
  const yaw = (pose.yaw * Math.PI) / 180;
  const pitch = (pose.pitch * Math.PI) / 180;
  camera.lookAt(pose.x + Math.sin(yaw) * Math.cos(pitch), pose.y + Math.sin(pitch), pose.z - Math.cos(yaw) * Math.cos(pitch));
  if (pose.roll) camera.rotateZ((pose.roll * Math.PI) / 180);
  camera.fov = pose.fov ?? num('fov', 60);
  camera.updateMatrixWorld();
}

function frame(dt: number): void {
  const w = canvas.width;
  const h = canvas.height;
  scene.resize(w, h);
  post.resize(w, h);
  applyPose();
  camera.aspect = w / h;
  camera.clearViewOffset();
  camera.updateProjectionMatrix();
  const viewProj = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const phase = (index % 16) + 1;
  const jitter: [number, number] = [halton(phase, 2) - 0.5, halton(phase, 3) - 0.5];
  camera.setViewOffset(w, h, jitter[0], jitter[1], w, h);
  camera.updateProjectionMatrix();
  const jittered = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  if (index === 0) prev.copy(viewProj);

  const sim = device.createCommandEncoder({ label: 'lab.sim' });
  if (dt > 0) world.step(sim, dt);
  device.queue.submit([sim.finish()]);

  const p = measuring ? profiler : undefined;
  const enc = device.createCommandEncoder({ label: 'lab.frame' });
  scene.causticGain = under.causticGain;
  scene.render(enc, camera, jitter, viewProj, jittered, light, under.optics, under.bed, index, p);
  under.begin(enc, {
    camera, jitter, width: w, height: h, outWidth: w, outHeight: h, sun: light.sun, sunLight: light.sunLight, skyLight: light.skyLight,
    seaLevel: world.water.seaLevel, time: world.time, dt,
  }, p);
  const depths = { depthScene: scene.depth, depthWater: scene.wetDepth };
  const color = under.encodeMedium(enc, { color: scene.wet, ...depths }, p);
  shown = color;
  post.encode(enc, context.getCurrentTexture().createView(), { color, ...depths }, { viewProj, prevViewProj: prev, invViewProjJittered: jittered.clone().invert(), jitter }, Math.max(dt, 1e-4), world.time,
    (e, image) => under.encodeOverlay(e, image, depths, p), p);
  const done = p?.endFrame(enc);
  device.queue.submit([enc.finish()]);
  done?.();
  under.submitted();
  prev.copy(viewProj);
  index++;
}

const nextFrame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));
async function run(seconds: number, dt = 1 / 60, each?: (t: number) => void): Promise<void> {
  const n = Math.max(1, Math.round(seconds / dt));
  for (let i = 0; i < n; i++) {
    each?.(i * dt);
    frame(dt);
    await nextFrame();
  }
  await device.queue.onSubmittedWorkDone();
}

async function sampleBed(): Promise<(x: number, z: number) => number> {
  const n = world.sand.size;
  const buf = device.createBuffer({ size: n * n * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: world.sand.height.read }, { buffer: buf, bytesPerRow: n * 4 }, [n, n]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const data = new Float32Array(buf.getMappedRange().slice(0));
  buf.destroy();
  return (x, z) => data[Math.floor((z / 72 + 0.5) * n) * n + Math.floor((x / 72 + 0.5) * n)];
}

async function preset(name: string): Promise<void> {
  Object.assign(pose, { roll: 0, fov: undefined }, PRESETS[name]);
  post.cut();
  under.cut();
  await run(0.6);
}

let sequence = '';
let played = 0;
/** Takes the first position of a camera move and lets everything settle there. */
async function start(name: string): Promise<void> {
  sequence = name;
  played = 0;
  under.cut();
  Object.assign(pose, { roll: 0, fov: undefined }, SEQUENCES[name](0, under.state.level));
  post.cut();
  await run(0.8, 1 / 60, () => Object.assign(pose, SEQUENCES[name](0, under.state.level)));
}
/** Continues the camera move in real steps of 1/60 s. */
async function play(seconds: number): Promise<void> {
  await run(seconds, 1 / 60, () => { played += 1 / 60; Object.assign(pose, SEQUENCES[sequence](played, under.state.level)); });
}

/** Starts or ends a measurement; the end returns minimum and median per pass in milliseconds. */
async function record(on: boolean): Promise<unknown> {
  measuring = on;
  if (on) { profiler.clear(); return undefined; }
  await device.queue.onSubmittedWorkDone();
  await new Promise((r) => setTimeout(r, 200));
  return profiler.report();
}
const half = (x: number): number => { const e = (x >> 10) & 31; const m = x & 1023; const s = x & 0x8000 ? -1 : 1; return e === 0 ? s * m * 2 ** -24 : s * (1 + m / 1024) * 2 ** (e - 15); };
/** Median (or mean) colour of n x n pixels around (u, v) of the water pass output, linear. */
async function box(u: number, v: number, n = 9, mean = false): Promise<number[]> {
  const t = shown!;
  const x = Math.min(Math.max(Math.round(u * t.width - n / 2), 0), t.width - n);
  const y = Math.min(Math.max(Math.round(v * t.height - n / 2), 0), t.height - n);
  const row = Math.ceil((n * 8) / 256) * 256;
  const buf = device.createBuffer({ size: row * n, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: t, origin: [x, y] }, { buffer: buf, bytesPerRow: row }, [n, n]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const h = new Uint16Array(buf.getMappedRange().slice(0));
  buf.destroy();
  const c: number[][] = [[], [], []];
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) c[k].push(half(h[(j * row) / 2 + i * 4 + k]));
  return c.map((a) => +(mean ? a.reduce((p, q) => p + q, 0) / a.length : a.sort((p, q) => p - q)[a.length >> 1]).toPrecision(4));
}
/** Distance from the eye to the sand along the ray through (u, v), from the height map read at start. */
function reach(u: number, v: number): number {
  const e = camera.matrixWorld.elements;
  const tan = Math.tan((camera.fov * Math.PI) / 360);
  const a = (2 * u - 1) * tan * camera.aspect;
  const b = (1 - 2 * v) * tan;
  const d = [0, 1, 2].map((i) => e[i] * a + e[4 + i] * b - e[8 + i]);
  const l = Math.hypot(d[0], d[1], d[2]);
  const o = camera.position;
  for (let t = 0.02; t < 80; t += 0.01) {
    if (o.y + (d[1] / l) * t < bedAt(o.x + (d[0] / l) * t, o.z + (d[2] / l) * t)) return t;
  }
  return Infinity;
}

async function timing(frames = 240): Promise<unknown> {
  await run(0.2);
  await record(true);
  await run(frames / 60);
  return record(false);
}

world.advance(num('warm', 9));
await device.queue.onSubmittedWorkDone();
scene.debug = num('debug', 0);
Object.assign(pose, PRESETS[q.get('view') ?? 'diver']);
await run(0.6);
lab.ready({
  world, under, scene, post, camera, pose, light, run, frame, preset, timing, record, start, play, setSun, bedAt, box, reach,
  set: (p: Partial<Pose>) => { Object.assign(pose, p); },
  optics: (tint: WaterTint, clarity: number) => { under.optics = waterOptics(tint, clarity); },
  state: () => ({ ...under.state, wet: under.wet }),
});
