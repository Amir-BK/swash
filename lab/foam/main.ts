// Foam lab: a full swash cycle of known scale with foam as the only thing worth looking at.
//   lab.camera('close' | 'wide' | 'eye' | ...)  lab.seek(seconds)  lab.set({ exposure, ... })  lab.render()
import { createLab } from '../harness.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { makeTexture } from '../../src/gpu/textures.ts';
import { Profiler } from '../../src/gpu/profiler.ts';
import { FOAM_WGSL, createFoamTextures } from '../../src/render/foam/foamTextures.ts';
import { Fields, FIELDS_WGSL } from './fields.ts';
import sceneSource from './scene.wgsl?raw';
import { createBench } from './bench.ts';

type V3 = [number, number, number];
/** sun = elevation and azimuth in degrees that belong to the view. */
export interface Camera { eye: V3; target: V3; fov: number; up?: V3; sun?: [number, number] }

const rad = Math.PI / 180;
/** Camera that looks straight down and covers `width` metres across the frame. */
const topDown = (x: number, z: number, width: number, height = 1.7): Camera => ({
  eye: [x, height, z], target: [x, 0, z], up: [0, 0, 1],
  fov: 2 * Math.atan(width / (innerWidth / innerHeight) / 2 / (height - 0.085 * z)) / rad,
});
const CAMERAS: Record<string, Camera> = {
  close: topDown(-0.6, 2.6, 1.5),
  wide: topDown(0.4, 1.6, 6, 5),
  // Standing on the beach, sun 14 degrees above the sea on the right.
  eye: { eye: [3.1, 1.7, 4.3], target: [-0.7, 0.0, 1.5], fov: 50, sun: [14, 276] },
  sea: { eye: [-2.6, 1.85, 4.6], target: [0.6, 0.0, 0.6], fov: 48, sun: [24, 215] },
  low: { eye: [1.5, 0.65, 3.6], target: [-0.6, 0.12, 1.7], fov: 42, sun: [14, 276] },
  // About 1.2 mm per pixel at 1920.
  chart: { eye: [0.3, 1.7, 0], target: [0.3, 0, 0], up: [0, 0, 1], fov: 2 * Math.atan(2.3 / (innerWidth / innerHeight) / 2 / 1.7) / rad },
};

const lab = await createLab();
const { device } = lab;
const foam = createFoamTextures(device);
const fields = new Fields(device);
const profiler = new Profiler(device, lab.timestamps);

const V = new UniformStruct(device, 'View', {
  eye: 'vec3f', tanHalf: 'f32', forward: 'vec3f', time: 'f32', right: 'vec3f', exposure: 'f32', up: 'vec3f', skyLevel: 'f32',
  sun: 'vec3f', weightB: 'f32', sunE: 'vec3f', foam: 'f32', skyE: 'vec3f', debug: 'f32', size: 'vec2f', offset: 'vec2f', chart: 'f32',
});
const head = FIELDS_WGSL + V.wgsl + FOAM_WGSL;
const HIT: GPUTextureFormat = 'rgba32float';
const code = (entry: 'fs_trace' | 'fs_shade') => head + sceneSource.replaceAll('@fragment fn fs_', '@fragment fn off_').replace(`off_${entry.slice(3)}`, 'fs');
const trace = lab.fullscreen('trace', stripUnused(code('fs_trace'), ['lace', 'raft', 'dome', 'response', 'smp', 'driftField', 'hits']), HIT);
const shade = lab.fullscreen('shade', code('fs_shade'));

/** The harness binds whatever the code declares, so drop what an entry point does not use. */
function stripUnused(source: string, names: string[]): string {
  let s = source.slice(0, source.indexOf('@fragment fn off_shade'));
  for (const n of names) s = s.replace(new RegExp(`@group\\(0\\) @binding\\(\\d+\\) var ${n}:[^;]+;`), '');
  return s;
}

// Mirrored along the beach, so the shoreline goes on beyond the simulated square.
const clampSmp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'mirror-repeat' });
let hits: GPUTexture | null = null;
let camera: Camera = CAMERAS.eye;
/** chart: 0 = swash, 0..1 = density ramp, 1 + d = constant density d. weightB < 0 = follow the drift cycle. */
const state = { sunElevation: 24, sunAzimuth: 215, exposure: 0.38, foam: 1, debug: 0, chart: 0, weightB: -1 };

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3): V3 => { const l = Math.hypot(...a); return [a[0] / l, a[1] / l, a[2] / l]; };

function upload(size: [number, number] = [lab.canvas.width, lab.canvas.height], offset: [number, number] = [3.1, 5.7]): void {
  const forward = unit(sub(camera.target, camera.eye));
  const right = unit(cross(forward, camera.up ?? [0, 1, 0]));
  const up = cross(right, forward);
  const el = state.sunElevation * rad, az = state.sunAzimuth * rad;
  const sun: V3 = [Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az)];
  // Clear-sky beam: reddens and weakens towards the horizon.
  const mass = 1 / (Math.sin(el) + 0.15 * (state.sunElevation + 3.885) ** -1.253);
  const beam = [0.10, 0.185, 0.36].map((t) => 13.3 * Math.exp(-t * mass));
  // Slightly hazy: shaded foam reaches 40 % of sunlit foam.
  const sky = 1.5 * (0.35 + 0.85 * Math.sin(el) ** 0.6);
  V.set({
    ...({ eye: camera.eye, forward, right, up, sun } as object),
    tanHalf: Math.tan(camera.fov * rad / 2), time: fields.time, exposure: state.exposure, skyLevel: sky,
    weightB: state.weightB < 0 ? fields.weightB : state.weightB, chart: state.chart, sunE: beam, skyE: [0.80 * sky, 1.18 * sky, 1.85 * sky], foam: state.foam, debug: state.debug,
    size, offset,
  } as never).flush();
}

function render(): Promise<undefined> {
  const { width, height } = lab.canvas;
  if (!hits || hits.width !== width || hits.height !== height) {
    hits?.destroy();
    hits = makeTexture(device, { label: 'lab.hits', width, height, format: HIT, renderable: true });
  }
  upload();
  const enc = device.createCommandEncoder();
  const shared = { V, foamField: fields.foam.read, driftField: fields.drift.read, lace: foam.lace, raft: foam.raft, dome: foam.dome, response: foam.response, smp: foam.sampler, clampSmp, hits };
  trace(enc, hits.createView(), shared);
  shade(enc, lab.context.getCurrentTexture().createView(), shared);
  const done = profiler.endFrame(enc);
  device.queue.submit([enc.finish()]);
  done?.();
  return device.queue.onSubmittedWorkDone();
}

const bench = createBench({
  device, profiler, foam, code: code('fs_shade'), traceCode: stripUnused(code('fs_trace'), ['lace', 'raft', 'dome', 'response', 'smp', 'driftField', 'hits']),
  resources: () => ({ V, foamField: fields.foam.read, driftField: fields.drift.read, lace: foam.lace, raft: foam.raft, dome: foam.dome, response: foam.response, smp: foam.sampler, clampSmp }),
  advance: (seconds) => fields.advance(seconds),
  apply(size, change) {
    const keep = { ...state };
    const was = camera;
    if (change.camera) { camera = change.camera; [state.sunElevation, state.sunAzimuth] = camera.sun ?? [24, 215]; }
    Object.assign(state, change.state ?? {});
    upload(size, change.offset);
    Object.assign(state, keep);
    camera = was;
  },
});

const api = {
  ...bench,
  cameras: CAMERAS,
  state,
  fields,
  async camera(c: string | Camera) {
    camera = typeof c === 'string' ? CAMERAS[c] : c;
    [state.sunElevation, state.sunAzimuth] = camera.sun ?? [24, 215];
    await render();
  },
  async seek(t: number) { if (t < fields.time - 1e-6) fields.reset(); fields.advance(t - fields.time); await render(); },
  async set(o: Partial<typeof state>) { Object.assign(state, o); await render(); },
  render,
};

const query = new URLSearchParams(location.search);
await api.seek(Number(query.get('t') ?? 12));
await api.camera(query.get('cam') ?? 'eye');
lab.ready(api);
