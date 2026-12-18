/**
 * Stability run: simulates ten minutes faster than real time and looks for
 * broken numbers, drifting water volume and lost sand.
 *   node tools/shot.mjs --url "?quality=high" --script tools/soak.mjs [--minutes 10]
 */
export default async ({ page, args }) => {
  const minutes = Number(args?.minutes ?? 10);
  await page.evaluate(async () => {
    const { app } = window.swash;
    window.swash.freeze();
    const { device } = app.gpu;
    const module = device.createShaderModule({ code: `
@group(0) @binding(0) var S: texture_2d<f32>;
@group(0) @binding(1) var F: texture_2d<f32>;
@group(0) @binding(2) var H: texture_2d<f32>;
@group(0) @binding(3) var M: texture_2d<f32>;
@group(0) @binding(4) var<storage, read_write> out: array<atomic<i32>, 16>;
fn bad(v: vec4f) -> bool { return any(v != v) || any(abs(v) > vec4f(1e6)); }
@compute @workgroup_size(8, 8) fn water(@builtin(global_invocation_id) id: vec3u) {
  let n = textureDimensions(S); if (any(id.xy >= n)) { return; }
  let s = textureLoad(S, id.xy, 0); let f = textureLoad(F, id.xy, 0);
  if (bad(s)) { atomicAdd(&out[0], 1); return; }
  if (bad(f)) { atomicAdd(&out[1], 1); return; }
  atomicMax(&out[2], i32(length(s.yz) * 1000.0));
  atomicMax(&out[3], i32(s.x * 1000.0));
  atomicAdd(&out[4], i32(s.x * 100.0));
  atomicAdd(&out[5], i32(f.x * 100.0));
  atomicAdd(&out[6], select(0, 1, s.x > 0.0004));
}
@compute @workgroup_size(8, 8) fn sand(@builtin(global_invocation_id) id: vec3u) {
  let n = textureDimensions(H); if (any(id.xy >= n)) { return; }
  let h = textureLoad(H, id.xy, 0).x; let m = textureLoad(M, id.xy, 0);
  if (h != h || bad(m)) { atomicAdd(&out[7], 1); return; }
  atomicAdd(&out[8], i32(h * 50.0));
  atomicMax(&out[9], i32(h * 1000.0));
  atomicMax(&out[10], i32(-h * 1000.0));
  atomicAdd(&out[11], i32(m.x * 100.0));
}` });
    const layout = device.createBindGroupLayout({ entries: [
      ...[0, 1, 2, 3].map((binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } })),
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }] });
    const pl = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const pipes = ['water', 'sand'].map((entryPoint) => device.createComputePipeline({ layout: pl, compute: { module, entryPoint } }));
    const out = device.createBuffer({ size: 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    window.measure = async () => {
      const { water, sand } = app.world;
      const enc = device.createCommandEncoder();
      enc.clearBuffer(out);
      const pass = enc.beginComputePass();
      pass.setBindGroup(0, device.createBindGroup({ layout, entries: [water.state.read, water.foam.read, sand.height.read, sand.state.read].map((t, binding) => ({ binding, resource: t.createView() })).concat({ binding: 4, resource: { buffer: out } }) }));
      pass.setPipeline(pipes[0]); pass.dispatchWorkgroups(water.size / 8, water.size / 8);
      pass.setPipeline(pipes[1]); pass.dispatchWorkgroups(sand.size / 8, sand.size / 8);
      pass.end();
      const read = device.createBuffer({ size: 64, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      enc.copyBufferToBuffer(out, 0, read, 0, 64);
      device.queue.submit([enc.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const v = [...new Int32Array(read.getMappedRange())];
      read.destroy();
      const a = (72 / water.size) ** 2, b = (72 / sand.size) ** 2;
      return { t: +app.world.time.toFixed(0), badWater: v[0], badFoam: v[1], badSand: v[7], vmax: v[2] / 1000, depthMax: v[3] / 1000, water: +(v[4] / 100 * a).toFixed(1), foam: +(v[5] / 100 * a).toFixed(1), wetArea: +(v[6] * a).toFixed(0), sand: +(v[8] / 50 * b).toFixed(1), sandTop: v[9] / 1000, sandLow: -v[10] / 1000, moist: +(v[11] / 100 * b).toFixed(0) };
    };
  });
  console.log(JSON.stringify(await page.evaluate(() => window.measure())));
  const t0 = Date.now();
  for (let i = 0; i < minutes * 2; i++) {
    const r = await page.evaluate(async () => {
      for (let k = 0; k < 30; k++) { window.swash.app.world.advance(1); await window.swash.app.gpu.device.queue.onSubmittedWorkDone(); }
      return window.measure();
    });
    console.log(JSON.stringify(r));
  }
  console.log(`${((Date.now() - t0) / 1000).toFixed(1)} s for ${minutes} simulated minutes`);
};
