// Shows the baked foam textures raw, for judging packing, ranks and seams.
import { createLab } from '../../harness.ts';
import { Profiler } from '../../../src/gpu/profiler.ts';
import { UniformStruct } from '../../../src/gpu/struct.ts';
import { createFoamTextures } from '../../../src/render/foam/foamTextures.ts';

const lab = await createLab();
const { device } = lab;
const size = Number(new URLSearchParams(location.search).get('size') ?? 2048) as 1024 | 2048;

/** Wall time of a full bake and GPU time of its stages. The first run includes shader compilation. */
async function bake() {
  const profiler = new Profiler(device, lab.timestamps);
  const t0 = performance.now();
  const foam = createFoamTextures(device, { size, profiler });
  const cpu = performance.now() - t0;
  const enc = device.createCommandEncoder();
  const done = profiler.endFrame(enc);
  device.queue.submit([enc.finish()]);
  done?.();
  await device.queue.onSubmittedWorkDone();
  const wall = performance.now() - t0;
  await new Promise((r) => setTimeout(r, 100));
  return { foam, cpu, wall, stages: Object.fromEntries([...profiler.ms].map(([k, v]) => [k, +v.toFixed(2)])) };
}
const { foam, ...first } = await bake();
const U = new UniformStruct(device, 'View', { size: 'vec2f', origin: 'vec2f', span: 'f32', what: 'f32', channel: 'f32', level: 'f32' });
const show = lab.fullscreen('bake', /* wgsl */ `${U.wgsl}
@group(0) @binding(0) var<uniform> V: View;
@group(0) @binding(1) var lace: texture_2d<f32>;
@group(0) @binding(2) var raft: texture_2d<f32>;
@group(0) @binding(3) var dome: texture_2d<f32>;
@group(0) @binding(4) var smp: sampler;
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let uv = V.origin + p.xy / V.size.x * V.span;
  let a = textureSampleLevel(lace, smp, uv, V.level);
  let b = textureSampleLevel(raft, smp, uv, V.level);
  let c = textureSampleLevel(dome, smp, uv, V.level);
  var v = a;
  if (V.what == 1.0) { v = b; }
  if (V.what == 2.0) { v = c; }
  if (V.what == 0.0) {
    let u = 1.0 / (1.0 + exp(-1.702 * a.x));
    if (V.channel == 0.0) { return vec4f(vec3f(u), 1.0); }
    if (V.channel == 1.0) { let n = normalize(vec3f(a.y, 60.0, a.z)); return vec4f(vec3f(max(dot(n, normalize(vec3f(-0.8, 0.35, -0.5))), 0.0)), 1.0); }
    if (V.channel == 2.0) { return vec4f(vec3f(step(u, 0.25), step(u, 0.5), step(u, 0.75)), 1.0); }
    return vec4f(vec3f(a.w - a.x * a.x), 1.0);
  }
  if (V.what == 1.0) {
    if (V.channel == 0.0) { return vec4f(vec3f(v.x), 1.0); }
    if (V.channel == 1.0) { return vec4f(v.yz, 0.5, 1.0); }
    if (V.channel == 2.0) { return vec4f(vec3f(v.w), 1.0); }
    return vec4f(vec3f(step(v.w, 0.4) * v.x), 1.0);
  }
  if (V.channel == 0.0) { return vec4f(vec3f(step(0.0, v.z)), 1.0); }
  if (V.channel == 1.0) { return vec4f(v.xy / 20.0 + 0.5, v.z / 20.0 + 0.5, 1.0); }
  return vec4f(vec3f(v.w * step(0.0, v.z)), 1.0);
}`);
const view = (o: Record<string, number | number[]>) => {
  U.set({ size: [lab.canvas.width, lab.canvas.height], origin: [0, 0], span: 1, what: 0, channel: 0, level: 0, ...o } as never).flush();
  const enc = device.createCommandEncoder();
  show(enc, lab.context.getCurrentTexture().createView(), { V: U, lace: foam.lace, raft: foam.raft, dome: foam.dome, smp: foam.sampler });
  device.queue.submit([enc.finish()]);
  return device.queue.onSubmittedWorkDone();
};
/** Raw bytes of one mip level as base64, rows tightly packed, for offline statistics. */
async function texels(name: 'lace' | 'raft' | 'dome', level: number): Promise<{ width: number; format: string; data: string }> {
  const t = foam[name];
  const width = t.width >> level;
  const texel = t.format === 'rgba8unorm' ? 4 : 8;
  const stride = Math.ceil((width * texel) / 256) * 256;
  const buffer = device.createBuffer({ size: stride * width, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: t, mipLevel: level }, { buffer, bytesPerRow: stride }, [width, width]);
  device.queue.submit([enc.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const all = new Uint8Array(buffer.getMappedRange());
  let text = '';
  for (let y = 0; y < width; y++) {
    const row = all.subarray(y * stride, y * stride + width * texel);
    for (let i = 0; i < row.length; i += 8192) text += String.fromCharCode(...row.subarray(i, i + 8192));
  }
  buffer.destroy();
  return { width, format: t.format, data: btoa(text) };
}
await view({});
lab.ready({ view, texels, first, bytes: foam.bytes, async again() { const { foam: f, ...r } = await bake(); f.destroy(); return r; } });
