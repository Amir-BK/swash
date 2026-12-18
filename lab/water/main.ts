/**
 * Solver bench: top-down view of the whole domain plus numeric checks.
 * window.lab: advance(seconds), view(x, z, metres), stats(), dambreak(), still()
 */
import { createLab } from '../harness.ts';
import { DOMAIN } from '../../src/app/contracts.ts';
import { Profiler } from '../../src/gpu/profiler.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { makeTexture } from '../../src/gpu/textures.ts';
import { LongWaves } from '../../src/ocean/longwaves.ts';
import { Sand } from '../../src/sim/Sand.ts';
import { Water } from '../../src/sim/Water.ts';
import { runTests } from './tests.ts';

const lab = await createLab();
const { device } = lab;
const q = new URLSearchParams(location.search);
const N = Number(q.get('n') ?? 2048);
const swell = new LongWaves(device);
const sand = new Sand(device, N);
const solids = makeTexture(device, { label: 'solids', width: N, format: 'rgba32float' });

// A few round stones so flow around obstacles can be judged.
const stones: [number, number, number][] = [[-3, -5.2, 0.9], [2.4, -4.4, 0.35], [5.5, -3.6, 0.5], [-7.5, -6.8, 1.4], [0.4, -2.6, 0.12], [8.5, -5.2, 0.22]];
{
  const data = new Float32Array(N * N * 4).map((_, i) => (i % 4 === 3 ? 1000 : -1000));
  const dx = DOMAIN / N;
  if (q.get('stones') !== '0') {
    for (const [sx, sz, r] of stones) {
      const c = [(sx + DOMAIN / 2) / dx, (sz + DOMAIN / 2) / dx];
      const rc = Math.ceil(r / dx);
      for (let j = Math.floor(c[1] - rc); j <= c[1] + rc; j++) for (let i = Math.floor(c[0] - rc); i <= c[0] + rc; i++) {
        const x = (i + 0.5 - c[0]) * dx, z = (j + 0.5 - c[1]) * dx, d2 = r * r - x * x - z * z;
        if (d2 > 0) {
          const top = -0.1 + Math.sqrt(d2) * 0.9;
          data.set([top, top, -1000, -5], (j * N + i) * 4);
        }
      }
    }
  }
  device.queue.writeTexture({ texture: solids }, data, { bytesPerRow: N * 16 }, [N, N]);
}
const water = new Water(device, N, swell, () => sand.height.read, solids, sand.seepage);
water.swellGain = Number(q.get('swell') ?? 1);
const profiler = new Profiler(device, lab.timestamps);

const V = new UniformStruct(device, 'View', { centre: 'vec2f', metres: 'f32', mode: 'f32', size: 'vec2f', driftMix: 'f32', time: 'f32' });
const draw = lab.fullscreen('view', /* wgsl */ `${V.wgsl}
@group(0) @binding(0) var<uniform> U: View;
@group(0) @binding(1) var surf: texture_2d<f32>;
@group(0) @binding(2) var slope: texture_2d<f32>;
@group(0) @binding(3) var foam: texture_2d<f32>;
@group(0) @binding(4) var flow: texture_2d<f32>;
@group(0) @binding(5) var sandT: texture_2d<f32>;
@group(0) @binding(6) var sandS: texture_2d<f32>;
@group(0) @binding(7) var smp: sampler;
@group(0) @binding(8) var solid: texture_2d<f32>;
@group(0) @binding(9) var drift: texture_2d<f32>;
fn hash(p: vec2f) -> f32 { var q = fract(vec3f(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
fn vnoise(p: vec2f) -> f32 { let i = floor(p); let f = p - i; let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2f(1, 0)), u.x), mix(hash(i + vec2f(0, 1)), hash(i + vec2f(1, 1)), u.x), u.y); }
fn lace(p: vec2f) -> f32 { return 0.5 * vnoise(p * 5.0) + 0.3 * vnoise(p * 13.0) + 0.2 * vnoise(p * 37.0); }
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let w = U.centre + (p.xy / U.size - 0.5) * vec2f(U.size.x / U.size.y, 1.0) * U.metres;
  let uv = w / ${DOMAIN}.0 + 0.5;
  let e = 1.0 / vec2f(textureDimensions(sandT));
  let s = textureSampleLevel(sandT, smp, uv, 0.0).x;
  let sx = textureSampleLevel(sandT, smp, uv + vec2f(e.x, 0), 0.0).x - textureSampleLevel(sandT, smp, uv - vec2f(e.x, 0), 0.0).x;
  let sz = textureSampleLevel(sandT, smp, uv + vec2f(0, e.y), 0.0).x - textureSampleLevel(sandT, smp, uv - vec2f(0, e.y), 0.0).x;
  let L = normalize(vec3f(-0.6, 0.5, -0.65));
  let n = normalize(vec3f(-sx / (2.0 * e.x * ${DOMAIN}.0), 1.0, -sz / (2.0 * e.y * ${DOMAIN}.0)));
  let st = textureSampleLevel(sandS, smp, uv, 0.0);
  var c = mix(vec3f(0.62, 0.50, 0.36), vec3f(0.30, 0.20, 0.12), st.x) * (0.35 + 1.1 * max(dot(n, L), 0.0));
  c = mix(c, vec3f(0.55, 0.6, 0.65), 0.35 * smoothstep(0.1, 0.9, st.y));
  let z = textureSampleLevel(surf, smp, uv, 0.0).xy;
  let sl = textureSampleLevel(slope, smp, uv, 0.0);
  let cover = smoothstep(0.0015, 0.006, z.y);
  let wn = normalize(vec3f(-sl.x, 1.0, -sl.y));
  let deep = exp(-z.y * vec3f(1.6, 0.55, 0.45));
  var wc = c * deep + (1.0 - deep) * vec3f(0.03, 0.20, 0.22);
  wc += pow(max(dot(reflect(-L, wn), vec3f(0, 1, 0)), 0.0), 8.0) * 0.5 + 0.35 * (dot(wn, L) - L.y);
  let dr = textureSampleLevel(drift, smp, uv, 0.0);
  let f = textureSampleLevel(foam, smp, uv, 0.0);
  let pat = mix(lace(w - dr.xy), lace(w - dr.zw), U.driftMix);
  let fo = smoothstep(pat - 0.07, pat + 0.07, f.x);
  wc = mix(wc, vec3f(0.95), fo * 0.95);
  c = mix(c, wc, cover);
  c = mix(c, vec3f(0.95), fo * (1.0 - cover) * 0.8);
  if (textureSampleLevel(solid, smp, uv, 0.0).x > max(z.x, s)) { c = vec3f(0.35, 0.33, 0.32); }
  if (U.mode == 1.0) { let v = textureSampleLevel(flow, smp, uv, 0.0); c = vec3f(0.5 + 0.25 * v.xy, v.z); }
  if (U.mode == 2.0) { c = vec3f(0.5 + z.x * 1.5, 0.5 + z.x * 1.5, 0.5 + z.x * 1.5) * mix(vec3f(0.6, 0.5, 0.4), vec3f(1.0), cover); }
  return vec4f(pow(c, vec3f(1.0 / 2.2)), 1.0);
}`);
const smp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
const view = { x: 0, z: 0, metres: DOMAIN, mode: 0 };

function frame(dt: number): void {
  const enc = device.createCommandEncoder();
  water.step(enc, dt, profiler);
  sand.step(enc, dt, { water: water.textures, solids }, profiler);
  const done = profiler.endFrame(enc);
  device.queue.submit([enc.finish()]);
  done?.();
}
function render(): void {
  V.set({ centre: [view.x, view.z], metres: view.metres, mode: view.mode, size: [lab.canvas.width, lab.canvas.height], driftMix: water.driftMix, time: water.time }).flush();
  const enc = device.createCommandEncoder();
  draw(enc, lab.context.getCurrentTexture().createView(), {
    U: V, surf: water.surface, slope: water.slope, foam: water.foam.read, flow: water.flow, sandT: sand.height.read, sandS: sand.state.read,
    smp, solid: solids, drift: water.drift.read,
  });
  device.queue.submit([enc.finish()]);
}
async function advance(seconds: number, dt = 1 / 60): Promise<void> {
  const n = Math.round(seconds / dt);
  for (let i = 0; i < n; i++) {
    frame(dt);
    if (i % 20 === 19) await device.queue.onSubmittedWorkDone();
  }
  await device.queue.onSubmittedWorkDone();
  render();
  await new Promise((r) => requestAnimationFrame(() => r(0)));
}
async function read(tex: GPUTexture, channels: number): Promise<Float32Array> {
  const bpr = N * channels * 4;
  const buf = device.createBuffer({ size: bpr * N, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: bpr }, [N, N]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const out = new Float32Array(buf.getMappedRange().slice(0));
  buf.destroy();
  return out;
}
async function stats() {
  const s = await read(water.state.read, 4);
  let vol = 0, maxV = 0, maxH = 0, bad = 0, wetTop = -10;
  for (let i = 0; i < s.length; i += 4) {
    const h = s[i], v = Math.hypot(s[i + 1], s[i + 2]);
    if (!Number.isFinite(h) || !Number.isFinite(v)) { bad++; continue; }
    vol += h * water.dx ** 2;
    if (h > 0.003) { maxV = Math.max(maxV, v); wetTop = Math.max(wetTop, h + s[i + 3]); }
    maxH = Math.max(maxH, h);
  }
  return { time: +water.time.toFixed(2), volume: +vol.toFixed(2), maxSpeed: +maxV.toFixed(3), maxDepth: +maxH.toFixed(3), highestWet: +wetTop.toFixed(3), bad, steps: water.steps, gpu: Object.fromEntries([...profiler.ms].map(([k, v]) => [k, +v.toFixed(3)])) };
}

await advance(0.05);
lab.ready({ advance, stats, runTests, water, sand, swell, solids, render, read, view: (x: number, z: number, metres: number, mode = 0) => { Object.assign(view, { x, z, metres, mode }); render(); return new Promise((r) => requestAnimationFrame(() => r(0))); } });
