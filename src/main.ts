/**
 * The page: start screen and glass interface, the beach, the visitor's controls and the sound.
 *
 * Address flags:
 *   ?quality=low|medium|high|ultra  quality for this visit instead of the setting, for tests.
 *   ?ui  ?ui=0                      with or without the interface (start screen, dock, tool ring, notes).
 *                                   Default with, except under automation (navigator.webdriver).
 *   ?scene=beach|lagoon             the place for this visit instead of the setting (world/scenes).
 *   ?lang=de|en                     language of the interface for this visit. Otherwise English, or the language the
 *                                   visitor chose in the switch of the settings or the pause menu, which is remembered.
 *   ?still                          no controls: the camera stays where it is put.
 *   ?cursor=0                       controls without the cursor of the hands.
 *   ?ego=0                          the mouse as a pointer that looks around with the right button held, instead of
 *                                   the ego controls (a click captures the mouse, moving it looks around).
 *   ?lock=play                      the captured mouse is only acted out inside the page, as always under automation:
 *                                   tests must never take the real mouse. See src/app/controls/input/lock.ts.
 * Under automation the page thus shows the bare scene, and the camera holds the start view until a script
 * sends real input (a key of the controls, a press, the wheel, a mouse move over the picture) or calls
 * swash.pin(false). swash.look() holds it at another view in the same way. window.__ready says that the
 * scene runs; with the interface window.__entered follows once the start screen has gone. A click into the picture
 * captures the mouse (acted out, see ?lock=play), Escape gives it back and brings up the pause menu.
 */
import { App, type LoadStage } from './app/App.ts';
import { BRUSHES, INPUT_MAP, inputMap, toolById, type ToolId } from './app/controls/index.ts';
import { beginLoad, endLoad, unfinishedLoad } from './app/loadGuard.ts';
import { playPointerLock, requestLock } from './app/controls/input/lock.ts';
import type { QualityName } from './app/quality.ts';
import { Settings, type Text } from './app/settings.ts';
import { usePlace } from './app/sun.ts';
import { AudioEngine } from './audio/engine.ts';
import { usualDevice } from './ui/inputs.ts';
import { Ui, type DebugSnapshot, type StatsFrame } from './ui/Ui.ts';
import { sceneById } from './world/scenes/index.ts';

declare global { interface Window { __ready?: boolean; __entered?: boolean; swash?: unknown } }

const STAGES: Record<LoadStage, Text> = {
  gpu: { de: 'Grafikkarte wird vorbereitet', en: 'Preparing the graphics card' },
  world: { de: 'Sand wird aufgeschüttet', en: 'Heaping up the sand' },
  shaders: { de: 'Licht wird berechnet', en: 'Computing the light' },
  waves: { de: 'Die ersten Wellen laufen ein', en: 'The first waves are coming in' },
};

const query = new URLSearchParams(location.search);
const automated = navigator.webdriver === true;
// Before anything asks for the lock: under automation it is only acted out.
if (automated || query.get('lock') === 'play') playPointerLock();
// Ego controls wherever there is a mouse; a touch screen alone keeps its gestures.
const ego = query.get('ego') !== '0' && matchMedia('(any-pointer: fine)').matches;
const asked = query.get('ui');
const withUi = asked === null ? !automated : asked !== '0' && asked !== 'false';
const language = query.get('lang');
const canvas = document.querySelector<HTMLCanvasElement>('#view')!;
const settings = new Settings();
// The place is built once per page; another one loads the page anew, without an address that names this one.
const scene = sceneById(query.get('scene') ?? settings.get('scene'));
// The settings show the place as it is, stored or not: picking the stored one again leaves this one.
settings.hold('scene', scene.id);
const weatherParam = query.get('weather');
if (weatherParam) settings.hold('weather', weatherParam);
// Sun and moon run as they do there, for the picture and the interface alike.
usePlace(scene.sky);
// Silent until a gesture unlocks it, see enableSound.
const audio = new AudioEngine();
let beach: App | null = null;

const ui = withUi ? new Ui({
  root: document.body, settings, help: INPUT_MAP, language: language === 'de' || language === 'en' ? language : undefined,
  actions: {
    photo: async () => {
      const blob = await beach?.photo();
      if (!blob) throw new Error('the picture could not be read');
      return blob;
    },
    resetBeach: () => beach?.reset(),
    enableSound: () => audio.unlock().then(() => audio.state !== 'failed'),
    // The error screens reload by choice: the load before counts as left, not as crashed.
    reload: () => { endLoad(); location.reload(); },
  },
}) : null;

// Another place loads after a few seconds, which leaves time to stay: what was built in the sand would be lost.
const LEAVE_AFTER = 4000;
let leaving = 0;
settings.on('scene', () => {
  clearTimeout(leaving);
  const next = sceneById(settings.get('scene'));
  if (next.id === scene.id) return;
  const url = new URL(location.href);
  url.searchParams.delete('scene');
  if (!ui) { location.replace(url); return; }
  ui.toast({ de: `${next.name.de} lädt gleich, Gebautes im Sand bleibt hier zurück.`, en: `${next.name.en} is about to load; what you built in the sand stays behind.` }, {
    duration: LEAVE_AFTER,
    action: { label: { de: 'Hierbleiben', en: 'Stay' }, run: () => settings.set('scene', scene.id) },
  });
  leaving = window.setTimeout(() => location.replace(url), LEAVE_AFTER);
});

// A load that never finished took the browser or the graphics driver down with it (app/loadGuard.ts): this time
// Swash says so and waits for a click, rather than run into the same crash again. Not under automation.
const guarded = ui !== null && !automated;
let app: App | null = null;
if (guarded && unfinishedLoad()) ui.showTrouble('crashed');
else {
  if (guarded) beginLoad();
  app = await App.create(canvas, {
    settings, scene, quality: (query.get('quality') as QualityName | null) ?? undefined,
    onProgress: (fraction, stage) => ui?.setProgress(fraction, STAGES[stage]),
  }).catch((error: unknown) => {
    // Without the interface the error stays uncaught, so tests see it.
    if (!ui) throw error;
    endLoad();
    console.error('[swash]', error);
    ui.showTrouble(error);
    return null;
  });
}
if (app) await run(app, ui);

async function run(app: App, ui: Ui | null): Promise<void> {
  beach = app;
  window.swash = Object.assign(app.debug, { ui });
  void app.gpu.device.lost.then((info) => {
    if (info.reason === 'destroyed') return;
    console.error('[gpu] device lost:', info.message);
    ui?.showTrouble('device-lost', info.message);
  });
  app.hear(audio);
  // The interface asks for the sound at the first gesture; without it any gesture starts it.
  if (!ui) for (const type of ['pointerdown', 'keydown'] as const) addEventListener(type, () => void audio.unlock(), { capture: true });

  const controls = query.has('still') ? null : app.drive({
    events: ui ? { toolMenu: (request) => ui.toolRing.open(request), toolChange: (tool) => sizeHint(ui, tool), spawnMenu: (request) => spawnMenu(app, ui, request), undoSpawn: () => undoSpawn(app, ui) } : {},
    pinned: automated && !ui,
    cursor: query.get('cursor') !== '0',
    ego,
  });
  let starting = ui !== null;
  if (ui) {
    // The tool ring holds the controls by itself, the settings and the start screen do it here.
    app.lock = () => starting || ui.isOpen || ui.isPaused || ui.isDebugOpen;
    ui.attachCamera(app.photoMode);
    ui.attachDebug({
      strike: () => { (app.debug.strike as () => number)(); },
      setWeather: (w) => { settings.set('weather', w); },
      setTime: (hour) => { settings.set('time', hour); },
      togglePause: () => { app.paused = !app.paused; },
      rearrangeClouds: () => { app.view.formations.rearrange(); },
      resetBeach: () => { app.reset(); },
      toggleStats: () => { settings.set('stats', !settings.get('stats')); },
      toggleAdaptive: () => { settings.set('dynamicResolution', !settings.get('dynamicResolution')); },
      toggleGod: () => { settings.set('god', !settings.get('god')); },
    });
    if (controls?.ego) {
      ui.attachPlay({
        captured: () => document.pointerLockElement === canvas,
        capture: () => requestLock(canvas),
        paused: (on) => app.rest(on),
      });
    } else ui.setHelp(inputMap(false));
    // A press into the scene puts the settings away; that press does nothing else. In the pause menu it goes on.
    canvas.addEventListener('pointerdown', () => {
      if (ui.isDebugOpen) ui.closeDebug();
      else if (ui.isOpen) ui.close();
      else if (ui.isPaused) void requestLock(canvas);
    });
    settings.on('quality', () => ui.toast({ de: 'Die Qualität gilt ab dem nächsten Laden der Seite.', en: 'The quality takes effect the next time the page loads.' }));
    // Track rolling frame intervals for the sparkline and 1% low FPS.
    const frameTimes: number[] = [];
    let lastFrameAt = performance.now();
    app.onFrame = () => {
      const now = performance.now();
      const dtMs = now - lastFrameAt;
      lastFrameAt = now;
      if (dtMs > 0 && dtMs < 500) {
        frameTimes.push(dtMs);
        if (frameTimes.length > 60) frameTimes.shift();
      }
    };
    // Fed while hidden as well, so that T and ~ show current values at once.
    let frames = app.frames, since = performance.now();
    setInterval(() => {
      const now = performance.now();
      const count = app.frames - frames;
      const elapsed = Math.max(1, now - since);
      const stats = readout(app, count, elapsed);
      ui.setStats(stats);
      ui.setDebug(debugSnapshot(app, settings, stats, frameTimes));
      frames = app.frames;
      since = now;
    }, 250);
  }

  app.start();
  window.__ready = true;
  if (!ui) return;
  // The visitor rises from the sand while the dark water runs off, and the hands wait until it has gone.
  controls?.intro();
  await ui.enter();
  // The first seconds of the running scene are behind it as well.
  endLoad();
  starting = false;
  window.__entered = true;
}

/** Weight as the spawn menu shows it: grams below a kilo, kilos, tonnes from one. */
function weight(kg: number): Text {
  const say = (value: number, digits: number, unit: string): Text => {
    const en = `${value.toFixed(digits)} ${unit}`;
    return { en, de: en.replace('.', ',') };
  };
  if (kg < 1) return say(Math.round(kg * 20) * 50, 0, 'g');
  if (kg < 10) return say(kg, 1, 'kg');
  if (kg < 1000) return say(Math.round(kg / (kg < 100 ? 1 : 10)) * (kg < 100 ? 1 : 10), 0, 'kg');
  return say(kg / 1000, 1, 't');
}

let toldHeavy = false;
const UNDO = 'undo';
/** A turn back, on the 32 unit grid of the ring. */
const UNDO_ICON = '<svg viewBox="0 0 32 32"><path d="M11.4 8.6L6.6 13.4l4.8 4.8"/><path d="M7 13.4h11.6a6.6 6.6 0 0 1 0 13.2h-5.2"/></svg>';

/** Key Z and the last entry of the spawn menu: the stone brought last goes again. */
function undoSpawn(app: App, ui: Ui): void {
  if (!app.undoSpawn()) ui.toast({ de: 'Kein herbeigeholter Stein mehr da.', en: 'No stone brought with B is left.' });
}

/**
 * The spawn menu (key B, src/app/spawn.ts): the stones on the ring, each with its weight; the one picked plops down in
 * front of the visitor. A first one too heavy to lift says once how god mode lifts it. The last entry, while there is
 * a spawned stone, takes the last one away again, as Z does.
 */
/** Brush tools already told about this visit: the first time one is taken, a line says how to set its size. */
const sized = new Set<ToolId>();
function sizeHint(ui: Ui, tool: ToolId): void {
  if (!BRUSHES.has(tool) || sized.has(tool) || usualDevice() === 'touch') return;
  sized.add(tool);
  const { label } = toolById(tool);
  ui.toast({ de: `${label.de}: Mausrad oder + und − ändern die Größe`, en: `${label.en}: the wheel or + and − set the size` });
}

function spawnMenu(app: App, ui: Ui, request: { x: number; y: number; key: string; onClose(): void }): void {
  const items = app.spawns;
  ui.toolRing.open({
    x: request.x, y: request.y, key: request.key, title: { de: 'Steine', en: 'Stones' },
    tools: [
      ...items.map((item) => {
        const w = weight(item.mass);
        return { id: item.id, icon: item.icon, label: { de: `${item.label.de}\n${w.de}`, en: `${item.label.en}\n${w.en}` } };
      }),
      // Taking back the last one, while there is one.
      ...(app.spawned ? [{ id: UNDO, icon: UNDO_ICON, label: { de: 'Letzten\nentfernen', en: 'Remove\nlast one' } }] : []),
    ],
    onPick: (id) => {
      if (id === UNDO) { undoSpawn(app, ui); return; }
      if (app.spawn(id) < 0) {
        ui.toast({ de: 'Kein Platz für noch einen Stein dieser Art. Z entfernt den letzten, „Strand zurücksetzen“ alle.', en: 'No room for another stone of this kind. Z removes the last one, Reset beach all of them.' }, { duration: 5000 });
        return;
      }
      const item = items.find((i) => i.id === id);
      if (item && !item.liftable && !settings.get('god') && !toldHeavy) {
        toldHeavy = true;
        ui.toast({ de: 'Zu schwer zum Heben. Der Gottmodus unter Steuerung (X) hebt jeden Stein.', en: 'Too heavy to lift. God mode under Controls (X) lifts any stone.' }, { duration: 5000 });
      }
    },
    onClose: () => request.onClose(),
  });
}

/**
 * What the read-out of the timings shows, from `count` frames in the last `ms`: frame rate and time, and the
 * display's rate once the adaptive resolution has seen it (resolution.ts); GPU time, split into simulation and
 * picture by the passes in App.gpuSplit; main thread time; the internal resolution; and the adaptive resolution with
 * the target frame rate as set. Where the display is slower than that, the display's rate is what it holds.
 */
function readout(app: App, count: number, ms: number): StatsFrame {
  const gpu = app.gpuTime;
  const split = app.gpuSplit;
  const { width, height } = app.view.pixels;
  const percent = Math.round(app.view.scale * 100);
  const governor = app.governor;
  const hz = governor.refresh > 0 ? Math.round(1000 / governor.refresh) : 0;
  const target = governor.target;
  return {
    fps: (count * 1000) / ms,
    interval: count > 0 ? ms / count : undefined,
    display: hz ? { de: `Monitor ${hz} Hz`, en: `display ${hz} Hz` } : '',
    values: [
      { id: 'gpu', label: 'GPU', value: gpu ?? '–' },
      { id: 'simulation', label: { de: 'Simulation', en: 'simulation' }, value: split?.simulation ?? '–', part: true },
      { id: 'picture', label: { de: 'Bild', en: 'picture' }, value: split?.picture ?? '–', part: true },
      { id: 'cpu', label: 'CPU', value: app.frameCpu },
      { id: 'size', label: { de: 'Auflösung', en: 'Resolution' }, value: { de: `${percent} %`, en: `${percent}%` }, detail: `${width} × ${height}` },
      {
        id: 'adapt', label: { de: 'Anpassung', en: 'Adaptive' }, value: governor.enabled ? { de: 'an', en: 'on' } : { de: 'aus', en: 'off' },
        detail: !governor.enabled ? '' : target > 0 ? { de: `Ziel ${target} fps`, en: `target ${target} fps` } : { de: 'Ziel Monitor', en: 'target display' },
      },
    ],
  };
}

function debugSnapshot(app: App, s: Settings, stats: StatsFrame, historyMs: readonly number[]): DebugSnapshot {
  const split = app.gpuSplit;
  const { width, height } = app.view.pixels;
  const governor = app.governor;
  const storm = app.view.storm;
  const passes: { name: string; ms: number }[] = [];
  const rawPasses = app.passTimes;
  if (rawPasses) {
    for (const [name, ms] of rawPasses) passes.push({ name, ms });
    passes.sort((a, b) => b.ms - a.ms);
  }
  let low1Fps = stats.fps;
  if (historyMs.length >= 5) {
    const sorted = [...historyMs].sort((a, b) => b - a);
    const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.02))];
    if (p99 > 0) low1Fps = 1000 / p99;
  }
  return {
    fps: stats.fps,
    low1Fps,
    intervalMs: stats.interval ?? (stats.fps > 0 ? 1000 / stats.fps : 0),
    gpuMs: app.gpuTime,
    simMs: split?.simulation,
    picMs: split?.picture,
    cpuMs: app.frameCpu,
    width,
    height,
    scalePct: Math.round(app.view.scale * 100),
    waterSteps: app.world.water.steps,
    sprayAlive: app.view.spray.alive,
    physicsBodies: app.physics.bodyCount,
    physicsAwake: app.physics.activeCount,
    cloudStatus: app.view.formations.status,
    weather: s.get('weather'),
    overcast: storm.overcast,
    rain: storm.rain,
    wetness: storm.wetness,
    gust: storm.gust,
    flashLux: storm.flashLux,
    paused: app.paused,
    adaptive: governor.enabled,
    statsShown: s.get('stats'),
    god: s.get('god'),
    passes,
    historyMs,
    displayHz: governor.refresh > 0 ? Math.round(1000 / governor.refresh) : 0,
  };
}
