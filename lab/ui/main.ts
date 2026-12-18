/**
 * The interface over a picture of the app (docs/images/swash.jpg).
 *
 *   /lab/ui/                   the drifting picture, everything usable by hand
 *   /lab/ui/?bg=night          another backdrop, see BACKDROPS in stage.ts
 *   /lab/ui/?start             with the start screen
 *   /lab/ui/?lang=de           other language; default English, or the one chosen in the switch
 *
 * Keys 1 to 5 stand for the tools, Tab opens the ring where the mouse is.
 */
import { createLab } from '../harness.ts';
import { INPUT_MAP } from '../../src/app/controls/bindings.ts';
import { TOOLS } from '../../src/app/controls/tools.ts';
import { Settings } from '../../src/app/settings.ts';
import { wait } from '../../src/ui/dom.ts';
import type { Language } from '../../src/ui/types.ts';
import { Ui, type UiActions } from '../../src/ui/Ui.ts';
import { BACKDROPS, Stage, type BackdropName } from './stage.ts';

const query = new URLSearchParams(location.search);
const lab = await createLab();
const { canvas } = lab;
canvas.tabIndex = 0;
canvas.style.outline = 'none';

/** Everything the interface asked for, so tests can look it up. */
const calls: string[] = [];
let soundAllowed = true;
let soundDelay = 0;
const actions: UiActions = {
  photo: async () => {
    calls.push(`photo hidden=${getComputedStyle(document.querySelector('.sw-dock')!).visibility === 'hidden'}`);
    return await new Promise<Blob>((done) => canvas.toBlob((blob) => done(blob!), 'image/png'));
  },
  resetBeach: () => { calls.push('reset'); },
  enableSound: () => {
    calls.push(`sound active=${navigator.userActivation?.isActive}`);
    const answer = soundAllowed;
    return soundDelay ? new Promise<boolean>((done) => setTimeout(() => done(answer), soundDelay)) : answer;
  },
  reload: () => { calls.push('reload'); },
};

const settings = new Settings(query.has('keep') ? undefined : null);
if (!query.has('keep')) for (const key of Object.keys(localStorage)) if (key.startsWith('swash.ui')) localStorage.removeItem(key);
const ui = new Ui({ root: document.body, settings, actions, help: INPUT_MAP, language: (query.get('lang') as Language | null) ?? undefined, startScreen: query.has('start') });

const stage = new Stage(lab, '/docs/images/swash.jpg');
await stage.load();
await stage.show(BACKDROPS[(query.get('bg') as BackdropName | null) ?? 'shore']);
ui.setBackdropLuminance(stage.luminance);

// A scene that only records what reaches it.
const scene: string[] = [];
for (const type of ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'click', 'contextmenu', 'touchstart'] as const) canvas.addEventListener(type, (event) => { scene.push(type); if (type === 'contextmenu') event.preventDefault(); });
let tool = 'hand';
let pointer = { x: innerWidth / 2, y: innerHeight / 2 };
const openRing = (x: number, y: number): void => ui.toolRing.open({ x, y, tools: TOOLS, current: tool, onPick: (id) => { tool = id; calls.push(`tool ${id}`); } });
canvas.addEventListener('pointermove', (event) => { pointer = { x: event.clientX, y: event.clientY }; });
canvas.addEventListener('pointerup', (event) => { if (event.button === 2) openRing(event.clientX, event.clientY); });
addEventListener('keydown', (event) => {
  scene.push(`key ${event.code}`);
  if (event.code === 'Tab' && !ui.toolRing.isOpen && (document.activeElement === canvas || document.activeElement === document.body)) { event.preventDefault(); openRing(pointer.x, pointer.y); }
});

addEventListener('resize', () => stage.fit());
let frames = 0, since = performance.now(), fps = 60;
const loop = (): void => {
  requestAnimationFrame(loop);
  stage.tick();
  const now = performance.now();
  if (++frames >= 20) { fps = (frames * 1000) / (now - since); frames = 0; since = now; }
  ui.setStats({ fps, values: [{ id: 'sim', label: { de: 'Wasser', en: 'Water' }, value: 2.84 }, { id: 'sand', label: 'Sand', value: 0.61 }, { id: 'draw', label: { de: 'Bild', en: 'Picture' }, value: 5.2 }, { id: 'size', label: { de: 'Auflösung', en: 'Resolution' }, value: `${canvas.width} × ${canvas.height}` }] });
};
loop();
setInterval(() => ui.setBackdropLuminance(stage.luminance), 160);

const STEPS = [
  [0.02, { de: 'Grafikkarte wird vorbereitet', en: 'Preparing the graphics card' }], [0.15, { de: 'Sand wird aufgeschüttet', en: 'Heaping up the sand' }],
  [0.6, { de: 'Licht wird berechnet', en: 'Computing the light' }], [0.8, { de: 'Die ersten Wellen laufen ein', en: 'The first waves are coming in' }], [1, { de: 'Fertig', en: 'Ready' }],
] as const;
/** Plays the start the way the app does it. */
async function boot(pause = 700): Promise<void> {
  for (const [value, label] of STEPS) { ui.setProgress(value, label); await wait(pause); }
  await stage.play();
  await ui.enter();
}

const api = {
  stage, ui, settings, calls, scene, boot, openRing, STEPS, BACKDROPS,
  bg: async (name: BackdropName) => { await stage.show(BACKDROPS[name]); for (let i = 0; i < 12; i++) ui.setBackdropLuminance(stage.luminance); },
  lum: () => stage.luminance,
  allowSound: (on: boolean, delay = 0) => { soundAllowed = on; soundDelay = delay; },
};
lab.ready(api);
if (query.has('start') && !navigator.webdriver) void boot();
else if (!navigator.webdriver) void stage.play();

declare global { interface Window { uiLab?: typeof api } }
window.uiLab = api;
