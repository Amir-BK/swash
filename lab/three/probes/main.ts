/**
 * Runs every probe and prints one line per claim. `?only=2` or `?only=2,4` selects chapters.
 *   node tools/shot.mjs --url "lab/three/probes/"
 */
import '../one-three.ts';
import { NoToneMapping, WebGPURenderer } from 'three/webgpu';
import { createLab } from '../../harness.ts';
import { Check, type Probe } from './kit.ts';
import { probes as p01 } from './p01-renderer.ts';
import { probes as p02 } from './p02-textures.ts';
import { probes as p03 } from './p03-wgsl.ts';
import { probes as p04 } from './p04-framegraph.ts';
import { probes as p05 } from './p05-instancing.ts';
import { probes as p06 } from './p06-heightmap.ts';
import { probes as p07 } from './p07-shadow.ts';
import { probes as p08 } from './p08-temporal.ts';
import { probes as p09 } from './p09-post.ts';
import { probes as p10 } from './p10-timing.ts';
import { probes as p11 } from './p11-pitfalls.ts';

const chapters: Probe[] = [...p01, ...p02, ...p03, ...p04, ...p05, ...p06, ...p07, ...p08, ...p09, ...p10, ...p11];

const lab = await createLab();
const renderer = new WebGPURenderer({ canvas: lab.canvas, device: lab.device, reversedDepthBuffer: true, antialias: false, alpha: false, trackTimestamp: true } as never);
renderer.toneMapping = NoToneMapping;
await renderer.init();
renderer.setPixelRatio(1);
renderer.setSize(innerWidth, innerHeight, false);

const only = new URLSearchParams(location.search).get('only')?.split(',');
let passed = 0;
let failed = 0;
for (const probe of chapters) {
  if (only && !only.some((o) => probe.id === o || probe.id.startsWith(`${o}.`))) continue;
  const t = new Check(probe.id);
  console.log(`[log] ---- ${probe.id} ${probe.title}`);
  try { await probe.run({ lab, device: lab.device, renderer }, t); } catch (e) { t.isTrue(`threw ${(e as Error).stack ?? e}`, false); }
  passed += t.passed;
  failed += t.failed;
}
await lab.device.queue.onSubmittedWorkDone();
console.log(`[log] ==== ${passed} passed, ${failed} failed`);
lab.ready({ renderer, passed, failed });
