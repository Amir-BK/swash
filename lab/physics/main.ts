/**
 * Rigid bodies in the real simulation, drawn plainly. Parameters:
 *   ?scene=beach|empty  ?quality=high  ?live=0 (only advance from scripts)
 *   ?sand=next uses the solver in src/sim/sand, ?press=0 leaves the sand below stones alone
 * Live controls: drag with the left button to carry and throw, right button to look,
 * WASD to walk, B for a ball, G digs at the pointer.
 * window.lab: see the object passed to ready() at the end.
 */
import { BufferAttribute, IcosahedronGeometry, Matrix4, Quaternion, Euler, Vector3, CapsuleGeometry, type BufferGeometry } from 'three/webgpu';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { DOMAIN, type Vec3 } from '../../src/app/contracts.ts';
import { QUALITY, type QualityName } from '../../src/app/quality.ts';
import { downloadFloats } from '../../src/gpu/download.ts';
import { Kernel } from '../../src/gpu/kernel.ts';
import { Profiler } from '../../src/gpu/profiler.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { Physics, type BodyKind, type Impact } from '../../src/physics/Physics.ts';
import type { Shape } from '../../src/render/BodyPool.ts';
import { SolidMap } from '../../src/sim/SolidMap.ts';
import { World } from '../../src/sim/World.ts';
import { LAYOUT } from '../../src/world/layout.ts';
import { createLab } from '../harness.ts';
import { LabView } from './render.ts';

const lab = await createLab();
const { device } = lab;
const query = new URLSearchParams(location.search);
const quality = QUALITY[(query.get('quality') ?? 'high') as QualityName];
const world = new World(device, quality);
const nextSand = query.get('sand') === 'next';
if (nextSand) {
  // The coming sand solver in place of the simple one, before anything is bound to it.
  const { Sand } = await import('../../src/sim/sand/SandNext.ts');
  const sand = new Sand(device, quality.sand);
  Object.assign(world as object, { sand });
  Object.assign(world.water as object, { seepage: sand.seepage });
}
// The map of solids hides the underside of bodies that rest; printing into sand needs it.
const undersides = new SolidMap(device, quality.water, new Proxy(world.pool, {
  get(target, key) {
    if (key === 'bodies') return target.bodies.map((b) => Object.create(b, { rests: { value: false } }) as typeof b);
    const value = Reflect.get(target, key) as unknown;
    return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
  },
}));
world.step = function step(encoder, dt, profiler) {
  this.water.swellGain = Math.min(1, this.water.swellGain + dt / this.ramp);
  this.pool.flush();
  this.solids.encode(encoder, profiler);
  undersides.encode(encoder);
  this.water.step(encoder, dt, profiler);
  this.sand.step(encoder, dt, { water: this.water.textures, solids: undersides.texture, bodies: this.pool } as never, profiler);
};
const physics = await Physics.create(device, world);
const view = new LabView(device, lab.context, lab.format, world);
const profiler = new Profiler(device, lab.timestamps);
const DT = 1 / 60;
{
  // The same default as the app: 4.5 m/s, sixty degrees from +X towards the beach.
  const [speed, angle] = (query.get('wind') ?? '4.5,60').split(',').map(Number);
  physics.engine.wind.x = speed * Math.cos((angle * Math.PI) / 180);
  physics.engine.wind.z = speed * Math.sin((angle * Math.PI) / 180);
}

// ---------------------------------------------------------------------------
// Stand-in stones
// ---------------------------------------------------------------------------
function noisy(seed: number, detail: number, squash: [number, number, number], bump = 0.11): BufferGeometry {
  let a = seed >>> 0;
  const r = (): number => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const waves = Array.from({ length: 12 }, (_, i) => { const f = 1.2 + i * 0.5; return { x: (r() - 0.5) * 2 * f, y: (r() - 0.5) * 2 * f, z: (r() - 0.5) * 2 * f, p: 6.28 * r(), a: bump / (1 + i * 0.45) }; });
  const raw = new IcosahedronGeometry(1, detail);
  raw.deleteAttribute('normal');
  raw.deleteAttribute('uv');
  const g = mergeVertices(raw, 1e-4);
  const p = g.getAttribute('position') as BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    const [x, y, z] = [p.getX(i), p.getY(i), p.getZ(i)];
    let d = 1;
    for (const w of waves) d += w.a * Math.sin(w.x * x + w.y * y + w.z * z + w.p);
    p.setXYZ(i, x * d * squash[0], y * d * squash[1], z * d * squash[2]);
  }
  return g;
}
interface Model { shape: Shape; points: Float32Array; surface: { vertices: Float32Array; indices: Uint32Array }; size: number }
const size = (p: Float32Array): number => { let m = 0; for (const k of [0, 1, 2]) { let lo = 1e9, hi = -1e9; for (let i = k; i < p.length; i += 3) { lo = Math.min(lo, p[i]); hi = Math.max(hi, p[i]); } m = Math.max(m, hi - lo); } return m; };
function model(fine: BufferGeometry, low: BufferGeometry): Model {
  const points = new Float32Array((low.getAttribute('position') as BufferAttribute).array);
  return { shape: world.pool.addShape([fine], low), points, surface: { vertices: points, indices: new Uint32Array(low.getIndex()!.array) }, size: size(points) };
}
const stones: Model[] = [11, 23, 37, 52, 68].map((s, i) => { const q: [number, number, number] = [1, 0.62 + 0.05 * i, 0.76 + 0.04 * i]; return model(noisy(s, 30, q), noisy(s, 4, q)); });
const trunk = ((): Model => {
  const make = (cap: number, radial: number): BufferGeometry => { const g = new CapsuleGeometry(0.06, 0.8, cap, radial, 6); g.rotateZ(Math.PI / 2); g.deleteAttribute('normal'); g.deleteAttribute('uv'); const m = mergeVertices(g, 1e-4); const p = m.getAttribute('position') as BufferAttribute; for (let i = 0; i < p.count; i++) p.setY(i, p.getY(i) + 0.05 * Math.sin(p.getX(i) * 4)); return m; };
  return model(make(4, 18), make(2, 10));
})();

const tint = (slot: number, c: [number, number, number], pattern: number): void => { view.tints.set([...c, pattern], slot * 4); };
const ROCK: [number, number, number][] = [[0.34, 0.31, 0.28], [0.22, 0.22, 0.23], [0.42, 0.36, 0.29], [0.30, 0.30, 0.31], [0.38, 0.33, 0.30]];
physics.onSpawn = (_id, body) => tint(body.slot, [1, 1, 1], 200);

interface StoneOptions { x: number; y: number; z: number; /** Mean radius in metres. */ r: number; seed?: number; yaw?: number; tilt?: [number, number]; fixed?: boolean; mass?: number; velocity?: Vec3; spin?: Vec3; kind?: BodyKind; model?: Model }
/** Radius of the sphere with the volume of the model at scale 1, found once per model. */
const unit = new Map<Model, number>();
function radiusOf(m: Model): number {
  let r = unit.get(m);
  if (!r) unit.set(m, (r = physics.engine.hull(m.points).meanRadius));
  return r;
}
function add(o: StoneOptions): number {
  const seed = o.seed ?? 0;
  const m = o.model ?? stones[seed % stones.length];
  const s = o.r / radiusOf(m);
  const q = new Quaternion().setFromEuler(new Euler(((o.tilt?.[0] ?? 0) * Math.PI) / 180, ((o.yaw ?? 0) * Math.PI) / 180, ((o.tilt?.[1] ?? 0) * Math.PI) / 180, 'YXZ'));
  const matrix = new Matrix4().compose(new Vector3(o.x, o.y, o.z), q, new Vector3(s, s, s));
  const id = physics.addBody({ kind: o.kind ?? 'rock', points: m.points, matrix, fixed: o.fixed, mass: o.mass, shape: m.shape, surface: o.fixed ? m.surface : undefined });
  const slot = world.pool.bodies.length - 1;
  tint(slot, o.kind === 'wood' ? [0.40, 0.29, 0.18] : ROCK[(seed * 3 + slot) % ROCK.length], s);
  const b = physics.engine.bodies[id];
  if (o.velocity) b.v.set([o.velocity.x, o.velocity.y, o.velocity.z]);
  if (o.spin) b.w.set([o.spin.x, o.spin.y, o.spin.z]);
  return id;
}

// ---------------------------------------------------------------------------
// Tools of the lab: the sand solver of the app will bring its own
// ---------------------------------------------------------------------------
const T = new UniformStruct(device, 'PhysicsLabTools', { at: 'vec4f', mode: 'f32', domain: 'f32' });
const TOOLS = `${T.wgsl}
@group(0) @binding(0) var<uniform> T: PhysicsLabTools;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var dst: texture_storage_2d<r32float, write>;
@group(0) @binding(3) var solids: texture_2d<f32>;
fn physics_lab_relaxed(i: vec2i, n: vec2i) -> f32 { return textureLoad(src, clamp(i, vec2i(0), n - 1), 0).x; }
@compute @workgroup_size(8, 8) fn physics_lab_press(@builtin(global_invocation_id) id: vec3u) {
  let n = vec2i(textureDimensions(src));
  let uv = (vec2f(id.xy) + 0.5) / vec2f(n);
  var h = textureLoad(src, id.xy, 0).x;
  let s = textureLoad(solids, vec2i(uv * vec2f(textureDimensions(solids))), 0);
  if (s.w < h && s.w > h - 0.5) { h = s.w; }
  textureStore(dst, id.xy, vec4f(h, 0.0, 0.0, 0.0));
}
@compute @workgroup_size(8, 8) fn physics_lab_dig(@builtin(global_invocation_id) id: vec3u) {
  let n = vec2i(textureDimensions(src));
  let p = ((vec2f(id.xy) + 0.5) / vec2f(n) - 0.5) * T.domain;
  var h = textureLoad(src, id.xy, 0).x;
  let d = distance(p, T.at.xy) / T.at.z;
  if (d < 1.0) { h -= T.at.w * (1.0 - d * d); }
  // Steep walls slump so that the hole looks like sand.
  if (d < 2.2) {
    let i = vec2i(id.xy);
    let a = physics_lab_relaxed(i + vec2i(1, 0), n); let b = physics_lab_relaxed(i - vec2i(1, 0), n); let c = physics_lab_relaxed(i + vec2i(0, 1), n); let e = physics_lab_relaxed(i - vec2i(0, 1), n);
    let cell = T.domain / f32(n.x);
    let most = 0.9 * cell;
    h += 0.2 * ((a - h) - clamp(a - h, -most, most) + (b - h) - clamp(b - h, -most, most) + (c - h) - clamp(c - h, -most, most) + (e - h) - clamp(e - h, -most, most));
  }
  textureStore(dst, id.xy, vec4f(h, 0.0, 0.0, 0.0));
}`;
const kPress = new Kernel(device, { label: 'lab.press', code: TOOLS, entry: 'physics_lab_press' });
const kDig = new Kernel(device, { label: 'lab.dig', code: TOOLS, entry: 'physics_lab_dig' });
/** The placeholder sand solver does not press prints; as soon as the real one does, this has to stay off. */
let press = query.get('press') !== '0' && !nextSand;
let digging: { x: number; z: number; radius: number; amount: number } | null = null;
function tools(encoder: GPUCommandEncoder): void {
  const n = world.sand.size;
  for (const [on, k] of [[press, kPress], [!!digging, kDig]] as const) {
    if (!on) continue;
    if (digging) T.set({ at: [digging.x, digging.z, digging.radius, digging.amount] });
    T.set({ domain: DOMAIN }).flush();
    const pass = encoder.beginComputePass({ label: k.label });
    k.dispatch(pass, k.group({ T, src: world.sand.height.read, dst: world.sand.height.write, solids: undersides.texture }), n, n);
    pass.end();
    world.sand.height.swap();
  }
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------
const impacts: (Impact & { time: number })[] = [];
const splashes: { time: number; kind: string; count: number; speed: number }[] = [];
let frames = 0;
function frame(dt: number): void {
  physics.update(dt);
  for (const i of physics.events.impulses) world.water.addImpulse(i);
  for (const i of physics.events.impacts) impacts.push({ ...i, time: physics.engine.time });
  for (const s of physics.events.sprays) splashes.push({ time: physics.engine.time, kind: s.kind, count: s.count, speed: s.speed });
  if (impacts.length > 4000) impacts.splice(0, 2000);
  const enc = device.createCommandEncoder({ label: 'lab.frame' });
  world.step(enc, dt, profiler);
  tools(enc);
  const done = physics.encode(enc, profiler);
  const timed = profiler.endFrame(enc);
  device.queue.submit([enc.finish()]);
  done?.();
  timed?.();
  frames++;
}
/** Runs without drawing. Answers arrive exactly `delay` frames after the question, like in a live page. */
async function run(seconds: number, each?: (t: number, frame: number) => void, delay = 3): Promise<void> {
  const n = Math.round(seconds / DT);
  physics.probes.holdBack = delay - 1;
  for (let i = 0; i < n; i++) {
    each?.(i * DT, i);
    frame(DT);
    await physics.probes.settled(Math.max(0, delay - 2));
  }
  physics.probes.holdBack = 0;
}
async function draw(): Promise<void> { view.render(); await device.queue.onSubmittedWorkDone(); await new Promise((r) => requestAnimationFrame(r)); view.render(); await device.queue.onSubmittedWorkDone(); }

const caption = document.createElement('div');
caption.style.cssText = 'position:fixed;left:14px;bottom:12px;color:#fff;font:600 17px/1.35 system-ui;text-shadow:0 1px 3px #000,0 0 8px #000;white-space:pre';
document.body.append(caption);

// ---------------------------------------------------------------------------
// Scene
// ---------------------------------------------------------------------------
const heights = async (): Promise<Float32Array> => downloadFloats(device, world.sand.height.read);
const placed: number[] = [];
if ((query.get('scene') ?? 'beach') === 'beach') {
  const h = await heights();
  const n = world.sand.size;
  const ground = (x: number, z: number): number => h[Math.floor((z / DOMAIN + 0.5) * n) * n + Math.floor((x / DOMAIN + 0.5) * n)];
  LAYOUT.forEach((p, i) => {
    const m = stones[i % stones.length];
    const s = p.size / m.size;
    const r = s * radiusOf(m);
    placed.push(add({ x: p.x, z: p.z, y: ground(p.x, p.z) + r * (1 - 2 * (p.sink ?? 0.2)) * 0.8, r, seed: i, yaw: p.yaw, tilt: p.tilt, fixed: p.fixed }));
  });
}
view.look([-3.2, 1.7, 1.6], [1.2, -0.2, -3.6], 50);
for (let i = 0; i < 4; i++) { world.advance(Number(query.get('warm') ?? 10) / 4); await device.queue.onSubmittedWorkDone(); }
await physics.settle(1.2);
view.render();

// ---------------------------------------------------------------------------
// Live page
// ---------------------------------------------------------------------------
let live = query.get('live') !== '0';
const keys = new Set<string>();
const pointer = { x: 0, y: 0 };
const ray = (): { origin: Vec3; direction: Vec3 } => {
  const c = view.camera;
  const d = new Vector3(pointer.x, pointer.y, 0.5).unproject(c).sub(c.position).normalize();
  return { origin: { x: c.position.x, y: c.position.y, z: c.position.z }, direction: { x: d.x, y: d.y, z: d.z } };
};
let reachOut = 2;
const trail: { t: number; p: Vec3 }[] = [];
addEventListener('pointermove', (e) => {
  pointer.x = (e.clientX / innerWidth) * 2 - 1; pointer.y = 1 - (e.clientY / innerHeight) * 2;
  if (e.buttons & 2) {
    const c = view.camera; const eul = new Euler().setFromQuaternion(c.quaternion, 'YXZ');
    eul.y -= e.movementX * 0.003; eul.x = Math.max(-1.5, Math.min(1.5, eul.x - e.movementY * 0.003)); eul.z = 0; c.quaternion.setFromEuler(eul);
  }
});
addEventListener('contextmenu', (e) => e.preventDefault());
addEventListener('pointerdown', (e) => { if (e.button !== 0) return; const { origin, direction } = ray(); const hit = physics.pickBody(origin, direction, 6); if (hit?.grabbable && physics.grab(hit.body, hit.point)) reachOut = Math.max(1.2, hit.distance); });
addEventListener('pointerup', (e) => {
  if (e.button !== 0 || physics.held === null) return;
  const now = trail[trail.length - 1], old = trail.find((s) => now && now.t - s.t < 90);
  if (now && old && now.t > old.t) { const k = 1000 / (now.t - old.t); physics.release({ x: (now.p.x - old.p.x) * k, y: (now.p.y - old.p.y) * k, z: (now.p.z - old.p.z) * k }); } else physics.release();
});
addEventListener('wheel', (e) => { reachOut = Math.max(0.8, Math.min(5, reachOut - e.deltaY * 0.002)); });
addEventListener('keydown', (e) => {
  keys.add(e.code);
  if (e.code === 'KeyB') { const { origin, direction: d } = ray(); physics.spawnBall({ x: origin.x + d.x, y: origin.y + d.y, z: origin.z + d.z }, { x: d.x * 6, y: d.y * 6 + 1.5, z: d.z * 6 }); }
});
addEventListener('keyup', (e) => keys.delete(e.code));

const feet: Vec3 = { x: view.camera.position.x, y: 0, z: view.camera.position.z };
function control(dt: number, now: number): void {
  const c = view.camera;
  const f = new Vector3(); c.getWorldDirection(f); f.y = 0; f.normalize();
  const side = new Vector3(-f.z, 0, f.x);
  const w = new Vector3().addScaledVector(f, +keys.has('KeyW') - +keys.has('KeyS')).addScaledVector(side, +keys.has('KeyD') - +keys.has('KeyA'));
  if (w.lengthSq() > 0) w.normalize().multiplyScalar(1.5 * dt);
  const ground = physics.sample(feet.x, feet.z).sand;
  const free = physics.moveVisitor(feet, { x: w.x, y: -2 * dt, z: w.z }, 0.25, 1.7);
  feet.x += free.x; feet.z += free.z; feet.y = Math.max(physics.sample(feet.x, feet.z).sand, feet.y + free.y);
  void ground;
  c.position.set(feet.x, c.position.y + (feet.y + 1.62 - c.position.y) * Math.min(1, dt * 12), feet.z);
  const { origin, direction } = ray();
  if (physics.held !== null) {
    const t = { x: origin.x + direction.x * reachOut, y: origin.y + direction.y * reachOut, z: origin.z + direction.z * reachOut };
    physics.hold(t, 0, 0);
    trail.push({ t: now, p: t });
    if (trail.length > 30) trail.shift();
  } else trail.length = 0;
  if (keys.has('KeyG')) { const hit = physics.pickGround(origin, direction, 12); digging = hit ? { x: hit.point.x, z: hit.point.z, radius: 0.22, amount: 0.012 } : null; } else if (live) digging = null;
}
let last = 0;
const intervals: number[] = [];
const ages: number[] = [];
function tick(now: number): void {
  requestAnimationFrame(tick);
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  if (!live || dt <= 0) return;
  control(dt, now);
  frame(dt);
  view.render();
  intervals.push(dt * 1000); ages.push(physics.engine.latency * 1000);
  if (intervals.length > 600) { intervals.shift(); ages.shift(); }
  if (frames % 20 === 0) caption.textContent = `${physics.activeCount} of ${physics.bodyCount} bodies awake   physics ${physics.cpu.toFixed(2)} ms   answers ${(physics.engine.latency * 1000).toFixed(0)} ms old`;
}
requestAnimationFrame((t) => { last = t; requestAnimationFrame(tick); });

lab.ready({
  physics, world, view, profiler, run, draw, add, stones, trunk, placed, impacts, splashes, intervals, ages,
  set live(v: boolean) { live = v; if (!v) digging = null; },
  get live() { return live; },
  set press(v: boolean) { press = v; },
  caption(t: string) { caption.textContent = t; },
  look(eye: [number, number, number], at: [number, number, number], fov?: number) { view.look(eye, at, fov); },
  dig(x: number, z: number, radius: number, amount: number) { digging = amount > 0 ? { x, z, radius, amount } : null; },
  state: (id: number) => physics.bodyState(id),
  async ground(x: number, z: number) {
    const h = await heights();
    const n = world.sand.size;
    return h[Math.floor((z / DOMAIN + 0.5) * n) * n + Math.floor((x / DOMAIN + 0.5) * n)];
  },
  heights,
});
