/**
 * Plants on the real beach: World, View and the scanned stones as the app makes them, plus src/world/life.
 * The plants hook into View.render after the sun shadow, as the patch for View.ts does it in the app.
 *   /lab/life/                 live
 *   ?still                     no frame loop, scripts call lab.run(seconds)
 *   ?quality=high  ?time=17.5  ?standin (procedural stones)  ?off (no plants)  ?noalgae (no seaweed, as the app)
 */
import { QUALITY, type QualityName } from '../../src/app/quality.ts';
import { Settings } from '../../src/app/settings.ts';
import { sunAt } from '../../src/app/sun.ts';
import { createGpu } from '../../src/gpu/device.ts';
import { downloadFloats } from '../../src/gpu/download.ts';
import { Profiler } from '../../src/gpu/profiler.ts';
import { View } from '../../src/render/View.ts';
import { World } from '../../src/sim/World.ts';
import { FROND_FLOATS, placeAlgae } from '../../src/world/life/algae.ts';
import { Life } from '../../src/world/life/Life.ts';
import { rockAssets } from '../../src/world/rocks/assets.ts';
import { RockLibrary } from '../../src/world/rocks/RockLibrary.ts';
import { placeScenery, type SolidAsset } from '../../src/world/Scenery.ts';
import { standinStones } from '../../src/world/standin.ts';

const query = new URLSearchParams(location.search);
const canvas = document.querySelector('canvas')!;
const settings = new Settings(null);
const name = (query.get('quality') ?? 'high') as QualityName;
const quality = QUALITY[name];
const lifeQuality = quality.life;

const gpu = await createGpu();
const { device } = gpu;
device.addEventListener('uncapturederror', (e) => console.error('[gpu]', (e as GPUUncapturedErrorEvent).error.message));

const world = new World(device, quality);
const fit = (): void => {
  const dpr = Math.min(devicePixelRatio, 2);
  canvas.width = Math.max(1, Math.round(canvas.clientWidth * dpr));
  canvas.height = Math.max(1, Math.round(canvas.clientHeight * dpr));
};
fit();
addEventListener('resize', fit);
const view = await View.create(gpu, canvas, world, quality, true);

async function stones(): Promise<SolidAsset[]> {
  if (query.has('standin')) return standinStones(view.surfaces);
  try {
    const only = RockLibrary.ids.filter((id) => !/^(shell_|driftwood)/.test(id));
    return rockAssets(await RockLibrary.load(view.renderer, { only: [...only, 'pebbles'] }), view.surfaces);
  } catch (e) {
    console.warn('[life lab] stand-in stones:', e);
    return standinStones(view.surfaces);
  }
}
const placed = await placeScenery(world, view, await stones());
world.sand.settle();

const time = Number(query.get('time') ?? settings.get('time'));
const rad = Math.PI / 180;
const setSun = (hour: number): void => {
  const s = sunAt(hour);
  view.sky.update({ sunElevation: s.elevation * rad, sunAzimuth: s.azimuth * rad });
};
setSun(time);
world.swell.set({ height: settings.get('swellHeight'), period: settings.get('swellPeriod'), direction: Math.PI / 2 + settings.get('swellAngle') * rad });
const setWind = (speed: number, angle: number): void => world.waves.setWind({ speed: Math.max(0.5, speed), direction: angle * rad });
setWind(Number(query.get('wind') ?? settings.get('wind')), Number(query.get('windAngle') ?? settings.get('windAngle')));

// The plants, hooked in after the sun shadow like the View.ts patch does it.
const profiler = new Profiler(device, gpu.timestamps);
const life = new Life(view, world, lifeQuality, query.has('noalgae') ? {} : { rocks: placed });
view.scene.add(life.group);
if (query.has('off')) life.group.visible = false;
view.extras.push(life);

view.camera.position.set(-4, 1.7, 1.5);
view.camera.lookAt(3, -0.2, -5);
for (let i = 0; i < 7; i++) { world.advance(2); await device.queue.onSubmittedWorkDone(); }

function frame(dt: number): void {
  const encoder = device.createCommandEncoder({ label: 'sim' });
  world.step(encoder, dt, profiler);
  device.queue.submit([encoder.finish()]);
  view.sky.update({ time: world.time });
  view.render(dt, profiler);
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

const nextFrame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));
let heights: Float32Array | null = null;

window.lab = {
  world, view, life, placed, device, profiler,
  live: (on: boolean) => { live = on; },
  /** Frames on demand. */
  run: async (seconds: number, dt = 1 / 60) => { live = false; for (let t = 0; t < seconds - 1e-9; t += dt) { frame(dt); await nextFrame(); } await device.queue.onSubmittedWorkDone(); },
  look: (p: [number, number, number], at: [number, number, number], fov = 60) => {
    view.camera.position.set(...p);
    view.camera.fov = fov;
    view.camera.updateProjectionMatrix();
    view.camera.lookAt(...at);
  },
  /** As the app's debug.advance: the world runs `seconds` without drawing, then `frames` frames of it stand still. */
  advance: async (seconds: number, frames = 8) => {
    live = false;
    world.advance(seconds);
    await device.queue.onSubmittedWorkDone();
    for (let i = 0; i < frames; i++) { view.render(1e-4, profiler); await nextFrame(); }
    await device.queue.onSubmittedWorkDone();
  },
  /** Frames of the picture alone, the world stands still: for comparisons at one instant. */
  render: async (frames = 8) => { live = false; for (let i = 0; i < frames; i++) { view.render(1 / 60, profiler); await nextFrame(); } await device.queue.onSubmittedWorkDone(); },
  plants: (on: boolean) => { life.group.visible = on; },
  sun: setSun,
  /** Hide the sea to look at the bed directly. */
  water: (on: boolean) => { for (const c of view.sea.children) c.visible = on; },
  wind: setWind,
  /** Sand height under a point, from a copy made at the first call. */
  bed: async (x: number, z: number) => {
    heights ??= await downloadFloats(device, world.sand.height.read);
    const n = world.sand.size;
    const i = Math.min(n - 1, Math.max(0, Math.floor((x / 72 + 0.5) * n)));
    const j = Math.min(n - 1, Math.max(0, Math.floor((z / 72 + 0.5) * n)));
    return heights[j * n + i];
  },
  rocks: () => placed.filter((p) => p.placement.fixed).map((p) => ({ id: p.asset.id, x: p.placement.x, z: p.placement.z, size: p.placement.size, y: p.body.matrix.elements[13] })),
  counts: () => life.read(),
  /** Fronds per fixed stone and the height range of their holdfasts. */
  fronds: () => placed.filter((p) => p.placement.fixed).map((p) => {
    const a = placeAlgae([p], { datum: life.datum, density: lifeQuality.algae.density, fronds: lifeQuality.algae.fronds });
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < a.length; i += FROND_FLOATS) { lo = Math.min(lo, a[i + 1]); hi = Math.max(hi, a[i + 1]); }
    return { id: p.asset.id, x: p.placement.x, z: p.placement.z, n: a.length / FROND_FLOATS, lo: Math.round(lo * 100) / 100, hi: Math.round(hi * 100) / 100 };
  }),
  /** Lean of the field at points: [x, z] -> [lean x, lean z, before x, before z]. */
  lean: async (points: [number, number][]) => {
    const t = life.field;
    const row = Math.ceil((t.width * 8) / 256) * 256;
    const buffer = device.createBuffer({ size: row * t.height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: t }, { buffer, bytesPerRow: row }, [t.width, t.height]);
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const half = new Uint16Array(buffer.getMappedRange().slice(0));
    buffer.unmap();
    buffer.destroy();
    const f16 = (h: number): number => {
      const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
      return e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15);
    };
    return points.map(([x, z]) => {
      const i = Math.min(t.width - 1, Math.max(0, Math.floor((x / 72 + 0.5) * t.width)));
      const j = Math.min(t.height - 1, Math.max(0, Math.floor((z / 72 + 0.5) * t.height)));
      const o = (j * row) / 2 + i * 4;
      return [0, 1, 2, 3].map((k) => Math.round(f16(half[o + k]) * 1000) / 1000);
    });
  },
  sample: (list: 'grassNear' | 'grassFar' | 'duneNear' | 'duneFar', n: number) => life.sample(list, n).then((a) => Array.from(a)),
  /** GPU milliseconds per label over `frames` frames, with the plants on and off. */
  timing: async (frames = 240) => {
    const measure = async (on: boolean): Promise<Record<string, number>> => {
      life.group.visible = on;
      for (let i = 0; i < frames; i++) { frame(1 / 60); await nextFrame(); }
      await device.queue.onSubmittedWorkDone();
      return Object.fromEntries([...profiler.ms].map(([k, v]) => [k, Math.round(v * 1000) / 1000]));
    };
    const on = await measure(true);
    const off = await measure(false);
    life.group.visible = true;
    for (let i = 0; i < 4; i++) { frame(1 / 60); await nextFrame(); }
    return { on, off, plants: Math.round(((on.scene ?? 0) - (off.scene ?? 0) + (on.life ?? 0) + (on['life.shadow'] ?? 0)) * 1000) / 1000 };
  },
};
window.__ready = true;

declare global { interface Window { __ready?: boolean; lab?: any } }
