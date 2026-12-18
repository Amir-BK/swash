/**
 * Listens to the real simulation instead of the synthetic beach: records the surf
 * features at a few places, renders them offline and compares level and dynamics
 * with the targets in docs/notes/audio.md. Run it after changes to the
 * surf or to SurfSense, and correct INPUT in src/audio/dsp/surf.ts if needed.
 *
 *   node tools/shot.mjs --url "/?quality=medium" --script lab/audio/sense.mjs --seconds 60 --dir shots/audio
 *
 * --places edge,dune   only some places
 * --set '{"swellHeight":0.8}'   settings to apply first
 * --prefix rough-   put in front of the file names
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { SwashSynth } from '../../src/audio/dsp/synth.ts';
import { FRAME_SIZE, packFrame } from '../../src/audio/protocol.ts';
import { encodeWav } from './wav.ts';

const RATE = 48000;
const BLOCK = 128;
/** Listener, distance to the waterline (negative over water) and the target level there. */
const PLACES = {
  edge: { at: [-4, 1.7, -2], shore: 1.5, target: { rms: -24.7, quiet: -33.3, median: -27.2, loud: -21.1 } },
  beach: { at: [-4, 1.7, 1.5], shore: 5 },
  dune: { at: [1, 3, 9.5], shore: 10.5, target: { rms: -39.2, quiet: -46.6, median: -41.1, loud: -35.9 } },
  water: { at: [-4, 1, -6], shore: -2.5 },
};

export default async ({ page, log, args }) => {
  const seconds = Number(args.seconds ?? 60);
  const dir = resolve(String(args.dir ?? 'shots/audio'));
  const prefix = args.prefix ?? '';
  const settings = args.set ? JSON.parse(args.set) : {};
  await mkdir(dir, { recursive: true });
  // The swell needs a while to build up after the start or a change.
  const { wind, sea } = await page.evaluate(async (values) => {
    const { app, set } = window.swash;
    app.frozen = true;
    set(values);
    for (let i = 0; i < 30; i++) { app.world.advance(2); await app.gpu.device.queue.onSubmittedWorkDone(); }
    return { wind: app.settings.get('wind'), sea: app.settings.get('swellHeight') };
  }, settings);
  log('place      feature sums p5 / p50 / p95: breaking, swash, foam        rms    10 %   50 %   90 %   peak   limiter  (dBFS)');
  for (const name of String(args.places ?? Object.keys(PLACES).join(',')).split(',')) {
    const place = PLACES[name];
    const frames = await page.evaluate(record, [place.at, seconds]);
    const { left, right, limiter } = render(frames, place, wind, sea);
    await writeFile(`${dir}/${prefix}sense-${name}.wav`, encodeWav(left, right, RATE));
    const sums = [0, 1, 2].map((k) => {
      const v = frames.map((f) => f.reduce((a, s) => a + s[k], 0)).sort((a, b) => a - b);
      return [0.05, 0.5, 0.95].map((p) => v[Math.floor(p * (v.length - 1))].toFixed(1)).join('/');
    });
    const m = measure(left, right);
    const line = (v) => [v.rms, v.quiet, v.median, v.loud].map((x) => x.toFixed(1).padStart(7)).join('');
    log(`${(prefix + name).padEnd(11)}${sums.map((s) => s.padEnd(17)).join('')}${line(m).padStart(40)}${m.peak.toFixed(1).padStart(7)}${limiter.toFixed(1).padStart(8)}`);
    if (place.target) log(`${'  target'.padEnd(62)}${line(place.target).padStart(40)}`);
  }
};

/** Runs in the page: steps the world without drawing and reads the sectors back. */
async function record([at, seconds]) {
  const { app } = window.swash;
  app.frozen = true;
  app.view.camera.position.set(...at);
  const { device } = app.gpu;
  const frames = [];
  for (let i = 0; i < seconds * 60; i++) {
    const enc = device.createCommandEncoder();
    app.world.step(enc, 1 / 60);
    const listen = app.surf.encode(enc, app.world.water.textures, app.view.camera.position);
    device.queue.submit([enc.finish()]);
    listen();
    if (i % 4 === 3) await device.queue.onSubmittedWorkDone();
    frames.push(app.surf.sectors.map((s) => [s.breaking, s.swash, s.foam, s.distance]));
  }
  return frames.slice(30);
}

function render(frames, place, wind, seaState) {
  const synth = new SwashSynth(RATE, 1);
  const blocks = Math.floor(((frames.length / 60) * RATE) / BLOCK);
  const left = new Float32Array(blocks * BLOCK), right = new Float32Array(blocks * BLOCK), data = new Float32Array(FRAME_SIZE);
  const [x, y, z] = place.at;
  for (let b = 0, f = 0; b < blocks; b++) {
    const t = (b * BLOCK) / RATE;
    for (; f < frames.length && f / 60 <= t; f++) {
      const yaw = 0.35 * Math.sin(t * 0.2) - Math.PI / 2;
      packFrame({
        dt: 1 / 60, position: { x, y, z }, forward: { x: Math.cos(yaw), y: -0.1, z: Math.sin(yaw) }, submersion: 0,
        sectors: frames[f].map(([breaking, swash, foam, distance]) => ({ breaking, swash, foam, distance })),
        seaState, wind, shoreDistance: place.shore,
      }, data);
      synth.setFrame(data);
    }
    synth.render(left, right, b * BLOCK);
  }
  return { left, right, limiter: 20 * Math.log10(synth.takeLimiter()) };
}

/** Level, and the spread of the loudness in windows of 0.1 s. */
function measure(left, right) {
  const skip = RATE, window = Math.round(0.1 * RATE), levels = [];
  let total = 0, peak = 0;
  for (let i = skip; i + window <= left.length; i += window) {
    let e = 0;
    for (let n = i; n < i + window; n++) { e += left[n] ** 2 + right[n] ** 2; peak = Math.max(peak, Math.abs(left[n]), Math.abs(right[n])); }
    levels.push(e / (2 * window));
    total += e / (2 * window);
  }
  const db = (p) => 10 * Math.log10(p + 1e-12);
  levels.sort((a, b) => a - b);
  const at = (p) => db(levels[Math.floor(p * (levels.length - 1))]);
  return { rms: db(total / levels.length), quiet: at(0.1), median: at(0.5), loud: at(0.9), peak: 2 * db(peak) };
}
