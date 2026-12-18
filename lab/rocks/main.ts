/**
 * Stones, shells and driftwood on a plain beach.
 *
 * Open lab/rocks/ and look around, or drive it from a script: lab.show('close', { id: 'boulder_dome' }), lab.look(...),
 * lab.sun(elevation, azimuth), lab.cost(), lab.verify(). ?view=... picks the first picture.
 */
import { NeutralToneMapping, NoToneMapping, PCFShadowMap, PerspectiveCamera, Scene, SRGBColorSpace, Vector3, WebGPURenderer } from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createGpu } from '../../src/gpu/device.ts';
import { massAt, RockLibrary } from '../../src/world/rocks/RockLibrary.ts';
import manifest from '../../src/world/rocks/manifest.json';
import { Daylight } from './light.ts';
import { Stage } from './stage.ts';
import { verifyBlocks } from './verify.ts';
import { VIEWS, type ViewOptions } from './views.ts';

const query = new URLSearchParams(location.search);
document.body.style.cssText = 'margin:0;overflow:hidden;background:#888;font:12px system-ui';
const gpu = await createGpu();
gpu.device.addEventListener('uncapturederror', (e) => console.error('[gpu]', (e as GPUUncapturedErrorEvent).error.message));
const renderer = new WebGPURenderer({ device: gpu.device, antialias: !query.has('aa') || query.get('aa') !== '0', trackTimestamp: true } as never);
await renderer.init();
renderer.setPixelRatio(devicePixelRatio);
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = NeutralToneMapping;
renderer.toneMappingExposure = 1;
renderer.outputColorSpace = SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = PCFShadowMap;
document.body.append(renderer.domElement);
const overlay = document.createElement('div');
overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;color:#fff;text-shadow:0 1px 3px #000a';
document.body.append(overlay);

const only = query.get('only')?.split(',');
const started = performance.now();
let share = 0;
const library = await RockLibrary.load(renderer, { only, forceFallback: query.has('fallback'), onProgress: (f) => { share = f; } });
const loadTime = performance.now() - started;

const scene = new Scene();
const camera = new PerspectiveCamera(60, innerWidth / innerHeight, 0.01, 900);
const light = new Daylight(scene, renderer);
const stage = new Stage(scene, library);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

const refit = (): void => {
  const b = stage.bounds, size = b.getSize(new Vector3());
  light.frame(b.getCenter(new Vector3()), Math.max(size.x, size.y, size.z) * 0.62 + 0.05);
};
const label = (): void => {
  overlay.replaceChildren(...stage.labels.map(({ text, at }) => {
    const p = at.clone().project(camera);
    const e = document.createElement('div');
    e.textContent = text;
    e.style.cssText = `position:absolute;transform:translate(-50%,4px);white-space:pre;text-align:center;left:${(p.x * 0.5 + 0.5) * 100}%;top:${(0.5 - p.y * 0.5) * 100}%`;
    return e;
  }));
};
const draw = async (frames = 2): Promise<void> => {
  for (let i = 0; i < frames; i++) renderer.render(scene, camera);
  label();
  await gpu.device.queue.onSubmittedWorkDone();
};

const api = {
  library, renderer, scene, camera, stage, light,
  async show(view: string, options: ViewOptions = {}) {
    stage.clear();
    const shot = VIEWS[view](library, stage, options);
    camera.fov = shot.fov ?? 60;
    camera.position.set(...shot.eye);
    controls.target.set(...shot.target);
    camera.lookAt(controls.target);
    camera.updateProjectionMatrix();
    refit();
    await draw();
    return `${view} ${JSON.stringify(options)}`;
  },
  async look(eye: [number, number, number], target: [number, number, number], fov = 60) {
    camera.fov = fov;
    camera.position.set(...eye);
    controls.target.set(...target);
    camera.lookAt(controls.target);
    camera.updateProjectionMatrix();
    await draw();
  },
  async sun(elevation: number, azimuth: number) { light.set(elevation, azimuth); refit(); await draw(); },
  /** GPU milliseconds of the current picture, median of many frames. */
  async cost(frames = 40) {
    const ms: number[] = [];
    for (let i = 0; i < frames; i++) {
      renderer.render(scene, camera);
      ms.push((await renderer.resolveTimestampsAsync('render')) ?? 0);
    }
    return ms.sort((a, b) => a - b)[frames >> 1];
  },
  verify: (file: string) => verifyBlocks(gpu.device, `${import.meta.env.BASE_URL}assets/rocks/${file}`),
  files: manifest.rocks.flatMap((r) => [r.files.albedo, r.files.normal, r.files.surface]),
  info: () => ({
    loadMilliseconds: Math.round(loadTime), progress: share, compressed: library.compressed,
    rocks: library.rocks.map((r) => ({ id: r.id, size: +r.size.toFixed(3), kg: +massAt(r, 1).mass.toPrecision(4), triangles: r.lods.map((l) => l.getIndex()!.count / 3), hull: r.hull.length / 3 })),
  }),
  raw(on = true) { renderer.toneMapping = on ? NoToneMapping : NeutralToneMapping; },
};

await api.show(query.get('view') ?? 'overview', { id: query.get('id') ?? undefined });
window.lab = api;
window.__ready = true;
if (!query.has('still')) {
  const tick = (): void => { requestAnimationFrame(tick); controls.update(); renderer.render(scene, camera); label(); };
  requestAnimationFrame(tick);
}
addEventListener('resize', () => { renderer.setSize(innerWidth, innerHeight); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); });
declare global { interface Window { __ready?: boolean; lab?: any } }
