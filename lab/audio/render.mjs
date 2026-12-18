#!/usr/bin/env node
/**
 * Renders lab scenes straight in node, about thirty times faster than real time.
 * Same DSP as the worklet, handy while tuning:
 *
 *   node lab/audio/render.mjs waterline,dune out-folder [seconds] [seed] [json mix or options]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { SCENES } from './beach.ts';
import { toScore } from './score.ts';
import { encodeWav } from './wav.ts';
import { SwashSynth } from '../../src/audio/dsp/synth.ts';
import { EVENT_SIZE, FRAME_SIZE } from '../../src/audio/protocol.ts';

const [names = 'waterline', out = 'shots/audio', seconds = '', seed = '1', extra = '{}'] = process.argv.slice(2);
const { mix, rate = 48000, ...options } = JSON.parse(extra);
mkdirSync(out, { recursive: true });

for (const name of names === 'all' ? Object.keys(SCENES) : names.split(',')) {
  const timeline = SCENES[name](seconds ? Number(seconds) : undefined, { seed: Number(seed), ...options });
  const score = toScore(timeline);
  const synth = new SwashSynth(rate, Number(seed) * 7919);
  if (mix) synth.setMix(mix);
  const blocks = Math.ceil((timeline.seconds * rate) / 128);
  const left = new Float32Array(blocks * 128);
  const right = new Float32Array(blocks * 128);
  const cost = new Float64Array(blocks);
  let f = 0;
  let e = 0;
  let rings = 0;
  let bursts = 0;
  for (let b = 0; b < blocks; b++) {
    const time = (b * 128) / rate;
    while (f < score.frameTimes.length && score.frameTimes[f] <= time) synth.setFrame(score.frames, f++ * FRAME_SIZE);
    while (e < score.eventTimes.length && score.eventTimes[e] <= time) synth.trigger(score.events, e++ * EVENT_SIZE);
    const t0 = performance.now();
    synth.render(left, right, b * 128);
    cost[b] = performance.now() - t0;
    rings = Math.max(rings, synth.ringCount);
    bursts = Math.max(bursts, synth.burstCount);
  }
  writeFileSync(join(out, `${name}.wav`), encodeWav(left, right, rate));
  const quantum = (128 / rate) * 1000;
  const sorted = cost.slice(400).sort();
  const mean = sorted.reduce((a, v) => a + v, 0) / sorted.length;
  const at = (q) => sorted[Math.floor(q * (sorted.length - 1))];
  console.log(`${name.padEnd(11)} ${timeline.seconds}s  load mean ${(100 * mean / quantum).toFixed(2)}%  p99 ${(100 * at(0.99) / quantum).toFixed(2)}%  max ${(100 * at(1) / quantum).toFixed(1)}%  (quantum ${quantum.toFixed(3)} ms, mean ${(mean * 1000).toFixed(1)} us)  rings<=${rings} bursts<=${bursts}`);
}
