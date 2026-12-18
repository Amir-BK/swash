/**
 * Lab for the sky. Shows a wide view over calm water with three probe spheres, or a strip of the
 * day. Everything the shot scripts need hangs on window.lab, angles there are in degrees.
 */
import { Profiler } from '../../src/gpu/profiler.ts';
import { DEFAULT_SKY, Sky, type SkyParams } from '../../src/render/sky/sky.ts';
import { createLab } from '../harness.ts';
import { checks } from './checks.ts';
import { LabRenderer, type LabCamera, type LabLook, type Panel } from './renderer.ts';

const RAD = Math.PI / 180;
const lab = await createLab();
const { device, canvas, context, format } = lab;
const profiler = new Profiler(device, lab.timestamps);
const sky = new Sky(device);
const renderer = new LabRenderer(device, canvas, format);

const labels = document.createElement('div');
labels.style.cssText = 'position:fixed;inset:0;pointer-events:none;font:500 15px/1.3 system-ui,sans-serif;color:#fff;text-shadow:0 1px 3px #000a';
document.body.append(labels);

interface LabSettings extends Partial<Omit<SkyParams, 'sunElevation' | 'sunAzimuth' | 'moonElevation' | 'moonAzimuth'>> {
  sun?: number; azimuth?: number; moon?: number; moonAzimuth?: number;
}

function set(s: LabSettings): boolean {
  const { sun, azimuth, moon, moonAzimuth, ...rest } = s;
  const change: Partial<SkyParams> = { ...rest };
  if (sun !== undefined) change.sunElevation = sun * RAD;
  if (azimuth !== undefined) change.sunAzimuth = azimuth * RAD;
  if (moon !== undefined) change.moonElevation = moon * RAD;
  if (moonAzimuth !== undefined) change.moonAzimuth = moonAzimuth * RAD;
  return sky.update(change);
}

/** Runs the sky until nothing is pending, then draws one frame. */
async function draw(): Promise<void> {
  labels.replaceChildren();
  const encoder = device.createCommandEncoder();
  for (let i = 0; i < 12 && sky.encode(encoder); i++);
  renderer.drawScene(encoder, sky);
  renderer.developImage(encoder, context.getCurrentTexture().createView(), renderer.look.exposure || sky.exposure);
  device.queue.submit([encoder.finish()]);
  await device.queue.onSubmittedWorkDone();
}

interface DayOptions {
  /** Panels per row; default: all in one row. */
  columns?: number;
  azimuths?: number[];
  moon?: number[];
  /** Fixed exposure for every panel, default: whatever suits the light. */
  exposure?: number;
}

/** One panel per sun elevation, the strip of the day. */
async function day(elevations: number[], options: DayOptions = {}): Promise<void> {
  const columns = options.columns ?? elevations.length;
  const rows = Math.ceil(elevations.length / columns);
  const edge = (i: number, n: number, size: number): number => Math.round((i * size) / n);
  const panels: Panel[] = [];
  const saved = { ...sky.params };
  labels.replaceChildren();
  for (let i = 0; i < columns * rows; i++) {
    const e = elevations[Math.min(i, elevations.length - 1)];
    set({ sun: e, azimuth: options.azimuths?.[i] ?? saved.sunAzimuth / RAD, ...(options.moon ? { moon: options.moon[i] } : {}) });
    const [c, r] = [i % columns, Math.floor(i / columns)];
    const x = edge(c, columns, canvas.width);
    const y = edge(r, rows, canvas.height);
    const panel = { x, y, width: edge(c + 1, columns, canvas.width) - x, height: edge(r + 1, rows, canvas.height) - y, exposure: options.exposure ?? sky.exposure };
    const encoder = device.createCommandEncoder();
    for (let k = 0; k < 12 && sky.encode(encoder); k++);
    renderer.drawScene(encoder, sky, panel, i);
    device.queue.submit([encoder.finish()]);
    panels.push(panel);
    const tag = document.createElement('span');
    tag.textContent = `${e}°`;
    tag.style.cssText = `position:absolute;top:${(100 * y) / canvas.height + 1}%;left:${(100 * (x + panel.width / 2)) / canvas.width}%;transform:translateX(-50%)`;
    labels.append(tag);
  }
  const encoder = device.createCommandEncoder();
  renderer.developImage(encoder, context.getCurrentTexture().createView(), 1, panels, columns);
  device.queue.submit([encoder.finish()]);
  await device.queue.onSubmittedWorkDone();
  sky.update(saved);
}

const api = {
  sky, device, profiler, renderer, set, draw, day,
  camera(c: Partial<LabCamera>) { Object.assign(renderer.camera, c); },
  look(l: Partial<LabLook>) { Object.assign(renderer.look, l); },
  reset() { sky.update(DEFAULT_SKY); },
  ...checks(sky, lab, profiler, set as never),
};

await draw();
lab.ready(api);
