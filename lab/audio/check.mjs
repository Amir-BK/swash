#!/usr/bin/env node
/**
 * Technical checks of the synthesis without a browser, about half a minute:
 *
 *   node lab/audio/check.mjs
 *
 * Exit code 1 if one fails. How close the sound comes to its targets is a separate matter, see
 * docs/notes/audio.md and sense.mjs.
 */
import { performance } from 'node:perf_hooks';
import { SwashSynth } from '../../src/audio/dsp/synth.ts';
import { EVENT_KINDS, EVENT_SIZE, FRAME_SIZE, packEvent, packFrame } from '../../src/audio/protocol.ts';
import { Random } from '../../src/audio/dsp/random.ts';
import { AudioBridge, ShoreMap } from '../../src/audio/bridge.ts';
import { DOMAIN } from '../../src/app/contracts.ts';
import { SCENES, SHOWCASE } from './beach.ts';
import { toScore } from './score.ts';

const BLOCK = 128;
const db = (v) => 20 * Math.log10(Math.max(v, 1e-12));
let failed = 0;
function report(name, ok, text) {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(20)} ${text}`);
}

/** Plays a score, calls `before(block, synth)` ahead of every block and returns audio and cost per block in ms. */
function play(score, seconds, { rate = 48000, mix, before, seed = 7 } = {}) {
  const synth = new SwashSynth(rate, seed);
  if (mix) synth.setMix(mix);
  const blocks = Math.ceil((seconds * rate) / BLOCK);
  const left = new Float32Array(blocks * BLOCK), right = new Float32Array(blocks * BLOCK), cost = new Float64Array(blocks);
  let f = 0, e = 0, rings = 0, bursts = 0;
  for (let b = 0; b < blocks; b++) {
    const time = (b * BLOCK) / rate;
    while (f < score.frameTimes.length && score.frameTimes[f] <= time) synth.setFrame(score.frames, f++ * FRAME_SIZE);
    while (e < score.eventTimes.length && score.eventTimes[e] <= time) synth.trigger(score.events, e++ * EVENT_SIZE);
    before?.(b, synth);
    const t = performance.now();
    synth.render(left, right, b * BLOCK);
    cost[b] = performance.now() - t;
    rings = Math.max(rings, synth.ringCount);
    bursts = Math.max(bursts, synth.burstCount);
  }
  return { left, right, cost, rings, bursts, rate, limiter: db(synth.takeLimiter()) };
}

function measure({ left, right, rate }, from = 0, to = Infinity) {
  const a = Math.floor(from * rate), z = Math.min(left.length, Math.floor(to * rate));
  let l = 0, r = 0, peak = 0, sumL = 0, sumR = 0, broken = 0;
  for (let n = a; n < z; n++) {
    const x = left[n], y = right[n];
    if (!Number.isFinite(x) || !Number.isFinite(y)) broken++;
    l += x * x; r += y * y; sumL += x; sumR += y;
    peak = Math.max(peak, Math.abs(x), Math.abs(y));
  }
  const n = Math.max(1, z - a);
  return { rms: 10 * Math.log10((l + r) / (2 * n) + 1e-24), left: 10 * Math.log10(l / n + 1e-24), right: 10 * Math.log10(r / n + 1e-24), peak: db(peak), dc: Math.max(Math.abs(sumL), Math.abs(sumR)) / n, broken };
}

/** Largest second difference relative to its own level within 10 ms. Gaussian noise stays below 6, a click is far above. */
function clickRatio({ left, right, rate }, from = 0.5) {
  const window = Math.round(0.01 * rate);
  let worst = 0, at = 0;
  for (const x of [left, right]) {
    const d = new Float64Array(x.length);
    for (let n = 2; n < x.length; n++) d[n] = x[n] - 2 * x[n - 1] + x[n - 2];
    let energy = 0;
    for (let n = 0; n < x.length; n++) {
      energy += d[n] * d[n] - (n >= window ? d[n - window] ** 2 : 0);
      const centre = n - (window >> 1);
      if (centre < from * rate) continue;
      const ratio = Math.abs(d[centre]) / Math.sqrt(Math.max(energy, 0) / window + 1e-14);
      if (ratio > worst) { worst = ratio; at = centre / rate; }
    }
  }
  return { worst, at };
}

const load = ({ cost, rate }, skip = 800) => {
  const sorted = cost.slice(skip).sort(), quantum = (BLOCK / rate) * 1000;
  return { mean: (100 * sorted.reduce((a, v) => a + v, 0)) / sorted.length / quantum, p99: (100 * sorted[Math.floor(0.99 * sorted.length)]) / quantum };
};
const percent = (v) => `${v.toFixed(2)} %`;

// Levels, balance, offset and headroom of the steady places.
for (const [name, low, high] of [['waterline', -27, -22], ['dune', -42, -36], ['underwater', -40, -33]]) {
  const out = play(toScore(SCENES[name](60)), 60), m = measure(out, 2);
  report(`level ${name}`, m.rms > low && m.rms < high && m.peak < -0.4 && m.dc < 1e-4 && Math.abs(m.left - m.right) < 1.5,
    `rms ${m.rms.toFixed(1)} dBFS (${low}..${high}), peak ${m.peak.toFixed(1)}, left-right ${(m.left - m.right).toFixed(2)} dB, offset ${m.dc.toExponential(1)}, load ${percent(load(out).mean)}`);
}

// Spinning, diving and flying with noise only: nothing may jump.
for (const name of ['turn', 'dive', 'swim', 'flight']) {
  const scene = SCENES[name](name === 'turn' ? 40 : undefined);
  const { worst, at } = clickRatio(play(toScore(scene), scene.seconds, { mix: { foam: 0, events: 0 } }));
  report(`clicks ${name}`, worst < 7, `largest jump ${worst.toFixed(1)} times the local level at ${at.toFixed(2)} s (noise: below 6)`);
}

// Every event kind sounds, at a sensible level and without clipping.
{
  const quiet = { surf: 0, foam: 0, bed: 0, wind: 0, underwater: 0 }, levels = [];
  for (const { name, at, event } of SHOWCASE) {
    const scene = SCENES.waterline(2.5, { calm: true });
    scene.events = [{ time: 0.7, event: { ...event, position: at } }];
    const out = play(toScore(scene), 2.5, { mix: quiet });
    levels.push([name, measure(out, 0.7).peak]);
  }
  const off = levels.filter(([, peak]) => !(peak > -36 && peak < -2));
  report('event levels', off.length === 0, off.length ? off.map(([n, p]) => `${n} ${p.toFixed(1)}`).join(', ') : `${levels.length} entries between ${Math.min(...levels.map((l) => l[1])).toFixed(1)} and ${Math.max(...levels.map((l) => l[1])).toFixed(1)} dBFS peak`);
}

// Dry sand running from a hand: 15 pieces a second merge into one stream, without clicks or pulsing,
// and patting stays clean (docs/notes/sand-in-hand.md, B3).
{
  const quiet = { surf: 0, foam: 0, bed: 0, wind: 0, underwater: 0 };
  const scene = SCENES.waterline(4, { calm: true });
  scene.events = [];
  for (let t = 0.5; t < 3.5; t += 1 / 15) scene.events.push({ time: t, event: { kind: 'trickle', energy: 0.85, size: 1.0, wetness: 0.01, position: { x: 0.25, y: 0, z: -0.7 } } });
  const out = play(toScore(scene), 4, { mix: quiet }), m = measure(out, 0.5);
  const { worst } = clickRatio(out, 0.6);
  // Envelope in 5 ms steps from 1 to 3.4 s; its 15 Hz part against its mean.
  const step = Math.round(0.005 * out.rate), env = [];
  for (let n = Math.round(1 * out.rate); n + step < 3.4 * out.rate; n += step) {
    let e = 0;
    for (let k = n; k < n + step; k++) e += out.left[k] ** 2 + out.right[k] ** 2;
    env.push(Math.sqrt(e / step));
  }
  const mean = env.reduce((a, v) => a + v, 0) / env.length;
  let re = 0, im = 0;
  env.forEach((v, i) => { const a = 2 * Math.PI * 15 * i * 0.005; re += (v - mean) * Math.cos(a); im += (v - mean) * Math.sin(a); });
  const pulse = (2 * Math.hypot(re, im)) / env.length / mean;
  report('trickle stream', m.peak <= -6 && worst < 7 && pulse < 0.2, `peak ${m.peak.toFixed(1)} dBFS (<= -6), largest jump ${worst.toFixed(1)} (< 7), 15 Hz pulsing ${(100 * pulse).toFixed(0)} % of the level (< 20 %)`);
  const pats = SCENES.waterline(3, { calm: true });
  pats.events = [0.5, 0.9, 1.3, 1.7].map((time, i) => ({ time, event: { kind: 'pat', energy: 0.5, size: 0.1, wetness: i % 2 ? 0.6 : 0.05, position: { x: 0.2, y: 0, z: -0.8 } } }));
  const po = play(toScore(pats), 3, { mix: quiet }), pm = measure(po, 0.4), pc = clickRatio(po, 0.45);
  // A pat is an impact: its onset measures like the others (a step on dry sand 6.8, a ball of sand 7.9, digging 9.1).
  report('pat', pm.peak <= -6 && pc.worst < 8, `peak ${pm.peak.toFixed(1)} dBFS (<= -6), largest jump ${pc.worst.toFixed(1)} (< 8, as other impacts)`);
}

// Everything at once: rough sea at the waterline and a hundred impacts per second.
{
  const scene = SCENES.waterline(20, { seaState: 1, wind: 14 }), rng = new Random(5), data = new Float32Array(EVENT_SIZE);
  const out = play(toScore(scene), 20, {
    before: (b, synth) => {
      if (b < 375 || rng.next() > 100 / 375) return;
      const kind = EVENT_KINDS[Math.floor(rng.next() * EVENT_KINDS.length)];
      packEvent({ kind, energy: rng.range(0.2, 1), size: rng.range(0.03, 1), wetness: rng.next(), position: { x: rng.range(-4, 4), y: 0, z: rng.range(-4, 2) } }, data);
      synth.trigger(data);
    },
  });
  const m = measure(out, 1), l = load(out);
  report('stress', l.mean < 8 && m.peak < -0.4 && !m.broken, `load ${percent(l.mean)} mean, ${percent(l.p99)} at 99 %, up to ${out.rings} rings and ${out.bursts} bursts, peak ${m.peak.toFixed(1)} dBFS, limiter ${out.limiter.toFixed(1)} dB`);
}

// Without frames the sound fades to nothing, and silence costs no more than sound (no denormal numbers).
{
  const scene = SCENES.waterline(6);
  const out = play(toScore(scene), 60);
  const tail = measure(out, 25, 60);
  const early = load({ ...out, cost: out.cost.slice(400, 2000) }, 0).mean, late = load({ ...out, cost: out.cost.slice(-8000) }, 0).mean;
  report('silence', tail.peak < -90 && late < early * 1.2 + 0.1, `${tail.peak.toFixed(0)} dBFS peak 19 s after the last frame, load ${percent(early)} before and ${percent(late)} at the end`);
}

// Garbage from outside must never reach the ears.
{
  const rng = new Random(11), frame = new Float32Array(FRAME_SIZE), event = new Float32Array(EVENT_SIZE);
  const odd = () => [NaN, Infinity, -Infinity, 1e30, -1e30, 0, -1, undefined][Math.floor(rng.next() * 8)];
  const vector = () => ({ x: odd(), y: odd(), z: odd() });
  const out = play(toScore(SCENES.waterline(10)), 10, {
    before: (b, synth) => {
      if (b % 40 === 0) {
        packFrame({ dt: odd(), position: vector(), forward: vector(), submersion: odd(), sectors: Array.from({ length: Math.floor(rng.next() * 10) }, () => ({ breaking: odd(), swash: odd(), foam: odd(), distance: odd() })), seaState: odd(), wind: odd(), shoreDistance: odd() }, frame);
        synth.setFrame(frame);
      }
      if (b % 25 === 0 && packEvent({ kind: rng.next() < 0.1 ? 'nonsense' : EVENT_KINDS[b % EVENT_KINDS.length], energy: odd(), size: odd(), wetness: odd(), position: vector() }, event)) synth.trigger(event);
    },
  });
  const m = measure(out);
  report('broken input', !m.broken && m.peak <= 0 && measure(out, 9).rms > -60, `${m.broken} invalid samples, peak ${m.peak.toFixed(1)} dBFS, still playing at ${measure(out, 9).rms.toFixed(1)} dBFS`);
}

// Other output rates sound the same.
{
  const levels = [44100, 48000, 96000].map((rate) => {
    const out = play(toScore(SCENES.waterline(40)), 40, { rate });
    return { rate, rms: measure(out, 1).rms, load: load(out).mean };
  });
  const spread = Math.max(...levels.map((l) => l.rms)) - Math.min(...levels.map((l) => l.rms));
  report('sample rates', spread < 1.5, levels.map((l) => `${l.rate / 1000} kHz ${l.rms.toFixed(1)} dBFS ${percent(l.load)}`).join(', '));
}

// The same seed gives the same sound, another seed another one.
{
  const scene = toScore(SCENES.waterline(3));
  const [a, b, c] = [1, 1, 2].map((seed) => play(scene, 3, { seed }).left);
  report('repeatable', a.every((v, i) => v === b[i]) && a.some((v, i) => v !== c[i]), 'identical per seed, different between seeds');
}

// The glue for the app: distance to the waterline from a baked island, tide, submersion and pause.
{
  // A round island of 20 m radius with the beach and seabed profiles of src/shaders/island.wgsl.
  const width = 512, origin = new Float32Array(width * width * 2);
  for (let j = 0; j < width; j++) {
    for (let i = 0; i < width; i++) {
      const x = ((i + 0.5) / width - 0.5) * DOMAIN, z = ((j + 0.5) / width - 0.5) * DOMAIN, d = 20 - Math.hypot(x, z);
      origin[(j * width + i) * 2] = d > 0 ? 1.05 * (1 - Math.exp((-0.118 * d) / 1.05)) : -0.1 * -d;
      origin[(j * width + i) * 2 + 1] = d;
    }
  }
  const shore = new ShoreMap(origin, width);
  // Where the profile reaches the raised or lowered sea.
  const up = (-1.05 / 0.118) * Math.log(1 - 0.5 / 1.05), down = -0.3 / 0.1;
  const cases = [[0, -15, 0, 5], [0, -25, 0, -5], [12, 9, 0, 5], [0, -15, 0.5, 5 - up], [0, -15, -0.3, 5 - down]];
  const worst = Math.max(...cases.map(([x, z, level, want]) => Math.abs(shore.at(x, z, level) - want)));
  const frames = [], calls = [];
  const engine = { update: (f) => frames.push(structuredClone(f)), suspend: async () => calls.push('suspend'), resume: async () => calls.push('resume') };
  const bridge = new AudioBridge(engine);
  bridge.shore = shore;
  const sectors = Array.from({ length: 8 }, () => ({ breaking: 0.1, swash: 0.2, foam: 0.3, distance: 6 }));
  const hear = (y, extra = {}) => bridge.update({ dt: 1 / 60, position: { x: 0, y, z: -15 }, forward: { x: 0, y: 0, z: -1 }, sectors, swellHeight: 0.42, wind: 3.2, seaLevel: 0, ...extra });
  hear(1.7); hear(-0.5); hear(-0.1, { submersion: 0.3, shoreDistance: -2 }); hear(1.7, { paused: true }); hear(1.7, { paused: true }); hear(1.7);
  const [dry, under, told] = frames;
  const ok = worst < 0.25 && frames.length === 4 && dry.submersion === 0 && under.submersion === 1 && told.submersion === 0.3 && told.shoreDistance === -2
    && Math.abs(dry.shoreDistance - 5) < 0.25 && dry.seaState === 0.42 && dry.sectors.length === 8 && calls.join() === 'suspend,resume';
  report('bridge', ok, `shore distance off by at most ${worst.toFixed(2)} m with tide, submersion ${dry.submersion}/${under.submersion}/${told.submersion}, ${frames.length} of 6 frames sent, ${calls.join(' then ')}`);
}

console.log(failed ? `${failed} checks failed` : 'all checks passed');
process.exitCode = failed ? 1 : 0;
