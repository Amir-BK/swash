// Checks of the shader library on the GPU against brute force integration.
// node tools/shot.mjs --url lab/ocean/ --script lab/ocean/steps/library.mjs
const CODE = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> result: array<vec4f>;
const PI = 3.14159265;

fn gauss(d: vec2f, v: f32) -> f32 { return exp(-0.5 * dot(d, d) / v) / (2.0 * PI * v); }

// x: closed form, y: integral. Reflected sun light leaving the surface, per unit of sun
// light arriving on the horizontal plane.
fn sun_energy(elevation: f32, v: f32) -> vec4f {
  let sun = vec3f(0.0, sin(elevation), -cos(elevation));
  var out = 0.0;
  let rings = 720;
  let sectors = 720;
  for (var i = 0; i < rings; i++) {
    let mu = (f32(i) + 0.5) / f32(rings);
    let r = sqrt(1.0 - mu * mu);
    for (var j = 0; j < sectors; j++) {
      let a = (f32(j) + 0.5) / f32(sectors) * 2.0 * PI;
      out += ocean_glitter(vec3f(r * cos(a), mu, r * sin(a)), sun, vec2f(0.0), vec3f(v, v, 0.0)) * mu;
    }
  }
  out *= 2.0 * PI / f32(rings * sectors);
  // The same from single facets: lit area times Fresnel, only rays that leave upwards.
  var direct = 0.0;
  var lit = 0.0;
  let n = 400;
  let reach = 5.0 * sqrt(v);
  for (var i = 0; i < n; i++) {
    for (var j = 0; j < n; j++) {
      let s = (vec2f(f32(i), f32(j)) + 0.5) / f32(n) * 2.0 * reach - reach;
      let area = max(sun.y - dot(sun.xz, s), 0.0) * gauss(s, v);
      let normal = ocean_normal(s);
      let up = reflect(-sun, normal).y;
      lit += area;
      direct += area * ocean_fresnel(dot(sun, normal)) * step(0.0, up);
    }
  }
  return vec4f(out / sun.y, direct / lit, 0.0, 0.0);
}

// Sky of brightness 1 + elevation sine: closed form with two rays against the integral over facets.
fn sky_light(elevation: f32, v: f32) -> vec4f {
  let view = vec3f(0.0, sin(elevation), cos(elevation));
  let r = ocean_reflection(view, vec2f(0.0), vec3f(v, v, 0.0));
  let fast = r.a.w * (1.0 + r.a.y) + r.b.w * (1.0 + r.b.y);
  var sum = 0.0;
  var seen = 0.0;
  let n = 400;
  let reach = 5.0 * sqrt(v);
  for (var i = 0; i < n; i++) {
    for (var j = 0; j < n; j++) {
      let s = (vec2f(f32(i), f32(j)) + 0.5) / f32(n) * 2.0 * reach - reach;
      let area = max(view.y - dot(view.xz, s), 0.0) * gauss(s, v);
      let m = ocean_mirror(view, s);
      seen += area;
      sum += area * m.w * (1.0 + m.y);
    }
  }
  return vec4f(fast, sum / seen, r.a.w + r.b.w + r.transmitted, r.transmitted);
}

@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  let variance = array<f32, 3>(0.005, 0.015, 0.03);
  if (i < 12u) {
    result[i] = sun_energy(array<f32, 4>(0.1745, 0.2443, 0.7854, 1.5)[i % 4u], variance[i / 4u]);
  } else if (i < 24u) {
    let k = i - 12u;
    result[i] = sky_light(array<f32, 4>(0.002, 0.05, 0.2, 0.8)[k % 4u], variance[k / 4u]);
  } else if (i < 32u) {
    result[i] = ocean_attenuation(array<f32, 8>(0.01, 0.03, 0.1, 0.3, 1.0, 12.0, 12.0, 12.0)[i - 24u],
      select(0.0, 1.0, i == 30u), select(1.0, 0.0, i == 31u));
  }
}`;

export default async ({ page, log }) => {
  const out = await page.evaluate(async (code) => {
    const { waves } = lab;
    const device = waves.device;
    const module = device.createShaderModule({ code: waves.wgsl + code });
    const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
    const size = 64 * 16;
    const buffer = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const read = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer } }] }));
    pass.dispatchWorkgroups(64);
    pass.end();
    enc.copyBufferToBuffer(buffer, 0, read, 0, size);
    device.queue.submit([enc.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    return Array.from(new Float32Array(read.getMappedRange()));
  }, CODE);
  const row = (i) => out.slice(i * 4, i * 4 + 4);
  const f = (x) => x.toFixed(4);
  const variance = [0.005, 0.015, 0.03];
  log('sun light reflected by the sea, share of the incoming light: ocean_glitter integrated over all directions | facets');
  [10, 14, 45, 86].forEach((e, i) => log(`  sun ${String(e).padStart(2)} deg: ` + variance.map((v, k) => `var ${v}: ${f(row(k * 4 + i)[0])} | ${f(row(k * 4 + i)[1])}`).join('    ')));
  log('sky light reflected towards the eye: ocean_reflection | integral over visible facets');
  [0.1, 2.9, 11.5, 46].forEach((e, i) => log(`  view ${String(e).padStart(4)} deg: ` + variance.map((v, k) => `var ${v}: ${f(row(12 + k * 4 + i)[0])} | ${f(row(12 + k * 4 + i)[1])}`).join('    ')));
  log('weights sum to one: ' + Array.from({ length: 12 }, (_, i) => row(12 + i)[2]).every((x) => Math.abs(x - 1) < 1e-5));
  log('ocean_attenuation per cascade');
  ['depth 0.01 m', 'depth 0.03 m', 'depth 0.1 m', 'depth 0.3 m', 'depth 1 m', 'depth 12 m', 'closed foam cover', 'full lee'].forEach((n, i) => log(`  ${n.padEnd(18)} ${row(24 + i).slice(0, 3).map((x) => x.toFixed(3)).join('  ')}`));
};
