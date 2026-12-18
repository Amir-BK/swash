/**
 * A complete frame graph on one GPUDevice: raw compute, depth-only shadow cascades, an MRT scene pass, water that
 * refracts it, a temporal resolve and bloom. Every recipe of docs/notes/three-cookbook.md appears here in context.
 *
 *   node tools/shot.mjs --url lab/three/ --out shots/three/lab.png
 *   ?aa=none|taa|traa|taau   resolver            ?scale=0.667   scene resolution, for taa and taau
 *   ?still                   do not animate      ?stats         GPU times on the page
 */
import './one-three.ts';
import { Scene, Vector3, WebGPURenderer } from 'three/webgpu';
import { createLab } from '../harness.ts';
import { Profiler } from '../../src/gpu/profiler.ts';
import { wrapTexture } from '../../src/gpu/textures.ts';
import { Bodies, LAYER } from './bodies.ts';
import { library, named, NamedPair, namedShadow, rawTexture, rememberTransforms } from './bridge.ts';
import { createEvaluation } from './evaluate.ts';
import { GpuSpan } from './probes/kit.ts';
import { FrameData, jitterOf, type Resolution } from './frame.ts';
import { Post } from './post.ts';
import { Shadows } from './shadows.ts';
import { DOMAIN, Sim } from './sim.ts';
import { createSky } from './sky.ts';
import { Taa, Unresolved, type Resolver } from './taa.ts';
import { sceneTarget, snapshotTarget } from './targets.ts';
import { ThreeTemporal } from './temporal.ts';
import { PatchGrid, Terrain } from './terrain.ts';
import { PassTimes } from './timing.ts';
import { createWater, Snapshot } from './water.ts';
import shading from './shading.wgsl?raw';

const query = new URLSearchParams(location.search);
const lab = await createLab();
const { device, canvas } = lab;

// ---- three.js on our device. Nothing may be rendered before init() has finished.
const renderer = new WebGPURenderer({ device, canvas, reversedDepthBuffer: true, antialias: false, alpha: false, trackTimestamp: lab.timestamps } as never);
await renderer.init();
renderer.setPixelRatio(1); // sizes below are device pixels

// ---- simulation in raw WebGPU; its textures become WGSL globals with fixed names
const sim = new Sim(device);
const waves = new NamedPair('waves', sim.waves, 'repeat');
const ripples = new NamedPair('ripples', sim.ripples);
const sandHeight = named('sandHeight', wrapTexture(sim.sand));

// ---- what lit materials share: frame data `F`, shading library, shadow map `sunShadow` with its sampler
const frame = new FrameData(device, renderer);
const shadows = new Shadows(renderer);
const lit = [...frame.uses, library(shading), ...namedShadow('sunShadow', shadows.texture)];

// ---- scene content
const grid = new PatchGrid(12);
const terrain = new Terrain(grid, frame, sandHeight, lit);
terrain.caster.layers.set(LAYER.shadow);
const bodies = new Bodies(frame, lit, DOMAIN, 1024);
const scene = new Scene();
scene.add(terrain.mesh, terrain.caster, bodies.group, createSky(lit));
scene.updateMatrixWorld(true);
scene.matrixWorldAutoUpdate = false; // bodies.animate() updates the matrices once, not once per pass

const view = sceneTarget();
const snapshot = new Snapshot(frame, view, snapshotTarget());
const sea = new Scene();
sea.add(createWater(grid, frame, lit, {
  waves: waves.now, wavesBefore: waves.before, ripples: ripples.now, ripplesBefore: ripples.before,
  snapshot: [named('snapshotColour', snapshot.target.textures[0]), named('snapshotDistance', snapshot.target.textures[1])],
}));

// ---- temporal resolve and post
const mode = query.get('aa') ?? 'taa';
const resolver: Resolver = mode === 'none' ? new Unresolved(view) : mode === 'taa' ? new Taa(frame, view) : new ThreeTemporal(mode as 'traa' | 'taau', frame, view);
const post = new Post(renderer, resolver.output);
const profiler = new Profiler(device, lab.timestamps);
const times = new PassTimes(renderer);

const size: Resolution = { width: 0, height: 0, outWidth: 0, outHeight: 0 };
/** Scene resolution relative to the canvas. */
let scale = Number(query.get('scale') ?? 1);
function resize(): void {
  const outWidth = Math.round(innerWidth * devicePixelRatio), outHeight = Math.round(innerHeight * devicePixelRatio);
  const width = Math.round(outWidth * scale), height = Math.round(outHeight * scale);
  if (outWidth === size.outWidth && outHeight === size.outHeight && width === size.width) return;
  Object.assign(size, { width, height, outWidth, outHeight });
  renderer.setSize(outWidth, outHeight, false); // also what BloomNode and TAAUNode take as their output size
  view.setSize(width, height);
  snapshot.target.setSize(width, height);
  resolver.setSize(outWidth, outHeight);
}

/** Everything up to the jittered scene target. */
function renderScene(dt: number, jitter: [number, number]): void {
  resize();
  frame.time += dt;
  frame.begin(dt, size, jitter);
  grid.select(frame.camera);
  bodies.animate(frame.time);
  shadows.update(frame);

  // Raw compute in its own submit. It reads last frame's `edges`, three.js reads its textures right after.
  if (dt > 0) sim.step(frame.time, dt, rawTexture(renderer, bodies.edges.texture), profiler);
  waves.follow(dt > 0);
  ripples.follow(dt > 0);

  bodies.renderEdges(renderer, scene);
  times.label('edges');
  shadows.render(renderer, scene);
  times.label('shadows');

  renderer.setRenderTarget(view);
  renderer.render(scene, frame.camera);
  times.label('opaque');
  snapshot.render(renderer);
  times.label('snapshot');
  renderer.setRenderTarget(view); // the same target again: depth and motion of the opaque scene are still there
  renderer.autoClear = false;
  renderer.render(sea, frame.camera);
  renderer.autoClear = true;
  times.label('water');
}

function render(dt: number): void {
  renderScene(dt, jitterOf(frame.index, resolver.phases));
  resolver.render(renderer);
  times.label('resolve');
  post.render(renderer);
  times.label('bloom + final');
  times.collect();
  rememberTransforms(bodies.group);
  frame.end();
}

renderer.setClearColor(0x000000, 1);
renderer.initRenderTarget(bodies.edges); // its GPUTexture must exist before the first sim.step
frame.camera.position.set(-1.2, 1.55, 5.4);
frame.camera.lookAt(0.2, 0.0, -1.6);

let running = false;
let last = performance.now();
requestAnimationFrame(function tick(now) {
  requestAnimationFrame(tick);
  if (running) render(Math.min((now - last) / 1000, 0.05));
  last = now;
});

/** Renders n frames of fixed length, one per animation frame: the FRAME nodes of three.js (bloom) count those. */
async function step(n: number, dt = 1 / 60, each?: (i: number) => void): Promise<void> {
  running = false;
  for (let i = 0; i < n; i++) { await new Promise(requestAnimationFrame); each?.(i); render(dt); }
  await device.queue.onSubmittedWorkDone();
}

const stats = (): Record<string, number> => Object.fromEntries([...profiler.ms, ...times.ms].map(([k, v]) => [k, Math.round(v * 1000) / 1000]));
if (query.has('stats')) {
  const box = document.createElement('pre');
  box.style.cssText = 'position:fixed;left:16px;top:8px;color:#fff;font:13px/1.5 ui-monospace,monospace;text-shadow:0 1px 2px #000';
  document.body.append(box);
  setInterval(() => { box.textContent = `${mode} ${size.width} x ${size.height}\n${Object.entries(stats()).map(([k, v]) => `${k.padEnd(14)}${v.toFixed(3)} ms`).join('\n')}`; }, 250);
}

await step(40);
running = !query.has('still');
lab.ready({
  renderer, frame, scene, sea, sim, view, snapshot, shadows, bodies, grid, resolver, size, step, stats,
  run: (on: boolean) => { running = on; },
  look: (p: [number, number, number], at: [number, number, number]) => { frame.camera.position.set(...p); frame.camera.lookAt(new Vector3(...at)); },
  /** GPU milliseconds of one call, including the 0.03 ms that every submit costs. */
  cost: async (body: () => void) => (await new GpuSpan(device).compare({ body }, 40)).body,
  evaluate: createEvaluation({ renderer, frame, view, resolver, size, step, renderScene, setScale: (s) => { const old = scale; scale = s; return old; } }),
});
