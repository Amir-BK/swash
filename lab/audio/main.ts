/**
 * Listening room for the sound engine: plays a synthetic beach live, fires
 * single events and renders scenes to WAV through the real worklet.
 *
 *   node tools/shot.mjs --url lab/audio/ --script lab/audio/record.mjs [--scenes waterline,dune] [--seconds 60]
 */
import { AudioEngine } from '../../src/audio/engine.ts';
import { DEFAULT_MIX, MIX_KEYS, type AudioMeter, type AudioMix } from '../../src/audio/protocol.ts';
import { SCENES, SHOWCASE, type SceneName, type Timeline } from './beach.ts';
import { renderScene, type RenderOptions } from './offline.ts';
import { encodeWav } from './wav.ts';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const engine = new AudioEngine({ seed: 1 });
const mix: AudioMix = { ...DEFAULT_MIX };
let scene: { name: SceneName; timeline: Timeline; start: number; frame: number; event: number } | undefined;
let yaw = 0;
let meter: AudioMeter | undefined;
engine.onmeter = (m) => { meter = m; };
engine.onstatechange = () => describe();

// --- Playback -----------------------------------------------------------------

async function play(name: SceneName): Promise<void> {
  await engine.unlock();
  engine.setMetering(true);
  watch();
  scene = { name, timeline: SCENES[name](undefined, { seed: (Math.random() * 1e6) | 0 }), start: performance.now() / 1000, frame: 0, event: 0 };
  for (const b of $('scenes').children) b.setAttribute('aria-pressed', String(b.textContent === name));
}

function fire(name: string): void {
  const entry = SHOWCASE.find((e) => e.name === name);
  if (!entry) throw new Error(`No event called "${name}"`);
  const ear = scene?.timeline.frames[scene.frame]?.frame.position ?? { x: 0, y: 1.7, z: 0 };
  engine.trigger({ ...entry.event, position: { x: ear.x + entry.at.x, y: ear.y - 1.7 + entry.at.y, z: ear.z + entry.at.z } });
}

function advance(now: number): void {
  if (!scene) return;
  const { timeline } = scene;
  let t = now - scene.start;
  if (t >= timeline.seconds) {
    scene.start = now;
    scene.frame = scene.event = 0;
    t = 0;
  }
  while (scene.frame < timeline.frames.length - 1 && timeline.frames[scene.frame + 1].time <= t) scene.frame++;
  const { frame } = timeline.frames[scene.frame];
  const c = Math.cos((yaw * Math.PI) / 180), s = Math.sin((yaw * Math.PI) / 180);
  const f = frame.forward;
  engine.update({ ...frame, forward: { x: c * f.x - s * f.z, y: f.y, z: s * f.x + c * f.z } });
  while (scene.event < timeline.events.length && timeline.events[scene.event].time <= t) engine.trigger(timeline.events[scene.event++].event);
  history.push({
    breaking: frame.sectors.reduce((a, v) => a + v.breaking, 0),
    swash: frame.sectors.reduce((a, v) => a + v.swash, 0),
    foam: frame.sectors.reduce((a, v) => a + v.foam, 0),
    level: meter ? Math.max(0, 1 + (20 * Math.log10(Math.hypot(meter.left, meter.right) / Math.SQRT2 + 1e-9)) / 60) : 0,
  });
}

// --- Pictures ------------------------------------------------------------------

const SPAN = 24;
const COLUMNS = SPAN * 60;
const CURVES = [
  { key: 'breaking', color: '#58b8d8', label: 'breaking', scale: 1 / 40 },
  { key: 'swash', color: '#e0a458', label: 'swash', scale: 1 / 10 },
  { key: 'foam', color: '#9d8fe0', label: 'foam', scale: 1 / 14 },
  { key: 'level', color: '#dfe8ec', label: 'loudness, 60 dB range', scale: 1 },
] as const;
const history: { breaking: number; swash: number; foam: number; level: number }[] = [];
const spectrum = $<HTMLCanvasElement>('spectrum');
const energy = $<HTMLCanvasElement>('energy');
spectrum.width = energy.width = COLUMNS;
spectrum.height = 420;
energy.height = 150;
const picture = spectrum.getContext('2d')!;
const graph = energy.getContext('2d')!;
const column = picture.createImageData(1, spectrum.height);
let analyser: AnalyserNode | undefined;
let bins = new Float32Array(0);
let at = 0;

function watch(): void {
  const { output } = engine;
  if (analyser || !output) return;
  analyser = output.context.createAnalyser();
  analyser.fftSize = 4096;
  analyser.smoothingTimeConstant = 0;
  bins = new Float32Array(analyser.frequencyBinCount);
  output.connect(analyser);
}

function drawSpectrum(): void {
  if (!analyser) return;
  analyser.getFloatFrequencyData(bins);
  const { data, height } = column;
  const perBin = analyser.context.sampleRate / analyser.fftSize;
  for (let y = 0; y < height; y++) {
    const hz = 40 * 500 ** (1 - y / height);
    const b = hz / perBin, i = Math.min(bins.length - 2, b | 0);
    // Six decibels per octave lift keep the dark top end visible.
    const db = bins[i] + (bins[i + 1] - bins[i]) * (b - i) + 6 * Math.log2(hz / 1000);
    const v = Math.min(1, Math.max(0, (db + 105) / 60));
    data[y * 4] = 255 * v ** 2.6;
    data[y * 4 + 1] = 235 * v ** 1.25;
    data[y * 4 + 2] = 34 + 200 * v ** 0.8;
    data[y * 4 + 3] = 255;
  }
  picture.putImageData(column, at, 0);
  at = (at + 1) % COLUMNS;
  picture.fillStyle = '#0c1317';
  picture.fillRect(at, 0, 6, height);
}

function drawEnergy(): void {
  if (history.length > COLUMNS) history.splice(0, history.length - COLUMNS);
  graph.clearRect(0, 0, energy.width, energy.height);
  for (const { key, color, scale } of CURVES) {
    graph.beginPath();
    history.forEach((h, x) => graph.lineTo(COLUMNS - history.length + x, energy.height - 4 - (energy.height - 8) * Math.min(1, h[key] * scale)));
    graph.strokeStyle = color;
    graph.lineWidth = key === 'level' ? 2 : 1.5;
    graph.stroke();
  }
}

function describe(): void {
  const db = (v: number): string => `${(20 * Math.log10(v + 1e-9)).toFixed(0)} dB`;
  $('status').textContent = engine.state === 'failed' ? `No sound: ${engine.error?.message}`
    : engine.state === 'locked' ? 'Press a place to listen.'
      : meter ? `${engine.state}, L ${db(meter.left)}, R ${db(meter.right)}, peak ${db(meter.peak)}, limiter ${db(meter.limiter)}, ${meter.rings} bubbles` : engine.state;
}

function tick(): void {
  requestAnimationFrame(tick);
  advance(performance.now() / 1000);
  drawSpectrum();
  drawEnergy();
  describe();
}

// --- Controls --------------------------------------------------------------------

function button(parent: string, text: string, action: () => void): void {
  const b = document.createElement('button');
  b.textContent = text;
  b.onclick = action;
  $(parent).append(b);
}

function slider(parent: string, text: string, range: [min: number, max: number, step: number], value: number, change: (v: number) => void): void {
  const label = document.createElement('label');
  const input = document.createElement('input');
  const output = document.createElement('output');
  Object.assign(input, { type: 'range', min: String(range[0]), max: String(range[1]), step: String(range[2]), value: String(value) });
  output.textContent = String(value);
  input.oninput = () => { output.textContent = input.value; change(Number(input.value)); };
  label.append(text, input, output);
  $(parent).append(label);
}

/** Renders offline and offers the result as a download, which the step script picks up. */
async function render(name: SceneName, options: RenderOptions = {}): Promise<{ load: number; seconds: number; peak: number }> {
  const { buffer, load, seconds } = await renderScene(name, options);
  const left = buffer.getChannelData(0), right = buffer.getChannelData(1);
  let peak = 0;
  for (let i = 0; i < left.length; i++) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([encodeWav(left, right, buffer.sampleRate) as BlobPart], { type: 'audio/wav' }));
  link.download = `${name}.wav`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  return { load, seconds, peak };
}

const scenes = Object.keys(SCENES) as SceneName[];
for (const name of scenes) button('scenes', name, () => void play(name));
for (const { name } of SHOWCASE) button('events', name, () => fire(name));
for (const key of MIX_KEYS) slider('mix', key, [0, 3, 0.05], 1, (v) => { mix[key] = v; engine.setMix(mix); });
slider('listener', 'turn', [-180, 180, 1], 0, (v) => { yaw = v; });
slider('listener', 'volume', [0, 1, 0.01], 0.8, (v) => engine.setVolume(v));
let muted = false;
button('engine', 'Mute', () => engine.setMuted((muted = !muted)));
button('engine', 'Pause', () => void engine.suspend());
button('engine', 'Resume', () => void engine.resume());
button('engine', 'Save scene as WAV', () => void render(scene?.name ?? 'waterline', { mix }));
$('legend').innerHTML = CURVES.map((c) => `<span><i style="background:${c.color}"></i>${c.label}</span>`).join('');

requestAnimationFrame(tick);
window.lab = { engine, play, fire, render, scenes, stop: () => { scene = undefined; }, meter: () => meter };
window.__ready = true;
