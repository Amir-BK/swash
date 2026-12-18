// Smoke test for the GPU foundation: compute writes a texture, a fullscreen pass shows it.
import { createLab } from '../harness.ts';
import { UniformStruct } from '../../src/gpu/struct.ts';
import { Kernel } from '../../src/gpu/kernel.ts';
import { makeTexture } from '../../src/gpu/textures.ts';

const lab = await createLab();
const { device } = lab;
const U = new UniformStruct(device, 'Params', { time: 'f32', tint: 'vec3f', size: 'vec2f' });
const tex = makeTexture(device, { label: 'hello', width: 512, format: 'rgba16float' });
const k = new Kernel(device, {
  label: 'hello',
  code: /* wgsl */ `${U.wgsl}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var dst: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let uv = (vec2f(id.xy) + 0.5) / P.size;
  let r = length(uv - 0.5);
  textureStore(dst, id.xy, vec4f(P.tint * (0.5 + 0.5 * sin(r * 60.0 - P.time)), 1.0));
}`,
});
const show = lab.fullscreen('show', /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f { return textureSample(src, smp, p.xy / 1080.0); }`);
const smp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
U.set({ time: 1, tint: [0.4, 0.8, 1], size: [512, 512] }).flush();
const enc = device.createCommandEncoder();
const pass = enc.beginComputePass();
k.dispatch(pass, k.group({ P: U, dst: tex }), 512, 512);
pass.end();
show(enc, lab.context.getCurrentTexture().createView(), { src: tex, smp });
device.queue.submit([enc.finish()]);
await device.queue.onSubmittedWorkDone();
lab.ready();
