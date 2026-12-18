/**
 * Picks a quality level before anything large is allocated: times a texture-heavy
 * kernel that behaves like the water solver. Takes well under 100 ms.
 */
import { Kernel } from '../gpu/kernel.ts';
import { PingPong } from '../gpu/textures.ts';
import type { QualityName } from './quality.ts';

const SIZE = 1024;
const PASSES = 24;

/** Milliseconds for one standard load. An RTX 5090 needs about 0.5, an integrated GPU 15 and more. */
export async function measureGpu(device: GPUDevice): Promise<number> {
  const tex = new PingPong(device, { label: 'bench', width: SIZE, format: 'rgba32float' });
  const kernel = new Kernel(device, {
    label: 'bench', entry: 'main', code: /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<rgba32float, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = vec2i(id.xy);
  let m = vec2i(${SIZE - 1});
  var s = textureLoad(src, i, 0);
  for (var k = 0; k < 10; k++) {
    let o = vec2i(k % 5 - 2, k / 2 - 2);
    let t = textureLoad(src, clamp(i + o, vec2i(0), m), 0);
    s = fract(s * 0.71 + sqrt(abs(t)) * 0.31 + 0.013);
  }
  textureStore(dst, i, s);
}` });
  // Compiled on the side (gpu/kernel.ts), so the clock only sees the work.
  await kernel.ready;
  const groups = [kernel.group({ src: tex.a, dst: tex.b }), kernel.group({ src: tex.b, dst: tex.a })];
  let best = Infinity;
  for (let round = 0; round < 5; round++) {
    await device.queue.onSubmittedWorkDone();
    const start = performance.now();
    const enc = device.createCommandEncoder({ label: 'bench' });
    const pass = enc.beginComputePass();
    for (let i = 0; i < PASSES; i++) kernel.dispatch(pass, groups[i & 1], SIZE, SIZE);
    pass.end();
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();
    // The first round warms up clocks and the pipeline.
    if (round > 0) best = Math.min(best, performance.now() - start);
  }
  tex.destroy();
  return best;
}

export function pickQuality(ms: number, pixels: number, software: boolean): QualityName {
  if (software) return 'low';
  // Large canvases eat into the budget for the simulation.
  const load = ms * (0.6 + 0.4 * (pixels / (1920 * 1080)));
  if (load < 1.9) return 'ultra';
  if (load < 5) return 'high';
  if (load < 14) return 'medium';
  return 'low';
}
