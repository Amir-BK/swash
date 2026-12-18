/**
 * Spray bench. The real simulation with a few stones in the surf zone, plain shading for sand
 * and water, the real temporal filter, and the spray module on top.
 *
 * URL: ?sun=12&az=231&sky=1&swell=0.42&period=6.5&wind=4.5&water=1536&taa=app|patched|off&run=1
 */
import { createLab } from '../harness.ts';
import type { SprayBurst, Vec3 } from '../../src/app/contracts.ts';
import { QUALITY } from '../../src/app/quality.ts';
import { Kernel } from '../../src/gpu/kernel.ts';
import { Profiler } from '../../src/gpu/profiler.ts';
import type { Body } from '../../src/render/BodyPool.ts';
import { Post } from '../../src/render/post/Post.ts';
import postCode from '../../src/render/post/post.wgsl?raw';
import { dripBurst, stoneSplash, type TimedImpulse } from '../../src/render/spray/splash.ts';
import { Spray } from '../../src/render/spray/Spray.ts';
import { World } from '../../src/sim/World.ts';
import { LabScene } from './scene.ts';
import { addShapes, placement } from './stones.ts';

const lab = await createLab();
const { device } = lab;
const q = new URLSearchParams(location.search);
const num = (key: string, fallback: number): number => Number(q.get(key) ?? fallback);
const world = new World(device, { ...QUALITY.high, water: num('water', 1536), sand: 2048 });
const scene = new LabScene(device, world);
const spray = new Spray(device);
const post = new Post(device, lab.format);
const profiler = new Profiler(device, lab.timestamps);
const shapes = addShapes(world.pool);

/** The temporal filter with the change that the module asks for, see `patches` in the hand-over. */
const taa = q.get('taa') ?? 'patched';
function usePost(mode: string): void {
  const inner = post as unknown as { kernels: { resolve: Kernel }; params: { wgsl: string } };
  let code = postCode;
  if (mode === 'patched') code = code.replace('result = mix(h, current, alpha);', 'let fresh = clamp((textureLoad(motion, clamp(centre, vec2i(0), m), 0).a - 1.0) / 7.0, 0.0, 1.0);\n    result = mix(h, current, max(alpha, fresh));');
  if (mode === 'off') code = code.replace('result = mix(h, current, alpha);', 'result = current;');
  inner.kernels.resolve = new Kernel(device, { label: 'post.resolve', code: inner.params.wgsl + code, entry: 'resolve' });
}
usePost(taa);

/** Values of one texture on the CPU, for placing things. */
async function read(texture: GPUTexture, floats: number): Promise<(x: number, z: number) => number[]> {
  const n = texture.width;
  const row = n * 4 * floats;
  const buf = device.createBuffer({ size: row * n, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture }, { buffer: buf, bytesPerRow: row }, [n, n]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const data = new Float32Array(buf.getMappedRange().slice(0));
  buf.destroy();
  const at = (v: number): number => Math.min(n - 1, Math.max(0, Math.floor((v / 72 + 0.5) * n)));
  return (x, z) => { const o = (at(z) * n + at(x)) * floats; return [...data.subarray(o, o + floats)]; };
}
const ground = await read(world.sand.height.read, 1);
let water = await read(world.water.surface, 2);

const stones: [number, number, number][] = [[-3, -5.2, 0.9], [2.4, -4.4, 0.35], [5.5, -3.6, 0.5], [-7.5, -6.8, 1.4], [0.4, -2.6, 0.12], [8.5, -5.2, 0.22], [12.5, -7.5, 1.1], [14.5, -6.4, 0.6]];
if (q.get('stones') !== '0') {
  stones.forEach(([x, z, r], i) => {
    const body = world.pool.addBody(shapes[i % shapes.length], placement(x, ground(x, z)[0] + r * 0.35, z, r, i * 1.3), { fixed: true });
    scene.wetness[body.slot * 4] = 0.15;
  });
}
world.swell.set({ height: num('swell', 0.42), period: num('period', 6.5), direction: Math.PI / 2 });
const wind: [number, number] = [num('wind', 4.5) * Math.cos(1.05), num('wind', 4.5) * Math.sin(1.05)];

// --------------------------------------------------------------------------- a stone on a simple trajectory
interface Flying { body: Body; p: Vec3; v: Vec3; r: number; yaw: number; level: number; floor: number; wet: boolean; since: number; hand?: boolean }
let flying: Flying[] = [];
let due: TimedImpulse[] = [];
function throwStone(o: { x: number; z: number; r: number; v: Vec3; level?: number; depth?: number; above?: number }): void {
  const [level, depth] = water(o.x, o.z);
  const wetLevel = o.level ?? level;
  const t = (o.above ?? 0.0) / Math.max(Math.abs(o.v.y), 0.1);
  const p = { x: o.x - o.v.x * t, y: wetLevel + (o.above ?? 0), z: o.z - o.v.z * t };
  const body = world.pool.addBody(shapes[flying.length % shapes.length], placement(p.x, p.y, p.z, o.r, 0.4), { castShadow: true });
  body.rests = false;
  flying.push({ body, p, v: { ...o.v }, r: o.r, yaw: 0.4, level: wetLevel, floor: wetLevel - (o.depth ?? Math.max(depth, 0.02)), wet: false, since: 0 });
}
function moveStones(dt: number): void {
  for (const s of flying) {
    if (s.hand) { s.body.matrix.copy(placement(s.p.x, s.p.y, s.p.z, s.r, s.yaw)); scene.wetness[s.body.slot * 4 + 1] = 1; continue; }
    s.v.y -= 9.81 * dt * (s.wet ? 0.6 : 1);
    if (s.wet) { const k = Math.exp((-dt * 0.28) / s.r * Math.hypot(s.v.x, s.v.y, s.v.z)); s.v.x *= k; s.v.y *= k; s.v.z *= k; }
    s.p.x += s.v.x * dt; s.p.y += s.v.y * dt; s.p.z += s.v.z * dt;
    s.yaw += dt * 2;
    if (!s.wet && s.p.y - 0.5 * s.r < s.level && s.v.y < 0) {
      s.wet = true;
      const plan = stoneSplash({ position: { x: s.p.x, y: s.level, z: s.p.z }, velocity: { ...s.v }, radius: s.r, depth: s.level - s.floor });
      spray.burst(plan.burst);
      due.push(...plan.impulses.map((i) => ({ ...i })));
    }
    const rest = s.floor + s.r * 0.45;
    if (s.p.y < rest) { s.p.y = rest; s.v = { x: 0, y: 0, z: 0 }; s.body.rests = true; }
    s.body.matrix.copy(placement(s.p.x, s.p.y, s.p.z, s.r, s.yaw));
    scene.wetness[s.body.slot * 4] = s.level;
    scene.wetness[s.body.slot * 4 + 1] = s.wet ? 1 : 0;
  }
  for (const i of due) { i.delay -= dt; if (i.delay <= 0) world.water.addImpulse(i); }
  due = due.filter((i) => i.delay > 0);
}

// --------------------------------------------------------------------------- frame
post.resize(lab.canvas.width, lab.canvas.height);
scene.resize(lab.canvas.width, lab.canvas.height);
scene.setSun(num('sun', 12), num('az', 231), num('sky', 1));
scene.look([-4, 1.7, 1.5], [3, -0.2, -5]);
const halton = (i: number, b: number): number => { let f = 1, r = 0; for (; i > 0; i = Math.floor(i / b)) { f /= b; r += f * (i % b); } return r; };
const prev = scene.viewProj.clone();
let index = 0;
let simulate = true;
let useShadow = true;
const hooks: ((dt: number) => void)[] = [];
const state = { drawSpray: true, landing: true };

function frame(dt = 1 / 60, steps = simulate): void {
  const enc = device.createCommandEncoder();
  let after: (() => void) | null = null;
  if (steps) {
    moveStones(dt);
    for (const h of hooks) h(dt);
    world.step(enc, dt, profiler);
    after = spray.step(enc, dt, {
      water: world.water, sandHeight: world.sand.height.read, sandState: world.sand.state.read, solids: world.solids.texture, time: world.time, wind,
      eye: scene.camera.position, forward: scene.camera.getWorldDirection(scene.sun.clone()),
    }, profiler);
  }
  const phase = (index % 16) + 1;
  const jitter: [number, number] = taa === 'off' ? [0, 0] : [halton(phase, 2) - 0.5, halton(phase, 3) - 0.5];
  scene.updateCamera(jitter);
  if (index++ === 0) prev.copy(scene.viewProj);
  scene.encode(enc, state.landing ? spray.landing : null, profiler);
  if (state.drawSpray) {
    spray.draw(enc, { color: scene.color, motion: scene.motion, depthScene: scene.depthScene, depthWater: scene.depthWater }, { viewProj: scene.jittered, position: scene.camera.position }, {
      sun: scene.sun, illuminance: scene.illuminance, ambient: scene.ambient,
      ...(useShadow ? { shadow: { texture: scene.shadow.texture, matrices: scene.shadow.matrices, extents: scene.shadow.extents } } : {}),
    }, profiler);
  }
  post.encode(enc, lab.context.getCurrentTexture().createView(), { color: scene.color, depthScene: scene.depthScene, depthWater: scene.depthWater, motion: scene.motion },
    { viewProj: scene.viewProj, prevViewProj: prev, invViewProjJittered: scene.jittered.clone().invert(), jitter }, dt, world.time, profiler);
  prev.copy(scene.viewProj);
  const done = profiler.endFrame(enc);
  device.queue.submit([enc.finish()]);
  done?.();
  after?.();
}

/** Runs simulation and drawing without waiting for the display. */
async function play(seconds: number, dt = 1 / 60): Promise<number> {
  const n = Math.round(seconds / dt);
  for (let i = 0; i < n; i++) {
    frame(dt);
    if (i % 8 === 7) await device.queue.onSubmittedWorkDone();
  }
  await device.queue.onSubmittedWorkDone();
  return world.time;
}
const settle = (): Promise<unknown> => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

// --------------------------------------------------------------------------- contact sheets
const paper = document.createElement('canvas');
const ink = paper.getContext('2d')!;
/** Copies a crop of the picture into the sheet. Must follow frame() without a pause in between. */
function tile(x: number, y: number, w: number, h: number, crop: [number, number, number, number], text: string): void {
  ink.drawImage(lab.canvas, ...crop, x, y, w, h);
  ink.font = '600 15px Consolas, monospace';
  ink.strokeStyle = 'rgba(0,0,0,.8)'; ink.lineWidth = 3; ink.strokeText(text, x + 6, y + 18);
  ink.fillStyle = '#fff'; ink.fillText(text, x + 6, y + 18);
}

await device.queue.onSubmittedWorkDone();
world.advance(num('warm', 14));
await device.queue.onSubmittedWorkDone();
water = await read(world.water.surface, 2);
for (let i = 0; i < 8; i++) frame(1 / 60);
await device.queue.onSubmittedWorkDone();

const api = {
  scene, world, post, spray, state, profiler, frame, play, throwStone, paper, tile, hooks, settle, dripBurst, stoneSplash,
  burst: (b: SprayBurst) => spray.burst(b),
  sample: (x: number, z: number) => ({ water: water(x, z), ground: ground(x, z)[0] }),
  refresh: async () => { water = await read(world.water.surface, 2); },
  sheet: (w: number, h: number) => { paper.width = w; paper.height = h; ink.fillStyle = '#111'; ink.fillRect(0, 0, w, h); },
  sheetData: () => paper.toDataURL('image/png').split(',')[1],
  look: (p: [number, number, number], t: [number, number, number], fov?: number) => { scene.look(p, t, fov); post.cut(); },
  clearStones: () => { for (const s of flying) { s.body.visible = false; s.body.matrix.copy(placement(0, -50, 0, 0.01, 0)); } flying = []; due = []; },
  shadow: (on: boolean) => { useShadow = on; },
  ms: () => Object.fromEntries([...profiler.ms].map(([k, v]) => [k, +v.toFixed(4)])),
  alive: () => spray.alive,
  flying: () => flying,
};
export type SprayLab = typeof api;
if (q.get('run') !== '0' && q.get('run') !== null) {
  let last = performance.now();
  const loop = (now: number): void => { frame(Math.min(0.05, Math.max(1e-3, (now - last) / 1000))); last = now; requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
} else simulate = true;
lab.ready(api);
