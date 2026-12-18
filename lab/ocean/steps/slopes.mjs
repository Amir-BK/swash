// Slopes of the library against finite differences of the displaced surface itself.
// Finds mistakes in signs, tile rotation and random offsets, which no statistics would show.
// node tools/shot.mjs --url lab/ocean/ --script lab/ocean/steps/slopes.mjs
const COUNT = 4096;
const CODE = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> result: array<vec4f>;
@group(0) @binding(1) var moveMap: texture_2d_array<f32>;
@group(0) @binding(2) var slopeMap: texture_2d_array<f32>;
@group(0) @binding(3) var smp: sampler;

fn moved(xz: vec2f, keep: vec4f) -> vec3f {
  return vec3f(xz.x, 0.0, xz.y) + ocean_displace(moveMap, smp, xz, 0.0, keep).xyz;
}

// Gradient over the horizontal plane from a small displaced cross.
fn measured(xz: vec2f, h: f32, keep: vec4f) -> vec2f {
  let a = moved(xz + vec2f(h, 0.0), keep) - moved(xz - vec2f(h, 0.0), keep);
  let b = moved(xz + vec2f(0.0, h), keep) - moved(xz - vec2f(0.0, h), keep);
  let n = cross(b, a);
  return -n.xz / n.y;
}

// The loop a caller would write without knowing about the random offsets.
fn naive(xz: vec2f, spacing: f32) -> vec2f {
  var s = vec2f(0.0);
  for (var c = 0; c < ocean_cascades; c++) {
    s += textureSampleLevel(slopeMap, smp, ocean_tile(c) * xz, c, log2(max(spacing / ocean_tiles[c].z, 1.0))).xy;
  }
  return s;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let xz = (ocean_hash(vec2i(i32(id.x), 77)) - 0.5) * 72.0;
  let i = (id.y * ${COUNT}u + id.x) * 2u;
  let c = i32(id.y);
  if (c < ocean_cascades) {
    // One tile at a time, at full resolution.
    var keep = vec4f(0.0);
    keep[c] = 1.0;
    let texel = ocean_tiles[c].z;
    let e = texel * 0.25;
    result[i] = vec4f(measured(xz, 0.5 * texel, keep), ocean_slope_at(slopeMap, smp, xz, 0.0, keep));
    result[i + 1u] = vec4f(ocean_slope(slopeMap, smp, xz, vec2f(e, 0.0), vec2f(0.0, e), keep, vec4f(0.0)).slope, 0.0, 0.0);
  } else {
    // All tiles together with the filter of a 5, 10 and 30 cm grid.
    let spacing = array<f32, 3>(0.05, 0.1, 0.3)[c - ocean_cascades];
    result[i] = vec4f(ocean_slope(slopeMap, smp, xz, vec2f(spacing, 0.0), vec2f(0.0, spacing), vec4f(1.0), vec4f(0.0)).slope,
      ocean_slope_at(slopeMap, smp, xz, spacing, vec4f(1.0)));
    result[i + 1u] = vec4f(naive(xz, spacing), 0.0, 0.0);
  }
}`;

export default async ({ page, log }) => {
  const { cascades, out } = await page.evaluate(async ({ code, count }) => {
    lab.wind('light');
    await lab.advance(1);
    const { waves } = lab;
    const { device, cascades } = waves;
    const module = device.createShaderModule({ code: waves.wgsl + code });
    const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
    const size = (cascades + 3) * count * 32;
    const buffer = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const read = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const view = (t) => t.createView({ dimension: '2d-array' });
    const resources = [{ buffer }, view(waves.displacement), view(waves.slope), waves.sampler];
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: resources.map((resource, binding) => ({ binding, resource })) }));
    pass.dispatchWorkgroups(count / 64, cascades + 3);
    pass.end();
    enc.copyBufferToBuffer(buffer, 0, read, 0, size);
    device.queue.submit([enc.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    return { cascades, out: Array.from(new Float32Array(read.getMappedRange())) };
  }, { code: CODE, count: COUNT });

  // Correlation and gain of the two components at offset b against those at offset a.
  const compare = (block, a, b) => {
    let aa = 0; let bb = 0; let ab = 0;
    for (let i = 0; i < COUNT; i++) {
      for (let k = 0; k < 2; k++) {
        const at = (block * COUNT + i) * 8;
        const x = out[at + a + k];
        const y = out[at + b + k];
        aa += x * x; bb += y * y; ab += x * y;
      }
    }
    return `correlation ${(ab / Math.sqrt(aa * bb)).toFixed(4)}, gain ${(ab / aa).toFixed(3)}`;
  };
  for (let c = 0; c < cascades; c++) {
    log(`tile ${c} against the displaced surface: ocean_slope_at ${compare(c, 0, 2)} | ocean_slope ${compare(c, 0, 4)}`);
  }
  [5, 10, 30].forEach((cm, i) => {
    log(`all tiles, ${cm} cm filter, against ocean_slope: ocean_slope_at ${compare(cascades + i, 0, 2)} | loop without offsets ${compare(cascades + i, 0, 4)}`);
  });
};
