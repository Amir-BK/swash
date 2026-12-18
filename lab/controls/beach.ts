/**
 * The controls in the real world: simulation, renderer, rigid bodies, the new sand
 * solver and the interface, wired the way the app has to do it.
 *   /lab/controls/beach.html      live
 *   ?still                        no frame loop, scripts call lab.run(seconds)
 *   ?quality=high  ?time=17.5  ?lang=en
 */
import { IcosahedronGeometry, SphereGeometry } from 'three/webgpu';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { Controls, INPUT_MAP, type ControlState } from '../../src/app/controls/index.ts';
import { QUALITY, type QualityName } from '../../src/app/quality.ts';
import { Settings } from '../../src/app/settings.ts';
import { sunAt } from '../../src/app/sun.ts';
import { createGpu } from '../../src/gpu/device.ts';
import { throwLimit } from '../../src/physics/Carry.ts';
import { Physics } from '../../src/physics/Physics.ts';
import { SolidSet } from '../../src/render/Solids.ts';
import { View } from '../../src/render/View.ts';
import { World } from '../../src/sim/World.ts';
import { Ui } from '../../src/ui/Ui.ts';
import { placeScenery } from '../../src/world/Scenery.ts';
import { standinStones } from '../../src/world/standin.ts';

const query = new URLSearchParams(location.search);
const canvas = document.querySelector('canvas')!;
const settings = new Settings(null);
const quality = QUALITY[(query.get('quality') ?? 'high') as QualityName];

const gpu = await createGpu();
const { device } = gpu;
device.addEventListener('uncapturederror', (e) => console.error('[gpu]', (e as GPUUncapturedErrorEvent).error.message));

// The world exactly as the app makes it; its sand takes brushes and footprints.
const world = new World(device, quality);
const { sand } = world;
const fit = (): void => {
  const dpr = Math.min(devicePixelRatio, 2);
  canvas.width = Math.max(1, Math.round(canvas.clientWidth * dpr));
  canvas.height = Math.max(1, Math.round(canvas.clientHeight * dpr));
};
fit();
addEventListener('resize', fit);
const view = await View.create(gpu, canvas, world, quality);
const placed = await placeScenery(world, view, standinStones(view.surfaces));
const physics = await Physics.create(device, world);
for (const p of placed) physics.addBody({ kind: 'rock', points: p.asset.hull, matrix: p.body.matrix, fixed: p.body.fixed, body: p.body });
sand.settle();

// Beach balls get a plain striped skin here.
const ballSkin = view.surfaces.solid({
  name: 'lab_ball', params: '', args: {}, call: '',
  code: `fn lab_ball(local: vec3f, p: vec3f, n: vec3f, data: vec4f, wet: f32, pixel: vec4f) -> Solid {
  let part = fract(atan2(local.z, local.x) / 6.2831853 * 3.0);
  let white = step(0.5, part);
  let cap = step(0.93, abs(local.y) / 0.19);
  let colour = mix(vec3f(0.70, 0.10, 0.07), vec3f(0.78, 0.76, 0.70), max(white, cap));
  return Solid(colour, n, mix(0.34, 0.12, wet), 0.04, 1.0);
}`,
});
const sphere = (w: number, h: number): SphereGeometry => new SphereGeometry(0.19, w, h);
const lods = [mergeVertices(sphere(64, 40)), mergeVertices(sphere(28, 18))];
const ballShape = world.pool.addShape(lods, mergeVertices(new IcosahedronGeometry(0.19, 3).deleteAttribute('normal').deleteAttribute('uv')));
physics.setBallShape(ballShape);
const balls = view.solids.add(new SolidSet(lods, ballSkin, 0.19, 16));
physics.onSpawn = (_, body) => balls.add(body, [0, 1, 0.38, 0]);

const sun = sunAt(Number(query.get('time') ?? settings.get('time')));
const rad = Math.PI / 180;
view.sky.update({ sunElevation: sun.elevation * rad, sunAzimuth: sun.azimuth * rad });
world.swell.set({ height: settings.get('swellHeight'), period: settings.get('swellPeriod'), direction: Math.PI / 2 + settings.get('swellAngle') * rad });
world.waves.setWind({ speed: settings.get('wind'), direction: settings.get('windAngle') * rad });

const ui = new Ui({ root: document.body, settings, actions: {}, help: INPUT_MAP, startScreen: false, language: query.get('lang') === 'de' ? 'de' : query.get('lang') === 'en' ? 'en' : undefined });
view.camera.position.set(-4, 1.7, 1.5);
view.camera.lookAt(3, -0.2, -5);

// The controls ask the world where the ground is, so it has to know first.
for (let i = 0; i < 7; i++) { world.advance(2); await device.queue.onSubmittedWorkDone(); }
await physics.settle(1.2);

const counts: Record<string, number> = {};
const note = (kind: string): void => { counts[kind] = (counts[kind] ?? 0) + 1; };
/** Time spent in the sand and the water while the controls tell them something, ms in this frame. */
let elsewhere = 0;
const timed = <T>(f: (v: T) => void) => (v: T): void => { const t = performance.now(); f(v); elsewhere += performance.now() - t; };
const controls = new Controls({
  element: canvas, camera: view.camera, world: physics, settings, throwLimit, idleAfter: Number(query.get('idle') ?? 45),
  events: {
    brush: timed((b) => { sand.brush(b); note(b.mode); }),
    stamp: timed((s) => { sand.stamp(s); note(s.kind); }),
    waterImpulse: timed((i) => { world.water.addImpulse(i); note('impulse'); }),
    spray: (b) => note(`spray ${b.kind}`),
    audio: (e) => note(`audio ${e.kind}`),
    toolMenu: (request) => ui.toolRing.open(request),
    cut: () => view.post.cut(),
  },
});

interface Sample { t: number; dt: number; x: number; y: number; z: number; yaw: number; pitch: number; mode: string; kind: string; carrying: number | null }
const record: Sample[] = [];
/** Milliseconds per frame in the controls themselves, and in the sand and water they called. */
const cpu: number[] = [];
const called: number[] = [];
let clock = 0;
function frame(dt: number, now?: number): ControlState {
  clock += dt;
  elsewhere = 0;
  const before = performance.now();
  const s = controls.update(dt, now);
  cpu.push(performance.now() - before - elsewhere);
  called.push(elsewhere);
  if (cpu.length > 4000) { cpu.shift(); called.shift(); }
  record.push({ t: clock, dt, ...s.position, yaw: s.yaw, pitch: s.pitch, mode: s.mode, kind: s.cursor.kind, carrying: s.carrying });
  if (record.length > 6000) record.splice(0, 3000);
  physics.update(dt);
  for (const i of physics.events.impulses) world.water.addImpulse(i);
  sand.focus(s.hover.kind === 'sky' || s.hover.distance > 6 ? s.position.x : s.hover.point.x, s.hover.kind === 'sky' || s.hover.distance > 6 ? s.position.z : s.hover.point.z);
  const encoder = device.createCommandEncoder({ label: 'sim' });
  world.step(encoder, dt);
  const done = physics.encode(encoder);
  device.queue.submit([encoder.finish()]);
  done?.();
  view.sky.update({ time: world.time });
  view.render(dt);
  return s;
}

let live = !query.has('still');
let last = 0;
const tick = (now: number): void => {
  requestAnimationFrame(tick);
  const interval = now - last;
  last = now;
  if (live && interval > 0) frame(Math.min(0.05, interval / 1000));
};

frame(1 / 60);
await device.queue.onSubmittedWorkDone();
requestAnimationFrame(tick);

window.lab = {
  controls, physics, world, sand, view, settings, ui, counts, record, device,
  live: (on: boolean) => { live = on; },
  state: () => JSON.parse(JSON.stringify(controls.state)) as ControlState,
  /** Frames on demand, with the answers of the GPU arriving as they do in a running page. */
  run: async (seconds: number, dt = 1 / 60) => { live = false; for (let t = 0; t < seconds - 1e-9; t += dt) { frame(dt); await new Promise((r) => requestAnimationFrame(r)); } return controls.state; },
  cpu: () => {
    // The clock of the page counts in steps of 0.1 ms; the mean of many frames sees below that.
    const sum = (list: number[]): { n: number; min: number; median: number; mean: number; p99: number; max: number } => {
      const s = [...list].sort((a, b) => a - b);
      return { n: s.length, min: s[0], median: s[s.length >> 1], mean: s.reduce((a, b) => a + b, 0) / s.length, p99: s[Math.floor(s.length * 0.99)], max: s[s.length - 1] };
    };
    return { ...sum(cpu), called: sum(called) };
  },
  clearCpu: () => { cpu.length = 0; called.length = 0; },
};
window.__ready = true;

declare global { interface Window { __ready?: boolean; lab?: any } }
