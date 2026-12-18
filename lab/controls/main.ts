/**
 * Lab for camera and controls on a mock world.
 *   /lab/controls/                live, with the event stream and a strip chart
 *   /lab/controls/?bare           without overlays
 * Tests on a virtual clock: `await lab.test()`, see tests.ts.
 */
import { Controls, TOOLS, type ControlState, type ToolMenuRequest } from '../../src/app/controls/index.ts';
import { Settings } from '../../src/app/settings.ts';
import { MockWorld } from './MockWorld.ts';
import { createOverlay } from './overlay.ts';
import { createScene } from './scene.ts';
import { runTests } from './tests.ts';

const query = new URLSearchParams(location.search);
const canvas = document.querySelector('canvas')!;

async function main(): Promise<void> {
  const world = new MockWorld();
  const scene = await createScene(canvas, world);
  const settings = new Settings(null);
  const overlay = query.has('bare') ? null : createOverlay();
  const counts: Record<string, number> = {};
  const note = (kind: string, value: unknown): void => { counts[kind] = (counts[kind] ?? 0) + 1; overlay?.event(kind, value); };
  let dt = 1 / 60;

  scene.camera.position.set(-4, 1.7, 1.5);
  scene.camera.lookAt(3, -0.2, -5);
  const controls = new Controls({
    element: canvas, camera: scene.camera, world, settings, idleAfter: Number(query.get('idle') ?? 45),
    events: {
      brush(b) { world.brush(b, dt); note(b.mode, b); },
      stamp(s) { scene.print(s); note(s.kind, s); },
      waterImpulse(i) { note('impulse', i); },
      spray(b) { scene.splash(b); note('spray', b); },
      audio(e) { note(e.kind, e); },
      toolMenu(request) { note('menu', { x: request.x, y: request.y }); openMenu(request); },
      toolChange(tool) { note('tool', tool); },
      cut() { note('cut', ''); },
    },
  });
  if (query.has('intro')) controls.intro();

  interface Sample { t: number; dt: number; x: number; y: number; z: number; yaw: number; pitch: number; mode: string; kind: string; carrying: number | null; cpu: number }
  const record: Sample[] = [];
  let recording = false;
  const cpu: number[] = [];
  let last = performance.now();
  const frame = (now: number): void => {
    requestAnimationFrame(frame);
    const interval = now - last;
    last = now;
    if (interval <= 0) return;
    dt = Math.min(0.05, interval / 1000);
    const before = performance.now();
    const s: ControlState = controls.update(dt);
    const spent = performance.now() - before;
    cpu.push(spent);
    if (cpu.length > 2000) cpu.shift();
    if (recording) record.push({ t: now, dt, ...s.position, yaw: s.yaw, pitch: s.pitch, mode: s.mode, kind: s.cursor.kind, carrying: s.carrying, cpu: spent });
    world.step(dt);
    scene.draw(dt, s.hover.grabbable ? s.hover.body : null);
    overlay?.frame(dt, s, spent);
  };
  requestAnimationFrame(frame);

  window.lab = {
    controls, world, settings, camera: scene.camera, counts, TOOLS,
    state: () => JSON.parse(JSON.stringify(controls.state)) as ControlState,
    start: () => { record.length = 0; recording = true; },
    stop: () => { recording = false; return record.slice(); },
    /** CPU milliseconds per update: minimum, median, 99th percentile. */
    cpu: () => { const s = [...cpu].sort((a, b) => a - b); return { n: s.length, min: s[0], median: s[s.length >> 1], p99: s[Math.floor(s.length * 0.99)] }; },
    test: (only?: string) => runTests(only),
  };
  await new Promise((r) => setTimeout(r, 400));
  window.__ready = true;
}

/** Stand-in for the radial menu of the UI. */
function openMenu(request: ToolMenuRequest): void {
  document.querySelector('.menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.style.left = `${request.x}px`;
  menu.style.top = `${request.y}px`;
  for (const tool of request.tools) {
    const button = document.createElement('button');
    button.textContent = tool.label.en;
    button.addEventListener('click', () => { request.onPick(tool.id); request.onClose(tool.id); menu.remove(); });
    menu.append(button);
  }
  document.body.append(menu);
}

if (query.has('test')) {
  window.lab = { test: (only?: string) => runTests(only) };
  window.__ready = true;
} else void main();
